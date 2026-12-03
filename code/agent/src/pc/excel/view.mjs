/*
 * PC 원본 → "화면 CLASSES 모양" 보기 (2026-10-13 excel-pc)
 *
 * 공유 모듈 tc-xlsx.js 의 fsRows/fsCurrentSheets/fsPlanFromWorkbook 은 웹 화면의 CLASSES 모양
 *   [{ id, name, day, time, place, tch, mgr, cap, dates:[라벨], _iso:[ISO], rows:[{ memberNo, name, hist:[] }] }]
 * 을 받는다. 웹 fsPlanFromWorkbook 의 규칙을 Node 로 "이식"하는 대신 **같은 함수를 그대로 쓰기 위해** 저장소를
 * 이 모양으로 바꾼다. 열은 웹의 6칸이 아니라 scope(학기 전체 / 전체 / 지정 기간)의 수업일 전부다(SHEET_COLS 해제).
 * 전화번호는 어디에도 싣지 않는다.
 */
const WD_KR = ["일", "월", "화", "수", "목", "금", "토"];
export const labelOf = (iso) => { const d = new Date(iso + "T00:00:00Z"); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${WD_KR[d.getUTCDay()]})`; };

/** 저장소에서 보기를 만든다. 돌려주는 값: { classes(화면 모양), scopeRange:{from,to} } */
export async function buildView(store, scope = "term") {
  const all = await store.listClasses();
  const active = all.filter((c) => (c.status || "active") === "active");
  const classes = [];
  let from = null, to = null;
  for (const c of active) {
    const iso = await store.sessionDates(c.id, scope);
    if (iso.length) { if (!from || iso[0] < from) from = iso[0]; if (!to || iso[iso.length - 1] > to) to = iso[iso.length - 1]; }
    const enr = (await store.listEnrollments(c.id)).filter((e) => e.status === "active");
    const att = await store.listAttendance({ classIds: [c.id], from: iso[0], to: iso[iso.length - 1] });
    const cell = new Map();
    for (const a of att) if (!a.deleted_at && a.status) cell.set(a.member_no + "|" + a.session_date, a.status);
    classes.push({
      id: c.id, name: c.name, day: c.day, time: c.time || "", place: c.place || "", tch: c.tch || "", mgr: c.mgr || "", cap: c.cap ?? "",
      dates: iso.map(labelOf), _iso: iso.slice(),
      rows: enr.map((e) => ({ memberNo: e.member_no, name: e.name, hist: iso.map((d) => cell.get(e.member_no + "|" + d) || "") })),
    });
  }
  return { classes, scopeRange: { from, to } };
}

/** C3 판정용 스냅숏 — 파일을 만들 때의 칸 값. 키는 평면 문자열(저장·비교가 단순하다). */
export function snapshotOf(classes) {
  const cells = {};
  for (const c of classes) {
    for (const f of ["name", "day", "time", "place", "tch", "mgr", "cap"]) cells[`cls|${c.id}|${f}`] = String(c[f] ?? "");
    cells[`clsx|${c.id}`] = "1";
    for (const r of c.rows) {
      if (r.memberNo) { cells[`roster|${c.id}|${r.memberNo}`] = "1"; cells[`mem|${c.id}|${r.memberNo}`] = r.name; }
      c._iso.forEach((d, j) => { if (d) cells[`att|${c.id}|${r.memberNo}|${d}`] = r.hist[j] || ""; });
    }
  }
  return cells;
}
