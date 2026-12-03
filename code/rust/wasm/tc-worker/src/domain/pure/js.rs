//! (rust/crates/tc-pc/src/js.rs 에서 가져와 워커용으로 시각 함수만 바꿨다)
//! JS 와 바이트 단위로 같은 결과가 필요한 곳의 도우미.
//! - `stringify`: `JSON.stringify` 와 같은 출력(키 순서 = 삽입 순서, 숫자 표기 = JS Number#toString, 비 ASCII 는 그대로).
//! - `num_str`: JS `String(number)`.
//! - 날짜: `toISOString()` 모양(밀리초 + Z), KST(UTC+9 고정) 날짜.

use chrono::{DateTime, SecondsFormat, TimeZone, Utc};
use serde_json::{Map, Value};

pub type Row = Map<String, Value>;

/// JS Number#toString (유한수). NaN/Infinity 는 JSON 에서 null 이므로 여기선 "NaN"/"Infinity".
pub fn num_str(f: f64) -> String {
    if f.is_nan() {
        return "NaN".into();
    }
    if f.is_infinite() {
        return if f > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if f == 0.0 {
        return "0".into();
    }
    if f.fract() == 0.0 && f.abs() < 1e21 {
        return format!("{}", f as i128);
    }
    // 가장 짧은 왕복 표기의 자릿수·지수를 얻는다.
    let e = format!("{:e}", f.abs());
    let (mant, exp) = e.split_once('e').unwrap();
    let exp: i32 = exp.parse().unwrap();
    let digits: String = mant.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exp + 1; // 소수점 위치
    let sign = if f < 0.0 { "-" } else { "" };
    let body = if k <= n && n <= 21 {
        format!("{}{}", digits, "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{}", "0".repeat((-n) as usize), digits)
    } else {
        let e1 = n - 1;
        let es = if e1 >= 0 { format!("+{}", e1) } else { format!("{}", e1) };
        if k == 1 {
            format!("{}e{}", digits, es)
        } else {
            format!("{}.{}e{}", &digits[..1], &digits[1..], es)
        }
    };
    format!("{}{}", sign, body)
}

pub fn number_str(n: &serde_json::Number) -> String {
    if let Some(i) = n.as_i64() {
        return i.to_string();
    }
    if let Some(u) = n.as_u64() {
        return u.to_string();
    }
    num_str(n.as_f64().unwrap_or(f64::NAN))
}

fn quote_into(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

pub fn quote(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    quote_into(&mut o, s);
    o
}

fn write_value(out: &mut String, v: &Value) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(0.0);
            if n.is_f64() && !f.is_finite() {
                out.push_str("null")
            } else {
                out.push_str(&number_str(n))
            }
        }
        Value::String(s) => quote_into(out, s),
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(out, x);
            }
            out.push(']');
        }
        Value::Object(m) => {
            out.push('{');
            let mut first = true;
            for (k, x) in m {
                if !first {
                    out.push(',');
                }
                first = false;
                quote_into(out, k);
                out.push(':');
                write_value(out, x);
            }
            out.push('}');
        }
    }
}

/// `JSON.stringify(v)` (들여쓰기 없음).
pub fn stringify(v: &Value) -> String {
    let mut o = String::new();
    write_value(&mut o, v);
    o
}

/// `JSON.stringify(v, null, 2)`.
pub fn stringify_pretty(v: &Value) -> String {
    fn w(out: &mut String, v: &Value, ind: usize) {
        match v {
            Value::Array(a) if !a.is_empty() => {
                out.push_str("[\n");
                for (i, x) in a.iter().enumerate() {
                    out.push_str(&" ".repeat(ind + 2));
                    w(out, x, ind + 2);
                    if i + 1 < a.len() {
                        out.push(',');
                    }
                    out.push('\n');
                }
                out.push_str(&" ".repeat(ind));
                out.push(']');
            }
            Value::Object(m) if !m.is_empty() => {
                out.push_str("{\n");
                let n = m.len();
                for (i, (k, x)) in m.iter().enumerate() {
                    out.push_str(&" ".repeat(ind + 2));
                    quote_into(out, k);
                    out.push_str(": ");
                    w(out, x, ind + 2);
                    if i + 1 < n {
                        out.push(',');
                    }
                    out.push('\n');
                }
                out.push_str(&" ".repeat(ind));
                out.push('}');
            }
            _ => write_value(out, v),
        }
    }
    let mut o = String::new();
    w(&mut o, v, 0);
    o
}

/// JS `String(v)` — 문자열은 그대로, 숫자는 JS 표기, 객체는 "[object Object]".
pub fn to_js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number_str(n),
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|x| if x.is_null() { String::new() } else { to_js_string(x) })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// JS `Number(v)`.
pub fn to_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return 0.0;
            }
            if let Some(h) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
                return i64::from_str_radix(h, 16).map(|x| x as f64).unwrap_or(f64::NAN);
            }
            if t == "Infinity" || t == "+Infinity" {
                return f64::INFINITY;
            }
            if t == "-Infinity" {
                return f64::NEG_INFINITY;
            }
            if t.chars().any(|c| c.is_alphabetic() && c != 'e' && c != 'E') {
                return f64::NAN;
            }
            t.parse::<f64>().unwrap_or(f64::NAN)
        }
        Value::Array(a) => match a.len() {
            0 => 0.0,
            1 => to_number(&a[0]),
            _ => f64::NAN,
        },
        Value::Object(_) => f64::NAN,
    }
}

/// JS 참/거짓.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(0.0);
            f != 0.0 && !f.is_nan()
        }
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// JS 문자열 길이(UTF-16 단위).
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// 정수 값을 JSON Number 로(정수면 i64).
pub fn num(f: f64) -> Value {
    if f.fract() == 0.0 && f.abs() < 9.0e15 {
        Value::from(f as i64)
    } else {
        serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null)
    }
}

pub fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}
/// 지금(밀리초). wasm(워커)에서는 JS Date.now() — chrono 의 Utc::now() 는 wasm32-unknown-unknown 에서 쓸 수 없다.
pub fn now_ms() -> i64 {
    #[cfg(target_arch = "wasm32")]
    {
        worker::js_sys::Date::now() as i64
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
    }
}
pub fn now_iso() -> String {
    iso(from_ms(now_ms()))
}
pub fn parse_iso(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&Utc)).or_else(|| {
        chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").ok().map(|d| Utc.from_utc_datetime(&d.and_hms_opt(0, 0, 0).unwrap()))
    })
}
/// `Date.parse(iso)` 밀리초.
pub fn parse_ms(s: &str) -> Option<i64> {
    parse_iso(s).map(|d| d.timestamp_millis())
}
pub fn from_ms(ms: i64) -> DateTime<Utc> {
    Utc.timestamp_millis_opt(ms).single().unwrap_or_else(|| Utc.timestamp_millis_opt(0).unwrap())
}
/// KST(UTC+9) 날짜 YYYY-MM-DD.
pub fn kst_day(t: DateTime<Utc>) -> String {
    iso(t + chrono::Duration::hours(9))[..10].to_string()
}
pub fn kst_today_ms(ms: i64) -> String {
    kst_day(from_ms(ms))
}
pub fn kst_today() -> String {
    kst_today_ms(now_ms())
}

/// 객체 키 접근 도우미.
pub fn get<'a>(v: &'a Value, k: &str) -> &'a Value {
    static NULL: Value = Value::Null;
    v.get(k).unwrap_or(&NULL)
}
pub fn s_of(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        other => Some(to_js_string(other)),
    }
}
pub fn i_of(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64)),
        _ => None,
    }
}

/// (네이티브 시험 전용 — 워커는 crate::common::wcrypto::sha256_hex)
#[cfg(not(target_arch = "wasm32"))]
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let d = Sha256::digest(bytes);
    hex(&d)
}
pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{:02x}", x)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn numbers_like_js() {
        assert_eq!(num_str(1.0), "1");
        assert_eq!(num_str(0.1), "0.1");
        assert_eq!(num_str(1.5), "1.5");
        assert_eq!(num_str(1e21), "1e+21");
        assert_eq!(num_str(1.5e-7), "1.5e-7");
        assert_eq!(num_str(0.000001), "0.000001");
        assert_eq!(num_str(123456789.125), "123456789.125");
        assert_eq!(num_str(-2.5), "-2.5");
        assert_eq!(num_str(1.0 / 3.0), "0.3333333333333333");
        assert_eq!(stringify(&serde_json::json!({"b":1,"a":[1.5,null,"한\u{1}"]})), "{\"b\":1,\"a\":[1.5,null,\"한\\u0001\"]}");
    }
}
