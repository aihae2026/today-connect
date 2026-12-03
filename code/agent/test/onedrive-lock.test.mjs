/* 자료 폴더가 OneDrive 안에 있을 때의 일시 잠금(EPERM·EBUSY·EACCES) 재발 방지 시험 (2026-10-30, W14 현장 재설치 준비)
 *
 *  - store.잠김재시도: 잠김 오류는 물러섰다 다시, 그 밖의 오류는 바로 던진다.
 *  - store.쓰기(문자_발송후보.csv): 임시 파일 + 바꿔치기 — 잠깐 잠겨도 성공, 계속 잠기면 원래 파일은 그대로·.tmp 없음.
 *  - store.덧붙이기: 열기에서 잠기면 다시 시도하고 줄은 한 번만 붙는다.
 *  - state.읽기(.동기화상태.json): 없으면 기본값 / 잠깐 잠기면 다시 읽음 / 계속 잠기면 **던진다**(빈 기억으로 덮어쓰지 않음) /
 *    깨졌으면 .손상-* 로 치우고 기본값.
 *  - send.발송: 이력 CSV 를 못 적어도 '보낸 기억'은 남기고 이력은 문자_발송이력-보류.csv 에 남는다.
 *  ★ 실제 문자는 나가지 않는다 — 가짜 서버(127.0.0.1)가 응답만 만든다. 번호는 존재하지 않는 대역이다.
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { 잠김재시도, 쓰기, 덧붙이기, 읽기 as csv읽기 } from "../src/store.mjs";
import * as state from "../src/state.mjs";
import { 발송 } from "../src/send.mjs";

const 잠김 = (code) => Object.assign(new Error(`${code}: resource busy or locked (sim)`), { code });
const 임시 = () => fs.mkdtemp(path.join(os.tmpdir(), "tc-onedrive-"));

test("잠김재시도 — EPERM·EBUSY·EACCES 는 다시 시도해 성공, ENOENT 등은 바로 던지고, 끝까지 잠기면 원래 오류", async () => {
  for (const code of ["EPERM", "EBUSY", "EACCES"]) {
    let n = 0;
    const r = await 잠김재시도(async () => { if (++n < 3) throw 잠김(code); return "ok"; }, [1, 1, 1]);
    assert.equal(r, "ok"); assert.equal(n, 3, code);
  }
  let n = 0;
  await assert.rejects(잠김재시도(async () => { n++; throw 잠김("ENOENT"); }, [1, 1]), (e) => e.code === "ENOENT");
  assert.equal(n, 1, "잠김이 아닌 오류는 다시 시도하지 않는다");
  n = 0;
  await assert.rejects(잠김재시도(async () => { n++; throw 잠김("EBUSY"); }, [1, 1]), (e) => e.code === "EBUSY");
  assert.equal(n, 3, "기다림 2번 → 시도 3번");
});

test("쓰기(문자_발송후보.csv) — 임시 파일 + 바꿔치기: 잠깐 잠겨도 성공하고 .tmp 가 남지 않는다", async (t) => {
  const dir = await 임시(); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const f = path.join(dir, "문자_발송후보.csv");
  await 쓰기(f, ["날짜", "이름"], [{ 날짜: "2026-10-30", 이름: "옛줄" }]);
  const 진짜rename = fs.rename;
  let n = 0;
  const m = mock.method(fs, "rename", async (a, b) => { if (path.basename(b) === "문자_발송후보.csv" && ++n <= 2) throw 잠김("EBUSY"); return 진짜rename(a, b); });
  t.after(() => m.mock.restore());
  await 쓰기(f, ["날짜", "이름"], [{ 날짜: "2026-10-30", 이름: "새줄" }]);
  m.mock.restore();
  assert.equal(n, 3, "두 번 잠긴 뒤 세 번째에 바꿔치기");
  const rows = await csv읽기(f);
  assert.deepEqual(rows.map((r) => r.이름), ["새줄"]);
  assert.deepEqual((await fs.readdir(dir)).filter((x) => x.endsWith(".tmp")), []);
});

test("쓰기 — 바꿔치기가 끝내 잠기면 오류를 던지되 원래 파일은 그대로, .tmp 는 치운다(반쯤 쓴 파일이 OneDrive 로 올라가지 않음)", async (t) => {
  const dir = await 임시(); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const f = path.join(dir, "문자_발송후보.csv");
  await 쓰기(f, ["날짜", "이름"], [{ 날짜: "2026-10-30", 이름: "옛줄" }]);
  const m = mock.method(fs, "rename", async () => { throw 잠김("EPERM"); });
  t.after(() => m.mock.restore());
  await assert.rejects(쓰기(f, ["날짜", "이름"], [{ 날짜: "2026-10-30", 이름: "새줄" }]), (e) => e.code === "EPERM");
  m.mock.restore();
  assert.deepEqual((await csv읽기(f)).map((r) => r.이름), ["옛줄"]);
  assert.deepEqual((await fs.readdir(dir)).filter((x) => x.endsWith(".tmp")), []);
});

test("덧붙이기 — 열기에서 잠기면 다시 시도하고, 줄은 한 번만 붙는다", async (t) => {
  const dir = await 임시(); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const f = path.join(dir, "연락메모.csv");
  await 덧붙이기(f, ["메모"], [{ 메모: "첫째" }]);
  const 진짜writeFile = fs.writeFile;
  let n = 0;
  const m = mock.method(fs, "writeFile", async (p, d, o) => { if (o?.flag === "a" && ++n === 1) throw 잠김("EBUSY"); return 진짜writeFile(p, d, o); });
  t.after(() => m.mock.restore());
  await 덧붙이기(f, ["메모"], [{ 메모: "둘째" }]);
  m.mock.restore();
  assert.deepEqual((await csv읽기(f)).map((r) => r.메모), ["첫째", "둘째"]);
});

test(".동기화상태.json 읽기 — 없으면 기본값, 잠깐 잠기면 다시 읽어 실제 값", async (t) => {
  const dir = await 임시(); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const conf = { 폴더: { 경로: dir } };
  assert.deepEqual((await state.읽기(conf)).보낸것, {});
  await state.쓰기(conf, { 커서: "c1", 보낸것: { "2026-10-30|노래교실|M001": "2026-10-30T01:00:00Z" } });
  const 진짜readFile = fs.readFile;
  let n = 0;
  const m = mock.method(fs, "readFile", async (p, o) => { if (String(p).endsWith(".동기화상태.json") && ++n <= 2) throw 잠김("EBUSY"); return 진짜readFile(p, o); });
  t.after(() => m.mock.restore());
  const st = await state.읽기(conf);
  m.mock.restore();
  assert.equal(st.커서, "c1");
  assert.ok(st.보낸것["2026-10-30|노래교실|M001"], "보낸 기억이 살아 있다");
});

test(".동기화상태.json 읽기 — 끝내 잠겨 있으면 빈 기억을 돌려주지 않고 던진다(다음 쓰기가 보낸 기록을 지우지 않게)", async (t) => {
  const dir = await 임시(); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const conf = { 폴더: { 경로: dir } };
  await state.쓰기(conf, { 커서: "c1", 보낸것: { k: "2026-10-30T01:00:00Z" } });
  const 진짜readFile = fs.readFile;
  const m = mock.method(fs, "readFile", async (p, o) => { if (String(p).endsWith(".동기화상태.json")) throw 잠김("EPERM"); return 진짜readFile(p, o); });
  t.after(() => m.mock.restore());
  await assert.rejects(state.읽기(conf), (e) => e.code === "EPERM");
  m.mock.restore();
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, ".동기화상태.json"), "utf8")).보낸것.k, "2026-10-30T01:00:00Z", "파일은 그대로");
});

test(".동기화상태.json 읽기 — 깨진 내용(빈 파일·JSON 오류)은 .손상-* 로 치우고 기본값", async (t) => {
  const dir = await 임시(); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const conf = { 폴더: { 경로: dir } };
  for (const 내용 of ["", "{\"커서\": \"c1\", ", "[1,2]"]) {
    await fs.writeFile(path.join(dir, ".동기화상태.json"), 내용);
    const st = await state.읽기(conf);
    assert.equal(st.커서, null); assert.deepEqual(st.보낸것, {});
    await assert.rejects(fs.access(path.join(dir, ".동기화상태.json")), "원래 이름에는 남지 않는다");
  }
  assert.equal((await fs.readdir(dir)).filter((x) => x.startsWith(".동기화상태.json.손상-")).length >= 1, true);
});

test("발송 — 이력 CSV 를 못 적어도(잠김·열어 둠) 보낸 기억은 남고, 이력은 문자_발송이력-보류.csv 에 남는다", async (t) => {
  const srv = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => { body += c; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url.startsWith("/api/sms/send-auto") || req.url.startsWith("/api/sms/send")) {
        const n = (JSON.parse(body).messages || []).length;
        return res.end(JSON.stringify({ ok: true, 보낸수: n, 실패수: 0, 발송확인불가: 0, 제외: [], requestId: "r1" }));
      }
      res.statusCode = 404; res.end("{}");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { srv.close(r); srv.closeAllConnections(); }));
  const dir = await 임시(); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  /* 이력 파일 자리에 폴더를 두어 덧붙이기가 계속 실패하게 한다(엑셀이 오래 열어 둔 것과 같은 결과). */
  await fs.mkdir(path.join(dir, "문자_발송이력.csv"));
  const conf = {
    기관: { 이름: "시험기관", 서버: `http://127.0.0.1:${srv.address().port}`, 동기화키: "tcsync_test" },
    폴더: { 경로: dir, 회원명부: "회원명부.csv" },
    문자: { 사용: true, 모의발송: false, 기본문구: "[{기관}] {이름} 님", 발송금지시간: { 시작: 0, 끝: 0 } },
  };
  const 오늘 = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const 대상 = [{ 날짜: 오늘, 수업명: "노래교실", 수업ID: "c1", 회원번호: "M001", 이름: "가나다", to: "01000000001", content: "[시험기관] 가나다 님" }];
  const 경고 = mock.method(console, "warn", () => {});
  t.after(() => 경고.mock.restore());
  const r = await 발송(conf, 대상, "자동");
  경고.mock.restore();
  assert.equal(r.보낸수, 1, JSON.stringify(r));
  const st = await state.읽기(conf);
  assert.ok(st.보낸것[`${오늘}|노래교실|M001`], "보낸 기억이 남아 다음 점검에서 다시 보내지 않는다");
  const 보류 = await csv읽기(path.join(dir, "문자_발송이력-보류.csv"));
  assert.equal(보류.length, 1); assert.equal(보류[0].회원번호, "M001");
});

test("W14 현장 흐름 — 새로 설치(기본 자료 폴더) → 연결 화면에서 OneDrive 안 빈 폴더로 연결 → 회원명부 복원 → 동기화 쓰기", async (t) => {
  const { 설정불러오기, 연결저장 } = await import("../src/workspace.mjs");
  const { 회원명부, 병합쓰기, 클라우드동기화폴더 } = await import("../src/store.mjs");
  const root = await 임시(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "프로그램", "config.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  /* 설치.bat(install.ps1)이 만든 상태: 기본 자료 폴더 + 빈 명부 양식, 동기화 키·서버 없음 */
  const conf = await 설정불러오기(file);
  conf.폴더.경로 = path.join(root, "오늘의연결", "자료");
  await fs.mkdir(conf.폴더.경로, { recursive: true });
  await fs.writeFile(path.join(conf.폴더.경로, "회원명부.csv"), "﻿회원번호,이름,전화번호,수신거부\r\n");
  const 원드라이브 = path.join(root, "Users", "홍 길동", "OneDrive - 시험복지관");
  const 새자료 = path.join(원드라이브, "오늘의연결-자료");
  const verify = async () => ({ slug: "inst-a" });
  const 입력 = { 주소: "https://institution.example/inst-a", 서버: "https://api.institution.example", 동기화키: "tcsync_newkey", 폴더: 새자료 };
  /* 비어 있지 않은 OneDrive 폴더는 거절(다른 파일과 섞지 않는다) */
  await fs.mkdir(새자료, { recursive: true }); await fs.writeFile(path.join(새자료, "남의파일.docx"), "x");
  await assert.rejects(연결저장(conf, 입력, { verify, file }), /빈 폴더/);
  await fs.rm(path.join(새자료, "남의파일.docx"));
  /* 빈 폴더면 연결 — 기본 자료 폴더의 양식이 복사되고 설정에 새 경로가 남는다 */
  const r = await 연결저장(conf, 입력, { verify, file });
  assert.equal(r.폴더, 새자료);
  const 저장됨 = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(저장됨.폴더.경로, 새자료); assert.equal(저장됨.기관.서버, "https://api.institution.example");
  assert.deepEqual(클라우드동기화폴더(새자료), { 이름: "OneDrive", 업무용: true, 기관: "시험복지관" });
  /* 백업 ZIP 의 회원명부.csv 로 덮어쓰기(복원) → 프로그램이 읽는다 */
  await fs.writeFile(path.join(새자료, "회원명부.csv"), "﻿회원번호,이름,전화번호,수신거부\r\nM001,가나다,01000000001,\r\n");
  const 명부 = await 회원명부(conf);
  assert.equal(명부.get("M001")?.전화번호, "01000000001");
  /* 동기화가 쓰는 파일들 — 잠깐 잠겨도 끝까지 써진다 */
  const 진짜rename = fs.rename; let n = 0;
  const m = mock.method(fs, "rename", async (a, b) => { if (++n === 1) throw 잠김("EBUSY"); return 진짜rename(a, b); });
  t.after(() => m.mock.restore());
  await 병합쓰기(path.join(새자료, "출결_실명.csv"), ["날짜", "회원번호"], [{ 날짜: "2026-10-30", 회원번호: "M001" }], (x) => x.날짜 + x.회원번호);
  await state.쓰기(conf, { 커서: "c1" });
  m.mock.restore();
  assert.equal((await state.읽기(conf)).커서, "c1");
  assert.deepEqual((await fs.readdir(새자료)).filter((x) => x.endsWith(".tmp")), []);
});
