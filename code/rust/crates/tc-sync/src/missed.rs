//! missed.mjs — 자동발송 미발송 기록(이월 발송 없음).
use crate::js::{self, Obj};
use crate::state;
use serde_json::{json, Value};

pub const KEEP_DAYS: i64 = 14;
pub const NOTICE: &str = "자동으로 다시 보내지 않습니다. 필요하면 직접 연락하세요.";
pub fn why_cap(n: Option<i64>) -> String {
    match n { Some(n) if n != 0 => format!("하루 한도 초과({}건)", n), _ => "하루 한도 초과".into() }
}
pub const WHY_QUIET: &str = "발송금지시간";
pub const WHY_OFF: &str = "PC가 꺼져 있거나 프로그램이 돌지 않아 그날 점검하지 못함";
pub const WHY_STOPPED: &str = "보낼 때가 되기 전에 그날 점검이 멈춤(PC 종료 등)";

fn slot<'a>(st: &'a mut Value, date: &str) -> &'a mut Obj {
    let t = js::ensure_obj(st, "자동대상");
    let need = !matches!(t.get(date), Some(v) if js::truthy(v) && v.is_object());
    if need { t.insert(date.to_string(), js::obj()); }
    t.get_mut(date).unwrap().as_object_mut().unwrap()
}

/// 적기
pub fn put(st: &mut Value, d: &Value, status: &str, why: &str, code: &str) {
    if !js::truthy_k(d, "날짜") || !js::truthy_k(d, "회원번호") { return; }
    let date = js::to_str(&d["날짜"]);
    let k = state::send_key(d);
    let t = slot(st, &date);
    let prev = t.get(&k).cloned();
    let prev_status = prev.as_ref().map(|p| js::tpl(p, "상태"));
    if let Some(ps) = &prev_status {
        if (ps == "보냄" || ps == "확인불가") && status != "보냄" { return; }
    }
    let why = if !why.is_empty() { why.to_string() } else if prev_status.as_deref() == Some(status) { prev.as_ref().map(|p| js::s_truthy(p, "사유")).unwrap_or_default() } else { String::new() };
    t.insert(k, json!({
        "날짜": d["날짜"].clone(), "수업명": js::s_truthy(d, "수업명"), "수업ID": d.get("수업ID").filter(|v| js::truthy(v)).cloned().unwrap_or(Value::String(String::new())),
        "회원번호": js::to_str(&d["회원번호"]), "이름": js::s_truthy(d, "이름"),
        "상태": status, "사유": why, "코드": code, "갱신": js::now_iso(),
    }));
}

/// 지우기
pub fn remove(st: &mut Value, d: &Value) {
    let date = js::tpl(d, "날짜");
    let k = state::send_key(d);
    if let Some(Value::Object(t)) = st.get_mut("자동대상").and_then(|a| a.get_mut(&date)) { t.shift_remove(&k); }
}

/// 오늘정리
pub fn tidy_today(st: &mut Value, today: &str, now_keys: &std::collections::HashSet<String>) {
    if let Some(Value::Object(t)) = st.get_mut("자동대상").and_then(|a| a.get_mut(today)) {
        t.retain(|k, v| !(js::tpl(v, "상태") == "대기" && !now_keys.contains(k)));
    }
}

/// 점검표시
pub fn mark_checked(st: &mut Value, today: &str) {
    js::ensure_obj(st, "점검일").insert(today.to_string(), Value::String(js::now_iso()));
}

/// 마감
pub fn close(st: &mut Value, today: &str) {
    let limit = js::date_add(today, -KEEP_DAYS);
    let checked: Obj = st.get("점검일").and_then(|v| v.as_object()).cloned().unwrap_or_default();
    if let Some(Value::Object(all)) = st.get_mut("자동대상") {
        let dates: Vec<String> = all.keys().cloned().collect();
        for date in dates {
            if js::js_cmp(&date, &limit).is_lt() { all.shift_remove(&date); continue; }
            if !js::js_cmp(&date, today).is_lt() { continue; }
            if let Some(Value::Object(t)) = all.get_mut(&date) {
                for v in t.values_mut() {
                    if js::tpl(v, "상태") != "대기" { continue; }
                    let o = v.as_object_mut().unwrap();
                    o.insert("상태".into(), json!("미발송"));
                    let had = o.get("사유").map(js::truthy).unwrap_or(false);
                    if !had {
                        let w = if checked.get(&date).map(js::truthy).unwrap_or(false) { WHY_STOPPED } else { WHY_OFF };
                        o.insert("사유".into(), json!(w));
                    }
                }
            }
        }
    }
    if let Some(Value::Object(c)) = st.get_mut("점검일") {
        c.retain(|d, _| !js::js_cmp(d, &limit).is_lt());
    }
}

/// 어제누락
pub fn yesterday_missing(st: &mut Value, yesterday: &str, cands: &[Value]) -> usize {
    if js::path_truthy(st, &["점검일", yesterday]) { return 0; }
    let mut n = 0;
    slot(st, yesterday);
    for d in cands {
        if js::tpl(d, "날짜") != yesterday { continue; }
        let k = state::send_key(d);
        let exists = st["자동대상"][yesterday].get(&k).map(js::truthy).unwrap_or(false);
        if exists || state::has(st, "보낸것", &k) || state::has(st, "확인불가", &k) { continue; }
        put(st, d, "미발송", WHY_OFF, "");
        n += 1;
    }
    let empty = st["자동대상"][yesterday].as_object().map(|m| m.is_empty()).unwrap_or(true);
    if empty { st["자동대상"].as_object_mut().unwrap().shift_remove(yesterday); }
    n
}

/// 요약
pub fn summary(st: &Value, today: &str) -> Value {
    let yesterday = js::date_add(today, -1);
    let list = |date: &str, is_today: bool| -> Vec<Value> {
        let mut l: Vec<Value> = js::path(st, &["자동대상", date]).and_then(|v| v.as_object()).map(|m| m.values().cloned().collect()).unwrap_or_default();
        l.retain(|v| { let s = js::tpl(v, "상태"); s == "미발송" || s == "확인불가" || (is_today && s == "대기" && js::truthy_k(v, "사유")) });
        let mut out: Vec<Value> = l.iter().map(|v| {
            let s = js::tpl(v, "상태");
            let mut o = Obj::new();
            for k in ["날짜", "수업명", "이름", "회원번호"] { if let Some(x) = v.get(k) { o.insert(k.into(), x.clone()); } }
            o.insert("상태".into(), json!(if s == "확인불가" { "확인불가" } else if s == "대기" { "대기" } else { "미발송" }));
            if s == "확인불가" { o.insert("사유".into(), json!("발송 확인 불가(서버가 결과를 확인하지 못함 — 재발송 안 함)")); }
            else if let Some(x) = v.get("사유") { o.insert("사유".into(), x.clone()); }
            Value::Object(o)
        }).collect();
        out.sort_by(|a, b| js::locale_cmp(&js::tpl(a, "수업명"), &js::tpl(b, "수업명")).then_with(|| js::locale_cmp(&js::tpl(a, "이름"), &js::tpl(b, "이름"))));
        out
    };
    let t = list(today, true);
    let y = list(&yesterday, false);
    let count = |l: &[Value], s: &str| l.iter().filter(|x| js::tpl(x, "상태") == s).count();
    json!({
        "안내": NOTICE,
        "오늘": t.clone(), "어제": y.clone(),
        "오늘미발송수": count(&t, "미발송"), "오늘대기수": count(&t, "대기"), "오늘확인불가수": count(&t, "확인불가"),
        "어제미발송수": count(&y, "미발송"), "어제확인불가수": count(&y, "확인불가"),
    })
}
