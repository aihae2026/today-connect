//! database.mjs — 기관 원본 SQLite. 같은 스키마·PRAGMA·문구·검사 순서.

use crate::jsutil::{date_parse, iso_from_ms, js_len, js_slice, js_string, js_stringify, js_trim, now_iso, now_ms, strict_eq, truthy};
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Map, Value};

/// 사용자에게 보이는 오류 분류(service.mjs publicError 와 같은 규칙).
#[derive(Debug, Clone, PartialEq)]
pub enum AppError {
    /// CommandError(code, message) — 문구 그대로.
    Command { code: &'static str, msg: String },
    /// 코드 없는 Error — 문구 그대로.
    Plain(String),
    /// 파일 시스템 오류(syscall) — 일반 문구.
    Sys,
    /// 그 밖(SQLite·TypeError 등) — 일반 문구.
    Other,
}

impl AppError {
    pub fn public(&self) -> String {
        match self {
            AppError::Command { msg, .. } => msg.clone(),
            AppError::Plain(m) => m.clone(),
            AppError::Sys => "폴더를 만들거나 열 수 없습니다. 경로와 쓰기 권한을 확인해 주세요.".into(),
            AppError::Other => "설정·경로·입력값을 확인해 주세요.".into(),
        }
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(_: rusqlite::Error) -> Self {
        AppError::Other
    }
}

fn fail<T>(code: &'static str, msg: &str) -> Result<T, AppError> {
    Err(AppError::Command { code, msg: msg.into() })
}

type R<T> = Result<T, AppError>;

/// JS 속성 읽기: null 이면 TypeError, 객체가 아니면 undefined.
fn prop<'a>(p: &'a Value, k: &str) -> R<Option<&'a Value>> {
    match p {
        Value::Null => Err(AppError::Other),
        Value::Object(m) => Ok(m.get(k)),
        _ => Ok(None),
    }
}

fn required(v: Option<&Value>, max: usize) -> R<String> {
    match v {
        Some(Value::String(s)) if !js_trim(s).is_empty() && js_len(s) <= max => Ok(js_trim(s).to_string()),
        _ => fail("invalid", "필수 입력값을 확인해 주세요."),
    }
}

fn stamp(v: Option<&Value>) -> R<String> {
    let bad = || fail("invalid", "적용 시각을 확인해 주세요.");
    let Some(Value::String(s)) = v else { return bad() };
    let b = s.as_bytes();
    let pre = b.len() >= 11
        && b[..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[7] == b'-'
        && b[8..10].iter().all(u8::is_ascii_digit)
        && b[10] == b'T';
    if !pre {
        return bad();
    }
    match date_parse(s) {
        Some(ms) => Ok(iso_from_ms(ms)),
        None => bad(),
    }
}

const SCHEMA: &str = "
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS programs(code TEXT PRIMARY KEY,name TEXT NOT NULL,time TEXT NOT NULL,place TEXT NOT NULL,instructor TEXT NOT NULL,capacity INTEGER NOT NULL CHECK(capacity>=0),version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS members(no TEXT PRIMARY KEY,name TEXT NOT NULL,phone TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS enrollments(program TEXT REFERENCES programs(code),member TEXT REFERENCES members(no),status TEXT NOT NULL CHECK(status IN ('active','waiting','cancelled')),effective TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(program,member));
CREATE TABLE IF NOT EXISTS enrollment_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,program TEXT NOT NULL,member TEXT NOT NULL,status TEXT NOT NULL,effective TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL,FOREIGN KEY(program,member) REFERENCES enrollments(program,member));
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,program TEXT NOT NULL REFERENCES programs(code),starts TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('scheduled','cancelled')),version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS attendance(session TEXT REFERENCES sessions(id),member TEXT REFERENCES members(no),status TEXT NOT NULL CHECK(status IN ('present','absent','excused','unrecorded')),actor TEXT NOT NULL,updated TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(session,member));
CREATE TABLE IF NOT EXISTS interventions(id TEXT PRIMARY KEY,session TEXT REFERENCES sessions(id),member TEXT REFERENCES members(no),action TEXT NOT NULL,reasons TEXT NOT NULL,actor TEXT NOT NULL,created TEXT NOT NULL,cancelled INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,device TEXT NOT NULL,hash TEXT NOT NULL,result TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,operation TEXT NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS history_by_member ON enrollment_events(program,member,effective,seq);
";

/// 요청한 기기(또는 로컬 뷰어의 관리자).
#[derive(Debug, Clone)]
pub struct Actor {
    pub id: Value,
    pub role: Value,
    pub programs: Option<Value>,
}

impl Actor {
    pub fn admin_viewer() -> Self {
        Actor { id: Value::Null, role: json!("admin"), programs: None }
    }
    pub fn from_device(d: &Value) -> Self {
        Actor {
            id: d.get("id").cloned().unwrap_or(Value::Null),
            role: d.get("role").cloned().unwrap_or(Value::Null),
            programs: d.get("programs").cloned(),
        }
    }
    fn is_admin(&self) -> bool {
        self.role.as_str() == Some("admin")
    }
    fn has_program(&self, program: &str) -> bool {
        match &self.programs {
            Some(Value::Array(a)) => a.iter().any(|x| x.as_str() == Some(program)),
            _ => false,
        }
    }
    fn id_str(&self) -> String {
        js_string(Some(&self.id))
    }
}

pub fn to_sql(v: &Value) -> SqlValue {
    match v {
        Value::Null => SqlValue::Null,
        Value::Bool(b) => SqlValue::Integer(*b as i64),
        Value::Number(n) => match n.as_i64() {
            Some(i) => SqlValue::Integer(i),
            None => {
                let f = n.as_f64().unwrap_or(0.0);
                if f.fract() == 0.0 && f.abs() < 9.2e18 {
                    SqlValue::Integer(f as i64)
                } else {
                    SqlValue::Real(f)
                }
            }
        },
        Value::String(s) => SqlValue::Text(s.clone()),
        other => SqlValue::Text(js_stringify(other)),
    }
}

fn s(v: &str) -> SqlValue {
    SqlValue::Text(v.to_string())
}

fn row_json(row: &rusqlite::Row, names: &[String]) -> rusqlite::Result<Map<String, Value>> {
    let mut m = Map::new();
    for (i, n) in names.iter().enumerate() {
        let v = match row.get_ref(i)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(x) => json!(x),
            ValueRef::Real(x) => json!(x),
            ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
            ValueRef::Blob(b) => Value::Object(b.iter().enumerate().map(|(i, x)| (i.to_string(), json!(x))).collect()),
        };
        m.insert(n.clone(), v);
    }
    Ok(m)
}

fn int(m: &Option<Map<String, Value>>, k: &str) -> i64 {
    m.as_ref().and_then(|r| r.get(k)).and_then(|v| v.as_i64()).unwrap_or(0)
}

pub struct LocalDatabase {
    pub conn: Connection,
    #[allow(dead_code)]
    pub institution: String,
}

pub fn mkdir_private(dir: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(dir)
    }
}

pub fn chmod(file: &str, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(file, std::fs::Permissions::from_mode(mode))
    }
    #[cfg(not(unix))]
    {
        let _ = mode;
        std::fs::metadata(file).map(|_| ())
    }
}

impl LocalDatabase {
    pub fn open(file: &str, institution: &str) -> R<Self> {
        let win = cfg!(windows);
        if file != ":memory:" {
            mkdir_private(&crate::jsutil::dirname(file, win)).map_err(|_| AppError::Sys)?;
        }
        let conn = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        conn.execute_batch(SCHEMA)?;
        conn.busy_timeout(std::time::Duration::from_millis(5000))?;
        conn.query_row("PRAGMA journal_mode=DELETE", [], |_| Ok(()))?;
        conn.execute_batch("PRAGMA synchronous=FULL;")?;
        let db = LocalDatabase { conn, institution: institution.to_string() };
        let prior = db.one("SELECT value FROM meta WHERE key='institution'", &[])?;
        if let Some(p) = prior {
            if p.get("value").and_then(|v| v.as_str()) != Some(institution) {
                drop(db);
                return Err(AppError::Plain("다른 기관의 DB입니다.".into()));
            }
        }
        db.run("INSERT OR IGNORE INTO meta VALUES ('institution',?)", &[s(institution)])?;
        db.run("INSERT OR IGNORE INTO meta VALUES ('schema','1')", &[])?;
        if file != ":memory:" {
            chmod(file, 0o600).map_err(|_| AppError::Sys)?;
        }
        Ok(db)
    }

    pub fn all(&self, sql: &str, args: &[SqlValue]) -> rusqlite::Result<Vec<Map<String, Value>>> {
        let mut st = self.conn.prepare_cached(sql)?;
        let names: Vec<String> = st.column_names().map(|s| s.to_string()).collect();
        let rows = st.query_map(rusqlite::params_from_iter(args.iter()), |r| row_json(r, &names))?;
        rows.collect()
    }
    pub fn one(&self, sql: &str, args: &[SqlValue]) -> rusqlite::Result<Option<Map<String, Value>>> {
        Ok(self.all(sql, args)?.into_iter().next())
    }
    pub fn run(&self, sql: &str, args: &[SqlValue]) -> rusqlite::Result<usize> {
        let mut st = self.conn.prepare_cached(sql)?;
        st.execute(rusqlite::params_from_iter(args.iter()))
    }

    fn version(row: &Option<Map<String, Value>>, expected: Option<&Value>) -> R<()> {
        let have = int(row, "version");
        let ok = matches!(expected, Some(Value::Number(n)) if n.as_f64() == Some(have as f64));
        if !ok {
            return fail("conflict", "다른 작업에서 변경됐습니다. 새로 조회하고 다시 확인해 주세요.");
        }
        Ok(())
    }

    fn program_permission(actor: &Actor, program: &str) -> R<()> {
        if !actor.is_admin() && !actor.has_program(program) {
            return fail("forbidden", "이 프로그램의 권한이 없습니다.");
        }
        Ok(())
    }

    pub fn active_at(&self, program: &str, member: &str, at: &str) -> R<bool> {
        let r = self.one(
            "SELECT status FROM enrollment_events WHERE program=? AND member=? AND effective<=? ORDER BY effective DESC,seq DESC LIMIT 1",
            &[s(program), s(member), s(at)],
        )?;
        Ok(r.and_then(|m| m.get("status").and_then(|v| v.as_str()).map(|v| v == "active")).unwrap_or(false))
    }

    pub fn read(&self, action: &Value, p: &Value, actor: &Actor, history: bool) -> R<Value> {
        if action.as_str() == Some("catalog.read") {
            let mut programs = self.all("SELECT p.*,COUNT(CASE WHEN e.status='active' THEN 1 END) participants,COUNT(CASE WHEN e.status='waiting' THEN 1 END) waiting FROM programs p LEFT JOIN enrollments e ON e.program=p.code GROUP BY p.code ORDER BY p.name", &[])?;
            if !actor.is_admin() {
                programs.retain(|p| p.get("code").and_then(|c| c.as_str()).map(|c| actor.has_program(c)).unwrap_or(false));
            }
            let programs: Vec<Value> = programs
                .into_iter()
                .map(|mut p| {
                    let g = |k: &str| p.get(k).and_then(|v| v.as_i64()).unwrap_or(0);
                    let avail = (g("capacity") - g("participants") - g("waiting")).max(0);
                    p.insert("available".into(), json!(avail));
                    Value::Object(p)
                })
                .collect();
            let members: Vec<Value> = if actor.is_admin() {
                self.all("SELECT * FROM members ORDER BY name LIMIT 2000", &[])?.into_iter().map(Value::Object).collect()
            } else {
                vec![]
            };
            let count = if actor.is_admin() { int(&self.one("SELECT COUNT(*) n FROM members", &[])?, "n") } else { 0 };
            return Ok(json!({ "programs": programs, "members": members, "limit": 2000, "memberCount": count }));
        }
        let program = required(prop(p, "program")?, 200)?;
        Self::program_permission(actor, &program)?;
        if action.as_str() == Some("program.read") {
            let rows = self.all("SELECT e.*,m.name,m.phone FROM enrollments e JOIN members m ON m.no=e.member WHERE e.program=? ORDER BY m.name", &[s(&program)])?;
            let enrollments: Vec<Value> = rows
                .into_iter()
                .map(|mut r| {
                    if !actor.is_admin() {
                        r.shift_remove("phone");
                    }
                    Value::Object(r)
                })
                .collect();
            let sessions: Vec<Value> = self.all("SELECT * FROM sessions WHERE program=? ORDER BY starts DESC LIMIT 180", &[s(&program)])?.into_iter().map(Value::Object).collect();
            let events: Vec<Value> = if actor.is_admin() {
                self.all("SELECT * FROM enrollment_events WHERE program=? ORDER BY seq DESC LIMIT 500", &[s(&program)])?.into_iter().map(Value::Object).collect()
            } else {
                vec![]
            };
            return Ok(json!({ "enrollments": enrollments, "sessions": sessions, "events": events }));
        }
        if action.as_str() != Some("roster.read") {
            return fail("invalid", "지원하지 않는 조회입니다.");
        }
        let sid = required(prop(p, "session")?, 200)?;
        let session = self.one("SELECT * FROM sessions WHERE id=? AND program=?", &[s(&sid), s(&program)])?;
        let Some(session) = session else { return fail("invalid", "회차를 선택해 주세요.") };
        let session_id = session.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let starts = session.get("starts").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let cancelled = session.get("status").and_then(|v| v.as_str()) == Some("cancelled");
        let cond = if history {
            "EXISTS(SELECT 1 FROM enrollment_events h WHERE h.program=e.program AND h.member=e.member AND h.status='active')"
        } else {
            "e.status='active'"
        };
        let sql = format!("SELECT e.member,e.status registrationStatus,m.name,a.status attendance,a.version attendanceVersion FROM enrollments e JOIN members m ON m.no=e.member LEFT JOIN attendance a ON a.member=e.member AND a.session=? WHERE e.program=? AND {cond} ORDER BY m.name");
        let rows = self.all(&sql, &[s(&session_id), s(&program)])?;
        let mut out = Vec::new();
        for mut r in rows {
            let member = r.get("member").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let eligible = !cancelled && self.active_at(&program, &member, &starts)?;
            let av = r.get("attendanceVersion").cloned();
            r.insert("attendanceVersion".into(), if truthy(av.as_ref()) { av.unwrap() } else { json!(0) });
            r.insert("eligible".into(), json!(eligible));
            let att = r.get("attendance").cloned();
            let display = if truthy(att.as_ref()) {
                att.unwrap()
            } else if eligible {
                json!("unrecorded")
            } else if cancelled {
                json!("휴강")
            } else {
                json!("참여 전·퇴록 기간")
            };
            r.insert("display".into(), display);
            out.push(Value::Object(r));
        }
        let interventions: Vec<Value> = if actor.is_admin() {
            self.all("SELECT i.*,m.name FROM interventions i JOIN members m ON m.no=i.member WHERE i.session=? ORDER BY i.created DESC", &[s(&session_id)])?.into_iter().map(Value::Object).collect()
        } else {
            vec![]
        };
        Ok(json!({ "session": Value::Object(session), "rows": out, "interventions": interventions }))
    }

    pub fn execute(&self, request: &Value, actor: Option<&Actor>) -> R<Value> {
        let actor = match actor {
            Some(a) if matches!(a.role.as_str(), Some("admin") | Some("teacher")) => a,
            _ => return fail("forbidden", "승인된 기기가 아닙니다."),
        };
        let action = prop(request, "action")?.cloned();
        let payload = match prop(request, "payload")? {
            None => json!({}),
            Some(v) => v.clone(),
        };
        let Some(Value::String(action_s)) = &action else { return fail("invalid", "잘못된 요청입니다.") };
        if action_s.ends_with(".read") {
            return self.read(action.as_ref().unwrap(), &payload, actor, false);
        }
        let operation_id = required(prop(request, "operationId")?, 80)?;
        let hash = crate::crypto::sha256_hex(&js_stringify(request));
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let body = (|| -> R<Value> {
            let prior = self.one("SELECT * FROM operations WHERE id=?", &[s(&operation_id)])?;
            if let Some(prior) = prior {
                let dev = prior.get("device").and_then(|v| v.as_str()).unwrap_or("");
                let h = prior.get("hash").and_then(|v| v.as_str()).unwrap_or("");
                if !strict_eq(Some(&json!(dev)), Some(&actor.id)) || h != hash {
                    return fail("conflict", "이미 사용된 작업 번호입니다.");
                }
                self.conn.execute_batch("COMMIT")?;
                let r = prior.get("result").and_then(|v| v.as_str()).unwrap_or("null");
                return serde_json::from_str(r).map_err(|_| AppError::Other);
            }
            if !actor.is_admin() && action_s != "attendance.record" {
                return fail("forbidden", "관리자 권한이 필요합니다.");
            }
            let base = prop(request, "baseVersion")?;
            let result = self.mutate(action_s, &payload, base, actor)?;
            let response = json!({ "status": "committed", "version": result });
            self.run("INSERT INTO operations VALUES (?,?,?,?)", &[s(&operation_id), s(&actor.id_str()), s(&hash), s(&js_stringify(&response))])?;
            self.run("INSERT INTO audit(operation,actor,action,at) VALUES (?,?,?,?)", &[s(&operation_id), s(&actor.id_str()), s(action_s), s(&now_iso())])?;
            self.conn.execute_batch("COMMIT")?;
            Ok(response)
        })();
        match body {
            Ok(v) => Ok(v),
            Err(e) => {
                self.conn.execute_batch("ROLLBACK").map_err(|_| AppError::Other)?;
                match e {
                    AppError::Command { .. } => Err(e),
                    _ => fail("invalid", "자료 연결이나 입력값을 확인해 주세요."),
                }
            }
        }
    }

    /// 성공하면 새 version 을 돌려준다.
    fn mutate(&self, action: &str, p: &Value, version: Option<&Value>, actor: &Actor) -> R<i64> {
        let g = |k: &str| prop(p, k);
        if action == "member.save" {
            let no = required(g("no")?, 200)?;
            let name = required(g("name")?, 200)?;
            let phone = match g("phone")? {
                Some(Value::String(x)) => js_trim(x).to_string(),
                _ => String::new(),
            };
            if !phone.is_empty() {
                let n = js_len(&phone);
                let ok = (7..=30).contains(&n) && phone.chars().all(|c| matches!(c, '+' | '0'..='9' | '(' | ')' | ' ' | '-'));
                if !ok {
                    return fail("invalid", "연락처 형식을 확인해 주세요.");
                }
            }
            let row = self.one("SELECT * FROM members WHERE no=?", &[s(&no)])?;
            Self::version(&row, version)?;
            self.run("INSERT INTO members VALUES (?,?,?,1) ON CONFLICT(no) DO UPDATE SET name=excluded.name,phone=excluded.phone,version=members.version+1", &[s(&no), s(&name), s(&phone)])?;
            return Ok(int(&row, "version") + 1);
        }
        if action == "program.save" {
            let code = required(g("code")?, 200)?;
            let name = required(g("name")?, 200)?;
            let cap = match g("capacity")? {
                Some(Value::Number(n)) => n.as_f64().filter(|f| f.fract() == 0.0 && *f >= 0.0 && *f <= 100000.0),
                _ => None,
            };
            let Some(cap) = cap else { return fail("invalid", "정원을 확인해 주세요.") };
            let cap = cap as i64;
            let row = self.one("SELECT * FROM programs WHERE code=?", &[s(&code)])?;
            Self::version(&row, version)?;
            if int(&self.one("SELECT COUNT(*) n FROM enrollments WHERE program=? AND status='active'", &[s(&code)])?, "n") > cap {
                return fail("conflict", "현재 참여인원보다 정원을 줄일 수 없습니다.");
            }
            let time = required(g("time")?, 200)?;
            let place = required(g("place")?, 200)?;
            let instructor = required(g("instructor")?, 200)?;
            self.run("INSERT INTO programs VALUES (?,?,?,?,?,?,1) ON CONFLICT(code) DO UPDATE SET name=excluded.name,time=excluded.time,place=excluded.place,instructor=excluded.instructor,capacity=excluded.capacity,version=programs.version+1", &[s(&code), s(&name), s(&time), s(&place), s(&instructor), SqlValue::Integer(cap)])?;
            return Ok(int(&row, "version") + 1);
        }
        if action == "session.save" {
            Self::program_permission(actor, &required(g("program")?, 200)?)?;
            let raw_program = g("program")?.and_then(|v| v.as_str()).unwrap_or("").to_string();
            let session_id = required(g("id")?, 200)?;
            let starts = stamp(g("starts")?)?;
            let row = self.one("SELECT * FROM sessions WHERE id=?", &[s(&session_id)])?;
            Self::version(&row, version)?;
            if let Some(r) = &row {
                if r.get("program").and_then(|v| v.as_str()) != Some(raw_program.as_str()) || r.get("starts").and_then(|v| v.as_str()) != Some(starts.as_str()) {
                    return fail("conflict", "기존 회차의 프로그램·시각은 변경할 수 없습니다. 새 회차를 등록해 주세요.");
                }
            }
            let status = g("status")?.and_then(|v| v.as_str()).filter(|v| *v == "scheduled" || *v == "cancelled");
            let Some(status) = status else { return fail("invalid", "회차 상태를 확인해 주세요.") };
            self.run("INSERT INTO sessions VALUES (?,?,?,?,1) ON CONFLICT(id) DO UPDATE SET status=excluded.status,version=sessions.version+1", &[s(&session_id), s(&raw_program), s(&starts), s(status)])?;
            return Ok(int(&row, "version") + 1);
        }
        if action == "enrollment.change" {
            let program = required(g("program")?, 200)?;
            let member = required(g("member")?, 200)?;
            let effective = stamp(g("effective")?)?;
            if date_parse(&effective).unwrap_or(i64::MIN) > now_ms() {
                return fail("invalid", "미래 예약 변경은 지원하지 않습니다.");
            }
            let status = g("status")?.and_then(|v| v.as_str()).filter(|v| matches!(*v, "active" | "waiting" | "cancelled")).map(|v| v.to_string());
            let Some(status) = status else { return fail("invalid", "등록 상태를 확인해 주세요.") };
            let row = self.one("SELECT * FROM enrollments WHERE program=? AND member=?", &[s(&program), s(&member)])?;
            Self::version(&row, version)?;
            if let Some(r) = &row {
                if r.get("status").and_then(|v| v.as_str()) == Some(status.as_str()) {
                    return fail("conflict", "이미 같은 등록 상태입니다.");
                }
                if effective.as_str() <= r.get("effective").and_then(|v| v.as_str()).unwrap_or("") {
                    return fail("invalid", "마지막 변경 이후의 적용 시각을 지정해 주세요.");
                }
            }
            if row.is_none() && status == "cancelled" {
                return fail("invalid", "등록 이력이 없습니다.");
            }
            if status == "active" {
                let course = self.one("SELECT * FROM programs WHERE code=?", &[s(&program)])?;
                let Some(course) = course else { return fail("invalid", "프로그램을 확인해 주세요.") };
                let count = int(&self.one("SELECT COUNT(*) n FROM enrollments WHERE program=? AND status='active'", &[s(&program)])?, "n");
                if count >= course.get("capacity").and_then(|v| v.as_i64()).unwrap_or(0) {
                    return fail("conflict", "정원이 찼습니다. 대기로 등록해 주세요.");
                }
                let first = self.one("SELECT member FROM enrollments WHERE program=? AND status='waiting' ORDER BY effective,member LIMIT 1", &[s(&program)])?;
                if let Some(f) = first {
                    if f.get("member").and_then(|v| v.as_str()) != Some(member.as_str()) {
                        return fail("conflict", "먼저 등록한 대기자의 참여 여부를 확인해 주세요.");
                    }
                }
            }
            if status != "active" && self.one("SELECT 1 FROM attendance a JOIN sessions s ON s.id=a.session WHERE s.program=? AND a.member=? AND s.starts>=? LIMIT 1", &[s(&program), s(&member), s(&effective)])?.is_some() {
                return fail("conflict", "적용 시각 이후 출석 기록이 있습니다. 기록을 확인하고 시각을 조정해 주세요.");
            }
            self.run("INSERT INTO enrollments VALUES (?,?,?,?,1) ON CONFLICT(program,member) DO UPDATE SET status=excluded.status,effective=excluded.effective,version=enrollments.version+1", &[s(&program), s(&member), s(&status), s(&effective)])?;
            let reason_v = g("reason")?;
            let reason = if truthy(reason_v) { js_string(reason_v) } else { String::new() };
            self.run("INSERT INTO enrollment_events(program,member,status,effective,actor,reason) VALUES (?,?,?,?,?,?)", &[s(&program), s(&member), s(&status), s(&effective), s(&actor.id_str()), s(&js_slice(&reason, 500))])?;
            return Ok(int(&row, "version") + 1);
        }
        let sid = required(g("session")?, 200)?;
        let session = self.one("SELECT * FROM sessions WHERE id=?", &[s(&sid)])?;
        let Some(session) = session else { return fail("invalid", "회차를 확인해 주세요.") };
        let sprog = session.get("program").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let session_id = session.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let starts = session.get("starts").and_then(|v| v.as_str()).unwrap_or("").to_string();
        Self::program_permission(actor, &sprog)?;
        let member = required(g("member")?, 200)?;
        if !self.active_at(&sprog, &member, &starts)? {
            return fail("invalid", "해당 회차의 참여 대상이 아닙니다.");
        }
        if action == "attendance.record" {
            if session.get("status").and_then(|v| v.as_str()) == Some("cancelled") {
                return fail("invalid", "휴강 회차에는 출석을 입력할 수 없습니다.");
            }
            let status = g("status")?.and_then(|v| v.as_str()).filter(|v| matches!(*v, "present" | "absent" | "excused" | "unrecorded")).map(|v| v.to_string());
            let Some(status) = status else { return fail("invalid", "출석 상태를 확인해 주세요.") };
            let row = self.one("SELECT * FROM attendance WHERE session=? AND member=?", &[s(&session_id), s(&member)])?;
            Self::version(&row, version)?;
            self.run("INSERT INTO attendance VALUES (?,?,?,?,?,1) ON CONFLICT(session,member) DO UPDATE SET status=excluded.status,actor=excluded.actor,updated=excluded.updated,version=attendance.version+1", &[s(&session_id), s(&member), s(&status), s(&actor.id_str()), s(&now_iso())])?;
            return Ok(int(&row, "version") + 1);
        }
        if action == "intervention.create" {
            const ACTIONS: [&str; 6] = ["문자회신", "유선연락", "대면", "보류", "메모", "이상없음"];
            const REASONS: [&str; 6] = ["건강", "입원", "가족", "이동", "우울·고립", "참여곤란"];
            let act = g("action")?.and_then(|v| v.as_str()).filter(|v| ACTIONS.contains(v)).map(|v| v.to_string());
            let Some(act) = act else { return fail("invalid", "조치를 선택해 주세요.") };
            let rv = g("reasons")?;
            let reasons = if truthy(rv) { rv.unwrap().clone() } else { json!([]) };
            let list = match &reasons {
                Value::Array(a) if a.iter().all(|r| r.as_str().map(|r| REASONS.contains(&r)).unwrap_or(false)) => a.clone(),
                _ => return fail("invalid", "사유 코드를 확인해 주세요."),
            };
            let mut uniq: Vec<Value> = Vec::new();
            for r in list {
                if !uniq.contains(&r) {
                    uniq.push(r);
                }
            }
            let iid = required(g("id")?, 200)?;
            self.run("INSERT INTO interventions VALUES (?,?,?,?,?,?,?,0,1)", &[s(&iid), s(&session_id), s(&member), s(&act), s(&js_stringify(&Value::Array(uniq))), s(&actor.id_str()), s(&now_iso())])?;
            return Ok(1);
        }
        if action == "intervention.cancel" {
            let iid = required(g("id")?, 200)?;
            let row = self.one("SELECT * FROM interventions WHERE id=? AND session=? AND member=?", &[s(&iid), s(&session_id), s(&member)])?;
            if row.is_none() {
                return fail("invalid", "개입 기록이 없습니다.");
            }
            Self::version(&row, version)?;
            let raw_id = g("id")?.cloned().unwrap_or(Value::Null);
            self.run("UPDATE interventions SET cancelled=1,version=version+1 WHERE id=?", &[to_sql(&raw_id)])?;
            return Ok(int(&row, "version") + 1);
        }
        fail("invalid", "지원하지 않는 작업입니다.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn admin() -> Actor {
        Actor { id: json!("test-admin"), role: json!("admin"), programs: None }
    }
    fn cmd(action: &str, payload: Value, base: i64) -> Value {
        json!({ "operationId": crate::crypto::id(), "action": action, "payload": payload, "baseVersion": base })
    }
    fn seed(db: &LocalDatabase) {
        let a = admin();
        db.execute(&cmd("program.save", json!({"code":"P1","name":"테스트 수업","time":"09:00","place":"교육실","instructor":"가상강사","capacity":1}), 0), Some(&a)).unwrap();
        for no in ["0001", "0002"] {
            db.execute(&cmd("member.save", json!({"no":no,"name":format!("가상{no}"),"phone":"01000000000"}), 0), Some(&a)).unwrap();
        }
        db.execute(&cmd("enrollment.change", json!({"program":"P1","member":"0001","status":"active","effective":"2026-01-01T00:00:00Z"}), 0), Some(&a)).unwrap();
        db.execute(&cmd("session.save", json!({"id":"S1","program":"P1","starts":"2026-01-02T09:00:00Z","status":"scheduled"}), 0), Some(&a)).unwrap();
    }
    fn msg(r: R<Value>) -> String {
        match r {
            Err(e) => e.public(),
            Ok(v) => panic!("expected error, got {v}"),
        }
    }

    /// agent/test/local-first-runtime.test.mjs 'transactional lifecycle' 이식.
    #[test]
    fn lifecycle() {
        let db = LocalDatabase::open(":memory:", "yh").unwrap();
        let a = admin();
        seed(&db);
        assert!(msg(db.execute(&cmd("enrollment.change", json!({"program":"P1","member":"0002","status":"active","effective":"2026-01-01T00:00:00Z"}), 0), Some(&a))).contains("정원"));
        db.execute(&cmd("enrollment.change", json!({"program":"P1","member":"0002","status":"waiting","effective":"2026-01-01T00:00:00Z"}), 0), Some(&a)).unwrap();
        let mark = cmd("attendance.record", json!({"session":"S1","member":"0001","status":"present"}), 0);
        db.execute(&mark, Some(&a)).unwrap();
        assert_eq!(db.execute(&mark, Some(&a)).unwrap()["status"], "committed");
        assert_eq!(int(&db.one("SELECT count(*) n FROM attendance", &[]).unwrap(), "n"), 1);
        let mut changed = mark.clone();
        changed["payload"]["status"] = json!("absent");
        assert!(msg(db.execute(&changed, Some(&a))).contains("작업 번호"));
        db.execute(&cmd("enrollment.change", json!({"program":"P1","member":"0001","status":"cancelled","effective":"2026-01-03T00:00:00Z"}), 1), Some(&a)).unwrap();
        let roster = |h| db.read(&json!("roster.read"), &json!({"program":"P1","session":"S1"}), &a, h).unwrap();
        assert_eq!(roster(false)["rows"].as_array().unwrap().len(), 0);
        assert_eq!(roster(true)["rows"][0]["attendance"], "present");
        db.execute(&cmd("intervention.create", json!({"id":"I1","session":"S1","member":"0001","action":"대면","reasons":["건강"]}), 0), Some(&a)).unwrap();
        db.execute(&cmd("intervention.cancel", json!({"id":"I1","session":"S1","member":"0001"}), 1), Some(&a)).unwrap();
        assert_eq!(int(&db.one("SELECT cancelled FROM interventions", &[]).unwrap(), "cancelled"), 1);
        assert!(msg(db.execute(&cmd("enrollment.change", json!({"program":"P1","member":"0001","status":"active","effective":"2026-01-04T00:00:00Z"}), 2), Some(&a))).contains("대기자"));
        db.execute(&cmd("enrollment.change", json!({"program":"P1","member":"0002","status":"active","effective":"2026-01-04T00:00:00Z"}), 1), Some(&a)).unwrap();
        db.execute(&cmd("enrollment.change", json!({"program":"P1","member":"0002","status":"cancelled","effective":"2026-01-05T00:00:00Z"}), 2), Some(&a)).unwrap();
        db.execute(&cmd("enrollment.change", json!({"program":"P1","member":"0001","status":"active","effective":"2026-01-06T00:00:00Z"}), 2), Some(&a)).unwrap();
        assert!(!db.active_at("P1", "0001", "2026-01-05T00:00:00.000Z").unwrap());
        assert!(db.active_at("P1", "0001", "2026-01-07T00:00:00.000Z").unwrap());
        let cat = db.read(&json!("catalog.read"), &json!({}), &a, false).unwrap();
        assert_eq!(cat["programs"][0]["participants"], 1);
        assert_eq!(cat["programs"][0]["waiting"], 0);
        let keys: Vec<_> = cat["programs"][0].as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["code", "name", "time", "place", "instructor", "capacity", "version", "participants", "waiting", "available"]);
        assert_eq!(roster(true)["rows"].as_array().unwrap().len(), 2);
        assert_eq!(db.all("PRAGMA foreign_key_check", &[]).unwrap().len(), 0);
    }

    #[test]
    fn teacher_and_versions() {
        let db = LocalDatabase::open(":memory:", "yh").unwrap();
        seed(&db);
        let t1 = Actor { id: json!("teacher"), role: json!("teacher"), programs: Some(json!(["P1"])) };
        let t0 = Actor { id: json!("teacher"), role: json!("teacher"), programs: Some(json!([])) };
        assert!(msg(db.execute(&cmd("member.save", json!({"no":"0001","name":"changed"}), 1), Some(&t1))).contains("관리자"));
        assert!(msg(db.execute(&json!({"action":"roster.read","payload":{"program":"P1","session":"S1"}}), Some(&t0))).contains("권한"));
        assert!(msg(db.execute(&cmd("member.save", json!({"no":"0001","name":"changed"}), 0), Some(&admin()))).contains("변경"));
        assert_eq!(msg(db.execute(&json!({"action":"x.save","operationId":"o","payload":{}}), Some(&admin()))), "필수 입력값을 확인해 주세요.");
        assert_eq!(db.execute(&json!(null), Some(&admin())), Err(AppError::Other));
        assert_eq!(msg(db.execute(&json!({"action":1}), Some(&admin()))), "잘못된 요청입니다.");
        assert_eq!(msg(db.execute(&json!({"action":"a"}), None)), "승인된 기기가 아닙니다.");
    }

    #[test]
    fn other_institution() {
        let dir = std::env::temp_dir().join(format!("tc-db-{}", crate::crypto::id()));
        let f = dir.join("institution.sqlite");
        let f = f.to_str().unwrap();
        drop(LocalDatabase::open(f, "a").unwrap());
        assert_eq!(LocalDatabase::open(f, "b").err(), Some(AppError::Plain("다른 기관의 DB입니다.".into())));
        let mode: String = LocalDatabase::open(f, "a").unwrap().conn.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
        assert_eq!(mode, "delete");
        std::fs::remove_dir_all(dir).ok();
    }
}
