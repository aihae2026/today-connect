//! W2 업무 모듈의 진입점(W2 소유). 라우터(core::router)는 W1 라우트에 맞지 않은 요청을 여기로 넘긴다.
//! 자기 라우트가 아니면 None.
//!
//! 다른 팀이 쓰는 공개 함수:
//!   namebox::{seal_name, open_name, open_names, seal_all_names, name_seal_status, name_kek_ready}
//!   synckey::require_sync_key
//!   push::notify_staff_absence
pub mod pure;
pub mod util;
pub mod namebox;
pub mod sbox;
pub mod synckey;
pub mod sms;
pub mod push;
pub mod pc_outbox;
pub mod pc_queries;
pub mod pcsync;
pub mod interventions;
pub mod analysis_routes;

use crate::common::Ctx;

pub async fn route(
    req: &mut worker::Request,
    ctx: &Ctx,
    method: &worker::Method,
    path: &str,
) -> Option<worker::Result<worker::Response>> {
    if let Some(r) = synckey::route(req, ctx, method, path).await {
        return Some(r);
    }
    if let Some(r) = sms::route(req, ctx, method, path).await {
        return Some(r);
    }
    if let Some(r) = push::route(req, ctx, method, path).await {
        return Some(r);
    }
    if let Some(r) = pcsync::route(req, ctx, method, path).await {
        return Some(r);
    }
    if let Some(r) = interventions::route(req, ctx, method, path).await {
        return Some(r);
    }
    if let Some(r) = analysis_routes::route(req, ctx, method, path).await {
        return Some(r);
    }
    None
}
