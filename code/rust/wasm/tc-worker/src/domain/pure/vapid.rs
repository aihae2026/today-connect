//! push.js 의 순수 부분 — VAPID(RFC 8292) ES256 JWT 서명과 결석 명단 열쇠.
//!
//! ※ push.js 는 **본문 없는 깨우기 신호만** 보낸다(Content-Length: 0). aes128gcm 본문 암호화는
//!   JS 판에 없으므로(구독의 p256dh·auth 를 서버에 저장하지 않는다) 여기에도 없다.

use super::b64;
#[cfg(not(target_arch = "wasm32"))]
use p256::ecdsa::signature::Signer;
#[cfg(not(target_arch = "wasm32"))]
use p256::ecdsa::{Signature, SigningKey};
#[cfg(not(target_arch = "wasm32"))]
use serde_json::Value;

pub const PUSH_TITLE: &str = "오늘의연결";
pub const PUSH_BODY: &str = "확인이 필요한 결석이 있습니다 — 눌러서 확인하세요";
/// 푸시 서버가 알림을 들고 있어 줄 시간(초)
pub const TTL: i64 = 12 * 3600;

pub const ERR_NO_KEY: &str = "푸시 서명 열쇠(VAPID_PRIVATE_JWK)가 서버에 등록되지 않았습니다. 배포 관리자에게 알려 주십시오.";
pub const ERR_NOT_JSON: &str = "푸시 서명 열쇠의 형식이 올바르지 않습니다(JSON 이 아닙니다).";

/// signingKey(env) — VAPID_PRIVATE_JWK(JSON 문자열) → 서명 열쇠.
/// (네이티브 시험 전용. 워커(wasm)는 crypto.subtle.importKey 를 쓴다: domain/push.rs)
#[cfg(not(target_arch = "wasm32"))]
pub fn signing_key(raw: Option<&str>) -> Result<SigningKey, String> {
    let raw = match raw {
        Some(r) if !r.is_empty() => r,
        _ => return Err(ERR_NO_KEY.into()),
    };
    let jwk: Value = serde_json::from_str(raw).map_err(|_| ERR_NOT_JSON.to_string())?;
    import_jwk(&jwk).map_err(|m| format!("푸시 서명 열쇠를 읽지 못했습니다: {m}"))
}

#[cfg(not(target_arch = "wasm32"))]
/// WebCrypto importKey("jwk", {kty:EC, crv:P-256, d, x, y}) 와 같은 검사.
fn import_jwk(jwk: &Value) -> Result<SigningKey, String> {
    let s = |k: &str| jwk.get(k).and_then(|v| v.as_str());
    if s("kty") != Some("EC") {
        return Err("The JWK's \"kty\" member must be \"EC\".".into());
    }
    if s("crv") != Some("P-256") {
        return Err("The JWK's \"crv\" member must be \"P-256\".".into());
    }
    let d = s("d").and_then(b64::decode).ok_or("Invalid EC JWK: missing or invalid \"d\".")?;
    let x = s("x").and_then(b64::decode).ok_or("Invalid EC JWK: missing or invalid \"x\".")?;
    let y = s("y").and_then(b64::decode).ok_or("Invalid EC JWK: missing or invalid \"y\".")?;
    if d.len() != 32 || x.len() != 32 || y.len() != 32 {
        return Err("Invalid EC JWK: wrong key length.".into());
    }
    let sk = SigningKey::from_slice(&d).map_err(|_| "Invalid EC JWK: bad private scalar.".to_string())?;
    let pt = sk.verifying_key().to_encoded_point(false);
    if pt.x().map(|v| &v[..]) != Some(&x[..]) || pt.y().map(|v| &v[..]) != Some(&y[..]) {
        return Err("Invalid EC JWK: public key does not match private key.".into());
    }
    Ok(sk)
}

/// vapidSubject(env)
pub fn vapid_subject(raw: Option<&str>) -> Result<String, String> {
    let sub = super::secretbox::js_trim(raw.unwrap_or("")).to_string();
    if !(sub.starts_with("mailto:") || sub.starts_with("https:")) {
        return Err("VAPID_SUBJECT(mailto: 또는 https: 연락처)가 서버에 설정되지 않았습니다".into());
    }
    Ok(sub)
}

/// `new URL(endpoint).origin`
pub fn origin(endpoint: &str) -> Result<String, String> {
    let u = url::Url::parse(endpoint).map_err(|_| "Invalid URL string.".to_string())?;
    Ok(u.origin().ascii_serialization())
}

/// vapidHeader 의 서명 전 부분 — `${header}.${claims}` (서명할 바이트). now_ms = Date.now().
/// 오류 순서는 JS 와 같다: URL 해석 → VAPID_SUBJECT 검사.
pub fn vapid_signing_input(subject: Option<&str>, endpoint: &str, now_ms: i64) -> Result<String, String> {
    let aud = origin(endpoint)?;
    let header = b64::encode(br#"{"typ":"JWT","alg":"ES256"}"#);
    let sub = vapid_subject(subject)?;
    let exp = now_ms.div_euclid(1000) + 12 * 3600;
    let claims_json = format!(
        "{{\"aud\":{},\"exp\":{},\"sub\":{}}}",
        super::js::quote(&aud),
        exp,
        super::js::quote(&sub)
    );
    let claims = b64::encode(claims_json.as_bytes());
    Ok(format!("{header}.{claims}"))
}

/// vapidHeader 의 마무리 — `vapid t=<data>.<sig>, k=<공개키>`. sig 는 r||s 64바이트.
/// `${env.VAPID_PUBLIC_KEY}` — 없으면 JS 는 "undefined" 를 붙인다.
pub fn vapid_compose(data: &str, sig: &[u8], public_key: Option<&str>) -> String {
    format!("vapid t={data}.{}, k={}", b64::encode(sig), public_key.unwrap_or("undefined"))
}

/// vapidHeader(env, key, endpoint) — 네이티브 시험 전용(p256). 워커는 crypto.subtle.sign 을 쓴다.
#[cfg(not(target_arch = "wasm32"))]
pub fn vapid_header(key: &SigningKey, subject: Option<&str>, public_key: Option<&str>, endpoint: &str, now_ms: i64) -> Result<String, String> {
    let data = vapid_signing_input(subject, endpoint, now_ms)?;
    let sig: Signature = key.sign(data.as_bytes());
    Ok(vapid_compose(&data, &sig.to_bytes(), public_key))
}

/// 공개키(raw 65바이트, base64url) — 시험·점검용.
#[cfg(not(target_arch = "wasm32"))]
pub fn public_key_b64u(key: &SigningKey) -> String {
    b64::encode(key.verifying_key().to_encoded_point(false).as_bytes())
}

/// absentKey 의 해시 입력 — `[...memberNos].sort().join(",")`. JS 기본 sort 는 UTF-16 코드 단위 비교다.
pub fn absent_key_src(member_nos: &[String]) -> String {
    let mut v: Vec<&String> = member_nos.iter().collect();
    v.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    v.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(",")
}

/// absentKey(memberNos) — SHA-256 hex. (네이티브 시험 전용 — 워커는 crypto.subtle.digest: domain/push.rs)
#[cfg(not(target_arch = "wasm32"))]
pub fn absent_key(member_nos: &[String]) -> String {
    use sha2::{Digest, Sha256};
    super::js::hex(&Sha256::digest(absent_key_src(member_nos).as_bytes()))
}

/// `r.error.replace(/https?:\/\/\S+/g, "<endpoint>")`
pub fn mask_endpoints(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    loop {
        let pos = [rest.find("http://"), rest.find("https://")].into_iter().flatten().min();
        let Some(p) = pos else {
            out.push_str(rest);
            return out;
        };
        out.push_str(&rest[..p]);
        let after = &rest[p..];
        let skip = if after.starts_with("https://") { 8 } else { 7 };
        let tail = &after[skip..];
        let end = tail.find(|c: char| super::secretbox::js_is_ws(c)).unwrap_or(tail.len());
        if end == 0 {
            // \S+ 가 한 글자도 못 잡으면 맞지 않는다 — 그대로 둔다.
            out.push_str(&after[..skip]);
            rest = tail;
            continue;
        }
        out.push_str("<endpoint>");
        rest = &tail[end..];
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn absent_key_sorts_like_js() {
        // "10" < "9" (문자열 정렬)
        let a = absent_key(&["9".into(), "10".into()]);
        let b = absent_key(&["10".into(), "9".into()]);
        assert_eq!(a, b);
        assert_eq!(a, super::super::js::sha256_hex(b"10,9"));
    }
    #[test]
    fn masks() {
        assert_eq!(mask_endpoints("푸시 실패 https://fcm.googleapis.com/x/y 끝"), "푸시 실패 <endpoint> 끝");
        assert_eq!(mask_endpoints("http:// a"), "http:// a");
    }
    #[test]
    fn origin_like_url() {
        assert_eq!(origin("https://FCM.googleapis.com:443/fcm/send/abc").unwrap(), "https://fcm.googleapis.com");
        assert_eq!(origin("https://x.example:8443/a").unwrap(), "https://x.example:8443");
    }
}
