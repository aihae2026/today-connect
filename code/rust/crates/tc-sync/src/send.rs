//! send.mjs — 모든 발송이 지나는 한 곳: 중복 차단·이력·모의발송·서버 제외 맞추기·확인불가.
use crate::js::{self, Obj};
use crate::log;
use crate::server;
use crate::state;
use crate::store;
use anyhow::bail;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

fn mask(p: &str) -> String {
    if p.encode_utf16().count() >= 4 { let c: Vec<char> = p.chars().collect(); format!("****-{}", c[c.len().saturating_sub(4)..].iter().collect::<String>()) } else { String::new() }
}
pub fn mask_v(v: Option<&Value>) -> String {
    match v { Some(x) if js::truthy(x) => mask(&js::to_str(x)), _ => String::new() }
}

/// KST시각 — ISO 8601 + "+09:00"
pub fn kst_time() -> String { kst_time_at(js::now_ms()) }
pub fn kst_time_at(ms: i64) -> String {
    format!("{}+09:00", &js::iso(ms + 9 * 3_600_000)[..19])
}

/// sens.mjs byteLength — 127 넘는 UTF-16 단위는 2바이트
pub fn byte_length(t: &str) -> usize {
    t.chars().map(|c| if (c as u32) > 127 { 2 } else { 1 }).sum()
}
pub fn message_type(t: &str) -> &'static str {
    if byte_length(t) > 90 { "LMS" } else { "SMS" }
}

fn judge_key(d: &Value) -> Option<String> {
    if js::truthy_k(d, "날짜") && js::truthy_k(d, "회원번호") { Some(state::send_key(d)) } else { None }
}

fn case_key(class_id: Option<&Value>, date: Option<&Value>, no: Option<&Value>) -> String {
    let f = |v: Option<&Value>| match v { None | Some(Value::Null) => String::new(), Some(x) => js::to_str(x).trim().to_string() };
    format!("{}|{}|{}", f(class_id), f(date), f(no))
}

static DUP_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^요청 안 중복").unwrap());
fn in_request_dup(x: &Value) -> bool {
    js::tpl(x, "코드") == "DUP_IN_REQUEST" || DUP_RE.is_match(&js::s_truthy(x, "사유"))
}
fn already_auto(x: &Value) -> bool {
    js::tpl(x, "코드") == "ALREADY_AUTO_SENT" || js::s_truthy(x, "사유").contains("이미 자동 발송")
}

/// 제외맞추기 → (맞음: 순서 있는 (i, x), 모호)
pub fn match_excluded(items: &[Value], excluded: &[Value]) -> (Vec<(usize, Value)>, Vec<usize>) {
    let mut by_key: HashMap<String, usize> = HashMap::new();
    let mut by_no: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, d) in items.iter().enumerate() {
        by_key.insert(case_key(d.get("수업ID"), d.get("날짜"), d.get("회원번호")), i);
        let no = match d.get("회원번호") { None | Some(Value::Null) => String::new(), Some(x) => js::to_str(x).trim().to_string() };
        by_no.entry(no).or_default().push(i);
    }
    let mut hit: Vec<(usize, Value)> = Vec::new();
    let set_hit = |hit: &mut Vec<(usize, Value)>, i: usize, x: Value| {
        if let Some(p) = hit.iter_mut().find(|p| p.0 == i) { p.1 = x; } else { hit.push((i, x)); }
    };
    let mut vague: Vec<usize> = Vec::new();
    for x in excluded {
        if in_request_dup(x) { continue; }
        if js::truthy_k(x, "수업ID") && js::truthy_k(x, "날짜") {
            if let Some(&i) = by_key.get(&case_key(x.get("수업ID"), x.get("날짜"), x.get("회원번호"))) { set_hit(&mut hit, i, x.clone()); }
            continue;
        }
        let no = match x.get("회원번호") { None | Some(Value::Null) => String::new(), Some(v) => js::to_str(v).trim().to_string() };
        let c = by_no.get(&no).cloned().unwrap_or_default();
        if c.len() == 1 { set_hit(&mut hit, c[0], x.clone()); } else { for i in c { if !vague.contains(&i) { vague.push(i); } } }
    }
    vague.retain(|i| !hit.iter().any(|p| p.0 == *i));
    (hit, vague)
}

#[derive(Clone)]
pub struct Item {
    pub d: Value,
    pub result: String,
    pub why: String,
    pub code: String,
}

pub struct SendOut {
    pub result: String,
    pub note: String,
    pub mock: bool,
    pub sent: usize,
    pub unknown: usize,
    pub dup: usize,
    pub excluded: Vec<Value>,
    pub sent_keys: Vec<String>,
    pub unknown_keys: Vec<String>,
    pub dup_keys: Vec<String>,
    pub items: Vec<Item>,
}

impl SendOut {
    /// 응답 JSON — { 결과, 비고, 모의, 보낸수, 확인불가수, 중복건너뜀, 서버제외, 보낸키, 확인불가키, 중복키, 항목 }
    pub fn to_json(&self) -> Obj {
        let items: Vec<Value> = self.items.iter().map(|h| json!({"d": h.d, "결과": h.result, "사유": h.why, "코드": h.code})).collect();
        let v = json!({
            "결과": self.result, "비고": self.note, "모의": self.mock, "보낸수": self.sent, "확인불가수": self.unknown,
            "중복건너뜀": self.dup, "서버제외": self.excluded, "보낸키": self.sent_keys, "확인불가키": self.unknown_keys,
            "중복키": self.dup_keys, "항목": items,
        });
        v.as_object().unwrap().clone()
    }
}

pub const HIST_COLS: [&str; 11] = ["시각", "결과", "구분", "종류", "수업명", "이름", "회원번호", "전화뒷자리", "바이트", "문구", "비고"];

/// 발송(conf, 대상, 구분)
pub async fn send(conf: &Value, targets: Vec<Value>, kind: &str) -> anyhow::Result<SendOut> {
    if !js::path_truthy(conf, &["문자", "사용"]) { bail!("문자 기능이 꺼져 있습니다(config.json 의 문자.사용)."); }
    if targets.is_empty() { bail!("보낼 대상이 없습니다."); }
    let mut st = state::read(conf).await?;
    let already = |st: &Value, k: &str| state::has(st, "보낸것", k) || state::has(st, "확인불가", k) || (kind == "자동" && state::has(st, "모의보낸것", k));

    let mut to_send: Vec<Value> = Vec::new();
    let mut dups: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for d in targets {
        let k = judge_key(&d);
        let case = if js::truthy_k(&d, "날짜") && js::truthy_k(&d, "회원번호") { Some(case_key(d.get("수업ID"), d.get("날짜"), d.get("회원번호"))) } else { None };
        if k.as_ref().map(|k| already(&st, k)).unwrap_or(false) || case.as_ref().map(|c| seen.contains(c)).unwrap_or(false) { dups.push(d); continue; }
        if let Some(c) = case { seen.insert(c); }
        to_send.push(d);
    }

    let mock = js::path(conf, &["문자", "모의발송"]) != Some(&Value::Bool(false));
    let mut result = if to_send.is_empty() { "생략" } else if mock { "모의" } else { "성공" }.to_string();
    let mut note = if to_send.is_empty() { "모두 이미 보낸 분들입니다" } else if mock { "실제로 보내지 않았습니다" } else { "" }.to_string();
    let mut excluded: Vec<Value> = Vec::new();
    let mut items: Vec<Item> = to_send.iter().map(|d| Item { d: d.clone(), result: if mock { "모의" } else { "보냄" }.into(), why: String::new(), code: String::new() }).collect();
    let mut unknown = 0usize;

    if !to_send.is_empty() && !mock {
        let msgs: Vec<Value> = to_send.iter().map(|d| {
            let mut o = Obj::new();
            for k in ["to", "content", "회원번호", "날짜", "수업ID"] { if let Some(v) = d.get(k) { o.insert(k.into(), v.clone()); } }
            Value::Object(o)
        }).collect();
        match server::send_auto(conf, msgs).await {
            Ok(r) => {
                excluded = r.excluded.clone();
                let (hit, vague) = match_excluded(&to_send, &excluded);
                for (i, x) in &hit {
                    items[*i].result = if already_auto(x) { "이미발송" } else { "제외" }.into();
                    items[*i].why = js::s_truthy(x, "사유");
                    items[*i].code = js::s_truthy(x, "코드");
                }
                for i in &vague {
                    items[*i].result = "확인필요".into();
                    items[*i].why = "서버 응답으로 어느 수업 건인지 가릴 수 없습니다(서버가 다음 점검에서 중복을 막습니다)".into();
                }
                if r.unknown > 0 {
                    for h in items.iter_mut() {
                        if h.result == "보냄" { h.result = "확인불가".into(); h.why = if r.error.is_empty() { "발송 여부를 확인할 수 없습니다".into() } else { r.error.clone() }; unknown += 1; }
                    }
                }
                let sent_n = items.iter().filter(|h| h.result == "보냄").count();
                let parts: Vec<String> = vec![
                    format!("requestId {}", r.request_id).trim().to_string(),
                    if !excluded.is_empty() { format!("서버가 {}명을 뺐습니다", excluded.len()) } else { String::new() },
                    if unknown > 0 { format!("발송확인불가 {}건(재발송 안 함){}", unknown, if r.error.is_empty() { String::new() } else { format!(" — {}", r.error) }) } else { String::new() },
                ];
                note = parts.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" · ");
                if sent_n == 0 {
                    result = if unknown > 0 { "확인불가" } else { "생략" }.into();
                    if note.is_empty() { note = "서버가 전원을 제외했습니다".into(); }
                }
            }
            Err(e) => {
                result = "실패".into();
                note = e.to_string();
                for h in items.iter_mut() { h.result = "실패".into(); h.why = note.clone(); }
            }
        }
    }

    let time = kst_time();
    let hist = |d: &Value, res: &str, note: &str| -> Value {
        let content = js::s_or(d, "content");
        let content_s = if d.get("content").is_none() { "undefined".to_string() } else { content.clone() };
        json!({
            "시각": time, "결과": res, "구분": kind, "종류": message_type(&content_s),
            "수업명": js::s_truthy(d, "수업명"), "이름": js::s_truthy(d, "이름"), "회원번호": d.get("회원번호").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("")),
            "전화뒷자리": mask_v(d.get("to")), "바이트": byte_length(&content_s),
            "문구": d.get("content").cloned().unwrap_or(Value::Null), "비고": note,
        })
    };

    js::ensure_obj(&mut st, "이력남김");
    let once = |st: &mut Value, h: &Item| -> bool {
        let k = match judge_key(&h.d) { Some(k) => k, None => return true };
        let mark = format!("{}|{}", h.result, if h.code.is_empty() { &h.why } else { &h.code });
        if st["이력남김"].get(&k).and_then(|v| v.as_str()) == Some(mark.as_str()) { return false; }
        st["이력남김"].as_object_mut().unwrap().insert(k, json!(mark));
        true
    };
    let mut lines: Vec<Value> = Vec::new();
    for h in &items {
        match h.result.as_str() {
            "보냄" | "모의" => lines.push(hist(&h.d, if result == "확인불가" { "성공" } else { &result }, &note)),
            "실패" => lines.push(hist(&h.d, "실패", &note)),
            "확인불가" => lines.push(hist(&h.d, "확인불가", "발송 여부를 확인할 수 없어 다시 보내지 않습니다 — SENS 콘솔에서 확인")),
            _ => if once(&mut st, h) { lines.push(hist(&h.d, &h.result, &h.why)); },
        }
    }
    for d in &dups { lines.push(hist(d, "중복", "이미 보낸 분이라 보내지 않았습니다")); }
    if let Err(e) = store::append_csv(&store::at(conf, "문자_발송이력.csv"), &HIST_COLS, &lines).await {
        log::warn(&format!("[문자] 문자_발송이력.csv 에 적지 못해({}) 문자_발송이력-보류.csv 에 적습니다 — 파일을 닫은 뒤 옮겨 붙이십시오.", store::io_code(&e)));
        if let Err(e2) = store::append_csv(&store::at(conf, "문자_발송이력-보류.csv"), &HIST_COLS, &lines).await {
            log::warn(&format!("[문자] 보류 이력도 적지 못했습니다({}) — 보낸 기억은 남깁니다.", store::io_code(&e2)));
        }
    }

    let mut sent_keys = Vec::new();
    let mut unknown_keys = Vec::new();
    let now = js::now_iso();
    js::ensure_obj(&mut st, "보낸것");
    js::ensure_obj(&mut st, "모의보낸것");
    js::ensure_obj(&mut st, "확인불가");
    for h in &items {
        let k = match judge_key(&h.d) { Some(k) => k, None => continue };
        match h.result.as_str() {
            "모의" => { st["모의보낸것"].as_object_mut().unwrap().insert(k.clone(), json!({"시각": now, "모의": true})); sent_keys.push(k); }
            "보냄" | "이미발송" => { st["보낸것"].as_object_mut().unwrap().insert(k.clone(), json!(now)); if h.result == "보냄" { sent_keys.push(k); } }
            "확인불가" => { st["확인불가"].as_object_mut().unwrap().insert(k.clone(), json!(now)); unknown_keys.push(k); }
            _ => {}
        }
    }
    let week_ago = js::iso(js::now_ms() - 7 * 86_400_000 + 9 * 3_600_000)[..10].to_string();
    if let Some(Value::Object(m)) = st.get_mut("이력남김") {
        m.retain(|k, _| { let p: String = k.encode_utf16().take(10).map(|u| u as u32).filter_map(char::from_u32).collect(); !js::js_cmp(&p, &week_ago).is_lt() });
    }
    state::tidy(&mut st);
    mock_tidy(&mut st);
    state::write(conf, &st).await?;

    let sent = items.iter().filter(|h| h.result == "보냄" || h.result == "모의").count();
    Ok(SendOut {
        result, note, mock, sent, unknown, dup: dups.len(), excluded,
        sent_keys, unknown_keys, dup_keys: dups.iter().filter_map(judge_key).collect(), items,
    })
}

fn mock_tidy(st: &mut Value) {
    let limit = js::now_ms() - 30 * 86_400_000;
    if let Some(Value::Object(m)) = st.get_mut("모의보낸것") {
        m.retain(|_, v| {
            let t = match v.get("시각").filter(|x| js::truthy(x)) { Some(x) => js::date_of_value(x), None => if v.is_object() { None } else { js::date_of_value(v) } };
            match t { Some(t) => t >= limit, None => true }
        });
    }
}

/// 보낸기록초기화
pub async fn reset(conf: &Value) -> anyhow::Result<Value> {
    let mut st = state::read(conf).await?;
    let a = st.get("보낸것").and_then(|v| v.as_object()).map(|m| m.len()).unwrap_or(0);
    let b = st.get("모의보낸것").and_then(|v| v.as_object()).map(|m| m.len()).unwrap_or(0);
    st.as_object_mut().unwrap().insert("보낸것".into(), js::obj());
    st.as_object_mut().unwrap().insert("모의보낸것".into(), js::obj());
    state::write(conf, &st).await?;
    Ok(json!({"지운수": a, "모의지운수": b}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bytes() {
        assert_eq!(byte_length("가a"), 3);
        assert_eq!(message_type(&"가".repeat(45)), "SMS");
        assert_eq!(message_type(&"가".repeat(46)), "LMS");
    }
    #[test]
    fn excluded_matching() {
        let items = vec![json!({"회원번호":"M1","수업ID":"c1","날짜":"2026-10-30"}), json!({"회원번호":"M1","수업ID":"c2","날짜":"2026-10-30"}), json!({"회원번호":"M2","수업ID":"c1","날짜":"2026-10-30"})];
        let (hit, vague) = match_excluded(&items, &[json!({"회원번호":"M1","수업ID":"c2","날짜":"2026-10-30","사유":"x"})]);
        assert_eq!(hit.iter().map(|p| p.0).collect::<Vec<_>>(), vec![1]);
        assert!(vague.is_empty());
        let (hit, vague) = match_excluded(&items, &[json!({"회원번호":"M1","사유":"x"}), json!({"회원번호":"M2","사유":"y"})]);
        assert_eq!(hit.iter().map(|p| p.0).collect::<Vec<_>>(), vec![2]);
        assert_eq!(vague, vec![0, 1]);
        let (hit, _) = match_excluded(&items, &[json!({"회원번호":"M2","사유":"요청 안 중복"})]);
        assert!(hit.is_empty());
    }
}
