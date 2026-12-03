//! 동기화 루프 (agent/src/pc/sync/client.mjs).
//!  1. inbox?wait=20(주간) / wait=0 5분(야간) → 2. 사건 반영 → 3. 이관·조회 대행 → 4. 백업 → 5. markAcked → ack → 6. push.
//!  저장소를 만지는 일은 전부 저장소 잠금 안. 롱폴 대기 자체는 잠금 밖.

use super::apply::{answer_intervention_query, apply_events, decide_pending_delete, ApplyOut, Ctx};
use super::handover::resolve_unsynced;
use super::http::{is_ip_blocked, Api, Cancel};
use super::resolve::resolve_conflict_with_web as resolve_web_raw;
use super::retention::{check_retention, commit_retention, retention_blockers};
use super::{Hooks, SyncOptions};
use crate::error::{ErrKind, PcError, Result};
use crate::js;
use crate::store::{BackupManager, PcStore};
use crate::{Clock, StoreHandle};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>;
pub type LogFn = Arc<dyn Fn(&str, &str) + Send + Sync>;

pub const KIND_TO_SYNC: &[(&str, &str)] = &[
    ("attendance.set", "attendance"), ("attendance.clear", "attendance"), ("attendance.restore", "attendance"), ("pending.keep", "attendance"),
    ("roster.upsert", "enrollment"), ("roster.remove", "enrollment"), ("class.upsert", "class"), ("class.end", "class"), ("member.new", "member"),
];
fn sync_kind(kind: &str) -> Option<&'static str> {
    KIND_TO_SYNC.iter().find(|x| x.0 == kind).map(|x| x.1)
}

pub const IP_BLOCKED_TEXT: &str = "등록된 기관 WiFi 가 아닙니다 — 이 PC 를 기관 WiFi 에 연결하거나, 기관 관리자에게 웹 관리 › 보안 › [접속 IP 고정]에 지금 주소를 추가해 달라고 하세요. 미전송 내용은 이 PC 에 그대로 보관됩니다.";

pub fn kst_hour(t: chrono::DateTime<chrono::Utc>) -> u32 {
    js::iso(t + chrono::Duration::hours(9))[11..13].parse().unwrap_or(0)
}

fn initial_state() -> Map<String, Value> {
    let v = json!({ "running": false, "mode": null, "lastPollAt": null, "lastAckAt": null, "lastPushAt": null, "lastError": null, "backoffMs": 0, "rateLimitedUntil": null,
        "ipBlocked": null, "events": { "applied": 0, "replayed": 0, "skipped": 0 }, "queriesAnswered": 0, "pushed": { "applied": 0, "duplicate": 0, "rejected": 0 },
        "retention": null, "handovers": {}, "analysisRequests": [] });
    v.as_object().unwrap().clone()
}

pub(crate) struct Inner {
    pub(crate) store: StoreHandle,
    pub(crate) backup: BackupManager,
    pub(crate) api: Api,
    pub(crate) now: Clock,
    pub(crate) opts: SyncOptions,
    pub(crate) hooks: Hooks,
    pub(crate) state: Mutex<Map<String, Value>>,
    ack_retry: Mutex<Option<Value>>,
    answered: Mutex<(HashSet<String>, VecDeque<String>)>,
    cancel: Mutex<Arc<Cancel>>,
    wake: Notify,
    loop_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    retention_day: Mutex<Option<String>>,
    pub(crate) log: Mutex<LogFn>,
    ip_blocked_backoff_ms: AtomicU64,
    pub(crate) limit: i64,
}

/// 동기화 클라이언트(Clone = 같은 것).
#[derive(Clone)]
pub struct SyncClient {
    pub(crate) inner: Arc<Inner>,
}

pub(crate) struct Pre {
    ctx: Ctx,
    queries: Vec<Value>,
    error: Option<PcError>,
}

/// push 응답의 표식 내림 묶음(release).
struct Rel<'a> {
    ops: &'a [Map<String, Value>],
    results: &'a [Value],
    released: HashSet<String>,
}

/// push 결과의 serverRev → server_rev 칸. JS 는 값을 그대로 SQLite INTEGER 칸에 넣으므로(열 친화도)
/// 정수·정수 모양 문자열("7")은 정수로 저장된다 — 같게 맞춘다. 그 밖(소수·문자·불리언·null)은 None(기존 값 유지):
/// JS 는 소수를 REAL 로, 문자를 TEXT 로 넣거나(불리언은 바인딩 오류로 표식 생략) 하지만 서버 계약상 정수만 오고,
/// 엉뚱한 값을 원본 DB 에 남기지 않는 쪽이 안전하다.
pub(crate) fn server_rev_of(v: &Value) -> Option<i64> {
    match v {
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => js::i_of(v),
    }
}

fn ok_status(r: &Value) -> bool {
    matches!(r.get("status").and_then(|v| v.as_str()), Some("applied") | Some("duplicate"))
}
fn has_tmp_key(key: &str) -> bool {
    key.split('|').any(|k| k.starts_with("tmp-"))
}

impl Inner {
    pub(crate) fn iso(&self) -> String {
        js::iso((self.now)())
    }
    pub(crate) fn now_fn(&self) -> Arc<dyn Fn() -> String + Send + Sync> {
        let c = self.now.clone();
        Arc::new(move || js::iso(c()))
    }
    fn is_day(&self) -> bool {
        let h = kst_hour((self.now)());
        h >= self.opts.operating_hours.0 && h < self.opts.operating_hours.1
    }
    pub(crate) fn cancel(&self) -> Arc<Cancel> {
        self.cancel.lock().unwrap().clone()
    }
    pub(crate) fn warn(&self, msg: &str) {
        let f = self.log.lock().unwrap().clone();
        f("warn", msg);
    }
    fn error(&self, msg: &str) {
        let f = self.log.lock().unwrap().clone();
        f("error", msg);
    }
    pub(crate) fn set(&self, k: &str, v: Value) {
        self.state.lock().unwrap().insert(k.into(), v);
    }
    fn get(&self, k: &str) -> Value {
        self.state.lock().unwrap().get(k).cloned().unwrap_or(Value::Null)
    }
    fn bump(&self, obj: &str, k: &str, n: i64) {
        let mut s = self.state.lock().unwrap();
        let o = s.entry(obj.to_string()).or_insert(json!({}));
        let cur = o.get(k).and_then(|v| v.as_i64()).unwrap_or(0);
        o[k] = json!(cur + n);
    }
    fn running(&self) -> bool {
        self.get("running") == json!(true)
    }
    pub(crate) fn new_ctx(&self) -> Ctx {
        let c = self.now.clone();
        Ctx { now: self.now_fn(), today: Arc::new(move || js::kst_day(c())), queries: vec![], after: vec![] }
    }
    pub(crate) fn set_handover_state(&self, class_id: &str, v: Value) {
        let mut s = self.state.lock().unwrap();
        let h = s.entry("handovers".to_string()).or_insert(json!({}));
        h[class_id] = v;
    }

    async fn sleep(&self, ms: u64) {
        let n = self.wake.notified();
        tokio::pin!(n);
        n.as_mut().enable();
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(ms)) => {}
            _ = n => {}
        }
    }

    // ── ack: 반영 → 백업 → markAcked → POST /api/pc/ack ─────────────────
    pub(crate) async fn ack_pending(&self, st: &mut PcStore) -> Result<Option<Value>> {
        let (last, acked_seq) = st.inbox_cursor()?;
        let acked = if last > acked_seq {
            self.backup.backup_now(st)?;
            match st.mark_acked(last) {
                Ok(a) => a,
                Err(e) if e.code == "backup_required" => {
                    self.backup.backup_now(st)?;
                    st.mark_acked(last)?
                }
                Err(e) => return Err(e),
            }
        } else if let Some(r) = self.ack_retry.lock().unwrap().clone() {
            r
        } else {
            return Ok(None);
        };
        *self.ack_retry.lock().unwrap() = Some(acked.clone());
        let c = self.cancel();
        let r = self.api.ack(&json!({ "upTo": acked["ackedSeq"], "backupAt": acked["backupAt"], "dbHash": acked["dbHash"] }), Some(&c)).await?;
        *self.ack_retry.lock().unwrap() = None;
        self.set("lastAckAt", json!(self.iso()));
        self.set("ackRetry", Value::Null);
        Ok(Some(r))
    }
    async fn ack_leading(&self, st: &mut PcStore) -> Result<()> {
        if let Err(e) = self.ack_pending(st).await {
            match e.http_status() {
                Some(s) if s != 429 => {
                    let up_to = self.ack_retry.lock().unwrap().as_ref().map(|a| a["ackedSeq"].clone()).unwrap_or(Value::Null);
                    let code = if e.code.is_empty() { json!(s) } else { json!(e.code) };
                    self.set("ackRetry", json!({ "upTo": up_to, "code": code, "at": self.iso() }));
                    self.warn(&format!("[ack] 서버가 받지 않음({}) — 다음 사이클에 같은 upTo 로 다시 보냅니다.", js::to_js_string(&code)));
                }
                _ => return Err(e),
            }
        }
        Ok(())
    }

    // ── 조회 대행 답 ────────────────────────────────────────
    async fn answer_queries(&self, st: &mut PcStore, list: &[Value]) {
        for q in list {
            let Some(id) = q.get("id").filter(|v| js::truthy(v)).map(js::to_js_string) else { continue };
            if self.answered.lock().unwrap().0.contains(&id) {
                continue;
            }
            let kind = q.get("kind").filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_else(|| "interventions".into());
            if kind != "interventions" {
                self.warn(&format!("[대행] 모르는 조회 종류 {}", kind));
                continue;
            }
            let params = q.get("params").filter(|v| js::truthy(v)).cloned().unwrap_or(json!({}));
            let payload = answer_intervention_query(st, &params);
            let r = match payload {
                Err(e) => Err(e),
                Ok(payload) => {
                    let c = self.cancel();
                    self.api.reply(&json!({ "queryId": id, "payload": payload }), Some(&c)).await
                }
            };
            match r {
                Ok(_) => {
                    let mut a = self.answered.lock().unwrap();
                    a.0.insert(id.clone());
                    a.1.push_back(id.clone());
                    if a.0.len() > 2000 {
                        if let Some(old) = a.1.pop_front() {
                            a.0.remove(&old);
                        }
                    }
                    drop(a);
                    let n = self.get("queriesAnswered").as_i64().unwrap_or(0);
                    self.set("queriesAnswered", json!(n + 1));
                }
                Err(e) => self.warn(&format!("[대행] 답 전송 실패 {}: {}", id, e.message)),
            }
        }
    }

    fn release(&self, st: &mut PcStore, rel: &mut Rel, key: &str) -> Result<()> {
        if !rel.released.insert(key.to_string()) {
            return Ok(());
        }
        let ops = rel.ops;
        let results = rel.results;
        st.transaction(|st| {
            for o in ops {
                if o.get("key").and_then(|v| v.as_str()) != Some(key) {
                    continue;
                }
                let op_id = o.get("op_id").and_then(|v| v.as_str()).unwrap_or("");
                let Some(r) = results.iter().find(|x| x.get("opId").and_then(|v| v.as_str()) == Some(op_id)) else { continue };
                if !ok_status(r) {
                    continue;
                }
                st.mark_pushed(op_id, r, None)?;
                if let Some(kind) = sync_kind(o.get("kind").and_then(|v| v.as_str()).unwrap_or("")) {
                    let _ = st.mark_synced(kind, key, server_rev_of(js::get(r, "serverRev")), None);
                }
            }
            Ok(())
        })
    }

    // ── push: 미전송 전부(200 씩) ────────────────────────────
    pub(crate) fn push_pending<'a>(&'a self, st: &'a mut PcStore) -> BoxFut<'a, i64> {
        Box::pin(async move {
            let mut total = 0i64;
            for _round in 0..50 {
                let ops: Vec<Map<String, Value>> = st
                    .pending_outbox(1000)?
                    .into_iter()
                    .filter(|o| o.get("kind").and_then(|v| v.as_str()) == Some("member.new") || !has_tmp_key(&js::to_js_string(js::get(&Value::Object(o.clone()), "key"))))
                    .take(200)
                    .collect();
                if ops.is_empty() {
                    break;
                }
                let body = json!({
                    "ops": ops.iter().map(|o| json!({ "opId": o["op_id"], "kind": o["kind"], "key": o["key"], "baseRev": o["base_rev"], "payload": o["payload"] })).collect::<Vec<_>>(),
                    "after": st.inbox_cursor()?.0,
                });
                let c = self.cancel();
                let res = self.api.push(&body, Some(&c)).await?;
                self.set("lastPushAt", json!(self.iso()));
                let results: Vec<Value> = res.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                // ① 번호 확정 먼저
                st.transaction(|st| {
                    for r in &results {
                        let tmp = r.get("assigned").and_then(|a| a.get("tmpKey")).filter(|v| js::truthy(v)).map(js::to_js_string);
                        let no = r.get("assigned").and_then(|a| a.get("memberNo")).filter(|v| js::truthy(v)).map(js::to_js_string);
                        let (Some(tmp), Some(no)) = (tmp, no) else { continue };
                        if !ok_status(r) || st.get_member(&tmp)?.is_none() {
                            continue;
                        }
                        st.assign_member_no(&tmp, &no, "merge", "server")?;
                        st.remap_outbox_key(&tmp, &no)?;
                    }
                    Ok(())
                })?;
                // ② 동봉 inbox — 미전송 표식이 살아 있을 때
                let mut applied_at: HashMap<String, i64> = HashMap::new();
                for r in &results {
                    let op_id = r.get("opId").and_then(|v| v.as_str());
                    if let Some(op) = ops.iter().find(|o| o.get("op_id").and_then(|v| v.as_str()) == op_id) {
                        if ok_status(r) {
                            if let Some(s) = r.get("appliedAtSeq").and_then(|v| v.as_i64()) {
                                let k = js::to_js_string(&op["key"]);
                                let e = applied_at.entry(k).or_insert(i64::MIN);
                                *e = (*e).max(s);
                            }
                        }
                    }
                }
                let mut rel = Rel { ops: &ops, results: &results, released: HashSet::new() };
                let pre = self.apply_inbox_before_mark(st, res.get("inbox"), &applied_at, &mut rel).await?;
                // ③ 표식 내리기
                let released = rel.released.clone();
                let mut counts: Vec<(&str, i64)> = vec![];
                let mut warns: Vec<String> = vec![];
                let at = self.iso();
                st.transaction(|st| {
                    for r in &results {
                        let op_id = r.get("opId").and_then(|v| v.as_str());
                        let Some(op) = ops.iter().find(|o| o.get("op_id").and_then(|v| v.as_str()) == op_id) else { continue };
                        let op_key = js::to_js_string(&op["key"]);
                        let op_kind = js::to_js_string(&op["kind"]);
                        let op_id = js::to_js_string(&op["op_id"]);
                        let status = r.get("status").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        if released.contains(&op_key) && ok_status(r) {
                            counts.push((if status == "applied" { "applied" } else { "duplicate" }, 1));
                            continue;
                        }
                        st.mark_pushed(&op_id, r, None)?;
                        if ok_status(r) {
                            counts.push((if status == "applied" { "applied" } else { "duplicate" }, 1));
                            let mut key = op_key.clone();
                            let tmp = r.get("assigned").and_then(|a| a.get("tmpKey")).map(js::to_js_string);
                            let no = r.get("assigned").and_then(|a| a.get("memberNo")).filter(|v| js::truthy(v)).map(js::to_js_string);
                            if let (Some(t), Some(n)) = (tmp, no) {
                                if t == key {
                                    key = n;
                                }
                            }
                            if let Some(kind) = sync_kind(&op_kind) {
                                let ra = r.get("recordedAt").filter(|v| js::truthy(v)).map(js::to_js_string);
                                let rb = r.get("recordedBy").and_then(|v| js::s_of(v));
                                let stamp = if kind == "attendance" { ra.as_deref().map(|a| (a, rb.as_deref())) } else { None };
                                let _ = st.mark_synced(kind, &key, server_rev_of(js::get(r, "serverRev")), stamp);
                            }
                        } else {
                            counts.push(("rejected", 1));
                            let code = r.get("code").filter(|v| js::truthy(v)).cloned().unwrap_or_else(|| r.get("status").cloned().unwrap_or(Value::Null));
                            let mut pcv = Map::new();
                            pcv.insert("kind".into(), json!(op_kind));
                            if let Some(Value::Object(p)) = op.get("payload") {
                                for (k, v) in p {
                                    pcv.insert(k.clone(), v.clone());
                                }
                            }
                            st.record_conflict(&op_key, "push.rejected", &Value::Object(pcv), &code, None, Some(&at))?;
                            st.audit(Some("server"), "push.rejected", Some(&op_key), &json!({ "opId": op_id, "kind": op_kind, "code": code, "error": r.get("error").filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null) }))?;
                            warns.push(format!("[push] 거절 {} {}: {}", op_kind, op_key, js::to_js_string(&code)));
                        }
                    }
                    Ok(())
                })?;
                for (k, n) in counts {
                    self.bump("pushed", k, n);
                }
                for w in warns {
                    self.warn(&w);
                }
                total += ops.len() as i64;
                if let Some(pre) = pre {
                    self.finish_inbox(st, pre.ctx, pre.queries, pre.error, false).await?;
                }
                if results.is_empty() {
                    break;
                }
            }
            Ok(total)
        })
    }

    /// push 응답 동봉 inbox(+ 잘렸으면 headSeq 까지 이어 받기)를 markPushed 전에 반영.
    async fn apply_inbox_before_mark(&self, st: &mut PcStore, inbox: Option<&Value>, applied_at: &HashMap<String, i64>, rel: &mut Rel<'_>) -> Result<Option<Pre>> {
        let Some(inbox) = inbox.filter(|v| js::truthy(v)) else { return Ok(None) };
        let mut ctx = self.new_ctx();
        let mut queries: Vec<Value> = inbox.get("queries").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let first_head = js::to_number(inbox.get("headSeq").unwrap_or(&json!(0)));
        let first_head = if first_head.is_finite() { first_head as i64 } else { 0 };
        let mut cur = inbox.clone();
        let mut error = None;
        for _ in 0..20 {
            let events: Vec<Value> = cur
                .get("events")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|e| first_head == 0 || e.get("seq").and_then(|v| v.as_i64()).map(|s| s <= first_head).unwrap_or(false))
                .collect();
            for e in &events {
                let key = js::to_js_string(js::get(e, "key"));
                let seq = e.get("seq").and_then(|v| v.as_i64()).unwrap_or(0);
                if e.get("origin").and_then(|v| v.as_str()) != Some("pc") {
                    if let Some(a) = applied_at.get(&key) {
                        if seq > *a {
                            self.release(st, rel, &key)?;
                        }
                    }
                }
            }
            let r = self.apply_inbox_events(st, &events, &mut ctx);
            if let Some(e) = r.error {
                error = Some(e);
                break;
            }
            if events.is_empty() || first_head <= st.inbox_cursor()?.0 {
                break;
            }
            let c = self.cancel();
            cur = self.api.inbox(st.inbox_cursor()?.0, 0, self.limit, Some(&c)).await?;
            self.set("lastPollAt", json!(self.iso()));
            queries.extend(cur.get("queries").and_then(|v| v.as_array()).cloned().unwrap_or_default());
        }
        Ok(Some(Pre { ctx, queries, error }))
    }

    fn apply_inbox_events(&self, st: &mut PcStore, events: &[Value], ctx: &mut Ctx) -> ApplyOut {
        let r = apply_events(st, events, ctx);
        self.bump("events", "applied", r.applied);
        self.bump("events", "replayed", r.replayed);
        self.bump("events", "skipped", r.skipped);
        r
    }

    pub(crate) fn finish_inbox<'a>(&'a self, st: &'a mut PcStore, mut ctx: Ctx, queries: Vec<Value>, error: Option<PcError>, ack_now: bool) -> BoxFut<'a, ()> {
        Box::pin(async move {
            for a in ctx.after.drain(..) {
                {
                    let mut s = self.state.lock().unwrap();
                    if let Some(Value::Array(v)) = s.get_mut("analysisRequests") {
                        v.push(a.clone());
                    }
                }
                if let Some(h) = &self.hooks.on_analysis_request {
                    h(a);
                }
            }
            self.process_handovers(st).await?;
            let mut all = queries;
            all.extend(ctx.queries.drain(..));
            self.answer_queries(st, &all).await;
            if let Some(e) = error {
                return Err(e);
            }
            if ack_now {
                self.ack_pending(st).await?;
            }
            Ok(())
        })
    }
    pub(crate) async fn handle_inbox(&self, st: &mut PcStore, res: &Value, ack_now: bool) -> Result<i64> {
        let mut ctx = self.new_ctx();
        let events: Vec<Value> = res.get("events").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let r = self.apply_inbox_events(st, &events, &mut ctx);
        let queries = res.get("queries").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        self.finish_inbox(st, ctx, queries, r.error, ack_now).await?;
        Ok(events.len() as i64)
    }

    pub(crate) fn process_handovers<'a>(&'a self, st: &'a mut PcStore) -> BoxFut<'a, ()> {
        Box::pin(async move {
            for h in st.list_handovers(true)? {
                if h.get("status").and_then(|v| v.as_str()) == Some("mismatch") {
                    continue;
                }
                let class_id = js::to_js_string(&h["class_id"]);
                match self.process_handover(st, &class_id, true).await {
                    Ok(r) => self.set_handover_state(&class_id, json!({ "status": r["status"], "at": self.iso(), "reason": r.get("reason").cloned().unwrap_or(Value::Null) })),
                    Err(e) => {
                        self.set_handover_state(&class_id, json!({ "status": "error", "at": self.iso(), "error": e.message }));
                        if e.kind == ErrKind::Plain {
                            return Err(e);
                        }
                        self.warn(&format!("[이관] {}: {}", class_id, e.message));
                    }
                }
            }
            Ok(())
        })
    }

    async fn check_retention_locked(&self, st: &mut PcStore) -> Result<Value> {
        let c = self.cancel();
        let r = check_retention(&self.api, st, self.now_fn(), Some(&c)).await?;
        let v = match r {
            Some(mut r) => {
                r["blockers"] = json!(retention_blockers(st, &self.iso())?);
                r
            }
            None => json!({ "ok": false, "buckets": [], "checkedAt": self.iso(), "empty": true }),
        };
        self.set("retention", v.clone());
        Ok(v)
    }
    async fn maybe_retention(&self, st: &mut PcStore) {
        if !self.opts.auto_retention_check || !self.is_day() {
            return;
        }
        let day = js::kst_day((self.now)());
        {
            let mut d = self.retention_day.lock().unwrap();
            if d.as_deref() == Some(day.as_str()) {
                return;
            }
            *d = Some(day);
        }
        if let Err(e) = self.check_retention_locked(st).await {
            let mut r = self.get("retention").as_object().cloned().unwrap_or_default();
            r.insert("error".into(), json!(e.message));
            r.insert("checkedAt".into(), json!(self.iso()));
            self.set("retention", Value::Object(r));
        }
    }

    /// 한 사이클: (ack 잔여) → push → inbox → 처리. 반환 받은 사건 수.
    pub(crate) async fn cycle(&self, wait: u64) -> Result<i64> {
        let after = {
            let mut g = self.store.lock().await;
            self.ack_leading(&mut g).await?;
            self.push_pending(&mut g).await?;
            g.inbox_cursor()?.0
        };
        let c = self.cancel();
        let res = self.api.inbox(after, wait, self.limit, Some(&c)).await?;
        self.set("lastPollAt", json!(self.iso()));
        let n = {
            let mut g = self.store.lock().await;
            self.handle_inbox(&mut g, &res, true).await?
        };
        {
            let mut g = self.store.lock().await;
            self.maybe_retention(&mut g).await;
        }
        Ok(n)
    }

    async fn run_loop(self: Arc<Self>) {
        let mut backoff: u64 = 0;
        let mut ip_backoff: u64 = 0;
        while self.running() {
            let day = self.is_day();
            self.set("mode", json!(if day { "day" } else { "night" }));
            let started = Instant::now();
            match self.cycle(if day { self.opts.long_poll_seconds } else { 0 }).await {
                Ok(n) => {
                    backoff = 0;
                    ip_backoff = 0;
                    self.set("backoffMs", json!(0));
                    self.set("lastError", Value::Null);
                    self.set("ipBlocked", Value::Null);
                    if !self.running() {
                        break;
                    }
                    if n > 0 {
                        continue;
                    }
                    if !day {
                        self.sleep(self.opts.night_sleep_ms).await;
                    } else if (started.elapsed().as_millis() as u64) < self.opts.min_poll_gap_ms {
                        self.sleep(self.opts.min_poll_gap_ms).await;
                    }
                }
                Err(e) => {
                    if !self.running() {
                        break;
                    }
                    if e.http_status() == Some(429) {
                        let secs = e.retry_after().unwrap_or(60.0);
                        let ms = (secs * 1000.0) as u64;
                        self.set("rateLimitedUntil", json!(js::iso((self.now)() + chrono::Duration::milliseconds(ms as i64))));
                        self.set("lastError", json!(format!("서버가 잠시 늦추라고 합니다({}초)", js::num_str(secs))));
                        self.sleep(ms).await;
                        self.set("rateLimitedUntil", Value::Null);
                        continue;
                    }
                    if is_ip_blocked(&e) {
                        let base = self.ip_blocked_backoff_ms.load(Ordering::SeqCst);
                        ip_backoff = (ip_backoff * 2).max(base).min(self.opts.max_backoff_ms.max(base));
                        self.set("backoffMs", json!(ip_backoff));
                        let prior = self.get("ipBlocked");
                        if prior.is_null() {
                            self.warn("[동기화] 등록된 기관 WiFi 가 아닙니다(403 IP_NOT_ALLOWED) — 미전송은 PC 에 보관하고 잠시 뒤 다시 확인합니다.");
                        }
                        let since = prior.get("since").cloned().filter(|v| js::truthy(v)).unwrap_or(json!(self.iso()));
                        self.set("ipBlocked", json!({ "since": since, "retryAt": js::iso((self.now)() + chrono::Duration::milliseconds(ip_backoff as i64)), "message": e.message }));
                        self.set("lastError", json!(IP_BLOCKED_TEXT));
                        self.sleep(ip_backoff).await;
                        continue;
                    }
                    backoff = (backoff * 2).max(self.opts.min_backoff_ms).min(self.opts.max_backoff_ms);
                    self.set("backoffMs", json!(backoff));
                    let msg = if e.is_network() { format!("서버에 연결하지 못했습니다: {}", e.message) } else { e.message.clone() };
                    self.set("lastError", json!(msg));
                    if !e.is_network() {
                        self.error(&format!("[동기화] {}", e.message));
                    }
                    self.sleep(backoff).await;
                }
            }
        }
        self.set("mode", Value::Null);
    }
}

impl SyncClient {
    #[allow(clippy::too_many_arguments)]
    pub fn create(store: StoreHandle, backup: BackupManager, server: &str, sync_key: &str, pc_install_id: &str, now: Clock, opts: SyncOptions, hooks: Hooks) -> Result<Self> {
        let api = Api::new(server, sync_key, pc_install_id)?;
        Ok(SyncClient {
            inner: Arc::new(Inner {
                store,
                backup,
                api,
                now,
                opts,
                hooks,
                state: Mutex::new(initial_state()),
                ack_retry: Mutex::new(None),
                answered: Mutex::new((HashSet::new(), VecDeque::new())),
                cancel: Mutex::new(Cancel::new()),
                wake: Notify::new(),
                loop_task: Mutex::new(None),
                retention_day: Mutex::new(None),
                log: Mutex::new(Arc::new(|level: &str, msg: &str| eprintln!("[{}] {}", level, msg))),
                ip_blocked_backoff_ms: AtomicU64::new(60_000),
                limit: 500,
            }),
        })
    }
    pub fn api(&self) -> &Api {
        &self.inner.api
    }
    pub fn set_log(&self, f: LogFn) {
        *self.inner.log.lock().unwrap() = f;
    }
    pub fn set_ip_blocked_backoff_ms(&self, ms: u64) {
        self.inner.ip_blocked_backoff_ms.store(ms, Ordering::SeqCst);
    }
    pub fn start_impl(&self) {
        if self.inner.running() {
            return;
        }
        self.inner.set("running", json!(true));
        *self.inner.cancel.lock().unwrap() = Cancel::new();
        let inner = self.inner.clone();
        *self.inner.loop_task.lock().unwrap() = Some(tokio::spawn(async move {
            inner.run_loop().await;
        }));
    }
    pub async fn stop_impl(&self) {
        self.inner.set("running", json!(false));
        self.inner.cancel().cancel();
        self.inner.wake.notify_waiters();
        let t = self.inner.loop_task.lock().unwrap().take();
        if let Some(t) = t {
            let _ = t.await;
        }
    }
    pub fn status_impl(&self, st: &PcStore) -> Value {
        let mut s = self.inner.state.lock().unwrap().clone();
        if !st.is_open() {
            s.insert("closed".into(), json!(true));
            return Value::Object(s);
        }
        let mut build = || -> Result<()> {
            let (last, acked) = st.inbox_cursor()?;
            let conflicts = st.list_conflicts(500, None)?;
            s.insert("cursor".into(), json!({ "last_seq": last, "acked_seq": acked }));
            s.insert("inboxUnacked".into(), json!(last - acked));
            s.insert("outboxPending".into(), json!(st.pending_outbox(500)?.len()));
            s.insert("conflicts".into(), json!(conflicts.len()));
            s.insert("conflictsOpen".into(), json!(conflicts.iter().filter(|c| c["chosen"].is_null()).count()));
            s.insert("pushRejectedOpen".into(), json!(conflicts.iter().filter(|c| c["field"].as_str() == Some("push.rejected") && c["chosen"].is_null()).count()));
            s.insert("pendingDeletes".into(), json!(st.list_pending_deletes(true)?.len()));
            s.insert("handoversPending".into(), json!(st.list_handovers(true)?.len()));
            let b = self.inner.backup.state();
            s.insert("backup".into(), json!({ "at": b.at, "error": b.error, "running": b.running }));
            s.insert("day".into(), json!(self.inner.is_day()));
            Ok(())
        };
        let _ = build();
        Value::Object(s)
    }
    pub async fn sync_now_impl(&self) -> Result<i64> {
        let n = self.inner.cycle(0).await?;
        self.inner.wake.notify_waiters();
        Ok(n)
    }
    pub async fn pull_locked_impl(&self, st: &mut PcStore) -> Result<i64> {
        let i = &self.inner;
        let c = i.cancel();
        let res = i.api.inbox(st.inbox_cursor()?.0, 0, i.limit, Some(&c)).await?;
        i.set("lastPollAt", json!(i.iso()));
        let n = i.handle_inbox(st, &res, false).await?;
        if let Err(e) = i.ack_pending(st).await {
            i.warn(&format!("[ack] 실패(다음 사이클에서 다시): {}", e.message));
        }
        Ok(n)
    }
    pub async fn push_locked_impl(&self, st: &mut PcStore) -> Result<Value> {
        Ok(json!(self.inner.push_pending(st).await?))
    }
    pub async fn ack_now(&self) -> Result<Option<Value>> {
        let mut g = self.inner.store.lock().await;
        self.inner.ack_pending(&mut g).await
    }
    pub async fn check_retention_impl(&self) -> Result<Value> {
        let mut g = self.inner.store.lock().await;
        self.inner.check_retention_locked(&mut g).await
    }
    pub async fn confirm_retention_impl(&self, proposal_id: &str) -> Result<Value> {
        let i = &self.inner;
        let mut g = i.store.lock().await;
        let checked = i.get("retention");
        let pid = checked.get("proposalId").filter(|v| js::truthy(v)).map(js::to_js_string);
        if pid.as_deref() != Some(proposal_id) {
            return Err(PcError::new("RETENTION_STALE", "대조한 제안이 아닙니다. 다시 대조해 주세요."));
        }
        let c = i.cancel();
        let now = i.now_fn();
        match commit_retention(&i.api, &mut g, &i.backup, &checked, &*now, Some(&c)).await {
            Ok(r) => {
                i.set("retention", Value::Null);
                Ok(r)
            }
            Err(e) => {
                if !e.code.is_empty() && e.code != "RETENTION_BLOCKED" {
                    let mut r = i.get("retention").as_object().cloned().unwrap_or_default();
                    r.insert("ok".into(), json!(false));
                    r.insert("rejected".into(), json!({ "code": e.code, "reason": e.extra.get("reason").cloned().unwrap_or(Value::Null), "at": i.iso() }));
                    i.set("retention", Value::Object(r));
                }
                Err(e)
            }
        }
    }
    pub async fn decide_delete_impl(&self, key: &str, decision: &str) -> Result<Value> {
        let i = &self.inner;
        let mut g = i.store.lock().await;
        let now = i.now_fn();
        let r = decide_pending_delete(&mut g, key, decision, None, &*now)?;
        if decision == "keep" {
            if let Err(e) = i.push_pending(&mut g).await {
                i.warn(&format!("[삭제대기] 되살림 push 실패(다음 push 에서): {}", e.message));
            }
        }
        Ok(r)
    }
    pub async fn resolve_conflict_with_web_impl(&self, id: i64) -> Result<Value> {
        let i = &self.inner;
        let mut g = i.store.lock().await;
        let now = i.now_fn();
        let r = resolve_web_raw(&mut g, id, &*now, "pc")?;
        if r.get("outbox").and_then(|v| v.as_i64()).unwrap_or(0) > 0 {
            if let Err(e) = i.push_pending(&mut g).await {
                i.warn(&format!("[충돌] 웹 값 push 실패(다음 push 에서): {}", e.message));
            }
        }
        Ok(r)
    }
    pub async fn resolve_handover_unsynced_impl(&self, class_id: &str, key: &str, choice: &str) -> Result<Value> {
        let i = &self.inner;
        let mut g = i.store.lock().await;
        let now = i.now_fn();
        let r = resolve_unsynced(&mut g, class_id, key, choice, &*now, "pc")?;
        if r.get("outbox").and_then(|v| v.as_i64()).unwrap_or(0) > 0 {
            if let Err(e) = i.push_pending(&mut g).await {
                i.warn(&format!("[이관] 다시 올리기 push 실패(다음 push 에서): {}", e.message));
            }
        }
        if r.get("remaining").and_then(|v| v.as_i64()) == Some(0) {
            g.upsert_handover(&json!({ "classId": class_id, "status": "pending" }))?;
            i.process_handovers(&mut g).await?;
        }
        let mut o = r.as_object().cloned().unwrap_or_default();
        o.insert("handover".into(), g.get_handover(class_id)?.map(|h| h["status"].clone()).unwrap_or(Value::Null));
        o.insert("result".into(), i.get("handovers").get(class_id).cloned().unwrap_or(Value::Null));
        Ok(Value::Object(o))
    }
    pub async fn retry_handover_impl(&self, class_id: &str) -> Result<Value> {
        let i = &self.inner;
        let mut g = i.store.lock().await;
        if g.get_handover(class_id)?.is_none() {
            return Err(PcError::new("", "이관 기록이 없습니다."));
        }
        g.upsert_handover(&json!({ "classId": class_id, "status": "pending" }))?;
        i.process_handovers(&mut g).await?;
        Ok(i.get("handovers").get(class_id).cloned().unwrap_or(Value::Null))
    }
    /// 조회 대행 하나(시험·브릿지용).
    pub async fn answer_query(&self, q: &Value) {
        let mut g = self.inner.store.lock().await;
        self.inner.answer_queries(&mut g, std::slice::from_ref(q)).await;
    }
    /// 이관 한 건(C9 단위 시험용). push_first=false 면 미전송이 있을 때 'pending-push'.
    pub async fn process_handover_now(&self, class_id: &str, push_first: bool) -> Result<Value> {
        let mut g = self.inner.store.lock().await;
        self.inner.process_handover(&mut g, class_id, push_first).await
    }
}

#[cfg(test)]
mod server_rev_tests {
    use super::server_rev_of;
    use serde_json::json;
    #[test]
    fn server_rev_like_js_integer_affinity() {
        assert_eq!(server_rev_of(&json!(5)), Some(5));
        assert_eq!(server_rev_of(&json!(5.0)), Some(5));
        assert_eq!(server_rev_of(&json!("7")), Some(7));
        assert_eq!(server_rev_of(&json!(" 8 ")), Some(8));
        assert_eq!(server_rev_of(&json!(5.5)), None);
        assert_eq!(server_rev_of(&json!("abc")), None);
        assert_eq!(server_rev_of(&json!(true)), None);
        assert_eq!(server_rev_of(&serde_json::Value::Null), None);
    }
}
