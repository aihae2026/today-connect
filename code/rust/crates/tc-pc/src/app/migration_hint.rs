//! 초기 이행 안내 (agent/src/pc/app/migration-hint.mjs).
use super::config::PcConfig;
use serde_json::{json, Value};
use std::path::Path;

fn q(v: &str) -> String {
    format!("\"{}\"", v.replace('"', ""))
}

/// packaged = 실행 파일로 설치됨(Rust 는 늘 실행 파일이다).
pub fn cli_hint(conf: &PcConfig, exe: &str) -> Value {
    let run = format!("{} --migrate", q(exe));
    let cfg = if !conf.file.is_empty() { format!(" --config {}", q(&conf.file)) } else { " --config <설정 파일>".into() };
    let legacy = if conf.sync_key_from == "기관.동기화키" && !conf.file.is_empty() { format!(" --legacy-config {}", q(&conf.file)) } else { String::new() };
    let or = |s: &str, d: &str| if s.is_empty() { d.to_string() } else { s.to_string() };
    let base = format!("{}{}{} --institution {} --db {}", run, cfg, legacy, or(&conf.institution, "<기관코드>"), q(&or(&conf.db, "<원본 DB 파일>")));
    let server = format!(
        "--from-server --server {} --backup-dir {} --approval-code <승인코드>",
        or(&conf.server, "<서버 주소>"),
        q(&or(&conf.backup_directory, "<백업 폴더>"))
    );
    let dbdir = Path::new(if conf.db.is_empty() { "." } else { &conf.db }).parent().map(|p| p.display().to_string()).unwrap_or_else(|| ".".into());
    let dbdir = if dbdir.is_empty() { ".".to_string() } else { dbdir };
    let review = Path::new(&dbdir).join("이관검토").display().to_string();
    json!({
        "순서": [
            "① 기관 웹 관리 화면의 보안 책갈피에서 [동기화 키] 칸을 펼치고, 그 아래 [원본 PC 전환]의 [원본 PC로 전환 시작]을 누르고 8자리 승인 코드를 받습니다(30분 동안 유효 — 지나면 같은 자리에서 새 코드를 받습니다).",
            "② 이 화면 아래 [프로그램 끄기] 를 눌러 이 프로그램을 끕니다(작업 관리자로 강제로 끄지 마십시오 — 5분 뒤 저절로 다시 켜져 이행과 겹칩니다). 이행 중에는 원본 DB 를 두 프로그램이 함께 열면 안 됩니다.",
            "③ PowerShell 에서 아래 \"미리 보기\" 명령으로 결과를 먼저 확인합니다(아무것도 바꾸지 않습니다).",
            "④ 이상이 없으면 \"실제 이행\" 명령을 실행합니다. 끝나면 같은 창에서 schtasks /run /tn \"오늘의연결 동기화\" 로 프로그램을 다시 켜거나 PC 에 다시 로그인합니다.",
        ],
        "미리보기": format!("{} {}", base, server),
        "실제이행": format!("{} {} --commit", base, server),
        "옛자료": [format!("{} --from-csv {} --out {} --commit", base, q(&or(&conf.excel_directory, "<옛 자료 폴더>")), q(&review))],
        "동기화키": if !conf.sync_key.is_empty() {
            if conf.sync_key_from == "env" { "환경변수 TC_SYNC_KEY 에서 읽었습니다." } else { "설정 파일에 있습니다." }
        } else { "설정 파일에 syncKey 가 없습니다. 관리 화면에서 발급한 키를 넣거나 환경변수 TC_SYNC_KEY 로 주십시오." },
    })
}
