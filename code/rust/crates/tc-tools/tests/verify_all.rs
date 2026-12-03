//! verify-all 차등 시험 — 도구별 합계 줄과 총합 줄·종료 코드가 JS 판과 같은가.
//! (실패한 도구의 출력 덤프는 표준출력·표준오류가 섞이는 순서가 실행마다 달라 비교하지 않는다.)

mod common;
use common::*;

fn summary(s: &str) -> Vec<String> {
    s.lines().filter(|l| (l.starts_with("  ") && l.contains(" 통과 · ")) || l.starts_with("══ 합계")).map(String::from).collect()
}

#[test]
fn verify_all_summary_matches_js() {
    if node().is_none() || !has_jsdom() {
        return skip("node 또는 jsdom 없음");
    }
    let j = js(&tool("verify-all"), &[], &[], &root().join("backend-base"));
    let r = rs(&["verify-all"], &[], &root().join("backend-base"));
    let (sj, sr) = (summary(&j.out), summary(&r.out));
    assert_eq!(sj.len(), 8, "{}", j.out);
    same("verify-all 합계", &sj.join("\n"), &sr.join("\n"));
    assert_eq!(j.code, r.code);
}

#[test]
fn verify_all_native_only_runs_without_node() {
    let r = rs(&["verify-all", "--native-only"], &[("PATH", "/usr/bin:/bin")], &root());
    let s = summary(&r.out);
    assert_eq!(s.len(), 5, "jsdom 전용 3개를 뺀 4개 + 합계\n{}", r.out);
    assert!(s.iter().any(|l| l.contains("폐기 자원 참조")));
    assert!(!r.out.contains("실행 못함"), "node 를 부르면 안 된다\n{}", r.out);
}
