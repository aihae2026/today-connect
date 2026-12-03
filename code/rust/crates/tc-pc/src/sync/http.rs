//! Worker /api/pc/* 호출 (agent/src/pc/sync/http.mjs). 동기화 키 Bearer + X-PC-Install.
//! 오류: HTTP 비-2xx·ok:false → PcError::http(status, body.code, body.error|`HTTP <status>`, retryAfter) (extra = 응답 본문),
//! fetch 실패 → PcError::network. 취소(stop)되면 code "ABORTED".

use crate::error::{PcError, Result};
use crate::js;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

/// JS AbortController 대용. cancel() 하면 진행 중 요청이 곧바로 끝난다.
#[derive(Default)]
pub struct Cancel {
    flag: AtomicBool,
    notify: Notify,
}
impl Cancel {
    pub fn new() -> Arc<Cancel> {
        Arc::new(Cancel::default())
    }
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }
    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }
    pub async fn cancelled(&self) {
        loop {
            let n = self.notify.notified();
            tokio::pin!(n);
            n.as_mut().enable();
            if self.is_cancelled() {
                return;
            }
            n.await;
        }
    }
}

pub fn aborted() -> PcError {
    PcError::new("ABORTED", "stop")
}

#[derive(Clone)]
pub struct Api {
    base: String,
    sync_key: String,
    pc_install_id: String,
    client: reqwest::Client,
    pub timeout_ms: u64,
}

fn enc(s: &str) -> String {
    // encodeURIComponent
    let mut o = String::new();
    for b in s.as_bytes() {
        let c = *b as char;
        if c.is_ascii_alphanumeric() || "-_.!~*'()".contains(c) {
            o.push(c);
        } else {
            o.push_str(&format!("%{:02X}", b));
        }
    }
    o
}

impl Api {
    pub fn new(server: &str, sync_key: &str, pc_install_id: &str) -> Result<Api> {
        if server.is_empty() {
            return Err(PcError::new("", "서버 주소가 없습니다."));
        }
        let client = reqwest::Client::builder().build().map_err(|e| PcError::new("", e.to_string()))?;
        Ok(Api { base: server.trim_end_matches('/').to_string(), sync_key: sync_key.into(), pc_install_id: pc_install_id.into(), client, timeout_ms: 20_000 })
    }

    pub async fn call(&self, method: &str, path: &str, query: &[(&str, Value)], body: Option<&Value>, timeout: Option<Duration>, cancel: Option<&Cancel>) -> Result<Value> {
        let mut url = url::Url::parse(&format!("{}{}", self.base, path)).map_err(|e| PcError::network(e.to_string()))?;
        {
            let mut qp = url.query_pairs_mut();
            for (k, v) in query {
                if !v.is_null() {
                    qp.append_pair(k, &js::to_js_string(v));
                }
            }
        }
        if url.query() == Some("") {
            url.set_query(None);
        }
        let m = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET);
        let mut rb = self
            .client
            .request(m, url)
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .header("cache-control", "no-store")
            .timeout(timeout.unwrap_or(Duration::from_millis(self.timeout_ms)));
        if !self.sync_key.is_empty() {
            rb = rb.header("authorization", format!("Bearer {}", self.sync_key));
        }
        if !self.pc_install_id.is_empty() {
            rb = rb.header("x-pc-install", &self.pc_install_id);
        }
        if let Some(b) = body {
            rb = rb.body(js::stringify(b));
        }
        let fut = async {
            let res = rb.send().await.map_err(|e| PcError::network(net_msg(&e)))?;
            let status = res.status().as_u16();
            let ra_header = res.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(|s| s.to_string());
            let text = res.text().await.map_err(|e| PcError::network(net_msg(&e)))?;
            let json: Option<Value> = if text.is_empty() { None } else { serde_json::from_str(&text).ok() };
            if !(200..300).contains(&status) {
                let ra = match ra_header {
                    Some(h) => js::to_number(&Value::String(h)),
                    None => json.as_ref().and_then(|j| j.get("retryAfter")).map(js::to_number).unwrap_or(f64::NAN),
                };
                let body = json.unwrap_or_else(|| json!({ "error": text.chars().take(200).collect::<String>() }));
                return Err(http_err(status, body, if ra.is_finite() && ra > 0.0 { Some(ra) } else { None }));
            }
            if let Some(j) = &json {
                if j.get("ok") == Some(&Value::Bool(false)) {
                    return Err(http_err(status, j.clone(), None));
                }
            }
            Ok(json.unwrap_or_else(|| json!({})))
        };
        match cancel {
            Some(c) => {
                if c.is_cancelled() {
                    return Err(aborted());
                }
                tokio::select! {
                    r = fut => r,
                    _ = c.cancelled() => Err(aborted()),
                }
            }
            None => fut.await,
        }
    }

    pub async fn inbox(&self, after: i64, wait: u64, limit: i64, c: Option<&Cancel>) -> Result<Value> {
        self.call("GET", "/api/pc/inbox", &[("after", json!(after)), ("wait", json!(wait)), ("limit", json!(limit))], None, Some(Duration::from_secs(wait + 15)), c).await
    }
    pub async fn ack(&self, body: &Value, c: Option<&Cancel>) -> Result<Value> {
        self.call("POST", "/api/pc/ack", &[], Some(body), None, c).await
    }
    pub async fn push(&self, body: &Value, c: Option<&Cancel>) -> Result<Value> {
        self.call("POST", "/api/pc/push", &[], Some(body), None, c).await
    }
    pub async fn reply(&self, body: &Value, c: Option<&Cancel>) -> Result<Value> {
        self.call("POST", "/api/pc/reply", &[], Some(body), None, c).await
    }
    pub async fn handover(&self, class_id: &str, part: &str, page: i64, c: Option<&Cancel>) -> Result<Value> {
        self.call("GET", &format!("/api/pc/class/{}/handover", enc(class_id)), &[("part", json!(part)), ("page", json!(page))], None, None, c).await
    }
    pub async fn handover_ack(&self, class_id: &str, body: &Value, c: Option<&Cancel>) -> Result<Value> {
        self.call("POST", &format!("/api/pc/class/{}/handover/ack", enc(class_id)), &[], Some(body), None, c).await
    }
    pub async fn retention_proposal(&self, c: Option<&Cancel>) -> Result<Value> {
        self.call("GET", "/api/pc/retention/proposal", &[], None, None, c).await
    }
    pub async fn retention_slice(&self, proposal_id: &str, key: &str, c: Option<&Cancel>) -> Result<Value> {
        self.call("GET", "/api/pc/retention/slice", &[("proposalId", json!(proposal_id)), ("key", json!(key))], None, None, c).await
    }
    pub async fn retention_commit(&self, body: &Value, c: Option<&Cancel>) -> Result<Value> {
        self.call("POST", "/api/pc/retention/commit", &[], Some(body), None, c).await
    }
    pub async fn analysis_context(&self, c: Option<&Cancel>) -> Result<Value> {
        self.call("GET", "/api/pc/analysis/context", &[], None, None, c).await
    }
    pub async fn analysis_submit(&self, body: &Value, c: Option<&Cancel>) -> Result<Value> {
        self.call("POST", "/api/pc/analysis/submit", &[], Some(body), None, c).await
    }
}

fn net_msg(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        return "timeout".into();
    }
    if e.is_connect() {
        return "fetch failed".into();
    }
    let s = e.to_string();
    if s.is_empty() {
        "네트워크 오류".into()
    } else {
        s
    }
}

/// SyncHttpError 와 같은 모양.
pub fn http_err(status: u16, body: Value, retry_after: Option<f64>) -> PcError {
    let msg = body.get("error").filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_else(|| format!("HTTP {}", status));
    let code = body.get("code").filter(|v| !v.is_null()).map(js::to_js_string);
    let mut e = PcError::http(status, code, msg, retry_after);
    e.extra = body;
    e
}

/// 기관 접속 IP 고정에 막혔는가(서버 403 {code:'IP_NOT_ALLOWED'}).
pub fn is_ip_blocked(e: &PcError) -> bool {
    e.http_status() == Some(403) && e.code == "IP_NOT_ALLOWED"
}
