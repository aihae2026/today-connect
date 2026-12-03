// ═══════════════════════════════════════════════════════════════════════════
// 동기화 키 — 기관 담당자 PC 의 "로컬 동기화 프로그램"이 서버를 부를 때 쓰는 자격증명.
//
// 받아, 담당자 PC 에 있는 회원명부와 결합해 실명으로 되살린다. 서버에는 전화번호가 없다.
//
//   · 그 프로그램에는 사람이 앉아 있지 않다. 8시간짜리 세션 토큰은 밤새 돌 수 없고,
//     담당자 비밀번호를 PC 에 적어 두게 만드는 순간 그게 제일 큰 구멍이 된다.
//   · 권한 범위도 다르다. 이 키로 열리는 것은 export.js 의 세 라우트뿐이고
//     (출결 내려받기 · 개입 기록 내려받기 · 하트비트),
//     그 응답에는 이름·전화번호가 애초에 들어가지 않는다(누구인지 모르는 기록).
//
// 해시만 남기고, 검증도 "받은 키를 해시해서 찾는" 방식이다. 그래서 평문은 발급 응답
// (해시로 조회하므로 문자열 비교가 없다 = 타이밍 공격 여지도 없다.)
//
// 이 키는 **기관을 정하는 자격증명**이다. 프로그램은 키 하나만 보내고 주소도 기관명도 보내지
// 않으므로, 서버는 어느 D1 을 열지 정하기 **전에** 이 키가 어느 기관인지 알아야 한다.
// 그래서 sync_keys 표는 기관 DB 가 아니라 **컨트롤 DB** 에 있다(sql/schema-control.sql).
// 기관 DB 안에 두면 키의 주인을 찾으려고 전 기관 DB 를 훑어야 하는데, 그것은 하면 안 되는
// 짓이다(남의 기관 DB 를 매 요청 여는 셈).
//
// 이 파일은 그래서 D1 을 직접 만지지 않는다 — 컨트롤 DB 쪽은 control.js 의 다섯 함수
// (findSyncKeyOwner / touchSyncKey / getSyncKeyStatus / saveSyncKey / deleteSyncKey)에 맡긴다.
//   "한 행짜리 표를 비운다" 라는 옳은 코드였지만, 이 표를 여러 기관이 나눠 쓰는 지금은
// ═══════════════════════════════════════════════════════════════════════════
import { requireAdmin, requireInst } from "./auth.js";
import { ipGate } from "./iplock.js";
import {
  findSyncKeyOwner, touchSyncKey, getSyncKeyStatus, saveSyncKey, deleteSyncKey,
} from "./control.js";

const KEY_PREFIX = "tcsync_";

/** 32바이트 난수 → base64url. 패딩(=)과 +/ 를 빼서 헤더·설정파일에 그대로 붙여 넣을 수 있게 한다. */
function newPlainKey() {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  let bin = "";
  for (const b of buf) bin += String.fromCharCode(b);
  const b64 = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return KEY_PREFIX + b64;
}

/** SHA-256 → 소문자 hex. DB 에는 이 값만 들어간다. */
async function hashKey(plain) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(plain));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const KEY_INVALID = { ok: false, status: 401, error: "동기화 키가 올바르지 않습니다." };

export async function requireSyncKey(env, request) {
  const m = (request.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (!m) return KEY_INVALID;
  const plain = m[1].trim();
  /* 접두사부터 본다. SSO 토큰(JWT)이 잘못 들어온 경우 DB 를 두드리지 않고 끝낸다. */
  if (!plain.startsWith(KEY_PREFIX)) return KEY_INVALID;

  const keyHash = await hashKey(plain);
  let owner;
  try {
    owner = await findSyncKeyOwner(env, keyHash);
  } catch (e) {
    /* 표가 아직 없는 배포 = 아무도 발급받지 않은 상태와 같다. 열어 주지 않는다. */
    console.error("sync_keys 조회 실패 — 컨트롤 DB 에 표가 없을 수 있습니다:", e.message);
    return KEY_INVALID;
  }
  if (!owner) return KEY_INVALID;
  if (!Number.isInteger(owner.instId) || owner.instId <= 0 || !owner.slug) return KEY_INVALID;

  /* ★ 2026-10-14 접속 IP 고정 — 원본 PC·동기화 프로그램도 기관 WiFi 에서만. 키 주인 조회의 JOIN 에 얹은
     ip_* 칸으로 판정한다(추가 읽기 0). 막히면 last_used_at 도 갱신하지 않는다(쓰기 0). */
  const blocked = await ipGate(env, request, { row: owner.ipLock, kind: "pc", actor: "pc:" + owner.slug, target: owner.ipLock?.domain || owner.slug });
  if (blocked) return blocked;

  /* 마지막 사용 시각 갱신. 담당자가 "동기화가 언제까지 돌았나"를 볼 수 있게 하는 것이
     목적이지 인증의 일부가 아니므로, 실패해도 본 작업(출결 내려주기)은 막지 않는다. */
  try {
    await touchSyncKey(env, keyHash);
  } catch (e) { console.error("sync_keys.last_used_at 갱신 실패:", e.message); }

  return { ok: true, keyHash, instId: owner.instId, slug: owner.slug };
}

async function keyStatus(env, instId) {
  const row = await getSyncKeyStatus(env, instId);
  return row
    ? { issued: true, createdAt: row.created_at, createdBy: row.created_by || "", lastUsedAt: row.last_used_at || null }
    : { issued: false, createdAt: null, createdBy: "", lastUsedAt: null };
}

export function registerSyncKeyRoutes(app) {
  /* GET /api/sync-key — 발급 여부·마지막 사용 시각만. 관리자만.
     "동기화가 돌고 있는가"를 확인하는 화면용이다. 키를 다시 보여 주는 경로는 없다. */
  app.get("/api/sync-key", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
    const t = requireInst(u);
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, ...(await keyStatus(c.env, t.instId)) });
  });

  app.post("/api/sync-key", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
    const t = requireInst(u);
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    if (!t.slug) {
      return c.json({ ok: false, error: "기관 주소가 아직 부여되지 않아 동기화 키를 만들 수 없습니다. 담당자에게 알려 주십시오." }, 409);
    }

    const plain = newPlainKey();
    const keyHash = await hashKey(plain);
    try {
      await saveSyncKey(c.env, t.instId, keyHash, u.email || "");
    } catch (e) {
      console.error("sync_keys 발급 실패:", e.message);
      return c.json({ ok: false, error: "동기화 키를 저장하지 못했습니다. 담당자에게 알려 주십시오." }, 500);
    }

    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true,
      key: plain,
      /* 화면이 "지금이 아니면 다시 볼 수 없다"를 반드시 알리도록 서버가 문구를 함께 준다. */
      notice: "이 키는 지금 한 번만 표시됩니다. 동기화 프로그램에 넣고 이 창을 닫으십시오.",
      ...(await keyStatus(c.env, t.instId)),
    });
  });

  /* DELETE /api/sync-key — 폐기. 관리자만. 담당자 PC 를 잃어버렸을 때 즉시 끊는 수단이다. */
  app.delete("/api/sync-key", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
    const t = requireInst(u);
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    try {
      await deleteSyncKey(c.env, t.instId);
    } catch (e) {
      console.error("sync_keys 폐기 실패:", e.message);
      return c.json({ ok: false, error: "동기화 키를 지우지 못했습니다. 담당자에게 알려 주십시오." }, 500);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, ...(await keyStatus(c.env, t.instId)) });
  });
}
