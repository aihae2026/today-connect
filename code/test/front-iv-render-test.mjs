/*
 * 프론트 개입 렌더 계약 테스트 — 2026-09-08 신규.
 *
 * deploy/index.html 은 단일 HTML 이라 import 할 수 없다. 그래서 이 테스트는 **실행 시점에**
 * 그 파일에서 개입 렌더 함수 네 개(hhmmKst · ivButtons · ivRecLine · ivRow)를 잘라 내
 * 최소 스텁 위에서 돌린다. 복사본을 두지 않는 이유는 그것이 곧 낡기 때문이다 —
 * 정본을 고치면 이 테스트가 다음 실행에서 새 코드를 본다.
 *
 * 여기서 지키려는 것:
 *   · pill 이 빨강 → 노랑(확인완료)으로 바뀌는 조건 = "개입이 하나라도 있다" (두 번 전화 방지)
 *   · 회원번호·회차 날짜·권한이 없으면 버튼을 **그리지 않는다** (누르면 404 인 버튼을 안 만든다)
 *   · 기록 줄에 직원 이메일 도메인이 보이지 않고, 이름은 이스케이프된다
 *   · 저장 중인 줄에는 [취소]가 없고 잠금이 화면에 보인다
 *
 * 실행: cd todaysconnection-pwa && node test/front-iv-render-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, "../deploy/index.html"), "utf8");

/* 정본에서 함수 덩어리를 잘라 낸다. 표지 문자열이 바뀌면 여기서 곧바로 죽는다 —
   조용히 옛 코드를 검사하는 것보다 낫다. */
function grab(startMark, endMark) {
  const i = html.indexOf(startMark);
  if (i < 0) throw new Error(`정본에서 못 찾음: ${startMark}`);
  const j = html.indexOf(endMark, i);
  if (j < 0) throw new Error(`끝 표지를 못 찾음: ${endMark}`);
  return html.slice(i, j);
}
const src =
  grab("function hhmmKst(iso){", "/* 지금 t2·t3 가 보고 있는") + "\n" +
  grab("function ivButtons(key, memberNo, date){", "/* t3 사람 카드 —");

// ── 스텁: 정본의 같은 이름·같은 동작만 최소로 ────────────────────────────
const esc = (s) => String(s).replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));
const ATT_SAVING = new Set();
const IV = new Map();
const ivKey = (c, m, d) => `${c}|${m}|${d}`;
const IV_MAIN = ["문자회신", "유선연락", "대면"];
const IV_MORE = ["보류", "메모", "이상없음"];
const IV_REASONS = ["건강", "입원", "가족", "이동", "우울·고립", "참여곤란"];
const IV_ALIAS = { "연락함": "유선연락", "대면함": "대면" };
const ivLabel = (a) => IV_ALIAS[a] || a;
const IV_PANEL_OPEN = new Set();
const IV_PICK = new Map();
/* 메모는 정본에서 localStorage 를 직접 읽는다. 여기서는 그 자리만 흉내 낸다 —
   지키려는 것은 "메모가 서버 본문에 실리지 않는다" 가 아니라(그건 워커 시험) 화면 표시다. */
let MEMOS = {};
const ivMemoGet = (key) => MEMOS[key] || "";
const IV_OPEN = new Set();
let ALLOW = true;
const canIntervene = () => ALLOW;

const make = new Function(
  "esc", "ATT_SAVING", "IV", "ivKey", "IV_MAIN", "IV_MORE", "IV_OPEN", "canIntervene",
  "IV_REASONS", "IV_ALIAS", "ivLabel", "IV_PANEL_OPEN", "IV_PICK", "ivMemoGet",
  src + "\nreturn { ivButtons, ivPanel, ivRecLine, ivRow, hhmmKst };",
);
const { ivButtons, ivPanel, ivRecLine, ivRow, hhmmKst } =
  make(esc, ATT_SAVING, IV, ivKey, IV_MAIN, IV_MORE, IV_OPEN, canIntervene,
       IV_REASONS, IV_ALIAS, ivLabel, IV_PANEL_OPEN, IV_PICK, ivMemoGet);

let pass = 0, fail = 0;
const ok = (l, c, d = "") => {
  if (c) { pass++; console.log("  ✓ " + l); }
  else { fail++; console.log("  ✗ " + l + (d ? "  → " + d : "")); }
};
const section = (t) => console.log("\n▌" + t);

section("1. 시각 표기 — 브라우저 시간대에 기대지 않는다");
ok("UTC ISO → 한국 HH:MM", hhmmKst("2026-09-08T01:32:00.000Z") === "10:32", hhmmKst("2026-09-08T01:32:00.000Z"));
ok("자정을 넘겨도 맞다", hhmmKst("2026-09-08T16:00:00.000Z") === "01:00", hhmmKst("2026-09-08T16:00:00.000Z"));
ok("빈 값·이상한 값은 빈 문자열", hhmmKst("") === "" && hhmmKst(undefined) === "" && hhmmKst("어제") === "");

section("2. 버튼 — 누르면 되는 것만 그린다");
const KEY = "c1|M001|2026-09-04";
let b = ivButtons(KEY, "M001", "2026-09-04");
ok("여섯 조치가 모두 있다(서버 VALID_ACTION 과 같은 여섯)",
   IV_MAIN.concat(IV_MORE).every((a) => b.includes(`data-iv-act="${a}"`)), b);
ok("조치는 정확히 여섯 개다 — 화면에만 더하면 그 버튼은 400 을 받는다",
   (b.match(/data-iv-act=/g) || []).length === 6, b);
ok("[더보기▾] 안의 셋은 처음에 접혀 있다", /class="ivmore" hidden/.test(b), b);
ok("잠금이 없으면 disabled 도 없다", !b.includes("disabled"));
ATT_SAVING.add("iv|" + KEY);
ok("저장 중이면 그 줄의 버튼 전부 disabled — 조치 6 + [더보기▾] + [사유▾]",
   (ivButtons(KEY, "M001", "2026-09-04").match(/disabled/g) || []).length === 8,
   String((ivButtons(KEY, "M001", "2026-09-04").match(/disabled/g) || []).length));
ATT_SAVING.clear();
IV_OPEN.add(KEY);
ok("[더보기▾] 를 펼치면 hidden 이 빠진다", !/ivmore" hidden/.test(ivButtons(KEY, "M001", "2026-09-04")));
IV_OPEN.clear();
ok("회원번호가 없으면 버튼을 안 그린다(서버에 없는 회원)", ivButtons("", "", "2026-09-04") === "");
ok("회차 날짜가 없으면 버튼을 안 그린다", ivButtons("c1|M001|", "M001", "") === "");
ALLOW = false;
ok("권한(관리자·서버연결)이 없으면 버튼을 안 그린다", ivButtons(KEY, "M001", "2026-09-04") === "");
ALLOW = true;

section("3. 기록 줄 — 남는 것은 종류·시각·사람뿐");
let line = ivRecLine(KEY, { id: 7, action: "유선연락", recordedBy: "adm@sample.or.kr", recordedAt: "2026-09-08T01:32:00.000Z" });
ok("조치·시각·사람이 한 줄에", /유선연락/.test(line) && /10:32/.test(line) && /adm/.test(line), line);
ok("직원 이메일 도메인은 보이지 않는다", !/sample\.or\.kr/.test(line), line);
ok("[취소] 버튼이 붙는다", /data-iv-undo="7"/.test(line), line);
const pend = ivRecLine(KEY, { id: 0, action: "보류", recordedBy: "adm@sample.or.kr", recordedAt: new Date().toISOString(), _pending: true });
ok("아직 저장 중인 줄에는 [취소]가 없다", !/data-iv-undo/.test(pend), pend);
ok("저장 중임을 글자로 말한다", /저장 중/.test(pend), pend);

section("4. 결석 한 줄 — pill 색이 두 번 전화를 막는다");
const v = { nm: "가나다", memberNo: "M001", classId: "c1", date: "2026-09-04", meta: "노래교실 9/4(금) 결석", run: false };
/* ★ 현장 용어로 적는다 — V1·V2 같은 내부 규칙 번호는 화면에 내보내지 않는다.
   되돌아오면 test/ux-persona-harness.mjs 의 C2-pill-code 가 다시 잡는다. */
ok("개입이 없으면 빨강 [확인 필요]", /pill r">확인 필요/.test(ivRow(v)), ivRow(v));
ok("연속결석이면 [연속 결석]", /pill r">연속 결석/.test(ivRow({ ...v, run: true })));
ok("화면에 V 번호를 쓰지 않는다", !/V[0-3]/.test(ivRow(v)) && !/V[0-3]/.test(ivRow({ ...v, run: true })));
IV.set(ivKey("c1", "M001", "2026-09-04"), [{ id: 7, action: "유선연락", recordedBy: "a@b.c", recordedAt: "2026-09-08T01:32:00.000Z" }]);
ok("개입이 하나라도 있으면 노랑 확인완료", /pill y">확인완료/.test(ivRow(v)), ivRow(v));
ok("기록 줄이 함께 보인다", /ivrec/.test(ivRow(v)) && /유선연락/.test(ivRow(v)));
ok("버튼은 그대로 남는다 — 추가 조치를 막지 않는다", /data-iv-act="대면"/.test(ivRow(v)));
IV.set(ivKey("c1", "M001", "2026-09-04"), [
  { id: 7, action: "유선연락", recordedBy: "a@b.c", recordedAt: "2026-09-08T01:32:00.000Z" },
  { id: 8, action: "대면", recordedBy: "a@b.c", recordedAt: "2026-09-08T02:10:00.000Z" }]);
ok("한 결석의 여러 조치가 각각 한 줄", (ivRow(v).match(/class="ivrec/g) || []).length === 2);
IV.clear();
ok("회원번호 없는 데모 행은 버튼 없이 그려진다",
   !/data-iv-act/.test(ivRow({ ...v, memberNo: "" })) && /가나다/.test(ivRow({ ...v, memberNo: "" })));
ok("이름에 태그가 있어도 새지 않는다", /&lt;b&gt;/.test(ivRow({ ...v, nm: "<b>x</b>" })), ivRow({ ...v, nm: "<b>x</b>" }));

section("5. 사유 — 코드만, 등급처럼 보이지 않게");
{
  const K = ivKey("c1", "M001", "2026-09-04");
  IV_PICK.clear(); IV_PANEL_OPEN.clear(); MEMOS = {};
  let p = ivPanel(K, "M001", "2026-09-04");
  ok("패널은 기본으로 접혀 있다", /class="ivpanel" hidden/.test(p), p.slice(0, 60));
  ok("여섯 관점이 모두 그려진다", IV_REASONS.every(r => p.includes(`data-iv-reason="${r}"`)));
  ok("★ 기본값은 아무것도 안 골라진 상태다(D19 방어③)", !/aria-pressed="true"/.test(p));
  ok('★ "기타" 는 없다', !/기타/.test(p));
  ok("메모 칸이 '이 브라우저에만' 이라고 말한다", /이 브라우저에만/.test(p) && /data-iv-memo/.test(p));
  ok("메모 칸에 서버로 가지 않는다고 적혀 있다", /서버로 가지 않습니다/.test(p));
  ok("메모는 200자로 잠긴다", /maxlength="200"/.test(p));

  IV_PANEL_OPEN.add(K);
  IV_PICK.set(K, new Set(["건강", "이동"]));
  p = ivPanel(K, "M001", "2026-09-04");
  ok("펼치면 hidden 이 사라진다", !/ivpanel" hidden/.test(p));
  ok("고른 칩만 눌린 상태다", (p.match(/aria-pressed="true"/g) || []).length === 2);
  const btns = ivButtons(K, "M001", "2026-09-04");
  ok("★ 버튼에 고른 개수가 보인다 — 접어 두면 잊는다", /사유 2▾/.test(btns), btns);
  ok("패널 토글이 열린 상태를 알린다", /data-iv-panel="[^"]*" aria-expanded="true"/.test(btns)
     || /aria-expanded="true"/.test(btns), btns);

  IV_PICK.clear(); IV_PANEL_OPEN.clear();
  ok("고른 것이 없으면 버튼에 숫자를 붙이지 않는다", /사유▾/.test(ivButtons(K, "M001", "2026-09-04")));

  let l = ivRecLine(K, { id: 9, action: "유선연락", reasons: ["건강", "가족"],
                         recordedBy: "a@b.c", recordedAt: "2026-09-08T01:32:00.000Z" });
  ok("저장된 사유가 기록 줄에 보인다", /건강/.test(l) && /가족/.test(l), l);
  ok("★ 사유는 중립 pill(.n) 이다 — 빨강·노랑이면 등급처럼 읽힌다",
     /class="pill n">건강</.test(l) && !/pill r">건강/.test(l), l);
  l = ivRecLine(K, { id: 9, action: "유선연락", recordedBy: "a@b.c", recordedAt: "2026-09-08T01:32:00.000Z" });
  ok("사유가 없으면 pill 을 그리지 않는다", !/ivrsn/.test(l));
}

section("6. 옛 어휘 — 개명 전 값도 읽히게 보여 준다");
{
  const K = ivKey("c1", "M001", "2026-09-04");
  ok("연락함 은 유선연락 으로 보인다",
     /유선연락/.test(ivRecLine(K, { id: 1, action: "연락함", recordedAt: "2026-09-08T01:32:00.000Z" })));
  ok("대면함 은 대면 으로 보인다",
     /대면/.test(ivRecLine(K, { id: 1, action: "대면함", recordedAt: "2026-09-08T01:32:00.000Z" })));
  ok("어휘에서 사라진 값은 있는 그대로 보여 준다(지어내지 않는다)",
     /가족연락/.test(ivRecLine(K, { id: 1, action: "가족연락", recordedAt: "2026-09-08T01:32:00.000Z" })));
}

section("7. 메모 — 화면에만, 한 번만");
{
  const K = ivKey("c1", "M001", "2026-09-04");
  MEMOS = { [K]: "허리가 아파 못 오셨다고" };
  const first = ivRecLine(K, { id: 1, action: "유선연락", recordedAt: "2026-09-08T01:32:00.000Z", _first: true });
  const second = ivRecLine(K, { id: 2, action: "대면", recordedAt: "2026-09-08T02:00:00.000Z" });
  ok("첫 줄에 메모가 붙는다", /허리가 아파/.test(first), first);
  ok("★ 둘째 줄에는 반복하지 않는다", !/허리가 아파/.test(second));
  ok("메모 옆에 '이 브라우저에만' 이 붙는다", /이 브라우저에만/.test(first));
  const pending = ivRecLine(K, { id: 0, action: "유선연락", _pending: true, _first: true });
  ok("저장 중인 줄에는 메모를 붙이지 않는다", !/허리가 아파/.test(pending));
  MEMOS = {};
  ok("메모가 없으면 아무것도 안 붙는다",
     !/📝/.test(ivRecLine(K, { id: 1, action: "유선연락", recordedAt: "2026-09-08T01:32:00.000Z", _first: true })));
  MEMOS = { [K]: '<img src=x onerror="alert(1)">' };
  ok("메모에 태그가 있어도 새지 않는다",
     !/<img/.test(ivRecLine(K, { id: 1, action: "유선연락", recordedAt: "2026-09-08T01:32:00.000Z", _first: true })));
  MEMOS = {};
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══\n`);
process.exit(fail ? 1 : 0);
