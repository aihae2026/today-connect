/*
 * 접속 IP 고정(2026-10-14 · v49) — 관리 › 보안 › [접속 IP 고정] 칸 · 403 IP_NOT_ALLOWED 안내
 *  · 칸: 보안 책갈피(pInst) 안의 접힌 칸(details.admin-function) · 설명 문구 세 가지(같은 공인 IP · 통신사 IP 변경 · 모바일 데이터)
 *  · 조회 → 상태·지금 주소 표시 · [지금 접속한 주소 추가](IPv6 → /64, 중복 없음)
 *  · 잠금 방지: 빈 목록으로 켜기 = 요청 0건 · 지금 주소가 목록에 없으면 확인창(거절 = 요청 0건) · 서버 warning 문구 표시
 *  · 이행 전 서버(available:false) = 입력 잠금 · 안내
 *  · 403 IP_NOT_ALLOWED → api()/apiGet()/로그인/공개 수업 목록/강사 코드 게이트가 일반 오류 대신 "등록된 WiFi" 안내
 * 실행: node test/front-iplock-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { open, baseResponder, CLS, makeOk, tick, ROOT } from "./front-pc-mode-_harness.mjs";

const { ok, section, done } = makeOk();
const $ = (w, id) => w.document.getElementById(id);
const html = fs.readFileSync(path.join(ROOT, "deploy/index.html"), "utf8");
const MSG = "이 기관은 등록된 WiFi 에서만 쓸 수 있습니다 — 기관 관리자에게 문의해 주십시오.";

function setup(state) {
  const h = open();
  const st = { get: state, puts: [], putReply: null };
  h.respond(baseResponder({ extra: (req) => {
    if (req.url.endsWith("/api/admin/ip-lock") && req.method === "GET") return { status: 200, body: { ok: true, ...st.get } };
    if (req.url.endsWith("/api/admin/ip-lock") && req.method === "PUT") {
      st.puts.push(req.body);
      return st.putReply ? st.putReply(req.body) : { status: 200, body: { ok: true, ...st.get, available: true, enabled: req.body.enabled, allow: req.body.allow, currentAllowed: true } };
    }
    return null;
  } }));
  h.T.installAdmin([CLS()], {});
  return { ...h, st };
}

section("1. 자리 — 보안 책갈피의 접힌 칸 · 설명 문구");
{
  const { w } = setup({ available: true, enabled: false, allow: [], currentIp: "203.0.113.7", currentIpVersion: 4, suggestion: "203.0.113.7" });
  await tick();
  const card = $(w, "pIpLock");
  const det = card && card.closest("details.admin-function");
  ok("★ #pIpLock 이 보안(pInst) 안의 접힌 칸으로 옮겨졌다", !!det && !!card.closest("#pInst"), card && card.parentElement && card.parentElement.outerHTML.slice(0, 120));
  ok("접힌 칸 제목 = 접속 IP 고정", det && det.querySelector(":scope > summary").textContent.trim() === "접속 IP 고정");
  ok("독립 패널이 아니다(apanel 클래스 제거)", !card.classList.contains("apanel"));
  const desc = card.querySelector(".desc").textContent;
  ok("★ 설명 — 같은 WiFi = 같은 공인 IP", /같은 공인 IP/.test(desc));
  ok("★ 설명 — 통신사가 IP 를 바꾸면 관리자가 다시 추가", /통신사가 IP 를 바꾸면/.test(desc) && /다시 추가/.test(desc));
  ok("★ 설명 — 모바일 데이터에서는 막힘", /모바일 데이터/.test(desc) && /막힙니다/.test(desc));
  ok("관리자는 어디서든 — 설명에 적혀 있다", /기관 관리자는 어디서든/.test(desc));
}

section("2. 조회 · [지금 접속한 주소 추가]");
{
  const { w } = setup({ available: true, enabled: false, allow: [], currentIp: "2001:db8:1:2:aaaa:bbbb:cccc:dddd", currentIpVersion: 6, suggestion: "2001:db8:1:2::/64" });
  await w.loadIpLock(); await tick();
  ok("상태 — 꺼짐", /꺼짐/.test($(w, "ipLockState").textContent), $(w, "ipLockState").textContent);
  ok("★ 지금 주소 표시 · IPv6 /64 안내", $(w, "ipLockNow").textContent.includes("2001:db8:1:2:aaaa:bbbb:cccc:dddd") && /64/.test($(w, "ipLockNow").textContent));
  ok("체크 해제 · 목록 비어 있음", $(w, "ipLockOn").checked === false && $(w, "ipLockList").value === "");
  $(w, "ipLockAddCur").click(); await tick();
  ok("★ IPv6 는 /64 로 들어간다", $(w, "ipLockList").value.trim() === "2001:db8:1:2::/64", $(w, "ipLockList").value);
  $(w, "ipLockAddCur").click(); await tick();
  ok("두 번 눌러도 한 줄", $(w, "ipLockList").value.trim().split("\n").length === 1 && /이미/.test($(w, "ipLockMsg").textContent));
}

section("3. 잠금 방지 · 저장");
{
  const { w, st, confirms, answer } = setup({ available: true, enabled: false, allow: [], currentIp: "203.0.113.7", currentIpVersion: 4, suggestion: "203.0.113.7" });
  await w.loadIpLock(); await tick();
  $(w, "ipLockOn").checked = true; $(w, "ipLockList").value = "";
  $(w, "ipLockSave").click(); await tick();
  ok("★ 빈 목록으로 켜기 = 요청 0건 · 안내", st.puts.length === 0 && /비어 있으면 켤 수 없습니다/.test($(w, "ipLockMsg").textContent), $(w, "ipLockMsg").textContent);
  $(w, "ipLockList").value = "198.51.100.9";
  answer(false); $(w, "ipLockSave").click(); await tick();
  ok("★ 지금 주소가 목록에 없으면 확인창 · 거절하면 요청 0건", st.puts.length === 0 && /203\.0\.113\.7/.test(confirms.at(-1) || "") && /막힐 수 있습니다/.test(confirms.at(-1) || ""), confirms.at(-1));
  st.putReply = (b) => ({ status: 200, body: { ok: true, available: true, enabled: true, allow: b.allow, currentIp: "203.0.113.7", currentAllowed: false, suggestion: "203.0.113.7",
    warning: "CURRENT_IP_NOT_LISTED", warningText: "지금 접속한 주소가 허용 목록에 없습니다. 서버경고" } });
  answer(true); $(w, "ipLockSave").click(); await tick(120);
  ok("★ 확인하면 PUT {enabled:true, allow:[…]}", st.puts.length === 1 && st.puts[0].enabled === true && JSON.stringify(st.puts[0].allow) === JSON.stringify(["198.51.100.9"]), JSON.stringify(st.puts));
  ok("★ 서버 warning 문구를 보인다", /서버경고/.test($(w, "ipLockMsg").textContent), $(w, "ipLockMsg").textContent);
  ok("저장 뒤 상태 — 켜짐 · 1개", /켜짐/.test($(w, "ipLockState").textContent) && /1개/.test($(w, "ipLockState").textContent), $(w, "ipLockState").textContent);
  st.putReply = null;
  const nConf = confirms.length;
  $(w, "ipLockAddCur").click(); await tick();
  $(w, "ipLockSave").click(); await tick(120);
  ok("지금 주소가 있으면 확인창 없이 저장", confirms.length === nConf && st.puts.length === 2 && st.puts[1].allow.includes("203.0.113.7"), JSON.stringify(st.puts[1]));
  ok("성공 문구", /저장했습니다/.test($(w, "ipLockMsg").textContent));
  st.putReply = () => ({ status: 400, body: { ok: false, code: "IP_ALLOW_INVALID", error: "주소 형식이 아닙니다: \"x\"" } });
  $(w, "ipLockList").value = "x"; $(w, "ipLockOn").checked = false;
  $(w, "ipLockSave").click(); await tick(120);
  ok("서버 400 문구를 그대로", /주소 형식이 아닙니다/.test($(w, "ipLockMsg").textContent), $(w, "ipLockMsg").textContent);
}

section("4. 이행 전 서버(available:false) — 입력 잠금");
{
  const { w } = setup({ available: false, enabled: false, allow: [], currentIp: "203.0.113.7", currentIpVersion: 4, suggestion: "203.0.113.7" });
  await w.loadIpLock(); await tick();
  ok("★ 켜기·목록·버튼 잠김", $(w, "ipLockOn").disabled && $(w, "ipLockList").disabled && $(w, "ipLockSave").disabled && $(w, "ipLockAddCur").disabled);
  ok("안내 — 서버 준비 중(꺼진 상태로 동작)", /서버 준비 중/.test($(w, "ipLockState").textContent));
}

section("5. 403 IP_NOT_ALLOWED — 일반 오류 대신 안내");
{
  const { w, respond, alerts } = setup({ available: true, enabled: true, allow: ["203.0.113.7"], currentIp: "203.0.113.7", suggestion: "203.0.113.7" });
  respond(() => ({ status: 403, body: { ok: false, code: "IP_NOT_ALLOWED", error: "서버원문" } }));
  let m1 = null; try { await w.api("/api/classes"); } catch (e) { m1 = e; }
  ok("★ api() — 안내 문구 · status·body 보존", m1 && m1.message === MSG && m1.status === 403 && m1.body.code === "IP_NOT_ALLOWED", m1 && m1.message);
  let m2 = null; try { await w.apiGet("/api/classes"); } catch (e) { m2 = e; }
  ok("★ apiGet() — 안내 문구", m2 && m2.message === MSG, m2 && m2.message);
  respond(() => ({ status: 403, body: { ok: false, error: "다른 403" } }));
  let m3 = null; try { await w.api("/api/classes"); } catch (e) { m3 = e; }
  ok("다른 403 은 서버 문구 그대로(가로채지 않는다)", m3 && m3.message === "다른 403");
  const nAlerts = alerts.length;
  w.completeProviderLogin("Google", { ok: false, code: "IP_NOT_ALLOWED", error: "서버원문" }, false, "tok");
  { const box = w.document.querySelector("#todayCards .ipblock"), txt = $(w, "closed").textContent;
    ok("★ D7 로그인(/api/me) 403 — 알림창 대신 표지에 차단 안내 하나(WiFi 확인 + 관리자 문의)", alerts.length === nAlerts && box && /등록된 WiFi/.test(box.textContent) && /기관 WiFi 에 연결돼 있는지/.test(box.textContent) && /관리자에게 문의/.test(box.textContent), box && box.textContent);
    ok("★ D7 빈 목록·일반 안내 숨김(오늘 열리는 수업이 없습니다·등록된 수업이 없습니다·담당 수업을 눌러)", !/오늘 열리는 수업이 없습니다|등록된 수업이 없습니다|신청할 수 있는 수업이 없습니다/.test(txt) && $(w, "pickClassHint").hidden && $(w, "publicNotice").hidden, txt.replace(/\s+/g, " ").slice(0, 300)); }
  w.completeProviderLogin("Google", { ok: false, error: "등록되지 않은 계정" }, false, "tok");
  ok("다른 로그인 오류는 그대로", /연결하지 못했습니다: 등록되지 않은 계정/.test(alerts.at(-1)));
  w.eval("IP_BLOCKED = false; renderPublic()");   /* 위 로그인 시험이 켠 상태를 지우고 공개 목록 경로만 따로 본다 */
  ok("시험 전제 — 차단 상자 없음", !w.document.querySelector("#todayCards .ipblock"));
  w.fetch = async () => ({ ok: false, status: 403, json: async () => ({ ok: false, code: "IP_NOT_ALLOWED", error: "서버원문" }), headers: { get: () => null } });
  await w.loadPublicClasses(); await tick();
  { const box = w.document.querySelector("#todayCards .ipblock"), txt = $(w, "closed").textContent;
    ok("★ 공개 수업 목록(로그인 전 표지) — 차단 안내 하나만(D7)", box && box.getAttribute("role") === "alert" && /등록된 WiFi/.test(box.textContent) && $(w, "publicNotice").hidden && $(w, "pickClassHint").hidden
      && !/오늘 열리는 수업이 없습니다|등록된 수업이 없습니다|신청할 수 있는 수업이 없습니다/.test(txt.replace(box.textContent, "")), txt.replace(/\s+/g, " ").slice(0, 300)); }
  w.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, institution: { name: "테스트기관" }, classes: [] }), headers: { get: () => null } });
  await w.loadPublicClasses(); await tick();
  ok("D7 다시 받아 성공하면(기관 WiFi) 차단 안내가 사라지고 평소 화면", !w.document.querySelector("#todayCards .ipblock") && /오늘 열리는 수업이 없습니다/.test($(w, "todayCards").textContent), $(w, "todayCards").textContent.slice(0, 120));
}

section("6. 강사 코드 게이트 · 배선 (소스)");
{
  const gate = html.slice(html.indexOf('"/instructor-codes/session"'), html.indexOf('"/instructor-codes/session"') + 3000);
  const iIp = gate.indexOf("isIpLocked(j)"), iTry = gate.indexOf("tchTries++");
  ok("★ 강사 코드 — IP 차단은 코드 실패 횟수를 올리기 **전에** 안내하고 끝난다", iIp > 0 && iTry > 0 && iIp < iTry && /isIpLocked\(j\)\)\{ \$\("gateErr"\)\.textContent = IP_LOCK_MSG; return; \}/.test(gate));
  ok("renderAdmin 이 loadIpLock 을 부른다", /function renderAdmin\(\)\{[\s\S]{0,400}loadIpLock\(\);/.test(html));
  ok("버튼은 관리자만(isAdmin)", /"ipLockSave"\)\{ if\(isAdmin\(\)\) ipLockSave\(\)/.test(html) && /"ipLockAddCur"\)\{ if\(isAdmin\(\)\) ipLockAddCurrent\(\)/.test(html));
  const sw = fs.readFileSync(path.join(ROOT, "deploy/sw.js"), "utf8");
  /* 번호는 병합 때 바뀐다(PC 원본 통합판과 합쳐 v52) — 정확한 값 대신 "라이브 v48 보다 크고, 이력에 IP 고정이 적혀 있다" 를 본다 */
  { const v = Number((sw.match(/const SHELL_CACHE = "tc-shell-v(\d+)";/) || [])[1]); ok("SHELL_CACHE 를 올렸다(v48 초과 · 이력에 접속 IP 고정)", v > 48 && /접속 IP 고정/.test(sw), String(v)); }
  const srv = fs.readFileSync(path.join(ROOT, "backend-base/worker/src/iplock.js"), "utf8");
  ok("★ 화면 문구 = 서버 문구(iplock.js IP_LOCK_MSG)", srv.includes(`"${MSG}"`) && html.includes(`"${MSG}"`));
}

done("front-iplock");
