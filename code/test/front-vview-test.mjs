/*
 * 확인 목록(t2) 묶음·범위 계약 테스트 — 2026-09-10 신규.
 *
 * deploy/index.html 은 단일 HTML 이라 import 할 수 없다. front-iv-render-test.mjs 와 같은
 * 방식으로 **실행 시점에** 그 파일에서 함수 덩어리를 잘라 내 최소 스텁 위에서 돌린다.
 * 복사본을 두지 않는 이유는 그것이 곧 낡기 때문이다.
 *
 * 여기서 지키려는 것:
 *   · 훑는 범위(V_SPAN)가 회차 창을 실제로 자른다 — 1회차와 4회차가 같은 목록을 주면 안 된다
 *   · run(연속) 판정은 범위와 무관하게 **직전 회차**를 본다 — 범위를 좁혀도 연속이 사라지지 않는다
 *   · 연속결석자별은 두 구역이고 **같은 사람이 두 구역에 겹쳐 나오지 않는다**
 *   · 세 보기 모두 목록을 스크롤 칸(.vscroll)에 담는다 — 옛 slice(0,12) 처럼 말없이 자르지 않는다
 *   · 상한을 넘기면 자른 사실을 화면이 말한다
 *   · ivCurrentDates() 는 **결석이 있는 날짜만** 부른다 — 범위 전체를 부르면 요청이 서른 건씩 난다
 *
 * 실행: cd todaysconnection-pwa && node test/front-vview-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, "../deploy/index.html"), "utf8");

function grab(startMark, endMark) {
  const i = html.indexOf(startMark);
  if (i < 0) throw new Error(`배포본에서 못 찾음: ${startMark}`);
  const j = html.indexOf(endMark, i);
  if (j < 0) throw new Error(`끝 표지를 못 찾음: ${endMark}`);
  return html.slice(i, j);
}
const src =
  grab("const V_SPAN_DEFAULT = 4;", "function renderRest(){") + "\n" +
  grab("function ivCurrentDates(){", "async function loadInterventionsFor(date");

const esc = (s) => String(s).replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));
/* ivRow 는 front-iv-render-test 가 따로 지킨다. 여기서는 "몇 줄이 어느 묶음에 들어갔나" 만 본다. */
const ivRow = (v) => `<div class="row" data-row="${esc(v.memberNo)}|${esc(v.date)}|${esc(v.classId)}"></div>`;
const emptyBox = (t, h) => `<div class="empty"><b>${esc(t)}</b><p>${esc(h || "")}</p></div>`;

function build(classes) {
  const make = new Function("esc", "ivRow", "emptyBox", "CLASSES", "refreshAnalysisAccess",
    src + "\nreturn { vAbsences, vGroup, vByPerson, renderVList, ivCurrentDates,"
        + " setSpan:n => { V_SPAN = n; }, setView:v => { V_VIEW = v; }, span:() => V_SPAN };");
  return make(esc, ivRow, emptyBox, classes, () => {});
}

/* ── 픽스처 ────────────────────────────────────────────────────────────────
   회차 6칸(cur=5). 수업마다 요일이 달라 같은 열이 서로 다른 날짜다 — 실제 구조와 같다. */
const CLS = () => [
  { id:"c1", name:"노래교실", day:"금", time:"10:00", cur:5,
    dates:["8/8(금)","8/15(금)","8/22(금)","8/29(금)","9/5(금)","9/12(금)"],
    _iso:["2026-08-08","2026-08-15","2026-08-22","2026-08-29","2026-09-05","2026-09-12"],
    rows:[
      /* 김유신: c1 에서 직전 회차도 결석(연속) + c2 에도 결석(교차) */
      { name:"김유신", memberNo:"M000001", hist:["출석","출석","출석","출석","결석","결석"] },
      /* 이순신: 오늘 회차만 단발 결석 */
      { name:"이순신", memberNo:"M000002", hist:["출석","출석","출석","출석","출석","결석"] },
      /* 회원번호 없는 줄(데모 명단) — 사람으로 묶을 수 없다 */
      { name:"무번호", memberNo:"", hist:["출석","출석","출석","출석","출석","결석"] },
    ] },
  { id:"c2", name:"실버요가", day:"수", time:"14:00", cur:5,
    dates:["8/6(수)","8/13(수)","8/20(수)","8/27(수)","9/3(수)","9/10(수)"],
    _iso:["2026-08-06","2026-08-13","2026-08-20","2026-08-27","2026-09-03","2026-09-10"],
    rows:[
      { name:"김유신", memberNo:"M000001", hist:["출석","출석","출석","출석","출석","결석"] },
    ] },
  { id:"c3", name:"스마트폰초급", day:"월", time:"09:00", cur:5,
    dates:["8/4(월)","8/11(월)","8/18(월)","8/25(월)","9/1(월)","9/8(월)"],
    _iso:["2026-08-04","2026-08-11","2026-08-18","2026-08-25","2026-09-01","2026-09-08"],
    rows:[
      /* 강감찬: 3회차(col 2) 에만 결석 — 범위 4회차에는 들어오고 1·2회차에는 안 들어온다 */
      { name:"강감찬", memberNo:"M000003", hist:["출석","출석","결석","출석","출석","출석"] },
    ] },
];

let pass = 0, fail = 0;
const ok = (l, c, d = "") => {
  if (c) { pass++; console.log("  ✓ " + l); }
  else { fail++; console.log("  ✗ " + l + (d ? "  → " + d : "")); }
};
const section = (t) => console.log("\n▌" + t);
const rowsIn = (h) => (h.match(/data-row="/g) || []).length;
const grpsIn = (h) => (h.match(/class="grp/g) || []).length;

// ── 1. 훑는 범위 ───────────────────────────────────────────────────────────
section("1. 훑는 범위 — 회차 창을 실제로 자른다");
{
  const A = build(CLS());
  A.setSpan(1);
  const one = A.vAbsences();
  ok("1회차는 오늘 열의 결석만 — 4건", one.length === 4, `${one.length}건`);
  ok("1회차에 강감찬(3회차 결석)은 없다", !one.some(v => v.memberNo === "M000003"));

  A.setSpan(4);
  const four = A.vAbsences();
  ok("4회차는 6건 — 강감찬이 들어온다", four.length === 6, `${four.length}건`);
  ok("4회차에 강감찬이 있다", four.some(v => v.memberNo === "M000003"));

  A.setSpan(6);
  ok("6회차도 6건 — 더 옛 결석은 없다", A.vAbsences().length === 6);

  A.setSpan(2);
  ok("2회차는 5건 — 강감찬은 아직 창 밖", A.vAbsences().length === 5);
}
{
  const B = build(CLS());
  ok("★ 손대지 않은 기본 범위는 4회차다 (PM 확정)", B.vAbsences().length === 6,
     `${B.vAbsences().length}건 — 4회차라면 6건`);
}

// ── 2. 연속(run) 판정 ──────────────────────────────────────────────────────
section("2. run 판정 — 범위와 무관하게 직전 회차를 본다");
{
  const A = build(CLS());
  A.setSpan(1);
  const one = A.vAbsences();
  const kim = one.find(v => v.memberNo === "M000001" && v.classId === "c1");
  ok("★ 범위를 1회차로 좁혀도 김유신 c1 은 연속(run)이다", kim && kim.run === true);
  const lee = one.find(v => v.memberNo === "M000002");
  ok("단발 결석은 run 이 아니다", lee && lee.run === false);
  const kim2 = one.find(v => v.memberNo === "M000001" && v.classId === "c2");
  ok("같은 사람이라도 다른 수업의 단발은 run 이 아니다", kim2 && kim2.run === false);
}

// ── 3. 정렬 ────────────────────────────────────────────────────────────────
section("3. 정렬 — 최근 날짜가 위");
{
  const A = build(CLS());
  const d = A.vAbsences().map(v => v.date);
  ok("날짜 내림차순", d.join(">") === [...d].sort().reverse().join(">"), d.join(" "));
  ok("가장 위는 9/12(금)", d[0] === "2026-09-12", d[0]);
}

// ── 4. 수업별 ──────────────────────────────────────────────────────────────
section("4. 수업별");
{
  const A = build(CLS());
  A.setView("cls");
  const h = A.renderVList();
  ok("스크롤 칸에 담긴다", h.includes('<div class="vscroll">'));
  ok("묶음 3개 — 결석이 있는 수업만", grpsIn(h) === 3, `${grpsIn(h)}개`);
  ok("줄 6개 전부 그려진다 (옛 12건 자르기 없음)", rowsIn(h) === 6, `${rowsIn(h)}줄`);
  ok("머리줄에 수업 이름", h.includes("노래교실") && h.includes("실버요가") && h.includes("스마트폰초급"));
  ok("머리줄에 건수·요일·시간", h.includes("결석 4건 · 2일 · 금 10:00"), "노래교실 머리줄");
  ok("CLASSES 순서를 따른다", h.indexOf("노래교실") < h.indexOf("실버요가"));
  ok("꼬리에 범위와 합계", h.includes("최근 4회차 · 수업 3개 · 결석 6건"));
  ok("회원번호 없는 줄도 수업별에는 남는다", h.includes('data-row="|2026-09-12|c1"'));
}

// ── 5. 일간별 ──────────────────────────────────────────────────────────────
section("5. 일간별");
{
  const A = build(CLS());
  A.setView("day");
  const h = A.renderVList();
  ok("스크롤 칸에 담긴다", h.includes('<div class="vscroll">'));
  ok("묶음 4개 — 서로 다른 날짜 4개", grpsIn(h) === 4, `${grpsIn(h)}개`);
  ok("줄 6개", rowsIn(h) === 6, `${rowsIn(h)}줄`);
  ok("머리줄이 회차 번호가 아니라 날짜다 (C1)", h.includes("9/12(금)") && !h.includes("6회차 결석"));
  ok("최근 날짜가 맨 위", h.indexOf("9/12(금)") < h.indexOf("9/10(수)"));
  ok("머리줄에 수업 개수", h.includes("3건 · 수업 1개"));
  ok("꼬리에 날짜 수", h.includes("4일 · 결석 6건"));
}

// ── 6. 연속결석자별 ────────────────────────────────────────────────────────
section("6. 연속결석자별 — 두 구역, 사람은 한 번만");
{
  const A = build(CLS());
  A.setView("run");
  const h = A.renderVList();
  ok("스크롤 칸에 담긴다", h.includes('<div class="vscroll">'));
  ok("★ 다강좌 교차 구역이 있다", h.includes("다강좌 교차 결석"));
  ok("교차 구역이 위에 온다", h.indexOf("다강좌 교차 결석") < h.indexOf("김유신"));
  ok("교차 구역 머리줄에 인원", h.includes("1명 — 두 개 이상 강좌에서 빠졌습니다"));
  ok("김유신이 교차로 잡힌다 (2강좌 · 3일)", h.includes("M000001 · 2강좌 · 3일 · 결석 3건"));
  ok("★ 김유신이 두 구역에 겹쳐 나오지 않는다",
     (h.match(/김유신/g) || []).length === 1, `${(h.match(/김유신/g) || []).length}회`);
  ok("같은 수업 연속 구역은 비어 있다 (연속자가 교차에 흡수됨)", !h.includes("같은 수업 연속 결석"));
  ok("단발 결석은 이 보기에서 빠진다", rowsIn(h) === 3, `${rowsIn(h)}줄`);
  ok("빠진 건수를 화면이 말한다", h.includes("단발 결석 3건은 이 보기에서 빠집니다"));
  ok("회원번호 없는 줄은 사람으로 묶이지 않는다", !h.includes("무번호"));
}
{
  /* 교차는 없고 같은 수업 연속만 있는 경우 — 두 번째 구역이 살아나야 한다 */
  const only = CLS().slice(0, 1);
  only[0].rows = [{ name:"김유신", memberNo:"M000001", hist:["출석","출석","출석","출석","결석","결석"] }];
  const A = build(only);
  A.setView("run");
  const h = A.renderVList();
  ok("교차가 없으면 그 구역을 그리지 않는다", !h.includes("다강좌 교차 결석"));
  ok("같은 수업 연속 구역이 나온다", h.includes("같은 수업 연속 결석"));
  ok("머리줄에 인원", h.includes("1명 — 직전 회차도 빠졌습니다"));
}
{
  /* 단발 결석만 — 빈 상태 문구가 다른 보기로 안내해야 한다 */
  const only = CLS().slice(0, 1);
  only[0].rows = [{ name:"이순신", memberNo:"M000002", hist:["출석","출석","출석","출석","출석","결석"] }];
  const A = build(only);
  A.setView("run");
  const h = A.renderVList();
  ok("연속·교차가 없으면 빈 상태", h.includes("연속·교차 결석이 없습니다"));
  ok("빈 상태가 다른 보기로 안내한다", h.includes("[수업별]·[일간별]에서 보십시오"));
  ok("빈 상태에는 스크롤 칸이 없다", !h.includes("vscroll"));
}

// ── 7. 빈 상태 ─────────────────────────────────────────────────────────────
section("7. 결석이 하나도 없을 때");
{
  const none = CLS();
  none.forEach(c => c.rows.forEach(r => r.hist = ["출석","출석","출석","출석","출석","출석"]));
  const A = build(none);
  for (const v of ["cls", "run", "day"]) {
    A.setView(v);
    const h = A.renderVList();
    ok(`${v}: 빈 상태를 보여 준다`, h.includes("확인이 필요한 결석이 없습니다") || h.includes("연속·교차 결석이 없습니다"));
    ok(`${v}: 스크롤 칸을 그리지 않는다`, !h.includes("vscroll"));
  }
  A.setView("cls");
  ok("빈 상태 문구에 범위가 적힌다", A.renderVList().includes("최근 4회차에 미설명 결석이 없습니다"));
}

// ── 8. 줄 수 상한 ──────────────────────────────────────────────────────────
section("8. 상한 — 자른 사실을 말한다");
{
  const big = [{ id:"cB", name:"큰수업", day:"금", cur:5,
    dates:["1","2","3","4","5","9/12(금)"],
    _iso:["2026-08-08","2026-08-15","2026-08-22","2026-08-29","2026-09-05","2026-09-12"],
    rows:Array.from({ length: 450 }, (_, i) => ({
      name:`사람${i}`, memberNo:`M${String(i).padStart(6, "0")}`,
      hist:["출석","출석","출석","출석","출석","결석"] })) }];
  const A = build(big);
  A.setView("cls");
  const h = A.renderVList();
  ok("상한(400)까지만 그린다", rowsIn(h) === 400, `${rowsIn(h)}줄`);
  ok("★ 자른 사실을 말한다", h.includes("450건 중 400건만 그렸습니다"));
  ok("합계는 실제 건수로 적는다", h.includes("결석 450건"));
}

// ── 9. 개입 조회 날짜 ──────────────────────────────────────────────────────
section("9. ivCurrentDates — 결석이 있는 날짜만 부른다");
{
  const A = build(CLS());
  A.setSpan(4);
  const d = A.ivCurrentDates();
  ok("결석이 있는 날짜 4개만", d.length === 4, `${d.length}개 — ${d.join(",")}`);
  ok("결석이 없는 회차 날짜는 부르지 않는다", !d.includes("2026-08-15"));
  A.setSpan(1);
  ok("범위를 좁히면 부르는 날짜도 줄어든다", A.ivCurrentDates().length === 2,
     `${A.ivCurrentDates().length}개`);

  const none = CLS();
  none.forEach(c => c.rows.forEach(r => r.hist = ["출석","출석","출석","출석","출석","출석"]));
  const B = build(none);
  ok("★ 결석이 0건이면 요청도 0건이다", B.ivCurrentDates().length === 0);
}

// ── 10. 이스케이프 ─────────────────────────────────────────────────────────
section("10. 머리줄 이스케이프");
{
  const evil = CLS().slice(0, 1);
  evil[0].name = '<img src=x onerror="alert(1)">';
  evil[0].rows = [{ name:"이순신", memberNo:"M000002", hist:["출석","출석","출석","출석","출석","결석"] }];
  const A = build(evil);
  A.setView("cls");
  const h = A.renderVList();
  ok("수업 이름에 태그가 있어도 새지 않는다", !h.includes("<img") && h.includes("&lt;img"));
}

// ── 11. 빈 상태 문구가 설명 OFF 에서도 **실제로 보인다** ────────────────────
/*
 * 2026-09-16 신규. 이 파일은 지금까지 **HTML 문자열만** 봤다 — "문자열에 들어 있다" 는
 * 화면에 보인다는 뜻이 아니다. 같은 날 설명(help) ON/OFF 게이트가 들어오면서
 * `.ui-explain{display:none!important}` 이 생겼고, 빈 상태 문구에 그 클래스가 잘못 붙으면
 * 이 파일의 기존 단언은 **전부 초록인 채로** 화면만 텅 비게 된다. 그 구멍을 여기서 막는다.
 *
 * 스텁이 아니라 **정본의 emptyBox 와 정본의 <style> 을 그대로 가져와** JSDOM 에 얹는다.
 * JSDOM 은 레이아웃은 못 재지만 스타일시트 캐스케이드(getComputedStyle)는 실제로 계산한다.
 */
section("11. 빈 상태 문구 — 설명 OFF 에서도 화면에 남는다");
{
  const { createRequire } = await import("node:module");
  const requireJ = createRequire(new URL("../backend-base/package.json", import.meta.url));
  const { JSDOM } = requireJ("jsdom");

  /* 정본의 emptyBox — 스텁과 다르면 이 검사가 헛돈다 */
  const realEmptyBoxSrc = grab("const emptyBox = (what, hint)", "\n");
  ok("★ 정본의 emptyBox 를 그대로 가져왔다", realEmptyBoxSrc.includes('class="empty"'), realEmptyBoxSrc.trim());
  const realEmptyBox = new Function("esc", "return " + realEmptyBoxSrc.replace(/^const emptyBox = /, "").replace(/;\s*$/, ""))(esc);

  /* 정본의 모든 <style> 을 그대로 얹는다 — 문서 순서가 승부를 가르므로 하나도 빼지 않는다 */
  const styles = (html.match(/<style[^>]*>[\s\S]*?<\/style>/g) || []).join("\n");
  ok("정본의 <style> 블록을 모두 실었다 (5개 이상)", (styles.match(/<style/g) || []).length >= 5,
     String((styles.match(/<style/g) || []).length));

  const EMPTIES = [
    ["확인이 필요한 결석이 없습니다", "지난 4회차에 미설명 결석이 없습니다."],
    ["연속·교차 결석이 없습니다", "지난 4회차에 연속·교차 결석이 없습니다."],
    ["찾는 분이 없습니다", "이름이나 회원번호를 다시 확인해 주십시오."],
  ];
  const body = EMPTIES.map(([t, h]) => realEmptyBox(t, `<p class="hint">${esc(h)}</p>`)).join("");
  const dom = new JSDOM(`<!doctype html><html><head>${styles}</head><body><div class="wrap"><div class="cover"><div class="page"><section class="on"><div id="vList">${body}</div></section></div></div></div></body></html>`);
  const W = dom.window, D = W.document;
  const seen = (el) => {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.hasAttribute("hidden")) return false;
      if (W.getComputedStyle(n).display === "none") return false;
    }
    return true;
  };

  for (const [title, hint] of EMPTIES) {
    const b = [...D.querySelectorAll(".empty b")].find(e => e.textContent === title);
    ok(`'${title}' 제목이 그려진다`, !!b);
    if (!b) continue;
    const box = b.closest(".empty");
    const p = box.querySelector("p.hint");
    ok(`★ '${title}' 가 설명 OFF 에서 실제로 보인다`, seen(b), "display=" + W.getComputedStyle(box).display);
    ok(`★ '${hint.slice(0, 14)}…' 안내도 설명 OFF 에서 보인다`, !!p && seen(p),
       p ? "display=" + W.getComputedStyle(p).display : "p 없음");
    ok(`'${title}' 에 .ui-explain 이 붙지 않았다`,
       !box.classList.contains("ui-explain") && (!p || !p.classList.contains("ui-explain")));
  }

  /* 게이트 자체는 살아 있는가 — 이 검사가 "규칙이 아예 없어서" 초록인 것을 막는다 */
  const probe = D.createElement("p");
  probe.className = "ui-explain"; probe.textContent = "설명 줄글 표본";
  D.getElementById("vList").append(probe);
  ok("★ 대조군 — .ui-explain 은 설명 OFF 에서 숨는다(규칙이 실제로 살아 있다)", !seen(probe),
     W.getComputedStyle(probe).display);
  D.body.classList.add("ui-help-on");
  ok("★ 대조군 — 설명 ON 에서는 나타난다", seen(probe), W.getComputedStyle(probe).display);
  D.body.classList.remove("ui-help-on");

  /* 실제로 그려진 목록에도 설명 마킹이 섞이지 않았다 */
  const A = build(CLS());
  A.setSpan(4);
  for (const v of ["cls", "run", "person"]) {
    A.setView(v);
    ok(`${v} 보기의 목록 마크업에 ui-explain 이 섞이지 않았다`, !A.renderVList().includes("ui-explain"));
  }
  const none = CLS();
  none.forEach(c => c.rows.forEach(r => r.hist = ["출석","출석","출석","출석","출석","출석"]));
  const E = build(none);
  ok("★ 빈 상태 마크업에도 ui-explain 이 붙지 않는다", !E.renderVList().includes("ui-explain"),
     E.renderVList().slice(0, 160));
  W.close();
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
