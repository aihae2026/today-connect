//! codes.js — 강사 코드 발급·폐기(관리자) · 공개 코드 세션(코드 → 수업 출입증) · 검증.
use crate::args;
use crate::common::{header, json_resp, match_path, no_store, param, time, Ctx, Fail, Row, D1, R};
use crate::core::router::finish;
use crate::core::{auth, control, db::db_for, tenant};
use serde_json::{json, Value};
use worker::{Method, Request, Response, Result};

type H = std::result::Result<Response, Fail>;
fn w(r: Result<Response>) -> H { r.map_err(|e| Fail::internal(e.to_string())) }
fn bad(st: u16, msg: impl Into<String>) -> H { w(json_resp(&json!({ "ok": false, "error": msg.into() }), st)) }

fn code_ok(s: &str) -> bool { s.len() == 6 && s.bytes().all(|c| c.is_ascii_digit()) }

fn random_code() -> String {
    let mut b = [0u8; 4];
    let g = js_sys::global();
    let crypto = js_sys::Reflect::get(&g, &"crypto".into()).unwrap();
    let arr = js_sys::Uint32Array::new_with_length(1);
    let f: js_sys::Function = js_sys::Reflect::get(&crypto, &"getRandomValues".into()).unwrap().into();
    let _ = f.call1(&crypto, &arr);
    let n = arr.get_index(0);
    b.copy_from_slice(&n.to_le_bytes());
    (100000 + (n % 900000)).to_string()
}

async fn read_json(ctx: &Ctx, req: &mut Request) -> R<Value> {
    ctx.body_json(req).await.map_err(|_| Fail::new(400, "JSON 본문을 읽을 수 없습니다."))
}
fn bs(b: &Value, k: &str) -> String { crate::common::s_or(b.as_object().and_then(|m| m.get(k))) }

async fn list_codes(db: &D1) -> R<Vec<Value>> {
    let rows = db.all("
    SELECT c.id AS class_id, c.name AS class_name, c.day, c.time, c.tch,
           ic.code, ic.issued_at, ic.exp
      FROM classes c
      LEFT JOIN instructor_codes ic ON ic.class_id = c.id
     ORDER BY c.day, c.time, c.name
  ", &[]).await?;
    let today = time::kst_today();
    Ok(rows.into_iter().map(|r| json!({
        "classId": r.v("class_id"), "className": r.v("class_name"), "day": r.v("day"), "time": r.v("time"), "tch": r.v("tch"),
        "code": if r.t("code") { r.v("code") } else { Value::Null },
        /* issued_at 은 저장 시각(밀리초) — 목록·화면은 앞 10자(날짜)만(JS 판과 같다) */
        "issuedAt": if r.t("issued_at") { json!(crate::common::js_string(&r.v("issued_at")).chars().take(10).collect::<String>()) } else { Value::Null },
        "exp": if r.t("exp") { r.v("exp") } else { Value::Null },
        "expired": r.t("exp") && r.s("exp") < today,
    })).collect())
}

pub const LIMIT_PER_IP: f64 = 8.0;
pub const LIMIT_PER_CLASS: f64 = 20.0;
pub const LIMIT_PER_INST: f64 = 60.0;
fn minutes_ago(n: f64) -> String { time::iso(time::now_ms() - n * 60000.0) }

/// gateAttempts(db, ip, classId)
pub async fn gate_attempts(db: &D1, ip: &str, class_id: &str) -> R<()> {
    let r = db.one("
      SELECT SUM(CASE WHEN ok = 0 AND at > ?3 AND ip = ?1       THEN 1 ELSE 0 END) AS by_ip,
             SUM(CASE WHEN ok = 0 AND at > ?3 AND class_id = ?2 THEN 1 ELSE 0 END) AS by_class,
             SUM(CASE WHEN ok = 0 AND at > ?3                   THEN 1 ELSE 0 END) AS by_inst,
             SUM(CASE WHEN ok = 1 AND at > ?4 AND ip = ?1       THEN 1 ELSE 0 END) AS ok_ip
        FROM code_attempts
    ", args![ip, class_id, minutes_ago(10.0), minutes_ago(60.0)]).await;
    match r {
        Err(e) => {
            worker::console_error!("code_attempts 조회 실패 — 테이블이 없을 수 있습니다: {}", e.0);
            Err(Fail::new(503, "출석부 코드 확인 준비가 끝나지 않았습니다. 담당자에게 알려 주십시오."))
        }
        Ok(r) => {
            let n = |k: &str| { let v = r.n(k); if v.is_nan() { 0.0 } else { v } };
            if n("by_ip") >= LIMIT_PER_IP || n("by_class") >= LIMIT_PER_CLASS {
                return Err(Fail::new(429, "시도가 많습니다. 10분 뒤에 다시 시도해 주세요."));
            }
            if n("by_inst") >= LIMIT_PER_INST && n("ok_ip") == 0.0 {
                return Err(Fail::new(429, "지금 이 기관에서 코드 확인이 일시적으로 막혀 있습니다. 10분 뒤에 다시 시도해 주세요."));
            }
            Ok(())
        }
    }
}

async fn note_attempt(db: &D1, ip: &str, class_id: &str, ok: bool) {
    let r = async {
        db.batch(vec![
            db.stmt("INSERT INTO code_attempts (ip, class_id, at, ok) VALUES (?1, ?2, ?3, ?4)", args![ip, class_id, time::now_iso(), if ok { 1 } else { 0 }])?,
            db.stmt("DELETE FROM code_attempts WHERE at < ?1", args![minutes_ago(60.0)])?,
        ]).await
    }.await;
    if let Err(e) = r { worker::console_error!("code_attempts 기록 실패: {}", e.0); }
}

pub async fn route(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Option<Result<Response>> {
    let get = *method == Method::Get || *method == Method::Head;
    let r: H = if path == "/api/instructor-codes" && get {
        list(req, ctx).await
    } else if path == "/api/instructor-codes" && *method == Method::Put {
        issue(req, ctx).await
    } else if *method == Method::Delete && let Some(ps) = match_path("/api/instructor-codes/:classId", path) {
        revoke(req, ctx, param(&ps, "classId")).await
    } else if *method == Method::Post && let Some(ps) = match_path("/api/public/:slug/instructor-codes/session", path) {
        session(req, ctx, param(&ps, "slug")).await
    } else if *method == Method::Post && path == "/api/instructor-codes/session" {
        bad(404, "기관 주소가 필요합니다. /<기관주소> 로 접속해 주세요.")
    } else if *method == Method::Post && path == "/api/instructor-codes/verify" {
        verify(req, ctx).await
    } else {
        return None;
    };
    Some(finish(r))
}

async fn admin_db(req: &mut Request, ctx: &Ctx) -> R<D1> {
    let u = auth::require_admin(ctx, req).await?;
    let t = auth::require_inst_u(ctx, &u)?;
    Ok(db_for(ctx, Some(t.inst_id as f64), Some(&t.slug))?.db)
}

async fn list(req: &mut Request, ctx: &Ctx) -> H {
    let db = admin_db(req, ctx).await?;
    w(no_store(json_resp(&json!({ "ok": true, "codes": list_codes(&db).await? }), 200)))
}

async fn issue(req: &mut Request, ctx: &Ctx) -> H {
    let db = admin_db(req, ctx).await?;
    let b = read_json(ctx, req).await?;
    let class_id = bs(&b, "classId");
    if class_id.is_empty() { return bad(400, "필수 항목 누락: classId"); }
    if db.one("SELECT id, name FROM classes WHERE id = ?1 LIMIT 1", args![class_id]).await?.is_none() {
        return bad(404, "해당 classId 의 수업이 없습니다.");
    }
    let exp_raw = bs(&b, "exp");
    let exp: Option<String> = if exp_raw.is_empty() { None } else { Some(String::from_utf16_lossy(&exp_raw.encode_utf16().take(10).collect::<Vec<_>>())) };
    if let Some(e) = &exp {
        let ok = e.len() == 10 && e.bytes().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == b'-' } else { c.is_ascii_digit() });
        if !ok { return bad(400, "유효기간은 YYYY-MM-DD 형식이어야 합니다."); }
        if *e < time::kst_today() { return bad(400, format!("유효기간이 이미 지난 날짜입니다({e}). 오늘 이후로 정해 주십시오.")); }
    }
    let cv = b.as_object().and_then(|m| m.get("code")).cloned().unwrap_or(Value::Null);
    let mut code: Option<String> = match &cv { Value::Null => None, Value::String(s) if s.is_empty() => None, x => Some(crate::common::js_string(x).trim().to_string()) };
    if let Some(c) = &code { if !code_ok(c) { return bad(400, "코드는 숫자 6자리로 입력해 주십시오."); } }
    if code.is_none() {
        for _ in 0..20 {
            let cand = random_code();
            if db.one("SELECT 1 FROM instructor_codes WHERE code = ?1 AND class_id <> ?2 LIMIT 1", args![cand, class_id]).await?.is_none() { code = Some(cand); break; }
        }
        if code.is_none() { return bad(500, "코드를 만들지 못했습니다. 다시 시도해 주십시오."); }
    } else if let Some(t) = db.one("
        SELECT c.name FROM instructor_codes ic
          JOIN classes c ON c.id = ic.class_id
         WHERE ic.code = ?1 AND ic.class_id <> ?2 LIMIT 1
      ", args![code, class_id]).await? {
        return bad(409, format!("이미 \"{}\" 이 쓰는 코드입니다. 다른 숫자를 넣어 주십시오.", crate::common::js_string(&t.v("name"))));
    }
    /* 2026-11-04 issued_at = 저장 시각(KST 밀리초) — 같은 코드 재저장도 출입증 세대가 바뀐다(auth.rs code_gen_message). */
    let prev = db.one("SELECT issued_at FROM instructor_codes WHERE class_id = ?1 LIMIT 1", args![class_id]).await?;
    let prev_at = prev.map(|r| if r.t("issued_at") { crate::common::js_string(&r.v("issued_at")) } else { String::new() }).unwrap_or_default();
    db.run("
      INSERT INTO instructor_codes (class_id, code, issued_at, exp) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(class_id) DO UPDATE SET code = excluded.code, issued_at = excluded.issued_at, exp = excluded.exp
    ", args![class_id, code, next_issued_at(&prev_at), exp]).await?;
    w(json_resp(&json!({ "ok": true, "code": code, "codes": list_codes(&db).await? }), 200))
}

/// nextIssuedAt — JS 판(codes.js)과 같다. KST 밀리초 시각, 같은 밀리초면 직전 값 +1ms.
fn next_issued_at(prev: &str) -> String {
    let mut ms = time::now_ms();
    let pm = if prev.chars().count() > 10 { time::parse_ms(prev) } else { f64::NAN };
    if pm.is_finite() && pm >= ms { ms = pm + 1.0; }
    time::iso(ms + 9.0 * 3600e3).replace('Z', "+09:00")
}

async fn revoke(req: &mut Request, ctx: &Ctx, class_id: &str) -> H {
    let db = admin_db(req, ctx).await?;
    db.run("DELETE FROM instructor_codes WHERE class_id = ?1", args![class_id]).await?;
    w(json_resp(&json!({ "ok": true, "codes": list_codes(&db).await? }), 200))
}

async fn session(req: &mut Request, ctx: &Ctx, slug: &str) -> H {
    let cf = header(req, "CF-Connecting-IP");
    let rl_ip = if cf.is_empty() { "unknown".to_string() } else { cf.clone() };
    if ctx.binding("CODE_RL_IP").is_some() {
        if ctx.rate_limit("CODE_RL_IP", &format!("code:{slug}:{rl_ip}")).await == Some(false) {
            return bad(429, "요청이 너무 잦습니다. 잠시 뒤에 다시 시도해 주세요.");
        }
    }
    let t = tenant::tenant_from_slug(ctx, slug, Some(req)).await?;
    let db = db_for(ctx, Some(t.inst_id as f64), Some(&t.slug))?.db;
    let b = read_json(ctx, req).await?;
    let class_id = bs(&b, "classId");
    let code = bs(&b, "code").trim().to_string();
    if class_id.is_empty() || code.is_empty() { return bad(400, "수업과 코드를 모두 보내야 합니다."); }
    if !code_ok(&code) { return bad(400, "출석부 코드는 숫자 6자리입니다."); }
    let xff = header(req, "X-Forwarded-For");
    let ip = if !cf.is_empty() { cf } else if !xff.is_empty() { xff } else { "unknown".into() };
    gate_attempts(&db, &ip, &class_id).await?;
    let row = db.one("
      SELECT ic.code, ic.exp, ic.issued_at, cl.name, cl.day, cl.time, cl.place, cl.tch
        FROM instructor_codes ic JOIN classes cl ON cl.id = ic.class_id
       WHERE ic.class_id = ?1 LIMIT 1
    ", args![class_id]).await?;
    let row = match row {
        Some(r) if r.g("code") == Some(&json!(code)) => r,
        _ => { note_attempt(&db, &ip, &class_id, false).await; return bad(403, "선택한 수업의 코드가 아닙니다."); }
    };
    if row.t("exp") && row.s("exp") < time::kst_today() {
        note_attempt(&db, &ip, &class_id, false).await;
        return bad(403, "유효기간이 지난 코드입니다. 기관에 재발급을 요청하십시오.");
    }
    let mut by = String::new();
    if crate::core::auth::bearer(req).is_some() || true {
        if let Ok(u) = auth::require_user(ctx, req).await {
            if u.mode != control::MODE_DEV && u.inst_id == Some(t.inst_id) { by = u.email.clone(); }
        }
    }
    let token = auth::issue_class_pass(ctx, t.inst_id, &t.slug, &class_id, &row.s("name"), &row.s("tch"), &by, &row.s("code"), &(if row.t("issued_at") { crate::common::js_string(&row.v("issued_at")) } else { String::new() })).await?;
    let Some(token) = token else { return bad(500, "서버 설정이 끝나지 않았습니다(SESSION_JWT_SECRET). 담당자에게 알려 주십시오."); };
    note_attempt(&db, &ip, &class_id, true).await;
    w(no_store(json_resp(&json!({ "ok": true, "token": token, "classId": class_id, "className": row.v("name"), "tch": if row.t("tch") { row.v("tch") } else { json!("") },
        "day": row.v("day"), "time": row.v("time"), "place": if row.t("place") { row.v("place") } else { json!("") } }), 200)))
}

async fn verify(req: &mut Request, ctx: &Ctx) -> H {
    let u = auth::require_user(ctx, req).await?;
    let t = auth::require_inst_u(ctx, &u).map_err(|f| Fail::new(f.status, "개발자 모드는 기관 출석부에 들어갈 수 없습니다."))?;
    let db = db_for(ctx, Some(t.inst_id as f64), Some(&t.slug))?.db;
    let b = read_json(ctx, req).await?;
    let class_id = bs(&b, "classId");
    let code = bs(&b, "code").trim().to_string();
    if class_id.is_empty() || code.is_empty() { return bad(400, "수업과 코드를 모두 보내야 합니다."); }
    let row = db.one("
      SELECT ic.code, ic.exp, c.name FROM instructor_codes ic
        JOIN classes c ON c.id = ic.class_id
       WHERE ic.class_id = ?1 LIMIT 1
    ", args![class_id]).await?;
    let row = match row { Some(r) if r.g("code") == Some(&json!(code)) => r, _ => return bad(403, "선택한 수업의 코드가 아닙니다.") };
    if row.t("exp") && row.s("exp") < time::kst_today() { return bad(403, "유효기간이 지난 코드입니다. 기관에 재발급을 요청하십시오."); }
    w(json_resp(&json!({ "ok": true, "classId": class_id, "className": row.v("name") }), 200))
}
