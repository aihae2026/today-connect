/* 담당자 화면 재현 시험 — 2026-09-03 묶음 D2 의 D-2 · D-3 를 덮는다.
 *
 * D-2  /api/state 만 try/catch 가 없었다. express 4 는 async 핸들러의 거부를 잡지 못하므로
 *      conf 에 '문자' 절이 없는 설정으로 화면을 열면 문구만들기() 가 conf.문자.기본문구 에서 터져
 *      unhandledRejection → 상주 프로세스가 통째로 죽었다(동기화·자동발송까지 멈춘다).
 * D-3  임의발송 명단을 '결합'(오늘치)으로 만들어 오늘 수업이 없으면 명단이 0개였다.
 *      결정 ⓑ 로 sync.mjs 가 '명단'(누적)을 신설했고, web.mjs 는 그것을 우선 쓰되
 *      옛 상태 파일이라 '명단'이 없으면 '결합'으로 물러나며 명단누적:false 로 알린다.
 *
 * ★ 모의(mock)를 끼우지 않는다. 진짜 express 앱을 127.0.0.1 의 빈 포트에 띄우고 fetch 로 부른다.
 * ★ 문자는 한 통도 나가지 않는다 — 문자 절이 없거나 모의발송 이다.
 *
 * 실행 : agent/ 에서  node --test
 *   (★ `node --test test/` 는 Node 26 에서 test 를 모듈로 해석해 MODULE_NOT_FOUND 로 죽는다.)
 */
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { 화면열기 } from "../src/web.mjs";

const 오늘 = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

/** 화면열기 는 conf.화면.포트 를 그대로 listen 한다(0 은 8788 로 떨어진다) — 빈 포트를 먼저 찾아 넘긴다. */
async function 빈포트() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

async function 판깔기(t, conf추가 = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tc-web-"));
  /* 시험용 가짜 명부. 실제 회원 정보가 아니다 — 번호도 존재하지 않는 대역이다. */
  await fs.writeFile(path.join(dir, "회원명부.csv"),
    "회원번호,이름,전화번호,수신거부\nM001,가나다,01000000001,\nM002,라마바,01000000002,\nM003,사아자,,\n", "utf8");
  const port = await 빈포트();
  const conf = {
    기관: { 이름: "시험기관" },
    폴더: { 경로: dir, 회원명부: "회원명부.csv" },
    화면: { 포트: port },
    ...conf추가,
  };
  const 상태 = { 마지막: null, 오류: null, 자동: null };
  const app = 화면열기(conf, 상태);
  await new Promise((r) => app.서버.once("listening", r));
  t.after(() => new Promise((r) => app.서버.close(r)));

  /* 이 시험이 잡으려는 것이 바로 '잡히지 않은 거부' 다 — 하나라도 나면 실패로 만든다. */
  const 거부 = [];
  const 듣기 = (e) => 거부.push(e);
  process.on("unhandledRejection", 듣기);
  t.after(() => process.off("unhandledRejection", 듣기));

  const 부르기 = async (p, init) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, init);
    return { status: r.status, body: await r.json() };
  };
  return { conf, 상태, 부르기, 거부, dir };
}

/* 오늘 결석 한 줄 + 누적 명단(오늘 수업이 없는 반 포함). */
const 오늘결합 = () => [{ 날짜: 오늘(), 회차: 36, 수업명: "노래교실", 회원번호: "M001", 이름: "가나다",
                          상태: "결석", 결석계: "", 기록시각: `${오늘()}T00:10:00.000Z` }];
const 누적명단 = () => [
  { 수업명: "노래교실", 회원번호: "M001", 이름: "가나다", 전화번호: "01000000001", 수신거부: false, 번호있음: true },
  { 수업명: "노래교실", 회원번호: "M002", 이름: "라마바", 전화번호: "01000000002", 수신거부: false, 번호있음: true },
  { 수업명: "실버요가", 회원번호: "M003", 이름: "사아자", 전화번호: "", 수신거부: false, 번호있음: false },
];
const 명부요약 = () => ({
  M001: { 이름: "가나다", 수신거부: false, 번호있음: true },
  M002: { 이름: "라마바", 수신거부: false, 번호있음: true },
  M003: { 이름: "사아자", 수신거부: false, 번호있음: false },
});

test("D-2 — '문자' 절이 없는 설정으로 /api/state 를 불러도 프로세스가 죽지 않고 화면이 뜬다", async (t) => {
  const { 상태, 부르기, 거부 } = await 판깔기(t);          /* conf.문자 없음 */
  상태.마지막 = { 마지막동기화: new Date().toISOString(), 건수: 1, 미상: [],
                  후보: [{ ...오늘결합()[0], 전화번호: "01000000001", 기준시각: `${오늘()}T00:10:00.000Z` }],
                  결합: 오늘결합(), 명단: 누적명단(), 명부요약: 명부요약() };

  const r = await 부르기("/api/state");
  /* 예전에는 여기서 conf.문자.기본문구 로 터져 응답이 아예 없었고 unhandledRejection 이 났다. */
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(거부.length, 0, "잡히지 않은 거부가 있으면 상주 프로세스가 죽는다");
  assert.equal(r.status, 200, "문자 절이 없어도(=문자 꺼짐) 화면 상태는 만들어져야 한다");
  assert.equal(r.body.ok, true);
  assert.equal(r.body.문자.사용, false);
  assert.equal(r.body.후보.length, 1);
  assert.equal(r.body.후보[0].문구, "", "기본문구가 없으면 문구는 비운다(버튼은 어차피 잠긴다)");
  assert.equal(r.body.후보[0].키, `${오늘()}|노래교실|M001`, "발송키는 서버가 내려준다(D-4)");
});

test("옛 SENS 자격이 설정에 남아 있으면 /api/state 가 **키 이름만** 알린다 — 값은 절대 안 나간다", async (t) => {
  /* 시험용 가짜 자격. 실제 값이 아니다. */
  const { 부르기 } = await 판깔기(t, {
    문자: {
      사용: false, 기본문구: "[{기관}] {이름}",
      serviceId: "ncp:sms:kr:000000:test", accessKey: "AAAA0000TEST", secretKey: "SSSS0000TEST",
      발신번호: "",                       /* 빈 칸은 자격이 아니라 흔적일 뿐 — 세지 않는다 */
    },
  });

  const r = await 부르기("/api/state");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.옛자격, ["serviceId", "accessKey", "secretKey"],
    "값이 들어 있는 키 이름만, 빈 칸(발신번호)은 빼고 알린다");

  /* ★ 이 시험의 진짜 목적 — 화면으로 가는 응답 어디에도 자격 **값**이 실리면 안 된다.
     담당자 브라우저와 그 캐시로 평문이 한 곳 더 늘어나는 것을 막는다. */
  const 본문 = JSON.stringify(r.body);
  for (const 값 of ["ncp:sms:kr:000000:test", "AAAA0000TEST", "SSSS0000TEST"]) {
    assert.ok(!본문.includes(값), `자격 값이 응답에 실렸다: ${값}`);
  }
});

test("옛 자격이 없으면 옛자격은 빈 배열이다 — 멀쩡한 설정에 빨간 배너를 띄우지 않는다", async (t) => {
  const { 부르기 } = await 판깔기(t, { 문자: { 사용: false, 기본문구: "[{기관}] {이름}" } });
  const r = await 부르기("/api/state");
  assert.deepEqual(r.body.옛자격, []);
});

test("D-2 곁 — 라우트 안에서 무엇이 터져도 500 JSON 으로 답하고 프로세스는 산다", async (t) => {
  const { 상태, 부르기, 거부 } = await 판깔기(t, { 문자: { 사용: false, 기본문구: "[{기관}] {이름}" } });
  /* 후보에 getter 로 폭탄을 심는다 — 상태를 만드는 어느 자리에서든 예외가 날 수 있다는 가정. */
  상태.마지막 = { 후보: [{ get 회원번호() { throw new Error("시험용 폭탄"); } }], 결합: [], 명단: [] };

  const r = await 부르기("/api/state");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(거부.length, 0);
  assert.equal(r.status, 500);
  assert.equal(r.body.ok, false);
  assert.match(r.body.error, /시험용 폭탄/, "화면이 이유를 보여 줄 수 있어야 한다");

  /* 같은 프로세스에서 다음 요청이 멀쩡히 된다 — 죽지 않았다는 증거. */
  상태.마지막 = null;
  const r2 = await 부르기("/api/state");
  assert.equal(r2.status, 200);
});

test("D-3 — 임의발송 명단은 '명단'(누적)에서 만든다: 오늘 수업이 없는 반도 나온다", async (t) => {
  const { 상태, 부르기 } = await 판깔기(t, { 문자: { 사용: false, 기본문구: "[{기관}] {이름}" } });
  상태.마지막 = { 후보: [], 결합: 오늘결합(), 명단: 누적명단(), 명부요약: 명부요약() };

  const { body } = await 부르기("/api/state");
  assert.equal(body.명단누적, true);
  const 반 = Object.fromEntries(body.명단.map((c) => [c.수업명, c.사람]));
  assert.deepEqual(Object.keys(반).sort(), ["노래교실", "실버요가"], "오늘 기록이 없는 실버요가도 명단에 있어야 한다");
  assert.equal(반.노래교실.length, 2, "오늘 결석한 분(M001)만이 아니라 누적 참여자 전부");
  assert.equal(반.실버요가[0].번호있음, false);
  /* 전화번호는 화면으로 내려가지 않는다 — 뒷자리조차. */
  for (const c of body.명단) for (const p of c.사람) assert.equal("전화번호" in p, false);
});

test("D-3 곁 — '명단'이 없는 옛 상태면 '결합'으로 물러나고 명단누적:false 로 알린다 · 동기화 전이면 null", async (t) => {
  const { 상태, 부르기 } = await 판깔기(t, { 문자: { 사용: false, 기본문구: "[{기관}] {이름}" } });

  /* 아직 동기화가 한 번도 안 됐다 — '오늘치로 물러난' 것이 아니므로 안내를 띄우면 안 된다. */
  let { body } = await 부르기("/api/state");
  assert.equal(body.명단누적, null);
  assert.deepEqual(body.명단, []);

  /* 옛 상태 파일 — 명단 필드가 없다. */
  상태.마지막 = { 후보: [], 결합: 오늘결합(), 명부요약: 명부요약() };
  ({ body } = await 부르기("/api/state"));
  assert.equal(body.명단누적, false, "화면이 '오늘 기록만 보입니다 — 동기화를 한 번 더' 를 띄울 근거");
  assert.deepEqual(body.명단.map((c) => c.수업명), ["노래교실"]);
  assert.equal(body.명단[0].사람.length, 1);
});

test("D-3 곁 — 임의발송(모의)은 누적 명단의 사람에게 나가고, 오늘 결석 중복 기억에는 남지 않는다", async (t) => {
  const { 상태, 부르기, dir } = await 판깔기(t, {
    문자: { 사용: true, 모의발송: true, 기본문구: "[{기관}] {이름}", 발송금지시간: { 시작: 0, 끝: 0 } },
  });
  상태.마지막 = { 후보: [], 결합: [], 명단: 누적명단(), 명부요약: 명부요약() };   /* 오늘 기록 없음 */

  const r = await 부르기("/api/send-free", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ 회원번호들: ["M001", "M002", "M003"], 문구: "{이름} 님, 이번 주 노래교실은 휴강입니다.", 수업명: "노래교실" }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.결과, "모의", "실발송 경로로 새면 안 된다");
  assert.equal(r.body.보낸수, 2);
  assert.equal(r.body.건너뛴수, 1, "번호 없는 M003 은 서버가 건너뛴다");

  const st = JSON.parse(await fs.readFile(path.join(dir, ".동기화상태.json"), "utf8").catch(() => "{}"));
  assert.deepEqual(Object.keys(st.보낸것 || {}), []);
  assert.deepEqual(Object.keys(st.모의보낸것 || {}), [], "날짜 없는 임의발송은 중복 판정 대상이 아니다");
});


/* ═══ 2026-09-08 — 연락 메모 (이 PC 에만 남는다) ═════════════════════════════
   서버에는 개입 **내용**을 담을 칸이 없다(1단계 결정 · 민감정보 범주). 담당자가 통화 내용을
   적을 곳은 여기뿐이고, 그 파일은 이 PC 를 떠나지 않는다.
   여기서 지키려는 것: 덧붙이기(이력) · 200자 상한 · 응답에 본문을 되돌려 주지 않음. */

const 메모CSV = async (dir) => {
  const raw = await fs.readFile(path.join(dir, "연락메모.csv"), "utf8");
  const [머리, ...줄] = raw.replace(/^\ufeff/, "").trim().split(/\r?\n/);
  return { 머리, 줄, raw };
};

test("메모는 연락메모.csv 에 덧붙는다 — 두 번 적으면 두 줄이다(덮어쓰지 않는다)", async (t) => {
  const { 부르기, 거부, dir } = await 판깔기(t);

  let r = await 부르기("/api/memo", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ 결석일: 오늘(), 수업명: "노래교실", 회원번호: "M001",
                           이름: "가나다", 메모: "전화 안 받으심. 오후에 다시." }),
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  /* ★ 본문을 되돌려 주지 않는다 — 되돌려 주면 브라우저 개발자 도구·확장이 한 번 더 들고 있게 된다. */
  assert.equal(r.body.메모, undefined, "응답에 메모 본문이 실리면 안 된다");
  assert.match(String(r.body.적은시각 || ""), /^\d{4}-\d{2}-\d{2}T/);

  let { 머리, 줄 } = await 메모CSV(dir);
  assert.match(머리, /적은시각.*결석일.*수업명.*회원번호.*이름.*메모/, 머리);
  assert.equal(줄.length, 1);

  await 부르기("/api/memo", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ 결석일: 오늘(), 수업명: "노래교실", 회원번호: "M001",
                           이름: "가나다", 메모: "따님과 통화. 다음 주 복귀 예정." }),
  });
  ({ 줄 } = await 메모CSV(dir));
  assert.equal(줄.length, 2, "이력이라 덧붙는다 — 어제 메모를 오늘 것이 덮으면 안 된다");
  assert.equal(거부.length, 0);
});

test("메모 방어 — 빈 메모·회원번호 없음·200자 초과는 400", async (t) => {
  const { 부르기, dir } = await 판깔기(t);
  const 보내기 = (b) => 부르기("/api/memo", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b),
  });

  let r = await 보내기({ 회원번호: "M001", 메모: "   " });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /비어/);

  r = await 보내기({ 메모: "내용은 있는데 회원번호가 없다" });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /회원번호/);

  r = await 보내기({ 회원번호: "M001", 메모: "가".repeat(201) });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /200자/);

  r = await 보내기({ 회원번호: "M001", 메모: "가".repeat(200) });
  assert.equal(r.status, 200, "딱 200자는 통과해야 한다");

  const { 줄 } = await 메모CSV(dir);
  assert.equal(줄.length, 1, "거부된 요청은 파일에 한 줄도 남기지 않는다");
});

test("/api/state 는 메모 상한과 개입 상태를 화면에 알려 준다", async (t) => {
  const { 상태, 부르기 } = await 판깔기(t, { 문자: { 사용: false, 기본문구: "[{기관}] {이름} 님" } });
  상태.마지막 = {
    마지막동기화: new Date().toISOString(), 건수: 1, 후보수: 1,
    개입오류: "서버가 개입 기록을 주지 않았습니다.",
    결합: 오늘결합(), 명단: 누적명단(), 명부요약: 명부요약(),
    후보: [{ 날짜: 오늘(), 수업명: "노래교실", 회원번호: "M001", 이름: "가나다",
             전화번호: "01000000001", 개입있음: true,
             개입내용: { 조치: "연락함", 기록시각: `${오늘()}T01:32:00.000Z` } }],
  };
  const r = await 부르기("/api/state");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.메모상한, 200);
  assert.match(r.body.개입오류, /개입 기록/, "못 받았으면 그 문장이 화면에 그대로 가야 한다");
  assert.equal(r.body.후보[0].개입있음, true);
  assert.equal(r.body.후보[0].개입내용.조치, "연락함");
  /* 전화번호 원문은 여전히 나가지 않는다 — 뒷자리만. */
  assert.equal(r.body.후보[0].전화번호, undefined);
  assert.match(r.body.후보[0].전화뒷자리, /^\*\*\*\*-/);
});

/* ═══ 지난 날짜 삭제 확인 API (2026-10-13 PM 결정) ═══════════════════════════════ */
import http from "node:http";
const 원요청 = (port, p, { method = "POST", headers = {}, body } = {}) => new Promise((res, rej) => {
  const data = body === undefined ? "" : JSON.stringify(body);
  const req = http.request({ host: "127.0.0.1", port, path: p, method,
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), ...headers } }, (r) => {
    let b = ""; r.on("data", (c) => (b += c)); r.on("end", () => { let j = {}; try { j = JSON.parse(b); } catch {} res({ status: r.statusCode, body: j }); });
  });
  req.on("error", rej); req.end(data);
});
async function 대기깔기(dir) {
  const 지난날 = new Date(Date.now() + 9 * 3600e3 - 5 * 86400e3).toISOString().slice(0, 10);
  await fs.writeFile(path.join(dir, "출결_실명.csv"),
    "날짜,회차,수업명,회원번호,이름,상태,결석계,수업ID\n" +
    `${지난날},1,노래교실,M001,가나다,결석,,c1\n${지난날},1,노래교실,M002,라마바,출석,,c1\n`, "utf8");
  const 키 = (no) => `c1\u001f${지난날}\u001f${no}`;
  const 대기 = Object.fromEntries(["M001", "M002"].map((no) => [키(no),
    { 날짜: 지난날, 수업명: "노래교실", 회원번호: no, 수업ID: "c1", 이름: no === "M001" ? "가나다" : "라마바", 상태: "결석", 등록: "2026-10-13T00:00:00.000Z" }]));
  await fs.writeFile(path.join(dir, ".동기화상태.json"), JSON.stringify({ 보낸것: {}, 처음본시각: { [`${지난날}|노래교실|M001`]: "x" }, 삭제대기: 대기 }), "utf8");
  return { 키 };
}
const csv줄 = async (dir) => (await fs.readFile(path.join(dir, "출결_실명.csv"), "utf8")).trim().split(/\r?\n/).length - 1;

test("지난 날짜 삭제 확인 — /api/state 가 대기 목록을 주고, [삭제] 는 키들을 실어야만 그 줄을 지운다 · [나중에] 는 유지", async (t) => {
  const { 부르기, dir } = await 판깔기(t);
  const { 키 } = await 대기깔기(dir);
  const s = await 부르기("/api/state");
  assert.equal(s.body.삭제대기.length, 2);
  assert.deepEqual(s.body.삭제대기.map((x) => x.이름), ["가나다", "라마바"], "실명은 이 PC 화면에 보인다");

  const 본문 = (b) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
  assert.equal((await 부르기("/api/past-deletes/confirm", 본문({}))).status, 400, "★ 키들 없이는 지우지 않는다");
  assert.equal(await csv줄(dir), 2);

  const later = await 부르기("/api/past-deletes/later", 본문({}));
  assert.equal(later.status, 200);
  assert.equal(await csv줄(dir), 2, "★ [나중에] 는 지우지 않는다");
  assert.ok((await 부르기("/api/state")).body.삭제대기미룸, "미룬 시각이 화면 상태에 실린다");

  const ok = await 부르기("/api/past-deletes/confirm", 본문({ 키들: [키("M001")] }));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.지운수, 1);
  assert.equal(await csv줄(dir), 1, "★ [삭제] 로 고른 줄만 지운다");
  assert.equal((await 부르기("/api/state")).body.삭제대기.length, 1);
});

test("지난 날짜 삭제 확인 — 로컬 API 보호: 다른 Origin · 다른 Host 는 403", async (t) => {
  const { conf, dir } = await 판깔기(t);
  const { 키 } = await 대기깔기(dir);
  const port = conf.화면.포트;
  const 남의출처 = await 원요청(port, "/api/past-deletes/confirm", { headers: { Origin: "https://evil.example" }, body: { 키들: [키("M001")] } });
  assert.equal(남의출처.status, 403, "★ 다른 웹사이트에서 보낸 요청은 막는다");
  const 남의호스트 = await 원요청(port, "/api/past-deletes/confirm", { headers: { Host: "evil.example" }, body: { 키들: [키("M001")] } });
  assert.equal(남의호스트.status, 403, "★ DNS 리바인딩(다른 Host) 요청도 막는다");
  const 미룸 = await 원요청(port, "/api/past-deletes/later", { headers: { Origin: "https://evil.example" }, body: {} });
  assert.equal(미룸.status, 403);
  assert.equal(await csv줄(dir), 2, "막힌 요청은 아무것도 지우지 않았다");
  const 같은출처 = await 원요청(port, "/api/past-deletes/confirm", { headers: { Origin: `http://127.0.0.1:${port}` }, body: { 키들: [키("M001")] } });
  assert.equal(같은출처.status, 200, "대조군 — 이 PC 화면(같은 출처)은 된다");
});
