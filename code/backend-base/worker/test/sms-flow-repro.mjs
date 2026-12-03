/**
 * 자동발송 흐름 결함 재현 — 2026-10-29 w9-smsflow
 *
 * ★ 이 파일은 package.json 기본 test 에 넣지 않는다. 결함이 **지금 재현되는지**를 확인하는 특성 시험이다.
 *   각 항목은 "결함이 그대로 있다" 를 단언한다 — 재현되면 ✓(재현됨), 고쳐져서 재현되지 않으면 ✗ 로
 *   보이고 종료코드 1 이 된다(그때는 그 항목을 정상 시험으로 옮기고 여기서 지울 것).
 *
 *   R1(화면 쪽 남음) 서버는 2026-10-29 수정(회원번호·날짜가 실린 수동 발송은 자동발송 건을 건너뜀).
 *      화면이 수업ID·제외·자동발송 표식을 아직 다루지 않는다 — 다른 담당 몫.
 *   (R2 는 2026-10-29 수정 · 정식 시험으로 옮김: sms-flow-e2e-test.mjs 8절)
 *   R3 PC 프로그램이 서버 '제외' 를 회원번호로만 맞춰, 실제로 나간 건을 '제외' 로 적고 기억하지 않는다
 *      (같은 날 두 수업 결석 / 결합 중복 줄)
 *   R4 PC 프로그램은 '발송 확인 불가' 를 '실패' 로 적고 기억하지 않아, 점검마다 같은 건을 서버에 다시
 *      묻고 이력 CSV 에 '제외' 줄이 쌓인다 · 화면의 '오늘 보낸 자동 문자' 는 PC 기억 기준이라 서버 집계와 어긋난다
 *
 * 실행: cd backend-base/worker && node test/sms-flow-repro.mjs
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  startFlow, setPolicy, seedAbsent, logRows, kst, DEFAULT_TPL,
} from "./sms-flow-harness.mjs";
import { 자동발송, 장치상태 } from "../../../agent/src/auto.mjs";
import * as state from "../../../agent/src/state.mjs";

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ 재현됨: " + label); }
  else { fail++; console.log("  ✗ 재현 안 됨(고쳐졌나?): " + label + (detail ? "  → " + String(detail).slice(0, 300) : "")); }
};
const section = (t) => console.log("\n▌" + t);

const flow = await startFlow();
const { sens } = flow;
try {
  await setPolicy(flow, "A", { auto_on: true, delay_min: 60, daily_max: 50 });

  section("R1(화면 쪽 남음) 화면이 자동발송 여부를 모른다");
  {
    /* 서버 부분은 2026-10-29 에 고쳤다 — 회원번호·날짜가 실린 수동 발송은 자동발송 건을 건너뛴다
       (정식 시험: sms-flow-e2e-test.mjs 9절). 화면 쪽은 다른 담당이 고친다. 아래는 그 화면 상태다. */
    const idx = await fs.readFile(new URL("../../../deploy/index.html", import.meta.url), "utf8");
    ok("화면(deploy/index.html)이 auto_sent_log/자동발송됨 을 읽는 곳이 없다 — 기본 선택은 브라우저 저장(SENT)뿐",
       !/AUTO_SENT|auto[-_]sent/i.test(idx) && /ABS_PICK = new Set\(rows\.filter\(r => r\.st === "ok" && !SENT\[r\.key\]\)/.test(idx));
    ok("화면 수동 발송 본문에 수업ID 가 없다(서버는 회원번호·날짜로만 대조)",
       /회원번호:r\.memberNo, 이름:r\.name, 수업명:r\.cls, 날짜:r\.date \}/.test(idx) && !/수업ID:r\.clsId/.test(idx));
    ok("화면이 성공 응답이면 고른 행 전부를 SENT 로 표시한다(서버가 '제외' 한 건까지)",
       /rows\.forEach\(r => \{ SENT\[r\.key\] = at; delete UNSURE\[r\.key\]; \}\)/.test(idx) && !/j\.제외/.test(idx));
  }

  /* R2 는 2026-10-29 에 고쳤다 — 정식 시험: sms-flow-e2e-test.mjs 8절. */

  section("R3 PC 가 서버 '제외' 를 회원번호로만 맞춘다");
  {
    /* 같은 회원이 오늘 두 수업에 결석: c1 은 보낼 대상, c2 는 결석계가 있어 서버가 뺀다 */
    await seedAbsent(flow, "A", "M020", { classId: "c1" });
    await seedAbsent(flow, "A", "M020", { classId: "c2" });
    await flow.insts.A.db.prepare("INSERT INTO absence_notices (class_id, member_no, session_date) VALUES ('c2','M020',?1)").bind(kst(0)).run();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tc-smsflow-repro-"));
    await fs.writeFile(path.join(dir, "회원명부.csv"), "회원번호,이름,전화번호,수신거부\nM020,가,01000000020,\nM021,나,01000000021,\n", "utf8");
    const conf = {
      기관: { 이름: "시험기관", 서버: flow.url, 동기화키: flow.insts.A.syncKey },
      폴더: { 경로: dir, 회원명부: "회원명부.csv" },
      문자: { 사용: true, 모의발송: false, 기본문구: DEFAULT_TPL, 발송금지시간: { 시작: 0, 끝: 0 },
              자동발송: { 사용: true, 지연분: 60, 하루최대: 50 } },
    };
    const 줄 = (no, cls) => ({ 날짜: kst(0), 회차: 1, 수업ID: cls, 수업명: cls === "c1" ? "노래교실" : "요가", 회원번호: no,
      이름: "x", 상태: "결석", 결석계: "", 기록시각: new Date(Date.now() - 3 * 3600e3).toISOString() });
    sens.reset();
    const r = await 자동발송(conf, { 마지막: { 결합: [줄("M020", "c1"), 줄("M020", "c2")] } });
    const 이력 = (await fs.readFile(path.join(dir, "문자_발송이력.csv"), "utf8"));
    ok("SENS 는 1건 보냈는데 PC 결과는 보낸수 0 · '생략'", sens.messages() === 1 && r.보낸수 === 0 && r.결과 === "생략", JSON.stringify(r));
    ok("PC 이력 CSV 에 '성공' 줄이 없고 두 줄 다 '제외'", !/,성공,/.test(이력) && (이력.match(/,제외,/g) || []).length === 2, 이력);
    const st = await state.읽기(conf);
    ok("PC 기억(보낸것)에 실제로 나간 c1 건이 없다", !Object.keys(st.보낸것 || {}).some((k) => k.includes("M020")));

    /* 결합 중복 줄도 같은 결과 */
    await seedAbsent(flow, "A", "M021");
    sens.reset();
    const r2 = await 자동발송(conf, { 마지막: { 결합: [줄("M021", "c1"), 줄("M021", "c1")] } });
    ok("결합 중복 줄: SENS 1건 · PC 보낸수 0", sens.messages() === 1 && r2.보낸수 === 0, JSON.stringify(r2));
  }

  section("R4 '발송 확인 불가' 가 PC 에서 '실패' 로 적히고, 점검마다 다시 묻는다");
  {
    await seedAbsent(flow, "A", "M030");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tc-smsflow-repro-"));
    await fs.writeFile(path.join(dir, "회원명부.csv"), "회원번호,이름,전화번호,수신거부\nM030,가,01000000030,\n", "utf8");
    const conf = {
      기관: { 이름: "시험기관", 서버: flow.url, 동기화키: flow.insts.A.syncKey },
      폴더: { 경로: dir, 회원명부: "회원명부.csv" },
      문자: { 사용: true, 모의발송: false, 기본문구: DEFAULT_TPL, 발송금지시간: { 시작: 0, 끝: 0 },
              자동발송: { 사용: true, 지연분: 60, 하루최대: 50 } },
    };
    const 결합 = [{ 날짜: kst(0), 회차: 1, 수업ID: "c1", 수업명: "노래교실", 회원번호: "M030", 이름: "가", 상태: "결석",
                   결석계: "", 기록시각: new Date(Date.now() - 3 * 3600e3).toISOString() }];
    sens.reset(); sens.mode = "5xx";
    const a = await 자동발송(conf, { 마지막: { 결합 } });
    sens.reset();
    const 서버호출전 = sens.calls.length;
    for (let i = 0; i < 3; i++) await 자동발송(conf, { 마지막: { 결합 } });
    const 이력 = await fs.readFile(path.join(dir, "문자_발송이력.csv"), "utf8");
    ok("불명확 건의 PC 이력 결과 칸이 '실패'", a.결과 === "실패" && /,실패,/.test(이력));
    ok("이후 점검 3번마다 서버에 다시 요청하고 '제외' 줄이 3개 쌓인다(SENS 는 0)", (이력.match(/,제외,/g) || []).length === 3 && sens.calls.length === 서버호출전);
    const 장치 = await 장치상태(conf, {});
    const 서버 = (await logRows(flow, "A")).filter((x) => x.sent_date === kst(0) && x.member_no === "M030").length;
    ok("화면용 '오늘 보낸 수'(PC 기억) 0 ≠ 서버 집계 1", 장치.오늘보낸수 === 0 && 서버 === 1, `${장치.오늘보낸수} vs ${서버}`);
  }
} finally {
  await flow.close();
}
console.log(`\n══ sms-flow-repro: 재현 ${pass} · 재현 안 됨 ${fail} ══`);
process.exit(fail ? 1 : 0);
