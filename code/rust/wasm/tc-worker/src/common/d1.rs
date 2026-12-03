//! D1 바인딩 — workers-rs 의 `D1Database` 대신 **덕 타이핑** extern 을 쓴다.
//! 이유: workers-rs 는 바인딩의 생성자 이름("D1Database")을 검사해서, node:sqlite 위의 시험 shim
//! (`test/d1-shim.mjs`)을 거절한다. JS 판 db.js 처럼 `typeof bound.prepare === "function"` 만 본다.
use serde_json::Value;
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = Object)]
    #[derive(Clone)]
    pub type JsD1;
    #[wasm_bindgen(method, catch, js_name = prepare)]
    fn js_prepare(this: &JsD1, sql: &str) -> Result<JsStmt, JsValue>;
    #[wasm_bindgen(method, catch, js_name = batch)]
    fn js_batch(this: &JsD1, stmts: &js_sys::Array) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(js_name = Object)]
    #[derive(Clone)]
    pub type JsStmt;
    #[wasm_bindgen(method, catch, variadic, js_name = bind)]
    fn js_bind(this: &JsStmt, args: &js_sys::Array) -> Result<JsStmt, JsValue>;
    #[wasm_bindgen(method, catch, js_name = first)]
    fn js_first(this: &JsStmt) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = all)]
    fn js_all(this: &JsStmt) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = run)]
    fn js_run(this: &JsStmt) -> Result<JsValue, JsValue>;
}

/// D1 오류 = JS 오류 문구(`e.message`). JS 판의 `/no such column/i.test(e.message)` 가름을 그대로 쓰려고 문자열로 둔다.
#[derive(Debug, Clone)]
pub struct DbErr(pub String);
impl std::fmt::Display for DbErr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(&self.0) }
}
impl DbErr {
    pub fn no_such_column(&self) -> bool { self.0.to_lowercase().contains("no such column") }
    pub fn no_such_table(&self) -> bool { self.0.to_lowercase().contains("no such table") }
}
impl From<DbErr> for worker::Error {
    fn from(e: DbErr) -> Self { worker::Error::RustError(e.0) }
}

pub fn js_err_msg(e: &JsValue) -> String {
    if let Some(s) = e.as_string() { return s; }
    if let Ok(m) = js_sys::Reflect::get(e, &JsValue::from_str("message")) {
        if let Some(s) = m.as_string() { return s; }
    }
    format!("{:?}", e)
}
fn derr(e: JsValue) -> DbErr { DbErr(js_err_msg(&e)) }

/// serde_json 값 → D1 bind 인자. JS 판이 넘기던 원시값(문자열·수·null·불리언)과 같은 모양.
pub fn to_js(v: &Value) -> JsValue {
    match v {
        Value::Null => JsValue::NULL,
        Value::Bool(b) => JsValue::from_bool(*b),
        Value::Number(n) => JsValue::from_f64(n.as_f64().unwrap_or(0.0)),
        Value::String(s) => JsValue::from_str(s),
        other => JsValue::from_str(&other.to_string()),
    }
}

/// JS 값 → serde_json(칸 순서 보존). 정수로 떨어지는 수는 정수로.
pub fn from_js(v: &JsValue) -> Value {
    if v.is_null() || v.is_undefined() { return Value::Null; }
    serde_wasm_bindgen::from_value::<Value>(v.clone()).unwrap_or(Value::Null)
}

async fn settle(p: Result<JsValue, JsValue>) -> Result<JsValue, DbErr> {
    let v = p.map_err(derr)?;
    if v.is_instance_of::<js_sys::Promise>() {
        JsFuture::from(v.unchecked_into::<js_sys::Promise>()).await.map_err(derr)
    } else if js_sys::Reflect::get(&v, &JsValue::from_str("then")).map(|t| t.is_function()).unwrap_or(false) {
        JsFuture::from(js_sys::Promise::resolve(&v)).await.map_err(derr)
    } else {
        Ok(v)
    }
}

/// 준비된 질의 하나(batch 에 넣는 단위).
#[derive(Clone)]
pub struct Stmt(pub JsStmt);

/// D1 핸들. 기관 DB 는 `core::db::db_for` 로만 얻는다(JS 판 db.js 규율). 컨트롤 DB 는 `Ctx::control()`.
#[derive(Clone)]
pub struct D1 {
    pub raw: JsD1,
    /// 바인딩 이름(로그·오류 문구용)
    pub binding: String,
    /// 기관 DB 래퍼면 true — SQL 에 옛 `:inst` 조건이 남아 있으면 던진다(db.js wrap 과 같다).
    pub tenant: bool,
}

impl D1 {
    pub fn from_js(v: JsValue, binding: &str, tenant: bool) -> Option<D1> {
        if v.is_undefined() || v.is_null() || !v.is_object() { return None; }
        let p = js_sys::Reflect::get(&v, &JsValue::from_str("prepare")).ok()?;
        if !p.is_function() { return None; }
        Some(D1 { raw: v.unchecked_into(), binding: binding.to_string(), tenant })
    }

    /// batch() 에 넣을 준비질의.
    pub fn stmt(&self, sql: &str, binds: &[Value]) -> Result<Stmt, DbErr> {
        if self.tenant && sql.contains(":inst") {
            let flat: String = sql.split_whitespace().collect::<Vec<_>>().join(" ");
            let cut: String = flat.chars().take(90).collect();
            return Err(DbErr(format!(
                "SQL 에 옛 기관 조건(:inst)이 남아 있습니다 — 기관마다 DB 가 따로라 그 조건은 없어야 합니다: {cut}"
            )));
        }
        let st = self.raw.js_prepare(sql).map_err(derr)?;
        let arr = js_sys::Array::new();
        for b in binds { arr.push(&to_js(b)); }
        let st = st.js_bind(&arr).map_err(derr)?;
        Ok(Stmt(st))
    }

    /// 한 행(없으면 None).
    pub async fn one(&self, sql: &str, binds: &[Value]) -> Result<Option<Value>, DbErr> {
        let s = self.stmt(sql, binds)?;
        let v = settle(s.0.js_first()).await?;
        let r = from_js(&v);
        Ok(if r.is_null() { None } else { Some(r) })
    }

    /// 전체 행(`.results || []`).
    pub async fn all(&self, sql: &str, binds: &[Value]) -> Result<Vec<Value>, DbErr> {
        let s = self.stmt(sql, binds)?;
        let v = settle(s.0.js_all()).await?;
        let res = js_sys::Reflect::get(&v, &JsValue::from_str("results")).unwrap_or(JsValue::UNDEFINED);
        match from_js(&res) { Value::Array(a) => Ok(a), _ => Ok(vec![]) }
    }

    /// 실행. 돌려주는 값은 D1 run() 결과 그대로({success, meta:{changes,last_row_id}}).
    pub async fn run(&self, sql: &str, binds: &[Value]) -> Result<Value, DbErr> {
        let s = self.stmt(sql, binds)?;
        let v = settle(s.0.js_run()).await?;
        Ok(from_js(&v))
    }

    /// 원자 단위(D1 은 대화형 트랜잭션이 없다).
    pub async fn batch(&self, stmts: Vec<Stmt>) -> Result<Vec<Value>, DbErr> {
        let arr = js_sys::Array::new();
        for s in &stmts { arr.push(&s.0); }
        let v = settle(self.raw.js_batch(&arr)).await?;
        match from_js(&v) { Value::Array(a) => Ok(a), _ => Ok(vec![]) }
    }
}

/// run() 결과에서 meta.changes.
pub fn changes(run: &Value) -> i64 { run.pointer("/meta/changes").and_then(|v| v.as_f64()).unwrap_or(0.0) as i64 }
/// run() 결과에서 meta.last_row_id.
pub fn last_row_id(run: &Value) -> i64 { run.pointer("/meta/last_row_id").and_then(|v| v.as_f64()).unwrap_or(0.0) as i64 }

/// 바인드 인자 목록을 짧게: `args![a, b, c]` (각 항목은 `serde_json::json!` 로 바뀐다).
#[macro_export]
macro_rules! args {
    () => { &[] as &[serde_json::Value] };
    ($($x:expr),+ $(,)?) => { &[$(serde_json::json!($x)),+][..] };
}
