//! 차등 비교 — golden/rules-vectors.json(원본 JS 출력)과 Rust 순수 함수 출력이 같은가.
use serde_json::{Map, Value};
use std::path::PathBuf;
use tc_worker_domain_native::pure::{auto_missed as am, sms_rules as sr};

fn v() -> Value {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../golden/rules-vectors.json");
    serde_json::from_str(&std::fs::read_to_string(p).expect("먼저 node gen-rules.mjs")).unwrap()
}
fn objs(a: &Value) -> Vec<Map<String, Value>> {
    a.as_array().unwrap().iter().map(|x| x.as_object().unwrap().clone()).collect()
}
fn missed_json(m: Option<am::Missed>) -> Value {
    m.map(|m| m.to_json()).unwrap_or(Value::Null)
}

#[test]
fn templates_match_js() {
    let v = v();
    let mut n = 0;
    for c in v["tplCases"].as_array().unwrap() {
        let m = sr::TemplateMatcher::new(c["tpl"].as_str());
        let got = m.map(|m| Value::Bool(m.matches(c["content"].as_str().unwrap(), c["className"].as_str()))).unwrap_or(Value::Null);
        assert_eq!(got, c["match"], "{c}");
        n += 1;
    }
    assert!(n > 400);
}

#[test]
fn checks_match_js() {
    let v = v();
    let cand = vec![
        r#"{"to":"01012345678","content":"x","memberNo":"M1","date":"2026-11-01"}"#,
        r#"{"to":"0212345678","content":"x","memberNo":"M2","classId":3,"date":"2026-11-01"}"#,
        r#"{"to":"01012345678","content":"x","memberNo":"M3","date":"2026-10-31"}"#,
        r#"{"to":1012345678,"content":"x","memberNo":"M4","classId":null,"date":"2026-11-01"}"#,
        r#"{"to":"","content":"x","date":"2026-11-01"}"#,
        r#"{"to":"0101234567","content":"x","memberNo":"M6","date":20261101}"#,
    ];
    let cand: Vec<Map<String, Value>> = cand.iter().map(|s| serde_json::from_str(s).unwrap()).collect();
    let (ok, ex) = sr::precheck_auto(cand, "2026-11-01");
    assert_eq!(serde_json::to_string(&ok).unwrap(), serde_json::to_string(&v["pre"]["ok"]).unwrap());
    assert_eq!(serde_json::to_string(&ex).unwrap(), serde_json::to_string(&v["pre"]["excluded"]).unwrap());
    let list = objs(&serde_json::json!([
        { "content": "가".repeat(45), "memberNo": "A", "classId": 1, "date": "d", "className": "노래교실" },
        { "content": "가".repeat(46), "memberNo": "B", "date": "d" },
        { "content": "[영등포복지관] 김복순님, 오늘 노래교실 수업에 결석하셨습니다. 김복순님 안부가 궁금합니다.", "memberNo": "C", "classId": 2, "date": "d", "className": "노래교실" },
        { "content": "[영등포복지관] 김복순님, 오늘 요가 수업에 결석하셨습니다. 김복순님 안부가 궁금합니다.", "memberNo": "D", "classId": 2, "date": "d", "className": "노래교실" },
    ]));
    for c in v["cc"].as_array().unwrap() {
        let (ok, ex) = sr::content_check(list.clone(), c["tpl"].as_str());
        assert_eq!(serde_json::to_string(&ok).unwrap(), serde_json::to_string(&c["out"]["ok"]).unwrap());
        assert_eq!(serde_json::to_string(&ex).unwrap(), serde_json::to_string(&c["out"]["excluded"]).unwrap());
    }
    for p in v["misc"]["byteLen"].as_array().unwrap() {
        assert_eq!(sr::byte_len(p[0].as_str().unwrap()) as i64, p[1].as_i64().unwrap());
    }
    for p in v["misc"]["isMobile"].as_array().unwrap() {
        assert_eq!(sr::is_mobile(p[0].as_str().unwrap()), p[1].as_bool().unwrap(), "{p}");
    }
}

#[test]
fn missed_tags_match_js() {
    let v = v();
    for c in v["compose"].as_array().unwrap() {
        let m = c["m"].as_object().map(|o| am::Missed { today: o["오늘"].as_i64().unwrap(), yesterday: o["어제"].as_i64().unwrap(), unknown: o["확인불가"].as_i64().unwrap() });
        assert_eq!(am::compose_reason(c["text"].as_str().unwrap(), m.as_ref(), 200), c["out"].as_str().unwrap(), "{c}");
    }
    for c in v["splits"].as_array().unwrap() {
        let (r, m) = am::split_reason(c["in"].as_str());
        assert_eq!(r.map(Value::String).unwrap_or(Value::Null), c["out"]["reason"], "{c}");
        assert_eq!(missed_json(m), c["out"]["missed"], "{c}");
    }
    for c in v["parses"].as_array().unwrap() {
        assert_eq!(missed_json(am::parse_missed_counts(Some(&c["in"]))), c["out"], "{c}");
    }
}
