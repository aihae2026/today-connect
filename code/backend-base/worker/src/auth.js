// Entra ID·Google(Bearer) 토큰 검증.
//
// 막았다. 그러나 개발자 모드 도메인(DEV_EMAIL_DOMAIN)과 기관 도메인은 서로 다르고, 기관은 저마다 다른 도메인을 쓴다.
// 이제 이 파일은 **토큰이 진짜인지만** 확인하고, "이 사람이 어느 기관의 무슨 모드인가" 는
// control.js 의 resolveAccess() 가 컨트롤 DB 를 보고 정한다.
// 라우트는 verifyUser 대신 requireUser 를 쓴다(아래).
// Azure Functions 판의 인증 모듈을 Cloudflare Workers 로 이식한 것 — 검증 규칙(발급자·audience·
// 허용 도메인·admins 조회)은 원본과 동일하고, 아래 두 가지만 런타임에 맞춰 바꿨다:
//   ① process.env → Workers 는 핸들러에 넘어오는 `env` 바인딩을 쓴다(전역 process 가 없다).
//      그래서 모듈 로드 시점에 상수로 굳히지 않고, 요청마다 env 를 받아 JWKS 를 캐시한다.
//   ② mssql(dbo.admins) → D1 바인딩. 파라미터는 D1 이 이름 있는 형식을 지원하지 않아
//      control.js 가 맡는다 — 이 파일은 이제 DB 를 직접 만지지 않는다.)
import { createRemoteJWKSet, jwtVerify, decodeJwt, SignJWT } from "jose";
import { MODE, resolveAccess, devDomain, ipLockRowForInst } from "./control.js";
import { ipGate, isIpExempt } from "./iplock.js";
import { dbFor } from "./db.js";

// Google 발급자 표기는 스킴 있는/없는 두 형태가 모두 유효하다(구글 공식 문서).
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

// JWKS 원격 세트는 "모듈 스코프에 한 번만" 만들어야 캐시가 재사용된다(요청마다 새로 만들면
// 매번 JWKS 를 다시 받아 서브리퀘스트를 낭비한다). 테넌트/발급자별로 하나씩 보관한다.
const jwksCache = new Map();
function jwksFor(url) {
  let set = jwksCache.get(url);
  if (!set) {
    set = createRemoteJWKSet(new URL(url));
    jwksCache.set(url, set);
  }
  return set;
}

async function verifyGoogleToken(env, token) {
  const clientId = env.GOOGLE_CLIENT_ID || "";
  if (!clientId) return { ok: false, status: 500, error: "인증 미설정(GOOGLE_CLIENT_ID)" };
  try {
    const { payload } = await jwtVerify(token, jwksFor("https://www.googleapis.com/oauth2/v3/certs"), {
      audience: clientId,
      issuer: GOOGLE_ISSUERS,
      algorithms: ["RS256"],
    });
    if (payload.email_verified === false) {
      return { ok: false, status: 403, error: "이메일 인증이 확인되지 않은 Google 계정입니다." };
    }
    const email = String(payload.email || "").toLowerCase();
    return { ok: true, email, oid: payload.sub || null, name: payload.name || "", provider: "google", tid: null };
  } catch (e) {
    return { ok: false, status: 401, error: "토큰 검증 실패: " + (e?.message || e) };
  }
}

async function verifyMsToken(env, token) {
  const clientId = env.ENTRA_CLIENT_ID || "";
  if (!clientId) return { ok: false, status: 500, error: "인증 미설정(ENTRA_CLIENT_ID)" };

  let hint;
  try { hint = decodeJwt(token); } catch { return { ok: false, status: 401, error: "토큰 형식이 올바르지 않습니다." }; }

  const tid = String(hint.tid || "").toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(tid)) {
    return { ok: false, status: 401, error: "토큰에 테넌트 정보가 없습니다." };
  }

  try {
    const { payload } = await jwtVerify(
      token,
      /* 테넌트별 키셋과 kid 가 같으므로 공용 엔드포인트 하나만 캐시한다(요청당 JWKS 재취득 방지). */
      jwksFor("https://login.microsoftonline.com/organizations/discovery/v2.0/keys"),
      {
        audience: clientId,
        issuer: `https://login.microsoftonline.com/${tid}/v2.0`,
        algorithms: ["RS256"],
      },
    );
    if (String(payload.tid || "").toLowerCase() !== tid) {
      return { ok: false, status: 401, error: "토큰 검증 실패: tid 불일치" };
    }
    /* email 클레임은 검증되지 않은 값이라 쓰지 않는다 — UPN 계열만. */
    const email = String(payload.preferred_username || payload.upn || "").toLowerCase();
    if (!email) return { ok: false, status: 403, error: "이메일(UPN)을 확인할 수 없는 계정입니다." };
    return { ok: true, email, oid: payload.oid || null, name: payload.name || "", provider: "ms", tid };
  } catch (e) {
    return { ok: false, status: 401, error: "토큰 검증 실패: " + (e?.message || e) };
  }
}

const SESSION_ISS = "todaysconnection";
const SESSION_TTL_SEC = 8 * 60 * 60;

function sessionKey(env) {
  const raw = env.SESSION_JWT_SECRET;
  if (!raw || raw.length < 32) return null;   /* 짧은 비밀은 없는 것으로 친다 */
  return new TextEncoder().encode(raw);
}

export async function issueSessionToken(env, { email, name, provider }) {
  const key = sessionKey(env);
  if (!key) return null;
  return new SignJWT({ name: name || "", provider: provider || "" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(SESSION_ISS)
    .setSubject(String(email).toLowerCase())
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + SESSION_TTL_SEC)
    .sign(key);
}

async function verifySessionToken(env, token) {
  const key = sessionKey(env);
  if (!key) return { ok: false, status: 500, error: "인증 미설정(SESSION_JWT_SECRET)" };
  try {
    const { payload } = await jwtVerify(token, key, { issuer: SESSION_ISS, algorithms: ["HS256"] });
    return { ok: true, email: String(payload.sub || "").toLowerCase(), name: payload.name || "", oid: null,
             provider: payload.provider || "session", tid: null };
  } catch (e) {
    return { ok: false, status: 401, error: "세션이 만료되었습니다. 다시 로그인해 주십시오." };
  }
}

export async function verifyUser(env, request) {
  const authz = request.headers.get("authorization") || "";
  const m = authz.match(/^Bearer\s+(.+)$/i);
  if (!m) return { ok: false, status: 401, error: "인증 토큰이 없습니다." };
  const token = m[1];

  let unverified;
  try {
    unverified = decodeJwt(token);
  } catch {
    return { ok: false, status: 401, error: "토큰 형식이 올바르지 않습니다." };
  }

  /* 우리가 발급한 세션 토큰이면 먼저 알아본다(네이버 로그인 경로). iss 는 아직 신뢰하지 않는
     힌트일 뿐이고, 실제 신뢰는 아래 각 검증 함수가 서명을 확인한 뒤에 생긴다. */
  if (unverified.iss === SESSION_ISS) return verifySessionToken(env, token);
  return GOOGLE_ISSUERS.includes(unverified.iss)
    ? verifyGoogleToken(env, token)
    : verifyMsToken(env, token);
}

const CLASS_ISS = "todaysconnection/class";
const CLASS_TTL_SEC = 10 * 60 * 60;   /* 오전 수업이 끝나고도 남을 만큼, 하루를 넘기지는 않을 만큼 */

const kstToday = () => new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

/* ★ 2026-10-29 [1-2] 코드 세대 표식(ch). 출입증에 "어느 코드로 받았나" 를 박아 두고, 쓸 때마다
   기관 DB 의 지금 코드와 맞춰 본다 — 코드를 폐기·재발급하면 이미 나간 출입증도 즉시 401 이 된다.
   ★ 그냥 해시가 아니라 **HMAC(SESSION_JWT_SECRET)** 이다. 코드는 6자리(90만 개)라 SHA-256 만 박으면
     출입증(JWT 본문은 누구나 읽는다)에서 코드를 몇 초 만에 역산한다. 비밀 없이는 대조표를 만들 수 없다.
   ★ 앞 16자(64비트)만 쓴다 — 출입증 크기를 줄이고, 비교 대상은 같은 수업의 코드 하나뿐이라 충분하다. */
async function codeHash(env, classId, code, issuedAt) {
  const raw = env.SESSION_JWT_SECRET;
  if (!raw || raw.length < 32) return null;
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(raw),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(codeGenMessage(classId, code, issuedAt)));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

/* ★ 2026-11-04 [1-2 후속] 코드 세대에 **저장 시각(issued_at)** 을 넣는다 — 같은 코드로 다시 저장해도
   세대가 바뀌어 옛 출입증이 401 이 된다. codes.js 가 저장마다 밀리초 시각(KST, 예 2026-11-04T10:00:00.123+09:00)을 쓴다.
   ★ issued_at 이 날짜만(YYYY-MM-DD, 이 패치 전 저장분·스키마 기본값)이면 옛 형식 `classId:code` 그대로 —
     배포 순간 이미 나간 출입증을 끊지 않는다. 그 행도 다음 저장에서 시각이 박히면 새 형식으로 넘어간다.
   ★ Rust 판(core/auth.rs)과 글자 하나까지 같아야 한다 — 점진 배포 중 두 판이 서로의 출입증을 받는다. */
export function codeGenMessage(classId, code, issuedAt) {
  const at = issuedAt == null ? "" : String(issuedAt);
  return (!at || /^\d{4}-\d{2}-\d{2}$/.test(at)) ? `${classId}:${code}` : `${classId}:${code}:${at}`;
}

export async function issueClassPass(env, { instId, slug, classId, className, tch, by, code, issuedAt }) {
  const key = sessionKey(env);
  if (!key) return null;
  if (!Number.isInteger(instId) || instId <= 0 || !slug) {
    /* 기관을 모르는 출입증은 만들지 않는다. 부르는 쪽(codes.js)이 tenantFromSlug 를
       통과시켰다면 둘 다 값이 있다 — 없다는 것은 그 경로가 빠졌다는 뜻이다. */
    throw new Error("issueClassPass(): 기관ID 또는 기관 슬러그가 없습니다.");
  }
  if (!code) {
    /* 코드 세대 표식 없는 출입증은 requireActor 가 언제나 401 로 거절한다 — 만들 이유가 없다. */
    throw new Error("issueClassPass(): 강사 코드가 없습니다(코드 세대 표식 ch 를 만들 수 없음).");
  }
  const ch = await codeHash(env, String(classId), String(code), issuedAt);
  return new SignJWT({ inst: instId, sl: String(slug).toLowerCase(),
                       cls: className || "", tch: tch || "", date: kstToday(), by: by || "", ch })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(CLASS_ISS)
    .setSubject(String(classId))
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + CLASS_TTL_SEC)
    .sign(key);
}

async function verifyClassPass(env, token) {
  const key = sessionKey(env);
  if (!key) return { ok: false, status: 500, error: "인증 미설정(SESSION_JWT_SECRET)" };
  let payload;
  try {
    ({ payload } = await jwtVerify(token, key, { issuer: CLASS_ISS, algorithms: ["HS256"] }));
  } catch {
    return { ok: false, status: 401, error: "출석부 이용 시간이 지났습니다. 코드를 다시 입력해 주세요." };
  }
  /* 만료 시간과 별개로 날짜를 한 번 더 본다 — 어제 받은 출입증으로 오늘을 쓰지 못하게. */
  if (payload.date !== kstToday()) {
    return { ok: false, status: 401, error: "어제 받은 출석부입니다. 코드를 다시 입력해 주세요." };
  }
  const instId = Number(payload.inst);
  const slug = String(payload.sl || "").toLowerCase();
  if (!Number.isInteger(instId) || instId <= 0 || !slug) {
    return { ok: false, status: 401, error: "출석부가 갱신되었습니다. 코드를 다시 입력해 주세요." };
  }
  /* [1-2] 코드 세대 표식이 없는 옛 출입증(배포 전 발급분)은 받지 않는다 — 하루짜리라 다시 입력하면 끝난다. */
  const ch = typeof payload.ch === "string" ? payload.ch : "";
  if (!ch) return CLASS_PASS_STALE;
  return { ok: true, instId, slug, classId: String(payload.sub || ""), className: payload.cls || "",
           tch: payload.tch || "", date: payload.date, by: payload.by || "", ch };
}

/* 출입증 401 문구 — 위 verifyClassPass 의 "…코드를 다시 입력해 주세요." 체계를 따른다.
   code 칸은 화면이 갈래를 나눌 때 쓰라고 붙인다(문구만 보고 분기하지 않게). */
const CLASS_PASS_STALE = { ok: false, status: 401, code: "CLASS_PASS_STALE",
  error: "출석부가 갱신되었습니다. 코드를 다시 입력해 주세요." };
const CLASS_PASS_REVOKED = { ok: false, status: 401, code: "CLASS_PASS_REVOKED",
  error: "출석부 코드가 바뀌었거나 폐기되었습니다. 새 코드를 입력해 주세요." };
const CLASS_PASS_CODE_EXPIRED = { ok: false, status: 401, code: "CLASS_PASS_CODE_EXPIRED",
  error: "출석부 코드의 유효기간이 지났습니다. 기관에 재발급을 요청한 뒤 코드를 다시 입력해 주세요." };
const CLASS_PASS_INST_INACTIVE = { ok: false, status: 401, code: "CLASS_PASS_INST_INACTIVE",
  error: "기관 사용이 중지되어 출석부를 열 수 없습니다. 기관에 문의한 뒤 코드를 다시 입력해 주세요." };

/**
 * [1-2] 출입증이 **지금도** 유효한 코드에서 나온 것인지 기관 DB 에서 확인한다.
 * ★ 기관 DB 핸들은 db.js dbFor 로 연다 — 바인딩을 고르는 유일한 통로이고, 출입증에 박힌
 *   (instId, slug) 는 서명으로 보증된 값이라 tenantFromSlug 가 주는 것과 같은 자격이다.
 *   라우트(attendance.js 등)는 지금처럼 requireInst → dbFor 를 따로 부른다(래퍼 생성뿐, D1 읽기 아님).
 * ★ 캐시하지 않는다 — 폐기·재발급 즉시성이 우선이다. 요청당 기관 D1 읽기 +1(PK 1행).
 */
async function classCodeStillValid(env, p) {
  const d = dbFor(env, { instId: p.instId, slug: p.slug });
  if (!d.ok) return d;
  let row;
  try {
    row = await d.db.one("SELECT code, exp, issued_at FROM instructor_codes WHERE class_id = ?1 LIMIT 1", p.classId);
  } catch (e) {
    console.error("강사 코드 확인 실패:", e?.message || e);
    return { ok: false, status: 503, code: "TENANT_DB_DOWN", error: "출석부 코드를 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요." };
  }
  if (!row) return CLASS_PASS_REVOKED;
  if ((await codeHash(env, p.classId, String(row.code), row.issued_at)) !== p.ch) return CLASS_PASS_REVOKED;
  if (row.exp && String(row.exp) < kstToday()) return CLASS_PASS_CODE_EXPIRED;
  return { ok: true };
}

export async function requireActor(env, request) {
  const authz = request.headers.get("authorization") || "";
  const m = authz.match(/^Bearer\s+(.+)$/i);
  if (m) {
    let iss = null;
    try { iss = decodeJwt(m[1]).iss; } catch { /* 형식이 깨진 토큰은 아래 requireUser 가 알린다 */ }
    if (iss === CLASS_ISS) {
      const p = await verifyClassPass(env, m[1]);
      if (!p.ok) return p;
      /* ★ 2026-10-14 접속 IP 고정 — 출입증은 강사 것이라 예외가 없다. IP 정책은 control.js 의 30초 캐시를 타고,
         ★ 2026-11-04 기관 status 는 요청마다 캐시 없이 읽는다(컨트롤 D1 읽기 요청당 1회). 장애면 503. */
      let ipRow;
      try { ipRow = await ipLockRowForInst(env, p.instId); }
      catch (e) {
        console.error("접속 IP 고정 정책 조회 실패:", e?.message || e);
        return { ok: false, status: 503, code: "CONTROL_DOWN", error: "기관 설정을 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요." };
      }
      /* [1-2] 기관 상태 — 위 조회가 매번 새로 읽은 status. 없는 기관·pending·suspended 모두 401. */
      if (!ipRow || ipRow.status !== "active") return CLASS_PASS_INST_INACTIVE;
      const blocked = await ipGate(env, request, { row: ipRow, kind: "tch", actor: p.by || `강사코드:${p.classId}`, target: ipRow?.domain || p.slug });
      if (blocked) return blocked;
      /* [1-2] 코드 세대 — IP 관문 뒤에 둔다(막힌 주소가 기관 D1 을 읽게 하지 않는다). */
      const live = await classCodeStillValid(env, p);
      if (!live.ok) return live;
      return {
        ok: true, kind: "tch", mode: MODE.USER, isDev: false,
        /* 출입증에 박힌 기관. URL 은 쳐다보지 않는다 — 슬러그도 경로가 아니라 토큰에서 온다. */
        instId: p.instId, instSlug: p.slug,
        classId: p.classId, className: p.className, name: p.tch,
        /* 감사 이력에 남을 행위자. SSO 로 들어온 강사면 그 이메일이, 아니면 코드 진입 표시가 남는다. */
        email: p.by || `강사코드:${p.classId}:${p.tch || "이름없음"}`,
      };
    }
  }
  const u = await requireUser(env, request);
  if (!u.ok) return u;
  return { ...u, kind: "user" };
}

export async function requireUser(env, request) {
  const u = await verifyUser(env, request);
  if (!u.ok) return u;
  const access = await resolveAccess(env, u);
  if (!access.ok) return access;
  /* ★ 2026-10-14 접속 IP 고정 — resolveAccess 가 이미 읽은 기관 행(ip_* 칸 포함)으로 판정한다(추가 읽기 0).
     관리자·개발자·예약 도메인(운영자)은 예외. 막히면 403 IP_NOT_ALLOWED(iplock.js). */
  if (access.institution && !isIpExempt(env, { ...u, ...access })) {
    const blocked = await ipGate(env, request, { row: access.institution, kind: "user", actor: u.email, target: access.institution.domain });
    if (blocked) return blocked;
  }
  return {
    ...u, ...access,
    instId: access.institution?.id ?? null,
    instSlug: access.institution?.slug ?? null,
  };
}

export function requireInst(u) {
  const id = u?.instId;
  if (!Number.isInteger(id) || id <= 0) {
    return { ok: false, status: 403, error: "개발자 모드는 기관 데이터를 볼 수 없습니다." };
  }
  return { ok: true, instId: id, slug: u.instSlug || null };
}

/** requireUser + 관리자 확인. 관리자가 아니면 403. */
export async function requireAdmin(env, request) {
  const u = await requireUser(env, request);
  if (!u.ok) return u;
  if (u.mode !== MODE.ADMIN) {
    return { ok: false, status: 403, error: "관리자 권한이 없습니다." };
  }
  return u;
}

export async function requireDev(env, request) {
  const u = await requireUser(env, request);
  if (!u.ok) return u;
  /* resolveAccess 가 이미 같은 판정을 했지만 여기서 한 번 더 잠근다 — 개발자 라우트는
     기관 전체를 만지므로, 판정이 한 곳에만 있으면 그 한 곳의 실수가 곧 전부다. */
  if (!devDomain(env)) {
    /* fail-closed — DEV_EMAIL_DOMAIN 이 없는 배포에서는 개발자 경로를 통째로 닫는다. */
    return { ok: false, status: 403, error: "개발자 모드가 설정되지 않은 서버입니다(DEV_EMAIL_DOMAIN 없음)." };
  }
  const devTid = String(env.DEV_ENTRA_TENANT_ID || "").toLowerCase();
  if (!u.isDev || u.provider !== "ms" || !devTid || String(u.tid || "").toLowerCase() !== devTid) {
    return { ok: false, status: 403,
             error: `개발자 모드는 ${devDomain(env)} 계정으로 로고를 눌러 Microsoft 로그인해야 합니다.` };
  }
  return u;
}
