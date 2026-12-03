//! 백업 복원 CLI (agent/scripts/restore-pc-backup.mjs). 종료 코드 0 / 1(복원 실패) / 2(인자·설정) / 3(예외) / 4(뒤처진 백업).
use super::config::resolve_path;
use super::lock::lock_holder;
use crate::js;
use crate::store::{b64_loose, read_json_file, restore_backup, save_json};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

const DATA_TABLES: &[(&str, &str)] = &[
    ("attendance", "출결"), ("interventions", "개입 기록"), ("memos", "메모"), ("absence_notices", "결석 사유"),
    ("members", "회원"), ("classes", "수업"), ("enrollments", "수강 등록"), ("enrollment_events", "수강 변동 이력"), ("analysis_actions", "분석 조치"),
    ("terms", "학기"), ("class_terms", "수업 기간"), ("term_breaks", "휴강 기간"), ("sms_log", "문자 기록"), ("pc_outbox", "PC 에서 서버로 올린 변경"),
    ("conflicts", "충돌 기록"), ("pending_deletes", "삭제 대기"),
];
const SERVER_KEEP_DAYS: i64 = 14;
const SYNC_MARKS: &[&str] = &["server_rev", "local_rev", "dirty", "version", "pushed_at", "result"];

fn compare_with_current(current: Option<&Path>, restored: &Path) -> Value {
    let Some(cur) = current.filter(|p| p.exists()) else { return json!({ "status": "missing" }) };
    let db = match rusqlite::Connection::open_with_flags(cur, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(d) => d,
        Err(_) => return json!({ "status": "unreadable" }),
    };
    let r = (|| -> rusqlite::Result<Value> {
        let qc: String = db.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
        if qc != "ok" {
            return Ok(json!({ "status": "unreadable" }));
        }
        let (last, _acked): (i64, i64) = db.query_row("SELECT last_seq, acked_seq FROM inbox_cursor WHERE id=1", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap_or((0, 0));
        let last_ack: Option<String> = db.query_row("SELECT value FROM meta WHERE key='last_ack_seq'", [], |r| r.get(0)).ok();
        db.execute("ATTACH DATABASE ? AS bk", [restored.display().to_string()])?;
        let mut by_kind = Map::new();
        let mut total = 0i64;
        let (mut pc_changes, mut pc_local, mut other, mut web_total) = (0i64, 0i64, 0i64, 0i64);
        let mut web_gone = Map::new();
        for (t, label) in DATA_TABLES {
            let cols: Vec<String> = if *t == "pc_outbox" {
                vec!["op_id".into()]
            } else {
                let mut st = db.prepare(&format!("PRAGMA main.table_info({})", t))?;
                let names = st.query_map([], |r| r.get::<_, String>(1))?.collect::<rusqlite::Result<Vec<_>>>()?;
                names.into_iter().filter(|c| !SYNC_MARKS.contains(&c.as_str())).collect()
            };
            let list = cols.iter().map(|c| format!("\"{}\"", c)).collect::<Vec<_>>().join(", ");
            let n: i64 = db.query_row(&format!("SELECT COUNT(*) n FROM (SELECT {l} FROM main.{t} EXCEPT SELECT {l} FROM bk.{t})", l = list, t = t), [], |r| r.get(0))?;
            if n == 0 {
                continue;
            }
            by_kind.insert((*label).into(), json!(n));
            total += n;
            if *t == "pc_outbox" {
                pc_changes += n;
            } else if *t == "conflicts" || *t == "pending_deletes" {
                pc_local += n;
            } else if *t == "interventions" || *t == "analysis_actions" {
                let web = if *t == "interventions" {
                    db.query_row(&format!("SELECT COUNT(*) n FROM (SELECT {l} FROM main.{t} WHERE COALESCE(source,'') <> 'pc' EXCEPT SELECT {l} FROM bk.{t})", l = list, t = t), [], |r| r.get(0))?
                } else {
                    n
                };
                if web > 0 {
                    web_gone.insert((*label).into(), json!(web));
                    web_total += web;
                }
                other += n - web;
            } else {
                other += n;
            }
        }
        db.execute_batch("DETACH DATABASE bk")?;
        Ok(json!({ "status": "opened", "lastSeq": last, "lastAckSeq": last_ack.map(|s| js::num(js::to_number(&json!(s)))),
            "loss": { "total": total, "byKind": by_kind, "pcChanges": pc_changes, "webGone": web_gone, "webGoneTotal": web_total, "pcLocal": pc_local, "other": other } }))
    })();
    r.unwrap_or_else(|_| json!({ "status": "unreadable" }))
}

fn newer_backups(chosen: &Path, chosen_at: &str, institution: &str, dirs: &[Option<PathBuf>]) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<Value> = vec![];
    let chosen = resolve_path(chosen);
    for dir in dirs.iter().flatten() {
        let Ok(rd) = std::fs::read_dir(dir) else { continue };
        let mut names: Vec<String> = rd.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".tcbackup")).collect();
        names.sort();
        for n in names {
            let f = resolve_path(&dir.join(&n));
            if f == chosen || !seen.insert(f.clone()) {
                continue;
            }
            if let Some(h) = std::fs::read(&f).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) {
                if h.get("institution").and_then(|v| v.as_str()) == Some(institution) {
                    if let Some(at) = h.get("at").and_then(|v| v.as_str()) {
                        if at > chosen_at {
                            out.push(json!({ "file": f.display().to_string(), "at": at, "ackSeq": h.get("ackSeq").cloned().unwrap_or(Value::Null) }));
                        }
                    }
                }
            }
        }
    }
    out.sort_by(|a, b| b["at"].as_str().cmp(&a["at"].as_str()));
    out
}

fn arg(args: &[String], name: &str) -> String {
    match args.iter().position(|a| a == &format!("--{}", name)) {
        Some(i) => args.get(i + 1).cloned().unwrap_or_default(),
        None => String::new(),
    }
}
fn die(msg: &str, code: i32) -> i32 {
    eprintln!("[복원] 오류: {}", msg);
    code
}

pub fn run_cli(args: &[String], exe_dir: &Path) -> i32 {
    let flag = |n: &str| args.iter().any(|a| a == &format!("--{}", n));
    let (snapshot, to) = (arg(args, "restore-backup"), arg(args, "to"));
    if snapshot.is_empty() || to.is_empty() {
        return die("--restore-backup <백업 파일> --to <새 DB 파일 경로> 가 필요합니다.", 2);
    }
    let cfg_arg = arg(args, "config");
    let config_file = resolve_path(Path::new(&if !cfg_arg.is_empty() {
        cfg_arg
    } else {
        std::env::var("TC_CONFIG").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| exe_dir.join("config.json").display().to_string())
    }));
    let config = match read_json_file(&config_file) {
        Ok(Some(v)) => v,
        Ok(None) => return die(&format!("설정 파일을 읽지 못했습니다({}): ENOENT", config_file.display()), 2),
        Err(e) => {
            let why = if e.kind() == std::io::ErrorKind::InvalidData { "JSON 형식이 틀립니다".to_string() } else { crate::error::io_code(&e).to_string() };
            return die(&format!("설정 파일을 읽지 못했습니다({}): {}", config_file.display(), why), 2);
        }
    };
    let institution = config.get("institution").map(js::to_js_string).unwrap_or_default();
    if !super::config::institution_ok(&institution) {
        return die("설정 파일에 institution(기관 코드)이 없습니다.", 2);
    }
    let key = match config.get("backupKey") {
        Some(Value::String(s)) if b64_loose(s).len() == 32 => s.clone(),
        _ => return die("설정 파일의 backupKey 가 없거나 모양이 틀립니다. 백업을 만든 때의 키를 되살려 주세요(새 키로는 열 수 없습니다).", 2),
    };
    let dest = resolve_path(Path::new(&to));
    let cfg_db = config.get("db").filter(|v| js::truthy(v)).map(|v| resolve_path(Path::new(&js::to_js_string(v))));
    if cfg_db.as_ref() == Some(&dest) {
        return die("--to 가 지금 원본 DB 와 같습니다. 새 파일 경로를 주십시오(기존 원본을 덮지 않습니다).", 2);
    }
    if let Some(db) = &cfg_db {
        if let Some(h) = lock_holder(Path::new(&format!("{}.lock", db.display()))) {
            return die(&format!("PC 원본 프로그램이 실행 중입니다(pid {}). 프로그램을 끈 뒤 다시 실행하십시오.", h["pid"]), 2);
        }
    }
    let snap = resolve_path(Path::new(&snapshot));
    let info = match restore_backup(&snap, &institution, &key, &dest) {
        Ok(i) => i,
        Err(e) => {
            println!("{}", js::stringify_pretty(&json!({ "ok": false, "error": { "code": if e.code.is_empty() { "error".to_string() } else { e.code.clone() }, "message": e.message } })));
            return 1;
        }
    };
    let backup_at = info["backupAt"].as_str().unwrap_or("").to_string();
    let last_seq = info["lastSeq"].as_i64().unwrap_or(0);
    let accept_loss = flag("accept-loss");
    let current = compare_with_current(cfg_db.as_deref(), &dest);
    let bdir = config.get("backupDirectory").filter(|v| js::truthy(v)).map(|v| resolve_path(Path::new(&js::to_js_string(v))));
    let newer = newer_backups(&snap, &backup_at, &institution, &[snap.parent().map(|p| p.to_path_buf()), bdir]);
    let opened = current["status"] == "opened";
    let ack_ahead = opened && current["lastAckSeq"].as_i64().map(|a| a > last_seq).unwrap_or(false);
    let behind = if opened { current["loss"]["total"].as_i64().unwrap_or(0) > 0 || ack_ahead } else { !newer.is_empty() };
    let compared_with = json!({ "db": cfg_db.as_ref().map(|p| p.display().to_string()), "status": current["status"],
        "lastSeq": current.get("lastSeq").cloned().unwrap_or(Value::Null), "lastAckSeq": current.get("lastAckSeq").cloned().unwrap_or(Value::Null) });
    let suggestion = newer.first().map(|n| json!({ "file": n["file"], "at": n["at"], "ackSeq": n["ackSeq"], "newerCount": newer.len() })).unwrap_or(Value::Null);
    let age_days = js::parse_ms(&backup_at).map(|t| ((chrono::Utc::now().timestamp_millis() - t) as f64 / 86_400_000.0).floor().max(0.0) as i64).unwrap_or(0);
    let keep_note = if age_days < SERVER_KEEP_DAYS {
        format!("서버가 확인(ack) 뒤 {}일 보관하므로 PC 를 켜면 다시 받습니다(이 백업은 {}일 전)", SERVER_KEEP_DAYS, age_days)
    } else {
        format!("이 백업은 {}일 전이라 서버 보관 기한(ack 뒤 {}일)이 지난 것은 다시 받지 못할 수 있습니다", age_days, SERVER_KEEP_DAYS)
    };
    let kinds = |m: &Value| m.as_object().map(|o| o.iter().map(|(k, n)| format!("{} {}", k, n)).collect::<Vec<_>>().join(", ")).unwrap_or_default();
    let loss_text = || -> String {
        let mut parts = vec![];
        if opened {
            let l = &current["loss"];
            let n = |k: &str| l[k].as_i64().unwrap_or(0);
            if n("total") > 0 {
                parts.push(format!("지금 원본에만 있는 자료 {}줄({})이 복원본에 없습니다", n("total"), kinds(&l["byKind"])));
            }
            if n("webGoneTotal") > 0 {
                parts.push(format!("그중 웹에서 받은 {}건은 서버가 확인 즉시 지워 다시 받을 수 없습니다", kinds(&l["webGone"])));
            }
            if n("pcChanges") > 0 {
                parts.push(format!("PC·엑셀에서 고쳐 서버에 올린 변경 {}건은 서버에는 있지만 PC 로 되돌아오지 않아 복원본이 서버와 어긋납니다", n("pcChanges")));
            }
            if n("other") > 0 {
                parts.push(format!("나머지 {}줄(출결·명단 등) 중 웹에서 온 변경은 {}", n("other"), keep_note));
            }
            if n("pcLocal") > 0 {
                parts.push(format!("PC 화면에서 처리할 일(충돌 기록·삭제 대기) {}줄은 백업 때 상태로 돌아갑니다", n("pcLocal")));
            }
            if ack_ahead && n("total") == 0 {
                parts.push(format!("서버가 확인받은 사건 seq {}~{} 가 백업 뒤에 있습니다 — 개입·조치 사건은 서버에서 이미 지워졌고, 그 밖의 사건은 {}", last_seq + 1, current["lastAckSeq"], keep_note));
            }
        } else {
            parts.push(format!(
                "지금 원본 DB 를 열 수 없어({}) 사라지는 건수를 셀 수 없습니다. 백업 시각({}) 뒤에 PC·엑셀에서 고친 것과 웹에서 받은 개입·조치 기록은 복원본에 없고 다시 받을 수 없습니다. 그 밖의 웹 변경(출결·명단 등)은 {}",
                if current["status"] == "missing" { "파일 없음" } else { "열기·검사 실패" }, backup_at, keep_note
            ));
        }
        parts.join(" · ")
    };
    let loss = current.get("loss").cloned().unwrap_or(Value::Null);
    if behind && !accept_loss {
        let _ = std::fs::remove_file(&dest);
        let mut message = if opened { format!("이 백업({})은 지금 원본보다 뒤처졌습니다. {}.", backup_at, loss_text()) } else { format!("폴더에 이 백업({})보다 새 백업이 {}개 있습니다.", backup_at, newer.len()) };
        message += &if !suggestion.is_null() { format!(" 더 새 백업을 쓰십시오: {}", suggestion["file"].as_str().unwrap_or("")) } else { " 지금 원본을 그대로 쓰는 것이 안전합니다.".into() };
        message += " 알고도 이 백업으로 되돌리려면 --accept-loss 를 붙여 다시 실행하십시오.";
        println!("{}", js::stringify_pretty(&json!({ "ok": false, "error": { "code": "backup_behind", "message": message }, "backupAt": backup_at, "lastSeq": last_seq, "lastAckSeq": info["lastAckSeq"],
            "comparedWith": compared_with, "loss": loss, "suggestion": suggestion })));
        return 4;
    }
    let mut report = json!({ "ok": true, "restoredTo": dest.display().to_string(), "backupAt": backup_at, "lastSeq": last_seq, "ackedSeq": info["ackedSeq"], "lastAckSeq": info["lastAckSeq"], "used": false,
        "comparedWith": compared_with, "loss": loss, "backupAgeDays": age_days, "serverKeepDays": SERVER_KEEP_DAYS, "acceptedLoss": behind && accept_loss, "suggestion": suggestion });
    if behind || !opened {
        report["warning"] = json!(loss_text() + &if !suggestion.is_null() { format!(" 더 새 백업: {}", suggestion["file"].as_str().unwrap_or("")) } else { String::new() });
    }
    if flag("use") {
        let fresh = match read_json_file(&config_file) {
            Ok(Some(v)) => v,
            _ => return die("설정 파일을 다시 읽지 못했습니다.", 3),
        };
        let prev = fresh.get("db").filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null);
        let mut m = fresh.as_object().cloned().unwrap_or_default();
        m.insert("db".into(), json!(dest.display().to_string()));
        if let Err(e) = save_json(&config_file, &Value::Object(m)) {
            return die(&e.message, 3);
        }
        report["used"] = json!(true);
        report["previousDb"] = prev;
    }
    let resend = format!("PC 프로그램을 켜면 서버에 아직 남아 있는 사건(복원본 커서 seq {} 뒤 중 서버가 지우지 않은 것)만 다시 받습니다.", last_seq);
    report["next"] = json!(if report["used"] == json!(true) {
        format!("설정의 원본 DB 를 복원한 파일로 바꿨습니다(옛 원본 파일은 그대로 남아 있습니다). {}", resend)
            + if report.get("warning").is_some() { " 위 warning 에서 \"다시 받을 수 없다\"·\"서버와 어긋난다\" 고 적은 자료는 웹·엑셀에서 그 기간 기록을 확인해 다시 입력하십시오." } else { "" }
    } else {
        "복원만 했습니다. 이 파일을 원본으로 쓰려면 --use 를 붙여 다시 하거나 설정 파일의 db 를 이 경로로 바꾸십시오.".into()
    });
    println!("{}", js::stringify_pretty(&report));
    0
}
