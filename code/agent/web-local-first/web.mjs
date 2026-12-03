import { seal, open, id } from '/assets/crypto.mjs';
import { table, choices, labelStatus } from './widgets.mjs';
const $ = s => document.querySelector(s);
let pairing, catalog = { programs: [], members: [] }, detail = {}, roster, uncertain;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
const notify = (text, error = false) => { $('#notice').textContent = text; $('#notice').classList.toggle('error', error); };
const values = form => Object.fromEntries(new FormData(form));
async function request(command) {
  if (!pairing) throw new Error('기관 PC를 연결해 주세요.');
  const requestId = id();
  const metadata = { institution: pairing.institution, deviceId: pairing.deviceId, requestId, direction: 'request', expiresAt: Date.now() + 30000 };
  const envelope = await seal(pairing.key, metadata, command);
  const response = await fetch(`/api/relay/${pairing.institution}/request`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pairing.relayToken}` }, body: JSON.stringify(envelope), cache: 'no-store', signal: AbortSignal.timeout(25000) });
  if (!response.ok) { const error = await response.json().catch(() => ({})); throw new Error(error.error || '원본 연결을 확인해 주세요.'); }
  const result = await open(pairing.key, await response.json(), { institution: pairing.institution, deviceId: pairing.deviceId, requestId, direction: 'response' });
  if (!result.ok) { const e = new Error(result.error); e.confirmed = true; throw e; }
  return result.data;
}
async function run(fn) {
  document.body.classList.add('busy');
  try { await fn(); } catch (e) { notify(e.message || '요청을 처리하지 못했습니다.', true); }
  finally { document.body.classList.remove('busy'); }
}
async function write(action, payload, baseVersion, retryCommand) {
  if (uncertain && !retryCommand) throw new Error('결과 미확인 작업을 먼저 재시도해 주세요.');
  const command = retryCommand || { operationId: id(), action, payload, baseVersion };
  uncertain = command; $('#retry').hidden = false;
  notify('원본 DB에 저장을 요청하고 있습니다…');
  try { await request(command); uncertain = null; $('#retry').hidden = true; }
  catch (e) { if (e.confirmed) { uncertain = null; $('#retry').hidden = true; } throw e; }
  await refresh(); notify('원본 DB 저장 완료');
}
async function refresh() {
  catalog = await request({ action: 'catalog.read' });
  table($('#catalog'), ['프로그램','시간','장소','강사','정원','참여','대기','바로접수'], catalog.programs.map(p => [p.name,p.time,p.place,p.instructor,p.capacity,p.participants,p.waiting,p.available]));
  choices($('#program'), catalog.programs, 'code', 'name');
  document.querySelectorAll('.programChoice').forEach(e => choices(e, catalog.programs, 'code', 'name'));
  choices($('#memberChoice'), catalog.members.map(m => ({ ...m, title: `${m.no} · ${m.name}` })), 'no', 'title');
  choices($('#interventionMember'), catalog.members.map(m => ({ ...m, title: `${m.no} · ${m.name}` })), 'no', 'title');
  if ($('#program').value) await loadProgram();
  else { $('#roster').replaceChildren(); $('#interventions').replaceChildren(); }
  if (catalog.memberCount > catalog.limit) notify('회원 조회 상한을 초과했습니다. 전체 회원 검색 기능이 필요합니다.', true);
}
async function loadProgram() {
  detail = await request({ action: 'program.read', payload: { program: $('#program').value } });
  choices($('#session'), detail.sessions.map(s => ({ ...s, title: `${new Date(s.starts).toLocaleString()}${s.status === 'cancelled' ? ' · 휴강' : ''}` })), 'id','title');
  table($('#enrollments'), ['회원번호','이름','상태','적용 시각'], detail.enrollments.map(e => [e.member,e.name,labelStatus(e.status),new Date(e.effective).toLocaleString()]));
  if ($('#session').value) await loadRoster(); else { $('#roster').replaceChildren(); $('#interventions').replaceChildren(); }
}
async function loadRoster() {
  roster = await request({ action: 'roster.read', payload: { program: $('#program').value, session: $('#session').value } });
  table($('#roster'), ['회원번호','이름','출석 상태','저장'], roster.rows.map(r => {
    const select = document.createElement('select');
    choices(select, ['unrecorded','present','absent','excused'].map(v => ({ value: v, label: labelStatus(v) })), 'value','label');
    select.value = r.attendance || 'unrecorded'; select.disabled = !r.eligible;
    const save = document.createElement('button'); save.textContent = '저장'; save.disabled = !r.eligible;
    save.onclick = () => run(() => write('attendance.record', { session: roster.session.id, member: r.member, status: select.value }, r.attendanceVersion));
    return [r.member, r.name, r.eligible ? select : labelStatus(r.display), save];
  }));
  table($('#interventions'), ['이름','조치','사유','상태','처리'], roster.interventions.map(i => {
    const cancel = document.createElement('button'); cancel.textContent = '기록 취소'; cancel.disabled = !!i.cancelled || pairing.role === 'teacher';
    cancel.onclick = () => run(() => write('intervention.cancel', { id: i.id, session: i.session, member: i.member }, i.version));
    return [i.name,i.action,JSON.parse(i.reasons).join(', '),i.cancelled ? '취소됨' : '기록됨',cancel];
  }));
}
$('#connect').onclick = () => run(async () => {
  const candidate = JSON.parse($('#pair').value);
  const slug = location.pathname.split('/').filter(Boolean)[0];
  if (candidate.v !== 1 || candidate.institution !== slug || candidate.relayUrl !== location.origin) throw new Error('현재 기관 주소와 연결 정보가 다릅니다.');
  pairing = candidate;
  await refresh(); $('#pair').value = ''; $('#pairing').hidden = true; $('#workspace').hidden = false; $('#institution').textContent = slug;
  $('#adminPanel').hidden = pairing.role === 'teacher'; notify('원본 DB 연결 완료');
});
$('#disconnect').onclick = () => { pairing = null; catalog = {}; detail = {}; roster = null; uncertain = null; location.reload(); };
$('#refresh').onclick = () => run(async () => { await refresh(); notify('원본 DB 조회 완료'); });
$('#retry').onclick = () => run(() => write(null,null,null,uncertain));
$('#program').onchange = () => run(loadProgram); $('#loadRoster').onclick = () => run(loadRoster);
$('#memberForm [name=no]').onchange = e => {
  const m = catalog.members.find(m => m.no === e.target.value);
  $('#memberForm').dataset.version = m?.version || 0;
  for (const field of ['name','phone']) $('#memberForm').elements[field].value = m?.[field] || '';
};
$('#programForm [name=code]').onchange = e => {
  const p = catalog.programs.find(p => p.code === e.target.value);
  $('#programForm').dataset.version = p?.version || 0;
  for (const field of ['name','time','place','instructor','capacity']) $('#programForm').elements[field].value = p?.[field] ?? '';
};
$('#memberForm').onsubmit = e => { e.preventDefault(); run(async () => { const p = values(e.target); await write('member.save',p,Number(e.target.dataset.version || 0)); e.target.dataset.version = catalog.members.find(m => m.no === p.no)?.version || 0; }); };
$('#programForm').onsubmit = e => { e.preventDefault(); run(async () => { const p = values(e.target); p.capacity = Number(p.capacity); await write('program.save',p,Number(e.target.dataset.version || 0)); e.target.dataset.version = catalog.programs.find(m => m.code === p.code)?.version || 0; }); };
$('#enrollmentForm').onsubmit = e => { e.preventDefault(); run(async () => {
  const p = values(e.target); p.effective = new Date(p.effective).toISOString();
  const d = await request({ action: 'program.read', payload: { program: p.program } });
  const row = d.enrollments.find(r => r.member === p.member);
  if (!confirm(`${p.member} 회원의 등록 상태를 ${labelStatus(p.status)}로 변경하시겠습니까?`)) return;
  return write('enrollment.change',p,row?.version || 0);
}); };
$('#sessionForm').onsubmit = e => { e.preventDefault(); run(async () => {
  const p = values(e.target); p.starts = new Date(p.starts).toISOString();
  const d = await request({ action: 'program.read', payload: { program: p.program } });
  return write('session.save',p,d.sessions.find(s => s.id === p.id)?.version || 0);
}); };
$('#interventionForm').onsubmit = e => { e.preventDefault(); run(() => {
  const p = values(e.target); p.reasons = p.reason ? [p.reason] : []; delete p.reason;
  p.id = id(); p.session = $('#session').value;
  return write('intervention.create',p,0);
}); };
window.addEventListener('beforeunload', e => { if (uncertain) { e.preventDefault(); e.returnValue = ''; } });
