/* 문자 자동발송 PC 쪽 결과 처리 시험 (2026-10-29, SMS-FLOW-REPORT R3·R4·D5 + PM 결정 '미발송 표시·이월 없음')
 *
 *  가짜 서버가 POST /api/sms/send-auto 응답을 두 형식으로 흉내 낸다.
 *    - 옛 형식(지금 저장소의 backend-base/worker/src/sms.js): 제외 = { 회원번호, 사유 }
 *    - 새 형식(w9-smsflow c3e2c0e 의 sms.js):               제외 = { 회원번호, 수업ID, 날짜, 사유, 코드 }
 *    - 불명확(502): { ok:false, 보낸수:0, 실패수:0, 발송확인불가:n, 제외, error }
 *  ★ 실제 문자는 나가지 않는다 — SENS 는 없고, 가짜 서버가 응답만 만든다. 번호는 존재하지 않는 대역이다.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { 자동발송, 장치상태, 기본발송금지, 발송금지중 } from "../src/auto.mjs";
import { 제외맞추기, 발송 } from "../src/send.mjs";
import * as state from "../src/state.mjs";
import * as 미발송 from "../src/missed.mjs";

const 오늘 = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const 어제 = () => new Date(Date.now() + 9 * 3600e3 - 86400e3).toISOString().slice(0, 10);
const 기록시각 = () => new Date(Math.max(Date.now() - 5 * 60e3, Date.parse(`${오늘()}T00:00:01+09:00`))).toISOString();

function 판(응답) {
  const 기록 = { 발송요청: [], 하트비트: [] };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (u.pathname === "/api/export/interventions") return res.end(JSON.stringify({ ok: true, rows: [], truncated: false, next: null }));
      if (u.pathname === "/api/sms/send-auto") {
        const messages = JSON.parse(body).messages;
        기록.발송요청.push(messages);
        const [status, j] = 응답(messages, 기록.발송요청.length);
        res.statusCode = status;
        return res.end(JSON.stringify(j));
      }
      if (u.pathname === "/api/sync/heartbeat") { 기록.하트비트.push(JSON.parse(body)); return res.end('{"ok":true}'); }
      res.statusCode = 404; res.end("{}");
    });
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tc-smspc-"));
    await fs.writeFile(path.join(dir, "회원명부.csv"),
      "회원번호,이름,전화번호,수신거부\nM001,가나다,01000000001,\nM002,라마바,01000000002,\nM003,사아자,01000000003,\n", "utf8");
    const conf = {
      기관: { 이름: "시험기관", 서버: `http://127.0.0.1:${srv.address().port}`, 동기화키: "tcsync_test" },
      폴더: { 경로: dir, 회원명부: "회원명부.csv" },
      문자: { 사용: true, 모의발송: false, 기본문구: "[{기관}] {이름} 님, 오늘 {수업} 못 오셨네요.",
              발송금지시간: { 시작: 0, 끝: 0 }, 자동발송: { 사용: true, 지연분: 0, 하루최대: 50 } },
    };
    resolve({ 기록, conf, dir, 끝: () => new Promise((r) => { srv.close(r); srv.closeAllConnections(); }) });
  }));
}
const 줄 = (회원번호, 수업ID = "c1", 수업명 = "노래교실", o = {}) => ({ 날짜: 오늘(), 회차: 1, 수업ID, 수업명, 회원번호,
  이름: { M001: "가나다", M002: "라마바", M003: "사아자" }[회원번호], 상태: "결석", 결석계: "", 기록시각: 기록시각(), ...o });
async function 이력(dir) {
  try {
    const [head, ...lines] = (await fs.readFile(path.join(dir, "문자_발송이력.csv"), "utf8")).replace(/^﻿/, "").trim().split(/\r?\n/);
    const cols = head.split(",");
    return lines.map((l) => Object.fromEntries(l.split(",").map((v, i) => [cols[i], v])));
  } catch { return []; }
}
const 보냄응답 = (messages, 제외 = []) => [200, { ok: true, 보낸수: messages.length - 제외.length, 실패수: 0, 발송확인불가: 0, 제외, requestId: "r1" }];

test("R3 새 형식: 같은 날 두 수업 결석 중 한쪽만 서버가 빼면, 나간 쪽은 '성공'·기억, 빠진 쪽만 '제외'", async (t) => {
  const p = await 판((m) => 보냄응답(m, [{ 회원번호: "M001", 수업ID: "c2", 날짜: 오늘(), 사유: "담당자가 이미 조치했습니다", 코드: "INTERVENED" }]));
  t.after(p.끝);
  const r = await 자동발송(p.conf, { 마지막: { 결합: [줄("M001", "c1", "노래교실"), 줄("M001", "c2", "서예교실")] } });
  assert.equal(r.보낸수, 1, JSON.stringify(r));
  const st = await state.읽기(p.conf);
  assert.ok(st.보낸것[`${오늘()}|노래교실|M001`], "실제로 나간 c1 은 보낸 것으로 기억");
  assert.ok(!st.보낸것[`${오늘()}|서예교실|M001`]);
  const h = await 이력(p.dir);
  assert.deepEqual(h.map((x) => [x.수업명, x.결과]).sort(), [["노래교실", "성공"], ["서예교실", "제외"]]);
  const 요약 = 미발송.요약(st, 오늘());
  assert.equal(요약.오늘.length, 0, "정당한 제외(조치)는 미발송이 아니다");
});

test("R3 옛 형식(회원번호만): 한 건이면 맞추고, 같은 회원번호가 여러 건이면 '확인필요'로 두고 기억하지 않는다", async () => {
  const 보낼것 = [줄("M001", "c1"), 줄("M001", "c2", "서예교실"), 줄("M002")];
  const { 맞음, 모호 } = 제외맞추기(보낼것, [{ 회원번호: "M001", 사유: "결석계가 제출되었습니다" }, { 회원번호: "M002", 사유: "이미 자동 발송된 분입니다" }]);
  assert.deepEqual([...맞음.keys()], [2]);
  assert.deepEqual([...모호].sort(), [0, 1]);
  const 새 = 제외맞추기(보낼것, [{ 회원번호: "M001", 수업ID: "c2", 날짜: 오늘(), 사유: "x", 코드: "INTERVENED" },
                               { 회원번호: "M001", 수업ID: "c1", 날짜: 오늘(), 사유: "요청 안 중복", 코드: "DUP_IN_REQUEST" }]);
  assert.deepEqual([...새.맞음.keys()], [1], "요청 안 중복은 나간 쪽을 가리키지 않는다");
  assert.equal(새.모호.size, 0);
});

test("R3 결합 중복 줄은 PC 가 한 줄만 서버에 보낸다", async (t) => {
  const p = await 판((m) => 보냄응답(m));
  t.after(p.끝);
  const r = await 자동발송(p.conf, { 마지막: { 결합: [줄("M001"), 줄("M001")] } });
  assert.equal(r.보낸수, 1);
  assert.equal(p.기록.발송요청[0].length, 1);
});

test("R4 발송확인불가: 실패가 아니라 '확인불가'로 적고 기억 — 다음 점검에 서버에 다시 묻지 않고 이력 줄도 늘지 않는다 · 화면 숫자에 반영", async (t) => {
  const p = await 판((m) => [502, { ok: false, 보낸수: 0, 실패수: 0, 발송확인불가: m.length, 제외: [], requestId: null, error: "발송 여부를 확인할 수 없습니다(2건) — 재발송하지 않습니다." }]);
  t.after(p.끝);
  const 상태 = { 마지막: { 결합: [줄("M001"), 줄("M002")] } };
  const r1 = await 자동발송(p.conf, 상태);
  assert.equal(r1.결과, "확인불가", JSON.stringify(r1));
  assert.equal(r1.확인불가수, 2);
  assert.equal(r1.보낸수, 0);
  const h1 = await 이력(p.dir);
  assert.deepEqual(h1.map((x) => x.결과), ["확인불가", "확인불가"]);
  const r2 = await 자동발송(p.conf, 상태);
  assert.equal(p.기록.발송요청.length, 1, "확인불가 건은 다시 묻지 않는다");
  assert.equal(r2.보낸수, 0);
  assert.equal((await 이력(p.dir)).length, 2, "이력 CSV 에 줄이 쌓이지 않는다");
  /* 발송() 을 직접 불러도(화면의 [지금 한 번]·수동 선택 경로) 확인불가 건은 서버에 다시 보내지 않는다 */
  const 직접 = await 발송(p.conf, [{ to: "01000000001", content: "x", 회원번호: "M001", 날짜: 오늘(), 수업명: "노래교실", 수업ID: "c1" }], "자동");
  assert.equal(직접.중복건너뜀, 1); assert.equal(p.기록.발송요청.length, 1);
  const 장치 = await 장치상태(p.conf, {});
  assert.equal(장치.오늘확인불가수, 2);
  assert.equal(장치.오늘보낸수, 0, "확인불가는 '보낸 수'와 따로 센다");
  const 요약 = 미발송.요약(await state.읽기(p.conf), 오늘());
  assert.equal(요약.오늘확인불가수, 2); assert.equal(요약.오늘미발송수, 0, "확인불가는 미발송과 구분");
});

test("R4 서버 '이미 자동 발송' 은 보낸 것으로 기억해 다시 묻지 않고, 같은 '제외' 줄은 한 번만 적는다", async (t) => {
  const p = await 판((m) => 보냄응답(m, m.map((x) => x.회원번호 === "M001"
    ? { 회원번호: "M001", 수업ID: "c1", 날짜: 오늘(), 사유: "이미 자동 발송된 분입니다", 코드: "ALREADY_AUTO_SENT" }
    : { 회원번호: x.회원번호, 수업ID: "c1", 날짜: 오늘(), 사유: "출석체크 후 90분이 아직 지나지 않았습니다", 코드: "TOO_EARLY" })));
  t.after(p.끝);
  const 상태 = { 마지막: { 결합: [줄("M001"), 줄("M002")] } };
  await 자동발송(p.conf, 상태);
  await 자동발송(p.conf, 상태);
  assert.deepEqual(p.기록.발송요청.map((m) => m.map((x) => x.회원번호)), [["M001", "M002"], ["M002"]], "이미 발송 건은 두 번째에 묻지 않는다");
  const h = await 이력(p.dir);
  assert.equal(h.filter((x) => x.회원번호 === "M002").length, 1, "같은 제외 사유 줄은 한 번만");
  const st = await state.읽기(p.conf);
  assert.equal(미발송.요약(st, 오늘()).오늘.length, 0, "지연 미달(TOO_EARLY)은 아직 '대기' — 미발송 아님");
});

test("D5 발송금지시간 기본값은 서버·예시 설정과 같은 21~8 이고, 설정 파일 값이 있으면 그 값을 쓴다", async () => {
  assert.deepEqual({ ...기본발송금지 }, { 시작: 21, 끝: 8 });
  const ex = JSON.parse(await fs.readFile(new URL("../config.example.json", import.meta.url), "utf8"));
  assert.deepEqual(ex.문자.발송금지시간, { 시작: 21, 끝: 8 });
  assert.equal(발송금지중({ 문자: { 발송금지시간: { 시작: 0, 끝: 24 } } }), true, "설정값 우선(하루 종일 금지)");
  assert.equal(발송금지중({ 문자: { 발송금지시간: { 시작: 0, 끝: 0 } } }), false, "설정값 우선(금지 없음)");
  const web = await fs.readFile(new URL("../src/web.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(web, /시작: 18, 끝: 9/);
});

test("미발송: 하루 한도로 못 나간 건은 사유와 함께 '미발송' · 화면 요약·하트비트 이유에 건수 · 전화번호 없음", async (t) => {
  const p = await 판((m) => 보냄응답(m));
  t.after(p.끝);
  p.conf.문자.자동발송.하루최대 = 1;
  const r = await 자동발송(p.conf, { 마지막: { 결합: [줄("M001"), 줄("M002"), 줄("M003")] } });
  assert.equal(r.보낸수, 1); assert.equal(r.미발송수, 2);
  const st = await state.읽기(p.conf);
  const 요약 = 미발송.요약(st, 오늘());
  assert.equal(요약.오늘미발송수, 2);
  assert.ok(요약.오늘.every((x) => /하루 한도/.test(x.사유) && x.이름 && x.수업명 && x.날짜));
  assert.doesNotMatch(JSON.stringify(요약), /0100000/, "미발송 목록에 전화번호가 없다");
  assert.match(요약.안내, /자동으로 다시 보내지 않습니다/);
  const 장치 = await 장치상태(p.conf, {});
  assert.equal(장치.오늘미발송수, 2);
  assert.match(장치.이유, /미발송 오늘 2건/);
  /* 한도가 찬 뒤 점검: 서버에 묻지 않고 그대로 미발송 */
  const r2 = await 자동발송(p.conf, { 마지막: { 결합: [줄("M001"), 줄("M002"), 줄("M003")] } });
  assert.equal(p.기록.발송요청.length, 1); assert.match(r2.이유, /미발송/);
});

test("미발송: 서버 한도(DAILY_CAP)·문구 불일치는 미발송, 정정(NOT_ABSENT)은 기록에서 빠진다", async (t) => {
  const p = await 판((m) => [200, { ok: true, 보낸수: 0, 실패수: 0, 발송확인불가: 0, requestId: null, 제외: [
    { 회원번호: "M001", 수업ID: "c1", 날짜: 오늘(), 사유: "오늘 상한 3건에 도달했습니다", 코드: "DAILY_CAP" },
    { 회원번호: "M002", 수업ID: "c1", 날짜: 오늘(), 사유: "문구가 기관 틀과 다릅니다", 코드: "TEMPLATE_MISMATCH" },
    { 회원번호: "M003", 수업ID: "c1", 날짜: 오늘(), 사유: "지금은 결석이 아닙니다", 코드: "NOT_ABSENT" }] }]);
  t.after(p.끝);
  await 자동발송(p.conf, { 마지막: { 결합: [줄("M001"), 줄("M002"), 줄("M003")] } });
  const 요약 = 미발송.요약(await state.읽기(p.conf), 오늘());
  assert.deepEqual(요약.오늘.map((x) => [x.이름, x.상태]).sort(), [["가나다", "미발송"], ["라마바", "미발송"]]);
  assert.match(요약.오늘.find((x) => x.이름 === "가나다").사유, /하루 한도/);
  assert.match(요약.오늘.find((x) => x.이름 === "라마바").사유, /서버 거절/);
});

test("이월 없음: 어제 못 나간 결석은 오늘 점검 때 보내지 않고 '어제 미발송'으로만 보인다", async (t) => {
  const p = await 판((m) => 보냄응답(m));
  t.after(p.끝);
  /* 어제 점검이 한 번 돌았고(대기로 잡힘) 그 뒤 PC 가 꺼졌다 */
  const st = await state.읽기(p.conf);
  미발송.점검표시(st, 어제());
  미발송.적기(st, 줄("M001", "c1", "노래교실", { 날짜: 어제() }), "대기");
  미발송.적기(st, 줄("M002", "c1", "노래교실", { 날짜: 어제() }), "대기", 미발송.사유.금지);
  await state.쓰기(p.conf, st);
  /* 오늘 동기화된 결합에 어제 결석 줄이 남아 있어도 */
  const r = await 자동발송(p.conf, { 마지막: { 결합: [줄("M001", "c1", "노래교실", { 날짜: 어제() }), 줄("M002", "c1", "노래교실", { 날짜: 어제() })] } });
  assert.equal(p.기록.발송요청.length, 0, "어제 건은 서버에 보내지 않는다");
  assert.equal(r.보낸수, 0);
  const 요약 = 미발송.요약(await state.읽기(p.conf), 오늘());
  assert.equal(요약.어제미발송수, 2);
  assert.deepEqual(요약.어제.map((x) => x.사유).sort(), [미발송.사유.멈춤, 미발송.사유.금지].sort());
  const 장치 = await 장치상태(p.conf, {});
  assert.equal(장치.어제미발송수, 2);
});

test("PC 꺼짐: 어제 점검이 한 번도 없었으면 어제 대상 결석을 'PC 꺼짐' 미발송으로 남기고, 점검이 있었으면 덧붙이지 않는다", () => {
  const 후보 = [{ 날짜: 어제(), 수업명: "노래교실", 수업ID: "c1", 회원번호: "M001", 이름: "가나다" }];
  const 꺼짐 = { 보낸것: {} };
  assert.equal(미발송.어제누락(꺼짐, 어제(), 후보), 1);
  assert.equal(미발송.요약(꺼짐, 오늘()).어제[0].사유, 미발송.사유.꺼짐);
  const 켜짐 = { 보낸것: {}, 점검일: { [어제()]: new Date().toISOString() } };
  assert.equal(미발송.어제누락(켜짐, 어제(), 후보), 0);
  const 보냄 = { 보낸것: { [`${어제()}|노래교실|M001`]: "x" } };
  assert.equal(미발송.어제누락(보냄, 어제(), 후보), 0, "이미 보낸 건은 미발송이 아니다");
});

test("발송금지시간: 기다리던 오늘 건에 '발송금지시간' 사유가 붙고, 날이 바뀌면 그 사유로 미발송이 된다", async (t) => {
  const p = await 판((m) => 보냄응답(m));
  t.after(p.끝);
  p.conf.문자.자동발송.지연분 = 600;   /* 아직 보낼 때가 아님 → 대기 */
  await 자동발송(p.conf, { 마지막: { 결합: [줄("M001")] } });
  p.conf.문자.발송금지시간 = { 시작: 0, 끝: 24 };
  const r = await 자동발송(p.conf, { 마지막: { 결합: [줄("M001")] } });
  assert.match(r.이유, /발송금지시간/);
  const st = await state.읽기(p.conf);
  assert.equal(미발송.요약(st, 오늘()).오늘[0].사유, 미발송.사유.금지);
  const 내일 = new Date(Date.parse(오늘() + "T00:00:00Z") + 86400e3).toISOString().slice(0, 10);
  미발송.마감(st, 내일);
  const 요약 = 미발송.요약(st, 내일);
  assert.equal(요약.어제미발송수, 1); assert.equal(요약.어제[0].사유, 미발송.사유.금지);
  assert.equal(p.기록.발송요청.length, 0);
});

test("하트비트: 새 필드(오늘미발송수 등)를 함께 보내도 기존 필드는 그대로다(서버는 아는 칸만 읽는다)", async () => {
  const src = await fs.readFile(new URL("../../backend-base/worker/src/export.js", import.meta.url), "utf8").catch(() => "");
  if (src) {
    /* 지금 서버는 자동발송 객체에서 사용·로컬정지·마지막점검·오늘보낸수·이유만 읽는다 — 모르는 칸은 무시된다. */
    const 블록 = src.slice(src.indexOf("const au = body?.자동발송"), src.indexOf("} : null;", src.indexOf("const au = body?.자동발송")));
    for (const 칸 of ["오늘미발송수", "어제미발송수", "오늘확인불가수"]) assert.ok(!블록.includes(칸), `${칸} 은 서버가 아직 모르는 칸`);
    assert.match(블록, /au\.이유/, "미발송 요약 문장은 이미 저장되는 '이유' 칸으로도 간다");
  }
  const 장치 = await 장치상태({ 폴더: { 경로: os.tmpdir() + "/tc-none-" + Date.now() }, 문자: {} }, {});
  for (const 칸 of ["사용", "로컬정지", "마지막점검", "오늘보낸수", "이유", "오늘미발송수", "어제미발송수", "오늘확인불가수"]) assert.ok(칸 in 장치, 칸);
});
