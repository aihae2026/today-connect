//! 초기 이행 — agent/test/pc-migration.test.mjs 의 시나리오를 옮겼다(가짜 서버 = tests/support/mig_fake.rs).
//! CLI 시험은 이 시험 실행 파일을 자식 프로세스로 다시 띄워(`cli_child`) run_cli 를 돌린다(표준출력·종료 코드·환경변수 격리).

#[path = "support/mig_fake.rs"]
mod mig_fake;

use mig_fake::{dataset, start, FakeOpts, REAL_NAME};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tc_pc::js;
use tc_pc::migration::*;
use tc_pc::store::{open_store, random_key, PcStore, W};

const PARTS_ALL: [&str; 8] = PARTS;

fn sha(s: &str) -> String {
    js::sha256_hex(s.as_bytes())
}
fn tmp() -> tempfile::TempDir {
    tempfile::Builder::new().prefix("tc-pc-migration-").tempdir().unwrap()
}
fn quiet() -> impl Fn(&str) + Send + Sync {
    |_l: &str| {}
}
fn client(base: &str, retries: u32) -> BootstrapClient {
    BootstrapClient::new(base, "tcsync_test", "install-1", "12345678").unwrap().with_retries(retries, 5)
}
fn backup(dir: &Path) -> BackupTarget {
    BackupTarget { backup_directory: dir.join("backup").display().to_string(), backup_key: random_key() }
}
fn opts<'a>(log: &'a (dyn Fn(&str) + Send + Sync), b: Option<BackupTarget>) -> BootstrapOpts<'a> {
    let mut o = BootstrapOpts::new(log);
    o.backup = b;
    o
}
fn meta(st: &PcStore, k: &str) -> Option<String> {
    st.get_meta(k).unwrap().filter(|s| !s.is_empty())
}
fn counts(st: &PcStore) -> Value {
    st.counts().unwrap()
}

#[test]
fn contract_hash_and_rows() {
    let rows = dataset()["attendance"].as_array().unwrap().clone();
    let server_way = sha(&rows.iter().map(js::stringify).collect::<Vec<_>>().join("\n"));
    assert_eq!(hash_rows(&rows), server_way);
    let round: Vec<Value> = serde_json::from_str(&js::stringify(&json!(rows))).unwrap();
    assert_eq!(hash_rows(&round), server_way, "HTTP 왕복(JSON.parse)을 거쳐도 같다");
    let mut rev = rows.clone();
    rev.reverse();
    assert_ne!(hash_rows(&rev), server_way);
    assert_eq!(hash_rows(&[]), sha(""));
    assert_eq!(rows_text(&[json!({ "a": 1 }), json!({ "b": null })]), "{\"a\":1}\n{\"b\":null}");
    assert_eq!(normalize_row("members", &json!({ "memberNo": "M1", "name": "x" })).unwrap(), json!({ "memberNo": "M1", "name": "x", "nameBroken": false }));
    assert_eq!(normalize_row("members", &json!({ "member_no": "M1", "name": "", "nameBroken": true })).unwrap(), json!({ "memberNo": "M1", "name": null, "nameBroken": true }));
    let t = normalize_row("terms", &dataset()["terms"]).unwrap();
    assert_eq!(t["terms"][0], json!({ "id": "t1", "name": "2026 2학기", "start": "2026-09-01", "end": "2026-12-20", "sort": 0 }));
    assert_eq!(t["classTerms"][0], json!({ "classId": "sCCCCCCCCC", "start": "2026-09-15", "end": "2026-12-01" }));
    assert_eq!(t["breaks"][0]["id"], 7);
    assert_eq!(
        normalize_row("interventions", &json!({ "id": 7, "classId": "c", "memberNo": "m", "sessionDate": "2026-01-01", "action": "a", "reasons": "건강,가족", "recordedBy": "x", "recordedAt": "t", "deletedAt": null })).unwrap()["reasons"],
        json!(["건강", "가족"])
    );
    let e = normalize_row("analysisContext", &dataset()["analysisContext"]).unwrap();
    assert_eq!(e["entries"].as_array().unwrap().iter().map(|x| x[0].clone()).collect::<Vec<_>>(), vec![json!("scheduleWindows"), json!("expectedSessions")]);
    assert_eq!(normalize_row("classes", &dataset()["classes"][0]).unwrap()["rowVersion"], "2026-10-01T00:00:00.000Z");
}

#[test]
fn contract_hash_golden() {
    let p = format!("{}/../../golden/data/shared/contract-hash.json", env!("CARGO_MANIFEST_DIR"));
    let g: Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    for c in g.as_array().unwrap() {
        let rows = c["input"]["rows"].as_array().unwrap();
        assert_eq!(rows_text(rows), c["output"]["text"].as_str().unwrap(), "{}", c["name"]);
        assert_eq!(hash_rows(rows), c["output"]["hash"].as_str().unwrap(), "{}", c["name"]);
    }
}

#[tokio::test]
async fn bootstrap_full() {
    let dir = tmp();
    let f = start(FakeOpts::default()).await;
    let c = client(&f.base, 1);
    let mut st = open_store(&dir.path().join("db/yh.sqlite").display().to_string(), "yh", false).unwrap();
    let logs = Arc::new(Mutex::new(Vec::<String>::new()));
    let l2 = logs.clone();
    let log = move |s: &str| l2.lock().unwrap().push(s.to_string());
    let r = run_bootstrap(&mut st, &c, &opts(&log, Some(backup(dir.path())))).await.unwrap();
    assert_eq!(r["done"], true);
    assert_eq!(r["mismatches"], json!([]));
    assert_eq!(r["serverMode"], "pc");
    assert_eq!(r["purgedInterventions"], 2);
    assert_eq!(r["received"], json!({ "classes": 3, "terms": 1, "members": 4, "enrollments": 4, "attendance": 5, "notices": 1, "interventions": 2, "analysisContext": 1 }));
    assert_eq!(r["appliedPages"], 13);
    assert_eq!(r["replayedPages"], 0);
    assert_eq!(r["brokenNames"], 1);
    {
        let s = f.st();
        assert_eq!(s.done_calls.len(), 1);
        let d = &s.done_calls[0];
        assert_eq!(d["seq"], 42);
        assert_eq!(d["hashes"]["attendance"], json!(hash_rows(dataset()["attendance"].as_array().unwrap())));
        assert!(js::truthy(&d["backupAt"]));
        assert_eq!(d["code"], "12345678");
        let mut keys: Vec<&String> = d.as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(keys, vec!["backupAt", "code", "counts", "hashes", "seq"]);
    }
    assert!(logs.lock().unwrap().iter().all(|l| !l.contains(REAL_NAME)));
    let cls = st.get_class("sAAAAAAAAA").unwrap().unwrap();
    assert_eq!(cls["server_rev"], Value::Null);
    assert_eq!(cls["dirty"], 0);
    assert_eq!(cls["cap"], 20);
    assert_eq!(st.get_member("M100001").unwrap().unwrap()["name"], REAL_NAME);
    assert_eq!(st.get_member("M100003").unwrap().unwrap()["name"], NAME_BROKEN);
    assert_eq!(st.get_member("M100003").unwrap().unwrap()["name_broken"], 1);
    assert_eq!(st.get_enrollment("sBBBBBBBBB", "M100003").unwrap().unwrap()["status"], "inactive");
    assert_eq!(st.enrollment_history("sBBBBBBBBB", "M100003").unwrap()[0]["source"], "bootstrap");
    let att = st.get_attendance("sAAAAAAAAA", "12", "2026-10-06").unwrap().unwrap();
    assert_eq!((att["status"].clone(), att["round_no"].clone(), att["dirty"].clone()), (json!("결석"), json!(5), json!(0)));
    assert_eq!(st.get_attendance("sAAAAAAAAA", "M100001", "2026-10-13").unwrap().unwrap()["status"], Value::Null);
    assert_eq!(st.get_intervention("1").unwrap().unwrap()["reasons"][0], "건강");
    assert!(js::truthy(&st.get_intervention("2").unwrap().unwrap()["deleted_at"]));
    let terms = st.get_terms().unwrap();
    assert_eq!(terms["terms"][0]["name"], "2026 2학기");
    assert_eq!(terms["terms"][0]["breaks"], json!([{ "id": 7, "name": "추석", "start": "2026-10-03", "end": "2026-10-06" }]));
    assert_eq!(terms["classOverrides"]["sCCCCCCCCC"], json!({ "start": "2026-09-15", "end": "2026-12-01", "breaks": [{ "id": 9, "name": "휴강", "start": "2026-11-01", "end": "2026-11-02" }] }));
    assert_eq!(st.get_analysis_context("expectedSessions").unwrap()[0]["n"], 3);
    assert_eq!(st.get_analysis_context("scheduleWindows").unwrap()[0]["member_no"], "M100001");
    assert_eq!(st.class_counts("sAAAAAAAAA").unwrap()["notices"], 1);
    assert_eq!(st.inbox_cursor().unwrap(), (42, 0));
    assert_eq!(st.latest_backup().unwrap().unwrap()["ack_seq"], 42);
    assert!(meta(&st, "bootstrap_at").is_some());
    assert_eq!(serde_json::from_str::<Value>(&meta(&st, "bootstrap_counts").unwrap()).unwrap()["attendance"], 5);
    let n = std::fs::read_dir(dir.path().join("backup")).unwrap().filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().ends_with(".tcbackup")).count();
    assert_eq!(n, 1);
    assert_eq!(st.integrity().unwrap()["foreignKeys"], 0);
    // 다시: 받지도 보내지도 않는다
    let again = run_bootstrap(&mut st, &c, &opts(&log, Some(backup(dir.path())))).await.unwrap();
    assert_eq!(again["skipped"], true);
    assert_eq!(f.st().done_calls.len(), 1);
    assert_eq!(c.get_part("classes", 0).await.unwrap_err().code, "PC_MODE_OFF");
    let replay = c.done(&json!({ "counts": r["received"], "hashes": r["hashes"], "seq": 42, "backupAt": "x" })).await.unwrap();
    assert_eq!(replay["replayed"], true);
    assert_eq!(f.st().done_calls.len(), 2);
    f.st().approval_expired = true;
    assert_eq!(c.done(&json!({ "counts": {}, "hashes": {}, "seq": 0, "backupAt": "x" })).await.unwrap_err().code, "PC_MODE_OFF");
}

#[tokio::test]
async fn bootstrap_interrupt_resume() {
    let dir = tmp();
    let f = start(FakeOpts { fail_at: Some(5), ..Default::default() }).await;
    let c = client(&f.base, 0);
    let mut st = open_store(&dir.path().join("db/yh.sqlite").display().to_string(), "yh", false).unwrap();
    let log = quiet();
    let key = random_key();
    let b = || BackupTarget { backup_directory: dir.path().join("backup").display().to_string(), backup_key: key.clone() };
    let e = run_bootstrap(&mut st, &c, &opts(&log, Some(b()))).await.unwrap_err();
    assert!(e.code == "HTTP" || e.code == "FAIL_AT", "{}", e.code);
    let p = counts(&st);
    assert!(p["classes"] == 3 && p["members"].as_i64().unwrap() < 4);
    assert_eq!(f.st().done_calls.len(), 0);
    assert!(meta(&st, "bootstrap_at").is_none());
    assert!(js::truthy(&serde_json::from_str::<Value>(&meta(&st, "bootstrap_progress").unwrap()).unwrap()["part"]));
    let r = run_bootstrap(&mut st, &c, &opts(&log, Some(b()))).await.unwrap();
    assert_eq!(r["done"], true);
    assert!(r["replayedPages"].as_i64().unwrap() >= 4);
    let n = counts(&st);
    assert_eq!([&n["classes"], &n["members"], &n["enrollments"], &n["attendance"], &n["interventions"]], [&json!(3), &json!(4), &json!(4), &json!(5), &json!(2)]);
    assert_eq!(st.enrollment_history("sAAAAAAAAA", "M100001").unwrap().len(), 1);
    assert_eq!(st.count("SELECT COUNT(*) n FROM operations WHERE id LIKE 'bootstrap|%'", &[]).unwrap(), 13);
    assert_eq!(f.st().done_calls.len(), 1);
}

#[tokio::test]
async fn bootstrap_get_retries_network_and_5xx() {
    // 5xx 는 재시도로 넘어간다(retries 3): 5번째 요청이 500 이어도 끝까지 간다
    let dir = tmp();
    let f = start(FakeOpts { fail_at: Some(5), ..Default::default() }).await;
    let c = client(&f.base, 3);
    let mut st = open_store(&dir.path().join("db/yh.sqlite").display().to_string(), "yh", false).unwrap();
    let log = quiet();
    let r = run_bootstrap(&mut st, &c, &opts(&log, Some(backup(dir.path())))).await.unwrap();
    assert_eq!(r["done"], true);
    // 네트워크 실패(닫힌 포트) → 재시도 후 NETWORK
    let dead = BootstrapClient::new("http://127.0.0.1:1", "tcsync_test", "i", "12345678").unwrap().with_retries(2, 1);
    let e = dead.get_part("classes", 0).await.unwrap_err();
    assert_eq!(e.code, "NETWORK");
    assert!(e.message.starts_with("서버에 연결하지 못했습니다: "));
}

#[tokio::test]
async fn bootstrap_mismatch_dry_auth() {
    let dir = tmp();
    for (part, kind) in [("attendance", "hash"), ("members", "count")] {
        let f = start(FakeOpts { tamper: vec![(part, kind)], ..Default::default() }).await;
        let c = client(&f.base, 1);
        let mut st = open_store(":memory:", "yh", false).unwrap();
        let log = quiet();
        let e = run_bootstrap(&mut st, &c, &opts(&log, Some(backup(dir.path())))).await.unwrap_err();
        assert_eq!(e.code, "mismatch");
        let mm = e.detail["mismatches"].as_array().unwrap();
        assert_eq!(mm.len(), 1);
        assert_eq!(mm[0]["part"], part);
        assert_eq!(f.st().done_calls.len(), 0);
        assert!(st.latest_backup().unwrap().is_none());
        assert!(meta(&st, "bootstrap_at").is_none());
        assert_eq!(counts(&st)["attendance"], 5);
    }
    assert!(!dir.path().join("backup").exists());
    {
        let f = start(FakeOpts::default()).await;
        let c = client(&f.base, 1);
        let mut cnt = serde_json::Map::new();
        let mut hs = serde_json::Map::new();
        for p in PARTS_ALL {
            cnt.insert(p.into(), json!(0));
            hs.insert(p.into(), json!("0".repeat(64)));
        }
        let e = c.done(&json!({ "counts": cnt, "hashes": hs, "seq": 42, "backupAt": js::now_iso() })).await.unwrap_err();
        assert_eq!(e.code, "BOOTSTRAP_MISMATCH");
        assert_eq!(e.status, Some(409));
        assert_eq!(e.detail["mismatch"].as_array().unwrap().len(), 8);
        assert_eq!(e.detail["mismatch"][0]["server"]["hash"].as_str().unwrap().len(), 64);
        assert_eq!(f.st().mode, "pc-migrating");
    }
    {
        let f = start(FakeOpts::default()).await;
        let c = client(&f.base, 1);
        let mut st = open_store(":memory:", "yh", false).unwrap();
        let log = quiet();
        let mut o = opts(&log, None);
        o.dry_run = true;
        let r = run_bootstrap(&mut st, &c, &o).await.unwrap();
        assert_eq!(r["done"], false);
        assert_eq!(r["mismatches"], json!([]));
        assert_eq!(f.st().done_calls.len(), 0);
        assert!(st.latest_backup().unwrap().is_none());
        assert!(meta(&st, "bootstrap_at").is_none());
        assert_eq!(run_bootstrap(&mut st, &c, &opts(&log, None)).await.unwrap_err().code, "backup_required");
        assert_eq!(f.st().done_calls.len(), 0);
    }
    {
        let f = start(FakeOpts::default()).await;
        let bad = BootstrapClient::new(&f.base, "tcsync_wrong", "i", "00000000").unwrap().with_retries(0, 1);
        let e = bad.get_part("classes", 0).await.unwrap_err();
        assert!(e.code == "SYNC_KEY" && !e.message.contains("tcsync_wrong"));
        let bad_code = BootstrapClient::new(&f.base, "tcsync_test", "i", "00000000").unwrap().with_retries(0, 1);
        let e = bad_code.get_part("classes", 0).await.unwrap_err();
        assert!(e.code == "APPROVAL_CODE" && e.status == Some(403));
        assert_eq!(bad_code.done(&json!({ "counts": {}, "hashes": {}, "seq": 0, "backupAt": "x" })).await.unwrap_err().code, "APPROVAL_CODE");
        assert_eq!(f.st().mode, "pc-migrating");
        assert!(BootstrapClient::new(&f.base, "k", "i", "").err().unwrap().message.contains("승인 코드"));
    }
}

#[tokio::test]
async fn bootstrap_missing_in_db_detected() {
    // JS 의 setAttendance 바꿔치기 대신: 적용된 행을 operation 밖에서 지워 재확인(missingInStore)이 잡는지 본다.
    let mut st = open_store(":memory:", "yh", false).unwrap();
    let rows: Vec<Value> = dataset()["classes"].as_array().unwrap().iter().map(|r| normalize_row("classes", r).unwrap()).collect();
    apply_rows(&mut st, "classes", &rows).unwrap();
    assert_eq!(missing_in_store(&st, "classes", &rows).unwrap(), 0);
    let mut extra = rows.clone();
    extra.push(json!({ "id": "sZZZ", "name": "없음" }));
    assert_eq!(missing_in_store(&st, "classes", &extra).unwrap(), 1);
}

#[tokio::test]
async fn done_retry_transient() {
    let dir = tmp();
    let f = start(FakeOpts { done_failures: vec!["CONTROL_DOWN", "BOOTSTRAP_INCOMPLETE"], ..Default::default() }).await;
    let c = client(&f.base, 3);
    let mut st = open_store(&dir.path().join("db/yh.sqlite").display().to_string(), "yh", false).unwrap();
    let log = quiet();
    let r = run_bootstrap(&mut st, &c, &opts(&log, Some(backup(dir.path())))).await.unwrap();
    assert_eq!(r["done"], true);
    assert_eq!(r["doneReplayed"], true);
    {
        let s = f.st();
        assert_eq!(s.done_calls.len(), 3);
        assert!(s.finished);
        assert_eq!(s.mode, "pc");
    }
    assert!(meta(&st, "bootstrap_at").is_some());
    assert!(meta(&st, DONE_PENDING_META).is_none());
}

#[tokio::test]
async fn done_resume_without_get() {
    let dir = tmp();
    let f = start(FakeOpts { done_failures: vec!["BOOTSTRAP_INCOMPLETE", "BOOTSTRAP_INCOMPLETE"], ..Default::default() }).await;
    let c = client(&f.base, 1);
    let mut st = open_store(&dir.path().join("db/yh.sqlite").display().to_string(), "yh", false).unwrap();
    let log = quiet();
    let key = random_key();
    let b = || BackupTarget { backup_directory: dir.path().join("backup").display().to_string(), backup_key: key.clone() };
    let e = run_bootstrap(&mut st, &c, &opts(&log, Some(b()))).await.unwrap_err();
    assert_eq!(e.code, "done_retry");
    assert_eq!(e.detail["serverCode"], "BOOTSTRAP_INCOMPLETE");
    assert_eq!(f.st().mode, "pc");
    assert!(!f.st().finished);
    assert!(meta(&st, "bootstrap_at").is_none());
    let pending: Value = serde_json::from_str(&meta(&st, DONE_PENDING_META).unwrap()).unwrap();
    assert!(js::truthy(&pending["body"]["hashes"]["attendance"]) && js::truthy(&pending["body"]["backupAt"]) && pending["body"].get("code").is_none());
    assert_eq!(c.get_part("classes", 0).await.unwrap_err().code, "PC_MODE_OFF");
    let gets = f.st().log.iter().filter(|l| l.starts_with("GET")).count();
    let mut o = opts(&log, None);
    o.dry_run = true;
    let dry = run_bootstrap(&mut st, &c, &o).await.unwrap();
    assert_eq!(dry["donePending"], true);
    assert_eq!(f.st().done_calls.len(), 2);
    let r = run_bootstrap(&mut st, &c, &opts(&log, Some(b()))).await.unwrap();
    assert_eq!((r["done"].clone(), r["resumed"].clone(), r["doneReplayed"].clone()), (json!(true), json!(true), json!(true)));
    assert_eq!(f.st().log.iter().filter(|l| l.starts_with("GET")).count(), gets);
    let mut expect = pending["body"].clone();
    expect["code"] = json!("12345678");
    assert_eq!(f.st().done_calls.last().unwrap(), &expect);
    assert!(f.st().finished);
    assert!(meta(&st, "bootstrap_at").is_some());
    assert!(meta(&st, DONE_PENDING_META).is_none());
    let audit = st.recent_audit(100).unwrap();
    assert_eq!(audit.iter().find(|a| a["op"] == "bootstrap.done").unwrap()["detail"]["resumed"], true);
    let mut o2 = opts(&log, Some(b()));
    o2.resume_done = true;
    assert_eq!(run_bootstrap(&mut st, &c, &o2).await.unwrap()["skipped"], true);
}

#[tokio::test]
async fn done_resume_edge_cases() {
    let dir = tmp();
    let log = quiet();
    let key = random_key();
    let b = || BackupTarget { backup_directory: dir.path().join("backup").display().to_string(), backup_key: key.clone() };
    let db = |n: &str| dir.path().join(n).join("yh.sqlite").display().to_string();
    {
        let f = start(FakeOpts::default()).await;
        let c = client(&f.base, 0);
        let mut s1 = open_store(&db("a"), "yh", false).unwrap();
        let mut o = opts(&log, Some(b()));
        o.resume_done = true;
        assert_eq!(run_bootstrap(&mut s1, &c, &o).await.unwrap_err().code, "no_pending_done");
        assert_eq!(f.st().requests, 0);
        s1.set_meta(DONE_PENDING_META, Some(&js::stringify(&json!({ "body": { "counts": {}, "hashes": {}, "seq": 0, "backupAt": "x" }, "at": "x" })))).unwrap();
        f.st().mode = "pc".into();
        f.st().approval_expired = true;
        assert_eq!(run_bootstrap(&mut s1, &c, &opts(&log, Some(b()))).await.unwrap_err().code, "done_unconfirmed");
        assert!(meta(&s1, DONE_PENDING_META).is_some());
        assert!(meta(&s1, "bootstrap_at").is_none());
    }
    {
        // 첫 done 이 409(받은 뒤 서버 자료가 바뀜) → 표식 삭제
        let f = start(FakeOpts::default()).await;
        let state = f.state.clone();
        let mut racing = client(&f.base, 0);
        racing.before_done = Some(Arc::new(move |_b: &Value| {
            state.lock().unwrap().data["members"].as_array_mut().unwrap().push(json!({ "memberNo": "M100009", "name": "늦게온사람" }));
        }));
        let mut s3 = open_store(&db("c"), "yh", false).unwrap();
        assert_eq!(run_bootstrap(&mut s3, &racing, &opts(&log, Some(b()))).await.unwrap_err().code, "BOOTSTRAP_MISMATCH");
        assert!(meta(&s3, DONE_PENDING_META).is_none());
        let mut o = opts(&log, Some(b()));
        o.resume_done = true;
        assert_eq!(run_bootstrap(&mut s3, &client(&f.base, 0), &o).await.unwrap_err().code, "no_pending_done");
    }
    {
        // 받는 사이 관리자가 [전환 취소] → migration_cancelled
        let f = start(FakeOpts::default()).await;
        let state = f.state.clone();
        let mut cancelling = client(&f.base, 0);
        cancelling.before_done = Some(Arc::new(move |_b: &Value| state.lock().unwrap().mode = "server".into()));
        let mut s4 = open_store(&db("d"), "yh", false).unwrap();
        let e = run_bootstrap(&mut s4, &cancelling, &opts(&log, Some(b()))).await.unwrap_err();
        assert!(e.code == "migration_cancelled" && e.message.contains("전환이 취소"), "{} {}", e.code, e.message);
        assert!(meta(&s4, DONE_PENDING_META).is_none());
        assert!(meta(&s4, "bootstrap_at").is_none());
        assert!(meta(&s4, "migration_cancelled").is_some());
        let other = BootstrapClient::new("http://127.0.0.1:1", "tcsync_test", "install-1", "87654321").unwrap().with_retries(0, 1);
        let e = run_bootstrap(&mut s4, &other, &opts(&log, Some(b()))).await.unwrap_err();
        assert!(e.code == "db_from_cancelled" && e.message.contains("새 원본 DB 파일"));
        s4.set_meta("migration_cancelled", None).unwrap();
        assert_eq!(run_bootstrap(&mut s4, &other, &opts(&log, Some(b()))).await.unwrap_err().code, "db_from_other_attempt");
    }
    {
        let f = start(FakeOpts::default()).await;
        let c = client(&f.base, 0);
        let mut s5 = open_store(&db("e"), "yh", false).unwrap();
        s5.upsert_member(&json!({ "memberNo": "M100001", "name": "옛사람" }), W::src("pc")).unwrap();
        let e = run_bootstrap(&mut s5, &c, &opts(&log, Some(b()))).await.unwrap_err();
        assert!(e.code == "db_not_empty" && e.message.contains("빈 DB"));
        assert_eq!(f.st().requests, 0);
        let mut o = opts(&log, Some(b()));
        o.allow_existing = true;
        assert_eq!(run_bootstrap(&mut s5, &c, &o).await.unwrap()["done"], true);
    }
    {
        // 서버는 아직 pc-migrating — 낡은 본문은 409 → 표식 삭제 → 처음부터
        let f = start(FakeOpts::default()).await;
        let c = client(&f.base, 0);
        let mut s2 = open_store(&db("b"), "yh", false).unwrap();
        s2.set_meta(DONE_PENDING_META, Some(&js::stringify(&json!({ "body": { "counts": {}, "hashes": {}, "seq": 0, "backupAt": "x" }, "at": "x" })))).unwrap();
        let r = run_bootstrap(&mut s2, &c, &opts(&log, Some(b()))).await.unwrap();
        assert_eq!(r["done"], true);
        assert!(r.get("resumed").is_none());
        assert_eq!(f.st().done_calls.len(), 2);
        assert!(meta(&s2, DONE_PENDING_META).is_none());
    }
}

// ── 옛 CSV ────────────────────────────────────────────────────────────────
fn csv_fixture(dir: &Path) {
    let w = |name: &str, text: &str| std::fs::write(dir.join(name), format!("\u{feff}{}", text.replace('\n', "\r\n"))).unwrap();
    w("회원명부.csv", &format!("회원번호,이름,전화번호,수신거부\nM100001,{R},010-1111-2222,\n0012,김둘,01033334444,Y\nM100003,박셋,010-5555-6666,\nM100004,최넷(다른이름),1055556666,\nM100009,명부에만있음,010-9999-9999,\n", R = REAL_NAME));
    w("출결_실명.csv", &format!("날짜,회차,수업명,회원번호,이름,상태,결석계,수업ID\n2026-10-06,5,노래교실,M100001,{R},출석,,sAAAAAAAAA\n2026-10-06,5,노래교실,0012,김둘,출석,,sAAAAAAAAA\n2026-05-12,3,노래교실,M100001,{R},결석,,sAAAAAAAAA\n2026-05-12,3,옛수업,M100001,{R},출석,Y,sOLDOLDOLD\n2026-04-01,1,요가,M100003,박셋,출석,,\n2026-04-01,1,없는수업,M100001,{R},출석,,\n2026-04-02,1,노래교실,M777777,(명부에 없음),출석,,sAAAAAAAAA\n", R = REAL_NAME));
    w("개입기록.csv", &format!("결석일,수업명,수업ID,회원번호,이름,조치,기록시각,수정시각,삭제,개입ID\n2026-10-06,노래교실,sAAAAAAAAA,12,김둘,대면,2026-10-06T05:00:00.000Z,2026-10-06T05:00:00.000Z,,1\n2026-05-12,노래교실,sAAAAAAAAA,M100001,{R},유선연락,2026-05-12T03:00:00.000Z,2026-05-12T03:00:00.000Z,,iv-csv-1\n2026-05-12,노래교실,sAAAAAAAAA,M100001,{R},보류,2026-05-12T04:00:00.000Z,2026-05-13T04:00:00.000Z,Y,iv-csv-2\n2026-05-12,노래교실,sAAAAAAAAA,M100001,{R},보류,2026-05-12T04:00:00.000Z,2026-05-13T04:00:00.000Z,Y,iv-csv-2\n2026-05-12,없는수업,,M100001,{R},보류,2026-05-12T04:00:00.000Z,,,iv-csv-3\n", R = REAL_NAME));
    w("연락메모.csv", "적은시각,결석일,수업명,회원번호,이름,메모,적은사람\n2026-10-06T06:00:00.000Z,2026-10-06,노래교실,0012,김둘,통화함 — 병원,담당\n2026-10-06T06:00:00.000Z,2026-10-06,노래교실,0012,김둘,통화함 — 병원,담당\n2026-10-07T06:00:00.000Z,2026-10-07,요가,M100003,박셋,\"두 줄,\n메모\",담당\n");
    let state = json!({ "커서": "2026-10-13T00:00:00.000Z|5", "개입커서": "2026-10-06T05:00:00.000Z", "마지막동기화": "2026-10-13T01:00:00.000Z",
        "보낸것": { "2026-10-06|노래교실|0012": "2026-10-06T04:00:00.000Z" }, "모의보낸것": { "2026-10-07|요가|M100003": { "시각": "2026-10-07T04:00:00.000Z", "모의": true } },
        "처음본시각": { "2026-10-06|노래교실|0012": "2026-10-06T01:05:00.000Z" },
        "삭제대기": { "sAAAAAAAAA\u{1f}2026-09-29\u{1f}12": { "날짜": "2026-09-29", "수업명": "노래교실", "회원번호": "0012", "수업ID": "sAAAAAAAAA", "이름": "김둘", "상태": "결석", "등록": "2026-10-12T00:00:00.000Z" } } });
    std::fs::write(dir.join(".동기화상태.json"), js::stringify_pretty(&state)).unwrap();
}
async fn seed_from_server(st: &mut PcStore) {
    let f = start(FakeOpts::default()).await;
    let c = client(&f.base, 1);
    let log = quiet();
    let mut o = opts(&log, None);
    o.dry_run = true;
    run_bootstrap(st, &c, &o).await.unwrap();
}

#[tokio::test]
async fn legacy_csv_import_and_review() {
    let dir = tmp();
    let folder = dir.path().join("자료");
    std::fs::create_dir(&folder).unwrap();
    csv_fixture(&folder);
    let before = fingerprint_folder(&folder).unwrap();
    let mut st = open_store(&dir.path().join("yh.sqlite").display().to_string(), "yh", false).unwrap();
    seed_from_server(&mut st).await;
    let logs = Arc::new(Mutex::new(Vec::<String>::new()));
    let l2 = logs.clone();
    let r = import_legacy_csv(&mut st, &folder, &move |s: &str| l2.lock().unwrap().push(s.to_string())).unwrap();
    assert!(logs.lock().unwrap().iter().all(|l| !l.contains(REAL_NAME) && !l.contains("김둘")));
    let m = &r["counts"]["명부"];
    assert_eq!([&m["읽음"], &m["번호보정"], &m["수신거부"], &m["이름불일치"], &m["서버에없음"], &m["이름깨짐후보"], &m["번호오류"]], [&json!(5), &json!(1), &json!(1), &json!(1), &json!(1), &json!(1), &json!(1)]);
    fn mem_of(st: &PcStore, n: &str) -> Option<serde_json::Map<String, Value>> { st.get_member(n).unwrap() }
    assert_eq!(mem_of(&st, "M100001").unwrap()["phone"], "01011112222");
    assert_eq!(mem_of(&st, "M100001").unwrap()["dirty"], 0);
    assert_eq!(mem_of(&st, "12").unwrap()["phone"], "01033334444");
    assert_eq!(mem_of(&st, "12").unwrap()["opt_out"], 1);
    assert_eq!(mem_of(&st, "M100003").unwrap()["phone"], "01055556666");
    assert_eq!(mem_of(&st, "M100003").unwrap()["name"], NAME_BROKEN);
    assert_eq!(mem_of(&st, "M100004").unwrap()["phone"], Value::Null);
    assert_eq!(mem_of(&st, "M100004").unwrap()["name"], "최넷");
    assert!(mem_of(&st, "M100009").is_none() && mem_of(&st, "0012").is_none());
    let mut whys: Vec<String> = r["review"]["members"].as_array().unwrap().iter().map(|x| x["사유"].as_str().unwrap().to_string()).collect();
    whys.sort();
    assert_eq!(whys, vec!["서버 이름 복호 실패 — 명부 이름 후보", "서버에 없음", "이름 불일치(서버 ≠ 명부)"]);
    assert_eq!(r["counts"]["출결"]["서버와겹침"], 2);
    assert_eq!(r["counts"]["출결"]["상태다름"], 1);
    assert_eq!(st.get_attendance("sAAAAAAAAA", "12", "2026-10-06").unwrap().unwrap()["status"], "결석");
    assert_eq!(r["counts"]["출결"]["검토"], 5);
    assert_eq!(counts(&st)["attendance"], 5);
    let ra = r["review"]["attendance"].as_array().unwrap();
    let yoga = ra.iter().find(|x| x["수업명"] == "요가").unwrap();
    assert_eq!(yoga["수업ID"], "sBBBBBBBBB");
    assert_eq!(yoga["회원번호"], "M100003");
    assert!(ra.iter().find(|x| x["수업명"] == "없는수업").unwrap()["사유"].as_str().unwrap().contains("수업ID 없음"));
    assert!(ra.iter().find(|x| x["회원번호"] == "M777777").unwrap()["사유"].as_str().unwrap().contains("회원번호 미상"));
    let iv = &r["counts"]["개입"];
    assert_eq!([&iv["서버와겹침"], &iv["추가"], &iv["삭제표시"], &iv["검토"]], [&json!(1), &json!(2), &json!(1), &json!(2)]);
    assert_eq!(st.get_intervention("1").unwrap().unwrap()["action"], "유선연락");
    assert_eq!(st.get_intervention("iv-csv-1").unwrap().unwrap()["source"], "csv");
    assert_eq!(st.get_intervention("iv-csv-1").unwrap().unwrap()["member_no"], "M100001");
    assert!(js::truthy(&st.get_intervention("iv-csv-2").unwrap().unwrap()["deleted_at"]));
    assert!(st.get_intervention("iv-csv-3").unwrap().is_none());
    assert_eq!(counts(&st)["interventions"], 4);
    assert_eq!(r["counts"]["메모"]["추가"], 2);
    assert_eq!(counts(&st)["memos"], 2);
    assert_eq!(st.list_memos(Some("12"), None, None, 500).unwrap()[0]["memo"], "통화함 — 병원");
    let m3 = &st.list_memos(Some("M100003"), None, None, 500).unwrap()[0];
    assert!(m3["memo"].as_str().unwrap().contains('\n'));
    assert_eq!(m3["class_id"], "sBBBBBBBBB");
    assert!(js::truthy(&st.sms_log_get("2026-10-06|노래교실|0012").unwrap().unwrap()["sent_at"]));
    assert_eq!(st.sms_log_get("2026-10-06|노래교실|0012").unwrap().unwrap()["first_seen_at"], "2026-10-06T01:05:00.000Z");
    assert_eq!(st.sms_log_get("모의|2026-10-07|요가|M100003").unwrap().unwrap()["kind"], "모의");
    assert_eq!(st.list_pending_deletes(true).unwrap()[0]["key"], "sAAAAAAAAA|12|2026-09-29");
    assert_eq!(serde_json::from_str::<Value>(&meta(&st, "legacy_cursor").unwrap()).unwrap()["커서"], "2026-10-13T00:00:00.000Z|5");
    assert_eq!(fingerprint_folder(&folder).unwrap(), before);
    let snap = counts(&st);
    let again = import_legacy_csv(&mut st, &folder, &|_s: &str| {}).unwrap();
    assert_eq!(again["replayed"], true);
    assert_eq!(counts(&st), snap);
    assert_eq!(again["review"]["attendance"].as_array().unwrap().len(), 5);
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 5);
    // 검토 목록 → 고른 줄만 반영
    let out = dir.path().join("검토");
    let files = write_review_files(&out, &r["review"], &json!({ "institution": "yh" })).unwrap();
    assert_eq!(files.as_array().unwrap().iter().find(|f| f["kind"] == "attendance").unwrap()["rows"], 5);
    let att_file = out.join(csv::REVIEW_ATTENDANCE);
    let text = std::fs::read_to_string(&att_file).unwrap();
    assert!(text.starts_with("\u{feff}날짜,회차") && text.contains("적용"));
    let mark = |t: &str, pred: &dyn Fn(&str) -> bool| t.split("\r\n").map(|l| if pred(l) && l.ends_with(',') { format!("{}Y", l) } else { l.to_string() }).collect::<Vec<_>>().join("\r\n");
    std::fs::write(&att_file, mark(&text, &|l: &str| l.starts_with("2026-05-12") || l.starts_with("2026-04-01,1,요가"))).unwrap();
    let mem_file = out.join(csv::REVIEW_MEMBERS);
    let mt = std::fs::read_to_string(&mem_file).unwrap();
    std::fs::write(&mem_file, mark(&mt, &|l: &str| l.contains("M100009") || l.contains("M100003"))).unwrap();
    let ap = apply_review(&mut st, &out, &|_s: &str| {}).unwrap();
    assert_eq!((ap["attendance"]["적용"].clone(), ap["attendance"]["건너뜀"].clone()), (json!(3), json!(2)));
    assert_eq!((ap["members"]["적용"].clone(), ap["members"]["건너뜀"].clone()), (json!(2), json!(1)));
    let a = st.get_attendance("sAAAAAAAAA", "M100001", "2026-05-12").unwrap().unwrap();
    assert_eq!((a["status"].clone(), a["dirty"].clone()), (json!("결석"), json!(0)));
    assert_eq!(st.get_class("sOLDOLDOLD").unwrap().unwrap()["status"], "ended");
    assert_eq!(st.class_counts("sOLDOLDOLD").unwrap()["notices"], 1);
    assert_eq!(st.get_attendance("sBBBBBBBBB", "M100003", "2026-04-01").unwrap().unwrap()["status"], "출석");
    assert_eq!(mem_of(&st, "M100009").unwrap()["name"], "명부에만있음");
    assert_eq!(mem_of(&st, "M100003").unwrap()["name"], "박셋");
    assert_eq!(mem_of(&st, "M100003").unwrap()["name_broken"], 0);
    assert_eq!(mem_of(&st, "M100004").unwrap()["name"], "최넷");
    let ap2 = apply_review(&mut st, &out, &|_s: &str| {}).unwrap();
    assert_eq!((ap2["attendance"]["이미적용"].clone(), ap2["attendance"]["적용"].clone()), (json!(3), json!(0)));
    assert_eq!(st.integrity().unwrap()["foreignKeys"], 0);
}

// ── v1 ───────────────────────────────────────────────────────────────────
/// local-first v1 스키마(agent/src/local-first/database.mjs)와 같은 표에 시험 행을 직접 넣는다.
fn v1_fixture(file: &Path, institution: &str) {
    let db = rusqlite::Connection::open(file).unwrap();
    db.execute_batch(&format!(
        "CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE programs(code TEXT PRIMARY KEY,name TEXT NOT NULL,time TEXT NOT NULL,place TEXT NOT NULL,instructor TEXT NOT NULL,capacity INTEGER NOT NULL CHECK(capacity>=0),version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE members(no TEXT PRIMARY KEY,name TEXT NOT NULL,phone TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE enrollments(program TEXT REFERENCES programs(code),member TEXT REFERENCES members(no),status TEXT NOT NULL CHECK(status IN ('active','waiting','cancelled')),effective TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(program,member));
CREATE TABLE enrollment_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,program TEXT NOT NULL,member TEXT NOT NULL,status TEXT NOT NULL,effective TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL,FOREIGN KEY(program,member) REFERENCES enrollments(program,member));
CREATE TABLE sessions(id TEXT PRIMARY KEY,program TEXT NOT NULL REFERENCES programs(code),starts TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('scheduled','cancelled')),version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE attendance(session TEXT REFERENCES sessions(id),member TEXT REFERENCES members(no),status TEXT NOT NULL CHECK(status IN ('present','absent','excused','unrecorded')),actor TEXT NOT NULL,updated TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(session,member));
CREATE TABLE interventions(id TEXT PRIMARY KEY,session TEXT REFERENCES sessions(id),member TEXT REFERENCES members(no),action TEXT NOT NULL,reasons TEXT NOT NULL,actor TEXT NOT NULL,created TEXT NOT NULL,cancelled INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE operations(id TEXT PRIMARY KEY,device TEXT NOT NULL,hash TEXT NOT NULL,result TEXT NOT NULL);
INSERT INTO meta VALUES('institution','{inst}'),('schema','1');
INSERT INTO programs(code,name,time,place,instructor,capacity) VALUES('p1','옛 프로그램','10:00','교실','강사',5);
INSERT INTO members(no,name,phone) VALUES('V001','브이원','010-1234-5678'),('V002','브이투','');
INSERT INTO enrollments VALUES('p1','V001','active','2026-01-01T00:00:00.000Z',1),('p1','V002','cancelled','2026-03-01T00:00:00.000Z',2);
INSERT INTO enrollment_events(program,member,status,effective,actor,reason) VALUES('p1','V001','active','2026-01-01T00:00:00.000Z','admin-1',''),('p1','V002','active','2026-01-01T00:00:00.000Z','admin-1',''),('p1','V002','cancelled','2026-03-01T00:00:00.000Z','admin-1','이사');
INSERT INTO sessions(id,program,starts,status) VALUES('ses-1','p1','2026-02-03T01:00:00.000Z','scheduled'),('ses-2','p1','2026-02-09T16:00:00.000Z','scheduled');
INSERT INTO attendance VALUES('ses-1','V001','present','admin-1','2026-02-03T02:00:00.000Z',1),('ses-1','V002','absent','admin-1','2026-02-03T02:00:00.000Z',1),('ses-2','V001','excused','admin-1','2026-02-10T02:00:00.000Z',1);
INSERT INTO interventions(id,session,member,action,reasons,actor,created,cancelled) VALUES('v1-iv-1','ses-1','V002','유선연락','[\"건강\",\"건강\"]','admin-1','2026-02-03T03:00:00.000Z',0),('v1-iv-2','ses-1','V002','보류','[]','admin-1','2026-02-03T04:00:00.000Z',1);",
        inst = institution
    ))
    .unwrap();
}

#[test]
fn v1_import() {
    let dir = tmp();
    let v1 = dir.path().join("v1.sqlite");
    v1_fixture(&v1, "yh");
    let h0 = file_hash(&v1).unwrap();
    let mut st = open_store(&dir.path().join("v2.sqlite").display().to_string(), "yh", false).unwrap();
    let r = import_v1(&mut st, &v1, &|_s: &str| {}).unwrap();
    assert_eq!(r["replayed"], false);
    assert_eq!(r["counts"]["attendance"], 3);
    assert_eq!(r["counts"]["attendanceSameDayCollisions"], 0);
    let c = st.get_class("p1").unwrap().unwrap();
    assert_eq!((c["name"].clone(), c["tch"].clone(), c["cap"].clone(), c["dirty"].clone()), (json!("옛 프로그램"), json!("강사"), json!(5), json!(0)));
    assert_eq!(st.get_member("V001").unwrap().unwrap()["phone"], "010-1234-5678");
    assert_eq!(st.get_member("V002").unwrap().unwrap()["phone"], Value::Null);
    assert_eq!(st.get_enrollment("p1", "V002").unwrap().unwrap()["status"], "inactive");
    let h = st.enrollment_history("p1", "V002").unwrap();
    assert_eq!(h.len(), 2);
    assert_eq!(h[1]["reason"], "이사");
    assert!(st.active_at("p1", "V002", "2026-02-03T01:00:00.000Z").unwrap());
    assert_eq!(st.get_attendance("p1", "V001", "2026-02-03").unwrap().unwrap()["status"], "출석");
    assert_eq!(st.get_attendance("p1", "V002", "2026-02-03").unwrap().unwrap()["status"], "결석");
    assert_eq!(st.get_attendance("p1", "V001", "2026-02-10").unwrap().unwrap()["status"], "공결", "UTC 16시 → KST 다음 날");
    let i1 = st.get_intervention("v1-iv-1").unwrap().unwrap();
    assert_eq!(i1["reasons"], json!(["건강"]));
    assert_eq!(i1["session_date"], "2026-02-03");
    assert!(js::truthy(&st.get_intervention("v1-iv-2").unwrap().unwrap()["deleted_at"]));
    assert_eq!(file_hash(&v1).unwrap(), h0);
    let snap = counts(&st);
    let again = import_v1(&mut st, &v1, &|_s: &str| {}).unwrap();
    assert_eq!(again["replayed"], true);
    assert_eq!(counts(&st), snap);
    assert_eq!(st.enrollment_history("p1", "V002").unwrap().len(), 2);
    assert_eq!(st.integrity().unwrap()["foreignKeys"], 0);
    let mut other = open_store(":memory:", "demo", false).unwrap();
    assert!(import_v1(&mut other, &v1, &|_s: &str| {}).unwrap_err().message.contains("기관"));
    drop(st);
    let mut st = open_store(&dir.path().join("v2.sqlite").display().to_string(), "yh", false).unwrap();
    assert!(import_v1(&mut st, &dir.path().join("v2.sqlite"), &|_s: &str| {}).unwrap_err().message.contains("v1 DB 가 아닙니다"));
}

// ── CLI(자식 프로세스) ─────────────────────────────────────────────────────
/// 자식: TC_MIG_ARGS(JSON 배열) 가 있으면 run_cli 를 돌리고 그 종료 코드로 끝낸다.
#[test]
fn cli_child() {
    let Ok(raw) = std::env::var("TC_MIG_ARGS") else { return };
    let args: Vec<String> = serde_json::from_str(&raw).unwrap();
    let rt = tokio::runtime::Runtime::new().unwrap();
    let code = rt.block_on(tc_pc::migration::run_cli(args));
    use std::io::Write;
    std::io::stdout().flush().ok();
    std::process::exit(code);
}

struct Run {
    code: i32,
    out: String,
    err: String,
    json: Option<Value>,
}
fn run(args: &[&str]) -> Run {
    let exe = std::env::current_exe().unwrap();
    let o = std::process::Command::new(exe)
        .args(["--exact", "cli_child", "--nocapture", "--test-threads=1"])
        .env("TC_MIG_ARGS", js::stringify(&json!(args)))
        .env("TC_SYNC_KEY", "tcsync_test")
        .env_remove("TC_APPROVAL_CODE")
        .output()
        .unwrap();
    let out = String::from_utf8_lossy(&o.stdout).into_owned();
    let err = String::from_utf8_lossy(&o.stderr).into_owned();
    // 시험 실행기 머리줄("running 1 test") 뒤의 JSON
    let body = out.find("{\n").map(|i| &out[i..]).unwrap_or("");
    let json = serde_json::from_str::<Value>(body.trim()).ok();
    Run { code: o.status.code().unwrap_or(-1), out, err, json }
}
fn p(x: &Path) -> String {
    x.display().to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn cli_lock_bom_resume() {
    let dir = tmp();
    let f = start(FakeOpts { done_failures: vec!["BOOTSTRAP_INCOMPLETE"; 4], ..Default::default() }).await;
    let db = dir.path().join("원본").join("yh.sqlite");
    std::fs::create_dir_all(db.parent().unwrap()).unwrap();
    let cfg = dir.path().join("pc-settings.json");
    std::fs::write(&cfg, format!("\u{feff}{}", js::stringify(&json!({ "institution": "yh", "server": f.base, "backupDirectory": p(&dir.path().join("백업")) })))).unwrap();
    let (dbs, cfgs) = (p(&db), p(&cfg));
    let args = vec!["--db", &dbs, "--commit", "--from-server", "--approval-code", "12345678", "--config", &cfgs];
    let lock = PathBuf::from(format!("{}.lock", dbs));
    std::fs::write(&lock, js::stringify(&json!({ "pid": std::process::id(), "at": js::now_iso() }))).unwrap();
    let dry: Vec<&str> = args.iter().copied().filter(|x| *x != "--commit").collect();
    for a in [args.clone(), dry] {
        let a2: Vec<String> = a.iter().map(|s| s.to_string()).collect();
        let r = tokio::task::spawn_blocking(move || run(&a2.iter().map(|s| s.as_str()).collect::<Vec<_>>())).await.unwrap();
        assert_eq!(r.code, 2, "{}", r.err);
        assert!(r.err.contains("실행 중입니다"));
        assert_eq!(f.st().requests, 0);
    }
    std::fs::remove_file(&lock).unwrap();
    let a = args.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let a1 = a.clone();
    let first = tokio::task::spawn_blocking(move || run(&a1.iter().map(|s| s.as_str()).collect::<Vec<_>>())).await.unwrap();
    assert_eq!(first.code, 1, "{}{}", first.err, first.out);
    let rep1 = first.json.unwrap();
    assert_eq!(rep1["error"]["code"], "done_retry");
    assert_eq!(f.st().mode, "pc");
    assert!(!f.st().finished);
    assert_eq!(rep1["institution"], "yh");
    let after: Value = serde_json::from_str(std::fs::read_to_string(&cfg).unwrap().trim_start_matches('\u{feff}')).unwrap();
    assert!(js::truthy(&after["backupKey"]) && js::truthy(&after["pcInstallId"]));
    assert!(!lock.exists(), "끝나면 잠금 파일을 지운다");
    let gets = f.st().log.iter().filter(|l| l.starts_with("GET")).count();
    let a2 = a.clone();
    let second = tokio::task::spawn_blocking(move || run(&a2.iter().map(|s| s.as_str()).collect::<Vec<_>>())).await.unwrap();
    assert_eq!(second.code, 0, "{}{}", second.err, second.out);
    let rep2 = second.json.unwrap();
    assert_eq!(rep2["steps"]["server"]["done"], true);
    assert_eq!(rep2["steps"]["server"]["resumed"], true);
    assert_eq!(f.st().log.iter().filter(|l| l.starts_with("GET")).count(), gets);
    assert!(f.st().finished);
    let s = open_store(&dbs, "yh", false).unwrap();
    assert!(meta(&s, "bootstrap_at").is_some());
}

#[tokio::test(flavor = "multi_thread")]
async fn cli_dry_default_and_commit() {
    let dir = tmp();
    let v1 = dir.path().join("v1.sqlite");
    v1_fixture(&v1, "yh");
    let folder = dir.path().join("자료");
    std::fs::create_dir(&folder).unwrap();
    csv_fixture(&folder);
    let before = (file_hash(&v1).unwrap(), fingerprint_folder(&folder).unwrap());
    let db = dir.path().join("원본").join("yh.sqlite");
    let (dbs, v1s, fs_) = (p(&db), p(&v1), p(&folder));
    let go = |args: Vec<String>| tokio::task::spawn_blocking(move || run(&args.iter().map(|s| s.as_str()).collect::<Vec<_>>()));
    let sv = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let f = start(FakeOpts::default()).await;
    let dry = go(sv(&["--institution", "yh", "--db", &dbs, "--from-v1", &v1s, "--from-csv", &fs_, "--from-server"])).await.unwrap();
    assert_ne!(dry.code, 0, "서버 주소·승인 코드가 없으면 실패");
    assert_eq!(f.st().requests, 0);
    assert!(!db.exists());
    let s2 = start(FakeOpts::default()).await;
    let dry2 = go(sv(&["--institution", "yh", "--db", &dbs, "--from-v1", &v1s, "--from-csv", &fs_, "--from-server", "--server", &s2.base, "--approval-code", "12345678"])).await.unwrap();
    assert_eq!(dry2.code, 0, "{}{}", dry2.err, dry2.out);
    let rep = dry2.json.clone().unwrap();
    assert_eq!(rep["dryRun"], true);
    assert_eq!(rep["steps"]["server"]["done"], false);
    assert_eq!(rep["steps"]["v1"]["counts"]["attendance"], 3);
    assert_eq!(rep["steps"]["csv"]["review"]["attendance"], 5);
    assert!(!dry2.out.contains(REAL_NAME) && !dry2.err.contains(REAL_NAME) && !dry2.out.contains("tcsync_test") && !dry2.out.contains("12345678"));
    assert!(!db.exists());
    assert_eq!(s2.st().done_calls.len(), 0);
    assert!(!dir.path().join("이관검토").exists());
    let cfg = dir.path().join("pc-settings.json");
    let (cfgs, outs, bks) = (p(&cfg), p(&dir.path().join("검토")), p(&dir.path().join("백업")));
    let full = sv(&["--institution", "yh", "--db", &dbs, "--commit", "--from-v1", &v1s, "--from-csv", &fs_, "--out", &outs, "--from-server", "--server", &s2.base, "--approval-code", "12345678", "--backup-dir", &bks, "--config", &cfgs]);
    let real = go(full.clone()).await.unwrap();
    assert_eq!(real.code, 0, "{}{}", real.err, real.out);
    let rep2 = real.json.unwrap();
    assert_eq!(rep2["steps"]["server"]["done"], true);
    assert_eq!(s2.st().done_calls.len(), 1);
    assert_eq!(rep2["counts"]["attendance"], 8);
    assert_eq!(rep2["integrity"]["integrity"], "ok");
    let c: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
    assert!(js::truthy(&c["pcInstallId"]) && js::truthy(&c["backupKey"]));
    assert!(dir.path().join("검토").join(csv::REVIEW_ATTENDANCE).exists());
    {
        let s = open_store(&dbs, "yh", false).unwrap();
        assert_eq!(meta(&s, "pc_install_id").unwrap(), c["pcInstallId"].as_str().unwrap());
        assert!(meta(&s, "bootstrap_at").is_some());
    }
    let rerun = go(full).await.unwrap();
    assert_eq!(rerun.code, 0, "{}", rerun.err);
    let rep3 = rerun.json.unwrap();
    assert_eq!(rep3["steps"]["server"]["skipped"], true);
    assert_eq!(rep3["steps"]["v1"]["replayed"], true);
    assert_eq!(rep3["steps"]["csv"]["replayed"], true);
    assert_eq!(rep3["counts"], rep2["counts"]);
    assert_eq!(s2.st().done_calls.len(), 1);
    assert_eq!(file_hash(&v1).unwrap(), before.0);
    assert_eq!(fingerprint_folder(&folder).unwrap(), before.1);
    assert_eq!(go(sv(&["--institution", "yh", "--db", &dbs, "--from-v1", &dbs])).await.unwrap().code, 2);
    assert_eq!(go(vec![]).await.unwrap().code, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn cli_mark_bootstrapped() {
    let dir = tmp();
    let db = dir.path().join("원본").join("yh.sqlite");
    let dbs = p(&db);
    {
        let s = open_store(&dbs, "yh", false).unwrap();
        s.set_meta(DONE_PENDING_META, Some(&js::stringify(&json!({ "body": { "counts": {}, "hashes": {}, "seq": 0, "backupAt": "x" }, "at": "x" })))).unwrap();
        s.set_meta("migration_cancelled", Some("2026-10-14T00:00:00Z")).unwrap();
    }
    let args = vec!["--institution".to_string(), "yh".into(), "--db".into(), dbs.clone(), "--mark-bootstrapped".into(), "--commit".into()];
    let go = |a: Vec<String>| tokio::task::spawn_blocking(move || run(&a.iter().map(|s| s.as_str()).collect::<Vec<_>>()));
    let r = go(args.clone()).await.unwrap();
    assert_eq!(r.code, 1);
    let j = r.json.unwrap();
    assert_eq!(j["error"]["code"], "mark_refused");
    assert!(j["error"]["message"].as_str().unwrap().contains("취소된 전환"));
    {
        let s = open_store(&dbs, "yh", false).unwrap();
        s.set_meta("migration_cancelled", None).unwrap();
        s.set_meta(DONE_PENDING_META, None).unwrap();
    }
    let j = go(args.clone()).await.unwrap().json.unwrap();
    assert_eq!(j["error"]["code"], "mark_refused");
    assert!(j["error"]["message"].as_str().unwrap().contains("미확정 표식"));
    {
        let s = open_store(&dbs, "yh", false).unwrap();
        s.set_meta(DONE_PENDING_META, Some(&js::stringify(&json!({ "body": {}, "at": "x" })))).unwrap();
    }
    let r = go(args).await.unwrap();
    assert_eq!(r.code, 0, "{}", r.err);
    assert_eq!(r.json.unwrap()["steps"]["mark"]["marked"], true);
    let s = open_store(&dbs, "yh", false).unwrap();
    assert!(meta(&s, "bootstrap_at").is_some());
    assert!(meta(&s, DONE_PENDING_META).is_none());
}

/// Rust 부트스트랩이 만든 원본을 JS openStore 가 그대로 연다(SQLite 파일이 계약). node 가 없으면 건너뛴다.
#[tokio::test]
async fn js_opens_rust_bootstrapped_db() {
    if std::process::Command::new("node").arg("--version").output().is_err() {
        eprintln!("node 없음 — 건너뜀");
        return;
    }
    let dir = tmp();
    let f = start(FakeOpts::default()).await;
    let c = client(&f.base, 1);
    let file = dir.path().join("db/yh.sqlite");
    {
        let mut st = open_store(&p(&file), "yh", false).unwrap();
        let log = quiet();
        run_bootstrap(&mut st, &c, &opts(&log, Some(backup(dir.path())))).await.unwrap();
    }
    let store_mod = format!("{}/../../../agent/src/pc/store/index.mjs", env!("CARGO_MANIFEST_DIR"));
    let script = format!(
        "const {{ openStore }} = await import({m}); const s = openStore({f}, 'yh'); const c = s.counts(); const a = s.getAttendance('sAAAAAAAAA','12','2026-10-06'); console.log(JSON.stringify({{ c, a: a.status, at: s.getMeta('bootstrap_at') != null, i: s.integrity() }})); s.close();",
        m = js::quote(&format!("file://{}", store_mod)),
        f = js::quote(&p(&file))
    );
    let o = std::process::Command::new("node").args(["--input-type=module", "-e", &script]).output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let v: Value = serde_json::from_slice(&o.stdout).unwrap();
    assert_eq!(v["c"]["attendance"], 5);
    assert_eq!(v["c"]["members"], 4);
    assert_eq!(v["a"], "결석");
    assert_eq!(v["at"], true);
    assert_eq!(v["i"]["integrity"], "ok");
}
