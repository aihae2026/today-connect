// PC 원본 모드 담당자 화면 서버 (pc-ui §5-3). 127.0.0.1 전용 — 옛 web.mjs 와 같은 로컬요청 가드. 정적 파일은 web/pc/.
//   화면 API(/api/*)는 이 PC 의 브라우저만, 브릿지(/bridge/*)는 기관 웹(Origin 정확 일치 + Bearer + slug + Host)만.
//   저장소를 만지는 요청은 전부 app.withLock(sync.withLock) 안에서 돈다.
//   app.mode === 'setup'(설정 모자람·이행 전)이면 /api/state 만 안내를 돌려주고 나머지는 409, 브릿지는 열지 않는다.
import http from 'node:http';
import express from 'express';
import { 로컬요청, PC브릿지라우트 } from '../../bridge.mjs';
import { AUTH_REQUIRED, LAUNCH_INVALID, KEY_HEADER, setCookieValue } from './session.mjs';
import { 자산경로 } from '../../paths.mjs';
import { retentionBlockers, SyncNetworkError, SyncHttpError } from '../sync/index.mjs';
import { planDetail, META_DEFERRED } from './plan-view.mjs';
import { META_AUTO_MONTH } from './analysis-schedule.mjs';
import { CLI_HINT } from './migration-hint.mjs';

const BACKUP_MAX_AGE = 24 * 3600e3;
const CONFLICT_DAYS = 30;
/** 엑셀이 파일을 열어 둔 경우 화면 문구(설계 §5-1, pc-ui 지시). 모듈 문구 대신 이 한 줄을 보여 준다. */
export const FILE_LOCKED_TEXT = '엑셀 파일을 닫고 다시 눌러 주세요.';
const CONFLICT_STATUS = new Set(['RETENTION_BLOCKED', 'RETENTION_STALE', 'RETENTION_MISMATCH', 'PLAN_STALE', 'NO_PLAN', 'FILE_LOCKED', 'SNAPSHOT_MISSING', 'SHEET_MISSING', 'FILE_UNREADABLE', 'NOT_READY', 'backup_required']);

const 설정이름 = { institution: '기관코드(institution)', db: '원본 DB 파일(db)', server: '서버 주소(server)', syncKey: '동기화 키(syncKey)', backupDirectory: '백업 폴더(backupDirectory)', excelDirectory: '엑셀 폴더(excelDirectory)', webOrigin: '기관 웹 주소(webOrigin)' };

/** 준비 전 화면 상태. 키 값은 싣지 않는다. */
export function 준비화면상태(app) {
  const { conf, ready } = app;
  const 이유 = {
    config: '설정 파일에 빠진 값이 있습니다.',
    'no-db': '원본 DB 가 아직 없습니다. 초기 이행을 먼저 해 주세요.',
    'not-bootstrapped': '원본 DB 는 있지만 서버에서 자료를 다 받지 못했습니다(이행 전 또는 중단). 초기 이행을 마쳐 주세요.',
    'store-error': `원본 DB 를 열지 못했습니다: ${ready.error || ''}`,
  }[ready.reason] || '준비가 끝나지 않았습니다.';
  return {
    ok: true, mode: 'pc', 준비: false, 이유, 이유코드: ready.reason,
    기관: conf.institutionName || conf.institution || '',
    설정파일: conf.file || '',
    설치ID: conf.pcInstallId || null,
    설정필요: { 빠짐: conf.missing.map(k => 설정이름[k] || k), 문제: conf.problems },
    폴더: { db: conf.db, 백업: conf.backupDirectory, 엑셀: conf.excelDirectory },
    이행: { 완료: false, 안내: CLI_HINT(conf) },
  };
}

/** /api/state — 화면이 한 번에 받는 전부. 실명은 PC 안이므로 그대로, 전화번호·키는 싣지 않는다. */
export function 화면상태(app, { now = () => new Date() } = {}) {
  if (app.mode === 'setup') return 준비화면상태(app);
  const { store, sync, backup, conf, pending, analysisState } = app;
  const s = sync.status();
  const latest = store.latestBackup();
  const backupAt = backup.state?.at || latest?.at || null;
  const backupStale = !backupAt || now().getTime() - Date.parse(backupAt) > BACKUP_MAX_AGE;
  const name = no => store.getMember(no)?.name || '';
  const className = id => store.getClass(id)?.name || id || '';
  const 삭제대기 = store.listPendingDeletes().map(p => {
    const [classId, memberNo, sessionDate] = String(p.key).split('|');
    const att = store.getAttendance(classId, memberNo, sessionDate);
    return { 키: p.key, 날짜: sessionDate || '', 수업명: className(classId), 회원번호: memberNo || '', 이름: name(memberNo), 상태: att?.status || '', 등록: p.seen_at };
  });
  const since = new Date(now().getTime() - CONFLICT_DAYS * 86400e3).toISOString();
  const 충돌 = store.listConflicts({ limit: 200, since }).map(c => {
    const parts = String(c.key).split('|');
    const memberKey = parts.length === 1;                      /* 이름 충돌은 키가 회원번호 하나 */
    const [classId, memberNo, sessionDate] = memberKey ? ['', parts[0], ''] : parts;
    return { id: c.id, 키: c.key, 항목: c.field, 수업명: memberKey ? '' : className(classId), 회원번호: memberNo || '', 이름: name(memberNo), 날짜: sessionDate || '',
      PC값: c.pc_value, 웹값: c.web_value, 시각: c.at, 선택: c.chosen, 열림: c.chosen == null };
  });
  const 이관 = store.listHandovers().map(h => ({ classId: h.class_id, 수업명: className(h.class_id), 상태: h.status, 건수: h.counts, 요청: h.requested_at, 확인: h.acked_at, 최근: s.handovers?.[h.class_id] || null,
    /* PC 미확정 칸(pc-unsynced) — 이름은 PC 안이므로 그대로 */
    미확정: h.status === 'mismatch' ? (h.counts?.items || []).map(it => ({ 키: it.key, 종류: it.kind === 'attendance' ? '출결' : '등록', 회원번호: it.memberNo, 이름: name(it.memberNo), 날짜: it.sessionDate || '', PC값: it.pc?.status ?? null, 서버값: it.server ? (it.server.status ?? null) : '(서버에 없음)' })) : [] }));
  const retention = s.retention;
  const blockers = retentionBlockers(store, { now: () => now().toISOString() });
  const lastAnalysis = store.getAnalysisResult(null);
  const pollStale = !s.lastPollAt || now().getTime() - Date.parse(s.lastPollAt) > (s.day ? 90e3 : 6 * 60e3);
  return {
    ok: true, mode: 'pc', 준비: true, 기관: conf.institutionName || conf.institution, institution: conf.institution,
    폴더: { db: conf.db, 백업: conf.backupDirectory, 엑셀: conf.excelDirectory },
    연결코드: `${conf.port}.${conf.bridgeToken}`, 기관주소: conf.webOrigin,
    /* 원본 PC 교체 때 운영자가 POST /api/admin/pc-mode/replace {pcInstallId} 에 넣는 값(비밀 아님). */
    설치ID: conf.pcInstallId || null,
    이행: { 완료: true, 시각: store.getMeta('bootstrap_at') },
    동기화: { 돌고있음: s.running, 모드: s.mode, 마지막poll: s.lastPollAt, 마지막ack: s.lastAckAt, 마지막push: s.lastPushAt, 오류: s.lastError, 후퇴ms: s.backoffMs, 제한해제: s.rateLimitedUntil, IP차단: s.ipBlocked || null,
             미확인: s.inboxUnacked, 미전송: s.outboxPending, 거절: s.pushRejectedOpen || 0, 오프라인: pollStale || !!s.lastError, 반영: s.events, 대행답: s.queriesAnswered },
    백업: { 시각: backupAt, 오류: backup.state?.error || null, 진행중: !!backup.state?.running, 오래됨: backupStale },
    충돌, 열린충돌: 충돌.filter(c => c.열림).length, 삭제대기, 삭제대기미룸: store.getMeta(META_DEFERRED), 이관,
    정리: {
      제안: retention && retention.proposalId ? { proposalId: retention.proposalId, 일치: !!retention.ok, 묶음: (retention.buckets || []).map(b => ({ 키: b.key, 수업명: className(b.classId), 월: b.month, 종류: b.kind, 서버: b.server?.counts || null, PC: b.pc?.counts || null, 일치: !!b.match })), 대조시각: retention.checkedAt, 창: retention.window || null } : null,
      없음: !!retention?.empty, 오류: retention?.error || null, 거절: retention?.rejected || null,
      막힘: blockers, 백업필요: blockers.some(b => b.includes('백업')),
      가능: !!(retention?.proposalId && retention.ok) && blockers.length === 0,
    },
    폴더동기화: { 계획: pending.plan ? planDetail(pending.plan) : null, 요약: pending.summary, 만든시각: pending.createdAt, 마지막: store.getMeta('excel.last_sync_at'), 마지막반영: store.getMeta('excel.last_apply_at') },
    분석: { 최근달: lastAnalysis?.month || null, 받은시각: lastAnalysis?.received_at || null, 자동제출달: store.getMeta(META_AUTO_MONTH), 오류: analysisState.lastError, 진행중: analysisState.running, 시각: analysisState.lastAt },
    권한경고: store.permissionWarning || null,
  };
}

const httpError = (status, message, code = null) => Object.assign(new Error(message), { status, code });

/**
 * 세션 가드용 정규 경로 — Express 라우팅은 대소문자를 가리지 않고, 정적 파일(serve-static)은 `//`·`.`·`..`·끝 `/` 를 풀며,
 * Windows(NTFS)는 대소문자·`\`·끝 `.`/공백·`::$DATA` 를 같은 파일로 본다. 가드가 날것의 경로를 보면
 * `/API/state`(연결코드 유출)·`//`·`/INDEX.HTML` 이 세션 없이 통과한다(2026-11-25 적대 검증). 그래서 가드는 이 정규형으로만 판단한다.
 * Rust web.rs guard_path 와 같은 규칙: %xx 풀기 → `\`→`/` → 소문자 → 조각마다 `:` 뒤 버림 → `..` 이면 한 칸 위로, 아니면 끝 `.`/공백을 버리고 빈 조각은 버림.
 */
export function 가드경로(raw) {
  let p = String(raw || '');
  try { p = decodeURIComponent(p); } catch { /* 깨진 %xx 는 그대로 */ }
  const out = [];
  for (let seg of p.replace(/\\/g, '/').toLowerCase().split('/')) {
    const c = seg.indexOf(':');
    if (c >= 0) seg = seg.slice(0, c);
    if (seg === '..') { out.pop(); continue; }
    seg = seg.replace(/[. ]+$/, '');
    if (seg) out.push(seg);
  }
  return '/' + out.join('/');
}

export function PC화면열기(app, bridgeConf, { log = console, now = () => new Date() } = {}) {
  const ex = express();
  ex.disable('x-powered-by');
  /* 라우트는 Rust web.rs 처럼 정확히 같은 경로만(대소문자·끝 / 구분). 가드는 아래 가드경로로 따로 정규화한다. 라우트를 붙이기 전에 정해야 한다. */
  ex.set('case sensitive routing', true);
  ex.set('strict routing', true);
  if (app.mode !== 'setup' && bridgeConf) PC브릿지라우트(ex, bridgeConf, app);
  ex.use((req, res, next) => {
    /* 상태를 바꾸는 요청(GET·HEAD 밖)은 Origin 필수 — Origin 없는 POST(다른 계정의 스크립트·curl)를 막는다. 값 일치는 로컬요청이 본다.
       머리글은 거절(403)에도 붙인다(no-store·nosniff). */
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    const 읽기 = req.method === 'GET' || req.method === 'HEAD';
    if (!로컬요청(req) || (!읽기 && !req.get('origin'))) return res.status(403).json({ ok: false, error: '이 PC의 프로그램 화면에서 사용해 주세요.' });
    next();
  });
  /* 다른 OS 계정 차단(session.mjs): --open 이 연 1회용 링크 → 세션 쿠키. /api/* 와 화면 첫 장은 세션(또는 열쇠 헤더) 필수. */
  ex.use((req, res, next) => {
    const 읽기 = req.method === 'GET' || req.method === 'HEAD';
    if (읽기 && req.path === '/launch') {
      const sid = typeof req.query.t === 'string' ? app.auth.redeem(req.query.t) : null;
      if (!sid) return res.status(401).type('text/plain; charset=utf-8').send(LAUNCH_INVALID);
      return res.status(303).set({ Location: '/', 'Set-Cookie': setCookieValue(sid) }).type('text/plain; charset=utf-8').end();
    }
    if (app.auth.check(req.get('cookie'), req.get(KEY_HEADER))) return next();
    const p = 가드경로(req.path);
    if (p === '/api' || p.startsWith('/api/')) return res.status(401).json({ ok: false, error: AUTH_REQUIRED, code: 'AUTH_REQUIRED' });
    if (읽기 && (p === '/' || p === '/index.html')) return res.status(401).type('text/plain; charset=utf-8').send(AUTH_REQUIRED);
    next();
  });
  ex.use(express.json({ limit: '256kb' }));
  ex.use(express.static(자산경로('web', 'pc')));
  const fail = (res, e) => {
    /* 서버 연결 실패는 사람이 읽을 문구로(폴더 동기화는 받은편지함을 먼저 반영해야 하므로 오프라인이면 멈춘다 — X2). */
    if (e instanceof SyncNetworkError) return res.status(503).json({ ok: false, error: '서버에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 눌러 주세요.', code: 'OFFLINE', detail: null });
    const code = e.code || null;
    const status = e instanceof SyncHttpError ? 502 : e.status || (CONFLICT_STATUS.has(code) ? 409 : 400);
    const error = code === 'FILE_LOCKED' ? FILE_LOCKED_TEXT : e instanceof SyncHttpError ? `서버가 요청을 받지 않았습니다(${e.code || e.status}). 잠시 뒤 다시 눌러 주세요.` : e.message;
    if (status >= 500) log.error?.('화면 처리 오류:', e.message);
    res.status(status).json({ ok: false, error, code, detail: e.blockers || e.detail || null });
  };
  const ready = () => { if (app.mode === 'setup') throw httpError(409, '아직 준비가 끝나지 않았습니다. 화면의 안내를 따라 주세요.', 'NOT_READY'); };
  const post = (route, handler) => ex.post(route, (req, res) => Promise.resolve().then(() => { ready(); return handler(req, res); }).catch(e => fail(res, e)));

  /* 정상 종료 요청(설치 스크립트가 다시 설치하기 전에 부른다). 로컬 가드(위 ex.use) 안 — 이 PC 화면에서만. 준비 전 화면에서도 받는다.
     응답을 먼저 보내고 app.requestShutdown(main.mjs: 동기화 멈춤 → 백업 → 저장소 닫기 → 잠금 해제 → 종료)을 부른다. */
  ex.post('/api/shutdown', (req, res) => {
    if (typeof app.requestShutdown !== 'function') return res.status(409).json({ ok: false, error: '이 실행 방식에서는 화면에서 끌 수 없습니다.' });
    res.json({ ok: true, 종료: true });
    setImmediate(() => { try { app.requestShutdown('API'); } catch (e) { log.error?.('종료 요청 처리 오류:', e.message); } });
  });
  ex.get('/api/state', (req, res) => { try { res.json(화면상태(app, { now })); } catch (e) { log.error?.('화면 상태 오류:', e.message); res.status(500).json({ ok: false, error: '화면 상태를 만들지 못했습니다.' }); } });
  post('/api/sync', async (req, res) => { const n = await app.syncNow(); res.json({ ok: true, 받은사건: n }); });
  post('/api/backup/now', async (req, res) => { const r = await app.withLock(() => app.backup.backupNow()); res.json({ ok: true, 시각: r.at }); });

  /* 충돌: 사람이 고른 쪽. 서버에는 이미 PC 값이 올라갔다(C1 PC 우선).
     'pc' = 표식만. 'web' = sync.resolveConflictWithWeb — 웹 값을 PC 원본에 PC 변경으로 적고 outbox 로 서버까지 되돌린다(한 트랜잭션 + 바로 push 시도).
     행 단위 충돌·서버 거절은 자동 적용이 안 된다(409 unsupported — 화면이 웹에서 직접 확인하라고 안내). */
  post('/api/conflicts/resolve', async (req, res) => {
    const id = Number(req.body?.id), chosen = req.body?.선택;
    if (!Number.isInteger(id) || !['pc', 'web'].includes(chosen)) throw httpError(400, '충돌 번호와 선택(pc/web)이 필요합니다.');
    if (chosen === 'web') {
      let r;
      try { r = await app.sync.resolveConflictWithWeb(id); }
      catch (e) { if (e.code === 'missing') throw httpError(404, '그 충돌 항목이 없습니다.'); if (e.code === 'unsupported') throw httpError(409, e.message, 'unsupported'); if (e.code === 'CONFLICT_STALE') throw httpError(409, e.message, 'CONFLICT_STALE'); throw e; }
      return res.json({ ok: true, 선택: chosen, 적용: r.applied || null, 올림: r.outbox, 이미: !!r.already });
    }
    const n = await app.withLock(() => app.store.resolveConflict(id, chosen));
    if (!n) throw httpError(404, '그 충돌 항목이 없습니다.');
    res.json({ ok: true, 선택: chosen });
  });

  /* 삭제 대기(§2-6): delete = 이 PC 에도 묘비 · keep = 서버에 되살림(pending.keep push) · later = 보류 표식. 화면이 보여 준 키를 반드시 싣는다. */
  post('/api/pending-deletes/decide', async (req, res) => {
    const 키들 = Array.isArray(req.body?.키들) ? req.body.키들 : [];
    const 결정 = req.body?.결정;
    if (!키들.length || 키들.length > 500 || !키들.every(k => typeof k === 'string' && k) || !['delete', 'keep'].includes(결정)) throw httpError(400, '키들과 결정(delete/keep)이 필요합니다.');
    const 대기 = new Set(app.store.listPendingDeletes().map(p => p.key));
    const 모르는것 = 키들.filter(k => !대기.has(k));
    if (모르는것.length) throw httpError(409, '화면에 보인 삭제 대기 목록이 바뀌었습니다. 다시 확인해 주세요.', 'PENDING_STALE');
    for (const k of 키들) await app.sync.decideDelete(k, 결정);
    res.json({ ok: true, 처리수: 키들.length, 남은대기: app.store.listPendingDeletes().length });
  });
  post('/api/pending-deletes/later', async (req, res) => { const at = now().toISOString(); await app.withLock(() => app.store.setMeta(META_DEFERRED, at)); res.json({ ok: true, 미룬시각: at }); });

  post('/api/handover/retry', async (req, res) => {
    const classId = String(req.body?.classId || '');
    if (!classId) throw httpError(400, 'classId 가 필요합니다.');
    res.json({ ok: true, 결과: await app.sync.retryHandover(classId) });
  });
  /* 이관을 막은 PC 미확정 칸 풀기 — 선택 'pc'(PC 값을 다시 올리기) | 'server'(서버 값 받기). 남은 칸이 없으면 이관 자동 재시도. */
  post('/api/handover/unsynced', async (req, res) => {
    const classId = String(req.body?.classId || ''), key = String(req.body?.key || ''), choice = req.body?.선택;
    if (!classId || !key || !['pc', 'server'].includes(choice)) throw httpError(400, 'classId·key·선택(pc/server)이 필요합니다.');
    const r = await app.sync.resolveHandoverUnsynced(classId, key, choice);
    res.json({ ok: true, 남은칸: r.remaining, 이관: r.handover, 올림: r.outbox });
  });

  /* 학기 정리(§3): 대조 → 사람 확인 → 확정. 확정 조건(24시간 내 백업·미확인 0·미전송 0·이관 대기 0)은 여기서도 막고,
     sync.confirmRetention(commitRetention) 이 한 번 더 막는다. 화면이 본 proposalId 와 대조 일치가 있어야 한다. */
  post('/api/retention/check', async (req, res) => { await app.sync.checkRetention(); res.json({ ok: true, 정리: 화면상태(app, { now }).정리 }); });
  post('/api/retention/confirm', async (req, res) => {
    const proposalId = String(req.body?.proposalId || '');
    if (!proposalId) throw httpError(400, '확인한 정리 제안 번호가 필요합니다.');
    const blockers = retentionBlockers(app.store, { now: () => now().toISOString() });
    if (blockers.length) throw Object.assign(httpError(409, blockers.join(' '), 'RETENTION_BLOCKED'), { blockers });
    const r = await app.sync.confirmRetention(proposalId);
    res.json({ ok: true, ...r });
  });

  /* [폴더 동기화] §5-1 — 계획 → 사람이 고름 → [반영]. FILE_LOCKED 는 409 + "엑셀 파일을 닫고 다시 눌러 주세요." */
  post('/api/folder-sync', async (req, res) => {
    const r = await app.folderSync({ scope: req.body?.scope || 'term' });
    if (!r.ok) return fail(res, Object.assign(new Error(r.message || '폴더 동기화를 하지 못했습니다.'), { code: r.code, detail: r.detail || null, status: 409 }));
    res.json({ ok: true, 계획: r.plan ? planDetail(r.plan) : null, 요약: r.summary || null, 재생성: r.regenerated || null, 첫동기화: !!r.firstSync,
      올림경고: r.pushWarning ? 'PC 에서 고친 내용을 서버에 아직 올리지 못했습니다(서버 받기는 했습니다). 이 PC 원본에는 그대로 있고, 서버 연결이 돌아오면 저절로 올라갑니다.' : null });
  });
  post('/api/folder-sync/apply', async (req, res) => {
    const b = req.body || {};
    const choices = {};
    if (b.choices && typeof b.choices === 'object') for (const [k, v] of Object.entries(b.choices)) if (v === 'file' || v === 'store') choices[k] = v;
    const r = await app.applyPlan({ planId: String(b.planId || ''), deleteIds: Array.isArray(b.deleteIds) ? b.deleteIds.map(String) : [], choices, acceptFileAsTruth: b.acceptFileAsTruth === true });
    if (!r.ok && r.regenerateError?.code === 'FILE_LOCKED') r.regenerateError.message = FILE_LOCKED_TEXT;
    res.status(r.ok ? 200 : 207).json({ ...r, ok: r.ok });
  });
  post('/api/folder-sync/discard', async (req, res) => { app.discardPlan(); res.json({ ok: true }); });
  post('/api/folder-sync/regenerate', async (req, res) => res.json({ ok: true, ...(await app.regenerate({ scope: req.body?.scope || 'term' })) }));

  post('/api/analysis/submit', async (req, res) => {
    const month = req.body?.month == null || req.body.month === '' ? undefined : String(req.body.month);
    if (month && !/^\d{4}-\d\d$/.test(month)) throw httpError(400, '달은 YYYY-MM 형식이어야 합니다.');
    const r = await app.submitAnalysis({ month });
    res.json({ ok: true, month: r?.month || month || null });
  });

  /* 없는 경로·본문 오류 — Express 기본(finalhandler)은 HTML 로 답하고 개발 환경에선 스택까지 싣는다.
     요청 경로를 되비추는 응답은 HTML 이면 `/<script>…` 가 실행될 수 있으므로(보안 검토 지적) text/plain + nosniff 로 보낸다
     (Rust web.rs not_found 와 같은 문구·형식). 본문 JSON 오류·크기 초과는 Rust 와 같은 JSON 으로. */
  const notFound = (req, res) => {
    res.status(404).set({ 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
    let p = req.path;
    try { p = decodeURIComponent(p); } catch { /* 깨진 %xx 는 그대로 */ }
    res.end(`Cannot ${req.method === 'HEAD' ? 'GET' : req.method} ${p}`);
  };
  ex.use(notFound);
  // eslint-disable-next-line no-unused-vars
  ex.use((err, req, res, next) => {
    if (res.headersSent) return res.end();
    if (err?.type === 'entity.too.large') return res.status(413).json({ ok: false, error: '요청이 너무 큽니다.' });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ ok: false, error: '요청 본문(JSON)을 읽지 못했습니다.' });
    if (err?.status === 404) return notFound(req, res);
    log.error?.('화면 처리 오류:', err?.message);
    res.status(err?.status >= 400 && err.status < 600 ? err.status : 500).set({ 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' }).end('요청을 처리하지 못했습니다.');
  });

  const port = app.conf.port;
  const server = ex.listen(port, '127.0.0.1');
  server._tcPort = port;
  /* [::1]:<포트> 자리 막기 — 브라우저는 localhost 를 [::1] 먼저 붙는다. 비워 두면 같은 PC 의 다른 OS 계정이 [::1]:<포트> 를 먼저 잡아
     localhost 로 열린 화면·기관 웹 요청을 가로챌 수 있다(실행 링크는 127.0.0.1 이지만 사람이 localhost 를 직접 칠 수 있다).
     같은 앱을 붙이므로 Host 가 localhost:<포트> 면 똑같이 동작하고, Host [::1]:<포트> 는 로컬 가드가 403 으로 막는다.
     IPv6 가 꺼졌거나 이미 누가 잡았으면 기동은 계속하고 로그만 남긴다. 127.0.0.1 이 열린 뒤에만(단일 인스턴스 판정은 127.0.0.1 이 한다). */
  let v6 = null;
  server.once('listening', () => {
    const p = server.address()?.port || port;
    const s6 = http.createServer(ex);
    s6.on('error', e => {
      if (e.code === 'EADDRINUSE') log.error?.(`[보안] [::1]:${p} 을 다른 프로그램이 이미 쓰고 있습니다 — 화면은 바탕화면 바로가기(127.0.0.1)로만 여세요. 주소창에 localhost 를 직접 치지 마세요.`);
      else log.warn?.(`[::1]:${p} 을 열지 못했습니다(${e.code || e.message}) — IPv6 가 꺼진 PC 면 괜찮습니다.`);
      if (v6 === s6) v6 = null;
    });
    s6.listen(p, '::1');
    v6 = s6;
  });
  const close4 = server.close.bind(server);
  server.close = cb => {
    if (v6) { const s6 = v6; v6 = null; s6.close(); s6.closeAllConnections?.(); }
    return close4(cb);
  };
  Object.defineProperty(server, '_tcV6', { get: () => v6 });
  server.on('error', e => {
    if (e.code === 'EADDRINUSE') {
      log.error?.(`\n담당자 화면을 열지 못했습니다 — 포트 ${port} 을 다른 프로그램이 쓰고 있습니다(이미 켜져 있거나 옛 동기화 프로그램일 수 있습니다).`);
      log.error?.('설정 파일의 "port" 를 다른 번호로 바꾸거나, 옛 프로그램을 끄고 다시 켜 주세요.\n');
    } else log.error?.('담당자 화면 오류:', e.message);
  });
  ex.서버 = server;
  return ex;
}
