//! PC 원본 초기 이행 CLI (scripts/migrate-to-pc-original.mjs). 드라이런이 기본 — 실제로 쓰려면 --commit.

use super::bootstrap::{run_bootstrap, BackupTarget, BootstrapOpts};
use super::client::BootstrapClient;
use super::csv::{apply_review, import_legacy_csv, write_review_files};
use super::v1::{file_hash, import_v1};
use crate::app::config::{derive_pc_install_id, resolve_path};
use crate::app::lock::{acquire_lock, lock_holder, Lock};
use crate::error::PcError;
use crate::js;
use crate::store::{load_or_create_backup_key, open_store, read_json_file, save_json, PcStore};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

const HELP: &str = "PC 원본 초기 이행 CLI (설계 §4). 드라이런이 기본 — 실제로 쓰려면 --commit.

  node scripts/migrate-to-pc-original.mjs --institution yh --db C:\\오늘의연결\\원본\\yh.sqlite [--commit]
       --from-server --server https://api.example --approval-code 12345678 --backup-dir D:\\오늘의연결-백업 [--config C:\\오늘의연결\\pc-settings.json]
       --from-csv C:\\오늘의연결\\자료 [--out C:\\오늘의연결\\이관검토]
       --from-v1 C:\\오늘의연결\\local-first\\yh.sqlite
       --apply-review C:\\오늘의연결\\이관검토
       --mark-bootstrapped   (done 응답 유실·승인 코드 만료로 서버만 pc 모드가 됐을 때, 웹에서 확인 후 수동 표시)
       --resume-done         (done 을 보냈지만 확정을 못 받았을 때 — 받기 없이 같은 본문으로 done 만 다시. 표식이 있으면 --from-server 도 자동으로 이렇게 한다)

  PC 원본 프로그램이 켜져 있으면(<db>.lock 의 pid 가 살아 있음) 거절한다 — 프로그램을 닫고 실행하십시오.

  동기화 키: 환경변수 TC_SYNC_KEY > 설정 파일 syncKey > 옛 config.json(--legacy-config)의 기관.동기화키 > --sync-key(비권장).
  승인 코드: --approval-code 또는 환경변수 TC_APPROVAL_CODE.
  드라이런: 원본 DB 사본(임시 폴더)에 적용해 결과만 보고하고 지운다. 검토 목록은 --out 을 준 경우에만 쓴다.
  로그·보고에는 건수만 나온다(실명·키·코드 없음). 원본 CSV·v1 DB 는 읽기만 하며 해시로 불변을 확인한다.";

/// 종료 코드를 가진 멈춤(die).
struct Die(String, i32);

fn log(line: &str) {
    eprintln!("{}", line);
}
fn read_err(e: &std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::InvalidData {
        "JSON 형식이 틀립니다(쉼표·따옴표·괄호를 확인하십시오)".into()
    } else {
        crate::error::io_code(e).to_string()
    }
}

struct Args(Vec<String>);
impl Args {
    fn flag(&self, n: &str) -> bool {
        self.0.iter().any(|a| a == &format!("--{}", n))
    }
    fn arg(&self, n: &str) -> String {
        match self.0.iter().position(|a| a == &format!("--{}", n)) {
            Some(i) => self.0.get(i + 1).cloned().unwrap_or_default(),
            None => String::new(),
        }
    }
}

fn sval(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(o) => js::to_js_string(o),
    }
}
fn nested(v: &Option<Value>, a: &str, b: &str) -> String {
    sval(v.as_ref().and_then(|x| x.get(a)).and_then(|x| x.get(b)))
}
fn or(a: String, b: String) -> String {
    if a.is_empty() {
        b
    } else {
        a
    }
}

/// `--migrate` 뒤의 인자. 반환 = 종료 코드.
pub async fn run_cli(args: Vec<String>) -> i32 {
    let mut lock: Option<Lock> = None;
    let r = main(Args(args), &mut lock).await;
    if let Some(l) = lock.take() {
        l.release();
    }
    match r {
        Ok(code) => code,
        Err(Die(msg, code)) => {
            eprintln!("[이행] 오류: {}", msg);
            code
        }
    }
}

async fn main(a: Args, lock: &mut Option<Lock>) -> Result<i32, Die> {
    if a.flag("help") || a.0.is_empty() {
        println!("{}", HELP);
        return Ok(0);
    }
    let die = |m: String| Die(m, 2);
    let ex3 = |e: PcError| Die(e.message, 3);
    let commit = a.flag("commit");
    let dry_run = !commit || a.flag("dry-run");
    let mut config: Value = json!({});
    let config_file: Option<PathBuf> = Some(a.arg("config")).filter(|s| !s.is_empty()).map(|s| resolve_path(Path::new(&s)));
    if let Some(cf) = &config_file {
        match read_json_file(cf) {
            Ok(Some(v)) => config = v,
            Ok(None) => {}
            Err(e) => return Err(die(format!("설정 파일을 읽지 못했습니다: {}", read_err(&e)))),
        }
    }
    let mut legacy: Option<Value> = None;
    let lc = a.arg("legacy-config");
    if !lc.is_empty() {
        match read_json_file(&resolve_path(Path::new(&lc))) {
            Ok(Some(v)) => legacy = Some(v),
            Ok(None) => return Err(die("옛 config.json 을 읽지 못했습니다: ENOENT".into())),
            Err(e) => return Err(die(format!("옛 config.json 을 읽지 못했습니다: {}", read_err(&e)))),
        }
    }
    let institution = or(or(a.arg("institution"), sval(config.get("institution"))), nested(&legacy, "기관", "slug"));
    if !crate::app::config::institution_ok(&institution) {
        return Err(die("--institution 은 영문 소문자·숫자·하이픈 기관 코드여야 합니다.".into()));
    }
    let db_arg = or(a.arg("db"), sval(config.get("db")));
    if db_arg.is_empty() {
        return Err(die("--db <원본 SQLite 경로> 가 필요합니다.".into()));
    }
    let db_file = resolve_path(Path::new(&db_arg));
    let db_s = db_file.display().to_string();
    let w_server = a.flag("from-server") || a.flag("resume-done");
    let w_csv = a.arg("from-csv");
    let w_v1 = a.arg("from-v1");
    let w_review = a.arg("apply-review");
    let w_mark = a.flag("mark-bootstrapped");
    if !w_server && w_csv.is_empty() && w_v1.is_empty() && w_review.is_empty() && !w_mark {
        return Err(die("--from-server / --from-csv <폴더> / --from-v1 <파일> / --apply-review <폴더> / --mark-bootstrapped 중 하나는 필요합니다.".into()));
    }
    if !w_v1.is_empty() && resolve_path(Path::new(&w_v1)) == db_file {
        return Err(die("--from-v1 파일과 --db 가 같습니다. 새 원본 파일 경로를 --db 로 주세요.".into()));
    }
    let lock_file = PathBuf::from(format!("{}.lock", db_s));
    let running = |pid: Option<i64>| format!("PC 원본 프로그램이 실행 중입니다(pid {}). 프로그램을 닫은 뒤 다시 실행하십시오.", pid.map(|p| p.to_string()).unwrap_or_else(|| "?".into()));
    if dry_run {
        if let Some(h) = lock_holder(&lock_file) {
            return Err(die(running(h["pid"].as_i64())));
        }
    } else {
        match acquire_lock(&lock_file) {
            Ok(l) => *lock = Some(l),
            Err(e) if e.code == "running" => return Err(die(running(e.detail["pid"].as_i64()))),
            Err(e) => return Err(ex3(e)),
        }
    }
    let mut report = Map::new();
    report.insert("institution".into(), json!(institution));
    report.insert("db".into(), json!(db_s));
    report.insert("dryRun".into(), json!(dry_run));
    report.insert("startedAt".into(), json!(js::now_iso()));
    report.insert("steps".into(), json!({}));
    let mut scratch: Option<tempfile::TempDir> = None;
    let mut work_file = db_file.clone();
    if dry_run {
        let d = tempfile::Builder::new().prefix("tc-migrate-dry-").tempdir().map_err(|e| ex3(e.into()))?;
        work_file = d.path().join("dry.sqlite");
        match std::fs::copy(&db_file, &work_file) {
            Ok(_) => {
                report.insert("dryRunBase".into(), json!("existing"));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                report.insert("dryRunBase".into(), json!("empty"));
            }
            Err(e) => return Err(ex3(e.into())),
        }
        scratch = Some(d);
    }
    let v1_path = if w_v1.is_empty() { None } else { Some(resolve_path(Path::new(&w_v1))) };
    let v1_hash = match &v1_path {
        Some(p) => Some(file_hash(p).map_err(ex3)?),
        None => None,
    };
    let mut store: PcStore = match open_store(&work_file.display().to_string(), &institution, false) {
        Ok(s) => s,
        Err(e) => return Err(die(format!("{} ({})", e.message, e.code))),
    };
    let mut steps = Map::new();
    let res: Result<(), PcError> = async {
        if let Some(p) = &v1_path {
            let r = import_v1(&mut store, p, &log)?;
            steps.insert("v1".into(), json!({ "counts": r["counts"], "replayed": r["replayed"] }));
        }
        if w_server {
            let server = or(or(a.arg("server"), sval(config.get("server"))), nested(&legacy, "기관", "서버"));
            let sync_key = or(or(or(std::env::var("TC_SYNC_KEY").unwrap_or_default(), sval(config.get("syncKey"))), nested(&legacy, "기관", "동기화키")), a.arg("sync-key"));
            let approval = or(a.arg("approval-code"), std::env::var("TC_APPROVAL_CODE").unwrap_or_default());
            if !a.arg("sync-key").is_empty() {
                log("[이행] 경고: 동기화 키를 명령줄로 넘기면 프로세스 목록에 남습니다. 환경변수 TC_SYNC_KEY 를 권장합니다.");
            }
            let mut pc_install_id = sval(config.get("pcInstallId"));
            if pc_install_id.is_empty() {
                pc_install_id = derive_pc_install_id(&institution, &db_s);
                if !dry_run {
                    if let Some(cf) = &config_file {
                        config["pcInstallId"] = json!(pc_install_id);
                        save_json(cf, &config)?;
                    }
                }
            }
            let bd_arg = a.arg("backup-dir");
            let backup_directory = if !bd_arg.is_empty() {
                resolve_path(Path::new(&bd_arg)).display().to_string()
            } else if !sval(config.get("backupDirectory")).is_empty() {
                resolve_path(Path::new(&sval(config.get("backupDirectory")))).display().to_string()
            } else {
                String::new()
            };
            let mut backup = None;
            if !dry_run {
                if backup_directory.is_empty() {
                    return Err(PcError::new("__die", "--backup-dir <백업 폴더> 가 필요합니다(부트스트랩은 백업 뒤에만 done 을 보냅니다)."));
                }
                let Some(cf) = &config_file else { return Err(PcError::new("__die", "--config <설정 파일> 이 필요합니다(백업 키·설치 ID 보관).")) };
                let key = load_or_create_backup_key(cf)?;
                backup = Some(BackupTarget { backup_directory: backup_directory.clone(), backup_key: key });
                store.set_meta("pc_install_id", Some(&pc_install_id))?;
                store.set_meta("backup_folder", Some(&backup_directory))?;
            }
            let client = BootstrapClient::new(&server, &sync_key, &pc_install_id, &approval)?;
            let mut o = BootstrapOpts::new(&log);
            o.backup = backup;
            o.dry_run = dry_run;
            o.resume_done = a.flag("resume-done");
            o.allow_existing = v1_path.is_some();
            let r = run_bootstrap(&mut store, &client, &o).await?;
            steps.insert("server".into(), r);
        }
        if !w_csv.is_empty() {
            let folder = resolve_path(Path::new(&w_csv));
            let r = import_legacy_csv(&mut store, &folder, &log)?;
            let rv = &r["review"];
            let n = |k: &str| rv[k].as_array().map(|x| x.len()).unwrap_or(0);
            let mut step = json!({ "counts": r["counts"], "replayed": r["replayed"], "writes": r["writes"], "review": { "attendance": n("attendance"), "members": n("members"), "interventions": n("interventions") } });
            let out_arg = a.arg("out");
            let out = if !out_arg.is_empty() {
                Some(resolve_path(Path::new(&out_arg)))
            } else if dry_run {
                None
            } else {
                Some(db_file.parent().map(|p| p.join("이관검토")).unwrap_or_else(|| PathBuf::from("이관검토")))
            };
            step["reviewFiles"] = match out {
                Some(o) => write_review_files(&o, rv, &json!({ "institution": institution, "folder": folder.display().to_string(), "dryRun": dry_run, "counts": r["counts"] }))?,
                None => json!("(드라이런 — --out 을 주면 검토 목록 파일을 씁니다)"),
            };
            steps.insert("csv".into(), step);
        }
        if !w_review.is_empty() {
            let r = apply_review(&mut store, &resolve_path(Path::new(&w_review)), &log)?;
            steps.insert("review".into(), r);
        }
        if w_mark {
            if store.get_meta("bootstrap_at")?.is_some() {
                steps.insert("mark".into(), json!({ "already": true }));
            } else if store.get_meta("migration_cancelled")?.filter(|s| !s.is_empty()).is_some() {
                return Err(PcError::new("mark_refused", "이 원본 DB 는 관리 화면에서 취소된 전환에서 만든 것이라 이행 완료로 표시할 수 없습니다. 새 원본 DB 파일로 다시 이행하십시오."));
            } else if store.get_meta("bootstrap_done_pending")?.filter(|s| !s.is_empty()).is_none() {
                return Err(PcError::new("mark_refused", "이 원본 DB 는 done 을 보낸 기록(미확정 표식)이 없어 이행 완료로 표시할 수 없습니다. --mark-bootstrapped 는 done 응답을 잃은 경우에만 씁니다 — 이행 명령을 다시 실행하십시오."));
            } else {
                store.transaction(|s| {
                    s.set_meta("bootstrap_at", Some(&js::now_iso()))?;
                    s.set_meta("bootstrap_done_pending", None)?;
                    s.audit(Some("operator"), "bootstrap.mark", None, &json!({ "reason": "done 응답 유실 후 웹 관리 화면에서 pc 모드 확인" }))
                })?;
                steps.insert("mark".into(), json!({ "marked": true }));
            }
        }
        Ok(())
    }
    .await;
    report.insert("steps".into(), Value::Object(steps));
    let mut error: Option<Value> = None;
    let mut die_after: Option<String> = None;
    match res {
        Ok(()) => {
            let integ = store.integrity().unwrap_or(Value::Null);
            report.insert("integrity".into(), integ.clone());
            report.insert("counts".into(), store.counts().unwrap_or(Value::Null));
            if integ["integrity"].as_str() != Some("ok") || integ["foreignKeys"].as_i64().unwrap_or(0) != 0 {
                error = Some(json!({ "code": "error", "message": "이관 후 DB 무결성 검증 실패" }));
            }
        }
        Err(e) if e.code == "__die" => die_after = Some(e.message),
        Err(e) => {
            let mut m = Map::new();
            m.insert("code".into(), json!(if e.code.is_empty() { "error".to_string() } else { e.code.clone() }));
            m.insert("message".into(), json!(e.message));
            if e.code == "mismatch" {
                if let Some(mm) = e.detail.get("mismatches") {
                    m.insert("mismatches".into(), mm.clone());
                }
            }
            error = Some(Value::Object(m));
        }
    }
    store.close();
    if let Some(l) = lock.take() {
        l.release();
    }
    drop(scratch);
    if let Some(m) = die_after {
        return Err(Die(m, 2));
    }
    if let Some(e) = error {
        report.insert("error".into(), e);
    }
    if let (Some(p), Some(h)) = (&v1_path, &v1_hash) {
        if file_hash(p).ok().as_ref() != Some(h) && !report.contains_key("error") {
            report.insert("error".into(), json!({ "code": "source_changed", "message": "v1 DB 파일이 실행 중 바뀌었습니다." }));
        }
    }
    if !report.contains_key("error") && !dry_run && !a.arg("db").is_empty() {
        if let Some(cf) = &config_file {
            let r: Result<(), std::io::Error> = (|| {
                let mut fresh = read_json_file(cf)?.unwrap_or(json!({}));
                let cur = sval(fresh.get("db"));
                if cur.is_empty() || resolve_path(Path::new(&cur)) != db_file {
                    let steps = report.get_mut("steps").unwrap();
                    steps["config"] = json!({ "db": { "from": if cur.is_empty() { Value::Null } else { json!(cur) }, "to": db_s } });
                    fresh["db"] = json!(db_s);
                    save_json(cf, &fresh).map_err(|e| std::io::Error::other(e.message))?;
                    log("[이행] 설정 파일의 원본 DB 경로를 새 파일로 바꿨습니다.");
                }
                Ok(())
            })();
            if let Err(e) = r {
                report.insert("error".into(), json!({ "code": "config_write", "message": format!("이행은 끝났지만 설정 파일의 db 를 바꾸지 못했습니다({}). 설정 파일 \"db\" 를 {} 로 직접 고치십시오.", read_err(&e), db_s) }));
            }
        }
    }
    report.insert("finishedAt".into(), json!(js::now_iso()));
    let msg = match report.get("error") {
        Some(e) => format!("실패: {}", sval(e.get("message"))),
        None if dry_run => "드라이런: 원본 DB·원본 파일을 바꾸지 않았습니다. 실제 적용은 --commit.".into(),
        None => "이관·무결성 검증 완료".into(),
    };
    report.insert("message".into(), json!(msg));
    let failed = report.contains_key("error");
    println!("{}", js::stringify_pretty(&Value::Object(report)));
    Ok(if failed { 1 } else { 0 })
}
