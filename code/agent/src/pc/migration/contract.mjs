// 부트스트랩 계약 — **서버(sync-server, backend-base/worker/src/pcsync.js·pc-queries.js)가 정본**이고 이 파일은 그것을 PC 쪽에서 옮겨 적은 것.
//
//   GET  /api/pc/bootstrap?code=<승인코드>&part=<part>&page=<n>   (헤더: Authorization Bearer 동기화키, X-PC-Install)
//   200  { ok:true, part, rows, page, more, counts:{ rows:<총건수>, broken:<복호실패> }, hash, inboxSeq }
//        403 APPROVAL_CODE(코드 틀림·만료) · 403 PC_MODE_OFF(pc-migrating 이 아님 — done 뒤에도 이것) · 403 PC_INSTALL_MISMATCH
//   POST /api/pc/bootstrap/done { code, counts:{part:n}, hashes:{part:hash}, seq, backupAt }
//   200  { ok:true, mode:'pc', purgedInterventions }   409 BOOTSTRAP_MISMATCH {mismatch:[{part, server:{rows,hash}}]}
//        done 멱등 replay: 성공 뒤 같은 code 로 다시 보내면(승인 코드 만료 30분 전) 200 {ok, replayed:true, mode:'pc'}; 만료 뒤엔 403 PC_MODE_OFF.
//
// 해시 규칙(pc-queries.js 머리 주석 그대로): hash = SHA-256( rows.map(JSON.stringify).join("\n") )
//   rows 는 서버가 돌려준 part 전체 행을 **서버 순서·칸 순서 그대로**. PC 는 페이지를 받은 순서대로 이어 붙이고
//   받은 객체를 그대로 JSON.stringify 한다(JSON.parse 는 키 순서를 보존한다). 빈 part 는 빈 문자열의 해시.
//
// part 별 서버 행 모양(pc-queries.js bootstrapPart) — 적용 때 아래 normalizeRow 가 PC 저장소 입력으로 바꾼다:
//   classes          { id, name, term, day, recurrence, anchorDate, time, startTime, endTime, place, tch, mgr, cap, enr, wait, rowVersion:updated_at(문자열) }
//   terms            [{ terms:[{id,name,start,end,sort}], classTerms:[{classId,start,end}], breaks:[{id(D1 INTEGER),scope,ownerId,name,start,end,sort}] }]  (한 행 — pc-store putTerms 가 이 모양을 그대로 받는다)
//   members          { memberNo, name(평문), nameBroken?:true }
//   enrollments      { classId, memberNo, status }
//   attendance       { classId, memberNo, roundNo, sessionDate, status, recordedAt, recordedBy }
//   notices          { classId, memberNo, sessionDate, submittedAt, method }
//   interventions    { id, classId, memberNo, sessionDate, action, reasons:[…], recordedBy, recordedAt, deletedAt }
//   analysisContext  [{ scheduleWindows:[D1 행…], expectedSessions:[D1 행…] }]  (한 행)
import { createHash } from 'node:crypto';

/** 적용 순서 — 서버 BOOTSTRAP_PARTS 와 같다. enrollments 는 classes·members(FK) 뒤. */
export const PARTS = ['classes', 'terms', 'members', 'enrollments', 'attendance', 'notices', 'interventions', 'analysisContext'];

/** 서버 pc-queries.js 의 rowsText/hashRows 와 같은 계산. */
export const rowsText = rows => rows.map(r => JSON.stringify(r)).join('\n');
export const hashRows = rows => createHash('sha256').update(rowsText(rows)).digest('hex');
/** @deprecated 이름 호환 — partHash(part, rows) 는 part 와 무관하게 hashRows 다. */
export const partHash = (_part, rows) => hashRows(rows);

/** 서버 응답의 counts 에서 총건수. {rows:n} 이 정본, 숫자·{part:n} 도 받아 준다. */
export function countOf(counts, part) {
  if (counts == null) return null;
  if (typeof counts === 'number') return counts;
  const v = counts.rows ?? counts[part];
  return v == null ? null : Number(v);
}

const camel = k => k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const camelKeys = o => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [camel(k), v]));
const nz = v => (v === undefined || v === '' ? null : v);
const intOrNull = v => { const n = Number(v); return v == null || v === '' || !Number.isInteger(n) ? null : n; };

/**
 * 서버 행 → PC 저장소 입력(camelCase). 해시에는 쓰지 않는다(해시는 받은 그대로).
 * snake_case 가 섞여 와도 받아 준다. terms 는 서버 모양 그대로 통과시킨다(pc-store putTerms 가 D1 모양을 받는다).
 */
export function normalizeRow(part, raw) {
  const r = camelKeys(raw);
  switch (part) {
    case 'classes': return { id: r.id, name: r.name, term: nz(r.term), day: nz(r.day), recurrence: nz(r.recurrence), anchorDate: nz(r.anchorDate), time: nz(r.time), startTime: nz(r.startTime), endTime: nz(r.endTime), place: nz(r.place), tch: nz(r.tch), mgr: nz(r.mgr), cap: intOrNull(r.cap), rowVersion: nz(r.rowVersion) };
    case 'terms': return { terms: (r.terms || []).map(camelKeys), classTerms: (r.classTerms || []).map(camelKeys), breaks: (r.breaks || []).map(camelKeys), ...(r.classOverrides ? { classOverrides: r.classOverrides } : {}) };
    case 'members': return { memberNo: r.memberNo, name: nz(r.name), nameBroken: !!r.nameBroken };
    case 'enrollments': return { classId: r.classId, memberNo: r.memberNo, status: r.status || 'active', effective: nz(r.effective) };
    case 'attendance': return { classId: r.classId, memberNo: r.memberNo, sessionDate: r.sessionDate, roundNo: intOrNull(r.roundNo), status: nz(r.status), recordedAt: nz(r.recordedAt), recordedBy: nz(r.recordedBy), rowVersion: intOrNull(r.rowVersion) };
    case 'notices': return { classId: r.classId, memberNo: r.memberNo, sessionDate: r.sessionDate, submittedAt: nz(r.submittedAt), method: nz(r.method) };
    case 'interventions': {
      let reasons = r.reasons;
      if (typeof reasons === 'string') { try { reasons = JSON.parse(reasons); } catch { reasons = reasons ? reasons.split(',') : []; } }
      return { id: String(r.id), classId: r.classId, memberNo: r.memberNo, sessionDate: r.sessionDate, action: r.action, reasons: Array.isArray(reasons) ? reasons.map(String).filter(Boolean) : [], recordedBy: nz(r.recordedBy), recordedAt: nz(r.recordedAt), deletedAt: nz(r.deletedAt), deletedBy: nz(r.deletedBy) };
    }
    case 'analysisContext': {
      if (r.key !== undefined) return { entries: [[r.key, typeof r.value === 'string' ? safeParse(r.value) : r.value]] }; // {key,value} 모양도 허용
      return { entries: Object.entries(r).map(([k, v]) => [k, v]) };
    }
    default: throw new Error(`알 수 없는 part: ${part}`);
  }
}
const safeParse = s => { try { return JSON.parse(s); } catch { return s; } };

/** 각 part 행의 자연키(DB 재확인용). */
export const KEY = {
  classes: r => [r.id], terms: () => ['terms'], members: r => [r.memberNo], enrollments: r => [r.classId, r.memberNo],
  attendance: r => [r.classId, r.memberNo, r.sessionDate], notices: r => [r.classId, r.memberNo, r.sessionDate], interventions: r => [r.id], analysisContext: () => ['analysisContext'],
};
export const keyOf = (part, row) => KEY[part](row).map(v => v ?? '').join('|');

/** 복호 실패 이름의 자리표시 — 설계 §4-1. */
export const NAME_BROKEN = '(이름 확인 필요)';
