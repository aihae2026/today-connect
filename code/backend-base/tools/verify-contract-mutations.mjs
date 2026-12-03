/*
 * 계약 검사 두 개(verify-attendance-contract · verify-worker-contract)가 **정말 결함을 잡는지** 보는 변이 시험.
 *
 * 왜 필요한가 — "통과만 하는 검사는 검사가 아니다." 1차에서 도구 4개가 308건 초록인 채로
 * sessionDate 배열·roundNo 이원화가 배포 직전까지 갔다. 계약 검사를 새로 만들었지만, 그것이
 * 정본이 망가졌을 때 실제로 빨개지는지는 **망가뜨려 봐야** 안다. 이 도구는 정본·워커의 사본에
 * 1차 사고와 같은 모양의 결함을 하나씩 심고, 해당 검사가 실패(종료코드 1 + ✗ 1건 이상)하는지 본다.
 * 사본은 스크래치 폴더에만 만들고 끝나면 지운다 — 정본·워커 원본은 한 글자도 건드리지 않는다.
 *
 * verify-all 기본 목록에는 넣지 않았다 — jsdom 을 변이마다 다시 띄워 십수 초가 걸리고, 계약 검사
 * 자체를 고친 날에만 의미가 있다. `node tools/verify-all.mjs --with-mutations` 로 함께 돌린다.
 *
 * 변이를 추가할 때 — `from` 은 원본에 **정확히 1곳**만 있어야 한다(`all:true` 면 전부 치환).
 * 정본이 바뀌어 `from` 이 0곳이 되면 "변이 자체가 안 됨" 으로 실패한다 — 그때는 이 목록을 정본에 맞춰라.
 *
 * 실행: cd backend-base && node tools/verify-contract-mutations.mjs
 */
import { readFileSync, writeFileSync, rmSync, mkdirSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { CANON, ROOT } from "./lib/load-app.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(ROOT, "backend-base/worker/src/attendance.js");
const ATT = "verify-attendance-contract.mjs", WRK = "verify-worker-contract.mjs";
const canon = readFileSync(CANON, "utf8"), worker = readFileSync(WORKER, "utf8");

/* 각 변이는 "무엇이 깨졌는가" 를 이름에 적는다 — 놓친 변이가 나오면 그 이름이 곧 검사에 뚫린 구멍이다. */
const MUTS = [
  /* ── 출결 저장 계약 (C1·C2) ── */
  { id: "M1 sessionDate 를 배열로 보냄 (1차 blocker 그대로)", tool: ATT, on: "canon",
    from: "roundNo: roundNoOf(sessionDate), sessionDate,", to: "roundNo: roundNoOf(sessionDate), sessionDate: [sessionDate]," },
  { id: "M2 제출 경로가 roundNo 를 따로 만듦 (두 벌째)", tool: ATT, on: "canon",
    from: "const r = await putAttendance(cls, idx, list.map(", to: "const roundNo = idx + 1; const r = await putAttendance(cls, idx, list.map(" },
  { id: "M3 회차식 +1 → +2", tool: ATT, on: "canon",
    from: "- ROUND_EPOCH_UTC) / 86400000 / 7) + 1;", to: "- ROUND_EPOCH_UTC) / 86400000 / 7) + 2;" },
  { id: "M4 기준일 2026-01-01 → 2026-01-05", tool: ATT, on: "canon",
    from: "const ROUND_EPOCH_UTC = Date.UTC(2026, 0, 1);", to: "const ROUND_EPOCH_UTC = Date.UTC(2026, 0, 5);" },
  { id: "M5 빈 상태를 걸러내고 보냄 (C2 위반 — 삭제가 안 간다)", tool: ATT, on: "canon",
    from: 'rows: rows.map(r => ({ memberNo: r.memberNo, status: r.status || "" })),',
    to: 'rows: rows.filter(r => r.status).map(r => ({ memberNo: r.memberNo, status: r.status || "" })),' },
  { id: "M6 roundNo = 열 번호(colIdx+1) — 날짜가 아닌 열로 셈", tool: ATT, on: "canon",
    from: "roundNo: roundNoOf(sessionDate), sessionDate,", to: "roundNo: colIdx + 1, sessionDate," },
  { id: "M7 워커가 회차를 다시 계산 (계산 지점 둘)", tool: ATT, on: "worker",
    from: "const rawRound = body.roundNo;",
    to: "const rawRound = Math.floor((Date.parse(body.sessionDate) - Date.UTC(2026, 0, 1)) / 86400000 / 7) + 1;" },
  { id: "M8 셀 클릭이 putAttendance() 를 우회해 api() 직접 호출", tool: ATT, on: "canon",
    from: "const j = await putAttendance(cls, colIdx, [{ memberNo: row.memberNo, status }]);",
    to: 'const j = await api("/api/attendance", { method:"PUT", body:{ classId: cls.id, roundNo: colIdx+1, sessionDate: sessionDateOf(cls, colIdx), rows:[{ memberNo: row.memberNo, status }] } });' },
  /* ── 워커 ↔ 정본 필드 계약 ── */
  { id: "W1 워커 응답 skipped → skippedRows", tool: WRK, on: "worker",
    from: "ok: true, saved, deleted, skipped,", to: "ok: true, saved, deleted, skippedRows: skipped," },
  { id: "W2 워커 응답에서 deleted 누락 (C2 응답)", tool: WRK, on: "worker",
    from: "ok: true, saved, deleted, skipped,", to: "ok: true, saved, skipped," },
  { id: "W3 정본이 j.skippedRows 를 읽음 (워커는 skipped)", tool: WRK, on: "canon",
    from: "if((j.skipped || []).length) throw new Error(`${row.name}", to: "if((j.skippedRows || []).length) throw new Error(`${row.name}" },
  { id: "W4 워커 필수 필드에서 sessionDate 제거", tool: WRK, on: "worker",
    from: 'for (const f of ["classId", "roundNo", "sessionDate", "rows"])', to: 'for (const f of ["classId", "roundNo", "rows"])' },
  { id: "W5 정본 본문 필드 sessionDate → date", tool: WRK, on: "canon",
    from: "roundNo: roundNoOf(sessionDate), sessionDate,", to: "roundNo: roundNoOf(sessionDate), date: sessionDate," },
  { id: "W6 워커 rows 항목 키 row.status → row.state", tool: WRK, on: "worker",
    from: "row.status", to: "row.state", all: true },
];

let pass = 0, fail = 0;
const dir = mkdtempSync(path.join(tmpdir(), "tc-mut-"));
console.log(`변이 사본 폴더: ${dir} (끝나면 지움)\n`);
try {
  for (const m of MUTS) {
    const src = m.on === "canon" ? canon : worker;
    const n = src.split(m.from).length - 1;
    if (n === 0 || (!m.all && n !== 1)) {
      fail++; console.log(`  ✗ ${m.id}  → 치환 대상이 ${n}곳 — 변이 자체가 안 됨. 정본이 바뀌었으면 MUTS 의 from 을 맞추라`);
      continue;
    }
    const mutated = src.split(m.from).join(m.to);
    const cf = path.join(dir, "canon.html"), wf = path.join(dir, "attendance.js");
    writeFileSync(cf, m.on === "canon" ? mutated : canon);
    writeFileSync(wf, m.on === "worker" ? mutated : worker);
    const r = spawnSync(process.execPath, [path.join(__dirname, m.tool), `--canon=${cf}`, `--worker=${wf}`], { encoding: "utf8" });
    const out = (r.stdout || "") + (r.stderr || "");
    const hits = out.split("\n").filter((l) => /^\s*[✗✘] /.test(l)).map((l) => l.trim().slice(2));
    const caught = r.status !== 0 && hits.length > 0;
    if (caught) { pass++; console.log(`  ✓ ${m.id}  — ${m.tool.replace("verify-", "").replace(".mjs", "")} 가 ${hits.length}건 잡음`); }
    else { fail++; console.log(`  ✗ ${m.id}  → 검사가 통과해 버림 (종료 ${r.status}) — 이 결함은 지금 검사에 뚫려 있다`); }
    /* 잡은 첫 항목만 보여 준다. 줄머리에 ✗ 를 다시 찍지 않는다 — verify-all 이 그 기호를 세어 실패로 합산하기 때문이다. */
    if (hits[0]) console.log(`      · ${hits[0].slice(0, 140)}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "전체 통과" : `${fail}건 실패`} — 변이 ${MUTS.length}개 중 ${pass}개 잡힘 · ${fail}개 놓침`);
process.exit(fail === 0 ? 0 : 1);
