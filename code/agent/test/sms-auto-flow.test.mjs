/* 기관 PC 프로그램(agent) 자동발송 → 실제 Worker 런타임(로컬 workerd) → 가짜 SENS 끝-끝 시험
 * 2026-10-29 w9-smsflow
 *
 *   agent 의 auto.mjs·send.mjs·server.mjs(got) 를 그대로 부르고, 서버는 backend-base/worker 를 로컬
 *   workerd 로 띄운 것(sms-flow-harness.mjs)이다. SENS 는 그 판의 outboundService 가짜다.
 *   ★ 모의발송을 끄고(실발송 경로) 돌리지만 실제 문자는 한 통도 나가지 않는다 — 워커의 바깥 fetch 가
 *     전부 가짜 SENS 로 간다. 명부의 번호는 존재하지 않는 대역이다.
 *
 *   - 수신거부·번호 없음·번호 오류는 PC 가 빼고, 문자 기능 꺼짐이면 서버를 부르지 않는다
 *   - 다시 점검해도 재발송 없음 · PC 기억 파일을 지워도 서버가 막는다
 *   - 결합에 같은 결석 줄이 두 번 → 1건
 *   - 불명확(5xx) 뒤 재점검 → 재발송 없음 / 확정 거절(400) 뒤 재점검 → 1건
 *   - 같은 동기화 키를 쓰는 PC 두 대가 동시에 점검 → 1건
 *   - PC 꺼짐 후 재개: 전날 결석은 보내지 않고, 오늘 밀린 건은 한 요청으로 몰아서(서버 한도까지) 보낸다
 *   - 서버에서 자동발송을 끄면 PC 설정이 켜져 있어도 나가지 않는다
 *
 * 실행: agent/ 에서  node --test test/sms-auto-flow.test.mjs   (backend-base/worker/node_modules 필요)
 */
import nodeTest from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { 자동발송 } from "../src/auto.mjs";
import * as state from "../src/state.mjs";
import { 정책받기 } from "../src/server.mjs";
/* 서버 판(miniflare·esbuild)은 backend-base/worker/node_modules 에 있다. 그 의존성이 없는 자리에서
   agent/ 의 `node --test` 가 이 파일을 자동으로 집어도 깨지지 않도록, 없으면 건너뛴다(사유를 남긴다). */
let H = null, 없음 = "";
try { H = await import("../../backend-base/worker/test/sms-flow-harness.mjs"); }
catch (e) { if (e?.code !== "ERR_MODULE_NOT_FOUND") throw e; 없음 = "backend-base/worker 의존성 없음(그 폴더에서 npm ci): " + e.message; }
const test = H ? nodeTest : (name, fn) => nodeTest(name, { skip: 없음 }, fn);
const { startFlow, setPolicy, seedAbsent, logRows, kst } = H || {};

let flow;
if (H) {
  nodeTest.before(async () => {
    flow = await startFlow();
    await setPolicy(flow, "A", { auto_on: true, delay_min: 60, daily_max: 50 });
  });
  nodeTest.after(async () => { await flow?.close(); });
}

const 세시간전 = () => new Date(Date.now() - 180 * 60e3).toISOString();
const 번호 = (no) => "010000" + String(no).replace(/\D/g, "").padStart(5, "0");

/** PC 한 대 — 자기 폴더·명부·설정. */
async function PC(명부줄, 문자 = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tc-smsflow-pc-"));
  await fs.writeFile(path.join(dir, "회원명부.csv"),
    "회원번호,이름,전화번호,수신거부\n" + 명부줄.map((r) => r.join(",")).join("\n") + "\n", "utf8");
  const conf = {
    기관: { 이름: "시험기관", 서버: flow.url, 동기화키: flow.insts.A.syncKey },
    폴더: { 경로: dir, 회원명부: "회원명부.csv" },
    문자: {
      사용: true, 모의발송: false,
      기본문구: "[{기관}] {이름} 님, 오늘 {수업} 못 오셨네요.",
      발송금지시간: { 시작: 0, 끝: 0 },
      자동발송: { 사용: true, 지연분: 60, 하루최대: 50 },
      ...문자,
    },
  };
  /* 운영 PC 와 같은 순서 — 동기화 때 서버 규칙의 기본문구를 받아 쓴다(index.mjs 규칙받기).
     서버는 이 문구 틀과 일치하는 문구만 보낸다(2026-10-29 R2). 옛 문구를 시험하려면 문자.옛문구 를 준다. */
  if (!문자.옛문구) conf.문자.기본문구 = (await 정책받기(conf)).기본문구;
  return { conf, dir };
}
const 결석줄 = (no, o = {}) => ({ 날짜: kst(0), 회차: 1, 수업ID: "c1", 수업명: "노래교실", 회원번호: no,
  이름: "이름" + no, 상태: "결석", 결석계: "", 기록시각: 세시간전(), ...o });
async function 이력(dir) {
  try {
    const raw = (await fs.readFile(path.join(dir, "문자_발송이력.csv"), "utf8")).replace(/^﻿/, "");
    const [head, ...lines] = raw.trim().split(/\r?\n/);
    const cols = head.split(",");
    return lines.map((l) => Object.fromEntries(l.split(",").map((v, i) => [cols[i], v])));
  } catch { return []; }
}

test("수신거부·번호 없음·번호 오류는 PC 가 빼고 1명만 나간다 · 문자 기능 꺼짐이면 서버를 부르지 않는다", async () => {
  for (const m of ["M501", "M502", "M503", "M504"]) await seedAbsent(flow, "A", m);
  const { conf } = await PC([["M501", "가", 번호(501), ""], ["M502", "나", 번호(502), "예"],
                             ["M503", "다", "", ""], ["M504", "라", "12345", ""]]);
  flow.sens.reset();
  const r = await 자동발송(conf, { 마지막: { 결합: ["M501", "M502", "M503", "M504"].map((m) => 결석줄(m)) } });
  assert.equal(r.보낸수, 1, JSON.stringify(r));
  assert.deepEqual(flow.sens.toList(), [번호(501)], "수신거부·번호없음·번호오류 분께는 가면 안 된다");
  assert.ok(flow.sens.calls[0].body.messages[0].content.includes("이름M501"), "문구가 명부 이름으로 채워진다");

  /* 서버에는 번호도 수신거부도 없다 — 서버 기록에는 회원번호만 */
  const rows = await logRows(flow, "A");
  assert.ok(rows.some((x) => x.member_no === "M501") && !rows.some((x) => ["M502", "M503", "M504"].includes(x.member_no)));

  conf.문자.사용 = false;
  flow.sens.reset();
  const off = await 자동발송(conf, { 마지막: { 결합: [결석줄("M502")] } });
  assert.equal(off.돌았나, false);
  assert.match(off.이유, /문자 기능이 꺼져/);
  assert.equal(flow.sens.calls.length, 0);
});

test("다시 점검해도 재발송 없음 · PC 기억 파일을 지워도(재설치) 서버가 막는다", async () => {
  await seedAbsent(flow, "A", "M511");
  const { conf, dir } = await PC([["M511", "가", 번호(511), ""]]);
  const 상태 = { 마지막: { 결합: [결석줄("M511")] } };
  flow.sens.reset();
  assert.equal((await 자동발송(conf, 상태)).보낸수, 1);
  assert.equal(flow.sens.messages(), 1);

  flow.sens.reset();
  const r2 = await 자동발송(conf, 상태);
  assert.equal(r2.보낸수, 0);
  assert.equal(flow.sens.calls.length, 0, "PC 가 기억으로 먼저 거른다");

  await fs.rm(path.join(dir, ".동기화상태.json"));
  flow.sens.reset();
  const r3 = await 자동발송(conf, 상태);
  assert.equal(flow.sens.calls.length, 0, "기억을 잃어도 서버(auto_sent_log)가 막아야 한다");
  assert.equal(r3.보낸수, 0);
  assert.ok((r3.서버제외 || []).some((x) => /이미 자동 발송/.test(x.사유)), JSON.stringify(r3));
});

test("결합에 같은 결석 줄이 두 번 들어와도 1건만 나간다", async () => {
  await seedAbsent(flow, "A", "M521");
  const { conf } = await PC([["M521", "가", 번호(521), ""]]);
  flow.sens.reset();
  await 자동발송(conf, { 마지막: { 결합: [결석줄("M521"), 결석줄("M521")] } });
  assert.equal(flow.sens.messages(), 1);
});

test("불명확(SENS 5xx) 뒤 재점검 → 재발송 없음 / 확정 거절(400) 뒤 재점검 → 1건", async () => {
  await seedAbsent(flow, "A", "M531"); await seedAbsent(flow, "A", "M532");
  const { conf, dir } = await PC([["M531", "가", 번호(531), ""], ["M532", "나", 번호(532), ""]]);

  flow.sens.reset(); flow.sens.mode = "5xx";
  const a1 = await 자동발송(conf, { 마지막: { 결합: [결석줄("M531")] } });
  assert.equal(a1.보낸수, 0);
  assert.equal(a1.결과, "확인불가");
  assert.match(a1.이유, /확인할 수 없/, "PC 화면에도 '발송 여부 확인 불가' 가 그대로 보여야 한다");
  flow.sens.reset();
  const a2 = await 자동발송(conf, { 마지막: { 결합: [결석줄("M531")] } });
  assert.equal(flow.sens.calls.length, 0, "불명확 건을 다시 보내면 안 된다");
  assert.equal(a2.보낸수, 0);

  flow.sens.reset(); flow.sens.mode = "4xx";
  const b1 = await 자동발송(conf, { 마지막: { 결합: [결석줄("M532")] } });
  assert.equal(b1.결과, "실패");
  flow.sens.reset();
  const b2 = await 자동발송(conf, { 마지막: { 결합: [결석줄("M532")] } });
  assert.equal(b2.보낸수, 1, "확정 거절은 예약이 풀려 다음 점검에 나간다");
  assert.equal(flow.sens.messages(), 1);
  const h = await 이력(dir);
  assert.ok(h.some((x) => x.회원번호 === "M532" && x.결과 === "성공"));
});

test("같은 동기화 키의 PC 두 대가 동시에 점검 → 1건", async () => {
  await seedAbsent(flow, "A", "M541");
  const pc1 = await PC([["M541", "가", 번호(541), ""]]);
  const pc2 = await PC([["M541", "가", 번호(541), ""]]);
  flow.sens.reset(); flow.sens.delayMs = 50;
  const rs = await Promise.all([pc1, pc2].map(({ conf }) => 자동발송(conf, { 마지막: { 결합: [결석줄("M541")] } })));
  flow.sens.delayMs = 0;
  assert.equal(flow.sens.messages(), 1, JSON.stringify(rs));
  assert.equal(rs.reduce((n, r) => n + r.보낸수, 0), 1);
});

test("PC 꺼짐 후 재개 — 전날 결석은 보내지 않고, 오늘 밀린 건은 한 요청으로 서버 한도까지 몰아서 보낸다", async () => {
  await setPolicy(flow, "A", { auto_on: true, delay_min: 60, daily_max: 50 });
  /* 오늘 이미 나간 수를 세어 서버 한도를 '지금 + 3' 으로 둔다 */
  const 오늘수 = (await logRows(flow, "A")).filter((x) => x.sent_date === kst(0)).length;
  await setPolicy(flow, "A", { auto_on: true, delay_min: 60, daily_max: 오늘수 + 3 });
  await seedAbsent(flow, "A", "M560", { date: kst(-1), round: 2, recordedAgoMin: 60 * 20 });
  const 오늘사람 = ["M561", "M562", "M563", "M564", "M565", "M566"];
  for (const m of 오늘사람) await seedAbsent(flow, "A", m, { recordedAgoMin: 60 * 5 });
  const { conf } = await PC([["M560", "어제", 번호(560), ""], ...오늘사람.map((m) => [m, "오늘", 번호(m), ""])]);
  const 결합 = [결석줄("M560", { 날짜: kst(-1) }), ...오늘사람.map((m) => 결석줄(m, { 기록시각: new Date(Date.now() - 5 * 3600e3).toISOString() }))];

  flow.sens.reset();
  const r = await 자동발송(conf, { 마지막: { 결합 } });
  assert.equal(flow.sens.calls.length, 1, "밀린 건은 한 번의 SENS 요청으로 나간다");
  assert.equal(flow.sens.messages(), 3, "서버 한도(+3)까지만");
  assert.ok(!flow.sens.toList().includes(번호(560)), "전날 결석은 PC 가 후보로 올리지 않는다");
  assert.equal(r.보낸수, 3);
  assert.equal((r.서버제외 || []).filter((x) => /상한/.test(x.사유)).length, 3, JSON.stringify(r.서버제외));

  flow.sens.reset();
  const again = await 자동발송(conf, { 마지막: { 결합 } });
  assert.equal(flow.sens.calls.length, 0, "한도에 걸린 건은 다음 점검에도 서버가 막는다");
  assert.equal(again.보낸수, 0);
  await setPolicy(flow, "A", { auto_on: true, delay_min: 60, daily_max: 50 });
});

test("PC 하루최대가 서버보다 작으면 PC 가 먼저 자른다", async () => {
  for (const m of ["M571", "M572", "M573"]) await seedAbsent(flow, "A", m);
  const { conf } = await PC(["M571", "M572", "M573"].map((m) => [m, "x", 번호(m), ""]),
                            { 자동발송: { 사용: true, 지연분: 60, 하루최대: 2 } });
  flow.sens.reset();
  const r = await 자동발송(conf, { 마지막: { 결합: ["M571", "M572", "M573"].map((m) => 결석줄(m)) } });
  assert.equal(r.보낸수, 2);
  assert.equal(flow.sens.messages(), 2);
  flow.sens.reset();
  const r2 = await 자동발송(conf, { 마지막: { 결합: ["M571", "M572", "M573"].map((m) => 결석줄(m)) } });
  assert.equal(r2.돌았나, false);
  assert.match(r2.이유, /상한/);
  assert.equal(flow.sens.calls.length, 0);
});

test("서버에서 자동발송을 끄면 PC 설정이 켜져 있어도 나가지 않는다", async () => {
  await seedAbsent(flow, "A", "M581");
  await setPolicy(flow, "A", { auto_on: false });
  const { conf } = await PC([["M581", "가", 번호(581), ""]]);
  flow.sens.reset();
  const r = await 자동발송(conf, { 마지막: { 결합: [결석줄("M581")] } });
  assert.equal(r.결과, "실패");
  assert.match(r.이유, /꺼져/);
  assert.equal(flow.sens.calls.length, 0);
  const st = await state.읽기(conf);
  assert.equal(Object.keys(st.보낸것 || {}).length, 0, "실패를 '보냈다' 로 기억하지 않는다");
  await setPolicy(flow, "A", { auto_on: true, delay_min: 60, daily_max: 50 });
});

test("서버 문구 틀을 받지 못한 PC(옛 문구) → 서버가 TEMPLATE_MISMATCH 로 빼고 아무것도 안 나간다 · 유선번호는 BAD_PHONE", async () => {
  await seedAbsent(flow, "A", "M591"); await seedAbsent(flow, "A", "M592");
  const old = await PC([["M591", "가", 번호(591), ""]], { 옛문구: true });
  flow.sens.reset();
  const r = await 자동발송(old.conf, { 마지막: { 결합: [결석줄("M591")] } });
  assert.equal(flow.sens.calls.length, 0);
  assert.equal(r.보낸수, 0);
  assert.ok((r.서버제외 || []).some((x) => x.코드 === "TEMPLATE_MISMATCH"), JSON.stringify(r));
  /* 다음 동기화로 틀을 받으면 같은 건이 나간다(거부 건은 예약을 남기지 않는다) */
  const fresh = await PC([["M591", "가", 번호(591), ""]]);
  const r2 = await 자동발송(fresh.conf, { 마지막: { 결합: [결석줄("M591")] } });
  assert.equal(r2.보낸수, 1);
  assert.equal(flow.sens.messages(), 1);

  const land = await PC([["M592", "나", "0212345678", ""]]);
  flow.sens.reset();
  const r3 = await 자동발송(land.conf, { 마지막: { 결합: [결석줄("M592")] } });
  assert.equal(flow.sens.calls.length, 0);
  assert.ok((r3.서버제외 || []).some((x) => x.코드 === "BAD_PHONE"), JSON.stringify(r3));
});

test("시험 내내 SENS 외 외부 호출 0", () => {
  assert.deepEqual(flow.sens.unexpected, []);
});
