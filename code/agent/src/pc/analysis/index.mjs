// PC 원본 연결 분석 — 공개 API. 호출 루프(일정·화면·inbox 사건)는 sync-client / pc-ui 가 붙인다.
export { projectAnalysisPc, kstDay, forbiddenKeyIn, AnalysisError } from './projection.mjs';
export { submitAnalysis, onAnalysisRequest, makeClient, previousMonth, monthEnd, asOfFor, kstToday, DEFAULT_PERIOD_DAYS, ALLOWED_PERIODS } from './submit.mjs';
