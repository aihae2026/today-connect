//! sms-auto-rules.js 의 순수 부분 + KST 날짜 도우미(attendance.js todayKst·isIsoDate).
//! 항목은 JS 처럼 JSON 객체(serde_json::Map)로 다룬다 — 응답의 키 순서·빠진 키(undefined)까지 같게.

use super::secretbox::js_trim;
use serde_json::{Map, Value};

pub mod r {
    pub const DUP: &str = "DUP_IN_REQUEST";
    pub const NOT_TODAY: &str = "NOT_TODAY";
    pub const BAD_PHONE: &str = "BAD_PHONE";
    pub const TOO_LONG: &str = "CONTENT_TOO_LONG";
    pub const TEMPLATE: &str = "TEMPLATE_MISMATCH";
    pub const NOT_ABSENT: &str = "NOT_ABSENT";
    pub const ENROLL_INACTIVE: &str = "ENROLLMENT_INACTIVE";
    pub const NOTICE: &str = "ABSENCE_NOTICE";
    pub const INTERVENED: &str = "INTERVENED";
    pub const ALREADY: &str = "ALREADY_AUTO_SENT";
    pub const BAD_TIME: &str = "BAD_RECORDED_AT";
    pub const TOO_EARLY: &str = "TOO_EARLY";
    pub const CAP: &str = "DAILY_CAP";
    pub const AUTO_SENT: &str = "AUTO_SENT";
}

pub const SMS_MAX_BYTES: usize = 90;
const NAME_SLOT_MAX: usize = 20;
const INST_SLOT_MAX: usize = 40;

/// byteLen — 코드포인트마다 127 초과면 2, 아니면 1.
pub fn byte_len(text: &str) -> usize {
    text.chars().map(|c| if c as u32 > 127 { 2 } else { 1 }).sum()
}

/// isMobile — `/^01[016789]\d{7,8}$/`
pub fn is_mobile(digits: &str) -> bool {
    let b = digits.as_bytes();
    (b.len() == 10 || b.len() == 11)
        && b[0] == b'0'
        && b[1] == b'1'
        && matches!(b[2], b'0' | b'1' | b'6' | b'7' | b'8' | b'9')
        && b[3..].iter().all(|c| c.is_ascii_digit())
}

/// todayKst(now_ms)
pub fn today_kst(now_ms: i64) -> String {
    super::js::kst_today_ms(now_ms)
}

/// isIsoDate(v) — YYYY-MM-DD 이고 실제 있는 날짜.
pub fn is_iso_date(v: &str) -> bool {
    let b = v.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    if !b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) {
        return false;
    }
    chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d").is_ok_and(|d| d.format("%Y-%m-%d").to_string() == v)
}

#[derive(Clone, Debug)]
enum Seg {
    Lit(Vec<char>),
    /// 0 = 이름(n), 1 = 기관(i)
    Slot(usize, usize),
    /// 같은 자리 두 번째부터 — 앞 값과 같아야 한다(\k<g>)
    Back(usize),
}

/// templateMatcher(tpl) — 틀이 비면 None. 반환값으로 matches(content, className) 를 부른다.
pub struct TemplateMatcher {
    tpl: String,
}

impl TemplateMatcher {
    pub fn new(tpl: Option<&str>) -> Option<Self> {
        let t = js_trim(tpl.unwrap_or(""));
        if t.is_empty() {
            None
        } else {
            Some(Self { tpl: t.to_string() })
        }
    }

    fn segs(&self, class_name: &str) -> Vec<Seg> {
        let t = &self.tpl;
        let mut segs = vec![];
        let mut lit = String::new();
        let mut seen = [false; 2];
        let mut i = 0;
        while i < t.len() {
            let rest = &t[i..];
            let hit = ["{기관}", "{이름}", "{수업}"].iter().find(|p| rest.starts_with(**p));
            if let Some(p) = hit {
                if !lit.is_empty() {
                    segs.push(Seg::Lit(lit.chars().collect()));
                    lit.clear();
                }
                match *p {
                    "{수업}" => segs.push(Seg::Lit(class_name.chars().collect())),
                    k => {
                        let g = if k == "{이름}" { 0 } else { 1 };
                        if seen[g] {
                            segs.push(Seg::Back(g));
                        } else {
                            seen[g] = true;
                            segs.push(Seg::Slot(g, if g == 0 { NAME_SLOT_MAX } else { INST_SLOT_MAX }));
                        }
                    }
                }
                i += p.len();
            } else {
                let c = rest.chars().next().unwrap();
                lit.push(c);
                i += c.len_utf8();
            }
        }
        if !lit.is_empty() {
            segs.push(Seg::Lit(lit.chars().collect()));
        }
        segs
    }

    pub fn matches(&self, content: &str, class_name: Option<&str>) -> bool {
        let segs = self.segs(class_name.unwrap_or(""));
        let s: Vec<char> = js_trim(content).chars().collect();
        fn go(segs: &[Seg], s: &[char], pos: usize, caps: &mut [Option<(usize, usize)>; 2]) -> bool {
            let Some(seg) = segs.first() else { return pos == s.len() };
            match seg {
                Seg::Lit(l) => s[pos..].starts_with(l) && go(&segs[1..], s, pos + l.len(), caps),
                Seg::Back(g) => {
                    let (st, ln) = caps[*g].unwrap();
                    pos + ln <= s.len() && s[pos..pos + ln] == s[st..st + ln] && go(&segs[1..], s, pos + ln, caps)
                }
                Seg::Slot(g, max) => {
                    // [^\r\n{}]{1,max} — 욕심쟁이(긴 것부터) 되짚기
                    let mut avail = 0;
                    while avail < *max && pos + avail < s.len() && !matches!(s[pos + avail], '\r' | '\n' | '{' | '}') {
                        avail += 1;
                    }
                    for ln in (1..=avail).rev() {
                        caps[*g] = Some((pos, ln));
                        if go(&segs[1..], s, pos + ln, caps) {
                            return true;
                        }
                    }
                    caps[*g] = None;
                    false
                }
            }
        }
        go(&segs, &s, 0, &mut [None, None])
    }
}

/// 제외 항목 base = { 회원번호, 수업ID, 날짜 } — JS 에서 undefined 인 키는 JSON 에서 빠진다.
pub fn excl_base(m: &Map<String, Value>) -> Map<String, Value> {
    let mut b = Map::new();
    for (k, src) in [("회원번호", "memberNo"), ("수업ID", "classId"), ("날짜", "date")] {
        if let Some(v) = m.get(src) {
            b.insert(k.into(), v.clone());
        }
    }
    b
}
pub fn excl(m: &Map<String, Value>, reason: String, code: &str) -> Value {
    let mut b = excl_base(m);
    b.insert("사유".into(), Value::String(reason));
    b.insert("코드".into(), Value::String(code.into()));
    Value::Object(b)
}

fn str_of<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(|v| v.as_str())
}

/// precheckAuto(cand, today) → (ok, excluded)
pub fn precheck_auto(cand: Vec<Map<String, Value>>, today: &str) -> (Vec<Map<String, Value>>, Vec<Value>) {
    let (mut ok, mut ex) = (vec![], vec![]);
    for m in cand {
        if str_of(&m, "date") != Some(today) {
            ex.push(excl(&m, format!("결석일이 오늘({today})이 아닙니다 — 자동 안내는 당일 결석만 보냅니다"), r::NOT_TODAY));
            continue;
        }
        let to = m.get("to").filter(|v| super::js::truthy(v)).map(super::js::to_js_string).unwrap_or_default();
        if !is_mobile(&to) {
            ex.push(excl(&m, "휴대전화 번호 형식이 아닙니다(문자는 010 등 휴대전화로만 보냅니다)".into(), r::BAD_PHONE));
            continue;
        }
        ok.push(m);
    }
    (ok, ex)
}

/// contentCheck(list, tpl) — 항목에 className 이 붙은 뒤에 부른다.
pub fn content_check(list: Vec<Map<String, Value>>, tpl: Option<&str>) -> (Vec<Map<String, Value>>, Vec<Value>) {
    let matcher = TemplateMatcher::new(tpl);
    let (mut ok, mut ex) = (vec![], vec![]);
    for m in list {
        let content = m.get("content").map(super::js::to_js_string).unwrap_or_else(|| "undefined".into());
        if let Some(mt) = &matcher {
            let cn = m.get("className").and_then(|v| if v.is_null() { None } else { Some(super::js::to_js_string(v)) });
            if !mt.matches(&content, cn.as_deref()) {
                ex.push(excl(&m, "문구가 기관 자동발송 문구 틀과 다릅니다(관리 › 알림의 문구로만 보냅니다)".into(), r::TEMPLATE));
                continue;
            }
        } else if byte_len(&content) > SMS_MAX_BYTES {
            ex.push(excl(&m, format!("문구가 단문 상한 {SMS_MAX_BYTES}바이트를 넘습니다"), r::TOO_LONG));
            continue;
        }
        ok.push(m);
    }
    (ok, ex)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    const TPL: &str = "[{기관}] {이름}님, 오늘 {수업} 수업에 결석하셨습니다. {이름}님 안부가 궁금합니다.";
    #[test]
    fn template() {
        let m = TemplateMatcher::new(Some(TPL)).unwrap();
        assert!(m.matches("[영등포복지관] 김복순님, 오늘 노래교실 수업에 결석하셨습니다. 김복순님 안부가 궁금합니다.", Some("노래교실")));
        assert!(!m.matches("[영등포복지관] 김복순님, 오늘 노래교실 수업에 결석하셨습니다. 박영자님 안부가 궁금합니다.", Some("노래교실")));
        assert!(!m.matches("[영등포복지관] 김복순님, 오늘 요가 수업에 결석하셨습니다. 김복순님 안부가 궁금합니다.", Some("노래교실")));
        assert!(!m.matches(&format!("[기관] {}님, 오늘 노래교실 수업에 결석하셨습니다. {}님 안부가 궁금합니다.", "가".repeat(21), "가".repeat(21)), Some("노래교실")));
        assert!(m.matches(&format!("  [기관] {}님, 오늘 노래교실 수업에 결석하셨습니다. {}님 안부가 궁금합니다.\n", "가".repeat(20), "가".repeat(20)), Some("노래교실")));
        assert!(!m.matches("[기\n관] 김님, 오늘 노래교실 수업에 결석하셨습니다. 김님 안부가 궁금합니다.", Some("노래교실")));
        // 정규식 특수문자는 글자 그대로
        let m2 = TemplateMatcher::new(Some("a.b {이름}")).unwrap();
        assert!(m2.matches("a.b 김", None));
        assert!(!m2.matches("axb 김", None));
        assert!(TemplateMatcher::new(Some("  ")).is_none());
    }
    #[test]
    fn checks() {
        assert!(is_mobile("01012345678") && is_mobile("0161234567") && !is_mobile("0101234567890") && !is_mobile("02123456789"));
        assert_eq!(byte_len("가a😀"), 5);
        let cand = vec![
            json!({"to":"01012345678","content":"x","memberNo":"M1","date":"2026-11-01"}).as_object().unwrap().clone(),
            json!({"to":"0212345678","content":"x","memberNo":"M2","classId":3,"date":"2026-11-01"}).as_object().unwrap().clone(),
            json!({"to":"01012345678","content":"x","memberNo":"M3","date":"2026-10-31"}).as_object().unwrap().clone(),
        ];
        let (ok, ex) = precheck_auto(cand, "2026-11-01");
        assert_eq!(ok.len(), 1);
        assert_eq!(serde_json::to_string(&ex[0]).unwrap(), r#"{"회원번호":"M2","수업ID":3,"날짜":"2026-11-01","사유":"휴대전화 번호 형식이 아닙니다(문자는 010 등 휴대전화로만 보냅니다)","코드":"BAD_PHONE"}"#);
        assert_eq!(ex[1]["코드"], "NOT_TODAY");
        assert!(is_iso_date("2024-02-29") && !is_iso_date("2023-02-29") && !is_iso_date("2023-2-01"));
    }
}
