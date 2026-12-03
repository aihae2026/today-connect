/*
 * 데이터 내보내기·들여오기 회귀 테스트 — 2026-09-15 작성
 *
 * 왜 생겼나
 *  담당자가 이 프로그램에 넣은 것(수업·참여자·출결)을 **파일로 도로 꺼낼 길이 없었다.** 화면에서만
 *  보이고, 고치려면 화면에서 한 줄씩 고쳐야 했다. 폴더 동기화(fsRenderPlan 쪽)를 쓸 수 있는 환경이
 *  아닌 담당자에게는 사실상 **들어가기만 하고 나오지 않는 상자**였다 — 옮겨 갈 수도, 백업해 둘 수도,
 *  엑셀에서 한꺼번에 고쳐 되돌릴 수도 없었다.
 *
 *  그래서 이 도구가 지키는 것은 "함수가 있는가" 가 아니라 두 가지다.
 *   ① **담당자가 파일로 받아 고쳐서 되돌릴 수 있는가** — 내려받는 버튼이 실제로 화면에 붙어 있고
 *      (숨은 탭이 아니라 담당자가 보는 자리에), 올린 파일이 곧바로 반영되는 것이 아니라 **변경안을
 *      먼저 보여 주고 사람이 확인한 뒤** 반영되는가. 되돌릴 수 있다는 말은 이 확인 단계가 있다는 뜻이다.
 *   ② **내보내는 파일에 전화번호가 섞이지 않는가** — 연락처 명부(PHONES)는 문자 발송에만 쓰는 것이고,
 *      담당자 PC·메신저·메일로 돌아다닐 파일에 들어가서는 안 된다. 머리글에 "전화" 열이 하나라도
 *      생기면 그 순간 명부가 통째로 밖으로 나간다. 그래서 열 이름과 **함수 소스**를 같이 본다.
 *
 *  그리고 가장 중요한 세 번째 — **기존 폴더 동기화를 깨지 않는가.** 새 상자(#wbPlan)에 그리려고
 *  fsRenderPlan 이 opts 를 받도록 바뀐다. 인자 하나로 부르던 예전 호출(#fsPlan)이 그대로 살아 있지
 *  않으면, 이미 쓰고 있는 담당자의 폴더 동기화가 조용히 죽는다.
 *
 * 실행: cd todaysconnection-pwa && node test/front-data-io-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import { readFileSync } from "node:fs";
import { loadAppDom } from "../backend-base/tools/lib/load-app.mjs";

/* ★ 2026-10-14 web-adapt — fsRenderPlan 이 쓰는 fsPlanTotal 등은 /tc-xlsx.js(공유 모듈)에 있다. jsdom 로더는 <script src> 를 받지 않으므로 창에 싣는다. */
const XLSX_SRC = readFileSync(new URL("../deploy/tc-xlsx.js", import.meta.url), "utf8");
const { window } = loadAppDom({ url: "https://example.test/", beforeParse(w){ IMPL.win(w); w.eval(XLSX_SRC); } });
const d = window.document, $ = id => d.getElementById(id);

let pass = 0, fail = 0;
const section = t => console.log("\n▌" + t);
const ok = (c, m) => { c ? (pass++, console.log("  ✓ " + m)) : (fail++, console.log("  ✗ " + m)); };
/* 그 칸이 **어느 탭 안에** 있는지 — 존재만 보면 숨겨진 탭에 있어도 통과해 버린다. */
const inPanel = (id, panelId) => {
  const el = $(id), p = el && el.closest(".apanel");
  return !!p && p.id === panelId;
};
const isFn = v => typeof v === "function";
/* 함수가 아직 없거나 안에서 터져도 도구 전체가 죽지 않게 — 여기서는 "실패"로만 적히면 된다. */
const tryCall = (fn, ...a) => { try { return fn(...a); } catch (e) { return { __err: String(e && e.message || e) }; } };

section("1. 오늘의 확인 화면에서 바로 내려받을 수 있다 (t2)");
{
  const btn = $("vDownload"), bar = btn && btn.closest(".vbar");
  ok(!!btn, "★ [내려받기] 버튼이 있다");
  ok(!!bar && bar.id === "vBar", "★ 그 버튼이 오늘의 확인 도구줄(#vBar) 안에 있다 — 딴 화면에 있으면 담당자는 못 찾는다");
  ok(isFn(window.vExportRows), "vExportRows() 가 함수다");
  ok(isFn(window.vExportNow),  "vExportNow() 가 함수다");
}

section("2. 내려받는 표의 열 구성 — 전화번호는 없다");
{
  const HEAD = ["날짜","수업","회원번호","이름","상태","조치","사유","기록시각","기록자"];
  let head = null;
  if (isFn(window.vExportRows)) {
    const out = tryCall(window.vExportRows);
    /* 이 저장소의 시트 표기는 [{name, rows:[[셀…]]}] 이다(xlsxBlob 참고). 표를 rows 만 돌려주는
       형태로 바꾸더라도 머리글 계약은 같아야 하므로 두 모양을 모두 받아 본다. */
    const sheets = Array.isArray(out) ? out : (out && Array.isArray(out.sheets) ? out.sheets : null);
    const first = sheets && sheets[0];
    if (first && Array.isArray(first.rows)) head = first.rows[0];
    else if (Array.isArray(first)) head = first;
  }
  ok(Array.isArray(head), "첫 시트에서 머리글 줄을 읽을 수 있다");
  ok(JSON.stringify(head) === JSON.stringify(HEAD),
     "★ 첫 시트 머리글이 정확히 " + HEAD.join("·") + " 이다");
  ok(Array.isArray(head) && !head.some(h => String(h).includes("전화")),
     "★ 머리글 어디에도 \"전화\" 열이 없다 — 내보낸 파일에 연락처 명부가 섞이면 안 된다");
}

section("3. 엑셀 통합문서 내보내기·들여오기 칸이 [일괄 업로드] 탭에 모여 있다");
{
  for (const id of ["wbExport","wbPick","wbFile","wbMsg","wbErr","wbPlan"])
    ok(inPanel(id, "pData"), `#${id} 이(가) [일괄 업로드] 탭(#pData) 안에 있다`);

  const f = $("wbFile");
  ok(!!f && f.getAttribute("type") === "file", "#wbFile 은 파일 고르는 칸이다");
  ok(!!f && String(f.getAttribute("accept") || "").includes(".xlsx"),
     "#wbFile 이 .xlsx 를 받는다고 적혀 있다");
  ok(!!$("wbPlan") && $("wbPlan").hidden === true,
     "★ 변경안 상자는 처음엔 숨어 있다 — 파일을 올리기 전에 빈 상자가 보이면 안 된다");
}

section("4. 내보내기·들여오기 함수가 모두 있다");
for (const n of ["wbExportNow","wbImportFile","wbApplyNow","downloadBlob","fileSafe"])
  ok(isFn(window[n]), `window.${n}() 가 함수다`);
{
  const bad = '/\\:*?"<>|';
  const out = isFn(window.fileSafe) ? String(tryCall(window.fileSafe, `수업${bad}명단`)) : "";
  ok(!!out && ![...bad].some(ch => out.includes(ch)),
     "★ fileSafe() 가 파일명에 못 쓰는 글자를 실제로 없앤다 — 남으면 저장 자체가 실패한다");
}

section("5. 기존 폴더 동기화가 그대로 산다 (가장 중요)");
{
  const emptyPlan = () => ({ bad:[], clsNew:[], clsUpd:[], clsDel:[], memAdd:[], memRen:[], memDel:[], att:[], sheets:null });
  ok(isFn(window.fsRenderPlan), "window.fsRenderPlan() 이 함수다");

  /* ① 예전 호출 — 인자 하나. opts 를 받도록 바뀌어도 이 호출이 그대로 동작해야 한다. */
  if (isFn(window.fsRenderPlan)) tryCall(window.fsRenderPlan, emptyPlan());
  ok(!!$("fsPlan") && $("fsPlan").hidden === false,
     "★ fsRenderPlan(plan) 을 인자 하나로 부르면 예전처럼 #fsPlan 상자가 열린다");
  ok(!!$("fsPlanApply") && !!$("fsPlanCancel"),
     "★ 그 안에 [이대로 반영하고 동기화]·[취소] 버튼이 생긴다");

  /* ② 새 호출 — 같은 plan 을 새 상자에. 옛 상자는 손대지 않아야 한다. */
  const fsBefore = $("fsPlan") ? $("fsPlan").innerHTML : null;
  if (isFn(window.fsRenderPlan)) tryCall(window.fsRenderPlan, emptyPlan(), {
    box:"wbPlan", applyId:"wbPlanApply", cancelId:"wbPlanCancel", delId:"wbPlanDel",
    title:"올리신 파일에서 읽은 변경 사항", applyLabel:"이대로 반영"
  });
  ok(!!$("wbPlan") && $("wbPlan").hidden === false, "★ opts 를 주면 #wbPlan 쪽에 그려진다");
  ok(!!$("wbPlanApply"), "★ 그 상자의 반영 버튼은 #wbPlanApply 다");
  ok($("fsPlan") ? $("fsPlan").innerHTML === fsBefore : false,
     "★ 새 상자에 그려도 #fsPlan 은 건드려지지 않는다 — 폴더 동기화 화면이 지워지면 안 된다");

  /* ③ id 가 겹치면 둘 중 하나의 버튼이 남의 이벤트를 먹는다. */
  for (const id of ["fsPlanApply","fsPlanCancel","wbPlanApply","wbPlanCancel"])
    ok(d.querySelectorAll(`[id="${id}"]`).length <= 1, `#${id} id 가 화면에 겹쳐 있지 않다`);
}

section("6. 개인정보 가드 — 내보내는 함수가 연락처 명부를 만지지 않는다");
{
  const src = n => isFn(window[n]) ? window[n].toString() : null;
  const vSrc = src("vExportNow"), wSrc = src("wbExportNow");
  ok(vSrc !== null && !vSrc.includes("PHONES"),
     "★ vExportNow 소스에 PHONES 가 없다 — 내려받는 파일에 전화번호가 섞이면 안 된다");
  ok(wSrc !== null && !wSrc.includes("PHONES"),
     "★ wbExportNow 소스에 PHONES 가 없다");
  /* 2026-09-18 — 설명 ON/OFF 게이트가 들어오면서 호출이 confirmGated(긴 문구, 짧은 문구) 로 바뀌었다.
     확인창 자체는 **설명 OFF 에서도 반드시 뜬다**(confirmGated 는 언제나 confirm 을 부른다) —
     그 계약은 test/front-explain-scope-test.mjs 3절이 실제로 태워서 지킨다. 여기서는 "묻고 나서
     내보낸다" 는 사실만 본다. 이름만 바뀌었을 뿐 묻지 않고 내보내는 길은 여전히 없다. */
  ok(vSrc !== null && (vSrc.includes("confirm(") || vSrc.includes("confirmGated(")),
     "★ vExportNow 는 confirm() 으로 먼저 알린다 — 이름·회원번호가 들어간 파일임을 모르고 받으면 안 된다");
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
