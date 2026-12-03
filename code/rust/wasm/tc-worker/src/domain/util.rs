//! domain 공용 도우미(워커 전용) — 난수·JSON 응답 모양.
use crate::common::{json_resp, Fail};
use serde_json::{json, Value};
use wasm_bindgen::{JsCast, JsValue};

/// `crypto.getRandomValues(new Uint8Array(N))`
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let arr = js_sys::Uint8Array::new_with_length(N as u32);
    let g = js_sys::global();
    if let Ok(c) = js_sys::Reflect::get(&g, &JsValue::from_str("crypto")) {
        if let Ok(f) = js_sys::Reflect::get(&c, &JsValue::from_str("getRandomValues")) {
            if let Ok(f) = f.dyn_into::<js_sys::Function>() {
                let _ = f.call1(&c, &arr);
            }
        }
    }
    let mut out = [0u8; N];
    arr.copy_to(&mut out);
    out
}

/// `arr.sort((a, b) => String(a.k).localeCompare(String(b.k), "ko"))` — 안정 정렬.
/// 비교는 런타임 Intl.Collator("ko").compare(ECMA-402: localeCompare(b,"ko") 와 같은 결과)를 한 번 만들어 재사용하고,
/// 문자열은 JS 쪽으로 한 번만 옮긴다(비교마다 새 Array·Object·문자열을 만들지 않는다).
pub fn sort_ko<T>(items: &mut Vec<T>, key: impl Fn(&T) -> String) {
    if items.len() < 2 {
        return;
    }
    let keys: Vec<String> = items.iter().map(&key).collect();
    let js_keys: Vec<JsValue> = keys.iter().map(|k| JsValue::from_str(k)).collect();
    let cmp = super::pure::analysis::ko_compare_fn();
    let mut idx: Vec<usize> = (0..items.len()).collect();
    idx.sort_by(|&a, &b| {
        if keys[a] == keys[b] {
            return std::cmp::Ordering::Equal;
        }
        let r = cmp.call2(&JsValue::UNDEFINED, &js_keys[a], &js_keys[b]).ok().and_then(|v| v.as_f64()).unwrap_or(0.0);
        r.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut slots: Vec<Option<T>> = items.drain(..).map(Some).collect();
    for i in idx {
        items.push(slots[i].take().expect("slot"));
    }
}

/// `c.json({ ok:false, error }, status)`
pub fn err(status: u16, error: impl Into<String>) -> worker::Result<worker::Response> {
    json_resp(&json!({ "ok": false, "error": error.into() }), status)
}
/// `c.json({ ok:false, error: u.error }, u.status)`
pub fn fail(f: &Fail) -> worker::Result<worker::Response> {
    if f.is_throw() {
        return crate::common::text_resp("Internal Server Error", 500);
    }
    f.resp()
}
/// `c.header("Cache-Control","no-store"); return c.json(body, status)`
pub fn ok_ns(body: &Value, status: u16) -> worker::Result<worker::Response> {
    crate::common::no_store(json_resp(body, status))
}
/// 객체 두 개를 JS 펼침(`{...a, ...b}`)처럼 합친다.
pub fn spread(mut a: serde_json::Map<String, Value>, b: &Value) -> serde_json::Map<String, Value> {
    if let Some(o) = b.as_object() {
        for (k, v) in o {
            a.insert(k.clone(), v.clone());
        }
    }
    a
}

/// 전역 `fetch(url, { method, headers, body, signal: AbortSignal.timeout(ms) })`.
/// 시험이 globalThis.fetch 를 갈아 끼우면 그것을 그대로 탄다(JS 판과 같다).
/// 실패(네트워크·시간 초과)면 Err(`e?.message || e`).
pub async fn js_fetch(url: &str, method: &str, headers: &[(&str, String)], body: Option<&str>, timeout_ms: u32) -> Result<JsValue, String> {
    let g = js_sys::global();
    let init = js_sys::Object::new();
    let set = |o: &js_sys::Object, k: &str, v: &JsValue| {
        let _ = js_sys::Reflect::set(o, &JsValue::from_str(k), v);
    };
    set(&init, "method", &JsValue::from_str(method));
    let h = js_sys::Object::new();
    for (k, v) in headers {
        set(&h, k, &JsValue::from_str(v));
    }
    set(&init, "headers", &h);
    if let Some(b) = body {
        set(&init, "body", &JsValue::from_str(b));
    }
    if let Ok(abort) = js_sys::Reflect::get(&g, &JsValue::from_str("AbortSignal")) {
        if let Ok(f) = js_sys::Reflect::get(&abort, &JsValue::from_str("timeout")).and_then(|f| f.dyn_into::<js_sys::Function>().map_err(|e| e.into())) {
            if let Ok(sig) = f.call1(&abort, &JsValue::from_f64(timeout_ms as f64)) {
                set(&init, "signal", &sig);
            }
        }
    }
    let f: js_sys::Function = js_sys::Reflect::get(&g, &JsValue::from_str("fetch"))
        .ok()
        .and_then(|f| f.dyn_into().ok())
        .ok_or_else(|| "fetch is not defined".to_string())?;
    let p = f.call2(&g, &JsValue::from_str(url), &init).map_err(|e| js_msg(&e))?;
    wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&p)).await.map_err(|e| js_msg(&e))
}
/// `e?.message || e` 의 문자열
pub fn js_msg(e: &JsValue) -> String {
    if let Ok(m) = js_sys::Reflect::get(e, &JsValue::from_str("message")) {
        if let Some(s) = m.as_string() {
            if !s.is_empty() {
                return s;
            }
        }
    }
    e.as_string().unwrap_or_else(|| String::from(js_sys::Object::from(e.clone()).to_string()))
}
/// Response.status
pub fn resp_status(r: &JsValue) -> u16 {
    js_sys::Reflect::get(r, &JsValue::from_str("status")).ok().and_then(|v| v.as_f64()).unwrap_or(0.0) as u16
}
/// await Response.text()
pub async fn resp_text(r: &JsValue) -> Result<String, String> {
    let f: js_sys::Function = js_sys::Reflect::get(r, &JsValue::from_str("text")).ok().and_then(|f| f.dyn_into().ok()).ok_or("text")?;
    let p = f.call0(r).map_err(|e| js_msg(&e))?;
    let v = wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&p)).await.map_err(|e| js_msg(&e))?;
    Ok(v.as_string().unwrap_or_default())
}
