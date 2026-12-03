//! catalog.js — 수업·명단 저장(upsertClasses · upsertRoster) + 이름 봉투 이관 라우트.
//! W2(pcsync)도 upsert_classes·upsert_roster 를 부른다(origin "pc" · extra_stmts).
use crate::args;
use crate::common::{field, js_key_order, js_len, json_resp, match_path, no_store, num_to_string, param, time, Ctx, Fail, Row, Stmt, D1, R};
use crate::core::attendance::DAY_CHARS;
use crate::core::class_schema::{has_recurrence_columns, with_recurrence_defaults};
use crate::core::router::finish;
use crate::core::schedule::valid_schedule_date;
use crate::core::{auth, control, db::db_for, tenant::is_pc_mode};
use crate::domain::pc_outbox as xdeps;
use serde_json::{json, Map, Value};
use worker::{Method, Request, Response, Result};

type H = std::result::Result<Response, Fail>;
fn w(r: Result<Response>) -> H { r.map_err(|e| Fail::internal(e.to_string())) }
fn bad(st: u16, msg: impl Into<String>) -> H { w(json_resp(&json!({ "ok": false, "error": msg.into() }), st)) }

const CLASS_EVENT_SQL: &str = "SELECT json_object('name', name, 'day', day, 'recurrence', recurrence, 'anchorDate', anchor_date, 'time', time,
  'startTime', start_time, 'endTime', end_time, 'place', place, 'tch', tch, 'mgr', mgr, 'cap', cap, 'rowVersion', updated_at) AS payload
  FROM classes WHERE id = ?1";
fn class_event_sql(ready: bool) -> String { if ready { CLASS_EVENT_SQL.into() } else { CLASS_EVENT_SQL.replace("'recurrence', recurrence, 'anchorDate', anchor_date, ", "") } }

/// JS `s(v)` — null/undefined → "", 그 밖은 String(v).trim()
fn s(v: Option<&Value>) -> String { match v { None | Some(Value::Null) => String::new(), Some(x) => crate::common::js_string(x).trim().to_string() } }
fn sv(v: &Value) -> String { s(Some(v)) }
fn get<'a>(raw: &'a Value, k: &str) -> Option<&'a Value> { raw.as_object().and_then(|m| m.get(k)) }

/// JS parseInt(t, 10) (앞쪽 숫자만)
fn parse_int(t: &str) -> f64 {
    let t = t.trim_start();
    let (neg, rest) = if let Some(r) = t.strip_prefix('-') { (true, r) } else if let Some(r) = t.strip_prefix('+') { (false, r) } else { (false, t) };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() { return f64::NAN; }
    let v: f64 = digits.parse().unwrap_or(f64::NAN);
    if neg { -v } else { v }
}
fn n_or_null(v: Option<&Value>) -> Option<i64> {
    let t: String = s(v).chars().filter(|c| c.is_ascii_digit() || *c == '-').collect();
    if t.is_empty() { return None; }
    let x = parse_int(&t);
    if x.is_finite() && x >= 0.0 { Some(x as i64) } else { None }
}
fn opt_text(v: Option<&Value>) -> Option<String> { match v { None | Some(Value::Null) => None, x => Some(s(x)) } }
fn is_excel_serial_time(v: Option<&Value>) -> bool {
    if let Some(Value::Number(_)) = v { return true; }
    let t = s(v);
    let body = t.strip_prefix('-').unwrap_or(&t);
    let Some(dot) = body.find('.') else { return false };
    let (a, b) = (&body[..dot], &body[dot + 1..]);
    if !a.bytes().all(|c| c.is_ascii_digit()) || b.is_empty() || !b.bytes().all(|c| c.is_ascii_digit()) { return false; }
    let n: f64 = t.parse().unwrap_or(f64::NAN);
    n.is_finite() && n >= 0.0 && n < 1.0
}
fn new_class_id() -> String {
    let b: [u8; 6] = crate::domain::util::random_bytes::<6>();
    let mut out = String::new();
    for x in b { let mut v = x as u32; let mut d = String::new(); if v == 0 { d.push('0'); } while v > 0 { d.insert(0, std::char::from_digit(v % 36, 36).unwrap()); v /= 36; } if d.len() < 2 { d.insert(0, '0'); } out.push_str(&d); }
    format!("s{}", &out[..10])
}

/// normalizeClass 결과
#[derive(Clone, Debug)]
pub struct Cls {
    pub id: Option<String>, pub name: String, pub day: String, pub recurrence: Option<String>, pub anchor_date: Option<String>,
    pub time: String, pub start_time: Option<String>, pub end_time: Option<String>,
    pub term: Option<String>, pub place: Option<String>, pub tch: Option<String>, pub mgr: Option<String>,
    pub cap: i64, pub enr: Option<i64>, pub wait: Option<i64>,
}
impl Cls {
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("id".into(), json!(self.id)); m.insert("name".into(), json!(self.name)); m.insert("day".into(), json!(self.day));
        if let Some(r) = &self.recurrence { m.insert("recurrence".into(), json!(r)); }
        m.insert("anchorDate".into(), json!(self.anchor_date)); m.insert("time".into(), json!(self.time));
        m.insert("startTime".into(), json!(self.start_time)); m.insert("endTime".into(), json!(self.end_time));
        for (k, v) in [("term", &self.term), ("place", &self.place), ("tch", &self.tch), ("mgr", &self.mgr)] { if let Some(x) = v { m.insert(k.into(), json!(x)); } }
        m.insert("cap".into(), json!(self.cap)); m.insert("enr".into(), json!(self.enr)); m.insert("wait".into(), json!(self.wait));
        Value::Object(m)
    }
}

/// normalizeClass(raw)
pub fn normalize_class(raw: &Value) -> std::result::Result<Cls, String> {
    let name = s(get(raw, "name"));
    if name.is_empty() { return Err("수업명이 비어 있습니다".into()); }
    if js_len(&name) > 100 { return Err("수업명이 100자를 넘습니다".into()); }
    let recurrence = get(raw, "recurrence").map(|v| sv(v));
    if let Some(r) = &recurrence { if !["weekly", "daily", "biweekly"].contains(&r.as_str()) { return Err("반복 주기는 매주·매일·격주 중에서 선택해 주세요".into()); } }
    let bi = recurrence.as_deref() == Some("biweekly");
    let anchor = if bi { Some(s(get(raw, "anchorDate"))) } else { None };
    if bi && !valid_schedule_date(anchor.as_deref().unwrap_or("")) { return Err("격주 첫 수업 날짜를 입력해 주세요".into()); }
    let src = if bi { let wd = time::weekday(anchor.as_deref().unwrap()).unwrap_or(0); json!(["일", "월", "화", "수", "목", "금", "토"][wd as usize]) }
        else if recurrence.as_deref() == Some("daily") { json!("월") } else { get(raw, "day").cloned().unwrap_or(Value::Null) };
    let mut d = sv(&src).trim().to_string();
    if let Some(r) = d.strip_prefix("매주") { d = r.trim_start().to_string(); }
    d = d.trim().to_string();
    if let Some(r) = d.strip_suffix("요일") { d = r.to_string(); }
    let day: String = d.chars().take(1).collect();
    if !DAY_CHARS.contains(&day.as_str()) { return Err(format!("요일을 알 수 없습니다(\"{}\")", s(get(raw, "day")))); }
    let Some(cap) = n_or_null(get(raw, "cap")) else { return Err("정원이 비어 있거나 숫자가 아닙니다".into()) };
    let time_s = s(get(raw, "time")).replace(['~', '〜'], "-");
    let parts: Vec<String> = time_s.split('-').map(|x| x.trim().to_string()).collect();
    let start = parts.first().cloned().unwrap_or_default();
    let end = parts.get(1).cloned().unwrap_or_default();
    if is_excel_serial_time(get(raw, "time")) || [&start, &end].iter().any(|x| !x.is_empty() && is_excel_serial_time(Some(&json!(x)))) {
        return Err("시간이 엑셀 시간값으로 들어왔습니다 — 10:00-11:00 형태로 적어 주십시오".into());
    }
    let id = s(get(raw, "id"));
    Ok(Cls {
        id: if id.is_empty() { None } else { Some(id) }, name, day, recurrence, anchor_date: anchor, time: time_s,
        start_time: if start.is_empty() { None } else { Some(start) }, end_time: if end.is_empty() { None } else { Some(end) },
        term: opt_text(get(raw, "term")), place: opt_text(get(raw, "place")), tch: opt_text(get(raw, "tch")), mgr: opt_text(get(raw, "mgr")),
        cap, enr: n_or_null(get(raw, "enr")), wait: n_or_null(get(raw, "wait")),
    })
}

const CHANGED_COLS: &str = "(classes.name, classes.day, classes.time, classes.start_time, classes.end_time, classes.cap,
          classes.term, classes.place, classes.tch, classes.mgr, classes.enr, classes.wait)
   IS NOT (excluded.name, excluded.day, excluded.time, excluded.start_time, excluded.end_time, excluded.cap,
          NULLIF(COALESCE(?3, classes.term), ''), NULLIF(COALESCE(?8, classes.place), ''),
          NULLIF(COALESCE(?9, classes.tch), ''), NULLIF(COALESCE(?10, classes.mgr), ''),
          COALESCE(?12, classes.enr), COALESCE(?13, classes.wait))";

fn n_js(v: &Value) -> Value { match v { Value::String(x) if x.is_empty() => Value::Null, x => x.clone() } }
fn class_differs(c: &Cls, old: &Value) -> bool {
    let mut pairs: Vec<(Value, Value)> = vec![(json!(c.name), old.v("name")), (json!(c.day), old.v("day")), (json!(c.time), old.v("time")),
        (json!(c.start_time), old.v("start_time")), (json!(c.end_time), old.v("end_time")), (json!(c.cap), old.v("cap"))];
    for (k, col) in [(&c.term, "term"), (&c.place, "place"), (&c.tch, "tch"), (&c.mgr, "mgr")] { if let Some(x) = k { pairs.push((json!(x), old.v(col))); } }
    if let Some(e) = c.enr { pairs.push((json!(e), old.v("enr"))); }
    if let Some(wt) = c.wait { pairs.push((json!(wt), old.v("wait"))); }
    if let Some(r) = &c.recurrence { pairs.push((json!(r), old.v("recurrence"))); pairs.push((json!(c.anchor_date), old.v("anchor_date"))); }
    pairs.iter().any(|(a, b)| { let (na, nb) = (n_js(a), n_js(b)); na != nb && crate::common::js_string(&na) != crate::common::js_string(&nb) })
}
fn server_altered(raw: &Value, c: &Cls, id: &str) -> bool {
    if s(get(raw, "id")) != id { return true; }
    let same = |a: Option<&Value>, b: &Option<String>| s(a) == b.clone().unwrap_or_default().trim();
    let same_s = |a: Option<&Value>, b: &str| s(a) == b.trim();
    if !same_s(get(raw, "name"), &c.name) || !same_s(get(raw, "day"), &c.day) || !same_s(get(raw, "time"), &c.time)
        || n_or_null(get(raw, "cap")).map(|x| x.to_string()).unwrap_or("null".into()) != c.cap.to_string() { return true; }
    if let Some(v) = get(raw, "startTime") { if !same(Some(v), &c.start_time) { return true; } }
    if let Some(v) = get(raw, "endTime") { if !same(Some(v), &c.end_time) { return true; } }
    if get(raw, "recurrence").is_some() && (!same(get(raw, "recurrence"), &c.recurrence) || !same(get(raw, "anchorDate"), &c.anchor_date)) { return true; }
    false
}

/// upsertClasses/upsertRoster 의 ctx 인자({env, instId, email, origin, extraStmts}).
pub struct SaveCtx<'a> { pub ctx: &'a Ctx, pub inst_id: i64, pub email: Option<String>, pub origin: Option<String>, pub extra_stmts: Vec<Stmt> }

/// upsertClasses(db, payload, ctx) — JS 와 같은 모양의 결과 객체(ok 칸 없음 · 실패면 ok:false·status·code 포함).
pub async fn upsert_classes(db: &D1, payload: &Value, sc: Option<SaveCtx<'_>>) -> R<Map<String, Value>> {
    let incoming: Vec<Value> = field(payload, "classes").as_array().cloned().unwrap_or_default();
    let deletes: Vec<String> = field(payload, "deletes").as_array().cloned().unwrap_or_default().iter().map(sv).filter(|x| !x.is_empty()).collect();
    let mut pc_mode = false;
    if let Some(c) = &sc { if c.inst_id > 0 {
        match xdeps::read_mode_or_503(c.ctx, c.inst_id).await {
            Ok(m) => pc_mode = is_pc_mode(&m.mode),
            Err(f) => { let mut o = f.object().as_object().cloned().unwrap(); o.insert("upserted".into(), json!(0)); for k in ["created", "updated", "deleted", "skipped"] { o.insert(k.into(), json!([])); } return Ok(o); }
        }
    } }
    let origin = sc.as_ref().and_then(|c| c.origin.clone());
    let ending: Vec<Value> = if pc_mode {
        let mut ids: Vec<String> = incoming.iter().map(|r| s(get(r, "id"))).filter(|x| !x.is_empty()).collect();
        ids.extend(deletes.iter().cloned());
        xdeps::ending_classes(db, &ids).await?
    } else { vec![] };
    let is_ending = |id: &str| ending.iter().any(|x| crate::common::js_string(x) == id);
    let ready = has_recurrence_columns(db, None).await;
    let prev_rows = db.all(&format!("SELECT c.id{},c.name,c.term,c.day,c.time,c.start_time,c.end_time,c.place,c.tch,c.mgr,c.cap,c.enr,c.wait,c.updated_at,EXISTS(SELECT 1 FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id WHERE e.class_id=c.id) AS has_attendance FROM classes c",
        if ready { ",c.recurrence,c.anchor_date" } else { "" }), &[]).await?;
    let previous: Vec<(String, Value)> = prev_rows.into_iter().map(|r| (crate::common::js_string(&r.v("id")), with_recurrence_defaults(r))).collect();
    let old_of = |id: &Option<String>| id.as_ref().and_then(|i| previous.iter().find(|(k, _)| k == i).map(|(_, v)| v.clone()));
    let exists = |id: &str| previous.iter().any(|(k, _)| k == id);
    let mut stmts: Vec<Stmt> = vec![];
    let (mut created, mut updated, mut skipped, mut conflicts): (Vec<Value>, Vec<Value>, Vec<Value>, Vec<Value>) = (vec![], vec![], vec![], vec![]);
    let mut seen: Vec<String> = vec![];
    let mut ending_hit: Vec<Value> = vec![];
    let mut events: Vec<xdeps::Event> = vec![];
    for (i, raw) in incoming.iter().enumerate() {
        let c = match normalize_class(raw) { Ok(c) => c, Err(e) => { skipped.push(json!({ "row": i + 1, "name": s(get(raw, "name")), "reason": e })); continue } };
        let old = old_of(&c.id);
        if old.is_some() && is_ending(c.id.as_deref().unwrap()) { if class_differs(&c, old.as_ref().unwrap()) { ending_hit.push(json!(c.id)); } continue; }
        if let (Some(o), Some(Value::String(base))) = (&old, get(raw, "baseUpdatedAt")) {
            if *base != o.s("updated_at") && class_differs(&c, o) {
                conflicts.push(json!({ "id": c.id, "name": o.v("name"), "updatedAt": if o.t("updated_at") { o.v("updated_at") } else { json!("") } }));
                continue;
            }
        }
        if let Some(o) = &old { if o.t("has_attendance") { if let Some(r) = &c.recurrence {
            if *r != o.s("recurrence") || c.anchor_date.clone().unwrap_or_default() != o.s("anchor_date") {
                skipped.push(json!({ "row": i + 1, "name": c.name, "reason": "출석 기록이 있는 수업의 반복 주기는 바꿀 수 없습니다. 새 수업으로 등록해 주세요." }));
                continue;
            }
        } } }
        let id: String;
        let cid = c.id.clone().unwrap_or_default();
        if cid.is_empty() || !exists(&cid) {
            if !cid.is_empty() && seen.contains(&cid) { skipped.push(json!({ "row": i + 1, "name": c.name, "reason": "같은 수업ID 가 두 번 나옵니다" })); continue; }
            let pc_ok = origin.as_deref() == Some("pc") && !cid.is_empty() && cid.len() <= 32 && cid.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
            id = if pc_ok { cid.clone() } else { new_class_id() };
            created.push(json!({ "id": id, "name": c.name, "row": i, "sourceId": c.id }));
        } else {
            if seen.contains(&cid) { skipped.push(json!({ "row": i + 1, "name": c.name, "reason": "같은 수업ID 가 두 번 나옵니다" })); continue; }
            id = cid.clone();
            updated.push(json!({ "id": id, "name": c.name, "row": i }));
        }
        seen.push(id.clone());
        let mut binds = vec![json!(id), json!(c.name), json!(c.term), json!(c.day), json!(c.time), json!(c.start_time), json!(c.end_time),
            json!(c.place), json!(c.tch), json!(c.mgr), json!(c.cap), json!(c.enr), json!(c.wait)];
        let now = xdeps::NOW;
        if ready {
            binds.push(json!(c.recurrence)); binds.push(json!(c.anchor_date));
            stmts.push(db.stmt(&format!("
      INSERT INTO classes (id, name, term, day, time, start_time, end_time, place, tch, mgr, cap, enr, wait, recurrence, anchor_date, created_at, updated_at)
      VALUES (?1, ?2, NULLIF(?3, ''), ?4, ?5, ?6, ?7, NULLIF(?8, ''), NULLIF(?9, ''), NULLIF(?10, ''), ?11,
              COALESCE(?12, 0), COALESCE(?13, 0), COALESCE(?14,'weekly'), ?15, {now}, {now})
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, day = excluded.day, time = excluded.time,
        start_time = excluded.start_time, end_time = excluded.end_time, cap = excluded.cap,
        term  = NULLIF(COALESCE(?3,  classes.term),  ''),
        place = NULLIF(COALESCE(?8,  classes.place), ''),
        tch   = NULLIF(COALESCE(?9,  classes.tch),   ''),
        mgr   = NULLIF(COALESCE(?10, classes.mgr),   ''),
        enr = COALESCE(?12, classes.enr), wait = COALESCE(?13, classes.wait),
        recurrence=COALESCE(?14,classes.recurrence), anchor_date=CASE WHEN ?14 IS NULL THEN classes.anchor_date ELSE ?15 END,
        updated_at = CASE WHEN {CHANGED_COLS}
                          OR classes.recurrence IS NOT COALESCE(?14,classes.recurrence)
                          OR classes.anchor_date IS NOT (CASE WHEN ?14 IS NULL THEN classes.anchor_date ELSE ?15 END)
                     THEN {now} ELSE classes.updated_at END
    "), &binds)?);
        } else {
            stmts.push(db.stmt(&format!("
      INSERT INTO classes (id, name, term, day, time, start_time, end_time, place, tch, mgr, cap, enr, wait, created_at, updated_at)
      VALUES (?1, ?2, NULLIF(?3, ''), ?4, ?5, ?6, ?7, NULLIF(?8, ''), NULLIF(?9, ''), NULLIF(?10, ''), ?11,
              COALESCE(?12, 0), COALESCE(?13, 0), {now}, {now})
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, day = excluded.day, time = excluded.time,
        start_time = excluded.start_time, end_time = excluded.end_time, cap = excluded.cap,
        term  = NULLIF(COALESCE(?3,  classes.term),  ''),
        place = NULLIF(COALESCE(?8,  classes.place), ''),
        tch   = NULLIF(COALESCE(?9,  classes.tch),   ''),
        mgr   = NULLIF(COALESCE(?10, classes.mgr),   ''),
        enr = COALESCE(?12, classes.enr), wait = COALESCE(?13, classes.wait),
        updated_at = CASE WHEN {CHANGED_COLS} THEN {now} ELSE classes.updated_at END
    "), &binds)?);
        }
        if pc_mode && (origin.as_deref() != Some("pc") || server_altered(raw, &c, &id)) {
            events.push(xdeps::Event { kind: "class.upsert".into(), key: id.clone(), op_id: None, payload: xdeps::Payload::FromSql { sql: class_event_sql(ready), binds: vec![json!(id)] } });
        }
    }
    let mut deleted: Vec<Value> = vec![];
    let mut pending: Vec<Value> = vec![];
    for id in &deletes {
        if !exists(id) { skipped.push(json!({ "row": 0, "name": id, "reason": "삭제 대상 수업이 이 기관에 없습니다" })); continue; }
        if seen.contains(id) { skipped.push(json!({ "row": 0, "name": id, "reason": "같은 요청에서 저장과 삭제를 함께 지시했습니다" })); continue; }
        if pc_mode {
            if is_ending(id) { ending_hit.push(json!(id)); continue; }
            // 하드 DELETE 대신 종료 요청(class_handover 한 행 + class.end 사건) — 실제 삭제는 PC 가 handover ack 한 뒤 pcsync 가 한다.
            let c = sc.as_ref().unwrap();
            let snap = crate::domain::pc_queries::class_snapshot(c.ctx, db, c.inst_id, id).await?;
            let requested_at = time::now_iso();
            let requested_by = c.email.clone().filter(|e| !e.is_empty()).or_else(|| origin.clone().filter(|o| !o.is_empty())).unwrap_or_else(|| "web".into());
            stmts.push(db.stmt("INSERT INTO class_handover (class_id, requested_at, requested_by, counts, hash) VALUES (?1, ?2, ?3, ?4, ?5)",
                args![id, requested_at, requested_by, crate::domain::pure::js::stringify(&snap.counts), snap.hash])?);
            events.push(xdeps::Event::json("class.end", id, json!({ "requestedAt": requested_at, "requestedBy": requested_by, "counts": snap.counts, "hash": snap.hash })));
            pending.push(json!(id));
            continue;
        }
        for sql in ["DELETE FROM attendance WHERE enrollment_id IN (SELECT id FROM enrollments WHERE class_id = ?1)", "DELETE FROM absence_interventions WHERE class_id = ?1",
            "DELETE FROM absence_notices WHERE class_id = ?1", "DELETE FROM enrollments WHERE class_id = ?1", "DELETE FROM instructor_codes WHERE class_id = ?1", "DELETE FROM classes WHERE id = ?1"] {
            stmts.push(db.stmt(sql, args![id])?);
        }
        deleted.push(json!(id));
    }
    let base_fail = |mut o: Map<String, Value>, skipped: &Vec<Value>| { o.insert("upserted".into(), json!(0)); for k in ["created", "updated", "deleted"] { o.insert(k.into(), json!([])); } o.insert("skipped".into(), json!(skipped)); o };
    if !conflicts.is_empty() { let mut o = Map::new(); o.insert("conflicts".into(), json!(conflicts)); return Ok(base_fail(o, &skipped)); }
    if !ending_hit.is_empty() {
        let f = xdeps::class_ending(&ending_hit, None);
        let mut o = f.object().as_object().cloned().unwrap();
        o.remove("mode");
        return Ok(base_fail(o, &skipped));
    }
    let extra = sc.map(|c| c.extra_stmts).unwrap_or_default();
    if pc_mode && !events.is_empty() { stmts.extend(xdeps::outbox_stmts(db, &events, origin.as_deref().unwrap_or("web"))?); }
    stmts.extend(extra);
    if !stmts.is_empty() { db.batch(stmts).await?; }
    let mut versions = Map::new();
    let touched: Vec<String> = created.iter().chain(updated.iter()).map(|x| x.s("id")).collect();
    if !touched.is_empty() {
        for r in db.all("SELECT id, updated_at FROM classes", &[]).await? {
            let id = crate::common::js_string(&r.v("id"));
            if touched.contains(&id) { versions.insert(id, r.v("updated_at")); }
        }
    }
    let mut out = Map::new();
    out.insert("upserted".into(), json!(created.len() + updated.len()));
    out.insert("created".into(), json!(created)); out.insert("updated".into(), json!(updated));
    out.insert("deleted".into(), json!(deleted)); out.insert("skipped".into(), json!(skipped));
    out.insert("versions".into(), Value::Object(js_key_order(versions)));
    if pc_mode { out.insert("pendingHandover".into(), json!(pending)); }
    Ok(out)
}

fn next_member_no_factory(nos: &[String]) -> impl FnMut() -> String + use<> {
    let mut max = 0f64;
    for no in nos {
        // /^\D*(\d+)\D*$/
        let t: Vec<char> = no.chars().collect();
        let a = t.iter().take_while(|c| !c.is_ascii_digit()).count();
        let b = t[a..].iter().take_while(|c| c.is_ascii_digit()).count();
        if b > 0 && t[a + b..].iter().all(|c| !c.is_ascii_digit()) {
            let d: String = t[a..a + b].iter().collect();
            let v = parse_int(&d); max = max.max(if v.is_nan() { 0.0 } else { v });
        }
    }
    let (mut prefix, mut ok, mut pw): (Option<String>, bool, usize) = (None, true, 0);
    for no in nos {
        let t: Vec<char> = no.chars().collect();
        let a = t.iter().take_while(|c| !c.is_ascii_digit()).count();
        let all_digits_tail = a < t.len() && t[a..].iter().all(|c| c.is_ascii_digit());
        if !all_digits_tail { if no.chars().any(|c| c.is_ascii_digit()) { ok = false; } continue; }
        let p: String = t[..a].iter().collect();
        match &prefix { None => prefix = Some(p), Some(x) if *x != p => ok = false, _ => {} }
        pw = pw.max(t.len() - a);
    }
    let use_prefix = ok && prefix.as_deref().map(|p| !p.is_empty()).unwrap_or(false);
    let mut width = 0;
    for no in nos { if !no.is_empty() && no.chars().all(|c| c.is_ascii_digit()) { width = width.max(no.len()); } }
    let prefix = prefix.unwrap_or_default();
    move || {
        max += 1.0;
        let n = num_to_string(max);
        let pad = |s: String, w: usize| if s.len() < w { "0".repeat(w - s.len()) + &s } else { s };
        if use_prefix { format!("{prefix}{}", pad(n, pw)) } else { pad(n, width.max(6)) }
    }
}

/// upsertRoster(db, classId, payload, ctx) — Ok(본문{ok:true,…}) | Err(Fail{status, code?})
pub async fn upsert_roster(db: &D1, class_id: &str, payload: &Value, sc: Option<SaveCtx<'_>>) -> R<Value> {
    let Some(sc) = sc.filter(|c| c.inst_id > 0) else { return Err(Fail::new(500, "명단을 저장할 수 없습니다(기관 정보 없음). 담당자에게 알려 주십시오.")) };
    let ctx = sc.ctx; let inst_id = sc.inst_id;
    if let Err(e) = crate::domain::namebox::name_kek_ready(ctx) { return Err(Fail::new(503, e)); }
    let cid = class_id.trim().to_string();
    if db.one("SELECT id FROM classes WHERE id = ?1 LIMIT 1", args![cid]).await?.is_none() { return Err(Fail::new(404, "해당 id 의 수업이 없습니다.")); }
    let incoming: Vec<Value> = field(payload, "members").as_array().cloned().unwrap_or_default();
    let removes: Vec<String> = field(payload, "removes").as_array().cloned().unwrap_or_default().iter().map(sv).filter(|x| !x.is_empty()).collect();
    let mut events: Vec<xdeps::Event> = vec![];
    let mut known: Vec<String> = db.all("SELECT member_no FROM members", &[]).await?.iter().map(|r| crate::common::js_string(&r.v("member_no"))).collect();
    for raw in &incoming { let no = s(get(raw, "memberNo")); if !no.is_empty() && !known.contains(&no) { known.push(no); } }
    let mut next_no = next_member_no_factory(&known);
    let mut stmts = vec![];
    let (mut assigned, mut linked, mut skipped): (Vec<Value>, Vec<Value>, Vec<Value>) = (vec![], vec![], vec![]);
    let mut seen: Vec<String> = vec![];
    let origin = sc.origin.clone();
    for (i, raw) in incoming.iter().enumerate() {
        let name = s(get(raw, "name"));
        if name.is_empty() { skipped.push(json!({ "row": i + 1, "reason": "이름이 비어 있습니다" })); continue; }
        let mut no = s(get(raw, "memberNo"));
        if no.is_empty() {
            no = next_no();
            while known.contains(&no) || seen.contains(&no) { no = next_no(); }
            assigned.push(json!({ "name": name, "memberNo": no }));
        }
        if seen.contains(&no) { skipped.push(json!({ "row": i + 1, "reason": format!("회원번호 {no} 가 이 수업에 두 번 나옵니다") })); continue; }
        seen.push(no.clone());
        if !known.contains(&no) { known.push(no.clone()); }
        linked.push(json!({ "memberNo": no, "name": name }));
        let sealed = match crate::domain::namebox::seal_name(ctx, &name, inst_id, &no).await { Ok(x) => x, Err(_) => return Err(Fail::new(503, "이름을 암호화하지 못해 명단을 저장하지 않았습니다.")) };
        stmts.push(db.stmt("
      INSERT INTO members (member_no, name) VALUES (?1, ?2)
      ON CONFLICT(member_no) DO UPDATE SET name = excluded.name
    ", args![no, sealed])?);
        stmts.push(db.stmt("
      INSERT INTO enrollments (class_id, member_no, status) VALUES (?1, ?2, 'active')
      ON CONFLICT(class_id, member_no) DO UPDATE SET status = 'active'
    ", args![cid, no])?);
        if origin.as_deref() != Some("pc") || s(get(raw, "memberNo")).is_empty() {
            events.push(xdeps::Event { kind: "roster.upsert".into(), key: format!("{cid}|{no}"), op_id: None, payload: xdeps::Payload::FromSql {
                sql: "SELECT json_object('name', ?3, 'status', status, 'createdAt', created_at) AS payload FROM enrollments WHERE class_id = ?1 AND member_no = ?2".into(),
                binds: vec![json!(cid), json!(no), json!(sealed)] } });
        }
    }
    for no in &removes {
        if seen.contains(no) { skipped.push(json!({ "row": 0, "reason": format!("회원번호 {no} 를 같은 요청에서 넣고 빼라고 했습니다") })); continue; }
        stmts.push(db.stmt("UPDATE enrollments SET status = 'inactive' WHERE class_id = ?1 AND member_no = ?2", args![cid, no])?);
        if origin.as_deref() != Some("pc") { events.push(xdeps::Event { kind: "roster.remove".into(), key: format!("{cid}|{no}"), op_id: None, payload: xdeps::Payload::Json(json!({ "removedAt": time::now_iso() })) }); }
    }
    stmts.push(db.stmt(&format!("
    UPDATE classes SET enr = (SELECT COUNT(*) FROM enrollments WHERE class_id = ?1 AND status = 'active'),
                       updated_at = {}
     WHERE id = ?1
  ", xdeps::NOW), args![cid])?);
    xdeps::pc_emit(ctx, inst_id, db, &mut stmts, &events, Some(origin.as_deref().unwrap_or("web")), &[cid.clone()], false).await?;
    stmts.extend(sc.extra_stmts);
    if !stmts.is_empty() { db.batch(stmts).await?; }
    let removed: Vec<&String> = removes.iter().filter(|n| !seen.contains(n)).collect();
    Ok(json!({ "ok": true, "linked": linked, "assigned": assigned, "removed": removed, "skipped": skipped }))
}

async fn admin_db(req: &mut Request, ctx: &Ctx) -> R<(D1, String, i64)> {
    let u = auth::require_user(ctx, req).await?;
    if u.mode != control::MODE_ADMIN { return Err(Fail::new(403, "수업·명단을 바꾸려면 관리자 권한이 필요합니다.")); }
    let t = auth::require_inst_u(ctx, &u).map_err(|f| Fail::new(f.status, "개발자 모드는 기관 데이터를 수정할 수 없습니다."))?;
    let d = db_for(ctx, Some(t.inst_id as f64), Some(&t.slug))?;
    Ok((d.db, u.email, d.inst_id))
}

pub async fn route(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Option<Result<Response>> {
    let r: H = if *method == Method::Put && path == "/api/classes" {
        put_classes(req, ctx).await
    } else if *method == Method::Put && let Some(ps) = match_path("/api/classes/:id/roster", path) {
        put_roster(req, ctx, param(&ps, "id")).await
    } else if (*method == Method::Get || *method == Method::Head) && path == "/api/admin/member-names/status" {
        status(req, ctx).await
    } else if *method == Method::Post && path == "/api/admin/member-names/seal" {
        seal(req, ctx).await
    } else {
        return None;
    };
    Some(finish(r))
}

async fn status(req: &mut Request, ctx: &Ctx) -> H {
    let (db, _, _) = admin_db(req, ctx).await?;
    w(no_store(json_resp(&crate::domain::namebox::name_seal_status(ctx, &db).await?, 200)))
}

async fn seal(req: &mut Request, ctx: &Ctx) -> H {
    let (db, _, inst_id) = admin_db(req, ctx).await?;
    match crate::domain::namebox::seal_all_names(ctx, &db, inst_id, 500).await? {
        Err((st, e)) => bad(if st == 0 { 500 } else { st }, e),
        Ok(r) => {
            worker::console_log!("이름 봉투 이관(inst {}): {}건 · 남은평문 {}", inst_id, crate::common::js_string(&r.v("이번에봉투씌움")), crate::common::js_string(&r.v("남은평문")));
            w(no_store(json_resp(&r, 200)))
        }
    }
}

async fn put_classes(req: &mut Request, ctx: &Ctx) -> H {
    let (db, email, inst_id) = admin_db(req, ctx).await?;
    let Ok(body) = ctx.body_json(req).await else { return bad(400, "JSON 본문을 읽을 수 없습니다.") };
    if !field(&body, "classes").is_array() && !field(&body, "deletes").is_array() { return bad(400, "classes 또는 deletes 배열이 필요합니다."); }
    let r = upsert_classes(&db, &body, Some(SaveCtx { ctx, inst_id, email: Some(email), origin: None, extra_stmts: vec![] })).await?;
    let rv = Value::Object(r.clone());
    if let Some(c) = r.get("conflicts").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
        let names: Vec<String> = c.iter().map(|x| crate::common::js_string(&x.v("name"))).collect();
        return w(no_store(json_resp(&json!({ "ok": false, "conflict": true, "error": format!("다른 사람이 먼저 고친 수업이 있어 저장하지 않았습니다({}).", names.join(", ")), "conflicts": c }), 409)));
    }
    if rv.s("code") == "CLASS_ENDING" { return w(no_store(json_resp(&json!({ "ok": false, "error": rv.v("error"), "code": "CLASS_ENDING", "classIds": rv.v("classIds") }), 409))); }
    if rv.s("code") == "CONTROL_DOWN" { return w(no_store(json_resp(&json!({ "ok": false, "error": rv.v("error"), "code": "CONTROL_DOWN" }), 503))); }
    let mut out = Map::new();
    out.insert("ok".into(), json!(true));
    for (k, v) in r { out.insert(k, v); }
    w(no_store(json_resp(&Value::Object(out), 200)))
}

async fn put_roster(req: &mut Request, ctx: &Ctx, class_id: &str) -> H {
    let (db, _, inst_id) = admin_db(req, ctx).await?;
    let Ok(body) = ctx.body_json(req).await else { return bad(400, "JSON 본문을 읽을 수 없습니다.") };
    match upsert_roster(&db, class_id, &body, Some(SaveCtx { ctx, inst_id, email: None, origin: None, extra_stmts: vec![] })).await {
        Ok(r) => w(no_store(json_resp(&r, 200))),
        Err(f) if f.is_throw() => Err(f),
        Err(f) => w(f.resp_ec()),
    }
}
