//! sms.js — 네이버 클라우드 SENS 문자 발송(기관별 자격 · 봉투 암호) + 자동발송(동기화 키) 라우트.
use super::pure::{js, secretbox as sb, sms_rules as rules};
use super::pure::sms_rules::r as R;
use super::util::{err, fail, js_fetch, ok_ns, resp_status, resp_text};
use crate::common::{time, Ctx, DbErr, D1};
use crate::core::{auth, control, db::db_for};
use serde_json::{json, Map, Value};

const HOST: &str = "https://sens.apigw.ntruss.com";
const LMS_MAX_BYTES: usize = 2000;
const SUBJECT_MAX_BYTES: usize = 40;
const MAX_MESSAGES: usize = 100;
const NOW_SQL: &str = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const NO_CONF: &str = "이 기관의 문자 발송 자격이 등록되지 않았습니다. 관리 › 보안 › 문자 키에서 네이버 클라우드 SENS 키를 등록해 주십시오.";
const TEST_MESSAGE: &str = "[오늘의연결] 문자 발송 테스트입니다. 이 메시지가 도착했다면 SENS 연동이 정상입니다.";

pub fn byte_length(text: &str) -> usize {
    rules::byte_len(text)
}
pub fn message_type(content: &str) -> &'static str {
    if byte_length(content) > 90 { "LMS" } else { "SMS" }
}

/// sendSms 오류. uncertain=true 면 "실제로 나갔는지 모른다".
#[derive(Debug)]
pub struct SmsErr {
    pub message: String,
    pub uncertain: bool,
}
fn sure(m: String) -> SmsErr {
    SmsErr { message: m, uncertain: false }
}

#[derive(Clone)]
pub struct Conf {
    pub service_id: String,
    pub access_key: String,
    pub secret_key: String,
    pub from: String,
}

fn assert_encodable(text: &str, where_: &str) -> Result<(), SmsErr> {
    for ch in text.chars() {
        let cp = ch as u32;
        if cp > 0xffff || cp == 0xfe0f || cp == 0x200d {
            return Err(sure(format!(
                "{where_}에 문자로 보낼 수 없는 글자가 있습니다({ch}). 문자는 EUC-KR 로만 발송되어 이모지를 담을 수 없습니다 — 그 글자를 지우고 다시 보내 주십시오."
            )));
        }
    }
    Ok(())
}

/// sign({method, uri, timestamp, accessKey, secretKey}) — HMAC-SHA256 → base64.
/// crypto.subtle(importKey raw HMAC SHA-256 → sign) — JS 판과 같은 호출. Err = 던진 오류의 message.
pub async fn sign(method: &str, uri: &str, timestamp: &str, access_key: &str, secret_key: &str) -> Result<String, String> {
    use base64::Engine;
    let mac = crate::common::wcrypto::hmac_sha256(secret_key.as_bytes(), format!("{method} {uri}\n{timestamp}\n{access_key}").as_bytes()).await?;
    Ok(base64::engine::general_purpose::STANDARD.encode(mac))
}

fn digits(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_digit()).collect()
}

fn parse_body(text: &str) -> Value {
    if text.is_empty() {
        return json!({});
    }
    serde_json::from_str(text).unwrap_or_else(|_| json!({ "raw": text }))
}
fn detail(v: &Value) -> String {
    // typeof json === "object" ? JSON.stringify(json) : String(json)
    match v {
        Value::Object(_) | Value::Array(_) | Value::Null => js::stringify(v),
        other => js::to_js_string(other),
    }
}

/// sendSms(conf, messages, {subject})
pub async fn send_sms(conf: &Conf, messages: &[(String, String)], subject: &str) -> Result<Value, SmsErr> {
    if conf.service_id.is_empty() || conf.access_key.is_empty() || conf.secret_key.is_empty() || conf.from.is_empty() {
        return Err(sure("SENS 자격이 비어 있습니다.".into()));
    }
    let uri = format!("/sms/v2/services/{}/messages", conf.service_id);
    let timestamp = js::num_str(time::now_ms().floor());
    let lms = messages.iter().any(|(_, c)| message_type(c) == "LMS");
    let ty = if lms { "LMS" } else { "SMS" };
    for (_, c) in messages {
        assert_encodable(c, "보낼 문구")?;
    }
    if lms {
        assert_encodable(subject, "문자 제목")?;
        let sbl = byte_length(subject);
        if sbl > SUBJECT_MAX_BYTES {
            return Err(sure(format!("문자 제목이 {SUBJECT_MAX_BYTES}바이트를 넘습니다({sbl}바이트). 제목을 줄여 주십시오.")));
        }
        for (_, c) in messages {
            let b = byte_length(c);
            if b > LMS_MAX_BYTES {
                return Err(sure(format!(
                    "보낼 문구가 {LMS_MAX_BYTES}바이트를 넘습니다({b}바이트). 그대로 보내면 뒷부분이 잘린 채 발송되므로 막았습니다. 문구를 줄여 주십시오."
                )));
            }
        }
    }
    let mut body = Map::new();
    body.insert("type".into(), json!(ty));
    body.insert("contentType".into(), json!("COMM"));
    body.insert("countryCode".into(), json!("82"));
    body.insert("from".into(), json!(digits(&conf.from)));
    body.insert("content".into(), json!(messages.first().map(|m| m.1.clone()).unwrap_or_default()));
    let msgs: Vec<Value> = messages
        .iter()
        .map(|(to, c)| {
            let mut m = Map::new();
            m.insert("to".into(), json!(digits(to)));
            m.insert("content".into(), json!(c));
            if lms {
                m.insert("subject".into(), json!(subject));
            }
            Value::Object(m)
        })
        .collect();
    body.insert("messages".into(), Value::Array(msgs));
    if lms {
        body.insert("subject".into(), json!(subject));
    }
    let signature = sign("POST", &uri, &timestamp, &conf.access_key, &conf.secret_key)
        .await
        .map_err(|e| SmsErr { message: e, uncertain: false })?;
    let headers = [
        ("Content-Type", "application/json; charset=utf-8".to_string()),
        ("x-ncp-apigw-timestamp", timestamp.clone()),
        ("x-ncp-iam-access-key", conf.access_key.clone()),
        ("x-ncp-apigw-signature-v2", signature),
    ];
    let res = js_fetch(&format!("{HOST}{uri}"), "POST", &headers, Some(&js::stringify(&Value::Object(body))), 15000)
        .await
        .map_err(|e| SmsErr { message: format!("SENS 요청 실패(네트워크·시간 초과 — 발송 여부 확인 불가): {e}"), uncertain: true })?;
    let st = resp_status(&res);
    let definite = (300..500).contains(&st);
    let text = resp_text(&res)
        .await
        .map_err(|e| SmsErr { message: format!("SENS 응답을 읽지 못했습니다 (HTTP {st}): {e}"), uncertain: !definite })?;
    let j = parse_body(&text);
    if st >= 300 {
        return Err(SmsErr { message: format!("SENS 오류 (HTTP {st}) {}", detail(&j)), uncertain: !definite });
    }
    let status_name = j.get("statusName").filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_default();
    if status_name != "success" || !j.get("requestId").map(js::truthy).unwrap_or(false) {
        return Err(SmsErr {
            message: format!("SENS 가 접수하지 않았습니다 (statusName={}) {}", if status_name.is_empty() { "없음" } else { &status_name }, detail(&j)),
            uncertain: true,
        });
    }
    Ok(j)
}

/// fetchSmsResult(conf, requestId)
pub async fn fetch_sms_result(conf: &Conf, request_id: &str) -> Result<Value, String> {
    let enc: String = js_sys::encode_uri_component(request_id).into();
    let uri = format!("/sms/v2/services/{}/messages?requestId={enc}", conf.service_id);
    let timestamp = js::num_str(time::now_ms().floor());
    let signature = sign("GET", &uri, &timestamp, &conf.access_key, &conf.secret_key).await?;
    let headers = [
        ("x-ncp-apigw-timestamp", timestamp),
        ("x-ncp-iam-access-key", conf.access_key.clone()),
        ("x-ncp-apigw-signature-v2", signature),
    ];
    let res = js_fetch(&format!("{HOST}{uri}"), "GET", &headers, None, 15000).await.map_err(|e| format!("SENS 조회 실패(네트워크): {e}"))?;
    let text = resp_text(&res).await?;
    let j = parse_body(&text);
    let st = resp_status(&res);
    if st >= 300 {
        return Err(format!("SENS 조회 오류 (HTTP {st}) {}", detail(&j)));
    }
    Ok(j)
}

/// openSecret — 열쇠가 없으면 그 문구, 복호 실패면 onFail 문구.
async fn open_secret(ctx: &Ctx, sealed: &Value, inst_id: i64, field: &str) -> Result<String, String> {
    let k = sb::load_kek(Some(&ctx.var(sb::SENS_KEK)), sb::SENS_KEK)?;
    let s = if js::truthy(sealed) { js::to_js_string(sealed) } else { String::new() };
    super::sbox::open(&k, &s, &sb::aad_sms(inst_id, field)).await.map_err(|f| {
        match f {
            sb::OpenFail::Format => worker::console_error!("{} 복호 실패 — 형식이 v1 이 아님({}, {})", sb::SMS_LABEL, inst_id, field),
            sb::OpenFail::Decrypt => worker::console_error!("{} 복호 실패({}, {})", sb::SMS_LABEL, inst_id, field),
        }
        sb::SMS_ON_FAIL.to_string()
    })
}
async fn seal_secret(ctx: &Ctx, plain: &str, inst_id: i64, field: &str) -> Result<String, String> {
    let k = sb::load_kek(Some(&ctx.var(sb::SENS_KEK)), sb::SENS_KEK)?;
    let iv = super::util::random_bytes::<12>();
    super::sbox::seal(&k, plain, &sb::aad_sms(inst_id, field), &iv).await.map_err(|e| format!("{}을 암호화하지 못했습니다: {e}", sb::SMS_LABEL))
}
fn kek_ready(ctx: &Ctx) -> Result<(), String> {
    sb::load_kek(Some(&ctx.var(sb::SENS_KEK)), sb::SENS_KEK).map(|_| ())
}

/// loadConf — Err((status, error))
async fn load_conf(ctx: &Ctx, inst_id: i64) -> Result<Conf, (u16, String)> {
    let row = match control::get_sms_conf(ctx, inst_id).await {
        Ok(r) => r,
        Err(e) => {
            worker::console_error!("institution_sms 조회 실패: {}", e.error);
            return Err((500, "발송 자격을 읽지 못했습니다. 담당자에게 알려 주십시오.".into()));
        }
    };
    let Some(row) = row else { return Err((400, NO_CONF.into())) };
    let ak = open_secret(ctx, &row["access_key"], inst_id, "access_key").await.map_err(|e| (400, e))?;
    let sk = open_secret(ctx, &row["secret_key"], inst_id, "secret_key").await.map_err(|e| (400, e))?;
    let s = |k: &str| if js::truthy(&row[k]) { js::to_js_string(&row[k]) } else { String::new() };
    Ok(Conf { service_id: s("service_id"), access_key: ak, secret_key: sk, from: s("from_number") })
}

fn normalize_phone(raw: Option<&Value>) -> String {
    digits(&crate::common::s_or(raw))
}
fn trim(s: &str) -> String {
    sb::js_trim(s).to_string()
}

/// inQuietHours(from, to, hour)
pub fn in_quiet_hours(from: &Value, to: &Value, hour: u32) -> bool {
    let (a, b) = (js::to_number(from), js::to_number(to));
    let int = |f: f64| f.is_finite() && f.fract() == 0.0;
    if !int(a) || !int(b) || a == b {
        return false;
    }
    let h = hour as f64;
    if a > b { h >= a || h < b } else { h >= a && h < b }
}

fn conf_state(row: Option<&Value>, kek: bool) -> Map<String, Value> {
    let g = |k: &str| row.and_then(|r| r.get(k)).filter(|v| js::truthy(v)).cloned();
    let d = normalize_phone(row.and_then(|r| r.get("from_number")));
    let tail: Value = if d.is_empty() { Value::Null } else { json!(d[d.len().saturating_sub(4)..].to_string()) };
    let mut m = Map::new();
    m.insert("configured".into(), json!(row.is_some()));
    m.insert("kek".into(), json!(kek));
    m.insert("serviceId".into(), g("service_id").unwrap_or(json!("")));
    m.insert("fromTail".into(), tail);
    for (k, src) in [("updatedAt", "updated_at"), ("updatedBy", "updated_by"), ("lastOkAt", "last_ok_at"), ("lastError", "last_error"), ("lastErrorAt", "last_error_at")] {
        m.insert(k.into(), g(src).unwrap_or(Value::Null));
    }
    m
}

fn with_ok(m: Map<String, Value>) -> Value {
    let mut o = Map::new();
    o.insert("ok".into(), json!(true));
    for (k, v) in m {
        o.insert(k, v);
    }
    Value::Object(o)
}

struct Admin {
    inst_id: i64,
    slug: String,
    email: String,
}
async fn gate_admin(ctx: &Ctx, req: &worker::Request) -> Result<Admin, worker::Result<worker::Response>> {
    let u = auth::require_admin(ctx, req).await.map_err(|e| fail(&e))?;
    let t = auth::require_inst_u(ctx, &u).map_err(|e| fail(&e))?;
    Ok(Admin { inst_id: t.inst_id, slug: u.inst_slug.clone().unwrap_or_default(), email: u.email })
}

pub async fn route(req: &mut worker::Request, ctx: &Ctx, method: &worker::Method, path: &str) -> Option<worker::Result<worker::Response>> {
    use worker::Method::*;
    Some(match (method, path) {
        (Get, "/api/sms/config") => get_config(req, ctx).await,
        (Put, "/api/sms/config") => put_config(req, ctx).await,
        (Delete, "/api/sms/config") => delete_config(req, ctx).await,
        (Get, "/api/sms/result") => result(req, ctx).await,
        (Get, "/api/sms/auto-sent") => auto_sent(req, ctx).await,
        (Post, "/api/sms/test") => test(req, ctx).await,
        (Post, "/api/sms/send") => send(req, ctx).await,
        (Post, "/api/sms/send-auto") => send_auto(req, ctx).await,
        _ => return None,
    })
}

macro_rules! gate {
    ($ctx:expr, $req:expr) => {
        match gate_admin($ctx, $req).await {
            Ok(u) => u,
            Err(r) => return r,
        }
    };
}
macro_rules! body {
    ($ctx:expr, $req:expr) => {
        match $ctx.body_json($req).await {
            Ok(b) => b,
            Err(_) => return err(400, "JSON 본문을 읽을 수 없습니다."),
        }
    };
}

async fn get_config(req: &mut worker::Request, ctx: &Ctx) -> worker::Result<worker::Response> {
    let u = gate!(ctx, req);
    let row = match control::get_sms_conf(ctx, u.inst_id).await {
        Ok(r) => r,
        Err(e) => {
            worker::console_error!("institution_sms 조회 실패: {}", e.error);
            return err(500, "발송 자격 상태를 읽지 못했습니다. 담당자에게 알려 주십시오.");
        }
    };
    ok_ns(&with_ok(conf_state(row.as_ref(), kek_ready(ctx).is_ok())), 200)
}

async fn put_config(req: &mut worker::Request, ctx: &Ctx) -> worker::Result<worker::Response> {
    let u = gate!(ctx, req);
    if let Err(e) = kek_ready(ctx) {
        return err(500, e);
    }
    let b = body!(ctx, req);
    let b = if js::truthy(&b) { b } else { json!({}) };
    // String(b.x ?? "")
    let sq = |k: &str| match b.get(k) {
        None | Some(Value::Null) => String::new(),
        Some(v) => js::to_js_string(v),
    };
    let service_id = trim(&sq("serviceId"));
    let access_key = trim(&sq("accessKey"));
    let secret_key = trim(&sq("secretKey"));
    let from_number = normalize_phone(b.get("fromNumber"));
    let mut missing = vec![];
    if service_id.is_empty() { missing.push("서비스 ID"); }
    if access_key.is_empty() { missing.push("Access Key"); }
    if secret_key.is_empty() { missing.push("Secret Key"); }
    if trim(&sq("fromNumber")).is_empty() { missing.push("발신번호"); }
    if !missing.is_empty() {
        return err(400, format!("필수 항목이 비어 있습니다: {}", missing.join(", ")));
    }
    if from_number.len() < 9 || from_number.len() > 11 {
        return err(400, format!(
            "발신번호는 숫자 9~11자리여야 합니다(입력값에서 숫자만 남기면 {}자리). SENS 에 등록된 발신번호를 그대로 넣어 주십시오.",
            from_number.len()
        ));
    }
    let hint = if service_id.starts_with("ncp:sms:kr:") {
        None
    } else {
        Some("서비스 ID 가 `ncp:sms:kr:` 로 시작하지 않습니다. SENS 콘솔 › 프로젝트에서 복사한 값이면 그 접두어가 붙어 있습니다 — 발송이 실패하면 이 값을 먼저 확인해 주십시오.")
    };
    let ak = match seal_secret(ctx, &access_key, u.inst_id, "access_key").await { Ok(s) => s, Err(e) => return err(500, e) };
    let sk = match seal_secret(ctx, &secret_key, u.inst_id, "secret_key").await { Ok(s) => s, Err(e) => return err(500, e) };
    if let Err(e) = control::save_sms_conf(ctx, u.inst_id, &service_id, &ak, &sk, &from_number, &u.email).await {
        worker::console_error!("institution_sms 저장 실패: {}", e.error);
        return err(500, "발송 자격을 저장하지 못했습니다. 담당자에게 알려 주십시오.");
    }
    let row = match control::get_sms_conf(ctx, u.inst_id).await {
        Ok(r) => r,
        Err(e) => {
            worker::console_error!("institution_sms 저장 후 재조회 실패: {}", e.error);
            None
        }
    };
    let mut m = conf_state(row.as_ref(), true);
    m.insert("configured".into(), json!(true));
    if let Some(h) = hint {
        m.insert("hint".into(), json!(h));
    }
    ok_ns(&with_ok(m), 200)
}

async fn delete_config(req: &mut worker::Request, ctx: &Ctx) -> worker::Result<worker::Response> {
    let u = gate!(ctx, req);
    if let Err(e) = control::delete_sms_conf(ctx, u.inst_id, &u.email).await {
        worker::console_error!("institution_sms 삭제 실패: {}", e.error);
        return err(500, "발송 자격을 지우지 못했습니다. 담당자에게 알려 주십시오.");
    }
    ok_ns(&json!({ "ok": true, "configured": false }), 200)
}

fn is_request_id(s: &str) -> bool {
    (8..=64).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

async fn result(req: &mut worker::Request, ctx: &Ctx) -> worker::Result<worker::Response> {
    let u = gate!(ctx, req);
    let request_id = trim(&crate::common::query(req, "requestId").unwrap_or_default());
    if !is_request_id(&request_id) {
        return err(400, "조회할 requestId 가 올바르지 않습니다.");
    }
    let conf = match load_conf(ctx, u.inst_id).await {
        Ok(c) => c,
        Err((st, e)) => return err(st, e),
    };
    match fetch_sms_result(&conf, &request_id).await {
        Ok(j) => {
            let list: Vec<Value> = j.get("messages").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            // String(m?.statusName) — 없으면 "undefined"
            let sn = |m: &Value| m.get("statusName").map(js::to_js_string).unwrap_or_else(|| "undefined".into());
            let sor = |m: &Value, k: &str| m.get(k).filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_default();
            ok_ns(
                &json!({
                    "ok": true,
                    "requestId": request_id,
                    "성공": list.iter().filter(|m| sn(m) == "success").count(),
                    "실패": list.iter().filter(|m| sn(m) == "fail").count(),
                    "대기": list.iter().filter(|m| { let s = sn(m); s != "success" && s != "fail" }).count(),
                    "messages": list.iter().map(|m| json!({
                        "to": sor(m, "to"), "statusName": sor(m, "statusName"),
                        "statusCode": sor(m, "statusCode"), "statusMessage": sor(m, "statusMessage"),
                    })).collect::<Vec<_>>(),
                }),
                200,
            )
        }
        Err(e) => {
            worker::console_error!("SENS 결과 조회 실패: {}", control::mask_digits(&e));
            err(502, e)
        }
    }
}

fn is_ymd(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10 && b[4] == b'-' && b[7] == b'-' && b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

async fn auto_sent(req: &mut worker::Request, ctx: &Ctx) -> worker::Result<worker::Response> {
    let u = gate!(ctx, req);
    let date = trim(&crate::common::query(req, "date").unwrap_or_default());
    if !is_ymd(&date) {
        return err(400, "date 는 YYYY-MM-DD 형식이어야 합니다.");
    }
    let d = match db_for(ctx, Some(u.inst_id as f64), Some(&u.slug)) {
        Ok(d) => d,
        Err(e) => return fail(&e),
    };
    let rows = match d.db.all("SELECT class_id, member_no, sent_at FROM auto_sent_log
          WHERE session_date = ?1 ORDER BY class_id, member_no LIMIT 2000", &[json!(date)]).await {
        Ok(r) => r,
        Err(e) => {
            worker::console_error!("auto_sent_log 조회 실패: {}", e.0);
            return err(503, "자동발송 기록을 읽지 못했습니다.");
        }
    };
    let items: Vec<Value> = rows
        .iter()
        .map(|r| json!({
            "수업ID": js::to_js_string(&r["class_id"]),
            "회원번호": js::to_js_string(&r["member_no"]),
            "상태": R::AUTO_SENT,
            "기록시각": r.get("sent_at").filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null),
        }))
        .collect();
    ok_ns(&json!({ "ok": true, "date": date, "items": items }), 200)
}

async fn test(req: &mut worker::Request, ctx: &Ctx) -> worker::Result<worker::Response> {
    let u = gate!(ctx, req);
    let conf = match load_conf(ctx, u.inst_id).await {
        Ok(c) => c,
        Err((st, e)) => return err(st, e),
    };
    let b = body!(ctx, req);
    let to = normalize_phone(b.get("받는번호"));
    if to.is_empty() {
        return err(400, "필수 항목 누락: 받는번호");
    }
    match send_sms(&conf, &[(to, TEST_MESSAGE.to_string())], "결석 안내").await {
        Ok(r) => {
            control::mark_sms_ok(ctx, u.inst_id).await;
            let mut o = Map::new();
            o.insert("ok".into(), json!(true));
            for k in ["requestId", "statusName"] {
                if let Some(v) = r.get(k) {
                    o.insert(k.into(), v.clone());
                }
            }
            ok_ns(&Value::Object(o), 200)
        }
        Err(e) => {
            control::mark_sms_error(ctx, u.inst_id, &e.message).await;
            worker::console_error!("SENS 테스트 발송 실패: {}", control::mask_digits(&e.message));
            err(502, e.message)
        }
    }
}

fn opt_key(o: &mut Map<String, Value>, k: &str, v: Option<&Value>) {
    if let Some(v) = v {
        o.insert(k.into(), v.clone());
    }
}

/// 보낸 결과 본문(키 순서: ok, 보낸수, 실패수, 발송확인불가, 제외, requestId[, error])
fn outcome(ok: bool, sent: usize, failed: usize, unknown: usize, excluded: &[Value], request_id: Option<&Value>, error: Option<String>) -> Value {
    let mut o = Map::new();
    o.insert("ok".into(), json!(ok));
    o.insert("보낸수".into(), json!(sent));
    o.insert("실패수".into(), json!(failed));
    o.insert("발송확인불가".into(), json!(unknown));
    o.insert("제외".into(), json!(excluded));
    match request_id {
        Some(v) => opt_key(&mut o, "requestId", Some(v)),
        None => {
            o.insert("requestId".into(), Value::Null);
        }
    }
    if let Some(e) = error {
        o.insert("error".into(), json!(e));
    }
    Value::Object(o)
}

fn list_of(b: &Value) -> Option<Vec<Value>> {
    b.get("messages").and_then(|v| v.as_array()).cloned()
}

async fn send(req: &mut worker::Request, ctx: &Ctx) -> worker::Result<worker::Response> {
    let u = gate!(ctx, req);
    let conf = match load_conf(ctx, u.inst_id).await {
        Ok(c) => c,
        Err((st, e)) => return err(st, e),
    };
    let b = body!(ctx, req);
    let list = match list_of(&b) {
        Some(l) if !l.is_empty() => l,
        _ => return err(400, "messages 는 비어 있지 않은 배열이어야 합니다."),
    };
    if list.len() > MAX_MESSAGES {
        return err(400, format!("한 번에 보낼 수 있는 문자는 {MAX_MESSAGES}건까지입니다(요청 {}건). 대상을 나누어 보내 주십시오.", list.len()));
    }
    struct It {
        to: String,
        content: String,
        member_no: String,
        class_id: String,
        date: String,
    }
    let nn = |m: &Value, k: &str| trim(&match m.get(k) { None | Some(Value::Null) => String::new(), Some(v) => js::to_js_string(v) });
    let mut items = vec![];
    for m in &list {
        let to = normalize_phone(m.get("to"));
        let content = trim(&crate::common::s_or(m.get("content")));
        if to.is_empty() || content.is_empty() {
            return err(400, format!("messages 항목 오류: to·content 는 필수입니다 — {}", super::pure::auto_missed::js_slice_to(&js::stringify(m), 120)));
        }
        items.push(It { to, content, member_no: nn(m, "회원번호"), class_id: nn(m, "수업ID"), date: nn(m, "날짜") });
    }
    let mut excluded: Vec<Value> = vec![];
    let mut seen = std::collections::HashSet::new();
    let mut uniq = vec![];
    for m in items {
        if !seen.insert(format!("{}\u{0}{}", m.to, m.content)) {
            excluded.push(json!({ "회원번호": if m.member_no.is_empty() { Value::Null } else { json!(m.member_no) }, "사유": "요청 안 중복(같은 번호·같은 문구)", "코드": R::DUP }));
            continue;
        }
        uniq.push(m);
    }
    let resend = b.get("resendAuto") == Some(&Value::Bool(true));
    let mut messages: Vec<&It> = uniq.iter().collect();
    if !resend && uniq.iter().any(|m| !m.member_no.is_empty() && !m.date.is_empty()) {
        let d = match db_for(ctx, Some(u.inst_id as f64), Some(&u.slug)) {
            Ok(d) => d,
            Err(e) => return fail(&e),
        };
        let mut hits = vec![false; uniq.len()];
        let r: Result<(), DbErr> = async {
            for (i, m) in uniq.iter().enumerate() {
                if m.member_no.is_empty() || m.date.is_empty() {
                    continue;
                }
                let row = if !m.class_id.is_empty() {
                    d.db.one("SELECT 1 AS x FROM auto_sent_log WHERE class_id = ?1 AND member_no = ?2 AND session_date = ?3", &[json!(m.class_id), json!(m.member_no), json!(m.date)]).await?
                } else {
                    d.db.one("SELECT 1 AS x FROM auto_sent_log WHERE member_no = ?1 AND session_date = ?2", &[json!(m.member_no), json!(m.date)]).await?
                };
                hits[i] = row.is_some();
            }
            Ok(())
        }
        .await;
        if let Err(e) = r {
            worker::console_error!("auto_sent_log 대조 실패: {}", e.0);
            return err(503, "자동발송 기록을 확인하지 못해 보내지 않았습니다. 잠시 뒤 다시 시도해 주십시오.");
        }
        messages = vec![];
        for (i, m) in uniq.iter().enumerate() {
            if hits[i] {
                excluded.push(json!({
                    "회원번호": m.member_no, "수업ID": if m.class_id.is_empty() { Value::Null } else { json!(m.class_id) }, "날짜": m.date,
                    "사유": "자동발송됨 — 이 결석 건은 자동 안내가 이미 나갔거나 발송 확인 불가 상태입니다. 다시 보내려면 '다시 보내기'(resendAuto)를 선택해 주십시오.",
                    "코드": R::AUTO_SENT,
                }));
            } else {
                messages.push(m);
            }
        }
    }
    if messages.is_empty() {
        return ok_ns(&outcome(true, 0, 0, 0, &excluded, None, None), 200);
    }
    let pairs: Vec<(String, String)> = messages.iter().map(|m| (m.to.clone(), m.content.clone())).collect();
    match send_sms(&conf, &pairs, "결석 안내").await {
        Ok(r) => {
            control::mark_sms_ok(ctx, u.inst_id).await;
            ok_ns(&outcome(true, messages.len(), 0, 0, &excluded, Some(r.get("requestId").unwrap_or(&Value::Null)), None), 200)
        }
        Err(e) => {
            control::mark_sms_error(ctx, u.inst_id, &e.message).await;
            worker::console_error!("SENS 발송 실패: {}", control::mask_digits(&e.message));
            if e.uncertain {
                let n = messages.len();
                return ok_ns(&outcome(false, 0, 0, n, &excluded, None, Some(format!("발송 여부를 확인할 수 없습니다({n}건) — 다시 보내기 전에 SENS 콘솔에서 확인해 주십시오. {}", e.message))), 502);
            }
            ok_ns(&outcome(false, 0, messages.len(), 0, &excluded, None, Some(e.message)), 502)
        }
    }
}

/// 자동발송 후보 한 건
#[derive(Clone)]
struct Cand {
    to: String,
    content: String,
    member_no: String,
    class_id: String,
    date: String,
}
impl Cand {
    fn map(&self) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("to".into(), json!(self.to));
        m.insert("content".into(), json!(self.content));
        m.insert("memberNo".into(), json!(self.member_no));
        m.insert("classId".into(), json!(self.class_id));
        m.insert("date".into(), json!(self.date));
        m
    }
    fn from_map(m: &Map<String, Value>) -> Cand {
        let s = |k: &str| m.get(k).map(js::to_js_string).unwrap_or_default();
        Cand { to: s("to"), content: s("content"), member_no: s("memberNo"), class_id: s("classId"), date: s("date") }
    }
    fn ex(&self, why: String, code: &str) -> Value {
        json!({ "회원번호": self.member_no, "수업ID": self.class_id, "날짜": self.date, "사유": why, "코드": code })
    }
}

/// finalCheck(db, cand, delayMin) — 통과 항목은 className 을 붙인 Map.
async fn final_check(db: &D1, cand: Vec<Map<String, Value>>, delay_min: &Value) -> Result<(Vec<Map<String, Value>>, Vec<Value>), DbErr> {
    let deadline = time::now_ms() - js::to_number(delay_min) * 60000.0;
    let mut order: Vec<String> = vec![];
    let mut groups: std::collections::HashMap<String, Vec<Map<String, Value>>> = Default::default();
    for m in cand {
        let c = Cand::from_map(&m);
        let key = format!("{}\u{0}{}", c.class_id, c.date);
        if !groups.contains_key(&key) {
            order.push(key.clone());
        }
        groups.entry(key).or_default().push(m);
    }
    let (mut ok, mut excluded) = (vec![], vec![]);
    for key in order {
        let (class_id, date) = key.split_once('\u{0}').unwrap();
        let rows = db
            .all(
                "SELECT e.member_no AS member_no, a.recorded_at AS recorded_at,
              e.status AS enroll_status, c.name AS class_name,
              (SELECT 1 FROM absence_notices an
                WHERE an.class_id = e.class_id AND an.member_no = e.member_no
                  AND an.session_date = a.session_date LIMIT 1) AS notice,
              (SELECT 1 FROM absence_interventions i
                WHERE i.class_id = e.class_id AND i.member_no = e.member_no
                  AND i.session_date = a.session_date AND i.deleted_at IS NULL LIMIT 1) AS iv,
              (SELECT 1 FROM auto_sent_log s
                WHERE s.class_id = e.class_id AND s.member_no = e.member_no
                  AND s.session_date = a.session_date LIMIT 1) AS sent
         FROM attendance a
         JOIN enrollments e ON e.id = a.enrollment_id
         JOIN classes c ON c.id = e.class_id
         JOIN members mb ON mb.member_no = e.member_no
        WHERE e.class_id = ?1 AND a.session_date = ?2 AND a.status = '결석'",
                &[json!(class_id), json!(date)],
            )
            .await?;
        let mut live: std::collections::HashMap<String, Value> = Default::default();
        for r in rows {
            live.insert(js::to_js_string(&r["member_no"]), r);
        }
        for m in groups.remove(&key).unwrap_or_default() {
            let c = Cand::from_map(&m);
            let Some(row) = live.get(&c.member_no) else {
                excluded.push(c.ex("지금은 결석이 아닙니다(정정되었거나 기록이 지워졌습니다)".into(), R::NOT_ABSENT));
                continue;
            };
            if row.get("enroll_status").and_then(|v| v.as_str()) != Some("active") {
                excluded.push(c.ex("수강 등록이 활성 상태가 아닙니다".into(), R::ENROLL_INACTIVE));
                continue;
            }
            let t = |k: &str| row.get(k).map(js::truthy).unwrap_or(false);
            if t("notice") { excluded.push(c.ex("결석계가 제출되었습니다".into(), R::NOTICE)); continue; }
            if t("iv") { excluded.push(c.ex("담당자가 이미 조치했습니다".into(), R::INTERVENED)); continue; }
            if t("sent") { excluded.push(c.ex("이미 자동 발송된 분입니다".into(), R::ALREADY)); continue; }
            let ra = row.get("recorded_at").filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_default();
            let tm = time::parse_ms(&ra);
            if !tm.is_finite() { excluded.push(c.ex("출석체크 시각을 읽을 수 없습니다".into(), R::BAD_TIME)); continue; }
            if tm > deadline {
                excluded.push(c.ex(format!("출석체크 후 {}분이 아직 지나지 않았습니다", js::to_js_string(delay_min)), R::TOO_EARLY));
                continue;
            }
            let mut m2 = m.clone();
            m2.insert("className".into(), row.get("class_name").cloned().unwrap_or(Value::Null));
            ok.push(m2);
        }
    }
    Ok((ok, excluded))
}

async fn read_auto_template(db: &D1) -> Option<String> {
    match db.one("SELECT tpl_absence FROM sms_policy WHERE id = 1", &[]).await {
        Ok(Some(r)) if js::truthy(&r["tpl_absence"]) => Some(js::to_js_string(&r["tpl_absence"])),
        _ => None,
    }
}

/// reserveAutoSlots — Ok((reserved, refused))
async fn reserve_auto_slots(db: &D1, list: &[Cand], today: &str, daily_max: &Value) -> Result<(Vec<Cand>, Vec<Value>), String> {
    let max = js::to_number(daily_max);
    let mut stmts = vec![];
    for m in list {
        stmts.push(
            db.stmt(
                &format!(
                    "INSERT INTO auto_sent_log (sent_date, class_id, member_no, session_date, sent_at)
     SELECT ?1, ?2, ?3, ?4, {NOW_SQL}
      WHERE (SELECT count(*) FROM auto_sent_log WHERE sent_date = ?1) < ?5
     ON CONFLICT(class_id, member_no, session_date) DO NOTHING"
                ),
                &[json!(today), json!(m.class_id), json!(m.member_no), json!(m.date), js::num(max)],
            )
            .map_err(|e| e.0)?,
        );
    }
    let results = db.batch(stmts).await.map_err(|e| e.0)?;
    if results.len() != list.len() {
        return Err("예약 결과의 개수가 맞지 않습니다.".into());
    }
    let (mut reserved, mut lost) = (vec![], vec![]);
    for (i, m) in list.iter().enumerate() {
        let ch = results[i].pointer("/meta/changes").and_then(|v| v.as_f64());
        let Some(ch) = ch.filter(|f| f.is_finite()) else { return Err("예약 결과(meta.changes)를 읽을 수 없습니다.".into()) };
        if ch == 1.0 { reserved.push(m.clone()) } else { lost.push(m.clone()) }
    }
    let mut refused = vec![];
    for m in lost {
        let exists = matches!(
            db.one("SELECT 1 AS x FROM auto_sent_log WHERE class_id = ?1 AND member_no = ?2 AND session_date = ?3", &[json!(m.class_id), json!(m.member_no), json!(m.date)]).await,
            Ok(Some(_))
        );
        refused.push(if exists {
            m.ex("이미 자동 발송된 분입니다".into(), R::ALREADY)
        } else {
            m.ex(format!("오늘 상한 {}건에 도달했습니다", js::num_str(max)), R::CAP)
        });
    }
    Ok((reserved, refused))
}

async fn release_auto_slots(db: &D1, list: &[Cand], today: &str) -> Result<(), String> {
    let mut stmts = vec![];
    for m in list {
        stmts.push(
            db.stmt(
                "DELETE FROM auto_sent_log
      WHERE class_id = ?1 AND member_no = ?2 AND session_date = ?3 AND sent_date = ?4",
                &[json!(m.class_id), json!(m.member_no), json!(m.date), json!(today)],
            )
            .map_err(|e| e.0)?,
        );
    }
    db.batch(stmts).await.map_err(|e| e.0)?;
    Ok(())
}

async fn send_auto(req: &mut worker::Request, ctx: &Ctx) -> worker::Result<worker::Response> {
    let k = match super::synckey::require_sync_key(ctx, req).await {
        Ok(k) => k,
        Err(e) => return fail(&e),
    };
    let d = match db_for(ctx, Some(k.inst_id as f64), Some(&k.slug)) {
        Ok(d) => d,
        Err(e) => return fail(&e),
    };
    let db = &d.db;
    let b = body!(ctx, req);
    let list = match list_of(&b) {
        Some(l) if !l.is_empty() => l,
        _ => return err(400, "messages 는 비어 있지 않은 배열이어야 합니다."),
    };
    if list.len() > MAX_MESSAGES {
        return err(400, format!("한 번에 보낼 수 있는 문자는 {MAX_MESSAGES}건까지입니다(요청 {}건).", list.len()));
    }
    let policy = crate::core::policy::read_policy(db).await;
    if !js::truthy(&policy["auto_on"]) {
        return err(403, "이 기관의 자동 발송 장치가 꺼져 있습니다. 관리 › 보안 › 자동 발송 장치에서 켜 주십시오.");
    }
    if in_quiet_hours(&policy["quiet_from"], &policy["quiet_to"], time::kst_hour()) {
        return err(403, format!("지금은 발송금지시간입니다({}시~{}시).", js::to_js_string(&policy["quiet_from"]), js::to_js_string(&policy["quiet_to"])));
    }
    let mut cand = vec![];
    for m in &list {
        let to = normalize_phone(m.get("to"));
        let content = trim(&crate::common::s_or(m.get("content")));
        let member_no = trim(&crate::common::s_or(m.get("회원번호")));
        let class_id = trim(&crate::common::s_or(m.get("수업ID")));
        let date = trim(&crate::common::s_or(m.get("날짜")));
        if to.is_empty() || content.is_empty() || member_no.is_empty() || class_id.is_empty() || date.is_empty() {
            return err(400, "messages 항목 오류: to·content·회원번호·수업ID·날짜 는 모두 필수입니다.");
        }
        cand.push(Cand { to, content, member_no, class_id, date });
    }
    // dedupeCandidates
    let mut seen = std::collections::HashSet::new();
    let (mut uniq, mut dups) = (vec![], vec![]);
    for m in cand {
        if !seen.insert(format!("{}|{}|{}", m.class_id, m.member_no, m.date)) {
            dups.push(m.ex("요청 안 중복".into(), R::DUP));
            continue;
        }
        uniq.push(m);
    }
    let today = time::kst_today();
    let (pre_ok, pre_ex) = rules::precheck_auto(uniq.iter().map(|c| c.map()).collect(), &today);
    let (ok, mut excluded) = match final_check(db, pre_ok, &policy["delay_min"]).await {
        Ok((fc_ok, fc_ex)) => {
            let tpl = read_auto_template(db).await;
            let (cc_ok, cc_ex) = rules::content_check(fc_ok, tpl.as_deref());
            let mut ex = pre_ex;
            ex.extend(fc_ex);
            ex.extend(cc_ex);
            (cc_ok.iter().map(Cand::from_map).collect::<Vec<_>>(), ex)
        }
        Err(e) => {
            worker::console_error!("발송 직전 확인 실패: {}", e.0);
            return err(503, "결석 이력을 확인하지 못해 이번 발송을 건너뜁니다.");
        }
    };
    excluded.extend(dups);
    if ok.is_empty() {
        return ok_ns(&outcome(true, 0, 0, 0, &excluded, None, None), 200);
    }
    let conf = match load_conf(ctx, k.inst_id).await {
        Ok(c) => c,
        Err((st, e)) => return err(st, e),
    };
    let (reserved, refused) = match reserve_auto_slots(db, &ok, &today, &policy["daily_max"]).await {
        Ok(x) => x,
        Err(e) => {
            worker::console_error!("auto_sent_log 예약 실패: {}", e);
            return err(503, "발송 예약을 기록하지 못해 이번 발송을 건너뜁니다.");
        }
    };
    excluded.extend(refused);
    if reserved.is_empty() {
        return ok_ns(&outcome(true, 0, 0, 0, &excluded, None, None), 200);
    }
    let pairs: Vec<(String, String)> = reserved.iter().map(|m| (m.to.clone(), m.content.clone())).collect();
    match send_sms(&conf, &pairs, "결석 안내").await {
        Ok(r) => {
            control::mark_sms_ok(ctx, k.inst_id).await;
            ok_ns(&outcome(true, reserved.len(), 0, 0, &excluded, Some(r.get("requestId").unwrap_or(&Value::Null)), None), 200)
        }
        Err(e) => {
            control::mark_sms_error(ctx, k.inst_id, &e.message).await;
            worker::console_error!("자동발송 실패: {}", control::mask_digits(&e.message));
            let n = reserved.len();
            if e.uncertain {
                return ok_ns(&outcome(false, 0, 0, n, &excluded, None, Some(format!("발송 여부를 확인할 수 없습니다({n}건) — 재발송하지 않습니다. {}", e.message))), 502);
            }
            let release_err = match release_auto_slots(db, &reserved, &today).await {
                Ok(()) => None,
                Err(re) => {
                    worker::console_error!("auto_sent_log 예약 해제 실패: {}", re);
                    Some(re)
                }
            };
            let mut o = outcome(false, 0, n, 0, &excluded, None, Some(e.message));
            if release_err.map(|s| !s.is_empty()).unwrap_or(false) {
                o["예약해제실패"] = json!(n);
            }
            ok_ns(&o, 502)
        }
    }
}
