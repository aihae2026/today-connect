import { table, choices, labelStatus } from './widgets.mjs';
const $ = s => document.querySelector(s);
let catalog;
const notify = (message, error = false) => { $('#notice').textContent = message; $('#notice').classList.toggle('error',error); };
// 세션 없음(401): 주소를 직접 열었거나 프로그램을 다시 켰다. 이 PC 의 다른 Windows 계정이 명부를 보지 못하게 하는 보호다.
const NO_SESSION = '화면 세션이 없습니다. 바탕화면의 TodaysConnection Local 바로가기로 다시 여세요. (주소를 직접 열거나 프로그램을 다시 켠 경우 필요합니다)';
class NoSession extends Error {}
function lockScreen() { $('#setup').hidden = true; $('#viewer').hidden = true; $('#pair').value = ''; notify(NO_SESSION, true); }
async function api(url, body) { const r = await fetch(url, body ? { method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body) } : { cache:'no-store' }); if (r.status === 401) throw new NoSession(NO_SESSION); const result = await r.json(); if (!r.ok) throw new Error(result.error); return result; }
async function run(fn) { try { await fn(); } catch (e) { if (e instanceof NoSession) lockScreen(); else notify(e.message,true); } }
async function load() {
  const s = await api('/api/status'); if (s.authenticated === false) throw new NoSession(NO_SESSION);
  $('#setup').hidden = s.configured; $('#viewer').hidden = !s.configured;
  if (!s.configured) { notify('기관과 저장 위치를 설정해 주세요.'); return; }
  $('#status').textContent = `${s.institution} · ${s.online ? '중계 연결됨' : '중계 미연결'}`;
  $('#paths').textContent = `원본: ${s.databasePath} / 백업: ${s.backupDirectory || '지정 안 함'} / 사본 생성: ${s.backup?.at ? new Date(s.backup.at).toLocaleString() : '아직 없음'}${s.backup?.error ? ' · '+s.backup.error : ''}`;
  $('#webLink').href = s.webUrl;
  table($('#devices'),['기기','역할','프로그램','관리'],s.devices.map(d => {
    const button = document.createElement('button'); button.textContent = '승인 해제'; button.onclick = () => run(async () => { await api('/api/devices/revoke',{id:d.id}); await load(); });
    return [d.id.slice(0,8),d.role,d.programs.join(', '),button];
  }));
  catalog = await api('/api/view');
  table($('#catalog'),['프로그램','정원','참여','대기','바로접수'],catalog.programs.map(p => [p.name,p.capacity,p.participants,p.waiting,p.available]));
  choices($('#program'),catalog.programs,'code','name'); renderMembers();
  if ($('#program').value) await loadProgram();
  notify(s.online ? '원본 DB 조회 완료' : '원본 조회 가능 · 웹 중계 연결을 확인해 주세요.');
}
function renderMembers() { const q = $('#search').value; table($('#members'),['회원번호','이름','연락처'],catalog.members.filter(m => m.no.includes(q)||m.name.includes(q)).map(m=>[m.no,m.name,m.phone])); }
async function loadProgram() {
  const d = await api(`/api/view?${new URLSearchParams({action:'program.read',program:$('#program').value})}`);
  choices($('#session'),d.sessions.map(s=>({...s,title:new Date(s.starts).toLocaleString()})),'id','title');
  if ($('#session').value) await loadRoster();
}
async function loadRoster() {
  const r = await api(`/api/view?${new URLSearchParams({action:'roster.read',program:$('#program').value,session:$('#session').value})}`);
  table($('#roster'),['회원번호','이름','현재 등록','출석 기록','회차 대상'],r.rows.map(x=>[x.member,x.name,labelStatus(x.registrationStatus),labelStatus(x.display),x.eligible?'대상':'대상 아님']));
  table($('#interventions'),['회원','조치','사유','상태'],r.interventions.map(i=>[i.name,i.action,JSON.parse(i.reasons).join(', '),i.cancelled?'취소됨':'기록됨']));
}
$('#setupForm').onsubmit = e => { e.preventDefault(); run(async()=>{await api('/api/setup',Object.fromEntries(new FormData(e.target)));e.target.reset();await load();}); };
$('#deviceForm').onsubmit = e => { e.preventDefault(); run(async()=>{const p=Object.fromEntries(new FormData(e.target));p.programs=p.programs.split(',').map(s=>s.trim()).filter(Boolean);const r=await api('/api/devices',p);$('#pair').value=r.pairing;$('#pair').hidden=false;$('#clearPair').hidden=false;await load();}); };
$('#clearPair').onclick = () => {$('#pair').value='';$('#pair').hidden=true;$('#clearPair').hidden=true;};
$('#refresh').onclick=()=>run(load);$('#program').onchange=()=>run(loadProgram);$('#load').onclick=()=>run(loadRoster);$('#search').oninput=renderMembers;
$('#backup').onclick=()=>run(async()=>{const r=await api('/api/backup',{});notify(r.message);});
run(load);
setInterval(() => { if (!document.hidden && $('#pair').hidden) run(load); }, 10000);
