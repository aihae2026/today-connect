//! pc-outbox.js — PC 받은편지함(트랜잭셔널 아웃박스). 사건 한 줄은 본 데이터 쓰기와 같은 batch 에 들어간다.
//! W1(catalog·attendance·terms)도 pc_emit / outbox_stmts / read_mode_or_503 / ending_classes / class_ending /
//! attendance_events / terms_event / NOW / KEEP_DAYS 를 쓴다.
use super::pure::{js, pc as pp};
use crate::common::{time, Ctx, DbErr, Fail, Stmt, D1, R};
use crate::core::tenant::{data_mode_for, is_pc_mode, DataMode};
use serde_json::{json, Value};

pub const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
pub const KEEP_DAYS: i64 = 14;

/// purgePolicyOf(kind)
pub fn purge_policy_of(kind: &str) -> &'static str {
    if matches!(kind, "intervention.record" | "intervention.delete" | "action.record") || kind.starts_with("action.") {
        "immediate"
    } else {
        "keep14"
    }
}

/// dailyLimitOf(env)
pub fn daily_limit_of(ctx: &Ctx) -> i64 {
    let n = crate::common::js_number(Some(&Value::String(ctx.var("PC_DAILY_LIMIT"))));
    if crate::common::is_int(n) && n > 0.0 { n as i64 } else { 20000 }
}

/// newOpId() = crypto.randomUUID()
pub fn new_op_id() -> String {
    pp::uuid_v4(super::util::random_bytes::<16>())
}

/// 사건 payload — ① 객체(JSON 으로 저장) ② { fromSql, binds } (쓴 뒤의 실제 행에서 만든다)
#[derive(Clone, Debug)]
pub enum Payload {
    Json(Value),
    FromSql { sql: String, binds: Vec<Value> },
}

#[derive(Clone, Debug)]
pub struct Event {
    pub kind: String,
    pub key: String,
    pub payload: Payload,
    pub op_id: Option<String>,
}
impl Event {
    pub fn json(kind: &str, key: &str, payload: Value) -> Event {
        Event { kind: kind.into(), key: key.into(), payload: Payload::Json(payload), op_id: None }
    }
    pub fn from_sql(kind: &str, key: &str, sql: &str, binds: Vec<Value>) -> Event {
        Event { kind: kind.into(), key: key.into(), payload: Payload::FromSql { sql: sql.into(), binds }, op_id: None }
    }
    pub fn with_op_id(mut self, op: &str) -> Event {
        self.op_id = Some(op.into());
        self
    }
}

/// outboxStmts(db, events, origin) — 사건 준비질의 + 마지막 head_seq 갱신. kind/key 가 비면 Err(JS 는 던진다).
pub fn outbox_stmts(db: &D1, events: &[Event], origin: &str) -> Result<Vec<Stmt>, DbErr> {
    let mut out = vec![];
    for ev in events {
        if ev.kind.is_empty() || ev.key.is_empty() {
            return Err(DbErr(format!("outbox 사건에 kind/key 가 없습니다: {}/{}", ev.kind, ev.key)));
        }
        let op_id = ev.op_id.clone().filter(|s| !s.is_empty()).unwrap_or_else(new_op_id);
        let purge = purge_policy_of(&ev.kind);
        match &ev.payload {
            Payload::FromSql { sql, binds } => {
                let b = binds.len();
                let mut all = binds.clone();
                all.extend([json!(op_id), json!(ev.kind), json!(ev.key), json!(origin), json!(purge)]);
                out.push(db.stmt(
                    &format!(
                        "INSERT INTO pc_outbox (op_id, kind, key, payload, origin, purge_policy)
         SELECT ?{}, ?{}, ?{}, payload, ?{}, ?{} FROM ({})",
                        b + 1, b + 2, b + 3, b + 4, b + 5, sql
                    ),
                    &all,
                )?);
            }
            Payload::Json(p) => {
                let text = if p.is_null() { "{}".to_string() } else { js::stringify(p) };
                out.push(db.stmt(
                    "INSERT INTO pc_outbox (op_id, kind, key, payload, origin, purge_policy) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    &[json!(op_id), json!(ev.kind), json!(ev.key), json!(text), json!(origin), json!(purge)],
                )?);
            }
        }
    }
    if !out.is_empty() {
        out.push(head_seq_stmt(db)?);
    }
    Ok(out)
}

/// headSeqStmt(db)
pub fn head_seq_stmt(db: &D1) -> Result<Stmt, DbErr> {
    db.stmt(
        "
    INSERT INTO pc_sync_state (id, head_seq)
    VALUES (1, (SELECT COALESCE(MAX(seq), 0) FROM pc_outbox))
    ON CONFLICT(id) DO UPDATE SET head_seq = MAX(pc_sync_state.head_seq, excluded.head_seq)
  ",
        &[],
    )
}

/// querySeqStmt(db)
pub fn query_seq_stmt(db: &D1) -> Result<Stmt, DbErr> {
    db.stmt(
        "
    INSERT INTO pc_sync_state (id, query_seq) VALUES (1, 1)
    ON CONFLICT(id) DO UPDATE SET query_seq = pc_sync_state.query_seq + 1
  ",
        &[],
    )
}

/// CONTROL_DOWN
pub fn control_down() -> Fail {
    Fail::new(503, "기관 모드를 확인하지 못해 저장하지 않았습니다(컨트롤 DB 일시 오류). 잠시 뒤 다시 시도하십시오.").code("CONTROL_DOWN")
}

/// readModeOr503(env, instId)
pub async fn read_mode_or_503(ctx: &Ctx, inst_id: i64) -> R<DataMode> {
    match data_mode_for(ctx, inst_id).await {
        Ok(m) => Ok(m),
        Err(e) => {
            worker::console_error!("{}", e);
            Err(control_down())
        }
    }
}

/// pcEmit(env, {instId, db}, stmts, events, {origin, classIds, skipHandoverGuard}) → 모드.
/// 실패는 Fail(503 CONTROL_DOWN · 409 CLASS_ENDING{classIds, mode}). DB 오류는 Fail::internal.
pub async fn pc_emit(
    ctx: &Ctx,
    inst_id: i64,
    db: &D1,
    stmts: &mut Vec<Stmt>,
    events: &[Event],
    origin: Option<&str>,
    class_ids: &[String],
    skip_handover_guard: bool,
) -> R<String> {
    let dm = read_mode_or_503(ctx, inst_id).await?;
    let mode = dm.mode;
    if !is_pc_mode(&mode) {
        return Ok(mode);
    }
    let ids: Vec<String> = class_ids.iter().filter(|x| !x.is_empty()).cloned().collect();
    if !ids.is_empty() && !skip_handover_guard {
        let ending = ending_classes(db, &ids).await?;
        if !ending.is_empty() {
            return Err(class_ending(&ending, Some(&mode)));
        }
    }
    if !events.is_empty() {
        stmts.extend(outbox_stmts(db, events, origin.unwrap_or("web"))?);
    }
    Ok(mode)
}

/// endingClasses(db, classIds) — 종료 대기 중인 수업 id(DB 값 그대로).
pub async fn ending_classes(db: &D1, class_ids: &[String]) -> Result<Vec<Value>, DbErr> {
    let mut ids: Vec<String> = vec![];
    for c in class_ids {
        if !ids.contains(c) {
            ids.push(c.clone());
        }
    }
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let ph = (1..=ids.len()).map(|i| format!("?{i}")).collect::<Vec<_>>().join(",");
    let binds: Vec<Value> = ids.iter().map(|s| json!(s)).collect();
    let rows = db.all(&format!("SELECT class_id FROM class_handover WHERE class_id IN ({ph})"), &binds).await?;
    Ok(rows.into_iter().map(|r| r.get("class_id").cloned().unwrap_or(Value::Null)).collect())
}

pub const CLASS_ENDING_MSG: &str = "종료 처리 중인 수업입니다(원본 PC 가 출결을 받아 가는 중). 끝난 뒤 다시 시도하거나 [종료 취소] 를 누르십시오.";

/// classEnding(ids, mode) — JS 객체 {ok:false, status:409, code, classIds, mode, error}.
/// mode 가 None 이면(JS undefined) mode 칸이 빠진다.
pub fn class_ending(ids: &[Value], mode: Option<&str>) -> Fail {
    let f = Fail::new(409, CLASS_ENDING_MSG).code("CLASS_ENDING").with("classIds", Value::Array(ids.to_vec()));
    match mode {
        Some(m) => f.with("mode", json!(m)),
        None => f,
    }
}

/// countPcRequest(env, db) — Ok((count, limit)) 또는 429 Fail(code PC_RATE, extra retryAfter·count·limit).
pub async fn count_pc_request(ctx: &Ctx, db: &D1) -> Result<Result<(i64, i64), Fail>, DbErr> {
    let day = time::now_iso()[..10].to_string();
    db.run(
        &format!(
            "
    INSERT INTO pc_sync_state (id, req_day, req_count, last_seen_at) VALUES (1, ?1, 1, {NOW})
    ON CONFLICT(id) DO UPDATE SET
      req_count = CASE WHEN pc_sync_state.req_day = ?1 THEN pc_sync_state.req_count + 1 ELSE 1 END,
      req_day = ?1, last_seen_at = {NOW}
  "
        ),
        &[json!(day)],
    )
    .await?;
    let st = db.one("SELECT req_count FROM pc_sync_state WHERE id = 1", &[]).await?;
    let count = st.as_ref().and_then(|r| r.get("req_count")).map(|v| crate::common::js_number(Some(v))).filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(0.0) as i64;
    let limit = daily_limit_of(ctx);
    if count > limit {
        return Ok(Err(Fail::new(429, format!("오늘 이 기관의 PC 요청이 상한({limit})을 넘었습니다. 잠시 뒤 다시 시도하십시오."))
            .code("PC_RATE")
            .with("retryAfter", json!(60))
            .with("count", json!(count))
            .with("limit", json!(limit))));
    }
    Ok(Ok((count, limit)))
}

/// purgeStmts(db, upTo)
pub fn purge_stmts(db: &D1, up_to: f64) -> Result<Vec<Stmt>, DbErr> {
    let cutoff = time::iso(time::now_ms() - KEEP_DAYS as f64 * 86400e3);
    Ok(vec![
        db.stmt("DELETE FROM pc_outbox WHERE seq <= ?1 AND purge_policy = 'immediate'", &[js::num(up_to)])?,
        db.stmt(&format!("UPDATE pc_outbox SET acked_at = {NOW} WHERE seq <= ?1 AND acked_at IS NULL"), &[js::num(up_to)])?,
        db.stmt("DELETE FROM pc_outbox WHERE acked_at IS NOT NULL AND acked_at < ?1", &[json!(cutoff)])?,
    ])
}

/// attendanceEvents 의 행 하나 — { memberNo, status }
pub struct AttRow {
    pub member_no: String,
    pub status: Value,
}

/// attendanceEvents({classId, sessionDate, roundNo, email, byMemberNo, rows, isClear})
pub fn attendance_events(
    class_id: &str,
    session_date: &str,
    round_no: &Value,
    email: &str,
    by_member_no: &std::collections::HashMap<String, Value>,
    rows: &[AttRow],
    is_clear: &dyn Fn(&Value) -> bool,
) -> Vec<Event> {
    let mut events = vec![];
    for row in rows {
        let Some(enrollment_id) = by_member_no.get(&row.member_no).filter(|v| crate::common::truthy(v)) else { continue };
        let key = format!("{}|{}|{}", class_id, row.member_no, session_date);
        if is_clear(&row.status) {
            events.push(Event::from_sql(
                "attendance.clear",
                &key,
                &format!(
                    "SELECT json_object('roundNo', ?2, 'clearedAt', {NOW}, 'clearedBy', ?3) AS payload
                   WHERE NOT EXISTS (SELECT 1 FROM attendance WHERE enrollment_id = ?1 AND round_no = ?2 AND session_date = ?4)"
                ),
                vec![enrollment_id.clone(), round_no.clone(), json!(email), json!(session_date)],
            ));
        } else {
            events.push(Event::from_sql(
                "attendance.set",
                &key,
                "SELECT json_object('roundNo', round_no, 'status', status, 'recordedAt', recorded_at, 'recordedBy', recorded_by,
                                     'rowVersion', row_version) AS payload
                    FROM attendance WHERE enrollment_id = ?1 AND round_no = ?2 AND status = ?3 AND session_date = ?4",
                vec![enrollment_id.clone(), round_no.clone(), row.status.clone(), json!(session_date)],
            ));
        }
    }
    events
}

pub const TERMS_EVENT_SQL: &str = "SELECT json_object(
  'terms', (SELECT json_group_array(json_object('id', id, 'name', name, 'start', start_date, 'end', end_date, 'sort', sort))
              FROM (SELECT id, name, start_date, end_date, sort FROM terms ORDER BY sort, id)),
  'classTerms', (SELECT json_group_array(json_object('classId', class_id, 'start', start_date, 'end', end_date))
                   FROM (SELECT class_id, start_date, end_date FROM class_terms ORDER BY class_id)),
  'breaks', (SELECT json_group_array(json_object('id', id, 'scope', scope, 'ownerId', owner_id, 'name', name, 'start', start_date, 'end', end_date, 'sort', sort))
               FROM (SELECT id, scope, owner_id, name, start_date, end_date, sort FROM term_breaks ORDER BY scope, owner_id, sort, id))
) AS payload";

/// termsEvent()
pub fn terms_event() -> Event {
    Event::from_sql("terms.put", "terms", TERMS_EVENT_SQL, vec![])
}
