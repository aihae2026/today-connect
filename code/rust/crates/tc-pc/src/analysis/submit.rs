//! PC → 서버 분석 제출 (agent/src/pc/analysis/submit.mjs).

use super::projection::{analysis_error, forbidden_key_in, project_analysis_pc};
use super::AnalysisClient;
use crate::error::{PcError, Result};
use crate::js;
use crate::store::PcStore;
use serde_json::{json, Value};
use std::time::Duration;

pub const DEFAULT_PERIOD_DAYS: i64 = 168;
pub const ALLOWED_PERIODS: [i64; 3] = [56, 112, 168];
pub const CONTEXT_KEYS: [&str; 3] = ["expectedSessions", "scheduleWindows", "term"];

pub fn kst_today(now_ms: Option<i64>) -> String {
    js::kst_today_ms(now_ms.unwrap_or_else(|| chrono::Utc::now().timestamp_millis()))
}
fn month_ok(v: &str) -> bool {
    let b = v.as_bytes();
    b.len() == 7 && b[..4].iter().all(|c| c.is_ascii_digit()) && b[4] == b'-' && matches!(&v[5..], "01" | "02" | "03" | "04" | "05" | "06" | "07" | "08" | "09" | "10" | "11" | "12")
}
/// 지난달 'YYYY-MM'.
pub fn previous_month(today: &str) -> String {
    let head: String = today.chars().take(7).collect();
    let mut it = head.split('-').map(|x| x.parse::<i64>().unwrap_or(0));
    let (y, m) = (it.next().unwrap_or(0), it.next().unwrap_or(0));
    if m == 1 {
        format!("{}-12", y - 1)
    } else {
        format!("{}-{:02}", y, m - 1)
    }
}
/// 그 달의 마지막 날.
pub fn month_end(month: &str) -> String {
    let mut it = month.split('-').map(|x| x.parse::<i64>().unwrap_or(0));
    let (y, m) = (it.next().unwrap_or(0), it.next().unwrap_or(0));
    // Date.UTC(y, m, 0) = 다음 달 0일 = 이 달 말일
    let (ny, nm) = if m >= 12 { (y + 1, 1) } else { (y, m + 1) };
    let first = chrono::NaiveDate::from_ymd_opt(ny as i32, nm as u32, 1).unwrap_or_default();
    (first - chrono::Duration::days(1)).format("%Y-%m-%d").to_string()
}
/// 기준일 — 지난달이면 월말, 이번 달이면 serverAsOf. 미래 달·모양 틀림은 거절.
pub fn as_of_for(month: &str, server_as_of: &str) -> Result<String> {
    if !month_ok(month) {
        return Err(analysis_error("ANALYSIS_BAD_MONTH", 400));
    }
    let head: String = server_as_of.chars().take(7).collect();
    if month > head.as_str() {
        return Err(analysis_error("ANALYSIS_FUTURE_MONTH", 400));
    }
    let end = month_end(month);
    Ok(if end.as_str() < server_as_of { end } else { server_as_of.to_string() })
}

impl AnalysisClient {
    async fn send(&self, method: reqwest::Method, path: &str, body: Option<&Value>) -> Value {
        let client = reqwest::Client::builder().timeout(Duration::from_secs(30)).build().unwrap_or_default();
        let mut req = client
            .request(method, format!("{}{}", self.base_url, path))
            .header("Authorization", format!("Bearer {}", self.sync_key))
            .header("X-PC-Install", &self.install_id)
            .header("Accept", "application/json");
        if let Some(b) = body {
            req = req.header("Content-Type", "application/json").body(js::stringify(b));
        }
        match req.send().await {
            Ok(res) => {
                let status = res.status().as_u16();
                let retry_after = res.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(|s| s.to_string());
                let mut j: Value = res.bytes().await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
                if !j.is_object() {
                    j = json!({ "ok": false, "error": format!("응답을 읽지 못했습니다(HTTP {})", status), "code": "BAD_RESPONSE" });
                }
                j["status"] = json!(status);
                j["retryAfter"] = retry_after.map(Value::String).unwrap_or(Value::Null);
                j
            }
            // JS 는 fetch 실패를 그대로 던진다(AnalysisError 아님).
            Err(e) => json!({ "__network": e.to_string() }),
        }
    }
    pub async fn get(&self, path: &str) -> Result<Value> {
        let v = self.send(reqwest::Method::GET, path, None).await;
        if let Some(e) = v.get("__network").and_then(|x| x.as_str()) {
            return Err(PcError::network(e.to_string()));
        }
        Ok(v)
    }
    pub async fn post(&self, path: &str, body: &Value) -> Result<Value> {
        let v = self.send(reqwest::Method::POST, path, Some(body)).await;
        if let Some(e) = v.get("__network").and_then(|x| x.as_str()) {
            return Err(PcError::network(e.to_string()));
        }
        Ok(v)
    }
}

/// 서버 pcGate 403 을 담당자 말로.
pub fn gate_message(code: &str, server_error: &str) -> Option<String> {
    match code {
        "PC_MODE_OFF" => Some(if server_error.contains("pc-migrating") {
            "기관이 아직 PC 원본으로 이행하는 중입니다(초기 이행 마무리 전). 연결 분석은 이행이 끝난 뒤 사용할 수 있습니다.".into()
        } else {
            "이 기관은 지금 PC 원본 모드가 아니라 PC 에서 연결 분석을 올릴 수 없습니다. 웹 관리 화면에서 기관 모드를 확인해 주세요.".into()
        }),
        "PC_INSTALL_UNBOUND" => Some("이 PC 가 아직 기관에 원본 PC 로 묶이지 않았습니다. 이행이 끝나고 동기화가 한 번 돈 뒤 사용할 수 있습니다.".into()),
        "PC_INSTALL_MISMATCH" => Some("이 동기화 키는 다른 원본 PC 에 묶여 있습니다. 웹 관리 화면의 [원본 PC 교체] 를 먼저 진행해 주세요.".into()),
        _ => None,
    }
}

fn failed(res: &Value, what: &str) -> PcError {
    let code = res.get("code").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("ANALYSIS_SERVER").to_string();
    let status = res.get("status").map(js::to_number).filter(|n| n.is_finite() && *n != 0.0).map(|n| n as u16).unwrap_or(503);
    let server_err = res.get("error").map(js::to_js_string).unwrap_or_default();
    let friendly = gate_message(&code, if res.get("error").map(|v| v.is_null()).unwrap_or(true) { "" } else { &server_err });
    let msg = friendly.clone().unwrap_or_else(|| code.clone());
    let shown = friendly.unwrap_or_else(|| if js::truthy(res.get("error").unwrap_or(&Value::Null)) { server_err.clone() } else { "알 수 없는 오류".into() });
    PcError::new(code, msg)
        .with_status(status)
        .with_detail(json!(format!("{}: {}", what, shown)))
        .with_extra(json!({ "retryAfter": res.get("retryAfter").cloned().unwrap_or(Value::Null) }))
}

pub async fn submit(st: &mut PcStore, client: &AnalysisClient, month: Option<&str>, period_days: Option<i64>, institution_name: Option<&str>, today: Option<&str>) -> Result<Value> {
    let period_days = period_days.unwrap_or(DEFAULT_PERIOD_DAYS);
    if !ALLOWED_PERIODS.contains(&period_days) {
        return Err(analysis_error("ANALYSIS_BAD_PERIOD", 400));
    }
    let today = today.map(|s| s.to_string()).unwrap_or_else(|| kst_today(None));
    let month = month.filter(|m| !m.is_empty()).map(|s| s.to_string()).unwrap_or_else(|| previous_month(&today));

    let ctx = client.get("/api/pc/analysis/context").await?;
    if !js::truthy(&ctx["ok"]) {
        return Err(failed(&ctx, "분석 설정 받기"));
    }
    if !ctx["expectedSessions"].is_array() || !ctx["scheduleWindows"].is_array() || !ctx["asOf"].is_string() {
        let mut c = ctx.clone();
        c["code"] = json!("ANALYSIS_BAD_CONTEXT");
        return Err(failed(&c, "분석 설정 모양"));
    }
    st.put_analysis_context("expectedSessions", &ctx["expectedSessions"])?;
    st.put_analysis_context("scheduleWindows", &ctx["scheduleWindows"])?;
    let or_null = |v: &Value| if v.is_null() { Value::Null } else { v.clone() };
    st.put_analysis_context("term", &json!({ "termId": or_null(&ctx["termId"]), "termStart": or_null(&ctx["termStart"]), "asOf": ctx["asOf"], "receivedAt": js::now_iso() }))?;

    let as_of = as_of_for(&month, ctx["asOf"].as_str().unwrap())?;
    let base = institution_name.filter(|s| !s.is_empty()).map(|s| s.to_string()).unwrap_or_else(|| if st.institution.is_empty() { "pc".into() } else { st.institution.clone() });
    let name: String = String::from_utf16_lossy(&base.encode_utf16().take(100).collect::<Vec<_>>());
    let out = project_analysis_pc(st, &name, &as_of, period_days, &ctx)?;
    let input = out["input"].clone();
    if forbidden_key_in(&input).is_some() {
        return Err(analysis_error("ANALYSIS_IDENTITY_LEAK", 500));
    }
    st.put_analysis_input(&month, Some(period_days), &input, None)?;

    let res = client.post("/api/pc/analysis/submit", &json!({ "month": month, "termId": or_null(&ctx["termId"]), "periodDays": period_days, "input": input })).await?;
    if !js::truthy(&res["ok"]) || !js::truthy(&res["result"]) {
        return Err(failed(&res, "분석 제출"));
    }
    st.put_analysis_result(&month, &res["result"], None)?;
    Ok(res["result"].clone())
}

/// inbox analysis.request 사건 한 건 → 제출.
pub async fn on_request(st: &mut PcStore, client: &AnalysisClient, event: &Value, institution_name: Option<&str>, today: Option<&str>) -> Result<Value> {
    if event.get("kind").and_then(|v| v.as_str()) != Some("analysis.request") {
        return Err(analysis_error("ANALYSIS_NOT_REQUEST", 400));
    }
    let payload = match event.get("payload") {
        Some(p) if p.is_object() => p.clone(),
        _ => json!({}),
    };
    let pd = payload.get("periodDays").and_then(|v| v.as_f64()).filter(|f| f.fract() == 0.0).map(|f| f as i64).filter(|n| ALLOWED_PERIODS.contains(n)).unwrap_or(DEFAULT_PERIOD_DAYS);
    let key = event.get("key").filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_default();
    submit(st, client, Some(&key).filter(|_| true).map(|s| s.as_str()), Some(pd), institution_name, today).await
}
