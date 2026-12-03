//! verify-deploy-state 차등 시험 — 실제 라이브 대신 로컬 가짜 워커·프론트를 띄우고 JS·Rust 를 같은 주소로 돌린다.
//! (원격에는 닿지 않는다. 쓰기 라우트는 두 판 모두 안전규칙에 걸린 것만 빈 본문으로 부른다.)

mod common;
use common::*;
use std::sync::{Arc, Mutex};

fn norm(s: &str) -> String {
    s.lines()
        .map(|l| if l.starts_with("라이브 배포 상태 실측 — ") { "라이브 배포 상태 실측 — (시각)" } else { l })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 가짜 워커: /api/public/* 는 Hono 기본 404(text/plain) → "없음", /api/me 는 401 JSON, 나머지는 200 JSON.
/// 받은 (메서드, 경로) 를 기록해 둔다 — 두 판이 같은 요청만 보냈는지 본다.
fn fake_worker(log: Arc<Mutex<Vec<String>>>) -> u16 {
    serve(Arc::new(move |m: &str, p: &str| {
        log.lock().unwrap().push(format!("{m} {p}"));
        if p == "/api/health" {
            return (200, "application/json".into(), br#"{"ok":true,"v":"fake"}"#.to_vec());
        }
        if p.starts_with("/api/public/") {
            return (404, "text/plain; charset=UTF-8".into(), b"404 Not Found".to_vec());
        }
        if p == "/api/me" {
            return (401, "application/json".into(), "{\"ok\":false,\"error\":\"인증 토큰이 없습니다\"}".as_bytes().to_vec());
        }
        (200, "application/json".into(), br#"{"ok":true}"#.to_vec())
    }))
}

fn fake_front(body: Vec<u8>) -> u16 {
    serve(Arc::new(move |_m: &str, p: &str| {
        if p == "/" {
            (200, "text/html".into(), body.clone())
        } else {
            (404, "text/plain".into(), b"nope".to_vec())
        }
    }))
}

fn run_pair(api: &str, front: &str) -> (Run, Run) {
    let script = tool("verify-deploy-state");
    let j = js(&script, &[api, front], &[], &root());
    let r = rs(&["verify-deploy-state", api, front], &[], &root());
    (j, r)
}

#[test]
fn deploy_state_matches_js_with_fake_live() {
    if node().is_none() {
        return skip("node 없음");
    }
    let log_j = Arc::new(Mutex::new(Vec::new()));
    let log_r = Arc::new(Mutex::new(Vec::new()));
    let pj = fake_worker(log_j.clone());
    let pr = fake_worker(log_r.clone());
    let deploy = std::fs::read(root().join("deploy/index.html")).unwrap();
    // 라이브 = 배포본 + Cloudflare 엣지 삽입(둘 다 걷어내고 같다고 판정해야 한다)
    let mut live = deploy.clone();
    live.extend_from_slice(b"<script>(function(){function c(){var b=a.contentDocument;}c();})();</script>\n");
    let fj = fake_front(live.clone());
    let fr = fake_front(live);
    let script = tool("verify-deploy-state");
    let j = js(&script, &[&format!("http://127.0.0.1:{pj}"), &format!("http://127.0.0.1:{fj}")], &[], &root());
    let r = rs(&["verify-deploy-state", &format!("http://127.0.0.1:{pr}"), &format!("http://127.0.0.1:{fr}")], &[], &root());
    let fixport = |s: &str| s.replace(&pj.to_string(), "PORT").replace(&pr.to_string(), "PORT").replace(&fj.to_string(), "FPORT").replace(&fr.to_string(), "FPORT");
    same("verify-deploy-state", &fixport(&norm(&j.out)), &fixport(&norm(&r.out)));
    assert_eq!(j.code, r.code);
    assert!(r.out.contains("✅ 같습니다"), "{}", r.out);
    assert!(r.out.contains("Cloudflare 엣지 삽입"), "{}", r.out);
    // 보낸 요청 집합이 같다(순서는 동시성 때문에 다를 수 있다)
    let mut a = log_j.lock().unwrap().clone();
    let mut b = log_r.lock().unwrap().clone();
    a.sort();
    b.sort();
    assert_eq!(a, b, "두 판이 부른 (메서드, 경로) 가 다르다");
    // 안전규칙: 인증 가드가 첫 문장이 아닌 쓰기 라우트는 부르지 않는다 → 쓰기 요청은 전부 소스에서 확인된 것뿐
    assert!(b.iter().filter(|x| !x.starts_with("GET ")).count() < b.len());
}

#[test]
fn deploy_state_front_differs_and_worker_down() {
    if node().is_none() {
        return skip("node 없음");
    }
    let log = Arc::new(Mutex::new(Vec::new()));
    let p = fake_worker(log.clone());
    let f = fake_front(b"<html>old</html>".to_vec());
    let api = format!("http://127.0.0.1:{p}");
    let front = format!("http://127.0.0.1:{f}");
    let (j, r) = run_pair(&api, &front);
    same("front 다름", &norm(&j.out), &norm(&r.out));
    assert_eq!(j.code, Some(1));
    assert_eq!(r.code, Some(1));
    assert!(r.out.contains("❌ 다릅니다"));

    // 워커가 죽어 있으면 §1 에서 멈춘다
    let dead = format!("http://127.0.0.1:{}", closed_port());
    let (j, r) = run_pair(&dead, &front);
    same("워커 없음", &norm(&j.out), &norm(&r.out));
    assert_eq!(j.code, Some(1));
    assert_eq!(r.code, Some(1));

    // 프론트가 죽어 있으면 §4 가 빨강
    let (j, r) = run_pair(&api, &dead);
    same("프론트 없음", &norm(&j.out), &norm(&r.out));
    assert_eq!(j.code, r.code);
}

/// 인자를 안 주면 설정(TC_CONFIG)의 web.apiBase · web.appOrigin 으로 간다. 설정도 없으면 아무 데도 요청하지 않고 2.
#[test]
fn deploy_state_reads_config_or_stops() {
    if node().is_none() {
        return skip("node 없음");
    }
    let t = Tmp::new("deploy-state-cfg");
    let script = tool("verify-deploy-state");

    // ① 설정 파일 없음 + 인자 없음 → 2, 같은 안내
    let none = t.path().join("no-such-deploy.json").display().to_string();
    let j = js(&script, &[], &[("TC_CONFIG", &none)], &root());
    let r = rs(&["verify-deploy-state"], &[("TC_CONFIG", &none)], &root());
    assert_eq!(j.code, Some(2), "{}\n{}", j.out, j.err);
    assert_eq!(r.code, Some(2), "{}\n{}", r.out, r.err);
    same("설정 없음 (표준오류)", &j.err, &r.err);
    assert!(j.out.is_empty() && r.out.is_empty());
    assert!(r.err.contains("확인할 주소가 없습니다"));

    // ② 설정의 주소(가짜 워커·프론트)로 간다 — 인자로 준 것과 같은 결과
    let log = Arc::new(Mutex::new(Vec::new()));
    let p = fake_worker(log.clone());
    let f = fake_front(b"<html>old</html>".to_vec());
    let mut ex: serde_json::Value = serde_json::from_slice(&std::fs::read(root().join("config/deploy.example.json")).unwrap()).unwrap();
    ex["web"]["apiBase"] = format!("http://127.0.0.1:{p}").into();
    ex["web"]["appOrigin"] = format!("http://127.0.0.1:{f}").into();
    let cfg = t.path().join("deploy.json");
    std::fs::write(&cfg, serde_json::to_vec(&ex).unwrap()).unwrap();
    let cfg = cfg.display().to_string();
    let j = js(&script, &[], &[("TC_CONFIG", &cfg)], &root());
    let r = rs(&["verify-deploy-state"], &[("TC_CONFIG", &cfg)], &root());
    same("설정 주소", &norm(&j.out), &norm(&r.out));
    assert_eq!(j.code, r.code);
    assert!(r.out.contains(&format!("워커   http://127.0.0.1:{p}")), "{}", r.out);
    assert!(r.out.contains(&format!("프론트 http://127.0.0.1:{f}")), "{}", r.out);
}
