/*
 * 화면 전환 회귀 테스트 (jsdom 실클릭 재현) — 2026-08-31
 *
 * 배경: 로그인이 끝난 뒤에도 로그인 전체화면(#staffGatePage)이 닫히지 않아,
 * "오늘의 수업" 카드 아래에 로그인 창이 그대로 남는 일이 있었다. 리디렉션 로그인(Microsoft)은
 * 페이지가 통째로 새로고침돼 우연히 가려졌지만, 페이지가 새로고침되지 않는 로그인(Google 등)
 * 에서는 그대로 드러난다.
 *
 * 이 테스트는 배타적 전체화면 4개(#closed / #page / #staffGatePage / #devPage)가
 * "언제나 정확히 하나만" 보이는지를 모든 전환 경로에서 확인한다.
 *
 * 실행: cd backend-base && node tools/verify-screen-transitions.mjs
 */
import { JSDOM } from "jsdom";
import fs from "node:fs";
/* 경로만 빌려 쓴다 — 절대경로를 박아 두면 폴더를 옮기거나 다른 PC 로 가면 즉시 깨진다.
   이 파일은 179 기준선이라 로더 도입까지는 하지 않고 SRC 계산만 공통 모듈에 맡긴다. */
import { CANON as SRC } from "./lib/load-app.mjs";

let html = fs.readFileSync(SRC, "utf8")
  .replace(/<script src="https:\/\/[^"]+"[^>]*><\/script>/g, "");   // 외부 SDK 제거

/* ★ 주소에 기관 슬러그(/yh)를 넣는다. 2026-09-01 부터 로그인하지 않는 강사 경로는 기관을
   **주소로만** 알 수 있고(worker/src/tenant.js), 프론트도 그 첫 경로 조각으로 공개 API 를
   부른다(INST_SLUG). 루트("/")로 열면 기관을 모르는 상태가 되어 코드 진입이 시작되지도
   않는다 — 그것이 정상 동작이므로, 이 테스트는 실제 교실 태블릿과 같은 주소로 연다. */
const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "https://example.test/yh" });
const w = dom.window;
w.fetch = () => Promise.reject(new Error("no network in test"));
w.alert = () => {};
w.scrollTo = () => {};

const ev = (s) => w.eval(s);
let pass = 0, fail = 0;
const vis = (id) => !w.document.getElementById(id).hidden;
function check(label, cond, detail = "") {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
}
function screenState() {
  // 프론트의 SCREENS 상수와 반드시 같아야 한다 — 빠뜨리면 "안 보인다"고 잘못 읽는다.
  return ["closed", "page", "staffGatePage", "devPage", "setupPage"].filter(vis).join(",") || "(없음)";
}
const onlyVisible = (id) => screenState() === id;
const gateOpen = () => w.document.getElementById("gate").classList.contains("on");
const hintOn = () => !w.document.getElementById("pickClassHint").hidden;
/* 접수·대기자 탭은 inline style="display:none" 으로 진입 자체가 막혀 있다(2순위) —
   눈에 보이는 탭만 센다. */
const tabsShown = () => [...w.document.querySelectorAll("#tabs .tab")]
  .filter(t => !t.hidden && t.style.display !== "none").length;
const connectOn = () => !w.document.getElementById("connectWrap").hidden;

console.log("\n▌1. 시작 상태 (비로그인 공개화면)");
check("#closed 만 보인다", onlyVisible("closed"), screenState());
check("연결할까요? 버튼 보임", connectOn());
check("탭 0개", tabsShown() === 0);

console.log("\n▌2. 로그인 화면을 연다 (askBtn → openStaffGate)");
ev('openStaffGate("adm")');
check("#staffGatePage 만 보인다", onlyVisible("staffGatePage"), screenState());
check("연결할까요? 버튼 숨김", !connectOn());

console.log("\n▌3. ★ 관리자 로그인 성공 — 페이지 새로고침 없는 경로(Google 형)");
ev(`completeProviderLogin("Google", {ok:true, email:"mgr@sample.example.org", name:"김담당", mode:"adm", isDev:false, isAdmin:true, needsSetup:false, institution:{domain:"sample.example.org", name:"연희시니어종합사회복지관", status:"active", hasLogo:false}}, false, "TOKEN-A")`);
check("#page 만 보인다 (로그인 화면이 남지 않음)", onlyVisible("page"), screenState());
check("코드 입력 모달 닫힘", !gateOpen());
check("연결할까요? 버튼 숨김", !connectOn());
check("관리자 탭 4개", tabsShown() === 4, "탭 " + tabsShown() + "개");

console.log("\n▌4. 로그아웃");
ev("leave()");
check("#closed 만 보인다", onlyVisible("closed"), screenState());
check("연결할까요? 버튼 복귀", connectOn());
check("탭 0개", tabsShown() === 0);
check("서버 토큰 폐기", ev("SERVER.token") === null);
check("출석부 DOM 비움", w.document.getElementById("sheetWrap").innerHTML === "");

console.log("\n▌5. ★ 강사(비관리자) 로그인 — 예전에 로그인 창이 남던 경로");
ev('openStaffGate("staff")');
check("로그인 화면 열림", onlyVisible("staffGatePage"), screenState());
ev(`completeProviderLogin("Google", {ok:true, email:"tch@sample.example.org", name:"박강사", mode:"user", isDev:false, isAdmin:false, needsSetup:false, institution:{domain:"sample.example.org", name:"연희시니어종합사회복지관", status:"active", hasLogo:false}}, false, "TOKEN-B")`);
check("#closed 만 보인다 (로그인 창 사라짐)", onlyVisible("closed"), screenState());
check("수업 선택 안내문 보임", hintOn());
check("탭 0개 (아직 출석부 아님)", tabsShown() === 0);

console.log("\n▌6. 수업 카드 클릭 → 코드 입력 → 취소");
const card = w.document.querySelector("#todayCards [data-open]");
check("오늘의 수업 카드 있음", !!card);
if (card) {
  card.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  check("코드 입력 모달 열림", gateOpen());
  check("모달 뒤에도 #closed 유지", onlyVisible("closed"), screenState());
  w.document.getElementById("gateCancel").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  check("취소하면 모달 닫힘", !gateOpen());
  check("취소해도 안내문 살아 있음 (다른 카드 재선택 가능)", hintOn());
  check("취소해도 대기 상태 유지", ev("awaitingClassCode") === true);
}

console.log("\n▌7. 코드 입력 성공 → 강사 출석부 진입 (서버에 닿지 못하는 오프라인 경로)");
/* 서버 경로는 §25 에서 따로 본다. 여기서는 네트워크가 끊긴 교실에서도 화면 전환이
   끝까지 되는지만 확인한다 — 코드는 이 기기의 CODES 로 맞춰 본다. */
w.fetch = () => Promise.reject(new Error("no network"));
ev('CODES = { [CLASSES[0].id]: { code:"1234", exp:"", issued:"2026-08-31" } }');
const c0 = w.document.querySelector('#todayCards [data-open]');
if (c0) {
  // 첫 수업 카드가 CLASSES[0] 이 아닐 수 있으므로 그 카드의 수업에 코드를 맞춰 준다
  ev(`CODES = { "${c0.dataset.open}": { code:"1234", exp:"", issued:"2026-08-31" } }`);
  c0.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  w.document.getElementById("gateInput").value = "1234";
  w.document.getElementById("gateOk").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  /* 2026-09-01 — 코드 확인이 비동기가 됐다: 서버에 먼저 물어보고, 닿지 못하면 로컬로 떨어진다.
     그래서 클릭 직후가 아니라 한 박자 뒤에 화면을 본다. */
  await new Promise(r => setTimeout(r, 60));
}
check("#page 만 보인다", onlyVisible("page"), screenState());
check("모달 닫힘", !gateOpen());
check("안내문 사라짐", !hintOn());
check("대기 상태 해제", ev("awaitingClassCode") === false);
check("강사 탭 1개(출석부만)", tabsShown() === 1, "탭 " + tabsShown() + "개");
check("세션 바에 '강사' 표시", w.document.getElementById("session").textContent.includes("강사"));

console.log("\n▌8. 강사 닫기 → 공개화면");
ev("leave()");
check("#closed 만 보인다", onlyVisible("closed"), screenState());
/* 2026-09-01 — 교실 태블릿을 다음 강사가 이어 쓴다. 첫 화면으로 돌아오면 안내문이
   **다시 떠 있어야** 한다(예전에는 로그인한 사람에게만 떴다). */
check("안내문이 다시 뜬다 (다음 강사용)", hintOn());

console.log("\n▌9. 개발자 모드 진입·이탈");
ev('enterDevMode("소유자","owner@example.org")');
check("#devPage 만 보인다", onlyVisible("devPage"), screenState());
check("연결할까요? 버튼 숨김", !connectOn());
check("탭 0개", tabsShown() === 0);
ev("leaveDevMode()");
check("#closed 만 보인다", onlyVisible("closed"), screenState());
check("연결할까요? 버튼 복귀", connectOn());

console.log("\n▌10. 로그인 화면에서 취소(Escape/취소 버튼)");
ev('openStaffGate("adm")');
ev("closeStaffGate()");
check("#closed 만 보인다", onlyVisible("closed"), screenState());


console.log("\n▌11. 3모드 선언표(MODES)와 화면의 일치");
check("MODES 에 dev/adm/user 세 모드", ["dev","adm","user"].every(k => ev(`!!MODES["${k}"]`)));
check("개발자는 기관 데이터를 못 본다", ev('MODES.dev.canSeeInstitutionData') === false);
check("개발자는 출결을 못 쓴다", ev('MODES.dev.canWriteAttendance') === false);
check("개발자만 기관을 관리한다", ev('MODES.dev.canManageInstitutions && !MODES.adm.canManageInstitutions && !MODES.user.canManageInstitutions'));
check("관리자만 기관 정보를 고친다", ev('MODES.adm.canEditInstitutionProfile && !MODES.user.canEditInstitutionProfile'));
check("관리자 탭 4개 · 사용자 탭 1개", ev('MODES.adm.tabs.length') === 4 && ev('MODES.user.tabs.length') === 1);
check("사용자에게 열리는 탭은 출석부뿐", ev('MODES.user.tabs[0]') === "t1");

console.log("\n▌12. ★ 기관 최초 로그인 → 기관 등록 화면");
ev(`completeProviderLogin("Microsoft", {ok:true, email:"first@newcenter.or.kr", name:"첫관리자", mode:"adm", isDev:false, isAdmin:true, needsSetup:true, institution:{domain:"newcenter.or.kr", name:null, status:"pending", hasLogo:false}}, false, "TOKEN-C")`);
check("#setupPage 만 보인다", onlyVisible("setupPage"), screenState());
check("도메인이 표시된다", w.document.getElementById("setupDomain").textContent === "@newcenter.or.kr",
      w.document.getElementById("setupDomain").textContent);
check("탭 0개", tabsShown() === 0);
check("연결할까요? 버튼 숨김", !connectOn());

console.log("\n▌13. 기관명 입력 → 관리자 세션");
let putBody = null;
w.fetch = (url, opt) => {
  if (String(url).includes("/api/institution/setup")) {
    putBody = JSON.parse(opt.body);
    return Promise.resolve({ ok:true, json: () => Promise.resolve({ ok:true,
      institution:{ domain:"newcenter.or.kr", name:putBody.name, status:"active", hasLogo:false } }) });
  }
  return Promise.resolve({ ok:true, json: () => Promise.resolve({ ok:true, classes:[], admins:[] }) });
};
w.document.getElementById("setupName").value = "새복지관";
w.document.getElementById("setupSave").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
await new Promise(r => setTimeout(r, 60));
check("서버로 기관명이 전송된다", putBody && putBody.name === "새복지관", JSON.stringify(putBody));
check("#page 로 넘어간다", onlyVisible("page"), screenState());
check("상단바가 기관명으로 바뀐다", w.document.getElementById("brandText").textContent === "새복지관",
      w.document.getElementById("brandText").textContent);
check("설정한 사람은 관리자 탭 4개", tabsShown() === 4, "탭 " + tabsShown() + "개");

console.log("\n▌14. 로그아웃하면 기관 브랜딩이 지워진다");
ev("leave()");
check("상단바가 기본 이름으로 되돌아온다", w.document.getElementById("brandText").textContent !== "새복지관",
      w.document.getElementById("brandText").textContent);
check("ME 가 비워진다", ev("ME") === null);
check("#closed 만 보인다", onlyVisible("closed"), screenState());

console.log("\n▌15. 기관 최초 설정 화면에서 로그아웃");
ev(`completeProviderLogin("Microsoft", {ok:true, email:"first@newcenter.or.kr", name:"첫관리자", mode:"adm", isDev:false, isAdmin:true, needsSetup:true, institution:{domain:"newcenter.or.kr", name:null, status:"pending", hasLogo:false}}, false, "TOKEN-D")`);
check("설정 화면 열림", onlyVisible("setupPage"), screenState());
w.document.querySelector("[data-setupout]").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
check("로그아웃하면 첫 화면으로", onlyVisible("closed"), screenState());

console.log("\n▌16. 개발자 모드는 기관 데이터 화면을 쓰지 않는다");
ev(`completeProviderLogin("Microsoft", {ok:true, email:"pm@example.org", name:"소유자", mode:"dev", isDev:true, isAdmin:false, needsSetup:false, institution:null}, true, "TOKEN-E")`);
check("#devPage 만 보인다", onlyVisible("devPage"), screenState());
check("기관 탭이 하나도 없다", tabsShown() === 0);
check("출석부 DOM 이 비어 있다", w.document.getElementById("sheetWrap").innerHTML === "");
ev("leaveDevMode()");

console.log("\n▌17. 개발자 도메인이 아닌 계정의 개발자 모드 진입 거부");
let alerted = "";
w.alert = (m) => { alerted = m; };
ev(`completeProviderLogin("Microsoft", {ok:true, email:"nope@other.or.kr", name:"외부", mode:"user", isDev:false, isAdmin:false, needsSetup:false, institution:{domain:"other.or.kr", name:"다른기관", status:"active", hasLogo:false}}, true, "TOKEN-F")`);
check("거부 문구가 뜬다", /개발자 모드는/.test(alerted), alerted);
check("개발자 화면이 열리지 않는다", !vis("devPage"), screenState());


console.log("\n▌18. 오리진 등록 점검 (배포 주소를 옮겼을 때의 사전 경고)");
check("제공자별로 목록이 나뉘어 있다", ["ms","google","naver"].every(k => Array.isArray(ev(`REGISTERED_ORIGINS.${k}`))));
/* ★ 기대값은 시험하는 화면의 설정 값(TC_DEPLOY_CONFIG.appOrigin = 빌드 때 설정의 web.appOrigin 이
   들어가는 자리)에서 읽는다. 예전에는 운영 주소를 여기에 따로 적어 두었는데, 배포 주소를 옮긴 날
   이 줄이 따라오지 않아 오랫동안 "등록됐는데 테스트가 실패" 인 상태였다.
   ⚠️ 이 검사는 **코드에 그 주소가 적혀 있는가**만 본다. 제공자 콘솔에 실제로 등록됐는지는
      확인해 주지 않는다 — 그것은 `tools/check-origins.mjs` 와 사람의 콘솔 확인 몫이다.
      등록 전에 코드에 먼저 적으면 "origin_mismatch 인데 화면은 침묵" 사고가 재발한다. */
const LIVE_ORIGIN = ev("TC_DEPLOY_CONFIG.appOrigin");
check("Entra 에 배포 주소가 등록돼 있다", ev(`REGISTERED_ORIGINS.ms.includes("${LIVE_ORIGIN}")`));
check("Google 에도 배포 주소가 등록됐다", ev(`REGISTERED_ORIGINS.google.includes("${LIVE_ORIGIN}")`));
check("네이버에도 배포 주소가 등록됐다 (끝 슬래시 없이)",
      ev(`REGISTERED_ORIGINS.naver.includes("${LIVE_ORIGIN}")`));
check("네이버 주소에 끝 슬래시가 붙어 있지 않다 (disp_stat=207 재발 방지)",
      ev('!REGISTERED_ORIGINS.naver.some(o => o.endsWith("/"))'));

/* ★ 이번에 놓쳤던 것: "MS 만 등록되고 Google 은 아직" 인 중간 상태를 잡아내는지 */
ev(`REGISTERED_ORIGINS.ms.push(location.origin)`);   /* MS 만 이 주소를 등록한 상태로 만든다 */
ev('openStaffGate("adm")');
const warnBox = w.document.getElementById("originWarn");
check("MS 만 등록된 중간 상태에서도 경고가 뜬다", !warnBox.hidden, "경고 숨김 상태");
check("등록된 MS 는 경고에서 빠진다", !warnBox.textContent.includes("Entra"), warnBox.textContent.slice(0, 90));
check("등록 안 된 제공자를 이름으로 짚는다",
      warnBox.textContent.includes("Google") || warnBox.textContent.includes("네이버"), warnBox.textContent.slice(0, 90));
check("어디에 등록해야 하는지 알려 준다",
      /승인된 JavaScript 원본|Callback URL/.test(warnBox.textContent), warnBox.textContent.slice(0, 120));
check("경고가 떠도 로그인 버튼은 막지 않는다", w.document.getElementById("provList") !== null);

ev(`["ms","google","naver"].forEach(k => REGISTERED_ORIGINS[k].push(location.origin))`);
ev('openStaffGate("adm")');
check("셋 다 등록되면 경고가 사라진다", w.document.getElementById("originWarn").hidden);
ev("closeStaffGate()");


console.log("\n▌19. 관리자가 사용자를 이메일로 추가하는 화면");
// 관리자 세션으로 들어간 뒤 기관 정보 패널을 그린다
let calls = [];
w.fetch = (url, opt = {}) => {
  const u = String(url);
  calls.push({ url: u, method: opt.method || "GET", body: opt.body ? JSON.parse(opt.body) : null });
  const j = (o) => Promise.resolve({ ok: true, blob: () => Promise.resolve(new w.Blob()), json: () => Promise.resolve(Object.assign({ ok: true }, o)) });
  if (u.includes("/api/institution/members")) return j({ members: [
    { email: "outside@gmail.com", role: "user", invited_by: "kim@sample.example.org", created_at: "2026-08-31T00:00:00Z", accepted_at: null },
    { email: "sub@naver.com", role: "adm", invited_by: "kim@sample.example.org", created_at: "2026-08-31T00:00:00Z", accepted_at: "2026-08-31T01:00:00Z" },
  ] });
  if (u.includes("/api/institution/admins")) return j({ admins: [{ email: "kim@sample.example.org", granted_by: "first-login" }] });
  if (u.includes("/api/classes")) return j({ classes: [] });
  return j({});
};
ev(`completeProviderLogin("Microsoft", {ok:true, email:"kim@sample.example.org", name:"김담당", mode:"adm", isDev:false, isAdmin:true, needsSetup:false, institution:{domain:"sample.example.org", name:"샘플복지관", status:"active", hasLogo:false}}, false, "TOKEN-M")`);
await new Promise(r => setTimeout(r, 80));
const memBox = w.document.getElementById("instMemberList");
check("사용자 목록 영역이 있다", !!memBox);
check("추가된 사람이 표시된다", memBox.textContent.includes("outside@gmail.com"), memBox.textContent.slice(0, 90));
check("역할이 구분된다", memBox.textContent.includes("사용자") && memBox.textContent.includes("관리자"));
check("아직 로그인 전인지 표시된다", memBox.textContent.includes("아직 로그인 전"));
check("로그인한 사람은 날짜가 보인다", memBox.textContent.includes("2026-08-31"));

calls = [];
w.document.getElementById("instMemberEmail").value = "new.teacher@gmail.com";
w.document.getElementById("instMemberRole").value = "user";
w.document.getElementById("instMemberAdd").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
await new Promise(r => setTimeout(r, 60));
const post = calls.find(c => c.method === "POST" && c.url.includes("/members"));
check("서버로 추가 요청이 간다", !!post, JSON.stringify(calls.map(c => c.method + " " + c.url.split("/api")[1])));
check("이메일과 역할이 실린다", post && post.body.email === "new.teacher@gmail.com" && post.body.role === "user",
      post ? JSON.stringify(post.body) : "-");
check("입력칸이 비워진다", w.document.getElementById("instMemberEmail").value === "");

console.log("\n▌20. 개발자 모드에서 기관 관리자 지정");
ev("leave()");
w.fetch = (url, opt = {}) => {
  const u = String(url);
  calls.push({ url: u, method: opt.method || "GET", body: opt.body ? JSON.parse(opt.body) : null });
  const j = (o) => Promise.resolve({ ok: true, json: () => Promise.resolve(Object.assign({ ok: true }, o)) });
  if (u.includes("/admins")) return j({ admins: [{ email: "kim@sample.example.org", granted_by: "first-login" }],
                                        invitedAdmins: [{ email: "helper@gmail.com", accepted_at: null }] });
  if (u.includes("/api/dev/institutions")) return j({ institutions: [
    { domain: "sample.example.org", name: "샘플복지관", status: "active", hasLogo: false, named_by: "kim@sample.example.org" },
  ] });
  return j({});
};
ev('SERVER.token = "TOKEN-D"');
ev(`enterDevMode("소유자","pm@example.org")`);
await new Promise(r => setTimeout(r, 80));
const instTable = w.document.getElementById("instTable");
check("기관 목록이 서버에서 그려진다", instTable.textContent.includes("샘플복지관"), instTable.textContent.slice(0, 80));
check("관리자 지정 버튼이 있다", !!w.document.querySelector("[data-inst-admins]"));
w.document.querySelector("[data-inst-admins]").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
await new Promise(r => setTimeout(r, 60));
const admBox = w.document.querySelector(".devadmins");
check("펼치면 관리자 명단이 나온다", admBox && !admBox.hidden && admBox.textContent.includes("kim@sample.example.org"));
check("이메일로 지정된 관리자도 함께 보인다", admBox.textContent.includes("helper@gmail.com"));
check("기관 데이터(회원·출결)는 나오지 않는다",
      !/회원번호|출결|전화|M[0-9]{6}/.test(admBox.textContent), admBox.textContent.slice(0, 80));
calls = [];
w.document.querySelector("[data-devadm-email]").value = "new.admin@gmail.com";
w.document.querySelector("[data-devadm-add]").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
await new Promise(r => setTimeout(r, 60));
const dpost = calls.find(c => c.method === "POST" && c.url.includes("/admins"));
check("개발자 관리자 지정 요청이 간다", !!dpost && dpost.body.email === "new.admin@gmail.com",
      dpost ? JSON.stringify(dpost.body) : JSON.stringify(calls.map(c => c.method)));
ev("leaveDevMode()");


console.log("\n▌21. 강사 화면 — 요청하신 것만 남았는가");
w.fetch = () => Promise.reject(new Error("no network"));
ev("leave()");
ev(`CODES = {}`);
/* ★ 2026-09-03 — §19 의 가짜 서버가 /api/classes 에 빈 목록을 준다. 그때부터 프론트는
   "수업 0건인 빈 기관" 으로 보고 CLASSES 를 실제로 비운다(A3·A4 계약: 데모 시드를 서버
   데이터로 착각하면 강사가 실재하지 않는 수업 카드를 누르게 된다). 그래서 여기서부터는
   화면에 수업이 하나도 없는 것이 정상이다 — 강사 화면을 보려면 데모 데이터를 다시 깔아야 한다.
   (예전에는 CLASSES 가 §19 를 지나도 시드 그대로 남아 있어 이 줄이 필요 없었다.) */
ev(`SERVER.on = false; SERVER.token = null;
    CLASSES = SEED_CLASSES.map(c => ({ ...c }));
    hydrate();
    CUR = CLASSES[0];
    renderPublic();`);
/* 강사 화면은 '오늘 한 칸'만 보여 준다 — 오늘 열리는 수업으로 봐야 그 칸이 존재한다.
   (예전에는 CLASSES[0] 고정이라 요일이 어긋나는 날 '오늘' 열 검사가 헛돌았다.) */
ev(`TCH_CLS = CLASSES.find(c => c.day === TODAY.day) || CLASSES[0]`);
ev(`enter({ kind:"tch", name:"박강사", scope: TCH_CLS.name })`);
ev(`CUR = TCH_CLS`);
ev("renderAll()");
const sheet = w.document.getElementById("sheetWrap").innerHTML;
const t1 = w.document.getElementById("t1Title").textContent;
const desc = w.document.getElementById("t1Desc").textContent;
const legend = w.document.querySelector(".legend").textContent;
const sess = w.document.getElementById("session").textContent;
const title = w.document.getElementById("pageTitle").textContent;

check("제목이 담당 수업명이다", title === ev("TCH_CLS.name"), title);
check("수업명·요일·시간·장소가 남는다", /매주/.test(sheet), sheet.slice(0, 70));
check("참여자 이름이 보인다", sheet.includes(ev("TCH_CLS.rows[0].name")));
check("당일 날짜 열이 있다", /오늘/.test(sheet));
check("체크 칸이 있다", w.document.querySelectorAll("#sheetWrap .cell").length > 0);

check("★ 전화 뒷자리가 사라졌다", !/\*\*\*\*-/.test(sheet), (sheet.match(/\*\*\*\*-\d+/) || [""])[0]);
check("내부 문서번호(S5)가 없다", !/S5|주요 기능/.test(t1), t1);
check("설계 설명문이 없다", !/사전 생성/.test(desc), desc.slice(0, 40));
check("V0·H3 내부 코드가 없다", !/V0|H3|수용 기준/.test(sheet));
check("범례에 완납·미납이 없다", !/완납|미납|확인필요/.test(legend), legend.slice(0, 60));
check("감사이력 안내가 없다", !/감사 이력/.test(sheet));
check("세션 바에 수업명이 중복되지 않는다", !sess.includes("출석부만 열림"), sess.slice(0, 60));

console.log("\n▌22. 상태별 요약과 [수업 종료 · 출석체크 제출]");
const tallyText = w.document.querySelector(".tchtally").textContent.replace(/\s+/g, " ").trim();
check("출석 n명 표시", /출석 \d+명/.test(tallyText), tallyText);
check("결석 n명 표시", /결석 \d+명/.test(tallyText), tallyText);
check("출석체크 미완료 n명 표시", /출석체크 미완료 \d+명/.test(tallyText), tallyText);
const doneBtn = w.document.getElementById("tchDone");
check("[수업 종료 · 출석체크 제출] 버튼이 있다", !!doneBtn && doneBtn.textContent.includes("수업 종료"));
check("상단 세션 바에도 같은 버튼이 있다",
      !!w.document.querySelector("[data-endclass]"),
      w.document.getElementById("session").textContent.slice(0, 60));

let asked = "", saved = null;
w.confirm = (m) => { asked = m; return false; };
doneBtn.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
await new Promise(r => setTimeout(r, 30));
check("확인 팝업이 뜬다", /제출하고 수업을 마칠까요/.test(asked), asked.slice(0, 60));
check("종료된다고 알려 준다", /다음 강사/.test(asked), asked.slice(-60));
check("팝업에 인원 요약이 들어간다", /출석 \d+명 · 결석 \d+명/.test(asked), asked.slice(0, 80));
check("취소하면 저장하지 않는다", saved === null);

/* 확인을 누르면 서버로 일괄 전송되는지 */
/* 데모 명단에는 memberNo 가 없다 — 서버에서 받은 명단에만 있다. 전송 테스트라 채워 준다. */
ev('CUR.rows.forEach((r,i) => { r.memberNo = "M" + String(100000 + i); })');
ev('SERVER.on = true; SERVER.token = "T"');
w.confirm = () => true;
w.alert = () => {};
w.fetch = (url, opt = {}) => {
  if (String(url).includes("/api/attendance")) saved = JSON.parse(opt.body);
  return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
};
ev("renderAll()");
w.document.getElementById("tchDone").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
await new Promise(r => setTimeout(r, 60));
check("확인하면 서버로 저장된다", !!saved, JSON.stringify(saved).slice(0, 80));
check("오늘 회차 전체를 한 번에 보낸다", saved && Array.isArray(saved.rows), saved ? typeof saved.rows : "-");
check("수업·회차·날짜가 실린다", saved && saved.classId && saved.roundNo && saved.sessionDate,
      saved ? `${saved.classId}/${saved.roundNo}/${saved.sessionDate}` : "-");
ev('SERVER.on = false; SERVER.token = null');
ev("leave()");

console.log("\n▌23. 관리자 화면은 그대로인가(회귀)");
w.fetch = () => Promise.reject(new Error("no network"));
ev(`enter({ kind:"staff", name:"김담당", role:"adm" })`);
ev(`CUR = CLASSES[0]`); ev("renderAll()");
const asheet = w.document.getElementById("sheetWrap").innerHTML;
check("관리자에게는 전화 뒷자리가 보인다", /\*\*\*\*-/.test(asheet));
check("관리자에게는 전 회차가 보인다", w.document.querySelectorAll("#sheetWrap thead th").length > 2,
      String(w.document.querySelectorAll("#sheetWrap thead th").length));
check("관리자 범례는 그대로", /완납/.test(w.document.querySelector(".legend").textContent));
check("관리자에게는 완료 버튼이 없다", !w.document.getElementById("tchDone"));
ev("leave()");


console.log("\n▌24. 강사 코드 — 서버에 저장되고 카드로 보인다");
const codeState = [
  { classId:"c1", className:"노래교실", day:"월", time:"10:00-11:00", tch:"박○○", code:"482913", issuedAt:"2026-08-31", exp:null, expired:false },
  { classId:"c2", className:"실버요가", day:"월", time:"14:00-15:00", tch:null, code:null, issuedAt:null, exp:null, expired:false },
];
let codeCalls = [];
w.fetch = (url, opt = {}) => {
  const u = String(url), method = opt.method || "GET";
  if(u.includes("/api/instructor-codes")){
    codeCalls.push({ u: u.split("/api")[1], method, body: opt.body ? JSON.parse(opt.body) : null });
    return Promise.resolve({ ok:true, json: () => Promise.resolve({ ok:true, codes: codeState }) });
  }
  return Promise.resolve({ ok:true, json: () => Promise.resolve({ ok:true, classes: [], admins: [], members: [] }) });
};
ev("leave()");
ev(`ME = { email:"kim@sample.example.org", institution:{ domain:"sample.example.org", name:"샘플복지관", status:"active", hasLogo:false } }`);
ev('SERVER.on = true; SERVER.token = "T"');
ev(`enter({ kind:"staff", name:"김담당", role:"adm" })`);
await new Promise(r => setTimeout(r, 80));

const codeBox = w.document.getElementById("codeTable");
check("서버에서 코드 현황을 받아 온다", codeCalls.some(c => c.method === "GET"),
      JSON.stringify(codeCalls.map(c => c.method + c.u)));
check("수업마다 카드가 하나씩", w.document.querySelectorAll(".codecard").length === 2,
      String(w.document.querySelectorAll(".codecard").length));
check("발급된 코드가 크게 보인다", !!codeBox.querySelector(".codecell.big") && codeBox.textContent.includes("482913"));
check("코드 없는 수업은 '코드 없음'", codeBox.textContent.includes("코드 없음"));
check("수업명·요일·시간·강사가 보인다", codeBox.textContent.includes("노래교실") && codeBox.textContent.includes("박○○"));

codeCalls = [];
const inp = codeBox.querySelector('[data-code-input="c2"]');
inp.value = "777123";
codeBox.querySelector('[data-code-set="c2"]').dispatchEvent(new w.MouseEvent("click", { bubbles:true }));
await new Promise(r => setTimeout(r, 60));
const put = codeCalls.find(c => c.method === "PUT");
check("지정하면 서버로 PUT", !!put, JSON.stringify(codeCalls));
check("수업과 코드가 실린다", put && put.body.classId === "c2" && put.body.code === "777123",
      put ? JSON.stringify(put.body) : "-");

codeCalls = [];
codeBox.querySelector('[data-code-issue="c2"]').dispatchEvent(new w.MouseEvent("click", { bubbles:true }));
await new Promise(r => setTimeout(r, 60));
const gen = codeCalls.find(c => c.method === "PUT");
check("임의 발급은 코드를 안 보낸다(서버가 만든다)", gen && gen.body.code === undefined, gen ? JSON.stringify(gen.body) : "-");

let copied = "";
w.navigator.clipboard = { writeText: (t) => { copied = t; return Promise.resolve(); } };
codeBox.querySelector('[data-code-sms="c1"]').dispatchEvent(new w.MouseEvent("click", { bubbles:true }));
check("강사 안내문에 주소가 들어간다", copied.includes("example.test"), copied.slice(0, 60));
check("안내문에 수업명과 코드가 들어간다", copied.includes("노래교실") && copied.includes("482913"));
check("안내문에 기관명이 들어간다", copied.includes("샘플복지관"));

codeCalls = [];
w.confirm = () => true;
codeBox.querySelector('[data-code-revoke="c1"]').dispatchEvent(new w.MouseEvent("click", { bubbles:true }));
await new Promise(r => setTimeout(r, 60));
check("폐기는 DELETE 로 나간다", codeCalls.some(c => c.method === "DELETE" && c.u.includes("c1")),
      JSON.stringify(codeCalls.map(c => c.method + c.u)));

console.log("\n▌25. ★ 강사가 로그인 없이 코드만으로 들어가고, 수업 종료로 넘긴다 (2026-09-01)");
ev("leave()");
ev('SERVER.on = false; SERVER.token = null');      /* 로그인하지 않은 상태 그대로 시작한다 */
let sessBody = null, sessAuth = "미확인", sessUrl = null, rosterAsked = null, sessOk = true;
const codeServer = (url, opt = {}) => {
  const u = String(url);
  if (u.includes("/instructor-codes/session")) {
    sessUrl = u;
    sessBody = JSON.parse(opt.body);
    sessAuth = (opt.headers || {}).Authorization || null;
    const cid = sessBody.classId;
    const cls = ev(`CLASSES.find(c => c.id === ${JSON.stringify(cid)})`) || {};
    return Promise.resolve({ ok: true, json: () => Promise.resolve(
      sessOk ? { ok: true, token: "PASS.TOKEN", classId: cid, className: cls.name,
                 tch: "박강사", day: cls.day, time: cls.time, place: "3층 강의실" }
             : { ok: false, error: "선택한 수업의 코드가 아닙니다." }) });
  }
  if (u.includes("/roster")) {
    rosterAsked = { url: u, auth: (opt.headers || {}).Authorization || null };
    const cid = sessBody ? sessBody.classId : "";
    const cls = ev(`CLASSES.find(c => c.id === ${JSON.stringify(cid)})`) || {};
    return Promise.resolve({ ok: true, json: () => Promise.resolve({
      ok: true, scope: "today",
      class: { id: cid, name: cls.name, day: cls.day, time: cls.time, place: "3층 강의실", cap: 15 },
      /* 서버는 강사에게 전화 뒷자리를 내려보내지 않는다 — phoneTail 없음이 정상 응답이다 */
      roster: [{ memberNo: "M100001", name: "김참여", history: [] },
               { memberNo: "M100002", name: "이참여", history: [] }],
    }) });
  }
  return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
};
w.fetch = codeServer;

const tchCard = w.document.querySelector("#todayCards [data-open]");
check("★ 로그인하지 않아도 카드를 누를 수 있다", !!tchCard);
tchCard.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
check("카드를 누르면 곧바로 코드 입력창", gateOpen());
w.document.getElementById("gateInput").value = "482913";
w.document.getElementById("gateOk").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
await new Promise(r => setTimeout(r, 150));

check("서버에 출입증을 요청한다", !!sessBody, JSON.stringify(sessBody));
check("수업과 코드를 함께 보낸다", sessBody && sessBody.classId && sessBody.code === "482913",
      JSON.stringify(sessBody));
check("★ 로그인 토큰 없이 보낸다", sessAuth === null, String(sessAuth));
/* 옛 경로(/api/instructor-codes/session)는 서버에서 안내 문구가 든 404 다. 그것을 계속 부르면
   화면이 "코드가 틀렸다" 처럼 (1/5) 를 붙여 보여 준다 — 현장에서 원인을 알 수 없는 실패가 된다. */
/* ★ 2026-09-11 — 워커 주소를 하드코딩하지 않는다. 그전에는 삭제된 원본(todaysconnection-api)을
   기대해 라이브가 정상인데도 빨강이었다. 정본의 API_BASE 에서 끌어오면 주소를 옮겨도 따라온다 —
   이 검사가 지키려는 것은 주소가 아니라 **경로**(/api/public/:slug/… 를 쓰는가)다. */
check("★ 기관 주소가 들어간 공개 경로로 보낸다",
      sessUrl === ev('API_BASE') + "/api/public/yh/instructor-codes/session",
      String(sessUrl));
check("받은 출입증으로 명단을 받는다", !!rosterAsked && rosterAsked.auth === "Bearer PASS.TOKEN",
      rosterAsked ? String(rosterAsked.auth) : "요청 없음");
check("출석부가 열린다", onlyVisible("page"), screenState());
check("강사 세션이다", ev("SESSION && SESSION.kind") === "tch");
check("★ 상단에 강사 이름이 뜬다", w.document.getElementById("session").textContent.includes("박강사"),
      w.document.getElementById("session").textContent.slice(0, 60));
check("서버 명단으로 바뀐다", ev("CUR.rows.length") === 2, String(ev("CUR.rows.length")));
check("강사 탭 1개", tabsShown() === 1, "탭 " + tabsShown() + "개");

/* ── 수업 종료 → 첫 화면. 다음 강사가 그 자리에서 이어 쓸 수 있어야 한다 ── */
let attPut = null;
w.fetch = (url, opt = {}) => {
  if (String(url).includes("/api/attendance")) {
    attPut = JSON.parse(opt.body);
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
  }
  return codeServer(url, opt);
};
ev('CUR.rows.forEach((r, i) => { r.hist[CUR.cur] = i === 0 ? "출석" : "결석"; })');
ev("renderAll()");
w.confirm = () => true; w.alert = () => {};
check("상단에 [수업 종료] 버튼이 있다", !!w.document.querySelector("[data-endclass]"));
w.document.querySelector("[data-endclass]").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
await new Promise(r => setTimeout(r, 150));
check("★ 상단 [수업 종료]로 출석이 제출된다", !!attPut && Array.isArray(attPut.rows),
      JSON.stringify(attPut).slice(0, 90));
check("★ 제출하면 첫 화면으로 돌아간다", onlyVisible("closed"), screenState());
check("★ 다음 강사용 안내문이 떠 있다", hintOn());
check("출입증이 지워진다", ev("SERVER.token") === null, String(ev("SERVER.token")));
check("앞사람 명단이 화면에 남지 않는다",
      w.document.getElementById("sheetWrap").innerHTML.trim() === "",
      w.document.getElementById("sheetWrap").innerHTML.slice(0, 40));

/* ── 코드가 틀렸을 때 ── */
sessOk = false; sessBody = null;
w.fetch = codeServer;
w.document.querySelector("#todayCards [data-open]").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
w.document.getElementById("gateInput").value = "000000";
w.document.getElementById("gateOk").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
await new Promise(r => setTimeout(r, 150));
check("틀리면 서버 문구를 보여 준다",
      /선택한 수업의 코드가 아닙니다/.test(w.document.getElementById("gateErr").textContent),
      w.document.getElementById("gateErr").textContent);
check("시도 횟수를 센다", /\(1\/5\)/.test(w.document.getElementById("gateErr").textContent));
check("틀리면 출석부가 안 열린다", !vis("page"), screenState());
ev("closeGate()"); ev("leave()");
ev('SERVER.on = false; SERVER.token = null');

console.log("\n▌26. 로컬 폴더 연동 — 폴더를 고르면 양식이 만들어지는가");
/* jsdom 에는 File System Access API 가 없다. 가짜 폴더 handle 을 심어
   "무엇을 어떤 이름으로 쓰는지"를 실제 코드 경로로 확인한다. */
/* 2026-09-02 동기화가 양방향이 되면서 이 가짜 폴더도 **읽을 수 있어야** 한다 —
   fsSyncNow 가 현재출석.xlsx 를 먼저 읽어 변경안을 만든다. 예전 대체물(텍스트만 이어 붙이던 것)로는
   엑셀(zip 바이트)을 되읽을 수 없어, 실제 Blob 으로 바꾸고 바이트를 그대로 보관한다. */
const written = new Map();   /* 이름 → 텍스트(기존 검사가 쓴다) */
const bytesOf = new Map();   /* 이름 → Uint8Array (엑셀 되읽기용) */
const RealBlob = globalThis.Blob;
w.Blob = RealBlob;

function fakeFile(fname){
  return {
    async createWritable(){
      const parts = [];
      return {
        async write(chunk){ parts.push(chunk); },
        async close(){
          const buf = new Uint8Array(await new RealBlob(parts).arrayBuffer());
          bytesOf.set(fname, buf);
          written.set(fname, new TextDecoder("utf-8", { ignoreBOM: true }).decode(buf));
        },
      };
    },
    async getFile(){
      const b = bytesOf.get(fname) || new Uint8Array();
      return { arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) };
    },
  };
}
function fakeDir(name){
  return {
    name,
    kind: "directory",
    async queryPermission(){ return "granted"; },
    async requestPermission(){ return "granted"; },
    async getFileHandle(fname, opts){
      /* create 없이 없는 파일을 열면 실제 브라우저처럼 던진다 — 첫 동기화에서 "아직 파일이
         없다"(되읽을 것이 없다)와 "파일이 깨졌다"(덮어쓰면 안 된다)를 코드가 구분해야 한다. */
      if(!(opts && opts.create) && !bytesOf.has(fname)){
        const e = new Error("파일 없음"); e.name = "NotFoundError"; throw e;
      }
      return fakeFile(fname);
    },
  };
}
w.showDirectoryPicker = async () => fakeDir("샘플복지관자료");
w.indexedDB = undefined;   /* IndexedDB 저장 실패해도 파일 쓰기는 되어야 한다 */

w.fetch = () => Promise.reject(new Error("no network"));
ev("leave()");
ev(`ME = { email:"kim@sample.example.org", institution:{ domain:"sample.example.org", name:"샘플복지관", status:"active", hasLogo:false } }`);
ev(`enter({ kind:"staff", name:"김담당", role:"adm" })`);

check("폴더 패널이 있다", !!w.document.getElementById("fsPick"));
check("처음엔 동기화 버튼이 잠겨 있다", w.document.getElementById("fsSync").disabled === true);

await ev(`fsPickFolder()`);
await new Promise(r => setTimeout(r, 80));

check("수업.csv 가 만들어진다", written.has("수업.csv"), [...written.keys()].join(", "));
check("참여자.csv 가 만들어진다", written.has("참여자.csv"));
check("출결.csv 가 만들어진다", written.has("출결.csv"));
check("읽어주세요.txt 가 만들어진다", written.has("읽어주세요.txt"));

const cls = written.get("수업.csv") || "";
check("엑셀용 BOM 이 붙는다", cls.charCodeAt(0) === 0xFEFF, "첫 글자 U+" + cls.charCodeAt(0).toString(16));
check("수업 머리글이 한국어다", cls.includes("수업명,요일,시간,장소"), cls.split("\r\n")[0].slice(0, 60));
check("실제 수업이 들어간다", cls.includes(ev("CLASSES[0].name")));

const mem = written.get("참여자.csv") || "";
check("참여자 머리글", mem.includes("회원번호,이름,수업ID,수업명"));
check("참여자 이름이 들어간다", mem.includes(ev("CLASSES[0].rows[0].name")));
check("★ 전화번호가 파일에 없다", !/\b01[016-9][- ]?\d{3,4}[- ]?\d{4}\b/.test(mem) && !/phone/i.test(mem));

const att = written.get("출결.csv") || "";
check("출결 머리글", att.includes("날짜,회차,수업ID,수업명,회원번호,이름,상태"));
check("회차 수만큼 줄이 생긴다",
      att.trim().split("\r\n").length - 1 === ev("CLASSES.reduce((a,c)=>a+c.rows.length*c.dates.length,0)"),
      String(att.trim().split("\r\n").length - 1));

const rd = written.get("읽어주세요.txt") || "";
check("설명서에 기관명이 들어간다", rd.includes("샘플복지관"));
check("설명서가 실명 보관을 경고한다", /실명이 들어 있습니다/.test(rd));
/* 2026-09-02 — 예전에는 "폴더에서 고친 내용은 덮어써집니다" 를 확인했다. 동기화가 양방향이
   되면서 그 문구 자체가 거짓이 됐다. 대신 **어느 파일을 고쳐야 하는지**가 적혀 있는지 본다. */
check("설명서가 고칠 파일을 알려 준다", /현재출석\.xlsx/.test(rd) && /고치실 파일/.test(rd));
check("설명서가 CSV 는 사본임을 알려 준다", /사본|올라가지 않습니다/.test(rd));
check("설명서가 백업 시트를 알려 준다", /백업/.test(rd));
check("설명서가 수업ID·회원번호를 지우지 말라고 한다", /수업ID·회원번호 열은 지우지/.test(rd));

check("연결 뒤 동기화 버튼이 열린다", w.document.getElementById("fsSync").disabled === false);
check("상태에 폴더 이름이 뜬다", w.document.getElementById("fsState").textContent.includes("샘플복지관자료"),
      w.document.getElementById("fsState").textContent);
check("저장 결과가 화면에 보고된다", !w.document.getElementById("fsLog").hidden);

console.log("\n▌27. 동기화와 연결 해제");
written.clear();
await ev(`fsSyncNow()`);
await new Promise(r => setTimeout(r, 200));
check("동기화하면 파일이 다시 쓰인다", written.size === 5, [...written.keys()].join(", "));
check("상호 동기화용 통합문서도 쓰인다", written.has("현재출석.xlsx"), [...written.keys()].join(", "));
check("고친 것이 없으면 확인 창을 띄우지 않는다", w.document.getElementById("fsPlan").hidden === true,
      w.document.getElementById("fsPlan").textContent.slice(0, 80));
check("되읽기에 오류가 없다", w.document.getElementById("fsErr").textContent === "",
      w.document.getElementById("fsErr").textContent);

/* ★ 되읽기의 핵심 — 폴더의 엑셀을 고쳐 두면 [동기화]가 그것을 읽어 **확인 창**을 띄우는가.
   여기서 멈추지 않고 바로 반영해 버리면, 필터 걸고 저장한 파일 하나가 기관 데이터를 무너뜨린다. */
const wb = await ev(`(async () => await xlsxParse(await (await fsHandle.getFileHandle("현재출석.xlsx")).getFile().then(f => f.arrayBuffer())))()`);
const clsRows = wb.get("수업");
clsRows[1][1] = clsRows[1][1] + "(변경)";      /* 첫 수업의 이름을 사람이 고친 것으로 친다 */
w.__edited = [
  { name: "수업",   rows: clsRows },
  { name: "참여자", rows: wb.get("참여자") },
  { name: "출결",   rows: wb.get("출결") },
];
await ev(`(async () => {
  const fh = await fsHandle.getFileHandle("현재출석.xlsx", { create: true });
  const wr = await fh.createWritable();
  await wr.write(xlsxBlob(window.__edited));
  await wr.close();
})()`);
written.clear();
await ev(`fsSyncNow()`);
await new Promise(r => setTimeout(r, 250));
check("★ 폴더에서 고친 것을 읽어 확인 창을 띄운다", w.document.getElementById("fsPlan").hidden === false,
      w.document.getElementById("fsErr").textContent || "(창이 뜨지 않음)");
check("무엇이 바뀌는지 적혀 있다", /수업명/.test(w.document.getElementById("fsPlan").textContent),
      w.document.getElementById("fsPlan").textContent.slice(0, 120));
check("★ 확인 전에는 파일을 다시 쓰지 않는다", written.size === 0, [...written.keys()].join(", "));
check("★ 확인 전에는 화면 데이터도 바뀌지 않는다", !/\(변경\)/.test(ev("CLASSES[0].name")), ev("CLASSES[0].name"));

await ev(`fsApplyNow()`);
await new Promise(r => setTimeout(r, 250));
check("반영하면 화면에 들어온다", /\(변경\)/.test(ev("CLASSES[0].name")), ev("CLASSES[0].name"));
check("반영 뒤 파일을 다시 쓴다", written.has("현재출석.xlsx"), [...written.keys()].join(", "));
check("확인 창은 닫힌다", w.document.getElementById("fsPlan").hidden === true);
const wb2 = await ev(`(async () => await xlsxParse(await (await fsHandle.getFileHandle("현재출석.xlsx")).getFile().then(f => f.arrayBuffer())))()`);
check("★ 직전 내용이 백업 시트로 남는다", [...wb2.keys()].some(n => n.startsWith("백업 ")), [...wb2.keys()].join(", "));
check("현재본 세 시트는 그대로 있다", ["수업","참여자","출결"].every(n => wb2.has(n)), [...wb2.keys()].join(", "));
w.confirm = () => true;
await ev(`fsUnlink()`);
await new Promise(r => setTimeout(r, 40));
check("해제하면 동기화가 잠긴다", w.document.getElementById("fsSync").disabled === true);
check("해제 상태 문구", w.document.getElementById("fsState").textContent.includes("연결되지 않았"),
      w.document.getElementById("fsState").textContent);

console.log("\n▌28. 지원하지 않는 브라우저");
check("개발자 모드에는 폴더 패널이 없다", !MODES_devHasFolder());
function MODES_devHasFolder(){ return ev(`MODES.dev.tabs.includes("t6")`); }
ev("leave()");


console.log("\n▌29. ★ 서버 연동 중에 폴더 저장 (실제로 났던 버그 재현)");
/* 재현 조건: SERVER.on 이면 fsExport 가 loadFromServer() 를 부르고, 그것이
   renderAll → renderAdmin → fsRestore 를 불러 fsHandle 을 비웠다.
   그 뒤 fsWrite(null) 이 돌아 "Cannot read properties of null" 로 죽었다. */
const w2 = new Map();
const w2b = new Map();
w.Blob = RealBlob;
w.showDirectoryPicker = async () => ({
  name: "기관자료", kind: "directory",
  async queryPermission(){ return "granted"; },
  async requestPermission(){ return "granted"; },
  async getFileHandle(n, o){
    if(!(o && o.create) && !w2b.has(n)){ const e = new Error("파일 없음"); e.name = "NotFoundError"; throw e; }
    return {
      async createWritable(){
        const parts = [];
        return { async write(x){ parts.push(x); },
                 async close(){ const b = new Uint8Array(await new RealBlob(parts).arrayBuffer());
                                w2b.set(n, b); w2.set(n, new TextDecoder("utf-8", { ignoreBOM: true }).decode(b)); } };
      },
      async getFile(){ const b = w2b.get(n) || new Uint8Array();
        return { arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }; },
    };
  },
});
/* IndexedDB 를 살려 둔다 — 실제 브라우저와 같은 조건으로 경합을 만든다 */
const store = new Map();
w.indexedDB = {
  open(){ const req = {}; setTimeout(() => {
    req.result = { transaction(){ return { objectStore(){ return {
      get(k){ const r = {}; setTimeout(() => { r.result = store.get(k); r.onsuccess && r.onsuccess(); }, 0); return r; },
      put(v, k){ const r = {}; setTimeout(() => { store.set(k, v); r.onsuccess && r.onsuccess(); }, 0); return r; },
      delete(k){ const r = {}; setTimeout(() => { store.delete(k); r.onsuccess && r.onsuccess(); }, 0); return r; },
    }; } }; } };
    req.onsuccess && req.onsuccess(); }, 0); return req; },
};

ev("leave()");
ev(`ME = { email:"kim@sample.example.org", institution:{ domain:"sample.example.org", name:"샘플복지관", status:"active", hasLogo:false } }`);
ev('SERVER.on = true; SERVER.token = "T"');
/* loadFromServer 가 실제로 돌게 한다 — 수업을 하나 돌려주면 renderAll 까지 이어진다 */
w.fetch = (url) => {
  const u = String(url);
  const j = (o) => Promise.resolve({ ok:true, json: () => Promise.resolve(Object.assign({ ok:true }, o)) });
  if(u.includes("/roster")) return j({ roster: [], scope: "all" });
  if(u.includes("/api/classes")) return j({ classes: [
    { id:"c1", name:"노래교실", day:"월", time:"10:00-11:00", place:"2층", cap:15 } ] });
  if(u.includes("/api/instructor-codes")) return j({ codes: [] });
  return j({ admins: [], members: [] });
};
ev(`enter({ kind:"staff", name:"김담당", role:"adm" })`);
await new Promise(r => setTimeout(r, 100));

let fsError = "";
await ev(`fsPickFolder()`);
await new Promise(r => setTimeout(r, 200));
fsError = w.document.getElementById("fsErr").textContent;

check("★ 폴더 연결이 오류 없이 끝난다", !/Cannot read|null/.test(fsError), fsError || "(오류 없음)");
check("파일이 실제로 저장된다", w2.size === 5, [...w2.keys()].join(", ") || "(없음)");   /* CSV 4개 + 현재출석.xlsx */
check("폴더 연결이 유지된다", ev("!!fsHandle"), "fsHandle=" + ev("String(fsHandle && fsHandle.name)"));
check("동기화 버튼이 열린다", w.document.getElementById("fsSync").disabled === false);

/* 관리자 콘솔이 다시 그려져도 연결이 살아 있어야 한다 */
w2.clear();
ev("renderAdmin()");
await new Promise(r => setTimeout(r, 80));
check("콘솔을 다시 그려도 연결이 유지된다", ev("!!fsHandle"));
await ev(`fsSyncNow()`);
await new Promise(r => setTimeout(r, 200));
check("그 뒤 동기화도 성공한다", w2.size === 5, [...w2.keys()].join(", ") || "(없음)");
check("동기화에 오류 문구가 없다", !w.document.getElementById("fsErr").textContent,
      w.document.getElementById("fsErr").textContent);
ev('SERVER.on = false; SERVER.token = null');
ev("leave()");

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══\n`);
process.exit(fail ? 1 : 0);
