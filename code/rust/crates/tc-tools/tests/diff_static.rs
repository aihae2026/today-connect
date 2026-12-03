//! 정적 검사 도구 차등 시험: verify-stale-refs · verify-worker-contract · verify-attendance-contract(§1~3)
//! · verify-ui-changes(§4~6) · verify-contract-mutations — 실제 저장소와 고의로 망가뜨린 사본 둘 다.

mod common;
use common::*;
use std::path::Path;

/// JS 출력에서 §4 이후(동적 검사)를 떼고, Rust 출력에서도 §4 이후(생략 안내)를 뗀다.
fn static_part(s: &str) -> String {
    let mut out = String::new();
    for l in s.lines() {
        if l.starts_with("▌4") {
            break;
        }
        out.push_str(l);
        out.push('\n');
    }
    out
}
fn fx(name: &str) -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name)
}

#[test]
fn stale_refs_matches_js_on_repo() {
    if node().is_none() {
        return skip("node 없음");
    }
    let j = js(&tool("verify-stale-refs"), &[], &[], &root());
    let r = rs(&["verify-stale-refs"], &[], &root());
    same("verify-stale-refs", &j.out, &r.out);
    assert_eq!(j.code, r.code);
}

/// 변이: 작은 가짜 저장소에 폐기 이름을 코드 줄·주석 줄·접두 오탐 줄로 심는다. JS 도 같은 폴더를 보게
/// 도구 파일을 그 가짜 저장소의 backend-base/tools/ 로 복사해 돌린다.
#[test]
fn stale_refs_mutation_caught_like_js() {
    if node().is_none() {
        return skip("node 없음");
    }
    let t = Tmp::new("stale");
    let r0 = t.path();
    std::fs::create_dir_all(r0.join("backend-base/tools")).unwrap();
    std::fs::copy(tool("verify-stale-refs"), r0.join("backend-base/tools/verify-stale-refs.mjs")).unwrap();
    std::fs::create_dir_all(r0.join("deploy")).unwrap();
    std::fs::create_dir_all(r0.join("node_modules/x")).unwrap();
    std::fs::write(r0.join("node_modules/x/a.js"), "const u = \"https://todaysconnection.pages.dev\";\n").unwrap();
    std::fs::write(
        r0.join("deploy/a.js"),
        "// 그전 값은 todaysconnection-api 였다\nconst API = \"https://todaysconnection-api.workers.dev\";\n  * todaysconnection-control 은 주석\nconst ok = \"todaysconnection-apix\";\n\u{feff}const b = 'todaysconnection.pages.dev/x'; // 👀 이모지 뒤\n",
    )
    .unwrap();
    std::fs::write(r0.join("deploy/b.toml"), "database_name = \"todaysconnection-control\"\n# todaysconnection-control\n").unwrap();
    std::fs::write(r0.join("deploy/c.md"), "todaysconnection-api 는 .md 라 안 본다\n").unwrap();
    std::fs::write(r0.join("deploy/d.json"), "{ \"//주석\": \"todaysconnection-api\", \"k\": \"todaysconnection-api\" }\n").unwrap();
    let j = js(&r0.join("backend-base/tools/verify-stale-refs.mjs"), &[], &[], r0);
    let r = rs(&["verify-stale-refs"], &[("TC_ROOT", r0.to_str().unwrap())], r0);
    same("verify-stale-refs(변이)", &j.out, &r.out);
    assert_eq!(j.code, Some(1));
    assert_eq!(r.code, Some(1));
    assert!(r.out.contains("✗ todaysconnection-api — 2곳"), "{}", r.out);
    assert!(r.out.contains("✗ todaysconnection-control — 1곳"), "{}", r.out);
}

#[test]
fn worker_contract_matches_js_on_repo() {
    if node().is_none() {
        return skip("node 없음");
    }
    let j = js(&tool("verify-worker-contract"), &[], &[], &root());
    let r = rs(&["verify-worker-contract"], &[], &root());
    same("verify-worker-contract", &j.out, &r.out);
    assert_eq!(j.code, r.code);
}

#[test]
fn attendance_contract_static_matches_js_on_repo() {
    if node().is_none() || !has_jsdom() {
        return skip("node 또는 jsdom 없음(backend-base 에서 npm ci)");
    }
    let j = js(&tool("verify-attendance-contract"), &[], &[], &root());
    let r = rs(&["verify-attendance-contract"], &[], &root());
    same("verify-attendance-contract §1~3", &static_part(&j.out), &static_part(&r.out));
}

#[test]
fn ui_changes_source_checks_match_js_on_repo() {
    if node().is_none() || !has_jsdom() {
        return skip("node 또는 jsdom 없음");
    }
    // JS 는 파일마다 [동적 §1~3][소스 §4~6] 순서로 찍는다. 소스 검사 14줄만 뽑아 비교한다.
    let pick = |s: &str| -> String {
        let mut out = String::new();
        let mut on = false;
        for l in s.lines() {
            if l.contains("INST_SLUG 구역") {
                on = true;
            }
            if l.starts_with("===") || l.is_empty() {
                on = false;
            }
            if on && (l.starts_with("  ✔") || l.starts_with("  ✘")) {
                out.push_str(l);
                out.push('\n');
            }
        }
        out
    };
    let j = js(&tool("verify-ui-changes"), &[], &[], &root());
    let r = rs(&["verify-ui-changes"], &[], &root());
    let (pj, pr) = (pick(&j.out), pick(&r.out));
    assert_eq!(pj.lines().count(), 28, "JS 소스 검사 줄 수(14 × 2파일)\n{}", pj);
    same("verify-ui-changes §4~6", &pj, &pr);
}

/// 초록 고정본(fixtures)에서 JS·Rust 둘 다 통과 → 변이 14개를 하나씩 심고 둘의 출력을 비교한다.
#[test]
fn contract_tools_match_js_on_green_fixture_and_mutations() {
    if node().is_none() || !has_jsdom() {
        return skip("node 또는 jsdom 없음");
    }
    let canon = std::fs::read_to_string(fx("canon-green.html")).unwrap();
    let worker = std::fs::read_to_string(fx("attendance-green.js")).unwrap();
    // (id, 대상이 정본인가, from, to, all, Rust 정적 검사가 잡아야 하나)
    let muts: &[(&str, bool, &str, &str, bool, bool)] = &[
        ("M1", true, "roundNo: roundNoOf(sessionDate), sessionDate,", "roundNo: roundNoOf(sessionDate), sessionDate: [sessionDate],", false, false),
        ("M2", true, "const r = await putAttendance(cls, idx, list.map(", "const roundNo = idx + 1; const r = await putAttendance(cls, idx, list.map(", false, true),
        ("M3", true, "- ROUND_EPOCH_UTC) / 86400000 / 7) + 1;", "- ROUND_EPOCH_UTC) / 86400000 / 7) + 2;", false, false),
        ("M4", true, "const ROUND_EPOCH_UTC = Date.UTC(2026, 0, 1);", "const ROUND_EPOCH_UTC = Date.UTC(2026, 0, 5);", false, true),
        ("M5", true, "rows: rows.map(r => ({ memberNo: r.memberNo, status: r.status || \"\" })),", "rows: rows.filter(r => r.status).map(r => ({ memberNo: r.memberNo, status: r.status || \"\" })),", false, true),
        ("M6", true, "roundNo: roundNoOf(sessionDate), sessionDate,", "roundNo: colIdx + 1, sessionDate,", false, true),
        ("M7", false, "const rawRound = body.roundNo;", "const rawRound = Math.floor((Date.parse(body.sessionDate) - Date.UTC(2026, 0, 1)) / 86400000 / 7) + 1;", false, true),
        ("M8", true, "const j = await putAttendance(cls, colIdx, [{ memberNo: row.memberNo, status }]);", "const j = await api(\"/api/attendance\", { method:\"PUT\", body:{ classId: cls.id, roundNo: colIdx+1, sessionDate: sessionDateOf(cls, colIdx), rows:[{ memberNo: row.memberNo, status }] } });", false, true),
        ("W1", false, "ok: true, saved, deleted, skipped,", "ok: true, saved, deleted, skippedRows: skipped,", false, true),
        ("W2", false, "ok: true, saved, deleted, skipped,", "ok: true, saved, skipped,", false, true),
        ("W3", true, "if((j.skipped || []).length) throw new Error(`${row.name}", "if((j.skippedRows || []).length) throw new Error(`${row.name}", false, true),
        ("W4", false, "for (const f of [\"classId\", \"roundNo\", \"sessionDate\", \"rows\"])", "for (const f of [\"classId\", \"roundNo\", \"rows\"])", false, true),
        ("W5", true, "roundNo: roundNoOf(sessionDate), sessionDate,", "roundNo: roundNoOf(sessionDate), date: sessionDate,", false, true),
        ("W6", false, "row.status", "row.state", true, true),
    ];
    let t = Tmp::new("contract");
    let cf = t.path().join("canon.html");
    let wf = t.path().join("attendance.js");
    let run_both = |label: &str| -> (bool, bool) {
        let a = [format!("--canon={}", cf.display()), format!("--worker={}", wf.display())];
        let a: Vec<&str> = a.iter().map(|s| s.as_str()).collect();
        let jw = js(&tool("verify-worker-contract"), &a, &[], &root());
        let mut ra = vec!["verify-worker-contract"];
        ra.extend(&a);
        let rw = rs(&ra, &[], &root());
        same(&format!("{label} worker-contract"), &jw.out, &rw.out);
        assert_eq!(jw.code, rw.code, "{label} worker-contract 종료 코드");
        let ja = js(&tool("verify-attendance-contract"), &a, &[], &root());
        ra[0] = "verify-attendance-contract";
        let rat = rs(&ra, &[], &root());
        same(&format!("{label} attendance-contract §1~3"), &static_part(&ja.out), &static_part(&rat.out));
        (rw.code != Some(0), rat.code != Some(0))
    };
    std::fs::write(&cf, &canon).unwrap();
    std::fs::write(&wf, &worker).unwrap();
    let (w0, a0) = run_both("초록");
    assert!(!w0 && !a0, "초록 고정본은 둘 다 통과해야 한다");
    for (id, on_canon, from, to, all, rust_catches) in muts {
        let src = if *on_canon { &canon } else { &worker };
        let n = src.matches(from).count();
        assert!(n == 1 || (*all && n >= 1), "{id}: 고정본에 치환 대상이 {n}곳");
        let m = src.replace(from, to);
        std::fs::write(&cf, if *on_canon { &m } else { &canon }).unwrap();
        std::fs::write(&wf, if *on_canon { &worker } else { &m }).unwrap();
        let (w, a) = run_both(id);
        assert_eq!(w || a, *rust_catches, "{id}: Rust 정적 검사가 잡았나 = {}", w || a);
    }
}

#[test]
fn mutations_tool_matches_js_on_repo() {
    if node().is_none() || !has_jsdom() {
        return skip("node 또는 jsdom 없음");
    }
    // 폴더 이름(난수)과 "N건 잡음" 의 N(동적 검사 몫만큼 JS 가 많다)은 다를 수 있다 — 그 둘만 지운다.
    let norm = |s: &str| -> String {
        let n = fancy_regex::Regex::new(r"가 \d+건 잡음").unwrap();
        s.lines()
            .filter(|l| !l.starts_with("변이 사본 폴더:"))
            .map(|l| n.replace_all(l, "가 N건 잡음").into_owned())
            .collect::<Vec<_>>()
            .join("\n")
    };
    let j = js(&tool("verify-contract-mutations"), &[], &[], &root());
    let r = rs(&["verify-contract-mutations"], &[], &root());
    same("verify-contract-mutations", &norm(&j.out), &norm(&r.out));
    assert_eq!(j.code, r.code);
}
