/**
 * 결석 안내 자동발송 — 끝-끝 시험 (실제 Worker 런타임 · 로컬 workerd + 로컬 D1 · 가짜 SENS)
 * 2026-10-29 w9-smsflow
 *
 *   요청은 실제 소켓 HTTP 로 workerd 에 들어가고, 워커가 SENS 로 내보내는 fetch 는 Miniflare
 *   outboundService 가 가로챈다(sms-flow-harness.mjs). 실제 문자는 한 통도 나가지 않는다.
 *
 *   1. 정상 1건 → 1건 발송·1건 집계, 다시 보내도 재발송 없음
 *   2. 요청 안 중복 50개 → 1건
 *   3. 동시 요청으로 한도 넘기기 시도 → 초과 0
 *   4. SENS 불명확(5xx·네트워크·이상한 본문·statusName 없음·15초 시간초과) → 예약 유지 · 재발송 없음 · 발송확인불가
 *      확정 거절(400·401·429) → 예약 해제 · 한도 반환
 *   5. 발송 안 되는 경우 — 장치 꺼짐(기본값)·발송금지시간·권한(동기화키 아님·강사 출입증·무인증)·대상 규칙
 *   7. 기관 간 격리
 *   8. R2(2026-10-29 수정) — 결석일 KST 오늘만 · 활성 등록만 · 휴대전화 형식 · 문구는 기관 자동발송 틀과 일치
 *   9. R1 서버 부분(2026-10-29 수정) — 수동 발송이 자동발송 기록(발송됨·확인불가)이 있는 결석 건을 건너뜀,
 *      resendAuto:true 일 때만 재발송 · 같은 번호·문구 중복 제거 · 불명확 시 발송확인불가
 *   (6 날짜 경계는 sms-flow-kst-boundary-test.mjs — workerd 안의 시계는 바꿀 수 없어 Node 에서 시계를 돌린다)
 *
 * 실행: cd backend-base/worker && node test/sms-flow-e2e-test.mjs   (약 30초 · 시간초과 시나리오 15초 포함)
 *       SMS_FLOW_SKIP_HANG=1 이면 15초 시간초과 시나리오를 건너뛴다.
 */
import {
  startFlow, call, setPolicy, seedAbsent, logRows, clearLog, autoMsg, sendAuto, kst, kstHour, DEFAULT_TPL, fillTpl,
} from "./sms-flow-harness.mjs";

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + String(detail).slice(0, 400) : "")); }
};
const section = (t) => console.log("\n▌" + t);
const reasons = (r) => JSON.stringify(r.json?.제외 || []);

const flow = await startFlow();
const { sens } = flow;
try {
  // ═════════════════════════════════════════════════════════════════════════
  section("0. 기본값 — 정책 행만 있고 아무도 켜지 않은 상태");
  {
    await seedAbsent(flow, "A", "M001");
    const r = await sendAuto(flow, "A", [autoMsg("M001")]);
    ok("자동발송 장치 기본값 꺼짐 → 403", r.status === 403 && /꺼져/.test(r.json?.error || ""), JSON.stringify(r.json));
    ok("  → SENS 호출 0 · 예약 0", sens.calls.length === 0 && (await logRows(flow, "A")).length === 0);
  }

  await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50 });
  await setPolicy(flow, "B", { auto_on: true, delay_min: 90, daily_max: 50 });

  // ═════════════════════════════════════════════════════════════════════════
  section("1. 정상 — 결석 1명");
  {
    sens.reset();
    const r = await sendAuto(flow, "A", [autoMsg("M001")]);
    ok("200 · 보낸수 1 · requestId", r.status === 200 && r.json?.보낸수 === 1 && !!r.json?.requestId, JSON.stringify(r.json));
    ok("  → 가짜 SENS 1회 · 1건 · 수신번호 그대로", sens.calls.length === 1 && sens.messages() === 1 && sens.toList()[0] === autoMsg("M001").to);
    ok("  → A기관 자격(serviceId·accessKey)으로 나갔다",
       sens.calls[0]?.path.includes(encodeURIComponent(flow.insts.A.serviceId)) || sens.calls[0]?.path.includes(flow.insts.A.serviceId),
       sens.calls[0]?.path);
    ok("  → accessKey = A", sens.calls[0]?.accessKey === flow.insts.A.accessKey);
    const rows = await logRows(flow, "A");
    ok("  → auto_sent_log 1행 · sent_date = KST 오늘", rows.length === 1 && rows[0].sent_date === kst(0), JSON.stringify(rows));
    ok("  → 기록에 전화번호·문구가 없다", rows.length === 1 && !JSON.stringify(rows[0]).includes(autoMsg("M001").to));
    sens.reset();
    const again = await sendAuto(flow, "A", [autoMsg("M001")]);
    ok("다시 트리거 → 보낸수 0 · '이미 자동 발송된 분'", again.status === 200 && again.json?.보낸수 === 0 && /이미 자동 발송/.test(reasons(again)), JSON.stringify(again.json));
    ok("  → SENS 호출 0", sens.calls.length === 0);
    ok("  → 집계 그대로 1", (await logRows(flow, "A")).length === 1);
  }

  // ═════════════════════════════════════════════════════════════════════════
  section("2. 요청 안 중복 50개");
  {
    await seedAbsent(flow, "A", "M002");
    sens.reset();
    const r = await sendAuto(flow, "A", Array.from({ length: 50 }, () => autoMsg("M002")));
    ok("보낸수 1", r.status === 200 && r.json?.보낸수 === 1, JSON.stringify(r.json).slice(0, 200));
    ok("  → SENS 1회 · 1건", sens.calls.length === 1 && sens.messages() === 1, `${sens.calls.length}/${sens.messages()}`);
    ok("  → 집계 +1 (총 2)", (await logRows(flow, "A")).length === 2);
    ok("  → 49건 '요청 안 중복'", (r.json?.제외 || []).filter((x) => x.사유 === "요청 안 중복").length === 49);
    /* 번호·문구가 다른 같은 결석 건(같은 수업·회원·날짜)도 중복이다 */
    await seedAbsent(flow, "A", "M003");
    sens.reset();
    const r2 = await sendAuto(flow, "A", [autoMsg("M003"), autoMsg("M003", { to: "01099998888", content: "다른 문구" })]);
    ok("같은 결석 건 · 번호/문구 다름 → 1건", r2.json?.보낸수 === 1 && sens.messages() === 1, JSON.stringify(r2.json));
  }

  // ═════════════════════════════════════════════════════════════════════════
  section("3. 동시 요청으로 한도 넘기기");
  {
    const members = Array.from({ length: 10 }, (_, i) => "M1" + String(i).padStart(2, "0"));
    for (const m of members) await seedAbsent(flow, "A", m);
    await clearLog(flow, "A");
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 3 });
    sens.reset(); sens.delayMs = 50;
    const rs = await Promise.all(members.map((m) => sendAuto(flow, "A", [autoMsg(m)])));
    const total = rs.reduce((n, r) => n + (r.json?.보낸수 || 0), 0);
    ok("한도 3 · 서로 다른 10명 · 10요청 병렬 → 합계 3", total === 3, rs.map((r) => r.status + ":" + r.json?.보낸수).join(","));
    ok("  → 실제 SENS 문자 3건", sens.messages() === 3, String(sens.messages()));
    ok("  → 집계 3행", (await logRows(flow, "A")).length === 3);
    ok("  → 진 쪽 사유는 '상한'", rs.filter((r) => r.json?.보낸수 === 0).every((r) => /상한/.test(reasons(r))));

    await clearLog(flow, "A");
    sens.reset(); sens.delayMs = 50;
    const rs2 = await Promise.all(Array.from({ length: 8 }, () => sendAuto(flow, "A", members.map((m) => autoMsg(m)))));
    const total2 = rs2.reduce((n, r) => n + (r.json?.보낸수 || 0), 0);
    ok("한도 3 · 10명짜리 요청 8개 병렬 → 합계 3", total2 === 3 && sens.messages() === 3, `${total2}/${sens.messages()}`);

    await clearLog(flow, "A");
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50 });
    sens.reset(); sens.delayMs = 50;
    const rs3 = await Promise.all(Array.from({ length: 10 }, () => sendAuto(flow, "A", [autoMsg("M100")])));
    const total3 = rs3.reduce((n, r) => n + (r.json?.보낸수 || 0), 0);
    ok("같은 결석 건 10요청 병렬 → 1건", total3 === 1 && sens.messages() === 1, `${total3}/${sens.messages()}`);
    sens.delayMs = 0;
  }

  // ═════════════════════════════════════════════════════════════════════════
  section("4. SENS 응답 불명확 → 예약 유지 · 재발송 없음");
  {
    await clearLog(flow, "A");
    const modes = ["5xx", "throw", "weird", "nostatus"];   // throw: Miniflare 가 HTTP 500 으로 바꿔 준다. 진짜 fetch reject 는 hang(15초 AbortSignal) 이 덮는다
    if (!process.env.SMS_FLOW_SKIP_HANG) modes.push("hang");
    let i = 0;
    for (const mode of modes) {
      const m = "M2" + String(i++).padStart(2, "0");
      await seedAbsent(flow, "A", m);
      sens.reset(); sens.mode = mode;
      const t0 = Date.now();
      const r = await sendAuto(flow, "A", [autoMsg(m)]);
      const took = Date.now() - t0;
      ok(`[${mode}] 502 · 발송확인불가 1 · 실패수 0 · 보낸수 0`,
         r.status === 502 && r.json?.발송확인불가 === 1 && r.json?.실패수 === 0 && r.json?.보낸수 === 0,
         `${r.status} ${JSON.stringify(r.json)}`);
      ok(`[${mode}]   → 오류 문구에 '확인할 수 없' · '재발송하지 않' `, /확인할 수 없/.test(r.json?.error || "") && /재발송하지 않/.test(r.json?.error || ""));
      if (mode === "hang") ok(`[hang]   → 워커가 15초 안팎에서 끊었다(${took}ms)`, took >= 14000 && took < 20000);
      const rows = await logRows(flow, "A");
      ok(`[${mode}]   → 예약 행이 남아 있다`, rows.some((x) => x.member_no === m));
      sens.reset(); // ok 모드
      const again = await sendAuto(flow, "A", [autoMsg(m)]);
      ok(`[${mode}]   → 재시도: 보낸수 0 · '이미 자동 발송' · SENS 0회`,
         again.json?.보낸수 === 0 && /이미 자동 발송/.test(reasons(again)) && sens.calls.length === 0, JSON.stringify(again.json));
    }
    /* 불명확 건이 한도를 먹는다 */
    await clearLog(flow, "A");
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 1 });
    await seedAbsent(flow, "A", "M290"); await seedAbsent(flow, "A", "M291");
    sens.reset(); sens.mode = "5xx";
    await sendAuto(flow, "A", [autoMsg("M290")]);
    sens.reset();
    const capped = await sendAuto(flow, "A", [autoMsg("M291")]);
    ok("불명확 1건이 한도 1을 차지 → 다음 건 '상한' · SENS 0회", capped.json?.보낸수 === 0 && /상한/.test(reasons(capped)) && sens.calls.length === 0, JSON.stringify(capped.json));
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50 });
  }

  section("4b. 확정 거절 → 예약 해제 · 한도 반환");
  {
    let i = 0;
    for (const mode of ["4xx", "401", "429"]) {
      await clearLog(flow, "A");
      await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 1 });
      const m = "M3" + String(i++).padStart(2, "0");
      await seedAbsent(flow, "A", m);
      sens.reset(); sens.mode = mode;
      const r = await sendAuto(flow, "A", [autoMsg(m)]);
      ok(`[${mode}] 502 · 실패수 1 · 발송확인불가 0`, r.status === 502 && r.json?.실패수 === 1 && r.json?.발송확인불가 === 0 && !r.json?.예약해제실패, JSON.stringify(r.json));
      ok(`[${mode}]   → 예약 해제(집계 0)`, (await logRows(flow, "A")).length === 0);
      sens.reset();
      const again = await sendAuto(flow, "A", [autoMsg(m)]);
      ok(`[${mode}]   → 한도 1이 돌아와 재시도 시 1건 발송`, again.status === 200 && again.json?.보낸수 === 1 && sens.messages() === 1, JSON.stringify(again.json));
    }
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50 });
  }

  // ═════════════════════════════════════════════════════════════════════════
  section("5. 보내면 안 되는 경우");
  {
    await clearLog(flow, "A");
    await seedAbsent(flow, "A", "M400");
    sens.reset();
    /* 권한 */
    const noAuth = await call(flow, "/api/sms/send-auto", { method: "POST", body: { messages: [autoMsg("M400")] } });
    ok("무인증 → 401", noAuth.status === 401);
    const wrongKey = await sendAuto(flow, "A", [autoMsg("M400")], "tcsync_" + "Z".repeat(43));
    ok("모르는 동기화 키 → 401", wrongKey.status === 401);
    const adminTok = await sendAuto(flow, "A", [autoMsg("M400")], flow.insts.A.adminToken);
    ok("관리자 로그인 토큰으로 send-auto → 401(동기화 키 전용)", adminTok.status === 401);
    await flow.insts.A.db.prepare("INSERT OR REPLACE INTO instructor_codes (class_id, code) VALUES ('c1', '555555')").run();
    const pass_ = await flow.issueClassPass({ instId: 1, slug: "yh", classId: "c1", className: "노래교실", tch: "강사", by: "", code: "555555" });
    const tch = await sendAuto(flow, "A", [autoMsg("M400")], pass_);
    ok("강사 출입증으로 send-auto → 401", tch.status === 401, JSON.stringify(tch.json));
    const tchManual = await call(flow, "/api/sms/send", { method: "POST", token: pass_, body: { messages: [{ to: "01000000400", content: "x" }] } });
    ok("강사 출입증으로 수동 /api/sms/send → 401/403", tchManual.status === 401 || tchManual.status === 403, String(tchManual.status));
    const tchPolicy = await call(flow, "/api/sms/policy", { method: "PUT", token: pass_, body: { auto_on: true } });
    ok("강사 출입증으로 정책 변경 → 401/403", tchPolicy.status === 401 || tchPolicy.status === 403, String(tchPolicy.status));
    ok("  → 위 어느 것도 SENS 를 부르지 않았다", sens.calls.length === 0);

    /* 형식 — 전화번호 없음 */
    const noPhone = await sendAuto(flow, "A", [autoMsg("M400", { to: "" })]);
    ok("전화번호 빈 값 → 400(요청 전체 거절) · SENS 0", noPhone.status === 400 && sens.calls.length === 0);
    const letters = await sendAuto(flow, "A", [autoMsg("M400", { to: "없음" })]);
    ok("전화번호 '없음'(숫자 0개) → 400", letters.status === 400);

    /* 발송금지시간 — 지금 시각을 포함하는 창 */
    const h = kstHour();
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50, quiet_from: h, quiet_to: (h + 1) % 24 });
    const quiet = await sendAuto(flow, "A", [autoMsg("M400")]);
    ok("발송금지시간 안 → 403 · SENS 0", quiet.status === 403 && /발송금지/.test(quiet.json?.error || "") && sens.calls.length === 0, JSON.stringify(quiet.json));
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50 });

    /* 장치 끔 */
    await setPolicy(flow, "A", { auto_on: false });
    const off = await sendAuto(flow, "A", [autoMsg("M400")]);
    ok("관리자가 자동발송 끔 → 403", off.status === 403);
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50 });

    /* 대상 규칙(서버 발송 직전 확인) */
    await seedAbsent(flow, "A", "M401", { status: "출석" });
    await seedAbsent(flow, "A", "M402", { status: "공결" });
    await seedAbsent(flow, "A", "M403", { recordedAgoMin: 30 });
    await seedAbsent(flow, "A", "M404");
    await flow.insts.A.db.prepare("INSERT INTO absence_notices (class_id, member_no, session_date) VALUES ('c1','M404',?1)").bind(kst(0)).run();
    await seedAbsent(flow, "A", "M405");
    await flow.insts.A.db.prepare("INSERT INTO absence_interventions (class_id, member_no, session_date, action, recorded_by) VALUES ('c1','M405',?1,'연락함','adm')").bind(kst(0)).run();
    sens.reset();
    const rules = await sendAuto(flow, "A", ["M401", "M402", "M403", "M404", "M405", "M999"].map((m) => autoMsg(m)));
    const ex = Object.fromEntries((rules.json?.제외 || []).map((x) => [x.회원번호, x.사유]));
    ok("출석·공결·지연 미달·결석계·담당자 조치·없는 회원 → 전원 제외 · SENS 0",
       rules.json?.보낸수 === 0 && Object.keys(ex).length === 6 && sens.calls.length === 0, JSON.stringify(rules.json));
    ok("  → 사유: 출석=정정 / 지연=분 / 결석계 / 조치",
       /결석이 아닙니다/.test(ex.M401) && /결석이 아닙니다/.test(ex.M402) && /지나지 않았/.test(ex.M403) && /결석계/.test(ex.M404) && /조치/.test(ex.M405), JSON.stringify(ex));
    /* 수업ID 가 다르면 같은 회원이라도 결석이 아니다 */
    const wrongClass = await sendAuto(flow, "A", [autoMsg("M400", { 수업ID: "c-없음" })]);
    ok("없는 수업ID → 제외", wrongClass.json?.보낸수 === 0 && sens.calls.length === 0);
  }

  // ═════════════════════════════════════════════════════════════════════════
  section("7. 기관 간 격리");
  {
    await clearLog(flow, "A"); await clearLog(flow, "B");
    await seedAbsent(flow, "B", "M900");               // B기관에만 있는 결석
    sens.reset();
    const cross = await sendAuto(flow, "A", [autoMsg("M900")]);
    ok("A 동기화 키 + B기관 결석 건 → 제외 · SENS 0", cross.json?.보낸수 === 0 && sens.calls.length === 0 && /결석이 아닙니다/.test(reasons(cross)), JSON.stringify(cross.json));
    ok("  → B기관 집계 0 · A기관 집계 0", (await logRows(flow, "B")).length === 0 && (await logRows(flow, "A")).length === 0);
    /* 두 기관에 같은 수업ID·회원번호가 있을 때: 각자 자기 DB·자기 자격으로만 */
    await seedAbsent(flow, "A", "M901"); await seedAbsent(flow, "B", "M901");
    sens.reset();
    const a = await sendAuto(flow, "A", [autoMsg("M901")]);
    const b = await sendAuto(flow, "B", [autoMsg("M901")]);
    ok("같은 ID 를 A·B 가 각각 보냄 → 각 1건", a.json?.보낸수 === 1 && b.json?.보낸수 === 1);
    ok("  → 첫 호출은 A 자격, 둘째는 B 자격", sens.calls[0]?.accessKey === flow.insts.A.accessKey && sens.calls[1]?.accessKey === flow.insts.B.accessKey
       && sens.calls[1]?.path.includes(flow.insts.B.serviceId));
    ok("  → 집계는 각 기관 DB 에 1행씩", (await logRows(flow, "A")).length === 1 && (await logRows(flow, "B")).length === 1);
    /* 한도도 기관별 */
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 1 });
    await seedAbsent(flow, "B", "M902");
    sens.reset();
    const b2 = await sendAuto(flow, "B", [autoMsg("M902")]);
    ok("A 한도가 찼어도 B 는 자기 한도로 발송", b2.json?.보낸수 === 1 && sens.messages() === 1);
    /* 관리자 토큰도 자기 기관만 — B 관리자가 A 정책을 바꿀 수 없다(토큰에 기관이 묶여 있다) */
    const bPol = await call(flow, "/api/sms/policy", { token: flow.insts.B.adminToken });
    ok("B 관리자의 정책 조회는 B 값(daily_max 50)", bPol.json?.policy?.daily_max === 50, JSON.stringify(bPol.json?.policy));
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50 });
  }

  // ═════════════════════════════════════════════════════════════════════════
  section("8. R2 — send-auto 항목을 서버가 좁힌다(2026-10-29 수정)");
  {
    await clearLog(flow, "A");
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50 });
    const code = (r, m) => (r.json?.제외 || []).find((x) => x.회원번호 === m)?.코드;
    /* 지난 결석 */
    await seedAbsent(flow, "A", "M700", { date: kst(-1), recordedAgoMin: 60 * 20 });
    await seedAbsent(flow, "A", "M701", { date: kst(-30), recordedAgoMin: 60 * 24 * 30 });
    sens.reset();
    let r = await sendAuto(flow, "A", [autoMsg("M700", { 날짜: kst(-1) }), autoMsg("M701", { 날짜: kst(-30) })]);
    ok("어제·30일 전 결석 → NOT_TODAY · SENS 0", r.json?.보낸수 === 0 && code(r, "M700") === "NOT_TODAY" && code(r, "M701") === "NOT_TODAY" && sens.calls.length === 0, JSON.stringify(r.json));
    /* 비활성 등록 */
    await seedAbsent(flow, "A", "M702");
    await flow.insts.A.db.prepare("UPDATE enrollments SET status = 'inactive' WHERE member_no = 'M702'").run();
    r = await sendAuto(flow, "A", [autoMsg("M702")]);
    ok("비활성 등록 → ENROLLMENT_INACTIVE · SENS 0", r.json?.보낸수 === 0 && code(r, "M702") === "ENROLLMENT_INACTIVE" && sens.calls.length === 0, JSON.stringify(r.json));
    /* 번호 형식 */
    await seedAbsent(flow, "A", "M703");
    r = await sendAuto(flow, "A", [autoMsg("M703", { to: "0212345678" }), autoMsg("M703", { to: "01200001111", 수업ID: "c1" })]);
    ok("유선·없는 휴대 앞자리 → BAD_PHONE · SENS 0", r.json?.보낸수 === 0 && code(r, "M703") === "BAD_PHONE" && sens.calls.length === 0, JSON.stringify(r.json));
    /* 문구 */
    const longAd = "결석 안내와 무관한 광고 문구 ".repeat(20);
    r = await sendAuto(flow, "A", [autoMsg("M703", { content: longAd })]);
    ok("틀과 다른 장문 → TEMPLATE_MISMATCH · SENS 0", r.json?.보낸수 === 0 && code(r, "M703") === "TEMPLATE_MISMATCH" && sens.calls.length === 0, JSON.stringify(r.json));
    r = await sendAuto(flow, "A", [autoMsg("M703", { content: fillTpl(DEFAULT_TPL, { 이름: "x", 수업: "다른수업" }) })]);
    ok("{수업} 자리가 실제 수업 이름과 다름 → TEMPLATE_MISMATCH", code(r, "M703") === "TEMPLATE_MISMATCH" && sens.calls.length === 0);
    r = await sendAuto(flow, "A", [autoMsg("M703", { content: fillTpl(DEFAULT_TPL, { 이름: "가".repeat(21) }) })]);
    ok("{이름} 자리 21자 → TEMPLATE_MISMATCH", code(r, "M703") === "TEMPLATE_MISMATCH" && sens.calls.length === 0);
    r = await sendAuto(flow, "A", [autoMsg("M703", { content: fillTpl(DEFAULT_TPL, { 이름: "홍\n광고" }) })]);
    ok("{이름} 자리에 줄바꿈 → TEMPLATE_MISMATCH", code(r, "M703") === "TEMPLATE_MISMATCH" && sens.calls.length === 0);
    /* 관리자가 틀을 바꾸면 새 틀만 통과 */
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50, tpl_absence: "[{기관}] {이름} 님 {수업} 결석. {이름} 님 연락 주세요." });
    r = await sendAuto(flow, "A", [autoMsg("M703")]);
    ok("틀 변경 뒤 옛 틀 문구 → TEMPLATE_MISMATCH", code(r, "M703") === "TEMPLATE_MISMATCH" && sens.calls.length === 0);
    r = await sendAuto(flow, "A", [autoMsg("M703", { content: "[샘플복지관] 김순자 님 노래교실 결석. 김순자 님 연락 주세요." })]);
    ok("새 틀(같은 자리 두 번)대로 채운 문구 → 발송", r.json?.보낸수 === 1 && sens.messages() === 1, JSON.stringify(r.json));
    await seedAbsent(flow, "A", "M704");
    r = await sendAuto(flow, "A", [autoMsg("M704", { content: "[샘플복지관] 김순자 님 노래교실 결석. 박영희 님 연락 주세요." })]);
    ok("같은 {이름} 자리에 다른 값 → TEMPLATE_MISMATCH", code(r, "M704") === "TEMPLATE_MISMATCH");
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50, tpl_absence: DEFAULT_TPL });
    ok("거부 건은 예약(집계)을 남기지 않는다", !(await logRows(flow, "A")).some((x) => ["M700", "M701", "M702", "M704"].includes(x.member_no)));
  }

  // ═════════════════════════════════════════════════════════════════════════
  section("9. 수동 발송(/api/sms/send)과 자동발송 기록 — R1 서버 부분(2026-10-29 수정)");
  {
    await clearLog(flow, "A");
    await seedAbsent(flow, "A", "M950");
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 1 });
    sens.reset();
    const auto = await sendAuto(flow, "A", [autoMsg("M950")]);
    ok("자동으로 M950 1건 발송(한도 1 소진)", auto.json?.보낸수 === 1);
    const manual = (messages, extra = {}) => call(flow, "/api/sms/send", { method: "POST", token: flow.insts.A.adminToken,
      body: { messages, ...extra } });
    const TO = autoMsg("M950").to;
    /* 화면이 지금 싣는 모양: 회원번호·이름·수업명·날짜(수업ID 없음) */
    sens.reset();
    let r = await manual([{ to: TO, content: "[수동] 결석 안내", 회원번호: "M950", 이름: "x", 수업명: "노래교실", 날짜: kst(0) }]);
    ok("화면 모양(회원번호·날짜) → 건너뜀 · 사유 코드 AUTO_SENT · SENS 0",
       r.status === 200 && r.json?.보낸수 === 0 && r.json?.제외?.[0]?.코드 === "AUTO_SENT" && /자동발송됨/.test(r.json?.제외?.[0]?.사유) && sens.calls.length === 0, JSON.stringify(r.json));
    r = await manual([{ to: TO, content: "[수동] 결석 안내", 회원번호: "M950", 수업ID: "c1", 날짜: kst(0) }]);
    ok("수업ID 까지 실음 → 건너뜀", r.json?.보낸수 === 0 && sens.calls.length === 0);
    r = await manual([{ to: TO, content: "[수동] 결석 안내", 회원번호: "M950", 수업ID: "c-other", 날짜: kst(0) }]);
    ok("다른 수업의 같은 회원 → 보낸다(정확 대조)", r.json?.보낸수 === 1 && sens.messages() === 1, JSON.stringify(r.json));
    sens.reset();
    r = await manual([{ to: TO, content: "[수동] 결석 안내", 회원번호: "M950", 날짜: kst(0) }], { resendAuto: true });
    ok("resendAuto:true → 의도적 재발송은 나간다", r.status === 200 && r.json?.보낸수 === 1 && sens.messages() === 1, JSON.stringify(r.json));
    sens.reset();
    r = await manual([{ to: TO, content: "[수동] 결석 안내", 회원번호: "M950", 날짜: kst(0) }], { resendAuto: "true" });
    ok("resendAuto 가 정확히 true 가 아니면(문자열) 건너뜀", r.json?.보낸수 === 0 && sens.calls.length === 0);
    /* 확인불가(예약만 남은) 건도 같은 취급 */
    await seedAbsent(flow, "A", "M951");
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50 });
    sens.reset(); sens.mode = "5xx";
    await sendAuto(flow, "A", [autoMsg("M951")]);
    sens.reset();
    r = await manual([{ to: autoMsg("M951").to, content: "[수동] 안내", 회원번호: "M951", 날짜: kst(0) }]);
    ok("자동 '발송확인불가' 건도 수동에서 건너뜀", r.json?.보낸수 === 0 && r.json?.제외?.[0]?.코드 === "AUTO_SENT" && sens.calls.length === 0);
    /* 식별 없는 임의 발송은 예전과 같다 */
    sens.reset();
    r = await manual([{ to: TO, content: "[수동] 휴강 안내" }]);
    ok("[사실] 결석 건 식별이 없는 임의 발송은 그대로 나간다", r.json?.보낸수 === 1 && sens.messages() === 1);
    /* 중복 */
    sens.reset();
    r = await manual([{ to: "01000000777", content: "a" }, { to: "010-0000-0777", content: "a" }, { to: "01000000777", content: "b" }]);
    ok("같은 번호·같은 문구 중복 → 1건만(다른 문구는 별개) · 사유 DUP_IN_REQUEST",
       r.json?.보낸수 === 2 && sens.messages() === 2 && r.json?.제외?.[0]?.코드 === "DUP_IN_REQUEST", JSON.stringify(r.json));
    /* 불명확·확정 거절 */
    sens.reset(); sens.mode = "5xx";
    r = await manual([{ to: "01000000778", content: "a" }]);
    ok("수동 SENS 5xx → 502 · 발송확인불가 1 · 실패수 0", r.status === 502 && r.json?.발송확인불가 === 1 && r.json?.실패수 === 0 && /확인할 수 없/.test(r.json?.error || ""), JSON.stringify(r.json));
    sens.reset(); sens.mode = "4xx";
    r = await manual([{ to: "01000000778", content: "a" }]);
    ok("수동 SENS 400 → 502 · 실패수 1 · 발송확인불가 0", r.status === 502 && r.json?.실패수 === 1 && r.json?.발송확인불가 === 0);
    sens.reset();
    const bulk = await manual(Array.from({ length: 5 }, (_, i) => ({ to: "0100000096" + i, content: "[수동] 안내" })));
    ok("[사실] 자동 한도와 무관 — 수동 5건은 나간다", bulk.status === 200 && sens.messages() === 5);
    const over = await manual(Array.from({ length: 101 }, () => ({ to: "01000000999", content: "x" })));
    ok("[사실] 수동은 요청당 100건 상한(101 → 400)", over.status === 400);
    await setPolicy(flow, "A", { auto_on: true, delay_min: 90, daily_max: 50 });
  }

  ok("시험 내내 SENS 외 외부 호출 0", sens.unexpected.length === 0, JSON.stringify(sens.unexpected));
} finally {
  await flow.close();
}

console.log(`\n══ sms-flow-e2e: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
