//! (rust/crates/tc-pc/src/analysis/projection.rs 에서 가져왔다 — PC 저장소 부분만 뺐다. 워커 판은 locale_cmp 가 wasm 에서 JS Intl 을 쓴다)
//! 연결 분석 입력 만들기 — backend-base/worker/src/analysis-projection.js(buildInput·forbiddenKeyIn·shift),
//! analysis-days.js(combineDays), analysis-worker/src/contract.js(validateInput·date·member·email) 와
//! agent/src/pc/analysis/projection.mjs(projectAnalysisPc) 를 한 파일로 옮겼다. 결과는 JS 와 같은 JSON(키 순서 포함).

use super::js;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

pub const VERSION: &str = "connection-review-v2";
pub const MAX_MEMBERS: usize = 500;
pub const MAX_ROWS: usize = 20000;
pub const FORBIDDEN_INPUT_KEYS: &[&str] = &["name", "phone", "memo", "reason", "email", "note", "tel", "address", "birth"];

/// JS AnalysisError(code, status) — message 도 code.
#[derive(Debug, Clone, PartialEq)]
pub struct AnalysisError {
    pub code: String,
    pub status: u16,
}
pub type Result<T> = std::result::Result<T, AnalysisError>;
pub fn analysis_error(code: &str, status: u16) -> AnalysisError {
    AnalysisError { code: code.to_string(), status }
}
fn invalid() -> AnalysisError {
    analysis_error("ANALYSIS_INVALID_SOURCE", 422)
}

fn re(cell: &'static OnceLock<Regex>, pat: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pat).unwrap())
}

/// `shift(d, n)` — Date.parse(d) + n일 의 UTC 날짜.
pub fn shift(d: &str, n: f64) -> Option<String> {
    let ms = parse_date_ms(d)?;
    let t = ms as f64 + n * 86_400_000.0;
    Some(js::iso(js::from_ms(t.floor() as i64))[..10].to_string())
}

/// JS Date.parse 근사: ISO(시각대 있으면 그대로, 날짜만이면 UTC, 시각대 없는 날짜시각은 지역 시각).
pub fn parse_date_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    if let Ok(d) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(d.timestamp_millis());
    }
    if let Ok(d) = chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        if s.len() == 10 {
            return Some(d.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis());
        }
    }
    for f in ["%Y-%m-%dT%H:%M:%S%.f%:z", "%Y-%m-%dT%H:%M%:z", "%Y-%m-%d %H:%M:%S%.f%:z"] {
        if let Ok(d) = chrono::DateTime::parse_from_str(s, f) {
            return Some(d.timestamp_millis());
        }
    }
    let z = s.strip_suffix('Z').or_else(|| s.strip_suffix('z'));
    for f in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M"] {
        if let Some(z) = z {
            if let Ok(d) = chrono::NaiveDateTime::parse_from_str(z, f) {
                return Some(d.and_utc().timestamp_millis());
            }
        }
        if let Ok(d) = chrono::NaiveDateTime::parse_from_str(s, f) {
            // 워커의 지역 시각대는 UTC 다.
            return Some(d.and_utc().timestamp_millis());
        }
    }
    None
}

/// contract.js date(value)
pub fn is_date(v: &Value) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    match v {
        Value::String(s) => re(&R, r"^\d{4}-\d{2}-\d{2}$").is_match(s) && chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok(),
        _ => false,
    }
}
/// contract.js member(value)
pub fn is_member(v: &Value) -> bool {
    static A: OnceLock<Regex> = OnceLock::new();
    static B: OnceLock<Regex> = OnceLock::new();
    match v {
        Value::String(s) => re(&A, r"^[A-Za-z0-9_-]{1,32}$").is_match(s) && !re(&B, r"^(?:01[016789]|0[2-6][0-9])[-_]?\d{3,4}[-_]?\d{4}$").is_match(s),
        _ => false,
    }
}
/// contract.js email(value)
pub fn is_email(v: &Value) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    match v {
        Value::String(s) => {
            js::js_len(s) <= 254 && re(&R, r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$").is_match(s)
        }
        _ => false,
    }
}

fn empty_days() -> Map<String, Value> {
    let mut m = Map::new();
    for k in ["expected", "present", "absent", "partial", "excused", "unknown", "consecutive"] {
        m.insert(k.into(), json!(0));
    }
    m
}

/// analysis-days.js combineDays. sessions: (date, status, cancelled)
pub fn combine_days(sessions: &[(Value, Value, bool)]) -> Value {
    // 날짜별(삽입 순서) 상태 목록
    let mut order: Vec<String> = vec![];
    let mut dates: HashMap<String, Vec<Value>> = HashMap::new();
    for (d, st, cancelled) in sessions {
        if *cancelled {
            continue;
        }
        let k = js::to_js_string(d);
        if !dates.contains_key(&k) {
            order.push(k.clone());
        }
        dates.entry(k).or_default().push(st.clone());
    }
    order.sort_by(|a, b| locale_cmp(a, b));
    let (mut expected, mut present, mut absent, mut partial, mut excused, mut unknown) = (0i64, 0i64, 0i64, 0i64, 0i64, 0i64);
    let mut streak = 0i64;
    for d in &order {
        let statuses = &dates[d];
        expected += 1;
        let required: Vec<&Value> = statuses.iter().filter(|s| s.as_str() != Some("공결")).collect();
        let has_present = required.iter().any(|s| s.as_str() == Some("출석"));
        let has_absent = required.iter().any(|s| s.as_str() == Some("결석"));
        let unk = required.iter().any(|s| s.as_str() != Some("출석") && s.as_str() != Some("결석"));
        if required.is_empty() {
            excused += 1;
        }
        if has_present {
            present += 1;
        }
        if unk {
            unknown += 1;
        }
        if has_absent && (has_present || unk) {
            partial += 1;
        }
        let full = !required.is_empty() && required.iter().all(|s| s.as_str() == Some("결석"));
        if full {
            absent += 1;
        }
        streak = if full { streak + 1 } else { 0 };
    }
    json!({ "expected": expected, "present": present, "absent": absent, "partial": partial, "excused": excused, "unknown": unknown, "consecutive": streak })
}

/// `new Intl.Collator("ko").compare` — 격리 안에서 한 번 만들어 재사용한다.
/// ECMA-402: `a.localeCompare(b, "ko")` 는 `new Intl.Collator("ko").compare(a, b)` 와 같은 결과다.
#[cfg(target_arch = "wasm32")]
pub fn ko_compare_fn() -> worker::js_sys::Function {
    use worker::js_sys;
    thread_local! {
        static F: js_sys::Function = {
            let c = js_sys::Intl::Collator::new(&js_sys::Array::of1(&"ko".into()), &js_sys::Object::new());
            c.compare()
        };
    }
    F.with(|f| f.clone())
}

/// String.prototype.localeCompare — ko 정렬. 워커(wasm)에서는 런타임의 Intl(JS 판과 같은 ICU)을 그대로 부른다.
pub fn locale_cmp(a: &str, b: &str) -> Ordering {
    if a == b {
        return Ordering::Equal;
    }
    #[cfg(target_arch = "wasm32")]
    {
        let r = ko_compare_fn()
            .call2(&worker::wasm_bindgen::JsValue::UNDEFINED, &a.into(), &b.into())
            .ok()
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        r.partial_cmp(&0.0).unwrap_or(Ordering::Equal)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        static COLLATOR: std::sync::LazyLock<icu_collator::CollatorBorrowed<'static>> = std::sync::LazyLock::new(|| {
            let loc: icu_locale_core::Locale = "ko".parse().expect("ko");
            icu_collator::CollatorBorrowed::try_new((&loc).into(), icu_collator::options::CollatorOptions::default()).expect("ko 정렬 자료")
        });
        COLLATOR.compare(a, b)
    }
}

/// ★ 2026-11-11 같은 주 보강 — JS analysis-projection.js mergeRounds 와 같은 규칙.
/// 한 회차(회원·수업·회차 번호)에 기록이 둘 이상이면 대표 하나만 센다: 출석 > 공결 > 결석 > 미기록, 같으면 늦은 날짜.
/// 날짜 없음·형식 오류·모르는 상태·정수 아닌 회차 행은 합치지 않고 그대로 둔다(뒤 검사가 예전처럼 거절·계수).
fn round_rank(v: &Value) -> Option<i32> {
    match v {
        Value::Null => Some(0),
        Value::String(s) => match s.as_str() { "출석" => Some(3), "공결" => Some(2), "결석" => Some(1), _ => None },
        _ => None,
    }
}
pub fn merge_rounds(rows: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = vec![];
    let mut at: HashMap<String, usize> = HashMap::new();
    for r in rows {
        let sd = g(r, "session_date");
        let rn_ok = matches!(g(r, "round_no"), Value::Number(n) if n.as_f64().map(|f| f.fract() == 0.0 && f >= 1.0).unwrap_or(false));
        let rank = round_rank(g(r, "status"));
        if !js::truthy(sd) || !is_date(sd) || rank.is_none() || !rn_ok {
            out.push(r.clone());
            continue;
        }
        let k = js::stringify(&json!([g(r, "member_no"), g(r, "class_id"), g(r, "round_no")]));
        match at.get(&k) {
            None => {
                at.insert(k, out.len());
                out.push(r.clone());
            }
            Some(&i) => {
                let a = rank.unwrap_or(0);
                let b = round_rank(g(&out[i], "status")).unwrap_or(0);
                if a > b || (a == b && jcmp(sd, g(&out[i], "session_date")) == Ordering::Greater) {
                    out[i] = r.clone();
                }
            }
        }
    }
    out
}

fn jcmp(a: &Value, b: &Value) -> Ordering {
    // JS a<b?-1:a>b?1:0 (문자열끼리 또는 숫자끼리만 의미가 있다)
    match (a, b) {
        (Value::String(x), Value::String(y)) => x.encode_utf16().cmp(y.encode_utf16()),
        (Value::Number(x), Value::Number(y)) => x.as_f64().partial_cmp(&y.as_f64()).unwrap_or(Ordering::Equal),
        _ => Ordering::Equal,
    }
}
fn s_le(a: &Value, b: &Value) -> bool {
    matches!((a, b), (Value::String(x), Value::String(y)) if x.encode_utf16().le(y.encode_utf16()))
}
fn s_lt(a: &Value, b: &Value) -> bool {
    matches!((a, b), (Value::String(x), Value::String(y)) if x.encode_utf16().lt(y.encode_utf16()))
}
fn key3(a: &Value, b: &Value, c: &Value) -> String {
    js::stringify(&json!([a, b, c]))
}
fn g<'a>(v: &'a Value, k: &str) -> &'a Value {
    js::get(v, k)
}

struct Cls {
    last: i64,
    streak: i64,
    absent: i64,
}
struct Group {
    member_no: Value,
    metrics: Map<String, Value>,
    classes: Vec<(String, Cls)>,
}
fn cls_mut<'a>(v: &'a mut Vec<(String, Cls)>, k: &str) -> &'a mut Cls {
    if let Some(i) = v.iter().position(|(x, _)| x == k) {
        &mut v[i].1
    } else {
        v.push((k.to_string(), Cls { last: 0, streak: 0, absent: 0 }));
        &mut v.last_mut().unwrap().1
    }
}
fn inc(m: &mut Map<String, Value>, k: &str) {
    let n = m.get(k).and_then(|v| v.as_i64()).unwrap_or(0);
    m.insert(k.into(), json!(n + 1));
}
fn new_metrics(with_days: bool) -> Map<String, Value> {
    let mut m = Map::new();
    for k in ["present", "absent", "excused", "unknown", "previousPresent", "previousAbsent", "consecutive", "absentClasses"] {
        m.insert(k.into(), json!(0));
    }
    m.insert("lastAbsence".into(), Value::Null);
    m.insert("lastContact".into(), Value::Null);
    m.insert("lastContactBy".into(), Value::Null);
    if with_days {
        m.insert("days".into(), json!({ "confirmed": false, "all": empty_days(), "recent": empty_days(), "previous": empty_days() }));
    }
    m
}

/// 순수 집계 buildInput. p = {institutionName, asOf, periodDays, rows, history, scheduled, windows}. 반환 {input, undated}.
pub fn build_input(p: &Value) -> Result<Value> {
    let institution_name = g(p, "institutionName").clone();
    let as_of_v = g(p, "asOf").clone();
    let as_of = js::to_js_string(&as_of_v);
    let period_days_v = g(p, "periodDays").clone();
    let period_days = js::to_number(&period_days_v);
    let arr = |k: &str| g(p, k).as_array().cloned().unwrap_or_default();
    let (rows, history, scheduled, windows) = (arr("rows"), arr("history"), arr("scheduled"), arr("windows"));
    let start = Value::String(shift(&as_of, 1.0 - period_days).ok_or_else(invalid)?);
    let recent = Value::String(shift(&as_of, 1.0 - period_days / 2.0).ok_or_else(invalid)?);
    if rows.len() > MAX_ROWS || history.len() > MAX_ROWS || scheduled.len() > MAX_ROWS || windows.len() > MAX_MEMBERS {
        return Err(analysis_error("ANALYSIS_TOO_LARGE", 422));
    }
    let mut groups: Vec<Group> = vec![];
    let mut gidx: HashMap<String, usize> = HashMap::new();
    let mut undated = 0i64;
    let mkey = |v: &Value| js::stringify(v);
    let merged = merge_rounds(&rows);
    for r in &merged {
        let sd = g(r, "session_date");
        if !js::truthy(sd) {
            undated += 1;
            continue;
        }
        if !is_date(sd) {
            return Err(invalid());
        }
        let mk = mkey(g(r, "member_no"));
        let gi = match gidx.get(&mk) {
            Some(i) => *i,
            None => {
                groups.push(Group { member_no: g(r, "member_no").clone(), metrics: new_metrics(true), classes: vec![] });
                gidx.insert(mk, groups.len() - 1);
                groups.len() - 1
            }
        };
        let grp = &mut groups[gi];
        let st = g(r, "status");
        let sts = st.as_str();
        if !st.is_null() && !matches!(sts, Some("출석") | Some("결석") | Some("공결")) {
            return Err(invalid());
        }
        if s_lt(sd, &recent) {
            if sts == Some("출석") {
                inc(&mut grp.metrics, "previousPresent");
            }
            if sts == Some("결석") {
                inc(&mut grp.metrics, "previousAbsent");
            }
            continue;
        }
        let key = match sts {
            Some("출석") => "present",
            Some("결석") => "absent",
            Some("공결") => "excused",
            _ => "unknown",
        };
        inc(&mut grp.metrics, key);
        let round = g(r, "round_no");
        let rn = match round {
            Value::Number(n) if n.as_f64().map(|f| f.fract() == 0.0).unwrap_or(false) => n.as_f64().unwrap() as i64,
            _ => return Err(invalid()),
        };
        if rn < 1 {
            return Err(invalid());
        }
        let ck = js::to_js_string(g(r, "class_id"));
        let c = cls_mut(&mut grp.classes, &ck);
        c.streak = if sts == Some("결석") { if c.last == rn - 1 { c.streak + 1 } else { 1 } } else { 0 };
        c.last = rn;
        if sts == Some("결석") {
            c.absent += 1;
            let la = grp.metrics.get("lastAbsence").cloned().unwrap_or(Value::Null);
            if !js::truthy(&la) || jcmp(sd, &la) == Ordering::Greater {
                grp.metrics.insert("lastAbsence".into(), sd.clone());
            }
        }
    }
    let mut actual: HashMap<String, Value> = HashMap::new();
    for r in &rows {
        if js::truthy(g(r, "session_date")) {
            let k = key3(g(r, "member_no"), g(r, "class_id"), g(r, "session_date"));
            if actual.contains_key(&k) {
                return Err(invalid());
            }
            actual.insert(k, g(r, "status").clone());
        }
    }
    // planned: member → [(date, cancelled, status, key)]
    let mut planned: HashMap<String, Vec<(Value, bool, Value, String)>> = HashMap::new();
    for s in &scheduled {
        if !is_date(g(s, "session_date")) {
            return Err(invalid());
        }
        let mk = mkey(g(s, "member_no"));
        if !gidx.contains_key(&mk) {
            groups.push(Group { member_no: g(s, "member_no").clone(), metrics: new_metrics(false), classes: vec![] });
            gidx.insert(mk.clone(), groups.len() - 1);
        }
        let k = key3(g(s, "member_no"), g(s, "class_id"), g(s, "session_date"));
        let status = actual.get(&k).cloned().unwrap_or(Value::Null);
        planned.entry(mk).or_default().push((g(s, "session_date").clone(), js::truthy(g(s, "cancelled")), status, k));
    }
    for grp in groups.iter_mut() {
        let mk = mkey(&grp.member_no);
        let w = windows.iter().find(|w| g(w, "member_no") == &grp.member_no);
        let plans = planned.get(&mk).cloned().unwrap_or_default();
        let plan_keys: HashSet<&String> = plans.iter().filter(|p| !p.1).map(|p| &p.3).collect();
        let member_rows: Vec<&Value> = rows.iter().filter(|r| g(r, "member_no") == &grp.member_no && js::truthy(g(r, "session_date"))).collect();
        let conflict = member_rows.iter().any(|r| !g(r, "status").is_null() && !plan_keys.contains(&key3(g(r, "member_no"), g(r, "class_id"), g(r, "session_date"))));
        let confirmed = match w {
            Some(w) => s_le(g(w, "start_date"), &start) && s_le(&Value::String(as_of.clone()), g(w, "end_date")) && !conflict,
            None => false,
        };
        let data: Vec<(Value, Value, bool)> = if w.is_some() {
            plans.iter().map(|p| (p.0.clone(), p.2.clone(), p.1)).collect()
        } else {
            member_rows.iter().map(|r| (g(r, "session_date").clone(), g(r, "status").clone(), false)).collect()
        };
        let recent_d: Vec<_> = data.iter().filter(|s| !s_lt(&s.0, &recent) && s.0.is_string()).cloned().collect();
        let prev_d: Vec<_> = data.iter().filter(|s| s_lt(&s.0, &recent)).cloned().collect();
        grp.metrics.insert(
            "days".into(),
            json!({ "confirmed": confirmed, "all": combine_days(&data), "recent": combine_days(&recent_d), "previous": combine_days(&prev_d) }),
        );
        if confirmed {
            let mut classes: Vec<(String, Cls)> = vec![];
            for s in scheduled.iter().filter(|s| g(s, "member_no") == &grp.member_no && !s_lt(g(s, "session_date"), &recent) && g(s, "session_date").is_string() && !js::truthy(g(s, "cancelled"))) {
                let k = key3(g(s, "member_no"), g(s, "class_id"), g(s, "session_date"));
                let absent = actual.get(&k).and_then(|v| v.as_str()) == Some("결석");
                let c = cls_mut(&mut classes, &js::to_js_string(g(s, "class_id")));
                c.streak = if absent { c.streak + 1 } else { 0 };
                if absent {
                    c.absent += 1;
                }
            }
            grp.classes = classes;
        }
    }
    const CONTACTS: [&str; 4] = ["문자회신", "유선연락", "대면", "이상없음"];
    for r in &history {
        let mk = mkey(g(r, "member_no"));
        let Some(&gi) = gidx.get(&mk) else { continue };
        if !CONTACTS.contains(&g(r, "action").as_str().unwrap_or("\u{0}")) {
            continue;
        }
        let parsed = match g(r, "recorded_at") {
            Value::String(s) => parse_date_ms(s),
            _ => None,
        }
        .ok_or_else(invalid)?;
        let day = js::kst_today_ms(parsed);
        let grp = &mut groups[gi];
        let lc = grp.metrics.get("lastContact").cloned().unwrap_or(Value::Null);
        if day.as_str() <= as_of.as_str() && (!js::truthy(&lc) || lc.as_str().map(|x| day.as_str() >= x).unwrap_or(false)) {
            grp.metrics.insert("lastContact".into(), json!(day));
            let by = g(r, "recorded_by");
            grp.metrics.insert("lastContactBy".into(), if is_email(by) { by.clone() } else { Value::Null });
        }
    }
    if groups.len() > MAX_MEMBERS {
        return Err(analysis_error("ANALYSIS_TOO_LARGE", 422));
    }
    let mut items: Vec<Value> = groups
        .into_iter()
        .map(|mut grp| {
            let consecutive = grp.classes.iter().map(|c| c.1.streak).max().unwrap_or(0).max(0);
            let absent_classes = grp.classes.iter().filter(|c| c.1.absent >= 2).count();
            grp.metrics.insert("consecutive".into(), json!(consecutive));
            grp.metrics.insert("absentClasses".into(), json!(absent_classes));
            json!({ "memberNo": grp.member_no, "metrics": Value::Object(grp.metrics) })
        })
        .collect();
    items.sort_by(|a, b| locale_cmp(&js::to_js_string(&a["memberNo"]), &js::to_js_string(&b["memberNo"])));
    let input = json!({ "institutionName": institution_name, "asOf": as_of_v, "periodDays": period_days_v, "items": items });
    if validate_input(&input).is_err() {
        return Err(invalid());
    }
    Ok(json!({ "input": input, "undated": undated }))
}

fn exact(v: &Value, keys: &[&str]) -> std::result::Result<(), ()> {
    match v {
        Value::Object(m) if m.len() == keys.len() && keys.iter().all(|k| m.contains_key(*k)) => Ok(()),
        _ => Err(()),
    }
}
fn count(v: &Value) -> bool {
    matches!(v, Value::Number(n) if n.as_f64().map(|f| f.fract() == 0.0 && f >= 0.0 && f <= MAX_ROWS as f64).unwrap_or(false))
}
fn n(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.0)
}
/// contract.js validateInput — 실패하면 Err.
pub fn validate_input(input: &Value) -> std::result::Result<(), ()> {
    exact(input, &["institutionName", "asOf", "periodDays", "items"])?;
    static CTRL: OnceLock<Regex> = OnceLock::new();
    let name_ok = match &input["institutionName"] {
        Value::String(s) => !s.trim().is_empty() && js::js_len(s) <= 100 && !re(&CTRL, r"[\r\n\x00-\x1f<>]").is_match(s),
        _ => false,
    };
    let pd_ok = matches!(input["periodDays"].as_f64(), Some(x) if x == 56.0 || x == 112.0 || x == 168.0);
    let items = input["items"].as_array();
    if !name_ok || !is_date(&input["asOf"]) || !pd_ok || items.map(|a| a.len() > MAX_MEMBERS).unwrap_or(true) {
        return Err(());
    }
    let as_of = input["asOf"].as_str().unwrap();
    let mut seen = HashSet::new();
    for item in items.unwrap() {
        exact(item, &["memberNo", "metrics"])?;
        if !is_member(&item["memberNo"]) || !seen.insert(item["memberNo"].as_str().unwrap().to_string()) {
            return Err(());
        }
        let m = &item["metrics"];
        exact(m, &["present", "absent", "excused", "unknown", "previousPresent", "previousAbsent", "consecutive", "absentClasses", "lastAbsence", "lastContact", "lastContactBy", "days"])?;
        exact(&m["days"], &["confirmed", "all", "recent", "previous"])?;
        if !m["days"]["confirmed"].is_boolean() {
            return Err(());
        }
        for w in ["all", "recent", "previous"] {
            let d = &m["days"][w];
            exact(d, &["expected", "present", "absent", "partial", "excused", "unknown", "consecutive"])?;
            let o = d.as_object().unwrap();
            if !o.values().all(count) || o.values().any(|x| n(x) > n(&d["expected"])) || n(&d["present"]) + n(&d["absent"]) + n(&d["excused"]) > n(&d["expected"]) || n(&d["consecutive"]) > n(&d["absent"]) {
                return Err(());
            }
        }
        let ok_counts = ["present", "absent", "excused", "unknown", "previousPresent", "previousAbsent", "consecutive", "absentClasses"].iter().all(|k| count(&m[*k]));
        let dates_ok = [&m["lastAbsence"], &m["lastContact"]].iter().all(|d| d.is_null() || (is_date(d) && d.as_str().unwrap() <= as_of));
        let by_ok = m["lastContactBy"].is_null() || (is_email(&m["lastContactBy"]) && js::truthy(&m["lastContact"]));
        if !ok_counts || n(&m["consecutive"]) > n(&m["absent"]) || n(&m["absentClasses"]) * 2.0 > n(&m["absent"]) || !dates_ok || !by_ok || ((n(&m["absent"]) == 0.0) != m["lastAbsence"].is_null()) {
            return Err(());
        }
    }
    Ok(())
}

/// forbiddenKeyIn(value) — 금지 키가 있으면 경로, 없으면 None.
pub fn forbidden_key_in(value: &Value) -> Option<String> {
    fn walk(v: &Value, path: &str) -> Option<String> {
        match v {
            Value::Array(a) => {
                for (i, x) in a.iter().enumerate() {
                    if let Some(f) = walk(x, &format!("{}[{}]", path, i)) {
                        return Some(f);
                    }
                }
                None
            }
            Value::Object(m) => {
                for (k, x) in m {
                    let low = k.to_lowercase();
                    if low != "institutionname" && FORBIDDEN_INPUT_KEYS.iter().any(|f| low.contains(f)) {
                        return Some(format!("{}.{}", path, k));
                    }
                    if let Some(f) = walk(x, &format!("{}.{}", path, k)) {
                        return Some(f);
                    }
                }
                None
            }
            _ => None,
        }
    }
    walk(value, "")
}


/* ── analysis-projection.js 의 나머지(서버 모드) ─────────────────────────── */

pub const ATTENDANCE_SQL: &str = "SELECT e.member_no, e.class_id, a.round_no, a.session_date, a.status
    FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id
    WHERE ((a.session_date >= ?1 AND a.session_date <= ?2) OR a.session_date IS NULL)
      AND EXISTS (SELECT 1 FROM enrollments active WHERE active.member_no=e.member_no AND active.status='active')
    ORDER BY e.member_no,e.class_id,a.round_no LIMIT ?3";
pub const HISTORY_SQL: &str = "SELECT member_no, action, recorded_at, recorded_by FROM absence_interventions
    WHERE deleted_at IS NULL AND substr(recorded_at,1,10) >= ?1
      AND date(recorded_at,'+9 hours') <= ?2
    UNION ALL SELECT member_no,action,recorded_at,recorded_by FROM analysis_actions
    WHERE substr(recorded_at,1,10)>=?1 AND date(recorded_at,'+9 hours')<=?2
    ORDER BY member_no,recorded_at LIMIT ?3";
pub const SCHEDULED_SQL: &str = "SELECT s.member_no,s.class_id,s.session_date,s.cancelled FROM connection_expected_sessions s
    WHERE s.session_date>=?1 AND s.session_date<=?2
      AND EXISTS(SELECT 1 FROM enrollments e WHERE e.member_no=s.member_no AND e.status='active')
    ORDER BY s.member_no,s.session_date,s.class_id LIMIT ?3";
pub const WINDOWS_SQL: &str = "SELECT member_no,start_date,end_date FROM connection_schedule_windows LIMIT ?1";

/// sourceHashOf 의 해시 입력 — JSON.stringify({version, input, undated}).
pub fn source_hash_src(input: &Value, undated: &Value) -> String {
    js::stringify(&json!({ "version": VERSION, "input": input, "undated": undated }))
}

/// sourceHashOf(input, undated) — sha256(JSON.stringify({version, input, undated})) hex.
/// (네이티브 시험 전용 — 워커는 crypto.subtle: domain/analysis_routes.rs)
#[cfg(not(target_arch = "wasm32"))]
pub fn source_hash_of(input: &Value, undated: &Value) -> String {
    js::sha256_hex(source_hash_src(input, undated).as_bytes())
}

/// attendanceHashOf(input) — 각 item 의 metrics 에서 lastContact·lastContactBy 를 뺀 input 의 해시(undated=0).
#[cfg(not(target_arch = "wasm32"))]
pub fn attendance_hash_of(input: &Value) -> String {
    js::sha256_hex(attendance_hash_src(input).as_bytes())
}

/// attendanceHashOf 의 해시 입력.
pub fn attendance_hash_src(input: &Value) -> String {
    let mut inp = input.clone();
    if let Some(items) = input.get("items").and_then(|v| v.as_array()) {
        let new_items: Vec<Value> = items
            .iter()
            .map(|i| {
                let mut m = i.get("metrics").and_then(|v| v.as_object()).cloned().unwrap_or_default();
                m.shift_remove("lastContact");
                m.shift_remove("lastContactBy");
                json!({ "memberNo": i.get("memberNo").cloned().unwrap_or(Value::Null), "metrics": m })
            })
            .collect();
        inp["items"] = Value::Array(new_items);
    }
    source_hash_src(&inp, &json!(0))
}
