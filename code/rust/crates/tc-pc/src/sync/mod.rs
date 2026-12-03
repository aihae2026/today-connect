//! 동기화 클라이언트 (agent/src/pc/sync/*).
//! 고정 서명(앱이 부른다) — 바꾸지 말 것. 더하는 것은 자유.
pub mod apply;
pub mod client;
pub mod handover;
pub mod http;
pub mod interventions;
pub mod resolve;
pub mod retention;

pub use apply::{
    apply_event, apply_events, attendance_row, decide_pending_delete, handover_digest, handover_enrollment_row, handover_hash_of, hash_parts, hash_rows, notice_row,
    retention_dated_digest, retention_dated_hash_of, rows_text, sha256_text, sort_handover_attendance, sort_retention_attendance, ApplyOut, Ctx,
};
pub use client::{kst_hour, IP_BLOCKED_TEXT};
pub use handover::{resolve_unsynced, unsynced_rows};
pub use http::{is_ip_blocked, Api, Cancel};
pub use interventions::{intervention_set_from_store, InterventionSet};
pub use resolve::resolve_conflict_with_web;
pub use retention::{check_retention, commit_retention};

use crate::error::Result;
use crate::store::{BackupManager, PcStore};
use crate::{Clock, StoreHandle};
use serde_json::Value;
use std::sync::Arc;

#[derive(Clone, Debug)]
pub struct SyncOptions {
    pub long_poll_seconds: u64,
    pub min_poll_gap_ms: u64,
    pub min_backoff_ms: u64,
    pub max_backoff_ms: u64,
    pub auto_retention_check: bool,
    pub operating_hours: (u32, u32),
    pub night_sleep_ms: u64,
}
impl Default for SyncOptions {
    fn default() -> Self {
        SyncOptions { long_poll_seconds: 20, min_poll_gap_ms: 1000, min_backoff_ms: 1000, max_backoff_ms: 300_000, auto_retention_check: true, operating_hours: (7, 22), night_sleep_ms: 300_000 }
    }
}
#[derive(Clone, Default)]
pub struct Hooks {
    /// inbox analysis.request 사건(payload) — 잠금 안에서 불린다. 큐에 넣기만 할 것.
    pub on_analysis_request: Option<Arc<dyn Fn(Value) + Send + Sync>>,
}

pub use client::SyncClient;

impl SyncClient {
    /// 서버 주소가 비어 있으면 panic 한다(설정 검사가 먼저 막는다). 오류를 받으려면 `SyncClient::create`.
    #[allow(clippy::too_many_arguments)]
    pub fn new(store: StoreHandle, backup: BackupManager, server: &str, sync_key: &str, pc_install_id: &str, now: Clock, opts: SyncOptions, hooks: Hooks) -> Self {
        SyncClient::create(store, backup, server, sync_key, pc_install_id, now, opts, hooks).expect("서버 주소가 없습니다.")
    }
    pub fn store(&self) -> &StoreHandle {
        &self.inner.store
    }
    pub fn start(&self) {
        self.start_impl()
    }
    pub async fn stop(&self) {
        self.stop_impl().await
    }
    /// JS status() 와 같은 키.
    pub fn status(&self, st: &PcStore) -> Value {
        self.status_impl(st)
    }
    pub async fn sync_now(&self) -> Result<i64> {
        self.sync_now_impl().await
    }
    /// 잠금 안(호출자가 st 를 쥠)에서 push / 받은편지함 한 번(wait 0).
    pub async fn push_locked(&self, st: &mut PcStore) -> Result<Value> {
        self.push_locked_impl(st).await
    }
    pub async fn pull_locked(&self, st: &mut PcStore) -> Result<i64> {
        self.pull_locked_impl(st).await
    }
    pub async fn push_now(&self) -> Result<Value> {
        let mut g = self.inner.store.lock().await;
        self.push_locked_impl(&mut g).await
    }
    pub async fn resolve_conflict_with_web(&self, id: i64) -> Result<Value> {
        self.resolve_conflict_with_web_impl(id).await
    }
    pub async fn decide_delete(&self, key: &str, decision: &str) -> Result<Value> {
        self.decide_delete_impl(key, decision).await
    }
    pub async fn check_retention(&self) -> Result<Value> {
        self.check_retention_impl().await
    }
    pub async fn confirm_retention(&self, proposal_id: &str) -> Result<Value> {
        self.confirm_retention_impl(proposal_id).await
    }
    pub async fn retry_handover(&self, class_id: &str) -> Result<Value> {
        self.retry_handover_impl(class_id).await
    }
    /// 반환 {key, choice, outbox, remaining, handover, result}
    pub async fn resolve_handover_unsynced(&self, class_id: &str, key: &str, choice: &str) -> Result<Value> {
        self.resolve_handover_unsynced_impl(class_id, key, choice).await
    }
}

/// /bridge/interventions — q {date?, memberNo?, …} → {items:[…]} (JS answerInterventionQuery 결과 그대로).
pub fn answer_intervention_query(st: &PcStore, q: &Value) -> Result<Value> {
    apply::answer_intervention_query(st, q)
}
pub fn retention_blockers(st: &PcStore, now_iso: &str) -> Result<Vec<String>> {
    retention::retention_blockers(st, now_iso)
}
