// Shared recurrence semantics: dates are ISO calendar dates, independent of host timezone.
//
// ★ 2026-09-16 — 학사일정(termCalendar)은 여기에 **일부러 없다.** 빠뜨린 것이 아니다.
//   결론: **학사일정은 "기본 조회 범위" 를 정하는 것이지 "그 날 수업이 없다" 고 단정하는 것이
//   아니다.** 기관은 방학에도 보강 수업을 한다. 서버가 학기 밖 저장을 막으면 그 날 출석은 어디에도
//   기록될 수 없고, 강사는 화면에서 찍었는데 400 만 받는다 — 도입 전보다 나쁜 상태다.
//   한동안 프런트(deploy/index.html)만 scheduledOn() 안에서 학사일정까지 함께 봐서 이 서버와 뜻이
//   달랐고, 그 비대칭이 실제 회귀를 냈다(방학 중 오늘 수업 카드 0 건 → 출석 체크 경로 차단).
//   그 회귀를 고치면서 **프런트를 이 서버에 맞췄다** — 프런트의 scheduledOn() 도 이제 주기만 본다.
//   학사일정은 프런트의 scheduledOnInTerm()(월별·임의기간 조회, 최근 회차 창)에서만 걸린다.
//   ★ 그러므로 여기에 termAllows 를 "빠졌으니 넣자" 며 추가하지 말 것. 넣는 순간 방학 보강 출석이
//     막힌다. 정말로 막아야 한다는 결정이 서면 별도 배포·마이그레이션 판단을 먼저 거칠 것.
//   학사일정의 서버 정본은 worker/src/terms.js(/api/terms) 하나다 — 조회용 달력이지 기록 관문이 아니다.
export function validScheduleDate(value){return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;}
export function scheduledOn(cls,date){
  if(!validScheduleDate(date))return false;
  const kind=cls.recurrence||'weekly',anchor=cls.anchorDate??cls.anchor_date;
  if(kind==='daily')return true;
  if(kind==='biweekly')return validScheduleDate(anchor)&&date>=anchor&&(Date.parse(date+'T00:00:00Z')-Date.parse(anchor+'T00:00:00Z'))%(14*86400000)===0;
  return '일월화수목금토'[new Date(date+'T00:00:00Z').getUTCDay()]===cls.day;
}
export function recentScheduleDates(cls,today,count=6){
  const out=[];let at=Date.parse(today+'T00:00:00Z');
  for(let n=0;n<count*14+14&&out.length<count;n++,at-=86400000){const d=new Date(at).toISOString().slice(0,10);if(scheduledOn(cls,d))out.unshift(d);}
  return [...Array(Math.max(0,count-out.length)).fill(''),...out];
}
