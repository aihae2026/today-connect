//! pcsync.js · pc-queries.js · pc-outbox.js 의 순수 부분 — opId 멱등 해시(canon), 행 해시(rowsText),
//! UUID 모양, 정수 질의 해석(intIn), 응답 검증(validReplyItems), 부분 문자열(UTF-16).

use super::js;
use serde_json::Value;

/// pcsync.js canon(v) — 키를 정렬한 JSON(opId 멱등 해시용).
pub fn canon(v: &Value) -> String {
    match v {
        Value::Array(a) => format!("[{}]", a.iter().map(canon).collect::<Vec<_>>().join(",")),
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            // Object.keys(v).sort() — UTF-16 코드 단위 정렬
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            format!(
                "{{{}}}",
                keys.iter().map(|k| format!("{}:{}", js::quote(k), canon(&m[*k]))).collect::<Vec<_>>().join(",")
            )
        }
        other => js::stringify(other),
    }
}

/// pc-queries.js rowsText(rows) — 행마다 JSON.stringify, 줄바꿈 이음.
pub fn rows_text(rows: &[Value]) -> String {
    rows.iter().map(js::stringify).collect::<Vec<_>>().join("\n")
}

/// sha256Hex(text) (네이티브 시험 전용 — 워커는 domain::pc_queries::sha256_hex(async))
#[cfg(not(target_arch = "wasm32"))]
pub fn sha256_hex(text: &str) -> String {
    js::sha256_hex(text.as_bytes())
}

/// hashRows(rows) (네이티브 시험 전용)
#[cfg(not(target_arch = "wasm32"))]
pub fn hash_rows(rows: &[Value]) -> String {
    sha256_hex(&rows_text(rows))
}

/// crypto.randomUUID() 모양(v4) — 16바이트 난수에서.
pub fn uuid_v4(mut b: [u8; 16]) -> String {
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = js::hex(&b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

/// pcsync.js intIn(v, lo, hi, dflt) — v 는 질의 문자열 또는 본문 값. None = undefined.
/// 돌려주는 Err(()) 는 JS 의 null(정수가 아님).
pub fn int_in(v: Option<&Value>, lo: f64, hi: f64, dflt: f64) -> Result<f64, ()> {
    match v {
        None | Some(Value::Null) => return Ok(dflt),
        Some(Value::String(s)) if s.is_empty() => return Ok(dflt),
        _ => {}
    }
    let n = js::to_number(v.unwrap());
    if !(n.is_finite() && n.fract() == 0.0) {
        return Err(());
    }
    Ok(hi.min(lo.max(n)))
}
/// 질의 문자열 판
pub fn int_in_q(v: Option<&str>, lo: f64, hi: f64, dflt: f64) -> Result<f64, ()> {
    let val = v.map(|s| Value::String(s.to_string()));
    int_in(val.as_ref(), lo, hi, dflt)
}

pub const MAX_SAFE_INTEGER: f64 = 9007199254740991.0;

/// `/^[A-Za-z0-9_.:-]+$/` + 길이 ≤ 128(설치 식별자) / ≤ 64(개입 id) — 길이는 호출자가 본다.
pub fn install_ok(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b':' | b'-'))
}

/// pcsync.js validReplyItems(items)
pub fn valid_reply_items(items: Option<&Value>) -> bool {
    const KEYS: [&str; 8] = ["id", "classId", "memberNo", "sessionDate", "action", "reasons", "recordedBy", "recordedAt"];
    let Some(Value::Array(items)) = items else { return false };
    if items.len() > 500 {
        return false;
    }
    for it in items {
        let Value::Object(m) = it else { return false };
        for (k, v) in m {
            if !KEYS.contains(&k.as_str()) {
                return false;
            }
            if k == "reasons" {
                let Value::Array(a) = v else { return false };
                if a.len() > 6 || !a.iter().all(|x| matches!(x, Value::String(s) if js::js_len(s) <= 20)) {
                    return false;
                }
            } else if !matches!(v, Value::String(s) if js::js_len(s) <= 120) {
                return false;
            }
        }
    }
    true
}

/// `String(s).slice(0, n)` — UTF-16 단위(쌍을 가르면 U+FFFD).
pub fn slice16(s: &str, n: usize) -> String {
    super::auto_missed::js_slice_to(s, n)
}

/// JS `String.prototype.trim`
pub fn trim(s: &str) -> String {
    super::secretbox::js_trim(s).to_string()
}

/// 승인 코드 `/^\d{8}$/`
pub fn eight_digits(s: &str) -> bool {
    s.len() == 8 && s.bytes().all(|c| c.is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn canon_sorts_keys() {
        assert_eq!(canon(&json!({"b":1,"a":[1.5,null,{"d":"x","c":true}]})), r#"{"a":[1.5,null,{"c":true,"d":"x"}],"b":1}"#);
        assert_eq!(uuid_v4([0xff; 16]), "ffffffff-ffff-4fff-bfff-ffffffffffff");
        assert_eq!(int_in_q(Some("7"), 0.0, 5.0, 0.0), Ok(5.0));
        assert_eq!(int_in_q(Some("1.5"), 0.0, 5.0, 0.0), Err(()));
        assert_eq!(int_in_q(None, 0.0, 5.0, 3.0), Ok(3.0));
        assert_eq!(int_in_q(Some(" 2 "), 0.0, 5.0, 0.0), Ok(2.0));
    }
}
