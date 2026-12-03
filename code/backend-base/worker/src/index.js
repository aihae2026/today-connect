// 오늘의연결 — Cloudflare Workers 백엔드(Hono + D1).
// Azure Functions 판을 이식한 것. 라우트 경로·응답 계약은 원본과 동일하게 유지해
// 프론트(deploy/index.html)가 API_BASE 만 바꾸면 그대로 동작하도록 했다.
//
// 기관마다 `DB_<슬러그대문자>` 바인딩을 하나씩 적고, db.js 가 그중 하나를 골라 준다.
//   · 로그인이 필요한 라우트의 기관은 **언제나 자격증명에서** 나온다
//     (SSO 토큰 → institutions.id·slug · 강사 출입증 → inst·sl 클레임 · 동기화 키 → sync_keys).
//   · 주소(slug)로 기관을 정하는 것은 **로그인이 아예 없는 공개 라우트 네 곳뿐**이다
//     (/api/public/:slug/institution · /logo · /classes · /instructor-codes/session).
//     그래서 "@A 직원이 주소만 바꿔 B기관을 본다" 가 성립하지 않는다 — tenant.js 머리말 참고.
//   · 데이터 질의는 전부 db.js 의 dbFor() 가 고른 바인딩으로만 나간다. 바인딩이 없으면
//     기본 DB 로 떨어지지 않고 503 이다. 검사: env.DB · env[ · DB_ 가 db.js 밖에 0건이어야 한다.
//
//   GET  /api/me                 로그인 검증 + 관리자 여부
//   POST /api/auth/naver-login   네이버 인가코드 → 토큰교환 → 프로필 → 관리자 판정
// 나머지 CRUD(classes/roster/attendance/members/app-config/instructor-codes/sms/*)는
// 아래 register*Routes 로 모듈마다 갈라 붙인다.
import { Hono } from "hono";
/* 판 번호 — package.json 의 version(= 저장소 루트 VERSION, test/version-consistency-test.mjs 가 대조)을 묶을 때 넣는다. */
import pkg from "../package.json" with { type: "json" };
import { cors } from "hono/cors";
import { requireUser, issueSessionToken } from "./auth.js";
import { registerAttendanceRoutes } from "./attendance.js";
import { registerCatalogRoutes } from "./catalog.js";
import { registerCodeRoutes } from "./codes.js";
import { registerControlRoutes } from "./institutions.js";
import { registerExportRoutes } from "./export.js";
import { registerInterventionRoutes } from "./interventions.js";
import { registerAnalysisRoutes } from "./analysis-routes.js";
import { registerSmsRoutes } from "./sms.js";
import { registerPolicyRoutes } from "./policy.js";
import { registerTermRoutes } from "./terms.js";
import { registerPushRoutes } from "./push.js";
import { registerPcSyncRoutes } from "./pcsync.js";
import { registerRetentionRoutes } from "./retention.js";   /* ★ 학기 경계 서버 정리(/api/pc/retention/*) — 설계안 §3 */
import { resolveAccess, publicInstitution, MODE, auditLogin } from "./control.js";
import { ipGate, isIpExempt, isBlocked, blockedResponse } from "./iplock.js";
import { registerIpLockRoutes } from "./iplock-routes.js";

const app = new Hono();

app.use("/api/*", async (c, next) => {
  const list = (c.env.CORS_ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return cors({
    origin: list.length ? list : "*",
    allowHeaders: ["Content-Type", "Authorization"],
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    maxAge: 86400,
  })(c, next);
});

/* ★ 2026-10-14 접속 IP 고정 — 자격증명 해석 자리(auth.js·synckey.js·tenant.js)가 막은 요청은 표시만 남긴다.
   라우트마다 오류 모양이 달라도(code 를 안 싣는 라우트가 대부분) 여기서 응답을 **403 IP_NOT_ALLOWED 하나로**
   고정한다 — 프런트·PC 프로그램은 이 code 하나로 "등록된 WiFi 가 아님" 을 가른다. 라우트가 그 표시를 무시하고
   성공(2xx)을 냈다면(예: 강사 코드 세션이 '로그인한 사람 이메일' 을 덧붙이려다 남의 기관 정책에 걸린 경우) 건드리지 않는다. */
app.use("/api/*", async (c, next) => {
  await next();
  if (c.res.status === 403 && isBlocked(c.req.raw)) c.res = blockedResponse();
});

const noStore = (c) => c.header("Cache-Control", "no-store");

app.get("/api/me", async (c) => {
  const u = await requireUser(c.env, c.req.raw);
  if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
  /* 로그인 감사. 프론트는 SSO 를 마친 직후에만 이 라우트를 부르므로(afterProviderLogin)
     여기가 Microsoft·Google 의 "로그인 성공" 지점이다. 네이버는 자기 라우트에서 부른다. */
  await auditLogin(c.env, u);
  noStore(c);
  return c.json({
    ok: true,
    email: u.email,
    name: u.name,
    mode: u.mode,
    isDev: u.isDev,
    isAdmin: u.mode === MODE.ADMIN,
    needsSetup: u.needsSetup,
    institution: publicInstitution(u.institution),
  });
});

app.post("/api/auth/naver-login", async (c) => {
  const clientId = c.env.NAVER_CLIENT_ID || "";
  const clientSecret = c.env.NAVER_CLIENT_SECRET || "";
  const missing = [];
  if (!clientId) missing.push("NAVER_CLIENT_ID");
  if (!clientSecret) missing.push("NAVER_CLIENT_SECRET");
  if (missing.length) {
    return c.json(
      {
        ok: false,
        error:
          "네이버 로그인이 아직 설정되지 않았습니다. 다른 방법으로 로그인하시거나 담당자에게 알려 주십시오." +
          " (서버에 " + missing.join(" · ") + " 가 없습니다 — `npx wrangler secret put " + missing[0] + "`)",
      },
      500,
    );
  }

  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: "요청 본문을 읽지 못했습니다." }, 400);
  }
  const { code, state } = body || {};
  if (!code) return c.json({ ok: false, error: "code 가 없습니다." }, 400);

  // ① 인가 코드 → 액세스 토큰 (client_secret 은 여기서만 쓴다)
  let tokenRes;
  try {
    const q = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      client_secret: clientSecret,
      code,
    });
    if (state) q.set("state", state);
    tokenRes = await fetch(`https://nid.naver.com/oauth2.0/token?${q}`).then((r) => r.json());
  } catch (e) {
    return c.json({ ok: false, error: "네이버 토큰 교환 요청에 실패했습니다: " + (e?.message || e) }, 502);
  }
  if (!tokenRes.access_token) {
    return c.json(
      {
        ok: false,
        error:
          "네이버 토큰 교환에 실패했습니다: " +
          (tokenRes.error_description || tokenRes.error || "알 수 없음"),
      },
      401,
    );
  }

  // ② 액세스 토큰 → 프로필(네이버는 id_token 이 없어 프로필 API 로만 받는다)
  let profRes;
  try {
    profRes = await fetch("https://openapi.naver.com/v1/nid/me", {
      headers: { Authorization: "Bearer " + tokenRes.access_token },
    }).then((r) => r.json());
  } catch (e) {
    return c.json({ ok: false, error: "네이버 프로필 조회에 실패했습니다: " + (e?.message || e) }, 502);
  }
  if (profRes.resultcode !== "00" || !profRes.response) {
    return c.json({ ok: false, error: "네이버 프로필을 받지 못했습니다." }, 401);
  }

  const email = String(profRes.response.email || "").toLowerCase();
  const name = profRes.response.name || profRes.response.nickname || "";
  if (!email) {
    return c.json(
      { ok: false, error: "이메일 제공에 동의하지 않은 계정입니다. 네이버 로그인 동의항목에서 이메일을 필수로 열어 주십시오." },
      403,
    );
  }
  const access = await resolveAccess(c.env, { email, name, provider: "naver" });
  if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  /* 접속 IP 고정 — 세션 토큰을 내주기 전에(requireUser 를 거치지 않는 유일한 로그인 경로). */
  if (access.institution && !isIpExempt(c.env, { ...access, email })) {
    const blocked = await ipGate(c.env, c.req.raw, { row: access.institution, kind: "naver", actor: email, target: access.institution.domain });
    if (blocked) return c.json(blocked, 403);
  }
  await auditLogin(c.env, { ...access, email, provider: "naver" });

  const sessionToken = await issueSessionToken(c.env, { email, name, provider: "naver" });
  noStore(c);
  return c.json({
    ok: true,
    email,
    name,
    accessToken: sessionToken,           /* 프론트가 이후 요청의 Bearer 로 쓴다 */
    sessionIssued: !!sessionToken,
    mode: access.mode,
    isDev: access.isDev,
    isAdmin: access.mode === MODE.ADMIN,
    needsSetup: access.needsSetup,
    institution: publicInstitution(access.institution),
  });
});

/* 기관(컨트롤 DB) — 개발자용 도메인 등록/주소(slug) 부여/목록, 관리자용 기관명·로고 설정
   + 로그인 없이 열리는 GET /api/public/:slug/institution · /logo (로그인 전 화면의 기관 머리글) */
registerControlRoutes(app);

/* 출석부 — GET /api/classes · GET /api/classes/:id/roster · PUT /api/attendance
   + 로그인 없이 열리는 GET /api/public/:slug/classes (교실 태블릿의 "오늘의 수업") */
registerAttendanceRoutes(app);

registerCatalogRoutes(app);

/* 강사 코드 — 발급·폐기(관리자) · 검증(로그인한 사람)
   + 로그인 없이 열리는 POST /api/public/:slug/instructor-codes/session (코드 → 수업 출입증) */
registerCodeRoutes(app);

registerInterventionRoutes(app);
registerAnalysisRoutes(app);

registerExportRoutes(app);
registerSmsRoutes(app);

registerPolicyRoutes(app);

registerPushRoutes(app);

/* 학사일정(학기·방학) — GET 은 강사 출입증도 읽는다(출석부 날짜 판정이 같아야 한다).
   PUT 은 관리자만. PUT /api/classes 와 경로가 갈려 있어 수업 열의 COALESCE 보존 계약을 밟지 않는다. */
registerTermRoutes(app);

/* ★ PC 원본 전환(2026-10-13) — 원본 PC 와의 받은편지함·올림·이관·조회 대행·부트스트랩(/api/pc/*) + 관리자 모드 전환.
   data_mode='server'(컨트롤 DB · 기본) 기관에서는 전부 휴면이다 — 기존 라우트의 응답이 한 글자도 달라지지 않는다. */
registerPcSyncRoutes(app);
registerRetentionRoutes(app);

/* ★ 접속 IP 고정(2026-10-14) — GET/PUT /api/admin/ip-lock (기관 관리자). 강제는 auth.js·synckey.js·tenant.js. */
registerIpLockRoutes(app);

/* 상태 확인용(인증 불필요) — 배포·터널 없이도 살아있는지 바로 볼 수 있게 둔다. */
app.get("/api/health", (c) => c.json({ ok: true, at: new Date().toISOString(), version: pkg.version }));

export default app;
