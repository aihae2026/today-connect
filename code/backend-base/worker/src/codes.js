// ═══════════════════════════════════════════════════════════════════════════
// 강사 코드 — 기관 데이터 DB 의 instructor_codes.
//
// **관리자 PC 에서 발급한 코드가 강사 휴대폰에서 통하지 않았다.** 코드를 종이에 적어 줘도
// 강사 기기에는 그 코드가 존재하지 않았으니 당연히 "코드를 찾을 수 없습니다" 가 떴다.
//
//   · 코드는 **숫자 6자리**. 관리자가 직접 정하거나 임의 발급받는다
//   · 한 수업에 하나. **같은 기관 안에서** 같은 코드를 두 수업이 쓸 수 없다
//     (기관마다 DB 가 따로라 이 유일성은 instructor_codes.code 의 UNIQUE 하나로 끝난다)
//   · 유효기간(exp)을 넘기면 통하지 않는다
//   · 발급·폐기는 **관리자만**. 검증은 로그인한 사람이면 누구나(강사가 자기 반을 열 때 쓴다)
//
//   · 코드 공간(90만 개)을 기관끼리 나눠 쓰지 않는다. DB 가 따로라 다른 기관이 같은 여섯
//     자리를 써도 아무 상관이 없고, 중복 오류 문구(아래 409)가 알려 주는 수업명도 언제나
//     **자기 기관** 것이다.
//   · 코드 진입(session)은 로그인이 없다 — 기관을 주소(slug)로 정하고, 그 주소가 곧 어느
//     D1 을 열지도 정한다(db.js). 그 외 라우트는 전부 자격증명(관리자 로그인)에서 기관을 얻는다.
//
// ⚠️ 검증 엔드포인트는 무차별 대입에 노출된다. 그래서 ① 수업을 지정해 맞춰 보게 하며
//    (전체 코드 탐색 불가) ② 실패해도 어느 수업인지 알려주지 않고 ③ 시도 횟수를 센다.
// ═══════════════════════════════════════════════════════════════════════════
import { requireUser, requireAdmin, requireInst, issueClassPass } from "./auth.js";
import { MODE } from "./control.js";
import { dbFor } from "./db.js";
import { tenantFromSlug } from "./tenant.js";

const CODE_RE = /^\d{6}$/;
const todayKst = () => new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
/* ★ 2026-11-04 issued_at = 저장 시각(KST, 밀리초). 출입증 세대(auth.js codeGenMessage)에 들어가므로 저장마다 달라야 한다 —
   같은 밀리초에 두 번 저장되면 직전 값 +1ms 로 민다. 화면·목록은 앞 10자(날짜)만 쓴다(listCodes). */
const kstStamp = (ms) => new Date(ms + 9 * 60 * 60 * 1000).toISOString().replace("Z", "+09:00");
function nextIssuedAt(prev) {
  let ms = Date.now();
  const p = String(prev || "");
  const pm = p.length > 10 ? Date.parse(p) : NaN;
  if (Number.isFinite(pm) && pm >= ms) ms = pm + 1;
  return kstStamp(ms);
}

function randomCode() {
  /* 100000~999999. 앞자리 0 이 없어 전화로 불러 주기 쉽다. */
  const b = new Uint32Array(1);
  crypto.getRandomValues(b);
  return String(100000 + (b[0] % 900000));
}

async function readJson(c) {
  try {
    return { ok: true, body: await c.req.json() };
  } catch {
    return { ok: false, error: "JSON 본문을 읽을 수 없습니다.", status: 400 };
  }
}

/** 발급 현황. env 가 아니라 **그 기관 DB 로 묶인 db** 를 받는다 — 기관을 모르면 부를 수조차 없게. */
async function listCodes(db) {
  const results = await db.all(`
    SELECT c.id AS class_id, c.name AS class_name, c.day, c.time, c.tch,
           ic.code, ic.issued_at, ic.exp
      FROM classes c
      LEFT JOIN instructor_codes ic ON ic.class_id = c.id
     ORDER BY c.day, c.time, c.name
  `);
  const today = todayKst();
  return results.map((r) => ({
    classId: r.class_id, className: r.class_name, day: r.day, time: r.time, tch: r.tch,
    code: r.code || null, issuedAt: r.issued_at ? String(r.issued_at).slice(0, 10) : null, exp: r.exp || null,
    expired: !!(r.exp && r.exp < today),
  }));
}

const ATTEMPT_WINDOW_MIN = 10;
export const LIMIT_PER_IP = 8;
export const LIMIT_PER_CLASS = 20;
/* 기관 전체 상한 (2026-09-10 추가). 이것이 없을 때 IP 만 바꾸면 수업마다 20회씩 열려서
   24개 수업이면 하루 69,120회를 시도할 수 있었다. 코드 공간이 90만이므로 하루 7.7%,
   기대 13일이면 코드 하나가 뚫린다. 60회/10분이면 하루 8,640회로 8배 좁아진다. */
export const LIMIT_PER_INST = 60;
/* 최근 성공한 IP 는 기관 상한을 넘기지 않는다. 이것이 없으면 공격자가 일부러 상한을
   채워 기관 전체를 10분씩 막을 수 있다 — 방어가 곧 서비스 정지가 되는 것을 막는다.
   이미 코드를 맞힌 적이 있는 IP 라 대입 중인 쪽과 구분된다. */
const TRUSTED_MIN = 60;

const minutesAgo = (n) => new Date(Date.now() - n * 60000).toISOString();

/* 테스트에서 직접 부른다 — 이 함수가 강사코드 대입 방어의 전부라 라우트를 통째로
   세우지 않고 규칙만 따로 검증한다(test/codes-gate-test.mjs). */
export async function gateAttempts(db, ip, classId) {
  const since = minutesAgo(ATTEMPT_WINDOW_MIN);
  try {
    /* 세 카운트와 신뢰 여부를 한 번의 질의로 얻는다 — 창구가 열려 있는 시간을 줄인다. */
    const r = await db.one(`
      SELECT SUM(CASE WHEN ok = 0 AND at > ?3 AND ip = ?1       THEN 1 ELSE 0 END) AS by_ip,
             SUM(CASE WHEN ok = 0 AND at > ?3 AND class_id = ?2 THEN 1 ELSE 0 END) AS by_class,
             SUM(CASE WHEN ok = 0 AND at > ?3                   THEN 1 ELSE 0 END) AS by_inst,
             SUM(CASE WHEN ok = 1 AND at > ?4 AND ip = ?1       THEN 1 ELSE 0 END) AS ok_ip
        FROM code_attempts
    `, ip, classId, since, minutesAgo(TRUSTED_MIN));
    if ((r?.by_ip || 0) >= LIMIT_PER_IP || (r?.by_class || 0) >= LIMIT_PER_CLASS) {
      return { ok: false, status: 429, error: "시도가 많습니다. 10분 뒤에 다시 시도해 주세요." };
    }
    if ((r?.by_inst || 0) >= LIMIT_PER_INST && !(r?.ok_ip || 0)) {
      return { ok: false, status: 429,
               error: "지금 이 기관에서 코드 확인이 일시적으로 막혀 있습니다. 10분 뒤에 다시 시도해 주세요." };
    }
    return { ok: true };
  } catch (e) {
    console.error("code_attempts 조회 실패 — 테이블이 없을 수 있습니다:", e.message);
    return { ok: false, status: 503,
             error: "출석부 코드 확인 준비가 끝나지 않았습니다. 담당자에게 알려 주십시오." };
  }
}

async function noteAttempt(db, ip, classId, ok) {
  try {
    await db.batch([
      db.stmt("INSERT INTO code_attempts (ip, class_id, at, ok) VALUES (?1, ?2, ?3, ?4)",
        ip, classId, new Date().toISOString(), ok ? 1 : 0),
      /* 오래된 기록은 그때그때 지운다 — IP 를 필요 이상으로 오래 들고 있지 않기 위해서다.
         이 DB 는 이 기관 것이므로 여기서 지우는 것도 이 기관 기록뿐이다. */
      db.stmt("DELETE FROM code_attempts WHERE at < ?1", minutesAgo(60)),
    ]);
  } catch (e) { console.error("code_attempts 기록 실패:", e.message); }
}

export function registerCodeRoutes(app) {
  /* GET /api/instructor-codes — 발급 현황. 관리자만(코드 자체가 담기므로). */
  app.get("/api/instructor-codes", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
    const t = requireInst(u);
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    const d = dbFor(c.env, t);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, codes: await listCodes(d.db) });
  });

  /* PUT /api/instructor-codes — { classId, code?, exp? }
     code 를 주면 그 값으로, 없으면 임의 생성. 같은 수업에 다시 부르면 교체된다.
     ★ 2026-10-29 [1-2] 재발급(다른 코드)이면 이미 나간 출입증도 다음 요청부터 401 이다 —
       출입증에 박힌 코드 세대 표식(ch = HMAC(비밀, classId:code))이 새 코드와 맞지 않는다(auth.js requireActor).
     ⚠️ 한계: **같은 코드로 다시 저장**하면 ch 가 그대로라 이전 출입증이 계속 통한다(유효기간만 바뀐다).
       출입증을 끊으려면 다른 코드로 재발급하거나 DELETE 로 폐기해야 한다.
       유효기간을 과거로 당기는 것은 위 검사가 막지만, 저장된 exp 가 지나면 출입증도 401 이다. */
  app.put("/api/instructor-codes", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
    const t = requireInst(u);
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    const d = dbFor(c.env, t);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    const db = d.db;

    const j = await readJson(c);
    if (!j.ok) return c.json({ ok: false, error: j.error }, j.status);

    const classId = String(j.body?.classId || "");
    if (!classId) return c.json({ ok: false, error: "필수 항목 누락: classId" }, 400);
    const cls = await db.one("SELECT id, name FROM classes WHERE id = ?1 LIMIT 1", classId);
    if (!cls) return c.json({ ok: false, error: "해당 classId 의 수업이 없습니다." }, 404);

    const exp = j.body?.exp ? String(j.body.exp).slice(0, 10) : null;
    if (exp && !/^\d{4}-\d{2}-\d{2}$/.test(exp)) {
      return c.json({ ok: false, error: "유효기간은 YYYY-MM-DD 형식이어야 합니다." }, 400);
    }
    if (exp && exp < todayKst()) {
      return c.json({ ok: false, error: `유효기간이 이미 지난 날짜입니다(${exp}). 오늘 이후로 정해 주십시오.` }, 400);
    }

    let code = j.body?.code === undefined || j.body?.code === null || j.body?.code === ""
      ? null : String(j.body.code).trim();
    if (code !== null && !CODE_RE.test(code)) {
      return c.json({ ok: false, error: "코드는 숫자 6자리로 입력해 주십시오." }, 400);
    }

    if (code === null) {
      /* 임의 발급 — 이미 쓰이는 코드는 피한다. 90만 개 중에서 고르므로 몇 번이면 충분하다.
         "이미 쓰이는" 은 **이 기관 DB 안**을 뜻한다 — 다른 기관과 겹치는 것은 상관없다. */
      for (let i = 0; i < 20; i++) {
        const cand = randomCode();
        const taken = await db.one(
          "SELECT 1 FROM instructor_codes WHERE code = ?1 AND class_id <> ?2 LIMIT 1",
          cand, classId,
        );
        if (!taken) { code = cand; break; }
      }
      if (!code) return c.json({ ok: false, error: "코드를 만들지 못했습니다. 다시 시도해 주십시오." }, 500);
    } else {
      const taken = await db.one(`
        SELECT c.name FROM instructor_codes ic
          JOIN classes c ON c.id = ic.class_id
         WHERE ic.code = ?1 AND ic.class_id <> ?2 LIMIT 1
      `, code, classId);
      if (taken) {
        /* 이 문구는 수업명을 그대로 보여 준다. 이 DB 는 이 기관 것이라 언제나 자기 기관
           수업명이다 — 남의 기관 수업명이 새어 나갈 길이 없다. */
        return c.json({ ok: false, error: `이미 "${taken.name}" 이 쓰는 코드입니다. 다른 숫자를 넣어 주십시오.` }, 409);
      }
    }

    /* 같은 코드로 다시 저장해도 issued_at 이 바뀌어 이전 출입증은 다음 요청에서 401(auth.js classCodeStillValid). */
    const prev = await db.one("SELECT issued_at FROM instructor_codes WHERE class_id = ?1 LIMIT 1", classId);
    await db.run(`
      INSERT INTO instructor_codes (class_id, code, issued_at, exp) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(class_id) DO UPDATE SET code = excluded.code, issued_at = excluded.issued_at, exp = excluded.exp
    `, classId, code, nextIssuedAt(prev?.issued_at), exp);

    return c.json({ ok: true, code, codes: await listCodes(db) });
  });

  /* DELETE /api/instructor-codes/:classId — 폐기. 그 수업 강사는 즉시 못 들어온다.
     ★ 2026-10-29 [1-2] 이제 사실이다 — 이미 받은 출입증도 다음 요청에서 401(auth.js requireActor 가
       요청마다 이 행을 캐시 없이 읽는다. 행이 없으면 거절). 코드 입력 자체도 아래 session 이 403 으로 막는다. */
  app.delete("/api/instructor-codes/:classId", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
    const t = requireInst(u);
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    const d = dbFor(c.env, t);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);

    await d.db.run("DELETE FROM instructor_codes WHERE class_id = ?1", c.req.param("classId"));
    return c.json({ ok: true, codes: await listCodes(d.db) });
  });

  app.post("/api/public/:slug/instructor-codes/session", async (c) => {
    /* 엣지 속도 제한을 **가장 먼저** 건다 — 여기서 막으면 D1 을 한 번도 읽지 않는다.
       바인딩이 없는 환경(로컬 · 테스트)에서는 조용히 통과시킨다. 이것은 대입 정밀 방어가
       아니라 물량 방어이고, 정밀 판정은 아래 gateAttempts 의 실패 카운터가 맡는다. */
    const rlIp = c.req.header("CF-Connecting-IP") || "unknown";
    if (c.env.CODE_RL_IP) {
      const { success } = await c.env.CODE_RL_IP.limit({ key: `code:${c.req.param("slug")}:${rlIp}` });
      if (!success) {
        return c.json({ ok: false, error: "요청이 너무 잦습니다. 잠시 뒤에 다시 시도해 주세요." }, 429);
      }
    }
    const t = await tenantFromSlug(c.env, c.req.param("slug"), { gate: c.req.raw });   /* 접속 IP 고정(iplock.js) — 코드 대조 전에 */
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    const d = dbFor(c.env, t);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    const db = d.db;

    const j = await readJson(c);
    if (!j.ok) return c.json({ ok: false, error: j.error }, j.status);
    const classId = String(j.body?.classId || "");
    const code = String(j.body?.code || "").trim();
    if (!classId || !code) return c.json({ ok: false, error: "수업과 코드를 모두 보내야 합니다." }, 400);
    if (!CODE_RE.test(code)) return c.json({ ok: false, error: "출석부 코드는 숫자 6자리입니다." }, 400);

    const ip = c.req.header("CF-Connecting-IP") || c.req.header("X-Forwarded-For") || "unknown";
    const gate = await gateAttempts(db, ip, classId);
    if (!gate.ok) return c.json({ ok: false, error: gate.error }, gate.status);

    const row = await db.one(`
      SELECT ic.code, ic.exp, ic.issued_at, cl.name, cl.day, cl.time, cl.place, cl.tch
        FROM instructor_codes ic JOIN classes cl ON cl.id = ic.class_id
       WHERE ic.class_id = ?1 LIMIT 1
    `, classId);

    if (!row || row.code !== code) {
      await noteAttempt(db, ip, classId, 0);
      return c.json({ ok: false, error: "선택한 수업의 코드가 아닙니다." }, 403);
    }
    if (row.exp && row.exp < todayKst()) {
      await noteAttempt(db, ip, classId, 0);
      return c.json({ ok: false, error: "유효기간이 지난 코드입니다. 기관에 재발급을 요청하십시오." }, 403);
    }

    let by = "";
    try {
      const u = await requireUser(c.env, c.req.raw);
      if (u.ok && u.mode !== MODE.DEV && u.instId === t.instId) by = u.email || "";
    } catch { /* 로그인 없이 들어오는 것이 정상 경로다 */ }

    const token = await issueClassPass(c.env, {
      instId: t.instId, slug: t.slug, classId, className: row.name, tch: row.tch, by,
      code: row.code,   /* 원문은 출입증에 실리지 않는다 — HMAC 앞 16자(ch)만 실린다(auth.js) */
      issuedAt: row.issued_at,   /* 코드 세대 — 같은 코드 재저장도 구분한다 */
    });
    if (!token) {
      return c.json({ ok: false, error: "서버 설정이 끝나지 않았습니다(SESSION_JWT_SECRET). 담당자에게 알려 주십시오." }, 500);
    }
    await noteAttempt(db, ip, classId, 1);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, token, classId, className: row.name, tch: row.tch || "",
                    day: row.day, time: row.time, place: row.place || "" });
  });

  /* 옛 경로. 지우지 않고 안내만 한다 — 구버전 프론트가 본문 없는 404 를 받으면
     "코드가 틀렸다" 와 구분되지 않아 현장에서 원인을 못 찾는다. */
  app.post("/api/instructor-codes/session", (c) =>
    c.json({ ok: false, error: "기관 주소가 필요합니다. /<기관주소> 로 접속해 주세요." }, 404));

  app.post("/api/instructor-codes/verify", async (c) => {
    const u = await requireUser(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
    /* 개발자 모드는 기관이 없어 requireInst 에서 걸린다. 문구는 이 라우트의 것을 유지한다. */
    const t = requireInst(u);
    if (!t.ok) {
      return c.json({ ok: false, error: "개발자 모드는 기관 출석부에 들어갈 수 없습니다." }, t.status);
    }
    const d = dbFor(c.env, t);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    const db = d.db;

    const j = await readJson(c);
    if (!j.ok) return c.json({ ok: false, error: j.error }, j.status);

    const classId = String(j.body?.classId || "");
    const code = String(j.body?.code || "").trim();
    if (!classId || !code) return c.json({ ok: false, error: "수업과 코드를 모두 보내야 합니다." }, 400);

    const row = await db.one(`
      SELECT ic.code, ic.exp, c.name FROM instructor_codes ic
        JOIN classes c ON c.id = ic.class_id
       WHERE ic.class_id = ?1 LIMIT 1
    `, classId);

    if (!row || row.code !== code) {
      return c.json({ ok: false, error: "선택한 수업의 코드가 아닙니다." }, 403);
    }
    if (row.exp && row.exp < todayKst()) {
      return c.json({ ok: false, error: "유효기간이 지난 코드입니다. 기관에 재발급을 요청하십시오." }, 403);
    }
    return c.json({ ok: true, classId, className: row.name });
  });
}
