/**
 * sms-auto-rules.js 단위 시험 — 2026-10-29 w9-smsflow (R1·R2)
 *   틀 일치(자리·반복·길이·줄바꿈·특수문자 수업명) · 틀 없을 때 90바이트 상한 · 휴대전화 형식 · 당일 결석
 *   · 운영 PC(agent/src/sync.mjs 문구만들기)가 실제로 만드는 문구가 통과하는지
 * 실행: cd backend-base/worker && node test/sms-auto-rules-test.mjs
 */
import { templateMatcher, contentCheck, precheckAuto, isMobile, byteLen, SMS_MAX_BYTES, R } from "../src/sms-auto-rules.js";
import { 문구만들기 } from "../../../agent/src/sync.mjs";

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};

const DEF = "{이름} 님, 오늘 {수업} 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.";
const m = templateMatcher(DEF);
ok("기본 틀 + 정상 채움 통과", m("김순자 님, 오늘 노래교실 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.", "노래교실"));
ok("수업 이름이 다르면 불일치", !m("김순자 님, 오늘 요가 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.", "노래교실"));
ok("뒤에 글자를 덧붙이면 불일치", !m("김순자 님, 오늘 노래교실 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다. 광고", "노래교실"));
ok("이름 20자 통과 · 21자 불일치", m(`${"가".repeat(20)} 님, 오늘 노래교실 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.`, "노래교실")
   && !m(`${"가".repeat(21)} 님, 오늘 노래교실 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.`, "노래교실"));
ok("이름 자리 줄바꿈 불일치", !m("김\n광고 님, 오늘 노래교실 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.", "노래교실"));
ok("수업 이름의 정규식 특수문자(+.()?)는 글자 그대로", templateMatcher("{수업}!")("C++ (기초).?!", "C++ (기초).?") && !templateMatcher("{수업}!")("Cxx (기초).?!", "C++ (기초).?"));
const rep = templateMatcher("[{기관}] {이름} 님 · {이름} 님");
ok("같은 자리 반복은 같은 값", rep("[샘플] 홍 님 · 홍 님", "x") && !rep("[샘플] 홍 님 · 박 님", "x"));
ok("빈 틀이면 matcher 없음", templateMatcher("  ") === null);

/* 운영 PC 가 만드는 문구 그대로 */
const conf = { 기관: { 이름: "○○노인복지관" }, 문자: { 기본문구: DEF } };
const pcText = 문구만들기(conf, { 이름: "홍길동", 수업명: "어르신 스마트폰 활용 교실" });
ok("PC 문구만들기 결과가 같은 틀로 통과(긴 수업명 · LMS 크기)", m(pcText, "어르신 스마트폰 활용 교실") && byteLen(pcText) > SMS_MAX_BYTES, `${byteLen(pcText)}바이트`);
const conf2 = { 기관: { 이름: "○○노인복지관" }, 문자: { 기본문구: "[{기관}] {이름} 님, 오늘 {수업} 못 오셨네요. 괜찮으신지 연락 주세요." } };
ok("설정 예시 틀({기관} 포함)도 그 틀이면 통과",
   templateMatcher(conf2.문자.기본문구)(문구만들기(conf2, { 이름: "홍길동", 수업명: "노래교실" }), "노래교실"));

/* 틀이 없을 때 */
const base = { memberNo: "M1", classId: "c1", date: "2026-10-29", className: "노래교실" };
let r = contentCheck([{ ...base, content: "가".repeat(45) }, { ...base, content: "가".repeat(46) }], null);
ok("틀 없음 → 90바이트까지 통과 · 91바이트 이상 CONTENT_TOO_LONG", r.ok.length === 1 && r.excluded[0]?.코드 === R.TOO_LONG);
r = contentCheck([{ ...base, content: "가".repeat(46) }], DEF);
ok("틀 있음 → 길이가 아니라 틀로 본다(TEMPLATE_MISMATCH)", r.excluded[0]?.코드 === R.TEMPLATE);

/* 번호·날짜 */
ok("휴대전화 010/011/016/017/018/019 · 10~11자리", ["01012345678", "0111234567", "01912345678"].every(isMobile));
ok("유선·인터넷전화·안심번호·자리수 이상은 아님", !["0212345678", "07012345678", "050412345678", "0101234567890", "01212345678", ""].some(isMobile));
r = precheckAuto([{ ...base, to: "01012345678" }, { ...base, to: "01012345678", date: "2026-10-28" }, { ...base, to: "0212345678" }], "2026-10-29");
ok("precheck: 오늘·휴대 통과 / 어제 NOT_TODAY / 유선 BAD_PHONE",
   r.ok.length === 1 && r.excluded.map((x) => x.코드).join() === [R.NOT_TODAY, R.BAD_PHONE].join(), JSON.stringify(r.excluded));

console.log(`\n══ sms-auto-rules: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
