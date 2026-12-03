/*
 * W16-crypto — Rust(WASM) 서버 워커의 암호가 **JS 판과 바이트 단위로 호환**되는지, 실제 WASM 산출물로 확인한다.
 *
 *   Rust 판은 암호(AES-GCM · HMAC-SHA256 · SHA-256 · ECDSA P-256)를 런타임 WebCrypto(crypto.subtle)로 한다
 *   (rust/wasm/tc-worker/src/common/wcrypto.rs). 네이티브 골든 시험(src/domain/tests/native)은 순수 Rust 구현을
 *   검증할 뿐이라, WASM 경로는 이 파일이 따로 증명한다 — 양방향 + 대조군(변조 → 거절):
 *
 *     A 이름 봉투(NAME_KEK)   JS sealName → WASM 출석부가 연다 / WASM 명단 저장 → JS openName 이 연다 / 변조·옮겨 심기 → 깨짐
 *     B 발송 자격(SENS_KEK)   WASM 등록 → JS openSecret / JS sealSecret → WASM 이 열어 SENS HMAC 서명 / 칸 바꿔치기 → 거절
 *     C 토큰(HS256)           JS 세션 토큰 → WASM 수락 / WASM 출입증 → jose·JS 앱 수락 / JS 출입증 → WASM 수락 / 변조 → 401
 *     D 동기화 키(SHA-256)    WASM 발급 키 → JS 앱 수락 / JS 해시 키 → WASM 수락 / 틀린 키 → 401
 *     E PC 승인코드·행 해시    WASM 저장 approval_hash → JS 앱이 승인 / bootstrap hash = JS hashRows / 틀린 코드 → 403
 *     F VAPID(ES256)          JS(WebCrypto)가 만든 JWK 로 WASM 이 서명 → JS WebCrypto 검증 / 서명 변조·다른 키 → 거절
 *                             잘못된 JWK 의 오류 문구가 JS 판과 같다(둘 다 런타임 WebCrypto 의 문구)
 *
 * 실행(backend-base/worker 에서): node --import ./test/rust-loader-hooks.mjs test/crypto-rust-compat-test.mjs
 *   기본 구현은 rust 다(TC_WORKER_IMPL 로 바꿀 수 있다 — js-full 로 돌리면 JS↔JS 대조군).
 *   먼저 rust/wasm/tc-worker 에서 worker-build --release 로 산출물을 만든다.
 */
process.env.TC_WORKER_IMPL ||= "rust";
import nodeCrypto from "node:crypto";
import { setup, harness, TODAY } from "./pcsync-helpers.mjs";

const { ok, section, done } = harness();
const S = await setup();
const { env, insts, call, seed, setMode, state } = S;
const wasm = S.app;
const jsApp = (await import("../src/index.js")).default;
const { openName, sealName, isSealed, NAME_UNREADABLE } = await import("../src/namebox.js");
const { sealSecret, openSecret } = await import("../src/secretbox.js");
const { issueClassPass } = await import("../src/auth.js");
const { sign: jsSmsSign } = await import("../src/sms.js");
const { hashRows } = await import("../src/pc-queries.js");
const { jwtVerify } = await import("jose");

console.log(`구현: ${process.env.TC_WORKER_IMPL}`);
const b64u = (b) => Buffer.from(b).toString("base64url");
const sha256hex = (s) => nodeCrypto.createHash("sha256").update(s).digest("hex");
const flipLast = (s) => s.slice(0, -2) + (s.at(-2) === "A" ? "B" : "A") + s.at(-1);
const req = async (app, method, url, { token, body, headers = {} } = {}) => {
  const h = { ...headers };
  if (token) h.Authorization = "Bearer " + token;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const r = await app.request(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  let json = null;
  try { json = await r.json(); } catch { /* 본문 없음 */ }
  return { status: r.status, json };
};
const sample = insts.sample;
const raw = sample.db._raw;
const realFetch = globalThis.fetch;

/* ══ A. 이름 봉투 ══════════════════════════════════════════════════════════ */
section("A. 이름 봉투(AES-256-GCM · NAME_KEK · AAD=기관+회원번호)");
const people = [
  { no: "M001", name: "김복순" }, { no: "M002", name: "이영희" }, { no: "M003", name: "Park 민수" },
  { no: "M004", name: "가나다라마바사아자차카타파하".repeat(4) }, { no: "M005", name: "최" },
];
await seed("sample", { classes: [{ id: "c1", name: "수업1" }, { id: "c2", name: "수업2" }], members: people, enrollments: people.map((m) => ({ classId: "c1", no: m.no })) });
{
  const r = await call("GET", "/api/classes/c1/roster", { auth: "adm:sample" });
  const roster = r.json?.roster || r.json?.members || [];
  const byNo = Object.fromEntries(roster.map((x) => [x.member_no ?? x.memberNo, x]));
  ok("A1 JS 가 봉인한 이름 5건을 WASM 이 모두 연다", r.status === 200 && people.every((p) => byNo[p.no]?.name === p.name && byNo[p.no]?.nameSealed === true && !byNo[p.no]?.nameBroken), JSON.stringify(r.json).slice(0, 300));
  const jsR = await req(jsApp, "GET", "/api/classes/c1/roster", { token: sample.adm });
  ok("A1 WASM 응답 명단(이름·순서) = JS 앱 응답", JSON.stringify(roster.map((x) => x.name)) === JSON.stringify((jsR.json?.roster || jsR.json?.members || []).map((x) => x.name)));

  /* 대조군: 암호문 한 글자 변조 · 다른 회원 행으로 옮겨 심기(AAD 불일치) */
  const orig2 = raw.prepare("SELECT name FROM members WHERE member_no='M002'").get().name;
  const orig3 = raw.prepare("SELECT name FROM members WHERE member_no='M003'").get().name;
  const orig1 = raw.prepare("SELECT name FROM members WHERE member_no='M001'").get().name;
  raw.prepare("UPDATE members SET name=? WHERE member_no='M002'").run(flipLast(orig2));
  raw.prepare("UPDATE members SET name=? WHERE member_no='M003'").run(orig1);
  const t = await call("GET", "/api/classes/c1/roster", { auth: "adm:sample" });
  const tb = Object.fromEntries((t.json?.roster || t.json?.members || []).map((x) => [x.member_no ?? x.memberNo, x]));
  ok("A2 대조군: 변조한 암호문 → 읽을 수 없음(nameBroken)", tb.M002?.name === NAME_UNREADABLE && tb.M002?.nameBroken === true, JSON.stringify(tb.M002));
  ok("A2 대조군: 다른 회원 행에 옮겨 심은 암호문 → 읽을 수 없음", tb.M003?.name === NAME_UNREADABLE && tb.M003?.nameBroken === true, JSON.stringify(tb.M003));
  ok("A2 나머지 행은 그대로 열린다", tb.M001?.name === "김복순" && !tb.M001?.nameBroken && tb.M004?.name === people[3].name && !tb.M004?.nameBroken);
  raw.prepare("UPDATE members SET name=? WHERE member_no='M002'").run(orig2);
  raw.prepare("UPDATE members SET name=? WHERE member_no='M003'").run(orig3);
}
{
  const incoming = [{ memberNo: "N001", name: "정순자" }, { memberNo: "N002", name: "한 글자 띄어쓰기  둘" }, { memberNo: "N003", name: "😀이모지" }];
  const r = await call("PUT", "/api/classes/c2/roster", { auth: "adm:sample", body: { members: incoming } });
  ok("A3 WASM 이 명단을 저장(이름을 봉인)", r.status === 200 && r.json?.ok === true, JSON.stringify(r.json));
  for (const m of incoming) {
    const stored = raw.prepare("SELECT name FROM members WHERE member_no=?").get(m.memberNo)?.name;
    const o = await openName(env, stored, sample.id, m.memberNo);
    ok(`A3 WASM 봉투 → JS openName 이 연다(${m.memberNo})`, isSealed(stored) && o.sealed && !o.broken && o.name === m.name, JSON.stringify(o));
    const other = await openName(env, stored, sample.id + 1, m.memberNo);
    ok(`A3 대조군: 다른 기관 AAD 로는 JS 도 못 연다(${m.memberNo})`, other.broken === true);
    const tampered = await openName(env, flipLast(stored), sample.id, m.memberNo);
    ok(`A3 대조군: 변조한 WASM 봉투는 JS 도 거절(${m.memberNo})`, tampered.broken === true);
  }
  const ivs = new Set(incoming.map((m) => raw.prepare("SELECT name FROM members WHERE member_no=?").get(m.memberNo).name.split(".")[1]));
  ok("A3 IV 는 매번 새 난수(12바이트)", ivs.size === 3 && [...ivs].every((v) => Buffer.from(v, "base64url").length === 12));
  /* 한 번 더: JS sealName 으로 같은 회원번호 값을 바꾼 뒤 WASM 이 연다 — 같은 키로 양쪽이 섞여도 된다 */
  const s = await sealName(env, "바뀐이름", sample.id, "N001");
  raw.prepare("UPDATE members SET name=? WHERE member_no='N001'").run(s.sealed);
  raw.prepare("INSERT OR IGNORE INTO enrollments (class_id, member_no, status) VALUES ('c2','N001','active')").run();
  const r2 = await call("GET", "/api/classes/c2/roster", { auth: "adm:sample" });
  const n1 = (r2.json?.roster || r2.json?.members || []).find((x) => (x.member_no ?? x.memberNo) === "N001");
  ok("A4 JS 가 다시 봉인한 값도 WASM 이 연다", n1?.name === "바뀐이름" && n1?.nameSealed === true && !n1?.nameBroken, JSON.stringify(n1));
}

/* ══ B. 발송 자격 ══════════════════════════════════════════════════════════ */
section("B. 발송 자격 봉투(SENS_KEK · AAD=기관+칸) + SENS HMAC 서명");
env.SENS_KEK = b64u(nodeCrypto.randomBytes(32));
const sensCalls = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith("https://sens.apigw.ntruss.com")) {
    sensCalls.push({ url: u, headers: { ...(init.headers || {}) } });
    return new Response(JSON.stringify({ requestId: "req-1", statusName: "success", statusCode: "202" }), { status: 202, headers: { "Content-Type": "application/json" } });
  }
  if (u.startsWith("https://push.example.test")) {
    sensCalls.push({ url: u, headers: { ...(init.headers || {}) } });
    return new Response(null, { status: 201 });
  }
  return realFetch(url, init);
};
{
  const AK = "ak-" + b64u(nodeCrypto.randomBytes(9)), SK = "sk-" + b64u(nodeCrypto.randomBytes(15));
  const r = await call("PUT", "/api/sms/config", { auth: "adm:sample", body: { serviceId: "ncp:sms:kr:123", accessKey: AK, secretKey: SK, fromNumber: "02-123-4567" } });
  ok("B1 WASM 이 발송 자격을 봉인해 저장", r.status === 200 && r.json?.ok === true, JSON.stringify(r.json));
  const row = env.CONTROL._raw.prepare("SELECT access_key, secret_key FROM institution_sms WHERE inst_id=?").get(sample.id);
  const ak = await openSecret(env, row?.access_key, sample.id, "access_key");
  const sk = await openSecret(env, row?.secret_key, sample.id, "secret_key");
  ok("B1 WASM 봉투 → JS openSecret 이 연다(access_key·secret_key)", ak.ok && ak.plain === AK && sk.ok && sk.plain === SK, JSON.stringify([ak, sk]));
  const swapped = await openSecret(env, row?.access_key, sample.id, "secret_key");
  ok("B1 대조군: 칸을 바꾸면(AAD 불일치) JS 도 거절", swapped.ok === false);

  /* JS 가 봉인한 새 자격으로 바꿔 넣고, WASM 이 열어서 SENS 서명까지 만든다 */
  const AK2 = "ak2-" + b64u(nodeCrypto.randomBytes(9)), SK2 = "sk2-" + b64u(nodeCrypto.randomBytes(15));
  const jak = await sealSecret(env, AK2, sample.id, "access_key"), jsk = await sealSecret(env, SK2, sample.id, "secret_key");
  env.CONTROL._raw.prepare("UPDATE institution_sms SET access_key=?, secret_key=? WHERE inst_id=?").run(jak.sealed, jsk.sealed, sample.id);
  sensCalls.length = 0;
  const t = await call("POST", "/api/sms/test", { auth: "adm:sample", body: { 받는번호: "010-1234-5678" } });
  const sc = sensCalls[0];
  ok("B2 JS 봉투를 WASM 이 열어 SENS 로 보냈다(access key 머리 = 원문)", t.status === 200 && sc?.headers["x-ncp-iam-access-key"] === AK2, JSON.stringify([t.status, t.json, sc?.headers]));
  if (sc) {
    const uri = new URL(sc.url).pathname + new URL(sc.url).search;
    const ts = sc.headers["x-ncp-apigw-timestamp"];
    const want = nodeCrypto.createHmac("sha256", SK2).update(`POST ${uri}\n${ts}\n${AK2}`).digest("base64");
    const jsSig = await jsSmsSign({ method: "POST", uri, timestamp: ts, accessKey: AK2, secretKey: SK2 });
    ok("B2 WASM HMAC-SHA256 서명 = node:crypto = JS sign()", sc.headers["x-ncp-apigw-signature-v2"] === want && want === jsSig, `${sc.headers["x-ncp-apigw-signature-v2"]} / ${want}`);
    const wrong = nodeCrypto.createHmac("sha256", SK2 + "x").update(`POST ${uri}\n${ts}\n${AK2}`).digest("base64");
    ok("B2 대조군: 비밀이 한 글자 다르면 서명이 다르다", wrong !== sc.headers["x-ncp-apigw-signature-v2"]);
  }
  env.CONTROL._raw.prepare("UPDATE institution_sms SET access_key=? WHERE inst_id=?").run(jsk.sealed, sample.id);
  sensCalls.length = 0;
  const bad = await call("POST", "/api/sms/test", { auth: "adm:sample", body: { 받는번호: "010-1234-5678" } });
  const jsBad = await req(jsApp, "POST", "/api/sms/test", { token: sample.adm, body: { 받는번호: "010-1234-5678" } });
  ok("B3 대조군: secret 봉투를 access 칸에 옮겨 심으면 WASM 이 거절(발송 안 함) — JS 앱과 같은 응답", bad.status === 400 && sensCalls.length === 0 && bad.status === jsBad.status && bad.json?.error === jsBad.json?.error, JSON.stringify([bad, jsBad]));
}

/* ══ C. 토큰 ═══════════════════════════════════════════════════════════════ */
section("C. 로그인 토큰·강사 출입증(HS256 · HMAC-SHA256)");
{
  const good = await req(wasm, "GET", "/api/classes/c1/roster", { token: sample.adm });
  ok("C1 JS 가 서명한 세션 토큰을 WASM 이 수락", good.status === 200);
  const bad = await req(wasm, "GET", "/api/classes/c1/roster", { token: flipLast(sample.adm) });
  ok("C1 대조군: 서명 한 글자 변조 → 401", bad.status === 401, JSON.stringify(bad.json));
  const [h, p] = sample.adm.split(".");
  const forged = `${h}.${p}.${b64u(nodeCrypto.createHmac("sha256", "다른-비밀-".repeat(5)).update(`${h}.${p}`).digest())}`;
  const bad2 = await req(wasm, "GET", "/api/classes/c1/roster", { token: forged });
  ok("C1 대조군: 다른 비밀로 서명 → 401", bad2.status === 401);

  raw.prepare("INSERT INTO instructor_codes (class_id, code, exp) VALUES ('c1','482913',NULL)").run();
  const s = await req(wasm, "POST", `/api/public/${sample.slug}/instructor-codes/session`, { body: { classId: "c1", code: "482913" } });
  ok("C2 WASM 이 강사 출입증 발급", s.status === 200 && typeof s.json?.token === "string", JSON.stringify(s.json));
  const tok = s.json?.token || "";
  let claims = null;
  try { claims = (await jwtVerify(tok, new TextEncoder().encode(env.SESSION_JWT_SECRET), { issuer: "todaysconnection/class", algorithms: ["HS256"] })).payload; } catch (e) { claims = { err: e.message }; }
  ok("C2 WASM 출입증 → jose(JS) 서명 검증 통과", claims?.sub === "c1" && claims?.inst === sample.id, JSON.stringify(claims));
  const ch = nodeCrypto.createHmac("sha256", env.SESSION_JWT_SECRET).update("c1:482913").digest("hex").slice(0, 16);
  ok("C2 코드 세대 표식 ch = HMAC-SHA256 앞 16자(node:crypto)", claims?.ch === ch, `${claims?.ch} / ${ch}`);
  const viaJs = await req(jsApp, "GET", "/api/classes/c1/roster", { token: tok });
  ok("C2 WASM 출입증을 JS 앱이 수락(출석부 열림)", viaJs.status === 200, JSON.stringify(viaJs.json).slice(0, 200));
  let rejected = false;
  try { await jwtVerify(flipLast(tok), new TextEncoder().encode(env.SESSION_JWT_SECRET), { algorithms: ["HS256"] }); } catch { rejected = true; }
  ok("C2 대조군: 변조한 WASM 출입증 → jose 거절", rejected);

  const jsPass = await issueClassPass(env, { instId: sample.id, slug: sample.slug, classId: "c1", className: "수업1", tch: "강사", by: "", code: "482913" });
  const w = await req(wasm, "GET", "/api/classes/c1/roster", { token: jsPass });
  ok("C3 JS 가 발급한 출입증을 WASM 이 수락(서명 + ch 대조)", w.status === 200, JSON.stringify(w.json).slice(0, 200));
  const wBad = await req(wasm, "GET", "/api/classes/c1/roster", { token: flipLast(jsPass) });
  ok("C3 대조군: 변조한 출입증 → 401", wBad.status === 401);
  raw.prepare("UPDATE instructor_codes SET code='111222' WHERE class_id='c1'").run();
  const w2 = await req(wasm, "GET", "/api/classes/c1/roster", { token: jsPass });
  const j2 = await req(jsApp, "GET", "/api/classes/c1/roster", { token: jsPass });
  ok("C3 대조군: 코드가 바뀌면 ch(HMAC) 불일치 → 401(폐기) — JS 앱과 같은 응답", w2.status === 401 && /바뀌었거나 폐기/.test(w2.json?.error || "") && j2.status === 401 && j2.json?.error === w2.json?.error, JSON.stringify([w2.json, j2.json]));
}

/* ══ D. 동기화 키 ══════════════════════════════════════════════════════════ */
section("D. 동기화 키 해시(SHA-256)");
{
  const demo = insts.demo;
  const ok1 = await req(wasm, "GET", "/api/export/connection", { token: demo.key });
  ok("D1 JS 방식(SHA-256 hex)으로 저장된 키를 WASM 이 수락", ok1.status === 200 && ok1.json?.slug === demo.slug, JSON.stringify(ok1.json));
  const bad = await req(wasm, "GET", "/api/export/connection", { token: demo.key.slice(0, -1) + (demo.key.at(-1) === "a" ? "b" : "a") });
  ok("D1 대조군: 한 글자 다른 키 → 401", bad.status === 401);
  const n = await call("POST", "/api/sync-key", { auth: "adm:sample" });
  ok("D2 WASM 이 새 동기화 키 발급", n.status === 200 && /^tcsync_/.test(n.json?.key || ""), JSON.stringify(n.json));
  const stored = env.CONTROL._raw.prepare("SELECT key_hash FROM sync_keys WHERE inst_id=?").all(sample.id).map((r) => r.key_hash);
  ok("D2 저장된 해시 = SHA-256(평문) (node:crypto)", stored.includes(sha256hex(n.json?.key || "")), JSON.stringify(stored));
  const viaJs = await req(jsApp, "GET", "/api/export/connection", { token: n.json?.key });
  ok("D2 WASM 이 발급한 키를 JS 앱이 수락", viaJs.status === 200 && viaJs.json?.slug === sample.slug, JSON.stringify(viaJs.json));
}

/* ══ E. PC 승인 코드·행 해시 ═══════════════════════════════════════════════ */
section("E. PC 승인 코드 해시 · 부트스트랩 행 해시(SHA-256)");
{
  const demo = insts.demo;
  setMode("demo", "server");
  await seed("demo", { classes: [{ id: "k1", name: "demo반" }], members: [{ no: "A1", name: "평가자" }, { no: "A2", name: "둘째" }], enrollments: [{ classId: "k1", no: "A1" }, { classId: "k1", no: "A2" }] });
  const st = await call("POST", "/api/admin/pc-mode/start", { auth: "adm:demo", body: {} });
  const code = st.json?.approvalCode;
  ok("E1 WASM 이 승인 코드 발급 · 저장값 = SHA-256(코드)", st.status === 200 && /^\d{8}$/.test(code || "") && state("demo").approval_hash === sha256hex(code || ""), JSON.stringify(st.json));
  const pcH = { "X-PC-Install": "inst-demo" };
  const wm = await req(wasm, "GET", `/api/pc/bootstrap?part=members&code=${code}`, { token: demo.key, headers: pcH });
  ok("E2 WASM 부트스트랩: 이름 열림 · hash = JS hashRows(rows)", wm.status === 200 && wm.json?.rows?.some((r) => r.name === "평가자") && wm.json?.hash === (await hashRows(wm.json?.rows || [])), JSON.stringify(wm.json).slice(0, 300));
  const jm = await req(jsApp, "GET", `/api/pc/bootstrap?part=members&code=${code}`, { token: demo.key, headers: pcH });
  ok("E2 JS 앱이 WASM 이 저장한 승인 해시를 받아들이고, 같은 행·같은 해시를 낸다", jm.status === 200 && jm.json?.hash === wm.json?.hash && JSON.stringify(jm.json?.rows) === JSON.stringify(wm.json?.rows), `${jm.json?.hash} / ${wm.json?.hash}`);
  const wrong = await req(wasm, "GET", `/api/pc/bootstrap?part=members&code=${String((Number(code) + 1) % 1e8).padStart(8, "0")}`, { token: demo.key, headers: pcH });
  ok("E3 대조군: 틀린 승인 코드 → 403 APPROVAL_CODE", wrong.status === 403 && wrong.json?.code === "APPROVAL_CODE", JSON.stringify(wrong.json));
}

/* ══ F. VAPID ══════════════════════════════════════════════════════════════ */
section("F. VAPID 서명(ECDSA P-256 / SHA-256 · JWK 는 JS WebCrypto 가 만든 것)");
{
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  const pubRaw = b64u(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)));
  env.VAPID_PRIVATE_JWK = JSON.stringify(jwk);
  env.VAPID_PUBLIC_KEY = pubRaw;
  env.VAPID_SUBJECT = "mailto:push-test@example.test";
  const endpoint = "https://push.example.test:8443/send/abc";
  sensCalls.length = 0;
  const r = await call("POST", "/api/push/test", { auth: "adm:sample", body: { endpoint } });
  const auth = sensCalls[0]?.headers?.Authorization || "";
  ok("F1 WASM 이 푸시를 보냈다", r.status === 200 && auth.startsWith("vapid t="), JSON.stringify([r.json, auth.slice(0, 40)]));
  const m = auth.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
  if (m) {
    const claims = JSON.parse(Buffer.from(m[2], "base64url").toString("utf8"));
    ok("F1 클레임: aud=origin · sub · exp(12h) · 키 순서 aud,exp,sub · k=공개키", claims.aud === "https://push.example.test:8443" && claims.sub === env.VAPID_SUBJECT && Math.abs(claims.exp - (Math.floor(Date.now() / 1000) + 43200)) < 60 && Object.keys(claims).join() === "aud,exp,sub" && m[4] === pubRaw, JSON.stringify(claims));
    const sig = new Uint8Array(Buffer.from(m[3], "base64url"));
    const data = new TextEncoder().encode(`${m[1]}.${m[2]}`);
    const v = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, kp.publicKey, sig, data);
    ok("F1 WASM ES256 서명(64바이트 r||s) → JS WebCrypto 검증 통과", sig.length === 64 && v === true);
    const sig2 = sig.slice(); sig2[10] ^= 1;
    ok("F2 대조군: 서명 한 비트 변조 → 검증 실패", (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, kp.publicKey, sig2, data)) === false);
    const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    ok("F2 대조군: 다른 공개키로는 검증 실패", (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, other.publicKey, sig, data)) === false);
  } else ok("F1 Authorization 모양", false, auth);
  /* 잘못된 열쇠의 오류 문구 — 둘 다 런타임 WebCrypto 가 낸다 */
  for (const [label, val] of [["kty 만 있는 JWK", JSON.stringify({ kty: "EC" })], ["x 가 틀린 JWK", JSON.stringify({ ...jwk, x: b64u(nodeCrypto.randomBytes(32)) })], ["JSON 아님", "{not json"]]) {
    env.VAPID_PRIVATE_JWK = val;
    const a = await call("POST", "/api/push/test", { auth: "adm:sample", body: { endpoint } });
    const b = await req(jsApp, "POST", "/api/push/test", { token: sample.adm, body: { endpoint } });
    ok(`F3 ${label}: WASM 응답 = JS 앱 응답(상태·문구)`, a.status === b.status && a.json?.error === b.json?.error && a.status === 500, JSON.stringify([a.status, a.json?.error, b.status, b.json?.error]));
  }
}

globalThis.fetch = realFetch;
done(`crypto-rust-compat(${process.env.TC_WORKER_IMPL})`);
