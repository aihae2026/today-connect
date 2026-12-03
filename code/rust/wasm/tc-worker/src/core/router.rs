//! index.js — 라우팅·CORS·IP 고정 응답 고정·/api/me·네이버 로그인·/api/health.
//! W1 모듈 라우트를 JS 판 등록 순서대로 먼저 보고, 맞지 않으면 `crate::domain::route`(W2)로 넘긴다.
use crate::common::{json_resp, no_store, text_resp, Ctx, Fail, Row};
use crate::core::{auth, control, iplock};
use serde_json::{json, Value};
use worker::{Env, Method, Request, Response, Result};

/// 핸들러 결과를 응답으로 — `Err(Fail)` 중 잡히지 않은 예외(__THROW__)는 Hono 기본 onError 처럼 500 text.
pub fn finish(r: std::result::Result<Response, Fail>) -> Result<Response> {
    match r {
        Ok(x) => Ok(x),
        Err(f) if f.is_throw() => { worker::console_error!("{}", f.error); text_resp("Internal Server Error", 500) }
        Err(f) => f.resp(),
    }
}
/// worker::Error → 500 text(Hono onError).
fn or_500(r: Result<Response>) -> Result<Response> {
    match r { Ok(x) => Ok(x), Err(e) => { worker::console_error!("{}", e); text_resp("Internal Server Error", 500) } }
}

fn cors_list(ctx: &Ctx) -> Vec<String> {
    ctx.var("CORS_ALLOWED_ORIGINS").split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
}

/// hono/cors 와 같은 헤더(Access-Control-Allow-Origin · Vary).
fn apply_cors(ctx: &Ctx, origin: &str, resp: Response) -> Result<Response> {
    let list = cors_list(ctx);
    let star = list.is_empty();
    let h = resp.headers().clone();
    let allow = if star { Some("*".to_string()) } else if list.iter().any(|o| o == origin) { Some(origin.to_string()) } else { None };
    if let Some(a) = allow { h.set("Access-Control-Allow-Origin", &a)?; }
    if !star {
        let v = h.get("Vary")?.unwrap_or_default();
        if v.is_empty() { h.set("Vary", "Origin")?; } else if !v.split(',').any(|x| x.trim().eq_ignore_ascii_case("origin")) { h.set("Vary", &format!("{v}, Origin"))?; }
    }
    Ok(resp.with_headers(h))
}

fn preflight(ctx: &Ctx, origin: &str) -> Result<Response> {
    let list = cors_list(ctx);
    let star = list.is_empty();
    let h = worker::Headers::new();
    if star { h.set("Access-Control-Allow-Origin", "*")?; } else if list.iter().any(|o| o == origin) { h.set("Access-Control-Allow-Origin", origin)?; }
    if !star { h.set("Vary", "Origin")?; }
    h.set("Access-Control-Max-Age", "86400")?;
    h.set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS")?;
    h.set("Access-Control-Allow-Headers", "Content-Type,Authorization")?;
    h.append("Vary", "Access-Control-Request-Headers")?;
    Ok(Response::empty()?.with_status(204).with_headers(h))
}

pub async fn handle(mut req: Request, env: Env) -> Result<Response> {
    let ctx = Ctx::new(env);
    let url = req.url()?;
    let path = url.path().to_string();
    let method = req.method();
    let api = path.starts_with("/api/") || path == "/api";
    let origin = crate::common::header(&req, "origin");
    if api && method == Method::Options { return preflight(&ctx, &origin); }

    let mut resp = or_500(dispatch(&mut req, &ctx, &method, &path).await)?;
    if api {
        /* IP 고정에 막힌 요청의 403 은 하나의 모양(403 IP_NOT_ALLOWED)으로 고정한다. */
        if resp.status_code() == 403 && ctx.blocked.get() { resp = iplock::blocked_response()?; }
        resp = apply_cors(&ctx, &origin, resp)?;
    }
    Ok(resp)
}

async fn dispatch(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Result<Response> {
    let get = *method == Method::Get || *method == Method::Head;
    if get && path == "/api/me" { return me(req, ctx).await; }
    if *method == Method::Post && path == "/api/auth/naver-login" { return naver_login(req, ctx).await; }
    if let Some(r) = crate::core::route_w1(req, ctx, method, path).await { return r; }
    if let Some(r) = crate::domain::route(req, ctx, method, path).await { return r; }
    if get && path == "/api/health" { return json_resp(&json!({ "ok": true, "at": crate::common::time::now_iso(), "version": env!("CARGO_PKG_VERSION") }), 200); } // version = rust/wasm/Cargo.toml 작업공간 판(= 루트 VERSION)
    text_resp("404 Not Found", 404)
}

async fn me(req: &mut Request, ctx: &Ctx) -> Result<Response> {
    let u = match auth::require_user(ctx, req).await { Ok(u) => u, Err(f) => return finish(Err(f)) };
    control::audit_login(ctx, &u.email, &u.provider, &u.mode, u.via.as_deref(), u.is_dev, u.inst_domain().as_deref()).await;
    no_store(json_resp(&json!({
        "ok": true, "email": u.email, "name": u.name, "mode": u.mode, "isDev": u.is_dev,
        "isAdmin": u.mode == control::MODE_ADMIN, "needsSetup": u.needs_setup,
        "institution": control::public_institution(u.institution.as_ref()),
    }), 200))
}

async fn fetch_json(url: &str, auth: Option<&str>) -> std::result::Result<Value, String> {
    match auth { Some(a) => crate::common::global_fetch_json(url, &[("Authorization", a)]).await, None => crate::common::global_fetch_json(url, &[]).await }
}

fn enc(s: &str) -> String { url::form_urlencoded::byte_serialize(s.as_bytes()).collect() }

async fn naver_login(req: &mut Request, ctx: &Ctx) -> Result<Response> {
    let client_id = ctx.var("NAVER_CLIENT_ID");
    let secret = ctx.var("NAVER_CLIENT_SECRET");
    let mut missing = vec![];
    if client_id.is_empty() { missing.push("NAVER_CLIENT_ID"); }
    if secret.is_empty() { missing.push("NAVER_CLIENT_SECRET"); }
    if !missing.is_empty() {
        return json_resp(&json!({ "ok": false, "error": format!(
            "네이버 로그인이 아직 설정되지 않았습니다. 다른 방법으로 로그인하시거나 담당자에게 알려 주십시오. (서버에 {} 가 없습니다 — `npx wrangler secret put {}`)",
            missing.join(" · "), missing[0]) }), 500);
    }
    let Ok(body) = ctx.body_json(req).await else { return json_resp(&json!({ "ok": false, "error": "요청 본문을 읽지 못했습니다." }), 400) };
    let code = body.g("code").cloned().unwrap_or(Value::Null);
    let state = body.g("state").cloned().unwrap_or(Value::Null);
    if !crate::common::truthy(&code) { return json_resp(&json!({ "ok": false, "error": "code 가 없습니다." }), 400); }
    let mut q = format!("grant_type=authorization_code&client_id={}&client_secret={}&code={}", enc(&client_id), enc(&secret), enc(&crate::common::js_string(&code)));
    if crate::common::truthy(&state) { q.push_str(&format!("&state={}", enc(&crate::common::js_string(&state)))); }
    let tok = match fetch_json(&format!("https://nid.naver.com/oauth2.0/token?{q}"), None).await {
        Ok(v) => v,
        Err(e) => return json_resp(&json!({ "ok": false, "error": format!("네이버 토큰 교환 요청에 실패했습니다: {e}") }), 502),
    };
    if !tok.t("access_token") {
        let why = if tok.t("error_description") { tok.s("error_description") } else if tok.t("error") { tok.s("error") } else { "알 수 없음".into() };
        return json_resp(&json!({ "ok": false, "error": format!("네이버 토큰 교환에 실패했습니다: {why}") }), 401);
    }
    let prof = match fetch_json("https://openapi.naver.com/v1/nid/me", Some(&format!("Bearer {}", tok.s("access_token")))).await {
        Ok(v) => v,
        Err(e) => return json_resp(&json!({ "ok": false, "error": format!("네이버 프로필 조회에 실패했습니다: {e}") }), 502),
    };
    if prof.g("resultcode") != Some(&json!("00")) || !prof.t("response") {
        return json_resp(&json!({ "ok": false, "error": "네이버 프로필을 받지 못했습니다." }), 401);
    }
    let r = prof.v("response");
    let email = r.s("email").to_lowercase();
    let name = if r.t("name") { r.s("name") } else { r.s("nickname") };
    if email.is_empty() {
        return json_resp(&json!({ "ok": false, "error": "이메일 제공에 동의하지 않은 계정입니다. 네이버 로그인 동의항목에서 이메일을 필수로 열어 주십시오." }), 403);
    }
    let access = match control::resolve_access(ctx, &email, "naver", None).await { Ok(a) => a, Err(f) => return finish(Err(f)) };
    if let Some(inst) = &access.institution {
        if !iplock::is_ip_exempt(ctx, access.is_dev, &access.mode, &email) {
            if let Some(b) = iplock::ip_gate(ctx, req, inst, "naver", &email, &inst.s("domain")).await { return json_resp(&b.object(), 403); }
        }
    }
    let dom = access.institution.as_ref().and_then(|i| i.so("domain"));
    control::audit_login(ctx, &email, "naver", &access.mode, access.via.as_deref(), access.is_dev, dom.as_deref()).await;
    let token = auth::issue_session_token(ctx, &email, &name, "naver").await;
    no_store(json_resp(&json!({
        "ok": true, "email": email, "name": name, "accessToken": token, "sessionIssued": token.is_some(),
        "mode": access.mode, "isDev": access.is_dev, "isAdmin": access.mode == control::MODE_ADMIN,
        "needsSetup": access.needs_setup, "institution": control::public_institution(access.institution.as_ref()),
    }), 200))
}
