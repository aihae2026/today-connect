//! JS 동작을 그대로 흉내 내는 작은 도구들.
//! JSON.stringify·Number→문자열·String.prototype.trim·path.posix/win32·Buffer base64·atob/btoa·SHA-1(ETag)·Date.parse.

use serde_json::Value;

// ---------- 숫자·JSON ----------

/// JS `Number.prototype.toString()` (10진).
pub fn js_num(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if x == 0.0 {
        return "0".into();
    }
    let a = x.abs();
    if a >= 1e21 || a < 1e-6 {
        let s = format!("{:e}", x);
        // Rust: 1e21 / 1.5e-7  → JS: 1e+21 / 1.5e-7
        if let Some(pos) = s.find('e') {
            let (m, e) = s.split_at(pos);
            let e = &e[1..];
            if e.starts_with('-') {
                return format!("{m}e{e}");
            }
            return format!("{m}e+{e}");
        }
        s
    } else {
        format!("{}", x)
    }
}

fn num_to_js(n: &serde_json::Number) -> String {
    if let Some(i) = n.as_i64() {
        if i.unsigned_abs() <= (1u64 << 53) {
            return i.to_string();
        }
        return js_num(i as f64);
    }
    if let Some(u) = n.as_u64() {
        if u <= (1u64 << 53) {
            return u.to_string();
        }
        return js_num(u as f64);
    }
    js_num(n.as_f64().unwrap_or(f64::NAN))
}

/// JS `JSON.stringify(value)` (값이 이미 JSON 이므로 undefined 는 없다).
pub fn js_stringify(v: &Value) -> String {
    let mut out = String::new();
    write_json(v, &mut out);
    out
}

fn write_json(v: &Value, out: &mut String) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(0.0);
            if f.is_finite() {
                out.push_str(&num_to_js(n))
            } else {
                out.push_str("null")
            }
        }
        Value::String(s) => out.push_str(&serde_json::to_string(s).unwrap()),
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_json(x, out);
            }
            out.push(']');
        }
        Value::Object(m) => {
            out.push('{');
            for (i, (k, x)) in m.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap());
                out.push(':');
                write_json(x, out);
            }
            out.push('}');
        }
    }
}

/// JS `String(value)` — None 은 undefined.
pub fn js_string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => num_to_js(n),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|x| match x {
                Value::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// JS 참·거짓 판정.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => {
            let f = n.as_f64().unwrap_or(0.0);
            f != 0.0 && !f.is_nan()
        }
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// JS `===` (JSON 값끼리; 객체·배열은 참조 비교라 서로 다른 값으로 본다).
pub fn strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Bool(x)), Some(Value::Bool(y))) => x == y,
        (Some(Value::Number(x)), Some(Value::Number(y))) => x.as_f64() == y.as_f64(),
        (Some(Value::String(x)), Some(Value::String(y))) => x == y,
        _ => false,
    }
}

/// UTF-16 코드 단위 길이(JS `.length`).
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn js_ws(c: char) -> bool {
    matches!(
        c,
        '\u{9}' | '\u{a}' | '\u{b}' | '\u{c}' | '\u{d}' | ' ' | '\u{a0}' | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

/// JS `String.prototype.trim()`.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(js_ws)
}

/// JS `str.slice(0, n)` (UTF-16 단위, 끊긴 서로게이트는 U+FFFD 로 저장된다).
pub fn js_slice(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

// ---------- path (node:path posix / win32) ----------

fn is_sep(c: char, win: bool) -> bool {
    c == '/' || (win && c == '\\')
}

fn normalize_string(path: &str, allow_above_root: bool, win: bool) -> String {
    let sep = if win { "\\" } else { "/" };
    let mut parts: Vec<&str> = Vec::new();
    for seg in path.split(|c| is_sep(c, win)) {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if !parts.is_empty() && *parts.last().unwrap() != ".." {
                parts.pop();
            } else if allow_above_root {
                parts.push("..");
            }
            continue;
        }
        parts.push(seg);
    }
    parts.join(sep)
}

/// (device, isAbsolute, rest) for win32.
fn win_root(p: &str) -> (String, bool, String) {
    let chars: Vec<char> = p.chars().collect();
    let len = chars.len();
    if len == 0 {
        return (String::new(), false, String::new());
    }
    if is_sep(chars[0], true) {
        if len > 1 && is_sep(chars[1], true) {
            // UNC: \\server\share
            let mut j = 2;
            let last = j;
            while j < len && !is_sep(chars[j], true) {
                j += 1;
            }
            if j < len && j != last {
                let first: String = chars[last..j].iter().collect();
                while j < len && is_sep(chars[j], true) {
                    j += 1;
                }
                if j < len {
                    let last2 = j;
                    while j < len && !is_sep(chars[j], true) {
                        j += 1;
                    }
                    let share: String = chars[last2..j].iter().collect();
                    let device = format!("\\\\{first}\\{share}");
                    let rest: String = chars[j..].iter().collect();
                    return (device, true, rest);
                }
            }
            let rest: String = chars[1..].iter().collect();
            return (String::new(), true, rest);
        }
        let rest: String = chars[1..].iter().collect();
        return (String::new(), true, rest);
    }
    if len >= 2 && chars[0].is_ascii_alphabetic() && chars[1] == ':' {
        let device: String = chars[..2].iter().collect();
        if len > 2 && is_sep(chars[2], true) {
            let rest: String = chars[3..].iter().collect();
            return (device, true, rest);
        }
        let rest: String = chars[2..].iter().collect();
        return (device, false, rest);
    }
    (String::new(), false, p.to_string())
}

pub fn normalize(p: &str, win: bool) -> String {
    if p.is_empty() {
        return ".".into();
    }
    let trailing = p.chars().last().map(|c| is_sep(c, win)).unwrap_or(false);
    if !win {
        let abs = p.starts_with('/');
        let mut path = normalize_string(p, !abs, false);
        if path.is_empty() {
            if abs {
                return "/".into();
            }
            return if trailing { "./".into() } else { ".".into() };
        }
        if trailing {
            path.push('/');
        }
        return if abs { format!("/{path}") } else { path };
    }
    let (device, abs, rest) = win_root(p);
    let mut tail = normalize_string(&rest, !abs, true);
    if tail.is_empty() && !abs {
        tail = ".".into();
    }
    if !tail.is_empty() && trailing {
        tail.push('\\');
    }
    if device.is_empty() {
        return if abs { format!("\\{tail}") } else { tail };
    }
    if abs {
        format!("{device}\\{tail}")
    } else {
        format!("{device}{tail}")
    }
}

pub fn is_absolute(p: &str, win: bool) -> bool {
    if !win {
        return p.starts_with('/');
    }
    let c: Vec<char> = p.chars().take(3).collect();
    if c.is_empty() {
        return false;
    }
    if is_sep(c[0], true) {
        return true;
    }
    c.len() >= 3 && c[0].is_ascii_alphabetic() && c[1] == ':' && is_sep(c[2], true)
}

pub fn join(a: &str, b: &str, win: bool) -> String {
    let joined = match (a.is_empty(), b.is_empty()) {
        (true, true) => return ".".into(),
        (true, false) => b.to_string(),
        (false, true) => a.to_string(),
        _ => format!("{a}{}{b}", if win { "\\" } else { "/" }),
    };
    normalize(&joined, win)
}

pub fn dirname(p: &str, win: bool) -> String {
    let n = p.trim_end_matches(|c| is_sep(c, win));
    if n.is_empty() {
        return if p.is_empty() { ".".into() } else { p[..1].to_string() };
    }
    match n.rfind(|c| is_sep(c, win)) {
        Some(0) => n[..1].to_string(),
        Some(i) => {
            let d = n[..i].trim_end_matches(|c| is_sep(c, win));
            if d.is_empty() {
                n[..1].to_string()
            } else if win && d.len() == 2 && d.ends_with(':') {
                n[..=i].to_string()
            } else {
                d.to_string()
            }
        }
        None => {
            if win && n.len() >= 2 && n.as_bytes()[1] == b':' {
                n[..2].to_string()
            } else {
                ".".into()
            }
        }
    }
}

pub fn basename(p: &str, win: bool) -> String {
    let n = p.trim_end_matches(|c| is_sep(c, win));
    match n.rfind(|c| is_sep(c, win)) {
        Some(i) => n[i + 1..].to_string(),
        None => n.to_string(),
    }
}

fn resolve(p: &str, win: bool) -> String {
    let s = if is_absolute(p, win) {
        if win {
            let (device, _, _) = win_root(p);
            if device.is_empty() {
                // 드라이브 없는 루트: 현재 드라이브를 붙인다.
                let cwd = std::env::current_dir().map(|c| c.to_string_lossy().into_owned()).unwrap_or_default();
                let (d, _, _) = win_root(&cwd);
                format!("{d}{p}")
            } else {
                p.to_string()
            }
        } else {
            p.to_string()
        }
    } else {
        let cwd = std::env::current_dir().map(|c| c.to_string_lossy().into_owned()).unwrap_or_default();
        format!("{cwd}{}{p}", if win { "\\" } else { "/" })
    };
    normalize(&s, win)
}

fn root_len(p: &str, win: bool) -> usize {
    if !win {
        return if p.starts_with('/') { 1 } else { 0 };
    }
    let (device, abs, _) = win_root(p);
    device.len() + if abs { 1 } else { 0 }
}

/// service.mjs samePath — 같은 폴더인지(win32 는 대소문자 무시).
pub fn same_path(a: &str, b: &str, win: bool) -> bool {
    let norm = |v: &str| {
        let mut r = resolve(v, win);
        if r.len() > root_len(&r, win) {
            let keep = root_len(&r, win);
            let t = r[keep..].trim_end_matches(|c| is_sep(c, win)).to_string();
            r = format!("{}{}", &r[..keep], t);
        }
        if win {
            r.to_lowercase()
        } else {
            r
        }
    };
    norm(a) == norm(b)
}

// ---------- base64 ----------

use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD};
use base64::engine::DecodePaddingMode;
use base64::Engine;

const LENIENT: GeneralPurpose = GeneralPurpose::new(
    &base64::alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

pub fn b64(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// Node `Buffer.from(s, 'base64')` — 관대한 해석(url-safe 허용, 잘못된 글자 무시, '=' 에서 멈춤).
pub fn buffer_from_b64(s: &str) -> Vec<u8> {
    let mut clean = String::new();
    for c in s.chars() {
        match c {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '+' | '/' => clean.push(c),
            '-' => clean.push('+'),
            '_' => clean.push('/'),
            '=' => break,
            _ => {}
        }
    }
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    LENIENT.decode(clean.as_bytes()).unwrap_or_default()
}

/// 브라우저 `atob` (forgiving-base64) — 실패면 None.
pub fn atob(s: &str) -> Option<Vec<u8>> {
    let mut t: String = s.chars().filter(|c| !matches!(c, '\t' | '\n' | '\x0c' | '\r' | ' ')).collect();
    if t.len() % 4 == 0 {
        if t.ends_with("==") {
            t.truncate(t.len() - 2);
        } else if t.ends_with('=') {
            t.truncate(t.len() - 1);
        }
    }
    if t.len() % 4 == 1 {
        return None;
    }
    if !t.chars().all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/') {
        return None;
    }
    LENIENT.decode(t.as_bytes()).ok()
}

// ---------- SHA-1 (Express ETag 용) ----------

pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let mut msg = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[4 * i], chunk[4 * i + 1], chunk[4 * i + 2], chunk[4 * i + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let temp = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(*wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (i, v) in h.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

/// Express 기본 약한 ETag: W/"<길이16진>-<sha1 base64 앞 27자>"
pub fn express_etag(body: &[u8]) -> String {
    if body.is_empty() {
        return "W/\"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk\"".into();
    }
    let h = b64(&sha1(body));
    format!("W/\"{:x}-{}\"", body.len(), &h[..27])
}

// ---------- 시각 ----------

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn iso_from_ms(ms: i64) -> String {
    use chrono::TimeZone;
    match chrono::Utc.timestamp_millis_opt(ms) {
        chrono::LocalResult::Single(t) => t.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        _ => String::new(),
    }
}

pub fn now_iso() -> String {
    iso_from_ms(now_ms())
}

/// JS `Date.parse` 의 ISO 형식(ES Date Time String Format) 부분. 오프셋이 없으면 지역 시각.
pub fn date_parse(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let mut i = 0;
    let num = |i: &mut usize, n: usize| -> Option<i64> {
        if *i + n > b.len() || !b[*i..*i + n].iter().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let v = std::str::from_utf8(&b[*i..*i + n]).ok()?.parse().ok()?;
        *i += n;
        Some(v)
    };
    let expect = |i: &mut usize, c: u8| -> bool {
        if *i < b.len() && b[*i] == c {
            *i += 1;
            true
        } else {
            false
        }
    };
    let year = num(&mut i, 4)?;
    let mut month = 1;
    let mut day = 1;
    if expect(&mut i, b'-') {
        month = num(&mut i, 2)?;
        if expect(&mut i, b'-') {
            day = num(&mut i, 2)?;
        }
    }
    let mut hour = 0;
    let mut minute = 0;
    let mut second = 0;
    let mut ms: i64 = 0;
    let mut has_time = false;
    let mut offset: Option<i64> = None;
    if expect(&mut i, b'T') {
        has_time = true;
        hour = num(&mut i, 2)?;
        if !expect(&mut i, b':') {
            return None;
        }
        minute = num(&mut i, 2)?;
        if expect(&mut i, b':') {
            second = num(&mut i, 2)?;
            if expect(&mut i, b'.') {
                let start = i;
                while i < b.len() && b[i].is_ascii_digit() {
                    i += 1;
                }
                if i == start {
                    return None;
                }
                let frac = &s[start..i];
                let mut f3: String = frac.chars().take(3).collect();
                while f3.len() < 3 {
                    f3.push('0');
                }
                ms = f3.parse().ok()?;
            }
        }
        if expect(&mut i, b'Z') || expect(&mut i, b'z') {
            offset = Some(0);
        } else if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            let sign = if b[i] == b'-' { -1 } else { 1 };
            i += 1;
            let oh = num(&mut i, 2)?;
            expect(&mut i, b':');
            let om = num(&mut i, 2)?;
            if oh > 23 || om > 59 {
                return None;
            }
            offset = Some(sign * (oh * 60 + om));
        }
    }
    if i != b.len() {
        return None;
    }
    if !(1..=12).contains(&month) || day < 1 || day > 31 {
        return None;
    }
    if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute > 0 || second > 0 || ms > 0)) {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let local_ms = ((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + ms;
    match offset {
        Some(off) => Some(local_ms - off * 60_000),
        None if !has_time => Some(local_ms), // 날짜만이면 UTC
        None => {
            use chrono::{Local, NaiveDateTime, TimeZone};
            let naive = chrono::DateTime::from_timestamp_millis(local_ms)?.naive_utc();
            let naive: NaiveDateTime = naive;
            match Local.from_local_datetime(&naive) {
                chrono::LocalResult::Single(t) => Some(t.timestamp_millis()),
                chrono::LocalResult::Ambiguous(a, _) => Some(a.timestamp_millis()),
                chrono::LocalResult::None => {
                    // 여름시간으로 건너뛴 시각: 한 시간 뒤로 본다(V8 과 같게).
                    let later = naive + chrono::Duration::hours(1);
                    Local.from_local_datetime(&later).earliest().map(|t| t.timestamp_millis())
                }
            }
        }
    }
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

pub fn escape_html(s: &str) -> String {
    let mut o = String::new();
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '"' => o.push_str("&quot;"),
            '\'' => o.push_str("&#39;"),
            _ => o.push(c),
        }
    }
    o
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numbers() {
        assert_eq!(js_num(1.0), "1");
        assert_eq!(js_num(1.5), "1.5");
        assert_eq!(js_num(1e21), "1e+21");
        assert_eq!(js_num(1.5e-7), "1.5e-7");
        assert_eq!(js_num(0.000001), "0.000001");
        assert_eq!(js_num(-0.0), "0");
        assert_eq!(js_stringify(&json!({"a":[1,2.5,null,"x\u{1f}"],"b":true})), "{\"a\":[1,2.5,null,\"x\\u001f\"],\"b\":true}");
    }

    #[test]
    fn paths() {
        assert_eq!(join("/a/b/", "institution.sqlite", false), "/a/b/institution.sqlite");
        assert_eq!(join("/a/../b", "x", false), "/b/x");
        assert_eq!(join("C:\\data/db", "institution.sqlite", true), "C:\\data\\db\\institution.sqlite");
        assert_eq!(normalize("\\\\server\\share\\x\\..\\y", true), "\\\\server\\share\\y");
        assert!(is_absolute("\\x", true));
        assert!(!is_absolute("C:x", true));
        assert!(is_absolute("C:/x", true));
        assert!(!is_absolute("x/y", false));
        assert_eq!(basename("/home/u/.todaysconnection-local", false), ".todaysconnection-local");
        assert_eq!(dirname("/a/b/c.json", false), "/a/b");
        assert_eq!(dirname("C:\\c.json", true), "C:\\");
    }

    #[test]
    fn same_path_rules() {
        // agent/test/local-first-windows.test.mjs D11 과 같은 표
        assert!(same_path("C:\\TC\\DB", "c:\\tc\\db", true));
        assert!(same_path("C:\\TC\\DB\\", "c:/tc/db", true));
        assert!(same_path("\\\\Server\\Share\\운영DB", "\\\\SERVER\\share\\운영db", true));
        assert!(!same_path("C:\\TC\\DB", "C:\\TC\\DB2", true));
        assert!(!same_path("/tc/DB", "/tc/db", false));
        assert!(same_path("/tc/db/", "/tc/db", false));
        assert!(same_path("/", "/", false));
        assert!(same_path("C:\\", "c:/", true));
    }

    #[test]
    fn b64s() {
        assert_eq!(buffer_from_b64("AQID"), vec![1, 2, 3]);
        assert_eq!(buffer_from_b64("AQI"), vec![1, 2]);
        assert_eq!(buffer_from_b64("AQ-_"), vec![1, 15, 191]);
        assert_eq!(atob("AQID"), Some(vec![1, 2, 3]));
        assert_eq!(atob("AQ=="), Some(vec![1]));
        assert_eq!(atob("A"), None);
        assert_eq!(atob("AQ-_"), None);
    }

    #[test]
    fn sha1_and_etag() {
        let h = sha1(b"abc");
        assert_eq!(b64(&h), "qZk+NkcGgWq6PiVxeFDCbJzQ2J0=");
        // Express: res.sendStatus(403) → "Forbidden"
        assert_eq!(express_etag(b"Forbidden"), "W/\"9-PatfYBLj4Um1qTm5zrukoLhNyPU\"");
    }

    #[test]
    fn dates() {
        assert_eq!(date_parse("2026-01-01T00:00:00Z"), Some(1767225600000));
        assert_eq!(date_parse("2026-01-01T09:00:00+09:00"), Some(1767225600000));
        assert_eq!(date_parse("2026-01-01T00:00:00.1234Z"), Some(1767225600123));
        assert_eq!(date_parse("2026-02-30T00:00:00Z"), Some(1772409600000));
        assert_eq!(date_parse("2026-02-32T00:00:00Z"), None);
        assert_eq!(date_parse("2026-01-01T24:00:00Z"), Some(1767312000000));
        assert_eq!(date_parse("2026-01-01T10:00:00+23:59"), Some(1767175260000));
        assert_eq!(date_parse("2026-01-01Tx"), None);
        assert_eq!(iso_from_ms(1767225600123), "2026-01-01T00:00:00.123Z");
    }

    #[test]
    fn trims() {
        assert_eq!(js_trim("\u{feff} a \u{3000}"), "a");
        assert_eq!(js_trim("\u{85}a"), "\u{85}a");
        assert_eq!(js_len("가😀"), 3);
        assert_eq!(js_slice("ab", 1), "a");
    }
}
