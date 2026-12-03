// ═══════════════════════════════════════════════════════════════════════════
//
//   메일(네이버 클라우드 Cloud Outbound Mailer)은 **유료**이고, 이용신청·발신 도메인
//   SPF/DKIM 인증에 1~3영업일이 든다. 웹 푸시는 그 셋이 다 없다:
//     · 요금 0원 — 브라우저 푸시 서버(크롬·엣지·파이어폭스·사파리)는 건당 과금이 없다
//     · 외부 서비스 계정 없음 — VAPID 키쌍을 **우리가 만들어 우리가 서명**한다.
//       Firebase 도 애플 개발자 계정도 필요 없다(RFC 8292).
//     · 콘솔 작업 0회 — 배포 즉시 쓸 수 있다
//   이 앱은 이미 PWA 다(manifest display:standalone · sw.js). 얹을 자리가 이미 있었다.
//
//   푸시로 보내는 것은 **깨우기 신호뿐**이고, 알림에는 붙박이 문구만 뜬다:
//     "확인이 필요한 결석이 있습니다 — 눌러서 확인하세요"
//   누가·몇 명인지는 눌러서 로그인된 화면에서 본다. 그래서:
//     · 참여자 정보가 **한 바이트도** 기기 밖 경로에 실리지 않는다(메일보다 더 엄격하다 —
//       메일은 수업명·인원수가 받은편지함·스팸필터·백업에 남는다)
//     · 본문 암호화(aes128gcm)가 통째로 필요 없다. 구독의 기기 암호키(p256dh·auth)를
//       **서버에 저장하지 않는다** — 저장하지 않는 것이 가장 확실한 보호다.
//
//   SENS 자격은 "누구 계정으로 보내고 누구에게 요금이 붙나" 라 기관마다 갈랐지만, VAPID 는
//   만드는 법: node scripts/gen-vapid.mjs
//
// ⚠️ 아이폰은 **홈 화면에 추가**해야 푸시를 받는다(iOS 16.4+ · WebKit 의 제약이다).
//    안드로이드·PC 크롬/엣지는 권한 허용만으로 된다. 화면이 이 사실을 말해야 한다 —
// ═══════════════════════════════════════════════════════════════════════════
import { requireAdmin, requireInst } from "./auth.js";
import { dbFor } from "./db.js";

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

export const PUSH_TITLE = "오늘의연결";
export const PUSH_BODY = "확인이 필요한 결석이 있습니다 — 눌러서 확인하세요";

/* 푸시 서버가 알림을 들고 있어 줄 시간(초). 12시간 — 직원이 퇴근 뒤 폰을 켜면 그때 받는다.
   너무 길면 다음 날 아침에 어제 알림이 뜨므로 하루를 넘기지 않는다. */
const TTL = 12 * 3600;

const b64url = (buf) => {
  let bin = "";
  for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const utf8b64url = (s) => b64url(new TextEncoder().encode(s));

/** 비밀키(JWK 문자열)를 서명용 CryptoKey 로. 없으면 사람이 읽는 말로 거절한다. */
async function signingKey(env) {
  const raw = env.VAPID_PRIVATE_JWK;
  if (!raw) return { ok: false, error: "푸시 서명 열쇠(VAPID_PRIVATE_JWK)가 서버에 등록되지 않았습니다. 배포 관리자에게 알려 주십시오." };
  let jwk;
  try {
    jwk = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return { ok: false, error: "푸시 서명 열쇠의 형식이 올바르지 않습니다(JSON 이 아닙니다)." };
  }
  try {
    const key = await crypto.subtle.importKey(
      "jwk", { ...jwk, key_ops: ["sign"], ext: true },
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"],
    );
    return { ok: true, key };
  } catch (e) {
    return { ok: false, error: `푸시 서명 열쇠를 읽지 못했습니다: ${e.message}` };
  }
}

function vapidSubject(env) {
  const sub = String(env.VAPID_SUBJECT || "").trim();
  if (!/^(mailto:|https:)/.test(sub)) throw new Error("VAPID_SUBJECT(mailto: 또는 https: 연락처)가 서버에 설정되지 않았습니다");
  return sub;
}

async function vapidHeader(env, key, endpoint) {
  const aud = new URL(endpoint).origin;
  const header = utf8b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = utf8b64url(JSON.stringify({
    aud,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,   /* 최대 24시간 · 넉넉히 12시간 */
    /* 푸시 서버가 문제가 생겼을 때 연락할 곳. mailto: 또는 https: 여야 한다. */
    /* 기본값을 두지 않는다 — 다른 배포가 우리 주소를 연락처로 내보내지 않게. 운영 값은 wrangler.toml [vars]. */
    sub: vapidSubject(env),
  }));
  const data = new TextEncoder().encode(`${header}.${claims}`);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, data);
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}

export async function pushOne(env, key, endpoint) {
  let auth;
  try {
    auth = await vapidHeader(env, key, endpoint);
  } catch (e) {
    return { ok: false, gone: false, error: `푸시 서명 실패: ${e.message}` };
  }
  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: auth,
        TTL: String(TTL),
        /* 본문이 없다. Content-Length 0 이 곧 "깨우기만" 이라는 뜻이다(RFC 8030). */
        "Content-Length": "0",
        /* 즉시 알림이라 낮은 지연을 요청한다(지원하지 않는 서버는 무시한다). */
        Urgency: "high",
      },
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    return { ok: false, gone: false, error: `푸시 요청 실패(네트워크): ${e?.message || e}` };
  }
  if (res.status === 201 || res.status === 200 || res.status === 202) return { ok: true };
  const gone = res.status === 404 || res.status === 410;
  const body = await res.text().catch(() => "");
  return { ok: false, gone, error: `푸시 실패 (HTTP ${res.status}) ${body.slice(0, 200)}` };
}

/* ── 직원 즉시 알림 ────────────────────────────────────────────────────────── */

/** 회차 결석 명단이 직전과 같은지 보는 열쇠(회원번호를 그대로 두지 않으려고 해시로 만든다). */
async function absentKey(memberNos) {
  const src = [...memberNos].sort().join(",");
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(src));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function notifyStaffAbsence(env, db, { classId, sessionDate }) {
  try {
    const policy = await db.one("SELECT staff_push_on FROM sms_policy WHERE id = 1");
    if (!policy || !policy.staff_push_on) return { sent: 0, reason: "직원 알림이 꺼져 있습니다." };

    const list = await db.all(
      `SELECT e.member_no AS member_no
         FROM attendance a
         JOIN enrollments e ON e.id = a.enrollment_id
    LEFT JOIN absence_notices an
           ON an.class_id = e.class_id AND an.member_no = e.member_no AND an.session_date = a.session_date
        WHERE e.class_id = ?1 AND a.session_date = ?2 AND a.status = '결석' AND an.id IS NULL`,
      classId, sessionDate);
    if (!list.length) return { sent: 0, reason: "이 회차에 결석이 없습니다." };

    const key = await absentKey(list.map((r) => r.member_no));
    const prev = await db.one(
      "SELECT absent_key FROM staff_notified WHERE class_id = ?1 AND session_date = ?2",
      classId, sessionDate);
    if (prev && prev.absent_key === key) {
      return { sent: 0, reason: "직전과 같은 결석 명단이라 보내지 않았습니다." };
    }

    const subs = await db.all("SELECT endpoint FROM push_subscriptions ORDER BY created_at");
    if (!subs.length) return { sent: 0, reason: "알림을 받기로 한 기기가 없습니다." };

    const k = await signingKey(env);
    if (!k.ok) { console.error("푸시 알림:", k.error); return { sent: 0, reason: k.error }; }

    let sent = 0;
    const 죽은것 = [];
    for (const s of subs) {
      const r = await pushOne(env, k.key, s.endpoint);
      if (r.ok) { sent++; continue; }
      if (r.gone) 죽은것.push(s.endpoint);
      else console.error("푸시 한 건 실패:", r.error.replace(/https?:\/\/\S+/g, "<endpoint>"));
    }
    if (죽은것.length) {
      try {
        await db.batch(죽은것.map((e) => db.stmt("DELETE FROM push_subscriptions WHERE endpoint = ?1", e)));
      } catch (e) { console.error("죽은 구독 정리 실패(무시):", e.message); }
    }

    /* 보낸 뒤에 기록한다. 순서가 반대면 전부 실패한 회차가 "보냈다" 로 남아 다시는 안 간다. */
    if (sent) {
      await db.run(
        `INSERT INTO staff_notified (class_id, session_date, absent_key, sent_at)
         VALUES (?1, ?2, ?3, ${NOW})
         ON CONFLICT(class_id, session_date) DO UPDATE SET
           absent_key = excluded.absent_key, sent_at = excluded.sent_at`,
        classId, sessionDate, key);
    }
    return { sent, dead: 죽은것.length };
  } catch (e) {
    console.error("직원 푸시 알림 실패:", e?.message || e);
    return { sent: 0, reason: "알림 발송에 실패했습니다." };
  }
}

async function gate(c) {
  const u = await requireAdmin(c.env, c.req.raw);
  if (!u.ok) return u;
  const t = requireInst(u);
  if (!t.ok) return t;
  return { ok: true, instId: t.instId, slug: t.slug, email: u.email };
}

const MAX_ENDPOINT = 1024;
/* 한 기관이 등록할 수 있는 기기 수. 직원 몇 명이 폰·PC 를 쓰는 규모다. 상한이 없으면
   구독 표가 조용히 부풀고 결석 한 건에 수백 번 fetch 가 나간다. */
const MAX_SUBS = 30;

export function registerPushRoutes(app) {
  /* GET /api/push/config — 브라우저가 구독할 때 쓸 공개키와 지금 등록된 기기 수. */
  app.get("/api/push/config", async (c) => {
    const g = await gate(c);
    if (!g.ok) return c.json({ ok: false, error: g.error }, g.status);
    const d = dbFor(c.env, g);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);

    let mine = null, total = 0;
    try {
      const rows = await d.db.all("SELECT endpoint, label, email, created_at FROM push_subscriptions ORDER BY created_at");
      total = rows.length;
      mine = rows.filter((r) => (r.email || "").toLowerCase() === (g.email || "").toLowerCase())
                 .map((r) => ({ label: r.label || "", createdAt: r.created_at }));
    } catch (e) { console.error("push_subscriptions 조회 실패:", e.message); }

    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true,
      /* 공개키다 — 숨길 값이 아니다(브라우저가 구독할 때 쓴다). */
      publicKey: c.env.VAPID_PUBLIC_KEY || "",
      ready: !!(c.env.VAPID_PUBLIC_KEY && c.env.VAPID_PRIVATE_JWK),
      total, mine: mine || [],
    });
  });

  /* POST /api/push/subscribe — { endpoint, label? } */
  app.post("/api/push/subscribe", async (c) => {
    const g = await gate(c);
    if (!g.ok) return c.json({ ok: false, error: g.error }, g.status);
    const d = dbFor(c.env, g);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);

    let body;
    try { body = await c.req.json(); }
    catch { return c.json({ ok: false, error: "JSON 본문을 읽을 수 없습니다." }, 400); }
    for (const k of Object.keys(body || {})) {
      if (!["endpoint", "label"].includes(k)) {
        return c.json({ ok: false, error: `본문에 넣을 수 없는 항목입니다: ${k}` }, 400);
      }
    }
    const endpoint = String(body?.endpoint || "").trim();
    if (!endpoint || endpoint.length > MAX_ENDPOINT) {
      return c.json({ ok: false, error: "구독 주소(endpoint)가 없거나 너무 깁니다." }, 400);
    }
    let u;
    try { u = new URL(endpoint); } catch { u = null; }
    if (!u || u.protocol !== "https:") {
      return c.json({ ok: false, error: "구독 주소는 https 여야 합니다." }, 400);
    }
    const label = String(body?.label || "").trim().slice(0, 40);

    try {
      const n = await d.db.one("SELECT count(*) AS n FROM push_subscriptions");
      const 이미 = await d.db.one("SELECT 1 AS x FROM push_subscriptions WHERE endpoint = ?1", endpoint);
      if (!이미 && Number(n?.n || 0) >= MAX_SUBS) {
        return c.json({ ok: false, error: `알림 받는 기기는 ${MAX_SUBS}대까지입니다. 쓰지 않는 기기를 먼저 지워 주십시오.` }, 400);
      }
      await d.db.run(
        `INSERT INTO push_subscriptions (endpoint, label, email, created_at) VALUES (?1, ?2, ?3, ${NOW})
         ON CONFLICT(endpoint) DO UPDATE SET label = excluded.label, email = excluded.email`,
        endpoint, label || null, g.email);
    } catch (e) {
      console.error("push_subscriptions 저장 실패:", e.message);
      return c.json({ ok: false, error: "알림 등록을 저장하지 못했습니다." }, 500);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true });
  });

  /* POST /api/push/unsubscribe — { endpoint } */
  app.post("/api/push/unsubscribe", async (c) => {
    const g = await gate(c);
    if (!g.ok) return c.json({ ok: false, error: g.error }, g.status);
    const d = dbFor(c.env, g);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    let body;
    try { body = await c.req.json(); }
    catch { return c.json({ ok: false, error: "JSON 본문을 읽을 수 없습니다." }, 400); }
    const endpoint = String(body?.endpoint || "").trim();
    if (!endpoint) return c.json({ ok: false, error: "구독 주소(endpoint)가 필요합니다." }, 400);
    try {
      await d.db.run("DELETE FROM push_subscriptions WHERE endpoint = ?1", endpoint);
    } catch (e) {
      console.error("push_subscriptions 삭제 실패:", e.message);
      return c.json({ ok: false, error: "알림 해제를 저장하지 못했습니다." }, 500);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true });
  });

  app.post("/api/push/test", async (c) => {
    const g = await gate(c);
    if (!g.ok) return c.json({ ok: false, error: g.error }, g.status);
    const d = dbFor(c.env, g);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    let body;
    try { body = await c.req.json(); }
    catch { return c.json({ ok: false, error: "JSON 본문을 읽을 수 없습니다." }, 400); }
    const endpoint = String(body?.endpoint || "").trim();
    if (!endpoint) return c.json({ ok: false, error: "구독 주소(endpoint)가 필요합니다." }, 400);

    const k = await signingKey(c.env);
    if (!k.ok) return c.json({ ok: false, error: k.error }, 500);
    const r = await pushOne(c.env, k.key, endpoint);
    if (!r.ok) {
      if (r.gone) {
        try { await d.db.run("DELETE FROM push_subscriptions WHERE endpoint = ?1", endpoint); } catch { /* 무시 */ }
        return c.json({ ok: false, error: "이 기기의 알림 등록이 만료되었습니다. [알림 받기]를 다시 눌러 주십시오." }, 410);
      }
      return c.json({ ok: false, error: r.error.replace(/https?:\/\/\S+/g, "<endpoint>") }, 502);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true });
  });
}
