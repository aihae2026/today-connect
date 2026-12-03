//! pcsync.js — 원본 PC 와 서버 사이의 라우트 전부(부록 C — 계약을 바꾸지 않는다).
//!   GET /api/pc/inbox · POST /api/pc/ack · /push · /reply · GET /api/pc/class/:id/handover · POST …/handover/ack ·
//!   GET /api/pc/bootstrap · POST /api/pc/bootstrap/done · POST /api/classes/:id/end-cancel ·
//!   GET /api/admin/pc-mode · POST …/start · …/cancel · …/replace
//! pc_gate 는 공개 — analysis_routes·W1 retention 이 쓴다.
use super::pc_outbox::{count_pc_request, outbox_stmts, purge_stmts, Event, NOW};
use super::pc_queries::{
    bootstrap_part, class_snapshot, expired_queries_stmt, hash_rows, mark_delivered, page_size, pending_queries, sha256_hex, sleep_ms,
    split_reasons, BOOTSTRAP_PARTS, HANDOVER_PARTS,
};
use super::pure::{js, pc as pp};
use crate::common::{json_resp, match_path, no_store, param, query, time, Ctx, DbErr, Fail, Stmt, D1};
use crate::core::control::audit;
use crate::core::tenant::{data_mode_for, is_pc_mode, DataMode};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use worker::{Method, Request, Response};

pub type Out = Result<Response, Fail>;

const MAX_WAIT_SEC: f64 = 20.0;
const MAX_LIMIT: f64 = 500.0;
const MAX_OPS: usize = 200;
const VALID_STATUS: [&str; 3] = ["출석", "결석", "공결"];
const APPROVAL_TTL_MS: f64 = 30.0 * 60_000.0;

fn poll_tick_ms() -> f64 {
    super::pc_queries::global_num("__TC_PC_POLL_MS__").unwrap_or(2000.0)
}

pub fn w(r: worker::Result<Response>) -> Out {
    r.map_err(|e| Fail::internal(e.to_string()))
}
/// err(c, status, code, error, extra) — Cache-Control: no-store
pub fn perr(status: u16, code: &str, error: &str, extra: Option<Value>) -> Out {
    let mut m = Map::new();
    m.insert("ok".into(), json!(false));
    m.insert("error".into(), json!(error));
    m.insert("code".into(), json!(code));
    if let Some(Value::Object(x)) = extra {
        for (k, v) in x {
            m.insert(k, v);
        }
    }
    w(no_store(json_resp(&Value::Object(m), status)))
}
/// c.header("Cache-Control","no-store"); c.json(body, status)
pub fn okj(body: Value, status: u16) -> Out {
    w(no_store(json_resp(&body, status)))
}
fn n(v: &Value, k: &str) -> f64 {
    crate::common::js_number(Some(v.get(k).unwrap_or(&Value::Null)))
}
fn gv(v: &Value, k: &str) -> Value {
    v.get(k).cloned().unwrap_or(Value::Null)
}
/// isoOrNull(v)
fn iso_or_null(v: Option<&Value>) -> Value {
    match v {
        Some(Value::String(s)) if !time::parse_ms(s).is_nan() => json!(s),
        _ => Value::Null,
    }
}
fn changes_at(res: &[Value], i: usize) -> f64 {
    res.get(i).and_then(|r| r.pointer("/meta/changes")).map(|v| crate::common::js_number(Some(v))).unwrap_or(0.0)
}

async fn read_state(db: &D1) -> Result<Value, DbErr> {
    Ok(db
        .one("SELECT head_seq, query_seq, last_ack_seq, delivered_seq, last_seen_at, last_backup_at, bootstrap_at, approval_hash, approval_exp, approval_fails FROM pc_sync_state WHERE id = 1", &[])
        .await?
        .unwrap_or_else(|| json!({ "head_seq": 0, "query_seq": 0, "last_ack_seq": 0, "delivered_seq": 0 })))
}

/* ── 관문 ── */

thread_local! {
    static MISMATCH_AUDIT_AT: RefCell<HashMap<String, f64>> = RefCell::new(HashMap::new());
}
fn should_audit_mismatch(inst_id: i64, install: &str) -> bool {
    let key = format!("{inst_id}|{install}");
    let now = time::now_ms();
    MISMATCH_AUDIT_AT.with(|m| {
        let mut m = m.borrow_mut();
        let last = m.get(&key).copied().unwrap_or(0.0);
        if now - last < 60_000.0 {
            return false;
        }
        m.insert(key, now);
        if m.len() > 1000 {
            m.clear();
        }
        true
    })
}

/// pcGate 성공 결과
#[derive(Clone)]
pub struct PcGate {
    pub db: D1,
    pub inst_id: i64,
    pub slug: String,
    pub mode: String,
    pub install: String,
}

/// pcGate(c, {modes, bind}) — 동기화 키 → 기관 D1 → 모드 → X-PC-Install → 요청 카운터.
/// Err 는 그대로 돌려줄 응답(또는 잡히지 않은 예외 Fail).
pub async fn pc_gate(ctx: &Ctx, req: &Request, modes: &[&str], bind: bool) -> Result<PcGate, Out> {
    let k = match super::synckey::require_sync_key(ctx, req).await {
        Ok(k) => k,
        Err(f) => return Err(perr(f.status, "SYNC_KEY", &f.error, None)),
    };
    let d = match crate::core::db::db_for(ctx, Some(k.inst_id as f64), Some(&k.slug)) {
        Ok(d) => d,
        Err(f) => return Err(perr(f.status, "NO_DB", &f.error, None)),
    };
    let dm = match data_mode_for(ctx, d.inst_id).await {
        Ok(m) => m,
        Err(e) => {
            worker::console_error!("{}", e);
            return Err(perr(503, "CONTROL_DOWN", "기관 모드를 확인하지 못했습니다(컨트롤 DB 일시 오류). 잠시 뒤 다시 시도하십시오.", None));
        }
    };
    if !modes.contains(&dm.mode.as_str()) {
        return Err(perr(
            403,
            "PC_MODE_OFF",
            &format!("이 기관은 PC 원본 모드가 아닙니다(data_mode={}). 웹 관리 화면 보안 탭에서 [원본 PC로 전환 시작] 을 먼저 누르십시오.", dm.mode),
            None,
        ));
    }
    let install = pp::trim(&crate::common::header(req, "x-pc-install"));
    if install.is_empty() || js::js_len(&install) > 128 || !pp::install_ok(&install) {
        return Err(perr(400, "PC_INSTALL_REQUIRED", "X-PC-Install 헤더(설치 식별자)가 없거나 형식이 틀립니다.", None));
    }
    let bound = dm.pc_install_id.clone().filter(|s| !s.is_empty());
    if let Some(b) = &bound {
        if b != &install {
            if should_audit_mismatch(d.inst_id, &install) {
                audit(ctx, &format!("pc:{}", d.slug), "pc.install-mismatch", Some(&d.slug), Some("등록된 설치와 다른 PC 가 동기화 키로 접속 — 거절")).await;
            }
            return Err(perr(403, "PC_INSTALL_MISMATCH", "이 동기화 키는 다른 원본 PC 에 묶여 있습니다. 웹 관리 화면의 [원본 PC 교체] 를 먼저 진행하십시오.", None));
        }
    }
    if bound.is_none() && !bind {
        return Err(perr(403, "PC_INSTALL_UNBOUND", "이 기관에 아직 묶인 원본 PC 가 없습니다. 일반 동기화(inbox)로 먼저 묶인 뒤에만 열리는 경로입니다.", None));
    }
    if bound.is_none() {
        let ctl = ctx.control().map_err(Err)?;
        let r = ctl
            .run(
                "UPDATE institutions SET pc_install_id = ?1, updated_at = ?2 WHERE id = ?3 AND pc_install_id IS NULL",
                &[json!(install), json!(time::now_iso()), json!(d.inst_id)],
            )
            .await
            .map_err(|e| Err(Fail::from(e)))?;
        if !(changes_at(&[r], 0) > 0.0) {
            let again = data_mode_for(ctx, d.inst_id).await.map_err(|e| Err(Fail::internal(e)))?;
            if again.pc_install_id.as_deref() != Some(install.as_str()) {
                return Err(perr(403, "PC_INSTALL_MISMATCH", "다른 원본 PC 가 먼저 이 기관에 묶였습니다.", None));
            }
        } else {
            audit(ctx, &format!("pc:{}", d.slug), "pc.install-bind", Some(&d.slug), Some("원본 PC 설치 식별자를 동기화 키에 묶음")).await;
            let _ = d.db.run("UPDATE pc_sync_state SET pc_install_id = ?1 WHERE id = 1", &[json!(install)]).await;
        }
    }
    let rate = match count_pc_request(ctx, &d.db).await {
        Ok(r) => r,
        Err(e) => {
            worker::console_error!("pc_sync_state 접근 실패(이행 전?): {}", e.0);
            return Err(perr(503, "PC_TABLES_MISSING", "이 기관 DB 에 PC 동기화 표가 아직 없습니다(migrate-d1-pc-sync.sql). 담당자에게 알려 주십시오.", None));
        }
    };
    if let Err(f) = rate {
        let r = perr(429, "PC_RATE", &f.error, Some(json!({ "retryAfter": 60 })));
        return Err(r.and_then(|resp| w(crate::common::with_header(Ok(resp), "Retry-After", "60"))));
    }
    Ok(PcGate { db: d.db, inst_id: d.inst_id, slug: d.slug, mode: dm.mode, install })
}

struct AdminGate {
    db: D1,
    inst_id: i64,
    slug: String,
    email: String,
    mode: String,
    dm: DataMode,
}

async fn admin_gate(ctx: &Ctx, req: &Request) -> Result<AdminGate, Out> {
    let u = match crate::core::auth::require_admin(ctx, req).await {
        Ok(u) => u,
        Err(f) if f.is_throw() => return Err(Err(f)),
        Err(f) => return Err(perr(f.status, "AUTH", &f.error, None)),
    };
    let t = match crate::core::auth::require_inst_u(ctx, &u) {
        Ok(t) => t,
        Err(f) => return Err(perr(f.status, "AUTH", "개발자 모드는 기관 데이터를 수정할 수 없습니다.", None)),
    };
    let d = match crate::core::db::db_for(ctx, Some(t.inst_id as f64), Some(&t.slug)) {
        Ok(d) => d,
        Err(f) => return Err(perr(f.status, "NO_DB", &f.error, None)),
    };
    let dm = data_mode_for(ctx, d.inst_id).await.map_err(|e| Err(Fail::internal(e)))?;
    Ok(AdminGate { db: d.db, inst_id: d.inst_id, slug: d.slug, email: u.email.clone(), mode: dm.mode.clone(), dm })
}

/// readJson(c) — 객체 본문만
async fn read_obj(ctx: &Ctx, req: &mut Request) -> Option<Value> {
    match ctx.body_json(req).await {
        Ok(v @ Value::Object(_)) => Some(v),
        _ => None,
    }
}

/* ── 받은편지함 ── */

async fn collect_inbox(ctx: &Ctx, g: &PcGate, after: f64, limit: f64, wait_sec: f64) -> Result<Map<String, Value>, DbErr> {
    let db = &g.db;
    let deadline = time::now_ms() + wait_sec * 1000.0;
    let mut st = read_state(db).await?;
    let mut q = gv(&st, "query_seq");
    let mut fresh = pending_queries(db, true).await?;
    while n(&st, "head_seq") <= after && fresh.is_empty() && time::now_ms() < deadline {
        sleep_ms(1f64.max(poll_tick_ms().min(deadline - time::now_ms()))).await;
        st = read_state(db).await?;
        if gv(&st, "query_seq") != q {
            q = gv(&st, "query_seq");
            fresh = pending_queries(db, true).await?;
        }
    }
    let queries = pending_queries(db, false).await?;
    let ids: Vec<Value> = queries.iter().map(|x| gv(x, "id")).collect();
    mark_delivered(db, &ids).await?;
    let mut rows = vec![];
    if n(&st, "head_seq") > after {
        rows = db
            .all("SELECT seq, op_id, kind, key, payload, origin, created_at FROM pc_outbox WHERE seq > ?1 ORDER BY seq LIMIT ?2", &[js::num(after), js::num(limit)])
            .await?;
    }
    let mut opened = 0;
    let mut events: Vec<Value> = vec![];
    for r in &rows {
        let mut payload = super::pc_queries::parse_or_empty(&gv(r, "payload"));
        if r.get("kind").and_then(|v| v.as_str()) == Some("roster.upsert") {
            if let Some(Value::String(nm)) = payload.get("name").cloned() {
                let key = js::to_js_string(&gv(r, "key"));
                let member_no = key.split('|').nth(1).unwrap_or("").to_string();
                let o = super::namebox::open_name(ctx, &json!(nm), g.inst_id, &member_no).await;
                payload["name"] = json!(o.name);
                if o.broken {
                    payload["nameBroken"] = json!(true);
                }
                opened += 1;
            }
        }
        events.push(json!({ "seq": gv(r,"seq"), "opId": gv(r,"op_id"), "kind": gv(r,"kind"), "key": gv(r,"key"), "payload": payload,
                            "origin": gv(r,"origin"), "createdAt": gv(r,"created_at") }));
    }
    if opened > 0 {
        audit(ctx, &format!("pc:{}", g.slug), "pc.names-opened", Some(&g.slug), Some(&format!("inbox 에서 이름 {opened}건 열어 원본 PC 로 전달"))).await;
    }
    if let Some(last) = events.last() {
        db.run("UPDATE pc_sync_state SET delivered_seq = MAX(delivered_seq, ?1) WHERE id = 1", &[gv(last, "seq")]).await?;
    }
    let mut m = Map::new();
    let next_after = events.last().map(|e| gv(e, "seq")).unwrap_or_else(|| js::num(after));
    m.insert("events".into(), Value::Array(events));
    m.insert("nextAfter".into(), next_after);
    m.insert("headSeq".into(), gv(&st, "head_seq"));
    m.insert("serverTime".into(), json!(time::now_iso()));
    m.insert("queries".into(), Value::Array(queries));
    Ok(m)
}

/* ── 올림(push) ── */

fn split_n(key: &Value, k: usize) -> Option<Vec<String>> {
    let s = if key.is_null() { String::new() } else { js::to_js_string(key) };
    let p: Vec<String> = s.split('|').map(String::from).collect();
    if p.len() == k && p.iter().all(|x| !x.is_empty()) { Some(p) } else { None }
}
const APPLIED_AT_SQL: &str = "(SELECT MAX(COALESCE((SELECT head_seq FROM pc_sync_state WHERE id = 1), 0), COALESCE((SELECT MAX(seq) FROM pc_outbox), 0)))";
fn applied_stmt(db: &D1, op: &Value, hash: &str, result: &Value) -> Result<Stmt, DbErr> {
    db.stmt(
        &format!("INSERT INTO pc_applied_ops (op_id, kind, key, hash, result) VALUES (?1, ?2, ?3, ?4, json_set(?5, '$.appliedAtSeq', {APPLIED_AT_SQL}))"),
        &[gv(op, "opId"), gv(op, "kind"), json!(js::to_js_string(&gv(op, "key"))), json!(hash), json!(js::stringify(result))],
    )
}
fn rejected(code: &str, error: &str) -> Value {
    json!({ "status": "rejected", "code": code, "error": error })
}
/// `op.payload || {}`
fn payload_of(op: &Value) -> Value {
    let p = gv(op, "payload");
    if js::truthy(&p) { p } else { json!({}) }
}

async fn apply_attendance(g: &PcGate, op: &Value, hash: &str, clear: bool) -> Result<Value, DbErr> {
    let db = &g.db;
    let Some(k) = split_n(&gv(op, "key"), 3) else { return Ok(rejected("BAD_KEY", "key 는 classId|memberNo|sessionDate 여야 합니다.")) };
    let (class_id, member_no, session_date) = (&k[0], &k[1], &k[2]);
    let p = payload_of(op);
    let round_no = crate::common::js_number(p.get("roundNo"));
    if !(crate::common::is_int(round_no) && round_no >= 0.0) {
        return Ok(rejected("BAD_ROUND", "roundNo 는 0 이상의 정수여야 합니다."));
    }
    if !super::pure::sms_rules::is_iso_date(session_date) {
        return Ok(rejected("BAD_DATE", "sessionDate 형식이 틀립니다."));
    }
    if session_date.as_str() > time::kst_today().as_str() {
        return Ok(rejected("FUTURE_DATE", &format!("아직 오지 않은 날짜({session_date})의 출결입니다.")));
    }
    let status = gv(&p, "status");
    if !clear && !VALID_STATUS.iter().any(|s| status.as_str() == Some(s)) {
        return Ok(rejected("BAD_STATUS", &format!("status 는 {} 중 하나여야 합니다.", VALID_STATUS.join("/"))));
    }
    let Some(enr) = db.one("SELECT id, status FROM enrollments WHERE class_id = ?1 AND member_no = ?2 LIMIT 1", &[json!(class_id), json!(member_no)]).await? else {
        return Ok(rejected("NO_ENROLLMENT", "이 수업에 그 회원의 등록이 없습니다."));
    };
    let rn = js::num(round_no);
    // ★ 2026-11-11 출결 키 = (등록, 회차, 날짜) — JS pcsync.js applyAttendance 와 같다.
    let cur = db.one("SELECT status, recorded_at, recorded_by FROM attendance WHERE enrollment_id = ?1 AND round_no = ?2 AND session_date = ?3", &[gv(&enr, "id"), rn.clone(), json!(session_date)]).await?;
    let mut stmts = vec![];
    let mut events = vec![];
    let mut result = Map::new();
    result.insert("status".into(), json!("applied"));
    if enr.get("status").and_then(|v| v.as_str()) != Some("active") {
        result.insert("warning".into(), json!("INACTIVE_ENROLLMENT"));
    }
    if clear {
        stmts.push(db.stmt("DELETE FROM attendance WHERE enrollment_id = ?1 AND round_no = ?2 AND session_date = ?3", &[gv(&enr, "id"), rn.clone(), json!(session_date)])?);
        result.insert("serverRev".into(), json!(""));
    } else {
        let recorded_at = time::now_iso();
        let rb = gv(&p, "recordedBy");
        let recorded_by = if js::truthy(&rb) { format!("pc:{}", pp::slice16(&js::to_js_string(&rb), 120)) } else { "pc".to_string() };
        stmts.push(db.stmt(
            "
      INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at, recorded_by)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT(enrollment_id, round_no, session_date) DO UPDATE SET
        status = excluded.status, session_date = excluded.session_date, recorded_at = excluded.recorded_at,
        recorded_by = excluded.recorded_by, row_version = row_version + 1
    ",
            &[gv(&enr, "id"), rn.clone(), json!(session_date), status.clone(), json!(recorded_at), json!(recorded_by)],
        )?);
        result.insert("serverRev".into(), json!(recorded_at));
        result.insert("recordedAt".into(), json!(recorded_at));
        result.insert("recordedBy".into(), json!(recorded_by));
        let cur_status = cur.as_ref().map(|c| gv(c, "status")).unwrap_or(Value::Null);
        let saw_current = p.as_object().map(|o| o.contains_key("prevStatus")).unwrap_or(false) && gv(&p, "prevStatus") == cur_status;
        if let Some(c) = &cur {
            let by = js::to_js_string(&gv(c, "recorded_by"));
            let by = if js::truthy(&gv(c, "recorded_by")) { by } else { String::new() };
            if gv(c, "status") != status && !by.starts_with("pc") && !saw_current {
                events.push(Event::json(
                    "conflict.notice",
                    &js::to_js_string(&gv(op, "key")),
                    json!({ "field": "status", "webValue": gv(c, "status"), "pcValue": status, "at": recorded_at }),
                ));
            }
        }
    }
    let result = Value::Object(result);
    stmts.push(applied_stmt(db, op, hash, &result)?);
    if !events.is_empty() {
        stmts.extend(outbox_stmts(db, &events, "pc")?);
    }
    db.batch(stmts).await?;
    Ok(result)
}

fn fail_to_db(f: crate::common::Fail) -> Result<Value, DbErr> {
    // JS 에서 던져진 예외(→ applyOp 의 catch → APPLY_FAILED)
    Err(DbErr(f.error))
}

/// applyRoster / applyClass — 명단·수업 올림. 반영은 W1 catalog(upsertRoster·upsertClasses, extraStmts=[appliedStmt], origin 'pc').
async fn apply_catalog(g: &PcGate, ctx: &Ctx, op: &Value, hash: &str) -> Result<Value, DbErr> {
    use crate::core::catalog::{upsert_classes, upsert_roster, SaveCtx};
    let db = &g.db;
    let kind = js::to_js_string(&gv(op, "kind"));
    let p = payload_of(op);
    let sor = |v: Option<&Value>| v.filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_default();
    let name_ok = || !pp::trim(&sor(p.get("name"))).is_empty();
    let mut result = json!({ "status": "applied" });
    if kind == "class.upsert" || kind == "class.end" {
        let k = gv(op, "key");
        let class_id = pp::trim(&if js::truthy(&k) { js::to_js_string(&k) } else { String::new() });
        if class_id.is_empty() {
            return Ok(rejected("BAD_KEY", "key 는 classId 여야 합니다."));
        }
        let sc = SaveCtx { ctx, inst_id: g.inst_id, email: Some("pc".into()), origin: Some("pc".into()), extra_stmts: vec![applied_stmt(db, op, hash, &result)?] };
        let payload = if kind == "class.end" {
            json!({ "deletes": [class_id] })
        } else {
            let mut m = p.as_object().cloned().unwrap_or_default();
            m.insert("id".into(), json!(class_id));
            json!({ "classes": [Value::Object(m)] })
        };
        let r = match upsert_classes(db, &payload, Some(sc)).await {
            Ok(r) => r,
            Err(f) => return fail_to_db(f),
        };
        if r.get("code").and_then(|v| v.as_str()) == Some("CLASS_ENDING") {
            return Ok(rejected("CLASS_ENDING", &js::to_js_string(r.get("error").unwrap_or(&Value::Null))));
        }
        if let Some(sk) = r.get("skipped").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
            let why: Vec<String> = sk.iter().map(|x| js::to_js_string(x.get("reason").unwrap_or(&Value::Null))).collect();
            return Ok(rejected("CLASS_SKIPPED", &why.join("; ")));
        }
        if kind == "class.end" {
            result["pendingHandover"] = r.get("pendingHandover").filter(|v| js::truthy(v)).cloned().unwrap_or(json!([]));
        }
        return Ok(result);
    }
    let (class_id, members, removes, tmp_key);
    if kind == "member.new" {
        class_id = pp::trim(&sor(p.get("classId")));
        tmp_key = sor(p.get("tmpKey").filter(|v| js::truthy(v)).or(op.get("key")));
        if class_id.is_empty() || tmp_key.is_empty() {
            return Ok(rejected("BAD_KEY", "member.new 에는 classId 와 tmpKey 가 필요합니다."));
        }
        if !name_ok() {
            return Ok(rejected("BAD_NAME", "이름이 비어 있습니다."));
        }
        members = json!([{ "name": p.get("name").cloned().unwrap_or(Value::Null) }]);
        removes = json!([]);
    } else {
        let Some(k) = split_n(&gv(op, "key"), 2) else { return Ok(rejected("BAD_KEY", "key 는 classId|memberNo 여야 합니다.")) };
        class_id = k[0].clone();
        let member_no = k[1].clone();
        tmp_key = String::new();
        if member_no.starts_with("tmp-") {
            return Ok(rejected("TMP_MEMBER_NO", "임시 번호(tmp-)로는 명단을 바꿀 수 없습니다. member.new 로 번호를 먼저 받으십시오."));
        }
        if kind == "roster.remove" || p.get("status").and_then(|v| v.as_str()) == Some("inactive") {
            members = json!([]);
            removes = json!([member_no]);
        } else {
            if !name_ok() {
                return Ok(rejected("BAD_NAME", "이름이 비어 있습니다."));
            }
            members = json!([{ "memberNo": member_no, "name": p.get("name").cloned().unwrap_or(Value::Null) }]);
            removes = json!([]);
        }
    }
    let sc = SaveCtx { ctx, inst_id: g.inst_id, email: None, origin: Some("pc".into()), extra_stmts: vec![applied_stmt(db, op, hash, &result)?] };
    let r = match upsert_roster(db, &class_id, &json!({ "members": members, "removes": removes }), Some(sc)).await {
        Ok(r) => r,
        Err(f) if f.is_throw() => return fail_to_db(f),
        Err(f) => return Ok(rejected(f.code.as_deref().filter(|c| !c.is_empty()).unwrap_or("ROSTER"), &f.error)),
    };
    if let Some(sk) = r.get("skipped").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
        let why: Vec<String> = sk.iter().map(|x| js::to_js_string(x.get("reason").unwrap_or(&Value::Null))).collect();
        return Ok(rejected("ROSTER_SKIPPED", &why.join("; ")));
    }
    if !tmp_key.is_empty() {
        if let Some(a) = r.get("assigned").and_then(|v| v.as_array()).and_then(|a| a.first()).filter(|v| js::truthy(v)) {
            result["assigned"] = json!({ "tmpKey": tmp_key, "memberNo": a.get("memberNo").cloned().unwrap_or(Value::Null) });
        }
    }
    db.run(
        "UPDATE pc_applied_ops SET result = json_set(?1, '$.appliedAtSeq', json_extract(result, '$.appliedAtSeq')) WHERE op_id = ?2",
        &[json!(js::stringify(&result)), gv(op, "opId")],
    )
    .await?;
    Ok(result)
}

async fn apply_op(g: &PcGate, ctx: &Ctx, op: &Value) -> Result<Value, DbErr> {
    let db = &g.db;
    let hash = sha256_hex(&pp::canon(&json!({ "kind": gv(op, "kind"), "key": gv(op, "key"), "payload": gv(op, "payload") }))).await;
    let op_id = gv(op, "opId");
    let seen = db.one("SELECT hash, result FROM pc_applied_ops WHERE op_id = ?1", &[op_id.clone()]).await?;
    let mut out = Map::new();
    out.insert("opId".into(), op_id.clone());
    if let Some(seen) = seen {
        if seen.get("hash").and_then(|v| v.as_str()) != Some(hash.as_str()) {
            for (k, v) in rejected("OP_ID_REUSED", "같은 opId 로 다른 내용을 보냈습니다.").as_object().unwrap() {
                out.insert(k.clone(), v.clone());
            }
            return Ok(Value::Object(out));
        }
        let prev = super::pc_queries::parse_or_empty(&gv(&seen, "result"));
        if let Value::Object(p) = prev {
            for (k, v) in p {
                out.insert(k, v);
            }
        }
        out.insert("status".into(), json!("duplicate"));
        return Ok(Value::Object(out));
    }
    let kind = gv(op, "kind");
    let r = match kind.as_str().unwrap_or("") {
        "attendance.set" | "attendance.restore" | "pending.keep" => apply_attendance(g, op, &hash, false).await,
        "attendance.clear" => apply_attendance(g, op, &hash, true).await,
        "roster.upsert" | "roster.remove" | "member.new" | "class.upsert" | "class.end" => apply_catalog(g, ctx, op, &hash).await,
        k => Ok(rejected("UNKNOWN_KIND", &format!("모르는 kind: {}", pp::slice16(k, 40)))),
    };
    let mut r = match r {
        Ok(v) => v,
        Err(e) => {
            worker::console_error!("pc push 반영 실패: {} {}", js::to_js_string(&kind), e.0);
            rejected("APPLY_FAILED", "서버가 이 작업을 반영하지 못했습니다. 다시 보내면 됩니다(멱등).")
        }
    };
    if r["status"] == "applied" {
        if let Ok(Some(row)) = db.one("SELECT json_extract(result, '$.appliedAtSeq') AS a FROM pc_applied_ops WHERE op_id = ?1", &[op_id.clone()]).await {
            if !gv(&row, "a").is_null() {
                r["appliedAtSeq"] = js::num(crate::common::js_number(Some(&gv(&row, "a"))));
            }
        }
    }
    if let Value::Object(m) = r {
        for (k, v) in m {
            out.insert(k, v);
        }
    }
    Ok(Value::Object(out))
}

/* ── 라우트 ── */

pub async fn route(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Option<worker::Result<Response>> {
    use crate::core::router::finish;
    let get = *method == Method::Get;
    let post = *method == Method::Post;
    let r = if get && path == "/api/pc/inbox" {
        inbox(req, ctx).await
    } else if post && path == "/api/pc/ack" {
        ack(req, ctx).await
    } else if post && path == "/api/pc/push" {
        push(req, ctx).await
    } else if post && path == "/api/pc/reply" {
        reply(req, ctx).await
    } else if let (true, Some(ps)) = (get, match_path("/api/pc/class/:id/handover", path)) {
        handover(req, ctx, param(&ps, "id")).await
    } else if let (true, Some(ps)) = (post, match_path("/api/pc/class/:id/handover/ack", path)) {
        handover_ack(req, ctx, param(&ps, "id")).await
    } else if let (true, Some(ps)) = (post, match_path("/api/classes/:id/end-cancel", path)) {
        end_cancel(req, ctx, param(&ps, "id")).await
    } else if get && path == "/api/admin/pc-mode" {
        pc_mode(req, ctx).await
    } else if post && path == "/api/admin/pc-mode/start" {
        pc_mode_start(req, ctx).await
    } else if post && path == "/api/admin/pc-mode/cancel" {
        pc_mode_cancel(req, ctx).await
    } else if post && path == "/api/admin/pc-mode/replace" {
        pc_mode_replace(req, ctx).await
    } else if get && path == "/api/pc/bootstrap" {
        bootstrap(req, ctx).await
    } else if post && path == "/api/pc/bootstrap/done" {
        bootstrap_done(req, ctx).await
    } else {
        return None;
    };
    Some(finish(r))
}

macro_rules! gate {
    ($e:expr) => {
        match $e {
            Ok(g) => g,
            Err(r) => return r,
        }
    };
}

const DEFAULT_MODES: [&str; 2] = ["pc-migrating", "pc"];

async fn inbox(req: &mut Request, ctx: &Ctx) -> Out {
    let g = gate!(pc_gate(ctx, req, &DEFAULT_MODES, true).await);
    let after = pp::int_in_q(query(req, "after").as_deref(), 0.0, pp::MAX_SAFE_INTEGER, 0.0);
    let wait = pp::int_in_q(query(req, "wait").as_deref(), 0.0, MAX_WAIT_SEC, 0.0);
    let limit = pp::int_in_q(query(req, "limit").as_deref(), 1.0, MAX_LIMIT, MAX_LIMIT);
    let (Ok(after), Ok(wait), Ok(limit)) = (after, wait, limit) else {
        return perr(400, "BAD_QUERY", "after·wait·limit 는 정수여야 합니다.", None);
    };
    let r = collect_inbox(ctx, &g, after, limit, wait).await?;
    let mut m = Map::new();
    m.insert("ok".into(), json!(true));
    m.extend(r);
    okj(Value::Object(m), 200)
}

async fn ack(req: &mut Request, ctx: &Ctx) -> Out {
    let g = gate!(pc_gate(ctx, req, &DEFAULT_MODES, true).await);
    let Some(body) = read_obj(ctx, req).await else { return perr(400, "BAD_JSON", "JSON 본문을 읽을 수 없습니다.", None) };
    let up_to = crate::common::js_number(body.get("upTo"));
    if !(crate::common::is_int(up_to) && up_to >= 0.0) {
        return perr(400, "BAD_UPTO", "upTo 는 0 이상의 정수여야 합니다.", None);
    }
    let st = read_state(&g.db).await?;
    let ut = js::num_str(up_to);
    if up_to > n(&st, "head_seq") {
        return perr(409, "ACK_AHEAD", &format!("upTo({ut}) 가 headSeq({}) 보다 큽니다.", js::to_js_string(&gv(&st, "head_seq"))), Some(json!({ "headSeq": gv(&st, "head_seq") })));
    }
    if up_to > n(&st, "delivered_seq") {
        return perr(
            409,
            "ACK_AHEAD",
            &format!("upTo({ut}) 가 아직 내려가지 않은 사건을 포함합니다(deliveredSeq={}). inbox 로 먼저 받으십시오.", js::to_js_string(&gv(&st, "delivered_seq"))),
            Some(json!({ "headSeq": gv(&st, "head_seq"), "deliveredSeq": gv(&st, "delivered_seq") })),
        );
    }
    let backup_at = iso_or_null(body.get("backupAt"));
    let mut stmts = purge_stmts(&g.db, up_to)?;
    stmts.push(g.db.stmt(
        "UPDATE pc_sync_state SET last_ack_seq = MAX(last_ack_seq, ?1), last_backup_at = COALESCE(?2, last_backup_at) WHERE id = 1",
        &[js::num(up_to), backup_at],
    )?);
    let res = g.db.batch(stmts).await?;
    okj(
        json!({ "ok": true, "lastAckSeq": js::num(n(&st, "last_ack_seq").max(up_to)), "purged": { "immediate": js::num(changes_at(&res, 0)), "expired": js::num(changes_at(&res, 2)) } }),
        200,
    )
}

async fn push(req: &mut Request, ctx: &Ctx) -> Out {
    let g = gate!(pc_gate(ctx, req, &DEFAULT_MODES, true).await);
    let Some(body) = read_obj(ctx, req).await else { return perr(400, "BAD_JSON", "JSON 본문을 읽을 수 없습니다.", None) };
    let ops = match body.get("ops") {
        Some(Value::Array(a)) if a.len() <= MAX_OPS => a.clone(),
        _ => return perr(400, "BAD_OPS", &format!("ops 는 {MAX_OPS}개 이하의 배열이어야 합니다."), None),
    };
    for op in &ops {
        let ok = match op {
            Value::Object(m) => {
                matches!(m.get("opId"), Some(Value::String(s)) if !s.is_empty() && js::js_len(s) <= 64)
                    && matches!(m.get("kind"), Some(Value::String(_)))
                    && m.contains_key("key")
            }
            _ => false,
        };
        if !ok {
            return perr(400, "BAD_OP", "각 op 에는 opId(문자열)·kind·key 가 있어야 합니다.", None);
        }
    }
    let mut results = vec![];
    for op in &ops {
        results.push(apply_op(&g, ctx, op).await?);
    }
    let after = pp::int_in(body.get("after"), 0.0, pp::MAX_SAFE_INTEGER, 0.0).unwrap_or(0.0);
    let inbox = collect_inbox(ctx, &g, after, MAX_LIMIT, 0.0).await?;
    okj(
        json!({ "ok": true, "results": results, "inbox": { "events": inbox["events"], "nextAfter": inbox["nextAfter"], "headSeq": inbox["headSeq"], "queries": inbox["queries"] } }),
        200,
    )
}

async fn reply(req: &mut Request, ctx: &Ctx) -> Out {
    let g = gate!(pc_gate(ctx, req, &DEFAULT_MODES, true).await);
    let Some(body) = read_obj(ctx, req).await else { return perr(400, "BAD_JSON", "JSON 본문을 읽을 수 없습니다.", None) };
    let qid = body.get("queryId").filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_default();
    let qid = pp::trim(&qid);
    if qid.is_empty() || js::js_len(&qid) > 64 {
        return perr(400, "BAD_QUERY_ID", "queryId 가 없습니다.", None);
    }
    let payload = gv(&body, "payload");
    let obj_like = matches!(payload, Value::Object(_) | Value::Array(_));
    if !obj_like || !pp::valid_reply_items(payload.get("items")) {
        return perr(400, "BAD_REPLY", "payload.items 는 개입 기록 항목(id·classId·memberNo·sessionDate·action·reasons·recordedBy·recordedAt)만 담은 배열이어야 합니다.", None);
    }
    let res = g
        .db
        .batch(vec![
            expired_queries_stmt(&g.db)?,
            g.db.stmt(
                &format!("UPDATE pc_queries SET reply = ?1, replied_at = {NOW} WHERE id = ?2 AND reply IS NULL"),
                &[json!(js::stringify(&json!({ "items": payload["items"] }))), json!(qid)],
            )?,
        ])
        .await?;
    if !(changes_at(&res, 1) > 0.0) {
        return perr(404, "QUERY_NONE", "그 조회는 이미 끝났거나(60초) 없습니다.", None);
    }
    okj(json!({ "ok": true }), 200)
}

fn page_slice(all: &[Value], page: f64, size: f64) -> (Vec<Value>, bool) {
    let start = (page * size).min(all.len() as f64) as usize;
    let end = ((page + 1.0) * size).min(all.len() as f64) as usize;
    (all[start..end.max(start)].to_vec(), (page + 1.0) * size < all.len() as f64)
}

async fn handover(req: &mut Request, ctx: &Ctx, id: &str) -> Out {
    let g = gate!(pc_gate(ctx, req, &DEFAULT_MODES, true).await);
    let class_id = pp::trim(id);
    let part = query(req, "part").filter(|s| !s.is_empty()).unwrap_or_else(|| "enrollments".into());
    let page = pp::int_in_q(query(req, "page").as_deref(), 0.0, 1_000_000.0, 0.0);
    let (true, Ok(page)) = (HANDOVER_PARTS.contains(&part.as_str()), page) else {
        return perr(400, "BAD_QUERY", &format!("part 는 {}, page 는 0 이상의 정수여야 합니다.", HANDOVER_PARTS.join("|")), None);
    };
    if g.db.one("SELECT class_id FROM class_handover WHERE class_id = ?1", &[json!(class_id)]).await?.is_none() {
        return perr(404, "HANDOVER_NONE", "이 수업은 종료 요청 상태가 아닙니다.", None);
    }
    let snap = class_snapshot(ctx, &g.db, g.inst_id, &class_id).await?;
    let size = page_size();
    let all = snap.parts[&part].as_array().cloned().unwrap_or_default();
    let (rows, more) = page_slice(&all, page, size);
    g.db.run(
        &format!("UPDATE class_handover SET served_at = {NOW}, counts = ?1, hash = ?2 WHERE class_id = ?3"),
        &[json!(js::stringify(&snap.counts)), json!(snap.hash), json!(class_id)],
    )
    .await?;
    if part == "enrollments" && snap.opened > 0 {
        audit(ctx, &format!("pc:{}", g.slug), "pc.names-opened", Some(&g.slug), Some(&format!("수업 종료 이관({class_id})에서 이름 {}건 열어 전달", snap.opened))).await;
    }
    okj(json!({ "ok": true, "part": part, "rows": rows, "page": js::num(page), "more": more, "counts": snap.counts, "hash": snap.hash }), 200)
}

async fn handover_ack(req: &mut Request, ctx: &Ctx, id: &str) -> Out {
    let g = gate!(pc_gate(ctx, req, &DEFAULT_MODES, true).await);
    let class_id = pp::trim(id);
    let Some(body) = read_obj(ctx, req).await else { return perr(400, "BAD_JSON", "JSON 본문을 읽을 수 없습니다.", None) };
    let Some(h) = g.db.one("SELECT class_id, served_at FROM class_handover WHERE class_id = ?1", &[json!(class_id)]).await? else {
        return perr(404, "HANDOVER_NONE", "이 수업은 종료 요청 상태가 아닙니다.", None);
    };
    if !js::truthy(&gv(&h, "served_at")) {
        return perr(409, "HANDOVER_PENDING_PUSH", "이관 본문(GET handover)을 먼저 받아 간 뒤 ack 하십시오.", None);
    }
    let pushed = g
        .db
        .one(
            "SELECT COUNT(*) AS n FROM pc_applied_ops WHERE at > ?1 AND (key = ?2 OR substr(key, 1, length(?2) + 1) = ?2 || '|')",
            &[gv(&h, "served_at"), json!(class_id)],
        )
        .await?;
    if pushed.map(|p| n(&p, "n")).filter(|x| !x.is_nan()).unwrap_or(0.0) > 0.0 {
        return perr(409, "HANDOVER_PENDING_PUSH", "이관 본문을 받은 뒤 이 수업에 올림이 있었습니다. 본문을 다시 받아 대조하십시오.", None);
    }
    let snap = class_snapshot(ctx, &g.db, g.inst_id, &class_id).await?;
    let want = body.get("counts").filter(|v| js::truthy(v)).cloned().unwrap_or(json!({}));
    let counts_match = ["attendance", "enrollments", "notices"].iter().all(|k| crate::common::js_number(want.get(*k)) == n(&snap.counts, k));
    let hash = body.get("hash").filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_default();
    if !counts_match || hash != snap.hash {
        return perr(
            409,
            "HANDOVER_MISMATCH",
            "원본 PC 가 받은 내용과 서버가 가진 내용이 다릅니다. 아무것도 지우지 않았습니다.",
            Some(json!({ "server": { "counts": snap.counts, "hash": snap.hash } })),
        );
    }
    let backup_at = iso_or_null(body.get("backupAt"));
    let db = &g.db;
    let c = json!(class_id);
    let res = db
        .batch(vec![
            db.stmt("DELETE FROM attendance WHERE enrollment_id IN (SELECT id FROM enrollments WHERE class_id = ?1)", &[c.clone()])?,
            db.stmt("DELETE FROM absence_interventions WHERE class_id = ?1", &[c.clone()])?,
            db.stmt("DELETE FROM absence_notices WHERE class_id = ?1", &[c.clone()])?,
            db.stmt("DELETE FROM enrollments WHERE class_id = ?1", &[c.clone()])?,
            db.stmt("DELETE FROM instructor_codes WHERE class_id = ?1", &[c.clone()])?,
            db.stmt("DELETE FROM classes WHERE id = ?1", &[c.clone()])?,
            db.stmt("DELETE FROM class_handover WHERE class_id = ?1", &[c.clone()])?,
            db.stmt("UPDATE pc_sync_state SET last_backup_at = COALESCE(?1, last_backup_at) WHERE id = 1", &[backup_at])?,
        ])
        .await?;
    let ch = |i| js::num(changes_at(&res, i));
    audit(
        ctx,
        &format!("pc:{}", g.slug),
        "pc.class-handover",
        Some(&g.slug),
        Some(&format!("수업 {class_id} 이관 확인 → 서버 삭제(출결 {} · 등록 {} · 결석계 {})", ch(0), ch(3), ch(2))),
    )
    .await;
    okj(json!({ "ok": true, "deleted": { "attendance": ch(0), "enrollments": ch(3), "instructorCodes": ch(4), "notices": ch(2), "classes": ch(5) } }), 200)
}

async fn end_cancel(req: &mut Request, ctx: &Ctx, id: &str) -> Out {
    let a = gate!(admin_gate(ctx, req).await);
    if !is_pc_mode(&a.mode) {
        return perr(409, "PC_MODE_OFF", "PC 원본 모드가 아닌 기관에는 종료 대기 수업이 없습니다.", None);
    }
    let class_id = pp::trim(id);
    if a.db.one("SELECT class_id FROM class_handover WHERE class_id = ?1", &[json!(class_id)]).await?.is_none() {
        return perr(404, "HANDOVER_NONE", "이 수업은 종료 요청 상태가 아닙니다.", None);
    }
    let mut stmts = vec![a.db.stmt("DELETE FROM class_handover WHERE class_id = ?1", &[json!(class_id)])?];
    stmts.extend(outbox_stmts(
        &a.db,
        &[Event::json("class.end.cancel", &class_id, json!({ "cancelledAt": time::now_iso(), "cancelledBy": a.email }))],
        "web",
    )?);
    a.db.batch(stmts).await?;
    audit(ctx, &a.email, "pc.class-end-cancel", Some(&a.slug), Some(&format!("수업 {class_id} 종료 요청 취소"))).await;
    okj(json!({ "ok": true, "classId": class_id }), 200)
}

async fn pc_mode(req: &mut Request, ctx: &Ctx) -> Out {
    let a = gate!(admin_gate(ctx, req).await);
    let mut pending: Vec<Value> = vec![];
    let st = match read_state(&a.db).await {
        Ok(st) => match a.db.all("SELECT class_id, requested_at FROM class_handover ORDER BY requested_at", &[]).await {
            Ok(rows) => {
                pending = rows.iter().map(|r| json!({ "classId": gv(r, "class_id"), "requestedAt": gv(r, "requested_at") })).collect();
                Some(st)
            }
            Err(_) => None,
        },
        Err(_) => None,
    };
    let f = |k: &str| st.as_ref().map(|s| gv(s, k)).unwrap_or(Value::Null);
    okj(
        json!({
            "ok": true, "mode": a.mode, "available": a.dm.available, "pcBound": a.dm.pc_install_id.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
            "tablesReady": st.is_some(), "headSeq": f("head_seq"), "lastAckSeq": f("last_ack_seq"), "lastSeenAt": f("last_seen_at"),
            "lastBackupAt": f("last_backup_at"), "bootstrapAt": f("bootstrap_at"), "pendingHandover": pending,
        }),
        200,
    )
}

async fn pc_mode_start(req: &mut Request, ctx: &Ctx) -> Out {
    let a = gate!(admin_gate(ctx, req).await);
    if !a.dm.available {
        return perr(409, "CONTROL_NOT_MIGRATED", "컨트롤 DB 에 data_mode 칸이 아직 없습니다(migrate-control-add-data-mode.sql).", None);
    }
    if a.mode == "pc" {
        return perr(409, "ALREADY_PC", "이미 PC 원본 모드입니다.", None);
    }
    if a.db.one("SELECT 1 FROM pc_sync_state WHERE id = 1", &[]).await.is_err() {
        return perr(409, "PC_TABLES_MISSING", "이 기관 DB 에 PC 동기화 표가 아직 없습니다(migrate-d1-pc-sync.sql). 모드를 올리면 모든 저장이 실패하므로 막았습니다.", None);
    }
    let rnd = u32::from_le_bytes(super::util::random_bytes::<4>());
    let code = format!("{:08}", rnd % 100_000_000);
    let exp = time::iso(time::now_ms() + APPROVAL_TTL_MS);
    a.db.run(
        "UPDATE pc_sync_state SET approval_hash = ?1, approval_exp = ?2, approval_fails = 0, mode = 'pc-migrating' WHERE id = 1",
        &[json!(sha256_hex(&code).await), json!(exp)],
    )
    .await?;
    if a.mode != "pc-migrating" {
        let now = time::now_iso();
        ctx.control()?
            .run("UPDATE institutions SET data_mode = 'pc-migrating', pc_mode_changed_at = ?1, updated_at = ?1 WHERE id = ?2", &[json!(now), json!(a.inst_id)])
            .await?;
        audit(ctx, &a.email, "pc.mode-change", Some(&a.slug), Some("data_mode server → pc-migrating (원본 PC 전환 시작)")).await;
    }
    okj(json!({ "ok": true, "approvalCode": code, "mode": "pc-migrating", "expiresAt": exp }), 200)
}

async fn pc_mode_cancel(req: &mut Request, ctx: &Ctx) -> Out {
    let a = gate!(admin_gate(ctx, req).await);
    if !a.dm.available {
        return perr(409, "CONTROL_NOT_MIGRATED", "컨트롤 DB 에 data_mode 칸이 아직 없습니다.", None);
    }
    if a.mode == "pc" {
        return perr(409, "PC_MODE_DONE", "이미 원본 PC 모드입니다(이행 완료). 서버의 개입 기록이 지워져 화면에서 되돌릴 수 없습니다 — 운영자 절차로 진행하십시오.", None);
    }
    if a.mode != "pc-migrating" {
        return perr(409, "NOT_MIGRATING", "원본 PC 로 전환 중이 아닙니다.", None);
    }
    let now = time::now_iso();
    let r = ctx
        .control()?
        .run(
            "UPDATE institutions SET data_mode = 'server', pc_install_id = NULL, pc_mode_changed_at = ?1, updated_at = ?1 WHERE id = ?2 AND data_mode = 'pc-migrating'",
            &[json!(now), json!(a.inst_id)],
        )
        .await?;
    if r.get("meta").map(|m| crate::common::js_number(m.get("changes")) == 0.0).unwrap_or(false) {
        return perr(409, "PC_MODE_DONE", "그 사이 이행이 끝나 원본 PC 모드가 되었습니다. 되돌리려면 운영자 절차로 진행하십시오.", None);
    }
    let cancelled: Vec<Value> = match a.db.all("SELECT class_id FROM class_handover ORDER BY requested_at", &[]).await {
        Ok(rows) => rows.iter().map(|r| gv(r, "class_id")).collect(),
        Err(_) => vec![],
    };
    let mut purged = 0.0;
    let res: Result<(), DbErr> = async {
        let res = a
            .db
            .batch(vec![
                a.db.stmt("DELETE FROM pc_outbox", &[])?,
                a.db.stmt("DELETE FROM class_handover", &[])?,
                a.db.stmt("DELETE FROM pc_queries", &[])?,
                a.db.stmt("UPDATE pc_sync_state SET mode = NULL, approval_hash = NULL, approval_exp = NULL, approval_fails = 0, pc_install_id = NULL WHERE id = 1", &[])?,
            ])
            .await?;
        purged = changes_at(&res, 0);
        let _ = a.db.run("UPDATE pc_sync_state SET bootstrap_iv_max = NULL WHERE id = 1", &[]).await;
        Ok(())
    }
    .await;
    if let Err(e) = res {
        worker::console_error!("pc-mode/cancel 기관 DB 정리 실패(모드는 server — 사건은 남아도 무해): {}", e.0);
    }
    audit(
        ctx,
        &a.email,
        "pc.mode-change",
        Some(&a.slug),
        Some(&format!(
            "data_mode pc-migrating → server (원본 PC 전환 취소 · 받은편지함 사본 {}건 비움 · 실행 안 된 수업 삭제 요청 {}건)",
            js::num_str(purged),
            cancelled.len()
        )),
    )
    .await;
    okj(json!({ "ok": true, "mode": "server", "purgedEvents": js::num(purged), "cancelledHandovers": cancelled }), 200)
}

async fn pc_mode_replace(req: &mut Request, ctx: &Ctx) -> Out {
    let a = gate!(admin_gate(ctx, req).await);
    if !a.dm.available {
        return perr(409, "CONTROL_NOT_MIGRATED", "컨트롤 DB 에 data_mode 칸이 아직 없습니다.", None);
    }
    let body = read_obj(ctx, req).await;
    let next = body.as_ref().and_then(|b| b.get("pcInstallId")).filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_default();
    let next = pp::trim(&next);
    if next.is_empty() || js::js_len(&next) > 128 || !pp::install_ok(&next) {
        return perr(400, "PC_INSTALL_REQUIRED", "새 원본 PC 의 설치 식별자(pcInstallId)를 본문에 넣으십시오.", None);
    }
    if a.dm.pc_install_id.as_deref() == Some(next.as_str()) {
        return perr(409, "PC_INSTALL_SAME", "지금 묶인 설치 식별자와 같습니다.", None);
    }
    ctx.control()?
        .run("UPDATE institutions SET pc_install_id = ?1, updated_at = ?2 WHERE id = ?3", &[json!(next), json!(time::now_iso()), json!(a.inst_id)])
        .await?;
    let _ = a.db.run("UPDATE pc_sync_state SET pc_install_id = ?1 WHERE id = 1", &[json!(next)]).await;
    audit(ctx, &a.email, "pc.install-replace", Some(&a.slug), Some("원본 PC 설치 식별자 교체(옛 PC 는 거부)")).await;
    okj(json!({ "ok": true, "mode": a.mode, "pcBound": true }), 200)
}

/// approvalOk(db, code) — code 는 JS `String(code || "")`
async fn approval_ok(db: &D1, code: &str) -> Result<bool, DbErr> {
    let st = read_state(db).await?;
    let h = gv(&st, "approval_hash");
    let exp = gv(&st, "approval_exp");
    if !js::truthy(&h) || !js::truthy(&exp) || time::parse_ms(&js::to_js_string(&exp)) < time::now_ms() {
        return Ok(false);
    }
    if pp::eight_digits(code) && h.as_str() == Some(sha256_hex(code).await.as_str()) {
        return Ok(true);
    }
    db.run(
        "UPDATE pc_sync_state SET approval_fails = approval_fails + 1,
                    approval_hash = CASE WHEN approval_fails + 1 >= 5 THEN NULL ELSE approval_hash END,
                    approval_exp  = CASE WHEN approval_fails + 1 >= 5 THEN NULL ELSE approval_exp END WHERE id = 1",
        &[],
    )
    .await?;
    Ok(false)
}
fn code_of(v: Option<&Value>) -> String {
    v.filter(|x| js::truthy(x)).map(js::to_js_string).unwrap_or_default()
}

async fn bootstrap(req: &mut Request, ctx: &Ctx) -> Out {
    let g = gate!(pc_gate(ctx, req, &["pc-migrating"], true).await);
    if !approval_ok(&g.db, &query(req, "code").unwrap_or_default()).await? {
        return perr(403, "APPROVAL_CODE", "승인 코드가 틀렸거나 만료(30분)되었습니다. 웹 관리 화면에서 다시 받으십시오.", None);
    }
    let part = query(req, "part").unwrap_or_default();
    let page = pp::int_in_q(query(req, "page").as_deref(), 0.0, 1_000_000.0, 0.0);
    let (true, Ok(page)) = (BOOTSTRAP_PARTS.contains(&part.as_str()), page) else {
        return perr(400, "BAD_QUERY", &format!("part 는 {} 중 하나여야 합니다.", BOOTSTRAP_PARTS.join("|")), None);
    };
    let (all, opened, broken) = bootstrap_part(ctx, &g.db, g.inst_id, &part).await?.unwrap_or_default();
    let (rows, more) = page_slice(&all, page, page_size());
    let st = read_state(&g.db).await?;
    if opened > 0 {
        audit(ctx, &format!("pc:{}", g.slug), "pc.names-opened", Some(&g.slug), Some(&format!("부트스트랩({part})에서 이름 {opened}건 열어 전달(복호 실패 {broken})"))).await;
    }
    okj(
        json!({ "ok": true, "part": part, "rows": rows, "page": js::num(page), "more": more, "counts": { "rows": all.len(), "broken": broken },
                "hash": hash_rows(&all).await, "inboxSeq": gv(&st, "head_seq") }),
        200,
    )
}

/// done 의 마무리(finish) — (purged, purgedActions, handedLate)
async fn bootstrap_finish(db: &D1, body: &Value, iv_max: Option<f64>) -> Result<(f64, f64, usize), DbErr> {
    let late = db
        .all(
            "SELECT id, class_id, member_no, session_date, action, reasons, recorded_by, recorded_at FROM absence_interventions WHERE id > ?1 AND deleted_at IS NULL ORDER BY id",
            &[js::num(iv_max.unwrap_or(-1.0))],
        )
        .await
        .unwrap_or_default();
    let late_events: Vec<Event> = late
        .iter()
        .map(|r| {
            Event::json(
                "intervention.record",
                &js::to_js_string(&gv(r, "id")),
                json!({ "classId": gv(r,"class_id"), "memberNo": gv(r,"member_no"), "sessionDate": gv(r,"session_date"), "action": gv(r,"action"),
                        "reasons": split_reasons(&gv(r,"reasons")), "recordedBy": gv(r,"recorded_by"), "recordedAt": gv(r,"recorded_at") }),
            )
        })
        .collect();
    let seq = pp::int_in(body.get("seq"), 0.0, pp::MAX_SAFE_INTEGER, 0.0).unwrap_or(0.0);
    let backup_at = iso_or_null(body.get("backupAt"));
    let now = time::now_iso();
    let has_actions = db.one("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'connection_actions'", &[]).await?.is_some();
    let mut stmts = vec![db.stmt("DELETE FROM absence_interventions", &[])?];
    let late_n = if late_events.is_empty() { 0 } else { late_events.len() + 1 };
    if !late_events.is_empty() {
        stmts.extend(outbox_stmts(db, &late_events, "web")?);
    }
    if has_actions {
        stmts.push(db.stmt("DELETE FROM connection_actions", &[])?);
    }
    stmts.push(db.stmt(
        "UPDATE pc_sync_state SET mode = 'pc', bootstrap_at = COALESCE(bootstrap_at, ?1), delivered_seq = MAX(delivered_seq, ?2),
                   last_ack_seq = MAX(last_ack_seq, ?2), last_backup_at = COALESCE(?3, last_backup_at) WHERE id = 1",
        &[json!(now), js::num(seq), backup_at],
    )?);
    let res = db.batch(stmts).await?;
    Ok((changes_at(&res, 0), if has_actions { changes_at(&res, 1 + late_n) } else { 0.0 }, late.len()))
}

async fn bootstrap_done(req: &mut Request, ctx: &Ctx) -> Out {
    let g = gate!(pc_gate(ctx, req, &["pc-migrating", "pc"], true).await);
    let Some(body) = read_obj(ctx, req).await else { return perr(400, "BAD_JSON", "JSON 본문을 읽을 수 없습니다.", None) };
    let code = code_of(body.get("code"));
    let actor = format!("pc:{}", g.slug);
    if g.mode == "pc" {
        if !approval_ok(&g.db, &code).await? {
            return perr(403, "PC_MODE_OFF", "이 기관은 이미 PC 원본 모드입니다(부트스트랩 완료). 승인 코드가 만료돼 재시도로 인정할 수 없습니다.", None);
        }
        let st = read_state(&g.db).await?;
        let mut resumed = None;
        if !js::truthy(&gv(&st, "bootstrap_at")) {
            let iv_seen = match g.db.one("SELECT bootstrap_iv_max AS m FROM pc_sync_state WHERE id = 1", &[]).await {
                Ok(r) => r.map(|r| gv(&r, "m")).filter(|m| !m.is_null()).map(|m| crate::common::js_number(Some(&m))),
                Err(_) => None,
            };
            match bootstrap_finish(&g.db, &body, iv_seen).await {
                Ok(r) => resumed = Some(r),
                Err(e) => {
                    worker::console_error!("bootstrap/done 재개 실패: {}", e.0);
                    return perr(503, "BOOTSTRAP_INCOMPLETE", "모드는 pc 이지만 기관 DB 마무리가 아직 안 됐습니다. 다시 보내십시오.", None);
                }
            }
            audit(ctx, &actor, "pc.mode-change", Some(&g.slug), Some(&format!("부트스트랩 마무리 재개 · 서버 개입 기록 {}건 삭제", js::num_str(resumed.unwrap().0)))).await;
        }
        let mut m = Map::new();
        m.insert("ok".into(), json!(true));
        m.insert("replayed".into(), json!(true));
        m.insert("mode".into(), json!("pc"));
        if let Some(r) = resumed {
            m.insert("purgedInterventions".into(), js::num(r.0));
        }
        return okj(Value::Object(m), 200);
    }
    if !approval_ok(&g.db, &code).await? {
        return perr(403, "APPROVAL_CODE", "승인 코드가 틀렸거나 만료되었습니다.", None);
    }
    let hashes = body.get("hashes").filter(|v| js::truthy(v)).cloned().unwrap_or(json!({}));
    let counts = body.get("counts").filter(|v| js::truthy(v)).cloned().unwrap_or(json!({}));
    let mut mismatch = vec![];
    let mut iv_max = 0f64;
    for part in BOOTSTRAP_PARTS {
        let (rows, _, _) = bootstrap_part(ctx, &g.db, g.inst_id, part).await?.unwrap_or_default();
        let h = hash_rows(&rows).await;
        if part == "interventions" {
            for row in &rows {
                let x = crate::common::js_number(row.get("id"));
                iv_max = iv_max.max(if x.is_nan() { 0.0 } else { x });
            }
        }
        if hashes.get(part).and_then(|v| v.as_str()) != Some(h.as_str()) || crate::common::js_number(counts.get(part)) != rows.len() as f64 {
            mismatch.push(json!({ "part": part, "server": { "rows": rows.len(), "hash": h } }));
        }
    }
    let late_now = match g.db.one("SELECT MAX(id) AS m FROM absence_interventions", &[]).await {
        Ok(Some(r)) => {
            let m = gv(&r, "m");
            if m.is_null() { 0.0 } else { crate::common::js_number(Some(&m)) }
        }
        _ => 0.0,
    };
    if late_now > iv_max {
        mismatch.push(json!({ "part": "interventions", "server": { "lateAfterRecount": true } }));
    }
    if !mismatch.is_empty() {
        return perr(409, "BOOTSTRAP_MISMATCH", "PC 가 받은 것과 서버 집계가 다른 부분이 있습니다. 모드를 바꾸지 않았습니다.", Some(json!({ "mismatch": mismatch })));
    }
    if let Err(e) = g.db.run("UPDATE pc_sync_state SET bootstrap_iv_max = ?1 WHERE id = 1", &[js::num(iv_max)]).await {
        worker::console_error!("bootstrap_iv_max 기록 실패(칸 없음?): {}", e.0);
    }
    let sw: Result<Value, String> = async {
        let ctl = ctx.control().map_err(|f| f.error)?;
        ctl.run(
            "UPDATE institutions SET data_mode = 'pc', pc_mode_changed_at = ?1, updated_at = ?1 WHERE id = ?2 AND data_mode = 'pc-migrating'",
            &[json!(time::now_iso()), json!(g.inst_id)],
        )
        .await
        .map_err(|e| e.0)
    }
    .await;
    match sw {
        Ok(sw) => {
            if sw.get("meta").map(|m| crate::common::js_number(m.get("changes")) == 0.0).unwrap_or(false) {
                return perr(409, "MIGRATION_CANCELLED", "관리 화면에서 원본 PC 전환이 취소되었습니다. 모드를 바꾸지 않았습니다 — 이 PC 원본은 쓰지 마십시오.", None);
            }
        }
        Err(e) => {
            worker::console_error!("bootstrap/done 컨트롤 갱신 실패: {}", e);
            return perr(503, "CONTROL_DOWN", "컨트롤 DB 모드 전환에 실패했습니다. 아무것도 지우지 않았습니다 — 다시 보내십시오.", None);
        }
    }
    let r = match bootstrap_finish(&g.db, &body, Some(iv_max)).await {
        Ok(r) => r,
        Err(e) => {
            worker::console_error!("bootstrap/done 기관 DB 마무리 실패: {}", e.0);
            return perr(503, "BOOTSTRAP_INCOMPLETE", "모드는 pc 로 바뀌었지만 기관 DB 마무리가 실패했습니다. 같은 요청을 다시 보내면 이어서 마무리합니다.", None);
        }
    };
    audit(
        ctx,
        &actor,
        "pc.mode-change",
        Some(&g.slug),
        Some(&format!("data_mode pc-migrating → pc (부트스트랩 완료 · 서버 개입 기록 {}건 · 대처 {}건 삭제)", js::num_str(r.0), js::num_str(r.1))),
    )
    .await;
    okj(json!({ "ok": true, "mode": "pc", "purgedInterventions": js::num(r.0) }), 200)
}
