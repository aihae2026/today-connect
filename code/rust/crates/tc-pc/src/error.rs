//! 모든 모듈이 같이 쓰는 오류. JS 의 `Object.assign(new Error(msg), {code, status, detail})`,
//! `StoreError(code,msg,detail)`, `SyncHttpError`, `SyncNetworkError` 를 한 모양으로.

use serde_json::Value;
use std::fmt;

#[derive(Debug, Clone, PartialEq)]
pub enum ErrKind {
    /// 일반(StoreError·업무 오류)
    Plain,
    /// fetch 자체 실패(SyncNetworkError)
    Network,
    /// HTTP 비-2xx 또는 ok:false (SyncHttpError). retry_after 초.
    Http { status: u16, retry_after: Option<f64> },
}

#[derive(Debug, Clone)]
pub struct PcError {
    pub code: String,
    pub message: String,
    /// HTTP 응답에 쓸 상태(web.mjs 의 e.status)
    pub status: Option<u16>,
    pub detail: Value,
    pub kind: ErrKind,
    /// 그 밖에 붙는 값(e.blockers 등) — 객체.
    pub extra: Value,
}

impl PcError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        PcError { code: code.into(), message: message.into(), status: None, detail: Value::Null, kind: ErrKind::Plain, extra: Value::Null }
    }
    pub fn with_detail(mut self, d: Value) -> Self {
        self.detail = d;
        self
    }
    pub fn with_status(mut self, s: u16) -> Self {
        self.status = Some(s);
        self
    }
    pub fn with_extra(mut self, e: Value) -> Self {
        self.extra = e;
        self
    }
    pub fn network(message: impl Into<String>) -> Self {
        PcError { kind: ErrKind::Network, ..PcError::new("NETWORK", message) }
    }
    pub fn http(status: u16, code: Option<String>, message: impl Into<String>, retry_after: Option<f64>) -> Self {
        PcError {
            kind: ErrKind::Http { status, retry_after },
            code: code.unwrap_or_default(),
            message: message.into(),
            status: None,
            detail: Value::Null,
            extra: Value::Null,
        }
    }
    pub fn is_network(&self) -> bool {
        self.kind == ErrKind::Network
    }
    pub fn http_status(&self) -> Option<u16> {
        match self.kind {
            ErrKind::Http { status, .. } => Some(status),
            _ => None,
        }
    }
    pub fn retry_after(&self) -> Option<f64> {
        match self.kind {
            ErrKind::Http { retry_after, .. } => retry_after,
            _ => None,
        }
    }
}

impl fmt::Display for PcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for PcError {}

impl From<rusqlite::Error> for PcError {
    fn from(e: rusqlite::Error) -> Self {
        PcError::new("sqlite", e.to_string())
    }
}
impl From<std::io::Error> for PcError {
    fn from(e: std::io::Error) -> Self {
        let code = io_code(&e);
        PcError::new(code, e.to_string())
    }
}
impl From<serde_json::Error> for PcError {
    fn from(e: serde_json::Error) -> Self {
        PcError::new("invalid", e.to_string())
    }
}

/// Node 의 e.code 와 비슷한 이름.
pub fn io_code(e: &std::io::Error) -> &'static str {
    use std::io::ErrorKind as K;
    match e.kind() {
        K::NotFound => "ENOENT",
        K::AlreadyExists => "EEXIST",
        K::PermissionDenied => "EACCES",
        K::ResourceBusy => "EBUSY",
        K::IsADirectory => "EISDIR",
        K::NotADirectory => "ENOTDIR",
        _ => {
            #[cfg(windows)]
            {
                // ERROR_SHARING_VIOLATION(32)·ERROR_LOCK_VIOLATION(33) — 엑셀이 연 파일
                if matches!(e.raw_os_error(), Some(32) | Some(33)) {
                    return "EBUSY";
                }
            }
            "EIO"
        }
    }
}

pub type Result<T, E = PcError> = std::result::Result<T, E>;

/// `fail(code, text, detail)` — StoreError 를 던진다.
pub fn fail<T>(code: &str, message: impl Into<String>) -> Result<T> {
    Err(PcError::new(code, message))
}
pub fn fail_d<T>(code: &str, message: impl Into<String>, detail: Value) -> Result<T> {
    Err(PcError::new(code, message).with_detail(detail))
}
