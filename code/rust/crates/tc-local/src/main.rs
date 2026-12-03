//! 오늘의연결 로컬 서버(local-first) — agent/src/local-first/service.mjs 의 Rust 재작성.
//!
//! 사용법:
//!   todaysconnection-local [--open]                         서비스 시작(포트 TC_LOCAL_PORT, 기본 8789)
//!   todaysconnection-local restore <설정> <백업> <새DB>      scripts/restore-local-first.mjs 와 같은 복원

mod acl;
mod crypto;
mod database;
mod jsutil;
mod restore;
mod service;
mod session;
mod vectors;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // 판 번호 — 작업공간 판(rust/Cargo.toml = 저장소 루트 VERSION)
    if args.iter().any(|a| a == "--version") { println!("{}", env!("CARGO_PKG_VERSION")); return; }
    if args.first().map(|a| a == "restore").unwrap_or(false) {
        std::process::exit(restore::cli(&args[1..]));
    }
    if args.first().map(|a| a == "--vector").unwrap_or(false) {
        std::process::exit(vectors::cli(args.get(1).map(|s| s.as_str()).unwrap_or("")));
    }
    let open = args.iter().any(|a| a == "--open");
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio");
    let code = rt.block_on(service::start(open));
    if code != 0 {
        // 실행 파일을 바로가기로 켰다면 창이 곧바로 닫혀 문구를 못 읽는다(JS 의 process.pkg 분기).
        // Windows 에서 이 프로세스만 붙은 콘솔(= 더블클릭·바로가기로 새로 열린 창)일 때만 잠시 보여 준다.
        #[cfg(windows)]
        if own_console() {
            eprintln!("이 창은 1분 뒤 닫힙니다.");
            std::thread::sleep(std::time::Duration::from_secs(60));
        }
        std::process::exit(code);
    }
    std::process::exit(0);
}

/// 콘솔 창을 이 프로세스 혼자 쓰고 있는지(터미널에서 실행했으면 셸도 붙어 있어 2 이상).
#[cfg(windows)]
fn own_console() -> bool {
    let mut ids = [0u32; 4];
    let n = unsafe { windows_sys::Win32::System::Console::GetConsoleProcessList(ids.as_mut_ptr(), ids.len() as u32) };
    n == 1
}
