//! auth.js — Entra·Google(Bearer) 토큰 검증 · 세션 토큰(HS256) · 강사 출입증 · require* 관문.
//! jose 대체: HS256·RS256 모두 런타임 WebCrypto(crypto.subtle) — HS256 은 common::wcrypto(열쇠 캐시), RS256 은 + JWKS 캐시.
use crate::common::{time, Ctx, Fail, Row, R};
use crate::core::control::{self, MODE_ADMIN, MODE_USER};
use base64::engine::{general_purpose::GeneralPurpose, DecodePaddingMode, GeneralPurposeConfig};
use base64::{alphabet, Engine};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use wasm_bindgen::{JsCast, JsValue};

const GOOGLE_ISSUERS: [&str; 2] = ["https://accounts.google.com", "accounts.google.com"];
const SESSION_ISS: &str = "todaysconnection";
const SESSION_TTL_SEC: i64 = 8 * 60 * 60;
const CLASS_ISS: &str = "todaysconnection/class";
const CLASS_TTL_SEC: i64 = 10 * 60 * 60;

const B64_LENIENT: GeneralPurpose = GeneralPurpose::new(&alphabet::URL_SAFE,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true));
const B64_OUT: GeneralPurpose = GeneralPurpose::new(&alphabet::URL_SAFE, GeneralPurposeConfig::new().with_encode_padding(false));

fn b64d(s: &str) -> Option<Vec<u8>> { B64_LENIENT.decode(s.replace(['+'], "-").replace('/', "_").trim()).ok() }

/// jose decodeJwt — 서명 확인 없이 클레임만. 형식이 틀리면 None.
pub fn decode_jwt(token: &str) -> Option<Map<String, Value>> {
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 { return None; }
    let raw = b64d(parts[1])?;
    match serde_json::from_slice::<Value>(&raw).ok()? { Value::Object(m) => Some(m), _ => None }
}

fn now_sec() -> i64 { (time::now_ms() / 1000.0).floor() as i64 }

/// jose 의 클레임 검사(사용하는 부분만). Err(문구).
fn check_claims(p: &Map<String, Value>, issuers: &[&str], audience: Option<&str>) -> Result<(), String> {
    if audience.is_some() && !p.contains_key("aud") { return Err("missing required \"aud\" claim".into()); }
    if !p.contains_key("iss") { return Err("missing required \"iss\" claim".into()); }
    let iss = p.get("iss").and_then(|v| v.as_str()).unwrap_or("\u{0}");
    if !issuers.contains(&iss) { return Err("unexpected \"iss\" claim value".into()); }
    if let Some(aud) = audience {
        let ok = match p.get("aud") { Some(Value::String(s)) => s == aud, Some(Value::Array(a)) => a.iter().any(|x| x.as_str() == Some(aud)), _ => false };
        if !ok { return Err("unexpected \"aud\" claim value".into()); }
    }
    let now = now_sec() as f64;
    if let Some(v) = p.get("iat") { if !v.is_number() { return Err("\"iat\" claim must be a number".into()); } }
    if let Some(v) = p.get("nbf") {
        let Some(n) = v.as_f64() else { return Err("\"nbf\" claim must be a number".into()) };
        if n > now { return Err("\"nbf\" claim timestamp check failed".into()); }
    }
    if let Some(v) = p.get("exp") {
        let Some(n) = v.as_f64() else { return Err("\"exp\" claim must be a number".into()) };
        if n <= now { return Err("\"exp\" claim timestamp check failed".into()); }
    }
    Ok(())
}

fn split3(token: &str) -> Result<(Map<String, Value>, Map<String, Value>, Vec<u8>, String), String> {
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 { return Err("Invalid Compact JWS".into()); }
    let h = b64d(parts[0]).and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| v.as_object().cloned())
        .ok_or_else(|| "Invalid JWS Protected Header".to_string())?;
    let sig = b64d(parts[2]).ok_or_else(|| "Failed to base64url decode the signature".to_string())?;
    let p = b64d(parts[1]).and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| v.as_object().cloned())
        .ok_or_else(|| "JWT Claims Set must be a top-level JSON object".to_string())?;
    Ok((h, p, sig, format!("{}.{}", parts[0], parts[1])))
}

/// HS256 jwtVerify(token, key, { issuer, algorithms:["HS256"] })
pub async fn verify_hs256(token: &str, key: &[u8], issuer: &str) -> Result<Map<String, Value>, String> {
    let (h, p, sig, input) = split3(token)?;
    if h.get("alg").and_then(|v| v.as_str()) != Some("HS256") { return Err("\"alg\" (Algorithm) Header Parameter value not allowed".into()); }
    if !crate::common::wcrypto::hmac_sha256_verify(key, &sig, input.as_bytes()).await? { return Err("signature verification failed".into()); }
    check_claims(&p, &[issuer], None)?;
    Ok(p)
}

/// HS256 SignJWT — 칸 순서: 본문 클레임 → iss → sub → iat → exp (jose 와 같다).
pub async fn sign_hs256(key: &[u8], claims: Map<String, Value>, iss: &str, sub: &str, exp: i64) -> String {
    let mut p = claims;
    p.insert("iss".into(), json!(iss));
    p.insert("sub".into(), json!(sub));
    p.insert("iat".into(), json!(now_sec()));
    p.insert("exp".into(), json!(exp));
    let input = format!("{}.{}", B64_OUT.encode(br#"{"alg":"HS256"}"#), B64_OUT.encode(serde_json::to_vec(&Value::Object(p)).unwrap()));
    let mac = crate::common::wcrypto::hmac_sha256(key, input.as_bytes()).await.expect("HMAC sign");
    format!("{input}.{}", B64_OUT.encode(mac))
}

// ── RS256 + 원격 JWKS (jose createRemoteJWKSet 대응: 10분 캐시 · kid 못 찾으면 30초 쿨다운 뒤 재취득) ──
thread_local! { static JWKS: RefCell<HashMap<String, (f64, Vec<Value>)>> = RefCell::new(HashMap::new()); }

async fn fetch_jwks(url: &str) -> Result<Vec<Value>, String> {
    let mut r = worker::Fetch::Url(url.parse().map_err(|_| "bad url".to_string())?).send().await.map_err(|e| e.to_string())?;
    if !(200..300).contains(&r.status_code()) { return Err("Expected 200 OK from the JSON Web Key Set HTTP response".into()); }
    let j: Value = r.json().await.map_err(|_| "Failed to parse the JSON Web Key Set HTTP response as JSON".to_string())?;
    let keys = j.get("keys").and_then(|k| k.as_array()).cloned().ok_or_else(|| "JSON Web Key Set malformed".to_string())?;
    JWKS.with(|m| m.borrow_mut().insert(url.to_string(), (time::now_ms(), keys.clone())));
    Ok(keys)
}

fn pick(keys: &[Value], kid: Option<&str>) -> Result<Option<Value>, String> {
    let c: Vec<&Value> = keys.iter().filter(|k| {
        k.s("kty") == "RSA" && (kid.is_none() || k.g("kid").and_then(|v| v.as_str()) == kid)
            && (!k.t("alg") || k.s("alg") == "RS256") && (!k.t("use") || k.s("use") == "sig")
    }).collect();
    match c.len() { 0 => Ok(None), 1 => Ok(Some(c[0].clone())), _ => if kid.is_some() { Ok(Some(c[0].clone())) } else { Err("multiple matching keys found in the JSON Web Key Set".into()) } }
}

async fn jwks_key(url: &str, kid: Option<&str>) -> Result<Value, String> {
    let cached = JWKS.with(|m| m.borrow().get(url).cloned());
    let now = time::now_ms();
    let keys = match &cached { Some((at, k)) if now - at < 600_000.0 => k.clone(), _ => fetch_jwks(url).await? };
    if let Some(k) = pick(&keys, kid)? { return Ok(k); }
    let fresh_enough = cached.map(|(at, _)| now - at < 30_000.0).unwrap_or(true);
    if !fresh_enough {
        let keys = fetch_jwks(url).await?;
        if let Some(k) = pick(&keys, kid)? { return Ok(k); }
    }
    Err("no applicable key found in the JSON Web Key Set".into())
}

async fn rs256_ok(jwk: &Value, input: &str, sig: &[u8]) -> Result<bool, String> {
    let g = js_sys::global();
    let crypto = js_sys::Reflect::get(&g, &"crypto".into()).map_err(|_| "no crypto".to_string())?;
    let subtle: web_sys::SubtleCrypto = js_sys::Reflect::get(&crypto, &"subtle".into()).map_err(|_| "no subtle".to_string())?.unchecked_into();
    let jwk_js = js_sys::Object::new();
    for k in ["kty", "n", "e"] { js_sys::Reflect::set(&jwk_js, &k.into(), &JsValue::from_str(&jwk.s(k))).ok(); }
    let alg = js_sys::Object::new();
    js_sys::Reflect::set(&alg, &"name".into(), &"RSASSA-PKCS1-v1_5".into()).ok();
    js_sys::Reflect::set(&alg, &"hash".into(), &"SHA-256".into()).ok();
    let usages = js_sys::Array::of1(&"verify".into());
    let p = subtle.import_key_with_object("jwk", &jwk_js, &alg, false, &usages).map_err(|e| crate::common::d1::js_err_msg(&e))?;
    let key = wasm_bindgen_futures::JsFuture::from(p).await.map_err(|e| crate::common::d1::js_err_msg(&e))?;
    let mut sig_buf = sig.to_vec();
    let mut data = input.as_bytes().to_vec();
    let p = subtle.verify_with_object_and_u8_array_and_u8_array(&alg, &key.unchecked_into(), &mut sig_buf, &mut data).map_err(|e| crate::common::d1::js_err_msg(&e))?;
    let r = wasm_bindgen_futures::JsFuture::from(p).await.map_err(|e| crate::common::d1::js_err_msg(&e))?;
    Ok(r.as_bool().unwrap_or(false))
}

async fn verify_rs256(token: &str, jwks_url: &str, issuers: &[&str], audience: &str) -> Result<Map<String, Value>, String> {
    let (h, p, sig, input) = split3(token)?;
    if h.get("alg").and_then(|v| v.as_str()) != Some("RS256") { return Err("\"alg\" (Algorithm) Header Parameter value not allowed".into()); }
    let key = jwks_key(jwks_url, h.get("kid").and_then(|v| v.as_str())).await?;
    if !rs256_ok(&key, &input, &sig).await? { return Err("signature verification failed".into()); }
    check_claims(&p, issuers, Some(audience))?;
    Ok(p)
}

/// 서명이 확인된 로그인 신원(verifyUser 결과).
#[derive(Clone, Debug, Default)]
pub struct Identity { pub email: String, pub oid: Option<String>, pub name: String, pub provider: String, pub tid: Option<String> }

fn pstr(p: &Map<String, Value>, k: &str) -> String { crate::common::s_or(p.get(k)) }

async fn verify_google(ctx: &Ctx, token: &str) -> R<Identity> {
    let client = ctx.var("GOOGLE_CLIENT_ID");
    if client.is_empty() { return Err(Fail::new(500, "인증 미설정(GOOGLE_CLIENT_ID)")); }
    let p = verify_rs256(token, "https://www.googleapis.com/oauth2/v3/certs", &GOOGLE_ISSUERS, &client).await
        .map_err(|e| Fail::new(401, format!("토큰 검증 실패: {e}")))?;
    if p.get("email_verified") == Some(&Value::Bool(false)) { return Err(Fail::new(403, "이메일 인증이 확인되지 않은 Google 계정입니다.")); }
    Ok(Identity { email: pstr(&p, "email").to_lowercase(), oid: Some(pstr(&p, "sub")).filter(|s| !s.is_empty()), name: pstr(&p, "name"), provider: "google".into(), tid: None })
}

fn is_uuid_lower(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36 && b.iter().enumerate().all(|(i, c)| if [8, 13, 18, 23].contains(&i) { *c == b'-' } else { c.is_ascii_digit() || (b'a'..=b'f').contains(c) })
}

async fn verify_ms(ctx: &Ctx, token: &str) -> R<Identity> {
    let client = ctx.var("ENTRA_CLIENT_ID");
    if client.is_empty() { return Err(Fail::new(500, "인증 미설정(ENTRA_CLIENT_ID)")); }
    let Some(hint) = decode_jwt(token) else { return Err(Fail::new(401, "토큰 형식이 올바르지 않습니다.")) };
    let tid = pstr(&hint, "tid").to_lowercase();
    if !is_uuid_lower(&tid) { return Err(Fail::new(401, "토큰에 테넌트 정보가 없습니다.")); }
    let iss = format!("https://login.microsoftonline.com/{tid}/v2.0");
    let p = verify_rs256(token, "https://login.microsoftonline.com/organizations/discovery/v2.0/keys", &[iss.as_str()], &client).await
        .map_err(|e| Fail::new(401, format!("토큰 검증 실패: {e}")))?;
    if pstr(&p, "tid").to_lowercase() != tid { return Err(Fail::new(401, "토큰 검증 실패: tid 불일치")); }
    let mut email = pstr(&p, "preferred_username");
    if email.is_empty() { email = pstr(&p, "upn"); }
    let email = email.to_lowercase();
    if email.is_empty() { return Err(Fail::new(403, "이메일(UPN)을 확인할 수 없는 계정입니다.")); }
    Ok(Identity { email, oid: Some(pstr(&p, "oid")).filter(|s| !s.is_empty()), name: pstr(&p, "name"), provider: "ms".into(), tid: Some(tid) })
}

/// sessionKey — 32자 미만이면 없는 것으로 친다.
fn session_key(ctx: &Ctx) -> Option<Vec<u8>> {
    let raw = ctx.var("SESSION_JWT_SECRET");
    if raw.encode_utf16().count() < 32 { None } else { Some(raw.into_bytes()) }
}

/// issueSessionToken — 비밀이 없으면 None.
pub async fn issue_session_token(ctx: &Ctx, email: &str, name: &str, provider: &str) -> Option<String> {
    let key = session_key(ctx)?;
    let mut c = Map::new();
    c.insert("name".into(), json!(name));
    c.insert("provider".into(), json!(provider));
    Some(sign_hs256(&key, c, SESSION_ISS, &email.to_lowercase(), now_sec() + SESSION_TTL_SEC).await)
}

async fn verify_session(ctx: &Ctx, token: &str) -> R<Identity> {
    let Some(key) = session_key(ctx) else { return Err(Fail::new(500, "인증 미설정(SESSION_JWT_SECRET)")) };
    let p = verify_hs256(token, &key, SESSION_ISS).await.map_err(|_| Fail::new(401, "세션이 만료되었습니다. 다시 로그인해 주십시오."))?;
    let prov = pstr(&p, "provider");
    Ok(Identity { email: pstr(&p, "sub").to_lowercase(), name: pstr(&p, "name"), oid: None, provider: if prov.is_empty() { "session".into() } else { prov }, tid: None })
}

/// `Authorization: Bearer <토큰>` (정규식 /^Bearer\s+(.+)$/i)
pub fn bearer(req: &worker::Request) -> Option<String> {
    let a = crate::common::header(req, "authorization");
    if a.len() < 7 || !a[..6].eq_ignore_ascii_case("bearer") { return None; }
    let rest = &a[6..];
    let t = rest.trim_start_matches(|c: char| c.is_whitespace());
    if t.len() == rest.len() || t.is_empty() || t.contains('\n') || t.contains('\r') { return None; }
    Some(t.to_string())
}

/// verifyUser(env, request)
pub async fn verify_user(ctx: &Ctx, req: &worker::Request) -> R<Identity> {
    let Some(token) = bearer(req) else { return Err(Fail::new(401, "인증 토큰이 없습니다.")) };
    let Some(un) = decode_jwt(&token) else { return Err(Fail::new(401, "토큰 형식이 올바르지 않습니다.")) };
    let iss = un.get("iss").and_then(|v| v.as_str()).unwrap_or("");
    if un.get("iss").and_then(|v| v.as_str()) == Some(SESSION_ISS) { return verify_session(ctx, &token).await; }
    if un.get("iss").map(|v| v.is_string()).unwrap_or(false) && GOOGLE_ISSUERS.contains(&iss) { verify_google(ctx, &token).await } else { verify_ms(ctx, &token).await }
}

/// codeGenMessage — JS 판(auth.js)과 글자 하나까지 같다. issued_at 이 비었거나 날짜만(YYYY-MM-DD, 옛 저장분)이면
/// "classId:code", 아니면(저장 시각, 2026-11-04~) "classId:code:issued_at". 같은 코드 재저장도 세대가 바뀐다.
pub fn code_gen_message(class_id: &str, code: &str, issued_at: &str) -> String {
    let b = issued_at.as_bytes();
    let date_only = b.len() == 10 && b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() });
    if issued_at.is_empty() || date_only { format!("{class_id}:{code}") } else { format!("{class_id}:{code}:{issued_at}") }
}

/// codeHash — HMAC-SHA256(SESSION_JWT_SECRET, codeGenMessage) 앞 16자.
pub async fn code_hash(ctx: &Ctx, class_id: &str, code: &str, issued_at: &str) -> Option<String> {
    let key = session_key(ctx)?;
    let mac = crate::common::wcrypto::hmac_sha256(&key, code_gen_message(class_id, code, issued_at).as_bytes()).await.ok()?;
    let hex = crate::common::wcrypto::hex(&mac);
    Some(hex[..16].to_string())
}

/// issueClassPass — 비밀이 없으면 Ok(None). 기관·코드가 없으면 Err(던짐).
pub async fn issue_class_pass(ctx: &Ctx, inst_id: i64, slug: &str, class_id: &str, class_name: &str, tch: &str, by: &str, code: &str, issued_at: &str) -> R<Option<String>> {
    let Some(key) = session_key(ctx) else { return Ok(None) };
    if inst_id <= 0 || slug.is_empty() { return Err(Fail::internal("issueClassPass(): 기관ID 또는 기관 슬러그가 없습니다.")); }
    if code.is_empty() { return Err(Fail::internal("issueClassPass(): 강사 코드가 없습니다(코드 세대 표식 ch 를 만들 수 없음).")); }
    let ch = code_hash(ctx, class_id, code, issued_at).await.unwrap_or_default();
    let mut c = Map::new();
    c.insert("inst".into(), json!(inst_id));
    c.insert("sl".into(), json!(slug.to_lowercase()));
    c.insert("cls".into(), json!(class_name));
    c.insert("tch".into(), json!(tch));
    c.insert("date".into(), json!(time::kst_today()));
    c.insert("by".into(), json!(by));
    c.insert("ch".into(), json!(ch));
    Ok(Some(sign_hs256(&key, c, CLASS_ISS, class_id, now_sec() + CLASS_TTL_SEC).await))
}

#[derive(Clone, Debug)]
struct ClassPass { inst_id: i64, slug: String, class_id: String, class_name: String, tch: String, by: String, ch: String }

fn stale() -> Fail { Fail::new(401, "출석부가 갱신되었습니다. 코드를 다시 입력해 주세요.").code("CLASS_PASS_STALE") }
fn revoked() -> Fail { Fail::new(401, "출석부 코드가 바뀌었거나 폐기되었습니다. 새 코드를 입력해 주세요.").code("CLASS_PASS_REVOKED") }
fn code_expired() -> Fail { Fail::new(401, "출석부 코드의 유효기간이 지났습니다. 기관에 재발급을 요청한 뒤 코드를 다시 입력해 주세요.").code("CLASS_PASS_CODE_EXPIRED") }
fn inst_inactive() -> Fail { Fail::new(401, "기관 사용이 중지되어 출석부를 열 수 없습니다. 기관에 문의한 뒤 코드를 다시 입력해 주세요.").code("CLASS_PASS_INST_INACTIVE") }

async fn verify_class_pass(ctx: &Ctx, token: &str) -> R<ClassPass> {
    let Some(key) = session_key(ctx) else { return Err(Fail::new(500, "인증 미설정(SESSION_JWT_SECRET)")) };
    let p = verify_hs256(token, &key, CLASS_ISS).await.map_err(|_| Fail::new(401, "출석부 이용 시간이 지났습니다. 코드를 다시 입력해 주세요."))?;
    if p.get("date").and_then(|v| v.as_str()) != Some(time::kst_today().as_str()) {
        return Err(Fail::new(401, "어제 받은 출석부입니다. 코드를 다시 입력해 주세요."));
    }
    let inst = crate::common::js_number(p.get("inst"));
    let slug = pstr(&p, "sl").to_lowercase();
    if !crate::common::is_int(inst) || inst <= 0.0 || slug.is_empty() {
        return Err(Fail::new(401, "출석부가 갱신되었습니다. 코드를 다시 입력해 주세요."));
    }
    let ch = p.get("ch").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if ch.is_empty() { return Err(stale()); }
    Ok(ClassPass { inst_id: inst as i64, slug, class_id: pstr(&p, "sub"), class_name: pstr(&p, "cls"), tch: pstr(&p, "tch"), by: pstr(&p, "by"), ch })
}

async fn class_code_still_valid(ctx: &Ctx, p: &ClassPass) -> R<()> {
    let d = crate::core::db::db_for(ctx, Some(p.inst_id as f64), Some(&p.slug))?;
    let row = match d.db.one("SELECT code, exp, issued_at FROM instructor_codes WHERE class_id = ?1 LIMIT 1", &[json!(p.class_id)]).await {
        Ok(r) => r,
        Err(e) => {
            worker::console_error!("강사 코드 확인 실패: {}", e.0);
            return Err(Fail::new(503, "출석부 코드를 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.").code("TENANT_DB_DOWN"));
        }
    };
    let Some(row) = row else { return Err(revoked()) };
    let at = if row.t("issued_at") { crate::common::js_string(&row.v("issued_at")) } else { String::new() };
    if code_hash(ctx, &p.class_id, &crate::common::js_string(&row.v("code")), &at).await.as_deref() != Some(p.ch.as_str()) { return Err(revoked()); }
    if row.t("exp") && row.s("exp") < time::kst_today() { return Err(code_expired()); }
    Ok(())
}

/// requireUser 결과 — 신원 + resolveAccess + 기관 id·slug.
#[derive(Clone, Debug, Default)]
pub struct User {
    pub email: String, pub oid: Option<String>, pub name: String, pub provider: String, pub tid: Option<String>,
    /// "dev" | "adm" | "user"
    pub mode: String,
    pub is_dev: bool,
    pub needs_setup: bool,
    /// 컨트롤 DB 의 기관 행(withInstDefaults 거침)
    pub institution: Option<Value>,
    pub via: Option<String>,
    pub inst_id: Option<i64>,
    pub inst_slug: Option<String>,
}
impl User {
    pub fn is_admin(&self) -> bool { self.mode == MODE_ADMIN }
    pub fn inst_domain(&self) -> Option<String> { self.institution.as_ref().and_then(|i| i.so("domain")) }
}

/// requireActor 결과. kind = "tch"(강사 출입증) | "user"(로그인).
#[derive(Clone, Debug)]
pub struct Actor {
    pub kind: String,
    pub mode: String,
    pub is_dev: bool,
    pub inst_id: Option<i64>,
    pub inst_slug: Option<String>,
    /// 출입증일 때만
    pub class_id: Option<String>,
    pub class_name: Option<String>,
    pub name: String,
    /// 감사 이력의 행위자
    pub email: String,
    /// kind == "user" 일 때 requireUser 결과 전체
    pub user: Option<User>,
}

/// requireActor(env, request)
pub async fn require_actor(ctx: &Ctx, req: &worker::Request) -> R<Actor> {
    if let Some(tok) = bearer(req) {
        let iss = decode_jwt(&tok).and_then(|p| p.get("iss").and_then(|v| v.as_str()).map(String::from));
        if iss.as_deref() == Some(CLASS_ISS) {
            let p = verify_class_pass(ctx, &tok).await?;
            let ip_row = match control::ip_lock_row_for_inst(ctx, p.inst_id, None).await {
                Ok(r) => r,
                Err(e) => {
                    worker::console_error!("접속 IP 고정 정책 조회 실패: {}", e.error);
                    return Err(Fail::new(503, "기관 설정을 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.").code("CONTROL_DOWN"));
                }
            };
            let Some(ip_row) = ip_row.filter(|r| r.s("status") == "active") else { return Err(inst_inactive()) };
            let actor = if p.by.is_empty() { format!("강사코드:{}", p.class_id) } else { p.by.clone() };
            let target = if ip_row.t("domain") { ip_row.s("domain") } else { p.slug.clone() };
            if let Some(b) = crate::core::iplock::ip_gate(ctx, req, &ip_row, "tch", &actor, &target).await { return Err(b); }
            class_code_still_valid(ctx, &p).await?;
            let email = if p.by.is_empty() { format!("강사코드:{}:{}", p.class_id, if p.tch.is_empty() { "이름없음" } else { &p.tch }) } else { p.by.clone() };
            let a = Actor { kind: "tch".into(), mode: MODE_USER.into(), is_dev: false, inst_id: Some(p.inst_id), inst_slug: Some(p.slug.clone()),
                class_id: Some(p.class_id.clone()), class_name: Some(p.class_name.clone()), name: p.tch.clone(), email, user: None };
            *ctx.tenant.borrow_mut() = Some(crate::core::tenant::Tenant { inst_id: p.inst_id, slug: p.slug, inst: None });
            return Ok(a);
        }
    }
    let u = require_user(ctx, req).await?;
    Ok(Actor { kind: "user".into(), mode: u.mode.clone(), is_dev: u.is_dev, inst_id: u.inst_id, inst_slug: u.inst_slug.clone(),
        class_id: None, class_name: None, name: u.name.clone(), email: u.email.clone(), user: Some(u) })
}

/// requireUser(env, request)
pub async fn require_user(ctx: &Ctx, req: &worker::Request) -> R<User> {
    let id = verify_user(ctx, req).await?;
    let a = control::resolve_access(ctx, &id.email, &id.provider, id.tid.as_deref()).await?;
    if let Some(inst) = &a.institution {
        if !crate::core::iplock::is_ip_exempt(ctx, a.is_dev, &a.mode, &id.email) {
            if let Some(b) = crate::core::iplock::ip_gate(ctx, req, inst, "user", &id.email, &inst.s("domain")).await { return Err(b); }
        }
    }
    let inst_id = a.institution.as_ref().and_then(|i| i.g("id")).and_then(|v| v.as_f64()).map(|f| f as i64);
    let inst_slug = a.institution.as_ref().and_then(|i| i.g("slug")).and_then(|v| v.as_str()).map(String::from);
    let u = User { email: id.email, oid: id.oid, name: id.name, provider: id.provider, tid: id.tid, mode: a.mode, is_dev: a.is_dev,
        needs_setup: a.needs_setup, institution: a.institution, via: a.via, inst_id, inst_slug };
    *ctx.user.borrow_mut() = Some(u.clone());
    Ok(u)
}

/// requireInst(u) — 기관이 정해진 사용자만(개발자 모드 거절).
pub fn require_inst(ctx: &Ctx, inst_id: Option<i64>, inst_slug: Option<&str>) -> R<crate::core::tenant::Tenant> {
    match inst_id {
        Some(id) if id > 0 => {
            let t = crate::core::tenant::Tenant { inst_id: id, slug: inst_slug.unwrap_or("").to_string(), inst: None };
            *ctx.tenant.borrow_mut() = Some(t.clone());
            Ok(t)
        }
        _ => Err(Fail::new(403, "개발자 모드는 기관 데이터를 볼 수 없습니다.")),
    }
}
/// requireInst(u) 의 User 판.
pub fn require_inst_u(ctx: &Ctx, u: &User) -> R<crate::core::tenant::Tenant> { require_inst(ctx, u.inst_id, u.inst_slug.as_deref()) }
/// requireInst(u) 의 Actor 판.
pub fn require_inst_a(ctx: &Ctx, a: &Actor) -> R<crate::core::tenant::Tenant> { require_inst(ctx, a.inst_id, a.inst_slug.as_deref()) }

/// requireAdmin — 관리자가 아니면 403.
pub async fn require_admin(ctx: &Ctx, req: &worker::Request) -> R<User> {
    let u = require_user(ctx, req).await?;
    if u.mode != MODE_ADMIN { return Err(Fail::new(403, "관리자 권한이 없습니다.")); }
    Ok(u)
}

/// requireDev — 개발자 도메인 + MS + 개발자 테넌트(이중 잠금).
pub async fn require_dev(ctx: &Ctx, req: &worker::Request) -> R<User> {
    let u = require_user(ctx, req).await?;
    let dd = control::dev_domain(ctx);
    if dd.is_empty() { return Err(Fail::new(403, "개발자 모드가 설정되지 않은 서버입니다(DEV_EMAIL_DOMAIN 없음).")); }
    let dev_tid = ctx.var("DEV_ENTRA_TENANT_ID").to_lowercase();
    if !u.is_dev || u.provider != "ms" || dev_tid.is_empty() || u.tid.as_deref().unwrap_or("").to_lowercase() != dev_tid {
        return Err(Fail::new(403, format!("개발자 모드는 {dd} 계정으로 로고를 눌러 Microsoft 로그인해야 합니다.")));
    }
    Ok(u)
}
