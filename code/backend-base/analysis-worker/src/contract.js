// Shared, closed contract. Never import business DB, auth, roster or free-text DTOs here.
export const VERSION = 'connection-review-v2';
export const MODEL = '@cf/qwen/qwen3-30b-a3b-fp8';
export const MAX_MEMBERS = 500;
export const MAX_ROWS = 20000;
export const MAX_AI_ITEMS = 20;
export const MAX_BYTES = 350000;
export const REASONS = Object.freeze({
  change: '전체 프로그램 예정일 기준으로, 하루의 모든 참여 대상 수업에 결석한 비율이 이전 기간보다 25%p 이상 증가했습니다.',
  dates: '전체 프로그램의 최근 출석 예정일에 3일 이상 연속으로 모두 결석했습니다.',
  consecutive: '같은 수업에서 기록된 마지막 회차까지 3회 이상 연속 결석했습니다.',
  multiple: '최근 기간에 두 개 이상 수업에서 각각 2회 이상 결석했습니다.',
  noContact: '최근 결석일 이후 전화·문자회신·대면·이상없음 기록이 없습니다.',
});
export function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) {
    throw new Error('INVALID_ANALYSIS_INPUT');
  }
}
export function date(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}
export function member(value) {
  // Legacy identifiers outside this contract require data cleanup; never echo rejected values.
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(value) &&
    !/^(?:01[016789]|0[2-6][0-9])[-_]?\d{3,4}[-_]?\d{4}$/.test(value);
}
export function email(value) {
  return typeof value === 'string' && value.length <= 254 &&
    /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/.test(value);
}
const count = v => Number.isInteger(v) && v >= 0 && v <= MAX_ROWS;
export function validateInput(input) {
  exact(input, ['institutionName', 'asOf', 'periodDays', 'items']);
  if (typeof input.institutionName !== 'string' || !input.institutionName.trim() ||
      input.institutionName.length > 100 || /[\r\n\x00-\x1f<>]/.test(input.institutionName) ||
      !date(input.asOf) || ![56,112,168].includes(input.periodDays) ||
      !Array.isArray(input.items) || input.items.length > MAX_MEMBERS) throw new Error('INVALID_ANALYSIS_INPUT');
  const seen = new Set();
  for (const item of input.items) {
    exact(item, ['memberNo', 'metrics']);
    if (!member(item.memberNo) || seen.has(item.memberNo)) throw new Error('INVALID_ANALYSIS_INPUT');
    seen.add(item.memberNo);
    const m = item.metrics;
    exact(m, ['present', 'absent', 'excused', 'unknown', 'previousPresent', 'previousAbsent',
      'consecutive', 'absentClasses', 'lastAbsence', 'lastContact', 'lastContactBy', 'days']);
    exact(m.days,['confirmed','all','recent','previous']);
    if(typeof m.days.confirmed !== 'boolean') throw new Error('INVALID_ANALYSIS_INPUT');
    for(const window of ['all','recent','previous']) {
      const days=m.days[window];
      exact(days,['expected','present','absent','partial','excused','unknown','consecutive']);
      if(!Object.values(days).every(count) || Object.values(days).some(n=>n>days.expected) ||
        days.present+days.absent+days.excused>days.expected || days.consecutive>days.absent) throw new Error('INVALID_ANALYSIS_INPUT');
    }
    if (!['present','absent','excused','unknown','previousPresent','previousAbsent','consecutive','absentClasses']
      .every(k => count(m[k])) || m.consecutive > m.absent || m.absentClasses * 2 > m.absent ||
      ![m.lastAbsence,m.lastContact].every(d => d === null || (date(d) && d <= input.asOf)) ||
      (m.lastContactBy !== null && (!email(m.lastContactBy) || !m.lastContact)) ||
      (m.absent === 0) !== (m.lastAbsence === null)) throw new Error('INVALID_ANALYSIS_INPUT');
  }
  return input;
}
export function evaluate(item) {
  const m = item.metrics, d=m.days.recent,p=m.days.previous;
  const n=d.expected-d.excused, prev=p.expected-p.excused;
  const rate = m.days.confirmed && n ? d.absent / n : null;
  const previousRate = m.days.confirmed && prev ? p.absent / prev : null;
  const codes = [];
  if (m.days.confirmed && !d.unknown && !p.unknown && n >= 4 && prev >= 4 && rate - previousRate >= 0.25) codes.push('change');
  if (m.days.confirmed && d.consecutive>=3) codes.push('dates');
  if (m.consecutive >= 3) codes.push('consecutive');
  if (m.absentClasses >= 2) codes.push('multiple');
  if (!codes.length) return null;
  if (!m.lastContact || m.lastContact < m.lastAbsence) codes.push('noContact');
  return { memberNo: item.memberNo, metrics: m, rate, previousRate,
    priority: codes.includes('noContact') ? 'first' : 'review', codes };
}
export function recommendations(input) {
  validateInput(input);
  return input.items.map(evaluate).filter(Boolean).sort((a,b) =>
    (a.priority === 'first' ? 0 : 1) - (b.priority === 'first' ? 0 : 1) ||
    b.codes.length - a.codes.length || a.memberNo.localeCompare(b.memberNo));
}
export function validateOrders(value, candidates) {
  exact(value, ['orders']);
  if (!Array.isArray(value.orders) || value.orders.length !== candidates.length) throw new Error('INVALID_AI_OUTPUT');
  for (let i=0; i<candidates.length; i++) {
    const codes = value.orders[i];
    if (!Array.isArray(codes) || codes.length !== candidates[i].codes.length ||
        new Set(codes).size !== codes.length || codes.some(k => !candidates[i].codes.includes(k))) {
      throw new Error('INVALID_AI_OUTPUT');
    }
  }
  return value.orders;
}
export async function readJson(request, max = MAX_BYTES) {
  if (!request.body) throw new Error('INVALID_ANALYSIS_INPUT');
  const reader = request.body.getReader(), chunks = []; let length = 0;
  for (;;) {
    const {done,value} = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > max) { await reader.cancel(); throw new Error('INVALID_ANALYSIS_INPUT'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder().decode(bytes));
}
export async function deadline(work, ms = 10000) {
  let timer;
  try { return await Promise.race([work, new Promise((_,reject) => { timer = setTimeout(() => reject(new Error('TIMEOUT')), ms); })]); }
  finally { clearTimeout(timer); }
}
