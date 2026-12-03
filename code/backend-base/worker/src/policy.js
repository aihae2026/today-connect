// ═══════════════════════════════════════════════════════════════════════════
//
//   그전까지 알림 탭의 자동발송 규칙과 문구 템플릿은 **담당자 브라우저 localStorage 에만**
//   저장됐다(STORE.write({push})). 서버에도, 담당자 PC 프로그램에도 전달되지 않아서 화면에서
//   [결석 자동 알림 사용]을 켜도 **문자는 한 통도 나가지 않았다** — 그런데 화면은 켜졌다고
//   보여 줬다. 이 파일이 그 규칙의 정본 자리다.
//
//   ① 화면 입력 제한  ② 이 파일의 POLICY_LIMITS  ③ 담당자 PC 의 settings.mjs 허용표
//   어긋나면 화면은 저장에 성공하고 그 PC 는 값을 거부하며, **담당자에게는 아무 말도 나오지
//   않는다.** 여기를 고칠 때는 agent/src/settings.mjs 를 같은 커밋에서 고칠 것.
//
//   그 프로그램에는 SSO 토큰이 없다. 사람이 앉아 있지 않은 프로그램이라 만료되는 세션 토큰을
// ═══════════════════════════════════════════════════════════════════════════
import { requireAdmin, requireInst } from "./auth.js";
import { requireSyncKey } from "./synckey.js";
import { dbFor } from "./db.js";
import { splitReason } from "./auto-missed.js";

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

export const POLICY_LIMITS = {
  delay_min: [60, 1440],
  daily_max: [1, 500],
  quiet_from: [0, 23],
  quiet_to: [0, 23],
  tpl_len: [5, 200],
};

const TPL_NAME_MAX = 40;
const TPL_MAX = 20;          /* 템플릿 개수 상한 — 목록이 길어지면 고르는 화면이 무너진다 */

/** 기본 한 행이 없는 DB(이행 전)에서도 화면이 열리도록 기본값을 돌려준다. */
const POLICY_DEFAULT = {
  auto_on: 0, delay_min: 90, quiet_from: 21, quiet_to: 8, daily_max: 50,
  tpl_absence: "{이름} 님, 오늘 {수업} 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.",
  staff_push_on: 0,
};

const COLS = "auto_on, delay_min, quiet_from, quiet_to, daily_max, tpl_absence, staff_push_on, updated_at, updated_by";

async function gateAdmin(c) {
  const u = await requireAdmin(c.env, c.req.raw);
  if (!u.ok) return u;
  const t = requireInst(u);
  if (!t.ok) return t;
  return { ok: true, instId: t.instId, slug: t.slug, email: u.email };
}

async function readJson(c) {
  try { return { ok: true, body: await c.req.json() }; }
  catch { return { ok: false, error: "JSON 본문을 읽을 수 없습니다.", status: 400 }; }
}

/** 표가 아직 없는 배포에서도 500 대신 기본값으로 화면이 열리게 한다. */
export async function readPolicy(db) {
  try {
    const row = await db.one(`SELECT ${COLS} FROM sms_policy WHERE id = 1`);
    if (row) return { ...POLICY_DEFAULT, ...row };
  } catch (e) {
    console.error("sms_policy 조회 실패:", e.message);
  }
  return { ...POLICY_DEFAULT };
}

function asInt(v) {
  if (typeof v === "number") return Number.isInteger(v) ? v : null;
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  return null;
}

const asBool = (v) => (typeof v === "boolean" ? v : v === 1 || v === 0 ? !!v : null);

export function validatePolicy(body) {
  const ALLOWED = new Set(["auto_on", "delay_min", "quiet_from", "quiet_to", "daily_max",
                           "tpl_absence", "staff_push_on"]);
  for (const k of Object.keys(body || {})) {
    if (!ALLOWED.has(k)) return { ok: false, error: `본문에 넣을 수 없는 항목입니다: ${k}` };
  }
  const out = {};

  for (const k of ["auto_on", "staff_push_on"]) {
    if (k in body) {
      const b = asBool(body[k]);
      if (b === null) return { ok: false, error: `${k} 는 true/false 여야 합니다.` };
      out[k] = b ? 1 : 0;
    }
  }
  for (const k of ["delay_min", "daily_max", "quiet_from", "quiet_to"]) {
    if (k in body) {
      const n = asInt(body[k]);
      const [lo, hi] = POLICY_LIMITS[k];
      if (n === null || n < lo || n > hi) {
        return { ok: false, error: `${k} 는 ${lo}~${hi} 사이의 정수여야 합니다(받은 값: ${JSON.stringify(body[k])}).` };
      }
      out[k] = n;
    }
  }
  if ("tpl_absence" in body) {
    const v = String(body.tpl_absence ?? "").trim();
    const [lo, hi] = POLICY_LIMITS.tpl_len;
    if (v.length < lo || v.length > hi) {
      return { ok: false, error: `문구는 ${lo}~${hi}자여야 합니다(받은 길이 ${v.length}).` };
    }
    out.tpl_absence = v;
  }
  if (!Object.keys(out).length) return { ok: false, error: "바꿀 값이 없습니다." };
  return { ok: true, patch: out };
}

export function registerPolicyRoutes(app) {
  /* ═══ GET /api/sms/policy — 관리자. 알림 탭·문자 탭이 함께 읽는다 ═══ */
  app.get("/api/sms/policy", async (c) => {
    const g = await gateAdmin(c);
    if (!g.ok) return c.json({ ok: false, error: g.error }, g.status);
    const d = dbFor(c.env, g);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);

    const policy = await readPolicy(d.db);
    /* 자동발송 장치의 '지금 상태' 를 함께 준다 — 문자 탭 카드가 요청 두 번을 하지 않도록. */
    let auto = null;
    try {
      auto = await d.db.one(
        "SELECT auto_on, local_stop, last_at, sent_today, reason, updated_at FROM auto_status WHERE id = 1");
    } catch (e) {
      console.error("auto_status 조회 실패:", e.message);
    }
    /* ★ 2026-10-29 — reason 꼬리표에 담아 둔 미발송 건수를 떼어 따로 준다(auto-missed.js). */
    if (auto) {
      const sp = splitReason(auto.reason);
      auto = { ...auto, reason: sp.reason, 미발송: sp.missed };
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, policy, auto: auto || null });
  });

  /* ═══ PUT /api/sms/policy — 관리자. 부분 갱신(보낸 항목만 바뀐다) ═══ */
  app.put("/api/sms/policy", async (c) => {
    const g = await gateAdmin(c);
    if (!g.ok) return c.json({ ok: false, error: g.error }, g.status);
    const d = dbFor(c.env, g);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);

    const j = await readJson(c);
    if (!j.ok) return c.json({ ok: false, error: j.error }, j.status);
    const v = validatePolicy(j.body);
    if (!v.ok) return c.json({ ok: false, error: v.error }, 400);

    /* 한 행이 없을 수도 있다(이행 직후·기본 INSERT 실패). UPSERT 로 그 자리를 메운다 —
       tpl_absence 는 NOT NULL 이라 INSERT 경로에서는 기본값을 함께 넣어야 한다. */
    const cur = await readPolicy(d.db);
    const next = { ...cur, ...v.patch };
    try {
      await d.db.run(
        `INSERT INTO sms_policy (id, auto_on, delay_min, quiet_from, quiet_to, daily_max,
                                 tpl_absence, staff_push_on, updated_at, updated_by)
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ${NOW}, ?8)
         ON CONFLICT(id) DO UPDATE SET
           auto_on = excluded.auto_on, delay_min = excluded.delay_min,
           quiet_from = excluded.quiet_from, quiet_to = excluded.quiet_to,
           daily_max = excluded.daily_max, tpl_absence = excluded.tpl_absence,
           staff_push_on = excluded.staff_push_on,
           updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        next.auto_on, next.delay_min, next.quiet_from, next.quiet_to, next.daily_max,
        next.tpl_absence, next.staff_push_on, g.email);
    } catch (e) {
      console.error("sms_policy 저장 실패:", e.message);
      return c.json({ ok: false, error: "발송 규칙을 저장하지 못했습니다." }, 500);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, policy: await readPolicy(d.db) });
  });

  /* ═══ GET /api/sms/templates — 관리자 ═══ */
  app.get("/api/sms/templates", async (c) => {
    const g = await gateAdmin(c);
    if (!g.ok) return c.json({ ok: false, error: g.error }, g.status);
    const d = dbFor(c.env, g);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    let rows = [];
    try {
      rows = await d.db.all("SELECT id, name, body, sort FROM sms_templates ORDER BY sort, id");
    } catch (e) {
      console.error("sms_templates 조회 실패:", e.message);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, templates: rows });
  });

  app.put("/api/sms/templates", async (c) => {
    const g = await gateAdmin(c);
    if (!g.ok) return c.json({ ok: false, error: g.error }, g.status);
    const d = dbFor(c.env, g);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);

    const j = await readJson(c);
    if (!j.ok) return c.json({ ok: false, error: j.error }, j.status);
    const list = Array.isArray(j.body?.templates) ? j.body.templates : null;
    if (!list) return c.json({ ok: false, error: "templates 는 배열이어야 합니다." }, 400);
    if (list.length > TPL_MAX) {
      return c.json({ ok: false, error: `템플릿은 ${TPL_MAX}개까지입니다(받은 값 ${list.length}개).` }, 400);
    }
    const rows = [];
    for (const [i, t] of list.entries()) {
      for (const k of Object.keys(t || {})) {
        if (!["name", "body", "sort", "id"].includes(k)) {
          return c.json({ ok: false, error: `${i + 1}번째 템플릿에 넣을 수 없는 항목이 있습니다: ${k}` }, 400);
        }
      }
      const name = String(t?.name ?? "").trim();
      const body = String(t?.body ?? "").trim();
      const [lo, hi] = POLICY_LIMITS.tpl_len;
      if (!name || name.length > TPL_NAME_MAX) {
        return c.json({ ok: false, error: `${i + 1}번째 템플릿의 이름은 1~${TPL_NAME_MAX}자여야 합니다.` }, 400);
      }
      if (body.length < lo || body.length > hi) {
        return c.json({ ok: false, error: `${i + 1}번째 템플릿의 문구는 ${lo}~${hi}자여야 합니다.` }, 400);
      }
      rows.push({ name, body, sort: asInt(t?.sort) ?? i });
    }

    try {
      const stmts = [d.db.stmt("DELETE FROM sms_templates")];
      for (const r of rows) {
        stmts.push(d.db.stmt(
          `INSERT INTO sms_templates (name, body, sort, updated_at) VALUES (?1, ?2, ?3, ${NOW})`,
          r.name, r.body, r.sort));
      }
      await d.db.batch(stmts);
    } catch (e) {
      console.error("sms_templates 저장 실패:", e.message);
      return c.json({ ok: false, error: "문구 템플릿을 저장하지 못했습니다." }, 500);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, templates: await d.db.all("SELECT id, name, body, sort FROM sms_templates ORDER BY sort, id") });
  });

  app.get("/api/export/sms-policy", async (c) => {
    const k = await requireSyncKey(c.env, c.req.raw);
    if (!k.ok) return c.json({ ok: false, error: k.error }, k.status);
    const d = dbFor(c.env, k);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);

    const p = await readPolicy(d.db);
    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true,
      정책: {
        자동발송: { 사용: !!p.auto_on, 지연분: p.delay_min, 하루최대: p.daily_max },
        발송금지시간: { 시작: p.quiet_from, 끝: p.quiet_to },
        기본문구: p.tpl_absence,
      },
      갱신시각: p.updated_at || null,
    });
  });
}
