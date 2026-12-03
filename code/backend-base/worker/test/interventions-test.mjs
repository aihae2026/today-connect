/*
 * 결석 개입 기록 계약 테스트 — 2026-09-08 신규.
 *
 * 여기서 지키려는 것은 "저장이 된다" 가 아니라 **서버에 조치 코드 말고는 아무것도 남지 않는다**
 * 그리고 **볼 수 있는 사람만 본다** 이다. 개입 기록은 "누가 왜 안 왔나" 에 닿는 기록이라
 * 새는 방향이 곧 사고다.
 *
 *   1. 관문 — 강사 출입증·비관리자·개발자는 전부 403
 *   2. 본문 화이트리스트 — memo 같은 키가 하나라도 있으면 400 (조용히 버리지 않는다)
 *   3. 조치 어휘 — 표에 CHECK 가 없으므로 워커가 유일한 방어선
 *   4. soft-delete — [취소]는 화면에서 사라지지만 export 에는 삭제:'Y' 로 나간다
 *   5. export 응답 키 집합 — 이름도 직원 이메일도 들어가지 않는다
 *   6. 하트비트가 30일 지난 취소분을 물리 삭제한다
 *   7. 수업을 지우면 개입 기록도 함께 지워진다(D1 이 FK 를 강제한다)
 *
 * 실행: cd backend-base/worker && node test/interventions-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { pickApp } from "./impl.mjs";
import { makeD1 } from "./d1-shim.mjs";
import { registerInterventionRoutes } from "../src/interventions.js";
import { registerExportRoutes } from "../src/export.js";
import { upsertClasses } from "../src/catalog.js";
import { registerInstitution, setupInstitution, saveSyncKey } from "../src/control.js";
import { issueSessionToken, issueClassPass } from "../src/auth.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(here, p), "utf8");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

/* 라우트와 **같은 방식**으로 KST 를 계산한다 — 로컬 날짜를 쓰면 자정 전후로만 깨지는
   테스트가 된다(그런 실패는 아무도 재현하지 못한다). */
const kst = (offsetDays = 0) =>
  new Date(Date.now() + 9 * 60 * 60 * 1000 + offsetDays * 86400000).toISOString().slice(0, 10);
const TODAY = kst(0);

// ── 환경: 컨트롤 DB + 기관 DB(DB_YH) ──────────────────────────────────────
const env = {
  CONTROL: makeD1(read("../../sql/schema-control.sql")),
  DB_YH: makeD1(read("../../sql/schema-d1.sql")),
  DEV_EMAIL_DOMAIN: "dev.example.org",
  SESSION_JWT_SECRET: "테스트전용-세션서명비밀-32자이상이어야한다-0123456789",
};

await registerInstitution(env, "pm@dev.example.org", "sample-test.or.kr", "yh");
await setupInstitution(env, "adm@sample-test.or.kr", "sample-test.or.kr", { name: "샘플테스트복지관" });

const raw = env.DB_YH._raw;
raw.exec(`
  INSERT INTO classes (id, name, day, time, cap) VALUES ('c1', '노래교실', '금', '10:00', 20);
  INSERT INTO classes (id, name, day, time, cap) VALUES ('c2', '실버요가', '금', '14:00', 15);
  INSERT INTO members (member_no, name) VALUES ('M001', '가나다');
  INSERT INTO members (member_no, name) VALUES ('M002', '라마바');
  INSERT INTO members (member_no, name) VALUES ('M003', '사아자');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (1, 'c1', 'M001', 'active');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (2, 'c1', 'M002', 'active');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (3, 'c2', 'M003', 'active');
`);

const partialApp = new Hono();
registerInterventionRoutes(partialApp);
registerExportRoutes(partialApp);
const app = await pickApp(() => partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */

const admToken = await issueSessionToken(env, { email: "adm@sample-test.or.kr", name: "관리자", provider: "test" });
const usrToken = await issueSessionToken(env, { email: "tch@sample-test.or.kr", name: "직원", provider: "test" });
/* 개발자 도메인 계정 — 기관이 없다(instId null). 기관 데이터 라우트는 D31 로 막힌다. */
const devToken = await issueSessionToken(env, { email: "ms@dev.example.org", name: "개발자", provider: "test" });

const instRow = env.CONTROL._raw.prepare("SELECT id FROM institutions WHERE domain = ?").get("sample-test.or.kr");

/* 강사 출입증 — 로그인 없이 코드로 들어온 강사. iss 가 달라 requireUser 를 통과하지 못한다. */
const tchPass = await issueClassPass(env, {
  instId: instRow.id, slug: "yh", classId: "c1", className: "노래교실", tch: "강사", by: "test", code: "246810",
});
/* [1-2] 출입증은 요청마다 기관 DB 의 지금 코드와 맞춰 본다 — 발급에 쓴 코드를 심어 둔다. */
env.DB_YH._raw.prepare("INSERT INTO instructor_codes (class_id, code) VALUES ('c1', '246810')").run();

/* 동기화 키 — 평문은 발급 응답에만 나가고 DB 에는 SHA-256 만 남는다(synckey.js).
   테스트는 그 관계를 그대로 흉내 낸다: 평문을 만들고, 해시를 컨트롤 DB 에 심는다. */
const SYNC_KEY = "tcsync_" + crypto.randomBytes(24).toString("base64url");
const keyHash = crypto.createHash("sha256").update(SYNC_KEY).digest("hex");
await saveSyncKey(env, instRow.id, keyHash, "adm@sample-test.or.kr");

// ── 요청 도구 ──────────────────────────────────────────────────────────────
async function call(method, url, { token, key, body } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = "Bearer " + token;
  if (key) headers.Authorization = "Bearer " + key;
  const res = await app.request(url, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, env);
  let json = null;
  try { json = await res.json(); } catch { /* 본문 없는 응답 */ }
  return { status: res.status, json: json || {} };
}
const post = (body, token = admToken) => call("POST", "/api/interventions", { token, body });
const get = (qs = "", token = admToken) => call("GET", "/api/interventions" + qs, { token });
const del = (id, token = admToken) => call("DELETE", "/api/interventions/" + id, { token });
const exportIv = (qs = "", key = SYNC_KEY) => call("GET", "/api/export/interventions" + qs, { key });

const countIv = () =>
  raw.prepare("SELECT count(*) AS n FROM absence_interventions").get().n;

// ── 1. 관문 ────────────────────────────────────────────────────────────────
section("1. 관리자만 — 강사·직원·개발자는 403");
let r = await get("", devToken);
ok("개발자 토큰 GET → 403", r.status === 403, `${r.status} ${r.json.error}`);
r = await post({ classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "유선연락" }, devToken);
ok("개발자 토큰 POST → 403", r.status === 403, `${r.status} ${r.json.error}`);
r = await post({ classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "유선연락" }, usrToken);
ok("비관리자(직원) POST → 403", r.status === 403, `${r.status} ${r.json.error}`);
/* 강사 출입증(코드 진입)은 iss 가 달라 **requireUser 자체를 통과하지 못한다** — 403(권한 없음)이
   아니라 그 앞단에서 끊긴다. 이 테스트 환경에는 Entra 설정이 없어 500(인증 미설정)이 오고,
   라이브에서는 같은 토큰이 401(토큰 검증 실패)이 된다. 어느 쪽이든 계약은 하나다:
   **이 토큰으로는 개입 기록이 만들어지지 않고, 라우트 본문에 닿지도 않는다.**
   (여기서 상태 코드 하나를 못 박으면 Entra 설정 유무에 따라 깨지는 테스트가 된다.) */
r = await post({ classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "유선연락" }, tchPass);
ok("강사 출입증 POST → 만들어지지 않는다", r.status >= 400, `${r.status} ${r.json.error}`);
ok("강사 출입증은 관문에서 끊긴다 — 라우트 본문에 닿지 않는다",
   !/조치는|이 반의 활성 등록|메모/.test(r.json.error || ""), r.json.error);
r = await get("", tchPass);
ok("강사 출입증 GET → 열리지 않는다", r.status >= 400, `${r.status} ${r.json.error}`);
ok("강사 출입증으로는 행이 하나도 생기지 않았다", countIv() === 0, String(countIv()));
r = await call("GET", "/api/interventions");
ok("토큰 없이 → 401", r.status === 401, `${r.status} ${r.json.error}`);

// ── 2. 본문 방어 ───────────────────────────────────────────────────────────
section("2. 본문 화이트리스트 — 메모가 실릴 자리가 없다");
r = await post({ classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "유선연락", memo: "당뇨 때문에 결석" });
ok("memo 키가 있으면 400", r.status === 400, `${r.status} ${r.json.error}`);
ok("이유가 '메모를 저장하지 않는다' 로 나온다", /메모/.test(r.json.error || ""), r.json.error);
ok("무엇이 거부됐는지 말해 준다", /memo/.test(r.json.error || ""), r.json.error);
ok("거부된 요청은 행을 남기지 않는다", countIv() === 0, String(countIv()));
r = await post({ classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "유선연락", note: "x", perspectives: "y" });
ok("허용 외 키가 여럿이면 전부 알려 준다", r.status === 400 && /note/.test(r.json.error) && /perspectives/.test(r.json.error), r.json.error);

section("3. 조치 어휘 — 표에 CHECK 가 없어 여기가 유일한 방어선");
r = await post({ classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "연락핬" });
ok("오타는 400", r.status === 400, `${r.status} ${r.json.error}`);
ok("허용 어휘를 알려 준다", /유선연락/.test(r.json.error || ""), r.json.error);
r = await post({ classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "" });
ok("빈 조치는 400", r.status === 400, `${r.status}`);
ok("아직 아무 행도 없다", countIv() === 0, String(countIv()));

section("4. 날짜·등록 방어");
r = await post({ classId: "c1", memberNo: "M001", sessionDate: kst(1), action: "유선연락" });
ok("미래 날짜는 400", r.status === 400, `${r.status} ${r.json.error}`);
ok("오늘이 언제인지 알려 준다", new RegExp(TODAY).test(r.json.error || ""), r.json.error);
r = await post({ classId: "c1", memberNo: "M001", sessionDate: "2026-02-31", action: "유선연락" });
ok("있지도 않은 날짜(2026-02-31)는 400", r.status === 400, `${r.status} ${r.json.error}`);
r = await post({ classId: "c1", memberNo: "M003", sessionDate: TODAY, action: "유선연락" });
ok("이 반 등록이 아닌 회원은 404", r.status === 404, `${r.status} ${r.json.error}`);
r = await post({ classId: "c9", memberNo: "M001", sessionDate: TODAY, action: "유선연락" });
ok("없는 수업도 404", r.status === 404, `${r.status} ${r.json.error}`);

// ── 5. 정상 저장·조회 ──────────────────────────────────────────────────────
section("5. 정상 저장 — 한 결석에 여러 줄이 정상이다");
r = await post({ classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "유선연락" });
ok("201 로 만들어진다", r.status === 201, `${r.status} ${JSON.stringify(r.json)}`);
const iv1 = r.json.item || {};
ok("새 id 를 돌려준다(meta.last_row_id 경로)", Number.isInteger(iv1.id) && iv1.id > 0, JSON.stringify(iv1));
ok("기록한 사람은 관리자 이메일", iv1.recordedBy === "adm@sample-test.or.kr", String(iv1.recordedBy));
ok("기록시각이 채워진다", !!iv1.recordedAt, String(iv1.recordedAt));
ok("응답에 memo 같은 칸이 없다", !("memo" in iv1) && !("note" in iv1), Object.keys(iv1).join(","));

r = await post({ classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "보류" });
ok("같은 결석에 두 번째 조치도 201", r.status === 201, `${r.status} ${r.json.error}`);
const iv2 = r.json.item || {};

r = await get("?date=" + TODAY);
ok("오늘 조회에 두 줄이 다 나온다", (r.json.items || []).length === 2, JSON.stringify(r.json.items));
ok("기록시각 오름차순", (r.json.items || [])[0]?.id === iv1.id, JSON.stringify(r.json.items));
r = await get("");
ok("date 를 생략하면 오늘이다", r.json.date === TODAY && (r.json.items || []).length === 2, JSON.stringify(r.json));
r = await get("?date=" + kst(-3));
ok("다른 날짜는 비어 있다", (r.json.items || []).length === 0, JSON.stringify(r.json.items));
r = await get("?memberNo=M001");
ok("사람 이력 조회도 두 줄", (r.json.items || []).length === 2, JSON.stringify(r.json.items));
r = await get("?memberNo=M002");
ok("개입이 없는 사람은 빈 목록", (r.json.items || []).length === 0, JSON.stringify(r.json.items));
r = await get("?date=" + TODAY + "&memberNo=M001");
ok("date 와 memberNo 를 함께 주면 400", r.status === 400, `${r.status} ${r.json.error}`);
r = await get("?date=2026-9-8");
ok("날짜 형식이 틀리면 400", r.status === 400, `${r.status} ${r.json.error}`);
r = await get("?date=" + kst(1));
ok("미래 날짜 조회도 400", r.status === 400, `${r.status} ${r.json.error}`);

// ── 6. 취소(soft-delete) ───────────────────────────────────────────────────
section("6. [취소] — 화면에서는 사라지고 export 에는 삭제:'Y' 로 남는다");
r = await del(iv2.id);
ok("200 이다", r.status === 200, `${r.status} ${r.json.error}`);
r = await get("?date=" + TODAY);
ok("조회에서 빠진다", (r.json.items || []).length === 1, JSON.stringify(r.json.items));
ok("행 자체는 남아 있다(물리 삭제 아님)", countIv() === 2, String(countIv()));
r = await del(iv2.id);
ok("두 번 취소하면 404", r.status === 404, `${r.status} ${r.json.error}`);
r = await del(999999);
ok("없는 id 도 404", r.status === 404, `${r.status}`);
r = await del("abc");
ok("id 가 숫자가 아니면 400", r.status === 400, `${r.status} ${r.json.error}`);
r = await del(iv1.id, usrToken);
ok("비관리자는 취소도 못 한다(403)", r.status === 403, `${r.status} ${r.json.error}`);

// ── 7. export ──────────────────────────────────────────────────────────────
section("7. 내보내기 — 이름도 직원 이메일도 나가지 않는다");
r = await exportIv();
ok("동기화 키로 200", r.status === 200, `${r.status} ${r.json.error}`);
const rows = r.json.rows || [];
ok("취소분까지 두 줄이 나간다", rows.length === 2, JSON.stringify(rows));
const KEYS = ["개입ID", "회원번호", "수업ID", "수업명", "결석일", "조치", "기록시각", "수정시각", "삭제"];
const got = Object.keys(rows[0] || {});
ok("응답 키 집합이 정확히 9개다", got.length === KEYS.length && KEYS.every((k) => got.includes(k)), got.join(","));
ok("이름 열이 없다", !got.includes("이름") && !got.includes("name"), got.join(","));
ok("기록한 직원(recorded_by) 열이 없다", !got.some((k) => /기록자|recorded_by|이메일/.test(k)), got.join(","));
ok("수업ID 가 함께 나간다(같은 이름 두 반 구별)", rows[0].수업ID === "c1", String(rows[0].수업ID));
const cancelled = rows.find((x) => x.개입ID === iv2.id);
ok("취소한 줄은 삭제:'Y'", cancelled && cancelled.삭제 === "Y", JSON.stringify(cancelled));
const alive = rows.find((x) => x.개입ID === iv1.id);
ok("살아 있는 줄은 삭제가 빈 값", alive && alive.삭제 === "", JSON.stringify(alive));
ok("next 는 수정시각이다(커서 컬럼과 같다)", r.json.next === rows[rows.length - 1].수정시각, `${r.json.next}`);
ok("truncated 는 거짓", r.json.truncated === false, String(r.json.truncated));

r = await exportIv("?since=" + encodeURIComponent(new Date(Date.now() + 60000).toISOString()));
ok("since 가 미래면 빈 목록", (r.json.rows || []).length === 0, JSON.stringify(r.json.rows));
ok("빈 목록에서도 next 는 since 로 되돌려준다", !!r.json.next, String(r.json.next));
r = await exportIv("?since=어제쯤");
ok("since 형식이 틀리면 400", r.status === 400, `${r.status} ${r.json.error}`);
r = await call("GET", "/api/export/interventions", { token: admToken });
ok("사람 토큰(SSO)으로는 열리지 않는다 — 401", r.status === 401, `${r.status} ${r.json.error}`);
r = await exportIv("", "tcsync_wrong-key-0000000000");
ok("틀린 동기화 키는 401", r.status === 401, `${r.status} ${r.json.error}`);

// 출결 export 계약이 그대로인지 — 옛 exe 가 새 서버를 만나도 돌아야 한다.
r = await call("GET", "/api/export/attendance", { key: SYNC_KEY });
ok("출결 내보내기는 여전히 200", r.status === 200, `${r.status} ${r.json.error}`);
ok("출결 응답은 여전히 rows/since/truncated/next 4키", 
   ["ok", "rows", "since", "truncated", "next"].every((k) => k in r.json), Object.keys(r.json).join(","));

// ── 8. 하트비트의 30일 정리 ────────────────────────────────────────────────
section("8. 취소분은 30일 뒤 하트비트가 물리 삭제한다");
const old = new Date(Date.now() - 31 * 86400e3).toISOString();
raw.prepare("UPDATE absence_interventions SET deleted_at = ? WHERE id = ?").run(old, iv2.id);
r = await call("POST", "/api/sync/heartbeat", { key: SYNC_KEY, body: { at: new Date().toISOString(), rows: 1 } });
ok("하트비트는 200", r.status === 200, `${r.status} ${r.json.error}`);
ok("31일 전 취소분이 사라진다", countIv() === 1, String(countIv()));
ok("살아 있는 개입은 남는다", 
   !!raw.prepare("SELECT id FROM absence_interventions WHERE id = ?").get(iv1.id), "iv1 이 사라졌다");

// ── 9. 수업 삭제 전파 ──────────────────────────────────────────────────────
section("9. 수업을 지우면 개입 기록도 함께 지워진다(D1 이 FK 를 강제한다)");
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
const db = tools(env.DB_YH);
raw.exec(`
  INSERT INTO absence_notices (class_id, member_no, session_date) VALUES ('c1', 'M001', '${TODAY}');
`);
let delRes;
try {
  delRes = await upsertClasses(db, { deletes: ["c1"] });
} catch (e) {
  delRes = { error: e.message };
}
ok("수업 삭제가 외래키 오류 없이 끝난다", !delRes.error && (delRes.deleted || []).includes("c1"), JSON.stringify(delRes));
ok("그 수업의 개입 기록이 사라진다", countIv() === 0, String(countIv()));
ok("결석계도 사라진다",
   raw.prepare("SELECT count(*) AS n FROM absence_notices").get().n === 0);
ok("수업 자체가 사라진다",
   !raw.prepare("SELECT id FROM classes WHERE id = 'c1'").get());

section("9-b. 전환기 — 옛 어휘를 받아 새 이름으로 바꿔 저장한다");
/* 워커와 프론트는 따로 나간다. 이 관용이 없으면 먼저 나간 쪽이 몇 분 동안 400 을 낸다. */
raw.exec(`
  INSERT INTO classes (id, name, day, time, cap) VALUES ('c4', '한국화', '금', '09:00', 12);
  INSERT INTO members (member_no, name) VALUES ('M010', '파하가');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (10, 'c4', 'M010', 'active');
`);
r = await post({ classId: "c4", memberNo: "M010", sessionDate: TODAY, action: "연락함" });
ok("옛 이름 '연락함' 을 받는다", r.status === 201, `${r.status} ${r.json.error || ""}`);
ok("★ 저장은 새 이름 '유선연락' 으로 된다", r.json.item?.action === "유선연락", r.json.item?.action);
r = await post({ classId: "c4", memberNo: "M010", sessionDate: TODAY, action: "대면함" });
ok("옛 이름 '대면함' → '대면' 으로 저장된다", r.json.item?.action === "대면", r.json.item?.action);
r = await post({ classId: "c4", memberNo: "M010", sessionDate: TODAY, action: "가족연락" });
ok("어휘에서 빠진 '가족연락' 은 400 이다(관용은 개명된 둘뿐)", r.status === 400, `${r.status}`);

section("10. 사유는 코드만 — 문장이 들어갈 수 없다");
/* ★ 이 절은 행을 여러 개 남기므로 **맨 끝에** 둔다. 앞 절들이 export 행 수·물리삭제 건수를
   세기 때문에, 중간에 끼우면 그 숫자가 어긋나 엉뚱한 곳이 빨강이 된다(2026-09-10 실측).
   ★ §9 가 c1 을 지웠으므로 여기서 쓸 수업·등록을 새로 심는다 — c1 을 그대로 쓰면 404 다. */
raw.exec(`
  INSERT INTO classes (id, name, day, time, cap) VALUES ('c3', '서예교실', '금', '16:00', 12);
  INSERT INTO members (member_no, name) VALUES ('M009', '차카타');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (9, 'c3', 'M009', 'active');
`);
const IV_REASONS = ["건강", "입원", "가족", "이동", "우울·고립", "참여곤란"];
r = await post({ classId: "c3", memberNo: "M009", sessionDate: TODAY, action: "유선연락", reasons: ["건강"] });
ok("사유 하나를 저장한다", r.status === 201 && r.json.item?.reasons?.join() === "건강",
   `${r.status} ${JSON.stringify(r.json.item?.reasons)}`);
r = await post({ classId: "c3", memberNo: "M009", sessionDate: TODAY, action: "대면", reasons: ["이동", "가족"] });
ok("★ 복수선택을 VALID_REASON 순서로 정렬해 담는다", r.json.item?.reasons?.join(",") === "가족,이동",
   JSON.stringify(r.json.item?.reasons));
r = await post({ classId: "c3", memberNo: "M009", sessionDate: TODAY, action: "보류", reasons: ["가족", "가족"] });
ok("같은 사유를 두 번 보내도 한 번만 담긴다", r.json.item?.reasons?.join(",") === "가족",
   JSON.stringify(r.json.item?.reasons));
r = await post({ classId: "c3", memberNo: "M009", sessionDate: TODAY, action: "메모", reasons: [] });
ok("빈 배열은 사유 없음이다(기본값 비움 · D19)", r.status === 201 && r.json.item?.reasons?.length === 0,
   `${r.status} ${JSON.stringify(r.json.item?.reasons)}`);
r = await post({ classId: "c3", memberNo: "M009", sessionDate: TODAY, action: "이상없음" });
ok("사유 키가 아예 없어도 저장된다(원탭 그대로)", r.status === 201 && r.json.item?.reasons?.length === 0,
   `${r.status}`);
r = await post({ classId: "c3", memberNo: "M009", sessionDate: TODAY, action: "유선연락", reasons: ["당뇨 때문에 결석하셨다고 함"] });
ok("★ 문장을 사유로 보내면 400 — 이 칸으로 들어가는 문은 여기뿐이다", r.status === 400, `${r.status}`);
ok("거절 문구가 고를 수 있는 값을 알려 준다", /건강/.test(r.json.error || ""), r.json.error);
r = await post({ classId: "c3", memberNo: "M009", sessionDate: TODAY, action: "유선연락", reasons: ["기타"] });
ok("★ '기타' 는 없다 — 있으면 그 옆에 적을 칸이 필요해진다", r.status === 400, `${r.status}`);
r = await post({ classId: "c3", memberNo: "M009", sessionDate: TODAY, action: "유선연락", reasons: "건강" });
ok("배열이 아니면 400(문자열을 쪼개 주지 않는다)", r.status === 400, `${r.status}`);
r = await post({ classId: "c3", memberNo: "M009", sessionDate: TODAY, action: "유선연락",
                 reasons: [...IV_REASONS, "건강"] });
ok("개수 상한을 넘기면 400", r.status === 400, `${r.status}`);
for (const good of IV_REASONS) {
  r = await post({ classId: "c3", memberNo: "M009", sessionDate: TODAY, action: "유선연락", reasons: [good] });
  ok(`어휘 "${good}" 를 받는다`, r.status === 201, `${r.status} ${r.json.error || ""}`);
}


console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══\n`);
process.exit(fail ? 1 : 0);
