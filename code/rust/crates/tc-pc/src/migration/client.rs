//! 부트스트랩 HTTP 클라이언트 (agent/src/pc/migration/client.mjs).
//! GET 은 네트워크 오류·5xx 에 재시도(지수 후퇴). done 은 네트워크 오류와 503 CONTROL_DOWN·BOOTSTRAP_INCOMPLETE 만 재시도.
//! 오류는 PcError: code = 서버 code(또는 HTTP·BAD_BODY·NETWORK), status = HTTP 상태(네트워크 0), detail = 응답 본문,
//! extra = {retriedAfterNetworkError, retriedAfterTransient}.

use crate::error::{PcError, Result};
use crate::js;
use serde_json::{json, Value};
use std::time::Duration;

pub const DONE_RETRYABLE: [&str; 2] = ["CONTROL_DOWN", "BOOTSTRAP_INCOMPLETE"];

pub fn encode_uri_component(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
        let c = b as char;
        if c.is_ascii_alphanumeric() || "-_.!~*'()".contains(c) {
            o.push(c);
        } else {
            o.push_str(&format!("%{:02X}", b));
        }
    }
    o
}

/// 테스트·재개에서 done 을 가로챌 수 있게 하는 훅(JS 시험의 `{...client, done}` 바꿔치기와 같은 역할).
pub type DoneHook = std::sync::Arc<dyn Fn(&Value) + Send + Sync>;

#[derive(Clone)]
pub struct BootstrapClient {
    base: String,
    sync_key: String,
    pc_install_id: String,
    approval_code: String,
    pub retries: u32,
    pub timeout_ms: u64,
    pub backoff_ms: u64,
    /// 승인 코드의 짧은 지문(원문 아님).
    pub code_tag: String,
    /// done 을 보내기 직전에 불린다(시험용).
    pub before_done: Option<DoneHook>,
}

fn server_error(status: u16, code: &str, message: impl Into<String>, body: Value) -> PcError {
    PcError::new(code, message).with_status(status).with_detail(body)
}

impl BootstrapClient {
    pub fn new(base_url: &str, sync_key: &str, pc_install_id: &str, approval_code: &str) -> Result<Self> {
        if base_url.is_empty() || !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
            return Err(PcError::new("error", "서버 주소(https://…)를 확인해 주세요."));
        }
        if sync_key.is_empty() {
            return Err(PcError::new("error", "동기화 키가 없습니다."));
        }
        if approval_code.is_empty() {
            return Err(PcError::new("error", "웹 관리 화면에서 발급한 1회용 승인 코드가 필요합니다."));
        }
        let code_tag = js::sha256_hex(format!("tc-approval|{}", approval_code).as_bytes())[..16].to_string();
        Ok(BootstrapClient {
            base: base_url.trim_end_matches('/').to_string(),
            sync_key: sync_key.into(),
            pc_install_id: pc_install_id.into(),
            approval_code: approval_code.into(),
            retries: 3,
            timeout_ms: 30_000,
            backoff_ms: 500,
            code_tag,
            before_done: None,
        })
    }
    pub fn with_retries(mut self, retries: u32, backoff_ms: u64) -> Self {
        self.retries = retries;
        self.backoff_ms = backoff_ms;
        self
    }

    async fn request(&self, method: reqwest::Method, path: &str, body: Option<&Value>, retry_on_http: bool, retry_codes: Option<&[&str]>) -> Result<Value> {
        let client = reqwest::Client::builder().timeout(Duration::from_millis(self.timeout_ms)).build().map_err(|e| PcError::new("NETWORK", e.to_string()))?;
        let mut last_error = String::new();
        let mut had_network = false;
        let mut had_retryable = false;
        for attempt in 0..=self.retries {
            let mut req = client
                .request(method.clone(), format!("{}{}", self.base, path))
                .header("Authorization", format!("Bearer {}", self.sync_key))
                .header("X-PC-Install", &self.pc_install_id)
                .header("Cache-Control", "no-store")
                .header("Accept", "application/json");
            if let Some(b) = body {
                req = req.header("Content-Type", "application/json").body(js::stringify(b));
            }
            let sleep = || tokio::time::sleep(Duration::from_millis(self.backoff_ms * 2u64.pow(attempt)));
            match req.send().await {
                Ok(res) => {
                    let status = res.status().as_u16();
                    let ok = res.status().is_success();
                    let j: Value = res.bytes().await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
                    let code = j.get("code").and_then(|v| v.as_str()).map(|s| s.to_string());
                    let code_retry = retry_codes.is_some() && status == 503 && code.as_deref().map(|c| retry_codes.unwrap().contains(&c)).unwrap_or(false);
                    if status >= 500 && (retry_on_http || code_retry) && attempt < self.retries {
                        last_error = j.get("error").and_then(|v| v.as_str()).map(|s| s.to_string()).unwrap_or_else(|| format!("HTTP {}", status));
                        if code_retry {
                            had_retryable = true;
                        }
                        sleep().await;
                        continue;
                    }
                    let bad = !ok || j.is_null() || j.get("ok") == Some(&json!(false));
                    if bad {
                        let c = code.filter(|s| !s.is_empty()).unwrap_or_else(|| if ok { "BAD_BODY".into() } else { "HTTP".into() });
                        let m = j.get("error").filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_else(|| format!("서버 응답 오류 (HTTP {})", status));
                        return Err(server_error(status, &c, m, j.clone())
                            .with_extra(json!({ "retriedAfterNetworkError": had_network, "retriedAfterTransient": had_network || had_retryable })));
                    }
                    return Ok(j);
                }
                Err(e) => {
                    last_error = e.to_string();
                    had_network = true;
                    if attempt < self.retries {
                        sleep().await;
                        continue;
                    }
                }
            }
        }
        let _ = last_error.is_empty();
        Err(server_error(0, "NETWORK", format!("서버에 연결하지 못했습니다: {}", if last_error.is_empty() { "알 수 없음".into() } else { last_error }), Value::Null))
    }

    /// C-8: 한 part 의 한 페이지.
    pub async fn get_part(&self, part: &str, page: i64) -> Result<Value> {
        let path = format!("/api/pc/bootstrap?code={}&part={}&page={}", encode_uri_component(&self.approval_code), encode_uri_component(part), page);
        self.request(reqwest::Method::GET, &path, None, true, None).await
    }
    /// C-8 done. 승인 코드는 본문 code 로.
    pub async fn done(&self, body: &Value) -> Result<Value> {
        if let Some(h) = &self.before_done {
            h(body);
        }
        let mut b = body.as_object().cloned().unwrap_or_default();
        b.insert("code".into(), json!(self.approval_code));
        self.request(reqwest::Method::POST, "/api/pc/bootstrap/done", Some(&Value::Object(b)), false, Some(&DONE_RETRYABLE)).await
    }
}

/// e.extra 의 재시도 표식.
pub fn retried_after_transient(e: &PcError) -> bool {
    js::truthy(e.extra.get("retriedAfterTransient").unwrap_or(&Value::Null)) || js::truthy(e.extra.get("retriedAfterNetworkError").unwrap_or(&Value::Null))
}
