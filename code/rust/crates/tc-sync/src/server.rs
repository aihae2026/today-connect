//! server.mjs — 기관 서버 API (got 설정과 같은 재시도·시간 제한·오류 문장).
use crate::js::{self};
use crate::log;
use anyhow::{anyhow, bail};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::LazyLock;
use std::time::Duration;

static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .user_agent("got (https://github.com/sindresorhus/got)")
        .build()
        .expect("http client")
});

fn base(conf: &Value) -> String {
    let s = js::path(conf, &["기관", "서버"]).map(js::to_str).unwrap_or_default();
    s.trim_end_matches('/').to_string()
}
fn key(conf: &Value) -> String {
    js::path(conf, &["기관", "동기화키"]).map(js::to_str).unwrap_or_default()
}

pub struct Resp {
    pub status: u16,
    pub body: Value,
    pub raw: String,
}

fn reason(s: u16) -> String {
    reqwest::StatusCode::from_u16(s).ok().and_then(|c| c.canonical_reason()).unwrap_or("").to_string()
}

fn net_msg(e: &reqwest::Error, url: &str) -> String {
    if e.is_timeout() { return "Timeout awaiting 'request' for 20000ms".into(); }
    if e.is_builder() { return "Invalid URL".into(); }
    if e.is_connect() {
        if let Ok(u) = url::Url::parse(url) {
            return format!("connect ECONNREFUSED {}:{}", u.host_str().unwrap_or(""), u.port_or_known_default().unwrap_or(0));
        }
    }
    let mut s = e.to_string();
    let mut src = std::error::Error::source(e);
    while let Some(x) = src { s = format!("{}: {}", s, x); src = x.source(); }
    s
}

const RETRY_STATUS: [u16; 10] = [408, 413, 429, 500, 502, 503, 504, 521, 522, 524];

/// 요청 한 번(재시도 포함). throw_http: true 면 2xx 아님 = 오류("Response code 500 (Internal Server Error)").
async fn request(conf: &Value, method: &str, path: &str, body: Option<&Value>, retries: usize, throw_http: bool) -> anyhow::Result<Resp> {
    let b = base(conf);
    if b.is_empty() || url::Url::parse(&format!("{}/", b)).is_err() { bail!("Invalid URL"); }
    let url = format!("{}/{}", b, path);
    let mut attempt = 0usize;
    loop {
        let mut rq = if method == "GET" { CLIENT.get(&url) } else { CLIENT.post(&url) };
        rq = rq.header("authorization", format!("Bearer {}", key(conf)))
            .header("accept", "application/json")
            .timeout(Duration::from_millis(20000));
        if let Some(j) = body {
            rq = rq.header("content-type", "application/json").body(js::compact(j));
        }
        let can_retry = method == "GET" && attempt < retries;
        let delay = |n: usize| Duration::from_millis(((1u64 << n) * 1000).min(8000) + (rand_ms() % 100));
        match rq.send().await {
            Err(e) => {
                if can_retry && !e.is_builder() { tokio::time::sleep(delay(attempt)).await; attempt += 1; continue; }
                bail!("{}", net_msg(&e, &url));
            }
            Ok(r) => {
                let status = r.status().as_u16();
                let retry_after = r.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok());
                let ok = (200..300).contains(&status) || status == 304;
                if throw_http && !ok {
                    if can_retry && RETRY_STATUS.contains(&status) {
                        let d = match retry_after { Some(s) if [413, 429, 503].contains(&status) => Duration::from_secs(s.min(20)), _ => delay(attempt) };
                        tokio::time::sleep(d).await; attempt += 1; continue;
                    }
                    bail!("Response code {} ({})", status, reason(status));
                }
                let bytes = match r.bytes().await {
                    Ok(b) => b,
                    Err(e) => {
                        if can_retry { tokio::time::sleep(delay(attempt)).await; attempt += 1; continue; }
                        bail!("{}", net_msg(&e, &url));
                    }
                };
                let raw = String::from_utf8_lossy(&bytes).into_owned();
                let body = if raw.is_empty() { Value::String(String::new()) } else {
                    match serde_json::from_str::<Value>(&raw) {
                        Ok(v) => v,
                        Err(e) => {
                            if ok { bail!("{} in \"{}\"", crate::state::json_err_msg(&raw, &e), url); }
                            Value::String(raw.clone())
                        }
                    }
                };
                return Ok(Resp { status, body, raw });
            }
        }
    }
}

fn rand_ms() -> u64 {
    let mut b = [0u8; 2];
    let _ = getrandom::fill(&mut b);
    u16::from_le_bytes(b) as u64
}

fn err_of(body: &Value) -> Option<String> {
    body.get("error").filter(|v| js::truthy(v)).map(js::to_str)
}

/// 이어받기 — nextCursor 우선, 없으면 since=next
async fn paged(conf: &Value, path: &str, since: Option<&str>, name: &str) -> anyhow::Result<Vec<Value>> {
    let mut all = Vec::new();
    let mut q = since.map(|s| format!("?since={}", crate::config::encode_uri_component(s))).unwrap_or_default();
    for _ in 0..50 {
        let body = request(conf, "GET", &format!("{}{}", path, q), None, 3, true).await?.body;
        if !js::truthy_k(&body, "ok") { bail!("{}", err_of(&body).unwrap_or_else(|| format!("서버가 {}을 주지 않았습니다.", name))); }
        if let Some(Value::Array(rows)) = body.get("rows") { all.extend(rows.iter().cloned()); }
        if !js::truthy_k(&body, "truncated") { return Ok(all); }
        let next = if js::truthy_k(&body, "nextCursor") {
            Some(format!("?cursor={}", crate::config::encode_uri_component(&js::to_str(&body["nextCursor"]))))
        } else if js::truthy_k(&body, "next") {
            Some(format!("?since={}", crate::config::encode_uri_component(&js::to_str(&body["next"]))))
        } else { None };
        match next {
            Some(n) if n != q => q = n,
            _ => {
                log::warn(&format!("[동기화] 같은 시각에 {}이 너무 많아 일부만 받았습니다: {}", name, body.get("next").map(js::to_str).unwrap_or_else(|| "undefined".into())));
                return Ok(all);
            }
        }
    }
    log::warn(&format!("[동기화] {} 이어받기 50회를 넘겨 중단했습니다. 다음 동기화에서 이어집니다.", name));
    Ok(all)
}

pub async fn attendance(conf: &Value, since: Option<&str>) -> anyhow::Result<Vec<Value>> {
    paged(conf, "api/export/attendance", since, "출결").await
}
pub async fn interventions(conf: &Value, since: Option<&str>) -> anyhow::Result<Vec<Value>> {
    paged(conf, "api/export/interventions", since, "개입 기록").await
}

/// 번호접기 / 출결키
pub fn fold_no(no: &str) -> String {
    let t = no.trim();
    let b = t.as_bytes();
    let mut i = 0;
    while i + 1 < b.len() && b[i] == b'0' { i += 1; }
    // /^0+(?=.)/ — 마지막 한 글자는 남긴다(그 글자가 0 이어도)
    t[i..].to_string()
}
pub fn att_key(class_id: &str, date: &str, no: &str) -> String {
    format!("{}\u{1f}{}\u{1f}{}", class_id, date, fold_no(no))
}

pub struct Snapshot {
    pub from: String,
    pub to: String,
    pub truncated: bool,
    pub class_ids: HashSet<String>,
    pub keys: HashSet<String>,
}

fn is_ymd(s: &str) -> bool {
    s.len() == 10 && s.bytes().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == b'-' } else { c.is_ascii_digit() })
}

/// 출결키받기 — 404 → None
pub async fn attendance_keys(conf: &Value, from: Option<&str>) -> anyhow::Result<Option<Snapshot>> {
    let q = from.map(|f| format!("?from={}", crate::config::encode_uri_component(f))).unwrap_or_default();
    let res = request(conf, "GET", &format!("api/export/attendance-keys{}", q), None, 1, false).await?;
    if res.status == 404 { return Ok(None); }
    let body = if res.body.is_object() { res.body.clone() } else { js::obj() };
    if res.status >= 400 || !js::truthy_k(&body, "ok") { bail!("{}", err_of(&body).unwrap_or_else(|| format!("HTTP {}", res.status))); }
    let (keys, cids) = match (body.get("keys"), body.get("classIds")) {
        (Some(Value::Array(k)), Some(Value::Array(c))) => (k, c),
        _ => return Ok(None),
    };
    let from = js::tpl(&body, "from");
    let to = js::tpl(&body, "to");
    if !is_ymd(&from) || !is_ymd(&to) { return Ok(None); }
    let mut set = HashSet::new();
    for k in keys {
        match k {
            Value::Array(a) if a.len() >= 4 && js::truthy(&a[3]) => {
                set.insert(att_key(&js::to_str(&a[3]), &js::to_str(&a[0]), &if a[2].is_null() { String::new() } else { js::to_str(&a[2]) }));
            }
            _ => return Ok(None),
        }
    }
    Ok(Some(Snapshot { from, to, truncated: js::truthy_k(&body, "truncated"), class_ids: cids.iter().map(js::to_str).collect(), keys: set }))
}

pub async fn policy(conf: &Value) -> anyhow::Result<Value> {
    let body = request(conf, "GET", "api/export/sms-policy", None, 3, true).await?.body;
    if !js::truthy_k(&body, "ok") { bail!("{}", err_of(&body).unwrap_or_else(|| "서버가 발송 규칙을 주지 않았습니다.".into())); }
    Ok(body.get("정책").filter(|v| js::truthy(v)).cloned().unwrap_or_else(js::obj))
}

pub struct SendResult {
    pub sent: i64,
    pub unknown: i64,
    pub excluded: Vec<Value>,
    pub request_id: String,
    pub error: String,
}

/// 서버발송 — POST api/sms/send-auto { messages }
pub async fn send_auto(conf: &Value, messages: Vec<Value>) -> anyhow::Result<SendResult> {
    let payload = json!({ "messages": messages });
    let body = match request(conf, "POST", "api/sms/send-auto", Some(&payload), 0, false).await {
        Ok(r) => {
            // .json() 단축은 응답이 JSON 이 아니면(상태 무관) 던진다
            if !r.raw.is_empty() && r.body.is_string() {
                let e = serde_json::from_str::<Value>(&r.raw).unwrap_err();
                bail!("서버에 발송을 요청하지 못했습니다: {}", crate::state::json_err_msg(&r.raw, &e));
            }
            r.body
        }
        Err(e) => bail!("서버에 발송을 요청하지 못했습니다: {}", e),
    };
    let unknown = body.get("발송확인불가").map(js::to_number).filter(|f| !f.is_nan()).unwrap_or(0.0) as i64;
    let excluded = match body.get("제외") { Some(Value::Array(a)) => a.clone(), _ => vec![] };
    let rid = body.get("requestId").filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_default();
    let ok = js::truthy_k(&body, "ok");
    if !ok && unknown > 0 {
        return Ok(SendResult { sent: 0, unknown, excluded, request_id: rid, error: err_of(&body).unwrap_or_default() });
    }
    if !ok { bail!("{}", err_of(&body).unwrap_or_else(|| "서버가 발송을 거절했습니다.".into())); }
    let sent = body.get("보낸수").filter(|v| js::truthy(v)).map(js::to_number).unwrap_or(0.0) as i64;
    Ok(SendResult { sent, unknown: 0, excluded, request_id: rid, error: String::new() })
}

/// 완료보고 — heartbeat. 실패는 경고만.
pub async fn heartbeat(conf: &Value, rows: i64, error: Option<&str>, auto: Option<Value>) {
    let mut b = json!({ "at": js::now_iso(), "rows": rows, "error": error.filter(|s| !s.is_empty()) });
    if let Some(a) = auto { if js::truthy(&a) { b.as_object_mut().unwrap().insert("자동발송".into(), a); } }
    if let Err(e) = request(conf, "POST", "api/sync/heartbeat", Some(&b), 1, true).await {
        log::warn(&format!("[동기화] 완료 보고 실패(무시하고 계속): {}", e));
    }
}

pub async fn connection(conf: &Value) -> anyhow::Result<Value> {
    let body = request(conf, "GET", "api/export/connection", None, 3, true).await?.body;
    if !js::truthy_k(&body, "ok") || !js::truthy_k(&body, "slug") {
        return Err(anyhow!("기관 연결을 확인하지 못했습니다. 서버 업데이트 여부를 확인해 주세요."));
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fold() {
        assert_eq!(fold_no("000123"), "123");
        assert_eq!(fold_no("000"), "0");
        assert_eq!(fold_no(" 0"), "0");
        assert_eq!(fold_no(""), "");
    }
}
