//! rust/golden/data/local-first/vectors/*.json (T1 골든, 읽기 전용) 과 맞춰 보는 시험.

use serde_json::Value;
use std::io::Read;

/// 숨김 진입점 `todaysconnection-local --vector <파일이름>` — stdin 한 줄 {"fn","input"} → stdout output JSON.
/// rust/conformance/sync-vectors.test.mjs 의 TC_BIN_VECTORS 훅(local-first/vectors/*.json) 용.
pub fn cli(file: &str) -> i32 {
    let mut text = String::new();
    if std::io::stdin().read_to_string(&mut text).is_err() {
        return 2;
    }
    let Ok(req) = serde_json::from_str::<Value>(text.trim()) else { return 2 };
    let input = &req["input"];
    let out = match file {
        "same-path.json" => {
            let (Some(a), Some(b)) = (input["a"].as_str(), input["b"].as_str()) else { return 2 };
            Value::Bool(crate::jsutil::same_path(a, b, input["platform"] == "win32"))
        }
        "request-hash.json" => Value::String(crate::crypto::sha256_hex(&crate::jsutil::js_stringify(input))),
        "envelope-aad.json" => match input.as_object() {
            Some(m) => Value::String(crate::crypto::aad(m)),
            None => return 2,
        },
        _ => {
            eprintln!("지원하지 않는 벡터 파일: {file}");
            return 2;
        }
    };
    println!("{}", crate::jsutil::js_stringify(&out));
    0
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    fn load(name: &str) -> Option<Vec<Value>> {
        let p = format!("{}/../../golden/data/local-first/vectors/{name}", env!("CARGO_MANIFEST_DIR"));
        let text = std::fs::read_to_string(p).ok()?;
        serde_json::from_str(&text).ok()
    }

    #[test]
    fn same_path_vectors() {
        let Some(vs) = load("same-path.json") else { return };
        for v in vs {
            let i = &v["input"];
            let got = crate::jsutil::same_path(i["a"].as_str().unwrap(), i["b"].as_str().unwrap(), i["platform"] == "win32");
            assert_eq!(Value::Bool(got), v["output"], "{}", v["name"]);
        }
    }

    #[test]
    fn request_hash_vectors() {
        let Some(vs) = load("request-hash.json") else { return };
        for v in vs {
            let got = crate::crypto::sha256_hex(&crate::jsutil::js_stringify(&v["input"]));
            assert_eq!(got, v["output"].as_str().unwrap(), "{}", v["name"]);
        }
    }

    #[test]
    fn envelope_aad_vectors() {
        let Some(vs) = load("envelope-aad.json") else { return };
        for v in vs {
            let got = crate::crypto::aad(v["input"].as_object().unwrap());
            assert_eq!(got, v["output"].as_str().unwrap(), "{}", v["name"]);
        }
    }
}
