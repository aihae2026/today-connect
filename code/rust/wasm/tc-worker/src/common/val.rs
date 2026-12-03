//! JS 값 의미론 도우미 — D1 행·요청 본문을 serde_json::Value 로 다루면서 JS 의 `String(x || "")`,
//! 참·거짓 판정, `Number(x)` 같은 변환을 같은 결과로 낸다.
use serde_json::Value;

/// JS 의 참(truthy) 판정.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => { let f = n.as_f64().unwrap_or(0.0); f != 0.0 && !f.is_nan() }
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
/// JS `String(n)` 의 수 표기(정수면 소수점 없이).
pub fn num_to_string(f: f64) -> String {
    if f.is_nan() { return "NaN".into(); }
    if f.is_infinite() { return if f > 0.0 { "Infinity".into() } else { "-Infinity".into() }; }
    if f == f.trunc() && f.abs() < 1e21 { return format!("{}", f as i64); }
    let s = format!("{}", f);
    s
}
/// JS `String(v)` (null→"null", undefined 는 Value 에 없음).
pub fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => num_to_string(n.as_f64().unwrap_or(0.0)),
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}
/// JS `String(v || "")`
pub fn s_or(v: Option<&Value>) -> String {
    match v { Some(x) if truthy(x) => js_string(x), _ => String::new() }
}
/// JS `Number(v)` (객체·배열은 NaN 근사).
pub fn js_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => if *b { 1.0 } else { 0.0 },
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() { return 0.0; }
            if let Some(h) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) { return i64::from_str_radix(h, 16).map(|x| x as f64).unwrap_or(f64::NAN); }
            if t == "Infinity" || t == "+Infinity" { return f64::INFINITY; }
            if t == "-Infinity" { return f64::NEG_INFINITY; }
            if t.chars().any(|c| c.is_ascii_alphabetic() && c != 'e' && c != 'E') { return f64::NAN; }
            t.parse::<f64>().unwrap_or(f64::NAN)
        }
        Some(Value::Array(a)) => if a.is_empty() { 0.0 } else if a.len() == 1 { js_number(Some(&a[0])) } else { f64::NAN },
        Some(Value::Object(_)) => f64::NAN,
    }
}
/// `Number.isInteger(x)`
pub fn is_int(f: f64) -> bool { f.is_finite() && f == f.trunc() }

/// 행 접근 도우미.
pub trait Row {
    fn g(&self, k: &str) -> Option<&Value>;
    /// `String(row.k || "")`
    fn s(&self, k: &str) -> String { s_or(self.g(k)) }
    /// `row.k || null` 을 Option<String> 으로
    fn so(&self, k: &str) -> Option<String> { let s = self.s(k); if s.is_empty() { None } else { Some(s) } }
    /// `Number(row.k)`
    fn n(&self, k: &str) -> f64 { js_number(self.g(k)) }
    /// `!!row.k`
    fn t(&self, k: &str) -> bool { self.g(k).map(truthy).unwrap_or(false) }
    /// 값 그대로(없으면 Null)
    fn v(&self, k: &str) -> Value { self.g(k).cloned().unwrap_or(Value::Null) }
}
impl Row for Value {
    fn g(&self, k: &str) -> Option<&Value> { self.as_object().and_then(|m| m.get(k)).filter(|v| !v.is_null() || true) }
}
impl Row for Option<Value> {
    fn g(&self, k: &str) -> Option<&Value> { self.as_ref().and_then(|v| v.as_object()).and_then(|m| m.get(k)) }
}

/// 배열 첨자 모양의 키("0", "12" — 앞자리 0 없음, 2^32-1 미만)인가.
pub fn is_index_key(k: &str) -> bool {
    !k.is_empty() && k.len() <= 10 && k.bytes().all(|c| c.is_ascii_digit()) && (k == "0" || !k.starts_with('0')) && k.parse::<u64>().map(|n| n < 4294967295).unwrap_or(false)
}
/// JS 객체 키 순서로 다시 세운다 — 첨자 모양 키가 먼저(오름차순), 나머지는 넣은 순서.
pub fn js_key_order(m: serde_json::Map<String, Value>) -> serde_json::Map<String, Value> {
    if !m.keys().any(|k| is_index_key(k)) { return m; }
    let mut idx: Vec<(u64, String, Value)> = vec![];
    let mut rest = serde_json::Map::new();
    for (k, v) in m { if is_index_key(&k) { idx.push((k.parse().unwrap(), k, v)); } else { rest.insert(k, v); } }
    idx.sort_by_key(|x| x.0);
    let mut out = serde_json::Map::new();
    for (_, k, v) in idx { out.insert(k, v); }
    for (k, v) in rest { out.insert(k, v); }
    out
}
/// JS `String(s).length` (UTF-16 길이)
pub fn js_len(s: &str) -> usize { s.encode_utf16().count() }
/// 객체 칸 꺼내기(없거나 객체가 아니면 Null)
pub fn field(v: &Value, k: &str) -> Value { v.as_object().and_then(|m| m.get(k)).cloned().unwrap_or(Value::Null) }
/// `k in obj`
pub fn has_key(v: &Value, k: &str) -> bool { v.as_object().map(|m| m.contains_key(k)).unwrap_or(false) }
