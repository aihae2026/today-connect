// PC 원본 모드 자동 결석 문자 — 서버 모드의 auto.mjs·send.mjs·missed.mjs 를 **그대로** 쓰고 데이터 출처만 PC SQLite 로 바꾸는 어댑터.
//   설계안 §6-2·§6-3(c): PC 가 후보를 만들고 전화번호를 본문에 실어 서버(POST /api/sms/send-auto, 기관 SENS 자격)가 보낸다.
//   · 출결(오늘 결석)·회원(전화·수신거부)·결석계·등록 상태 → SQLite (서버 모드의 출결 결합·회원명부.csv 자리)
//   · 개입 있음 제외 → SQLite interventions (auto.mjs 의 옵션.store 경로 — 이미 있던 것)
//   · 보낸 기록 → SQLite sms_log (이행 CLI 가 .동기화상태.json 을 옮긴 것과 같은 키: 발송키 · `모의|`발송키 · `확인불가|`발송키)
//   · 규칙(자동발송 사용·지연·하루최대·발송금지시간·문구) → 서버 export/sms-policy (서버 모드 규칙받기와 같은 칸). 받기 전에는 '꺼짐'.
//   · 문자.사용·모의발송·로컬정지 → 설정 파일의 "문자" 칸(옛 config.json 과 같은 키). 없으면 사용 false·모의 true — 설치 직후 보내지 않는다.
//   · 미발송 기록·이력 CSV(문자_발송이력.csv)는 서버 모드 그대로 원본 DB 옆 '자동문자' 폴더의 .동기화상태.json 에(전화번호는 남지 않는다).
//   · 하트비트(api/sync/heartbeat 의 자동발송 칸) → 웹 '자동 발송 장치' 카드 갱신. 서버 모드처럼 미발송 건수 꼬리표가 붙는다.
import path from 'node:path';
import { 자동발송, 장치상태 } from '../../auto.mjs';
import * as state from '../../state.mjs';
import { 명부맵, 전화번호검사 } from '../../store.mjs';
import { 정책받기, 완료보고 } from '../../server.mjs';

const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const 모의접두 = '모의|', 불가접두 = '확인불가|';

/** PC 설정(normalizePcConfig 결과 + 원문의 문자 칸) → 서버 모드 auto.mjs 가 읽는 conf 모양. */
export function 자동문자설정(conf, raw = {}) {
  const 문자 = raw?.문자 || {};
  const 자동 = 문자.자동발송 || {};
  return {
    기관: { 이름: conf.institutionName || conf.institution, 서버: conf.server, 동기화키: conf.syncKey },
    폴더: { 경로: path.join(path.dirname(conf.db), '자동문자') },
    문자: {
      사용: 문자.사용 === true,
      모의발송: 문자.모의발송 !== false,
      /* 아래는 서버 규칙을 받으면 덮어쓴다. 받기 전에는 자동발송 꺼짐. */
      발송금지시간: { 시작: 21, 끝: 8 },
      기본문구: '',
      자동발송: { 사용: false, 로컬정지: 자동.로컬정지 === true, 지연분: 90, 하루최대: 50 },
    },
  };
}

/** 서버 모드 index.mjs 규칙받기 와 같은 칸을 메모리 설정에 반영한다(설정 파일에는 쓰지 않는다). */
async function 규칙받기(ac, 상태) {
  try {
    const p = await 정책받기(ac);
    const a = ac.문자.자동발송;
    if (typeof p.자동발송?.사용 === 'boolean') a.사용 = p.자동발송.사용;
    if (Number.isInteger(p.자동발송?.지연분)) a.지연분 = p.자동발송.지연분;
    if (Number.isInteger(p.자동발송?.하루최대)) a.하루최대 = p.자동발송.하루최대;
    if (Number.isInteger(p.발송금지시간?.시작)) ac.문자.발송금지시간.시작 = p.발송금지시간.시작;
    if (Number.isInteger(p.발송금지시간?.끝)) ac.문자.발송금지시간.끝 = p.발송금지시간.끝;
    if (typeof p.기본문구 === 'string' && p.기본문구.trim()) ac.문자.기본문구 = p.기본문구;
    상태.규칙 = { 받음: true, 시각: new Date().toISOString() };
  } catch (e) {
    상태.규칙 = { 받음: false, 시각: new Date().toISOString(), 오류: e.message };
  }
}

/** SQLite 회원 → 서버 모드 회원명부(명부맵)와 같은 모양. 전화번호 검사도 같은 함수. */
export function 명부from저장소(store) {
  const map = new 명부맵();
  for (const m of store._all('SELECT member_no, name, phone, opt_out FROM members')) {
    const 전화 = 전화번호검사(m.phone);
    if (전화.오류) map.번호오류.push({ 회원번호: m.member_no, 이름: m.name || '', 오류: 전화.오류 });
    map.set(m.member_no, { 회원번호: m.member_no, 이름: m.name || '', 전화번호: 전화.번호, 번호오류: 전화.오류, 수신거부: !!m.opt_out });
  }
  return map;
}

/** 오늘 출결 → 서버 모드 동기화 결과의 '결합'(오늘치) 모양. 지운 출결·비활성 등록은 뺀다. */
export function 결합from저장소(store, 날짜 = kstToday()) {
  return store._all(`SELECT a.class_id, c.name AS class_name, a.member_no, a.status, a.recorded_at, m.name AS member_name,
      EXISTS(SELECT 1 FROM absence_notices n WHERE n.class_id=a.class_id AND n.member_no=a.member_no AND n.session_date=a.session_date) AS notice
    FROM attendance a JOIN classes c ON c.id=a.class_id
    LEFT JOIN members m ON m.member_no=a.member_no
    LEFT JOIN enrollments e ON e.class_id=a.class_id AND e.member_no=a.member_no
    WHERE a.session_date=? AND a.deleted_at IS NULL AND (e.status IS NULL OR e.status='active')
    ORDER BY c.name, a.member_no`, 날짜)
    .map(r => ({ 날짜, 수업명: r.class_name, 수업ID: r.class_id, 회원번호: r.member_no, 이름: r.member_name || '', 상태: r.status || '',
      결석계: r.notice ? '예' : '', 기록시각: r.recorded_at || '' }));
}

/** sms_log → 기억 파일(보낸것·모의보낸것·확인불가)에 합친다. sms_log 가 원본이다(있는 기록은 지우지 않는다). */
async function 기억채우기(store, ac) {
  const st = await state.읽기(ac);
  st.보낸것 ||= {}; st.모의보낸것 ||= {}; st.확인불가 ||= {};
  for (const r of store._all('SELECT key, sent_at FROM sms_log WHERE sent_at IS NOT NULL')) {
    if (r.key.startsWith(모의접두)) st.모의보낸것[r.key.slice(모의접두.length)] ||= { 시각: r.sent_at, 모의: true };
    else if (r.key.startsWith(불가접두)) st.확인불가[r.key.slice(불가접두.length)] ||= r.sent_at;
    else st.보낸것[r.key] ||= r.sent_at;
  }
  await state.쓰기(ac, st);
}

/** 기억 파일의 새 발송 기록 → sms_log. */
async function 기록옮기기(store, ac) {
  const st = await state.읽기(ac);
  const 있음 = new Set(store._all('SELECT key FROM sms_log WHERE sent_at IS NOT NULL').map(r => r.key));
  const 시각 = v => (typeof v === 'string' ? v : v?.시각 || new Date().toISOString());
  store.transaction(s => {
    for (const [k, v] of Object.entries(st.보낸것 || {})) if (!있음.has(k)) s.smsLogSent(k, { sentAt: 시각(v), kind: 'absence' });
    for (const [k, v] of Object.entries(st.모의보낸것 || {})) if (!있음.has(모의접두 + k)) s.smsLogSent(모의접두 + k, { sentAt: 시각(v), kind: '모의' });
    for (const [k, v] of Object.entries(st.확인불가 || {})) if (!있음.has(불가접두 + k)) s.smsLogSent(불가접두 + k, { sentAt: 시각(v), kind: '확인불가' });
  });
}

/**
 * 자동문자 장치. run() 한 번 = 서버 모드 자동점검 한 번(+ 규칙받기 + 하트비트).
 * @param {{store, conf, raw, withLock, log}} o  withLock = sync.withLock(저장소를 만지는 일은 그 안에서)
 */
export function createAutoSms({ store, conf, raw = {}, withLock = fn => fn(), log = console }) {
  const ac = 자동문자설정(conf, raw);
  const 상태 = { 마지막: null, 자동: null, 규칙: null };
  let 도는중 = null;
  async function 한번() {
    await 규칙받기(ac, 상태);
    let 명부;
    await withLock(async () => {
      상태.마지막 = { 결합: 결합from저장소(store) };
      명부 = 명부from저장소(store);
      await 기억채우기(store, ac);
    });
    let r;
    try { r = await 자동발송(ac, 상태, { store, 명부 }); }
    catch (e) { r = { 돌았나: false, 보낸수: 0, 이유: e.message }; log.error?.(`[자동발송] 실패 — ${e.message}`); }
    finally { await withLock(() => 기록옮기기(store, ac)).catch(e => log.warn?.(`[자동발송] 보낸 기록을 원본에 옮기지 못했습니다: ${e.message}`)); }
    상태.자동 = { ...r, 시각: new Date().toISOString() };
    if (r.보낸수) log.log?.(`[자동발송] ${r.보낸수}건 (${r.결과})`);
    /* 하트비트 — 서버 모드는 동기화 때 보내지만 PC 모드엔 그 동기화가 없다. 자동점검마다 보낸다(rows=0). */
    await 완료보고(ac, { 건수: 0, 자동: await 장치상태(ac, 상태) });
    return 상태.자동;
  }
  return {
    conf: ac, 상태,
    /** 동시에 두 번 돌지 않는다(서버 모드 단독실행과 같은 뜻). */
    idle: () => 도는중 || Promise.resolve(),
    run() { if (!도는중) 도는중 = 한번().finally(() => { 도는중 = null; }); return 도는중; },
  };
}
