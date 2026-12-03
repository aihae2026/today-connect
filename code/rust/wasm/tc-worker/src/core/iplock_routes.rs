//! iplock-routes.js — GET/PUT /api/admin/ip-lock (기관 관리자).
use crate::common::{json_resp, no_store, Ctx, Fail};
use crate::core::router::finish;
use crate::core::{auth, control, iplock as L};
use serde_json::{json, Value};
use worker::{Method, Request, Response, Result};

type H = std::result::Result<Response, Fail>;
fn w(r: Result<Response>) -> H { r.map_err(|e| Fail::internal(e.to_string())) }

fn view(ctx: &Ctx, req: &Request, row: Option<&Value>, available: bool) -> serde_json::Map<String, Value> {
    let p = L::policy_from_row(row);
    let ip = L::client_ip(ctx, req);
    let parsed = ip.as_deref().and_then(L::parse_ip);
    let v = json!({
        "ok": true, "available": available,
        "enabled": if available { p.on } else { false },
        "allow": if available { p.allow.clone() } else { vec![] },
        "changedAt": p.changed_at, "changedBy": p.changed_by,
        "currentIp": ip, "currentIpVersion": parsed.map(|p| p.v),
        "currentAllowed": if available { json!(L::ip_in_list(ip.as_deref(), &p.allow)) } else { Value::Null },
        "suggestion": L::suggest_entry(ip.as_deref()),
        "max": L::IP_ALLOW_MAX,
    });
    v.as_object().cloned().unwrap()
}

pub async fn route(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Option<Result<Response>> {
    if path != "/api/admin/ip-lock" { return None; }
    let r: H = if *method == Method::Get || *method == Method::Head { get(req, ctx).await } else if *method == Method::Put { put(req, ctx).await } else { return None };
    Some(finish(r))
}

async fn admin(req: &mut Request, ctx: &Ctx) -> std::result::Result<auth::User, H> {
    let u = match auth::require_admin(ctx, req).await { Ok(u) => u, Err(f) => return Err(if f.is_throw() { Err(f) } else { w(f.resp_ec()) }) };
    if let Err(f) = auth::require_inst_u(ctx, &u) { return Err(w(f.resp())); }
    Ok(u)
}

async fn get(req: &mut Request, ctx: &Ctx) -> H {
    let u = match admin(req, ctx).await { Ok(u) => u, Err(r) => return r };
    let available = control::has_ip_lock_columns(ctx, None, true).await?;
    w(no_store(json_resp(&Value::Object(view(ctx, req, u.institution.as_ref(), available)), 200)))
}

async fn put(req: &mut Request, ctx: &Ctx) -> H {
    let u = match admin(req, ctx).await { Ok(u) => u, Err(r) => return r };
    let inst_id = u.inst_id.unwrap_or(0);
    let Ok(body) = ctx.body_json(req).await else { return w(json_resp(&json!({ "ok": false, "error": "요청 본문을 읽지 못했습니다." }), 400)) };
    let enabled = match body.as_object().and_then(|m| m.get("enabled")) { Some(Value::Bool(b)) => *b, _ => {
        return w(json_resp(&json!({ "ok": false, "code": "IP_LOCK_BAD_REQUEST", "error": "enabled(켜기/끄기) 값이 없습니다." }), 400));
    } };
    let allow = body.as_object().and_then(|m| m.get("allow")).cloned().unwrap_or(json!([]));
    let list = match L::normalize_allow_list(&allow) { Ok(l) => l, Err(f) => return w(json_resp(&json!({ "ok": false, "code": f.code, "error": f.error }), f.status)) };
    if enabled && list.is_empty() {
        return w(json_resp(&json!({ "ok": false, "code": "IP_LOCK_EMPTY",
            "error": "허용 주소가 하나도 없으면 켤 수 없습니다 — 켜는 순간 관리자 말고는 아무도 들어올 수 없게 됩니다. [지금 접속한 주소 추가] 로 기관 WiFi 주소를 먼저 넣어 주세요." }), 400));
    }
    let inst = match control::save_ip_lock(ctx, &u.email, inst_id, enabled, &list).await {
        Ok(i) => i,
        Err(f) if f.is_throw() => return Err(f),
        Err(f) => return w(json_resp(&json!({ "ok": false, "code": f.code, "error": f.error }), f.status)),
    };
    let mut out = view(ctx, req, inst.as_ref(), true);
    if out.get("enabled") == Some(&json!(true)) && out.get("currentAllowed") != Some(&json!(true)) {
        out.insert("warning".into(), json!("CURRENT_IP_NOT_LISTED"));
        out.insert("warningText".into(), json!("지금 접속한 주소가 허용 목록에 없습니다. 관리자인 당신은 계속 들어올 수 있지만, 이 WiFi 의 다른 직원·강사·원본 PC 는 막힙니다."));
    }
    w(no_store(json_resp(&Value::Object(out), 200)))
}
