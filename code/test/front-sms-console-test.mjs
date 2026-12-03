/*
 * 문자 발송 구역 통합 콘솔 회귀 테스트 — 2026-09-15 작성
 *
 * 2026-10-13 재편:
 *  1) 관리자 설정 책갈피는 [수업] [데이터] [문자] [화면] [보안] 다섯 개다.
 *  2) [문자] 탭은 결석자 문자 문구 작성·대상 선택·발송 흐름만 맡는다.
 *  3) SMS 키, 동기화 키, 강사 키와 PC 프로그램 설치본은 [보안] 탭으로 간다.
 *
 * 그래서 이 도구가 지키는 것은 "id 가 있나" 가 아니라 **어느 탭에 있나**다.
 * 문자 탭에 키·동기화·강사 코드가 섞이면 담당자는 발송 화면에서 보안 설정을 만지게 된다.
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import { loadAppDom, CANON } from "../backend-base/tools/lib/load-app.mjs";

const { window } = loadAppDom({ url: "https://example.test/", beforeParse(w){ IMPL.win(w); } });
const d = window.document, $ = id => d.getElementById(id);
const html = fs.readFileSync(CANON, "utf8");

// This test inspects administrator settings. In the browser those bookmarks are
// mounted after administrator entry, so mirror that state before assertions.
d.body.classList.add("ui-admin", "admin-settings");
window.syncBookmarkRail?.();

let pass = 0, fail = 0;
const section = t => console.log("\n▌" + t);
const ok = (c, m) => { c ? (pass++, console.log("  ✓ " + m)) : (fail++, console.log("  ✗ " + m)); };
/* 존재만 보면 다른 구역에 있어도 통과해 버린다 — 문자 발송 묶음 안인지까지 본다. */
const inSmsArea = (id) => {
  const el = $(id);
  return !!(el && el.closest("#pSms"));
};
const inSecurityArea = (id) => {
  const el = $(id);
  return !!(el && el.closest("#pInst"));
};
const clickAdminTab = (panelId) => {
  const tab = d.querySelector(`#adminSettingsNav .anav[data-p="${panelId}"]`);
  if (tab) tab.click();
  return { tab, panel: $(panelId) };
};
const featureItemOf = (id, panelId) => {
  const el = $(id);
  const item = el && (el.tagName === "DETAILS" ? el : el.closest("details"));
  const summary = item && item.querySelector(":scope > summary");
  const panel = item && item.closest(".apanel");
  return { el, item, summary, panel, text: (summary?.textContent || "").replace(/\s+/g, " ").trim() };
};
const okClosedFeature = (panelId, id, labelRe, label) => {
  const f = featureItemOf(id, panelId);
  ok(!!f.el && !!f.item && f.panel?.id === panelId && !!f.summary,
     `#${id} — ${label} 항목이 #${panelId} 안의 details/summary 이다`);
  ok(!!f.item && !f.item.hasAttribute("open"),
     `#${id} — ${label} 항목은 기본으로 접혀 있다`);
  ok(!!f.summary && labelRe.test(f.text),
     `#${id} — 접힌 목록에서 "${label}" 이 보인다 (현재: ${f.text || "없음"})`);
};
const okOpenLeftDataFeature = (id, labelRe, label) => {
  const f = featureItemOf(id, "pData");
  ok(!!f.el && !!f.item && f.item.parentElement === $("adminDataForms") && !!f.summary,
     `#${id} — ${label} 입력 항목은 왼쪽 실제 details/summary 노드다`);
  ok(!!f.item && f.item.open === true,
     `#${id} — ${label} 입력칸은 왼쪽 면에서 바로 사용할 수 있다`);
  ok(!!f.summary && labelRe.test(f.text),
     `#${id} — 접힌 목록에서 "${label}" 이 보인다 (현재: ${f.text || "없음"})`);
};

section("1. 관리 설정 책갈피는 5개다");
const adminTabs = [...d.querySelectorAll("#adminSettingsNav .anav")].map(b => [b.dataset.p, b.textContent.trim()]);
ok(adminTabs.map(x => x[0]).join("|") === "pClass|pData|pSms|pScreen|pInst",
   "★ 책갈피 id 순서가 수업·데이터·문자·화면·보안이다: " + adminTabs.map(x => x[0]).join("|"));
ok(adminTabs.map(x => x[1]).join("|") === "수업|데이터|문자|화면|보안",
   "★ 책갈피 라벨이 수업·데이터·문자·화면·보안이다: " + adminTabs.map(x => x[1]).join("|"));

section("2. 문자 탭 오른쪽에는 기존 발송 도구가 있다");
{
  const { tab, panel } = clickAdminTab("pSms");
  ok(!!tab && tab.classList.contains("on") && !!panel && panel.classList.contains("on"),
     "문자 책갈피를 처음 눌러도 패널이 열린다");
}
const smsSend = $("smsSend");
ok(!!smsSend && inSmsArea("smsSend") && smsSend.tagName === "DETAILS" && smsSend.classList.contains("smsgrp"),
   "#smsSend — 결석자 문자 발송 구역이 문자 탭 안에 있다");
okClosedFeature("pSms", "smsSend", /결석자 문자 발송/, "결석자 문자 발송");
for (const id of ["absDate", "absTplPick", "absTpl", "absBytes", "absReload", "absAll", "absNone",
                  "absSummary", "absList", "absPreview", "absSend", "absResult"]) {
  ok(!!$(id) && inSmsArea(id), `#${id} 이(가) 문자 탭 안에 있다`);
}
okClosedFeature("pSms", "freeSend", /임의 발송/, "임의 발송");
for (const id of ["freeCls", "freeMsg", "freeList", "freePreview", "freeSend", "freeResult"]) {
  ok(!!$(id) && inSmsArea(id), `#${id} 기존 임의 발송 도구가 문자 탭 안에 있다`);
}
for (const id of ["smsAuto", "smsRules", "smsRoster", "smsCred", "pSync", "pCode"]) {
  ok(!inSmsArea(id), `★ #${id} 은(는) 문자 탭에 섞이지 않는다`);
}
ok(typeof window.renderSmsGroups === "function", "★ 상태를 채우는 renderSmsGroups() 가 있다");
ok(typeof window.absSend === "function" && typeof window.freeSend === "function",
   "기존 결석자·임의 발송 실행 함수가 모두 연결돼 있다");
ok($("manualSmsJournal")?.closest("#adminSheet > .admin-context") !== null &&
   !!$("manualSmsForm") && !!$("manualSmsList"),
   "수기 발송·답장 기록부는 문자 발송 도구와 마주 보는 왼쪽 면의 실제 폼이다");

section("3. 옛 [알림 · 발송 규칙] 탭은 사라졌다");
ok(!d.querySelector('.anav[data-p="pPush"]'), "★ 탭 버튼이 없다");
ok(!$("pPush"), "★ #pPush 패널이 없다");

section("4. 데이터 탭은 기능 항목 목록으로 시작한다");
{
  const { tab, panel } = clickAdminTab("pData");
  ok(!!tab && tab.classList.contains("on") && !!panel && panel.classList.contains("on"),
     "데이터 책갈피를 처음 눌러도 패널이 열린다");
  okOpenLeftDataFeature("dataPaste", /수업 데이터/, "수업 데이터");
  okOpenLeftDataFeature("rosterPaste", /수업별 참여자 명단/, "수업별 참여자 명단");
  ok($("adminDataForms")?.hidden === false && $("adminDataForms")?.closest("#adminSheet > .admin-context") !== null,
     "데이터 책갈피를 열면 왼쪽 ①② 실제 입력 항목이 보인다");
  okClosedFeature("pData", "phPaste", /회원 연락처/, "회원 연락처");
  okClosedFeature("pData", "wbExport", /전체 내려받기|올리기|엑셀/, "전체 내려받기 · 올리기");
  okClosedFeature("pData", "smsRoster", /회원 연락처 명부/, "회원 연락처 명부");
  ok($("smsRoster")?.querySelector(":scope > summary #stRoster") !== null,
     "명부 상태 요약은 명부 제목과 같은 summary 줄의 실제 노드다");
  ok(/#t6 #smsRoster>summary\{align-items:center;justify-content:space-between\}/.test(html) &&
     /#t6 #smsRoster \.smsgrp-st\{flex:0 1 auto;text-align:right\}/.test(html),
     "명부 제목과 상태 요약이 양쪽으로 정렬된다");
}

section("5. 보안 탭은 키 세 벌을 맡고 항목 목록으로 시작한다");
{
  const { tab, panel } = clickAdminTab("pInst");
  ok(!!tab && tab.classList.contains("on") && !!panel && panel.classList.contains("on"),
     "보안 책갈피를 처음 눌러도 패널이 열린다");
  okClosedFeature("pInst", "instAdminAdd", /관리자 권한|관리자/, "관리자 권한");
  okClosedFeature("pInst", "codeIssueAll", /강사 키|강사 코드/, "강사 키");
  okClosedFeature("pInst", "syncKeyIssue", /동기화 키/, "동기화 키");
  okClosedFeature("pInst", "smsSvcId", /문자 키|발송 자격|시험발송/, "문자 키");
}
for (const id of ["pCode", "pSync", "smsCred"]) {
  ok(!!$(id) && inSecurityArea(id), `★ #${id} 이(가) 보안 탭 안에 있다`);
}
for (const id of ["codeIssueAll", "codeRevokeAll", "syncKeyIssue", "syncKeyRevoke",
                  "smsSvcId", "smsFrom", "smsAccess", "smsSecret", "smsCfgSave", "smsTest", "smsTo"]) {
  ok(!!$(id) && inSecurityArea(id), `#${id} 이(가) 보안 탭 안에 있다`);
}

section("6. 설치본 카드 — 보안 탭 안에서 포터블이 먼저다");
const portable = $("agentPortable"), dl = $("agentDl"), manual = $("agentManual");
ok(!!portable && inSecurityArea("agentPortable"), "★ [설치 없이 실행하기] 에 id 가 붙고 보안 탭 안에 있다 (agentPortable)");
ok(!!portable && portable.classList.contains("btn") && portable.classList.contains("pri"),
   "★ 포터블이 주(主) 버튼이다 — class=\"btn pri\"");
ok(!!dl && inSecurityArea("agentDl"), "설치본 받기(agentDl)도 보안 탭 안에 남아 있다");
ok(!!portable && !!dl &&
   !!(portable.compareDocumentPosition(dl) & window.Node.DOCUMENT_POSITION_FOLLOWING),
   "★ 포터블이 설치본보다 앞에 온다");
ok(!!dl && !dl.classList.contains("pri"), "설치본은 보조 버튼으로 내려왔다");

section("7. ★ 준비 안 된 파일로 404 를 주지 않는다");
ok(!!manual && inSecurityArea("agentManual"), "매뉴얼 버튼(agentManual)이 보안 탭 안에 있다");
ok(!!manual && (manual.disabled === true || manual.hasAttribute("disabled")),
   "★ 매뉴얼은 처음에 잠겨 있다 — 파일이 아직 없다");
ok(!!manual && /준비/.test(manual.textContent || ""), "잠긴 이유를 글자로 말한다 (\"준비 중\")");
/* 잠겨 보이기만 하고 href 로 파일을 가리키면, 눌리든 새 탭으로 열리든 결국 404 를 준다.
   <a disabled> 는 HTML 에 없는 조합이라 브라우저는 그냥 링크로 취급한다. */
const href = manual ? (manual.getAttribute("href") || "") : "";
const deadLink = !!manual && manual.tagName === "A" && manual.hasAttribute("download") &&
                 href !== "" && href !== "#";
ok(!deadLink, `★ 잠긴 동안에는 매뉴얼 파일을 가리키는 <a download> 가 아니다 (href="${href}")`);
ok(typeof window.checkManualReady === "function",
   "★ 파일이 올라왔는지 확인하는 checkManualReady() 가 있다 — 있으면 그때 풀어 준다");


/* ══════════════════════════════════════════════════════════════════════════════
 * 8~10. ★ 발송·점검 시각이 한국시간으로 보이는가 (2026-09-16 추가)
 *
 * 왜 생겼나 — 담당자 신고: "문자를 보내고 나면 비고에 '이미 보냄' 과 시각이 나오는데
 * 실제 전송 시각이 한국시간이 아니다." 저장은 UTC ISO(new Date().toISOString())인데
 * 화면이 그 문자열을 **변환 없이 잘라 썼다**(slice(5,16)). toLocaleString 조차 아니라서
 * 브라우저 시간대와 무관하게 — 한국 PC 에서도 — 9시간 어긋났고, 자정을 넘기면 날짜까지
 * 하루 밀렸다(KST 9/17 새벽 2시 발송 → 화면 "09-16 17:00"). 같은 병이 문자 탭 표시 7곳에
 * 있었다. hhmmKst 는 자정 경계까지 검사가 있었는데('front-iv-render-test.mjs'),
 * **"이미 보냄" 배지의 시각 포맷을 보는 검사가 하나도 없어** 그대로 배포로 나갔다.
 *
 * 그래서 여기서 지키는 것은 "ymdhmKst 를 부르는가"(그건 문자열 대조다)가 아니라
 * **정본의 그 표시 식이 실제로 어떤 값을 내놓는가** 다. 정본 deploy/index.html 에서 표시 식을
 * 그대로 잘라 내, 고정된 UTC 값을 먹이고 나온 글자를 값으로 단언한다. 복사본을 두지 않는
 * 이유는 그것이 곧 낡기 때문이다 — 정본을 고치면 이 검사가 다음 실행에서 새 코드를 본다.
 * 표지 문자열이 바뀌면 여기서 곧바로 죽는다(조용히 옛 코드를 검사하는 것보다 낫다).
 * ══════════════════════════════════════════════════════════════════════════════ */
function grab(startMark, endMark) {
  const i = html.indexOf(startMark);
  if (i < 0) throw new Error(`정본에서 못 찾음: ${startMark}`);
  const j = html.indexOf(endMark, i);
  if (j < 0) throw new Error(`끝 표지를 못 찾음: ${endMark}`);
  return html.slice(i, j);
}

/* 앵커 뒤 nth 번째 ${...} 안의 식을 통째로 떼 온다(중괄호 짝을 센다). */
function exprAfter(anchor, nth = 1) {
  let i = html.indexOf(anchor);
  if (i < 0) throw new Error(`정본에서 못 찾음: ${anchor}`);
  i += anchor.length;
  let start = -1;
  for (let hit = 0; hit < nth; hit++) {
    start = html.indexOf("${", i);
    if (start < 0) throw new Error(`표시 식을 못 찾음: ${anchor}`);
    i = start + 2;
  }
  let depth = 1, k = start + 2;
  for (; k < html.length && depth > 0; k++) {
    if (html[k] === "{") depth++;
    else if (html[k] === "}") depth--;
  }
  if (depth !== 0) throw new Error(`표시 식의 끝을 못 찾음: ${anchor}`);
  return html.slice(start + 2, k - 1);
}

/* 정본의 ymdhmKst 를 그대로 쓴다(테스트가 자기 변환기를 따로 만들면 둘 다 틀려도 통과한다). */
const ymdhmKst = new Function(
  grab("function ymdhmKst(iso){", "\nfunction vExportRows") + "\nreturn ymdhmKst;",
)();
const esc = (s) => String(s).replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));

/* 정본에서 떼 온 표시 식을 최소 스텁 위에서 실행해 **화면에 찍히는 글자**를 얻는다. */
function shown(expr, scope) {
  const keys = Object.keys(scope);
  return new Function(...keys, "ymdhmKst", "esc",
    `return (${expr});`)(...keys.map((k) => scope[k]), ymdhmKst, esc);
}

/* 고정 입력 — 전부 UTC ISO 저장값이다. 기대값은 손으로 계산한 KST 다(+9h).
   KST 13:30 · 자정을 넘기는 두 경계(15:00Z → 다음날 00:00, 17:00Z → 다음날 02:00). */
const UTC_DAY   = "2026-09-16T04:30:00.000Z";   // KST 2026-09-16 13:30
const UTC_MID   = "2026-09-16T15:00:00.000Z";   // KST 2026-09-17 00:00  ← 자정 딱
const UTC_NIGHT = "2026-09-16T17:00:00.000Z";   // KST 2026-09-17 02:00  ← 날짜가 넘어간다

section("8. ★ 발송 시각이 한국시간으로 찍힌다 — 정본의 표시 식을 값으로 단언한다");

/* (1) 이미 보냄 — 로컬 SENT. 'MM-DD HH:MM'(연도 없음) 형식을 그대로 지킨다. */
const eSent = exprAfter("이미 보냄 ");
ok(shown(eSent, { SENT: { k: UTC_DAY }, r: { key: "k" } }) === "09-16 13:30",
   `이미 보냄 — UTC 04:30Z 저장 → 화면 "09-16 13:30"(KST)`,
   shown(eSent, { SENT: { k: UTC_DAY }, r: { key: "k" } }));
ok(shown(eSent, { SENT: { k: UTC_NIGHT }, r: { key: "k" } }) === "09-17 02:00",
   `★ 자정 경계 — 17:00Z 저장 → "09-17 02:00" (날짜가 하루 밀리지 않는다)`,
   shown(eSent, { SENT: { k: UTC_NIGHT }, r: { key: "k" } }));
ok(shown(eSent, { SENT: { k: UTC_MID }, r: { key: "k" } }) === "09-17 00:00",
   `★ 자정 딱 — 15:00Z 저장 → "09-17 00:00"`,
   shown(eSent, { SENT: { k: UTC_MID }, r: { key: "k" } }));
ok(!/^09-16 04:30$/.test(shown(eSent, { SENT: { k: UTC_DAY }, r: { key: "k" } })),
   "★ 옛 버그(UTC 문자열을 그대로 자르기)로 되돌아가지 않았다");

/* (2) 발송 확인 불가 — 로컬 UNSURE. 같은 칸, 같은 형식이다. */
const eUns = exprAfter('이미 도착했을 수 있습니다">발송 확인 불가 ');
ok(shown(eUns, { UNSURE: { k: UTC_DAY }, r: { key: "k" } }) === "09-16 13:30",
   `발송 확인 불가 — "09-16 13:30"(KST)`,
   shown(eUns, { UNSURE: { k: UTC_DAY }, r: { key: "k" } }));
ok(shown(eUns, { UNSURE: { k: UTC_NIGHT }, r: { key: "k" } }) === "09-17 02:00",
   "★ 자정 경계에서도 날짜가 안 밀린다");

/* (3) 마지막 발송 성공 / (4) 마지막 오류 시각 — 서버가 준 값. 여기는 연도까지 보여 준다. */
const eOk = exprAfter("마지막 발송 성공 ");
ok(shown(eOk, { c: { lastOkAt: UTC_DAY } }) === "2026-09-16 13:30",
   `마지막 발송 성공 — "2026-09-16 13:30"(KST, 연도 유지)`,
   shown(eOk, { c: { lastOkAt: UTC_DAY } }));
ok(shown(eOk, { c: { lastOkAt: UTC_NIGHT } }) === "2026-09-17 02:00",
   "★ 자정 경계 — 연도·날짜가 함께 넘어간다");
const eErr = exprAfter("(c.lastErrorAt ? `");
ok(shown(eErr, { c: { lastErrorAt: UTC_NIGHT } }) === "2026-09-17 02:00",
   `마지막 오류 시각 — "2026-09-17 02:00"(KST)`,
   shown(eErr, { c: { lastErrorAt: UTC_NIGHT } }));

/* (5) 마지막 불러온 시각 — 로컬 PHONES_AT. */
const ePh = exprAfter("마지막 불러온 시각 ");
ok(shown(ePh, { PHONES_AT: UTC_MID }) === "2026-09-17 00:00",
   `마지막 불러온 시각 — 15:00Z → "2026-09-17 00:00"(KST)`,
   shown(ePh, { PHONES_AT: UTC_MID }));

/* (6)(7) 마지막 확인 · 담당자 PC 마지막 점검 — 서버 AUTO_ST.last_at.
   이 두 줄만 한 줄 안에 "N분 전"(Date.parse 기반이라 원래 맞았다)이 같이 나온다.
   고치기 전에는 "09-16 04:30 (3분 전)" 처럼 **스스로 모순**이었다 — 시각은 9시간 전인데
   "3분 전" 이라고 적혀 있었다. 아래는 그 모순이 사라졌는지를 직접 잰다. */
const eChk = exprAfter("`마지막 확인 ");
const eAgt = exprAfter('mins > 180 ? "bad" : ""}">');
for (const [label, expr] of [["마지막 확인", eChk], ["담당자 PC 마지막 점검", eAgt]]) {
  const got = shown(expr, { AUTO_ST: { last_at: UTC_NIGHT }, mins: 3 });
  ok(got === "09-17 02:00", `${label} — 17:00Z → "09-17 02:00"(KST)`, got);
  /* 같은 줄의 "N분 전" 과 아귀가 맞는가: 화면 시각 + N분 == 그 시점의 KST 현재 시각 */
  const NOW = Date.parse("2026-09-16T17:03:00.000Z");          // 3분 뒤에 화면을 본다
  const kstNow = new Date(NOW + 9 * 3600 * 1000).toISOString(); // 2026-09-17T02:03
  const shownMs = Date.parse("2026-" + got.replace(" ", "T") + ":00Z");
  ok(shownMs + 3 * 60000 === Date.parse(kstNow.slice(0, 16) + ":00Z"),
     `★ ${label} — 화면 시각과 "(3분 전)" 이 서로 모순되지 않는다`,
     `${got} (3분 전) vs KST now ${kstNow.slice(0, 16)}`);
}

/* (8) 저장은 UTC ISO 그대로다 — 여기를 KST 로 바꾸면 이미 쌓인 값과 섞여 구분할 수 없고,
   "N분 전"·만료 계산(Date.parse)이 깨진다. 바꾼 것은 표시뿐이어야 한다. */
/* 2026-10-29 — 서버 제외 목록을 반영하느라 사이에 몇 줄이 끼었다(보낸 행만 SENT). 뜻은 같다: at 은 UTC ISO 이고 SENT 에 그대로 들어간다. */
ok(/const at = new Date\(\)\.toISOString\(\);(?:\n[^\n]*){0,3}\n[^\n]*SENT\[r\.key\] = at;/.test(html),
   "★ 발송 시각 저장은 UTC ISO 그대로다 (표시만 바꿨다)");

section("9. ★ 화면에 실제로 그려진 글자도 KST 다 (JSDOM 렌더)");
try {
  const scope = window.instScope();
  window.localStorage.setItem("todaysconnection.phones." + scope, JSON.stringify({ M001: "01012345678" }));
  window.localStorage.setItem("todaysconnection.phones." + scope + ".at", UTC_MID);
  window.phonesLoad();
  window.renderPhones();
  const meta = ($("phMeta") || {}).textContent || "";
  ok(meta.includes("2026-09-17 00:00"),
     `[데이터] 탭 연락처 명부 상태줄에 KST 가 찍힌다 — "2026-09-17 00:00"`, meta);
  ok(!meta.includes("2026-09-16T15:00") && !meta.includes("2026-09-16 15:00"),
     "★ UTC 문자열이 그대로 새어 나오지 않는다", meta);
} catch (e) {
  ok(false, "명부 상태줄 렌더", e.message);
}

/* ── 10. ★ 별건이지만 더 위험한 것 — 출석 코드 만료 판정 ──────────────────────
 * 만료 판정(findByCode)과 발급(issueCode 의 issued)이 UTC 날짜였다. KST 자정부터 오전 9시
 * 사이에는 UTC 가 아직 어제라, **만료된 코드가 하루 더 살아 있었다** — 접근 통제가 느슨해지는
 * 쪽으로 틀린다. 서버(backend-base/worker/src/codes.js)는 이미 todayKst() 로 재므로,
 * 프론트만 UTC 로 두면 이 오프라인 게이트가 서버보다 관대해져 둘의 판정이 갈린다. */
section("10. ★ 출석 코드 만료 — KST 자정~오전 9시에 하루 더 살아 있지 않다");
const codeSrc =
  grab("function todayKstISO(){", "\n/* 그 수업의 최근 SHEET_COLS") + "\n" +
  grab("const CODE_RE = /^\\d{6}$/;", "function revokeCode") + "\n" +
  grab("function findByCode(input, classId){", "\n/* ═══ ② 이하 자동");

/* KST 2026-09-17 02:30 = UTC 2026-09-16 17:30 — UTC 날짜는 아직 09-16 인 '위험 구간'. */
const NOW_ISO = "2026-09-16T17:30:00.000Z";
class FakeDate extends Date {
  constructor(...a) { super(...(a.length ? a : [Date.parse(NOW_ISO)])); }
  static now() { return Date.parse(NOW_ISO); }
}
const mkCodes = (codes) => new Function("Date", "CODES", "CLASSES", "STORE", "crypto",
  codeSrc + "\nreturn { todayKstISO, issueCode, findByCode };")(
  FakeDate, codes, [], { read: () => ({}), write: () => {} },
  { getRandomValues: (a) => { a[0] = 0; return a; } });

const expired = { c1: { code: "123456", exp: "2026-09-16", issued: "2026-09-16" } };
const alive   = { c1: { code: "123456", exp: "2026-09-17", issued: "2026-09-16" } };
ok(mkCodes({}).todayKstISO() === "2026-09-17",
   "판정 기준일이 KST 다 (UTC 로 재면 2026-09-16 이다)", mkCodes({}).todayKstISO());
ok(JSON.stringify(mkCodes(expired).findByCode("123456", "c1")) === '{"expired":true}',
   "★ KST 로 어제까지였던 코드는 새벽 2시 30분에도 만료다 (UTC 기준이면 통과시켰다)",
   JSON.stringify(mkCodes(expired).findByCode("123456", "c1")));
ok(JSON.stringify(mkCodes(alive).findByCode("123456", "c1")) === '{"classId":"c1"}',
   "오늘까지인 코드는 아직 살아 있다 — 멀쩡한 코드를 막지 않는다",
   JSON.stringify(mkCodes(alive).findByCode("123456", "c1")));
ok(JSON.stringify(mkCodes(expired).findByCode("123456")) === '{"expired":true}',
   "classId 없이 부르는 하위호환 경로도 같은 기준이다");
const issuedNow = (() => { const m = mkCodes({}); const c = {};
  const m2 = new Function("Date", "CODES", "CLASSES", "STORE", "crypto",
    codeSrc + "\nreturn { issueCode };")(FakeDate, c, [], { read: () => ({}), write: () => {} },
    { getRandomValues: (a) => { a[0] = 0; return a; } });
  m2.issueCode("c9", "2026-12-31", "654321"); void m; return c.c9 && c.c9.issued; })();
ok(issuedNow === "2026-09-17",
   "★ 발급 기준도 KST 다 — 판정과 발급이 어긋나면 안 된다", String(issuedNow));


console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
