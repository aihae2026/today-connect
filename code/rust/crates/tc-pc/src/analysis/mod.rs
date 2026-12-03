//! 연결 분석 (agent/src/pc/analysis/*). 집계는 서버 buildInput 을 Rust 로 옮긴 projection.rs.
pub mod projection;
pub mod submit;

use crate::error::Result;
use crate::store::PcStore;
use serde_json::Value;

pub use projection::{build_input, forbidden_key_in, kst_day, project_analysis_pc, validate_input, MAX_MEMBERS, MAX_ROWS};
pub use submit::{as_of_for, gate_message, kst_today, month_end, ALLOWED_PERIODS, DEFAULT_PERIOD_DAYS};

#[derive(Clone)]
pub struct AnalysisClient {
    pub base_url: String,
    pub sync_key: String,
    pub install_id: String,
}
impl AnalysisClient {
    pub fn new(base_url: &str, sync_key: &str, install_id: &str) -> Self {
        AnalysisClient { base_url: base_url.trim_end_matches('/').to_string(), sync_key: sync_key.into(), install_id: install_id.into() }
    }
}
/// submitAnalysis(store, client, {month, institutionName, today, periodDays})
pub async fn submit_analysis(st: &mut PcStore, client: &AnalysisClient, month: Option<&str>, institution_name: Option<&str>, today: &str, period_days: Option<i64>) -> Result<Value> {
    submit::submit(st, client, month, period_days, institution_name, Some(today).filter(|s| !s.is_empty())).await
}
/// onAnalysisRequest(store, client, event{kind,key,payload}, {today})
pub async fn on_analysis_request(st: &mut PcStore, client: &AnalysisClient, event: &Value, today: &str) -> Result<Value> {
    submit::on_request(st, client, event, None, Some(today).filter(|s| !s.is_empty())).await
}
pub fn previous_month(today: &str) -> String {
    submit::previous_month(today)
}
