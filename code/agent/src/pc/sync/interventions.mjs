// 자동문자 후보 제외(설계안 §6-2·§6-3 c) — PC 모드에서는 개입 기록의 유일한 원본이 SQLite interventions 다.
// auto.mjs 가 CSV(개입갱신) 대신 이것을 쓴다. 발송키 = `날짜|수업명|회원번호`(state.발송키 와 같은 모양) 를 맞추려 수업명을 classes 에서 찾는다.
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

/** @returns {{개입집합:Set<string>, 요약:Map<string,{조치,기록시각}>, 건수:number}} */
export function 개입집합from저장소(store, 날짜 = kstToday()) {
  const rows = store.listInterventions({ sessionDate: 날짜, limit: 5000 });
  const names = new Map();
  const className = id => { if (!names.has(id)) names.set(id, store.getClass(id)?.name ?? ''); return names.get(id); };
  const 개입집합 = new Set(), 요약 = new Map();
  for (const r of rows) {
    const k = `${r.session_date}|${className(r.class_id)}|${r.member_no}`;
    개입집합.add(k);
    const 전 = 요약.get(k);
    if (!전 || String(r.recorded_at) > String(전.기록시각)) 요약.set(k, { 조치: r.action, 기록시각: r.recorded_at || '' });
  }
  return { 개입집합, 요약, 건수: rows.length };
}
