//! 엑셀 폴더 동기화 (agent/src/pc/excel/* + deploy/tc-xlsx.js).
//! 고정 서명 — 앱이 부른다. 계획(plan)은 JS 와 같은 모양의 JSON 값(+ 내부용 `sheets`·`view`).
pub mod folder_sync;
pub mod store_adapter;
pub mod view;
pub mod xlsx;

use crate::error::Result;
use crate::store::PcStore;
use chrono::{DateTime, Utc};
use serde_json::{Map, Value};
use std::path::Path;

pub use folder_sync::{Opts, FAULTS, Faults, META_LAST_APPLY, META_LAST_PLAN, META_LAST_SYNC, META_SNAPSHOT, META_SNAPSHOT_STALE, FILE_XLSX, FILE_CSV, FILE_README};
pub use store_adapter::{is_tmp_member_no, new_class_id, Adapter, OUTBOX_KINDS, TMP_PREFIX};

fn opts(institution: &str) -> Opts {
    Opts { institution: institution.to_string(), ..Default::default() }
}

/// folderSync 에서 applyInbox 를 **뺀** 나머지(앱이 그 전에 push+pull 을 한다).
/// 반환 JS 와 같은 {ok:true, plan:null, regenerated, firstSync, bad} | {ok:true, plan, summary} | {ok:false, code, message, detail?}
pub fn folder_sync(st: &mut PcStore, dir: &Path, scope: &str, now: DateTime<Utc>, institution: &str) -> Result<Value> {
    folder_sync::folder_sync_with(st, dir, scope, now, &opts(institution))
}
/// 반환 {ok, applied, replayed, counts, created, bad, planId, files} | {ok:false, applied:true, …, regenerateError:{code,message}}. 오류는 FolderSyncError 코드.
#[allow(clippy::too_many_arguments)]
pub fn apply_plan(st: &mut PcStore, dir: &Path, plan: &Value, delete_ids: &[String], choices: &Map<String, Value>, accept_file_as_truth: bool, now: DateTime<Utc>, institution: &str) -> Result<Value> {
    folder_sync::apply_plan_with(st, dir, plan, delete_ids, choices, accept_file_as_truth, now, &opts(institution))
}
pub fn regenerate_files(st: &mut PcStore, dir: &Path, scope: &str, now: DateTime<Utc>, institution: &str) -> Result<Value> {
    folder_sync::regenerate_with(st, dir, scope, None, now, &opts(institution))
}
/// 부록 F planSummary(plan)
pub fn plan_summary(plan: &Value) -> Value {
    folder_sync::plan_summary(plan)
}
