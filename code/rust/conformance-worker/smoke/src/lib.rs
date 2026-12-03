//! 배선 확인 전용: D1 shim · ratelimit · ANALYSIS 서비스 바인딩 · var · waitUntil 이
//! Node 시험 판(rust/conformance-worker/node-env.mjs)에서 workers-rs 바인딩 형태로 불리는지 본다.
use worker::*;
use std::sync::atomic::{AtomicU32, Ordering};

static FORGETS: AtomicU32 = AtomicU32::new(0);
/// W1 과 같은 이름의 시험 전용 내보내기 — 배선(impl.mjs forgetIpPolicy)이 부르는지 확인용.
#[worker::wasm_bindgen::prelude::wasm_bindgen]
pub fn __tc_test_forget_ip_policy() {
    FORGETS.fetch_add(1, Ordering::SeqCst);
}

#[event(fetch)]
async fn fetch(mut req: Request, env: Env, ctx: Context) -> Result<Response> {
    let url = req.url()?;
    match (req.method(), url.path()) {
        (Method::Get, "/api/health") => Response::from_json(&serde_json::json!({"ok": true, "impl": "rust-smoke"})),
        (Method::Get, "/smoke/d1") => {
            let db = env.d1("DB_YH")?;
            let row: Option<serde_json::Value> = db.prepare("SELECT ?1 + 1 AS n, ?2 AS s").bind(&[41.into(), "가나".into()])?.first(None).await?;
            let n: Option<i64> = db.prepare("SELECT ?1 + 1 AS n").bind(&[1.into()])?.first(Some("n")).await?;
            let all = db.prepare("SELECT 1 AS a UNION ALL SELECT 2").all().await?;
            let rows: Vec<serde_json::Value> = all.results()?;
            db.exec("CREATE TABLE IF NOT EXISTS smoke(x INTEGER)").await?;
            let run = db.prepare("INSERT INTO smoke(x) VALUES (?1)").bind(&[7.into()])?.run().await?;
            let meta = run.meta()?.map(|m| (m.changes, m.last_row_id));
            let batch = db.batch(vec![
                db.prepare("INSERT INTO smoke(x) VALUES (?1)").bind(&[8.into()])?,
                db.prepare("SELECT COUNT(*) AS c FROM smoke"),
            ]).await?;
            let raw: Vec<Vec<serde_json::Value>> = db.prepare("SELECT x FROM smoke ORDER BY x").raw().await?;
            Response::from_json(&serde_json::json!({
                "row": row, "n": n, "rows": rows, "meta": format!("{:?}", meta),
                "batch": batch.len(), "raw": raw,
            }))
        }
        (Method::Get, "/smoke/rl") => {
            let rl = env.rate_limiter("CODE_RL_IP")?;
            let o = rl.limit("k".into()).await?;
            Response::from_json(&serde_json::json!({"success": o.success}))
        }
        (Method::Post, "/smoke/analysis") => {
            let body = req.text().await?;
            let svc = env.service("ANALYSIS")?;
            let mut init = RequestInit::new();
            init.with_method(Method::Post).with_body(Some(body.into()));
            let mut r = svc.fetch_request(Request::new_with_init("https://analysis.internal/analyze", &init)?).await?;
            let t = r.text().await?;
            Response::ok(format!("{}:{}", r.status_code(), t))
        }
        (Method::Get, "/smoke/var") => {
            let v = env.var("DEV_EMAIL_DOMAIN").map(|v| v.to_string()).unwrap_or_default();
            let s = env.secret("SESSION_JWT_SECRET").map(|v| v.to_string().len()).unwrap_or(0);
            ctx.wait_until(async {});
            Response::from_json(&serde_json::json!({"dev": v, "secretLen": s}))
        }
        (Method::Get, "/smoke/forgets") => Response::from_json(&serde_json::json!({"forgets": FORGETS.load(Ordering::SeqCst)})),
        _ => Response::error("not found", 404),
    }
}
