//! policy.js — 문자 발송 규칙(sms_policy)·문구 템플릿 · PC 용 /api/export/sms-policy.
use crate::args;
use crate::common::{field, has_key, js_len, json_resp, no_store, Ctx, Fail, Row, D1};
use crate::core::router::finish;
use crate::core::{auth, db::db_for};
use crate::domain::pc_outbox::NOW;
use serde_json::{json, Map, Value};
use worker::{Method, Request, Response, Result};

type H = std::result::Result<Response, Fail>;
fn w(r: Result<Response>) -> H { r.map_err(|e| Fail::internal(e.to_string())) }
fn bad(st: u16, msg: impl Into<String>) -> H { w(json_resp(&json!({ "ok": false, "error": msg.into() }), st)) }

fn limits(k: &str) -> (i64, i64) {
    match k { "delay_min" => (60, 1440), "daily_max" => (1, 500), "quiet_from" | "quiet_to" => (0, 23), _ => (5, 200) }
}
const TPL_NAME_MAX: usize = 40;
const TPL_MAX: usize = 20;
const COLS: &str = "auto_on, delay_min, quiet_from, quiet_to, daily_max, tpl_absence, staff_push_on, updated_at, updated_by";

fn policy_default() -> Map<String, Value> {
    json!({ "auto_on": 0, "delay_min": 90, "quiet_from": 21, "quiet_to": 8, "daily_max": 50,
        "tpl_absence": "{이름} 님, 오늘 {수업} 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.", "staff_push_on": 0 }).as_object().cloned().unwrap()
}

/// readPolicy(db) — 표가 없어도 기본값.
pub async fn read_policy(db: &D1) -> Value {
    let mut out = policy_default();
    match db.one(&format!("SELECT {COLS} FROM sms_policy WHERE id = 1"), &[]).await {
        Ok(Some(r)) => { if let Some(m) = r.as_object() { for (k, v) in m { out.insert(k.clone(), v.clone()); } } }
        Ok(None) => {}
        Err(e) => worker::console_error!("sms_policy 조회 실패: {}", e.0),
    }
    Value::Object(out)
}

fn as_int(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => { let f = n.as_f64()?; if crate::common::is_int(f) { Some(f as i64) } else { None } }
        Value::String(s) => { let t = s.trim(); let b = t.strip_prefix('-').unwrap_or(t); if !b.is_empty() && b.bytes().all(|c| c.is_ascii_digit()) { t.parse::<f64>().ok().map(|f| f as i64) } else { None } }
        _ => None,
    }
}
fn as_bool(v: &Value) -> Option<bool> {
    match v { Value::Bool(b) => Some(*b), Value::Number(n) if n.as_f64() == Some(1.0) => Some(true), Value::Number(n) if n.as_f64() == Some(0.0) => Some(false), _ => None }
}

/// validatePolicy(body) → patch
pub fn validate_policy(body: &Value) -> std::result::Result<Map<String, Value>, String> {
    let allowed = ["auto_on", "delay_min", "quiet_from", "quiet_to", "daily_max", "tpl_absence", "staff_push_on"];
    let empty = Map::new();
    let m = body.as_object().unwrap_or(&empty);
    for k in m.keys() { if !allowed.contains(&k.as_str()) { return Err(format!("본문에 넣을 수 없는 항목입니다: {k}")); } }
    let mut out = Map::new();
    for k in ["auto_on", "staff_push_on"] {
        if let Some(v) = m.get(k) { let Some(b) = as_bool(v) else { return Err(format!("{k} 는 true/false 여야 합니다.")) }; out.insert(k.into(), json!(if b { 1 } else { 0 })); }
    }
    for k in ["delay_min", "daily_max", "quiet_from", "quiet_to"] {
        if let Some(v) = m.get(k) {
            let (lo, hi) = limits(k);
            match as_int(v) { Some(n) if n >= lo && n <= hi => { out.insert(k.into(), json!(n)); }
                _ => return Err(format!("{k} 는 {lo}~{hi} 사이의 정수여야 합니다(받은 값: {}).", crate::domain::pure::js::stringify(v))) }
        }
    }
    if let Some(v) = m.get("tpl_absence") {
        let s = if v.is_null() { String::new() } else { crate::common::js_string(v) }.trim().to_string();
        let (lo, hi) = limits("tpl_len");
        let n = js_len(&s) as i64;
        if n < lo || n > hi { return Err(format!("문구는 {lo}~{hi}자여야 합니다(받은 길이 {n}).")); }
        out.insert("tpl_absence".into(), json!(s));
    }
    if out.is_empty() { return Err("바꿀 값이 없습니다.".into()); }
    Ok(out)
}

pub async fn route(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Option<Result<Response>> {
    let get = *method == Method::Get || *method == Method::Head;
    let put = *method == Method::Put;
    let r: H = match path {
        "/api/sms/policy" if get => get_policy(req, ctx).await,
        "/api/sms/policy" if put => put_policy(req, ctx).await,
        "/api/sms/templates" if get => get_tpl(req, ctx).await,
        "/api/sms/templates" if put => put_tpl(req, ctx).await,
        "/api/export/sms-policy" if get => export_policy(req, ctx).await,
        _ => return None,
    };
    Some(finish(r))
}

async fn gate(req: &mut Request, ctx: &Ctx) -> std::result::Result<(D1, String), Fail> {
    let u = auth::require_admin(ctx, req).await?;
    let t = auth::require_inst_u(ctx, &u)?;
    Ok((db_for(ctx, Some(t.inst_id as f64), Some(&t.slug))?.db, u.email))
}

async fn get_policy(req: &mut Request, ctx: &Ctx) -> H {
    let (db, _) = gate(req, ctx).await?;
    let policy = read_policy(&db).await;
    let mut auto = match db.one("SELECT auto_on, local_stop, last_at, sent_today, reason, updated_at FROM auto_status WHERE id = 1", &[]).await {
        Ok(r) => r, Err(e) => { worker::console_error!("auto_status 조회 실패: {}", e.0); None }
    };
    if let Some(a) = auto.as_mut() {
        let reason = a.g("reason").and_then(|v| v.as_str()).map(String::from);
        let (r, missed) = crate::domain::pure::auto_missed::split_reason(reason.as_deref());
        if let Some(m) = a.as_object_mut() {
            m.insert("reason".into(), json!(r));
            m.insert("미발송".into(), missed.map(|x| x.to_json()).unwrap_or(Value::Null));
        }
    }
    w(no_store(json_resp(&json!({ "ok": true, "policy": policy, "auto": auto }), 200)))
}

async fn put_policy(req: &mut Request, ctx: &Ctx) -> H {
    let (db, email) = gate(req, ctx).await?;
    let Ok(body) = ctx.body_json(req).await else { return bad(400, "JSON 본문을 읽을 수 없습니다.") };
    let patch = match validate_policy(&body) { Ok(p) => p, Err(e) => return bad(400, e) };
    let cur = read_policy(&db).await;
    let mut next = cur.as_object().cloned().unwrap_or_default();
    for (k, v) in patch { next.insert(k, v); }
    let n = Value::Object(next);
    if let Err(e) = db.run(&format!("INSERT INTO sms_policy (id, auto_on, delay_min, quiet_from, quiet_to, daily_max,
                                 tpl_absence, staff_push_on, updated_at, updated_by)
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, {NOW}, ?8)
         ON CONFLICT(id) DO UPDATE SET
           auto_on = excluded.auto_on, delay_min = excluded.delay_min,
           quiet_from = excluded.quiet_from, quiet_to = excluded.quiet_to,
           daily_max = excluded.daily_max, tpl_absence = excluded.tpl_absence,
           staff_push_on = excluded.staff_push_on,
           updated_at = excluded.updated_at, updated_by = excluded.updated_by"),
        &[n.v("auto_on"), n.v("delay_min"), n.v("quiet_from"), n.v("quiet_to"), n.v("daily_max"), n.v("tpl_absence"), n.v("staff_push_on"), json!(email)]).await {
        worker::console_error!("sms_policy 저장 실패: {}", e.0);
        return bad(500, "발송 규칙을 저장하지 못했습니다.");
    }
    w(no_store(json_resp(&json!({ "ok": true, "policy": read_policy(&db).await }), 200)))
}

async fn get_tpl(req: &mut Request, ctx: &Ctx) -> H {
    let (db, _) = gate(req, ctx).await?;
    let rows = match db.all("SELECT id, name, body, sort FROM sms_templates ORDER BY sort, id", &[]).await {
        Ok(r) => r, Err(e) => { worker::console_error!("sms_templates 조회 실패: {}", e.0); vec![] }
    };
    w(no_store(json_resp(&json!({ "ok": true, "templates": rows }), 200)))
}

async fn put_tpl(req: &mut Request, ctx: &Ctx) -> H {
    let (db, _) = gate(req, ctx).await?;
    let Ok(body) = ctx.body_json(req).await else { return bad(400, "JSON 본문을 읽을 수 없습니다.") };
    let Some(list) = field(&body, "templates").as_array().cloned() else { return bad(400, "templates 는 배열이어야 합니다.") };
    if list.len() > TPL_MAX { return bad(400, format!("템플릿은 {TPL_MAX}개까지입니다(받은 값 {}개).", list.len())); }
    let mut rows = vec![];
    for (i, t) in list.iter().enumerate() {
        if let Some(m) = t.as_object() { for k in m.keys() { if !["name", "body", "sort", "id"].contains(&k.as_str()) {
            return bad(400, format!("{}번째 템플릿에 넣을 수 없는 항목이 있습니다: {k}", i + 1));
        } } }
        let s = |k: &str| { let v = field(t, k); if v.is_null() { String::new() } else { crate::common::js_string(&v) }.trim().to_string() };
        let (name, body) = (s("name"), s("body"));
        let (lo, hi) = limits("tpl_len");
        if name.is_empty() || js_len(&name) > TPL_NAME_MAX { return bad(400, format!("{}번째 템플릿의 이름은 1~{TPL_NAME_MAX}자여야 합니다.", i + 1)); }
        let bl = js_len(&body) as i64;
        if bl < lo || bl > hi { return bad(400, format!("{}번째 템플릿의 문구는 {lo}~{hi}자여야 합니다.", i + 1)); }
        rows.push((name, body, as_int(&field(t, "sort")).unwrap_or(i as i64)));
    }
    let r = async {
        let mut st = vec![db.stmt("DELETE FROM sms_templates", &[])?];
        for (n, b, s) in &rows { st.push(db.stmt(&format!("INSERT INTO sms_templates (name, body, sort, updated_at) VALUES (?1, ?2, ?3, {NOW})"), args![n, b, s])?); }
        db.batch(st).await
    }.await;
    if let Err(e) = r { worker::console_error!("sms_templates 저장 실패: {}", e.0); return bad(500, "문구 템플릿을 저장하지 못했습니다."); }
    let all = db.all("SELECT id, name, body, sort FROM sms_templates ORDER BY sort, id", &[]).await?;
    w(no_store(json_resp(&json!({ "ok": true, "templates": all }), 200)))
}

async fn export_policy(req: &mut Request, ctx: &Ctx) -> H {
    let k = crate::domain::synckey::require_sync_key(ctx, req).await?;
    let db = db_for(ctx, Some(k.inst_id as f64), Some(&k.slug))?.db;
    let p = read_policy(&db).await;
    let _ = has_key;
    w(no_store(json_resp(&json!({
        "ok": true,
        "정책": {
            "자동발송": { "사용": p.t("auto_on"), "지연분": p.v("delay_min"), "하루최대": p.v("daily_max") },
            "발송금지시간": { "시작": p.v("quiet_from"), "끝": p.v("quiet_to") },
            "기본문구": p.v("tpl_absence"),
        },
        "갱신시각": if p.t("updated_at") { p.v("updated_at") } else { Value::Null },
    }), 200)))
}
