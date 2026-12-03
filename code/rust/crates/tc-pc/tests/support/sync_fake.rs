//! pc-sync-loop.test.mjs 의 fakeServer() 를 axum 으로 옮긴 것(부록 C 모양).
#![allow(dead_code)]
use axum::body::Bytes;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tc_pc::sync::apply::sort_by_keys;
use tc_pc::sync::{attendance_row, handover_enrollment_row, hash_parts, hash_rows, notice_row};
use tokio::sync::Notify;

#[derive(Clone, Debug)]
pub struct Req {
    pub method: String,
    pub path: String,
    pub query: HashMap<String, String>,
    pub auth: Option<String>,
    pub install: Option<String>,
    pub at: Instant,
}

pub struct Handover {
    pub enrollments: Vec<Value>,
    pub attendance: Vec<Value>,
    pub notices: Vec<Value>,
    pub counts: Value,
    pub hash: String,
    pub deleted: bool,
}
pub struct Retention {
    pub proposal_id: String,
    pub buckets: Vec<Value>,
    pub window_moved: bool,
}

pub type PushResult = Arc<dyn Fn(&Value, &mut FakeState) -> Option<Value> + Send + Sync>;

#[derive(Default)]
pub struct FakeState {
    pub seq: i64,
    pub events: Vec<Value>,
    pub acks: Vec<Value>,
    pub pushes: Vec<Value>,
    pub replies: Vec<Value>,
    pub queries: Vec<Value>,
    pub requests: Vec<Req>,
    pub rate: Option<u64>,
    pub ip_block: bool,
    pub push_result: Option<PushResult>,
    pub push_inbox_limit: Option<usize>,
    pub handover: HashMap<String, Handover>,
    pub handover_acks: Vec<Value>,
    pub retention: Option<Retention>,
    pub retention_commits: Vec<Value>,
    pub ack_fail: i64,
    pub ack_tries: i64,
    pub on_inbox: Option<Box<dyn FnOnce(&mut FakeState) + Send>>,
    pub notify: Option<Arc<Notify>>,
}

impl FakeState {
    pub fn emit(&mut self, kind: &str, key: &str, payload: Value) -> Value {
        self.emit_from(kind, key, payload, "web")
    }
    pub fn emit_from(&mut self, kind: &str, key: &str, payload: Value, origin: &str) -> Value {
        self.seq += 1;
        let e = json!({ "seq": self.seq, "opId": format!("srv-{}", self.seq), "kind": kind, "key": key, "payload": payload, "origin": origin, "createdAt": "2026-10-13T00:00:00.000Z" });
        self.events.push(e.clone());
        if let Some(n) = &self.notify {
            n.notify_waiters();
        }
        e
    }
    pub fn count(&self, p: &str) -> usize {
        self.requests.iter().filter(|r| r.path == p).count()
    }
    /// 서버 classSnapshot 과 같은 식으로 counts·hash 를 만든다.
    pub fn set_handover(&mut self, class_id: &str, enrollments: Vec<Value>, attendance: Vec<Value>, notices: Vec<Value>) -> (Value, String) {
        let mut e: Vec<Value> = enrollments.iter().map(handover_enrollment_row).collect();
        sort_by_keys(&mut e, &["memberNo"]);
        let mut a: Vec<Value> = attendance.iter().map(attendance_row).collect();
        sort_by_keys(&mut a, &["memberNo", "roundNo"]);
        let mut n: Vec<Value> = notices.iter().map(notice_row).collect();
        sort_by_keys(&mut n, &["memberNo", "sessionDate"]);
        let counts = json!({ "attendance": a.len(), "enrollments": e.len(), "notices": n.len() });
        let hash = hash_parts(&[&e, &a, &n]);
        self.handover.insert(class_id.into(), Handover { enrollments: e, attendance: a, notices: n, counts: counts.clone(), hash: hash.clone(), deleted: false });
        (counts, hash)
    }
    /// list: [{classId, month?, kind, rows:{attendance,notices}|{enrollments}}]
    pub fn set_retention(&mut self, proposal_id: &str, list: Vec<Value>, window_moved: bool) {
        let mut buckets = vec![];
        for b in list {
            let mut o = b.as_object().unwrap().clone();
            let cid = b["classId"].as_str().unwrap().to_string();
            if b["kind"] == "enrollments" {
                let rows = b["rows"]["enrollments"].as_array().unwrap().clone();
                o.insert("key".into(), json!(format!("{}|enrollments", cid)));
                o.insert("counts".into(), json!({ "enrollmentsInactive": rows.len() }));
                o.insert("hash".into(), json!(hash_rows(&rows)));
            } else {
                let mut att: Vec<Value> = b["rows"]["attendance"].as_array().unwrap().iter().map(attendance_row).collect();
                sort_by_keys(&mut att, &["sessionDate", "memberNo", "roundNo"]);
                let mut not: Vec<Value> = b["rows"].get("notices").and_then(|v| v.as_array()).cloned().unwrap_or_default().iter().map(notice_row).collect();
                sort_by_keys(&mut not, &["sessionDate", "memberNo"]);
                o.insert("key".into(), json!(format!("{}|{}", cid, b["month"].as_str().unwrap())));
                o.insert("counts".into(), json!({ "attendance": att.len(), "notices": not.len() }));
                o.insert("hash".into(), json!(hash_parts(&[&att, &not])));
            }
            buckets.push(Value::Object(o));
        }
        self.retention = Some(Retention { proposal_id: proposal_id.into(), buckets, window_moved });
    }
}

#[derive(Clone)]
pub struct Fake {
    pub st: Arc<Mutex<FakeState>>,
    pub notify: Arc<Notify>,
    pub url: String,
}
impl Fake {
    pub fn s(&self) -> std::sync::MutexGuard<'_, FakeState> {
        self.st.lock().unwrap()
    }
    pub fn emit(&self, kind: &str, key: &str, payload: Value) -> Value {
        self.s().emit(kind, key, payload)
    }
    pub fn count(&self, p: &str) -> usize {
        self.s().count(p)
    }
}

fn j(code: u16, body: Value) -> Response {
    (StatusCode::from_u16(code).unwrap(), [("content-type", "application/json")], tc_pc::js::stringify(&body)).into_response()
}

async fn handle(fake: Fake, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let path = uri.path().to_string();
    let query: HashMap<String, String> = url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()).into_owned().collect();
    let body: Value = if body.is_empty() { json!({}) } else { serde_json::from_slice(&body).unwrap_or(json!({})) };
    {
        let mut s = fake.s();
        s.requests.push(Req {
            method: method.to_string(),
            path: path.clone(),
            query: query.clone(),
            auth: headers.get("authorization").and_then(|v| v.to_str().ok()).map(|s| s.to_string()),
            install: headers.get("x-pc-install").and_then(|v| v.to_str().ok()).map(|s| s.to_string()),
            at: Instant::now(),
        });
        if let Some(ra) = s.rate.take() {
            return (StatusCode::TOO_MANY_REQUESTS, [("content-type", "application/json".to_string()), ("retry-after", ra.to_string())], tc_pc::js::stringify(&json!({ "error": "rate", "code": "PC_RATE", "retryAfter": ra }))).into_response();
        }
        if s.ip_block {
            return j(403, json!({ "ok": false, "code": "IP_NOT_ALLOWED", "error": "이 기관은 등록된 WiFi 에서만 쓸 수 있습니다 — 기관 관리자에게 문의해 주십시오." }));
        }
    }
    let qn = |k: &str| query.get(k).and_then(|v| v.parse::<i64>().ok()).unwrap_or(0);
    if path == "/api/pc/inbox" {
        let (after, wait, limit) = (qn("after"), qn("wait"), qn("limit") as usize);
        let pick = |s: &FakeState| s.events.iter().filter(|e| e["seq"].as_i64().unwrap() > after).take(limit).cloned().collect::<Vec<_>>();
        {
            let mut s = fake.s();
            if let Some(f) = s.on_inbox.take() {
                f(&mut s);
            }
        }
        let mut evs = pick(&fake.s());
        if evs.is_empty() && wait > 0 {
            let n = fake.notify.notified();
            tokio::pin!(n);
            n.as_mut().enable();
            evs = pick(&fake.s());
            if evs.is_empty() {
                let _ = tokio::time::timeout(Duration::from_secs(wait as u64), n).await;
            }
        }
        let mut s = fake.s();
        let evs = pick(&s);
        let queries: Vec<Value> = s.queries.drain(..).collect();
        let next = evs.last().map(|e| e["seq"].clone()).unwrap_or(json!(after));
        return j(200, json!({ "ok": true, "events": evs, "nextAfter": next, "headSeq": s.seq, "serverTime": tc_pc::js::now_iso(), "queries": queries }));
    }
    let mut s = fake.s();
    if path == "/api/pc/ack" {
        s.ack_tries += 1;
        if s.ack_fail > 0 {
            s.ack_fail -= 1;
            return j(409, json!({ "error": "not delivered", "code": "ACK_AHEAD" }));
        }
        if body["upTo"].as_i64().unwrap_or(0) > s.seq {
            return j(409, json!({ "error": "ahead", "code": "ACK_AHEAD" }));
        }
        s.acks.push(body.clone());
        return j(200, json!({ "ok": true, "lastAckSeq": body["upTo"], "purged": { "immediate": 0, "expired": 0 } }));
    }
    if path == "/api/pc/push" {
        s.pushes.push(body.clone());
        let pr = s.push_result.clone();
        let mut results = vec![];
        for o in body["ops"].as_array().cloned().unwrap_or_default() {
            let r = pr.as_ref().and_then(|f| f(&o, &mut s)).unwrap_or_else(|| {
                let mut r = json!({ "opId": o["opId"], "status": "applied", "serverRev": 10 });
                if o["kind"] == "member.new" {
                    r["assigned"] = json!({ "tmpKey": o["key"], "memberNo": "0100" });
                }
                r
            });
            results.push(r);
        }
        let head = s.seq;
        let after = body["after"].as_i64().unwrap_or(0);
        let lim = s.push_inbox_limit.unwrap_or(usize::MAX);
        let evs: Vec<Value> = s.events.iter().filter(|e| e["seq"].as_i64().unwrap() > after).take(lim).cloned().collect();
        let mut inbox = json!({ "events": evs, "nextAfter": evs.last().map(|e| e["seq"].clone()).unwrap_or(json!(after)) });
        if s.push_inbox_limit.is_some() {
            inbox["headSeq"] = json!(head);
        }
        return j(200, json!({ "ok": true, "results": results, "inbox": inbox }));
    }
    if path == "/api/pc/reply" {
        s.replies.push(body);
        return j(200, json!({ "ok": true }));
    }
    let seg: Vec<&str> = path.split('/').collect();
    // /api/pc/class/<id>/handover[/ack]
    if seg.len() >= 6 && seg[1] == "api" && seg[2] == "pc" && seg[3] == "class" && seg[5] == "handover" {
        let id = url::form_urlencoded::parse(format!("x={}", seg[4]).as_bytes()).next().map(|(_, v)| v.into_owned()).unwrap_or_default();
        if seg.len() == 6 {
            let Some(h) = s.handover.get(&id) else { return j(404, json!({ "error": "no handover", "code": "HANDOVER_NONE" })) };
            let part = query.get("part").cloned().unwrap_or_default();
            let page = qn("page") as usize;
            let rows = match part.as_str() {
                "enrollments" => &h.enrollments,
                "attendance" => &h.attendance,
                _ => &h.notices,
            };
            let size = 2;
            let slice: Vec<Value> = rows.iter().skip(page * size).take(size).cloned().collect();
            return j(200, json!({ "ok": true, "part": part, "rows": slice, "page": page, "more": (page + 1) * size < rows.len(), "counts": h.counts, "hash": h.hash }));
        }
        if seg.len() == 7 && seg[6] == "ack" {
            let mut a = Map::new();
            a.insert("classId".into(), json!(id));
            for (k, v) in body.as_object().cloned().unwrap_or_default() {
                a.insert(k, v);
            }
            s.handover_acks.push(Value::Object(a));
            let Some(h) = s.handover.get_mut(&id) else { return j(409, json!({ "error": "mismatch", "code": "HANDOVER_MISMATCH", "server": { "counts": null, "hash": null } })) };
            let cm = ["attendance", "enrollments", "notices"].iter().all(|k| body["counts"][k].as_i64() == h.counts[k].as_i64());
            if !cm || body["hash"].as_str().unwrap_or("") != h.hash {
                return j(409, json!({ "error": "mismatch", "code": "HANDOVER_MISMATCH", "server": { "counts": h.counts, "hash": h.hash } }));
            }
            h.deleted = true;
            return j(200, json!({ "ok": true, "deleted": { "attendance": h.attendance.len(), "enrollments": h.enrollments.len(), "instructorCodes": 0, "notices": h.notices.len(), "classes": 1 } }));
        }
    }
    if path == "/api/pc/retention/proposal" {
        return match &s.retention {
            Some(r) => j(200, json!({ "ok": true, "proposalId": r.proposal_id, "termsHash": "th", "window": { "keepFrom": "2026-09-01" }, "expiresAt": "x", "skipped": {},
                "buckets": r.buckets.iter().map(|b| json!({ "key": b["key"], "classId": b["classId"], "month": b.get("month").cloned().unwrap_or(Value::Null), "kind": b["kind"], "counts": b["counts"], "hash": b["hash"] })).collect::<Vec<_>>() })),
            None => j(200, json!({ "ok": true, "proposalId": null, "buckets": [] })),
        };
    }
    if path == "/api/pc/retention/slice" {
        let r = s.retention.as_ref().unwrap();
        if query.get("proposalId") != Some(&r.proposal_id) {
            return j(409, json!({ "code": "RETENTION_STALE", "reason": "unknown" }));
        }
        let b = r.buckets.iter().find(|x| x["key"].as_str() == query.get("key").map(|s| s.as_str())).cloned().unwrap_or(json!({}));
        return j(200, json!({ "ok": true, "key": b.get("key"), "counts": b.get("counts"), "hash": b.get("hash"), "rows": b.get("rows").cloned().unwrap_or(json!({})) }));
    }
    if path == "/api/pc/retention/commit" {
        s.retention_commits.push(body.clone());
        let Some(r) = s.retention.as_ref() else { return j(409, json!({ "error": "stale", "code": "RETENTION_STALE", "reason": "unknown" })) };
        if body["proposalId"].as_str() != Some(&r.proposal_id) {
            return j(409, json!({ "error": "stale", "code": "RETENTION_STALE", "reason": "unknown" }));
        }
        if !tc_pc::js::truthy(&body["backupAt"]) {
            return j(409, json!({ "error": "backup", "code": "BACKUP_STALE", "reason": "missing" }));
        }
        if r.window_moved {
            return j(409, json!({ "error": "moved", "code": "RETENTION_STALE", "reason": "window-moved" }));
        }
        let bad: Vec<Value> = r.buckets.iter().filter(|x| body["hashes"][x["key"].as_str().unwrap()] != x["hash"]).map(|x| x["key"].clone()).collect();
        if !bad.is_empty() {
            return j(409, json!({ "error": "mismatch", "code": "RETENTION_MISMATCH", "buckets": bad }));
        }
        return j(200, json!({ "ok": true, "runId": "run-1", "replay": false, "deleted": { "attendance": 1 } }));
    }
    j(404, json!({ "error": "not found" }))
}

pub async fn start() -> Fake {
    let notify = Arc::new(Notify::new());
    let st = Arc::new(Mutex::new(FakeState { notify: Some(notify.clone()), ..Default::default() }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let fake = Fake { st, notify, url };
    let f2 = fake.clone();
    let app = axum::Router::new().fallback(move |m: Method, u: Uri, h: HeaderMap, b: Bytes| {
        let f = f2.clone();
        async move { handle(f, m, u, h, b).await }
    });
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    fake
}
