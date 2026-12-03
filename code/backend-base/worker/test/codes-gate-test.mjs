/*
 * 강사코드 대입 방어 — gateAttempts 규칙 검증
 *
 * 이 함수가 로그인 없이 열려 있는 유일한 쓰기 경로의 문지기다. 코드가 숫자 6자리(90만 가지)라
 * 시도 횟수를 못 세면 대입으로 뚫린다.
 *
 * 실행: cd backend-base/worker && node test/codes-gate-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeD1 } from "./d1-shim.mjs";
import { gateAttempts, LIMIT_PER_IP, LIMIT_PER_CLASS, LIMIT_PER_INST } from "../src/codes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = fs.readFileSync(path.join(here, "../../sql/schema-d1.sql"), "utf8");

let pass = 0;
let fail = 0;
const section = (s) => console.log(`\n▌${s}`);
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (extra ? "  — " + extra : "")); }
};

/* db.js 의 표면 중 gateAttempts 가 쓰는 것만 흉내 낸다. */
function makeDb() {
  const d1 = makeD1(schema);
  return {
    raw: d1,
    one: (sql, ...b) => d1.prepare(sql).bind(...b).first(),
    add: (ip, classId, okFlag, minAgo) =>
      d1.prepare("INSERT INTO code_attempts (ip, class_id, at, ok) VALUES (?1, ?2, ?3, ?4)")
        .bind(ip, classId, new Date(Date.now() - minAgo * 60000).toISOString(), okFlag).run(),
  };
}

// ── 1. 아무 기록도 없을 때 ──────────────────────────────────────────────────
section("1. 기록이 없으면 통과한다");
let db = makeDb();
let r = await gateAttempts(db, "1.1.1.1", "c1");
ok("빈 상태는 통과", r.ok === true, JSON.stringify(r));

// ── 2. IP 한도 ──────────────────────────────────────────────────────────────
section(`2. 같은 IP 실패 ${LIMIT_PER_IP}회면 막는다`);
db = makeDb();
for (let i = 0; i < LIMIT_PER_IP - 1; i++) db.add("2.2.2.2", "c1", 0, 1);
ok("한도 직전은 통과", (await gateAttempts(db, "2.2.2.2", "c1")).ok === true);
db.add("2.2.2.2", "c1", 0, 1);
r = await gateAttempts(db, "2.2.2.2", "c1");
ok("한도에 닿으면 429", r.ok === false && r.status === 429, JSON.stringify(r));
ok("다른 IP 는 영향 없다", (await gateAttempts(db, "9.9.9.9", "c1")).ok === true);

// ── 3. 창(10분)이 지나면 풀린다 ─────────────────────────────────────────────
section("3. 10분이 지난 실패는 세지 않는다");
db = makeDb();
for (let i = 0; i < LIMIT_PER_IP + 5; i++) db.add("3.3.3.3", "c1", 0, 30);
ok("30분 전 실패는 무시된다", (await gateAttempts(db, "3.3.3.3", "c1")).ok === true);

// ── 4. 수업 한도 — IP 를 바꿔도 막힌다 ──────────────────────────────────────
section(`4. 한 수업에 실패 ${LIMIT_PER_CLASS}회면 IP 를 바꿔도 막는다`);
db = makeDb();
for (let i = 0; i < LIMIT_PER_CLASS; i++) db.add(`4.0.0.${i}`, "c1", 0, 1);
r = await gateAttempts(db, "4.9.9.9", "c1");
ok("처음 보는 IP 도 막힌다", r.ok === false && r.status === 429, JSON.stringify(r));
ok("다른 수업은 열려 있다", (await gateAttempts(db, "4.9.9.9", "c2")).ok === true);

// ── 5. ★ 기관 전체 상한 — 수업을 갈아타며 도는 것을 막는다 ──────────────────
/* 이 검사가 없던 때가 문제였다. 수업마다 20회씩 열려 있어 IP 만 바꾸면 24개 수업 × 20회로
   하루 69,120회를 시도할 수 있었다(코드 공간 90만 → 기대 13일). 수업과 IP 를 모두 갈아타도
   기관 단위로 세면 그 길이 닫힌다. */
section(`5. ★ 기관 전체 실패 ${LIMIT_PER_INST}회면 수업·IP 를 갈아타도 막는다`);
db = makeDb();
for (let i = 0; i < LIMIT_PER_INST; i++) db.add(`5.0.0.${i % 200}`, `c${i % 24}`, 0, 1);
r = await gateAttempts(db, "5.9.9.9", "c99");
ok("한 번도 안 쓴 IP·한 번도 안 쓴 수업도 막힌다", r.ok === false && r.status === 429, JSON.stringify(r));
ok("기관이 막혔다고 알려 준다", /기관에서 코드 확인이 일시적으로 막혀/.test(r.error || ""), r.error);

// ── 6. ★ 방어가 서비스 정지가 되지 않는다 ───────────────────────────────────
/* 기관 상한만 있으면 공격자가 일부러 상한을 채워 강사 전원을 10분씩 묶을 수 있다.
   최근 코드를 맞힌 적이 있는 IP 는 대입 중인 쪽과 구분되므로 통과시킨다. */
section("6. ★ 최근 성공한 IP 는 기관 상한에 걸리지 않는다");
db = makeDb();
for (let i = 0; i < LIMIT_PER_INST; i++) db.add(`6.0.0.${i % 200}`, `c${i % 24}`, 0, 1);
db.add("6.7.7.7", "c1", 1, 5);
ok("5분 전에 성공한 IP 는 통과", (await gateAttempts(db, "6.7.7.7", "c1")).ok === true);
ok("성공 이력 없는 IP 는 그대로 막힘", (await gateAttempts(db, "6.8.8.8", "c1")).ok === false);

db = makeDb();
for (let i = 0; i < LIMIT_PER_INST; i++) db.add(`6.1.0.${i % 200}`, `c${i % 24}`, 0, 1);
db.add("6.7.7.7", "c1", 1, 120);
ok("2시간 전 성공은 더 이상 통행증이 아니다", (await gateAttempts(db, "6.7.7.7", "c1")).ok === false);

db = makeDb();
for (let i = 0; i < LIMIT_PER_IP; i++) db.add("6.9.9.9", "c1", 0, 1);
db.add("6.9.9.9", "c1", 1, 5);
r = await gateAttempts(db, "6.9.9.9", "c1");
ok("★ 성공 이력이 IP 한도까지 무력화하지는 않는다", r.ok === false && r.status === 429, JSON.stringify(r));

// ── 7. 표가 없으면 열지 않고 닫는다 ─────────────────────────────────────────
/* 조회가 실패했을 때 통과시키면, 표가 없는 환경에서 방어가 통째로 사라진 줄 모르고 돈다. */
section("7. ★ 셀 수 없으면 통과가 아니라 503 이다");
const broken = { one: async () => { throw new Error("no such table: code_attempts"); } };
r = await gateAttempts(broken, "7.7.7.7", "c1");
ok("실패하면 닫는다(503)", r.ok === false && r.status === 503, JSON.stringify(r));
ok("사람이 읽는 말로 알린다", /담당자에게 알려/.test(r.error || ""), r.error);

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══\n`);
process.exit(fail ? 1 : 0);
