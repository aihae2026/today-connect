// PC 원본이 서버로 올리는 출결의 회차(roundNo) — excel(폴더 동기화)·sync(충돌 웹 값 적용)가 같은 식을 쓴다.
/* 회차 번호 — 웹 index.html roundNoOf 와 **같은 식**(2026-01-01 기준 주 번호 + 1, daily 수업은 YYYYMMDD).
   서버 push(attendance.set)는 roundNo(0 이상 정수)가 없으면 BAD_ROUND 로 거절하고, D1 은 UNIQUE(enrollment_id, round_no) 라
   같은 날짜를 다른 회차로 보내면 행이 둘이 된다 → **PC 에 이미 있는 행의 round_no 를 먼저**, 없을 때만 계산. */
const ROUND_EPOCH_UTC = Date.UTC(2026, 0, 1);
export function roundNoOfDate(sessionDate, recurrence = "weekly") {
  const p = String(sessionDate || "").split("-").map(Number);
  if (p.length !== 3 || !p[0] || !p[1] || !p[2]) return 0;
  if (recurrence === "daily") return Number(String(sessionDate).replaceAll("-", ""));
  return Math.floor((Date.UTC(p[0], p[1] - 1, p[2]) - ROUND_EPOCH_UTC) / 86400000 / 7) + 1;
}
/** 저장소 기준 회차: 기존 행(묘비 포함)의 round_no → 없으면 수업 반복 방식으로 계산. */
export function roundNoFor(store, classId, memberNo, sessionDate) {
  const prior = store.getAttendance(classId, memberNo, sessionDate);
  if (prior && Number.isInteger(prior.round_no)) return prior.round_no;
  return roundNoOfDate(sessionDate, store.getClass(classId)?.recurrence || "weekly");
}
