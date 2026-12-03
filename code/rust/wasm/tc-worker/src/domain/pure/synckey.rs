//! synckey.js 의 순수 부분 — 키 모양·해시·Authorization 머리 해석.

use super::b64;
use super::secretbox::js_is_ws;

pub const KEY_PREFIX: &str = "tcsync_";
pub const KEY_INVALID: &str = "동기화 키가 올바르지 않습니다.";

/// newPlainKey — 32바이트 난수(호출자가 준다) → `tcsync_` + base64url.
pub fn plain_key_from(random32: &[u8; 32]) -> String {
    format!("{KEY_PREFIX}{}", b64::encode(random32))
}

/// hashKey — SHA-256 → 소문자 hex. DB 에는 이 값만 들어간다.
/// (네이티브 시험 전용 — 워커는 crypto.subtle.digest: domain/synckey.rs)
#[cfg(not(target_arch = "wasm32"))]
pub fn hash_key(plain: &str) -> String {
    use sha2::{Digest, Sha256};
    super::js::hex(&Sha256::digest(plain.as_bytes()))
}

fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `/^Bearer\s+(.+)$/i` 로 뽑은 뒤 trim 한 값. 맞지 않으면 None.
pub fn bearer(header: &str) -> Option<String> {
    let head = header.get(..6)?;
    if !head.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let rest = &header[6..];
    let first = rest.chars().next()?;
    if !js_is_ws(first) {
        return None;
    }
    // \s+ 다음 (.+)$ — `.` 는 줄바꿈 문자를 못 지난다. 줄바꿈이 있으면 맞지 않는다.
    if rest.chars().any(is_line_terminator) {
        return None;
    }
    let after_ws = rest.trim_start_matches(js_is_ws);
    // (.+) 는 최소 한 글자 — 공백만 있었다면 \s+ 가 한 글자를 양보해 맞는다(trim 하면 빈 값).
    if after_ws.is_empty() && rest.chars().count() < 2 {
        return None;
    }
    Some(super::secretbox::js_trim(after_ws).to_string())
}

/// requireSyncKey 의 앞부분: 머리 → 평문 키. 접두사가 다르면 None(DB 를 두드리지 않는다).
pub fn parse_sync_plain(authorization: Option<&str>) -> Option<String> {
    let plain = bearer(authorization.unwrap_or(""))?;
    if !plain.starts_with(KEY_PREFIX) {
        return None;
    }
    Some(plain)
}

/// parse_sync_plain + hash_key (네이티브 시험 전용).
#[cfg(not(target_arch = "wasm32"))]
pub fn parse_sync_key(authorization: Option<&str>) -> Option<(String, String)> {
    let plain = parse_sync_plain(authorization)?;
    let h = hash_key(&plain);
    Some((plain, h))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bearer_like_regex() {
        assert_eq!(bearer("Bearer tcsync_abc").as_deref(), Some("tcsync_abc"));
        assert_eq!(bearer("bEaReR   tcsync_abc  ").as_deref(), Some("tcsync_abc"));
        assert_eq!(bearer("Bearertcsync_abc"), None);
        assert_eq!(bearer("Bearer "), None);
        assert_eq!(bearer("Bearer  ").as_deref(), Some(""));
        assert_eq!(bearer("Bearer a\nb"), None);
        assert_eq!(bearer("Basic x"), None);
        assert_eq!(bearer(""), None);
    }
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn hash_hex() {
        assert_eq!(hash_key("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let k = plain_key_from(&[0xff; 32]);
        assert!(k.starts_with("tcsync_") && k.len() == 7 + 43);
    }
}
