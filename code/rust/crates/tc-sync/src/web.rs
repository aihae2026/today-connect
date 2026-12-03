//! web.mjs + bridge.mjs — 담당자 화면(127.0.0.1:포트)과 웹 폴더 브릿지. express 의 순서·가드·문구를 그대로.
use crate::app::{self, AppRef};
use crate::auto;
use crate::config;
use crate::interventions;
use crate::js::{self, Obj};
use crate::missed;
use crate::send;
use crate::server;
use crate::state;
use crate::store;
use crate::sync;
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, HeaderValue, Method, Request, Response};
use base64::Engine;
use serde_json::{json, Value};
use sha2::Digest;

#[derive(rust_embed::RustEmbed)]
#[folder = "../../../agent/web/"]
struct Assets;

type Resp = Response<Body>;

fn with_headers(mut r: Resp, extra: &[(String, String)]) -> Resp {
    for (k, v) in extra {
        if let (Ok(n), Ok(v)) = (axum::http::HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) { r.headers_mut().insert(n, v); }
    }
    r
}

fn json_resp(status: u16, v: &Value) -> Resp {
    Response::builder().status(status).header("content-type", "application/json; charset=utf-8")
        .body(Body::from(js::compact(v))).unwrap()
}
fn obj_resp(status: u16, o: Obj) -> Resp { json_resp(status, &Value::Object(o)) }
fn err_json(status: u16, msg: &str) -> Resp { json_resp(status, &json!({"ok": false, "error": msg})) }

fn html_error(status: u16, text: &str) -> Resp {
    let esc = text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let body = format!("<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n<pre>{}</pre>\n</body>\n</html>\n", esc);
    Response::builder().status(status).header("content-type", "text/html; charset=utf-8")
        .header("content-security-policy", "default-src 'none'").header("x-content-type-options", "nosniff")
        .body(Body::from(body)).unwrap()
}

fn plain(status: u16, text: &str) -> Resp {
    Response::builder().status(status).header("content-type", "text/plain; charset=utf-8").body(Body::from(text.to_string())).unwrap()
}

fn hdr(h: &HeaderMap, k: &str) -> Option<String> {
    h.get(k).and_then(|v| v.to_str().ok()).map(|s| s.to_string())
}

/// 로컬요청 — Host 가 localhost/127.0.0.1:이 포트, Origin 은 없거나 같은 출처
fn local_request(h: &HeaderMap, port: u16) -> bool {
    let host = hdr(h, "host").unwrap_or_default();
    if host != format!("localhost:{}", port) && host != format!("127.0.0.1:{}", port) { return false; }
    match hdr(h, "origin") { None => true, Some(o) => o == format!("http://{}", host) }
}

fn sha256_hex(b: &[u8]) -> String {
    sha2::Sha256::digest(b).iter().map(|x| format!("{:02x}", x)).collect()
}

fn query_param(q: Option<&str>, key: &str) -> Option<Vec<String>> {
    let q = q?;
    let mut out = Vec::new();
    for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
        if k == key { out.push(v.into_owned()); }
    }
    if out.is_empty() { None } else { Some(out) }
}

fn decode_param(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let h = s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok())?;
            out.push(h); i += 3;
        } else { out.push(b[i]); i += 1; }
    }
    String::from_utf8(out).ok()
}

/// express 경로 비교 — 대소문자 무시, 끝 / 하나 허용
fn route_is(path: &str, want: &str) -> bool {
    let p = path.strip_suffix('/').filter(|s| !s.is_empty()).unwrap_or(path);
    p.eq_ignore_ascii_case(want)
}

pub async fn handle(app: AppRef, port: u16, req: Request<Body>) -> Resp {
    let (parts, body) = req.into_parts();
    let method = parts.method.clone();
    let path = parts.uri.path().to_string();
    let query = parts.uri.query().map(|s| s.to_string());
    let h = parts.headers.clone();
    let lower = path.to_ascii_lowercase();

    // ── /bridge (브릿지가드) ──
    if lower == "/bridge" || lower.starts_with("/bridge/") {
        match bridge(&app, port, &method, &path[7..], query.as_deref(), &h, body).await {
            Ok(r) => return r,
            Err((b, extra)) => return with_headers(general(app, port, method, path, h, b).await, &extra), // 라우트 밖 → 다음 미들웨어로
        }
    }
    general(app, port, method, path, h, body).await
}

/// 브릿지. Err(body) 면 가드는 통과했지만 맞는 라우트가 없다(express next()).
async fn bridge(app: &AppRef, port: u16, method: &Method, sub: &str, query: Option<&str>, h: &HeaderMap, body: Body) -> Result<Resp, (Body, Vec<(String, String)>)> {
    let conf = app.conf();
    let mut extra: Vec<(String, String)> = vec![("cache-control".into(), "no-store".into())];
    let origin = match config::org_address(&js::path(&conf, &["기관", "주소"]).map(js::to_str).unwrap_or_else(|| "undefined".into())) {
        Ok(a) => a.origin,
        Err(_) => return Ok(with_headers(json_resp(409, &json!({"error": "PC에서 기관 연결을 먼저 완료해 주세요."})), &extra)),
    };
    let slug = js::path(&conf, &["연결", "slug"]).filter(|v| js::truthy(v)).map(js::to_str);
    if !config::ready(&conf) || slug.is_none() || hdr(h, "origin").as_deref() != Some(origin.as_str()) {
        return Ok(with_headers(json_resp(403, &json!({"error": "허용되지 않은 기관 화면입니다."})), &extra));
    }
    let host = hdr(h, "host").unwrap_or_default();
    if host != format!("localhost:{}", port) && host != format!("127.0.0.1:{}", port) {
        return Ok(with_headers(plain(403, "Forbidden"), &extra));
    }
    extra.extend([
        ("access-control-allow-origin".into(), origin.clone()), ("vary".into(), "Origin".into()),
        ("access-control-allow-headers".into(), "Authorization, Content-Type, X-TC-Version".into()),
        ("access-control-allow-methods".into(), "GET, POST, PUT, OPTIONS".into()),
        ("access-control-allow-private-network".into(), "true".into()),
    ]);
    if method == Method::OPTIONS { return Ok(with_headers(plain(204, ""), &extra)); }
    let got = hdr(h, "authorization").unwrap_or_default();
    let expected = format!("Bearer {}", js::path(&conf, &["연결", "토큰"]).map(js::to_str).unwrap_or_else(|| "undefined".into()));
    let eq = got.len() == expected.len() && got.bytes().zip(expected.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0;
    if !eq { return Ok(with_headers(json_resp(401, &json!({"error": "PC 연결 코드를 확인해 주세요."})), &extra)); }
    let qs = query_param(query, "slug");
    if !(qs.as_ref().map(|v| v.len() == 1 && Some(&v[0]) == slug.as_ref()).unwrap_or(false)) {
        return Ok(with_headers(json_resp(403, &json!({"error": "다른 기관의 폴더입니다."})), &extra));
    }

    let route_err = |e: anyhow::Error, extra: &[(String, String)]| with_headers(json_resp(400, &json!({"error": store::err_message(&e)})), extra);
    let folder = store::folder(&conf);
    if route_is(sub, "/status") && method == Method::GET {
        let _g = app.op.lock().await;
        let last = app.rt().last.and_then(|l| l.get("마지막동기화").cloned()).filter(|v| js::truthy(v)).unwrap_or(Value::Null);
        let c = app.conf();
        let mut o = json!({"ok": true, "slug": js::path(&c, &["연결", "slug"]).cloned(), "폴더": js::path(&c, &["폴더", "경로"]).cloned(), "마지막동기화": last});
        if js::path(&c, &["폴더", "경로"]).is_none() { o.as_object_mut().unwrap().shift_remove("폴더"); }
        return Ok(with_headers(json_resp(200, &o), &extra));
    }
    if route_is(sub, "/sync") && method == Method::POST {
        let _g = app.op.lock().await;
        return Ok(match app::once_locked(app, false).await {
            Ok(_) => with_headers(json_resp(200, &json!({"ok": true})), &extra),
            Err(e) => route_err(e, &extra),
        });
    }
    let fname = {
        let s = sub.strip_prefix('/').unwrap_or("");
        let mut it = s.splitn(2, '/');
        let a = it.next().unwrap_or("");
        let b = it.next();
        if a.eq_ignore_ascii_case("file") { b.map(|x| x.strip_suffix('/').unwrap_or(x)).filter(|x| !x.is_empty() && !x.contains('/')).map(|x| x.to_string()) } else { None }
    };
    if let Some(raw_name) = fname {
        if method == Method::GET || method == Method::HEAD || method == Method::PUT {
            let name = match decode_param(&raw_name) { Some(n) => n, None => return Ok(with_headers(html_error(400, &format!("URIError: Failed to decode param '{}'", raw_name)), &extra)) };
            let is_put = method == Method::PUT;
            let ctype = hdr(h, "content-type").unwrap_or_default();
            let body_bytes = if is_put { axum::body::to_bytes(body, 20 * 1024 * 1024 + 1).await.ok() } else { None };
            if is_put {
                if let Some(b) = &body_bytes { if b.len() > 20 * 1024 * 1024 { return Ok(with_headers(html_error(413, "PayloadTooLargeError: request entity too large"), &extra)); } }
            }
            let _g = app.op.lock().await;
            let r: anyhow::Result<Resp> = async {
                if !config::EDIT_FILES.contains(&name.as_str()) { anyhow::bail!("허용되지 않은 파일입니다."); }
                let file = folder.join(&name);
                match std::fs::symlink_metadata(&file) {
                    Ok(m) => if !m.is_file() { anyhow::bail!("일반 파일만 사용할 수 있습니다."); },
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e.into()),
                }
                if !is_put {
                    match std::fs::metadata(&file) {
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(json_resp(404, &json!({"error": "파일이 없습니다.", "missing": true}))),
                        Err(e) => return Err(e.into()),
                        Ok(m) => if m.len() > 20 * 1024 * 1024 { anyhow::bail!("파일이 20MB를 넘습니다."); },
                    }
                    let bytes = match std::fs::read(&file) {
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(json_resp(404, &json!({"error": "파일이 없습니다.", "missing": true}))),
                        r => r?,
                    };
                    return Ok(json_resp(200, &json!({"ok": true, "version": sha256_hex(&bytes), "data": base64::engine::general_purpose::STANDARD.encode(&bytes)})));
                }
                let is_raw = ctype.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/octet-stream");
                let data: Bytes = match (&body_bytes, is_raw) { (Some(b), true) => b.clone(), _ => anyhow::bail!("파일 내용이 없습니다.") };
                let version = match std::fs::read(&file) {
                    Ok(b) => sha256_hex(&b),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => "missing".into(),
                    Err(e) => return Err(e.into()),
                };
                if hdr(h, "x-tc-version").as_deref() != Some(version.as_str()) {
                    return Ok(json_resp(409, &json!({"error": "확인하는 동안 파일이 변경되었습니다. 다시 동기화해 주세요."})));
                }
                let tmp = std::path::PathBuf::from(format!("{}.{}.tmp", file.display(), uuid::Uuid::new_v4()));
                let w: anyhow::Result<()> = async {
                    use std::io::Write;
                    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
                    f.write_all(&data)?;
                    drop(f);
                    store::swap(&tmp, &file).await?;
                    Ok(())
                }.await;
                let _ = std::fs::remove_file(&tmp);
                w?;
                Ok(json_resp(200, &json!({"ok": true, "version": sha256_hex(&data)})))
            }.await;
            return Ok(match r { Ok(x) => with_headers(x, &extra), Err(e) => route_err(e, &extra) });
        }
    }
    Err((body, extra))
}

/// express.json — 본문을 JSON 으로(형식이 json 이 아니면 {})
async fn read_json(h: &HeaderMap, body: Body) -> Result<Value, Resp> {
    let ct = hdr(h, "content-type").unwrap_or_default();
    let mt = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    let bytes = match axum::body::to_bytes(body, 256 * 1024 + 1).await {
        Ok(b) => b,
        Err(_) => return Err(html_error(413, "PayloadTooLargeError: request entity too large")),
    };
    if mt != "application/json" { return Ok(js::obj()); }
    if bytes.len() > 256 * 1024 { return Err(html_error(413, "PayloadTooLargeError: request entity too large")); }
    if bytes.is_empty() { return Ok(js::obj()); }
    let text = String::from_utf8_lossy(&bytes);
    let first = text.trim_start_matches([' ', '\t', '\n', '\r']).chars().next();
    if first != Some('{') && first != Some('[') {
        return Err(html_error(400, &format!("SyntaxError: Unexpected token '{}', \"{}\" is not valid JSON", first.map(|c| c.to_string()).unwrap_or_default(), text.chars().take(10).collect::<String>())));
    }
    serde_json::from_str::<Value>(&text).map_err(|e| html_error(400, &format!("SyntaxError: {}", e)))
}

async fn general(app: AppRef, port: u16, method: Method, path: String, h: HeaderMap, body: Body) -> Resp {
    if !local_request(&h, port) {
        return err_json(403, "이 PC의 프로그램 화면에서 사용해 주세요.");
    }
    let r = general_inner(app, port, method, path, h, body).await;
    with_headers(r, &[("cache-control".into(), "no-store".into())])
}

fn is_post(m: &Method, path: &str, want: &str) -> bool { m == Method::POST && route_is(path, want) }

async fn general_inner(app: AppRef, port: u16, method: Method, path: String, h: HeaderMap, body: Body) -> Resp {
    let body_json = match read_json(&h, body).await { Ok(v) => v, Err(r) => return r };
    let b = &body_json;
    let _ = port;

    if (method == Method::GET || method == Method::HEAD) && route_is(&path, "/api/connection") {
        let c = app.conf();
        let code = if js::path_truthy(&c, &["연결", "slug"]) { format!("{}.{}", js::to_str(&app.port_value()), js::path(&c, &["연결", "토큰"]).map(js::to_str).unwrap_or_else(|| "undefined".into())) } else { String::new() };
        let g = |p: &[&str]| js::path(&c, p).filter(|v| js::truthy(v)).cloned().unwrap_or(json!(""));
        return json_resp(200, &json!({"ok": true, "준비됨": config::ready(&c), "주소": g(&["기관", "주소"]), "서버": g(&["기관", "서버"]), "이름": g(&["기관", "이름"]),
            "폴더": g(&["폴더", "경로"]), "코드": code, "폴더선택가능": cfg!(windows)}));
    }
    if is_post(&method, &path, "/api/connection") {
        let _g = app.op.lock().await;
        let mut c = app.conf();
        return match config::save_connection(&mut c, b, |n| async move { server::connection(&n).await }, &app.conf_file).await {
            Ok(r) => {
                app.set_conf(c);
                { let mut rt = app.rt.lock().unwrap(); rt.last = None; rt.error = Value::Null; }
                let mut o = Obj::new(); o.insert("ok".into(), json!(true));
                for (k, v) in r.as_object().unwrap() { o.insert(k.clone(), v.clone()); }
                obj_resp(200, o)
            }
            Err(e) => err_json(400, &store::err_message(&e)),
        };
    }
    if is_post(&method, &path, "/api/folder/pick") {
        let _g = app.op.lock().await;
        return match config::pick_folder().await { Ok(f) => json_resp(200, &json!({"ok": true, "폴더": f})), Err(e) => err_json(400, &e.to_string()) };
    }

    // express.static(web/)
    if method == Method::GET || method == Method::HEAD {
        if let Some(r) = serve_static(&path, method == Method::HEAD) { return r; }
    }

    if method == Method::GET && route_is(&path, "/api/state") {
        return match api_state(&app).await {
            Ok(v) => json_resp(200, &v),
            Err(e) => { crate::log::error(&format!("담당자 화면 상태를 만들지 못했습니다: {}", store::err_message(&e))); err_json(500, &store::err_message(&e)) }
        };
    }
    if is_post(&method, &path, "/api/sync") {
        let _g = app.op.lock().await;
        let full = js::truthy_k(b, "전체");
        return match app::once_locked(&app, full).await {
            Ok(_) => { app.rt.lock().unwrap().error = Value::Null; json_resp(200, &json!({"ok": true})) }
            Err(e) => {
                let msg = store::err_message(&e);
                app.rt.lock().unwrap().error = json!({"메시지": msg, "시각": js::now_iso()});
                err_json(500, &msg)
            }
        };
    }
    if is_post(&method, &path, "/api/past-deletes/confirm") {
        let _g = app.op.lock().await;
        let keys = match b.get("키들") {
            Some(Value::Array(a)) if !a.is_empty() && a.iter().all(|k| k.is_string()) => a.iter().map(|k| k.as_str().unwrap().to_string()).collect::<Vec<_>>(),
            _ => return err_json(400, "지울 줄 목록(키들)이 필요합니다."),
        };
        return match sync::confirm_deletes(&app.conf(), Some(&keys)).await { Ok(v) => ok_merge(v), Err(e) => err_json(500, &store::err_message(&e)) };
    }
    if is_post(&method, &path, "/api/past-deletes/later") {
        let _g = app.op.lock().await;
        return match sync::postpone_deletes(&app.conf()).await { Ok(v) => ok_merge(v), Err(e) => err_json(500, &store::err_message(&e)) };
    }
    if is_post(&method, &path, "/api/settings") {
        let _g = app.op.lock().await;
        let mut c = app.conf();
        return match config::change(&mut c, &config::entries(b.get("바꿀것")), &app.conf_file) {
            Ok(a) => { app.set_conf(c); json_resp(200, &json!({"ok": true, "적용": a})) }
            Err(e) => err_json(400, &store::err_message(&e)),
        };
    }
    if is_post(&method, &path, "/api/auto-stop") {
        let _g = app.op.lock().await;
        let stop = b.get("정지") != Some(&Value::Bool(false));
        let mut c = app.conf();
        return match config::change(&mut c, &[("문자.자동발송.로컬정지".into(), json!(stop))], &app.conf_file) {
            Ok(_) => { app.set_conf(c); json_resp(200, &json!({"ok": true, "로컬정지": stop})) }
            Err(e) => err_json(400, &store::err_message(&e)),
        };
    }
    if is_post(&method, &path, "/api/auto-now") {
        let _g = app.op.lock().await;
        return match auto::run(&app.conf(), &app.rt()).await {
            Ok(r) => {
                let mut a = r.clone(); a.insert("시각".into(), json!(js::now_iso()));
                app.rt.lock().unwrap().auto = Value::Object(a);
                let mut o = Obj::new(); o.insert("ok".into(), json!(true));
                for (k, v) in r { o.insert(k, v); }
                obj_resp(200, o)
            }
            Err(e) => err_json(500, &store::err_message(&e)),
        };
    }
    if is_post(&method, &path, "/api/memo") {
        let _g = app.op.lock().await;
        let mut m = js::obj();
        for k in ["결석일", "수업명", "회원번호", "이름", "메모", "적은사람"] { if let Some(v) = b.get(k) { m[k] = v.clone(); } }
        return match interventions::write_memo(&app.conf(), &m).await {
            Ok(row) => json_resp(200, &json!({"ok": true, "적은시각": row["적은시각"], "회원번호": row["회원번호"]})),
            Err(e) => err_json(400, &store::err_message(&e)),
        };
    }
    if is_post(&method, &path, "/api/send") {
        let _g = app.op.lock().await;
        let list = match b.get("보낼것") { Some(Value::Array(a)) => a.clone(), _ => vec![] };
        if list.is_empty() { return err_json(400, "보낼 사람을 고르지 않았습니다."); }
        let conf = app.conf();
        let r: anyhow::Result<Resp> = async {
            let roster = store::roster(&conf)?;
            let mut targets = Vec::new();
            for x in &list {
                let m = match roster.get(&sync::no_str(x.get("회원번호"))) { Some(m) => m, None => continue };
                let content = js::s_truthy(x, "문구").trim().to_string();
                if !js::truthy_k(m, "전화번호") || content.is_empty() { continue; }
                let mut o = Obj::new();
                o.insert("to".into(), m["전화번호"].clone());
                o.insert("content".into(), json!(content));
                if let Some(v) = x.get("회원번호") { o.insert("회원번호".into(), v.clone()); }
                o.insert("이름".into(), m["이름"].clone());
                o.insert("수업명".into(), x.get("수업명").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("")));
                o.insert("날짜".into(), x.get("날짜").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("")));
                targets.push(Value::Object(o));
            }
            if targets.is_empty() { return Ok(err_json(400, "보낼 수 있는 대상이 없습니다(전화번호 또는 문구 없음).")); }
            let n = targets.len();
            let r = send::send(&conf, targets, "직접").await?;
            Ok(send_resp(r, list.len() - n))
        }.await;
        return r.unwrap_or_else(|e| err_json(500, &store::err_message(&e)));
    }
    if is_post(&method, &path, "/api/send-free") {
        let _g = app.op.lock().await;
        let nos = match b.get("회원번호들") { Some(Value::Array(a)) => a.clone(), _ => vec![] };
        let text = js::s_truthy(b, "문구").trim().to_string();
        let class = js::s_truthy(b, "수업명");
        if nos.is_empty() { return err_json(400, "받는 분을 고르지 않았습니다."); }
        if text.encode_utf16().count() < 5 { return err_json(400, "보낼 문장을 입력해 주십시오."); }
        let conf = app.conf();
        let r: anyhow::Result<Resp> = async {
            let roster = store::roster(&conf)?;
            let org = js::path(&conf, &["기관", "이름"]).map(js::to_str).unwrap_or_else(|| "undefined".into());
            let mut targets = Vec::new();
            for no in &nos {
                let m = match roster.get(&sync::no_str(Some(no))) { Some(m) => m, None => continue };
                if !js::truthy_k(m, "전화번호") || js::truthy_k(m, "수신거부") { continue; }
                let name = js::tpl(m, "이름");
                targets.push(json!({"to": m["전화번호"], "content": text.replace("{이름}", &name).replace("{기관}", &org),
                    "회원번호": m["회원번호"], "이름": m["이름"], "수업명": class}));
            }
            if targets.is_empty() { return Ok(err_json(400, "전화번호가 있는 대상이 없습니다.")); }
            let n = targets.len();
            let r = send::send(&conf, targets, "임의").await?;
            Ok(send_resp(r, nos.len() - n))
        }.await;
        return r.unwrap_or_else(|e| err_json(500, &store::err_message(&e)));
    }
    if is_post(&method, &path, "/api/send-reset") {
        let _g = app.op.lock().await;
        return match send::reset(&app.conf()).await { Ok(v) => ok_merge(v), Err(e) => err_json(500, &store::err_message(&e)) };
    }
    html_error(404, &format!("Cannot {} {}", method, path))
}

fn ok_merge(v: Value) -> Resp {
    let mut o = Obj::new(); o.insert("ok".into(), json!(true));
    if let Value::Object(m) = v { for (k, x) in m { o.insert(k, x); } }
    obj_resp(200, o)
}

fn send_resp(r: send::SendOut, skipped: usize) -> Resp {
    let failed = r.result == "실패";
    let mut o = Obj::new(); o.insert("ok".into(), json!(!failed));
    for (k, v) in r.to_json() { o.insert(k, v); }
    o.insert("건너뛴수".into(), json!(skipped));
    obj_resp(if failed { 500 } else { 200 }, o)
}

fn mime(p: &str) -> &'static str {
    let e = p.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match e.as_str() {
        "html" | "htm" => "text/html; charset=UTF-8", "js" | "mjs" => "application/javascript; charset=UTF-8", "css" => "text/css; charset=UTF-8",
        "json" => "application/json; charset=UTF-8", "svg" => "image/svg+xml", "png" => "image/png", "ico" => "image/x-icon",
        "txt" => "text/plain; charset=UTF-8", "woff2" => "font/woff2", "map" => "application/json; charset=UTF-8",
        _ => "application/octet-stream",
    }
}

fn serve_static(path: &str, head: bool) -> Option<Resp> {
    let dec = decode_param(path)?;
    if dec.split('/').any(|s| s == "..") || dec.contains('\0') { return None; }
    let rel = dec.trim_start_matches('/');
    let (file, name) = if rel.is_empty() || rel.ends_with('/') { (Assets::get(&format!("{}index.html", rel)), format!("{}index.html", rel)) } else { (Assets::get(rel), rel.to_string()) };
    match file {
        Some(f) => {
            let len = f.data.len();
            let b = if head { Body::empty() } else { Body::from(f.data.into_owned()) };
            Some(Response::builder().status(200).header("content-type", mime(&name)).header("content-length", len).header("accept-ranges", "bytes").body(b).unwrap())
        }
        None => {
            // 폴더면 끝에 / 를 붙여 돌려보낸다(serve-static)
            if !rel.is_empty() && !rel.ends_with('/') && Assets::iter().any(|p| p.starts_with(&format!("{}/", rel))) {
                let loc = format!("{}/", path);
                return Some(Response::builder().status(301).header("location", loc.clone()).header("content-type", "text/html; charset=UTF-8")
                    .body(Body::from(format!("<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Redirecting</title>\n</head>\n<body>\n<pre>Redirecting to {}</pre>\n</body>\n</html>\n", loc))).unwrap());
            }
            None
        }
    }
}

async fn api_state(app: &AppRef) -> anyhow::Result<Value> {
    let conf = app.conf();
    let rt = app.rt();
    let st = state::read(&conf).await?;
    let last = rt.last.clone().unwrap_or(Value::Null);
    let has_tmpl = js::path_truthy(&conf, &["문자", "기본문구"]);
    let mut cands = Vec::new();
    if let Some(Value::Array(a)) = last.get("후보") {
        for c in a {
            let key = state::send_key(c);
            let mut o = Obj::new();
            for k in ["회원번호", "이름", "수업명", "날짜"] { if let Some(v) = c.get(k) { o.insert(k.into(), v.clone()); } }
            o.insert("키".into(), json!(key));
            o.insert("전화뒷자리".into(), json!(send::mask_v(c.get("전화번호"))));
            o.insert("보낼수있음".into(), json!(js::truthy_k(c, "전화번호")));
            o.insert("이미보냄".into(), json!(state::has(&st, "보낸것", &key)));
            if let Some(v) = c.get("기준시각") { o.insert("기준시각".into(), v.clone()); }
            o.insert("모의보냄".into(), json!(state::has(&st, "모의보낸것", &key)));
            o.insert("개입있음".into(), json!(js::truthy_k(c, "개입있음")));
            o.insert("개입내용".into(), c.get("개입내용").filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null));
            o.insert("문구".into(), json!(if has_tmpl { sync::make_text(&conf, c, None)? } else { String::new() }));
            cands.push(Value::Object(o));
        }
    }
    let summary = last.get("명부요약").filter(|v| js::truthy(v)).cloned().unwrap_or_else(js::obj);
    let has_roll = matches!(last.get("명단"), Some(Value::Array(_)));
    let source: Vec<Value> = if has_roll { last["명단"].as_array().unwrap().clone() } else { match last.get("결합") { Some(Value::Array(a)) => a.clone(), _ => vec![] } };
    // 수업별: Map<수업명, Map<회원번호, 사람>>
    let mut classes: Vec<(String, Vec<(String, Value)>)> = Vec::new();
    let mut put = |class: &Value, p: &Value| {
        if !js::truthy(class) || !js::truthy_k(p, "회원번호") { return; }
        let cname = js::to_str(class);
        let no = js::to_str(&p["회원번호"]);
        let u = summary.get(&no).cloned().unwrap_or_else(js::obj);
        let pick = |k: &str| -> bool { match p.get(k) { Some(v) if !v.is_null() => js::truthy(v), _ => js::truthy_k(&u, k) } };
        let name = if js::truthy_k(p, "이름") { p["이름"].clone() } else if js::truthy_k(&u, "이름") { u["이름"].clone() } else { json!("") };
        let person = json!({"회원번호": p["회원번호"], "이름": name, "수신거부": pick("수신거부"), "번호있음": pick("번호있음")});
        let idx = match classes.iter().position(|(n, _)| *n == cname) { Some(i) => i, None => { classes.push((cname.clone(), vec![])); classes.len() - 1 } };
        let list = &mut classes[idx].1;
        match list.iter_mut().find(|(k, _)| *k == no) { Some(slot) => slot.1 = person, None => list.push((no, person)) }
    };
    for r in &source {
        if let Some(Value::Array(ps)) = r.get("사람") { for p in ps { put(r.get("수업명").unwrap_or(&Value::Null), p); } }
        else { put(r.get("수업명").unwrap_or(&Value::Null), r); }
    }
    let roll: Vec<Value> = classes.into_iter().map(|(n, l)| json!({"수업명": n, "사람": l.into_iter().map(|x| x.1).collect::<Vec<_>>()})).collect();

    let today = js::kst_today();
    let mut s2 = st.clone();
    missed::close(&mut s2, &today);
    let sms = conf.get("문자").cloned().unwrap_or(Value::Null);
    let a = js::path(&conf, &["문자", "자동발송"]).cloned().unwrap_or(Value::Null);
    let q = js::path(&conf, &["문자", "발송금지시간"]).cloned().unwrap_or(Value::Null);
    let nn = |v: Option<&Value>, d: i64| -> Value { match v { None | Some(Value::Null) => json!(d), Some(x) => x.clone() } };
    let mut out = json!({
        "ok": true,
        "준비됨": config::ready(&conf),
        "기관": js::path(&conf, &["기관", "이름"]).cloned(),
        "폴더": js::path(&conf, &["폴더", "경로"]).cloned(),
        "클라우드폴더": store::cloud_folder(&js::path(&conf, &["폴더", "경로"]).map(js::to_str).unwrap_or_default()),
        "옛자격": config::old_creds(&conf),
        "마지막동기화": last.get("마지막동기화").filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null),
        "출결건수": nn(last.get("건수"), 0).as_null_if(|| last.get("건수").is_none() || last["건수"].is_null()),
        "명부에없음": last.get("미상").filter(|v| js::truthy(v)).cloned().unwrap_or(json!([])),
        "오류": rt.error,
        "개입오류": last.get("개입오류").filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null),
        "메모상한": interventions::MEMO_MAX,
        "자동": if js::truthy(&rt.auto) { rt.auto.clone() } else { Value::Null },
        "미발송": missed::summary(&s2, &today),
        "문자": {
            "사용": js::truthy_k(&sms, "사용"),
            "모의발송": sms.get("모의발송") != Some(&Value::Bool(false)),
            "발송금지중": auto::quiet_now(&conf),
            "발송금지시간": if js::truthy(&q) { q.clone() } else { json!({"시작": auto::QUIET_START, "끝": auto::QUIET_END}) },
            "기본문구": sms.get("기본문구").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("")),
            "연결됨": js::path_truthy(&conf, &["기관", "동기화키"]),
            "자동발송": {
                "사용": js::truthy_k(&a, "사용"),
                "로컬정지": js::truthy_k(&a, "로컬정지"),
                "지연분": nn(a.get("지연분"), 90),
                "하루최대": nn(a.get("하루최대"), 50),
                "발송금지시작": nn(q.get("시작"), 21),
                "발송금지끝": nn(q.get("끝"), 8),
            },
        },
        "후보": cands, "명단": roll,
        "명단누적": if rt.last.is_some() { json!(has_roll) } else { Value::Null },
        "삭제대기": sync::pending_list(&conf).await?,
        "삭제대기미룸": st.get("삭제대기미룸").filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null),
    });
    // JSON.stringify 는 undefined 칸을 빼고 쓴다
    if js::path(&conf, &["기관", "이름"]).is_none() { out.as_object_mut().unwrap().shift_remove("기관"); }
    if js::path(&conf, &["폴더", "경로"]).is_none() { out.as_object_mut().unwrap().shift_remove("폴더"); }
    Ok(out)
}

trait AsNullIf { fn as_null_if(self, f: impl FnOnce() -> bool) -> Value; }
impl AsNullIf for Value { fn as_null_if(self, f: impl FnOnce() -> bool) -> Value { if f() { Value::Null } else { self } } }
