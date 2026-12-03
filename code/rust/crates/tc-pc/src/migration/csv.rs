//! 옛 agent(CSV) 자료 폴더 → PC 원본 (agent/src/pc/migration/csv.mjs + 옛 store.mjs 의 읽기·회원명부·전화번호검사).

use super::contract::NAME_BROKEN;
use crate::error::{PcError, Result};
use crate::js;
use crate::store::{PcStore, W};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const CSV_FILES: [&str; 5] = ["회원명부.csv", "출결_실명.csv", "개입기록.csv", "연락메모.csv", ".동기화상태.json"];
pub const REVIEW_ATTENDANCE: &str = "이관검토_출결.csv";
pub const REVIEW_MEMBERS: &str = "이관검토_회원명부.csv";
pub const REVIEW_INTERVENTIONS: &str = "이관검토_개입.csv";
pub const REVIEW_SUMMARY: &str = "이관검토.json";
const BOM: &str = "\u{feff}";

pub fn review_file(kind: &str) -> &'static str {
    match kind {
        "attendance" => REVIEW_ATTENDANCE,
        "members" => REVIEW_MEMBERS,
        "interventions" => REVIEW_INTERVENTIONS,
        _ => REVIEW_SUMMARY,
    }
}

fn sha(b: &[u8]) -> String {
    js::sha256_hex(b)
}
fn re(cell: &'static OnceLock<Regex>, p: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(p).unwrap())
}
fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}
/// 숫자키: 숫자만이면 앞자리 0 을 뗀 값, 아니면 None.
pub fn numeric_key(no: &str) -> Option<String> {
    if !is_digits(no) {
        return None;
    }
    let t = no.trim_start_matches('0');
    Some(if t.is_empty() { "0".into() } else { t.to_string() })
}
fn yes(v: &Value) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    let s = if v.is_null() { String::new() } else { js::to_js_string(v) };
    re(&R, r"^(y|Y|예|1|true|적용)$").is_match(s.trim())
}
fn placeholder_name(v: &Value) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    !js::truthy(v) || re(&R, r"^\((명부에 없음|명부 번호 중복|이름 확인 필요)\)$").is_match(js::to_js_string(v).trim())
}
fn is_date(s: &str) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, r"^\d{4}-\d\d-\d\d$").is_match(s)
}
/// String(v ?? '')
fn s(v: &Value) -> String {
    if v.is_null() {
        String::new()
    } else {
        js::to_js_string(v)
    }
}

// ── CSV 읽기(csv-parse: columns·trim·bom·skip_empty_lines·CRLF/LF) ─────────────
fn parse_records(text: &str) -> std::result::Result<Vec<Vec<String>>, String> {
    let text = text.strip_prefix(BOM).unwrap_or(text);
    let cs: Vec<char> = text.chars().collect();
    let mut recs: Vec<Vec<String>> = vec![];
    let mut rec: Vec<String> = vec![];
    let mut field = String::new();
    let mut quoted = false; // 이 칸이 따옴표로 시작했다
    let mut in_q = false;
    let mut after_q = false;
    let mut started = false; // 이 줄에 무엇이든 있었다
    let mut i = 0;
    let push_field = |rec: &mut Vec<String>, field: &mut String, quoted: bool| {
        let v = if quoted { std::mem::take(field) } else { std::mem::take(field).trim().to_string() };
        rec.push(v);
    };
    while i < cs.len() {
        let c = cs[i];
        if in_q {
            if c == '"' {
                if i + 1 < cs.len() && cs[i + 1] == '"' {
                    field.push('"');
                    i += 2;
                    continue;
                }
                in_q = false;
                after_q = true;
            } else {
                field.push(c);
            }
            i += 1;
            continue;
        }
        if c == '"' && !after_q && field.trim().is_empty() {
            field.clear();
            quoted = true;
            in_q = true;
            started = true;
            i += 1;
            continue;
        }
        if c == ',' {
            push_field(&mut rec, &mut field, quoted);
            quoted = false;
            after_q = false;
            started = true;
            i += 1;
            continue;
        }
        if c == '\n' || (c == '\r' && i + 1 < cs.len() && cs[i + 1] == '\n') || (c == '\r' && i + 1 == cs.len()) {
            if started || !field.trim().is_empty() {
                push_field(&mut rec, &mut field, quoted);
                recs.push(std::mem::take(&mut rec));
            }
            field.clear();
            quoted = false;
            after_q = false;
            started = false;
            i += if c == '\r' && i + 1 < cs.len() { 2 } else { 1 };
            continue;
        }
        if after_q {
            if c.is_whitespace() {
                i += 1;
                continue;
            }
            return Err(format!("Invalid Closing Quote: got \"{}\"", c));
        }
        field.push(c);
        if !c.is_whitespace() {
            started = true;
        }
        i += 1;
    }
    if in_q {
        return Err("Quote Not Closed".into());
    }
    if started || !field.trim().is_empty() {
        push_field(&mut rec, &mut field, quoted);
        recs.push(rec);
    }
    // 빈 줄(모든 칸 빈 한 칸짜리) 건너뛰기
    Ok(recs.into_iter().filter(|r| !(r.len() == 1 && r[0].is_empty())).collect())
}

/// 옛 store.mjs 읽기(file) — 머리줄 칸 이름으로 된 객체 목록. 없으면 Ok(None).
pub fn read_csv(file: &Path) -> Result<Option<Vec<Map<String, Value>>>> {
    let bytes = match std::fs::read(file) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let text = String::from_utf8_lossy(&bytes);
    let recs = parse_records(&text).map_err(|m| PcError::new("CSV", m))?;
    let mut it = recs.into_iter();
    let Some(head) = it.next() else { return Ok(Some(vec![])) };
    let head: Vec<String> = head.into_iter().map(|c| c.trim_start_matches('\u{feff}').trim().to_string()).collect();
    let mut out = vec![];
    for (n, r) in it.enumerate() {
        if r.len() != head.len() {
            return Err(PcError::new("CSV_RECORD_INCONSISTENT_FIELDS_LENGTH", format!("Invalid Record Length: columns length is {}, got {} on line {}", head.len(), r.len(), n + 2)));
        }
        let mut m = Map::new();
        for (k, v) in head.iter().zip(r) {
            m.insert(k.clone(), Value::String(v));
        }
        out.push(m);
    }
    Ok(Some(out))
}

/// csv-stringify(header, columns, record_delimiter windows) — BOM 은 부르는 쪽이 붙인다.
pub fn stringify_csv(rows: &[Value], columns: &[&str]) -> String {
    let cell = |v: &Value| -> String {
        let t = match v {
            Value::Null => String::new(),
            Value::Bool(true) => "1".into(),
            Value::Bool(false) => String::new(),
            other => js::to_js_string(other),
        };
        if t.contains(',') || t.contains('"') || t.contains("\r\n") {
            format!("\"{}\"", t.replace('"', "\"\""))
        } else {
            t
        }
    };
    let mut out = String::new();
    out.push_str(&columns.iter().map(|c| cell(&json!(c))).collect::<Vec<_>>().join(","));
    out.push_str("\r\n");
    for r in rows {
        out.push_str(&columns.iter().map(|c| cell(r.get(*c).unwrap_or(&Value::Null))).collect::<Vec<_>>().join(","));
        out.push_str("\r\n");
    }
    out
}

/// 옛 store.mjs 전화번호검사.
pub fn phone_check(raw: &str) -> (String, Option<String>) {
    static P82: OnceLock<Regex> = OnceLock::new();
    static OK: OnceLock<Regex> = OnceLock::new();
    static MISS0: OnceLock<Regex> = OnceLock::new();
    let mut d: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    if d.is_empty() {
        return (String::new(), None);
    }
    if re(&P82, r"^82(1[016789]|2|[3-6]\d|70|50\d)\d{7,8}$").is_match(&d) {
        d = format!("0{}", &d[2..]);
    }
    let ok = re(&OK, r"^(01[016789]\d{7,8}|02\d{7,8}|0[3-6]\d\d{7,8}|070\d{8}|050\d\d{8})$").is_match(&d);
    if ok {
        return (d, None);
    }
    let why = if re(&MISS0, r"^1\d{8,9}$").is_match(&d) {
        "앞자리 0 이 빠진 듯(엑셀이 숫자로 저장하며 지운 것으로 보임)".to_string()
    } else if d.len() <= 9 {
        format!("자리수 부족({}자리) — 앞자리 0 이 빠졌거나 번호가 잘렸을 수 있음", d.len())
    } else if d.len() > 12 {
        format!("자리수 초과({}자리) — 두 번호가 붙었거나 다른 값이 섞인 듯", d.len())
    } else {
        "한국 전화번호 형식이 아님".to_string()
    };
    (String::new(), Some(format!("{} — {}", d, why)))
}

pub struct RosterEntry {
    pub name: String,
    pub phone: String,
    pub opt_out: bool,
}
/// 옛 회원명부(명부맵) — 삽입 순서 유지.
pub struct Roster {
    pub entries: Vec<(String, RosterEntry)>,
    pub phone_errors: usize,
}
fn read_roster(folder: &Path) -> Result<Option<Roster>> {
    let Some(rows) = read_csv(&folder.join("회원명부.csv"))? else { return Ok(None) };
    static OPT: OnceLock<Regex> = OnceLock::new();
    let mut entries: Vec<(String, RosterEntry)> = vec![];
    let mut idx: HashMap<String, usize> = HashMap::new();
    let mut errs = 0;
    for r in rows {
        let no = r.get("회원번호").map(s).unwrap_or_default();
        if no.is_empty() {
            continue;
        }
        let (phone, err) = phone_check(&r.get("전화번호").map(s).unwrap_or_default());
        if err.is_some() {
            errs += 1;
        }
        let e = RosterEntry {
            name: r.get("이름").map(s).unwrap_or_default(),
            phone,
            opt_out: re(&OPT, r"^(y|Y|예|거부|1|true)$").is_match(&r.get("수신거부").map(s).unwrap_or_default()),
        };
        match idx.get(&no) {
            Some(i) => entries[*i].1 = e,
            None => {
                idx.insert(no.clone(), entries.len());
                entries.push((no, e));
            }
        }
    }
    Ok(Some(Roster { entries, phone_errors: errs }))
}

/// 폴더 대상 파일의 SHA-256(없는 파일은 null). 키 순서 = CSV_FILES.
pub fn fingerprint_folder(folder: &Path) -> Result<Value> {
    let mut m = Map::new();
    for f in CSV_FILES {
        match std::fs::read(folder.join(f)) {
            Ok(b) => {
                m.insert(f.into(), json!(sha(&b)));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                m.insert(f.into(), Value::Null);
            }
            Err(e) => return Err(e.into()),
        }
    }
    Ok(Value::Object(m))
}

#[derive(Default, Clone)]
pub struct MemberHit {
    pub member_no: Option<String>,
    pub fixed: bool,
    pub dup: bool,
}
#[derive(Default, Clone)]
pub struct ClassHit {
    pub class_id: Option<String>,
    pub known: bool,
    pub by_name: bool,
    pub ambiguous: bool,
}
/// 원본 DB 의 회원·수업 해결기.
pub struct Resolver {
    by_norm: HashMap<String, Option<String>>,
    by_name: HashMap<String, Option<String>>,
}
impl Resolver {
    pub fn new(st: &PcStore) -> Result<Self> {
        let mut by_norm: HashMap<String, Option<String>> = HashMap::new();
        for m in st.list_members()? {
            let no = s(&m["member_no"]);
            if let Some(k) = numeric_key(&no) {
                let v = match by_norm.get(&k) {
                    Some(prev) if prev.as_deref() != Some(no.as_str()) => None,
                    _ => Some(no.clone()),
                };
                by_norm.insert(k, v);
            }
        }
        let mut by_name: HashMap<String, Option<String>> = HashMap::new();
        for c in st.list_classes(true)? {
            let n = s(&c["name"]);
            let v = if by_name.contains_key(&n) { None } else { Some(s(&c["id"])) };
            by_name.insert(n, v);
        }
        Ok(Resolver { by_norm, by_name })
    }
    pub fn member(&self, st: &PcStore, no: &Value) -> Result<MemberHit> {
        let no = s(no).trim().to_string();
        if no.is_empty() {
            return Ok(MemberHit::default());
        }
        if st.get_member(&no)?.is_some() {
            return Ok(MemberHit { member_no: Some(no), ..Default::default() });
        }
        let Some(k) = numeric_key(&no) else { return Ok(MemberHit::default()) };
        match self.by_norm.get(&k) {
            None => Ok(MemberHit::default()),
            Some(None) => Ok(MemberHit { dup: true, ..Default::default() }),
            Some(Some(real)) => Ok(MemberHit { member_no: Some(real.clone()), fixed: true, dup: false }),
        }
    }
    pub fn class_id(&self, st: &PcStore, id: &Value, name: &Value) -> Result<ClassHit> {
        let id = s(id).trim().to_string();
        if !id.is_empty() {
            let known = st.get_class(&id)?.is_some();
            return Ok(ClassHit { class_id: Some(id), known, ..Default::default() });
        }
        let n = s(name).trim().to_string();
        match self.by_name.get(&n) {
            _ if n.is_empty() => Ok(ClassHit { ambiguous: false, ..Default::default() }),
            None => Ok(ClassHit::default()),
            Some(None) => Ok(ClassHit { by_name: true, ambiguous: true, ..Default::default() }),
            Some(Some(found)) => Ok(ClassHit { class_id: Some(found.clone()), known: true, by_name: true, ambiguous: false }),
        }
    }
}

type Write = Box<dyn FnOnce(&mut PcStore) -> Result<()> + Send>;

fn get<'a>(r: &'a Map<String, Value>, k: &str) -> &'a Value {
    static NULL: Value = Value::Null;
    r.get(k).unwrap_or(&NULL)
}
fn obj(pairs: Vec<(&str, Value)>) -> Value {
    let mut m = Map::new();
    for (k, v) in pairs {
        m.insert(k.into(), v);
    }
    Value::Object(m)
}
fn opt_str(v: &Value) -> Value {
    if js::truthy(v) {
        v.clone()
    } else {
        Value::Null
    }
}

pub fn path_resolve(p: &Path) -> PathBuf {
    crate::app::config::resolve_path(p)
}

/// 옛 CSV 폴더 → 검토 목록 계산 + 서버와 어긋나지 않는 것만 적용.
pub fn import_legacy_csv(st: &mut PcStore, folder: &Path, log: &dyn Fn(&str)) -> Result<Value> {
    let folder = path_resolve(folder);
    let fingerprints = fingerprint_folder(&folder)?;
    if fingerprints.as_object().unwrap().values().all(|v| v.is_null()) {
        return Err(PcError::new("error", format!("옛 자료 폴더에 이관할 파일이 없습니다: {}", folder.display())));
    }
    let import_hash = sha(js::stringify(&fingerprints).as_bytes())[..16].to_string();
    let resolve = Resolver::new(st)?;
    let mut counts = json!({ "명부": {}, "출결": {}, "개입": {}, "메모": {}, "상태": {} });
    let mut rv_att: Vec<Value> = vec![];
    let mut rv_mem: Vec<Value> = vec![];
    let mut rv_iv: Vec<Value> = vec![];
    let mut writes: Vec<Write> = vec![];
    let now = js::now_iso;

    // ── 회원명부.csv
    if let Some(roster) = read_roster(&folder)? {
        let mut c = Map::new();
        let mut cnt: Vec<(&str, i64)> = vec![("읽음", roster.entries.len() as i64), ("번호오류", roster.phone_errors as i64), ("수신거부", 0), ("전화반영", 0), ("이름불일치", 0), ("서버에없음", 0), ("번호보정", 0), ("번호중복", 0), ("이름깨짐후보", 0)];
        let mut bump = |k: &str| {
            for x in cnt.iter_mut() {
                if x.0 == k {
                    x.1 += 1;
                }
            }
        };
        for (no, m) in &roster.entries {
            if m.opt_out {
                bump("수신거부");
            }
            let f = resolve.member(st, &json!(no))?;
            if f.fixed {
                bump("번호보정");
            }
            let row = |member_no: &str, server_name: &Value, why: &str| {
                obj(vec![("회원번호", json!(member_no)), ("명부회원번호", json!(no)), ("서버이름", server_name.clone()), ("명부이름", json!(m.name)), ("명부전화번호", json!(m.phone)), ("수신거부", json!(if m.opt_out { "Y" } else { "" })), ("사유", json!(why)), ("적용", json!(""))])
            };
            if f.dup {
                bump("번호중복");
                rv_mem.push(row("", &json!(""), "회원번호 중복(앞자리 0 을 떼면 서버에 둘 이상)"));
                continue;
            }
            let Some(mno) = f.member_no.clone() else {
                bump("서버에없음");
                rv_mem.push(row("", &json!(""), "서버에 없음"));
                continue;
            };
            let sm = st.get_member(&mno)?.unwrap_or_default();
            let same = s(&sm["name"]).trim() == m.name.trim();
            if js::truthy(&sm["name_broken"]) {
                bump("이름깨짐후보");
                rv_mem.push(row(&mno, &sm["name"], "서버 이름 복호 실패 — 명부 이름 후보"));
            } else if !same {
                bump("이름불일치");
                rv_mem.push(row(&mno, &sm["name"], "이름 불일치(서버 ≠ 명부)"));
                continue;
            }
            bump("전화반영");
            let phone = if m.phone.is_empty() { Value::Null } else { json!(m.phone) };
            let opt = m.opt_out;
            writes.push(Box::new(move |st: &mut PcStore| {
                st.upsert_member(&json!({ "memberNo": mno, "phone": phone, "optOut": opt }), W::src("bootstrap"))?;
                Ok(())
            }));
        }
        for (k, v) in cnt {
            c.insert(k.into(), json!(v));
        }
        counts["명부"] = Value::Object(c);
    }
    // ── 출결_실명.csv
    if let Some(att) = read_csv(&folder.join("출결_실명.csv"))? {
        let (mut overlap, mut differ, mut review, mut unknown_class, mut unknown_member) = (0, 0, 0, 0, 0);
        for r in &att {
            let cl = resolve.class_id(st, get(r, "수업ID"), get(r, "수업명"))?;
            let mem = resolve.member(st, get(r, "회원번호"))?;
            let why: String;
            if cl.class_id.is_none() {
                why = if cl.ambiguous { "수업명이 둘 이상(수업ID 없음)" } else { "수업ID 없음·수업명 미발견" }.into();
                unknown_class += 1;
            } else if mem.member_no.is_none() {
                why = if mem.dup { "회원번호 중복" } else { "회원번호 미상(서버에 없음)" }.into();
                unknown_member += 1;
            } else {
                let d = s(get(r, "날짜")).trim().to_string();
                if let Some(a) = st.get_attendance(cl.class_id.as_deref().unwrap(), mem.member_no.as_deref().unwrap(), &d)? {
                    overlap += 1;
                    if s(&a["status"]) != s(get(r, "상태")).trim() {
                        differ += 1;
                    }
                    continue;
                }
                why = if cl.known { "서버에 없음(지난 학기·삭제된 줄 등)" } else { "서버에 없음(수업도 서버에 없음 — 지난 수업)" }.into();
            }
            review += 1;
            rv_att.push(obj(vec![
                ("날짜", get(r, "날짜").clone()),
                ("회차", get(r, "회차").clone()),
                ("수업명", get(r, "수업명").clone()),
                ("수업ID", json!(cl.class_id.clone().unwrap_or_default())),
                ("회원번호", mem.member_no.clone().map(Value::String).unwrap_or_else(|| get(r, "회원번호").clone())),
                ("이름", get(r, "이름").clone()),
                ("상태", get(r, "상태").clone()),
                ("결석계", if js::truthy(get(r, "결석계")) { get(r, "결석계").clone() } else { json!("") }),
                ("사유", json!(why)),
                ("적용", json!("")),
            ]));
        }
        counts["출결"] = json!({ "읽음": att.len(), "서버와겹침": overlap, "상태다름": differ, "검토": review, "수업불명": unknown_class, "회원미상": unknown_member });
    }
    // ── 개입기록.csv
    if let Some(iv) = read_csv(&folder.join("개입기록.csv"))? {
        let (mut overlap, mut added, mut deleted, mut review) = (0, 0, 0, 0);
        let mut seen: HashSet<String> = HashSet::new();
        for r in &iv {
            let id = s(get(r, "개입ID")).trim().to_string();
            let cl = resolve.class_id(st, get(r, "수업ID"), get(r, "수업명"))?;
            let mem = resolve.member(st, get(r, "회원번호"))?;
            let date_ok = is_date(&s(get(r, "결석일")));
            let action = s(get(r, "조치")).trim().to_string();
            if id.is_empty() || seen.contains(&id) || cl.class_id.is_none() || mem.member_no.is_none() || !date_ok || action.is_empty() {
                review += 1;
                let why = if id.is_empty() {
                    "개입ID 없음"
                } else if seen.contains(&id) {
                    "개입ID 중복 줄"
                } else if cl.class_id.is_none() {
                    "수업 불명"
                } else if mem.member_no.is_none() {
                    "회원번호 미상"
                } else {
                    "날짜·조치 형식"
                };
                rv_iv.push(obj(vec![
                    ("개입ID", json!(id)),
                    ("결석일", get(r, "결석일").clone()),
                    ("수업명", get(r, "수업명").clone()),
                    ("수업ID", json!(cl.class_id.clone().unwrap_or_default())),
                    ("회원번호", mem.member_no.clone().map(Value::String).unwrap_or_else(|| get(r, "회원번호").clone())),
                    ("이름", get(r, "이름").clone()),
                    ("조치", get(r, "조치").clone()),
                    ("기록시각", get(r, "기록시각").clone()),
                    ("삭제", if js::truthy(get(r, "삭제")) { get(r, "삭제").clone() } else { json!("") }),
                    ("사유", json!(why)),
                    ("적용", json!("")),
                ]));
                continue;
            }
            seen.insert(id.clone());
            if st.get_intervention(&id)?.is_some() {
                overlap += 1;
            } else {
                added += 1;
            }
            let del = s(get(r, "삭제")).trim() == "Y";
            if del {
                deleted += 1;
            }
            let row = json!({ "id": id, "classId": cl.class_id, "memberNo": mem.member_no, "sessionDate": s(get(r, "결석일")).trim(), "action": action, "reasons": [], "recordedBy": "(옛 CSV)", "recordedAt": opt_str(get(r, "기록시각")) });
            let mod_at = if js::truthy(get(r, "수정시각")) { s(get(r, "수정시각")) } else { String::new() };
            writes.push(Box::new(move |st: &mut PcStore| {
                st.record_intervention(&row, "csv")?;
                let cur = st.get_intervention(&id)?.unwrap_or_default();
                if del && !js::truthy(cur.get("deleted_at").unwrap_or(&Value::Null)) {
                    let at = if mod_at.is_empty() { now() } else { mod_at };
                    st.delete_intervention(&id, Some(&at), Some("(옛 CSV)"))?;
                }
                Ok(())
            }));
        }
        counts["개입"] = json!({ "읽음": iv.len(), "서버와겹침": overlap, "추가": added, "삭제표시": deleted, "검토": review });
    }
    // ── 연락메모.csv
    if let Some(memos) = read_csv(&folder.join("연락메모.csv"))? {
        let (mut added, mut dup) = (0, 0);
        let mut seen: HashSet<String> = HashSet::new();
        for r in &memos {
            let text = s(get(r, "메모")).trim().to_string();
            if text.is_empty() {
                continue;
            }
            let key_src = json!([get(r, "적은시각"), get(r, "결석일"), get(r, "수업명"), get(r, "회원번호"), text, get(r, "적은사람")]);
            let key = format!("csv-memo|{}", &sha(js::stringify(&key_src).as_bytes())[..32]);
            if seen.contains(&key) || st.has_operation(&key)? {
                dup += 1;
                continue;
            }
            seen.insert(key.clone());
            added += 1;
            let cl = resolve.class_id(st, &json!(""), get(r, "수업명"))?;
            let mem = resolve.member(st, get(r, "회원번호"))?;
            let sd = Some(s(get(r, "결석일"))).filter(|d| is_date(d));
            let member_no = mem.member_no.clone().or_else(|| Some(s(get(r, "회원번호"))).filter(|x| !x.is_empty()));
            let written_by = Some(s(get(r, "적은사람"))).filter(|x| !x.is_empty() && js::truthy(get(r, "적은사람")));
            let written_at = if js::truthy(get(r, "적은시각")) { s(get(r, "적은시각")) } else { String::new() };
            let op_key = mem.member_no.clone();
            let class_id = cl.class_id.clone();
            writes.push(Box::new(move |st: &mut PcStore| {
                let req = json!({ "key": key });
                st.operation(&key, "csv", Some("csv"), "memo.import", op_key.as_deref(), Some(&req), move |s| {
                    let at = if written_at.is_empty() { now() } else { written_at };
                    let id = s.add_memo(&text, sd.as_deref(), class_id.as_deref(), member_no.as_deref(), written_by.as_deref(), Some(&at))?;
                    Ok(json!({ "id": id }))
                })?;
                Ok(())
            }));
        }
        counts["메모"] = json!({ "읽음": memos.len(), "추가": added, "중복": dup });
    }
    // ── .동기화상태.json
    let st0: Option<Value> = match std::fs::read(folder.join(".동기화상태.json")) {
        Ok(b) => Some(serde_json::from_slice(&b).map_err(|e| PcError::new("error", e.to_string()))?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    if let Some(st0) = st0 {
        let (mut sent, mut mock, mut first, mut pend) = (0, 0, 0, 0);
        let entries = |k: &str| st0.get(k).and_then(|v| v.as_object()).cloned().unwrap_or_default();
        for (k, v) in entries("처음본시각") {
            first += 1;
            let at = s(&v);
            writes.push(Box::new(move |s: &mut PcStore| s.sms_log_seen(&k, Some(&at), Some("absence"))));
        }
        let at_of = |v: &Value| -> String {
            match v {
                Value::String(x) => x.clone(),
                _ => {
                    let t = js::get(v, "시각");
                    if js::truthy(t) {
                        s(t)
                    } else {
                        now()
                    }
                }
            }
        };
        for (k, v) in entries("보낸것") {
            sent += 1;
            let at = at_of(&v);
            writes.push(Box::new(move |s: &mut PcStore| s.sms_log_sent(&k, Some(&at), Some("absence"))));
        }
        for (k, v) in entries("모의보낸것") {
            mock += 1;
            let at = at_of(&v);
            writes.push(Box::new(move |s: &mut PcStore| s.sms_log_sent(&format!("모의|{}", k), Some(&at), Some("모의"))));
        }
        for (_k, v) in entries("삭제대기") {
            let id = s(js::get(&v, "수업ID")).trim().to_string();
            let no = s(js::get(&v, "회원번호")).trim().to_string();
            let d = s(js::get(&v, "날짜")).trim().to_string();
            if id.is_empty() || no.is_empty() || d.is_empty() {
                continue;
            }
            pend += 1;
            let real = resolve.member(st, &json!(no))?.member_no.unwrap_or(no);
            let key = format!("{}|{}|{}", id, real, d);
            let seen_at = if js::truthy(js::get(&v, "등록")) { s(js::get(&v, "등록")) } else { now() };
            writes.push(Box::new(move |s: &mut PcStore| {
                s.note_pending_delete(&key, "attendance.clear", None, Some(&seen_at))?;
                Ok(())
            }));
        }
        let nn = |k: &str| st0.get(k).cloned().unwrap_or(Value::Null);
        let cursor = js::stringify(&json!({ "커서": nn("커서"), "개입커서": nn("개입커서"), "마지막동기화": nn("마지막동기화"), "삭제대기미룸": nn("삭제대기미룸"), "가져온시각": now() }));
        writes.push(Box::new(move |s: &mut PcStore| s.set_meta("legacy_cursor", Some(&cursor))));
        counts["상태"] = json!({ "보낸것": sent, "모의보낸것": mock, "처음본시각": first, "삭제대기": pend });
    }
    // ── 적용(한 트랜잭션, 멱등)
    let n_writes = writes.len();
    let req = json!({ "fingerprints": fingerprints });
    let folder_s = folder.display().to_string();
    let (replayed, _) = st.operation(&format!("csv-import|{}", import_hash), "csv", Some("csv"), "csv.import", Some(&folder_s), Some(&req), move |s| {
        for w in writes {
            w(s)?;
        }
        Ok(json!({ "writes": n_writes }))
    })?;
    let after = fingerprint_folder(&folder)?;
    if js::stringify(&after) != js::stringify(&fingerprints) {
        return Err(PcError::new("error", "이관 중 원본 파일이 바뀌었습니다(다른 프로그램이 쓰는 중?). 옛 agent 를 끄고 다시 실행해 주세요."));
    }
    log(&format!(
        "[이행] 옛 CSV {} · 검토 목록: 출결 {} · 명부 {} · 개입 {}",
        if replayed { "(같은 파일로 이미 적용됨, 건너뜀)".to_string() } else { format!("적용 {}건", n_writes) },
        rv_att.len(),
        rv_mem.len(),
        rv_iv.len()
    ));
    Ok(json!({ "counts": counts, "review": { "attendance": rv_att, "members": rv_mem, "interventions": rv_iv }, "fingerprints": fingerprints, "replayed": replayed, "writes": n_writes }))
}

const COLS_ATT: [&str; 10] = ["날짜", "회차", "수업명", "수업ID", "회원번호", "이름", "상태", "결석계", "사유", "적용"];
const COLS_MEM: [&str; 8] = ["회원번호", "명부회원번호", "서버이름", "명부이름", "명부전화번호", "수신거부", "사유", "적용"];
const COLS_IV: [&str; 11] = ["개입ID", "결석일", "수업명", "수업ID", "회원번호", "이름", "조치", "기록시각", "삭제", "사유", "적용"];

/// 검토 목록 파일(CSV UTF-8 BOM + JSON). 반환 [{kind, file, rows}].
pub fn write_review_files(out_dir: &Path, review: &Value, summary: &Value) -> Result<Value> {
    std::fs::create_dir_all(out_dir)?;
    let mut written = vec![];
    for (kind, cols) in [("attendance", &COLS_ATT[..]), ("members", &COLS_MEM[..]), ("interventions", &COLS_IV[..])] {
        let rows = review.get(kind).and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let file = out_dir.join(review_file(kind));
        std::fs::write(&file, format!("{}{}", BOM, stringify_csv(&rows, cols)))?;
        written.push(json!({ "kind": kind, "file": file.display().to_string(), "rows": rows.len() }));
    }
    let mut sm = summary.as_object().cloned().unwrap_or_default();
    sm.insert("at".into(), json!(js::now_iso()));
    let n = |k: &str| review.get(k).and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
    sm.insert("rows".into(), json!({ "attendance": n("attendance"), "members": n("members"), "interventions": n("interventions") }));
    std::fs::write(out_dir.join(REVIEW_SUMMARY), js::stringify_pretty(&Value::Object(sm)))?;
    Ok(Value::Array(written))
}

/// 담당자가 `적용=Y` 로 고른 검토 줄만 원본에 넣는다.
pub fn apply_review(st: &mut PcStore, out_dir: &Path, log: &dyn Fn(&str)) -> Result<Value> {
    let mut result = json!({
        "attendance": { "적용": 0, "건너뜀": 0, "이미적용": 0 },
        "members": { "적용": 0, "건너뜀": 0, "이미적용": 0 },
        "interventions": { "적용": 0, "건너뜀": 0, "이미적용": 0 },
    });
    fn ensure_class(st: &mut PcStore, id: &str, name: &Value) -> Result<bool> {
        if id.is_empty() {
            return Ok(false);
        }
        if st.get_class(id)?.is_none() {
            let n = if js::truthy(name) { name.clone() } else { json!(id) };
            st.upsert_class(&json!({ "id": id, "name": n }), W::src("bootstrap"))?;
            st.end_class(id, W::src("bootstrap").by(Some("(옛 CSV 이관)".into())))?;
        }
        Ok(true)
    }
    fn ensure_member(st: &mut PcStore, no: &str, name: &Value) -> Result<bool> {
        if no.is_empty() {
            return Ok(false);
        }
        if st.get_member(no)?.is_none() {
            let ph = placeholder_name(name);
            st.upsert_member(&json!({ "memberNo": no, "name": if ph { json!(NAME_BROKEN) } else { json!(s(name).trim()) }, "nameBroken": ph }), W::src("bootstrap"))?;
        }
        Ok(true)
    }
    let mut run = |st: &mut PcStore, kind: &str, r: &Map<String, Value>, f: Box<dyn FnOnce(&mut PcStore) -> Result<Value> + Send>| -> Result<()> {
        if !yes(get(r, "적용")) {
            inc(&mut result[kind]["건너뜀"]);
            return Ok(());
        }
        let id = format!("review-apply|{}|{}", kind, &sha(js::stringify(&Value::Object(r.clone())).as_bytes())[..32]);
        let req = json!({ "id": id });
        let (replayed, res) = st.operation(&id, "csv", Some("review"), &format!("review.{}", kind), None, Some(&req), f)?;
        if replayed {
            inc(&mut result[kind]["이미적용"]);
        } else if res == json!(false) {
            inc(&mut result[kind]["건너뜀"]);
        } else {
            inc(&mut result[kind]["적용"]);
        }
        Ok(())
    };
    let read = |k: &str| -> Result<Vec<Map<String, Value>>> { Ok(read_csv(&out_dir.join(review_file(k)))?.unwrap_or_default()) };
    let (rows_att, rows_mem, rows_iv) = (read("attendance")?, read("members")?, read("interventions")?);
    for r in rows_mem {
        let rr = r.clone();
        run(st, "members", &r, Box::new(move |st| {
            let a = s(get(&rr, "회원번호"));
            let no = if a.is_empty() { s(get(&rr, "명부회원번호")) } else { a }.trim().to_string();
            if no.is_empty() || placeholder_name(get(&rr, "명부이름")) {
                return Ok(json!(false));
            }
            st.upsert_member(
                &json!({ "memberNo": no, "name": s(get(&rr, "명부이름")).trim(), "nameBroken": false, "phone": opt_str(get(&rr, "명부전화번호")), "optOut": yes(get(&rr, "수신거부")) }),
                W::src("bootstrap"),
            )?;
            Ok(Value::Null)
        }))?;
    }
    for r in rows_att {
        let rr = r.clone();
        run(st, "attendance", &r, Box::new(move |st| {
            let id = s(get(&rr, "수업ID")).trim().to_string();
            let no = s(get(&rr, "회원번호")).trim().to_string();
            let d = s(get(&rr, "날짜")).trim().to_string();
            if !is_date(&d) || !ensure_class(st, &id, get(&rr, "수업명"))? || !ensure_member(st, &no, get(&rr, "이름"))? {
                return Ok(json!(false));
            }
            let round = if get(&rr, "회차").as_str() == Some("") { Value::Null } else { get(&rr, "회차").clone() };
            let status = s(get(&rr, "상태")).trim().to_string();
            st.set_attendance(
                &json!({ "classId": id, "memberNo": no, "sessionDate": d, "roundNo": round, "status": if status.is_empty() { Value::Null } else { json!(status) }, "recordedBy": "(옛 CSV 이관)", "recordedAt": js::now_iso() }),
                W::src("bootstrap"),
            )?;
            let notice = s(get(&rr, "결석계")).trim().to_string();
            if !notice.is_empty() {
                st.upsert_absence_notice(&id, &no, &d, None, Some(&notice))?;
            }
            Ok(Value::Null)
        }))?;
    }
    for r in rows_iv {
        let rr = r.clone();
        run(st, "interventions", &r, Box::new(move |st| {
            let id = s(get(&rr, "개입ID")).trim().to_string();
            let cid = s(get(&rr, "수업ID")).trim().to_string();
            let no = s(get(&rr, "회원번호")).trim().to_string();
            let d = s(get(&rr, "결석일")).trim().to_string();
            if id.is_empty() || !is_date(&d) || s(get(&rr, "조치")).trim().is_empty() || !ensure_class(st, &cid, get(&rr, "수업명"))? || !ensure_member(st, &no, get(&rr, "이름"))? {
                return Ok(json!(false));
            }
            st.record_intervention(
                &json!({ "id": id, "classId": cid, "memberNo": no, "sessionDate": d, "action": s(get(&rr, "조치")).trim(), "reasons": [], "recordedBy": "(옛 CSV)", "recordedAt": opt_str(get(&rr, "기록시각")) }),
                "csv",
            )?;
            let cur = st.get_intervention(&id)?.unwrap_or_default();
            if s(get(&rr, "삭제")).trim() == "Y" && !js::truthy(cur.get("deleted_at").unwrap_or(&Value::Null)) {
                st.delete_intervention(&id, Some(&js::now_iso()), Some("(옛 CSV)"))?;
            }
            Ok(Value::Null)
        }))?;
    }
    let g = |k: &str, f: &str| result[k][f].as_i64().unwrap_or(0);
    log(&format!(
        "[이행] 검토 반영 — 출결 {} · 명부 {} · 개입 {} (이미 반영 {})",
        g("attendance", "적용"),
        g("members", "적용"),
        g("interventions", "적용"),
        g("attendance", "이미적용") + g("members", "이미적용") + g("interventions", "이미적용")
    ));
    Ok(result)
}
fn inc(v: &mut Value) {
    *v = json!(v.as_i64().unwrap_or(0) + 1);
}
