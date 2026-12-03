// ═══════════════════════════════════════════════════════════════════════════
// PC → 서버 분석 제출 (설계안 §6-4 ②③ · 부록 C-7).
//
//   submitAnalysis(store, client, { month, periodDays })
//     1. GET /api/pc/analysis/context  → 설정류 사본을 analysis_context 에 저장
//     2. projectAnalysisPc              → contract input (실명·전화·메모 없음 — 보내기 전 forbiddenKeyIn 으로 다시 확인)
//     3. analysis_inputs 에 보관 → POST /api/pc/analysis/submit → 결과를 analysis_results 에 보관
//   호출 루프(매달 1일 09:00 · PC 화면 버튼 · inbox 의 analysis.request)는 sync-client / pc-ui 몫이다.
//   onAnalysisRequest(store, client, event) 는 inbox 사건 한 건을 그대로 넘기면 된다.
//
// client 는 { get(path), post(path, body) } 두 메서드면 된다(응답 JSON 을 돌려준다). makeClient 가 기본 구현.
// ═══════════════════════════════════════════════════════════════════════════
import { projectAnalysisPc, forbiddenKeyIn, AnalysisError } from './projection.mjs';

export const DEFAULT_PERIOD_DAYS = 168;      /* Q17: 전 학기 출결이 PC 에 있으니 가장 긴 창 */
export const ALLOWED_PERIODS = [56, 112, 168];
export const CONTEXT_KEYS = ['expectedSessions', 'scheduleWindows', 'term'];

export const kstToday = (nowMs = Date.now()) => new Date(nowMs + 9 * 3600e3).toISOString().slice(0, 10);
const monthOK = (v) => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

/** 지난달 'YYYY-MM' — 매달 1일 자동 실행의 기본 대상(Q10: 지난달 결과). */
export function previousMonth(today = kstToday()) {
  const [y, m] = today.slice(0, 7).split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}
/** 그 달의 마지막 날. */
export function monthEnd(month) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
/** 기준일 — 지난달이면 월말, 이번 달이면 오늘(서버 asOf). 미래 달은 거절. */
export function asOfFor(month, serverAsOf) {
  if (!monthOK(month)) throw new AnalysisError('ANALYSIS_BAD_MONTH', 400);
  if (month > serverAsOf.slice(0, 7)) throw new AnalysisError('ANALYSIS_FUTURE_MONTH', 400);
  const end = monthEnd(month);
  return end < serverAsOf ? end : serverAsOf;
}

export function makeClient({ baseUrl, syncKey, installId, fetch = globalThis.fetch, timeoutMs = 30_000 }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${syncKey}`, 'X-PC-Install': installId, Accept: 'application/json' };
  async function send(method, path, body) {
    const res = await fetch(base + path, {
      method, headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    if (!json || typeof json !== 'object') json = { ok: false, error: `응답을 읽지 못했습니다(HTTP ${res.status})`, code: 'BAD_RESPONSE' };
    return { ...json, status: res.status, retryAfter: res.headers?.get?.('retry-after') ?? null };
  }
  return { get: (path) => send('GET', path), post: (path, body) => send('POST', path, body) };
}

/* 서버 pcGate 403 을 담당자 말로(2026-10-14 fixer). 서버 문구 그대로면 이행 중(pc-migrating)인 기관에
   "[원본 PC로 전환 시작] 을 먼저 누르십시오" 가 떠 이미 누른 담당자를 헷갈리게 하고, 화면 토스트엔 코드만 보였다. */
export function gateMessage(code, serverError = '') {
  if (code === 'PC_MODE_OFF') return /pc-migrating/.test(String(serverError))
    ? '기관이 아직 PC 원본으로 이행하는 중입니다(초기 이행 마무리 전). 연결 분석은 이행이 끝난 뒤 사용할 수 있습니다.'
    : '이 기관은 지금 PC 원본 모드가 아니라 PC 에서 연결 분석을 올릴 수 없습니다. 웹 관리 화면에서 기관 모드를 확인해 주세요.';
  if (code === 'PC_INSTALL_UNBOUND') return '이 PC 가 아직 기관에 원본 PC 로 묶이지 않았습니다. 이행이 끝나고 동기화가 한 번 돈 뒤 사용할 수 있습니다.';
  if (code === 'PC_INSTALL_MISMATCH') return '이 동기화 키는 다른 원본 PC 에 묶여 있습니다. 웹 관리 화면의 [원본 PC 교체] 를 먼저 진행해 주세요.';
  return null;
}

function failed(res, what) {
  const code = res?.code || 'ANALYSIS_SERVER';
  const e = new AnalysisError(code, Number(res?.status) || 503);
  e.code = code;
  const friendly = gateMessage(code, res?.error);
  if (friendly) e.message = friendly; // 화면(fail → error)·상태(detail) 모두 사람 말. 코드는 e.code 에.
  e.detail = `${what}: ${friendly || res?.error || '알 수 없는 오류'}`;
  e.retryAfter = res?.retryAfter ?? null;
  return e;
}

/**
 * 한 달치 분석을 제출한다. 돌려주는 것: 서버 result(month·mode·items[]·runId …).
 * @param store   PcStore (all · listInterventions · listAnalysisActions · putAnalysisContext · putAnalysisInput · putAnalysisResult)
 * @param client  { get, post }
 * @param opts    { month?: 'YYYY-MM'(기본 지난달), periodDays?: 56|112|168(기본 168), institutionName?: string, today?: 'YYYY-MM-DD' }
 */
export async function submitAnalysis(store, client, { month, periodDays = DEFAULT_PERIOD_DAYS, institutionName, today = kstToday() } = {}) {
  if (!ALLOWED_PERIODS.includes(periodDays)) throw new AnalysisError('ANALYSIS_BAD_PERIOD', 400);
  month = month || previousMonth(today);

  const ctx = await client.get('/api/pc/analysis/context');
  if (!ctx?.ok) throw failed(ctx, '분석 설정 받기');
  if (!Array.isArray(ctx.expectedSessions) || !Array.isArray(ctx.scheduleWindows) || typeof ctx.asOf !== 'string') throw failed({ ...ctx, code: 'ANALYSIS_BAD_CONTEXT' }, '분석 설정 모양');
  store.putAnalysisContext('expectedSessions', ctx.expectedSessions);
  store.putAnalysisContext('scheduleWindows', ctx.scheduleWindows);
  store.putAnalysisContext('term', { termId: ctx.termId ?? null, termStart: ctx.termStart ?? null, asOf: ctx.asOf, receivedAt: new Date().toISOString() });

  const asOf = asOfFor(month, ctx.asOf);
  const name = String(institutionName || store.institution || 'pc').slice(0, 100);   /* 서버가 정본 이름으로 바꾼다 */
  const { input } = projectAnalysisPc(store, { institutionName: name, asOf, periodDays, context: ctx });
  const leak = forbiddenKeyIn(input);
  if (leak) throw new AnalysisError('ANALYSIS_IDENTITY_LEAK', 500);
  store.putAnalysisInput({ month, periodDays, input });

  const res = await client.post('/api/pc/analysis/submit', { month, termId: ctx.termId ?? null, periodDays, input });
  if (!res?.ok || !res.result) throw failed(res, '분석 제출');
  store.putAnalysisResult({ month, result: res.result });
  return res.result;
}

/** inbox 의 analysis.request 사건 한 건 → 제출. key 가 달(YYYY-MM), payload.periodDays 가 기간. */
export async function onAnalysisRequest(store, client, event, opts = {}) {
  if (!event || event.kind !== 'analysis.request') throw new AnalysisError('ANALYSIS_NOT_REQUEST', 400);
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  const periodDays = ALLOWED_PERIODS.includes(payload.periodDays) ? payload.periodDays : DEFAULT_PERIOD_DAYS;
  return submitAnalysis(store, client, { ...opts, month: String(event.key || ''), periodDays });
}
