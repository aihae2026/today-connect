// ═══════════════════════════════════════════════════════════════════════════
// PC 받은편지함(트랜잭셔널 아웃박스) — 서버 → PC 로 갈 사건을 **쓰기와 같은 batch 에** 적는다.
//   계약: docs/pc-original-design-appendix.md 부록 C-1
//
// 원칙
//   · 사건 한 줄은 본 데이터 쓰기와 **같은 db.batch** 에 들어간다. batch 가 실패하면 둘 다 안 남고,
//     성공하면 둘 다 남는다. "데이터는 바뀌었는데 PC 는 모른다" 가 생길 수 없다.
//   · data_mode='server' 면 **아무것도 안 한다** — 돌려주는 준비질의가 0개다. 그래서 server 모드 기관의
//     쓰기 라우트는 바이트 단위로 예전과 같은 batch 를 보낸다.
//   · 받은편지함 표는 기관 D1 안에 있다. 그 D1 은 호출자가 dbFor() 로 고른 것이고 여기서는 그 래퍼(db)만 받는다.
//
// 사용(쓰기 라우트 한 줄):
//   const pc = await pcEmit(env, { instId, db }, stmts, [{ kind, key, payload }], { classIds:[…] });
//   if (!pc.ok) return c.json({ ok:false, error:pc.error, code:pc.code }, pc.status);
//   await db.batch(stmts);
//
// payload 는 ① 객체(그대로 JSON 으로 저장) 또는 ② { fromSql, binds } — "payload" 한 칸을 돌려주는
// SELECT. ②는 **쓴 뒤의 실제 행**에서 사건을 만들 때 쓴다(출결의 recorded_at·row_version 처럼 SQL 이
// 정하는 값). SELECT 가 0행이면 사건도 0개다 — S3 조건부 쓰기가 경합에 져서 안 써졌으면 사건도 안 남는다.
// ═══════════════════════════════════════════════════════════════════════════
import { dataModeFor, isPcMode } from "./tenant.js";

export const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/* ack 즉시 지우는 종류(서버 무보관 — Q3). 나머지는 ack 뒤 14일 보관(PC 고장 복구용). */
const IMMEDIATE_KINDS = new Set(["intervention.record", "intervention.delete", "action.record"]);
export const purgePolicyOf = (kind) => (IMMEDIATE_KINDS.has(kind) || String(kind).startsWith("action.") ? "immediate" : "keep14");

export const KEEP_DAYS = 14;

/** 하루 PC 요청 상한(기관별 · UTC 날짜). 설계안 §2-9: 20,000. 시험은 env.PC_DAILY_LIMIT 로 줄인다. */
export const dailyLimitOf = (env) => {
  const n = Number(env?.PC_DAILY_LIMIT);
  return Number.isInteger(n) && n > 0 ? n : 20000;
};

export const newOpId = () => crypto.randomUUID();

/**
 * 사건 준비질의를 만든다(모드는 보지 않는다 — 호출자가 이미 pc 모드임을 확인한 뒤 부른다).
 * 돌려주는 배열을 **호출자의 stmts 뒤에** 그대로 붙인다. 마지막 한 줄이 head_seq 갱신이다.
 */
export function outboxStmts(db, events, origin = "web") {
  const out = [];
  for (const ev of events) {
    const kind = String(ev.kind || "");
    const key = String(ev.key ?? "");
    if (!kind || !key) throw new Error("outbox 사건에 kind/key 가 없습니다: " + kind + "/" + key);
    const opId = ev.opId || newOpId();
    const purge = purgePolicyOf(kind);
    if (ev.payload && typeof ev.payload === "object" && typeof ev.payload.fromSql === "string") {
      const binds = Array.isArray(ev.payload.binds) ? ev.payload.binds : [];
      /* 호출자의 ?N 번호를 그대로 살리려고 사건 상수는 **뒤 번호**로 붙인다. */
      const b = binds.length;
      out.push(db.stmt(
        `INSERT INTO pc_outbox (op_id, kind, key, payload, origin, purge_policy)
         SELECT ?${b + 1}, ?${b + 2}, ?${b + 3}, payload, ?${b + 4}, ?${b + 5} FROM (${ev.payload.fromSql})`,
        ...binds, opId, kind, key, origin, purge));
    } else {
      out.push(db.stmt(
        "INSERT INTO pc_outbox (op_id, kind, key, payload, origin, purge_policy) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        opId, kind, key, JSON.stringify(ev.payload ?? {}), origin, purge));
    }
  }
  if (out.length) out.push(headSeqStmt(db));
  return out;
}

/** head_seq = 지금까지 넣은 가장 큰 seq. 행이 없으면 만든다(이행 직후·시험용 DB). */
export function headSeqStmt(db) {
  return db.stmt(`
    INSERT INTO pc_sync_state (id, head_seq)
    VALUES (1, (SELECT COALESCE(MAX(seq), 0) FROM pc_outbox))
    ON CONFLICT(id) DO UPDATE SET head_seq = MAX(pc_sync_state.head_seq, excluded.head_seq)
  `);
}

/** 조회 대행 한 건이 들어왔다 — 롱폴을 깨우는 카운터. */
export function querySeqStmt(db) {
  return db.stmt(`
    INSERT INTO pc_sync_state (id, query_seq) VALUES (1, 1)
    ON CONFLICT(id) DO UPDATE SET query_seq = pc_sync_state.query_seq + 1
  `);
}

/**
 * 쓰기 라우트용 한 줄. 모드를 읽고, pc 모드면 ① 종료 대기 수업(class_handover) 가드 ② 사건 준비질의를
 * stmts 에 붙인다. server 모드면 stmts 를 건드리지 않고 { ok:true, mode:'server' } 를 돌려준다.
 *
 * @param d        { instId, db }  — dbFor() 의 결과
 * @param stmts    호출자의 batch 배열(뒤에 붙인다)
 * @param events   [{ kind, key, payload, opId? }]
 * @param opts     { origin:'web'|'pc', classIds:[…] } — classIds 가 종료 대기 중이면 409 CLASS_ENDING
 */
export const CONTROL_DOWN = { ok: false, status: 503, code: "CONTROL_DOWN",
  error: "기관 모드를 확인하지 못해 저장하지 않았습니다(컨트롤 DB 일시 오류). 잠시 뒤 다시 시도하십시오." };
export async function readModeOr503(env, instId) {
  try { return { ok: true, ...(await dataModeFor(env, instId)) }; }
  catch (e) { console.error(e.message); return CONTROL_DOWN; }
}
export async function pcEmit(env, d, stmts, events, opts = {}) {
  const dm = await readModeOr503(env, d.instId);
  if (!dm.ok) return dm;
  const { mode } = dm;
  if (!isPcMode(mode)) return { ok: true, mode };
  const classIds = (opts.classIds || []).map((x) => String(x || "")).filter(Boolean);
  if (classIds.length && !opts.skipHandoverGuard) {
    const ending = await endingClasses(d.db, classIds);
    if (ending.length) return classEnding(ending, mode);
  }
  if (events.length) stmts.push(...outboxStmts(d.db, events, opts.origin || "web"));
  return { ok: true, mode };
}

/** 종료 대기(이관 중)인 수업 — 편집·재삭제는 409 CLASS_ENDING (설계안 §2-8 ①). */
export async function endingClasses(db, classIds) {
  const ids = [...new Set(classIds)];
  if (!ids.length) return [];
  const rows = await db.all(
    `SELECT class_id FROM class_handover WHERE class_id IN (${ids.map((_, i) => `?${i + 1}`).join(",")})`, ...ids);
  return rows.map((r) => r.class_id);
}

export function classEnding(ids, mode) {
  return {
    ok: false, status: 409, code: "CLASS_ENDING", classIds: ids, mode,
    error: "종료 처리 중인 수업입니다(원본 PC 가 출결을 받아 가는 중). 끝난 뒤 다시 시도하거나 [종료 취소] 를 누르십시오.",
  };
}

/**
 * PC 요청 한 번 — 기관별 하루 요청 수를 세고 last_seen_at 을 찍는다. 한 문장(UPDATE)으로 끝낸다.
 * 상한을 넘으면 { ok:false, status:429 }. 날짜는 UTC(Cloudflare 무료 한도의 리셋 기준).
 */
export async function countPcRequest(env, db) {
  const day = new Date().toISOString().slice(0, 10);
  await db.run(`
    INSERT INTO pc_sync_state (id, req_day, req_count, last_seen_at) VALUES (1, ?1, 1, ${NOW})
    ON CONFLICT(id) DO UPDATE SET
      req_count = CASE WHEN pc_sync_state.req_day = ?1 THEN pc_sync_state.req_count + 1 ELSE 1 END,
      req_day = ?1, last_seen_at = ${NOW}
  `, day);
  const st = await db.one("SELECT req_count FROM pc_sync_state WHERE id = 1");
  const count = Number(st?.req_count || 0);
  const limit = dailyLimitOf(env);
  if (count > limit) {
    return { ok: false, status: 429, code: "PC_RATE", retryAfter: 60, count, limit,
             error: `오늘 이 기관의 PC 요청이 상한(${limit})을 넘었습니다. 잠시 뒤 다시 시도하십시오.` };
  }
  return { ok: true, count, limit };
}

/** 받은편지함 정리 — ack 가 부른다. immediate 는 즉시, keep14 는 ack 뒤 14일. */
export function purgeStmts(db, upTo) {
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400e3).toISOString();
  return [
    db.stmt("DELETE FROM pc_outbox WHERE seq <= ?1 AND purge_policy = 'immediate'", upTo),
    db.stmt(`UPDATE pc_outbox SET acked_at = ${NOW} WHERE seq <= ?1 AND acked_at IS NULL`, upTo),
    db.stmt("DELETE FROM pc_outbox WHERE acked_at IS NOT NULL AND acked_at < ?1", cutoff),
  ];
}

/* ── 쓰기 라우트별 사건 만들기 ─────────────────────────────────────────────── */

/**
 * PUT /api/attendance 의 사건. 쓴 뒤의 **실제 행**에서 payload 를 만든다(fromSql) —
 *   · attendance.set   행이 그 상태로 존재할 때만(조건부 쓰기가 경합에 졌으면 사건 없음)
 *   · attendance.clear 행이 없을 때만(조건부 삭제가 경합에 졌으면 사건 없음)
 */
export function attendanceEvents({ classId, sessionDate, roundNo, email, byMemberNo, rows, isClear }) {
  const events = [];
  for (const row of rows) {
    const enrollmentId = byMemberNo.get(row.memberNo);
    if (!enrollmentId) continue;
    const key = `${classId}|${row.memberNo}|${sessionDate}`;
    if (isClear(row.status)) {
      events.push({ kind: "attendance.clear", key, payload: {
        fromSql: `SELECT json_object('roundNo', ?2, 'clearedAt', ${NOW}, 'clearedBy', ?3) AS payload
                   WHERE NOT EXISTS (SELECT 1 FROM attendance WHERE enrollment_id = ?1 AND round_no = ?2 AND session_date = ?4)`,
        binds: [enrollmentId, roundNo, email || "", sessionDate] } });
    } else {
      events.push({ kind: "attendance.set", key, payload: {
        fromSql: `SELECT json_object('roundNo', round_no, 'status', status, 'recordedAt', recorded_at, 'recordedBy', recorded_by,
                                     'rowVersion', row_version) AS payload
                    FROM attendance WHERE enrollment_id = ?1 AND round_no = ?2 AND status = ?3 AND session_date = ?4`,
        binds: [enrollmentId, roundNo, row.status, sessionDate] } });
    }
  }
  return events;
}

/**
 * PUT /api/terms 의 사건 — 쓴 뒤의 **D1 전체 한 벌**(부록 C-1 terms.put: terms·classTerms·breaks).
 * 2026-10-14 — breaks 에 D1 `id`(INTEGER) 를 싣는다(pc-store 가 D1 모양 그대로). id 는 INSERT 뒤에야 정해지므로
 * payload 를 patch 가 아니라 같은 batch 안에서 **쓴 뒤의 표**에서 만든다(fromSql). 행 모양·순서는 pc-queries.js
 * bootstrapPart('terms') 와 같다. 일부만 보낸 저장이어도 사건은 언제나 세 부분 전체다.
 */
export const TERMS_EVENT_SQL = `SELECT json_object(
  'terms', (SELECT json_group_array(json_object('id', id, 'name', name, 'start', start_date, 'end', end_date, 'sort', sort))
              FROM (SELECT id, name, start_date, end_date, sort FROM terms ORDER BY sort, id)),
  'classTerms', (SELECT json_group_array(json_object('classId', class_id, 'start', start_date, 'end', end_date))
                   FROM (SELECT class_id, start_date, end_date FROM class_terms ORDER BY class_id)),
  'breaks', (SELECT json_group_array(json_object('id', id, 'scope', scope, 'ownerId', owner_id, 'name', name, 'start', start_date, 'end', end_date, 'sort', sort))
               FROM (SELECT id, scope, owner_id, name, start_date, end_date, sort FROM term_breaks ORDER BY scope, owner_id, sort, id))
) AS payload`;
export function termsEvent() {
  return { kind: "terms.put", key: "terms", payload: { fromSql: TERMS_EVENT_SQL, binds: [] } };
}
