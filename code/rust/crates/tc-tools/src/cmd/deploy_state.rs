//! verify-deploy-state.mjs — 라이브 배포 상태 실측(읽기 전용 HTTP 조회 + git 상태).
//!
//! JS 와 같은 안전규칙: GET 은 부르고, 쓰기 라우트는 "첫 문장이 인증 가드" 이거나 사람이 확인한 예외일 때만
//! 빈 본문 "{}" 로 부른다. 인자로 API_BASE · FRONT_BASE 를 바꿀 수 있어 시험은 로컬 가짜 서버로 한다.

use crate::js::{self, Text, U};
use crate::paths;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

const TIMEOUT_MS: u64 = 15000;
const CONCURRENCY: usize = 6;

/* ── ICU 루트 정렬(localeCompare) 의 ASCII 부분 ─────────────────────────── */
const PUNCT_ORDER: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
fn primary(c: char) -> (u32, u32) {
    if c == '\t' || c == '\n' || c == '\r' || c == ' ' {
        return (0, c as u32);
    }
    if let Some(p) = PUNCT_ORDER.find(c) {
        return (1, p as u32);
    }
    if c.is_ascii_digit() {
        return (2, c as u32);
    }
    if c.is_ascii_alphabetic() {
        return (3, c.to_ascii_lowercase() as u32);
    }
    (4, c as u32)
}
pub fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    let pa: Vec<_> = a.chars().map(primary).collect();
    let pb: Vec<_> = b.chars().map(primary).collect();
    pa.cmp(&pb)
        .then_with(|| {
            // 3차: 같은 글자면 소문자가 먼저
            let ta: Vec<bool> = a.chars().map(|c| c.is_ascii_uppercase()).collect();
            let tb: Vec<bool> = b.chars().map(|c| c.is_ascii_uppercase()).collect();
            ta.cmp(&tb)
        })
        .then_with(|| a.cmp(b))
}

/* ── 날짜 (new Date().toISOString()) ── */
pub fn iso_now() -> String {
    let d = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let ms = d.as_millis() as i64;
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (y, m, dd) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{dd:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3_600_000,
        rem / 60_000 % 60,
        rem / 1000 % 60,
        rem % 1000
    )
}
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/* ── 라우트 ── */
const BASE_GUARDS: &[&str] = &["requireUser", "requireActor", "requireAdmin", "requireDev", "requireSyncKey"];

#[derive(Clone)]
struct Route {
    method: String,
    path: String,
    file: String,
    line: usize,
    auth_first: bool,
}

fn discover_guard_names(sources: &[(String, Text)]) -> Vec<String> {
    let mut names: Vec<String> = BASE_GUARDS.iter().map(|s| s.to_string()).collect();
    let base_re = js::re(&format!(r"\b(?:{})\s*\(", BASE_GUARDS.join("|")));
    let decl_re = js::re(r"(?:async\s+function\s+(\w+)\s*\(|(?:const|let)\s+(\w+)\s*=\s*async\s*\()");
    for (_, src) in sources {
        for d in src.find_all(&decl_re) {
            let name = d.groups[1].clone().or_else(|| d.groups[2].clone()).unwrap_or_default();
            let win = js::s(&src.u[d.index..(d.index + 1200).min(src.len())]);
            if base_re.is_match(&win).unwrap_or(false) && !names.contains(&name) {
                names.push(name);
            }
        }
    }
    names
}

fn parse_worker_routes(worker_src: &std::path::Path) -> Vec<Route> {
    let files: Vec<String> = paths::readdir_sorted(worker_src).into_iter().filter(|f| f.ends_with(".js")).collect();
    let sources: Vec<(String, Text)> =
        files.iter().map(|f| (f.clone(), Text::from_str(&super::read_utf8(&worker_src.join(f)).unwrap_or_default()))).collect();
    let guards = discover_guard_names(&sources);
    let guard_re = js::re(&format!(r"await\s+(?:{})\s*\(", guards.join("|")));
    let risk_re = js::re(r"(?i)\.db\b|c\.req\.json|readJson|INSERT\s|UPDATE\s|DELETE\s+FROM|noteAttempt");
    let route_re = js::re(r#"\bapp\s*\.\s*(get|post|put|delete|patch)\s*\(\s*(["'`])(/[^"'`\n]*)\2"#);
    let mut routes = Vec::new();
    for (f, src) in &sources {
        for m in src.find_all(&route_re) {
            let head = Text::new(src.u[m.end..(m.end + 600).min(src.len())].to_vec());
            let guard_at = head.find(&guard_re).map(|h| h.index);
            let risk_at = head.find(&risk_re).map(|h| h.index);
            let auth_first = match (guard_at, risk_at) {
                (Some(g), None) => {
                    let _ = g;
                    true
                }
                (Some(g), Some(r)) => g < r,
                _ => false,
            };
            routes.push(Route {
                method: m.groups[1].clone().unwrap().to_uppercase(),
                path: m.groups[3].clone().unwrap(),
                file: f.clone(),
                line: m.line,
                auth_first,
            });
        }
    }
    routes.sort_by(|a, b| locale_compare(&format!("{}{}", a.path, a.method), &format!("{}{}", b.path, b.method)));
    routes
}

fn reviewed_safe(key: &str) -> Option<&'static str> {
    match key {
        "POST /api/auth/naver-login" => Some("본문에 code 가 없으면 네이버 토큰 교환 전에 400 으로 끝난다(index.js `if (!code)`). DB 를 건드리지 않는다."),
        "POST /api/public/:slug/instructor-codes/session" => Some("빈 본문이면 classId·code 검사에서 400 으로 끝난다. 시도기록(noteAttempt)·잠금(gateAttempts)은 그 뒤 줄이라 실행되지 않는다(codes.js)."),
        "POST /api/instructor-codes/session" => Some("옛 경로 안내용 스텁이다 — c.json(...) 한 줄이고 DB 를 건드리지 않는다(codes.js)."),
        _ => None,
    }
}
fn probe_plan(r: &Route) -> (bool, String) {
    if r.method == "GET" {
        return (true, String::new());
    }
    if let Some(w) = reviewed_safe(&format!("{} {}", r.method, r.path)) {
        return (true, w.into());
    }
    if r.auth_first {
        return (true, "핸들러 첫 문장이 인증 가드 — 토큰 없이 부르면 401 로 끝난다".into());
    }
    (false, "인증 가드가 첫 문장이 아니어서 상태를 바꿀 위험이 있습니다".into())
}
fn fill_params(p: &str) -> String {
    let rx = js::re(r":([A-Za-z_]\w*)");
    let mut out = String::new();
    let mut last = 0;
    for c in rx.captures_iter(p) {
        let c = c.unwrap();
        let m = c.get(0).unwrap();
        out.push_str(&p[last..m.start()]);
        let v = match &c[1] {
            "slug" => "yh",
            "id" => "0",
            "classId" => "0",
            "email" => "probe@example.invalid",
            "domain" => "example.invalid",
            _ => "0",
        };
        out.push_str(&super::check_origins::encode_uri_component(v));
        last = m.end();
    }
    out.push_str(&p[last..]);
    out
}

/* ── 프론트 경로 ── */
fn is_q(c: u16) -> bool {
    c == b'"' as u16 || c == b'\'' as u16 || c == b'`' as u16
}
fn find_string_end(s: &[u16], i: usize) -> usize {
    let q = s[i];
    let mut j = i + 1;
    while j < s.len() {
        if s[j] == b'\\' as u16 {
            j += 2;
            continue;
        }
        if s[j] == q {
            return j;
        }
        if s[j] == 10 && q != b'`' as u16 {
            return j;
        }
        j += 1;
    }
    s.len()
}
fn skip_expr(s: &[u16], mut i: usize) -> usize {
    let mut depth = 0i32;
    while i < s.len() {
        let ch = s[i];
        if is_q(ch) {
            i = find_string_end(s, i) + 1;
            continue;
        }
        if ch == b'(' as u16 || ch == b'[' as u16 {
            depth += 1;
            i += 1;
            continue;
        }
        if ch == b')' as u16 || ch == b']' as u16 {
            if depth == 0 {
                return i;
            }
            depth -= 1;
            i += 1;
            continue;
        }
        if depth == 0 && [b'+', b',', b';', b'\n', b'}'].iter().any(|&c| c as u16 == ch) {
            return i;
        }
        i += 1;
    }
    i
}
fn tpl_hole(x: &str) -> String {
    js::re(r"\$\{[^}]*\}").replace_all(x, ":param").into_owned()
}

#[derive(Clone)]
struct Front {
    path: String,
    line: usize,
    partial: bool,
}

fn extract_front_paths(html: &[u16]) -> Vec<Front> {
    let mut found: Vec<(String, Front)> = Vec::new();
    let api = js::u("/api/");
    let plus_re = js::re(r"^\s*\+\s*");
    let meth_re = js::re(r#"method\s*:\s*["'`](GET|POST|PUT|DELETE|PATCH)["'`]"#);
    let mut pos = 0usize;
    let n = html.len();
    while pos < n {
        // (["'`])(\/api\/[^"'`\n]*)\1
        let q = html[pos];
        if !(is_q(q) && html.get(pos + 1..pos + 1 + api.len()) == Some(&api[..])) {
            pos += 1;
            continue;
        }
        let mut e = pos + 1;
        while e < n && !is_q(html[e]) && html[e] != 10 {
            e += 1;
        }
        if e >= n || html[e] != q {
            pos += 1;
            continue;
        }
        let m_index = pos;
        let mut p = tpl_hole(&js::s(&html[pos + 1..e]));
        let mut i = e + 1;
        let mut partial = false;
        loop {
            let win = js::s(&html[i.min(n)..(i + 40).min(n)]);
            let Some(pm) = plus_re.find(&win).ok().flatten() else { break };
            let j = i + js::ulen(pm.as_str());
            if j < n && is_q(html[j]) {
                let end = find_string_end(html, j);
                p.push_str(&tpl_hole(&js::s(&html[j + 1..end.min(n)])));
                i = end + 1;
                continue;
            }
            let end = skip_expr(html, j);
            if p.ends_with('/') {
                p.push_str(":param");
                i = end;
                continue;
            }
            partial = true;
            break;
        }
        let _method = meth_re.captures(&js::s(&html[i.min(n)..(i + 200).min(n)])).ok().flatten();
        let line = js::line_of(html, m_index);
        let key = format!("{p}{}", if partial { "…" } else { "" });
        if !found.iter().any(|f| f.0 == key) {
            found.push((key, Front { path: p, line, partial }));
        }
        pos = i;
    }
    let mut v: Vec<Front> = found.into_iter().map(|f| f.1).collect();
    v.sort_by(|a, b| locale_compare(&a.path, &b.path));
    v
}

fn segs(p: &str) -> Vec<String> {
    let t = p.trim_start_matches('/').trim_end_matches('/');
    t.split('/').map(String::from).collect()
}
fn same_path(route: &str, front: &str) -> bool {
    let a = segs(route);
    let b = segs(front);
    a.len() == b.len() && a.iter().zip(&b).all(|(s, t)| s.starts_with(':') || t.starts_with(':') || s == t)
}

/* ── 네트워크 ── */
struct Res {
    ok0: bool,
    error: String,
    status: u16,
    ctype: String,
    body: String,
    buf: Vec<u8>,
}
fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new().redirects(0).timeout(Duration::from_millis(TIMEOUT_MS)).build()
}
fn hit(url: &str, method: &str, body: Option<&str>) -> Res {
    let a = agent();
    let mut req = a.request(method, url);
    if body.is_some() {
        req = req.set("Content-Type", "application/json");
    }
    let r = match body {
        Some(b) => req.send_string(b),
        None => req.call(),
    };
    let resp = match r {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(ureq::Error::Transport(t)) => {
            let timed_out = t.to_string().to_lowercase().contains("timed out");
            return Res {
                ok0: false,
                error: if timed_out { format!("{TIMEOUT_MS}ms 안에 응답 없음") } else { "fetch failed".into() },
                status: 0,
                ctype: String::new(),
                body: String::new(),
                buf: vec![],
            };
        }
    };
    let status = resp.status();
    let ctype = resp.header("content-type").unwrap_or("").to_string();
    let mut buf = Vec::new();
    use std::io::Read;
    let _ = resp.into_reader().take(64 * 1024 * 1024).read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf).into_owned();
    Res { ok0: true, error: String::new(), status, ctype, body: js::slice(&text, 0, 400), buf }
}

fn judge(r: &Res) -> (Option<bool>, String) {
    if !r.ok0 {
        return (None, r.error.clone());
    }
    let looks_json = js::test(r"(?i)application/json", &r.ctype) || js::test(r"^\s*[{\[]", &r.body);
    if r.status == 404 && !looks_json {
        return (Some(false), "Hono 기본 404(본문 text/plain)".into());
    }
    if r.status == 401 || r.status == 403 {
        return (Some(true), "인증만 없음".into());
    }
    (Some(true), r.status.to_string())
}

struct Probed {
    r: Route,
    present: Option<bool>,
    why: String,
    status: u16,
    body: String,
    skipped: bool,
}

fn git(root: &std::path::Path, args: &[&str]) -> Result<String, String> {
    let o = std::process::Command::new("git").args(args).current_dir(root).output().map_err(|e| e.to_string())?;
    if !o.status.success() {
        return Err(format!("Command failed: git {}\n{}", args.join(" "), String::from_utf8_lossy(&o.stderr)));
    }
    Ok(String::from_utf8_lossy(&o.stdout).into_owned())
}

pub fn run(args: &[String]) -> i32 {
    let root = paths::root();
    let worker_src = root.join("backend-base/worker/src");
    let deploy = root.join("deploy/index.html");
    // 주소: 인자 > 설정(web.apiBase · web.appOrigin). 둘 다 없으면 요청 없이 안내 후 2 (JS 판과 같은 규칙·문구).
    let arg_api = args.first().filter(|a| !a.is_empty()).cloned().unwrap_or_default();
    let arg_front = args.get(1).filter(|a| !a.is_empty()).cloned().unwrap_or_default();
    let (cfg, cfg_file) = if !arg_api.is_empty() && !arg_front.is_empty() {
        (None, None)
    } else {
        match super::check_origins::read_deploy_config("verify-deploy-state") {
            Ok(x) => x,
            Err(code) => return code,
        }
    };
    let api_base = if arg_api.is_empty() { super::check_origins::web_str(&cfg, &["apiBase"]) } else { arg_api };
    let front_base = if arg_front.is_empty() { super::check_origins::web_str(&cfg, &["appOrigin"]) } else { arg_front };
    if api_base.is_empty() || front_base.is_empty() {
        super::check_origins::no_target(
            "verify-deploy-state",
            "https://api.example.org https://app.example.org",
            "web.apiBase · web.appOrigin",
            cfg_file.as_deref(),
            cfg.is_some(),
        );
        return 2;
    }
    let pad = js::pad_end;
    let mut problems: Vec<(String, String)> = Vec::new();

    println!("\n라이브 배포 상태 실측 — {}", iso_now());
    println!("  워커   {api_base}");
    println!("  프론트 {front_base}\n");

    println!("── 1. 워커 헬스체크 ──");
    let health = hit(&format!("{api_base}/api/health"), "GET", None);
    if !health.ok0 {
        println!("  ❌ /api/health 에 닿지 못했습니다 — {}", health.error);
        println!("\n네트워크나 워커 자체가 죽어 있습니다. 이 상태에서는 아무것도 판정할 수 없으므로 여기서 멈춥니다.");
        println!("인터넷을 확인하고 다시 실행하십시오. 계속 실패하면 워커가 내려간 것입니다 — 워커 배포 상태를 먼저 확인하십시오.\n");
        return 1;
    }
    if health.status == 200 {
        println!("  ✅ /api/health 200 — {}", js::trim(&health.body));
    } else {
        println!("  ❌ /api/health {} — {}", health.status, js::trim(&health.body));
        problems.push(("health".into(), String::new()));
    }

    let routes = parse_worker_routes(&worker_src);
    println!("\n── 2. 워커 라우트 실측 — 소스 worker/src/*.js 에서 뽑은 {}개 ──", routes.len());
    let results: Mutex<Vec<Option<Probed>>> = Mutex::new((0..routes.len()).map(|_| None).collect());
    let next = AtomicUsize::new(0);
    std::thread::scope(|sc| {
        for _ in 0..CONCURRENCY.min(routes.len()) {
            sc.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::SeqCst);
                if i >= routes.len() {
                    return;
                }
                let r = &routes[i];
                let (probe, why) = probe_plan(r);
                let p = if !probe {
                    Probed { r: r.clone(), present: None, why, status: 0, body: String::new(), skipped: true }
                } else {
                    let url = format!("{api_base}{}", fill_params(&r.path));
                    let res = hit(&url, &r.method, if r.method == "GET" { None } else { Some("{}") });
                    let (present, why) = judge(&res);
                    Probed { r: r.clone(), present, why, status: res.status, body: res.body, skipped: false }
                };
                results.lock().unwrap()[i] = Some(p);
            });
        }
    });
    let probed: Vec<Probed> = results.into_inner().unwrap().into_iter().map(|x| x.unwrap()).collect();
    let live = probed.iter().filter(|r| r.present == Some(true)).count();
    let dead: Vec<&Probed> = probed.iter().filter(|r| r.present == Some(false)).collect();
    let unknown: Vec<&Probed> = probed.iter().filter(|r| r.present.is_none()).collect();
    println!("  ✅ 있음 {live}  ·  ❌ 없음 {}  ·  ⚠️ 확인 안 함 {}", dead.len(), unknown.len());
    if !dead.is_empty() {
        println!("\n  ❌ 소스에는 있는데 라이브 워커에 없는 라우트 — 워커가 소스보다 늙었습니다:");
        for r in &dead {
            println!(
                "     {} {} {} {}  ({}:{})",
                pad(&r.r.method, 6),
                pad(&r.r.path, 46),
                r.status,
                js::json_str(&js::slice(&js::trim(&r.body), 0, 30)),
                r.r.file,
                r.r.line
            );
        }
        problems.push(("stale-worker".into(), String::new()));
    }
    let skipped: Vec<&&Probed> = unknown.iter().filter(|r| r.skipped).collect();
    let unreachable: Vec<&&Probed> = unknown.iter().filter(|r| !r.skipped).collect();
    if !skipped.is_empty() {
        println!("\n  ⚠️ 확인 안 함 — 인증 없이 불러도 안전하다고 단정할 수 없어 부르지 않았습니다:");
        for r in &skipped {
            println!("     {} {} {}  ({}:{})", pad(&r.r.method, 6), pad(&r.r.path, 46), r.why, r.r.file, r.r.line);
        }
    }
    if !unreachable.is_empty() {
        println!("\n  ❌ 확인 실패 — 요청했지만 응답을 받지 못했습니다(네트워크 문제일 수 있습니다):");
        for r in &unreachable {
            println!("     {} {} {}  ({}:{})", pad(&r.r.method, 6), pad(&r.r.path, 46), r.why, r.r.file, r.r.line);
        }
        problems.push(("probe-failed".into(), String::new()));
    }

    let front_html = super::read_utf8(&deploy).unwrap_or_default();
    let fu: U = js::u(&front_html);
    let front_paths: Vec<Front> = extract_front_paths(&fu)
        .into_iter()
        .map(|mut f| {
            if let Some(q) = f.path.find('?') {
                f.path.truncate(q);
            }
            f
        })
        .collect();
    let rel_deploy = paths::rel(&deploy);
    println!("\n── 3. 프론트가 부르는 경로 대조 — {rel_deploy} 에서 {}개 ──", front_paths.len());
    let mut missing_live: Vec<(Front, Vec<&Probed>)> = Vec::new();
    let mut missing_src: Vec<Front> = Vec::new();
    let mut uncertain: Vec<Front> = Vec::new();
    for f in &front_paths {
        let matches: Vec<&Probed> =
            probed.iter().filter(|r| if f.partial { r.r.path.starts_with(&f.path) } else { same_path(&r.r.path, &f.path) }).collect();
        if matches.is_empty() {
            missing_src.push(f.clone());
            continue;
        }
        if matches.iter().any(|r| r.present == Some(true)) {
            continue;
        }
        if matches.iter().all(|r| r.present == Some(false)) {
            missing_live.push((f.clone(), matches));
            continue;
        }
        uncertain.push(f.clone());
    }
    if !missing_live.is_empty() {
        println!("\n  ❌ 프론트는 부르는데 라이브 워커에 없습니다 — 화면이 조용히 깨지는 항목입니다:");
        for (f, ms) in &missing_live {
            println!("     {} ({rel_deploy}:{})", pad(&f.path, 46), f.line);
            println!(
                "        ↳ 소스 {} 에는 있습니다 → 워커만 배포되지 않았습니다",
                ms.iter().map(|r| format!("{}:{}", r.r.file, r.r.line)).collect::<Vec<_>>().join(", ")
            );
        }
        problems.push(("front-vs-worker".into(), String::new()));
    }
    if !missing_src.is_empty() {
        println!("\n  ❌ 프론트는 부르는데 워커 소스에도 없습니다 — 오타이거나 서버 구현이 아직 없습니다:");
        for f in &missing_src {
            println!("     {} ({rel_deploy}:{})", pad(&f.path, 46), f.line);
        }
        problems.push(("front-vs-source".into(), String::new()));
    }
    if !uncertain.is_empty() {
        println!("\n  ⚠️ 프론트가 부르지만 실측하지 못한 경로(위 §2 의 \"확인 안 함\"):");
        for f in &uncertain {
            println!("     {} ({rel_deploy}:{})", pad(&f.path, 46), f.line);
        }
    }
    if missing_live.is_empty() && missing_src.is_empty() {
        println!("  ✅ 프론트가 부르는 경로는 모두 라이브 워커에 있습니다");
    }

    println!("\n── 4. 라이브 프론트가 {rel_deploy} 와 같은가 ──");
    let live_front = hit(&format!("{front_base}/"), "GET", None);
    let deploy_buf = std::fs::read(&deploy).unwrap_or_default();
    if !live_front.ok0 {
        println!("  ❌ 프론트에 닿지 못했습니다 — {}", live_front.error);
        problems.push(("front-unreachable".into(), String::new()));
    } else if live_front.status != 200 {
        println!("  ❌ {front_base}/ 가 {} 를 돌려줍니다", live_front.status);
        problems.push(("front-status".into(), String::new()));
    } else {
        let cf = js::re(r"<script>\(function\(\)\{function c\(\)[\s\S]*?\}\)\(\);</script>\s*$");
        let live_text = String::from_utf8_lossy(&live_front.buf).into_owned();
        let live_clean = cf.replace(&live_text, "").into_owned().into_bytes();
        let injected = live_front.buf.len() as i64 - live_clean.len() as i64;
        let sha = |b: &[u8]| Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect::<String>();
        let live_sha = sha(&live_clean);
        let deploy_sha = sha(&deploy_buf);
        if injected != 0 {
            let s = if injected < 0 { format!("-{}", js::locale_int((-injected) as usize)) } else { js::locale_int(injected as usize) };
            println!("     (Cloudflare 엣지 삽입 {s}B 를 걷어내고 비교합니다)");
        }
        if live_sha == deploy_sha {
            println!("  ✅ 같습니다 — {} 바이트 · sha256 {}…", js::locale_int(live_clean.len()), &live_sha[..12]);
        } else {
            println!("  ❌ 다릅니다 — 라이브가 배포본과 어긋나 있습니다(배포 누락이거나 다른 판이 올라가 있습니다)");
            println!("     라이브     {} sha256 {}…", pad(&format!("{} 바이트", js::locale_int(live_clean.len())), 18), &live_sha[..12]);
            println!(
                "     {} {} sha256 {}…",
                pad(&rel_deploy, 10),
                pad(&format!("{} 바이트", js::locale_int(deploy_buf.len())), 18),
                &deploy_sha[..12]
            );
            problems.push(("front-not-deployed".into(), String::new()));
        }
    }

    println!("\n── 5. 작업트리가 저장소와 같은가 (프론트는 git push 로만 나간다) ──");
    let g = (|| -> Result<(), String> {
        let dirty = js::trim(&git(&root, &["status", "--porcelain"])?);
        let ahead = js::trim(&git(&root, &["rev-list", "--count", "origin/main..HEAD"])?);
        let head = js::trim(&git(&root, &["rev-parse", "--short", "HEAD"])?);
        if dirty.is_empty() && ahead == "0" {
            println!("  ✅ 같습니다 — HEAD {head} 가 origin/main 이고 커밋하지 않은 변경도 없습니다");
        } else {
            if !dirty.is_empty() {
                println!("  ❌ 커밋하지 않은 변경이 있습니다 — 라이브가 저장소에 없는 판일 수 있습니다");
                for l in dirty.split('\n').take(10) {
                    println!("     {l}");
                }
                problems.push(("worktree-dirty".into(), String::new()));
            }
            if ahead != "0" {
                println!("  ❌ origin/main 보다 {ahead}개 커밋 앞서 있습니다 — 푸시하면 자동 배포됩니다");
                problems.push(("not-pushed".into(), String::new()));
            }
        }
        Ok(())
    })();
    if let Err(e) = g {
        println!("  ⚠️ git 상태를 읽지 못했습니다: {}", e.split('\n').next().unwrap_or(""));
    }

    println!("\n══════════════════════════════════════════════════════════════");
    println!("지금 무엇을 해야 하는가");
    println!("══════════════════════════════════════════════════════════════");
    let has = |k: &str| problems.iter().any(|p| p.0 == k);
    let mut todo: Vec<String> = Vec::new();
    if has("front-vs-worker") || has("stale-worker") {
        todo.push(
            "★ **워커를 재배포해야 합니다.** 라이브 워커가 worker/src 보다 늙어 있고, 프론트는 이미 새 경로를\n  부르고 있습니다. 지금 상태에서는 강사가 네이버 로그인을 마쳐도 출석부 화면에 들어가지 못합니다\n  (없는 경로라 404 를 받고 화면이 조용히 비어 버립니다).\n  배포는 **워커 → 프론트** 순서로 하십시오. 프론트만 먼저 올리면 지금 상태가 됩니다.\n  워커를 올린 뒤 이 검사를 다시 돌려 초록이 된 것을 확인하고 프론트를 배포하십시오.".into(),
        );
    }
    if has("front-not-deployed") {
        todo.push("· 라이브 프론트가 deploy/index.html 과 다릅니다 — ./deploy.sh 로 프론트를 다시 올리십시오.".into());
    }
    if has("front-vs-source") {
        todo.push("· 프론트가 워커 소스에도 없는 경로를 부르고 있습니다. 오타인지, 서버 구현이 빠진 것인지 위 §3 목록으로 확인하십시오.".into());
    }
    if has("probe-failed") {
        todo.push("· 일부 라우트는 응답을 받지 못해 판정하지 못했습니다(위 §2). 네트워크를 확인하고 다시 실행하십시오 — 판정하지 못한 것을 \"문제 없음\" 으로 읽지 마십시오.".into());
    }
    if has("health") || has("front-unreachable") || has("front-status") {
        todo.push("· 서버가 정상 응답하지 않습니다. 위 §1·§4 를 먼저 해결하십시오 — 나머지 판정은 그다음입니다.".into());
    }
    if !todo.is_empty() {
        println!();
        for t in &todo {
            println!("{t}\n");
        }
        println!("문제 {}건. 문서가 뭐라고 적혀 있든 위 실측이 지금의 진실입니다.\n", problems.len());
        return 1;
    }
    println!("\n문제 없습니다. 라이브 워커·프론트가 소스·정본과 일치합니다.");
    println!(
        "(라우트 {live}개 실측 확인{})\n",
        if unknown.is_empty() { String::new() } else { format!(" · {}개는 안전상 부르지 않았습니다", unknown.len()) }
    );
    0
}
