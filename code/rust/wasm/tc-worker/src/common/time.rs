//! 시각·날짜(KST) 도구 — JS `Date` 를 그대로 써서 JS 판과 같은 값을 낸다.
use wasm_bindgen::JsValue;

/// `Date.now()`
pub fn now_ms() -> f64 { js_sys::Date::now() }
/// `new Date(ms).toISOString()`
pub fn iso(ms: f64) -> String { js_sys::Date::new(&JsValue::from_f64(ms)).to_iso_string().into() }
/// `new Date().toISOString()`
pub fn now_iso() -> String { iso(now_ms()) }
/// KST 오늘 `YYYY-MM-DD` — `new Date(Date.now() + 9h).toISOString().slice(0,10)`
pub fn kst_today() -> String { iso(now_ms() + 9.0 * 3600e3)[..10].to_string() }
/// KST 시(0~23)
pub fn kst_hour() -> u32 { iso(now_ms() + 9.0 * 3600e3)[11..13].parse().unwrap_or(0) }
/// `Date.parse(s)` (실패면 NaN)
pub fn parse_ms(s: &str) -> f64 { js_sys::Date::parse(s) }
/// `YYYY-MM-DD` 에 n 일 더하기(UTC 기준) — `new Date(Date.parse(d)+n*864e5).toISOString().slice(0,10)`
pub fn add_days(date: &str, n: i64) -> String {
    let ms = parse_ms(date);
    if ms.is_nan() { return String::new(); }
    iso(ms + n as f64 * 86_400_000.0)[..10].to_string()
}
/// `new Date(date+'T00:00:00Z').getUTCDay()` (0=일). 잘못된 날짜면 None.
pub fn weekday(date: &str) -> Option<u32> {
    let ms = parse_ms(&format!("{date}T00:00:00Z"));
    if ms.is_nan() { return None; }
    Some(js_sys::Date::new(&JsValue::from_f64(ms)).get_utc_day())
}
