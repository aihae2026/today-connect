// ═══════════════════════════════════════════════════════════════════════════
// 로컬 동기화용 내보내기 — 기관 담당자 PC 의 동기화 프로그램이 1시간마다 부르는 세 라우트.
//
//   · 서버에 있는 것: 회원번호·수업명·회차·날짜·상태 (가명 출결)
//   · 실명·전화번호: 담당자 PC 의 로컬 회원명부에만 있다
// 동기화 프로그램이 둘을 PC 안에서 결합해 실명 출석부를 만든다. 그래서 이 응답에
// 이름을 한 글자라도 넣으면 그 순간 설계 자체가 무너진다 — 아래 질의가 members 테이블을
//
// 인증은 SSO 토큰이 아니라 **동기화 키**다(synckey.js). 사람이 앉아 있지 않은 프로그램이라
// 만료되는 세션 토큰을 쓸 수 없고, 이 키로는 이 파일의 세 라우트밖에 열리지 않는다.
//
// 기관ID 와 주소를 준다 → dbFor 가 그 기관 바인딩을 고른다). URL 이나 본문에서 기관을 받지
// 않으므로, 키를 가진 사람이 남의 기관 출결을 달라고 할 방법이 없다.
// 경로도 요청 형식도 그대로라 담당자 PC 의 로컬 프로그램(agent/)은 한 줄도 고치지 않는다.
// 응답 스키마(한글 키)와 since/next 커서 계약도 한 글자 바꾸지 않았다 — 그 프로그램이
// ═══════════════════════════════════════════════════════════════════════════
import { requireSyncKey, registerSyncKeyRoutes } from "./synckey.js";
import { maskDigits } from "./control.js";
import { parseMissedCounts, composeReason } from "./auto-missed.js";
import { dbFor } from "./db.js";
import { readModeOr503 } from "./pc-outbox.js";   /* ★ PC 원본 — pc 모드 기관의 개입 반출은 빈 응답 */

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const DEFAULT_WINDOW_DAYS = 60;

/* 테스트가 경계 사례를 작게 재현할 수 있게 환경에서 바꿀 수 있다(운영은 언제나 5000). */
const MAX_ROWS = Number(globalThis.__TC_EXPORT_MAX_ROWS__) || 5000;

/** 기본 창(60일) 시작 시각. recorded_at 은 ISO(UTC) 문자열이라 문자열 비교로 그대로 걸린다. */
function defaultSince() {
  return new Date(Date.now() - DEFAULT_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

/* ★ 2026-10-13 S4 — 커서를 (recorded_at, id) 짝으로 바꿨다.
   예전에는 `recorded_at > since … LIMIT 5000` 에 next = 마지막 행의 시각이라, 같은 시각의 묶음이
   페이지 경계에 걸리면 경계 뒤쪽 행이 다음 요청의 `>` 에 걸려 **영영 내려가지 않았다**
   (일괄 제출은 한 batch 라 한 묶음이 같은 시각을 갖기 쉽다).
   · 새 agent: ?cursor=<시각>|<id>  → (시각 > ?1) 또는 (시각 = ?1 이고 id > ?3)
   · 구 agent: ?since=<시각>       → 예전 그대로 `> ?1`. 대신 잘린 페이지면 **마지막 시각 묶음의
     나머지를 꼬리로 더 붙여** 그 시각을 끝까지 채운 뒤 next 로 준다(페이지가 MAX_ROWS 보다 조금
     길어질 수 있다). 그러면 구 agent 의 다음 요청 `> next` 가 빠뜨릴 줄이 없다.
   ?3 은 since 모드에서 SINCE_ONLY_ID(정수 최댓값)로 넣는다 — 어떤 id 도 그보다 크지 않아 둘째 조건이
   언제나 거짓이 되고, 질의가 예전 `> ?1` 과 같아진다. */
const SINCE_ONLY_ID = Number.MAX_SAFE_INTEGER;
const ATT_SELECT = (notice, tail = false) => `
  SELECT a.id           AS id,
         e.member_no    AS member_no,
         e.class_id      AS class_id,
         c.name         AS class_name,
         a.round_no     AS round_no,
         a.session_date AS session_date,
         a.status       AS status,
         a.recorded_at  AS recorded_at,
         ${notice ? "CASE WHEN an.id IS NULL THEN '' ELSE '제출' END" : "''"} AS notice
    FROM attendance a
    JOIN enrollments e ON e.id = a.enrollment_id
    JOIN classes     c ON c.id = e.class_id${notice ? `
    LEFT JOIN absence_notices an
           ON an.class_id = e.class_id
          AND an.member_no = e.member_no
          AND an.session_date = a.session_date` : ""}
   WHERE ${tail ? "a.recorded_at = ?1 AND a.id > ?3" : "a.recorded_at > ?1 OR (a.recorded_at = ?1 AND a.id > ?3)"}
   ORDER BY a.recorded_at, a.id
   LIMIT ?2
`;
const SQL_WITH_NOTICE = ATT_SELECT(true);
const SQL_NO_NOTICE = ATT_SELECT(false);
const SQL_WITH_NOTICE_TAIL = ATT_SELECT(true, true);
const SQL_NO_NOTICE_TAIL = ATT_SELECT(false, true);

const IV_SELECT = (tail = false) => `
  SELECT i.id           AS id,
         i.member_no    AS member_no,
         i.class_id     AS class_id,
         c.name         AS class_name,
         i.session_date AS session_date,
         i.action       AS action,
         i.recorded_at  AS recorded_at,
         i.updated_at   AS updated_at,
         i.deleted_at   AS deleted_at
    FROM absence_interventions i
    JOIN classes c ON c.id = i.class_id
   WHERE ${tail ? "i.updated_at = ?1 AND i.id > ?3" : "i.updated_at > ?1 OR (i.updated_at = ?1 AND i.id > ?3)"}
   ORDER BY i.updated_at, i.id
   LIMIT ?2
`;

const SQL_INTERVENTIONS = IV_SELECT(false);
const SQL_INTERVENTIONS_TAIL = IV_SELECT(true);
/* 구 agent 페이지의 꼬리 묶음 상한 — 한 시각에 이보다 많으면 더 붙이지 않는다(사실상 일어나지 않는다). */
const MAX_TAIL = 50000;

/* ★ S2(2026-10-13) — 지난 날짜 출결 **삭제**를 담당자 PC 로 전하는 스냅숏.
   출결 지우기는 하드 DELETE 라(attendance.js) 위 델타 커서로는 "사라졌다" 를 전할 길이 없다.
   그래서 창(session_date 기준) 안에 **지금 살아 있는** (날짜, 수업명, 회원번호, 수업ID) 를 통째로 준다.
   ★ 수업ID 가 판정의 기준이다 — 수업명은 UNIQUE 가 아니다. 이름만 보면 지워진 수업 c1 "노래교실" 의
     PC 사본(서버에서는 출결까지 이미 하드 DELETE 돼 그 사본이 유일하다)을 같은 이름의 c2 를 근거로 지운다.
   agent 는 자기 출결_실명.csv 의 창 안 줄 중 여기 없는 것을 지운다(agent/src/sync.mjs).
   ★ 가명뿐이다 — 이름·전화는 한 글자도 없다(이 파일 머리말의 원칙). 스키마 변경도 없다. */
const SQL_ATT_KEYS = `
  SELECT DISTINCT a.session_date AS d, c.name AS n, e.member_no AS m, e.class_id AS cid
    FROM attendance a
    JOIN enrollments e ON e.id = a.enrollment_id
    JOIN classes     c ON c.id = e.class_id
   WHERE a.session_date >= ?1 AND a.session_date <= ?2
   LIMIT ?3
`;
const MAX_KEYS = 50000;

/** ?cursor=<ISO시각>|<id> 를 읽는다. 없으면 null, 틀리면 { error }. */
function parseCursor(raw) {
  const t = String(raw || "").trim();
  if (!t) return null;
  const m = /^(.+)\|(\d+)$/.exec(t);
  if (!m || Number.isNaN(Date.parse(m[1]))) return { error: "cursor 는 <ISO-8601 시각>|<숫자> 형식이어야 합니다." };
  return { at: new Date(m[1]).toISOString(), id: Number(m[2]) };
}

/** since/cursor 를 읽어 질의 인자로. 돌려주는 mode 는 "cursor" | "since". */
function readPosition(c) {
  const cur = parseCursor(c.req.query("cursor"));
  if (cur && cur.error) return { error: cur.error };
  if (cur) return { mode: "cursor", since: cur.at, afterId: cur.id };
  const raw = (c.req.query("since") || "").trim();
  if (raw && Number.isNaN(Date.parse(raw))) {
    return { error: "since 는 ISO-8601 시각이어야 합니다(예: 2026-09-01T00:00:00Z)." };
  }
  /* 받은 값을 그대로 쓰지 않고 ISO 로 다시 찍는다 — 저장된 시각과 같은 표기여야
     문자열 비교가 어긋나지 않는다(로컬 시간대 표기로 보내와도 UTC 로 맞춰진다). */
  return { mode: "since", since: raw ? new Date(raw).toISOString() : defaultSince(), afterId: SINCE_ONLY_ID };
}

/**
 * 한 페이지를 읽고 이어받기 값을 만든다. run(sql 종류, since, limit, afterId) 는 행 배열을 준다.
 * rows 는 커서 시각 칸(atOf) 오름차순·id 오름차순이다.
 * since 모드(구 agent)로 잘린 페이지는 마지막 시각 묶음의 나머지를 꼬리로 붙인다(위 SQL 주석).
 */
async function readPage(run, pos, atOf) {
  let rows = await run("page", pos.since, MAX_ROWS, pos.afterId);
  const truncated = rows.length >= MAX_ROWS;
  if (truncated && pos.mode === "since") {
    const last = rows[rows.length - 1];
    const tail = await run("tail", atOf(last), MAX_TAIL, last.id);
    rows = rows.concat(tail);
  }
  const last = rows[rows.length - 1];
  return {
    rows,
    truncated,
    next: last ? atOf(last) : pos.since,
    nextCursor: last ? `${atOf(last)}|${last.id}` : (pos.mode === "cursor" ? `${pos.since}|${pos.afterId}` : null),
  };
}

export function registerExportRoutes(app) {
  /* 발급·폐기(관리자)는 같은 기능의 앞뒤라 여기서 함께 등록한다 — index.js 가 한 줄만
     추가하면 "키를 만들고 그 키로 받아 간다"가 통째로 켜진다. */
  registerSyncKeyRoutes(app);

  // PC 최초 연결에서 주소와 키의 기관을 대조한다. 신원은 키에서만 결정한다.
  app.get("/api/export/connection", async (c) => {
    const k = await requireSyncKey(c.env, c.req.raw);
    if (!k.ok) return c.json({ ok: false, error: k.error }, k.status);
    const d = dbFor(c.env, k);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, slug: k.slug });
  });

  app.get("/api/export/attendance", async (c) => {
    const k = await requireSyncKey(c.env, c.req.raw);
    if (!k.ok) return c.json({ ok: false, error: k.error }, k.status);
    /* 기관은 키에서만 나온다 — 쿼리스트링에도 헤더에도 기관을 받지 않는다.
       바인딩이 없으면 여기서 503 이다. 기본 DB 로 조용히 떨어지지 않는다(db.js). */
    const d = dbFor(c.env, k);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    const db = d.db;

    const pos = readPosition(c);
    if (pos.error) return c.json({ ok: false, error: pos.error }, 400);
    const since = pos.since;

    /* 결석계 조인이 실패하면(이행 전 DB) 결석계 없이 다시 — 한 번 실패한 뒤로는 그 판으로 고정한다. */
    let withNotice = true;
    const run = async (kind, at, limit, afterId) => {
      if (withNotice) {
        try { return await db.all(kind === "tail" ? SQL_WITH_NOTICE_TAIL : SQL_WITH_NOTICE, at, limit, afterId); }
        catch (e) {
          console.error("출결 내보내기 — absence_notices 조인 실패, 결석계 없이 재시도:", e.message);
          withNotice = false;
        }
      }
      return db.all(kind === "tail" ? SQL_NO_NOTICE_TAIL : SQL_NO_NOTICE, at, limit, afterId);
    };
    let page;
    try {
      page = await readPage(run, pos, (r) => r.recorded_at || "");
    } catch (e2) {
      console.error("출결 내보내기 실패:", e2.message);
      return c.json({ ok: false, error: "출결을 읽지 못했습니다. 담당자에게 알려 주십시오." }, 500);
    }

    const rows = page.rows.map((r) => ({
      회원번호: r.member_no,
      수업ID: r.class_id,
      수업명: r.class_name,
      회차: r.round_no,
      날짜: r.session_date || "",
      상태: r.status || "",
      결석계: r.notice || "",
      기록시각: r.recorded_at || "",
    }));

    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true,
      rows,
      /* 아래 값은 프로그램이 이어받기 위한 것이다. truncated 가 true 면 다음 요청을 보낸다 —
         새 agent 는 nextCursor 를 ?cursor= 로, 구 agent 는 next 를 ?since= 로. 사람 정보는 아니다. */
      since,
      truncated: page.truncated,
      next: page.next,
      nextCursor: page.nextCursor,
    });
  });

  /* S2 — 창 안에 지금 살아 있는 출결 키. agent 가 지난 날짜 삭제를 알아채는 근거다(위 SQL 주석).
     ?from=YYYY-MM-DD(없으면 60일 전) · to 는 언제나 오늘(KST). 너무 많으면 truncated 로 알리고,
     agent 는 그때 지우기 판단을 **하지 않는다**(일부만 보고 지우면 멀쩡한 줄을 지운다). */
  app.get("/api/export/attendance-keys", async (c) => {
    const k = await requireSyncKey(c.env, c.req.raw);
    if (!k.ok) return c.json({ ok: false, error: k.error }, k.status);
    const d = dbFor(c.env, k);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    const db = d.db;

    const kstToday = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    const rawFrom = (c.req.query("from") || "").trim();
    if (rawFrom && !/^\d{4}-\d{2}-\d{2}$/.test(rawFrom)) {
      return c.json({ ok: false, error: "from 은 YYYY-MM-DD 여야 합니다." }, 400);
    }
    const from = rawFrom || new Date(Date.now() + 9 * 3600e3 - DEFAULT_WINDOW_DAYS * 86400e3).toISOString().slice(0, 10);

    let keys, classes;
    try {
      keys = await db.all(SQL_ATT_KEYS, from, kstToday, MAX_KEYS + 1);
      classes = await db.all("SELECT id, name FROM classes");
    } catch (e) {
      console.error("출결 키 내보내기 실패:", e.message);
      return c.json({ ok: false, error: "출결 목록을 읽지 못했습니다." }, 500);
    }
    const truncated = keys.length > MAX_KEYS;
    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true, from, to: kstToday, truncated,
      /* 지금 있는 수업명 — agent 는 **이 이름의 줄만** 지우기 대상으로 본다. 이름이 바뀌었거나
         지워진 수업의 옛 줄은 비교할 근거가 없으니 건드리지 않는다. */
      classes: [...new Set((classes || []).map((r) => r.name))],
      /* 지금 있는 수업ID — agent 는 **이 수업ID 의 줄만** 지우기 대상으로 본다. */
      classIds: (classes || []).map((r) => r.id),
      keys: truncated ? [] : keys.map((r) => [r.d, r.n, r.m, r.cid]),
    });
  });

  app.get("/api/export/interventions", async (c) => {
    const k = await requireSyncKey(c.env, c.req.raw);
    if (!k.ok) return c.json({ ok: false, error: k.error }, k.status);
    const d = dbFor(c.env, k);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    const db = d.db;

    /* since/cursor 처리는 위 출결 라우트와 **문자 그대로 같은 코드 경로**다(readPosition).
       둘이 갈리면 한쪽만 시간대 버그를 갖게 된다. */
    const pos = readPosition(c);
    if (pos.error) return c.json({ ok: false, error: pos.error }, 400);
    const since = pos.since;

    /* ★ PC 원본(2026-10-13) — data_mode='pc' 기관은 개입 기록이 서버에 없다(설계안 §6-3 e). 옛 agent 가 아직
       이 라우트를 부르면 빈 응답을 준다(모양은 그대로). server·pc-migrating 은 예전 그대로. */
    const dm = await readModeOr503(c.env, d.instId);
    if (!dm.ok) return c.json({ ok: false, error: dm.error, code: dm.code }, dm.status);
    if (dm.mode === "pc") {
      c.header("Cache-Control", "no-store");
      return c.json({ ok: true, rows: [], since, truncated: false, next: null, nextCursor: null });
    }

    /* 커서 칸은 수정시각(updated_at)이다 — 기록시각을 넣으면 취소된 줄을 건너뛰거나 같은 줄을
       무한히 다시 받는다. */
    let page;
    try {
      page = await readPage(
        (kind, at, limit, afterId) => db.all(kind === "tail" ? SQL_INTERVENTIONS_TAIL : SQL_INTERVENTIONS, at, limit, afterId),
        pos, (r) => r.updated_at || "");
    } catch (e) {
      console.error("개입 기록 내보내기 실패:", e.message);
      return c.json({
        ok: false,
        error: "개입 기록을 읽지 못했습니다. 서버 이행(absence_interventions)이 끝났는지 확인해 주십시오.",
      }, 500);
    }

    const rows = page.rows.map((r) => ({
      개입ID: r.id,
      회원번호: r.member_no,
      수업ID: r.class_id,
      수업명: r.class_name,
      결석일: r.session_date,
      조치: r.action,
      기록시각: r.recorded_at || "",
      수정시각: r.updated_at || "",
      삭제: r.deleted_at ? "Y" : "",
    }));

    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true,
      rows,
      since,
      truncated: page.truncated,
      next: page.next,
      nextCursor: page.nextCursor,
    });
  });

  app.post("/api/sync/heartbeat", async (c) => {
    const k = await requireSyncKey(c.env, c.req.raw);
    if (!k.ok) return c.json({ ok: false, error: k.error }, k.status);
    const d = dbFor(c.env, k);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    const db = d.db;

    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "JSON 본문을 읽을 수 없습니다." }, 400);
    }

    /* at 은 담당자 PC 시계라 틀어져 있을 수 있다. 형식이 이상하면 서버 시각으로 대신한다 —
       "언제 마지막으로 돌았나"가 미래나 1970년으로 보이는 편이 더 헷갈린다. */
    const atRaw = String(body?.at || "");
    const at = atRaw && !Number.isNaN(Date.parse(atRaw))
      ? new Date(atRaw).toISOString()
      : new Date().toISOString();
    const rows = Number.isFinite(Number(body?.rows)) ? Math.trunc(Number(body.rows)) : 0;
    const error = body?.error ? String(body.error).slice(0, 500) : "";

    const au = body?.자동발송;
    const autoPatch = au && typeof au === "object" ? {
      auto_on: au.사용 ? 1 : 0,
      local_stop: au.로컬정지 ? 1 : 0,
      last_at: au.마지막점검 && !Number.isNaN(Date.parse(au.마지막점검))
        ? new Date(au.마지막점검).toISOString() : at,
      sent_today: Number.isFinite(Number(au.오늘보낸수)) ? Math.trunc(Number(au.오늘보낸수)) : 0,
      /* ★ 2026-10-29 — 미발송 건수(오늘·어제·확인불가)는 스키마를 바꾸지 않고 reason 꼬리표로 담는다(auto-missed.js). */
      reason: composeReason(maskDigits(String(au.이유 || "")), parseMissedCounts(au), 200),
    } : null;

    try {
      /* 한 행짜리 표다(id = 1). DB 자체가 기관 하나이므로 "이 기관의 마지막 동기화" 가
         곧 "이 DB 의 한 줄" 이다 — 기관을 구분하는 컬럼이 필요 없다. */
      await db.run(`
        INSERT INTO sync_status (id, last_at, "rows", error, updated_at) VALUES (1, ?1, ?2, ?3, ${NOW})
        ON CONFLICT(id) DO UPDATE SET
          last_at = excluded.last_at,
          "rows" = excluded."rows",
          error = excluded.error,
          updated_at = excluded.updated_at
      `, at, rows, error);
    } catch (e) {
      console.error("sync_status 기록 실패:", e.message);
      return c.json({ ok: false, error: "동기화 상태를 기록하지 못했습니다." }, 500);
    }

    if (autoPatch) {
      try {
        await db.run(`
          INSERT INTO auto_status (id, auto_on, local_stop, last_at, sent_today, reason, updated_at)
          VALUES (1, ?1, ?2, ?3, ?4, ?5, ${NOW})
          ON CONFLICT(id) DO UPDATE SET
            auto_on = excluded.auto_on, local_stop = excluded.local_stop,
            last_at = excluded.last_at, sent_today = excluded.sent_today,
            reason = excluded.reason, updated_at = excluded.updated_at
        `, autoPatch.auto_on, autoPatch.local_stop, autoPatch.last_at, autoPatch.sent_today, autoPatch.reason);
      } catch (e) {
        /* 표가 없는 배포(이행 전)에서도 하트비트는 성공해야 한다 — 동기화가 살아 있다는
           것이 이 라우트의 본론이고, 장치 상태는 곁가지다. */
        console.error("auto_status 기록 실패(무시):", e.message);
      }
    }

    try {
      const cutoff = new Date(Date.now() - 30 * 86400e3).toISOString();
      await db.run("DELETE FROM absence_interventions WHERE deleted_at IS NOT NULL AND deleted_at < ?1", cutoff);
    } catch (e) {
      console.error("개입 기록 정리 실패(무시):", e.message);
    }

    c.header("Cache-Control", "no-store");
    return c.json({ ok: true });
  });
}
