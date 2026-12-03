//! export.js — 동기화 키로 부르는 PC 내보내기(/api/export/*)와 하트비트(/api/sync/heartbeat).
//! 동기화 키 발급·폐기 라우트(registerSyncKeyRoutes)는 W2 domain::synckey 가 맡는다.
use crate::args;
use crate::common::{field, json_resp, no_store, query, time, Ctx, Fail, Row, D1};
use crate::core::router::finish;
use crate::core::{control, db::db_for};
use crate::domain::pc_outbox;
use serde_json::{json, Value};
use worker::{Method, Request, Response, Result};

type H = std::result::Result<Response, Fail>;
fn w(r: Result<Response>) -> H { r.map_err(|e| Fail::internal(e.to_string())) }
fn bad(st: u16, msg: impl Into<String>) -> H { w(json_resp(&json!({ "ok": false, "error": msg.into() }), st)) }

const DEFAULT_WINDOW_DAYS: f64 = 60.0;
fn max_rows() -> usize {
    let v = js_sys::Reflect::get(&js_sys::global(), &"__TC_EXPORT_MAX_ROWS__".into()).ok().and_then(|v| v.as_f64()).unwrap_or(0.0);
    if v > 0.0 { v as usize } else { 5000 }
}
const SINCE_ONLY_ID: f64 = 9007199254740991.0;
const MAX_TAIL: usize = 50000;
const MAX_KEYS: usize = 50000;

fn att_select(notice: bool, tail: bool) -> String {
    format!("
  SELECT a.id           AS id,
         e.member_no    AS member_no,
         e.class_id      AS class_id,
         c.name         AS class_name,
         a.round_no     AS round_no,
         a.session_date AS session_date,
         a.status       AS status,
         a.recorded_at  AS recorded_at,
         {} AS notice
    FROM attendance a
    JOIN enrollments e ON e.id = a.enrollment_id
    JOIN classes     c ON c.id = e.class_id{}
   WHERE {}
   ORDER BY a.recorded_at, a.id
   LIMIT ?2
", if notice { "CASE WHEN an.id IS NULL THEN '' ELSE '제출' END" } else { "''" },
        if notice { "
    LEFT JOIN absence_notices an
           ON an.class_id = e.class_id
          AND an.member_no = e.member_no
          AND an.session_date = a.session_date" } else { "" },
        if tail { "a.recorded_at = ?1 AND a.id > ?3" } else { "a.recorded_at > ?1 OR (a.recorded_at = ?1 AND a.id > ?3)" })
}
fn iv_select(tail: bool) -> String {
    format!("
  SELECT i.id           AS id,
         i.member_no    AS member_no,
         i.class_id     AS class_id,
         c.name         AS class_name,
         i.session_date AS session_date,
         i.action       AS action,
         i.recorded_at  AS recorded_at,
         i.updated_at   AS updated_at,
         i.deleted_at   AS deleted_at
    FROM absence_interventions i
    JOIN classes c ON c.id = i.class_id
   WHERE {}
   ORDER BY i.updated_at, i.id
   LIMIT ?2
", if tail { "i.updated_at = ?1 AND i.id > ?3" } else { "i.updated_at > ?1 OR (i.updated_at = ?1 AND i.id > ?3)" })
}
const SQL_ATT_KEYS: &str = "
  SELECT DISTINCT a.session_date AS d, c.name AS n, e.member_no AS m, e.class_id AS cid
    FROM attendance a
    JOIN enrollments e ON e.id = a.enrollment_id
    JOIN classes     c ON c.id = e.class_id
   WHERE a.session_date >= ?1 AND a.session_date <= ?2
   LIMIT ?3
";

struct Pos { cursor: bool, since: String, after_id: f64 }
fn read_position(req: &Request) -> std::result::Result<Pos, String> {
    let t = query(req, "cursor").unwrap_or_default().trim().to_string();
    if !t.is_empty() {
        let bad = || "cursor 는 <ISO-8601 시각>|<숫자> 형식이어야 합니다.".to_string();
        let Some(i) = t.rfind('|') else { return Err(bad()) };
        let (at, id) = (&t[..i], &t[i + 1..]);
        if at.is_empty() || id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) || time::parse_ms(at).is_nan() { return Err(bad()); }
        return Ok(Pos { cursor: true, since: time::iso(time::parse_ms(at)), after_id: id.parse().unwrap_or(0.0) });
    }
    let raw = query(req, "since").unwrap_or_default().trim().to_string();
    if !raw.is_empty() && time::parse_ms(&raw).is_nan() { return Err("since 는 ISO-8601 시각이어야 합니다(예: 2026-09-01T00:00:00Z).".into()); }
    let since = if raw.is_empty() { time::iso(time::now_ms() - DEFAULT_WINDOW_DAYS * 86_400_000.0) } else { time::iso(time::parse_ms(&raw)) };
    Ok(Pos { cursor: false, since, after_id: SINCE_ONLY_ID })
}
fn num(f: f64) -> Value { if f == f.trunc() && f.abs() < 9.1e15 { json!(f as i64) } else { json!(f) } }

struct Page { rows: Vec<Value>, truncated: bool, next: Value, next_cursor: Value }
async fn read_page<F, Fut>(mut run: F, pos: &Pos, at_key: &str) -> std::result::Result<Page, crate::common::DbErr>
where F: FnMut(bool, String, usize, Value) -> Fut, Fut: std::future::Future<Output = std::result::Result<Vec<Value>, crate::common::DbErr>> {
    let mr = max_rows();
    let mut rows = run(false, pos.since.clone(), mr, num(pos.after_id)).await?;
    let truncated = rows.len() >= mr;
    if truncated && !pos.cursor {
        let last = rows.last().cloned().unwrap();
        let tail = run(true, last.s(at_key), MAX_TAIL, last.v("id")).await?;
        rows.extend(tail);
    }
    let last = rows.last().cloned();
    Ok(Page {
        next: match &last { Some(l) => json!(l.s(at_key)), None => json!(pos.since) },
        next_cursor: match &last { Some(l) => json!(format!("{}|{}", l.s(at_key), crate::common::js_string(&l.v("id")))),
            None => if pos.cursor { json!(format!("{}|{}", pos.since, crate::common::num_to_string(pos.after_id))) } else { Value::Null } },
        rows, truncated,
    })
}

pub async fn route(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Option<Result<Response>> {
    let get = *method == Method::Get || *method == Method::Head;
    let r: H = match path {
        "/api/export/connection" if get => connection(req, ctx).await,
        "/api/export/attendance" if get => attendance(req, ctx).await,
        "/api/export/attendance-keys" if get => keys(req, ctx).await,
        "/api/export/interventions" if get => interventions(req, ctx).await,
        "/api/sync/heartbeat" if *method == Method::Post => heartbeat(req, ctx).await,
        _ => return None,
    };
    Some(finish(r))
}

async fn key_db(req: &Request, ctx: &Ctx) -> std::result::Result<(D1, i64, String), Fail> {
    let k = crate::domain::synckey::require_sync_key(ctx, req).await?;
    let d = db_for(ctx, Some(k.inst_id as f64), Some(&k.slug))?;
    Ok((d.db, d.inst_id, k.slug))
}

async fn connection(req: &mut Request, ctx: &Ctx) -> H {
    let (_, _, slug) = key_db(req, ctx).await?;
    w(no_store(json_resp(&json!({ "ok": true, "slug": slug }), 200)))
}

async fn attendance(req: &mut Request, ctx: &Ctx) -> H {
    let (db, _, _) = key_db(req, ctx).await?;
    let pos = match read_position(req) { Ok(p) => p, Err(e) => return bad(400, e) };
    let with_notice = std::cell::Cell::new(true);
    let dbr = &db;
    let page = read_page(|tail, at, limit, after| {
        let wn = &with_notice;
        async move {
            if wn.get() {
                match dbr.all(&att_select(true, tail), &[json!(at), json!(limit), after.clone()]).await {
                    Ok(r) => return Ok(r),
                    Err(e) => { worker::console_error!("출결 내보내기 — absence_notices 조인 실패, 결석계 없이 재시도: {}", e.0); wn.set(false); }
                }
            }
            dbr.all(&att_select(false, tail), &[json!(at), json!(limit), after]).await
        }
    }, &pos, "recorded_at").await;
    let page = match page { Ok(p) => p, Err(e) => { worker::console_error!("출결 내보내기 실패: {}", e.0); return bad(500, "출결을 읽지 못했습니다. 담당자에게 알려 주십시오."); } };
    let or_e = |r: &Value, k: &str| if r.t(k) { r.v(k) } else { json!("") };
    let rows: Vec<Value> = page.rows.iter().map(|r| json!({ "회원번호": r.v("member_no"), "수업ID": r.v("class_id"), "수업명": r.v("class_name"), "회차": r.v("round_no"),
        "날짜": or_e(r, "session_date"), "상태": or_e(r, "status"), "결석계": or_e(r, "notice"), "기록시각": or_e(r, "recorded_at") })).collect();
    w(no_store(json_resp(&json!({ "ok": true, "rows": rows, "since": pos.since, "truncated": page.truncated, "next": page.next, "nextCursor": page.next_cursor }), 200)))
}

async fn keys(req: &mut Request, ctx: &Ctx) -> H {
    let (db, _, _) = key_db(req, ctx).await?;
    let today = time::kst_today();
    let raw = query(req, "from").unwrap_or_default().trim().to_string();
    if !raw.is_empty() && !(raw.len() == 10 && raw.bytes().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == b'-' } else { c.is_ascii_digit() })) {
        return bad(400, "from 은 YYYY-MM-DD 여야 합니다.");
    }
    let from = if raw.is_empty() { time::iso(time::now_ms() + 9.0 * 3600e3 - DEFAULT_WINDOW_DAYS * 86_400_000.0)[..10].to_string() } else { raw };
    let r = async {
        let k = db.all(SQL_ATT_KEYS, args![from, today, MAX_KEYS + 1]).await?;
        let c = db.all("SELECT id, name FROM classes", &[]).await?;
        Ok::<_, crate::common::DbErr>((k, c))
    }.await;
    let (k, c) = match r { Ok(x) => x, Err(e) => { worker::console_error!("출결 키 내보내기 실패: {}", e.0); return bad(500, "출결 목록을 읽지 못했습니다."); } };
    let truncated = k.len() > MAX_KEYS;
    let mut names: Vec<Value> = vec![];
    for r in &c { let n = r.v("name"); if !names.contains(&n) { names.push(n); } }
    let ids: Vec<Value> = c.iter().map(|r| r.v("id")).collect();
    let keys: Vec<Value> = if truncated { vec![] } else { k.iter().map(|r| json!([r.v("d"), r.v("n"), r.v("m"), r.v("cid")])).collect() };
    w(no_store(json_resp(&json!({ "ok": true, "from": from, "to": today, "truncated": truncated, "classes": names, "classIds": ids, "keys": keys }), 200)))
}

async fn interventions(req: &mut Request, ctx: &Ctx) -> H {
    let (db, inst_id, _) = key_db(req, ctx).await?;
    let pos = match read_position(req) { Ok(p) => p, Err(e) => return bad(400, e) };
    let mode = match pc_outbox::read_mode_or_503(ctx, inst_id).await { Ok(m) => m.mode, Err(f) => return w(f.resp_ec()) };
    if mode == "pc" {
        return w(no_store(json_resp(&json!({ "ok": true, "rows": [], "since": pos.since, "truncated": false, "next": null, "nextCursor": null }), 200)));
    }
    let dbr = &db;
    let page = read_page(|tail, at, limit, after| async move { dbr.all(&iv_select(tail), &[json!(at), json!(limit), after]).await }, &pos, "updated_at").await;
    let page = match page { Ok(p) => p, Err(e) => { worker::console_error!("개입 기록 내보내기 실패: {}", e.0);
        return bad(500, "개입 기록을 읽지 못했습니다. 서버 이행(absence_interventions)이 끝났는지 확인해 주십시오."); } };
    let or_e = |r: &Value, k: &str| if r.t(k) { r.v(k) } else { json!("") };
    let rows: Vec<Value> = page.rows.iter().map(|r| json!({ "개입ID": r.v("id"), "회원번호": r.v("member_no"), "수업ID": r.v("class_id"), "수업명": r.v("class_name"),
        "결석일": r.v("session_date"), "조치": r.v("action"), "기록시각": or_e(r, "recorded_at"), "수정시각": or_e(r, "updated_at"), "삭제": if r.t("deleted_at") { "Y" } else { "" } })).collect();
    w(no_store(json_resp(&json!({ "ok": true, "rows": rows, "since": pos.since, "truncated": page.truncated, "next": page.next, "nextCursor": page.next_cursor }), 200)))
}

async fn heartbeat(req: &mut Request, ctx: &Ctx) -> H {
    let (db, _, _) = key_db(req, ctx).await?;
    let Ok(body) = ctx.body_json(req).await else { return bad(400, "JSON 본문을 읽을 수 없습니다.") };
    let at_raw = crate::common::s_or(Some(&field(&body, "at")));
    let at = if !at_raw.is_empty() && !time::parse_ms(&at_raw).is_nan() { time::iso(time::parse_ms(&at_raw)) } else { time::now_iso() };
    let rv = field(&body, "rows");
    let rn = if rv.is_null() && body.as_object().map(|m| !m.contains_key("rows")).unwrap_or(true) { f64::NAN } else { crate::common::js_number(Some(&rv)) };
    let rows = if rn.is_finite() { rn.trunc() as i64 } else { 0 };
    let ev = field(&body, "error");
    let error = if crate::common::truthy(&ev) { String::from_utf16_lossy(&crate::common::js_string(&ev).encode_utf16().take(500).collect::<Vec<_>>()) } else { String::new() };
    let au = field(&body, "자동발송");
    let patch = if au.is_object() {
        let lc = field(&au, "마지막점검");
        let last = if crate::common::truthy(&lc) && !time::parse_ms(&crate::common::js_string(&lc)).is_nan() { time::iso(time::parse_ms(&crate::common::js_string(&lc))) } else { at.clone() };
        let st = crate::common::js_number(au.as_object().unwrap().get("오늘보낸수"));
        let reason_txt = control::mask_digits(&crate::common::s_or(Some(&field(&au, "이유"))));
        let missed = crate::domain::pure::auto_missed::parse_missed_counts(Some(&au));
        Some(json!([if crate::common::truthy(&field(&au, "사용")) { 1 } else { 0 }, if crate::common::truthy(&field(&au, "로컬정지")) { 1 } else { 0 },
            last, if st.is_finite() { st.trunc() as i64 } else { 0 }, crate::domain::pure::auto_missed::compose_reason(&reason_txt, missed.as_ref(), 200)]))
    } else { None };
    if let Err(e) = db.run(&format!("
        INSERT INTO sync_status (id, last_at, \"rows\", error, updated_at) VALUES (1, ?1, ?2, ?3, {})
        ON CONFLICT(id) DO UPDATE SET
          last_at = excluded.last_at,
          \"rows\" = excluded.\"rows\",
          error = excluded.error,
          updated_at = excluded.updated_at
      ", pc_outbox::NOW), args![at, rows, error]).await {
        worker::console_error!("sync_status 기록 실패: {}", e.0);
        return bad(500, "동기화 상태를 기록하지 못했습니다.");
    }
    if let Some(p) = patch {
        let b: Vec<Value> = p.as_array().unwrap().clone();
        if let Err(e) = db.run(&format!("
          INSERT INTO auto_status (id, auto_on, local_stop, last_at, sent_today, reason, updated_at)
          VALUES (1, ?1, ?2, ?3, ?4, ?5, {})
          ON CONFLICT(id) DO UPDATE SET
            auto_on = excluded.auto_on, local_stop = excluded.local_stop,
            last_at = excluded.last_at, sent_today = excluded.sent_today,
            reason = excluded.reason, updated_at = excluded.updated_at
        ", pc_outbox::NOW), &b).await { worker::console_error!("auto_status 기록 실패(무시): {}", e.0); }
    }
    let cutoff = time::iso(time::now_ms() - 30.0 * 86400e3);
    if let Err(e) = db.run("DELETE FROM absence_interventions WHERE deleted_at IS NOT NULL AND deleted_at < ?1", args![cutoff]).await {
        worker::console_error!("개입 기록 정리 실패(무시): {}", e.0);
    }
    w(no_store(json_resp(&json!({ "ok": true }), 200)))
}
