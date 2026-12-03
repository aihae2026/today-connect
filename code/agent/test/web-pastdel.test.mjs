/* 담당자 PC 화면(web/index.html) — 지난 날짜 출결 삭제 확인 카드 (2026-10-13 PM 결정)
 *   · 대기가 있으면 "지난 날짜 출결 N건이 서버에서 삭제되었습니다. 정말 삭제하시겠습니까?" 와 [삭제] [나중에]
 *   · 펼치면 날짜·수업명·회원번호·이름이 보인다
 *   · [삭제] 는 보여 준 키들을 실어 /api/past-deletes/confirm 으로 · [나중에] 는 /later 로
 *   · 미룬 뒤 새 줄이 없으면 카드 대신 한 줄 안내 + [다시 보기]
 * 실행 : agent/ 에서 node --test test/web-pastdel.test.mjs */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../../backend-base/package.json"));
const { JSDOM } = require("jsdom");
const html = fs.readFileSync(path.join(here, "../web/index.html"), "utf8");

const 상태 = (extra) => ({
  ok: true, 준비됨: true, 기관: "시험기관", 폴더: "/x", 마지막동기화: new Date().toISOString(), 출결건수: 2,
  명부에없음: [], 오류: null, 개입오류: null, 메모상한: 200, 자동: null, 옛자격: [], 클라우드폴더: null,
  문자: { 사용: false, 모의발송: true, 발송금지중: false, 발송금지시간: { 시작: 18, 끝: 9 }, 기본문구: "", 연결됨: false,
          자동발송: { 사용: false, 로컬정지: false, 지연분: 90, 하루최대: 50, 발송금지시작: 21, 발송금지끝: 8 } },
  후보: [], 명단: [], 명단누적: true,
  삭제대기: [
    { 키: "k1", 날짜: "2026-10-08", 수업명: "노래교실", 회원번호: "M001", 이름: "가나다", 상태: "결석", 등록: "2026-10-13T01:00:00.000Z" },
    { 키: "k2", 날짜: "2026-10-08", 수업명: "노래교실", 회원번호: "M002", 이름: "라마바", 상태: "출석", 등록: "2026-10-13T01:00:00.000Z" },
  ],
  삭제대기미룸: null, ...extra,
});

function 열기(st) {
  const 요청 = [];
  let 현재 = st;
  const dom = new JSDOM(html, { runScripts: "dangerously", url: "http://127.0.0.1:8788/", pretendToBeVisual: true,
    beforeParse(w) {
      w.fetch = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        요청.push({ url: String(url), method: init.method || "GET", body });
        let j = { ok: true };
        if (String(url) === "/api/state") j = 현재;
        if (String(url) === "/api/connection") j = { ok: true, 이름: "", 주소: "", 폴더: "", 코드: "x", 폴더선택가능: false };
        if (String(url).includes("/api/past-deletes/confirm")) { j = { ok: true, 지운수: body.키들.length, 남은대기: 0 }; 현재 = { ...현재, 삭제대기: [] }; }
        if (String(url).includes("/api/past-deletes/later")) { 현재 = { ...현재, 삭제대기미룸: "2026-10-13T02:00:00.000Z" }; }
        return { ok: true, status: 200, json: async () => j };
      };
      w.alert = () => {}; w.confirm = () => true;
    } });
  return { dom, d: dom.window.document, 요청 };
}
const 쉬기 = (ms = 60) => new Promise((r) => setTimeout(r, ms));

test("대기가 있으면 확인 카드 · 문구 · 목록 · [삭제] 는 보여 준 키들을 싣는다", async (t) => {
  const { dom, d, 요청 } = 열기(상태());
  t.after(() => dom.window.close());   /* 실패해도 창을 닫는다 — 안 닫으면 시험 프로세스가 끝나지 않는다 */
  await 쉬기();
  const card = d.getElementById("pastDel");
  assert.equal(card.hidden, false, "★ 카드가 보인다");
  assert.equal(d.getElementById("pastDelMsg").textContent, "서버에서 지워진 지난 날짜 출결 2건이 이 PC의 출결_실명.csv 에 남아 있습니다. 이 PC에서도 정말 삭제하시겠습니까?");
  const 줄 = [...d.querySelectorAll("#pastDelRows tr")].map((tr) => tr.textContent);
  assert.deepEqual(줄, ["2026-10-08노래교실M001가나다결석", "2026-10-08노래교실M002라마바출석"], "펼치면 날짜·수업명·회원번호·이름");
  assert.equal(d.getElementById("pastDelYes").textContent, "이 PC에서 삭제");
  assert.equal(d.getElementById("pastDelLater").textContent, "나중에");
  d.getElementById("pastDelYes").click();
  await 쉬기();
  const c = 요청.find((r) => r.url.includes("/api/past-deletes/confirm"));
  assert.deepEqual(c?.body, { 키들: ["k1", "k2"] }, "★ [삭제] 는 보여 준 키들을 싣는다");
  assert.equal(d.getElementById("pastDel").hidden, true, "지운 뒤에는 카드가 사라진다");
});

test("[나중에] — 지우지 않고 미룬다 · 그 뒤에는 한 줄 안내와 [다시 보기]", async (t) => {
  const { dom, d, 요청 } = 열기(상태());
  t.after(() => dom.window.close());
  await 쉬기();
  d.getElementById("pastDelLater").click();
  await 쉬기();
  assert.ok(요청.some((r) => r.url.includes("/api/past-deletes/later")));
  assert.ok(!요청.some((r) => r.url.includes("/confirm")), "★ [나중에] 는 삭제 요청을 보내지 않는다");
  assert.equal(d.getElementById("pastDel").hidden, true);
  const 안내 = d.getElementById("pastDelLaterNote");
  assert.equal(안내.hidden, false);
  assert.match(안내.textContent, /서버에서 지워졌지만 이 PC의 출결_실명\.csv 에 남겨 둔 지난 날짜 출결이 2건/);
  d.getElementById("pastDelShow").click();
  assert.equal(d.getElementById("pastDel").hidden, false, "[다시 보기] 로 다시 열린다");
});

test("미룬 뒤에 새로 올라온 줄이 있으면 다시 묻는다 · 대기가 없으면 아무것도 안 보인다", async (t) => {
  const a = 열기(상태({ 삭제대기미룸: "2026-10-13T00:30:00.000Z" }));   /* 등록(01:00)이 미룬 뒤 */
  t.after(() => a.dom.window.close());
  await 쉬기();
  assert.equal(a.d.getElementById("pastDel").hidden, false);
  const b = 열기(상태({ 삭제대기: [] }));
  t.after(() => b.dom.window.close());
  await 쉬기();
  assert.equal(b.d.getElementById("pastDel").hidden, true);
  assert.equal(b.d.getElementById("pastDelLaterNote").hidden, true);
});
