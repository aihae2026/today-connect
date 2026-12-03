/* 오늘의연결 — 로컬 캐시 동기화 유틸 (2026-09-06 · 2026-10-13 S1 재작성)
 *
 * ═══ 무엇을 하나 ══════════════════════════════════════════════════════════════
 * 서버(D1)가 정본이다. 이 파일은 서버 응답의 **사본**을 이 브라우저의 IndexedDB 에 둔다.
 *   1) 로그인 직후 loadFromCache() 가 사본으로 먼저 그린다(네트워크 왕복을 기다리지 않는다).
 *   2) loadFromServer()·5분 폴링이 tcSyncFetch() 로 서버 최신을 받아 해시를 비교한다 —
 *      같으면 쓰지 않고, 다르면 사본을 바꾸고 "tc-sync:changed" 이벤트를 낸다.
 *   3) 서버가 실패하면 사본으로 계속한다(사본이 없으면 그대로 실패를 던진다).
 *   4) **로그아웃하면 그 계정의 사본을 지운다**(index.html leave() → tcSyncClear(email)).
 *      공용 PC·시연용 태블릿에서 다음 사람에게 복호된 명단이 남지 않게 하려는 것이다.
 *
 * ═══ 실명 정책(사용자 확정, 2026-10-13) ═══════════════════════════════════════
 * 서버에는 이름이 봉투(NAME_KEK AES-GCM, worker/src/namebox.js)로만 있다. 복호된 실명은
 * **로그인한 그 PC 의 이 저장소에만** 사본으로 남고, 로그아웃 때 지워진다.
 *
 * ═══ 저장 위치 · 키 ═══════════════════════════════════════════════════════════
 * DB "todaysconnection" · 저장소 "sync" (버전 1). 키는 `이메일(소문자)::기관::이름` 이다.
 *   · 이메일 — 이 파일이 붙인다(_prefix). 공용 PC 의 사용자 분리.
 *   · 기관::이름 — index.html 의 syncKey() 가 붙여서 넘긴다(한 계정이 여러 기관을 여는 경우).
 * ★ 로그인한 이메일을 모르면 **아예 저장하지 않는다**(읽기도 null). 예전에는 "__anon__" 슬롯에
 *   썼는데, 그 슬롯은 누구의 것도 아니라 로그아웃 청소가 닿지 않고 다음 사람이 그대로 읽는다.
 *
 * ═══ 왜 라이브러리(idb-keyval)를 버렸나 ════════════════════════════════════════
 * 예전 판은 CDN 의 idb-keyval 을 <script> 로 **주입한 직후** 같은 줄에서 저장소를 만들었다.
 * 주입한 스크립트는 그 시점에 아직 실행 전이라 저장소가 언제나 null 이었고, 모든 읽기·쓰기가
 * catch 에 삼켜져 캐시가 처음부터 한 번도 동작하지 않았다(S1). 게다가 기관 망이 CDN 을 막으면
 * 그것만으로도 죽는다 — 엑셀 쪽이 라이브러리를 안 쓰는 것과 같은 이유다.
 * 그래서 네이티브 IndexedDB 위에 get/put/지우기만 하는 작은 층을 직접 둔다. 같은 DB 이름·
 * 저장소 이름을 쓰므로 idb-keyval 이 만들었을 모양과도 같다.
 *
 * ═══ 해시 비교 ═══════════════════════════════════════════════════════════════
 * SHA-256(JSON.stringify(data)). 서버가 매번 같은 순서로 내려주므로 키 순서 문제는 없다.
 *
 * ═══ 로그아웃과 경합 ══════════════════════════════════════════════════════════
 * 로그아웃 순간 날아가던 서버 조회(5분 폴링 등)가 청소 **뒤에** 끝나면 지운 명단을 다시 쓴다.
 * 그래서 청소마다 세대(_gen)를 올리고, 조회가 시작될 때의 세대와 다르면 저장을 건너뛴다.
 */
(function () {
  "use strict";

  /* ★ W16(2026-11-01) Rust 판 — /wasm/tc-web.js 가 먼저 실려 TcWeb 이 있으면 순수 부분(이메일 정규화·키·SHA-256 해시·
     변경 판정·청소 대상·tcSyncAll 결과 모으기)을 Rust(rust/wasm/tc-web/src/sync.rs)로 돌린다. IndexedDB·이벤트는 브라우저 API 라 여기 남는다.
     없으면 아래 JS 구현 그대로(JS 원본은 지우지 않는다). */
  const RS = (typeof TcWeb !== "undefined" && TcWeb && typeof TcWeb.call === "function") ? TcWeb : null;

  const DB_NAME = "todaysconnection";
  const OS_NAME = "sync";

  /* ── 네이티브 IndexedDB 얇은 층 ─────────────────────────────────────────── */
  let _dbp = null;
  function _open() {
    if (_dbp) return _dbp;
    _dbp = new Promise((res, rej) => {
      let idb = null;
      try { idb = (typeof indexedDB !== "undefined") ? indexedDB : null; } catch { idb = null; }
      if (!idb) { rej(new Error("이 브라우저에서 IndexedDB 를 쓸 수 없습니다")); return; }
      let q;
      try { q = idb.open(DB_NAME, 1); } catch (e) { rej(e); return; }
      q.onupgradeneeded = () => {
        const db = q.result;
        if (!db.objectStoreNames.contains(OS_NAME)) db.createObjectStore(OS_NAME);
      };
      q.onsuccess = () => {
        const db = q.result;
        /* 다른 탭이 버전을 올리려 하면 놓아 준다 — 붙잡고 있으면 그 탭이 영영 막힌다. */
        db.onversionchange = () => { try { db.close(); } catch {} _dbp = null; };
        db.onclose = () => { _dbp = null; };
        res(db);
      };
      q.onerror = () => rej(q.error || new Error("IndexedDB 를 열지 못했습니다"));
      q.onblocked = () => rej(new Error("IndexedDB 가 다른 탭에 막혀 있습니다"));
    });
    _dbp.catch(() => { _dbp = null; });   /* 실패를 붙잡아 두지 않는다 — 다음 호출이 다시 연다 */
    return _dbp;
  }

  /* 트랜잭션 하나. fn(store) 가 돌려준 요청의 결과를, 트랜잭션이 **완료된 뒤** 돌려준다
     (쓰기는 complete 전에 "됐다" 고 말하면 안 된다). */
  function _tx(mode, fn) {
    return _open().then((db) => new Promise((res, rej) => {
      let tx;
      try { tx = db.transaction(OS_NAME, mode); } catch (e) { rej(e); return; }
      let out;
      const r = fn(tx.objectStore(OS_NAME), (v) => { out = v; });
      if (r && typeof r === "object" && "onsuccess" in r) r.onsuccess = () => { out = r.result; };
      tx.oncomplete = () => res(out);
      tx.onerror = () => rej(tx.error || new Error("IndexedDB 트랜잭션 실패"));
      tx.onabort = () => rej(tx.error || new Error("IndexedDB 트랜잭션 중단"));
    }));
  }

  async function _idbGet(k) {
    try { const v = await _tx("readonly", (s) => s.get(k)); return v === undefined ? null : v; }
    catch (e) { console.warn("[tc-sync] 캐시 읽기 실패:", e && e.message); return null; }
  }
  async function _idbSet(k, v) {
    try { await _tx("readwrite", (s) => s.put(v, k)); return true; }
    catch (e) { console.warn("[tc-sync] 캐시 쓰기 실패:", e && e.message); return false; }
  }
  /* 접두어로 시작하는 키를 한 트랜잭션에서 지운다. 지운 개수를 돌려준다. */
  function _idbDeletePrefix(pfx) {
    return _tx("readwrite", (s, setOut) => {
      let n = 0;
      const range = IDBKeyRange.bound(pfx, pfx + "￿");
      const cur = s.openCursor(range);
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) { setOut(n); return; }
        c.delete(); n++; c.continue();
      };
      return null;
    });
  }

  /* ── 사용자 · 키 ────────────────────────────────────────────────────────── */
  /* 로그인한 사람의 이메일. index.html 의 `let ME` 는 window 속성이 아니다(최상위 let) —
     그래도 클래식 스크립트끼리는 같은 전역 렉시컬 환경을 보므로 이름으로 읽힌다.
     예전 판은 window.ME 만 봐서 언제나 "__anon__" 이 됐다(로그아웃 청소와 접두어가 어긋났다). */
  function _curEmailRaw() {
    let me = null;
    try { me = (typeof ME !== "undefined") ? ME : null; } catch { me = null; }
    if (!me) { try { me = window.ME || null; } catch { me = null; } }
    return me && me.email;
  }
  function _email() { return _normEmail(_curEmailRaw()); }
  /* 키 접두는 `이메일::` 이다. 이메일에 ':' 가 들어가면(정상 주소에는 없다) "a@x:" 의 키
     "a@x:::…" 가 "a@x::" 접두에 걸려 남의 청소에 같이 지워진다 — 그런 이메일은 아예 캐시하지 않는다. */
  function _normEmail(v) {
    if (RS) return RS.call("syncNormEmail", [v]);
    const e = typeof v === "string" ? v.trim().toLowerCase() : "";
    return e && !e.includes(":") ? e : null;
  }
  const _keyFor = (email, name) => RS ? RS.call("syncKeyFor", [email, name]) : email + "::" + name;

  async function _sha256(str) {
    if (RS) return RS.call("syncHash", [str]);
    const buf = new TextEncoder().encode(str);
    const digest = await crypto.subtle.digest("SHA-256", buf);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  /* 로그아웃 청소 세대 — 위 머리말 "로그아웃과 경합" 참고. */
  let _gen = 0;

  /* ═══ 공개 API ═══════════════════════════════════════════════════════════ */

  /** 로컬 사본 즉시 반환 — 화면이 "일단 사본으로 그리기" 를 할 때. 없거나 로그인 전이면 null. */
  window.tcSyncGet = async function (name) {
    const email = _email();
    if (!email) return null;
    const rec = await _idbGet(_keyFor(email, name));
    return rec ? rec.data : null;
  };

  /** 로컬 메타(해시·저장시각) — 디버그·상태표시용. */
  window.tcSyncMeta = async function (name) {
    const email = _email();
    if (!email) return null;
    const rec = await _idbGet(_keyFor(email, name));
    return rec ? { hash: rec.hash, savedAt: rec.savedAt, source: rec.source } : null;
  };

  /** 로컬에 바로 저장(해시 비교 없음). 현재 index.html 은 부르지 않는다 — 부르기 시작하면
      이 저장소에 "서버에 없는 원본" 이 생기므로 leave() 의 청소 판단을 다시 해야 한다. */
  window.tcSyncPutLocal = async function (name, data) {
    const email = _email();
    if (!email) return null;
    const h = await _sha256(JSON.stringify(data));
    await _idbSet(_keyFor(email, name), { data, hash: h, savedAt: new Date().toISOString(), source: "local" });
    return h;
  };

  /**
   * 서버 최신을 받아 해시 비교 → 다르면 사본 저장 + "tc-sync:changed" 이벤트.
   * @param name 저장 키(기관::이름). 이메일 접두어는 여기서 붙는다.
   * @param fetcher async () => 서버 응답. 던지면 사본으로 대신하고, 사본도 없으면 던진다.
   * @returns {changed, data, fromCache, hash}
   */
  window.tcSyncFetch = async function (name, fetcher) {
    const email = _email();
    const gen = _gen;
    if (!email) {
      /* 누구의 것인지 모르는 응답은 기기에 남기지 않는다 — 조회만 대신해 준다. */
      const data = await fetcher();
      return { changed: true, data, fromCache: false, hash: null };
    }
    const key = _keyFor(email, name);
    const prev = await _idbGet(key);

    let data;
    try {
      data = await fetcher();
    } catch (e) {
      if (prev) {
        console.warn("[tc-sync] 서버 실패, 이 기기의 사본으로 진행:", name, e && e.message);
        return { changed: false, data: prev.data, fromCache: true, hash: prev.hash };
      }
      throw e;
    }

    const h = await _sha256(JSON.stringify(data));
    const changed = RS ? RS.call("syncChanged", [prev ? { hash: prev.hash } : null, h]) : (!prev || prev.hash !== h);
    if (changed) {
      /* 조회 도중 로그아웃(청소)이 있었거나 사람이 바뀌었으면 쓰지 않는다. */
      if (gen === _gen && _email() === email) {
        await _idbSet(key, { data, hash: h, savedAt: new Date().toISOString(), source: "server" });
      }
      window.dispatchEvent(new CustomEvent("tc-sync:changed", { detail: { name, data, hash: h } }));
    }
    return { changed, data, fromCache: false, hash: h };
  };

  /**
   * 여러 유형을 한꺼번에. 하나가 실패해도 나머지는 진행한다(allSettled).
   * @param jobs { name: fetcher, ... }
   */
  window.tcSyncAll = async function (jobs) {
    let results = {};
    const entries = Object.entries(jobs);
    const settled = await Promise.allSettled(entries.map(([name, f]) => window.tcSyncFetch(name, f)));
    if (RS) results = RS.call("syncAllResults", [settled.map((r, i) => r.status === "fulfilled"
      ? [entries[i][0], "ok", { changed: r.value.changed, hash: r.value.hash }]
      : [entries[i][0], "err", String((r.reason && r.reason.message) || r.reason)])]);
    else settled.forEach((r, i) => {
      const [name] = entries[i];
      if (r.status === "fulfilled") results[name] = { changed: r.value.changed, hash: r.value.hash };
      else results[name] = { changed: false, error: String((r.reason && r.reason.message) || r.reason) };
    });
    window.dispatchEvent(new CustomEvent("tc-sync:all-done", { detail: results }));
    return results;
  };

  /**
   * 로그아웃 청소 — 그 계정(email)의 사본을 **전부** 지운다(모든 기관). 다른 계정 것은 남는다.
   * 이메일을 안 넘기면 지금 로그인한 사람. 아무도 모르면 아무것도 지우지 않는다(0).
   * 실패하면 던진다 — 호출측(leave)이 "지우지 못했다" 를 알아야 한다.
   * @returns 지운 개수
   */
  /**
   * 세대만 올린다(지우지 않는다). leave() 가 이메일을 몰라 tcSyncClear 를 부르지 못하는 경로에서도
   * 날아가는 조회가 로그아웃 뒤에 사본을 쓰지 못하게 한다(2026-10-29 지적 1-4). 동기 함수다.
   */
  window.tcSyncInvalidate = function () {
    _gen++;
    return _gen;
  };

  window.tcSyncClear = async function (email) {
    const who = RS ? RS.call("syncClearWho", [typeof email === "string" ? email : null, _curEmailRaw()])
                   : (typeof email === "string" && email.trim()) ? _normEmail(email) : _email();
    _gen++;                                 /* 날아가는 조회가 청소 뒤에 다시 쓰지 못하게 */
    if (!who) return 0;
    const n = await _idbDeletePrefix(who + "::");
    return n || 0;
  };
})();
