//! gen-name-kek · gen-vapid — 출력 형식이 JS 와 같고, Rust 가 만든 열쇠를 JS 쪽(워커 코드·WebCrypto)이 그대로 쓰는지.
//! 비밀값은 표준출력(KEK)·0600 파일(VAPID 비밀키)로만 나오는지도 본다.

mod common;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use common::*;

fn kek_line(out: &str) -> String {
    out.lines().nth(3).unwrap().trim().to_string()
}
fn mask_kek(out: &str) -> String {
    out.lines().enumerate().map(|(i, l)| if i == 3 { "  <KEK>" } else { l }).collect::<Vec<_>>().join("\n")
}

#[test]
fn name_kek_format_matches_js_and_stays_on_stdout() {
    let t = Tmp::new("kek");
    let r = rs(&["gen-name-kek"], &[], t.path());
    assert_eq!(r.code, Some(0));
    assert!(r.err.is_empty(), "표준오류에 아무것도 없어야 한다: {}", r.err);
    let k = kek_line(&r.out);
    assert_eq!(k.len(), 43, "32바이트 base64url(패딩 없음) = 43자");
    assert!(k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
    assert_eq!(URL_SAFE_NO_PAD.decode(&k).unwrap().len(), 32);
    assert_ne!(k, kek_line(&rs(&["gen-name-kek"], &[], t.path()).out), "매번 새 난수");
    assert_eq!(std::fs::read_dir(t.path()).unwrap().count(), 0, "파일을 남기지 않는다");
    if node().is_none() {
        return skip("node 없음 — JS 형식 비교·상호운용 생략");
    }
    let j = js(&root().join("backend-base/worker/scripts/gen-name-kek.mjs"), &[], &[], t.path());
    same("gen-name-kek 형식", &mask_kek(&j.out), &mask_kek(&r.out));
    assert_eq!(kek_line(&j.out).len(), 43);
}

/// Rust 가 만든 NAME_KEK 으로 **워커의 namebox.js** 가 이름을 봉하고 다시 연다.
/// 열쇠는 환경변수로만 넘긴다(파일에 쓰지 않는다).
#[test]
fn name_kek_is_usable_by_worker_namebox() {
    if node().is_none() {
        return skip("node 없음");
    }
    let t = Tmp::new("kek-js");
    let k = kek_line(&rs(&["gen-name-kek"], &[], t.path()).out);
    let nb = root().join("backend-base/worker/src/namebox.js");
    let script = format!(
        r#"
const nb = await import({nb:?});
const env = {{ NAME_KEK: process.env.K }};
const ready = await nb.nameKekReady(env);
if (!ready.ok) {{ console.log("NOT READY", ready.error); process.exit(1); }}
const s = await nb.sealName(env, "홍길동 👵", 7, "250172");
if (!s.ok) {{ console.log("SEAL FAIL", s.error); process.exit(1); }}
const stored = s.sealed;
const back = (await nb.openName(env, stored, 7, "250172")).name;
const other = (await nb.openName(env, stored, 8, "250172")).name;
console.log(JSON.stringify({{ sealedOk: nb.isSealed(stored), back, other }}));
"#
    );
    let f = t.path().join("t.mjs");
    std::fs::write(&f, script).unwrap();
    let j = js(&f, &[], &[("K", &k)], t.path());
    assert_eq!(j.code, Some(0), "{}{}", j.out, j.err);
    let v: serde_json::Value = serde_json::from_str(j.out.trim()).unwrap_or_else(|e| panic!("{e}: {}", j.out));
    assert_eq!(v["sealedOk"], true, "{v}");
    assert_eq!(v["back"], "홍길동 👵", "Rust KEK 로 봉한 이름을 JS 가 다시 읽어야 한다: {v}");
    assert_ne!(v["other"], "홍길동 👵", "다른 기관 AAD 로는 열리면 안 된다: {v}");
}

#[test]
fn vapid_format_matches_js_and_private_key_only_in_0600_file() {
    let t = Tmp::new("vapid");
    let out = t.path().join("rs-private.json");
    let r = rs(&["gen-vapid", "--out", out.to_str().unwrap()], &[], t.path());
    assert_eq!(r.code, Some(0), "{}", r.err);
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(std::fs::metadata(&out).unwrap().permissions().mode() & 0o777, 0o600);
    let jwk: serde_json::Value = serde_json::from_slice(&std::fs::read(&out).unwrap()).unwrap();
    let raw = std::fs::read_to_string(&out).unwrap();
    assert!(raw.starts_with(r#"{"kty":"EC","crv":"P-256","d":""#), "JS 의 JSON.stringify 와 같은 키 순서: {raw}");
    let d = jwk["d"].as_str().unwrap();
    assert!(!r.out.contains(d) && !r.err.contains(d), "비밀키가 화면에 나오면 안 된다");
    for k in ["d", "x", "y"] {
        assert_eq!(URL_SAFE_NO_PAD.decode(jwk[k].as_str().unwrap()).unwrap().len(), 32, "{k}");
    }
    let pubk = r.out.lines().find_map(|l| l.strip_prefix("VAPID_PUBLIC_KEY = \"")).unwrap().trim_end_matches('"').to_string();
    let pb = URL_SAFE_NO_PAD.decode(&pubk).unwrap();
    assert_eq!(pb.len(), 65);
    assert_eq!(pb[0], 4, "비압축 점");
    assert_eq!(URL_SAFE_NO_PAD.encode(&pb[1..33]), jwk["x"].as_str().unwrap());
    if node().is_none() {
        return skip("node 없음");
    }
    // JS 원본을 임시 폴더에 복사해 돌린다(원본은 저장소의 worker/.vapid-private.json 에 쓰므로).
    std::fs::create_dir_all(t.path().join("scripts")).unwrap();
    std::fs::copy(root().join("backend-base/worker/scripts/gen-vapid.mjs"), t.path().join("scripts/gen-vapid.mjs")).unwrap();
    let j = js(&t.path().join("scripts/gen-vapid.mjs"), &[], &[], t.path());
    assert_eq!(j.code, Some(0), "{}", j.err);
    let jfile = t.path().join(".vapid-private.json");
    let jpub = j.out.lines().find_map(|l| l.strip_prefix("VAPID_PUBLIC_KEY = \"")).unwrap().trim_end_matches('"').to_string();
    let mask = |s: &str, p: &str, f: &std::path::Path| s.replace(p, "<PUB>").replace(&f.display().to_string(), "<FILE>");
    same("gen-vapid 형식", &mask(&j.out, &jpub, &jfile), &mask(&r.out, &pubk, &out));
    assert_eq!(std::fs::metadata(&jfile).unwrap().permissions().mode() & 0o777, 0o600);
    let jraw = std::fs::read_to_string(&jfile).unwrap();
    assert_eq!(jraw.len(), raw.len(), "JWK 파일 길이(형식)가 같다");
}

/// Rust 가 만든 VAPID 비밀키를 **워커 push.js 와 같은 방식**(jwk + key_ops:["sign"], ext:true)으로 들여와
/// ES256 으로 서명하고, 화면에 찍힌 공개키(raw)로 검증한다 — 브라우저 푸시 서버가 하는 일과 같다.
#[test]
fn vapid_key_is_usable_by_webcrypto_like_worker() {
    if node().is_none() {
        return skip("node 없음");
    }
    let t = Tmp::new("vapid-js");
    let out = t.path().join("p.json");
    let r = rs(&["gen-vapid", "--out", out.to_str().unwrap()], &[], t.path());
    let pubk = r.out.lines().find_map(|l| l.strip_prefix("VAPID_PUBLIC_KEY = \"")).unwrap().trim_end_matches('"').to_string();
    let script = r#"
import { readFileSync } from "node:fs";
const jwk = JSON.parse(readFileSync(process.env.F, "utf8"));
const key = await crypto.subtle.importKey("jwk", { ...jwk, key_ops: ["sign"], ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
const data = new TextEncoder().encode("header.claims");
const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, data);
const raw = Buffer.from(process.env.P, "base64url");
const pub = await crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, sig, data);
const bad = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, sig, new TextEncoder().encode("header.claimz"));
console.log(JSON.stringify({ ok, bad, sigLen: sig.byteLength }));
"#;
    let f = t.path().join("v.mjs");
    std::fs::write(&f, script).unwrap();
    let j = js(&f, &[], &[("F", out.to_str().unwrap()), ("P", &pubk)], t.path());
    assert_eq!(j.code, Some(0), "{}{}", j.out, j.err);
    assert_eq!(j.out.trim(), r#"{"ok":true,"bad":false,"sigLen":64}"#);
}
