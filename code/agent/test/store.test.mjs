/* 번호 방어 시험 — 2026-09-04 묶음 A 의 네 가지 변경을 실제로 돌려 확인한다.
 *
 *   #3  전화번호 형식 검사   : 엑셀이 앞자리 0 을 지운 번호(1023456789)가 발송 대상에 실리지 않는다
 *   #4  회원번호 정규화 매칭 : 서버 '000001' ↔ 명부 '1' 이 맞고, 보정·중복이 상태에 남는다
 *   #10 CSV 줄끝 CRLF       : 쓰기·덧붙이기·병합쓰기 전부 CRLF, 읽기는 LF·CRLF·혼합 모두 받는다
 *   #16 발송이력 시각 ISO   : '2026. 9. 4. 오전 8:31:12' 대신 2026-09-04T08:31:12+09:00
 *
 * ★ sync.test.mjs 와 같은 방식 — 127.0.0.1 가짜 서버에 진짜 요청을 보낸다. 모의(mock)를 끼우지 않는다.
 * ★ 문자는 모의발송(실발송 없음)으로만 부른다. SENS 자격증명은 아예 없다 — 실제 요청은 나갈 수 없다.
 *
 * 실행 : agent/ 에서  node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { 전화번호검사, 명부맵, 회원명부, 읽기, 쓰기, 덧붙이기, 병합쓰기 } from "../src/store.mjs";
import { 동기화, 발송후보 } from "../src/sync.mjs";
import { 발송, KST시각 } from "../src/send.mjs";

const 오늘 = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const 행 = (o) => ({ 회원번호: "M001", 수업명: "노래교실", 회차: 36, 날짜: 오늘(),
                     상태: "결석", 결석계: "", 기록시각: `${오늘()}T00:30:00.000Z`, ...o });

/** 가짜 서버 + 임시 폴더. 명부는 시험마다 다르게 넣는다 — 전부 가짜 인물·존재하지 않는 번호 대역이다. */
async function 판깔기(명부CSV) {
  const 기록 = { 응답: [] };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    res.setHeader("content-type", "application/json");
    if (u.pathname === "/api/export/attendance") {
      const rows = 기록.응답.shift() ?? [];
      return res.end(JSON.stringify({ ok: true, rows, since: null, truncated: false, next: null }));
    }
    if (u.pathname === "/api/sync/heartbeat") { req.on("data", () => {}); return req.on("end", () => res.end('{"ok":true}')); }
    res.statusCode = 404; res.end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tc-store-"));
  await fs.writeFile(path.join(dir, "회원명부.csv"), 명부CSV, "utf8");
  const conf = {
    기관: { 이름: "시험기관", 서버: `http://127.0.0.1:${srv.address().port}`, 동기화키: "tcsync_test" },
    폴더: { 경로: dir, 회원명부: "회원명부.csv" },
    문자: { 사용: true, 모의발송: true, 기본문구: "[{기관}] {이름} 님, 오늘 {수업} 못 오셨네요." },
  };
  return { 기록, conf, dir, 끝: () => new Promise((r) => srv.close(r)) };
}

/* ── #3 전화번호 ─────────────────────────────────────────────────────────── */

test("A-3 전화번호검사 — 정상 번호는 숫자만 남기고 통과, 빈 칸은 오류가 아니다", () => {
  assert.deepEqual(전화번호검사("010-2345-6789"), { 번호: "01023456789", 오류: null });
  assert.deepEqual(전화번호검사("0101234567"),    { 번호: "0101234567", 오류: null });   /* 옛 10자리 휴대전화 */
  assert.deepEqual(전화번호검사("02-123-4567"),   { 번호: "021234567", 오류: null });    /* 서울 9자리 */
  assert.deepEqual(전화번호검사("031-123-4567"),  { 번호: "0311234567", 오류: null });
  assert.deepEqual(전화번호검사("070-1234-5678"), { 번호: "07012345678", 오류: null });
  assert.deepEqual(전화번호검사("+82 10-2345-6789"), { 번호: "01023456789", 오류: null }, "+82 표기는 0 으로 되돌린다");
  assert.deepEqual(전화번호검사(""),   { 번호: "", 오류: null });
  assert.deepEqual(전화번호검사(null), { 번호: "", 오류: null });
});

test("A-3 전화번호검사 — 앞자리 0 이 빠진 10자리는 '0 이 빠진 듯' 사유와 함께 비운다", () => {
  const r = 전화번호검사("1023456789");
  assert.equal(r.번호, "", "틀린 번호는 절대 to 로 나가지 않도록 비운다");
  assert.match(r.오류, /^1023456789 — 앞자리 0 이 빠진 듯/);
  assert.match(전화번호검사("1234567890").오류, /앞자리 0 이 빠진 듯/, "둘째 자리가 무엇이든 1 로 시작하는 10자리는 0 소실로 추정");
  assert.match(전화번호검사("123").오류, /자리수 부족\(3자리\)/);
  assert.match(전화번호검사("12345678901234").오류, /자리수 초과/);
  assert.match(전화번호검사("9912345678").오류, /형식이 아님/);
});

test("A-3 회원명부 — 형식이 틀린 번호는 전화번호가 비고 번호오류 에 남는다 · 발송후보에도 실리지 않는다", async (t) => {
  const { conf, 끝 } = await 판깔기(
    "﻿회원번호,이름,전화번호,수신거부\r\n" +
    "M001,가나다,01000000001,\r\n" +
    "M002,라마바,1023456789,\r\n" +          /* 엑셀이 0 을 지운 모양 */
    "M003,사아자,,\r\n");                    /* 번호 없음 — 예전과 같이 오류 아님 */
  t.after(끝);
  const 명부 = await 회원명부(conf);
  assert.equal(명부.get("M001").전화번호, "01000000001");
  assert.equal(명부.get("M002").전화번호, "", "틀린 번호는 비운다");
  assert.match(명부.get("M002").번호오류, /앞자리 0 이 빠진 듯/);
  assert.equal(명부.get("M003").전화번호, "");
  assert.equal(명부.get("M003").번호오류, null, "빈 칸은 번호오류가 아니다");
  assert.deepEqual(명부.번호오류.map((e) => e.회원번호), ["M002"]);

  const 후보 = 발송후보(conf, [행({ 회원번호: "M001" }), 행({ 회원번호: "M002" })], 명부);
  assert.equal(후보.length, 2, "목록에는 남는다 — 담당자가 알아야 한다");
  assert.equal(후보.find((c) => c.회원번호 === "M002").전화번호, "", "발송 대상(전화번호)에서는 빠진다");
  assert.match(후보.find((c) => c.회원번호 === "M002").번호오류, /0 이 빠진 듯/);
});

/* ── #4 회원번호 정규화 ─────────────────────────────────────────────────── */

test("A-4 명부맵 — 순수 숫자는 0 을 떼고도 맞추고, 접두어형은 글자 그대로만, 겹치면 맞추지 않는다", () => {
  const m = new 명부맵();
  m.set("1", { 이름: "가" });
  m.set("2026001", { 이름: "나" });
  m.set("M001", { 이름: "다" });

  assert.equal(m.get("1").이름, "가", "글자 그대로");
  assert.equal(m.get("000001").이름, "가", "서버 0패딩 → 명부 '1'");
  assert.deepEqual(m.찾기("000001"), { 항목: { 이름: "가" }, 명부번호: "1", 보정: true, 중복: false });
  assert.equal(m.찾기("1").보정, false, "정확히 같은 글자면 보정이 아니다");
  assert.equal(m.get("02026001").이름, "나");
  assert.equal(m.get("M1"), undefined, "접두어형은 정규화하지 않는다");
  assert.equal(m.get("001").이름, "가", "'001' 은 'M001'(다) 이 아니라 순수 숫자 '1'(가) 에 맞는다");
  assert.equal(new 명부맵().set("M001", { 이름: "다" }).get("001"), undefined, "'M001' 만 있으면 '001' 은 맞지 않는다");
  assert.equal(m.has("000001"), true);
  assert.equal(m.has("9"), false);

  /* 두 명이 같은 정규화 값 — '1' 과 '000001' 이 명부에 따로 있으면 남의 안내가 갈 수 있다. 맞추지 않는다. */
  m.set("000001", { 이름: "라" });
  assert.equal(m.get("1").이름, "가", "글자 그대로 있는 것은 그대로");
  assert.equal(m.get("000001").이름, "라");
  assert.deepEqual(m.찾기("01"), { 보정: false, 중복: true }, "둘 중 어느 쪽도 아닌 표기는 중복으로 거절");
  assert.equal(m.get("01"), undefined);
});

test("A-4 동기화 — 서버 '000001' 이 엑셀에서 '1' 로 바뀐 명부와 맞고, 상태에 '명부 번호 형식 보정' 이 남는다", async (t) => {
  /* 엑셀 CSV(UTF-8) 재저장 결과 흉내 : BOM + CRLF, 000001→1, 01012345678→1012345678 (가짜 번호) */
  const { 기록, conf, dir, 끝 } = await 판깔기(
    "﻿회원번호,이름,전화번호,수신거부\r\n" +
    "1,가나다,01000000001,\r\n" +
    "2026001,라마바,1023456789,\r\n" +
    "7,사아자,01000000007,\r\n" +
    "0007,차카타,01000000008,\r\n");         /* '7' 과 겹친다 → 중복 */
  t.after(끝);

  기록.응답 = [[
    행({ 회원번호: "000001" }),                 /* 서버 0패딩 → 명부 '1' */
    행({ 회원번호: "2026001" }),                /* 글자 그대로 · 번호는 0 이 빠져 있다 */
    행({ 회원번호: "0000007" }),                /* '7' 과 '0007' 둘 다 걸림 → 중복 */
  ]];
  const r = await 동기화(conf);

  const 가 = r.후보.find((c) => c.회원번호 === "000001");
  assert.equal(가.이름, "가나다", "'(명부에 없음)' 이 아니라 실명이 붙는다");
  assert.equal(가.전화번호, "01000000001", "문자가 조용히 빠지지 않는다");
  assert.deepEqual(r.명부보정, [{ 서버: "000001", 명부: "1" }]);
  assert.ok(r.명부경고.some((s) => s.startsWith("명부 번호 형식 보정 1건")), r.명부경고);

  const 라 = r.후보.find((c) => c.회원번호 === "2026001");
  assert.equal(라.이름, "라마바");
  assert.equal(라.전화번호, "", "1023456789 는 발송 대상에서 빠진다");
  assert.deepEqual(r.번호오류.map((e) => e.회원번호), ["2026001"]);
  assert.ok(r.명부경고.some((s) => /^번호오류 1명\(예: 1023456789 — 앞자리 0 이 빠진 듯/.test(s)), r.명부경고);

  const 중 = r.후보.find((c) => c.회원번호 === "0000007");
  assert.equal(중.이름, "(명부 번호 중복)", "겹치는 번호는 맞추지 않고 중복으로 보인다");
  assert.equal(중.전화번호, "");
  assert.deepEqual(r.명부중복, ["0000007"]);
  assert.ok(r.미상.includes("0000007"), "중복도 미해결이므로 미상에 남는다");

  /* 기억 파일과 발송후보 CSV 에도 남는다 — 화면이 죽어도 담당자가 파일에서 볼 수 있다. */
  const st = JSON.parse(await fs.readFile(path.join(dir, ".동기화상태.json"), "utf8"));
  assert.equal(st.명부경고.length, 3);
  const 후보CSV = await 읽기(path.join(dir, "문자_발송후보.csv"));
  assert.equal(후보CSV.find((c) => c.회원번호 === "2026001").전화번호있음, "번호오류");
  assert.equal(후보CSV.find((c) => c.회원번호 === "000001").전화번호있음, "예");

  /* 모의발송 — 틀린 번호는 to 에 실리지 않는다(실발송 없음). */
  const 대상 = r.후보.filter((c) => c.전화번호).map((c) => ({ to: c.전화번호, 회원번호: c.회원번호, 이름: c.이름,
                                                            수업명: c.수업명, 날짜: c.날짜, content: "시험" }));
  assert.deepEqual(대상.map((d) => d.to), ["01000000001"]);
  const s = await 발송(conf, 대상, "자동");
  assert.equal(s.결과, "모의");
  assert.equal(s.보낸수, 1);
});

test("A-4 동기화 — 명부가 멀쩡하면(보정·오류 없음) 경고가 하나도 없다", async (t) => {
  const { 기록, conf, 끝 } = await 판깔기("회원번호,이름,전화번호,수신거부\nM001,가나다,01000000001,\n");
  t.after(끝);
  기록.응답 = [[행()]];
  const r = await 동기화(conf);
  assert.deepEqual(r.명부경고, []);
  assert.deepEqual(r.번호오류, []);
  assert.deepEqual(r.명부보정, []);
  assert.deepEqual(r.명부중복, []);
});

/* ── #10 CRLF ────────────────────────────────────────────────────────────── */

test("A-10 쓰기·덧붙이기·병합쓰기 는 CRLF 로 쓰고, 읽기 는 LF·CRLF·혼합을 모두 같은 줄로 읽는다", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tc-crlf-"));
  const cols = ["a", "b"];
  const 검사 = async (f) => {
    const s = await fs.readFile(path.join(dir, f), "utf8");
    const crlf = (s.match(/\r\n/g) || []).length, lf = (s.match(/\n/g) || []).length;
    assert.equal(crlf, lf, `${f}: 모든 줄끝이 CRLF 여야 한다(CRLF ${crlf} / LF ${lf})`);
    assert.ok(crlf > 0);
    assert.ok(s.startsWith("﻿"), `${f}: BOM 은 그대로`);
  };

  await 쓰기(path.join(dir, "w.csv"), cols, [{ a: "1", b: "x" }, { a: "2", b: "y" }]);
  await 검사("w.csv");
  /* 칸 안의 줄바꿈은 인용 안에 LF 그대로 남는다(줄끝이 아니다) — 되읽으면 원문이 나와야 한다. */
  await 쓰기(path.join(dir, "q.csv"), cols, [{ a: "1", b: "줄\n바꿈" }]);
  const q = await 읽기(path.join(dir, "q.csv"));
  assert.equal(q[0].b, "줄\n바꿈", "칸 안의 줄바꿈은 인용돼 살아 있다");
  assert.match(await fs.readFile(path.join(dir, "q.csv"), "utf8"), /^\ufeffa,b\r\n1,"줄\n바꿈"\r\n$/);

  await 덧붙이기(path.join(dir, "a.csv"), cols, [{ a: "1", b: "x" }]);
  await 덧붙이기(path.join(dir, "a.csv"), cols, [{ a: "2", b: "y" }]);
  await 검사("a.csv");
  assert.equal((await 읽기(path.join(dir, "a.csv"))).length, 2);

  await 병합쓰기(path.join(dir, "m.csv"), cols, [{ a: "1", b: "x" }], (r) => r.a);
  await 병합쓰기(path.join(dir, "m.csv"), cols, [{ a: "1", b: "z" }, { a: "2", b: "y" }], (r) => r.a);
  await 검사("m.csv");
  assert.deepEqual(await 읽기(path.join(dir, "m.csv")), [{ a: "1", b: "z" }, { a: "2", b: "y" }]);

  /* 예전 프로그램이 LF 로 남긴 발송이력 뒤에 이번 판이 CRLF 로 덧붙인 모양 — 한 파일에 두 줄끝. */
  await fs.writeFile(path.join(dir, "mixed.csv"), "﻿a,b\n1,x\n2,y\n", "utf8");
  await 덧붙이기(path.join(dir, "mixed.csv"), cols, [{ a: "3", b: "z" }]);
  assert.deepEqual(await 읽기(path.join(dir, "mixed.csv")), [{ a: "1", b: "x" }, { a: "2", b: "y" }, { a: "3", b: "z" }]);
  assert.deepEqual(await 읽기(path.join(dir, "mixed.csv")).then((r) => Object.keys(r[0])), ["a", "b"], "머리글에 BOM·CR 잔재 없음");
});

/* ── #16 ISO 시각 ────────────────────────────────────────────────────────── */

test("A-16 KST시각 은 ISO 8601 + +09:00 이고, 발송이력 시각 칸에 그대로 적힌다", async (t) => {
  assert.equal(KST시각(new Date("2026-09-03T23:31:12.345Z")), "2026-09-04T08:31:12+09:00");
  assert.match(KST시각(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+09:00$/);

  const { conf, dir, 끝 } = await 판깔기("회원번호,이름,전화번호,수신거부\nM001,가나다,01000000001,\n");
  t.after(끝);
  await 발송(conf, [{ to: "01000000001", 회원번호: "M001", 이름: "가나다", 수업명: "노래교실", 날짜: 오늘(), content: "시험" }], "직접");
  const 이력 = await 읽기(path.join(dir, "문자_발송이력.csv"));
  assert.equal(이력.length, 1);
  assert.match(이력[0].시각, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+09:00$/, 이력[0].시각);
  assert.ok(!Number.isNaN(Date.parse(이력[0].시각)), "표준 파서가 읽는 값이어야 한다");
  assert.equal(이력[0].결과, "모의", "실발송은 없다");
});
