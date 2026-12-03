//! pc-queries.js — PC 원본 전환의 읽기 쪽: 행 해시, 수업 종료 이관 스냅숏, 부트스트랩 부분 읽기, 조회 대행.
//! 이름은 여기서만 열린다(namebox::open_name).
use super::pc_outbox::{query_seq_stmt, NOW};
use super::pure::{js, pc as pp};
use crate::common::{time, Ctx, DbErr, Stmt, D1};
use serde_json::{json, Map, Value};
use wasm_bindgen::JsValue;

pub use pp::rows_text;

/// sha256Hex(text) — crypto.subtle.digest("SHA-256") → 소문자 hex
pub async fn sha256_hex(text: &str) -> String {
    crate::common::wcrypto::sha256_hex(text.as_bytes()).await
}
/// hashRows(rows)
pub async fn hash_rows(rows: &[Value]) -> String {
    sha256_hex(&rows_text(rows)).await
}

/// globalThis.<name> 의 수(시험이 경계를 줄일 때 쓴다). 없거나 0 이면 None.
pub fn global_num(name: &str) -> Option<f64> {
    let v = js_sys::Reflect::get(&js_sys::global(), &JsValue::from_str(name)).ok()?;
    if v.is_undefined() || v.is_null() {
        return None;
    }
    let n = js_sys::Number::from(v).value_of();
    if n == 0.0 || n.is_nan() { None } else { Some(n) }
}

/// pageSize()
pub fn page_size() -> f64 {
    global_num("__TC_PC_PAGE_ROWS__").unwrap_or(5000.0)
}

/// setTimeout 대기
pub async fn sleep_ms(ms: f64) {
    let ms = if ms.is_finite() && ms > 0.0 { ms } else { 0.0 };
    worker::Delay::from(std::time::Duration::from_millis(ms as u64)).await;
}

fn g(r: &Value, k: &str) -> Value {
    r.get(k).cloned().unwrap_or(Value::Null)
}

/// openRows — 등록 행의 이름 봉투를 연다. (행들, 연 건수, 실패 건수)
async fn open_rows(ctx: &Ctx, inst_id: i64, rows: Vec<Value>) -> (Vec<Value>, i64, i64) {
    let (mut opened, mut broken) = (0, 0);
    let mut out = vec![];
    let names: Vec<Value> = rows.iter().map(|r| g(r, "name")).collect();
    let items: Vec<(&Value, String)> = rows.iter().zip(&names).map(|(r, n)| (n, js::to_js_string(&g(r, "member_no")))).collect();
    let all = super::namebox::open_name_many(ctx, &items, inst_id).await;
    drop(items);
    for (r, o) in rows.into_iter().zip(all) {
        opened += 1;
        if o.broken {
            broken += 1;
        }
        let mut m = r.as_object().cloned().unwrap_or_default();
        m.insert("name".into(), json!(o.name));
        m.insert("nameBroken".into(), json!(o.broken));
        out.push(Value::Object(m));
    }
    (out, opened, broken)
}

/// classSnapshot 결과
pub struct Snapshot {
    pub counts: Value,
    pub hash: String,
    pub parts: Map<String, Value>,
    pub opened: i64,
    pub broken: i64,
}

/// classSnapshot(env, db, instId, classId)
pub async fn class_snapshot(ctx: &Ctx, db: &D1, inst_id: i64, class_id: &str) -> Result<Snapshot, DbErr> {
    let enr_raw = db
        .all(
            "
    SELECT e.member_no, m.name, e.status
      FROM enrollments e JOIN members m ON m.member_no = e.member_no
     WHERE e.class_id = ?1 ORDER BY e.member_no
  ",
            &[json!(class_id)],
        )
        .await?;
    let (rows, opened, broken) = open_rows(ctx, inst_id, enr_raw).await;
    let enrollments: Vec<Value> = rows
        .iter()
        .map(|r| {
            let mut row = json!({ "memberNo": g(r, "member_no"), "name": g(r, "name"), "status": g(r, "status") });
            if r["nameBroken"] == true {
                row["nameBroken"] = json!(true);
            }
            row
        })
        .collect();
    let attendance: Vec<Value> = db
        .all(
            "
    SELECT e.member_no, a.round_no, a.session_date, a.status, a.recorded_at, a.recorded_by
      FROM attendance a JOIN enrollments e ON e.id = a.enrollment_id
     WHERE e.class_id = ?1 ORDER BY e.member_no, a.round_no, a.id
  ",
            &[json!(class_id)],
        )
        .await?
        .iter()
        .map(|r| {
            json!({ "memberNo": g(r, "member_no"), "roundNo": g(r, "round_no"), "sessionDate": g(r, "session_date"), "status": g(r, "status"),
                    "recordedAt": g(r, "recorded_at"), "recordedBy": g(r, "recorded_by") })
        })
        .collect();
    let notices: Vec<Value> = db
        .all(
            "
    SELECT member_no, session_date, submitted_at, method FROM absence_notices
     WHERE class_id = ?1 ORDER BY member_no, session_date
  ",
            &[json!(class_id)],
        )
        .await?
        .iter()
        .map(|r| json!({ "memberNo": g(r, "member_no"), "sessionDate": g(r, "session_date"), "submittedAt": g(r, "submitted_at"), "method": g(r, "method") }))
        .collect();
    let counts = json!({ "attendance": attendance.len(), "enrollments": enrollments.len(), "notices": notices.len() });
    let hash = sha256_hex(&[rows_text(&enrollments), rows_text(&attendance), rows_text(&notices)].join("\n")).await;
    let mut parts = Map::new();
    parts.insert("enrollments".into(), Value::Array(enrollments));
    parts.insert("attendance".into(), Value::Array(attendance));
    parts.insert("notices".into(), Value::Array(notices));
    Ok(Snapshot { counts, hash, parts, opened, broken })
}

pub const HANDOVER_PARTS: [&str; 3] = ["enrollments", "attendance", "notices"];
pub const BOOTSTRAP_PARTS: [&str; 8] = ["classes", "terms", "members", "enrollments", "attendance", "notices", "interventions", "analysisContext"];

async fn try_all(db: &D1, sql: &str) -> Vec<Value> {
    db.all(sql, &[]).await.unwrap_or_default()
}

/// 저장된 사유(쉼표 이음) → 배열
pub fn split_reasons(v: &Value) -> Value {
    if js::truthy(v) {
        Value::Array(js::to_js_string(v).split(',').map(|s| json!(s)).collect())
    } else {
        json!([])
    }
}

/// bootstrapPart(env, db, instId, part) → Some((rows, opened, broken)) / 모르는 부분이면 None
pub async fn bootstrap_part(ctx: &Ctx, db: &D1, inst_id: i64, part: &str) -> Result<Option<(Vec<Value>, i64, i64)>, DbErr> {
    let (mut opened, mut broken) = (0, 0);
    let rows: Vec<Value> = match part {
        "classes" => db
            .all(
                "SELECT id, name, term, day, recurrence, anchor_date, time, start_time, end_time, place, tch, mgr, cap, enr, wait, updated_at
                              FROM classes ORDER BY id",
                &[],
            )
            .await?
            .iter()
            .map(|r| {
                json!({ "id": g(r,"id"), "name": g(r,"name"), "term": g(r,"term"), "day": g(r,"day"), "recurrence": g(r,"recurrence"),
                    "anchorDate": g(r,"anchor_date"), "time": g(r,"time"), "startTime": g(r,"start_time"), "endTime": g(r,"end_time"),
                    "place": g(r,"place"), "tch": g(r,"tch"), "mgr": g(r,"mgr"), "cap": g(r,"cap"), "enr": g(r,"enr"), "wait": g(r,"wait"),
                    "rowVersion": g(r,"updated_at") })
            })
            .collect(),
        "terms" => {
            let terms = try_all(db, "SELECT id, name, start_date, end_date, sort FROM terms ORDER BY sort, id").await;
            let class_terms = try_all(db, "SELECT class_id, start_date, end_date FROM class_terms ORDER BY class_id").await;
            let breaks = try_all(db, "SELECT id, scope, owner_id, name, start_date, end_date, sort FROM term_breaks ORDER BY scope, owner_id, sort, id").await;
            vec![json!({
                "terms": terms.iter().map(|t| json!({ "id": g(t,"id"), "name": g(t,"name"), "start": g(t,"start_date"), "end": g(t,"end_date"), "sort": g(t,"sort") })).collect::<Vec<_>>(),
                "classTerms": class_terms.iter().map(|o| json!({ "classId": g(o,"class_id"), "start": g(o,"start_date"), "end": g(o,"end_date") })).collect::<Vec<_>>(),
                "breaks": breaks.iter().map(|b| json!({ "id": g(b,"id"), "scope": g(b,"scope"), "ownerId": g(b,"owner_id"), "name": g(b,"name"), "start": g(b,"start_date"), "end": g(b,"end_date"), "sort": g(b,"sort") })).collect::<Vec<_>>(),
            })]
        }
        "members" => {
            let raw = db.all("SELECT member_no, name FROM members ORDER BY member_no", &[]).await?;
            let (rows, o, b) = open_rows(ctx, inst_id, raw).await;
            opened = o;
            broken = b;
            rows.iter()
                .map(|r| {
                    let mut row = json!({ "memberNo": g(r, "member_no"), "name": g(r, "name") });
                    if r["nameBroken"] == true {
                        row["nameBroken"] = json!(true);
                    }
                    row
                })
                .collect()
        }
        "enrollments" => db
            .all("SELECT class_id, member_no, status FROM enrollments ORDER BY class_id, member_no", &[])
            .await?
            .iter()
            .map(|r| json!({ "classId": g(r,"class_id"), "memberNo": g(r,"member_no"), "status": g(r,"status") }))
            .collect(),
        "attendance" => db
            .all(
                "
        SELECT e.class_id, e.member_no, a.round_no, a.session_date, a.status, a.recorded_at, a.recorded_by
          FROM attendance a JOIN enrollments e ON e.id = a.enrollment_id
         ORDER BY e.class_id, e.member_no, a.round_no, a.id",
                &[],
            )
            .await?
            .iter()
            .map(|r| {
                json!({ "classId": g(r,"class_id"), "memberNo": g(r,"member_no"), "roundNo": g(r,"round_no"), "sessionDate": g(r,"session_date"),
                        "status": g(r,"status"), "recordedAt": g(r,"recorded_at"), "recordedBy": g(r,"recorded_by") })
            })
            .collect(),
        "notices" => db
            .all("SELECT class_id, member_no, session_date, submitted_at, method FROM absence_notices ORDER BY class_id, member_no, session_date", &[])
            .await?
            .iter()
            .map(|r| json!({ "classId": g(r,"class_id"), "memberNo": g(r,"member_no"), "sessionDate": g(r,"session_date"), "submittedAt": g(r,"submitted_at"), "method": g(r,"method") }))
            .collect(),
        "interventions" => try_all(
            db,
            "SELECT id, class_id, member_no, session_date, action, reasons, recorded_by, recorded_at, deleted_at
                                  FROM absence_interventions ORDER BY id",
        )
        .await
        .iter()
        .map(|r| {
            json!({ "id": js::to_js_string(&g(r,"id")), "classId": g(r,"class_id"), "memberNo": g(r,"member_no"), "sessionDate": g(r,"session_date"),
                    "action": g(r,"action"), "reasons": split_reasons(&g(r,"reasons")), "recordedBy": g(r,"recorded_by"), "recordedAt": g(r,"recorded_at"),
                    "deletedAt": g(r,"deleted_at") })
        })
        .collect(),
        "analysisContext" => {
            let windows = try_all(db, "SELECT * FROM connection_schedule_windows").await;
            let expected = try_all(db, "SELECT * FROM connection_expected_sessions").await;
            vec![json!({ "scheduleWindows": windows, "expectedSessions": expected })]
        }
        _ => return Ok(None),
    };
    Ok(Some((rows, opened, broken)))
}

/* ── 조회 대행 ── */

pub const QUERY_TTL_MS: f64 = 60_000.0;
pub fn query_wait_ms() -> f64 {
    global_num("__TC_PC_QUERY_WAIT_MS__").unwrap_or(5000.0)
}
pub fn query_tick_ms() -> f64 {
    global_num("__TC_PC_QUERY_TICK_MS__").unwrap_or(250.0)
}

/// expiredQueriesStmt(db)
pub fn expired_queries_stmt(db: &D1) -> Result<Stmt, DbErr> {
    let cutoff = time::iso(time::now_ms() - QUERY_TTL_MS);
    db.stmt("DELETE FROM pc_queries WHERE created_at < ?1", &[json!(cutoff)])
}

/// askPc(db, kind, params) → (replied, items)
pub async fn ask_pc(db: &D1, kind: &str, params: &Value) -> Result<(bool, Vec<Value>), DbErr> {
    let id = super::pc_outbox::new_op_id();
    db.batch(vec![
        expired_queries_stmt(db)?,
        db.stmt("INSERT INTO pc_queries (id, kind, params) VALUES (?1, ?2, ?3)", &[json!(id), json!(kind), json!(js::stringify(params))])?,
        query_seq_stmt(db)?,
    ])
    .await?;
    let deadline = time::now_ms() + query_wait_ms();
    let tick = query_tick_ms();
    loop {
        let row = db.one("SELECT reply FROM pc_queries WHERE id = ?1 AND reply IS NOT NULL", &[json!(id)]).await?;
        if let Some(row) = row {
            db.run("DELETE FROM pc_queries WHERE id = ?1", &[json!(id)]).await?;
            let payload = parse_or_empty(&g(&row, "reply"));
            let items = payload.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            return Ok((true, items));
        }
        if time::now_ms() >= deadline {
            break;
        }
        sleep_ms(tick.min((deadline - time::now_ms()).max(1.0))).await;
    }
    Ok((false, vec![]))
}

/// `try { JSON.parse(text) || {} } catch { {} }`
pub fn parse_or_empty(text: &Value) -> Value {
    let s = js::to_js_string(text);
    match serde_json::from_str::<Value>(&s) {
        Ok(v) if js::truthy(&v) => v,
        _ => json!({}),
    }
}

/// pendingQueries(db, {onlyUndelivered})
pub async fn pending_queries(db: &D1, only_undelivered: bool) -> Result<Vec<Value>, DbErr> {
    let cutoff = time::iso(time::now_ms() - QUERY_TTL_MS);
    let rows = db
        .all(
            &format!(
                "SELECT id, kind, params FROM pc_queries WHERE reply IS NULL AND created_at >= ?1{} ORDER BY created_at",
                if only_undelivered { " AND delivered_at IS NULL" } else { "" }
            ),
            &[json!(cutoff)],
        )
        .await?;
    Ok(rows.iter().map(|r| json!({ "id": g(r, "id"), "kind": g(r, "kind"), "params": parse_or_empty(&g(r, "params")) })).collect())
}

/// markDelivered(db, ids)
pub async fn mark_delivered(db: &D1, ids: &[Value]) -> Result<(), DbErr> {
    if ids.is_empty() {
        return Ok(());
    }
    let ph = (1..=ids.len()).map(|i| format!("?{i}")).collect::<Vec<_>>().join(",");
    db.run(&format!("UPDATE pc_queries SET delivered_at = {NOW} WHERE id IN ({ph})"), ids).await?;
    Ok(())
}
