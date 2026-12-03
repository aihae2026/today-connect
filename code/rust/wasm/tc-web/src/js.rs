//! JS 와 같은 결과가 필요한 곳의 도우미(rust/crates/tc-pc/src/js.rs 에서 필요한 것만 가져왔다).
//! + 경계 인코딩: JS 문자열의 **짝 없는 서로게이트**를 잃지 않으려고, 들어올 때 U+10F000+(cp-0xD800) 표지로
//!   바꾸고 나갈 때 다시 `\udXXX` 로 적는다(JSON.parse 가 되살린다). 바이트로 나갈 때는 TextEncoder 처럼 U+FFFD.
use serde_json::Value;

pub const LONE_BASE: u32 = 0x10F000;
/// 유한하지 않은 수(NaN·±Infinity)는 JSON 에 없으므로 래퍼가 "\u{10FFFE}NaN" 같은 표지 글자로 보낸다(돌아갈 때도 같다).
pub const SPECIAL_NUM: char = '\u{10FFFE}';
pub fn special_num(v: &Value) -> Option<f64> {
    let s = v.as_str()?.strip_prefix(SPECIAL_NUM)?;
    Some(match s {
        "NaN" => f64::NAN,
        "Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ => return None,
    })
}
/// callU 경계에서만 쓰는 undefined 표지("\u{10FFFE}undefined"). 없는 속성은 jget 이 이것을 돌려준다.
pub const UNDEF_TXT: &str = "\u{10FFFE}undefined";
pub static UNDEF: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| Value::String(UNDEF_TXT.to_string()));
pub fn is_undef(v: &Value) -> bool {
    v.as_str() == Some(UNDEF_TXT)
}
/// v == null (null 또는 undefined)
pub fn nullish(v: &Value) -> bool {
    v.is_null() || is_undef(v)
}
/// JS 의 v[k] — 없으면 undefined.
pub fn jget<'a>(v: &'a Value, k: &str) -> &'a Value {
    match v {
        Value::Object(m) => m.get(k).unwrap_or(&UNDEF),
        Value::Array(a) => k.parse::<usize>().ok().and_then(|i| a.get(i)).unwrap_or(&UNDEF),
        _ => &UNDEF,
    }
}
pub fn jidx(v: &Value, i: f64) -> &Value {
    if i >= 0.0 && i.fract() == 0.0 {
        if let Value::Array(a) = v {
            return a.get(i as usize).unwrap_or(&UNDEF);
        }
        if let Value::Object(m) = v {
            return m.get(&num_str(i)).unwrap_or(&UNDEF);
        }
    }
    &UNDEF
}
/// HTML 이스케이프(index.html esc 와 바이트까지 같게 — ' 는 &#39;).
pub fn esc(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '"' => o.push_str("&quot;"),
            '\'' => o.push_str("&#39;"),
            c => o.push(c),
        }
    }
    o
}
/// esc(String(v))
pub fn escv(v: &Value) -> String {
    esc(&to_js_string(v))
}
/// JS typeof v === "number"
pub fn is_num(v: &Value) -> bool {
    v.is_number() || special_num(v).is_some()
}
pub fn is_lone_marker(c: char) -> bool {
    (LONE_BASE..LONE_BASE + 0x800).contains(&(c as u32))
}

/// JSON.stringify 가 낸 텍스트에서 짝 없는 `\udXXX` 이스케이프를 표지 문자로 바꾼다(serde_json 은 거부한다).
pub fn fix_lone_surrogates(s: &str) -> std::borrow::Cow<'_, str> {
    if !s.contains("\\u") {
        return std::borrow::Cow::Borrowed(s);
    }
    let b = s.as_bytes();
    let hex4 = |i: usize| -> Option<u32> {
        if i + 4 <= b.len() {
            u32::from_str_radix(std::str::from_utf8(&b[i..i + 4]).ok()?, 16).ok()
        } else {
            None
        }
    };
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    let mut last = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            if b[i + 1] == b'u' {
                if let Some(cp) = hex4(i + 2) {
                    if (0xD800..0xDC00).contains(&cp) {
                        let paired = i + 7 < b.len() && b[i + 6] == b'\\' && b[i + 7] == b'u' && hex4(i + 8).map(|x| (0xDC00..0xE000).contains(&x)).unwrap_or(false);
                        if paired {
                            i += 12;
                            continue;
                        }
                    }
                    if (0xD800..0xE000).contains(&cp) {
                        out.push_str(&s[last..i]);
                        out.push(char::from_u32(LONE_BASE + (cp - 0xD800)).unwrap());
                        i += 6;
                        last = i;
                        continue;
                    }
                }
                i += 6;
                continue;
            }
            i += 2;
            continue;
        }
        i += 1;
    }
    if last == 0 {
        return std::borrow::Cow::Borrowed(s);
    }
    out.push_str(&s[last..]);
    std::borrow::Cow::Owned(out)
}
pub fn parse(s: &str) -> Value {
    serde_json::from_str(&fix_lone_surrogates(s)).unwrap_or(Value::Null)
}
/// 문자열 → 바이트(TextEncoder 와 같게: 짝 없는 서로게이트는 U+FFFD).
pub fn utf8(s: &str) -> Vec<u8> {
    if !s.chars().any(is_lone_marker) {
        return s.as_bytes().to_vec();
    }
    s.chars().map(|c| if is_lone_marker(c) { '\u{FFFD}' } else { c }).collect::<String>().into_bytes()
}

/// JS String.prototype.trim 의 공백(Rust trim 과 U+0085·U+FEFF 에서 다르다).
pub fn is_js_ws(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
pub fn jtrim(s: &str) -> &str {
    s.trim_matches(is_js_ws)
}
/// 정규식에서 JS `\s` 대신 쓰는 문자 집합.
pub const WS: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

/// JS Number#toString (유한수).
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
    let mut e = format!("{:e}", f.abs());
    // 17자리가 필요한 값은 후보가 둘일 수 있다 — JS 는 가장 가까운 것(같으면 짝수)을 고른다 = 정확 반올림한 17자리.
    if e.split_once('e').map(|(m, _)| m.chars().filter(|c| c.is_ascii_digit()).count() >= 17).unwrap_or(false) {
        e = format!("{:.16e}", f.abs());
    }
    let (mant, exp) = e.split_once('e').unwrap();
    let exp: i32 = exp.parse().unwrap();
    let digits: String = mant.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exp + 1;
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
            c if is_lone_marker(c) => out.push_str(&format!("\\u{:04x}", c as u32 - LONE_BASE + 0xD800)),
            c => out.push(c),
        }
    }
    out.push('"');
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
/// `JSON.stringify(v)` — 표지 문자는 `\udXXX` 로 되돌린다.
pub fn stringify(v: &Value) -> String {
    let mut o = String::new();
    write_value(&mut o, v);
    o
}
/// JS `String(v)`.
pub fn to_js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number_str(n),
        Value::String(s) => match special_num(v) {
            Some(f) => num_str(f),
            None if s == UNDEF_TXT => "undefined".into(),
            None => s.clone(),
        },
        Value::Array(a) => a.iter().map(|x| if nullish(x) { String::new() } else { to_js_string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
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
        Value::String(s) => !s.is_empty() && s != UNDEF_TXT && special_num(v).map(|f| !f.is_nan()).unwrap_or(true),
        _ => true,
    }
}
/// 정수면 i64 로.
pub fn num(f: f64) -> Value {
    if !f.is_finite() {
        return Value::String(format!("{}{}", SPECIAL_NUM, num_str(f)));
    }
    if f.fract() == 0.0 && f.abs() < 9.0e15 {
        Value::from(f as i64)
    } else {
        serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null)
    }
}
static NULL: Value = Value::Null;
pub fn get<'a>(v: &'a Value, k: &str) -> &'a Value {
    v.get(k).unwrap_or(&NULL)
}
/// KST(UTC+9) 날짜 — ms 는 JS Date.now().
pub fn kst_today_ms(ms: f64) -> String {
    let days = ((ms + 9.0 * 3600.0 * 1000.0) / 86400000.0).floor() as i64;
    iso_of_epoch_days(days)
}
pub fn iso_of_epoch_days(days: i64) -> String {
    let d = chrono::NaiveDate::from_ymd_opt(1970, 1, 1).unwrap() + chrono::Duration::days(days);
    d.format("%Y-%m-%d").to_string()
}
pub trait JsTrim {
    fn jt(&self) -> &str;
}
impl JsTrim for str {
    fn jt(&self) -> &str {
        jtrim(self)
    }
}
impl JsTrim for String {
    fn jt(&self) -> &str {
        jtrim(self)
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
        Value::String(s) if s == UNDEF_TXT => f64::NAN,
        Value::String(s) => special_num(v).unwrap_or_else(|| str_to_number(s)),
        Value::Array(a) => match a.len() {
            0 => 0.0,
            1 => to_number(&Value::String(to_js_string(&a[0]))),
            _ => f64::NAN,
        },
        Value::Object(_) => f64::NAN,
    }
}
/// JS StringToNumber.
pub fn str_to_number(s: &str) -> f64 {
    let t = jtrim(s);
    if t.is_empty() {
        return 0.0;
    }
    for (p, r) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(h) = t.strip_prefix(p) {
            if h.is_empty() || !h.chars().all(|c| c.is_digit(r)) {
                return f64::NAN;
            }
            return h.chars().fold(0f64, |a, c| a * r as f64 + c.to_digit(r).unwrap() as f64);
        }
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    // StrDecimalLiteral: [+-] (digits [. digits] | . digits) [eE [+-] digits]
    let b = t.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    let ds = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let int_digits = i - ds;
    let mut frac_digits = 0;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let fs = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        frac_digits = i - fs;
    }
    if int_digits + frac_digits == 0 {
        return f64::NAN;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let es = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == es {
            return f64::NAN;
        }
    }
    if i != b.len() {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}
/// JS Math.round.
pub fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}
/// UTF-16 단위 → 문자열(짝 없는 서로게이트는 표지 문자로).
pub fn from_u16(u: &[u16]) -> String {
    char::decode_utf16(u.iter().copied()).map(|r| r.unwrap_or_else(|e| char::from_u32(LONE_BASE + (e.unpaired_surrogate() as u32 - 0xD800)).unwrap())).collect()
}
/// JS 문자열 → UTF-16(표지 문자는 서로게이트 하나로).
pub fn to_u16(s: &str) -> Vec<u16> {
    let mut v = Vec::with_capacity(s.len());
    for c in s.chars() {
        if is_lone_marker(c) {
            v.push((c as u32 - LONE_BASE + 0xD800) as u16);
        } else {
            let mut b = [0u16; 2];
            v.extend_from_slice(c.encode_utf16(&mut b));
        }
    }
    v
}
/// JS s.slice(a, b) (UTF-16 단위).
pub fn slice16(s: &str, a: usize, b: usize) -> String {
    let u = to_u16(s);
    let e = b.min(u.len());
    from_u16(&u[a.min(e)..e])
}
pub fn len16(s: &str) -> usize {
    to_u16(s).len()
}
/// JS str.replace(/literal/g, replacement) — 대체 문자열의 $$·$&·$`·$' 를 JS 처럼 푼다(잡는 묶음이 없으므로 $n 은 글자 그대로).
pub fn replace_all_js(s: &str, pat: &str, rep: &str) -> String {
    if pat.is_empty() || !s.contains(pat) {
        return s.to_string();
    }
    let mut out = String::new();
    let mut last = 0;
    for (i, m) in s.match_indices(pat) {
        out.push_str(&s[last..i]);
        let mut it = rep.chars().peekable();
        while let Some(c) = it.next() {
            if c == '$' {
                match it.peek().copied() {
                    Some('$') => {
                        out.push('$');
                        it.next();
                    }
                    Some('&') => {
                        out.push_str(m);
                        it.next();
                    }
                    Some('`') => {
                        out.push_str(&s[..i]);
                        it.next();
                    }
                    Some('\'') => {
                        out.push_str(&s[i + m.len()..]);
                        it.next();
                    }
                    _ => out.push('$'),
                }
            } else {
                out.push(c);
            }
        }
        last = i + m.len();
    }
    out.push_str(&s[last..]);
    out
}
