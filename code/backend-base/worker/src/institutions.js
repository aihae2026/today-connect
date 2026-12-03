// ═══════════════════════════════════════════════════════════════════════════
// 기관 라우트 — 컨트롤 DB(env.CONTROL)만 만진다. 기관 데이터 D1 은 건드리지 않는다.
//
// 세 모드의 권한 경계를 여기서 코드로 못박는다:
//   개발자(dev)  — 도메인 등록·삭제·상태변경, 전체 기관 목록. 기관의 수업·출결은 못 본다(D31)
//   관리자(adm)  — 자기 기관의 이름·로고 수정, 자기 기관의 관리자 추가·해제
//   사용자(user) — 자기 기관 정보를 **읽기만** 한다(로고·기관명 표시용)
// ═══════════════════════════════════════════════════════════════════════════
import { requireUser, requireAdmin, requireDev } from "./auth.js";
import {
  MODE, listInstitutions, registerInstitution, deleteInstitution, setInstitutionStatus,
  setupInstitution, updateInstitution, getInstitution, getInstitutionBySlug, publicInstitution,
  setInstitutionSlug,
  listInstitutionAdmins, grantAdmin, revokeAdmin, domainOf,
  listInvites, listAdminInvites, inviteMember, removeInvite,
  saveIpLock, audit,
} from "./control.js";
import { parseAllowColumn } from "./iplock.js";
import { tenantFromSlug, openInstitution } from "./tenant.js";

const fail = (c, r) => c.json({ ok: false, error: r.error }, r.status || 400);

async function readJson(c) {
  try {
    return { ok: true, body: await c.req.json() };
  } catch {
    return { ok: false, error: "JSON 본문을 읽을 수 없습니다.", status: 400 };
  }
}

export function registerControlRoutes(app) {

  /* GET /api/public/:slug/institution — 로그인 전 화면의 기관 머리글용 */
  app.get("/api/public/:slug/institution", async (c) => {
    const t = await tenantFromSlug(c.env, c.req.param("slug"));
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, institution: openInstitution(t.inst) });
  });

  app.get("/api/public/:slug/logo", async (c) => {
    const t = await tenantFromSlug(c.env, c.req.param("slug"));
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    const inst = await getInstitutionBySlug(c.env, t.inst.slug, { withLogo: true });
    if (!inst || !inst.logo_data) return c.json({ ok: false, error: "등록된 로고가 없습니다." }, 404);
    const bin = Uint8Array.from(atob(inst.logo_data), (ch) => ch.charCodeAt(0));
    return new Response(bin, {
      headers: {
        "Content-Type": inst.logo_mime,
        /* 로그인 전 화면이라 사용자별로 다르지 않다 — private 이 아니어도 된다.
           바꾸면 바로 보여야 하므로 짧게만 캐시한다(인증 판과 같은 60초). */
        "Cache-Control": "public, max-age=60",
      },
    });
  });

  // ── 모두 ────────────────────────────────────────────────────────────────
  /* GET /api/institution — 내 기관 정보(이름·상태·로고 유무). 로고 본문은 별도 요청. */
  app.get("/api/institution", async (c) => {
    const u = await requireUser(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    if (!u.institution) return c.json({ ok: true, institution: null, mode: u.mode });
    return c.json({ ok: true, institution: publicInstitution(u.institution), mode: u.mode, needsSetup: u.needsSetup });
  });

  /* GET /api/institution/logo — 로고 이미지 자체. <img src> 로 바로 쓸 수 있게 이미지로 돌려준다.
     인증이 필요하므로 <img> 태그에 그냥 걸 수는 없다 — 프론트가 fetch 로 받아 blob URL 을 만든다. */
  app.get("/api/institution/logo", async (c) => {
    const u = await requireUser(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const inst = u.institution && (await getInstitution(c.env, u.institution.domain, { withLogo: true }));
    if (!inst || !inst.logo_data) return c.json({ ok: false, error: "등록된 로고가 없습니다." }, 404);
    const bin = Uint8Array.from(atob(inst.logo_data), (ch) => ch.charCodeAt(0));
    return new Response(bin, {
      headers: {
        "Content-Type": inst.logo_mime,
        // 기관 로고는 자주 바뀌지 않지만, 바꾸면 바로 보여야 하므로 짧게만 캐시한다.
        "Cache-Control": "private, max-age=60",
      },
    });
  });

  // ── 관리자 ──────────────────────────────────────────────────────────────
  app.post("/api/institution/setup", async (c) => {
    const u = await requireUser(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    if (!u.institution) {
      return c.json({ ok: false, error: "개발자 계정에는 설정할 기관이 없습니다." }, 400);
    }
    if (!u.needsSetup) {
      return c.json({ ok: false, error: "이미 설정이 끝난 기관입니다." }, 409);
    }
    const j = await readJson(c);
    if (!j.ok) return fail(c, j);
    const r = await setupInstitution(c.env, u.email, u.institution.domain, {
      name: j.body?.name,
      logoMime: j.body?.logoMime,
      logoData: j.body?.logoData,
    });
    if (!r.ok) return fail(c, r);
    return c.json({ ok: true, institution: publicInstitution(r.institution) });
  });

  /* PUT /api/institution — 기관명·로고·화면 설정(글씨 크기·화면 비율) 수정. 자기 기관만.
     ★ 권한·기관 경계는 이 두 줄이 전부다: requireAdmin 이 관리자가 아닌 사람을 403 으로
       막고(강사·일반 사용자가 여기로 오면 그 줄에서 끝난다), 대상 도메인은 본문이 아니라
       **토큰이 판정한 u.institution.domain** 이라 남의 기관을 가리킬 방법이 없다.
       글씨 크기(2026-09-16)도 화면 비율(2026-09-17)도 이 구조를 그대로 탄다 —
       설정이 늘 때마다 새 엔드포인트를 만들지 않는 이유다. */
  app.put("/api/institution", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const j = await readJson(c);
    if (!j.ok) return fail(c, j);
    const r = await updateInstitution(c.env, u.email, u.institution.domain, {
      name: j.body?.name,
      logoMime: j.body?.logoMime,
      logoData: j.body?.logoData,
      clearLogo: !!j.body?.clearLogo,
      /* 키가 아예 없으면 undefined 로 남아 손대지 않는다(기관명만 고치는 저장을 방해하지
         않는다). 값 검증은 control.js 의 instSetting 이 만든 validate 가 한다 — 틀린 값은 400,
         컨트롤 DB 이행이 아직이면 409(조용히 삼키지 않는다). 두 설정이 같은 규칙을 탄다. */
      textSize: j.body?.textSize,
      appRatio: j.body?.appRatio,
    });
    if (!r.ok) return fail(c, r);
    return c.json({ ok: true, institution: publicInstitution(r.institution) });
  });

  /* GET/POST/DELETE /api/institution/admins — 자기 기관의 관리자 명단 */
  app.get("/api/institution/admins", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    return c.json({ ok: true, admins: await listInstitutionAdmins(c.env, u.institution.domain) });
  });

  app.post("/api/institution/admins", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const j = await readJson(c);
    if (!j.ok) return fail(c, j);
    const r = await grantAdmin(c.env, u.email, u.institution.domain, j.body?.email);
    if (!r.ok) return fail(c, r);
    return c.json({ ok: true, admins: await listInstitutionAdmins(c.env, u.institution.domain) });
  });

  app.delete("/api/institution/admins/:email", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const r = await revokeAdmin(c.env, u.email, u.institution.domain, c.req.param("email"));
    if (!r.ok) return fail(c, r);
    return c.json({ ok: true, admins: await listInstitutionAdmins(c.env, u.institution.domain) });
  });

  app.get("/api/institution/members", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    return c.json({ ok: true, members: await listInvites(c.env, u.institution.domain) });
  });

  app.post("/api/institution/members", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const j = await readJson(c);
    if (!j.ok) return fail(c, j);
    const r = await inviteMember(c.env, u.email, u.institution.domain, j.body?.email, j.body?.role || "user");
    if (!r.ok) return fail(c, r);
    return c.json({ ok: true, members: await listInvites(c.env, u.institution.domain) });
  });

  app.delete("/api/institution/members/:email", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const r = await removeInvite(c.env, u.email, u.institution.domain, c.req.param("email"));
    if (!r.ok) return fail(c, r);
    return c.json({ ok: true, members: await listInvites(c.env, u.institution.domain) });
  });

  // ── 개발자 ──────────────────────────────────────────────────────────────
  app.get("/api/dev/institutions", async (c) => {
    const u = await requireDev(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    return c.json({ ok: true, institutions: await listInstitutions(c.env) });
  });

  /* POST /api/dev/institutions — 도메인 등록. 이름은 비운 채로 만든다(그 기관 첫 관리자가 짓는다). */
  app.post("/api/dev/institutions", async (c) => {
    const u = await requireDev(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const j = await readJson(c);
    if (!j.ok) return fail(c, j);
    /* slug(기관 주소)를 함께 받는다 — 지금 정해 두면 그 자리에서 기관에 알려 줄 수 있고,
       비워 두면 나중에 아래 /slug 라우트로 붙인다(주소가 없으면 공개 화면이 열리지 않는다). */
    const r = await registerInstitution(c.env, u.email, j.body?.domain, j.body?.slug);
    if (!r.ok) return fail(c, r);
    return c.json({ ok: true, institutions: await listInstitutions(c.env) });
  });

  app.put("/api/dev/institutions/:domain/slug", async (c) => {
    const u = await requireDev(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const j = await readJson(c);
    if (!j.ok) return fail(c, j);
    const r = await setInstitutionSlug(c.env, u.email, c.req.param("domain"), j.body?.slug);
    if (!r.ok) return fail(c, r);
    return c.json({ ok: true, institutions: await listInstitutions(c.env) });
  });

  /* PUT /api/dev/institutions/:domain/status — 사용 중지·재개 */
  app.put("/api/dev/institutions/:domain/status", async (c) => {
    const u = await requireDev(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const j = await readJson(c);
    if (!j.ok) return fail(c, j);
    const r = await setInstitutionStatus(c.env, u.email, c.req.param("domain"), j.body?.status);
    if (!r.ok) return fail(c, r);
    return c.json({ ok: true, institutions: await listInstitutions(c.env) });
  });

  /* ★ 2026-10-14 D11 — PUT /api/dev/institutions/:domain/ip-lock {enabled:false} — 운영자(개발자 모드)가 기관의 접속 IP 고정을 끈다.
     기관 관리자가 0명(퇴사·계정 삭제)이면 기관 쪽에서 아무도 끌 수 없어 직원·강사·원본 PC 가 계속 막힌다 — 그 탈출구.
     끄기만 한다(켜기는 기관 관리자 몫 — 400). 허용 목록은 지우지 않고 그대로 둔다(관리자가 다시 켤 수 있게).
     감사: saveIpLock 의 'institution.ip-lock'(끄기·개수) + 운영자 경로임을 밝히는 'institution.ip-lock.dev-off' 한 줄. */
  app.put("/api/dev/institutions/:domain/ip-lock", async (c) => {
    const u = await requireDev(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const j = await readJson(c);
    if (!j.ok) return fail(c, j);
    if (j.body?.enabled !== false) {
      return c.json({ ok: false, code: "IP_LOCK_DEV_OFF_ONLY", error: "운영자 경로는 접속 IP 고정 **끄기**만 합니다(enabled:false). 켜기는 기관 관리자가 보안 › [접속 IP 고정] 칸에서 합니다." }, 400);
    }
    const dom = String(c.req.param("domain") || "").toLowerCase();
    const inst = await getInstitution(c.env, dom);
    if (!inst) return c.json({ ok: false, error: `등록되지 않은 도메인입니다: ${dom}` }, 404);
    const keep = parseAllowColumn(inst.ip_allow);
    const r = await saveIpLock(c.env, u.email, inst.id, { enabled: false, list: keep });
    if (!r.ok) return c.json({ ok: false, code: r.code, error: r.error }, r.status || 400);
    await audit(c.env, u.email, "institution.ip-lock.dev-off", dom,
      `운영자(개발자 모드)가 접속 IP 고정을 껐습니다 · 허용 목록 ${keep.length}개는 그대로 둠`);
    return c.json({ ok: true, domain: dom, enabled: false, allowKept: keep.length });
  });

  app.get("/api/dev/institutions/:domain/admins", async (c) => {
    const u = await requireDev(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const dom = c.req.param("domain");
    const invited = await listAdminInvites(c.env, dom);
    return c.json({ ok: true, admins: await listInstitutionAdmins(c.env, dom), invitedAdmins: invited });
  });

  app.post("/api/dev/institutions/:domain/admins", async (c) => {
    const u = await requireDev(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const dom = String(c.req.param("domain") || "").toLowerCase();
    const inst = await getInstitution(c.env, dom);
    if (!inst) return c.json({ ok: false, error: `등록되지 않은 도메인입니다: ${dom}` }, 404);
    const j = await readJson(c);
    if (!j.ok) return fail(c, j);
    const email = String(j.body?.email || "").trim().toLowerCase();

    const r = domainOf(email) === dom
      ? await grantAdmin(c.env, u.email, dom, email)          /* 같은 도메인 → 관리자 명단 */
      : await inviteMember(c.env, u.email, dom, email, "adm"); /* 다른 도메인 → adm 초대 */
    if (!r.ok) return fail(c, r);

    const invited = await listAdminInvites(c.env, dom);
    return c.json({ ok: true, admins: await listInstitutionAdmins(c.env, dom), invitedAdmins: invited });
  });

  app.delete("/api/dev/institutions/:domain", async (c) => {
    const u = await requireDev(c.env, c.req.raw);
    if (!u.ok) return fail(c, u);
    const r = await deleteInstitution(c.env, u.email, c.req.param("domain"));
    if (!r.ok) return fail(c, r);
    return c.json({ ok: true, institutions: await listInstitutions(c.env) });
  });
}
