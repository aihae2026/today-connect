//! check-origins.mjs — 배포 주소가 로그인 제공자 3사에 등록돼 있는지 (읽기 전용 조회).
//!
//! 시험용: 환경변수 TC_NAVER_AUTHORIZE 로 네이버 인가 엔드포인트를 바꿀 수 있다(기본은 실제 주소).
//!
//! 주소는 인자 > 설정(config/deploy.json 또는 TC_CONFIG)의 web.appOrigin. 둘 다 없으면 요청 없이 안내 후 2.
//! 앱 ID 는 설정의 web.clientIds.ms · .naver — 비어 있으면 그 항목을 건너뛴다.
//! 설정 읽기 도우미(read_deploy_config · no_target)는 verify-deploy-state 도 같이 쓴다.

use crate::{js, paths};
use serde_json::Value;
use std::process::Command;

/* ── 설정 읽기 — scripts/tc-config.mjs 의 configPath · loadConfig(validate) 와 같은 규칙 ── */

/// TC_CONFIG > <루트>/config/deploy.json. 어느 쪽도 아니면 None(= 설정 없음).
fn config_path() -> Option<std::path::PathBuf> {
    if let Ok(p) = std::env::var("TC_CONFIG") {
        if !p.is_empty() {
            return Some(paths::resolve(&p));
        }
    }
    let real = paths::root().join("config/deploy.json");
    real.exists().then_some(real)
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(true),
        Some(_) => true,
    }
}

fn js_str(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(o) => o.to_string(),
    }
}

/// tc-config.mjs validate() 의 같은 검사·같은 문구
fn validate(cfg: &Value, file: &str) -> Result<(), String> {
    let need = |cond: bool, what: String| if cond { Ok(()) } else { Err(format!("{file}: {what}")) };
    let w = cfg.get("web").cloned().unwrap_or(Value::Null);
    for k in ["appOrigin", "apiBase", "devDomain"] {
        need(w.get(k).and_then(Value::as_str).is_some_and(|s| !s.is_empty()), format!("web.{k} 가 비었습니다"))?;
    }
    let ids = w.get("clientIds");
    need(
        truthy(ids) && ["ms", "google", "naver"].iter().all(|k| ids.and_then(|o| o.get(*k)).is_some_and(Value::is_string)),
        "web.clientIds.{ms,google,naver} 는 문자열(비우면 버튼 꺼짐)".into(),
    )?;
    let tenants = cfg.get("tenants").and_then(Value::as_array);
    need(tenants.is_some(), "tenants 는 배열".into())?;
    for t in tenants.unwrap() {
        let slug = t.get("slug").and_then(Value::as_str).unwrap_or("");
        let slug_ok = slug.bytes().next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
            && slug.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-');
        let shown = js_str(t.get("slug"));
        need(slug_ok, format!("tenants[].slug 는 소문자·숫자·하이픈: {shown}"))?;
        let d1 = t.get("d1");
        need(truthy(d1) && truthy(d1.and_then(|d| d.get("name"))) && truthy(d1.and_then(|d| d.get("id"))), format!("tenants[{shown}].d1.name·id"))?;
    }
    let k = cfg.get("worker");
    let g = |key: &str| k.and_then(|o| o.get(key));
    let control = g("control");
    need(
        truthy(g("name"))
            && truthy(g("analysisService"))
            && truthy(control)
            && truthy(control.and_then(|c| c.get("name")))
            && truthy(control.and_then(|c| c.get("id")))
            && truthy(g("vars")),
        "worker.{name,analysisService,control,vars}".into(),
    )
}

/// 설정 읽기 — 파일이 없으면 (None, 찾아본 TC_CONFIG 경로), 있는데 틀리면 안내 후 Err(2).
/// JS 판 readDeployConfig 와 같다(JSON 문법 오류 문구만 node 와 다르다).
pub(crate) fn read_deploy_config(tool: &str) -> Result<(Option<Value>, Option<String>), i32> {
    let Some(file) = config_path() else { return Ok((None, None)) };
    let shown = file.display().to_string();
    if !file.exists() {
        return Ok((None, Some(shown)));
    }
    let r = std::fs::read(&file)
        .map_err(|e| format!("{shown}: {e}"))
        .and_then(|b| serde_json::from_slice::<Value>(&b).map_err(|e| format!("{shown}: JSON 을 읽지 못했습니다 ({e})")))
        .and_then(|cfg| validate(&cfg, &shown).map(|_| cfg));
    match r {
        Ok(cfg) => Ok((Some(cfg), Some(shown))),
        Err(m) => {
            eprintln!("{tool}: 설정 파일을 읽지 못했습니다 — {m}");
            Err(2)
        }
    }
}

/// cfg.web.<key> 문자열(없으면 빈 문자열) — JS 의 `cfg?.web?.<key> || ""`
pub(crate) fn web_str(cfg: &Option<Value>, keys: &[&str]) -> String {
    let mut v = cfg.as_ref().and_then(|c| c.get("web"));
    for k in keys {
        v = v.and_then(|o| o.get(*k));
    }
    v.and_then(Value::as_str).unwrap_or("").to_string()
}

/// 주소가 없을 때의 안내(표준오류). JS 판과 같은 문구. 종료코드 2 는 부르는 쪽이 돌려준다.
pub(crate) fn no_target(tool: &str, example: &str, keys: &str, cfg_file: Option<&str>, cfg_loaded: bool) {
    let mut l = vec![
        format!("{tool}: 확인할 주소가 없습니다 — 아무 곳에도 요청하지 않고 끝냅니다."),
        format!("  · 주소를 인자로 넘기거나        예) {tool} {example}"),
        format!("  · config/deploy.example.json 을 config/deploy.json 으로 복사해 {keys} 을 채우십시오(docs/self-hosting.md)."),
        "    다른 설정 파일을 쓰려면 TC_CONFIG=<경로>.".to_string(),
    ];
    if let (Some(f), false) = (cfg_file, cfg_loaded) {
        l.push(format!("  (TC_CONFIG 가 가리키는 파일이 없습니다: {f})"));
    }
    eprintln!("{}", l.join("\n"));
}

fn skip_hint(key: &str) -> String {
    format!("설정의 web.clientIds.{key} 가 비어 있어 이 항목 점검을 건너뜁니다")
}

/// encodeURIComponent
pub fn encode_uri_component(x: &str) -> String {
    let mut o = String::new();
    for b in x.bytes() {
        let c = b as char;
        if c.is_ascii_alphanumeric() || "-_.!~*'()".contains(c) {
            o.push(c);
        } else {
            o.push_str(&format!("%{b:02X}"));
        }
    }
    o
}

fn check_entra(origin: &str, client_id: &str, missing: &mut usize, skipped: &mut usize) -> (String, String) {
    if client_id.is_empty() {
        *skipped += 1;
        return ("건너뜀".into(), skip_hint("ms"));
    }
    let args = ["ad", "app", "show", "--id", client_id, "--query", "spa.redirectUris", "-o", "json"];
    let err = |msg: String| ("확인 못함".to_string(), format!("az login 이 필요합니다 — {}", js::slice(msg.split('\n').next().unwrap_or(""), 0, 60)));
    let out = match Command::new("az").args(args).output() {
        Ok(o) => o,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return err("spawn az ENOENT".into()),
        Err(e) => return err(e.to_string()),
    };
    if !out.status.success() {
        return err(format!("Command failed: az {}\n{}", args.join(" "), String::from_utf8_lossy(&out.stderr)));
    }
    let list: Vec<String> = match serde_json::from_slice::<serde_json::Value>(&out.stdout) {
        Ok(serde_json::Value::Array(a)) => a.into_iter().filter_map(|v| v.as_str().map(String::from)).collect(),
        Ok(_) => Vec::new(),
        Err(e) => return err(format!("Unexpected token in JSON: {e}")),
    };
    let ok = list.iter().any(|x| x == origin);
    if !ok {
        *missing += 1;
    }
    (
        if ok { "등록됨" } else { "★ 없음" }.to_string(),
        if ok {
            String::new()
        } else {
            format!("az ad app update --id {client_id} --set spa='{{\"redirectUris\":[...,\"{origin}\"]}}'")
        },
    )
}

fn naver_accepts(uri: &str, client_id: &str) -> Result<bool, String> {
    let base = std::env::var("TC_NAVER_AUTHORIZE").unwrap_or_else(|_| "https://nid.naver.com/oauth2.0/authorize".into());
    let url = format!("{base}?response_type=code&client_id={client_id}&redirect_uri={}&state=check", encode_uri_component(uri));
    let body = match ureq::get(&url).call() {
        Ok(r) => r.into_string().map_err(|_| "fetch failed".to_string())?,
        Err(ureq::Error::Status(_, r)) => r.into_string().map_err(|_| "fetch failed".to_string())?,
        Err(_) => return Err("fetch failed".into()),
    };
    Ok(!body.contains("error.inapp") && js::ulen(&body) > 5000)
}

fn check_naver(origin: &str, client_id: &str, missing: &mut usize, skipped: &mut usize) -> (String, String) {
    if client_id.is_empty() {
        *skipped += 1;
        return ("건너뜀".into(), skip_hint("naver"));
    }
    let r = (|| -> Result<(String, String), String> {
        if naver_accepts(origin, client_id)? {
            return Ok(("등록됨".into(), String::new()));
        }
        *missing += 1;
        if naver_accepts(&format!("{origin}/"), client_id)? {
            return Ok((
                "★ 형태 불일치".into(),
                format!("끝 슬래시가 있는 \"{origin}/\" 로만 등록돼 있습니다. 앱은 슬래시 없는 \"{origin}\" 을 보냅니다 — Callback URL 에 슬래시 없는 형태도 추가하십시오"),
            ));
        }
        Ok(("★ 없음".into(), format!("네이버가 거부했습니다. 개발자센터 › API 설정 › Callback URL 에 \"{origin}\" 을 추가하십시오")))
    })();
    r.unwrap_or_else(|m| ("확인 못함".into(), js::slice(&m, 0, 60)))
}

pub fn run(args: &[String]) -> i32 {
    let (cfg, cfg_file) = match read_deploy_config("check-origins") {
        Ok(x) => x,
        Err(code) => return code,
    };
    let origin = args.first().filter(|a| !a.is_empty()).cloned().unwrap_or_else(|| web_str(&cfg, &["appOrigin"]));
    if origin.is_empty() {
        no_target("check-origins", "https://app.example.org", "web.appOrigin", cfg_file.as_deref(), cfg.is_some());
        return 2;
    }
    let entra_id = web_str(&cfg, &["clientIds", "ms"]);
    let naver_id = web_str(&cfg, &["clientIds", "naver"]);
    let mut missing = 0usize;
    let mut skipped = 0usize;
    println!("\n확인할 주소: {origin}\n");
    for name in ["Microsoft", "Google", "네이버"] {
        let (status, hint) = match name {
            "Microsoft" => check_entra(&origin, &entra_id, &mut missing, &mut skipped),
            "Google" => (
                "확인 못함".into(),
                "Cloud Console 에서만 확인 가능합니다. 실패 시 브라우저 콘솔에 `400 origin_mismatch` 가 찍힙니다".into(),
            ),
            _ => check_naver(&origin, &naver_id, &mut missing, &mut skipped),
        };
        println!("  {} {} {}", js::pad_end(name, 10), js::pad_end(&status, 8), hint);
    }
    if missing > 0 {
        println!("\n★ {missing}곳이 등록되지 않았습니다. 등록 후 프론트의 REGISTERED_ORIGINS 도 함께 고치십시오.\n");
    } else {
        let note = if skipped > 0 { format!(" (건너뜀 {skipped}곳 — 설정의 client ID 가 비어 있음)") } else { String::new() };
        println!("\n확인 가능한 곳은 모두 등록돼 있습니다.{note}\n");
    }
    if missing > 0 { 1 } else { 0 }
}
