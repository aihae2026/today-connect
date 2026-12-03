// ═══════════════════════════════════════════════════════════════════════════
// PC 원본 전환 — 학기 경계 **서버 정리** (2026-10-13). 설계안 §3 · §1 · 부록 C-6.
//   계약: docs/pc-original-design-appendix.md
//
//   POST /api/pc/retention/propose   (GET /api/pc/retention/proposal 도 같은 핸들러 — 부록 C-6 의 이름)
//       현재 보관 창 **밖** 행을 묶음(수업 × 월, 수업별 퇴록 등록)으로 세어 건수·해시를 제안한다. 아무것도 지우지 않는다.
//   GET  /api/pc/retention/slice?proposalId=&key=
//       한 묶음의 원문(PC 가 대조 불일치를 메울 때).
//   POST /api/pc/retention/commit { proposalId, hashes:{key:hash}, backupAt }
//       ① 제안 존재·미만료 ② 학기표 해시 동일 ③ 백업이 제안 이후·24시간 안 ④ ack 안 된 사건이 묶음에 없음
//       ⑤ 서버가 **다시 계산한** 건수·해시 = 제안 = PC 가 보낸 것 — 전부 통과해야 **한 batch** 로 지운다. 하나라도 어긋나면 0건.
//
// 보관 창(§3-1) — 어떤 학기 안이면 그 학기 시작일, 방학이면 직전 학기 시작일, 수업별 예외(class_terms)가 있으면 그 시작일.
//   학기가 하나도 없거나 아직 시작한 학기가 없으면 **정리하지 않는다**(409 NO_TERM · Q1).
//
// ★ 데이터 손실 방향이 최우선이다.
//   · 창 조건은 SQL **상수 조각(WINDOW)** 하나로, 제안 SELECT 와 commit DELETE 가 같은 조각을 쓴다. DELETE 는 PC 가 보낸 값이 아니라
//     서버가 지금 계산한 하한(keepFrom·today)만 바인딩한다 — PC 가 무엇을 보내든 창 안 행은 DELETE 의 WHERE 를 통과하지 못한다.
//   · session_date 가 NULL 인 출결은 창을 판정할 수 없으므로 **절대 지우지 않는다**.
//   · 재계산 **이후** 들어오거나 바뀐 행은 절대 지우지 않는다 — DELETE 는 재계산 때 본 묶음별 MAX(id) 로 `id <= ?` 를 묶고, 같은 batch
//     첫머리의 **경비 문장**(guard)이 "id 상한 안 행들의 서버 전용 지문(FP_SQL: id·row_version·값 이어 붙임) = 재계산 직후 지문" 이
//     아니면 PK 충돌을 일으켜 batch 전체를 되돌린다(D1 batch = 트랜잭션). 지문은 서버 안에서만 쓰고 PC 로 가는 해시·응답은 불변.
//   · 종료 요청 중(class_handover) 수업은 이관(§2-8)이 맡는다 — 제안에서 빼고, commit 때 들어 있으면 거절.
//   · ack 안 된 받은편지함 사건이 건드린 묶음은 제안에서 빼고(§3-3 ①), commit 때 생겨 있으면 거절(RETENTION_UNACKED).
//   · 정리는 **삭제 사건을 만들지 않는다**(§2-6 "정리 ≠ 삭제"). pc_outbox 에 한 줄도 넣지 않는다.
//   · 고아 회원 행(members)은 지우지 않는다 — catalog.js 의 번호 발급이 MAX(member_no)+1 이라 지우면 번호가 재사용된다. [architect 확인 필요]
//   · 크론 없음. 사람이 PC 에서 누를 때만(Q7).
//
// 해시 규칙 — pc-queries.js 와 같다: SHA-256( rows.map(JSON.stringify).join("\n") [+ "\n" + 다음 부분] ). 행 모양은 아래 각 함수가
//   돌려주는 그대로(칸 순서 = 객체 생성 순서). sync-client 가 PC SQLite 에서 똑같이 만든다.
//   · 날짜 묶음 key 'classId|YYYY-MM'  : hash = sha256( text(attendance) + "\n" + text(notices) )
//       attendance 행 {memberNo, roundNo, sessionDate, status, recordedAt, recordedBy}  정렬 sessionDate, memberNo, roundNo, id
//       notices    행 {memberNo, sessionDate, submittedAt, method}                       정렬 sessionDate, memberNo
//   · 퇴록 묶음  key 'classId|enrollments': hash = sha256( text(rows) )  행 {memberNo, status, createdAt}  정렬 memberNo
//
// SQL — 전부 바인딩. 기관 D1 은 dbFor(동기화 키의 기관) 래퍼만. 컨트롤 DB 쓰기 없음.
// ═══════════════════════════════════════════════════════════════════════════
import { pcGate } from "./pcsync.js";
import { audit } from "./control.js";
import { NOW, KEEP_DAYS } from "./pc-outbox.js";
import { sha256Hex, rowsText } from "./pc-queries.js";
import { readTermCalendar } from "./terms.js";
import { todayKst } from "./attendance.js";

/* 제안 유효 시간(설계안: 하루 1회 제안 → 사람이 화면에서 누름). 시험은 globalThis 로 줄인다. */
export const proposalTtlMs = () => Number(globalThis.__TC_RETENTION_TTL_MS__) || 24 * 3600e3;
/* 백업은 commit 시각 기준 이만큼 안이어야 한다(§3-2 ③ "24시간 내 백업"). */
export const BACKUP_MAX_AGE_MS = 24 * 3600e3;
/* PC 시계가 서버보다 조금 앞서도 거절하지 않는 여유. */
const CLOCK_SKEW_MS = 5 * 60e3;
const ENR = "enrollments";

const err = (c, status, code, error, extra = {}) => {
  c.header("Cache-Control", "no-store");
  return c.json({ ok: false, error, code, ...extra }, status);
};

/* ── 관문 — pcsync.js 의 pcGate 를 그대로 쓴다(키 → DB → 모드 → 설치 식별자 → 카운터).
   정리는 'pc' 모드에서만, 그리고 **묶어 주지 않는다**(bind:false) — 미묶임이면 403 PC_INSTALL_UNBOUND.
   (통합 때 retentionGate 재구현을 지우고 교체 — 2026-10-14) */
const retentionGate = (c) => pcGate(c, { modes: ["pc"], bind: false });

async function readJson(c) {
  try {
    const b = await c.req.json();
    if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false };
    return { ok: true, body: b };
  } catch { return { ok: false }; }
}

/* ── 보관 창 ──────────────────────────────────────────────────────────────── */

/**
 * 기관 공통 창. terms 는 readTermCalendar() 의 모양({id,name,start,end,breaks}). 겹치지 않음은 terms.js 가 보장한다.
 * @returns {{ok:true, keepFrom, term:{id,name,start,end}, phase:'in-term'|'break'} | {ok:false, code:'NO_TERM', error}}
 */
export function institutionWindow(terms, today) {
  const list = (terms || []).filter((t) => t && t.start && t.end).slice().sort((a, b) => (a.start < b.start ? -1 : 1));
  if (!list.length) return { ok: false, code: "NO_TERM", error: "학기가 등록되지 않은 기관은 정리하지 않습니다. 관리 화면에서 학사일정을 먼저 등록하십시오." };
  const cur = list.find((t) => t.start <= today && today <= t.end);
  if (cur) return { ok: true, keepFrom: cur.start, term: { id: cur.id, name: cur.name, start: cur.start, end: cur.end }, phase: "in-term" };
  const prev = list.filter((t) => t.end < today).pop();
  if (prev) return { ok: true, keepFrom: prev.start, term: { id: prev.id, name: prev.name, start: prev.start, end: prev.end }, phase: "break" };
  return { ok: false, code: "NO_TERM", error: "아직 시작한 학기가 없는 기관은 정리하지 않습니다(등록된 학기가 전부 미래입니다)." };
}

/**
 * 창 조건 SQL 조각. 제안 SELECT 와 commit DELETE 가 **같은 조각**을 쓴다.
 *   ?1 = 기관 공통 keepFrom, ?2 = 오늘(KST). 수업별 예외가 있는 수업은 그 예외 시작일이 하한이고, 예외가 아직 시작하지 않았으면
 *   (start_date > today) 어느 행도 창 밖이 아니다(그 수업은 정리하지 않는다).
 * @param cls  class_id 식, @param dt  날짜(YYYY-MM-DD) 식
 */
export const WINDOW = (cls, dt) => `(
  ${dt} IS NOT NULL AND (
    (NOT EXISTS (SELECT 1 FROM class_terms ct WHERE ct.class_id = ${cls}) AND ${dt} < ?1)
    OR EXISTS (SELECT 1 FROM class_terms ct WHERE ct.class_id = ${cls} AND ct.start_date <= ?2 AND ${dt} < ct.start_date)
  ))`;

/* 등록 한 건이 "아직 창 안에 발이 있는가" — 창 안(또는 날짜 없는) 출결·결석계가 하나라도 있으면 퇴록이어도 안 지운다. */
const ENR_CLEAR = `
  NOT EXISTS (SELECT 1 FROM attendance a WHERE a.enrollment_id = e.id AND NOT ${WINDOW("e.class_id", "a.session_date")})
  AND NOT EXISTS (SELECT 1 FROM absence_notices n WHERE n.class_id = e.class_id AND n.member_no = e.member_no AND NOT ${WINDOW("n.class_id", "n.session_date")})`;

/* ── commit 의 묶음별 WHERE 조각(경비·지문·DELETE 가 **같은 조각**) ─────────────────
   ?1 keepFrom ?2 today ?3 classId ?4 month ?5 id 상한(재계산 때 본 MAX(id)) — 등록은 ?4 가 id 상한. */
const BUCKET_WHERE = {
  attendance: `e.class_id = ?3 AND substr(a.session_date, 1, 7) = ?4 AND a.id <= ?5 AND ${WINDOW("e.class_id", "a.session_date")}`,
  notices: `n.class_id = ?3 AND substr(n.session_date, 1, 7) = ?4 AND n.id <= ?5 AND ${WINDOW("n.class_id", "n.session_date")}`,
  enrollments: `e.class_id = ?3 AND e.id <= ?4 AND e.status = 'inactive' AND ${WINDOW("e.class_id", "substr(e.created_at, 1, 10)")} AND ${ENR_CLEAR}`,
};
const BUCKET_FROM = {
  attendance: "attendance a JOIN enrollments e ON e.id = a.enrollment_id",
  notices: "absence_notices n",
  enrollments: "enrollments e",
};
/* 서버 전용 지문 — id 순으로 "id:버전:값…" 을 이어 붙인 문자열. 어느 칸이 바뀌어도 달라진다. 빈 묶음은 ''. */
const FP_ROW = {
  attendance: "a.id || ':' || a.row_version || ':' || COALESCE(a.status, '') || ':' || COALESCE(a.recorded_at, '') || ':' || COALESCE(a.recorded_by, '') || ':' || a.round_no || ':' || a.session_date",
  notices: "n.id || ':' || n.member_no || ':' || n.session_date || ':' || COALESCE(n.submitted_at, '') || ':' || COALESCE(n.method, '')",
  enrollments: "e.id || ':' || e.member_no || ':' || e.status || ':' || COALESCE(e.created_at, '')",
};
const FP_ORDER = { attendance: "a.id", notices: "n.id", enrollments: "e.id" };
const FP_SQL = Object.fromEntries(Object.keys(BUCKET_WHERE).map((k) => [k,
  `SELECT COALESCE(group_concat(f, ','), '') AS fp FROM (SELECT ${FP_ROW[k]} AS f FROM ${BUCKET_FROM[k]} WHERE ${BUCKET_WHERE[k]} ORDER BY ${FP_ORDER[k]})`]));
const DELETE_SQL = {
  attendance: `DELETE FROM attendance WHERE id IN (SELECT a.id FROM ${BUCKET_FROM.attendance} WHERE ${BUCKET_WHERE.attendance})`,
  notices: `DELETE FROM absence_notices WHERE id IN (SELECT n.id FROM ${BUCKET_FROM.notices} WHERE ${BUCKET_WHERE.notices})`,
  enrollments: `DELETE FROM enrollments WHERE id IN (SELECT e.id FROM ${BUCKET_FROM.enrollments} WHERE ${BUCKET_WHERE.enrollments})`,
};

/* ── 묶음 계산(제안 · commit 재계산 · slice 가 전부 이 함수) ──────────────────── */

/**
 * 보관 창 밖 행을 묶음으로. 돌려주는 buckets 는 key 순 정렬 — [{key, classId, month, kind, counts, hash, rows}].
 * rows 는 호출자가 응답에 싣지 않으면 버린다(해시 입력 그 자체).
 */
export async function computeBuckets(db, keepFrom, today) {
  const att = await db.all(`
    SELECT e.class_id, e.member_no, a.round_no, a.session_date, a.status, a.recorded_at, a.recorded_by, a.id
      FROM attendance a JOIN enrollments e ON e.id = a.enrollment_id
     WHERE ${WINDOW("e.class_id", "a.session_date")}
     ORDER BY e.class_id, a.session_date, e.member_no, a.round_no, a.id`, keepFrom, today);
  const notices = await db.all(`
    SELECT n.class_id, n.member_no, n.session_date, n.submitted_at, n.method, n.id
      FROM absence_notices n
     WHERE ${WINDOW("n.class_id", "n.session_date")}
     ORDER BY n.class_id, n.session_date, n.member_no`, keepFrom, today);
  const enr = await db.all(`
    SELECT e.class_id, e.member_no, e.status, e.created_at, e.id
      FROM enrollments e
     WHERE e.status = 'inactive' AND ${WINDOW("e.class_id", "substr(e.created_at, 1, 10)")} AND ${ENR_CLEAR}
     ORDER BY e.class_id, e.member_no`, keepFrom, today);

  const map = new Map();
  const dated = (classId, month) => {
    const key = `${classId}|${month}`;
    if (!map.has(key)) map.set(key, { key, classId, month, kind: "dated", attendance: [], notices: [], maxIds: { attendance: 0, notices: 0 } });
    return map.get(key);
  };
  for (const r of att) {
    const b = dated(r.class_id, String(r.session_date).slice(0, 7));
    b.attendance.push({
      memberNo: r.member_no, roundNo: r.round_no, sessionDate: r.session_date, status: r.status, recordedAt: r.recorded_at, recordedBy: r.recorded_by,
    });
    b.maxIds.attendance = Math.max(b.maxIds.attendance, Number(r.id));
  }
  for (const r of notices) {
    const b = dated(r.class_id, String(r.session_date).slice(0, 7));
    b.notices.push({ memberNo: r.member_no, sessionDate: r.session_date, submittedAt: r.submitted_at, method: r.method });
    b.maxIds.notices = Math.max(b.maxIds.notices, Number(r.id));
  }
  for (const r of enr) {
    const key = `${r.class_id}|${ENR}`;
    if (!map.has(key)) map.set(key, { key, classId: r.class_id, month: null, kind: ENR, rows: [], maxIds: { enrollments: 0 } });
    const b = map.get(key);
    b.rows.push({ memberNo: r.member_no, status: r.status, createdAt: r.created_at });
    b.maxIds.enrollments = Math.max(b.maxIds.enrollments, Number(r.id));
  }

  const buckets = [];
  for (const b of [...map.values()].sort((x, y) => (x.key < y.key ? -1 : 1))) {
    if (b.kind === "dated") {
      buckets.push({
        key: b.key, classId: b.classId, month: b.month, kind: "dated",
        counts: { attendance: b.attendance.length, notices: b.notices.length },
        hash: await sha256Hex(rowsText(b.attendance) + "\n" + rowsText(b.notices)),
        rows: { attendance: b.attendance, notices: b.notices }, maxIds: b.maxIds,
      });
    } else {
      buckets.push({
        key: b.key, classId: b.classId, month: null, kind: ENR,
        counts: { enrollmentsInactive: b.rows.length },
        hash: await sha256Hex(rowsText(b.rows)),
        rows: { enrollments: b.rows }, maxIds: b.maxIds,
      });
    }
  }
  return buckets;
}

/** 학기표 전체(학기·방학·수업별 예외)의 해시 — 한 글자라도 바뀌면 제안이 무효다(§3-3 ③). */
export async function termsHashOf(termCalendar) {
  return sha256Hex(JSON.stringify(termCalendar));
}

/* ── ack 안 된 사건이 건드린 묶음(§3-3 ①) · 종료 요청 중 수업 ──────────────────── */

/**
 * last_ack_seq 뒤의 받은편지함 사건이 건드린 묶음 key 집합. terms.put 이 있으면 'ALL'(학기표 자체가 흔들린다).
 * class.* 는 그 수업의 모든 묶음(접두 'classId|').
 */
export async function unackedTouches(db) {
  const st = await db.one("SELECT last_ack_seq FROM pc_sync_state WHERE id = 1");
  const rows = await db.all("SELECT kind, key FROM pc_outbox WHERE seq > ?1", Number(st?.last_ack_seq || 0));
  const keys = new Set(), classes = new Set();
  let all = false;
  for (const r of rows) {
    const kind = String(r.kind || ""), p = String(r.key || "").split("|");
    if (kind === "terms.put") { all = true; continue; }
    if (kind.startsWith("attendance.") && p.length === 3) { keys.add(`${p[0]}|${String(p[2]).slice(0, 7)}`); continue; }
    if (kind.startsWith("roster.") && p.length === 2) { keys.add(`${p[0]}|${ENR}`); continue; }
    if (kind.startsWith("class.")) { classes.add(p[0]); continue; }
    /* 그 밖의 종류(member.assigned·schedule.put·analysis.*·conflict.notice)는 묶음과 무관하다. */
  }
  const touches = (b) => all || keys.has(b.key) || classes.has(b.classId);
  return { all, keys, classes, touches };
}

async function endingClassSet(db) {
  const rows = await db.all("SELECT class_id FROM class_handover");
  return new Set(rows.map((r) => r.class_id));
}

/* 제안 계산 한 벌 — propose 와 commit 재계산이 같은 길을 간다. */
async function snapshot(db, today) {
  const cal = await readTermCalendar(db);
  if (!cal.available) return { ok: false, status: 409, code: "NO_TERM", error: "서버에 학사일정 표가 아직 없습니다(이행 전). 정리하지 않습니다." };
  const win = institutionWindow(cal.termCalendar.terms, today);
  if (!win.ok) return { ok: false, status: 409, code: win.code, error: win.error };
  const termsHash = await termsHashOf(cal.termCalendar);
  const notStarted = Object.entries(cal.termCalendar.classOverrides || {}).filter(([, o]) => o.start > today).map(([id]) => id);
  const buckets = await computeBuckets(db, win.keepFrom, today);
  return { ok: true, termsHash, win, buckets, notStarted };
}

const summarize = (buckets) => {
  const s = { attendance: 0, notices: 0, enrollmentsInactive: 0, buckets: buckets.length, classes: new Set(buckets.map((b) => b.classId)).size };
  for (const b of buckets) for (const k of Object.keys(b.counts)) s[k] += b.counts[k];
  return s;
};
const publicBucket = ({ key, classId, month, kind, counts, hash }) => ({ key, classId, month, kind, counts, hash });
const sameCounts = (a, b) => Object.keys({ ...a, ...b }).every((k) => Number(a?.[k] ?? -1) === Number(b?.[k] ?? -2));

/* ── 라우트 ──────────────────────────────────────────────────────────────── */

export function registerRetentionRoutes(app) {
  /* C-6 ① 제안. 아무것도 지우지 않는다. 대상이 없으면 proposalId:null · buckets:[] (저장도 안 한다). */
  const propose = async (c) => {
    const g = await retentionGate(c);
    if (!g.ok) return g.res;
    const { db } = g;
    const today = todayKst();
    const s = await snapshot(db, today);
    if (!s.ok) return err(c, s.status, s.code, s.error);
    let touched, ending;
    try { touched = await unackedTouches(db); ending = await endingClassSet(db); }
    catch (e) { console.error("retention: 동기화 표 읽기 실패:", e.message); return err(c, 503, "PC_TABLES_MISSING", "PC 동기화 표를 읽지 못했습니다(이행 전?)."); }
    const skipped = { unacked: [], ending: [], notStarted: s.notStarted };
    const buckets = [];
    for (const b of s.buckets) {
      if (ending.has(b.classId)) { skipped.ending.push(b.key); continue; }
      if (touched.touches(b)) { skipped.unacked.push(b.key); continue; }
      buckets.push(b);
    }
    const window = { keepFrom: s.win.keepFrom, asOf: today, phase: s.win.phase, term: s.win.term };
    c.header("Cache-Control", "no-store");
    if (!buckets.length) {
      return c.json({ ok: true, proposalId: null, termsHash: s.termsHash, window, expiresAt: null, buckets: [], summary: summarize([]), skipped });
    }
    const proposalId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + proposalTtlMs()).toISOString();
    const pub = buckets.map(publicBucket);
    try {
      await db.batch([
        /* 지난 제안은 치운다(만료 뒤 7일). commit 된 것은 retention_runs 가 이력이다. */
        db.stmt("DELETE FROM retention_proposals WHERE expires_at < ?1", new Date(Date.now() - 7 * 86400e3).toISOString()),
        db.stmt(`INSERT INTO retention_proposals (proposal_id, terms_hash, keep_from, as_of, buckets, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
                proposalId, s.termsHash, s.win.keepFrom, today, JSON.stringify(pub), expiresAt),
      ]);
    } catch (e) {
      console.error("retention_proposals 쓰기 실패(이행 전?):", e.message);
      return err(c, 503, "PC_TABLES_MISSING", "이 기관 DB 에 정리 제안 표가 아직 없습니다(migrate-d1-retention.sql). 담당자에게 알려 주십시오.");
    }
    return c.json({ ok: true, proposalId, termsHash: s.termsHash, window, expiresAt, buckets: pub, summary: summarize(buckets), skipped });
  };
  app.post("/api/pc/retention/propose", propose);
  app.get("/api/pc/retention/proposal", propose);

  /* C-6 ② 한 묶음의 원문 — PC 가 자기 원본에 합쳐 다시 대조할 때. 제안이 살아 있어야 한다. */
  app.get("/api/pc/retention/slice", async (c) => {
    const g = await retentionGate(c);
    if (!g.ok) return g.res;
    const proposalId = String(c.req.query("proposalId") || "").trim();
    const key = String(c.req.query("key") || "").trim();
    if (!proposalId || !key) return err(c, 400, "BAD_QUERY", "proposalId 와 key 가 필요합니다.");
    const p = await loadProposal(g.db, proposalId);
    if (!p) return err(c, 409, "RETENTION_STALE", "제안이 없거나 지워졌습니다. 제안을 다시 받으십시오.", { reason: "unknown" });
    if (!p.buckets.some((b) => b.key === key)) return err(c, 404, "BUCKET_NONE", "그 제안에 없는 묶음입니다.");
    const today = todayKst();
    const win = await snapshot(g.db, today);
    if (!win.ok) return err(c, win.status, win.code, win.error);
    const b = win.buckets.find((x) => x.key === key);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, proposalId, key, counts: b ? b.counts : {}, hash: b ? b.hash : null, rows: b ? b.rows : {} });
  });

  /* C-6 ③ commit — 전부 맞을 때만 한 batch 로 삭제. */
  app.post("/api/pc/retention/commit", async (c) => {
    const g = await retentionGate(c);
    if (!g.ok) return g.res;
    const { db } = g;
    const j = await readJson(c);
    if (!j.ok) return err(c, 400, "BAD_JSON", "JSON 본문을 읽을 수 없습니다.");
    const proposalId = String(j.body.proposalId ?? j.body.proposal_id ?? "").trim();
    const hashes = j.body.hashes;
    const backupRaw = j.body.backupAt ?? j.body.backup_at;
    if (!proposalId || !hashes || typeof hashes !== "object" || Array.isArray(hashes)) {
      return err(c, 400, "BAD_BODY", "proposalId 와 hashes({key:hash}) 가 필요합니다.");
    }

    let p;
    try { p = await loadProposal(db, proposalId); }
    catch (e) { console.error("retention_proposals 읽기 실패(이행 전?):", e.message); return err(c, 503, "PC_TABLES_MISSING", "정리 제안 표가 없습니다(migrate-d1-retention.sql)."); }
    if (!p) return err(c, 409, "RETENTION_STALE", "제안이 없거나 지워졌습니다. 제안을 다시 받으십시오.", { reason: "unknown" });

    /* 멱등 — 같은 제안을 이미 지웠으면 그 결과를 그대로(다시 지우지 않는다). */
    if (p.committed_run_id) {
      const run = await db.one("SELECT run_id, counts, backup_at, committed_at FROM retention_runs WHERE run_id = ?1", p.committed_run_id);
      const deleted = run ? safeJson(run.counts) : {};
      c.header("Cache-Control", "no-store");
      return c.json({ ok: true, runId: p.committed_run_id, replay: true, deleted: deleted.deleted || deleted, committedAt: run?.committed_at || null });
    }
    const now = Date.now();
    if (Date.parse(p.expires_at) <= now) return err(c, 409, "RETENTION_STALE", "제안이 만료됐습니다. 제안을 다시 받으십시오.", { reason: "expired", expiresAt: p.expires_at });

    /* ② 학기표 — 제안 뒤 한 글자라도 바뀌었으면 창이 달라졌을 수 있다. */
    const today = todayKst();
    const s = await snapshot(db, today);
    if (!s.ok) return err(c, s.status, s.code, s.error);
    if (s.termsHash !== p.terms_hash) {
      return err(c, 409, "TERMS_CHANGED", "제안 뒤 학사일정이 바뀌었습니다. 제안을 다시 받으십시오.", { termsHash: s.termsHash });
    }
    if (s.win.keepFrom !== p.keep_from) {
      /* 학기표는 같은데 날짜가 넘어가 창이 바뀐 경우(제안이 자정을 넘김). 안전 쪽으로 거절. */
      return err(c, 409, "RETENTION_STALE", "제안 뒤 보관 창이 바뀌었습니다(날짜가 넘어감). 제안을 다시 받으십시오.", { reason: "window-moved", keepFrom: s.win.keepFrom });
    }

    /* ③ 백업 — 제안 이후에 받은 것이고, 지금부터 24시간 안. */
    const backupMs = typeof backupRaw === "string" ? Date.parse(backupRaw) : NaN;
    if (Number.isNaN(backupMs)) return err(c, 409, "BACKUP_STALE", "backupAt(백업 시각, ISO)이 없습니다. 정리 전에 PC 원본을 백업하십시오.", { reason: "missing" });
    if (backupMs < Date.parse(p.created_at)) return err(c, 409, "BACKUP_STALE", "백업이 제안보다 오래됐습니다. 제안을 받은 뒤 백업하십시오.", { reason: "before-proposal", proposalAt: p.created_at });
    if (backupMs < now - BACKUP_MAX_AGE_MS) return err(c, 409, "BACKUP_STALE", "백업이 24시간보다 오래됐습니다. 다시 백업하십시오.", { reason: "too-old" });
    if (backupMs > now + CLOCK_SKEW_MS) return err(c, 409, "BACKUP_STALE", "백업 시각이 미래입니다(PC 시계 확인).", { reason: "future" });

    /* ④ ack 안 된 사건 · 종료 요청 중 수업 */
    let touched, ending;
    try { touched = await unackedTouches(db); ending = await endingClassSet(db); }
    catch (e) { console.error("retention: 동기화 표 읽기 실패:", e.message); return err(c, 503, "PC_TABLES_MISSING", "PC 동기화 표를 읽지 못했습니다(이행 전?)."); }
    const unacked = p.buckets.filter((b) => touched.touches(b)).map((b) => b.key);
    if (unacked.length) return err(c, 409, "RETENTION_UNACKED", "원본 PC 가 아직 받지 않은(ack 안 된) 변경이 걸린 묶음이 있습니다. 받은편지함을 비운 뒤 제안을 다시 받으십시오.", { buckets: unacked });
    const endingKeys = p.buckets.filter((b) => ending.has(b.classId)).map((b) => b.key);
    if (endingKeys.length) return err(c, 409, "RETENTION_STALE", "종료 처리 중인 수업이 제안에 들어 있습니다. 이관이 끝난 뒤 제안을 다시 받으십시오.", { reason: "class-ending", buckets: endingKeys });

    /* ⑤ 세 벌 대조 — 제안 당시 · 지금 서버 재계산 · PC 가 보낸 것. */
    const nowBy = new Map(s.buckets.map((b) => [b.key, b]));
    const mismatch = {};
    for (const b of p.buckets) {
      const cur = nowBy.get(b.key);
      const sent = hashes[b.key];
      const okNow = cur && cur.hash === b.hash && sameCounts(cur.counts, b.counts);
      const okSent = typeof sent === "string" && sent === b.hash;
      if (!okNow || !okSent) mismatch[b.key] = { server: cur ? { counts: cur.counts, hash: cur.hash } : null, proposal: { counts: b.counts, hash: b.hash }, sent: sent ?? null };
    }
    if (Object.keys(mismatch).length) {
      return err(c, 409, "RETENTION_MISMATCH", "원본 PC 와 서버의 묶음이 다릅니다. 아무것도 지우지 않았습니다. slice 로 원문을 받아 대조하십시오.", { buckets: mismatch });
    }

    /* 삭제 — 한 batch. 바인딩 ?1 keepFrom · ?2 today 는 **서버가 지금 계산한 값**(PC 가 보낸 값이 아니다). */
    const keepFrom = s.win.keepFrom;
    const runId = crypto.randomUUID();
    /* ★ 서버 전용 지문 — 재계산 직후 묶음별로 FP_SQL 을 한 번 읽어 두고(id 상한 안의 모든 행의 id·버전·값을 이어 붙인 문자열),
       batch 첫머리의 경비 문장이 **같은 SQL** 로 다시 계산해 다르면 기존 PK 로 INSERT 를 시도 → 충돌 → batch 전체 롤백(0건).
       재계산 → batch 사이에 행이 지워졌거나 UPDATE 됐으면 지문이 다르다. 그 사이 **들어온** 행은 id 상한 밖이라 지문에도 DELETE 에도 안 걸린다.
       PC 로 가는 해시·응답과는 무관하다(sync-client 의 해시 규칙 불변). */
    const parts = [];   /* [{ b, part, binds, fp, deleteSql }] */
    for (const b of p.buckets) {
      const cur = nowBy.get(b.key);
      if (b.kind === "dated") {
        parts.push({ b, part: "attendance", binds: [keepFrom, today, b.classId, b.month, cur.maxIds.attendance] });
        parts.push({ b, part: "notices", binds: [keepFrom, today, b.classId, b.month, cur.maxIds.notices] });
      } else {
        parts.push({ b, part: "enrollments", binds: [keepFrom, today, b.classId, cur.maxIds.enrollments] });
      }
    }
    for (const x of parts) x.fp = String((await db.one(FP_SQL[x.part], ...x.binds))?.fp ?? "");
    /* 시험용 훅 — 지문을 읽은 직후·DELETE 직전에 행을 끼워 넣거나 고쳐 "그 뒤의 변화는 못 지운다/되돌린다" 를 증명한다. 운영에서는 undefined. */
    if (typeof globalThis.__TC_RETENTION_BEFORE_DELETE__ === "function") await globalThis.__TC_RETENTION_BEFORE_DELETE__();
    const stmts = [];
    const idx = { att: [], notices: [], enr: [] };
    const guard = (x) => db.stmt(`
      INSERT INTO retention_proposals (proposal_id, terms_hash, keep_from, as_of, buckets, expires_at)
      SELECT ?${x.binds.length + 1}, '', '', '', '', '' WHERE (${FP_SQL[x.part]}) <> ?${x.binds.length + 2}`, ...x.binds, proposalId, x.fp);
    for (const x of parts) stmts.push(guard(x));
    for (const x of parts) {
      ({ attendance: idx.att, notices: idx.notices, enrollments: idx.enr })[x.part].push(stmts.length);
      stmts.push(db.stmt(DELETE_SQL[x.part], ...x.binds));
    }
    /* 받은편지함 보관 정리(Q6) — ack 된 뒤 14일 지난 keep14 행. ack 도 같은 일을 하지만 정리 때 한 번 더. */
    const inboxIdx = stmts.length;
    stmts.push(db.stmt("DELETE FROM pc_outbox WHERE acked_at IS NOT NULL AND acked_at < ?1", new Date(now - KEEP_DAYS * 86400e3).toISOString()));
    const expected = summarize(p.buckets);
    stmts.push(db.stmt(
      "INSERT INTO retention_runs (run_id, proposal_id, terms_hash, hashes, counts, backup_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
      runId, proposalId, p.terms_hash, JSON.stringify(Object.fromEntries(p.buckets.map((b) => [b.key, b.hash]))),
      JSON.stringify({ expected, deleted: null }), new Date(backupMs).toISOString()));
    /* 제안을 commit 됨으로 — 조건부 UPDATE 라 같은 제안이 동시에 두 번 와도 한쪽만 지운다(진 쪽은 batch 가 실패해 0건). */
    stmts.push(db.stmt(`
      INSERT INTO retention_proposals (proposal_id, terms_hash, keep_from, as_of, buckets, expires_at, committed_run_id)
      SELECT ?1, '', '', '', '', '', NULL WHERE NOT EXISTS (SELECT 1 FROM retention_proposals WHERE proposal_id = ?1 AND committed_run_id IS NULL)`,
      proposalId));   /* 이미 commit 됐으면 PK 충돌 → batch 전체 롤백 */
    stmts.push(db.stmt("UPDATE retention_proposals SET committed_run_id = ?2 WHERE proposal_id = ?1 AND committed_run_id IS NULL", proposalId, runId));
    stmts.push(db.stmt("UPDATE pc_sync_state SET last_backup_at = ?1 WHERE id = 1", new Date(backupMs).toISOString()));

    let res;
    try { res = await db.batch(stmts); }
    catch (e) {
      console.error("retention commit batch 실패:", e.message);
      return err(c, 409, "RETENTION_STALE", "정리를 적용하지 못했습니다(재계산 뒤 행이 바뀌었거나 같은 제안이 동시에 처리됐습니다). 아무것도 지우지 않았습니다. 제안을 다시 받으십시오.", { reason: "batch-failed" });
    }
    const ch = (i) => Number(res?.[i]?.meta?.changes ?? 0);
    const sum = (list) => list.reduce((n, i) => n + ch(i), 0);
    const deleted = { attendance: sum(idx.att), notices: sum(idx.notices), enrollmentsInactive: sum(idx.enr), members: 0 };
    /* 경비 문장이 지키므로 expected = deleted 여야 한다. 어긋나면 이력·감사에 남긴다(그래도 창 안·재계산 뒤 행은 못 지웠다). */
    await db.run("UPDATE retention_runs SET counts = ?2 WHERE run_id = ?1", runId, JSON.stringify({ expected, deleted }));
    const drift = ["attendance", "notices", "enrollmentsInactive"].filter((k) => deleted[k] !== expected[k]);
    await audit(g.env, "pc:" + g.slug, "pc.retention-commit", g.slug,
      `학기 정리 ${runId} (하한 ${keepFrom}) → 출결 ${deleted.attendance} · 결석계 ${deleted.notices} · 퇴록 등록 ${deleted.enrollmentsInactive}` + (drift.length ? ` · 건수 어긋남 ${drift.join(",")}` : ""));
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, runId, replay: false, deleted, expected, purged: { inbox: ch(inboxIdx) }, window: { keepFrom, asOf: today } });
  });
}

async function loadProposal(db, proposalId) {
  const p = await db.one("SELECT proposal_id, terms_hash, keep_from, as_of, buckets, created_at, expires_at, committed_run_id FROM retention_proposals WHERE proposal_id = ?1", proposalId);
  if (!p) return null;
  return { ...p, buckets: safeJson(p.buckets) || [] };
}
function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }
