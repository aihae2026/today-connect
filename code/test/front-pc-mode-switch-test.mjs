/*
 * 원본 PC 전환 동작(관리자 · 2026-10-14 PM 결정) — 보안 탭 pcSwitchCard
 *  · 노출: 관리자 + GET /api/admin/pc-mode 성공일 때만. server → [전환 시작]만 · pc-migrating → [새 승인 코드 받기]·[전환 취소] ·
 *    pc → [원본 PC 교체](설치 ID) + "운영자 절차" 안내. 옛 워커(404)·관리자 아님 → 숨김.
 *  · 확인창: 기관명 포함, 의미(개입 기록·되돌리기) 설명. 취소하면 요청 0건.
 *  · 응답: 승인 코드·만료 표시·복사 · cancel 409 PC_MODE_DONE · replace 409 PC_INSTALL_SAME/REQUIRED 문구.
 * 실행: node test/front-pc-mode-switch-test.mjs
 */
import { open, baseResponder, CLS, makeOk, tick } from "./front-pc-mode-_harness.mjs";

const { ok, section, done } = makeOk();
const $ = (w, id) => w.document.getElementById(id);
/* 보안 탭 자체는 열지 않았으므로 카드 안쪽(pcSwitchCard 까지)만 본다 */
const vis = (w, id) => { let e = $(w, id); if (!e) return false; for (; e; e = e.parentElement) { if (e.hidden) return false; if (e.id === "pcSwitchCard") return true; } return true; };

function setup({ mode = "server", replaceErr = null, cancelErr = null } = {}) {
  const h = open();
  const st = { mode };
  h.respond(baseResponder({ extra: (req) => {
    const u = req.url;
    if (u.endsWith("/api/admin/pc-mode") && req.method === "GET") return { status: 200, body: { ok: true, mode: st.mode, available: true, pcBound: st.mode === "pc", tablesReady: true, pendingHandover: [] } };
    if (u.endsWith("/api/admin/pc-mode/start")) { st.mode = "pc-migrating"; return { status: 200, body: { ok: true, approvalCode: "12345678", mode: "pc-migrating", expiresAt: new Date(Date.now() + 30 * 60e3).toISOString() } }; }
    if (u.endsWith("/api/admin/pc-mode/cancel")) { if (cancelErr) return { status: 409, body: { ok: false, code: cancelErr, error: "이미 원본 PC 모드입니다(이행 완료). … 운영자 절차로 진행하십시오." } }; st.mode = "server"; return { status: 200, body: { ok: true, mode: "server", purgedEvents: 3, cancelledHandovers: ["c9", "c8"] } }; }
    if (u.endsWith("/api/admin/pc-mode/replace")) { if (replaceErr) return { status: replaceErr === "PC_INSTALL_SAME" ? 409 : 400, body: { ok: false, code: replaceErr, error: "서버 문구" } }; return { status: 200, body: { ok: true, mode: "pc", pcBound: true } }; }
    return null;
  } }));
  h.T.installAdmin([CLS()], {});
  return { ...h, st };
}

section("server 모드 — [원본 PC로 전환 시작]만, 확인창(기관명·의미) → 승인 코드 표시");
{
  const { T, w, confirms, requests, answer } = setup();
  await T.loadPcMode(); await tick();
  ok("★ 카드 보임 · [전환 시작]만", vis(w, "pcSwitchCard") && vis(w, "pcStartBtn") && !vis(w, "pcCancelBtn") && !vis(w, "pcReplaceBox") && !vis(w, "pcCodeBox"));
  ok("상태 띠(pcModeCard)는 server 모드라 숨김 그대로", $(w, "pcModeCard").hidden === true);
  answer(false); T.click("#pcStartBtn"); await tick();
  ok("★ 확인창을 거절하면 요청 0건", !requests.some((r) => r.url.endsWith("/pc-mode/start")));
  ok("★ 확인창에 기관명·의미(개입 기록·되돌리기)", /\[테스트기관\]/.test(confirms[0] || "") && /개입 기록/.test(confirms[0]) && /전환 취소/.test(confirms[0]), confirms[0]);
  answer(true); T.click("#pcStartBtn"); await tick(120);
  ok("★ POST /api/admin/pc-mode/start", requests.some((r) => r.url.endsWith("/pc-mode/start") && r.method === "POST"));
  ok("★ 승인 코드·만료·이행 명령 안내 표시(카드 안의 보이는 <code> 에)", vis(w, "pcCodeBox") && T.text("pcSwitchCode") === "12345678" && w.document.querySelector("#pcCodeBox #pcSwitchCode")?.textContent === "12345678" && !w.document.getElementById("pcCode").value && /approval-code/.test(T.text("pcCodeHint")) && /유효/.test(T.text("pcCodeHint")), T.text("pcCodeHint"));
  ok("★ 전환 중: [새 승인 코드 받기]·[전환 취소]", T.mode() === "pc-migrating" && T.text("pcStartBtn") === "새 승인 코드 받기" && vis(w, "pcCancelBtn") && !vis(w, "pcReplaceBox"));
  let copied = null; w.navigator.clipboard = { writeText: (v) => { copied = v; return Promise.resolve(); } };
  T.click("#pcCodeCopy"); ok("복사 버튼", copied === "12345678");
  ok("승인 코드는 저장소에 남기지 않는다", !JSON.stringify(T.store() || {}).includes("12345678") && !w.localStorage.getItem("x") && !Object.keys(w.localStorage).some((k) => (w.localStorage.getItem(k) || "").includes("12345678")));

  section("pc-migrating — [전환 취소] 확인창(기관명·손실 없음) → server");
  T.click("#pcCancelBtn"); await tick(120);
  const cc = confirms.find((c) => /전환을 취소/.test(c)) || "";
  ok("★ 취소 확인창: 기관명·웹 저장은 남음", /\[테스트기관\]/.test(cc) && /서버에 그대로 남습니다/.test(cc), cc);
  ok("★ 취소 응답의 실행 안 된 수업 삭제 안내", /수업 삭제 2건은 실행되지 않았습니다/.test(T.text("pcSwitchMsg")) && /다시 삭제/.test(T.text("pcSwitchMsg")), T.text("pcSwitchMsg"));
  ok("★ POST cancel → server · 코드 숨김 · [전환 시작]", requests.some((r) => r.url.endsWith("/pc-mode/cancel")) && T.mode() === "server" && !vis(w, "pcCodeBox") && T.text("pcStartBtn") === "원본 PC로 전환 시작" && !vis(w, "pcCancelBtn"));
}

section("pc-migrating 인데 그 사이 이행 완료 — 취소 409 PC_MODE_DONE 문구");
{
  const { T, w, respond } = setup({ mode: "pc-migrating", cancelErr: "PC_MODE_DONE" });
  await T.loadPcMode(); await tick();
  T.click("#pcCancelBtn"); await tick(120);
  ok("★ 오류 문구(운영자 절차)", /운영자 절차/.test(T.text("pcSwitchMsg")), T.text("pcSwitchMsg"));
}

section("pc 모드 — [원본 PC 교체](설치 ID) · 되돌리기는 운영자 절차 안내");
{
  const { T, w, requests, confirms } = setup({ mode: "pc" });
  await T.loadPcMode(); await tick();
  ok("★ 교체 칸만 · 전환 시작·취소 없음", vis(w, "pcReplaceBox") && !vis(w, "pcStartBtn") && !vis(w, "pcCancelBtn"));
  ok("★ 되돌리기는 운영자 절차 안내", /운영자 절차/.test(T.text("pcSwitchNote")));
  $(w, "pcReplaceId").value = "잘못된 값!";
  T.click("#pcReplaceBtn"); await tick();
  ok("★ 형식이 틀리면 요청 0건 · 문구", !requests.some((r) => r.url.endsWith("/pc-mode/replace")) && /설치 ID 형식/.test(T.text("pcSwitchMsg")));
  $(w, "pcReplaceId").value = "pc-0123456789abcdef";
  T.click("#pcReplaceBtn"); await tick(120);
  const rq = requests.find((r) => r.url.endsWith("/pc-mode/replace"));
  ok("★ 확인창(기관명·설치 ID) → POST replace {pcInstallId}", /\[테스트기관\]/.test(confirms.at(-1)) && confirms.at(-1).includes("pc-0123456789abcdef") && rq && rq.body.pcInstallId === "pc-0123456789abcdef");
  ok("성공 문구", /바꿨습니다/.test(T.text("pcSwitchMsg")));
}
for (const code of ["PC_INSTALL_SAME", "PC_INSTALL_REQUIRED"]) {
  const { T, w } = setup({ mode: "pc", replaceErr: code });
  await T.loadPcMode(); await tick();
  $(w, "pcReplaceId").value = "pc-abc";
  T.click("#pcReplaceBtn"); await tick(120);
  ok(`★ ${code} 문구`, code === "PC_INSTALL_SAME" ? /같은 설치 ID/.test(T.text("pcSwitchMsg")) : /설치 ID 형식/.test(T.text("pcSwitchMsg")), T.text("pcSwitchMsg"));
}

section("숨김 — 옛 워커(404) · 관리자 아님");
{
  const { T, w, respond } = open();
  respond(baseResponder({ mode: "server-old" }));
  T.installAdmin([CLS()], {});
  await T.loadPcMode(); await tick();
  ok("★ 옛 워커면 카드 숨김", $(w, "pcSwitchCard").hidden === true);
}
{
  const { T, w, respond } = open();
  respond(baseResponder({ mode: "server" }));
  T.installAdmin([CLS()], {});
  w.eval("SESSION.role = 'staff'");
  await T.loadPcMode(); await tick();
  ok("★ 관리자 아님 → 카드 숨김", $(w, "pcSwitchCard").hidden === true);
  w.eval("renderPcSwitch()");
  ok("다시 그려도 숨김", $(w, "pcSwitchCard").hidden === true);
  /* 같은 화면에서 관리자 상태를 읽은 뒤 직원으로 바뀐 경우(다른 계정 로그인)에도 숨긴다 */
  w.eval("SESSION.role = 'adm'"); await T.loadPcMode(); await tick();
  ok("관리자일 때는 보임(전제)", $(w, "pcSwitchCard").hidden === false);
  w.eval("SESSION.role = 'staff'; renderPcSwitch()");
  ok("★ 상태를 읽은 뒤 직원이 되면 숨김", $(w, "pcSwitchCard").hidden === true);
}

section("G2 — pc 모드: 이 브라우저를 PC 프로그램과 연결(웹 연결 코드) — 옛 #pFolder 경로는 숨겨져 있다");
{
  const { T, w, requests, respond } = setup({ mode: "pc" });
  respond(baseResponder({ mode: "pc", extra: (req) => {
    if (req.url.startsWith("http://127.0.0.1:4321/bridge/")) {
      if (req.url.includes("/folder-sync")) return { status: 200, body: { ok: true, plan: null, regenerated: { counts: {} } } };
      return { status: 200, body: { ok: true, slug: "sample", mode: "pc", 폴더: "C:\\tc" } };
    }
    if (req.url.endsWith("/api/admin/pc-mode")) return { status: 200, body: { ok: true, mode: "pc", available: true, pcBound: true, tablesReady: true, pendingHandover: [] } };
    return null;
  } }));
  await T.loadPcMode(); await tick();
  ok("★ pc 모드 카드에 연결 칸 · 미연결 상태 문구", vis(w, "pcBridgeBox") && /연결되지 않았습니다/.test(T.text("pcBridgeState")), T.text("pcBridgeState"));
  ok("옛 경로(#pFolder)는 화면에서 숨김(그래서 이 칸이 필요)", w.document.getElementById("pFolder").classList.contains("portable-hidden"));
  $(w, "pcBridgeCode").value = "엉터리";
  T.click("#pcBridgeConnect"); await tick(120);
  ok("★ 형식이 틀리면 카드에 오류 · 브릿지 요청 0건", /연결 코드를 붙여 넣어/.test(T.text("pcSwitchMsg")) && !requests.some((r) => r.url.startsWith("http://127.0.0.1")), T.text("pcSwitchMsg"));
  ok("저장 실패 시에도 숨은 입력에 코드 원문이 남지 않는다", $(w, "pcCode").value === "");
  ok("★ D4 실패해도 카드 입력칸을 비운다(오류 문구는 그대로)", $(w, "pcBridgeCode").value === "" && /연결 코드를 붙여 넣어/.test(T.text("pcSwitchMsg")));
  w.eval("idbSet = async () => true; idbGet = async () => null;");   /* jsdom 에는 IndexedDB 가 없다 — 저장 성공으로 흉내 */
  $(w, "pcBridgeCode").value = "4321." + "t".repeat(43);
  T.click("#pcBridgeConnect"); await tick(400);
  ok("★ 올바른 코드 → 연결(브릿지 호출 · 카드 상태 '연결돼 있습니다')", requests.some((r) => r.url.startsWith("http://127.0.0.1:4321/bridge/")) && /연결돼 있습니다/.test(T.text("pcBridgeState")) && /연결했습니다/.test(T.text("pcSwitchMsg")), T.text("pcSwitchMsg") + " | " + T.text("pcBridgeState"));
  ok("입력값은 지운다(코드 원문 남기지 않음)", $(w, "pcBridgeCode").value === "" && $(w, "pcCode").value === "");
}
{ const { T, w } = setup({ mode: "server" }); await T.loadPcMode(); await tick(); ok("server·전환 중에는 연결 칸 없음", !vis(w, "pcBridgeBox")); }

section("D4 — 형식은 맞는데 브릿지가 거절(토큰 틀림) → 오류 문구 남기고 입력칸 비움");
{
  const { T, w, respond } = setup({ mode: "pc" });
  respond(baseResponder({ mode: "pc", extra: (req) => {
    if (req.url.startsWith("http://127.0.0.1:4321/bridge/")) return { status: 401, body: { ok: false, error: "연결 코드가 맞지 않습니다(브릿지)." } };
    if (req.url.endsWith("/api/admin/pc-mode")) return { status: 200, body: { ok: true, mode: "pc", available: true, pcBound: true, tablesReady: true, pendingHandover: [] } };
    return null;
  } }));
  await T.loadPcMode(); await tick();
  w.eval("idbSet = async () => true; idbGet = async () => null;");
  $(w, "pcBridgeCode").value = "4321." + "x".repeat(43);
  T.click("#pcBridgeConnect"); await tick(300);
  ok("★ D4 브릿지 거절: 오류 문구 · 입력칸·숨은 입력 모두 비움 · 연결 안 됨", /맞지 않습니다/.test(T.text("pcSwitchMsg")) && $(w, "pcBridgeCode").value === "" && $(w, "pcCode").value === "" && /연결되지 않았습니다/.test(T.text("pcBridgeState")), T.text("pcSwitchMsg") + " | " + $(w, "pcBridgeCode").value);
}

section("D5 — 예전 직접 연결 폴더(FSA)가 PC 폴더와 다른 파일을 가져도 연결은 성공 · 이관 결과는 따로 안내 · 덮어쓰기 없음");
{
  const { T, w, requests, respond } = setup({ mode: "pc" });
  const b64 = (t) => Buffer.from(t).toString("base64");
  respond(baseResponder({ mode: "pc", extra: (req) => {
    const u = req.url;
    if (u.startsWith("http://127.0.0.1:4321/bridge/")) {
      if (u.includes("/folder-sync")) return { status: 200, body: { ok: true, plan: null, regenerated: { counts: {} } } };
      if (u.includes("/file/") && req.method === "PUT") return { status: 200, body: { ok: true, version: "v2" } };
      if (u.includes("/file/" + encodeURIComponent("수업.csv"))) return { status: 200, body: { ok: true, version: "v1", data: b64("PC-DIFFERENT") } };
      if (u.includes("/file/")) return { status: 404, body: { ok: false, missing: true, error: "없음" } };
      return { status: 200, body: { ok: true, slug: "sample", mode: "pc", 폴더: "C:\\tc" } };
    }
    if (u.endsWith("/api/admin/pc-mode")) return { status: 200, body: { ok: true, mode: "pc", available: true, pcBound: true, tablesReady: true, pendingHandover: [] } };
    return null;
  } }));
  await T.loadPcMode(); await tick();
  w.eval("idbSet = async () => true; idbGet = async () => null;");
  const files = { "수업.csv": "OLD-CLASSES", "출결.csv": "OLD-ATT" };
  w.__old = { pc: false, name: "옛폴더", queryPermission: async () => "granted", requestPermission: async () => "granted",
    getFileHandle: async (n) => { if (!(n in files)) { const e = new Error("nf"); e.name = "NotFoundError"; throw e; } return { getFile: async () => new w.Blob([files[n]]) }; } };
  w.eval("fsHandle = window.__old");
  $(w, "pcBridgeCode").value = "4321." + "t".repeat(43);
  T.click("#pcBridgeConnect"); await tick(500);
  const puts = requests.filter((r) => r.method === "PUT" && r.url.includes("/bridge/file/"));
  ok("★ D5 연결 성공(다른 파일이 있어도)", /연결돼 있습니다/.test(T.text("pcBridgeState")) && /연결했습니다/.test(T.text("pcSwitchMsg")), T.text("pcSwitchMsg") + " | " + T.text("pcBridgeState"));
  ok("★ D5 다른 파일(수업.csv)은 덮지 않음 · 없는 파일(출결.csv)만 복사", puts.length === 1 && puts[0].url.includes(encodeURIComponent("출결.csv")), puts.map((r) => decodeURIComponent(r.url)));
  ok("★ D5 이관 결과 안내(카드·폴더 칸) — 복사한 것과 옮기지 않은 것", /출결\.csv 을 PC 폴더로 복사/.test(T.text("pcSwitchMsg")) && /수업\.csv 은 PC 폴더에 같은 이름의 다른 파일/.test(T.text("pcSwitchMsg")) && $(w, "fsMigrateNote").hidden === false && /덮어쓰지 않았/.test(T.text("fsMigrateNote")), T.text("fsMigrateNote"));
  ok("fsErr 는 비어 있음(연결 실패로 읽히지 않게)", T.text("fsErr") === "", T.text("fsErr"));
}

section("사이트 설치본 — PC 원본 판 zip 이 올라와 있을 때만 [설치본 받기]를 그것으로(없으면 현행)");
for (const [label, resp, swap] of [["있음(zip)", { ok: true, ct: "application/zip" }, true], ["없음(404)", { ok: false, ct: "text/plain" }, false], ["폴백 HTML(200 text/html)", { ok: true, ct: "text/html" }, false], ["오프라인", null, false]]) {
  const { w } = open();
  const a = $(w, "agentDl");
  const before = a.getAttribute("href");
  w.fetch = async (u, o) => { if (!resp) throw new Error("offline"); return { ok: resp.ok, status: resp.ok ? 200 : 404, headers: { get: () => resp.ct } }; };
  await w.eval("checkPcInstallerReady()");
  ok(`★ ${label}`, swap ? a.getAttribute("href") === "/download/todaysconnection-pc-original-installer.zip" && /PC 원본/.test(a.textContent) && a.getAttribute("download") === "오늘의연결-PC원본-설치본.zip"
                          : a.getAttribute("href") === before && before === "/download/todaysconnection-sync-installer.zip", a.getAttribute("href"));
}

done("front-pc-mode-switch");
