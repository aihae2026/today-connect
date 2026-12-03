//! interventions.js — 결석 개입 기록(조치 종류·사유 코드만. 메모는 서버에 오지 않는다).
//! pc 모드(data_mode='pc')는 D1 에 넣지 않고 사건(intervention.record/delete)만, GET 은 원본 PC 조회 대행.
use super::pc_outbox::{class_ending, ending_classes, new_op_id, outbox_stmts, read_mode_or_503, Event, NOW};
use super::pc_queries::{ask_pc, split_reasons};
use super::pcsync::{okj, w, Out};
use super::pure::{js, pc as pp, sms_rules::is_iso_date};
use crate::common::{json_resp, match_path, param, query, time, Ctx, Fail, D1};
use crate::core::tenant::is_pc_mode;
use serde_json::{json, Map, Value};
use worker::{Method, Request};

const VALID_ACTION: [&str; 6] = ["문자회신", "유선연락", "대면", "보류", "메모", "이상없음"];
const VALID_REASON: [&str; 6] = ["건강", "입원", "가족", "이동", "우울·고립", "참여곤란"];
const ALLOWED_BODY_KEYS: [&str; 5] = ["classId", "memberNo", "sessionDate", "action", "reasons"];
const MEMBER_WINDOW_DAYS: i64 = 180;
const MEMBER_LIMIT: i64 = 50;
const SELECT_COLS: &str = "id, class_id, member_no, session_date, action, reasons, recorded_by, recorded_at";

fn legacy_action(a: &str) -> &str {
    match a {
        "연락함" => "유선연락",
        "대면함" => "대면",
        x => x,
    }
}

/// parseReasons(v) — Ok(None)=null, Ok(Some(저장 문자열)), Err(문구)
fn parse_reasons(v: Option<&Value>) -> Result<Option<String>, String> {
    let v = match v {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(s)) if s.is_empty() => return Ok(None),
        Some(v) => v,
    };
    let Value::Array(a) = v else { return Err("사유는 배열이어야 합니다.".into()) };
    if a.len() > VALID_REASON.len() {
        return Err("사유가 너무 많습니다.".into());
    }
    let mut set = vec![];
    for raw in a {
        let t = pp::trim(&if js::truthy(raw) { js::to_js_string(raw) } else { String::new() });
        if !VALID_REASON.contains(&t.as_str()) {
            return Err(format!("사유는 {} 중에서만 고를 수 있습니다(받은 값: {}).", VALID_REASON.join("·"), pp::slice16(&t, 20)));
        }
        set.push(t);
    }
    if set.is_empty() {
        return Ok(None);
    }
    Ok(Some(VALID_REASON.iter().filter(|r| set.iter().any(|s| s == *r)).cloned().collect::<Vec<_>>().join(",")))
}

fn g(r: &Value, k: &str) -> Value {
    r.get(k).cloned().unwrap_or(Value::Null)
}
fn to_dto(r: &Value) -> Value {
    json!({ "id": g(r,"id"), "classId": g(r,"class_id"), "memberNo": g(r,"member_no"), "sessionDate": g(r,"session_date"), "action": g(r,"action"),
            "reasons": split_reasons(&g(r,"reasons")), "recordedBy": g(r,"recorded_by"), "recordedAt": g(r,"recorded_at") })
}
/// c.json(body, status) — 헤더 없이
fn j(body: Value, status: u16) -> Out {
    w(json_resp(&body, status))
}
fn e(status: u16, msg: impl Into<String>) -> Out {
    j(json!({ "ok": false, "error": msg.into() }), status)
}

struct Gate {
    email: String,
    db: D1,
    pc_mode: bool,
    any_pc: bool,
}

async fn gate(ctx: &Ctx, req: &Request) -> Result<Gate, Out> {
    let u = match crate::core::auth::require_admin(ctx, req).await {
        Ok(u) => u,
        Err(f) if f.is_throw() => return Err(Err(f)),
        Err(f) => return Err(e(f.status, f.error)),
    };
    let t = crate::core::auth::require_inst_u(ctx, &u).map_err(|f| e(f.status, f.error))?;
    let d = crate::core::db::db_for(ctx, Some(t.inst_id as f64), Some(&t.slug)).map_err(|f| e(f.status, f.error))?;
    let dm = match read_mode_or_503(ctx, d.inst_id).await {
        Ok(m) => m,
        Err(f) => return Err(j(json!({ "ok": false, "error": f.error, "code": f.code }), f.status)),
    };
    Ok(Gate { email: u.email.clone(), db: d.db, pc_mode: dm.mode == "pc", any_pc: is_pc_mode(&dm.mode) })
}

/// guardEnding — 종료 대기 수업이면 409 응답
async fn guard_ending(g: &Gate, class_id: &Value) -> Result<Option<Out>, Fail> {
    if !g.any_pc || !js::truthy(class_id) {
        return Ok(None);
    }
    let ending = ending_classes(&g.db, &[js::to_js_string(class_id)]).await?;
    if ending.is_empty() {
        return Ok(None);
    }
    let f = class_ending(&ending, None);
    Ok(Some(j(json!({ "ok": false, "error": f.error, "code": f.code, "classIds": f.extra["classIds"] }), 409)))
}

async fn pc_last_seen(db: &D1) -> Value {
    match db.one("SELECT last_seen_at FROM pc_sync_state WHERE id = 1", &[]).await {
        Ok(Some(r)) if js::truthy(&g(&r, "last_seen_at")) => g(&r, "last_seen_at"),
        _ => Value::Null,
    }
}

pub async fn route(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Option<worker::Result<worker::Response>> {
    use crate::core::router::finish;
    let r = if *method == Method::Get && path == "/api/interventions" {
        list(req, ctx).await
    } else if *method == Method::Post && path == "/api/interventions" {
        create(req, ctx).await
    } else if let (true, Some(ps)) = (*method == Method::Delete, match_path("/api/interventions/:id", path)) {
        remove(req, ctx, param(&ps, "id")).await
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

async fn list(req: &mut Request, ctx: &Ctx) -> Out {
    let gt = gate!(gate(ctx, req).await);
    let db = &gt.db;
    let date = pp::trim(&query(req, "date").unwrap_or_default());
    let member_no = pp::trim(&query(req, "memberNo").unwrap_or_default());
    if !date.is_empty() && !member_no.is_empty() {
        return e(400, "date 와 memberNo 는 함께 쓸 수 없습니다.");
    }
    // 이 뒤의 응답은 전부 Cache-Control: no-store (Hono c.header 가 남는다)
    let ns = |body: Value, st: u16| okj(body, st);
    if gt.pc_mode && !member_no.is_empty() {
        let (replied, items) = ask_pc(db, "interventions", &json!({ "memberNo": member_no })).await?;
        if replied {
            return ns(json!({ "ok": true, "source": "pc", "memberNo": member_no, "items": items }), 200);
        }
        return ns(json!({ "ok": true, "source": "offline", "memberNo": member_no, "items": [], "pcLastSeenAt": pc_last_seen(db).await }), 200);
    }
    if !member_no.is_empty() {
        let rows = db
            .all(
                &format!(
                    "
        SELECT {SELECT_COLS} FROM absence_interventions
         WHERE member_no = ?1 AND deleted_at IS NULL
           AND session_date >= date('now', '-{MEMBER_WINDOW_DAYS} days')
         ORDER BY session_date DESC, recorded_at DESC
         LIMIT {MEMBER_LIMIT}
      "
                ),
                &[json!(member_no)],
            )
            .await?;
        return ns(json!({ "ok": true, "memberNo": member_no, "items": rows.iter().map(to_dto).collect::<Vec<_>>() }), 200);
    }
    let today = time::kst_today();
    let day = if date.is_empty() { today.clone() } else { date };
    if !is_iso_date(&day) {
        return ns(json!({ "ok": false, "error": "date 는 YYYY-MM-DD 형식이어야 합니다." }), 400);
    }
    if day > today {
        return ns(json!({ "ok": false, "error": format!("아직 오지 않은 날짜({day})는 조회할 수 없습니다.") }), 400);
    }
    if gt.pc_mode {
        let (replied, items) = ask_pc(db, "interventions", &json!({ "date": day })).await?;
        if replied {
            return ns(json!({ "ok": true, "source": "pc", "date": day, "items": items }), 200);
        }
        return ns(json!({ "ok": true, "source": "offline", "date": day, "items": [], "pcLastSeenAt": pc_last_seen(db).await }), 200);
    }
    let rows = db
        .all(
            &format!(
                "
      SELECT {SELECT_COLS} FROM absence_interventions
       WHERE session_date = ?1 AND deleted_at IS NULL
       ORDER BY recorded_at
    "
            ),
            &[json!(day)],
        )
        .await?;
    ns(json!({ "ok": true, "date": day, "items": rows.iter().map(to_dto).collect::<Vec<_>>() }), 200)
}

fn str_field(b: &Map<String, Value>, k: &str) -> String {
    pp::trim(&b.get(k).filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_default())
}

async fn create(req: &mut Request, ctx: &Ctx) -> Out {
    let gt = gate!(gate(ctx, req).await);
    let db = &gt.db;
    let body = match ctx.body_json(req).await {
        Ok(v) => v,
        Err(_) => return e(400, "JSON 본문을 읽을 수 없습니다."),
    };
    let Value::Object(b) = body else { return e(400, "본문은 객체여야 합니다.") };
    let extra: Vec<&String> = b.keys().filter(|k| !ALLOWED_BODY_KEYS.contains(&k.as_str())).collect();
    if !extra.is_empty() {
        return e(
            400,
            format!(
                "이 서버는 개입 내용(메모)을 저장하지 않습니다 — 조치 종류만 기록됩니다. 허용되지 않은 항목: {}",
                extra.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ")
            ),
        );
    }
    let class_id = str_field(&b, "classId");
    let member_no = str_field(&b, "memberNo");
    let session_date = str_field(&b, "sessionDate");
    let raw_action = str_field(&b, "action");
    let action = legacy_action(&raw_action).to_string();
    let reasons = match parse_reasons(b.get("reasons")) {
        Ok(r) => r,
        Err(m) => return e(400, m),
    };
    if class_id.is_empty() || member_no.is_empty() {
        return e(400, "classId 와 memberNo 는 필수입니다.");
    }
    if !VALID_ACTION.contains(&action.as_str()) {
        return e(400, format!("조치는 {} 중 하나여야 합니다.", VALID_ACTION.join("·")));
    }
    if !is_iso_date(&session_date) {
        return e(400, "sessionDate 는 YYYY-MM-DD 형식이어야 합니다.");
    }
    let today = time::kst_today();
    if session_date > today {
        return e(400, format!("아직 오지 않은 날짜({session_date})의 개입은 기록할 수 없습니다. 오늘은 {today} 입니다."));
    }
    let enr = db
        .one("SELECT id FROM enrollments WHERE class_id = ?1 AND member_no = ?2 AND status = 'active' LIMIT 1", &[json!(class_id), json!(member_no)])
        .await?;
    if enr.is_none() {
        return e(404, "이 반의 활성 등록이 아닙니다.");
    }
    if let Some(r) = guard_ending(&gt, &json!(class_id)).await? {
        return r;
    }
    let reasons_arr = match &reasons {
        Some(r) => Value::Array(r.split(',').map(|s| json!(s)).collect()),
        None => json!([]),
    };
    if gt.pc_mode {
        let op_id = new_op_id();
        let recorded_at = time::now_iso();
        let item = json!({ "id": op_id, "classId": class_id, "memberNo": member_no, "sessionDate": session_date, "action": action,
                           "reasons": reasons_arr, "recordedBy": gt.email, "recordedAt": recorded_at });
        let ev = Event::json(
            "intervention.record",
            &op_id,
            json!({ "classId": class_id, "memberNo": member_no, "sessionDate": session_date, "action": action, "reasons": reasons_arr,
                    "recordedBy": gt.email, "recordedAt": recorded_at }),
        )
        .with_op_id(&op_id);
        let r = match outbox_stmts(db, &[ev], "web") {
            Ok(s) => db.batch(s).await.map(|_| ()),
            Err(x) => Err(x),
        };
        if let Err(x) = r {
            worker::console_error!("개입 사건 기록 실패: {}", x.0);
            return e(500, "개입 기록을 원본 PC 로 보내지 못했습니다. 담당자에게 알려 주십시오.");
        }
        return okj(json!({ "ok": true, "item": item, "source": "pc" }), 201);
    }
    let inserted = async {
        let r = db
            .run(
                "
        INSERT INTO absence_interventions (class_id, member_no, session_date, action, reasons, recorded_by)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ",
                &[json!(class_id), json!(member_no), json!(session_date), json!(action), json!(reasons), json!(gt.email)],
            )
            .await?;
        let id = r.pointer("/meta/last_row_id").cloned().unwrap_or(Value::Null);
        db.one(&format!("SELECT {SELECT_COLS} FROM absence_interventions WHERE id = ?1"), &[id]).await
    }
    .await;
    let inserted = match inserted {
        Ok(v) => v,
        Err(x) => {
            worker::console_error!("개입 기록 저장 실패: {}", x.0);
            return e(500, "개입 기록을 저장하지 못했습니다. 담당자에게 알려 주십시오.");
        }
    };
    let Some(inserted) = inserted else { return Err(Fail::internal("Cannot read properties of null")) };
    okj(json!({ "ok": true, "item": to_dto(&inserted) }), 201)
}

async fn remove(req: &mut Request, ctx: &Ctx, raw: &str) -> Out {
    let gt = gate!(gate(ctx, req).await);
    let db = &gt.db;
    if gt.pc_mode {
        let raw_id = pp::trim(raw);
        if raw_id.is_empty() || js::js_len(&raw_id) > 64 || !pp::install_ok(&raw_id) {
            return e(400, "개입 기록 id 가 올바르지 않습니다.");
        }
        let ev = Event::json("intervention.delete", &raw_id, json!({ "deletedAt": time::now_iso(), "deletedBy": gt.email }));
        let r = match outbox_stmts(db, &[ev], "web") {
            Ok(s) => db.batch(s).await.map(|_| ()),
            Err(x) => Err(x),
        };
        if let Err(x) = r {
            worker::console_error!("개입 취소 사건 기록 실패: {}", x.0);
            return e(500, "개입 기록 취소를 원본 PC 로 보내지 못했습니다. 담당자에게 알려 주십시오.");
        }
        return okj(json!({ "ok": true, "id": raw_id, "source": "pc" }), 200);
    }
    let id = js::to_number(&json!(raw));
    if !(id.is_finite() && id.fract() == 0.0 && id > 0.0) {
        return e(400, "개입 기록 id 가 올바르지 않습니다.");
    }
    let idv = js::num(id);
    if gt.any_pc {
        let row = db.one("SELECT class_id FROM absence_interventions WHERE id = ?1", &[idv.clone()]).await?;
        let cid = row.map(|r| g(&r, "class_id")).unwrap_or(Value::Null);
        if let Some(r) = guard_ending(&gt, &cid).await? {
            return r;
        }
    }
    let r = db
        .run(
            &format!(
                "
        UPDATE absence_interventions
           SET deleted_at = {NOW}, updated_at = {NOW}, row_version = row_version + 1
         WHERE id = ?1 AND deleted_at IS NULL
      "
            ),
            &[idv.clone()],
        )
        .await;
    let r = match r {
        Ok(r) => r,
        Err(x) => {
            worker::console_error!("개입 기록 취소 실패: {}", x.0);
            return e(500, "개입 기록을 취소하지 못했습니다. 담당자에게 알려 주십시오.");
        }
    };
    if crate::common::changes(&r) == 0 {
        return e(404, "해당 개입 기록이 없습니다.");
    }
    okj(json!({ "ok": true, "id": idv }), 200)
}
