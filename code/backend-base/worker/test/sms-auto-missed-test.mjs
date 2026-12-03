/**
 * 자동 결석 문자 미발송 건수 — 하트비트 저장 · GET /api/sms/policy 의 auto.미발송 (2026-10-29 · w12-front)
 *
 *   PC 하트비트 자동발송 칸의 오늘미발송수·어제미발송수·오늘확인불가수 를 스키마 변경 없이 auto_status.reason
 *   꼬리표로 담고(src/auto-missed.js), 정책 조회가 떼어 준다. 실제 Worker 런타임(sms-flow-harness.mjs).
 *
 *   1. 정상 — 세 값 저장 · 조회 시 auto.미발송 · reason 에 꼬리표·PC 중복 문장 없음
 *   2. 검증 — 음수·소수·문자열·상한 초과·일부 누락 → 미발송 null (reason 은 예전처럼)
 *   3. 옛 PC(세 칸 없음) → 미발송 null · reason 그대로 · 셋 다 0 → null
 *   4. 긴 이유(300자) → 전체 200자 이하 · 꼬리표는 온전 · 숫자 마스킹 유지
 *   5. 기관 격리 — B 하트비트는 A 에 안 보인다
 *   6. 단위 — composeReason/splitReason 왕복 · PC 가 꼬리표를 흉내 내도 서버 값만
 *
 * 실행: cd backend-base/worker && node test/sms-auto-missed-test.mjs
 */
import { startFlow, call } from "./sms-flow-harness.mjs";
import { composeReason, splitReason, parseMissedCounts, MISSED_MAX } from "../src/auto-missed.js";

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + String(detail).slice(0, 400) : "")); }
};
const section = (t) => console.log("\n▌" + t);

const PC_SENT = "미발송 오늘 3건·어제 1건 · 발송확인불가 2건(자동 재발송 안 함)";
const flow = await startFlow();
const hb = (label, au) => call(flow, "/api/sync/heartbeat", { method: "POST", token: flow.insts[label].syncKey,
  body: { at: new Date().toISOString(), rows: 1, 자동발송: { 사용: true, 로컬정지: false, 마지막점검: new Date().toISOString(), 오늘보낸수: 4, ...au } } });
const pol = (label) => call(flow, "/api/sms/policy", { token: flow.insts[label].adminToken });
const rawReason = async (label) => (await flow.insts[label].db.prepare("SELECT reason FROM auto_status WHERE id = 1").first())?.reason;

try {
  section("1. 정상 저장 · 조회");
  {
    const h = await hb("A", { 오늘미발송수: 3, 어제미발송수: 1, 오늘확인불가수: 2, 이유: "정상 점검 · " + PC_SENT });
    ok("하트비트 200", h.status === 200, JSON.stringify(h.json));
    const r = await pol("A");
    ok("★ auto.미발송 = {오늘 3, 어제 1, 확인불가 2}", JSON.stringify(r.json?.auto?.미발송) === JSON.stringify({ 오늘: 3, 어제: 1, 확인불가: 2 }), JSON.stringify(r.json?.auto));
    ok("★ 조회 reason 에는 꼬리표도 PC 중복 문장도 없다", r.json?.auto?.reason === "정상 점검", JSON.stringify(r.json?.auto?.reason));
    const raw = await rawReason("A");
    ok("DB reason = 사람이 읽는 꼬리표(옛 화면용)", /⟦미발송 오늘 3건·어제 1건·확인불가 2건 — 자동 재발송 안 함⟧$/.test(raw) && !raw.includes("발송확인불가 2건(자동"), raw);
    ok("오늘 보낸 수 등 기존 칸은 그대로", r.json?.auto?.sent_today === 4 && r.json?.auto?.auto_on === 1);
  }

  section("2. 숫자 검증 — 틀리면 셋 다 버린다");
  for (const [name, au] of [
    ["음수", { 오늘미발송수: -1, 어제미발송수: 0, 오늘확인불가수: 0 }],
    ["소수", { 오늘미발송수: 1.5, 어제미발송수: 0, 오늘확인불가수: 0 }],
    ["문자열 숫자", { 오늘미발송수: "3", 어제미발송수: 0, 오늘확인불가수: 0 }],
    [`상한 초과(${MISSED_MAX + 1})`, { 오늘미발송수: MISSED_MAX + 1, 어제미발송수: 0, 오늘확인불가수: 0 }],
    ["일부 누락", { 오늘미발송수: 2 }],
    ["NaN·Infinity 대신 null", { 오늘미발송수: null, 어제미발송수: 0, 오늘확인불가수: 0 }],
  ]) {
    await hb("A", { ...au, 이유: "점검 · " + PC_SENT });
    const r = await pol("A");
    ok(`★ ${name} → 미발송 null`, r.json?.auto?.미발송 === null, JSON.stringify(r.json?.auto));
    ok(`  ${name} → reason 은 예전처럼(PC 문장 유지)`, r.json?.auto?.reason === "점검 · " + PC_SENT, r.json?.auto?.reason);
  }
  await hb("A", { 오늘미발송수: MISSED_MAX, 어제미발송수: 0, 오늘확인불가수: 0 });
  ok(`상한 ${MISSED_MAX} 정확히는 받는다`, (await pol("A")).json?.auto?.미발송?.오늘 === MISSED_MAX);

  section("3. 옛 PC · 셋 다 0");
  {
    await hb("A", { 이유: "옛 PC 결과" });
    let r = await pol("A");
    ok("★ 옛 PC(칸 없음) → 미발송 null · reason 그대로", r.json?.auto?.미발송 === null && r.json?.auto?.reason === "옛 PC 결과", JSON.stringify(r.json?.auto));
    await hb("A", { 오늘미발송수: 0, 어제미발송수: 0, 오늘확인불가수: 0, 이유: "조용한 날" });
    r = await pol("A");
    ok("★ 셋 다 0 → 미발송 null(보일 것 없음) · 꼬리표 없음", r.json?.auto?.미발송 === null && (await rawReason("A")) === "조용한 날", await rawReason("A"));
  }

  section("4. 긴 이유 · 마스킹");
  {
    await hb("A", { 오늘미발송수: 12, 어제미발송수: 7, 오늘확인불가수: 1, 이유: "가".repeat(300) + " 01012345678" });
    const raw = await rawReason("A");
    const r = await pol("A");
    ok("★ 전체 200자 이하 · 꼬리표 온전", raw.length <= 200 && JSON.stringify(r.json?.auto?.미발송) === JSON.stringify({ 오늘: 12, 어제: 7, 확인불가: 1 }), raw.length + " " + raw.slice(-60));
    await hb("A", { 오늘미발송수: 1, 어제미발송수: 0, 오늘확인불가수: 0, 이유: "수신 01012345678 실패" });
    const raw2 = await rawReason("A");
    ok("이유 속 긴 숫자는 계속 가린다", !/01012345678/.test(raw2) && /\*{10}/.test(raw2), raw2);
  }

  section("5. 기관 격리");
  {
    await hb("A", { 오늘미발송수: 1, 어제미발송수: 0, 오늘확인불가수: 0 });
    await hb("B", { 오늘미발송수: 9, 어제미발송수: 9, 오늘확인불가수: 9 });
    const a = await pol("A"), b = await pol("B");
    ok("★ A 는 A 값, B 는 B 값", a.json?.auto?.미발송?.오늘 === 1 && b.json?.auto?.미발송?.오늘 === 9, JSON.stringify([a.json?.auto?.미발송, b.json?.auto?.미발송]));
  }

  section("6. 단위 — compose/split");
  {
    const m = { 오늘: 2, 어제: 0, 확인불가: 0 };
    const s = composeReason("x ⟦미발송 오늘 99건·어제 99건·확인불가 99건 — 자동 재발송 안 함⟧ y", m);
    ok("★ PC 가 흉내 낸 꼬리표는 지우고 서버 값만", JSON.stringify(splitReason(s).missed) === JSON.stringify(m) && !s.includes("99건"), s);
    ok("숫자 없음 → 예전처럼 자르기만", composeReason("abc", null) === "abc");
    ok("split(null) → reason null · missed null", splitReason(null).reason === null && splitReason(null).missed === null);
    ok("parse — 숫자형만", parseMissedCounts({ 오늘미발송수: 1, 어제미발송수: 2, 오늘확인불가수: 3 })?.확인불가 === 3 && parseMissedCounts({}) === null);
  }

  ok("시험 내내 SENS 외 외부 호출 0", flow.sens.unexpected.length === 0, JSON.stringify(flow.sens.unexpected));
} finally {
  await flow.close();
}

console.log(`\n══ sms-auto-missed: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
