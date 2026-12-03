// 계약 시험용 최소 워커 — 회차식 인용은 주석이라 세지 않는다: Date.UTC(2026, 0, 1) / 86400000 / 7
export function register(app) {
  app.put("/api/attendance", async (c) => {
    const body = await c.req.json();
    for (const f of ["classId", "roundNo", "sessionDate", "rows"]) {
      if (body[f] === undefined) return c.json({ ok: false, error: `${f} 가 필요합니다` }, 400);
    }
    const rawRound = body.roundNo;
    const saved = [], deleted = [], skipped = [], skippedMemberNos = [];
    for (const row of body.rows) {
      if (!row.memberNo) { skipped.push(row); skippedMemberNos.push(""); continue; }
      if (row.status) saved.push(row.memberNo); else deleted.push(row.memberNo);
    }
    return c.json({
      ok: true, saved, deleted, skipped,
      skippedMemberNos, roundNo: rawRound,
    });
  });
}
