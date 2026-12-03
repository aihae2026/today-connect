//! interventions.mjs — 개입기록.csv 갱신, 오늘 개입 집합, 연락메모.
use crate::js::{self};
use crate::server;
use crate::store::{self, Roster};
use anyhow::bail;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const COLS: [&str; 10] = ["결석일", "수업명", "수업ID", "회원번호", "이름", "조치", "기록시각", "수정시각", "삭제", "개입ID"];

fn order(a: &Value, b: &Value) -> std::cmp::Ordering {
    js::locale_cmp(&js::tpl(a, "결석일"), &js::tpl(b, "결석일"))
        .then_with(|| js::locale_cmp(&js::tpl(a, "수업명"), &js::tpl(b, "수업명")))
        .then_with(|| js::locale_cmp(&js::tpl(a, "회원번호"), &js::tpl(b, "회원번호")))
        .then_with(|| js::locale_cmp(&js::tpl(a, "기록시각"), &js::tpl(b, "기록시각")))
}

pub fn key(r: &Value) -> String {
    format!("{}|{}|{}", js::tpl(r, "결석일"), js::tpl(r, "수업명"), js::tpl(r, "회원번호"))
}

pub struct Update {
    pub all: Vec<Value>,
    pub set: HashSet<String>,
}

/// 개입갱신 — st.개입커서 를 전진시킨다.
pub async fn update(conf: &Value, cursor: &mut Option<Value>, roster: &Roster) -> anyhow::Result<Update> {
    let since = cursor.as_ref().filter(|v| js::truthy(v)).map(js::to_str);
    let raw = server::interventions(conf, since.as_deref()).await?;
    let name_of = |no: Option<&Value>| -> String {
        let s = match no { None | Some(Value::Null) => String::new(), Some(v) => js::to_str(v) };
        match roster.find(&s).item { Some(m) => js::tpl(m, "이름"), None => "(명부에 없음)".into() }
    };
    let rows: Vec<Value> = raw.iter().map(|r| {
        let mut o = serde_json::Map::new();
        let cp = |o: &mut serde_json::Map<String, Value>, k: &str| { if let Some(v) = r.get(k) { o.insert(k.into(), v.clone()); } };
        cp(&mut o, "결석일"); cp(&mut o, "수업명"); cp(&mut o, "수업ID"); cp(&mut o, "회원번호");
        o.insert("이름".into(), json!(name_of(r.get("회원번호"))));
        cp(&mut o, "조치");
        o.insert("기록시각".into(), r.get("기록시각").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("")));
        o.insert("수정시각".into(), r.get("수정시각").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("")));
        o.insert("삭제".into(), r.get("삭제").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("")));
        cp(&mut o, "개입ID");
        Value::Object(o)
    }).collect();
    let keep_days = js::num_or(js::path(conf, &["폴더"]).unwrap_or(&Value::Null), "보존일수", 400.0);
    let limit = js::kst_date(js::now_ms() - (keep_days * 86_400_000.0) as i64);
    let cursor_new = rows.iter().fold(String::new(), |a, r| {
        let m = js::to_str(&r["수정시각"]);
        if js::js_cmp(&m, &a).is_gt() { m } else { a }
    });
    let mut keep = |r: &Value| !js::truthy_k(r, "결석일") || !js::js_cmp(&js::to_str(&r["결석일"]), &limit).is_lt();
    let all = store::merge_write(&store::at(conf, "개입기록.csv"), &COLS, rows.clone(),
        &|r: &Value| js::tpl(r, "개입ID"), Some(&order), None, Some(&mut keep)).await?;
    if !cursor_new.is_empty() { *cursor = Some(Value::String(cursor_new)); }
    let today = js::kst_today();
    let set = all.iter().filter(|r| js::tpl(r, "결석일") == today && js::s_or(r, "삭제") != "Y").map(key).collect();
    Ok(Update { all, set })
}

/// 개입요약 — 발송키 → {조치, 기록시각}
pub fn summary(all: &[Value], date: &str) -> HashMap<String, Value> {
    let mut out: HashMap<String, Value> = HashMap::new();
    for r in all {
        if js::tpl(r, "결석일") != date || js::s_or(r, "삭제") == "Y" { continue; }
        let k = key(r);
        let newer = match out.get(&k) { None => true, Some(p) => js::js_cmp(&js::tpl(r, "기록시각"), &js::tpl(p, "기록시각")).is_gt() };
        if newer {
            let mut o = serde_json::Map::new();
            o.insert("조치".into(), r.get("조치").cloned().unwrap_or(Value::Null));
            if r.get("조치").is_none() { o.shift_remove("조치"); }
            o.insert("기록시각".into(), r.get("기록시각").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("")));
            out.insert(k, Value::Object(o));
        }
    }
    out
}

const MEMO_COLS: [&str; 7] = ["적은시각", "결석일", "수업명", "회원번호", "이름", "메모", "적은사람"];
pub const MEMO_MAX: usize = 200;

/// 메모적기
pub async fn write_memo(conf: &Value, b: &Value) -> anyhow::Result<Value> {
    let body = js::s_truthy(b, "메모").trim().to_string();
    if body.is_empty() { bail!("메모가 비어 있습니다."); }
    let n = body.encode_utf16().count();
    if n > MEMO_MAX { bail!("메모는 {}자까지 적을 수 있습니다(지금 {}자).", MEMO_MAX, n); }
    if !js::truthy_k(b, "회원번호") { bail!("회원번호가 없어 메모를 적을 수 없습니다."); }
    let date = { let d = js::s_truthy(b, "결석일"); if d.is_empty() { js::kst_today() } else { d } };
    let row = json!({
        "적은시각": js::now_iso(), "결석일": date, "수업명": js::s_truthy(b, "수업명"),
        "회원번호": js::to_str(&b["회원번호"]), "이름": js::s_truthy(b, "이름"), "메모": body, "적은사람": js::s_truthy(b, "적은사람"),
    });
    store::append_csv(&store::at(conf, "연락메모.csv"), &MEMO_COLS, std::slice::from_ref(&row)).await?;
    Ok(row)
}
