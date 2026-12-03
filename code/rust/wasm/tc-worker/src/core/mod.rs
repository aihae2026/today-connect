//! W1 담당 — index.js(라우팅·CORS) · auth · tenant · control · institutions · codes · policy · terms ·
//! iplock(+routes) · catalog · class-schema · schedule · attendance · export · retention · db 의 Rust 판.
pub mod auth;
pub mod control;
pub mod db;
pub mod router;
pub mod tenant;
pub mod iplock;
pub mod iplock_routes;
pub mod institutions;
pub mod codes;
pub mod schedule;
pub mod class_schema;
pub mod terms;
pub mod policy;
pub mod attendance;
pub mod catalog;
pub mod export;
pub mod retention;

/// W1 모듈 라우트(JS 판 등록 순서: institutions → attendance → catalog → codes → export → policy → terms → retention → iplock-routes).
pub async fn route_w1(
    req: &mut worker::Request,
    ctx: &crate::common::Ctx,
    method: &worker::Method,
    path: &str,
) -> Option<worker::Result<worker::Response>> {
    if !path.starts_with("/api/") { return None; }
    if let Some(r) = institutions::route(req, ctx, method, path).await { return Some(r); }
    if let Some(r) = codes::route(req, ctx, method, path).await { return Some(r); }
    if let Some(r) = catalog::route(req, ctx, method, path).await { return Some(r); }
    if let Some(r) = attendance::route(req, ctx, method, path).await { return Some(r); }
    if let Some(r) = export::route(req, ctx, method, path).await { return Some(r); }
    if let Some(r) = policy::route(req, ctx, method, path).await { return Some(r); }
    if let Some(r) = terms::route(req, ctx, method, path).await { return Some(r); }
    if let Some(r) = retention::route(req, ctx, method, path).await { return Some(r); }
    if let Some(r) = iplock_routes::route(req, ctx, method, path).await { return Some(r); }
    None
}
