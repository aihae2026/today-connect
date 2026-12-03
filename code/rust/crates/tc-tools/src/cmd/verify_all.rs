//! verify-all.mjs — 검증 도구를 한 번에 돌리고 합계만 보여 준다.
//!
//! 순수 정적·네트워크 도구(worker-contract · stale-refs · check-origins)는 이 바이너리의 하위 명령으로 돌린다.
//! 정본을 jsdom 으로 실행해야 결론이 나오는 도구(화면 전환·출결 저장·화면 표시·폴더 동기화·출결 계약 §4~8·
//! 그 변이 시험)는 JS 와 같은 결론을 내려면 JS 엔진+DOM 이 필요하므로 `node` 로 JS 판을 부른다.
//! `--native-only` 를 주면 node 없이 Rust 하위 명령만 돌린다(출결 계약·화면 표시는 정적 부분만).

use crate::js;
use crate::paths;
use std::process::{Command, Stdio};

enum How {
    Native(&'static str),
    Node,
    /// node 가 기본, --native-only 면 이 하위 명령(부분 검사)
    NodeOr(&'static str),
}

pub fn run(args: &[String]) -> i32 {
    let root = paths::root();
    let native_only = args.iter().any(|a| a == "--native-only");
    let mut tools: Vec<(&str, &str, How)> = vec![
        ("verify-screen-transitions.mjs", "화면 전환 (프론트)", How::Node),
        ("verify-attendance-save.mjs", "출결 저장·새로고침 (프론트)", How::Node),
        ("verify-ui-changes.mjs", "화면 표시 (프론트)", How::NodeOr("verify-ui-changes")),
        ("verify-folder-sync.mjs", "폴더 양방향 동기화 (엑셀 읽기·쓰기)", How::Node),
        ("verify-attendance-contract.mjs", "출결 저장 계약 C1·C2 (세 경로 본문)", How::NodeOr("verify-attendance-contract")),
        ("verify-worker-contract.mjs", "워커↔정본 출결 API 필드 계약", How::Native("verify-worker-contract")),
        ("verify-stale-refs.mjs", "폐기 자원 참조 (삭제된 원본 주소·DB)", How::Native("verify-stale-refs")),
    ];
    if args.iter().any(|a| a == "--with-origins") {
        tools.push(("check-origins.mjs", "로그인 3사 오리진 등록 (네트워크 필요)", How::Native("check-origins")));
    }
    if args.iter().any(|a| a == "--with-mutations") {
        tools.push(("verify-contract-mutations.mjs", "계약 검사 변이 시험 (검사가 결함을 잡는가)", How::NodeOr("verify-contract-mutations")));
    }
    if native_only {
        tools.retain(|t| !matches!(t.2, How::Node));
    }

    let exe = std::env::current_exe().expect("실행 파일 경로");
    let run_one = |file: &str, how: &How| -> (Option<i32>, String) {
        let mut cmd = match how {
            How::Native(sub) => {
                let mut c = Command::new(&exe);
                c.arg(sub).env("TC_ROOT", &root);
                c
            }
            How::NodeOr(sub) if native_only => {
                let mut c = Command::new(&exe);
                c.arg(sub).env("TC_ROOT", &root);
                c
            }
            _ => {
                let mut c = Command::new("node");
                c.arg(root.join("backend-base/tools").join(file));
                c
            }
        };
        match cmd.stdin(Stdio::null()).output() {
            Ok(o) => (o.status.code(), format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr))),
            Err(e) => (Some(1), format!("실행 못함: {e}")),
        }
    };

    let pass_re = js::re(r"(?m)^[ \t]*[✓✔][ \t]");
    let fail_re = js::re(r"(?m)^[ \t]*[✗✘][ \t]");
    let count = |out: &str, r: &fancy_regex::Regex| r.find_iter(out).count();
    let (mut total_pass, mut total_fail) = (0, 0);
    let mut broken: Vec<(String, String)> = Vec::new();
    println!();
    for (file, label, how) in &tools {
        let (code, out) = run_one(file, how);
        let p = count(&out, &pass_re);
        let f = count(&out, &fail_re);
        total_pass += p;
        total_fail += f;
        let mark = if code == Some(0) { "통과" } else { "실패" };
        println!("  {} {} {}", js::pad_end(label, 34), js::pad_end(&format!("{p} 통과 · {f} 실패"), 20), mark);
        if code != Some(0) {
            broken.push((file.to_string(), out));
        }
    }
    for (file, out) in &broken {
        println!("\n──── {file} 출력 ────\n{}", js::trim(out));
    }
    println!(
        "\n══ 합계: {total_pass} 통과 · {total_fail} 실패 · 도구 {}개 중 {}개 통과 ══\n",
        tools.len(),
        tools.len() - broken.len()
    );
    if broken.is_empty() { 0 } else { 1 }
}
