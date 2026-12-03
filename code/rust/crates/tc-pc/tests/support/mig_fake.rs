//! 시험용 가짜 서버 — agent/src/pc/migration/fake-server.mjs 를 axum 으로 옮겼다(bootstrap·done 만).
#![allow(dead_code)]

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Router;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tc_pc::js;
use tc_pc::migration::{hash_rows, PARTS};

pub struct FakeState {
    pub data: Value,
    pub page_size: usize,
    pub fail_at: Option<u64>,
    pub tamper: HashMap<String, String>,
    pub approval_code: String,
    pub sync_key: String,
    pub inbox_seq: i64,
    pub mode: String,
    pub install_id: Option<String>,
    pub requests: u64,
    pub done_calls: Vec<Value>,
    pub log: Vec<String>,
    pub finished: bool,
    pub done_failures: Vec<String>,
    pub approval_expired: bool,
}
pub type Shared = Arc<Mutex<FakeState>>;

pub struct FakeOpts {
    pub page_size: usize,
    pub fail_at: Option<u64>,
    pub tamper: Vec<(&'static str, &'static str)>,
    pub mode: &'static str,
    pub done_failures: Vec<&'static str>,
}
impl Default for FakeOpts {
    fn default() -> Self {
        FakeOpts { page_size: 2, fail_at: None, tamper: vec![], mode: "pc-migrating", done_failures: vec![] }
    }
}

pub const REAL_NAME: &str = "가상실명표식";

/// pc-migration.test.mjs dataset() — 칸 순서 그대로(해시 입력).
pub fn dataset() -> Value {
    serde_json::from_str(&format!(
        r#"{{
    "classes": [
      {{ "id": "sAAAAAAAAA", "name": "노래교실", "term": null, "day": "화", "recurrence": "weekly", "anchorDate": null, "time": "10:00", "startTime": null, "endTime": null, "place": "강당", "tch": "강사A", "mgr": "담당", "cap": 20, "enr": 2, "wait": 0, "rowVersion": "2026-10-01T00:00:00.000Z" }},
      {{ "id": "sBBBBBBBBB", "name": "요가", "term": null, "day": "목", "recurrence": "weekly", "anchorDate": null, "time": "14:00", "startTime": null, "endTime": null, "place": null, "tch": null, "mgr": null, "cap": 10, "enr": 0, "wait": 0, "rowVersion": "2026-10-01T00:00:00.000Z" }},
      {{ "id": "sCCCCCCCCC", "name": "서예", "term": null, "day": "금", "recurrence": "weekly", "anchorDate": null, "time": "09:00", "startTime": null, "endTime": null, "place": null, "tch": null, "mgr": null, "cap": 5, "enr": 1, "wait": 0, "rowVersion": "2026-10-01T00:00:00.000Z" }}
    ],
    "terms": {{ "terms": [{{ "id": "t1", "name": "2026 2학기", "start": "2026-09-01", "end": "2026-12-20", "sort": 0 }}], "classTerms": [{{ "classId": "sCCCCCCCCC", "start": "2026-09-15", "end": "2026-12-01" }}], "breaks": [{{ "id": 7, "scope": "term", "ownerId": "t1", "name": "추석", "start": "2026-10-03", "end": "2026-10-06", "sort": 0 }}, {{ "id": 9, "scope": "class", "ownerId": "sCCCCCCCCC", "name": "휴강", "start": "2026-11-01", "end": "2026-11-02", "sort": 0 }}] }},
    "members": [
      {{ "memberNo": "12", "name": "김둘" }},
      {{ "memberNo": "M100001", "name": "{REAL}" }},
      {{ "memberNo": "M100003", "name": "", "nameBroken": true }},
      {{ "memberNo": "M100004", "name": "최넷" }}
    ],
    "enrollments": [
      {{ "classId": "sAAAAAAAAA", "memberNo": "12", "status": "active" }},
      {{ "classId": "sAAAAAAAAA", "memberNo": "M100001", "status": "active" }},
      {{ "classId": "sBBBBBBBBB", "memberNo": "M100003", "status": "inactive" }},
      {{ "classId": "sCCCCCCCCC", "memberNo": "M100004", "status": "active" }}
    ],
    "attendance": [
      {{ "classId": "sAAAAAAAAA", "memberNo": "12", "roundNo": 5, "sessionDate": "2026-10-06", "status": "결석", "recordedAt": "2026-10-06T01:00:00.000Z", "recordedBy": "tch" }},
      {{ "classId": "sAAAAAAAAA", "memberNo": "M100001", "roundNo": 5, "sessionDate": "2026-10-06", "status": "출석", "recordedAt": "2026-10-06T01:00:00.000Z", "recordedBy": "tch" }},
      {{ "classId": "sAAAAAAAAA", "memberNo": "M100001", "roundNo": 10, "sessionDate": "2026-10-13", "status": null, "recordedAt": null, "recordedBy": null }},
      {{ "classId": "sBBBBBBBBB", "memberNo": "M100003", "roundNo": 2, "sessionDate": "2026-10-09", "status": "출석", "recordedAt": "2026-10-09T01:00:00.000Z", "recordedBy": "tch" }},
      {{ "classId": "sCCCCCCCCC", "memberNo": "M100004", "roundNo": 1, "sessionDate": "2026-10-10", "status": "공결", "recordedAt": "2026-10-10T01:00:00.000Z", "recordedBy": "web" }}
    ],
    "notices": [{{ "classId": "sAAAAAAAAA", "memberNo": "12", "sessionDate": "2026-10-06", "submittedAt": "2026-10-05T00:00:00Z", "method": "web" }}],
    "interventions": [
      {{ "id": "1", "classId": "sAAAAAAAAA", "memberNo": "12", "sessionDate": "2026-10-06", "action": "유선연락", "reasons": ["건강"], "recordedBy": "staff", "recordedAt": "2026-10-06T03:00:00.000Z", "deletedAt": null }},
      {{ "id": "2", "classId": "sAAAAAAAAA", "memberNo": "12", "sessionDate": "2026-09-29", "action": "보류", "reasons": [], "recordedBy": "staff", "recordedAt": "2026-09-29T03:00:00.000Z", "deletedAt": "2026-09-30T00:00:00.000Z" }}
    ],
    "analysisContext": {{ "scheduleWindows": [{{ "member_no": "M100001", "start_date": "2026-09-01", "end_date": "2026-12-20" }}], "expectedSessions": [{{ "member_no": "M100001", "n": 3 }}] }}
  }}"#,
        REAL = REAL_NAME
    ))
    .unwrap()
}

fn rows_of(data: &Value, part: &str) -> Vec<Value> {
    match part {
        "terms" => vec![data.get("terms").cloned().unwrap_or(json!({ "terms": [], "classTerms": [], "breaks": [] }))],
        "analysisContext" => vec![data.get("analysisContext").cloned().unwrap_or(json!({ "scheduleWindows": [], "expectedSessions": [] }))],
        p => data.get(p).and_then(|v| v.as_array()).cloned().unwrap_or_default(),
    }
}
fn send(status: u16, body: Value) -> Response {
    let mut r = (StatusCode::from_u16(status).unwrap(), js::stringify(&body)).into_response();
    r.headers_mut().insert("content-type", "application/json".parse().unwrap());
    r
}
fn err(status: u16, code: &str, error: &str, extra: Value) -> Response {
    let mut b = json!({ "ok": false, "error": error, "code": code });
    if let Value::Object(m) = extra {
        for (k, v) in m {
            b[k] = v;
        }
    }
    send(status, b)
}

async fn handle(State(s): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, Query(q): Query<HashMap<String, String>>, body: Bytes) -> Response {
    let mut st = s.lock().unwrap();
    st.requests += 1;
    st.log.push(format!("{} {}", method, uri.path()));
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("");
    if auth != format!("Bearer {}", st.sync_key) {
        return err(401, "SYNC_KEY", "동기화 키", Value::Null);
    }
    let is_done = method == Method::POST && uri.path() == "/api/pc/bootstrap/done";
    if st.mode != "pc-migrating" && !(is_done && st.mode == "pc") {
        let m = format!("이 기관은 PC 원본 모드가 아닙니다(data_mode={}).", st.mode);
        return err(403, "PC_MODE_OFF", &m, Value::Null);
    }
    let install = headers.get("x-pc-install").and_then(|v| v.to_str().ok()).unwrap_or("").trim().to_string();
    if install.is_empty() || !install.chars().all(|c| c.is_ascii_alphanumeric() || "_.:-".contains(c)) {
        return err(400, "PC_INSTALL_REQUIRED", "X-PC-Install", Value::Null);
    }
    if st.install_id.as_ref().map(|i| i != &install).unwrap_or(false) {
        return err(403, "PC_INSTALL_MISMATCH", "다른 PC", Value::Null);
    }
    if st.install_id.is_none() {
        st.install_id = Some(install);
    }
    if st.fail_at == Some(st.requests) {
        return err(500, "FAIL_AT", "일부러 실패", Value::Null);
    }
    if method == Method::GET && uri.path() == "/api/pc/bootstrap" {
        if q.get("code") != Some(&st.approval_code) {
            return err(403, "APPROVAL_CODE", "승인 코드가 틀렸거나 만료되었습니다.", Value::Null);
        }
        let part = q.get("part").cloned().unwrap_or_default();
        let page: usize = q.get("page").and_then(|p| p.parse().ok()).unwrap_or(0);
        if !PARTS.contains(&part.as_str()) {
            return err(400, "BAD_QUERY", "part", Value::Null);
        }
        let all = rows_of(&st.data, &part);
        let slice: Vec<Value> = all.iter().skip(page * st.page_size).take(st.page_size).cloned().collect();
        let mut count = all.len();
        let mut hash = hash_rows(&all);
        match st.tamper.get(&part).map(|s| s.as_str()) {
            Some("hash") => hash = "0".repeat(64),
            Some("count") => count += 1,
            _ => {}
        }
        let broken = if part == "members" { all.iter().filter(|r| js::truthy(r.get("nameBroken").unwrap_or(&Value::Null))).count() } else { 0 };
        return send(200, json!({ "ok": true, "part": part, "rows": slice, "page": page, "more": (page + 1) * st.page_size < all.len(), "counts": { "rows": count, "broken": broken }, "hash": hash, "inboxSeq": st.inbox_seq }));
    }
    if is_done {
        let Ok(body) = serde_json::from_slice::<Value>(&body) else { return err(400, "BAD_JSON", "JSON", Value::Null) };
        st.done_calls.push(body.clone());
        let n_interventions = rows_of(&st.data, "interventions").len();
        if st.mode == "pc" {
            if body["code"].as_str() == Some(st.approval_code.as_str()) && !st.approval_expired {
                if st.done_failures.first().map(|s| s.as_str()) == Some("BOOTSTRAP_INCOMPLETE") {
                    st.done_failures.remove(0);
                    return err(503, "BOOTSTRAP_INCOMPLETE", "모드는 pc 이지만 기관 DB 마무리가 아직 안 됐습니다.", Value::Null);
                }
                if !st.finished {
                    st.finished = true;
                    return send(200, json!({ "ok": true, "replayed": true, "mode": "pc", "purgedInterventions": n_interventions }));
                }
                return send(200, json!({ "ok": true, "replayed": true, "mode": "pc" }));
            }
            return err(403, "PC_MODE_OFF", "이미 PC 원본 모드입니다(승인 코드 만료).", Value::Null);
        }
        if body["code"].as_str() != Some(st.approval_code.as_str()) {
            return err(403, "APPROVAL_CODE", "승인 코드가 틀렸거나 만료되었습니다.", Value::Null);
        }
        let mut mismatch = vec![];
        for part in PARTS {
            let all = rows_of(&st.data, part);
            let h = hash_rows(&all);
            if body["hashes"][part].as_str() != Some(h.as_str()) || js::to_number(&body["counts"][part]) != all.len() as f64 {
                mismatch.push(json!({ "part": part, "server": { "rows": all.len(), "hash": h } }));
            }
        }
        if !mismatch.is_empty() {
            return err(409, "BOOTSTRAP_MISMATCH", "PC 가 받은 것과 서버 집계가 다른 부분이 있습니다.", json!({ "mismatch": mismatch }));
        }
        let fail = if st.done_failures.is_empty() { None } else { Some(st.done_failures.remove(0)) };
        match fail.as_deref() {
            Some("CONTROL_DOWN") => return err(503, "CONTROL_DOWN", "컨트롤 DB 모드 전환에 실패했습니다.", Value::Null),
            Some("BOOTSTRAP_INCOMPLETE") => {
                st.mode = "pc".into();
                st.finished = false;
                return err(503, "BOOTSTRAP_INCOMPLETE", "모드는 pc 로 바뀌었지만 기관 DB 마무리가 실패했습니다.", Value::Null);
            }
            _ => {}
        }
        st.finished = true;
        st.mode = "pc".into();
        return send(200, json!({ "ok": true, "mode": "pc", "purgedInterventions": n_interventions }));
    }
    err(404, "NOT_FOUND", "no route", Value::Null)
}

pub struct Fake {
    pub state: Shared,
    pub base: String,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Fake {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Fake {
    pub fn st(&self) -> std::sync::MutexGuard<'_, FakeState> {
        self.state.lock().unwrap()
    }
}

pub async fn start(o: FakeOpts) -> Fake {
    let state: Shared = Arc::new(Mutex::new(FakeState {
        data: dataset(),
        page_size: o.page_size,
        fail_at: o.fail_at,
        tamper: o.tamper.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(),
        approval_code: "12345678".into(),
        sync_key: "tcsync_test".into(),
        inbox_seq: 42,
        mode: o.mode.into(),
        install_id: None,
        requests: 0,
        done_calls: vec![],
        log: vec![],
        finished: o.mode == "pc",
        done_failures: o.done_failures.iter().map(|s| s.to_string()).collect(),
        approval_expired: false,
    }));
    let app = Router::new().fallback(handle).with_state(state.clone());
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    Fake { state, base, task }
}
