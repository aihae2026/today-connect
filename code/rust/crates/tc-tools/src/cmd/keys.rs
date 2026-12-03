//! worker/scripts/gen-name-kek.mjs · gen-vapid.mjs
//!
//! 출력 형식은 JS 와 같다:
//!   · NAME_KEK — 32바이트 난수, base64url(패딩 없음). **표준출력으로만** 낸다(파일·로그 없음).
//!   · VAPID   — P-256 키쌍. 공개키 = 비압축 점(0x04‖x‖y, 65바이트) base64url 을 화면에,
//!               비밀키 JWK {"kty","crv","d","x","y"} 는 **0600 파일로만** 쓴다(화면에 찍지 않는다 — JS 와 같음).

use crate::paths;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use p256::elliptic_curve::sec1::ToEncodedPoint;
use rand_core::{OsRng, RngCore};

pub fn gen_name_kek(_args: &[String]) -> i32 {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    let b64u = URL_SAFE_NO_PAD.encode(bytes);
    let out = [
        "",
        "NAME_KEK (base64url · 32바이트)",
        "",
        &format!("  {b64u}"),
        "",
        "다음 명령에 붙여 넣으십시오:",
        "",
        "  npx wrangler secret put NAME_KEK",
        "",
        "넣은 뒤 확인:",
        "",
        "  npx wrangler secret list        # NAME_KEK 이 목록에 있어야 한다",
        "",
        "⚠️  이 값을 바꾸면 이미 저장된 참여자 이름을 못 읽습니다. 한 번 넣고 두십시오.",
        "",
    ];
    for l in out {
        println!("{l}");
    }
    bytes.fill(0);
    0
}

pub fn gen_vapid(args: &[String]) -> i32 {
    let out_path = args
        .iter()
        .position(|a| a == "--out")
        .and_then(|i| args.get(i + 1))
        .map(|p| paths::resolve(p))
        .unwrap_or_else(|| paths::normalize(&paths::root().join("backend-base/worker/.vapid-private.json")));

    let sk = p256::SecretKey::random(&mut OsRng);
    let pt = sk.public_key().to_encoded_point(false); // 0x04 || x || y
    let raw = pt.as_bytes();
    let x = URL_SAFE_NO_PAD.encode(&raw[1..33]);
    let y = URL_SAFE_NO_PAD.encode(&raw[33..65]);
    let d = URL_SAFE_NO_PAD.encode(sk.to_bytes());
    let jwk = format!(r#"{{"kty":"EC","crv":"P-256","d":"{d}","x":"{x}","y":"{y}"}}"#);

    if let Err(e) = write_0600(&out_path, jwk.as_bytes()) {
        eprintln!("{e}");
        return 1;
    }
    println!("\n── ① 공개키 — wrangler.toml 의 [vars] 에 넣으십시오 ──────────────");
    println!("VAPID_PUBLIC_KEY = \"{}\"", URL_SAFE_NO_PAD.encode(raw));
    println!("\n── ② 비밀키 — 아래 한 줄을 그대로 실행하십시오 ────────────────────");
    println!("  npx wrangler secret put VAPID_PRIVATE_JWK < .vapid-private.json && rm .vapid-private.json");
    println!("\n  (비밀키는 화면에 찍지 않았습니다 — {} 에만 있습니다.)", out_path.display());
    println!("\n⚠️ 넣은 뒤 그 파일을 반드시 지우십시오(위 명령이 함께 지웁니다).");
    println!("⚠️ 나중에 키를 바꾸면 이미 구독한 기기가 전부 무효가 됩니다 — 직원들이 각자");
    println!("   화면에서 [이 기기로 알림 받기]를 다시 눌러야 합니다. 교체하지 마십시오.\n");
    0
}

/// fs.writeFileSync(path, data, { mode: 0o600 }) — 새로 만들 때만 0600(있으면 권한은 그대로, 내용은 덮어씀)
fn write_0600(p: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o.open(p)?.write_all(data)
}
