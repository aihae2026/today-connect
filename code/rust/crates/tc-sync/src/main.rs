//! 오늘의연결 동기화 프로그램 — index.mjs 와 같은 시작 순서·인자·문구.
use serde_json::Value;
use std::path::Path;
use tc_sync::{app, config, js, log, paths, store};

fn mode_of(file: &Path) -> &'static str {
    match std::fs::read(file) {
        Ok(b) => {
            let s = String::from_utf8_lossy(&b);
            let s = s.strip_prefix('\u{FEFF}').unwrap_or(&s);
            match serde_json::from_str::<Value>(s) {
                Ok(v) if v.get("mode").and_then(|m| m.as_str()) == Some("pc") => "pc",
                _ => "server",
            }
        }
        Err(_) => "server",
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // 판 번호 — 작업공간 판(rust/Cargo.toml = 저장소 루트 VERSION)
    if args.iter().skip(1).any(|a| a == "--version") { println!("{}", env!("CARGO_PKG_VERSION")); return; }
    if let Some(i) = args.iter().position(|a| a == "--vector") {
        std::process::exit(tc_sync::vectors::cli(args.get(i + 1).map(|s| s.as_str()).unwrap_or("")));
    }
    let exe_dir = paths::exe_dir();
    // ★ bootlog — --background/--log-file 이면 콘솔 출력을 크기 상한 있는 로그 파일로
    if let Some(f) = log::log_file_from_args(&args, &exe_dir) { log::install(f); }
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio");
    let code = rt.block_on(start(args, exe_dir));
    std::process::exit(code);
}

async fn start(args: Vec<String>, exe_dir: std::path::PathBuf) -> i32 {
    if args.iter().any(|a| a == "--runtime-version") {
        // build.mjs 는 pcOk 로 판정하고 node 는 알림 문구에만 쓴다(버전 비교 없음) → "rust-<버전>"
        println!("{}", js::compact(&serde_json::json!({"node": format!("rust-{}", env!("CARGO_PKG_VERSION")), "pcOk": true})));
        return 0;
    }
    let file = paths::config_path(&args);
    let pc = args.iter().any(|a| a == "--migrate" || a == "--restore-backup" || a == "--pc");
    if pc || mode_of(&file) == "pc" {
        if !pc && args.iter().any(|a| a == "--once") { log::warn("PC 원본 모드에는 --once 가 없습니다(동기화가 상시 돕니다). 화면을 엽니다."); }
        return match tc_pc::run_with(exe_dir, file, args.clone(), Some(tc_sync::pc_auto::hook())).await {
            Ok(()) => 0,
            Err(e) => { log::error(&format!("\nPC 원본 프로그램을 시작하지 못했습니다: {}\n", e)); 1 }
        };
    }
    match server_mode(args, file).await {
        Ok(code) => code,
        Err(e) => { log::error(&format!("프로그램을 시작하지 못했습니다: {}", e)); 1 }
    }
}

async fn server_mode(args: Vec<String>, file: std::path::PathBuf) -> anyhow::Result<i32> {
    let conf = config::load(&file)?;
    let app = app::App::new(conf, file);

    if args.iter().skip(1).any(|a| a == "--once") {
        let r = if config::ready(&app.conf()) { app::once(&app, false).await } else { app::once(&app, false).await };
        if let Err(e) = &r { app.rt.lock().unwrap().error = serde_json::json!({"메시지": e.to_string()}); }
        return Ok(if r.is_err() { 1 } else { 0 });
    }

    let conf = app.conf();
    let port_v = app.port_value();
    let port: u16 = match &port_v { Value::Number(n) => n.as_u64().unwrap_or(8788) as u16, Value::String(s) => s.trim().parse().unwrap_or(8788), _ => 8788 };
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await;

    // 설정 전에도 화면을 먼저 열어 첫 연결을 화면에서 끝낸다.
    let a2 = app.clone();
    let scheduled = move || {
        let a = a2.clone();
        async move { if config::ready(&a.conf()) { let _ = app::once(&a, false).await; } }
    };
    let sync_expr = js::path(&conf, &["동기화", "주기"]).filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_else(|| "0 * * * *".into());
    let auto_expr = js::path(&conf, &["문자", "자동발송", "점검주기"]).filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_else(|| "*/10 * * * *".into());

    match listener {
        Ok(l) => {
            let a = app.clone();
            let svc = axum::Router::new().fallback(move |req: axum::extract::Request| { let a = a.clone(); async move { tc_sync::web::handle(a, port, req).await } });
            tokio::spawn(async move { let _ = axum::serve(l, svc).await; });
            tokio::spawn(scheduled());
            app::schedule(&sync_expr, scheduled.clone())?;
            let a3 = app.clone();
            app::schedule(&auto_expr, move || {
                let a = a3.clone();
                async move {
                    if config::ready(&a.conf()) { let _g = a.op.lock().await; app::auto_check_locked(&a).await; }
                }
            })?;
            banner(&app);
            std::future::pending::<()>().await;
            Ok(0)
        }
        Err(e) => {
            banner(&app);
            if e.kind() == std::io::ErrorKind::AddrInUse {
                log::error(&format!("\n담당자 화면을 열지 못했습니다 — 포트 {} 을 다른 프로그램이 쓰고 있습니다.", js::to_str(&port_v)));
                log::error("config.json 의 \"화면\": { \"포트\": ... } 를 다른 번호(예: 8790)로 바꿔 주십시오.\n");
            } else {
                log::error(&format!("담당자 화면 오류: {}", e));
            }
            Ok(1)
        }
    }
}

fn banner(app: &app::App) {
    let conf = app.conf();
    let p = |k: &[&str]| js::path(&conf, k).cloned().unwrap_or(Value::Null);
    log::log("\n오늘의연결 동기화 프로그램이 돌고 있습니다.");
    log::log(&format!("  담당자 화면 : http://localhost:{}", js::to_str(&app.port_value())));
    log::log(&format!("  저장 폴더   : {}", js::to_str(&p(&["폴더", "경로"]))));
    log::log(&format!("  회원명부    : {}", store::roster_file(&conf).display()));
    let old = config::old_creds(&conf);
    if !old.is_empty() {
        log::warn(&format!("  ⚠ config.json 에 옛 발송 자격이 남아 있습니다: {}", old.join(" · ")));
        log::warn("    이 프로그램은 그 값을 읽지 않습니다(발송은 서버가 기관 자격으로 합니다).");
        log::warn("    그래도 평문으로 남아 있으므로, 네이버 클라우드 콘솔에서 폐기·재발급해 서버에만 등록하고");
        log::warn("    이 파일의 그 네 줄은 지우십시오.");
    }
    let cloud = store::cloud_folder(&js::to_str(&p(&["폴더", "경로"])));
    if cloud.get("업무용") == Some(&Value::Bool(true)) {
        log::log(&format!("  보관 위치   : {} 업무용({}) — 기관 보관 원칙에 맞습니다", js::tpl(&cloud, "이름"), js::tpl(&cloud, "기관")));
        log::log("                한 기관 = 한 PC 를 지키십시오. 같은 계정을 두 PC 에서 쓰면 충돌 사본이 생깁니다");
    } else if !cloud.is_null() {
        log::warn(&format!("  ⚠ 자료 폴더가 {} 안에 있습니다{} —", js::tpl(&cloud, "이름"), if cloud.get("업무용") == Some(&Value::Bool(false)) { "(개인 계정)" } else { "" }));
        log::warn("    회원명부·연락메모가 기관이 관리하지 않는 저장소로 올라갈 수 있습니다.");
        log::warn("    기관 계정(업무용)인지 확인하십시오. 이 프로그램의 원칙은 '기관이 각자 보관' 입니다.");
    }
    log::log(&format!("  동기화 주기 : {}", js::path(&conf, &["동기화", "주기"]).filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_else(|| "0 * * * *".into())));
    let sms = p(&["문자"]);
    log::log(&format!("  문자        : {}", if js::truthy_k(&sms, "사용") { if js::truthy_k(&sms, "모의발송") { "모의발송(실제로 나가지 않음)" } else { "실발송" } } else { "꺼짐" }));
    let a = js::path(&sms, &["자동발송"]).cloned().unwrap_or(Value::Null);
    let auto = if js::truthy_k(&a, "로컬정지") { "이 PC 에서 정지시킴 (화면에서 풀 수 있습니다)".to_string() }
        else if js::truthy_k(&a, "사용") {
            let d = a.get("지연분").filter(|v| !v.is_null()).map(js::to_str).unwrap_or_else(|| "90".into());
            let m = a.get("하루최대").filter(|v| !v.is_null()).map(js::to_str).unwrap_or_else(|| "50".into());
            format!("켜짐 — 출석체크 제출 {}분 뒤 · 하루 최대 {}건", d, m)
        } else { "꺼짐 (기관 관리 화면 › 문자 › 자동 발송 장치에서 켭니다)".to_string() };
    log::log(&format!("  자동발송    : {}", auto));
    log::log("  발송 자격   : 서버가 보관합니다 — 이 PC 에는 없습니다\n");
}
