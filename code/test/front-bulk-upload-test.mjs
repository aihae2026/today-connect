/*
 * 일괄 업로드 탭 회귀 테스트 — 2026-09-15 작성
 *
 * 왜 생겼나 (두 가지가 한 변경에서 같이 나왔다)
 *  1) 관리자 화면을 줄이면서 `portable-hidden` 으로 [참여자 명단] 탭을 통째로 감췄다. 그런데 그 탭이
 *     **수업별 참여자를 넣는 유일한 창구**였다 — 담당자는 수업은 올렸는데 사람을 넣을 방법이 없었다.
 *     기능을 지운 것이 아니라 **문만 잠근 것**이라 코드 검색으로는 멀쩡해 보였다.
 *  2) 같은 변경이 [일괄 업로드] 탭에 연락처 입력칸을 하나 더 만들었다. [문자] 탭에도 같은 칸이 있어
 *     담당자 눈에는 **두 곳에 각각 넣어야 하는 것**으로 보였다(실제로는 같은 PHONES 한 벌이었다).
 *
 * 그래서 이 도구가 지키는 것은 "함수가 있는가" 가 아니라 **담당자가 넣을 문이 열려 있는가** 다.
 *   · 수업 · 참여자 · 연락처 세 칸이 모두 [일괄 업로드] 탭 한 곳에 있는가
 *   · 연락처를 넣는 칸이 화면에 **하나뿐인가** (두 개면 이중 입력이 되살아난 것이다)
 *   · 연락처 명부 관리는 [데이터] 탭에 남고, 새 [문자] 탭에는 결석자 문자 작성·대상 선택·발송만 남는가
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import { loadAppDom } from "../backend-base/tools/lib/load-app.mjs";

const { window } = loadAppDom({ url: "https://example.test/", beforeParse(w){ IMPL.win(w); } });
const d = window.document, $ = id => d.getElementById(id);

// The upload/data surface is reachable after administrator entry. Mount the
// administrator bookmark rail before checking visibility and tab behavior.
d.body.classList.add("ui-admin", "admin-settings");
window.syncBookmarkRail?.();

let pass = 0, fail = 0;
const section = t => console.log("\n▌" + t);
const ok = (c, m) => { c ? (pass++, console.log("  ✓ " + m)) : (fail++, console.log("  ✗ " + m)); };
/* 그 칸이 **어느 탭 안에** 있는지 — 존재만 보면 숨겨진 탭에 있어도 통과해 버린다(이 사고의 원인). */
const inPanel = (id, panelId) => {
  const el = $(id), p = el && el.closest(".apanel");
  return !!p && p.id === panelId;
};

section("1. 데이터 ①②는 왼쪽 실제 입력 노드, ③은 오른쪽 패널에 있다");
const dataForms = $("adminDataForms");
ok(!!dataForms && dataForms.closest("#adminSheet > .admin-context") !== null,
   "★ 데이터 입력 구역은 관리 시트의 왼쪽 면에 실제 DOM 노드로 있다");
const firstForm = $("dataPaste")?.closest("details.admin-function");
const secondForm = $("rosterPaste")?.closest("details.admin-function");
ok(!!firstForm && firstForm.parentElement === dataForms && /① 수업 데이터/.test(firstForm.querySelector(":scope > summary")?.textContent || ""),
   "① 수업 데이터 입력칸과 접힌 제목이 왼쪽 면의 실제 노드다");
ok(!!secondForm && secondForm !== firstForm && secondForm.parentElement === dataForms && /② 수업별 참여자 명단/.test(secondForm.querySelector(":scope > summary")?.textContent || ""),
   "★ ② 수업별 참여자 명단 입력칸과 접힌 제목이 왼쪽 면의 별도 실제 노드다");
ok(inPanel("phPaste", "pData"), "★ ③ 회원 연락처 칸은 오른쪽 데이터 패널에 있다");
ok(!$("pRoster") && !d.querySelector('.anav[data-p="pRoster"]'), "따로 숨겨 둔 [참여자 명단] 탭은 남아 있지 않다");

section("2. 그 탭이 실제로 열린다 (숨김 클래스가 다시 붙지 않았다)");
const dataTab = d.querySelector('.anav[data-p="pData"]');
ok(!!dataTab && !dataTab.classList.contains("portable-hidden"), "★ [일괄 업로드] 탭 버튼이 보인다");
ok(!$("pData").classList.contains("portable-hidden"), "★ [일괄 업로드] 패널이 숨겨져 있지 않다");

section("3. 연락처를 넣는 칸은 화면에 하나뿐이다 (이중 입력 금지)");
ok(d.querySelectorAll('textarea[id$="Paste"], textarea[id$="PhonePaste"]').length ===
   d.querySelectorAll("#dataPaste, #rosterPaste, #phPaste").length, "붙여넣기 칸은 세 개(수업·참여자·연락처)뿐이다");
ok(!$("bulkPhonePaste") && !$("bulkPhoneParse") && !$("bulkPhoneClear"), "★ 두 번째 연락처 입력칸(bulkPhone*)이 없다");
ok(!inPanel("phPaste", "pSms"), "★ [문자] 탭에는 연락처 붙여넣기 칸이 없다");
ok(d.querySelectorAll('[id="phState"]').length === 1, "상태 표시 id 가 겹치지 않는다");

section("4. 연락처 명부 관리는 [데이터] 탭에만 있다");
ok($("phState")?.closest("#pData") && $("phWipe")?.closest("#pData"), "상태 표시와 [명부 지우기] 버튼이 데이터 탭에 있다");
ok(!$("smsRoster")?.closest("#pSms"), "★ [문자] 탭에는 회원 연락처 명부 관리 구역이 없다");
ok(!$("smsPhWipe")?.closest("#pSms") && !$("goBulkPhones")?.closest("#pSms"), "★ [문자] 탭에는 연락처 관리 버튼이 없다");
d.querySelector('.anav[data-p="pData"]').click();
ok($("pData").classList.contains("on"), "데이터 탭이 열렸다");
ok(dataTab.classList.contains("on"), "탭 버튼 표시도 따라 옮겨 간다");
ok(dataForms.hidden === false && $("adminClassList").hidden === true,
   "데이터 탭에서 왼쪽 ①②가 보이고 수업 목록은 접힌다");

section("5. 한 곳에 넣으면 데이터 탭 숫자가 움직인다");
window.applyPhones("회원번호\t전화번호\n2026001\t010-1234-5678\n2026002\t010-8765-4321");
ok($("phState").textContent.includes("2명"),    "넣는 쪽에 2명이 보인다");
ok($("phWipe").disabled === false, "번호가 있으면 [명부 지우기]가 열린다");
window.phonesWipe(); window.renderPhones();
ok($("phState").textContent.includes("없습니다") && $("phWipe").disabled === true, "비우면 데이터 탭 명부 관리가 잠긴다");

section("6. 저장은 공통 커밋 helper 를 거친다");
const src = n => typeof window[n] === "function" ? window[n].toString() : "";
ok(src("applyData").includes("commitClassChanges("),
   "★ 수업 일괄 업로드 저장은 commitClassChanges() 를 직접 거친다");
ok(src("applyRoster").includes("commitRosterChanges("),
   "★ 명단 일괄 업로드 저장은 commitRosterChanges() 를 거친다");

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
