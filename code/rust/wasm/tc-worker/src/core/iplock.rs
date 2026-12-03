//! iplock.js — 접속 IP 고정(2026-10-14). 판정 규칙·예외는 JS 판 머리말.
use crate::common::{Ctx, Fail, Row};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;

pub const IP_NOT_ALLOWED: &str = "IP_NOT_ALLOWED";
pub const IP_LOCK_MSG: &str = "이 기관은 등록된 WiFi 에서만 쓸 수 있습니다 — 기관 관리자에게 문의해 주십시오.";
pub const IP_ALLOW_MAX: usize = 32;
fn min_prefix(v: u8) -> u32 { if v == 4 { 16 } else { 32 } }

#[derive(Clone, Debug, PartialEq)]
pub struct Ip { pub v: u8, pub bytes: Vec<u8> }

fn parse_v4(s: &str) -> Option<Vec<u8>> {
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() != 4 { return None; }
    let mut out = vec![];
    for p in parts {
        if p.is_empty() || p.len() > 3 || !p.bytes().all(|c| c.is_ascii_digit()) { return None; }
        let n: u32 = p.parse().ok()?;
        if n > 255 || (p.len() > 1 && p.starts_with('0')) { return None; }
        out.push(n as u8);
    }
    Some(out)
}

fn parse_v6(s0: &str) -> Option<Vec<u8>> {
    if s0.is_empty() || s0.len() > 45 || !s0.chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.') { return None; }
    let mut s = s0.to_string();
    let mut tail4 = None;
    let last_colon = s.rfind(':').map(|i| i as isize).unwrap_or(-1);
    if s.contains('.') {
        let t = parse_v4(&s[(last_colon + 1) as usize..])?;
        tail4 = Some(t);
        s = format!("{}0:0", &s[..(last_colon + 1) as usize]);
    }
    let dbl: Vec<&str> = s.split("::").collect();
    if dbl.len() > 2 { return None; }
    let part = |x: &str| -> Vec<String> { if x.is_empty() { vec![] } else { x.split(':').map(String::from).collect() } };
    let head = part(dbl[0]);
    let tail = if dbl.len() == 2 { part(dbl[1]) } else { vec![] };
    let groups = head.len() + tail.len();
    if if dbl.len() == 1 { groups != 8 } else { groups > 7 } { return None; }
    let mut all = head.clone();
    for _ in 0..(8 - groups) { all.push("0".into()); }
    all.extend(tail);
    let mut out = vec![0u8; 16];
    for i in 0..8 {
        let g = &all[i];
        if g.is_empty() || g.len() > 4 || !g.chars().all(|c| c.is_ascii_hexdigit()) { return None; }
        let v = u16::from_str_radix(g, 16).ok()?;
        out[i * 2] = (v >> 8) as u8; out[i * 2 + 1] = (v & 255) as u8;
    }
    if let Some(t) = tail4 { out[12..16].copy_from_slice(&t); }
    Some(out)
}

pub fn parse_ip(raw: &str) -> Option<Ip> {
    let s = raw.trim();
    if s.is_empty() || s.contains('%') { return None; }
    if let Some(b) = parse_v4(s) { return Some(Ip { v: 4, bytes: b }); }
    let v6 = parse_v6(s)?;
    let mapped = v6[..10].iter().all(|x| *x == 0) && v6[10] == 255 && v6[11] == 255;
    if mapped { return Some(Ip { v: 4, bytes: v6[12..].to_vec() }); }
    Some(Ip { v: 6, bytes: v6 })
}

fn mask_bits(bytes: &[u8], prefix: u32) -> Vec<u8> {
    bytes.iter().enumerate().map(|(i, b)| {
        let keep = (prefix as i64 - i as i64 * 8).clamp(0, 8) as u32;
        let m: u8 = if keep == 8 { 255 } else { ((0xffu32 << (8 - keep)) & 255) as u8 };
        b & m
    }).collect()
}

fn v6_text(bytes: &[u8]) -> String {
    let g: Vec<String> = (0..8).map(|i| format!("{:x}", ((bytes[i * 2] as u16) << 8) | bytes[i * 2 + 1] as u16)).collect();
    let (mut best, mut best_len) = (-1i32, 0usize);
    let mut i = 0;
    while i < 8 {
        if g[i] != "0" { i += 1; continue; }
        let mut j = i; while j < 8 && g[j] == "0" { j += 1; }
        if j - i > best_len && j - i >= 2 { best = i as i32; best_len = j - i; }
        i = j;
    }
    if best < 0 { return g.join(":"); }
    let b = best as usize;
    format!("{}::{}", g[..b].join(":"), g[b + best_len..].join(":"))
}

pub fn ip_text(p: &Ip) -> String {
    if p.v == 4 { p.bytes.iter().map(|b| b.to_string()).collect::<Vec<_>>().join(".") } else { v6_text(&p.bytes) }
}

#[derive(Clone, Debug)]
pub struct Entry { pub v: u8, pub bytes: Vec<u8>, pub prefix: u32, pub text: String }

pub fn parse_entry(raw: &str) -> Option<Entry> {
    let s = raw.trim();
    if s.is_empty() { return None; }
    let (addr, pre) = match s.find('/') { Some(i) => (&s[..i], Some(&s[i + 1..])), None => (s, None) };
    if addr.is_empty() || addr.chars().any(|c| c.is_whitespace()) { return None; }
    if let Some(p) = pre { if p.is_empty() || p.len() > 3 || !p.bytes().all(|c| c.is_ascii_digit()) { return None; } }
    let ip = parse_ip(addr)?;
    let full = if ip.v == 4 { 32 } else { 128 };
    if pre.is_some() && ip.v == 4 && addr.contains(':') { return None; }
    let prefix: u32 = match pre { None => full, Some(p) => p.parse().ok()? };
    if prefix > full { return None; }
    let bytes = mask_bits(&ip.bytes, prefix);
    let base = ip_text(&Ip { v: ip.v, bytes: bytes.clone() });
    let text = if prefix == full { base } else { format!("{base}/{prefix}") };
    Some(Entry { v: ip.v, bytes, prefix, text })
}

pub fn ip_in_list(ip: Option<&str>, list: &[String]) -> bool {
    let Some(p) = ip.and_then(parse_ip) else { return false };
    for raw in list {
        let Some(e) = parse_entry(raw) else { continue };
        if e.v != p.v { continue; }
        if mask_bits(&p.bytes, e.prefix) == e.bytes { return true; }
    }
    false
}

/// normalizeAllowList(input) — Ok(목록) | Err(Fail{400, code})
pub fn normalize_allow_list(input: &Value) -> Result<Vec<String>, Fail> {
    let items: Vec<String> = match input {
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { crate::common::js_string(x) }).collect(),
        Value::Null => vec![],
        other => crate::common::js_string(other).split(|c: char| c.is_whitespace() || c == ',').map(String::from).collect(),
    };
    let mut out: Vec<String> = vec![];
    for raw in items {
        let s = raw.trim();
        if s.is_empty() { continue; }
        let Some(e) = parse_entry(s) else {
            let cut: String = s.encode_utf16().take(60).collect::<Vec<_>>().pipe(|u| String::from_utf16_lossy(&u));
            return Err(Fail::new(400, format!("주소 형식이 아닙니다: \"{cut}\" — 예) 203.0.113.7 · 203.0.113.0/24 · 2001:db8:1:2::/64")).code("IP_ALLOW_INVALID"));
        };
        if e.prefix < min_prefix(e.v) {
            return Err(Fail::new(400, format!("너무 넓은 대역입니다({}). IPv4 는 /16 이상, IPv6 는 /32 이상만 등록할 수 있습니다.", e.text)).code("IP_ALLOW_TOO_WIDE"));
        }
        if !out.contains(&e.text) { out.push(e.text); }
    }
    if out.len() > IP_ALLOW_MAX {
        return Err(Fail::new(400, format!("허용 주소는 {IP_ALLOW_MAX}개까지 등록할 수 있습니다.")).code("IP_ALLOW_TOO_MANY"));
    }
    Ok(out)
}
trait Pipe: Sized { fn pipe<T>(self, f: impl FnOnce(Self) -> T) -> T { f(self) } }
impl<T> Pipe for T {}

pub fn suggest_entry(ip: Option<&str>) -> Option<String> {
    let p = ip.and_then(parse_ip)?;
    if p.v == 4 { return Some(ip_text(&p)); }
    Some(format!("{}/64", ip_text(&Ip { v: 6, bytes: mask_bits(&p.bytes, 64) })))
}

pub fn mask_ip(ip: Option<&str>) -> String {
    let Some(s) = ip.filter(|s| !s.is_empty()) else { return "없음".into() };
    let Some(p) = parse_ip(s) else { return "형식오류".into() };
    if p.v == 4 { return format!("{}.{}.{}.*", p.bytes[0], p.bytes[1], p.bytes[2]); }
    let g: Vec<String> = (0..3).map(|i| format!("{:x}", ((p.bytes[i * 2] as u16) << 8) | p.bytes[i * 2 + 1] as u16)).collect();
    format!("{}::*", g.join(":"))
}

/// clientIp — CF-Connecting-IP 만. 없을 때만 IP_LOCK_DEV_FALLBACK_IP.
pub fn client_ip(ctx: &Ctx, req: &worker::Request) -> Option<String> {
    let h = crate::common::header(req, "cf-connecting-ip");
    if !h.trim().is_empty() { return Some(h.trim().to_string()); }
    let dev = ctx.var("IP_LOCK_DEV_FALLBACK_IP").trim().to_string();
    if dev.is_empty() { None } else { Some(dev) }
}

pub fn parse_allow_column(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::Array(a)) => a.iter().map(crate::common::js_string).collect(),
        None | Some(Value::Null) => vec![],
        Some(Value::String(s)) if s.is_empty() => vec![],
        Some(x) => match serde_json::from_str::<Value>(&crate::common::js_string(x)) {
            Ok(Value::Array(a)) => a.iter().map(crate::common::js_string).collect(),
            _ => vec![],
        },
    }
}

#[derive(Clone, Debug)]
pub struct Policy { pub on: bool, pub allow: Vec<String>, pub available: bool, pub changed_at: Option<String>, pub changed_by: Option<String> }

pub fn policy_from_row(row: Option<&Value>) -> Policy {
    let off = Policy { on: false, allow: vec![], available: false, changed_at: None, changed_by: None };
    let Some(row) = row else { return off };
    match row.g("ip_lock") { None | Some(Value::Null) => return off, _ => {} }
    Policy {
        on: row.n("ip_lock") == 1.0,
        allow: parse_allow_column(row.g("ip_allow")),
        available: true,
        changed_at: row.so("ip_lock_changed_at"),
        changed_by: row.so("ip_lock_changed_by"),
    }
}

pub fn blocked_result() -> Fail { Fail::new(403, IP_LOCK_MSG).code(IP_NOT_ALLOWED) }

/// blockedResponse()
pub fn blocked_response() -> worker::Result<worker::Response> {
    let body = json!({ "ok": false, "code": IP_NOT_ALLOWED, "error": IP_LOCK_MSG }).to_string();
    let h = worker::Headers::new();
    h.set("content-type", "application/json; charset=UTF-8")?;
    h.set("cache-control", "no-store")?;
    Ok(worker::Response::ok(body)?.with_status(403).with_headers(h))
}

pub const PUBLIC_AUDIT_CAP: u32 = 30;
thread_local! {
    static AUDIT_AT: RefCell<HashMap<String, f64>> = RefCell::new(HashMap::new());
    static PUBLIC_AUDIT: RefCell<(f64, u32)> = RefCell::new((0.0, 0));
}
pub fn public_audit_budget(now: f64) -> bool {
    PUBLIC_AUDIT.with(|p| {
        let mut p = p.borrow_mut();
        if now - p.0 >= 600_000.0 { p.0 = now; p.1 = 0; }
        if p.1 >= PUBLIC_AUDIT_CAP { return false; }
        p.1 += 1;
        true
    })
}
pub fn should_audit_block(key: &str, now: f64) -> bool {
    AUDIT_AT.with(|m| {
        let mut m = m.borrow_mut();
        let last = *m.get(key).unwrap_or(&0.0);
        if now - last < 600_000.0 { return false; }
        m.insert(key.to_string(), now);
        if m.len() > 2000 { m.clear(); }
        true
    })
}

/// isIpExempt(env, u) — 관리자·개발자·예약 도메인.
pub fn is_ip_exempt(ctx: &Ctx, is_dev: bool, mode: &str, email: &str) -> bool {
    if is_dev || mode == crate::core::control::MODE_DEV || mode == crate::core::control::MODE_ADMIN { return true; }
    match crate::core::control::domain_of(&email.to_lowercase()) {
        Some(d) => crate::core::control::is_dev_reserved_domain(ctx, &d),
        None => false,
    }
}

/// ipGate — 통과면 None, 막히면 Some(blockedResult) (+ ctx.blocked 표시 · 감사 1줄).
pub async fn ip_gate(ctx: &Ctx, req: &worker::Request, row: &Value, kind: &str, actor: &str, target: &str) -> Option<Fail> {
    let policy = policy_from_row(Some(row));
    if !policy.on { return None; }
    let ip = client_ip(ctx, req);
    if ip_in_list(ip.as_deref(), &policy.allow) { return None; }
    ctx.blocked.set(true);
    let masked = mask_ip(ip.as_deref());
    let tgt = if !target.is_empty() { target.to_string() } else if row.t("domain") { row.s("domain") } else if row.t("slug") { row.s("slug") } else { "null".into() };
    let unauth = kind == "public";
    let key = if unauth { format!("{tgt}|{kind}") } else { format!("{tgt}|{kind}|{masked}") };
    let now = crate::common::time::now_ms();
    if should_audit_block(&key, now) && (!unauth || public_audit_budget(now)) {
        let detail = format!("접속 IP 고정 — 등록되지 않은 주소에서 거절 · 경로 {kind} · IP {masked}{}",
            if unauth { " (공개 경로 — 이 기관의 10분 내 첫 차단만 기록)" } else { "" });
        let tgt_opt = if target.is_empty() && !row.t("domain") && !row.t("slug") { None } else { Some(tgt.as_str()) };
        crate::core::control::audit(ctx, if actor.is_empty() { kind } else { actor }, "iplock.block", tgt_opt, Some(&detail)).await;
    }
    Some(blocked_result())
}
