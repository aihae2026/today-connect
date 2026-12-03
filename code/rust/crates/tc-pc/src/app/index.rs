//! PC 원본 프로그램 조립 (agent/src/pc/app/index.mjs). 업무 규칙은 여기 두지 않는다.
use super::config::{load_pc_config, PcConfig};
use super::lock::{acquire_lock, Lock};
use crate::analysis::AnalysisClient;
use crate::error::{PcError, Result};
use crate::js;
use crate::store::{load_or_create_backup_key, open_store, BackupManager, PcStore};
use crate::sync::{Hooks, SyncClient, SyncOptions};
use crate::{Clock, StoreHandle};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub type LogFn = Arc<dyn Fn(&str, &str) + Send + Sync>;
pub fn console_log() -> LogFn {
    Arc::new(|level: &str, msg: &str| if level == "log" { println!("{}", msg) } else { eprintln!("{}", msg) })
}

#[derive(Default, Clone)]
pub struct AnalysisState {
    pub last_error: Option<String>,
    pub last_at: Option<String>,
    pub running: bool,
}
#[derive(Default, Clone)]
pub struct Pending {
    pub plan: Option<Value>,
    pub summary: Option<Value>,
    pub created_at: Option<String>,
}

/// 준비 판정 {ready, reason, error?, bootstrapAt?}
pub fn readiness(conf: &PcConfig) -> Value {
    if !conf.missing.is_empty() || !conf.problems.is_empty() {
        return json!({ "ready": false, "reason": "config" });
    }
    if !Path::new(&conf.db).exists() {
        return json!({ "ready": false, "reason": "no-db" });
    }
    let st = match open_store(&conf.db, &conf.institution, true) {
        Ok(s) => s,
        Err(e) => return json!({ "ready": false, "reason": "store-error", "error": e.message, "code": if e.code.is_empty() { Value::Null } else { json!(e.code) } }),
    };
    match st.get_meta("bootstrap_at") {
        Ok(Some(at)) => json!({ "ready": true, "reason": null, "bootstrapAt": at }),
        _ => json!({ "ready": false, "reason": "not-bootstrapped" }),
    }
}

/// 준비된 앱의 몸통(화면·브릿지가 부른다).
pub struct Core {
    pub conf: PcConfig,
    pub store: StoreHandle,
    pub backup: BackupManager,
    pub sync: SyncClient,
    pub analysis_client: AnalysisClient,
    pub analysis_state: Mutex<AnalysisState>,
    pub pending: Mutex<Pending>,
    pub now: Clock,
    pub log: LogFn,
    pub permission_warning: Option<String>,
    analysis_tx: tokio::sync::mpsc::UnboundedSender<Value>,
    /// 화면 상태(/api/state) 전용 읽기 연결. 동기화 루프는 push·inbox·ack HTTP 동안 `store` 잠금을 쥐고 있어
    /// (JS 는 단일 스레드라 그동안에도 같은 연결로 바로 읽는다) 화면이 최대 20초 멈출 수 있었다.
    /// 커밋된 내용만 보는 별도 읽기 전용 연결로 네트워크 대기와 무관하게 읽는다. 열 수 없으면(:memory: 등) None → 기존 잠금으로.
    state_reader: Mutex<Option<Option<PcStore>>>,
}

impl Core {
    pub fn log(&self, level: &str, msg: &str) {
        (self.log)(level, msg)
    }
    /// 읽기 전용 연결로 f 를 부른다. 연결이 없으면(:memory:·열기 실패) None — 부른 쪽이 `store` 잠금으로 읽는다.
    pub fn with_state_reader<T>(&self, f: impl FnOnce(&PcStore) -> T) -> Option<T> {
        let mut g = self.state_reader.lock().unwrap();
        if g.is_none() {
            let db = &self.conf.db;
            *g = Some(if db.is_empty() || db == ":memory:" { None } else { open_store(db, &self.conf.institution, true).ok() });
        }
        g.as_ref().and_then(|o| o.as_ref()).map(f)
    }
    /// 읽기 연결을 닫는다(종료 시 — Windows 는 열린 핸들이 파일을 붙든다).
    pub fn close_state_reader(&self) {
        if let Some(Some(mut st)) = self.state_reader.lock().unwrap().take() {
            st.close();
        }
    }
    fn institution_name(&self) -> String {
        if self.conf.institution_name.is_empty() { self.conf.institution.clone() } else { self.conf.institution_name.clone() }
    }
    pub fn analysis_begin(&self) {
        self.analysis_state.lock().unwrap().running = true;
    }
    pub fn analysis_end(&self, r: &Result<Value>) {
        let mut s = self.analysis_state.lock().unwrap();
        s.running = false;
        s.last_at = Some(js::iso((self.now)()));
        s.last_error = match r {
            Ok(_) => None,
            Err(e) => Some(match &e.detail {
                Value::String(d) if !d.is_empty() => d.clone(),
                Value::Null => e.message.clone(),
                other if js::truthy(other) => js::to_js_string(other),
                _ => e.message.clone(),
            }),
        };
    }
    pub fn clear_plan(&self) {
        *self.pending.lock().unwrap() = Pending::default();
    }
    pub async fn sync_now(&self) -> Result<i64> {
        self.sync.sync_now().await
    }
    /// 부록 F folder-sync: 받은편지함 반영 → 파일 읽기 → 계획.
    pub async fn folder_sync(&self, scope: &str) -> Result<Value> {
        let mut st = self.store.lock().await;
        let mut push_warning: Option<String> = None;
        if let Err(e) = self.sync.push_locked(&mut st).await {
            push_warning = Some(e.message.clone());
            self.log("warn", &format!("[폴더 동기화] 서버 올림 실패(받기는 계속): {}", e.message));
        }
        self.sync.pull_locked(&mut st).await?;
        let now = (self.now)();
        let mut r = crate::excel::folder_sync(&mut st, Path::new(&self.conf.excel_directory), scope, now, &self.institution_name())?;
        if let Some(w) = push_warning {
            r["pushWarning"] = json!(w);
        }
        let ok = js::truthy(js::get(&r, "ok"));
        let has_plan = js::truthy(js::get(&r, "plan"));
        if ok && has_plan {
            *self.pending.lock().unwrap() = Pending { plan: Some(r["plan"].clone()), summary: r.get("summary").cloned(), created_at: Some(js::iso(now)) };
        } else if ok {
            self.clear_plan();
        }
        Ok(r)
    }
    pub async fn apply_plan(&self, plan_id: &str, delete_ids: &[String], choices: &Map<String, Value>, accept_file_as_truth: bool) -> Result<Value> {
        let mut st = self.store.lock().await;
        let plan = self.pending.lock().unwrap().plan.clone();
        let Some(plan) = plan else {
            return Err(PcError::new("NO_PLAN", "반영할 계획이 없습니다. [폴더 동기화]를 먼저 눌러 주세요.").with_status(409));
        };
        if plan.get("planId").and_then(|v| v.as_str()) != Some(plan_id) {
            return Err(PcError::new("PLAN_STALE", "화면의 계획이 바뀌었습니다. 다시 확인해 주세요.").with_status(409));
        }
        let r = crate::excel::apply_plan(&mut st, Path::new(&self.conf.excel_directory), &plan, delete_ids, choices, accept_file_as_truth, (self.now)(), &self.institution_name())?;
        if js::truthy(js::get(&r, "applied")) {
            if js::truthy(js::get(&r, "ok")) {
                self.clear_plan();
            }
            self.backup.schedule();
            if let Err(e) = self.sync.push_locked(&mut st).await {
                self.log("warn", &format!("[폴더 동기화] 서버 올림 실패(다음 동기화에서 다시): {}", e.message));
            }
        }
        Ok(r)
    }
    pub async fn regenerate(&self, scope: &str) -> Result<Value> {
        let mut st = self.store.lock().await;
        crate::excel::regenerate_files(&mut st, Path::new(&self.conf.excel_directory), scope, (self.now)(), &self.institution_name())
    }
    pub async fn submit_analysis(&self, month: Option<String>) -> Result<Value> {
        let mut st = self.store.lock().await;
        let today = js::kst_day((self.now)());
        self.analysis_begin();
        let name = if self.conf.institution_name.is_empty() { None } else { Some(self.conf.institution_name.as_str()) };
        let r = crate::analysis::submit_analysis(&mut st, &self.analysis_client, month.as_deref(), name, &today, None).await;
        self.analysis_end(&r);
        r
    }
    pub fn interventions(&self, st: &PcStore, q: &Value) -> Result<Value> {
        crate::sync::answer_intervention_query(st, q)
    }
    /// 부록 F /bridge/status 의 상태 칸.
    pub fn bridge_status(&self, st: &PcStore) -> Value {
        let s = self.sync.status(st);
        let latest = st.latest_backup().ok().flatten();
        let now = (self.now)();
        let last_poll = s.get("lastPollAt").and_then(|v| v.as_str()).map(|x| x.to_string());
        let window = if js::truthy(js::get(&s, "day")) { 90_000 } else { 360_000 };
        let recent = last_poll.as_deref().and_then(js::parse_ms).map(|t| now.timestamp_millis() - t <= window).unwrap_or(false);
        let backup_at = self.backup.state().at.map(Value::String).or_else(|| latest.and_then(|l| l.get("at").cloned())).unwrap_or(Value::Null);
        json!({
            "폴더": self.conf.excel_directory, "마지막동기화": s.get("lastPollAt").cloned().unwrap_or(Value::Null),
            "pendingPlan": self.pending.lock().unwrap().plan.is_some(), "lastBackupAt": backup_at,
            "lastAckSeq": s.get("cursor").and_then(|c| c.get("acked_seq")).cloned().unwrap_or(Value::Null),
            "serverConnected": !js::truthy(js::get(&s, "lastError")) && recent,
        })
    }
}

pub struct App {
    pub conf: PcConfig,
    pub lock: Lock,
    pub ready: Value,
    pub core: Option<Arc<Core>>,
    pub now: Clock,
    pub log: LogFn,
    pub exe: String,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    server: Mutex<Option<(tokio::sync::oneshot::Sender<()>, tokio::task::JoinHandle<()>)>>,
    stopped: AtomicBool,
    pub shutdown_tx: Mutex<Option<tokio::sync::mpsc::UnboundedSender<String>>>,
    pub bound_port: Mutex<Option<u16>>,
    /// 다른 OS 계정 차단용 화면 세션(session.rs). 잠금을 잡은 뒤 만든다 — 두 번째 실행이 돌고 있는 프로그램의 열쇠를 바꾸지 않게.
    pub auth: Arc<super::session::Auth>,
}

/// 준비가 끝난(ready) PC 앱에 붙일 일(자동 결석 문자 — tc-sync 의 pc_auto 가 준다). 돌려준 작업은 stop 때 먼저 멈춘다.
pub type ReadyHook = Arc<dyn Fn(Arc<Core>) -> Option<tokio::task::JoinHandle<()>> + Send + Sync>;

#[derive(Clone)]
pub struct StartOptions {
    pub config_file: PathBuf,
    pub conf: Option<PcConfig>,
    pub now: Clock,
    pub sync_options: SyncOptions,
    pub backup_debounce_ms: u64,
    pub listen: bool,
    pub log: LogFn,
    pub schedule_interval_ms: u64,
    pub schedule_initial_ms: u64,
    pub exe: String,
    pub on_ready: Option<ReadyHook>,
}
impl StartOptions {
    pub fn new(config_file: PathBuf) -> Self {
        StartOptions {
            config_file,
            conf: None,
            now: crate::system_clock(),
            sync_options: SyncOptions::default(),
            backup_debounce_ms: 2000,
            listen: true,
            log: console_log(),
            schedule_interval_ms: 3_600_000,
            schedule_initial_ms: 15_000,
            exe: std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default(),
            on_ready: None,
        }
    }
}

fn lock_file_of(conf: &PcConfig, config_file: &Path) -> PathBuf {
    if !conf.db.is_empty() {
        PathBuf::from(format!("{}.lock", conf.db))
    } else {
        let f = if conf.file.is_empty() { config_file.display().to_string() } else { conf.file.clone() };
        PathBuf::from(format!("{}.lock", f))
    }
}

pub async fn start_pc_app(o: StartOptions) -> Result<Arc<App>> {
    let mut conf = match o.conf.clone() {
        Some(c) => c,
        None => load_pc_config(&o.config_file, true)?,
    };
    let lock = acquire_lock(&lock_file_of(&conf, &o.config_file))?;
    let auth = match super::session::Auth::create(super::session::key_file_for(&o.config_file)) {
        Ok(a) => Arc::new(a),
        Err(e) => {
            lock.release();
            return Err(PcError::new("session", format!("화면 열쇠 파일을 만들지 못했습니다: {}", e)));
        }
    };
    if let Some(w) = &auth.warning {
        (o.log)("warn", &format!("  ⚠ {}", w));
    }
    let ready = readiness(&conf);
    let base = |conf: PcConfig, lock: Lock, ready: Value, core: Option<Arc<Core>>| App {
        conf,
        lock,
        ready,
        core,
        now: o.now.clone(),
        log: o.log.clone(),
        exe: o.exe.clone(),
        tasks: Mutex::new(vec![]),
        server: Mutex::new(None),
        stopped: AtomicBool::new(false),
        shutdown_tx: Mutex::new(None),
        bound_port: Mutex::new(None),
        auth: auth.clone(),
    };
    if !js::truthy(js::get(&ready, "ready")) {
        let app = Arc::new(base(conf, lock, ready, None));
        if o.listen {
            if let Err(e) = super::web::listen(app.clone()).await {
                app.lock.release();
                return Err(e);
            }
        }
        return Ok(app);
    }
    // ── 준비됨: 저장소 → 백업 → 동기화 → 분석 일꾼·일정 → 화면 ──
    let built = (|| -> Result<(PcStore, String)> {
        if conf.backup_key.is_empty() {
            let f = if conf.file.is_empty() { o.config_file.clone() } else { PathBuf::from(&conf.file) };
            conf.backup_key = load_or_create_backup_key(&f)?;
        }
        let st = open_store(&conf.db, &conf.institution, false)?;
        if let Some(w) = &st.permission_warning {
            (o.log)("warn", &format!("  ⚠ {}", w));
        }
        if let Some(id) = st.get_meta("pc_install_id")? {
            if id != conf.pc_install_id {
                return Err(PcError::new("install_mismatch", "원본 DB 의 설치 ID 와 설정의 pcInstallId 가 다릅니다. 이행 때 쓴 설정 파일로 실행해 주세요."));
            }
        }
        let latest = st.latest_backup()?.and_then(|r| r.get("at").and_then(|v| v.as_str()).map(|s| s.to_string()));
        Ok((st, latest.unwrap_or_default()))
    })();
    let (st, latest_at) = match built {
        Ok(x) => x,
        Err(e) => {
            lock.release();
            return Err(e);
        }
    };
    let permission_warning = st.permission_warning.clone();
    let store: StoreHandle = Arc::new(tokio::sync::Mutex::new(st));
    let backup = BackupManager::new(store.clone(), if latest_at.is_empty() { None } else { Some(latest_at) }, &conf.backup_directory, &conf.backup_key, o.backup_debounce_ms, o.now.clone());
    let (atx, mut arx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let hook_tx = atx.clone();
    let hooks = Hooks { on_analysis_request: Some(Arc::new(move |a: Value| { let _ = hook_tx.send(a); })) };
    let sync = match SyncClient::create(store.clone(), backup.clone(), &conf.server, &conf.sync_key, &conf.pc_install_id, o.now.clone(), o.sync_options.clone(), hooks) {
        Ok(s) => s,
        Err(e) => {
            backup.close();
            lock.release();
            return Err(e);
        }
    };
    sync.set_log(o.log.clone());
    let core = Arc::new(Core {
        analysis_client: AnalysisClient::new(&conf.server, &conf.sync_key, &conf.pc_install_id),
        conf: conf.clone(),
        store: store.clone(),
        backup: backup.clone(),
        sync: sync.clone(),
        analysis_state: Mutex::new(AnalysisState::default()),
        pending: Mutex::new(Pending::default()),
        now: o.now.clone(),
        log: o.log.clone(),
        permission_warning,
        analysis_tx: atx,
        state_reader: Mutex::new(None),
    });
    let app = Arc::new(base(conf, lock, ready, Some(core.clone())));
    // 분석 일꾼: 잠금 밖에서 큐를 비우며 잠금 뒤에 줄을 선다.
    let c2 = core.clone();
    let worker = tokio::spawn(async move {
        while let Some(a) = arx.recv().await {
            if a.get("__stop").is_some() {
                break;
            }
            let mut st = c2.store.lock().await;
            let today = js::kst_day((c2.now)());
            let ev = json!({ "kind": "analysis.request", "key": a.get("month").cloned().unwrap_or(Value::Null), "payload": a });
            c2.analysis_begin();
            let r = crate::analysis::on_analysis_request(&mut st, &c2.analysis_client, &ev, &today).await;
            c2.analysis_end(&r);
            if let Err(e) = r {
                c2.log("warn", &format!("[분석] 요청 처리 실패: {}", e.message));
            }
        }
    });
    sync.start();
    let c3 = core.clone();
    let (initial, interval) = (o.schedule_initial_ms, o.schedule_interval_ms);
    let schedule = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(initial)).await;
        loop {
            super::analysis_schedule::check_auto_analysis(&c3, 9).await;
            tokio::time::sleep(std::time::Duration::from_millis(interval)).await;
        }
    });
    app.tasks.lock().unwrap().extend([schedule, worker]);
    if let Some(h) = &o.on_ready {
        if let Some(t) = h(core.clone()) {
            app.tasks.lock().unwrap().push(t);
        }
    }
    if o.listen {
        if let Err(e) = super::web::listen(app.clone()).await {
            app.stop().await;
            return Err(e);
        }
    }
    Ok(app)
}

impl App {
    pub fn mode(&self) -> &'static str {
        if self.core.is_some() { "ready" } else { "setup" }
    }
    pub fn set_server(&self, tx: tokio::sync::oneshot::Sender<()>, h: tokio::task::JoinHandle<()>) {
        *self.server.lock().unwrap() = Some((tx, h));
    }
    /// 화면 닫기 → 일정 stop → 동기화 stop → 분석 일꾼 stop → 백업 flush → 백업 close → 저장소 close → 잠금 해제.
    pub async fn stop(&self) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        let srv = self.server.lock().unwrap().take();
        if let Some((tx, h)) = srv {
            let _ = tx.send(());
            let _ = tokio::time::timeout(std::time::Duration::from_secs(5), h).await;
        }
        let tasks: Vec<_> = self.tasks.lock().unwrap().drain(..).collect();
        if let Some(core) = &self.core {
            if let Some(t) = tasks.first() {
                t.abort(); // 일정
            }
            for t in tasks.iter().skip(2) {
                t.abort(); // on_ready 가 붙인 일(자동 결석 문자)
            }
            core.sync.stop().await;
            let _ = core.analysis_tx.send(json!({ "__stop": true }));
            if let Some(w) = tasks.get(1) {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(30), async {
                    while !w.is_finished() {
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    }
                })
                .await;
            }
            if let Some(Err(e)) = core.backup.flush().await {
                core.log("warn", &format!("[백업] 종료 전 백업 실패: {}", e.message));
            }
            core.backup.close();
            core.close_state_reader();
            core.store.lock().await.close();
        }
        for t in tasks {
            t.abort();
        }
        self.lock.release();
    }
}
