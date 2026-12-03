// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ConnectnAI
/*
 * 참여자 이름 봉투 검증 — "서버 DB 에 실명이 남지 않는다" 를 실제로 확인한다.
 *
 * 여기서 지키려는 것은 "암호화 함수가 돈다" 가 아니라 다음 넷이다:
 *   ① 명단을 저장한 뒤 **D1 을 덤프해도 실명이 안 나온다**
 *   ② 열쇠가 없으면 평문으로 떨어지지 않고 **거절한다**(폴백 금지)
 *   ③ 다른 회원 행·다른 기관으로 암호문을 옮겨 심으면 **복호가 실패한다**(AAD)
 *   ④ 이관은 몇 번 돌려도 안전하고, 평문 행을 하나도 남기지 않는다
 *
 * 실행: cd backend-base/worker && node test/namebox-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeD1 } from "./d1-shim.mjs";
import { upsertClasses, upsertRoster } from "../src/catalog.js";
import { openName, openNames, sealName, sealAllNames, nameSealStatus, isSealed, NAME_UNREADABLE } from "../src/namebox.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = fs.readFileSync(path.join(here, "../../sql/schema-d1.sql"), "utf8");

function tools(d1) {
  const prep = (sql, binds) => d1.prepare(sql).bind(...binds);
  return {
    stmt: (sql, ...b) => prep(sql, b),
    one: (sql, ...b) => prep(sql, b).first(),
    all: async (sql, ...b) => (await prep(sql, b).all()).results || [],
    run: (sql, ...b) => prep(sql, b).run(),
    batch: (stmts) => d1.batch(stmts),
  };
}

const b64u = (bytes) => Buffer.from(bytes).toString("base64")
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const newKek = () => b64u(crypto.getRandomValues(new Uint8Array(32)));

const env = { NAME_KEK: newKek() };
const 다른열쇠 = { NAME_KEK: newKek() };
const 열쇠없음 = {};
const ctx = (instId = 1) => ({ env, instId });

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  ← " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

/* ── 1. 저장하면 D1 에 실명이 없다 ─────────────────────────────────────────── */
section("1. 명단을 저장한 뒤 D1 을 훑어도 실명이 나오지 않는다");
const db = tools(makeD1(schema));
const 수업 = (await upsertClasses(db, { classes: [{ name: "노래교실", day: "금", cap: 20 }] })).created[0];
const r1 = await upsertRoster(db, 수업.id, {
  members: [
    { memberNo: "M0001", name: "김복순" },
    { memberNo: "M0002", name: "박영자" },
    { name: "이말순" },   /* 번호를 서버가 준다 — 번호가 정해진 뒤 봉투를 씌워야 한다 */
  ],
}, ctx());
ok("3명 저장됨", r1.ok !== false && r1.linked.length === 3, JSON.stringify(r1.skipped || []));

const rows = await db.all("SELECT member_no, name FROM members ORDER BY member_no");
ok("행이 3개", rows.length === 3, JSON.stringify(rows.map((r) => r.member_no)));
ok("모든 행이 봉투 형식(v1.<iv>.<ct>)", rows.every((r) => isSealed(r.name)), JSON.stringify(rows));

const 덤프 = JSON.stringify(rows);
ok("덤프에 '김복순' 이 없다", !덤프.includes("김복순"));
ok("덤프에 '박영자' 가 없다", !덤프.includes("박영자"));
ok("덤프에 '이말순' 이 없다", !덤프.includes("이말순"));

/* 회원번호는 그대로 보인다 — PM 이 말한 "회원번호 ID 기준으로 구분" 이 성립하는 자리. */
ok("회원번호는 평문으로 남는다(식별·연동에 쓴다)", 덤프.includes("M0001"));

/* 응답에는 평문이 담긴다 — 명단을 올린 사람은 이미 그 명단을 가진 관리자다. */
ok("업로드한 관리자에게는 평문으로 되돌려준다", r1.linked.some((x) => x.name === "김복순"), JSON.stringify(r1.linked));

/* ── 2. 되살리기 ──────────────────────────────────────────────────────────── */
section("2. 같은 기관·같은 회원번호로만 되살아난다");
const 김 = rows.find((r) => r.member_no === "M0001");
const o1 = await openName(env, 김.name, 1, "M0001");
ok("원래 이름으로 되살아난다", o1.name === "김복순" && o1.sealed && !o1.broken, JSON.stringify(o1));

const o2 = await openName(env, 김.name, 1, "M0002");
ok("다른 회원번호로는 못 읽는다(AAD)", o2.broken && o2.name === NAME_UNREADABLE, JSON.stringify(o2));

const o3 = await openName(env, 김.name, 2, "M0001");
ok("다른 기관ID로는 못 읽는다(AAD)", o3.broken && o3.name === NAME_UNREADABLE, JSON.stringify(o3));

const o4 = await openName(다른열쇠, 김.name, 1, "M0001");
ok("다른 열쇠로는 못 읽는다", o4.broken && o4.name === NAME_UNREADABLE, JSON.stringify(o4));

/* ── 3. 가나다순 정렬 ─────────────────────────────────────────────────────── */
section("3. 가나다순은 복호한 뒤 매긴다(SQL 의 ORDER BY m.name 을 대신한다)");
const 정렬 = await openNames(env, rows, 1);
ok("이름 가나다순", 정렬.map((r) => r.name).join(",") === "김복순,박영자,이말순", JSON.stringify(정렬.map((r) => r.name)));
ok("각 행이 봉투 상태를 함께 알려 준다", 정렬.every((r) => r.nameSealed === true));

/* 한 행이 깨져도 출석부 전체가 비지 않아야 한다 — 강사가 출석을 못 찍으면 안 된다. */
const 깨진행 = [{ member_no: "M0001", name: "v1.AAAA.BBBB" }, ...rows.slice(1)];
const 깨진결과 = await openNames(env, 깨진행, 1);
ok("깨진 행은 그 한 줄만 표시가 바뀐다", 깨진결과.length === 3 && 깨진결과.some((r) => r.nameBroken === true));
ok("나머지 이름은 정상", 깨진결과.filter((r) => !r.nameBroken).every((r) => r.name.length >= 2));

/* ── 4. 열쇠가 없으면 거절한다 ────────────────────────────────────────────── */
section("4. 열쇠가 없으면 평문으로 떨어지지 않고 거절한다");
const dbNK = tools(makeD1(schema));
const 수업2 = (await upsertClasses(dbNK, { classes: [{ name: "체조교실", day: "월", cap: 10 }] })).created[0];
const r2 = await upsertRoster(dbNK, 수업2.id, { members: [{ name: "정막례" }] }, { env: 열쇠없음, instId: 1 });
ok("저장이 거절된다", r2.ok === false, JSON.stringify(r2));
ok("503 으로 거절한다", r2.status === 503, String(r2.status));
ok("열쇠 이름을 문구에 밝힌다", String(r2.error).includes("NAME_KEK"), r2.error);
ok("한 줄도 쓰이지 않았다", (await dbNK.all("SELECT member_no FROM members")).length === 0);

const r3 = await upsertRoster(dbNK, 수업2.id, { members: [{ name: "정막례" }] }, null);
ok("ctx 자체가 없으면 거절한다(폴백 금지)", r3.ok === false && r3.status === 500, JSON.stringify(r3));
ok("여전히 한 줄도 없다", (await dbNK.all("SELECT member_no FROM members")).length === 0);

/* ── 5. 이관 ──────────────────────────────────────────────────────────────── */
section("5. 이관 — 평문으로 남은 행을 봉투에 넣는다(몇 번 돌려도 안전)");
const dbMig = tools(makeD1(schema));
/* 이관 전 상태를 만든다 — 옛 코드가 넣던 그대로 평문 INSERT. */
await dbMig.run("INSERT INTO members (member_no, name) VALUES ('A001', '한평문')");
await dbMig.run("INSERT INTO members (member_no, name) VALUES ('A002', '두평문')");
const 봉투미리 = await sealName(env, "이미봉투", 7, "A003");
await dbMig.run("INSERT INTO members (member_no, name) VALUES ('A003', ?1)", 봉투미리.sealed);

const st0 = await nameSealStatus(env, dbMig);
ok("이관 전 상태 — 평문 2 · 봉투 1", st0.평문 === 2 && st0.봉투 === 1 && st0.완료 === false, JSON.stringify(st0));

const mig = await sealAllNames(env, dbMig, 7);
ok("2건에 봉투를 씌웠다", mig.ok && mig.이번에봉투씌움 === 2, JSON.stringify(mig));
ok("완료로 보고한다", mig.완료 === true, JSON.stringify(mig));

const after = await dbMig.all("SELECT member_no, name FROM members ORDER BY member_no");
ok("모든 행이 봉투", after.every((r) => isSealed(r.name)), JSON.stringify(after));
ok("덤프에 평문 이름이 없다", !JSON.stringify(after).includes("한평문") && !JSON.stringify(after).includes("두평문"));

const 되살림 = await openNames(env, after, 7);
ok("이관한 이름이 되살아난다", 되살림.map((r) => r.name).sort().join(",") === ["한평문", "두평문", "이미봉투"].sort().join(","), JSON.stringify(되살림.map((r) => r.name)));

const mig2 = await sealAllNames(env, dbMig, 7);
ok("다시 돌려도 새로 씌울 것이 없다", mig2.이번에봉투씌움 === 0 && mig2.완료 === true, JSON.stringify(mig2));

const st1 = await nameSealStatus(env, dbMig);
ok("이관 후 상태 — 평문 0", st1.평문 === 0 && st1.완료 === true, JSON.stringify(st1));

await dbMig.run("UPDATE members SET name='수정전' WHERE member_no='A001'");
const corrected=await sealName(env,'수정후',7,'A001');
const racing={...dbMig,batch:async stmts=>{
  await dbMig.run("UPDATE members SET name=?1 WHERE member_no='A001'",corrected.sealed);
  return dbMig.batch(stmts);
}};
const race=await sealAllNames(env,racing,7);
const preserved=await dbMig.one("SELECT name FROM members WHERE member_no='A001'");
ok('이관 중 수정된 이름을 덮어쓰지 않는다',preserved.name===corrected.sealed&&race.이번에봉투씌움===0&&race.완료);

const stNK = await nameSealStatus(열쇠없음, dbMig);
ok("상태 조회는 열쇠 없이도 답한다(열쇠 미등록을 알려 준다)", stNK.열쇠등록됨 === false && stNK.봉투 === 3, JSON.stringify(stNK));

/* ── 6. 전환기 — 평문 행도 화면에는 보인다 ────────────────────────────────── */
section("6. 전환기 — 이관 전 평문 행도 출석부에는 그대로 보인다");
const 혼합 = [{ member_no: "B001", name: "평문사람" }, { member_no: "B002", name: (await sealName(env, "봉투사람", 9, "B002")).sealed }];
const 혼합결과 = await openNames(env, 혼합, 9);
ok("평문 행도 이름이 보인다", 혼합결과.some((r) => r.name === "평문사람" && r.nameSealed === false));
ok("봉투 행도 함께 보인다", 혼합결과.some((r) => r.name === "봉투사람" && r.nameSealed === true));
ok("이관 전 행은 nameSealed:false 로 구분된다", 혼합결과.filter((r) => r.nameSealed === false).length === 1);

console.log(`\n${fail ? "❌" : "✅"}  통과 ${pass} · 실패 ${fail}`);
process.exit(fail ? 1 : 0);
