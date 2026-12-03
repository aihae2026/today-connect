/*
 * 접속 IP 고정(2026-10-14 · v49) — iplock.js · iplock-routes.js · auth.js/synckey.js/tenant.js 관문.
 *
 *   1. 순수 판정(IPv4·IPv6·CIDR·mapped·형식 오류·너무 넓은 대역·정규화)
 *   2. 기본 꺼짐 — 기존 동작 변화 0 · 다른 기관 무관
 *   3. 칸 없는 컨트롤 DB(이행 전) = 꺼짐 · 저장 409
 *   4. 관리자 API — 지금 IP · 제안 · 잠금 방지(빈 목록 거절 · 지금 WiFi 경고) · 관리자만
 *   5. 켜짐 — 담당자 허용/차단 · 헤더 없음/형식 오류 = 막힘 · 관리자 예외 · 운영자(예약 도메인) 예외 · 개발자 예외
 *   6. IPv6 /64
 *   7. 강사 코드 — 공개 수업 목록·코드 세션은 인증 전에 · 출입증은 인증 후 · 기관 머리글은 열림
 *   8. 원본 PC(동기화 키) — /api/pc/* · /api/export/* · last_used_at 안 건드림
 *   9. 응답 모양(403 code · CORS) · 감사(가린 IP · 10분 1회) · 네이버 로그인
 *  10. D1 읽기 — SSO 경로는 켜도 컨트롤 읽기 수가 늘지 않는다
 *
 * 실행: cd backend-base/worker && node test/iplock-test.mjs
 */
import { harness, setup, read } from "./pcsync-helpers.mjs";
import { makeD1 } from "./d1-shim.mjs";
import {
  parseIp, parseEntry, ipInList, normalizeAllowList, suggestEntry, maskIp, clientIp, policyFromRow,
  isIpExempt, IP_NOT_ALLOWED,
} from "../src/iplock.js";
import { MODE } from "../src/control.js";

const { ok, section, done } = harness();

// ── 1 ─────────────────────────────────────────────────────────────────────
section("1. 순수 판정");
ok("IPv4 해석", parseIp("203.0.113.7")?.v === 4);
ok("IPv4 앞자리 0 은 거절(8진수 오해)", parseIp("203.0.113.07") === null);
ok("IPv4 범위 밖 거절", parseIp("256.1.1.1") === null);
ok("IPv6 압축형 해석", parseIp("2001:db8::1")?.v === 6);
ok("IPv6 전체형 해석", parseIp("2001:0db8:0000:0000:0000:0000:0000:0001")?.v === 6);
ok("IPv6 :: 두 번은 거절", parseIp("2001::db8::1") === null);
ok("영역 ID 는 거절", parseIp("fe80::1%eth0") === null);
ok("IPv4-mapped IPv6 → IPv4 로 접는다", parseIp("::ffff:203.0.113.7")?.v === 4);
ok("쓰레기 거절", parseIp("hello") === null && parseIp("") === null && parseIp(null) === null);
ok("단일 IPv4 일치", ipInList("203.0.113.7", ["203.0.113.7"]));
ok("단일 IPv4 불일치", !ipInList("203.0.113.8", ["203.0.113.7"]));
ok("IPv4 /24 일치", ipInList("203.0.113.200", ["203.0.113.0/24"]));
ok("IPv4 /24 밖", !ipInList("203.0.114.1", ["203.0.113.0/24"]));
ok("mapped 주소도 IPv4 목록에 맞는다", ipInList("::ffff:203.0.113.7", ["203.0.113.7"]));
ok("IPv6 /64 일치", ipInList("2001:db8:1:2:aaaa:bbbb:cccc:dddd", ["2001:db8:1:2::/64"]));
ok("IPv6 /64 밖", !ipInList("2001:db8:1:3::1", ["2001:db8:1:2::/64"]));
ok("IPv4 는 IPv6 항목에 맞지 않는다", !ipInList("203.0.113.7", ["::/32".replace("::", "2001:db8::")]));
ok("해석 못 하는 주소는 언제나 불일치(=막힘)", !ipInList(null, ["203.0.113.7"]) && !ipInList("x", ["203.0.113.0/24"]));
ok("CIDR 정규화 — 호스트 비트 지움", parseEntry("203.0.113.77/24")?.text === "203.0.113.0/24");
ok("IPv6 정규화 — 소문자·압축", parseEntry("2001:0DB8:0001:0002:0:0:0:0/64")?.text === "2001:db8:1:2::/64");
ok("/32 는 단일 주소로 적는다", parseEntry("203.0.113.7/32")?.text === "203.0.113.7");
let n = normalizeAllowList(["203.0.113.7", " 203.0.113.7 ", "2001:db8:1:2::9/64", ""]);
ok("목록 정규화·중복 제거·빈 줄 무시", n.ok && JSON.stringify(n.list) === JSON.stringify(["203.0.113.7", "2001:db8:1:2::/64"]), JSON.stringify(n));
n = normalizeAllowList("203.0.113.7\n198.51.100.0/24");
ok("문자열(줄바꿈) 도 받는다", n.ok && n.list.length === 2);
ok("형식 오류는 400 IP_ALLOW_INVALID", normalizeAllowList(["203.0.113"]).code === "IP_ALLOW_INVALID");
ok("너무 넓은 IPv4(/8) 는 거절", normalizeAllowList(["10.0.0.0/8"]).code === "IP_ALLOW_TOO_WIDE");
ok("0.0.0.0/0 거절", normalizeAllowList(["0.0.0.0/0"]).code === "IP_ALLOW_TOO_WIDE");
ok("너무 넓은 IPv6(/16) 는 거절", normalizeAllowList(["2001::/16"]).code === "IP_ALLOW_TOO_WIDE");
ok("33개는 거절", normalizeAllowList(Array.from({ length: 33 }, (_, i) => `198.51.100.${i}`)).code === "IP_ALLOW_TOO_MANY");
ok("제안 — IPv4 는 그 주소", suggestEntry("203.0.113.7") === "203.0.113.7");
ok("제안 — IPv6 는 /64", suggestEntry("2001:db8:1:2:aaaa:bbbb:cccc:dddd") === "2001:db8:1:2::/64");
ok("기록용 가림 — IPv4", maskIp("203.0.113.7") === "203.0.113.*");
ok("기록용 가림 — IPv6 앞 48비트", maskIp("2001:db8:1:2::9") === "2001:db8:1::*");
ok("기록용 — 없음/형식오류", maskIp(null) === "없음" && maskIp("zz") === "형식오류");
ok("칸 없는 행 = 꺼짐", policyFromRow({ id: 1 }).on === false && policyFromRow({ id: 1 }).available === false);
ok("깨진 JSON = 빈 목록(켜져 있으면 전부 막힘)", JSON.stringify(policyFromRow({ ip_lock: 1, ip_allow: "{" }).allow) === "[]");
const rq = (h) => new Request("https://x/api", { headers: h });
ok("CF-Connecting-IP 만 믿는다(X-Forwarded-For 무시)", clientIp(rq({ "X-Forwarded-For": "203.0.113.7" }), {}) === null);
ok("로컬 개발 대체 IP 는 헤더가 없을 때만", clientIp(rq({}), { IP_LOCK_DEV_FALLBACK_IP: "127.0.0.1" }) === "127.0.0.1"
   && clientIp(rq({ "CF-Connecting-IP": "203.0.113.9" }), { IP_LOCK_DEV_FALLBACK_IP: "127.0.0.1" }) === "203.0.113.9");
ok("예외 — 관리자·개발자", isIpExempt({}, { mode: MODE.ADMIN }) && isIpExempt({}, { isDev: true }) && !isIpExempt({}, { mode: MODE.USER, email: "a@b.or.kr" }));
ok("예외 — 예약 도메인 운영자", isIpExempt({ DEV_RESERVED_DOMAINS: "ops.example.com" }, { mode: MODE.USER, email: "x@ops.example.com" }));

// ── 공용 무대 ─────────────────────────────────────────────────────────────
const S = await setup();
const { env, app, insts, call } = S;
env.DEV_RESERVED_DOMAINS = "ops-reserved.example.com";
const { issueSessionToken, issueClassPass } = await import("../src/auth.js");
const { inviteMember } = await import("../src/control.js");

const WIFI = "203.0.113.7", OTHER = "198.51.100.23";
const userTok = await issueSessionToken(env, { email: "staff@sample-test.or.kr", name: "담당", provider: "test" });
const demoUserTok = await issueSessionToken(env, { email: "staff@demo-test.or.kr", name: "담당", provider: "test" });
/* 예약 도메인 계정은 지금 화면으로는 기관에 넣을 수 없다(inviteMember 가 거절) — 개발자 모드 계정은 기관이 아예 없어
   관문에 닿지도 않는다. 이 시험은 규칙 전에 들어간 초대 행 같은 **예외 경로가 남아 있어도** 운영자는 막히지 않는지 본다. */
ok("시험 전제 — 화면 경로로는 예약 도메인을 넣을 수 없다", (await inviteMember(env, "adm@sample-test.or.kr", "sample-test.or.kr", "ops@ops-reserved.example.com", "user")).ok === false);
env.CONTROL._raw.prepare("INSERT INTO institution_invites (domain, email, role, invited_by) VALUES ('sample-test.or.kr','ops@ops-reserved.example.com','user','legacy')").run();
const opsTok = await issueSessionToken(env, { email: "ops@ops-reserved.example.com", name: "운영", provider: "test" });
await S.seed("sample", { classes: [{ id: "c1", name: "수업1" }] });
insts.sample.db._raw.prepare("INSERT INTO instructor_codes (class_id, code, exp) VALUES ('c1', '135790', NULL)").run();
const passTok = await issueClassPass(env, { instId: insts.sample.id, slug: "sample", classId: "c1", className: "수업1", tch: "강사", by: "", code: "135790" });

async function req(method, url, { tok, ip, body, headers = {} } = {}) {
  const h = { ...headers };
  if (tok) h.Authorization = "Bearer " + tok;
  if (ip !== undefined && ip !== null) h["CF-Connecting-IP"] = ip;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await app.request(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  let json = null; try { json = await res.json(); } catch { /* */ }
  return { status: res.status, json, headers: res.headers };
}
const pcReq = (url, ip, slug = "sample") => call("GET", url, { auth: "pc:" + slug, headers: ip ? { "CF-Connecting-IP": ip } : {} });
const auditRows = () => env.CONTROL._raw.prepare("SELECT actor, action, target, detail FROM control_audit WHERE action = 'iplock.block' ORDER BY id").all();

// ── 2 ─────────────────────────────────────────────────────────────────────
section("2. 기본 꺼짐 — 지금 동작 그대로");
let r = await req("GET", "/api/classes", { tok: userTok, ip: OTHER });
ok("담당자 어디서나 200", r.status === 200, JSON.stringify(r.json));
r = await req("GET", "/api/classes", { tok: userTok });
ok("헤더가 없어도 200(꺼짐이면 IP 를 보지 않는다)", r.status === 200);
r = await req("GET", "/api/public/sample/classes", { ip: OTHER });
ok("공개 수업 목록 200", r.status === 200);
r = await pcReq("/api/export/attendance-keys", OTHER);
ok("동기화 키 경로 200", r.status === 200, JSON.stringify(r.json));
ok("새 기관 행은 ip_lock=0", env.CONTROL._raw.prepare("SELECT ip_lock FROM institutions WHERE id = ?").get(insts.sample.id).ip_lock === 0);

// ── 3 ─────────────────────────────────────────────────────────────────────
section("3. 칸 없는 컨트롤 DB(이행 전) = 꺼짐 · 저장 409");
{
  const oldSql = read("../../sql/schema-control.sql").replace(/,\s*-- ★ 2026-10-14 — 기관별 접속 IP 고정[\s\S]*?ip_lock_changed_by\s+TEXT NULL\n\);/, "\n);");
  ok("시험 전제 — 옛 스키마에 ip_lock 칸 없음", !/^\s*ip_lock\s+INTEGER/m.test(oldSql) && /pc_mode_changed_at/.test(oldSql));
  const S2 = await setup();
  const ctl2 = makeD1(oldSql);
  /* setup() 이 정본으로 만든 기관 행을 옛 스키마 DB 로 옮긴다(공통 칸만) */
  const cols = "id, domain, slug, name, status, registered_by, named_by, created_at, updated_at, row_version, entra_tenant_id, text_size, app_ratio, data_mode, pc_install_id, pc_mode_changed_at";
  for (const row of S2.env.CONTROL._raw.prepare(`SELECT ${cols} FROM institutions`).all()) {
    ctl2._raw.prepare(`INSERT INTO institutions (${cols}) VALUES (${cols.split(",").map(() => "?").join(",")})`).run(...Object.values(row));
  }
  for (const t of ["institution_admins", "institution_slugs", "sync_keys"]) {
    for (const row of S2.env.CONTROL._raw.prepare(`SELECT * FROM ${t}`).all()) {
      const k = Object.keys(row);
      ctl2._raw.prepare(`INSERT INTO ${t} (${k.join(",")}) VALUES (${k.map(() => "?").join(",")})`).run(...Object.values(row));
    }
  }
  const env2 = { ...S2.env, CONTROL: ctl2 };
  const tok2 = await issueSessionToken(env2, { email: "staff@sample-test.or.kr", name: "담당", provider: "test" });
  const q = async (m, u, o = {}) => {
    const h = { ...(o.h || {}) }; if (o.tok) h.Authorization = "Bearer " + o.tok; if (o.ip) h["CF-Connecting-IP"] = o.ip;
    if (o.body) h["Content-Type"] = "application/json";
    const res = await S2.app.request(u, { method: m, headers: h, body: o.body ? JSON.stringify(o.body) : undefined }, env2);
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  r = await q("GET", "/api/classes", { tok: tok2, ip: OTHER });
  ok("★ 담당자 로그인 경로가 죽지 않는다(200)", r.status === 200, JSON.stringify(r.json));
  r = await q("GET", "/api/me", { tok: S2.insts.sample.adm, ip: OTHER });
  ok("★ 관리자 /api/me 200", r.status === 200);
  r = await q("GET", "/api/export/attendance-keys", { tok: S2.insts.sample.key, ip: OTHER });
  ok("★ 동기화 키 경로 200", r.status === 200, JSON.stringify(r.json));
  r = await q("GET", "/api/public/sample/classes", { ip: OTHER });
  ok("★ 공개 수업 목록 200", r.status === 200, JSON.stringify(r.json));
  r = await q("GET", "/api/admin/ip-lock", { tok: S2.insts.sample.adm, ip: WIFI });
  ok("관리자 조회 available:false · enabled:false · 지금 IP 는 보인다", r.status === 200 && r.json.available === false && r.json.enabled === false && r.json.currentIp === WIFI, JSON.stringify(r.json));
  r = await q("PUT", "/api/admin/ip-lock", { tok: S2.insts.sample.adm, ip: WIFI, body: { enabled: true, allow: [WIFI] } });
  ok("저장은 409 IP_LOCK_NOT_MIGRATED(조용히 삼키지 않는다)", r.status === 409 && r.json.code === "IP_LOCK_NOT_MIGRATED", JSON.stringify(r.json));
  /* D9 — 이행 전 컨트롤 DB 에서 인증 요청마다 탐침 질의가 +1 되지 않는다(칸 없음도 60초 캐시) */
  const origP = ctl2.prepare; let probes = 0;
  ctl2.prepare = (sql) => { if (/SELECT ip_lock, ip_allow, ip_lock_changed_at, ip_lock_changed_by FROM institutions LIMIT 1/.test(sql)) probes++; return origP(sql); };
  await q("GET", "/api/classes", { tok: tok2, ip: OTHER }); await q("GET", "/api/classes", { tok: tok2, ip: OTHER }); await q("GET", "/api/public/sample/classes", { ip: OTHER });
  ok("★ D9 이행 전: 요청 셋에 탐침 0번(60초 캐시)", probes === 0, String(probes));
  r = await q("GET", "/api/admin/ip-lock", { tok: S2.insts.sample.adm, ip: WIFI });
  ok("D9 관리자 조회는 캐시를 건너뛴다(탐침 1번 · 이행 직후 바로 반영되게)", probes === 1 && r.json.available === false, String(probes));
  ctl2.prepare = origP;
}

section("3b. D9 — 탐침 캐시 단위(칸 없음 60초 · 이행되면 영구)");
{
  const { hasIpLockColumns, IP_LOCK_ABSENT_TTL_MS } = await import("../src/control.js");
  const oldSql = read("../../sql/schema-control.sql").replace(/,\s*-- ★ 2026-10-14 — 기관별 접속 IP 고정[\s\S]*?ip_lock_changed_by\s+TEXT NULL\n\);/, "\n);");
  const db = makeD1(oldSql), origP = db.prepare; let probes = 0;
  db.prepare = (sql) => { if (/FROM institutions LIMIT 1/.test(sql)) probes++; return origP(sql); };
  const e = { CONTROL: db }, t0 = 5_000_000;
  ok("칸 없음 → false · 탐침 1", (await hasIpLockColumns(e, { nowMs: t0 })) === false && probes === 1, String(probes));
  ok("★ 60초 안 → 탐침 없이 false", (await hasIpLockColumns(e, { nowMs: t0 + IP_LOCK_ABSENT_TTL_MS - 1 })) === false && probes === 1, String(probes));
  ok("60초 뒤 → 다시 탐침", (await hasIpLockColumns(e, { nowMs: t0 + IP_LOCK_ABSENT_TTL_MS + 1 })) === false && probes === 2, String(probes));
  ok("fresh 는 캐시 무시", (await hasIpLockColumns(e, { nowMs: t0 + IP_LOCK_ABSENT_TTL_MS + 2, fresh: true })) === false && probes === 3, String(probes));
  for (const col of ["ip_lock INTEGER NOT NULL DEFAULT 0", "ip_allow TEXT NULL", "ip_lock_changed_at TEXT NULL", "ip_lock_changed_by TEXT NULL"]) db._raw.exec(`ALTER TABLE institutions ADD COLUMN ${col}`);
  ok("이행 뒤 fresh → true", (await hasIpLockColumns(e, { nowMs: t0 + IP_LOCK_ABSENT_TTL_MS + 3, fresh: true })) === true && probes === 4);
  ok("true 는 영구 캐시(탐침 없음)", (await hasIpLockColumns(e, { nowMs: t0 })) === true && probes === 4, String(probes));
}

// ── 4 ─────────────────────────────────────────────────────────────────────
section("4. 관리자 API");
r = await req("GET", "/api/admin/ip-lock", { tok: insts.sample.adm, ip: WIFI });
ok("조회 200 · 꺼짐 · 빈 목록", r.status === 200 && r.json.available === true && r.json.enabled === false && r.json.allow.length === 0, JSON.stringify(r.json));
ok("지금 IP · 제안 · 지금 IP 는 목록에 없음", r.json.currentIp === WIFI && r.json.suggestion === WIFI && r.json.currentAllowed === false);
r = await req("GET", "/api/admin/ip-lock", { tok: insts.sample.adm, ip: "2001:db8:1:2:aaaa:bbbb:cccc:dddd" });
ok("IPv6 접속이면 /64 를 제안", r.json.suggestion === "2001:db8:1:2::/64" && r.json.currentIpVersion === 6, JSON.stringify(r.json));
r = await req("GET", "/api/admin/ip-lock", { tok: userTok, ip: WIFI });
ok("담당자(관리자 아님) 조회 403", r.status === 403);
r = await req("PUT", "/api/admin/ip-lock", { tok: userTok, ip: WIFI, body: { enabled: true, allow: [WIFI] } });
ok("담당자 저장 403 · 값 안 바뀜", r.status === 403 && env.CONTROL._raw.prepare("SELECT ip_lock FROM institutions WHERE id = ?").get(insts.sample.id).ip_lock === 0);
r = await req("PUT", "/api/admin/ip-lock", { tok: insts.sample.adm, ip: WIFI, body: { enabled: true, allow: [] } });
ok("★ 잠금 방지 — 빈 목록으로 켜기 400 IP_LOCK_EMPTY", r.status === 400 && r.json.code === "IP_LOCK_EMPTY", JSON.stringify(r.json));
r = await req("PUT", "/api/admin/ip-lock", { tok: insts.sample.adm, ip: WIFI, body: { enabled: true, allow: ["  ", ""] } });
ok("★ 공백뿐인 목록도 빈 목록이다", r.status === 400 && r.json.code === "IP_LOCK_EMPTY");
r = await req("PUT", "/api/admin/ip-lock", { tok: insts.sample.adm, ip: WIFI, body: { enabled: true, allow: ["300.1.1.1"] } });
ok("형식 오류 400", r.status === 400 && r.json.code === "IP_ALLOW_INVALID");
r = await req("PUT", "/api/admin/ip-lock", { tok: insts.sample.adm, ip: WIFI, body: { allow: [WIFI] } });
ok("enabled 없으면 400", r.status === 400);
r = await req("PUT", "/api/admin/ip-lock", { tok: insts.sample.adm, ip: OTHER, body: { enabled: true, allow: [WIFI] } });
ok("★ 지금 WiFi 가 목록에 없는 채 켜면 저장은 되고 경고", r.status === 200 && r.json.enabled === true && r.json.warning === "CURRENT_IP_NOT_LISTED", JSON.stringify(r.json));
r = await req("PUT", "/api/admin/ip-lock", { tok: insts.sample.adm, ip: WIFI, body: { enabled: true, allow: [WIFI, "2001:db8:1:2::/64"] } });
ok("지금 WiFi 가 있으면 경고 없음", r.status === 200 && !r.json.warning && r.json.currentAllowed === true, JSON.stringify(r.json));
const row = env.CONTROL._raw.prepare("SELECT ip_lock, ip_allow, ip_lock_changed_at, ip_lock_changed_by FROM institutions WHERE id = ?").get(insts.sample.id);
ok("DB — ip_lock=1 · JSON 배열 · 바꾼 사람·시각", row.ip_lock === 1 && JSON.parse(row.ip_allow).length === 2 && row.ip_lock_changed_by === "adm@sample-test.or.kr" && !!row.ip_lock_changed_at, JSON.stringify(row));
const aud = env.CONTROL._raw.prepare("SELECT detail FROM control_audit WHERE action = 'institution.ip-lock' ORDER BY id DESC LIMIT 1").get();
ok("감사 — 켜기·개수만(주소 자체는 안 적는다)", /켜기 · 허용 2개/.test(aud?.detail || "") && !(aud?.detail || "").includes("203.0.113"), aud?.detail);
ok("다른 기관(demo) 은 그대로 꺼짐", env.CONTROL._raw.prepare("SELECT ip_lock FROM institutions WHERE id = ?").get(insts.demo.id).ip_lock === 0);

// ── 5 ─────────────────────────────────────────────────────────────────────
section("5. 켜짐 — 누가 막히고 누가 통과하나");
r = await req("GET", "/api/classes", { tok: userTok, ip: WIFI });
ok("담당자 — 허용 WiFi 200", r.status === 200);
r = await req("GET", "/api/classes", { tok: userTok, ip: OTHER });
ok("★ 담당자 — 다른 IP 403 IP_NOT_ALLOWED", r.status === 403 && r.json?.code === IP_NOT_ALLOWED && r.json.ok === false, JSON.stringify(r.json));
ok("문구가 사람 말", /등록된 WiFi/.test(r.json?.error || ""));
r = await req("GET", "/api/me", { tok: userTok, ip: OTHER });
ok("★ 담당자 로그인(/api/me) 도 403 IP_NOT_ALLOWED", r.status === 403 && r.json?.code === IP_NOT_ALLOWED);
r = await req("GET", "/api/classes", { tok: userTok });
ok("★ 헤더 없음 = 막힘(안전 쪽)", r.status === 403 && r.json?.code === IP_NOT_ALLOWED);
r = await req("GET", "/api/classes", { tok: userTok, ip: "not-an-ip" });
ok("★ 형식 오류 = 막힘", r.status === 403 && r.json?.code === IP_NOT_ALLOWED);
r = await req("GET", "/api/classes", { tok: userTok, headers: { "X-Forwarded-For": WIFI } });
ok("★ X-Forwarded-For 로 속일 수 없다", r.status === 403);
{
  const e2 = { ...env, IP_LOCK_DEV_FALLBACK_IP: WIFI };
  const res = await app.request("/api/classes", { headers: { Authorization: "Bearer " + userTok } }, e2);
  ok("로컬 개발 — 대체 IP 를 목록에 넣으면 헤더 없이도 동작", res.status === 200);
}
r = await req("GET", "/api/classes", { tok: insts.sample.adm, ip: OTHER });
ok("★ 기관 관리자 — 다른 IP 에서도 200", r.status === 200, JSON.stringify(r.json));
r = await req("GET", "/api/me", { tok: insts.sample.adm });
ok("★ 기관 관리자 — 헤더 없어도 200(관리자는 IP 를 보지 않는다)", r.status === 200);
r = await req("GET", "/api/classes", { tok: opsTok, ip: OTHER });
ok("★ 운영자(예약 도메인 계정) — 예외 200", r.status === 200, JSON.stringify(r.json));
r = await req("GET", "/api/classes", { tok: demoUserTok, ip: OTHER });
ok("다른 기관(demo, 꺼짐) 담당자 200", r.status === 200);
r = await req("GET", "/api/admin/ip-lock", { tok: insts.sample.adm, ip: OTHER });
ok("관리자는 밖에서 설정을 열어 고칠 수 있다(IP 바뀜 복구)", r.status === 200 && r.json.currentAllowed === false);

// ── 6 ─────────────────────────────────────────────────────────────────────
section("6. IPv6 /64 — 프라이버시 주소가 바뀌어도 같은 WiFi");
r = await req("GET", "/api/classes", { tok: userTok, ip: "2001:db8:1:2:1111:2222:3333:4444" });
ok("같은 /64 의 다른 기기 200", r.status === 200);
r = await req("GET", "/api/classes", { tok: userTok, ip: "2001:db8:1:2::abcd" });
ok("같은 /64 의 압축형 주소 200", r.status === 200);
r = await req("GET", "/api/classes", { tok: userTok, ip: "2001:db8:1:3::1" });
ok("이웃 /64 는 403", r.status === 403 && r.json?.code === IP_NOT_ALLOWED);

// ── 7 ─────────────────────────────────────────────────────────────────────
section("7. 강사 코드 — 인증 전 · 인증 후");
r = await req("GET", "/api/public/sample/institution", { ip: OTHER });
ok("기관 머리글(로그인 화면) 은 밖에서도 열린다", r.status === 200);
r = await req("GET", "/api/public/sample/classes", { ip: OTHER });
ok("★ 공개 수업 목록 — 다른 IP 403", r.status === 403 && r.json?.code === IP_NOT_ALLOWED);
r = await req("GET", "/api/public/sample/classes", { ip: WIFI });
ok("공개 수업 목록 — WiFi 200", r.status === 200);
const attempts = () => insts.sample.db._raw.prepare("SELECT COUNT(*) AS n FROM code_attempts").get().n;
const before = attempts();
r = await req("POST", "/api/public/sample/instructor-codes/session", { ip: OTHER, body: { classId: "c1", code: "135790" } });
ok("★ 맞는 코드라도 다른 IP 면 403 IP_NOT_ALLOWED(코드 대조 전에)", r.status === 403 && r.json?.code === IP_NOT_ALLOWED && !r.json.token, JSON.stringify(r.json));
ok("코드 시도로 세지 않는다(기관 DB 쓰기 0)", attempts() === before);
r = await req("POST", "/api/public/sample/instructor-codes/session", { ip: WIFI, body: { classId: "c1", code: "135790" } });
ok("WiFi 에서는 출입증 발급", r.status === 200 && !!r.json.token, JSON.stringify(r.json));
r = await req("GET", "/api/classes/c1/roster", { tok: passTok, ip: WIFI });
ok("출입증 — WiFi 200", r.status === 200, JSON.stringify(r.json));
r = await req("GET", "/api/classes/c1/roster", { tok: passTok, ip: OTHER });
ok("★ 출입증 — 태블릿이 모바일 데이터로 바뀌면 403", r.status === 403 && r.json?.code === IP_NOT_ALLOWED);
r = await req("PUT", "/api/attendance", { tok: passTok, ip: OTHER, body: { classId: "c1", records: [] } });
ok("★ 출입증 쓰기도 403", r.status === 403 && r.json?.code === IP_NOT_ALLOWED);
/* 강사 코드 세션이 '로그인한 사람' 을 덧붙이려다 남의 기관 정책에 걸려도 성공 응답은 바꾸지 않는다 */
await req("PUT", "/api/admin/ip-lock", { tok: insts.demo.adm, ip: WIFI, body: { enabled: true, allow: ["192.0.2.1"] } });
r = await req("POST", "/api/public/sample/instructor-codes/session", { tok: demoUserTok, ip: WIFI, body: { classId: "c1", code: "135790" } });
ok("미들웨어는 성공(2xx) 응답을 덮지 않는다", r.status === 200 && !!r.json.token, JSON.stringify(r.json));
await req("PUT", "/api/admin/ip-lock", { tok: insts.demo.adm, ip: WIFI, body: { enabled: false, allow: [] } });

// ── 8 ─────────────────────────────────────────────────────────────────────
section("8. 원본 PC · 동기화 프로그램(동기화 키)");
const lastUsed = () => env.CONTROL._raw.prepare("SELECT last_used_at FROM sync_keys WHERE inst_id = ?").get(insts.sample.id).last_used_at;
env.CONTROL._raw.prepare("UPDATE sync_keys SET last_used_at = NULL WHERE inst_id = ?").run(insts.sample.id);
r = await pcReq("/api/export/attendance-keys", OTHER);
ok("★ 내보내기 — 다른 IP 403 IP_NOT_ALLOWED", r.status === 403 && r.json?.code === IP_NOT_ALLOWED, JSON.stringify(r.json));
ok("막히면 last_used_at 도 안 건드린다(쓰기 0)", lastUsed() === null);
S.setMode("sample", "pc", "inst-sample");
r = await pcReq("/api/pc/inbox?after=0&wait=0", OTHER);
ok("★ /api/pc/inbox — 다른 IP 403 IP_NOT_ALLOWED(SYNC_KEY 가 아니다)", r.status === 403 && r.json?.code === IP_NOT_ALLOWED, JSON.stringify(r.json));
r = await pcReq("/api/pc/inbox?after=0&wait=0", null);
ok("★ /api/pc/inbox — 헤더 없음 403", r.status === 403 && r.json?.code === IP_NOT_ALLOWED);
r = await pcReq("/api/pc/inbox?after=0&wait=0", WIFI);
ok("/api/pc/inbox — WiFi 200", r.status === 200, JSON.stringify(r.json));
r = await pcReq("/api/export/attendance-keys", OTHER, "demo");
ok("다른 기관(demo, 꺼짐) 키는 200", r.status === 200);
S.setMode("sample", "server", null);

// ── 9 ─────────────────────────────────────────────────────────────────────
section("9. 응답 모양 · 감사 · 네이버 로그인");
r = await req("GET", "/api/classes", { tok: userTok, ip: OTHER, headers: { Origin: "https://today.example" } });
ok("막힌 응답에도 CORS 헤더가 남는다(브라우저가 code 를 읽을 수 있다)", r.headers.get("access-control-allow-origin") === "*", String(r.headers.get("access-control-allow-origin")));
ok("no-store", /no-store/.test(r.headers.get("cache-control") || ""));
const rows = auditRows();
ok("차단이 감사에 남는다", rows.length >= 3, rows.length);
ok("★ 감사에 전체 IP 가 없다(가린 모양만)", rows.every((x) => !x.detail.includes(OTHER) && !x.detail.includes(WIFI)) && rows.some((x) => x.detail.includes("198.51.100.*")), JSON.stringify(rows.slice(0, 2)));
ok("경로가 적힌다(user · tch · pc · public)", ["user", "tch", "pc", "public"].every((k) => rows.some((x) => x.detail.includes(`경로 ${k}`))), rows.map((x) => x.detail).join(" | "));
const n0 = auditRows().length;
await req("GET", "/api/classes", { tok: userTok, ip: OTHER });
await req("GET", "/api/classes", { tok: userTok, ip: OTHER });
ok("같은 (기관·경로·가린 IP) 는 10분에 한 줄(쓰기 폭주 없음)", auditRows().length === n0);
{
  const realFetch = globalThis.fetch;
  env.NAVER_CLIENT_ID = "id"; env.NAVER_CLIENT_SECRET = "secret";
  let who = "staff@sample-test.or.kr";
  globalThis.fetch = async (u) => {
    const s = String(u);
    if (s.includes("nid.naver.com/oauth2.0/token")) return new Response(JSON.stringify({ access_token: "t" }));
    if (s.includes("openapi.naver.com/v1/nid/me")) return new Response(JSON.stringify({ resultcode: "00", response: { email: who, name: "n" } }));
    return realFetch(u);
  };
  try {
    r = await req("POST", "/api/auth/naver-login", { ip: OTHER, body: { code: "c", state: "s" } });
    ok("★ 네이버 로그인 — 담당자 다른 IP 403 · 세션 토큰 없음", r.status === 403 && r.json?.code === IP_NOT_ALLOWED && !r.json.accessToken, JSON.stringify(r.json));
    r = await req("POST", "/api/auth/naver-login", { ip: WIFI, body: { code: "c", state: "s" } });
    ok("네이버 로그인 — WiFi 200", r.status === 200 && r.json.ok === true);
    who = "adm@sample-test.or.kr";
    r = await req("POST", "/api/auth/naver-login", { ip: OTHER, body: { code: "c", state: "s" } });
    ok("네이버 로그인 — 관리자는 밖에서도 200", r.status === 200 && r.json.isAdmin === true, JSON.stringify(r.json));
  } finally { globalThis.fetch = realFetch; delete env.NAVER_CLIENT_ID; delete env.NAVER_CLIENT_SECRET; }
}

// ── 10 ────────────────────────────────────────────────────────────────────
section("10. 무료 한도 — 컨트롤 D1 읽기");
{
  const orig = env.CONTROL.prepare;
  let cnt = 0;
  env.CONTROL.prepare = (sql) => { cnt++; return orig(sql); };
  const measure = async (fn) => { cnt = 0; await fn(); return cnt; };
  const onCount = await measure(() => req("GET", "/api/classes", { tok: userTok, ip: WIFI }));
  await req("PUT", "/api/admin/ip-lock", { tok: insts.sample.adm, ip: WIFI, body: { enabled: false, allow: [WIFI] } });
  const offCount = await measure(() => req("GET", "/api/classes", { tok: userTok, ip: WIFI }));
  ok("★ SSO 경로 — 켜짐과 꺼짐의 컨트롤 읽기 수가 같다(추가 읽기 0)", onCount === offCount, `${onCount} vs ${offCount}`);
  const pc1 = await measure(() => pcReq("/api/export/attendance-keys", WIFI));
  const pc2 = await measure(() => pcReq("/api/export/attendance-keys", WIFI));
  ok("동기화 키 경로 — 키 조회 1 + 사용시각 1 (IP 칸은 같은 JOIN)", pc1 === 2 && pc2 === 2, `${pc1}, ${pc2}`);
  const t1 = await measure(() => req("GET", "/api/classes/c1/roster", { tok: passTok, ip: WIFI }));
  const t2 = await measure(() => req("GET", "/api/classes/c1/roster", { tok: passTok, ip: WIFI }));
  ok("출입증 경로 — IP 정책은 30초 캐시, 기관 status 는 매 요청 새로 읽는다(요청당 컨트롤 읽기 1, 2026-11-04)", t2 === 1 && t1 === 1, `${t1}, ${t2}`);
  env.CONTROL.prepare = orig;
}
await req("PUT", "/api/admin/ip-lock", { tok: insts.sample.adm, ip: WIFI, body: { enabled: true, allow: [WIFI] } });
r = await req("GET", "/api/classes/c1/roster", { tok: passTok, ip: OTHER });
ok("저장하면 같은 isolate 캐시는 바로 비운다(켜자마자 출입증도 막힘)", r.status === 403);


// ── 11 ────────────────────────────────────────────────────────────────────
section("11. D10 — 무인증 공개 경로 감사는 (기관·경로) 10분 1줄 + 총량 상한");
{
  const { publicAuditBudget, PUBLIC_AUDIT_CAP } = await import("../src/iplock.js");
  const pubRows = () => auditRows().filter((x) => x.detail.includes("경로 public"));
  const p0 = pubRows().length;
  for (let i = 1; i <= 25; i++) await req("GET", "/api/public/sample/classes", { ip: `192.0.2.${i}` });
  for (let i = 1; i <= 5; i++) await req("GET", "/api/public/sample/classes", { ip: `2001:db8:${i}::1` });
  ok("★ 출발지를 30번 바꿔도 공개 경로 감사 줄이 늘지 않는다(이미 10분 안 1줄)", pubRows().length === p0 && p0 === 1, `${p0} → ${pubRows().length}`);
  ok("그 한 줄에 가린 IP 와 '첫 차단만 기록' 표시", /IP [0-9a-f:.]+\*/.test(pubRows()[0]?.detail || "") && /첫 차단만 기록/.test(pubRows()[0]?.detail || ""), pubRows()[0]?.detail);
  const far = Date.now() + 1e9;
  let n = 0; for (let i = 0; i < PUBLIC_AUDIT_CAP + 10; i++) if (publicAuditBudget(far)) n++;
  ok("★ 총량 상한 — 10분 창에 PUBLIC_AUDIT_CAP 줄까지", n === PUBLIC_AUDIT_CAP, String(n));
  ok("10분 지나면 다시", publicAuditBudget(far + 10 * 60_000) === true);
  /* 인증된 경로는 그대로 (기관·경로·가린 IP) — 다른 IP 대역이면 새 줄 */
  const u0 = auditRows().filter((x) => x.detail.includes("경로 user")).length;
  await req("GET", "/api/classes", { tok: userTok, ip: "192.0.2.99" });
  ok("인증 경로(user)는 가린 IP 별 키 유지(새 대역 → 새 줄)", auditRows().filter((x) => x.detail.includes("경로 user")).length === u0 + 1);
}

// ── 12 ────────────────────────────────────────────────────────────────────
section("12. D11 — 기관 관리자 0명이어도 운영자(개발자 모드)가 IP 고정을 끌 수 있다");
{
  const { generateKeyPair, exportJWK, SignJWT } = await import("jose");
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k-test", alg: "RS256", use: "sig" };
  const TID = "11111111-2222-3333-4444-555555555555";
  env.ENTRA_CLIENT_ID = "client-test"; env.DEV_ENTRA_TENANT_ID = TID;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => String(u).includes("login.microsoftonline.com/organizations/discovery/v2.0/keys")
    ? new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } }) : realFetch(u, o);
  const msTok = (email, tid = TID) => new SignJWT({ tid, preferred_username: email, name: "운영" }).setProtectedHeader({ alg: "RS256", kid: "k-test" })
    .setIssuer(`https://login.microsoftonline.com/${tid}/v2.0`).setAudience("client-test").setIssuedAt().setExpirationTime("1h").sign(privateKey);
  try {
    env.CONTROL._raw.prepare("DELETE FROM institution_admins WHERE domain = 'sample-test.or.kr'").run();
    env.CONTROL._raw.prepare("DELETE FROM institution_invites WHERE domain = 'sample-test.or.kr' AND role = 'adm'").run();
    r = await req("GET", "/api/classes", { tok: userTok, ip: OTHER });
    ok("전제 — 켜져 있고 관리자 0명 · 직원은 막힘", r.status === 403 && env.CONTROL._raw.prepare("SELECT COUNT(*) n FROM institution_admins WHERE domain='sample-test.or.kr'").get().n === 0);
    const devTok = await msTok("ops@dev.example.org");
    r = await req("PUT", "/api/dev/institutions/sample-test.or.kr/ip-lock", { tok: devTok, ip: OTHER, body: { enabled: true } });
    ok("운영자 경로는 켜기 거절(400)", r.status === 400 && r.json.code === "IP_LOCK_DEV_OFF_ONLY", JSON.stringify(r.json));
    r = await req("PUT", "/api/dev/institutions/sample-test.or.kr/ip-lock", { tok: userTok, ip: WIFI, body: { enabled: false } });
    ok("개발자 아님 → 403", r.status === 403, JSON.stringify(r.json));
    r = await req("PUT", "/api/dev/institutions/sample-test.or.kr/ip-lock", { tok: await msTok("ops@dev.example.org", "99999999-2222-3333-4444-555555555555"), ip: OTHER, body: { enabled: false } });
    ok("다른 테넌트 MS 토큰 → 거절", r.status >= 400 && r.status !== 200, String(r.status));
    r = await req("PUT", "/api/dev/institutions/sample-test.or.kr/ip-lock", { tok: devTok, ip: OTHER, body: { enabled: false } });
    ok("★ 운영자(밖의 IP)가 끄기 200 · 허용 목록은 그대로", r.status === 200 && r.json.enabled === false && r.json.allowKept === 1, JSON.stringify(r.json));
    const row2 = env.CONTROL._raw.prepare("SELECT ip_lock, ip_allow, ip_lock_changed_by FROM institutions WHERE id = ?").get(insts.sample.id);
    ok("DB: ip_lock 0 · ip_allow 보존 · 바꾼 사람 = 운영자", row2.ip_lock === 0 && JSON.parse(row2.ip_allow)[0] === WIFI && row2.ip_lock_changed_by === "ops@dev.example.org", JSON.stringify(row2));
    const a2 = env.CONTROL._raw.prepare("SELECT actor, detail FROM control_audit WHERE action = 'institution.ip-lock.dev-off' ORDER BY id DESC LIMIT 1").get();
    ok("★ 감사 'institution.ip-lock.dev-off' 한 줄(운영자·허용 개수, 주소 없음)", a2 && a2.actor === "ops@dev.example.org" && /운영자/.test(a2.detail) && !a2.detail.includes(WIFI), JSON.stringify(a2));
    r = await req("GET", "/api/classes", { tok: userTok, ip: OTHER });
    ok("★ 끈 뒤 직원 다른 IP 200(같은 isolate 캐시도 비움)", r.status === 200, JSON.stringify(r.json));
    r = await req("PUT", "/api/dev/institutions/none.example/ip-lock", { tok: devTok, ip: OTHER, body: { enabled: false } });
    ok("없는 기관 404", r.status === 404);
  } finally { globalThis.fetch = realFetch; delete env.ENTRA_CLIENT_ID; delete env.DEV_ENTRA_TENANT_ID; }
}

done("iplock");
