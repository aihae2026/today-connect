//! agent/test/pc-ui.test.mjs 의 Rust 판(핵심): 화면 API·로컬 가드·충돌·삭제 대기·학기 정리 확정 조건·폴더 동기화(FILE_LOCKED)·브릿지 가드·준비 전·단일 인스턴스.
#[path = "support/sync_fake.rs"]
mod sync_fake;

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tc_pc::app::index::{start_pc_app, App, StartOptions};
use tc_pc::excel::xlsx;
use tc_pc::store::{open_store, W};
use tc_pc::sync::SyncOptions;

const SYNC_KEY: &str = "tcsync_test_key_ui";
const ORIGIN: &str = "https://web.example.test";

struct Fx {
    _tmp: tempfile::TempDir,
    db: PathBuf,
    file: PathBuf,
    excel: PathBuf,
    port: u16,
}
fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}
fn fixture(server: &str, create_db: bool, bootstrapped: bool) -> Fx {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let db = root.join("원본").join("inst-a.sqlite");
    let port = free_port();
    let conf = json!({ "mode": "pc", "institution": "inst-a", "institutionName": "시험기관", "db": db, "server": server, "syncKey": SYNC_KEY,
        "backupDirectory": root.join("백업"), "excelDirectory": root.join("엑셀"), "webOrigin": format!("{}/inst-a", ORIGIN), "port": port });
    let file = root.join("config.json");
    std::fs::write(&file, tc_pc::js::stringify(&conf)).unwrap();
    if create_db {
        let mut st = open_store(&db.display().to_string(), "inst-a", false).unwrap();
        st.put_terms(&json!({ "terms": [{ "id": "t1", "name": "시험학기", "start": "2026-01-01", "end": "2099-12-31", "breaks": [] }], "classOverrides": {} })).unwrap();
        st.upsert_class(&json!({ "id": "k1", "name": "노래교실", "day": "월", "recurrence": "weekly", "time": "10:00", "place": "", "tch": "", "mgr": "", "cap": 10 }), W::src("bootstrap")).unwrap();
        st.upsert_member(&json!({ "memberNo": "000123", "name": "가나다" }), W::src("bootstrap")).unwrap();
        st.upsert_member(&json!({ "memberNo": "000124", "name": "라마바" }), W::src("bootstrap")).unwrap();
        for m in ["000123", "000124"] {
            st.upsert_enrollment(&json!({ "classId": "k1", "memberNo": m, "status": "active" }), W::src("bootstrap").effective("2026-01-01")).unwrap();
        }
        st.set_attendance(&json!({ "classId": "k1", "memberNo": "000123", "sessionDate": "2026-09-07", "status": "출석", "recordedBy": "b" }), W::src("bootstrap")).unwrap();
        st.set_attendance(&json!({ "classId": "k1", "memberNo": "000124", "sessionDate": "2026-09-07", "status": "결석", "recordedBy": "b" }), W::src("bootstrap")).unwrap();
        if bootstrapped {
            st.set_meta("bootstrap_at", Some("2026-10-01T00:00:00Z")).unwrap();
        }
    }
    Fx { excel: root.join("엑셀"), _tmp: tmp, db, file, port }
}
async fn start(f: &Fx) -> Arc<App> {
    let mut o = StartOptions::new(f.file.clone());
    o.sync_options = SyncOptions { long_poll_seconds: 1, min_poll_gap_ms: 5, min_backoff_ms: 20, max_backoff_ms: 50, auto_retention_check: false, operating_hours: (0, 24), night_sleep_ms: 1000 };
    o.log = Arc::new(|_: &str, _: &str| {});
    o.schedule_initial_ms = 3_600_000_000;
    let app = start_pc_app(o).await.expect("기동");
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

async fn api(port: u16, p: &str, body: Option<Value>, origin: Option<&str>) -> (u16, Value) {
    let c = reqwest::Client::new();
    let url = format!("http://127.0.0.1:{}{}", port, p);
    let mut rq = match &body {
        None => c.get(url),
        Some(b) => c.post(url).json(b),
    };
    rq = rq.header("x-tc-local-key", key_of(port));
    match origin {
        Some(o) => rq = rq.header("origin", o),
        None if body.is_some() => rq = rq.header("origin", format!("http://127.0.0.1:{}", port)),
        None => {}
    }
    let r = rq.send().await.unwrap();
    (r.status().as_u16(), r.json().await.unwrap_or(Value::Null))
}
async fn until<F: FnMut() -> Fut, Fut: std::future::Future<Output = bool>>(ms: u64, mut f: F) -> bool {
    let end = Instant::now() + Duration::from_millis(ms);
    while Instant::now() < end {
        if f().await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    false
}
async fn att(app: &App, m: &str) -> Value {
    Value::Object(app.core.as_ref().unwrap().store.lock().await.get_attendance("k1", m, "2026-09-07").unwrap().unwrap())
}
fn pushes_have(fake: &sync_fake::Fake, from: usize, pred: impl Fn(&Value) -> bool) -> bool {
    fake.s().pushes[from..].iter().any(|p| p["ops"].as_array().map(|ops| ops.iter().any(&pred)).unwrap_or(false))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ui_state_guard_conflict_pending_deletes() {
    let fake = sync_fake::start().await;
    let f = fixture(&fake.url, true, true);
    let app = start(&f).await;
    let (_, s) = api(f.port, "/api/state", None, None).await;
    assert_eq!(s["mode"], "pc");
    let code = s["연결코드"].as_str().unwrap();
    assert!(code.starts_with(&format!("{}.", f.port)) && code.len() == format!("{}.", f.port).len() + 43, "웹 pcConnect 형식");
    let raw = s.to_string();
    assert!(!raw.contains(SYNC_KEY), "동기화 키 미노출");
    let cfg: Value = serde_json::from_slice(&std::fs::read(&f.file).unwrap()).unwrap();
    assert!(!raw.contains(cfg["backupKey"].as_str().unwrap()), "백업 키 미노출");
    assert_eq!(api(f.port, "/api/state", None, Some("https://evil.example")).await.0, 403, "다른 출처 차단");
    assert_eq!(api(f.port, "/api/sync", Some(json!({})), Some("https://evil.example")).await.1["error"], "이 PC의 프로그램 화면에서 사용해 주세요.");

    fake.emit("conflict.notice", "k1|000123|2026-09-07", json!({ "field": "status", "pcValue": "출석", "webValue": "결석" }));
    fake.emit("attendance.clear", "k1|000123|2026-09-07", json!({}));
    fake.emit("attendance.clear", "k1|000124|2026-09-07", json!({}));
    let end = Instant::now() + Duration::from_millis(5000);
    let s = loop {
        let b = api(f.port, "/api/state", None, None).await.1;
        if b["삭제대기"].as_array().map(|a| a.len() == 2).unwrap_or(false) && b["충돌"].as_array().map(|a| !a.is_empty()).unwrap_or(false) {
            break b;
        }
        assert!(Instant::now() < end, "삭제 대기 2건: {}", b);
        tokio::time::sleep(Duration::from_millis(30)).await;
    };
    let c = s["충돌"][0].clone();
    assert_eq!(c["이름"], "가나다");
    assert_eq!(c["수업명"], "노래교실");
    assert_eq!(api(f.port, "/api/conflicts/resolve", Some(json!({ "id": c["id"], "선택": "x" })), None).await.0, 400);
    assert_eq!(api(f.port, "/api/conflicts/resolve", Some(json!({ "id": 99999, "선택": "web" })), None).await.0, 404);
    let before = fake.s().pushes.len();
    let rw = api(f.port, "/api/conflicts/resolve", Some(json!({ "id": c["id"], "선택": "web" })), None).await;
    assert_eq!(rw.0, 200, "{}", rw.1);
    assert_eq!(rw.1["적용"], "attendance");
    assert_eq!(rw.1["올림"], 1);
    assert_eq!(att(&app, "000123").await["status"], "결석", "[웹 값으로] = PC 원본에 웹 값");
    assert!(until(3000, || async { pushes_have(&fake, before, |o| o["kind"] == "attendance.set" && o["key"] == "k1|000123|2026-09-07" && o["payload"]["status"] == "결석") }).await, "웹 값 push");
    assert_eq!(api(f.port, "/api/conflicts/resolve", Some(json!({ "id": c["id"], "선택": "web" })), None).await.1["이미"], true);

    assert_eq!(s["삭제대기"][0]["이름"], "가나다");
    assert_eq!(api(f.port, "/api/pending-deletes/decide", Some(json!({ "키들": ["k1|000999|2026-09-07"], "결정": "delete" })), None).await.0, 409, "화면에 없던 키");
    assert_eq!(api(f.port, "/api/pending-deletes/decide", Some(json!({ "키들": ["k1|000123|2026-09-07"], "결정": "maybe" })), None).await.0, 400);
    let before = fake.s().pushes.len();
    assert_eq!(api(f.port, "/api/pending-deletes/decide", Some(json!({ "키들": ["k1|000123|2026-09-07"], "결정": "keep" })), None).await.0, 200);
    assert!(until(3000, || async { pushes_have(&fake, before, |o| o["kind"] == "pending.keep" && o["key"] == "k1|000123|2026-09-07") }).await, "되살림 push");
    assert!(att(&app, "000123").await["deleted_at"].is_null());
    assert_eq!(api(f.port, "/api/pending-deletes/decide", Some(json!({ "키들": ["k1|000124|2026-09-07"], "결정": "delete" })), None).await.0, 200);
    assert!(!att(&app, "000124").await["deleted_at"].is_null(), "삭제 = 묘비");
    assert_eq!(api(f.port, "/api/state", None, None).await.1["삭제대기"], json!([]));
    let later = api(f.port, "/api/pending-deletes/later", Some(json!({})), None).await;
    assert_eq!(later.0, 200);
    assert_eq!(api(f.port, "/api/state", None, None).await.1["삭제대기미룸"], later.1["미룬시각"]);
    app.stop().await;
    assert!(!PathBuf::from(format!("{}.lock", f.db.display())).exists(), "잠금 해제");
}

/// T4 보고 결함: 동기화 루프가 push·inbox HTTP 동안 원본 DB 잠금을 쥐면 /api/state 가 최대 20초 멈췄다.
/// JS 처럼 네트워크 대기와 무관하게 곧바로(커밋된 내용으로) 답해야 한다.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ui_state_does_not_wait_for_sync_lock() {
    let fake = sync_fake::start().await;
    let f = fixture(&fake.url, true, true);
    let app = start(&f).await;
    let core = app.core.as_ref().unwrap();
    {
        // 동기화 루프가 네트워크 대기 중 잠금을 쥔 상황을 흉내 낸다(쓰기도 하나 커밋해 둔다).
        let g = core.store.lock().await;
        g.upsert_member(&json!({ "memberNo": "000125", "name": "사아자" }), W::src("pc")).unwrap();
        let t0 = Instant::now();
        let r = tokio::time::timeout(Duration::from_secs(3), api(f.port, "/api/state", None, None)).await;
        let (code, body) = r.expect("잠금을 쥔 동안에도 /api/state 가 3초 안에 답한다");
        assert_eq!(code, 200, "{}", body);
        assert_eq!(body["준비"], true);
        assert!(t0.elapsed() < Duration::from_secs(3));
        drop(g);
    }
    app.stop().await;
    assert!(!PathBuf::from(format!("{}.lock", f.db.display())).exists(), "잠금 해제");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ui_retention_confirm_conditions() {
    let fake = sync_fake::start().await;
    let f = fixture(&fake.url, true, true);
    let app = start(&f).await;
    let s = api(f.port, "/api/state", None, None).await.1;
    assert_eq!(s["정리"]["백업필요"], true);
    assert_eq!(s["정리"]["가능"], false);
    assert_eq!(s["백업"]["오래됨"], true);
    assert_eq!(api(f.port, "/api/retention/confirm", Some(json!({})), None).await.0, 400);
    let r1 = api(f.port, "/api/retention/confirm", Some(json!({ "proposalId": "p1" })), None).await;
    assert_eq!(r1.0, 409);
    assert_eq!(r1.1["code"], "RETENTION_BLOCKED");
    assert!(r1.1["detail"].as_array().unwrap().iter().any(|x| x.as_str().unwrap().contains("백업")));
    assert_eq!(fake.count("/api/pc/retention/commit"), 0);
    assert_eq!(api(f.port, "/api/backup/now", Some(json!({})), None).await.0, 200);
    let chk = api(f.port, "/api/retention/check", Some(json!({})), None).await;
    assert_eq!(chk.0, 200, "{}", chk.1);
    assert_eq!(chk.1["정리"]["없음"], true);
    let s = api(f.port, "/api/state", None, None).await.1;
    assert_eq!(s["정리"]["백업필요"], false);
    assert_eq!(s["백업"]["오래됨"], false);
    let r2 = api(f.port, "/api/retention/confirm", Some(json!({ "proposalId": "p1" })), None).await;
    assert_eq!(r2.0, 409);
    assert_eq!(r2.1["code"], "RETENTION_STALE");
    assert_eq!(fake.count("/api/pc/retention/commit"), 0);
    app.stop().await;
}

fn edit_attendance(dir: &Path, date: &str, member: &str, status: &str) {
    let p = dir.join("현재출석.xlsx");
    let mut sheets = xlsx::xlsx_parse(&std::fs::read(&p).unwrap()).unwrap();
    for (name, rows) in sheets.iter_mut() {
        if name == xlsx::SH_ATT {
            let row = rows.iter_mut().find(|r| tc_pc::js::to_js_string(&r[0]).starts_with(date) && tc_pc::js::to_js_string(&r[4]) == member).unwrap();
            row[6] = json!(status);
        }
    }
    std::fs::write(&p, xlsx::xlsx_blob(&sheets, chrono::Utc::now())).unwrap();
}
#[cfg(unix)]
fn chmod(p: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).unwrap();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ui_folder_sync_plan_apply_file_locked() {
    let fake = sync_fake::start().await;
    let f = fixture(&fake.url, true, true);
    let app = start(&f).await;
    let first = api(f.port, "/api/folder-sync", Some(json!({})), None).await;
    assert_eq!(first.0, 200, "{}", first.1);
    assert!(first.1["계획"].is_null());
    assert_eq!(first.1["첫동기화"], true);
    let x = f.excel.join("현재출석.xlsx");
    assert!(x.exists());
    chmod(&x, 0o444);
    let locked = api(f.port, "/api/folder-sync", Some(json!({})), None).await;
    chmod(&x, 0o644);
    assert_eq!(locked.0, 409);
    assert_eq!(locked.1["code"], "FILE_LOCKED");
    assert_eq!(locked.1["error"], "엑셀 파일을 닫고 다시 눌러 주세요.");
    edit_attendance(&f.excel, "2026-09-07", "000124", "출석");
    let plan = api(f.port, "/api/folder-sync", Some(json!({})), None).await;
    assert_eq!(plan.0, 200, "{}", plan.1);
    let pid = plan.1["계획"]["planId"].clone();
    assert!(pid.is_string());
    assert_eq!(plan.1["계획"]["att"].as_array().unwrap().len(), 1);
    assert_eq!(plan.1["계획"]["att"][0]["name"], "라마바", "PC 화면에는 실명");
    assert_eq!(att(&app, "000124").await["status"], "결석", "계획만");
    assert_eq!(api(f.port, "/api/state", None, None).await.1["폴더동기화"]["계획"]["planId"], pid);
    let stale = api(f.port, "/api/folder-sync/apply", Some(json!({ "planId": "other" })), None).await;
    assert_eq!((stale.0, stale.1["code"].clone()), (409, json!("PLAN_STALE")));
    chmod(&x, 0o444);
    let locked = api(f.port, "/api/folder-sync/apply", Some(json!({ "planId": pid })), None).await;
    chmod(&x, 0o644);
    assert_eq!(locked.0, 409, "{}", locked.1);
    assert_eq!(locked.1["code"], "FILE_LOCKED");
    assert_eq!(locked.1["error"], "엑셀 파일을 닫고 다시 눌러 주세요.");
    assert_eq!(att(&app, "000124").await["status"], "결석", "잠김이면 쓰기 전에 멈춘다");
    let before = fake.s().pushes.len();
    let ok = api(f.port, "/api/folder-sync/apply", Some(json!({ "planId": pid })), None).await;
    assert_eq!(ok.0, 200, "{}", ok.1);
    assert_eq!(ok.1["ok"], true);
    assert_eq!(att(&app, "000124").await["status"], "출석");
    assert!(pushes_have(&fake, before, |o| o["key"] == "k1|000124|2026-09-07"), "★ 반영 응답 전에 이미 서버에 올렸다");
    assert!(api(f.port, "/api/state", None, None).await.1["폴더동기화"]["계획"].is_null());
    let none = api(f.port, "/api/folder-sync/apply", Some(json!({ "planId": pid })), None).await;
    assert_eq!((none.0, none.1["code"].clone(), none.1["error"].clone()), (409, json!("NO_PLAN"), json!("반영할 계획이 없습니다. [폴더 동기화]를 먼저 눌러 주세요.")));
    app.stop().await;
}

fn raw_http(port: u16, method: &str, path: &str, headers: &[(&str, &str)]) -> u16 {
    let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    let mut req = format!("{} {} HTTP/1.1\r\nConnection: close\r\n", method, path);
    for (k, v) in headers {
        req += &format!("{}: {}\r\n", k, v);
    }
    req += "Content-Length: 0\r\n\r\n";
    s.write_all(req.as_bytes()).unwrap();
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    out.split(' ').nth(1).and_then(|c| c.parse().ok()).unwrap_or(0)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ui_bridge_guards_and_summary() {
    let fake = sync_fake::start().await;
    let f = fixture(&fake.url, true, true);
    let app = start(&f).await;
    let cfg: Value = serde_json::from_slice(&std::fs::read(&f.file).unwrap()).unwrap();
    let token = cfg["bridgeToken"].as_str().unwrap().to_string();
    assert_eq!(token.len(), 43, "연결 토큰이 설정 파일에 저장됨");
    let bearer = format!("Bearer {}", token);
    let base = format!("http://127.0.0.1:{}/bridge", f.port);
    let c = reqwest::Client::new();
    let call = |p: &str, method: reqwest::Method, origin: &str, auth: &str, body: Option<&str>| {
        let mut r = c.request(method, format!("{}{}", base, p)).header("origin", origin);
        if !auth.is_empty() {
            r = r.header("authorization", auth);
        }
        if let Some(b) = body {
            r = r.header("content-type", "application/json").body(b.to_string());
        }
        r.send()
    };
    let host = format!("127.0.0.1:{}", f.port);
    for (p, m) in [("/status?slug=inst-a", reqwest::Method::GET), ("/folder-sync?slug=inst-a", reqwest::Method::POST), ("/interventions?slug=inst-a&date=2026-09-07", reqwest::Method::GET), ("/file/%ED%98%84%EC%9E%AC%EC%B6%9C%EC%84%9D.xlsx?slug=inst-a", reqwest::Method::GET)] {
        assert_eq!(call(p, m.clone(), "https://evil.example", &bearer, None).await.unwrap().status(), 403, "Origin {}", p);
        assert_eq!(call(p, m.clone(), &format!("{}.evil", ORIGIN), &bearer, None).await.unwrap().status(), 403, "Origin 접미사 {}", p);
        assert_eq!(call(p, m.clone(), ORIGIN, "Bearer wrong", None).await.unwrap().status(), 401, "Bearer {}", p);
        assert_eq!(call(p, m.clone(), ORIGIN, "", None).await.unwrap().status(), 401, "Bearer 없음 {}", p);
        assert_eq!(call(&p.replace("slug=inst-a", "slug=other"), m.clone(), ORIGIN, &bearer, None).await.unwrap().status(), 403, "slug {}", p);
        let ms = m.as_str().to_string();
        let path = format!("/bridge{}", p);
        let code = tokio::task::spawn_blocking({
            let (port, bearer) = (f.port, bearer.clone());
            move || raw_http(port, &ms, &path, &[("Host", "evil.example"), ("Origin", ORIGIN), ("Authorization", &bearer)])
        })
        .await
        .unwrap();
        assert_eq!(code, 403, "Host {}", p);
        let _ = &host;
    }
    assert_eq!(call("/folder-sync?slug=inst-a", reqwest::Method::OPTIONS, ORIGIN, "", None).await.unwrap().status(), 204, "사전 요청");
    let st: Value = call("/status?slug=inst-a", reqwest::Method::GET, ORIGIN, &bearer, None).await.unwrap().json().await.unwrap();
    assert_eq!(st["mode"], "pc");
    assert_eq!(st["slug"], "inst-a");
    assert!(st["serverConnected"].is_boolean() && st.get("lastBackupAt").is_some() && st.get("lastAckSeq").is_some() && st.get("pendingPlan").is_some());
    let fs1: Value = call("/folder-sync?slug=inst-a", reqwest::Method::POST, ORIGIN, &bearer, Some("{}")).await.unwrap().json().await.unwrap();
    assert_eq!(fs1["ok"], true);
    assert!(fs1["plan"].is_null());
    assert!(fs1["regenerated"].is_object(), "변경 없음 → 재생성 {}", fs1);
    for bad in [json!("year"), json!(""), json!("ALL"), json!(1), Value::Null, json!(["all"]), json!({ "a": 1 })] {
        let r = call("/folder-sync?slug=inst-a", reqwest::Method::POST, ORIGIN, &bearer, Some(&json!({ "scope": bad }).to_string())).await.unwrap();
        assert_eq!(r.status(), 400, "scope {}", bad);
        assert_eq!(r.json::<Value>().await.unwrap()["code"], "BAD_SCOPE");
    }
    for good in ["all", "term"] {
        assert_eq!(call("/folder-sync?slug=inst-a", reqwest::Method::POST, ORIGIN, &bearer, Some(&json!({ "scope": good }).to_string())).await.unwrap().status(), 200);
    }
    let file: Value = call("/file/%ED%98%84%EC%9E%AC%EC%B6%9C%EC%84%9D.xlsx?slug=inst-a", reqwest::Method::GET, ORIGIN, &bearer, None).await.unwrap().json().await.unwrap();
    assert!(file["version"].is_string() && file["data"].is_string());
    edit_attendance(&f.excel, "2026-09-07", "000124", "출석");
    let text = call("/folder-sync?slug=inst-a", reqwest::Method::POST, ORIGIN, &bearer, Some("{}")).await.unwrap().text().await.unwrap();
    let fs2: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(fs2["plan"]["openInPc"], true, "{}", text);
    assert_eq!(fs2["plan"]["changes"], 1);
    assert!(!text.contains("라마바") && !text.contains("000124"), "브릿지 응답에 실명·번호 없음");
    assert_eq!(att(&app, "000124").await["status"], "결석", "브릿지는 반영하지 않는다");
    assert_eq!(call("/interventions?slug=inst-a", reqwest::Method::GET, ORIGIN, &bearer, None).await.unwrap().status(), 400);
    let iv: Value = call("/interventions?slug=inst-a&date=2026-09-07", reqwest::Method::GET, ORIGIN, &bearer, None).await.unwrap().json().await.unwrap();
    assert_eq!(iv["items"], json!([]));
    // PUT 파일: 버전 확인
    let put = c
        .put(format!("{}/file/%EC%88%98%EC%97%85.csv?slug=inst-a", base))
        .header("origin", ORIGIN)
        .header("authorization", &bearer)
        .header("content-type", "application/octet-stream")
        .header("x-tc-version", "missing")
        .body("x")
        .send()
        .await
        .unwrap();
    assert_eq!(put.status(), 409, "버전이 다르면 거절");
    // 로컬 화면 API 는 기관 출처에서 못 부른다
    let r = c.get(format!("http://127.0.0.1:{}/api/state", f.port)).header("origin", ORIGIN).header("authorization", &bearer).send().await.unwrap();
    assert_eq!(r.status(), 403);
    let _ = fake;
    app.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ui_setup_mode_and_single_instance() {
    let fake = sync_fake::start().await;
    // 준비 전: 원본 없음 → 안내만, 원본을 만들지 않는다, 브릿지 없음.
    let f = fixture(&fake.url, false, false);
    let app = start(&f).await;
    assert_eq!(app.mode(), "setup");
    let s = api(f.port, "/api/state", None, None).await.1;
    assert_eq!(s["준비"], false);
    assert_eq!(s["이유코드"], "no-db");
    assert_eq!(s["이유"], "원본 DB 가 아직 없습니다. 초기 이행을 먼저 해 주세요.");
    assert!(s["이행"]["안내"]["실제이행"].as_str().unwrap().contains(&format!("--config \"{}\"", f.file.display())), "같은 설정 파일");
    assert!(!f.db.exists(), "원본을 만들지 않는다");
    let r = api(f.port, "/api/sync", Some(json!({})), None).await;
    assert_eq!(r, (409, json!({ "ok": false, "error": "아직 준비가 끝나지 않았습니다. 화면의 안내를 따라 주세요.", "code": "NOT_READY", "detail": null })));
    assert_eq!(fake.count("/api/pc/inbox"), 0, "동기화를 돌리지 않는다");
    // 두 번째 기동 = running
    let mut o = StartOptions::new(f.file.clone());
    o.log = Arc::new(|_: &str, _: &str| {});
    let e = start_pc_app(o).await.err().unwrap();
    assert_eq!(e.code, "running");
    assert!(e.message.starts_with("이미 PC 원본 프로그램이 돌고 있습니다(pid "));
    app.stop().await;
    // 포트 점유 → PORT_IN_USE, 잠금은 남기지 않는다.
    let busy = std::net::TcpListener::bind(("127.0.0.1", f.port)).unwrap();
    let mut o = StartOptions::new(f.file.clone());
    o.log = Arc::new(|_: &str, _: &str| {});
    let e = start_pc_app(o).await.err().unwrap();
    assert_eq!(e.code, "PORT_IN_USE");
    drop(busy);
    let lockf = PathBuf::from(format!("{}.lock", f.db.display()));
    assert!(!lockf.exists(), "포트 점유 때 잠금을 남기지 않는다");
    // 설정 모자람
    let f2 = fixture(&fake.url, false, false);
    let mut raw: Value = serde_json::from_slice(&std::fs::read(&f2.file).unwrap()).unwrap();
    raw.as_object_mut().unwrap().remove("server");
    std::fs::write(&f2.file, raw.to_string()).unwrap();
    let app2 = start(&f2).await;
    let s = api(f2.port, "/api/state", None, None).await.1;
    assert_eq!(s["이유코드"], "config");
    assert_eq!(s["설정필요"]["빠짐"], json!(["서버 주소(server)"]));
    app2.stop().await;
}

/// 원시 HTTP(경로를 그대로 보낸다 — reqwest 는 `<`·`"` 를 바꿔 버린다). (상태, 헤더(소문자), 본문)
/// `extra`: 덧붙일 머리글 줄들(예: 열쇠·Origin).
fn raw_full(port: u16, method: &str, path: &str, extra: &[(&str, &str)]) -> (u16, String, String) {
    let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    let mut req = format!("{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nContent-Length: 0\r\n", method, path, port);
    for (k, v) in extra {
        req += &format!("{}: {}\r\n", k, v);
    }
    req += "\r\n";
    s.write_all(req.as_bytes()).unwrap();
    let mut out = Vec::new();
    let _ = s.read_to_end(&mut out);
    let out = String::from_utf8_lossy(&out).into_owned();
    let (head, body) = out.split_once("\r\n\r\n").unwrap_or((&out, ""));
    let code = head.split(' ').nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
    (code, head.to_ascii_lowercase(), body.to_string())
}

/// 보안 검토 회귀: 없는 경로 응답이 요청 경로를 HTML 로 되비추면 스크립트가 실행된다.
/// 404 는 text/plain + nosniff 여야 하고, 어떤 응답도 text/html 로 경로를 되비추지 않는다.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ui_not_found_never_reflects_path_as_html() {
    let fake = sync_fake::start().await;
    const ENCODED: &[&str] = &["/%3Cscript%3Ealert(1)%3C/script%3E", "/%3Cimg%20src=x%20onerror=alert(1)%3E", "/%22%3E%3Csvg%20onload=alert(1)%3E", "/api/%3Cscript%3Ealert(1)%3C/script%3E"];
    const LITERAL: &[&str] = &["/<script>alert(1)</script>", "/\"><svg/onload=alert(1)>", "/<img/src=x/onerror=alert(1)>"];
    for (create_db, label) in [(true, "준비됨"), (false, "준비 전")] {
        let f = fixture(&fake.url, create_db, create_db);
        let app = start(&f).await;
        let (key, origin) = (app.auth.key().to_string(), format!("http://127.0.0.1:{}", f.port));
        let hdr: [(&str, &str); 2] = [("X-TC-Local-Key", &key), ("Origin", &origin)];
        for method in ["GET", "HEAD", "POST", "PUT", "DELETE"] {
            for p in ENCODED {
                let (code, head, body) = raw_full(f.port, method, p, &hdr);
                assert_eq!(code, 404, "{} {} {}", label, method, p);
                assert!(head.contains("content-type: text/plain; charset=utf-8"), "{} {} {}: text/plain 이어야 한다\n{}", label, method, p, head);
                assert!(!head.contains("text/html"), "{} {} {}: HTML 금지", label, method, p);
                assert!(head.contains("x-content-type-options: nosniff"), "{} {} {}: nosniff", label, method, p);
                if method != "HEAD" {
                    assert!(body.starts_with(&format!("Cannot {} /", method)), "{} {} {}: {}", label, method, p, body);
                }
            }
            // 날것의 `<`·`"` 는 HTTP 층에서 400 으로 막히거나 같은 text/plain 404 여야 한다 — 어느 쪽이든 HTML 은 아니다.
            for p in LITERAL {
                let (code, head, _) = raw_full(f.port, method, p, &hdr);
                assert!(code == 400 || code == 404, "{} {} {}: {}", label, method, p, code);
                assert!(!head.contains("text/html"), "{} {} {}: HTML 금지\n{}", label, method, p, head);
                if code == 404 {
                    assert!(head.contains("content-type: text/plain; charset=utf-8") && head.contains("x-content-type-options: nosniff"), "{} {} {}\n{}", label, method, p, head);
                }
            }
        }
        app.stop().await;
    }
}

/// 다른 OS 계정 흉내(열쇠 파일을 못 읽는 사람): 열쇠·쿠키 없음 / 지어낸 쿠키·열쇠 / 다른 열쇠로 만든 실행 토큰 / Origin 없는 POST.
/// /api/* 는 401(연결코드·회원 자료 없음), 상태 변경 POST 는 Origin 없으면 403, 화면 첫 장은 401 안내문.
/// 같은 계정은 --open 이 만드는 1회용 링크 → HttpOnly·SameSite=Strict 쿠키로 들어간다.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ui_session_blocks_other_os_account() {
    use tc_pc::app::session;
    let fake = sync_fake::start().await;
    for (create_db, label) in [(true, "준비됨"), (false, "준비 전")] {
        let f = fixture(&fake.url, create_db, create_db);
        let app = start(&f).await;
        let base = format!("http://127.0.0.1:{}", f.port);
        let origin = base.clone();
        let kf = session::key_file_for(&f.file);
        assert_eq!(kf, f.file.parent().unwrap().join("pc-session.key"), "{label}: 열쇠 파일은 설정 파일 옆");
        let key = session::read_key(&kf).expect("열쇠 파일");
        assert_eq!(key, app.auth.key());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&kf).unwrap().permissions().mode() & 0o777, 0o600, "{label}: 열쇠 파일 0600");
        }
        let c = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let other_key = session::write_new_key(&f.file.parent().unwrap().join("다른계정").join("k")).unwrap().0;
        let forged_cookie = format!("{}=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session::COOKIE);
        let creds: Vec<(&str, Vec<(&str, String)>)> = vec![
            ("자격 없음", vec![]),
            ("지어낸 쿠키", vec![("cookie", forged_cookie.clone())]),
            ("local-first 쿠키 이름", vec![("cookie", format!("tc_local_sid={}", "A".repeat(43)))]),
            ("틀린 열쇠", vec![(session::KEY_HEADER, other_key.clone())]),
        ];
        for (what, hs) in &creds {
            let with = |mut r: reqwest::RequestBuilder| {
                for (k, v) in hs {
                    r = r.header(*k, v);
                }
                r
            };
            let r = with(c.get(format!("{base}/api/state"))).send().await.unwrap();
            assert_eq!(r.status(), 401, "{label} {what}: /api/state");
            let raw = r.text().await.unwrap();
            let j: Value = serde_json::from_str(&raw).unwrap();
            assert_eq!((j["error"].as_str(), j["code"].as_str()), (Some(session::AUTH_REQUIRED), Some("AUTH_REQUIRED")), "{label} {what}");
            assert!(!raw.contains("연결코드") && !raw.contains("가나다") && !raw.contains("000123"), "{label} {what}: 자료 없음");
            let r = with(c.get(format!("{base}/"))).send().await.unwrap();
            assert_eq!(r.status(), 401, "{label} {what}: 화면 첫 장");
            assert!(r.headers()["content-type"].to_str().unwrap().starts_with("text/plain"));
            assert_eq!(r.text().await.unwrap(), session::AUTH_REQUIRED);
            for p in ["/api/shutdown", "/api/sync", "/api/conflicts/resolve", "/api/pending-deletes/decide", "/api/retention/confirm", "/api/folder-sync"] {
                // Origin 을 맞춰 보내도 세션이 없으면 401
                let r = with(c.post(format!("{base}{p}")).header("origin", &origin).json(&json!({}))).send().await.unwrap();
                assert_eq!(r.status(), 401, "{label} {what}: {p}");
            }
        }
        // Origin 없는 상태 변경 POST 는 열쇠가 맞아도 403(브라우저 밖 요청·위조 양식 차단). GET 은 Origin 없이 된다.
        for p in ["/api/shutdown", "/api/sync", "/api/conflicts/resolve", "/api/pending-deletes/decide", "/api/retention/confirm"] {
            let r = c.post(format!("{base}{p}")).header(session::KEY_HEADER, &key).json(&json!({})).send().await.unwrap();
            assert_eq!(r.status(), 403, "{label}: Origin 없는 {p}");
        }
        assert_eq!(c.get(format!("{base}/api/state")).header(session::KEY_HEADER, &key).send().await.unwrap().status(), 200, "{label}: 같은 계정 스크립트(열쇠 헤더)");
        // 다른 열쇠로 만든 실행 토큰·빈 토큰은 401, 쿠키 없음.
        for t in [session::mint_launch_token(&other_key, chrono::Utc::now().timestamp_millis()), String::new(), "v1.a.1.b".into()] {
            let r = c.get(format!("{base}/launch?t={t}")).send().await.unwrap();
            assert_eq!(r.status(), 401, "{label}: 지어낸 실행 토큰 {t}");
            assert!(r.headers().get("set-cookie").is_none());
            assert_eq!(r.text().await.unwrap(), session::LAUNCH_INVALID);
        }
        // 같은 계정: --open 이 만드는 링크 → 303 / + 쿠키 → 화면·API.
        let url = session::launch_url(&base, Some(&key));
        let r = c.get(&url).send().await.unwrap();
        assert_eq!(r.status(), 303, "{label}: 실행 링크");
        assert_eq!(r.headers()["location"], "/");
        let sc = r.headers()["set-cookie"].to_str().unwrap().to_string();
        assert!(sc.starts_with(&format!("{}=", session::COOKIE)) && sc.contains("HttpOnly") && sc.contains("SameSite=Strict") && sc.contains("Path=/"), "{sc}");
        let cookie = sc.split(';').next().unwrap().to_string();
        let r = c.get(format!("{base}/api/state")).header("cookie", &cookie).send().await.unwrap();
        assert_eq!(r.status(), 200, "{label}: 세션 쿠키로 상태");
        let s: Value = r.json().await.unwrap();
        if create_db {
            assert!(s["연결코드"].as_str().unwrap().starts_with(&format!("{}.", f.port)), "세션이 있으면 연결코드가 보인다");
        }
        let r = c.get(format!("{base}/")).header("cookie", &cookie).send().await.unwrap();
        assert_eq!(r.status(), 200);
        assert!(r.headers()["content-type"].to_str().unwrap().starts_with("text/html"));
        assert_eq!(c.get(&url).send().await.unwrap().status(), 401, "{label}: 실행 링크는 1회용");
        // 위의 401·403 시도로 프로그램이 꺼지지 않았다.
        assert_eq!(c.get(format!("{base}/api/state")).header("cookie", &cookie).send().await.unwrap().status(), 200);
        app.stop().await;
    }
}
