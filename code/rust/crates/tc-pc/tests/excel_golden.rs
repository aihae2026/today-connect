//! 골든 대조 — rust/golden/data/shared/schedule.json · rust/golden/data/pc/excel/* + JS tc-xlsx 교차 읽기(node 가 있으면).

use chrono::{TimeZone, Utc};
use serde_json::{json, Value};
use std::path::PathBuf;
use tc_pc::excel::folder_sync::{self as fsx, Opts};
use tc_pc::excel::xlsx as X;
use tc_pc::store::{open_store, PcStore, W};

fn golden() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../golden/data")
}
fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

#[test]
fn schedule_vectors() {
    let f = golden().join("shared/schedule.json");
    let Ok(text) = std::fs::read_to_string(&f) else {
        eprintln!("골든 없음: {}", f.display());
        return;
    };
    let cases: Vec<Value> = serde_json::from_str(&text).unwrap();
    let mut n = 0;
    for c in &cases {
        let i = &c["input"];
        let cal = if i["cal"].is_null() { X::empty_cal() } else { X::normalize_term_calendar(&i["cal"]) };
        let got: Value = match i["fn"].as_str().unwrap() {
            "scheduledOn" => json!(X::scheduled_on(&i["cls"], i["date"].as_str().unwrap_or(""))),
            "recentScheduleDates" => json!(X::recent_schedule_dates(&i["cls"], i["today"].as_str().unwrap(), i["count"].as_u64().unwrap_or(6) as usize, &cal)),
            "scheduleDatesBetween" => json!(X::schedule_dates_between(&i["cls"], i["from"].as_str().unwrap(), i["to"].as_str().unwrap(), &cal)),
            other => panic!("모르는 fn {}", other),
        };
        assert_eq!(got, c["output"], "{}", c["name"]);
        n += 1;
    }
    assert!(n > 10);
}

/// rust/conformance/pc-lib.mjs seedDb({excelExtras:true}) 와 같은 표본.
fn seed(s: &mut PcStore) {
    s.put_terms(&json!({ "terms": [{ "id": "t1", "name": "가짜학기", "start": "2026-01-01", "end": "2099-12-31", "breaks": [] }], "classOverrides": {} })).unwrap();
    let b = || W::src("bootstrap");
    s.upsert_class(&json!({ "id": "k1", "name": "가짜 노래교실", "day": "월", "recurrence": "weekly", "time": "10:00", "place": "1층", "tch": "강사A", "mgr": "담당B", "cap": 10 }), b()).unwrap();
    s.upsert_member(&json!({ "memberNo": "90001", "name": "홍길동", "phone": "010-0000-0001" }), b()).unwrap();
    s.upsert_member(&json!({ "memberNo": "90002", "name": "김가짜", "phone": "010-0000-0002" }), b()).unwrap();
    s.upsert_enrollment(&json!({ "classId": "k1", "memberNo": "90001", "status": "active" }), b().effective("2026-01-01")).unwrap();
    s.upsert_enrollment(&json!({ "classId": "k1", "memberNo": "90002", "status": "active" }), b().effective("2026-01-01")).unwrap();
    s.set_attendance(&json!({ "classId": "k1", "memberNo": "90001", "sessionDate": "2026-09-07", "roundNo": 36, "status": "출석", "recordedBy": "b" }), b()).unwrap();
    s.set_attendance(&json!({ "classId": "k1", "memberNo": "90002", "sessionDate": "2026-09-07", "roundNo": 36, "status": "결석", "recordedBy": "b" }), b()).unwrap();
    s.upsert_member(&json!({ "memberNo": "90003", "name": "=SUM(A1)", "phone": "010-0000-0003" }), b()).unwrap();
    s.upsert_enrollment(&json!({ "classId": "k1", "memberNo": "90003", "status": "active" }), b().effective("2026-01-01")).unwrap();
    s.upsert_class(&json!({ "id": "k2", "name": "가짜 \"체조\", 교실", "day": "수", "recurrence": "weekly", "time": "14:00", "place": "", "tch": "", "mgr": "", "cap": null }), b()).unwrap();
}

fn regenerate_sample() -> (tempfile::TempDir, Value) {
    let mut s = open_store(":memory:", "inst-a", false).unwrap();
    seed(&mut s);
    let d = tempfile::tempdir().unwrap();
    let now = Utc.with_ymd_and_hms(2026, 9, 16, 1, 0, 0).unwrap();
    let r = fsx::regenerate_with(&mut s, d.path(), "term", Some(None), now, &Opts { today: Some("2026-09-16".into()), actor: "excel".into(), institution: "가짜기관".into() }).unwrap();
    (d, r)
}

#[test]
fn excel_files_match_js_golden() {
    let g = golden().join("pc/excel");
    let Ok(m) = std::fs::read_to_string(g.join("manifest.json")) else {
        eprintln!("골든 없음");
        return;
    };
    let manifest: Value = serde_json::from_str(&m).unwrap();
    let (d, r) = regenerate_sample();
    assert_eq!(r, manifest["result"]);
    for n in ["수업.csv", "참여자.csv", "출결.csv", "읽어주세요.txt"] {
        let want = std::fs::read(g.join(n)).unwrap();
        let got = std::fs::read(d.path().join(n)).unwrap();
        assert_eq!(String::from_utf8_lossy(&got), String::from_utf8_lossy(&want), "{} 바이트가 JS 와 다르다", n);
    }
    // xlsx: 무압축 zip 이라 크기는 시각 칸과 무관하게 JS 와 같아야 한다.
    let xl = std::fs::read(d.path().join("현재출석.xlsx")).unwrap();
    assert_eq!(xl.len() as u64, manifest["files"]["현재출석.xlsx"]["bytes"].as_u64().unwrap());
}

fn node() -> Option<String> {
    let ok = std::process::Command::new("node").arg("--version").output().map(|o| o.status.success()).unwrap_or(false);
    ok.then(|| "node".to_string())
}

/// Rust 가 쓴 xlsx 를 JS tc-xlsx 가 같은 값으로 읽고, JS 가 쓴(압축 포함) xlsx 를 Rust 가 같은 값으로 읽는다.
#[test]
fn xlsx_cross_read_with_js() {
    let Some(node) = node() else {
        eprintln!("node 없음 — 건너뜀");
        return;
    };
    let txlsx = root().join("deploy/tc-xlsx.js");
    if !txlsx.exists() {
        eprintln!("tc-xlsx.js 없음");
        return;
    }
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/gen/excel-xcheck.mjs");
    let (d, _) = regenerate_sample();
    let ours = d.path().join("현재출석.xlsx");
    let js_out = d.path().join("js.xlsx");
    let out = std::process::Command::new(&node).arg(&script).arg(&txlsx).arg(&ours).arg(&js_out).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let js: Value = serde_json::from_slice(&out.stdout).unwrap();
    // ① JS 가 읽은 우리 파일 == 우리가 읽은 우리 파일
    let mine = X::xlsx_parse(&std::fs::read(&ours).unwrap()).unwrap();
    assert_eq!(X::sheets_to_value(&mine), js["readOurs"]);
    // ② JS 가 쓴(deflate) 파일 == JS 가 읽은 그 파일
    let theirs = X::xlsx_parse(&std::fs::read(&js_out).unwrap()).unwrap();
    assert_eq!(X::sheets_to_value(&theirs), js["readTheirs"]);
    // ③ 같은 시트로 만든 무압축 xlsx 는 바이트가 같다(같은 시각대에서)
    let same = X::xlsx_blob(&theirs, Utc.with_ymd_and_hms(2026, 9, 16, 1, 0, 0).unwrap());
    let js_plain = std::fs::read(d.path().join("js.xlsx.plain")).unwrap();
    assert_eq!(same, js_plain, "무압축 xlsx 바이트가 JS 와 다르다");
}

#[test]
fn csv_cell_rules() {
    let c = |v: Value| X::csv_cell(&v);
    assert_eq!(c(json!("=1+2")), "'=1+2");
    assert_eq!(c(json!("-5")), "-5");
    assert_eq!(c(json!("+3.5")), "+3.5");
    assert_eq!(c(json!("-abc")), "'-abc");
    assert_eq!(c(json!("'=x")), "''=x");
    assert_eq!(c(json!("@a,b")), "\"'@a,b\"");
    assert_eq!(c(json!(-5)), "-5");
    assert_eq!(c(json!("a\"b")), "\"a\"\"b\"");
    assert_eq!(c(json!(null)), "");
}
