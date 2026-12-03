//! 공용 기반 — W1·W2 가 함께 쓰는 요청 컨텍스트·D1·응답·날짜 도구.
pub mod d1;
pub mod http;
pub mod time;
pub mod val;
pub mod wcrypto;

pub use d1::{changes, last_row_id, DbErr, Stmt, D1};
pub use http::*;
pub use val::*;

use serde_json::{json, Map, Value};
use std::cell::{Cell, RefCell};
use wasm_bindgen::{JsCast, JsValue};

/// 실패 결과 — JS 판의 `{ ok:false, status, error, code? , ...extra }` 객체.
/// 라우트마다 응답에 code 를 싣는지가 다르므로(JS 판이 그렇다) 응답 변환을 둘로 나눴다:
///   `resp()`  = `{ok:false, error}`             (대부분의 라우트: `c.json({ ok:false, error: u.error }, u.status)`)
///   `full()`  = `{ok:false, error, code?, ...extra}` (객체를 통째로 내보내는 라우트: `c.json(blocked, 403)` 등)
#[derive(Debug, Clone)]
pub struct Fail {
    pub status: u16,
    pub error: String,
    pub code: Option<String>,
    /// 그 밖에 JS 객체에 실려 있던 칸(순서 보존)
    pub extra: Map<String, Value>,
}
pub type R<T> = std::result::Result<T, Fail>;

impl Fail {
    pub fn new(status: u16, error: impl Into<String>) -> Fail {
        Fail { status, error: error.into(), code: None, extra: Map::new() }
    }
    pub fn code(mut self, code: impl Into<String>) -> Fail { self.code = Some(code.into()); self }
    pub fn with(mut self, k: &str, v: Value) -> Fail { self.extra.insert(k.into(), v); self }
    /// `{ ok:false, error }`
    pub fn body(&self) -> Value { json!({ "ok": false, "error": self.error }) }
    /// JS 객체 모양 그대로: ok, status, code?, error, extra…  (status 칸까지 싣는 라우트용 — `c.json(r, r.status)`)
    pub fn object(&self) -> Value {
        let mut m = Map::new();
        m.insert("ok".into(), json!(false));
        m.insert("status".into(), json!(self.status));
        if let Some(c) = &self.code { m.insert("code".into(), json!(c)); }
        m.insert("error".into(), json!(self.error));
        for (k, v) in &self.extra { m.insert(k.clone(), v.clone()); }
        Value::Object(m)
    }
    /// `{ ok:false, error, code? , extra… }` (status 없이)
    pub fn body_full(&self) -> Value {
        let mut m = Map::new();
        m.insert("ok".into(), json!(false));
        if let Some(c) = &self.code { m.insert("code".into(), json!(c)); }
        m.insert("error".into(), json!(self.error));
        for (k, v) in &self.extra { m.insert(k.clone(), v.clone()); }
        Value::Object(m)
    }
    pub fn resp(&self) -> worker::Result<worker::Response> { json_resp(&self.body(), self.status) }
    /// `{ ok:false, error, code? }` — `c.json({ ok:false, error: u.error, code: u.code }, u.status)` 모양
    pub fn resp_ec(&self) -> worker::Result<worker::Response> {
        let mut m = Map::new();
        m.insert("ok".into(), json!(false));
        m.insert("error".into(), json!(self.error));
        if let Some(c) = &self.code { m.insert("code".into(), json!(c)); }
        json_resp(&Value::Object(m), self.status)
    }
    pub fn resp_full(&self) -> worker::Result<worker::Response> { json_resp(&self.body_full(), self.status) }
    /// 500 — JS 판에서 잡히지 않은 예외(Hono 기본 onError: text "Internal Server Error").
    pub fn internal(msg: impl Into<String>) -> Fail { Fail::new(500, msg).code("__THROW__") }
    pub fn is_throw(&self) -> bool { self.code.as_deref() == Some("__THROW__") }
}
impl From<DbErr> for Fail {
    fn from(e: DbErr) -> Fail { Fail::internal(e.0) }
}

/// 요청 하나의 컨텍스트. env 바인딩과 요청 단위 상태를 든다.
/// ★ 인증·기관 해석은 **미리 하지 않는다** — JS 판처럼 라우트가 `core::auth::require_*` 를 불러 그 결과를 쓴다
///   (공개 라우트는 인증을 안 하고, 실패 순서·문구가 라우트마다 다르기 때문). 해석 결과는 아래 `user`/`tenant` 칸에
///   마지막 값이 남는다(편의용 — 라우트는 반환값을 쓰는 것이 원칙).
pub struct Ctx {
    pub env: worker::Env,
    /// iplock.js 의 markBlocked/isBlocked(요청 객체 WeakSet) 대신.
    pub blocked: Cell<bool>,
    /// Hono 처럼 본문을 한 번 읽어 두고 다시 쓴다.
    pub body_cache: RefCell<Option<String>>,
    /// 마지막으로 해석된 로그인 사용자(requireUser/requireActor 결과).
    pub user: RefCell<Option<crate::core::auth::User>>,
    /// 마지막으로 해석된 기관(tenantFromSlug / requireInst 결과).
    pub tenant: RefCell<Option<crate::core::tenant::Tenant>>,
}

impl Ctx {
    pub fn new(env: worker::Env) -> Ctx {
        Ctx { env, blocked: Cell::new(false), body_cache: RefCell::new(None), user: RefCell::new(None), tenant: RefCell::new(None) }
    }
    fn env_js(&self) -> &JsValue { self.env.as_ref() }
    /// env 의 원시 값(바인딩·변수). 없으면 None.
    pub fn binding(&self, name: &str) -> Option<JsValue> {
        let v = js_sys::Reflect::get(self.env_js(), &JsValue::from_str(name)).ok()?;
        if v.is_undefined() || v.is_null() { None } else { Some(v) }
    }
    /// 문자열 변수·시크릿 — JS `env.X || ""` 와 같다(없거나 빈 값이면 "").
    pub fn var(&self, name: &str) -> String {
        match self.binding(name) {
            Some(v) => v.as_string().unwrap_or_else(|| {
                if let Some(f) = v.as_f64() { crate::common::val::num_to_string(f) } else if v.as_bool() == Some(true) { "true".into() } else { String::new() }
            }),
            None => String::new(),
        }
    }
    /// 이름으로 D1 바인딩(검사 없음). 기관 DB 는 이것 말고 `core::db::db_for` 를 쓴다.
    pub fn d1_raw(&self, name: &str, tenant: bool) -> Option<D1> {
        D1::from_js(self.binding(name)?, name, tenant)
    }
    /// 컨트롤 DB(env.CONTROL). 없으면 JS 판 ctl() 처럼 던진다(→ 500).
    pub fn control(&self) -> R<D1> {
        self.d1_raw("CONTROL", false)
            .ok_or_else(|| Fail::internal("컨트롤 DB 바인딩(CONTROL)이 없습니다. wrangler.toml 을 확인하십시오."))
    }
    /// 레이트 리미터(`env.CODE_RL_IP.limit({key})`). 바인딩이 없으면 None(=검사 생략).
    pub async fn rate_limit(&self, name: &str, key: &str) -> Option<bool> {
        let b = self.binding(name)?;
        let f = js_sys::Reflect::get(&b, &JsValue::from_str("limit")).ok()?;
        let f: js_sys::Function = f.dyn_into().ok()?;
        let arg = js_sys::Object::new();
        js_sys::Reflect::set(&arg, &JsValue::from_str("key"), &JsValue::from_str(key)).ok()?;
        let p = f.call1(&b, &arg).ok()?;
        let r = wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&p)).await.ok()?;
        let s = js_sys::Reflect::get(&r, &JsValue::from_str("success")).ok()?;
        Some(s.as_bool().unwrap_or(false))
    }
    /// 서비스 바인딩 호출(`env.ANALYSIS.fetch(request)`). 바인딩이 없으면 None.
    pub async fn service_fetch(&self, name: &str, req: &web_sys::Request) -> Option<std::result::Result<worker::Response, String>> {
        let b = self.binding(name)?;
        let f = js_sys::Reflect::get(&b, &JsValue::from_str("fetch")).ok()?;
        let f: js_sys::Function = f.dyn_into().ok()?;
        let p = match f.call1(&b, req) { Ok(p) => p, Err(e) => return Some(Err(d1::js_err_msg(&e))) };
        match wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&p)).await {
            Ok(r) => Some(Ok(worker::Response::from(r.unchecked_into::<web_sys::Response>()))),
            Err(e) => Some(Err(d1::js_err_msg(&e))),
        }
    }
    /// 요청 본문 텍스트(한 번만 읽고 보관).
    pub async fn body_text(&self, req: &mut worker::Request) -> String {
        if let Some(s) = self.body_cache.borrow().as_ref() { return s.clone(); }
        let s = req.text().await.unwrap_or_default();
        *self.body_cache.borrow_mut() = Some(s.clone());
        s
    }
    /// Hono `c.req.json()` — 본문을 JSON 으로. 깨졌으면 Err(()).
    pub async fn body_json(&self, req: &mut worker::Request) -> std::result::Result<Value, ()> {
        let t = self.body_text(req).await;
        serde_json::from_str::<Value>(&t).map_err(|_| ())
    }
}
