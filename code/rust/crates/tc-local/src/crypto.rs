//! crypto.mjs(기기 봉투 seal/open·digest·randomKey·id) 와 .tcbackup 형식(service.mjs writeBackup / restore.mjs).

use crate::jsutil::{atob, b64, buffer_from_b64, js_len, js_stringify, now_ms};
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    rand::fill(&mut b[..]);
    b
}

/// crypto.mjs randomKey — 32바이트 base64.
pub fn random_key() -> String {
    b64(&random_bytes::<32>())
}

/// crypto.randomUUID()
pub fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// crypto.mjs digest — SHA-256 base64.
pub fn digest(value: &str) -> String {
    b64(&Sha256::digest(value.as_bytes()))
}

pub fn sha256_hex(value: &str) -> String {
    Sha256::digest(value.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn cipher(secret_b64: &str) -> Option<Aes256Gcm> {
    let bytes = atob(secret_b64)?;
    if bytes.len() != 32 {
        return None;
    }
    Aes256Gcm::new_from_slice(&bytes).ok()
}

pub(crate) fn aad(e: &Map<String, Value>) -> String {
    let g = |k: &str| e.get(k).cloned().unwrap_or(Value::Null);
    js_stringify(&Value::Array(vec![g("v"), g("institution"), g("deviceId"), g("requestId"), g("direction"), g("expiresAt")]))
}

#[derive(Debug)]
pub struct SealError;

/// crypto.mjs seal — metadata 는 {institution, deviceId, requestId, direction, expiresAt} 순서.
pub fn seal(secret: &str, metadata: &Map<String, Value>, payload: &Value) -> Result<Value, SealError> {
    let mut e = Map::new();
    e.insert("v".into(), json!(1));
    for (k, v) in metadata {
        e.insert(k.clone(), v.clone());
    }
    let iv = random_bytes::<12>();
    let plaintext = js_stringify(payload);
    if plaintext.len() > 512 * 1024 {
        return Err(SealError);
    }
    let c = cipher(secret).ok_or(SealError)?;
    let a = aad(&e);
    let nonce = Nonce::try_from(&iv[..]).map_err(|_| SealError)?;
    let ct = c.encrypt(&nonce, Payload { msg: plaintext.as_bytes(), aad: a.as_bytes() }).map_err(|_| SealError)?;
    e.insert("iv".into(), Value::String(b64(&iv)));
    e.insert("ciphertext".into(), Value::String(b64(&ct)));
    Ok(Value::Object(e))
}

fn safe_int(v: Option<&Value>) -> Option<i64> {
    let f = v?.as_f64()?;
    if f.fract() != 0.0 || f.abs() > 9007199254740991.0 {
        return None;
    }
    Some(f as i64)
}

/// crypto.mjs open — 실패면 None. expected 는 문자열 키·값.
pub fn open(secret: &str, e: &Value, expected: &[(&str, &Value)]) -> Option<Value> {
    let m = e.as_object()?;
    if !crate::jsutil::strict_eq(m.get("v"), Some(&json!(1))) {
        return None;
    }
    if expected.iter().any(|(k, v)| !crate::jsutil::strict_eq(m.get(*k), Some(v))) {
        return None;
    }
    let exp = safe_int(m.get("expiresAt"))?;
    let now = now_ms();
    if exp < now || exp > now + 60000 {
        return None;
    }
    let ct = m.get("ciphertext")?.as_str()?;
    if js_len(ct) > 710000 {
        return None;
    }
    let iv = atob(m.get("iv")?.as_str()?)?;
    if iv.len() != 12 {
        return None;
    }
    let c = cipher(secret)?;
    let a = aad(m);
    let nonce = Nonce::try_from(&iv[..]).ok()?;
    let plain = c.decrypt(&nonce, Payload { msg: &atob(ct)?, aad: a.as_bytes() }).ok()?;
    serde_json::from_str(&String::from_utf8_lossy(&plain)).ok()
}

// ---------- .tcbackup ----------

pub fn backup_aad(institution: &str) -> String {
    format!("tc-backup-v1:{institution}")
}

/// writeBackup 과 같은 JSON 객체 {v, institution, iv, tag, ciphertext}.
pub fn seal_backup(backup_key: &str, institution: &str, bytes: &[u8]) -> Result<Value, SealError> {
    let key = buffer_from_b64(backup_key);
    let c = Aes256Gcm::new_from_slice(&key).map_err(|_| SealError)?;
    let iv = random_bytes::<12>();
    let nonce = Nonce::try_from(&iv[..]).map_err(|_| SealError)?;
    let aad = backup_aad(institution);
    let mut out = c.encrypt(&nonce, Payload { msg: bytes, aad: aad.as_bytes() }).map_err(|_| SealError)?;
    let tag = out.split_off(out.len() - 16);
    Ok(json!({ "v": 1, "institution": institution, "iv": b64(&iv), "tag": b64(&tag), "ciphertext": b64(&out) }))
}

/// restore.mjs 의 복호화 부분. 기관이 다르면 Err("백업 기관이 다릅니다.").
pub fn open_backup(archive: &Value, institution: &Value, backup_key: &str) -> Result<Vec<u8>, &'static str> {
    let a = archive.as_object();
    let v = a.and_then(|m| m.get("v"));
    if !crate::jsutil::strict_eq(v, Some(&json!(1))) || !crate::jsutil::strict_eq(a.and_then(|m| m.get("institution")), Some(institution)) {
        return Err("백업 기관이 다릅니다.");
    }
    let a = a.unwrap();
    let inst = crate::jsutil::js_string(Some(institution));
    let key = buffer_from_b64(backup_key);
    let c = Aes256Gcm::new_from_slice(&key).map_err(|_| "key")?;
    let s = |k: &str| crate::jsutil::js_string(a.get(k));
    let iv = buffer_from_b64(&s("iv"));
    let tag = buffer_from_b64(&s("tag"));
    if iv.len() != 12 || tag.len() != 16 {
        return Err("iv");
    }
    let mut ct = buffer_from_b64(&s("ciphertext"));
    ct.extend_from_slice(&tag);
    let nonce = Nonce::try_from(&iv[..]).map_err(|_| "iv")?;
    let aad = backup_aad(&inst);
    c.decrypt(&nonce, Payload { msg: &ct, aad: aad.as_bytes() }).map_err(|_| "auth")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn envelope_roundtrip_and_rejects() {
        let key = random_key();
        let mut md = Map::new();
        md.insert("institution".into(), json!("yh"));
        md.insert("deviceId".into(), json!(id()));
        md.insert("requestId".into(), json!(id()));
        md.insert("direction".into(), json!("request"));
        md.insert("expiresAt".into(), json!(now_ms() + 30000));
        let e = seal(&key, &md, &json!({"name":"PRIVATE_NAME"})).unwrap();
        assert!(!e.to_string().contains("PRIVATE_NAME"));
        let keys: Vec<_> = e.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["v", "institution", "deviceId", "requestId", "direction", "expiresAt", "iv", "ciphertext"]);
        let yh = json!("yh");
        let req = json!("request");
        assert_eq!(open(&key, &e, &[("institution", &yh), ("direction", &req)]).unwrap()["name"], "PRIVATE_NAME");
        assert!(open(&key, &e, &[("institution", &json!("another"))]).is_none());
        assert!(open(&random_key(), &e, &[("institution", &yh)]).is_none());
        let mut expired = e.clone();
        expired["expiresAt"] = json!(now_ms() - 1);
        assert!(open(&key, &expired, &[]).is_none());
        let mut tampered = e.clone();
        let ct = e["ciphertext"].as_str().unwrap();
        tampered["ciphertext"] = json!(format!("A{}AAAA", &ct[1..ct.len() - 4]));
        assert!(open(&key, &tampered, &[]).is_none());
    }

    #[test]
    fn backup_roundtrip() {
        let key = random_key();
        let sealed = seal_backup(&key, "yh", b"hello sqlite").unwrap();
        let keys: Vec<_> = sealed.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["v", "institution", "iv", "tag", "ciphertext"]);
        assert_eq!(open_backup(&sealed, &json!("yh"), &key).unwrap(), b"hello sqlite");
        assert_eq!(open_backup(&sealed, &json!("other"), &key), Err("백업 기관이 다릅니다."));
        assert!(open_backup(&sealed, &json!("yh"), &random_key()).is_err());
    }

    #[test]
    fn digest_matches_webcrypto() {
        // node -e "crypto.subtle.digest('SHA-256', new TextEncoder().encode('abc'))" → base64
        assert_eq!(digest("abc"), "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=");
    }
}
