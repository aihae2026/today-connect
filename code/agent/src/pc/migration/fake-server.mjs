// 테스트용 가짜 서버 — sync-server 의 pcsync.js(bootstrap·done)·pc-queries.js(해시·행 모양)를 그대로 흉내 낸다.
// 실서버·D1 에는 절대 붙지 않는다. 서버 쪽과 다른 점이 생기면 **서버가 정본**이므로 이 파일을 고친다.
//   createFakeServer({ data:{classes:[…], terms:{…}, members:[…], …}, pageSize, failAt, tamper, approvalCode, syncKey, inboxSeq })
//   failAt: 요청 번호(1부터)가 이 값일 때 한 번 500(중단·재개 시험). tamper: {part:'hash'|'count'} 로 응답을 일부러 틀린다.
//   done 은 서버처럼 재집계 대조 → 불일치 409 BOOTSTRAP_MISMATCH, 성공 뒤엔 모드 pc → GET 은 403 PC_MODE_OFF, done 은 같은 code 면 200 {replayed:true}
//   (state.approvalExpired=true 로 만료를 흉내 내면 403 PC_MODE_OFF).
//   doneFailures: done 에 차례로 돌려줄 503 코드 목록 — 'CONTROL_DOWN'(아무것도 안 바꿈) · 'BOOTSTRAP_INCOMPLETE'(모드만 pc, 마무리 미완 →
//   같은 code 재전송이 마무리하고 replayed). state.finished 가 마무리(bootstrap_at) 여부.
import http from 'node:http';
import { PARTS, hashRows } from './contract.mjs';

export function createFakeServer({ data = {}, pageSize = 2, failAt = null, tamper = {}, approvalCode = '12345678', syncKey = 'tcsync_test', inboxSeq = 42, mode = 'pc-migrating', doneFailures = [] } = {}) {
  const state = { requests: 0, doneCalls: [], mode, installId: null, log: [], finished: mode === 'pc', doneFailures: [...doneFailures] };
  const rowsOf = part => part === 'terms' ? [data.terms ?? { terms: [], classTerms: [], breaks: [] }] : part === 'analysisContext' ? [data.analysisContext ?? { scheduleWindows: [], expectedSessions: [] }] : (data[part] ?? []);
  const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const err = (res, status, code, error, extra = {}) => json(res, status, { ok: false, error, code, ...extra });
  const server = http.createServer((req, res) => {
    state.requests++;
    const url = new URL(req.url, 'http://x');
    state.log.push(`${req.method} ${url.pathname}`);
    // pcGate 순서: 동기화 키 → 모드 → X-PC-Install
    if (req.headers.authorization !== `Bearer ${syncKey}`) return err(res, 401, 'SYNC_KEY', '동기화 키');
    const isDone = req.method === 'POST' && url.pathname === '/api/pc/bootstrap/done';
    if (state.mode !== 'pc-migrating' && !(isDone && state.mode === 'pc')) return err(res, 403, 'PC_MODE_OFF', `이 기관은 PC 원본 모드가 아닙니다(data_mode=${state.mode}).`);
    const install = String(req.headers['x-pc-install'] || '').trim();
    if (!install || !/^[A-Za-z0-9_.:-]+$/.test(install)) return err(res, 400, 'PC_INSTALL_REQUIRED', 'X-PC-Install');
    if (state.installId && state.installId !== install) return err(res, 403, 'PC_INSTALL_MISMATCH', '다른 PC');
    state.installId ||= install;
    if (failAt && state.requests === failAt) return err(res, 500, 'FAIL_AT', '일부러 실패');
    if (req.method === 'GET' && url.pathname === '/api/pc/bootstrap') {
      if (url.searchParams.get('code') !== approvalCode) return err(res, 403, 'APPROVAL_CODE', '승인 코드가 틀렸거나 만료되었습니다.');
      const part = url.searchParams.get('part'), page = Number(url.searchParams.get('page') || 0);
      if (!PARTS.includes(part)) return err(res, 400, 'BAD_QUERY', 'part');
      const all = rowsOf(part), slice = all.slice(page * pageSize, (page + 1) * pageSize);
      let count = all.length, hash = hashRows(all);
      if (tamper[part] === 'hash') hash = '0'.repeat(64);
      if (tamper[part] === 'count') count += 1;
      const broken = part === 'members' ? all.filter(r => r.nameBroken).length : 0;
      return json(res, 200, { ok: true, part, rows: slice, page, more: (page + 1) * pageSize < all.length, counts: { rows: count, broken }, hash, inboxSeq });
    }
    if (req.method === 'POST' && url.pathname === '/api/pc/bootstrap/done') {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        let body; try { body = JSON.parse(raw); } catch { return err(res, 400, 'BAD_JSON', 'JSON'); }
        state.doneCalls.push(body);
        if (state.mode === 'pc') { // 멱등 replay(pcsync.js 2026-10-14): 코드가 아직 유효하면 해시 대조 없이 replayed
          if (body.code === approvalCode && !state.approvalExpired) {
            if (state.doneFailures[0] === 'BOOTSTRAP_INCOMPLETE') { state.doneFailures.shift(); return err(res, 503, 'BOOTSTRAP_INCOMPLETE', '모드는 pc 이지만 기관 DB 마무리가 아직 안 됐습니다.'); }
            if (!state.finished) { state.finished = true; state.lastAckSeq = Number(body.seq) || 0; return json(res, 200, { ok: true, replayed: true, mode: 'pc', purgedInterventions: rowsOf('interventions').length }); }
            return json(res, 200, { ok: true, replayed: true, mode: 'pc' });
          }
          return err(res, 403, 'PC_MODE_OFF', '이미 PC 원본 모드입니다(승인 코드 만료).');
        }
        if (body.code !== approvalCode) return err(res, 403, 'APPROVAL_CODE', '승인 코드가 틀렸거나 만료되었습니다.');
        const mismatch = [];
        for (const part of PARTS) {
          const all = rowsOf(part), h = hashRows(all);
          if (body?.hashes?.[part] !== h || Number(body?.counts?.[part]) !== all.length) mismatch.push({ part, server: { rows: all.length, hash: h } });
        }
        if (mismatch.length) return err(res, 409, 'BOOTSTRAP_MISMATCH', 'PC 가 받은 것과 서버 집계가 다른 부분이 있습니다.', { mismatch });
        const fail = state.doneFailures.shift();
        if (fail === 'CONTROL_DOWN') return err(res, 503, 'CONTROL_DOWN', '컨트롤 DB 모드 전환에 실패했습니다.');
        if (fail === 'BOOTSTRAP_INCOMPLETE') { state.mode = 'pc'; state.finished = false; return err(res, 503, 'BOOTSTRAP_INCOMPLETE', '모드는 pc 로 바뀌었지만 기관 DB 마무리가 실패했습니다.'); }
        state.finished = true;
        state.mode = 'pc'; state.lastAckSeq = Number(body.seq) || 0; state.lastBackupAt = body.backupAt ?? null;
        return json(res, 200, { ok: true, mode: 'pc', purgedInterventions: rowsOf('interventions').length });
      });
      return;
    }
    err(res, 404, 'NOT_FOUND', 'no route');
  });
  return {
    state, data,
    listen: () => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}
