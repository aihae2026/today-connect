//! 오늘의연결 분석 워커 — backend-base/analysis-worker/src/index.js 의 Rust(workers-rs) 판.
//! DB·인증·외부 fetch·로그 없음. 서비스 바인딩(ANALYSIS)으로만 불린다.
//! POST /analyze → { ok, version, mode: rules|ai|fallback, orders } · 그 밖 404 · 입력 오류 400.
mod contract;

use contract::*;
use futures_util::{future::Either, StreamExt};
use js_sys::{Array, Function, Object, Promise, Reflect, JSON};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use worker::*;

const SYSTEM_PROMPT: &str = "For each item, order its supplied reason codes so a welfare staff member sees the most useful follow-up evidence first. Do not add or remove codes. Return ONLY JSON {\"orders\":[[\"code\",...],...]}, one array per input item in unchanged item order. Do not infer diagnoses, names, contact success, or consultation need. No prose.";

fn reply(body: String, status: u16) -> Result<Response> {
    let headers = Headers::new();
    headers.set("content-type", "application/json")?;
    headers.set("cache-control", "no-store")?;
    Ok(Response::from_body(ResponseBody::Body(body.into_bytes()))?.with_status(status).with_headers(headers))
}

/// contract.js readJson(): 본문 없으면 거절 · MAX_BYTES 초과면 읽기를 멈추고 거절 · TextDecoder(BOM 제거) → JSON.parse.
async fn read_json(req: &mut Request, max: usize) -> std::result::Result<JsValue, Invalid> {
    if req.inner().body().is_none() {
        return Err(Invalid);
    }
    let mut stream = req.stream().map_err(|_| Invalid)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| Invalid)?;
        bytes.extend_from_slice(&chunk);
        if bytes.len() > max {
            return Err(Invalid);
        }
    }
    let text = String::from_utf8_lossy(&bytes);
    let text = text.strip_prefix('\u{FEFF}').unwrap_or(&text);
    JSON::parse(text).map_err(|_| Invalid)
}

fn obj(pairs: &[(&str, JsValue)]) -> JsValue {
    let o = Object::new();
    for (k, v) in pairs {
        let _ = Reflect::set(&o, &JsValue::from_str(k), v);
    }
    o.into()
}

/// 모델에 보낼 항목 — 지표에서 lastContactBy 를 뺀 것 + 코드(이름·회원번호·기관명은 보내지 않는다).
fn prompt_items(candidates: &[Candidate]) -> std::result::Result<String, JsValue> {
    let arr = Array::new();
    for c in candidates {
        let metrics = Object::new();
        for k in Object::keys(c.metrics.unchecked_ref::<Object>()).iter() {
            if k.as_string().as_deref() != Some("lastContactBy") {
                Reflect::set(&metrics, &k, &Reflect::get(&c.metrics, &k)?)?;
            }
        }
        let codes: Array = c.codes.iter().map(|s| JsValue::from_str(s)).collect();
        arr.push(&obj(&[("metrics", metrics.into()), ("codes", codes.into())]));
    }
    JSON::stringify(&arr)?.as_string().ok_or(JsValue::NULL)
}

/// AI 로 코드 순서만 바꾼다. 어떤 실패든 Err(→ fallback) — 모델 출력·오류는 밖으로 내지 않는다.
async fn ai_orders(ai: &JsValue, candidates: &[Candidate]) -> std::result::Result<Vec<Vec<String>>, JsValue> {
    let messages: Array = [
        obj(&[("role", "system".into()), ("content", SYSTEM_PROMPT.into())]),
        obj(&[("role", "user".into()), ("content", prompt_items(candidates)?.into())]),
    ].into_iter().collect();
    let payload = obj(&[
        ("messages", messages.into()),
        ("max_tokens", 1200.into()),
        ("temperature", 0.2.into()),
        ("response_format", obj(&[("type", "json_object".into())])),
    ]);
    let run: Function = Reflect::get(ai, &"run".into())?.dyn_into()?;
    let work = JsFuture::from(Promise::resolve(&run.call2(ai, &MODEL.into(), &payload)?));
    // contract.js deadline(…, 10000)
    let result = match futures_util::future::select(Box::pin(work), Delay::from(std::time::Duration::from_millis(10_000))).await {
        Either::Left((r, _)) => r?,
        Either::Right(_) => return Err("TIMEOUT".into()),
    };
    let response = contract::get(&result, "response");
    if response.is_null() || response.is_undefined() {
        return Err("INVALID_AI_OUTPUT".into());
    }
    let text = JSON::stringify(&response)?;
    let text: JsValue = text.into();
    let len = text.as_string().ok_or(JsValue::NULL)?.encode_utf16().count();
    if len > 12000 {
        return Err("INVALID_AI_OUTPUT".into());
    }
    let value = match response.as_string() {
        Some(s) => JSON::parse(&s)?,
        None => response,
    };
    validate_orders(&value, candidates).map_err(|_| JsValue::from_str("INVALID_AI_OUTPUT"))
}

fn json_orders(orders: &[Vec<String>]) -> String {
    let rows: Vec<String> = orders
        .iter()
        .map(|r| format!("[{}]", r.iter().map(|c| format!("\"{c}\"")).collect::<Vec<_>>().join(",")))
        .collect();
    format!("[{}]", rows.join(","))
}

#[event(fetch)]
async fn fetch(mut req: Request, env: Env, _ctx: Context) -> Result<Response> {
    if req.inner().method() != "POST" || req.url()?.path() != "/analyze" {
        return reply("{\"ok\":false}".into(), 404);
    }
    let candidates = match read_json(&mut req, MAX_BYTES).await.and_then(|v| recommendations(&v)) {
        Ok(mut c) => {
            c.truncate(MAX_AI_ITEMS);
            c
        }
        Err(_) => return reply("{\"ok\":false,\"error\":\"INVALID_ANALYSIS_INPUT\"}".into(), 400),
    };
    let mut orders: Vec<Vec<String>> = candidates.iter().map(|c| c.codes.iter().map(|s| s.to_string()).collect()).collect();
    let mut mode = "rules";
    let env_v: &JsValue = env.as_ref();
    let ai = contract::get(env_v, "AI");
    if contract::get(env_v, "ENABLE_AI").as_string().as_deref() == Some("true") && ai.is_truthy() && !candidates.is_empty() {
        match ai_orders(&ai, &candidates).await {
            Ok(o) => {
                orders = o;
                mode = "ai";
            }
            Err(_) => mode = "fallback",
        }
    }
    reply(
        format!("{{\"ok\":true,\"version\":\"{VERSION}\",\"mode\":\"{mode}\",\"orders\":{}}}", json_orders(&orders)),
        200,
    )
}
