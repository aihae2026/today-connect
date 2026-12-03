/* 자동발송 재현 시험 — 2026-09-03 묶음 D2 의 D-1 사고를 덮는 시험이다.
 *
 * 무엇이 있었나
 *   모의발송 + 자동발송을 함께 켜면(화면의 안내가 권하는 조합이다) 모의는 st.보낸것 에
 *   남지 않아 후보가 영영 줄지 않았다. 점검 주기(기본 10분)마다 같은 분께 모의발송이
 *   되풀이되어, 문자_발송이력.csv 가 같은 줄로 뒤덮이고 화면은 "N건 보냄"을 계속
 *   거짓 보고했다. 1차 검증에서 "고친 사고를 덮는 자동 시험이 없다"는 지적을 받았다 —
 *   그래서 이 파일이 있다.
 *
 * ★ 실제 문자는 한 통도 나가지 않는다. 문자.모의발송 = true 로만 돌리고
 *   SENS 자격값(accessKey·secretKey·발신번호)은 아예 넣지 않는다 —
 *   혹시 실발송 경로로 새더라도 sens.mjs 가 서버에 닿기 전에 걸린다.
 * ★ 모의(mock)를 끼우지 않는다. 실제 auto.mjs · send.mjs · state.mjs 를 그대로 부른다.
 *
 * 실행 : agent/ 에서  node --test
 *   (★ `node --test test/` 로 부르지 마라 — Node 26 은 test 를 모듈로 해석해 MODULE_NOT_FOUND 로 죽는다.
 *    코드 문제가 아니라 호출법 문제다. 자동탐색으로 test/*.test.mjs 를 다 찾는다.)
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { 자동발송 } from "../src/auto.mjs";
import { 발송 } from "../src/send.mjs";
import * as state from "../src/state.mjs";

const 오늘 = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

/* 기록시각 — '지연분' 이 이미 지난 **과거**여야 하되, **오늘(KST) 안**이어야 한다.
   옛 값 `${오늘()}T00:10:00.000Z` 는 09:10 KST 고정이라, 자정~09:10 KST 사이에 돌리면 기록시각이
   미래가 되어 auto.mjs 의 `기준시각 <= 기한` 이 거짓 → 후보 0건 → D-1 두 건이 실패했다
   (2026-09-04 06시 실측 16/18). 그래서 '지금 - 5분' 과 '오늘 00:00:01 KST' 중 늦은 쪽을 쓴다 —
   어느 시각에 돌려도 과거이면서 오늘이다. */
const 기록시각 = () => {
  const kst0 = Date.parse(`${오늘()}T00:00:01+09:00`);
  return new Date(Math.max(Date.now() - 5 * 60e3, kst0)).toISOString();
};

/* 가짜 서버 — 2026-09-08 부터 자동발송은 **자기 손으로** 개입 기록을 다시 조회한다(auto.mjs).
   그래서 이 시험도 서버가 있어야 한다. 개입 응답은 기록.개입 을 그대로 돌려준다.
   ★ 출결 라우트는 두지 않는다 — 자동발송은 결합을 인자로 받고 서버에서 출결을 받지 않는다.
     404 를 그대로 두어, 자동발송이 몰래 출결을 받아오기 시작하면 시험이 깨지게 한다. */
function 가짜서버(기록) {
  return http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    res.setHeader("content-type", "application/json");
    if (u.pathname === "/api/export/interventions") {
      기록.개입조회++;
      if (기록.개입실패) { res.statusCode = 500; return res.end('{"ok":false,"error":"시험용 실패"}'); }
      const rows = 기록.개입;
      return res.end(JSON.stringify({ ok: true, rows, since: u.searchParams.get("since"),
        truncated: false, next: rows.length ? rows[rows.length - 1].수정시각 : null }));
    }
    if (u.pathname === "/api/sync/heartbeat") { req.resume(); return req.on("end", () => res.end('{"ok":true}')); }
    res.statusCode = 404;
    res.end("{}");
  });
}

async function 판깔기() {
  const 기록 = { 개입: [], 개입조회: 0, 개입실패: false };
  const srv = 가짜서버(기록);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tc-auto-"));
  /* 시험용 가짜 명부. 실제 회원 정보가 아니다 — 번호도 존재하지 않는 대역이다. */
  await fs.writeFile(path.join(dir, "회원명부.csv"),
    "회원번호,이름,전화번호,수신거부\nM001,가나다,01000000001,\nM002,라마바,01000000002,\n", "utf8");

  const conf = {
    기관: { 이름: "시험기관", 서버: `http://127.0.0.1:${port}`, 동기화키: "tcsync_test" },
    폴더: { 경로: dir, 회원명부: "회원명부.csv" },
    문자: {
      사용: true,
      모의발송: true,                              /* ★ 실제로 보내지 않는다 */
      기본문구: "[{기관}] {이름} 님, 오늘 {수업} 못 오셨네요.",
      /* 시작 == 끝 이면 발송금지시간이 없다 — 시험이 도는 시각에 좌우되지 않게 한다. */
      발송금지시간: { 시작: 0, 끝: 0 },
      /* 지연분 0 — 화면(settings.mjs)에서는 60 이 하한이지만, 이 시험은 conf 를 직접 만들어
         '지연이 이미 지난 상태' 를 재현한다. 화면 하한과 이 값은 서로 다른 층의 규칙이다. */
      자동발송: { 사용: true, 지연분: 0, 하루최대: 50 },
    },
  };
  return { 기록, conf, dir, 끝: () => new Promise((r) => srv.close(r)) };
}

/* 서버가 내려주는 개입 한 줄. 발송키(날짜|수업명|회원번호)로 결합과 맞물린다. */
const 개입행 = (o) => ({ 개입ID: 1, 회원번호: "M001", 수업ID: "c1", 수업명: "노래교실",
                        결석일: 오늘(), 조치: "연락함",
                        기록시각: 기록시각(), 수정시각: 기록시각(), 삭제: "", ...o });

/* 오늘 결석 두 줄. 기록시각은 위 기록시각() — 과거이면서 오늘이라 '지연분' 조건이 이미 지난 상태다. */
/* ★ 2026-09-09 — 수업ID 가 필수가 됐다. 서버가 발송 직전에 그 (수업·날짜·회원)의 출결을
   다시 확인하는데(worker/src/sms.js finalCheck), 수업명으로는 같은 이름의 A반·B반을 가릴 수
   없기 때문이다. 수업ID 가 없는 건은 auto.mjs 가 **보내지 않는다** — 확인 없이 나가는 것이
   가장 나쁘다. 아래 마지막 시험이 그 규칙을 지킨다. */
const 결합 = () => [
  { 날짜: 오늘(), 회차: 36, 수업ID: "c1", 수업명: "노래교실", 회원번호: "M001", 이름: "가나다",
    상태: "결석", 결석계: "", 기록시각: 기록시각() },
  { 날짜: 오늘(), 회차: 36, 수업ID: "c1", 수업명: "노래교실", 회원번호: "M002", 이름: "라마바",
    상태: "결석", 결석계: "", 기록시각: 기록시각() },
];

/** 발송이력 CSV 의 줄 수(머리글 제외). 되풀이 사고는 이 값이 계속 늘어나는 것으로 드러났다. */
async function 이력줄수(dir) {
  try {
    const raw = await fs.readFile(path.join(dir, "문자_발송이력.csv"), "utf8");
    return raw.trim().split("\n").length - 1;
  } catch { return 0; }
}

test("D-1 모의발송 + 자동발송 — 세 번 점검해도 첫 번째만 나가고 되풀이되지 않는다", async (t) => {
  const { conf, dir, 끝 } = await 판깔기();
  t.after(끝);
  const 상태 = { 마지막: { 결합: 결합() } };

  const 점검1 = await 자동발송(conf, 상태);
  assert.equal(점검1.보낸수, 2, "첫 점검에는 두 분께 모의발송이 나가야 한다");
  assert.equal(점검1.결과, "모의", "실제로 보내는 경로로 새면 안 된다");
  const 이력1 = await 이력줄수(dir);
  assert.equal(이력1, 2);

  /* ★ 사고의 핵심 — 예전에는 여기서도 매번 {"보낸수":2,"결과":"모의"} 가 나왔다. */
  const 점검2 = await 자동발송(conf, 상태);
  const 점검3 = await 자동발송(conf, 상태);
  for (const [이름, r] of [["두 번째", 점검2], ["세 번째", 점검3]]) {
    assert.equal(r.보낸수, 0, `${이름} 점검에서는 아무것도 나가지 않아야 한다`);
    assert.equal(r.모의로건너뜀, 2, `${이름} 점검은 모의 기록 때문에 건너뛴 것이어야 한다`);
    assert.match(r.이유, /모의/, "왜 안 나갔는지가 화면에 보일 문장으로 남아야 한다");
  }

  /* 이력 CSV 가 늘어나지 않는다 — '중복' 줄조차 쌓이지 않아야 한다(auto.mjs 가 먼저 거른다). */
  assert.equal(await 이력줄수(dir), 이력1, "점검을 되풀이해도 발송이력이 늘어나면 안 된다");

  /* 모의는 '보냄'으로 기억하지 않는다 — 실발송으로 바꾼 뒤 사람이 다시 보낼 수 있어야 한다. */
  const st = await state.읽기(conf);
  assert.deepEqual(Object.keys(st.보낸것), [], "모의발송이 st.보낸것 에 남으면 실발송이 영영 막힌다");
  assert.equal(Object.keys(st.모의보낸것 || {}).length, 2, "모의로 보낸 사실 자체는 남아야 한다");
});

test("D-1 곁 — 하루최대 상한은 모의발송으로 갉아먹히지 않는다", async (t) => {
  const { conf, 끝 } = await 판깔기();
  t.after(끝);
  conf.문자.자동발송.하루최대 = 2;
  const 상태 = { 마지막: { 결합: 결합() } };

  await 자동발송(conf, 상태);                     /* 모의로 2건 */
  const r = await 자동발송(conf, 상태);
  /* 상한(2)에 걸려 멈춘 것이 아니라 '모의로 이미 보냈다'로 멈춰야 한다 —
     상한 계산에 모의가 섞이면 그날 실발송이 한 통도 못 나간다. */
  assert.match(r.이유, /모의/);
  assert.doesNotMatch(r.이유, /상한/);
});

test("골라보내기(직접)는 모의 기록에 막히지 않는다 — 사람이 의도적으로 다시 보낼 수 있어야 한다", async (t) => {
  const { conf, 끝 } = await 판깔기();
  t.after(끝);
  const 대상 = () => [{ to: "01000000001", content: "시험 문장입니다.", 회원번호: "M001",
                        이름: "가나다", 수업명: "노래교실", 날짜: 오늘() }];

  const 직접1 = await 발송(conf, 대상(), "직접");
  assert.equal(직접1.보낸수, 1);
  assert.equal(직접1.중복건너뜀, 0);

  /* 모의 기록이 남은 뒤에도 같은 분을 다시 고를 수 있다.
     자동발송에만 모의 차단을 거는 것이 이번 결정이다(send.mjs 주석 참고). */
  const 직접2 = await 발송(conf, 대상(), "직접");
  assert.equal(직접2.보낸수, 1, "모의 기록이 골라보내기를 막으면 안 된다");
  assert.equal(직접2.중복건너뜀, 0);

  /* 자동발송 구분으로 같은 것을 보내면 이제는 중복으로 걸린다. */
  const 자동 = await 발송(conf, 대상(), "자동");
  assert.equal(자동.보낸수, 0);
  assert.equal(자동.중복건너뜀, 1);
  assert.equal(자동.결과, "생략");
});


/* ═══ 2026-09-08 — 개입 기록이 자동발송을 멈추는가 ═══════════════════════════
   PRD 의 "3시간 안에 담당자 개입이 있으면 발송 취소" 를 실제로 지키는 자리가 auto.mjs 다.
   이 두 시험이 그 약속을 덮는다. */

test("개입 있는 결석은 자동발송 대상에서 빠진다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);
  기록.개입 = [개입행()];                       /* M001 은 담당자가 이미 전화했다 */
  const 상태 = { 마지막: { 결합: 결합() } };

  const r = await 자동발송(conf, 상태);
  assert.equal(기록.개입조회, 1, "자동발송은 자기 손으로 개입 기록을 다시 조회해야 한다");
  assert.equal(r.보낸수, 1, "개입이 없는 M002 한 분만 나가야 한다");
  assert.equal(r.개입으로건너뜀, 1, "M001 은 개입 때문에 건너뛴 것으로 세어야 한다");
  assert.equal(await 이력줄수(dir), 1);

  /* 취소된 개입(삭제:'Y')은 개입이 없는 것과 같다 — 담당자가 잘못 눌러 취소했으면 문자가 나가야 한다. */
  const { 기록: 기록2, conf: conf2, 끝: 끝2 } = await 판깔기();
  t.after(끝2);
  기록2.개입 = [개입행({ 삭제: "Y" })];
  const r2 = await 자동발송(conf2, { 마지막: { 결합: 결합() } });
  assert.equal(r2.보낸수, 2, "취소된 개입은 발송을 막지 않아야 한다");
  assert.equal(r2.개입으로건너뜀, 0);
});

test("개입 재조회에 실패하면 이번 자동발송을 건너뛴다 — 모르는 것을 '없다'로 읽지 않는다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);
  기록.개입실패 = true;
  const 상태 = { 마지막: { 결합: 결합() } };

  const r = await 자동발송(conf, 상태);
  assert.equal(r.돌았나, false);
  assert.equal(r.보낸수, 0, "개입을 모르는 상태로는 한 통도 나가면 안 된다");
  assert.match(r.이유, /개입 기록을 확인하지 못해/, "왜 안 나갔는지가 화면에 보일 문장으로 남아야 한다");
  assert.equal(await 이력줄수(dir), 0);

  /* 영구 정지가 아니다 — 서버가 돌아오면 다음 점검에 그대로 나간다(10분 주기). */
  기록.개입실패 = false;
  const r2 = await 자동발송(conf, 상태);
  assert.equal(r2.보낸수, 2, "서버가 돌아오면 다음 점검에 나가야 한다");
});


/* ═══ 2026-09-09 신규 ═══════════════════════════════════════════════════════
   수업ID 가 없으면 보내지 않는다.

   왜 시험하나 — 옛 서버(수업ID 를 안 내려주던)와 새 프로그램이 섞이는 구간이 실제로 생긴다
   (표 → 워커 → 프론트 → 에이전트 순으로 올리기 때문이다). 그때 이 프로그램이 수업ID 없이
   보내면 서버가 400 으로 전부 거절하거나, 더 나쁘게는 발송 직전 확인을 건너뛴 채 나간다.
   **확인 없이 나가느니 안 나가는 편이 낫다** — 정정된 분께 문자가 가는 것이 최악이다. */
test("수업ID 가 없으면 자동발송이 그 건을 보내지 않는다 (옛 서버 대비)", async () => {
  const { conf, 끝 } = await 판깔기();
  try {
    const 옛결합 = 결합().map(({ 수업ID, ...r }) => r);     /* 수업ID 를 뺀 옛 응답 모양 */
    const r = await 자동발송(conf, { 마지막: { 결합: 옛결합 } });
    assert.strictEqual(r.보낸수, 0, "수업ID 가 없으면 한 건도 나가면 안 된다");
    assert.strictEqual(r.수업ID없음, 2, "몇 건이 그래서 빠졌는지 숫자로 알려야 한다");
    assert.match(String(r.이유), /수업ID/, "왜 안 나갔는지 이유에 적혀야 한다");
  } finally { await 끝(); }
});

/* ═══ 비상 정지 — 「끄는 쪽이 이긴다」 ═══════════════════════════════════════
   켜는 곳은 기관 관리 화면 하나지만 끄는 곳은 그 화면과 이 PC 둘이고, 이 PC 가 이긴다.
   서버가 사용:true 를 내려보내도 이 값이 서면 돌지 않아야 한다.
   ★ 문자는 되돌릴 수 없다 — 오발송을 멈춰야 할 사람이 인터넷·서버·로그인을 거쳐야만
     멈출 수 있게 만들면 멈추지 못하는 순간이 온다. */
test("이 PC 에서 정지시키면 서버가 켜라고 해도 돌지 않는다", async () => {
  const { conf, 끝 } = await 판깔기();
  try {
    conf.문자.자동발송.로컬정지 = true;
    const r = await 자동발송(conf, { 마지막: { 결합: 결합() } });
    assert.strictEqual(r.보낸수, 0);
    assert.strictEqual(r.돌았나, false);
    assert.match(String(r.이유), /이 PC 에서 정지/);
  } finally { await 끝(); }
});
