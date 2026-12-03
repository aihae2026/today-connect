//! tc-tools — backend-base 의 개발용 Node 점검 도구·스크립트를 하나로 모은 네이티브 바이너리.
//!
//! JS 판(backend-base/tools/*.mjs · scripts/*.mjs · worker/scripts/*.mjs)이 기준(오라클)이다.
//! 출력·종료 코드를 JS 와 같게 맞추고, rust/crates/tc-tools/tests/ 의 차등 시험이 그것을 확인한다.
//!
//! 사용: tc-tools <하위명령> [인자…]   (하위 명령 이름 = JS 파일 이름에서 .mjs 를 뗀 것)

mod cmd;
mod js;
mod paths;

use std::process::ExitCode;

const HELP: &str = "tc-tools <하위명령> [인자…]

점검 도구 (backend-base/tools)
  verify-all [--with-origins] [--with-mutations]
  verify-stale-refs
  verify-worker-contract [--canon=<html>] [--worker=<attendance.js>]
  verify-attendance-contract [--canon=<html>] [--worker=<attendance.js>]   (§1~3 정적 검사만 — §4~8 은 jsdom 필요)
  verify-ui-changes                                                        (§4~6 소스 검사만 — §1~3 은 jsdom 필요)
  verify-contract-mutations
  verify-deploy-state [API_BASE] [FRONT_BASE]
  check-origins [origin]
  db-viewer --db <sqlite 파일>        (JS 판의 api/db.mjs 가 저장소에 없다 — 로컬 sqlite 로 본다)

스크립트 (backend-base/scripts) — 기본 --dry-run(실행할 SQL 만 보여 줌). 실제 실행은 --execute(sqlcmd 필요)
  apply-schema | seed-admin <email> [note] | grant-managed-identity <이름>
  init-local-db | import-institution-data [--classes f] [--members f] [--roster f] [--sqlite <db>]

열쇠 생성 (backend-base/worker/scripts)
  gen-name-kek                 NAME_KEK 을 화면(표준출력)으로만 낸다
  gen-vapid [--out <파일>]     공개키는 화면, 비밀키 JWK 는 0600 파일로만 쓴다(JS 와 같음)

공통: --root <저장소 루트>  (생략 시 현재 폴더에서 위로 backend-base/tools 를 찾는다. 환경변수 TC_ROOT 도 된다)
";

fn main() -> ExitCode {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(i) = args.iter().position(|a| a == "--root") {
        if i + 1 < args.len() {
            std::env::set_var("TC_ROOT", &args[i + 1]);
            args.drain(i..=i + 1);
        }
    }
    if let Some(i) = args.iter().position(|a| a.starts_with("--root=")) {
        let v = args.remove(i);
        std::env::set_var("TC_ROOT", &v[7..]);
    }
    let Some(sub) = args.first().cloned() else {
        print!("{HELP}");
        return ExitCode::from(2);
    };
    let rest = args[1..].to_vec();
    let code = match sub.trim_end_matches(".mjs") {
        "verify-all" => cmd::verify_all::run(&rest),
        "verify-stale-refs" => cmd::stale_refs::run(&rest),
        "verify-worker-contract" => cmd::worker_contract::run(&rest),
        "verify-attendance-contract" => cmd::attendance_contract::run(&rest),
        "verify-ui-changes" => cmd::ui_changes::run(&rest),
        "verify-contract-mutations" => cmd::mutations::run(&rest),
        "verify-deploy-state" => cmd::deploy_state::run(&rest),
        "check-origins" => cmd::check_origins::run(&rest),
        "db-viewer" => cmd::db_viewer::run(&rest),
        "apply-schema" | "seed-admin" | "grant-managed-identity" | "init-local-db" | "import-institution-data" => {
            cmd::mssql::run(sub.trim_end_matches(".mjs"), &rest)
        }
        "gen-name-kek" => cmd::keys::gen_name_kek(&rest),
        "gen-vapid" => cmd::keys::gen_vapid(&rest),
        "verify-screen-transitions" | "verify-attendance-save" | "verify-folder-sync" | "verify-folder-sync-tcxlsx" => {
            eprintln!(
                "{sub}: Rust 판이 없습니다 — 정본 JS 를 실제로 실행(jsdom·tc-xlsx.js)해야 하는 검사입니다.\n  node backend-base/tools/{}.mjs 로 돌리십시오.",
                sub.trim_end_matches(".mjs")
            );
            2
        }
        "-h" | "--help" | "help" => {
            print!("{HELP}");
            0
        }
        other => {
            eprintln!("알 수 없는 하위 명령: {other}\n");
            eprint!("{HELP}");
            2
        }
    };
    use std::io::Write;
    let _ = std::io::stdout().flush();
    ExitCode::from(code as u8)
}
