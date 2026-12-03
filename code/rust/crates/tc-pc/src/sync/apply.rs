//! 받은편지함 사건 → PC 원본 반영 (agent/src/pc/sync/apply.mjs).
//! 멱등: 사건마다 store.operation(opId, request=canonicalizeEvent). 한 사건 = 한 트랜잭션(반영 + 커서 전진).

use crate::error::{PcError, Result};
use crate::js::{self, Row};
use crate::store::{canonicalize_event, PcStore, W};
use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use std::sync::Arc;

fn now_iso() -> String {
    js::now_iso()
}
fn split_key(key: &str) -> (String, String, String) {
    let p: Vec<&str> = key.split('|').collect();
    (p.first().unwrap_or(&"").to_string(), p.get(1).unwrap_or(&"").to_string(), p.get(2).unwrap_or(&"").to_string())
}
fn g<'a>(v: &'a Value, k: &str) -> &'a Value {
    js::get(v, k)
}
/// JS `a ?? b`
fn nn(v: Option<&Value>) -> Value {
    v.cloned().unwrap_or(Value::Null)
}
/// JS `a || b`
fn or_v(a: &Value, b: Value) -> Value {
    if js::truthy(a) {
        a.clone()
    } else {
        b
    }
}

/// 사건 처리 문맥. JS ctx { now(), today(), queries:[], after:[] }.
pub struct Ctx {
    pub now: Arc<dyn Fn() -> String + Send + Sync>,
    pub today: Arc<dyn Fn() -> String + Send + Sync>,
    pub queries: Vec<Value>,
    pub after: Vec<Value>,
}
impl Default for Ctx {
    fn default() -> Self {
        Ctx { now: Arc::new(now_iso), today: Arc::new(js::kst_today), queries: vec![], after: vec![] }
    }
}
impl Ctx {
    pub fn fixed(now: &str, today: &str) -> Ctx {
        let (n, t) = (now.to_string(), today.to_string());
        Ctx { now: Arc::new(move || n.clone()), today: Arc::new(move || t.clone()), queries: vec![], after: vec![] }
    }
    fn at(&self) -> String {
        (self.now)()
    }
}

// ── 해시 — 서버(pc-queries.js·retention.js)와 같은 식 ──────────────────────
pub fn rows_text(rows: &[Value]) -> String {
    rows.iter().map(js::stringify).collect::<Vec<_>>().join("\n")
}
pub fn sha256_text(text: &str) -> String {
    js::sha256_hex(text.as_bytes())
}
/// 부분 여러 개를 "\n" 으로 이어 한 해시.
pub fn hash_parts(parts: &[&[Value]]) -> String {
    sha256_text(&parts.iter().map(|p| rows_text(p)).collect::<Vec<_>>().join("\n"))
}
pub fn hash_rows(rows: &[Value]) -> String {
    hash_parts(&[rows])
}

/// JS `<` 비교(같은 형은 그대로, 섞이면 숫자로).
pub fn js_cmp(a: &Value, b: &Value) -> Ordering {
    let a = if a.is_null() { Value::String(String::new()) } else { a.clone() };
    let b = if b.is_null() { Value::String(String::new()) } else { b.clone() };
    match (&a, &b) {
        (Value::String(x), Value::String(y)) => x.encode_utf16().cmp(y.encode_utf16()),
        _ => {
            let (x, y) = (js::to_number(&a), js::to_number(&b));
            if x < y {
                Ordering::Less
            } else if x > y {
                Ordering::Greater
            } else {
                Ordering::Equal
            }
        }
    }
}
pub fn sort_by_keys(rows: &mut [Value], keys: &[&str]) {
    rows.sort_by(|a, b| {
        for k in keys {
            let o = js_cmp(g(a, k), g(b, k));
            if o != Ordering::Equal {
                return o;
            }
        }
        Ordering::Equal
    });
}

pub fn handover_enrollment_row(r: &Value) -> Value {
    let mut m = Map::new();
    m.insert("memberNo".into(), nn(r.get("memberNo")));
    m.insert("name".into(), nn(r.get("name")));
    m.insert("status".into(), nn(r.get("status")));
    if js::truthy(g(r, "nameBroken")) {
        m.insert("nameBroken".into(), json!(true));
    }
    Value::Object(m)
}
pub fn attendance_row(r: &Value) -> Value {
    json!({ "memberNo": nn(r.get("memberNo")), "roundNo": nn(r.get("roundNo")), "sessionDate": nn(r.get("sessionDate")), "status": nn(r.get("status")), "recordedAt": nn(r.get("recordedAt")), "recordedBy": nn(r.get("recordedBy")) })
}
pub fn notice_row(r: &Value) -> Value {
    json!({ "memberNo": nn(r.get("memberNo")), "sessionDate": nn(r.get("sessionDate")), "submittedAt": nn(r.get("submittedAt")), "method": nn(r.get("method")) })
}
pub fn sort_handover_attendance(rows: &[Value]) -> Vec<Value> {
    let mut v = rows.to_vec();
    sort_by_keys(&mut v, &["memberNo", "roundNo", "sessionDate"]);
    v
}
pub fn sort_retention_attendance(rows: &[Value]) -> Vec<Value> {
    let mut v = rows.to_vec();
    sort_by_keys(&mut v, &["sessionDate", "memberNo", "roundNo"]);
    v
}
pub fn handover_hash_of(enrollments: &[Value], attendance: &[Value], notices: &[Value]) -> String {
    hash_parts(&[enrollments, attendance, notices])
}
pub fn retention_dated_hash_of(attendance: &[Value], notices: &[Value]) -> String {
    hash_parts(&[attendance, notices])
}

fn notice_rows(st: &PcStore, class_id: &str, from: Option<&str>, to: Option<&str>) -> Result<Vec<Value>> {
    let mut wh = vec!["class_id=?"];
    let mut args = vec![json!(class_id)];
    if let Some(f) = from {
        wh.push("session_date>=?");
        args.push(json!(f));
    }
    if let Some(t) = to {
        wh.push("session_date<=?");
        args.push(json!(t));
    }
    let rows = st.all_v(&format!("SELECT member_no memberNo, session_date sessionDate, submitted_at submittedAt, method FROM absence_notices WHERE {}", wh.join(" AND ")), &args)?;
    Ok(rows.into_iter().map(|r| notice_row(&Value::Object(r))).collect())
}
fn att_rows_for(st: &PcStore, class_id: &str, scope: &Value) -> Result<Vec<Value>> {
    Ok(st
        .attendance_rows(scope, None, Some(class_id), false, true)?
        .into_iter()
        .map(|mut r| {
            if !js::truthy(&r["status"]) {
                r["status"] = Value::Null;
            }
            attendance_row(&r)
        })
        .collect())
}

/// 이관 대조용 PC 원본 재구성 → {rows:{enrollments,attendance,notices}, counts, hash}.
pub fn handover_digest(st: &PcStore, class_id: &str) -> Result<Value> {
    let mut enrollments: Vec<Value> = st
        .roster_rows(Some(class_id), &["active", "inactive", "waiting"], true, false)?
        .into_iter()
        .map(|r| handover_enrollment_row(&json!({ "memberNo": r["memberNo"], "name": r["name"], "status": r["status"], "nameBroken": r["nameBroken"] })))
        .collect();
    sort_by_keys(&mut enrollments, &["memberNo"]);
    let attendance = sort_handover_attendance(&att_rows_for(st, class_id, &json!("all"))?);
    let mut notices = notice_rows(st, class_id, None, None)?;
    sort_by_keys(&mut notices, &["memberNo", "sessionDate"]);
    let hash = handover_hash_of(&enrollments, &attendance, &notices);
    Ok(json!({
        "rows": { "enrollments": enrollments, "attendance": attendance, "notices": notices },
        "counts": { "attendance": attendance.len(), "enrollments": enrollments.len(), "notices": notices.len() },
        "hash": hash,
    }))
}
/// 정리 날짜 묶음(classId|YYYY-MM) 의 PC 재구성.
pub fn retention_dated_digest(st: &PcStore, class_id: &str, month: &str) -> Result<Value> {
    let (from, to) = (format!("{}-01", month), format!("{}-31", month));
    let attendance = sort_retention_attendance(&att_rows_for(st, class_id, &json!({ "from": from, "to": to }))?);
    let mut notices = notice_rows(st, class_id, Some(&from), Some(&to))?;
    sort_by_keys(&mut notices, &["sessionDate", "memberNo"]);
    let hash = retention_dated_hash_of(&attendance, &notices);
    Ok(json!({ "rows": { "attendance": attendance, "notices": notices }, "counts": { "attendance": attendance.len(), "notices": notices.len() }, "hash": hash }))
}

const ATT_COL: &[(&str, &str)] = &[("status", "status"), ("roundNo", "round_no"), ("recordedBy", "recorded_by")];
pub(crate) const CLASS_COL: &[(&str, &str)] = &[
    ("name", "name"), ("term", "term"), ("day", "day"), ("recurrence", "recurrence"), ("anchorDate", "anchor_date"), ("time", "time"),
    ("startTime", "start_time"), ("endTime", "end_time"), ("place", "place"), ("tch", "tch"), ("mgr", "mgr"), ("cap", "cap"),
];
pub const BROKEN_NAME: &str = "(이름 확인 필요)";

/// 미전송 PC 변경이 실제로 바꾼 칸 집합.
fn changed_by_pc(pending: &[Row], fields: &[&str]) -> std::collections::HashSet<String> {
    let mut s = std::collections::HashSet::new();
    for p in pending {
        if let Some(Value::Object(m)) = p.get("payload") {
            for k in m.keys() {
                if fields.contains(&k.as_str()) {
                    s.insert(k.clone());
                }
            }
        }
    }
    s
}
fn kind_of(r: &Row) -> &str {
    r.get("kind").and_then(|v| v.as_str()).unwrap_or("")
}
fn rv(r: Option<&Row>, k: &str) -> Value {
    r.and_then(|r| r.get(k)).cloned().unwrap_or(Value::Null)
}
fn rev_of(payload: &Value) -> Option<Option<i64>> {
    match payload.get("rowVersion") {
        None | Some(Value::Null) => None,
        Some(v) => Some(js::i_of(v)),
    }
}

// ── 출결 ─────────────────────────────────────────────
pub fn apply_attendance_set(st: &PcStore, key: &str, payload: &Value, ctx: &Ctx) -> Result<Value> {
    let at = ctx.at();
    let (class_id, member_no, session_date) = split_key(key);
    let pending = st.pending_outbox_for(key)?;
    if pending.iter().any(|p| kind_of(p) == "attendance.clear") {
        st.record_conflict(key, "row", &json!("deleted"), payload, None, Some(&at))?;
        return Ok(json!({ "skipped": "C4" }));
    }
    let prior = st.get_attendance(&class_id, &member_no, &session_date)?;
    let fields: Vec<&str> = ATT_COL.iter().map(|x| x.0).collect();
    let pc_changed = changed_by_pc(&pending, &fields);
    let mut input = Map::new();
    input.insert("classId".into(), json!(class_id));
    input.insert("memberNo".into(), json!(member_no));
    input.insert("sessionDate".into(), json!(session_date));
    input.insert("status".into(), rv(prior.as_ref(), "status"));
    input.insert("roundNo".into(), rv(prior.as_ref(), "round_no"));
    input.insert("recordedBy".into(), rv(prior.as_ref(), "recorded_by"));
    let mut conflicts: Vec<String> = vec![];
    for (f, col) in ATT_COL {
        let Some(pv) = payload.get(*f) else { continue };
        if pc_changed.contains(*f) && rv(prior.as_ref(), col) != *pv {
            conflicts.push(f.to_string());
        } else {
            input.insert(f.to_string(), pv.clone());
        }
    }
    if let Some(ra) = payload.get("recordedAt") {
        if !conflicts.iter().any(|c| c == "status") {
            input.insert("recordedAt".into(), ra.clone());
        }
    }
    for f in &conflicts {
        let col = ATT_COL.iter().find(|x| x.0 == f).unwrap().1;
        st.record_conflict(key, f, &rv(prior.as_ref(), col), g(payload, f), Some("pc"), Some(&at))?;
    }
    let mut w = W::src("web");
    w.server_rev = rev_of(payload);
    let r = st.set_attendance(&Value::Object(input), w)?;
    Ok(json!({ "changed": r.changed, "conflicts": conflicts }))
}

pub fn apply_attendance_clear(st: &PcStore, key: &str, payload: &Value, ctx: &Ctx, seq: Option<i64>) -> Result<Value> {
    let at = ctx.at();
    let (class_id, member_no, session_date) = split_key(key);
    let Some(prior) = st.get_attendance(&class_id, &member_no, &session_date)? else { return Ok(json!({ "skipped": "absent" })) };
    let pending = st.pending_outbox_for(key)?;
    if pending.iter().any(|p| kind_of(p) != "attendance.clear") {
        st.record_conflict(key, "row", &json!({ "status": prior["status"], "roundNo": prior["round_no"] }), &json!("deleted"), Some("pc"), Some(&at))?;
        return Ok(json!({ "skipped": "C5" }));
    }
    let today = (ctx.today)();
    if session_date == today {
        let cleared_at = js::to_js_string(&or_v(g(payload, "clearedAt"), json!(at)));
        let w = W::src("web").at(cleared_at).by(js::s_of(g(payload, "clearedBy")));
        let r = st.clear_attendance(&json!({ "classId": class_id, "memberNo": member_no, "sessionDate": session_date }), w)?;
        return Ok(json!({ "changed": r.changed }));
    }
    st.note_pending_delete(key, "attendance.clear", seq, Some(&at))?;
    Ok(json!({ "pendingDelete": true }))
}

pub fn apply_attendance_restore(st: &PcStore, key: &str) -> Result<Value> {
    let (c, m, d) = split_key(key);
    if st.get_attendance(&c, &m, &d)?.is_none() {
        return Ok(json!({ "skipped": "absent" }));
    }
    let r = st.restore_attendance(&json!({ "classId": c, "memberNo": m, "sessionDate": d }), W::src("web"))?;
    Ok(json!({ "changed": r.changed }))
}

// ── 명단 ─────────────────────────────────────────────
pub fn apply_roster_upsert(st: &PcStore, key: &str, payload: &Value, ctx: &Ctx) -> Result<Value> {
    let at = ctx.at();
    let (class_id, member_no, _) = split_key(key);
    let pending_roster = st.pending_outbox_for(key)?;
    let pending_member = st.pending_outbox_for(&member_no)?;
    if pending_roster.iter().any(|p| kind_of(p) == "roster.remove") {
        st.record_conflict(key, "row", &json!("removed"), payload, None, Some(&at))?;
        return Ok(json!({ "skipped": "C4" }));
    }
    let has = |p: &Row, f: &str| p.get("payload").and_then(|x| x.get(f)).is_some();
    let pc_name = pending_member.iter().chain(pending_roster.iter()).any(|p| has(p, "name"));
    let pc_status = pending_roster.iter().any(|p| has(p, "status"));
    let member = st.get_member(&member_no)?;
    let mut conflicts: Vec<&str> = vec![];
    let web_name: Option<String> = match g(payload, "name") {
        Value::Null => None,
        Value::String(s) if s.is_empty() => None,
        v => Some(js::to_js_string(v)),
    };
    let member_name = member.as_ref().and_then(|m| m.get("name")).and_then(|v| v.as_str()).map(|s| s.to_string());
    if member.is_some() && pc_name && web_name.is_some() && web_name != member_name {
        conflicts.push("name");
        st.record_conflict(&member_no, "name", &json!(member_name), &json!(web_name), Some("pc"), Some(&at))?;
    } else if member.is_some() && js::truthy(g(payload, "nameBroken")) {
        // 깨진 이름은 PC 의 멀쩡한 이름을 덮지 않는다
    } else if web_name.is_some() || member.is_none() {
        let broken = js::truthy(g(payload, "nameBroken")) || web_name.is_none();
        st.upsert_member(&json!({ "memberNo": member_no, "name": web_name.clone().unwrap_or_else(|| BROKEN_NAME.into()), "nameBroken": broken }), W::src("web"))?;
    }
    let enrollment = st.get_enrollment(&class_id, &member_no)?;
    let enr_status = enrollment.as_ref().and_then(|e| e.get("status")).cloned();
    let status = match payload.get("status") {
        Some(v) if !v.is_null() => v.clone(),
        _ => enr_status.clone().unwrap_or(json!("active")),
    };
    if enrollment.is_some() && pc_status && enr_status.as_ref() != Some(&status) {
        conflicts.push("status");
        st.record_conflict(key, "status", &nn(enr_status.as_ref()), &status, Some("pc"), Some(&at))?;
        return Ok(json!({ "conflicts": conflicts }));
    }
    let eff = js::to_js_string(&or_v(g(payload, "effective"), json!(at)));
    let w = W::src("web").effective(eff).actor(js::s_of(g(payload, "by")));
    let r = st.upsert_enrollment(&json!({ "classId": class_id, "memberNo": member_no, "status": status }), w)?;
    Ok(json!({ "changed": r.changed, "conflicts": conflicts }))
}

pub fn apply_roster_remove(st: &PcStore, key: &str, payload: &Value, ctx: &Ctx) -> Result<Value> {
    let at = ctx.at();
    let (class_id, member_no, _) = split_key(key);
    let pending = st.pending_outbox_for(key)?;
    if pending.iter().any(|p| kind_of(p) != "roster.remove") {
        let s = st.get_enrollment(&class_id, &member_no)?.map(|e| e["status"].clone()).unwrap_or(Value::Null);
        st.record_conflict(key, "row", &s, &json!("removed"), Some("pc"), Some(&at))?;
        return Ok(json!({ "skipped": "C5" }));
    }
    let eff = js::to_js_string(&or_v(g(payload, "removedAt"), json!(at)));
    let r = st.remove_enrollment(&class_id, &member_no, W::src("web").effective(eff))?;
    Ok(json!({ "changed": r.changed }))
}

pub fn apply_member_assigned(st: &mut PcStore, key: &str, payload: &Value) -> Result<Value> {
    let to = js::to_js_string(g(payload, "memberNo"));
    if st.get_member(key)?.is_none() {
        let already = !g(payload, "memberNo").is_null() && st.get_member(&to)?.is_some();
        return Ok(json!({ "skipped": if already { "already" } else { "absent" } }));
    }
    st.assign_member_no(key, &to, "merge", "server")
}

// ── 수업 ─────────────────────────────────────────────
pub fn apply_class_upsert(st: &PcStore, key: &str, payload: &Value, ctx: &Ctx) -> Result<Value> {
    let at = ctx.at();
    let pending = st.pending_outbox_for(key)?;
    if pending.iter().any(|p| kind_of(p) == "class.end") {
        st.record_conflict(key, "row", &json!("ended"), payload, None, Some(&at))?;
        return Ok(json!({ "skipped": "C4" }));
    }
    let prior = st.get_class(key)?;
    let fields: Vec<&str> = CLASS_COL.iter().map(|x| x.0).collect();
    let pc_changed = changed_by_pc(&pending, &fields);
    let mut input = Map::new();
    input.insert("id".into(), json!(key));
    let mut conflicts: Vec<&str> = vec![];
    for (f, col) in CLASS_COL {
        let Some(pv) = payload.get(*f) else { continue };
        if prior.is_some() && pc_changed.contains(*f) && rv(prior.as_ref(), col) != *pv {
            conflicts.push(f);
            st.record_conflict(key, f, &rv(prior.as_ref(), col), pv, Some("pc"), Some(&at))?;
        } else {
            input.insert(f.to_string(), pv.clone());
        }
    }
    if prior.is_none() && input.get("name").map(|v| v.is_null()).unwrap_or(true) {
        input.insert("name".into(), json!(format!("(수업 {})", key)));
    }
    let mut w = W::src("web");
    w.server_rev = rev_of(payload);
    let r = st.upsert_class(&Value::Object(input), w)?;
    Ok(json!({ "changed": r.changed, "conflicts": conflicts }))
}

pub fn apply_class_end(st: &PcStore, key: &str, payload: &Value, ctx: &Ctx) -> Result<Value> {
    if let Some(prior) = st.get_handover(key)? {
        let s = prior.get("status").and_then(|v| v.as_str()).unwrap_or("");
        if s == "received" || s == "acked" {
            return Ok(json!({ "skipped": s }));
        }
    }
    st.upsert_handover(&json!({ "classId": key, "status": "pending", "requestedAt": or_v(g(payload, "requestedAt"), json!(ctx.at())), "counts": nn(payload.get("counts")), "hash": nn(payload.get("hash")) }))?;
    Ok(json!({ "handover": "pending" }))
}

pub fn apply_class_end_cancel(st: &PcStore, key: &str, payload: &Value, ctx: &Ctx) -> Result<Value> {
    let at = ctx.at();
    let cls = st.get_class(key)?;
    let ended = cls.as_ref().and_then(|c| c.get("status")).and_then(|v| v.as_str()) == Some("ended");
    if ended {
        st.reopen_class(key, W::src("web"))?;
    }
    let cancelled_at = or_v(g(payload, "cancelledAt"), json!(at));
    if let Some(log) = st.get_handover(key)? {
        if log.get("status").and_then(|v| v.as_str()) != Some("acked") {
            let mut counts = log.get("counts").and_then(|c| c.as_object()).cloned().unwrap_or_default();
            counts.insert("cancelled".into(), json!(true));
            st.upsert_handover(&json!({ "classId": key, "status": "acked", "ackedAt": cancelled_at, "counts": counts }))?;
        }
    }
    st.audit(Some("web"), "class.end.cancel", Some(key), &json!({ "cancelledAt": cancelled_at }))?;
    Ok(json!({ "reopened": ended }))
}

// ── 개입·대처·설정 ─────────────────────────────────────
pub fn apply_intervention_record(st: &PcStore, key: &str, payload: &Value) -> Result<Value> {
    let reasons = match payload.get("reasons") {
        Some(v) if js::truthy(v) => v.clone(),
        _ => json!([]),
    };
    let r = st.record_intervention(
        &json!({ "id": key, "classId": nn(payload.get("classId")), "memberNo": nn(payload.get("memberNo")), "sessionDate": nn(payload.get("sessionDate")),
            "action": nn(payload.get("action")), "reasons": reasons, "recordedBy": or_v(g(payload, "recordedBy"), json!("web")), "recordedAt": nn(payload.get("recordedAt")) }),
        "web",
    )?;
    Ok(json!({ "changed": r.changed }))
}
pub fn apply_intervention_delete(st: &PcStore, key: &str, payload: &Value, ctx: &Ctx) -> Result<Value> {
    if st.get_intervention(key)?.is_none() {
        st.audit(Some("web"), "intervention.delete.missing", Some(key), payload)?;
        return Ok(json!({ "skipped": "absent" }));
    }
    let at = js::to_js_string(&or_v(g(payload, "deletedAt"), json!(ctx.at())));
    let r = st.delete_intervention(key, Some(&at), js::s_of(g(payload, "deletedBy")).as_deref())?;
    Ok(json!({ "changed": r.changed }))
}
pub fn apply_action_record(st: &PcStore, key: &str, payload: &Value) -> Result<Value> {
    let recorded_at = js::to_js_string(&or_v(g(payload, "recordedAt"), json!(now_iso())));
    let member = js::to_js_string(g(payload, "memberNo"));
    let action = js::to_js_string(g(payload, "action"));
    let r = st.record_analysis_action(
        key,
        if g(payload, "memberNo").is_null() { "" } else { &member },
        if g(payload, "action").is_null() { "" } else { &action },
        js::s_of(g(payload, "recordedBy")).as_deref(),
        Some(&recorded_at),
        js::s_of(g(payload, "resultMonth")).as_deref(),
    )?;
    Ok(json!({ "changed": r.changed }))
}

fn merged(a: &[(&str, Value)], p: &Value) -> Value {
    let mut m = Map::new();
    for (k, v) in a {
        m.insert(k.to_string(), v.clone());
    }
    if let Value::Object(pm) = p {
        for (k, v) in pm {
            m.insert(k.clone(), v.clone());
        }
    }
    Value::Object(m)
}

pub const KINDS: &[&str] = &[
    "attendance.set", "attendance.clear", "attendance.restore", "roster.upsert", "roster.remove", "member.assigned", "class.upsert", "class.end",
    "class.end.cancel", "intervention.record", "intervention.delete", "action.record", "schedule.put", "terms.put", "analysis.request", "conflict.notice",
    "query.interventions",
];

/// 사건 종류별 처리기. None = 모르는 종류.
fn handle(st: &mut PcStore, kind: &str, key: &str, p: &Value, ctx: &mut Ctx, seq: Option<i64>) -> Result<Value> {
    match kind {
        "attendance.set" => apply_attendance_set(st, key, p, ctx),
        "attendance.clear" => apply_attendance_clear(st, key, p, ctx, seq),
        "attendance.restore" => apply_attendance_restore(st, key),
        "roster.upsert" => apply_roster_upsert(st, key, p, ctx),
        "roster.remove" => apply_roster_remove(st, key, p, ctx),
        "member.assigned" => apply_member_assigned(st, key, p),
        "class.upsert" => apply_class_upsert(st, key, p, ctx),
        "class.end" => apply_class_end(st, key, p, ctx),
        "class.end.cancel" => apply_class_end_cancel(st, key, p, ctx),
        "intervention.record" => apply_intervention_record(st, key, p),
        "intervention.delete" => apply_intervention_delete(st, key, p, ctx),
        "action.record" => apply_action_record(st, key, p),
        "schedule.put" => {
            st.put_analysis_context(&format!("schedule:{}", key), p)?;
            Ok(json!({ "put": true }))
        }
        "terms.put" => st.put_terms(p),
        "analysis.request" => {
            let mut v = merged(&[("month", json!(key))], p);
            v["seq"] = json!(seq);
            st.put_analysis_context("analysis.request", &v)?;
            ctx.after.push(merged(&[("type", json!("analysis.request")), ("month", json!(key))], p));
            Ok(json!({ "requested": key }))
        }
        "conflict.notice" => {
            let field = js::to_js_string(&or_v(g(p, "field"), json!("row")));
            let pc_value = nn(p.get("pcValue"));
            let web_value = nn(p.get("webValue"));
            let pj = if pc_value.is_null() { Value::Null } else { json!(js::stringify(&pc_value)) };
            let wj = if web_value.is_null() { Value::Null } else { json!(js::stringify(&web_value)) };
            if !st.all_v("SELECT 1 FROM conflicts WHERE key=? AND field=? AND pc_value IS ? AND web_value IS ?", &[json!(key), json!(field), pj, wj])?.is_empty() {
                return Ok(json!({ "noted": false, "duplicate": true }));
            }
            let at = js::to_js_string(&or_v(g(p, "at"), json!(ctx.at())));
            st.record_conflict(key, &field, &pc_value, &web_value, Some("pc"), Some(&at))?;
            Ok(json!({ "noted": true }))
        }
        "query.interventions" => {
            let id = or_v(g(p, "queryId"), or_v(g(p, "id"), json!(key)));
            let params = or_v(g(p, "params"), p.clone());
            ctx.queries.push(json!({ "id": id, "kind": "interventions", "params": params }));
            Ok(json!({ "queued": true }))
        }
        _ => unreachable!(),
    }
}

/// 받은편지함 사건 하나를 반영한다. 반환 {seq, kind, key, skipped?|replayed, result?, opIdConflict?}.
pub fn apply_event(st: &mut PcStore, event: &Value, ctx: &mut Ctx) -> Result<Value> {
    let seq = g(event, "seq").as_i64();
    let op_id = js::s_of(g(event, "opId")).filter(|s| !s.is_empty());
    let kind = js::s_of(g(event, "kind")).filter(|s| !s.is_empty());
    let (Some(op_id), Some(kind)) = (op_id, kind) else { return Err(PcError::new("", "사건에 opId·kind 가 없습니다.")) };
    let key_v = nn(event.get("key"));
    let key = js::s_of(&key_v);
    if let Some(s) = seq {
        if st.inbox_seen(s)? {
            return Ok(json!({ "seq": s, "kind": kind, "key": key_v, "skipped": "seen" }));
        }
    }
    let payload = match event.get("payload") {
        Some(v) if !v.is_null() => v.clone(),
        _ => json!({}),
    };
    let request = canonicalize_event(&json!({ "opId": op_id, "kind": kind, "key": key_v, "payload": event.get("payload").cloned().unwrap_or(json!({})) }))?;
    let actor = js::s_of(g(event, "origin")).filter(|s| !s.is_empty()).unwrap_or_else(|| "web".into());
    let known = KINDS.contains(&kind.as_str());
    st.transaction(|st| {
        let r = st.operation(&op_id, "server", Some(&actor), &kind, key.as_deref(), Some(&request), |st| {
            if !known {
                st.audit(Some("server"), "inbox.unknown", key.as_deref(), &json!({ "kind": kind, "payload": payload, "seq": seq }))?;
                return Ok(json!({ "unknown": true }));
            }
            handle(st, &kind, key.as_deref().unwrap_or(""), &payload, ctx, seq)
        });
        let out = match r {
            Ok((replayed, result)) => json!({ "seq": seq, "kind": kind, "key": key_v, "replayed": replayed, "result": result }),
            Err(e) => {
                if e.code != "conflict" || !st.has_operation(&op_id)? {
                    return Err(e);
                }
                st.audit(Some("server"), "inbox.opid-conflict", key.as_deref(), &json!({ "opId": op_id, "kind": kind, "payload": payload, "seq": seq }))?;
                json!({ "seq": seq, "kind": kind, "key": key_v, "replayed": true, "opIdConflict": true })
            }
        };
        if let Some(s) = seq {
            st.advance_inbox(s)?;
        }
        Ok(out)
    })
}

#[derive(Debug, Default)]
pub struct ApplyOut {
    pub applied: i64,
    pub skipped: i64,
    pub replayed: i64,
    pub error: Option<PcError>,
    pub failed_at: Option<i64>,
    pub results: Vec<Value>,
}

/// seq 순으로. 하나가 실패하면 거기서 멈춘다.
pub fn apply_events(st: &mut PcStore, events: &[Value], ctx: &mut Ctx) -> ApplyOut {
    let mut sorted = events.to_vec();
    sorted.sort_by_key(|e| g(e, "seq").as_i64().unwrap_or(0));
    let mut out = ApplyOut::default();
    for ev in &sorted {
        match apply_event(st, ev, ctx) {
            Ok(r) => {
                if r.get("skipped").map(js::truthy).unwrap_or(false) {
                    out.skipped += 1;
                } else if r.get("replayed").map(js::truthy).unwrap_or(false) {
                    out.replayed += 1;
                } else {
                    out.applied += 1;
                }
                out.results.push(r);
            }
            Err(e) => {
                out.error = Some(e);
                out.failed_at = g(ev, "seq").as_i64();
                break;
            }
        }
    }
    out
}

/// 삭제 대기 결정: delete = 묘비, keep = 서버에 되살림(pending.keep).
pub fn decide_pending_delete(st: &mut PcStore, key: &str, decision: &str, op_id: Option<&str>, now: &dyn Fn() -> String) -> Result<Value> {
    let (c, m, d) = split_key(key);
    let at = now();
    let op_id = op_id.map(|s| s.to_string()).unwrap_or_else(|| format!("keep-{}-{}", key, chrono::Utc::now().timestamp_millis()));
    st.transaction(|st| {
        let row = st.decide_pending_delete(key, decision)?;
        let ident = json!({ "classId": c, "memberNo": m, "sessionDate": d });
        if decision == "delete" {
            st.clear_attendance(&ident, W::src("web").at(at.clone()).by(Some("pc-decision".into())))?;
            return Ok(json!(row));
        }
        if let Some(att) = st.get_attendance(&c, &m, &d)? {
            if !att["deleted_at"].is_null() {
                st.restore_attendance(&ident, W::src("pc"))?;
            }
            st.enqueue_outbox(
                &op_id,
                "pending.keep",
                key,
                &json!({ "roundNo": att["round_no"], "status": att["status"], "recordedAt": att["recorded_at"], "recordedBy": att["recorded_by"] }),
                &att["local_rev"],
                None,
            )?;
        }
        Ok(json!(row))
    })
}

/// §6-3 조회 대행 답 — {items:[…]}. 이름은 싣지 않는다.
pub fn answer_intervention_query(st: &PcStore, params: &Value) -> Result<Value> {
    let pick = |a: &str, b: Option<&str>| -> Value {
        let v = g(params, a);
        if js::truthy(v) {
            return v.clone();
        }
        if let Some(b) = b {
            let w = g(params, b);
            if js::truthy(w) {
                return w.clone();
            }
        }
        Value::Null
    };
    let lim = js::to_number(g(params, "limit"));
    let limit = if lim.is_finite() && lim != 0.0 { lim.min(500.0) } else { 500.0 };
    let f = json!({ "sessionDate": pick("date", Some("sessionDate")), "memberNo": pick("memberNo", None), "classId": pick("classId", None), "from": pick("from", None), "to": pick("to", None), "limit": limit as i64 });
    let rows = st.list_interventions(&f)?;
    let items: Vec<Value> = rows
        .into_iter()
        .map(|r| json!({ "id": r["id"], "classId": r["class_id"], "memberNo": r["member_no"], "sessionDate": r["session_date"], "action": r["action"], "reasons": r["reasons"], "recordedBy": r["recorded_by"], "recordedAt": r["recorded_at"] }))
        .collect();
    Ok(json!({ "items": items }))
}

/// JS `{ a: r.a, b: r.b }` — r 에 없는 칸(undefined)은 싣지 않는다.
pub fn pick_present(r: &Value, keys: &[&str]) -> Value {
    let mut m = Map::new();
    for k in keys {
        if let Some(v) = r.get(*k) {
            m.insert(k.to_string(), v.clone());
        }
    }
    Value::Object(m)
}
