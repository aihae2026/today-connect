//! 오늘의연결 PC 원본 모드 (agent/src/pc/*) Rust 포팅.
//! 진입점 `run` 은 tc-sync(같은 실행 파일)가 설정 mode:"pc" 일 때 부른다.

pub mod analysis;
pub mod app;
pub mod error;
pub mod excel;
pub mod js;
pub mod migration;
pub mod rounds;
pub mod store;
pub mod sync;
pub mod vectors;
pub use vectors::vectors_cli;

use chrono::{DateTime, Utc};
use std::path::PathBuf;
use std::sync::Arc;

/// 주입 가능한 시계(JS 의 now = () => new Date()).
pub type Clock = Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;
pub fn system_clock() -> Clock {
    Arc::new(Utc::now)
}
/// 저장소 잠금 = JS sync.withLock. 잠금을 쥔 동안만 저장소를 만진다.
pub type StoreHandle = Arc<tokio::sync::Mutex<store::PcStore>>;

pub async fn run(exe_dir: PathBuf, config_path: PathBuf, args: Vec<String>) -> anyhow::Result<()> {
    app::main::run(exe_dir, config_path, args, None).await
}

/// run + 준비 뒤 붙일 일(tc-sync 가 자동 결석 문자를 붙인다 — tc-pc 는 tc-sync 에 기대지 않는다).
pub async fn run_with(exe_dir: PathBuf, config_path: PathBuf, args: Vec<String>, on_ready: Option<app::index::ReadyHook>) -> anyhow::Result<()> {
    app::main::run(exe_dir, config_path, args, on_ready).await
}
