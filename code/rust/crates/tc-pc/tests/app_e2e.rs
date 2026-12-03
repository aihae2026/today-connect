//! 종단 시험 — agent/test/pc-e2e.test.mjs 의 Rust 판.
//! **실제 Worker app**(backend-base/worker · D1 스텁)을 node 로 띄우고(tests/support/worker-host.mjs) Rust PC 앱(이행 CLI + start_pc_app)을 붙인다.
//! node 나 worker 의존성(hono)이 없으면 건너뛴다. 이름은 전부 가짜.
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tc_pc::app::index::{start_pc_app, App, StartOptions};
use tc_pc::excel::xlsx;
use tc_pc::js;
use tc_pc::sync::SyncOptions;

struct Worker {
    child: Child,
    base: String,
    key: String,
    http: reqwest::Client,
}
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}
impl Worker {
    fn start() -> Option<Worker> {
        let host = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/support/worker-host.mjs");
        let mut child = Command::new("node").arg(&host).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
        let mut line = String::new();
        BufReader::new(child.stdout.take()?).read_line(&mut line).ok()?;
        let v: Value = serde_json::from_str(line.trim()).ok()?;
        Some(Worker { child, base: format!("http://127.0.0.1:{}", v["port"]), key: v["key"].as_str()?.to_string(), http: reqwest::Client::new() })
    }
    async fn ctl(&self, name: &str, body: Value) -> Value {
        self.http.post(format!("{}/__ctl/{}", self.base, name)).json(&body).send().await.unwrap().json().await.unwrap()
    }
    async fn call(&self, method: &str, path: &str, body: Value) -> Value {
        self.ctl("call", json!({ "method": method, "path": path, "auth": "adm:sample", "body": body })).await
    }
    async fn srv_att(&self, c: &str, m: &str, d: &str) -> Value {
        let r = self
            .ctl("sql", json!({ "sql": "SELECT a.status, a.round_no, a.recorded_by FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id WHERE e.class_id=? AND e.member_no=? AND a.session_date=?", "params": [c, m, d] }))
            .await;
        r.as_array().and_then(|a| a.first().cloned()).unwrap_or(Value::Null)
    }
    async fn has_class(&self, id: &str) -> bool {
        !self.ctl("sql", json!({ "sql": "SELECT 1 x FROM classes WHERE id=?", "params": [id] })).await.as_array().unwrap().is_empty()
    }
}

fn kst(off: i64) -> String {
    js::kst_day(chrono::Utc::now() + chrono::Duration::days(off))
}
fn round(d: &str) -> i64 {
    tc_pc::rounds::round_no_of_date(d, "weekly")
}
async fn until<F, Fut>(timeout_ms: u64, mut f: F) -> bool
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let end = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if f().await {
            return true;
        }
        if Instant::now() > end {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}
fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}
fn quiet() -> tc_pc::app::index::LogFn {
    Arc::new(|_: &str, _: &str| {})
}
fn sync_opts() -> SyncOptions {
    SyncOptions { long_poll_seconds: 2, min_poll_gap_ms: 100, min_backoff_ms: 200, max_backoff_ms: 1000, auto_retention_check: false, operating_hours: (0, 24), night_sleep_ms: 1000 }
}

struct Pc {
    conf: Value,
    cfg_file: PathBuf,
}
fn setup_pc(w: &Worker, root: &Path) -> Pc {
    let conf = json!({ "mode": "pc", "institution": "sample", "institutionName": "가상기관", "db": root.join("원본").join("sample.sqlite"), "server": w.base, "syncKey": w.key,
        "backupDirectory": root.join("백업"), "excelDirectory": root.join("엑셀"), "webOrigin": "https://web.example/sample", "port": free_port() });
    let cfg_file = root.join("pc-settings.json");
    std::fs::write(&cfg_file, js::stringify_pretty(&conf)).unwrap();
    Pc { conf, cfg_file }
}
async fn start_app(cfg: &Path) -> Arc<App> {
    let mut o = StartOptions::new(cfg.to_path_buf());
    o.sync_options = sync_opts();
    o.log = quiet();
    o.schedule_initial_ms = 3_600_000_000;
    let app = start_pc_app(o).await.expect("앱 기동");
    remember_key(&app);
    app
}
/// 화면 세션(session.rs): 포트별 열쇠 — 같은 계정의 스크립트처럼 X-TC-Local-Key 를 붙인다(기동마다 바뀌므로 기동 때 적는다).
static KEYS: std::sync::Mutex<Vec<(u16, String)>> = std::sync::Mutex::new(Vec::new());
fn remember_key(app: &App) {
    let mut k = KEYS.lock().unwrap();
    let port = app.port() as u16;
    k.retain(|(p, _)| *p != port);
    k.push((port, app.auth.key().to_string()));
}
fn key_of(port: u16) -> String {
    KEYS.lock().unwrap().iter().find(|(p, _)| *p == port).map(|(_, k)| k.clone()).unwrap_or_default()
}

fn cli_args(cfg: &Path, code: &str, commit: bool) -> Vec<String> {
    let mut a: Vec<String> = ["--config", &cfg.display().to_string(), "--from-server", "--approval-code", code].iter().map(|s| s.to_string()).collect();
    if commit {
        a.push("--commit".into());
    }
    a
}

async fn pc_att(app: &App, c: &str, m: &str, d: &str) -> Value {
    let st = app.core.as_ref().unwrap().store.lock().await;
    st.get_attendance(c, m, d).unwrap().map(Value::Object).unwrap_or(Value::Null)
}
async fn status(app: &App) -> Value {
    let core = app.core.as_ref().unwrap();
    let st = core.store.lock().await;
    core.sync.status(&st)
}
async fn conflicts(app: &App) -> Vec<Value> {
    let st = app.core.as_ref().unwrap().store.lock().await;
    st.list_conflicts(50, None).unwrap().into_iter().map(Value::Object).collect()
}
async fn hash_same(w: &Worker, app: &App, cid: &str) -> (bool, Value, Value) {
    let srv = w.ctl("snapshot", json!({ "classId": cid })).await;
    let st = app.core.as_ref().unwrap().store.lock().await;
    let pc = tc_pc::sync::apply::handover_digest(&st, cid).unwrap();
    (srv["hash"] == pc["hash"], srv["counts"].clone(), pc["counts"].clone())
}
async fn pushed(app: &App) -> bool {
    until(8000, || async { status(app).await["outboxPending"] == json!(0) }).await
}
async fn local(port: u16, p: &str, body: Option<Value>) -> (u16, Value) {
    let c = reqwest::Client::new();
    let url = format!("http://127.0.0.1:{}{}", port, p);
    let r = match body {
        None => c.get(url).header("x-tc-local-key", key_of(port)).send().await.unwrap(),
        Some(b) => c.post(url).header("x-tc-local-key", key_of(port)).header("origin", format!("http://127.0.0.1:{}", port)).json(&b).send().await.unwrap(),
    };
    let s = r.status().as_u16();
    (s, r.json().await.unwrap_or(Value::Null))
}

fn xlsx_path(pc: &Pc) -> PathBuf {
    PathBuf::from(pc.conf["excelDirectory"].as_str().unwrap()).join("현재출석.xlsx")
}
fn edit_workbook(pc: &Pc, edit: impl FnOnce(&mut Vec<Value>, &mut Vec<Value>, &mut Vec<Value>)) {
    let sheets = xlsx::xlsx_parse(&std::fs::read(xlsx_path(pc)).unwrap()).unwrap();
    let mut cls = xlsx::sheet_get(&sheets, xlsx::SH_CLS).unwrap().clone();
    let mut mem = xlsx::sheet_get(&sheets, xlsx::SH_MEM).unwrap().clone();
    let mut att = xlsx::sheet_get(&sheets, xlsx::SH_ATT).unwrap().clone();
    edit(&mut cls, &mut mem, &mut att);
    let mut out: xlsx::Sheets = vec![(xlsx::SH_CLS.into(), cls), (xlsx::SH_MEM.into(), mem), (xlsx::SH_ATT.into(), att)];
    for (n, r) in &sheets {
        if n.starts_with(xlsx::BACKUP_PREFIX) {
            out.push((n.clone(), r.clone()));
        }
    }
    std::fs::write(xlsx_path(pc), xlsx::xlsx_blob(&out, chrono::Utc::now())).unwrap();
}
fn s(v: &Value) -> String {
    js::to_js_string(v)
}
fn att_row<'a>(att: &'a mut [Value], c: &str, m: &str, d: &str) -> &'a mut Value {
    att.iter_mut().find(|x| s(&x[0]).starts_with(d) && s(&x[2]) == c && s(&x[4]) == m).expect("출결 행")
}
async fn excel(app: &App, pc: &Pc, port: u16, edit: impl FnOnce(&mut Vec<Value>, &mut Vec<Value>, &mut Vec<Value>)) {
    local(port, "/api/folder-sync", Some(json!({ "scope": "term" }))).await;
    edit_workbook(pc, edit);
    let p = local(port, "/api/folder-sync", Some(json!({ "scope": "term" }))).await;
    let plan_id = app.core.as_ref().unwrap().pending.lock().unwrap().plan.as_ref().map(|p| p["planId"].clone());
    let plan_id = plan_id.unwrap_or_else(|| panic!("계획: {}", p.1));
    let r = local(port, "/api/folder-sync/apply", Some(json!({ "planId": plan_id }))).await;
    assert_eq!(r.0, 200, "{}", r.1);
}
async fn tx_set(app: &App, c: &str, m: &str, d: &str, status: &str, prev: &str, op: &str) {
    let mut st = app.core.as_ref().unwrap().store.lock().await;
    let key = format!("{}|{}|{}", c, m, d);
    st.transaction(|st| {
        st.set_attendance(&json!({ "classId": c, "memberNo": m, "sessionDate": d, "roundNo": round(d), "status": status, "recordedBy": "pc" }), tc_pc::store::W::src("pc"))?;
        st.enqueue_outbox(op, "attendance.set", &key, &json!({ "roundNo": round(d), "status": status, "prevStatus": prev }), &Value::Null, None)?;
        Ok(())
    })
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e2e_migrate_web_pc_excel_c1_handover() {
    let Some(w) = Worker::start() else {
        eprintln!("node/worker 없음 — 건너뜀");
        return;
    };
    let (today, past, past2) = (kst(0), kst(-7), kst(-14));
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    w.ctl("seed", json!({ "slug": "sample", "data": {
        "classes": [{ "id": "c1", "name": "가상요가A", "day": "수", "time": "10:00" }, { "id": "c2", "name": "가상노래B", "day": "수", "time": "14:00" }, { "id": "c3", "name": "가상종료C", "day": "수", "time": "16:00" }],
        "members": [{ "no": "M001", "name": "가나다" }, { "no": "M002", "name": "라마바" }, { "no": "M003", "name": "사아자" }, { "no": "M004", "name": "차카타" }],
        "enrollments": [{ "classId": "c1", "no": "M001" }, { "classId": "c1", "no": "M002" }, { "classId": "c2", "no": "M003" }, { "classId": "c3", "no": "M004" }] } }))
        .await;
    assert_eq!(w.call("PUT", "/api/terms", json!({ "terms": [{ "id": "t1", "name": "2026 가을", "start": "2026-09-01", "end": "2026-12-31", "breaks": [] }] })).await["status"], 200);
    for (cid, d, rows) in [
        ("c1", &past2, json!([{ "memberNo": "M001", "status": "출석" }, { "memberNo": "M002", "status": "출석" }])),
        ("c1", &past, json!([{ "memberNo": "M001", "status": "출석" }, { "memberNo": "M002", "status": "결석" }])),
        ("c2", &past, json!([{ "memberNo": "M003", "status": "출석" }])),
        ("c2", &past2, json!([{ "memberNo": "M003", "status": "출석" }])),
        ("c3", &past, json!([{ "memberNo": "M004", "status": "출석" }])),
    ] {
        let r = w.call("PUT", "/api/attendance", json!({ "classId": cid, "roundNo": round(d), "sessionDate": d, "rows": rows })).await;
        assert_eq!(r["status"], 200, "{}", r);
    }
    assert_eq!(w.call("POST", "/api/interventions", json!({ "classId": "c1", "memberNo": "M002", "sessionDate": past, "action": "유선연락" })).await["json"]["ok"], true);
    let pc = setup_pc(&w, &root);
    let port = pc.conf["port"].as_u64().unwrap() as u16;
    let db = PathBuf::from(pc.conf["db"].as_str().unwrap());

    // ── 1. 이행 ──
    let code = w.ctl("approval", json!({})).await["approvalCode"].as_str().unwrap().to_string();
    assert_eq!(tc_pc::migration::run_cli(cli_args(&pc.cfg_file, &code, false)).await, 0, "드라이런");
    assert!(!db.exists(), "드라이런은 원본을 만들지 않는다");
    assert_eq!(tc_pc::migration::run_cli(cli_args(&pc.cfg_file, &code, true)).await, 0, "커밋");
    assert_eq!(w.ctl("mode", json!({ "slug": "sample" })).await["data_mode"], "pc");
    assert_eq!(w.ctl("count", json!({ "slug": "sample", "table": "absence_interventions" })).await, 0);
    let app = start_app(&pc.cfg_file).await;
    assert_eq!(app.mode(), "ready");
    assert!(until(5000, || async { js::truthy(&status(&app).await["lastPollAt"]) }).await);

    // ── 2. 웹 → PC ──
    w.call("PUT", "/api/attendance", json!({ "classId": "c1", "roundNo": round(&today), "sessionDate": today, "rows": [{ "memberNo": "M001", "status": "출석" }, { "memberNo": "M002", "status": "결석" }] })).await;
    w.call("PUT", "/api/classes", json!({ "classes": [{ "id": "c1", "name": "가상요가A", "day": "수", "time": "10:30", "place": "2층", "cap": 15 }] })).await;
    assert!(
        until(10000, || async {
            let a = pc_att(&app, "c1", "M002", &today).await;
            let c = app.core.as_ref().unwrap().store.lock().await.get_class("c1").unwrap().unwrap();
            a["status"] == "결석" && c["time"] == "10:30"
        })
        .await,
        "웹 저장이 PC 에"
    );
    assert!(
        until(10000, || async {
            let s = w.ctl("state", json!({ "slug": "sample" })).await;
            s["last_ack_seq"].as_i64() >= s["head_seq"].as_i64()
        })
        .await,
        "ack"
    );
    for cid in ["c1", "c2", "c3"] {
        assert!(hash_same(&w, &app, cid).await.0, "해시 {}", cid);
    }

    // ── 3. 엑셀 출결·이름 → 서버 ──
    excel(&app, &pc, port, |_c, mem, att| {
        att_row(att, "c1", "M001", &past)[6] = json!("공결");
        let m = mem.iter_mut().find(|x| s(&x[0]) == "M003").unwrap();
        m[1] = json!("사아자수정");
    })
    .await;
    assert!(pushed(&app).await);
    assert_eq!(w.srv_att("c1", "M001", &past).await, json!({ "status": "공결", "round_no": round(&past), "recorded_by": "pc:excel" }), "★ 서버 반영(BAD_ROUND 아님)");
    assert_eq!(conflicts(&app).await.len(), 0, "거절·거짓 C1 통지 없음");
    app.core.as_ref().unwrap().sync_now().await.unwrap();
    for cid in ["c1", "c2"] {
        let h = hash_same(&w, &app, cid).await;
        assert!(h.0, "PC 변경 뒤 해시 {} {:?}", cid, h);
    }

    // ── 3b. 엑셀 새 참여자·새 수업 ──
    excel(&app, &pc, port, |cls, mem, _att| {
        mem.push(json!(["", "하가나", "c1", "가상요가A"]));
        cls.push(json!(["", "가상미술D", "목", "09:00-10:00", "1층", "", "", 8]));
    })
    .await;
    assert!(pushed(&app).await);
    assert_eq!(conflicts(&app).await.iter().filter(|c| c["field"] == "push.rejected").count(), 0, "거절 없음");
    let nm = w.ctl("sql", json!({ "sql": "SELECT member_no FROM enrollments WHERE class_id='c1' AND member_no NOT IN ('M001','M002')" })).await;
    let nm = nm.as_array().unwrap();
    assert_eq!(nm.len(), 1, "서버 c1 명단에 새 참여자");
    let new_no = nm[0]["member_no"].as_str().unwrap().to_string();
    assert!(!new_no.starts_with("tmp-"));
    let pc_new: Vec<String> = app.core.as_ref().unwrap().store.lock().await.all("SELECT member_no FROM members WHERE name='하가나'", []).unwrap().iter().map(|r| s(&r["member_no"])).collect();
    assert_eq!(pc_new, vec![new_no], "★ PC 임시 번호 → 서버 번호");
    assert!(!w.ctl("sql", json!({ "sql": "SELECT 1 x FROM classes WHERE name='가상미술D'" })).await.as_array().unwrap().is_empty(), "새 수업 서버 반영");
    app.core.as_ref().unwrap().sync_now().await.unwrap();
    assert!(hash_same(&w, &app, "c1").await.0, "새 참여자 뒤 c1 해시");

    // ── 4. C1: push 가 막힌 동안 웹이 같은 칸 ──
    w.ctl("hook", json!({ "before": "block-push" })).await;
    excel(&app, &pc, port, |_c, _m, att| {
        att_row(att, "c1", "M002", &past)[6] = json!("출석");
    })
    .await;
    w.call("PUT", "/api/attendance", json!({ "classId": "c1", "roundNo": round(&past), "sessionDate": past, "rows": [{ "memberNo": "M002", "status": "공결" }] })).await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    w.ctl("hook", json!({})).await;
    assert!(pushed(&app).await);
    app.core.as_ref().unwrap().sync_now().await.unwrap();
    assert_eq!(pc_att(&app, "c1", "M002", &past).await["status"], "출석");
    assert_eq!(w.srv_att("c1", "M002", &past).await["status"], "출석", "C1: PC 값이 이기고 서버도 같은 값");
    let cf4: Vec<Value> = conflicts(&app).await.into_iter().filter(|c| c["key"] == format!("c1|M002|{}", past) && c["field"] == "status").collect();
    assert_eq!(cf4.len(), 1, "충돌 한 건(중복 없음)");
    assert_eq!(cf4[0]["web_value"], "공결");

    // ── 4b. 루프가 멈춘 사이 웹 저장 → PC 수정 → 재개 ──
    let core = app.core.as_ref().unwrap().clone();
    core.sync.stop().await;
    w.call("PUT", "/api/attendance", json!({ "classId": "c1", "roundNo": round(&past2), "sessionDate": past2, "rows": [{ "memberNo": "M002", "status": "공결" }] })).await;
    tx_set(&app, "c1", "M002", &past2, "결석", "출석", "e2e-4b").await;
    core.sync.start();
    assert!(pushed(&app).await);
    tokio::time::sleep(Duration::from_millis(300)).await;
    core.sync_now().await.unwrap();
    assert_eq!(pc_att(&app, "c1", "M002", &past2).await["status"], "결석", "★ 4b: PC 원본이 자기 수정을 잃지 않는다");
    assert_eq!(w.srv_att("c1", "M002", &past2).await["status"], "결석");

    // ── 4d. 서버 장애 중 PC·웹이 같은 칸 → 복구 ──
    w.ctl("hook", json!({ "down": true })).await;
    tokio::time::sleep(Duration::from_millis(2500)).await;
    tx_set(&app, "c2", "M003", &past, "공결", "출석", "e2e-4d").await;
    w.ctl("hook", json!({})).await;
    w.call("PUT", "/api/attendance", json!({ "classId": "c2", "roundNo": round(&past), "sessionDate": past, "rows": [{ "memberNo": "M003", "status": "결석" }] })).await;
    assert!(pushed(&app).await);
    tokio::time::sleep(Duration::from_millis(300)).await;
    core.sync_now().await.unwrap();
    assert_eq!(pc_att(&app, "c2", "M003", &past).await["status"], "공결", "★ 4d: PC 값 유지");
    assert_eq!(w.srv_att("c2", "M003", &past).await["status"], "공결", "서버도 같은 값");
    assert!(conflicts(&app).await.iter().any(|c| c["key"] == format!("c2|M003|{}", past) && c["web_value"] == "결석"), "덮인 웹 값이 충돌 기록에");
    for cid in ["c1", "c2"] {
        let h = hash_same(&w, &app, cid).await;
        assert!(h.0, "충돌 뒤 해시 {} {:?}", cid, h);
    }

    // ── 5. 수업 삭제 → 이관 → 서버 삭제, PC 보존 ──
    assert_eq!(w.call("PUT", "/api/classes", json!({ "deletes": ["c3"] })).await["status"], 200);
    assert!(until(10000, || async { !w.has_class("c3").await }).await, "서버 c3 삭제(이관 ack)");
    assert!(
        until(10000, || async { core.store.lock().await.get_handover("c3").unwrap().map(|h| h["status"] == "acked").unwrap_or(false) }).await,
        "이관 ack 기록"
    );
    assert_eq!(core.store.lock().await.get_class("c3").unwrap().unwrap()["status"], "ended");
    assert_eq!(pc_att(&app, "c3", "M004", &past).await["status"], "출석");

    // ── 5b. 서버가 거절한 PC 수정이 있는 수업을 웹이 삭제 → 이관이 멈춤 ──
    w.ctl("hook", json!({ "before": "reject-c2-push" })).await;
    excel(&app, &pc, port, |_c, _m, att| {
        att_row(att, "c2", "M003", &past2)[6] = json!("결석");
    })
    .await;
    assert!(pushed(&app).await);
    w.ctl("hook", json!({})).await;
    assert_eq!(status(&app).await["pushRejectedOpen"], 1, "거절이 화면 상태에 보인다");
    assert_eq!(local(port, "/api/state", None).await.1["동기화"]["거절"], 1);
    assert_eq!(pc_att(&app, "c2", "M003", &past2).await["dirty"], 1);
    assert_eq!(w.srv_att("c2", "M003", &past2).await["status"], "출석");
    assert_eq!(w.call("PUT", "/api/classes", json!({ "deletes": ["c2"] })).await["status"], 200);
    assert!(
        until(10000, || async { core.store.lock().await.get_handover("c2").unwrap().map(|h| h["status"] == "mismatch").unwrap_or(false) }).await,
        "이관 mismatch"
    );
    assert_eq!(status(&app).await["handovers"]["c2"]["reason"], "pc-unsynced");
    assert_eq!(pc_att(&app, "c2", "M003", &past2).await["status"], "결석", "★ 5b: PC 원본의 수정 유지");
    assert!(w.has_class("c2").await, "★ ack 하지 않아 서버도 지우지 않는다");
    let st = local(port, "/api/state", None).await.1;
    let card = st["이관"].as_array().unwrap().iter().find(|h| h["classId"] == "c2").unwrap().clone();
    let got: Vec<Value> = card["미확정"].as_array().unwrap().iter().map(|u| json!([u["키"], u["PC값"], u["서버값"]])).collect();
    assert_eq!(got, vec![json!([format!("c2|M003|{}", past2), "결석", "출석"])]);
    let fix = local(port, "/api/handover/unsynced", Some(json!({ "classId": "c2", "key": format!("c2|M003|{}", past2), "선택": "pc" }))).await;
    assert_eq!(fix.0, 200, "{}", fix.1);
    assert_eq!(fix.1["남은칸"], 0);
    assert!(
        until(10000, || async { core.store.lock().await.get_handover("c2").unwrap().map(|h| h["status"] == "acked").unwrap_or(false) }).await,
        "★ 다시 올린 뒤 이관 완료"
    );
    assert!(!w.has_class("c2").await, "서버 c2 삭제");
    assert_eq!(pc_att(&app, "c2", "M003", &past2).await["status"], "결석");
    assert_eq!(status(&app).await["pushRejectedOpen"], 0, "관련 거절 충돌도 닫힘");

    // 정상 종료: 잠금 파일이 사라지고 백업이 남는다.
    app.stop().await;
    assert!(!PathBuf::from(format!("{}.lock", db.display())).exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e2e_done_race_intervention_arrives() {
    let Some(w) = Worker::start() else {
        eprintln!("node/worker 없음 — 건너뜀");
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    w.ctl("seed", json!({ "slug": "sample", "data": { "classes": [{ "id": "c1", "name": "가상요가A", "day": "수" }], "members": [{ "no": "M001", "name": "가나다" }], "enrollments": [{ "classId": "c1", "no": "M001" }] } })).await;
    let pc = setup_pc(&w, &root);
    let code = w.ctl("approval", json!({})).await["approvalCode"].as_str().unwrap().to_string();
    w.ctl("armRace", json!({ "body": { "classId": "c1", "memberNo": "M001", "sessionDate": kst(0), "action": "대면" } })).await;
    let rc = tc_pc::migration::run_cli(cli_args(&pc.cfg_file, &code, true)).await;
    let fired = w.ctl("disarmRace", json!({})).await;
    assert_eq!(rc, 0);
    assert_eq!(fired["fired"]["json"]["ok"], true, "끼어든 개입 저장은 성공 응답");
    assert_eq!(w.ctl("count", json!({ "slug": "sample", "table": "absence_interventions" })).await, 0);
    let app = start_app(&pc.cfg_file).await;
    let ok = until(8000, || async {
        let st = app.core.as_ref().unwrap().store.lock().await;
        st.count("SELECT COUNT(*) n FROM interventions WHERE member_no=? AND action=?", &[&"M001", &"대면"]).unwrap() == 1
    })
    .await;
    assert!(ok, "★ 그 개입이 PC 원본에 도착");
    app.stop().await;
}
