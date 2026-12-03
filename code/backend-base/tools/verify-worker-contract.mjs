/*
 * 워커 ↔ 정본 출결 API 필드 계약 검증 — 2026-09-03 신설
 *
 * 왜 생겼나 — PUT /api/attendance 의 요청·응답 필드 이름은 워커(attendance.js)와 정본 HTML 두 파일에
 * 각각 글자로 박혀 있고, 둘을 함께 보는 시험이 없었다. 워커 시험(attendance-test)은 워커만, 화면 시험은
 * 화면만 본다. 어느 한쪽이 `skipped` 를 `skippedRows` 로 바꾸면 두 시험이 다 초록인 채로 화면은
 * "저장됐다" 고 말하고 건너뛴 사람은 아무 데도 보이지 않는다. 이 도구는 **두 파일을 나란히 읽어**
 * 이름이 어긋나는 순간 빨개진다.
 *
 * 지키려는 것 (주석·문자열은 걷어낸 뒤 센다 — lib/source.mjs):
 *  1) 요청 — 워커가 필수로 요구하는 본문 필드 = 정본 putAttendance() 가 실어 보내는 필드 (집합이 같다)
 *  2) 요청 — rows 항목의 키(memberNo·status)를 양쪽이 같은 이름으로 쓴다
 *  3) 응답 — 워커 성공 응답이 { ok, saved, deleted, skipped, skippedMemberNos } 를 전부 돌려준다 (C2 의 deleted 포함)
 *  4) 응답 — 정본이 putAttendance() 결과에서 **읽는** 필드가 전부 워커 응답에 있다
 *     (1차 시점 실측: 세 호출처 모두 `skipped` 만 읽는다 — 그것을 아래에서 자동으로 다시 센다)
 *  5) 응답 — 정본 api() 는 j.ok 로 성공을 판정한다 (ok 필드가 이름을 바꾸면 모든 저장이 "실패" 가 된다)
 *
 * 실행: cd backend-base && node tools/verify-worker-contract.mjs
 *   고의로 망가뜨린 사본을 검사하려면: --canon=<html 경로> --worker=<attendance.js 경로>
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { CANON, ROOT, rel } from "./lib/load-app.mjs";
import { inlineScriptOf, stripCommentsAndStrings, findAll, bodyRangeOf, lineOf } from "./lib/source.mjs";

const argOf = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? path.resolve(hit.slice(name.length + 3)) : null;
};
const HTML = argOf("canon") || CANON;
const WORKER = argOf("worker") || path.join(ROOT, "backend-base/worker/src/attendance.js");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);
const setEq = (a, b) => a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",");
const show = (arr) => `{${[...arr].sort().join(", ")}}`;

/* 응답 계약 — attendance.js 의 PUT 핸들러 주석에 적힌 그대로다. 여기 적어 두는 이유는
   "워커가 지금 무엇을 돌려주든 그것이 계약" 이 되지 않게 하려는 것이다. 워커가 필드를 빼면
   워커 시험은 자기 자신과 비교하므로 통과하지만, 여기서는 빨개진다. */
const RESPONSE_REQUIRED = ["ok", "saved", "deleted", "skipped", "skippedMemberNos"];

/* ── 소스 준비 ──────────────────────────────────────────────────────────────── */
const fRaw = inlineScriptOf(HTML), fCode = stripCommentsAndStrings(fRaw);
const wRaw = readFileSync(WORKER, "utf8"), wCode = stripCommentsAndStrings(wRaw);
console.log(`대상: ${rel(HTML)} · ${rel(WORKER)}`);

/* 중괄호 짝을 세어 블록 끝을 찾는다. 걷어낸 코드를 넘겨야 한다(문자열 속 중괄호에 속지 않게). */
function blockEnd(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}") { depth--; if (depth === 0) return i + 1; }
  }
  return -1;
}
/* 어떤 위치를 감싸는 가장 안쪽 블록 { … } 의 범위. 뒤로 걸어가며 짝이 안 맞는 { 를 찾는다. */
function enclosingBlock(code, at) {
  let depth = 0;
  for (let i = at; i >= 0; i--) {
    if (code[i] === "}") depth++;
    else if (code[i] === "{") { if (depth === 0) return { start: i, end: blockEnd(code, i) }; depth--; }
  }
  return null;
}
/* 객체 리터럴 { … } 의 **최상위 키**를 뽑는다. `key: 값` · 축약(`key`) · `...spread` 를 구분한다.
   값 안의 화살표 함수·중첩 객체는 괄호 깊이로 건너뛴다. */
function objectKeys(code, open) {
  const end = blockEnd(code, open);
  if (end < 0) return { keys: [], spread: true };
  const inner = code.slice(open + 1, end - 1);
  const parts = [];
  let depth = 0, cur = "";
  for (const ch of inner) {
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    if (ch === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
  }
  parts.push(cur);
  const keys = [];
  let spread = false;
  for (const p of parts.map((s) => s.trim()).filter(Boolean)) {
    let m;
    if ((m = /^([A-Za-z_$][\w$]*)\s*:/.exec(p))) keys.push(m[1]);
    else if (/^\.\.\./.test(p)) spread = true;               /* 펼침은 정적으로 알 수 없다 — 검사 실패로 다룬다 */
    else if ((m = /^([A-Za-z_$][\w$]*)$/.exec(p))) keys.push(m[1]);
  }
  return { keys, spread };
}

/* ── 워커 PUT /api/attendance 핸들러 범위 ─────────────────────────────────── */
/* 문자열은 걷어낸 코드에서 비워지므로 원본에서 찾고, 길이가 같으니 index 를 그대로 쓴다. */
const putAt = wRaw.indexOf('app.put("/api/attendance"');
const handler = putAt >= 0 ? (() => {
  const arrow = wCode.indexOf("=>", putAt);
  const open = wCode.indexOf("{", arrow);
  return { start: open, end: blockEnd(wCode, open) };
})() : null;
const hCode = handler ? wCode.slice(handler.start, handler.end) : "";
const hRaw = handler ? wRaw.slice(handler.start, handler.end) : "";

section("1. 요청 본문 — 워커가 요구하는 필드 = 정본이 보내는 필드");
ok('워커에 app.put("/api/attendance") 핸들러가 있다', !!handler && handler.end > 0);
/* 워커의 필수 목록은 `for (const f of ["classId", …])` 한 줄에 있다. 문자열이라 원본에서 읽는다. */
const reqM = /for\s*\(\s*const\s+\w+\s+of\s+\[([^\]]*)\]\s*\)/.exec(hRaw);
const workerRequired = reqM ? [...reqM[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]) : [];
ok(`워커가 필수로 검사하는 본문 필드를 읽었다 ${show(workerRequired)}`, workerRequired.length >= 4, reqM ? "" : "필수 목록을 못 찾음");

const putRange = bodyRangeOf(fCode, "async function putAttendance(");
const putCode = putRange ? fCode.slice(putRange.start, putRange.end) : "";
ok("정본에 putAttendance() 가 있다", !!putRange);
/* 정본이 보내는 본문은 api(…, { body: { … } }) 의 body 객체다. */
const bodyKey = /\bbody\s*:\s*\{/.exec(putCode);
const frontBody = bodyKey ? objectKeys(putCode, bodyKey.index + bodyKey[0].length - 1) : { keys: [], spread: true };
ok(`정본 putAttendance() 가 보내는 본문 필드를 읽었다 ${show(frontBody.keys)} (펼침 없음)`, frontBody.keys.length > 0 && !frontBody.spread);
ok(`요청 필드 집합이 같다 — 워커 ${show(workerRequired)} = 정본 ${show(frontBody.keys)}`, setEq(workerRequired, frontBody.keys));
for (const f of ["classId", "roundNo", "sessionDate", "rows"]) {
  ok(`계약 필드 "${f}" 를 양쪽이 다 쓴다`, workerRequired.includes(f) && frontBody.keys.includes(f));
}

section("2. rows 항목 — memberNo · status 를 양쪽이 같은 이름으로 쓴다");
const rowsMap = /\brows\s*:\s*rows\.map\(\s*\w+\s*=>\s*\(\s*\{/.exec(putCode);
const frontRow = rowsMap ? objectKeys(putCode, rowsMap.index + rowsMap[0].length - 1) : { keys: [], spread: true };
ok(`정본 rows 항목 키 ${show(frontRow.keys)}`, setEq(frontRow.keys, ["memberNo", "status"]) && !frontRow.spread);
/* 워커는 row.memberNo 로 등록을 찾고 row.status 로 저장·삭제를 가른다. */
const workerRowFields = [...new Set([...hCode.matchAll(/\brow\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]))];
ok(`워커가 rows 항목에서 읽는 키 ${show(workerRowFields)} ⊆ 정본이 보내는 키`,
  workerRowFields.length > 0 && workerRowFields.every((k) => frontRow.keys.includes(k)));
ok("워커가 memberNo 와 status 둘 다 읽는다", workerRowFields.includes("memberNo") && workerRowFields.includes("status"));

section("3. 응답 — 워커 성공 응답 필드");
/* 핸들러 안의 c.json({ … }) 중 ok: true 인 것이 성공 응답이다. */
const successes = [];
for (const m of hCode.matchAll(/c\.json\(\s*\{/g)) {
  const open = m.index + m[0].length - 1;
  const { keys, spread } = objectKeys(hCode, open);
  const okVal = /\bok\s*:\s*true\b/.test(hCode.slice(open, blockEnd(hCode, open)));
  if (okVal) successes.push({ line: lineOf(wCode, handler.start + open), keys, spread });
}
ok(`성공 응답(ok: true)이 핸들러에 1곳 (${successes.map((s) => s.line + "줄").join(", ") || "없음"})`, successes.length === 1, `${successes.length}곳`);
const workerResp = successes[0] ? successes[0].keys : [];
ok(`성공 응답 필드 ${show(workerResp)} (펼침 없음)`, workerResp.length > 0 && successes[0] && !successes[0].spread);
for (const f of RESPONSE_REQUIRED) {
  ok(`응답에 "${f}" 가 있다`, workerResp.includes(f));
}
const extra = workerResp.filter((k) => !RESPONSE_REQUIRED.includes(k));
if (extra.length) console.log(`  … 계약 밖 추가 필드 ${show(extra)} — 정본이 읽지 않으면 무해하다`);

section("4. 응답 — 정본이 putAttendance() 결과에서 읽는 필드 ⊆ 워커 응답");
/* 호출처마다 `const X = await putAttendance(` 의 X 를 잡고, 그 호출을 감싸는 블록 끝까지 `X.필드` 를 센다.
   블록으로 자르는 이유 — 같은 함수 안에서 r 이 다른 API 응답에 재사용된다(fsApplyPlan 의 r.created). */
const reads = new Map();      /* 필드 → [줄, …] */
const callSites = [];
for (const m of fCode.matchAll(/\bputAttendance\s*\(/g)) {
  if (putRange && m.index >= putRange.start && m.index < putRange.end) continue;      /* 정의 자체 */
  const head = fCode.slice(fCode.lastIndexOf("\n", m.index) + 1, m.index);
  const v = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*await\s*$/.exec(head);
  const line = lineOf(fCode, m.index);
  callSites.push({ line, v: v ? v[1] : null });
  if (!v) continue;                                                                    /* 결과를 버리는 호출 */
  const blk = enclosingBlock(fCode, m.index);
  const scope = fCode.slice(m.index, blk ? blk.end : fCode.length);
  for (const r of scope.matchAll(new RegExp(`\\b${v[1]}\\.([A-Za-z_$][\\w$]*)`, "g"))) {
    const f = r[1];
    reads.set(f, [...(reads.get(f) || []), lineOf(fCode, m.index + r.index)]);
  }
}
ok(`putAttendance() 호출처 ${callSites.length}곳 (${callSites.map((c) => c.line + "줄").join(", ")}) — 모두 결과를 변수에 받는다`,
  callSites.length >= 3 && callSites.every((c) => c.v), callSites.filter((c) => !c.v).map((c) => c.line + "줄 결과 버림").join(", "));
const frontReads = [...reads.keys()];
ok(`정본이 응답에서 읽는 필드 ${show(frontReads)} — ${[...reads].map(([f, ls]) => `${f}(${ls.join(",")}줄)`).join(" · ")}`, frontReads.length > 0);
for (const f of frontReads) {
  ok(`정본이 읽는 "${f}" 를 워커가 돌려준다`, workerResp.includes(f), `워커 응답 ${show(workerResp)}`);
}
ok("정본이 응답에서 skipped 를 읽는다 — 건너뛴 사람을 화면이 알린다", frontReads.includes("skipped"));

section("5. 응답 — api() 는 j.ok 로 성공을 판정한다");
const apiRange = bodyRangeOf(fCode, "async function api(");
const apiCode = apiRange ? fCode.slice(apiRange.start, apiRange.end) : "";
ok("정본 api() 가 응답의 .ok 를 본다", /\.ok\b/.test(apiCode));
ok("워커 성공 응답의 ok 가 true 다", successes.length === 1);
/* 실패 응답도 { ok:false, error } 다 — api() 는 j.error 를 오류 문구로 쓴다. 이름이 어긋나면 사람은 "서버 오류" 만 본다. */
const errKeysOk = [...hCode.matchAll(/c\.json\(\s*\{/g)].every((m) => {
  const open = m.index + m[0].length - 1;
  const seg = hCode.slice(open, blockEnd(hCode, open));
  return !/\bok\s*:\s*false\b/.test(seg) || /\berror\s*:/.test(seg);
});
ok("워커 실패 응답(ok:false)마다 error 필드가 있다 · 정본 api() 가 j.error 를 읽는다", errKeysOk && /\.error\b/.test(apiCode));

console.log(`\n${fail === 0 ? "전체 통과" : `${fail}건 실패`} — ${pass} 통과 · ${fail} 실패`);
process.exit(fail === 0 ? 0 : 1);
