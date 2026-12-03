//! PC 원본 저장소 (agent/src/pc/store/database.mjs 포팅).
//! 행은 `Row`(= serde_json::Map, 열 순서 그대로)로 돌려준다 — JS 의 행 객체와 같은 모양.
//! 입력은 JS 처럼 camelCase/snake_case 객체(`&Value`)를 받는다.

use super::schema::*;
use crate::error::{fail, fail_d, PcError, Result};
use crate::js::{self, Row};
use rusqlite::types::{Value as SqlV, ValueRef};
use rusqlite::{params, Connection, OpenFlags, ToSql};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

fn now() -> String {
    js::now_iso()
}

/// `text(v, max)` — 없으면 None, 문자열이 아니면 String(v), 길면 invalid.
pub fn text(v: &Value, max: usize) -> Result<Option<String>> {
    if v.is_null() {
        return Ok(None);
    }
    let s = js::to_js_string(v);
    if js::js_len(&s) > max {
        return fail_d("invalid", "입력값이 너무 깁니다.", json!({ "max": max }));
    }
    Ok(Some(s))
}
pub fn text_s(v: Option<&str>, max: usize) -> Result<Option<String>> {
    match v {
        None => Ok(None),
        Some(s) => text(&Value::String(s.to_string()), max),
    }
}
pub fn required(v: &Value, max: usize) -> Result<String> {
    let s = text(v, max)?;
    match s {
        Some(s) if !s.trim().is_empty() => Ok(s.trim().to_string()),
        _ => fail("invalid", "필수 입력값을 확인해 주세요."),
    }
}
pub fn required_s(v: &str, max: usize) -> Result<String> {
    required(&Value::String(v.to_string()), max)
}
pub fn date_key(v: &Value) -> Result<String> {
    let s = required(v, 10)?;
    let b = s.as_bytes();
    let ok = b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit());
    if !ok {
        return fail_d("invalid", "날짜는 YYYY-MM-DD 형식이어야 합니다.", json!({ "value": s }));
    }
    Ok(s)
}
pub fn date_key_s(v: &str) -> Result<String> {
    date_key(&Value::String(v.to_string()))
}
fn one_of<'a>(v: &'a str, list: &[&str], label: &str) -> Result<&'a str> {
    if !list.contains(&v) {
        return fail_d("invalid", format!("{} 값을 확인해 주세요.", label), json!({ "value": v, "allowed": list }));
    }
    Ok(v)
}
fn one_of_v(v: &Value, list: &[&str], label: &str) -> Result<String> {
    match v {
        Value::String(s) if list.contains(&s.as_str()) => Ok(s.clone()),
        _ => fail_d("invalid", format!("{} 값을 확인해 주세요.", label), json!({ "value": v, "allowed": list })),
    }
}
/// `int(v)` — undefined/null/'' → None, 정수면 정수, 아니면 invalid.
pub fn int(v: &Value) -> Result<Option<i64>> {
    match v {
        Value::Null => Ok(None),
        Value::String(s) if s.is_empty() => Ok(None),
        _ => {
            let n = js::to_number(v);
            if n.is_finite() && n.fract() == 0.0 {
                Ok(Some(n as i64))
            } else {
                fail_d("invalid", "정수를 확인해 주세요.", json!({ "value": v }))
            }
        }
    }
}
fn jsonv(v: &Value) -> Option<String> {
    if v.is_null() {
        None
    } else {
        Some(js::stringify(v))
    }
}
pub fn parse(v: &Value) -> Value {
    match v {
        Value::String(s) => serde_json::from_str(s).unwrap_or(Value::Null),
        _ => Value::Null,
    }
}
fn parse_opt(s: Option<&str>) -> Value {
    s.and_then(|s| serde_json::from_str(s).ok()).unwrap_or(Value::Null)
}

/// 키 순서에 무관한 정규화 문자열(canonical).
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Array(a) => format!("[{}]", a.iter().map(canonical).collect::<Vec<_>>().join(",")),
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().filter(|k| !m[*k].is_null()).collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            format!("{{{}}}", keys.iter().map(|k| format!("{}:{}", js::quote(k), canonical(&m[*k]))).collect::<Vec<_>>().join(","))
        }
        other => js::stringify(other),
    }
}
/// 받은편지함 사건의 멱등 신원 — {opId,kind,key,payload} 만, 키 정렬, undefined 제거, null 보존.
pub fn canonicalize_event(event: &Value) -> Result<Value> {
    if !event.is_object() {
        return fail("invalid", "사건은 객체여야 합니다.");
    }
    fn walk(v: &Value) -> Value {
        match v {
            Value::Array(a) => Value::Array(a.iter().map(walk).collect()),
            Value::Object(m) => {
                let mut keys: Vec<&String> = m.keys().collect();
                keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
                let mut o = Map::new();
                for k in keys {
                    o.insert(k.clone(), walk(&m[k]));
                }
                Value::Object(o)
            }
            other => other.clone(),
        }
    }
    // JS 는 undefined 칸을 지운다: 사건에 칸이 없으면(=undefined) 넣지 않는다.
    let mut o = Map::new();
    for k in ["key", "kind", "opId", "payload"] {
        if let Some(v) = event.get(k) {
            o.insert(k.to_string(), walk(v));
        }
    }
    Ok(Value::Object(o))
}
pub fn hash_of(v: &Value) -> String {
    js::sha256_hex(canonical(v).as_bytes())
}

/// 두 행에서 값이 다른 칸 목록. `next` 의 칸이 없으면(undefined) 비교하지 않는다.
pub fn changed_fields(prior: Option<&Row>, next: &Row, fields: &[&str]) -> Vec<String> {
    match prior {
        None => fields.iter().filter(|f| next.get(**f).map(|v| !v.is_null()).unwrap_or(false)).map(|s| s.to_string()).collect(),
        Some(p) => fields
            .iter()
            .filter(|f| match next.get(**f) {
                None => false,
                Some(nv) => p.get(**f).unwrap_or(&Value::Null) != nv,
            })
            .map(|s| s.to_string())
            .collect(),
    }
}
pub fn att_key(c: &str, m: &str, d: &str) -> String {
    format!("{}|{}|{}", c, m, d)
}

const CLASS_FIELDS: &[&str] = &["name", "term", "day", "recurrence", "anchor_date", "time", "start_time", "end_time", "place", "tch", "mgr", "cap"];
const MEMBER_FIELDS: &[&str] = &["name", "name_broken", "phone", "opt_out"];

/// camelCase → snake_case 키.
pub fn snake(obj: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    if let Value::Object(m) = obj {
        for (k, v) in m {
            let mut s = String::new();
            for c in k.chars() {
                if c.is_ascii_uppercase() {
                    s.push('_');
                    s.push(c.to_ascii_lowercase());
                } else {
                    s.push(c);
                }
            }
            out.insert(s, v.clone());
        }
    }
    out
}
fn g<'a>(m: &'a Map<String, Value>, k: &str) -> &'a Value {
    static NULL: Value = Value::Null;
    m.get(k).unwrap_or(&NULL)
}

/// 쓰기 선택지. JS 의 `{source, expectVersion, serverRev, effective, actor, reason, endedAt, endedBy, clearedAt, clearedBy}`.
#[derive(Default, Clone, Debug)]
pub struct W {
    pub source: Option<String>,
    pub expect_version: Option<i64>,
    /// None = undefined, Some(None) = null, Some(Some(n)) = n
    pub server_rev: Option<Option<i64>>,
    pub effective: Option<String>,
    pub actor: Option<String>,
    pub reason: Option<String>,
    pub at: Option<String>,
    pub by: Option<String>,
}
impl W {
    pub fn src(s: &str) -> Self {
        W { source: Some(s.into()), ..Default::default() }
    }
    pub fn rev(mut self, r: Option<i64>) -> Self {
        self.server_rev = Some(r);
        self
    }
    pub fn expect(mut self, v: i64) -> Self {
        self.expect_version = Some(v);
        self
    }
    pub fn at(mut self, at: impl Into<String>) -> Self {
        self.at = Some(at.into());
        self
    }
    pub fn by(mut self, by: Option<String>) -> Self {
        self.by = by;
        self
    }
    pub fn effective(mut self, e: impl Into<String>) -> Self {
        self.effective = Some(e.into());
        self
    }
    pub fn actor(mut self, a: Option<String>) -> Self {
        self.actor = a;
        self
    }
    pub fn reason(mut self, r: Option<String>) -> Self {
        self.reason = r;
        self
    }
}

#[derive(Debug, Clone, Default)]
pub struct Upsert {
    pub prior: Option<Row>,
    pub row: Option<Row>,
    pub changed: Vec<String>,
    pub key: Option<String>,
}

pub struct Revs {
    pub local_rev: i64,
    pub dirty: i64,
    pub server_rev: Option<i64>,
}

fn ri(r: Option<&Row>, k: &str) -> Option<i64> {
    r.and_then(|r| r.get(k)).and_then(js::i_of)
}
fn rs(r: &Row, k: &str) -> Option<String> {
    r.get(k).and_then(|v| v.as_str().map(|s| s.to_string()))
}

fn sql_to_json(v: ValueRef) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::from(i),
        ValueRef::Real(f) => js::num(f),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => Value::String(base64::Engine::encode(&base64::engine::general_purpose::STANDARD, b)),
    }
}
/// JSON 값 → SQL 값(바인딩용).
pub fn to_sql(v: &Value) -> SqlV {
    match v {
        Value::Null => SqlV::Null,
        Value::Bool(b) => SqlV::Integer(*b as i64),
        Value::Number(n) => n.as_i64().map(SqlV::Integer).unwrap_or_else(|| SqlV::Real(n.as_f64().unwrap_or(0.0))),
        Value::String(s) => SqlV::Text(s.clone()),
        other => SqlV::Text(js::stringify(other)),
    }
}

pub struct ReadyBackup {
    pub at: String,
    pub path: String,
    pub db_hash: String,
}

pub struct PcStore {
    pub institution: String,
    pub file: String,
    pub permission_warning: Option<String>,
    pub db: Option<Connection>,
    depth: usize,
}

pub fn open_store(file: &str, institution: &str, read_only: bool) -> Result<PcStore> {
    PcStore::open(file, institution, read_only)
}

impl PcStore {
    pub fn open(file: &str, institution: &str, read_only: bool) -> Result<PcStore> {
        let institution = required_s(institution, 40)?;
        let mem = file == ":memory:";
        let fresh = mem || !Path::new(file).exists();
        if !mem {
            if let Some(dir) = Path::new(file).parent() {
                if !dir.as_os_str().is_empty() {
                    std::fs::create_dir_all(dir)?;
                    #[cfg(unix)]
                    {
                        // mkdirSync(mode 0o700) 는 새로 만들 때만 적용된다 — 기존 폴더는 그대로.
                    }
                }
            }
        }
        if read_only && fresh {
            return fail_d("missing", "원본 DB 파일이 없습니다.", json!({ "file": file }));
        }
        let conn = if read_only {
            Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_URI)?
        } else {
            Connection::open(file)?
        };
        let mut st = PcStore { institution: institution.clone(), file: file.to_string(), permission_warning: None, db: Some(conn), depth: 0 };
        let r = st.init(read_only);
        if let Err(e) = r {
            st.close();
            return Err(e);
        }
        if !mem && !read_only {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Err(e) = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600)) {
                    st.permission_warning = Some(e.to_string());
                }
            }
            #[cfg(windows)]
            {
                st.permission_warning = Some("Windows 에서는 chmod 0600 이 적용되지 않습니다. 폴더 ACL 로 보호해 주세요.".into());
            }
        }
        Ok(st)
    }

    fn init(&mut self, read_only: bool) -> Result<()> {
        if !read_only {
            self.conn().execute_batch(PRAGMAS)?;
        } else {
            self.conn().execute_batch("PRAGMA busy_timeout=5000;")?;
        }
        let user_version = self.one("PRAGMA user_version", [])?.and_then(|r| ri(Some(&r), "user_version")).unwrap_or(0);
        let tables: std::collections::HashSet<String> =
            self.all("SELECT name FROM sqlite_master WHERE type='table'", [])?.into_iter().filter_map(|r| rs(&r, "name")).collect();
        if tables.is_empty() && user_version == 0 {
            if read_only {
                return fail_d("missing", "원본 DB 가 비어 있습니다.", json!({ "file": self.file }));
            }
            self.conn().execute_batch("BEGIN IMMEDIATE")?;
            let r = (|| -> Result<()> {
                self.conn().execute_batch(DDL)?;
                self.run("INSERT INTO meta VALUES ('institution',?)", params![self.institution])?;
                self.run("INSERT INTO meta VALUES ('schema',?)", params![SCHEMA_VERSION.to_string()])?;
                self.run("INSERT INTO inbox_cursor(id,last_seq,acked_seq) VALUES (1,0,0)", [])?;
                self.conn().execute_batch(&format!("PRAGMA user_version={}", SCHEMA_VERSION))?;
                self.conn().execute_batch("COMMIT")?;
                Ok(())
            })();
            if let Err(e) = r {
                let _ = self.conn().execute_batch("ROLLBACK");
                return Err(e);
            }
        } else {
            let meta_schema = if tables.contains("meta") {
                self.one("SELECT value FROM meta WHERE key='schema'", [])?.and_then(|r| rs(&r, "value"))
            } else {
                None
            };
            let looks_v1 = tables.contains("programs") || tables.contains("sessions") || meta_schema.as_deref() == Some("1");
            if user_version != SCHEMA_VERSION || looks_v1 || !TABLES.iter().all(|t| tables.contains(*t)) {
                if looks_v1 || user_version < SCHEMA_VERSION {
                    return fail_d(
                        "migration_required",
                        "이전 판(local-first v1) 원본입니다. 이행 절차(migrate-to-pc-original)를 먼저 실행해 주세요.",
                        json!({ "file": self.file, "userVersion": user_version, "metaSchema": meta_schema }),
                    );
                }
                return fail_d(
                    "schema_mismatch",
                    "이 프로그램이 모르는 원본 판입니다. 프로그램을 최신으로 갱신해 주세요.",
                    json!({ "file": self.file, "userVersion": user_version, "expected": SCHEMA_VERSION }),
                );
            }
            let prior = self.one("SELECT value FROM meta WHERE key='institution'", [])?.and_then(|r| rs(&r, "value"));
            if prior.as_deref() != Some(self.institution.as_str()) {
                return fail_d("institution_mismatch", "다른 기관의 원본 DB 입니다.", json!({ "file": self.file, "institution": prior }));
            }
        }
        Ok(())
    }

    // ── 저수준 ─────────────────────────────────────────────
    pub fn conn(&self) -> &Connection {
        self.db.as_ref().expect("store closed")
    }
    pub fn is_open(&self) -> bool {
        self.db.is_some()
    }
    pub fn close(&mut self) {
        if let Some(c) = self.db.take() {
            let _ = c.close();
        }
    }
    pub fn path_buf(&self) -> PathBuf {
        PathBuf::from(&self.file)
    }
    pub fn all<P: rusqlite::Params>(&self, sql: &str, p: P) -> Result<Vec<Row>> {
        let mut stmt = self.conn().prepare(sql)?;
        let names: Vec<String> = stmt.column_names().map(|s| s.to_string()).collect();
        let rows = stmt.query_map(p, |r| {
            let mut m = Map::new();
            for (i, n) in names.iter().enumerate() {
                m.insert(n.clone(), sql_to_json(r.get_ref(i)?));
            }
            Ok(m)
        })?;
        let mut out = vec![];
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }
    pub fn one<P: rusqlite::Params>(&self, sql: &str, p: P) -> Result<Option<Row>> {
        Ok(self.all(sql, p)?.into_iter().next())
    }
    pub fn run<P: rusqlite::Params>(&self, sql: &str, p: P) -> Result<usize> {
        Ok(self.conn().execute(sql, p)?)
    }
    /// 동적 인자(JSON 값 목록)로 실행.
    pub fn all_v(&self, sql: &str, args: &[Value]) -> Result<Vec<Row>> {
        let a: Vec<SqlV> = args.iter().map(to_sql).collect();
        self.all(sql, rusqlite::params_from_iter(a.iter()))
    }
    pub fn run_v(&self, sql: &str, args: &[Value]) -> Result<usize> {
        let a: Vec<SqlV> = args.iter().map(to_sql).collect();
        self.run(sql, rusqlite::params_from_iter(a.iter()))
    }
    pub fn count(&self, sql: &str, p: &[&dyn ToSql]) -> Result<i64> {
        Ok(self.one(sql, p)?.and_then(|r| ri(Some(&r), "n")).unwrap_or(0))
    }
    pub fn exec(&self, sql: &str) -> Result<()> {
        Ok(self.conn().execute_batch(sql)?)
    }

    /// BEGIN IMMEDIATE … COMMIT. 중첩이면 SAVEPOINT.
    pub fn transaction<T>(&mut self, f: impl FnOnce(&mut PcStore) -> Result<T>) -> Result<T> {
        let nested = self.depth > 0;
        let sp = format!("sp{}", self.depth);
        self.exec(&if nested { format!("SAVEPOINT {}", sp) } else { "BEGIN IMMEDIATE".into() })?;
        self.depth += 1;
        let out = f(self);
        let res = match out {
            Ok(v) => match self.exec(&if nested { format!("RELEASE {}", sp) } else { "COMMIT".into() }) {
                Ok(()) => Ok(v),
                Err(e) => {
                    let _ = self.exec(&if nested { format!("ROLLBACK TO {}; RELEASE {}", sp, sp) } else { "ROLLBACK".into() });
                    Err(e)
                }
            },
            Err(e) => {
                let _ = self.exec(&if nested { format!("ROLLBACK TO {}; RELEASE {}", sp, sp) } else { "ROLLBACK".into() });
                Err(e)
            }
        };
        self.depth = self.depth.saturating_sub(1);
        res
    }
    pub fn in_transaction(&self) -> bool {
        self.depth > 0
    }

    /// 작업ID 멱등. request 가 None 이면 {op,key}.
    pub fn operation(
        &mut self,
        operation_id: &str,
        device: &str,
        actor: Option<&str>,
        op: &str,
        key: Option<&str>,
        request: Option<&Value>,
        f: impl FnOnce(&mut PcStore) -> Result<Value>,
    ) -> Result<(bool, Value)> {
        let id = required_s(operation_id, 80)?;
        let hash = match request {
            Some(r) if !r.is_null() => hash_of(r),
            _ => hash_of(&json!({ "op": op, "key": key })),
        };
        let device = device.to_string();
        let actor = actor.map(|s| s.to_string()).unwrap_or_else(|| device.clone());
        let op = op.to_string();
        let key = key.map(|s| s.to_string());
        self.transaction(move |s| {
            if let Some(prior) = s.one("SELECT * FROM operations WHERE id=?", params![id])? {
                if rs(&prior, "hash").as_deref() != Some(hash.as_str()) {
                    return fail_d("conflict", "이미 사용된 작업 번호입니다(내용이 다름).", json!({ "operationId": id, "device": prior.get("device") }));
                }
                return Ok((true, parse(prior.get("result").unwrap_or(&Value::Null))));
            }
            let result = f(s)?;
            s.run("INSERT INTO operations VALUES (?,?,?,?,?)", params![id, text_s(Some(&device), 80)?, hash, js::stringify(&result), now()])?;
            s.audit(Some(&actor), &op, key.as_deref(), &json!({ "operationId": id }))?;
            Ok((false, result))
        })
    }
    pub fn has_operation(&self, id: &str) -> Result<bool> {
        Ok(self.one("SELECT 1 FROM operations WHERE id=?", params![id])?.is_some())
    }
    pub fn audit(&self, actor: Option<&str>, op: &str, key: Option<&str>, detail: &Value) -> Result<()> {
        let actor = text_s(actor, 80)?.filter(|s| !s.is_empty()).unwrap_or_else(|| "pc".into());
        self.run(
            "INSERT INTO audit(at,actor,op,key,detail) VALUES (?,?,?,?,?)",
            params![now(), actor, required_s(op, 80)?, text_s(key, 300)?, jsonv(detail)],
        )?;
        Ok(())
    }
    pub fn recent_audit(&self, limit: i64) -> Result<Vec<Row>> {
        Ok(self
            .all("SELECT * FROM audit ORDER BY seq DESC LIMIT ?", params![limit])?
            .into_iter()
            .map(|mut r| {
                let d = parse(r.get("detail").unwrap_or(&Value::Null));
                r.insert("detail".into(), d);
                r
            })
            .collect())
    }

    // ── meta ───────────────────────────────────────────────
    pub fn get_meta(&self, key: &str) -> Result<Option<String>> {
        Ok(self.one("SELECT value FROM meta WHERE key=?", params![key])?.and_then(|r| rs(&r, "value")))
    }
    pub fn set_meta(&self, key: &str, value: Option<&str>) -> Result<()> {
        if key == "institution" || key == "schema" {
            return fail("forbidden", "기관·스키마 표식은 바꿀 수 없습니다.");
        }
        self.run("INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![required_s(key, 80)?, value])?;
        Ok(())
    }
    pub fn delete_meta(&self, key: &str) -> Result<()> {
        self.run("DELETE FROM meta WHERE key=?", params![key])?;
        Ok(())
    }

    pub fn version(&self, row: Option<&Row>, expected: Option<i64>) -> Result<()> {
        let Some(exp) = expected else { return Ok(()) };
        let current = match row {
            Some(r) => ri(Some(r), "version").or_else(|| ri(Some(r), "local_rev")).unwrap_or(0),
            None => 0,
        };
        if current != exp {
            return fail_d(
                "conflict",
                "다른 작업에서 변경됐습니다. 새로 조회하고 다시 확인해 주세요.",
                json!({ "expected": exp, "current": current, "row": row }),
            );
        }
        Ok(())
    }
    pub fn revs(prior: Option<&Row>, source: &str, server_rev: Option<Option<i64>>, bump: bool) -> Revs {
        let local = source == "pc" || source == "excel";
        Revs {
            local_rev: ri(prior, "local_rev").unwrap_or(0) + if bump { 1 } else { 0 },
            dirty: if local { 1 } else { ri(prior, "dirty").unwrap_or(0) },
            server_rev: match server_rev {
                Some(Some(n)) => Some(n),
                _ => ri(prior, "server_rev"),
            },
        }
    }
    /// push 반영 뒤: dirty 내림 + server_rev. stamp=(recordedAt, recordedBy).
    pub fn mark_synced(&self, kind: &str, key: &str, server_rev: Option<i64>, stamp: Option<(&str, Option<&str>)>) -> Result<usize> {
        let k: Vec<&str> = key.split('|').collect();
        let k0 = k.first().copied().unwrap_or("");
        let k1 = k.get(1).copied().unwrap_or("");
        let k2 = k.get(2).copied().unwrap_or("");
        match kind {
            "class" => self.run("UPDATE classes SET dirty=0, server_rev=COALESCE(?,server_rev) WHERE id=?", params![server_rev, k0]),
            "member" => self.run("UPDATE members SET dirty=0, server_rev=COALESCE(?,server_rev) WHERE member_no=?", params![server_rev, k0]),
            "enrollment" => self.run("UPDATE enrollments SET dirty=0, server_rev=COALESCE(?,server_rev) WHERE class_id=? AND member_no=?", params![server_rev, k0, k1]),
            "attendance" => match stamp {
                Some((at, by)) if !at.is_empty() => self.run(
                    "UPDATE attendance SET dirty=0, server_rev=COALESCE(?,server_rev), recorded_at=?, recorded_by=? WHERE class_id=? AND member_no=? AND session_date=?",
                    params![server_rev, text_s(Some(at), 40)?, text_s(by, 80)?, k0, k1, k2],
                ),
                _ => self.run("UPDATE attendance SET dirty=0, server_rev=COALESCE(?,server_rev) WHERE class_id=? AND member_no=? AND session_date=?", params![server_rev, k0, k1, k2]),
            },
            _ => fail_d("invalid", "알 수 없는 종류입니다.", json!({ "kind": kind })),
        }
    }

    // ── 수업 ───────────────────────────────────────────────
    pub fn get_class(&self, id: &str) -> Result<Option<Row>> {
        self.one("SELECT * FROM classes WHERE id=?", params![id])
    }
    pub fn upsert_class(&self, input: &Value, o: W) -> Result<Upsert> {
        let source = o.source.clone().unwrap_or_else(|| "pc".into());
        one_of(&source, EVENT_SOURCE, "출처")?;
        let p = snake(input);
        let id = required(g(&p, "id"), 40)?;
        let prior = self.get_class(&id)?;
        self.version(prior.as_ref(), o.expect_version)?;
        let mut next = Map::new();
        next.insert(
            "name".into(),
            match &prior {
                Some(pr) => text(g(&p, "name"), 200)?.map(Value::String).unwrap_or_else(|| pr.get("name").cloned().unwrap_or(Value::Null)),
                None => Value::String(required(g(&p, "name"), 200)?),
            },
        );
        for (f, max) in [("term", 80), ("day", 40), ("recurrence", 40), ("anchor_date", 10), ("time", 40), ("start_time", 10), ("end_time", 10), ("place", 200), ("tch", 100), ("mgr", 100)] {
            next.insert(f.into(), text(g(&p, f), max)?.map(Value::String).unwrap_or(Value::Null));
        }
        next.insert("cap".into(), int(g(&p, "cap"))?.map(Value::from).unwrap_or(Value::Null));
        let mut merged = prior.clone().unwrap_or_default();
        for (k, v) in next {
            if !v.is_null() || prior.is_none() || p.contains_key(&k) {
                merged.insert(k, v);
            }
        }
        let changed = changed_fields(prior.as_ref(), &merged, CLASS_FIELDS);
        let r = PcStore::revs(prior.as_ref(), &source, o.server_rev, prior.is_none() || !changed.is_empty());
        let vals: Vec<Value> = CLASS_FIELDS.iter().map(|f| merged.get(*f).cloned().unwrap_or(Value::Null)).collect();
        if prior.is_none() {
            let mut a = vec![Value::String(id.clone())];
            a.extend(vals);
            a.extend([json!(r.server_rev), json!(r.local_rev), json!(r.dirty)]);
            self.run_v("INSERT INTO classes(id,name,term,day,recurrence,anchor_date,time,start_time,end_time,place,tch,mgr,cap,server_rev,local_rev,dirty,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)", &a)?;
        } else if !changed.is_empty() || o.server_rev.is_some() {
            let mut a = vals;
            a.extend([json!(r.server_rev), json!(r.local_rev), json!(r.dirty), json!(if changed.is_empty() { 0 } else { 1 }), Value::String(id.clone())]);
            let sets = CLASS_FIELDS.iter().map(|f| format!("{}=?", f)).collect::<Vec<_>>().join(",");
            self.run_v(&format!("UPDATE classes SET {}, server_rev=?, local_rev=?, dirty=?, version=version+? WHERE id=?", sets), &a)?;
        }
        Ok(Upsert { prior, row: self.get_class(&id)?, changed, key: None })
    }
    pub fn end_class(&self, id: &str, o: W) -> Result<Upsert> {
        let id = required_s(id, 40)?;
        let prior = self.get_class(&id)?;
        let Some(pr) = prior.clone() else { return fail_d("missing", "수업이 없습니다.", json!({ "id": id })) };
        self.version(Some(&pr), o.expect_version)?;
        let ended = rs(&pr, "status").as_deref() == Some("ended");
        if !ended {
            let r = PcStore::revs(Some(&pr), o.source.as_deref().unwrap_or("web"), None, true);
            self.run(
                "UPDATE classes SET status='ended', ended_at=?, ended_by=?, local_rev=?, dirty=?, version=version+1 WHERE id=?",
                params![o.at.clone().unwrap_or_else(now), text_s(o.by.as_deref(), 80)?, r.local_rev, r.dirty, id],
            )?;
        }
        Ok(Upsert { prior, row: self.get_class(&id)?, changed: if ended { vec![] } else { vec!["status".into()] }, key: None })
    }
    pub fn reopen_class(&self, id: &str, o: W) -> Result<Upsert> {
        let id = required_s(id, 40)?;
        let prior = self.get_class(&id)?;
        let Some(pr) = prior.clone() else { return fail_d("missing", "수업이 없습니다.", json!({ "id": id })) };
        let ended = rs(&pr, "status").as_deref() == Some("ended");
        if ended {
            let r = PcStore::revs(Some(&pr), o.source.as_deref().unwrap_or("web"), None, true);
            self.run("UPDATE classes SET status='active', ended_at=NULL, ended_by=NULL, local_rev=?, dirty=?, version=version+1 WHERE id=?", params![r.local_rev, r.dirty, id])?;
        }
        Ok(Upsert { prior, row: self.get_class(&id)?, changed: if ended { vec!["status".into()] } else { vec![] }, key: None })
    }
    pub fn list_classes(&self, include_ended: bool) -> Result<Vec<Row>> {
        self.all(&format!("SELECT * FROM classes {} ORDER BY name, id", if include_ended { "" } else { "WHERE status='active'" }), [])
    }

    // ── 회원 ───────────────────────────────────────────────
    pub fn get_member(&self, no: &str) -> Result<Option<Row>> {
        self.one("SELECT * FROM members WHERE member_no=?", params![no])
    }
    pub fn upsert_member(&self, input: &Value, o: W) -> Result<Upsert> {
        let source = o.source.clone().unwrap_or_else(|| "pc".into());
        one_of(&source, EVENT_SOURCE, "출처")?;
        let p = snake(input);
        let no = required(g(&p, "member_no"), 40)?;
        let prior = self.get_member(&no)?;
        self.version(prior.as_ref(), o.expect_version)?;
        let pv = |k: &str| prior.as_ref().and_then(|r| r.get(k)).cloned();
        let name = match &prior {
            Some(pr) => text(g(&p, "name"), 100)?.map(Value::String).unwrap_or_else(|| pr.get("name").cloned().unwrap_or(Value::Null)),
            None => Value::String(required(g(&p, "name"), 100)?),
        };
        let flag = |k: &str| -> Value {
            match p.get(k) {
                None => pv(k).filter(|v| !v.is_null()).unwrap_or(json!(0)),
                Some(v) => json!(if js::truthy(v) { 1 } else { 0 }),
            }
        };
        let name_broken = flag("name_broken");
        let opt_out = flag("opt_out");
        let phone = match p.get("phone") {
            None => pv("phone").unwrap_or(Value::Null),
            Some(v) => text(v, 30)?.map(Value::String).unwrap_or(Value::Null),
        };
        let mut next = Map::new();
        next.insert("name".into(), name.clone());
        next.insert("name_broken".into(), name_broken.clone());
        next.insert("phone".into(), phone.clone());
        next.insert("opt_out".into(), opt_out.clone());
        let changed = changed_fields(prior.as_ref(), &next, MEMBER_FIELDS);
        let r = PcStore::revs(prior.as_ref(), &source, o.server_rev, prior.is_none() || !changed.is_empty());
        if prior.is_none() {
            self.run_v(
                "INSERT INTO members(member_no,name,name_broken,phone,opt_out,server_rev,local_rev,dirty,version) VALUES (?,?,?,?,?,?,?,?,1)",
                &[json!(no), name, name_broken, phone, opt_out, json!(r.server_rev), json!(r.local_rev), json!(r.dirty)],
            )?;
        } else if !changed.is_empty() || o.server_rev.is_some() {
            self.run_v(
                "UPDATE members SET name=?,name_broken=?,phone=?,opt_out=?,server_rev=?,local_rev=?,dirty=?,version=version+? WHERE member_no=?",
                &[name, name_broken, phone, opt_out, json!(r.server_rev), json!(r.local_rev), json!(r.dirty), json!(if changed.is_empty() { 0 } else { 1 }), json!(no)],
            )?;
        }
        Ok(Upsert { prior, row: self.get_member(&no)?, changed, key: None })
    }
    /// member.assigned: tmp 키 → 정식 회원번호. on_existing: "fail" | "merge".
    pub fn assign_member_no(&mut self, tmp_key: &str, member_no: &str, on_existing: &str, actor: &str) -> Result<Value> {
        let from = required_s(tmp_key, 60)?;
        let to = required_s(member_no, 40)?;
        one_of(on_existing, &["fail", "merge"], "onExisting")?;
        if from == to {
            return Ok(json!({ "changes": 0, "merged": false, "collisions": {} }));
        }
        if self.get_member(&from)?.is_none() {
            return fail_d("missing", "임시 회원이 없습니다.", json!({ "tmpKey": from }));
        }
        let collisions = json!({
            "members": if self.get_member(&to)?.is_some() { 1 } else { 0 },
            "enrollments": self.count("SELECT COUNT(*) n FROM enrollments a JOIN enrollments b ON a.class_id=b.class_id WHERE a.member_no=? AND b.member_no=?", &[&from, &to])?,
            "attendance": self.count("SELECT COUNT(*) n FROM attendance a JOIN attendance b ON a.class_id=b.class_id AND a.session_date=b.session_date WHERE a.member_no=? AND b.member_no=?", &[&from, &to])?,
            "absence_notices": self.count("SELECT COUNT(*) n FROM absence_notices a JOIN absence_notices b ON a.class_id=b.class_id AND a.session_date=b.session_date WHERE a.member_no=? AND b.member_no=?", &[&from, &to])?,
        });
        let any = collisions.as_object().unwrap().values().any(|n| n.as_i64().unwrap_or(0) > 0);
        if any && on_existing == "fail" {
            return fail_d("conflict", "대상 회원번호에 이미 행이 있습니다.", json!({ "tmpKey": from, "memberNo": to, "collisions": collisions }));
        }
        let actor = actor.to_string();
        self.transaction(move |s| {
            s.exec("PRAGMA defer_foreign_keys=ON")?;
            let mut changes = 0usize;
            if collisions["members"].as_i64() == Some(0) {
                changes += s.run("UPDATE members SET member_no=? WHERE member_no=?", params![to, from])?;
            }
            changes += s.run("UPDATE attendance SET deleted_at=COALESCE(deleted_at,?), deleted_by=COALESCE(deleted_by,'merged') WHERE member_no=? AND EXISTS(SELECT 1 FROM attendance b WHERE b.member_no=? AND b.class_id=attendance.class_id AND b.session_date=attendance.session_date)", params![now(), from, to])?;
            changes += s.run("UPDATE attendance SET member_no=? WHERE member_no=? AND NOT EXISTS(SELECT 1 FROM attendance b WHERE b.member_no=? AND b.class_id=attendance.class_id AND b.session_date=attendance.session_date)", params![to, from, to])?;
            for e in s.all("SELECT class_id, status FROM enrollments WHERE member_no=? AND EXISTS(SELECT 1 FROM enrollments b WHERE b.member_no=? AND b.class_id=enrollments.class_id)", params![from, to])? {
                if rs(&e, "status").as_deref() != Some("inactive") {
                    let cid = rs(&e, "class_id").unwrap_or_default();
                    s.run("UPDATE enrollments SET status='inactive', local_rev=local_rev+1 WHERE class_id=? AND member_no=?", params![cid, from])?;
                    s.run("INSERT INTO enrollment_events(class_id,member_no,status,effective,actor,source,reason) VALUES (?,?,'inactive',?,?,'pc','merged')", params![cid, from, now(), text_s(Some(&actor), 80)?])?;
                    changes += 1;
                }
            }
            changes += s.run("UPDATE enrollments SET member_no=? WHERE member_no=? AND NOT EXISTS(SELECT 1 FROM enrollments b WHERE b.member_no=? AND b.class_id=enrollments.class_id)", params![to, from, to])?;
            changes += s.run("UPDATE enrollment_events SET member_no=? WHERE member_no=? AND NOT EXISTS(SELECT 1 FROM enrollments e WHERE e.member_no=? AND e.class_id=enrollment_events.class_id)", params![to, from, from])?;
            changes += s.run("UPDATE absence_notices SET member_no=? WHERE member_no=? AND NOT EXISTS(SELECT 1 FROM absence_notices b WHERE b.member_no=? AND b.class_id=absence_notices.class_id AND b.session_date=absence_notices.session_date)", params![to, from, to])?;
            for t in ["interventions", "memos", "analysis_actions"] {
                changes += s.run(&format!("UPDATE {} SET member_no=? WHERE member_no=?", t), params![to, from])?;
            }
            s.audit(Some(&actor), "member.assigned", Some(&to), &json!({ "tmpKey": from, "merged": any, "collisions": collisions }))?;
            Ok(json!({ "changes": changes, "merged": any, "collisions": collisions }))
        })
    }
    pub fn list_members(&self) -> Result<Vec<Row>> {
        self.all("SELECT * FROM members ORDER BY name, member_no", [])
    }

    // ── 등록 ───────────────────────────────────────────────
    pub fn get_enrollment(&self, c: &str, m: &str) -> Result<Option<Row>> {
        self.one("SELECT * FROM enrollments WHERE class_id=? AND member_no=?", params![c, m])
    }
    pub fn upsert_enrollment(&self, input: &Value, o: W) -> Result<Upsert> {
        let source = o.source.clone().unwrap_or_else(|| "pc".into());
        one_of(&source, EVENT_SOURCE, "출처")?;
        let p = snake(input);
        let class_id = required(g(&p, "class_id"), 40)?;
        let member_no = required(g(&p, "member_no"), 60)?;
        let status = one_of_v(g(&p, "status"), ENROLLMENT_STATUS, "등록 상태")?;
        let prior = self.get_enrollment(&class_id, &member_no)?;
        self.version(prior.as_ref(), o.expect_version)?;
        let changed: Vec<String> = if prior.as_ref().and_then(|r| rs(r, "status")).as_deref() == Some(status.as_str()) { vec![] } else { vec!["status".into()] };
        let r = PcStore::revs(prior.as_ref(), &source, o.server_rev, prior.is_none() || !changed.is_empty());
        if prior.is_none() {
            self.run("INSERT INTO enrollments(class_id,member_no,status,server_rev,local_rev,dirty) VALUES (?,?,?,?,?,?)", params![class_id, member_no, status, r.server_rev, r.local_rev, r.dirty])?;
        } else if !changed.is_empty() || o.server_rev.is_some() {
            self.run("UPDATE enrollments SET status=?,server_rev=?,local_rev=?,dirty=? WHERE class_id=? AND member_no=?", params![status, r.server_rev, r.local_rev, r.dirty, class_id, member_no])?;
        }
        if !changed.is_empty() {
            self.run(
                "INSERT INTO enrollment_events(class_id,member_no,status,effective,actor,source,reason) VALUES (?,?,?,?,?,?,?)",
                params![class_id, member_no, status, o.effective.clone().unwrap_or_else(now), text_s(o.actor.as_deref(), 80)?, source, text_s(o.reason.as_deref(), 500)?],
            )?;
        }
        Ok(Upsert { prior, row: self.get_enrollment(&class_id, &member_no)?, changed, key: None })
    }
    pub fn remove_enrollment(&self, class_id: &str, member_no: &str, mut o: W) -> Result<Upsert> {
        if self.get_enrollment(class_id, member_no)?.is_none() {
            return Ok(Upsert::default());
        }
        if o.source.is_none() {
            o.source = Some("web".into());
        }
        self.upsert_enrollment(&json!({ "classId": class_id, "memberNo": member_no, "status": "inactive" }), o)
    }
    pub fn enrollment_history(&self, c: &str, m: &str) -> Result<Vec<Row>> {
        self.all("SELECT * FROM enrollment_events WHERE class_id=? AND member_no=? ORDER BY effective, seq", params![c, m])
    }
    pub fn active_at(&self, c: &str, m: &str, at: &str) -> Result<bool> {
        Ok(self
            .one("SELECT status FROM enrollment_events WHERE class_id=? AND member_no=? AND effective<=? ORDER BY effective DESC, seq DESC LIMIT 1", params![c, m, at])?
            .and_then(|r| rs(&r, "status"))
            .as_deref()
            == Some("active"))
    }

    // ── 출결 ───────────────────────────────────────────────
    pub fn get_attendance(&self, c: &str, m: &str, d: &str) -> Result<Option<Row>> {
        self.one("SELECT * FROM attendance WHERE class_id=? AND member_no=? AND session_date=?", params![c, m, d])
    }
    pub fn set_attendance(&self, input: &Value, o: W) -> Result<Upsert> {
        let source = o.source.clone().unwrap_or_else(|| "pc".into());
        one_of(&source, EVENT_SOURCE, "출처")?;
        let p = snake(input);
        let class_id = required(g(&p, "class_id"), 40)?;
        let member_no = required(g(&p, "member_no"), 60)?;
        let session_date = date_key(g(&p, "session_date"))?;
        let st = g(&p, "status");
        let status: Option<String> = if st.is_null() || st.as_str() == Some("") { None } else { Some(one_of_v(st, ATTENDANCE_STATUS, "출결 상태")?) };
        let prior = self.get_attendance(&class_id, &member_no, &session_date)?;
        self.version(prior.as_ref(), o.expect_version)?;
        let prior_status = prior.as_ref().and_then(|r| rs(r, "status"));
        let round_no: Value = match p.get("round_no") {
            None => prior.as_ref().and_then(|r| r.get("round_no")).cloned().unwrap_or(Value::Null),
            Some(v) => int(v)?.map(Value::from).unwrap_or(Value::Null),
        };
        let recorded_at: Value = match text(g(&p, "recorded_at"), 40)? {
            Some(s) => Value::String(s),
            None => {
                if status == prior_status {
                    prior.as_ref().and_then(|r| r.get("recorded_at")).cloned().unwrap_or(Value::Null)
                } else {
                    Value::String(now())
                }
            }
        };
        let recorded_by: Value = match text(g(&p, "recorded_by"), 80)? {
            Some(s) => Value::String(s),
            None => prior.as_ref().and_then(|r| r.get("recorded_by")).cloned().unwrap_or(Value::Null),
        };
        let mut next = Map::new();
        next.insert("round_no".into(), round_no.clone());
        next.insert("status".into(), status.clone().map(Value::String).unwrap_or(Value::Null));
        next.insert("recorded_at".into(), recorded_at.clone());
        next.insert("recorded_by".into(), recorded_by.clone());
        next.insert("deleted_at".into(), Value::Null);
        next.insert("deleted_by".into(), Value::Null);
        let changed = changed_fields(prior.as_ref(), &next, &["status", "round_no", "recorded_by", "deleted_at"]);
        let r = PcStore::revs(prior.as_ref(), &source, o.server_rev, prior.is_none() || !changed.is_empty());
        let stv = status.clone().map(Value::String).unwrap_or(Value::Null);
        if prior.is_none() {
            self.run_v(
                "INSERT INTO attendance(class_id,member_no,session_date,round_no,status,recorded_at,recorded_by,server_rev,local_rev,dirty) VALUES (?,?,?,?,?,?,?,?,?,?)",
                &[json!(class_id), json!(member_no), json!(session_date), round_no, stv, recorded_at, recorded_by, json!(r.server_rev), json!(r.local_rev), json!(r.dirty)],
            )?;
        } else if !changed.is_empty() || o.server_rev.is_some() {
            self.run_v(
                "UPDATE attendance SET round_no=?,status=?,recorded_at=?,recorded_by=?,deleted_at=NULL,deleted_by=NULL,server_rev=?,local_rev=?,dirty=? WHERE class_id=? AND member_no=? AND session_date=?",
                &[round_no, stv, recorded_at, recorded_by, json!(r.server_rev), json!(r.local_rev), json!(r.dirty), json!(class_id), json!(member_no), json!(session_date)],
            )?;
        }
        Ok(Upsert { prior, row: self.get_attendance(&class_id, &member_no, &session_date)?, changed, key: Some(att_key(&class_id, &member_no, &session_date)) })
    }
    pub fn clear_attendance(&self, input: &Value, o: W) -> Result<Upsert> {
        let source = o.source.clone().unwrap_or_else(|| "web".into());
        one_of(&source, EVENT_SOURCE, "출처")?;
        let p = snake(input);
        let class_id = required(g(&p, "class_id"), 40)?;
        let member_no = required(g(&p, "member_no"), 60)?;
        let session_date = date_key(g(&p, "session_date"))?;
        let key = att_key(&class_id, &member_no, &session_date);
        let prior = self.get_attendance(&class_id, &member_no, &session_date)?;
        self.version(prior.as_ref(), o.expect_version)?;
        let Some(pr) = prior.clone() else { return Ok(Upsert { key: Some(key), ..Default::default() }) };
        let was_deleted = !pr.get("deleted_at").unwrap_or(&Value::Null).is_null();
        if !was_deleted {
            let r = PcStore::revs(Some(&pr), &source, None, true);
            self.run(
                "UPDATE attendance SET deleted_at=?,deleted_by=?,local_rev=?,dirty=? WHERE class_id=? AND member_no=? AND session_date=?",
                params![o.at.clone().unwrap_or_else(now), text_s(o.by.as_deref(), 80)?, r.local_rev, r.dirty, class_id, member_no, session_date],
            )?;
        }
        Ok(Upsert { prior, row: self.get_attendance(&class_id, &member_no, &session_date)?, changed: if was_deleted { vec![] } else { vec!["deleted_at".into()] }, key: Some(key) })
    }
    pub fn restore_attendance(&self, input: &Value, o: W) -> Result<Upsert> {
        let p = snake(input);
        let class_id = required(g(&p, "class_id"), 40)?;
        let member_no = required(g(&p, "member_no"), 60)?;
        let session_date = date_key(g(&p, "session_date"))?;
        let prior = self.get_attendance(&class_id, &member_no, &session_date)?;
        let Some(pr) = prior.clone() else {
            return fail_d("missing", "출결 행이 없습니다.", json!({ "classId": class_id, "memberNo": member_no, "sessionDate": session_date }));
        };
        let was_deleted = !pr.get("deleted_at").unwrap_or(&Value::Null).is_null();
        if was_deleted {
            let r = PcStore::revs(Some(&pr), o.source.as_deref().unwrap_or("pc"), None, true);
            self.run("UPDATE attendance SET deleted_at=NULL,deleted_by=NULL,local_rev=?,dirty=? WHERE class_id=? AND member_no=? AND session_date=?", params![r.local_rev, r.dirty, class_id, member_no, session_date])?;
        }
        Ok(Upsert {
            prior,
            row: self.get_attendance(&class_id, &member_no, &session_date)?,
            changed: if was_deleted { vec!["deleted_at".into()] } else { vec![] },
            key: Some(att_key(&class_id, &member_no, &session_date)),
        })
    }
    pub fn upsert_absence_notice(&self, class_id: &str, member_no: &str, session_date: &str, submitted_at: Option<&str>, method: Option<&str>) -> Result<()> {
        self.run(
            "INSERT INTO absence_notices VALUES (?,?,?,?,?) ON CONFLICT(class_id,member_no,session_date) DO UPDATE SET submitted_at=excluded.submitted_at, method=excluded.method",
            params![required_s(class_id, 40)?, required_s(member_no, 60)?, date_key_s(session_date)?, text_s(submitted_at, 40)?, text_s(method, 40)?],
        )?;
        Ok(())
    }

    // ── 개입·메모·대처 ─────────────────────────────────────
    fn iv_row(mut r: Row) -> Row {
        let reasons = parse(r.get("reasons").unwrap_or(&Value::Null));
        r.insert("reasons".into(), if reasons.is_null() { json!([]) } else { reasons });
        r
    }
    pub fn get_intervention(&self, id: &str) -> Result<Option<Row>> {
        Ok(self.one("SELECT * FROM interventions WHERE id=?", params![id])?.map(Self::iv_row))
    }
    pub fn record_intervention(&self, input: &Value, source: &str) -> Result<Upsert> {
        one_of(source, INTERVENTION_SOURCE, "출처")?;
        let p = snake(input);
        let id = required(g(&p, "id"), 80)?;
        if let Some(prior) = self.get_intervention(&id)? {
            return Ok(Upsert { prior: Some(prior.clone()), row: Some(prior), changed: vec![], key: None });
        }
        let mut reasons: Vec<String> = vec![];
        if let Value::Array(a) = g(&p, "reasons") {
            for x in a {
                let r = required(x, 40)?;
                if !reasons.contains(&r) {
                    reasons.push(r);
                }
            }
        }
        let recorded_at = text(g(&p, "recorded_at"), 40)?.filter(|s| !s.is_empty()).unwrap_or_else(now);
        self.run(
            "INSERT INTO interventions(id,class_id,member_no,session_date,action,reasons,recorded_by,recorded_at,source) VALUES (?,?,?,?,?,?,?,?,?)",
            params![
                id,
                required(g(&p, "class_id"), 40)?,
                required(g(&p, "member_no"), 60)?,
                date_key(g(&p, "session_date"))?,
                required(g(&p, "action"), 40)?,
                js::stringify(&json!(reasons)),
                required(g(&p, "recorded_by"), 80)?,
                recorded_at,
                source
            ],
        )?;
        Ok(Upsert { prior: None, row: self.get_intervention(&id)?, changed: vec!["id".into()], key: None })
    }
    pub fn delete_intervention(&self, id: &str, deleted_at: Option<&str>, deleted_by: Option<&str>) -> Result<Upsert> {
        let id = required_s(id, 80)?;
        let prior = self.get_intervention(&id)?;
        let Some(pr) = prior.clone() else { return fail_d("missing", "개입 기록이 없습니다.", json!({ "id": id })) };
        let was = !pr.get("deleted_at").unwrap_or(&Value::Null).is_null();
        if !was {
            self.run("UPDATE interventions SET deleted_at=?,deleted_by=? WHERE id=?", params![deleted_at.map(|s| s.to_string()).unwrap_or_else(now), text_s(deleted_by, 80)?, id])?;
        }
        Ok(Upsert { prior, row: self.get_intervention(&id)?, changed: if was { vec![] } else { vec!["deleted_at".into()] }, key: None })
    }
    /// 조회. filter 키: sessionDate, memberNo, classId, from, to, includeDeleted(bool), limit.
    pub fn list_interventions(&self, f: &Value) -> Result<Vec<Row>> {
        let mut wh: Vec<&str> = vec![];
        let mut args: Vec<Value> = vec![];
        let s = |k: &str| f.get(k).filter(|v| js::truthy(v)).cloned();
        if let Some(v) = s("sessionDate") {
            wh.push("session_date=?");
            args.push(json!(date_key(&v)?));
        }
        if let Some(v) = s("memberNo") {
            wh.push("member_no=?");
            args.push(v);
        }
        if let Some(v) = s("classId") {
            wh.push("class_id=?");
            args.push(v);
        }
        if let Some(v) = s("from") {
            wh.push("session_date>=?");
            args.push(json!(date_key(&v)?));
        }
        if let Some(v) = s("to") {
            wh.push("session_date<=?");
            args.push(json!(date_key(&v)?));
        }
        if !f.get("includeDeleted").map(js::truthy).unwrap_or(false) {
            wh.push("deleted_at IS NULL");
        }
        args.push(json!(f.get("limit").and_then(js::i_of).unwrap_or(500)));
        let w = if wh.is_empty() { String::new() } else { format!("WHERE {}", wh.join(" AND ")) };
        Ok(self.all_v(&format!("SELECT * FROM interventions {} ORDER BY recorded_at DESC LIMIT ?", w), &args)?.into_iter().map(Self::iv_row).collect())
    }
    pub fn add_memo(&self, memo: &str, session_date: Option<&str>, class_id: Option<&str>, member_no: Option<&str>, written_by: Option<&str>, written_at: Option<&str>) -> Result<i64> {
        self.run(
            "INSERT INTO memos(written_at,session_date,class_id,member_no,memo,written_by) VALUES (?,?,?,?,?,?)",
            params![
                written_at.map(|s| s.to_string()).unwrap_or_else(now),
                match session_date {
                    Some(d) if !d.is_empty() => Some(date_key_s(d)?),
                    _ => None,
                },
                text_s(class_id, 40)?,
                text_s(member_no, 60)?,
                required_s(memo, 4000)?,
                text_s(written_by, 80)?
            ],
        )?;
        Ok(self.conn().last_insert_rowid())
    }
    pub fn list_memos(&self, member_no: Option<&str>, class_id: Option<&str>, session_date: Option<&str>, limit: i64) -> Result<Vec<Row>> {
        let mut wh: Vec<&str> = vec![];
        let mut args: Vec<Value> = vec![];
        if let Some(v) = member_no.filter(|s| !s.is_empty()) {
            wh.push("member_no=?");
            args.push(json!(v));
        }
        if let Some(v) = class_id.filter(|s| !s.is_empty()) {
            wh.push("class_id=?");
            args.push(json!(v));
        }
        if let Some(v) = session_date.filter(|s| !s.is_empty()) {
            wh.push("session_date=?");
            args.push(json!(date_key_s(v)?));
        }
        args.push(json!(limit));
        let w = if wh.is_empty() { String::new() } else { format!("WHERE {}", wh.join(" AND ")) };
        self.all_v(&format!("SELECT * FROM memos {} ORDER BY written_at DESC, id DESC LIMIT ?", w), &args)
    }
    pub fn record_analysis_action(&self, id: &str, member_no: &str, action: &str, recorded_by: Option<&str>, recorded_at: Option<&str>, result_month: Option<&str>) -> Result<Upsert> {
        let id = required_s(id, 80)?;
        if let Some(prior) = self.one("SELECT * FROM analysis_actions WHERE id=?", params![id])? {
            return Ok(Upsert { prior: Some(prior.clone()), row: Some(prior), changed: vec![], key: None });
        }
        self.run(
            "INSERT INTO analysis_actions VALUES (?,?,?,?,?,?)",
            params![id, required_s(member_no, 60)?, required_s(action, 40)?, text_s(recorded_by, 80)?, recorded_at.map(|s| s.to_string()).unwrap_or_else(now), text_s(result_month, 7)?],
        )?;
        Ok(Upsert { prior: None, row: self.one("SELECT * FROM analysis_actions WHERE id=?", params![id])?, changed: vec!["id".into()], key: None })
    }
    pub fn list_analysis_actions(&self, member_no: Option<&str>, result_month: Option<&str>) -> Result<Vec<Row>> {
        let mut wh: Vec<&str> = vec![];
        let mut args: Vec<Value> = vec![];
        if let Some(v) = member_no.filter(|s| !s.is_empty()) {
            wh.push("member_no=?");
            args.push(json!(v));
        }
        if let Some(v) = result_month.filter(|s| !s.is_empty()) {
            wh.push("result_month=?");
            args.push(json!(v));
        }
        let w = if wh.is_empty() { String::new() } else { format!("WHERE {}", wh.join(" AND ")) };
        self.all_v(&format!("SELECT * FROM analysis_actions {} ORDER BY recorded_at DESC", w), &args)
    }

    // ── 문자 발송 이력 ─────────────────────────────────────
    pub fn sms_log_get(&self, key: &str) -> Result<Option<Row>> {
        self.one("SELECT * FROM sms_log WHERE key=?", params![key])
    }
    pub fn sms_log_seen(&self, key: &str, first_seen_at: Option<&str>, kind: Option<&str>) -> Result<()> {
        self.run(
            "INSERT INTO sms_log(key,first_seen_at,kind) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET first_seen_at=COALESCE(sms_log.first_seen_at,excluded.first_seen_at), kind=COALESCE(excluded.kind,sms_log.kind)",
            params![required_s(key, 300)?, first_seen_at.map(|s| s.to_string()).unwrap_or_else(now), text_s(kind, 40)?],
        )?;
        Ok(())
    }
    pub fn sms_log_sent(&self, key: &str, sent_at: Option<&str>, kind: Option<&str>) -> Result<()> {
        let at = sent_at.map(|s| s.to_string()).unwrap_or_else(now);
        self.run(
            "INSERT INTO sms_log(key,sent_at,first_seen_at,kind) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET sent_at=excluded.sent_at, kind=COALESCE(excluded.kind,sms_log.kind)",
            params![required_s(key, 300)?, at, at, text_s(kind, 40)?],
        )?;
        Ok(())
    }

    // ── 설정 사본 ──────────────────────────────────────────
    pub fn put_terms(&mut self, input: &Value) -> Result<Value> {
        let cal = match input.get("termCalendar") {
            Some(c) if c.is_object() => c.clone(),
            _ => input.clone(),
        };
        let terms: Vec<Value> = cal.get("terms").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let overrides: Vec<Value> = match cal.get("classOverrides") {
            Some(Value::Object(m)) => m
                .iter()
                .map(|(k, v)| {
                    let mut o = Map::new();
                    o.insert("classId".into(), json!(k));
                    if let Value::Object(vm) = v {
                        for (a, b) in vm {
                            o.insert(a.clone(), b.clone());
                        }
                    }
                    Value::Object(o)
                })
                .collect(),
            _ => cal.get("classTerms").and_then(|v| v.as_array()).cloned().unwrap_or_default(),
        };
        let loose: Vec<Value> = cal.get("breaks").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        fn d(a: &Value, b: Option<&Value>) -> Result<Option<String>> {
            let v = if !a.is_null() { a } else { b.unwrap_or(&Value::Null) };
            if v.is_null() {
                Ok(None)
            } else {
                Ok(Some(date_key(v)?))
            }
        }
        fn alt<'a>(o: &'a Value, k1: &str, k2: &str) -> Option<&'a Value> {
            match o.get(k1) {
                Some(v) if !v.is_null() => Some(v),
                _ => o.get(k2),
            }
        }
        self.transaction(move |s| {
            s.exec("DELETE FROM terms; DELETE FROM class_terms; DELETE FROM term_breaks;")?;
            let mut seen = std::collections::HashSet::new();
            let mut nb = 0;
            let mut put_break = |s: &PcStore, scope: &Value, owner: &Value, b: &Value, i: usize| -> Result<()> {
                let id = int(js::get(b, "id"))?;
                if let Some(id) = id {
                    if !seen.insert(id) {
                        return fail_d("invalid", "방학 id 가 겹칩니다.", json!({ "id": id }));
                    }
                }
                let scope = one_of_v(scope, &["term", "class"], "scope")?;
                let sort = match b.get("sort") {
                    Some(v) if !v.is_null() => int(v)?,
                    _ => Some(i as i64),
                };
                s.run(
                    "INSERT INTO term_breaks(id,scope,owner_id,name,start_date,end_date,sort) VALUES (?,?,?,?,?,?,?)",
                    params![
                        id,
                        scope,
                        required(owner, 80)?,
                        text(js::get(b, "name"), 100)?.unwrap_or_default(),
                        d(js::get(b, "start"), alt(b, "startDate", "start_date"))?,
                        d(js::get(b, "end"), alt(b, "endDate", "end_date"))?,
                        sort
                    ],
                )?;
                Ok(())
            };
            for (i, t) in terms.iter().enumerate() {
                let sort = match t.get("sort") {
                    Some(v) if !v.is_null() => int(v)?,
                    _ => Some(i as i64),
                };
                s.run(
                    "INSERT INTO terms VALUES (?,?,?,?,?)",
                    params![required(js::get(t, "id"), 80)?, text(js::get(t, "name"), 100)?, d(js::get(t, "start"), alt(t, "startDate", "start_date"))?, d(js::get(t, "end"), alt(t, "endDate", "end_date"))?, sort],
                )?;
                if let Some(bs) = t.get("breaks").and_then(|v| v.as_array()) {
                    for (j, b) in bs.iter().enumerate() {
                        put_break(s, &json!("term"), js::get(t, "id"), b, j)?;
                        nb += 1;
                    }
                }
            }
            for c in &overrides {
                let cid_v = alt(c, "classId", "class_id").cloned().unwrap_or(Value::Null);
                let class_id = required(&cid_v, 40)?;
                s.run("INSERT INTO class_terms VALUES (?,?,?)", params![class_id, d(js::get(c, "start"), alt(c, "startDate", "start_date"))?, d(js::get(c, "end"), alt(c, "endDate", "end_date"))?])?;
                if let Some(bs) = c.get("breaks").and_then(|v| v.as_array()) {
                    for (j, b) in bs.iter().enumerate() {
                        put_break(s, &json!("class"), &json!(class_id), b, j)?;
                        nb += 1;
                    }
                }
            }
            for (i, b) in loose.iter().enumerate() {
                let owner = alt(b, "ownerId", "owner_id").cloned().unwrap_or(Value::Null);
                put_break(s, js::get(b, "scope"), &owner, b, i)?;
                nb += 1;
            }
            Ok(json!({ "terms": terms.len(), "classTerms": overrides.len(), "breaks": nb }))
        })
    }
    pub fn get_terms(&self) -> Result<Value> {
        let terms = self.all("SELECT * FROM terms ORDER BY sort, id", [])?;
        let class_terms = self.all("SELECT * FROM class_terms ORDER BY class_id", [])?;
        let breaks = self.all("SELECT * FROM term_breaks ORDER BY scope, owner_id, sort, id", [])?;
        let by = |scope: &str, id: &Value| -> Value {
            Value::Array(
                breaks
                    .iter()
                    .filter(|b| b.get("scope").and_then(|v| v.as_str()) == Some(scope) && b.get("owner_id") == Some(id))
                    .map(|b| {
                        let name = b.get("name").filter(|v| js::truthy(v)).cloned().unwrap_or(json!(""));
                        json!({ "id": b["id"], "name": name, "start": b["start_date"], "end": b["end_date"] })
                    })
                    .collect(),
            )
        };
        let mut co = Map::new();
        for c in &class_terms {
            co.insert(js::to_js_string(&c["class_id"]), json!({ "start": c["start_date"], "end": c["end_date"], "breaks": by("class", &c["class_id"]) }));
        }
        let ts: Vec<Value> = terms.iter().map(|t| json!({ "id": t["id"], "name": t["name"], "start": t["start_date"], "end": t["end_date"], "breaks": by("term", &t["id"]) })).collect();
        Ok(json!({ "terms": ts, "classOverrides": co, "raw": { "terms": terms, "classTerms": class_terms, "breaks": breaks } }))
    }
    /// 현재 학기 창. 반환 {termId, name?, from, to, classSpecific} 또는 None.
    pub fn term_window(&self, today: Option<&str>, class_id: Option<&str>) -> Result<Option<Value>> {
        let t = date_key_s(&today.map(|s| s.to_string()).unwrap_or_else(js::kst_today))?;
        if let Some(cid) = class_id.filter(|s| !s.is_empty()) {
            if let Some(own) = self.one("SELECT * FROM class_terms WHERE class_id=?", params![cid])? {
                let (s, e) = (rs(&own, "start_date"), rs(&own, "end_date"));
                if let (Some(s), Some(e)) = (s.filter(|x| !x.is_empty()), e.filter(|x| !x.is_empty())) {
                    if s > t {
                        return Ok(None);
                    }
                    return Ok(Some(json!({ "termId": null, "from": s, "to": e, "classSpecific": true })));
                }
            }
        }
        let terms = self.all("SELECT * FROM terms WHERE start_date IS NOT NULL AND end_date IS NOT NULL ORDER BY start_date, sort, id", [])?;
        let cur = terms
            .iter()
            .find(|x| rs(x, "start_date").unwrap_or_default() <= t && t <= rs(x, "end_date").unwrap_or_default())
            .or_else(|| terms.iter().rev().find(|x| rs(x, "end_date").unwrap_or_default() < t));
        Ok(cur.map(|c| json!({ "termId": c["id"], "name": c["name"], "from": c["start_date"], "to": c["end_date"], "classSpecific": false })))
    }
    pub fn put_analysis_context(&self, key: &str, value: &Value) -> Result<()> {
        self.run("INSERT INTO analysis_context VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![required_s(key, 80)?, jsonv(value)])?;
        Ok(())
    }
    pub fn get_analysis_context(&self, key: &str) -> Result<Value> {
        Ok(parse_opt(self.one("SELECT value FROM analysis_context WHERE key=?", params![key])?.and_then(|r| rs(&r, "value")).as_deref()))
    }
    pub fn put_analysis_input(&self, month: &str, period_days: Option<i64>, input: &Value, submitted_at: Option<&str>) -> Result<()> {
        self.run(
            "INSERT INTO analysis_inputs VALUES (?,?,?,?) ON CONFLICT(month) DO UPDATE SET period_days=excluded.period_days, input_json=excluded.input_json, submitted_at=excluded.submitted_at",
            params![required_s(month, 7)?, period_days, jsonv(input), submitted_at.map(|s| s.to_string()).unwrap_or_else(now)],
        )?;
        Ok(())
    }
    pub fn put_analysis_result(&self, month: &str, result: &Value, received_at: Option<&str>) -> Result<()> {
        self.run(
            "INSERT INTO analysis_results VALUES (?,?,?) ON CONFLICT(month) DO UPDATE SET result_json=excluded.result_json, received_at=excluded.received_at",
            params![required_s(month, 7)?, jsonv(result), received_at.map(|s| s.to_string()).unwrap_or_else(now)],
        )?;
        Ok(())
    }
    pub fn get_analysis_result(&self, month: Option<&str>) -> Result<Option<Row>> {
        let r = match month.filter(|s| !s.is_empty()) {
            Some(m) => self.one("SELECT * FROM analysis_results WHERE month=?", params![m])?,
            None => self.one("SELECT * FROM analysis_results ORDER BY month DESC LIMIT 1", [])?,
        };
        Ok(r.map(|mut r| {
            let v = parse(r.get("result_json").unwrap_or(&Value::Null));
            r.insert("result".into(), v);
            r
        }))
    }

    // ── 올림 대기 ──────────────────────────────────────────
    pub fn enqueue_outbox(&self, op_id: &str, kind: &str, key: &str, payload: &Value, base_rev: &Value, created_at: Option<&str>) -> Result<(bool, Row)> {
        let id = required_s(op_id, 80)?;
        if let Some(prior) = self.one("SELECT * FROM pc_outbox WHERE op_id=?", params![id])? {
            return Ok((true, prior));
        }
        let payload_s = if payload.is_null() { "{}".to_string() } else { js::stringify(payload) };
        self.run(
            "INSERT INTO pc_outbox(op_id,kind,key,payload,base_rev,created_at) VALUES (?,?,?,?,?,?)",
            params![id, required_s(kind, 40)?, required_s(key, 300)?, payload_s, int(base_rev)?, created_at.map(|s| s.to_string()).unwrap_or_else(now)],
        )?;
        Ok((false, self.one("SELECT * FROM pc_outbox WHERE op_id=?", params![id])?.unwrap()))
    }
    fn outbox_rows(rows: Vec<Row>) -> Vec<Row> {
        rows.into_iter()
            .map(|mut r| {
                let p = parse(r.get("payload").unwrap_or(&Value::Null));
                r.insert("payload".into(), p);
                r
            })
            .collect()
    }
    pub fn pending_outbox(&self, limit: i64) -> Result<Vec<Row>> {
        Ok(Self::outbox_rows(self.all("SELECT * FROM pc_outbox WHERE pushed_at IS NULL ORDER BY created_at, rowid LIMIT ?", params![limit])?))
    }
    pub fn remap_outbox_key(&self, tmp_key: &str, member_no: &str) -> Result<usize> {
        let mut n = 0;
        for r in self.all("SELECT op_id, key FROM pc_outbox WHERE pushed_at IS NULL AND ('|' || key || '|') LIKE ?", params![format!("%|{}|%", tmp_key)])? {
            let key = rs(&r, "key").unwrap_or_default();
            let next = key.split('|').map(|k| if k == tmp_key { member_no } else { k }).collect::<Vec<_>>().join("|");
            if next != key {
                n += self.run("UPDATE pc_outbox SET key=? WHERE op_id=?", params![next, rs(&r, "op_id")])?;
            }
        }
        Ok(n)
    }
    pub fn pending_outbox_for(&self, key: &str) -> Result<Vec<Row>> {
        Ok(Self::outbox_rows(self.all("SELECT * FROM pc_outbox WHERE key=? AND pushed_at IS NULL ORDER BY created_at, rowid", params![key])?))
    }
    pub fn mark_pushed(&self, op_id: &str, result: &Value, pushed_at: Option<&str>) -> Result<usize> {
        self.run(
            "UPDATE pc_outbox SET pushed_at=?, result=? WHERE op_id=? AND pushed_at IS NULL",
            params![pushed_at.map(|s| s.to_string()).unwrap_or_else(now), js::stringify(result), op_id],
        )
    }

    // ── 받은편지함 커서·ack ────────────────────────────────
    pub fn inbox_cursor(&self) -> Result<(i64, i64)> {
        let r = self.one("SELECT last_seq, acked_seq FROM inbox_cursor WHERE id=1", [])?.unwrap_or_default();
        Ok((ri(Some(&r), "last_seq").unwrap_or(0), ri(Some(&r), "acked_seq").unwrap_or(0)))
    }
    pub fn advance_inbox(&self, seq: i64) -> Result<(i64, i64)> {
        if seq < 0 {
            return fail_d("invalid", "seq 를 확인해 주세요.", json!({ "seq": seq }));
        }
        self.run("UPDATE inbox_cursor SET last_seq=MAX(last_seq,?) WHERE id=1", params![seq])?;
        self.inbox_cursor()
    }
    pub fn inbox_seen(&self, seq: i64) -> Result<bool> {
        Ok(self.inbox_cursor()?.0 >= seq)
    }
    /// ack 전 백업 강제. 반환 {ackedSeq, backupAt, dbHash}.
    pub fn mark_acked(&self, up_to: i64) -> Result<Value> {
        let (last, acked) = self.inbox_cursor()?;
        if up_to > last {
            return fail_d("ack_ahead", "아직 반영하지 않은 seq 입니다.", json!({ "upTo": up_to, "lastSeq": last }));
        }
        let cands = self.all("SELECT at, path, db_hash, ack_seq FROM backups WHERE ack_seq>=? ORDER BY at DESC LIMIT 5", params![up_to])?;
        let Some(b) = cands.into_iter().find(PcStore::backup_file_matches) else {
            return fail_d(
                "backup_required",
                "ack 전에 백업을 먼저 써야 합니다(백업 파일이 있고 해시가 맞아야 합니다).",
                json!({ "upTo": up_to, "latestBackup": self.latest_backup()? }),
            );
        };
        self.run("UPDATE inbox_cursor SET acked_seq=MAX(acked_seq,?) WHERE id=1", params![up_to])?;
        let m = up_to.max(acked);
        self.run("INSERT INTO meta VALUES ('last_ack_seq',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![m.to_string()])?;
        Ok(json!({ "ackedSeq": m, "backupAt": b["at"], "dbHash": b["db_hash"] }))
    }
    pub fn backup_file_matches(row: &Row) -> bool {
        let (Some(p), Some(h)) = (rs(row, "path"), rs(row, "db_hash")) else { return false };
        if p.is_empty() || h.is_empty() {
            return false;
        }
        let Ok(meta) = std::fs::metadata(&p) else { return false };
        if !meta.is_file() {
            return false;
        }
        let Ok(mut f) = std::fs::File::open(&p) else { return false };
        let mut head = vec![0u8; 1024];
        use std::io::Read;
        let mut n = 0;
        while n < 1024 {
            match f.read(&mut head[n..]) {
                Ok(0) => break,
                Ok(k) => n += k,
                Err(_) => return false,
            }
        }
        let s = String::from_utf8_lossy(&head[..n]);
        let pat = "\"dbHash\":\"";
        if let Some(i) = s.find(pat) {
            let rest = &s[i + pat.len()..];
            if rest.len() >= 65 && rest.as_bytes()[64] == b'"' {
                let hx = &rest[..64];
                return hx.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) && hx == h;
            }
        }
        false
    }
    pub fn record_backup(&self, at: &str, file: &str, ack_seq: i64, db_hash: &str) -> Result<()> {
        self.run(
            "INSERT INTO backups VALUES (?,?,?,?) ON CONFLICT(at) DO UPDATE SET path=excluded.path, ack_seq=excluded.ack_seq, db_hash=excluded.db_hash",
            params![at, required_s(file, 1000)?, ack_seq, text_s(Some(db_hash), 64)?],
        )?;
        Ok(())
    }
    pub fn latest_backup(&self) -> Result<Option<Row>> {
        self.one("SELECT * FROM backups ORDER BY at DESC LIMIT 1", [])
    }

    // ── 삭제 대기·충돌·이관·정리 ───────────────────────────
    pub fn note_pending_delete(&self, key: &str, kind: &str, from_seq: Option<i64>, seen_at: Option<&str>) -> Result<Option<Row>> {
        self.run(
            "INSERT INTO pending_deletes(key,kind,from_seq,seen_at) VALUES (?,?,?,?) ON CONFLICT(key) DO NOTHING",
            params![required_s(key, 300)?, required_s(kind, 40)?, from_seq, seen_at.map(|s| s.to_string()).unwrap_or_else(now)],
        )?;
        self.one("SELECT * FROM pending_deletes WHERE key=?", params![key])
    }
    pub fn decide_pending_delete(&self, key: &str, decided: &str) -> Result<Option<Row>> {
        one_of(decided, &["delete", "keep"], "결정")?;
        if self.run("UPDATE pending_deletes SET decided=? WHERE key=?", params![decided, key])? == 0 {
            return fail_d("missing", "삭제 대기 항목이 없습니다.", json!({ "key": key }));
        }
        self.one("SELECT * FROM pending_deletes WHERE key=?", params![key])
    }
    pub fn list_pending_deletes(&self, undecided_only: bool) -> Result<Vec<Row>> {
        self.all(&format!("SELECT * FROM pending_deletes {} ORDER BY seen_at", if undecided_only { "WHERE decided IS NULL" } else { "" }), [])
    }
    pub fn record_conflict(&self, key: &str, field: &str, pc_value: &Value, web_value: &Value, chosen: Option<&str>, at: Option<&str>) -> Result<i64> {
        self.run(
            "INSERT INTO conflicts(key,field,pc_value,web_value,chosen,at) VALUES (?,?,?,?,?,?)",
            params![required_s(key, 300)?, required_s(field, 80)?, jsonv(pc_value), jsonv(web_value), text_s(chosen, 20)?, at.map(|s| s.to_string()).unwrap_or_else(now)],
        )?;
        Ok(self.conn().last_insert_rowid())
    }
    fn conflict_row(mut r: Row) -> Row {
        let a = parse(r.get("pc_value").unwrap_or(&Value::Null));
        let b = parse(r.get("web_value").unwrap_or(&Value::Null));
        r.insert("pc_value".into(), a);
        r.insert("web_value".into(), b);
        r
    }
    pub fn list_conflicts(&self, limit: i64, since: Option<&str>) -> Result<Vec<Row>> {
        let rows = match since {
            Some(s) => self.all("SELECT * FROM conflicts WHERE at>=? ORDER BY at DESC, id DESC LIMIT ?", params![s, limit])?,
            None => self.all("SELECT * FROM conflicts ORDER BY at DESC, id DESC LIMIT ?", params![limit])?,
        };
        Ok(rows.into_iter().map(Self::conflict_row).collect())
    }
    pub fn get_conflict(&self, id: i64) -> Result<Option<Row>> {
        Ok(self.one("SELECT * FROM conflicts WHERE id=?", params![id])?.map(Self::conflict_row))
    }
    pub fn resolve_conflict(&self, id: i64, chosen: &str) -> Result<usize> {
        one_of(chosen, &["pc", "web"], "선택")?;
        self.run("UPDATE conflicts SET chosen=? WHERE id=?", params![chosen, id])
    }
    /// h: {classId, status, requestedAt?, receivedAt?, counts?, hash?, ackedAt?}
    pub fn upsert_handover(&self, h: &Value) -> Result<Option<Row>> {
        let status = one_of_v(js::get(h, "status"), &["pending", "received", "acked", "mismatch"], "이관 상태")?;
        let class_id = required(js::get(h, "classId"), 40)?;
        self.run(
            "INSERT INTO handover_log VALUES (?,?,?,?,?,?,?) ON CONFLICT(class_id) DO UPDATE SET requested_at=COALESCE(excluded.requested_at,handover_log.requested_at), received_at=COALESCE(excluded.received_at,handover_log.received_at), counts=COALESCE(excluded.counts,handover_log.counts), hash=COALESCE(excluded.hash,handover_log.hash), acked_at=COALESCE(excluded.acked_at,handover_log.acked_at), status=excluded.status",
            params![
                class_id,
                text(js::get(h, "requestedAt"), 40)?,
                text(js::get(h, "receivedAt"), 40)?,
                jsonv(js::get(h, "counts")),
                text(js::get(h, "hash"), 64)?,
                text(js::get(h, "ackedAt"), 40)?,
                status
            ],
        )?;
        self.get_handover(&class_id)
    }
    fn handover_row(mut r: Row) -> Row {
        let c = parse(r.get("counts").unwrap_or(&Value::Null));
        r.insert("counts".into(), c);
        r
    }
    pub fn get_handover(&self, class_id: &str) -> Result<Option<Row>> {
        Ok(self.one("SELECT * FROM handover_log WHERE class_id=?", params![class_id])?.map(Self::handover_row))
    }
    pub fn list_handovers(&self, pending_only: bool) -> Result<Vec<Row>> {
        Ok(self
            .all(&format!("SELECT * FROM handover_log {} ORDER BY requested_at", if pending_only { "WHERE status IN ('pending','received','mismatch')" } else { "" }), [])?
            .into_iter()
            .map(Self::handover_row)
            .collect())
    }
    pub fn record_retention(&self, run_id: &str, proposal_id: Option<&str>, committed_at: Option<&str>, counts: &Value, hashes: &Value) -> Result<()> {
        self.run(
            "INSERT INTO retention_log VALUES (?,?,?,?,?) ON CONFLICT(run_id) DO NOTHING",
            params![required_s(run_id, 80)?, text_s(proposal_id, 80)?, committed_at.map(|s| s.to_string()).unwrap_or_else(now), jsonv(counts), jsonv(hashes)],
        )?;
        Ok(())
    }
    pub fn list_retention(&self) -> Result<Vec<Row>> {
        Ok(self
            .all("SELECT * FROM retention_log ORDER BY committed_at DESC", [])?
            .into_iter()
            .map(|mut r| {
                let c = parse(r.get("counts").unwrap_or(&Value::Null));
                let h = parse(r.get("hashes").unwrap_or(&Value::Null));
                r.insert("counts".into(), c);
                r.insert("hashes".into(), h);
                r
            })
            .collect())
    }

    // ── 엑셀·화면용 조회 ───────────────────────────────────
    pub fn class_rows(&self, include_ended: bool) -> Result<Vec<Value>> {
        Ok(self
            .list_classes(include_ended)?
            .into_iter()
            .map(|c| {
                json!({ "id": c["id"], "name": c["name"], "day": c["day"], "time": c["time"], "place": c["place"], "tch": c["tch"], "mgr": c["mgr"], "cap": c["cap"],
                    "status": c["status"], "term": c["term"], "recurrence": c["recurrence"], "anchorDate": c["anchor_date"], "startTime": c["start_time"], "endTime": c["end_time"], "version": c["version"] })
            })
            .collect())
    }
    pub fn roster_rows(&self, class_id: Option<&str>, statuses: &[&str], include_ended: bool, with_phone: bool) -> Result<Vec<Value>> {
        let marks = statuses.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let mut args: Vec<Value> = statuses.iter().map(|s| json!(s)).collect();
        if let Some(c) = class_id {
            args.push(json!(c));
        }
        let sql = format!(
            "SELECT e.member_no, m.name, m.name_broken, m.phone, m.opt_out, e.class_id, c.name class_name, e.status, c.status class_status FROM enrollments e JOIN members m ON m.member_no=e.member_no JOIN classes c ON c.id=e.class_id
      WHERE e.status IN ({}) {} {} ORDER BY c.name, c.id, e.member_no",
            marks,
            if class_id.is_some() { "AND e.class_id=?" } else { "" },
            if include_ended { "" } else { "AND c.status='active'" }
        );
        Ok(self
            .all_v(&sql, &args)?
            .into_iter()
            .map(|r| {
                let mut o = json!({ "memberNo": r["member_no"], "name": r["name"], "nameBroken": js::truthy(&r["name_broken"]), "classId": r["class_id"], "className": r["class_name"],
                    "status": r["status"], "classStatus": r["class_status"], "optOut": js::truthy(&r["opt_out"]) });
                if with_phone {
                    o["phone"] = r["phone"].clone();
                }
                o
            })
            .collect())
    }
    /// scope: "term" | "all" | {from,to}
    pub fn attendance_rows(&self, scope: &Value, today: Option<&str>, class_id: Option<&str>, include_deleted: bool, include_ended: bool) -> Result<Vec<Value>> {
        let today = today.map(|s| s.to_string()).unwrap_or_else(js::kst_today);
        let mut wh: Vec<&str> = vec![];
        let mut args: Vec<Value> = vec![];
        if let Some(c) = class_id {
            wh.push("a.class_id=?");
            args.push(json!(c));
        }
        if !include_deleted {
            wh.push("a.deleted_at IS NULL");
        }
        if !include_ended {
            wh.push("c.status='active'");
        }
        let w = if wh.is_empty() { String::new() } else { format!("WHERE {}", wh.join(" AND ")) };
        let mut rows = self.all_v(
            &format!("SELECT a.*, c.name class_name, c.status class_status, m.name member_name FROM attendance a JOIN classes c ON c.id=a.class_id LEFT JOIN members m ON m.member_no=a.member_no {} ORDER BY a.session_date, a.class_id, a.round_no, a.member_no", w),
            &args,
        )?;
        match scope {
            Value::String(s) if s == "term" => {
                let base = self.term_window(Some(&today), None)?;
                let mut cache: std::collections::HashMap<String, Option<Value>> = Default::default();
                let mut kept = vec![];
                for r in rows {
                    let cid = rs(&r, "class_id").unwrap_or_default();
                    if !cache.contains_key(&cid) {
                        let w = self.term_window(Some(&today), Some(&cid))?.or_else(|| base.clone());
                        cache.insert(cid.clone(), w);
                    }
                    let keep = match &cache[&cid] {
                        Some(w) => {
                            let d = rs(&r, "session_date").unwrap_or_default();
                            d.as_str() >= w["from"].as_str().unwrap_or("") && d.as_str() <= w["to"].as_str().unwrap_or("")
                        }
                        None => true,
                    };
                    if keep {
                        kept.push(r);
                    }
                }
                rows = kept;
            }
            Value::String(s) if s == "all" => {}
            Value::Object(_) => {
                let from = match scope.get("from").filter(|v| js::truthy(v)) {
                    Some(v) => Some(date_key(v)?),
                    None => None,
                };
                let to = match scope.get("to").filter(|v| js::truthy(v)) {
                    Some(v) => Some(date_key(v)?),
                    None => None,
                };
                rows.retain(|r| {
                    let d = rs(r, "session_date").unwrap_or_default();
                    from.as_ref().map(|f| &d >= f).unwrap_or(true) && to.as_ref().map(|t| &d <= t).unwrap_or(true)
                });
            }
            Value::Null => {}
            _ => return fail_d("invalid", "scope 를 확인해 주세요.", json!({ "scope": scope })),
        }
        Ok(rows
            .into_iter()
            .map(|r| {
                json!({ "sessionDate": r["session_date"], "roundNo": r["round_no"], "classId": r["class_id"], "className": r["class_name"], "memberNo": r["member_no"],
                    "name": if r["member_name"].is_null() { json!("") } else { r["member_name"].clone() },
                    "status": if r["status"].is_null() { json!("") } else { r["status"].clone() },
                    "recordedAt": r["recorded_at"], "recordedBy": r["recorded_by"], "deletedAt": r["deleted_at"], "dirty": js::truthy(&r["dirty"]), "localRev": r["local_rev"], "serverRev": r["server_rev"] })
            })
            .collect())
    }
    pub fn class_counts(&self, class_id: &str) -> Result<Value> {
        Ok(json!({
            "enrollments": self.count("SELECT COUNT(*) n FROM enrollments WHERE class_id=?", &[&class_id])?,
            "attendance": self.count("SELECT COUNT(*) n FROM attendance WHERE class_id=? AND deleted_at IS NULL", &[&class_id])?,
            "notices": self.count("SELECT COUNT(*) n FROM absence_notices WHERE class_id=?", &[&class_id])?,
        }))
    }
    pub fn counts(&self) -> Result<Value> {
        let mut o = Map::new();
        for t in ["classes", "members", "enrollments", "attendance", "interventions", "memos", "pc_outbox", "pending_deletes", "conflicts", "handover_log", "operations", "backups"] {
            o.insert(t.into(), json!(self.count(&format!("SELECT COUNT(*) n FROM {}", t), &[])?));
        }
        o.insert("attendanceDeleted".into(), json!(self.count("SELECT COUNT(*) n FROM attendance WHERE deleted_at IS NOT NULL", &[])?));
        o.insert("outboxPending".into(), json!(self.count("SELECT COUNT(*) n FROM pc_outbox WHERE pushed_at IS NULL", &[])?));
        Ok(Value::Object(o))
    }
    pub fn integrity(&self) -> Result<Value> {
        let ic = self.one("PRAGMA integrity_check", [])?.and_then(|r| r.get("integrity_check").cloned()).unwrap_or(Value::Null);
        let fk = self.all("PRAGMA foreign_key_check", [])?.len();
        let uv = self.one("PRAGMA user_version", [])?.and_then(|r| r.get("user_version").cloned()).unwrap_or(Value::Null);
        Ok(json!({ "integrity": ic, "foreignKeys": fk, "userVersion": uv }))
    }
}

impl Drop for PcStore {
    fn drop(&mut self) {
        self.close();
    }
}

pub fn kst_today(now_ms: Option<i64>) -> String {
    match now_ms {
        Some(ms) => js::kst_today_ms(ms),
        None => js::kst_today(),
    }
}

#[allow(dead_code)]
fn _unused(_: PcError) {}
