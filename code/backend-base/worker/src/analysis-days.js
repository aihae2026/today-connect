// One calendar date per member across ALL programmes. Names never enter this module.
export const emptyDays = () => ({expected:0,present:0,absent:0,partial:0,excused:0,unknown:0,consecutive:0});
export function combineDays(sessions) {
  const dates=new Map();
  for(const s of sessions) {
    if(s.cancelled) continue;
    const list=dates.get(s.date)||[]; list.push(s.status);dates.set(s.date,list);
  }
  const out=emptyDays();let streak=0;
  for(const [,statuses] of [...dates].sort(([a],[b])=>a.localeCompare(b))) {
    out.expected++;
    const required=statuses.filter(s=>s!=='공결');
    const hasPresent=required.includes('출석'),hasAbsent=required.includes('결석');
    const unknown=required.some(s=>s!=='출석' && s!=='결석');
    if(!required.length) out.excused++;
    if(hasPresent) out.present++;
    if(unknown) out.unknown++;
    if(hasAbsent && (hasPresent || unknown)) out.partial++;
    const full=required.length>0 && required.every(s=>s==='결석');
    if(full) out.absent++;
    streak=full?streak+1:0;
  }
  out.consecutive=streak;
  return out;
}
