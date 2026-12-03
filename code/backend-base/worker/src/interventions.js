// ═══════════════════════════════════════════════════════════════════════════
// 결석 개입 기록 — "이 사람의 이 날 이 수업 결석에 담당자가 무엇을 했나".
//
//
//     회원번호 · 결석일 · 수업ID · 조치 코드 · 사유 코드(선택·복수) · 기록한 직원 이메일
//   이름·전화·자유 텍스트 컬럼이 없다. 사유도 **코드**이고 화이트리스트 밖 토큰은 400 이다
//   (문장을 넣을 수 없다). 그래서 본문에 허용 외 키가 하나라도 있으면 400 이다
//   (화면 실수로도 메모가 실릴 수 없게 — 표에 컬럼이 없으니 조용히 버려지는 편이 더 위험하다).
//   적는 곳은 담당자 PC 프로그램의 화면(127.0.0.1:8788)이고, 그 내용은 그 PC 의
//
//   개발자(DEV)는 instId 가 null 이라 requireInst 에서 403 이다(auth.js). 그 판정을 이 파일이
//
//   에이전트는 회원번호로 PC 안에서 실명을 붙인다(export.js 의 설계 그대로).
//
//   `삭제:'Y'` 를 받아 갈 시간이 필요하고(export), 행이 그냥 사라지면 로컬 CSV 에서
//   지워야 할 줄을 알 방법이 없다. 물리 정리는 30일 뒤 하트비트가 한다(export.js).
// ═══════════════════════════════════════════════════════════════════════════
import { requireAdmin, requireInst } from "./auth.js";
import { dbFor } from "./db.js";
import { todayKst, isIsoDate } from "./attendance.js";
/* ★ PC 원본(2026-10-13 · 설계안 §6-3 · Q3) — data_mode='pc' 기관은 개입 기록을 서버에 **보관하지 않는다**.
   POST/DELETE 는 사건(intervention.record/delete, ack 즉시 삭제)으로 PC 에 통과시키고, GET 은 원본 PC 에
   물어서(조회 대행 ≤5초) 돌려준다. server·pc-migrating 모드는 아래 분기를 하나도 타지 않는다(지금 그대로). */
import { isPcMode } from "./tenant.js";
import { outboxStmts, newOpId, readModeOr503, endingClasses, classEnding } from "./pc-outbox.js";
import { askPc } from "./pc-queries.js";

const VALID_ACTION = ["문자회신", "유선연락", "대면", "보류", "메모", "이상없음"];

/* 전환기 — 옛 어휘를 받아 새 이름으로 **바꿔 저장한다**(순수 개명이라 뜻이 같다).
   왜 필요한가: 워커와 프론트는 따로 나간다. 이것이 없으면 워커가 먼저 나간 몇 분 동안
   라이브의 옛 화면이 보내는 "연락함" 이 400 이 되고, 담당자에게는 조치 기록이 통째로
   고장난 것으로 보인다. 반대 순서도 같은 문제가 생긴다.
   ★ 삭제 조건: 라이브 프론트가 새 어휘를 보내는 것을 확인한 뒤(개입 기록 한 건이면 된다).
     남겨 두어도 해는 없지만, 옛 이름이 코드에 계속 살아 있으면 어휘가 둘인 것처럼 읽힌다. */
const LEGACY_ACTION = { "연락함": "유선연락", "대면함": "대면" };

/* 사유 — **코드만.** 자유 텍스트가 아니다.
   어휘는 코치 프레임의 여섯 관점이고(PRD §3 방어③ "6가지 관점은 라벨이 아님 — 기본값 비움·
   복수선택"), 그래서 기본값이 비어 있고 여러 개를 함께 고를 수 있다.
   ⚠️ 이 목록에 "기타" 를 더하지 말 것 — 기타가 생기는 순간 그 옆에 적을 칸이 필요해지고,
      그것이 곧 자유 텍스트다. 관점이 모자라면 관점을 늘리는 편이 맞다.
   ★ 컬럼 타입은 TEXT 지만 여기 없는 토큰은 400 이다 — 아래 parseReasons 가 유일한 문이고,
     그래서 이 칸에는 문장이 들어갈 수 없다. */
const VALID_REASON = ["건강", "입원", "가족", "이동", "우울·고립", "참여곤란"];

/* 본문 키 화이트리스트. 모르는 키는 무시하지 않고 **거절**한다 — 무시하면 화면이 memo 를
   보내고 저장됐다고 믿는 상태가 만들어진다(사용자에게는 성공으로 보인다).
   ★ memo 는 여기 없다. 통화 내용은 서버에 오지 않는다 — 담당자 브라우저에만 남는다. */
const ALLOWED_BODY_KEYS = new Set(["classId", "memberNo", "sessionDate", "action", "reasons"]);

/* 사유 배열 → 저장 문자열. 화이트리스트에 없는 토큰이 하나라도 있으면 던진다.
   저장 형태는 VALID_REASON 순서로 정렬한 쉼표 이음 — 같은 조합이 늘 같은 문자열이 되어야
   나중에 집계할 수 있다(자유 텍스트로는 집계가 되지 않는다). */
function parseReasons(v) {
  if (v === undefined || v === null || v === "") return null;
  if (!Array.isArray(v)) throw new Error("사유는 배열이어야 합니다.");
  if (v.length > VALID_REASON.length) throw new Error("사유가 너무 많습니다.");
  const set = new Set();
  for (const raw of v) {
    const t = String(raw || "").trim();
    if (!VALID_REASON.includes(t)) {
      throw new Error(`사유는 ${VALID_REASON.join("·")} 중에서만 고를 수 있습니다(받은 값: ${t.slice(0, 20)}).`);
    }
    set.add(t);
  }
  if (!set.size) return null;
  return VALID_REASON.filter((r) => set.has(r)).join(",");
}

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/* 사람 이력 조회 창·상한. 담당자가 보는 것은 "최근에 무슨 조치가 있었나" 이므로 반년이면 넉넉하고,
   그 이상을 화면에 쏟아 놓으면 개입 이력이 곧 관찰 기록이 된다(필요 최소 수집). */
const MEMBER_WINDOW_DAYS = 180;
const MEMBER_LIMIT = 50;

const toDto = (r) => ({
  id: r.id,
  classId: r.class_id,
  memberNo: r.member_no,
  sessionDate: r.session_date,
  action: r.action,
  /* 화면은 배열로 받는다 — 저장 형태(쉼표 이음)를 화면이 다시 쪼개게 하면 두 곳이 규칙을 갖는다. */
  reasons: r.reasons ? String(r.reasons).split(",") : [],
  recordedBy: r.recorded_by,
  recordedAt: r.recorded_at,
});

const SELECT_COLS = `id, class_id, member_no, session_date, action, reasons, recorded_by, recorded_at`;

/** 관문 3줄 — 기관 데이터 라우트가 전부 같은 모양으로 시작한다(attendance.js 관례). */
async function gate(c) {
  const u = await requireAdmin(c.env, c.req.raw);
  if (!u.ok) return { ok: false, res: c.json({ ok: false, error: u.error }, u.status) };
  const t = requireInst(u);
  if (!t.ok) return { ok: false, res: c.json({ ok: false, error: t.error }, t.status) };
  const d = dbFor(c.env, t);
  if (!d.ok) return { ok: false, res: c.json({ ok: false, error: d.error }, d.status) };
  /* pcMode 는 'pc' 일 때만 참이다 — 'pc-migrating' 은 bootstrap 이 D1 의 개입 기록을 가져가므로 아직 서버에 쓴다. */
  const dm = await readModeOr503(c.env, d.instId);
  if (!dm.ok) return { ok: false, res: c.json({ ok: false, error: dm.error, code: dm.code }, dm.status) };
  return { ok: true, u, db: d.db, instId: d.instId, pcMode: dm.mode === "pc", anyPc: isPcMode(dm.mode) };
}

/** S-4 — 종료 대기(이관 중) 수업의 개입은 pc-migrating·pc 어느 모드에서도 받지 않는다(이관 뒤 ack 가 지워 버린다). */
async function guardEnding(c, g, classId) {
  if (!g.anyPc || !classId) return null;
  const ending = await endingClasses(g.db, [classId]);
  if (!ending.length) return null;
  const e = classEnding(ending);
  return c.json({ ok: false, error: e.error, code: e.code, classIds: e.classIds }, 409);
}

/** pc 모드: 원본 PC 의 마지막 연결 시각(오프라인 표시용). */
async function pcLastSeen(db) {
  try { return (await db.one("SELECT last_seen_at FROM pc_sync_state WHERE id = 1"))?.last_seen_at || null; }
  catch { return null; }
}

export function registerInterventionRoutes(app) {
  app.get("/api/interventions", async (c) => {
    const g = await gate(c);
    if (!g.ok) return g.res;
    const db = g.db;

    const date = (c.req.query("date") || "").trim();
    const memberNo = (c.req.query("memberNo") || "").trim();
    if (date && memberNo) {
      return c.json({ ok: false, error: "date 와 memberNo 는 함께 쓸 수 없습니다." }, 400);
    }

    c.header("Cache-Control", "no-store");

    if (g.pcMode && memberNo) {
      /* ★ 조회 대행(부록 C-4). PC 가 전 기간을 답한다. 답이 없으면 offline + 마지막 연결 시각. */
      const r = await askPc(db, "interventions", { memberNo });
      if (r.replied) return c.json({ ok: true, source: "pc", memberNo, items: r.items });
      return c.json({ ok: true, source: "offline", memberNo, items: [], pcLastSeenAt: await pcLastSeen(db) });
    }

    if (memberNo) {
      const rows = await db.all(`
        SELECT ${SELECT_COLS} FROM absence_interventions
         WHERE member_no = ?1 AND deleted_at IS NULL
           AND session_date >= date('now', '-${MEMBER_WINDOW_DAYS} days')
         ORDER BY session_date DESC, recorded_at DESC
         LIMIT ${MEMBER_LIMIT}
      `, memberNo);
      return c.json({ ok: true, memberNo, items: rows.map(toDto) });
    }

    /* date 생략은 "오늘" 이다 — 화면이 매번 오늘 날짜를 계산해 보내면 자정 전후로
       프론트와 서버의 오늘이 갈린다(KST 계산 지점은 attendance.js 하나뿐이다). */
    const day = date || todayKst();
    if (!isIsoDate(day)) {
      return c.json({ ok: false, error: "date 는 YYYY-MM-DD 형식이어야 합니다." }, 400);
    }
    if (day > todayKst()) {
      return c.json({ ok: false, error: `아직 오지 않은 날짜(${day})는 조회할 수 없습니다.` }, 400);
    }

    if (g.pcMode) {
      const r = await askPc(db, "interventions", { date: day });
      if (r.replied) return c.json({ ok: true, source: "pc", date: day, items: r.items });
      return c.json({ ok: true, source: "offline", date: day, items: [], pcLastSeenAt: await pcLastSeen(db) });
    }

    const rows = await db.all(`
      SELECT ${SELECT_COLS} FROM absence_interventions
       WHERE session_date = ?1 AND deleted_at IS NULL
       ORDER BY recorded_at
    `, day);
    return c.json({ ok: true, date: day, items: rows.map(toDto) });
  });

  /* ═══ POST /api/interventions — { classId, memberNo, sessionDate, action, reasons? } ═══
     한 결석에 여러 줄이 정상이다(유선연락 → 보류 → 대면). UNIQUE 도 UPSERT 도 없다.
     reasons 는 없어도 된다(기본값 비움) — 조치만 한 번 눌러도 그대로 기록된다. */
  app.post("/api/interventions", async (c) => {
    const g = await gate(c);
    if (!g.ok) return g.res;
    const { u, db } = g;

    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "JSON 본문을 읽을 수 없습니다." }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ ok: false, error: "본문은 객체여야 합니다." }, 400);
    }

    const extra = Object.keys(body).filter((k) => !ALLOWED_BODY_KEYS.has(k));
    if (extra.length) {
      return c.json({
        ok: false,
        error: "이 서버는 개입 내용(메모)을 저장하지 않습니다 — 조치 종류만 기록됩니다. "
             + `허용되지 않은 항목: ${extra.join(", ")}`,
      }, 400);
    }

    const classId = String(body.classId || "").trim();
    const memberNo = String(body.memberNo || "").trim();
    const sessionDate = String(body.sessionDate || "").trim();
    const rawAction = String(body.action || "").trim();
    const action = LEGACY_ACTION[rawAction] || rawAction;
    let reasons;
    try {
      reasons = parseReasons(body.reasons);
    } catch (e) {
      return c.json({ ok: false, error: e.message }, 400);
    }

    if (!classId || !memberNo) {
      return c.json({ ok: false, error: "classId 와 memberNo 는 필수입니다." }, 400);
    }
    if (!VALID_ACTION.includes(action)) {
      return c.json({
        ok: false,
        error: `조치는 ${VALID_ACTION.join("·")} 중 하나여야 합니다.`,
      }, 400);
    }
    if (!isIsoDate(sessionDate)) {
      return c.json({ ok: false, error: "sessionDate 는 YYYY-MM-DD 형식이어야 합니다." }, 400);
    }
    const today = todayKst();
    if (sessionDate > today) {
      return c.json({
        ok: false,
        error: `아직 오지 않은 날짜(${sessionDate})의 개입은 기록할 수 없습니다. 오늘은 ${today} 입니다.`,
      }, 400);
    }

    /* 이 반의 활성 등록인지 확인 — 쓰기의 방어선이다. 이 기관 DB 안에서만 찾으므로
       남의 기관 회원번호는 여기서 404 로 떨어진다(dbFor 가 이미 DB 를 골랐다). */
    const enr = await db.one(
      "SELECT id FROM enrollments WHERE class_id = ?1 AND member_no = ?2 AND status = 'active' LIMIT 1",
      classId, memberNo,
    );
    if (!enr) return c.json({ ok: false, error: "이 반의 활성 등록이 아닙니다." }, 404);
    const ending = await guardEnding(c, g, classId);
    if (ending) return ending;

    if (g.pcMode) {
      /* ★ pc 모드 — D1 에 넣지 않고 사건만(ack 즉시 삭제). 어휘 검증은 위에서 그대로 통과했다.
         응답 id 는 opId 다 — PC 가 같은 id 로 저장하고, [취소] 는 그 id 로 intervention.delete 를 보낸다. */
      const opId = newOpId();
      const recordedAt = new Date().toISOString();
      const item = { id: opId, classId, memberNo, sessionDate, action, reasons: reasons ? reasons.split(",") : [], recordedBy: u.email || "", recordedAt };
      try {
        await db.batch(outboxStmts(db, [{ kind: "intervention.record", key: opId, opId, payload: { classId, memberNo, sessionDate, action, reasons: item.reasons, recordedBy: item.recordedBy, recordedAt } }]));
      } catch (e) {
        console.error("개입 사건 기록 실패:", e.message);
        return c.json({ ok: false, error: "개입 기록을 원본 PC 로 보내지 못했습니다. 담당자에게 알려 주십시오." }, 500);
      }
      c.header("Cache-Control", "no-store");
      return c.json({ ok: true, item, source: "pc" }, 201);
    }

    let inserted;
    try {
      const r = await db.run(`
        INSERT INTO absence_interventions (class_id, member_no, session_date, action, reasons, recorded_by)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      `, classId, memberNo, sessionDate, action, reasons, u.email || "");
      /* D1 은 meta.last_row_id 를 준다. last_insert_rowid() 를 별도 질의로 부르면
         같은 연결에서 다른 쓰기가 끼어들 여지가 생긴다. */
      const id = r?.meta?.last_row_id;
      inserted = await db.one(`SELECT ${SELECT_COLS} FROM absence_interventions WHERE id = ?1`, id);
    } catch (e) {
      /* 표가 없는 배포(이행 SQL 미적용)가 여기로 온다. 원인을 알려 주는 편이 낫다 —
         화면은 이 문구를 그대로 alert 에 띄운다. */
      console.error("개입 기록 저장 실패:", e.message);
      return c.json({ ok: false, error: "개입 기록을 저장하지 못했습니다. 담당자에게 알려 주십시오." }, 500);
    }

    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, item: toDto(inserted) }, 201);
  });

  app.delete("/api/interventions/:id", async (c) => {
    const g = await gate(c);
    if (!g.ok) return g.res;
    const db = g.db;

    if (g.pcMode) {
      /* ★ pc 모드 — id 는 PC 의 것(opId). 서버는 존재를 알 수 없으니 사건만 적는다(ack 즉시 삭제). */
      const rawId = String(c.req.param("id") || "").trim();
      if (!rawId || rawId.length > 64 || !/^[A-Za-z0-9_.:-]+$/.test(rawId)) {
        return c.json({ ok: false, error: "개입 기록 id 가 올바르지 않습니다." }, 400);
      }
      try {
        await db.batch(outboxStmts(db, [{ kind: "intervention.delete", key: rawId, payload: { deletedAt: new Date().toISOString(), deletedBy: g.u.email || "" } }]));
      } catch (e) {
        console.error("개입 취소 사건 기록 실패:", e.message);
        return c.json({ ok: false, error: "개입 기록 취소를 원본 PC 로 보내지 못했습니다. 담당자에게 알려 주십시오." }, 500);
      }
      c.header("Cache-Control", "no-store");
      return c.json({ ok: true, id: rawId, source: "pc" });
    }

    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ ok: false, error: "개입 기록 id 가 올바르지 않습니다." }, 400);
    }
    if (g.anyPc) {
      const row = await db.one("SELECT class_id FROM absence_interventions WHERE id = ?1", id);
      const ending = await guardEnding(c, g, row?.class_id);
      if (ending) return ending;
    }

    let r;
    try {
      r = await db.run(`
        UPDATE absence_interventions
           SET deleted_at = ${NOW}, updated_at = ${NOW}, row_version = row_version + 1
         WHERE id = ?1 AND deleted_at IS NULL
      `, id);
    } catch (e) {
      console.error("개입 기록 취소 실패:", e.message);
      return c.json({ ok: false, error: "개입 기록을 취소하지 못했습니다. 담당자에게 알려 주십시오." }, 500);
    }
    const changed = r?.meta?.changes ?? 0;
    if (!changed) return c.json({ ok: false, error: "해당 개입 기록이 없습니다." }, 404);

    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, id });
  });
}
