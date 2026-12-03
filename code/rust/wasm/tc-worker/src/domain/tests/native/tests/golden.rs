//! 골든 벡터 — 양방향 호환 증명.
//!   ① JS → Rust: golden/js-vectors.json(원본 JS 가 만든 값)을 Rust 가 풀고 검증한다.
//!   ② Rust → JS: Rust 가 같은 시험용 열쇠로 만든 값을 golden/rust-vectors.json 에 쓴다.
//!      golden/verify-rust.mjs 가 **원본 JS 모듈**로 그것을 풀고 검증한다.
//! 순서: node gen-js.mjs → cargo test → node verify-rust.mjs

use p256::ecdsa::signature::Verifier;
use p256::ecdsa::{Signature, VerifyingKey};
use serde_json::{json, Value};
use std::path::PathBuf;
use tc_worker_domain_native::pure::{b64, secretbox as sb, synckey, vapid};

fn golden() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../golden")
}
fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_else(|| panic!("{k}"))
}

fn verify_vapid(auth: &str, pub_raw: &str, endpoint: &str, subject: &str) -> i64 {
    let rest = auth.strip_prefix("vapid t=").expect("vapid t=");
    let (jwt, k) = rest.split_once(", k=").expect(", k=");
    assert_eq!(k, pub_raw, "k= 공개키");
    let parts: Vec<&str> = jwt.split('.').collect();
    assert_eq!(parts.len(), 3);
    assert_eq!(b64::decode(parts[0]).unwrap(), br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims: Value = serde_json::from_slice(&b64::decode(parts[1]).unwrap()).unwrap();
    assert_eq!(claims.as_object().unwrap().keys().cloned().collect::<Vec<_>>(), vec!["aud", "exp", "sub"]);
    assert_eq!(claims["aud"], vapid::origin(endpoint).unwrap());
    assert_eq!(claims["sub"], subject);
    let vk = VerifyingKey::from_sec1_bytes(&b64::decode(pub_raw).unwrap()).unwrap();
    let sig = Signature::from_slice(&b64::decode(parts[2]).unwrap()).expect("서명 64바이트(r||s)");
    vk.verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig).expect("ES256 서명 검증");
    claims["exp"].as_i64().unwrap()
}

#[test]
fn js_to_rust_and_back() {
    let js: Value = serde_json::from_str(&std::fs::read_to_string(golden().join("js-vectors.json")).expect("먼저 node gen-js.mjs")).unwrap();
    let name_kek = sb::load_kek(Some(s(&js, "nameKek")), sb::NAME_KEK).unwrap();
    let sms_kek = sb::load_kek(Some(s(&js, "smsKek")), sb::SENS_KEK).unwrap();

    // ── ① 이름 봉투: JS 암호문을 Rust 가 연다(결과는 JS 가 연 값과 같아야 한다 — BOM 처리 포함)
    let mut n = 0;
    for v in js["names"].as_array().unwrap() {
        let inst = v["instId"].as_i64().unwrap();
        let mno = s(v, "memberNo");
        let sealed = s(v, "sealed");
        assert!(sb::is_sealed(sealed));
        let got = sb::open(&name_kek, sealed, &sb::aad_name(inst, mno)).expect("JS 이름 암호문을 Rust 가 열지 못함");
        assert_eq!(got, s(v, "jsOpened"), "이름 {mno}");
        let (nm, sealed_f, broken) = sb::open_name(Ok(&name_kek), Some(sealed), inst, mno);
        assert_eq!((nm.as_str(), sealed_f, broken), (s(v, "jsOpened"), true, false));
        // 다른 회원·다른 기관으로 옮기면 실패(AAD)
        assert!(sb::open(&name_kek, sealed, &sb::aad_name(inst + 1, mno)).is_err());
        assert!(sb::open(&name_kek, sealed, &sb::aad_name(inst, &format!("{mno}x"))).is_err());
        assert_eq!(sb::open_name(Ok(&name_kek), Some(sealed), inst + 1, mno), (sb::NAME_UNREADABLE.to_string(), true, true));
        n += 1;
    }
    assert!(n >= 10);
    for v in js["sms"].as_array().unwrap() {
        let got = sb::open(&sms_kek, s(v, "sealed"), &sb::aad_sms(v["instId"].as_i64().unwrap(), s(v, "field"))).expect("SENS 자격");
        assert_eq!(got, s(v, "plain"));
        assert!(sb::open(&name_kek, s(v, "sealed"), &sb::aad_sms(v["instId"].as_i64().unwrap(), s(v, "field"))).is_err(), "열쇠가 다르면 실패");
    }
    // ── 동기화 키 해시
    for v in js["syncKeys"].as_array().unwrap() {
        assert_eq!(synckey::hash_key(s(v, "plain")), s(v, "hash"));
    }
    // ── VAPID: JS 서명을 Rust 가 검증
    let pub_raw = s(&js, "vapidPublicKey");
    let subject = s(&js, "vapidSubject");
    for v in js["vapid"].as_array().unwrap() {
        let exp = verify_vapid(s(v, "authorization"), pub_raw, s(v, "endpoint"), subject);
        let before = v["nowSecBefore"].as_i64().unwrap();
        assert!(exp >= before + 43200 && exp <= before + 43202);
        assert_eq!(s(v, "ttl"), vapid::TTL.to_string());
        assert_eq!(s(v, "contentLength"), "0");
        assert_eq!(s(v, "urgency"), "high");
    }
    // ── 결석 명단 열쇠
    for v in js["absent"].as_array().unwrap() {
        let list: Vec<String> = v["memberNos"].as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_string()).collect();
        assert_eq!(vapid::absent_key(&list), s(v, "key"), "{list:?}");
    }

    // ── ② Rust → JS: 같은 열쇠로 Rust 가 만든다(IV 는 고정 — 파일이 매번 같게)
    let iv = |i: usize| -> [u8; 12] { std::array::from_fn(|j| (i * 31 + j * 7 + 3) as u8) };
    let mut names = vec![];
    for (i, v) in js["names"].as_array().unwrap().iter().enumerate() {
        let inst = v["instId"].as_i64().unwrap();
        let mno = s(v, "memberNo");
        let plain = s(v, "plain");
        let sealed = sb::seal(&name_kek, plain, &sb::aad_name(inst, mno), &iv(i)).unwrap();
        // 같은 IV 면 JS(WebCrypto)와 바이트가 같아야 한다 — verify-rust.mjs 가 다시 확인한다.
        names.push(json!({ "instId": inst, "memberNo": mno, "plain": plain, "expect": s(v, "jsOpened"), "sealed": sealed, "iv": b64::encode(&iv(i)) }));
    }
    let mut sms = vec![];
    for (i, v) in js["sms"].as_array().unwrap().iter().enumerate() {
        let inst = v["instId"].as_i64().unwrap();
        let sealed = sb::seal(&sms_kek, s(v, "plain"), &sb::aad_sms(inst, s(v, "field")), &iv(100 + i)).unwrap();
        sms.push(json!({ "instId": inst, "field": s(v, "field"), "plain": s(v, "plain"), "sealed": sealed }));
    }
    let key = vapid::signing_key(Some(s(&js, "vapidPrivateJwk"))).expect("JS 가 만든 JWK 를 Rust 가 읽음");
    assert_eq!(vapid::public_key_b64u(&key), pub_raw);
    let now_ms = 1_793_500_000_000i64;
    let mut vap = vec![];
    for v in js["vapid"].as_array().unwrap() {
        let ep = s(v, "endpoint");
        let h = vapid::vapid_header(&key, Some(subject), Some(pub_raw), ep, now_ms).unwrap();
        assert_eq!(verify_vapid(&h, pub_raw, ep, subject), now_ms / 1000 + 43200);
        vap.push(json!({ "endpoint": ep, "authorization": h }));
    }
    let sync: Vec<Value> = ["tcsync_rust-made", "tcsync_", "tcsync_한글"].iter().map(|p| json!({ "plain": p, "hash": synckey::hash_key(p) })).collect();
    let fixed: [u8; 32] = std::array::from_fn(|i| (i * 9) as u8);
    let out = json!({
        "note": "Rust 가 js-vectors.json 의 시험용 열쇠로 만든 값. verify-rust.mjs 가 원본 JS 로 푼다.",
        "names": names, "sms": sms, "vapid": vap, "syncKeys": sync,
        "plainKeyFromFixed": synckey::plain_key_from(&fixed),
        "fixedKeyBytes": b64::encode(&fixed),
    });
    std::fs::write(golden().join("rust-vectors.json"), serde_json::to_string_pretty(&out).unwrap() + "\n").unwrap();
}

/// 오류 문구·거절 경로가 JS 와 같은지(벡터와 무관한 고정 값).
#[test]
fn rejects_like_js() {
    assert_eq!(vapid::signing_key(None).unwrap_err(), vapid::ERR_NO_KEY);
    assert_eq!(vapid::signing_key(Some("{not json")).unwrap_err(), vapid::ERR_NOT_JSON);
    assert!(vapid::signing_key(Some("{}")).unwrap_err().starts_with("푸시 서명 열쇠를 읽지 못했습니다: "));
    assert!(vapid::vapid_subject(Some("test@example.invalid")).is_err());
    assert!(vapid::vapid_subject(Some(" mailto:a@b ")).is_ok());
    assert!(synckey::parse_sync_key(Some("Bearer eyJhbGciOi...")).is_none());
    assert!(synckey::parse_sync_key(Some("Bearer tcsync_x")).is_some());
}
