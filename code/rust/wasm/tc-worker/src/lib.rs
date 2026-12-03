//! 오늘의연결 서버 워커 — backend-base/worker/src/*.js (Hono + D1 + jose) 의 Rust 판.
//!   common/  공용 기반(Ctx·D1·응답·날짜) — W1
//!   core/    라우팅·인증·기관·관리 모듈 — W1
//!   domain/  업무 모듈(SMS·PC 동기화·개입·분석·푸시·암호 상자) — W2
pub mod common;
pub mod core;
pub mod domain;

use worker::{event, Context, Env, Request, Response, Result};

#[event(fetch)]
async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    core::router::handle(req, env).await
}
