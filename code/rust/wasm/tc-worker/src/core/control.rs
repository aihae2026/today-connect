//! control.js — 컨트롤 DB(도메인 → 기관 매핑·3모드 판정·관리자·초대·동기화 키·SMS 자격·감사).
use crate::args;
use crate::common::{time, Ctx, Fail, Row, Stmt, R, D1};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use wasm_bindgen::JsValue;

pub const MODE_DEV: &str = "dev";
pub const MODE_ADMIN: &str = "adm";
pub const MODE_USER: &str = "user";

fn strip_at1(v: &str) -> String { let t = v.trim().to_lowercase(); t.strip_prefix('@').map(String::from).unwrap_or(t) }

pub fn dev_domain(ctx: &Ctx) -> String { strip_at1(&ctx.var("DEV_EMAIL_DOMAIN")) }

pub fn dev_reserved_domains(ctx: &Ctx) -> Vec<String> {
    let mut out = vec![];
    let d = dev_domain(ctx);
    if !d.is_empty() { out.push(d); }
    for x in strip_at1(&ctx.var("DEV_RESERVED_DOMAINS")).split(',') {
        let y = strip_at1(x);
        if !y.is_empty() && !out.contains(&y) { out.push(y); }
    }
    out
}
pub fn is_dev_reserved_domain(ctx: &Ctx, domain: &str) -> bool { dev_reserved_domains(ctx).contains(&strip_at1(domain)) }

/// domainOf(email) — 마지막 @ 뒤(소문자). 없으면 None.
pub fn domain_of(email: &str) -> Option<String> {
    let at = email.rfind('@')?;
    Some(email[at + 1..].to_lowercase())
}

pub fn is_dev_account(ctx: &Ctx, email: &str, tid: Option<&str>) -> bool {
    let d = domain_of(email);
    let dev = dev_domain(ctx);
    if dev.is_empty() || d.as_deref() != Some(dev.as_str()) { return false; }
    let dev_tid = ctx.var("DEV_ENTRA_TENANT_ID").to_lowercase();
    !dev_tid.is_empty() && tid.unwrap_or("").to_lowercase() == dev_tid
}

const RESERVED_SLUGS: [&str; 12] = ["api", "t", "health", "assets", "static", "public", "admin", "dev", "setup", "login", "index", "favicon"];

pub fn normalize_slug(raw: &str) -> String { raw.trim().to_lowercase() }

/// validateSlug — Ok(slug) | Err(400)
pub fn validate_slug(raw: &str) -> R<String> {
    let slug = normalize_slug(raw);
    if !crate::core::db::slug_ok(&slug) {
        return Err(Fail::new(400, "기관 주소는 영문 소문자·숫자·하이픈으로 2~32자여야 하고, 하이픈으로 시작할 수 없습니다."));
    }
    if RESERVED_SLUGS.contains(&slug.as_str()) {
        return Err(Fail::new(400, format!("\"{slug}\" 는 시스템이 쓰는 주소라 기관 주소로 쓸 수 없습니다.")));
    }
    Ok(slug)
}
/// JS 에서 slug 가 문자열이 아닐 수도 있는 자리용.
pub fn validate_slug_v(raw: &Value) -> R<String> { validate_slug(&crate::common::s_or(Some(raw))) }

fn slug_used_before(sg: &str) -> String {
    format!("/{sg} 는 예전에 다른 기관이 쓰던 주소라 다시 줄 수 없습니다. 주소는 곧 그 기관 D1 바인딩의 이름(DB_{})이어서, 다시 주면 새 기관이 옛 기관의 데이터베이스에 쓰게 됩니다. 다른 주소를 쓰십시오.",
        sg.replace('-', "_").to_uppercase())
}

fn ctl(ctx: &Ctx) -> R<D1> { ctx.control() }

// ── 화면 설정 두 칸(text_size · app_ratio) ──────────────────────────────────
pub struct InstSetting {
    pub column: &'static str,
    pub choices: &'static [(&'static str, &'static str)],
    pub fallback: &'static str,
    pub say: &'static str,
    pub migration: &'static str,
    pub meanwhile: &'static str,
}
pub static TEXT_SIZE: InstSetting = InstSetting {
    column: "text_size",
    choices: &[("normal", "보통"), ("large", "크게"), ("xlarge", "아주 크게")],
    fallback: "normal", say: "글씨 크기", migration: "migrate-control-add-text-size.sql",
    meanwhile: "그때까지 강사 화면은 '보통' 으로 시작하고, 강사가 기기에서 직접 키울 수 있습니다.",
};
pub static APP_RATIO: InstSetting = InstSetting {
    column: "app_ratio",
    choices: &[("half", "화면 절반"), ("5:3", "세로로 긴 노트형"), ("4:3", "조금 넓게"), ("3:2", "중간"), ("none", "제한 없음")],
    fallback: "half", say: "화면 비율", migration: "migrate-control-app-ratio-half.sql",
    meanwhile: "그때까지 화면은 기본값(창 폭의 절반)으로 보입니다.",
};
fn settings() -> [&'static InstSetting; 2] { [&TEXT_SIZE, &APP_RATIO] }

thread_local! {
    /// 설정 칸 탐침 캐시 — 바인딩 객체 신원 키(JS WeakSet 과 같다). true 만 캐시.
    static READY: RefCell<HashMap<&'static str, js_sys::WeakMap>> = RefCell::new(HashMap::new());
    static IP_LOCK_READY: js_sys::WeakMap = js_sys::WeakMap::new();
    static IP_LOCK_ABSENT: js_sys::WeakMap = js_sys::WeakMap::new();
    static IP_POLICY_CACHE: js_sys::WeakMap = js_sys::WeakMap::new();
    static IP_POLICY_STORE: RefCell<Vec<HashMap<i64, (f64, Value)>>> = RefCell::new(vec![]);
}
fn key(db: &D1) -> js_sys::Object { JsValue::from(db.raw.clone()).into() }

impl InstSetting {
    pub fn values(&self) -> Vec<&'static str> { self.choices.iter().map(|(v, _)| *v).collect() }
    pub fn normalize(&self, raw: Option<&Value>) -> String {
        let v = match raw { None | Some(Value::Null) => String::new(), Some(x) => crate::common::js_string(x) }.trim().to_lowercase();
        if self.values().contains(&v.as_str()) { v } else { self.fallback.to_string() }
    }
    pub fn validate(&self, raw: &Value) -> R<String> {
        let shown = match raw { Value::Null => "null".to_string(), x => crate::common::js_string(x) };
        let v = match raw { Value::Null => String::new(), x => crate::common::js_string(x) }.trim().to_lowercase();
        if !self.values().contains(&v.as_str()) {
            let names: Vec<String> = self.choices.iter().map(|(v, n)| format!("{n}({v})")).collect();
            return Err(Fail::new(400, format!("{} 값이 올바르지 않습니다({}). {} 중 하나여야 합니다.", self.say, shown, names.join("·"))));
        }
        Ok(v)
    }
    pub async fn has(&self, ctx: &Ctx) -> R<bool> {
        let db = ctl(ctx)?;
        let k = key(&db);
        let hit = READY.with(|r| r.borrow_mut().entry(self.column).or_insert_with(js_sys::WeakMap::new).has(&k));
        if hit { return Ok(true); }
        if let Err(e) = db.all(&format!("SELECT {} FROM institutions LIMIT 1", self.column), &[]).await {
            if !e.no_such_column() { worker::console_error!("institutions 스키마 확인 실패({} 없이 진행합니다): {}", self.say, e.0); }
            return Ok(false);
        }
        READY.with(|r| { r.borrow_mut().entry(self.column).or_insert_with(js_sys::WeakMap::new).set(&k, &JsValue::TRUE); });
        Ok(true)
    }
    pub fn not_migrated(&self) -> Fail {
        Fail::new(409, format!("이 기능은 컨트롤 데이터베이스 이행이 아직 안 된 상태입니다. 담당 개발자에게 sql/{} 적용을 요청해 주십시오. {}", self.migration, self.meanwhile))
    }
}
pub fn normalize_text_size(v: Option<&Value>) -> String { TEXT_SIZE.normalize(v) }
pub fn normalize_app_ratio(v: Option<&Value>) -> String { APP_RATIO.normalize(v) }

const INST_COLS: &str = "id, domain, slug, name, logo_mime, status, registered_by, named_by, created_at, updated_at, row_version, entra_tenant_id";
const IP_LOCK_COLS: &str = "ip_lock, ip_allow, ip_lock_changed_at, ip_lock_changed_by";

async fn inst_cols(ctx: &Ctx, with_logo: bool) -> R<String> {
    let base = if with_logo { INST_COLS.replace("logo_mime", "logo_mime, logo_data") } else { INST_COLS.to_string() };
    let mut extra: Vec<&str> = vec![];
    for s in settings() { if s.has(ctx).await? { extra.push(s.column); } }
    if has_ip_lock_columns(ctx, None, false).await? { extra.push(IP_LOCK_COLS); }
    Ok(if extra.is_empty() { base } else { format!("{base}, {}", extra.join(", ")) })
}

pub const IP_LOCK_ABSENT_TTL_MS: f64 = 60_000.0;
pub async fn has_ip_lock_columns(ctx: &Ctx, now_ms: Option<f64>, fresh: bool) -> R<bool> {
    let now = now_ms.unwrap_or_else(time::now_ms);
    let db = ctl(ctx)?;
    let k = key(&db);
    if IP_LOCK_READY.with(|m| m.has(&k)) { return Ok(true); }
    if !fresh {
        let until = IP_LOCK_ABSENT.with(|m| m.get(&k).as_f64().unwrap_or(0.0));
        if until > now { return Ok(false); }
    }
    if let Err(e) = db.all(&format!("SELECT {IP_LOCK_COLS} FROM institutions LIMIT 1"), &[]).await {
        if e.no_such_column() { IP_LOCK_ABSENT.with(|m| { m.set(&k, &JsValue::from_f64(now + IP_LOCK_ABSENT_TTL_MS)); }); }
        else { worker::console_error!("institutions 스키마 확인 실패(접속 IP 고정 없이 진행합니다): {}", e.0); }
        return Ok(false);
    }
    IP_LOCK_ABSENT.with(|m| { m.delete(&k); });
    IP_LOCK_READY.with(|m| { m.set(&k, &JsValue::TRUE); });
    Ok(true)
}

pub const IP_POLICY_TTL_MS: f64 = 30_000.0;
/// 정책 캐시 칸 — 컨트롤 DB 바인딩 객체 신원(WeakMap)마다 한 칸(JS 판 IP_POLICY_CACHE 와 같다).
fn policy_slot(db: &D1) -> usize {
    let k = key(db);
    IP_POLICY_CACHE.with(|m| {
        if let Some(i) = m.get(&k).as_f64() { return i as usize; }
        let i = IP_POLICY_STORE.with(|s| { let mut s = s.borrow_mut(); s.push(HashMap::new()); s.len() - 1 });
        m.set(&k, &JsValue::from_f64(i as f64));
        i
    })
}
/// ipLockRowForInst — isolate 캐시 30초(JS 판과 같다). 조회 실패는 Err(던짐 → 호출자 503). 없는 기관은 캐시하지 않는다.
pub async fn ip_lock_row_for_inst(ctx: &Ctx, inst_id: i64, now_ms: Option<f64>) -> R<Option<Value>> {
    if inst_id <= 0 { return Ok(None); }
    let now = now_ms.unwrap_or_else(time::now_ms);
    let db = ctl(ctx)?;
    let slot = policy_slot(&db);
    if let Some((at, row)) = IP_POLICY_STORE.with(|s| s.borrow()[slot].get(&inst_id).cloned()) {
        if now - at < IP_POLICY_TTL_MS {
            /* 2026-11-04 status 는 캐시하지 않는다(JS 판과 같다) — IP 정책만 30초 캐시. 요청당 컨트롤 읽기 1. 실패는 Err → 503. */
            let st = db.one("SELECT status FROM institutions WHERE id = ?1 LIMIT 1", args![inst_id]).await?;
            let Some(st) = st else {
                IP_POLICY_STORE.with(|s| { s.borrow_mut()[slot].remove(&inst_id); });
                return Ok(None);
            };
            let mut row = row;
            if let Some(m) = row.as_object_mut() { m.insert("status".into(), st.v("status")); }
            return Ok(Some(row));
        }
    }
    let cols = if has_ip_lock_columns(ctx, None, false).await? { format!("id, domain, slug, status, {IP_LOCK_COLS}") } else { "id, domain, slug, status".into() };
    let row = db.one(&format!("SELECT {cols} FROM institutions WHERE id = ?1 LIMIT 1"), args![inst_id]).await?;
    let Some(row) = row else { return Ok(None) };
    IP_POLICY_STORE.with(|s| {
        let mut s = s.borrow_mut();
        s[slot].insert(inst_id, (now, row.clone()));
        if s[slot].len() > 500 { s[slot].clear(); }
    });
    Ok(Some(row))
}
/// forgetIpPolicy — 같은 isolate 의 캐시에서 그 기관을 지운다(상태·IP 고정 저장 직후).
pub fn forget_ip_policy(ctx: &Ctx, inst_id: i64) {
    if let Some(db) = ctx.d1_raw("CONTROL", false) {
        let slot = policy_slot(&db);
        IP_POLICY_STORE.with(|s| { s.borrow_mut()[slot].remove(&inst_id); });
    }
}
/// ★ 시험 전용 — 시험의 JS forgetIpPolicy 가 Rust 구현일 때 이 함수를 부른다(H 배선). 운영 경로에서는 호출되지 않는다.
/// 인자 없이 모든 바인딩·기관의 정책 캐시를 비운다.
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn __tc_test_forget_ip_policy() {
    IP_POLICY_STORE.with(|s| { for m in s.borrow_mut().iter_mut() { m.clear(); } });
}

/// saveIpLock — Ok(institution) | Err(409 IP_LOCK_NOT_MIGRATED)
pub async fn save_ip_lock(ctx: &Ctx, actor_email: &str, inst_id: i64, enabled: bool, list: &[String]) -> R<Option<Value>> {
    if inst_id <= 0 { return Err(Fail::internal(format!("saveIpLock(): 기관ID 가 올바르지 않습니다({inst_id})."))); }
    if !has_ip_lock_columns(ctx, None, true).await? {
        return Err(Fail::new(409, "이 기능은 컨트롤 데이터베이스 이행이 아직 안 된 상태입니다. 담당 개발자에게 sql/migrate-control-add-ip-lock.sql 적용을 요청해 주십시오. 그때까지 접속 IP 고정은 꺼진 상태로 동작합니다.").code("IP_LOCK_NOT_MIGRATED"));
    }
    let at = time::now_iso();
    let by = actor_email.to_lowercase();
    ctl(ctx)?.run(
        "UPDATE institutions SET ip_lock = ?1, ip_allow = ?2, ip_lock_changed_at = ?3, ip_lock_changed_by = ?4,
            updated_at = ?3, row_version = row_version + 1 WHERE id = ?5",
        args![if enabled { 1 } else { 0 }, serde_json::to_string(list).unwrap(), at, if by.is_empty() { Value::Null } else { json!(by) }, inst_id]).await?;
    forget_ip_policy(ctx, inst_id);
    let inst = get_institution_by_id(ctx, inst_id).await?;
    let tgt = inst.as_ref().filter(|i| i.t("domain")).map(|i| i.s("domain")).unwrap_or(format!("inst:{inst_id}"));
    audit(ctx, actor_email, "institution.ip-lock", Some(&tgt),
        Some(&format!("접속 IP 고정 {} · 허용 {}개", if enabled { "켜기" } else { "끄기" }, list.len()))).await;
    Ok(inst)
}

/// withInstDefaults(row)
pub fn with_inst_defaults(row: Option<Value>) -> Option<Value> {
    let mut row = row?;
    if let Some(m) = row.as_object_mut() {
        for s in settings() { let v = s.normalize(m.get(s.column)); m.insert(s.column.into(), json!(v)); }
    }
    Some(row)
}

pub async fn get_institution(ctx: &Ctx, domain: &str, with_logo: bool) -> R<Option<Value>> {
    if domain.is_empty() { return Ok(None); }
    let cols = inst_cols(ctx, with_logo).await?;
    Ok(with_inst_defaults(ctl(ctx)?.one(&format!("SELECT {cols} FROM institutions WHERE domain = ?1 LIMIT 1"), args![domain.to_lowercase()]).await?))
}
pub async fn get_institution_by_slug(ctx: &Ctx, slug: &str, with_logo: bool) -> R<Option<Value>> {
    let sg = slug.trim().to_lowercase();
    if sg.is_empty() { return Ok(None); }
    let cols = inst_cols(ctx, with_logo).await?;
    Ok(with_inst_defaults(ctl(ctx)?.one(&format!("SELECT {cols} FROM institutions WHERE slug = ?1 LIMIT 1"), args![sg]).await?))
}
pub async fn get_slug_claim(ctx: &Ctx, slug: &str) -> R<Option<Value>> {
    let sg = slug.trim().to_lowercase();
    if sg.is_empty() { return Ok(None); }
    Ok(ctl(ctx)?.one("SELECT slug, institution_id, claimed_at, claimed_by FROM institution_slugs WHERE slug = ?1 LIMIT 1", args![sg]).await?)
}
fn claim_slug_stmt(ctx: &Ctx, slug: &str, inst_id: Option<i64>, for_domain: &str, actor: &str) -> R<Stmt> {
    let by = if actor.is_empty() { Value::Null } else { json!(actor) };
    Ok(match inst_id {
        Some(id) => ctl(ctx)?.stmt("INSERT OR IGNORE INTO institution_slugs (slug, institution_id, claimed_at, claimed_by) VALUES (?1, ?2, ?3, ?4)",
            args![slug, id, time::now_iso(), by])?,
        None => ctl(ctx)?.stmt("INSERT OR IGNORE INTO institution_slugs (slug, institution_id, claimed_at, claimed_by)
     SELECT ?1, id, ?2, ?3 FROM institutions WHERE domain = ?4", args![slug, time::now_iso(), by, for_domain])?,
    })
}
pub async fn get_institution_by_id(ctx: &Ctx, id: i64) -> R<Option<Value>> {
    if id <= 0 { return Ok(None); }
    let cols = inst_cols(ctx, false).await?;
    Ok(with_inst_defaults(ctl(ctx)?.one(&format!("SELECT {cols} FROM institutions WHERE id = ?1 LIMIT 1"), args![id]).await?))
}

/// findSyncKeyOwner 결과
#[derive(Clone, Debug)]
pub struct SyncKeyOwner { pub inst_id: i64, pub slug: String, pub ip_lock: Option<Value> }
pub async fn find_sync_key_owner(ctx: &Ctx, key_hash: &str) -> R<Option<SyncKeyOwner>> {
    let ip = has_ip_lock_columns(ctx, None, false).await?;
    let ip_cols = if ip { ", i.ip_lock AS ip_lock, i.ip_allow AS ip_allow, i.domain AS domain" } else { "" };
    let row = ctl(ctx)?.one(&format!("SELECT i.id AS inst_id, i.slug AS slug, i.status AS status{ip_cols}
       FROM sync_keys k JOIN institutions i ON i.id = k.inst_id
      WHERE k.key_hash = ?1 LIMIT 1"), args![key_hash]).await?;
    let Some(row) = row else { return Ok(None) };
    if row.s("status") != "active" { return Ok(None); }
    Ok(Some(SyncKeyOwner {
        inst_id: row.n("inst_id") as i64, slug: row.s("slug").to_lowercase(),
        ip_lock: if ip { Some(json!({ "ip_lock": row.v("ip_lock"), "ip_allow": row.v("ip_allow"), "domain": row.v("domain") })) } else { None },
    }))
}
pub async fn touch_sync_key(ctx: &Ctx, key_hash: &str) -> R<()> {
    ctl(ctx)?.run("UPDATE sync_keys SET last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE key_hash = ?1", args![key_hash]).await?;
    Ok(())
}
pub async fn get_sync_key_status(ctx: &Ctx, inst_id: i64) -> R<Option<Value>> {
    Ok(ctl(ctx)?.one("SELECT created_at, created_by, last_used_at FROM sync_keys
      WHERE inst_id = ?1 ORDER BY created_at DESC LIMIT 1", args![inst_id]).await?)
}
pub async fn save_sync_key(ctx: &Ctx, inst_id: i64, key_hash: &str, created_by: &str) -> R<()> {
    let c = ctl(ctx)?;
    c.batch(vec![
        c.stmt("DELETE FROM sync_keys WHERE inst_id = ?1", args![inst_id])?,
        c.stmt("INSERT INTO sync_keys (key_hash, inst_id, created_at, created_by, last_used_at)
       VALUES (?1, ?2, ?3, ?4, NULL)", args![key_hash, inst_id, time::now_iso(), created_by])?,
    ]).await?;
    Ok(())
}
pub async fn delete_sync_key(ctx: &Ctx, inst_id: i64) -> R<()> {
    ctl(ctx)?.run("DELETE FROM sync_keys WHERE inst_id = ?1", args![inst_id]).await?;
    Ok(())
}

const SMS_COLS: &str = "inst_id, service_id, access_key, secret_key, from_number, updated_at, updated_by, last_ok_at, last_error, last_error_at";
pub async fn get_sms_conf(ctx: &Ctx, inst_id: i64) -> R<Option<Value>> {
    if inst_id <= 0 { return Ok(None); }
    Ok(ctl(ctx)?.one(&format!("SELECT {SMS_COLS} FROM institution_sms WHERE inst_id = ?1 LIMIT 1"), args![inst_id]).await?)
}
async fn sms_audit_target(ctx: &Ctx, inst_id: i64) -> String {
    match get_institution_by_id(ctx, inst_id).await {
        Ok(Some(i)) if i.t("domain") => return i.s("domain"),
        Err(e) => worker::console_error!("문자 자격 이력의 기관 조회 실패: {}", e.error),
        _ => {}
    }
    format!("inst:{inst_id}")
}
pub async fn save_sms_conf(ctx: &Ctx, inst_id: i64, service_id: &str, access_key_sealed: &str, secret_key_sealed: &str, from_number: &str, updated_by: &str) -> R<()> {
    if inst_id <= 0 { return Err(Fail::internal(format!("saveSmsConf(): 기관ID 가 올바르지 않습니다({inst_id})."))); }
    let from: String = from_number.chars().filter(|c| c.is_ascii_digit()).collect();
    let svc = service_id.trim().to_string();
    let c = ctl(ctx)?;
    c.batch(vec![
        c.stmt("DELETE FROM institution_sms WHERE inst_id = ?1", args![inst_id])?,
        c.stmt("INSERT INTO institution_sms
         (inst_id, service_id, access_key, secret_key, from_number, updated_at, updated_by,
          last_ok_at, last_error, last_error_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, NULL, NULL)",
            args![inst_id, svc, access_key_sealed, secret_key_sealed, from, time::now_iso(), if updated_by.is_empty() { Value::Null } else { json!(updated_by) }])?,
    ]).await?;
    let last4: String = { let ch: Vec<char> = from.chars().collect(); ch[ch.len().saturating_sub(4)..].iter().collect() };
    let tgt = sms_audit_target(ctx, inst_id).await;
    audit(ctx, updated_by, "sms.config.save", Some(&tgt),
        Some(&format!("문자 발송 자격 등록·교체(서비스ID {} · 발신번호 …{})", if svc.is_empty() { "미입력" } else { &svc }, if last4.is_empty() { "????" } else { &last4 }))).await;
    Ok(())
}
pub async fn delete_sms_conf(ctx: &Ctx, inst_id: i64, actor_email: &str) -> R<()> {
    if inst_id <= 0 { return Err(Fail::internal(format!("deleteSmsConf(): 기관ID 가 올바르지 않습니다({inst_id})."))); }
    ctl(ctx)?.run("DELETE FROM institution_sms WHERE inst_id = ?1", args![inst_id]).await?;
    let tgt = sms_audit_target(ctx, inst_id).await;
    audit(ctx, actor_email, "sms.config.delete", Some(&tgt), Some("문자 발송 자격 삭제 — 이 기관은 재등록 전까지 문자를 보낼 수 없다")).await;
    Ok(())
}
pub async fn mark_sms_ok(ctx: &Ctx, inst_id: i64) {
    let r = match ctl(ctx) { Ok(c) => c.run("UPDATE institution_sms
          SET last_ok_at = ?1, last_error = NULL, last_error_at = NULL
        WHERE inst_id = ?2", args![time::now_iso(), inst_id]).await.map(|_| ()).map_err(|e| e.0), Err(e) => Err(e.error) };
    if let Err(e) = r { worker::console_error!("institution_sms 성공 기록 실패: {}", e); }
}
/// maskDigits — 7자리 이상 숫자열을 가린다.
pub fn mask_digits(s: &str) -> String {
    let mut out = String::new();
    let mut run = String::new();
    for ch in s.chars() {
        if ch.is_ascii_digit() { run.push(ch); continue; }
        if run.len() >= 7 { out.push_str("**********"); } else { out.push_str(&run); }
        run.clear();
        out.push(ch);
    }
    if run.len() >= 7 { out.push_str("**********"); } else { out.push_str(&run); }
    out
}
pub async fn mark_sms_error(ctx: &Ctx, inst_id: i64, message: &str) {
    let m = mask_digits(if message.is_empty() { "알 수 없는 오류" } else { message });
    let msg: String = String::from_utf16_lossy(&m.encode_utf16().take(300).collect::<Vec<_>>());
    let r = match ctl(ctx) { Ok(c) => c.run("UPDATE institution_sms SET last_error = ?1, last_error_at = ?2 WHERE inst_id = ?3", args![msg, time::now_iso(), inst_id]).await.map(|_| ()).map_err(|e| e.0), Err(e) => Err(e.error) };
    if let Err(e) = r { worker::console_error!("institution_sms 실패 기록 실패: {}", e); }
}

pub async fn list_institutions(ctx: &Ctx) -> R<Vec<Value>> {
    let rows = ctl(ctx)?.all("SELECT id, domain, slug, name, logo_mime, status, registered_by, named_by, created_at, updated_at,
            entra_tenant_id
       FROM institutions ORDER BY created_at", &[]).await?;
    Ok(rows.into_iter().map(|mut r| { let h = r.t("logo_mime"); if let Some(m) = r.as_object_mut() { m.insert("hasLogo".into(), json!(h)); } r }).collect())
}
pub async fn is_institution_admin(ctx: &Ctx, domain: &str, email: &str) -> R<bool> {
    if domain.is_empty() || email.is_empty() { return Ok(false); }
    Ok(ctl(ctx)?.one("SELECT 1 AS ok FROM institution_admins WHERE domain = ?1 AND email = ?2 LIMIT 1", args![domain.to_lowercase(), email.to_lowercase()]).await?.is_some())
}
pub async fn list_institution_admins(ctx: &Ctx, domain: &str) -> R<Vec<Value>> {
    Ok(ctl(ctx)?.all("SELECT email, granted_by, created_at FROM institution_admins WHERE domain = ?1 ORDER BY created_at", args![domain.to_lowercase()]).await?)
}

/// audit — 실패해도 본 작업을 막지 않는다.
pub async fn audit(ctx: &Ctx, actor: &str, action: &str, target: Option<&str>, detail: Option<&str>) {
    let tg = match target { Some(t) if !t.is_empty() => json!(t), _ => Value::Null };
    let dt = match detail { Some(t) if !t.is_empty() => json!(t), _ => Value::Null };
    let r = match ctl(ctx) {
        Ok(c) => c.run("INSERT INTO control_audit (at, actor, action, target, detail) VALUES (?1, ?2, ?3, ?4, ?5)",
            args![time::now_iso(), actor, action, tg, dt]).await.map(|_| ()).map_err(|e| e.0),
        Err(e) => Err(e.error),
    };
    if let Err(e) = r { worker::console_error!("control_audit 기록 실패: {}", e); }
}

const LOGIN_AUDIT_GAP_MS: f64 = 30.0 * 60.0 * 1000.0;
/// auditLogin(env, u) — email, provider, mode, via, isDev, institution.domain 만 본다.
pub async fn audit_login(ctx: &Ctx, email: &str, provider: &str, mode: &str, via: Option<&str>, is_dev: bool, inst_domain: Option<&str>) {
    let actor = email.to_lowercase();
    if actor.is_empty() { return; }
    let provider = if provider.is_empty() { "unknown" } else { provider };
    match ctl(ctx) {
        Ok(c) => match c.all("SELECT at FROM control_audit WHERE actor = ?1 AND action = 'auth.login' AND detail LIKE ?2 ORDER BY id DESC LIMIT 1",
            args![actor, format!("제공자 {provider}%")]).await {
            Ok(rows) => {
                let last = rows.first().map(|r| r.s("at")).unwrap_or_default();
                if !last.is_empty() && time::now_ms() - time::parse_ms(&last) < LOGIN_AUDIT_GAP_MS { return; }
            }
            Err(e) => worker::console_error!("로그인 감사 중복 확인 실패: {}", e.0),
        },
        Err(e) => worker::console_error!("로그인 감사 중복 확인 실패: {}", e.error),
    }
    let parts = [
        format!("제공자 {provider}"),
        format!("등급 {}", if mode.is_empty() { "?" } else { mode }),
        match via { Some(v) if !v.is_empty() => format!("경로 {v}"), _ => format!("경로 {}", if is_dev { "dev" } else { "?" }) },
    ];
    audit(ctx, &actor, "auth.login", inst_domain.filter(|d| !d.is_empty()), Some(&parts.join(" · "))).await;
}

async fn lookup_entra_tenant(domain: &str) -> Option<String> {
    let url = format!("https://login.microsoftonline.com/{domain}/v2.0/.well-known/openid-configuration");
    let mut r = worker::Fetch::Url(url.parse().ok()?).send().await.ok()?;
    if !(200..300).contains(&r.status_code()) { return None; }
    let j: Value = r.json().await.ok()?;
    let iss = j.s("issuer");
    let tail = iss.strip_suffix("/v2.0")?;
    let id = tail.rsplit('/').next()?;
    if id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') { Some(id.to_lowercase()) } else { None }
}

fn domain_ok(d: &str) -> bool {
    // /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
    let labels: Vec<&str> = d.split('.').collect();
    if labels.len() < 2 { return false; }
    labels.iter().all(|l| {
        let b = l.as_bytes();
        !b.is_empty() && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
            && b[0] != b'-' && b[b.len() - 1] != b'-'
    })
}

pub async fn register_institution(ctx: &Ctx, actor_email: &str, domain: &Value, slug: &Value) -> R<Option<Value>> {
    let raw = crate::common::s_or(Some(domain));
    let d = strip_at1(&raw);
    if !domain_ok(&d) { return Err(Fail::new(400, format!("도메인 형식이 올바르지 않습니다: {}", match domain { Value::Null => "undefined".into(), x => crate::common::js_string(x) }))); }
    if is_dev_reserved_domain(ctx, &d) {
        return Err(Fail::new(400, format!("개발자 도메인(@{d})은 기관으로 등록할 수 없습니다(개발자와 기관 분리 운영 · 2026-09-07 결정).")));
    }
    if get_institution(ctx, &d, false).await?.is_some() { return Err(Fail::new(409, format!("이미 등록된 도메인입니다: {d}"))); }
    let mut sg: Option<String> = None;
    if !slug.is_null() && crate::common::js_string(slug).trim() != "" {
        let v = validate_slug(&crate::common::js_string(slug))?;
        if get_institution_by_slug(ctx, &v, false).await?.is_some() { return Err(Fail::new(409, format!("이미 쓰이는 주소입니다: /{v}"))); }
        if get_slug_claim(ctx, &v).await?.is_some() { return Err(Fail::new(409, slug_used_before(&v))); }
        sg = Some(v);
    }
    let entra = lookup_entra_tenant(&d).await;
    let c = ctl(ctx)?;
    let ins = c.stmt("INSERT INTO institutions (domain, slug, status, registered_by, created_at, updated_at, row_version,
                               entra_tenant_id)
     VALUES (?1, ?2, 'pending', ?3, ?4, ?4, 1, ?5)", args![d, sg, actor_email, time::now_iso(), entra])?;
    if let Some(s) = &sg {
        c.batch(vec![ins, claim_slug_stmt(ctx, s, None, &d, actor_email)?]).await?;
    } else {
        c.batch_one(ins).await?;
    }
    let detail = format!("{}{}",
        match &sg { Some(s) => format!("도메인 등록(기관명 미설정) · 주소 /{s}"), None => "도메인 등록(기관명 미설정, 주소 미부여)".into() },
        match &entra { Some(t) => format!(" · Entra 테넌트 {t}"), None => " · Entra 테넌트 없음(Google/초대 전용)".into() });
    audit(ctx, actor_email, "institution.register", Some(&d), Some(&detail)).await;
    get_institution(ctx, &d, false).await
}

impl D1 {
    /// 준비질의 하나 실행(stmt().run()).
    pub async fn batch_one(&self, s: Stmt) -> Result<Value, crate::common::DbErr> {
        let mut r = self.batch(vec![s]).await?;
        Ok(r.pop().unwrap_or(Value::Null))
    }
}

pub async fn set_institution_slug(ctx: &Ctx, actor_email: &str, domain: &str, slug: &Value) -> R<Option<Value>> {
    let d = domain.trim().to_lowercase();
    let Some(inst) = get_institution(ctx, &d, false).await? else { return Err(Fail::new(404, format!("등록되지 않은 도메인입니다: {d}"))) };
    let v = validate_slug_v(slug)?;
    if let Some(t) = get_institution_by_slug(ctx, &v, false).await? {
        if t.v("id") != inst.v("id") { return Err(Fail::new(409, format!("이미 쓰이는 주소입니다: /{v}"))); }
    }
    if let Some(p) = get_slug_claim(ctx, &v).await? {
        if p.n("institution_id") != inst.n("id") { return Err(Fail::new(409, slug_used_before(&v))); }
    }
    let c = ctl(ctx)?;
    c.batch(vec![
        c.stmt("UPDATE institutions SET slug = ?1, updated_at = ?2, row_version = row_version + 1 WHERE domain = ?3", args![v, time::now_iso(), d])?,
        claim_slug_stmt(ctx, &v, Some(inst.n("id") as i64), "", actor_email)?,
    ]).await?;
    let before = if inst.t("slug") { format!("/{}", inst.s("slug")) } else { "(없음)".into() };
    audit(ctx, actor_email, "institution.slug", Some(&d), Some(&format!("주소 {before} → /{v}"))).await;
    get_institution(ctx, &d, false).await
}

pub async fn delete_institution(ctx: &Ctx, actor_email: &str, domain: &str) -> R<Option<Value>> {
    let d = domain.trim().to_lowercase();
    let Some(inst) = get_institution(ctx, &d, false).await? else { return Err(Fail::new(404, format!("등록되지 않은 도메인입니다: {d}"))) };
    let c = ctl(ctx)?;
    let mut stmts = vec![c.stmt("DELETE FROM institution_invites WHERE domain = ?1", args![d])?];
    if inst.s("status") != "suspended" {
        stmts.push(c.stmt("UPDATE institutions SET status = 'suspended', updated_at = ?1, row_version = row_version + 1 WHERE domain = ?2", args![time::now_iso(), d])?);
    }
    c.batch(stmts).await?;
    forget_ip_policy(ctx, inst.n("id") as i64);
    audit(ctx, actor_email, "institution.suspend", Some(&d), Some(&format!(
        "기관 사용 중지({}) — 행은 남긴다(주소 /{} 재사용 금지) · 초대 명단은 해제",
        if inst.t("name") { inst.s("name") } else { "이름 없음".into() }, if inst.t("slug") { inst.s("slug") } else { "미부여".into() }))).await;
    get_institution(ctx, &d, false).await
}

pub async fn set_institution_status(ctx: &Ctx, actor_email: &str, domain: &str, status: &Value) -> R<Option<Value>> {
    let st = status.as_str().unwrap_or("");
    if !["pending", "active", "suspended"].contains(&st) || !status.is_string() {
        return Err(Fail::new(400, format!("허용되지 않은 상태값입니다: {}", match status { Value::Null => "undefined".into(), x => crate::common::js_string(x) })));
    }
    let d = domain.trim().to_lowercase();
    let Some(inst) = get_institution(ctx, &d, false).await? else { return Err(Fail::new(404, format!("등록되지 않은 도메인입니다: {d}"))) };
    ctl(ctx)?.run("UPDATE institutions SET status = ?1, updated_at = ?2, row_version = row_version + 1 WHERE domain = ?3", args![st, time::now_iso(), d]).await?;
    forget_ip_policy(ctx, inst.n("id") as i64);
    audit(ctx, actor_email, "institution.status", Some(&d), Some(&format!("{} → {st}", inst.s("status")))).await;
    get_institution(ctx, &d, false).await
}

const LOGO_MIMES: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/svg+xml"];
const LOGO_MAX_B64: usize = 260_000;
/// validateLogo — Ok((mime, data)) | Err(문구)
pub fn validate_logo(mime: &Value, data: &Value) -> Result<(Value, Value), String> {
    if !crate::common::truthy(mime) && !crate::common::truthy(data) { return Ok((Value::Null, Value::Null)); }
    let m = mime.as_str().unwrap_or("");
    if !mime.is_string() || !LOGO_MIMES.contains(&m) {
        return Err(format!("지원하지 않는 이미지 형식입니다({}). PNG·JPG·WebP·SVG 만 됩니다.", match mime { Value::Null => "undefined".into(), x => crate::common::js_string(x) }));
    }
    let raw = crate::common::s_or(Some(data));
    let b64 = strip_data_url(&raw);
    if b64.is_empty() { return Err("이미지 데이터가 비어 있습니다.".into()); }
    if b64.len() > LOGO_MAX_B64 {
        return Err(format!("이미지가 너무 큽니다(약 {}KB). 200KB 이하로 줄여 주십시오.", (b64.len() as f64 / 1365.0).round() as i64));
    }
    if !b64_ok(&b64) { return Err("이미지 데이터 형식이 올바르지 않습니다.".into()); }
    Ok((json!(m), json!(b64)))
}
fn strip_data_url(s: &str) -> String {
    // /^data:[^;]+;base64,/
    if let Some(rest) = s.strip_prefix("data:") {
        if let Some(i) = rest.find(';') {
            if i > 0 && rest[i..].starts_with(";base64,") { return rest[i + 8..].to_string(); }
        }
    }
    s.to_string()
}
fn b64_ok(s: &str) -> bool {
    // /^[A-Za-z0-9+/]+={0,2}$/
    let body = s.trim_end_matches('=');
    let pad = s.len() - body.len();
    pad <= 2 && !body.is_empty() && body.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/')
}

pub async fn setup_institution(ctx: &Ctx, actor_email: &str, domain: &str, name: &Value, logo_mime: &Value, logo_data: &Value) -> R<Option<Value>> {
    let d = domain.trim().to_lowercase();
    let Some(inst) = get_institution(ctx, &d, false).await? else { return Err(Fail::new(403, format!("등록되지 않은 도메인입니다({d}). 개발자에게 기관 등록을 요청하십시오."))) };
    if inst.s("status") == "suspended" { return Err(Fail::new(403, "사용이 중지된 기관입니다.")); }
    if inst.t("name") { return Err(Fail::new(409, format!("이미 \"{}\" 으로 설정된 기관입니다. 기관명 변경은 관리자 화면에서 하십시오.", inst.s("name")))); }
    let nm = crate::common::s_or(Some(name)).trim().to_string();
    let n = nm.encode_utf16().count();
    if n < 2 || n > 60 { return Err(Fail::new(400, "기관명은 2자 이상 60자 이하로 입력해 주십시오.")); }
    let (mime, data) = validate_logo(logo_mime, logo_data).map_err(|e| Fail::new(400, e))?;
    let t = time::now_iso();
    let c = ctl(ctx)?;
    c.batch(vec![
        c.stmt("UPDATE institutions SET name = ?1, logo_mime = ?2, logo_data = ?3, status = 'active',
              named_by = ?4, updated_at = ?5, row_version = row_version + 1
         WHERE domain = ?6 AND name IS NULL", args![nm, mime, data, actor_email, t, d])?,
        c.stmt("INSERT INTO institution_admins (domain, email, granted_by, created_at)
       VALUES (?1, ?2, 'first-login', ?3)
       ON CONFLICT(domain, email) DO NOTHING", args![d, actor_email.to_lowercase(), t])?,
    ]).await?;
    audit(ctx, actor_email, "institution.setup", Some(&d), Some(&format!("기관명 \"{nm}\" 설정 · 최초 관리자 등록"))).await;
    get_institution(ctx, &d, false).await
}

/// updateInstitution — 본문 객체에서 name·logoMime·logoData·clearLogo·textSize·appRatio 를 읽는다(키가 없으면 손대지 않음).
pub async fn update_institution(ctx: &Ctx, actor_email: &str, domain: &str, body: &Map<String, Value>) -> R<Option<Value>> {
    let d = domain.trim().to_lowercase();
    let Some(inst) = get_institution(ctx, &d, false).await? else { return Err(Fail::new(404, format!("등록되지 않은 도메인입니다: {d}"))) };
    let mut sets: Vec<String> = vec![];
    let mut binds: Vec<Value> = vec![];
    let mut i = 1;
    let name = body.get("name");
    if let Some(name) = name {
        let nm = crate::common::s_or(Some(name)).trim().to_string();
        let n = nm.encode_utf16().count();
        if n < 2 || n > 60 { return Err(Fail::new(400, "기관명은 2자 이상 60자 이하로 입력해 주십시오.")); }
        sets.push(format!("name = ?{i}")); i += 1; binds.push(json!(nm));
    }
    if body.get("clearLogo").map(crate::common::truthy).unwrap_or(false) {
        sets.push("logo_mime = NULL".into()); sets.push("logo_data = NULL".into());
    } else if let Some(ld) = body.get("logoData") {
        let (m, dt) = validate_logo(body.get("logoMime").unwrap_or(&Value::Null), ld).map_err(|e| Fail::new(400, e))?;
        sets.push(format!("logo_mime = ?{i}")); i += 1;
        sets.push(format!("logo_data = ?{i}")); i += 1;
        binds.push(m); binds.push(dt);
    }
    let mut changes: Vec<String> = vec![];
    for (k, setting, label) in [("textSize", &TEXT_SIZE, "글씨 크기 기본값"), ("appRatio", &APP_RATIO, "화면 비율")] {
        let Some(given) = body.get(k) else { continue };
        let v = setting.validate(given)?;
        if !setting.has(ctx).await? { return Err(setting.not_migrated()); }
        sets.push(format!("{} = ?{i}", setting.column)); i += 1; binds.push(json!(v));
        let before = if inst.t(setting.column) { inst.s(setting.column) } else { setting.fallback.to_string() };
        changes.push(format!("{label} {before} → {v}"));
    }
    if sets.is_empty() { return Err(Fail::new(400, "바꿀 내용이 없습니다.")); }
    sets.push(format!("updated_at = ?{i}")); i += 1; sets.push("row_version = row_version + 1".into());
    binds.push(json!(time::now_iso()));
    binds.push(json!(d));
    ctl(ctx)?.run(&format!("UPDATE institutions SET {} WHERE domain = ?{i}", sets.join(", ")), &binds).await?;
    let mut parts: Vec<String> = vec![];
    if let Some(n) = name { parts.push(format!("기관명 → \"{}\"", crate::common::js_string(n))); }
    parts.extend(changes);
    let detail = parts.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" · ");
    audit(ctx, actor_email, "institution.update", Some(&d), Some(if detail.is_empty() { "로고 변경" } else { &detail })).await;
    get_institution(ctx, &d, false).await
}

pub async fn grant_admin(ctx: &Ctx, actor_email: &str, domain: &str, email: &Value) -> R<()> {
    let d = domain.trim().to_lowercase();
    let e = crate::common::s_or(Some(email)).trim().to_lowercase();
    if domain_of(&e).as_deref() != Some(d.as_str()) {
        return Err(Fail::new(400, format!("이 기관의 도메인(@{d}) 계정만 관리자로 지정할 수 있습니다.")));
    }
    if is_dev_reserved_domain(ctx, &d) {
        return Err(Fail::new(400, format!("@{d} 는 개발자 도메인이라 기관 관리자를 지정할 수 없습니다. 그 기관에 사람을 붙여야 한다면 기관 도메인이 아닌 주소를 관리자로 초대하십시오.")));
    }
    ctl(ctx)?.run("INSERT INTO institution_admins (domain, email, granted_by, created_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(domain, email) DO NOTHING", args![d, e, actor_email, time::now_iso()]).await?;
    audit(ctx, actor_email, "admin.grant", Some(&d), Some(&format!("관리자 추가: {e}"))).await;
    Ok(())
}
pub async fn revoke_admin(ctx: &Ctx, actor_email: &str, domain: &str, email: &str) -> R<()> {
    let d = domain.trim().to_lowercase();
    let e = email.trim().to_lowercase();
    if e == actor_email.to_lowercase() { return Err(Fail::new(400, "자기 자신의 관리자 권한은 해제할 수 없습니다.")); }
    let rest = list_institution_admins(ctx, &d).await?;
    if rest.len() <= 1 { return Err(Fail::new(400, "마지막 관리자는 해제할 수 없습니다.")); }
    ctl(ctx)?.run("DELETE FROM institution_admins WHERE domain = ?1 AND email = ?2", args![d, e]).await?;
    audit(ctx, actor_email, "admin.revoke", Some(&d), Some(&format!("관리자 해제: {e}"))).await;
    Ok(())
}

fn email_ok(e: &str) -> bool {
    // /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if e.chars().any(|c| c.is_whitespace()) { return false; }
    let parts: Vec<&str> = e.split('@').collect();
    if parts.len() != 2 || parts[0].is_empty() { return false; }
    let d = parts[1];
    match d.rfind('.') { Some(i) => i > 0 && i < d.len() - 1, None => false }
}

pub async fn get_invite(ctx: &Ctx, email: &str) -> R<Option<Value>> {
    if email.is_empty() { return Ok(None); }
    Ok(ctl(ctx)?.one("SELECT id, domain, email, role, invited_by, created_at, accepted_at FROM institution_invites WHERE email = ?1 LIMIT 1", args![email.to_lowercase()]).await?)
}
pub async fn list_admin_invites(ctx: &Ctx, domain: &str) -> R<Vec<Value>> {
    Ok(ctl(ctx)?.all("SELECT email, invited_by, created_at, accepted_at FROM institution_invites WHERE domain = ?1 AND role = 'adm' ORDER BY created_at", args![domain.to_lowercase()]).await?)
}
pub async fn list_invites(ctx: &Ctx, domain: &str) -> R<Vec<Value>> {
    Ok(ctl(ctx)?.all("SELECT email, role, invited_by, created_at, accepted_at
       FROM institution_invites WHERE domain = ?1 ORDER BY created_at", args![domain.to_lowercase()]).await?)
}
pub async fn invite_member(ctx: &Ctx, actor_email: &str, domain: &str, email: &Value, role: &str) -> R<()> {
    let d = domain.trim().to_lowercase();
    let e = crate::common::s_or(Some(email)).trim().to_lowercase();
    if !email_ok(&e) { return Err(Fail::new(400, format!("이메일 주소 형식이 올바르지 않습니다: {}", match email { Value::Null => "undefined".into(), x => crate::common::js_string(x) }))); }
    if !["user", "adm"].contains(&role) { return Err(Fail::new(400, format!("허용되지 않은 역할입니다: {role}"))); }
    let ed = domain_of(&e).unwrap_or_default();
    if is_dev_reserved_domain(ctx, &ed) { return Err(Fail::new(400, format!("개발자 도메인(@{ed}) 계정은 기관 사용자로 추가할 수 없습니다."))); }
    if ed == d { return Err(Fail::new(400, format!("@{d} 계정은 따로 추가하지 않아도 됩니다 — 로그인하면 자동으로 이 기관에 들어옵니다."))); }
    if let Some(own) = get_institution(ctx, &ed, false).await? {
        return Err(Fail::new(409, format!("@{ed} 는 이미 다른 기관(\"{}\")의 도메인입니다. 그 기관 소속으로 로그인해야 합니다.", if own.t("name") { own.s("name") } else { ed.clone() })));
    }
    if let Some(dup) = get_invite(ctx, &e).await? {
        if dup.s("domain") != d {
            if let Some(h) = get_institution(ctx, &dup.s("domain"), false).await? {
                if h.s("status") != "suspended" { return Err(Fail::new(409, format!("{e} 는 이미 다른 기관에 추가돼 있습니다. 한 사람은 한 기관에만 속할 수 있습니다."))); }
            }
        }
    }
    ctl(ctx)?.run("INSERT INTO institution_invites (domain, email, role, invited_by, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(email) DO UPDATE SET
       domain      = excluded.domain,
       role        = excluded.role,
       invited_by  = excluded.invited_by,
       accepted_at = CASE WHEN institution_invites.domain = excluded.domain
                          THEN institution_invites.accepted_at ELSE NULL END", args![d, e, role, actor_email, time::now_iso()]).await?;
    audit(ctx, actor_email, "member.invite", Some(&d), Some(&format!("{} 추가: {e}", if role == "adm" { "관리자" } else { "사용자" }))).await;
    Ok(())
}
pub async fn remove_invite(ctx: &Ctx, actor_email: &str, domain: &str, email: &str) -> R<()> {
    let d = domain.trim().to_lowercase();
    let e = email.trim().to_lowercase();
    let inv = get_invite(ctx, &e).await?;
    if inv.as_ref().map(|i| i.s("domain") != d).unwrap_or(true) { return Err(Fail::new(404, format!("이 기관에 추가된 계정이 아닙니다: {e}"))); }
    ctl(ctx)?.run("DELETE FROM institution_invites WHERE email = ?1 AND domain = ?2", args![e, d]).await?;
    audit(ctx, actor_email, "member.remove", Some(&d), Some(&format!("추가 해제: {e}"))).await;
    Ok(())
}
async fn mark_invite_accepted(ctx: &Ctx, email: &str) {
    let r = match ctl(ctx) { Ok(c) => c.run("UPDATE institution_invites SET accepted_at = ?1 WHERE email = ?2 AND accepted_at IS NULL", args![time::now_iso(), email.to_lowercase()]).await.map(|_| ()).map_err(|e| e.0), Err(e) => Err(e.error) };
    if let Err(e) = r { worker::console_error!("초대 수락 시각 기록 실패: {}", e); }
}

/// resolveAccess() 성공 결과.
#[derive(Clone, Debug)]
pub struct Access { pub mode: String, pub institution: Option<Value>, pub needs_setup: bool, pub is_dev: bool, pub via: Option<String> }

/// resolveAccess(env, user)
pub async fn resolve_access(ctx: &Ctx, email: &str, provider: &str, tid: Option<&str>) -> R<Access> {
    let email = email.to_lowercase();
    let Some(domain) = domain_of(&email) else { return Err(Fail::new(403, "이메일 주소를 확인할 수 없는 계정입니다.")) };
    let dev = dev_domain(ctx);
    if !dev.is_empty() && domain == dev {
        if provider != "ms" { return Err(Fail::new(403, "개발자 계정은 Microsoft 로만 들어올 수 있습니다. 로고를 눌러 개발자 로그인을 쓰십시오.")); }
        if !is_dev_account(ctx, &email, tid) { return Err(Fail::new(403, format!("개발자 테넌트에서 발급된 토큰이 아닙니다(tid {}).", tid.filter(|t| !t.is_empty()).unwrap_or("없음")))); }
        return Ok(Access { mode: MODE_DEV.into(), institution: None, needs_setup: false, is_dev: true, via: None });
    }
    let inst = get_institution(ctx, &domain, false).await?;
    let Some(inst) = inst else {
        if let Some(invite) = get_invite(ctx, &email).await? {
            let Some(host) = get_institution(ctx, &invite.s("domain"), false).await? else {
                return Err(Fail::new(403, "추가된 기관이 더 이상 존재하지 않습니다. 관리자에게 문의하십시오."));
            };
            if host.s("status") == "suspended" {
                return Err(Fail::new(403, format!("사용이 중지된 기관입니다({}).", if host.t("name") { host.s("name") } else { host.s("domain") })));
            }
            if !host.t("name") {
                if invite.s("role") == "adm" { return Ok(Access { mode: MODE_ADMIN.into(), institution: Some(host), needs_setup: true, is_dev: false, via: Some("invite".into()) }); }
                return Err(Fail::new(403, "이 기관은 아직 준비 중입니다. 기관 관리자가 먼저 기관 등록을 마쳐야 합니다."));
            }
            mark_invite_accepted(ctx, &email).await;
            return Ok(Access { mode: if invite.s("role") == "adm" { MODE_ADMIN.into() } else { MODE_USER.into() }, institution: Some(host), needs_setup: false, is_dev: false, via: Some("invite".into()) });
        }
        return Err(Fail::new(403, format!("등록되지 않은 계정입니다({email}).\n· 기관 메일 주소(@{domain})를 쓰신다면 — 아직 등록되지 않은 기관입니다. 도메인 등록을 먼저 요청하십시오.\n· 개인 메일 주소라면 — 기관 관리자에게 이 주소를 추가해 달라고 요청하십시오.")));
    };
    if inst.s("status") == "suspended" {
        return Err(Fail::new(403, format!("사용이 중지된 기관입니다({}).", if inst.t("name") { inst.s("name") } else { domain.clone() })));
    }
    if provider == "ms" {
        let Some(tid) = tid.filter(|t| !t.is_empty()) else { return Err(Fail::new(403, "토큰에 조직 정보가 없습니다. 다시 로그인해 주십시오.")) };
        let want = inst.s("entra_tenant_id").to_lowercase();
        if !want.is_empty() && want != tid.to_lowercase() {
            return Err(Fail::new(403, format!("이 계정의 Microsoft 조직이 기관({})에 등록된 조직과 다릅니다. 기관 관리자에게 문의하십시오.", if inst.t("name") { inst.s("name") } else { domain.clone() })));
        }
        if want.is_empty() {
            ctl(ctx)?.run("UPDATE institutions SET entra_tenant_id = ?1, updated_at = ?2 WHERE id = ?3 AND entra_tenant_id IS NULL",
                args![tid.to_lowercase(), time::now_iso(), inst.v("id")]).await?;
            audit(ctx, &email, "institution.bind-tenant", Some(&domain), Some(&format!("Entra 테넌트 {tid} 자동 바인딩(첫 Microsoft 로그인)"))).await;
        }
    }
    if !inst.t("name") {
        let designated = list_institution_admins(ctx, &domain).await?;
        let invites = list_admin_invites(ctx, &domain).await?;
        let any = !designated.is_empty() || !invites.is_empty();
        let mine = designated.iter().chain(invites.iter()).any(|a| a.s("email") == email);
        if any && !mine {
            let who: Vec<String> = designated.iter().chain(invites.iter()).map(|a| crate::common::js_string(&a.v("email"))).collect();
            return Err(Fail::new(403, format!("이 기관은 아직 등록이 끝나지 않았습니다.\n기관 관리자로 지정된 분({})이 먼저 기관명을 정해야 합니다.", who.join(", "))));
        }
        return Ok(Access { mode: MODE_ADMIN.into(), institution: Some(inst), needs_setup: true, is_dev: false, via: None });
    }
    let invite = get_invite(ctx, &email).await?;
    let admin = is_institution_admin(ctx, &domain, &email).await?
        || invite.as_ref().map(|i| i.s("domain") == domain && i.s("role") == "adm").unwrap_or(false);
    Ok(Access { mode: if admin { MODE_ADMIN.into() } else { MODE_USER.into() }, institution: Some(inst), needs_setup: false, is_dev: false, via: Some("domain".into()) })
}

/// publicInstitution(inst) — 로그인 뒤 응답에 싣는 기관 모양.
pub fn public_institution(inst: Option<&Value>) -> Value {
    let Some(inst) = inst else { return Value::Null };
    let mut m = Map::new();
    if let Some(d) = inst.g("domain") { m.insert("domain".into(), d.clone()); }
    m.insert("slug".into(), json!(inst.so("slug")));
    m.insert("name".into(), json!(inst.so("name")));
    if let Some(s) = inst.g("status") { m.insert("status".into(), s.clone()); }
    m.insert("hasLogo".into(), json!(inst.t("logo_mime")));
    m.insert("logoMime".into(), json!(inst.so("logo_mime")));
    m.insert("textSize".into(), json!(normalize_text_size(inst.g("text_size"))));
    m.insert("appRatio".into(), json!(normalize_app_ratio(inst.g("app_ratio"))));
    Value::Object(m)
}
