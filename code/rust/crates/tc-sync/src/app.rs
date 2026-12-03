//! index.mjs 의 server 모드 본체 — 상태, 단독실행, 한번(동기화), 자동점검, 규칙받기, 예약.
use crate::auto::{self, Rt};
use crate::config;
use crate::js::{self};
use crate::log;
use crate::server;
use crate::sync;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

pub struct App {
    pub conf: std::sync::RwLock<Value>,
    pub conf_file: PathBuf,
    pub rt: std::sync::Mutex<Rt>,
    /// 단독실행 — 설정 변경·예약 작업·화면 작업이 같은 파일을 동시에 고치지 않게
    pub op: tokio::sync::Mutex<()>,
}

pub type AppRef = Arc<App>;

impl App {
    pub fn new(conf: Value, conf_file: PathBuf) -> AppRef {
        Arc::new(App {
            conf: std::sync::RwLock::new(conf),
            conf_file,
            rt: std::sync::Mutex::new(Rt { started: js::now_iso(), error: Value::Null, auto: Value::Null, rule: Value::Null, last: None }),
            op: tokio::sync::Mutex::new(()),
        })
    }
    pub fn conf(&self) -> Value { self.conf.read().unwrap().clone() }
    pub fn set_conf(&self, v: Value) { *self.conf.write().unwrap() = v; }
    pub fn rt(&self) -> Rt { self.rt.lock().unwrap().clone() }
    pub fn port_value(&self) -> Value {
        let c = self.conf();
        js::path(&c, &["화면", "포트"]).filter(|v| js::truthy(v)).cloned().unwrap_or(json!(8788))
    }
}

/// 규칙받기 — 서버 발송 규칙을 설정에 반영
pub async fn fetch_rules(app: &App) {
    let conf = app.conf();
    match server::policy(&conf).await {
        Ok(p) => {
            let mut ch: Vec<(String, Value)> = Vec::new();
            let a = p.get("자동발송").cloned().unwrap_or(Value::Null);
            if let Some(v @ Value::Bool(_)) = a.get("사용") { ch.push(("문자.자동발송.사용".into(), v.clone())); }
            if let Some(v) = a.get("지연분").filter(|v| js::is_integer(v)) { ch.push(("문자.자동발송.지연분".into(), v.clone())); }
            if let Some(v) = a.get("하루최대").filter(|v| js::is_integer(v)) { ch.push(("문자.자동발송.하루최대".into(), v.clone())); }
            let q = p.get("발송금지시간").cloned().unwrap_or(Value::Null);
            if let Some(v) = q.get("시작").filter(|v| js::is_integer(v)) { ch.push(("문자.발송금지시간.시작".into(), v.clone())); }
            if let Some(v) = q.get("끝").filter(|v| js::is_integer(v)) { ch.push(("문자.발송금지시간.끝".into(), v.clone())); }
            if let Some(Value::String(s)) = p.get("기본문구") { if !s.trim().is_empty() { ch.push(("문자.기본문구".into(), json!(s))); } }
            let mut c = app.conf();
            match config::change(&mut c, &ch, &app.conf_file) {
                Ok(applied) => {
                    app.set_conf(c);
                    app.rt.lock().unwrap().rule = json!({"받음": true, "시각": js::now_iso(), "적용수": applied.len()});
                    if !applied.is_empty() { log::log(&format!("[{}] 발송 규칙 {}개 반영", js::ko_locale_string(), applied.len())); }
                }
                Err(e) => rule_fail(app, &e.to_string()),
            }
        }
        Err(e) => rule_fail(app, &e.to_string()),
    }
}

fn rule_fail(app: &App, msg: &str) {
    app.rt.lock().unwrap().rule = json!({"받음": false, "시각": js::now_iso(), "오류": msg});
    log::warn(&format!("[{}] 발송 규칙을 받지 못했습니다(옛 규칙으로 계속): {}", js::ko_locale_string(), msg));
}

/// 한번 — 단독실행 안에서 부른다(op 잠금을 이미 쥔 상태).
pub async fn once_locked(app: &App, full: bool) -> anyhow::Result<()> {
    if !config::ready(&app.conf()) { anyhow::bail!("기관 연결을 먼저 완료해 주세요."); }
    let r: anyhow::Result<Value> = async {
        fetch_rules(app).await;
        let conf = app.conf();
        let dev = auto::device_status(&conf, &app.rt()).await;
        sync::run(&conf, full, Some(dev)).await
    }.await;
    match r {
        Ok(v) => {
            {
                let mut rt = app.rt.lock().unwrap();
                rt.last = Some(v.clone());
                rt.error = Value::Null;
            }
            log::log(&format!("[{}] 동기화 완료 — 출결 {}줄 · 오늘 발송 후보 {}명", js::ko_locale_string(), js::to_str(&v["건수"]), js::to_str(&v["후보수"])));
            if let Some(Value::Array(u)) = v.get("미상") {
                if !u.is_empty() {
                    let ex: Vec<String> = u.iter().take(5).map(|x| if x.is_null() { String::new() } else { js::to_str(x) }).collect();
                    log::warn(&format!("  ⚠ 명부에 없는 회원번호 {}건: {}", u.len(), ex.join(", ")));
                }
            }
            Ok(())
        }
        Err(e) => {
            let msg = crate::store::err_message(&e);
            app.rt.lock().unwrap().error = json!({"메시지": msg, "시각": js::now_iso()});
            log::error(&format!("[{}] 동기화 실패 — {}", js::ko_locale_string(), msg));
            Err(anyhow::anyhow!(msg))
        }
    }
}

pub async fn once(app: &App, full: bool) -> anyhow::Result<()> {
    let _g = app.op.lock().await;
    once_locked(app, full).await
}

/// 자동점검 — 단독실행 안에서
pub async fn auto_check_locked(app: &App) {
    let conf = app.conf();
    match auto::run(&conf, &app.rt()).await {
        Ok(mut r) => {
            r.insert("시각".into(), json!(js::now_iso()));
            let sent = r.get("보낸수").and_then(|v| v.as_u64()).unwrap_or(0);
            if sent > 0 { log::log(&format!("[{}] 자동발송 {}건 ({})", js::ko_locale_string(), sent, r.get("결과").map(js::to_str).unwrap_or_else(|| "undefined".into()))); }
            if let Some(Value::Array(ex)) = r.get("서버제외") {
                if !ex.is_empty() {
                    let mut why: Vec<String> = Vec::new();
                    for x in ex { let w = x.get("사유").filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_default(); if !w.is_empty() && !why.contains(&w) { why.push(w); } }
                    log::log(&format!("[{}] 서버가 발송 직전 확인으로 {}명을 제외: {}", js::ko_locale_string(), ex.len(), why.join(" · ")));
                }
            }
            app.rt.lock().unwrap().auto = Value::Object(r);
        }
        Err(e) => {
            let msg = crate::store::err_message(&e);
            app.rt.lock().unwrap().auto = json!({"돌았나": false, "보낸수": 0, "이유": msg, "시각": js::now_iso()});
            log::error(&format!("[{}] 자동발송 실패 — {}", js::ko_locale_string(), msg));
        }
    }
}

/// node-cron 식으로 예약(지역 시간). 식이 틀리면 Err.
pub fn schedule<F, Fut>(expr: &str, f: F) -> anyhow::Result<()>
where
    F: Fn() -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let cron = croner::parser::CronParser::builder().seconds(croner::parser::Seconds::Optional).build().parse(expr)
        .map_err(|e| anyhow::anyhow!("{} is a invalid expression! ({})", expr, e))?;
    tokio::spawn(async move {
        loop {
            let now = chrono::Local::now();
            let next = match cron.find_next_occurrence(&now, false) { Ok(n) => n, Err(_) => return };
            let wait = (next - chrono::Local::now()).to_std().unwrap_or_default();
            tokio::time::sleep(wait).await;
            // node-cron 은 작업 끝을 기다리지 않는다 — 겹침은 단독실행이 줄 세운다
            tokio::spawn(f());
        }
    });
    Ok(())
}
