//! PC 원본 모드 실행 (agent/src/pc/app/main.mjs + src/index.mjs 의 PC 분기). 콘솔 안내·신호·종료 순서.
use super::index::{start_pc_app, StartOptions};
use super::session;
use std::path::PathBuf;

fn flag(args: &[String], name: &str) -> bool {
    args.iter().any(|a| a == name)
}

/// tc-sync 가 PC 모드로 넘길 때 부른다. `--migrate`·`--restore-backup` 도 여기서 처리한다(같은 실행 파일).
pub async fn run(exe_dir: PathBuf, config_path: PathBuf, args: Vec<String>, on_ready: Option<super::index::ReadyHook>) -> anyhow::Result<()> {
    if args.iter().any(|a| a == "--migrate") {
        // JS 는 process.argv.slice(2) 전체를 읽는다 — --migrate 앞의 --config 도 살린다. argv[0](실행 파일)은 뺀다.
        let skip = usize::from(args.first().map(|a| !a.starts_with("--")).unwrap_or(false));
        let rest: Vec<String> = args.iter().skip(skip).filter(|a| *a != "--migrate").cloned().collect();
        let code = crate::migration::run_cli(rest).await;
        std::process::exit(code);
    }
    if flag(&args, "--restore-backup") {
        let code = super::restore::run_cli(&args, &exe_dir);
        std::process::exit(code);
    }
    // --once 경고는 tc-sync(진입점)가 이미 찍는다.
    let code = pc_main_open(config_path, on_ready, flag(&args, "--open")).await;
    std::process::exit(code);
}

/// PC원본실행 — 끝날 때까지 기다리고 종료 코드를 돌려준다.
pub async fn pc_main(config_file: PathBuf) -> i32 {
    pc_main_with(config_file, None).await
}

pub async fn pc_main_with(config_file: PathBuf, on_ready: Option<super::index::ReadyHook>) -> i32 {
    pc_main_open(config_file, on_ready, false).await
}

/// `--open`: 화면을 1회용 실행 토큰(session.rs)을 붙인 주소로 연다 — 다른 OS 계정은 열쇠 파일을 못 읽어 토큰을 못 만든다.
/// 이미 켜져 있으면(running) 그 프로그램의 열쇠 파일을 읽어 화면만 열고 0 으로 끝난다(바탕화면 바로가기용).
pub async fn pc_main_open(config_file: PathBuf, on_ready: Option<super::index::ReadyHook>, open: bool) -> i32 {
    let mut o = StartOptions::new(config_file.clone());
    o.on_ready = on_ready;
    let app = match start_pc_app(o).await {
        Ok(a) => a,
        Err(e) => {
            if e.code == "running" {
                if open {
                    let key = session::read_key(&session::key_file_for(&config_file));
                    let port = super::config::load_pc_config(&config_file, false).map(|c| c.port).unwrap_or(super::config::DEFAULT_PORT);
                    if key.is_some() {
                        println!("이미 켜져 있는 PC 원본 프로그램의 화면을 엽니다.");
                        session::open_browser(&session::launch_url(&session::screen_base(port), key.as_deref()));
                        return 0;
                    }
                }
                eprintln!("\n{}", e.message);
                eprintln!("이미 켜져 있는 프로그램의 화면은 바탕화면의 오늘의연결 화면 열기 바로가기(또는 이 실행 파일 --open)로 여세요.\n");
                return 0;
            }
            eprintln!("\nPC 원본 프로그램을 시작하지 못했습니다: {}", e.message);
            if e.code == "PORT_IN_USE" {
                eprintln!("설정 파일의 \"port\" 를 바꾸거나 옛 동기화 프로그램을 끈 뒤 다시 켜 주세요.");
            }
            return 1;
        }
    };
    let c = &app.conf;
    println!("\n오늘의연결 PC 원본 프로그램이 돌고 있습니다.");
    println!("  담당자 화면 : {} (화면 열기: 이 실행 파일 --open — 다른 Windows 계정에서는 열리지 않습니다)", session::screen_base(c.port));
    println!("  설정 파일   : {}", if c.file.is_empty() { config_file.display().to_string() } else { c.file.clone() });
    if app.core.is_none() {
        let reason = app.ready.get("reason").and_then(|v| v.as_str()).unwrap_or("");
        if reason == "config" {
            let miss = if c.missing.is_empty() { "-".to_string() } else { c.missing.join(", ") };
            println!("  상태        : 준비 전 — 설정에 빠진 값 {} {}", miss, c.problems.join(" "));
        } else {
            println!("  상태        : 준비 전 — 초기 이행이 필요합니다(화면 안내 참고)");
        }
        println!("  동기화      : 멈춤(준비가 끝나면 프로그램을 다시 켜 주세요)\n");
    } else {
        println!("  원본 DB     : {}", c.db);
        println!("  백업 폴더   : {}", c.backup_directory);
        println!("  엑셀 폴더   : {}", c.excel_directory);
        println!("  서버        : {}\n", c.server);
    }
    if open {
        session::open_browser(&session::launch_url(&session::screen_base(app.port()), Some(app.auth.key())));
    }
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    *app.shutdown_tx.lock().unwrap() = Some(tx.clone());
    spawn_signals(tx);
    let sig = rx.recv().await.unwrap_or_else(|| "SIGTERM".into());
    println!("\n[{}] 끄는 중입니다 — 동기화를 멈추고 백업을 마친 뒤 닫습니다.", sig);
    app.stop().await;
    0
}

fn spawn_signals(tx: tokio::sync::mpsc::UnboundedSender<String>) {
    let t = tx.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            let _ = t.send("SIGINT".into());
        }
    });
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        for (kind, name) in [(SignalKind::terminate(), "SIGTERM"), (SignalKind::hangup(), "SIGHUP")] {
            let t = tx.clone();
            if let Ok(mut s) = signal(kind) {
                tokio::spawn(async move {
                    if s.recv().await.is_some() {
                        let _ = t.send(name.into());
                    }
                });
            }
        }
    }
    #[cfg(windows)]
    {
        let t = tx.clone();
        if let Ok(mut s) = tokio::signal::windows::ctrl_break() {
            tokio::spawn(async move {
                if s.recv().await.is_some() {
                    let _ = t.send("SIGBREAK".into());
                }
            });
        }
        let t = tx.clone();
        if let Ok(mut s) = tokio::signal::windows::ctrl_close() {
            tokio::spawn(async move {
                if s.recv().await.is_some() {
                    let _ = t.send("SIGHUP".into());
                }
            });
        }
    }
}
