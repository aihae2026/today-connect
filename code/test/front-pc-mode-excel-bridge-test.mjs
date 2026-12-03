/*
 * PC 원본 모드 — 엑셀 버튼의 브릿지 위임(설계안 §5-1·§5-4 · 부록 F)
 *
 *  ① pc 모드 + PC 연결: [전체 내려받기] → POST /bridge/folder-sync {scope:'all'} → GET /bridge/file/현재출석.xlsx → downloadBlob
 *  ② plan 이 있으면 파일을 주지 않고 "PC 프로그램에서 확인하세요"(계획 요약)
 *  ③ [파일 올리기] → PUT /bridge/file/현재출석.xlsx → folder-sync {scope:'term'} (웹은 변경안을 만들지 않는다)
 *  ④ [폴더 동기화] → folder-sync 만
 *  ⑤ 127.0.0.1 응답 없음 → "PC 프로그램을 켜 주세요"
 *  ⑥ server 모드 + PC 연결 → 브릿지를 부르지 않고 현행 웹 엑셀(xlsxBlob) 그대로
 *  ⑦ pc 모드인데 PC 연결 없음(태블릿) → 현행 웹 엑셀(Q15: 서버 현재 학기 보기용)
 *  ⑧ pc-migrating → 위임하지 않는다
 *
 * 실행: node test/front-pc-mode-excel-bridge-test.mjs
 */
import { open, baseResponder, CLS, makeOk, tick } from "./front-pc-mode-_harness.mjs";

const { ok, section, done } = makeOk();
const REC = { pc: true, port: 4321, token: "t".repeat(43), name: "기관 PC 자료 폴더" };
const B = (p) => `http://127.0.0.1:4321/bridge${p}`;
const roster = { c1: [{ memberNo: "M001", name: "가나다", history: [] }] };

function setup({ mode, folder = true, bridge = "up", plan = null }) {
  const h = open();
  const calls = [];
  const fileBytes = Buffer.from("PK\u0003\u0004fake-xlsx-from-pc");
  h.respond(baseResponder({ mode, classes: [CLS()], rosters: roster, extra: (req) => {
    if (!req.url.startsWith("http://127.0.0.1:")) return null;
    calls.push(req);
    if (bridge === "down") return { reject: "ECONNREFUSED" };
    if (req.url.startsWith(B("/folder-sync"))) return { status: 200, body: { ok: true, plan } };
    if (req.url.startsWith(B("/file/")) && req.method === "GET") return { status: 200, body: { ok: true, version: "v1", data: fileBytes.toString("base64") } };
    if (req.url.startsWith(B("/file/")) && req.method === "PUT") return { status: 200, body: { ok: true, version: "v2" } };
    if (req.url.startsWith(B("/status"))) return { status: 200, body: { ok: true, slug: "sample", 폴더: "C:\\\\tc", mode: "pc" } };
    return { status: 404, body: { ok: false, error: "no", missing: true } };
  } }));
  h.T.installAdmin([CLS()], roster);
  h.T.setMode(mode);
  if (folder) h.T.setPcFolder(REC); else h.T.clearFolder();
  const downloads = [];
  h.w.downloadBlob = (blob, name) => { downloads.push({ name, blob }); return "download"; };
  return { ...h, calls, downloads, fileBytes };
}

section("① pc 모드 + PC 연결 — [전체 내려받기] 는 브릿지에 위임");
{
  const { T, calls, downloads, fileBytes, confirms, requests } = setup({ mode: "pc" });
  ok("xlBridgeReady", T.bridgeReady() === true);
  await T.wbExport();
  ok("★ 동의창을 띄운다(이름·회원번호)", /참여자 이름과 회원번호|이름·회원번호/.test(confirms.at(-1) || ""), confirms.at(-1));
  const fsync = calls.find((c) => c.url.startsWith(B("/folder-sync")));
  ok("★ POST /bridge/folder-sync {scope:'all'} + Bearer + slug", !!fsync && fsync.method === "POST" && fsync.body && fsync.body.scope === "all"
     && /slug=sample/.test(fsync.url) && /^Bearer t{43}$/.test(fsync.headers.Authorization || ""), fsync && JSON.stringify([fsync.url, fsync.body, fsync.headers]));
  const file = calls.find((c) => c.url.startsWith(B("/file/")) && c.method === "GET");
  ok("★ 그 다음 GET /bridge/file/현재출석.xlsx", !!file && decodeURIComponent(file.url).includes("/file/현재출석.xlsx"), file && file.url);
  ok("★ PC 가 만든 바이트를 그대로 내려준다", downloads.length === 1 && Buffer.from(await downloads[0].blob.arrayBuffer()).equals(fileBytes) && /_전체_/.test(downloads[0].name), downloads[0] && downloads[0].name);
  ok("★ 서버 /api/classes 를 다시 받지 않았다(원본은 PC)", !requests.some((q) => q.url.endsWith("/api/classes") && q.method === "GET" && calls.length && requests.indexOf(q) > requests.indexOf(fsync)));
  ok("안내문: 원본 PC 가 만든 전체 기간 파일", /원본 PC 가 방금 만든 전체 기간 파일/.test(T.text("wbMsg") || ""), T.text("wbMsg"));
}

section("② plan 이 있으면 파일을 주지 않는다");
{
  const { T, calls, downloads } = setup({ mode: "pc", plan: { adds: [1, 2], changes: [1], deletes: [], webChanged: [1], openInPc: true } });
  await T.wbExport();
  ok("★ folder-sync 뒤 파일을 받지 않았다", calls.some((c) => c.url.startsWith(B("/folder-sync"))) && !calls.some((c) => c.url.startsWith(B("/file/"))) && downloads.length === 0);
  ok("★ 'PC 프로그램에서 확인하세요' + 계획 요약", /PC 프로그램에서 확인하세요/.test(T.text("wbMsg") || "") && /추가 2 · 변경 1 · 삭제 후보 0 · 엑셀 만든 뒤 웹에서 바뀐 칸 1\)/.test(T.text("wbMsg") || ""), T.text("wbMsg"));
  ok("rosterDrops·bad 가 0 이면 표시하지 않는다", !/명단에서 빠짐|건너뛴 항목/.test(T.text("wbMsg") || ""), T.text("wbMsg"));
}

section("②-2 계획 요약에 명단 탈락(rosterDrops)·건너뜀(bad)도 보인다");
{
  const { T } = setup({ mode: "pc", plan: { adds: 0, changes: 1, deletes: 0, rosterDrops: 3, webChanged: 0, bad: 2, openInPc: true } });
  await T.wbExport();
  ok("★ 명단에서 빠짐 3명 · 건너뛴 항목 2건", /추가 0 · 변경 1 · 삭제 후보 0 · 명단에서 빠짐 3명 · 건너뛴 항목 2건/.test(T.text("wbMsg") || ""), T.text("wbMsg"));
}

section("③ [파일 올리기] → PUT /bridge/file + folder-sync");
{
  const { T, w, calls } = setup({ mode: "pc" });
  const file = { name: "오늘의연결_고침.xlsx", size: 1234, arrayBuffer: async () => new Uint8Array([80, 75, 3, 4, 9]).buffer };
  await T.wbImport(file);
  const put = calls.find((c) => c.url.startsWith(B("/file/")) && c.method === "PUT");
  ok("★ PUT /bridge/file/현재출석.xlsx (X-TC-Version 동봉)", !!put && decodeURIComponent(put.url).includes("/file/현재출석.xlsx") && put.headers["X-TC-Version"] === "v1", put && JSON.stringify(put.headers));
  const fsync = calls.find((c) => c.url.startsWith(B("/folder-sync")));
  ok("★ 이어서 folder-sync {scope:'term'}", !!fsync && fsync.body.scope === "term" && calls.indexOf(put) < calls.indexOf(fsync));
  ok("★ 웹 변경안 상자는 열리지 않는다(PC 화면에서)", w.document.getElementById("wbPlan").hidden === true);
  ok("안내문", /PC 폴더에 올렸습니다/.test(T.text("wbMsg") || "") && /변경할 것이 없었습니다|PC 프로그램에서 확인하세요/.test(T.text("wbMsg") || ""), T.text("wbMsg"));
}

section("④ [폴더 동기화] → folder-sync 만");
{
  const { T, w, calls, requests } = setup({ mode: "pc" });
  await T.fsSync();
  ok("★ folder-sync 한 번 · 파일 읽기 없음", calls.filter((c) => c.url.startsWith(B("/folder-sync"))).length === 1 && !calls.some((c) => c.url.startsWith(B("/file/"))));
  ok("★ 서버 /api/classes 재조회 없음(웹이 변경안을 만들지 않는다)", !requests.some((q) => q.url.endsWith("/api/classes") && q.method === "GET"));
  ok("로그에 결과", /폴더 파일\(현재출석.xlsx·CSV\)을 다시 만들었습니다|PC 프로그램에서 확인하세요/.test(w.document.getElementById("fsLog").textContent), w.document.getElementById("fsLog").textContent);
  ok("폴더 패널 버튼 문구 복구", T.text("fsSync") === "지금 동기화");
}

section("⑤ 127.0.0.1 응답 없음 → PC 프로그램을 켜 주세요");
{
  const { T, w, downloads } = setup({ mode: "pc", bridge: "down" });
  await T.wbExport();
  ok("★ 내려받기 — 안내", /PC 프로그램을 켜 주세요/.test(T.text("wbErr") || "") && downloads.length === 0, T.text("wbErr"));
  await T.wbImport({ name: "x.xlsx", size: 10, arrayBuffer: async () => new Uint8Array([1]).buffer });
  ok("★ 올리기 — 안내", /PC 프로그램을 켜 주세요/.test(T.text("wbErr") || ""), T.text("wbErr"));
  await T.fsSync();
  ok("★ 폴더 동기화 — 안내", /PC 프로그램을 켜 주세요/.test(w.document.getElementById("fsErr").textContent), w.document.getElementById("fsErr").textContent);
  ok("버튼이 다시 눌린다(잠금 해제)", !w.document.getElementById("wbExport").disabled && !w.document.getElementById("wbPick").disabled);
}

section("⑥ server 모드 + PC 연결 — 브릿지를 부르지 않는다(현행 웹 엑셀)");
{
  const { T, calls, downloads } = setup({ mode: "server" });
  ok("xlBridgeReady = false", T.bridgeReady() === false);
  await T.wbExport();
  ok("★ 127.0.0.1 호출 0건", calls.length === 0, JSON.stringify(calls.map((c) => c.url)));
  ok("★ 웹이 만든 xlsx 를 내려준다(PK 머리 · 전체_ 아님)", downloads.length === 1 && Buffer.from(await downloads[0].blob.arrayBuffer()).subarray(0, 2).toString() === "PK" && !/_전체_/.test(downloads[0].name), downloads[0] && downloads[0].name);
  ok("안내문은 현행(\"을 내려받았습니다\")", /내려받았습니다/.test(T.text("wbMsg") || "") && !/원본 PC/.test(T.text("wbMsg") || ""), T.text("wbMsg"));
}

section("⑦ pc 모드인데 PC 연결 없음(태블릿) — 현행 웹 엑셀(Q15)");
{
  const { T, calls, downloads } = setup({ mode: "pc", folder: false });
  ok("xlBridgeReady = false", T.bridgeReady() === false);
  await T.wbExport();
  ok("★ 127.0.0.1 호출 0건 · 웹 xlsx", calls.length === 0 && downloads.length === 1);
}

section("⑧ pc-migrating — 아직 위임하지 않는다");
{
  const { T, calls, downloads } = setup({ mode: "pc-migrating" });
  ok("xlBridgeReady = false", T.bridgeReady() === false);
  await T.wbExport();
  ok("★ 127.0.0.1 호출 0건 · 웹 xlsx", calls.length === 0 && downloads.length === 1);
}

section("모듈이 안 실려도 화면은 뜬다(옛 셸 캐시) — 엑셀 버튼만 안내");
{
  const { T, w, errors } = open({ xlsx: false });
  ok("★ 정본이 오류 없이 뜬다(tc-xlsx.js 없이)", errors.length === 0, errors.join(" | "));
  const h = open({ xlsx: false });
  h.respond(baseResponder({ mode: "server", classes: [CLS()], rosters: roster }));
  h.T.installAdmin([CLS()], roster);
  await h.T.wbExport();
  ok("★ [전체 내려받기] 가 모듈 없음 안내를 띄우고 멈춘다", /엑셀 모듈\(tc-xlsx.js\)을 받지 못해/.test(h.T.text("wbErr") || ""), h.T.text("wbErr"));
  ok("★ 그리는 중에 쓰는 이름은 모듈 없이도 같은 글자(현재출석.xlsx · 참여자)", w.eval("xlName()") === "현재출석.xlsx" && w.eval("xlSheetMem()") === "참여자");
  ok("xlModuleReady 가 모듈 유무를 맞게 말한다", h.w.eval("xlModuleReady()") === false && open().w.eval("xlModuleReady()") === true);
  void T;
}

done("front-pc-mode-excel-bridge");
