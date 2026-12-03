//! secretbox.js 의 seal/open 을 런타임 WebCrypto(crypto.subtle AES-GCM)로 — JS 판과 같은 호출.
//! 형식·AAD·열쇠 해석은 pure::secretbox 를 그대로 쓴다(네이티브 골든 시험이 그쪽을 검증한다).
//! WASM ↔ JS 바이트 호환 증거: backend-base/worker/test/crypto-rust-compat-test.mjs
use super::pure::secretbox::{self as sb, OpenFail};
use crate::common::wcrypto as wc;

/// box.seal — iv 는 12바이트 난수(호출자가 만든다).
pub async fn seal(kek: &[u8; 32], plain: &str, aad: &str, iv: &[u8; 12]) -> Result<String, String> {
    let key = wc::aes_key(kek).await?;
    let ct = wc::aes_gcm_encrypt(&key, iv, aad.as_bytes(), plain.as_bytes()).await?;
    Ok(sb::compose_sealed(iv, &ct))
}

/// box.open — 성공하면 평문(TextDecoder 규칙).
pub async fn open(kek: &[u8; 32], sealed: &str, aad: &str) -> Result<String, OpenFail> {
    let (iv, ct) = sb::split_sealed(sealed)?;
    let key = wc::aes_key(kek).await.map_err(|_| OpenFail::Decrypt)?;
    let pt = wc::aes_gcm_decrypt(&key, &iv, aad.as_bytes(), &ct).await.map_err(|_| OpenFail::Decrypt)?;
    Ok(sb::text_decode(&pt))
}

/// 여러 봉투를 한꺼번에 연다(decrypt 를 모두 띄운 뒤 allSettled 한 번). 결과 순서 = 입력 순서.
pub async fn open_many(kek: &[u8; 32], items: &[(&str, String)]) -> Vec<Result<String, OpenFail>> {
    let key = match wc::aes_key(kek).await {
        Ok(k) => k,
        Err(_) => return items.iter().map(|_| Err(OpenFail::Decrypt)).collect(),
    };
    let mut out: Vec<Option<Result<String, OpenFail>>> = Vec::with_capacity(items.len());
    let mut ps = vec![];
    let mut slots = vec![];
    for (i, (sealed, aad)) in items.iter().enumerate() {
        match sb::split_sealed(sealed) {
            Err(f) => out.push(Some(Err(f))),
            Ok((iv, ct)) => match wc::aes_gcm_decrypt_promise(&key, &iv, aad.as_bytes(), &ct) {
                Ok(p) => {
                    out.push(None);
                    ps.push(p);
                    slots.push(i);
                }
                Err(_) => out.push(Some(Err(OpenFail::Decrypt))),
            },
        }
    }
    for (i, r) in slots.into_iter().zip(wc::all_settled(ps).await) {
        out[i] = Some(match r {
            Ok(buf) => Ok(sb::text_decode(&wc::buf_bytes(&buf))),
            Err(_) => Err(OpenFail::Decrypt),
        });
    }
    out.into_iter().map(|x| x.unwrap_or(Err(OpenFail::Decrypt))).collect()
}
