import { scheduledOn } from "./schedule.js";
import { pcEmit, attendanceEvents } from "./pc-outbox.js";   /* ★ PC 원본 — 받은편지함 사건 1줄 */
// 출석부 관련 라우트 — backend-base/api/src/functions 의 classes.mjs · roster.mjs · attendance.mjs 를
// Cloudflare Workers + D1 으로 이식한 것. 응답 계약(필드명·구조)은 원본과 동일하게 유지했다.
//
//   · 이름 있는 파라미터(@id) → 위치 인자(?)  — D1 은 이름 있는 파라미터를 지원하지 않는다
//   · MERGE → INSERT ... ON CONFLICT(enrollment_id, round_no, session_date) DO UPDATE  — SQLite 에 MERGE 가 없다.
//     ★ 2026-11-11 유일 키에 날짜를 넣었다(원본은 UNIQUE(enrollment_id, round_no)) — 같은 주 보강이 정규 회차와
//       번호가 같아도 날짜가 달라 따로 남는다(sql/migrate-d1-attendance-makeup.sql).
//   · SYSUTCDATETIME() → strftime('%Y-%m-%dT%H:%M:%fZ','now')
//   · 여러 행 저장은 D1 batch() 로 묶는다 — D1 은 대화형 트랜잭션이 없고 batch 가 유일한 원자 단위다.
//
//   · 기관 구분은 SQL 이 아니라 **연결**이 한다. 라우트 첫머리에서 dbFor(env, t) 로 그 기관
//     D1 바인딩을 고르고, 그 뒤 질의는 전부 그 DB 안에서만 돈다. D1 바인딩을 직접 만지는
//     파일은 db.js 하나뿐이다.
//   · 로그인이 필요한 라우트의 기관은 **언제나 자격증명에서** 나온다(requireInst).
//     주소(slug)는 로그인 없이 열리는 "오늘의 수업" 한 곳에서만 기관을 정한다.
//   · 바인딩을 못 찾으면 503 이다 — 기본 DB 로 조용히 떨어지지 않는다(폴백이 있으면 바인딩을
//     빠뜨린 기관이 남의 기관 DB 에 쓰기 시작하고, 그 사고는 되돌릴 수 없다).
import { requireUser, requireActor, requireInst } from "./auth.js";
import { MODE } from "./control.js";
import { dbFor } from "./db.js";
/* 반복주기 두 칸이 아직 없는 기관 DB(이행 전 · 새로 연 기관)에서도 이 라우트들이 죽지 않게 한다.
   판정과 기본값은 class-schema.js 한 곳에만 있다 — 그 파일 머리 주석에 이유를 적어 두었다. */
import { hasRecurrenceColumns, recurrenceSelect, withRecurrenceDefaults, withRecurrenceDefaultsAll } from "./class-schema.js";
import { tenantFromSlug, openInstitution } from "./tenant.js";
import { notifyStaffAbsence } from "./push.js";
import { openNames } from "./namebox.js";

const VALID_STATUS = ["출석", "결석", "공결"];
const isClearRequest = (v) => v === "" || v === null;
const DAY_CHARS = ["월", "화", "수", "목", "금", "토", "일"];
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

function toClassDto(row) {
  return {
    id: row.id, name: row.name, term: row.term, day: row.day, time: row.time, recurrence:row.recurrence||"weekly", anchorDate:row.anchor_date||"",
    startTime: row.start_time, endTime: row.end_time, place: row.place,
    tch: row.tch, mgr: row.mgr, cap: row.cap, enr: row.enr, wait: row.wait,
    /* ★ S3(2026-10-13) — 수업 저장의 기대 버전. 화면이 저장할 때 baseUpdatedAt 으로 되돌려 보낸다
       (catalog.js upsertClasses). 칸이 없던 응답을 받던 구 화면은 보내지 않으므로 예전처럼 통과한다. */
    updatedAt: row.updated_at || undefined,
  };
}

export function todayKst() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function isIsoDate(v) {
  if (typeof v !== "string" || !ISO_DATE_RE.test(v)) return false;
  const d = new Date(v + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/* ★ 2026-10-29 [1-1] — 회차 번호 공식. 화면(deploy/index.html)의 roundNoOf() 와 **글자 그대로 같은 식**이다
   (2026-01-01 부터 7일 단위, 1 부터). 매주·격주 수업 모두 이 식을 쓴다 — 격주는 날짜가 14일 간격이라
   회차 번호가 2씩 뛸 뿐 겹치지 않는다(화면 putAttendance 도 daily 가 아니면 이 식 하나만 쓴다).
   관리자가 아닌 요청은 클라이언트가 보낸 roundNo 를 믿지 않고 이 값과 맞는지 본다. */
const ROUND_EPOCH_UTC = Date.UTC(2026, 0, 1);
export function roundNoOfDate(iso) {
  const p = String(iso || "").split("-").map(Number);
  if (p.length !== 3 || !p[0] || !p[1] || !p[2]) return 0;
  return Math.floor((Date.UTC(p[0], p[1] - 1, p[2]) - ROUND_EPOCH_UTC) / 86400000 / 7) + 1;
}
export const PAST_ROUND_MSG = "지난 회차 기록은 관리자만 고칠 수 있습니다.";

function describe(v) {
  const kind = Array.isArray(v) ? "배열" : v === null ? "null" : typeof v;
  let text;
  try { text = JSON.stringify(v); } catch { text = String(v); }
  if (text === undefined) text = String(v);
  if (text.length > 60) text = text.slice(0, 60) + "…";
  return `${text} (${kind})`;
}

export function registerAttendanceRoutes(app) {
  app.get("/api/classes", async (c) => {
    const u = await requireUser(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
    const t = requireInst(u);
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    const d = dbFor(c.env, t);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);

    const ready = await hasRecurrenceColumns(d.db, d.binding);
    const results = await d.db.all(`
      SELECT id, name, term, day, time, start_time, end_time, place, tch, mgr, cap, enr, wait, updated_at${recurrenceSelect(ready)}
        FROM classes ORDER BY day, time, name
    `);
    c.header("Cache-Control", "no-store");
    /* 칸이 없는 DB 면 여기서 'weekly' 가 채워진다 — toClassDto 가 내는 모양은 두 상태에서 같다. */
    return c.json({ ok: true, classes: withRecurrenceDefaultsAll(results).map(toClassDto) });
  });

  app.get("/api/public/:slug/classes", async (c) => {
    const t = await tenantFromSlug(c.env, c.req.param("slug"), { gate: c.req.raw });   /* 접속 IP 고정(iplock.js) */
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    const d = dbFor(c.env, t);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);

    const dayChar = DAY_CHARS[(new Date(Date.now() + 9 * 60 * 60 * 1000).getUTCDay() + 6) % 7];
    /* ★ 여기가 가장 먼저 깨지는 자리다 — 로그인 전 공개 화면이라 아무도 인증을 통과하지
       못한 상태에서도 열리고, 태블릿을 든 강사가 아침에 처음 보는 화면이 이것이다.
       칸이 없는 DB 에서 이 한 줄이 던지면 기관 전체가 "수업이 없습니다" 로 보인다. */
    const ready = await hasRecurrenceColumns(d.db, d.binding);
    const results = withRecurrenceDefaultsAll(await d.db.all(
      `SELECT id, name, day, time, place, cap, enr${recurrenceSelect(ready)} FROM classes ORDER BY time, name`,
    ));
    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true, day: dayChar,
      /* 로그인 전 화면이 "여기가 어느 기관인지" 를 띄울 수 있게 함께 내려준다 —
         수업 목록만 오면 태블릿을 든 강사가 남의 기관 주소를 열어 놓고도 알 수 없다. */
      institution: openInstitution(t.inst),
      /* ★ 학사일정으로 거르지 않는다 — 프런트 renderPublic() 의 오늘 수업 카드와 **같은 판정(주기만)**
         이어야 로그아웃 공개 화면과 로그인 화면이 방학 중 같은 목록을 보여 준다(2026-09-16).
         ★ 칸이 없는 DB 에서는 위에서 recurrence 가 전부 'weekly' 로 채워져 들어온다. 그러면
           scheduledOn() 은 daily·biweekly 가지를 타지 않고 요일 비교('일월화수목금토'[요일] === r.day)
           만 하게 되는데, 그것이 **반복주기가 도입되기 전의 판정과 글자 그대로 같다.** 즉 이행 전
           기관은 이 화면에서 도입 전과 똑같은 목록을 본다 — 빈 목록도, 다른 목록도 아니다. */
      classes: results.filter(r=>scheduledOn(r,todayKst())).map((r) => ({
        id: r.id, name: r.name, day: r.day, time: r.time, recurrence:r.recurrence, anchorDate:r.anchor_date||"",
        place: r.place || "", cap: r.cap || 0, enr: r.enr || 0,
      })),
    });
  });

  /* 옛 경로. 삭제하지 않고 남겨 안내만 한다 — 그냥 지우면 구버전 프론트가 Hono 기본 404
     (본문 없는 Not Found)를 받아, 무엇이 잘못됐는지 아무도 모른 채 화면만 비게 된다. */
  app.get("/api/public/classes", (c) =>
    c.json({ ok: false, error: "기관 주소가 필요합니다. /<기관주소> 로 접속해 주세요." }, 404));

  app.get("/api/classes/:id/roster", async (c) => {
    const u = await requireActor(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
    const t = requireInst(u);
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    const d = dbFor(c.env, t);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    const db = d.db;

    const admin = u.mode === MODE.ADMIN;
    const classId = c.req.param("id");
    if (u.kind === "tch" && u.classId !== classId) {
      return c.json({ ok: false, error: "이 코드로는 다른 수업의 출석부를 열 수 없습니다." }, 403);
    }

    const ready = await hasRecurrenceColumns(db, d.binding);
    const cls = withRecurrenceDefaults(await db.one(`
      SELECT id, name, term, day, time, start_time, end_time, place, tch, mgr, cap, enr, wait, updated_at${recurrenceSelect(ready)}
        FROM classes WHERE id = ?1 LIMIT 1
    `, classId));
    if (!cls) return c.json({ ok: false, error: "해당 id 의 수업이 없습니다." }, 404);

    /* ★ 2026-09-11 — ORDER BY m.name 을 뺐다. m.name 은 이제 **암호문**이라
       SQL 이 정렬하면 뜻 없는 순서가 나온다. 가나다순은 복호한 뒤 openNames 가 매긴다.
       SQL 의 정렬은 회원번호로 고정해 둔다 — 복호 실패 행의 순서도 정해져 있어야 한다. */
    const rosterRows = await db.all(`
      SELECT e.id AS enrollment_id, m.member_no, m.name, m.phone_tail
        FROM enrollments e
        JOIN members m ON m.member_no = e.member_no
       WHERE e.class_id = ?1 AND e.status = 'active'
       ORDER BY m.member_no
    `, classId);
    /* 이름을 되살리는 곳은 이 한 줄뿐이다. 여기 닿은 요청은 이미 기관 인증을
       통과했다 — 강사코드(u.kind === "tch", 위에서 수업 일치까지 확인) 또는
       관리자 로그인. 그 밖의 누구에게도 이름이 나가지 않는다. */
    const roster = await openNames(c.env, rosterRows, d.instId);

    // 강사는 당일 회차만 — 원본의 AT TIME ZONE 대신 KST 날짜를 인자로 넘긴다.
    const hist = admin
      ? await db.all(`
          SELECT e.member_no, a.round_no, a.session_date, a.status, a.recorded_at
            FROM attendance a JOIN enrollments e ON e.id = a.enrollment_id
           WHERE e.class_id = ?1 ORDER BY a.round_no
        `, classId)
      : await db.all(`
          SELECT e.member_no, a.round_no, a.session_date, a.status, a.recorded_at
            FROM attendance a JOIN enrollments e ON e.id = a.enrollment_id
           WHERE e.class_id = ?1 AND a.session_date = ?2 ORDER BY a.round_no
        `, classId, todayKst());

    const histByMember = new Map();
    for (const h of hist) {
      const list = histByMember.get(h.member_no) || [];
      list.push({ roundNo: h.round_no, sessionDate: h.session_date, status: h.status, recordedAt: h.recorded_at });
      histByMember.set(h.member_no, list);
    }

    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true,
      scope: admin ? "all" : "today",
      class: toClassDto(cls),
      roster: roster.map((r) => ({
        enrollmentId: r.enrollment_id,
        memberNo: r.member_no,
        name: r.name,
        /* 이 행의 이름이 아직 평문인가(이관 전) · 복호가 깨졌는가. 화면이 경고를
           띄울 수 있게 내려보낸다. 이름 자체는 위 name 하나뿐이다. */
        nameSealed: r.nameSealed,
        nameBroken: r.nameBroken || undefined,
        /* 전화 뒷자리는 담당자(관리자)에게만. 코드로 들어온 강사 화면에는 애초에 내려보내지 않는다 —
           화면에서 감추는 것만으로는 응답을 열어 보면 보인다(F14 가 그렇게 났다). */
        phoneTail: admin ? r.phone_tail : undefined,
        history: histByMember.get(r.member_no) || [],
      })),
    });
  });

  app.put("/api/attendance", async (c) => {
    const u = await requireActor(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
    const t = requireInst(u);
    if (!t.ok) {
      return c.json({ ok: false, error: "개발자 모드는 기관 데이터를 수정할 수 없습니다." }, t.status);
    }
    const d = dbFor(c.env, t);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    const db = d.db;

    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "JSON 본문을 읽을 수 없습니다." }, 400);
    }
    for (const f of ["classId", "roundNo", "sessionDate", "rows"]) {
      if (body?.[f] === undefined || body?.[f] === null) {
        return c.json({ ok: false, error: `필수 항목 누락: ${f}` }, 400);
      }
    }
    if (!isIsoDate(body.sessionDate)) {
      return c.json({
        ok: false,
        error: `sessionDate 는 "YYYY-MM-DD" 형식의 날짜 문자열 하나여야 합니다 — 받은 값: ${describe(body.sessionDate)}. `
             + "한 번의 저장은 한 회차만 다룹니다(여러 날짜를 배열로 보낼 수 없습니다).",
      }, 400);
    }
    /* roundNo 도 형태부터 본다. Number("") 는 0, Number(true) 는 1 이라 그냥 Number() 하면
       엉뚱한 회차에 덮어쓴다 — 숫자이거나 숫자 문자열일 때만 받는다. */
    const rawRound = body.roundNo;
    let roundNo = typeof rawRound === "number" ? rawRound
      : (typeof rawRound === "string" && rawRound.trim() !== "" ? Number(rawRound) : NaN);
    if (!Number.isInteger(roundNo) || roundNo < 0) {
      return c.json({
        ok: false,
        error: `roundNo 는 0 이상의 정수여야 합니다 — 받은 값: ${describe(body.roundNo)}`,
      }, 400);
    }
    if (!Array.isArray(body.rows) || body.rows.length === 0) {
      return c.json({ ok: false, error: "rows 는 비어 있지 않은 배열이어야 합니다." }, 400);
    }
    for (const row of body.rows) {
      if (!row?.memberNo) {
        return c.json({ ok: false, error: `rows 항목 오류: memberNo 가 없습니다 — ${describe(row)}` }, 400);
      }
      /* 빈 값("" · null)은 삭제 요청이라 여기서 통과시킨다(C2). 그 밖의 값은 그대로 400 이다 —
         모르는 상태를 조용히 무시하면 화면과 D1 이 또 어긋난다. */
      /* ★ S3 — 기대 버전. 이 칸을 마지막으로 본 때의 기록시각("" = 기록 없음). 문자열만 받는다. */
      if (row.baseRecordedAt !== undefined && row.baseRecordedAt !== null && typeof row.baseRecordedAt !== "string") {
        return c.json({ ok: false, error: `rows 항목 오류: memberNo=${row.memberNo}, baseRecordedAt 은 문자열이어야 합니다 — ${describe(row.baseRecordedAt)}` }, 400);
      }
      if (!isClearRequest(row.status) && !VALID_STATUS.includes(row.status)) {
        return c.json({
          ok: false,
          error: `rows 항목 오류: memberNo=${row.memberNo}, status=${describe(row.status)} `
               + `(허용값: ${VALID_STATUS.join("/")} · 빈 값 "" 은 그 회차 기록 삭제)`,
        }, 400);
      }
    }

    if (u.kind === "tch" && String(body.classId) !== u.classId) {
      return c.json({ ok: false, error: "이 코드로는 다른 수업의 출석을 저장할 수 없습니다." }, 403);
    }
    const today = todayKst();
    if (body.sessionDate > today) {
      return c.json({
        ok: false,
        error: `아직 오지 않은 날짜(${body.sessionDate})의 출결은 저장할 수 없습니다. 오늘은 ${today} 입니다.`,
      }, 400);
    }
    if (u.mode === MODE.USER && body.sessionDate !== today) {
      return c.json(
        { ok: false, error: `당일(${today}) 출석만 저장할 수 있습니다. 지난 회차 수정은 관리자에게 요청하십시오.` },
        403,
      );
    }

    const ready = await hasRecurrenceColumns(db, d.binding);
    const cls = withRecurrenceDefaults(await db.one(
      `SELECT id, name, day${recurrenceSelect(ready)} FROM classes WHERE id = ?1 LIMIT 1`, body.classId));
    if (!cls) return c.json({ ok: false, error: "해당 classId 의 수업이 없습니다." }, 404);
    /* ★ 여기서 보는 것은 **반복 주기**뿐이다(schedule.js 의 scheduledOn). 학기·방학은 보지 않는다 —
       의도된 것이다. 기관은 방학에도 보강을 하고, 그 출석은 여기 말고 들어갈 자리가 없다.
       판단 근거는 schedule.js 머리 주석에 적어 두었다. "프런트는 막는데 서버는 안 막는다" 는
       구멍이 아니라, 프런트가 과했던 것을 2026-09-16 에 프런트 쪽에서 되돌린 결과다.
       ★ 칸이 없는 DB 면 recurrence 가 'weekly' 로 채워져 아래 두 줄이 **둘 다 그냥 지나간다** —
         예정일 검사도 건너뛰고 회차 번호도 그대로다. 반복주기 도입 전의 저장 경로와 같다. */
    if(cls.recurrence!=='weekly'&&!scheduledOn(cls,body.sessionDate))return c.json({ok:false,error:'이 수업의 예정일이 아닙니다.'},400);
    if(cls.recurrence==='daily')roundNo=Number(body.sessionDate.replaceAll('-',''));

    /* ═══ ★ 2026-10-29 [1-1] 관리자가 아닌 요청의 회차는 서버가 날짜에서 정한다 ═══════════════
       예전에는 위 날짜 검사(오늘만)만 하고 roundNo 는 받은 값 그대로 썼다. 그래서 강사 출입증·직원이
       "오늘 날짜 + 지난 회차 번호" 를 보내면 ON CONFLICT 가 지난 회차 행을 덮고 session_date 까지
       오늘로 옮겼고, 빈 상태(삭제)로는 지난 행을 지울 수 있었다. 이제:
         · daily  — 바로 위 서버 재계산을 그대로 쓴다(받은 값은 무시 — 예전과 같다).
         · 매주·격주 — roundNoOfDate(sessionDate) 와 다르면 400.
         · 아래 쓰기(upsert·DELETE)에는 "기존 행의 session_date 가 요청 날짜와 같을 때만" 조건을 건다.
           막히면 403 PAST_ROUND_MSG. 관리자는 이 조건 없이 예전처럼 지난 회차를 정정한다.
       다른 주의 보강은 그 주의 회차 번호가 비어 있으므로 그대로 저장된다.
       ★ 2026-11-11 같은 주 보강 — 유일 키가 (등록, 회차, 날짜)라 정규·보강 행이 따로 남는다. 아래 읽기·쓰기는 전부
         "이 회차 + 이 날짜" 의 행만 본다. 관리자가 아니면 날짜가 오늘뿐이므로 다른 날짜의 행은 구조적으로 닿지 않는다. */
    const admin = u.mode === MODE.ADMIN;
    if (!admin && cls.recurrence !== 'daily') {
      const expected = roundNoOfDate(body.sessionDate);
      if (roundNo !== expected) {
        return c.json({
          ok: false, code: "ROUND_MISMATCH",
          error: `회차 번호(${roundNo})가 날짜(${body.sessionDate})의 회차(${expected})와 맞지 않습니다. 화면을 새로 고친 뒤 다시 저장해 주십시오.`,
        }, 400);
      }
    }

    const enr = await db.all(
      "SELECT e.id AS enrollment_id, e.member_no FROM enrollments e WHERE e.class_id = ?1 AND e.status = 'active'",
      body.classId,
    );
    const byMemberNo = new Map(enr.map((r) => [r.member_no, r.enrollment_id]));

    /* ★ [1-1] 관리자가 아니면, 이 회차 번호에 **다른 날짜**의 행이 이미 있는 회원은 건드릴 수 없다.
       쓰기 전에 먼저 거른다 — 아무것도 쓰지 않고(pcEmit 사건도 만들지 않고) 403. 쓰기 자체에도
       같은 조건을 걸어 두었으므로(아래) 확인과 쓰기 사이 경합은 쓴 뒤 다시 읽어 잡는다. */
    const pastReply = (memberNos) => c.json({ ok: false, code: "PAST_ROUND", error: PAST_ROUND_MSG, memberNos }, 403);
    const pastOf = (cur, memberNos) => memberNos.filter((no) => {
      const now = cur.get(no);
      return now && now.sessionDate !== body.sessionDate;
    });
    const touched = body.rows.map((r) => r.memberNo).filter((no) => byMemberNo.has(no));

    /* ═══ ★ S3(2026-10-13) 낙관적 동시성 ═══════════════════════════════════════
       예전에는 row_version 을 올리기만 하고 비교하지 않아, 두 사람이 같은 칸을 고치면 나중 사람이
       앞사람 값을 **모른 채** 덮었다. 이제 행마다 baseRecordedAt(그 사람이 화면에서 본 기록시각,
       "" = 기록 없음)을 보내면 지금 값과 비교해, 다르면 아무것도 쓰지 않고 409 와 지금 값을 준다.
       · 버전 토큰은 recorded_at 이다 — 쓸 때마다 밀리초로 바뀌고, 지웠다 다시 쓴 행도 값이 달라진다
         (row_version 은 지웠다 다시 넣으면 1 로 돌아가 같은 값이 될 수 있다).
       · 보내려는 값이 이미 지금 값과 같으면 충돌로 보지 않는다(둘이 같은 결론을 낸 것이다).
       · baseRecordedAt 을 안 보내는 구 화면·일괄 제출·폴더 동기화는 예전처럼 그냥 쓴다(하위호환). */
    const guarded = body.rows.filter((r) => typeof r.baseRecordedAt === "string" && byMemberNo.has(r.memberNo));
    const readCurrent = async () => new Map((await db.all(`
      SELECT e.member_no, a.status, a.recorded_at, a.session_date
        FROM attendance a JOIN enrollments e ON e.id = a.enrollment_id
       WHERE e.class_id = ?1 AND a.round_no = ?2 AND a.session_date = ?3
    `, body.classId, roundNo, body.sessionDate)).map((r) => [r.member_no, { status: r.status || "", recordedAt: r.recorded_at || "", sessionDate: r.session_date || "" }]));
    const conflictsOf = (cur, rows, phase) => rows.filter((r) => {
      const now = cur.get(r.memberNo) || { status: "", recordedAt: "" };
      const want = isClearRequest(r.status) ? "" : r.status;
      if (now.status === want) return false;                    /* 같은 결론 — 충돌 아님 */
      return phase === "before" ? now.recordedAt !== r.baseRecordedAt : true;
    }).map((r) => {
      const now = cur.get(r.memberNo) || { status: "", recordedAt: "" };
      return { memberNo: r.memberNo, status: now.status, recordedAt: now.recordedAt };
    });
    const conflictReply = (conflicts) => c.json({
      ok: false, conflict: true,
      error: "다른 사람이 먼저 이 칸을 바꿨습니다. 지금 값으로 다시 보여 드립니다 — 확인한 뒤 다시 눌러 주십시오.",
      conflicts,
    }, 409);
    if (!admin && touched.length) {
      const past = pastOf(await readCurrent(), touched);
      if (past.length) return pastReply(past);
    }
    if (guarded.length) {
      const pre = conflictsOf(await readCurrent(), guarded, "before");
      if (pre.length) return conflictReply(pre);
    }
    const guardOf = new Map(guarded.map((r) => [r.memberNo, r.baseRecordedAt]));

    const stmts = [];
    const saved = [];
    const deleted = [];
    const skipped = [];
    for (const row of body.rows) {
      const enrollmentId = byMemberNo.get(row.memberNo);
      if (!enrollmentId) { skipped.push({ memberNo: row.memberNo, reason: "이 반의 활성 등록이 아님" }); continue; }

      const base = guardOf.get(row.memberNo);   /* 있으면 쓰기 자체에도 조건을 건다(확인과 쓰기 사이 경합) */
      if (isClearRequest(row.status)) {
        /* 조건은 둘이 겹칠 수 있다 — S3 기대 버전(base), [1-1] 같은 날짜(관리자 아님). */
        /* ★ 2026-11-11 지우는 것은 언제나 "이 회차 + 이 날짜" 의 행이다. 관리자만 날짜 없는 옛 행(NULL)도 함께 지운다 —
           NULL 행은 새 쓰기가 만들지 않고, 지울 길이 없으면 관리자도 못 치운다. */
        const conds = ["enrollment_id = ?1", "round_no = ?2"], args = [enrollmentId, roundNo, body.sessionDate];
        conds.push(admin ? "(session_date = ?3 OR session_date IS NULL)" : "session_date = ?3");
        if (base !== undefined) { args.push(base); conds.push(`COALESCE(recorded_at, '') = ?${args.length}`); }
        stmts.push(db.stmt(`DELETE FROM attendance WHERE ${conds.join(" AND ")}`, ...args));
        deleted.push(row.memberNo);
        continue;
      }

      const upConds = [];
      if (base !== undefined) upConds.push("COALESCE(attendance.recorded_at, '') = ?6");
      if (!admin) upConds.push("COALESCE(attendance.session_date, '') = excluded.session_date");

      stmts.push(
        db.stmt(`
          INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at, recorded_by)
          VALUES (?1, ?2, ?3, ?4, ${NOW}, ?5)
          ON CONFLICT(enrollment_id, round_no, session_date) DO UPDATE SET
            status = excluded.status,
            session_date = excluded.session_date,
            recorded_at = excluded.recorded_at,
            recorded_by = excluded.recorded_by,
            row_version = row_version + 1
          ${upConds.length ? "WHERE " + upConds.join(" AND ") : ""}
        `, enrollmentId, roundNo, body.sessionDate, row.status, u.email, ...(base === undefined ? [] : [base])),
      );
      saved.push(row.memberNo);
    }

    /* ★ PC 원본(2026-10-13) — pc 모드면 사건(attendance.set/clear)을 **같은 batch** 에 끼운다. server 모드면
       stmts 를 건드리지 않는다(pc-outbox.js). 종료 대기 수업이면 409 CLASS_ENDING. */
    const pc = await pcEmit(c.env, d, stmts, attendanceEvents({ classId: body.classId, sessionDate: body.sessionDate, roundNo, email: u.email, byMemberNo, rows: body.rows, isClear: isClearRequest }), { classIds: [body.classId] });
    if (!pc.ok) return c.json({ ok: false, error: pc.error, code: pc.code }, pc.status);

    // D1 은 대화형 트랜잭션이 없다 — batch() 가 유일한 원자 단위라 한 번에 묶어 보낸다.
    // 삭제도 같은 묶음에 넣는다: 한 번의 저장은 전부 반영되거나 전부 안 되거나여야 한다.
    if (stmts.length) await db.batch(stmts);

    /* 쓴 뒤 지금 값을 다시 읽는다 — 화면이 다음 저장의 기대 버전으로 쓸 versions 를 주고,
       조건부 쓰기가 경합에 져서 안 써졌으면(확인과 쓰기 사이에 누가 끼어들었으면) 409 로 알린다. */
    const after = await readCurrent();
    const versions = {};
    for (const no of [...saved, ...deleted]) versions[no] = (after.get(no) || { recordedAt: "" }).recordedAt;
    if (!admin) {
      /* 확인과 쓰기 사이에 다른 날짜의 행이 끼어들어 조건부 쓰기가 막혔으면 여기서 드러난다. */
      const past = pastOf(after, [...saved, ...deleted]);
      if (past.length) return pastReply(past);
    }
    if (guarded.length) {
      const lost = conflictsOf(after, guarded, "after");
      if (lost.length) return conflictReply(lost);
    }

    let ctx = null;
    try { ctx = c.executionCtx; } catch { ctx = null; }
    const notify = () => notifyStaffAbsence(c.env, db, {
      classId: body.classId,
      sessionDate: body.sessionDate,
    }).catch((e) => console.error("직원 푸시 알림 실패(무시):", e?.message || e));
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(notify());
    else notify();   /* 시험 환경처럼 executionCtx 가 없을 때는 그냥 띄워 둔다 */

    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true, saved, deleted, skipped, versions,
      skippedMemberNos: skipped.map((x) => x.memberNo),
      smsQueued: false,
    });
  });
}

export { DAY_CHARS };
