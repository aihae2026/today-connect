// ═══════════════════════════════════════════════════════════════════════════
// 기관별 접속 IP 고정(허용 목록) — 2026-10-14 · v49
//
// 무엇: 기관(예: /yh)이 **선택으로** 켜면, 그 기관의 데이터를 만지는 요청은 허용 목록의 공인 IP
//   (= 기관 WiFi) 에서 온 것만 통과한다. 기본은 꺼짐(ip_lock=0) — 켜지 않은 기관은 동작 변화 0.
//
// 누가 막히나 / 누가 예외인가 (PM 확정 사양)
//   막힘  일반 담당자(SSO 로그인 user 등급) · 강사 코드 접속(출입증 포함) · 원본 PC·동기화 프로그램(동기화 키)
//         · 로그인 전 공개 경로 중 "오늘의 수업 목록" 과 "강사 코드 → 출입증" 두 곳
//   예외  기관 관리자(adm) — 어디서든 들어와 IP 가 바뀌면 직접 새 IP 를 등록해 푼다
//         운영자 — 개발자 모드(dev) · 개발자 예약 도메인 계정(DEV_RESERVED_DOMAINS)
//   안 막음  로그인 전 기관 머리글(/api/public/:slug/institution · /logo) — 관리자가 밖에서 로그인 화면을
//            열 수 있어야 하므로. 기관 이름·로고는 이미 공개 값이다.
//
// 어디서 판정하나 — 자격증명이 해석되는 **자리마다 한 번**(새 미들웨어로 토큰을 두 번 검증하지 않는다):
//   auth.js requireUser   (SSO 세션 → resolveAccess 가 이미 읽은 기관 행의 ip_* 칸을 쓴다 · 추가 D1 읽기 0)
//   auth.js requireActor  (강사 출입증 → ipPolicyForInst · isolate 캐시 30초)
//   synckey.js requireSyncKey (동기화 키 → findSyncKeyOwner 의 JOIN 에 ip_* 칸을 얹는다 · 추가 읽기 0)
//   tenant.js tenantFromSlug({gate}) (공개 수업 목록·강사 코드 세션 → 이미 읽은 기관 행)
//   index.js /api/auth/naver-login (resolveAccess 를 직접 부르는 유일한 로그인 경로)
// 막힌 요청은 markBlocked(request) 로 표시하고, index.js 의 미들웨어가 라우트가 무슨 모양으로 오류를
// 내든 응답을 **403 {ok:false, code:"IP_NOT_ALLOWED", error}** 하나로 고정한다(프런트·PC 가 code 로 가른다).
//
// IP 판정
//   · CF-Connecting-IP 만 믿는다(X-Forwarded-For 는 위조 가능). 헤더가 없거나 형식이 틀리면 **막는다**.
//     단 로컬 개발(wrangler dev)에서 헤더가 없을 때는 env.IP_LOCK_DEV_FALLBACK_IP(.dev.vars 에만 둔다)를
//     그 요청의 IP 로 본다 — 운영 wrangler.toml 에는 두지 않는다.
//   · IPv4 단일 주소 · IPv4 CIDR · IPv6 단일 · IPv6 CIDR. IPv6 는 기기마다(프라이버시 주소) 뒷 64비트가
//     바뀌므로 화면은 /64 를 제안한다. IPv4-mapped IPv6(::ffff:a.b.c.d)는 IPv4 로 접는다.
//   · 너무 넓은 대역(IPv4 /16 미만 · IPv6 /32 미만)은 저장을 거절한다 — 사실상 "끔" 이 되는 실수를 막는다.
//
// 기록: 차단은 control_audit 'iplock.block' 에 남긴다(기존 감사 관례). IP 는 **뒤를 가린** 모양만 적는다
//   (IPv4 → 203.0.113.* · IPv6 → 앞 48비트::*). 같은 (기관·경로·가린 IP) 는 isolate 당 10분에 1번만 적는다
//   (PC 가 막혀 재시도하는 동안 D1 쓰기가 불어나지 않게 — 무료 한도).
//   ★ 2026-10-14 D10 — 인증 없는 공개 경로('public' — 공개 수업 목록·강사 코드 입력 전)는 출발지 IP 를 바꿔 가며 부르면
//   (가린 IP 가 키라) 줄이 계속 늘어 컨트롤 D1 쓰기를 키울 수 있었다. 공개 경로는 (기관·경로) 단위 10분 1줄로 묶고,
//   가린 IP 는 그 한 줄에만 적는다. 그리고 isolate 당 10분에 공개 경로 감사 총량 상한(PUBLIC_AUDIT_CAP)을 둔다.
// ═══════════════════════════════════════════════════════════════════════════

import { audit, MODE, isDevReservedDomain, domainOf } from "./control.js";

export const IP_NOT_ALLOWED = "IP_NOT_ALLOWED";
/** 막힌 사람이 보는 문구. 프런트(deploy/index.html IP_LOCK_MSG)·PC 화면과 같은 뜻이어야 한다. */
export const IP_LOCK_MSG = "이 기관은 등록된 WiFi 에서만 쓸 수 있습니다 — 기관 관리자에게 문의해 주십시오.";

export const IP_ALLOW_MAX = 32;
const MIN_PREFIX = { 4: 16, 6: 32 };

// ── 주소 해석 ──────────────────────────────────────────────────────────────

function parseV4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const b = m.slice(1).map(Number);
  if (b.some((n, i) => n > 255 || (m[i + 1].length > 1 && m[i + 1][0] === "0"))) return null;
  return Uint8Array.from(b);
}

function parseV6(s) {
  if (!/^[0-9a-f:.]+$/i.test(s) || s.length > 45) return null;
  let tail4 = null;
  const lastColon = s.lastIndexOf(":");
  if (s.includes(".")) {
    tail4 = parseV4(s.slice(lastColon + 1));
    if (!tail4) return null;
    s = s.slice(0, lastColon + 1) + "0:0";          /* 자리만 잡아 두고 뒤에서 덮는다 */
  }
  const dbl = s.split("::");
  if (dbl.length > 2) return null;
  const part = (x) => (x === "" ? [] : x.split(":"));
  const head = part(dbl[0]);
  const tail = dbl.length === 2 ? part(dbl[1]) : [];
  const groups = head.length + tail.length;
  if (dbl.length === 1 ? groups !== 8 : groups > 7) return null;
  const all = [...head, ...Array(8 - groups).fill("0"), ...tail];
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/i.test(all[i])) return null;
    const v = parseInt(all[i], 16);
    out[i * 2] = v >> 8; out[i * 2 + 1] = v & 255;
  }
  if (tail4) out.set(tail4, 12);
  return out;
}

/** "1.2.3.4" | "2001:db8::1" → {v, bytes} · IPv4-mapped IPv6 는 v4 로 접는다. 틀리면 null. */
export function parseIp(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s.includes("%")) return null;           /* 영역 ID(fe80::1%eth0)는 받지 않는다 */
  const v4 = parseV4(s);
  if (v4) return { v: 4, bytes: v4 };
  const v6 = parseV6(s);
  if (!v6) return null;
  const mapped = v6.slice(0, 10).every((x) => x === 0) && v6[10] === 255 && v6[11] === 255;
  if (mapped) return { v: 4, bytes: v6.slice(12) };
  return { v: 6, bytes: v6 };
}

function maskBits(bytes, prefix) {
  const out = Uint8Array.from(bytes);
  for (let i = 0; i < out.length; i++) {
    const keep = Math.max(0, Math.min(8, prefix - i * 8));
    out[i] &= keep === 8 ? 255 : (0xff << (8 - keep)) & 255;
  }
  return out;
}

function v6Text(bytes) {
  const g = [];
  for (let i = 0; i < 8; i++) g.push(((bytes[i * 2] << 8) | bytes[i * 2 + 1]).toString(16));
  /* 가장 긴 0 묶음(2개 이상)을 :: 로 — RFC 5952 */
  let best = -1, bestLen = 0;
  for (let i = 0; i < 8;) {
    if (g[i] !== "0") { i++; continue; }
    let j = i; while (j < 8 && g[j] === "0") j++;
    if (j - i > bestLen && j - i >= 2) { best = i; bestLen = j - i; }
    i = j;
  }
  if (best < 0) return g.join(":");
  return g.slice(0, best).join(":") + "::" + g.slice(best + bestLen).join(":");
}

export function ipText(p) {
  return p.v === 4 ? Array.from(p.bytes).join(".") : v6Text(p.bytes);
}

/** 허용 목록 한 줄 → {v, bytes(망 주소), prefix, text(정규형)} | null */
export function parseEntry(raw) {
  const s = String(raw ?? "").trim();
  const m = /^([^/\s]+)(?:\/(\d{1,3}))?$/.exec(s);
  if (!m) return null;
  const ip = parseIp(m[1]);
  if (!ip) return null;
  const full = ip.v === 4 ? 32 : 128;
  /* ::ffff:a.b.c.d/120 같은 mapped CIDR 은 받지 않는다 — 접은 뒤 비트 수가 어긋난다 */
  if (m[2] !== undefined && ip.v === 4 && m[1].includes(":")) return null;
  const prefix = m[2] === undefined ? full : Number(m[2]);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > full) return null;
  const bytes = maskBits(ip.bytes, prefix);
  const base = ipText({ v: ip.v, bytes });
  return { v: ip.v, bytes, prefix, text: prefix === full ? base : `${base}/${prefix}` };
}

/** ip(문자열)가 목록(정규형 문자열 배열) 중 하나에 드는가. 해석 못 하는 ip 는 false(=막힘). */
export function ipInList(ip, list) {
  const p = typeof ip === "string" ? parseIp(ip) : ip;
  if (!p) return false;
  for (const raw of list || []) {
    const e = parseEntry(raw);
    if (!e || e.v !== p.v) continue;
    const a = maskBits(p.bytes, e.prefix);
    if (a.every((x, i) => x === e.bytes[i])) return true;
  }
  return false;
}

/**
 * 저장용 엄격 검사 — 배열 또는 줄바꿈·쉼표로 구분된 문자열.
 * @returns {{ok:true, list:string[]}} | {{ok:false, status:400, code, error}}
 */
export function normalizeAllowList(input) {
  const items = Array.isArray(input) ? input : String(input ?? "").split(/[\s,]+/);
  const out = [];
  for (const raw of items) {
    const s = String(raw ?? "").trim();
    if (!s) continue;
    const e = parseEntry(s);
    if (!e) return { ok: false, status: 400, code: "IP_ALLOW_INVALID", error: `주소 형식이 아닙니다: "${s.slice(0, 60)}" — 예) 203.0.113.7 · 203.0.113.0/24 · 2001:db8:1:2::/64` };
    if (e.prefix < MIN_PREFIX[e.v]) {
      return { ok: false, status: 400, code: "IP_ALLOW_TOO_WIDE",
        error: `너무 넓은 대역입니다(${e.text}). IPv4 는 /${MIN_PREFIX[4]} 이상, IPv6 는 /${MIN_PREFIX[6]} 이상만 등록할 수 있습니다.` };
    }
    if (!out.includes(e.text)) out.push(e.text);
  }
  if (out.length > IP_ALLOW_MAX) {
    return { ok: false, status: 400, code: "IP_ALLOW_TOO_MANY", error: `허용 주소는 ${IP_ALLOW_MAX}개까지 등록할 수 있습니다.` };
  }
  return { ok: true, list: out };
}

/** 지금 주소 → 등록 제안. IPv4 는 그 주소 하나, IPv6 는 /64(같은 WiFi 의 기기들이 공유하는 앞 64비트). */
export function suggestEntry(ip) {
  const p = typeof ip === "string" ? parseIp(ip) : ip;
  if (!p) return null;
  if (p.v === 4) return ipText(p);
  return `${ipText({ v: 6, bytes: maskBits(p.bytes, 64) })}/64`;
}

/** 기록용 — 뒤를 가린 IP. IPv4 → a.b.c.* · IPv6 → 앞 48비트::* . 해석 못 하면 "형식오류"/"없음". */
export function maskIp(ip) {
  if (ip == null || ip === "") return "없음";
  const p = parseIp(ip);
  if (!p) return "형식오류";
  if (p.v === 4) return `${p.bytes[0]}.${p.bytes[1]}.${p.bytes[2]}.*`;
  const g = [];
  for (let i = 0; i < 3; i++) g.push(((p.bytes[i * 2] << 8) | p.bytes[i * 2 + 1]).toString(16));
  return `${g.join(":")}::*`;
}

// ── 요청 · 정책 ────────────────────────────────────────────────────────────

/** 요청의 공인 IP. CF-Connecting-IP 만 본다. 로컬 개발 대체값은 헤더가 **없을 때만**. */
export function clientIp(request, env) {
  const h = request?.headers?.get?.("cf-connecting-ip");
  if (h && String(h).trim()) return String(h).trim();
  const dev = String(env?.IP_LOCK_DEV_FALLBACK_IP || "").trim();
  return dev || null;
}

/** 저장된 ip_allow(TEXT JSON) → 배열. 깨진 값은 빈 배열(켜져 있으면 = 전부 막힘, 안전 쪽). */
export function parseAllowColumn(text) {
  if (Array.isArray(text)) return text.map(String);
  if (text == null || text === "") return [];
  try {
    const v = JSON.parse(String(text));
    return Array.isArray(v) ? v.map(String) : [];
  } catch { return []; }
}

/** 기관 행(또는 {ip_lock, ip_allow}) → 정책. 칸이 없는 행(이행 전) = 꺼짐. */
export function policyFromRow(row) {
  if (!row || row.ip_lock === undefined || row.ip_lock === null) return { on: false, allow: [], available: false };
  return {
    on: Number(row.ip_lock) === 1,
    allow: parseAllowColumn(row.ip_allow),
    available: true,
    changedAt: row.ip_lock_changed_at || null,
    changedBy: row.ip_lock_changed_by || null,
  };
}

/** 정책 + 요청 → 통과인가. 꺼져 있으면 언제나 통과. */
export function ipAllowedBy(policy, ip) {
  if (!policy || !policy.on) return true;
  return ipInList(ip, policy.allow);
}

// ── 막힌 요청 표시 · 응답 ─────────────────────────────────────────────────

const BLOCKED = new WeakSet();
export const markBlocked = (request) => { if (request && typeof request === "object") BLOCKED.add(request); };
export const isBlocked = (request) => !!request && typeof request === "object" && BLOCKED.has(request);

export const blockedResult = () => ({ ok: false, status: 403, code: IP_NOT_ALLOWED, error: IP_LOCK_MSG });

export function blockedResponse() {
  return new Response(JSON.stringify({ ok: false, code: IP_NOT_ALLOWED, error: IP_LOCK_MSG }), {
    status: 403,
    headers: { "content-type": "application/json; charset=UTF-8", "cache-control": "no-store" },
  });
}

const auditAt = new Map();
export const PUBLIC_AUDIT_CAP = 30;            /* isolate 당 10분에 공개 경로 차단 감사 최대 줄 수 */
const publicAudit = { start: 0, n: 0 };
/** 공개(무인증) 경로 감사 총량 — 10분 창에 PUBLIC_AUDIT_CAP 줄까지 true. */
export function publicAuditBudget(nowMs = Date.now()) {
  if (nowMs - publicAudit.start >= 10 * 60_000) { publicAudit.start = nowMs; publicAudit.n = 0; }
  if (publicAudit.n >= PUBLIC_AUDIT_CAP) return false;
  publicAudit.n++;
  return true;
}
/** 같은 (기관·경로·가린 IP) 는 isolate 당 10분에 한 번만 true. */
export function shouldAuditBlock(key, nowMs = Date.now()) {
  const last = auditAt.get(key) || 0;
  if (nowMs - last < 10 * 60_000) return false;
  auditAt.set(key, nowMs);
  if (auditAt.size > 2000) auditAt.clear();
  return true;
}

// ── 관문 ───────────────────────────────────────────────────────────────────

/** 이 주체는 IP 고정의 예외인가 — 기관 관리자 · 개발자 모드 · 개발자 예약 도메인 계정. */
export function isIpExempt(env, u) {
  if (!u) return false;
  if (u.isDev || u.mode === MODE.DEV || u.mode === MODE.ADMIN) return true;
  const d = domainOf(String(u.email || "").toLowerCase());
  return !!d && isDevReservedDomain(env, d);
}

/**
 * 한 요청을 기관 정책에 비춘다. 통과면 null, 막히면 blockedResult() (+ 요청 표시 · 감사 1줄).
 * @param row     기관 행(ip_lock·ip_allow 칸 포함 가능). 칸이 없으면 꺼짐.
 * @param kind    'user' | 'tch' | 'pc' | 'public' | 'naver' — 기록용 경로 이름
 * @param actor   감사 행위자(이메일 · 'pc:<slug>' · '강사코드:…')
 * @param target  감사 대상(기관 도메인 또는 슬러그)
 */
export async function ipGate(env, request, { row, kind, actor, target }) {
  const policy = policyFromRow(row);
  if (!policy.on) return null;
  const ip = clientIp(request, env);
  if (ipInList(ip, policy.allow)) return null;
  markBlocked(request);
  const masked = maskIp(ip);
  const tgt = target || row?.domain || row?.slug || null;
  /* D10 — 무인증 공개 경로는 IP 를 키에서 뺀다((기관·경로) 10분 1줄) + 총량 상한. 인증된 경로는 그대로 (기관·경로·가린 IP). */
  const unauth = kind === "public";
  const key = unauth ? `${tgt}|${kind}` : `${tgt}|${kind}|${masked}`;
  if (shouldAuditBlock(key) && (!unauth || publicAuditBudget())) {
    await audit(env, actor || kind, "iplock.block", tgt,
      `접속 IP 고정 — 등록되지 않은 주소에서 거절 · 경로 ${kind} · IP ${masked}` + (unauth ? " (공개 경로 — 이 기관의 10분 내 첫 차단만 기록)" : ""));
  }
  return blockedResult();
}
