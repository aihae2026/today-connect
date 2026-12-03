/*
 * 프론트 — 기관 분리 · 첫 화면 가짜 데이터 금지 · 로그인 버튼 통일 검사 (2026-09-17 신규)
 *
 * 정본(deploy/index.html)을 JSDOM 으로 통째로 띄워 검사한다. front-semester-test.mjs 와 같은
 * 방식이다 — 복사본을 두지 않는 이유도 같다(복사본은 곧 낡는다).
 *
 * 왜 있나 — 이 세 가지는 전부 "돌려놓기 쉬운" 수정이라, 그물이 없으면 다음 사람이 무심코
 * 되돌린다. 실제로 겪은 것들이다:
 *
 *   ① 실기관 주소에서 데모 시드를 그렸다.
 *      /demo(수업 0건)를 열면 로그인 전 첫 화면에 "데모 프로그램 A·B·C…" 카드가 먼저 떴다.
 *      CLASSES 초기값이 SEED_CLASSES 였고, 서버 응답이 온 뒤에야 비워졌기 때문이다.
 *      느린 회선에서는 오래 보이고, 평가자 눈에는 "제품에 가짜 데이터가 들어 있다" 로 보인다.
 *   ② STORE 캐시가 기관별로 갈리지 않았다.
 *      /sample 와 /demo 는 같은 오리진이라 같은 localStorage 를 쓴다. 같은 브라우저로 /sample 를 먼저
 *      열었던 사람이 /demo 를 열면 **샘플복지관의 수업 목록**이 떴다.
 *   ③ 로그인 버튼 셋 중 Google 만 폭·테두리·정렬이 달랐다(GSI 가 제 버튼을 그렸다).
 *
 * 여기서 지키려는 것:
 *   1절  실기관 슬러그 — 첫 페인트에 "데모 프로그램" 이 화면에 없다(서버 응답 전)
 *   2절  서버가 classes:[] 를 주면 "오늘 열리는 수업이 없습니다" 가 뜬다(시드가 아니라)
 *   3절  서버가 준 수업만 그린다
 *   4절  ★ /sample 데이터를 STORE 에 심어 둔 채 /demo 로 열면 sample 수업명이 화면에 없다
 *   5절  같은 기관(/sample)이면 그 캐시를 그대로 쓴다 — 무조건 지우는 것이 아니다
 *   6절  글씨 크기 설정(todaysconnection.ui.v1)은 기관이 바뀌어도 살아남는다
 *   7절  슬러그가 없는 주소·LOCAL_DEMO 에서는 시드가 그대로 동작한다(데모 모드를 안 망쳤다)
 *   8절  로그인 버튼 세 개가 같은 class·구조를 갖는다
 *
 * 실행: node test/front-tenant-isolation-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import { renderedIndex, withTestClientIds } from "./rendered-index-_harness.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../backend-base/package.json"));
const { JSDOM, VirtualConsole } = require("jsdom");
const html = renderedIndex(withTestClientIds());   /* 공개 예시 설정은 client ID 가 비어 로그인 버튼이 안 그려진다 — 빈 것만 가짜로 채운다 */   /* 설정 값(등록 원본·기관 꾸밈)을 채운 화면 — test/rendered-index-_harness.mjs */

const STORE_KEY = "todaysconnection.v1";
const UI_KEY = "todaysconnection.ui.v1";

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

/* 오늘 요일 — 정본의 todayKstISO()/TODAY.day 와 같은 잣대로 "오늘 열리는 수업" 을 만든다. */
const todayKstISO = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
const TODAY_ISO = todayKstISO();
const TODAY_WD = "일월화수목금토"[new Date(TODAY_ISO + "T00:00:00Z").getUTCDay()];

/* 검사용 다리 — 정본에 시험용 갈고리를 남기지 않는다. 정본 뒤에 붙인 또 하나의 클래식
   스크립트라 최상위 const/let(CLASSES·STORE·SEED_ALLOWED…)이 그대로 보인다. */
const BRIDGE = `
<script>
window.isoTest = {
  slug(){ return INST_SLUG; },
  seedAllowed(){ return SEED_ALLOWED; },
  loading(){ return PUBLIC_LOADING; },
  classNames(){ return CLASSES.map(c => c.name); },
  stored(){ return STORE.read(); },
  rawStored(){ return STORE.raw(); },
  owner(){ return STORE.owner(); },
  purged(){ return STORE_INST_PURGED; },
  codes(){ return CODES; },
  publicText(){ return document.getElementById("closed").textContent.replace(/\\s+/g," ").trim(); },
  notice(){ const el = document.getElementById("publicNotice"); return el && !el.hidden ? el.textContent : ""; },
  load(){ return loadPublicClasses(); },
  bodyClass(){ return document.body.className; },
  syncKey(n){ return syncKey(n); },
  providers(){ msalInitDone = true; googleInitDone = true; renderProviders();
    return [...document.querySelectorAll("#provList .ssobtn")].map(el => ({
      cls: el.className, tag: el.tagName, text: el.textContent.replace(/\\s+/g," ").trim(),
      marks: el.querySelectorAll("svg.provmark").length,
      labels: el.querySelectorAll("span.ssolabel").length,
      prov: el.dataset.prov || (el.closest(".ssoslot") ? "google" : ""),
    }));
  },
  gsiHolder(){ const h = document.getElementById("googleBtnHolder");
    return h ? { inSlot: !!h.closest(".ssoslot"), cls: h.className } : null; },
};
</script>`;

/* 페이지를 하나 띄운다.
   fetch 는 검사가 시나리오마다 갈아 끼운다 — 응답을 **영원히 미루면** 느린 회선의 첫 페인트가
   그대로 재현된다(이 검사의 1절·4절이 보는 자리다). */
function open({ url, store, ui, fetchImpl }) {
  const scriptErrors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => scriptErrors.push(String((e && e.message) || e)));
  const dom = new JSDOM(html + BRIDGE, {
    url, runScripts: "dangerously", pretendToBeVisual: true, virtualConsole,
    beforeParse(w) {
      IMPL.win(w);
      w.addEventListener("error", (e) => scriptErrors.push(String((e && e.error && e.error.message) || e.message || e)));
      try {
        if (store) w.localStorage.setItem(STORE_KEY, JSON.stringify(store));
        if (ui) w.localStorage.setItem(UI_KEY, JSON.stringify(ui));
      } catch (e) { scriptErrors.push("localStorage 준비 실패: " + e.message); }
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      w.scrollTo = () => {};
      w.alert = () => {};
      w.confirm = () => true;
      w.fetch = fetchImpl || (() => new Promise(() => {}));   /* 기본: 영원히 대기(느린 회선) */
    },
  });
  return { dom, w: dom.window, T: dom.window.isoTest, errors: scriptErrors };
}

/* 서버가 이 응답을 준다고 치고 공개 목록을 다시 부른다. */
const respond = (payload) => async () => ({ ok: true, json: async () => payload });

const YH_CLASS = { id: "sample-1", name: "샘플 수요 요가", day: TODAY_WD, time: "10:00-11:00",
  place: "샘플 3층", cap: 12, enr: 5, wait: 0,
  rows: [{ name: "샘플참여자", memberNo: "YH001", tail: "1234", hist: ["", "", "", "", "", ""] }] };
const YH_STORE = {
  classes: [YH_CLASS],
  codes: { "sample-1": { code: "654321", exp: null, issued: "2026-09-16" } },
  termCalendar: { terms: [{ name: "샘플 2학기", from: "2026-09-01", to: "2026-12-31" }], classOverrides: {} },
  absTpl: "샘플복지관입니다. {이름}님 결석 확인 부탁드립니다.",
  sent: [{ to: "0100000", at: "2026-09-16" }],
  /* 기기 취향 — 기관이 바뀌어도 살아남아야 하는 칸들이다 */
  text: { t1: "샘플 출석부" }, colors: { cover: "#123456" },
  structTitles: { brand: "샘플 브랜드" }, layoutSpacing: { gap: 7 },
  _inst: "sample",
};

/* ═════════════════════════════════════════════════════════════════════════ */
section("1. 실기관 슬러그 — 첫 페인트에 데모 시드가 없다 (서버 응답 전)");
{
  const { dom, w, T, errors } = open({ url: "https://app.example.org/demo" });
  ok("정본이 오류 없이 뜬다", errors.length === 0, errors.join(" | "));
  ok("INST_SLUG 를 주소에서 읽는다", T.slug() === "demo", String(T.slug()));
  ok("★ 실기관 주소에서는 시드를 쓰지 않는다 (SEED_ALLOWED=false)", T.seedAllowed() === false);
  ok("★ 첫 페인트 화면에 '데모 프로그램' 이 없다", !T.publicText().includes("데모 프로그램"), T.publicText().slice(0, 160));
  ok("★ CLASSES 에 시드가 들어가지 않았다", T.classNames().length === 0, JSON.stringify(T.classNames()));
  ok("서버 응답 전에는 '불러오는 중' 상태다", T.loading() === true);
  ok("빈 상태 상자가 '불러오는 중' 을 말한다", T.publicText().includes("수업 목록을 불러오는 중입니다"), T.publicText().slice(0, 160));
  ok("'오늘 열리는 수업이 없습니다' 라고 단정하지 않는다", !T.publicText().includes("오늘 열리는 수업이 없습니다"));
  ok("안내문도 기다리는 이유를 적는다", T.notice().includes("불러오는 중"), T.notice());
  dom.window.close();
}

section("2. 서버가 classes:[] 를 주면 — '오늘 열리는 수업이 없습니다' (시드가 아니라)");
{
  const { dom, w, T } = open({ url: "https://app.example.org/demo" });
  w.fetch = respond({ ok: true, classes: [], institution: { name: "예시기관", textSize: "normal" } });
  await T.load();
  ok("불러오는 중 상태가 내려갔다", T.loading() === false);
  ok("'오늘 열리는 수업이 없습니다' 가 뜬다", T.publicText().includes("오늘 열리는 수업이 없습니다"), T.publicText().slice(0, 200));
  ok("★ 그래도 '데모 프로그램' 은 없다", !T.publicText().includes("데모 프로그램"));
  dom.window.close();
}

section("3. 서버가 준 수업만 그린다");
{
  const { dom, w, T } = open({ url: "https://app.example.org/demo" });
  w.fetch = respond({ ok: true, institution: { name: "예시기관" }, classes: [
    { id: "demo-1", name: "커넥트 코딩교실", day: TODAY_WD, time: "13:00-14:00", place: "본관", cap: 20, enr: 4, recurrence: "weekly" },
  ] });
  await T.load();
  ok("서버 수업이 화면에 뜬다", T.publicText().includes("커넥트 코딩교실"), T.publicText().slice(0, 200));
  ok("★ '데모 프로그램' 은 없다", !T.publicText().includes("데모 프로그램"));
  ok("불러오는 중 상태가 내려갔다", T.loading() === false);
  dom.window.close();
}

section("4. ★ /sample 캐시를 심어 둔 채 /demo 로 열면 — sample 것이 하나도 안 보인다");
{
  const { dom, w, T } = open({ url: "https://app.example.org/demo", store: YH_STORE });
  const screen = T.publicText();
  ok("★ sample 수업명이 화면에 없다", !screen.includes("샘플 수요 요가"), screen.slice(0, 200));
  ok("★ sample 참여자 이름도 화면에 없다", !screen.includes("샘플참여자"));
  ok("★ CLASSES 가 비어 있다", T.classNames().length === 0, JSON.stringify(T.classNames()));
  ok("★ STORE.read() 가 남의 기관 수업을 돌려주지 않는다", T.stored().classes === undefined);
  ok("★ 남의 기관 강사 코드도 돌려주지 않는다", T.stored().codes === undefined);
  ok("★ 남의 기관 학사일정도 돌려주지 않는다", T.stored().termCalendar === undefined);
  ok("★ 남의 기관 문자 문안·발송 이력도 돌려주지 않는다", T.stored().absTpl === undefined && T.stored().sent === undefined);
  ok("CODES 에 sample 코드가 실리지 않았다", Object.keys(T.codes()).length === 0, JSON.stringify(T.codes()));

  /* 읽기만 막는 것이 아니라 기기에서 실제로 지운다 — 남겨 두면 참여자 실명이 그대로 남는다. */
  const raw = JSON.parse(w.localStorage.getItem(STORE_KEY));
  ok("★ 지운 것이 있었다고 보고한다", T.purged() === true);
  ok("★ localStorage 에서 sample 수업이 실제로 지워졌다", !("classes" in raw), Object.keys(raw).join(","));
  ok("★ 강사 코드·학사일정·문자 이력도 지워졌다",
    !("codes" in raw) && !("termCalendar" in raw) && !("sent" in raw) && !("absTpl" in raw), Object.keys(raw).join(","));
  ok("★ 저장본 주인이 현재 기관으로 다시 적힌다", raw._inst === "demo", String(raw._inst));
  ok("기기 취향(글자·색·간격·구조명)은 남는다",
    raw.text && raw.colors && raw.structTitles && raw.layoutSpacing, Object.keys(raw).join(","));
  ok("기기 취향은 읽기에서도 그대로 나온다", T.stored().colors && T.stored().colors.cover === "#123456");

  /* IndexedDB 캐시도 기관을 끼워 자리를 나눈다 */
  ok("★ IDB 캐시 키에 기관이 들어간다", T.syncKey("classes") === "demo::classes", T.syncKey("classes"));
  dom.window.close();
}

section("5. 같은 기관(/sample)이면 그 캐시를 그대로 쓴다 — 무조건 지우는 것이 아니다");
{
  const { dom, w, T } = open({ url: "https://app.example.org/sample", store: YH_STORE });
  ok("자기 기관 수업은 화면에 그대로 뜬다", T.publicText().includes("샘플 수요 요가"), T.publicText().slice(0, 200));
  ok("STORE.read() 가 자기 기관 수업을 돌려준다", Array.isArray(T.stored().classes) && T.stored().classes.length === 1);
  ok("자기 기관 강사 코드도 살아 있다", !!T.codes()["sample-1"]);
  ok("지울 것이 없었다고 보고한다", T.purged() === false);
  ok("localStorage 의 수업이 그대로다", "classes" in JSON.parse(w.localStorage.getItem(STORE_KEY)));
  ok("IDB 캐시 키는 sample 자리다", T.syncKey("classes") === "sample::classes", T.syncKey("classes"));
  dom.window.close();
}

section("6. 글씨 크기(todaysconnection.ui.v1)는 기관이 바뀌어도 살아남는다");
{
  const { dom, w, T } = open({ url: "https://app.example.org/demo", store: YH_STORE, ui: { textSize: 2, seenDefault: 0 } });
  ok("★ 기관이 바뀌어도 '아주 크게' 가 유지된다", T.bodyClass().includes("tsize-xl"), T.bodyClass());
  ok("★ 기기 설정 키가 지워지지 않았다", JSON.parse(w.localStorage.getItem(UI_KEY)).textSize === 2);
  ok("(대조) 같은 판에서 업무 데이터는 지워졌다", !("classes" in JSON.parse(w.localStorage.getItem(STORE_KEY))));
  dom.window.close();
}

section("7. 시드가 살아야 하는 자리 — 슬러그 없는 주소 · LOCAL_DEMO");
{
  const { dom, T } = open({ url: "https://app.example.org/" });
  ok("슬러그가 없으면 시드를 쓴다 (SEED_ALLOWED=true)", T.seedAllowed() === true);
  ok("데모 시드 카드가 그대로 그려진다", T.publicText().includes("데모 프로그램"), T.publicText().slice(0, 160));
  ok("'불러오는 중' 상태로 굳지 않는다", T.loading() === false);
  ok("주소가 필요하다는 안내가 뜬다", T.notice().includes("기관 주소가 필요합니다"), T.notice());
  dom.window.close();
}
{
  const { dom, T, errors } = open({ url: "http://localhost:8787/?demo=1" });
  ok("LOCAL_DEMO 가 오류 없이 뜬다", errors.length === 0, errors.join(" | "));
  ok("LOCAL_DEMO 에서도 시드를 쓴다 (SEED_ALLOWED=true)", T.seedAllowed() === true);
  ok("'불러오는 중' 상태로 굳지 않는다", T.loading() === false);
  ok("더미 수업이 화면에 있다", T.publicText().includes("더미 출석 수업"), T.publicText().slice(0, 160));
  ok("더미 안내문이 그대로다", T.notice().includes("로컬 더미"), T.notice());
  dom.window.close();
}

section("8. 로그인 버튼 세 개 — 같은 class·구조 · 같은 문구 꼴(`~로 연결`)");
{
  const { dom, T } = open({ url: "https://app.example.org/demo" });
  const btns = T.providers();
  ok("버튼이 세 개 그려진다", btns.length === 3, JSON.stringify(btns.map(b => b.prov)));
  ok("★ 셋 다 .ssobtn 이다", btns.every(b => b.cls.split(/\s+/).includes("ssobtn")), JSON.stringify(btns.map(b => b.cls)));
  ok("★ 셋 다 인라인 SVG 마크를 하나씩 갖는다", btns.every(b => b.marks === 1), JSON.stringify(btns.map(b => b.marks)));
  ok("★ 셋 다 같은 라벨 구조(span.ssolabel)다", btns.every(b => b.labels === 1));
  ok("순서가 Microsoft · Google · 네이버 다", btns.map(b => b.prov).join(",") === "ms,google,naver", btns.map(b => b.prov).join(","));
  /* ★ 2026-09-18 — 셋의 문구를 한 벌로 못박는다. 2026-09-17 판은 Google 만 "Google 계정으로
     계속하기" 였고 그 한 글자도 안 바뀌게 지키는 것이 여기 목적이었다. 문구는 사용자 요청으로
     `~로 연결` 꼴로 통일됐고(deploy/index.html 의 PROVIDERS.ms 주석), 이 검사의 목적은 그대로다 —
     **문구가 말없이 바뀌는 것을 막는다.** 셋을 한 벌로 보므로 한쪽만 슬쩍 달라져도 걸린다. */
  const CTA = ["Microsoft로 연결", "Google로 연결", "네이버로 연결"];
  ok("★ 셋의 문구가 `~로 연결` 한 꼴로 통일돼 있다", btns.every(b => /^[^ ]+(?: [^ ]+)*로 연결$/.test(b.text)),
    JSON.stringify(btns.map(b => b.text)));
  ok("★ 문구가 말없이 바뀌지 않았다 — " + CTA.join(" · "),
    btns.map(b => b.text).join("|") === CTA.join("|"), JSON.stringify(btns.map(b => b.text)));
  ok("문구는 라벨에서 조립하지 않고 한 자리씩 적어 둔다", /cta:"Google로 연결"/.test(html) && !/cta:\s*label/.test(html));
  const h = T.gsiHolder();
  ok("Google 공식 버튼 자리(#googleBtnHolder)가 남아 있다", !!h, "홀더가 없으면 로그인이 시작되지 않는다");
  ok("★ 공식 버튼은 우리 버튼과 같은 자리에 겹쳐 둔다", !!h && h.inSlot && h.cls.includes("ssogsi"), JSON.stringify(h));
  dom.window.close();
}

section("9. 정본 소스 계약 — 되돌리기 쉬운 자리를 문자열로도 못 박는다");
{
  ok("CLASSES 초기값이 SEED_ALLOWED 게이트를 지난다",
    /let CLASSES = \(STORE\.read\(\)\.classes \|\| \(SEED_ALLOWED \? SEED_CLASSES : \[\]\)\)/.test(html));
  ok("SEED_ALLOWED 는 LOCAL_DEMO 이거나 슬러그가 없을 때만 참이다",
    /const SEED_ALLOWED = LOCAL_DEMO \|\| !INST_SLUG;/.test(html));
  ok("STORE 에 기관 칸이 있다", /const STORE_INST_FIELD = "_inst";/.test(html));
  ok("업무 데이터 다섯 칸이 기관에 묶인다",
    /const STORE_INST_KEYS = \["classes", "codes", "termCalendar", "sent", "absTpl"\];/.test(html));
  ok("기기 취향 네 칸은 기관에 묶지 않았다",
    !/STORE_INST_KEYS = \[[^\]]*"(text|colors|structTitles|layoutSpacing)"/.test(html));
  ok("IDB 캐시 키도 기관을 끼운다", /const syncKey = \(name\) => \(INST_SLUG \|\| "__noslug__"\)/.test(html));
  ok("글씨 크기 키는 이 규칙 밖이다(기기 취향)", !html.includes('STORE_INST_KEYS = ["classes", "codes", "termCalendar", "sent", "absTpl", "ui'));
  /* 버튼 세 개의 상자를 정하는 선언 — 여기가 지워지면 실브라우저에서 다시 제각각이 된다.
     (실제 픽셀은 JSDOM 이 못 잰다. calc() 안의 var() 를 풀지 못한다 — front-textsize-test 와 같은 한계다.
      실측은 playwright 로 했다: 보통·아주 크게 × 데스크톱·휴대폰 네 판에서 폭·높이가 모두 같았다.) */
  ok("세 버튼의 높이를 grid 가 맞춘다(가장 큰 것에)", /#provList\{[^}]*grid-auto-rows:1fr/.test(html));
  /* ★ 2026-09-18 — Google 칸(.ssoslot)은 격자 칸일 뿐이고, 눈에 보이는 얼굴은 그 안의 span 이다.
     block 이면 얼굴이 칸 높이를 따라가지 않아 다른 버튼이 두 줄이 되는 순간 Google 만 짧아진다
     (실측 375px·아주 크게: 96px 대 122.8px). grid 라야 얼굴이 칸 높이로 늘어난다. */
  ok("Google 칸의 얼굴도 칸 높이로 늘어난다(.ssoslot 이 grid)", /\.ssoslot\{position:relative; display:grid\}/.test(html));
  ok("터치 타깃 48px 에서 시작해 배율을 탄다", /min-height:calc\(48px\*var\(--tscale\)\)/.test(html));
  ok("글자 크기도 배율을 탄다", /\.ssobtn\{[^}]*font-size:calc\(14px\*var\(--tscale\)\)/.test(html));
  ok("Google 공식 버튼은 지워지지 않고 상자 전체를 덮는다", /\.ssogsi \[role="button"\][^}]*height:100%!important/.test(html) || /\.ssogsi>div,\.ssogsi>div>div,\.ssogsi \[role="button"\],\.ssogsi iframe\{/.test(html));
}

console.log(`\n▌결과  통과 ${pass} · 실패 ${fail}`);
if (fail) process.exit(1);
