//! 차등 비교 — golden/pc-vectors.json(원본 JS 출력)과 pure::pc·pure::contract 가 같은가.
use serde_json::Value;
use std::path::PathBuf;
use tc_worker_domain_native::pure::{contract as ct, js, pc as pp};

fn v() -> Value {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../golden/pc-vectors.json");
    serde_json::from_str(&std::fs::read_to_string(p).expect("먼저 node pc-gen.mjs")).unwrap()
}

#[test]
fn canon_and_rows_match_js() {
    let v = v();
    for c in v["canonCases"].as_array().unwrap() {
        assert_eq!(pp::canon(&c["v"]), c["out"].as_str().unwrap(), "{c}");
    }
    let rows = v["rowCases"]["rows"].as_array().unwrap();
    assert_eq!(pp::rows_text(rows), v["rowCases"]["text"].as_str().unwrap());
    assert_eq!(pp::hash_rows(rows), v["rowCases"]["hash"].as_str().unwrap());
}

#[test]
fn recommendations_match_js() {
    let v = v();
    let cases = v["recCases"].as_array().unwrap();
    assert!(cases.len() >= 20);
    let mut nonempty = 0;
    for c in cases {
        let rec = ct::recommendations(&c["input"]).expect("유효한 입력");
        if !rec.is_empty() {
            nonempty += 1;
        }
        assert_eq!(js::stringify(&Value::Array(rec.clone())), js::stringify(&c["rec"]));
        let cands: Vec<Value> = rec.iter().take(ct::MAX_AI_ITEMS).cloned().collect();
        let vo = ct::validate_orders(&serde_json::json!({ "orders": c["orders"] }), &cands).map(Value::Array).unwrap_or(Value::Null);
        assert_eq!(vo, c["vo"]);
        let bad_orders: Vec<Value> = c["orders"].as_array().unwrap().iter().map(|o| {
            let mut a = o.as_array().unwrap().clone();
            a.push(Value::String("x".into()));
            Value::Array(a)
        }).collect();
        let bad = ct::validate_orders(&serde_json::json!({ "orders": bad_orders }), &cands).map(Value::Array).unwrap_or(Value::Null);
        assert_eq!(bad, c["bad"]);
    }
    assert!(nonempty > 5, "추천이 나온 사례가 너무 적다");
}
