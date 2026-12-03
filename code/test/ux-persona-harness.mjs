/* 오늘의연결 UX 실브라우저 점검 하네스 (2026-09-10)
 * - deploy/index.html 을 SPA 규칙(/* → index.html)으로 로컬 서빙
 * - API(localhost:8787) 를 route 로 모의응답
 * - 페르소나: 강사(휴대폰) · 담당 직원(PC/휴대폰) · 기관 사용자
 * - 산출: shots/*.png, findings.json, log.txt (UX_OUT 환경변수로 위치 지정)
 * 실행: npm i -D playwright@1.62.1 && npx playwright install chromium && node test/ux-persona-harness.mjs
 * ※ 명단·이름은 전부 가공 데이터다. 실제 참여자 정보를 넣지 말 것.
 */
import fs from "node:fs";
import path from "node:path";
import { chromium, devices } from "playwright";
import { startStaticServer } from "./static-server-safe.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../deploy");
const OUT = path.resolve(process.env.UX_OUT || "./ux-out");
fs.mkdirSync(path.join(OUT, "shots"), { recursive: true });
const LOG = [];
const log = (...a) => { const s = a.join(" "); LOG.push(s); console.log(s); };
const FINDINGS = [];
const finding = (o) => { FINDINGS.push(o); log(`  [${o.sev}] ${o.id} ${o.title}`); };
const METRICS = {};

/* ── 1. 정적 서버 ─────────────────────────────────────── */
/* ★ 2026-10-29 보안검토 1-5 — 127.0.0.1 전용 · 디코딩 실패 400 · ROOT 밖(../ · 심볼릭 링크) 403. test/static-server-safe.mjs 공용. */
const server = await startStaticServer(ROOT);
const PORT = server.address().port;
const BASE = `http://127.0.0.1:${PORT}`;
const API = "http://localhost:8787";

/* ── 2. 모의 데이터 ───────────────────────────────────── */
const kst = new Date(Date.now() + 9*3600e3);
const TODAY = kst.toISOString().slice(0,10);
const DAYCH = "일월화수목금토"[kst.getUTCDay()];
const daysAgo = n => new Date(Date.parse(TODAY) - n*86400e3).toISOString().slice(0,10);
const CLASSES = [
  { id:"c-song", name:"노래교실", term:"2026-2", day:DAYCH, time:"10:00-11:30", startTime:"10:00", endTime:"11:30", place:"3층 강당", tch:"김강사", mgr:"", cap:30, enr:5, wait:0 },
  { id:"c-yoga", name:"실버요가", term:"2026-2", day:DAYCH, time:"13:00-14:00", startTime:"13:00", endTime:"14:00", place:"2층 체육실", tch:"이강사", mgr:"", cap:20, enr:3, wait:0 },
  { id:"c-phone", name:"스마트폰초급", term:"2026-2", day:"월", time:"10:00-11:00", startTime:"10:00", endTime:"11:00", place:"1층 강의실", tch:"박강사", mgr:"", cap:15, enr:2, wait:0 },
];
const ROSTER = {
  "c-song": [
    { memberNo:"100001", name:"김영희", phone_tail:"1234", history:[{sessionDate:daysAgo(7),status:"출석"},{sessionDate:daysAgo(14),status:"결석"}] },
    { memberNo:"100002", name:"박순자", phone_tail:"5678", history:[{sessionDate:daysAgo(7),status:"결석"},{sessionDate:daysAgo(14),status:"결석"}] },
    { memberNo:"100003", name:"이말순", phone_tail:"9012", history:[{sessionDate:daysAgo(7),status:"출석"}] },
    { memberNo:"100004", name:"최복동", phone_tail:"", history:[] },
    { memberNo:"100005", name:"정옥분", phone_tail:"3456", history:[{sessionDate:daysAgo(7),status:"공결"}] },
  ],
  "c-yoga": [
    { memberNo:"200001", name:"강말자", phone_tail:"1111", history:[] },
    { memberNo:"200002", name:"오금순", phone_tail:"2222", history:[{sessionDate:daysAgo(7),status:"결석"}] },
    { memberNo:"200003", name:"한정자", phone_tail:"3333", history:[] },
  ],
  "c-phone": [
    { memberNo:"300001", name:"윤갑수", phone_tail:"4444", history:[] },
    { memberNo:"300002", name:"장복례", phone_tail:"5555", history:[] },
  ],
};
/* 서버 상태(모의) — 시나리오가 바꾼다 */
const STATE = { attendance:{}, iv:[], ivSeq:1, codeFail:0, mode:"ok", putFail:false, admin:true };
const CODES = { "c-song":"123456", "c-yoga":"654321", "c-phone":"111111" };
const INST = { name:"샘플복지관", slug:"sample", domain:"sample-center.example.org", hasLogo:false };

function rosterFor(id, admin){
  return (ROSTER[id]||[]).map(m => {
    const hist = [...m.history];
    const a = STATE.attendance[`${id}|${m.memberNo}`];
    if (a) hist.push({ sessionDate:TODAY, status:a.status, recordedAt:a.at });
    return { enrollmentId:`e-${m.memberNo}`, memberNo:m.memberNo, name:m.name, phoneTail: admin ? m.phone_tail : undefined,
      history: admin ? hist : hist.filter(h => h.sessionDate === TODAY) };
  });
}

async function mockApi(context, who){   /* who: {kind:"tch"|"adm"|"user"} */
  await context.route(`${API}/**`, async (route) => {
    const req = route.request(); const url = new URL(req.url()); const p = url.pathname; const m = req.method();
    const json = (o, status=200) => route.fulfill({ status, contentType:"application/json", headers:{"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"*","Access-Control-Allow-Methods":"*"}, body:JSON.stringify(o) });
    if (m === "OPTIONS") return json({ok:true});
    log(`    ↳ API ${m} ${p}${url.search} [${STATE.mode}]`);
    if (STATE.mode === "down") return route.fulfill({ status:502, contentType:"text/html", body:"<h1>502 Bad Gateway</h1>" });
    if (STATE.mode === "offline") return route.abort("connectionrefused");
    let mt;
    if (p === "/api/public/sample/classes") return json({ ok:true, day:DAYCH, institution:{ name:INST.name, slug:"sample", hasLogo:false }, classes: CLASSES.filter(c => c.day===DAYCH).map(({id,name,day,time,place,cap,enr}) => ({id,name,day,time,place,cap,enr})) });
    if (p === "/api/public/nope/classes") return json({ ok:false, error:"등록되지 않은 기관 주소입니다: nope" }, 404);
    if (p === "/api/public/sample/institution") return json({ ok:true, institution:{ name:INST.name, slug:"sample", hasLogo:false } });
    if (p === "/api/public/sample/instructor-codes/session" && m === "POST") {
      const b = req.postDataJSON();
      if (STATE.mode === "ratelimit") return json({ ok:false, error:"요청이 너무 잦습니다. 잠시 뒤에 다시 시도해 주세요." }, 429);
      if (STATE.mode === "expired") return json({ ok:false, error:"유효기간이 지난 코드입니다. 기관에 재발급을 요청하십시오." }, 403);
      if (CODES[b.classId] !== b.code) { STATE.codeFail++; return json({ ok:false, error:"선택한 수업의 코드가 아닙니다." }, 403); }
      const c = CLASSES.find(x=>x.id===b.classId);
      return json({ ok:true, token:"TCH-TOKEN", classId:c.id, className:c.name, day:c.day, time:c.time, place:c.place, tch:c.tch, exp:null });
    }
    if (p === "/api/me") return json({ ok:true, email: who.kind==="adm" ? "staff@sample-center.example.org" : "user@sample-center.example.org", name: who.kind==="adm" ? "담당직원" : "기관사용자", mode: who.kind, isDev:false, isAdmin: who.kind==="adm", needsSetup:false, institution: INST });
    if (p === "/api/institution" && m === "GET") return json({ ok:true, institution: INST });
    if (p === "/api/institution/admins") return json({ ok:true, admins:[{email:"staff@sample-center.example.org", role:"adm", addedAt:daysAgo(10)}] });
    if (p === "/api/institution/members") return json({ ok:true, members:[] });
    if (p === "/api/classes" && m === "GET") return json({ ok:true, classes: CLASSES });
    if ((mt = p.match(/^\/api\/classes\/([^/]+)\/roster$/))) {
      const c = CLASSES.find(x=>x.id===mt[1]); if (!c) return json({ok:false,error:"해당 classId 의 수업이 없습니다."},404);
      if (STATE.mode === "emptyroster") return json({ ok:true, scope:"today", class:c, roster:[] });
      return json({ ok:true, scope: who.kind==="adm"?"all":"today", class:c, roster: rosterFor(c.id, who.kind==="adm") });
    }
    if (p === "/api/attendance" && m === "PUT") {
      const b = req.postDataJSON();
      if (STATE.putFail) return json({ ok:false, error:"D1_ERROR: database is locked" }, 500);
      if (b.sessionDate > TODAY) return json({ ok:false, error:`아직 오지 않은 날짜(${b.sessionDate})의 출결은 저장할 수 없습니다. 오늘은 ${TODAY} 입니다.` }, 400);
      const skipped = [];
      for (const r of b.rows) { if (!(ROSTER[b.classId]||[]).some(x=>x.memberNo===r.memberNo)) { skipped.push(r.memberNo); continue; }
        if (!r.status) delete STATE.attendance[`${b.classId}|${r.memberNo}`]; else STATE.attendance[`${b.classId}|${r.memberNo}`] = { status:r.status, at:new Date().toISOString() }; }
      return json({ ok:true, classId:b.classId, sessionDate:b.sessionDate, saved:b.rows.length-skipped.length, skipped });
    }
    if (p === "/api/interventions" && m === "GET") { const d = url.searchParams.get("date") || TODAY; return json({ ok:true, date:d, items: STATE.iv.filter(i=>i.sessionDate===d) }); }
    if (p === "/api/interventions" && m === "POST") { const b = req.postDataJSON(); const it = { id: STATE.ivSeq++, classId:b.classId, memberNo:b.memberNo, sessionDate:b.sessionDate, action:b.action, recordedBy:"staff@sample-center.example.org", recordedAt:new Date().toISOString() }; STATE.iv.push(it); return json({ ok:true, item: it, items: STATE.iv.filter(i=>i.sessionDate===b.sessionDate) }); }
    if ((mt = p.match(/^\/api\/interventions\/(\d+)$/)) && m === "DELETE") { STATE.iv = STATE.iv.filter(i=>i.id!==+mt[1]); return json({ ok:true }); }
    if (p === "/api/instructor-codes") return json({ ok:true, codes: CLASSES.map(c=>({ classId:c.id, className:c.name, day:c.day, time:c.time, tch:c.tch, code:CODES[c.id], issuedAt:daysAgo(3), exp:null, expired:false })) });
    if (p === "/api/sms/config") return json({ ok:true, configured:true, config:{ serviceId:"ncp:sms:kr:1234", accessKey:"AB…", from:"0212345678", updatedAt:daysAgo(2), lastResult:null } });
    if (p === "/api/sms/policy") return json({ ok:true, policy:{ auto_on:0, delay_min:90, quiet_from:21, quiet_to:8, daily_max:50, staff_notify:0 } });
    if (p === "/api/sms/templates") return json({ ok:true, templates:{} });
    if (p === "/api/sms/result") return json({ ok:true, items:[] });
    if (p === "/api/push/config") return json({ ok:true, publicKey:"BOb-fake-key", subscribed:false, devices:1 });
    if (p === "/api/sync-key") return json({ ok:true, key:null, issuedAt:null, lastSeen:null });
    if (p === "/api/export/attendance") return json({ ok:true, rows:[] });
    return json({ ok:false, error:`(모의) 미구현 라우트: ${m} ${p}` }, 404);
  });
  /* 외부 SDK 차단 (오프라인 재현) */
  await context.route(/msal-browser|accounts\.google\.com|nid\.naver\.com|static\.nid\.naver\.com/, r => r.abort());
  /* W16 구현 선택 배선 — 정적 서버가 /wasm/tc-web.js 를 주므로 기본은 Rust 판(= 배포와 같다). TC_IMPL=js 면 그 파일만 404 로 막아 JS 판으로 돈다. */
  if (process.env.TC_IMPL === "js") await context.route(/\/wasm\/tc-web\.js(\?|$)/, r => r.fulfill({ status: 404, body: "" }));
}

/* ── 3. 측정 도우미 ───────────────────────────────────── */
const T = () => Date.now();
async function shot(page, name){ const f = path.join(OUT, "shots", name + ".png"); await page.screenshot({ path:f, fullPage:true }); return f; }
async function visibleText(page){ return page.evaluate(() => document.body.innerText.replace(/\n{2,}/g,"\n").trim()); }
async function firstFold(page){ /* 스크롤 없이 보이는 텍스트 (5초 규칙) */
  return page.evaluate(() => {
    const H = innerHeight, out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n; while ((n = walker.nextNode())) {
      const t = n.textContent.trim(); if (!t) continue;
      const el = n.parentElement; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
      if (cs.display==="none"||cs.visibility==="hidden"||r.width===0||r.height===0) continue;
      if (r.top < H && r.bottom > 0) out.push(t);
    }
    return out.join(" | ");
  });
}
async function overflow(page){ return page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth, overflow: document.documentElement.scrollWidth > innerWidth + 1 })); }
async function smallTargets(page, min=44){ /* 보이는 클릭 가능 요소 중 min px 미만 */
  return page.evaluate((min) => {
    const els = [...document.querySelectorAll("button, a[href], input, select, [role=button], .cell, .tcard")];
    const out = [];
    for (const el of els) {
      const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
      if (cs.display==="none"||cs.visibility==="hidden"||r.width===0||r.height===0) continue;
      if (el.closest("[hidden]")) continue;
      if (r.height < min || r.width < min) out.push({ tag: el.tagName.toLowerCase(), id: el.id, cls: el.className && String(el.className).slice(0,40), text: (el.innerText||el.value||el.getAttribute("aria-label")||"").trim().slice(0,30), w: Math.round(r.width), h: Math.round(r.height), fs: cs.fontSize });
    }
    return out;
  }, min);
}
async function smallFonts(page, minPx=14){
  return page.evaluate((minPx) => {
    const out = new Map();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n; while ((n = walker.nextNode())) {
      const t = n.textContent.trim(); if (!t) continue;
      const el = n.parentElement; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
      if (cs.display==="none"||cs.visibility==="hidden"||r.width===0||r.height===0||el.closest("[hidden]")) continue;
      const fs = parseFloat(cs.fontSize);
      if (fs < minPx) { const k = cs.fontSize; const a = out.get(k) || []; if (a.length < 6) a.push(t.slice(0,40)); out.set(k, a); }
    }
    return [...out.entries()].map(([fs, samples]) => ({ fs, samples }));
  }, minPx);
}
async function unnamedButtons(page){
  return page.evaluate(() => [...document.querySelectorAll("button")].filter(b => { const r=b.getBoundingClientRect(); if(!r.width||b.closest("[hidden]")) return false; return !(b.innerText.trim()||b.getAttribute("aria-label")||b.title); }).map(b => b.id || b.className));
}
function persona(name, ctx){ log(`\n══════ 페르소나: ${name} ══════\n${ctx}`); }
function step(s){ log(`\n▶ ${s}`); }

const dialogs = [];
function watchDialogs(page, accept=true){
  page.removeAllListeners("dialog");
  page.on("dialog", async d => { dialogs.push({ type:d.type(), msg:d.message() }); log(`    💬 ${d.type()}: ${d.message().replace(/\n/g," ⏎ ")}`); accept ? await d.accept() : await d.dismiss(); });
}
const pageErrors = [];

/* ── 진입 표지(노트 표지) 열기 ─────────────────────────
 * 첫 화면은 #entryNotebook 의 .intro-cover 가 덮고 있다. 이 표지는 타이머로 열리지 않고
 * 사람이 눌러야만 열리는 것이 설계이며, test/front-entry-cover-test.mjs 의
 * 'cover never opens itself on a timer' 검사가 그 설계를 못 박아 두고 있다.
 * 그래서 하네스가 대신 눌러 주지 않으면 이후 모든 클릭이
 * "<div class=\"intro-cover\"> … subtree intercepts pointer events" 로 막힌다.
 * → goto(..., networkidle) 뒤마다 이 헬퍼를 부른다.
 * 화면이 또 바뀌어 첫 클릭이 막히면 제일 먼저 여기(선택자·제거 조건)를 의심할 것.
 */
async function openCover(page){
  const cover = page.locator("#entryNotebook .intro-cover");
  /* 인증 콜백(?code=·#code=·?error=)으로 들어오면 표지가 아예 없다 — 조용히 지나간다 */
  if (!await cover.count().catch(()=>0)) return;
  await cover.click({ timeout: 3000 }).catch(()=>{});
  /* 표지는 넘김이 끝나면 #entryNotebook 째로 DOM 에서 사라진다(같은 검사 파일이 확인) */
  await page.waitForFunction(() => !document.getElementById("entryNotebook"), null, { timeout: 6000 }).catch(()=>{});
}

async function newPage(browser, profile, who){
  const context = await browser.newContext(profile === "mobile"
    ? { ...devices["iPhone 13"], locale:"ko-KR", timezoneId:"Asia/Seoul" }
    : { viewport:{ width:1280, height:800 }, locale:"ko-KR", timezoneId:"Asia/Seoul" });
  await mockApi(context, who);
  const page = await context.newPage();
  page.on("pageerror", e => { pageErrors.push(String(e)); log(`    ❗ pageerror: ${e}`); });
  page.on("console", m => { if (m.type()==="error") log(`    ⚠ console.error: ${m.text().slice(0,160)}`); });
  watchDialogs(page);
  return { context, page };
}

/* ══════════════════════════════════════════════════════ */
const browser = await chromium.launch();

/* ───── 시나리오 A. 강사 (첫 사용 · 휴대폰) ───── */
{
  persona("A. 강사 김○○ (68세, 노래교실, 개인 휴대폰, 첫 사용)", "기관에서 문자로 받은 주소와 6자리 코드만 갖고 있다. 설명을 들은 적 없다.");
  STATE.mode = "ok"; STATE.attendance = {};
  const { context, page } = await newPage(browser, "mobile", { kind:"tch" });
  step("A1. /sample 접속 — 5초 안에 목적을 알 수 있나");
  let t0 = T();
  await page.goto(`${BASE}/sample`, { waitUntil:"networkidle" }); await openCover(page);
  METRICS.A_load_ms = T() - t0;
  await page.waitForTimeout(600);
  const fold = await firstFold(page);
  log("  첫 화면(스크롤 전) 텍스트: " + fold.slice(0, 600));
  await shot(page, "A1-first-screen-mobile");
  const ov = await overflow(page); log("  가로 넘침: " + JSON.stringify(ov));
  if (ov.overflow) finding({ id:"A1-overflow", sev:"P2", title:"첫 화면 가로 스크롤 발생(모바일)", detail: JSON.stringify(ov) });
  const hasTitle = /오늘의 수업/.test(fold), hasAction = /코드|누르|담당/.test(fold);
  log(`  '오늘의 수업' 제목 보임=${hasTitle} · 다음 행동 안내 문구 보임=${hasAction}`);
  if (!hasAction) finding({ id:"A1-no-cta", sev:"P2", title:"로그인 전 첫 화면에 '다음에 무엇을 누르라'는 안내가 없다", detail:"강사가 수업 카드를 눌러야 한다는 것을 화면이 말하지 않는다. 카드가 버튼처럼 보이는지에 의존한다. 첫 화면 텍스트: " + fold.slice(0,300) });
  const footer = await page.locator("footer").innerText().catch(()=> "");
  log("  푸터: " + footer);
  if (/Entra|SSO/.test(footer)) finding({ id:"A1-footer-jargon", sev:"P3", title:"푸터에 개발 용어(Entra SSO·접근 4단) 노출", detail: footer });
  const sf = await smallFonts(page, 14); log("  14px 미만 글자: " + JSON.stringify(sf));
  METRICS.A_smallFonts_first = sf;
  const st = await smallTargets(page, 44); log("  44px 미만 터치 타깃: " + JSON.stringify(st));
  METRICS.A_smallTargets_first = st;

  step("A2. 수업 카드 누르기 → 코드 입력창");
  const cards = page.locator(".tcard[data-open]"); log("  오늘 수업 카드 수: " + await cards.count());
  const cardBox = await cards.first().boundingBox(); log("  카드 크기: " + JSON.stringify(cardBox));
  t0 = T();
  await cards.first().click();
  await page.waitForSelector("#gate.on", { timeout: 3000 });
  await shot(page, "A2-gate-modal-mobile");
  const gateDesc = await page.locator("#gateDesc").innerText(); log("  게이트 안내: " + gateDesc);
  const gateInput = page.locator("#gateInput");
  log("  input inputmode=" + await gateInput.getAttribute("inputmode") + " maxlength=" + await gateInput.getAttribute("maxlength") + " focused=" + await gateInput.evaluate(e => document.activeElement === e));
  const gbtn = await page.locator(".gaterow button").evaluateAll(bs => bs.map(b => { const r=b.getBoundingClientRect(); return { t:b.innerText, w:Math.round(r.width), h:Math.round(r.height), fs:getComputedStyle(b).fontSize }; }));
  log("  게이트 버튼: " + JSON.stringify(gbtn));
  if (gbtn.some(b => b.h < 44)) finding({ id:"A2-gate-btn-small", sev:"P2", title:"코드 입력창의 [취소]/[열기] 버튼 높이가 44px 미만", detail: JSON.stringify(gbtn) });

  step("A3. 코드 오류 — 틀린 코드 입력");
  await gateInput.fill("000000"); await page.locator("#gateOk").click();
  await page.waitForFunction(() => document.getElementById("gateErr").textContent.length > 0, null, { timeout: 4000 });
  let err = await page.locator("#gateErr").innerText(); log("  오류 문구: " + err);
  await shot(page, "A3-wrong-code-mobile");
  if (!/어떻게|담당자|다시|확인/.test(err)) finding({ id:"A3-err-no-remedy", sev:"P2", title:"코드 오류 문구에 해결 방법이 없다", detail: err });
  if (/\(\d\/5\)/.test(err)) finding({ id:"A3-err-counter", sev:"P3", title:"오류 문구의 '(1/5)' 표기가 어르신 강사에게 의미 전달이 약하다", detail: err + " — '5번 틀리면 잠깁니다'처럼 풀어 쓰는 편이 이해가 쉽다. 또 서버 실제 한도(IP당 8회/10분)와 화면 카운터(5회)가 다르다." });
  const errCs = await page.locator("#gateErr").evaluate(e => { const cs = getComputedStyle(e); return { fs: cs.fontSize, color: cs.color }; }); log("  오류 문구 스타일: " + JSON.stringify(errCs));
  if (parseFloat(errCs.fs) < 14) finding({ id:"A3-err-font", sev:"P2", title:"코드 오류 문구 글자가 14px 미만", detail: JSON.stringify(errCs) });

  step("A3b. 빈 값으로 [열기]");
  await gateInput.fill(""); await page.locator("#gateOk").click(); await page.waitForTimeout(200);
  log("  오류 문구: " + await page.locator("#gateErr").innerText());

  step("A4. 올바른 코드 → 출석부 진입");
  t0 = T();
  await gateInput.fill("123456"); await page.locator("#gateOk").click();
  await page.waitForFunction(() => !document.getElementById("page").hidden, null, { timeout: 6000 });
  await page.waitForTimeout(500);
  METRICS.A_gate_to_sheet_ms = T() - t0;
  await shot(page, "A4-sheet-mobile");
  const sheetFold = await firstFold(page); log("  출석부 첫 화면: " + sheetFold.slice(0, 700));
  const tabsVisible = await page.locator("#tabs .tab:not([hidden])").allInnerTexts(); log("  보이는 탭: " + JSON.stringify(tabsVisible));
  if (tabsVisible.length > 1) finding({ id:"A4-tabs-leak", sev:"P1", title:"강사 화면에 출석부 외 탭이 보인다", detail: JSON.stringify(tabsVisible) });
  const phoneLeak = await page.evaluate(() => /\d{4}/.test([...document.querySelectorAll("#t1 .tail, #t1 td")].map(e=>e.innerText).join(" ")) ? [...document.querySelectorAll("#t1 td")].map(e=>e.innerText).filter(t=>/\*{2,}|\d{4}$/.test(t)).slice(0,5) : []);
  log("  전화 뒷자리 흔적(강사 화면): " + JSON.stringify(phoneLeak));
  const cols = await page.evaluate(() => [...document.querySelectorAll("#t1 thead th, #t1 .sheet th")].map(t=>t.innerText.trim()).filter(Boolean)); log("  열 머리: " + JSON.stringify(cols));
  const cellsAll = await page.locator("#t1 .cell").count(); const cellsEnabled = await page.locator("#t1 .cell:not([disabled])").count(); log(`  출석 칸: 전체 ${cellsAll} · 누를 수 있는 칸 ${cellsEnabled}`);
  const cellBox = await page.locator("#t1 .cell:not([disabled])").first().boundingBox(); log("  칸 크기: " + JSON.stringify(cellBox));
  if (cellBox && (cellBox.height < 44 || cellBox.width < 44)) finding({ id:"A4-cell-small", sev:"P2", title:"출석 칸 터치 타깃 44px 미만", detail: JSON.stringify(cellBox) });
  const legend = await page.locator(".legend").innerText().catch(()=> "(없음)"); log("  범례: " + legend.replace(/\n/g," / "));
  const doneBtn = page.locator("#tchDone"); log("  제출 버튼: " + await doneBtn.innerText() + " " + JSON.stringify(await doneBtn.boundingBox()));
  const doneInFold = await doneBtn.evaluate(e => e.getBoundingClientRect().top < innerHeight); log("  제출 버튼이 스크롤 없이 보임=" + doneInFold);
  const tally = await page.locator(".tchtally").innerText().catch(()=> ""); log("  집계줄: " + tally.replace(/\n/g," / "));
  const sf2 = await smallFonts(page, 14); log("  14px 미만 글자(출석부): " + JSON.stringify(sf2)); METRICS.A_smallFonts_sheet = sf2;
  const ov2 = await overflow(page); log("  가로 넘침(출석부): " + JSON.stringify(ov2));
  const sheetScroll = await page.evaluate(() => { const w = document.querySelector("#sheetWrap, .sheetwrap, .tablewrap"); return w ? { sw:w.scrollWidth, cw:w.clientWidth } : null; }); log("  표 내부 스크롤: " + JSON.stringify(sheetScroll));

  step("A5. 첫 칸 누르기 — 상태 순환과 저장 피드백");
  const c0 = page.locator("#t1 .cell:not([disabled])").first();
  const seq = [];
  for (let i=0;i<4;i++){ await c0.click(); await page.waitForTimeout(350); seq.push(await page.locator("#t1 .cell:not([disabled])").first().evaluate(e => (e.getAttribute("aria-label")||e.title||e.className).slice(0,60))); }
  log("  순환: " + JSON.stringify(seq));
  await c0.click(); await page.waitForTimeout(400);           /* 출석 */
  const c1 = page.locator("#t1 .cell:not([disabled])").nth(1); await c1.click(); await page.waitForTimeout(150); await c1.click(); await page.waitForTimeout(400); /* 결석 */
  await shot(page, "A5-after-marks-mobile");
  log("  집계줄: " + (await page.locator(".tchtally").innerText().catch(()=> "")).replace(/\n/g," / "));
  const saveFeedback = await page.evaluate(() => document.body.innerText.match(/저장(됨|되었|하는 중)[^\n]{0,20}/g)); log("  저장 피드백 문구: " + JSON.stringify(saveFeedback));
  if (!saveFeedback) finding({ id:"A5-no-save-feedback", sev:"P2", title:"칸을 눌러도 '서버에 저장됐다'는 표시가 화면에 없다", detail:"셀 클릭은 write-through 로 즉시 서버 저장되지만 성공을 알리는 표시가 없어, 강사는 [제출]을 눌러야만 저장되는 줄 안다(실제로도 제출 전 나가면 confirm 이 '저장되어 있습니다' 라고 말한다 — 메시지 두 개가 서로 다른 모델을 말한다)." });

  step("A6. 저장 실패(서버 500) 시 되돌림과 문구");
  STATE.putFail = true;
  const c2 = page.locator("#t1 .cell:not([disabled])").nth(2);
  const before = await c2.evaluate(e => e.className); await c2.click(); await page.waitForTimeout(900);
  const after = await c2.evaluate(e => e.className);
  log(`  칸 class 전=${before} 후=${after} · 대화상자: ${JSON.stringify(dialogs.slice(-1))}`);
  STATE.putFail = false;
  const lastMsg = (dialogs.at(-1)||{}).msg||"";
  if (/D1_ERROR|database is locked/.test(lastMsg)) finding({ id:"A6-raw-error", sev:"P2", title:"저장 실패 안내에 서버 원문 오류(D1_ERROR…)가 그대로 노출", detail:lastMsg });

  step("A7. 미체크 인원 남기고 제출 → confirm 문구");
  dialogs.length = 0;
  watchDialogs(page, false);              /* 먼저 취소해서 문구만 본다 */
  await doneBtn.click(); await page.waitForTimeout(400);
  log("  confirm 문구: " + JSON.stringify(dialogs.at(-1)));
  const cmsg = (dialogs.at(-1)||{}).msg||"";
  if (cmsg.length > 160) finding({ id:"A7-confirm-long", sev:"P3", title:"제출 확인 대화상자 문구가 길다(" + cmsg.length + "자) — 브라우저 기본 confirm 이라 글자 크기·줄바꿈 조정 불가", detail: cmsg });
  watchDialogs(page, true);
  step("A8. 제출 확정 → 결과 알림 → 첫 화면 복귀");
  t0 = T();
  await doneBtn.click(); await page.waitForTimeout(900);
  log("  결과 대화상자: " + JSON.stringify(dialogs.slice(-2)));
  const backToClosed = await page.evaluate(() => !document.getElementById("closed").hidden);
  log("  첫 화면으로 복귀=" + backToClosed);
  await shot(page, "A8-after-submit-mobile");
  METRICS.A_total_taps = 1 + 1 + 1 + 6 + 2; /* 카드, 코드입력, 열기, 칸 6회, 제출+확인 */
  const savedNow = Object.keys(STATE.attendance).length; log("  서버에 저장된 출결 건수: " + savedNow);
  const afterText = await firstFold(page); log("  복귀 화면 텍스트: " + afterText.slice(0, 300));
  if (!/제출|완료|저장/.test(afterText)) finding({ id:"A8-no-persistent-success", sev:"P2", title:"제출 성공 안내가 alert 한 번뿐 — 닫으면 화면 어디에도 '오늘 제출 완료' 흔적이 없다", detail:"강사가 alert 를 급히 닫으면 제출됐는지 다시 확인할 길이 없다. 카드에 '제출 완료 10:32' 배지 같은 지속 표시가 필요." });

  step("A9. 다시 들어가면 이미 찍은 표시가 남아 있나(잠긴 칸 확인)");
  await cards.first().click(); await page.waitForSelector("#gate.on"); await page.locator("#gateInput").fill("123456"); await page.locator("#gateOk").click();
  await page.waitForFunction(() => !document.getElementById("page").hidden, null, { timeout: 6000 }); await page.waitForTimeout(400);
  const marks = await page.evaluate(() => [...document.querySelectorAll("#t1 .cell:not([disabled])")].map(e => (e.getAttribute("aria-label")||e.className).slice(0,40)));
  log("  재진입 시 칸 상태: " + JSON.stringify(marks));
  await shot(page, "A9-reenter-mobile");
  await context.close();
}

/* ───── 시나리오 B. 강사 — 장애·예외 ───── */
{
  persona("B. 강사 (같은 사람) — 장애·예외 상황", "서버 장애, 오프라인, 명단 없음, 잠금, 만료, 잘못된 주소");
  const runGate = async (mode, label, code="123456") => {
    STATE.mode = "ok";
    const { context, page } = await newPage(browser, "mobile", { kind:"tch" });
    await page.goto(`${BASE}/sample`, { waitUntil:"networkidle" }); await openCover(page); await page.waitForTimeout(300);
    STATE.mode = mode;
    await page.locator(".tcard[data-open]").first().click(); await page.waitForSelector("#gate.on");
    await page.locator("#gateInput").fill(code); await page.locator("#gateOk").click();
    await page.waitForTimeout(1500);
    const err = await page.locator("#gateErr").innerText().catch(()=> "");
    const entered = await page.evaluate(() => !document.getElementById("page").hidden);
    const gateOpen = await page.evaluate(() => document.getElementById("gate").classList.contains("on"));
    log(`  [${label}] 진입=${entered} 게이트열림=${gateOpen} 오류문구="${err}"`);
    await shot(page, `B-${label}`);
    await context.close();
    return { err, entered, gateOpen };
  };
  step("B1. 서버 502(HTML 응답)");
  let r = await runGate("down", "server-502");
  if (!/담당자|서버/.test(r.err)) finding({ id:"B1-502", sev:"P1", title:"서버 장애 시 강사에게 원인·해결 안내가 없다", detail:r.err });
  step("B2. 네트워크 끊김(오프라인) — 데모 코드로 빠지는지");
  r = await runGate("offline", "offline");
  if (r.entered) finding({ id:"B2-offline-enter", sev:"P0", title:"오프라인에서 코드가 '오프라인 경로'로 통과해 가짜 출석부에 진입", detail:"서버에 닿지 못하면 offlineGate() 가 로컬 CODES 로 검증한다. 진입=" + r.entered });
  else if (!/인터넷|연결|오프라인|네트워크/.test(r.err)) finding({ id:"B2-offline-msg", sev:"P1", title:"오프라인 시 오류 문구가 '코드 오류'처럼 읽힌다 — 인터넷 연결 문제라는 말이 없다", detail:r.err });
  step("B3. 요청 과다(429) 잠김");
  r = await runGate("ratelimit", "ratelimit");
  if (!/몇 분|10분|뒤에|잠시/.test(r.err)) finding({ id:"B3-429", sev:"P2", title:"잠김 안내에 '언제 다시 되는지'가 없다", detail:r.err });
  step("B4. 만료 코드");
  r = await runGate("expired", "expired");
  step("B5. 명단 0명인 수업");
  r = await runGate("emptyroster", "empty-roster");
  if (r.entered) {
    const { context, page } = await newPage(browser, "mobile", { kind:"tch" });
    STATE.mode = "ok"; await page.goto(`${BASE}/sample`, { waitUntil:"networkidle" }); await openCover(page); STATE.mode = "emptyroster";
    await page.locator(".tcard[data-open]").first().click(); await page.waitForSelector("#gate.on"); await page.locator("#gateInput").fill("123456"); await page.locator("#gateOk").click();
    await page.waitForFunction(() => !document.getElementById("page").hidden, null, { timeout: 6000 }); await page.waitForTimeout(400);
    const txt = await firstFold(page); log("  빈 명단 화면: " + txt.slice(0,400)); await shot(page, "B5-empty-roster-sheet");
    if (!/명단이 없|담당자|비어/.test(txt)) finding({ id:"B5-empty", sev:"P1", title:"명단 0명 수업에 들어가면 빈 표만 보이고 이유·조치 안내가 없다", detail:txt.slice(0,200) });
    dialogs.length = 0; await page.locator("#tchDone").click().catch(()=>{}); await page.waitForTimeout(600); log("  빈 명단 제출 시 대화상자: " + JSON.stringify(dialogs));
    await context.close();
  }
  STATE.mode = "ok";
  step("B6. 기관 주소 없이 루트(/) 접속");
  { const { context, page } = await newPage(browser, "mobile", { kind:"tch" });
    await page.goto(`${BASE}/`, { waitUntil:"networkidle" }); await openCover(page); await page.waitForTimeout(500);
    const txt = await firstFold(page); log("  루트 화면: " + txt.slice(0,500)); await shot(page, "B6-root-no-slug");
    const demoCards = await page.locator(".tcard[data-open]").count(); log("  데모 카드 수: " + demoCards);
    if (demoCards > 0) finding({ id:"B6-demo-cards", sev:"P1", title:"기관 주소 없이 들어오면 '데모 프로그램 A~' 가짜 수업 카드가 진짜처럼 보인다", detail:"안내문은 있으나 카드가 클릭되며, 강사가 주소를 잘못 받았을 때 가짜 수업으로 코드 입력을 시도하게 된다. 카드 " + demoCards + "장" });
    await context.close(); }
  step("B7. 존재하지 않는 기관 주소(/nope)");
  { const { context, page } = await newPage(browser, "mobile", { kind:"tch" });
    await page.goto(`${BASE}/nope`, { waitUntil:"networkidle" }); await openCover(page); await page.waitForTimeout(500);
    const txt = await firstFold(page); log("  /nope 화면: " + txt.slice(0,400)); await shot(page, "B7-unknown-slug"); await context.close(); }
  step("B8. 코드 5회 연속 오류 후 문구");
  { const { context, page } = await newPage(browser, "mobile", { kind:"tch" });
    await page.goto(`${BASE}/sample`, { waitUntil:"networkidle" }); await openCover(page); await page.locator(".tcard[data-open]").first().click(); await page.waitForSelector("#gate.on");
    for (let i=1;i<=6;i++){ await page.locator("#gateInput").fill("00000"+i); await page.locator("#gateOk").click(); await page.waitForTimeout(500); log(`  ${i}회: ` + await page.locator("#gateErr").innerText()); }
    await shot(page, "B8-five-fails");
    const okDisabled = await page.locator("#gateOk").isDisabled(); log("  6회째 [열기] 비활성=" + okDisabled);
    finding({ id:"B8-lock-mismatch", sev:"P2", title:"화면은 5회에 '시도가 많습니다'라고 하지만 실제 서버 한도는 10분 내 8회 — 화면 잠금이 새로고침으로 풀리고, 언제 풀리는지도 말하지 않는다", detail:"tchTries 는 메모리 변수. 서버 한도(IP 8/10분·수업 20·기관 60)와 화면 문구가 다르다." });
    await context.close(); }
}

/* ───── 시나리오 C. 담당 직원 (관리자 · PC) ───── */
{
  persona("C. 사회교육 담당 직원 (30대, 관리자, 사무실 PC)", "아침에 로그인해 어제·오늘 결석자를 확인하고 전화한 뒤 [연락함]을 누른다.");
  STATE.mode = "ok"; STATE.iv = [];
  STATE.attendance = { "c-song|100002": { status:"결석", at:new Date().toISOString() }, "c-song|100004": { status:"결석", at:new Date().toISOString() }, "c-song|100001": { status:"출석", at:new Date().toISOString() }, "c-yoga|200002": { status:"결석", at:new Date().toISOString() } };
  const { context, page } = await newPage(browser, "desktop", { kind:"adm" });
  await page.goto(`${BASE}/sample`, { waitUntil:"networkidle" }); await openCover(page); await page.waitForTimeout(300);
  step("C0. 로그인 화면(연결할까요? → 기관 계정으로 연결)");
  await page.locator("#askBtn").click(); await page.waitForTimeout(900);
  const loginTxt = await firstFold(page); log("  로그인 화면: " + loginTxt.slice(0, 600)); await shot(page, "C0-login-desktop");
  const provs = await page.locator("#provList button, #provList [role=button], #provList div").allInnerTexts().catch(()=>[]); log("  제공자 버튼: " + JSON.stringify(provs.filter(Boolean)));
  /* .catch() 가 붙어 있다 — #staffGateDesc 는 class="hint" 라서, 설명 줄글을 훑는 작업이
     실수로 이 요소까지 숨기면 여기서 하네스가 통째로 멈춘다. 이 요소는 role 에 따라 내용이
     바뀌는 **상태 문구**라 숨김 대상이 아니지만(제외 목록), 그물은 쳐 둔다. */
  const roleDesc = await page.locator("#staffGateDesc").innerText().catch(e => "(읽지 못함: " + String(e).split("\n")[0] + ")"); log("  역할 설명: " + roleDesc);
  if (/사용자/.test(loginTxt) && /관리자/.test(loginTxt)) finding({ id:"C0-role-toggle", sev:"P2", title:"로그인 화면의 '사용자 / 관리자' 토글은 실제 권한을 정하지 않는데(서버가 정함) 선택을 요구한다 — 직원이 '내가 어느 쪽이지?' 하고 멈춘다", detail: roleDesc });
  const originWarn = await page.locator("#originWarn").innerText().catch(()=> ""); if (originWarn) log("  origin 경고: " + originWarn);
  step("C1. SSO 완료 상태를 주입(토큰 모의) → 관리자 진입");
  let t0 = T();
  await page.evaluate(() => enterStaffSession({ name:"담당직원", role:"adm", provider:"ms", email:"staff@sample-center.example.org", token:"ADM-TOKEN" }));
  await page.waitForFunction(() => !document.getElementById("page").hidden, null, { timeout: 8000 });
  await page.waitForTimeout(1500);
  METRICS.C_login_to_page_ms = T() - t0;
  const tabs = await page.locator("#tabs .tab:not([hidden])").allInnerTexts(); log("  보이는 탭: " + JSON.stringify(tabs));
  await shot(page, "C1-admin-home-desktop");
  const homeFold = await firstFold(page); log("  관리자 첫 화면: " + homeFold.slice(0, 800));
  const codeBadges = await page.evaluate(() => [...document.querySelectorAll("#page .code")].map(e=>e.innerText).filter(Boolean)); log("  '.code' 배지(개발 표기): " + JSON.stringify(codeBadges.slice(0,12)));
  if (codeBadges.some(t => /S\d|주요 기능|D\d\d|1일 2회/.test(t))) finding({ id:"C1-dev-badges", sev:"P2", title:"운영 화면 제목 옆에 개발 문서 표기(S5·주요 기능 ①·S6 · 아침/오후 1일 2회 등)가 그대로 보인다", detail: JSON.stringify(codeBadges.slice(0,8)) });
  const pick = await page.locator("#sheetPick, select[id*=Pick]").first(); log("  수업 선택 요소: " + (await pick.count() ? await pick.evaluate(e => e.tagName + "#" + e.id + " 옵션 " + e.options.length) : "없음"));

  step("C2. [오늘의 확인] 탭 — 결석자 목록·조치 버튼");
  t0 = T();
  await page.locator('#tabs .tab[data-t="t2"]').click(); await page.waitForTimeout(700);
  const t2txt = await page.locator("#t2").innerText(); log("  t2 텍스트: " + t2txt.replace(/\n+/g," | ").slice(0, 900));
  await shot(page, "C2-today-check-desktop");
  const absRows = await page.locator("#absList .row, #absList li, #absList tr, #absList > div").count(); log("  결석 행 수: " + absRows);
  const ivBtns = await page.locator('#t2 [data-iv-act]').allInnerTexts(); log("  조치 버튼: " + JSON.stringify([...new Set(ivBtns)]));
  const pills = await page.locator("#t2 .pill").allInnerTexts(); log("  상태 pill: " + JSON.stringify(pills));
  if (pills.some(p => /V1|V2/.test(p))) finding({ id:"C2-pill-code", sev:"P2", title:"결석 상태 표시가 'V1 확인필요 / V2 연속결석' — V1·V2 는 내부 규칙 번호라 현장 용어가 아니다", detail: JSON.stringify([...new Set(pills)]) });
  if (t2txt.includes("S6") || /아침\(전일분\)/.test(t2txt)) finding({ id:"C2-title-jargon", sev:"P2", title:"'오늘의 확인' 제목 옆 'S6 · 아침(전일분)/오후(당일분) 1일 2회' 는 설계 메모 — 무엇을 하라는 뜻인지 직원이 알 수 없다", detail: "" });
  const dateHeaders = await page.evaluate(() => [...document.querySelectorAll("#t2 h3, #t2 .date, #t2 .dhead")].map(e=>e.innerText).slice(0,6)); log("  날짜/구분 머리: " + JSON.stringify(dateHeaders));
  const noPhone = await page.evaluate(() => [...document.querySelectorAll("#t2 .tail")].map(e=>e.innerText).slice(0,4)); log("  전화 뒷자리 표시(관리자): " + JSON.stringify(noPhone));
  const t2HasPhoneFull = /\d{3}-\d{3,4}-\d{4}/.test(t2txt); if (t2HasPhoneFull) finding({ id:"C2-phone-full", sev:"P0", title:"오늘의 확인 화면에 전체 전화번호 노출", detail:"" });
  if (!/전화|연락처|뒷자리/.test(t2txt)) finding({ id:"C2-no-phone-path", sev:"P1", title:"결석자에게 전화를 걸어야 하는 화면인데 연락처(뒷자리조차)로 가는 경로가 없다 — 직원은 다른 시스템에서 번호를 찾아야 한다", detail:"화면 텍스트에 전화/연락처 관련 단어 없음" });

  step("C3. [연락함] 누르기 → 서버 저장 → 표시 변화");
  const firstIv = page.locator('#t2 [data-iv-act="연락함"]').first();
  if (await firstIv.count()) {
    const rowBefore = await firstIv.evaluate(b => b.closest("div, li, tr").innerText); log("  행(전): " + rowBefore.replace(/\n/g," / "));
    t0 = T(); await firstIv.click(); await page.waitForTimeout(300);
    const pending = await page.locator("#t2 .ivrec.pend").count(); log("  '저장 중…' 표시 수: " + pending);
    await page.waitForTimeout(900);
    const rowAfter = await page.locator("#t2 .ivrec").first().evaluate(e => e.closest("div, li, tr").innerText).catch(()=> "(ivrec 없음)"); log("  행(후): " + rowAfter.replace(/\n/g," / "));
    await shot(page, "C3-after-contacted-desktop");
    const pillsAfter = await page.locator("#t2 .pill").allInnerTexts(); log("  pill(후): " + JSON.stringify(pillsAfter));
    if (!pillsAfter.includes("확인완료")) finding({ id:"C3-no-pill-change", sev:"P1", title:"[연락함] 뒤 상태 pill 이 바뀌지 않는다", detail: JSON.stringify(pillsAfter) });
    const undo = await page.locator("#t2 [data-iv-undo]").count(); log("  [취소] 버튼 수: " + undo);
    const more = page.locator("#t2 [data-iv-more]").first(); await more.click(); await page.waitForTimeout(200); log("  더보기 펼침 후 버튼: " + JSON.stringify(await page.locator('#t2 .ivmore:not([hidden]) [data-iv-act]').allInnerTexts()));
    const ivBtnBox = await page.locator('#t2 [data-iv-act]').first().boundingBox(); log("  조치 버튼 크기(PC): " + JSON.stringify(ivBtnBox));
    log("  서버 개입 기록: " + JSON.stringify(STATE.iv));
  } else finding({ id:"C3-no-iv-btn", sev:"P1", title:"결석 행에 조치 버튼이 그려지지 않았다", detail: t2txt.slice(0,300) });

  step("C4. [참여자 검색] 탭");
  await page.locator('#tabs .tab[data-t="t3"]').click(); await page.waitForTimeout(400);
  const t3 = await page.locator("#t3").innerText(); log("  t3: " + t3.replace(/\n+/g," | ").slice(0,500));
  const q = page.locator('#t3 input[type=search], #t3 input').first();
  if (await q.count()) { await q.fill("박순자"); await page.waitForTimeout(500); const res = await page.locator("#t3").innerText(); log("  검색 결과: " + res.replace(/\n+/g," | ").slice(0,600)); await shot(page, "C4-search-desktop");
    if (/\d{3}-\d{3,4}-\d{4}/.test(res)) finding({ id:"C4-phone", sev:"P0", title:"검색 결과에 전체 전화번호 노출", detail:"" }); }

  step("C5. [⚙ 관리] 탭 — 하위 탭 수와 이름");
  await page.locator('#tabs .tab[data-t="t6"]').click(); await page.waitForTimeout(500);
  const anav = await page.locator(".adminnav .anav").allInnerTexts(); log("  관리 하위 탭(" + anav.length + "): " + JSON.stringify(anav));
  await shot(page, "C5-admin-desktop");
  if (anav.length >= 9) finding({ id:"C5-too-many", sev:"P2", title:`관리 하위 탭이 ${anav.length}개 — 담당 직원의 일상 업무(문자·알림)와 개설 시 1회 작업(일괄 업로드·동기화 키·랜딩 문구·로컬 폴더)이 같은 줄에 섞여 있다`, detail: JSON.stringify(anav) });
  // ※ 옛 [알림 · 발송 규칙] 탭(#pPush)은 사라지고 [문자] 탭(#pSms) 안 접이식 구역 #smsRules 가 되었다.
  //    그래서 훑는 패널 목록에서 pPush 를 뺀다 — 없는 탭을 누르면 아래 점검이 통째로 조용히 빈다.
  for (const p of ["pSms","pCode","pSync","pFolder"]) {
    await page.locator(`.adminnav .anav[data-p="${p}"]`).click().catch(()=>{}); await page.waitForTimeout(500);
    // [문자] 탭은 <details> 6구역이다. 접힌 구역은 화면에 안 그려져 innerText 에 안 잡히므로,
    // ① 담당자가 처음 보는 양(기본 펼침 개수)을 먼저 재고 ② 전부 펼쳐 안을 읽는다.
    if (p === "pSms") {
      const grp = await page.evaluate(() => [...document.querySelectorAll("#pSms details.smsgrp")]
        .map(d => ({ id: d.id, nm: (d.querySelector("summary .smsgrp-nm")||{}).textContent || "", open: d.open })));
      const openCnt = grp.filter(g => g.open).length;
      log(`  [문자] 접이식 구역 ${grp.length}개 · 처음 펼쳐진 것 ${openCnt}개: ` + JSON.stringify(grp));
      METRICS.C5_smsGroups = { total: grp.length, openByDefault: openCnt, groups: grp };
      if (openCnt > 2) finding({ id:"C5-sms-too-open", sev:"P2", title:`[문자] 탭이 처음부터 ${openCnt}개 구역을 펼쳐 한 화면에 쏟아진다 — 오늘 쓸 두 개만 펼쳐져야 한다`, detail: JSON.stringify(grp) });
      // <details> 는 탭 버튼과 달라 click 으로 열리지 않는다 — open 을 직접 세운다.
      await page.evaluate(() => { document.querySelectorAll("#pSms details.smsgrp").forEach(d => { d.open = true; }); });
      await page.waitForTimeout(300);
    }
    const txt = await page.locator(`#${p}`).innerText().catch(()=> "(패널 없음)"); log(`  [${p}] ` + txt.replace(/\n+/g," | ").slice(0, 700));
    await shot(page, `C5-${p}-desktop`);
    // 소제목: 옛 구조의 <h3> 와 새 구조의 <summary> 를 함께 본다.
    const hs = await page.locator(`#${p} h3, #${p} h2, #${p} details.smsgrp > summary .smsgrp-nm`).allInnerTexts().catch(()=>[]); log(`   소제목: ` + JSON.stringify(hs));
  }
  // 옛 #pPush 패널 점검 자리 — 같은 내용을 #smsRules 구역에서 읽는다.
  await page.locator('.adminnav .anav[data-p="pSms"]').click().catch(()=>{}); await page.waitForTimeout(300);
  const rulesOpen = await page.evaluate(() => { const d = document.getElementById("smsRules"); if (!d) return null; d.open = true; return { open: d.open, len: (d.innerText||"").length }; });
  if (!rulesOpen || !rulesOpen.open || rulesOpen.len < 50) finding({ id:"C5-rules-unreachable", sev:"P1", title:"[문자] 탭 안 [알림 · 발송 규칙] 구역이 열리지 않거나 비어 있다 — 담당자가 발송 규칙에 손댈 길이 없다", detail: JSON.stringify(rulesOpen) });
  const pushTxt = await page.locator("#smsRules").innerText().catch(()=> "");
  log("  [알림 · 발송 규칙] 구역(" + JSON.stringify(rulesOpen) + "): " + pushTxt.replace(/\n+/g," | ").slice(0,700));
  await shot(page, "C5-smsRules-desktop");
  if (/SENS|KEK|VAPID|D1|slug/i.test(await page.locator("#t6").innerText())) finding({ id:"C5-jargon", sev:"P2", title:"관리 화면에 SENS·KEK·VAPID·D1·slug 같은 기술 용어가 담당자에게 그대로 보인다", detail: (await page.locator("#t6").innerText()).match(/[^\n]*(SENS|KEK|VAPID|D1|slug)[^\n]*/gi)?.slice(0,5).join(" | ") });
  const sf3 = await smallFonts(page, 13); log("  13px 미만 글자(관리): " + JSON.stringify(sf3).slice(0,600)); METRICS.C_smallFonts_admin = sf3;

  step("C6. 로그아웃 경로");
  const askVisible = await page.locator("#askBtn").isVisible(); const signout = await page.locator(".signout:visible, [data-out]:visible").allInnerTexts().catch(()=>[]); log(`  '연결할까요' 버튼 보임=${askVisible} · 로그아웃 요소: ${JSON.stringify(signout)}`);
  await context.close();
}

/* ───── 시나리오 C-m. 담당 직원 (휴대폰에서 오늘의 확인) ───── */
{
  persona("C-m. 담당 직원 — 외근 중 휴대폰으로 결석 확인·[연락함]", "푸시 알림을 받고 휴대폰으로 열었다.");
  STATE.mode = "ok"; STATE.iv = [];
  const { context, page } = await newPage(browser, "mobile", { kind:"adm" });
  await page.goto(`${BASE}/sample`, { waitUntil:"networkidle" }); await openCover(page); await page.waitForTimeout(300);
  await page.evaluate(() => enterStaffSession({ name:"담당직원", role:"adm", provider:"ms", email:"staff@sample-center.example.org", token:"ADM-TOKEN" }));
  await page.waitForFunction(() => !document.getElementById("page").hidden, null, { timeout: 8000 }); await page.waitForTimeout(1500);
  await shot(page, "Cm-admin-home-mobile");
  const ov = await overflow(page); log("  가로 넘침(관리자 홈 모바일): " + JSON.stringify(ov));
  const tabBoxes = await page.locator("#tabs .tab:not([hidden])").evaluateAll(bs => bs.map(b => { const r=b.getBoundingClientRect(); return { t:b.innerText, w:Math.round(r.width), h:Math.round(r.height), fs:getComputedStyle(b).fontSize, offscreen: r.right > innerWidth }; })); log("  탭 크기: " + JSON.stringify(tabBoxes));
  if (tabBoxes.some(t => t.offscreen)) finding({ id:"Cm-tabs-offscreen", sev:"P2", title:"모바일에서 상단 탭 일부가 화면 밖으로 밀려난다", detail: JSON.stringify(tabBoxes) });
  if (tabBoxes.some(t => t.h < 44)) finding({ id:"Cm-tabs-small", sev:"P2", title:"모바일 상단 탭 높이 44px 미만", detail: JSON.stringify(tabBoxes) });
  await page.locator('#tabs .tab[data-t="t2"]').click(); await page.waitForTimeout(700);
  await shot(page, "Cm-today-check-mobile");
  const ivBoxes = await page.locator('#t2 [data-iv-act]').evaluateAll(bs => bs.slice(0,4).map(b => { const r=b.getBoundingClientRect(); return { t:b.innerText, w:Math.round(r.width), h:Math.round(r.height), fs:getComputedStyle(b).fontSize }; })); log("  조치 버튼 크기(모바일): " + JSON.stringify(ivBoxes));
  if (ivBoxes.some(b => b.h < 44)) finding({ id:"Cm-iv-small", sev:"P2", title:"모바일에서 [연락함]·[대면함]·[보류] 버튼 높이 44px 미만 — 외근 중 한 손 조작에서 오터치 위험", detail: JSON.stringify(ivBoxes) });
  const ov2 = await overflow(page); log("  가로 넘침(오늘의 확인 모바일): " + JSON.stringify(ov2));
  const listScroll = await page.evaluate(() => { const w = document.getElementById("absList"); return w ? { sw:w.scrollWidth, cw:w.clientWidth, sh:w.scrollHeight, ch:w.clientHeight, maxH:getComputedStyle(w).maxHeight } : null; }); log("  absList 스크롤 영역: " + JSON.stringify(listScroll));
  if (listScroll && listScroll.sh > listScroll.ch + 2) finding({ id:"Cm-nested-scroll", sev:"P3", title:"결석 목록이 페이지 안 별도 스크롤 상자(.scroll)에 들어 있어 모바일에서 이중 스크롤이 생긴다", detail: JSON.stringify(listScroll) });
  const sf = await smallFonts(page, 14); log("  14px 미만 글자(모바일 오늘의 확인): " + JSON.stringify(sf).slice(0,700)); METRICS.Cm_smallFonts = sf;
  await page.locator('#tabs .tab[data-t="t1"]').click(); await page.waitForTimeout(600);
  await shot(page, "Cm-sheet-mobile");
  const ov3 = await overflow(page); log("  가로 넘침(관리자 출석부 모바일): " + JSON.stringify(ov3));
  await page.locator('#tabs .tab[data-t="t6"]').click(); await page.waitForTimeout(600);
  await shot(page, "Cm-admin-tab-mobile");
  const anavBoxes = await page.locator(".adminnav .anav").evaluateAll(bs => bs.map(b => { const r=b.getBoundingClientRect(); return { t:b.innerText, h:Math.round(r.height), off: r.right > innerWidth || r.left < 0 }; })); log("  관리 하위탭(모바일): " + JSON.stringify(anavBoxes));
  const ov4 = await overflow(page); log("  가로 넘침(관리 모바일): " + JSON.stringify(ov4));
  // 옛 [알림 · 발송 규칙] 탭은 [문자] 탭 안 접이식 #smsRules 구역이 되었다.
  await page.locator('.adminnav .anav[data-p="pSms"]').click(); await page.waitForTimeout(500);
  const grpM = await page.evaluate(() => [...document.querySelectorAll("#pSms details.smsgrp")].map(d => ({ id: d.id, open: d.open })));
  log(`  [문자] 구역(모바일) 처음 펼침 ${grpM.filter(g=>g.open).length}/${grpM.length}: ` + JSON.stringify(grpM));
  await shot(page, "Cm-sms-mobile");
  // <details> 는 클릭으로 열리지 않는다 — open 을 직접 세워야 안이 보인다.
  const rulesOpenM = await page.evaluate(() => { const d = document.getElementById("smsRules"); if (!d) return null; d.open = true; return { open: d.open }; });
  await page.waitForTimeout(400); await shot(page, "Cm-push-mobile");
  const pushTxt = await page.locator("#smsRules").innerText().catch(()=> "(구역 없음)");
  if (!rulesOpenM || !rulesOpenM.open) finding({ id:"Cm-rules-unreachable", sev:"P1", title:"모바일에서 [알림 · 발송 규칙] 구역이 열리지 않는다", detail: JSON.stringify(rulesOpenM) });
  log("  알림 · 발송 규칙 패널(모바일): " + pushTxt.replace(/\n+/g," | ").slice(0,500));
  await context.close();
}

/* ───── 시나리오 D. 기관 사용자(SSO, user 모드) ───── */
{
  persona("D. 기관 사용자 (SSO 로그인한 강사 겸 직원)", "메일 계정으로 로그인했지만 관리자가 아니다.");
  STATE.mode = "ok";
  const { context, page } = await newPage(browser, "mobile", { kind:"user" });
  await page.goto(`${BASE}/sample`, { waitUntil:"networkidle" }); await openCover(page); await page.waitForTimeout(300);
  await page.evaluate(() => enterStaffSession({ name:"기관사용자", role:"user", provider:"google", email:"user@sample-center.example.org", token:"USER-TOKEN" }));
  await page.waitForTimeout(800);
  const txt = await firstFold(page); log("  로그인 직후 화면: " + txt.slice(0,400)); await shot(page, "D1-user-after-login");
  /* ★ 2026-09-16 — 이 발견(D1-double-auth)의 판정 근거를 **설명(help) 상태와 떼어 놓았다.**
     예전에는 #pickClassHint 가 눈에 보이는지(isVisible)로만 판정했다. 그런데 그 안내는
     이제 .ui-explain 이라 **설명 OFF(기본값)에서 CSS 로 숨는다.** 그대로 두면 이 발견이
     조용히 사라졌을 것이다 — 이중 인증이 없어진 게 아니라 증거가 없어지는 것이라 훨씬 나쁘다.
     그래서 판정은 **앱 자신의 판단**(setAwaitingClassCode() 가 세우는 hidden 속성)으로 하고,
     설명을 켠 뒤의 실제 가시성은 따로 재서 기록만 한다. */
  const gate = await page.evaluate(() => {
    const el = document.getElementById("pickClassHint");
    if (!el) return { present:false };
    return { present:true, appShown: !el.hidden, marked: el.classList.contains("ui-explain"), text:(el.textContent||"").trim() };
  });
  const helpBefore = await page.locator("#pickClassHint").isVisible().catch(()=>false);
  await page.evaluate(() => document.getElementById("uiHelp")?.click());
  await page.waitForTimeout(200);
  const helpAfter = await page.locator("#pickClassHint").isVisible().catch(()=>false);
  await page.evaluate(() => document.getElementById("uiHelp")?.click());   /* 기본 상태(OFF)로 되돌린다 */
  await page.waitForTimeout(150);
  log(`  '담당 수업을 눌러 코드 입력' 안내: 앱이 띄움=${gate.appShown} · 설명마킹=${gate.marked} · 설명OFF 보임=${helpBefore} · 설명ON 보임=${helpAfter}`);
  if (gate.present && gate.marked && !helpAfter) finding({ id:"D1-hint-unreachable", sev:"P1", title:"설명 줄글로 마킹된 안내가 설명을 켜도 나타나지 않는다 — 마킹 규칙이 안 먹고 있다", detail: JSON.stringify(gate) });
  if (gate.appShown) finding({ id:"D1-double-auth", sev:"P2", title:"SSO 로그인한 기관 사용자도 다시 6자리 코드를 넣어야 출석부가 열린다 — 로그인이 무엇을 해 준 건지 알 수 없다", detail:"안내: 담당 수업을 눌러 출석부 코드를 입력하세요(설명 ON 에서 보임). 로그인 = 감사 이력에 이메일을 남기는 용도인데 화면은 그 사실을 말하지 않는다." });
  const tabs = await page.locator("#tabs .tab:not([hidden])").allInnerTexts(); log("  보이는 탭: " + JSON.stringify(tabs));
  await context.close();
}

/* ───── 시나리오 E. 접근성·일관성 정적 점검 ───── */
{
  persona("E. 공통 점검", "접근성 이름·용어 일관성·다크모드");
  STATE.mode = "ok";
  const { context, page } = await newPage(browser, "desktop", { kind:"adm" });
  await page.goto(`${BASE}/sample`, { waitUntil:"networkidle" }); await openCover(page);
  const un = await unnamedButtons(page); log("  이름 없는 버튼(첫 화면): " + JSON.stringify(un));
  const lang = await page.evaluate(() => document.documentElement.lang); log("  html lang=" + lang);
  const terms = await page.evaluate(() => { const t = document.documentElement.outerHTML; const c = s => (t.match(new RegExp(s,"g"))||[]).length; return { 참여자:c("참여자"), 회원:c("회원"), 어르신:c("어르신"), 수강생:c("수강생"), 강사:c("강사"), 담당자:c("담당자"), 관리자:c("관리자"), 직원:c("직원"), 출석체크:c("출석체크"), "출석 체크":c("출석 체크"), 출석부:c("출석부"), 결석계:c("결석계"), 공결:c("공결"), 문자:c("문자"), SMS:c("SMS"), 알림:c("알림"), 푸시:c("푸시") }; });
  log("  용어 빈도(HTML 전체): " + JSON.stringify(terms)); METRICS.terms = terms;
  finding({ id:"E1-terms", sev:"P2", title:"같은 대상을 부르는 말이 섞여 있다 — 참여자/회원, 담당자/관리자/직원, 출석체크/출석 체크, 문자/SMS", detail: JSON.stringify(terms) });
  await page.emulateMedia({ colorScheme:"dark" }); await page.waitForTimeout(200); await shot(page, "E-dark-first"); await page.emulateMedia({ colorScheme:"light" });
  await context.close();
}

/* ───── 시나리오 F. 설명(help) ON/OFF 훑기 ─────
 * 2026-09-16 신규. 나머지 시나리오는 전부 **설명 OFF 기본 상태**만 본다. 그래서
 * "설명을 켰을 때 실제로 글이 나타나는가" 를 아무도 보지 않는 구멍이 있었다.
 * JSDOM 검사(front-semester-test)가 규칙 자체는 지키지만, 그것은 레이아웃을 계산하지
 * 못한다 — 켠 뒤에 글이 겹치거나 화면을 밀어내는지는 실브라우저로만 보인다.
 * 여기서는 ① OFF 에서 설명이 없고 ② ON 에서 나타나며 ③ 제외 목록(상태·오류·경고·빈
 * 상태)은 OFF 에서도 남고 ④ 법적 고지는 양쪽에서 닿는다는 것을 실제 픽셀로 확인한다. */
{
  persona("F. 설명(help) 토글", "같은 화면을 설명 OFF·ON 두 상태로 훑는다.");
  STATE.mode = "ok";
  STATE.attendance = { "c-song|100002": { status:"결석", at:new Date().toISOString() } };
  const { context, page } = await newPage(browser, "desktop", { kind:"adm" });
  await page.goto(`${BASE}/sample`, { waitUntil:"networkidle" }); await openCover(page); await page.waitForTimeout(300);
  await page.evaluate(() => enterStaffSession({ name:"담당직원", role:"adm", provider:"ms", email:"staff@sample-center.example.org", token:"ADM-TOKEN" }));
  await page.waitForFunction(() => !document.getElementById("page").hidden, null, { timeout: 8000 });
  await page.waitForTimeout(1200);

  /* 화면에 실제로 그려진(=조상까지 살아 있는) .ui-explain 수를 센다 */
  const sweep = () => page.evaluate(() => {
    const seen = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const marked = [...document.querySelectorAll(".ui-explain")];
    const legal = document.getElementById("legalCredits");
    return {
      helpOn: document.body.classList.contains("ui-help-on"),
      toggleLabel: (document.getElementById("uiHelp")?.textContent || "").trim(),
      marked: marked.length,
      markedVisible: marked.filter(seen).length,
      /* 제외 목록 — 설명 상태와 무관하게 남아야 한다 */
      statusPresent: document.querySelectorAll('[role="status"]').length,
      /* 빈 <p role=status> 는 높이가 0 이라 '보임' 으로 안 잡힌다 — 글자가 든 것만 센다 */
      statusVisible: [...document.querySelectorAll('[role="status"]')].filter(e => (e.textContent||"").trim() && seen(e)).length,
      gerrPresent: document.querySelectorAll('.gerr[role="alert"]').length,
      badVisible: [...document.querySelectorAll(".bad")].filter(seen).length,
      legalPresent: !!legal,
      legalVisible: !!legal && seen(legal),
      legalSummary: (document.getElementById("legalCreditsTitle")?.textContent || "").trim(),
    };
  });

  step("F1. 설명 OFF (기본 상태) — 붙박이 설명 줄글이 없어야 한다");
  await page.locator('#tabs .tab[data-t="t6"]').click(); await page.waitForTimeout(800);
  const off1 = await sweep(); log("  OFF: " + JSON.stringify(off1)); await shot(page, "F1-help-off-admin");
  if (off1.markedVisible > 0) finding({ id:"F1-explain-leaks", sev:"P1", title:"설명 OFF 인데 설명 줄글이 그대로 보인다", detail:`보이는 .ui-explain ${off1.markedVisible}개` });
  if (!off1.legalVisible) finding({ id:"F1-legal-unreachable", sev:"P0", title:"법적 고지 모아 보기 구역이 설명 OFF 에서 닿지 않는다", detail: JSON.stringify(off1) });

  step("F2. 설명 ON — 같은 자리에 설명이 나타나야 한다");
  await page.locator("#uiHelp").click(); await page.waitForTimeout(500);
  const on1 = await sweep(); log("  ON : " + JSON.stringify(on1)); await shot(page, "F2-help-on-admin");
  if (!on1.helpOn) finding({ id:"F2-toggle-dead", sev:"P0", title:"설명 버튼을 눌러도 body.ui-help-on 이 붙지 않는다", detail: JSON.stringify(on1) });
  if (on1.markedVisible === 0) finding({ id:"F2-explain-never-shows", sev:"P0", title:"설명을 켜도 설명 줄글이 한 줄도 나타나지 않는다 — 숨기기만 하고 되돌리지 못한다", detail: JSON.stringify(on1) });
  if (on1.statusVisible < off1.statusVisible) finding({ id:"F2-status-lost", sev:"P1", title:"설명을 켰더니 상태 문구(role=status)가 오히려 줄었다", detail:`OFF ${off1.statusVisible} → ON ${on1.statusVisible}` });
  if (!on1.legalVisible) finding({ id:"F2-legal-unreachable", sev:"P0", title:"법적 고지 모아 보기 구역이 설명 ON 에서 닿지 않는다", detail: JSON.stringify(on1) });

  step("F3. 다시 OFF — 껐다 켜도 상태가 어긋나지 않아야 한다");
  await page.locator("#uiHelp").click(); await page.waitForTimeout(500);
  const off2 = await sweep(); log("  OFF(재) : " + JSON.stringify(off2));
  if (off2.markedVisible !== off1.markedVisible || off2.helpOn) finding({ id:"F3-toggle-asymmetric", sev:"P1", title:"설명을 껐다 켰다 하면 첫 OFF 상태로 돌아오지 않는다", detail: JSON.stringify({ off1, off2 }) });

  step("F4. 법적 고지 펼쳐 읽기 — 설명 OFF 상태에서");
  const legalText = await page.evaluate(() => {
    /* 2026-09-18 — <details> 에서 버튼+[hidden] 으로 바뀌었다. 실제 사용자처럼 눌러서 편다. */
    const b = document.getElementById("legalOpen"); if (!b) return null;
    if (b.getAttribute("aria-expanded") !== "true") b.click();
    return document.getElementById("legalCredits").innerText;
  });
  log("  법적 고지 본문(앞 700자): " + String(legalText).replace(/\n+/g, " | ").slice(0, 700));
  await shot(page, "F4-legal-credits");
  for (const must of ["전화번호", "AI", "알림", "실명"]) {
    if (!String(legalText).includes(must)) finding({ id:"F4-legal-missing-" + must, sev:"P1", title:`법적 고지 모아 보기에 '${must}' 관련 고지가 없다`, detail:"" });
  }
  await context.close();
}

await browser.close(); server.close();
fs.writeFileSync(path.join(OUT, "findings.json"), JSON.stringify({ findings: FINDINGS, metrics: METRICS, dialogs, pageErrors }, null, 2));
fs.writeFileSync(path.join(OUT, "log.txt"), LOG.join("\n"));
log(`\n완료 — 발견 ${FINDINGS.length}건 · 페이지 오류 ${pageErrors.length}건 · 스크린샷 ${fs.readdirSync(path.join(OUT,"shots")).length}장`);
