/*
 * 화면 표시 회귀 테스트 (jsdom 실클릭 재현) — 2026-08-27 작성 / 2026-09-01 재작성
 *
 * 이 도구가 지키는 것 (다른 도구가 보지 않는 것만 남겼다):
 *  1) 출석부 열 제목이 "N회"가 아니라 실제 날짜(요일 포함)로 나오는지
 *  2) 카드를 눌러 연 코드 입력창에서 수업 선택 드롭다운이 숨겨지고, 안내문에 그 수업명이 들어가는지
 *  3) 강사·담당이 sheet-head 에서 서로 다른 span 으로 렌더링되고, 요일·시간 줄에 강사가 섞이지 않는지
 *  4) 기관 주소(slug)가 SSO 왕복을 건너오는 장치가 그대로 있는지            (2026-09-02 추가, 소스 검사)
 *  5) 네이버 로그인 실패 사유를 버리지 않고 사용자에게 보여 주는지          (2026-09-02 추가, 소스 검사)
 *  6) 개발자 기관 등록에서 접속주소(slug)를 함께 부여할 수 있는지           (2026-09-02 추가, 소스 검사)
 *  (7) 정본↔배포본 바이트 대조는 폐기 — 사본(proto-v2)이 없어져 갈라질 대상이 없다
 *
 * ── 2026-09-02 추가: 왜 4~7 은 DOM 이 아니라 "소스 글자"로 보는가 ───────────
 * 4)5) 는 전체 페이지 이동(SSO 왕복)과 네이버가 돌려주는 쿼리가 있어야 재현된다. JSDOM 으로
 * 그 왕복을 흉내 내려면 location 을 갈아끼우고 sessionStorage 를 손으로 심어야 하는데, 그러면
 * "우리가 만든 가짜 상황"만 검사하게 되고 정작 지키려는 것(코드에서 그 장치가 사라지지 않았는가)은
 * 못 본다. 그래서 소스에서 그 장치의 최소 단위를 직접 확인한다.
 * 6) 은 아직 화면에 못 그리는 개발자 모드(로그인 필요)라 소스로 본다.
 * ─────────────────────────────────────────────────────────────────────────
 *
 * ── 2026-09-01 재작성: 무엇을 왜 버렸나 ──────────────────────────────────────
 * 이 도구는 `resources:"usable"` + setTimeout(0) 로 JSDOM 을 열어 win.enter 가 아직 없는
 * 상태에서 크래시하고 있었다(공통 로더로 교체). 로더를 고치고 나니 검사 항목 쪽에도 낡은 것이
 * 섞여 있어 아래를 덜어냈다.
 *
 *  · [삭제] #btnUser 클릭 → SSO 게이트 → #gateOk 로 로그인
 *      이유: id="btnUser"·"btnAdm" 은 HTML 에 0건이다. 로그인 진입은 #askBtn → openStaffGate()
 *      → 전체화면 #staffGatePage 로 바뀌었고, #gate 는 이제 로그인이 아니라 강사 6자리 코드
 *      전용 모달이다. 검사하던 화면 자체가 없어졌다.
 *      (강사는 로그인하지 않는다 — PM 확정 사항. 그래서 2)는 로그인 없이 카드만 누르는
 *       현재 흐름으로 다시 썼다.)
 *
 *  · [삭제] [data-out] 버튼이 정확히 1개인지
 *      이유: 기대값이 틀렸다. 강사 세션(kind:"tch")의 상단 버튼은 renderSession 에서
 *      data-out 이 아니라 data-endclass("수업 종료 · 출석체크 제출")로 그려져 실제로는 0개다.
 *      강사 상단 버튼은 verify-screen-transitions §25 가 [data-endclass] 로 이미 본다.
 *
 *  · [삭제] connectWrap 이 비로그인 때 보이고 / 로그인 중 숨겨지고 / 로그아웃 후 복귀
 *      이유: 중복. verify-screen-transitions 가 모든 전환 경로(§1·§2·§3·§4·§9·§25)에서
 *      같은 것을 본다.
 *
 *  · [삭제] pickClassHint 표시 · .tcard[data-open] 카드 존재 · 카드 클릭 시 게이트 열림
 *      이유: 중복. verify-screen-transitions §5·§6·§25 가 같은 것을 본다.
 *      (아래 2)에서는 gateClassWrap·gateDesc 를 보기 위한 준비 단계로만 쓴다.)
 *
 *  · [삭제] 코드 제출 → 게이트 닫힘 → 출석부 진입
 *      이유: 중복이자 낡음. verify-screen-transitions §7(오프라인)·§25(서버)가 양쪽 경로를
 *      60~150ms 기다려 확인한다. 게다가 여기서 쓰던 win.issueCode(classId, "") 는 이제
 *      (classId, exp, code) 를 받고 {ok:true, code:"…"} 객체를 돌려주므로, 반환값을 그대로
 *      입력칸에 넣으면 "[object Object]" 가 들어간다.
 * ─────────────────────────────────────────────────────────────────────────
 *
 * 대상은 정본과 배포본 두 파일이다 — 배포본이 정본에서 뒤처지면 여기서도 잡힌다.
 * 실행: cd backend-base && node tools/verify-ui-changes.mjs
 */
import { readFileSync } from "node:fs";
import { loadAppDom, click, tick, CANON, DEPLOY, rel } from "./lib/load-app.mjs";

const TARGETS = [CANON, DEPLOY];
const URL_LOCAL = "http://localhost/";

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log(`  ✔ ${msg}`);
  else { console.log(`  ✘ ${msg}`); failures++; }
}

async function verify(file) {
  console.log(`\n=== ${rel(file)} ===`);

  // ── 1) 출석부 열 제목이 날짜인지 · 3) 강사/담당 분리 (둘 다 관리자 화면) ──
  const domA = loadAppDom({ file, url: URL_LOCAL });
  const w = domA.window;
  await tick();
  w.enter({ kind: "staff", name: "QA검증", role: "adm" });
  await tick();

  const headers = [...w.document.querySelectorAll(".sheet th")].slice(1).map((th) => th.textContent.trim());
  assert(headers.length === 6, `열 헤더 6개 렌더링됨 (실제 ${headers.length}개)`);
  const dateLike = /^\d{1,2}\/\d{1,2}\([일월화수목금토]\)/;
  assert(headers.every((h) => dateLike.test(h)), `모든 열 헤더가 날짜 형식임 — ${JSON.stringify(headers)}`);
  assert(headers.every((h) => !/\d회/.test(h)), `"N회" 표기가 남아있지 않음`);

  /* 관리자 표의 행 번호를 하드코딩(data-i="0")하지 않는다 — 지금 출석부에 떠 있는 수업(CUR)이
     표의 첫 줄이라는 보장이 없다. 화면에 보이는 수업명으로 그 줄을 찾는다. */
  const curName = w.document.querySelector(".sheet-head b").textContent.trim();
  const nameInputs = [...w.document.querySelectorAll('.cf[data-k="name"]')];
  const rowIdx = nameInputs.findIndex((el) => el.value === curName);
  assert(rowIdx >= 0, `현재 표시 중인 수업("${curName}")을 관리자 표에서 찾음(행 ${rowIdx})`);

  const tchInput = w.document.querySelector(`.cf[data-i="${rowIdx}"][data-k="tch"]`);
  const mgrInput = w.document.querySelector(`.cf[data-i="${rowIdx}"][data-k="mgr"]`);
  assert(!!tchInput && !!mgrInput, "관리자 '수업 관리' 표에 강사·담당 입력칸이 각각 존재함");
  tchInput.value = "김강사";
  tchInput.dispatchEvent(new w.Event("input", { bubbles: true }));
  mgrInput.value = "이과장";
  mgrInput.dispatchEvent(new w.Event("input", { bubbles: true }));
  w.renderAll();
  await tick();

  const spans = [...w.document.querySelectorAll(".sheet-head span")].map((s) => s.textContent.trim());
  const tchSpan = spans.find((s) => s.startsWith("강사 "));
  const mgrSpan = spans.find((s) => s.startsWith("담당 "));
  assert(tchSpan === "강사 김강사", `강사가 별도 span으로 렌더링됨 — "${tchSpan}"`);
  assert(mgrSpan === "담당 이과장", `담당이 별도 span으로 렌더링됨 — "${mgrSpan}"`);
  assert(tchSpan !== mgrSpan, "강사·담당이 같은 칸이 아니라 서로 다른 두 개의 span임");
  const scheduleSpan = spans.find((s) => s.startsWith("매주"));
  assert(!!scheduleSpan && !scheduleSpan.includes("강사"),
    `요일·시간 줄에는 더 이상 강사 이름이 섞여 있지 않음 — "${scheduleSpan}"`);

  domA.window.close();

  // ── 2) 카드 클릭 → 코드 입력창: 드롭다운 없음 · 어느 수업인지 문구로 알려줌 ──
  /* 강사는 로그인하지 않는다(PM 확정) — 첫 화면에서 곧바로 카드를 누르는 흐름 그대로 재현한다.
     새 DOM 으로 여는 이유: 위에서 관리자로 들어갔다 나오면 CUR·세션이 남아 조건이 달라진다. */
  const domB = loadAppDom({ file, url: URL_LOCAL });
  const w2 = domB.window;
  await tick();

  const card = w2.document.querySelector("#todayCards [data-open]");
  assert(!!card, "오늘의 수업 카드가 최소 1개 렌더링됨(오늘 요일에 열리는 수업 존재)");
  if (card) {
    const className = card.querySelector("b").textContent.trim();
    click(w2, card);
    await tick();

    assert(w2.document.getElementById("gate").classList.contains("on"),
      "카드 클릭 → 코드 입력 게이트가 열림");
    assert(w2.document.getElementById("gateClassWrap").hidden === true,
      "★ 수업 선택 드롭다운(gateClassWrap)이 숨겨져 있음 — 드롭다운 제거 확인");
    assert(w2.document.getElementById("gateDesc").textContent.includes(className),
      `★ 안내 문구에 클릭한 수업명("${className}")이 포함됨 — 어느 수업인지 명확`);
  }

  domB.window.close();
}

/* ─────────────────────────────────────────────────────────────────────────
   소스 글자 검사용 도우미

   검사를 파일 전체에 거는 대신 "그 장치가 살아야 할 구역"으로 먼저 잘라 낸다.
   왜 — 예를 들어 history.replaceState 는 이 페이지에 여러 군데 있다(네이버 콜백도 쓴다).
   파일 전체에 걸면 INST_SLUG 쪽 복원이 통째로 사라져도 남의 것에 걸려 조용히 통과한다.
   ───────────────────────────────────────────────────────────────────────── */
function blockOf(src, startRe, endRe) {
  const s = src.search(startRe);
  if (s < 0) return "";
  const rest = src.slice(s);
  const e = rest.search(endRe);
  return e < 0 ? rest : rest.slice(0, e);
}

async function verifySource(file) {
  const src = readFileSync(file, "utf8");

  // ── 4) 기관 주소(slug)가 SSO 왕복에서 살아남는 장치 ──────────────────────
  /* 무슨 일이 있었나(2026-09-02) — SSO 콜백 주소는 경로 없이 location.origin 으로만 등록돼
     있다. 그래서 /yh 로 들어가 네이버 로그인을 마치고 돌아오면 주소가 루트로 떨어져 INST_SLUG
     가 null 이 되고, **인증은 끝났는데** 강사 코드 칸이 "기관 주소가 필요합니다" 로 막혔다.
     지금은 기관 주소로 들어온 순간 sessionStorage 에 적어 두었다가, 제공자에서 돌아온
     요청일 때만 되살린다. 아래는 그 장치의 최소 부품들이다 — 하나라도 빠지면 같은 증상이
     조용히 되돌아온다(콘솔에 아무것도 안 찍힌다). */
  const slugBlock = blockOf(src, /const\s+INST_SLUG_KEY\s*=/, /const\s+NEED_SLUG_MSG\b/);
  assert(slugBlock.length > 0, "INST_SLUG 구역(INST_SLUG_KEY ~ NEED_SLUG_MSG)을 소스에서 찾음");

  assert(/const\s+INST_SLUG_KEY\s*=\s*["']todaysconnection\.instSlug["']/.test(slugBlock),
    `INST_SLUG_KEY 가 "todaysconnection.instSlug" 값으로 있음 — 키가 바뀌면 왕복 전후가 서로 다른 칸을 본다`);

  assert(/sessionStorage\.setItem\(\s*INST_SLUG_KEY\s*,/.test(slugBlock),
    "기관 주소로 들어오면 sessionStorage 에 적어 둠 — 안 적으면 돌아왔을 때 되살릴 값이 없다");

  /* 이 검사가 이 도구에서 가장 중요하다. `code|state|error` 검사가 사라져도 화면은 멀쩡히
     돌아가므로 아무도 눈치채지 못한 채, 루트로 일부러 들어온 사람이 지난번 기관으로 끌려간다.
     정규식 리터럴 안에 세 낱말이 다 있고 그것을 location.search 에 물어보는지까지 본다
     (낱말 하나만 보면 순서만 바꿔도 통과해 버리고, 통째로 못박으면 공백 하나에 깨진다). */
  const SSO_GUARD_RE = /\/(?=[^/\n]*code)(?=[^/\n]*state)(?=[^/\n]*error)[^/\n]+\/\s*\.test\(\s*location\.search\s*\)/;
  assert(SSO_GUARD_RE.test(slugBlock),
    "★ 기관 주소 복원은 SSO 콜백일 때만 — code/state/error 검사가 빠지면 루트 접속자가 지난 기관으로 끌려간다");

  /* 검사가 있어도 복원 뒤에 있으면 아무 의미가 없다 — 순서까지 못박는다. */
  const guardAt = slugBlock.search(SSO_GUARD_RE);
  const restoreAt = slugBlock.search(/sessionStorage\.getItem\(\s*INST_SLUG_KEY/);
  assert(guardAt >= 0 && restoreAt >= 0 && guardAt < restoreAt,
    "SSO 콜백 검사가 sessionStorage 읽기보다 앞에 있음 — 순서가 뒤집히면 검사해도 이미 되살린 뒤다");

  /* 주소창을 안 되돌리면 이 화면에서 새로고침하거나 주소를 복사하는 순간 다시 루트가 되어
     같은 증상이 재발한다(그때는 sessionStorage 도 이미 쓴 뒤라 더 찾기 어렵다). */
  assert(/history\.replaceState\([^;]*?["']\/["']\s*\+/.test(slugBlock),
    "복원할 때 history.replaceState 로 주소창도 기관 주소로 되돌림 — 안 되돌리면 새로고침에서 재발한다");

  /* 사생활 보호 모드에서는 sessionStorage 접근 자체가 던진다. 여기서 던지면 페이지 맨 위
     초기화가 통째로 멈춰 화면이 백지가 된다 — 반드시 삼키고 지나가야 한다. */
  assert(/try\s*\{[^{}]*sessionStorage\.setItem\(\s*INST_SLUG_KEY[^{}]*\}\s*catch/.test(slugBlock)
      && /try\s*\{[^{}]*sessionStorage\.getItem\(\s*INST_SLUG_KEY[^{}]*\}\s*catch/.test(slugBlock),
    "sessionStorage 읽기·쓰기가 모두 try/catch 안에 있음 — 사생활 보호 모드에서 던지면 화면이 백지가 된다");

  // ── 5) 네이버 로그인 실패 사유를 버리지 않는다 ──────────────────────────
  /* 무슨 일이 있었나(2026-09-02) — 실패하면 "취소되었거나 실패했습니다" 한 줄만 띄우고 네이버가
     보낸 사유를 버렸다. 앱이 개발중 상태라 멤버로 등록되지 않은 아이디가 막힌 것인지, 사용자가
     그냥 취소한 것인지 구분할 길이 없어 현장에서 원인을 못 찾았다. */
  const naverBlock = blockOf(src, /function\s+handleNaverReturn\s*\(/, /\n\}/);
  assert(naverBlock.length > 0, "handleNaverReturn 구역을 소스에서 찾음");

  const descVar = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*qs\.get\(\s*["']error_description["']\s*\)/.exec(naverBlock);
  assert(!!descVar,
    "네이버가 준 error_description 을 읽음 — 안 읽으면 '취소'와 '미등록 아이디'를 구분할 수 없다");

  /* 읽기만 하고 콘솔에만 남기면 현장(교실 태블릿)에서는 볼 수 없다 — 사용자에게 뜨는지까지 본다. */
  const shownToUser = !!descVar && [...naverBlock.matchAll(/alert\(/g)]
    .some((m) => new RegExp(`\\b${descVar[1]}\\b`).test(naverBlock.slice(m.index, m.index + 400)));
  assert(shownToUser,
    "읽은 error_description 을 alert 로 사용자에게 보여 줌 — 콘솔에만 남기면 현장에서 못 본다");

  /* state 불일치는 여전히 중단하는 것이 맞다(위조 방어). 다만 아무 말도 하지 않으면
     "인증은 됐는데 화면이 안 열린다" 로만 보인다 — 조용한 실패가 가장 비쌌다. */
  const mmAt = naverBlock.search(/state\s*!==/);
  const mmBranch = mmAt < 0 ? "" : naverBlock.slice(mmAt).split(/\breturn\b/)[0];
  assert(mmAt >= 0 && /console\.error\(/.test(mmBranch) && /alert\(/.test(mmBranch),
    "state 불일치 때 console.error 로 끝내지 않고 alert 로 사용자에게도 알림 — 조용한 실패가 가장 비쌌다");

  // ── 6) 개발자 기관 등록 화면에서 접속주소(slug)를 함께 부여 ──────────────
  /* 주소가 없는 기관은 로그인 전 공개 화면(오늘의 수업 목록·강사 코드 입력)이 아예 열리지 않는다.
     등록과 주소 부여가 갈라져 있으면 "등록은 했는데 교실 태블릿에서 안 열린다" 가 반복된다.
     계약: 입력칸 id = devInstSlug, POST /api/dev/institutions 본문에 domain 과 slug 가 함께. */
  assert(/<input[^>]*\bid="devInstSlug"/.test(src),
    "개발자 기관 등록 화면에 접속주소 입력칸(#devInstSlug)이 있음 — 없으면 주소를 별도 API 로만 붙일 수 있다");

  assert(/\$\(\s*["']devInstSlug["']\s*\)\s*\.value/.test(src),
    "접속주소 입력칸의 값을 실제로 읽음 — 읽지 않으면 무엇을 쳐도 주소 없이 등록된다");

  /* body:{ … } 안에 domain 과 slug 가 둘 다 있는지만 본다 — 순서·공백·줄바꿈은 자유롭게 둔다. */
  assert(/api\(\s*["']\/api\/dev\/institutions["'][\s\S]{0,200}?body\s*:\s*\{(?=[^}]*\bdomain\b)(?=[^}]*\bslug\b)[^}]*\}/.test(src),
    "POST /api/dev/institutions 본문에 domain 과 slug 가 함께 실림 — slug 가 빠지면 입력칸이 조용히 무시된다");
}

/* ── 7) 정본 = 배포본 (바이트 동일) ────────────────────────────────────────
   이 저장소의 규칙이다 — 프론트 정본과 배포본은 항상 바이트 동일해야 한다.
   지금까지는 사람이 `cmp` 를 손으로 쳐서 확인했고, 그래서 "정본만 고치고 배포를 안 한" 날이
   실제로 있었다(고친 것이 사용자에게 가지 않는다). 위 검사들이 두 파일에 각각 도는 것만으로는
   부족하다 — 검사 항목에 없는 변경은 어긋나도 안 잡히기 때문이다. */
/* ★ 정본↔배포본 바이트 대조는 폐기했다. 프론트 정본은 deploy/index.html 하나이고 사본이 없어
   갈라질 대상 자체가 없다. 대신 지켜야 하는 것은 "라이브가 저장소에 있는 것과 같다" 이고,
   그것은 deploy.sh 가 커밋하지 않은 변경·origin 보다 앞선 커밋을 거부하는 것으로 막는다. */
for (const f of TARGETS) {
  await verify(f);
  await verifySource(f);
}

console.log(`\n${failures === 0 ? "전체 통과" : `${failures}건 실패`} — ${TARGETS.length}개 파일 검증`);
process.exit(failures === 0 ? 0 : 1);
