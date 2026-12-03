/*
 * F1(P0) 재검증 — 출석체크 클릭이 실제로 localStorage에 저장되고, 새로고침(재로드) 후에도
 * 유지되는지 실제 브라우저 DOM(jsdom)에서 클릭 이벤트를 재현해 확인한다.
 *
 * 대상: deploy/index.html (프론트 정본 — 사본 없음)
 *   — 두 파일을 함께 보는 유일한 도구다. 179 기준선(verify-screen-transitions)은 정본만 보므로,
 *     이 도구를 버리면 정본↔배포본 동기화 검증이 0이 된다.
 *
 * 2026-09-01 수리 — 검사 항목은 한 줄도 바꾸지 않았다. 죽어 있던 원인은 전부 로더 쪽이었다:
 * JSDOM 을 resources:"usable" 로 열어 외부 MSAL·GSI 를 받으러 가는 바람에 인라인 스크립트가
 * 뒤로 밀렸고, setTimeout(0) 한 틱 뒤에도 win.enter 가 없어 크래시했다. 공통 로더로 교체했다.
 *
 * 실행: cd backend-base && node tools/verify-attendance-save.mjs
 */
import { loadAppDom, click, tick, CANON, DEPLOY, STORE_KEY, rel } from "./lib/load-app.mjs";

/* 프론트 정본은 한 파일뿐이다 — CANON 과 DEPLOY 가 같은 파일을 가리키므로 하나만 돈다. */
const TARGETS = [...new Set([CANON, DEPLOY])];

/* 프론트의 API_BASE 는 호스트가 localhost 일 때만 로컬 워커(:8787)로 갈린다 —
   이 도구가 보던 경로를 그대로 유지하려면 localhost 로 열어야 한다. */
const URL_LOCAL = "http://localhost/";

let failures = 0;
function assert(cond, msg) {
  if (cond) { console.log(`  ✔ ${msg}`); }
  else { console.log(`  ✘ ${msg}`); failures++; }
}

async function verify(file) {
  console.log(`\n=== ${rel(file)} ===`);

  // ── 1단계: 첫 진입 — 저장된 데이터 없음, 관리자로 로그인해 출석부 클릭 ──
  const dom1 = loadAppDom({ file, storage: null, url: URL_LOCAL });
  const { window: win1 } = dom1;
  await tick();
  assert(typeof win1.enter === "function", "enter() 함수가 전역에 노출됨");

  win1.enter({ kind: "staff", name: "QA검증", role: "adm" });
  await tick();

  const cell1 = win1.document.querySelector(".cell");
  assert(!!cell1, "출석부 셀(.cell) 버튼이 렌더링됨");
  if (!cell1) { dom1.window.close(); return; }

  /* 시작값을 하드코딩하지 않는다 — 데모 데이터가 바뀌면 첫 셀의 초기 상태도 바뀐다.
     클릭 전 상태를 읽어 다음 상태를 상대적으로 계산한다. */
  const before = cell1.dataset.s || "";
  click(win1, cell1);
  await tick();

  const afterAttr = win1.document.querySelector(
    `.cell[data-i="${cell1.dataset.i}"][data-j="${cell1.dataset.j}"]`
  );
  const STATES = ["", "출석", "결석", "공결"];
  const expectedAfterClick = STATES[(STATES.indexOf(before) + 1) % STATES.length];
  assert(afterAttr.dataset.s === expectedAfterClick,
    `클릭 1회 후 화면 상태가 "${before || "미체크"}" → "${expectedAfterClick || "미체크"}" 로 바뀜`);

  const raw1 = win1.localStorage.getItem(STORE_KEY);
  assert(!!raw1, "클릭 직후 localStorage에 저장 키가 생성됨 (별도 '저장' 버튼 없이 즉시 저장)");

  let saved1;
  try { saved1 = JSON.parse(raw1); } catch { saved1 = null; }
  assert(!!saved1 && Array.isArray(saved1.classes), "저장된 값이 유효한 JSON이고 classes 배열을 포함함");

  const i = +cell1.dataset.i, j = +cell1.dataset.j;
  const savedCls0 = saved1?.classes?.[0];
  const savedState = savedCls0?.rows?.[i]?.hist?.[j];
  assert(Array.isArray(savedCls0?.rows) && savedCls0.rows.length > 0,
    "저장된 classes[0]에 rows(참여자·출결 배열)가 실제로 포함됨 — 기존에는 여기서 rows가 통째로 빠졌었음(F1 원인)");
  assert(savedState === expectedAfterClick,
    `저장된 값 자체가 클릭한 상태("${expectedAfterClick || "미체크"}")와 일치함`);

  dom1.window.close();

  // ── 2단계: "새로고침" 재현 — 같은 localStorage 상태로 문서를 완전히 새로 띄운다 ──
  const dom2 = loadAppDom({ file, storage: saved1, url: URL_LOCAL });
  const { window: win2 } = dom2;
  await tick();
  win2.enter({ kind: "staff", name: "QA검증", role: "adm" });
  await tick();

  const cellAfterReload = win2.document.querySelector(`.cell[data-i="${i}"][data-j="${j}"]`);
  assert(!!cellAfterReload, "새로고침 후에도 같은 좌표의 셀이 렌더링됨");
  assert(cellAfterReload?.dataset.s === expectedAfterClick,
    `★ 새로고침 후에도 출석체크 상태가 유지됨 — "${expectedAfterClick || "미체크"}" (F1 핵심 재현 지점)`);

  // ── 3단계: 회귀 확인 — 다른 저장 경로(수업 관리 저장)가 방금 찍은 출결을 지우지 않는지 ──
  const clsSaveBtn = win2.document.getElementById("clsSave");
  if (clsSaveBtn) {
    click(win2, clsSaveBtn);
    await tick();
    const raw2 = win2.localStorage.getItem(STORE_KEY);
    const saved2 = JSON.parse(raw2);
    const stateAfterClsSave = saved2?.classes?.[0]?.rows?.[i]?.hist?.[j];
    assert(stateAfterClsSave === expectedAfterClick,
      "관리자 '수업 저장' 버튼을 눌러도 방금 찍은 출결이 지워지지 않음 (rows 보존 회귀 확인)");
  } else {
    console.log("  … clsSave 버튼 없음(관리자 렌더 조건 미충족) — 이 단계 스킵");
  }

  // ── 4단계: 연속 3회 클릭 — 멱등/누적 동작 확인 (미체크→출석→결석→공결→미체크) ──
  const cyc = win2.document.querySelector(`.cell[data-i="${i}"][data-j="${j}"]`);
  let s = cyc.dataset.s;
  for (let n = 0; n < 3; n++) {
    click(win2, win2.document.querySelector(`.cell[data-i="${i}"][data-j="${j}"]`));
    await tick();
    const next = win2.document.querySelector(`.cell[data-i="${i}"][data-j="${j}"]`);
    const expect = STATES[(STATES.indexOf(s) + 1) % STATES.length];
    assert(next.dataset.s === expect, `연속 클릭 ${n + 1}/3 — "${s || "미체크"}" → "${expect || "미체크"}"`);
    s = next.dataset.s;
  }
  const rawFinal = JSON.parse(win2.localStorage.getItem(STORE_KEY));
  assert(rawFinal.classes[0].rows[i].hist[j] === s, "연속 클릭 후 최종 상태도 저장값과 일치");

  dom2.window.close();
}

for (const f of TARGETS) {
  await verify(f);
}

console.log(`\n${failures === 0 ? "전체 통과" : `${failures}건 실패`} — ${TARGETS.length}개 파일 검증`);
process.exit(failures === 0 ? 0 : 1);
