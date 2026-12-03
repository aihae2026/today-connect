//! 숨김 진입점 `--vector <벡터 파일>` — stdin {"fn","input"} 한 줄 → stdout 출력 JSON (rust/conformance TC_BIN_VECTORS 훅).
//! sync 순수 함수 벡터를 처리하고, 모르는 fn 은 PC 벡터(tc-pc)로 넘긴다.
use crate::{config, csvjs, js, send, server, store};
use base64::Engine;
use serde_json::{json, Value};

fn s_in(v: &Value) -> String { match v { Value::Null => String::new(), x => js::to_str(x) } }

pub fn sync_vector(f: &str, input: &Value) -> Option<anyhow::Result<Value>> {
    let r: anyhow::Result<Value> = (|| Ok(match f {
        "전화번호검사" => { let (n, e) = store::phone_check(&s_in(input)); json!({"번호": n, "오류": e}) }
        "byteLength" => json!(send::byte_length(&js::to_str(input))),
        "messageType" => json!(send::message_type(&js::to_str(input))),
        "KST시각" => json!(send::kst_time_at(input.as_f64().unwrap_or(0.0) as i64)),
        "제외맞추기" => {
            let items = input["보낼것"].as_array().cloned().unwrap_or_default();
            let ex = input["제외"].as_array().cloned().unwrap_or_default();
            let (hit, mut vague) = send::match_excluded(&items, &ex);
            vague.sort();
            json!({"맞음": hit.into_iter().map(|(i, x)| json!([i, x])).collect::<Vec<_>>(), "모호": vague})
        }
        "번호접기" => json!(server::fold_no(&s_in(input))),
        "출결키" => json!(server::att_key(&js::to_str(&input["수업ID"]), &js::to_str(&input["날짜"]), &s_in(&input["회원번호"]))),
        "클라우드동기화폴더" => store::cloud_folder(&s_in(input)),
        "발송금지중(h)" => {
            let (s, e, h) = (js::to_number(&input["시작"]), js::to_number(&input["끝"]), js::to_number(&input["h"]));
            json!(if s > e { h >= s || h < e } else { h >= s && h < e })
        }
        "명부맵.찾기" => {
            let mut m = store::Roster::default();
            for no in ["90001", "090002", "0090003", "90003", "M0001"] { m.set(no.into(), json!({"회원번호": no})); }
            let f = m.find(&s_in(input));
            json!({"항목": f.item.map(|i| i["회원번호"].clone()), "명부번호": f.roster_no, "보정": f.fixed, "중복": f.dup})
        }
        "기관주소" => match config::org_address(&js::to_str(input)) {
            Ok(a) => json!({"origin": a.origin, "slug": a.slug, "url": a.url}),
            Err(e) => json!({"error": e.to_string()}),
        },
        "서버주소" => match config::server_address(&js::to_str(input)) { Ok(o) => json!(o), Err(e) => json!({"error": e.to_string()}) },
        "쓰기" | "덧붙이기×2" | "읽기" => {
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            let dir = std::env::temp_dir().join(format!("tc-vec-{}", uuid::Uuid::new_v4()));
            let file = dir.join("v.csv");
            let cols: Vec<String> = input["columns"].as_array().map(|a| a.iter().map(js::to_str).collect()).unwrap_or_default();
            let cols: Vec<&str> = cols.iter().map(|s| s.as_str()).collect();
            let rows = |k: &str| input[k].as_array().cloned().unwrap_or_default();
            let out = rt.block_on(async {
                match f {
                    "쓰기" => store::write_csv(&file, &cols, &rows("rows")).await?,
                    "덧붙이기×2" => { store::append_csv(&file, &cols, &rows("first")).await?; store::append_csv(&file, &cols, &rows("second")).await? }
                    _ => {
                        std::fs::create_dir_all(&dir)?;
                        std::fs::write(&file, js::to_str(&input["text"]))?;
                        let r = csvjs::parse(&js::to_str(&input["text"]))?;
                        return anyhow::Ok(Value::Array(r.into_iter().map(Value::Object).collect()));
                    }
                }
                let b = std::fs::read(&file)?;
                anyhow::Ok(json!({"base64": base64::engine::general_purpose::STANDARD.encode(&b), "text": String::from_utf8_lossy(&b)}))
            });
            let _ = std::fs::remove_dir_all(&dir);
            out?
        }
        _ if f.starts_with("sortKo") => {
            let mut a: Vec<String> = input.as_array().map(|a| a.iter().map(js::to_str).collect()).unwrap_or_default();
            a.sort_by(|x, y| js::locale_cmp(x, y));
            json!(a)
        }
        _ if f.starts_with("sortPlain") => {
            let mut a: Vec<String> = input.as_array().map(|a| a.iter().map(js::to_str).collect()).unwrap_or_default();
            a.sort_by(|x, y| js::locale_cmp(x, y));
            json!(a)
        }
        _ => return Err(anyhow::anyhow!("__unknown__")),
    }))();
    match r {
        Err(e) if e.to_string() == "__unknown__" => None,
        x => Some(x),
    }
}

/// main 에서 부른다. 돌려주는 값은 종료 코드.
pub fn cli(file: &str) -> i32 {
    let mut line = String::new();
    let _ = std::io::Read::read_to_string(&mut std::io::stdin(), &mut line);
    let req: Value = match serde_json::from_str(line.trim()) { Ok(v) => v, Err(e) => { eprintln!("입력 JSON 오류: {}", e); return 2; } };
    let f = js::to_str(&req["fn"]);
    let input = req.get("input").cloned().unwrap_or(Value::Null);
    let r = match sync_vector(&f, &input) {
        Some(r) => r,
        None => pc_vector(&f, input),
    };
    match r {
        Ok(v) => { println!("{}", js::compact(&v)); 0 }
        Err(e) => { eprintln!("{} ({}): {}", f, file, e); 1 }
    }
}

fn pc_vector(f: &str, input: Value) -> anyhow::Result<Value> {
    tc_pc::vectors_cli(f, input)
}
