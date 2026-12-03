//! 런타임 내장 WebCrypto(`crypto.subtle`) 얇은 감싸개 — JS 판(secretbox·namebox·auth·sms·synckey·push·pc-queries)이
//! 부르는 것과 **같은 API** 를 부른다. 순수 Rust 크레이트(aes-gcm·hmac·sha2·p256)를 WASM 에서 돌리던 것을 대신한다
//! (Workers 무료 플랜 요청당 CPU 10ms — 암호 계산을 런타임의 네이티브 구현에 맡긴다).
//!
//! · 가져온 CryptoKey 는 같은 열쇠 바이트면 격리(인스턴스) 안에서 재사용한다(최대 32개, 넘치면 비운다).
//!   JS 판은 매번 importKey 하지만 결과는 같다 — 열쇠가 바뀌면(시험이 env 를 갈아 끼우면) 바이트가 달라 새로 가져온다.
//! · 입력은 언제나 JS 쪽 Uint8Array 로 **복사**해 넘긴다(WASM 메모리 뷰를 넘기지 않는다 — 메모리가 늘면 뷰가 끊긴다).
use js_sys::{Array, Object, Promise, Reflect, Uint8Array};
use std::cell::RefCell;
use std::collections::HashMap;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    type Subtle;
    #[wasm_bindgen(method, catch, js_name = importKey)]
    fn import_key(this: &Subtle, format: &str, key_data: &JsValue, alg: &JsValue, extractable: bool, usages: &Array) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn encrypt(this: &Subtle, alg: &JsValue, key: &JsValue, data: &JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn decrypt(this: &Subtle, alg: &JsValue, key: &JsValue, data: &JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn sign(this: &Subtle, alg: &JsValue, key: &JsValue, data: &JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn verify(this: &Subtle, alg: &JsValue, key: &JsValue, sig: &JsValue, data: &JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn digest(this: &Subtle, alg: &JsValue, data: &JsValue) -> Result<Promise, JsValue>;
}

thread_local! {
    static SUBTLE: RefCell<Option<JsValue>> = const { RefCell::new(None) };
    static KEYS: RefCell<HashMap<(u8, Vec<u8>), JsValue>> = RefCell::new(HashMap::new());
}

fn subtle() -> Result<Subtle, String> {
    SUBTLE.with(|s| {
        if let Some(x) = s.borrow().as_ref() {
            return Ok(x.clone().unchecked_into::<Subtle>());
        }
        let c = Reflect::get(&js_sys::global(), &"crypto".into()).map_err(|_| "crypto is not defined".to_string())?;
        let sub = Reflect::get(&c, &"subtle".into()).map_err(|_| "crypto.subtle is not defined".to_string())?;
        if sub.is_undefined() {
            return Err("crypto.subtle is not defined".into());
        }
        *s.borrow_mut() = Some(sub.clone());
        Ok(sub.unchecked_into::<Subtle>())
    })
}

pub fn msg(e: &JsValue) -> String {
    crate::common::d1::js_err_msg(e)
}

fn u8a(b: &[u8]) -> JsValue {
    Uint8Array::from(b).into()
}
fn obj(kv: &[(&str, JsValue)]) -> JsValue {
    let o = Object::new();
    for (k, v) in kv {
        let _ = Reflect::set(&o, &JsValue::from_str(k), v);
    }
    o.into()
}
async fn wait(p: Result<Promise, JsValue>) -> Result<JsValue, String> {
    let p = p.map_err(|e| msg(&e))?;
    JsFuture::from(p).await.map_err(|e| msg(&e))
}
fn bytes_of(buf: &JsValue) -> Vec<u8> {
    Uint8Array::new(buf).to_vec()
}

const K_AES: u8 = 1;
const K_HMAC: u8 = 2;
const K_ECDSA: u8 = 3;

async fn cached_key(kind: u8, id: &[u8], import: impl FnOnce(&Subtle) -> Result<Promise, JsValue>) -> Result<JsValue, String> {
    let ck = (kind, id.to_vec());
    if let Some(k) = KEYS.with(|m| m.borrow().get(&ck).cloned()) {
        return Ok(k);
    }
    let s = subtle()?;
    let k = wait(import(&s)).await?;
    KEYS.with(|m| {
        let mut m = m.borrow_mut();
        if m.len() >= 32 {
            m.clear();
        }
        m.insert(ck, k.clone());
    });
    Ok(k)
}

/* ── SHA-256 ─────────────────────────────────────────────────────────────── */

/// `crypto.subtle.digest("SHA-256", bytes)`
pub async fn sha256(data: &[u8]) -> Vec<u8> {
    let s = subtle().expect("crypto.subtle");
    let r = wait(s.digest(&"SHA-256".into(), &u8a(data))).await.expect("digest");
    bytes_of(&r)
}
/// sha256 → 소문자 hex
pub async fn sha256_hex(data: &[u8]) -> String {
    hex(&sha256(data).await)
}
pub fn hex(b: &[u8]) -> String {
    const H: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        s.push(H[(x >> 4) as usize] as char);
        s.push(H[(x & 15) as usize] as char);
    }
    s
}

/* ── HMAC-SHA256 ─────────────────────────────────────────────────────────── */

async fn hmac_key(key: &[u8]) -> Result<JsValue, String> {
    cached_key(K_HMAC, key, |s| {
        let alg = obj(&[("name", "HMAC".into()), ("hash", "SHA-256".into())]);
        s.import_key("raw", &u8a(key), &alg, false, &Array::of2(&"sign".into(), &"verify".into()))
    })
    .await
}
/// `importKey("raw", key, {name:"HMAC",hash:"SHA-256"}) → sign("HMAC", k, data)`
pub async fn hmac_sha256(key: &[u8], data: &[u8]) -> Result<Vec<u8>, String> {
    let k = hmac_key(key).await?;
    let s = subtle()?;
    let r = wait(s.sign(&"HMAC".into(), &k, &u8a(data))).await?;
    Ok(bytes_of(&r))
}
/// `verify("HMAC", k, sig, data)` — 비교는 런타임이 한다(상수 시간).
pub async fn hmac_sha256_verify(key: &[u8], sig: &[u8], data: &[u8]) -> Result<bool, String> {
    let k = hmac_key(key).await?;
    let s = subtle()?;
    let r = wait(s.verify(&"HMAC".into(), &k, &u8a(sig), &u8a(data))).await?;
    Ok(r.as_bool().unwrap_or(false))
}

/* ── AES-256-GCM (secretbox · namebox) ───────────────────────────────────── */

/// `importKey("raw", kek, {name:"AES-GCM"}, false, ["encrypt","decrypt"])` — 같은 열쇠면 재사용.
pub async fn aes_key(kek: &[u8]) -> Result<JsValue, String> {
    cached_key(K_AES, kek, |s| {
        s.import_key("raw", &u8a(kek), &obj(&[("name", "AES-GCM".into())]), false, &Array::of2(&"encrypt".into(), &"decrypt".into()))
    })
    .await
}
fn gcm(iv: &[u8], aad: &[u8]) -> JsValue {
    obj(&[("name", "AES-GCM".into()), ("iv", u8a(iv)), ("additionalData", u8a(aad))])
}
/// `encrypt({name:"AES-GCM", iv, additionalData}, key, plain)` → ct||tag
pub async fn aes_gcm_encrypt(key: &JsValue, iv: &[u8], aad: &[u8], plain: &[u8]) -> Result<Vec<u8>, String> {
    let s = subtle()?;
    let r = wait(s.encrypt(&gcm(iv, aad), key, &u8a(plain))).await?;
    Ok(bytes_of(&r))
}
/// decrypt 의 Promise 만 만든다(여러 개를 한꺼번에 기다릴 때).
pub fn aes_gcm_decrypt_promise(key: &JsValue, iv: &[u8], aad: &[u8], ct: &[u8]) -> Result<Promise, String> {
    let s = subtle()?;
    s.decrypt(&gcm(iv, aad), key, &u8a(ct)).map_err(|e| msg(&e))
}
/// `decrypt({name:"AES-GCM", iv, additionalData}, key, ct)` → 평문 바이트
pub async fn aes_gcm_decrypt(key: &JsValue, iv: &[u8], aad: &[u8], ct: &[u8]) -> Result<Vec<u8>, String> {
    let r = wait(aes_gcm_decrypt_promise(key, iv, aad, ct).map_err(JsValue::from)).await?;
    Ok(bytes_of(&r))
}
/// Promise.allSettled — 각 결과: Ok(값) / Err(사유 문구)
pub async fn all_settled(ps: Vec<Promise>) -> Vec<Result<JsValue, String>> {
    if ps.is_empty() {
        return vec![];
    }
    let arr: Array = ps.into_iter().map(JsValue::from).collect();
    let r = JsFuture::from(Promise::all_settled(&arr)).await.unwrap_or(JsValue::UNDEFINED);
    let r: Array = r.unchecked_into();
    r.iter()
        .map(|o| {
            let st = Reflect::get(&o, &"status".into()).ok().and_then(|v| v.as_string()).unwrap_or_default();
            if st == "fulfilled" {
                Ok(Reflect::get(&o, &"value".into()).unwrap_or(JsValue::UNDEFINED))
            } else {
                Err(msg(&Reflect::get(&o, &"reason".into()).unwrap_or(JsValue::UNDEFINED)))
            }
        })
        .collect()
}
pub fn buf_bytes(v: &JsValue) -> Vec<u8> {
    bytes_of(v)
}

/* ── ECDSA P-256 (VAPID) ─────────────────────────────────────────────────── */

/// `importKey("jwk", JSON.parse(raw), {name:"ECDSA", namedCurve:"P-256"}, false, ["sign"])` — raw 문자열이 같으면 재사용.
/// 오류 문구는 런타임 WebCrypto 의 것(JS 판과 같다).
pub async fn ecdsa_p256_key(jwk_json: &str) -> Result<JsValue, String> {
    let jwk = js_sys::JSON::parse(jwk_json).map_err(|e| msg(&e))?;
    cached_key(K_ECDSA, jwk_json.as_bytes(), move |s| {
        s.import_key("jwk", &jwk, &obj(&[("name", "ECDSA".into()), ("namedCurve", "P-256".into())]), false, &Array::of1(&"sign".into()))
    })
    .await
}
/// `sign({name:"ECDSA", hash:"SHA-256"}, key, data)` → r||s 64바이트
pub async fn ecdsa_p256_sign(key: &JsValue, data: &[u8]) -> Result<Vec<u8>, String> {
    let s = subtle()?;
    let r = wait(s.sign(&obj(&[("name", "ECDSA".into()), ("hash", "SHA-256".into())]), key, &u8a(data))).await?;
    Ok(bytes_of(&r))
}
