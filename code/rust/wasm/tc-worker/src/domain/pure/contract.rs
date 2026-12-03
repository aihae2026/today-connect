//! analysis-worker/src/contract.js 중 서버 워커(analysis-routes.js)가 쓰는 나머지 — exact·evaluate·recommendations·
//! validateOrders·REASONS. validateInput·date·member·email 은 pure::analysis 에 있다.

use super::analysis::{locale_cmp, validate_input};
use serde_json::{json, Map, Value};

pub const VERSION: &str = "connection-review-v2";
pub const MAX_AI_ITEMS: usize = 20;
pub const MAX_BYTES: usize = 350_000;

pub fn reason(code: &str) -> &'static str {
    match code {
        "change" => "전체 프로그램 예정일 기준으로, 하루의 모든 참여 대상 수업에 결석한 비율이 이전 기간보다 25%p 이상 증가했습니다.",
        "dates" => "전체 프로그램의 최근 출석 예정일에 3일 이상 연속으로 모두 결석했습니다.",
        "consecutive" => "같은 수업에서 기록된 마지막 회차까지 3회 이상 연속 결석했습니다.",
        "multiple" => "최근 기간에 두 개 이상 수업에서 각각 2회 이상 결석했습니다.",
        "noContact" => "최근 결석일 이후 전화·문자회신·대면·이상없음 기록이 없습니다.",
        // REASONS[k] 가 undefined 면 join 에서 빈 문자열
        _ => "",
    }
}

/// exact(value, keys) — 실패면 Err.
pub fn exact(v: &Value, keys: &[&str]) -> Result<(), ()> {
    match v {
        Value::Object(m) if m.len() == keys.len() && keys.iter().all(|k| m.contains_key(*k)) => Ok(()),
        _ => Err(()),
    }
}

fn f(v: &Value, k: &str) -> f64 {
    v.get(k).and_then(|x| x.as_f64()).unwrap_or(f64::NAN)
}
fn rate_json(x: Option<f64>) -> Value {
    match x {
        None => Value::Null,
        Some(r) => super::js::num(r),
    }
}

/// evaluate(item) → 후보 객체(memberNo, metrics, rate, previousRate, priority, codes) 또는 None
pub fn evaluate(item: &Value) -> Option<Value> {
    let m = &item["metrics"];
    let d = &m["days"]["recent"];
    let p = &m["days"]["previous"];
    let confirmed = m["days"]["confirmed"].as_bool() == Some(true);
    let n = f(d, "expected") - f(d, "excused");
    let prev = f(p, "expected") - f(p, "excused");
    let rate = if confirmed && n != 0.0 { Some(f(d, "absent") / n) } else { None };
    let previous_rate = if confirmed && prev != 0.0 { Some(f(p, "absent") / prev) } else { None };
    let mut codes: Vec<&str> = vec![];
    if confirmed && f(d, "unknown") == 0.0 && f(p, "unknown") == 0.0 && n >= 4.0 && prev >= 4.0 && rate.unwrap_or(0.0) - previous_rate.unwrap_or(0.0) >= 0.25 {
        codes.push("change");
    }
    if confirmed && f(d, "consecutive") >= 3.0 {
        codes.push("dates");
    }
    if f(m, "consecutive") >= 3.0 {
        codes.push("consecutive");
    }
    if f(m, "absentClasses") >= 2.0 {
        codes.push("multiple");
    }
    if codes.is_empty() {
        return None;
    }
    // !m.lastContact || m.lastContact < m.lastAbsence
    let lc = m.get("lastContact").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
    let la = m.get("lastAbsence").and_then(|v| v.as_str());
    let no_contact = match (lc, la) {
        (None, _) => true,
        (Some(c), Some(a)) => c.encode_utf16().lt(a.encode_utf16()),
        // lastAbsence 가 null 이면 "x" < null → false
        (Some(_), None) => false,
    };
    if no_contact {
        codes.push("noContact");
    }
    let priority = if codes.contains(&"noContact") { "first" } else { "review" };
    Some(json!({
        "memberNo": item["memberNo"], "metrics": m, "rate": rate_json(rate), "previousRate": rate_json(previous_rate),
        "priority": priority, "codes": codes,
    }))
}

/// recommendations(input) — validateInput 실패면 Err.
pub fn recommendations(input: &Value) -> Result<Vec<Value>, ()> {
    validate_input(input)?;
    let mut out: Vec<Value> = input["items"].as_array().map(|a| a.iter().filter_map(evaluate).collect()).unwrap_or_default();
    out.sort_by(|a, b| {
        let pa = if a["priority"] == "first" { 0 } else { 1 };
        let pb = if b["priority"] == "first" { 0 } else { 1 };
        let la = a["codes"].as_array().map(|x| x.len()).unwrap_or(0);
        let lb = b["codes"].as_array().map(|x| x.len()).unwrap_or(0);
        pa.cmp(&pb)
            .then(lb.cmp(&la))
            .then_with(|| locale_cmp(a["memberNo"].as_str().unwrap_or(""), b["memberNo"].as_str().unwrap_or("")))
    });
    Ok(out)
}

/// validateOrders({orders}, candidates)
pub fn validate_orders(value: &Value, candidates: &[Value]) -> Result<Vec<Value>, ()> {
    exact(value, &["orders"])?;
    let orders = value["orders"].as_array().ok_or(())?;
    if orders.len() != candidates.len() {
        return Err(());
    }
    for (i, codes) in orders.iter().enumerate() {
        let want = candidates[i]["codes"].as_array().ok_or(())?;
        let a = codes.as_array().ok_or(())?;
        if a.len() != want.len() {
            return Err(());
        }
        let mut seen = std::collections::HashSet::new();
        for k in a {
            // new Set(codes).size — 원시값 동일성. 문자열이 아닌 값은 want 에 없으므로 어차피 거절된다.
            if !seen.insert(super::js::stringify(k)) || !want.contains(k) {
                return Err(());
            }
        }
    }
    Ok(orders.clone())
}

/// analyze() 의 items 한 줄 — {...r, codes, explanation}
pub fn ranked_item(r: &Value, codes: &Value) -> Value {
    let mut m: Map<String, Value> = r.as_object().cloned().unwrap_or_default();
    m.insert("codes".into(), codes.clone());
    let expl = codes
        .as_array()
        .map(|a| a.iter().map(|k| reason(k.as_str().unwrap_or(""))).collect::<Vec<_>>().join(" "))
        .unwrap_or_default();
    m.insert("explanation".into(), json!(expl));
    Value::Object(m)
}
