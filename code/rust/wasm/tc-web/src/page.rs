//! deploy/index.html 인라인 스크립트의 순수 로직(날짜·회차·학사일정·표시 문구·전화번호·문자 바이트·권한 판정).
//! 전역 상태(TERM_CAL·Date.now())는 JS 래퍼가 인자로 넘긴다 — 여기는 상태가 없다.
use crate::js::{self, JsTrim};
use crate::xlsx::{self, sv, WD_KR};
use chrono::Datelike;
use serde_json::{json, Value};

const DAY_MS: f64 = 86400000.0;

/// JS Date.UTC(y, m, d) 의 일 수(1970-01-01 기준). 0..=99 년은 1900+ 로 본다. 유한하지 않으면 None.
pub fn js_date_utc_days(y: f64, m: f64, d: f64) -> Option<f64> {
    if !(y.is_finite() && m.is_finite() && d.is_finite()) {
        return None;
    }
    let mut y = y.trunc();
    if (0.0..=99.0).contains(&y) {
        y += 1900.0;
    }
    let m = m.trunc();
    let d = d.trunc();
    let ym = y + (m / 12.0).floor();
    let mn = m.rem_euclid(12.0);
    if ym.abs() > 400000.0 {
        return None;
    }
    let base = chrono::NaiveDate::from_ymd_opt(ym as i32, mn as u32 + 1, 1)?;
    let days = (base - chrono::NaiveDate::from_ymd_opt(1970, 1, 1).unwrap()).num_days() as f64 + d - 1.0;
    if (days * DAY_MS).abs() > 8.64e15 {
        return None;
    }
    Some(days)
}
/// roundNoOf(sessionDate) — 2026-01-01 부터 7일 단위 회차(C1). 숫자가 아니면 null(= NaN).
pub fn round_no_of(v: &Value) -> Value {
    let s = if js::truthy(v) { sv(v) } else { String::new() };
    let p: Vec<f64> = s.split('-').map(js::str_to_number).collect();
    let falsy = |x: f64| x == 0.0 || x.is_nan();
    if p.len() != 3 || falsy(p[0]) || falsy(p[1]) || falsy(p[2]) {
        return json!(0);
    }
    let epoch = js_date_utc_days(2026.0, 0.0, 1.0).unwrap();
    match js_date_utc_days(p[0], p[1] - 1.0, p[2]) {
        Some(days) => js::num(((days - epoch) / 7.0).floor() + 1.0),
        None => js::num(f64::NAN),
    }
}
fn ymd(iso: &str) -> Option<chrono::NaiveDate> {
    chrono::NaiveDate::parse_from_str(iso, "%Y-%m-%d").ok()
}
/// "9/16(수)" — sheetDateLabel·classDates 의 표기.
fn md_label(iso: &str) -> String {
    match ymd(iso) {
        Some(d) => format!("{}/{}({})", d.month(), d.day(), WD_KR[d.weekday().num_days_from_sunday() as usize]),
        None => "—".into(),
    }
}
pub fn sheet_date_label(v: &Value) -> String {
    match v.as_str() {
        Some(s) if xlsx::valid_schedule_date(s) => md_label(s),
        _ => "—".into(),
    }
}
pub fn paper_date_label(v: &Value) -> String {
    match v.as_str() {
        Some(s) if xlsx::valid_schedule_date(s) => format!("{}월 {}일", &s[5..7], &s[8..10]),
        _ => "-".into(),
    }
}
pub fn recurrence_label(cls: &Value) -> String {
    let empty = json!({});
    let c = if cls.is_object() { cls } else { &empty };
    let kind = if js::truthy(js::get(c, "recurrence")) { sv(js::get(c, "recurrence")) } else { "weekly".into() };
    if kind == "daily" {
        return "매일".into();
    }
    let dv = js::get(c, "day");
    let day = match dv.as_str() {
        Some(d) if WD_KR.contains(&d) => format!("{}요일", d),
        _ if js::truthy(dv) => js::to_js_string(dv),
        _ => "요일 미지정".into(),
    };
    format!("{}{}", if kind == "biweekly" { "격주 " } else { "매주 " }, day)
}
/// classDatesISO(day) 와 classDates(day) — 오늘(KST)·학사일정은 래퍼가 넘긴다.
fn class_cls(day: &Value) -> Value {
    if day.is_object() {
        day.clone()
    } else {
        json!({ "day": day, "recurrence": "weekly" })
    }
}
pub fn class_dates_iso(day: &Value, today: &str, cal: &Value, count: usize) -> Vec<String> {
    xlsx::class_dates_iso(&class_cls(day), today, cal, count)
}
pub fn class_dates(day: &Value, today: &str, cal: &Value, count: usize) -> Vec<String> {
    class_dates_iso(day, today, cal, count).iter().map(|d| if d.is_empty() { "—".to_string() } else { md_label(d) }).collect()
}
pub fn term_calendar_is_empty(cal: &Value) -> bool {
    let terms = js::get(cal, "terms");
    let has_terms = match terms {
        Value::Array(a) => !a.is_empty(),
        Value::String(s) => !s.is_empty(),
        _ => false,
    };
    let ov = js::get(cal, "classOverrides");
    let has_ov = match ov {
        Value::Object(m) => !m.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::String(s) => !s.is_empty(),
        _ => false,
    };
    !(has_terms || has_ov)
}
/// termOn(dateISO) — 찾은 학기의 첨자(래퍼가 TERM_CAL.terms[i] 를 그대로 돌려준다) 또는 -1.
pub fn term_on_index(cal: &Value, d: &str) -> i64 {
    js::get(cal, "terms")
        .as_array()
        .and_then(|a| {
            a.iter().position(|t| {
                let (s, e) = (js::get(t, "start").as_str().unwrap_or(""), js::get(t, "end").as_str().unwrap_or(""));
                xlsx::valid_schedule_date(s) && xlsx::valid_schedule_date(e) && d >= s && d <= e
            })
        })
        .map(|i| i as i64)
        .unwrap_or(-1)
}
pub fn in_term_break(win: &Value, d: &str) -> bool {
    js::get(win, "breaks").as_array().map(|a| {
        a.iter().any(|b| {
            let (s, e) = (js::get(b, "start").as_str().unwrap_or(""), js::get(b, "end").as_str().unwrap_or(""));
            xlsx::valid_schedule_date(s) && xlsx::valid_schedule_date(e) && d >= s && d <= e
        })
    }).unwrap_or(false)
}
fn kst_iso_of_ms(t: f64) -> Option<String> {
    let ms = t + 9.0 * 3600.0 * 1000.0;
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return None;
    }
    let secs = (ms / 1000.0).floor() as i64;
    let days = secs.div_euclid(86400);
    let sod = secs.rem_euclid(86400);
    Some(format!("{} {:02}:{:02}", js::iso_of_epoch_days(days), sod / 3600, (sod % 3600) / 60))
}
/// hhmmKst — t 는 JS Date.parse 결과(NaN 이면 null).
pub fn hhmm_kst(t: &Value) -> String {
    t.as_f64().and_then(kst_iso_of_ms).map(|s| s[11..16].to_string()).unwrap_or_default()
}
pub fn ymdhm_kst(t: &Value) -> String {
    t.as_f64().and_then(kst_iso_of_ms).unwrap_or_default()
}
pub fn ago_ko(t: &Value, now: f64) -> String {
    let Some(t) = t.as_f64() else { return String::new() };
    let m = js::js_round((now - t) / 60000.0).max(0.0);
    if m < 1.0 {
        return "방금".into();
    }
    if m < 60.0 {
        return format!("{}분 전", js::num_str(m));
    }
    if m < 48.0 * 60.0 {
        return format!("{}시간 전", js::num_str(js::js_round(m / 60.0)));
    }
    format!("{}일 전", js::num_str(js::js_round(m / 1440.0)))
}
/// smsBytes — 코드포인트마다 첫 UTF-16 단위가 127 을 넘으면 2.
pub fn sms_bytes(s: &str) -> usize {
    s.chars().map(|c| if (c as u32) > 127 { 2 } else { 1 }).sum()
}
pub fn abs_date_kr(v: &Value) -> String {
    let s = if js::truthy(v) { sv(v) } else { String::new() };
    let p: Vec<&str> = s.split('-').collect();
    if p.len() == 3 {
        format!("{}월 {}일", js::num_str(js::str_to_number(p[1])), js::num_str(js::str_to_number(p[2])))
    } else {
        s
    }
}
fn or_str(v: &Value) -> String {
    if js::truthy(v) {
        sv(v)
    } else {
        String::new()
    }
}
pub fn free_fill(tpl: &Value, r: &Value) -> String {
    let t = or_str(tpl);
    let t = js::replace_all_js(&t, "{이름}", &or_str(js::get(r, "name")));
    js::replace_all_js(&t, "{수업}", &or_str(js::get(r, "cls")))
}
pub fn abs_fill(tpl: &Value, r: &Value) -> String {
    js::replace_all_js(&free_fill(tpl, r), "{날짜}", &abs_date_kr(js::get(r, "date")))
}
fn all_digits(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_digit())
}
fn digits_in(s: &str, lo: usize, hi: usize) -> bool {
    all_digits(s) && (lo..=hi).contains(&s.len())
}
/// phoneCheck(raw) → {num, why}
pub fn phone_check(raw: &Value) -> Value {
    let mut d: String = sv(raw).chars().filter(|c| c.is_ascii_digit()).collect();
    if d.is_empty() {
        return json!({ "num": "", "why": null });
    }
    // /^82(1[016789]|2|[3-6]\d|70|50\d)\d{7,8}$/
    if let Some(r) = d.strip_prefix("82") {
        let b = r.as_bytes();
        let heads: Vec<usize> = {
            let mut v = vec![];
            if b.len() >= 2 && b[0] == b'1' && b"016789".contains(&b[1]) {
                v.push(2);
            }
            if !b.is_empty() && b[0] == b'2' {
                v.push(1);
            }
            if b.len() >= 2 && (b'3'..=b'6').contains(&b[0]) && b[1].is_ascii_digit() {
                v.push(2);
            }
            if r.starts_with("70") {
                v.push(2);
            }
            if b.len() >= 3 && r.starts_with("50") && b[2].is_ascii_digit() {
                v.push(3);
            }
            v
        };
        if heads.iter().any(|&h| digits_in(&r[h..], 7, 8)) {
            d = format!("0{}", r);
        }
    }
    let b = d.as_bytes();
    let ok = (d.starts_with("01") && b.len() >= 3 && b"016789".contains(&b[2]) && digits_in(&d[3..], 7, 8))
        || (d.starts_with("02") && digits_in(&d[2..], 7, 8))
        || (b.len() >= 3 && b[0] == b'0' && (b'3'..=b'6').contains(&b[1]) && b[2].is_ascii_digit() && digits_in(&d[3..], 7, 8))
        || (d.starts_with("070") && digits_in(&d[3..], 8, 8))
        || (d.starts_with("050") && b.len() >= 4 && digits_in(&d[4..], 8, 8));
    if ok {
        return json!({ "num": d, "why": null });
    }
    let n = d.len();
    let why = if d.starts_with('1') && (9..=10).contains(&n) {
        "앞자리 0 이 빠진 듯(엑셀이 숫자로 저장하며 지운 것으로 보입니다)".to_string()
    } else if n <= 9 {
        format!("자리수 부족({}자리) — 앞자리 0 이 빠졌거나 번호가 잘렸을 수 있습니다", n)
    } else if n > 12 {
        format!("자리수 초과({}자리) — 두 번호가 붙었거나 다른 값이 섞인 듯합니다", n)
    } else {
        "한국 전화번호 형식이 아닙니다".to_string()
    };
    json!({ "num": "", "why": format!("{} — {}", d, why) })
}
/// fileSafe(s)
pub fn file_safe(v: &Value) -> String {
    let s = if v.is_null() { String::new() } else { js::to_js_string(v) };
    let s: String = s.chars().filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') && (*c as u32) > 0x1f).collect();
    let s = collapse_ws(&s);
    let t = s.trim_matches(|c: char| c == '.' || js::is_js_ws(c)).to_string();
    if t.is_empty() {
        "기관".into()
    } else {
        t
    }
}
fn collapse_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_ws = false;
    for c in s.chars() {
        if js::is_js_ws(c) {
            if !in_ws {
                out.push(' ');
            }
            in_ws = true;
        } else {
            out.push(c);
            in_ws = false;
        }
    }
    out
}
/// printFilePart(s)
pub fn print_file_part(v: &Value) -> String {
    let s = if js::truthy(v) { sv(v) } else { "출석부".into() };
    let mut r = String::with_capacity(s.len());
    let mut in_bad = false;
    for c in s.chars() {
        if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            if !in_bad {
                r.push(' ');
            }
            in_bad = true;
        } else {
            r.push(c);
            in_bad = false;
        }
    }
    let r = collapse_ws(&r);
    let t = js::slice16(r.jt(), 0, 60);
    if t.is_empty() {
        "출석부".into()
    } else {
        t
    }
}
/// bridgePlanSummary(plan)
pub fn bridge_plan_summary(plan: &Value) -> String {
    if !js::truthy(plan) {
        return String::new();
    }
    let n = |k: &str| -> f64 {
        let x = js::get(plan, k);
        match x {
            Value::Array(a) => a.len() as f64,
            _ => {
                let f = js::to_number(x);
                if f.is_nan() || f == 0.0 {
                    0.0
                } else {
                    f
                }
            }
        }
    };
    let f = |x: f64| js::num_str(x);
    let mut s = format!("추가 {} · 변경 {} · 삭제 후보 {}", f(n("adds")), f(n("changes")), f(n("deletes")));
    if n("rosterDrops") != 0.0 {
        s.push_str(&format!(" · 명단에서 빠짐 {}명", f(n("rosterDrops"))));
    }
    if n("webChanged") != 0.0 {
        s.push_str(&format!(" · 엑셀 만든 뒤 웹에서 바뀐 칸 {}", f(n("webChanged"))));
    }
    if n("bad") != 0.0 {
        s.push_str(&format!(" · 건너뛴 항목 {}건", f(n("bad"))));
    }
    s
}
/// modeOf(session)
pub fn mode_of(s: &Value) -> Value {
    if !js::truthy(s) {
        return Value::Null;
    }
    match js::get(s, "kind").as_str() {
        Some("dev") => json!("dev"),
        Some("staff") => json!(if matches!(js::get(s, "role").as_str(), Some("adm") | Some("pm")) { "adm" } else { "user" }),
        _ => json!("user"),
    }
}
fn class_pass_re(s: &str) -> bool {
    s.contains("코드를 다시 입력해 주세요") || s.contains("새 코드를 입력해 주세요")
}
fn token_expired_re(s: &str) -> bool {
    static RE: std::sync::LazyLock<regex_lite::Regex> = std::sync::LazyLock::new(|| regex_lite::Regex::new(r"(?i)exp[^\n\r\x{2028}\x{2029}]{0,3} claim").unwrap());
    RE.is_match(s) || s.contains("만료") || s.contains("토큰 검증 실패") || s.contains("인증 토큰이 없습니다")
}
fn str_or_empty(v: &Value) -> String {
    if js::truthy(v) {
        js::to_js_string(v)
    } else {
        String::new()
    }
}
pub fn is_class_pass_expired(status: &Value, j: &Value) -> bool {
    if status.as_f64() != Some(401.0) || !js::truthy(j) {
        return false;
    }
    if let Some(c) = js::get(j, "code").as_str() {
        if c.starts_with("CLASS_PASS_") {
            return true;
        }
    }
    class_pass_re(&str_or_empty(js::get(j, "error")))
}
pub fn looks_expired(status: &Value, msg: &Value, code: &Value) -> bool {
    if let Some(c) = code.as_str() {
        if c == "PAST_ROUND" || c == "ROUND_MISMATCH" || c.starts_with("CLASS_PASS_") {
            return false;
        }
    }
    let m = str_or_empty(msg);
    let is401 = status.as_f64() == Some(401.0);
    if is401 && class_pass_re(&m) {
        return false;
    }
    is401 && token_expired_re(&m)
}

pub fn dispatch(name: &str, args: &Value) -> Option<Result<Value, String>> {
    let g = |i: usize| args.get(i).unwrap_or(&Value::Null);
    let cnt = |v: &Value, d: usize| v.as_f64().map(|f| if f > 0.0 { f as usize } else { 0 }).unwrap_or(d);
    Some(Ok(match name {
        "pg.roundNoOf" => round_no_of(g(0)),
        "pg.sheetDateLabel" => json!(sheet_date_label(g(0))),
        "pg.paperDateLabel" => json!(paper_date_label(g(0))),
        "pg.recurrenceLabel" => json!(recurrence_label(g(0))),
        "pg.classDatesISO" => json!(class_dates_iso(g(0), &sv(g(1)), g(2), cnt(g(3), xlsx::SHEET_COLS))),
        "pg.classDates" => json!(class_dates(g(0), &sv(g(1)), g(2), cnt(g(3), xlsx::SHEET_COLS))),
        "pg.termCalendarIsEmpty" => json!(term_calendar_is_empty(g(0))),
        "pg.termOnIndex" => json!(term_on_index(g(0), &sv(g(1)))),
        "pg.inTermBreak" => json!(in_term_break(g(0), &sv(g(1)))),
        "pg.hhmmKst" => json!(hhmm_kst(g(0))),
        "pg.ymdhmKst" => json!(ymdhm_kst(g(0))),
        "pg.agoKo" => json!(ago_ko(g(0), g(1).as_f64().unwrap_or(0.0))),
        "pg.smsBytes" => json!(sms_bytes(&js::to_js_string(g(0)))),
        "pg.absDateKr" => json!(abs_date_kr(g(0))),
        "pg.absFill" => json!(abs_fill(g(0), g(1))),
        "pg.freeFill" => json!(free_fill(g(0), g(1))),
        "pg.phoneCheck" => phone_check(g(0)),
        "pg.fileSafe" => json!(file_safe(g(0))),
        "pg.printFilePart" => json!(print_file_part(g(0))),
        "pg.bridgePlanSummary" => json!(bridge_plan_summary(g(0))),
        "pg.modeOf" => mode_of(g(0)),
        "pg.isClassPassExpired" => json!(is_class_pass_expired(g(0), g(1))),
        "pg.looksExpired" => json!(looks_expired(g(0), g(1), g(2))),
        _ => return None,
    }))
}
