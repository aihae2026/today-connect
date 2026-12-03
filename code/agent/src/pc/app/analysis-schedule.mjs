// 연결 분석 자동 제출 (설계 §6-4 ① "매달 1일 09:00 KST PC 자동", Q17).
//   · PC 가 켜져 있을 때만 — 켜져 있지 않아 놓치면 **다음 실행 때**(시작 직후 점검) 지난달 분을 올린다.
//   · "이번 달 1일 09:00 KST 가 지났고, 이번 달에 아직 자동 제출하지 않았다" 가 조건. 표식은 meta `analysis.auto_month`(저장소 — 재시작해도 두 번 올리지 않는다).
//   · 제출 본체는 analysis 모듈 submitAnalysis(지난달 기본). 실패하면 표식을 남기지 않아 다음 점검(1시간 뒤)에 다시 시도한다.
//   · inbox 의 analysis.request 사건은 sync hooks.onAnalysisRequest → onAnalysisRequest 로 따로 잇는다(index.mjs).
import { submitAnalysis, previousMonth, kstToday } from '../analysis/index.mjs';

export const META_AUTO_MONTH = 'analysis.auto_month';
const KST = 9 * 3600e3;

/** 지금(KST)이 이번 달 1일 09:00 이후인가 → 그 달 'YYYY-MM', 아니면 null. */
export function dueMonth(now = new Date(), hour = 9) {
  const k = new Date(now.getTime() + KST);
  const day = k.getUTCDate(), h = k.getUTCHours();
  if (day === 1 && h < hour) return null;
  return k.toISOString().slice(0, 7);
}

/**
 * 점검 한 번. 반환 { ran:boolean, month?, reason? }.
 * run 은 시험에서 바꿔 끼운다(기본 submitAnalysis(store, client, {month: 지난달})).
 */
export async function checkAutoAnalysis({ store, client, now = () => new Date(), hour = 9, run = null, log = console, withLock = fn => fn() }) {
  const month = dueMonth(now(), hour);
  if (!month) return { ran: false, reason: 'before-due' };
  if (store.getMeta(META_AUTO_MONTH) === month) return { ran: false, reason: 'done', month };
  if (!store.getMeta('bootstrap_at')) return { ran: false, reason: 'not-bootstrapped', month };
  const target = previousMonth(kstToday(now().getTime()));
  try {
    const result = await withLock(() => (run ? run({ month: target }) : submitAnalysis(store, client, { month: target, today: kstToday(now().getTime()) })));
    store.setMeta(META_AUTO_MONTH, month);
    log.log?.(`[분석] ${target} 지표를 자동 제출했습니다.`);
    return { ran: true, month, target, result };
  } catch (e) {
    log.warn?.(`[분석] 자동 제출 실패(다음 점검에 다시): ${e.message}`);
    return { ran: false, reason: 'error', month, target, error: e.message };
  }
}

/** 시작 직후 1회 + intervalMs(기본 1시간)마다 점검. 반환 { stop(), last }. */
export function startAnalysisSchedule(opts, { intervalMs = 3600e3, initialDelayMs = 15e3 } = {}) {
  const handle = { last: null, stop: null };
  let timer = null, stopped = false;
  const tick = async () => { if (stopped) return; handle.last = await checkAutoAnalysis(opts); };
  const first = setTimeout(tick, initialDelayMs); first.unref?.();
  timer = setInterval(tick, intervalMs); timer.unref?.();
  handle.stop = () => { stopped = true; clearTimeout(first); clearInterval(timer); };
  handle.tick = tick;
  return handle;
}
