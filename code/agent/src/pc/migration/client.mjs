// 부트스트랩 HTTP 클라이언트 — 부록 C 의 헤더(동기화 키 Bearer + X-PC-Install) 와 C-8 라우트만 안다.
// fetch 는 Node 내장. GET 은 네트워크 오류·5xx 에 3회 지수 후퇴. POST(done) 는 네트워크 오류와 503 CONTROL_DOWN·BOOTSTRAP_INCOMPLETE 에
// 재시도한다 — 서버 done 은 멱등이다(pcsync.js 2026-10-14: 이미 pc 모드면 같은 code 는 200 {replayed:true} 이고, 마무리가 덜 됐으면
// 이어서 끝낸다). 승인 코드가 만료된 뒤의 재시도는 403 PC_MODE_OFF 이며 bootstrap.mjs 가 "닿았는지 모름" 으로 멈춘다. 승인 코드·키는 로그에 남기지 않는다.
import { createHash } from 'node:crypto';
export class ServerError extends Error {
  constructor(status, code, message, body) { super(message); this.status = status; this.code = code; this.body = body; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
/** done 이 다시 보내도 되는 서버 오류 — 둘 다 "아무것도 안 했거나 반쯤 했으니 같은 요청을 다시" 라는 뜻(pcsync.js done). */
export const DONE_RETRYABLE = new Set(['CONTROL_DOWN', 'BOOTSTRAP_INCOMPLETE']);

export function createBootstrapClient({ baseUrl, syncKey, pcInstallId, approvalCode, fetchImpl = globalThis.fetch, retries = 3, timeoutMs = 30000, backoffMs = 500 } = {}) {
  if (!baseUrl || !/^https?:\/\//.test(baseUrl)) throw new Error('서버 주소(https://…)를 확인해 주세요.');
  if (!syncKey) throw new Error('동기화 키가 없습니다.');
  if (!approvalCode) throw new Error('웹 관리 화면에서 발급한 1회용 승인 코드가 필요합니다.');
  const base = baseUrl.replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${syncKey}`, 'X-PC-Install': pcInstallId || '', 'Cache-Control': 'no-store', Accept: 'application/json' };

  async function request(method, path, { body, retryOnHttp, retryCodes = null } = {}) {
    let lastError, hadNetworkError = false, hadRetryable = false;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(`${base}${path}`, { method, headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers, body: body ? JSON.stringify(body) : undefined, signal: controller.signal });
        let json = null;
        try { json = await res.json(); } catch { json = null; }
        const codeRetry = retryCodes && res.status === 503 && retryCodes.has(json?.code);
        if (res.status >= 500 && (retryOnHttp || codeRetry) && attempt < retries) { lastError = new ServerError(res.status, json?.code || 'HTTP', json?.error || `HTTP ${res.status}`, json); if (codeRetry) hadRetryable = true; await sleep(backoffMs * 2 ** attempt); continue; }
        if (!res.ok || !json || json.ok === false) { const err = new ServerError(res.status, json?.code || (res.ok ? 'BAD_BODY' : 'HTTP'), json?.error || `서버 응답 오류 (HTTP ${res.status})`, json); err.retriedAfterNetworkError = hadNetworkError; err.retriedAfterTransient = hadNetworkError || hadRetryable; throw err; }
        return json;
      } catch (e) {
        if (e instanceof ServerError) throw e;
        lastError = e; hadNetworkError = true; // 네트워크·타임아웃
        if (attempt < retries) { await sleep(backoffMs * 2 ** attempt); continue; }
      } finally { clearTimeout(timer); }
    }
    throw new ServerError(0, 'NETWORK', `서버에 연결하지 못했습니다: ${lastError?.message || '알 수 없음'}`);
  }
  return {
    /** 승인 코드의 짧은 지문(원문 아님) — 원본 DB 가 "어느 전환 시도"에서 받은 것인지 구분한다(bootstrap.mjs). */
    codeTag: createHash('sha256').update(`tc-approval|${approvalCode}`).digest('hex').slice(0, 16),
    /** C-8: 한 part 의 한 페이지. */
    getPart: (part, page) => request('GET', `/api/pc/bootstrap?code=${encodeURIComponent(approvalCode)}&part=${encodeURIComponent(part)}&page=${page}`, { retryOnHttp: true }),
    /** C-8: 대조 통과 + 백업 완료 뒤에만 부른다(bootstrap.mjs 가 순서를 강제). 승인 코드는 서버가 **본문 code** 로 받는다.
        네트워크 오류·503 CONTROL_DOWN·BOOTSTRAP_INCOMPLETE 만 재시도(그 밖의 5xx·4xx 는 바로 던진다). */
    done: body => request('POST', '/api/pc/bootstrap/done', { body: { ...body, code: approvalCode }, retryOnHttp: false, retryCodes: DONE_RETRYABLE }),
  };
}
