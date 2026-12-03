// ═══════════════════════════════════════════════════════════════════════════
// PC 원본 전환 — 원본 PC 와 서버 사이의 라우트 전부 (2026-10-13).
//   계약 원문: docs/pc-original-design-appendix.md
//   계약:   부록 C (C-1 inbox · C-2 ack · C-3 push · C-4 reply · C-5 handover · C-8 bootstrap/모드) — **계약을 바꾸지 않는다.**
//
//   GET  /api/pc/inbox                       롱폴 받은편지함(§2-3 · §2-9)
//   POST /api/pc/ack                         "seq ≤ upTo 를 원본에 커밋하고 백업까지 썼다"
//   POST /api/pc/push                        PC → 서버 올림(§2-4, opId 멱등, PC 우선 C1~C9)
//   POST /api/pc/reply                       조회 대행 답(§6-3)
//   GET  /api/pc/class/:id/handover          수업 종료 이관 본문(§2-8 ②)
//   POST /api/pc/class/:id/handover/ack      해시 일치 → 그때만 6개 DELETE(§2-8 ④)
//   GET  /api/pc/bootstrap · POST /done      초기 이행(§4-1)
//   POST /api/classes/:id/end-cancel         [종료 취소](관리자 · §2-8 ⑤)
//   GET  /api/admin/pc-mode · POST /start · POST /replace   모드 전환·설치 교체(관리자 · C-8)
//
// 인증 — 동기화 키(synckey.js requireSyncKey) + `X-PC-Install` 설치 식별자(부록 E). 기관은 **키에서만** 나온다.
//   · institutions.pc_install_id 가 NULL 이면 첫 PC 요청의 헤더로 묶고 control_audit 에 남긴다.
//   · 다른 값이 오면 403 PC_INSTALL_MISMATCH + 감사. [원본 PC 교체] 는 /api/admin/pc-mode/replace 로만.
// 모드 — data_mode='server' 면 이 파일의 PC 라우트는 전부 403 PC_MODE_OFF (휴면). 'pc-migrating' 부터 열린다.
// 한도 — 기관별 하루 요청 수(pc_sync_state.req_count) 가 상한을 넘으면 429 + Retry-After: 60 (§2-9).
// 이름 — inbox(roster.upsert)·handover(enrollments)·bootstrap(members) 응답에서만 봉투를 연다. 연 건수를 감사에 남긴다.
// SQL — 전부 바인딩. 기관 D1 은 dbFor(키의 기관) 래퍼만. 컨트롤 DB(env.CONTROL) 쓰기는 모드 전환·설치 묶기 두 곳뿐이고
//       전부 `WHERE id = ?(기관ID)` 다.
// ═══════════════════════════════════════════════════════════════════════════
import { requireSyncKey } from "./synckey.js";
import { requireAdmin, requireInst } from "./auth.js";
import { dbFor } from "./db.js";
import { dataModeFor, isPcMode } from "./tenant.js";
import { audit } from "./control.js";
import { countPcRequest, purgeStmts, outboxStmts, NOW } from "./pc-outbox.js";
import {
  classSnapshot, bootstrapPart, BOOTSTRAP_PARTS, HANDOVER_PARTS, hashRows, sha256Hex, pageSize, pendingQueries, markDelivered, expiredQueriesStmt,
} from "./pc-queries.js";
import { upsertClasses, upsertRoster } from "./catalog.js";
import { openName } from "./namebox.js";
import { isIsoDate, todayKst } from "./attendance.js";

/* 롱폴 서버 확인 간격(설계안 2초). 시험은 globalThis 로 줄인다. */
const pollTickMs = () => Number(globalThis.__TC_PC_POLL_MS__) || 2000;
const MAX_WAIT_SEC = 20;
const MAX_LIMIT = 500;
const MAX_OPS = 200;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VALID_STATUS = ["출석", "결석", "공결"];
const APPROVAL_TTL_MS = 30 * 60_000;

const err = (c, status, code, error, extra = {}) => {
  c.header("Cache-Control", "no-store");
  return c.json({ ok: false, error, code, ...extra }, status);
};
const intIn = (v, lo, hi, dflt) => {
  if (v === undefined || v === null || v === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n)) return null;
  return Math.min(hi, Math.max(lo, n));
};
const isoOrNull = (v) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null);

/** 키 순서에 무관한 JSON — opId 멱등 해시용. PC 가 같은 내용을 다른 키 순서로 다시 보내도 '같은 내용' 이다. */
function canon(v) {
  if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
  return JSON.stringify(v ?? null);
}

async function readState(db) {
  return (await db.one("SELECT head_seq, query_seq, last_ack_seq, delivered_seq, last_seen_at, last_backup_at, bootstrap_at, approval_hash, approval_exp, approval_fails FROM pc_sync_state WHERE id = 1"))
    || { head_seq: 0, query_seq: 0, last_ack_seq: 0, delivered_seq: 0 };
}

/* ── 관문 ─────────────────────────────────────────────────────────────────── */

/* S-8 — 같은 (기관, 설치 식별자) 불일치 감사는 분당 1회(인스턴스 메모리 · 표 남용 방지). */
const mismatchAuditAt = new Map();
function shouldAuditMismatch(instId, install) {
  const key = `${instId}|${install}`, now = Date.now(), last = mismatchAuditAt.get(key) || 0;
  if (now - last < 60_000) return false;
  mismatchAuditAt.set(key, now);
  if (mismatchAuditAt.size > 1000) mismatchAuditAt.clear();
  return true;
}

/**
 * 동기화 키 → 기관 D1 → 모드 → 설치 식별자 → 요청 카운터. 어느 하나라도 빠지면 거절.
 * **export** — retention·analysis 담당도 이 관문을 쓴다(통합 때 각자 사본을 이것으로 교체).
 * @param modes  허용 모드. 기본 'pc-migrating'|'pc'. retention 은 ['pc'].
 * @param bind   true(기본): 기관에 설치 식별자가 아직 없으면 이 요청의 X-PC-Install 로 묶는다(일반 경로).
 *               false: 묶지 않는다 — 미묶임이면 403 PC_INSTALL_UNBOUND (삭제·정리 경로 = retention).
 * @returns {{ ok:true, env, db, instId, slug, mode, install }} | {{ ok:false, res }}
 */
export async function pcGate(c, { modes = ["pc-migrating", "pc"], bind = true } = {}) {
  const k = await requireSyncKey(c.env, c.req.raw);
  if (!k.ok) return { ok: false, res: err(c, k.status, "SYNC_KEY", k.error) };
  const d = dbFor(c.env, k);
  if (!d.ok) return { ok: false, res: err(c, d.status, "NO_DB", d.error) };
  let dm;
  try { dm = await dataModeFor(c.env, d.instId); }
  catch (e) { console.error(e.message); return { ok: false, res: err(c, 503, "CONTROL_DOWN", "기관 모드를 확인하지 못했습니다(컨트롤 DB 일시 오류). 잠시 뒤 다시 시도하십시오.") }; }
  if (!modes.includes(dm.mode)) {
    return { ok: false, res: err(c, 403, "PC_MODE_OFF", `이 기관은 PC 원본 모드가 아닙니다(data_mode=${dm.mode}). 웹 관리 화면 보안 탭에서 [원본 PC로 전환 시작] 을 먼저 누르십시오.`) };
  }
  const install = String(c.req.header("x-pc-install") || "").trim();
  if (!install || install.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(install)) {
    return { ok: false, res: err(c, 400, "PC_INSTALL_REQUIRED", "X-PC-Install 헤더(설치 식별자)가 없거나 형식이 틀립니다.") };
  }
  if (dm.pcInstallId && dm.pcInstallId !== install) {
    if (shouldAuditMismatch(d.instId, install)) await audit(c.env, "pc:" + d.slug, "pc.install-mismatch", d.slug, "등록된 설치와 다른 PC 가 동기화 키로 접속 — 거절");
    return { ok: false, res: err(c, 403, "PC_INSTALL_MISMATCH", "이 동기화 키는 다른 원본 PC 에 묶여 있습니다. 웹 관리 화면의 [원본 PC 교체] 를 먼저 진행하십시오.") };
  }
  if (!dm.pcInstallId && !bind) {
    return { ok: false, res: err(c, 403, "PC_INSTALL_UNBOUND", "이 기관에 아직 묶인 원본 PC 가 없습니다. 일반 동기화(inbox)로 먼저 묶인 뒤에만 열리는 경로입니다.") };
  }
  if (!dm.pcInstallId) {
    /* 첫 접속 — 이 설치본에 묶는다. 조건부 UPDATE 라 두 PC 가 동시에 와도 하나만 묶인다; 진 쪽은 아래 재확인에서 403. */
    const r = await c.env.CONTROL.prepare(
      "UPDATE institutions SET pc_install_id = ?1, updated_at = ?2 WHERE id = ?3 AND pc_install_id IS NULL",
    ).bind(install, new Date().toISOString(), d.instId).run();
    if (!(r?.meta?.changes > 0)) {
      const again = await dataModeFor(c.env, d.instId);
      if (again.pcInstallId !== install) {
        return { ok: false, res: err(c, 403, "PC_INSTALL_MISMATCH", "다른 원본 PC 가 먼저 이 기관에 묶였습니다.") };
      }
    } else {
      await audit(c.env, "pc:" + d.slug, "pc.install-bind", d.slug, "원본 PC 설치 식별자를 동기화 키에 묶음");
      try { await d.db.run("UPDATE pc_sync_state SET pc_install_id = ?1 WHERE id = 1", install); } catch { /* 표 없음 = 아래 카운터에서 503 */ }
    }
  }
  let rate;
  try { rate = await countPcRequest(c.env, d.db); }
  catch (e) {
    console.error("pc_sync_state 접근 실패(이행 전?):", e.message);
    return { ok: false, res: err(c, 503, "PC_TABLES_MISSING", "이 기관 DB 에 PC 동기화 표가 아직 없습니다(migrate-d1-pc-sync.sql). 담당자에게 알려 주십시오.") };
  }
  if (!rate.ok) {
    c.header("Retry-After", String(rate.retryAfter));
    return { ok: false, res: err(c, 429, "PC_RATE", rate.error, { retryAfter: rate.retryAfter }) };
  }
  return { ok: true, env: c.env, db: d.db, instId: d.instId, slug: d.slug, mode: dm.mode, install };
}

/** 관리자 + 기관 + DB + 모드. 관리자 전용 PC 라우트의 관문. */
async function adminGate(c) {
  const u = await requireAdmin(c.env, c.req.raw);
  if (!u.ok) return { ok: false, res: err(c, u.status, "AUTH", u.error) };
  const t = requireInst(u);
  if (!t.ok) return { ok: false, res: err(c, t.status, "AUTH", "개발자 모드는 기관 데이터를 수정할 수 없습니다.") };
  const d = dbFor(c.env, t);
  if (!d.ok) return { ok: false, res: err(c, d.status, "NO_DB", d.error) };
  const dm = await dataModeFor(c.env, d.instId);
  return { ok: true, env: c.env, db: d.db, instId: d.instId, slug: d.slug, email: u.email || "", mode: dm.mode, dm };
}

async function readJson(c) {
  try {
    const b = await c.req.json();
    if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false };
    return { ok: true, body: b };
  } catch { return { ok: false }; }
}

/* ── 받은편지함 ───────────────────────────────────────────────────────────── */

/**
 * 롱폴 본체. after 뒤의 사건이 생기거나 미답 조회가 들어올 때까지 tick 간격으로 pc_sync_state **한 행**만 읽는다.
 * 돌려주는 모양은 C-1 그대로. roster.upsert 의 봉투 이름은 여기서만 연다.
 */
async function collectInbox(g, { after, limit, waitSec }) {
  const { db, env, instId } = g;
  const deadline = Date.now() + waitSec * 1000;
  let st = await readState(db);
  let q = st.query_seq;
  /* 깨우는 조건은 "아직 전달 안 된 조회" 다 — 답 없는 조회가 남아 있어도 다음 롱폴이 즉시 깨어 공회전하지 않는다. */
  let fresh = await pendingQueries(db, { onlyUndelivered: true });
  while (st.head_seq <= after && fresh.length === 0 && Date.now() < deadline) {
    await sleep(Math.max(1, Math.min(pollTickMs(), deadline - Date.now())));
    st = await readState(db);
    if (st.query_seq !== q) { q = st.query_seq; fresh = await pendingQueries(db, { onlyUndelivered: true }); }
  }
  const queries = await pendingQueries(db);
  await markDelivered(db, queries.map((x) => x.id));
  let rows = [];
  if (st.head_seq > after) {
    rows = await db.all(
      "SELECT seq, op_id, kind, key, payload, origin, created_at FROM pc_outbox WHERE seq > ?1 ORDER BY seq LIMIT ?2", after, limit);
  }
  let opened = 0;
  const events = [];
  for (const r of rows) {
    let payload = {};
    try { payload = JSON.parse(r.payload) || {}; } catch { payload = {}; }
    if (r.kind === "roster.upsert" && typeof payload.name === "string") {
      const memberNo = String(r.key).split("|")[1] || "";
      const o = await openName(env, payload.name, instId, memberNo);
      payload.name = o.name;
      if (o.broken) payload.nameBroken = true;
      opened++;
    }
    events.push({ seq: r.seq, opId: r.op_id, kind: r.kind, key: r.key, payload, origin: r.origin, createdAt: r.created_at });
  }
  if (opened) await audit(env, "pc:" + g.slug, "pc.names-opened", g.slug, `inbox 에서 이름 ${opened}건 열어 원본 PC 로 전달`);
  /* S-6 — 실제로 내려간 마지막 seq 를 적는다. ack 는 이 값을 넘지 못한다(limit 로 잘린 뒤 headSeq 로 ack 하면 미전달 immediate 사건이 지워진다). */
  if (events.length) await db.run("UPDATE pc_sync_state SET delivered_seq = MAX(delivered_seq, ?1) WHERE id = 1", events[events.length - 1].seq);
  return {
    events, nextAfter: events.length ? events[events.length - 1].seq : after, headSeq: st.head_seq,
    serverTime: new Date().toISOString(), queries,
  };
}

/* ── 올림(push) — 작업 하나 반영 ─────────────────────────────────────────── */

const split3 = (key) => { const p = String(key || "").split("|"); return p.length === 3 && p.every(Boolean) ? p : null; };
const split2 = (key) => { const p = String(key || "").split("|"); return p.length === 2 && p.every(Boolean) ? p : null; };
/* appliedAtSeq — 이 작업이 반영된 **바로 그 batch(원자 단위)** 안에서 본 사건 머리(head). 이보다 큰 seq 의 웹 사건은 PC 값이
   적용된 **뒤에** 생긴 것이라 PC 가 그대로 받아야 하고(웹이 최신), 이하만 "PC 에 진 웹 값"(C1)이다. batch 안의 부분 질의라
   요청 처리 중 끼어든 웹 저장과 섞이지 않는다(2026-10-14 종단 재검수 4e). */
const APPLIED_AT_SQL = "(SELECT MAX(COALESCE((SELECT head_seq FROM pc_sync_state WHERE id = 1), 0), COALESCE((SELECT MAX(seq) FROM pc_outbox), 0)))";
const appliedStmt = (db, op, hash, result) =>
  db.stmt(`INSERT INTO pc_applied_ops (op_id, kind, key, hash, result) VALUES (?1, ?2, ?3, ?4, json_set(?5, '$.appliedAtSeq', ${APPLIED_AT_SQL}))`, op.opId, op.kind, String(op.key), hash, JSON.stringify(result));
const rejected = (code, error) => ({ status: "rejected", code, error });

async function applyAttendance(g, op, hash, clear) {
  const { db } = g;
  const k = split3(op.key);
  if (!k) return rejected("BAD_KEY", "key 는 classId|memberNo|sessionDate 여야 합니다.");
  const [classId, memberNo, sessionDate] = k;
  const p = op.payload || {};
  const roundNo = Number(p.roundNo);
  if (!Number.isInteger(roundNo) || roundNo < 0) return rejected("BAD_ROUND", "roundNo 는 0 이상의 정수여야 합니다.");
  if (!isIsoDate(sessionDate)) return rejected("BAD_DATE", "sessionDate 형식이 틀립니다.");
  /* C8 — 미래 날짜는 서버 검사 유지(PC 화면도 같은 잣대). */
  if (sessionDate > todayKst()) return rejected("FUTURE_DATE", `아직 오지 않은 날짜(${sessionDate})의 출결입니다.`);
  if (!clear && !VALID_STATUS.includes(p.status)) return rejected("BAD_STATUS", `status 는 ${VALID_STATUS.join("/")} 중 하나여야 합니다.`);

  const enr = await db.one("SELECT id, status FROM enrollments WHERE class_id = ?1 AND member_no = ?2 LIMIT 1", classId, memberNo);
  if (!enr) return rejected("NO_ENROLLMENT", "이 수업에 그 회원의 등록이 없습니다.");
  /* ★ 2026-11-11 출결 키 = (등록, 회차, 날짜). 같은 주 보강은 회차가 같아도 날짜가 달라 다른 행이다. */
  const cur = await db.one("SELECT status, recorded_at, recorded_by FROM attendance WHERE enrollment_id = ?1 AND round_no = ?2 AND session_date = ?3", enr.id, roundNo, sessionDate);

  const stmts = [];
  const events = [];
  const result = { status: "applied" };
  if (enr.status !== "active") result.warning = "INACTIVE_ENROLLMENT";   /* C7 — 거절하지 않고 반영 + 경고 */
  if (clear) {
    stmts.push(db.stmt("DELETE FROM attendance WHERE enrollment_id = ?1 AND round_no = ?2 AND session_date = ?3", enr.id, roundNo, sessionDate));
    result.serverRev = "";
  } else {
    const recordedAt = new Date().toISOString();
    const recordedBy = p.recordedBy ? `pc:${String(p.recordedBy).slice(0, 120)}` : "pc";
    stmts.push(db.stmt(`
      INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at, recorded_by)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT(enrollment_id, round_no, session_date) DO UPDATE SET
        status = excluded.status, session_date = excluded.session_date, recorded_at = excluded.recorded_at,
        recorded_by = excluded.recorded_by, row_version = row_version + 1
    `, enr.id, roundNo, sessionDate, p.status, recordedAt, recordedBy));
    result.serverRev = recordedAt;
    result.recordedAt = recordedAt; result.recordedBy = recordedBy;   /* PC 가 자기 행을 서버와 같은 값으로 맞춘다(이관 해시) */
    /* C1 — 웹이 그 사이 다른 값을 넣었으면 PC 값으로 덮되, 덮인 웹 값을 conflict.notice 로 돌려준다.
       PC 가 넣은 값(recorded_by 'pc…')을 PC 가 다시 고친 것은 충돌이 아니다.
       p.prevStatus(PC 가 고치기 전에 알던 값)가 오면 그 값과 같을 때는 "웹이 그 사이 바꾼 것" 이 아니다 — 통지하지 않는다. */
    const sawCurrent = Object.prototype.hasOwnProperty.call(p, "prevStatus") && (p.prevStatus ?? null) === (cur?.status ?? null);
    if (cur && cur.status !== p.status && !String(cur.recorded_by || "").startsWith("pc") && !sawCurrent) {
      events.push({ kind: "conflict.notice", key: op.key, payload: { field: "status", webValue: cur.status, pcValue: p.status, at: recordedAt } });
    }
  }
  stmts.push(appliedStmt(db, op, hash, result));
  if (events.length) stmts.push(...outboxStmts(db, events, "pc"));
  await db.batch(stmts);
  return result;
}

async function applyRoster(g, op, hash) {
  const { db, env, instId } = g;
  const p = op.payload || {};
  let classId, members = [], removes = [], tmpKey = null;
  if (op.kind === "member.new") {
    classId = String(p.classId || "").trim();
    tmpKey = String(p.tmpKey || op.key || "");
    if (!classId || !tmpKey) return rejected("BAD_KEY", "member.new 에는 classId 와 tmpKey 가 필요합니다.");
    if (!String(p.name || "").trim()) return rejected("BAD_NAME", "이름이 비어 있습니다.");
    members = [{ name: p.name }];
  } else {
    const k = split2(op.key);
    if (!k) return rejected("BAD_KEY", "key 는 classId|memberNo 여야 합니다.");
    classId = k[0];
    const memberNo = k[1];
    /* PC 임시 번호(tmp-…)는 서버 번호가 아니다 — 그대로 받으면 'tmp-…' 회원이 D1 에 생긴다. 새 참여자는 member.new(classId 동봉)로만. */
    if (memberNo.startsWith("tmp-")) return rejected("TMP_MEMBER_NO", "임시 번호(tmp-)로는 명단을 바꿀 수 없습니다. member.new 로 번호를 먼저 받으십시오.");
    if (op.kind === "roster.remove" || p.status === "inactive") removes = [memberNo];
    else {
      if (!String(p.name || "").trim()) return rejected("BAD_NAME", "이름이 비어 있습니다.");
      members = [{ memberNo, name: p.name }];
    }
  }
  const result = { status: "applied" };
  const r = await upsertRoster(db, classId, { members, removes }, {
    env, instId, origin: "pc", extraStmts: [appliedStmt(db, op, hash, result)],
  });
  if (!r.ok) return rejected(r.code || "ROSTER", r.error);
  if (r.skipped?.length) return rejected("ROSTER_SKIPPED", r.skipped.map((x) => x.reason).join("; "));
  if (tmpKey && r.assigned?.[0]) result.assigned = { tmpKey, memberNo: r.assigned[0].memberNo };
  await db.run("UPDATE pc_applied_ops SET result = json_set(?1, '$.appliedAtSeq', json_extract(result, '$.appliedAtSeq')) WHERE op_id = ?2", JSON.stringify(result), op.opId);
  return result;
}

async function applyClass(g, op, hash) {
  const { db, env, instId } = g;
  const classId = String(op.key || "").trim();
  if (!classId) return rejected("BAD_KEY", "key 는 classId 여야 합니다.");
  const result = { status: "applied" };
  const ctx = { env, instId, origin: "pc", email: "pc", extraStmts: [appliedStmt(db, op, hash, result)] };
  const payload = op.kind === "class.end" ? { deletes: [classId] } : { classes: [{ ...(op.payload || {}), id: classId }] };
  const r = await upsertClasses(db, payload, ctx);
  if (r.code === "CLASS_ENDING") return rejected("CLASS_ENDING", r.error);
  if (r.skipped?.length) return rejected("CLASS_SKIPPED", r.skipped.map((x) => x.reason).join("; "));
  if (op.kind === "class.end") result.pendingHandover = r.pendingHandover || [];
  return result;
}

async function applyOp(g, op) {
  const { db } = g;
  const hash = await sha256Hex(canon({ kind: op.kind, key: op.key, payload: op.payload ?? null }));
  const seen = await db.one("SELECT hash, result FROM pc_applied_ops WHERE op_id = ?1", op.opId);
  if (seen) {
    if (seen.hash !== hash) return { opId: op.opId, ...rejected("OP_ID_REUSED", "같은 opId 로 다른 내용을 보냈습니다.") };
    let prev = {}; try { prev = JSON.parse(seen.result) || {}; } catch { prev = {}; }
    return { opId: op.opId, ...prev, status: "duplicate" };
  }
  let r;
  try {
    switch (op.kind) {
      case "attendance.set": case "attendance.restore": case "pending.keep": r = await applyAttendance(g, op, hash, false); break;
      case "attendance.clear": r = await applyAttendance(g, op, hash, true); break;
      case "roster.upsert": case "roster.remove": case "member.new": r = await applyRoster(g, op, hash); break;
      case "class.upsert": case "class.end": r = await applyClass(g, op, hash); break;
      default: r = rejected("UNKNOWN_KIND", `모르는 kind: ${String(op.kind).slice(0, 40)}`);
    }
  } catch (e) {
    console.error("pc push 반영 실패:", op.kind, e.message);
    r = rejected("APPLY_FAILED", "서버가 이 작업을 반영하지 못했습니다. 다시 보내면 됩니다(멱등).");
  }
  if (r.status === "applied") {   /* batch 안에서 적어 둔 appliedAtSeq 를 돌려준다(PC 의 C1 경계) */
    try { const row = await db.one("SELECT json_extract(result, '$.appliedAtSeq') AS a FROM pc_applied_ops WHERE op_id = ?1", op.opId); if (row?.a != null) r.appliedAtSeq = Number(row.a); } catch { /* 없으면 PC 가 현행대로 */ }
  }
  return { opId: op.opId, ...r };
}

/* ── 조회 대행 답 검증 — 개입 기록 항목의 키 화이트리스트(자유 텍스트가 통로를 타지 않게) ── */
const REPLY_ITEM_KEYS = new Set(["id", "classId", "memberNo", "sessionDate", "action", "reasons", "recordedBy", "recordedAt"]);
function validReplyItems(items) {
  if (!Array.isArray(items) || items.length > 500) return false;
  for (const it of items) {
    if (!it || typeof it !== "object" || Array.isArray(it)) return false;
    for (const [k, v] of Object.entries(it)) {
      if (!REPLY_ITEM_KEYS.has(k)) return false;
      if (k === "reasons") { if (!Array.isArray(v) || v.length > 6 || !v.every((x) => typeof x === "string" && x.length <= 20)) return false; }
      else if (typeof v !== "string" || v.length > 120) return false;
    }
  }
  return true;
}

/* ── 라우트 ───────────────────────────────────────────────────────────────── */

export function registerPcSyncRoutes(app) {
  /* C-1 */
  app.get("/api/pc/inbox", async (c) => {
    const g = await pcGate(c);
    if (!g.ok) return g.res;
    const after = intIn(c.req.query("after"), 0, Number.MAX_SAFE_INTEGER, 0);
    const waitSec = intIn(c.req.query("wait"), 0, MAX_WAIT_SEC, 0);
    const limit = intIn(c.req.query("limit"), 1, MAX_LIMIT, MAX_LIMIT);
    if (after === null || waitSec === null || limit === null) return err(c, 400, "BAD_QUERY", "after·wait·limit 는 정수여야 합니다.");
    const r = await collectInbox(g, { after, limit, waitSec });
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, ...r });
  });

  /* C-2 */
  app.post("/api/pc/ack", async (c) => {
    const g = await pcGate(c);
    if (!g.ok) return g.res;
    const j = await readJson(c);
    if (!j.ok) return err(c, 400, "BAD_JSON", "JSON 본문을 읽을 수 없습니다.");
    const upTo = Number(j.body.upTo);
    if (!Number.isInteger(upTo) || upTo < 0) return err(c, 400, "BAD_UPTO", "upTo 는 0 이상의 정수여야 합니다.");
    const st = await readState(g.db);
    if (upTo > st.head_seq) return err(c, 409, "ACK_AHEAD", `upTo(${upTo}) 가 headSeq(${st.head_seq}) 보다 큽니다.`, { headSeq: st.head_seq });
    if (upTo > st.delivered_seq) return err(c, 409, "ACK_AHEAD", `upTo(${upTo}) 가 아직 내려가지 않은 사건을 포함합니다(deliveredSeq=${st.delivered_seq}). inbox 로 먼저 받으십시오.`, { headSeq: st.head_seq, deliveredSeq: st.delivered_seq });
    const backupAt = isoOrNull(j.body.backupAt);
    const res = await g.db.batch([
      ...purgeStmts(g.db, upTo),
      g.db.stmt(`UPDATE pc_sync_state SET last_ack_seq = MAX(last_ack_seq, ?1), last_backup_at = COALESCE(?2, last_backup_at) WHERE id = 1`, upTo, backupAt),
    ]);
    const changes = (i) => Number(res?.[i]?.meta?.changes ?? 0);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, lastAckSeq: Math.max(st.last_ack_seq, upTo), purged: { immediate: changes(0), expired: changes(2) } });
  });

  /* C-3 */
  app.post("/api/pc/push", async (c) => {
    const g = await pcGate(c);
    if (!g.ok) return g.res;
    const j = await readJson(c);
    if (!j.ok) return err(c, 400, "BAD_JSON", "JSON 본문을 읽을 수 없습니다.");
    const ops = j.body.ops;
    if (!Array.isArray(ops) || ops.length > MAX_OPS) return err(c, 400, "BAD_OPS", `ops 는 ${MAX_OPS}개 이하의 배열이어야 합니다.`);
    for (const op of ops) {
      if (!op || typeof op !== "object" || typeof op.opId !== "string" || !op.opId || op.opId.length > 64 || typeof op.kind !== "string" || op.key === undefined) {
        return err(c, 400, "BAD_OP", "각 op 에는 opId(문자열)·kind·key 가 있어야 합니다.");
      }
    }
    const results = [];
    for (const op of ops) results.push(await applyOp(g, op));   /* 순서대로 — 같은 키의 두 작업이 뒤바뀌지 않게 */
    const after = intIn(j.body.after, 0, Number.MAX_SAFE_INTEGER, 0) ?? 0;
    const inbox = await collectInbox(g, { after, limit: MAX_LIMIT, waitSec: 0 });
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, results, inbox: { events: inbox.events, nextAfter: inbox.nextAfter, headSeq: inbox.headSeq, queries: inbox.queries } });
  });

  /* C-4 */
  app.post("/api/pc/reply", async (c) => {
    const g = await pcGate(c);
    if (!g.ok) return g.res;
    const j = await readJson(c);
    if (!j.ok) return err(c, 400, "BAD_JSON", "JSON 본문을 읽을 수 없습니다.");
    const queryId = String(j.body.queryId || "").trim();
    const payload = j.body.payload;
    if (!queryId || queryId.length > 64) return err(c, 400, "BAD_QUERY_ID", "queryId 가 없습니다.");
    if (!payload || typeof payload !== "object" || !validReplyItems(payload.items)) {
      return err(c, 400, "BAD_REPLY", "payload.items 는 개입 기록 항목(id·classId·memberNo·sessionDate·action·reasons·recordedBy·recordedAt)만 담은 배열이어야 합니다.");
    }
    const res = await g.db.batch([
      expiredQueriesStmt(g.db),
      g.db.stmt(`UPDATE pc_queries SET reply = ?1, replied_at = ${NOW} WHERE id = ?2 AND reply IS NULL`, JSON.stringify({ items: payload.items }), queryId),
    ]);
    c.header("Cache-Control", "no-store");
    if (!(Number(res?.[1]?.meta?.changes ?? 0) > 0)) return err(c, 404, "QUERY_NONE", "그 조회는 이미 끝났거나(60초) 없습니다.");
    return c.json({ ok: true });
  });

  /* C-5 ② */
  app.get("/api/pc/class/:id/handover", async (c) => {
    const g = await pcGate(c);
    if (!g.ok) return g.res;
    const classId = String(c.req.param("id") || "").trim();
    const part = String(c.req.query("part") || "enrollments");
    const page = intIn(c.req.query("page"), 0, 1_000_000, 0);
    if (!HANDOVER_PARTS.includes(part) || page === null) return err(c, 400, "BAD_QUERY", `part 는 ${HANDOVER_PARTS.join("|")}, page 는 0 이상의 정수여야 합니다.`);
    const h = await g.db.one("SELECT class_id FROM class_handover WHERE class_id = ?1", classId);
    if (!h) return err(c, 404, "HANDOVER_NONE", "이 수업은 종료 요청 상태가 아닙니다.");
    const snap = await classSnapshot(g.env, g.db, g.instId, classId);
    const size = pageSize();
    const all = snap.parts[part];
    const rows = all.slice(page * size, (page + 1) * size);
    await g.db.run(`UPDATE class_handover SET served_at = ${NOW}, counts = ?1, hash = ?2 WHERE class_id = ?3`,
                   JSON.stringify(snap.counts), snap.hash, classId);
    if (part === "enrollments" && snap.opened) {
      await audit(g.env, "pc:" + g.slug, "pc.names-opened", g.slug, `수업 종료 이관(${classId})에서 이름 ${snap.opened}건 열어 전달`);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, part, rows, page, more: (page + 1) * size < all.length, counts: snap.counts, hash: snap.hash });
  });

  /* C-5 ④ — 해시 재계산 일치 → 그때만 6개 DELETE. 불일치 → 409, 아무것도 안 지움. */
  app.post("/api/pc/class/:id/handover/ack", async (c) => {
    const g = await pcGate(c);
    if (!g.ok) return g.res;
    const classId = String(c.req.param("id") || "").trim();
    const j = await readJson(c);
    if (!j.ok) return err(c, 400, "BAD_JSON", "JSON 본문을 읽을 수 없습니다.");
    const h = await g.db.one("SELECT class_id, served_at FROM class_handover WHERE class_id = ?1", classId);
    if (!h) return err(c, 404, "HANDOVER_NONE", "이 수업은 종료 요청 상태가 아닙니다.");
    if (!h.served_at) return err(c, 409, "HANDOVER_PENDING_PUSH", "이관 본문(GET handover)을 먼저 받아 간 뒤 ack 하십시오.");
    /* C9 — 이관 본문을 받아 간 뒤 이 수업을 건드린 올림이 있었으면 본문이 낡았다. 다시 받아야 한다. */
    const pushed = await g.db.one(
      "SELECT COUNT(*) AS n FROM pc_applied_ops WHERE at > ?1 AND (key = ?2 OR substr(key, 1, length(?2) + 1) = ?2 || '|')", h.served_at, classId);
    if (Number(pushed?.n || 0) > 0) return err(c, 409, "HANDOVER_PENDING_PUSH", "이관 본문을 받은 뒤 이 수업에 올림이 있었습니다. 본문을 다시 받아 대조하십시오.");
    const snap = await classSnapshot(g.env, g.db, g.instId, classId);
    const want = j.body.counts || {};
    const countsMatch = ["attendance", "enrollments", "notices"].every((k) => Number(want[k]) === snap.counts[k]);
    if (!countsMatch || String(j.body.hash || "") !== snap.hash) {
      return err(c, 409, "HANDOVER_MISMATCH", "원본 PC 가 받은 내용과 서버가 가진 내용이 다릅니다. 아무것도 지우지 않았습니다.", { server: { counts: snap.counts, hash: snap.hash } });
    }
    const backupAt = isoOrNull(j.body.backupAt);
    const db = g.db;
    const res = await db.batch([
      db.stmt("DELETE FROM attendance WHERE enrollment_id IN (SELECT id FROM enrollments WHERE class_id = ?1)", classId),
      db.stmt("DELETE FROM absence_interventions WHERE class_id = ?1", classId),
      db.stmt("DELETE FROM absence_notices WHERE class_id = ?1", classId),
      db.stmt("DELETE FROM enrollments WHERE class_id = ?1", classId),
      db.stmt("DELETE FROM instructor_codes WHERE class_id = ?1", classId),
      db.stmt("DELETE FROM classes WHERE id = ?1", classId),
      db.stmt("DELETE FROM class_handover WHERE class_id = ?1", classId),
      db.stmt("UPDATE pc_sync_state SET last_backup_at = COALESCE(?1, last_backup_at) WHERE id = 1", backupAt),
    ]);
    const ch = (i) => Number(res?.[i]?.meta?.changes ?? 0);
    await audit(g.env, "pc:" + g.slug, "pc.class-handover", g.slug, `수업 ${classId} 이관 확인 → 서버 삭제(출결 ${ch(0)} · 등록 ${ch(3)} · 결석계 ${ch(2)})`);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, deleted: { attendance: ch(0), enrollments: ch(3), instructorCodes: ch(4), notices: ch(2), classes: ch(5) } });
  });

  /* §2-8 ⑤ [종료 취소] — 관리자. class_handover 삭제 + class.end.cancel 사건(같은 batch). */
  app.post("/api/classes/:id/end-cancel", async (c) => {
    const a = await adminGate(c);
    if (!a.ok) return a.res;
    if (!isPcMode(a.mode)) return err(c, 409, "PC_MODE_OFF", "PC 원본 모드가 아닌 기관에는 종료 대기 수업이 없습니다.");
    const classId = String(c.req.param("id") || "").trim();
    const h = await a.db.one("SELECT class_id FROM class_handover WHERE class_id = ?1", classId);
    if (!h) return err(c, 404, "HANDOVER_NONE", "이 수업은 종료 요청 상태가 아닙니다.");
    await a.db.batch([
      a.db.stmt("DELETE FROM class_handover WHERE class_id = ?1", classId),
      ...outboxStmts(a.db, [{ kind: "class.end.cancel", key: classId, payload: { cancelledAt: new Date().toISOString(), cancelledBy: a.email } }]),
    ]);
    await audit(c.env, a.email, "pc.class-end-cancel", a.slug, `수업 ${classId} 종료 요청 취소`);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, classId });
  });

  /* ── C-8 모드 전환 · 부트스트랩 ──────────────────────────────────────────── */

  /** 관리 화면용 상태. 설치 식별자 자체는 내보내지 않는다(묶였는지 여부만). */
  app.get("/api/admin/pc-mode", async (c) => {
    const a = await adminGate(c);
    if (!a.ok) return a.res;
    let st = null, pending = [];
    try {
      st = await readState(a.db);
      pending = (await a.db.all("SELECT class_id, requested_at FROM class_handover ORDER BY requested_at")).map((r) => ({ classId: r.class_id, requestedAt: r.requested_at }));
    } catch { st = null; }
    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true, mode: a.mode, available: a.dm.available, pcBound: !!a.dm.pcInstallId, tablesReady: !!st,
      headSeq: st?.head_seq ?? null, lastAckSeq: st?.last_ack_seq ?? null, lastSeenAt: st?.last_seen_at ?? null,
      lastBackupAt: st?.last_backup_at ?? null, bootstrapAt: st?.bootstrap_at ?? null, pendingHandover: pending,
    });
  });

  /** [원본 PC로 전환 시작] — server → pc-migrating + 승인 코드(8자리 · 30분 · 해시만 보관). */
  app.post("/api/admin/pc-mode/start", async (c) => {
    const a = await adminGate(c);
    if (!a.ok) return a.res;
    if (!a.dm.available) return err(c, 409, "CONTROL_NOT_MIGRATED", "컨트롤 DB 에 data_mode 칸이 아직 없습니다(migrate-control-add-data-mode.sql).");
    if (a.mode === "pc") return err(c, 409, "ALREADY_PC", "이미 PC 원본 모드입니다.");
    try { await a.db.one("SELECT 1 FROM pc_sync_state WHERE id = 1"); }
    catch { return err(c, 409, "PC_TABLES_MISSING", "이 기관 DB 에 PC 동기화 표가 아직 없습니다(migrate-d1-pc-sync.sql). 모드를 올리면 모든 저장이 실패하므로 막았습니다."); }
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 100_000_000).padStart(8, "0");
    const exp = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
    await a.db.run("UPDATE pc_sync_state SET approval_hash = ?1, approval_exp = ?2, approval_fails = 0, mode = 'pc-migrating' WHERE id = 1", await sha256Hex(code), exp);
    if (a.mode !== "pc-migrating") {
      await c.env.CONTROL.prepare("UPDATE institutions SET data_mode = 'pc-migrating', pc_mode_changed_at = ?1, updated_at = ?1 WHERE id = ?2")
        .bind(new Date().toISOString(), a.instId).run();
      await audit(c.env, a.email, "pc.mode-change", a.slug, "data_mode server → pc-migrating (원본 PC 전환 시작)");
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, approvalCode: code, mode: "pc-migrating", expiresAt: exp });
  });

  /** [전환 취소] — pc-migrating 에서만 server 로 되돌린다(2026-10-14 PM 결정). 손실 0 근거: pc-migrating 동안 웹 저장(출결·명단·수업·개입)은
      전부 D1 에 그대로 쓰였고, pc_outbox 의 사건은 그 사본(PC 가 이어 받기 위한 것)일 뿐이다 → 사건·대행 조회를 비우고 승인 코드를 폐기,
      설치 식별자 묶음도 푼다(다시 시작할 때 다른 PC 로도). pc(done 뒤)는 서버 개입 기록이 이미 지워져 되돌릴 수 없다 → 409(운영자 절차).
      done 과 겨루면 조건부 UPDATE 로 먼저 바꾼 쪽이 이긴다(done 도 data_mode='pc-migrating' 조건). */
  app.post("/api/admin/pc-mode/cancel", async (c) => {
    const a = await adminGate(c);
    if (!a.ok) return a.res;
    if (!a.dm.available) return err(c, 409, "CONTROL_NOT_MIGRATED", "컨트롤 DB 에 data_mode 칸이 아직 없습니다.");
    if (a.mode === "pc") return err(c, 409, "PC_MODE_DONE", "이미 원본 PC 모드입니다(이행 완료). 서버의 개입 기록이 지워져 화면에서 되돌릴 수 없습니다 — 운영자 절차로 진행하십시오.");
    if (a.mode !== "pc-migrating") return err(c, 409, "NOT_MIGRATING", "원본 PC 로 전환 중이 아닙니다.");
    const now = new Date().toISOString();
    const r = await c.env.CONTROL.prepare("UPDATE institutions SET data_mode = 'server', pc_install_id = NULL, pc_mode_changed_at = ?1, updated_at = ?1 WHERE id = ?2 AND data_mode = 'pc-migrating'")
      .bind(now, a.instId).run();
    if (r?.meta && Number(r.meta.changes) === 0) return err(c, 409, "PC_MODE_DONE", "그 사이 이행이 끝나 원본 PC 모드가 되었습니다. 되돌리려면 운영자 절차로 진행하십시오.");
    let purged = 0, cancelledHandovers = [];
    /* 전환 중 요청한 수업 삭제(class_handover)는 원본 PC 가 이관해 가야 실행된다 — 취소하면 실행되지 않으므로 대기를 지우고
       어떤 수업이었는지 돌려줘 화면이 "다시 삭제해 주세요" 라고 알린다(수업·출결은 그대로 남아 있다). */
    try { cancelledHandovers = (await a.db.all("SELECT class_id FROM class_handover ORDER BY requested_at")).map((r) => r.class_id); } catch { cancelledHandovers = []; }
    try {
      const res = await a.db.batch([
        a.db.stmt("DELETE FROM pc_outbox"),
        a.db.stmt("DELETE FROM class_handover"),
        a.db.stmt("DELETE FROM pc_queries"),
        a.db.stmt("UPDATE pc_sync_state SET mode = NULL, approval_hash = NULL, approval_exp = NULL, approval_fails = 0, pc_install_id = NULL WHERE id = 1"),
      ]);
      purged = Number(res?.[0]?.meta?.changes ?? 0);
      await a.db.run("UPDATE pc_sync_state SET bootstrap_iv_max = NULL WHERE id = 1").catch(() => {});   /* 칸 없는 옛 DB 는 건너뜀 */
    } catch (e) { console.error("pc-mode/cancel 기관 DB 정리 실패(모드는 server — 사건은 남아도 무해):", e.message); }
    await audit(c.env, a.email, "pc.mode-change", a.slug, `data_mode pc-migrating → server (원본 PC 전환 취소 · 받은편지함 사본 ${purged}건 비움 · 실행 안 된 수업 삭제 요청 ${cancelledHandovers.length}건)`);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, mode: "server", purgedEvents: purged, cancelledHandovers });
  });

  /** [원본 PC 교체] — 본문 { pcInstallId } 의 **새 설치 식별자로만** 묶는다(S-2). 비우기만 하면 옛 PC 의 롱폴이 즉시
      다시 묶이므로, 새 PC 의 식별자를 사람이 관리 화면에 넣는다. 옛 식별자는 그 순간부터 403 PC_INSTALL_MISMATCH. */
  app.post("/api/admin/pc-mode/replace", async (c) => {
    const a = await adminGate(c);
    if (!a.ok) return a.res;
    if (!a.dm.available) return err(c, 409, "CONTROL_NOT_MIGRATED", "컨트롤 DB 에 data_mode 칸이 아직 없습니다.");
    const j = await readJson(c);
    const next = String(j.ok ? j.body.pcInstallId || "" : "").trim();
    if (!next || next.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(next)) return err(c, 400, "PC_INSTALL_REQUIRED", "새 원본 PC 의 설치 식별자(pcInstallId)를 본문에 넣으십시오.");
    if (next === a.dm.pcInstallId) return err(c, 409, "PC_INSTALL_SAME", "지금 묶인 설치 식별자와 같습니다.");
    await c.env.CONTROL.prepare("UPDATE institutions SET pc_install_id = ?1, updated_at = ?2 WHERE id = ?3").bind(next, new Date().toISOString(), a.instId).run();
    try { await a.db.run("UPDATE pc_sync_state SET pc_install_id = ?1 WHERE id = 1", next); } catch { /* 표 없음 — 컨트롤 쪽이 기준 */ }
    await audit(c.env, a.email, "pc.install-replace", a.slug, "원본 PC 설치 식별자 교체(옛 PC 는 거부)");
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, mode: a.mode, pcBound: true });
  });

  /** 승인 코드 확인(동기화 키 + 코드 두 요소). */
  async function approvalOk(db, code) {
    const st = await readState(db);
    if (!st.approval_hash || !st.approval_exp || Date.parse(st.approval_exp) < Date.now()) return false;
    if (/^\d{8}$/.test(String(code || "")) && st.approval_hash === await sha256Hex(String(code))) return true;
    /* S-9 — 실패 5회면 코드 폐기(무차별 대입 방지). 관리자가 start 로 다시 받는다. */
    await db.run(`UPDATE pc_sync_state SET approval_fails = approval_fails + 1,
                    approval_hash = CASE WHEN approval_fails + 1 >= 5 THEN NULL ELSE approval_hash END,
                    approval_exp  = CASE WHEN approval_fails + 1 >= 5 THEN NULL ELSE approval_exp END WHERE id = 1`);
    return false;
  }

  /* C-8 bootstrap — pc-migrating 에서만. 부분 전체를 읽어 해시를 내고 페이지만 잘라 준다. */
  app.get("/api/pc/bootstrap", async (c) => {
    const g = await pcGate(c, { modes: ["pc-migrating"] });
    if (!g.ok) return g.res;
    if (!(await approvalOk(g.db, c.req.query("code")))) return err(c, 403, "APPROVAL_CODE", "승인 코드가 틀렸거나 만료(30분)되었습니다. 웹 관리 화면에서 다시 받으십시오.");
    const part = String(c.req.query("part") || "");
    const page = intIn(c.req.query("page"), 0, 1_000_000, 0);
    if (!BOOTSTRAP_PARTS.includes(part) || page === null) return err(c, 400, "BAD_QUERY", `part 는 ${BOOTSTRAP_PARTS.join("|")} 중 하나여야 합니다.`);
    const r = await bootstrapPart(g.env, g.db, g.instId, part);
    const size = pageSize();
    const rows = r.rows.slice(page * size, (page + 1) * size);
    const st = await readState(g.db);
    if (r.opened) await audit(g.env, "pc:" + g.slug, "pc.names-opened", g.slug, `부트스트랩(${part})에서 이름 ${r.opened}건 열어 전달(복호 실패 ${r.broken})`);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, part, rows, page, more: (page + 1) * size < r.rows.length, counts: { rows: r.rows.length, broken: r.broken },
                    hash: await hashRows(r.rows), inboxSeq: st.head_seq });
  });

  /* C-8 done — 모든 부분의 건수·해시 재집계 일치 → data_mode='pc' + 서버 개입 기록 삭제(Q3). 하나라도 다르면 아무것도 안 한다.
     ★ 멱등(2026-10-14): 응답이 유실돼 PC 가 다시 보내면 기관은 이미 'pc' 다. 그때 본문 code 가 (아직 만료 전인) approval_hash 와
       같으면 해시 대조 없이 200 { replayed:true } — "앞선 요청이 닿았다" 를 추정이 아니라 값으로 알려 준다. 그래서 done 은
       approval_hash 를 지우지 않고 **만료 시각(30분)까지 남긴다**(GET bootstrap 은 모드가 'pc' 라 어차피 403). 만료 뒤엔 403. */
  app.post("/api/pc/bootstrap/done", async (c) => {
    const g = await pcGate(c, { modes: ["pc-migrating", "pc"] });
    if (!g.ok) return g.res;
    const j = await readJson(c);
    if (!j.ok) return err(c, 400, "BAD_JSON", "JSON 본문을 읽을 수 없습니다.");
    /* S-3 — 순서: ① 컨트롤 data_mode='pc' → ② 기관 D1 batch(개입·대처 삭제 + 상태). ① 뒤 ② 가 실패하면 모드는 pc 인데
       bootstrap_at 이 비어 있다 → 재시도(replay)가 ② 를 다시 돈다. 승인 코드는 만료(30분)까지 남긴다. */
    /* ivMax: 재집계 때 본 개입 기록의 최대 id(pc_sync_state.bootstrap_iv_max 에도 남긴다). 그보다 큰 id(재집계~마무리 사이에 웹이
       D1 에 넣은 개입)는 PC 가 받지 못했다 — intervention.record 사건으로 PC 에 넘긴 뒤 지운다(2026-10-14 종단 검수 done 경합).
       재개 경로(BOOTSTRAP_INCOMPLETE 뒤)는 첫 시도가 남긴 상한을 쓰고, 상한을 모르면(칸 없음·기록 실패) 남은 개입 **전부**를 사건으로
       넘긴다 — PC 는 같은 id 를 멱등으로 건너뛰므로(recordIntervention) 중복은 무해하고 손실은 0. */
    const finish = async (ivMax = null) => {
      const db = g.db;
      const late = await db.all("SELECT id, class_id, member_no, session_date, action, reasons, recorded_by, recorded_at FROM absence_interventions WHERE id > ?1 AND deleted_at IS NULL ORDER BY id", ivMax ?? -1).catch(() => []);
      const lateEvents = late.map((r) => ({ kind: "intervention.record", key: String(r.id),   /* opId 는 outboxStmts 가 새로 만든다 — D1 id 는 지운 뒤 재사용될 수 있어 id 로 만들면 UNIQUE 충돌 */
        payload: { classId: r.class_id, memberNo: r.member_no, sessionDate: r.session_date, action: r.action, reasons: r.reasons ? String(r.reasons).split(",") : [], recordedBy: r.recorded_by, recordedAt: r.recorded_at } }));
      const seq = intIn(j.body.seq, 0, Number.MAX_SAFE_INTEGER, 0) ?? 0;
      const backupAt = isoOrNull(j.body.backupAt);
      const now = new Date().toISOString();
      const hasActions = !!(await db.one("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'connection_actions'"));
      const res = await db.batch([
        db.stmt("DELETE FROM absence_interventions"),
        ...(lateEvents.length ? outboxStmts(db, lateEvents, "web") : []),
        ...(hasActions ? [db.stmt("DELETE FROM connection_actions")] : []),
        db.stmt(`UPDATE pc_sync_state SET mode = 'pc', bootstrap_at = COALESCE(bootstrap_at, ?1), delivered_seq = MAX(delivered_seq, ?2),
                   last_ack_seq = MAX(last_ack_seq, ?2), last_backup_at = COALESCE(?3, last_backup_at) WHERE id = 1`, now, seq, backupAt),
      ]);
      const lateN = lateEvents.length ? outboxStmts(db, lateEvents, "web").length : 0;
      return { purged: Number(res?.[0]?.meta?.changes ?? 0), purgedActions: hasActions ? Number(res?.[1 + lateN]?.meta?.changes ?? 0) : 0, handedLate: late.length };
    };
    if (g.mode === "pc") {
      if (!(await approvalOk(g.db, j.body.code))) return err(c, 403, "PC_MODE_OFF", "이 기관은 이미 PC 원본 모드입니다(부트스트랩 완료). 승인 코드가 만료돼 재시도로 인정할 수 없습니다.");
      const st = await readState(g.db);
      let resumed = null;
      if (!st.bootstrap_at) {
        let ivMaxSeen = null;
        try { const m = (await g.db.one("SELECT bootstrap_iv_max AS m FROM pc_sync_state WHERE id = 1"))?.m; ivMaxSeen = m == null ? null : Number(m); } catch { ivMaxSeen = null; /* 칸 없음(이행 전) — 전부 넘긴다 */ }
        try { resumed = await finish(ivMaxSeen); }
        catch (e) { console.error("bootstrap/done 재개 실패:", e.message); return err(c, 503, "BOOTSTRAP_INCOMPLETE", "모드는 pc 이지만 기관 DB 마무리가 아직 안 됐습니다. 다시 보내십시오."); }
        await audit(g.env, "pc:" + g.slug, "pc.mode-change", g.slug, `부트스트랩 마무리 재개 · 서버 개입 기록 ${resumed.purged}건 삭제`);
      }
      c.header("Cache-Control", "no-store");
      return c.json({ ok: true, replayed: true, mode: "pc", ...(resumed ? { purgedInterventions: resumed.purged } : {}) });
    }
    if (!(await approvalOk(g.db, j.body.code))) return err(c, 403, "APPROVAL_CODE", "승인 코드가 틀렸거나 만료되었습니다.");
    const hashes = j.body.hashes || {}, counts = j.body.counts || {};
    const mismatch = [];
    let ivMax = 0;
    for (const part of BOOTSTRAP_PARTS) {
      const r = await bootstrapPart(g.env, g.db, g.instId, part);
      const h = await hashRows(r.rows);
      if (part === "interventions") for (const row of r.rows) ivMax = Math.max(ivMax, Number(row.id) || 0);
      if (hashes[part] !== h || Number(counts[part]) !== r.rows.length) mismatch.push({ part, server: { rows: r.rows.length, hash: h } });
    }
    /* 재집계 뒤 새 개입이 들어왔으면(모드 전환 전) 거절 — PC 가 처음부터 다시 받는다. 전환 직전 틈은 finish 가 사건으로 넘긴다. */
    const lateNow = Number((await g.db.one("SELECT MAX(id) AS m FROM absence_interventions").catch(() => null))?.m ?? 0);
    if (lateNow > ivMax) mismatch.push({ part: "interventions", server: { lateAfterRecount: true } });
    if (mismatch.length) return err(c, 409, "BOOTSTRAP_MISMATCH", "PC 가 받은 것과 서버 집계가 다른 부분이 있습니다. 모드를 바꾸지 않았습니다.", { mismatch });
    /* 재개 경로가 쓸 상한을 모드 전환 **전에** 남긴다(칸이 없는 옛 DB 면 건너뜀 — 재개는 전부 넘기기로 물러난다). */
    try { await g.db.run("UPDATE pc_sync_state SET bootstrap_iv_max = ?1 WHERE id = 1", ivMax); } catch (e) { console.error("bootstrap_iv_max 기록 실패(칸 없음?):", e.message); }
    try {
      /* 조건부 — 그 사이 관리자가 [전환 취소](pc-migrating → server)를 눌렀으면 바꾸지 않는다(취소가 이긴다). */
      const sw = await c.env.CONTROL.prepare("UPDATE institutions SET data_mode = 'pc', pc_mode_changed_at = ?1, updated_at = ?1 WHERE id = ?2 AND data_mode = 'pc-migrating'").bind(new Date().toISOString(), g.instId).run();
      if (sw?.meta && Number(sw.meta.changes) === 0) return err(c, 409, "MIGRATION_CANCELLED", "관리 화면에서 원본 PC 전환이 취소되었습니다. 모드를 바꾸지 않았습니다 — 이 PC 원본은 쓰지 마십시오.");
    } catch (e) {
      console.error("bootstrap/done 컨트롤 갱신 실패:", e.message);
      return err(c, 503, "CONTROL_DOWN", "컨트롤 DB 모드 전환에 실패했습니다. 아무것도 지우지 않았습니다 — 다시 보내십시오.");
    }
    let r;
    try { r = await finish(ivMax); }
    catch (e) {
      console.error("bootstrap/done 기관 DB 마무리 실패:", e.message);
      return err(c, 503, "BOOTSTRAP_INCOMPLETE", "모드는 pc 로 바뀌었지만 기관 DB 마무리가 실패했습니다. 같은 요청을 다시 보내면 이어서 마무리합니다.");
    }
    await audit(g.env, "pc:" + g.slug, "pc.mode-change", g.slug, `data_mode pc-migrating → pc (부트스트랩 완료 · 서버 개입 기록 ${r.purged}건 · 대처 ${r.purgedActions}건 삭제)`);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, mode: "pc", purgedInterventions: r.purged });
  });
}
