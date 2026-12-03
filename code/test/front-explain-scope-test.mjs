/*
 * 프론트 — 설명(help) 모드 산입/비산입 계약 테스트 (2026-09-18 신규).
 *
 * 무엇을 못박나 — 사용자가 앱의 줄글 297개를 하나씩 보고 정한 **산입/비산입**이 코드에
 * 실제로 반영돼 있는지다. 뜻은 두 줄이 전부다:
 *   · 산입   = 설명 [OFF] 면 화면에서 사라진다 (.ui-explain)
 *   · 비산입 = 설명을 꺼도 화면에 남는다 (.ui-explain 없음)
 *
 * ★ 이 파일이 가장 세게 지키는 것은 **확인창이 사라지지 않았다**는 사실이다.
 *   alert()/confirm()/prompt() 에는 클래스를 붙일 자리가 없어 explainOn() 게이트를 쓴다.
 *   그 게이트를 잘못 걸면 "묻지 않고 실행" 이 된다 — 문자 실제 발송 · 수업 삭제 · 출결 기록
 *   삭제 · 동기화 키 폐기 · 전화번호 일괄 삭제 · 도메인 해제가 전부 그 뒤에 있다.
 *   그래서 3절은 **정본 함수를 실제로 태워** 설명 OFF 에서도 창이 뜨는지를 본다.
 *
 * 짜임새는 front-semester-test.mjs 와 같다 — 정본(deploy/index.html)을 JSDOM 으로 통째로
 * 띄우고, 정본에 손대지 않은 채 뒤에 붙인 <script> 로 전역 렉시컬 값에 닿는다.
 *
 * 실행: cd todaysconnection-pwa && node test/front-explain-scope-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../backend-base/package.json"));
const { JSDOM, VirtualConsole } = require("jsdom");
const html = fs.readFileSync(path.join(here, "../deploy/index.html"), "utf8");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

const scriptErrors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on("jsdomError", (e) => { scriptErrors.push(String((e && e.message) || e)); });

/* ── 검사용 다리 — 정본 뒤에 붙인 클래식 스크립트라 전역 렉시컬 값이 그대로 보인다 ── */
const BRIDGE = `
<script>
window.expTest = {
  helpOn(){ document.body.classList.add('ui-help-on'); },
  helpOff(){ document.body.classList.remove('ui-help-on'); },
  readGate(){ return explainOn(); },
  confirmGated(a, b){ return confirmGated(a, b); },
  explainAlert(m){ return explainAlert(m); },
  setServer(on){ SERVER.on = on; SERVER.token = on ? 'test-token' : null; },
  setClasses(list){ CLASSES = list.map(c => ({ ...c })); hydrate(); CUR = CLASSES[0] || null; },
  setSmsCfg(v){ SMS_CFG = v; },
  stubExportRows(total){ window.vExportRows = () => ({ total: total, sheets: [{ name:'확인', rows:[['머리글']] }] }); },
  vExport(){ return vExportNow(); },
  wbExport(){ return wbExportNow(); },
  delSmsCfg(){ return deleteSmsCfg({ disabled:false, textContent:'' }); },
  saveSmsCfg(svc){
    document.getElementById('smsSvcId').value = svc;
    document.getElementById('smsAccess').value = 'AK';
    document.getElementById('smsSecret').value = 'SK';
    document.getElementById('smsFrom').value = '0212345678';
    return saveSmsCfg({ disabled:false, textContent:'' });
  },
  applyPick(id){
    const s = document.getElementById('apCls');
    s.innerHTML = '<option value="' + id + '">x</option>'; s.value = id;
    const v = document.getElementById('apVia');
    if(v && !v.options.length) v.innerHTML = '<option value="전화">전화</option>';
    return submitApply();
  },
  submitApply(){ return submitApply(); },
  /* ── 오류·경고 → 팝업 계약 검사용 ── */
  setErrSlot(id, msg){ setErr(id, msg); },
  clearErrSlot(id){ setErr(id, ""); },
  smsCfgSaveEmpty(){
    for(const id of ['smsSvcId','smsAccess','smsSecret','smsFrom']) document.getElementById(id).value = '';
    return saveSmsCfg({ disabled:false, textContent:'' });
  },
  parseClasses(text){ return renderPreview(safeParse(text)); },
  parseRoster(text){ return renderRosterPreview(safeParseRoster(text)); },
};
</script>`;

/* 팝업은 전부 가로챈다 — 무엇이 몇 번 떴는지가 이 파일의 증거다 */
const POPUPS = [];
const dom = new JSDOM(html + BRIDGE, {
  url: "https://app.example.org/sample",
  runScripts: "dangerously",
  pretendToBeVisual: true,
  virtualConsole,
  beforeParse(w) {
    IMPL.win(w); w.eval(fs.readFileSync(path.join(here, "../deploy/tc-xlsx.js"), "utf8"));   /* ★ 2026-10-14 web-adapt — wbExportNow 가 쓰는 엑셀 모듈(= <script src="/tc-xlsx.js">) */
    w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    w.scrollTo = () => {};
    w.fetch = async () => { throw new Error("검사 환경: 네트워크 없음"); };
    w.URL.createObjectURL = () => "blob:test";
    w.URL.revokeObjectURL = () => {};
    w.alert = (m) => { POPUPS.push({ kind: "alert", msg: String(m) }); };
    w.confirm = (m) => { POPUPS.push({ kind: "confirm", msg: String(m) }); return false; };
    w.prompt = (m, d) => { POPUPS.push({ kind: "prompt", msg: String(m) }); return null; };
  },
});
const w = dom.window, D = w.document, T = w.expTest;
if (!T) { console.error("검사 다리(window.expTest)가 붙지 않았습니다 — 정본이 실행되지 않았습니다."); process.exit(1); }

const reset = () => { POPUPS.length = 0; };
/* 조상까지 거슬러 보는 가시성 — getComputedStyle 은 조상의 display:none 을 물려주지 않는다 */
const shown = (el) => {
  for (let n = el; n && n.nodeType === 1 && n !== D.body.parentElement; n = n.parentElement) {
    if (n.hasAttribute && n.hasAttribute("hidden")) return false;
    if (w.getComputedStyle(n).display === "none") return false;
  }
  return true;
};

section("0. 준비 — 정본이 JSDOM 에서 그대로 뜬다");
{
  const uniq = [...new Set(scriptErrors)];
  ok("★ 페이지를 띄우는 동안 JS 런타임 오류가 0 건이다", uniq.length === 0, uniq.slice(0, 3).join(" | "));
  T.helpOff();
  ok("설명 기본값은 OFF 다", !D.body.classList.contains("ui-help-on") && T.readGate() === false);
  T.helpOn();
  ok("★ 팝업 게이트 explainOn() 이 화면 게이트와 **같은 표식**을 본다(body.ui-help-on)", T.readGate() === true);
  T.helpOff();
  ok("★ 상태가 하나다 — [설명] 버튼이 끄면 팝업 게이트도 같이 꺼진다", T.readGate() === false);
}

/* ══════════════════════════════════════════════════════════════════════════
   1. 산입 — 대표 항목에 .ui-explain 이 실제로 붙어 있고, OFF 에서 사라진다
   화면 단계별로 고루 뽑는다(공개 화면 · 코드게이트 · 관리 설정 · 문자 · 동기화 · 개발자).
   ═══════════════════════════════════════════════════════════════════════ */
section("1. 산입 — 대표 항목에 .ui-explain 이 붙었다 (설명 OFF 에서 사라진다)");
const MARKED = [
  ["공개-수업목록", "lxSec2Note"],
  ["코드게이트", "gateDesc"],
  ["관리-설정 › PC 연결", "fsMeta"],
  ["관리-설정 › PC 연결", "agentManualNote"],
  ["관리-설정 › 동기화 키", "syncKeyState"],
  ["관리-설정 › 동기화 키", "syncKeyMeta"],
  ["관리-설정 › 문자", "stSend"],
  ["관리-설정 › 문자", "stAuto"],
  ["관리-설정 › 문자", "stFree"],
  ["관리-설정 › 문자", "stRules"],
  ["관리-설정 › 문자", "stCred"],
  ["관리-설정 › 문자", "stRoster"],
  ["관리-설정 › 문자", "smsCfgState"],
  ["관리-설정 › 문자", "smsCfgMeta"],
  ["관리-설정 › 문자", "phMeta"],
  ["관리-설정 › 문자", "smsPhMeta"],
  ["관리-설정 › 알림", "pushSyncState"],
  ["관리-설정 › 알림", "pushSyncMeta"],
  ["관리-설정 › 알림", "autoState"],
  ["관리-설정 › 수업 관리", "clsSaved"],
];
{
  let marked = 0;
  for (const [screen, id] of MARKED) {
    const el = D.getElementById(id);
    if (!el) { ok(`[찾음] ${screen} #${id}`, false, "요소가 없다"); continue; }
    const has = el.classList.contains("ui-explain");
    if (has) marked++;
    ok(`${screen} #${id} — .ui-explain 이 붙었다`, has, el.className);
    T.helpOff();
    ok(`${screen} #${id} — 설명 OFF 에서 CSS 로 숨는다`,
       w.getComputedStyle(el).display === "none" || el.hasAttribute("hidden"),
       "display=" + w.getComputedStyle(el).display);
  }
  ok("★ 산입 대표 항목이 20건 이상 실제로 마킹돼 있다", marked >= 20, `${marked}건`);
  T.helpOff();

  /* JS 템플릿으로 그려지는 것들 — 정본 원문에서 마킹을 확인한다(화면에 없을 때가 있다) */
  const TPL = [
    ["공개-수업목록 · 학기 밖 안내", '<p class="hint offterm ui-explain"'],
    ["공개-수업목록 · 신청 안내", '<p class="hint ui-explain" style="margin:9px 0 0">누르면 신청 접수로 넘어갑니다'],
    ["강사-출석부 · 명단 없음 설명", '<p class=\\"hint ui-explain\\">이 수업에 등록된 참여자가 없습니다'],
    ["관리자-탭 · 확인 목록 사유", '<p class="ivpl ui-explain">사유 —'],
    ["관리자-탭 · 결석 알림 미리보기", '<div class="pushgrid ui-explain">'],
    ["관리-설정 · 문자 미리보기 머리말", '<h4 class="ui-explain" style="margin:0 0 8px; font-size:14px">미리보기 — 아직 보내지 않았습니다</h4>'],
    ["관리-설정 · 일괄 업로드 안내", '<span class="hint ui-explain">표에 <b>없는</b> 수업은 서버에서 삭제되고'],
    ["개발자모드 · 최초 관리자 경고", '<p class="hint ui-explain" style="margin:0 0 8px; color:var(--ink-2)">'],
    ["빈 상태 설명(감싸기)", `<span class='ui-explain'>먼저 수업 데이터를 등록하십시오.</span>`],
  ];
  for (const [label, needle] of TPL) ok(`${label} — 템플릿에 .ui-explain 이 들어갔다`, html.includes(needle), needle.slice(0, 40));
}

/* ══════════════════════════════════════════════════════════════════════════
   2. 비산입 — 설명을 꺼도 남아야 하는 글
   ═══════════════════════════════════════════════════════════════════════ */
section("2. 비산입 — 설명 OFF 에서도 화면에 남는다");
{
  T.helpOff();
  const setup = D.getElementById("setupPage");
  ok("[찾음] 기관 등록 화면(#setupPage)", !!setup);
  /* 화면 자체가 hidden 이면 가시성을 잴 수 없다 — 검사 동안만 연다(정본은 건드리지 않는다) */
  const was = setup.hidden; setup.hidden = false;

  const byText = (needle) => [...setup.querySelectorAll("p")]
    .find((p) => (p.textContent || "").replace(/\s+/g, " ").includes(needle));

  for (const [label, needle] of [
    ["첫 로그인 안내", "도메인의 첫 로그인입니다"],
    ["로고 형식 안내", "PNG·JPG·WebP·SVG"],
  ]) {
    const el = byText(needle);
    if (!el) { ok(`[찾음] ${label}`, false, needle); continue; }
    ok(`${label} — .ui-explain 이 붙지 않았다`, !el.classList.contains("ui-explain"), el.className);
    ok(`★ ${label} — 설명 OFF 에서 실제로 보인다`, shown(el), "display=" + w.getComputedStyle(el).display);
    T.helpOn();
    ok(`${label} — 설명 ON 에서도 그대로 보인다`, shown(el));
    T.helpOff();
  }
  setup.hidden = was;

  /* 대조군 — 게이트 자체가 살아 있어야 위 두 건이 "규칙이 없어서" 보이는 것이 아니다 */
  const probe = D.createElement("p");
  probe.className = "ui-explain"; probe.textContent = "설명 줄글 표본";
  setup.parentElement.appendChild(probe);
  T.helpOff();
  ok("★ 대조군 — .ui-explain 은 설명 OFF 에서 숨는다(규칙이 실제로 살아 있다)", !shown(probe));
  T.helpOn();
  ok("★ 대조군 — 설명 ON 에서는 나타난다", shown(probe));
  T.helpOff();
  probe.remove();

  /* 세 번째 비산입 — #pickClassHint 「담당 수업을 눌러 출석부 코드를 입력하세요.」
     공개 화면에서 무엇을 눌러야 하는지 알려 주는 유일한 안내다(2026-09-18 사용자 확정).
     마크업 class 와 정본 스크립트의 classList.add 두 곳 모두에서 뺐다 — 한쪽만 빼면 되살아난다. */
  const pick = D.getElementById("pickClassHint");
  ok("★ #pickClassHint 에 .ui-explain 이 없다", !!pick && !pick.classList.contains("ui-explain"),
     pick ? pick.className : "요소 없음");
  ok("★ 정본 스크립트도 #pickClassHint 에 다시 붙이지 않는다",
     !/pickClassHint'\)\?\.classList\.add\('ui-explain'\)/.test(html));
  {
    T.helpOff();
    const wasHidden = pick.hidden; pick.hidden = false;
    ok("★ #pickClassHint 가 설명 OFF 에서 실제로 보인다", shown(pick),
       "display=" + w.getComputedStyle(pick).display);
    pick.hidden = wasHidden;
  }
}

/* ══════════════════════════════════════════════════════════════════════════
   3. ★★ 확인창 — 설명 OFF 에서도 **여전히 뜬다**
   창을 생략하면 묻지 않고 실행된다. 정본 함수를 실제로 태워 확인한다.
   ═══════════════════════════════════════════════════════════════════════ */
section("3. ★★ 확인창 — 설명 OFF 에서도 창이 뜬다 (정본 함수를 실제로 태운다)");
{
  const ROW = (hist) => ({ name: "검사참여자", tail: "0000", memberNo: "M001", hist });
  T.setServer(false);
  T.setClasses([{ id: "c1", name: "검사수업", day: "월", time: "10:00-11:00", place: "A",
                  recurrence: "weekly", cap: 5, enr: 1, wait: 0, rows: [ROW(["", "", "", "", "", "결석"])] }]);
  T.setSmsCfg({ configured: true, kek: true, fromTail: "5678" });
  T.stubExportRows(3);

  /* 되돌릴 수 없는 동작 직전의 다섯 자리 — 설명 OFF 로 태운다 */
  const FIRED = [
    ["확인 데이터 내려받기(vExportNow)", () => T.vExport(), ["3", "내려받"]],
    ["전체 내려받기(wbExportNow)", () => T.wbExport(), ["내려받"]],
    ["문자 발송 자격 해제(deleteSmsCfg)", () => T.delSmsCfg(), ["해제", "계속할까요"]],
    ["SENS 서비스 ID 형식 확인(saveSmsCfg)", () => T.saveSmsCfg("wrong-id"), ["wrong-id"]],
    ["수업 신청 접수(submitApply)", () => T.applyPick("c1"), ["검사수업", "계속할까요"]],
  ];
  T.helpOff();
  for (const [label, run, musts] of FIRED) {
    reset();
    try { run(); } catch (e) { /* confirm 이 false 를 주면 대부분 그 자리에서 돌아온다 */ }
    const c = POPUPS.find((p) => p.kind === "confirm");
    ok(`★ ${label} — 설명 OFF 에서도 확인창이 떴다`, !!c, JSON.stringify(POPUPS.map((p) => p.kind)));
    if (!c) continue;
    for (const m of musts)
      ok(`   ↳ 짧은 문구에도 '${m}' 가 남아 있다(무엇에 대한 확인인지 알 수 있다)`,
         c.msg.includes(m), c.msg.slice(0, 90));
  }

  /* 설명 ON 이면 같은 자리에서 **긴 문구 그대로** 나온다 */
  T.helpOn();
  reset(); T.delSmsCfg();
  const long = POPUPS.find((p) => p.kind === "confirm");
  ok("★ 설명 ON 이면 같은 확인창이 긴 문구로 뜬다", !!long && long.msg.includes("서버는 키의 원문을 보관하지 않으므로"),
     long ? long.msg.slice(0, 60) : "창이 안 떴다");
  T.helpOff();
  reset(); T.delSmsCfg();
  const short = POPUPS.find((p) => p.kind === "confirm");
  ok("★ 설명 OFF 면 같은 확인창이 짧아진다(창은 그대로, 부연만 덜어 냈다)",
     !!short && short.msg.length < (long ? long.msg.length : 0) && short.msg.includes("계속할까요"),
     short ? short.msg : "창이 안 떴다");

  /* 게이트 헬퍼 자체 — 어느 쪽이든 반드시 confirm 을 부른다 */
  for (const state of ["OFF", "ON"]) {
    state === "ON" ? T.helpOn() : T.helpOff();
    reset();
    T.confirmGated("긴 문구입니다. 되돌릴 수 없습니다. 계속할까요?", "짧은 문구. 계속할까요?");
    ok(`★ confirmGated 는 설명 ${state} 에서도 반드시 창을 띄운다`, POPUPS.length === 1 && POPUPS[0].kind === "confirm");
  }
  T.helpOff();

  /* 23건 전부가 게이트를 탔고, 창을 없앤 자리가 없다 — 원문에서 센다 */
  const gatedCount = (html.match(/confirmGated\(/g) || []).length;
  ok("★ 확인창 게이트(confirmGated)를 쓰는 자리가 23곳 이상이다", gatedCount >= 23, `${gatedCount}곳`);
  ok("★ 확인창을 통째로 지운 자리가 없다 — confirm 을 부르는 길은 confirmGated 하나뿐이다",
     /function confirmGated\(longMsg, shortMsg\)\{ return confirm\(/.test(html.replace(/\s+/g, " ")),
     "confirmGated 정의를 찾지 못했다");
  const promptGated = (html.match(/promptGated\(/g) || []).length;
  ok("★ 접속주소 prompt 도 창을 남긴 채 게이트를 탄다", promptGated >= 2, `${promptGated}곳`);
}

/* ══════════════════════════════════════════════════════════════════════════
   4. 실패·오류 alert — 설명 ON/OFF 와 무관하게 뜬다 (건드리지 않았다)
   ═══════════════════════════════════════════════════════════════════════ */
section("4. 실패·오류 alert — 설명과 무관하게 그대로 뜬다");
{
  const ERR_ALERTS = [
    ["p129 출결 저장 실패", 'alert("서버에 저장하지 못했습니다: "'],
    ["p136 네이버 로그인 실패", 'alert("네이버 로그인이 취소되었거나 실패했습니다.'],
    ["p137 네이버 state 불일치", 'alert("네이버 로그인 확인값이 맞지 않아 중단했습니다.'],
    ["p262 미래 날짜 입력", 'alert("아직 오지 않은 날짜입니다.'],
    ["p263 로컬 저장 실패", 'alert("저장에 실패했습니다 — 이 기기의 저장 공간을 확인해 주세요.'],
  ];
  for (const [label, needle] of ERR_ALERTS) {
    ok(`${label} — 그대로 alert() 로 남아 있다`, html.includes(needle), needle.slice(0, 40));
    ok(`${label} — explainAlert 로 바뀌지 않았다`, !html.includes("explain" + needle.replace(/^alert/, "Alert")));
  }
  /* 실제 동작 — 맨 alert 은 설명 상태를 보지 않는다 */
  for (const state of ["OFF", "ON"]) {
    state === "ON" ? T.helpOn() : T.helpOff();
    reset(); w.alert("실패를 알리는 창");
    ok(`★ 맨 alert() 은 설명 ${state} 에서도 뜬다(실패를 놓치지 않는다)`, POPUPS.length === 1);
  }
  T.helpOff();
}

/* ══════════════════════════════════════════════════════════════════════════
   5. 안내성 alert — 설명 OFF 면 뜨지 않는다
   ═══════════════════════════════════════════════════════════════════════ */
section("5. 안내성 alert — 설명 OFF 면 띄우지 않는다");
{
  const INFO_ALERTS = [
    ["p106 세션 미수령 안내", "explainAlert(`${providerLabel} 로그인이 서버 세션을 받지 못했습니다."],
    ["p164/p165 신청 접수 준비 중", 'explainAlert("수업 신청 접수는 아직 준비 중입니다.'],
    ["p241 시험 알림 발송 안내", 'explainAlert("시험 알림을 보냈습니다.'],
    ["p282 대기자 안내 경로", "explainAlert(`${c.name} · 대기 ${c.wait}명 · 여석 ${seats}자리"],
  ];
  for (const [label, needle] of INFO_ALERTS)
    ok(`${label} — explainAlert 게이트를 탄다`, html.includes(needle), needle.slice(0, 40));
  ok("★ 안내성 alert 게이트를 쓰는 자리가 4곳 이상이다(5건 중 p164·p165 는 한 창이다)",
     (html.match(/explainAlert\(/g) || []).length >= 4);

  /* 실제 동작 — 같은 자리(submitApply)에서 OFF 는 조용하고 ON 은 뜬다 */
  T.setServer(true);
  T.helpOff(); reset(); T.submitApply();
  ok("★ p164/p165 — 설명 OFF 에서는 안내창이 뜨지 않는다", POPUPS.length === 0, JSON.stringify(POPUPS));
  T.helpOn(); reset(); T.submitApply();
  ok("★ p164/p165 — 설명 ON 에서는 안내창이 뜬다", POPUPS.length === 1 && POPUPS[0].msg.includes("수업 신청 접수는 아직 준비 중입니다"),
     JSON.stringify(POPUPS.map((p) => p.msg.slice(0, 30))));
  T.helpOff(); T.setServer(false);

  /* 헬퍼 자체 */
  T.helpOff(); reset(); T.explainAlert("부연 설명");
  ok("explainAlert 는 설명 OFF 에서 조용하다", POPUPS.length === 0);
  T.helpOn(); reset(); T.explainAlert("부연 설명");
  ok("explainAlert 는 설명 ON 에서 뜬다", POPUPS.length === 1);
  T.helpOff();
}

/* ══════════════════════════════════════════════════════════════════════════
   7. ★★ 빨간 경고 · 오류 메시지 — 인라인은 산입하고, 발생하는 순간 팝업으로 알린다
   (2026-09-18 사용자 지시). 설명 ON 이면 인라인이 이미 보이므로 팝업을 띄우지 않는다.
   네 자리를 **실제로 태워서** 본다 — 두 경로(오류 슬롯 감시 · 직접 알림)를 모두 덮는다.
   ═══════════════════════════════════════════════════════════════════════ */
section("7. ★★ 오류·경고 — 설명 OFF 면 팝업, ON 이면 인라인(중복 알림 없음)");
{
  const tick = () => new Promise((r) => setTimeout(r, 20));   /* MutationObserver + 모아 띄우기 한 틱 */
  const BAD_CLASSES = "머리글도 데이터도 아닌 한 줄";

  const CASES = [
    ["오류 슬롯 · 알림 규칙(#pushErr)", "pushErr",
      () => T.setErrSlot("pushErr", "발송 지연은 60~1440분 사이여야 합니다."), "60~1440분"],
    ["오류 슬롯 · 문자 자격 저장(#smsCfgErr)", "smsCfgErr",
      () => T.smsCfgSaveEmpty(), "네 칸을 모두 채워"],
    ["인라인 경고 · 수업 표 파싱 실패(#dataPreview)", "dataPreview",
      () => T.parseClasses(BAD_CLASSES), "필요합니다"],
    /* 앞 자리와 **다른 문구**를 쓴다 — 같은 문구면 연속 알림 차단에 걸려 팝업이 안 뜨는 것이 정상이다 */
    ["인라인 경고 · 명부 파싱 실패(#rosterPreview)", "rosterPreview",
      () => T.parseRoster("가\t나\n1\t2"), "수업명 열을 찾지 못했습니다"],
  ];

  for (const [label, id, run, needle] of CASES) {
    /* ① 설명 OFF — 인라인은 숨고, 그 순간 팝업으로 알린다 */
    T.helpOff();
    T.clearErrSlot && (id === "pushErr") && T.clearErrSlot("pushErr");
    reset();
    try { run(); } catch (e) { ok(`[실행] ${label}`, false, String(e && e.message)); continue; }
    await tick();
    const popped = POPUPS.filter((x) => x.kind === "alert");
    ok(`★ ${label} — 설명 OFF 에서 팝업으로 알린다`, popped.length === 1,
       JSON.stringify(POPUPS.map((x) => x.kind + ":" + x.msg.slice(0, 24))));
    ok(`   ↳ 팝업 문구에 '${needle}' 가 들어 있다`, popped.some((x) => x.msg.includes(needle)),
       popped.map((x) => x.msg.slice(0, 60)).join(" | "));
    const el = D.getElementById(id);
    const inline = el && (el.querySelector(".ui-explain") || (el.classList.contains("ui-explain") ? el : null));
    ok(`   ↳ 인라인 문구는 설명 OFF 에서 화면에서 빠진다`,
       !!inline && w.getComputedStyle(inline).display === "none",
       inline ? "display=" + w.getComputedStyle(inline).display : "숨을 요소를 못 찾았다");

    /* ② 설명 ON — 같은 오류가 다시 나도 팝업은 뜨지 않고 인라인이 보인다 */
    T.helpOn();
    if (id === "pushErr") T.clearErrSlot("pushErr");
    reset();
    try { run(); } catch (e) { /* 위에서 이미 보고했다 */ }
    await tick();
    ok(`★ ${label} — 설명 ON 에서는 팝업이 뜨지 않는다(중복 알림 금지)`,
       POPUPS.length === 0, JSON.stringify(POPUPS.map((x) => x.msg.slice(0, 24))));
    const el2 = D.getElementById(id);
    const inline2 = el2 && (el2.querySelector(".ui-explain") || (el2.classList.contains("ui-explain") ? el2 : null));
    /* 관리 화면 자체는 이 검사에서 닫혀 있으므로 **그 요소 자신의 display** 를 본다
       (설명 OFF 검사와 같은 잣대 — OFF 에서는 none, ON 에서는 none 이 아니다). */
    ok(`   ↳ 설명 ON 에서는 인라인 문구가 살아난다`,
       !!inline2 && w.getComputedStyle(inline2).display !== "none",
       inline2 ? "display=" + w.getComputedStyle(inline2).display : "요소를 못 찾았다");
    T.helpOff();
  }

  /* 같은 문구가 연달아 두 번 뜨지 않는다 */
  T.helpOff();
  T.clearErrSlot("pushErr"); await tick(); reset();
  T.setErrSlot("pushErr", "같은 오류");   await tick();
  T.clearErrSlot("pushErr");              await tick();
  T.setErrSlot("pushErr", "같은 오류");   await tick();
  ok("★ 직전과 같은 문구는 연달아 두 번 뜨지 않는다", POPUPS.length === 1,
     JSON.stringify(POPUPS.map((x) => x.msg)));
  T.clearErrSlot("pushErr");

  /* 행마다 나오는 실패 사유는 팝업으로 만들지 않았다(팝업이 수십 번 뜨는 것을 막는다) */
  ok("★ 목록·표의 행 단위 경고는 팝업 경로가 없다(SMS_FAIL_TEXT)",
     html.includes("SMS_FAIL_TEXT") && !/SMS_FAIL_TEXT[\s\S]{0,400}notifyIfHidden/.test(html));
}

/* ══════════════════════════════════════════════════════════════════════════
   8. 법적 고지 — 이용안내·개인정보 처리방침을 독립 disclosure로 연다
   법적 안내는 노트 바깥 stage footer에 두며, 두 패널은 서로 간섭하지 않는다.
   설명모드와 무관하게 토글은 보이고, 각 본문은 클릭한 항목만 펼쳐진다.
   ═══════════════════════════════════════════════════════════════════════ */
section("8. 법적 안내 — 이용안내·개인정보 처리방침을 개별로 펼친다");
{
  const stage = D.getElementById("stageFooter");
  const legal = D.getElementById("legalCredits");
  const toggles = [...D.querySelectorAll(".stage-footer .legal-toggle")];
  const cases = [
    ["usageOpen", "usageCreditsBox", "이용안내"],
    ["privacyOpen", "privacyCreditsBox", "개인정보 처리방침"],
  ];

  ok("[찾음] 외부 stage footer", !!stage);
  ok("[찾음] 법적 고지 구역(#legalCredits)", !!legal);
  ok("★ 법적 고지 구역은 노트 바깥 stage footer에 있다",
     !!legal && legal.closest(".wrap") === null && legal.closest("#stageFooter") === stage);
  ok("★ 이용안내·개인정보 처리방침 두 독립 토글이 있다",
     toggles.length === 2 &&
     toggles.map((btn) => btn.id).join("|") === "usageOpen|privacyOpen" &&
     toggles.map((btn) => btn.textContent.trim()).join("|") === "이용안내|개인정보 처리방침");
  ok("★ 법적 고지 구역은 설명 마킹 대상이 아니다",
     !!legal && !legal.classList.contains("ui-explain"));

  for (const [buttonId, panelId, label] of cases) {
    const btn = D.getElementById(buttonId);
    const box = D.getElementById(panelId);
    ok(`[찾음] ${label} 토글과 패널`, !!btn && !!box);
    ok(`${label} 토글은 aria-controls/기본 접힘을 가진다`,
       !!btn && btn.getAttribute("aria-controls") === panelId &&
       btn.getAttribute("aria-expanded") === "false" &&
       !!box && box.hidden === true);
    ok(`${label} 토글은 설명 줄글이 아니다`,
       !!btn && !btn.classList.contains("ui-explain"));
  }

  D.body.classList.remove("ui-teacher");
  for (const state of ["OFF", "ON"]) {
    state === "ON" ? T.helpOn() : T.helpOff();
    ok(`★ 설명 ${state}에서도 두 법적 토글이 보인다`,
       toggles.every((btn) => !btn.hidden && shown(btn)));
  }
  T.helpOff();
  ok("★ 토글은 44px 터치 영역을 유지한다",
     /\.stage-footer \.legal-toggle\{[\s\S]*?min-height:44px/.test(html) ||
     /\.legal-credits \.legal-toggle\{[\s\S]*?min-height:44px/.test(html));
  ok("★ 키보드 포커스 표시가 있다", /\.legal-credits \.legal-toggle:focus-visible\{/.test(html));

  const usage = D.getElementById("usageOpen");
  const usageBox = D.getElementById("usageCreditsBox");
  const privacy = D.getElementById("privacyOpen");
  const privacyBox = D.getElementById("privacyCreditsBox");
  usage.click();
  ok("★ 이용안내가 개별적으로 펼쳐진다",
     !usageBox.hidden && privacyBox.hidden && usage.getAttribute("aria-expanded") === "true");
  usage.click();
  ok("★ 이용안내를 다시 접을 수 있다",
     usageBox.hidden && usage.getAttribute("aria-expanded") === "false");
  privacy.click();
  ok("★ 개인정보 처리방침이 개별적으로 펼쳐진다",
     !privacyBox.hidden && usageBox.hidden && privacy.getAttribute("aria-expanded") === "true");
  ok("★ 개인정보 본문이 보인다",
     /전화번호는.*이 브라우저에만/.test(privacyBox.textContent.replace(/\s+/g, " ")) &&
     /서버 DB에는 전화번호를 저장하지 않습니다/.test(privacyBox.textContent.replace(/\s+/g, " ")));
  privacy.click();
  ok("★ 개인정보 처리방침을 다시 접을 수 있다",
     privacyBox.hidden && privacy.getAttribute("aria-expanded") === "false");

  D.body.classList.add("ui-admin");
  w.syncLegalCredits();
  ok("★ 관리자도 두 disclosure를 기본 접힘으로 시작한다",
     usageBox.hidden && privacyBox.hidden &&
     usage.getAttribute("aria-expanded") === "false" &&
     privacy.getAttribute("aria-expanded") === "false");
  D.body.classList.remove("ui-admin");

  D.body.classList.add("ui-teacher");
  ok("★ 강사 화면에서는 외부 법적 영역이 숨겨진다", !shown(stage),
     "display=" + w.getComputedStyle(legal).display);
  D.body.classList.remove("ui-teacher");
  ok("   ↳ 강사 화면을 벗어나면 외부 법적 영역이 돌아온다", shown(stage));
  ok("★ disclosure 스크립트는 두 패널을 각각 접는다",
     /function syncLegalCredits\(\)\{[\s\S]*?setLegalPanel\("usageOpen", false\);[\s\S]*?setLegalPanel\("privacyOpen", false\);/.test(html));
  ok("★ 이전 단일 개인정보 선택자가 남아 있지 않다",
     !/id="legalOpen"|id="legalCreditsBox"/.test(html));
}

/* ══════════════════════════════════════════════════════════════════════════
   6. 진입표지 문구
   ═══════════════════════════════════════════════════════════════════════ */
section("6. 진입표지 — 사용법 문구를 노트 표지에 두지 않는다");
{
  ok("★ 진입표지 안내(.intro-open)가 없다", !D.querySelector(".intro-open"));
  ok("옛 문구(「표지를 눌러 노트를 펼치세요」)가 남아 있지 않다", !html.includes("표지를 눌러 노트를 펼치세요"));
  ok("★ 새 사용법 문구도 표지 안에 남기지 않는다",
     !html.includes("노트를 눌러 오늘의연결을 시작하세요"));
  ok("★ 표지에는 ui-guidance 설명도 없다", !D.querySelector(".notebook-intro .ui-guidance"));
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
w.close();
process.exit(fail ? 1 : 0);
