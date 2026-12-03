//! 연결 분석 — 골든(서버 buildInput·일정 함수) + PC 투영 동치(JS 생성기: PC==D1) + 실명 경계 + 제출 흐름.
//! agent/test/pc-analysis.test.mjs 의 A·B·C·D 를 옮겼다.

use axum::{extract::State, http::StatusCode, routing::get, routing::post, Json, Router};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tc_pc::analysis::{self, as_of_for, build_input, forbidden_key_in, month_end, previous_month, project_analysis_pc, AnalysisClient};
use tc_pc::js;
use tc_pc::store::{open_store, PcStore, W};

fn golden(name: &str) -> Value {
    let p = format!("{}/../../golden/data/shared/{}", env!("CARGO_MANIFEST_DIR"), name);
    serde_json::from_str(&std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("{}: {}", p, e))).unwrap()
}

#[test]
fn golden_build_input() {
    for case in golden("analysis-build-input.json").as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let r = build_input(&case["input"]);
        if let Some(code) = case["output"].get("error") {
            assert_eq!(r.err().map(|e| e.code), code.as_str().map(|s| s.to_string()), "{}", name);
        } else {
            let got = r.unwrap_or_else(|e| panic!("{}: {}", name, e.code));
            assert_eq!(js::stringify(&got), js::stringify(&case["output"]), "{}", name);
        }
    }
}

#[test]
fn golden_schedule_fns() {
    let mut n = 0;
    for case in golden("analysis-schedule.json").as_array().unwrap() {
        let i = &case["input"];
        let out = &case["output"];
        match i["fn"].as_str().unwrap() {
            "previousMonth" => assert_eq!(json!(previous_month(i["today"].as_str().unwrap())), *out),
            "monthEnd" => assert_eq!(json!(month_end(i["month"].as_str().unwrap())), *out),
            "kstToday" => assert_eq!(json!(analysis::kst_today(Some(i["nowMs"].as_i64().unwrap()))), *out),
            "asOfFor" => match as_of_for(i["month"].as_str().unwrap(), i["serverAsOf"].as_str().unwrap()) {
                Ok(v) => assert_eq!(json!(v), *out),
                Err(e) => assert_eq!(json!({ "error": e.code }), *out),
            },
            _ => continue, // dueMonth 은 app(analysis-schedule) 담당
        }
        n += 1;
    }
    assert!(n >= 11);
}

// ── PC 투영 동치 ──────────────────────────────────────────────────────────
const NAME: &str = "비밀이름";
const PHONE: &str = "01012345678";
const MEMO: &str = "비밀메모내용";
const STAFF: &str = "staff@test-yh.or.kr";

fn shift(day: &str, n: i64) -> String {
    analysis::projection::shift(day, n as f64).unwrap()
}

/// pc-analysis.test.mjs dataset/seedPc 와 같은 데이터.
fn seed(day: &str, opts: &Value) -> PcStore {
    let s = open_store(":memory:", "yh", false).unwrap();
    let b = || W::src("bootstrap");
    let o = |k: &str| opts.get(k).cloned().unwrap_or(Value::Null);
    for (id, name, d) in [("c1", "비밀수업", "월"), ("c2", "숨긴수업", "화"), ("c3", "끝난수업", "수")] {
        s.upsert_class(&json!({ "id": id, "name": name, "day": d, "cap": 20 }), b()).unwrap();
    }
    for (no, name, phone) in [("M001", NAME, PHONE), ("M002", "다른이름", "01087654321"), ("M003", "셋째", "0"), ("M004", "넷째", "0")] {
        s.upsert_member(&json!({ "memberNo": no, "name": name, "phone": phone }), b()).unwrap();
    }
    for (c, m, st) in [("c1", "M001", "active"), ("c2", "M001", "active"), ("c1", "M002", "active"), ("c1", "M003", "inactive"), ("c2", "M004", "active"), ("c3", "M001", "active")] {
        s.upsert_enrollment(&json!({ "classId": c, "memberNo": m, "status": st }), b()).unwrap();
    }
    let mut att: Vec<(String, String, i64, String, Value)> = vec![];
    for n in 1..=8 {
        att.push(("c1".into(), "M001".into(), n, shift(day, if n <= 4 { -50 + n } else { -9 + n }), json!(if n <= 4 { "출석" } else { "결석" })));
    }
    att.push(("c1".into(), "M001".into(), 9, day.into(), if o("round9").is_null() { Value::Null } else { o("round9") }));
    att.push(("c2".into(), "M001".into(), 3, day.into(), json!("출석")));
    att.push(("c1".into(), "M002".into(), 1, day.into(), json!("출석")));
    att.push(("c1".into(), "M003".into(), 1, shift(day, -3), json!("결석")));
    att.push(("c1".into(), "M001".into(), 0, shift(day, -200), json!("결석")));
    if js::truthy(&o("endedClass")) {
        att.push(("c3".into(), "M001".into(), 1, shift(day, -4), json!("결석")));
    }
    for (c, m, r, d, st) in &att {
        s.set_attendance(&json!({ "classId": c, "memberNo": m, "sessionDate": d, "roundNo": r, "status": st, "recordedBy": STAFF, "recordedAt": format!("{}T01:00:00Z", d) }), b()).unwrap();
    }
    s.set_attendance(&json!({ "classId": "c1", "memberNo": "M002", "sessionDate": shift(day, -2), "roundNo": 2, "status": "결석", "recordedBy": STAFF }), b()).unwrap();
    s.clear_attendance(&json!({ "classId": "c1", "memberNo": "M002", "sessionDate": shift(day, -2) }), W::src("web").by(Some(STAFF.into()))).unwrap();
    s.end_class("c3", W::src("web")).unwrap();
    let mut iv = vec![
        ("iv-1", shift(day, -2), "유선연락", vec!["건강", "입원"], STAFF.to_string(), format!("{}T03:00:00Z", shift(day, -2)), None),
        ("iv-2", day.to_string(), "대면", vec![], STAFF.to_string(), format!("{}T04:00:00Z", day), Some(format!("{}T05:00:00Z", day))),
        ("iv-3", day.to_string(), "대면", vec![], STAFF.to_string(), format!("{}T00:00:00Z", shift(day, 1)), None),
        ("iv-4", day.to_string(), "메모", vec![], "숨긴담당자".to_string(), format!("{}T00:30:00Z", day), None),
    ];
    if js::truthy(&o("lateContactByName")) {
        iv.push(("iv-5", day.to_string(), "문자회신", vec![], "이름으로기록".to_string(), format!("{}T06:00:00Z", day), None));
    }
    for (id, d, action, reasons, by, at, del) in &iv {
        s.record_intervention(&json!({ "id": id, "classId": "c1", "memberNo": "M001", "sessionDate": d, "action": action, "reasons": reasons, "recordedBy": by, "recordedAt": at }), "web").unwrap();
        if let Some(del) = del {
            s.delete_intervention(id, Some(del), Some(STAFF)).unwrap();
        }
    }
    s.add_memo(MEMO, Some(day), Some("c1"), Some("M001"), Some(STAFF), None).unwrap();
    if !js::truthy(&o("noActions")) {
        s.record_analysis_action("a0000000-0000-4000-8000-000000000001", "M001", "문자회신", Some("adm@test-yh.or.kr"), Some(&format!("{}T01:00:00Z", shift(day, -1))), Some(&day[..7])).unwrap();
    }
    s
}

fn vectors() -> Value {
    serde_json::from_str(&std::fs::read_to_string(format!("{}/tests/data/mig/analysis-pc.json", env!("CARGO_MANIFEST_DIR"))).unwrap()).unwrap()
}

#[test]
fn projection_pc_equals_server_vectors() {
    let v = vectors();
    let day = v["day"].as_str().unwrap();
    for c in v["cases"].as_array().unwrap() {
        let s = seed(day, &c["opts"]);
        let pd = c["periodDays"].as_i64().unwrap();
        let out = project_analysis_pc(&s, "시험기관", day, pd, &c["context"]).unwrap();
        assert_eq!(js::stringify(&out["input"]), c["text"].as_str().unwrap(), "opts={} period={}", c["opts"], pd);
        assert_eq!(out["undated"], c["undated"]);
        let m = out["input"]["items"].as_array().unwrap().iter().find(|i| i["memberNo"] == "M001").unwrap()["metrics"].clone();
        if c["opts"].as_object().unwrap().is_empty() {
            assert_eq!(m["lastContact"], json!(shift(day, -1)));
            assert_eq!(m["lastContactBy"], json!("adm@test-yh.or.kr"));
            assert_eq!(m["consecutive"], json!(0));
        }
    }
}

#[test]
fn projection_mutation_is_caught() {
    // 묘비를 되살리면 D1(=골든)과 달라져야 한다
    let v = vectors();
    let day = v["day"].as_str().unwrap();
    let c = v["cases"].as_array().unwrap().iter().find(|c| c["opts"].get("endedClass").is_some()).unwrap();
    let s = seed(day, &c["opts"]);
    s.restore_attendance(&json!({ "classId": "c1", "memberNo": "M002", "sessionDate": shift(day, -2) }), W::default()).unwrap();
    let out = project_analysis_pc(&s, "시험기관", day, 56, &c["context"]).unwrap();
    assert_ne!(js::stringify(&out["input"]), c["text"].as_str().unwrap());
}

#[test]
fn identity_boundary() {
    let v = vectors();
    let day = v["day"].as_str().unwrap();
    let c = v["cases"].as_array().unwrap().iter().find(|c| c["opts"].get("lateContactByName").is_some()).unwrap();
    let s = seed(day, &c["opts"]);
    let out = project_analysis_pc(&s, "시험기관", day, 168, &c["context"]).unwrap();
    let text = js::stringify(&out["input"]);
    for f in [NAME, PHONE, MEMO, "건강", "입원", "비밀수업", "숨긴수업", "끝난수업", "숨긴담당자", "이름으로기록", "reasons", "recorded_by", "class_id", "c1"] {
        assert!(!text.contains(f), "{}", f);
    }
    assert_eq!(forbidden_key_in(&out["input"]), None);
    let base = json!({ "institutionName": "x", "asOf": day, "periodDays": 56, "items": [{ "memberNo": "M001", "metrics": { "present": 1 } }] });
    assert_eq!(forbidden_key_in(&base), None);
    let cases: Vec<(Box<dyn Fn(&mut Value)>, &str)> = vec![
        (Box::new(|v| v["name"] = json!(NAME)), ".name"),
        (Box::new(|v| v["items"][0]["Name"] = json!(NAME)), ".items[0].Name"),
        (Box::new(|v| v["items"][0]["metrics"]["phone"] = json!(PHONE)), ".items[0].metrics.phone"),
        (Box::new(|v| v["items"][0]["metrics"]["memo"] = json!(MEMO)), ".items[0].metrics.memo"),
        (Box::new(|v| v["items"][0]["metrics"]["days"] = json!({ "reasonText": "x" })), ".items[0].metrics.days.reasonText"),
        (Box::new(|v| v["items"].as_array_mut().unwrap().push(json!({ "memberNo": "M002", "memberName": NAME }))), ".items[1].memberName"),
    ];
    for (m, at) in cases {
        let mut x = base.clone();
        m(&mut x);
        assert_eq!(forbidden_key_in(&x).as_deref(), Some(at));
    }
}

// ── 제출 흐름(가짜 서버) ──────────────────────────────────────────────────
#[derive(Default)]
struct Fake {
    calls: Vec<(String, String, Value)>,
    ctx: Value,
    submit: Option<(u16, Value)>,
    gate: Option<(u16, Value)>,
}
type S = Arc<Mutex<Fake>>;
async fn fake_server(f: S) -> String {
    async fn ctx(State(f): State<S>) -> (StatusCode, Json<Value>) {
        let mut g = f.lock().unwrap();
        g.calls.push(("GET".into(), "/api/pc/analysis/context".into(), Value::Null));
        if let Some((st, b)) = &g.gate {
            return (StatusCode::from_u16(*st).unwrap(), Json(b.clone()));
        }
        (StatusCode::OK, Json(g.ctx.clone()))
    }
    async fn sub(State(f): State<S>, Json(body): Json<Value>) -> axum::response::Response {
        let mut g = f.lock().unwrap();
        g.calls.push(("POST".into(), "/api/pc/analysis/submit".into(), body.clone()));
        use axum::response::IntoResponse;
        if let Some((st, b)) = &g.submit {
            let mut r = (StatusCode::from_u16(*st).unwrap(), Json(b.clone())).into_response();
            r.headers_mut().insert("retry-after", "60".parse().unwrap());
            return r;
        }
        (StatusCode::OK, Json(json!({ "ok": true, "result": { "month": body["month"], "mode": "rules", "runId": "33333333-3333-4333-8333-333333333333", "items": [] } }))).into_response()
    }
    let app = Router::new().route("/api/pc/analysis/context", get(ctx)).route("/api/pc/analysis/submit", post(sub)).with_state(f);
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    format!("http://{}", addr)
}
fn base_case() -> (String, Value) {
    let v = vectors();
    let day = v["day"].as_str().unwrap().to_string();
    let c = v["cases"][0]["context"].clone();
    (day, c)
}

#[tokio::test]
async fn submit_flow() {
    let (day, ctx) = base_case();
    let f: S = Arc::new(Mutex::new(Fake { ctx: ctx.clone(), ..Default::default() }));
    let base = fake_server(f.clone()).await;
    let client = AnalysisClient::new(&base, "tcsync_test", "install-1");
    let mut pc = seed(&day, &json!({}));
    let result = analysis::submit_analysis(&mut pc, &client, Some(&day[..7]), Some("시험기관"), &day, None).await.unwrap();
    assert_eq!(result["mode"], "rules");
    let calls = f.lock().unwrap().calls.clone();
    assert_eq!(calls.iter().map(|c| format!("{} {}", c.0, c.1)).collect::<Vec<_>>(), vec!["GET /api/pc/analysis/context", "POST /api/pc/analysis/submit"]);
    let body = &calls[1].2;
    let mut keys: Vec<&String> = body.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, vec!["input", "month", "periodDays", "termId"]);
    assert_eq!(body["periodDays"], 168);
    assert_eq!(body["termId"], "t1");
    assert_eq!(body["input"]["asOf"], json!(day));
    let t = js::stringify(body);
    assert!(!t.contains(NAME) && !t.contains(PHONE) && !t.contains(MEMO));
    assert_eq!(pc.get_analysis_context("scheduleWindows").unwrap(), ctx["scheduleWindows"]);
    assert_eq!(pc.get_analysis_context("term").unwrap()["termId"], "t1");
    let saved = pc.one("SELECT month, period_days, input_json FROM analysis_inputs", []).unwrap().unwrap();
    assert_eq!(saved["period_days"], 168);
    assert_eq!(serde_json::from_str::<Value>(saved["input_json"].as_str().unwrap()).unwrap(), body["input"]);
    assert_eq!(pc.get_analysis_result(Some(&day[..7])).unwrap().unwrap()["result"]["runId"], "33333333-3333-4333-8333-333333333333");

    // 지난달 기본 · 기간 어휘
    assert_eq!(analysis::submit::submit(&mut pc, &client, None, Some(30), None, Some(&day)).await.unwrap_err().code, "ANALYSIS_BAD_PERIOD");
    f.lock().unwrap().calls.clear();
    analysis::submit_analysis(&mut pc, &client, None, Some("시험기관"), &day, None).await.unwrap();
    let calls = f.lock().unwrap().calls.clone();
    assert_eq!(calls[1].2["month"], json!(previous_month(&day)));
    assert_eq!(calls[1].2["input"]["asOf"], json!(month_end(&previous_month(&day))));

    // analysis.request 사건
    f.lock().unwrap().calls.clear();
    analysis::on_analysis_request(&mut pc, &client, &json!({ "kind": "analysis.request", "key": &day[..7], "payload": { "requestedBy": "adm@x", "periodDays": 56 } }), &day).await.unwrap();
    let calls = f.lock().unwrap().calls.clone();
    assert_eq!(calls[1].2["month"], json!(&day[..7]));
    assert_eq!(calls[1].2["periodDays"], 56);
    assert_eq!(analysis::on_analysis_request(&mut pc, &client, &json!({ "kind": "attendance.set", "key": "x" }), &day).await.unwrap_err().code, "ANALYSIS_NOT_REQUEST");

    // 서버 거절은 코드·상태·retryAfter 그대로, 결과는 저장하지 않고 입력은 보관
    let mut pc2 = seed(&day, &json!({}));
    f.lock().unwrap().submit = Some((429, json!({ "ok": false, "code": "ANALYSIS_DAILY_LIMIT", "error": "한도" })));
    let e = analysis::submit_analysis(&mut pc2, &client, Some(&day[..7]), None, &day, None).await.unwrap_err();
    assert_eq!(e.message, "ANALYSIS_DAILY_LIMIT");
    assert_eq!(e.status, Some(429));
    assert_eq!(e.extra["retryAfter"], "60");
    assert!(pc2.get_analysis_result(Some(&day[..7])).unwrap().is_none());
    assert_eq!(pc2.count("SELECT COUNT(*) AS n FROM analysis_inputs", &[]).unwrap(), 1);
}

#[tokio::test]
async fn gate_messages() {
    let (day, ctx) = base_case();
    let f: S = Arc::new(Mutex::new(Fake { ctx, ..Default::default() }));
    let base = fake_server(f.clone()).await;
    let client = AnalysisClient::new(&base, "tcsync_test", "install-1");
    let mut pc = open_store(":memory:", "yh", false).unwrap();
    let gate = |code: &str, err: &str| {
        f.lock().unwrap().gate = Some((403, json!({ "ok": false, "code": code, "error": err })));
    };
    gate("PC_MODE_OFF", "이 기관은 PC 원본 모드가 아닙니다(data_mode=pc-migrating). 웹 관리 화면에서 [원본 PC로 전환 시작] 을 먼저 누르십시오.");
    let e = analysis::submit_analysis(&mut pc, &client, Some(&day[..7]), None, &day, None).await.unwrap_err();
    assert_eq!(e.code, "PC_MODE_OFF");
    assert_eq!(e.status, Some(403));
    assert!(e.message.contains("이행이 끝난 뒤 사용할 수 있습니다"));
    assert!(e.detail.as_str().unwrap().contains("이행이 끝난 뒤") && !e.detail.as_str().unwrap().contains("전환 시작"));
    gate("PC_MODE_OFF", "(data_mode=server)");
    let e = analysis::submit_analysis(&mut pc, &client, Some(&day[..7]), None, &day, None).await.unwrap_err();
    assert!(e.message.contains("PC 원본 모드가 아니라"));
    gate("PC_INSTALL_UNBOUND", "x");
    let e = analysis::submit_analysis(&mut pc, &client, Some(&day[..7]), None, &day, None).await.unwrap_err();
    assert!(e.code == "PC_INSTALL_UNBOUND" && e.message.contains("이행이 끝나고"));
    gate("ANALYSIS_DOWN", "시험");
    let e = analysis::submit_analysis(&mut pc, &client, Some(&day[..7]), None, &day, None).await.unwrap_err();
    assert_eq!(e.message, "ANALYSIS_DOWN");
    assert!(e.detail.as_str().unwrap().contains("시험"));
}
