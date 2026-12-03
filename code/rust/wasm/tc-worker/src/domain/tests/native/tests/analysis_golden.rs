//! 서버(Rust 워커) buildInput = JS buildInput — rust/golden/data/shared/analysis-build-input.json (JS 가 만든 골든).
//! 2026-11-11 같은 주 보강(한 회차 두 행) 합치기 규칙(makeup-*)도 여기서 JS 와 맞춰 본다(tc-pc tests/analysis.rs 와 같은 골든).
use serde_json::Value;
use tc_worker_domain_native::pure::{analysis::build_input, js};

#[test]
fn golden_build_input_matches_js() {
    let p = format!("{}/../../../../../../golden/data/shared/analysis-build-input.json", env!("CARGO_MANIFEST_DIR"));
    let cases: Value = serde_json::from_str(&std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("{p}: {e}"))).unwrap();
    let mut n = 0;
    for case in cases.as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let r = build_input(&case["input"]);
        if let Some(code) = case["output"].get("error") {
            assert_eq!(r.err().map(|e| e.code), code.as_str().map(|s| s.to_string()), "{name}");
        } else {
            let got = r.unwrap_or_else(|e| panic!("{name}: {}", e.code));
            assert_eq!(js::stringify(&got), js::stringify(&case["output"]), "{name}");
        }
        n += 1;
    }
    assert!(n >= 11, "골든 {n}건");
}
