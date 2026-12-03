//! attendance.js — 수업 목록 · 공개 오늘의 수업 · 출석부(명단) · 출석 저장.
use crate::args;
use crate::common::{field, js_key_order, json_resp, match_path, no_store, param, time, Ctx, Fail, Row};
use crate::core::class_schema::{has_recurrence_columns, recurrence_select, with_recurrence_defaults, with_recurrence_defaults_all};
use crate::core::router::finish;
use crate::core::schedule::scheduled_on;
use crate::core::{auth, control, db::db_for, tenant};
use crate::domain::pc_outbox;
use serde_json::{json, Map, Value};
use worker::{Method, Request, Response, Result};

type H = std::result::Result<Response, Fail>;
fn w(r: Result<Response>) -> H { r.map_err(|e| Fail::internal(e.to_string())) }
fn bad(st: u16, msg: impl Into<String>) -> H { w(json_resp(&json!({ "ok": false, "error": msg.into() }), st)) }

const VALID_STATUS: [&str; 3] = ["출석", "결석", "공결"];
fn is_clear(v: &Value) -> bool { v.is_null() || v.as_str() == Some("") }
pub const DAY_CHARS: [&str; 7] = ["월", "화", "수", "목", "금", "토", "일"];
pub const PAST_ROUND_MSG: &str = "지난 회차 기록은 관리자만 고칠 수 있습니다.";

pub fn to_class_dto(r: &Value) -> Value {
    let mut m = Map::new();
    for (k, src) in [("id", "id"), ("name", "name"), ("term", "term"), ("day", "day"), ("time", "time")] { m.insert(k.into(), r.v(src)); }
    m.insert("recurrence".into(), if r.t("recurrence") { r.v("recurrence") } else { json!("weekly") });
    m.insert("anchorDate".into(), if r.t("anchor_date") { r.v("anchor_date") } else { json!("") });
    for (k, src) in [("startTime", "start_time"), ("endTime", "end_time"), ("place", "place"), ("tch", "tch"), ("mgr", "mgr"), ("cap", "cap"), ("enr", "enr"), ("wait", "wait")] { m.insert(k.into(), r.v(src)); }
    if r.t("updated_at") { m.insert("updatedAt".into(), r.v("updated_at")); }
    Value::Object(m)
}

pub fn today_kst() -> String { time::kst_today() }
pub fn is_iso_date(v: &Value) -> bool { v.as_str().map(crate::core::schedule::valid_schedule_date).unwrap_or(false) }

/// roundNoOfDate(iso)
pub fn round_no_of_date(iso: &str) -> i64 {
    let p: Vec<f64> = iso.split('-').map(|x| crate::common::js_number(Some(&json!(x)))).collect();
    if p.len() != 3 || p.iter().any(|x| *x == 0.0 || x.is_nan()) { return 0; }
    let utc = js_sys::Reflect::get(&js_sys::global(), &"Date".into()).ok()
        .and_then(|d| js_sys::Reflect::get(&d, &"UTC".into()).ok())
        .and_then(|f| f.dyn_into::<js_sys::Function>().ok())
        .and_then(|f| f.call3(&wasm_bindgen::JsValue::NULL, &p[0].into(), &(p[1] - 1.0).into(), &p[2].into()).ok())
        .and_then(|v| v.as_f64()).unwrap_or(f64::NAN);
    let epoch = 1767225600000.0; // Date.UTC(2026,0,1)
    ((utc - epoch) / 86_400_000.0 / 7.0).floor() as i64 + 1
}
use wasm_bindgen::JsCast;

/// describe(v) — 오류 문구용
fn describe(v: Option<&Value>) -> String {
    let Some(v) = v else { return "undefined (undefined)".into() };
    let kind = match v { Value::Array(_) => "배열", Value::Null => "null", Value::String(_) => "string", Value::Number(_) => "number", Value::Bool(_) => "boolean", Value::Object(_) => "object" };
    let mut text = crate::domain::pure::js::stringify(v);
    if text.encode_utf16().count() > 60 { text = String::from_utf16_lossy(&text.encode_utf16().take(60).collect::<Vec<_>>()) + "…"; }
    format!("{text} ({kind})")
}

pub async fn route(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Option<Result<Response>> {
    let get = *method == Method::Get || *method == Method::Head;
    let r: H = if get && path == "/api/classes" {
        classes(req, ctx).await
    } else if get && let Some(ps) = match_path("/api/public/:slug/classes", path) {
        public_classes(req, ctx, param(&ps, "slug")).await
    } else if get && path == "/api/public/classes" {
        bad(404, "기관 주소가 필요합니다. /<기관주소> 로 접속해 주세요.")
    } else if get && let Some(ps) = match_path("/api/classes/:id/roster", path) {
        roster(req, ctx, param(&ps, "id")).await
    } else if *method == Method::Put && path == "/api/attendance" {
        put_attendance(req, ctx).await
    } else {
        return None;
    };
    Some(finish(r))
}

async fn classes(req: &mut Request, ctx: &Ctx) -> H {
    let u = auth::require_user(ctx, req).await?;
    let t = auth::require_inst_u(ctx, &u)?;
    let d = db_for(ctx, Some(t.inst_id as f64), Some(&t.slug))?;
    let ready = has_recurrence_columns(&d.db, Some(&d.binding)).await;
    let rows = d.db.all(&format!("
      SELECT id, name, term, day, time, start_time, end_time, place, tch, mgr, cap, enr, wait, updated_at{}
        FROM classes ORDER BY day, time, name
    ", recurrence_select(ready)), &[]).await?;
    let list: Vec<Value> = with_recurrence_defaults_all(rows).iter().map(to_class_dto).collect();
    w(no_store(json_resp(&json!({ "ok": true, "classes": list }), 200)))
}

async fn public_classes(req: &mut Request, ctx: &Ctx, slug: &str) -> H {
    let t = tenant::tenant_from_slug(ctx, slug, Some(req)).await?;
    let d = db_for(ctx, Some(t.inst_id as f64), Some(&t.slug))?;
    let wd = time::weekday(&time::kst_today()).unwrap_or(0);
    let day_char = DAY_CHARS[((wd + 6) % 7) as usize];
    let ready = has_recurrence_columns(&d.db, Some(&d.binding)).await;
    let rows = with_recurrence_defaults_all(d.db.all(&format!("SELECT id, name, day, time, place, cap, enr{} FROM classes ORDER BY time, name", recurrence_select(ready)), &[]).await?);
    let today = today_kst();
    let list: Vec<Value> = rows.iter().filter(|r| scheduled_on(r, &today)).map(|r| json!({
        "id": r.v("id"), "name": r.v("name"), "day": r.v("day"), "time": r.v("time"), "recurrence": r.v("recurrence"),
        "anchorDate": if r.t("anchor_date") { r.v("anchor_date") } else { json!("") },
        "place": if r.t("place") { r.v("place") } else { json!("") }, "cap": if r.t("cap") { r.v("cap") } else { json!(0) }, "enr": if r.t("enr") { r.v("enr") } else { json!(0) },
    })).collect();
    w(no_store(json_resp(&json!({ "ok": true, "day": day_char, "institution": tenant::open_institution(t.inst.as_ref()), "classes": list }), 200)))
}

async fn roster(req: &mut Request, ctx: &Ctx, class_id: &str) -> H {
    let a = auth::require_actor(ctx, req).await?;
    let t = auth::require_inst_a(ctx, &a)?;
    let d = db_for(ctx, Some(t.inst_id as f64), Some(&t.slug))?;
    let db = &d.db;
    let admin = a.mode == control::MODE_ADMIN;
    if a.kind == "tch" && a.class_id.as_deref() != Some(class_id) { return bad(403, "이 코드로는 다른 수업의 출석부를 열 수 없습니다."); }
    let ready = has_recurrence_columns(db, Some(&d.binding)).await;
    let cls = db.one(&format!("
      SELECT id, name, term, day, time, start_time, end_time, place, tch, mgr, cap, enr, wait, updated_at{}
        FROM classes WHERE id = ?1 LIMIT 1
    ", recurrence_select(ready)), args![class_id]).await?;
    let Some(cls) = cls.map(with_recurrence_defaults) else { return bad(404, "해당 id 의 수업이 없습니다.") };
    let rows = db.all("
      SELECT e.id AS enrollment_id, m.member_no, m.name, m.phone_tail
        FROM enrollments e
        JOIN members m ON m.member_no = e.member_no
       WHERE e.class_id = ?1 AND e.status = 'active'
       ORDER BY m.member_no
    ", args![class_id]).await?;
    let roster = crate::domain::namebox::open_names(ctx, rows, d.inst_id, true).await;
    let hist = if admin {
        db.all("
          SELECT e.member_no, a.round_no, a.session_date, a.status, a.recorded_at
            FROM attendance a JOIN enrollments e ON e.id = a.enrollment_id
           WHERE e.class_id = ?1 ORDER BY a.round_no
        ", args![class_id]).await?
    } else {
        db.all("
          SELECT e.member_no, a.round_no, a.session_date, a.status, a.recorded_at
            FROM attendance a JOIN enrollments e ON e.id = a.enrollment_id
           WHERE e.class_id = ?1 AND a.session_date = ?2 ORDER BY a.round_no
        ", args![class_id, today_kst()]).await?
    };
    let mut by: Vec<(Value, Vec<Value>)> = vec![];
    for h in &hist {
        let item = json!({ "roundNo": h.v("round_no"), "sessionDate": h.v("session_date"), "status": h.v("status"), "recordedAt": h.v("recorded_at") });
        match by.iter_mut().find(|(k, _)| *k == h.v("member_no")) { Some((_, l)) => l.push(item), None => by.push((h.v("member_no"), vec![item])) }
    }
    let list: Vec<Value> = roster.iter().map(|r| {
        let mut m = Map::new();
        m.insert("enrollmentId".into(), r.v("enrollment_id"));
        m.insert("memberNo".into(), r.v("member_no"));
        m.insert("name".into(), r.v("name"));
        m.insert("nameSealed".into(), r.v("nameSealed"));
        if r.t("nameBroken") { m.insert("nameBroken".into(), r.v("nameBroken")); }
        if admin && r.g("phone_tail").is_some() { m.insert("phoneTail".into(), r.v("phone_tail")); }
        m.insert("history".into(), Value::Array(by.iter().find(|(k, _)| *k == r.v("member_no")).map(|(_, l)| l.clone()).unwrap_or_default()));
        Value::Object(m)
    }).collect();
    w(no_store(json_resp(&json!({ "ok": true, "scope": if admin { "all" } else { "today" }, "class": to_class_dto(&cls), "roster": list }), 200)))
}

#[derive(Clone)]
struct Cur { status: String, recorded_at: String, session_date: String }

// ★ 2026-11-11 출결 키 = (등록, 회차, 날짜) — "이 회차 + 이 날짜" 의 행만 본다(JS attendance.js readCurrent 와 같다).
async fn read_current(db: &crate::common::D1, class_id: &Value, round_no: i64, sd: &str) -> std::result::Result<Vec<(Value, Cur)>, Fail> {
    let rows = db.all("
      SELECT e.member_no, a.status, a.recorded_at, a.session_date
        FROM attendance a JOIN enrollments e ON e.id = a.enrollment_id
       WHERE e.class_id = ?1 AND a.round_no = ?2 AND a.session_date = ?3
    ", &[class_id.clone(), json!(round_no), json!(sd)]).await?;
    let mut out: Vec<(Value, Cur)> = vec![];
    for r in rows {
        let c = Cur { status: r.s("status"), recorded_at: r.s("recorded_at"), session_date: r.s("session_date") };
        if let Some(x) = out.iter_mut().find(|(k, _)| *k == r.v("member_no")) { x.1 = c; } else { out.push((r.v("member_no"), c)); }
    }
    Ok(out)
}
fn cur_of<'a>(cur: &'a [(Value, Cur)], no: &Value) -> Option<&'a Cur> { cur.iter().find(|(k, _)| k == no).map(|(_, c)| c) }

async fn put_attendance(req: &mut Request, ctx: &Ctx) -> H {
    let a = auth::require_actor(ctx, req).await?;
    let t = auth::require_inst_a(ctx, &a).map_err(|f| Fail::new(f.status, "개발자 모드는 기관 데이터를 수정할 수 없습니다."))?;
    let d = db_for(ctx, Some(t.inst_id as f64), Some(&t.slug))?;
    let db = &d.db;
    let Ok(body) = ctx.body_json(req).await else { return bad(400, "JSON 본문을 읽을 수 없습니다.") };
    for f in ["classId", "roundNo", "sessionDate", "rows"] {
        if field(&body, f).is_null() { return bad(400, format!("필수 항목 누락: {f}")); }
    }
    let sd_v = field(&body, "sessionDate");
    if !is_iso_date(&sd_v) {
        return bad(400, format!("sessionDate 는 \"YYYY-MM-DD\" 형식의 날짜 문자열 하나여야 합니다 — 받은 값: {}. 한 번의 저장은 한 회차만 다룹니다(여러 날짜를 배열로 보낼 수 없습니다).", describe(Some(&sd_v))));
    }
    let sd = sd_v.as_str().unwrap().to_string();
    let raw_round = field(&body, "roundNo");
    let mut round_no: f64 = match &raw_round { Value::Number(n) => n.as_f64().unwrap_or(f64::NAN), Value::String(s) if !s.trim().is_empty() => crate::common::js_number(Some(&raw_round)), _ => f64::NAN };
    if !crate::common::is_int(round_no) || round_no < 0.0 { return bad(400, format!("roundNo 는 0 이상의 정수여야 합니다 — 받은 값: {}", describe(Some(&raw_round)))); }
    let rows = match field(&body, "rows") { Value::Array(r) if !r.is_empty() => r, _ => return bad(400, "rows 는 비어 있지 않은 배열이어야 합니다.") };
    for row in &rows {
        if !crate::common::truthy(&field(row, "memberNo")) { return bad(400, format!("rows 항목 오류: memberNo 가 없습니다 — {}", describe(Some(row)))); }
        let mno = crate::common::js_string(&field(row, "memberNo"));
        let base = row.as_object().and_then(|m| m.get("baseRecordedAt"));
        if let Some(b) = base { if !b.is_null() && !b.is_string() { return bad(400, format!("rows 항목 오류: memberNo={mno}, baseRecordedAt 은 문자열이어야 합니다 — {}", describe(Some(b)))); } }
        let st = row.as_object().and_then(|m| m.get("status"));
        let stv = st.cloned().unwrap_or(Value::Null);
        let clear = match st { None => false, Some(v) => is_clear(v) };
        if !clear && !stv.as_str().map(|s| VALID_STATUS.contains(&s)).unwrap_or(false) {
            return bad(400, format!("rows 항목 오류: memberNo={mno}, status={} (허용값: {} · 빈 값 \"\" 은 그 회차 기록 삭제)", describe(st), VALID_STATUS.join("/")));
        }
    }
    let class_id = field(&body, "classId");
    if a.kind == "tch" && Some(crate::common::js_string(&class_id)) != a.class_id { return bad(403, "이 코드로는 다른 수업의 출석을 저장할 수 없습니다."); }
    let today = today_kst();
    if sd > today { return bad(400, format!("아직 오지 않은 날짜({sd})의 출결은 저장할 수 없습니다. 오늘은 {today} 입니다.")); }
    if a.mode == control::MODE_USER && sd != today { return bad(403, format!("당일({today}) 출석만 저장할 수 있습니다. 지난 회차 수정은 관리자에게 요청하십시오.")); }
    let ready = has_recurrence_columns(db, Some(&d.binding)).await;
    let cls = db.one(&format!("SELECT id, name, day{} FROM classes WHERE id = ?1 LIMIT 1", recurrence_select(ready)), &[class_id.clone()]).await?;
    let Some(cls) = cls.map(with_recurrence_defaults) else { return bad(404, "해당 classId 의 수업이 없습니다.") };
    let rec = cls.s("recurrence");
    if rec != "weekly" && !scheduled_on(&cls, &sd) { return bad(400, "이 수업의 예정일이 아닙니다."); }
    if rec == "daily" { round_no = sd.replace('-', "").parse::<f64>().unwrap_or(f64::NAN); }
    let round_no = round_no as i64;
    let admin = a.mode == control::MODE_ADMIN;
    if !admin && rec != "daily" {
        let expected = round_no_of_date(&sd);
        if round_no != expected {
            return w(json_resp(&json!({ "ok": false, "code": "ROUND_MISMATCH", "error": format!("회차 번호({round_no})가 날짜({sd})의 회차({expected})와 맞지 않습니다. 화면을 새로 고친 뒤 다시 저장해 주십시오.") }), 400));
        }
    }
    let enr = db.all("SELECT e.id AS enrollment_id, e.member_no FROM enrollments e WHERE e.class_id = ?1 AND e.status = 'active'", &[class_id.clone()]).await?;
    let mut by: Vec<(Value, Value)> = vec![];
    for r in &enr { if let Some(x) = by.iter_mut().find(|(k, _)| *k == r.v("member_no")) { x.1 = r.v("enrollment_id"); } else { by.push((r.v("member_no"), r.v("enrollment_id"))); } }
    let enr_of = |no: &Value| by.iter().find(|(k, _)| k == no).map(|(_, v)| v.clone());
    let past_reply = |nos: Vec<Value>| w(json_resp(&json!({ "ok": false, "code": "PAST_ROUND", "error": PAST_ROUND_MSG, "memberNos": nos }), 403));
    let past_of = |cur: &[(Value, Cur)], nos: &[Value]| -> Vec<Value> { nos.iter().filter(|no| cur_of(cur, no).map(|c| c.session_date != sd).unwrap_or(false)).cloned().collect() };
    let touched: Vec<Value> = rows.iter().map(|r| field(r, "memberNo")).filter(|no| enr_of(no).is_some()).collect();
    let guarded: Vec<&Value> = rows.iter().filter(|r| field(r, "baseRecordedAt").is_string() && enr_of(&field(r, "memberNo")).is_some()).collect();
    let conflicts_of = |cur: &[(Value, Cur)], rs: &[&Value], before: bool| -> Vec<Value> {
        rs.iter().filter(|r| {
            let now = cur_of(cur, &field(r, "memberNo")).cloned().unwrap_or(Cur { status: String::new(), recorded_at: String::new(), session_date: String::new() });
            let st = field(r, "status");
            let want = if is_clear(&st) { String::new() } else { crate::common::js_string(&st) };
            if now.status == want { return false; }
            if before { now.recorded_at != field(r, "baseRecordedAt").as_str().unwrap_or("") } else { true }
        }).map(|r| {
            let now = cur_of(cur, &field(r, "memberNo")).cloned().unwrap_or(Cur { status: String::new(), recorded_at: String::new(), session_date: String::new() });
            json!({ "memberNo": field(r, "memberNo"), "status": now.status, "recordedAt": now.recorded_at })
        }).collect()
    };
    let conflict_reply = |c: Vec<Value>| w(json_resp(&json!({ "ok": false, "conflict": true, "error": "다른 사람이 먼저 이 칸을 바꿨습니다. 지금 값으로 다시 보여 드립니다 — 확인한 뒤 다시 눌러 주십시오.", "conflicts": c }), 409));
    if !admin && !touched.is_empty() {
        let past = past_of(&read_current(db, &class_id, round_no, &sd).await?, &touched);
        if !past.is_empty() { return past_reply(past); }
    }
    if !guarded.is_empty() {
        let pre = conflicts_of(&read_current(db, &class_id, round_no, &sd).await?, &guarded, true);
        if !pre.is_empty() { return conflict_reply(pre); }
    }
    let guard_of = |no: &Value| guarded.iter().rev().find(|r| field(r, "memberNo") == *no).map(|r| field(r, "baseRecordedAt"));
    let mut stmts = vec![];
    let (mut saved, mut deleted, mut skipped): (Vec<Value>, Vec<Value>, Vec<Value>) = (vec![], vec![], vec![]);
    for row in &rows {
        let mno = field(row, "memberNo");
        let Some(eid) = enr_of(&mno) else { skipped.push(json!({ "memberNo": mno, "reason": "이 반의 활성 등록이 아님" })); continue };
        let base = guard_of(&mno);
        let st = field(row, "status");
        if row.as_object().map(|m| m.contains_key("status")).unwrap_or(false) && is_clear(&st) {
            let mut conds = vec!["enrollment_id = ?1".to_string(), "round_no = ?2".to_string()];
            let mut binds = vec![eid.clone(), json!(round_no), json!(sd)];
            conds.push(if admin { "(session_date = ?3 OR session_date IS NULL)".to_string() } else { "session_date = ?3".to_string() });
            if let Some(b) = &base { binds.push(b.clone()); conds.push(format!("COALESCE(recorded_at, '') = ?{}", binds.len())); }
            stmts.push(db.stmt(&format!("DELETE FROM attendance WHERE {}", conds.join(" AND ")), &binds)?);
            deleted.push(mno);
            continue;
        }
        let mut up = vec![];
        if base.is_some() { up.push("COALESCE(attendance.recorded_at, '') = ?6"); }
        if !admin { up.push("COALESCE(attendance.session_date, '') = excluded.session_date"); }
        let mut binds = vec![eid.clone(), json!(round_no), json!(sd), st.clone(), json!(a.email)];
        if let Some(b) = &base { binds.push(b.clone()); }
        stmts.push(db.stmt(&format!("
          INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at, recorded_by)
          VALUES (?1, ?2, ?3, ?4, {}, ?5)
          ON CONFLICT(enrollment_id, round_no, session_date) DO UPDATE SET
            status = excluded.status,
            session_date = excluded.session_date,
            recorded_at = excluded.recorded_at,
            recorded_by = excluded.recorded_by,
            row_version = row_version + 1
          {}
        ", pc_outbox::NOW, if up.is_empty() { String::new() } else { format!("WHERE {}", up.join(" AND ")) }), &binds)?);
        saved.push(mno);
    }
    // byMemberNo(Map) — DB 의 member_no 는 TEXT 라 문자열 키. 본문의 memberNo 가 문자열이 아니면 JS Map 에서도 안 맞는다.
    let by_map: std::collections::HashMap<String, Value> = by.iter().filter_map(|(k, v)| k.as_str().map(|s| (s.to_string(), v.clone()))).collect();
    let att_rows: Vec<pc_outbox::AttRow> = rows.iter().filter_map(|r| field(r, "memberNo").as_str().map(|m| pc_outbox::AttRow { member_no: m.to_string(), status: field(r, "status") })).collect();
    let events = pc_outbox::attendance_events(&crate::common::js_string(&class_id), &sd, &json!(round_no), &a.email, &by_map, &att_rows, &|v: &Value| is_clear(v));
    if let Err(f) = pc_outbox::pc_emit(ctx, d.inst_id, db, &mut stmts, &events, None, &[crate::common::js_string(&class_id)], false).await {
        if f.is_throw() { return Err(f); }
        return w(f.resp_ec());
    }
    if !stmts.is_empty() { db.batch(stmts).await?; }
    let after = read_current(db, &class_id, round_no, &sd).await?;
    let mut versions = Map::new();
    for no in saved.iter().chain(deleted.iter()) {
        versions.insert(crate::common::js_string(no), json!(cur_of(&after, no).map(|c| c.recorded_at.clone()).unwrap_or_default()));
    }
    if !admin {
        let all: Vec<Value> = saved.iter().chain(deleted.iter()).cloned().collect();
        let past = past_of(&after, &all);
        if !past.is_empty() { return past_reply(past); }
    }
    if !guarded.is_empty() {
        let lost = conflicts_of(&after, &guarded, false);
        if !lost.is_empty() { return conflict_reply(lost); }
    }
    let _ = crate::domain::push::notify_staff_absence(ctx, db, &class_id, &sd).await;
    let skipped_nos: Vec<Value> = skipped.iter().map(|x| x.v("memberNo")).collect();
    w(no_store(json_resp(&json!({ "ok": true, "saved": saved, "deleted": deleted, "skipped": skipped, "versions": Value::Object(js_key_order(versions)),
        "skippedMemberNos": skipped_nos, "smsQueued": false }), 200)))
}
