/*
 * 프론트 — 문자·알림 재배치 계약 테스트 (2026-09-09 신규).
 *
 * 정본(deploy/index.html)을 실행 시점에 읽어 검사한다. 복사본을 두지 않는
 * 이유는 front-iv-render-test.mjs 와 같다 — 복사본은 곧 낡는다.
 *
 * 2026-10-13 재편:
 *   ① 관리자 설정 책갈피는 [수업] [데이터] [문자] [화면] [보안] 5개다.
 *   ② [문자] 탭은 결석자 문자 문구 작성·대상 선택·발송 흐름만 담는다.
 *   ③ SMS 키, 동기화 키, 강사 키는 [보안] 탭으로 이동한다.
 *   ④ 결석자 문자 문구 치환 함수가 실제로 동작한다.
 *
 * 실행: cd todaysconnection-pwa && node test/front-policy-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(here, "../deploy/index.html");
const html = fs.readFileSync(SRC, "utf8");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

function grab(startMark, endMark) {
  const i = html.indexOf(startMark);
  if (i < 0) throw new Error(`정본에서 못 찾음: ${startMark}`);
  const j = html.indexOf(endMark, i);
  if (j < 0) throw new Error(`끝 표지를 못 찾음: ${endMark}`);
  return html.slice(i, j);
}
/** id 로 시작하는 구역 한 덩이를 잘라 낸다(다음 div 패널/구역 직전까지). */
function panel(id) {
  const open = /<div class="[^"]*(?:apanel|admin-merged-panel)[^"]*" id="([A-Za-z0-9_-]+)"/g;
  let i = -1, j = -1, m;
  while ((m = open.exec(html))) {
    if (i < 0 && m[1] === id) { i = m.index; continue; }
    if (i >= 0) { j = m.index; break; }
  }
  if (i < 0) throw new Error(`패널을 못 찾음: ${id}`);
  return html.slice(i, j < 0 ? html.length : j);
}
/**
 * 접이식 구역 <details id="…"> 한 덩이를 통째로 잘라 낸다.
 *
 * ★ 여는 <details / 닫는 </details> 를 **세어서** 끝을 찾는다. indexOf('</details>') 로 한 번에
 *    자르면 안 된다 — 이 정본은 <details> 를 여러 곳에서 쓰고(분석 기준 설정 · 직접 폴더 연결 등)
 *    구역 안에 <details> 가 하나라도 중첩되면 첫 번째 닫는 태그에서 잘못 끊겨, **뒷부분에 있던
 *    항목이 "없다" 로 조용히 통과**해 버린다. 이 도구는 그런 조용한 통과를 막으려고 있다.
 */
function chunk(id) {
  const m = new RegExp(`<details[^>]*\\bid="${id}"[^>]*>`).exec(html);
  if (!m) throw new Error(`접이식 구역을 못 찾음: ${id}`);
  const start = m.index;
  const tag = /<details\b|<\/details>/g;
  tag.lastIndex = start;
  let depth = 0, t;
  while ((t = tag.exec(html))) {
    depth += t[0] === "</details>" ? -1 : 1;
    if (depth === 0) return html.slice(start, tag.lastIndex);
  }
  throw new Error(`닫는 </details> 를 못 찾음: ${id}`);
}
/** 옛 panel("pPush") 자리 — 이제 [문자] 탭 안의 규칙 구역이다. */
const rules = () => chunk("smsRules");
/* 구역을 못 찾으면 chunk 가 던진다. 던진 채로 두면 **뒤에 있는 절이 통째로 안 돌아** 무엇이
   빠졌는지 안 보인다 — 한 절을 실패 한 건으로 세고 다음 절로 넘어간다. 없는 것을 "통과" 로
   넘기지는 않는다(그러면 이 도구가 하는 일이 없어진다). */
const block = (fn) => { try { fn(); } catch (e) { fail++; console.log("  ✗ 구역을 못 잘랐다  → " + e.message); } };
/** <summary> … </summary> 만 잘라 낸다(접혀 있어도 보이는 자리). */
function summaryOf(id) {
  const c = chunk(id), i = c.indexOf("<summary"), j = c.indexOf("</summary>", i);
  return i < 0 || j < 0 ? "" : c.slice(i, j);
}

section("1. 관리자 설정 책갈피 — 수업·데이터·문자·화면·보안 5개");
block(() => {
  const nav = grab('<div class="adminnav" role="tablist" aria-label="관리 항목">', "</div>");
  ok("★ 설정 탭은 5개다", (nav.match(/class="anav/g) || []).length === 5, nav);
  ok("★ 탭 id 순서가 새 구조다",
     [...nav.matchAll(/data-p="([^"]+)"/g)].map(m => m[1]).join("|") === "pClass|pData|pSms|pScreen|pInst",
     nav);
  ok("★ 탭 라벨이 새 구조다", /수업/.test(nav) && /데이터/.test(nav) && /문자/.test(nav) && /화면/.test(nav) && /보안/.test(nav), nav);
  ok("★ [알림 · 발송 규칙] 탭 버튼이 더는 없다", !/data-p="pPush"/.test(html));
  ok("★ #pPush 패널이 더는 없다", !/id="pPush"/.test(html));
});

section("1a. 외부 legal strip — 노트 실루엣과 분리");
{
  const stage = grab('<footer class="stage-footer" id="stageFooter">', '</footer>');
  ok("★ 정책 고지는 stage footer 안에 있다", /<aside class="legal-credits" id="legalCredits"/.test(stage), stage.slice(0,180));
  ok("★ stage footer는 책 표지/본문 안쪽이 아니다", html.indexOf('<footer class="stage-footer"') > html.indexOf('</div>\n\n  <footer class="stage-footer"'), html.slice(html.indexOf('<footer class="stage-footer"') - 40, html.indexOf('<footer class="stage-footer"') + 80));
  ok("★ 외부 legal strip은 중립 stage band 안에서 경계선·그림자를 추가하지 않는다",
     /\.stage-footer\{[\s\S]*?background:var\(--desk\)!important[\s\S]*?border:0/.test(html) &&
     /\.stage-footer \.legal-panel\{[\s\S]*?border:0[\s\S]*?box-shadow:none/.test(html));
}

section("1b. 외부 legal strip — 독립 disclosure와 기본 접힘");
{
  const stage = grab('<footer class="stage-footer" id="stageFooter">', '</footer>');
  ok("★ 기본 항목은 이용안내·개인정보 처리방침 두 개다",
     /id="usageOpen"[\s\S]*?>이용안내</.test(stage) &&
     /id="privacyOpen"[\s\S]*?>개인정보 처리방침</.test(stage), stage);
  ok("★ 두 항목은 각각 button과 aria-controls를 가진다",
     /<button[^>]+id="usageOpen"[^>]+aria-expanded="false"[^>]+aria-controls="usageCreditsBox"/.test(stage) &&
     /<button[^>]+id="privacyOpen"[^>]+aria-expanded="false"[^>]+aria-controls="privacyCreditsBox"/.test(stage), stage);
  ok("★ 두 패널은 기본 hidden이고 서로 독립된 id다",
     /id="usageCreditsBox" hidden/.test(stage) && /id="privacyCreditsBox" hidden/.test(stage) &&
     !/id="legalOpen"|id="legalCreditsBox"/.test(stage), stage);
  ok("★ 개인정보·보유·처리 본문은 개인정보 처리방침에 있다",
     /id="privacyCreditsBox"[\s\S]*?전화번호는 이 브라우저에만 저장됩니다[\s\S]*?전화번호는 서버 DB에 저장하지 않습니다\. 문자 발송 때 수신번호와 문자 내용은 Cloudflare Worker를 거쳐 Naver Cloud SENS로 전송됩니다\.[\s\S]*?서버 DB에는 전화번호를 저장하지 않습니다/.test(stage), stage);
  /* ★ 2026-10-29 지적 4-1·4-2 — "서버로 올라가지 않는다 / 서버에 없다" 는 문자 발송 경로(Worker → SENS)를 가렸다. 기준 문장으로 바꿨다. */
  ok("★ 개인정보 처리방침에 '서버·개발자에게 올라가지 않습니다' 같은 옛 문구가 남지 않았다",
     !/서버·개발자에게 올라가지|서버에는 전화번호가 없습니다/.test(stage));
  ok("★ 앱 사용 본문은 이용안내에 있다",
     /id="usageCreditsBox"[\s\S]*?문자와 일괄 업로드[\s\S]*?참여자가 보는 화면/.test(stage), stage);
  ok("★ 두 disclosure는 native button 키보드 semantics를 쓴다",
     (stage.match(/class="legal-toggle"/g) || []).length === 2 &&
     !/<div[^>]+class="legal-toggle"/.test(stage));
}

section("1c. 수업 데이터 — 기능 패널 하나와 단일 머리글");
{
  const data = panel("pData");
  ok("★ 수업 데이터 머리글은 pData 안에 한 번만 있다",
     (data.match(/<h3[^>]*>① 수업 데이터<\/h3>/g) || []).length === 1, data);
  for (const id of ["dataPick", "dataSample", "dataPaste", "dataParse", "dataClear", "dataPreview"]) {
    ok(`#${id} 기능은 유일한 수업 데이터 패널 안에 남아 있다`, new RegExp(`\\bid="${id}"`).test(data));
  }
  ok("★ 기관 PC 자료 폴더 기능은 별도 기능으로 보존된다",
     /id="pFolder"/.test(html) && /id="fsPick"/.test(html) && /id="fsSync"/.test(html));
  ok("★ 다른 관리자 영역에는 수업 데이터 h3가 중복되지 않는다",
     (html.match(/<h3[^>]*>[^<]*수업 데이터[^<]*<\/h3>/g) || []).length === 1);
}

section("2. 문자 탭 — 결석자 문자 작성·대상 선택·발송만 담는다");
{
  const p = panel("pSms");
  for (const id of ["smsSend", "absDate", "absTplPick", "absTpl", "absBytes", "absReload",
                    "absAll", "absNone", "absSummary", "absList", "absPreview", "absSend", "absResult"]) {
    ok(`#${id} 이(가) 문자 탭 안에 있다`, new RegExp(`\\bid="${id}"`).test(p));
  }
  for (const id of ["smsAuto", "smsFree", "smsRules", "smsRoster"]) {
    ok(`★ #${id} 은(는) 런타임에 문자 탭 밖으로 들어낸다`,
       !new RegExp(`\\bid="${id}"`).test(p) || new RegExp(`moveAdminSection\\('${id}',`).test(html));
  }
  ok("★ 문자 책갈피 설명이 수기 기록(왼쪽)·발송(오른쪽) 두 면을 가리킨다",
     /* v56 — 문자 탭이 두 면(왼쪽 수기 기록 · 오른쪽 발송)으로 바뀌어 설명도 그에 맞췄다. */
     /pSms:\['문자','왼쪽에서 문자 수기 기록을 관리하고 오른쪽에서 발송합니다\.'/.test(html));
}

section("3. 보안 탭 이동 — 키 세 벌은 새 대상에 붙는다");
{
  ok("강사 키는 보안 탭으로 병합한다", /mergeAdminPanel\('pCode','pInst','강사 키'\)/.test(html));
  ok("동기화 키는 보안 탭으로 병합한다", /mergeAdminPanel\('pSync','pInst','동기화 키'\)/.test(html));
  ok("문자 키는 보안 탭으로 옮긴다", /moveAdminSection\('smsCred','pInst','문자 키'\)/.test(html));
  ok("★ 문자 탭을 데이터 탭에 합치던 옛 코드가 없다", !/mergeAdminPanel\('pSms','pData'/.test(html));
  ok("★ 동기화 키를 데이터 탭에 합치던 옛 코드가 없다", !/mergeAdminPanel\('pSync','pData'/.test(html));
  ok("★ 강사 키를 수업 탭에 합치던 옛 코드가 없다", !/mergeAdminPanel\('pCode','pClass'/.test(html));
}

section("4. 문구 치환 함수");
{
  const src = grab("const absDateKr", "function absDates(){");
  const esc = (s) => String(s);
  const fn = new Function("esc", src + "; return { absFill };")(esc);
  ok("{이름}·{수업}·{날짜} 가 바뀐다",
     fn.absFill("{이름} 님, {수업} {날짜} 결석 안내입니다.", { name: "홍길동", cls: "노래교실", date: "2026-10-13" })
       === "홍길동 님, 노래교실 10월 13일 결석 안내입니다.");
  ok("빈 템플릿에도 죽지 않는다", fn.absFill(null, { name: "a", cls: "b", date: "c" }) === "");
}

section("5. 옛 프로토타입 흔적이 남지 않았다");
{
  ok("pushSend 함수가 없다", !/function pushSend\(/.test(html));
  ok("PUSHLOG 가 없다", !/PUSHLOG/.test(html));
  /* ★ 주석에 남은 경위 설명은 지우지 않는다 — 왜 지웠는지가 다음 사람에게 필요하다.
     정의와 호출만 사라졌는지 본다. */
  ok("notifyWaitlist 정의·호출이 없다", !/function notifyWaitlist\(/.test(html) && !/notifyWaitlist\(c/.test(html));
  ok("STORE.write({ push: 가 없다", !/STORE\.write\(\{ push:/.test(html));
  ok("STORE.write({ tpls: 가 없다", !/STORE\.write\(\{ tpls:/.test(html));
  ok("대기자 자동 안내 설정칸이 없다", !/tplWait|waitOn/.test(html));
  /* ★ 메일 경로는 배포 전에 통째로 걷어냈다(2026-09-09 PM 확정 — 웹 푸시로 간다).
     흔적이 남으면 다음 사람이 "반쯤 있네" 하고 되살린다. */
  ok("★ 메일 함수·상태가 남아 있지 않다", !/MAIL_CFG|loadMailCfg|saveMailCfg|mailTestSend|mailWhy/.test(html));
  ok("★ /api/mail/ 을 부르는 곳이 없다", !/api\/mail\//.test(html));
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
