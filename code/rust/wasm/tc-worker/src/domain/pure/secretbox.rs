//! secretbox.js — 봉투 암호(AES-256-GCM, 12바이트 IV, 128비트 태그, AAD 묶음).
//! 형식: `v1.<b64u(iv)>.<b64u(ct||tag)>`. 열쇠는 워커 시크릿(base64url 32바이트).
//!
//! ⚠️ 이 파일의 출력은 JS 판과 **바이트 단위로** 서로 읽혀야 한다(KEK 에 키 버전이 없다 —
//!    한 쪽이라도 어긋나면 저장된 회원 이름을 전부 잃는다). 증명: domain/tests/golden.
//!
//! 순수 함수만 둔다(난수 IV 는 호출자가 넣는다) — 네이티브 `cargo test` 로 검증할 수 있게.

use super::b64;
#[cfg(not(target_arch = "wasm32"))]
use aes_gcm::aead::{Aead, KeyInit, Payload};
#[cfg(not(target_arch = "wasm32"))]
use aes_gcm::Aes256Gcm;

pub const VERSION: &str = "v1";

/// JS String.prototype.trim 이 지우는 문자(WhiteSpace + LineTerminator).
pub fn js_is_ws(c: char) -> bool {
    matches!(
        c,
        '\t' | '\u{b}' | '\u{c}' | ' ' | '\u{a0}' | '\u{feff}' | '\n' | '\r' | '\u{2028}' | '\u{2029}' | '\u{1680}'
            | '\u{2000}'..='\u{200a}' | '\u{202f}' | '\u{205f}' | '\u{3000}'
    )
}
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(js_is_ws)
}

/// loadKek(env, kekVar) — 값(raw)은 env 에서 꺼낸 문자열(없으면 None). 오류 문구는 JS 와 같다.
pub fn load_kek(raw: Option<&str>, kek_var: &str) -> Result<[u8; 32], String> {
    let raw = js_trim(raw.unwrap_or(""));
    if raw.is_empty() {
        return Err(format!("서버에 암호화 열쇠({kek_var})가 등록되지 않았습니다. 배포 담당자에게 알려 주십시오."));
    }
    let Some(bytes) = b64::decode(raw) else {
        return Err(format!("암호화 열쇠({kek_var}) 형식이 올바르지 않습니다 — base64url 이어야 합니다."));
    };
    if bytes.len() != 32 {
        return Err(format!(
            "암호화 열쇠({kek_var})는 32바이트여야 합니다(현재 {}바이트). docs/self-hosting.md 「3. 비밀값」을 참고하십시오.",
            bytes.len()
        ));
    }
    let mut k = [0u8; 32];
    k.copy_from_slice(&bytes);
    Ok(k)
}

/// box.seal — iv 는 12바이트 난수(호출자가 만든다).
/// (네이티브 시험 전용 — 워커는 crypto.subtle: domain/sbox.rs)
#[cfg(not(target_arch = "wasm32"))]
pub fn seal(kek: &[u8; 32], plain: &str, aad: &str, iv: &[u8; 12]) -> Result<String, String> {
    let c = Aes256Gcm::new_from_slice(kek).map_err(|e| e.to_string())?;
    let nonce = aes_gcm::aead::Nonce::<Aes256Gcm>::from(*iv);
    let ct = c
        .encrypt(&nonce, Payload { msg: plain.as_bytes(), aad: aad.as_bytes() })
        .map_err(|_| "encrypt".to_string())?;
    Ok(format!("{VERSION}.{}.{}", b64::encode(iv), b64::encode(&ct)))
}

/// 복호 실패의 종류 — JS 는 둘 다 같은 onFail 문구로 돌려주고 로그만 다르다.
#[derive(Debug, PartialEq)]
pub enum OpenFail {
    /// 형식이 v1 이 아님
    Format,
    /// 열쇠·손상·AAD 불일치(GCM 인증 실패) 또는 base64 오류
    Decrypt,
}

/// 봉투 문자열 → (iv, ct||tag). 형식이 v1 이 아니면 Format, base64 가 틀리면 Decrypt.
pub fn split_sealed(sealed: &str) -> Result<(Vec<u8>, Vec<u8>), OpenFail> {
    let parts: Vec<&str> = sealed.split('.').collect();
    if parts.len() != 3 || parts[0] != VERSION {
        return Err(OpenFail::Format);
    }
    let iv = b64::decode(parts[1]).ok_or(OpenFail::Decrypt)?;
    let ct = b64::decode(parts[2]).ok_or(OpenFail::Decrypt)?;
    Ok((iv, ct))
}

/// 봉인 결과 문자열 `v1.<b64u(iv)>.<b64u(ct||tag)>`
pub fn compose_sealed(iv: &[u8], ct: &[u8]) -> String {
    format!("{VERSION}.{}.{}", b64::encode(iv), b64::encode(ct))
}

/// box.open — 성공하면 평문(TextDecoder 와 같게: 잘못된 UTF-8 은 U+FFFD, 앞 BOM 은 지운다).
/// (네이티브 시험 전용 — 워커는 crypto.subtle: domain/sbox.rs)
#[cfg(not(target_arch = "wasm32"))]
pub fn open(kek: &[u8; 32], sealed: &str, aad: &str) -> Result<String, OpenFail> {
    let parts: Vec<&str> = sealed.split('.').collect();
    if parts.len() != 3 || parts[0] != VERSION {
        return Err(OpenFail::Format);
    }
    let iv = b64::decode(parts[1]).ok_or(OpenFail::Decrypt)?;
    let ct = b64::decode(parts[2]).ok_or(OpenFail::Decrypt)?;
    // WebCrypto 는 12바이트가 아닌 IV 도 받지만(GHASH 유도), 우리 seal 은 언제나 12바이트다.
    // 다른 길이의 IV 는 이 시스템이 만든 적이 없는 값이므로 실패로 본다.
    let iv: [u8; 12] = iv.try_into().map_err(|_| OpenFail::Decrypt)?;
    let c = Aes256Gcm::new_from_slice(kek).map_err(|_| OpenFail::Decrypt)?;
    let pt = c
        .decrypt(&aes_gcm::aead::Nonce::<Aes256Gcm>::from(iv), Payload { msg: &ct, aad: aad.as_bytes() })
        .map_err(|_| OpenFail::Decrypt)?;
    Ok(text_decode(&pt))
}

/// `new TextDecoder().decode(bytes)` — utf-8, fatal:false, ignoreBOM:false.
pub fn text_decode(b: &[u8]) -> String {
    let b = b.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(b);
    String::from_utf8_lossy(b).into_owned()
}

/// isSealed(v)
pub fn is_sealed(v: &str) -> bool {
    v.starts_with("v1.") && v.split('.').count() == 3
}

/* ── 두 봉투의 AAD 규칙 ─────────────────────────────────────────────────── */

/// namebox: `tc-name:${Number(instId)}:${String(memberNo)}`
pub fn aad_name(inst_id: i64, member_no: &str) -> String {
    format!("tc-name:{inst_id}:{member_no}")
}
/// SENS 자격: `tc-sms:${Number(instId)}:${field}`
pub fn aad_sms(inst_id: i64, field: &str) -> String {
    format!("tc-sms:{inst_id}:{field}")
}

pub const NAME_KEK: &str = "NAME_KEK";
pub const SENS_KEK: &str = "SENS_KEK";
pub const NAME_LABEL: &str = "참여자 이름";
pub const SMS_LABEL: &str = "발송 자격";
pub const NAME_ON_FAIL: &str = "이 참여자의 이름을 읽을 수 없습니다. 명단을 다시 올려 주십시오.";
pub const SMS_ON_FAIL: &str = "저장된 발송 자격을 읽을 수 없습니다. 관리 › 보안 › 문자 키에서 다시 등록해 주십시오.";
/// namebox.js NAME_UNREADABLE
pub const NAME_UNREADABLE: &str = "(이름을 읽을 수 없음)";

/// namebox.openName 의 순수 부분: 저장값 → (name, sealed, broken). kek 은 봉투일 때만 쓴다.
#[cfg(not(target_arch = "wasm32"))]
pub fn open_name(kek: Result<&[u8; 32], &str>, stored: Option<&str>, inst_id: i64, member_no: &str) -> (String, bool, bool) {
    let v = stored.unwrap_or("");
    if v.is_empty() {
        return (String::new(), false, false);
    }
    if !is_sealed(v) {
        return (v.to_string(), false, false);
    }
    match kek {
        Ok(k) => match open(k, v, &aad_name(inst_id, member_no)) {
            Ok(p) => (p, true, false),
            Err(_) => (NAME_UNREADABLE.to_string(), true, true),
        },
        Err(_) => (NAME_UNREADABLE.to_string(), true, true),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const K: [u8; 32] = [7u8; 32];
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn roundtrip_and_aad() {
        let s = seal(&K, "김복순", &aad_name(1, "M0001"), &[1u8; 12]).unwrap();
        assert!(is_sealed(&s));
        assert_eq!(open(&K, &s, &aad_name(1, "M0001")).unwrap(), "김복순");
        assert_eq!(open(&K, &s, &aad_name(2, "M0001")), Err(OpenFail::Decrypt));
        assert_eq!(open(&K, &s, &aad_name(1, "M0002")), Err(OpenFail::Decrypt));
        assert_eq!(open(&[8u8; 32], &s, &aad_name(1, "M0001")), Err(OpenFail::Decrypt));
        assert_eq!(open(&K, "v2.a.b", "x"), Err(OpenFail::Format));
        assert_eq!(open(&K, "v1.a.b.c", "x"), Err(OpenFail::Format));
    }
    #[test]
    fn kek_errors() {
        assert!(load_kek(None, "NAME_KEK").unwrap_err().contains("등록되지 않았습니다"));
        assert!(load_kek(Some("  \u{feff} "), "NAME_KEK").unwrap_err().contains("등록되지 않았습니다"));
        assert!(load_kek(Some("abcde"), "NAME_KEK").unwrap_err().contains("base64url"));
        assert!(load_kek(Some("AAAA"), "NAME_KEK").unwrap_err().contains("현재 3바이트"));
        assert!(load_kek(Some(&b64::encode(&[1u8; 32])), "NAME_KEK").is_ok());
    }
    #[test]
    fn bom_and_bad_utf8_like_textdecoder() {
        assert_eq!(text_decode(b"\xef\xbb\xbfab"), "ab");
        assert_eq!(text_decode(b"a\xffb"), "a\u{fffd}b");
    }
}
