//! 담당자 화면 서버 + 브릿지 (agent/src/pc/app/web.mjs, agent/src/bridge.mjs PC브릿지라우트). 127.0.0.1 전용.
//! 라우팅 순서를 JS(express)와 같게 하려고 한 처리기에서 직접 나눈다: 브릿지(준비됨일 때만) → 로컬 가드 → /api → 정적 파일.

use super::session;
use super::index::{App, Core};
use super::plan_view::{plan_detail, META_DEFERRED};
use crate::error::{ErrKind, PcError, Result};
use crate::js;
use axum::body::{to_bytes, Body, Bytes};
use axum::http::{HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::response::Response;
use serde_json::{json, Map, Value};
use std::sync::Arc;

pub const FILE_LOCKED_TEXT: &str = "엑셀 파일을 닫고 다시 눌러 주세요.";
const BACKUP_MAX_AGE_MS: i64 = 24 * 3600 * 1000;
const CONFLICT_DAYS: i64 = 30;
const CONFLICT_STATUS: &[&str] = &[
    "RETENTION_BLOCKED", "RETENTION_STALE", "RETENTION_MISMATCH", "PLAN_STALE", "NO_PLAN", "FILE_LOCKED", "SNAPSHOT_MISSING", "SHEET_MISSING", "FILE_UNREADABLE", "NOT_READY", "backup_required",
];
pub const EDIT_FILES: &[&str] = &["현재출석.xlsx", "수업.csv", "참여자.csv", "출결.csv", "읽어주세요.txt"];

#[derive(rust_embed::RustEmbed)]
#[folder = "../../../agent/web/pc/"]
struct Assets;

fn label(k: &str) -> String {
    match k {
        "institution" => "기관코드(institution)",
        "db" => "원본 DB 파일(db)",
        "server" => "서버 주소(server)",
        "syncKey" => "동기화 키(syncKey)",
        "backupDirectory" => "백업 폴더(backupDirectory)",
        "excelDirectory" => "엑셀 폴더(excelDirectory)",
        "webOrigin" => "기관 웹 주소(webOrigin)",
        other => other,
    }
    .to_string()
}

/// 준비 전 화면 상태(키 값은 싣지 않는다).
pub fn setup_state(app: &App) -> Value {
    let conf = &app.conf;
    let reason = app.ready.get("reason").and_then(|v| v.as_str()).unwrap_or("");
    let why = match reason {
        "config" => "설정 파일에 빠진 값이 있습니다.".to_string(),
        "no-db" => "원본 DB 가 아직 없습니다. 초기 이행을 먼저 해 주세요.".into(),
        "not-bootstrapped" => "원본 DB 는 있지만 서버에서 자료를 다 받지 못했습니다(이행 전 또는 중단). 초기 이행을 마쳐 주세요.".into(),
        "store-error" => format!("원본 DB 를 열지 못했습니다: {}", app.ready.get("error").and_then(|v| v.as_str()).unwrap_or("")),
        _ => "준비가 끝나지 않았습니다.".into(),
    };
    let name = if !conf.institution_name.is_empty() { conf.institution_name.clone() } else { conf.institution.clone() };
    json!({
        "ok": true, "mode": "pc", "준비": false, "이유": why, "이유코드": app.ready.get("reason").cloned().unwrap_or(Value::Null),
        "기관": name, "설정파일": conf.file,
        "설치ID": if conf.pc_install_id.is_empty() { Value::Null } else { json!(conf.pc_install_id) },
        "설정필요": { "빠짐": conf.missing.iter().map(|k| label(k)).collect::<Vec<_>>(), "문제": conf.problems },
        "폴더": { "db": conf.db, "백업": conf.backup_directory, "엑셀": conf.excel_directory },
        "이행": { "완료": false, "안내": super::migration_hint::cli_hint(conf, &app.exe) },
    })
}

fn opt(v: &Value) -> Value {
    if js::truthy(v) {
        v.clone()
    } else {
        Value::Null
    }
}

/// /api/state — 준비됨.
pub fn ready_state(app: &App, core: &Core, st: &crate::store::PcStore) -> Result<Value> {
    let conf = &app.conf;
    let now = (core.now)();
    let s = core.sync.status(st);
    let latest = st.latest_backup()?;
    let bstate = core.backup.state();
    let backup_at: Value = bstate.at.clone().map(Value::String).or_else(|| latest.as_ref().and_then(|l| l.get("at").cloned())).unwrap_or(Value::Null);
    let backup_stale = match backup_at.as_str().and_then(js::parse_ms) {
        None => true,
        Some(t) => now.timestamp_millis() - t > BACKUP_MAX_AGE_MS,
    };
    let name = |no: &str| -> String { st.get_member(no).ok().flatten().and_then(|m| m.get("name").and_then(|v| v.as_str()).map(|s| s.to_string())).unwrap_or_default() };
    let class_name = |id: &str| -> String {
        st.get_class(id).ok().flatten().and_then(|c| c.get("name").and_then(|v| v.as_str()).map(|s| s.to_string())).unwrap_or_else(|| id.to_string())
    };
    let mut pend = vec![];
    for p in st.list_pending_deletes(true)? {
        let key = js::to_js_string(js::get(&Value::Object(p.clone()), "key"));
        let parts: Vec<&str> = key.split('|').collect();
        let (c, m, d) = (parts.first().copied().unwrap_or(""), parts.get(1).copied().unwrap_or(""), parts.get(2).copied().unwrap_or(""));
        let att = st.get_attendance(c, m, d)?;
        pend.push(json!({ "키": p["key"], "날짜": d, "수업명": class_name(c), "회원번호": m, "이름": name(m),
            "상태": att.and_then(|a| a.get("status").filter(|v| !v.is_null()).cloned()).unwrap_or(json!("")), "등록": p["seen_at"] }));
    }
    let since = js::iso(now - chrono::Duration::days(CONFLICT_DAYS));
    let mut conflicts = vec![];
    for c in st.list_conflicts(200, Some(&since))? {
        let key = js::to_js_string(&c["key"]);
        let parts: Vec<&str> = key.split('|').collect();
        let member_key = parts.len() == 1;
        let (cid, m, d) = if member_key { ("", parts[0], "") } else { (parts.first().copied().unwrap_or(""), parts.get(1).copied().unwrap_or(""), parts.get(2).copied().unwrap_or("")) };
        conflicts.push(json!({ "id": c["id"], "키": c["key"], "항목": c["field"], "수업명": if member_key { String::new() } else { class_name(cid) }, "회원번호": m, "이름": name(m), "날짜": d,
            "PC값": c["pc_value"], "웹값": c["web_value"], "시각": c["at"], "선택": c["chosen"], "열림": c["chosen"].is_null() }));
    }
    let open_conflicts = conflicts.iter().filter(|c| c["열림"] == json!(true)).count();
    let mut handovers = vec![];
    for h in st.list_handovers(false)? {
        let cid = js::to_js_string(&h["class_id"]);
        let items = if h["status"] == json!("mismatch") {
            h["counts"].get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default().iter().map(|it| {
                let mno = js::to_js_string(js::get(it, "memberNo"));
                json!({ "키": it.get("key"), "종류": if js::get(it, "kind") == "attendance" { "출결" } else { "등록" }, "회원번호": it.get("memberNo"), "이름": name(&mno),
                    "날짜": opt(js::get(it, "sessionDate")).as_str().map(|s| json!(s)).unwrap_or(json!("")),
                    "PC값": it.get("pc").and_then(|p| p.get("status")).cloned().unwrap_or(Value::Null),
                    "서버값": match it.get("server") { Some(sv) if js::truthy(sv) => sv.get("status").cloned().unwrap_or(Value::Null), _ => json!("(서버에 없음)") } })
            }).collect::<Vec<_>>()
        } else { vec![] };
        handovers.push(json!({ "classId": h["class_id"], "수업명": class_name(&cid), "상태": h["status"], "건수": h["counts"], "요청": h["requested_at"], "확인": h["acked_at"],
            "최근": s.get("handovers").and_then(|x| x.get(&cid)).cloned().unwrap_or(Value::Null), "미확정": items }));
    }
    let retention = s.get("retention").cloned().unwrap_or(Value::Null);
    let blockers = crate::sync::retention_blockers(st, &js::iso(now))?;
    let last_analysis = st.get_analysis_result(None)?;
    let day = js::truthy(js::get(&s, "day"));
    let poll_stale = match js::get(&s, "lastPollAt").as_str().and_then(js::parse_ms) {
        None => true,
        Some(t) => now.timestamp_millis() - t > if day { 90_000 } else { 360_000 },
    };
    let pending = core.pending.lock().unwrap().clone();
    let astate = core.analysis_state.lock().unwrap().clone();
    let has_proposal = js::truthy(js::get(&retention, "proposalId"));
    let proposal = if has_proposal {
        json!({ "proposalId": retention["proposalId"], "일치": js::truthy(js::get(&retention, "ok")),
            "묶음": retention.get("buckets").and_then(|v| v.as_array()).cloned().unwrap_or_default().iter().map(|b| json!({
                "키": b.get("key"), "수업명": class_name(&js::to_js_string(js::get(b, "classId"))), "월": b.get("month"), "종류": b.get("kind"),
                "서버": opt(b.get("server").map(|x| js::get(x, "counts")).unwrap_or(&Value::Null)),
                "PC": opt(b.get("pc").map(|x| js::get(x, "counts")).unwrap_or(&Value::Null)), "일치": js::truthy(js::get(b, "match")) })).collect::<Vec<_>>(),
            "대조시각": retention.get("checkedAt"), "창": opt(js::get(&retention, "window")) })
    } else {
        Value::Null
    };
    let name_inst = if !conf.institution_name.is_empty() { conf.institution_name.clone() } else { conf.institution.clone() };
    let dyn_ip = opt(js::get(&s, "ipBlocked"));
    Ok(json!({
        "ok": true, "mode": "pc", "준비": true, "기관": name_inst, "institution": conf.institution,
        "폴더": { "db": conf.db, "백업": conf.backup_directory, "엑셀": conf.excel_directory },
        "연결코드": format!("{}.{}", app.port(), conf.bridge_token), "기관주소": conf.web_origin,
        "설치ID": if conf.pc_install_id.is_empty() { Value::Null } else { json!(conf.pc_install_id) },
        "이행": { "완료": true, "시각": st.get_meta("bootstrap_at")? },
        "동기화": { "돌고있음": s.get("running"), "모드": s.get("mode"), "마지막poll": s.get("lastPollAt"), "마지막ack": s.get("lastAckAt"), "마지막push": s.get("lastPushAt"),
            "오류": s.get("lastError"), "후퇴ms": s.get("backoffMs"), "제한해제": s.get("rateLimitedUntil"), "IP차단": dyn_ip,
            "미확인": s.get("inboxUnacked"), "미전송": s.get("outboxPending"), "거절": if js::truthy(js::get(&s, "pushRejectedOpen")) { s["pushRejectedOpen"].clone() } else { json!(0) },
            "오프라인": poll_stale || js::truthy(js::get(&s, "lastError")), "반영": s.get("events"), "대행답": s.get("queriesAnswered") },
        "백업": { "시각": backup_at, "오류": bstate.error, "진행중": bstate.running, "오래됨": backup_stale },
        "충돌": conflicts, "열린충돌": open_conflicts, "삭제대기": pend, "삭제대기미룸": st.get_meta(META_DEFERRED)?, "이관": handovers,
        "정리": {
            "제안": proposal, "없음": js::truthy(js::get(&retention, "empty")), "오류": opt(js::get(&retention, "error")), "거절": opt(js::get(&retention, "rejected")),
            "막힘": blockers, "백업필요": blockers.iter().any(|b| b.contains("백업")),
            "가능": has_proposal && js::truthy(js::get(&retention, "ok")) && blockers.is_empty(),
        },
        "폴더동기화": { "계획": pending.plan.as_ref().map(plan_detail).unwrap_or(Value::Null), "요약": pending.summary, "만든시각": pending.created_at,
            "마지막": st.get_meta("excel.last_sync_at")?, "마지막반영": st.get_meta("excel.last_apply_at")? },
        "분석": { "최근달": last_analysis.as_ref().map(|r| r["month"].clone()).unwrap_or(Value::Null), "받은시각": last_analysis.as_ref().map(|r| r["received_at"].clone()).unwrap_or(Value::Null),
            "자동제출달": st.get_meta(super::analysis_schedule::META_AUTO_MONTH)?, "오류": astate.last_error, "진행중": astate.running, "시각": astate.last_at },
        "권한경고": core.permission_warning,
    }))
}

// ── 응답 도우미 ─────────────────────────────────────────
fn resp(status: u16, body: Body, ctype: &str) -> Response {
    let mut r = Response::new(body);
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    r.headers_mut().insert("content-type", HeaderValue::from_str(ctype).unwrap());
    // 브라우저가 본문을 다른 형식(HTML 등)으로 짐작해 실행하지 않게 한다.
    r.headers_mut().insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    r
}
/// 없는 경로 응답(Express 기본 "Cannot GET /x" 문구). 요청 경로를 되비추므로 반드시 text/plain —
/// HTML 로 보내면 `/<script>…` 같은 경로가 화면에서 실행된다(보안 검토 지적). CSP 로 한 번 더 막는다.
fn not_found(method: &str, path: &str) -> Response {
    let mut r = resp(404, Body::from(format!("Cannot {} {}", method, path)), "text/plain; charset=utf-8");
    r.headers_mut().insert("content-security-policy", HeaderValue::from_static("default-src 'none'"));
    r
}
fn jr(status: u16, v: &Value) -> Response {
    resp(status, Body::from(js::stringify(v)), "application/json; charset=utf-8")
}
fn no_store(mut r: Response) -> Response {
    r.headers_mut().insert("cache-control", HeaderValue::from_static("no-store"));
    r
}
fn herr(status: u16, msg: &str, code: Option<&str>) -> PcError {
    PcError::new(code.unwrap_or(""), msg).with_status(status)
}
fn code_or_null(e: &PcError) -> Value {
    if e.code.is_empty() {
        Value::Null
    } else {
        json!(e.code)
    }
}

/// 화면 API 오류 사상 (web.mjs fail).
pub fn fail(log: &super::index::LogFn, e: &PcError) -> Response {
    if e.is_network() {
        return jr(503, &json!({ "ok": false, "error": "서버에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 눌러 주세요.", "code": "OFFLINE", "detail": null }));
    }
    let is_http = matches!(e.kind, ErrKind::Http { .. });
    let code = code_or_null(e);
    let status = if is_http {
        502
    } else {
        e.status.unwrap_or(if CONFLICT_STATUS.contains(&e.code.as_str()) { 409 } else { 400 })
    };
    let error = if e.code == "FILE_LOCKED" {
        FILE_LOCKED_TEXT.to_string()
    } else if is_http {
        let c = if e.code.is_empty() { e.http_status().map(|s| s.to_string()).unwrap_or_default() } else { e.code.clone() };
        format!("서버가 요청을 받지 않았습니다({}). 잠시 뒤 다시 눌러 주세요.", c)
    } else {
        e.message.clone()
    };
    if status >= 500 {
        log("error", &format!("화면 처리 오류: {}", e.message));
    }
    let detail = match e.extra.get("blockers") {
        Some(b) if js::truthy(b) => b.clone(),
        _ => opt(&e.detail),
    };
    jr(status, &json!({ "ok": false, "error": error, "code": code, "detail": detail }))
}

impl App {
    pub fn port(&self) -> i64 {
        self.bound_port.lock().unwrap().map(|p| p as i64).unwrap_or(self.conf.port)
    }
}

fn host_ok(headers: &HeaderMap, port: i64) -> Option<String> {
    let host = headers.get("host").and_then(|h| h.to_str().ok())?.to_string();
    if host == format!("localhost:{}", port) || host == format!("127.0.0.1:{}", port) {
        Some(host)
    } else {
        None
    }
}
/// bridge.mjs 로컬요청(req) + 상태를 바꾸는 요청(GET·HEAD 밖)은 Origin 필수 — Origin 없는 POST(다른 계정의 스크립트·curl)를 막는다.
fn local_request(method: &Method, headers: &HeaderMap, port: i64) -> bool {
    let Some(host) = host_ok(headers, port) else { return false };
    match headers.get("origin").and_then(|o| o.to_str().ok()) {
        None => method == Method::GET || method == Method::HEAD,
        Some(o) => o == format!("http://{}", host),
    }
}

fn parse_json_body(headers: &HeaderMap, bytes: &Bytes) -> std::result::Result<Value, Response> {
    let ct = headers.get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    if !ct.contains("json") || bytes.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(bytes).map_err(|_| jr(400, &json!({ "ok": false, "error": "요청 본문(JSON)을 읽지 못했습니다." })))
}

fn query_map(uri: &axum::http::Uri) -> Map<String, Value> {
    let mut m = Map::new();
    if let Some(q) = uri.query() {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            if !m.contains_key(k.as_ref()) {
                m.insert(k.into_owned(), json!(v.into_owned()));
            }
        }
    }
    m
}

pub async fn handle(app: Arc<App>, req: Request<Body>) -> Response {
    let (parts, body) = req.into_parts();
    let path = percent_decode(parts.uri.path());
    let port = app.port();
    // ① 브릿지(준비됨일 때만, 로컬 가드보다 먼저)
    if let Some(core) = app.core.clone() {
        if path == "/bridge" || path.starts_with("/bridge/") {
            if let Some(r) = bridge(&app, &core, &parts, body, &path[7..], port).await {
                return r;
            }
            return no_store(jr(403, &json!({ "ok": false, "error": "이 PC의 프로그램 화면에서 사용해 주세요." })));
        }
    }
    // ② 로컬 가드
    if !local_request(&parts.method, &parts.headers, port) {
        return no_store(jr(403, &json!({ "ok": false, "error": "이 PC의 프로그램 화면에서 사용해 주세요." })));
    }
    // ③ 다른 OS 계정 차단(session.rs): 화면 열기 링크 → 세션 쿠키. /api/* 와 화면 첫 장은 세션(또는 열쇠 헤더) 필수.
    let get = parts.method == Method::GET || parts.method == Method::HEAD;
    if path == "/launch" && get {
        let q = query_map(&parts.uri);
        return match q.get("t").and_then(|t| t.as_str()).and_then(|t| app.auth.redeem_now(t)) {
            Some(sid) => {
                let mut r = resp(303, Body::empty(), "text/plain; charset=utf-8");
                r.headers_mut().insert("location", HeaderValue::from_static("/"));
                r.headers_mut().insert("set-cookie", HeaderValue::from_str(&session::set_cookie_value(&sid)).unwrap());
                no_store(r)
            }
            None => no_store(resp(401, Body::from(session::LAUNCH_INVALID), "text/plain; charset=utf-8")),
        };
    }
    let hv = |k: &str| parts.headers.get(k).and_then(|v| v.to_str().ok());
    if !app.auth.check_now(hv("cookie"), hv(session::KEY_HEADER)) {
        // 가드는 정규 경로로만 판단한다(`//`·`/%2F`·`/index.html/`·`/INDEX.HTML` 이 첫 장으로 새지 않게 — guard_path).
        let gp = guard_path(&path);
        if gp == "/api" || gp.starts_with("/api/") {
            return no_store(jr(401, &json!({ "ok": false, "error": session::AUTH_REQUIRED, "code": "AUTH_REQUIRED" })));
        }
        if get && (gp == "/" || gp == "/index.html") {
            return no_store(resp(401, Body::from(session::AUTH_REQUIRED), "text/plain; charset=utf-8"));
        }
    }
    let r = match to_bytes(body, 1024 * 1024).await {
        Ok(bytes) => {
            if parts.method == Method::POST && bytes.len() > 256 * 1024 {
                jr(413, &json!({ "ok": false, "error": "요청이 너무 큽니다." }))
            } else {
                match parse_json_body(&parts.headers, &bytes) {
                    Err(r) => r,
                    Ok(b) => api(&app, &parts.method, &path, b).await,
                }
            }
        }
        Err(_) => jr(413, &json!({ "ok": false, "error": "요청이 너무 큽니다." })),
    };
    no_store(r)
}

/// 세션 가드용 정규 경로(JS web.mjs 가드경로 와 같은 규칙). 정적 파일 응답은 `//`·끝 `/`·(디버그 빌드·NTFS 에서) 대소문자를
/// 풀어 index.html 을 내주므로, 가드가 날것의 경로를 보면 첫 장이 세션 없이 새어 나간다(2026-11-25 적대 검증).
/// 입력은 %xx 를 이미 푼 경로. `\`→`/` → 소문자 → 조각마다 `:` 뒤 버림 → `..` 이면 한 칸 위로, 아니면 끝 `.`/공백을 버리고 빈 조각은 버림.
pub fn guard_path(decoded: &str) -> String {
    let lower = decoded.replace('\\', "/").to_lowercase();
    let mut out: Vec<&str> = vec![];
    for seg in lower.split('/') {
        let seg = seg.split(':').next().unwrap_or("");
        if seg == ".." {
            out.pop();
            continue;
        }
        let seg = seg.trim_end_matches(['.', ' ']);
        if !seg.is_empty() {
            out.push(seg);
        }
    }
    format!("/{}", out.join("/"))
}

fn percent_decode(s: &str) -> String {
    url::form_urlencoded::parse(format!("a={}", s.replace('+', "%2B")).as_bytes()).next().map(|(_, v)| v.into_owned()).unwrap_or_else(|| s.to_string())
}

fn static_file(path: &str) -> Response {
    let p = path.trim_start_matches('/');
    let p = if p.is_empty() { "index.html" } else { p };
    match Assets::get(p) {
        Some(f) => {
            let ct = match p.rsplit('.').next().unwrap_or("") {
                "html" => "text/html; charset=UTF-8",
                "js" | "mjs" => "text/javascript; charset=UTF-8",
                "css" => "text/css; charset=UTF-8",
                "json" => "application/json; charset=UTF-8",
                "svg" => "image/svg+xml",
                "png" => "image/png",
                "ico" => "image/x-icon",
                _ => "application/octet-stream",
            };
            resp(200, Body::from(f.data.into_owned()), ct)
        }
        None => not_found("GET", path),
    }
}

async fn api(app: &Arc<App>, method: &Method, path: &str, body: Value) -> Response {
    let log = app.log.clone();
    if method == Method::POST && path == "/api/shutdown" {
        let tx = app.shutdown_tx.lock().unwrap().clone();
        return match tx {
            None => jr(409, &json!({ "ok": false, "error": "이 실행 방식에서는 화면에서 끌 수 없습니다." })),
            Some(tx) => {
                // 응답을 먼저 보내고 끈다.
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    let _ = tx.send("API".into());
                });
                jr(200, &json!({ "ok": true, "종료": true }))
            }
        };
    }
    if method == Method::GET && path == "/api/state" {
        let v = match &app.core {
            None => Ok(setup_state(app)),
            Some(core) => match core.with_state_reader(|st| ready_state(app, core, st)) {
                // 동기화 루프가 네트워크 대기 중 잠금을 쥐고 있어도 기다리지 않는다(JS 와 같게).
                Some(v) => v,
                None => {
                    let st = core.store.lock().await;
                    ready_state(app, core, &st)
                }
            },
        };
        return match v {
            Ok(v) => jr(200, &v),
            Err(e) => {
                log("error", &format!("화면 상태 오류: {}", e.message));
                jr(500, &json!({ "ok": false, "error": "화면 상태를 만들지 못했습니다." }))
            }
        };
    }
    if method == Method::POST && path.starts_with("/api/") {
        let Some(core) = app.core.clone() else {
            if is_post_route(path) {
                return fail(&log, &herr(409, "아직 준비가 끝나지 않았습니다. 화면의 안내를 따라 주세요.", Some("NOT_READY")));
            }
            return not_found("POST", path);
        };
        if !is_post_route(path) {
            return not_found("POST", path);
        }
        return match post(app, &core, path, &body).await {
            Ok(r) => r,
            Err(e) => fail(&log, &e),
        };
    }
    if method == Method::GET || method == Method::HEAD {
        return static_file(path);
    }
    not_found(method.as_str(), path)
}

const POSTS: &[&str] = &[
    "/api/sync", "/api/backup/now", "/api/conflicts/resolve", "/api/pending-deletes/decide", "/api/pending-deletes/later", "/api/handover/retry", "/api/handover/unsynced",
    "/api/retention/check", "/api/retention/confirm", "/api/folder-sync", "/api/folder-sync/apply", "/api/folder-sync/discard", "/api/folder-sync/regenerate", "/api/analysis/submit",
];
fn is_post_route(p: &str) -> bool {
    POSTS.contains(&p)
}
fn s_body(b: &Value, k: &str) -> String {
    match b.get(k) {
        None | Some(Value::Null) => String::new(),
        Some(v) if !js::truthy(v) => String::new(),
        Some(v) => js::to_js_string(v),
    }
}

async fn post(app: &Arc<App>, core: &Arc<Core>, path: &str, b: &Value) -> Result<Response> {
    let ok = |v: Value| Ok(jr(200, &v));
    match path {
        "/api/sync" => {
            let n = core.sync_now().await?;
            ok(json!({ "ok": true, "받은사건": n }))
        }
        "/api/backup/now" => {
            let st = core.store.lock().await;
            let r = core.backup.backup_now(&st)?;
            ok(json!({ "ok": true, "시각": r.at }))
        }
        "/api/conflicts/resolve" => {
            let idn = js::to_number(js::get(b, "id"));
            let chosen = b.get("선택").and_then(|v| v.as_str()).unwrap_or("");
            if b.get("id").is_none() || !idn.is_finite() || idn.fract() != 0.0 || !["pc", "web"].contains(&chosen) {
                return Err(herr(400, "충돌 번호와 선택(pc/web)이 필요합니다.", None));
            }
            let id = idn as i64;
            if chosen == "web" {
                let r = match core.sync.resolve_conflict_with_web(id).await {
                    Ok(r) => r,
                    Err(e) => {
                        return Err(match e.code.as_str() {
                            "missing" => herr(404, "그 충돌 항목이 없습니다.", None),
                            "unsupported" => herr(409, &e.message, Some("unsupported")),
                            "CONFLICT_STALE" => herr(409, &e.message, Some("CONFLICT_STALE")),
                            _ => e,
                        })
                    }
                };
                return ok(json!({ "ok": true, "선택": chosen, "적용": opt(js::get(&r, "applied")), "올림": r.get("outbox").cloned().unwrap_or(Value::Null), "이미": js::truthy(js::get(&r, "already")) }));
            }
            let n = core.store.lock().await.resolve_conflict(id, chosen)?;
            if n == 0 {
                return Err(herr(404, "그 충돌 항목이 없습니다.", None));
            }
            ok(json!({ "ok": true, "선택": chosen }))
        }
        "/api/pending-deletes/decide" => {
            let keys: Vec<Value> = b.get("키들").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let decision = b.get("결정").and_then(|v| v.as_str()).unwrap_or("");
            if keys.is_empty() || keys.len() > 500 || !keys.iter().all(|k| k.as_str().map(|s| !s.is_empty()).unwrap_or(false)) || !["delete", "keep"].contains(&decision) {
                return Err(herr(400, "키들과 결정(delete/keep)이 필요합니다.", None));
            }
            {
                let st = core.store.lock().await;
                let waiting: std::collections::HashSet<String> = st.list_pending_deletes(true)?.iter().map(|p| js::to_js_string(&p["key"])).collect();
                if keys.iter().any(|k| !waiting.contains(k.as_str().unwrap())) {
                    return Err(herr(409, "화면에 보인 삭제 대기 목록이 바뀌었습니다. 다시 확인해 주세요.", Some("PENDING_STALE")));
                }
            }
            for k in &keys {
                core.sync.decide_delete(k.as_str().unwrap(), decision).await?;
            }
            let left = core.store.lock().await.list_pending_deletes(true)?.len();
            ok(json!({ "ok": true, "처리수": keys.len(), "남은대기": left }))
        }
        "/api/pending-deletes/later" => {
            let at = js::iso((core.now)());
            core.store.lock().await.set_meta(META_DEFERRED, Some(&at))?;
            ok(json!({ "ok": true, "미룬시각": at }))
        }
        "/api/handover/retry" => {
            let class_id = s_body(b, "classId");
            if class_id.is_empty() {
                return Err(herr(400, "classId 가 필요합니다.", None));
            }
            let r = core.sync.retry_handover(&class_id).await?;
            ok(json!({ "ok": true, "결과": r }))
        }
        "/api/handover/unsynced" => {
            let (class_id, key) = (s_body(b, "classId"), s_body(b, "key"));
            let choice = b.get("선택").and_then(|v| v.as_str()).unwrap_or("");
            if class_id.is_empty() || key.is_empty() || !["pc", "server"].contains(&choice) {
                return Err(herr(400, "classId·key·선택(pc/server)이 필요합니다.", None));
            }
            let r = core.sync.resolve_handover_unsynced(&class_id, &key, choice).await?;
            ok(json!({ "ok": true, "남은칸": r.get("remaining"), "이관": r.get("handover"), "올림": r.get("outbox") }))
        }
        "/api/retention/check" => {
            core.sync.check_retention().await?;
            let st = core.store.lock().await;
            let s = ready_state(app, core, &st)?;
            ok(json!({ "ok": true, "정리": s["정리"] }))
        }
        "/api/retention/confirm" => {
            let pid = s_body(b, "proposalId");
            if pid.is_empty() {
                return Err(herr(400, "확인한 정리 제안 번호가 필요합니다.", None));
            }
            let blockers = {
                let st = core.store.lock().await;
                crate::sync::retention_blockers(&st, &js::iso((core.now)()))?
            };
            if !blockers.is_empty() {
                return Err(herr(409, &blockers.join(" "), Some("RETENTION_BLOCKED")).with_extra(json!({ "blockers": blockers })));
            }
            let r = core.sync.confirm_retention(&pid).await?;
            let mut o = Map::new();
            o.insert("ok".into(), json!(true));
            if let Value::Object(m) = r {
                for (k, v) in m {
                    o.insert(k, v);
                }
            }
            ok(Value::Object(o))
        }
        "/api/folder-sync" => {
            let scope = { let s = s_body(b, "scope"); if s.is_empty() { "term".to_string() } else { s } };
            let r = core.folder_sync(&scope).await?;
            if !js::truthy(js::get(&r, "ok")) {
                let msg = { let m = s_body(&r, "message"); if m.is_empty() { "폴더 동기화를 하지 못했습니다.".to_string() } else { m } };
                let code = js::to_js_string(js::get(&r, "code"));
                return Err(PcError::new(if r.get("code").map(|c| c.is_null()).unwrap_or(true) { String::new() } else { code }, msg).with_detail(opt(js::get(&r, "detail"))).with_status(409));
            }
            let plan = js::get(&r, "plan");
            ok(json!({ "ok": true, "계획": if js::truthy(plan) { plan_detail(plan) } else { Value::Null }, "요약": opt(js::get(&r, "summary")), "재생성": opt(js::get(&r, "regenerated")),
                "첫동기화": js::truthy(js::get(&r, "firstSync")),
                "올림경고": if js::truthy(js::get(&r, "pushWarning")) { json!("PC 에서 고친 내용을 서버에 아직 올리지 못했습니다(서버 받기는 했습니다). 이 PC 원본에는 그대로 있고, 서버 연결이 돌아오면 저절로 올라갑니다.") } else { Value::Null } }))
        }
        "/api/folder-sync/apply" => {
            let mut choices = Map::new();
            if let Some(Value::Object(m)) = b.get("choices") {
                for (k, v) in m {
                    if v == "file" || v == "store" {
                        choices.insert(k.clone(), v.clone());
                    }
                }
            }
            let delete_ids: Vec<String> = b.get("deleteIds").and_then(|v| v.as_array()).map(|a| a.iter().map(js::to_js_string).collect()).unwrap_or_default();
            let plan_id = s_body(b, "planId");
            let mut r = core.apply_plan(&plan_id, &delete_ids, &choices, b.get("acceptFileAsTruth") == Some(&json!(true))).await?;
            let rok = js::truthy(js::get(&r, "ok"));
            if !rok && r.get("regenerateError").and_then(|x| x.get("code")) == Some(&json!("FILE_LOCKED")) {
                r["regenerateError"]["message"] = json!(FILE_LOCKED_TEXT);
            }
            if let Value::Object(m) = &mut r {
                let okv = m.get("ok").cloned();
                m.shift_remove("ok");
                if let Some(okv) = okv {
                    m.insert("ok".into(), okv);
                }
            }
            Ok(jr(if rok { 200 } else { 207 }, &r))
        }
        "/api/folder-sync/discard" => {
            core.clear_plan();
            ok(json!({ "ok": true }))
        }
        "/api/folder-sync/regenerate" => {
            let scope = { let s = s_body(b, "scope"); if s.is_empty() { "term".to_string() } else { s } };
            let r = core.regenerate(&scope).await?;
            let mut o = Map::new();
            o.insert("ok".into(), json!(true));
            if let Value::Object(m) = r {
                for (k, v) in m {
                    o.insert(k, v);
                }
            }
            ok(Value::Object(o))
        }
        "/api/analysis/submit" => {
            let month = match b.get("month") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if s.is_empty() => None,
                Some(v) => Some(js::to_js_string(v)),
            };
            if let Some(m) = &month {
                let bb = m.as_bytes();
                if !(bb.len() == 7 && bb[4] == b'-' && bb.iter().enumerate().all(|(i, c)| i == 4 || c.is_ascii_digit())) {
                    return Err(herr(400, "달은 YYYY-MM 형식이어야 합니다.", None));
                }
            }
            let r = core.submit_analysis(month.clone()).await?;
            let m = match r.get("month") {
                Some(v) if js::truthy(v) => v.clone(),
                _ => month.map(Value::String).unwrap_or(Value::Null),
            };
            ok(json!({ "ok": true, "month": m }))
        }
        _ => Ok(not_found("POST", path)),
    }
}

// ── 브릿지 ───────────────────────────────────────────────
fn bridge_ready(conf: &super::config::PcConfig) -> bool {
    // workspace.mjs 준비됨: 서버·동기화키 형식·폴더
    super::config::sync_key_ok(&conf.sync_key) && !conf.excel_directory.is_empty()
}

async fn bridge(app: &Arc<App>, core: &Arc<Core>, parts: &axum::http::request::Parts, body: Body, sub: &str, port: i64) -> Option<Response> {
    let conf = &app.conf;
    let origin = match super::config::institution_url(&conf.web_origin) {
        Ok((o, _)) => o,
        Err(_) => return Some(no_store(jr(409, &json!({ "error": "PC에서 기관 연결을 먼저 완료해 주세요." })))),
    };
    let slug = conf.web_slug.clone().unwrap_or_else(|| conf.institution.clone());
    let req_origin = parts.headers.get("origin").and_then(|o| o.to_str().ok());
    if !bridge_ready(conf) || slug.is_empty() || req_origin != Some(origin.as_str()) {
        return Some(no_store(jr(403, &json!({ "error": "허용되지 않은 기관 화면입니다." }))));
    }
    if host_ok(&parts.headers, port).is_none() {
        return Some(no_store(resp(403, Body::from("Forbidden"), "text/plain; charset=utf-8")));
    }
    let cors = |mut r: Response| -> Response {
        let h = r.headers_mut();
        h.insert("access-control-allow-origin", HeaderValue::from_str(&origin).unwrap());
        h.insert("vary", HeaderValue::from_static("Origin"));
        h.insert("access-control-allow-headers", HeaderValue::from_static("Authorization, Content-Type, X-TC-Version"));
        h.insert("access-control-allow-methods", HeaderValue::from_static("GET, POST, PUT, OPTIONS"));
        h.insert("access-control-allow-private-network", HeaderValue::from_static("true"));
        no_store(r)
    };
    if parts.method == Method::OPTIONS {
        return Some(cors(resp(204, Body::empty(), "text/plain")));
    }
    let got = parts.headers.get("authorization").map(|v| v.as_bytes().to_vec()).unwrap_or_default();
    let expected = format!("Bearer {}", conf.bridge_token).into_bytes();
    let eq = got.len() == expected.len() && got.iter().zip(expected.iter()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0;
    if !eq {
        return Some(cors(jr(401, &json!({ "error": "PC 연결 코드를 확인해 주세요." }))));
    }
    let q = query_map(&parts.uri);
    if q.get("slug").and_then(|v| v.as_str()) != Some(slug.as_str()) {
        return Some(cors(jr(403, &json!({ "error": "다른 기관의 폴더입니다." }))));
    }
    let bytes = match to_bytes(body, 21 * 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => return Some(cors(jr(413, &json!({ "ok": false, "error": "파일이 20MB를 넘습니다.", "code": null })))),
    };
    let r = bridge_route(app, core, parts, sub, &q, bytes, &slug).await;
    let r = match r {
        Some(Ok(r)) => r,
        Some(Err(e)) => jr(e.status.unwrap_or(400), &json!({ "ok": false, "error": e.message, "code": code_or_null(&e) })),
        None => return None,
    };
    Some(cors(r))
}

async fn bridge_route(app: &Arc<App>, core: &Arc<Core>, parts: &axum::http::request::Parts, sub: &str, q: &Map<String, Value>, bytes: Bytes, slug: &str) -> Option<Result<Response>> {
    let _ = app;
    let m = &parts.method;
    let json_body = || -> Value {
        if bytes.len() > 64 * 1024 {
            return json!({});
        }
        parse_json_body(&parts.headers, &bytes).unwrap_or(json!({}))
    };
    Some(match (m.clone(), sub) {
        (Method::GET, "/status") => {
            let st = core.store.lock().await;
            let mut o = Map::new();
            o.insert("ok".into(), json!(true));
            o.insert("mode".into(), json!("pc"));
            o.insert("slug".into(), json!(slug));
            if let Value::Object(s) = core.bridge_status(&st) {
                for (k, v) in s {
                    o.insert(k, v);
                }
            }
            Ok(jr(200, &Value::Object(o)))
        }
        (Method::POST, "/sync") => core.sync_now().await.map(|_| jr(200, &json!({ "ok": true }))),
        (Method::POST, "/folder-sync") => {
            let b = json_body();
            let scope = match b.get("scope") {
                Some(v) => v.clone(),
                None => json!("term"),
            };
            if scope != "all" && scope != "term" {
                return Some(Ok(jr(400, &json!({ "ok": false, "code": "BAD_SCOPE", "error": "scope 는 'all' 또는 'term' 이어야 합니다." }))));
            }
            match core.folder_sync(scope.as_str().unwrap()).await {
                Err(e) => Err(e),
                Ok(r) => {
                    if !js::truthy(js::get(&r, "ok")) {
                        Ok(jr(409, &json!({ "ok": false, "code": r.get("code"), "error": r.get("message") })))
                    } else {
                        let has_plan = js::truthy(js::get(&r, "plan"));
                        Ok(jr(200, &json!({ "ok": true, "plan": if has_plan { r.get("summary").cloned().unwrap_or(Value::Null) } else { Value::Null },
                            "regenerated": if has_plan { Value::Null } else { opt(r.get("regenerated").map(|x| js::get(x, "counts")).unwrap_or(&Value::Null)) } })))
                    }
                }
            }
        }
        (Method::GET, "/interventions") => {
            let mut qq = Map::new();
            if let Some(d) = q.get("date").filter(|v| js::truthy(v)) {
                qq.insert("date".into(), d.clone());
            }
            if let Some(d) = q.get("memberNo").filter(|v| js::truthy(v)) {
                qq.insert("memberNo".into(), d.clone());
            }
            if qq.is_empty() {
                return Some(Err(herr(400, "date 또는 memberNo 가 필요합니다.", None)));
            }
            let st = core.store.lock().await;
            core.interventions(&st, &Value::Object(qq)).map(|r| {
                let mut o = Map::new();
                o.insert("ok".into(), json!(true));
                match r {
                    Value::Object(m) => {
                        for (k, v) in m {
                            o.insert(k, v);
                        }
                    }
                    other => {
                        o.insert("items".into(), other);
                    }
                }
                jr(200, &Value::Object(o))
            })
        }
        (meth, p) if p.starts_with("/file/") && (meth == Method::GET || meth == Method::PUT) => {
            let name = &p[6..];
            let _guard = core.store.lock().await;
            file_route(&core.conf.excel_directory, name, meth == Method::PUT, &parts.headers, &bytes)
        }
        _ => return None,
    })
}

fn file_route(dir: &str, name: &str, put: bool, headers: &HeaderMap, bytes: &Bytes) -> Result<Response> {
    if !EDIT_FILES.contains(&name) {
        return Err(PcError::new("", "허용되지 않은 파일입니다."));
    }
    let file = std::path::Path::new(dir).join(name);
    match std::fs::symlink_metadata(&file) {
        Ok(m) if !m.is_file() => return Err(PcError::new("", "일반 파일만 사용할 수 있습니다.")),
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(PcError::new("", e.to_string())),
    }
    if !put {
        return match std::fs::metadata(&file) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(jr(404, &json!({ "error": "파일이 없습니다.", "missing": true }))),
            Err(e) => Err(PcError::new("", e.to_string())),
            Ok(m) => {
                if m.len() > 20 * 1024 * 1024 {
                    return Err(PcError::new("", "파일이 20MB를 넘습니다."));
                }
                let b = std::fs::read(&file)?;
                Ok(jr(200, &json!({ "ok": true, "version": js::sha256_hex(&b), "data": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &b) })))
            }
        };
    }
    let ct = headers.get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    if !ct.starts_with("application/octet-stream") {
        return Err(PcError::new("", "파일 내용이 없습니다."));
    }
    if bytes.len() > 20 * 1024 * 1024 {
        return Err(PcError::new("", "파일이 20MB를 넘습니다.").with_status(413));
    }
    let version = match std::fs::read(&file) {
        Ok(b) => js::sha256_hex(&b),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "missing".into(),
        Err(e) => return Err(e.into()),
    };
    if headers.get("x-tc-version").and_then(|v| v.to_str().ok()) != Some(version.as_str()) {
        return Ok(jr(409, &json!({ "error": "확인하는 동안 파일이 변경되었습니다. 다시 동기화해 주세요." })));
    }
    let tmp = std::path::PathBuf::from(format!("{}.{}.tmp", file.display(), uuid::Uuid::new_v4()));
    let r = (|| -> Result<()> {
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        use std::io::Write;
        f.write_all(bytes)?;
        drop(f);
        replace_file(&tmp, &file)
    })();
    let _ = std::fs::remove_file(&tmp);
    r?;
    Ok(jr(200, &json!({ "ok": true, "version": js::sha256_hex(bytes) })))
}

/// store.mjs 바꿔치기 — 잠깐 잠긴 파일(OneDrive·백신)에 몇 번 다시 시도하는 rename.
fn replace_file(tmp: &std::path::Path, file: &std::path::Path) -> Result<()> {
    let mut last = None;
    for i in 0..5 {
        match std::fs::rename(tmp, file) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(50 * (i + 1)));
            }
        }
    }
    Err(last.unwrap().into())
}

/// 127.0.0.1:<port> 에 연다. 포트 점유면 PORT_IN_USE.
pub async fn listen(app: Arc<App>) -> Result<()> {
    let port = app.conf.port;
    let listener = match tokio::net::TcpListener::bind(("127.0.0.1", port as u16)).await {
        Ok(l) => l,
        Err(e) => {
            if e.kind() == std::io::ErrorKind::AddrInUse {
                (app.log)("error", &format!("\n담당자 화면을 열지 못했습니다 — 포트 {} 을 다른 프로그램이 쓰고 있습니다(이미 켜져 있거나 옛 동기화 프로그램일 수 있습니다).", port));
                (app.log)("error", "설정 파일의 \"port\" 를 다른 번호로 바꾸거나, 옛 프로그램을 끄고 다시 켜 주세요.\n");
                return Err(PcError::new("PORT_IN_USE", format!("포트 {} 을 다른 프로그램이 쓰고 있습니다(이미 켜져 있거나 옛 동기화 프로그램일 수 있습니다).", port)));
            }
            (app.log)("error", &format!("담당자 화면 오류: {}", e));
            return Err(e.into());
        }
    };
    if let Ok(a) = listener.local_addr() {
        *app.bound_port.lock().unwrap() = Some(a.port());
    }
    // [::1]:<포트> 자리 막기 — 브라우저는 localhost 를 [::1] 먼저 붙는다. 비워 두면 같은 PC 의 다른 OS 계정이 [::1]:<포트> 를 먼저 잡아
    // localhost 로 열린 화면·기관 웹 요청을 가로챌 수 있다. 같은 처리기를 붙이므로 Host localhost:<포트> 는 똑같이, Host [::1]:<포트> 는 로컬 가드가 403.
    // IPv6 가 꺼졌거나 이미 누가 잡았으면 기동은 계속하고 로그만 남긴다(단일 인스턴스 판정은 위 127.0.0.1 이 한다). JS web.mjs 와 같다.
    let bound = app.port() as u16;
    let listener6 = match tokio::net::TcpListener::bind(("::1", bound)).await {
        Ok(l) => Some(l),
        Err(e) => {
            if e.kind() == std::io::ErrorKind::AddrInUse {
                (app.log)("error", &format!("[보안] [::1]:{} 을 다른 프로그램이 이미 쓰고 있습니다 — 화면은 바탕화면 바로가기(127.0.0.1)로만 여세요. 주소창에 localhost 를 직접 치지 마세요.", bound));
            } else {
                (app.log)("warn", &format!("[::1]:{} 을 열지 못했습니다({}) — IPv6 가 꺼진 PC 면 괜찮습니다.", bound, e));
            }
            None
        }
    };
    let a2 = app.clone();
    let router = axum::Router::new().fallback(move |req: Request<Body>| {
        let a = a2.clone();
        async move { handle(a, req).await }
    });
    let router6 = router.clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let h = tokio::spawn(async move {
        let (wtx, wrx) = tokio::sync::watch::channel(false);
        let (mut w4, mut w6) = (wrx.clone(), wrx);
        let s4 = async move {
            let _ = axum::serve(listener, router).with_graceful_shutdown(async move {
                let _ = w4.changed().await;
            }).await;
        };
        let s6 = async move {
            if let Some(l6) = listener6 {
                let _ = axum::serve(l6, router6).with_graceful_shutdown(async move {
                    let _ = w6.changed().await;
                }).await;
            }
        };
        let trigger = async move {
            let _ = rx.await;
            let _ = wtx.send(true);
        };
        tokio::join!(s4, s6, trigger);
    });
    app.set_server(tx, h);
    Ok(())
}
#[allow(dead_code)]
fn _assert_send(app: Arc<App>, req: Request<Body>) {
    fn is_send<T: Send>(_: T) {}
    is_send(handle(app, req));
}

#[cfg(test)]
mod guard_tests {
    use super::guard_path;

    /// 2026-11-25 적대 검증 회귀 — 세션 가드가 날것의 경로를 보면 첫 장·API 가 새어 나간다.
    #[test]
    fn guard_path_normalizes_bypass_shapes() {
        for (raw, want) in [
            ("/", "/"), ("//", "/"), ("///", "/"), ("/index.html", "/index.html"), ("//index.html", "/index.html"), ("/INDEX.HTML", "/index.html"),
            ("/index.html/", "/index.html"), ("/index.html.", "/index.html"), ("/index.html ", "/index.html"), ("/index.html::$DATA", "/index.html"),
            ("/API/state", "/api/state"), ("/Api/State/", "/api/state"), ("//api/state", "/api/state"), ("/./api/state", "/api/state"),
            ("/x/../api/state", "/api/state"), ("/a\\..\\API", "/api"), ("/launch", "/launch"), ("/bridge/status", "/bridge/status"),
        ] {
            assert_eq!(guard_path(raw), want, "{raw}");
        }
    }
}
