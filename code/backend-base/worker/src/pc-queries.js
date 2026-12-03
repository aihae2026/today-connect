// ═══════════════════════════════════════════════════════════════════════════
// PC 원본 전환 — **읽기 쪽** 도우미. 라우트(pcsync.js)와 쓰기 함수(catalog.js)가 함께 쓴다.
//   · 행 해시(이관·부트스트랩 대조)          hashRows / sha256Hex
//   · 수업 종료 이관 스냅숏(§2-8)            classSnapshot
//   · 부트스트랩 부분 읽기(§4-1, C-8)        bootstrapPart
//   · 조회 대행(§6-3, C-4)                   askPc
//
// ★ 이름은 여기서만 열린다(openName) — 이관·부트스트랩·inbox 응답은 동기화 키 + 설치 식별자를 통과한
//   원본 PC 에게만 간다. 열린 건수만 감사(control_audit)에 남기고 이름 자체는 어디에도 찍지 않는다.
// ★ 모든 SQL 은 바인딩이다. 기관 D1 은 호출자가 dbFor() 로 고른 래퍼(db)만 받는다.
//
// 해시 규칙(PC 가 같은 값을 계산할 수 있어야 한다 — sync-client 담당이 그대로 구현한다):
//   hash = SHA-256( part1Rows.map(JSON.stringify).join("\n") + "\n" + part2Rows… )  — 부분 순서·행 순서·칸 순서는
//   아래 각 함수가 돌려주는 그대로(JSON.stringify 의 키 순서 = 객체 생성 순서). 빈 부분은 빈 문자열.
//   이관: enrollments → attendance → notices. 부트스트랩: 부분마다 따로(hashes[part]).
// ═══════════════════════════════════════════════════════════════════════════
import { openName } from "./namebox.js";
import { querySeqStmt, NOW } from "./pc-outbox.js";

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const rowsText = (rows) => rows.map((r) => JSON.stringify(r)).join("\n");
export const hashRows = (rows) => sha256Hex(rowsText(rows));

/* 페이지 크기 — 설계안 5,000. 시험은 경계를 작게 재현한다(export.js 와 같은 관용구). */
export const pageSize = () => Number(globalThis.__TC_PC_PAGE_ROWS__) || 5000;

/** 이름 봉투를 연 등록 행. 여는 건수를 세어 돌려준다(감사용). */
async function openRows(env, instId, rows) {
  let opened = 0, broken = 0;
  const out = [];
  for (const r of rows) {
    const o = await openName(env, r.name, instId, r.member_no);
    opened++;
    if (o.broken) broken++;
    out.push({ ...r, name: o.name, nameBroken: o.broken });
  }
  return { rows: out, opened, broken };
}

/* ── 수업 종료 이관 스냅숏 ───────────────────────────────────────────────── */

/**
 * 한 수업의 등록(이름 열어서)·출결 전체·결석계. counts 와 hash 를 함께 돌려준다.
 * 요청 시점(class.end 사건)·GET handover·ack 세 곳이 **같은 함수**로 계산해야 대조가 성립한다.
 */
export async function classSnapshot(env, db, instId, classId) {
  const enrRaw = await db.all(`
    SELECT e.member_no, m.name, e.status
      FROM enrollments e JOIN members m ON m.member_no = e.member_no
     WHERE e.class_id = ?1 ORDER BY e.member_no
  `, classId);
  const opened = await openRows(env, instId, enrRaw);
  const enrollments = opened.rows.map((r) => {
    const row = { memberNo: r.member_no, name: r.name, status: r.status };
    if (r.nameBroken) row.nameBroken = true;
    return row;
  });
  const attendance = (await db.all(`
    SELECT e.member_no, a.round_no, a.session_date, a.status, a.recorded_at, a.recorded_by
      FROM attendance a JOIN enrollments e ON e.id = a.enrollment_id
     WHERE e.class_id = ?1 ORDER BY e.member_no, a.round_no, a.id
  `, classId)).map((r) => ({
    memberNo: r.member_no, roundNo: r.round_no, sessionDate: r.session_date, status: r.status,
    recordedAt: r.recorded_at, recordedBy: r.recorded_by,
  }));
  const notices = (await db.all(`
    SELECT member_no, session_date, submitted_at, method FROM absence_notices
     WHERE class_id = ?1 ORDER BY member_no, session_date
  `, classId)).map((r) => ({ memberNo: r.member_no, sessionDate: r.session_date, submittedAt: r.submitted_at, method: r.method }));

  const parts = { enrollments, attendance, notices };
  const counts = { attendance: attendance.length, enrollments: enrollments.length, notices: notices.length };
  const hash = await sha256Hex([enrollments, attendance, notices].map(rowsText).join("\n"));
  return { counts, hash, parts, opened: opened.opened, broken: opened.broken };
}

export const HANDOVER_PARTS = ["enrollments", "attendance", "notices"];

/* ── 부트스트랩 부분 읽기 ─────────────────────────────────────────────────── */

export const BOOTSTRAP_PARTS = ["classes", "terms", "members", "enrollments", "attendance", "notices", "interventions", "analysisContext"];

/** 표가 없는 배포(이행 전)면 빈 배열 — 부트스트랩이 통째로 죽지 않게 한다. */
async function tryAll(db, sql, ...binds) {
  try { return await db.all(sql, ...binds); } catch { return []; }
}

/**
 * 부트스트랩 한 부분 **전체**(페이지는 라우트가 자른다 — 해시는 전체 기준이어야 한다).
 * 돌려주는 행 모양이 곧 해시 입력이다. 칸을 더하거나 순서를 바꾸면 PC 쪽 해시도 같이 바꿔야 한다.
 */
export async function bootstrapPart(env, db, instId, part) {
  let rows = [], opened = 0, broken = 0;
  switch (part) {
    case "classes":
      rows = (await db.all(`SELECT id, name, term, day, recurrence, anchor_date, time, start_time, end_time, place, tch, mgr, cap, enr, wait, updated_at
                              FROM classes ORDER BY id`)).map((r) => ({
        id: r.id, name: r.name, term: r.term, day: r.day, recurrence: r.recurrence, anchorDate: r.anchor_date, time: r.time,
        startTime: r.start_time, endTime: r.end_time, place: r.place, tch: r.tch, mgr: r.mgr, cap: r.cap, enr: r.enr, wait: r.wait, rowVersion: r.updated_at,
      }));
      break;
    case "terms": {
      const terms = await tryAll(db, "SELECT id, name, start_date, end_date, sort FROM terms ORDER BY sort, id");
      const classTerms = await tryAll(db, "SELECT class_id, start_date, end_date FROM class_terms ORDER BY class_id");
      const breaks = await tryAll(db, "SELECT id, scope, owner_id, name, start_date, end_date, sort FROM term_breaks ORDER BY scope, owner_id, sort, id");
      rows = [{
        terms: terms.map((t) => ({ id: t.id, name: t.name, start: t.start_date, end: t.end_date, sort: t.sort })),
        classTerms: classTerms.map((o) => ({ classId: o.class_id, start: o.start_date, end: o.end_date })),
        /* id = D1 term_breaks.id(INTEGER) — pc-store 가 D1 모양 그대로 둔다(2026-10-14). terms.put 사건(pc-outbox.js TERMS_EVENT_SQL)과 같은 칸·순서. */
        breaks: breaks.map((b) => ({ id: b.id, scope: b.scope, ownerId: b.owner_id, name: b.name, start: b.start_date, end: b.end_date, sort: b.sort })),
      }];
      break;
    }
    case "members": {
      const o = await openRows(env, instId, await db.all("SELECT member_no, name FROM members ORDER BY member_no"));
      opened = o.opened; broken = o.broken;
      rows = o.rows.map((r) => { const row = { memberNo: r.member_no, name: r.name }; if (r.nameBroken) row.nameBroken = true; return row; });
      break;
    }
    case "enrollments":
      rows = (await db.all("SELECT class_id, member_no, status FROM enrollments ORDER BY class_id, member_no"))
        .map((r) => ({ classId: r.class_id, memberNo: r.member_no, status: r.status }));
      break;
    case "attendance":
      rows = (await db.all(`
        SELECT e.class_id, e.member_no, a.round_no, a.session_date, a.status, a.recorded_at, a.recorded_by
          FROM attendance a JOIN enrollments e ON e.id = a.enrollment_id
         ORDER BY e.class_id, e.member_no, a.round_no, a.id`)).map((r) => ({
        classId: r.class_id, memberNo: r.member_no, roundNo: r.round_no, sessionDate: r.session_date, status: r.status,
        recordedAt: r.recorded_at, recordedBy: r.recorded_by,
      }));
      break;
    case "notices":
      rows = (await db.all("SELECT class_id, member_no, session_date, submitted_at, method FROM absence_notices ORDER BY class_id, member_no, session_date"))
        .map((r) => ({ classId: r.class_id, memberNo: r.member_no, sessionDate: r.session_date, submittedAt: r.submitted_at, method: r.method }));
      break;
    case "interventions":
      /* 서버 개입 기록의 **마지막 반출**(§4-1 ③). 취소분(deleted_at)도 함께 — PC 가 묘비로 보존한다. */
      rows = (await tryAll(db, `SELECT id, class_id, member_no, session_date, action, reasons, recorded_by, recorded_at, deleted_at
                                  FROM absence_interventions ORDER BY id`)).map((r) => ({
        id: String(r.id), classId: r.class_id, memberNo: r.member_no, sessionDate: r.session_date, action: r.action,
        reasons: r.reasons ? String(r.reasons).split(",") : [], recordedBy: r.recorded_by, recordedAt: r.recorded_at, deletedAt: r.deleted_at,
      }));
      break;
    case "analysisContext": {
      const windows = await tryAll(db, "SELECT * FROM connection_schedule_windows");
      const expected = await tryAll(db, "SELECT * FROM connection_expected_sessions");
      rows = [{ scheduleWindows: windows, expectedSessions: expected }];
      break;
    }
    default:
      return null;
  }
  return { rows, opened, broken };
}

/* ── 조회 대행 ────────────────────────────────────────────────────────────── */

export const QUERY_TTL_MS = 60_000;
/** 웹이 PC 답을 기다리는 상한(설계안 ≤5초). 시험은 globalThis 로 줄인다. */
export const queryWaitMs = () => Number(globalThis.__TC_PC_QUERY_WAIT_MS__) || 5000;
export const queryTickMs = () => Number(globalThis.__TC_PC_QUERY_TICK_MS__) || 250;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 60초 지난 조회(답을 받았든 못 받았든)를 치운다. 웹이 답을 가져가면 그 행은 즉시 지운다. */
export function expiredQueriesStmt(db) {
  const cutoff = new Date(Date.now() - QUERY_TTL_MS).toISOString();
  return db.stmt("DELETE FROM pc_queries WHERE created_at < ?1", cutoff);
}

/**
 * 웹 → PC 조회 한 건. pc_queries 에 넣고(롱폴을 깨우고) 답을 최대 wait 까지 기다린다.
 * @returns {{ replied:boolean, items:any[] }}
 */
export async function askPc(db, kind, params) {
  const id = crypto.randomUUID();
  await db.batch([
    expiredQueriesStmt(db),
    db.stmt("INSERT INTO pc_queries (id, kind, params) VALUES (?1, ?2, ?3)", id, kind, JSON.stringify(params)),
    querySeqStmt(db),
  ]);
  const deadline = Date.now() + queryWaitMs();
  const tick = queryTickMs();
  for (;;) {
    const row = await db.one("SELECT reply FROM pc_queries WHERE id = ?1 AND reply IS NOT NULL", id);
    if (row) {
      await db.run("DELETE FROM pc_queries WHERE id = ?1", id);
      let payload = {};
      try { payload = JSON.parse(row.reply) || {}; } catch { payload = {}; }
      return { replied: true, items: Array.isArray(payload.items) ? payload.items : [] };
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(tick, Math.max(1, deadline - Date.now())));
  }
  /* 답이 없으면 행을 남겨 둔다 — PC 가 늦게라도 답할 수 있고, 60초 뒤 다음 조회가 치운다. */
  return { replied: false, items: [] };
}

/**
 * PC 에 내려보낼 미답 조회 목록(60초 안). onlyUndelivered 면 아직 한 번도 inbox 로 나가지 않은 것만(롱폴 깨우기 조건).
 * 응답에는 전달됐지만 미답인 것도 다시 싣는다(응답 유실 대비) — PC 는 id 로 중복을 거른다.
 */
export async function pendingQueries(db, { onlyUndelivered = false } = {}) {
  const cutoff = new Date(Date.now() - QUERY_TTL_MS).toISOString();
  const rows = await db.all(
    `SELECT id, kind, params FROM pc_queries WHERE reply IS NULL AND created_at >= ?1${onlyUndelivered ? " AND delivered_at IS NULL" : ""} ORDER BY created_at`, cutoff);
  return rows.map((r) => {
    let params = {};
    try { params = JSON.parse(r.params) || {}; } catch { params = {}; }
    return { id: r.id, kind: r.kind, params };
  });
}

/** 전달 표시 — 같은 조회로 다음 롱폴이 또 즉시 깨지 않게 한다. */
export async function markDelivered(db, ids) {
  if (!ids.length) return;
  await db.run(`UPDATE pc_queries SET delivered_at = ${NOW} WHERE id IN (${ids.map((_, i) => `?${i + 1}`).join(",")})`, ...ids);
}

export { NOW };
