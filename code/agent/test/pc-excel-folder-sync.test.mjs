/*
 * [폴더 동기화] 시험 — **실제 PcStore(SQLite)** + PcStoreExcelAdapter ↔ 엑셀 폴더 (2026-10-13 excel-pc · 2026-10-14 반려 재작업)
 *
 * 데이터 손실 방향이 최우선이다(설계 §8-3·§8-1 excel-pc 완료 기준):
 *   ① 첫 동기화·변경 없음 → 원본에서 파일 재생성(백업 시트, BACKUP_KEEP)
 *   ② 묵은 파일 반영 시 **웹 변경 칸은 기본 유지**(C3) — 변이: splitWebChanged 를 끄면 여기가 잡는다
 *   ③ 삭제는 체크해야만 — deleteIds 에 없는 수업은 그대로, 체크해도 하드 DELETE 없이 'ended'
 *   ④ X3(CSV 수식 차단)·X5(연도 날짜)·전화번호 없음
 *   ⑤ 반영 실패·파일 손상·잠김·받은편지함 실패 → 파일을 덮지 않는다
 *   B-1 재생성 실패 시 스냅숏 무효화 · B-2 같은 plan 재시도 멱등 · B-3 FILE_LOCKED · B-4 번호 정정 의심 · B-5 SNAPSHOT_MISSING · B-6 시트 없음 · B-7 격주·방학
 *   M-6 새 참여자 tmp-키 + member.new · M-7 outbox 어휘 · 결합: 임시 sqlite 파일로 닫았다 다시 연다
 *
 * 실행: cd agent && node --test test/pc-excel*.test.mjs
 *   pc-store 가 같은 트리에 없으면(병합 전) PC_STORE_SRC 로 pc-pc-store 사본을 가리킨다(아래 자동 탐색).
 *   변이 검사: PC_EXCEL_SRC=<복사본 index.mjs 경로>.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.PC_STORE_SRC && !existsSync(path.resolve(HERE, "../src/pc/store/index.mjs"))) {
  const sibling = path.resolve(HERE, "../../../pc-pc-store/agent/src/pc/store/index.mjs");
  if (existsSync(sibling)) process.env.PC_STORE_SRC = sibling;
}
const SRC = process.env.PC_EXCEL_SRC || "../src/pc/excel/index.mjs";
const E = await import(SRC);
const { TestPcStore } = await import(SRC.replace(/index\.mjs$/, "test-store.mjs"));
const X = E.loadXlsx();
const { HD, SH } = X;

const TODAY = "2026-10-13";
const TERM = { id: "t1", name: "2026 가을", start_date: "2026-09-01", end_date: "2026-12-31" };
const AT = new Date("2026-10-13T06:00:00Z");   /* KST 15:00 */
const CLEAN = [];
test.after(async () => { for (const s of CLEAN) { try { s.close(); } catch (_e) { /* 이미 닫힘 */ } } });

async function makeStore(opts = {}) {
  const s = await TestPcStore.create({ today: TODAY, terms: [TERM], ...opts });
  CLEAN.push(s);
  s.seedClass({ id: "k1", name: "노래교실", day: "월", time: "10:00-11:00", place: "3층 강당", tch: "박OO", mgr: "김OO", cap: 15 });
  s.seedClass({ id: "k2", name: "체조교실", day: "화", time: "14:00-15:00", place: "", tch: "", mgr: "", cap: 12 });
  s.seedClass({ id: "k9", name: "지난수업", day: "수", time: "", cap: 5, status: "ended" });
  s.seedMember("000123", "김민수", { phone: "01099990001" });
  s.seedMember("000124", "이영희", { phone: "01099990002" });
  s.seedMember("000200", "=HYPERLINK(\"x\")", { phone: "01099990003" });   /* X3 — 수식처럼 보이는 이름 */
  s.seedMember("000300", "옛사람");
  s.seedEnrollment("k1", "000123"); s.seedEnrollment("k1", "000124"); s.seedEnrollment("k2", "000200");
  s.seedEnrollment("k1", "000300", "inactive");
  s.seedAttendance("k1", "000123", "2026-09-07", "출석");
  s.seedAttendance("k1", "000123", "2026-10-12", "결석");
  s.seedAttendance("k2", "000200", "2026-10-06", "공결");
  s.seedAttendance("k1", "000124", "2026-09-14", "출석", { deleted_at: "2026-09-15T00:00:00Z" });   /* 묘비 → 빈칸 */
  return s;
}
async function tmpdir() { return fs.mkdtemp(path.join(os.tmpdir(), "pc-excel-")); }
const readXlsx = async (dir) => X.xlsxParse(await fs.readFile(path.join(dir, E.FILES.xlsx)));
const bytesOf = async (dir, name = E.FILES.xlsx) => fs.readFile(path.join(dir, name));
const KINDS = new Set(Object.values(E.OUTBOX_KIND));
/** 현재본 세 시트를 고쳐 파일로 다시 쓴다(담당자가 엑셀에서 고친 것을 흉내). 백업 시트는 그대로 둔다. */
async function editWorkbook(dir, edit, { compress = false } = {}) {
  const sheets = await readXlsx(dir);
  const rows = { cls: sheets.get(SH.cls).map((r) => r.slice()), mem: sheets.get(SH.mem).map((r) => r.slice()), att: sheets.get(SH.att).map((r) => r.slice()) };
  edit(rows, sheets);
  const out = [{ name: SH.cls, rows: rows.cls }, { name: SH.mem, rows: rows.mem }, { name: SH.att, rows: rows.att }];
  for (const [name, r] of sheets) if (name.startsWith(X.BACKUP_PREFIX)) out.push({ name, rows: r });
  let buf = Buffer.from(await X.xlsxBlob(out, AT).arrayBuffer());
  if (compress) buf = await deflateCopy(buf);
  await fs.writeFile(path.join(dir, E.FILES.xlsx), buf);
}
async function deflateCopy(buf) {
  const zip = await X.zipRead(buf);
  const enc = new TextEncoder();
  const parts = [], central = []; let off = 0, n = 0;
  for (const [name, e] of zip) {
    const raw = e.raw, comp = zlib.deflateRawSync(Buffer.from(raw)), nm = enc.encode(name), crc = X.crc32(raw);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(nm.length, 26);
    parts.push(h, Buffer.from(nm), comp);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(nm.length, 28); c.writeUInt32LE(off, 42);
    central.push(c, Buffer.from(nm)); off += 30 + nm.length + comp.length; n++;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(n, 8); end.writeUInt16LE(n, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}

test("① 첫 동기화 — 빈 폴더에 원본에서 파일을 만든다(학기 전체 열, 전화번호 없음, X3·X5, meta)", async () => {
  const store = await makeStore(), dir = await tmpdir();
  const r = await E.folderSync({ store, dir, now: AT, institution: "시험기관" });
  assert.equal(r.ok, true); assert.equal(r.plan, null); assert.equal(r.firstSync, true);
  assert.deepEqual(r.regenerated.files, [E.FILES.xlsx, "수업.csv", "참여자.csv", "출결.csv", "읽어주세요.txt"]);
  const sheets = await readXlsx(dir);
  assert.deepEqual([...sheets.keys()], [SH.cls, SH.mem, SH.att], "첫 쓰기는 백업 시트 없음");
  const cls = X.sheetObjs(sheets.get(SH.cls), HD.cls);
  assert.deepEqual(cls.map((c) => c["수업ID"]), ["k1", "k2"], "종료 수업(k9)은 내보내지 않는다");
  const mem = X.sheetObjs(sheets.get(SH.mem), HD.mem);
  assert.deepEqual(mem.map((m) => m["회원번호"]), ["000123", "000124", "000200"], "inactive 등록은 명단에 없다");
  const a = X.sheetObjs(sheets.get(SH.att), HD.att);
  const k2dates = [...new Set(a.filter((x) => x["수업ID"] === "k2").map((x) => x["날짜"]))];
  assert.equal(k2dates.length, 7, "학기 전체 열(9/1~10/13 화요일 7회) — 웹의 6칸 제한 없음");
  assert.ok(k2dates.every((d) => /^2026-\d{2}-\d{2}\(화\)$/.test(d)), "X5 — 연도 포함 날짜");
  assert.equal(a.find((x) => x["회원번호"] === "000123" && x["날짜"] === "2026-10-12(월)")["상태"], "결석");
  assert.equal(a.find((x) => x["회원번호"] === "000124" && x["날짜"] === "2026-09-14(월)")["상태"], "", "묘비(deleted_at)는 빈칸");
  for (const f of [E.FILES.xlsx, ...E.FILES.csv, E.FILES.readme]) assert.ok(!(await bytesOf(dir, f)).includes("0109999"), f + " 에 전화번호가 없다");
  const memCsv = (await bytesOf(dir, "참여자.csv")).toString("utf8");
  assert.ok(memCsv.startsWith("﻿") && memCsv.includes("\"'=HYPERLINK(\"\"x\"\")\""), "X3 — 수식 이름에 ' 접두 + 따옴표 감싸기");
  assert.ok(X.csvUnguard(memCsv).includes("=HYPERLINK"), "X3 — 되읽기에서 접두를 벗긴다");
  assert.ok(/\r\n2026-09-07\(월\),1,k1,/.test((await bytesOf(dir, "출결.csv")).toString("utf8")), "출결.csv 날짜에 연도");
  const snap = JSON.parse(await store.getMeta(E.META.snapshot));
  assert.equal(snap.cells["att|k1|000123|2026-10-12"], "결석", "스냅숏에 내보낸 칸 값이 있다");
  assert.equal(await store.getMeta(E.META.snapshotStale), null, "B-1 — 성공하면 stale 표식 없음");
  assert.equal(await store.getMeta(E.META.lastSync), AT.toISOString(), "B28 — last_sync_at");
  const tmpLeft = (await fs.readdir(dir)).filter((n) => n.includes(".tmp-"));
  assert.deepEqual(tmpLeft, [], "B6 — 임시 파일이 남지 않는다");
  const readme = (await bytesOf(dir, E.FILES.readme)).toString("utf8");
  assert.ok(readme.includes("PC 원본") && readme.includes("시험기관") && !readme.includes("최근 회차만"), "읽어주세요 — PC 원본 문구");
});

test("① 변경 없는 재동기화 — 직전 내용을 백업 시트로 남기고 BACKUP_KEEP 장만 유지", async () => {
  const store = await makeStore(), dir = await tmpdir();
  await E.folderSync({ store, dir, now: AT });
  for (let i = 0; i < 14; i++) {
    const r = await E.folderSync({ store, dir, now: new Date(AT.getTime() + (i + 1) * 60000) });
    assert.equal(r.plan, null); assert.ok(r.regenerated.backupName.startsWith(X.BACKUP_PREFIX));
  }
  const sheets = await readXlsx(dir);
  const backups = [...sheets.keys()].filter((n) => n.startsWith(X.BACKUP_PREFIX));
  assert.equal(backups.length, X.BACKUP_KEEP);
  assert.equal([...sheets.keys()].slice(0, 3).join(), [SH.cls, SH.mem, SH.att].join(), "현재본 세 시트가 앞");
  assert.ok(JSON.stringify(sheets.get(backups[0])).includes("노래교실"), "백업 시트에 직전 내용");
});

test("③ 담당자가 고친 파일 → 계획(파일은 손대지 않음) → 반영(멱등 operation) → 재생성(백업 = 읽었던 내용)", async () => {
  const store = await makeStore(), dir = await tmpdir();
  await E.folderSync({ store, dir, now: AT });
  await editWorkbook(dir, (r) => {
    r.cls.find((x) => x[0] === "k1")[4] = "4층";
    r.cls.find((x) => x[0] === "k1")[3] = "0.4166666666666667";                               /* 엑셀 시간 서식 — 시작 시각 같음 → 변경 아님 */
    r.cls = r.cls.filter((x) => x[0] !== "k2");                                                /* k2 빠짐 → 삭제 후보 */
    r.cls.push(["", "미술교실", "목", "09:00-10:00", "2층", "최OO", "김OO", 8]);
    r.mem.push(["", "정OO", "", "미술교실"], ["000777", "새사람", "k1", "노래교실"], ["", "번호없음", "k1", "노래교실"]);
    r.mem.find((x) => x[0] === "000124")[1] = "이영희 정정";
    r.mem = r.mem.filter((x) => x[0] !== "000123");                                           /* k1 명단에서 빠짐 */
    r.att.find((x) => x[0] === "2026-10-05(월)" && x[4] === "000124")[6] = "결석";
    r.att.find((x) => x[0] === "2026-09-28(월)" && x[4] === "000124")[6] = "지각";
    r.att.push(["9/7(월)", 1, "k1", "노래교실", "000123", "김민수", "공결"]);                     /* 옛 형식 날짜 — 출석 → 공결 */
  }, { compress: true });
  const before = await bytesOf(dir);
  const r = await E.folderSync({ store, dir, now: AT });
  assert.ok(r.plan, "계획이 있다");
  assert.ok((await bytesOf(dir)).equals(before), "계획 단계에서는 파일을 쓰지 않는다");
  const p = r.plan;
  assert.match(p.planId, /^excel-plan-/);
  assert.deepEqual(p.clsUpd.map((u) => u.diffs), [["장소 “3층 강당” → “4층”"]]);
  assert.deepEqual(p.clsDel.map((d) => d.id), ["k2"]);
  assert.equal(p.clsNew.length, 1); assert.equal(p.clsNew[0]._members.length, 1);
  assert.deepEqual(p.memAdd.map((m) => m.memberNo + ":" + m.name).sort(), ["000777:새사람", ":번호없음"]);
  assert.deepEqual(p.memRen.map((m) => m.to), ["이영희 정정"]);
  assert.deepEqual(p.memDel.map((m) => m.memberNo), ["000123"]);
  assert.deepEqual(p.att.map((a) => `${a.memberNo}@${a.round}:${a.from}>${a.to}`).sort(), ["000123@1:출석>공결", "000124@5:>결석"]);
  assert.equal(p.bad.length, 1); assert.match(p.bad[0], /지각/);
  assert.deepEqual(p.webChanged, []); assert.equal(p.snapshotMissing, false);
  assert.deepEqual(r.summary, { planId: p.planId, adds: 3, changes: 4, deletes: 1, rosterDrops: 1, webChanged: 0, bad: 1, snapshotMissing: false, openInPc: true });

  const attBefore = store.counts().attendance;
  const ar = await E.applyPlan({ store, dir, plan: p, now: AT, actor: "담당자" });
  assert.equal(ar.ok, true); assert.equal(ar.applied, true); assert.equal(ar.replayed, false); assert.equal(ar.counts.수업종료, 0);
  assert.equal(store.cls("k2").status, "active", "체크하지 않은 삭제 후보는 그대로");
  assert.equal(store.cls("k1").place, "4층"); assert.equal(store.cls("k1").time, "10:00-11:00");
  assert.equal(store.att("k1", "000124", "2026-10-05").status, "결석"); assert.equal(store.att("k1", "000124", "2026-10-05").recorded_by, "담당자");
  assert.equal(store.att("k1", "000124", "2026-10-05").dirty, 1, "PC 발 쓰기는 dirty");
  assert.equal(store.att("k1", "000123", "2026-09-07").status, "공결");
  assert.equal(store.counts().attendance, attBefore + 1, "묘비·기존 행은 지워지지 않는다");
  assert.equal(store.enr("k1", "000123").status, "inactive", "명단에서 빠짐 = 등록만 내림");
  assert.equal(store.att("k1", "000123", "2026-10-12").status, "결석", "빠진 사람의 출결 기록은 그대로");
  assert.equal(store.enr("k2", "000200").status, "active", "수업째 빠진 명단은 건드리지 않는다");
  assert.equal(store.member("000124").name, "이영희 정정");
  const newCls = store.store.listClasses().find((c) => c.name === "미술교실");
  assert.ok(newCls && /^s[0-9a-z]{10}$/.test(newCls.id) && newCls.status === "active", "M-5 — 새 수업 id 는 서버 형식 s+10자: " + (newCls && newCls.id));
  const roster = store.store.rosterRows({ classId: newCls.id });
  assert.equal(roster.length, 1); assert.ok(E.isTmpMemberNo(roster[0].memberNo) && roster[0].name === "정OO", "M-6 — 새 참여자는 tmp- 키: " + roster[0].memberNo);
  const k1roster = store.store.rosterRows({ classId: "k1" });
  assert.ok(k1roster.some((e) => e.memberNo === "000777") && k1roster.some((e) => e.name === "번호없음" && E.isTmpMemberNo(e.memberNo)), "참여자 추가(번호 있음 그대로·없음은 tmp)");
  const ob = store.outbox();
  assert.ok(ob.every((o) => KINDS.has(o.kind)), "M-7 — outbox kind 는 부록 C-3 어휘만: " + [...new Set(ob.map((o) => o.kind))]);
  assert.equal(new Set(ob.map((o) => o.op_id)).size, ob.length, "opId 전부 다름");
  assert.equal(ob.filter((o) => o.kind === "member.new").length, 2, "member.new 두 건(정OO·번호없음)");
  assert.ok(ob.some((o) => o.kind === "roster.remove" && o.key === "k1|000123"));
  assert.ok(ob.some((o) => o.kind === "attendance.set" && o.key === "k1|000124|2026-10-05" && o.payload.status === "결석"));
  /* ★ 2026-10-14 종단 검수 — 서버 push 는 roundNo(0 이상 정수) 없으면 BAD_ROUND 로 거절한다. 기존 행이면 그 round_no, 없으면 날짜 계산 */
  for (const o of ob.filter((x) => x.kind === "attendance.set")) {
    const [cid, no, d] = o.key.split("|");
    assert.ok(Number.isInteger(o.payload.roundNo) && o.payload.roundNo >= 0, "attendance.set 에 roundNo: " + JSON.stringify(o.payload));
    assert.equal(o.payload.roundNo, store.att(cid, no, d).round_no, "PC 행의 round_no 와 같은 값");
    assert.ok("prevStatus" in o.payload, "고치기 전 값(prevStatus) 동봉 — 서버 C1 통지 판단");
  }
  assert.equal(E.roundNoOfDate("2026-01-01"), 1); assert.equal(E.roundNoOfDate("2026-01-08"), 2); assert.equal(E.roundNoOfDate("2026-10-05", "daily"), 20261005, "웹 roundNoOf 와 같은 식");
  /* ★ 새 참여자(tmp-) — member.new 에 classId, tmp 키 roster.upsert 는 만들지 않는다(서버가 TMP_MEMBER_NO 로 거절) */
  for (const o of ob.filter((x) => x.kind === "member.new")) assert.ok(o.payload.classId && o.payload.tmpKey === o.key, "member.new classId: " + JSON.stringify(o.payload));
  assert.ok(!ob.some((o) => o.kind === "roster.upsert" && E.isTmpMemberNo(o.key.split("|")[1])), "tmp 키 roster.upsert 없음");
  assert.ok(ob.some((o) => o.kind === "class.upsert" && o.key === newCls.id));
  assert.ok(store.store.recentAudit(5).some((a) => a.op === "excel.apply" && a.actor === "담당자"), "operation audit");
  assert.ok(store.store.enrollmentHistory("k1", "000777").every((h) => h.source === "excel"), "M-1~M-4 — source:'excel' 명시(enrollment_events)");
  assert.equal(store.att("k1", "000124", "2026-10-05").local_rev, 1, "PC 발(excel) 쓰기는 local_rev +1");

  /* B-2 — 같은 plan 재시도: 새 수업을 또 만들지 않고 outbox 도 늘지 않는다 */
  const again = await E.applyPlan({ store, dir, plan: p, now: AT, actor: "담당자" });
  assert.equal(again.replayed, true); assert.equal(again.ok, true);
  assert.equal(store.store.listClasses().filter((c) => c.name === "미술교실").length, 1, "★ B-2 재시도해도 수업 1개");
  assert.equal(store.outbox().length, ob.length, "★ B-2 outbox 중복 0");

  const sheets = await readXlsx(dir);
  const backup = [...sheets.keys()].find((n) => n.startsWith(X.BACKUP_PREFIX));
  assert.ok(backup && JSON.stringify(sheets.get(backup)).includes("지각"), "B21 — 백업 시트 = 읽었던 그 내용(잘못 적은 줄까지)");
  const a2 = X.sheetObjs(sheets.get(SH.att), HD.att);
  assert.equal(a2.find((x) => x["회원번호"] === "000124" && x["날짜"] === "2026-10-05(월)")["상태"], "결석");
  assert.ok(X.sheetObjs(sheets.get(SH.cls), HD.cls).some((c) => c["수업명"] === "미술교실" && c["수업ID"] === newCls.id), "재생성 파일에 새 수업ID");
  const r3 = await E.folderSync({ store, dir, now: AT });
  assert.equal(r3.plan, null, "재생성 직후 다시 동기화하면 변경 0(tmp 키도 그대로 왕복)");
});

test("③ 삭제는 체크해야만 — deleteIds 에 든 것만 'ended', 하드 DELETE 없음, 후보 밖 id 는 거부", async () => {
  const store = await makeStore(), dir = await tmpdir();
  await E.folderSync({ store, dir, now: AT });
  await editWorkbook(dir, (r) => { r.cls = r.cls.filter((x) => x[0] !== "k2"); });
  const { plan } = await E.folderSync({ store, dir, now: AT });
  assert.deepEqual(plan.clsDel.map((d) => d.id), ["k2"]);
  const before = await bytesOf(dir), c0 = store.counts();
  await assert.rejects(() => E.applyPlan({ store, dir, plan, deleteIds: ["k1"], now: AT }), (e) => e.code === "DELETE_NOT_IN_PLAN");
  assert.equal(store.cls("k1").status, "active"); assert.ok((await bytesOf(dir)).equals(before), "거부되면 파일도 그대로");
  const r = await E.applyPlan({ store, dir, plan, deleteIds: ["k2"], now: AT });
  assert.equal(r.ok, true);
  assert.equal(store.cls("k2").status, "ended"); assert.equal(store.cls("k2").ended_at, AT.toISOString());
  const c1 = store.counts();
  assert.equal(c1.attendance, c0.attendance); assert.equal(c1.enrollments, c0.enrollments); assert.equal(c1.classes, c0.classes, "행은 하나도 지워지지 않는다");
  assert.ok(store.outbox().some((o) => o.kind === "class.end" && o.key === "k2"));
  assert.deepEqual(X.sheetObjs((await readXlsx(dir)).get(SH.cls), HD.cls).map((c) => c["수업ID"]), ["k1"], "종료 수업은 파일에서 빠진다");
});

test("③·B-6 수업 시트가 비면 삭제 후보 0 · 출결 빈칸은 변경 아님 · 시트 없음/0장은 멈춘다(SHEET_MISSING)", async () => {
  const store = await makeStore(), dir = await tmpdir();
  await E.folderSync({ store, dir, now: AT });
  await editWorkbook(dir, (r) => { r.cls = [HD.cls]; r.att.forEach((x, i) => { if (i) x[6] = ""; }); });
  let r = await E.folderSync({ store, dir, now: AT });
  assert.equal(r.plan, null, "삭제 추측 없음 + 빈칸은 미체크 → 변경 0 → 재생성");
  assert.ok(r.bad.some((b) => /데이터가 없습니다/.test(b)));
  assert.equal(store.att("k1", "000123", "2026-10-12").status, "결석", "빈칸으로 지워지지 않았다");

  await fs.writeFile(path.join(dir, E.FILES.xlsx), Buffer.from(await X.xlsxBlob([{ name: "엉뚱한시트", rows: [["x"]] }], AT).arrayBuffer()));
  let before = await bytesOf(dir);
  r = await E.folderSync({ store, dir, now: AT });
  assert.equal(r.ok, false); assert.equal(r.code, "SHEET_MISSING"); assert.ok((await bytesOf(dir)).equals(before), "★ B-6 [수업] 시트 없음 — 덮지 않는다");
  /* 접두 네임스페이스(<x:sheet>) 파일 — 시트 0장으로 읽히던 사고: 이제 읽는다 */
  await fs.writeFile(path.join(dir, E.FILES.xlsx), prefixedXlsx());
  before = await bytesOf(dir);
  r = await E.folderSync({ store, dir, now: AT });
  assert.equal(r.ok, true); assert.ok(r.plan, "접두 파일도 시트를 읽어 계획이 선다(k2 삭제 후보)");
  assert.deepEqual(r.plan.clsDel.map((d) => d.id), ["k2"]);
  assert.ok((await bytesOf(dir)).equals(before));
});

test("② C3 — 파일을 만든 뒤 원본(웹)에서 바뀐 칸은 따로 보이고 기본은 원본 값, 'file' 을 고르면 파일 값 + conflicts(chosen 'pc')", async () => {
  const store = await makeStore(), dir = await tmpdir();
  await E.folderSync({ store, dir, now: AT });
  store.webSetAttendance("k1", "000124", "2026-10-05", "결석");
  store.webSetAttendance("k1", "000124", "2026-09-21", "출석");
  store.webSetClassField("k1", "place", "별관");
  store.webSetEnrollmentStatus("k1", "000123", "inactive");
  store.seedMember("000555", "웹추가"); store.webSetEnrollmentStatus("k1", "000555", "active");
  store.webRenameMember("000200", "웹이름");
  store.seedClass({ id: "k3", name: "웹수업", day: "금", time: "", cap: 3 });
  await editWorkbook(dir, (r) => {
    r.att.find((x) => x[0] === "2026-10-05(월)" && x[4] === "000124")[6] = "공결";
    r.att.find((x) => x[0] === "2026-09-28(월)" && x[4] === "000124")[6] = "출석";
    r.cls.find((x) => x[0] === "k1")[4] = "4층";
    r.cls.find((x) => x[0] === "k1")[3] = "11:00-12:00";
    r.mem.find((x) => x[0] === "000200")[1] = "파일이름";
  });
  const { plan, summary } = await E.folderSync({ store, dir, now: AT });
  assert.ok(plan);
  const wc = Object.fromEntries(plan.webChanged.map((w) => [w.key, w]));
  assert.deepEqual(Object.keys(wc).sort(), ["att|k1|000124|2026-10-05", "cls|k1|place", "clsx|k3", "mem|k2|000200", "roster|k1|000123", "roster|k1|000555"].sort(), JSON.stringify(Object.keys(wc)));
  assert.equal(wc["att|k1|000124|2026-10-05"].fileValue, "공결"); assert.equal(wc["att|k1|000124|2026-10-05"].storeValue, "결석"); assert.equal(wc["att|k1|000124|2026-10-05"].snapshotValue, "미체크");
  assert.deepEqual(plan.att.map((a) => a.round + ":" + a.to), ["4:출석"], "다른 칸 변경만 보통 변경으로");
  assert.deepEqual(plan.clsUpd[0].diffs, ["시간 “10:00-11:00” → “11:00-12:00”"]);
  assert.deepEqual(plan.clsDel, []); assert.deepEqual(plan.memAdd, []); assert.deepEqual(plan.memDel, []); assert.deepEqual(plan.memRen, []);
  assert.equal(summary.webChanged, 6);

  await E.applyPlan({ store, dir, plan, now: AT });
  assert.equal(store.att("k1", "000124", "2026-10-05").status, "결석", "★ 충돌 칸은 웹 값 유지");
  assert.equal(store.att("k1", "000124", "2026-09-21").status, "출석");
  assert.equal(store.att("k1", "000124", "2026-09-28").status, "출석", "파일만 고친 칸은 반영(C2)");
  assert.equal(store.cls("k1").place, "별관"); assert.equal(store.cls("k1").time, "11:00-12:00");
  assert.equal(store.enr("k1", "000123").status, "inactive"); assert.equal(store.enr("k1", "000555").status, "active");
  assert.equal(store.member("000200").name, "웹이름"); assert.equal(store.cls("k3").status, "active");
  assert.equal(store.conflicts().length, 0);

  await editWorkbook(dir, (r) => { r.att.find((x) => x[0] === "2026-10-05(월)" && x[4] === "000124")[6] = "공결"; r.cls.find((x) => x[0] === "k1")[4] = "4층"; });
  store.webSetAttendance("k1", "000124", "2026-10-05", "출석"); store.webSetClassField("k1", "place", "별관2");
  const r2 = await E.folderSync({ store, dir, now: AT });
  assert.equal(r2.plan.webChanged.length, 2);
  await E.applyPlan({ store, dir, plan: r2.plan, choices: { "att|k1|000124|2026-10-05": "file", "cls|k1|place": "web" }, now: AT });
  assert.equal(store.att("k1", "000124", "2026-10-05").status, "공결", "'file' 선택 칸만 파일 값");
  assert.equal(store.cls("k1").place, "별관2", "'web' 선택 칸은 원본 값");
  assert.deepEqual(store.conflicts().map((c) => [c.key, c.pc_value, c.web_value, c.chosen]), [["att|k1|000124|2026-10-05", "공결", "출석", "pc"]], "M-7 — conflicts 는 pcValue/webValue, chosen 'pc'");
});

test("②·B-5 스냅숏 없음/묵음 → snapshotMissing, applyPlan 은 acceptFileAsTruth 없이는 거부", async () => {
  const store = await makeStore(), dir = await tmpdir();
  await E.folderSync({ store, dir, now: AT });
  store.webSetAttendance("k1", "000124", "2026-10-05", "결석");
  let r = await E.folderSync({ store, dir, now: AT });
  assert.equal(r.plan, null, "웹만 바뀌면 계획 없이 재생성");
  await store.setMeta(E.META.snapshot, null);
  await editWorkbook(dir, (r) => { r.att.find((x) => x[0] === "2026-10-05(월)" && x[4] === "000124")[6] = "공결"; });
  r = await E.folderSync({ store, dir, now: AT });
  assert.equal(r.plan.snapshotMissing, true); assert.equal(r.summary.snapshotMissing, true); assert.equal(r.plan.att.length, 1);
  await assert.rejects(() => E.applyPlan({ store, dir, plan: r.plan, now: AT }), (e) => e.code === "SNAPSHOT_MISSING");
  assert.equal(store.att("k1", "000124", "2026-10-05").status, "결석", "★ B-5 거부되면 저장소 그대로");
  const ok = await E.applyPlan({ store, dir, plan: r.plan, now: AT, acceptFileAsTruth: true });
  assert.equal(ok.ok, true); assert.equal(store.att("k1", "000124", "2026-10-05").status, "공결");
  /* stale 표식만 있어도 같다 */
  await store.setMeta(E.META.snapshotStale, "1");
  await editWorkbook(dir, (r) => { r.att.find((x) => x[0] === "2026-10-05(월)" && x[4] === "000124")[6] = "결석"; });
  r = await E.folderSync({ store, dir, now: AT });
  assert.equal(r.plan.snapshotMissing, true); assert.equal(r.plan.snapshotStale, true);
});

test("B-4 회원번호 앞자리 0 탈락(000123→123) — 자동 반영하지 않고 '번호 정정 의심' 확인 항목", async () => {
  const store = await makeStore(), dir = await tmpdir();
  await E.folderSync({ store, dir, now: AT });
  await editWorkbook(dir, (r) => { r.mem.find((x) => x[0] === "000123")[0] = "123"; r.att.forEach((x) => { if (x[4] === "000123") x[4] = "123"; }); });
  const { plan } = await E.folderSync({ store, dir, now: AT });
  assert.deepEqual(plan.memAdd, []); assert.deepEqual(plan.memDel, [], "★ 추가+빠짐으로 자동 반영되지 않는다");
  assert.equal(plan.webChanged.length, 1); assert.equal(plan.webChanged[0].kind, "memberNoFix"); assert.match(plan.webChanged[0].label, /000123.*123.*번호 정정 의심/);
  await E.applyPlan({ store, dir, plan, now: AT });
  assert.equal(store.enr("k1", "000123").status, "active", "기본 = 아무것도 안 함"); assert.equal(store.member("123"), null);
  await editWorkbook(dir, (r) => { r.mem.find((x) => x[0] === "000123")[0] = "123"; r.att.forEach((x) => { if (x[4] === "000123") x[4] = "123"; }); });
  const r2 = await E.folderSync({ store, dir, now: AT });
  assert.equal(r2.plan.webChanged[0].kind, "memberNoFix");
  await E.applyPlan({ store, dir, plan: r2.plan, choices: { [r2.plan.webChanged[0].key]: "file" }, now: AT });
  assert.equal(store.enr("k1", "000123").status, "inactive"); assert.equal(store.enr("k1", "123").status, "active", "'file' 을 고르면 파일대로");
  assert.equal(store.conflicts().length, 1);
});

test("⑤ 반영 실패 → 파일 그대로 · 원자성 · 손상 파일 FILE_UNREADABLE · 받은편지함 실패/순서(X2)", async () => {
  const store = await makeStore(), dir = await tmpdir();
  await E.folderSync({ store, dir, now: AT });
  await editWorkbook(dir, (r) => { r.att.find((x) => x[0] === "2026-10-05(월)" && x[4] === "000124")[6] = "결석"; });
  const before = await bytesOf(dir), snapBefore = await store.getMeta(E.META.snapshot);
  const { plan } = await E.folderSync({ store, dir, now: AT });
  const failing = Object.create(store);
  failing.applyPlanOps = async () => { throw new Error("disk full"); };
  await assert.rejects(() => E.applyPlan({ store: failing, dir, plan, now: AT }), /disk full/);
  assert.ok((await bytesOf(dir)).equals(before), "★ 반영 실패 시 파일 그대로");
  assert.equal(await store.getMeta(E.META.snapshot), snapBefore); assert.equal(await store.getMeta(E.META.lastApply), null);
  assert.equal(store.att("k1", "000124", "2026-10-05"), null, "저장소도 그대로");
  /* 원자성 — 중간 op 가 실패하면 앞의 op 도 남지 않고 operations 에도 기록되지 않는다 */
  await assert.rejects(() => store.applyPlanOps("excel-plan-x", [{ op: "setAttendance", classId: "k1", memberNo: "000124", sessionDate: "2026-10-05", status: "결석" }, { op: "endClass", id: "없음" }], { at: AT.toISOString() }), /수업이 없습니다/);
  assert.equal(store.att("k1", "000124", "2026-10-05"), null, "★ 원자성"); assert.equal(store.store.hasOperation("excel-plan-x"), false);

  await fs.writeFile(path.join(dir, E.FILES.xlsx), Buffer.from("PK\x03\x04 깨진 파일"));
  const r = await E.folderSync({ store, dir, now: AT });
  assert.equal(r.ok, false); assert.equal(r.code, "FILE_UNREADABLE");
  assert.ok((await bytesOf(dir)).toString().includes("깨진 파일"), "손상 파일을 덮지 않는다");
  await assert.rejects(() => E.regenerateFiles({ store, dir, now: AT }), (e) => e.code === "FILE_UNREADABLE");

  await fs.writeFile(path.join(dir, E.FILES.xlsx), before);
  let calls = 0;
  await assert.rejects(() => E.folderSync({ store, dir, now: AT, applyInbox: async () => { calls++; throw new Error("server down"); } }), /server down/);
  assert.equal(calls, 1); assert.ok((await bytesOf(dir)).equals(before));
  const order = [];
  await E.folderSync({ store, dir, now: AT, applyInbox: async () => { order.push("inbox"); store.webSetAttendance("k1", "000124", "2026-10-05", "결석"); } });
  assert.deepEqual(order, ["inbox"]); assert.equal(store.att("k1", "000124", "2026-10-05").status, "결석");
});

test("B-1 재생성 실패 — 저장소는 반영됐고(applied) 스냅숏은 무효화, 같은 plan 재호출은 replay 후 재생성만", async () => {
  const store = await makeStore(), dir = await tmpdir();
  await E.folderSync({ store, dir, now: AT });
  await editWorkbook(dir, (r) => { r.att.find((x) => x[0] === "2026-10-05(월)" && x[4] === "000124")[6] = "결석"; });
  const before = await bytesOf(dir);
  const { plan } = await E.folderSync({ store, dir, now: AT });
  const brokenX = Object.create(X); brokenX.xlsxBlob = () => { throw new Error("blob 실패"); };
  const r = await E.applyPlan({ store, dir, plan, now: AT, xlsx: brokenX });
  assert.equal(r.ok, false); assert.equal(r.applied, true); assert.match(r.regenerateError.message, /blob 실패/);
  assert.equal(store.att("k1", "000124", "2026-10-05").status, "결석", "저장소엔 반영됐다");
  assert.ok((await bytesOf(dir)).equals(before), "파일은 묵은 그대로");
  /* 파일 쓰기 단계 실패(폴더 쓰기 금지) — 스냅숏 삭제 + stale, 임시 파일 정리 */
  const roDir = await tmpdir();
  const store2 = await makeStore();
  await E.folderSync({ store: store2, dir: roDir, now: AT });
  await fs.chmod(roDir, 0o555);
  try {
    await assert.rejects(() => E.regenerateFiles({ store: store2, dir: roDir, now: AT }), (e) => /^FILE_WRITE_/.test(e.code));
  } finally { await fs.chmod(roDir, 0o755); }
  assert.equal(await store2.getMeta(E.META.snapshot), null, "★ B-1 스냅숏 삭제"); assert.equal(await store2.getMeta(E.META.snapshotStale), "1");
  assert.deepEqual((await fs.readdir(roDir)).filter((n) => n.includes(".tmp-")), [], "임시 파일 없음");
  await editWorkbook(roDir, (rr) => { rr.att.find((x) => x[0] === "2026-10-05(월)" && x[4] === "000124")[6] = "결석"; });
  const p2 = await E.folderSync({ store: store2, dir: roDir, now: AT });
  assert.equal(p2.plan.snapshotMissing, true, "★ 다음 계획은 snapshotMissing(묵은 파일이 웹 값을 조용히 덮지 못한다)");
  /* B6 원자 쓰기 — 두 번째 파일 쓰기에서 죽어도 다섯 파일 모두 바이트 그대로, 임시 파일 없음(직접 덮어쓰면 첫 파일이 먼저 바뀐다) */
  const dir3 = await tmpdir(); const store3 = await makeStore();
  await E.folderSync({ store: store3, dir: dir3, now: AT });
  store3.webSetAttendance("k1", "000124", "2026-10-05", "결석");
  const names = [E.FILES.xlsx, ...E.FILES.csv, E.FILES.readme];
  const snapshotBytes = Object.fromEntries(await Promise.all(names.map(async (n) => [n, await bytesOf(dir3, n)])));
  let writes = 0;
  const flakyFs = { ...fs, writeFile: async (...a) => { if (++writes === 2) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); return fs.writeFile(...a); } };
  await assert.rejects(() => E.regenerateFiles({ store: store3, dir: dir3, now: new Date(AT.getTime() + 60000), _fs: flakyFs }), (e) => e.code === "FILE_WRITE_ENOSPC");
  for (const n of names) assert.ok((await bytesOf(dir3, n)).equals(snapshotBytes[n]), "★ B6 " + n + " 바이트 그대로");
  assert.deepEqual((await fs.readdir(dir3)).filter((n) => n.includes(".tmp-")), [], "★ B6 임시 파일 정리");
  assert.equal(await store3.getMeta(E.META.snapshot), null);
  /* 첫 케이스: 같은 plan 으로 재호출 → replay, 이번엔 재생성 성공 */
  const r2 = await E.applyPlan({ store, dir, plan, now: AT });
  assert.equal(r2.ok, true); assert.equal(r2.replayed, true);
  assert.ok(JSON.parse(await store.getMeta(E.META.snapshot)).cells["att|k1|000124|2026-10-05"] === "결석");
  assert.equal(store.outbox().filter((o) => o.kind === "attendance.set").length, 1, "outbox 중복 없음");
});

test("B-3 엑셀이 파일을 열어 둠(잠김) — 재생성·반영 전에 FILE_LOCKED 로 멈춘다", async () => {
  const store = await makeStore(), dir = await tmpdir();
  await E.folderSync({ store, dir, now: AT });
  await editWorkbook(dir, (r) => { r.att.find((x) => x[0] === "2026-10-05(월)" && x[4] === "000124")[6] = "결석"; });
  const { plan } = await E.folderSync({ store, dir, now: AT });
  const file = path.join(dir, E.FILES.xlsx);
  await fs.chmod(file, 0o444);                                /* 쓰기 금지 = 잠김 흉내(EACCES) */
  try {
    await assert.rejects(() => E.applyPlan({ store, dir, plan, now: AT }), (e) => e.code === "FILE_LOCKED" && /엑셀을 닫고/.test(e.message));
    assert.equal(store.att("k1", "000124", "2026-10-05"), null, "★ B-3 저장소에 쓰기 전에 멈췄다");
    const r = await E.folderSync({ store, dir: await (async () => { const d = await tmpdir(); await E.folderSync({ store, dir: d, now: AT }); await fs.chmod(path.join(d, E.FILES.xlsx), 0o444); return d; })(), now: AT });
    assert.equal(r.ok, false); assert.equal(r.code, "FILE_LOCKED", "변경 없는 동기화도 잠겨 있으면 멈춘다");
  } finally { await fs.chmod(file, 0o644); }
  const ok = await E.applyPlan({ store, dir, plan, now: AT });
  assert.equal(ok.ok, true);
});

test("B-7 격주(anchor)·방학·수업별 예외 — 공유 모듈 일정 계산으로 열을 만든다", async () => {
  const store = await TestPcStore.create({ today: TODAY, terms: [{ ...TERM, breaks: [{ start: "2026-09-28", end: "2026-10-04" }] }],
    classOverrides: { b2: { start: "2026-09-15", end: "2026-12-31", breaks: [{ start: "2026-10-01", end: "2026-10-07" }] } } });
  CLEAN.push(store);
  store.seedClass({ id: "w1", name: "매주", day: "월", cap: 1 });
  store.seedClass({ id: "b1", name: "격주", day: "수", recurrence: "biweekly", anchor_date: "2026-09-02", cap: 1 });
  store.seedClass({ id: "b2", name: "예외수업", day: "수", cap: 1 });
  store.seedClass({ id: "d1", name: "매일", day: "월", recurrence: "daily", cap: 1 });
  assert.deepEqual(await store.sessionDates("w1", "term"), ["2026-09-07", "2026-09-14", "2026-09-21", "2026-10-05", "2026-10-12"], "학기 방학(9/28~10/4) 제외");
  assert.deepEqual(await store.sessionDates("b1", "term"), ["2026-09-02", "2026-09-16", "2026-10-14"].filter((d) => d <= TODAY), "격주 — anchor 부터 14일 간격, 9/30 은 방학");
  assert.deepEqual(await store.sessionDates("b2", "term"), ["2026-09-16", "2026-09-23", "2026-09-30"].concat([]), "수업별 예외 — 9/15 부터, 수업 방학(10/1~10/7) 제외, 기관 방학은 안 봄");
  assert.equal((await store.sessionDates("d1", "term")).length, 36, "매일 — 9/1~10/13 43일 중 방학 7일 제외");
  assert.deepEqual(await store.sessionDates("w1", { from: "2026-10-01", to: "2026-12-31" }), ["2026-10-05", "2026-10-12"], "지정 기간, 미래 열 없음");
  store.seedAttendance("w1", "000123x", "2026-03-02", "출석");
  const all = await store.sessionDates("w1", "all");
  assert.equal(all[0], "2026-03-02", "'all' 은 가장 오래된 기록부터(학기 밖 기록 날짜도 열에 넣는다)");
  const cal = store.calendar();
  assert.equal(cal.terms[0].breaks.length, 1); assert.equal(cal.classOverrides.b2.breaks.length, 1);
  assert.deepEqual(X.classDatesISO({ id: "w1", day: "월" }, TODAY, cal), ["", "2026-09-07", "2026-09-14", "2026-09-21", "2026-10-05", "2026-10-12"], "index.html classDatesISO 와 같은 6칸(학기 밖은 빈칸)");
});

test("결합 — 임시 sqlite 파일: 닫았다 다시 열어도 반영·meta·outbox 가 남아 있고 같은 plan 은 replay", async () => {
  const dbDir = await tmpdir(), dir = await tmpdir();
  const file = path.join(dbDir, "원본.sqlite");
  const s1 = await makeStore({ file });
  await E.folderSync({ store: s1, dir, now: AT });
  await editWorkbook(dir, (r) => { r.mem.push(["", "파일참여자", "k1", "노래교실"]); });
  const { plan } = await E.folderSync({ store: s1, dir, now: AT });
  const r1 = await E.applyPlan({ store: s1, dir, plan, now: AT });
  assert.equal(r1.ok, true);
  s1.close();
  const mod = await E.loadPcStore();
  const s2 = new E.PcStoreExcelAdapter(mod.openStore(file, "test-inst"), { today: TODAY });
  CLEAN.push({ close: () => s2.store.close() });
  const roster = s2.store.rosterRows({ classId: "k1" });
  assert.ok(roster.some((e) => e.name === "파일참여자" && E.isTmpMemberNo(e.memberNo)), "다시 열어도 tmp 참여자");
  assert.equal(s2.store.getMeta(E.META.lastPlan), plan.planId);
  assert.ok(s2.store.pendingOutbox().some((o) => o.kind === "member.new"));
  const r2 = await E.applyPlan({ store: s2, dir, plan, now: AT });
  assert.equal(r2.replayed, true, "다시 연 저장소에서도 같은 plan 은 replay");
  assert.equal(s2.store.rosterRows({ classId: "k1" }).filter((e) => e.name === "파일참여자").length, 1);
  /* 서버가 번호를 주면(sync-client 가 assignMemberNo) 다음 재생성 파일에 실번호가 들어간다 */
  const tmpKey = roster.find((e) => e.name === "파일참여자").memberNo;
  s2.store.assignMemberNo(tmpKey, "000999");
  const r3 = await E.folderSync({ store: s2, dir, now: AT });
  assert.equal(r3.plan, null, "파일의 tmp 키는 배정된 번호로 읽어 변경 0 — 그대로 재생성");
  assert.ok(X.sheetObjs((await readXlsx(dir)).get(SH.mem), HD.mem).some((m) => m["회원번호"] === "000999" && m["이름"] === "파일참여자"));
});

/* 접두 네임스페이스 OOXML(<x:workbook>·<x:sheet> …) — 일부 프로그램이 이렇게 저장한다 */
function prefixedXlsx() {
  const H = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const row = (r, vals) => `<x:row r="${r}">` + vals.map((v, i) => `<x:c r="${String.fromCharCode(65 + i)}${r}" t="inlineStr"><x:is><x:t>${v}</x:t></x:is></x:c>`).join("") + `</x:row>`;
  const sheet = `${H}<x:worksheet xmlns:x="${NS}"><x:sheetData>${row(1, HD.cls)}${row(2, ["k1", "노래교실", "월", "10:00-11:00", "3층 강당", "박OO", "김OO", "15"])}</x:sheetData></x:worksheet>`;
  const wb = `${H}<x:workbook xmlns:x="${NS}" xmlns:rr="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="수업" sheetId="1" rr:id="rId1"/></x:sheets></x:workbook>`;
  const rels = `${H}<p:Relationships xmlns:p="http://schemas.openxmlformats.org/package/2006/relationships"><p:Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></p:Relationships>`;
  return zipSync([["xl/workbook.xml", wb], ["xl/_rels/workbook.xml.rels", rels], ["xl/worksheets/sheet1.xml", sheet]]);
}
function zipSync(pairs) {
  const enc = new TextEncoder();
  const parts = [], central = []; let off = 0;
  for (const [name, text] of pairs) {
    const raw = enc.encode(text), nm = enc.encode(name), crc = X.crc32(raw);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(raw.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(nm.length, 26);
    parts.push(h, Buffer.from(nm), Buffer.from(raw));
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(raw.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(nm.length, 28); c.writeUInt32LE(off, 42);
    central.push(c, Buffer.from(nm)); off += 30 + nm.length + raw.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(pairs.length, 8); end.writeUInt16LE(pairs.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}

test("파일을 만든 뒤 종료(이관)된 수업의 행은 새 수업으로 되살리지 않는다 — 건너뛴 항목으로 알림(2026-10-14 종단 시험)", async () => {
  const store = await makeStore(), dir = await tmpdir();
  await E.folderSync({ store, dir, now: AT });
  store.store.endClass("k2", { endedAt: AT.toISOString(), endedBy: "web", source: "web" });   /* 웹 삭제 → 이관으로 종료 — 파일엔 아직 k2 행 */
  await editWorkbook(dir, (r) => { r.att = r.att; });
  const { plan } = await E.folderSync({ store, dir, now: AT });
  assert.ok(!plan || plan.clsNew.every((n) => n.id !== "k2"), "k2 를 새 수업으로 잡지 않는다");
  if (plan) assert.ok(plan.bad.some((b) => /종료된 수업/.test(b)), plan.bad.join("\n"));
  assert.equal(store.outbox().filter((o) => o.kind === "class.upsert").length, 0, "class.upsert 없음");
});
