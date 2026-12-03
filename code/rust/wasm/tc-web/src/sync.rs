//! deploy/tc-sync.js 의 순수 부분 — 이메일 정규화·키·SHA-256 해시·변경 판정·결과 모으기.
//! IndexedDB 열기·트랜잭션·이벤트 발송은 브라우저 API 라 JS 접착부에 남는다.
use crate::js::{self, JsTrim};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub fn sha256_hex(b: &[u8]) -> String {
    let d = Sha256::digest(b);
    d.iter().map(|x| format!("{:02x}", x)).collect()
}
/// _normEmail: 문자열이면 trim·소문자, ':' 가 있거나 비면 null.
pub fn norm_email(v: &Value) -> Option<String> {
    let e = match v {
        Value::String(s) => s.jt().to_lowercase(),
        _ => String::new(),
    };
    if !e.is_empty() && !e.contains(':') {
        Some(e)
    } else {
        None
    }
}
pub fn dispatch(name: &str, args: &Value) -> Option<Result<Value, String>> {
    let g = |i: usize| args.get(i).unwrap_or(&Value::Null);
    Some(Ok(match name {
        "syncNormEmail" => json!(norm_email(g(0))),
        "syncKeyFor" => json!(format!("{}::{}", js::to_js_string(g(0)), js::to_js_string(g(1)))),
        /* 해시 — JSON.stringify(data) 텍스트의 SHA-256(UTF-8). 텍스트는 래퍼가 만든다(키 순서·숫자 표기가 JS 그대로). */
        "syncHash" => json!(sha256_hex(&js::utf8(&js::to_js_string(g(0))))),
        "syncChanged" => json!(g(0).is_null() || js::get(g(0), "hash") != g(1)),
        /* tcSyncClear 의 대상: email 인자(문자열이고 trim 후 비지 않으면) 정규화, 아니면 현재 사용자 */
        "syncClearWho" => {
            let arg = g(0);
            let use_arg = matches!(arg, Value::String(s) if !s.jt().is_empty());
            if use_arg {
                json!(norm_email(arg))
            } else {
                json!(norm_email(g(1)))
            }
        }
        /* tcSyncAll 결과 모으기: settled = [[name, "ok", {changed,hash}] | [name, "err", 메시지]] */
        "syncAllResults" => {
            let mut m = serde_json::Map::new();
            for r in args.get(0).and_then(|x| x.as_array()).map(|x| x.as_slice()).unwrap_or(&[]) {
                let n = js::to_js_string(js::get(r, "0"));
                let n = if r.get(0).is_some() { js::to_js_string(&r[0]) } else { n };
                if r.get(1).and_then(|x| x.as_str()) == Some("ok") {
                    m.insert(n, json!({ "changed": r[2]["changed"], "hash": r[2]["hash"] }));
                } else {
                    m.insert(n, json!({ "changed": false, "error": r.get(2).cloned().unwrap_or(Value::Null) }));
                }
            }
            Value::Object(m)
        }
        _ => return None,
    }))
}
