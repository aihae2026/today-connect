//! 응답·경로·질의 도구 (Hono 의 c.json / c.req.param / c.req.query 대응).
use serde_json::Value;
use worker::{Headers, Response};

/// Hono `c.json(body, status)` — `Content-Type: application/json`.
pub fn json_resp(body: &Value, status: u16) -> worker::Result<Response> {
    let text = serde_json::to_string(body).map_err(|e| worker::Error::RustError(e.to_string()))?;
    let h = Headers::new();
    h.set("Content-Type", "application/json")?;
    Ok(Response::ok(text)?.with_status(status).with_headers(h))
}
/// 200 JSON
pub fn ok_json(body: &Value) -> worker::Result<Response> { json_resp(body, 200) }
/// Hono `c.text(s, status)`
pub fn text_resp(body: &str, status: u16) -> worker::Result<Response> {
    let h = Headers::new();
    h.set("Content-Type", "text/plain; charset=UTF-8")?;
    Ok(Response::ok(body)?.with_status(status).with_headers(h))
}
/// `Cache-Control: no-store` 를 붙인다(JS 판 noStore(c)).
pub fn no_store(r: worker::Result<Response>) -> worker::Result<Response> {
    let r = r?;
    r.headers().set("Cache-Control", "no-store")?;
    Ok(r)
}
/// 헤더 하나 덧붙이기.
pub fn with_header(r: worker::Result<Response>, k: &str, v: &str) -> worker::Result<Response> {
    let r = r?;
    r.headers().set(k, v)?;
    Ok(r)
}

/// decodeURIComponent(실패면 원문) — Hono 의 경로 인자 해석과 같다.
pub fn decode_uri(s: &str) -> String {
    if !s.contains('%') { return s.to_string(); }
    match js_sys::decode_uri_component(s) { Ok(v) => v.into(), Err(_) => s.to_string() }
}

/// 경로 맞추기: `"/api/classes/:id/roster"` 와 `path` 를 견준다. 맞으면 (이름, 해석된 값) 목록.
/// Hono 기본 라우터처럼 빈 세그먼트에는 맞지 않는다(`:id` 는 한 글자 이상).
pub fn match_path(pattern: &str, path: &str) -> Option<Vec<(String, String)>> {
    let ps: Vec<&str> = pattern.split('/').collect();
    let xs: Vec<&str> = path.split('/').collect();
    if ps.len() != xs.len() { return None; }
    let mut out = vec![];
    for (p, x) in ps.iter().zip(xs.iter()) {
        if let Some(name) = p.strip_prefix(':') {
            if x.is_empty() { return None; }
            out.push((name.to_string(), decode_uri(x)));
        } else if p != x {
            return None;
        }
    }
    Some(out)
}
/// match_path 결과에서 이름으로 꺼내기.
pub fn param<'a>(ps: &'a [(String, String)], name: &str) -> &'a str {
    ps.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str()).unwrap_or("")
}

/// Hono `c.req.query(name)` — 첫 값(+ 는 공백, % 해석). 없으면 None.
pub fn query(req: &worker::Request, name: &str) -> Option<String> {
    let url = req.url().ok()?;
    url.query_pairs().find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}
/// 요청 헤더(없으면 "").
pub fn header(req: &worker::Request, name: &str) -> String {
    req.headers().get(name).ok().flatten().unwrap_or_default()
}

/// 전역 `fetch(url, init)` 를 JS 판과 같은 모양(문자열 URL + init)으로 부르고 본문을 JSON 으로 읽는다.
/// (시험이 globalThis.fetch 를 갈아 끼울 때 `String(u)` 로 URL 을 보므로 Request 객체를 넘기지 않는다.)
pub async fn global_fetch_json(url: &str, headers: &[(&str, &str)]) -> std::result::Result<Value, String> {
    use wasm_bindgen::{JsCast, JsValue};
    let g = js_sys::global();
    let f: js_sys::Function = js_sys::Reflect::get(&g, &"fetch".into()).map_err(|e| crate::common::d1::js_err_msg(&e))?.dyn_into().map_err(|_| "fetch 없음".to_string())?;
    let p = if headers.is_empty() { f.call1(&g, &JsValue::from_str(url)) } else {
        let init = js_sys::Object::new();
        let h = js_sys::Object::new();
        for (k, v) in headers { let _ = js_sys::Reflect::set(&h, &(*k).into(), &(*v).into()); }
        let _ = js_sys::Reflect::set(&init, &"headers".into(), &h);
        f.call2(&g, &JsValue::from_str(url), &init)
    }.map_err(|e| crate::common::d1::js_err_msg(&e))?;
    let res = wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&p)).await.map_err(|e| crate::common::d1::js_err_msg(&e))?;
    let jf: js_sys::Function = js_sys::Reflect::get(&res, &"json".into()).map_err(|e| crate::common::d1::js_err_msg(&e))?.dyn_into().map_err(|_| "json 없음".to_string())?;
    let jp = jf.call0(&res).map_err(|e| crate::common::d1::js_err_msg(&e))?;
    let v = wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&jp)).await.map_err(|e| crate::common::d1::js_err_msg(&e))?;
    Ok(crate::common::d1::from_js(&v))
}
