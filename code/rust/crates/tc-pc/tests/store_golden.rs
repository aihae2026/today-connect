//! 골든 대조: 순수 벡터(vectors_cli — pc-vectors 적합성 시험과 같은 fn 이름), 백업(.tcbackup JS 호환 양방향), 스키마.
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use tc_pc::store::{open_store, restore_backup, seal, write_backup, PcStore, W};

fn golden() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../golden/data")
}
fn read(rel: &str) -> Value {
    serde_json::from_slice(&std::fs::read(golden().join(rel)).unwrap_or_else(|_| panic!("골든 없음: {}", rel))).unwrap()
}
fn fn_of(file: &str, v: &Value) -> String {
    if let Some(f) = v["input"]["fn"].as_str() {
        return f.into();
    }
    match file {
        "contract-hash.json" => "hashRows",
        "rounds.json" => "roundNoOfDate",
        "analysis-build-input.json" => "buildInput",
        "config-normalize.json" => "normalizePcConfig",
        "install-id.json" => "installId",
        "handover-hash.json" => {
            if v["name"] == "retention-dated-hash" {
                "retentionDatedHash"
            } else {
                "handoverHash"
            }
        }
        _ => panic!("fn 모름 {}", file),
    }
    .into()
}

#[test]
fn vectors_match_golden() {
    let files = [
        "shared/contract-hash.json", "shared/handover-hash.json", "shared/rounds.json", "shared/schedule.json", "shared/analysis-build-input.json", "shared/analysis-schedule.json",
        "pc/canonical.json", "pc/config-normalize.json", "pc/install-id.json",
    ];
    let mut n = 0;
    for rel in files {
        let file = rel.rsplit('/').next().unwrap();
        for v in read(rel).as_array().unwrap() {
            let f = fn_of(file, v);
            let mut input = v["input"].clone();
            if let Some(m) = input.as_object_mut() {
                m.shift_remove("fn");
            }
            if f == "normalizePcConfig" && cfg!(windows) {
                continue; // 골든 경로가 POSIX(/fake-root) — path.resolve 결과가 다르다
            }
            let out = tc_pc::vectors_cli(&f, input).unwrap();
            assert_eq!(out, v["output"], "{} :: {}", rel, v["name"]);
            n += 1;
        }
    }
    assert!(n > 100, "벡터 {}개", n);
}

#[test]
fn aes_gcm_and_filename_vectors() {
    use base64::Engine;
    let b = base64::engine::general_purpose::STANDARD;
    for v in read("pc/backup/aes-gcm.json").as_array().unwrap() {
        let i = &v["input"];
        let plain = b.decode(i["plaintextB64"].as_str().unwrap()).unwrap();
        let iv: [u8; 12] = b.decode(i["ivB64"].as_str().unwrap()).unwrap().try_into().unwrap();
        let inst = i["aad"].as_str().unwrap().strip_prefix("tc-backup-v2:").unwrap();
        let (arch, _) = seal(&plain, inst, i["keyB64"].as_str().unwrap(), "2026-10-01T00:00:00.000Z", 0, Some(iv)).unwrap();
        assert_eq!(arch["ciphertext"], v["output"]["ciphertextB64"], "{}", v["name"]);
        assert_eq!(arch["tag"], v["output"]["tagB64"], "{}", v["name"]);
    }
    for v in read("pc/backup/filename.json").as_array().unwrap() {
        let at = v["input"]["at"].as_str().unwrap();
        assert_eq!(json!(format!("{}-{}.tcbackup", v["input"]["institution"].as_str().unwrap(), at.replace([':', '.'], "-"))), v["output"]);
    }
}

#[test]
fn restore_js_made_tcbackup() {
    let exp = read("pc/backup/sample-expected.json");
    let cfg = read("pc/backup/sample-config.json");
    let tmp = tempfile::tempdir().unwrap();
    let dest = tmp.path().join("r.sqlite");
    let r = restore_backup(&golden().join("pc/backup/sample.tcbackup"), "inst-a", cfg["backupKey"].as_str().unwrap(), &dest).unwrap();
    for k in ["lastSeq", "ackedSeq", "lastAckSeq", "backupAt", "dbHash"] {
        assert_eq!(r[k], exp["restore"][k], "{}", k);
    }
    // 키 순서(markAcked 가 앞 1024바이트에서 dbHash 를 찾는다)
    let raw: Value = serde_json::from_slice(&std::fs::read(golden().join("pc/backup/sample.tcbackup")).unwrap()).unwrap();
    assert_eq!(raw.as_object().unwrap().keys().cloned().collect::<Vec<_>>(), exp["keyOrder"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect::<Vec<_>>());
    // 덮어쓰기 거절
    assert_eq!(restore_backup(&golden().join("pc/backup/sample.tcbackup"), "inst-a", cfg["backupKey"].as_str().unwrap(), &dest).unwrap_err().code, "exists");
    // 틀린 키
    let other = tc_pc::store::random_key();
    assert_eq!(restore_backup(&golden().join("pc/backup/sample.tcbackup"), "inst-a", &other, &tmp.path().join("x.sqlite")).unwrap_err().code, "decrypt_failed");
}

#[test]
fn rust_backup_keyorder_ack_and_js_restore() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let db = root.join("원본").join("yh.sqlite");
    let bdir = root.join("백업");
    let key = tc_pc::store::random_key();
    let mut st = open_store(&db.display().to_string(), "yh", false).unwrap();
    st.upsert_class(&json!({ "id": "c1", "name": "수업A" }), W::src("bootstrap")).unwrap();
    st.upsert_member(&json!({ "memberNo": "M001", "name": "가짜이름" }), W::src("bootstrap")).unwrap();
    st.advance_inbox(5).unwrap();
    // ack 전 백업 강제
    assert_eq!(st.mark_acked(5).unwrap_err().code, "backup_required");
    let clock = tc_pc::system_clock();
    let b = write_backup(&st, &bdir.display().to_string(), &key, &clock).unwrap();
    assert_eq!(b.ack_seq, 5);
    let r = st.mark_acked(5).unwrap();
    assert_eq!(r["dbHash"], json!(b.db_hash));
    assert!(st.mark_acked(6).is_err());
    let text = std::fs::read_to_string(&b.path).unwrap();
    assert!(text.starts_with("{\"v\":2,\"schema\":2,\"institution\":\"yh\",\"at\":"), "키 순서");
    // 같은 폴더 백업 거절
    assert_eq!(write_backup(&st, &root.join("원본").display().to_string(), &key, &clock).unwrap_err().message, "백업 폴더는 운영 DB 와 다른 폴더여야 합니다.");
    st.close();
    // Rust 복원
    let dest = root.join("복원").join("a.sqlite");
    let info = restore_backup(Path::new(&b.path), "yh", &key, &dest).unwrap();
    assert_eq!(info["lastSeq"], 5);
    let s2 = PcStore::open(&dest.display().to_string(), "yh", false).unwrap();
    assert_eq!(s2.get_member("M001").unwrap().unwrap()["name"], "가짜이름");
    // JS 복원(node 가 있으면): Rust 가 만든 .tcbackup 을 JS restoreBackup 이 연다.
    let agent = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../agent/src/pc/store/index.mjs");
    let script = format!(
        "const S = await import({:?}); const r = await S.restoreBackup({:?}, {{ institution: 'yh', backupKey: {:?} }}, {:?}); const s = S.openStore({:?}, 'yh'); console.log(JSON.stringify({{ lastSeq: r.lastSeq, dbHash: r.dbHash, name: s.getMember('M001').name }})); s.close();",
        url_of(&agent), b.path, key, root.join("js.sqlite").display().to_string(), root.join("js.sqlite").display().to_string()
    );
    match Command::new("node").args(["--input-type=module", "-e", &script]).output() {
        Ok(o) if o.status.success() => {
            let v: Value = serde_json::from_slice(&o.stdout).unwrap();
            assert_eq!(v, json!({ "lastSeq": 5, "dbHash": b.db_hash, "name": "가짜이름" }));
        }
        Ok(o) => panic!("JS 복원 실패: {}", String::from_utf8_lossy(&o.stderr)),
        Err(_) => eprintln!("node 없음 — JS 복원 대조 건너뜀"),
    }
}
fn url_of(p: &Path) -> String {
    format!("file://{}", p.canonicalize().unwrap().display())
}

#[test]
fn schema_matches_golden() {
    let g = read("pc/schema.json");
    assert_eq!(json!(tc_pc::store::DDL), g["ddl"]);
    assert_eq!(json!(tc_pc::store::PRAGMAS), g["pragmas"]);
    assert_eq!(json!(tc_pc::store::TABLES), g["tables"]);
    let tmp = tempfile::tempdir().unwrap();
    let st = open_store(&tmp.path().join("a.sqlite").display().to_string(), "inst-a", false).unwrap();
    let uv = st.one("PRAGMA user_version", []).unwrap().unwrap();
    assert_eq!(uv["user_version"], g["userVersion"]);
    let jm = st.one("PRAGMA journal_mode", []).unwrap().unwrap();
    assert_eq!(jm["journal_mode"], g["journalMode"]);
    let meta: Vec<Value> = st.all("SELECT * FROM meta ORDER BY key", []).unwrap().into_iter().map(Value::Object).collect();
    assert_eq!(json!(meta), g["meta"]);
    let mut master: Vec<Value> = st.all("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL", []).unwrap().into_iter().map(Value::Object).collect();
    let mut want = g["sqliteMaster"].as_array().unwrap().clone();
    let key = |v: &Value| format!("{}|{}", v["type"], v["name"]);
    master.sort_by_key(key);
    want.sort_by_key(key);
    assert_eq!(master, want);
    // 거절: v1 원본
    let v1 = tmp.path().join("v1.sqlite");
    rusqlite::Connection::open(&v1).unwrap().execute_batch("CREATE TABLE programs(id TEXT); PRAGMA user_version=1;").unwrap();
    assert_eq!(open_store(&v1.display().to_string(), "inst-a", false).err().unwrap().code, "migration_required");
    drop(st);
    assert_eq!(open_store(&tmp.path().join("a.sqlite").display().to_string(), "other", false).err().unwrap().code, "institution_mismatch");
}

/// 복원 무결성 검사 — 복호화·스키마·기관은 맞지만 색인 페이지가 깨진 원본은 `corrupt` 로 거절하고 새 파일을 남기지 않는다.
/// (R5 변이 검사: integrity_check 를 끄면 잡는 시험이 없었다)
#[test]
fn restore_rejects_integrity_failure() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let db = root.join("원본").join("yh.sqlite");
    let key = tc_pc::store::random_key();
    let st = open_store(&db.display().to_string(), "yh", false).unwrap();
    st.upsert_class(&json!({ "id": "c1", "name": "수업A" }), W::src("bootstrap")).unwrap();
    for i in 0..400 {
        let m = format!("M{:04}", i);
        st.upsert_member(&json!({ "memberNo": m, "name": "가짜" }), W::src("bootstrap")).unwrap();
        st.set_attendance(&json!({ "classId": "c1", "memberNo": m, "sessionDate": format!("2026-{:02}-{:02}", 1 + i % 12, 1 + i % 28), "status": "출석", "recordedBy": "b" }), W::src("bootstrap")).unwrap();
    }
    let mut bytes = tc_pc::store::snapshot_bytes(&st).unwrap();
    let (root_page, page_size): (i64, i64) = {
        let c = st.conn();
        (c.query_row("SELECT rootpage FROM sqlite_master WHERE name='ix_att_date'", [], |r| r.get(0)).unwrap(),
         c.query_row("PRAGMA page_size", [], |r| r.get(0)).unwrap())
    };
    // 색인 루트 페이지의 셀 영역(페이지 끝 쪽)을 망가뜨린다 — 표·meta·user_version 은 그대로.
    let end = (root_page * page_size) as usize;
    for b in &mut bytes[end - 200..end - 8] { *b = 0x5a; }
    {   // 정말 무결성 검사에서만 걸리는 파일인지(열리고 meta 는 읽힌다) 확인
        let probe = root.join("probe.sqlite");
        std::fs::write(&probe, &bytes).unwrap();
        let c = rusqlite::Connection::open(&probe).unwrap();
        let ic: String = c.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
        assert_ne!(ic, "ok");
        let inst: String = c.query_row("SELECT value FROM meta WHERE key='institution'", [], |r| r.get(0)).unwrap();
        assert_eq!(inst, "yh");
    }
    let (archive, _) = seal(&bytes, "yh", &key, "2026-10-30T00:00:00.000Z", 0, None).unwrap();
    let file = root.join("깨진.tcbackup");
    std::fs::write(&file, tc_pc::js::stringify(&archive)).unwrap();
    let dest = root.join("복원").join("b.sqlite");
    let e = restore_backup(&file, "yh", &key, &dest).unwrap_err();
    assert_eq!(e.code, "corrupt", "{}", e.message);
    assert!(!dest.exists(), "검사 실패면 새 DB 를 지운다");
}

/// 복원 외래키 검사 — 없는 회원을 가리키는 수강 줄이 든 원본은 `corrupt` 로 거절하고 새 파일을 남기지 않는다(R5 변이).
#[test]
fn restore_rejects_foreign_key_violation() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let db = root.join("원본").join("yh.sqlite");
    let key = tc_pc::store::random_key();
    let st = open_store(&db.display().to_string(), "yh", false).unwrap();
    st.upsert_class(&json!({ "id": "c1", "name": "수업A" }), W::src("bootstrap")).unwrap();
    let probe = root.join("probe.sqlite");
    std::fs::write(&probe, tc_pc::store::snapshot_bytes(&st).unwrap()).unwrap();
    {
        let c = rusqlite::Connection::open(&probe).unwrap();
        c.execute_batch("PRAGMA foreign_keys=OFF; INSERT INTO enrollments(class_id, member_no, status) VALUES ('c1', 'NOPE', 'active');").unwrap();
        let ic: String = c.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
        assert_eq!(ic, "ok", "무결성은 통과하고 외래키만 어긋난 파일");
    }
    let (archive, _) = seal(&std::fs::read(&probe).unwrap(), "yh", &key, "2026-10-30T00:00:00.000Z", 0, None).unwrap();
    let file = root.join("외래키.tcbackup");
    std::fs::write(&file, tc_pc::js::stringify(&archive)).unwrap();
    let dest = root.join("복원").join("c.sqlite");
    let e = restore_backup(&file, "yh", &key, &dest).unwrap_err();
    assert_eq!(e.code, "corrupt", "{}", e.message);
    assert!(!dest.exists());
}
