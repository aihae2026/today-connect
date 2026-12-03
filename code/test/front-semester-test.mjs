/*
 * 프론트 — 학기·방학(학사일정) 계약 테스트 (2026-09-16 신규).
 *
 * 정본(deploy/index.html)을 실행 시점에 JSDOM 으로 통째로 띄워 검사한다. 복사본을 두지 않는
 * 이유는 front-iv-render-test.mjs·front-policy-test.mjs 와 같다 — 복사본은 곧 낡는다.
 *
 * 정본의 최상위 const·let(CLASSES·SESSION·TERM_CAL…)은 window 의 속성이 아니라 **전역 렉시컬
 * 환경**에 있다. 그래서 검사용 다리(window.semTest)는 정본을 고치지 않고, 같은 페이지에 붙인
 * 또 하나의 <script> 로 만든다(클래식 스크립트는 그 환경을 공유한다). 정본에 시험용 갈고리를
 * 남기지 않으려는 것이다.
 *
 * 여기서 지키려는 것:
 *   ① 방학 기간의 날짜는 출석부 열에 나오지 않는다
 *   ② 학기 밖 날짜도 나오지 않는다
 *   ③ **매주(weekly) 수업에도** 학기·방학이 먹힌다 — 예전에는 weekly 만 scheduledOn() 을 안 타는
 *      별도 경로("7일씩 빼기")를 써서 기능이 사실상 안 걸렸다. 이 테스트의 핵심이다.
 *   ④ 매일(daily)·격주(biweekly) 수업도 그대로 먹힌다
 *   ⑤ 월별 조회가 그 달의 수업일만 낸다
 *   ⑥ 임의 기간 조회가 지정한 범위만 낸다
 *   ⑦ termCalendar 가 비어 있으면 기존 동작(최근 6회차)이 그대로다 — 기능을 켜지 않은 기관이
 *      깨지면 안 된다
 *   ⑧ 수업별 예외가 기관 공통보다 우선한다
 *   ⑨ 강사 화면은 여전히 오늘 1열이다(카드 UI·조회 범위 줄 없음)
 *   ⑩ 저장 검증이 어긋난 곳을 한국어로 짚는다
 *   ⑪ 이행 직후(서버 available:true + 빈 달력)에 이 기기의 학사일정이 조용히 사라지지 않는다 (14절)
 *   ⑫ 강사 출입증처럼 classOverrides 에 자기 수업만 실려 와도 날짜 판정이 같다 (15절)
 *   ⑬ 탭·책갈피 아이콘이 인라인 SVG 로 실제로 그려지고, 이름 덮어쓰기에 날아가지 않는다 (16절)
 *      — 학사일정과 무관하지만, 정본을 통째로 띄우는 검사가 이 파일뿐이라 여기에 얹었다.
 *
 * "오늘" 을 고정하지 않고 **실행 시점의 오늘을 기준으로 상대 날짜**를 만든다. 날짜를 박아 두면
 * 이 파일이 특정 주에만 통과하는 도구가 된다.
 *
 * 실행: cd todaysconnection-pwa && node test/front-semester-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../backend-base/package.json"));
const { JSDOM, VirtualConsole } = require("jsdom");
const SRC = path.join(here, "../deploy/index.html");
const html = fs.readFileSync(SRC, "utf8");

/* ★ 2026-09-16 추가 — 페이지를 띄우는 동안 터진 **JS 런타임 오류**를 모은다.
   왜 필요했나(실제로 당한 사고) — 아이콘을 유니코드 글리프에서 SVG 로 바꾸면서 문자열을 손보던
   헬퍼 TEXT_ONLY() 가 쓸모없어져 정의를 지웠는데, **호출부가 잠깐 남아** 실브라우저에서
   `ReferenceError: TEXT_ONLY is not defined` 가 11번 찍혔다. 그 호출부는 최상위에서 도는
   코드라 **페이지를 띄우기만 해도 터지는데**, 그때 이 검사는 초록이었다 —
   `node --check` 는 문법만 보고(정의되지 않은 이름은 문법 오류가 아니다), 검사 본문은
   그 코드 경로를 부르지 않았기 때문이다. 즉 **"띄우면 터지는 오류"를 보는 그물이 아예 없었다.**
   그물을 여기 친다. 문자열을 마크업으로 바꾸는 종류의 작업은 헬퍼를 통째로 고아로 만들기 쉽다.
   VirtualConsole 로 받는 이유 — jsdom 은 스크립트에서 잡히지 않은 예외를 "jsdomError" 로 낸다.
   sendTo(console) 는 그대로 두어 화면 출력은 예전과 같게 하고, 여기에 수집만 덧붙인다. */
const scriptErrors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.forwardTo(console);   /* jsdom 30 — 예전 sendTo() 의 새 이름. 화면 출력은 예전 그대로다 */
virtualConsole.on("jsdomError", (e) => { scriptErrors.push(String((e && e.message) || e)); });

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

/* ── 날짜 셈 (전부 UTC ISO — 정본의 판정과 같은 잣대) ── */
const shift = (iso, n) => new Date(Date.parse(iso + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const wdayOf = (iso) => "일월화수목금토"[new Date(iso + "T00:00:00Z").getUTCDay()];
/* 출석부 열 제목 표기("9/16(수)") — 정본 sheetDateLabel() 과 같은 식이다. */
const sheetLabel = (iso) => {
  const d = new Date(iso + "T00:00:00Z");
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${wdayOf(iso)})`;
};

/* ── 검사용 다리 ──
   정본에 손대지 않고, 정본 뒤에 붙인 스크립트에서 전역 렉시컬 값을 읽고 쓴다. */
const BRIDGE = `
<script>
window.semTest = {
  today(){ return todayKstISO(); },
  setCalendar(cal){ TERM_CAL = normalizeTermCalendar(cal); },
  calendar(){ return TERM_CAL; },
  setClasses(list){ SERVER.on = false; CLASSES = list.map(c => ({ ...c })); hydrate(); CUR = CLASSES[0] || null; },
  cls(i){ return CLASSES[i || 0]; },
  isoOf(i){ return classDatesISO(CLASSES[i || 0]); },
  between(i, a, b){ return scheduleDatesBetween(CLASSES[i || 0], a, b); },
  /* ★ 2026-09-16 — 정본의 판정이 셋으로 갈렸다(scheduledOn=주기만 · inTermWindow=학사일정만 ·
     scheduledOnInTerm=둘 다). 이 다리의 scheduledOn 이 여태 확인해 온 것은 **조회 판정**
     ("이 날짜가 조회에 나오나")이므로 scheduledOnInTerm 에 다시 잇는다 — 아래 단언은 한 건도
     바꾸지 않았다. 주기만 묻는 새 검사는 cycleOn()·inTerm() 을 쓴다. */
  scheduledOn(i, d){ return scheduledOnInTerm(CLASSES[i || 0], d); },
  cycleOn(i, d){ return scheduledOn(CLASSES[i || 0], d); },
  inTerm(i, d){ return inTermWindow(CLASSES[i || 0], d); },
  todayCol(i){ return todaySheetCol(CLASSES[i || 0]); },
  recurLabel(i){ return recurrenceLabel(CLASSES[i || 0]); },
  public(){ renderPublic(); },
  todayCardsText(){ return document.getElementById("todayCards").textContent; },
  openListText(){ return document.getElementById("openList").textContent; },
  pickText(){ return document.getElementById("sheetPick") ? document.getElementById("sheetPick").textContent : ""; },
  mgr(){ SESSION = { kind:"staff", role:"mgr", name:"검사담당자", email:"mgr@example.test" }; },
  teacherCells(){ return [...document.querySelectorAll("#sheetWrap .teacher-cell")]; },
  teacherEnabled(){ return [...document.querySelectorAll("#sheetWrap .teacher-cell")].filter(b => !b.disabled).length; },
  setRows(i, rows){ CLASSES[i || 0].rows = rows; CLASSES[i || 0].enr = rows.length; },
  addClass(){ document.getElementById("clsAdd").click(); return CLASSES[CLASSES.length - 1]; },
  editCls(i, k, v){
    const el = document.querySelector('.cf[data-i="' + i + '"][data-k="' + k + '"]');
    if(!el) return null;
    el.value = v;
    el.dispatchEvent(new window.Event("input", { bubbles:true }));
    return CLASSES[i];
  },
  validate(){ return validateTermCalendar(); },
  setRange(r){ SHEET_RANGE = r; },
  range(){ return sheetRangeBounds(); },
  admin(){ SESSION = { kind:"staff", role:"adm", name:"검사관리자", email:"qa@example.test" }; },
  teacher(){ SESSION = { kind:"tch", name:"검사강사" }; TEACHER_CLASS_ID = CUR ? CUR.id : null; },
  render(){ renderSheet(); },
  headers(){ return [...document.querySelectorAll("#sheetWrap table.sheet thead th")].slice(1).map(th => th.textContent.trim()); },
  teacherCols(){ return [...new Set([...document.querySelectorAll("#sheetWrap .teacher-cell")].map(b => b.dataset.j))]; },
  hasTable(){ return !!document.querySelector("#sheetWrap table.sheet"); },
  rangeBarHidden(){ return document.getElementById("sheetRangeWrap").hidden; },
  note(){ return document.getElementById("sheetRangeNote").textContent; },
  wrapText(){ return document.getElementById("sheetWrap").textContent; },
  renderClasses(){ renderClasses(); },
  clsErr(){ return document.getElementById("clsErr").textContent; },
  stored(){ return STORE.read(); },
  clearStore(){ STORE.clear(); },

  /* ── 서버 왕복 흉내 (2026-09-16 추가) ──
     apiGet/api 는 정본에서 **최상위 function 선언**이라 window 의 속성이다. 그래서 여기서
     갈아 끼우면 loadTermCalendarFromServer() 안의 자유 식별자가 이 가짜를 본다 — 정본에
     시험용 갈고리를 넣지 않고도 응답을 마음대로 만들 수 있다.
     api(PUT) 호출은 **막지 않고 기록만 한다.** "자동으로 서버에 올리지 않는다" 를 검사하려면
     올리려는 시도 자체를 볼 수 있어야 하기 때문이다. */
  __puts: [],
  serverLoad(resp){
    SERVER.token = "test-token";
    window.semTest.__puts = [];
    window.apiGet = async () => resp;
    window.api = async (p, o) => { window.semTest.__puts.push({ p, m:(o && o.method) || "GET" }); return {}; };
    return loadTermCalendarFromServer();
  },
  puts(){ return window.semTest.__puts; },
  localOnly(){ return TERM_CAL_LOCAL_ONLY; },
  serverKnown(){ return TERM_CAL_SERVER; },
  resetServerFlags(){ TERM_CAL_SERVER = false; TERM_CAL_LOCAL_ONLY = false; renderTermLocalOnlyNote(); },
  noteShown(){ const el = document.getElementById("termLocalOnlyNote"); return !!el && el.hidden === false; },
  noteText(){ const el = document.getElementById("termLocalOnlyNote"); return el ? el.textContent.replace(/\s+/g, " ").trim() : ""; },
  paintTerms(){ renderTerms(); },
  /* 판정이 실제로 읽는 지점 — termWindowOf() 가 그 수업의 예외를 어떻게 꺼내는지 그대로 본다. */
  ovOf(i){ return termWindowOf(CLASSES[i || 0]); },

  /* ── 탭 아이콘 (2026-09-16 추가) ── */
  applyTitles(){ applyStructTitles(); },
  setTitles(o){ STRUCT_TITLES = { ...STRUCT_TITLES, ...o }; },
  iconNames(){ return Object.keys(ICON_PATHS); },
};
</script>`;

/* 정본에는 </body> 가 없다(단일 파일 PWA). 다리는 문서 끝에 그냥 이어 붙인다 —
   정본의 마지막 <script> 뒤라 그 안의 전역 렉시컬 값이 모두 보인다. */
const dom = new JSDOM(html + BRIDGE, {
  url: "https://app.example.org/sample",
  runScripts: "dangerously",
  pretendToBeVisual: true,
  virtualConsole,
  beforeParse(w) {
      IMPL.win(w);
    /* window 의 error 이벤트도 함께 받는다 — jsdomError 와 겹치면 아래에서 한 번만 센다. */
    w.addEventListener("error", (e) => {
      scriptErrors.push(String((e && e.error && e.error.message) || (e && e.message) || e));
    });
    /* 정본은 CDN(MSAL·Google)과 /api 를 부른다. JSDOM 은 둘 다 없으므로 조용히 막는다 —
       이 테스트가 보는 것은 날짜 계산과 화면이지 네트워크가 아니다. */
    w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    w.scrollTo = () => {};
    w.fetch = async () => { throw new Error("검사 환경: 네트워크 없음"); };
    w.alert = () => {};
    w.confirm = () => true;
  },
});
const w = dom.window;
const T = w.semTest;
if (!T) { console.error("검사 다리(window.semTest)가 붙지 않았습니다 — 정본이 실행되지 않았습니다."); process.exit(1); }

const TODAY = T.today();
const WD = wdayOf(TODAY);                        /* 오늘 요일 — 매주 수업을 오늘 요일로 만든다 */
const ROW = () => ([{ name: "검사참여자", tail: "0000", memberNo: "M001", hist: ["", "", "", "", "", ""] }]);
const weekly = { id: "cw", name: "매주수업", day: WD, time: "10:00-11:00", place: "A", recurrence: "weekly", cap: 5, enr: 1, wait: 0, rows: ROW() };
const daily = { id: "cd", name: "매일수업", day: WD, time: "10:00-11:00", place: "B", recurrence: "daily", cap: 5, enr: 1, wait: 0, rows: ROW() };
/* 격주 수업의 첫 수업일은 오늘에서 14의 배수만큼 앞 — 그래야 오늘도 수업일이 된다 */
const biweekly = { id: "cb", name: "격주수업", day: WD, time: "10:00-11:00", place: "C", recurrence: "biweekly", anchorDate: shift(TODAY, -140), cap: 5, enr: 1, wait: 0, rows: ROW() };

const EMPTY_CAL = { terms: [], classOverrides: {} };
const reset = (cal, classes) => { T.setCalendar(cal || EMPTY_CAL); T.setClasses(classes); };

/* ═══════════════════════════════════════════════════════════════════ */
section("0. 준비 — 정본이 JSDOM 에서 그대로 뜬다");
/* ★ 가장 먼저 본다 — 페이지를 띄우는 것만으로 터진 JS 오류가 있으면 아래 검사는 전부 의미가 없다.
   0 건이어야 한다. 정의를 지우고 호출부를 남긴 고아 참조(ReferenceError)가 여기 걸린다. */
{
  const uniq = [...new Set(scriptErrors)];
  ok("★ 페이지를 띄우는 동안 JS 런타임 오류가 0 건이다", uniq.length === 0,
    uniq.slice(0, 5).join(" | "));
  /* 고아 참조는 특히 이름을 짚어 준다 — 다음 사람이 원인을 바로 알아보게 */
  const refErrs = uniq.filter((m) => /is not defined|is not a function/.test(m));
  ok("★ 정의 없는 이름을 부르는 곳이 없다(ReferenceError·TypeError)", refErrs.length === 0,
    refErrs.join(" | "));
}
/* ── 서체 배선 — **화면은 한 벌이다** (2026-09-17) ──────────────────────
   JSDOM 은 글꼴을 받지도, 레이아웃을 재지도 못한다. 그래서 모양이 아니라
   **배선이 끊어졌는지**만 본다 — 이 검사들은 전부 한 번씩 실제로 깨졌던 자리다.
   모양·크기·합성 굵게 검증은 실브라우저 도구(test/ux-persona-harness.mjs)가 따로 한다.

   ★★ 2026-09-17 사용자 지시 — **손글씨를 화면에서 폐기하고 관리자 모드와 같은 글꼴로 통일.**
   진입 표지 · 공개 첫 화면 · 코드 게이트 · 강사 출석부 · 업무 화면까지 전부 --font-round 한 벌이다.
   예외는 등폭(--mono-font)뿐이고, 그것은 글꼴 취향이 아니라 자릿수 판독(0/O·1/l) 때문이다.

   손글씨 자산(@font-face 두 벌 · woff2 두 파일)은 **되돌리기용으로 남겨 두었다.**
   참조만 끊었으므로 브라우저는 손글씨 파일을 내려받지 않는다. 그래서 아래 @font-face
   검사들은 예전 그대로 살아 있다 — 그것들이 깨지면 되돌리기 비용이 0 이 아니게 된다. */
{
  const faces = html.match(/@font-face\s*\{[^}]*\}/g) || [];
  const hand  = faces.filter((f) => /font-family:\s*"TC Handwriting Grandpa"/.test(f));
  const round = faces.filter((f) => /font-family:\s*"TC Square Round"/.test(f));

  ok("@font-face 네 벌이 정본에 인라인돼 있다(손글씨 2 + 라운드 2)", faces.length === 4,
    "찾은 수 " + faces.length);
  /* <link> 로 빼면 글꼴 요청 앞에 왕복이 한 번 더 붙는다 — 인라인이어야 한다 */
  ok("글꼴 CSS 를 별도 <link> 로 받지 않는다", !/<link[^>]+fonts\/font-face\.css/.test(html));
  ok("손글씨가 두 조각(-ks · -rest)으로 두 벌이다", hand.length === 2, "찾은 수 " + hand.length);
  ok("라운드가 굵기 두 벌이다", round.length === 2, "찾은 수 " + round.length);
  /* OFL 의 Reserved Font Name 때문에 두 서체 모두 파일 안 이름을 바꾼 수정본이라,
     local() 은 방문자 PC 에서 절대 맞추지 못한다. 넣으면 조용히 헛돈다. */
  ok("★ 네 벌 어디에도 local() 을 쓰지 않는다(RFN 으로 이름을 바꾼 수정본이다)",
    !faces.some((f) => /local\s*\(/.test(f)));
  /* swap 이 없으면 글꼴을 받는 동안 글자가 아예 안 보인다(현장은 휴대폰이다) */
  ok("★ 네 벌 모두 font-display:swap 이다",
    faces.filter((f) => /font-display:\s*swap/.test(f)).length === 4,
    faces.filter((f) => /font-display:\s*swap/.test(f)).length + " / 4");
  ok("손글씨 두 조각 파일이 각각 -ks 와 -rest 로 갈라 있다",
    /nanum-handwriting-grandpa-ks\.woff2/.test(html) && /nanum-handwriting-grandpa-rest\.woff2/.test(html));
  ok("라운드 두 파일(regular · bold)이 모두 참조된다",
    /tc-square-round-regular\.woff2/.test(html) && /tc-square-round-bold\.woff2/.test(html));

  /* ★ 합성 굵게를 없앤 것이 이번 변경의 가장 큰 이득이다. Bold 선언이 사라지면
     글씨는 그대로 나오는데 굵은 자리만 도로 브라우저 합성으로 뭉개진다 —
     눈에는 띄는데 원인이 안 보이는 형태라 여기서 못박는다. */
  ok("★ 라운드에 진짜 굵기 400 과 700 이 각각 선언돼 있다(합성 굵게 방지)",
    round.filter((f) => /font-weight:\s*400/.test(f)).length === 1 &&
    round.filter((f) => /font-weight:\s*700/.test(f)).length === 1);

  /* 손글씨 unicode-range 는 두 조각에 정확한 여집합으로 들어가 있다. 줄이거나 축약하면
     브라우저가 2.4MB 짜리 -rest 를 잘못 받는다. 길이로 훼손 여부만 잡는다. */
  const handRanges = hand.map((f) => (f.match(/unicode-range:([^;]*);/) || [0, ""])[1]);
  ok("★ 손글씨 두 벌 모두 unicode-range 가 온전하다(줄이거나 치우지 않았다)",
    handRanges.length === 2 && handRanges.every((r) => r.length > 4000),
    handRanges.map((r) => r.length).join(" / "));
  /* ★ 라운드에는 unicode-range 를 **붙이면 안 된다.** 원본 나눔스퀘어라운드는 현대 한글
     11,172자 중 2,479자만 진짜 글리프이고 나머지 8,693자는 속이 비어 있다. 서브셋에 속이 찬
     글자만 담았기 때문에 빠진 글자는 cmap 에 없고, 브라우저가 글자 단위로 OS 고딕에 넘겨
     제대로 그린다. 여기에 unicode-range 를 붙여 없는 글자까지 이 글꼴 담당이라고 선언하면
     그 글자들이 **빈칸으로 사라진다.** 손글씨 방식을 그대로 복사하지 말 것. */
  ok("★ 라운드에는 unicode-range 가 없다(빈 글리프가 빈칸으로 사라지는 것을 막는다)",
    round.every((f) => !/unicode-range/.test(f)));

  /* ── 글꼴 토큰 ── 되돌리기가 "한 줄" 로 끝나려면 이 구조가 살아 있어야 한다 */
  ok("서체 스택 토큰 --font-hand 가 있고 손글씨가 맨 앞이다",
    /--font-hand:\s*"TC Handwriting Grandpa",/.test(html));
  ok("서체 스택 토큰 --font-round 가 있고 라운드가 맨 앞이다",
    /--font-round:\s*"TC Square Round",/.test(html));
  /* 글꼴은 빌드상 OPTIONAL 이라 **없는 배포가 가능하다** — 두 스택 모두 폴백이 남아 있어야 한다 */
  ok("★ --font-hand 에 예전 시스템 글꼴 폴백이 남아 있다(글꼴을 못 받아도 화면이 돌아야 한다)",
    /--font-hand:[^;]*'Apple SD Gothic Neo'[^;]*sans-serif;/.test(html));
  ok("★ --font-round 에도 시스템 글꼴 폴백이 남아 있다",
    /--font-round:[^;]*'Apple SD Gothic Neo'[^;]*sans-serif;/.test(html));
  ok("등폭 토큰 --mono-font 가 있다", /--mono-font:/.test(html));

  /* ── 통일 ── 화면 글꼴을 정하는 자리는 **한 곳뿐**이어야 한다 */
  /* ★★ 2026-09-17 — 예전 이 자리에는 "기본값이 손글씨다" 가 있었다. 그 단언을 지우고
     같은 자리에 **"전 화면이 한 벌로 통일돼 있다"** 를 못박는다. 지우기만 하면 다음 사람이
     손글씨를 한 화면에만 되살려 놓아도 아무 검사도 울리지 않는다. */
  ok("★★ 화면 기본 글꼴이 라운드 한 벌이다(--ui-font)",
    /:root\{\s*\n\s*--ui-font:\s*var\(--font-round\);/.test(html));
  ok("★★ 숫자용 토큰도 같은 한 벌이다(--data-font)",
    /:root\{\s*\n\s*--ui-font:\s*var\(--font-round\);\s*\n\s*--data-font:\s*var\(--font-round\);/.test(html));
  /* ★★ 이것이 "통일" 의 진짜 증거다 — 어느 규칙도 화면 글꼴을 손글씨로 되돌리지 않는다.
     주석 안의 var(--font-hand)(되돌리는 방법 설명)는 CSS 선언이 아니므로 걸리지 않게
     `--ui-font:`/`--data-font:` 선언 형태로만 찾는다. */
  {
    const handWired = (html.match(/--(ui|data)-font:\s*var\(--font-hand\)/g) || []);
    ok("★★ 화면 어디에도 손글씨로 되돌리는 선언이 없다(전 화면이 한 벌이다)",
      handWired.length === 0, handWired.join(" | "));
  }
  ok("★★ 손글씨 토큰(--font-hand)은 **정의만** 남아 있다 — 되돌리기 한 줄을 위해 지우지 않았다",
    /--font-hand:\s*"TC Handwriting Grandpa",/.test(html));

  /* 되돌리기의 나머지 반쪽 — 예전 "업무 화면만 고딕" 경계 규칙은 지금 빈 동작이지만
     지우지 않았다. (1) 을 손글씨로 되돌렸을 때 업무 화면을 다시 고딕으로 덮는 자리다. */
  ok("예전 경계 규칙이 한 곳에 그대로 남아 있다(되돌리기 지점)",
    /body:not\(\.ui-teacher\) \.page,\s*\n\s*body:not\(\.ui-teacher\) \.session-strip,\s*\n\s*body:not\(\.ui-teacher\) \.right-bookmarks\{/.test(html));
  ok("그 규칙이 라운드로 바꾼다",
    /body:not\(\.ui-teacher\) \.right-bookmarks\{[\s\S]{0,240}?--ui-font:\s*var\(--font-round\)/.test(html));
  /* ★ body:not(.ui-teacher) 가 빠지면, 되돌렸을 때 **강사 출석부만 고딕으로 뒤집힌다** —
     강사 출석부도 #page 안에 그려지기 때문이다. 지금은 빈 동작이지만 한정은 그대로 둔다. */
  ok("★ 강사 모드는 그 규칙에서 빠져 있다(되돌렸을 때 강사 출석부가 뒤집히지 않는다)",
    (html.match(/body:not\(\.ui-teacher\) \.(page|session-strip|right-bookmarks)[,{]/g) || []).length === 3);
  /* ★ font-family 는 계산값으로 상속된다 — 변수만 바꾸면 자식이 var() 를 다시 풀지 않아
     화면이 하나도 안 바뀐다. 실제로 한 번 이렇게 틀렸다. 그 줄이 살아 있는지 본다. */
  ok("★ 경계 규칙이 font-family 도 함께 다시 정한다(변수만 바꾸면 아무 일도 안 일어난다)",
    /body:not\(\.ui-teacher\) \.right-bookmarks\{[\s\S]{0,320}?font-family:\s*var\(--ui-font\)/.test(html));
  /* --data-font 는 CSS 변수가 "선언한 자리에서 굳는" 성질 때문에 경계 양쪽에 각각 있어야 한다.
     한쪽만 남으면 숫자만 옛 글꼴로 남는, 눈에 잘 안 띄는 형태로 깨진다. */
  ok("★ 숫자용 토큰 --data-font 가 경계 양쪽에 모두 있다(한쪽만 남으면 숫자만 어긋난다)",
    (html.match(/--data-font:/g) || []).length === 2,
    (html.match(/--data-font:/g) || []).length + " 곳");

  /* 토큰 밖으로 글꼴을 흘려 쓰면 되돌리기가 한 줄로 끝나지 않는다.
     예외는 @font-face 의 두 서체 이름뿐이다. */
  {
    const decls = (html.match(/font-family:[^;}]*/g) || [])
      .filter((d) => !/var\(--|inherit|"TC Handwriting Grandpa"|"TC Square Round"/.test(d));
    ok("★ 토큰 밖에 남은 font-family 하드코딩이 없다", decls.length === 0, decls.join(" | "));
  }

  /* ── 폼 컨트롤 ── 브라우저는 input·button·select 에 글꼴을 상속시키지 않는다.
     이 줄이 없으면 화면 곳곳이 Arial 로 남는다(실브라우저 실측으로 잡혔던 자리다). */
  ok("★ 폼 컨트롤이 화면 글꼴을 상속한다",
    /button,\s*input,\s*select,\s*textarea,\s*optgroup\{font:inherit\}/.test(html));
  /* ★ 강사 출석부의 참여자 이름이 Arial 로 그려지던 자리. 한 벌로 통일된 지금도 그대로
     필요하다 — 이 줄이 없으면 참여자 이름만 Arial 로 남아 화면이 두 서체로 쪼개진다. */
  ok("★ 강사 출석부 칸(.teacher-cell)이 글꼴을 상속한다(참여자 이름도 같은 한 벌이다)",
    /\.teacher-attendance \.teacher-cell\{font:inherit\}/.test(html));
  /* 의도적으로 등폭인 자리는 그대로여야 한다 — 열 정렬과 0/O·1/l 판별이 걸려 있다 */
  ok("★ 붙여넣기 표(textarea.fld)는 등폭 그대로다",
    /textarea\.fld\{font-family:var\(--mono-font\)/.test(html));
  ok("★ 인증코드 자리(.codecell · .codeset)는 등폭 그대로다",
    /\.codecell\{font-family:var\(--mono-font\)/.test(html) &&
    /\.codeset\{[^}]*font-family:var\(--mono-font\)/.test(html));

  /* Google Fonts 를 끊었다 — 세 글꼴 모두 폴백·등폭 용도만 남았고,
     서비스워커가 fonts.gstatic.com 을 캐시하지 않아 오프라인에서는 어차피 안 내려오던 의존이다.
     도메인 이름이 아니라 **href 로 실제로 받는지**를 본다 — 정본에 "왜 끊었는가" 를
     적어 둔 주석이 있어서, 단순 문자열 검색으로는 그 주석에 걸린다. */
  ok("Google Fonts 를 더 받지 않는다(preconnect·stylesheet 모두 없다)",
    !/href\s*=\s*["']https:\/\/fonts\.(googleapis|gstatic)\.com/.test(html));
}
ok("오늘(KST) 을 읽는다", /^\d{4}-\d{2}-\d{2}$/.test(TODAY), TODAY);
ok("출석부 조회 범위 줄이 정본에 있다", !!w.document.getElementById("sheetRangeWrap"));
ok("월 선택은 <input type=\"month\">", w.document.getElementById("sheetMonth").type === "month");

/* ─────────────────────────────────────────────────────────────────── */
section("7. termCalendar 가 비어 있으면 예전 그대로다 (기능을 켜지 않은 기관이 깨지면 안 된다)");
reset(EMPTY_CAL, [weekly]);
const baseIso = T.isoOf(0);
ok("최근 6회차가 채워진다", baseIso.length === 6 && baseIso.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)), JSON.stringify(baseIso));
ok("마지막 회차가 오늘이다", baseIso[5] === TODAY, baseIso[5]);
ok("회차 간격이 정확히 7일이다",
  baseIso.every((d, i) => i === 0 || Date.parse(d + "T00:00:00Z") - Date.parse(baseIso[i - 1] + "T00:00:00Z") === 7 * 86400000),
  JSON.stringify(baseIso));

/* ─────────────────────────────────────────────────────────────────── */
section("1·3. 방학 — 매주(weekly) 수업에도 먹힌다 (옛 비대칭이 고쳐졌는지)");
/* 2주 전 회차 하나만 정확히 덮는 방학. weekly 가 옛 "7일씩 빼기" 경로를 타면 이 날짜가 그대로 남는다. */
const hidden = baseIso[3];                       /* 오늘에서 14일 전 회차 */
reset({
  terms: [{ id: "t1", name: "2학기", start: shift(TODAY, -120), end: shift(TODAY, 120),
            breaks: [{ name: "중간방학", start: shift(hidden, -1), end: shift(hidden, 1) }] }],
  classOverrides: {},
}, [weekly]);
const withBreak = T.isoOf(0);
ok("방학에 걸린 날짜가 열에서 사라진다", !withBreak.includes(hidden), `${hidden} / ${JSON.stringify(withBreak)}`);
ok("scheduledOn 이 그 날짜를 거절한다", T.scheduledOn(0, hidden) === false);
ok("그래도 열은 6칸으로 채워진다(더 과거로 한 칸 밀린다)", withBreak.filter(Boolean).length === 6, JSON.stringify(withBreak));
ok("밀려 들어온 칸은 방학보다 과거다", withBreak[0] < hidden, JSON.stringify(withBreak));
ok("오늘은 그대로 마지막 칸이다", withBreak[5] === TODAY);

/* ─────────────────────────────────────────────────────────────────── */
section("2. 학기 밖 날짜는 나오지 않는다");
/* 학기를 "오늘부터 15일 전 ~ 오늘" 로 좁히면 3회차 이전(21일 전…)은 학기 밖이다. */
reset({
  terms: [{ id: "t1", name: "짧은학기", start: shift(TODAY, -15), end: shift(TODAY, 30), breaks: [] }],
  classOverrides: {},
}, [weekly]);
const narrow = T.isoOf(0).filter(Boolean);
ok("학기 시작일보다 앞선 날짜가 없다", narrow.every((d) => d >= shift(TODAY, -15)), JSON.stringify(narrow));
ok("학기 안의 회차만 남는다(3칸)", narrow.length === 3, JSON.stringify(T.isoOf(0)));
ok("빈 열은 '' 로 남아 화면에서 '—' 가 된다", T.isoOf(0).slice(0, 3).every((d) => d === ""), JSON.stringify(T.isoOf(0)));
ok("학기 종료일 뒤 날짜도 거절한다", T.scheduledOn(0, shift(TODAY, 35)) === false);

/* ─────────────────────────────────────────────────────────────────── */
section("4. 매일·격주 수업도 그대로 먹힌다");
const brkStart = shift(TODAY, -9), brkEnd = shift(TODAY, -3);
const CAL4 = {
  terms: [{ id: "t1", name: "1학기", start: shift(TODAY, -100), end: shift(TODAY, 100),
            breaks: [{ name: "짧은방학", start: brkStart, end: brkEnd }] }],
  classOverrides: {},
};
reset(CAL4, [daily]);
const dailyIso = T.isoOf(0).filter(Boolean);
ok("매일 수업도 방학에는 회차가 없다", dailyIso.every((d) => d < brkStart || d > brkEnd), JSON.stringify(dailyIso));
ok("매일 수업의 마지막 회차는 오늘", dailyIso[dailyIso.length - 1] === TODAY);
ok("방학 직후 날짜는 다시 수업일", T.scheduledOn(0, shift(brkEnd, 1)) === true);

reset(CAL4, [biweekly]);
const biIso = T.isoOf(0).filter(Boolean);
ok("격주 수업의 회차 간격은 14일", biIso.every((d, i) => i === 0 || Date.parse(d + "T00:00:00Z") - Date.parse(biIso[i - 1] + "T00:00:00Z") === 14 * 86400000), JSON.stringify(biIso));
ok("격주 수업도 방학 안 날짜는 거절한다", T.scheduledOn(0, brkStart) === false);

/* ─────────────────────────────────────────────────────────────────── */
section("5. 월별 조회 — 그 달의 수업일만 낸다");
reset(EMPTY_CAL, [weekly]);
const month = TODAY.slice(0, 7);
T.setRange({ mode: "month", month, from: "", to: "" });
const b5 = T.range();
ok("이번 달 1일부터 말일까지를 본다", b5.from === `${month}-01` && b5.to.slice(0, 7) === month, JSON.stringify(b5));
const monthDates = T.between(0, b5.from, b5.to);
ok("나온 날짜가 전부 그 달이다", monthDates.length > 0 && monthDates.every((d) => d.slice(0, 7) === month), JSON.stringify(monthDates));
ok("전부 그 수업의 요일이다", monthDates.every((d) => wdayOf(d) === WD), JSON.stringify(monthDates));
ok("오름차순이다", monthDates.every((d, i) => i === 0 || d > monthDates[i - 1]));

T.admin(); T.render();
ok("관리자 화면에 조회 범위 줄이 보인다", T.rangeBarHidden() === false);
ok("기본은 월별이라고 화면이 밝힌다", /월별로 보고 있습니다/.test(T.note()), T.note());
ok("열 개수가 그 달의 수업일 수와 같다", T.headers().length === monthDates.length, `${T.headers().length} vs ${monthDates.length}`);

/* 한 달에 수업일이 하나도 없으면 빈 표 대신 안내를 낸다.
   오늘은 학기 안이고 보려는 달은 어느 학기에도 안 속하는 상황 — 그 달은 통째로 "학기 밖" 이다.
   (2026-09-16부터는 오늘이 학기 밖이어도 마찬가지로 막힌다 — 아래 13절. 여기서는 오늘을
    학기 안에 두어 **보는 달만** 학기 밖인 경우를 가른다.) */
const emptyMonth = shift(TODAY, -180).slice(0, 7);
reset({
  terms: [{ id: "t1", name: "이번학기", start: shift(TODAY, -30), end: shift(TODAY, 30), breaks: [] }],
  classOverrides: {},
}, [weekly]);
T.admin(); T.setRange({ mode: "month", month: emptyMonth, from: "", to: "" }); T.render();
ok("수업일이 없는 달에는 빈 표를 내지 않는다", T.hasTable() === false);
ok("'이 달에는 수업일이 없습니다' 안내가 나온다", /이 달에는 수업일이 없습니다/.test(T.wrapText()), T.wrapText().slice(0, 120));

/* ─────────────────────────────────────────────────────────────────── */
section("6. 임의 기간 조회 — 지정한 범위만 낸다");
reset(EMPTY_CAL, [daily]);
const from6 = shift(TODAY, -20), to6 = shift(TODAY, -14);
const span = T.between(0, from6, to6);
ok("범위 밖 날짜가 섞이지 않는다", span.every((d) => d >= from6 && d <= to6), JSON.stringify(span));
ok("매일 수업이라 7일 = 7회", span.length === 7, JSON.stringify(span));
ok("시작일이 끝 날짜보다 뒤면 빈 배열", T.between(0, to6, from6).length === 0);
ok("이상한 날짜 문자열은 빈 배열", T.between(0, "2026-13-40", to6).length === 0);

T.admin(); T.setRange({ mode: "range", month: "", from: from6, to: to6 }); T.render();
ok("임의 기간으로 보고 있다고 화면이 밝힌다", /임의 기간으로 보고 있습니다/.test(T.note()), T.note());
ok("월 선택 칸은 비워 배타를 눈으로 보인다", w.document.getElementById("sheetMonth").value === "");
ok("열 개수가 지정한 범위의 수업일 수와 같다", T.headers().length === span.length, `${T.headers().length} vs ${span.length}`);

T.setRange({ mode: "month", month, from: "", to: "" }); T.render();
ok("월별로 되돌리면 임의 기간 칸이 비워진다",
  w.document.getElementById("sheetFrom").value === "" && w.document.getElementById("sheetTo").value === "");

/* ─────────────────────────────────────────────────────────────────── */
section("8. 수업별 예외가 기관 공통보다 우선한다");
const commonBreak = { name: "기관방학", start: shift(TODAY, -10), end: shift(TODAY, -2) };
reset({
  terms: [{ id: "t1", name: "공통학기", start: shift(TODAY, -90), end: shift(TODAY, 90), breaks: [commonBreak] }],
  /* 이 수업만 방학을 다른 자리에 둔다 — 기관 공통 방학은 이 수업에 걸리지 않아야 한다 */
  classOverrides: { cd: { start: shift(TODAY, -90), end: shift(TODAY, 90),
                          breaks: [{ name: "이수업방학", start: shift(TODAY, -30), end: shift(TODAY, -25) }] } },
}, [daily]);
ok("기관 공통 방학은 이 수업에 걸리지 않는다", T.scheduledOn(0, shift(TODAY, -5)) === true);
ok("수업별 방학은 걸린다", T.scheduledOn(0, shift(TODAY, -27)) === false);
ok("수업별 기간 밖은 걸린다", T.scheduledOn(0, shift(TODAY, -95)) === false);
/* 예외가 없는 수업은 그대로 기관 공통을 쓴다 */
reset({
  terms: [{ id: "t1", name: "공통학기", start: shift(TODAY, -90), end: shift(TODAY, 90), breaks: [commonBreak] }],
  classOverrides: { cx: { start: shift(TODAY, -90), end: shift(TODAY, 90), breaks: [] } },
}, [daily]);
ok("예외가 없는 수업은 기관 공통 방학을 그대로 받는다", T.scheduledOn(0, shift(TODAY, -5)) === false);

/* ─────────────────────────────────────────────────────────────────── */
section("9. 강사 화면은 손대지 않았다 — 오늘 1열 그대로");
reset(EMPTY_CAL, [weekly]);
T.teacher(); T.render();
ok("강사에게는 조회 범위 줄이 보이지 않는다", T.rangeBarHidden() === true);
ok("강사 화면은 표가 아니라 카드다", T.hasTable() === false);
const tcols = T.teacherCols();
ok("강사 화면의 열은 하나다", tcols.length === 1, JSON.stringify(tcols));
ok("그 한 열이 오늘 회차(cur)다", tcols[0] === String(T.cls(0).cur), `${tcols[0]} vs ${T.cls(0).cur}`);
/* 학기·방학을 켜도 강사 화면의 모양은 그대로다(날짜 판정만 공유한다) */
reset({ terms: [{ id: "t1", name: "학기", start: shift(TODAY, -90), end: shift(TODAY, 90), breaks: [] }], classOverrides: {} }, [weekly]);
T.teacher(); T.render();
ok("학기를 켜도 강사 화면은 여전히 1열", T.teacherCols().length === 1 && T.hasTable() === false);

/* ─────────────────────────────────────────────────────────────────── */
section("10. 저장 검증 — 어긋난 곳을 한국어로 짚는다");
const errsOf = (cal) => { T.setCalendar(cal); return T.validate(); };
let e10 = errsOf({ terms: [{ id: "a", name: "1학기", start: "2026-05-01", end: "2026-03-01", breaks: [] }], classOverrides: {} });
ok("시작일 > 종료일을 잡는다", e10.length === 1 && /1학기/.test(e10[0]) && /뒤입니다/.test(e10[0]), JSON.stringify(e10));

e10 = errsOf({ terms: [{ id: "a", name: "1학기", start: "2026-03-01", end: "2026-06-30",
                         breaks: [{ name: "여름방학", start: "2026-07-01", end: "2026-07-20" }] }], classOverrides: {} });
ok("학기 밖으로 나간 방학을 잡는다", e10.length === 1 && /여름방학/.test(e10[0]) && /밖으로 나갑니다/.test(e10[0]), JSON.stringify(e10));

e10 = errsOf({ terms: [
  { id: "a", name: "1학기", start: "2026-03-01", end: "2026-07-31", breaks: [] },
  { id: "b", name: "2학기", start: "2026-07-15", end: "2026-12-20", breaks: [] },
], classOverrides: {} });
ok("학기끼리 겹치는 것을 잡는다", e10.length === 1 && /1학기/.test(e10[0]) && /2학기/.test(e10[0]) && /겹칩니다/.test(e10[0]), JSON.stringify(e10));

e10 = errsOf({ terms: [{ id: "a", name: "1학기", start: "", end: "2026-06-30", breaks: [] }], classOverrides: {} });
ok("날짜를 안 넣으면 잡는다", e10.length === 1 && /YYYY-MM-DD/.test(e10[0]), JSON.stringify(e10));

e10 = errsOf({ terms: [], classOverrides: { cw: { start: "2026-09-01", end: "", breaks: [] } } });
ok("수업별 예외의 빈 날짜도 잡는다", e10.length === 1 && /학사일정/.test(e10[0]), JSON.stringify(e10));

e10 = errsOf({ terms: [
  { id: "a", name: "1학기", start: "2026-03-02", end: "2026-07-14", breaks: [{ name: "봄방학", start: "2026-05-01", end: "2026-05-05" }] },
  { id: "b", name: "2학기", start: "2026-09-01", end: "2026-12-20", breaks: [{ name: "추석", start: "2026-09-24", end: "2026-09-27" }] },
], classOverrides: {} });
ok("멀쩡한 학사일정은 통과한다", e10.length === 0, JSON.stringify(e10));

/* ─────────────────────────────────────────────────────────────────── */
section("11. 서버 계약 — 학사일정은 수업 payload 를 타지 않고 자기 경로로만 오간다");
/* ★ 2026-09-16 — 학사일정이 D1 까지 이어졌다. 그래도 **PUT /api/classes 의 본문에는 절대
   실리지 않는다**: 그 경로는 "키가 없는 열만 COALESCE 로 보존" 하는 계약이라 빈 값 하나가
   기존 수업 데이터를 지운다. 길을 갈라 둔 것이 이 기능의 안전장치이므로, 누가 편의상
   payload 에 합치는 순간 이 검사가 빨개져야 한다. */
ok("saveClassesToServer payload 에 termCalendar 키가 없다",
  !/payload\s*=\s*CLASSES\.map[\s\S]{0,400}termCalendar/.test(html));
ok("fsApplyPlan 의 수업 payload 에도 termCalendar 키가 없다",
  !/plan\.clsUpd\.map[\s\S]{0,400}termCalendar/.test(html));
ok("★ 학사일정은 자기 경로(/api/terms)로만 오간다",
  /apiGet\("\/api\/terms"\)/.test(html) && /api\("\/api\/terms",\s*\{\s*method:"PUT"/.test(html));
ok("길을 가른 이유가 주석에 남아 있다(되돌리지 말 것)", /여기로 되돌리지 말 것/.test(html));
ok("서버가 이행 전이면 로컬로 물러난다는 판정이 코드에 있다", /j\.available === false/.test(html));
ok("로컬 저장(STORE)을 없애지 않았다", /STORE\.write\(\{ termCalendar: TERM_CAL \}\)/.test(html));

/* ─────────────────────────────────────────────────────────────────── */
section("12. 관리 화면 — 실제 DOM 을 눌러 본다 (값이 진짜 담기는지)");
T.clearStore();
reset(EMPTY_CAL, [weekly]);
T.admin(); T.renderClasses();
const $$ = (sel) => w.document.querySelector(sel);
const type = (el, v) => { el.value = v; el.dispatchEvent(new w.Event("input", { bubbles: true })); };
const pick = (el, v) => { el.value = v; el.dispatchEvent(new w.Event("change", { bubbles: true })); };

ok("수업 표에 [학사일정] 열이 있다", [...w.document.querySelectorAll("#clsTable thead th")].some((th) => th.textContent.trim() === "학사일정"));
ok("처음에는 등록된 학기가 없다고 말한다", /등록된 학기가 없습니다/.test($$("#termList").textContent));

$$("#termAdd").click();
ok("[+ 학기 추가]로 학기가 하나 생긴다", T.calendar().terms.length === 1);
const nameF = $$('#termList .tmf[data-k="name"]');
ok("학기명 칸에 핸들러 class(tmf)가 실제로 붙어 있다", !!nameF && nameF.classList.contains("tmf") && nameF.classList.contains("fld"));
/* 날짜는 오늘을 기준으로 만든다 — 박아 두면 특정 주에만 통과하는 도구가 된다.
   학기가 오늘을 품어야 아래 "현재 학기 복사" 도 검사할 수 있다. */
const TS = shift(TODAY, -15), TE = shift(TODAY, 90);
type(nameF, "2026학년도 2학기");
type($$('#termList .tmf[data-k="start"]'), TS);
type($$('#termList .tmf[data-k="end"]'), TE);
ok("친 글자가 TERM_CAL 에 담긴다", T.calendar().terms[0].name === "2026학년도 2학기", JSON.stringify(T.calendar().terms[0]));
ok("날짜도 담긴다", T.calendar().terms[0].start === TS && T.calendar().terms[0].end === TE);

$$('[data-break-add="0"]').click();
ok("[+ 방학 추가]로 방학 줄이 생긴다", T.calendar().terms[0].breaks.length === 1);
const bName = $$('#termList .tbf[data-k="name"]');
ok("방학 칸에도 핸들러 class(tbf)가 붙어 있다", !!bName && bName.classList.contains("tbf"));
type(bName, "겨울방학");
type($$('#termList .tbf[data-k="start"]'), shift(TE, 10));   /* 일부러 학기 밖 */
type($$('#termList .tbf[data-k="end"]'), shift(TE, 20));
$$("#clsSave").click();
ok("학기 밖 방학이면 저장을 거부한다", /저장하지 않았습니다/.test(T.clsErr()), T.clsErr());
ok("거부 사유에 그 방학 이름이 들어 있다", /겨울방학/.test(T.clsErr()), T.clsErr());
ok("거부했으면 저장본에 학사일정이 없다", T.stored().termCalendar === undefined, JSON.stringify(T.stored().termCalendar));
ok("접혀 있던 학사일정 구역이 열린다", $$("#termCalBox").open === true);

type($$('#termList .tbf[data-k="start"]'), shift(TODAY, 20));
type($$('#termList .tbf[data-k="end"]'), shift(TODAY, 26));
$$("#clsSave").click();
ok("고치면 저장된다", !!T.stored().termCalendar && T.stored().termCalendar.terms.length === 1, JSON.stringify(T.stored().termCalendar));
ok("저장본에 학기명과 방학이 그대로 들어간다",
  T.stored().termCalendar.terms[0].name === "2026학년도 2학기" && T.stored().termCalendar.terms[0].breaks[0].name === "겨울방학");

/* 수업별 예외 — 표의 select 로 켜고 끈다 */
T.renderClasses();
const ovSel = $$("#clsTable .cf-term");
ok("[학사일정] 칸이 선택 상자다", !!ovSel && ovSel.tagName === "SELECT");
pick(ovSel, "own");
ok("'이 수업만 따로'를 고르면 예외가 생긴다", !!T.calendar().classOverrides[weekly.id]);
ok("현재 학기를 출발값으로 복사해 준다(빈 칸에서 시작하지 않는다)",
  T.calendar().classOverrides[weekly.id].start === TS && T.calendar().classOverrides[weekly.id].end === TE,
  JSON.stringify(T.calendar().classOverrides[weekly.id]));
ok("복사된 방학은 원본과 따로 논다(참조 공유 아님)",
  T.calendar().classOverrides[weekly.id].breaks[0] !== T.calendar().terms[0].breaks[0]);
ok("수업별 예외 편집칸이 나타난다", !!$$('#termOverrideList .ovf[data-k="start"]'));
type($$('#termOverrideList .ovf[data-k="start"]'), shift(TODAY, -5));
ok("예외 날짜가 담긴다", T.calendar().classOverrides[weekly.id].start === shift(TODAY, -5));
pick($$("#clsTable .cf-term"), "common");
ok("'기관 공통'으로 되돌리면 예외가 사라진다", !T.calendar().classOverrides[weekly.id]);
T.clearStore();

/* ─────────────────────────────────────────────────────────────────── */
section("13. ★ 학기 사이 공백 — 오늘이 학기 밖이어도 제한이 풀리지 않는다 (2026-09-16 결함)");
/* 결함: termAllows() 의 마지막 줄이 `return !currentTerm()` 이었다. 오늘이 어느 학기에도
   안 속하면(1학기와 2학기 사이 7~8월) **모든 날짜의 제한이 통째로 풀려**, 그 기간 관리자의
   출석부에 학기 밖 날짜와 지난 학기 방학 날짜까지 전부 나왔다.
   고친 방향: 학기가 하나라도 등록돼 있으면 학기 밖 날짜는 언제나 막는다. 대신 화면이 통째로
   비지 않도록 **기본 조회 달**을 가장 가까운 학기로 옮긴다.
   매일(daily) 수업으로 검사하는 이유: 요일 조건을 빼고 학기 판정만 남기기 위해서다. */
const PAST = { id: "p", name: "1학기", start: shift(TODAY, -200), end: shift(TODAY, -100),
               breaks: [{ name: "지난방학", start: shift(TODAY, -150), end: shift(TODAY, -140) }] };
const FUT  = { id: "f", name: "2학기", start: shift(TODAY, 100), end: shift(TODAY, 200), breaks: [] };

reset({ terms: [PAST, FUT], classOverrides: {} }, [daily]);
ok("★ 오늘이 학기 밖이면 오늘도 수업일이 아니다", T.scheduledOn(0, TODAY) === false);
ok("★ 학기 사이의 다른 날짜도 막힌다", T.scheduledOn(0, shift(TODAY, -50)) === false);
ok("★ 지난 학기의 방학 날짜가 되살아나지 않는다", T.scheduledOn(0, shift(TODAY, -145)) === false);
ok("지난 학기 안의 날짜는 그대로 볼 수 있다(월별 조회의 용무다)", T.scheduledOn(0, shift(TODAY, -120)) === true);
ok("미래 학기 안의 날짜도 학기로는 통과한다", T.scheduledOn(0, shift(TODAY, 150)) === true);
ok("최근 회차 창이 학기 사이에서는 비어 있다(오늘은 수업일이 아니므로)",
  T.isoOf(0).filter(Boolean).every((d) => d <= PAST.end), JSON.stringify(T.isoOf(0)));

/* 기본 조회 달 — 가장 최근(과거) 학기의 마지막 달 */
T.setRange({ mode: "month", month: "", from: "", to: "" });
const b13 = T.range();
ok("★ 기본 조회 달이 가장 최근 학기의 마지막 달이다", b13.from.slice(0, 7) === PAST.end.slice(0, 7),
  `${b13.from} / 학기끝 ${PAST.end}`);
T.admin(); T.render();
ok("★ 화면이 통째로 비지 않는다(볼 것이 남는다)", T.headers().length > 0, String(T.headers().length));
ok("★ 지금 무엇을 보고 있는지 밝힌다", /오늘은 학기 기간이 아닙니다/.test(T.note()), T.note());
ok("보고 있는 학기의 이름과 기간을 함께 밝힌다",
  T.note().includes("1학기") && T.note().includes(PAST.start) && T.note().includes(PAST.end), T.note());

/* 담당자가 직접 고른 달은 덮어쓰지 않는다 — 기본값일 때만 끼어든다 */
const picked = TODAY.slice(0, 7);
T.setRange({ mode: "month", month: picked, from: "", to: "" }); T.render();
ok("담당자가 고른 달은 그대로 본다", T.range().from.slice(0, 7) === picked, T.range().from);
ok("직접 고른 달에는 '학기 기간이 아닙니다' 를 붙이지 않는다",
  !/오늘은 학기 기간이 아닙니다/.test(T.note()), T.note());
ok("그 달에는 수업일이 없다고 안내한다(빈 표를 내지 않는다)",
  T.hasTable() === false && /이 달에는 수업일이 없습니다/.test(T.wrapText()), T.wrapText().slice(0, 140));

/* 등록된 학기가 전부 미래면 가장 이른 학기의 첫 달 */
reset({ terms: [FUT], classOverrides: {} }, [daily]);
T.setRange({ mode: "month", month: "", from: "", to: "" });
ok("★ 학기가 전부 미래면 가장 이른 학기의 첫 달을 본다",
  T.range().from.slice(0, 7) === FUT.start.slice(0, 7), `${T.range().from} / 학기시작 ${FUT.start}`);

/* 오늘이 학기 중이면 예전 그대로 — 기본 달이 이번 달이다 */
reset({ terms: [{ id: "n", name: "이번학기", start: shift(TODAY, -30), end: shift(TODAY, 30), breaks: [] }],
        classOverrides: {} }, [daily]);
T.setRange({ mode: "month", month: "", from: "", to: "" });
ok("오늘이 학기 중이면 기본 달은 예전처럼 이번 달이다", T.range().from.slice(0, 7) === TODAY.slice(0, 7));
T.admin(); T.render();
ok("그때는 '학기 기간이 아닙니다' 안내가 붙지 않는다", !/오늘은 학기 기간이 아닙니다/.test(T.note()), T.note());
ok("오늘은 수업일이다", T.scheduledOn(0, TODAY) === true);

/* 학기를 하나도 등록하지 않은 기관은 아무것도 달라지지 않는다 — 이 기능의 가장 중요한 안전장치다 */
reset(EMPTY_CAL, [daily]);
T.setRange({ mode: "month", month: "", from: "", to: "" });
ok("★ 학기가 0개면 기본 달은 이번 달 그대로다", T.range().from.slice(0, 7) === TODAY.slice(0, 7));
ok("★ 학기가 0개면 오늘도 지난달도 전부 수업일이다(제한 없음)",
  T.scheduledOn(0, TODAY) === true && T.scheduledOn(0, shift(TODAY, -300)) === true);
T.admin(); T.render();
ok("★ 학기가 0개면 '학기 기간이 아닙니다' 안내가 없다", !/오늘은 학기 기간이 아닙니다/.test(T.note()), T.note());

/* 수업별 예외는 기관 학기의 공백과 무관하게 자기 기간을 쓴다(8절 규칙이 그대로다) */
reset({ terms: [PAST, FUT],
        classOverrides: { [daily.id]: { start: shift(TODAY, -10), end: shift(TODAY, 10), breaks: [] } } }, [daily]);
ok("★ 수업별 예외가 있으면 학기 사이 공백에도 자기 기간대로 연다", T.scheduledOn(0, TODAY) === true);
ok("예외 기간 밖은 그대로 막힌다", T.scheduledOn(0, shift(TODAY, -50)) === false);

/* ─────────────────────────────────────────────────────────────────── */
section("14. ★ 이행 직후의 빈 창 — 서버가 available:true + 빈 달력을 줄 때 (2026-09-16 결함)");
/* 무엇이 문제였나 — 서버는 표가 없으면 available:false, 있으면 available:true 를 준다. 그런데
   원격 이행을 막 돌린 직후, 아직 아무도 저장하지 않은 동안에는 available:true + **빈 달력** 이
   온다. 예전 코드는 그것을 정본으로 받아들여, 그 관리자 브라우저에 있던 학사일정이 화면에서
   사라지고 빈 달력 = 제한 없음이므로 **출석부 날짜 제한이 통째로 풀렸다.**
   판정 지점은 loadTermCalendarFromServer() 한 곳이다. */
const CAL_LOCAL = { terms: [{ id:"loc", name:"이번학기", start: shift(TODAY, -30), end: shift(TODAY, 30),
                              breaks: [{ name:"방학", start: shift(TODAY, -3), end: shift(TODAY, -1) }] }],
                    classOverrides: {} };
const SERVER_EMPTY = { available: true, termCalendar: { terms: [], classOverrides: {} } };

/* ① 서버 available:true + 빈 달력 + 로컬에 값 있음 → 로컬 유지 · 제한 유지 · 안내 표시 */
reset(CAL_LOCAL, [daily]); T.resetServerFlags();
const r14a = await T.serverLoad(SERVER_EMPTY);
ok("★ 빈 서버 달력을 정본으로 받아들이지 않는다(false 를 돌려준다)", r14a === false, String(r14a));
ok("★ 이 기기의 학사일정이 그대로 남는다", T.calendar().terms.length === 1 && T.calendar().terms[0].name === "이번학기",
  JSON.stringify(T.calendar().terms.map(t => t.name)));
ok("★ 날짜 제한이 풀리지 않는다 — 방학 날짜는 여전히 수업일이 아니다", T.scheduledOn(0, shift(TODAY, -2)) === false);
ok("★ 학기 밖 날짜도 여전히 막힌다", T.scheduledOn(0, shift(TODAY, -60)) === false);
ok("학기 안 평일은 그대로 열린다(제한이 과하게 걸린 것이 아니다)", T.scheduledOn(0, TODAY) === true);
ok("★ 화면에 사실대로 밝힌다 — 안내가 뜬다", T.noteShown() === true);
ok("안내가 '이 기기에만 저장' 과 '저장을 누르면 올라간다' 를 함께 말한다",
  /이 기기에만 저장된 학사일정/.test(T.noteText()) && /저장/.test(T.noteText()) && /서버/.test(T.noteText()),
  T.noteText().slice(0, 120));
ok("★ 자동으로 서버에 올리지 않는다 — PUT 시도가 한 번도 없다",
  T.puts().filter(x => x.m === "PUT").length === 0, JSON.stringify(T.puts()));
ok("서버에 표가 있다는 사실 자체는 기억한다(TERM_CAL_SERVER)", T.serverKnown() === true);
ok("'이 기기에만' 상태 깃발이 켜진다", T.localOnly() === true);
/* 패널을 다시 그려도 안내가 유지된다 — renderTerms() 가 상태를 다시 맞춘다 */
T.paintTerms();
ok("수업 관리 패널을 다시 그려도 안내가 남는다", T.noteShown() === true);

/* ② 서버 available:true + 빈 달력 + 로컬도 비었음 → 아무 일도 없다(안내도 없다) */
reset(EMPTY_CAL, [daily]); T.resetServerFlags();
const r14b = await T.serverLoad(SERVER_EMPTY);
ok("로컬도 비었으면 빈 서버 달력을 그냥 받는다", r14b === true, String(r14b));
ok("달력은 여전히 비어 있다", T.calendar().terms.length === 0 && !Object.keys(T.calendar().classOverrides).length);
ok("★ 학기가 0개이니 제한도 없다(예전 그대로)",
  T.scheduledOn(0, TODAY) === true && T.scheduledOn(0, shift(TODAY, -300)) === true);
ok("★ 안내가 뜨지 않는다 — 알릴 일이 없다", T.noteShown() === false, T.noteText().slice(0, 60));
ok("'이 기기에만' 깃발도 꺼져 있다", T.localOnly() === false);

/* ③ 서버 available:true + 달력 있음 → 서버 값이 이긴다(예전 계약 그대로) */
reset(CAL_LOCAL, [daily]); T.resetServerFlags();
const SERVER_CAL = { terms: [{ id:"srv", name:"서버학기", start: shift(TODAY, -10), end: shift(TODAY, 10), breaks: [] }],
                     classOverrides: {} };
const r14c = await T.serverLoad({ available: true, termCalendar: SERVER_CAL });
ok("★ 서버 달력이 비어 있지 않으면 서버 값이 정본이다", r14c === true && T.calendar().terms[0].name === "서버학기",
  JSON.stringify(T.calendar().terms.map(t => t.name)));
ok("★ 판정도 서버 달력을 따른다 — 서버 학기 밖은 막힌다", T.scheduledOn(0, shift(TODAY, -20)) === false);
ok("서버 학기 안은 열린다", T.scheduledOn(0, TODAY) === true);
ok("★ 이때는 안내가 뜨지 않는다", T.noteShown() === false);
ok("서버 값을 이 기기에도 적어 둔다(오프라인 대비 캐시)",
  ((T.stored().termCalendar || {}).terms || []).some(t => t.name === "서버학기"), JSON.stringify(T.stored().termCalendar));

/* ④ 이행 전 서버(available:false)는 예전 그대로 — 조용히 이 기기의 값으로 계속한다 */
reset(CAL_LOCAL, [daily]); T.resetServerFlags();
const r14d = await T.serverLoad({ available: false, termCalendar: { terms: [], classOverrides: {} } });
ok("이행 전 서버(available:false)에서는 예전처럼 로컬로 계속한다", r14d === false && T.calendar().terms.length === 1);
ok("★ 이행 전에는 안내를 띄우지 않는다 — 담당자가 지금 할 수 있는 일이 없다", T.noteShown() === false);
T.clearStore();

/* ─────────────────────────────────────────────────────────────────── */
section("15. ★ 강사 출입증 — classOverrides 에 자기 수업 하나만 실려 와도 판정이 같다 (2026-09-16 서버 변경)");
/* 서버가 강사 출입증 요청에는 classOverrides 를 **그 출입증의 수업 하나**로 좁혔다. terms(기관
   공통 학기·방학)는 그대로 전부 온다. 프런트가 이를 견디는지 본다.
   핵심 — 판정 경로에서 classOverrides 를 읽는 곳은 termWindowOf() **한 곳뿐**이고, 그것은
   `TERM_CAL.classOverrides[id] || null` 인 키 조회다. 그래서 "애초에 안 온 것" 과 "정말 없는 것"
   이 **둘 다 null** 로 같은 결과여야 한다. 아래가 그것을 코드로 확인한다. */
const daily2 = { ...daily, id: "cd2", name: "매일수업2", rows: ROW() };
const TERMS_FULL = [{ id:"tf", name:"공통학기", start: shift(TODAY, -20), end: shift(TODAY, 20),
                      breaks: [{ name:"공통방학", start: shift(TODAY, -3), end: shift(TODAY, -1) }] }];
const OWN_OV = { start: shift(TODAY, -5), end: shift(TODAY, 60), breaks: [] };
const PROBES = [TODAY, shift(TODAY, -2), shift(TODAY, -10), shift(TODAY, -40), shift(TODAY, 30)];

/* 대조군 — 예외가 하나도 실리지 않은 응답(관리자가 예외를 안 만든 기관과 같다) */
reset(EMPTY_CAL, [daily, daily2]); T.resetServerFlags();
await T.serverLoad({ available: true, termCalendar: { terms: TERMS_FULL, classOverrides: {} } });
const ctrl = PROBES.map(d => T.scheduledOn(1, d));      /* 1 = daily2 */

/* 강사 응답 — 자기 수업(cd)의 예외만 실려 온다 */
reset(EMPTY_CAL, [daily, daily2]); T.resetServerFlags();
await T.serverLoad({ available: true, termCalendar: { terms: TERMS_FULL, classOverrides: { [daily.id]: OWN_OV } } });
ok("기관 공통 학기는 그대로 전부 들어온다", T.calendar().terms.length === 1 && T.calendar().terms[0].name === "공통학기");
ok("실려 온 예외는 자기 수업 하나뿐이다", Object.keys(T.calendar().classOverrides).join(",") === daily.id,
  JSON.stringify(Object.keys(T.calendar().classOverrides)));
ok("★ termWindowOf() 가 자기 수업의 예외를 꺼낸다", !!T.ovOf(0) && T.ovOf(0).start === OWN_OV.start);
ok("★ termWindowOf() 는 안 실려 온 수업에 null 을 준다 — '정말 없는 것'과 같은 값이다", T.ovOf(1) === null);
ok("★ 자기 수업은 예외대로 판정한다 — 공통 방학이던 날도 예외 기간 안이라 열린다",
  T.scheduledOn(0, shift(TODAY, -2)) === true);
ok("★ 자기 수업은 예외 기간 밖이면 공통 학기 안이어도 막힌다(예외가 언제나 이긴다)",
  T.scheduledOn(0, shift(TODAY, -10)) === false);
ok("★ 안 실려 온 수업의 판정이 '예외가 없는 응답'일 때와 **한 글자도 다르지 않다**",
  JSON.stringify(PROBES.map(d => T.scheduledOn(1, d))) === JSON.stringify(ctrl),
  `강사응답 ${JSON.stringify(PROBES.map(d => T.scheduledOn(1, d)))} / 대조군 ${JSON.stringify(ctrl)}`);
ok("안 실려 온 수업도 공통 방학은 그대로 막힌다", T.scheduledOn(1, shift(TODAY, -2)) === false);
ok("안 실려 온 수업도 공통 학기 안은 열린다", T.scheduledOn(1, TODAY) === true);
ok("안 실려 온 수업도 공통 학기 밖은 막힌다", T.scheduledOn(1, shift(TODAY, -40)) === false);
ok("★ 강사 응답을 받아도 서버에 되올리지 않는다(좁혀진 목록이 기관 전체를 덮어쓰지 않는다)",
  T.puts().filter(x => x.m === "PUT").length === 0, JSON.stringify(T.puts()));
T.clearStore();

/* ─────────────────────────────────────────────────────────────────── */
section("16. 탭·책갈피 아이콘 — 인라인 SVG 로 실제로 그려진다 (2026-09-16)");
/* 왜 학사일정 파일에 있나 — 이 파일이 정본(deploy/index.html)을 통째로 띄우는 유일한 검사라
   여기에 얹었다. 지키려는 것은 아래 셋이고, 셋 다 조용히 깨지는 종류다:
     ① 아이콘이 **글꼴이 아니라 SVG** 다 — 유니코드 기호는 기기가 그 글자를 가졌는지에 달려 있어
        "외부 사용자 화면에서 두부로 깨질 확률"을 0 으로 못 만든다(⚿ 는 이 맥에서 보유 글꼴이
        단 하나였다). SVG 로 그 의존을 없앴고, 되돌아가지 않도록 여기서 못박는다.
     ② applyStructTitles() 가 탭 내용을 통째로 덮어써 **아이콘을 날리지 않는다** — 예전에
        `el.textContent = …` 이라 실제로 날아갔다. SVG 가 된 지금은 더 위험하다.
     ③ 기관이 localStorage 에 저장해 둔 옛 이름("📒 출석부")의 앞머리 기호를 털어 낸다
        (stripLeadingGlyphs). 안 털면 그림이 두 번 나온다. */
const D = w.document;
D.body.classList.add("ui-admin", "admin-settings");
w.syncBookmarkRail?.();
const iconSvgOf = (sel) => { const el = D.querySelector(sel); return el && el.querySelector("svg"); };
const TAB_SEL = (t) => `#tabs .tab[data-t="${t}"]`;
const MAIN_TABS = ["t1", "t2", "t3", "t6", "t4", "t5"];
const BOOKMARKS = ["pClass", "pData", "pSms", "pScreen", "pInst"];

ok("아이콘 정의가 12 개다(주 탭 6 + 관리 설정 책갈피 5 + 예비 아이콘)", T.iconNames().length === 12,
  T.iconNames().join(","));
for(const t of MAIN_TABS){
  const svg = iconSvgOf(`${TAB_SEL(t)} .tab-icon`);
  ok(`${t} 탭에 SVG 아이콘이 그려진다`, !!svg && svg.children.length > 0);
}
ok("★ 숨은 탭(t4 접수·t5 대기자)도 같은 형식으로 채워져 있다 — 나중에 켤 때만 어긋나면 안 된다",
  !!iconSvgOf(`${TAB_SEL("t4")} .tab-icon`) && !!iconSvgOf(`${TAB_SEL("t5")} .tab-icon`));
for(const p of BOOKMARKS){
  const svg = iconSvgOf(`#adminSettingsNav .anav[data-p="${p}"] .admin-tab-icon`);
  ok(`관리 설정 책갈피 ${p} 에 SVG 아이콘이 그려진다`, !!svg && svg.children.length > 0);
}

/* 12 개가 '한 벌' 인가 — viewBox 가 하나로 통일돼야 굵기·크기가 어긋나지 않는다 */
const allIcons = [...D.querySelectorAll("#tabs .ico, #adminSettingsNav .ico")];
ok("★ 아이콘 SVG 가 화면에 11 개 있다(주 탭 6 + 관리 책갈피 5)", allIcons.length === 11, String(allIcons.length));
ok("★ viewBox 가 모두 같다(두 책갈피가 한 화면에 떠도 한 벌로 보인다)",
  new Set(allIcons.map(s => s.getAttribute("viewBox"))).size === 1,
  [...new Set(allIcons.map(s => s.getAttribute("viewBox")))].join(" / "));
ok("★ 색을 하드코딩하지 않는다 — currentColor 만 쓴다",
  allIcons.every(s => !/(?:fill|stroke)="(?!none)(?!currentColor)/.test(s.outerHTML)));
ok("아이콘은 보조기술에 감춘다(aria-hidden) — 이름은 aria-label 이 책임진다",
  allIcons.every(s => s.getAttribute("aria-hidden") === "true"));
ok("아이콘 SVG 는 탭 순서에 끼지 않는다(focusable=false)",
  allIcons.every(s => s.getAttribute("focusable") === "false"));

/* ★ 글꼴 의존이 정말 사라졌나 — 탭·책갈피 영역에 남은 '글자로 그린 그림' 이 없어야 한다 */
const iconScope = D.getElementById("tabs").textContent
                + (D.getElementById("adminSettingsNav") ? D.getElementById("adminSettingsNav").textContent : "");
ok("★ 탭·책갈피에 이모지가 한 글자도 남아 있지 않다",
  [...iconScope].filter((c) => /\p{Extended_Pictographic}/u.test(c)).length === 0,
  JSON.stringify([...iconScope].filter((c) => /\p{Extended_Pictographic}/u.test(c))));

/* 접근성 — 이름이 aria-label 로 반드시 있어야 한다(세로 책갈피에서는 라벨이 호버 때만 보인다) */
for(const t of MAIN_TABS){
  const b = D.querySelector(TAB_SEL(t));
  ok(`${t} 탭에 aria-label 이 있다`, !!(b.getAttribute("aria-label") || "").trim(), b.getAttribute("aria-label"));
  ok(`${t} 탭의 role=tab 이 그대로다`, b.getAttribute("role") === "tab");
}

/* ② applyStructTitles() 가 아이콘을 날리지 않는다 */
T.applyTitles();
ok("★ applyStructTitles() 를 불러도 아이콘이 살아 있다",
  MAIN_TABS.every((t) => !!iconSvgOf(`${TAB_SEL(t)} .tab-icon`)));
ok("라벨도 제자리에 있다",
  D.querySelector(`${TAB_SEL("t1")} .tab-label`).textContent.trim().length > 0);
T.applyTitles(); T.applyTitles();
ok("★ 여러 번 불러도 아이콘이 겹쳐 쌓이지 않는다",
  MAIN_TABS.every((t) => D.querySelectorAll(`${TAB_SEL(t)} .tab-icon svg`).length === 1));

/* ③ 옛 기관이 저장해 둔 이모지 이름 — 앞머리 기호를 털고, 아이콘은 그대로 둔다 */
T.setTitles({ tab1: "📒 출석부", tab6: "⚙ 관리" });
T.applyTitles();
const t1b = D.querySelector(TAB_SEL("t1")), t6b = D.querySelector(TAB_SEL("t6"));
ok("★ 저장돼 있던 '📒 출석부' 의 앞머리 이모지를 털어 낸다", t1b.querySelector(".tab-label").textContent === "출석부",
  JSON.stringify(t1b.querySelector(".tab-label").textContent));
ok("★ '⚙ 관리' 도 마찬가지다", t6b.querySelector(".tab-label").textContent === "관리",
  JSON.stringify(t6b.querySelector(".tab-label").textContent));
ok("aria-label 에도 이모지가 남지 않는다",
  t1b.getAttribute("aria-label") === "출석부" && t6b.getAttribute("aria-label") === "관리");
ok("★ 그러면서 SVG 아이콘은 그대로 남는다(그림이 두 번 나오지 않는다)",
  !!iconSvgOf(`${TAB_SEL("t1")} .tab-icon`) && !!iconSvgOf(`${TAB_SEL("t6")} .tab-icon`));

/* ══════════════════════════════════════════════════════════════════════════
   17절 — 설명(help) ON/OFF 게이트 (2026-09-16 추가)

   사용자 요구: "기능과 설명에 대한 것은 모두 설명 버튼이 켜졌을 때만 보이고, 설명 OFF 에서는
   타이틀 또는 버튼만 남는다." 가르는 기준(사용자 확정) —
     · 숨긴다 = 항목·입력칸 옆에 붙박이로 적힌 **정적 설명 줄글** (.ui-explain)
     · 남긴다 = 누르거나 조작한 **결과로 나타나는 메시지**, 실제 데이터, 빈 상태 안내

   ★ 이 검사가 여기 붙는 이유 — 정본을 **통째로 띄우는** 검사가 이 파일뿐이다. JSDOM 은
     레이아웃은 못 재지만 **스타일시트 캐스케이드는 실제로 계산한다**(getComputedStyle 로 확인).
     그래서 display:none/block 과 [hidden] 가드까지 여기서 진짜로 검증된다.
   ★ 지우면 안 되는 것을 지키는 쪽이 더 중요하다 — 제외 목록(role=status · gerr · bad ·
     빈 상태 문구)이 설명 OFF 에서도 살아 있는지를 **값으로** 못 박는다.
   ═══════════════════════════════════════════════════════════════════════ */
section("17. 설명(help) ON/OFF — 설명 줄글만 접히고 상태·경고·고지는 남는다");

const BODY = D.body;
const helpOff = () => BODY.classList.remove("ui-help-on");
const helpOn  = () => BODY.classList.add("ui-help-on");
/* 조상까지 거슬러 보는 가시성 — getComputedStyle 은 조상의 display:none 을 물려주지 않는다 */
const shown = (el) => {
  for (let n = el; n && n.nodeType === 1 && n !== BODY.parentElement; n = n.parentElement) {
    if (n.hasAttribute && n.hasAttribute("hidden")) return false;
    if (w.getComputedStyle(n).display === "none") return false;
  }
  return true;
};
const byText = (sel, needle) =>
  [...D.querySelectorAll(sel)].find((e) => (e.textContent || "").replace(/\s+/g, " ").includes(needle));

helpOff();

/* ── 17-1. 토글이 실제로 body 에 표를 남긴다 ── */
const helpBtn = D.getElementById("uiHelp");
ok("설명 버튼이 있고 기본값은 OFF 다", !!helpBtn && !BODY.classList.contains("ui-help-on"));
ok("설명 상태를 저장하지 않는다 — 새로고침하면 OFF 로 시작한다(초기 마크업에 ui-help-on 이 없다)",
  !/<body[^>]*class="[^"]*ui-help-on/.test(html));

/* ── 17-2. 마킹이 실제로 붙어 있다 ── */
const marked = [...D.querySelectorAll(".ui-explain")];
ok("★ 설명 줄글에 .ui-explain 이 붙었다 (30개 이상)", marked.length >= 30, `${marked.length}개`);

/* 대표 설명 줄글 — 사용자가 직접 예로 든 것과 작업 지시에 적힌 것 */
const EXPLAIN_SAMPLES = [
  ["출석부 조작 설명", "#t1Desc", "칸을 누르면 상태가 바뀝니다"],
  ["상단 부제 캡션", ".notebook-caption", "오늘의 수업과 참여 기록"],
  ["결석알림 두 경로 설명", null, "결석이 저장되면 두 경로로 나갑니다"],
  /* #t2 의 .desc 는 정본 스크립트가 실행 시점에 문구를 갈아 끼운다(설명 텍스트인 것은 그대로다) */
  ["확인 목록 설명", "#t2 > .desc", "저장합니다"],
  ["참여자 검색 설명", null, "이름 또는 회원번호로 찾습니다"],
  ["학사일정 설명", null, "학기 기간 밖의 날짜"],
  ["강사 코드 설명", null, "코드는 수업(반) 단위로 발급됩니다"],
  ["입력 제약 안내(분)", null, "60~1440분"],
  ["입력 제약 안내(건수)", null, "1~500건"],
  ["발송금지시간 설명", null, "이 시간대에는 문자를 보내지 않고"],
  ["치환어 설명", null, "는 보낼 때 실제 값으로 바뀝니다"],
  ["일괄 업로드 설명", null, "엑셀에서 표를 복사해"],
  ["개인정보 안내(인라인)", null, "이 브라우저에만"],
];
for (const [label, sel, needle] of EXPLAIN_SAMPLES) {
  const el = sel ? (D.querySelector(sel) || byText(".ui-explain", needle)) : byText(".ui-explain, .hint, .desc, p, span", needle);
  if (!el) { ok(`[찾음] ${label}`, false, `'${needle}' 를 가진 요소가 없다`); continue; }
  ok(`${label} — .ui-explain 으로 마킹돼 있다`, el.classList.contains("ui-explain"), el.className);
  helpOff();
  const offHidden = !shown(el);
  helpOn();
  const onShown = shown(el) || !!el.closest("[hidden]");   /* hidden 조상 안이면 화면 자체가 안 열린 것 */
  helpOff();
  ok(`${label} — 설명 OFF 에서 안 보인다`, offHidden);
  ok(`${label} — 설명 ON 에서 보인다(또는 그 화면이 닫혀 있다)`, onShown);
}

/* ── 17-3. ★ 제외 목록 — 설명 OFF 에서도 남아야 하는 것들 ── */
/* (가) role="status" — 조작 결과·진행 상황 */
/* absResultDetail 은 발송 결과가 그려질 때 JS 가 만든다 — 정본 원문에서 마킹 여부만 본다 */
const STATUS_IDS = ["publicNotice", "sheetRangeNote", "analysisStatus", "termLocalOnlyNote", "smsMsg", "wbMsg"];
for (const id of STATUS_IDS) {
  const el = D.getElementById(id);
  if (!el) { ok(`[찾음] role=status #${id}`, false, "요소가 없다"); continue; }
  ok(`#${id}(role=status) 에는 설명 마킹이 붙지 않았다`, !el.classList.contains("ui-explain"), el.className);
  helpOff();
  ok(`#${id} 는 설명 OFF 에서도 CSS 로 숨지 않는다`,
    w.getComputedStyle(el).display !== "none" || el.hasAttribute("hidden"),
    "display=" + w.getComputedStyle(el).display);
}
ok("★ .ui-explain 과 role=status 를 겸하는 요소가 하나도 없다",
  D.querySelectorAll('.ui-explain[role="status"], .ui-explain[aria-live]').length === 0,
  [...D.querySelectorAll('.ui-explain[role="status"], .ui-explain[aria-live]')].map(e => e.id || e.className).join(","));

/* (나) .gerr[role=alert] — 오류 슬롯.
   ★★ 2026-09-18 계약 변경(사용자 지시: "빨간 경고와 오류발생안내는 상황발생시 팝업으로 뜨도록 하고").
   예전 계약은 "오류 슬롯에는 설명 마킹이 하나도 붙지 않았다" 였다. 이제는 **산입하되 발생하는
   순간 팝업으로 알린다** — 화면은 비우고, 대신 놓치지 않게 한다. 슬롯을 비워 두는 설계(자리를
   미리 잡아 둔다)는 그대로다. 실제로 팝업이 뜨는지는 test/front-explain-scope-test.mjs 7절이
   정본 함수를 태워서 지킨다. 여기서는 **마킹과 배선이 있는가**만 본다. */
const gerrs = [...D.querySelectorAll('.gerr[role="alert"]')];
ok("오류 슬롯(.gerr[role=alert])이 그대로 있다 (15개 이상)", gerrs.length >= 15, `${gerrs.length}개`);
ok("★ 오류 슬롯은 설명모드에 산입됐다(설명 OFF 면 화면에서 빠진다)",
  gerrs.every((e) => e.classList.contains("ui-explain")),
  gerrs.filter((e) => !e.classList.contains("ui-explain")).map((e) => e.id || e.className).join(","));
ok("★ 숨은 대신 발생 시 알리는 배선이 있다 — 오류 슬롯을 지켜본다",
  /function watchHiddenErrorSlots\(\)/.test(html) && /querySelectorAll\(".gerr.ui-explain"\)/.test(html));
ok("★ 그 알림은 설명 게이트 하나만 읽는다(새 상태를 만들지 않았다)",
  /function notifyIfHidden\(msg\)\{\s*if\(!msg \|\| explainOn\(\)\) return;/.test(html.replace(/\n\s*/g, "")),
  "notifyIfHidden 정의를 못 찾았다");
helpOff();
const gateErr = D.getElementById("gateErr");
ok("#gateErr 는 설명 ON 에서 인라인으로 보인다", !!gateErr && gateErr.classList.contains("ui-explain"));

/* (다) .bad — 경고·파괴적 고지
   ★★ 2026-09-18 계약 변경(사용자 지시). 예전 계약은 "`.bad` 에는 설명 마킹이 하나도 붙지
   않았다" 였다. 이제는 **한 번의 사용자 동작에 한 번 뜨는 경고**만 산입하고 그 순간 팝업으로
   알린다. 반대로 **렌더할 때마다 다시 그려지는 상태 배지**와 **목록·표에 행마다 섞여 나오는
   경고**는 팝업으로 만들면 한 화면에 창이 수십 번 뜨므로 **인라인 그대로 화면에 남긴다**
   (= 산입하지 않는다). 그 경계를 아래에서 이름으로 못박는다. */
const bads = [...D.querySelectorAll(".bad")];
ok(".bad 경고 문구가 정본 원문에 그대로 있다 (40개 이상)", (html.match(/class="bad[ "]/g) || []).length >= 40,
  String((html.match(/class="bad[ "]/g) || []).length));
ok("화면에 그려진 .bad 도 남아 있다 (10개 이상)", bads.length >= 10, `${bads.length}개`);
ok("#absResultDetail(발송 결과 role=status)에는 설명 마킹이 없다", !/class="[^"]*ui-explain[^"]*"[^>]*id="absResultDetail"|id="absResultDetail"[^>]*class="[^"]*ui-explain/.test(html));
/* 산입한 쪽 — 한 동작에 한 번 뜨는 경고. 숨는 대신 그 자리에서 팝업으로 알린다. */
for (const [label, needle] of [
  ["동기화 키 1회 노출 경고", '<p class="bad ui-explain" style="margin:0 0 6px"><b>이 키는 지금 한 번만 표시됩니다.</b>'],
  ["명부 미리보기 — 전화번호 열 무시", '<p class="bad ui-explain" style="margin:0 0 8px">전화번호 열이 있어'],
  ["명부 미리보기 — 회원번호 빈 줄", '<p class="bad ui-explain" style="margin:0 0 8px">회원번호가 빈 줄이'],
  ["명부 미리보기 — 없는 수업", '<p class="bad ui-explain" style="margin:0 0 8px">서버에 없는 수업이라 건너뜁니다'],
  ["명부 미리보기 — 같은 이름 수업", '<p class="bad ui-explain" style="margin:0 0 8px">같은 이름의 수업이 여럿이라'],
  ["명부 저장 실패", '<span class="bad ui-explain">이 브라우저에 저장하지 못했습니다</span>'],
  ["표 파싱 실패(수업)", '$("dataPreview").innerHTML = `<p class="bad ui-explain" style="margin-top:12px">${esc(r.error)}</p>`; notifyIfHidden(r.error);'],
  ["표 파싱 실패(명부)", 'box.innerHTML = `<p class="bad ui-explain" style="margin-top:12px">${esc(r.error)}</p>`; notifyIfHidden(r.error);'],
]) ok(`산입+팝업 — ${label}`, html.includes(needle), needle.slice(0, 46));
ok("★ 숨은 경고를 한 칸에서 모아 한 번만 알린다(한 동작 = 한 팝업)",
  /function notifyHiddenIn\(el\)/.test(html) && (html.match(/notifyHiddenIn\(/g) || []).length >= 4,
  String((html.match(/notifyHiddenIn\(/g) || []).length));
/* 산입하지 않은 쪽 — 상태 배지와 행 단위 경고는 화면에 그대로 남는다(팝업이 수십 번 뜨면 안 된다) */
const demoNote = D.getElementById("pushDemoNote");
ok("★ 상태 배지 — 데모 안내(#pushDemoNote)는 인라인 그대로 남는다(렌더마다 다시 그려진다)",
  !!demoNote && /저장되지 않습니다/.test(demoNote.textContent) && !demoNote.classList.contains("ui-explain"));
for (const [label, needle] of [
  ["발송 자격 없음 배지", '<span class="bad">서버에 봉투 암호 열쇠(SENS_KEK)가 없습니다</span>'],
  ["알림 기기 없음 배지", '<b class="bad">알림 받는 기기가 없습니다</b>'],
  ["발송 전 차단 사유 블록", '<p class="hint bad" style="margin:0 0 8px">${blocks.join("<br>")}</p>'],
  ["결석자 목록 빈/잠김 안내", '<p class="bad" style="margin-top:12px">${esc('],
]) ok(`인라인 유지 — ${label}`, html.includes(needle), needle.slice(0, 40));
ok("★ 행마다 나오는 실패 사유(SMS_FAIL_TEXT 표)는 팝업으로 만들지 않았다",
  /SMS_FAIL_TEXT/.test(html) && !/SMS_FAIL_TEXT[\s\S]{0,400}notifyIfHidden/.test(html));

/* (라) 빈 상태 문구 — 숨기면 빈 화면만 남는다. JS 가 만드는 것이라 정본 원문에서 확인한다 */
for (const empty of ["확인이 필요한 결석이 없습니다", "등록된 학기가 없습니다", "이 수업에는 참여자가 없습니다", "저장할 줄이 없습니다", "못 받은 분이 없습니다"]) {
  const i = html.indexOf(empty);
  ok(`빈 상태 문구 '${empty}' 가 그대로 있다`, i > 0);
  /* 그 문구를 담은 태그가 ui-explain 으로 마킹되지 않았는지 — 앞쪽 200자 안의 여는 태그를 본다 */
  if (i > 0) ok(`빈 상태 문구 '${empty}' 에는 설명 마킹이 없다`, !/ui-explain[^>]*>[^<]*$/.test(html.slice(Math.max(0, i - 200), i)));
}

/* (마) 실데이터·카운터 — 숨기면 "전원에게 보냈다" 고 믿게 된다 */
for (const live of ["번호없음·번호오류", "명에게 발송 중입니다", "보낼 수 있는 분"]) {
  const i = html.indexOf(live);
  ok(`실데이터 문구 '${live}' 에는 설명 마킹이 없다`, i > 0 && !/ui-explain[^>]*>[^<]*$/.test(html.slice(Math.max(0, i - 200), i)));
}
for (const id of ["absBytes", "freeBytes", "pfTplBytes", "autoMeta", "autoReason", "smsCfgLast", "apState", "staffGateDesc", "todayDate"]) {
  const el = D.getElementById(id);
  ok(`#${id}(상태·카운터)에는 설명 마킹이 없다`, !!el && !el.classList.contains("ui-explain"), el ? el.className : "요소 없음");
}

/* ── 17-4. 법적 고지 — 설명 on/off 와 무관하게 닿는 외부 독립 disclosure ── */
/* 법적 안내는 노트 바깥 stage footer에 있고, 이용안내와 개인정보 처리방침은
   각각 독립된 native button+[hidden] 패널로 동작한다. */
const stageFooter = D.getElementById("stageFooter");
const legal = D.getElementById("legalCredits");
const ADMIN = () => D.body.classList.add("ui-admin");
const NOTADMIN = () => D.body.classList.remove("ui-admin");
const usageBtn = D.getElementById("usageOpen");
const usageBox = D.getElementById("usageCreditsBox");
const privacyBtn = D.getElementById("privacyOpen");
const privacyBox = D.getElementById("privacyCreditsBox");
ok("★ 외부 stage footer가 있다", !!stageFooter);
ok("★ 법적 고지 모아 보기 구역이 있다", !!legal);
ok("★ 법적 고지 구역은 노트 바깥 stage footer에 있다",
  !!legal && legal.closest(".wrap") === null && legal.closest("#stageFooter") === stageFooter);
ok("★ 법적 고지 구역은 설명 마킹 대상이 아니다", !!legal && !legal.classList.contains("ui-explain"));
ok("★ 법적 고지 구역은 <section> 이 아니다 — 전역 section{display:none} 에 걸리면 통째로 사라진다",
  !!legal && legal.tagName !== "SECTION", legal ? legal.tagName : "");
ok("★ 이용안내·개인정보 처리방침 두 독립 disclosure가 있다",
  !!usageBtn && !!privacyBtn && usageBtn.textContent.trim() === "이용안내" &&
  privacyBtn.textContent.trim() === "개인정보 처리방침");
ok("★ 이용안내 disclosure가 기본 접힘이다",
  !!usageBtn && !!usageBox && usageBtn.getAttribute("aria-controls") === "usageCreditsBox" &&
  usageBtn.getAttribute("aria-expanded") === "false" && usageBox.hidden === true);
ok("★ 개인정보 처리방침 disclosure가 기본 접힘이다",
  !!privacyBtn && !!privacyBox && privacyBtn.getAttribute("aria-controls") === "privacyCreditsBox" &&
  privacyBtn.getAttribute("aria-expanded") === "false" && privacyBox.hidden === true);
ok("★ 두 disclosure 토글은 설명 줄글이 아니다",
  !!usageBtn && !!privacyBtn && !usageBtn.classList.contains("ui-explain") &&
  !privacyBtn.classList.contains("ui-explain"));
NOTADMIN(); w.syncLegalCredits();
for (const state of ["OFF", "ON"]) {
  state === "ON" ? helpOn() : helpOff();
  ok(`★ 공개 화면에서 법적 토글이 설명 ${state} 에도 보인다`, shown(usageBtn) && shown(privacyBtn));
  ok(`   ↳ 두 전문은 설명 ${state} 에서 접혀 있다`, usageBox.hidden && privacyBox.hidden);
}
helpOff();
usageBtn.click();
ok("★ 이용안내를 누르면 해당 전문만 펼쳐진다",
  usageBox.hidden === false && privacyBox.hidden && usageBtn.getAttribute("aria-expanded") === "true");
usageBtn.click();
ok("★ 이용안내를 다시 누르면 접힌다",
  usageBox.hidden === true && usageBtn.getAttribute("aria-expanded") === "false");
privacyBtn.click();
ok("★ 개인정보 처리방침을 누르면 해당 전문만 펼쳐진다",
  privacyBox.hidden === false && usageBox.hidden && privacyBtn.getAttribute("aria-expanded") === "true");
privacyBtn.click();
ok("★ 개인정보 처리방침을 다시 누르면 접힌다",
  privacyBox.hidden === true && privacyBtn.getAttribute("aria-expanded") === "false");
ADMIN(); w.syncLegalCredits();
for (const state of ["OFF", "ON"]) {
  state === "ON" ? helpOn() : helpOff();
  ok(`★ 관리자 화면에서 법적 토글이 설명 ${state} 에도 보인다`, shown(usageBtn) && shown(privacyBtn));
  ok(`   ↳ 관리자도 두 전문은 설명 ${state} 에서 기본 접힘이다`, usageBox.hidden && privacyBox.hidden);
}
helpOff();
ok("★ 강사 화면(.ui-teacher)에서는 이 구역이 숨겨진다",
  /body\.ui-teacher \.stage-footer\{display:none\}/.test(html));
ok("★ disclosure 스크립트는 두 패널을 각각 접는다",
  /function syncLegalCredits\(\)\{[\s\S]*?setLegalPanel\("usageOpen", false\);[\s\S]*?setLegalPanel\("privacyOpen", false\);/.test(html));
ADMIN(); w.syncLegalCredits();   /* 아래 본문 검사는 관리자 화면 기준이다 */
const legalText = legal ? legal.textContent.replace(/\s+/g, " ") : "";
/* ★ 2026-10-29 지적 4-1·4-2 — 전화번호 문구를 기준 문장으로 바꿨다(서버 DB 저장 없음 + 발송 경로 Worker → SENS).
   ★ v56 — 연락 기록 절은「조치 종류만 서버에 기록합니다」로 바뀌었다(예전「종류(연락함·대면함·보류…)만 기록됩니다」).
   ★ 2026-10-29 — AI 절에 내부 전달 범위, 꼬리말에 정식 방침 문서 경로, 연락 기록 절에 기기 잔존 안내를 덧붙였다. */
const PHONE_STD = "전화번호는 서버 DB에 저장하지 않습니다. 문자 발송 때 수신번호와 문자 내용은 Cloudflare Worker를 거쳐 Naver Cloud SENS로 전송됩니다.";
for (const must of [
  "이 브라우저에만", PHONE_STD,
  "AI 에 전달하지 않습니다", "알림으로 나가지 않습니다",
  "참여자 실명이 그 컴퓨터에 파일로 남습니다", "조치 종류만 서버에 기록합니다",
  "로그아웃해도 이 기기에 남습니다. 여러 사람이 쓰는 기기에서는 기록을 지워 주세요.",
  "회원번호·기관명·출결 지표(담당자 이메일 포함)", "상위 20명의 집계 수치·날짜·근거 코드",
  "docs/legal/개인정보처리방침.md",
  "비밀번호는 이 앱이 다루지 않습니다",
]) ok(`법적 고지에 '${must.slice(0, 22)}' 가 들어 있다`, legalText.includes(must));
ok("★ 법적 고지에 옛 문구('서버·개발자에게 올라가지 않습니다'·'서버에는 전화번호가 없습니다')가 없다",
  !legalText.includes("서버·개발자에게 올라가지 않습니다") && !legalText.includes("서버에는 전화번호가 없습니다"));
/* 중복이던 두 문장이 한 곳으로 합쳐졌는지 — 모아 보기 안에서 같은 문장이 두 번 나오면 안 된다 */
ok("★ 전화번호 기준 문장이 모아 보기 안에서 한 번만 나온다",
  legalText.split(PHONE_STD).length - 1 === 1,
  String(legalText.split(PHONE_STD).length - 1));
NOTADMIN();

/* ── 17-5. [hidden] 가드 — 설명을 켰다고 JS 가 감춘 것이 튀어나오면 안 된다 ── */
/* ★★ 2026-09-18 — 계약이 바뀌었다(사용자 지시). #pickClassHint 「담당 수업을 눌러 출석부
   코드를 입력하세요.」는 **설명 줄글이 아니라 공개 화면의 유일한 행동 안내**다 — 설명을 꺼도
   보여야 들어가는 길을 안다. 그래서 산입에서 빼고, 이 절이 지키던 [hidden] 가드는 같은 규칙을
   쓰는 **다른 산입 요소**(#gateDesc)로 옮겨 그대로 지킨다. 예전 단언(“#pickClassHint 가 설명
   줄글로 마킹돼 있다”)을 지우지 않고 **뒤집어** 적어 둔다 — 다시 붙이면 여기서 걸린다. */
const pickHint = D.getElementById("pickClassHint");
ok("★ #pickClassHint 는 설명 줄글이 아니다(설명 OFF 에서도 남는다)",
  !!pickHint && !pickHint.classList.contains("ui-explain"), pickHint ? pickHint.className : "");
ok("★ 정본 스크립트가 #pickClassHint 에 다시 ui-explain 을 붙이지 않는다",
  !/pickClassHint'\)\?\.classList\.add\('ui-explain'\)/.test(html));
{
  helpOff();
  const wasHidden = pickHint.hidden; pickHint.hidden = false;
  ok("★ #pickClassHint 는 설명 OFF 에서 CSS 로 숨지 않는다", w.getComputedStyle(pickHint).display !== "none",
    "display=" + w.getComputedStyle(pickHint).display);
  pickHint.hidden = wasHidden;
}
/* 가드 자체는 요소를 가리지 않는다 — 화면에 실제로 붙은 표본으로 같은 규칙을 그대로 태운다
   (#gateDesc 처럼 닫힌 대화상자 안에 있는 요소를 쓰면 조상 display:none 에 가려 헛돈다). */
ok("★ [hidden] 가드 규칙이 정본에 있다",
  /\.ui-help-on \.ui-explain\[hidden\]\{display:none!important\}/.test(html));
{
  const probe = D.createElement("p");
  probe.className = "hint ui-explain"; probe.textContent = "설명 줄글 표본";
  D.body.appendChild(probe);
  probe.hidden = true; helpOn();
  ok("★ 설명 ON 이어도 hidden 인 요소는 계속 숨는다([hidden] 가드)", !shown(probe),
    w.getComputedStyle(probe).display);
  probe.hidden = false;
  ok("hidden 을 풀면 설명 ON 에서 보인다", shown(probe), w.getComputedStyle(probe).display);
  helpOff();
  ok("설명 OFF 로 돌아가면 다시 숨는다", !shown(probe));
  probe.remove();
}

/* ── 17-6. 껐다 켜도 어긋나지 않는다 ── */
const snap = () => marked.filter((e) => shown(e)).length;
helpOff(); const off1 = snap();
helpOn();  const on1 = snap();
helpOff(); const off2 = snap();
helpOn();  const on2 = snap();
helpOff();
ok("★ 설명 OFF 에서 보이는 설명 줄글은 0개다", off1 === 0, String(off1));
ok("★ 설명 ON 에서는 설명 줄글이 나타난다", on1 > 0, String(on1));
ok("★ 껐다 켜도 같은 수로 돌아온다", off1 === off2 && on1 === on2, `OFF ${off1}/${off2} · ON ${on1}/${on2}`);

/* ── 17-7. 강사 화면 — 셀의 네이티브 툴팁에서 조작 설명을 뺐다 ── */
ok("★ 강사 셀의 조작 설명이 title 이 아니라 data-ui-help 로 옮겨졌다(설명 ON 에서만 뜬다)",
  html.includes('data-ui-help="클릭마다 미체크 → 출석 → 결석 → 공결 → 미체크 순서로 바뀌며 즉시 저장됩니다."'));
ok("상태를 알리는 두 갈래(아직 오지 않은 날짜·저장하는 중)는 title 로 남겼다",
  html.includes('title="아직 오지 않은 날짜입니다"') && html.includes('title="저장하는 중입니다"'));
ok("강사 셀의 접근 가능한 이름(aria-label)은 그대로다 — title 을 뺐다고 이름이 사라지지 않는다",
  html.includes('aria-label="${esc(r.name)} ${esc(st||\'미체크\')}, 출석 상태 변경"'));

/* ── 17-8. 빈 껍데기가 남지 않는다 — 컨테이너째 다룬 자리 ── */
ok("★ 로컬 폴더 설명 표의 두 줄은 <tr> 째 마킹했다(빈 행이 남지 않는다)",
  D.querySelectorAll("tr.ui-explain").length === 2, String(D.querySelectorAll("tr.ui-explain").length));
ok("표 줄 복원 규칙(display:table-row)이 있다", /\.ui-help-on tr\.ui-explain\{display:table-row!important\}/.test(html));
const adminContext = D.querySelector("#adminSheet .admin-context");
const adminContextText = adminContext?.querySelector("#adminContextText");
/* ★ v56 — 왼쪽 면 제목은 탭마다 바뀐다(수업 → 수업 목록 · 데이터 → 데이터 입력 · 문자 → 문자 기록).
   운영 현황 제목·요약은 작업 면이 없는 탭(화면·보안)에서 나온다. 그 탭으로 옮겨 본 뒤 원래 탭으로 돌린다. */
const adminNavBtn = p => D.querySelector(`#adminSettingsNav .anav[data-p="${p}"]`);
const adminNavBefore = D.querySelector("#adminSettingsNav .anav.on")?.dataset.p || "pClass";
adminNavBtn("pInst")?.click();
const leafTitleOnInst = adminContext?.querySelector(".admin-leaf-title")?.textContent.trim();
const summaryShownOnInst = !!adminContext?.querySelector(".admin-ops-summary") && !adminContext.querySelector(".admin-ops-summary").hidden;
adminNavBtn(adminNavBefore)?.click();
ok("★ 관리 노트는 운영 현황 제목·현황을 남기고 설명 문구만 숨긴다(빈 면이 안 생긴다)",
  !!adminContext && !adminContext.classList.contains("ui-explain") &&
  leafTitleOnInst === "운영 현황" && summaryShownOnInst &&
  w.getComputedStyle(adminContext).display !== "none" &&
  !!adminContext.querySelector(".admin-ops-summary") &&
  !!adminContextText?.classList.contains("ui-explain") &&
  w.getComputedStyle(adminContextText).display === "none");
ok("★ #pInst 의 접이식 설명은 <details> 째 마킹했다(빈 <details> 가 안 남는다)",
  html.includes("details.className='ui-guidance-details ui-explain';"));
/* ★ 2026-09-18 — #pickClassHint 를 산입에서 빼면서 classList.add('ui-explain') 호출이 사라졌다.
   이 단언이 지키려던 것은 "죽은 .ui-guidance 규칙에 다시 기대지 않는다" 이므로 그쪽만 본다. */
ok("★ 죽은 .ui-guidance 대신 새 클래스를 쓴다(006a229 로 뒤집힌 규칙에 다시 기대지 않는다)",
  html.includes("ui-guidance-details ui-explain") && !html.includes("classList.add('ui-guidance')"));


/* ═══════════════════════════════════════════════════════════════════
   18. ★★ 회귀 — 방학·학기 밖에 강사가 출석을 못 찍던 문제 (2026-09-16)

   무엇이 잘못됐었나: 학사일정(termAllows)을 scheduledOn() 맨 앞에 넣으면서, **조회 범위를
   정하려던 판정이 "수업이 존재하지 않는다" 는 판정으로 번졌다.** renderPublic() 의 오늘 수업
   카드가 0 건이 되어 "오늘 열리는 수업이 없습니다" 만 떴고, 그 카드가 강사가 출석부에 들어가는
   **유일한 길**이라 방학 중 보강 수업의 출석을 아예 못 찍었다.

   고친 방향: 판정을 셋으로 갈랐다.
     scheduledOn()        주기만      — 오늘 이 수업이 있는가
     inTermWindow()       학사일정만  — 이 날이 학기 창 안인가(화면에 밝힐 사실)
     scheduledOnInTerm()  둘 다       — 조회 범위(월별·임의기간·최근 회차 창)
   그리고 "오늘 찍을 자리"(todaySheetCol)를 조회 창과 분리했다.

   이 절이 지키는 것 — **두 요구가 부딪히지 않는다**:
     ① 방학·학기 밖에도 오늘 수업 카드가 나오고 강사가 찍을 수 있다
     ② 그때 "오늘은 학기 기간이 아닙니다" 를 화면이 밝힌다(조용히 평소처럼 보이지 않는다)
     ③ 그래도 월별·기간 조회에는 학기 밖 날짜가 새어 나오지 않는다
   ═══════════════════════════════════════════════════════════════════ */
section("18-1. 방학이 오늘을 덮어도 — 카드가 나오고 강사가 찍는다");
const BRK_TODAY = {
  terms: [{ id: "t1", name: "2학기", start: shift(TODAY, -100), end: shift(TODAY, 100),
            breaks: [{ name: "방학", start: shift(TODAY, -1), end: shift(TODAY, 1) }] }],
  classOverrides: {},
};
reset(BRK_TODAY, [daily]);
ok("주기로는 오늘이 수업일이다(cycleOn)", T.cycleOn(0, TODAY) === true);
ok("학사일정으로는 오늘이 학기 창 밖이다(inTermWindow)", T.inTerm(0, TODAY) === false);
ok("조회 판정은 오늘을 내지 않는다(scheduledOnInTerm)", T.scheduledOn(0, TODAY) === false);

T.public();
ok("★ 오늘 수업 카드가 나온다 — 방학이어도 0 건이 되지 않는다",
  T.todayCardsText().includes("매일수업"), T.todayCardsText().slice(0, 140));
ok("★ '오늘 열리는 수업이 없습니다' 가 뜨지 않는다",
  !T.todayCardsText().includes("오늘 열리는 수업이 없습니다"), T.todayCardsText().slice(0, 140));
ok("★ 학기 밖이라는 사실을 공개 화면이 밝힌다",
  /오늘은 학기 기간이 아닙니다/.test(T.todayCardsText()), T.todayCardsText().slice(0, 200));

const tc18 = T.todayCol(0);
ok("★ 오늘 기록 칸이 생긴다(조회 창 뒤 첨자)", !!tc18 && tc18.j === 6 && tc18.iso === TODAY && tc18.outsideTerm === true,
  JSON.stringify(tc18));
ok("조회 창(_iso)에는 오늘이 없다 — 창을 밟지 않았다", !T.isoOf(0).includes(TODAY), JSON.stringify(T.isoOf(0)));

T.teacher(); T.render();
ok("★ 강사 화면의 칸이 잠기지 않는다(출석을 찍을 수 있다)", T.teacherEnabled() === 1,
  `열린 칸 ${T.teacherEnabled()} / 전체 ${T.teacherCells().length}`);
ok("★ 강사 화면도 학기 밖이라는 사실을 밝힌다",
  /오늘은 학기 기간이 아닙니다/.test(T.wrapText()), T.wrapText().slice(0, 200));
ok("보강으로 기록한다는 것까지 말한다", /보강/.test(T.wrapText()));

/* ─────────────────────────────────────────────────────────────────── */
section("18-2. 학기 사이 공백(오늘이 어느 학기에도 없다)에도 같다");
const P18 = { id: "p", name: "1학기", start: shift(TODAY, -200), end: shift(TODAY, -100), breaks: [] };
const F18 = { id: "f", name: "2학기", start: shift(TODAY, 100), end: shift(TODAY, 200), breaks: [] };
reset({ terms: [P18, F18], classOverrides: {} }, [daily]);
T.public();
ok("★ 학기 사이에도 오늘 수업 카드가 나온다", T.todayCardsText().includes("매일수업"), T.todayCardsText().slice(0, 140));
ok("★ 그 사실을 밝힌다", /오늘은 학기 기간이 아닙니다/.test(T.todayCardsText()));
T.teacher(); T.render();
ok("★ 강사가 찍을 수 있다", T.teacherEnabled() === 1, String(T.teacherEnabled()));

/* ─────────────────────────────────────────────────────────────────── */
section("18-3. ★ 그래도 조회에는 학기 밖 날짜가 새어 나오지 않는다 (두 요구가 부딪히지 않는다)");
reset(BRK_TODAY, [daily]);
const span18 = T.between(0, shift(TODAY, -2), shift(TODAY, 2));
ok("★ 임의 기간 조회가 방학 사흘을 내지 않는다",
  !span18.includes(TODAY) && !span18.includes(shift(TODAY, -1)) && !span18.includes(shift(TODAY, 1)),
  JSON.stringify(span18));
ok("방학 밖 날짜는 그대로 낸다", span18.includes(shift(TODAY, -2)) && span18.includes(shift(TODAY, 2)),
  JSON.stringify(span18));
T.admin(); T.setRange({ mode: "month", month: TODAY.slice(0, 7), from: "", to: "" }); T.render();
ok("★ 월별 조회의 열에도 오늘(방학)이 없다",
  !T.headers().includes(sheetLabel(TODAY)), `${sheetLabel(TODAY)} / ${JSON.stringify(T.headers())}`);
reset({ terms: [P18, F18], classOverrides: {} }, [daily]);
ok("★ 학기 사이 공백에서도 임의 기간 조회는 빈 배열이다",
  T.between(0, shift(TODAY, -5), shift(TODAY, 5)).length === 0,
  JSON.stringify(T.between(0, shift(TODAY, -5), shift(TODAY, 5))));

/* ─────────────────────────────────────────────────────────────────── */
section("18-4. 담당자(mgr) 화면 — '—' 여섯 칸 대신 왜 비었는지 말한다");
reset({ terms: [F18], classOverrides: {} }, [weekly]);   /* 학기가 전부 미래 → 모을 과거 회차가 없다 */
T.mgr(); T.render();
ok("★ '—' 만 있는 빈 표를 내지 않는다", T.hasTable() === false);
ok("★ 왜 비었는지 말한다", /보여 드릴 지난 수업일이 없습니다/.test(T.wrapText()), T.wrapText().slice(0, 160));
ok("★ 오늘 수업은 열린다는 사실을 함께 말한다(보강)", /보강/.test(T.wrapText()), T.wrapText().slice(0, 300));
ok("학사일정을 어디서 보는지 알려 준다", /학사일정/.test(T.wrapText()));

/* ─────────────────────────────────────────────────────────────────── */
section("18-5. 매일·격주 수업이 '월요일 수업' 으로 보이지 않는다 (작업 3)");
/* daily 의 day 는 등록 기본값 "월" 이 그대로 남는다 — 그 상태를 그대로 재현한다. */
const dailyMon = { id: "cdm", name: "보강반", day: "월", time: "13:00-14:00", place: "D",
                   recurrence: "daily", cap: 9, enr: 1, wait: 0, rows: ROW() };
const weeklyFri = { id: "cwf", name: "금요반", day: "금", time: "15:00-16:00", place: "E",
                    recurrence: "weekly", cap: 9, enr: 1, wait: 0, rows: ROW() };
reset(EMPTY_CAL, [dailyMon, weeklyFri]);
ok("헬퍼가 매일을 '매일' 로 준다", T.recurLabel(0) === "매일", T.recurLabel(0));
ok("헬퍼가 매주를 '매주 ○요일' 로 준다", T.recurLabel(1) === "매주 금요일", T.recurLabel(1));
T.admin(); T.render();
ok("★ 수업 선택 드롭다운이 '매일' 로 적는다", /매일/.test(T.pickText()), T.pickText());
ok("★ 드롭다운의 매일 수업이 '월요일' 로 적히지 않는다",
  !/보강반 · 월/.test(T.pickText()), T.pickText());
ok("★ 출석부 제목줄이 '매일' 이다", /매일/.test(T.wrapText()), T.wrapText().slice(0, 120));
ok("★ 출석부 하단이 '월요일 수업' 이 아니다 — 위아래가 어긋나지 않는다",
  !/월요일 수업/.test(T.wrapText()), T.wrapText().slice(-320));
ok("출석부 하단이 '(매일 수업)' 으로 적힌다", /\(매일 수업\)/.test(T.wrapText()), T.wrapText().slice(-320));
T.public();
ok("★ 공개 화면 '바로 참여 가능한 수업' 도 '매일' 이다", /매일/.test(T.openListText()), T.openListText());
ok("★ 거기서도 '월' 로 적히지 않는다", !/보강반\s*월/.test(T.openListText()), T.openListText());
/* 격주 — 같은 헬퍼가 다룬다 */
reset(EMPTY_CAL, [biweekly]);
ok("헬퍼가 격주를 '격주 ○요일' 로 준다", T.recurLabel(0) === "격주 " + WD + "요일", T.recurLabel(0));
T.admin(); T.render();
ok("★ 격주 수업의 출석부 제목줄·하단이 같은 말을 쓴다",
  T.wrapText().includes("격주 " + WD + "요일"), T.wrapText().slice(0, 140));

/* ─────────────────────────────────────────────────────────────────── */
section("18-6. 반복을 바꾸면 **저장 전에도** 날짜가 다시 계산된다 (작업 4-2)");
const monday = { id: "cm", name: "월요반", day: "월", time: "10:00-11:00", place: "F",
                 recurrence: "weekly", cap: 9, enr: 1, wait: 0, rows: ROW() };
reset(EMPTY_CAL, [monday]);
T.admin(); T.renderClasses();
const isoBefore = (T.cls(0)._iso || []).slice();
ok("바꾸기 전에는 월요일 회차다",
  isoBefore.filter(Boolean).every((d) => wdayOf(d) === "월"), JSON.stringify(isoBefore));
const after = T.editCls(0, "recurrence", "daily");
ok("반복 주기가 바뀐다", !!after && after.recurrence === "daily", after && after.recurrence);
const isoAfter = (T.cls(0)._iso || []).filter(Boolean);
ok("★ 저장을 누르지 않았는데도 _iso 가 다시 계산된다(마지막 칸이 오늘)",
  isoAfter[isoAfter.length - 1] === TODAY, JSON.stringify(isoAfter));
ok("★ 매일 수업이므로 회차 간격이 1일이다(월요일 날짜가 남아 있지 않다)",
  isoAfter.length === 6 && isoAfter.every((d, i) => i === 0 ||
    Date.parse(d + "T00:00:00Z") - Date.parse(isoAfter[i - 1] + "T00:00:00Z") === 86400000),
  JSON.stringify(isoAfter));
ok("열 제목(dates)도 함께 다시 만들어진다",
  (T.cls(0).dates || []).filter(Boolean).length === 6, JSON.stringify(T.cls(0).dates));

/* ─────────────────────────────────────────────────────────────────── */
section("18-7. [+ 수업 추가] 가 recurrence 를 명시한다 (작업 4-1)");
reset(EMPTY_CAL, [weekly]);
T.admin(); T.renderClasses();
const added = T.addClass();
ok("★ 새 수업에 recurrence 가 들어 있다(암묵 기본값에 기대지 않는다)",
  added && added.recurrence === "weekly", JSON.stringify(added && added.recurrence));
ok("격주 첫 수업일 자리도 함께 만든다", added && added.anchorDate === "", JSON.stringify(added && added.anchorDate));
ok("새 수업의 날짜가 그 수업 객체로 계산된다(6칸)",
  added && (added._iso || []).length === 6, JSON.stringify(added && added._iso));

/* ─────────────────────────────────────────────────────────────────── */
section("18-8. 명단이 0명일 때 안내가 나온다 (작업 5)");
reset(EMPTY_CAL, [weekly]);
T.setRows(0, []);
T.admin(); T.render();
ok("★ 제목줄만 있는 빈 표를 내지 않는다", T.hasTable() === false);
ok("★ '명단이 없습니다' 안내가 나온다", /명단이 없습니다/.test(T.wrapText()), T.wrapText().slice(0, 200));
ok("★ 무엇을 해야 하는지 함께 알려 준다(참여자 등록·일괄 업로드)",
  /참여자 등록/.test(T.wrapText()) && /일괄 업로드/.test(T.wrapText()), T.wrapText().slice(0, 300));
/* ★ 빈 상태 안내는 "설명" 이 아니라 **항상 보여야 하는 것**이다 — .ui-explain 이 붙으면 설명 OFF
   에서 통째로 사라진다. (#sheetWrap 안의 다른 .ui-explain — 결석 알림 미리보기의 설명 줄글 —
   은 진짜 설명이라 그대로 둔다. 그래서 빈 상태 상자 안쪽만 본다.) */
ok("★ 빈 상태 안내에는 .ui-explain 을 붙이지 않았다(설명 OFF 에서도 보여야 한다)",
  !w.document.querySelector("#sheetWrap .empty.ui-explain") &&
  !w.document.querySelector("#sheetWrap .empty .ui-explain"),
  String(w.document.querySelectorAll("#sheetWrap .empty .ui-explain").length));

/* ─────────────────────────────────────────────────────────────────── */
section("18-9. 정본에 남긴 계약 — 다음 사람이 되돌리지 않도록");
ok("scheduledOn() 이 termAllows 를 부르지 않는다(주기 전용)",
  !/function scheduledOn\(cls,date\)\{[\s\S]{0,400}?termAllows/.test(html));
ok("조회 범위 전용 판정(scheduledOnInTerm)이 있다", html.includes("function scheduledOnInTerm(cls,date)"));
ok("학사일정 전용 판정(inTermWindow)이 있다", html.includes("function inTermWindow(cls,date)"));
ok("오늘 기록 칸(todaySheetCol)이 있다", html.includes("function todaySheetCol(cls)"));
ok("반복 표기 헬퍼(recurrenceLabel)가 있다", html.includes("function recurrenceLabel(cls)"));
ok("★ 저장 뒤 보고 있던 수업을 그대로 둔다 — 새 수업 안내만 낸다",
  html.includes("새 수업 ${newly}건 — 출석부에서 [수업 선택]으로 여십시오."));

/* ═══════════════════════════════════════════════════════════════════ */
dom.window.close();
console.log(`\n▌결과  통과 ${pass} · 실패 ${fail}`);
process.exit(fail ? 1 : 0);
