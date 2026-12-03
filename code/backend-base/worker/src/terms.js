// ═══════════════════════════════════════════════════════════════════════════
//   학사일정(학기·방학) — 기관 공통 학기 + 수업별 예외의 정본 자리 (2026-09-16)
//
//   그전까지 출석부의 날짜 판정(학기 밖·방학은 회차를 만들지 않는다)은 담당자 브라우저
//   localStorage 에만 있었다(deploy/index.html 의 STORE termCalendar 키). 같은 기관의 다른
//   직원 PC 에서는 학기를 등록해도 보이지 않았고, 브라우저 저장소를 비우면 사라졌다.
//
//   ★ 이 파일은 PUT /api/classes 를 **건드리지 않는다.** catalog.js 의 UPSERT 는
//     "키가 없는 열만 COALESCE 로 보존" 하는 계약이라, 학사일정을 그 본문에 실으면
//     빈 값 하나가 D1 의 수업 데이터를 지운다(deploy/index.html 4320절 경고).
//     그래서 학사일정은 **자기 경로(/api/terms)** 로만 오간다. 화면의 termCalendar 한 덩어리가
//     그대로 한 번에 오가므로, 수업 저장과 학사일정 저장이 서로의 열을 밟을 일이 없다.
//
//   ★ 보존 계약(이 파일의 것):
//     · body 에 `terms` 키가 **없으면** 학기 표를 한 줄도 건드리지 않는다.
//     · body 에 `classOverrides` 키가 **없으면** 수업별 예외를 한 줄도 건드리지 않는다.
//     · 둘 다 없으면 400 — "아무것도 안 바꿨는데 200" 은 저장된 줄 알게 만드는 가장 나쁜 응답이다.
//     · 키가 **있으면** 그 목록이 곧 전부다(보낸 것만 남고 나머지는 지워진다). 화면이 언제나
//       달력 한 벌을 통째로 들고 있기 때문이고, 부분 갱신으로 두면 "학기 삭제" 를 표현할 길이 없다.
//
//   ★ 권한: 읽기는 로그인한 사람 + 강사 출입증(requireActor). 출석부 날짜 판정은 강사 화면도
//     같은 값을 써야 한다 — 관리자만 읽게 하면 강사 화면만 옛 판정으로 돈다.
//     다만 **범위는 좁힌다** — 출입증(kind:"tch")에게 나가는 classOverrides 는 그 출입증의
//     수업 하나뿐이다(narrowCalendarToClass). 기관 공통 terms 는 그대로 준다.
//     같은 출입증에 대해 attendance.js 의 출석부가 이미 수업을 잠그므로(118절) 기준을 맞춘 것이다.
//     쓰기는 관리자(MODE.ADMIN)뿐이다.
//     ※ 요청서의 'pm' 역할은 이 서버에 없다. 모드는 dev/adm/user 셋뿐이다(control.js MODE).
//
//   ★ 표가 아직 없는 배포(원격 이행 전)에서도 500 을 내지 않는다 — policy.js readPolicy 와
//     같은 방식으로 try/catch 로 감싸 빈 달력을 돌려준다. 화면은 그때 로컬 저장만 쓴다.
// ═══════════════════════════════════════════════════════════════════════════
import { requireActor, requireAdmin, requireInst } from "./auth.js";
import { pcEmit, termsEvent } from "./pc-outbox.js";   /* ★ PC 원본 — 받은편지함 사건 1줄 */
import { MODE } from "./control.js";
import { dbFor } from "./db.js";

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/* 상한. 값 자체에 뜻이 있는 숫자가 아니라 "사람이 손으로 넣는 양" 의 한계다 —
   화면(관리 설정)에서 한 줄씩 추가하는 물건이라 이 정도를 넘으면 실수이거나 공격이다. */
export const TERM_LIMITS = {
  terms: 40,          /* 기관 공통 학기 수 */
  breaks: 40,         /* 한 학기·한 수업의 방학 구간 수 */
  overrides: 2000,    /* 수업별 예외 수(수업 수보다 클 이유가 없다) */
  name: 60,           /* 학기명·방학명 글자 수 */
  id: 64,             /* 학기 id·수업 id 글자 수 */
};

/** 화면(deploy/index.html validScheduleDate)과 **같은 잣대**. 달라지면 한쪽만 통과하는 값이 생긴다. */
export function validScheduleDate(value) {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(value + "T00:00:00Z"))
    && new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value;
}

const str = (v) => (v === null || v === undefined ? "" : String(v));

function checkBreaks(list, where, winStart, winEnd) {
  if (!Array.isArray(list)) return { ok: false, error: `${where}: 방학 목록이 배열이 아닙니다.` };
  if (list.length > TERM_LIMITS.breaks) {
    return { ok: false, error: `${where}: 방학 구간은 ${TERM_LIMITS.breaks}개까지입니다(받은 개수 ${list.length}).` };
  }
  const out = [];
  for (let k = 0; k < list.length; k++) {
    const b = list[k] || {};
    const bw = `${where}의 ${k + 1}번째 방학 「${str(b.name) || "이름 없음"}」`;
    const name = str(b.name), start = str(b.start), end = str(b.end);
    if (name.length > TERM_LIMITS.name) return { ok: false, error: `${bw}: 이름은 ${TERM_LIMITS.name}자까지입니다.` };
    if (!validScheduleDate(start) || !validScheduleDate(end)) {
      return { ok: false, error: `${bw}: 시작일과 종료일을 YYYY-MM-DD 로 모두 넣어 주십시오.` };
    }
    if (start > end) return { ok: false, error: `${bw}: 시작일(${start})이 종료일(${end})보다 뒤입니다.` };
    if (start < winStart || end > winEnd) {
      return { ok: false, error: `${bw}(${start}~${end})이 기간(${winStart}~${winEnd}) 밖으로 나갑니다.` };
    }
    out.push({ name, start, end, sort: k });
  }
  return { ok: true, value: out };
}

/**
 * 본문 검증 + 정규화. 화면의 validateTermCalendar() 와 **같은 규칙**을 본다
 * (형식 · 전후관계 · 방학이 기간 안 · 학기끼리 안 겹침).
 *
 * 돌려주는 값의 terms / classOverrides 는 **그 키가 본문에 있었을 때만** 존재한다 —
 * 없는 키는 undefined 로 남겨 호출측이 "건드리지 않는다" 를 구분할 수 있게 한다.
 */
export function normalizeTermCalendar(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "본문은 객체여야 합니다." };
  }
  const ALLOWED = new Set(["terms", "classOverrides"]);
  for (const k of Object.keys(body)) {
    if (!ALLOWED.has(k)) return { ok: false, error: `본문에 넣을 수 없는 항목입니다: ${k}` };
  }
  if (!("terms" in body) && !("classOverrides" in body)) {
    return { ok: false, error: "바꿀 값이 없습니다(terms 또는 classOverrides 가 필요합니다)." };
  }

  const out = {};

  if ("terms" in body) {
    const raw = body.terms;
    if (!Array.isArray(raw)) return { ok: false, error: "terms 는 배열이어야 합니다." };
    if (raw.length > TERM_LIMITS.terms) {
      return { ok: false, error: `학기는 ${TERM_LIMITS.terms}개까지입니다(받은 개수 ${raw.length}).` };
    }
    const terms = [];
    const seen = new Set();
    for (let i = 0; i < raw.length; i++) {
      const t = raw[i] || {};
      const where = `${i + 1}번째 학기 「${str(t.name) || "이름 없는 학기"}」`;
      const id = str(t.id) || `tm${i + 1}`;
      const name = str(t.name) || `학기 ${i + 1}`;
      const start = str(t.start), end = str(t.end);
      if (id.length > TERM_LIMITS.id) return { ok: false, error: `${where}: 학기 id 가 너무 깁니다.` };
      if (seen.has(id)) return { ok: false, error: `${where}: 학기 id 가 겹칩니다(${id}).` };
      seen.add(id);
      if (name.length > TERM_LIMITS.name) return { ok: false, error: `${where}: 학기명은 ${TERM_LIMITS.name}자까지입니다.` };
      if (!validScheduleDate(start) || !validScheduleDate(end)) {
        return { ok: false, error: `${where}: 시작일과 종료일을 YYYY-MM-DD 로 모두 넣어 주십시오.` };
      }
      if (start > end) return { ok: false, error: `${where}: 시작일(${start})이 종료일(${end})보다 뒤입니다.` };
      const br = checkBreaks(t.breaks === undefined ? [] : t.breaks, where, start, end);
      if (!br.ok) return br;
      terms.push({ id, name, start, end, sort: i, breaks: br.value });
    }
    /* 학기끼리 겹치면 "그 날짜의 학기" 가 둘이 되어 방학 판정이 배열 순서에 따라 달라진다 — 막는다.
       화면도 같은 검사를 한다(validateTermCalendar). 서버에서 한 번 더 보는 것은 화면을 거치지
       않은 요청(옛 버전·직접 호출)이 어긋난 달력을 심는 것을 막기 위해서다. */
    const sorted = terms.slice().sort((a, b) => (a.start < b.start ? -1 : 1));
    for (let n = 1; n < sorted.length; n++) {
      const prev = sorted[n - 1], cur = sorted[n];
      if (cur.start <= prev.end) {
        return { ok: false,
                 error: `「${prev.name}」(${prev.start}~${prev.end})와 「${cur.name}」(${cur.start}~${cur.end})의 기간이 서로 겹칩니다.` };
      }
    }
    out.terms = terms;
  }

  if ("classOverrides" in body) {
    const raw = body.classOverrides;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, error: "classOverrides 는 객체여야 합니다." };
    }
    const entries = Object.entries(raw);
    if (entries.length > TERM_LIMITS.overrides) {
      return { ok: false, error: `수업별 예외는 ${TERM_LIMITS.overrides}개까지입니다.` };
    }
    const overrides = [];
    for (const [classId, v] of entries) {
      const where = `수업 「${classId}」의 학사일정`;
      if (!classId || classId.length > TERM_LIMITS.id) {
        return { ok: false, error: `${where}: 수업 id 가 비었거나 너무 깁니다.` };
      }
      if (!v || typeof v !== "object" || Array.isArray(v)) {
        return { ok: false, error: `${where}: 값은 객체여야 합니다.` };
      }
      const start = str(v.start), end = str(v.end);
      if (!validScheduleDate(start) || !validScheduleDate(end)) {
        return { ok: false, error: `${where}: 시작일과 종료일을 YYYY-MM-DD 로 모두 넣어 주십시오.` };
      }
      if (start > end) return { ok: false, error: `${where}: 시작일(${start})이 종료일(${end})보다 뒤입니다.` };
      const br = checkBreaks(v.breaks === undefined ? [] : v.breaks, where, start, end);
      if (!br.ok) return br;
      overrides.push({ classId, start, end, breaks: br.value });
    }
    out.classOverrides = overrides;
  }

  return { ok: true, value: out };
}

/**
 * D1 → 화면이 그대로 쓰는 모양({terms:[…], classOverrides:{…}}).
 *
 * ★ 표가 없어도(원격 이행 전) 던지지 않는다 — 빈 달력과 `available:false` 를 돌려준다.
 *   화면은 그 표시를 보고 "서버는 아직 학사일정을 모른다" 로 읽고 로컬 저장만 쓴다.
 */
export async function readTermCalendar(db) {
  let terms = [], breaks = [], overrides = [];
  try {
    terms = await db.all("SELECT id, name, start_date, end_date FROM terms ORDER BY sort, id");
    breaks = await db.all(
      "SELECT scope, owner_id, name, start_date, end_date FROM term_breaks ORDER BY scope, owner_id, sort, id");
    overrides = await db.all("SELECT class_id, start_date, end_date FROM class_terms ORDER BY class_id");
  } catch (e) {
    /* 표가 아직 없는 배포. 이행을 돌리기 전에 워커가 먼저 나가는 일은 정상적인 순서다. */
    console.error("학사일정 조회 실패(이행 전일 수 있습니다):", e.message);
    return { available: false, termCalendar: { terms: [], classOverrides: {} } };
  }
  const byOwner = (scope, id) => breaks
    .filter((b) => b.scope === scope && b.owner_id === id)
    .map((b) => ({ name: b.name || "", start: b.start_date, end: b.end_date }));

  const classOverrides = {};
  for (const o of overrides) {
    classOverrides[o.class_id] = { start: o.start_date, end: o.end_date, breaks: byOwner("class", o.class_id) };
  }
  return {
    available: true,
    termCalendar: {
      terms: terms.map((t) => ({ id: t.id, name: t.name, start: t.start_date, end: t.end_date,
                                 breaks: byOwner("term", t.id) })),
      classOverrides,
    },
  };
}

/**
 * 강사 출입증(requireActor 의 kind:"tch")에게 내보낼 달력으로 좁힌다.
 *
 * ★ 왜 좁히나 — 같은 출입증에 대해 attendance.js 의 출석부 경로는 이미
 *   `u.kind === "tch" && u.classId !== classId` 로 남의 수업을 막는다(attendance.js 118절).
 *   여기만 기관 전체를 내주면 **같은 저장소 안에서 같은 출입증에 대한 기준이 갈린다** —
 *   새는 값이 개인정보가 아니어도(수업 id 와 기간·휴강 이름뿐) 갈린 기준은 다음 판단을 틀리게 만든다.
 * ★ 기관 공통 `terms` 는 그대로 둔다. 강사 화면도 학기·방학 판정을 해야 하고,
 *   그 값은 특정 수업의 것이 아니라 기관 전체의 달력이다.
 * ★ 관리자·일반 로그인 사용자(kind:"user")는 이 함수를 지나지 않는다 — 전체를 받는다.
 */
export function narrowCalendarToClass(termCalendar, classId) {
  const mine = classId ? termCalendar.classOverrides?.[classId] : null;
  return { ...termCalendar, classOverrides: mine ? { [classId]: mine } : {} };
}

/**
 * 정규화된 값을 쓴다. `patch.terms` · `patch.classOverrides` 가 **있을 때만** 그 부분을 만진다.
 *
 * ★ D1 은 대화형 트랜잭션이 없다 — batch() 가 유일한 원자 단위다. 지우기와 넣기를 한 batch 에
 *   묶지 않으면 "지워졌는데 안 들어간" 상태가 남는다(학사일정이 통째로 비면 출석부의 제한이
 *   풀려 학기 밖 날짜가 전부 나온다).
 * ★ classes 에 없는 class_id 는 여기서 지운다 — D1 은 외래키 강제가 꺼져 있어 수업을 지워도
 *   예외 행이 남는다. 저장할 때마다 쓸어 두면 고아가 쌓이지 않는다.
 */
export async function writeTermCalendar(db, patch, extraStmts = []) {
  const stmts = [];

  if (patch.terms) {
    stmts.push(db.stmt("DELETE FROM term_breaks WHERE scope = 'term'"));
    stmts.push(db.stmt("DELETE FROM terms"));
    for (const t of patch.terms) {
      stmts.push(db.stmt(
        `INSERT INTO terms (id, name, start_date, end_date, sort, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ${NOW})`,
        t.id, t.name, t.start, t.end, t.sort));
      for (const b of t.breaks) {
        stmts.push(db.stmt(
          `INSERT INTO term_breaks (scope, owner_id, name, start_date, end_date, sort)
           VALUES ('term', ?1, ?2, ?3, ?4, ?5)`,
          t.id, b.name, b.start, b.end, b.sort));
      }
    }
  }

  if (patch.classOverrides) {
    stmts.push(db.stmt("DELETE FROM term_breaks WHERE scope = 'class'"));
    stmts.push(db.stmt("DELETE FROM class_terms"));
    for (const o of patch.classOverrides) {
      /* 없는 수업의 예외는 애초에 넣지 않는다 — SELECT 를 조건으로 건 INSERT 라
         batch 안에서 한 번에 돈다(읽고 나서 쓰는 왕복을 만들지 않는다). */
      stmts.push(db.stmt(
        `INSERT INTO class_terms (class_id, start_date, end_date, updated_at)
         SELECT ?1, ?2, ?3, ${NOW} WHERE EXISTS (SELECT 1 FROM classes WHERE id = ?1)`,
        o.classId, o.start, o.end));
      for (const b of o.breaks) {
        stmts.push(db.stmt(
          `INSERT INTO term_breaks (scope, owner_id, name, start_date, end_date, sort)
           SELECT 'class', ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM classes WHERE id = ?1)`,
          o.classId, b.name, b.start, b.end, b.sort));
      }
    }
  }

  /* ★ PC 원본 — 호출자가 같은 batch 에 넣어 달라는 준비질의(terms.put 사건). server 모드면 빈 배열이다. */
  if (extraStmts.length) stmts.push(...extraStmts);
  if (stmts.length) await db.batch(stmts);
}

async function readJson(c) {
  try { return { ok: true, body: await c.req.json() }; }
  catch { return { ok: false, status: 400, error: "JSON 본문을 읽을 수 없습니다." }; }
}

export function registerTermRoutes(app) {
  /* ═══ GET /api/terms — 로그인한 사람과 강사 출입증 모두. 출석부 날짜 판정에 쓰인다 ═══ */
  app.get("/api/terms", async (c) => {
    const u = await requireActor(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
    const t = requireInst(u);
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    const d = dbFor(c.env, t);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);

    const r = await readTermCalendar(d.db);
    /* 강사 출입증은 자기 수업 하나만 본다(위 narrowCalendarToClass 의 이유).
       판별은 attendance.js 가 쓰는 관용구 그대로 — requireActor 가 출입증에만 kind:"tch" 와
       classId 를 붙인다(auth.js 223절). 로그인 사용자는 kind:"user" 라 여기 걸리지 않는다. */
    const termCalendar = u.kind === "tch"
      ? narrowCalendarToClass(r.termCalendar, u.classId)
      : r.termCalendar;
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, available: r.available, termCalendar });
  });

  /* ═══ PUT /api/terms — 관리자만. 보낸 부분이 곧 전부다(위 머리말의 보존 계약) ═══ */
  app.put("/api/terms", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) {
      /* requireAdmin 이 주는 문구는 일반적이다. 이 라우트는 무엇을 하려다 막혔는지 밝힌다. */
      const msg = u.status === 403 ? "학사일정을 바꾸려면 관리자 권한이 필요합니다." : u.error;
      return c.json({ ok: false, error: msg }, u.status);
    }
    if (u.mode !== MODE.ADMIN) {
      return c.json({ ok: false, error: "학사일정을 바꾸려면 관리자 권한이 필요합니다." }, 403);
    }
    const t = requireInst(u);
    if (!t.ok) return c.json({ ok: false, error: "개발자 모드는 기관 데이터를 수정할 수 없습니다." }, t.status);
    const d = dbFor(c.env, t);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);

    const j = await readJson(c);
    if (!j.ok) return c.json({ ok: false, error: j.error }, j.status);
    const v = normalizeTermCalendar(j.body);
    if (!v.ok) return c.json({ ok: false, error: v.error }, 400);

    /* ★ PC 원본(2026-10-13) — pc 모드면 terms.put 사건을 같은 batch 에(설계안 §2-3). server 모드면 extra 는 빈 배열. */
    const extra = [];
    const pc = await pcEmit(c.env, d, extra, [termsEvent()]);
    if (!pc.ok) return c.json({ ok: false, error: pc.error, code: pc.code }, pc.status);
    try {
      await writeTermCalendar(d.db, v.value, extra);
    } catch (e) {
      console.error("학사일정 저장 실패:", e.message);
      return c.json({ ok: false,
                      error: "학사일정을 저장하지 못했습니다. 서버에 학사일정 표가 아직 없을 수 있습니다(이행 필요)." }, 500);
    }
    const r = await readTermCalendar(d.db);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, available: r.available, termCalendar: r.termCalendar });
  });
}
