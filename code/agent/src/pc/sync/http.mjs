// Worker /api/pc/* 호출 (부록 C 계약). 동기화 키 Bearer + X-PC-Install. 오류는 SyncHttpError{status, code, retryAfter}.
// fetch 를 주입할 수 있어 시험은 가짜 서버(node:http)나 함수로 바꾼다.
export class SyncHttpError extends Error {
  constructor(status, body, retryAfter = null) {
    super(body?.error || `HTTP ${status}`);
    this.status = status; this.body = body ?? null; this.code = body?.code ?? null; this.retryAfter = retryAfter;
  }
}
export class SyncNetworkError extends Error { constructor(cause) { super(cause?.message || '네트워크 오류'); this.cause = cause; this.network = true; } }

export function createApi({ server, syncKey, pcInstallId, fetch = globalThis.fetch, timeoutMs = 20000 } = {}) {
  if (!server) throw new Error('서버 주소가 없습니다.');
  const base = String(server).replace(/\/+$/, '');
  const headers = { 'content-type': 'application/json', accept: 'application/json', 'cache-control': 'no-store' };
  if (syncKey) headers.authorization = `Bearer ${syncKey}`;
  if (pcInstallId) headers['x-pc-install'] = pcInstallId;

  async function call(method, path, { body, query, timeout, signal } = {}) {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeout ?? timeoutMs);
    timer.unref?.();
    const combined = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal;
    let res;
    try { res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: combined }); }
    catch (e) { clearTimeout(timer); if (signal?.aborted) throw e; throw new SyncNetworkError(e); }
    try {
      const text = await res.text();
      let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      if (!res.ok) {
        const ra = Number(res.headers.get('retry-after') ?? json?.retryAfter);
        throw new SyncHttpError(res.status, json ?? { error: text.slice(0, 200) }, Number.isFinite(ra) && ra > 0 ? ra : null);
      }
      if (json && json.ok === false) throw new SyncHttpError(res.status, json);
      return json ?? {};
    } finally { clearTimeout(timer); }
  }

  return {
    call,
    inbox: ({ after = 0, wait = 0, limit = 500 } = {}, o = {}) => call('GET', '/api/pc/inbox', { query: { after, wait, limit }, timeout: (wait + 15) * 1000, ...o }),
    ack: (body, o) => call('POST', '/api/pc/ack', { body, ...o }),
    push: (body, o) => call('POST', '/api/pc/push', { body, ...o }),
    reply: (body, o) => call('POST', '/api/pc/reply', { body, ...o }),
    handover: (classId, part, page, o) => call('GET', `/api/pc/class/${encodeURIComponent(classId)}/handover`, { query: { part, page }, ...o }),
    handoverAck: (classId, body, o) => call('POST', `/api/pc/class/${encodeURIComponent(classId)}/handover/ack`, { body, ...o }),
    retentionProposal: o => call('GET', '/api/pc/retention/proposal', o),
    retentionSlice: (query, o) => call('GET', '/api/pc/retention/slice', { query, ...o }),
    retentionCommit: (body, o) => call('POST', '/api/pc/retention/commit', { body, ...o }),
    analysisContext: o => call('GET', '/api/pc/analysis/context', o),
    analysisSubmit: (body, o) => call('POST', '/api/pc/analysis/submit', { body, ...o }),
  };
}
