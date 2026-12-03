//! restore.mjs + scripts/restore-local-first.mjs — 새 DB 로만 복원한다(실행 중인 원본은 바꾸지 않는다).

use crate::crypto::open_backup;
use crate::database::mkdir_private;
use crate::jsutil::{dirname, is_absolute};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::io::Write;

pub fn restore_snapshot(snapshot: &str, config: &Value, destination: &str) -> Result<String, String> {
    let text = std::fs::read_to_string(snapshot).map_err(|e| e.to_string())?;
    let archive: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let institution = config.get("institution").cloned().unwrap_or(Value::Null);
    let key = crate::jsutil::js_string(config.get("backupKey"));
    let plaintext = open_backup(&archive, &institution, &key).map_err(|e| e.to_string())?;
    mkdir_private(&dirname(destination, cfg!(windows))).map_err(|e| e.to_string())?;
    {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(destination).map_err(|e| e.to_string())?;
        f.write_all(&plaintext).map_err(|e| e.to_string())?;
    }
    let verify = || -> Result<(), String> {
        let db = Connection::open_with_flags(destination, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| e.to_string())?;
        let ok: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0)).map_err(|e| e.to_string())?;
        let fk = {
            let mut st = db.prepare("PRAGMA foreign_key_check").map_err(|e| e.to_string())?;
            let mut rows = st.query([]).map_err(|e| e.to_string())?;
            rows.next().map_err(|e| e.to_string())?.is_some()
        };
        let inst: Option<String> = db
            .query_row("SELECT value FROM meta WHERE key='institution'", [], |r| r.get(0))
            .map(Some)
            .or_else(|e| if matches!(e, rusqlite::Error::QueryReturnedNoRows) { Ok(None) } else { Err(e.to_string()) })?;
        if ok != "ok" || fk || !crate::jsutil::strict_eq(inst.map(Value::String).as_ref(), Some(&institution)) {
            return Err("백업 검증 실패".into());
        }
        Ok(())
    };
    if let Err(e) = verify() {
        let _ = std::fs::remove_file(destination);
        return Err(e);
    }
    Ok(destination.to_string())
}

/// `todaysconnection-local restore <설정파일> <백업파일> <새DB절대경로>` — 종료 코드를 돌려준다.
pub fn cli(args: &[String]) -> i32 {
    let (cfg, snap, dest) = (args.first(), args.get(1), args.get(2));
    let (Some(cfg), Some(snap), Some(dest)) = (cfg, snap, dest) else {
        eprintln!("사용법: todaysconnection-local restore 설정파일 백업파일 새DB절대경로");
        return 1;
    };
    if cfg.is_empty() || snap.is_empty() || dest.is_empty() || !is_absolute(dest, cfg!(windows)) {
        eprintln!("사용법: todaysconnection-local restore 설정파일 백업파일 새DB절대경로");
        return 1;
    }
    let run = || -> Result<(), String> {
        let text = std::fs::read_to_string(cfg).map_err(|e| e.to_string())?;
        let config: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        restore_snapshot(snap, &config, dest).map(|_| ())
    };
    match run() {
        Ok(()) => {
            println!("새 DB로 복원·검증했습니다. 원본은 유지됩니다. 서비스 종료 후 검수한 DB 경로로 설정을 전환하세요.");
            0
        }
        Err(_) => {
            eprintln!("복원 실패: 기관·키·백업·빈 대상 경로를 확인해 주세요.");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::LocalDatabase;
    use serde_json::json;

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("tc-restore-{}-{name}", crate::crypto::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn fixture(name: &str) -> String {
        format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"))
    }

    /// JS(service.mjs writeBackup) 가 만든 고정 백업을 Rust 로 복원한다.
    #[test]
    fn restores_js_golden_backup() {
        let config: Value = serde_json::from_str(&std::fs::read_to_string(fixture("js-golden-settings.json")).unwrap()).unwrap();
        let d = tmp("golden");
        let dest = d.join("restored.sqlite");
        let dest_s = dest.to_str().unwrap();
        restore_snapshot(&fixture("js-golden.tcbackup"), &config, dest_s).unwrap();
        let db = LocalDatabase::open(dest_s, "golden-inst").unwrap();
        let m = db.one("SELECT name FROM members", &[]).unwrap().unwrap();
        assert_eq!(m["name"], "가상회원");
        drop(db);
        // 덮어쓰지 않는다.
        assert!(restore_snapshot(&fixture("js-golden.tcbackup"), &config, dest_s).is_err());
        // 다른 키·다른 기관은 실패하고 대상 파일을 남기지 않는다.
        let other = d.join("wrong.sqlite");
        let mut bad = config.clone();
        bad["backupKey"] = json!(crate::crypto::random_key());
        assert!(restore_snapshot(&fixture("js-golden.tcbackup"), &bad, other.to_str().unwrap()).is_err());
        assert!(!other.exists());
        let mut inst = config.clone();
        inst["institution"] = json!("another");
        assert_eq!(restore_snapshot(&fixture("js-golden.tcbackup"), &inst, other.to_str().unwrap()).unwrap_err(), "백업 기관이 다릅니다.");
        std::fs::remove_dir_all(d).ok();
    }

    /// Rust 가 만든 백업(같은 형식)을 Rust 로 복원한다. JS 쪽 복원은 tests/fixtures 밖의 교차 시험 스크립트로 확인.
    #[test]
    fn rust_backup_roundtrip() {
        let d = tmp("rt");
        let src = d.join("src.sqlite");
        let db = LocalDatabase::open(src.to_str().unwrap(), "inst-x").unwrap();
        db.run("INSERT INTO members VALUES ('1','이름','',1)", &[]).unwrap();
        let snap = d.join("snap.sqlite");
        {
            let mut dst = rusqlite::Connection::open(&snap).unwrap();
            rusqlite::backup::Backup::new(&db.conn, &mut dst).unwrap().run_to_completion(100, std::time::Duration::ZERO, None).unwrap();
        }
        let key = crate::crypto::random_key();
        let sealed = crate::crypto::seal_backup(&key, "inst-x", &std::fs::read(&snap).unwrap()).unwrap();
        let file = d.join("inst-x-1.tcbackup");
        std::fs::write(&file, crate::jsutil::js_stringify(&sealed)).unwrap();
        let config = json!({ "institution": "inst-x", "backupKey": key });
        let out = d.join("new").join("restored.sqlite");
        restore_snapshot(file.to_str().unwrap(), &config, out.to_str().unwrap()).unwrap();
        let r = LocalDatabase::open(out.to_str().unwrap(), "inst-x").unwrap();
        assert_eq!(r.one("SELECT name FROM members", &[]).unwrap().unwrap()["name"], "이름");
        std::fs::remove_dir_all(d).ok();
    }

    /// 복원 뒤 검증(무결성·외래키·meta.institution) — 복호화는 되지만 내용이 다른 기관 DB 이거나 깨졌으면
    /// 실패하고 새 DB 파일을 남기지 않는다(R5 변이 검사: 검증을 끄면 잡는 시험이 없었다).
    #[test]
    fn restore_verify_rejects_foreign_or_corrupt_db() {
        let d = tmp("verify");
        let key = crate::crypto::random_key();
        let config = json!({ "institution": "inst-x", "backupKey": key });
        // ① 봉투는 inst-x 인데 안의 DB 는 inst-y 것
        let src = d.join("other.sqlite");
        let db = LocalDatabase::open(src.to_str().unwrap(), "inst-y").unwrap();
        let snap = d.join("snap.sqlite");
        {
            let mut dst = rusqlite::Connection::open(&snap).unwrap();
            rusqlite::backup::Backup::new(&db.conn, &mut dst).unwrap().run_to_completion(100, std::time::Duration::ZERO, None).unwrap();
        }
        let sealed = crate::crypto::seal_backup(&key, "inst-x", &std::fs::read(&snap).unwrap()).unwrap();
        let file = d.join("inst-x-2.tcbackup");
        std::fs::write(&file, crate::jsutil::js_stringify(&sealed)).unwrap();
        let out = d.join("foreign.sqlite");
        assert_eq!(restore_snapshot(file.to_str().unwrap(), &config, out.to_str().unwrap()).unwrap_err(), "백업 검증 실패");
        assert!(!out.exists(), "검증 실패면 새 DB 를 지운다");
        // ② 복호화는 되지만 SQLite 가 아닌 내용
        let sealed = crate::crypto::seal_backup(&key, "inst-x", b"not a sqlite database at all, just bytes").unwrap();
        let file = d.join("inst-x-3.tcbackup");
        std::fs::write(&file, crate::jsutil::js_stringify(&sealed)).unwrap();
        let out = d.join("corrupt.sqlite");
        assert!(restore_snapshot(file.to_str().unwrap(), &config, out.to_str().unwrap()).is_err());
        assert!(!out.exists(), "깨진 내용이면 새 DB 를 지운다");
        std::fs::remove_dir_all(d).ok();
    }
}
