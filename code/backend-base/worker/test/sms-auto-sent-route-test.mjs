/**
 * GET /api/sms/auto-sent?date=YYYY-MM-DD — 관리자 전용 자동발송 기록 조회 (2026-10-29 · w12-front)
 *
 *   화면(결석자 발송)이 "자동발송됨" 표식을 붙이고 기본 선택에서 빼는 데 쓴다.
 *   실제 Worker 런타임(로컬 workerd · 로컬 D1 · 가짜 SENS) — sms-flow-harness.mjs.
 *
 *   1. 자동발송(성공)·자동발송(불명확=예약 유지) 건이 목록에 나온다 · 확정 거절 건은 안 나온다
 *   2. 전화번호·문구를 돌려주지 않는다(키는 수업ID·회원번호·상태·기록시각뿐)
 *   3. 날짜(결석일) 로 거른다
 *   4. 권한 — 무인증 401 · 동기화 키 401 · 기관 격리(B 관리자는 A 기록을 못 본다)
 *   5. date 형식 오류 400
 *
 * 실행: cd backend-base/worker && node test/sms-auto-sent-route-test.mjs
 */
import {
  startFlow, call, setPolicy, seedAbsent, clearLog, autoMsg, sendAuto, kst,
} from "./sms-flow-harness.mjs";

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + String(detail).slice(0, 400) : "")); }
};
const section = (t) => console.log("\n▌" + t);

const flow = await startFlow();
const { sens } = flow;
const get = (label, date, token) => call(flow, "/api/sms/auto-sent?date=" + encodeURIComponent(date),
  { token: token === undefined ? flow.insts[label].adminToken : token });
try {
  await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50 });
  await setPolicy(flow, "B", { auto_on: true, delay_min: 90, daily_max: 50 });
  await clearLog(flow, "A"); await clearLog(flow, "B");

  section("1. 자동발송 기록이 목록에 나온다");
  {
    const empty = await get("A", kst(0));
    ok("기록 없음 → 200 · items []", empty.status === 200 && Array.isArray(empty.json?.items) && empty.json.items.length === 0, JSON.stringify(empty.json));
    await seedAbsent(flow, "A", "M100"); await seedAbsent(flow, "A", "M101"); await seedAbsent(flow, "A", "M102");
    sens.reset();
    await sendAuto(flow, "A", [autoMsg("M100")]);                 // 성공
    sens.reset(); sens.mode = "5xx";
    await sendAuto(flow, "A", [autoMsg("M101")]);                 // 불명확 → 예약 유지
    sens.reset(); sens.mode = "4xx";
    await sendAuto(flow, "A", [autoMsg("M102")]);                 // 확정 거절 → 예약 해제
    sens.reset();
    const r = await get("A", kst(0));
    const ids = (r.json?.items || []).map((x) => x.회원번호).sort().join(",");
    ok("성공 M100 · 불명확 M101 이 나오고 거절 M102 는 없다", r.status === 200 && ids === "M100,M101", JSON.stringify(r.json));
    const it = (r.json?.items || [])[0] || {};
    ok("항목 = 수업ID c1 · 상태 AUTO_SENT · 기록시각", it.수업ID === "c1" && it.상태 === "AUTO_SENT" && !!it.기록시각, JSON.stringify(it));
  }

  section("2. 전화번호·문구를 돌려주지 않는다");
  {
    const r = await get("A", kst(0));
    const keys = new Set((r.json?.items || []).flatMap((x) => Object.keys(x)));
    ok("항목 키는 수업ID·회원번호·상태·기록시각뿐", [...keys].sort().join(",") === ["기록시각", "상태", "수업ID", "회원번호"].sort().join(","), [...keys].join(","));
    const raw = JSON.stringify(r.json);
    ok("응답 어디에도 수신번호(010…)·문구가 없다", !/010\d{7,8}/.test(raw) && !/수업에 안 오셨/.test(raw), raw);
  }

  section("3. 결석일로 거른다");
  {
    const y = await get("A", kst(-1));
    ok("어제 날짜 → 0건", y.status === 200 && y.json?.items?.length === 0, JSON.stringify(y.json));
  }

  section("4. 권한 · 기관 격리");
  {
    const none = await get("A", kst(0), null);
    ok("무인증 → 401", none.status === 401, JSON.stringify(none.json));
    const sk = await get("A", kst(0), flow.insts.A.syncKey);
    ok("동기화 키 → 401(관리자 전용)", sk.status === 401, JSON.stringify(sk.json));
    let b = await get("B", kst(0));
    ok("B 관리자 → A 기록이 안 보인다(0건)", b.status === 200 && b.json?.items?.length === 0, JSON.stringify(b.json));
    await seedAbsent(flow, "B", "M200");
    sens.reset();
    await sendAuto(flow, "B", [autoMsg("M200")]);
    b = await get("B", kst(0));
    const a = await get("A", kst(0));
    ok("B 기록은 B 에만 · A 목록에 M200 없음",
       b.json?.items?.map((x) => x.회원번호).join(",") === "M200" && !(a.json?.items || []).some((x) => x.회원번호 === "M200"),
       JSON.stringify({ a: a.json, b: b.json }));
  }

  section("5. date 형식");
  {
    for (const bad of ["", "2026-1-1", "today", "2026-10-29' OR 1=1"]) {
      const r = await get("A", bad);
      ok(`date="${bad}" → 400`, r.status === 400, JSON.stringify(r.json));
    }
  }

  ok("시험 내내 SENS 외 외부 호출 0", sens.unexpected.length === 0, JSON.stringify(sens.unexpected));
} finally {
  await flow.close();
}

console.log(`\n══ sms-auto-sent-route: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
