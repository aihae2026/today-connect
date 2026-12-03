/* 동기화 재현 시험 — 2026-09-03 묶음 C 의 네 가지 변경을 실제로 돌려 확인한다.
 *
 * ★ 모의(mock)를 끼우지 않는다. 127.0.0.1 에 가짜 서버를 띄우고 got 으로 진짜 요청을 보낸다 —
 *   확인하려는 것이 "서버에 since 를 무엇으로 보내는가" 라서, 그 자리를 모의로 가리면
 *   정작 고친 것을 시험하지 못한다.
 * ★ 문자 기능은 꺼 둔다(문자.사용 = false). 이 시험은 아무것도 보내지 않는다.
 *
 * 실행 : agent/ 에서  node --test
 *   ★ `node --test test/` 는 Node 26 에서 test 를 모듈로 해석해 MODULE_NOT_FOUND 로 죽는다 — 자동탐색으로 돌린다.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { 동기화, 지난삭제확정, 지난삭제미루기, 삭제대기목록 } from "../src/sync.mjs";
import { 읽기 as CSV읽기 } from "../src/store.mjs";

const 오늘 = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const 오늘시작 = () => new Date(`${오늘()}T00:00:00+09:00`).toISOString();

/** 가짜 서버 — 받은 since 를 그대로 적어 두고, 미리 정해 둔 응답을 차례로 돌려준다. */
function 가짜서버(기록) {
  return http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    res.setHeader("content-type", "application/json");

    if (u.pathname === "/api/export/attendance") {
      const since = u.searchParams.get("since");
      기록.요청since.push(since);
      기록.요청cursor.push(u.searchParams.get("cursor"));
      /* 응답 칸에 함수가 있으면 페이지 응답 전체를 그 함수가 만든다(S4 이어받기 시험). */
      const 다음 = 기록.응답.shift();
      if (typeof 다음 === "function") return res.end(JSON.stringify(다음(u)));
      const rows = 다음 ?? [];
      return res.end(JSON.stringify({
        ok: true, rows, since,
        truncated: false,
        next: rows.length ? rows[rows.length - 1].기록시각 : since,
      }));
    }
    /* S2 스냅숏 — 기록.키 가 null 이면 구 서버처럼 404 를 준다(라우트 없음). */
    if (u.pathname === "/api/export/attendance-keys") {
      기록.키요청.push(u.searchParams.get("from"));
      if (!기록.키) { res.statusCode = 404; return res.end('{"ok":false,"error":"Not Found"}'); }
      const k = typeof 기록.키 === "function" ? 기록.키(u) : 기록.키;
      if (k && k.__status) { res.statusCode = k.__status; return res.end(k.__raw ?? '{"ok":false,"error":"시험용 실패"}'); }
      if (k && k.__raw !== undefined) return res.end(k.__raw);
      return res.end(JSON.stringify({ ok: true, from: u.searchParams.get("from"), to: 오늘(), truncated: false, ...k }));
    }
    /* 개입 기록(2026-09-08). 기록.개입 을 그대로 돌려주고, 받은 since 를 적어 둔다 —
       커서가 수정시각으로 전진하는지 보는 시험이 그것을 읽는다. */
    if (u.pathname === "/api/export/interventions") {
      기록.개입since.push(u.searchParams.get("since"));
      if (기록.개입실패) { res.statusCode = 500; return res.end('{"ok":false,"error":"시험용 실패"}'); }
      const rows = 기록.개입응답.shift() ?? [];
      return res.end(JSON.stringify({ ok: true, rows, since: u.searchParams.get("since"),
        truncated: false, next: rows.length ? rows[rows.length - 1].수정시각 : null }));
    }
    if (u.pathname === "/api/sync/heartbeat") {
      let b = "";
      req.on("data", (c) => (b += c));
      return req.on("end", () => { 기록.하트비트.push(JSON.parse(b || "{}")); res.end('{"ok":true}'); });
    }
    res.statusCode = 404;
    res.end("{}");
  });
}

async function 판깔기() {
  const 기록 = { 요청since: [], 요청cursor: [], 응답: [], 하트비트: [], 키: null, 키요청: [],
                 개입since: [], 개입응답: [], 개입실패: false };
  const srv = 가짜서버(기록);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tc-sync-"));
  /* 시험용 가짜 명부. 실제 회원 정보가 아니다 — 번호도 존재하지 않는 대역이다. */
  await fs.writeFile(path.join(dir, "회원명부.csv"),
    "회원번호,이름,전화번호,수신거부\nM001,가나다,01000000001,\nM002,라마바,01000000002,\n", "utf8");

  const conf = {
    기관: { 이름: "시험기관", 서버: `http://127.0.0.1:${port}`, 동기화키: "tcsync_test" },
    폴더: { 경로: dir, 회원명부: "회원명부.csv" },
    문자: { 사용: false, 기본문구: "[{기관}] {이름} 님, 오늘 {수업} 못 오셨네요." },
  };
  return { 기록, conf, dir, 끝: () => new Promise((r) => srv.close(r)) };
}

const 행 = (o) => ({ 회원번호: "M001", 수업명: "노래교실", 회차: 36, 날짜: 오늘(),
                     상태: "결석", 결석계: "", 기록시각: `${오늘()}T00:30:00.000Z`, ...o });

test("① 첫 동기화는 since 없이(서버 기본 60일) 부른다", async (t) => {
  const { 기록, conf, 끝 } = await 판깔기();
  t.after(끝);

  기록.응답 = [[행()]];
  const r = await 동기화(conf);

  assert.equal(기록.요청since[0], null, "첫 동기화에는 since 가 붙지 않아야 한다");
  assert.equal(r.건수, 1);
  assert.equal(r.후보수, 1);
});

test("② 두 번째부터는 커서가 오늘 00시(KST)보다 뒤로 가지 않는다 — 델타만 받던 버그", async (t) => {
  const { 기록, conf, 끝 } = await 판깔기();
  t.after(끝);

  기록.응답 = [[행()], []];
  await 동기화(conf);
  await 동기화(conf);

  assert.equal(기록.요청since[1], 오늘시작(),
    "커서가 오늘 기록시각까지 나아갔어도 since 는 오늘 00시(KST)로 되돌려야 한다");
});

test("③ 커서는 이 PC 시계가 아니라 서버가 준 기록시각의 최댓값이다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);

  const 늦은것 = `${오늘()}T02:00:00.000Z`;
  기록.응답 = [[행({ 기록시각: `${오늘()}T00:30:00.000Z` }),
              행({ 회원번호: "M002", 기록시각: 늦은것 })]];
  const 시작 = new Date().toISOString();
  await 동기화(conf);

  const st = JSON.parse(await fs.readFile(path.join(dir, ".동기화상태.json"), "utf8"));
  assert.equal(st.커서, 늦은것, "커서 = 응답 중 가장 늦은 기록시각");
  assert.ok(st.마지막동기화 >= 시작, "마지막동기화는 표시용 PC 시계 그대로 남는다");
  assert.notEqual(st.커서, st.마지막동기화, "커서와 표시용 시각은 더 이상 같은 값이 아니다");
});

/* ★ ④ 는 2026-09-03 재작업에서 **날짜를 지난주로 바꿨다.** 예전 판은 오늘치 세 줄로 누적을 봤는데,
     C-3(지워진 오늘치 내리기)이 들어오면서 "2차 응답에 안 온 오늘치" 는 이제 **삭제**가 맞다.
     ④ 가 확인하려는 것은 삭제 규칙이 아니라 '델타가 파일을 통째로 덮지 않는가' 이므로,
     C-3 의 사정권(오늘치) 밖인 지난주 날짜로 옮겨 원래 뜻을 그대로 지킨다.
     오늘치가 지워지는 쪽은 ⑨ 가 따로 본다. */
test("④ 출결_실명.csv 는 누적된다 — 델타로 덮어써 매시간 지워지던 버그", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);

  const 지난주 = new Date(Date.parse(오늘시작()) - 7 * 86400e3 + 9 * 3600e3).toISOString().slice(0, 10);
  const 파일 = path.join(dir, "출결_실명.csv");
  기록.응답 = [
    [행({ 회원번호: "M001", 날짜: 지난주, 회차: 35 })],                      /* 1차 */
    [행({ 회원번호: "M002", 날짜: 지난주, 회차: 35, 상태: "출석" })],         /* 2차 — 다른 사람만 */
    [행({ 회원번호: "M001", 날짜: 지난주, 회차: 35, 상태: "공결" })],         /* 3차 — 같은 줄 정정 */
  ];

  await 동기화(conf);
  assert.equal((await CSV읽기(파일)).length, 1);

  await 동기화(conf);
  const 둘 = await CSV읽기(파일);
  assert.equal(둘.length, 2, "2차에 안 내려온 1차 줄이 남아 있어야 한다");

  await 동기화(conf);
  const 셋 = await CSV읽기(파일);
  assert.equal(셋.length, 2, "같은 (날짜,수업,회원)은 새 값으로 갈아 끼우지 쌓지 않는다");
  assert.equal(셋.find((r) => r.회원번호 === "M001").상태, "공결");
  assert.equal(셋.find((r) => r.회원번호 === "M001").이름, "가나다", "실명은 이 PC 에서만 붙는다");
});

/* ★ ⑤ 도 재작업에서 2차 응답을 '빈 것' → '같은 것이 다시 옴' 으로 바꿨다.
     커서 하한이 오늘 00시(KST)이므로 **오늘 기록된 오늘치는 매 동기화마다 전부 다시 내려온다** —
     그것이 안 내려왔다면 서버에서 지워진 것이고, 그게 C-3 이다(⑨). 예전 판의 '빈 응답'은
     그 하한이 없던 시절의 상황이라 이제는 성립하지 않는다.
     '응답에 안 와도 오늘치가 유지된다' 는 원래 관심사는 ⑥(어제 미리 찍힌 오늘치)이 지킨다. */
test("⑤ C3 — {결합, 후보} 는 새로 바뀐 것이 없어도 언제나 오늘 하루치 전체다", async (t) => {
  const { 기록, conf, 끝 } = await 판깔기();
  t.after(끝);

  const 오늘것 = [행({ 회원번호: "M001" }), 행({ 회원번호: "M002", 상태: "출석" })];
  기록.응답 = [오늘것, 오늘것];   /* 2차에도 바뀐 것은 없다 — 같은 오늘치가 그대로 다시 온다 */

  await 동기화(conf);
  const r2 = await 동기화(conf);

  assert.equal(r2.결합.length, 2, "결합은 오늘 하루치 전체");
  assert.equal(r2.누적건수, 2, "같은 줄이 다시 와도 쌓이지 않는다");
  assert.equal(r2.후보.length, 1, "결석 1명이 후보로 계속 남아 있어야 자동발송이 발화한다");
  assert.equal(r2.후보[0].회원번호, "M001");
  assert.ok(r2.후보[0].기준시각, "기준시각이 있어야 auto.mjs 의 지연 판정이 성립한다");
  assert.equal(r2.후보[0].전화번호, "01000000001");
});

test("⑥ 어제 미리 찍혀 오늘은 안 내려오는 오늘치 기록도 후보에 남는다", async (t) => {
  const { 기록, conf, 끝 } = await 판깔기();
  t.after(끝);

  /* 1차: 어제 저장된(기록시각이 오늘 00시 이전) 오늘 수업의 결석. 2차에는 다시 안 내려온다. */
  const 어제기록 = new Date(Date.parse(오늘시작()) - 3600e3).toISOString();
  기록.응답 = [[행({ 기록시각: 어제기록 })], []];

  await 동기화(conf);
  const r2 = await 동기화(conf);

  assert.equal(r2.후보.length, 1, "누적본에서 오늘치를 다시 골라야 이 줄이 살아남는다");
  assert.ok(r2.후보[0].기준시각, "기억 파일이 없어도 기준시각은 채워져야 한다");
});

/* ────────────────────────────────────────────────────────────────────────────
 * 2026-09-03 재작업 — 1차 검증에서 나온 결함 C-1·C-2·C-3·C-4 의 재현 시험.
 * 검증자의 경고: "이번에 고친 사고가 조용히 되돌아갈 수 있다" — 그래서 각각을 못 박아 둔다.
 * ──────────────────────────────────────────────────────────────────────────── */

import { 병합쓰기 } from "../src/store.mjs";

const 며칠전 = (n) => new Date(Date.parse(오늘시작()) - n * 86400e3 + 9 * 3600e3).toISOString().slice(0, 10);

test("⑦ C-1 — 출석키는 날짜로 접는다: 같은 회차의 다른 요일은 두 줄, 같은 날의 두 round_no 는 한 줄", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);

  /* C1 회차는 주 단위 일련번호라 같은 주의 금·월이 같은 값(36)이다. 예전 키(수업명|회원번호|회차)는
     이 두 줄을 한 줄로 봐서 나중 것이 앞 것을 덮었다 — 결석이 출석으로 조용히 지워진다. */
  const 금 = 며칠전(3), 월 = 며칠전(0);
  기록.응답 = [[
    행({ 날짜: 금, 회차: 36, 상태: "결석" }),
    행({ 날짜: 월, 회차: 36, 상태: "출석" }),
    /* 서버에 옛 round_no(35) 행과 새 round_no(36) 행이 같은 날 공존하는 상황 — 같은 분·같은 날·같은 수업이
       두 줄이 되어 발송 후보 2건 → 한 배치에 문자 두 통이 나갔다. 날짜로 접으면 반드시 한 줄이다. */
    행({ 회원번호: "M002", 날짜: 월, 회차: 35, 상태: "결석", 기록시각: `${오늘()}T00:10:00.000Z` }),
    행({ 회원번호: "M002", 날짜: 월, 회차: 36, 상태: "결석", 기록시각: `${오늘()}T00:20:00.000Z` }),
  ]];
  const r = await 동기화(conf);

  const 파일 = await CSV읽기(path.join(dir, "출결_실명.csv"));
  const m1 = 파일.filter((x) => x.회원번호 === "M001");
  assert.equal(m1.length, 2, "같은 회차라도 날짜가 다르면 두 줄 다 남아야 한다");
  assert.equal(m1.find((x) => x.날짜 === 금).상태, "결석", "금요일 결석이 월요일 출석에 덮이면 안 된다");

  const m2 = 파일.filter((x) => x.회원번호 === "M002");
  assert.equal(m2.length, 1, "같은 날·같은 분·같은 수업은 round_no 가 달라도 한 줄로 접혀야 한다");
  assert.equal(m2[0].회차, "36", "나중에 온 줄이 이긴다");
  assert.equal(r.후보.filter((c) => c.회원번호 === "M002").length, 1,
    "★ 발송 후보도 1건 — 2건이면 한 배치에서 같은 분께 문자가 두 통 나간다");

  /* 발송키·출석키가 한 함수인지 — 기억 파일의 처음본시각 키에 날짜가 앞에 붙어 있어야 한다. */
  const st = JSON.parse(await fs.readFile(path.join(dir, ".동기화상태.json"), "utf8"));
  assert.ok(st.처음본시각[`${월}|노래교실|M002`], "처음본시각 키 = 날짜|수업명|회원번호");
  assert.equal(Object.keys(st.처음본시각).some((k) => /\|3[56]$/.test(k)), false, "옛 키(…|회차) 가 남아 있으면 안 된다");
});

test("⑧ C-2 — 명단(임의발송용)은 누적본 전체에서, 결합·후보(자동발송용)는 오늘치에서 만든다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);

  /* 수신거부하신 분을 명부에 한 분 더 둔다 — 명단에 남되 번호는 넘기지 않아야 한다. */
  await fs.appendFile(path.join(dir, "회원명부.csv"), "M003,사아자,01000000003,Y\n", "utf8");

  const 지난주 = 며칠전(7);
  기록.응답 = [
    [
      행({ 회원번호: "M001", 상태: "결석" }),                                              /* 오늘 · 노래교실 */
      행({ 회원번호: "M001", 날짜: 지난주, 회차: 35, 상태: "출석" }),                        /* 같은 분 · 다른 날 → 접힌다 */
      행({ 회원번호: "M002", 수업명: "실버요가", 날짜: 지난주, 회차: 35, 상태: "출석" }),    /* 오늘 수업이 없는 반 */
      행({ 회원번호: "M003", 수업명: "실버요가", 날짜: 지난주, 회차: 35, 상태: "출석" }),
    ],
    /* 2차: 바뀐 것 없음 — 오늘 기록된 오늘치는 커서 하한 때문에 매번 다시 온다(안 오면 C-3 이 삭제로 본다 · ⑨).
       지난주 줄들은 창 밖이라 안 온다 — 그래도 명단은 누적본에서 그대로 나와야 한다. */
    [행({ 회원번호: "M001", 상태: "결석" })],
  ];
  const r1 = await 동기화(conf);

  assert.equal(r1.결합.length, 1, "결합은 C3 대로 오늘치만");
  assert.equal(r1.후보.length, 1, "후보도 오늘치만");
  assert.ok(Array.isArray(r1.명단), "★ 명단 필드가 있어야 한다 — web.mjs 가 이 이름으로 읽는다");
  const 키 = r1.명단.map((p) => `${p.수업명}|${p.회원번호}`).sort();
  assert.deepEqual(키, ["노래교실|M001", "실버요가|M002", "실버요가|M003"],
    "누적본 전체에서 (수업명, 회원번호) 로 중복 없이 — 오늘 수업이 없는 실버요가도 있어야 휴강 공지를 보낼 수 있다");
  const 거부 = r1.명단.find((p) => p.회원번호 === "M003");
  assert.equal(거부.수신거부, true);
  assert.equal(거부.전화번호, "", "수신거부하신 분께는 번호를 넘기지 않는다");
  assert.equal(거부.번호있음, true, "그렇다고 목록에서 숨기지는 않는다 — 담당자가 알아야 한다");
  assert.equal(r1.명단.find((p) => p.회원번호 === "M002").전화번호, "01000000002");

  const r2 = await 동기화(conf);
  assert.equal(r2.명단.length, 3, "응답이 비어도 명단은 누적본에서 그대로");
  assert.equal(r2.결합.length, 1, "결합은 여전히 오늘치");
});

test("⑨ C-3 — 서버에서 지운 오늘치 결석은 로컬에서도 내려가고, 어제 찍힌 오늘치는 살아남는다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);

  const 상태파일 = () => fs.readFile(path.join(dir, ".동기화상태.json"), "utf8").then(JSON.parse);
  const 어제기록 = new Date(Date.parse(오늘시작()) - 3600e3).toISOString();
  const 키 = (no) => `${오늘()}|노래교실|${no}`;

  기록.응답 = [
    [행({ 회원번호: "M001" }),                                   /* 오늘 기록된 오늘치 → 2차에 안 오면 '지워진 것' */
     행({ 회원번호: "M002", 기록시각: 어제기록 })],               /* 어제 기록된 오늘치 → 2차에 안 와도 '당연한 것' */
    [],                                                           /* 2차: 둘 다 안 온다 */
    [행({ 회원번호: "M001", 기록시각: `${오늘()}T03:00:00.000Z` })],   /* 3차: M001 을 다시 저장했다 */
  ];

  const r1 = await 동기화(conf);
  assert.equal(r1.후보.length, 2);
  const st1 = await 상태파일();
  assert.ok(st1.처음본시각[키("M001")] && st1.처음본시각[키("M002")]);
  assert.equal(st1.오늘본것.날짜, 오늘());
  assert.deepEqual(Object.keys(st1.오늘본것.항목).sort(), [키("M001"), 키("M002")]);

  const r2 = await 동기화(conf);
  assert.deepEqual(r2.후보.map((c) => c.회원번호), ["M002"],
    "★ 지운 M001 은 후보에서 빠지고(안 빠지면 지운 결석에 문자가 나간다), 어제 찍힌 M002 는 남는다");
  const 파일 = await CSV읽기(path.join(dir, "출결_실명.csv"));
  assert.equal(파일.some((x) => x.회원번호 === "M001"), false, "누적본에서도 내려가야 한다");
  const st2 = await 상태파일();
  assert.equal(st2.처음본시각[키("M001")], undefined,
    "처음본시각도 지워야 한다 — 남기면 다시 저장됐을 때 즉시 지연 기준을 넘긴다");
  assert.ok(st2.처음본시각[키("M002")], "살아남은 줄의 처음본시각은 그대로");

  const r3 = await 동기화(conf);
  assert.equal(r3.후보.length, 2, "다시 저장하면 다시 후보다");
  const st3 = await 상태파일();
  assert.equal(st3.처음본시각[키("M001")], `${오늘()}T03:00:00.000Z`, "기준시각은 옛 시각이 아니라 새 기록시각");
});

test("⑩ C-4 — 누적본은 보존 기간을 넘긴 줄을 떨어뜨리고, 쓰기 실패 시 .tmp 를 남기지 않는다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);

  conf.폴더.보존일수 = 10;
  기록.응답 = [[
    행({ 회원번호: "M001" }),
    행({ 회원번호: "M002", 날짜: 며칠전(30), 회차: 32, 상태: "출석" }),   /* 보존 기간(10일) 밖 */
    행({ 회원번호: "M002", 날짜: "", 회차: 0, 상태: "출석" }),           /* 날짜가 깨진 줄 — 조용히 버리지 않는다 */
  ]];
  const r = await 동기화(conf);
  const 파일 = await CSV읽기(path.join(dir, "출결_실명.csv"));
  assert.equal(파일.some((x) => x.날짜 === 며칠전(30)), false, "보존 기간을 넘긴 줄은 파일에서 빠진다");
  assert.equal(파일.some((x) => x.회원번호 === "M001" && x.날짜 === 오늘()), true);
  assert.equal(파일.some((x) => x.날짜 === ""), true, "날짜 칸이 빈 줄은 남긴다 — 담당자가 봐야 한다");
  assert.equal(r.누적건수, 2);

  /* 쓰기 실패 — csv-stringify 가 거부하는 값을 넣어 임시 파일 단계에서 터뜨린다. */
  const 파일경로 = path.join(dir, "실패.csv");
  await assert.rejects(병합쓰기(파일경로, ["a"], [5], (x) => String(x)));
  const 남은것 = (await fs.readdir(dir)).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(남은것, [], "실패한 자리에서 .tmp 를 치워야 한다");
});


/* ═══ 2026-09-08 — 개입 기록 동기화 ═════════════════════════════════════════
   담당자가 PWA 에서 [연락함] 을 누른 사실이 이 PC 의 개입기록.csv 로 내려온다.
   여기서 지키려는 것 셋: 병합(누적) · 취소(삭제:'Y') 전파 · 커서가 수정시각으로 전진. */

const 개입행 = (o) => ({ 개입ID: 1, 회원번호: "M001", 수업ID: "c1", 수업명: "노래교실",
                        결석일: 오늘(), 조치: "연락함",
                        기록시각: `${오늘()}T01:32:00.000Z`, 수정시각: `${오늘()}T01:32:00.000Z`,
                        삭제: "", ...o });

const 개입CSV = async (dir) => {
  const raw = await fs.readFile(path.join(dir, "개입기록.csv"), "utf8");
  const [머리, ...줄] = raw.replace(/^\ufeff/, "").trim().split(/\r?\n/);
  return { 머리, 줄 };
};

test("⑪ 개입 기록이 개입기록.csv 로 내려오고 실명이 이 PC 에서 붙는다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);
  기록.응답 = [[행()]];
  기록.개입응답 = [[개입행()]];

  const r = await 동기화(conf);
  assert.equal(r.개입오류, null, "개입 조회가 성공하면 오류 칸은 null 이어야 한다");

  const { 머리, 줄 } = await 개입CSV(dir);
  assert.match(머리, /결석일.*수업명.*수업ID.*회원번호.*이름.*조치/, 머리);
  assert.equal(줄.length, 1);
  assert.match(줄[0], /가나다/, "실명은 명부에서 이 PC 안에서만 붙는다");
  assert.match(줄[0], /연락함/);

  /* 후보에는 개입있음 이 붙는다 — 화면 배지와 자동발송 판단이 이 값을 읽는다. */
  const c = r.후보.find((x) => x.회원번호 === "M001");
  assert.equal(c.개입있음, true);
  assert.equal(c.개입내용.조치, "연락함");
});

test("⑫ 취소(삭제:'Y')가 그대로 전파된다 — 줄을 지우지 않는다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);
  기록.응답 = [[행()], [행()]];
  기록.개입응답 = [[개입행()], [개입행({ 수정시각: `${오늘()}T02:00:00.000Z`, 삭제: "Y" })]];

  await 동기화(conf);
  let { 줄 } = await 개입CSV(dir);
  assert.equal(줄.length, 1);
  assert.doesNotMatch(줄[0], /,Y,/, "처음에는 삭제 칸이 비어 있어야 한다");

  const r2 = await 동기화(conf);
  ({ 줄 } = await 개입CSV(dir));
  assert.equal(줄.length, 1, "취소돼도 줄이 사라지지 않는다 — 같은 개입ID 에 갈아 끼운다");
  assert.match(줄[0], /Y/, "삭제 칸이 Y 로 바뀌어야 한다");
  const c = r2.후보.find((x) => x.회원번호 === "M001");
  assert.equal(c.개입있음, false, "취소된 개입은 '개입 없음' 과 같다 — 문자가 나가야 한다");
});

test("⑬ 개입 커서는 수정시각으로 전진한다(기록시각이 아니다)", async (t) => {
  const { 기록, conf, 끝 } = await 판깔기();
  t.after(끝);
  기록.응답 = [[행()], [행()]];
  기록.개입응답 = [[개입행({ 수정시각: `${오늘()}T03:00:00.000Z` })], []];

  await 동기화(conf);
  await 동기화(conf);
  assert.equal(기록.개입since[0], null, "첫 회는 since 없이(서버 기본 창) 부른다");
  assert.equal(기록.개입since[1], `${오늘()}T03:00:00.000Z`,
    "두 번째는 수정시각 최댓값을 since 로 보내야 한다 — 기록시각을 쓰면 취소가 영영 안 온다");
});

test("⑭ 개입 조회가 실패해도 출결 동기화는 계속된다 — 문장만 남는다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);
  기록.응답 = [[행()]];
  기록.개입실패 = true;

  const r = await 동기화(conf);
  assert.match(r.개입오류 || "", /./, "왜 못 받았는지가 화면에 보일 문장으로 남아야 한다");
  const raw = await fs.readFile(path.join(dir, "출결_실명.csv"), "utf8");
  assert.match(raw, /가나다/, "출결 출석부는 개입 실패와 무관하게 써져야 한다");
  assert.equal(r.후보.length, 1, "후보 계산도 계속된다(개입 없음으로 다룬다)");
  assert.equal(r.후보[0].개입있음, false);
});

/* ═══ 2026-10-13 S2 · S4 ═══════════════════════════════════════════════════ */

/* 스냅숏 응답 — keys 는 [날짜, 수업명, 회원번호, 수업ID] */
const 스냅 = (keys, classIds = ["c1"], extra = {}) => ({ classes: ["노래교실"], classIds, keys, ...extra });
const 파일 = (dir) => CSV읽기(path.join(dir, "출결_실명.csv"));
const CSV머리 = "날짜,회차,수업명,회원번호,이름,상태,결석계,수업ID\n";

test("⑮ S2 — 서버에서 사라진 지난 날짜 줄은 **바로 지우지 않고** 삭제 대기에 올린다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);
  const 지난날 = 며칠전(5);
  기록.응답 = [
    [행({ 회원번호: "M001", 수업ID: "c1", 날짜: 지난날, 기록시각: `${지난날}T01:00:00.000Z` }),
     행({ 회원번호: "M002", 수업ID: "c1", 날짜: 지난날, 상태: "출석", 기록시각: `${지난날}T01:00:00.000Z` })],
    [], [],
  ];
  기록.키 = 스냅([[지난날, "노래교실", "M001", "c1"], [지난날, "노래교실", "M002", "c1"]]);
  const r1 = await 동기화(conf);
  assert.equal(r1.삭제대기수, 0);
  assert.equal((await 파일(dir))[0].수업ID, "c1", "누적본에 수업ID 열이 남는다");
  assert.equal(기록.키요청[0], 며칠전(60), "창은 오늘부터 60일 전");

  기록.키 = 스냅([[지난날, "노래교실", "M002", "c1"]]);   /* 관리자가 지난날 M001 결석을 지웠다 */
  const r2 = await 동기화(conf);
  assert.equal((await 파일(dir)).length, 2, "★ 확인 전에는 CSV 에서 한 줄도 지우지 않는다");
  assert.equal(r2.삭제대기수, 1);
  const 대기 = await 삭제대기목록(conf);
  assert.deepEqual(대기.map((x) => [x.날짜, x.수업명, x.회원번호, x.이름]), [[지난날, "노래교실", "M001", "가나다"]],
    "대기 목록에 날짜·수업명·회원번호·이름이 있다");

  await 동기화(conf);   /* 한 번 더 돌아도 */
  assert.equal((await 삭제대기목록(conf)).length, 1, "★ 같은 줄은 대기에 한 번만 올라간다");
  assert.equal((await 삭제대기목록(conf))[0].등록, 대기[0].등록, "처음 올린 시각이 보존된다");
});

test("⑮-확인 — [삭제] 를 눌러야만 지우고 처음본시각도 정리 · [나중에] 는 유지 · 재시작 뒤에도 대기 유지", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);
  const 지난날 = 며칠전(3);
  기록.응답 = [[행({ 회원번호: "M001", 수업ID: "c1", 날짜: 지난날, 기록시각: `${지난날}T01:00:00.000Z` }),
               행({ 회원번호: "M002", 수업ID: "c1", 날짜: 지난날, 기록시각: `${지난날}T01:00:00.000Z` })]];
  기록.키 = 스냅([]);   /* 둘 다 서버에서 사라졌다 */
  await 동기화(conf);
  const 상태 = async () => JSON.parse(await fs.readFile(path.join(dir, ".동기화상태.json"), "utf8"));
  assert.ok((await 상태()).처음본시각[`${지난날}|노래교실|M001`]);

  /* [나중에] — 아무것도 지우지 않는다 */
  const 미룸 = await 지난삭제미루기(conf);
  assert.equal(미룸.남은대기, 2);
  assert.equal((await 파일(dir)).length, 2, "★ [나중에] 는 CSV 를 건드리지 않는다");
  assert.ok((await 상태()).삭제대기미룸, "미룬 시각이 상태 파일에 남는다");

  /* 재시작 — 메모리 없이 상태 파일만으로 대기가 살아 있다(다른 프로세스가 읽는 것과 같다) */
  const 다시읽은 = JSON.parse(await fs.readFile(path.join(dir, ".동기화상태.json"), "utf8"));
  assert.equal(Object.keys(다시읽은.삭제대기).length, 2, "★ 대기 목록은 상태 파일에 있어 재시작 뒤에도 남는다");

  /* [삭제] — 고른 키만 지운다. 대기에 없는 키는 무시한다 */
  const 대기 = await 삭제대기목록(conf);
  const M001 = 대기.find((x) => x.회원번호 === "M001").키;
  const r = await 지난삭제확정(conf, [M001, "없는키"]);
  assert.deepEqual(r, { 지운수: 1, 남은대기: 1 });
  assert.deepEqual((await 파일(dir)).map((x) => x.회원번호), ["M002"], "★ [삭제] 를 누른 줄만 지워진다");
  const st = await 상태();
  assert.equal(st.처음본시각[`${지난날}|노래교실|M001`], undefined, "★ 지운 줄의 처음본시각도 지운다");
  assert.ok(st.처음본시각[`${지난날}|노래교실|M002`], "남은 줄의 처음본시각은 그대로");
  assert.deepEqual(Object.values(st.삭제대기).map((x) => x.회원번호), ["M002"]);
});

test("⑮-재등장 — 대기 중 서버에 그 줄이 다시 나타나면 대기에서 빠진다", async (t) => {
  const { 기록, conf, 끝 } = await 판깔기();
  t.after(끝);
  const 지난날 = 며칠전(4);
  기록.응답 = [[행({ 회원번호: "M001", 수업ID: "c1", 날짜: 지난날, 기록시각: `${지난날}T01:00:00.000Z` })], [], [], []];
  기록.키 = 스냅([]);
  await 동기화(conf);
  assert.equal((await 삭제대기목록(conf)).length, 1);
  기록.키 = 스냅([[지난날, "노래교실", "M001", "c1"]]);   /* 관리자가 다시 입력했다 */
  const r = await 동기화(conf);
  assert.equal(r.삭제대기수, 0);
  assert.equal((await 삭제대기목록(conf)).length, 0, "★ 다시 나타난 줄은 대기에서 빠진다");
  /* 판정을 못 하는 동기화(구 서버)는 대기를 건드리지 않는다 */
  기록.키 = 스냅([]); await 동기화(conf);
  기록.키 = null;
  const r2 = await 동기화(conf);
  assert.equal(r2.삭제대기수, null);
  assert.equal((await 삭제대기목록(conf)).length, 1, "스냅숏이 없으면 대기를 빼지도 넣지도 않는다");
});

test("⑮-H1 — 같은 이름의 다른 수업이 있어도, 지워진 수업의 로컬 줄은 대기에 올리지 않는다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);
  const 지난날 = 며칠전(5);
  await fs.writeFile(path.join(dir, "출결_실명.csv"), CSV머리 + `${지난날},1,노래교실,M001,가나다,결석,,c1\n`, "utf8");
  기록.응답 = [[]];
  기록.키 = 스냅([[지난날, "노래교실", "M002", "c2"]], ["c2"]);
  const r = await 동기화(conf);
  assert.deepEqual((await 파일(dir)).map((x) => `${x.수업ID}:${x.회원번호}`), ["c1:M001"]);
  assert.equal(r.삭제대기수, 0, "★ 지워진 수업 c1 의 유일한 사본은 대기에도 오르지 않는다");
});

test("⑮-오늘 — 오늘치 삭제는 확인 없이 지금처럼 자동 처리되고, 대기에는 오르지 않는다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);
  기록.응답 = [[행({ 회원번호: "M001", 수업ID: "c1" })], []];
  기록.키 = 스냅([[오늘(), "노래교실", "M001", "c1"]]);
  await 동기화(conf);
  기록.키 = 스냅([]);
  const r = await 동기화(conf);
  assert.equal((await 파일(dir)).some((x) => x.회원번호 === "M001"), false, "오늘치는 기존 판정(오늘본것)대로 바로 내려간다");
  assert.equal(r.삭제대기수, 0, "★ 오늘치는 확인 대상이 아니다");

  /* 오늘치 판정이 손대지 못하는 오늘 줄(이 PC 가 오늘 처음 본 줄이 아니다 — 오늘본것에 없다)도
     지난 날짜 확인 대상으로 끌려 들어가지 않는다 — 날짜 조건이 '오늘보다 앞' 이라서다. */
  await fs.writeFile(path.join(dir, "출결_실명.csv"), CSV머리 + `${오늘()},1,노래교실,M002,라마바,결석,,c1\n`, "utf8");
  기록.응답 = [[]];
  기록.키 = 스냅([]);
  const r2 = await 동기화(conf);
  assert.equal(r2.삭제대기수, 0, "★ 오늘 날짜 줄은 대기에 오르지 않는다");
  assert.equal((await 파일(dir)).length, 1, "그 줄도 그대로 남는다(오늘치 판정은 기존 그대로)");
});

test("⑯ S2 — 애매하면 대기에 올리지 않는다: 구 서버(404)·500·모양 이상·목록 과다·창 밖·수업ID 없음·앞자리 0", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);
  const 지난날 = 며칠전(5), 오래전 = 며칠전(90);
  await fs.writeFile(path.join(dir, "출결_실명.csv"), CSV머리 +
    `${지난날},1,노래교실,7,가,결석,,c1\n` +
    `${오래전},1,노래교실,M009,나,결석,,c1\n` +
    `${지난날},1,노래교실,M001,다,결석,,\n` +
    `${지난날.replaceAll("-", "/")},1,노래교실,M005,라,결석,,c1\n`, "utf8");
  기록.응답 = [[], [], [], [], [], [], [], []];
  for (const [이름, 응답] of [
    ["구 서버 404", null],
    ["500", { __status: 500 }],
    ["JSON 이 아님", { __raw: "<html>점검 중</html>" }],
    ["keys 가 배열이 아님", { classIds: ["c1"], keys: "x" }],
    ["classIds 없음(구 판 응답)", { classes: ["노래교실"], keys: [] }],
    ["키에 수업ID 없음", { classIds: ["c1"], keys: [[지난날, "노래교실", "M002"]] }],
    ["목록이 잘림", 스냅([], ["c1"], { truncated: true })],
  ]) {
    기록.키 = 응답;
    const r = await 동기화(conf);
    assert.equal(r.삭제대기수, null, `${이름} — 판정 자체를 하지 않는다`);
    assert.equal((await 삭제대기목록(conf)).length, 0, `${이름} — 대기에 올리지 않는다`);
    assert.equal((await 파일(dir)).length, 4, `${이름} — 한 줄도 지우지 않는다`);
  }
  기록.키 = 스냅([[지난날, "노래교실", "0007", "c1"]]);
  const r3 = await 동기화(conf);
  assert.equal(r3.삭제대기수, 0, "★ 0 보정·창 밖·수업ID 없음·날짜 모양 — 넷 다 대기에 오르지 않는다");
});

test("⑯-상한없음 — 상한은 없앴다: 많이 사라져도 전부 대기에 오르고, 그래도 확인 전에는 하나도 안 지운다", async (t) => {
  const { 기록, conf, dir, 끝 } = await 판깔기();
  t.after(끝);
  const 지난날 = 며칠전(5);
  const 줄 = (no) => `${지난날},1,노래교실,M${String(no).padStart(3, "0")},이름,출석,,c1\n`;
  await fs.writeFile(path.join(dir, "출결_실명.csv"), CSV머리 + Array.from({ length: 20 }, (_, i) => 줄(i + 1)).join(""), "utf8");
  기록.응답 = [[]];
  기록.키 = 스냅([]);   /* 100% 사라짐 */
  const r = await 동기화(conf);
  assert.equal(r.삭제대기수, 20, "★ 상한 없이 전부 대기에 오른다");
  assert.equal(r.상한초과, undefined, "상한 필드는 없어졌다");
  assert.equal((await 파일(dir)).length, 20, "확인 전에는 한 줄도 안 지운다");
  const 키들 = (await 삭제대기목록(conf)).map((x) => x.키);
  assert.equal((await 지난삭제확정(conf, 키들)).지운수, 20);
  assert.equal((await 파일(dir)).length, 0);
});

test("⑱ S4 — 이어받기는 nextCursor 로 한다(같은 시각 묶음이 경계에 걸려도 안 빠진다) · 구 서버면 since=next", async (t) => {
  const { 기록, conf, 끝 } = await 판깔기();
  t.after(끝);
  const T = `${오늘()}T00:30:00.000Z`;
  기록.응답 = [
    () => ({ ok: true, rows: [행({ 회원번호: "M001", 기록시각: T })], truncated: true, next: T, nextCursor: `${T}|11` }),
    () => ({ ok: true, rows: [행({ 회원번호: "M002", 기록시각: T })], truncated: false, next: T, nextCursor: `${T}|12` }),
  ];
  const r = await 동기화(conf);
  assert.equal(기록.요청cursor[1], `${T}|11`, "★ 둘째 요청은 cursor=시각|id 여야 한다");
  assert.equal(기록.요청since[1], null, "cursor 를 쓰면 since 는 보내지 않는다");
  assert.equal(r.받은건수, 2, "★ 같은 시각의 두 번째 줄도 받았다");

  /* 구 서버 — nextCursor 가 없으면 예전대로 since=next */
  const T2 = `${오늘()}T01:00:00.000Z`;
  기록.응답 = [
    () => ({ ok: true, rows: [행({ 회원번호: "M001", 기록시각: T })], truncated: true, next: T }),
    () => ({ ok: true, rows: [행({ 회원번호: "M002", 기록시각: T2 })], truncated: false, next: T2 }),
  ];
  기록.요청since.length = 0; 기록.요청cursor.length = 0;
  const r2 = await 동기화(conf);
  assert.equal(기록.요청since[1], T);
  assert.equal(r2.받은건수, 2);
});
