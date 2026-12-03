//! backend-base/analysis-worker/src/contract.js 의 Rust 판(분석 워커가 쓰는 부분).
//!
//! 입력은 JS 의 `JSON.parse` 결과(JsValue)를 그대로 검사한다 — serde 로 옮기면
//! 정수 판정(1.0)·중복 키·이상한 숫자(1e400 → Infinity)·홀 대리쌍 같은 가장자리에서
//! JS 판과 갈라지므로, 값의 의미는 JS 엔진이 정하고 여기서는 규칙만 옮긴다.
use js_sys::{Array, Object, Reflect};
use wasm_bindgen::{JsCast, JsValue};

pub const VERSION: &str = "connection-review-v2";
pub const MODEL: &str = "@cf/qwen/qwen3-30b-a3b-fp8";
pub const MAX_MEMBERS: u32 = 500;
pub const MAX_ROWS: f64 = 20000.0;
pub const MAX_AI_ITEMS: usize = 20;
pub const MAX_BYTES: usize = 350_000;

/// INVALID_ANALYSIS_INPUT / INVALID_AI_OUTPUT — 호출자는 종류를 구분하지 않는다(JS 와 같다).
#[derive(Debug)]
pub struct Invalid;
pub type R<T> = Result<T, Invalid>;

pub fn get(v: &JsValue, k: &str) -> JsValue {
    if !(v.is_object() || v.is_function()) {
        return JsValue::UNDEFINED;
    }
    Reflect::get(v, &JsValue::from_str(k)).unwrap_or(JsValue::UNDEFINED)
}

fn is_plain(v: &JsValue) -> bool {
    v.is_object() && !Array::is_array(v)
}

/// contract.js exact(): 객체이고 키 집합이 정확히 keys.
pub fn exact(v: &JsValue, keys: &[&str]) -> R<()> {
    if !is_plain(v) {
        return Err(Invalid);
    }
    let o: &Object = v.unchecked_ref();
    if Object::keys(o).length() as usize != keys.len()
        || keys.iter().any(|k| !o.has_own_property(&JsValue::from_str(k)))
    {
        return Err(Invalid);
    }
    Ok(())
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// contract.js date(): YYYY-MM-DD 이고 실제 달력 날짜(0000~9999, 0년은 윤년 — JS Date 와 같다).
pub fn date_str(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    if ![0, 1, 2, 3, 5, 6, 8, 9].iter().all(|&i| b[i].is_ascii_digit()) {
        return false;
    }
    let n = |r: std::ops::Range<usize>| s[r].parse::<u32>().unwrap_or(0);
    let (y, m, d) = (n(0..4), n(5..7), n(8..10));
    if !(1..=12).contains(&m) || d == 0 {
        return false;
    }
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let dim = match m {
        2 => if leap { 29 } else { 28 },
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    d <= dim
}
pub fn date(v: &JsValue) -> bool {
    v.as_string().map_or(false, |s| date_str(&s))
}

/// `^(?:01[016789]|0[2-6][0-9])[-_]?\d{3,4}[-_]?\d{4}$`
fn phone_like(s: &[u8]) -> bool {
    if s.len() < 3 {
        return false;
    }
    let p = &s[..3];
    let prefix = p[0] == b'0'
        && ((p[1] == b'1' && b"016789".contains(&p[2])) || ((b'2'..=b'6').contains(&p[1]) && p[2].is_ascii_digit()));
    if !prefix {
        return false;
    }
    let r = &s[3..];
    let sep = |c: Option<&u8>| matches!(c, Some(b'-') | Some(b'_'));
    let digits = |x: &[u8]| x.iter().all(u8::is_ascii_digit);
    for s1 in [false, true] {
        if s1 && !sep(r.first()) {
            continue;
        }
        let i = s1 as usize;
        for n in [3usize, 4] {
            if r.len() < i + n || !digits(&r[i..i + n]) {
                continue;
            }
            let j = i + n;
            for s2 in [false, true] {
                if s2 && !sep(r.get(j)) {
                    continue;
                }
                let k = j + s2 as usize;
                if r.len() == k + 4 && digits(&r[k..]) {
                    return true;
                }
            }
        }
    }
    false
}

/// contract.js member(): `^[A-Za-z0-9_-]{1,32}$` 이고 전화번호 모양이 아니다.
pub fn member_str(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=32).contains(&b.len())
        && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
        && !phone_like(b)
}

/// contract.js email() — 정규식을 손으로 옮긴 것(지역부·@·도메인 = 이름 + "." + 영문 2~63자).
pub fn email_str(s: &str) -> bool {
    if utf16_len(s) > 254 {
        return false;
    }
    let local_ok = |c: u8| c.is_ascii_alphanumeric() || b".!#$%&'*+/=?^_`{|}~-".contains(&c);
    let Some(at) = s.find('@') else { return false };
    let (local, dom) = (&s.as_bytes()[..at], &s.as_bytes()[at + 1..]);
    if local.is_empty() || !local.iter().all(|&c| local_ok(c)) {
        return false;
    }
    let host_ok = |h: &[u8]| {
        !h.is_empty()
            && h[0].is_ascii_alphanumeric()
            && h[h.len() - 1].is_ascii_alphanumeric()
            && h.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'.' || *c == b'-')
    };
    (0..dom.len()).any(|i| {
        dom[i] == b'.' && {
            let t = &dom[i + 1..];
            (2..=63).contains(&t.len()) && t.iter().all(u8::is_ascii_alphabetic) && host_ok(&dom[..i])
        }
    })
}

fn count(v: &JsValue) -> Option<f64> {
    let x = v.as_f64()?;
    (x.is_finite() && x.fract() == 0.0 && (0.0..=MAX_ROWS).contains(&x)).then_some(x)
}

/// JS 공백(String.prototype.trim 이 지우는 것).
fn js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}'
        | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

const METRIC_KEYS: [&str; 12] = ["present", "absent", "excused", "unknown", "previousPresent", "previousAbsent",
    "consecutive", "absentClasses", "lastAbsence", "lastContact", "lastContactBy", "days"];
const WINDOW_KEYS: [&str; 7] = ["expected", "present", "absent", "partial", "excused", "unknown", "consecutive"];

/// contract.js validateInput()
pub fn validate_input(input: &JsValue) -> R<()> {
    exact(input, &["institutionName", "asOf", "periodDays", "items"])?;
    let name = get(input, "institutionName").as_string().ok_or(Invalid)?;
    let as_of_v = get(input, "asOf");
    let period = get(input, "periodDays").as_f64();
    let items = get(input, "items");
    if !name.chars().any(|c| !js_space(c))
        || utf16_len(&name) > 100
        || name.chars().any(|c| (c as u32) < 0x20 || c == '<' || c == '>')
        || !date(&as_of_v)
        || !matches!(period, Some(p) if p == 56.0 || p == 112.0 || p == 168.0)
        || !Array::is_array(&items)
        || items.unchecked_ref::<Array>().length() > MAX_MEMBERS
    {
        return Err(Invalid);
    }
    let as_of = as_of_v.as_string().unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    for item in items.unchecked_ref::<Array>().iter() {
        exact(&item, &["memberNo", "metrics"])?;
        let no = get(&item, "memberNo").as_string().ok_or(Invalid)?;
        if !member_str(&no) || !seen.insert(no) {
            return Err(Invalid);
        }
        let m = get(&item, "metrics");
        exact(&m, &METRIC_KEYS)?;
        let days = get(&m, "days");
        exact(&days, &["confirmed", "all", "recent", "previous"])?;
        if get(&days, "confirmed").as_bool().is_none() {
            return Err(Invalid);
        }
        for w in ["all", "recent", "previous"] {
            let d = get(&days, w);
            exact(&d, &WINDOW_KEYS)?;
            let mut vals = Vec::with_capacity(7);
            for k in Object::keys(d.unchecked_ref::<Object>()).iter() {
                vals.push(count(&Reflect::get(&d, &k).unwrap_or(JsValue::UNDEFINED)).ok_or(Invalid)?);
            }
            let f = |k: &str| get(&d, k).as_f64().unwrap_or(f64::NAN);
            let expected = f("expected");
            if vals.iter().any(|&n| n > expected)
                || f("present") + f("absent") + f("excused") > expected
                || f("consecutive") > f("absent")
            {
                return Err(Invalid);
            }
        }
        let mut c = std::collections::HashMap::new();
        for k in ["present", "absent", "excused", "unknown", "previousPresent", "previousAbsent", "consecutive", "absentClasses"] {
            c.insert(k, count(&get(&m, k)).ok_or(Invalid)?);
        }
        let last_absence = get(&m, "lastAbsence");
        let last_contact = get(&m, "lastContact");
        let by = get(&m, "lastContactBy");
        let date_ok = |d: &JsValue| d.is_null() || (date(d) && d.as_string().map_or(false, |s| s <= as_of));
        if c["consecutive"] > c["absent"]
            || c["absentClasses"] * 2.0 > c["absent"]
            || !date_ok(&last_absence)
            || !date_ok(&last_contact)
            || (!by.is_null() && (!by.as_string().map_or(false, |s| email_str(&s)) || !last_contact.is_truthy()))
            || (c["absent"] == 0.0) != last_absence.is_null()
        {
            return Err(Invalid);
        }
    }
    Ok(())
}

pub struct Candidate {
    pub member_no: String,
    pub metrics: JsValue,
    pub first: bool,
    pub codes: Vec<&'static str>,
}

fn num(v: &JsValue, k: &str) -> f64 {
    get(v, k).as_f64().unwrap_or(f64::NAN)
}

/// contract.js evaluate()
fn evaluate(item: &JsValue) -> Option<Candidate> {
    let m = get(item, "metrics");
    let days = get(&m, "days");
    let (d, p) = (get(&days, "recent"), get(&days, "previous"));
    let confirmed = get(&days, "confirmed").as_bool() == Some(true);
    let n = num(&d, "expected") - num(&d, "excused");
    let prev = num(&p, "expected") - num(&p, "excused");
    let rate = (confirmed && n != 0.0).then(|| num(&d, "absent") / n);
    let previous_rate = (confirmed && prev != 0.0).then(|| num(&p, "absent") / prev);
    let mut codes = Vec::new();
    if confirmed && num(&d, "unknown") == 0.0 && num(&p, "unknown") == 0.0 && n >= 4.0 && prev >= 4.0
        && rate.unwrap_or(f64::NAN) - previous_rate.unwrap_or(f64::NAN) >= 0.25
    {
        codes.push("change");
    }
    if confirmed && num(&d, "consecutive") >= 3.0 {
        codes.push("dates");
    }
    if num(&m, "consecutive") >= 3.0 {
        codes.push("consecutive");
    }
    if num(&m, "absentClasses") >= 2.0 {
        codes.push("multiple");
    }
    if codes.is_empty() {
        return None;
    }
    // `!m.lastContact || m.lastContact < m.lastAbsence` — lastAbsence 가 null 이면 비교는 false.
    let no_contact = match (get(&m, "lastContact").as_string(), get(&m, "lastAbsence").as_string()) {
        (None, _) => true,
        (Some(c), Some(a)) => c.encode_utf16().lt(a.encode_utf16()),
        (Some(c), None) => c.is_empty(),
    };
    if no_contact {
        codes.push("noContact");
    }
    Some(Candidate {
        member_no: get(item, "memberNo").as_string().unwrap_or_default(),
        metrics: m,
        first: codes.contains(&"noContact"),
        codes,
    })
}

/// ICU 기본 정렬(String.prototype.localeCompare, en-US) — 회원번호 문자 집합 [A-Za-z0-9_-] 한정.
/// 1차: _ < - < 0..9 < a/A < … < z/Z (대소문자 무시), 3차: 같은 글자면 소문자 먼저.
pub fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    let primary = |c: u8| -> u32 {
        match c {
            b'_' => 1,
            b'-' => 2,
            b'0'..=b'9' => 10 + (c - b'0') as u32,
            b'a'..=b'z' => 100 + (c - b'a') as u32,
            b'A'..=b'Z' => 100 + (c - b'A') as u32,
            _ => 1000 + c as u32,
        }
    };
    let tertiary = |c: u8| c.is_ascii_uppercase() as u8;
    let pa = a.bytes().map(primary);
    let pb = b.bytes().map(primary);
    pa.cmp(pb)
        .then_with(|| a.bytes().map(tertiary).cmp(b.bytes().map(tertiary)))
        .then_with(|| a.cmp(b))
}

/// contract.js recommendations() — validateInput 을 거친 입력이어야 한다.
pub fn recommendations(input: &JsValue) -> R<Vec<Candidate>> {
    validate_input(input)?;
    let items: Array = get(input, "items").unchecked_into();
    let mut out: Vec<Candidate> = items.iter().filter_map(|i| evaluate(&i)).collect();
    out.sort_by(|a, b| {
        (!a.first as u8).cmp(&(!b.first as u8))
            .then(b.codes.len().cmp(&a.codes.len()))
            .then_with(|| locale_compare(&a.member_no, &b.member_no))
    });
    Ok(out)
}

/// contract.js validateOrders() — 각 줄이 그 후보 코드의 순열이어야 한다.
pub fn validate_orders(value: &JsValue, candidates: &[Candidate]) -> R<Vec<Vec<String>>> {
    exact(value, &["orders"])?;
    let orders = get(value, "orders");
    if !Array::is_array(&orders) || orders.unchecked_ref::<Array>().length() as usize != candidates.len() {
        return Err(Invalid);
    }
    let orders: &Array = orders.unchecked_ref();
    let mut out = Vec::with_capacity(candidates.len());
    for (i, cand) in candidates.iter().enumerate() {
        let codes = orders.get(i as u32);
        if !Array::is_array(&codes) {
            return Err(Invalid);
        }
        let codes: Array = codes.unchecked_into();
        if codes.length() as usize != cand.codes.len() {
            return Err(Invalid);
        }
        let mut row: Vec<String> = Vec::with_capacity(cand.codes.len());
        for k in codes.iter() {
            let s = k.as_string().ok_or(Invalid)?;
            if !cand.codes.contains(&s.as_str()) || row.contains(&s) {
                return Err(Invalid);
            }
            row.push(s);
        }
        out.push(row);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dates() {
        for (s, ok) in [("0000-01-01", true), ("0000-02-29", true), ("2026-02-29", false), ("2024-02-29", true),
            ("2026-02-30", false), ("2026-00-10", false), ("2026-01-00", false), ("2026-13-01", false),
            ("9999-12-31", true), ("2026-04-31", false), ("2026-1-01", false), ("２026-01-01", false)] {
            assert_eq!(date_str(s), ok, "{s}");
        }
    }
    #[test]
    fn members() {
        for (s, ok) in [("M001", true), ("01012345678", false), ("010-1234-5678", false), ("010_123_5678", false),
            ("0212345678", false), ("021234567", true), ("02123456", true), ("07012345678", true), ("a", true), ("", false),
            ("가", false), ("0101234567", false), ("0101234-5678", false), ("010-12345678", false)] {
            assert_eq!(member_str(s), ok, "{s}");
        }
    }
    #[test]
    fn emails() {
        for (s, ok) in [("a@b.co", true), ("a@b.c", false), ("a@-b.co", false), ("a@b-.co", false), ("a@b..co", false),
            ("@b.co", false), ("a@b.co1", false), ("a@b.c.de", true), ("a@@b.co", false), ("a@b.co.", false)] {
            assert_eq!(email_str(s), ok, "{s}");
        }
    }
    #[test]
    fn collation() {
        let mut t = vec!["a-b", "ab", "a_b", "aB", "Ab", "a1", "A1", "a", "A", "a-", "a_", "-a", "_a", "1a", "b", "B",
            "aa", "aA", "Aa", "AA", "a--b", "a-a"];
        t.sort_by(|a, b| locale_compare(a, b));
        assert_eq!(t.join(" "), "_a -a 1a a A a_ a_b a- a--b a-a a-b a1 A1 aa aA Aa AA ab aB Ab b B");
    }
}
