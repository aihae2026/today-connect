//! auto-missed.js — 자동 결석 문자 "미발송" 꼬리표(auto_status.reason 끝).

use regex::Regex;
use serde_json::{json, Map, Value};
use std::sync::OnceLock;

pub const MISSED_MAX: i64 = 10000;

/// JS 정규식의 `\s`(u 플래그 없음)와 같은 문자 집합.
const JS_WS: &str = r"[\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]";

fn tag_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(&format!("{JS_WS}*⟦미발송 오늘 ([0-9]+)건·어제 ([0-9]+)건·확인불가 ([0-9]+)건 — 자동 재발송 안 함⟧")).unwrap())
}
fn pc_sentence_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(&format!("(?:{JS_WS}*·{JS_WS}*)?미발송 오늘 [0-9]+건·어제 [0-9]+건(?: · 발송확인불가 [0-9]+건)?\\(자동 재발송 안 함\\)")).unwrap()
    })
}
fn edge_dot_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(&format!("^{JS_WS}*·{JS_WS}*|{JS_WS}*·{JS_WS}*$")).unwrap())
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Missed {
    pub today: i64,
    pub yesterday: i64,
    pub unknown: i64,
}
impl Missed {
    pub fn to_json(&self) -> Value {
        json!({ "오늘": self.today, "어제": self.yesterday, "확인불가": self.unknown })
    }
}

fn ok_count(v: Option<&Value>) -> Option<i64> {
    let f = v?.as_f64()?; // typeof number
    if f.fract() == 0.0 && (0.0..=MISSED_MAX as f64).contains(&f) {
        Some(f as i64)
    } else {
        None
    }
}

/// parseMissedCounts(au)
pub fn parse_missed_counts(au: Option<&Value>) -> Option<Missed> {
    let o: &Map<String, Value> = au?.as_object()?;
    let (a, b, c) = (o.get("오늘미발송수"), o.get("어제미발송수"), o.get("오늘확인불가수"));
    if a.is_none() && b.is_none() && c.is_none() {
        return None;
    }
    Some(Missed { today: ok_count(a)?, yesterday: ok_count(b)?, unknown: ok_count(c)? })
}

/// missedTag(m)
pub fn missed_tag(m: Option<&Missed>) -> String {
    match m {
        Some(m) if m.today != 0 || m.yesterday != 0 || m.unknown != 0 => format!(
            "⟦미발송 오늘 {}건·어제 {}건·확인불가 {}건 — 자동 재발송 안 함⟧",
            m.today, m.yesterday, m.unknown
        ),
        _ => String::new(),
    }
}

/// JS `s.slice(0, n)` — UTF-16 단위. 서로게이트 쌍을 가르면 JS 는 외톨이 서로게이트를 남기고,
/// 그것이 D1(UTF-8)로 가면 U+FFFD 가 된다 — 같은 결과를 낸다.
pub fn js_slice_to(s: &str, n: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for c in s.chars() {
        let w = c.len_utf16();
        if used + w <= n {
            out.push(c);
            used += w;
        } else {
            if used < n {
                out.push('\u{fffd}');
            }
            break;
        }
    }
    out
}

/// composeReason(text, m, max=200)
pub fn compose_reason(text: &str, m: Option<&Missed>, max: usize) -> String {
    let t = tag_re().replace_all(text, "").into_owned();
    let Some(m) = m else { return js_slice_to(&t, max) };
    let t = pc_sentence_re().replace_all(&t, "").into_owned();
    let t = edge_dot_re().replace_all(&t, "").into_owned();
    let t = super::secretbox::js_trim(&t).to_string();
    let tag = missed_tag(Some(m));
    if tag.is_empty() {
        return js_slice_to(&t, max);
    }
    let room = max as i64 - tag.encode_utf16().count() as i64 - 1;
    if t.is_empty() {
        tag
    } else {
        format!("{} {}", js_slice_to(&t, room.max(0) as usize), tag)
    }
}

/// splitReason(reason) → (reason, missed). reason None = null.
pub fn split_reason(reason: Option<&str>) -> (Option<String>, Option<Missed>) {
    let Some(s) = reason else { return (None, None) };
    if s.is_empty() {
        return (Some(String::new()), None);
    }
    let Some(c) = tag_re().captures(s) else { return (Some(s.to_string()), None) };
    let n: Vec<f64> = (1..=3).map(|i| c[i].parse::<f64>().unwrap_or(f64::INFINITY)).collect();
    let okc = |x: f64| x.fract() == 0.0 && (0.0..=MISSED_MAX as f64).contains(&x);
    let missed = if n.iter().all(|x| okc(*x)) {
        Some(Missed { today: n[0] as i64, yesterday: n[1] as i64, unknown: n[2] as i64 })
    } else {
        None
    };
    let r = tag_re().replace_all(s, "").into_owned();
    (Some(super::secretbox::js_trim(&r).to_string()), missed)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrip() {
        let m = Missed { today: 3, yesterday: 1, unknown: 0 };
        let r = compose_reason("마지막 결과 · 미발송 오늘 3건·어제 1건(자동 재발송 안 함)", Some(&m), 200);
        assert_eq!(r, "마지막 결과 ⟦미발송 오늘 3건·어제 1건·확인불가 0건 — 자동 재발송 안 함⟧");
        let (rs, mm) = split_reason(Some(&r));
        assert_eq!(rs.as_deref(), Some("마지막 결과"));
        assert_eq!(mm, Some(m));
        assert_eq!(compose_reason("abc", Some(&Missed { today: 0, yesterday: 0, unknown: 0 }), 200), "abc");
        assert_eq!(compose_reason(&"가".repeat(300), None, 200).chars().count(), 200);
        let long = compose_reason(&"가".repeat(300), Some(&m), 200);
        assert_eq!(long.encode_utf16().count(), 200);
        assert_eq!(split_reason(None), (None, None));
        assert_eq!(js_slice_to("a😀", 2), "a\u{fffd}");
    }
    #[test]
    fn parse_counts() {
        use serde_json::json;
        assert_eq!(parse_missed_counts(Some(&json!({"오늘미발송수":1,"어제미발송수":0,"오늘확인불가수":2.0}))), Some(Missed { today: 1, yesterday: 0, unknown: 2 }));
        assert_eq!(parse_missed_counts(Some(&json!({"오늘미발송수":1}))), None);
        assert_eq!(parse_missed_counts(Some(&json!({"x":1}))), None);
        assert_eq!(parse_missed_counts(Some(&json!({"오늘미발송수":1,"어제미발송수":"0","오늘확인불가수":0}))), None);
        assert_eq!(parse_missed_counts(Some(&json!({"오늘미발송수":10001,"어제미발송수":0,"오늘확인불가수":0}))), None);
    }
}
