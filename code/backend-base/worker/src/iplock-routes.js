// ═══════════════════════════════════════════════════════════════════════════
// 접속 IP 고정 — 관리자 API (2026-10-14 · v49). 규칙·예외는 iplock.js 머리말.
//
//   GET /api/admin/ip-lock   지금 설정 + **지금 이 요청의 IP** + 등록 제안(IPv4 그 주소 · IPv6 /64)
//   PUT /api/admin/ip-lock   { enabled: boolean, allow: string[] } — 켜기/끄기 · 목록 편집(통째로 교체)
//
// ★ 기관 관리자만(requireAdmin + requireInst). 기관은 토큰이 판정한 자기 기관뿐 — 본문에서 기관을 받지 않는다.
// ★ 잠금 방지
//   ① 켜는데 목록이 비었으면 400 IP_LOCK_EMPTY (아무도 못 들어오는 기관이 생긴다)
//   ② 관리자는 예외라 스스로 잠기지 않는다. 다만 "지금 이 WiFi" 가 목록에 없는 채 켜면 저장은 하되
//      응답에 warning: "CURRENT_IP_NOT_LISTED" 를 싣는다(화면은 저장 **전에** 같은 판정으로 확인을 받는다).
// ═══════════════════════════════════════════════════════════════════════════
import { requireAdmin, requireInst } from "./auth.js";
import { hasIpLockColumns, saveIpLock } from "./control.js";
import {
  clientIp, parseIp, ipInList, suggestEntry, normalizeAllowList, policyFromRow, IP_ALLOW_MAX,
} from "./iplock.js";

function view(env, request, row, available) {
  const p = policyFromRow(row);
  const ip = clientIp(request, env);
  const parsed = parseIp(ip);
  return {
    ok: true,
    available,                                   /* false = 이행 전(칸 없음) — 화면은 안내만 */
    enabled: available ? p.on : false,
    allow: available ? p.allow : [],
    changedAt: p.changedAt || null,
    changedBy: p.changedBy || null,
    currentIp: ip || null,
    currentIpVersion: parsed ? parsed.v : null,
    currentAllowed: available ? ipInList(ip, p.allow) : null,
    suggestion: suggestEntry(ip),
    max: IP_ALLOW_MAX,
  };
}

export function registerIpLockRoutes(app) {
  app.get("/api/admin/ip-lock", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error, code: u.code }, u.status);
    const t = requireInst(u);
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    const available = await hasIpLockColumns(c.env, { fresh: true });   /* D9 — 관리자 화면은 캐시 없이(이행 직후 바로) */
    c.header("Cache-Control", "no-store");
    return c.json(view(c.env, c.req.raw, u.institution, available));
  });

  app.put("/api/admin/ip-lock", async (c) => {
    const u = await requireAdmin(c.env, c.req.raw);
    if (!u.ok) return c.json({ ok: false, error: u.error, code: u.code }, u.status);
    const t = requireInst(u);
    if (!t.ok) return c.json({ ok: false, error: t.error }, t.status);
    let body;
    try { body = await c.req.json(); } catch { return c.json({ ok: false, error: "요청 본문을 읽지 못했습니다." }, 400); }
    if (typeof body?.enabled !== "boolean") {
      return c.json({ ok: false, code: "IP_LOCK_BAD_REQUEST", error: "enabled(켜기/끄기) 값이 없습니다." }, 400);
    }
    const n = normalizeAllowList(body.allow ?? []);
    if (!n.ok) return c.json({ ok: false, code: n.code, error: n.error }, n.status);
    if (body.enabled && n.list.length === 0) {
      return c.json({ ok: false, code: "IP_LOCK_EMPTY",
        error: "허용 주소가 하나도 없으면 켤 수 없습니다 — 켜는 순간 관리자 말고는 아무도 들어올 수 없게 됩니다. [지금 접속한 주소 추가] 로 기관 WiFi 주소를 먼저 넣어 주세요." }, 400);
    }
    const r = await saveIpLock(c.env, u.email, t.instId, { enabled: body.enabled, list: n.list });
    if (!r.ok) return c.json({ ok: false, code: r.code, error: r.error }, r.status);
    const out = view(c.env, c.req.raw, r.institution, true);
    if (out.enabled && !out.currentAllowed) {
      out.warning = "CURRENT_IP_NOT_LISTED";
      out.warningText = "지금 접속한 주소가 허용 목록에 없습니다. 관리자인 당신은 계속 들어올 수 있지만, 이 WiFi 의 다른 직원·강사·원본 PC 는 막힙니다.";
    }
    c.header("Cache-Control", "no-store");
    return c.json(out);
  });
}
