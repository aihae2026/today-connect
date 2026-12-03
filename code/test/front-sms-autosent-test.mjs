/*
 * 결석자 문자 발송 ↔ 자동발송 기록 (2026-10-29 · w12-front) — 화면 쪽 R1 보완
 *
 *   서버(/api/sms/send)는 자동발송 기록이 있는 결석 건을 기본으로 건너뛰고(코드 AUTO_SENT), resendAuto:true 일 때만
 *   보내며, 같은 번호·문구는 한 번만 보내고(DUP_IN_REQUEST), 불명확하면 502 + 발송확인불가:n, 확정 거절이면 502 + 실패수:n 을 준다.
 *   화면이 그 응답을 제대로 읽는지 고정한다.
 *
 *   1. 요청 본문에 수업ID 가 실린다
 *   2. 200 의 제외 목록 — 제외된 행은 [이미 보냄] 이 아니다 · AUTO_SENT 는 "자동발송됨" · DUP 등은 사람 말
 *   3. 의도적 재발송 — [자동발송된 n명에게 다시 보내기] · 확인창 거절 = 요청 0 · 승인 = resendAuto:true + 그 건만
 *   4. 502 — 발송확인불가 n → "확인 불가 · 다시 보내지 마세요" + [발송 확인 불가] 표시 /
 *            실패수 n → "확정 실패 · 다시 보내도 됨" + 표시 없음
 *   5. GET /api/sms/auto-sent — 표식 · 기본 선택·[전부 선택]에서 제외 · 라우트 실패 시 예전처럼(표식 없음·전원 기본 선택)
 *   6. 자동발송 장치 카드 — PC 가 보고한 미발송 건수 "오늘 미발송 N건 · 어제 M건 · 확인불가 K건" + 직접 연락 안내 · 값 없으면 숨김
 *
 * 실행: node test/front-sms-autosent-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../backend-base/package.json"));
const { JSDOM, VirtualConsole } = require("jsdom");
const ROOT = path.resolve(here, "..");
const html = fs.readFileSync(path.join(ROOT, "deploy/index.html"), "utf8")
  .replace(/<script src="https:\/\/[^"]+"[^>]*><\/script>/g, "");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => { if (cond) { pass++; console.log("  ✓ " + label); } else { fail++; console.log("  ✗ " + label + (detail ? "  → " + String(detail).slice(0, 400) : "")); } };
const section = (t) => console.log("\n▌" + t);
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

const D = "2026-10-28";
const BRIDGE = `
<script>
window.smsT = {
  setup(phones){
    SERVER.on = true; SERVER.token = "tok";
    ME = { email: "adm@sample-test.or.kr", institution: { name: "테스트기관", domain: "sample-test.or.kr" } };
    SESSION = { kind: "staff", role: "adm", name: "관리자", email: "adm@sample-test.or.kr" };
    SMS_CFG = { configured: true, fromTail: "4567" };
    CLASSES = [
      { id: "c1", name: "노래교실", _iso: ["${D}"], rows: [
        { memberNo: "M1", name: "가나", hist: ["결석"] },
        { memberNo: "M2", name: "다라", hist: ["결석"] },
        { memberNo: "M3", name: "마바", hist: ["결석"] } ] },
      { id: "c2", name: "서예교실", _iso: ["${D}"], rows: [
        { memberNo: "M1", name: "가나", hist: ["결석"] } ] },
    ];
    PHONES = phones; PHONE_NORM = null;
    SENT = {}; UNSURE = {}; ABS_PICK = null; ABS_PICK_DATE = null; AUTO_SENT = {}; AUTO_SENT_DATE = null;
    ABS_SKIP = {}; ABS_RESEND = null; ABS_SENDING = false;
    document.getElementById("absTpl").value = "{이름} 님, {날짜} {수업} 결석 안내";
    renderAbs();
    document.getElementById("absDate").value = "${D}";
    renderAbs();
  },
  render(){ renderAbs(); },
  setAuto(st){ POLICY = { ...POLICY_DEFAULT, auto_on: 1 }; AUTO_ST = st; renderAuto(); },
  pick(){ return ABS_PICK ? [...ABS_PICK].sort() : null; },
  sent(){ return Object.keys(SENT).sort(); },
  unsure(){ return Object.keys(UNSURE).sort(); },
  auto(){ return Object.keys(AUTO_SENT).sort(); },
  resend(){ return ABS_RESEND ? ABS_RESEND.rows.map(r => r.key) : null; },
};
</script>`;

function open() {
  const errors = [], confirms = [], reqs = [];
  const st = { autoSent: () => ({ status: 200, body: { ok: true, items: [] } }), send: () => ({ status: 200, body: { ok: true, 보낸수: 0, 실패수: 0, 발송확인불가: 0, 제외: [], requestId: "r-1" } }), confirm: true };
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => errors.push(String((e && e.message) || e)));
  const dom = new JSDOM(html + BRIDGE, {
    url: "https://app.example.org/sample", runScripts: "dangerously", pretendToBeVisual: true, virtualConsole,
    beforeParse(w) {
      IMPL.win(w);
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      w.scrollTo = () => {};
      w.alert = () => {};
      w.confirm = (m) => { confirms.push(String(m)); return st.confirm; };
      w.fetch = async (url, opts = {}) => {
        const u = String(url);
        const req = { url: u, method: opts.method || "GET", body: typeof opts.body === "string" ? JSON.parse(opts.body) : null };
        if (u.includes("/api/public/")) return new Promise(() => {});
        let r;
        if (u.includes("/api/sms/auto-sent")) { reqs.push(req); r = st.autoSent(req); }
        else if (u.includes("/api/sms/send")) { reqs.push(req); r = st.send(req); }
        else if (u.includes("/api/sms/config")) r = { status: 200, body: { ok: true, configured: true, fromTail: "4567" } };
        else return new Promise(() => {});
        if (r.reject) throw new Error(r.reject);
        return { ok: r.status < 400, status: r.status, json: async () => r.body, headers: { get: () => null } };
      };
    },
  });
  const w = dom.window;
  const $ = (id) => w.document.getElementById(id);
  return { w, T: w.smsT, $, st, reqs, confirms, errors,
    sends: () => reqs.filter((r) => r.url.includes("/api/sms/send")),
    gets: () => reqs.filter((r) => r.url.includes("/api/sms/auto-sent")) };
}
const PH = { M1: "01011112222", M2: "01033334444", M3: "01055556666" };
const K = (cls, m) => `${D}|${cls}|${m}`;

section("1. 요청 본문에 수업ID");
{
  const h = open();
  h.T.setup(PH); await tick();
  h.$("absSend").click(); await tick();
  const b = h.sends()[0]?.body;
  ok("발송 요청 1건", h.sends().length === 1, JSON.stringify(h.reqs));
  ok("★ 각 항목에 수업ID(c1/c2)가 실린다", !!b && b.messages.length === 4 && b.messages.every((m) => m.수업ID === "c1" || m.수업ID === "c2")
     && b.messages.filter((m) => m.회원번호 === "M1").map((m) => m.수업ID).sort().join(",") === "c1,c2", JSON.stringify(b));
  ok("기본 발송엔 resendAuto 가 없다", b && !("resendAuto" in b));
}

section("2. 200 의 제외 목록");
{
  const h = open();
  h.T.setup(PH); await tick();
  h.st.send = () => ({ status: 200, body: { ok: true, 보낸수: 2, 실패수: 0, 발송확인불가: 0, requestId: "r-2", 제외: [
    { 회원번호: "M3", 사유: "요청 안 중복(같은 번호·같은 문구)", 코드: "DUP_IN_REQUEST" },
    { 회원번호: "M2", 수업ID: "c1", 날짜: D, 사유: "자동발송됨 — …", 코드: "AUTO_SENT" } ] } });
  h.$("absSend").click(); await tick();
  const sent = h.T.sent();
  ok("★ 보낸 행만 [이미 보냄] — M1(c1·c2)", sent.join(",") === [K("c1", "M1"), K("c2", "M1")].sort().join(","), sent.join(","));
  ok("★ 제외된 M2·M3 은 SENT 아님", !sent.includes(K("c1", "M2")) && !sent.includes(K("c1", "M3")));
  const list = h.$("absList").innerHTML;
  ok("★ AUTO_SENT 행에 '자동발송됨' 표식", /data-auto-sent/.test(list) && /자동발송됨/.test(list), list.slice(0, 300));
  ok("★ DUP 행은 사람 말 '같은 번호·같은 문구가 이번 발송에 이미 있어'", /같은 번호·같은 문구가 이번 발송에 이미 있어/.test(list));
  const res = h.$("absResult").textContent;
  ok("결과 카드 — 제외 2명 · 이름별 사유", /제외 2명/.test(res) && /다라/.test(res) && /마바/.test(res), res.slice(0, 400));
  ok("결과 카드 — '2명에게 [이미 보냄]' 수 = 보낸 행 수", /보낸 2명은 목록에/.test(res), res);

  section("2b. 전부 제외(보낸수 0)이면 아무도 SENT 아님");
  const h2 = open();
  h2.T.setup(PH); await tick();
  h2.st.send = (req) => ({ status: 200, body: { ok: true, 보낸수: 0, 실패수: 0, 발송확인불가: 0, requestId: null,
    제외: req.body.messages.map((m) => ({ 회원번호: m.회원번호, 수업ID: m.수업ID, 날짜: m.날짜, 코드: "AUTO_SENT", 사유: "x" })) } });
  h2.$("absSend").click(); await tick();
  ok("★ 보낸수 0 → SENT 0", h2.T.sent().length === 0, h2.T.sent().join(","));

  section("3. 의도적 재발송");
  const btn = h.$("absResend");
  ok("★ [자동발송된 1명에게 다시 보내기] 버튼이 있다", !!btn && /자동발송된 1명/.test(btn.textContent), btn && btn.textContent);
  h.st.confirm = false;
  const nConf = h.confirms.length;
  btn.click(); await tick();
  ok("★ 확인창이 뜨고(두 번 갈 수 있다), 거절하면 요청 0", h.confirms.length === nConf + 1 && /두 번/.test(h.confirms.at(-1)) && h.sends().length === 1, h.confirms.at(-1));
  h.st.confirm = true;
  h.st.send = () => ({ status: 200, body: { ok: true, 보낸수: 1, 실패수: 0, 발송확인불가: 0, 제외: [], requestId: "r-3" } });
  h.$("absResend").click(); await tick();
  const rb = h.sends()[1]?.body;
  ok("★ 승인하면 resendAuto:true · M2(c1) 한 건만", !!rb && rb.resendAuto === true && rb.messages.length === 1 && rb.messages[0].회원번호 === "M2" && rb.messages[0].수업ID === "c1", JSON.stringify(rb));
  ok("재발송 성공 → M2 SENT · 버튼 사라짐", h.T.sent().includes(K("c1", "M2")) && !h.$("absResend"));
}

section("4. 502 — 확인 불가 / 확정 실패 구분");
{
  const h = open();
  h.T.setup(PH); await tick();
  h.st.send = () => ({ status: 502, body: { ok: false, 보낸수: 0, 실패수: 0, 발송확인불가: 4, 제외: [], requestId: null,
    error: "발송 여부를 확인할 수 없습니다(4건) — 다시 보내기 전에 SENS 콘솔에서 확인해 주십시오. SENS 오류 (HTTP 503)" } });
  h.$("absSend").click(); await tick();
  const out = h.$("absResult").querySelector("[data-abs-outcome]");
  ok("★ 발송확인불가 4 → '확인 불가 4명 — 다시 보내지 마세요'", out?.dataset.absOutcome === "unsure" && /확인 불가 4명/.test(out.textContent) && /다시 보내지 마세요/.test(out.textContent) && /갔을 수 있습니다/.test(out.textContent), out && out.textContent);
  ok("★ 4행 모두 [발송 확인 불가]", h.T.unsure().length === 4 && h.T.sent().length === 0, h.T.unsure().join(","));

  const h2 = open();
  h2.T.setup(PH); await tick();
  h2.st.send = () => ({ status: 502, body: { ok: false, 보낸수: 0, 실패수: 4, 발송확인불가: 0, 제외: [], requestId: null,
    error: "SENS 오류 (HTTP 400) {\"error\":\"Bad Request\"}" } });
  h2.$("absSend").click(); await tick();
  const out2 = h2.$("absResult").querySelector("[data-abs-outcome]");
  ok("★ 실패수 4 → '확정 실패 — 다시 보내도 됩니다'", out2?.dataset.absOutcome === "failed" && /확정 실패/.test(out2.textContent) && /다시 보내도 됩니다/.test(out2.textContent), out2 && out2.textContent);
  ok("★ 확정 실패는 [발송 확인 불가] 를 붙이지 않는다(문구만으로는 불명확으로 보이는 오류라도)", h2.T.unsure().length === 0, h2.T.unsure().join(","));

  const h3 = open();
  h3.T.setup(PH); await tick();
  h3.st.send = () => ({ status: 502, body: { ok: false, 보낸수: 0, 실패수: 0, 발송확인불가: 3, requestId: null, error: "발송 여부를 확인할 수 없습니다(3건)",
    제외: [{ 회원번호: "M2", 수업ID: "c1", 날짜: D, 코드: "AUTO_SENT", 사유: "x" }] } });
  h3.$("absSend").click(); await tick();
  ok("502 의 제외 행(M2)은 확인불가로 적지 않는다 · 나머지 3행만", h3.T.unsure().length === 3 && !h3.T.unsure().includes(K("c1", "M2")), h3.T.unsure().join(","));
  ok("502 에서도 자동발송 제외 건은 다시 보내기 후보", !!h3.$("absResend"));

  const h4 = open();
  h4.T.setup(PH); await tick();
  h4.st.send = () => ({ status: 400, body: { ok: false, error: "messages 항목 오류: to·content 는 필수입니다" } });
  h4.$("absSend").click(); await tick();
  ok("[기존] 숫자 없는 400 형식 오류 → 나가지 않음(표시 없음)", h4.T.unsure().length === 0 && h4.$("absResult").querySelector("[data-abs-outcome]")?.dataset.absOutcome === "failed");
}

section("5. 자동발송 기록 조회 → 표식 · 기본 선택 제외");
{
  const h = open();
  h.st.autoSent = (req) => ({ status: 200, body: { ok: true, date: D, items: [{ 수업ID: "c1", 회원번호: "M2", 상태: "AUTO_SENT", 기록시각: "2026-10-28T03:00:00Z" }] } });
  h.T.setup(PH); await tick();
  ok("★ GET /api/sms/auto-sent?date=회차날짜", h.gets().some((r) => r.url.endsWith("/api/sms/auto-sent?date=" + D)), h.gets().map((r) => r.url).join(" "));
  ok("★ M2(c1) 표식", h.T.auto().join(",") === K("c1", "M2") && /data-auto-sent/.test(h.$("absList").innerHTML));
  ok("★ 기본 선택에서 M2 제외(나머지 3행)", h.T.pick()?.join(",") === [K("c1", "M1"), K("c1", "M3"), K("c2", "M1")].sort().join(","), h.T.pick()?.join(","));
  ok("요약에 '자동발송됨 1명'", /자동발송됨 1명/.test(h.$("absSummary").textContent));
  h.$("absAll").click(); await tick();
  ok("★ [보낼 수 있는 분 전부 선택]도 M2 를 넣지 않는다", !h.T.pick().includes(K("c1", "M2")) && h.T.pick().length === 3);
  const cb = h.$("absList").querySelector(`[data-abs="${K("c1", "M2")}"]`);
  cb.checked = true; cb.dispatchEvent(new h.w.Event("change", { bubbles: true })); await tick();
  ok("손으로 체크하면 M2 도 고를 수 있다", h.T.pick().includes(K("c1", "M2")));
  const nGets = h.gets().length;
  h.T.render(); h.T.render(); await tick();
  ok("같은 날짜로 다시 그려도 조회를 되풀이하지 않는다", h.gets().length === nGets);
  h.$("absSend").click(); await tick();
  ok("자동발송 건이 섞인 발송 → 확인창이 '서버가 건너뜁니다' 안내", /자동 안내 기록이 있어 서버가 건너뜁니다|자동발송 기록이 있어 건너뜁니다/.test(h.confirms.at(-1) || ""), h.confirms.at(-1));

  const f = open();
  f.st.autoSent = () => ({ status: 500, body: { ok: false, error: "boom" } });
  f.T.setup(PH); await tick();
  ok("★ 라우트 실패 → 표식 없음 · 기본 선택은 예전처럼 4행 전부", f.T.auto().length === 0 && f.T.pick()?.length === 4 && !/data-auto-sent/.test(f.$("absList").innerHTML), f.T.pick()?.join(","));
  ok("라우트 실패해도 발송 버튼은 살아 있다", f.$("absSend").disabled === false);
  ok("실패 뒤 다시 그려도 조회를 되풀이하지 않는다", (() => { const n = f.gets().length; f.T.render(); return f.gets().length === n; })());

  const o = open();
  o.st.autoSent = () => ({ reject: "offline" });
  o.T.setup(PH); await tick();
  ok("네트워크 오류도 같다(4행 기본 선택)", o.T.pick()?.length === 4);
  ok("jsdom 오류 없음", [h, f, o].every((x) => x.errors.length === 0), [h, f, o].flatMap((x) => x.errors).join(" | "));
}

section("6. 자동발송 장치 카드 — 미발송 건수");
{
  const h = open();
  h.T.setup(PH); await tick();
  const base = { auto_on: 1, local_stop: 0, last_at: new Date().toISOString(), sent_today: 2, reason: "정상 점검" };
  h.T.setAuto({ ...base, 미발송: { 오늘: 3, 어제: 1, 확인불가: 2 } });
  const el = h.$("autoMissed");
  ok("★ 표시: '오늘 미발송 3건 · 어제 1건 · 확인불가 2건'", !!el && el.hidden === false && /오늘 미발송 3건 · 어제 1건 · 확인불가 2건/.test(el.textContent), el && el.textContent);
  ok("★ 안내: 자동으로 다시 보내지 않습니다 · 직접 연락", /자동으로 다시 보내지 않습니다/.test(el.textContent) && /직접 연락하세요/.test(el.textContent));
  ok("자리: 자동발송 장치 카드(#autoReason 다음)", el.previousElementSibling?.id === "autoReason");
  h.T.setAuto({ ...base, 미발송: null });
  ok("★ 값 없음(null) → 숨김", el.hidden === true && el.textContent === "");
  h.T.setAuto({ ...base });
  ok("★ 옛 서버(칸 자체 없음) → 숨김", el.hidden === true);
  h.T.setAuto({ ...base, 미발송: { 오늘: 0, 어제: 0, 확인불가: 0 } });
  ok("셋 다 0 → 숨김", el.hidden === true);
  h.T.setAuto({ ...base, 미발송: { 오늘: 0, 어제: 4, 확인불가: 0 } });
  ok("어제만 있어도 보인다", el.hidden === false && /어제 4건/.test(el.textContent));
  h.T.setAuto(null);
  ok("장치 상태 없음 → 숨김", el.hidden === true);
}

console.log(`\n${fail ? "✗" : "✓"} front-sms-autosent: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
