//! check-origins 차등 시험 — 실제 Azure·네이버 대신:
//!   · az   → 임시 폴더의 가짜 `az` 스크립트(PATH 앞에 둔다)
//!   · 네이버 → JS 는 --import 로 fetch 를 바꿔 끼우고, Rust 는 TC_NAVER_AUTHORIZE 로 가짜 서버를 가리킨다.
//! 두 쪽 모두 같은 규칙으로 답한다(등록됨 / 슬래시만 / 거부 / 네트워크 실패).
//! 주소·앱 ID 는 TC_CONFIG 로 임시 설정 파일을 준다(예시 설정 + 가짜 client ID). 실제 서비스에는 닿지 않는다.

mod common;
use common::*;
use std::sync::Arc;

const PRELOAD: &str = r#"
const mode = process.env.NAVER_MODE;
globalThis.fetch = async (url) => {
  if (mode === "fail") throw new TypeError("fetch failed");
  const uri = decodeURIComponent(new URL(url).searchParams.get("redirect_uri"));
  const ok = mode === "registered" || (mode === "slash" && uri.endsWith("/"));
  return { text: async () => ok ? "x".repeat(6000) : "<a href='error.inapp?disp_stat=207'>" };
};
"#;

fn naver_server(mode: &'static str) -> u16 {
    serve(Arc::new(move |_m: &str, p: &str| {
        let q = p.split_once('?').map(|x| x.1).unwrap_or("");
        let uri = q.split('&').find_map(|kv| kv.strip_prefix("redirect_uri=")).unwrap_or("");
        let ok = mode == "registered" || (mode == "slash" && uri.ends_with("%2F"));
        let body = if ok { "x".repeat(6000) } else { "<a href='error.inapp?disp_stat=207'>".into() };
        (200, "text/html".into(), body.into_bytes())
    }))
}

#[test]
fn check_origins_matches_js_with_fakes() {
    let Some(_) = node() else { return skip("node 없음") };
    let t = Tmp::new("origins");
    let pre = t.path().join("preload.mjs");
    std::fs::write(&pre, PRELOAD).unwrap();
    let pre_arg = format!("--import=file://{}", pre.display());
    // 설정: 예시(appOrigin = https://app.example.org)에 가짜 client ID 를 채운 것 / 예시 그대로(ID 비어 있음) / 없는 파일
    let mut ex: serde_json::Value = serde_json::from_slice(&std::fs::read(root().join("config/deploy.example.json")).unwrap()).unwrap();
    let cfg_empty_ids = t.path().join("deploy.empty-ids.json");
    std::fs::write(&cfg_empty_ids, serde_json::to_vec(&ex).unwrap()).unwrap();
    ex["web"]["clientIds"]["ms"] = "00000000-0000-0000-0000-0000000000aa".into();
    ex["web"]["clientIds"]["naver"] = "test-naver-client".into();
    let cfg_ids = t.path().join("deploy.json");
    std::fs::write(&cfg_ids, serde_json::to_vec(&ex).unwrap()).unwrap();
    let cfg_none = t.path().join("no-such-deploy.json");
    let (cfg_ids, cfg_empty_ids, cfg_none) =
        (cfg_ids.display().to_string(), cfg_empty_ids.display().to_string(), cfg_none.display().to_string());
    let bin_ok = t.path().join("bin-ok");
    let bin_fail = t.path().join("bin-fail");
    for (d, body) in [
        (&bin_ok, "#!/bin/sh\necho '[\"https://x.test\", \"https://app.example.org\"]'\n"),
        (&bin_fail, "#!/bin/sh\necho \"ERROR: Please run 'az login' to setup account.\" >&2\nexit 1\n"),
    ] {
        std::fs::create_dir_all(d).unwrap();
        let f = d.join("az");
        std::fs::write(&f, body).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let path_ok = format!("{}:/usr/bin:/bin", bin_ok.display());
    let path_fail = format!("{}:/usr/bin:/bin", bin_fail.display());
    let path_none = "/usr/bin:/bin".to_string();

    let cases: Vec<(&str, &str, &str, &str, Option<&str>)> = vec![
        // (PATH, 네이버 모드, 원점 인자, 설정 파일, 기대 종료 코드)
        (&path_ok, "registered", "", &cfg_ids, Some("0")),
        (&path_ok, "slash", "", &cfg_ids, Some("1")),
        (&path_ok, "none", "https://x.test", &cfg_ids, Some("1")),
        (&path_ok, "fail", "https://new.example", &cfg_ids, Some("1")),
        (&path_fail, "registered", "", &cfg_ids, None),
        (&path_none, "fail", "", &cfg_ids, None),
        // client ID 가 비어 있으면 Microsoft·네이버를 건너뛴다(요청하지 않는다)
        (&path_ok, "none", "", &cfg_empty_ids, Some("0")),
        // 설정 파일이 없어도 인자가 있으면 돈다(ID 가 없으니 둘 다 건너뜀)
        (&path_ok, "none", "https://x.test", &cfg_none, Some("0")),
        // 설정도 인자도 없으면 아무 데도 요청하지 않고 2
        (&path_ok, "none", "", &cfg_none, Some("2")),
    ];
    for (path, mode, origin, cfg, want) in cases {
        let port = if mode == "fail" { closed_port() } else { naver_server(mode) };
        let mut args: Vec<&str> = vec![];
        if !origin.is_empty() {
            args.push(origin);
        }
        let env = [("PATH", path), ("NAVER_MODE", mode), ("TC_CONFIG", cfg)];
        let j = js_with(&[&pre_arg], &tool("check-origins"), &args, &env, &root());
        let mut ra = vec!["check-origins"];
        ra.extend(&args);
        let naver = format!("http://127.0.0.1:{port}/oauth2.0/authorize");
        let r = rs(&ra, &[("PATH", path), ("TC_NAVER_AUTHORIZE", &naver), ("TC_CONFIG", cfg)], &root());
        let label = format!("check-origins PATH={path} 네이버={mode} 원점={origin} 설정={cfg}");
        same(&label, &j.out, &r.out);
        if want == Some("2") {
            same(&format!("{label} (표준오류)"), &j.err, &r.err);
            assert!(r.out.is_empty() && r.err.contains("확인할 주소가 없습니다"), "{label}\n{}\n{}", r.out, r.err);
        }
        assert_eq!(j.code, r.code, "{label}\n{}\n{}", j.err, r.err);
        if let Some(w) = want {
            assert_eq!(r.code.map(|c| c.to_string()).as_deref(), Some(w), "{label}\n{}", r.out);
        }
    }
}
