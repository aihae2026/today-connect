//! 자동발송 흐름 — 가짜 기관 서버(같은 프로세스)로 중복 없음·확인불가·발송금지시간·한도/미발송·실패 뒤 재시도를 본다.
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tc_sync::{auto, js, missed, state, sync};

#[derive(Default)]
struct Fake { sends: Vec<Value>, replies: Vec<Value> }

async fn fake_server(f: Arc<Mutex<Fake>>) -> String {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    let app = axum::Router::new().fallback(move |req: axum::extract::Request| {
        let f = f.clone();
        async move {
            let path = req.uri().path().to_string();
            let body = axum::body::to_bytes(req.into_body(), 1 << 20).await.unwrap();
            let v: Value = if path == "/api/export/interventions" { json!({"ok": true, "rows": []}) }
                else if path == "/api/sms/send-auto" {
                    let mut g = f.lock().unwrap();
                    let b: Value = serde_json::from_slice(&body).unwrap();
                    let n = b["messages"].as_array().unwrap().len();
                    g.sends.push(b);
                    if g.replies.is_empty() { json!({"ok": true, "보낸수": n, "requestId": "r"}) } else { g.replies.remove(0) }
                } else { json!({"ok": true}) };
            axum::response::Json(v)
        }
    });
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    format!("http://{}", addr)
}

fn setup(server: &str, sms: Value) -> (Value, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("tc-sms-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("회원명부.csv"), "\u{FEFF}회원번호,이름,전화번호,수신거부\r\n90001,가짜일,010-0000-0001,\r\n90002,가짜이,010-0000-0002,예\r\n90003,가짜삼,,\r\n90005,가짜오,010-0000-0005,\r\n90006,가짜육,010-0000-0006,\r\n").unwrap();
    let mut conf = json!({
        "기관": {"이름": "가짜기관", "서버": server, "동기화키": "tcsync_x"},
        "폴더": {"경로": dir.to_string_lossy(), "회원명부": "회원명부.csv"},
        "문자": {"사용": true, "모의발송": false, "기본문구": "[{기관}] {이름} 님 {수업}", "발송금지시간": {"시작": 0, "끝": 0}, "자동발송": {"사용": true, "지연분": 60, "하루최대": 50}},
    });
    if let Value::Object(m) = sms { for (k, v) in m { conf["문자"][k] = v; } }
    (conf, dir)
}

fn absent(no: &str) -> Value {
    json!({"날짜": js::kst_today(), "회차": 1, "수업명": "노래교실", "수업ID": "c1", "회원번호": no, "이름": "x", "상태": "결석", "결석계": "", "기록시각": js::iso(js::now_ms() - 3 * 3_600_000)})
}
fn rt(rows: Vec<Value>) -> auto::Rt { auto::Rt { last: Some(json!({"결합": rows})), ..Default::default() } }

#[tokio::test]
async fn no_duplicate_and_refusals_filtered() {
    let f = Arc::new(Mutex::new(Fake::default()));
    let (conf, dir) = setup(&fake_server(f.clone()).await, json!({}));
    let r = rt(vec![absent("90001"), absent("90002"), absent("90003"), absent("90001")]);
    let a = auto::run(&conf, &r).await.unwrap();
    assert_eq!(a["보낸수"], json!(1), "{:?}", a);
    assert_eq!(f.lock().unwrap().sends.len(), 1);
    let body = f.lock().unwrap().sends[0].clone();
    assert_eq!(js::compact(&body), format!("{{\"messages\":[{{\"to\":\"01000000001\",\"content\":\"[가짜기관] x 님 노래교실\",\"회원번호\":\"90001\",\"날짜\":\"{}\",\"수업ID\":\"c1\"}}]}}", js::kst_today()));
    // 다시 점검 — 서버를 부르지 않는다
    let b = auto::run(&conf, &r).await.unwrap();
    assert_eq!(b["보낸수"], json!(0));
    assert_eq!(f.lock().unwrap().sends.len(), 1);
    let st = state::read(&conf).await.unwrap();
    assert!(state::has(&st, "보낸것", &format!("{}|노래교실|90001", js::kst_today())));
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn unknown_result_is_remembered_and_not_retried() {
    let f = Arc::new(Mutex::new(Fake { replies: vec![json!({"ok": false, "발송확인불가": 1, "error": "SENS 시간 초과"})], ..Default::default() }));
    let (conf, dir) = setup(&fake_server(f.clone()).await, json!({}));
    let r = rt(vec![absent("90001")]);
    let a = auto::run(&conf, &r).await.unwrap();
    assert_eq!(a["결과"], json!("확인불가"));
    assert_eq!(a["확인불가수"], json!(1));
    let st = state::read(&conf).await.unwrap();
    let k = format!("{}|노래교실|90001", js::kst_today());
    assert!(state::has(&st, "확인불가", &k) && !state::has(&st, "보낸것", &k));
    assert_eq!(missed::summary(&st, &js::kst_today())["오늘확인불가수"], json!(1));
    auto::run(&conf, &r).await.unwrap();
    assert_eq!(f.lock().unwrap().sends.len(), 1, "확인불가 건은 다시 묻지 않는다");
    let hist = std::fs::read_to_string(dir.join("문자_발송이력.csv")).unwrap();
    assert_eq!(hist.matches("확인불가").count(), 1);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn server_failure_is_not_remembered_as_sent() {
    let f = Arc::new(Mutex::new(Fake { replies: vec![json!({"ok": false, "error": "거절"})], ..Default::default() }));
    let (conf, dir) = setup(&fake_server(f.clone()).await, json!({}));
    let r = rt(vec![absent("90001")]);
    let a = auto::run(&conf, &r).await.unwrap();
    assert_eq!(a["결과"], json!("실패"));
    let st = state::read(&conf).await.unwrap();
    assert!(!state::has(&st, "보낸것", &format!("{}|노래교실|90001", js::kst_today())));
    let b = auto::run(&conf, &r).await.unwrap();
    assert_eq!(b["보낸수"], json!(1), "실패한 건은 다음 점검에서 다시 보낸다(잃지 않음)");
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn quiet_hours_block_and_mark_waiting() {
    let f = Arc::new(Mutex::new(Fake::default()));
    let h = js::kst_hour();
    let (conf, dir) = setup(&fake_server(f.clone()).await, json!({"발송금지시간": {"시작": h, "끝": (h + 1) % 24}}));
    assert!(auto::quiet_now(&conf));
    let mut st = state::default();
    missed::put(&mut st, &absent("90001"), "대기", "", "");
    state::write(&conf, &st).await.unwrap();
    let a = auto::run(&conf, &rt(vec![absent("90001")])).await.unwrap();
    assert_eq!(a["이유"], json!("지금은 발송금지시간입니다"));
    assert!(f.lock().unwrap().sends.is_empty());
    let st = state::read(&conf).await.unwrap();
    let v = &st["자동대상"][js::kst_today()][format!("{}|노래교실|90001", js::kst_today())];
    assert_eq!(v["사유"], json!("발송금지시간"));
    // 기본값 21~8
    let c2 = json!({"문자": {}});
    let q = auto::quiet_now(&c2);
    assert_eq!(q, h >= 21 || h < 8);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn daily_cap_marks_missed_without_carry_over() {
    let f = Arc::new(Mutex::new(Fake::default()));
    let (conf, dir) = setup(&fake_server(f.clone()).await, json!({"자동발송": {"사용": true, "지연분": 60, "하루최대": 1}}));
    let a = auto::run(&conf, &rt(vec![absent("90001"), absent("90005"), absent("90006")])).await.unwrap();
    assert_eq!(a["보낸수"], json!(1));
    assert_eq!(a["미발송수"], json!(2));
    let st = state::read(&conf).await.unwrap();
    let s = missed::summary(&st, &js::kst_today());
    assert_eq!(s["오늘미발송수"], json!(2));
    assert!(s["오늘"].as_array().unwrap().iter().all(|x| x["사유"].as_str().unwrap().starts_with("하루 한도 초과")));
    // 날이 바뀌면(마감) 대기 → 미발송, 어제 점검이 없었으면 'PC 꺼짐'
    let mut st2 = json!({"자동대상": {"2026-10-01": {"k": {"날짜": "2026-10-01", "상태": "대기", "사유": ""}}}, "점검일": {}});
    missed::close(&mut st2, "2026-10-02");
    assert_eq!(st2["자동대상"]["2026-10-01"]["k"]["상태"], json!("미발송"));
    assert_eq!(st2["자동대상"]["2026-10-01"]["k"]["사유"], json!(missed::WHY_OFF));
    let n = missed::yesterday_missing(&mut json!({"점검일": {}}), "2026-10-01", &[json!({"날짜": "2026-10-01", "수업명": "a", "회원번호": "1"})]);
    assert_eq!(n, 1);
    let n2 = missed::yesterday_missing(&mut json!({"점검일": {"2026-10-01": "x"}}), "2026-10-01", &[json!({"날짜": "2026-10-01", "수업명": "a", "회원번호": "1"})]);
    assert_eq!(n2, 0);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn mock_mode_never_calls_server_and_blocks_auto_repeat() {
    let f = Arc::new(Mutex::new(Fake::default()));
    let (conf, dir) = setup(&fake_server(f.clone()).await, json!({"모의발송": true}));
    let r = rt(vec![absent("90001")]);
    assert_eq!(auto::run(&conf, &r).await.unwrap()["결과"], json!("모의"));
    assert_eq!(auto::run(&conf, &r).await.unwrap()["모의로건너뜀"], json!(1));
    assert!(f.lock().unwrap().sends.is_empty());
    let _ = sync::make_text(&conf, &absent("90001"), None).unwrap();
    let _ = std::fs::remove_dir_all(dir);
}
