//! institutions.js — 기관(컨트롤 DB) 라우트: 공개 머리글·로고, 내 기관, 관리자·사용자 명단, 개발자용 기관 관리.
use crate::common::{json_resp, match_path, no_store, param, Ctx, Fail, Row, R};
use crate::core::{auth, control as C, iplock, tenant};
use crate::core::router::finish;
use base64::engine::{general_purpose::GeneralPurpose, DecodePaddingMode, GeneralPurposeConfig};
use base64::{alphabet, Engine};
use serde_json::{json, Map, Value};
use worker::{Method, Request, Response, Result};

type H = std::result::Result<Response, Fail>;
fn w(r: Result<Response>) -> H { r.map_err(|e| Fail::internal(e.to_string())) }

async fn read_json(ctx: &Ctx, req: &mut Request) -> R<Value> {
    ctx.body_json(req).await.map_err(|_| Fail::new(400, "JSON 본문을 읽을 수 없습니다."))
}
fn bmap(v: &Value) -> Map<String, Value> { v.as_object().cloned().unwrap_or_default() }
fn bget(v: &Value, k: &str) -> Value { v.as_object().and_then(|m| m.get(k)).cloned().unwrap_or(Value::Null) }

const ATOB: GeneralPurpose = GeneralPurpose::new(&alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true));

fn image(mime: &str, data: &str, cache: &str) -> H {
    let bin = ATOB.decode(data.split_whitespace().collect::<String>()).map_err(|e| Fail::internal(e.to_string()))?;
    let h = worker::Headers::new();
    w((|| { h.set("Content-Type", mime)?; h.set("Cache-Control", cache)?; Ok(Response::from_bytes(bin)?.with_headers(h)) })())
}
fn no_logo() -> H { w(json_resp(&json!({ "ok": false, "error": "등록된 로고가 없습니다." }), 404)) }
fn inst_list(v: Vec<Value>) -> Value { Value::Array(v) }

pub async fn route(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Option<Result<Response>> {
    let get = *method == Method::Get || *method == Method::Head;
    let post = *method == Method::Post;
    let put = *method == Method::Put;
    let del = *method == Method::Delete;
    let r: H = if get && let Some(ps) = match_path("/api/public/:slug/institution", path) {
        public_institution(ctx, param(&ps, "slug")).await
    } else if get && let Some(ps) = match_path("/api/public/:slug/logo", path) {
        public_logo(ctx, param(&ps, "slug")).await
    } else if get && path == "/api/institution" {
        my_institution(req, ctx).await
    } else if get && path == "/api/institution/logo" {
        my_logo(req, ctx).await
    } else if post && path == "/api/institution/setup" {
        setup(req, ctx).await
    } else if put && path == "/api/institution" {
        update(req, ctx).await
    } else if path == "/api/institution/admins" && (get || post) {
        admins(req, ctx, post).await
    } else if del && let Some(ps) = match_path("/api/institution/admins/:email", path) {
        revoke(req, ctx, param(&ps, "email")).await
    } else if path == "/api/institution/members" && (get || post) {
        members(req, ctx, post).await
    } else if del && let Some(ps) = match_path("/api/institution/members/:email", path) {
        remove_member(req, ctx, param(&ps, "email")).await
    } else if path == "/api/dev/institutions" && (get || post) {
        dev_list(req, ctx, post).await
    } else if put && let Some(ps) = match_path("/api/dev/institutions/:domain/slug", path) {
        dev_slug(req, ctx, param(&ps, "domain")).await
    } else if put && let Some(ps) = match_path("/api/dev/institutions/:domain/status", path) {
        dev_status(req, ctx, param(&ps, "domain")).await
    } else if put && let Some(ps) = match_path("/api/dev/institutions/:domain/ip-lock", path) {
        dev_ip_off(req, ctx, param(&ps, "domain")).await
    } else if (get || post) && let Some(ps) = match_path("/api/dev/institutions/:domain/admins", path) {
        dev_admins(req, ctx, param(&ps, "domain"), post).await
    } else if del && let Some(ps) = match_path("/api/dev/institutions/:domain", path) {
        dev_delete(req, ctx, param(&ps, "domain")).await
    } else {
        return None;
    };
    Some(finish(r))
}

async fn public_institution(ctx: &Ctx, slug: &str) -> H {
    let t = tenant::tenant_from_slug(ctx, slug, None).await?;
    w(no_store(json_resp(&json!({ "ok": true, "institution": tenant::open_institution(t.inst.as_ref()) }), 200)))
}
async fn public_logo(ctx: &Ctx, slug: &str) -> H {
    let t = tenant::tenant_from_slug(ctx, slug, None).await?;
    let sg = t.inst.as_ref().map(|i| i.s("slug")).unwrap_or_default();
    let inst = C::get_institution_by_slug(ctx, &sg, true).await?;
    match inst { Some(i) if i.t("logo_data") => image(&i.s("logo_mime"), &i.s("logo_data"), "public, max-age=60"), _ => no_logo() }
}
async fn my_institution(req: &mut Request, ctx: &Ctx) -> H {
    let u = auth::require_user(ctx, req).await?;
    if u.institution.is_none() { return w(json_resp(&json!({ "ok": true, "institution": null, "mode": u.mode }), 200)); }
    w(json_resp(&json!({ "ok": true, "institution": C::public_institution(u.institution.as_ref()), "mode": u.mode, "needsSetup": u.needs_setup }), 200))
}
async fn my_logo(req: &mut Request, ctx: &Ctx) -> H {
    let u = auth::require_user(ctx, req).await?;
    let inst = match u.inst_domain() { Some(d) => C::get_institution(ctx, &d, true).await?, None => None };
    match inst { Some(i) if i.t("logo_data") => image(&i.s("logo_mime"), &i.s("logo_data"), "private, max-age=60"), _ => no_logo() }
}
fn ok_inst(i: Option<Value>) -> H { w(json_resp(&json!({ "ok": true, "institution": C::public_institution(i.as_ref()) }), 200)) }
async fn setup(req: &mut Request, ctx: &Ctx) -> H {
    let u = auth::require_user(ctx, req).await?;
    let Some(dom) = u.institution.as_ref().map(|i| i.s("domain")) else {
        return w(json_resp(&json!({ "ok": false, "error": "개발자 계정에는 설정할 기관이 없습니다." }), 400));
    };
    if !u.needs_setup { return w(json_resp(&json!({ "ok": false, "error": "이미 설정이 끝난 기관입니다." }), 409)); }
    let b = read_json(ctx, req).await?;
    let i = C::setup_institution(ctx, &u.email, &dom, &bget(&b, "name"), &bget(&b, "logoMime"), &bget(&b, "logoData")).await?;
    ok_inst(i)
}
async fn update(req: &mut Request, ctx: &Ctx) -> H {
    let u = auth::require_admin(ctx, req).await?;
    let b = read_json(ctx, req).await?;
    let mut m = Map::new();
    let src = bmap(&b);
    for k in ["name", "logoMime", "logoData", "textSize", "appRatio"] { if let Some(v) = src.get(k) { m.insert(k.into(), v.clone()); } }
    m.insert("clearLogo".into(), json!(src.get("clearLogo").map(crate::common::truthy).unwrap_or(false)));
    let i = C::update_institution(ctx, &u.email, &u.inst_domain().unwrap_or_default(), &m).await?;
    ok_inst(i)
}
async fn admins(req: &mut Request, ctx: &Ctx, post: bool) -> H {
    let u = auth::require_admin(ctx, req).await?;
    let dom = u.inst_domain().unwrap_or_default();
    if post {
        let b = read_json(ctx, req).await?;
        C::grant_admin(ctx, &u.email, &dom, &bget(&b, "email")).await?;
    }
    w(json_resp(&json!({ "ok": true, "admins": C::list_institution_admins(ctx, &dom).await? }), 200))
}
async fn revoke(req: &mut Request, ctx: &Ctx, email: &str) -> H {
    let u = auth::require_admin(ctx, req).await?;
    let dom = u.inst_domain().unwrap_or_default();
    C::revoke_admin(ctx, &u.email, &dom, email).await?;
    w(json_resp(&json!({ "ok": true, "admins": C::list_institution_admins(ctx, &dom).await? }), 200))
}
async fn members(req: &mut Request, ctx: &Ctx, post: bool) -> H {
    let u = auth::require_admin(ctx, req).await?;
    let dom = u.inst_domain().unwrap_or_default();
    if post {
        let b = read_json(ctx, req).await?;
        let role = bget(&b, "role");
        let role = if crate::common::truthy(&role) { crate::common::js_string(&role) } else { "user".into() };
        C::invite_member(ctx, &u.email, &dom, &bget(&b, "email"), &role).await?;
    }
    w(json_resp(&json!({ "ok": true, "members": C::list_invites(ctx, &dom).await? }), 200))
}
async fn remove_member(req: &mut Request, ctx: &Ctx, email: &str) -> H {
    let u = auth::require_admin(ctx, req).await?;
    let dom = u.inst_domain().unwrap_or_default();
    C::remove_invite(ctx, &u.email, &dom, email).await?;
    w(json_resp(&json!({ "ok": true, "members": C::list_invites(ctx, &dom).await? }), 200))
}
async fn dev_list(req: &mut Request, ctx: &Ctx, post: bool) -> H {
    let u = auth::require_dev(ctx, req).await?;
    if post {
        let b = read_json(ctx, req).await?;
        C::register_institution(ctx, &u.email, &bget(&b, "domain"), &bget(&b, "slug")).await?;
    }
    w(json_resp(&json!({ "ok": true, "institutions": inst_list(C::list_institutions(ctx).await?) }), 200))
}
async fn dev_slug(req: &mut Request, ctx: &Ctx, dom: &str) -> H {
    let u = auth::require_dev(ctx, req).await?;
    let b = read_json(ctx, req).await?;
    C::set_institution_slug(ctx, &u.email, dom, &bget(&b, "slug")).await?;
    w(json_resp(&json!({ "ok": true, "institutions": inst_list(C::list_institutions(ctx).await?) }), 200))
}
async fn dev_status(req: &mut Request, ctx: &Ctx, dom: &str) -> H {
    let u = auth::require_dev(ctx, req).await?;
    let b = read_json(ctx, req).await?;
    C::set_institution_status(ctx, &u.email, dom, &bget(&b, "status")).await?;
    w(json_resp(&json!({ "ok": true, "institutions": inst_list(C::list_institutions(ctx).await?) }), 200))
}
async fn dev_ip_off(req: &mut Request, ctx: &Ctx, dom: &str) -> H {
    let u = auth::require_dev(ctx, req).await?;
    let b = read_json(ctx, req).await?;
    if b.as_object().and_then(|m| m.get("enabled")) != Some(&Value::Bool(false)) {
        return w(json_resp(&json!({ "ok": false, "code": "IP_LOCK_DEV_OFF_ONLY", "error": "운영자 경로는 접속 IP 고정 **끄기**만 합니다(enabled:false). 켜기는 기관 관리자가 보안 › [접속 IP 고정] 칸에서 합니다." }), 400));
    }
    let dom = dom.to_lowercase();
    let Some(inst) = C::get_institution(ctx, &dom, false).await? else {
        return w(json_resp(&json!({ "ok": false, "error": format!("등록되지 않은 도메인입니다: {dom}") }), 404));
    };
    let keep = iplock::parse_allow_column(inst.g("ip_allow"));
    if let Err(f) = C::save_ip_lock(ctx, &u.email, inst.n("id") as i64, false, &keep).await {
        if f.is_throw() { return Err(f); }
        return w(f.resp_ec());
    }
    C::audit(ctx, &u.email, "institution.ip-lock.dev-off", Some(&dom), Some(&format!("운영자(개발자 모드)가 접속 IP 고정을 껐습니다 · 허용 목록 {}개는 그대로 둠", keep.len()))).await;
    w(json_resp(&json!({ "ok": true, "domain": dom, "enabled": false, "allowKept": keep.len() }), 200))
}
async fn dev_admins(req: &mut Request, ctx: &Ctx, dom: &str, post: bool) -> H {
    let u = auth::require_dev(ctx, req).await?;
    let dom = if post { dom.to_lowercase() } else { dom.to_string() };
    if post {
        if C::get_institution(ctx, &dom, false).await?.is_none() {
            return w(json_resp(&json!({ "ok": false, "error": format!("등록되지 않은 도메인입니다: {dom}") }), 404));
        }
        let b = read_json(ctx, req).await?;
        let email = crate::common::s_or(Some(&bget(&b, "email"))).trim().to_lowercase();
        if C::domain_of(&email).as_deref() == Some(dom.as_str()) { C::grant_admin(ctx, &u.email, &dom, &json!(email)).await?; }
        else { C::invite_member(ctx, &u.email, &dom, &json!(email), "adm").await?; }
    }
    let invited = C::list_admin_invites(ctx, &dom).await?;
    w(json_resp(&json!({ "ok": true, "admins": C::list_institution_admins(ctx, &dom).await?, "invitedAdmins": invited }), 200))
}
async fn dev_delete(req: &mut Request, ctx: &Ctx, dom: &str) -> H {
    let u = auth::require_dev(ctx, req).await?;
    C::delete_institution(ctx, &u.email, dom).await?;
    w(json_resp(&json!({ "ok": true, "institutions": inst_list(C::list_institutions(ctx).await?) }), 200))
}
