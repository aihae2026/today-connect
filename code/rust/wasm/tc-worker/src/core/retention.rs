//! retention.js — 학기 경계 서버 정리(/api/pc/retention/*). 관문은 W2 의 pcsync::pc_gate(modes ['pc'], bind false).
use crate::common::{json_resp, query, time, Ctx, Fail, Row, D1, R};
use crate::core::control::audit;
use crate::core::terms::read_term_calendar;
use crate::domain::pc_outbox::KEEP_DAYS;
use crate::domain::pure::js::stringify;
use crate::domain::pc_queries::{rows_text, sha256_hex};
use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use worker::{Method, Request, Response, Result};

type H = std::result::Result<Response, Fail>;
fn w(r: Result<Response>) -> H { r.map_err(|e| Fail::internal(e.to_string())) }

fn global_num(name: &str) -> f64 { js_sys::Reflect::get(&js_sys::global(), &name.into()).ok().and_then(|v| v.as_f64()).unwrap_or(0.0) }
pub fn proposal_ttl_ms() -> f64 { let v = global_num("__TC_RETENTION_TTL_MS__"); if v != 0.0 && !v.is_nan() { v } else { 24.0 * 3600e3 } }
pub const BACKUP_MAX_AGE_MS: f64 = 24.0 * 3600e3;
const CLOCK_SKEW_MS: f64 = 5.0 * 60e3;
const ENR: &str = "enrollments";

/// err(c, status, code, error, extra) — {ok:false, error, code, ...extra} + no-store
fn err(status: u16, code: &str, error: &str, extra: Option<Value>) -> H {
    let mut m = Map::new();
    m.insert("ok".into(), json!(false)); m.insert("error".into(), json!(error)); m.insert("code".into(), json!(code));
    if let Some(Value::Object(x)) = extra { for (k, v) in x { m.insert(k, v); } }
    ok_ns(Value::Object(m), status)
}
fn ok_ns(v: Value, status: u16) -> H { w(crate::common::no_store(json_resp(&v, status))) }
fn ucmp(a: &str, b: &str) -> Ordering { a.encode_utf16().cmp(b.encode_utf16()) }

/// institutionWindow(terms, today)
pub fn institution_window(terms: &[Value], today: &str) -> std::result::Result<Value, (String, String)> {
    let mut list: Vec<&Value> = terms.iter().filter(|t| t.t("start") && t.t("end")).collect();
    list.sort_by(|a, b| ucmp(&a.s("start"), &b.s("start")));
    let no = |m: &str| Err(("NO_TERM".to_string(), m.to_string()));
    if list.is_empty() { return no("학기가 등록되지 않은 기관은 정리하지 않습니다. 관리 화면에서 학사일정을 먼저 등록하십시오."); }
    let term = |t: &Value| json!({ "id": t.v("id"), "name": t.v("name"), "start": t.v("start"), "end": t.v("end") });
    if let Some(cur) = list.iter().find(|t| t.s("start").as_str() <= today && today <= t.s("end").as_str()) {
        return Ok(json!({ "keepFrom": cur.v("start"), "term": term(cur), "phase": "in-term" }));
    }
    if let Some(prev) = list.iter().filter(|t| t.s("end").as_str() < today).last() {
        return Ok(json!({ "keepFrom": prev.v("start"), "term": term(prev), "phase": "break" }));
    }
    no("아직 시작한 학기가 없는 기관은 정리하지 않습니다(등록된 학기가 전부 미래입니다).")
}

/// WINDOW(cls, dt)
pub fn window(cls: &str, dt: &str) -> String {
    format!("(
  {dt} IS NOT NULL AND (
    (NOT EXISTS (SELECT 1 FROM class_terms ct WHERE ct.class_id = {cls}) AND {dt} < ?1)
    OR EXISTS (SELECT 1 FROM class_terms ct WHERE ct.class_id = {cls} AND ct.start_date <= ?2 AND {dt} < ct.start_date)
  ))")
}
fn enr_clear() -> String {
    format!("
  NOT EXISTS (SELECT 1 FROM attendance a WHERE a.enrollment_id = e.id AND NOT {})
  AND NOT EXISTS (SELECT 1 FROM absence_notices n WHERE n.class_id = e.class_id AND n.member_no = e.member_no AND NOT {})",
        window("e.class_id", "a.session_date"), window("n.class_id", "n.session_date"))
}
fn bucket_where(part: &str) -> String {
    match part {
        "attendance" => format!("e.class_id = ?3 AND substr(a.session_date, 1, 7) = ?4 AND a.id <= ?5 AND {}", window("e.class_id", "a.session_date")),
        "notices" => format!("n.class_id = ?3 AND substr(n.session_date, 1, 7) = ?4 AND n.id <= ?5 AND {}", window("n.class_id", "n.session_date")),
        _ => format!("e.class_id = ?3 AND e.id <= ?4 AND e.status = 'inactive' AND {} AND {}", window("e.class_id", "substr(e.created_at, 1, 10)"), enr_clear()),
    }
}
fn bucket_from(part: &str) -> &'static str {
    match part { "attendance" => "attendance a JOIN enrollments e ON e.id = a.enrollment_id", "notices" => "absence_notices n", _ => "enrollments e" }
}
fn fp_sql(part: &str) -> String {
    let (row, ord) = match part {
        "attendance" => ("a.id || ':' || a.row_version || ':' || COALESCE(a.status, '') || ':' || COALESCE(a.recorded_at, '') || ':' || COALESCE(a.recorded_by, '') || ':' || a.round_no || ':' || a.session_date", "a.id"),
        "notices" => ("n.id || ':' || n.member_no || ':' || n.session_date || ':' || COALESCE(n.submitted_at, '') || ':' || COALESCE(n.method, '')", "n.id"),
        _ => ("e.id || ':' || e.member_no || ':' || e.status || ':' || COALESCE(e.created_at, '')", "e.id"),
    };
    format!("SELECT COALESCE(group_concat(f, ','), '') AS fp FROM (SELECT {row} AS f FROM {} WHERE {} ORDER BY {ord})", bucket_from(part), bucket_where(part))
}
fn delete_sql(part: &str) -> String {
    let (table, id) = match part { "attendance" => ("attendance", "a.id"), "notices" => ("absence_notices", "n.id"), _ => ("enrollments", "e.id") };
    format!("DELETE FROM {table} WHERE id IN (SELECT {id} FROM {} WHERE {})", bucket_from(part), bucket_where(part))
}

/// 묶음 하나(서버 내부 — rows·maxIds 포함)
#[derive(Clone, Debug)]
pub struct Bucket { pub key: String, pub class_id: Value, pub month: Value, pub kind: String, pub counts: Value, pub hash: String, pub rows: Value, pub max_ids: Map<String, Value> }

/// computeBuckets(db, keepFrom, today)
pub async fn compute_buckets(db: &D1, keep_from: &str, today: &str) -> std::result::Result<Vec<Bucket>, crate::common::DbErr> {
    let b2 = [json!(keep_from), json!(today)];
    let att = db.all(&format!("
    SELECT e.class_id, e.member_no, a.round_no, a.session_date, a.status, a.recorded_at, a.recorded_by, a.id
      FROM attendance a JOIN enrollments e ON e.id = a.enrollment_id
     WHERE {}
     ORDER BY e.class_id, a.session_date, e.member_no, a.round_no, a.id", window("e.class_id", "a.session_date")), &b2).await?;
    let notices = db.all(&format!("
    SELECT n.class_id, n.member_no, n.session_date, n.submitted_at, n.method, n.id
      FROM absence_notices n
     WHERE {}
     ORDER BY n.class_id, n.session_date, n.member_no", window("n.class_id", "n.session_date")), &b2).await?;
    let enr = db.all(&format!("
    SELECT e.class_id, e.member_no, e.status, e.created_at, e.id
      FROM enrollments e
     WHERE e.status = 'inactive' AND {} AND {}
     ORDER BY e.class_id, e.member_no", window("e.class_id", "substr(e.created_at, 1, 10)"), enr_clear()), &b2).await?;
    // key → (classId, month, kind, att, notices, rows, maxIds) — 넣은 순서 유지
    struct B { key: String, class_id: Value, month: Value, dated: bool, att: Vec<Value>, nt: Vec<Value>, rows: Vec<Value>, max: Map<String, Value> }
    let mut map: Vec<B> = vec![];
    fn slot<'a>(map: &'a mut Vec<B>, key: String, class_id: Value, month: Value, dated: bool) -> &'a mut B {
        if let Some(i) = map.iter().position(|b| b.key == key) { return &mut map[i]; }
        let mut max = Map::new();
        if dated { max.insert("attendance".into(), json!(0)); max.insert("notices".into(), json!(0)); } else { max.insert("enrollments".into(), json!(0)); }
        map.push(B { key, class_id, month, dated, att: vec![], nt: vec![], rows: vec![], max });
        map.last_mut().unwrap()
    }
    let bump = |m: &mut Map<String, Value>, k: &str, id: f64| { let cur = m.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0); let n = cur.max(id); m.insert(k.into(), if n == n.trunc() { json!(n as i64) } else { json!(n) }); };
    let month_of = |r: &Value| -> String { String::from_utf16_lossy(&crate::common::js_string(&r.v("session_date")).encode_utf16().take(7).collect::<Vec<_>>()) };
    for r in &att {
        let m = month_of(r);
        let b = slot(&mut map, format!("{}|{}", crate::common::js_string(&r.v("class_id")), m), r.v("class_id"), json!(m), true);
        b.att.push(json!({ "memberNo": r.v("member_no"), "roundNo": r.v("round_no"), "sessionDate": r.v("session_date"), "status": r.v("status"), "recordedAt": r.v("recorded_at"), "recordedBy": r.v("recorded_by") }));
        bump(&mut b.max, "attendance", r.n("id"));
    }
    for r in &notices {
        let m = month_of(r);
        let b = slot(&mut map, format!("{}|{}", crate::common::js_string(&r.v("class_id")), m), r.v("class_id"), json!(m), true);
        b.nt.push(json!({ "memberNo": r.v("member_no"), "sessionDate": r.v("session_date"), "submittedAt": r.v("submitted_at"), "method": r.v("method") }));
        bump(&mut b.max, "notices", r.n("id"));
    }
    for r in &enr {
        let b = slot(&mut map, format!("{}|{ENR}", crate::common::js_string(&r.v("class_id"))), r.v("class_id"), Value::Null, false);
        b.rows.push(json!({ "memberNo": r.v("member_no"), "status": r.v("status"), "createdAt": r.v("created_at") }));
        bump(&mut b.max, "enrollments", r.n("id"));
    }
    map.sort_by(|x, y| ucmp(&x.key, &y.key));
    let mut out = Vec::with_capacity(map.len());
    for b in map {
        out.push(if b.dated {
            let hash = sha256_hex(&format!("{}\n{}", rows_text(&b.att), rows_text(&b.nt))).await;
            Bucket { key: b.key, class_id: b.class_id, month: b.month, kind: "dated".into(),
                counts: json!({ "attendance": b.att.len(), "notices": b.nt.len() }),
                hash,
                rows: json!({ "attendance": b.att, "notices": b.nt }), max_ids: b.max }
        } else {
            let hash = sha256_hex(&rows_text(&b.rows)).await;
            Bucket { key: b.key, class_id: b.class_id, month: Value::Null, kind: ENR.into(),
                counts: json!({ "enrollmentsInactive": b.rows.len() }), hash,
                rows: json!({ "enrollments": b.rows }), max_ids: b.max }
        });
    }
    Ok(out)
}

pub async fn terms_hash_of(cal: &Value) -> String { sha256_hex(&stringify(cal)).await }

/// unackedTouches(db)
pub struct Touches { all: bool, keys: Vec<String>, classes: Vec<String> }
impl Touches {
    fn touches(&self, key: &str, class_id: &str) -> bool { self.all || self.keys.iter().any(|k| k == key) || self.classes.iter().any(|c| c == class_id) }
}
pub async fn unacked_touches(db: &D1) -> std::result::Result<Touches, crate::common::DbErr> {
    let st = db.one("SELECT last_ack_seq FROM pc_sync_state WHERE id = 1", &[]).await?;
    let seq = st.as_ref().map(|s| if s.t("last_ack_seq") { s.n("last_ack_seq") } else { 0.0 }).unwrap_or(0.0);
    let rows = db.all("SELECT kind, key FROM pc_outbox WHERE seq > ?1", &[if seq == seq.trunc() { json!(seq as i64) } else { json!(seq) }]).await?;
    let mut t = Touches { all: false, keys: vec![], classes: vec![] };
    for r in rows {
        let kind = r.s("kind");
        let p: Vec<String> = r.s("key").split('|').map(String::from).collect();
        if kind == "terms.put" { t.all = true; continue; }
        if kind.starts_with("attendance.") && p.len() == 3 { t.keys.push(format!("{}|{}", p[0], String::from_utf16_lossy(&p[2].encode_utf16().take(7).collect::<Vec<_>>()))); continue; }
        if kind.starts_with("roster.") && p.len() == 2 { t.keys.push(format!("{}|{ENR}", p[0])); continue; }
        if kind.starts_with("class.") { t.classes.push(p[0].clone()); continue; }
    }
    Ok(t)
}
async fn ending_class_set(db: &D1) -> std::result::Result<Vec<String>, crate::common::DbErr> {
    Ok(db.all("SELECT class_id FROM class_handover", &[]).await?.iter().map(|r| crate::common::js_string(&r.v("class_id"))).collect())
}

struct Snap { terms_hash: String, win: Value, buckets: Vec<Bucket>, not_started: Vec<Value> }
async fn snapshot(db: &D1, today: &str) -> R<std::result::Result<Snap, (u16, String, String)>> {
    let (available, cal) = read_term_calendar(db).await;
    if !available { return Ok(Err((409, "NO_TERM".into(), "서버에 학사일정 표가 아직 없습니다(이행 전). 정리하지 않습니다.".into()))); }
    let terms = cal.get("terms").and_then(|t| t.as_array()).cloned().unwrap_or_default();
    let win = match institution_window(&terms, today) { Ok(w) => w, Err((c, e)) => return Ok(Err((409, c, e))) };
    let terms_hash = terms_hash_of(&cal).await;
    let not_started: Vec<Value> = cal.get("classOverrides").and_then(|o| o.as_object()).map(|m| m.iter().filter(|(_, o)| o.s("start").as_str() > today).map(|(k, _)| json!(k)).collect()).unwrap_or_default();
    let buckets = compute_buckets(db, &win.s("keepFrom"), today).await?;
    Ok(Ok(Snap { terms_hash, win, buckets, not_started }))
}
fn summarize(counts: &[&Value], class_ids: &[String]) -> Value {
    let mut s = Map::new();
    for k in ["attendance", "notices", "enrollmentsInactive"] { s.insert(k.into(), json!(0)); }
    s.insert("buckets".into(), json!(counts.len()));
    let mut cls: Vec<&String> = vec![]; for c in class_ids { if !cls.contains(&c) { cls.push(c); } }
    s.insert("classes".into(), json!(cls.len()));
    for c in counts { if let Some(m) = c.as_object() { for (k, v) in m {
        let cur = s.get(k).map(|x| crate::common::js_number(Some(x))).unwrap_or(f64::NAN);
        let n = cur + crate::common::js_number(Some(v));
        s.insert(k.clone(), if n.is_nan() { Value::Null } else if n == n.trunc() { json!(n as i64) } else { json!(n) });
    } } }
    Value::Object(s)
}
fn public_bucket(b: &Bucket) -> Value { json!({ "key": b.key, "classId": b.class_id, "month": b.month, "kind": b.kind, "counts": b.counts, "hash": b.hash }) }
fn same_counts(a: &Value, b: &Value) -> bool {
    let mut keys: Vec<String> = vec![];
    for x in [a, b] { if let Some(m) = x.as_object() { for k in m.keys() { if !keys.contains(k) { keys.push(k.clone()); } } } }
    keys.iter().all(|k| {
        let na = match a.get(k) { None | Some(Value::Null) => -1.0, v => crate::common::js_number(v) };
        let nb = match b.get(k) { None | Some(Value::Null) => -2.0, v => crate::common::js_number(v) };
        na == nb
    })
}
fn bkey(b: &Value) -> String { b.s("key") }

pub async fn route(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Option<Result<Response>> {
    let get = *method == Method::Get || *method == Method::Head;
    let post = *method == Method::Post;
    let r: H = match path {
        "/api/pc/retention/propose" if post => propose(req, ctx).await,
        "/api/pc/retention/proposal" if get => propose(req, ctx).await,
        "/api/pc/retention/slice" if get => slice(req, ctx).await,
        "/api/pc/retention/commit" if post => commit(req, ctx).await,
        _ => return None,
    };
    Some(crate::core::router::finish(r))
}

macro_rules! gate { ($req:expr, $ctx:expr) => {
    match crate::domain::pcsync::pc_gate($ctx, $req, &["pc"], false).await { Ok(g) => g, Err(out) => return out }
} }

async fn propose(req: &mut Request, ctx: &Ctx) -> H {
    let g = gate!(req, ctx);
    let db = &g.db;
    let today = time::kst_today();
    let s = match snapshot(db, &today).await? { Ok(s) => s, Err((st, c, e)) => return err(st, &c, &e, None) };
    let (touched, ending) = match async { Ok::<_, crate::common::DbErr>((unacked_touches(db).await?, ending_class_set(db).await?)) }.await {
        Ok(x) => x, Err(e) => { worker::console_error!("retention: 동기화 표 읽기 실패: {}", e.0); return err(503, "PC_TABLES_MISSING", "PC 동기화 표를 읽지 못했습니다(이행 전?).", None); }
    };
    let (mut un, mut en) = (vec![], vec![]);
    let mut buckets: Vec<&Bucket> = vec![];
    for b in &s.buckets {
        let cid = crate::common::js_string(&b.class_id);
        if ending.contains(&cid) { en.push(json!(b.key)); continue; }
        if touched.touches(&b.key, &cid) { un.push(json!(b.key)); continue; }
        buckets.push(b);
    }
    let skipped = json!({ "unacked": un, "ending": en, "notStarted": s.not_started });
    let window = json!({ "keepFrom": s.win.v("keepFrom"), "asOf": today, "phase": s.win.v("phase"), "term": s.win.v("term") });
    let sum = summarize(&buckets.iter().map(|b| &b.counts).collect::<Vec<_>>(), &buckets.iter().map(|b| crate::common::js_string(&b.class_id)).collect::<Vec<_>>());
    if buckets.is_empty() {
        return ok_ns(json!({ "ok": true, "proposalId": null, "termsHash": s.terms_hash, "window": window, "expiresAt": null, "buckets": [], "summary": sum, "skipped": skipped }), 200);
    }
    let proposal_id = crate::domain::pc_outbox::new_op_id();
    let expires_at = time::iso(time::now_ms() + proposal_ttl_ms());
    let pubs: Vec<Value> = buckets.iter().map(|b| public_bucket(b)).collect();
    let r = async {
        db.batch(vec![
            db.stmt("DELETE FROM retention_proposals WHERE expires_at < ?1", &[json!(time::iso(time::now_ms() - 7.0 * 86400e3))])?,
            db.stmt("INSERT INTO retention_proposals (proposal_id, terms_hash, keep_from, as_of, buckets, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                &[json!(proposal_id), json!(s.terms_hash), s.win.v("keepFrom"), json!(today), json!(stringify(&Value::Array(pubs.clone()))), json!(expires_at)])?,
        ]).await
    }.await;
    if let Err(e) = r {
        worker::console_error!("retention_proposals 쓰기 실패(이행 전?): {}", e.0);
        return err(503, "PC_TABLES_MISSING", "이 기관 DB 에 정리 제안 표가 아직 없습니다(migrate-d1-retention.sql). 담당자에게 알려 주십시오.", None);
    }
    ok_ns(json!({ "ok": true, "proposalId": proposal_id, "termsHash": s.terms_hash, "window": window, "expiresAt": expires_at, "buckets": pubs, "summary": sum, "skipped": skipped }), 200)
}

async fn load_proposal(db: &D1, id: &str) -> std::result::Result<Option<Value>, crate::common::DbErr> {
    let Some(mut p) = db.one("SELECT proposal_id, terms_hash, keep_from, as_of, buckets, created_at, expires_at, committed_run_id FROM retention_proposals WHERE proposal_id = ?1", &[json!(id)]).await? else { return Ok(None) };
    let b = serde_json::from_str::<Value>(&p.s("buckets")).ok().filter(|v| crate::common::truthy(v)).unwrap_or(json!([]));
    p.as_object_mut().unwrap().insert("buckets".into(), b);
    Ok(Some(p))
}

async fn slice(req: &mut Request, ctx: &Ctx) -> H {
    let g = gate!(req, ctx);
    let pid = query(req, "proposalId").unwrap_or_default().trim().to_string();
    let key = query(req, "key").unwrap_or_default().trim().to_string();
    if pid.is_empty() || key.is_empty() { return err(400, "BAD_QUERY", "proposalId 와 key 가 필요합니다.", None); }
    let Some(p) = load_proposal(&g.db, &pid).await? else { return err(409, "RETENTION_STALE", "제안이 없거나 지워졌습니다. 제안을 다시 받으십시오.", Some(json!({ "reason": "unknown" }))) };
    if !p.v("buckets").as_array().map(|a| a.iter().any(|b| bkey(b) == key)).unwrap_or(false) { return err(404, "BUCKET_NONE", "그 제안에 없는 묶음입니다.", None); }
    let today = time::kst_today();
    let s = match snapshot(&g.db, &today).await? { Ok(s) => s, Err((st, c, e)) => return err(st, &c, &e, None) };
    let b = s.buckets.iter().find(|x| x.key == key);
    ok_ns(json!({ "ok": true, "proposalId": pid, "key": key, "counts": b.map(|b| b.counts.clone()).unwrap_or(json!({})),
        "hash": b.map(|b| json!(b.hash)).unwrap_or(Value::Null), "rows": b.map(|b| b.rows.clone()).unwrap_or(json!({})) }), 200)
}

fn nz(a: &Value, k1: &str, k2: &str) -> Value { match a.get(k1) { Some(v) if !v.is_null() => v.clone(), _ => a.get(k2).cloned().unwrap_or(Value::Null) } }

async fn commit(req: &mut Request, ctx: &Ctx) -> H {
    let g = gate!(req, ctx);
    let db = &g.db;
    let body = match ctx.body_json(req).await { Ok(b) if b.is_object() => b, _ => return err(400, "BAD_JSON", "JSON 본문을 읽을 수 없습니다.", None) };
    let pidv = nz(&body, "proposalId", "proposal_id");
    let pid = if pidv.is_null() { String::new() } else { crate::common::js_string(&pidv) }.trim().to_string();
    let hashes = body.v("hashes");
    let backup_raw = nz(&body, "backupAt", "backup_at");
    if pid.is_empty() || !hashes.is_object() { return err(400, "BAD_BODY", "proposalId 와 hashes({key:hash}) 가 필요합니다.", None); }
    let p = match load_proposal(db, &pid).await { Ok(p) => p, Err(e) => { worker::console_error!("retention_proposals 읽기 실패(이행 전?): {}", e.0); return err(503, "PC_TABLES_MISSING", "정리 제안 표가 없습니다(migrate-d1-retention.sql).", None); } };
    let Some(p) = p else { return err(409, "RETENTION_STALE", "제안이 없거나 지워졌습니다. 제안을 다시 받으십시오.", Some(json!({ "reason": "unknown" }))) };
    if p.t("committed_run_id") {
        let run = db.one("SELECT run_id, counts, backup_at, committed_at FROM retention_runs WHERE run_id = ?1", &[p.v("committed_run_id")]).await?;
        let deleted = run.as_ref().and_then(|r| serde_json::from_str::<Value>(&r.s("counts")).ok()).unwrap_or(json!({}));
        let d = if crate::common::truthy(&deleted.v("deleted")) { deleted.v("deleted") } else { deleted };
        return ok_ns(json!({ "ok": true, "runId": p.v("committed_run_id"), "replay": true, "deleted": d, "committedAt": run.as_ref().filter(|r| r.t("committed_at")).map(|r| r.v("committed_at")).unwrap_or(Value::Null) }), 200);
    }
    let now = time::now_ms();
    if time::parse_ms(&p.s("expires_at")) <= now { return err(409, "RETENTION_STALE", "제안이 만료됐습니다. 제안을 다시 받으십시오.", Some(json!({ "reason": "expired", "expiresAt": p.v("expires_at") }))); }
    let today = time::kst_today();
    let s = match snapshot(db, &today).await? { Ok(s) => s, Err((st, c, e)) => return err(st, &c, &e, None) };
    if s.terms_hash != p.s("terms_hash") { return err(409, "TERMS_CHANGED", "제안 뒤 학사일정이 바뀌었습니다. 제안을 다시 받으십시오.", Some(json!({ "termsHash": s.terms_hash }))); }
    if s.win.v("keepFrom") != p.v("keep_from") { return err(409, "RETENTION_STALE", "제안 뒤 보관 창이 바뀌었습니다(날짜가 넘어감). 제안을 다시 받으십시오.", Some(json!({ "reason": "window-moved", "keepFrom": s.win.v("keepFrom") }))); }
    let backup_ms = backup_raw.as_str().map(time::parse_ms).unwrap_or(f64::NAN);
    if backup_ms.is_nan() { return err(409, "BACKUP_STALE", "backupAt(백업 시각, ISO)이 없습니다. 정리 전에 PC 원본을 백업하십시오.", Some(json!({ "reason": "missing" }))); }
    if backup_ms < time::parse_ms(&p.s("created_at")) { return err(409, "BACKUP_STALE", "백업이 제안보다 오래됐습니다. 제안을 받은 뒤 백업하십시오.", Some(json!({ "reason": "before-proposal", "proposalAt": p.v("created_at") }))); }
    if backup_ms < now - BACKUP_MAX_AGE_MS { return err(409, "BACKUP_STALE", "백업이 24시간보다 오래됐습니다. 다시 백업하십시오.", Some(json!({ "reason": "too-old" }))); }
    if backup_ms > now + CLOCK_SKEW_MS { return err(409, "BACKUP_STALE", "백업 시각이 미래입니다(PC 시계 확인).", Some(json!({ "reason": "future" }))); }
    let (touched, ending) = match async { Ok::<_, crate::common::DbErr>((unacked_touches(db).await?, ending_class_set(db).await?)) }.await {
        Ok(x) => x, Err(e) => { worker::console_error!("retention: 동기화 표 읽기 실패: {}", e.0); return err(503, "PC_TABLES_MISSING", "PC 동기화 표를 읽지 못했습니다(이행 전?).", None); }
    };
    let pb: Vec<Value> = p.v("buckets").as_array().cloned().unwrap_or_default();
    let unacked: Vec<Value> = pb.iter().filter(|b| touched.touches(&bkey(b), &crate::common::js_string(&b.v("classId")))).map(|b| b.v("key")).collect();
    if !unacked.is_empty() { return err(409, "RETENTION_UNACKED", "원본 PC 가 아직 받지 않은(ack 안 된) 변경이 걸린 묶음이 있습니다. 받은편지함을 비운 뒤 제안을 다시 받으십시오.", Some(json!({ "buckets": unacked }))); }
    let ek: Vec<Value> = pb.iter().filter(|b| ending.contains(&crate::common::js_string(&b.v("classId")))).map(|b| b.v("key")).collect();
    if !ek.is_empty() { return err(409, "RETENTION_STALE", "종료 처리 중인 수업이 제안에 들어 있습니다. 이관이 끝난 뒤 제안을 다시 받으십시오.", Some(json!({ "reason": "class-ending", "buckets": ek }))); }
    let now_by = |k: &str| s.buckets.iter().find(|b| b.key == k);
    let mut mismatch = Map::new();
    for b in &pb {
        let k = bkey(b);
        let cur = now_by(&k);
        let sent = hashes.get(&k).cloned();
        let ok_now = cur.map(|c| c.hash == b.s("hash") && same_counts(&c.counts, &b.v("counts"))).unwrap_or(false);
        let ok_sent = sent.as_ref().and_then(|v| v.as_str()).map(|x| x == b.s("hash")).unwrap_or(false);
        if !ok_now || !ok_sent {
            mismatch.insert(k, json!({ "server": cur.map(|c| json!({ "counts": c.counts, "hash": c.hash })).unwrap_or(Value::Null),
                "proposal": { "counts": b.v("counts"), "hash": b.v("hash") }, "sent": sent.filter(|v| !v.is_null()).unwrap_or(Value::Null) }));
        }
    }
    if !mismatch.is_empty() { return err(409, "RETENTION_MISMATCH", "원본 PC 와 서버의 묶음이 다릅니다. 아무것도 지우지 않았습니다. slice 로 원문을 받아 대조하십시오.", Some(json!({ "buckets": mismatch }))); }
    let keep_from = s.win.v("keepFrom");
    let run_id = crate::domain::pc_outbox::new_op_id();
    struct Part { part: &'static str, binds: Vec<Value>, fp: String }
    let mut parts: Vec<Part> = vec![];
    for b in &pb {
        let cur = now_by(&bkey(b)).unwrap();
        let mx = |k: &str| cur.max_ids.get(k).cloned().unwrap_or(json!(0));
        if b.s("kind") == "dated" {
            parts.push(Part { part: "attendance", binds: vec![keep_from.clone(), json!(today), b.v("classId"), b.v("month"), mx("attendance")], fp: String::new() });
            parts.push(Part { part: "notices", binds: vec![keep_from.clone(), json!(today), b.v("classId"), b.v("month"), mx("notices")], fp: String::new() });
        } else {
            parts.push(Part { part: "enrollments", binds: vec![keep_from.clone(), json!(today), b.v("classId"), mx("enrollments")], fp: String::new() });
        }
    }
    for x in parts.iter_mut() {
        let r = db.one(&fp_sql(x.part), &x.binds).await?;
        x.fp = r.map(|r| { let v = r.v("fp"); if v.is_null() { String::new() } else { crate::common::js_string(&v) } }).unwrap_or_default();
    }
    // 시험용 훅(운영에서는 없음)
    if let Ok(f) = js_sys::Reflect::get(&js_sys::global(), &"__TC_RETENTION_BEFORE_DELETE__".into()) {
        if let Ok(f) = wasm_bindgen::JsCast::dyn_into::<js_sys::Function>(f) {
            if let Ok(p) = f.call0(&wasm_bindgen::JsValue::UNDEFINED) { let _ = wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&p)).await; }
        }
    }
    let mut stmts = vec![];
    let (mut ia, mut inn, mut ie): (Vec<usize>, Vec<usize>, Vec<usize>) = (vec![], vec![], vec![]);
    for x in &parts {
        let n = x.binds.len();
        let mut b = x.binds.clone(); b.push(json!(pid)); b.push(json!(x.fp));
        stmts.push(db.stmt(&format!("
      INSERT INTO retention_proposals (proposal_id, terms_hash, keep_from, as_of, buckets, expires_at)
      SELECT ?{}, '', '', '', '', '' WHERE ({}) <> ?{}", n + 1, fp_sql(x.part), n + 2), &b)?);
    }
    for x in &parts {
        match x.part { "attendance" => ia.push(stmts.len()), "notices" => inn.push(stmts.len()), _ => ie.push(stmts.len()) }
        stmts.push(db.stmt(&delete_sql(x.part), &x.binds)?);
    }
    let inbox_idx = stmts.len();
    stmts.push(db.stmt("DELETE FROM pc_outbox WHERE acked_at IS NOT NULL AND acked_at < ?1", &[json!(time::iso(now - KEEP_DAYS as f64 * 86400e3))])?);
    let expected = summarize(&pb.iter().map(|b| b.get("counts").unwrap_or(&Value::Null)).collect::<Vec<_>>(), &pb.iter().map(|b| crate::common::js_string(&b.v("classId"))).collect::<Vec<_>>());
    let mut hm = Map::new(); for b in &pb { hm.insert(bkey(b), b.v("hash")); }
    let backup_iso = time::iso(backup_ms);
    stmts.push(db.stmt("INSERT INTO retention_runs (run_id, proposal_id, terms_hash, hashes, counts, backup_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        &[json!(run_id), json!(pid), p.v("terms_hash"), json!(stringify(&Value::Object(hm))), json!(stringify(&json!({ "expected": expected, "deleted": null }))), json!(backup_iso)])?);
    stmts.push(db.stmt("
      INSERT INTO retention_proposals (proposal_id, terms_hash, keep_from, as_of, buckets, expires_at, committed_run_id)
      SELECT ?1, '', '', '', '', '', NULL WHERE NOT EXISTS (SELECT 1 FROM retention_proposals WHERE proposal_id = ?1 AND committed_run_id IS NULL)", &[json!(pid)])?);
    stmts.push(db.stmt("UPDATE retention_proposals SET committed_run_id = ?2 WHERE proposal_id = ?1 AND committed_run_id IS NULL", &[json!(pid), json!(run_id)])?);
    stmts.push(db.stmt("UPDATE pc_sync_state SET last_backup_at = ?1 WHERE id = 1", &[json!(backup_iso)])?);
    let res = match db.batch(stmts).await { Ok(r) => r, Err(e) => {
        worker::console_error!("retention commit batch 실패: {}", e.0);
        return err(409, "RETENTION_STALE", "정리를 적용하지 못했습니다(재계산 뒤 행이 바뀌었거나 같은 제안이 동시에 처리됐습니다). 아무것도 지우지 않았습니다. 제안을 다시 받으십시오.", Some(json!({ "reason": "batch-failed" })));
    } };
    let ch = |i: usize| res.get(i).map(crate::common::changes).unwrap_or(0);
    let sum = |l: &[usize]| l.iter().map(|i| ch(*i)).sum::<i64>();
    let deleted = json!({ "attendance": sum(&ia), "notices": sum(&inn), "enrollmentsInactive": sum(&ie), "members": 0 });
    db.run("UPDATE retention_runs SET counts = ?2 WHERE run_id = ?1", &[json!(run_id), json!(stringify(&json!({ "expected": expected, "deleted": deleted })))]).await?;
    let drift: Vec<&str> = ["attendance", "notices", "enrollmentsInactive"].into_iter().filter(|k| deleted.v(k) != expected.v(k)).collect();
    audit(ctx, &format!("pc:{}", g.slug), "pc.retention-commit", Some(&g.slug), Some(&format!(
        "학기 정리 {run_id} (하한 {}) → 출결 {} · 결석계 {} · 퇴록 등록 {}{}", crate::common::js_string(&keep_from),
        deleted.v("attendance"), deleted.v("notices"), deleted.v("enrollmentsInactive"), if drift.is_empty() { String::new() } else { format!(" · 건수 어긋남 {}", drift.join(",")) }))).await;
    ok_ns(json!({ "ok": true, "runId": run_id, "replay": false, "deleted": deleted, "expected": expected, "purged": { "inbox": ch(inbox_idx) }, "window": { "keepFrom": keep_from, "asOf": today } }), 200)
}
