//! service.mjs — 로컬 서비스(포트 8789). Express 동작(Host 검사·보안 헤더·JSON 본문·404·정적 파일)을 그대로 흉내 낸다.

use crate::acl::restrict_to_current_user;
use crate::crypto::{digest, id, open, random_key, seal};
use crate::database::{chmod, mkdir_private, Actor, AppError, LocalDatabase};
use crate::jsutil::*;
use crate::session::{self, Auth};
use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, Method, Request, Response};
use rust_embed::RustEmbed;
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

pub const SETTINGS_DIR: &str = ".todaysconnection-local";
const SCREEN_MISSING: &str = "화면 파일을 찾지 못했습니다. 프로그램 폴더의 web-local-first 폴더가 실행 파일 옆에 있는지 확인해 주세요.";
const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";
const WIN: bool = cfg!(windows);

#[derive(RustEmbed)]
#[folder = "../../../agent/web-local-first/"]
struct Web;

// ---------- 파일 저장 ----------

/// Windows 일시 잠금(백신·OneDrive·인덱서)으로 생기는 EPERM/EBUSY/EACCES 인지.
pub fn is_transient(e: &std::io::Error) -> bool {
    match e.raw_os_error() {
        #[cfg(windows)]
        Some(code) => matches!(code, 5 | 32 | 33 | 998 | 1920),
        #[cfg(not(windows))]
        Some(code) => matches!(code, 1 | 13 | 16),
        None => false,
    }
}

/// service.mjs renameWithRetry — 일시 오류만 delays 만큼 물러섰다 다시 시도한다.
pub async fn rename_with_retry<F: FnMut() -> std::io::Result<()>>(mut rename: F, delays: &[u64]) -> std::io::Result<()> {
    let mut attempt = 0;
    loop {
        match rename() {
            Ok(()) => return Ok(()),
            Err(e) => {
                if !is_transient(&e) || attempt >= delays.len() {
                    return Err(e);
                }
                tokio::time::sleep(Duration::from_millis(delays[attempt])).await;
                attempt += 1;
            }
        }
    }
}

const DELAYS: [u64; 5] = [50, 100, 200, 400, 800];

/// service.mjs save — 임시 파일(wx, 0600)에 쓰고 rename.
pub async fn save(file: &str, value: &Value) -> std::io::Result<()> {
    mkdir_private(&dirname(file, WIN))?;
    let temp = format!("{file}.{}.tmp", id());
    let r = async {
        {
            use std::io::Write;
            let mut o = std::fs::OpenOptions::new();
            o.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                o.mode(0o600);
            }
            let mut f = o.open(&temp)?;
            f.write_all(js_stringify(value).as_bytes())?;
        }
        rename_with_retry(|| std::fs::rename(&temp, file), &DELAYS).await
    }
    .await;
    let _ = std::fs::remove_file(&temp);
    r
}

// ---------- 서비스 상태 ----------

struct State {
    config: Option<Value>,
    db: Option<Arc<Mutex<LocalDatabase>>>,
    online: bool,
    last_error: Option<String>,
    backup_at: Option<String>,
    backup_error: Option<String>,
    permission_warning: Option<String>,
}

type BackupResult = Result<Value, AppError>;

pub struct Service {
    config_file: String,
    st: Mutex<State>,
    config_lock: tokio::sync::Mutex<()>,
    backup_task: Mutex<Option<watch::Receiver<Option<BackupResult>>>>,
    backup_timer: Mutex<Option<tokio::task::JoinHandle<()>>>,
    tick_timer: Mutex<Option<tokio::task::JoinHandle<()>>>,
    stopped: AtomicBool,
    in_flight: AtomicBool,
    pub port: AtomicU16,
    http: reqwest::Client,
    /// 다른 OS 계정 차단용 세션(session.rs).
    pub auth: Auth,
}

pub fn default_config_file() -> String {
    let home = if WIN { std::env::var("USERPROFILE").ok() } else { std::env::var("HOME").ok() };
    let home = home.filter(|h| !h.is_empty()).unwrap_or_else(|| ".".into());
    join(&join(&home, SETTINGS_DIR, WIN), "settings.json", WIN)
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Service {
    /// createLocalService. 실패 문구는 호출자가 일반 문구로 바꾼다.
    pub fn create(config_file: String) -> Result<Arc<Service>, String> {
        let config: Option<Value> = match std::fs::read(&config_file) {
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes);
                // JSON.parse 처럼 BOM 은 벗기지 않는다(BOM 이 있으면 설정 파일 오류).
                let v: Value = serde_json::from_str(&text).map_err(|_| "설정 파일을 확인해 주세요.".to_string())?;
                if truthy(Some(&v)) {
                    Some(v)
                } else {
                    None
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err("설정 파일을 확인해 주세요.".into()),
        };
        let db = match &config {
            Some(c) => {
                let path = c.get("databasePath").and_then(|v| v.as_str()).ok_or("db")?;
                let inst = c.get("institution").and_then(|v| v.as_str()).ok_or("db")?;
                Some(Arc::new(Mutex::new(LocalDatabase::open(path, inst).map_err(|e| e.public())?)))
            }
            None => None,
        };
        // 서비스를 켤 때마다 소유자 전용 열쇠 파일을 새로 만든다(이전 세션·토큰은 모두 무효).
        let auth = Auth::create(session::key_file_for(&config_file)).map_err(|_| "세션 열쇠 파일을 만들지 못했습니다.".to_string())?;
        if let Some(w) = &auth.warning {
            eprintln!("[권한] {w}");
        }
        let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())?;
        let svc = Arc::new(Service {
            config_file,
            st: Mutex::new(State { config, db, online: false, last_error: None, backup_at: None, backup_error: None, permission_warning: None }),
            config_lock: tokio::sync::Mutex::new(()),
            backup_task: Mutex::new(None),
            backup_timer: Mutex::new(None),
            tick_timer: Mutex::new(None),
            stopped: AtomicBool::new(false),
            in_flight: AtomicBool::new(false),
            port: AtomicU16::new(0),
            http,
            auth,
        });
        let me = svc.clone();
        let handle = tokio::spawn(async move {
            let mut iv = tokio::time::interval_at(tokio::time::Instant::now() + Duration::from_millis(750), Duration::from_millis(750));
            iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                iv.tick().await;
                let m = me.clone();
                tokio::spawn(async move { m.tick().await });
            }
        });
        *lock(&svc.tick_timer) = Some(handle);
        Ok(svc)
    }

    fn config(&self) -> Option<Value> {
        lock(&self.st).config.clone()
    }

    pub fn database(&self) -> Option<Arc<Mutex<LocalDatabase>>> {
        lock(&self.st).db.clone()
    }

    // ----- 중계 -----

    async fn relay_post(&self, config: &Value, endpoint: &str, body: &Value) -> Result<Value, ()> {
        let url = format!("{}/api/relay/{}/{}", js_string(config.get("relayUrl")), js_string(config.get("institution")), endpoint);
        let resp = self
            .http
            .post(url)
            .header("Authorization", format!("Bearer {}", js_string(config.get("agentToken"))))
            .header("Content-Type", "application/json")
            .body(js_stringify(body))
            .timeout(Duration::from_millis(10000))
            .send()
            .await
            .map_err(|_| ())?;
        if !resp.status().is_success() {
            return Err(());
        }
        let bytes = resp.bytes().await.map_err(|_| ())?;
        serde_json::from_slice(&bytes).map_err(|_| ())
    }

    /// service.mjs tick — 중계 서버에서 요청을 받아 원본 DB 에 반영하고 결과를 돌려준다.
    pub async fn tick(self: &Arc<Self>) {
        if self.stopped.load(Ordering::SeqCst) || self.config().is_none() {
            return;
        }
        if self.in_flight.swap(true, Ordering::SeqCst) {
            return;
        }
        // close() 가 stopped 를 세운 뒤 in_flight 를 보므로, 여기서 다시 확인하면 닫힌 DB 를 쓰지 않는다.
        if self.stopped.load(Ordering::SeqCst) {
            self.in_flight.store(false, Ordering::SeqCst);
            return;
        }
        let r = self.tick_inner().await;
        if r.is_err() {
            let mut st = lock(&self.st);
            st.online = false;
            st.last_error = Some("중계 서버 연결을 확인해 주세요.".into());
        }
        self.in_flight.store(false, Ordering::SeqCst);
    }

    async fn tick_inner(self: &Arc<Self>) -> Result<(), ()> {
        let config = self.config().ok_or(())?;
        let devices = config.get("devices").and_then(|d| d.as_array()).ok_or(())?;
        let mut list = Vec::new();
        for d in devices {
            if d.is_null() {
                return Err(());
            }
            let mut m = Map::new();
            if let Some(i) = d.get("id") {
                m.insert("id".into(), i.clone());
            }
            m.insert("tokenHash".into(), json!(digest(&js_string(d.get("relayToken")))));
            list.push(Value::Object(m));
        }
        let resp = self.relay_post(&config, "poll", &json!({ "devices": list })).await?;
        if resp.is_null() {
            return Err(());
        }
        {
            let mut st = lock(&self.st);
            st.online = true;
            st.last_error = None;
        }
        let messages = match resp.get("messages") {
            Some(Value::Array(a)) if a.len() <= 20 => a.clone(),
            _ => return Err(()),
        };
        for envelope in messages {
            if envelope.is_null() {
                return Err(());
            }
            let config = self.config().ok_or(())?;
            let devices = config.get("devices").and_then(|d| d.as_array()).ok_or(())?;
            let env_dev = envelope.get("deviceId");
            let Some(device) = devices.iter().find(|d| strict_eq(d.get("id"), env_dev)).cloned() else { continue };
            let key = js_string(device.get("key"));
            let inst = config.get("institution").cloned().unwrap_or(Value::Null);
            let dev_id = device.get("id").cloned().unwrap_or(Value::Null);
            let req_dir = json!("request");
            let Some(command) = open(&key, &envelope, &[("institution", &inst), ("deviceId", &dev_id), ("direction", &req_dir)]) else { continue };
            let still = self.config().and_then(|c| c.get("devices").and_then(|d| d.as_array()).map(|a| a.iter().any(|d| strict_eq(d.get("id"), Some(&dev_id))))).unwrap_or(false);
            if !still {
                continue;
            }
            let result = match self.database() {
                None => json!({ "ok": false, "code": "invalid", "error": "요청을 처리하지 못했습니다." }),
                Some(db) => {
                    let actor = Actor::from_device(&device);
                    let r = tokio::task::block_in_place(|| lock(&db).execute(&command, Some(&actor)));
                    match r {
                        Ok(data) => {
                            if data.get("status").and_then(|v| v.as_str()) == Some("committed") {
                                self.schedule_backup();
                            }
                            json!({ "ok": true, "data": data })
                        }
                        Err(AppError::Command { code, msg }) => json!({ "ok": false, "code": code, "error": msg }),
                        Err(_) => json!({ "ok": false, "code": "invalid", "error": "요청을 처리하지 못했습니다." }),
                    }
                }
            };
            let mut md = Map::new();
            md.insert("institution".into(), inst.clone());
            md.insert("deviceId".into(), dev_id.clone());
            if let Some(r) = envelope.get("requestId") {
                md.insert("requestId".into(), r.clone());
            }
            md.insert("direction".into(), json!("response"));
            md.insert("expiresAt".into(), json!(now_ms() + 30000));
            let response = seal(&key, &md, &result).map_err(|_| ())?;
            let _ = self.relay_post(&config, "result", &response).await;
        }
        Ok(())
    }

    // ----- 백업 -----

    pub async fn make_backup(self: &Arc<Self>) -> BackupResult {
        let mut rx = {
            let mut g = lock(&self.backup_task);
            match g.as_ref() {
                Some(rx) => rx.clone(),
                None => {
                    let (tx, rx) = watch::channel(None);
                    *g = Some(rx.clone());
                    let me = self.clone();
                    tokio::spawn(async move {
                        let r = me.write_backup().await;
                        *lock(&me.backup_task) = None;
                        let _ = tx.send(Some(r));
                    });
                    rx
                }
            }
        };
        loop {
            if let Some(r) = rx.borrow().clone() {
                return r;
            }
            if rx.changed().await.is_err() {
                return rx.borrow().clone().unwrap_or(Err(AppError::Other));
            }
        }
    }

    async fn write_backup(self: &Arc<Self>) -> BackupResult {
        let (db, config) = {
            let st = lock(&self.st);
            (st.db.clone(), st.config.clone())
        };
        let (Some(db), Some(config)) = (db, config) else { return Err(AppError::Plain("백업 폴더를 먼저 지정해 주세요.".into())) };
        if !truthy(config.get("backupDirectory")) {
            return Err(AppError::Plain("백업 폴더를 먼저 지정해 주세요.".into()));
        }
        let scratch = std::env::temp_dir().join(format!("tc-backup-{}", &id()[..6]));
        std::fs::create_dir(&scratch).map_err(|_| AppError::Sys)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&scratch, std::fs::Permissions::from_mode(0o700));
        }
        let r = self.write_backup_in(&db, &config, &scratch).await;
        let _ = std::fs::remove_dir_all(&scratch);
        r
    }

    async fn write_backup_in(&self, db: &Arc<Mutex<LocalDatabase>>, config: &Value, scratch: &std::path::Path) -> BackupResult {
        let file = scratch.join("snapshot.sqlite");
        let file_s = file.to_string_lossy().into_owned();
        tokio::task::block_in_place(|| -> Result<(), AppError> {
            let g = lock(db);
            let mut dst = rusqlite::Connection::open(&file).map_err(|_| AppError::Other)?;
            let b = rusqlite::backup::Backup::new(&g.conn, &mut dst).map_err(|_| AppError::Other)?;
            b.run_to_completion(100, Duration::ZERO, None).map_err(|_| AppError::Other)?;
            Ok(())
        })?;
        chmod(&file_s, 0o600).map_err(|_| AppError::Sys)?;
        let key = buffer_from_b64(&js_string(config.get("backupKey")));
        if key.len() != 32 {
            return Err(AppError::Other);
        }
        let bytes = std::fs::read(&file).map_err(|_| AppError::Sys)?;
        let inst = js_string(config.get("institution"));
        let sealed = crate::crypto::seal_backup(&js_string(config.get("backupKey")), &inst, &bytes).map_err(|_| AppError::Other)?;
        let dir = match config.get("backupDirectory") {
            Some(Value::String(s)) => s.clone(),
            _ => return Err(AppError::Other),
        };
        std::fs::create_dir_all(&dir).map_err(|_| AppError::Sys)?;
        let target = join(&dir, &format!("{inst}-{}.tcbackup", now_ms()), WIN);
        save(&target, &sealed).await.map_err(|_| AppError::Sys)?;
        {
            let mut st = lock(&self.st);
            st.backup_at = Some(now_iso());
            st.backup_error = None;
        }
        Ok(json!({ "ok": true, "path": target, "message": "암호화 사본 생성 완료. 클라우드 업로드 완료 여부는 클라우드 앱에서 확인하세요." }))
    }

    fn schedule_backup(self: &Arc<Self>) {
        if !self.config().map(|c| truthy(c.get("backupDirectory"))).unwrap_or(false) {
            return;
        }
        let mut t = lock(&self.backup_timer);
        if let Some(h) = t.take() {
            h.abort();
        }
        let me = self.clone();
        *t = Some(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(2000)).await;
            let m = me.clone();
            // 타이머가 취소돼도 이미 시작한 백업은 끝까지 간다.
            let r = tokio::spawn(async move { m.make_backup().await }).await;
            if !matches!(r, Ok(Ok(_))) {
                lock(&me.st).backup_error = Some("백업 폴더의 연결·권한을 확인해 주세요.".into());
            }
        }));
    }

    // ----- 종료 -----

    pub async fn close(self: &Arc<Self>) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(h) = lock(&self.tick_timer).take() {
            h.abort();
        }
        if let Some(h) = lock(&self.backup_timer).take() {
            h.abort();
        }
        while self.in_flight.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        if let Some(h) = lock(&self.backup_timer).take() {
            h.abort();
        }
        drop(self.config_lock.lock().await);
        let pending = lock(&self.backup_task).clone();
        if let Some(mut rx) = pending {
            while rx.borrow().is_none() {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        }
        let db = lock(&self.st).db.take();
        if let Some(db) = db {
            match Arc::try_unwrap(db) {
                Ok(m) => drop(m.into_inner().unwrap_or_else(|p| p.into_inner())),
                Err(arc) => drop(arc),
            }
        }
    }

    // ----- 설정 -----

    async fn protect_files(&self, database_directory: &str, existed: bool, database_path: &str) -> Option<String> {
        let settings_dir = dirname(&self.config_file, WIN);
        let r1 = if basename(&settings_dir, WIN) == SETTINGS_DIR { restrict_to_current_user(&settings_dir, true) } else { restrict_to_current_user(&self.config_file, false) };
        let r2 = if existed { restrict_to_current_user(database_path, false) } else { restrict_to_current_user(database_directory, true) };
        let mut warnings: Vec<String> = Vec::new();
        for w in [r1, r2].into_iter().flatten() {
            if !warnings.contains(&w) {
                warnings.push(w);
            }
        }
        if warnings.is_empty() {
            return None;
        }
        let joined = warnings.join(" ");
        eprintln!("[권한] {joined}");
        Some(joined)
    }

    async fn setup(self: &Arc<Self>, body: &Value) -> Result<Value, AppError> {
        if self.config().is_some() {
            return Err(AppError::Plain("기존 설정은 유지됩니다. 위치 변경은 서비스 종료 후 이관 절차를 이용해 주세요.".into()));
        }
        let get = |k: &str| body.as_object().and_then(|m| m.get(k));
        let institution = get("institution");
        let inst_s = js_string(institution);
        let slug_ok = !inst_s.is_empty() && inst_s.len() <= 40 && inst_s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        let token_ok = matches!(get("agentToken"), Some(Value::String(t)) if js_len(t) >= 32);
        if !slug_ok || !token_ok {
            return Err(AppError::Plain("기관코드와 중계 연결키를 확인해 주세요.".into()));
        }
        let relay_raw = get("relayUrl");
        let relay_s = if truthy(relay_raw) { js_string(relay_raw) } else { String::new() };
        let url = url::Url::parse(js_trim(&relay_s)).map_err(|_| AppError::Plain("중계 서버 주소를 https://로 시작하는 전체 주소로 입력해 주세요.".into()))?;
        let bad_shape = !url.username().is_empty()
            || url.password().map(|p| !p.is_empty()).unwrap_or(false)
            || url.query().map(|q| !q.is_empty()).unwrap_or(false)
            || url.fragment().map(|f| !f.is_empty()).unwrap_or(false)
            || ![String::from("/"), format!("/{inst_s}"), format!("/{inst_s}/")].contains(&url.path().to_string())
            || !(url.scheme() == "https" || (url.scheme() == "http" && matches!(url.host_str(), Some("localhost") | Some("127.0.0.1"))));
        if bad_shape {
            return Err(AppError::Plain("중계 서버 주소는 https://중계주소 또는 https://중계주소/<기관코드> 형식으로 입력해 주세요.".into()));
        }
        let path_msg = || AppError::Plain("폴더의 전체 경로를 입력해 주세요.".into());
        let database_directory = match get("databaseDirectory") {
            Some(Value::String(d)) if is_absolute(d, WIN) => d.clone(),
            _ => return Err(path_msg()),
        };
        let backup_directory = get("backupDirectory").cloned().unwrap_or(json!(""));
        if truthy(Some(&backup_directory)) {
            match &backup_directory {
                Value::String(b) => {
                    if !is_absolute(b, WIN) {
                        return Err(path_msg());
                    }
                    if same_path(b, &database_directory, WIN) {
                        return Err(AppError::Plain("백업 폴더는 운영 DB와 다른 폴더를 선택해 주세요.".into()));
                    }
                }
                _ => return Err(AppError::Other),
            }
        }
        // 숫자·null 같은 비문자열 기관코드는 JS 에서도 DB 생성 단계에서 실패하거나 기묘하게 저장된다 — 일반 문구로 거절.
        let Some(Value::String(institution)) = institution.cloned() else { return Err(AppError::Other) };
        let database_path = join(&database_directory, "institution.sqlite", WIN);
        let existed = std::fs::metadata(&database_directory).is_ok();
        let db = tokio::task::block_in_place(|| LocalDatabase::open(&database_path, &institution))?;
        let mut next = Map::new();
        next.insert("institution".into(), json!(institution));
        next.insert("relayUrl".into(), json!(url.origin().ascii_serialization()));
        next.insert("agentToken".into(), get("agentToken").cloned().unwrap());
        next.insert("databasePath".into(), json!(database_path));
        next.insert("backupDirectory".into(), backup_directory);
        next.insert("backupKey".into(), json!(random_key()));
        next.insert("devices".into(), json!([]));
        let next = Value::Object(next);
        if save(&self.config_file, &next).await.is_err() {
            drop(db);
            return Err(AppError::Sys);
        }
        {
            let mut st = lock(&self.st);
            st.db = Some(Arc::new(Mutex::new(db)));
            st.config = Some(next);
        }
        let warning = self.protect_files(&database_directory, existed, &database_path).await;
        lock(&self.st).permission_warning = warning.clone();
        let mut out = json!({ "ok": true });
        if let Some(w) = warning {
            out["warning"] = json!(w);
        }
        Ok(out)
    }

    async fn add_device(&self, body: &Value) -> Result<Value, AppError> {
        let Some(config) = self.config() else { return Err(AppError::Plain("기관을 먼저 연결해 주세요.".into())) };
        let get = |k: &str| body.as_object().and_then(|m| m.get(k));
        let role = get("role").and_then(|r| r.as_str()).filter(|r| *r == "admin" || *r == "teacher").map(|r| r.to_string());
        let programs = get("programs").cloned().unwrap_or(json!([]));
        let msg = || AppError::Plain("기기 역할과 프로그램 권한을 확인해 주세요.".into());
        let Some(role) = role else { return Err(msg()) };
        let Value::Array(list) = &programs else { return Err(msg()) };
        if list.iter().any(|p| !matches!(p, Value::String(s) if js_len(s) <= 200)) || (role == "teacher" && list.is_empty()) {
            return Err(msg());
        }
        let devices = config.get("devices").and_then(|d| d.as_array()).ok_or(AppError::Other)?;
        if devices.len() >= 100 {
            return Err(msg());
        }
        let mut uniq: Vec<Value> = Vec::new();
        for p in list {
            if !uniq.contains(p) {
                uniq.push(p.clone());
            }
        }
        let device = json!({ "id": id(), "role": role, "programs": uniq, "key": random_key(), "relayToken": random_key() });
        let mut next = config.clone();
        let mut devs = devices.clone();
        devs.push(device.clone());
        next["devices"] = Value::Array(devs);
        save(&self.config_file, &next).await.map_err(|_| AppError::Sys)?;
        lock(&self.st).config = Some(next.clone());
        let mut p = Map::new();
        p.insert("v".into(), json!(1));
        for (k, src) in [("institution", next.get("institution")), ("relayUrl", next.get("relayUrl")), ("deviceId", device.get("id")), ("role", device.get("role")), ("key", device.get("key")), ("relayToken", device.get("relayToken"))] {
            if let Some(v) = src {
                p.insert(k.into(), v.clone());
            }
        }
        Ok(json!({ "pairing": js_stringify(&Value::Object(p)) }))
    }

    async fn revoke_device(&self, body: &Value) -> Result<Value, AppError> {
        let Some(config) = self.config() else { return Err(AppError::Plain("기관 설정이 필요합니다.".into())) };
        let target = body.as_object().and_then(|m| m.get("id"));
        let devices = config.get("devices").and_then(|d| d.as_array()).ok_or(AppError::Other)?;
        if devices.iter().any(|d| d.is_null()) {
            return Err(AppError::Other);
        }
        let kept: Vec<Value> = devices.iter().filter(|d| !strict_eq(d.get("id"), target)).cloned().collect();
        let mut next = config.clone();
        next["devices"] = Value::Array(kept);
        save(&self.config_file, &next).await.map_err(|_| AppError::Sys)?;
        lock(&self.st).config = Some(next);
        Ok(json!({ "ok": true }))
    }

    fn status(&self) -> Result<Value, AppError> {
        let st = lock(&self.st);
        let mut m = Map::new();
        m.insert("configured".into(), json!(st.config.is_some()));
        m.insert("online".into(), json!(st.online));
        m.insert("error".into(), json!(st.last_error));
        if let Some(c) = &st.config {
            for k in ["institution", "databasePath", "backupDirectory"] {
                if let Some(v) = c.get(k) {
                    m.insert(k.into(), v.clone());
                }
            }
        }
        m.insert("backup".into(), json!({ "at": st.backup_at, "error": st.backup_error }));
        m.insert("webUrl".into(), match &st.config {
            Some(c) => json!(format!("{}/{}", js_string(c.get("relayUrl")), js_string(c.get("institution")))),
            None => Value::Null,
        });
        m.insert("permissionWarning".into(), json!(st.permission_warning));
        let devices = match st.config.as_ref().and_then(|c| c.get("devices")) {
            d if !truthy(d) => vec![],
            Some(Value::Array(a)) => {
                let mut out = Vec::new();
                for d in a {
                    match d {
                        Value::Null => return Err(AppError::Other),
                        Value::Object(o) => {
                            let mut o = o.clone();
                            o.shift_remove("key");
                            o.shift_remove("relayToken");
                            out.push(Value::Object(o));
                        }
                        _ => out.push(json!({})),
                    }
                }
                out
            }
            _ => return Err(AppError::Other),
        };
        m.insert("devices".into(), Value::Array(devices));
        Ok(Value::Object(m))
    }

    fn view(&self, query: &Value) -> Result<Value, AppError> {
        let Some(db) = self.database() else { return Err(AppError::Plain("기관 설정이 필요합니다.".into())) };
        let a = query.get("action");
        let action = if truthy(a) { a.unwrap().clone() } else { json!("catalog.read") };
        tokio::task::block_in_place(|| lock(&db).read(&action, query, &Actor::admin_viewer(), true))
    }
}

// ---------- HTTP ----------

fn security_headers(h: &mut HeaderMap) {
    h.insert("cache-control", HeaderValue::from_static("no-store"));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    h.insert("content-security-policy", HeaderValue::from_static(CSP));
}

fn header(req_h: &HeaderMap, name: &str) -> Option<String> {
    let vals: Vec<String> = req_h.get_all(name).iter().map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned()).collect();
    if vals.is_empty() {
        None
    } else {
        Some(vals.join(", "))
    }
}

fn fresh(req_h: &HeaderMap, etag: Option<&str>, last_modified: Option<&str>) -> bool {
    let inm = header(req_h, "if-none-match");
    let ims = header(req_h, "if-modified-since");
    if inm.is_none() && ims.is_none() {
        return false;
    }
    if header(req_h, "cache-control").map(|c| c.contains("no-cache")).unwrap_or(false) {
        return false;
    }
    if let Some(inm) = inm {
        if inm.trim() != "*" {
            let Some(etag) = etag else { return false };
            let ok = inm.split(',').map(|t| t.trim()).any(|t| t == etag || format!("W/{t}") == etag || t == format!("W/{etag}"));
            if !ok {
                return false;
            }
        }
    }
    if let Some(ims) = ims {
        let Some(lm) = last_modified else { return false };
        let (Ok(a), Ok(b)) = (chrono::DateTime::parse_from_rfc2822(lm), chrono::DateTime::parse_from_rfc2822(&ims)) else { return false };
        if a > b {
            return false;
        }
    }
    true
}

fn finish(mut parts: Response<Body>, extra: HeaderMap) -> Response<Body> {
    for (k, v) in extra.iter() {
        parts.headers_mut().insert(k.clone(), v.clone());
    }
    parts
}

/// Express res.status(code).json(value) / res.send(text) — ETag·304 포함.
fn send(req_h: &HeaderMap, method: &Method, base: &HeaderMap, status: u16, ctype: &str, body: Vec<u8>) -> Response<Body> {
    let etag = express_etag(&body);
    let mut h = base.clone();
    h.insert("content-type", HeaderValue::from_str(ctype).unwrap());
    h.insert("etag", HeaderValue::from_str(&etag).unwrap());
    let is_get = method == Method::GET || method == Method::HEAD;
    if is_get && (200..300).contains(&status) && fresh(req_h, Some(&etag), None) {
        h.remove("content-type");
        let r = Response::builder().status(304).body(Body::empty()).unwrap();
        return finish(r, h);
    }
    h.insert("content-length", HeaderValue::from(body.len()));
    let r = Response::builder().status(status).body(Body::from(body)).unwrap();
    finish(r, h)
}

fn json_resp(req_h: &HeaderMap, method: &Method, base: &HeaderMap, status: u16, v: &Value) -> Response<Body> {
    send(req_h, method, base, status, "application/json; charset=utf-8", js_stringify(v).into_bytes())
}

fn html_doc(title: &str, body: &str) -> String {
    format!("<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>{title}</title>\n</head>\n<body>\n<pre>{body}</pre>\n</body>\n</html>\n")
}

fn encode_url(s: &str) -> String {
    let mut o = String::new();
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        let keep = c.is_ascii_alphanumeric() || b"-._~!#$&'()*+,/:;=?@[]".contains(&c);
        if c == b'%' && i + 2 < b.len() && b[i + 1].is_ascii_hexdigit() && b[i + 2].is_ascii_hexdigit() {
            o.push('%');
        } else if keep {
            o.push(c as char);
        } else {
            o.push_str(&format!("%{c:02X}"));
        }
        i += 1;
    }
    o
}

/// finalhandler 404.
fn not_found(base: &HeaderMap, method: &Method, raw_path: &str) -> Response<Body> {
    let msg = escape_html(&format!("Cannot {} {}", method.as_str(), encode_url(raw_path)));
    let body = html_doc("Error", &msg.replace("  ", " &nbsp;"));
    let mut h = base.clone();
    h.insert("content-security-policy", HeaderValue::from_static("default-src 'none'"));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert("content-type", HeaderValue::from_static("text/html; charset=utf-8"));
    h.insert("content-length", HeaderValue::from(body.len()));
    finish(Response::builder().status(404).body(Body::from(body)).unwrap(), h)
}

fn mime(name: &str) -> &'static str {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=UTF-8",
        "css" => "text/css; charset=UTF-8",
        "js" | "mjs" => "application/javascript; charset=UTF-8",
        "json" => "application/json; charset=UTF-8",
        "txt" => "text/plain; charset=UTF-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

enum Ranged {
    Full,
    Part(usize, usize),
    Unsatisfiable,
}

fn parse_range(h: Option<String>, size: usize) -> Ranged {
    let Some(h) = h else { return Ranged::Full };
    let Some(spec) = h.strip_prefix("bytes=") else { return Ranged::Full };
    let parts: Vec<&str> = spec.split(',').collect();
    let mut ranges = Vec::new();
    for p in &parts {
        let Some((a, b)) = p.trim().split_once('-') else { return Ranged::Full };
        let a = a.trim().parse::<i64>().ok();
        let b = b.trim().parse::<i64>().ok();
        let (start, end) = match (a, b) {
            (None, Some(n)) => (size as i64 - n, size as i64 - 1),
            (Some(s), None) => (s, size as i64 - 1),
            (Some(s), Some(e)) => (s, e.min(size as i64 - 1)),
            (None, None) => return Ranged::Full,
        };
        if start < 0 || start > end || start >= size as i64 {
            continue;
        }
        ranges.push((start as usize, end as usize));
    }
    if ranges.is_empty() {
        return Ranged::Unsatisfiable;
    }
    ranges.sort();
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for r in ranges {
        if let Some(last) = merged.last_mut() {
            if r.0 <= last.1 + 1 {
                last.1 = last.1.max(r.1);
                continue;
            }
        }
        merged.push(r);
    }
    if merged.len() == 1 {
        Ranged::Part(merged[0].0, merged[0].1)
    } else {
        Ranged::Full
    }
}

/// send 모듈로 파일을 보낸다. Err(헤더) 는 416 — 호출자가 404/500 으로 바꾼다.
fn send_file(req_h: &HeaderMap, base: &HeaderMap, name: &str, with_etag: bool) -> Option<Result<Response<Body>, HeaderMap>> {
    let f = Web::get(name)?;
    let data = f.data.to_vec();
    let size = data.len();
    let mtime = f.metadata.last_modified().unwrap_or(0) as i64;
    let lm = chrono::DateTime::from_timestamp(mtime, 0).unwrap_or_default().format("%a, %d %b %Y %H:%M:%S GMT").to_string();
    let mut h = base.clone();
    h.insert("accept-ranges", HeaderValue::from_static("bytes"));
    h.insert("last-modified", HeaderValue::from_str(&lm).unwrap());
    let etag = format!("W/\"{:x}-{:x}\"", size, mtime * 1000);
    if with_etag {
        h.insert("etag", HeaderValue::from_str(&etag).unwrap());
    }
    if fresh(req_h, if with_etag { Some(&etag) } else { None }, Some(&lm)) {
        return Some(Ok(finish(Response::builder().status(304).body(Body::empty()).unwrap(), h)));
    }
    h.insert("content-type", HeaderValue::from_static(mime(name)));
    let mut status = 200;
    let mut body = data;
    if let Some(range) = header(req_h, "range") {
        let if_range_ok = match header(req_h, "if-range") {
            None => true,
            Some(ir) if ir.contains('"') => with_etag && ir == etag,
            Some(ir) => ir == lm,
        };
        if if_range_ok {
            match parse_range(Some(range), size) {
                Ranged::Full => {}
                Ranged::Unsatisfiable => {
                    h.insert("content-range", HeaderValue::from_str(&format!("bytes */{size}")).unwrap());
                    h.remove("content-type");
                    h.remove("accept-ranges");
                    h.remove("last-modified");
                    h.remove("etag");
                    return Some(Err(h));
                }
                Ranged::Part(s, e) => {
                    status = 206;
                    h.insert("content-range", HeaderValue::from_str(&format!("bytes {s}-{e}/{size}")).unwrap());
                    body = body[s..=e].to_vec();
                }
            }
        }
    }
    h.insert("content-length", HeaderValue::from(body.len()));
    Some(Ok(finish(Response::builder().status(status).body(Body::from(body)).unwrap(), h)))
}

/// express.json({ limit: '32kb' }) — Ok(None) 이면 본문 없음({}).
async fn parse_body(req_h: &HeaderMap, body: Body) -> Result<Value, ()> {
    let ctype = header(req_h, "content-type").unwrap_or_default();
    let mut parts = ctype.split(';');
    let media = parts.next().unwrap_or("").trim().to_ascii_lowercase();
    let has_body = req_h.contains_key("transfer-encoding") || header(req_h, "content-length").map(|l| l.trim().parse::<f64>().is_ok()).unwrap_or(false);
    if media != "application/json" || !has_body {
        return Ok(json!({}));
    }
    for p in parts {
        if let Some((k, v)) = p.split_once('=') {
            if k.trim().eq_ignore_ascii_case("charset") {
                let v = v.trim().trim_matches('"').to_ascii_lowercase();
                if !v.starts_with("utf-") {
                    return Err(());
                }
            }
        }
    }
    if let Some(enc) = header(req_h, "content-encoding") {
        if !enc.trim().eq_ignore_ascii_case("identity") {
            return Err(());
        }
    }
    if let Some(len) = header(req_h, "content-length").and_then(|l| l.trim().parse::<u64>().ok()) {
        if len > 32 * 1024 {
            return Err(());
        }
    }
    let bytes = axum::body::to_bytes(body, 32 * 1024).await.map_err(|_| ())?;
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    let first = bytes.iter().find(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r'));
    if !matches!(first, Some(b'{') | Some(b'[')) {
        return Err(());
    }
    serde_json::from_slice(&bytes).map_err(|_| ())
}

fn pct_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if i + 2 >= b.len() {
                return None;
            }
            let h = std::str::from_utf8(&b[i + 1..i + 3]).ok()?;
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Express 기본 query parser(qs) 의 단순판: 문자열 값만 문자열로, 중복·괄호 키는 문자열이 아닌 값으로.
fn parse_query(q: Option<&str>) -> Value {
    let mut m = Map::new();
    let Some(q) = q else { return Value::Object(m) };
    let dec = |s: &str| {
        let s = s.replace('+', " ");
        pct_decode(&s).unwrap_or(s)
    };
    for pair in q.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.find("]=").map(|i| i + 1).or_else(|| pair.find('=')) {
            Some(i) => (&pair[..i], &pair[i + 1..]),
            None => (pair, ""),
        };
        let k = dec(k);
        let v = dec(v);
        if k.is_empty() {
            continue;
        }
        let (base, bracket) = match k.find('[') {
            Some(i) if i > 0 && k[i..].contains(']') => (k[..i].to_string(), true),
            _ => (k.clone(), false),
        };
        if bracket {
            m.insert(base, json!({ "_": v }));
            continue;
        }
        match m.get_mut(&base) {
            Some(Value::Array(a)) => a.push(json!(v)),
            Some(existing) => {
                let prev = existing.clone();
                *existing = json!([prev, v]);
            }
            None => {
                m.insert(base, json!(v));
            }
        }
    }
    Value::Object(m)
}

pub async fn handle(svc: Arc<Service>, req: Request<Body>) -> Response<Body> {
    let (parts, body) = req.into_parts();
    let req_h = parts.headers;
    let method = parts.method;
    let port = svc.port.load(Ordering::SeqCst);
    let host = req_h.get("host").map(|h| String::from_utf8_lossy(h.as_bytes()).into_owned());
    let origin = header(&req_h, "origin");
    let empty = HeaderMap::new();
    let forbidden = || send(&req_h, &method, &empty, 403, "text/plain; charset=utf-8", b"Forbidden".to_vec());
    let allowed = [format!("127.0.0.1:{port}"), format!("localhost:{port}")];
    let Some(host) = host.filter(|h| allowed.contains(h)) else { return forbidden() };
    let expect_origin = format!("http://{host}");
    if origin.as_deref().map(|o| !o.is_empty() && o != expect_origin).unwrap_or(false) {
        return forbidden();
    }
    if method != Method::GET && origin.as_deref() != Some(expect_origin.as_str()) {
        return forbidden();
    }
    let mut base = HeaderMap::new();
    security_headers(&mut base);
    let raw_path = parts.uri.path().to_string();
    let lower = raw_path.to_ascii_lowercase();
    let route = if lower.len() > 1 && lower.ends_with('/') { &lower[..lower.len() - 1] } else { lower.as_str() };
    let get = method == Method::GET || method == Method::HEAD;
    let post = method == Method::POST;
    // 다른 OS 계정 차단(session.rs): /api/* 는 이 계정의 세션 쿠키 또는 열쇠 헤더가 있어야 한다.
    // Host·Origin 검사 다음, 본문을 읽기 전에 거른다. /api/status 만 세션 없이 최소 응답.
    let authed = svc.auth.check_now(header(&req_h, "cookie").as_deref(), header(&req_h, session::KEY_HEADER).as_deref());
    let is_api = route == "/api" || route.starts_with("/api/");
    if is_api && !authed && !(route == "/api/status" && get) {
        return json_resp(&req_h, &method, &base, 401, &json!({ "error": session::AUTH_REQUIRED }));
    }
    if route == "/launch" && get {
        let q = parse_query(parts.uri.query());
        let sid = q.get("t").and_then(|t| t.as_str()).and_then(|t| svc.auth.redeem_now(t));
        return match sid {
            Some(sid) => {
                let mut h = base.clone();
                h.insert("location", HeaderValue::from_static("/"));
                h.insert("set-cookie", HeaderValue::from_str(&session::set_cookie_value(&sid)).unwrap());
                h.insert("content-length", HeaderValue::from(0));
                finish(Response::builder().status(303).body(Body::empty()).unwrap(), h)
            }
            None => send(&req_h, &method, &base, 401, "text/plain; charset=utf-8", session::LAUNCH_INVALID.as_bytes().to_vec()),
        };
    }
    let err400 = |e: AppError| json_resp(&req_h, &method, &base, 400, &json!({ "error": e.public() }));
    let body = match parse_body(&req_h, body).await {
        Ok(b) => b,
        Err(()) => return err400(AppError::Other),
    };
    let ok = |v: Value| json_resp(&req_h, &method, &base, 200, &v);

    match (route, get, post) {
        // 세션 없는 상태 확인: 실행 중인지·설정됐는지만(설치 스크립트 기동 대기·중복 실행 판별용). 경로·기관·기기는 주지 않는다.
        ("/api/status", true, _) if !authed => ok(json!({ "configured": svc.config().is_some(), "authenticated": false, "devices": [] })),
        ("/api/status", true, _) => match svc.status() {
            Ok(v) => ok(v),
            Err(e) => err400(e),
        },
        ("/api/view", true, _) => match svc.view(&parse_query(parts.uri.query())) {
            Ok(v) => ok(v),
            Err(e) => err400(e),
        },
        ("/api/setup" | "/api/devices" | "/api/devices/revoke" | "/api/backup", _, true) => {
            let _g = svc.config_lock.lock().await;
            let r = match route {
                "/api/setup" => svc.setup(&body).await,
                "/api/devices" => svc.add_device(&body).await,
                "/api/devices/revoke" => svc.revoke_device(&body).await,
                _ => svc.make_backup().await,
            };
            match r {
                Ok(v) => ok(v),
                Err(e) => err400(e),
            }
        }
        ("/", true, _) if raw_path == "/" => match send_file(&req_h, &base, "local.html", true) {
            Some(Ok(r)) => r,
            Some(Err(h)) => json_resp(&req_h, &method, &h, 500, &json!({ "error": SCREEN_MISSING })),
            None => json_resp(&req_h, &method, &base, 500, &json!({ "error": SCREEN_MISSING })),
        },
        _ if lower == "/assets" || lower.starts_with("/assets/") => {
            if !get {
                return not_found(&base, &method, &raw_path);
            }
            let rest = &raw_path[7..];
            if rest.is_empty() {
                // serve-static: 마운트 위치는 / 를 붙여 돌려보낸다.
                let loc = format!("{}/", encode_url(&raw_path));
                let loc_q = match parts.uri.query() {
                    Some(q) => format!("{loc}?{q}"),
                    None => loc.clone(),
                };
                let body = html_doc("Redirecting", &format!("Redirecting to {}", escape_html(&loc_q)));
                let mut h = base.clone();
                h.insert("content-security-policy", HeaderValue::from_static("default-src 'none'"));
                h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
                h.insert("content-type", HeaderValue::from_static("text/html; charset=UTF-8"));
                h.insert("content-length", HeaderValue::from(body.len()));
                h.insert("location", HeaderValue::from_str(&loc_q).unwrap_or(HeaderValue::from_static("/assets/")));
                return finish(Response::builder().status(301).body(Body::from(body)).unwrap(), h);
            }
            let Some(decoded) = pct_decode(rest) else { return not_found(&base, &method, &raw_path) };
            if decoded.contains('\0') || decoded.ends_with('/') {
                return not_found(&base, &method, &raw_path);
            }
            let segs: Vec<&str> = decoded.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
            if segs.iter().any(|s| *s == ".." || s.starts_with('.')) || segs.is_empty() {
                return not_found(&base, &method, &raw_path);
            }
            let name = segs.join("/");
            match send_file(&req_h, &base, &name, false) {
                Some(Ok(r)) => r,
                Some(Err(h)) => not_found(&h, &method, &raw_path),
                None => not_found(&base, &method, &raw_path),
            }
        }
        _ => not_found(&base, &method, &raw_path),
    }
}


// ---------- 시작 ----------

/// 기본 브라우저로 주소를 연다(실패해도 무시).
pub fn open_browser(url: &str) {
    let mut cmd = if WIN {
        let mut c = std::process::Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", url]);
        c
    } else if cfg!(target_os = "macos") {
        let mut c = std::process::Command::new("open");
        c.arg(url);
        c
    } else {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(url);
        c
    };
    cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000 | 0x00000008); // CREATE_NO_WINDOW | DETACHED_PROCESS
    }
    let _ = cmd.spawn();
}

async fn is_ours(port_s: &str) -> bool {
    let Ok(client) = reqwest::Client::builder().no_proxy().timeout(Duration::from_millis(1500)).build() else { return false };
    let Ok(r) = client.get(format!("http://127.0.0.1:{port_s}/api/status")).send().await else { return false };
    if !r.status().is_success() {
        return false;
    }
    match r.json::<Value>().await {
        Ok(v) => matches!(v.get("configured"), Some(Value::Bool(_))),
        Err(_) => false,
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut int = signal(SignalKind::interrupt()).expect("signal");
        let mut term = signal(SignalKind::terminate()).expect("signal");
        let mut hup = signal(SignalKind::hangup()).expect("signal");
        tokio::select! { _ = int.recv() => {}, _ = term.recv() => {}, _ = hup.recv() => {} }
    }
    #[cfg(windows)]
    {
        use tokio::signal::windows::{ctrl_break, ctrl_c, ctrl_close};
        let mut c = ctrl_c().expect("signal");
        let mut b = ctrl_break().expect("signal");
        let mut x = ctrl_close().expect("signal");
        tokio::select! { _ = c.recv() => {}, _ = b.recv() => {}, _ = x.recv() => {} }
    }
}

/// startLocalService + 진입점. 종료 코드를 돌려준다.
pub async fn start(open_flag: bool) -> i32 {
    let port_env = std::env::var("TC_LOCAL_PORT").ok().filter(|s| !s.is_empty());
    let port_s = match &port_env {
        None => "8789".to_string(),
        Some(s) => match js_trim(s).parse::<f64>() {
            Ok(f) => js_num(f),
            Err(_) if js_trim(s).is_empty() => "0".into(),
            Err(_) => "NaN".into(),
        },
    };
    // 화면 주소는 127.0.0.1 로 고정한다. localhost 는 브라우저가 [::1] 을 먼저 시도하므로, 다른 OS 계정이 [::1]:<포트> 를
    // 선점하면 1회용 실행 토큰을 가로챌 수 있다(쿠키도 127.0.0.1 호스트에만 붙는다).
    let url = format!("http://127.0.0.1:{port_s}");
    let config_file = std::env::var("TC_LOCAL_CONFIG").ok().filter(|s| !s.is_empty()).unwrap_or_else(default_config_file);
    let already = |open_flag: bool| {
        println!("오늘의연결 로컬 DB가 이미 실행 중입니다. 화면 주소: {url}");
        if open_flag {
            // 실행 중인 서비스의 열쇠(같은 OS 계정만 읽을 수 있다)로 1회용 실행 토큰을 만들어 연다.
            let key = session::read_key(&session::key_file_for(&config_file));
            open_browser(&session::launch_url(&url, key.as_deref()));
        }
        0
    };
    if is_ours(&port_s).await {
        return already(open_flag);
    }
    let svc = match Service::create(config_file.clone()) {
        Ok(s) => s,
        Err(_) => {
            eprintln!("로컬 DB를 열지 못했습니다. 설정·경로·실행 환경을 확인해 주세요.");
            return 1;
        }
    };
    let port: Option<u16> = port_s.parse().ok();
    let listener = match port {
        Some(p) => tokio::net::TcpListener::bind(("127.0.0.1", p)).await,
        None => Err(std::io::Error::other("bad port")),
    };
    let listener = match listener {
        Ok(l) => l,
        Err(e) => {
            svc.close().await;
            if e.kind() == std::io::ErrorKind::AddrInUse {
                if is_ours(&port_s).await {
                    return already(open_flag);
                }
                eprintln!("포트 {port_s}을(를) 다른 프로그램이 사용하고 있어 시작하지 못했습니다. 그 프로그램을 종료하거나 PC를 다시 시작한 뒤 다시 실행해 주세요.");
                return 1;
            }
            eprintln!("로컬 서비스를 시작하지 못했습니다. PC를 다시 시작한 뒤 다시 실행해 주세요.");
            return 1;
        }
    };
    let bound_port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    svc.port.store(bound_port, Ordering::SeqCst);
    let s2 = svc.clone();
    let app = axum::Router::new().fallback(move |req: Request<Body>| {
        let s = s2.clone();
        async move { handle(s, req).await }
    });
    // [::1]:<포트> 도 함께 잡아 다른 계정이 그 자리를 선점하지 못하게 한다(주소창에 localhost 를 직접 쳐도 이 서비스로 온다).
    // IPv6 가 없거나 이미 다른 프로그램이 잡았으면 안내만 남기고 계속한다 — 화면 주소는 127.0.0.1 이라 영향이 없다.
    let listener6 = match bind_ipv6(bound_port).await {
        Ok(l) => Some(l),
        Err(e) => {
            eprintln!("{}", ipv6_bind_message(&e, bound_port));
            None
        }
    };
    println!("로컬 DB 뷰어: {url}");
    if open_flag {
        open_browser(&session::launch_url(&url, Some(svc.auth.key())));
    }
    let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
    let serve = |l: tokio::net::TcpListener, app: axum::Router, mut rx: tokio::sync::watch::Receiver<bool>| {
        tokio::spawn(async move {
            let _ = axum::serve(l, app)
                .with_graceful_shutdown(async move {
                    let _ = rx.wait_for(|v| *v).await;
                })
                .await;
        })
    };
    let server6 = listener6.map(|l| serve(l, app.clone(), stop_rx.clone()));
    let server = serve(listener, app, stop_rx);
    shutdown_signal().await;
    svc.close().await;
    let _ = stop_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_millis(1500), async move {
        let _ = server.await;
        if let Some(s) = server6 {
            let _ = s.await;
        }
    })
    .await;
    0
}

/// [::1]:<포트> 를 잡는다(127.0.0.1 리스너와 별개. 특정 루프백 주소라 IPv4 와 겹치지 않는다).
async fn bind_ipv6(port: u16) -> std::io::Result<tokio::net::TcpListener> {
    tokio::net::TcpListener::bind((std::net::Ipv6Addr::LOCALHOST, port)).await
}

pub fn ipv6_bind_message(e: &std::io::Error, port: u16) -> String {
    if e.kind() == std::io::ErrorKind::AddrInUse {
        format!("[주의] [::1]:{port} 를 다른 프로그램이 사용하고 있습니다. 화면은 바로가기(127.0.0.1 주소)로만 여세요.")
    } else {
        format!("[안내] 이 PC 에서 [::1]:{port} 를 열 수 없어 127.0.0.1 로만 서비스합니다.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn err(raw: i32) -> std::io::Error {
        std::io::Error::from_raw_os_error(raw)
    }

    // [::1] 선점 토큰 탈취 재발 방지: 서비스가 [::1]:<포트> 를 잡으면 다른 프로그램은 같은 자리를 못 잡는다.
    #[tokio::test]
    async fn ipv6_listener_blocks_squatter_and_messages() {
        let Ok(l) = bind_ipv6(0).await else { return }; // IPv6 루프백 없는 환경
        let port = l.local_addr().unwrap().port();
        let e = std::net::TcpListener::bind((std::net::Ipv6Addr::LOCALHOST, port)).unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::AddrInUse);
        assert_eq!(ipv6_bind_message(&e, port), format!("[주의] [::1]:{port} 를 다른 프로그램이 사용하고 있습니다. 화면은 바로가기(127.0.0.1 주소)로만 여세요."));
        let other = std::io::Error::new(std::io::ErrorKind::AddrNotAvailable, "x");
        assert_eq!(ipv6_bind_message(&other, port), format!("[안내] 이 PC 에서 [::1]:{port} 를 열 수 없어 127.0.0.1 로만 서비스합니다."));
        // 127.0.0.1 같은 포트와는 겹치지 않는다.
        drop(std::net::TcpListener::bind(("127.0.0.1", port)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rename_retry_semantics() {
        // agent/test/local-first-windows.test.mjs D5 이식: EPERM·EBUSY·EACCES 는 재시도, 그 밖은 즉시.
        for code in [1, 16, 13] {
            let mut calls = 0;
            rename_with_retry(
                || {
                    calls += 1;
                    if calls < 3 {
                        Err(err(code))
                    } else {
                        Ok(())
                    }
                },
                &[1, 1, 1],
            )
            .await
            .unwrap();
            assert_eq!(calls, 3);
        }
        let mut calls = 0;
        let r = rename_with_retry(
            || {
                calls += 1;
                Err(err(16))
            },
            &[1, 1],
        )
        .await;
        assert_eq!(r.unwrap_err().raw_os_error(), Some(16));
        assert_eq!(calls, 3);
        let mut calls = 0;
        let r = rename_with_retry(
            || {
                calls += 1;
                Err(err(2))
            },
            &[1, 1],
        )
        .await;
        assert_eq!(r.unwrap_err().raw_os_error(), Some(2));
        assert_eq!(calls, 1);
    }

    async fn call(svc: &Arc<Service>, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, HeaderMap, String) {
        let mut b = Request::builder().method(method).uri(path);
        if !body.is_empty() {
            b = b.header("content-length", body.len());
        }
        for (k, v) in headers {
            b = b.header(*k, *v);
        }
        let r = handle(svc.clone(), b.body(Body::from(body.to_string())).unwrap()).await;
        let status = r.status().as_u16();
        let h = r.headers().clone();
        let bytes = axum::body::to_bytes(r.into_body(), usize::MAX).await.unwrap();
        (status, h, String::from_utf8_lossy(&bytes).into_owned())
    }

    /// Host·Origin 검사와 라우팅(service.mjs 미들웨어) — 실제 소켓 없이 처리기를 직접 부른다.
    /// 세션 검사(session.rs)를 통과하도록 같은 계정의 열쇠 헤더를 붙인다.
    #[tokio::test(flavor = "multi_thread")]
    async fn route_auth() {
        let dir = std::env::temp_dir().join(format!("tc-route-{}", id()));
        let svc = Service::create(dir.join("settings.json").to_string_lossy().into_owned()).unwrap();
        svc.port.store(18999, Ordering::SeqCst);
        let key = svc.auth.key().to_string();
        let k = (session::KEY_HEADER, key.as_str());
        let host = ("host", "localhost:18999");
        let origin = ("origin", "http://localhost:18999");
        let json_ct = ("content-type", "application/json");
        // 허용 Host 의 GET 은 보안 헤더와 함께 200.
        let (st, h, body) = call(&svc, "GET", "/api/status", &[host, k], "").await;
        assert_eq!(st, 200);
        assert_eq!(h["cache-control"], "no-store");
        assert_eq!(h["content-security-policy"], CSP);
        assert_eq!(body, r#"{"configured":false,"online":false,"error":null,"backup":{"at":null,"error":null},"webUrl":null,"permissionWarning":null,"devices":[]}"#);
        // 대소문자·끝 슬래시 무시(Express 기본).
        assert_eq!(call(&svc, "GET", "/API/Status/", &[host, k], "").await.0, 200);
        // 다른 Host·포트 → 403 Forbidden(보안 헤더 없음).
        let (st, h, body) = call(&svc, "GET", "/api/status", &[("host", "evil.example:18999"), k], "").await;
        assert_eq!((st, body.as_str()), (403, "Forbidden"));
        assert!(h.get("cache-control").is_none());
        assert_eq!(call(&svc, "GET", "/api/status", &[("host", "127.0.0.1:18998"), k], "").await.0, 403);
        assert_eq!(call(&svc, "GET", "/api/status", &[k], "").await.0, 403);
        // GET 이라도 다른 Origin 이면 403. 빈 Origin 은 GET 에서만 통과.
        assert_eq!(call(&svc, "GET", "/api/status", &[host, k, ("origin", "http://evil.example")], "").await.0, 403);
        assert_eq!(call(&svc, "GET", "/api/status", &[host, k, ("origin", "")], "").await.0, 200);
        // GET 외에는 같은 Origin 이 꼭 있어야 한다(HEAD 포함).
        assert_eq!(call(&svc, "POST", "/api/setup", &[host, k, json_ct], "{}").await.0, 403);
        assert_eq!(call(&svc, "HEAD", "/api/status", &[host, k], "").await.0, 403);
        assert_eq!(call(&svc, "POST", "/api/setup", &[host, k, ("origin", "http://127.0.0.1:18999"), json_ct], "{}").await.0, 403);
        // 같은 Origin 이면 처리기까지 간다.
        let (st, _, body) = call(&svc, "POST", "/api/setup", &[host, k, origin, json_ct], "{}").await;
        assert_eq!((st, body.as_str()), (400, r#"{"error":"기관코드와 중계 연결키를 확인해 주세요."}"#));
        let (st, _, body) = call(&svc, "POST", "/api/setup", &[host, k, origin, json_ct], "{bad").await;
        assert_eq!((st, body.as_str()), (400, r#"{"error":"설정·경로·입력값을 확인해 주세요."}"#));
        let big = format!("{{\"a\":\"{}\"}}", "x".repeat(40000));
        assert_eq!(call(&svc, "POST", "/api/setup", &[host, k, origin, json_ct], &big).await.0, 400);
        // 없는 경로·GET 전용 경로에 POST → Express 404 문서.
        let (st, h, body) = call(&svc, "POST", "/api/status", &[host, k, origin], "").await;
        assert_eq!(st, 404);
        assert_eq!(h["content-security-policy"], "default-src 'none'");
        assert!(body.contains("<pre>Cannot POST /api/status</pre>"));
        assert_eq!(call(&svc, "GET", "/api/view", &[host, k], "").await.2, r#"{"error":"기관 설정이 필요합니다."}"#);
        // 화면 파일(자료 없음)은 세션 없이도 열린다.
        let (st, h, body) = call(&svc, "GET", "/", &[host], "").await;
        assert_eq!(st, 200);
        assert_eq!(h["content-type"], "text/html; charset=UTF-8");
        assert!(body.contains("<html"));
        assert_eq!(call(&svc, "GET", "/assets/style.css", &[host], "").await.0, 200);
        assert_eq!(call(&svc, "GET", "/assets/%EC%82%AC%EC%9A%A9%EB%A7%A4%EB%89%B4%EC%96%BC.txt", &[host], "").await.0, 200);
        assert_eq!(call(&svc, "GET", "/assets/../Cargo.toml", &[host], "").await.0, 404);
        assert_eq!(call(&svc, "GET", "/assets", &[host], "").await.0, 301);
        assert_eq!(call(&svc, "GET", "/assets/", &[host], "").await.0, 404);
        svc.close().await;
        std::fs::remove_dir_all(dir).ok();
    }

    /// 다른 OS 계정 차단: 열쇠 파일을 읽지 못하는 클라이언트(= 같은 PC 의 다른 Windows 계정)를 흉내 낸다.
    /// 세션 없음·지어낸 쿠키·틀린 열쇠·다른 서비스 열쇠로 만든 토큰은 모두 401, 실행 토큰은 1회용.
    #[tokio::test(flavor = "multi_thread")]
    async fn other_os_user_rejected() {
        let dir = std::env::temp_dir().join(format!("tc-sess-route-{}", id()));
        let cfg = dir.join("settings.json").to_string_lossy().into_owned();
        let svc = Service::create(cfg.clone()).unwrap();
        svc.port.store(18998, Ordering::SeqCst);
        let host = ("host", "localhost:18998");
        let origin = ("origin", "http://localhost:18998");
        let json_ct = ("content-type", "application/json");
        let sensitive: [(&str, &str, &str); 7] = [
            ("GET", "/api/view", ""),
            ("GET", "/api/view?action=roster.read&program=p1&session=s1", ""),
            ("POST", "/api/setup", "{}"),
            ("POST", "/api/devices", r#"{"role":"admin"}"#),
            ("POST", "/api/devices/revoke", r#"{"id":"x"}"#),
            ("POST", "/api/backup", "{}"),
            ("GET", "/api/nope", ""),
        ];
        let other_key = session::write_new_key(&dir.join("other").join("k").to_string_lossy()).unwrap().0;
        let forged_cookie = format!("{}=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session::COOKIE);
        let wrong_key = other_key.clone();
        let creds: [Vec<(&str, &str)>; 3] = [vec![], vec![("cookie", forged_cookie.as_str())], vec![(session::KEY_HEADER, wrong_key.as_str())]];
        for c in &creds {
            for (m, p, b) in sensitive {
                let mut h = vec![host, json_ct];
                if m == "POST" {
                    h.push(origin);
                }
                h.extend(c.iter().copied());
                let (st, _, body) = call(&svc, m, p, &h, b).await;
                assert_eq!(st, 401, "{m} {p} {c:?} 는 거절되어야 한다");
                assert_eq!(body, format!(r#"{{"error":"{}"}}"#, session::AUTH_REQUIRED));
            }
            // 세션 없는 /api/status 는 경로·기관·기기 없이 최소 응답만.
            let mut h = vec![host];
            h.extend(c.iter().copied());
            let (st, _, body) = call(&svc, "GET", "/api/status", &h, "").await;
            assert_eq!((st, body.as_str()), (200, r#"{"configured":false,"authenticated":false,"devices":[]}"#));
        }
        // 기기 승인이 실제로 일어나지 않았다(설정 파일 없음).
        assert!(!std::path::Path::new(&cfg).exists());
        // 다른 서비스(다른 계정) 열쇠로 만든 실행 토큰 → 401, 쿠키 없음.
        let forged = session::mint_launch_token(&other_key, chrono::Utc::now().timestamp_millis());
        let (st, h, body) = call(&svc, "GET", &format!("/launch?t={forged}"), &[host], "").await;
        assert_eq!((st, body.as_str()), (401, session::LAUNCH_INVALID));
        assert!(h.get("set-cookie").is_none());
        assert_eq!(call(&svc, "GET", "/launch", &[host], "").await.0, 401);
        // 소유자: 열쇠 파일을 읽어 만든 토큰 → 303 + HttpOnly·SameSite=Strict 쿠키.
        let key = session::read_key(&session::key_file_for(&cfg)).unwrap();
        let url = session::launch_url("http://localhost:18998", Some(&key));
        let path = url.strip_prefix("http://localhost:18998").unwrap().to_string();
        let (st, h, _) = call(&svc, "GET", &path, &[host], "").await;
        assert_eq!(st, 303);
        assert_eq!(h["location"], "/");
        let set = h["set-cookie"].to_str().unwrap().to_string();
        assert!(set.contains("HttpOnly") && set.contains("SameSite=Strict") && set.contains("Path=/"));
        let cookie = set.split(';').next().unwrap().to_string();
        // 같은 토큰을 다시 쓰면(가로챈 주소 재사용) 401.
        let (st, h, _) = call(&svc, "GET", &path, &[host], "").await;
        assert_eq!(st, 401);
        assert!(h.get("set-cookie").is_none());
        // 다른 Host 로는 실행 토큰도 못 쓴다.
        assert_eq!(call(&svc, "GET", &path, &[("host", "evil.example:18998")], "").await.0, 403);
        // 세션이 있으면 기존 동작 그대로.
        let ck = ("cookie", cookie.as_str());
        let (st, _, body) = call(&svc, "GET", "/api/status", &[host, ck], "").await;
        assert_eq!(st, 200);
        assert!(body.contains(r#""online":false"#) && body.contains(r#""permissionWarning""#));
        assert_eq!(call(&svc, "GET", "/api/view", &[host, ck], "").await.2, r#"{"error":"기관 설정이 필요합니다."}"#);
        let (st, _, body) = call(&svc, "POST", "/api/setup", &[host, origin, json_ct, ck], "{}").await;
        assert_eq!((st, body.as_str()), (400, r#"{"error":"기관코드와 중계 연결키를 확인해 주세요."}"#));
        let (st, _, body) = call(&svc, "POST", "/api/devices", &[host, origin, json_ct, ck], r#"{"role":"admin"}"#).await;
        assert_eq!((st, body.as_str()), (400, r#"{"error":"기관을 먼저 연결해 주세요."}"#));
        // 세션이 있어도 Host·Origin 검사는 그대로.
        assert_eq!(call(&svc, "POST", "/api/setup", &[host, json_ct, ck], "{}").await.0, 403);
        svc.close().await;
        // 서비스를 다시 켜면 열쇠가 바뀌어 이전 쿠키는 무효.
        let svc2 = Service::create(cfg.clone()).unwrap();
        svc2.port.store(18998, Ordering::SeqCst);
        assert_eq!(call(&svc2, "GET", "/api/view", &[host, ck], "").await.0, 401);
        svc2.close().await;
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn query_parsing() {
        let q = parse_query(Some("action=roster.read&program=P%201&x=1&x=2&a[b]=c&s=a+b"));
        assert_eq!(q["action"], "roster.read");
        assert_eq!(q["program"], "P 1");
        assert!(q["x"].is_array());
        assert!(!q["a"].is_string());
        assert_eq!(q["s"], "a b");
    }

    #[test]
    fn not_found_body_matches_express() {
        let r = not_found(&HeaderMap::new(), &Method::GET, "/x");
        assert_eq!(r.headers()["content-length"], "140");
    }

    #[test]
    fn ranges() {
        assert!(matches!(parse_range(Some("bytes=0-3".into()), 300), Ranged::Part(0, 3)));
        assert!(matches!(parse_range(Some("bytes=-10".into()), 300), Ranged::Part(290, 299)));
        assert!(matches!(parse_range(Some("bytes=400-".into()), 300), Ranged::Unsatisfiable));
        assert!(matches!(parse_range(Some("bytes=0-1,5-6".into()), 300), Ranged::Full));
    }
}
