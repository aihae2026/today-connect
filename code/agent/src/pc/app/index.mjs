// PC 원본 프로그램 조립 (pc-ui, 설계안 §5-3·§8-1). 이미 완성된 모듈을 하나로 잇는 자리 — 업무 규칙은 여기 두지 않는다.
//   시작: 설정 → 단일 인스턴스 잠금 → 저장소 열기 → 백업 관리자 → 동기화 클라이언트 start → 분석 일정 → 화면(127.0.0.1) + 브릿지
//   종료: 화면 닫기 → 분석 일정 stop → 동기화 stop → 백업 flush → 백업 관리자 close → 저장소 close → 잠금 해제
//   준비 전(설정 모자람·원본 DB 없음·이행 전)에는 **동기화를 돌리지 않고** 안내 화면만 연다(mode 'setup').
//     → 이행 전 원본에 받은편지함 사건을 반영하면 부트스트랩 seq 와 어긋난다. 이행 CLI 가 원본을 만들 때까지 손대지 않는다.
//   store(pc-store)·sync(sync-client)·excel(excel-pc)·analysis 는 공개 API 만 쓴다. 저장소를 만지는 일은 전부 sync.withLock 안.
import fs from 'node:fs';
import { openStore, createBackupManager, loadOrCreateBackupKey, StoreError } from '../store/index.mjs';
import { createSyncClient, answerInterventionQuery } from '../sync/index.mjs';
import { PcStoreExcelAdapter, folderSync, applyPlan, regenerateFiles } from '../excel/index.mjs';
import { onAnalysisRequest, submitAnalysis, makeClient } from '../analysis/index.mjs';
import { loadPcConfig, bridgeConfOf, readConfigFile } from './config.mjs';
import cron from 'node-cron';
import { createAutoSms } from './auto-sms.mjs';
import { acquireLock } from './lock.mjs';
import { startAnalysisSchedule, META_AUTO_MONTH } from './analysis-schedule.mjs';
import { PC화면열기 } from './web.mjs';
import { createPcAuth, keyFileFor } from './session.mjs';
import { planDetail, META_DEFERRED } from './plan-view.mjs';
export { planDetail, META_DEFERRED, META_AUTO_MONTH };

export const kstDay = d => new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
const isRecent = (iso, ms, now) => !!iso && now.getTime() - Date.parse(iso) <= ms;
const lockFileOf = (conf, configFile) => (conf.db ? `${conf.db}.lock` : `${conf.file || configFile}.lock`);

/** 화면이 열리기를 기다린다(EADDRINUSE 면 거절 — 단일 인스턴스 두 번째 가드). */
const listening = server => new Promise((resolve, reject) => {
  if (server.listening) return resolve();
  server.once('listening', resolve);
  server.once('error', e => reject(e.code === 'EADDRINUSE' ? Object.assign(new Error(`포트 ${server._tcPort} 을 다른 프로그램이 쓰고 있습니다(이미 켜져 있거나 옛 동기화 프로그램일 수 있습니다).`), { code: 'PORT_IN_USE' }) : e));
});

/**
 * 준비 상태 판정 — 원본을 만들지 않는다(파일이 없으면 없다고만 한다).
 * 반환 { ready:boolean, reason:'config'|'no-db'|'not-bootstrapped'|null, bootstrapAt? }
 */
export function readiness(conf) {
  if (conf.missing.length || conf.problems.length) return { ready: false, reason: 'config' };
  if (!fs.existsSync(conf.db)) return { ready: false, reason: 'no-db' };
  let st;
  try { st = openStore(conf.db, conf.institution, { readOnly: true }); }
  catch (e) { return { ready: false, reason: 'store-error', error: e.message, code: e.code || null }; }
  try {
    const bootstrapAt = st.getMeta('bootstrap_at');
    return bootstrapAt ? { ready: true, reason: null, bootstrapAt } : { ready: false, reason: 'not-bootstrapped' };
  } finally { st.close(); }
}

/**
 * @param {object} o
 * @param {string} [o.configFile]  설정 파일 경로(이행 CLI 의 --config 와 같은 파일)
 * @param {object} [o.conf]        이미 읽은 설정(시험용)
 * @param {function} [o.fetch]     동기화·분석 HTTP(시험은 가짜 서버)
 * @param {object} [o.syncOptions] createSyncClient 추가 옵션(시험: longPollSeconds 등)
 * @param {boolean} [o.listen=true] 화면 서버를 띄울지
 * @returns app — mode 'ready'(전부 기동) 또는 'setup'(안내 화면만)
 */
export async function startPcApp({ configFile = '', conf = null, fetch = globalThis.fetch, now = () => new Date(), syncOptions = {}, backupOptions = {}, listen = true, log = console, analysisSchedule = {}, autoSms = {} } = {}) {
  conf = conf || await loadPcConfig(configFile);
  const lock = await acquireLock(lockFileOf(conf, configFile));
  /* 다른 OS 계정 차단(session.mjs) — 잠금을 잡은 뒤 열쇠를 바꾼다(두 번째 실행이 돌고 있는 프로그램의 열쇠를 바꾸지 않게). */
  let auth;
  try { auth = await createPcAuth(keyFileFor(configFile || conf.file)); }
  catch (e) { await lock.release().catch(() => {}); throw Object.assign(new Error(`화면 열쇠 파일을 만들지 못했습니다: ${e.message}`), { code: 'session' }); }
  if (auth.warning) log.warn?.(`  ⚠ ${auth.warning}`);
  const ready = readiness(conf);
  if (!ready.ready) return startSetup({ conf, lock, ready, listen, log, now, auth });

  let store, backup, sync, schedule, web, stopWorker = null, autoTask = null;
  try {
    conf.backupKey = conf.backupKey || await loadOrCreateBackupKey(conf.file || configFile);
    store = openStore(conf.db, conf.institution);
    if (store.permissionWarning) log.warn?.(`  ⚠ ${store.permissionWarning}`);
    if (store.getMeta('pc_install_id') && store.getMeta('pc_install_id') !== conf.pcInstallId) {
      throw new StoreError('install_mismatch', '원본 DB 의 설치 ID 와 설정의 pcInstallId 가 다릅니다. 이행 때 쓴 설정 파일로 실행해 주세요.');
    }
    backup = createBackupManager(store, { backupDirectory: conf.backupDirectory, backupKey: conf.backupKey, now, ...backupOptions });
    const analysisClient = makeClient({ baseUrl: conf.server, syncKey: conf.syncKey, installId: conf.pcInstallId, fetch });
    const analysisState = { lastError: null, lastAt: null, running: false };
    const runAnalysis = async fn => {
      analysisState.running = true;
      try { const r = await fn(); analysisState.lastError = null; analysisState.lastAt = now().toISOString(); return r; }
      catch (e) { analysisState.lastError = e.detail || e.message; analysisState.lastAt = now().toISOString(); throw e; }
      finally { analysisState.running = false; }
    };
    /* 웹 [갱신] → analysis.request 사건 → 분석 제출(§6-4 ①). 훅은 동기화 잠금 **안**에서 불리므로 거기서 바로 돌리면 받은편지함 처리와 섞인다.
       잠금 밖에서 시작한 일꾼이 큐를 비우며 sync.withLock 뒤에 줄을 선다. 실패는 상태에만 남긴다(동기화 루프를 멈추지 않는다). */
    const analysisQueue = []; let wakeAnalysis = null, analysisStopping = false;
    const analysisWorker = (async () => {
      while (!analysisStopping) {
        if (!analysisQueue.length) { await new Promise(r => { wakeAnalysis = r; }); wakeAnalysis = null; continue; }
        const a = analysisQueue.shift();
        await sync.withLock(() => runAnalysis(() => onAnalysisRequest(store, analysisClient, { kind: 'analysis.request', key: a?.month, payload: a }, { today: kstDay(now()) })))
          .catch(e => log.warn?.(`[분석] 요청 처리 실패: ${e.message}`));
      }
    })();
    const stopAnalysisWorker = async () => { analysisStopping = true; wakeAnalysis?.(); await analysisWorker; };
    sync = createSyncClient({
      store, backup, server: conf.server, syncKey: conf.syncKey, pcInstallId: conf.pcInstallId, fetch, now, log,
      hooks: { onAnalysisRequest: a => { analysisQueue.push(a); wakeAnalysis?.(); } },
      ...syncOptions,
    });
    stopWorker = stopAnalysisWorker;
    const excel = new PcStoreExcelAdapter(store);
    const pending = { plan: null, summary: null, createdAt: null };
    const clearPlan = () => { pending.plan = null; pending.summary = null; pending.createdAt = null; };
    const institutionName = conf.institutionName || conf.institution;

    /* ── 공개 묶음(화면·브릿지가 부른다) ─────────────────────────────── */
    const app = {
      mode: 'ready', conf, store, backup, sync, lock, auth, excel, pending, analysisState, analysisClient,
      get excelDirectory() { return conf.excelDirectory; },
      withLock: sync.withLock,
      syncNow: () => sync.syncNow(),
      interventions: q => answerInterventionQuery(store, q),
      /** 부록 F folder-sync: 받은편지함 반영 → 파일 읽기 → 계획. 계획이 있으면 pending 에 두고 PC 화면이 보여 준다. */
      folderSync: ({ scope = 'term' } = {}) => sync.withLock(async () => {
        /* ① 받은편지함 반영 = 롱폴 없이 지금 한 번. 이미 잠금 안이므로 재진입된다. 받기가 실패하면 folderSync 가 던져 멈춘다(X2).
           ★ 2026-10-14 — 올리기(push) 실패는 받기와 분리: 미전송은 PC 원본에 그대로 있고(C1 가드가 지킨다) 다음 동기화에 오른다 → 경고만. */
        let pushWarning = null;
        const applyInbox = async () => {
          await sync.pushNow().catch(e => { pushWarning = e.message || String(e); log.warn?.(`[폴더 동기화] 서버 올림 실패(받기는 계속): ${pushWarning}`); });
          await sync.pullNow();
        };
        const r = await folderSync({ store: excel, dir: conf.excelDirectory, scope, now: now(), institution: institutionName, applyInbox });
        if (pushWarning) r.pushWarning = pushWarning;
        if (r.ok && r.plan) { pending.plan = r.plan; pending.summary = r.summary; pending.createdAt = now().toISOString(); }
        else if (r.ok) clearPlan();
        return r;
      }),
      /** 사람이 PC 화면에서 [반영]. planId 가 보여 준 계획과 같아야 한다. */
      applyPlan: ({ planId, deleteIds = [], choices = {}, acceptFileAsTruth = false } = {}) => sync.withLock(async () => {
        if (!pending.plan) throw Object.assign(new Error('반영할 계획이 없습니다. [폴더 동기화]를 먼저 눌러 주세요.'), { code: 'NO_PLAN', status: 409 });
        if (planId !== pending.plan.planId) throw Object.assign(new Error('화면의 계획이 바뀌었습니다. 다시 확인해 주세요.'), { code: 'PLAN_STALE', status: 409 });
        const r = await applyPlan({ store: excel, dir: conf.excelDirectory, plan: pending.plan, deleteIds, choices, acceptFileAsTruth, now: now(), institution: institutionName });
        if (r.applied) {
          if (r.ok) clearPlan();                       /* 재생성 실패(ok:false)면 같은 계획으로 다시 누를 수 있게 남긴다(replay 후 재생성만) */
          backup.schedule();
          await sync.pushNow().catch(e => log.warn?.(`[폴더 동기화] 서버 올림 실패(다음 동기화에서 다시): ${e.message}`));
        }
        return r;
      }),
      discardPlan: () => clearPlan(),
      regenerate: ({ scope = 'term' } = {}) => sync.withLock(() => regenerateFiles({ store: excel, dir: conf.excelDirectory, scope, now: now(), institution: institutionName })),
      submitAnalysis: ({ month } = {}) => sync.withLock(() => runAnalysis(() => submitAnalysis(store, analysisClient, { month: month || undefined, institutionName: conf.institutionName, today: kstDay(now()) }))),
      /** 부록 F /bridge/status 의 상태 필드. */
      status() {
        const s = sync.status();
        const latest = store.latestBackup();
        return {
          폴더: conf.excelDirectory, 마지막동기화: s.lastPollAt, pendingPlan: !!pending.plan, lastBackupAt: backup.state?.at || latest?.at || null, lastAckSeq: s.cursor.acked_seq,
          serverConnected: !s.lastError && isRecent(s.lastPollAt, s.day ? 90e3 : 6 * 60e3, now()),
        };
      },
      stopped: false,
      async stop() {
        if (app.stopped) return; app.stopped = true;
        if (web) await new Promise(r => web.서버.close(() => r()));
        schedule?.stop?.();
        autoTask?.stop?.();
        await app.autoSms?.idle().catch(() => {});
        await sync.stop();
        await stopWorker?.();
        /* 종료 직전 백업: 예약된 것이 있으면 지금 실행. 실패해도 저장소는 닫는다(다음 실행 때 ack 전에 다시 백업한다). */
        await backup.flush()?.catch?.(e => log.warn?.(`[백업] 종료 전 백업 실패: ${e.message}`));
        await backup.close();
        store.close();
        await lock.release();
      },
    };
    sync.start();
    schedule = startAnalysisSchedule({ store, client: analysisClient, now, log, withLock: fn => sync.withLock(() => runAnalysis(fn)) }, analysisSchedule);
    app.schedule = schedule;
    /* 자동 결석 문자(서버 모드와 같은 10분 주기·같은 auto.mjs) — 설정 파일의 "문자" 칸과 서버 규칙을 따른다(auto-sms.mjs). */
    const raw = await readConfigFile(conf.file || configFile).catch(() => ({}));
    app.autoSms = createAutoSms({ store, conf, raw, withLock: sync.withLock, log });
    if (autoSms.enabled !== false) {
      autoTask = cron.schedule(raw?.문자?.자동발송?.점검주기 || '*/10 * * * *', () => { if (!app.stopped) app.autoSms.run().catch(e => log.warn?.(`[자동발송] ${e.message}`)); });
    }
    if (listen) { web = PC화면열기(app, bridgeConfOf(conf), { log, now }); app.web = web; await listening(web.서버); }
    return app;
  } catch (e) {
    autoTask?.stop?.();
    schedule?.stop?.();
    if (web?.서버?.listening) await new Promise(r => web.서버.close(() => r()));
    if (sync) await sync.stop().catch(() => {});
    await stopWorker?.().catch?.(() => {});
    if (backup) await backup.close().catch(() => {});
    store?.close?.();
    await lock.release().catch(() => {});
    throw e;
  }
}

/** 준비 전 화면 — 동기화·백업·분석 없이 안내만(127.0.0.1). 브릿지는 열지 않는다(웹은 "PC 연결 안 됨" 으로 본다). */
async function startSetup({ conf, lock, ready, listen, log, now, auth }) {
  let web = null;
  const app = {
    mode: 'setup', conf, lock, ready, auth,
    stopped: false,
    async stop() {
      if (app.stopped) return; app.stopped = true;
      if (web) await new Promise(r => web.서버.close(() => r()));
      await lock.release();
    },
  };
  try {
    if (listen) { web = PC화면열기(app, null, { log, now }); app.web = web; await listening(web.서버); }
  } catch (e) { await lock.release().catch(() => {}); throw e; }
  return app;
}
