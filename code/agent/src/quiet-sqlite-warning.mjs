// node:sqlite 를 처음 불러올 때 Node 22 가 콘솔에 찍는 "ExperimentalWarning: SQLite is an experimental feature…" 한 줄만 숨긴다
// (WINSIM D16 — 담당자 PC 의 검은 콘솔 창에 영문 경고가 떠 "오류가 났다"로 오해한다).
//
// ★ 왜 이렇게 하나
//   - --no-warnings / NODE_NO_WARNINGS=1 은 **모든** 경고(Deprecation·MaxListeners 등)를 지운다. 진짜 문제를 알려 주는 경고까지 사라지므로 쓰지 않는다.
//   - Node 는 경고를 process.emitWarning → process.nextTick → 'warning' 이벤트로 내보내고, 기본 출력은 그 이벤트의 리스너(onWarning)가 한다.
//     그래서 기본 리스너를 "SQLite 실험 경고만 거르는 리스너"로 감싸면, 같은 동기 실행 구간(실행 파일의 묶음 첫 평가) 안에서 호출하는 한
//     node:sqlite 를 먼저 불러왔어도 그 경고는 아직 출력되기 전이라 걸러진다. 다른 경고는 기본 리스너로 그대로 보낸다.
const FLAG = Symbol.for('todaysconnection.quietSqliteWarning');

/** Node 가 node:sqlite 에 대해 내는 실험 기능 경고인가(그 밖의 ExperimentalWarning 은 아니다). */
export function isSqliteExperimentalWarning(warning) {
  return !!warning && warning.name === 'ExperimentalWarning' && /\bSQLite\b/.test(String(warning.message || ''));
}

/**
 * 'warning' 리스너를 감싸 SQLite 실험 경고만 버린다. 여러 번 불러도 한 번만 감싼다.
 * @param {NodeJS.Process | import('node:events').EventEmitter} proc
 * @returns {boolean} 이번 호출에서 감쌌으면 true
 */
export function quietSqliteExperimentalWarning(proc = process) {
  if (proc[FLAG]) return false;
  proc[FLAG] = true;
  const original = proc.listeners('warning');
  for (const listener of original) proc.removeListener('warning', listener);
  proc.on('warning', function onWarningExceptSqlite(warning) {
    if (isSqliteExperimentalWarning(warning)) return;
    for (const listener of original) listener.call(this, warning);
  });
  return true;
}
