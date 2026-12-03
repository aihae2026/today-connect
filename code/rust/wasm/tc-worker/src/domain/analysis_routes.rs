//! analysis-routes.js — 연결 분석 v2 "결과 1행만".
//!   웹(관리자): POST /api/analysis/run · GET /api/analysis/recommendations · POST /api/analysis/feedback ·
//!              POST /api/analysis/schedule · POST /api/analysis/action
//!   원본 PC:    GET /api/pc/analysis/context · POST /api/pc/analysis/submit
//! safeRoute: 처리 중 예외는 전부 JSON 503(알려진 분석 오류 코드면 그 상태·code).
use super::pc_outbox::{outbox_stmts, Event, NOW};
use super::pcsync::pc_gate;
use super::pure::analysis::{self as an, AnalysisError};
use super::pure::{contract as ct, js};
use crate::common::{json_resp, no_store, query, time, Ctx, DbErr, Stmt, D1};
use serde_json::{json, Map, Value};
use worker::{Method, Request, Response};

pub const ALLOWED_PERIODS: [f64; 3] = [56.0, 112.0, 168.0];
pub const DAILY_RUNS: i64 = 3;

fn known(code: &str) -> Option<&'static str> {
    Some(match code {
        "ANALYSIS_TOO_LARGE" => "분석 범위가 상한을 넘었습니다. 기간을 줄여 주세요. 일부만 분석하지 않았습니다.",
        "ANALYSIS_INVALID_SOURCE" => "분석에 사용할 날짜·회원번호·출결 형식을 확인해 주세요. AI에 전송하지 않았습니다.",
        "ANALYSIS_DAILY_LIMIT" => "오늘의 분석 실행 한도(기관당 3회)에 도달했습니다. 저장된 결과를 확인해 주세요.",
        "ANALYSIS_BUSY" => "같은 자료의 분석이 진행 중입니다. 잠시 후 저장된 결과를 확인해 주세요.",
        "ANALYSIS_INVALID_INPUT" => "PC 가 올린 분석 입력의 형식이 맞지 않습니다(허용되지 않은 항목 포함). AI에 전송하지 않았습니다.",
        _ => return None,
    })
}

/// safeRoute 가 잡는 예외 — AnalysisError(코드·상태) 또는 그 밖(503)
#[derive(Debug)]
pub enum AE {
    Analysis(AnalysisError),
    Other(String),
}
impl From<DbErr> for AE {
    fn from(e: DbErr) -> Self {
        AE::Other(e.0)
    }
}
impl From<AnalysisError> for AE {
    fn from(e: AnalysisError) -> Self {
        AE::Analysis(e)
    }
}
impl From<worker::Error> for AE {
    fn from(e: worker::Error) -> Self {
        AE::Other(e.to_string())
    }
}
type AOut = Result<Response, AE>;

/// 이 라우트들은 관문에서 Cache-Control: no-store 를 먼저 단다 — 모든 응답에 붙는다.
fn j(body: Value, status: u16) -> AOut {
    Ok(no_store(json_resp(&body, status))?)
}
fn e(status: u16, msg: &str) -> AOut {
    j(json!({ "ok": false, "error": msg }), status)
}

fn catch(r: AOut) -> worker::Result<Response> {
    match r {
        Ok(r) => Ok(r),
        Err(err) => {
            let (msg, status) = match &err {
                AE::Analysis(a) => (a.code.clone(), a.status),
                AE::Other(m) => (m.clone(), 503),
            };
            if let AE::Other(m) = &err {
                worker::console_error!("분석 라우트 실패: {}", m);
            }
            let k = known(&msg);
            let mut m = Map::new();
            m.insert("ok".into(), json!(false));
            m.insert("error".into(), json!(k.unwrap_or("분석을 완료하지 못했습니다. 분석용 DB 설정과 입력 자료를 확인해 주세요.")));
            if k.is_some() {
                m.insert("code".into(), json!(msg));
            }
            no_store(json_resp(&Value::Object(m), status))
        }
    }
}

/* ── 관문 ── */

pub struct AGate {
    db: D1,
    institution_name: Value,
    actor_email: Option<String>,
    pc_mode: bool,
}

/// gate(c) — Err(Ok(resp)) 는 그대로 돌려줄 응답
async fn gate(ctx: &Ctx, req: &Request) -> Result<AGate, AOut> {
    let u = match crate::core::auth::require_admin(ctx, req).await {
        Ok(u) => u,
        Err(f) if f.is_throw() => return Err(Err(AE::Other(f.error))),
        Err(f) => return Err(e(f.status, &f.error)),
    };
    let t = crate::core::auth::require_inst_u(ctx, &u).map_err(|f| e(f.status, &f.error))?;
    let d = crate::core::db::db_for(ctx, Some(t.inst_id as f64), Some(&t.slug)).map_err(|f| e(f.status, &f.error))?;
    let dm = crate::core::tenant::data_mode_for(ctx, d.inst_id).await.map_err(|m| Err(AE::Other(m)))?;
    let institution_name = u.institution.as_ref().and_then(|i| i.get("name")).cloned().unwrap_or(Value::Null);
    let actor_email = if an::is_email(&json!(u.email)) { Some(u.email.clone()) } else { None };
    Ok(AGate { db: d.db, institution_name, actor_email, pc_mode: dm.mode == "pc" })
}

async fn pc_analysis_gate(ctx: &Ctx, req: &Request) -> Result<AGate, AOut> {
    let g = match pc_gate(ctx, req, &["pc"], true).await {
        Ok(g) => g,
        Err(Ok(r)) => return Err(Ok(r)),
        Err(Err(f)) => return Err(Err(AE::Other(f.error))),
    };
    let institution_name = match crate::core::control::get_institution_by_slug(ctx, &g.slug, false).await {
        Ok(Some(i)) => i.get("name").filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null),
        _ => Value::Null,
    };
    Ok(AGate { db: g.db, institution_name, actor_email: None, pc_mode: true })
}

/// contract.readJson(request, max) — 바이트 상한 + JSON.parse. 실패면 Err.
async fn read_json(ctx: &Ctx, req: &mut Request, max: usize) -> Result<Value, ()> {
    let t = ctx.body_text(req).await;
    if t.len() > max {
        return Err(());
    }
    let t = t.strip_prefix('\u{feff}').unwrap_or(&t);
    serde_json::from_str(t).map_err(|_| ())
}

fn id_ok(v: &Value) -> bool {
    matches!(v, Value::String(s) if s.len() == 36 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c) || c == b'-'))
}
fn month_ok(v: &Value) -> bool {
    match v {
        Value::String(s) => {
            let b = s.as_bytes();
            b.len() == 7 && b[..4].iter().all(|c| c.is_ascii_digit()) && b[4] == b'-' && matches!(&s[5..], "01" | "02" | "03" | "04" | "05" | "06" | "07" | "08" | "09" | "10" | "11" | "12")
        }
        _ => false,
    }
}
fn period_ok(v: &Value) -> bool {
    v.as_f64().map(|x| ALLOWED_PERIODS.contains(&x)).unwrap_or(false)
}
fn gv(v: &Value, k: &str) -> Value {
    v.get(k).cloned().unwrap_or(Value::Null)
}

/* ── projection(server 모드) ── */

/// projectAnalysis(db, institutionName, asOf, periodDays) → (input, sourceHash, undated)
pub async fn project_analysis(db: &D1, institution_name: &Value, as_of: &str, period_days: f64) -> Result<(Value, String, Value), AE> {
    let start = an::shift(as_of, 1.0 - period_days).ok_or_else(|| AE::Analysis(an::analysis_error("ANALYSIS_INVALID_SOURCE", 422)))?;
    let before = an::shift(&start, -1.0).ok_or_else(|| AE::Analysis(an::analysis_error("ANALYSIS_INVALID_SOURCE", 422)))?;
    let lim = json!(an::MAX_ROWS + 1);
    let rows = db.all(an::ATTENDANCE_SQL, &[json!(start), json!(as_of), lim.clone()]).await?;
    let history = db.all(an::HISTORY_SQL, &[json!(before), json!(as_of), lim.clone()]).await?;
    let scheduled = db.all(an::SCHEDULED_SQL, &[json!(start), json!(as_of), lim]).await?;
    let windows = db.all(an::WINDOWS_SQL, &[json!(an::MAX_MEMBERS + 1)]).await?;
    let out = an::build_input(&json!({
        "institutionName": institution_name, "asOf": as_of, "periodDays": js::num(period_days),
        "rows": rows, "history": history, "scheduled": scheduled, "windows": windows,
    }))?;
    let input = out["input"].clone();
    let undated = out["undated"].clone();
    let h = wc_hex(&an::source_hash_src(&input, &undated)).await;
    Ok((input, h, undated))
}

/* ── 저장·표시 ── */

fn attendance_only(metrics: &Value) -> Value {
    let mut m = metrics.as_object().cloned().unwrap_or_default();
    m.shift_remove("lastContact");
    m.shift_remove("lastContactBy");
    Value::Object(m)
}
async fn read_row(db: &D1) -> Result<Option<Value>, DbErr> {
    db.one("SELECT id,month,term_id,period_days,mode,source,run_id,source_hash,result_json,created_at FROM analysis_results WHERE id=1", &[]).await
}
fn parse_result(row: &Value) -> Result<Value, AE> {
    serde_json::from_str(&js::to_js_string(&gv(row, "result_json"))).map_err(|x| AE::Other(x.to_string()))
}
async fn render_stored(db: &D1, row: &Value) -> Result<Map<String, Value>, AE> {
    let feedback = db.all("SELECT member_no,decision FROM analysis_feedback ORDER BY member_no", &[]).await?;
    let actions = db.all("SELECT id,member_no,action,recorded_at,recorded_by FROM analysis_actions ORDER BY recorded_at,id LIMIT 2501", &[]).await?;
    let mut r = match parse_result(row)? {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    r.insert("runId".into(), gv(row, "run_id"));
    r.insert("createdAt".into(), gv(row, "created_at"));
    r.insert("month".into(), gv(row, "month"));
    r.insert("termId".into(), gv(row, "term_id"));
    r.insert("source".into(), gv(row, "source"));
    r.insert("feedback".into(), Value::Array(feedback.iter().map(|f| json!({ "memberNo": gv(f, "member_no"), "decision": gv(f, "decision") })).collect()));
    r.insert(
        "actions".into(),
        Value::Array(
            actions
                .iter()
                .map(|a| {
                    let by = gv(a, "recorded_by");
                    json!({ "id": gv(a,"id"), "memberNo": gv(a,"member_no"), "action": gv(a,"action"), "recordedAt": gv(a,"recorded_at"),
                            "recordedBy": if an::is_email(&by) { by } else { Value::Null } })
                })
                .collect(),
        ),
    );
    r.shift_remove("attendanceSnapshot");
    r.shift_remove("attendanceHash");
    Ok(r)
}
fn with_stale(mut m: Map<String, Value>, stale: bool) -> Value {
    m.insert("stale".into(), json!(stale));
    Value::Object(m)
}

#[allow(clippy::too_many_arguments)]
fn replace_stmts(db: &D1, month: &Value, term_id: &Value, period_days: &Value, mode: &str, source: &str, run_id: &str, source_hash: &str, result: &Value) -> Result<Vec<Stmt>, DbErr> {
    Ok(vec![
        db.stmt(
            &format!(
                "INSERT INTO analysis_results(id,month,term_id,period_days,mode,source,run_id,source_hash,result_json,created_at)
      VALUES(1,?1,?2,?3,?4,?5,?6,?7,?8,{NOW})
      ON CONFLICT(id) DO UPDATE SET month=excluded.month,term_id=excluded.term_id,period_days=excluded.period_days,mode=excluded.mode,
        source=excluded.source,run_id=excluded.run_id,source_hash=excluded.source_hash,result_json=excluded.result_json,created_at=excluded.created_at"
            ),
            &[month.clone(), term_id.clone(), period_days.clone(), json!(mode), json!(source), json!(run_id), json!(source_hash), json!(js::stringify(result))],
        )?,
        db.stmt("DELETE FROM analysis_feedback", &[])?,
        db.stmt("DELETE FROM analysis_actions", &[])?,
    ])
}

async fn reserve(db: &D1, day: &str, hash: &str) -> Result<(), AE> {
    let r = db
        .run(
            &format!(
                "INSERT INTO analysis_quota(id,day,runs,running_hash,running_at) VALUES(1,?1,1,?2,{NOW})
    ON CONFLICT(id) DO UPDATE SET runs=CASE WHEN analysis_quota.day=excluded.day THEN analysis_quota.runs+1 ELSE 1 END,
      day=excluded.day,running_hash=excluded.running_hash,running_at=excluded.running_at
    WHERE (analysis_quota.day<>excluded.day OR analysis_quota.runs<?3)
      AND (analysis_quota.running_hash IS NULL OR analysis_quota.running_at<strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 minutes'))"
            ),
            &[json!(day), json!(hash), json!(DAILY_RUNS)],
        )
        .await?;
    if crate::common::changes(&r) != 0 {
        return Ok(());
    }
    let q = db.one("SELECT day,runs,running_hash,running_at FROM analysis_quota WHERE id=1", &[]).await?;
    let cutoff = time::iso(time::now_ms() - 120000.0);
    let running = q
        .as_ref()
        .map(|q| js::truthy(&gv(q, "running_hash")) && gv(q, "running_at").as_str().map(|a| a >= cutoff.as_str()).unwrap_or(false))
        .unwrap_or(false);
    if running {
        return Err(AE::Analysis(an::analysis_error("ANALYSIS_BUSY", 409)));
    }
    Err(AE::Analysis(an::analysis_error("ANALYSIS_DAILY_LIMIT", 429)))
}
async fn release(db: &D1) -> Result<(), DbErr> {
    db.run("UPDATE analysis_quota SET running_hash=NULL,running_at=NULL WHERE id=1", &[]).await.map(|_| ())
}

/// 12초 데드라인 — 넘으면 None
async fn with_deadline<F: std::future::Future>(f: F, ms: u64) -> Option<F::Output> {
    use std::future::Future;
    use std::task::Poll;
    let mut f = Box::pin(f);
    let mut d = Box::pin(worker::Delay::from(std::time::Duration::from_millis(ms)));
    std::future::poll_fn(move |cx| {
        if let Poll::Ready(v) = f.as_mut().poll(cx) {
            return Poll::Ready(Some(v));
        }
        if d.as_mut().poll(cx).is_ready() {
            return Poll::Ready(None);
        }
        Poll::Pending
    })
    .await
}

async fn call_analysis(ctx: &Ctx, input: &Value) -> Result<Value, ()> {
    let headers = worker::Headers::new();
    headers.set("Content-Type", "application/json").map_err(|_| ())?;
    let mut init = worker::RequestInit::new();
    init.with_method(Method::Post).with_headers(headers).with_body(Some(js::stringify(input).into()));
    let r = Request::new_with_init("https://analysis.internal/analyze", &init).map_err(|_| ())?;
    let mut resp = match ctx.service_fetch("ANALYSIS", r.inner()).await {
        Some(Ok(resp)) => resp,
        _ => return Err(()),
    };
    if !(200..300).contains(&resp.status_code()) {
        return Err(());
    }
    let bytes = resp.bytes().await.map_err(|_| ())?;
    if bytes.len() > 20000 {
        return Err(());
    }
    let text = super::pure::secretbox::text_decode(&bytes);
    serde_json::from_str(&text).map_err(|_| ())
}

/// analyze(env, input) → {mode, items, aiReviewed}
pub async fn analyze(ctx: &Ctx, input: &Value) -> Result<Value, AE> {
    let ranked = ct::recommendations(input).map_err(|_| AE::Other("INVALID_ANALYSIS_INPUT".into()))?;
    let candidates: Vec<Value> = ranked.iter().take(ct::MAX_AI_ITEMS).cloned().collect();
    let mut mode = "rules".to_string();
    let mut orders: Vec<Value> = candidates.iter().map(|r| r["codes"].clone()).collect();
    if ctx.binding("ANALYSIS").is_some() && !candidates.is_empty() {
        let res: Result<(String, Vec<Value>), ()> = async {
            let output = with_deadline(call_analysis(ctx, input), 12000).await.ok_or(())??;
            ct::exact(&output, &["ok", "version", "mode", "orders"])?;
            let m = output["mode"].as_str().unwrap_or("");
            if output["ok"] != true || output["version"] != ct::VERSION || !["ai", "rules", "fallback"].contains(&m) {
                return Err(());
            }
            let o = ct::validate_orders(&json!({ "orders": output["orders"] }), &candidates)?;
            Ok((m.to_string(), o))
        }
        .await;
        match res {
            Ok((m, o)) => {
                mode = m;
                orders = o;
            }
            Err(()) => mode = "fallback".into(),
        }
    }
    let items: Vec<Value> = ranked
        .iter()
        .enumerate()
        .map(|(i, r)| {
            let codes = orders.get(i).filter(|c| js::truthy(c)).cloned().unwrap_or_else(|| r["codes"].clone());
            ct::ranked_item(r, &codes)
        })
        .collect();
    let ai = if mode == "ai" { candidates.len() } else { 0 };
    Ok(json!({ "mode": mode, "items": items, "aiReviewed": ai }))
}

/// sha256 hex(crypto.subtle.digest) — sourceHashOf·attendanceHashOf 의 해시.
async fn wc_hex(s: &str) -> String {
    crate::common::wcrypto::sha256_hex(s.as_bytes()).await
}

fn build_result(input: &Value, undated: &Value, analysis: &Value, month: &Value, term_id: &Value, source: &str, attendance_hash: String) -> Value {
    let items = input["items"].as_array().cloned().unwrap_or_default();
    json!({
        "asOf": input["asOf"], "periodDays": input["periodDays"], "version": ct::VERSION, "mode": analysis["mode"], "month": month,
        "termId": term_id, "source": source, "attendanceHash": attendance_hash,
        "analyzedMembers": items.len(), "undatedRows": undated,
        "unconfirmedMembers": items.iter().filter(|i| i["metrics"]["days"]["confirmed"] != true).count(),
        "aiReviewed": analysis["aiReviewed"], "items": analysis["items"],
    })
}

#[allow(clippy::too_many_arguments)]
async fn run_and_store(ctx: &Ctx, g: &AGate, input: &Value, undated: &Value, source_hash: &str, month: &Value, term_id: &Value, source: &str) -> Result<String, AE> {
    let analysis = analyze(ctx, input).await?;
    let ah = wc_hex(&an::attendance_hash_src(input)).await;
    let result = build_result(input, undated, &analysis, month, term_id, source, ah);
    let run_id = super::pc_outbox::new_op_id();
    let mode = analysis["mode"].as_str().unwrap_or("rules").to_string();
    let stmts = replace_stmts(&g.db, month, term_id, &input["periodDays"], &mode, source, &run_id, source_hash, &result)?;
    g.db.batch(stmts).await?;
    Ok(run_id)
}

/// currentTerm(db, today) — readTermCalendar 의 terms 만
async fn current_term(db: &D1, today: &str) -> Result<(Value, Value), AE> {
    let terms = async {
        let t = db.all("SELECT id, name, start_date, end_date FROM terms ORDER BY sort, id", &[]).await?;
        db.all("SELECT scope, owner_id, name, start_date, end_date FROM term_breaks ORDER BY scope, owner_id, sort, id", &[]).await?;
        db.all("SELECT class_id, start_date, end_date FROM class_terms ORDER BY class_id", &[]).await?;
        Ok::<_, DbErr>(t)
    }
    .await;
    let mut terms = match terms {
        Ok(t) => t,
        Err(x) => {
            worker::console_error!("학사일정 조회 실패(이행 전일 수 있습니다): {}", x.0);
            vec![]
        }
    };
    let s = |t: &Value, k: &str| js::to_js_string(&gv(t, k));
    terms.sort_by(|a, b| an::locale_cmp(&s(a, "start_date"), &s(b, "start_date")));
    if terms.is_empty() {
        return Ok((Value::Null, Value::Null));
    }
    let cur = terms
        .iter()
        .find(|t| s(t, "start_date").as_str() <= today && today <= s(t, "end_date").as_str())
        .or_else(|| terms.iter().rev().find(|t| s(t, "end_date").as_str() < today))
        .unwrap_or(&terms[0]);
    Ok((gv(cur, "id"), gv(cur, "start_date")))
}

/* ── 라우트 ── */

pub async fn route(req: &mut Request, ctx: &Ctx, method: &Method, path: &str) -> Option<worker::Result<Response>> {
    let get = *method == Method::Get;
    let post = *method == Method::Post;
    let pc = path.starts_with("/api/pc/analysis/");
    let which = match (get, post, path) {
        (_, true, "/api/analysis/run") => 1,
        (true, _, "/api/analysis/recommendations") => 2,
        (_, true, "/api/analysis/feedback") => 3,
        (_, true, "/api/analysis/schedule") => 4,
        (_, true, "/api/analysis/action") => 5,
        (true, _, "/api/pc/analysis/context") => 6,
        (_, true, "/api/pc/analysis/submit") => 7,
        _ => return None,
    };
    let g = if pc { pc_analysis_gate(ctx, req).await } else { gate(ctx, req).await };
    let g = match g {
        Ok(g) => g,
        Err(r) => return Some(catch(r)),
    };
    let r = match which {
        1 => run(req, ctx, &g).await,
        2 => recommendations(req, ctx, &g).await,
        3 => feedback(req, ctx, &g).await,
        4 => schedule(req, ctx, &g).await,
        5 => action(req, ctx, &g).await,
        6 => context(ctx, &g).await,
        _ => submit(req, ctx, &g).await,
    };
    Some(catch(r))
}

async fn run(req: &mut Request, ctx: &Ctx, g: &AGate) -> AOut {
    let body = match read_json(ctx, req, 200).await {
        Ok(b) if ct::exact(&b, &["periodDays"]).is_ok() && period_ok(&b["periodDays"]) => b,
        _ => return e(400, "분석 기간만 지정할 수 있습니다(56·112·168일)."),
    };
    let pd = body["periodDays"].as_f64().unwrap();
    let day = time::kst_today();
    if g.pc_mode {
        let month = day[..7].to_string();
        let ev = Event::json("analysis.request", &month, json!({ "requestedBy": g.actor_email.clone().unwrap_or_default(), "periodDays": body["periodDays"] }));
        g.db.batch(outbox_stmts(&g.db, &[ev], "web")?).await?;
        let row = read_row(&g.db).await?;
        let result = match row {
            Some(row) => {
                let stale = row["source"] != "pc";
                with_stale(render_stored(&g.db, &row).await?, stale)
            }
            None => Value::Null,
        };
        return j(json!({ "ok": true, "requested": true, "source": "pc", "result": result }), 202);
    }
    let (input, source_hash, undated) = project_analysis(&g.db, &g.institution_name, &day, pd).await?;
    let existing = read_row(&g.db).await?;
    if let Some(ex) = &existing {
        if ex["source_hash"].as_str() == Some(source_hash.as_str()) && ex["period_days"].as_f64() == Some(pd) {
            return j(json!({ "ok": true, "cached": true, "result": with_stale(render_stored(&g.db, ex).await?, false) }), 200);
        }
    }
    reserve(&g.db, &day, &source_hash).await?;
    let inner = async {
        let (term_id, _) = current_term(&g.db, &day).await?;
        run_and_store(ctx, g, &input, &undated, &source_hash, &json!(&day[..7]), &term_id, "server").await?;
        let row = read_row(&g.db).await?.unwrap_or(Value::Null);
        let fresh = project_analysis(&g.db, &g.institution_name, &day, pd).await?;
        let stale = wc_hex(&an::attendance_hash_src(&fresh.0)).await != parse_result(&row)?["attendanceHash"].as_str().unwrap_or("\u{0}");
        let rendered = render_stored(&g.db, &row).await?;
        j(json!({ "ok": true, "cached": false, "result": with_stale(rendered, stale) }), 201)
    }
    .await;
    release(&g.db).await?;
    inner
}

async fn recommendations(req: &mut Request, _ctx: &Ctx, g: &AGate) -> AOut {
    let url = req.url()?;
    if url.query_pairs().any(|(k, _)| k != "runId") {
        return e(400, "허용되지 않은 조회 조건입니다.");
    }
    let id = query(req, "runId").filter(|s| !s.is_empty());
    if let Some(id) = &id {
        if !id_ok(&json!(id)) {
            return e(400, "올바른 분석 ID가 아닙니다.");
        }
    }
    let row = read_row(&g.db).await?;
    let row = match row {
        Some(r) if id.as_ref().map(|i| r["run_id"].as_str() == Some(i.as_str())).unwrap_or(true) => r,
        _ => return if id.is_some() { e(404, "분석 결과가 없습니다.") } else { j(json!({ "ok": true, "result": null }), 200) },
    };
    let mut result = render_stored(&g.db, &row).await?;
    let stale = if g.pc_mode {
        row["source"] != "pc"
    } else {
        let mut stale = result.get("asOf").and_then(|v| v.as_str()) != Some(time::kst_today().as_str()) || result.get("version").and_then(|v| v.as_str()) != Some(ct::VERSION);
        if !stale {
            let as_of = js::to_js_string(&gv(&Value::Object(result.clone()), "asOf"));
            let pd = crate::common::js_number(row.get("period_days"));
            stale = match project_analysis(&g.db, &g.institution_name, &as_of, pd).await {
                Ok(f) => match parse_result(&row) {
                    Ok(p) => Value::String(wc_hex(&an::attendance_hash_src(&f.0)).await) != p["attendanceHash"],
                    Err(_) => true,
                },
                Err(_) => true,
            };
        }
        stale
    };
    result.insert("stale".into(), json!(stale));
    j(json!({ "ok": true, "result": result }), 200)
}

async fn feedback(req: &mut Request, ctx: &Ctx, g: &AGate) -> AOut {
    let b = match read_json(ctx, req, 500).await {
        Ok(b)
            if ct::exact(&b, &["runId", "memberNo", "decision"]).is_ok()
                && id_ok(&b["runId"])
                && an::is_member(&b["memberNo"])
                && ["needed", "not_needed", "pending"].iter().any(|d| b["decision"] == *d) =>
        {
            b
        }
        _ => return e(400, "확인 결과의 형식이 올바르지 않습니다."),
    };
    let row = read_row(&g.db).await?;
    let ok = match &row {
        Some(r) if r["run_id"] == b["runId"] => parse_result(r)?["items"].as_array().map(|a| a.iter().any(|i| i["memberNo"] == b["memberNo"])).unwrap_or(false),
        _ => false,
    };
    if !ok {
        return e(404, "해당 분석 대상이 없습니다.");
    }
    g.db.run(
        "INSERT INTO analysis_feedback(member_no,decision) VALUES(?1,?2)
      ON CONFLICT(member_no) DO UPDATE SET decision=excluded.decision,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        &[b["memberNo"].clone(), b["decision"].clone()],
    )
    .await?;
    j(json!({ "ok": true }), 200)
}

fn schedule_ok(b: &Value) -> bool {
    if ct::exact(b, &["memberNo", "startDate", "endDate", "sessions"]).is_err() {
        return false;
    }
    let (sd, ed) = (&b["startDate"], &b["endDate"]);
    if !an::is_member(&b["memberNo"]) || !an::is_date(sd) || !an::is_date(ed) {
        return false;
    }
    let (sd, ed) = (sd.as_str().unwrap(), ed.as_str().unwrap());
    if sd > ed || time::parse_ms(ed) - time::parse_ms(sd) > 366.0 * 86400000.0 {
        return false;
    }
    let Some(sessions) = b["sessions"].as_array() else { return false };
    if sessions.len() > 1000 {
        return false;
    }
    let mut seen = std::collections::HashSet::new();
    for s in sessions {
        if ct::exact(s, &["classId", "date", "cancelled"]).is_err() {
            return false;
        }
        let ok = matches!(&s["classId"], Value::String(c) if !c.is_empty() && js::js_len(c) <= 100)
            && an::is_date(&s["date"])
            && s["date"].as_str().map(|d| d >= sd && d <= ed).unwrap_or(false)
            && s["cancelled"].is_boolean();
        if !ok || !seen.insert(js::stringify(&json!([s["classId"], s["date"]]))) {
            return false;
        }
    }
    true
}

async fn schedule(req: &mut Request, ctx: &Ctx, g: &AGate) -> AOut {
    let b = match read_json(ctx, req, 120000).await {
        Ok(b) if schedule_ok(&b) => b,
        _ => return e(400, "회원별 전체 프로그램 예정일과 적용 기간을 확인해 주세요."),
    };
    let enrol = g.db.all("SELECT class_id FROM enrollments WHERE member_no=?1", &[b["memberNo"].clone()]).await?;
    let sessions = b["sessions"].as_array().cloned().unwrap_or_default();
    if enrol.is_empty() || sessions.iter().any(|s| !enrol.iter().any(|e| e["class_id"] == s["classId"])) {
        return e(404, "이 기관 회원의 등록 프로그램만 반영할 수 있습니다.");
    }
    let mut stmts = vec![
        g.db.stmt("DELETE FROM connection_expected_sessions WHERE member_no=?1", &[b["memberNo"].clone()])?,
        g.db.stmt(
            "INSERT INTO connection_schedule_windows(member_no,start_date,end_date) VALUES(?1,?2,?3) ON CONFLICT(member_no) DO UPDATE SET start_date=excluded.start_date,end_date=excluded.end_date",
            &[b["memberNo"].clone(), b["startDate"].clone(), b["endDate"].clone()],
        )?,
    ];
    for s in &sessions {
        stmts.push(g.db.stmt(
            "INSERT INTO connection_expected_sessions(member_no,class_id,session_date,cancelled) VALUES(?1,?2,?3,?4)",
            &[b["memberNo"].clone(), s["classId"].clone(), s["date"].clone(), json!(if s["cancelled"] == true { 1 } else { 0 })],
        )?);
    }
    if g.pc_mode {
        let key = js::to_js_string(&b["memberNo"]);
        stmts.extend(outbox_stmts(&g.db, &[Event::json("schedule.put", &key, json!({ "startDate": b["startDate"], "endDate": b["endDate"] }))], "web")?);
    }
    g.db.batch(stmts).await?;
    j(json!({ "ok": true }), 200)
}

async fn action(req: &mut Request, ctx: &Ctx, g: &AGate) -> AOut {
    const ALLOWED: [&str; 5] = ["유선연락", "문자회신", "대면", "보류", "이상없음"];
    let b = match read_json(ctx, req, 600).await {
        Ok(b)
            if ct::exact(&b, &["runId", "memberNo", "action", "requestId"]).is_ok()
                && id_ok(&b["runId"])
                && id_ok(&b["requestId"])
                && an::is_member(&b["memberNo"])
                && ALLOWED.iter().any(|a| b["action"] == *a) =>
        {
            b
        }
        _ => return e(400, "대처 종류를 선택해 주세요. 내용은 전송하지 않습니다."),
    };
    let Some(actor) = g.actor_email.clone() else { return e(403, "담당자 이메일을 확인할 수 없습니다.") };
    let row = read_row(&g.db).await?;
    let stored = match &row {
        Some(r) if r["run_id"] == b["runId"] => Some(parse_result(r)?),
        _ => None,
    };
    let item = stored.as_ref().and_then(|s| s["items"].as_array().and_then(|a| a.iter().find(|i| i["memberNo"] == b["memberNo"]).cloned()));
    let Some(item) = item else { return e(404, "해당 기관의 연결추천 대상이 아닙니다.") };
    let row = row.unwrap();
    let stored = stored.unwrap();
    if g.pc_mode {
        let dup = g.db.one("SELECT kind FROM pc_outbox WHERE op_id=?1", &[b["requestId"].clone()]).await?;
        if let Some(d) = dup {
            return if d["kind"] == "action.record" { j(json!({ "ok": true, "source": "pc" }), 200) } else { e(409, "이미 사용된 요청입니다.") };
        }
        let rid = js::to_js_string(&b["requestId"]);
        let ev = Event::json(
            "action.record",
            &rid,
            json!({ "memberNo": b["memberNo"], "action": b["action"], "recordedBy": actor, "recordedAt": time::now_iso(), "resultMonth": row["month"] }),
        )
        .with_op_id(&rid);
        g.db.batch(outbox_stmts(&g.db, &[ev], "web")?).await?;
        return j(json!({ "ok": true, "source": "pc" }), 200);
    }
    let prior = g.db.one("SELECT member_no,action FROM analysis_actions WHERE id=?1", &[b["requestId"].clone()]).await?;
    if let Some(p) = prior {
        return if p["member_no"] == b["memberNo"] && p["action"] == b["action"] { j(json!({ "ok": true }), 200) } else { e(409, "이미 사용된 요청입니다.") };
    }
    let today = time::kst_today();
    let fresh = project_analysis(&g.db, &g.institution_name, &today, crate::common::js_number(row.get("period_days"))).await?;
    let current = fresh.0["items"].as_array().and_then(|a| a.iter().find(|i| i["memberNo"] == b["memberNo"]).cloned());
    let changed = stored["asOf"].as_str() != Some(today.as_str())
        || match &current {
            None => true,
            Some(c) => js::stringify(&attendance_only(&c["metrics"])) != js::stringify(&attendance_only(&item["metrics"])),
        };
    if changed {
        return e(409, "해당 회원의 출결·예정일이 변경되었습니다. 다시 분석해 주세요.");
    }
    g.db.run(
        "INSERT INTO analysis_actions(id,member_no,action,recorded_by) VALUES(?1,?2,?3,?4) ON CONFLICT DO NOTHING",
        &[b["requestId"].clone(), b["memberNo"].clone(), b["action"].clone(), json!(actor)],
    )
    .await?;
    let saved = g.db.one("SELECT member_no,action FROM analysis_actions WHERE id=?1", &[b["requestId"].clone()]).await?;
    if let Some(s) = saved {
        if s["member_no"] != b["memberNo"] || s["action"] != b["action"] {
            return e(409, "이미 사용된 요청입니다.");
        }
    }
    j(json!({ "ok": true }), 200)
}

async fn context(_ctx: &Ctx, g: &AGate) -> AOut {
    let as_of = time::kst_today();
    let (term_id, term_start) = current_term(&g.db, &as_of).await?;
    let windows = g.db.all("SELECT member_no,start_date,end_date FROM connection_schedule_windows ORDER BY member_no", &[]).await?;
    let expected = g.db.all("SELECT member_no,class_id,session_date,cancelled FROM connection_expected_sessions ORDER BY member_no,session_date,class_id", &[]).await?;
    j(
        json!({
            "ok": true, "asOf": as_of, "termId": term_id, "termStart": term_start,
            "scheduleWindows": windows.iter().map(|w| json!({ "memberNo": gv(w,"member_no"), "startDate": gv(w,"start_date"), "endDate": gv(w,"end_date") })).collect::<Vec<_>>(),
            "expectedSessions": expected.iter().map(|s| json!({ "memberNo": gv(s,"member_no"), "classId": gv(s,"class_id"), "sessionDate": gv(s,"session_date"), "cancelled": js::truthy(&gv(s,"cancelled")) })).collect::<Vec<_>>(),
            "allowedPeriods": [56, 112, 168],
        }),
        200,
    )
}

async fn submit(req: &mut Request, ctx: &Ctx, g: &AGate) -> AOut {
    let today = time::kst_today();
    let b = match read_json(ctx, req, ct::MAX_BYTES).await {
        Ok(b)
            if ct::exact(&b, &["month", "termId", "periodDays", "input"]).is_ok()
                && month_ok(&b["month"])
                && b["month"].as_str().unwrap() <= &today[..7]
                && period_ok(&b["periodDays"])
                && (b["termId"].is_null() || matches!(&b["termId"], Value::String(s) if !s.is_empty() && js::js_len(s) <= 80)) =>
        {
            b
        }
        _ => {
            return j(json!({ "ok": false, "code": "ANALYSIS_BAD_REQUEST", "error": "month(YYYY-MM)·termId·periodDays(56·112·168)·input 만 보낼 수 있습니다." }), 400)
        }
    };
    let bad_input = known("ANALYSIS_INVALID_INPUT").unwrap();
    if let Some(hit) = an::forbidden_key_in(&b["input"]) {
        return j(json!({ "ok": false, "code": "ANALYSIS_INVALID_INPUT", "error": bad_input, "at": hit }), 400);
    }
    let mut input = b["input"].clone();
    let valid = an::validate_input(&input).is_ok()
        && input["periodDays"].as_f64() == b["periodDays"].as_f64()
        && input["asOf"].as_str().map(|a| a.get(..7) == b["month"].as_str() && a <= today.as_str()).unwrap_or(false);
    if !valid {
        return j(json!({ "ok": false, "code": "ANALYSIS_INVALID_INPUT", "error": bad_input }), 400);
    }
    if js::truthy(&g.institution_name) {
        input["institutionName"] = g.institution_name.clone();
    }
    let source_hash = wc_hex(&an::source_hash_src(&input, &json!(0))).await;
    let existing = read_row(&g.db).await?;
    if let Some(ex) = &existing {
        if ex["source_hash"].as_str() == Some(source_hash.as_str()) && ex["month"] == b["month"] {
            return j(json!({ "ok": true, "cached": true, "result": render_stored(&g.db, ex).await? }), 200);
        }
    }
    reserve(&g.db, &today, &source_hash).await?;
    let inner = async {
        run_and_store(ctx, g, &input, &json!(0), &source_hash, &b["month"], &b["termId"], "pc").await?;
        let row = read_row(&g.db).await?.unwrap_or(Value::Null);
        j(json!({ "ok": true, "cached": false, "result": render_stored(&g.db, &row).await? }), 200)
    }
    .await;
    release(&g.db).await?;
    inner
}
