//! JS(Node) 의미를 그대로 옮기기 위한 작은 도구들 — 시각, 문자열 변환, 참거짓, 숫자, 정렬(localeCompare).
use chrono::{DateTime, Datelike, FixedOffset, Local, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Timelike, Utc};
use serde_json::{Map, Value};
use std::cell::Cell;
use std::cmp::Ordering;

pub type Obj = Map<String, Value>;

thread_local! {
    static NOW_OVERRIDE: Cell<Option<i64>> = const { Cell::new(None) };
}

/// 시험용 — 이 스레드의 '지금'(ms) 을 고정한다. None 이면 실제 시계.
pub fn set_now(ms: Option<i64>) {
    NOW_OVERRIDE.with(|c| c.set(ms));
}

/// Date.now()
pub fn now_ms() -> i64 {
    if let Some(v) = NOW_OVERRIDE.with(|c| c.get()) {
        return v;
    }
    if let Ok(s) = std::env::var("TC_FAKE_NOW") {
        // 시험 하네스용: 실행 시각을 고정(ISO). 시계는 흐르게 한다(시작 시각 기준 오프셋).
        if let Some(base) = parse_date(&s) {
            static START: std::sync::OnceLock<(i64, i64)> = std::sync::OnceLock::new();
            let (b, real0) = *START.get_or_init(|| (base, Utc::now().timestamp_millis()));
            return b + (Utc::now().timestamp_millis() - real0);
        }
    }
    Utc::now().timestamp_millis()
}

/// new Date(ms).toISOString()
pub fn iso(ms: i64) -> String {
    let d = Utc.timestamp_millis_opt(ms).single().unwrap_or_else(|| Utc.timestamp_millis_opt(0).unwrap());
    let y = d.year();
    let ys = if (0..=9999).contains(&y) { format!("{:04}", y) } else if y < 0 { format!("-{:06}", -y) } else { format!("+{:06}", y) };
    format!("{}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", ys, d.month(), d.day(), d.hour(), d.minute(), d.second(), d.timestamp_subsec_millis())
}

pub fn now_iso() -> String {
    iso(now_ms())
}

/// new Date(Date.now() + 9h).toISOString().slice(0, 10) — KST 날짜
pub fn kst_date(ms: i64) -> String {
    iso(ms + 9 * 3_600_000)[..10].to_string()
}
pub fn kst_today() -> String {
    kst_date(now_ms())
}

/// new Date(Date.parse(d + "T00:00:00Z") + n일).toISOString().slice(0,10)
pub fn date_add(d: &str, n: i64) -> String {
    match parse_date(&format!("{}T00:00:00Z", d)) {
        Some(ms) => iso(ms + n * 86_400_000)[..10].to_string(),
        None => "Invalid Date".into(), // JS 는 RangeError — 날짜 칸이 깨진 경우만
    }
}

/// Asia/Seoul 의 지금 시(0~23)
pub fn kst_hour() -> i64 {
    let ms = now_ms() + 9 * 3_600_000;
    ((ms.rem_euclid(86_400_000)) / 3_600_000) as i64
}

/// new Date().toLocaleString("ko-KR") — 이 PC 의 지역 시간대. 예: "2026. 10. 30. 오후 2:04:05"
pub fn ko_locale_string() -> String {
    let d = Local.timestamp_millis_opt(now_ms()).single().unwrap_or_else(Local::now);
    let h = d.hour();
    let (ap, h12) = if h < 12 { ("오전", if h == 0 { 12 } else { h }) } else { ("오후", if h == 12 { 12 } else { h - 12 }) };
    format!("{}. {}. {}. {} {}:{:02}:{:02}", d.year(), d.month(), d.day(), ap, h12, d.minute(), d.second())
}

/// Date.parse 의 ISO 계열(서버·상태 파일이 쓰는 모양)만 지원. 못 읽으면 None(NaN).
pub fn parse_date(s: &str) -> Option<i64> {
    let s = s.trim();
    let b = s.as_bytes();
    let num = |a: usize, n: usize| -> Option<u32> {
        if b.len() < a + n { return None; }
        let t = &s[a..a + n];
        if !t.bytes().all(|c| c.is_ascii_digit()) { return None; }
        t.parse().ok()
    };
    // 날짜 부분
    let y = num(0, 4)? as i32;
    let mut i = 4;
    let (mut mo, mut d) = (1u32, 1u32);
    if b.len() > i && b[i] == b'-' {
        mo = num(i + 1, 2)?;
        i += 3;
        if b.len() > i && b[i] == b'-' {
            d = num(i + 1, 2)?;
            i += 3;
        }
    }
    let date = NaiveDate::from_ymd_opt(y, mo, d)?;
    if i == b.len() {
        return Some(Utc.from_utc_datetime(&date.and_hms_opt(0, 0, 0)?).timestamp_millis());
    }
    if b[i] != b'T' && b[i] != b't' && b[i] != b' ' { return None; }
    i += 1;
    let hh = num(i, 2)?;
    if b.get(i + 2) != Some(&b':') { return None; }
    let mm = num(i + 3, 2)?;
    i += 5;
    let mut ss = 0u32;
    let mut ms = 0u32;
    if b.get(i) == Some(&b':') {
        ss = num(i + 1, 2)?;
        i += 3;
        if b.get(i) == Some(&b'.') || b.get(i) == Some(&b',') {
            i += 1;
            let st = i;
            while i < b.len() && b[i].is_ascii_digit() { i += 1; }
            if i == st { return None; }
            let frac = &s[st..i];
            let f3: String = frac.chars().chain("000".chars()).take(3).collect();
            ms = f3.parse().ok()?;
        }
    }
    let (hh, extra_day) = if hh == 24 && mm == 0 && ss == 0 && ms == 0 { (0, 1) } else { (hh, 0) };
    let t = NaiveTime::from_hms_milli_opt(hh, mm, ss, ms)?;
    let ndt = NaiveDateTime::new(date, t) + chrono::Duration::days(extra_day);
    let rest = &s[i..];
    if rest.is_empty() {
        // 시간대 없는 날짜+시각은 지역 시간(JS 규칙)
        return match Local.from_local_datetime(&ndt) {
            LocalResult::Single(x) => Some(x.timestamp_millis()),
            LocalResult::Ambiguous(x, _) => Some(x.timestamp_millis()),
            LocalResult::None => None,
        };
    }
    if rest == "Z" || rest == "z" {
        return Some(Utc.from_utc_datetime(&ndt).timestamp_millis());
    }
    let rb = rest.as_bytes();
    let sign = match rb[0] { b'+' => 1, b'-' => -1, _ => return None };
    let r = &rest[1..];
    let (oh, om) = if r.len() == 5 && r.as_bytes()[2] == b':' {
        (r[..2].parse::<i32>().ok()?, r[3..].parse::<i32>().ok()?)
    } else if r.len() == 4 && r.bytes().all(|c| c.is_ascii_digit()) {
        (r[..2].parse::<i32>().ok()?, r[2..].parse::<i32>().ok()?)
    } else {
        return None;
    };
    let off = FixedOffset::east_opt(sign * (oh * 3600 + om * 60))?;
    let dt: DateTime<FixedOffset> = off.from_local_datetime(&ndt).single()?;
    Some(dt.timestamp_millis())
}

/// new Date(v).getTime() — 문자열이 아니면 숫자(ms) 로 본다. 못 읽으면 None(NaN).
pub fn date_of_value(v: &Value) -> Option<i64> {
    match v {
        Value::String(s) => parse_date(s),
        Value::Number(n) => n.as_f64().map(|f| f as i64),
        Value::Null => Some(0),
        _ => None,
    }
}

/// JS Number → 문자열
pub fn num_str(f: f64) -> String {
    if f.is_nan() { return "NaN".into(); }
    if f.is_infinite() { return if f > 0.0 { "Infinity".into() } else { "-Infinity".into() }; }
    if f == f.trunc() && f.abs() < 1e21 { return format!("{:.0}", f); }
    format!("{}", f)
}

fn number_str(n: &serde_json::Number) -> String {
    if let Some(i) = n.as_i64() { return i.to_string(); }
    if let Some(u) = n.as_u64() { return u.to_string(); }
    num_str(n.as_f64().unwrap_or(f64::NAN))
}

/// String(v)
pub fn to_str(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number_str(n),
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { to_str(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `${o.k}` — 없으면 "undefined"
pub fn tpl(o: &Value, k: &str) -> String {
    match o.get(k) {
        None => "undefined".into(),
        Some(v) => to_str(v),
    }
}

/// String(o.k ?? "") / String(o.k || "") 의 흔한 꼴
pub fn s_or(o: &Value, k: &str) -> String {
    match o.get(k) {
        None | Some(Value::Null) => String::new(),
        Some(v) => to_str(v),
    }
}
/// o.k || "" 처럼 거짓이면 빈 문자열
pub fn s_truthy(o: &Value, k: &str) -> String {
    match o.get(k) {
        Some(v) if truthy(v) => to_str(v),
        _ => String::new(),
    }
}

pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
pub fn truthy_k(o: &Value, k: &str) -> bool {
    o.get(k).map(truthy).unwrap_or(false)
}

/// Number(v)
pub fn to_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => if *b { 1.0 } else { 0.0 },
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() { return 0.0; }
            if let Some(h) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
                return i64::from_str_radix(h, 16).map(|x| x as f64).unwrap_or(f64::NAN);
            }
            match t { "Infinity" | "+Infinity" => f64::INFINITY, "-Infinity" => f64::NEG_INFINITY, _ => {
                if t.bytes().all(|c| c.is_ascii_digit() || matches!(c, b'.' | b'e' | b'E' | b'+' | b'-')) { t.parse().unwrap_or(f64::NAN) } else { f64::NAN }
            } }
        }
        Value::Array(a) if a.is_empty() => 0.0,
        Value::Array(a) if a.len() == 1 => to_number(&Value::String(to_str(&a[0]))),
        _ => f64::NAN,
    }
}
/// Number(o.k ?? def)
pub fn num_or(o: &Value, k: &str, def: f64) -> f64 {
    match o.get(k) {
        None | Some(Value::Null) => def,
        Some(v) => to_number(v),
    }
}
pub fn is_integer(v: &Value) -> bool {
    match v {
        Value::Number(n) => n.as_f64().map(|f| f.is_finite() && f == f.trunc()).unwrap_or(false),
        _ => false,
    }
}

/// a?.b?.c 경로 조회
pub fn path<'a>(v: &'a Value, p: &[&str]) -> Option<&'a Value> {
    let mut cur = v;
    for k in p {
        cur = cur.get(*k)?;
    }
    Some(cur)
}
pub fn path_truthy(v: &Value, p: &[&str]) -> bool {
    path(v, p).map(truthy).unwrap_or(false)
}

/// JS 문자열 비교(< >) — UTF-16 단위 순서
pub fn js_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

static COLLATOR: std::sync::LazyLock<icu_collator::CollatorBorrowed<'static>> = std::sync::LazyLock::new(|| {
    let loc: icu_locale_core::Locale = "ko".parse().expect("ko");
    icu_collator::CollatorBorrowed::try_new((&loc).into(), icu_collator::options::CollatorOptions::default()).expect("ko 정렬 자료")
});

/// String.prototype.localeCompare(…, "ko") — ICU 한국어 정렬(ICU4X, 컴파일 자료). 기관 PC 의 기본 로캘(ko)과 같게 둘 다 이것을 쓴다.
pub fn locale_cmp(a: &str, b: &str) -> Ordering {
    if a == b { return Ordering::Equal; }
    COLLATOR.compare(a, b)
}

pub fn obj() -> Value {
    Value::Object(Map::new())
}

/// 객체의 하위 객체를 (없으면 만들어) 가변으로 돌려준다 — `o.k ||= {}`
pub fn ensure_obj<'a>(o: &'a mut Value, k: &str) -> &'a mut Obj {
    if !o.is_object() { *o = obj(); }
    let m = o.as_object_mut().unwrap();
    let need = !matches!(m.get(k), Some(v) if truthy(v));
    if need { m.insert(k.to_string(), obj()); }
    let v = m.get_mut(k).unwrap();
    if !v.is_object() { *v = obj(); }
    v.as_object_mut().unwrap()
}

/// JSON.stringify(v, null, 2)
pub fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_else(|_| "null".into())
}

/// JSON.stringify(v)
pub fn compact(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "null".into())
}

/// toISOString 의 ":" "." 을 지운 꼴 — .손상-<시각> 이름용
pub fn stamp_for_name() -> String {
    now_iso().replace([':', '.'], "")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dates() {
        assert_eq!(parse_date("2026-10-30T01:02:03.456Z"), Some(1793322123456));
        assert_eq!(iso(1793322123456), "2026-10-30T01:02:03.456Z");
        assert_eq!(parse_date("2026-10-30"), parse_date("2026-10-30T00:00:00Z"));
        assert_eq!(parse_date("2026-10-30T09:00:00+09:00"), parse_date("2026-10-30T00:00:00Z"));
        assert_eq!(parse_date("nope"), None);
        assert_eq!(date_add("2026-03-01", -1), "2026-02-28");
        assert_eq!(kst_date(parse_date("2026-10-29T15:00:00Z").unwrap()), "2026-10-30");
    }
    #[test]
    fn strs() {
        assert_eq!(to_str(&serde_json::json!(3)), "3");
        assert_eq!(to_str(&serde_json::json!(1.5)), "1.5");
        assert_eq!(tpl(&serde_json::json!({}), "a"), "undefined");
        assert_eq!(locale_cmp("가", "나"), Ordering::Less);
        assert_eq!(locale_cmp("a", "B"), Ordering::Less);
    }
}
