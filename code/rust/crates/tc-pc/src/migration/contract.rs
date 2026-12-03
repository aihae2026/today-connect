//! 부트스트랩 계약 (agent/src/pc/migration/contract.mjs). 서버(pc-queries.js)가 정본.
//! 해시 = SHA-256(rows.map(JSON.stringify).join("\n")) — 받은 순서·칸 순서 그대로.

use crate::error::{PcError, Result};
use crate::js;
use serde_json::{json, Map, Value};

/// 적용 순서 — 서버 BOOTSTRAP_PARTS 와 같다.
pub const PARTS: [&str; 8] = ["classes", "terms", "members", "enrollments", "attendance", "notices", "interventions", "analysisContext"];
/// 복호 실패 이름의 자리표시.
pub const NAME_BROKEN: &str = "(이름 확인 필요)";

pub fn rows_text(rows: &[Value]) -> String {
    rows.iter().map(js::stringify).collect::<Vec<_>>().join("\n")
}
pub fn hash_rows(rows: &[Value]) -> String {
    js::sha256_hex(rows_text(rows).as_bytes())
}
/// @deprecated 이름 호환.
pub fn part_hash(_part: &str, rows: &[Value]) -> String {
    hash_rows(rows)
}

/// 서버 응답 counts 에서 총건수.
pub fn count_of(counts: &Value, part: &str) -> Option<f64> {
    match counts {
        Value::Null => None,
        Value::Number(n) => n.as_f64(),
        Value::Object(_) => {
            let v = match counts.get("rows") {
                Some(v) if !v.is_null() => v,
                _ => counts.get(part).unwrap_or(&Value::Null),
            };
            if v.is_null() {
                None
            } else {
                Some(js::to_number(v))
            }
        }
        _ => None,
    }
}

fn camel(k: &str) -> String {
    let mut out = String::new();
    let cs: Vec<char> = k.chars().collect();
    let mut i = 0;
    while i < cs.len() {
        if cs[i] == '_' && i + 1 < cs.len() && cs[i + 1].is_ascii_lowercase() {
            out.push(cs[i + 1].to_ascii_uppercase());
            i += 2;
        } else {
            out.push(cs[i]);
            i += 1;
        }
    }
    out
}
pub fn camel_keys(o: &Value) -> Map<String, Value> {
    let mut m = Map::new();
    if let Value::Object(src) = o {
        for (k, v) in src {
            m.insert(camel(k), v.clone());
        }
    }
    m
}
/// nz: undefined·'' → null.
fn nz(v: Option<&Value>) -> Value {
    match v {
        None => Value::Null,
        Some(Value::String(s)) if s.is_empty() => Value::Null,
        Some(v) => v.clone(),
    }
}
fn int_or_null(v: Option<&Value>) -> Value {
    match v {
        None | Some(Value::Null) => Value::Null,
        Some(Value::String(s)) if s.is_empty() => Value::Null,
        Some(v) => {
            let n = js::to_number(v);
            if n.is_finite() && n.fract() == 0.0 {
                js::num(n)
            } else {
                Value::Null
            }
        }
    }
}
fn get<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a Value> {
    m.get(k)
}
fn arr_camel(v: Option<&Value>) -> Value {
    Value::Array(v.and_then(|x| x.as_array()).map(|a| a.iter().map(|x| Value::Object(camel_keys(x))).collect()).unwrap_or_default())
}

/// 서버 행 → PC 저장소 입력(camelCase).
pub fn normalize_row(part: &str, raw: &Value) -> Result<Value> {
    let r = camel_keys(raw);
    Ok(match part {
        "classes" => json!({ "id": get(&r, "id"), "name": get(&r, "name"), "term": nz(get(&r, "term")), "day": nz(get(&r, "day")), "recurrence": nz(get(&r, "recurrence")),
            "anchorDate": nz(get(&r, "anchorDate")), "time": nz(get(&r, "time")), "startTime": nz(get(&r, "startTime")), "endTime": nz(get(&r, "endTime")), "place": nz(get(&r, "place")),
            "tch": nz(get(&r, "tch")), "mgr": nz(get(&r, "mgr")), "cap": int_or_null(get(&r, "cap")), "rowVersion": nz(get(&r, "rowVersion")) }),
        "terms" => {
            let mut o = Map::new();
            o.insert("terms".into(), arr_camel(get(&r, "terms")));
            o.insert("classTerms".into(), arr_camel(get(&r, "classTerms")));
            o.insert("breaks".into(), arr_camel(get(&r, "breaks")));
            if let Some(co) = get(&r, "classOverrides").filter(|v| js::truthy(v)) {
                o.insert("classOverrides".into(), co.clone());
            }
            Value::Object(o)
        }
        "members" => json!({ "memberNo": get(&r, "memberNo"), "name": nz(get(&r, "name")), "nameBroken": get(&r, "nameBroken").map(js::truthy).unwrap_or(false) }),
        "enrollments" => json!({ "classId": get(&r, "classId"), "memberNo": get(&r, "memberNo"),
            "status": get(&r, "status").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("active")), "effective": nz(get(&r, "effective")) }),
        "attendance" => json!({ "classId": get(&r, "classId"), "memberNo": get(&r, "memberNo"), "sessionDate": get(&r, "sessionDate"), "roundNo": int_or_null(get(&r, "roundNo")),
            "status": nz(get(&r, "status")), "recordedAt": nz(get(&r, "recordedAt")), "recordedBy": nz(get(&r, "recordedBy")), "rowVersion": int_or_null(get(&r, "rowVersion")) }),
        "notices" => json!({ "classId": get(&r, "classId"), "memberNo": get(&r, "memberNo"), "sessionDate": get(&r, "sessionDate"), "submittedAt": nz(get(&r, "submittedAt")), "method": nz(get(&r, "method")) }),
        "interventions" => {
            let mut reasons = get(&r, "reasons").cloned().unwrap_or(Value::Null);
            if let Value::String(s) = &reasons {
                reasons = match serde_json::from_str::<Value>(s) {
                    Ok(v) => v,
                    Err(_) => {
                        if s.is_empty() {
                            json!([])
                        } else {
                            Value::Array(s.split(',').map(|x| json!(x)).collect())
                        }
                    }
                };
            }
            let reasons: Vec<Value> = match reasons {
                Value::Array(a) => a.iter().map(js::to_js_string).filter(|s| !s.is_empty()).map(Value::String).collect(),
                _ => vec![],
            };
            json!({ "id": js::to_js_string(get(&r, "id").unwrap_or(&Value::Null)), "classId": get(&r, "classId"), "memberNo": get(&r, "memberNo"), "sessionDate": get(&r, "sessionDate"),
                "action": get(&r, "action"), "reasons": reasons, "recordedBy": nz(get(&r, "recordedBy")), "recordedAt": nz(get(&r, "recordedAt")), "deletedAt": nz(get(&r, "deletedAt")), "deletedBy": nz(get(&r, "deletedBy")) })
        }
        "analysisContext" => {
            if let Some(k) = r.get("key") {
                let v = get(&r, "value").cloned().unwrap_or(Value::Null);
                let v = match &v {
                    Value::String(s) => serde_json::from_str(s).unwrap_or(v.clone()),
                    _ => v,
                };
                json!({ "entries": [[k, v]] })
            } else {
                json!({ "entries": r.iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>() })
            }
        }
        other => return Err(PcError::new("error", format!("알 수 없는 part: {}", other))),
    })
}

/// 각 part 행의 자연키.
pub fn key_of(part: &str, row: &Value) -> String {
    let f = |k: &str| match row.get(k) {
        None | Some(Value::Null) => String::new(),
        Some(v) => js::to_js_string(v),
    };
    match part {
        "classes" => f("id"),
        "terms" => "terms".into(),
        "members" => f("memberNo"),
        "enrollments" => format!("{}|{}", f("classId"), f("memberNo")),
        "attendance" | "notices" => format!("{}|{}|{}", f("classId"), f("memberNo"), f("sessionDate")),
        "interventions" => f("id"),
        _ => "analysisContext".into(),
    }
}
