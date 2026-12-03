//! terms.js — 학사일정(학기·방학·수업별 예외). GET 은 강사 출입증도, PUT 은 관리자만.
use crate::args;
use crate::common::{field, js_key_order, js_len, json_resp, no_store, Ctx, Fail, Row, D1, Stmt};
use crate::core::router::finish;
use crate::core::schedule::valid_schedule_date;
use crate::core::{auth, db::db_for};
use crate::domain::pc_outbox;
use serde_json::{json, Map, Value};
use worker::{Method, Request, Response, Result};

type H = std::result::Result<Response, Fail>;
fn w(r: Result<Response>) -> H { r.map_err(|e| Fail::internal(e.to_string())) }
fn bad(st: u16, msg: impl Into<String>) -> H { w(json_resp(&json!({ "ok": false, "error": msg.into() }), st)) }

pub const LIM_TERMS: usize = 40;
pub const LIM_BREAKS: usize = 40;
pub const LIM_OVERRIDES: usize = 2000;
pub const LIM_NAME: usize = 60;
pub const LIM_ID: usize = 64;

/// JS `str(v)` — null/undefined → "", 그 밖은 String(v)
fn st(v: &Value) -> String { if v.is_null() { String::new() } else { crate::common::js_string(v) } }
fn obj_or_empty(v: &Value) -> Value { if crate::common::truthy(v) { v.clone() } else { json!({}) } }

#[derive(Clone, Debug)]
pub struct Brk { pub name: String, pub start: String, pub end: String, pub sort: usize }
#[derive(Clone, Debug)]
pub struct Term { pub id: String, pub name: String, pub start: String, pub end: String, pub sort: usize, pub breaks: Vec<Brk> }
#[derive(Clone, Debug)]
pub struct Ovr { pub class_id: String, pub start: String, pub end: String, pub breaks: Vec<Brk> }
#[derive(Clone, Debug, Default)]
pub struct Patch { pub terms: Option<Vec<Term>>, pub class_overrides: Option<Vec<Ovr>> }

fn check_breaks(list: &Value, where_: &str, ws: &str, we: &str) -> std::result::Result<Vec<Brk>, String> {
    let Value::Array(list) = list else { return Err(format!("{where_}: 방학 목록이 배열이 아닙니다.")) };
    if list.len() > LIM_BREAKS { return Err(format!("{where_}: 방학 구간은 {LIM_BREAKS}개까지입니다(받은 개수 {}).", list.len())); }
    let mut out = vec![];
    for (k, b) in list.iter().enumerate() {
        let b = obj_or_empty(b);
        let name = st(&field(&b, "name"));
        let bw = format!("{where_}의 {}번째 방학 「{}」", k + 1, if name.is_empty() { "이름 없음" } else { &name });
        let (start, end) = (st(&field(&b, "start")), st(&field(&b, "end")));
        if js_len(&name) > LIM_NAME { return Err(format!("{bw}: 이름은 {LIM_NAME}자까지입니다.")); }
        if !(valid_schedule_date(&start)) || !(valid_schedule_date(&end)) {
            return Err(format!("{bw}: 시작일과 종료일을 YYYY-MM-DD 로 모두 넣어 주십시오."));
        }
        if start > end { return Err(format!("{bw}: 시작일({start})이 종료일({end})보다 뒤입니다.")); }
        if start.as_str() < ws || end.as_str() > we { return Err(format!("{bw}({start}~{end})이 기간({ws}~{we}) 밖으로 나갑니다.")); }
        out.push(Brk { name, start, end, sort: k });
    }
    Ok(out)
}
fn breaks_of(v: &Value) -> Value { match v.as_object().and_then(|m| m.get("breaks")) { None => json!([]), Some(x) => x.clone() } }

/// normalizeTermCalendar(body)
pub fn normalize_term_calendar(body: &Value) -> std::result::Result<Patch, String> {
    let Some(m) = body.as_object() else { return Err("본문은 객체여야 합니다.".into()) };
    for k in m.keys() { if k != "terms" && k != "classOverrides" { return Err(format!("본문에 넣을 수 없는 항목입니다: {k}")); } }
    if !m.contains_key("terms") && !m.contains_key("classOverrides") { return Err("바꿀 값이 없습니다(terms 또는 classOverrides 가 필요합니다).".into()); }
    let mut out = Patch::default();
    if let Some(raw) = m.get("terms") {
        let Value::Array(raw) = raw else { return Err("terms 는 배열이어야 합니다.".into()) };
        if raw.len() > LIM_TERMS { return Err(format!("학기는 {LIM_TERMS}개까지입니다(받은 개수 {}).", raw.len())); }
        let mut terms: Vec<Term> = vec![];
        let mut seen: Vec<String> = vec![];
        for (i, t) in raw.iter().enumerate() {
            let t = obj_or_empty(t);
            let nm0 = st(&field(&t, "name"));
            let where_ = format!("{}번째 학기 「{}」", i + 1, if nm0.is_empty() { "이름 없는 학기" } else { &nm0 });
            let id0 = st(&field(&t, "id"));
            let id = if id0.is_empty() { format!("tm{}", i + 1) } else { id0 };
            let name = if nm0.is_empty() { format!("학기 {}", i + 1) } else { nm0 };
            let (start, end) = (st(&field(&t, "start")), st(&field(&t, "end")));
            if js_len(&id) > LIM_ID { return Err(format!("{where_}: 학기 id 가 너무 깁니다.")); }
            if seen.contains(&id) { return Err(format!("{where_}: 학기 id 가 겹칩니다({id}).")); }
            seen.push(id.clone());
            if js_len(&name) > LIM_NAME { return Err(format!("{where_}: 학기명은 {LIM_NAME}자까지입니다.")); }
            if !(valid_schedule_date(&start)) || !(valid_schedule_date(&end)) {
                return Err(format!("{where_}: 시작일과 종료일을 YYYY-MM-DD 로 모두 넣어 주십시오."));
            }
            if start > end { return Err(format!("{where_}: 시작일({start})이 종료일({end})보다 뒤입니다.")); }
            let br = check_breaks(&breaks_of(&t), &where_, &start, &end)?;
            terms.push(Term { id, name, start, end, sort: i, breaks: br });
        }
        let mut sorted = terms.clone();
        sorted.sort_by(|a, b| a.start.cmp(&b.start));
        for n in 1..sorted.len() {
            let (p, c) = (&sorted[n - 1], &sorted[n]);
            if c.start <= p.end {
                return Err(format!("「{}」({}~{})와 「{}」({}~{})의 기간이 서로 겹칩니다.", p.name, p.start, p.end, c.name, c.start, c.end));
            }
        }
        out.terms = Some(terms);
    }
    if let Some(raw) = m.get("classOverrides") {
        let Some(raw) = raw.as_object() else { return Err("classOverrides 는 객체여야 합니다.".into()) };
        let raw = js_key_order(raw.clone());
        if raw.len() > LIM_OVERRIDES { return Err(format!("수업별 예외는 {LIM_OVERRIDES}개까지입니다.")); }
        let mut ovs = vec![];
        for (cid, v) in raw.iter() {
            let where_ = format!("수업 「{cid}」의 학사일정");
            if cid.is_empty() || js_len(cid) > LIM_ID { return Err(format!("{where_}: 수업 id 가 비었거나 너무 깁니다.")); }
            if !v.is_object() { return Err(format!("{where_}: 값은 객체여야 합니다.")); }
            let (start, end) = (st(&field(v, "start")), st(&field(v, "end")));
            if !(valid_schedule_date(&start)) || !(valid_schedule_date(&end)) {
                return Err(format!("{where_}: 시작일과 종료일을 YYYY-MM-DD 로 모두 넣어 주십시오."));
            }
            if start > end { return Err(format!("{where_}: 시작일({start})이 종료일({end})보다 뒤입니다.")); }
            let br = check_breaks(&breaks_of(v), &where_, &start, &end)?;
            ovs.push(Ovr { class_id: cid.clone(), start, end, breaks: br });
        }
        out.class_overrides = Some(ovs);
    }
    Ok(out)
}

/// readTermCalendar(db) → (available, termCalendar)
pub async fn read_term_calendar(db: &D1) -> (bool, Value) {
    let r = async {
        let terms = db.all("SELECT id, name, start_date, end_date FROM terms ORDER BY sort, id", &[]).await?;
        let breaks = db.all("SELECT scope, owner_id, name, start_date, end_date FROM term_breaks ORDER BY scope, owner_id, sort, id", &[]).await?;
        let ovs = db.all("SELECT class_id, start_date, end_date FROM class_terms ORDER BY class_id", &[]).await?;
        Ok::<_, crate::common::DbErr>((terms, breaks, ovs))
    }.await;
    let (terms, breaks, ovs) = match r {
        Ok(x) => x,
        Err(e) => { worker::console_error!("학사일정 조회 실패(이행 전일 수 있습니다): {}", e.0); return (false, json!({ "terms": [], "classOverrides": {} })); }
    };
    let by_owner = |scope: &str, id: &Value| -> Value {
        Value::Array(breaks.iter().filter(|b| b.g("scope") == Some(&json!(scope)) && b.g("owner_id") == Some(id))
            .map(|b| json!({ "name": if b.t("name") { b.v("name") } else { json!("") }, "start": b.v("start_date"), "end": b.v("end_date") })).collect())
    };
    let mut co = Map::new();
    for o in &ovs {
        co.insert(crate::common::js_string(&o.v("class_id")), json!({ "start": o.v("start_date"), "end": o.v("end_date"), "breaks": by_owner("class", &o.v("class_id")) }));
    }
    let tl: Vec<Value> = terms.iter().map(|t| json!({ "id": t.v("id"), "name": t.v("name"), "start": t.v("start_date"), "end": t.v("end_date"), "breaks": by_owner("term", &t.v("id")) })).collect();
    (true, json!({ "terms": tl, "classOverrides": Value::Object(js_key_order(co)) }))
}

/// narrowCalendarToClass
pub fn narrow_calendar_to_class(cal: &Value, class_id: Option<&str>) -> Value {
    let mut out = cal.as_object().cloned().unwrap_or_default();
    let mine = class_id.filter(|c| !c.is_empty()).and_then(|c| cal.get("classOverrides").and_then(|o| o.get(c)).cloned().map(|v| (c.to_string(), v)));
    let mut co = Map::new();
    if let Some((c, v)) = mine { if crate::common::truthy(&v) { co.insert(c, v); } }
    out.insert("classOverrides".into(), Value::Object(co));
    Value::Object(out)
}

/// writeTermCalendar(db, patch, extraStmts)
pub async fn write_term_calendar(db: &D1, p: &Patch, extra: Vec<Stmt>) -> std::result::Result<(), crate::common::DbErr> {
    let mut s = vec![];
    let now = pc_outbox::NOW;
    if let Some(terms) = &p.terms {
        s.push(db.stmt("DELETE FROM term_breaks WHERE scope = 'term'", &[])?);
        s.push(db.stmt("DELETE FROM terms", &[])?);
        for t in terms {
            s.push(db.stmt(&format!("INSERT INTO terms (id, name, start_date, end_date, sort, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, {now})"), args![t.id, t.name, t.start, t.end, t.sort])?);
            for b in &t.breaks {
                s.push(db.stmt("INSERT INTO term_breaks (scope, owner_id, name, start_date, end_date, sort)
           VALUES ('term', ?1, ?2, ?3, ?4, ?5)", args![t.id, b.name, b.start, b.end, b.sort])?);
            }
        }
    }
    if let Some(ovs) = &p.class_overrides {
        s.push(db.stmt("DELETE FROM term_breaks WHERE scope = 'class'", &[])?);
        s.push(db.stmt("DELETE FROM class_terms", &[])?);
        for o in ovs {
            s.push(db.stmt(&format!("INSERT INTO class_terms (class_id, start_date, end_date, updated_at)
         SELECT ?1, ?2, ?3, {now} WHERE EXISTS (SELECT 1 FROM classes WHERE id = ?1)"), args![o.class_id, o.start, o.end])?);
            for b in &o.breaks {
                s.push(db.stmt("INSERT INTO term_breaks (scope, owner_id, name, start_date, end_date, sort)
           SELECT 'class', ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM classes WHERE id = ?1)", args![o.class_id, b.name, b.start, b.end, b.sort])?);
            }
        }
    }
    s.extend(extra);
    if !s.is_empty() { db.batch(s).await?; }
    Ok(())
}

pub async fn route(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Option<Result<Response>> {
    if path != "/api/terms" { return None; }
    let r: H = if *method == Method::Get || *method == Method::Head { get(req, ctx).await } else if *method == Method::Put { put(req, ctx).await } else { return None };
    Some(finish(r))
}

async fn get(req: &mut Request, ctx: &Ctx) -> H {
    let a = auth::require_actor(ctx, req).await?;
    let t = auth::require_inst_a(ctx, &a)?;
    let d = db_for(ctx, Some(t.inst_id as f64), Some(&t.slug))?;
    let (available, cal) = read_term_calendar(&d.db).await;
    let cal = if a.kind == "tch" { narrow_calendar_to_class(&cal, a.class_id.as_deref()) } else { cal };
    w(no_store(json_resp(&json!({ "ok": true, "available": available, "termCalendar": cal }), 200)))
}

async fn put(req: &mut Request, ctx: &Ctx) -> H {
    let u = match auth::require_admin(ctx, req).await {
        Ok(u) => u,
        Err(f) if f.is_throw() => return Err(f),
        Err(f) => return bad(f.status, if f.status == 403 { "학사일정을 바꾸려면 관리자 권한이 필요합니다.".to_string() } else { f.error }),
    };
    let t = auth::require_inst_u(ctx, &u).map_err(|f| Fail::new(f.status, "개발자 모드는 기관 데이터를 수정할 수 없습니다."))?;
    let d = db_for(ctx, Some(t.inst_id as f64), Some(&t.slug))?;
    let Ok(body) = ctx.body_json(req).await else { return bad(400, "JSON 본문을 읽을 수 없습니다.") };
    let p = match normalize_term_calendar(&body) { Ok(p) => p, Err(e) => return bad(400, e) };
    let mut extra = vec![];
    if let Err(f) = pc_outbox::pc_emit(ctx, t.inst_id, &d.db, &mut extra, &[pc_outbox::terms_event()], None, &[], false).await {
        if f.is_throw() { return Err(f); }
        return w(f.resp_ec());
    }
    if let Err(e) = write_term_calendar(&d.db, &p, extra).await {
        worker::console_error!("학사일정 저장 실패: {}", e.0);
        return bad(500, "학사일정을 저장하지 못했습니다. 서버에 학사일정 표가 아직 없을 수 있습니다(이행 필요).");
    }
    let (available, cal) = read_term_calendar(&d.db).await;
    w(no_store(json_resp(&json!({ "ok": true, "available": available, "termCalendar": cal }), 200)))
}
