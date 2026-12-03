//! push.js — 직원 웹 푸시(VAPID, 본문 없는 깨우기 신호). 서명·열쇠 해석은 pure::vapid.
use super::pure::vapid;
use super::util::{err, fail, js_fetch, ok_ns, resp_status, resp_text};
use crate::common::{time, Ctx, D1};
use crate::core::{auth, db::db_for};
use crate::common::wcrypto as wc;
use wasm_bindgen::JsValue;
use serde_json::{json, Value};

const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const MAX_ENDPOINT: usize = 1024;
const MAX_SUBS: i64 = 30;

/// signingKey(env) — crypto.subtle.importKey("jwk", {...JSON.parse(raw), key_ops:["sign"], ext:true}, ECDSA P-256).
/// 오류 문구는 JS 판과 같다(가져오기 실패 사유는 런타임 WebCrypto 의 message).
async fn signing_key(ctx: &Ctx) -> Result<JsValue, String> {
    let raw = ctx.var("VAPID_PRIVATE_JWK");
    if raw.is_empty() {
        return Err(vapid::ERR_NO_KEY.into());
    }
    let Ok(parsed) = js_sys::JSON::parse(&raw) else { return Err(vapid::ERR_NOT_JSON.into()) };
    // { ...jwk, key_ops: ["sign"], ext: true }
    let o = js_sys::Object::new();
    if parsed.is_object() || parsed.is_string() {
        js_sys::Object::assign(&o, &js_sys::Object::from(parsed));
    }
    let _ = js_sys::Reflect::set(&o, &"key_ops".into(), &js_sys::Array::of1(&"sign".into()));
    let _ = js_sys::Reflect::set(&o, &"ext".into(), &JsValue::TRUE);
    let jwk = js_sys::JSON::stringify(&o).ok().and_then(|s| s.as_string()).unwrap_or_default();
    wc::ecdsa_p256_key(&jwk).await.map_err(|m| format!("푸시 서명 열쇠를 읽지 못했습니다: {m}"))
}

/// vapidHeader(env, key, endpoint) — 서명은 crypto.subtle.sign(ECDSA P-256/SHA-256).
async fn vapid_header(ctx: &Ctx, key: &JsValue, endpoint: &str) -> Result<String, String> {
    let sub = ctx.var("VAPID_SUBJECT");
    let pk = ctx.binding("VAPID_PUBLIC_KEY").map(|_| ctx.var("VAPID_PUBLIC_KEY"));
    let data = vapid::vapid_signing_input(Some(&sub), endpoint, time::now_ms() as i64)?;
    let sig = wc::ecdsa_p256_sign(key, data.as_bytes()).await?;
    Ok(vapid::vapid_compose(&data, &sig, pk.as_deref()))
}

pub struct PushResult {
    pub ok: bool,
    pub gone: bool,
    pub error: String,
}

/// pushOne(env, key, endpoint)
pub async fn push_one(ctx: &Ctx, key: &JsValue, endpoint: &str) -> PushResult {
    let auth_h = match vapid_header(ctx, key, endpoint).await {
        Ok(h) => h,
        Err(e) => return PushResult { ok: false, gone: false, error: format!("푸시 서명 실패: {e}") },
    };
    let headers = [
        ("Authorization", auth_h),
        ("TTL", vapid::TTL.to_string()),
        ("Content-Length", "0".to_string()),
        ("Urgency", "high".to_string()),
    ];
    let res = match js_fetch(endpoint, "POST", &headers, None, 10000).await {
        Ok(r) => r,
        Err(e) => return PushResult { ok: false, gone: false, error: format!("푸시 요청 실패(네트워크): {e}") },
    };
    let st = resp_status(&res);
    if st == 201 || st == 200 || st == 202 {
        return PushResult { ok: true, gone: false, error: String::new() };
    }
    let gone = st == 404 || st == 410;
    let body = resp_text(&res).await.unwrap_or_default();
    PushResult { ok: false, gone, error: format!("푸시 실패 (HTTP {st}) {}", super::pure::auto_missed::js_slice_to(&body, 200)) }
}

async fn notify_inner(ctx: &Ctx, db: &D1, class_id: &Value, session_date: &str) -> Result<Value, crate::common::DbErr> {
    let policy = db.one("SELECT staff_push_on FROM sms_policy WHERE id = 1", &[]).await?;
    if !policy.as_ref().map(|p| crate::common::truthy(&p["staff_push_on"])).unwrap_or(false) {
        return Ok(json!({ "sent": 0, "reason": "직원 알림이 꺼져 있습니다." }));
    }
    let list = db
        .all(
            "SELECT e.member_no AS member_no
         FROM attendance a
         JOIN enrollments e ON e.id = a.enrollment_id
    LEFT JOIN absence_notices an
           ON an.class_id = e.class_id AND an.member_no = e.member_no AND an.session_date = a.session_date
        WHERE e.class_id = ?1 AND a.session_date = ?2 AND a.status = '결석' AND an.id IS NULL",
            &[class_id.clone(), json!(session_date)],
        )
        .await?;
    if list.is_empty() {
        return Ok(json!({ "sent": 0, "reason": "이 회차에 결석이 없습니다." }));
    }
    let nos: Vec<String> = list.iter().map(|r| crate::common::js_string(&r["member_no"])).collect();
    let key = wc::sha256_hex(vapid::absent_key_src(&nos).as_bytes()).await;
    let prev = db.one("SELECT absent_key FROM staff_notified WHERE class_id = ?1 AND session_date = ?2", &[class_id.clone(), json!(session_date)]).await?;
    if prev.as_ref().and_then(|p| p["absent_key"].as_str()) == Some(key.as_str()) {
        return Ok(json!({ "sent": 0, "reason": "직전과 같은 결석 명단이라 보내지 않았습니다." }));
    }
    let subs = db.all("SELECT endpoint FROM push_subscriptions ORDER BY created_at", &[]).await?;
    if subs.is_empty() {
        return Ok(json!({ "sent": 0, "reason": "알림을 받기로 한 기기가 없습니다." }));
    }
    let k = match signing_key(ctx).await {
        Ok(k) => k,
        Err(e) => {
            worker::console_error!("푸시 알림: {}", e);
            return Ok(json!({ "sent": 0, "reason": e }));
        }
    };
    let mut sent = 0;
    let mut dead: Vec<String> = vec![];
    for s in &subs {
        let ep = crate::common::js_string(&s["endpoint"]);
        let r = push_one(ctx, &k, &ep).await;
        if r.ok {
            sent += 1;
            continue;
        }
        if r.gone {
            dead.push(ep);
        } else {
            worker::console_error!("푸시 한 건 실패: {}", vapid::mask_endpoints(&r.error));
        }
    }
    if !dead.is_empty() {
        let mut stmts = vec![];
        let mut bad = None;
        for e in &dead {
            match db.stmt("DELETE FROM push_subscriptions WHERE endpoint = ?1", &[json!(e)]) {
                Ok(s) => stmts.push(s),
                Err(e) => bad = Some(e),
            }
        }
        let r = match bad {
            Some(e) => Err(e),
            None => db.batch(stmts).await.map(|_| ()),
        };
        if let Err(e) = r {
            worker::console_error!("죽은 구독 정리 실패(무시): {}", e.0);
        }
    }
    if sent > 0 {
        db.run(
            &format!(
                "INSERT INTO staff_notified (class_id, session_date, absent_key, sent_at)
         VALUES (?1, ?2, ?3, {NOW})
         ON CONFLICT(class_id, session_date) DO UPDATE SET
           absent_key = excluded.absent_key, sent_at = excluded.sent_at"
            ),
            &[class_id.clone(), json!(session_date), json!(key)],
        )
        .await?;
    }
    Ok(json!({ "sent": sent, "dead": dead.len() }))
}

/// notifyStaffAbsence(env, db, {classId, sessionDate}) — 실패해도 던지지 않는다.
pub async fn notify_staff_absence(ctx: &Ctx, db: &D1, class_id: &Value, session_date: &str) -> Value {
    match notify_inner(ctx, db, class_id, session_date).await {
        Ok(v) => v,
        Err(e) => {
            worker::console_error!("직원 푸시 알림 실패: {}", e.0);
            json!({ "sent": 0, "reason": "알림 발송에 실패했습니다." })
        }
    }
}

struct Gate {
    db: D1,
    email: String,
}
async fn gate(ctx: &Ctx, req: &worker::Request) -> Result<Gate, worker::Result<worker::Response>> {
    let u = auth::require_admin(ctx, req).await.map_err(|e| fail(&e))?;
    let t = auth::require_inst_u(ctx, &u).map_err(|e| fail(&e))?;
    let d = db_for(ctx, Some(t.inst_id as f64), Some(&t.slug)).map_err(|e| fail(&e))?;
    Ok(Gate { db: d.db, email: u.email })
}

pub async fn route(req: &mut worker::Request, ctx: &Ctx, method: &worker::Method, path: &str) -> Option<worker::Result<worker::Response>> {
    use worker::Method::*;
    let r = match (method, path) {
        (Get, "/api/push/config") => config(req, ctx).await,
        (Post, "/api/push/subscribe") => subscribe(req, ctx).await,
        (Post, "/api/push/unsubscribe") => unsubscribe(req, ctx).await,
        (Post, "/api/push/test") => test(req, ctx).await,
        _ => return None,
    };
    Some(r)
}

async fn config(req: &mut worker::Request, ctx: &Ctx) -> worker::Result<worker::Response> {
    let g = match gate(ctx, req).await {
        Ok(g) => g,
        Err(r) => return r,
    };
    let mut total = 0usize;
    let mut mine: Vec<Value> = vec![];
    match g.db.all("SELECT endpoint, label, email, created_at FROM push_subscriptions ORDER BY created_at", &[]).await {
        Ok(rows) => {
            total = rows.len();
            let me = g.email.to_lowercase();
            mine = rows
                .iter()
                .filter(|r| crate::common::s_or(r.get("email")).to_lowercase() == me)
                .map(|r| json!({ "label": crate::common::s_or(r.get("label")), "createdAt": r.get("created_at").cloned().unwrap_or(Value::Null) }))
                .collect();
        }
        Err(e) => worker::console_error!("push_subscriptions 조회 실패: {}", e.0),
    }
    let pk = ctx.var("VAPID_PUBLIC_KEY");
    let ready = !pk.is_empty() && !ctx.var("VAPID_PRIVATE_JWK").is_empty();
    ok_ns(&json!({ "ok": true, "publicKey": pk, "ready": ready, "total": total, "mine": mine }), 200)
}

async fn subscribe(req: &mut worker::Request, ctx: &Ctx) -> worker::Result<worker::Response> {
    let g = match gate(ctx, req).await {
        Ok(g) => g,
        Err(r) => return r,
    };
    let Ok(body) = ctx.body_json(req).await else { return err(400, "JSON 본문을 읽을 수 없습니다.") };
    if let Some(o) = body.as_object() {
        for k in o.keys() {
            if k != "endpoint" && k != "label" {
                return err(400, format!("본문에 넣을 수 없는 항목입니다: {k}"));
            }
        }
    } else if let Some(a) = body.as_array() {
        // Object.keys(배열) = 인덱스
        if !a.is_empty() {
            return err(400, "본문에 넣을 수 없는 항목입니다: 0");
        }
    } else if let Some(s) = body.as_str() {
        if !s.is_empty() {
            return err(400, "본문에 넣을 수 없는 항목입니다: 0");
        }
    }
    let endpoint = super::pure::secretbox::js_trim(&crate::common::s_or(body.get("endpoint"))).to_string();
    if endpoint.is_empty() || endpoint.encode_utf16().count() > MAX_ENDPOINT {
        return err(400, "구독 주소(endpoint)가 없거나 너무 깁니다.");
    }
    let https = url::Url::parse(&endpoint).map(|u| u.scheme() == "https").unwrap_or(false);
    if !https {
        return err(400, "구독 주소는 https 여야 합니다.");
    }
    let label = super::pure::auto_missed::js_slice_to(super::pure::secretbox::js_trim(&crate::common::s_or(body.get("label"))), 40);
    let r: Result<Option<worker::Result<worker::Response>>, crate::common::DbErr> = async {
        let n = g.db.one("SELECT count(*) AS n FROM push_subscriptions", &[]).await?;
        let already = g.db.one("SELECT 1 AS x FROM push_subscriptions WHERE endpoint = ?1", &[json!(endpoint)]).await?;
        let cnt = n.as_ref().map(|r| crate::common::js_number(r.get("n"))).unwrap_or(0.0);
        if already.is_none() && cnt >= MAX_SUBS as f64 {
            return Ok(Some(err(400, format!("알림 받는 기기는 {MAX_SUBS}대까지입니다. 쓰지 않는 기기를 먼저 지워 주십시오."))));
        }
        g.db.run(
            &format!(
                "INSERT INTO push_subscriptions (endpoint, label, email, created_at) VALUES (?1, ?2, ?3, {NOW})
         ON CONFLICT(endpoint) DO UPDATE SET label = excluded.label, email = excluded.email"
            ),
            &[json!(endpoint), if label.is_empty() { Value::Null } else { json!(label) }, json!(g.email)],
        )
        .await?;
        Ok(None)
    }
    .await;
    match r {
        Ok(Some(resp)) => resp,
        Ok(None) => ok_ns(&json!({ "ok": true }), 200),
        Err(e) => {
            worker::console_error!("push_subscriptions 저장 실패: {}", e.0);
            err(500, "알림 등록을 저장하지 못했습니다.")
        }
    }
}

async fn unsubscribe(req: &mut worker::Request, ctx: &Ctx) -> worker::Result<worker::Response> {
    let g = match gate(ctx, req).await {
        Ok(g) => g,
        Err(r) => return r,
    };
    let Ok(body) = ctx.body_json(req).await else { return err(400, "JSON 본문을 읽을 수 없습니다.") };
    let endpoint = super::pure::secretbox::js_trim(&crate::common::s_or(body.get("endpoint"))).to_string();
    if endpoint.is_empty() {
        return err(400, "구독 주소(endpoint)가 필요합니다.");
    }
    if let Err(e) = g.db.run("DELETE FROM push_subscriptions WHERE endpoint = ?1", &[json!(endpoint)]).await {
        worker::console_error!("push_subscriptions 삭제 실패: {}", e.0);
        return err(500, "알림 해제를 저장하지 못했습니다.");
    }
    ok_ns(&json!({ "ok": true }), 200)
}

async fn test(req: &mut worker::Request, ctx: &Ctx) -> worker::Result<worker::Response> {
    let g = match gate(ctx, req).await {
        Ok(g) => g,
        Err(r) => return r,
    };
    let Ok(body) = ctx.body_json(req).await else { return err(400, "JSON 본문을 읽을 수 없습니다.") };
    let endpoint = super::pure::secretbox::js_trim(&crate::common::s_or(body.get("endpoint"))).to_string();
    if endpoint.is_empty() {
        return err(400, "구독 주소(endpoint)가 필요합니다.");
    }
    let k = match signing_key(ctx).await {
        Ok(k) => k,
        Err(e) => return err(500, e),
    };
    let r = push_one(ctx, &k, &endpoint).await;
    if !r.ok {
        if r.gone {
            let _ = g.db.run("DELETE FROM push_subscriptions WHERE endpoint = ?1", &[json!(endpoint)]).await;
            return err(410, "이 기기의 알림 등록이 만료되었습니다. [알림 받기]를 다시 눌러 주십시오.");
        }
        return err(502, vapid::mask_endpoints(&r.error));
    }
    ok_ns(&json!({ "ok": true }), 200)
}
