// 차등 비교 기대값 — pcsync.js canon(내보내지 않는 함수라 원본 소스에서 떼어 실행) · pc-queries.js rowsText/hashRows ·
// analysis-worker contract.js recommendations/validateOrders. 실행(저장소 뿌리): node rust/wasm/tc-worker/src/domain/tests/golden/pc-gen.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../../../..");
const src = (f) => pathToFileURL(path.join(root, f)).href;
const { rowsText, hashRows } = await import(src("backend-base/worker/src/pc-queries.js"));
const { buildInput } = await import(src("backend-base/worker/src/analysis-projection.js"));
const { recommendations, validateOrders } = await import(src("backend-base/analysis-worker/src/contract.js"));
const pcsync = fs.readFileSync(path.join(root, "backend-base/worker/src/pcsync.js"), "utf8");
const canon = new Function(pcsync.match(/function canon\(v\) \{[\s\S]*?\n\}/)[0] + "; return canon;")();

const values = [null, 1, 1.5, -0, 1e21, 1e-7, "가\u0001\"", [1, { b: 2, a: [null, true] }], { z: 1, a: { y: "x", b: [] }, "가": 1, "10": 2, "9": 3 },
  { kind: "attendance.set", key: "c1|M1|2026-11-01", payload: { status: "결석", roundNo: 44, prevStatus: null } }];
const canonCases = values.map((v) => ({ v, out: canon(v) }));
const rows = [{ memberNo: "M1", name: "김", status: "active" }, { memberNo: "M2", roundNo: 3, recordedAt: null, x: 0.1 + 0.2 }];
const rowCases = { rows, text: rowsText(rows), hash: await hashRows(rows) };

/* 결정적 의사난수로 분석 입력을 만든다 */
let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const asOf = "2026-10-30";
const recCases = [];
for (let t = 0; t < 30; t++) {
  const rowsA = [], scheduled = [], windows = [], history = [];
  const nm = 3 + Math.floor(rnd() * 8);
  for (let m = 0; m < nm; m++) {
    const memberNo = "M" + String(m).padStart(3, "0");
    for (const cls of ["c1", "c2", "c3"].slice(0, 1 + Math.floor(rnd() * 3))) {
      for (let r = 1; r <= 8; r++) {
        const d = new Date(Date.parse(asOf) - (8 - r) * 7 * 86400000 - Math.floor(rnd() * 3) * 86400000).toISOString().slice(0, 10);
        const st = rnd() < 0.45 ? "결석" : rnd() < 0.9 ? "출석" : "공결";
        if (rowsA.some((x) => x.member_no === memberNo && x.class_id === cls && x.session_date === d)) continue;
        rowsA.push({ member_no: memberNo, class_id: cls, round_no: r, session_date: d, status: st });
        if (rnd() < 0.5) scheduled.push({ member_no: memberNo, class_id: cls, session_date: d, cancelled: 0 });
      }
    }
    if (rnd() < 0.4) windows.push({ member_no: memberNo, start_date: "2026-01-01", end_date: "2026-12-31" });
    if (rnd() < 0.4) history.push({ member_no: memberNo, action: "유선연락", recorded_at: "2026-10-2" + Math.floor(rnd() * 9) + "T03:00:00.000Z", recorded_by: "a@b.org" });
  }
  rowsA.sort((a, b) => a.member_no.localeCompare(b.member_no) || a.class_id.localeCompare(b.class_id) || a.round_no - b.round_no);
  scheduled.sort((a, b) => a.member_no.localeCompare(b.member_no) || a.session_date.localeCompare(b.session_date) || a.class_id.localeCompare(b.class_id));
  let input;
  try { input = buildInput({ institutionName: "시험기관", asOf, periodDays: 56, rows: rowsA, history, scheduled, windows }).input; } catch (e) { continue; }
  const rec = recommendations(input);
  const cands = rec.slice(0, 20);
  const orders = cands.map((c) => [...c.codes].reverse());
  let vo; try { vo = validateOrders({ orders }, cands); } catch { vo = null; }
  let bad; try { bad = validateOrders({ orders: orders.map((o) => [...o, "x"]) }, cands); } catch { bad = null; }
  recCases.push({ input, rec, orders, vo, bad });
}
fs.writeFileSync(path.join(here, "pc-vectors.json"), JSON.stringify({ canonCases, rowCases, recCases }, null, 1) + "\n");
console.log(`pc-vectors.json: canon ${canonCases.length} · 추천 ${recCases.length}`);
