/*
 * 3모드 접근 판정 테스트 — 개발자 / 관리자 / 사용자
 *
 * 2026-08-31 재설계 검증:
 *   · sample-center.example.org 는 개발자 전용 도메인이다(기관 로그인 관문이 아니다)
 *   · 새 기관은 개발자가 도메인을 등록해야 생긴다 — 아무 도메인이나 못 들어온다
 *   · 그 도메인의 첫 로그인 사용자가 기관명을 짓고 첫 관리자가 된다
 *   · 이후 같은 도메인 사용자는 그 기관의 "사용자"로 묶인다
 *
 * 실행: cd backend-base/worker && node test/control-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeD1 } from "./d1-shim.mjs";
import {
  listAdminInvites,
  MODE, resolveAccess, registerInstitution, setupInstitution, updateInstitution,
  getInstitution, listInstitutions, deleteInstitution, setInstitutionStatus,
  grantAdmin, revokeAdmin, listInstitutionAdmins, validateLogo, isDevAccount, domainOf,
  isDevReservedDomain,
  inviteMember, removeInvite, listInvites, getInvite,
  getInstitutionBySlug, getSlugClaim, setInstitutionSlug,
  publicInstitution,
  auditLogin,
} from "../src/control.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = fs.readFileSync(path.join(here, "../../sql/schema-control.sql"), "utf8");

/* ★ 2026-09-09 — 개발자 판정이 "도메인 AND 토큰 발급 조직(tid)" 이중 잠금이 되면서(2026-09-08)
   이 판에 DEV_ENTRA_TENANT_ID 가 없어 2절·13절 7건이 빨강이었다. 값을 넣어 되살린다.
   DEV_RESERVED_DOMAINS 는 **지금 로그인에 쓰지 않지만 기관이 되면 안 되는** 개발자 도메인이다
   (실제 배포에서는 DEV_EMAIL_DOMAIN 에 개발자 조직의 로그인 도메인(예: <조직>.onmicrosoft.com), 예약에 그 조직의 회사 도메인을 넣는다).
   여기서는 실제 도메인을 쓰지 않고 같은 모양만 흉내 낸다. */
const DEV_TID = "cf24d2f4-0000-0000-0000-000000000001";
const env = {
  CONTROL: makeD1(schema),
  DEV_EMAIL_DOMAIN: "sample-center.example.org",
  DEV_RESERVED_DOMAINS: "dev-reserved.example.com",
  DEV_ENTRA_TENANT_ID: DEV_TID,
};
const user = (email, name = "테스터") => ({ email, name });
/* 개발자 계정으로 들어오는 사람 — Microsoft 로만, 개발자 테넌트 토큰으로만 인정된다.
   기관 경로 시험은 provider 를 비운 user() 를 그대로 쓴다(그쪽은 tid 대조에 걸리지 않는다). */
const devUser = (email, tid = DEV_TID) => ({ email, name: "개발자", provider: "ms", tid });

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

// ── 1. 등록되지 않은 도메인 ────────────────────────────────────────────────
section("1. 등록되지 않은 도메인은 못 들어온다");
let a = await resolveAccess(env, user("someone@random-center.or.kr"));
ok("거부된다", a.ok === false, JSON.stringify(a));
ok("403 이다", a.status === 403);
ok("도메인 등록 경로를 알려 준다", /도메인 등록을 먼저 요청/.test(a.error || ""), a.error);
ok("관리자 추가 경로도 알려 준다", /관리자에게 이 주소를 추가해 달라고/.test(a.error || ""), a.error);

// ── 2. 개발자 도메인 ───────────────────────────────────────────────────────
section("2. 개발자 도메인은 기관 등록 없이도 개발자 모드로 들어온다");
ok("isDevAccount 판정", isDevAccount(env, "pm@sample-center.example.org", DEV_TID) === true);
ok("다른 도메인은 개발자 아님", isDevAccount(env, "pm@other.or.kr", DEV_TID) === false);
a = await resolveAccess(env, devUser("pm@sample-center.example.org"));
ok("통과한다", a.ok === true, JSON.stringify(a));
ok("모드가 dev", a.mode === MODE.DEV, a.mode);
ok("기관 정보는 없다 (D31 — 기관 데이터 비노출)", a.institution === null);

/* ★ 이중 잠금(2026-09-08) — "도메인만 맞으면 개발자" 가 아니다. 앱이 다중테넌트라 남의 조직이
   같은 도메인을 자기 테넌트에 등록하면 그 계정이 개발자로 보일 수 있었다. 이 네 줄이
   그 방어선을 지킨다 — 여기가 비면 resolveAccess 의 tid 검사를 누가 풀어도 아무도 못 잡는다. */
ok("다른 조직에서 발급된 토큰은 개발자가 아니다",
   isDevAccount(env, "pm@sample-center.example.org", "99999999-0000-0000-0000-000000000000") === false);
ok("토큰에 tid 가 없으면 개발자가 아니다", isDevAccount(env, "pm@sample-center.example.org", null) === false);
ok("DEV_ENTRA_TENANT_ID 가 비면 개발자 모드는 닫힌다(열어 두지 않는다)",
   isDevAccount({ ...env, DEV_ENTRA_TENANT_ID: "" }, "pm@sample-center.example.org", DEV_TID) === false);
a = await resolveAccess(env, devUser("pm@sample-center.example.org", "99999999-0000-0000-0000-000000000000"));
ok("남의 조직 토큰은 403 이고 tid 를 말해 준다",
   a.ok === false && a.status === 403 && /tid/.test(a.error || ""), JSON.stringify(a));
a = await resolveAccess(env, { email: "pm@sample-center.example.org", name: "개발자", provider: "google" });
ok("개발자는 Google·네이버로는 못 들어온다",
   a.ok === false && a.status === 403 && /Microsoft/.test(a.error || ""), JSON.stringify(a));

// ── 3. 개발자가 도메인을 등록한다 ──────────────────────────────────────────
section("3. 개발자가 기관 도메인을 등록한다");
let r = await registerInstitution(env, "pm@sample-center.example.org", "sample-welfare.example.org");
ok("등록 성공", r.ok === true, JSON.stringify(r));
ok("상태는 pending", r.institution.status === "pending");
ok("기관명은 아직 비어 있다", r.institution.name === null);
r = await registerInstitution(env, "pm@sample-center.example.org", "sample-welfare.example.org");
ok("같은 도메인 중복 등록 거부(409)", r.ok === false && r.status === 409, JSON.stringify(r));
r = await registerInstitution(env, "pm@sample-center.example.org", "이건도메인이아님");
ok("잘못된 도메인 형식 거부(400)", r.ok === false && r.status === 400);
r = await registerInstitution(env, "pm@sample-center.example.org", "@Sample-B.EXAMPLE.ORG");
ok("@ 와 대문자를 정리해 받는다", r.ok === true && r.institution.domain === "sample-b.example.org", JSON.stringify(r.institution));

// ── 4. 그 도메인의 첫 사람 = 기관 설정 대상 ────────────────────────────────
section("4. 등록된 도메인의 첫 로그인 — 기관 설정으로 보낸다");
a = await resolveAccess(env, user("kim@sample-welfare.example.org"));
ok("통과한다", a.ok === true);
ok("모드는 관리자", a.mode === MODE.ADMIN, a.mode);
ok("needsSetup 이 켜진다", a.needsSetup === true);
ok("개발자는 아니다", a.isDev === false);

// ── 5. 기관명·로고 최초 설정 ───────────────────────────────────────────────
section("5. 최초 관리자가 기관명과 로고를 넣는다");
const PNG1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
r = await setupInstitution(env, "kim@sample-welfare.example.org", "sample-welfare.example.org",
  { name: "샘플종합사회복지관", logoMime: "image/png", logoData: PNG1x1 });
ok("설정 성공", r.ok === true, JSON.stringify(r));
ok("상태가 active 로", r.institution.status === "active");
ok("기관명이 들어갔다", r.institution.name === "샘플종합사회복지관");
ok("로고가 저장됐다", r.institution.logo_mime === "image/png");
const admins = await listInstitutionAdmins(env, "sample-welfare.example.org");
ok("설정한 사람이 첫 관리자가 된다", admins.length === 1 && admins[0].email === "kim@sample-welfare.example.org", JSON.stringify(admins));
ok("부여 경로가 기록된다", admins[0].granted_by === "first-login");

r = await setupInstitution(env, "lee@sample-welfare.example.org", "sample-welfare.example.org", { name: "가로채기" });
ok("두 번째 사람은 다시 설정할 수 없다(409)", r.ok === false && r.status === 409, JSON.stringify(r));
r = await setupInstitution(env, "kim@sample-welfare.example.org", "없는도메인.kr", { name: "아무거나" });
ok("등록 안 된 도메인은 설정도 못 한다(403)", r.ok === false && r.status === 403);

// ── 6. 같은 도메인의 다른 사람 = 사용자(강사) ──────────────────────────────
section("6. 같은 도메인의 다른 사람은 그 기관의 '사용자'로 묶인다");
a = await resolveAccess(env, user("lee@sample-welfare.example.org"));
ok("통과한다", a.ok === true);
ok("모드는 사용자", a.mode === MODE.USER, a.mode);
ok("같은 기관에 묶인다", a.institution.name === "샘플종합사회복지관");
ok("needsSetup 은 꺼져 있다", a.needsSetup === false);

a = await resolveAccess(env, user("kim@sample-welfare.example.org"));
ok("첫 관리자는 계속 관리자", a.mode === MODE.ADMIN);

// ── 7. 기관끼리 섞이지 않는다 ──────────────────────────────────────────────
section("7. 다른 기관은 서로 섞이지 않는다");
await setupInstitution(env, "park@sample-b.example.org", "sample-b.example.org", { name: "B복지관" });
a = await resolveAccess(env, user("park@sample-b.example.org"));
ok("B기관 첫 사람은 B의 관리자", a.mode === MODE.ADMIN && a.institution.name === "B복지관");
a = await resolveAccess(env, user("kim@sample-welfare.example.org"));
ok("A기관 관리자는 여전히 A만", a.institution.name === "샘플종합사회복지관");
ok("A 관리자가 B 관리자는 아니다", (await listInstitutionAdmins(env, "sample-b.example.org")).every((x) => x.email !== "kim@sample-welfare.example.org"));

// ── 8. 관리자 추가·해제 ────────────────────────────────────────────────────
section("8. 관리자 추가·해제");
r = await grantAdmin(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", "lee@sample-welfare.example.org");
ok("같은 도메인 계정 추가 성공", r.ok === true);
a = await resolveAccess(env, user("lee@sample-welfare.example.org"));
ok("사용자였던 사람이 관리자가 된다", a.mode === MODE.ADMIN);
r = await grantAdmin(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", "outsider@gmail.com");
ok("다른 도메인 계정은 관리자로 못 넣는다", r.ok === false && r.status === 400, JSON.stringify(r));
r = await revokeAdmin(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", "kim@sample-welfare.example.org");
ok("자기 자신은 해제 못 한다", r.ok === false);
r = await revokeAdmin(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", "lee@sample-welfare.example.org");
ok("다른 관리자 해제 성공", r.ok === true);
r = await revokeAdmin(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", "nobody@sample-welfare.example.org");
ok("마지막 관리자만 남으면 해제 거부", r.ok === false && /마지막 관리자/.test(r.error), JSON.stringify(r));

// ── 9. 기관명·로고 수정 ────────────────────────────────────────────────────
section("9. 기관명·로고 수정");
r = await updateInstitution(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", { name: "샘플시니어복지관" });
ok("기관명 수정", r.ok === true && r.institution.name === "샘플시니어복지관");
ok("row_version 이 오른다", r.institution.row_version > 1, String(r.institution.row_version));
r = await updateInstitution(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", { name: "짧" });
ok("너무 짧은 기관명 거부", r.ok === false && r.status === 400);
r = await updateInstitution(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", { clearLogo: true });
ok("로고 삭제", r.ok === true && !r.institution.logo_mime);

/* ★ 2026-09-16 — 강사 화면 글씨 크기의 기관 기본값이 같은 수정 경로에 얹혔다(새 엔드포인트 없음).
   여기서는 "기존 수정 경로가 그대로 돈다" 와 "로그인 응답에 실려 나간다" 만 못박는다.
   이행 전 퇴행·값 검증·기관 격리는 test/institution-text-size-test.mjs 가 따로 본다. */
ok("기본값은 normal 이다 — 도입 전과 같은 화면", r.institution.text_size === "normal", String(r.institution.text_size));
ok("로그인 응답 모양에 textSize 가 실린다", publicInstitution(r.institution).textSize === "normal",
  JSON.stringify(publicInstitution(r.institution)));
r = await updateInstitution(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", { textSize: "large" });
ok("관리자가 기본값을 크게로 바꾼다", r.ok === true && r.institution.text_size === "large", JSON.stringify(r));
ok("바뀐 값이 로그인 응답 모양에도 실린다", publicInstitution(r.institution).textSize === "large");
r = await updateInstitution(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", { textSize: "huge" });
ok("모르는 값은 400 으로 거절(DB CHECK 에 맡겨 500 이 나게 두지 않는다)",
  r.ok === false && r.status === 400, JSON.stringify(r));
r = await updateInstitution(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", { name: "샘플시니어복지관" });
ok("★ 기관명만 고치는 저장이 글씨 크기를 되돌리지 않는다",
  r.ok === true && r.institution.text_size === "large", JSON.stringify(r.institution));

/* ★ 2026-09-17 — 앱 화면의 세로:가로 비율도 **같은 수정 경로**에 얹혔다(또 새 엔드포인트를
   만들지 않았다). 여기서도 못박는 것은 두 가지뿐이다 — 기존 경로가 그대로 돌고, 로그인 응답에
   실려 나간다. 이행 전 퇴행·값 검증·기관 격리는 test/institution-text-size-test.mjs 11~15절.
   ⚠️ 기본값이 '5:3' 인 것은 text_size 와 달리 **도입 전 화면과 같지 않다**(도입 전에는 폭
     상한이 없었다). 그 사실은 sql/migrate-control-add-app-ratio.sql 머리말이 경고한다. */
/* ★ 2026-09-18 — 화면 비율 기본값이 '5:3' → 'half'(창 폭의 절반·가운데)로 바뀌었다.
   서버(control.js 의 APP_RATIO.fallback) · 컨트롤 DB DEFAULT · deploy/index.html 의
   APP_RATIO_DEFAULT 세 곳이 이제 같은 값이다. 이행은 sql/migrate-control-app-ratio-half.sql. */
ok("기본값은 half 다", r.institution.app_ratio === "half", String(r.institution.app_ratio));
ok("로그인 응답 모양에 appRatio 가 실린다", publicInstitution(r.institution).appRatio === "half",
  JSON.stringify(publicInstitution(r.institution)));
r = await updateInstitution(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", { appRatio: "none" });
ok("관리자가 '제한 없음' 으로 되돌릴 수 있다", r.ok === true && r.institution.app_ratio === "none", JSON.stringify(r));
ok("바뀐 값이 로그인 응답 모양에도 실린다", publicInstitution(r.institution).appRatio === "none");
r = await updateInstitution(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", { appRatio: "9:9" });
ok("모르는 비율은 400 으로 거절", r.ok === false && r.status === 400, JSON.stringify(r));
r = await updateInstitution(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", { name: "샘플시니어복지관" });
ok("★ 기관명만 고치는 저장이 비율도 글씨 크기도 되돌리지 않는다",
  r.ok === true && r.institution.app_ratio === "none" && r.institution.text_size === "large",
  JSON.stringify(r.institution));

// ── 10. 로고 검증 ──────────────────────────────────────────────────────────
section("10. 로고 검증");
ok("PNG 허용", validateLogo("image/png", PNG1x1).ok === true);
ok("SVG 허용", validateLogo("image/svg+xml", PNG1x1).ok === true);
ok("실행파일 형식 거부", validateLogo("application/octet-stream", PNG1x1).ok === false);
ok("data URI 접두사를 벗겨 낸다", validateLogo("image/png", "data:image/png;base64," + PNG1x1).data === PNG1x1);
ok("너무 큰 이미지 거부", validateLogo("image/png", "A".repeat(300000)).ok === false);
ok("base64 아닌 데이터 거부", validateLogo("image/png", "not base64!!!").ok === false);
ok("로고 없음도 허용", validateLogo(null, null).ok === true);

// ── 11. 사용 중지 ──────────────────────────────────────────────────────────
section("11. 기관 사용 중지·해제");
await setInstitutionStatus(env, "pm@sample-center.example.org", "sample-b.example.org", "suspended");
a = await resolveAccess(env, user("park@sample-b.example.org"));
ok("중지된 기관은 로그인 거부", a.ok === false && /중지/.test(a.error), JSON.stringify(a));
await setInstitutionStatus(env, "pm@sample-center.example.org", "sample-b.example.org", "active");
a = await resolveAccess(env, user("park@sample-b.example.org"));
ok("재개하면 다시 들어온다", a.ok === true && a.mode === MODE.ADMIN);

// ── 12. 기관 삭제 ──────────────────────────────────────────────────────────
/* ★ 2026-09-01 — 이 절의 마지막 검사를 "관리자 명단도 같이 지워진다" 에서 뒤집었다.
   예전 deleteInstitution 은 institutions 행과 관리자·초대 명단을 **물리 삭제**했다.
   기관마다 D1 을 따로 두면서(slug 'yh' → wrangler.toml 의 DB_YH) 그 방식이 위험해졌다 —
   행을 지우면 그 주소가 다시 비는데 옛 바인딩은 남아 있어, 그 주소를 받은 새 기관이
   **옛 기관의 회원·출결 DB 에 쓰기 시작한다.** 그래서 기관 행은 status='suspended' 로만
   내린다. 관리자 명단은 (domain, email) 로 잠겨 있어 이 기관 밖으로 샐 수 없고, 되살릴 때
   그대로 돌아와야 하므로 함께 남긴다 — 검사를 "남지만 못 들어온다" 로 바꾼 이유다.
   (초대 명단은 반대로 지운다. 그쪽만 규칙이 다른 이유는 아래 18절에 적었다.) */
section("12. 기관 등록 해제");
r = await deleteInstitution(env, "pm@sample-center.example.org", "sample-b.example.org");
ok("등록 해제 성공", r.ok === true);
ok("기관 행은 남고 상태만 suspended", (await getInstitution(env, "sample-b.example.org"))?.status === "suspended");
a = await resolveAccess(env, user("park@sample-b.example.org"));
ok("등록 해제 후에는 못 들어온다", a.ok === false);
ok("관리자 명단은 남는다(되살리면 그대로 돌아온다)", (await listInstitutionAdmins(env, "sample-b.example.org")).length === 1);
ok("두 번 눌러도 탈이 없다", (await deleteInstitution(env, "pm@sample-center.example.org", "sample-b.example.org")).ok === true);

/* ── 13. 개발자 도메인은 기관이 될 수 없다 ────────────────────────────────
   ★ 이 절은 2026-09-09 에 **뒤집혔다.** 예전에는 "개발자 도메인을 기관으로도 등록한
     파일럿 구성" 이 정상 동작이라고 못 박고 있었다(개발자가 관리자를 겸함). 2026-09-07
     "개발자와 기관 분리 운영" 확정으로 그 구성 자체가 폐기됐고, 2026-09-09 PM 확정으로
     dev.example.org 을 개발자 도메인으로 맞추면서 **등록 거부**가 정답이 됐다.
   왜 겸임이 성립하지 않는가 — resolveAccess 는 기관 조회보다 **먼저** 개발자 도메인을
     갈라낸다. 그래서 그 도메인이 기관이 되면 그 도메인의 모든 계정이 개발자 모드로 빨려
     들어가고, 기관 데이터는 D1 에 살아 있는 채 아무도 못 여는 상태가 된다(D31).
     아래 마지막 두 시험이 그 교착과 유일한 복구 경로를 못 박는다. */
section("13. 개발자 도메인은 기관으로 등록되지 않는다 (2026-09-07·09 결정)");
let r13 = await registerInstitution(env, "pm@sample-center.example.org", "sample-center.example.org");
ok("지금 로그인에 쓰는 개발자 도메인은 400", r13.ok === false && r13.status === 400, JSON.stringify(r13));
ok("이유가 '개발자와 기관 분리' 로 나온다", /개발자 도메인/.test(r13.error || ""), r13.error);
ok("등록되지 않았다", (await getInstitution(env, "sample-center.example.org")) === null
   || (await getInstitution(env, "sample-center.example.org")) === undefined);

/* ★ 예약 도메인 — 아직 로그인에 쓰지 않지만 **옮길 예정**인 개발자 도메인.
   라이브의 dev.example.org 이 이것이다. 미리 비워 두지 않으면 UPN 을 옮기는 날
   그 기관이 통째로 잠긴다(control.js devReservedDomains 머리말 · 2026-09-09 실측). */
r13 = await registerInstitution(env, "pm@sample-center.example.org", "dev-reserved.example.com", "dvr");
ok("★ 로그인에 쓰지 않는 예약 도메인도 기관이 될 수 없다",
   r13.ok === false && r13.status === 400, JSON.stringify(r13));
ok("예약 도메인은 개발자 판정에는 안 쓰인다(로그인 도메인은 하나다)",
   isDevAccount(env, "someone@dev-reserved.example.com", DEV_TID) === false);
ok("isDevReservedDomain 은 둘 다 참", isDevReservedDomain(env, "sample-center.example.org")
   && isDevReservedDomain(env, "@Dev-Reserved.Example.COM"));
ok("기관 도메인은 거짓", isDevReservedDomain(env, "sample-welfare.example.org") === false);

/* 개발자 도메인 계정을 기관에 붙이는 두 경로도 함께 막혀 있어야 한다 —
   등록만 막고 이쪽이 열려 있으면 같은 교착으로 돌아온다. */
r13 = await inviteMember(env, "pm@sample-center.example.org", "sample-welfare.example.org", "pm@sample-center.example.org", "adm");
ok("개발자 도메인 계정은 기관 사용자로 추가되지 않는다", r13.ok === false && r13.status === 400, JSON.stringify(r13));
r13 = await inviteMember(env, "pm@sample-center.example.org", "sample-welfare.example.org", "x@dev-reserved.example.com", "adm");
ok("예약 도메인 계정도 추가되지 않는다", r13.ok === false && r13.status === 400, JSON.stringify(r13));

/* ★ grantAdmin 의 '조용한 무효' — 2026-09-09 전에는 ok 를 돌려주면서 아무 효과가 없었다.
   화면에는 "관리자로 지정했습니다" 가 뜨고 실제로는 그 사람도 개발자 모드로 들어온다.
   사고 상황에서 이것을 붙잡고 시간을 쓰므로, 이유를 말하고 거절하게 바꿨다. */
r13 = await grantAdmin(env, "pm@sample-center.example.org", "sample-center.example.org", "someone@sample-center.example.org");
ok("★ 개발자 도메인에 관리자를 지정하면 400 (조용한 무효 아님)",
   r13.ok === false && r13.status === 400, JSON.stringify(r13));
ok("복구 방법을 문장으로 알려 준다", /초대/.test(r13.error || ""), r13.error);
ok("관리자 명단에 남지도 않는다",
   (await listInstitutionAdmins(env, "sample-center.example.org")).length === 0);

// ── 14. 부수적인 것 ────────────────────────────────────────────────────────
section("14. 그 밖에");
ok("domainOf", domainOf("a.b@Sub.Example.CO.KR") === "sub.example.co.kr");
ok("이메일 없는 계정 거부", (await resolveAccess(env, user(""))).ok === false);
ok("기관 목록에 로고 본문이 실리지 않는다", (await listInstitutions(env)).every((i) => !("logo_data" in i)));
const audits = (await env.CONTROL.prepare("SELECT action FROM control_audit").bind().all()).results;
ok("조작 이력이 남는다", audits.length >= 8, `${audits.length}건`);


// ── 15. 초대 — 도메인이 다른 사람 붙이기 ───────────────────────────────────
section("15. 관리자가 이메일로 사용자를 추가한다(도메인 무관)");
let iv = await inviteMember(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", "outside.teacher@gmail.com");
ok("외부 지메일 추가 성공", iv.ok === true, JSON.stringify(iv));
a = await resolveAccess(env, user("outside.teacher@gmail.com"));
ok("초대받은 사람이 로그인된다", a.ok === true, JSON.stringify(a));
ok("그 기관 사용자로 묶인다", a.mode === MODE.USER && a.institution.domain === "sample-welfare.example.org", a.mode);
ok("경로가 invite 로 표시된다", a.via === "invite");
ok("수락 시각이 기록된다", !!(await getInvite(env, "outside.teacher@gmail.com")).accepted_at);

iv = await inviteMember(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", "sub@naver.com", "adm");
ok("관리자 역할로도 추가할 수 있다", iv.ok === true);
a = await resolveAccess(env, user("sub@naver.com"));
ok("adm 으로 추가하면 관리자로 들어온다", a.mode === MODE.ADMIN, a.mode);

section("16. 초대가 거절되는 경우");
iv = await inviteMember(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", "이건이메일이아님");
ok("이메일 형식 오류 거부", iv.ok === false && iv.status === 400);
iv = await inviteMember(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", "pm@sample-center.example.org");
ok("개발자 도메인 계정은 추가 불가", iv.ok === false && /개발자 도메인/.test(iv.error), iv.error);
iv = await inviteMember(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", "someone@sample-welfare.example.org");
ok("같은 도메인은 추가할 필요 없다고 알려 준다", iv.ok === false && /자동으로 이 기관에 들어옵니다/.test(iv.error), iv.error);
await registerInstitution(env, "pm@sample-center.example.org", "other-center.or.kr");
await setupInstitution(env, "boss@other-center.or.kr", "other-center.or.kr", { name: "다른복지관" });
iv = await inviteMember(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", "who@other-center.or.kr");
ok("다른 기관 도메인 계정은 뺏어올 수 없다", iv.ok === false && iv.status === 409, iv.error);
iv = await inviteMember(env, "boss@other-center.or.kr", "other-center.or.kr", "outside.teacher@gmail.com");
ok("이미 다른 기관에 추가된 사람은 중복 추가 불가", iv.ok === false && iv.status === 409, iv.error);

section("17. 초대 목록·해제");
let ms = await listInvites(env, "sample-welfare.example.org");
ok("목록에 두 명", ms.length === 2, JSON.stringify(ms.map(m => m.email)));
ok("초대한 사람이 기록된다", ms[0].invited_by === "kim@sample-welfare.example.org");
let rm = await removeInvite(env, "kim@sample-welfare.example.org", "sample-welfare.example.org", "outside.teacher@gmail.com");
ok("해제 성공", rm.ok === true);
a = await resolveAccess(env, user("outside.teacher@gmail.com"));
ok("해제되면 다시 못 들어온다", a.ok === false, JSON.stringify(a));
ok("안내 문구가 무엇을 하라고 알려 준다", /관리자에게 이 주소를 추가해 달라고/.test(a.error || ""), a.error);
rm = await removeInvite(env, "boss@other-center.or.kr", "other-center.or.kr", "sub@naver.com");
ok("다른 기관 관리자는 남의 초대를 못 지운다", rm.ok === false && rm.status === 404);

section("18. 기관이 중지·삭제되면 초대도 무효");
await setInstitutionStatus(env, "pm@sample-center.example.org", "sample-welfare.example.org", "suspended");
a = await resolveAccess(env, user("sub@naver.com"));
ok("중지된 기관에 초대된 사람도 거부", a.ok === false && /중지/.test(a.error), JSON.stringify(a));
await setInstitutionStatus(env, "pm@sample-center.example.org", "sample-welfare.example.org", "active");
await deleteInstitution(env, "pm@sample-center.example.org", "sample-welfare.example.org");
a = await resolveAccess(env, user("sub@naver.com"));
ok("기관이 지워지면 초대도 함께 사라진다", a.ok === false);
/* ★ 기관 행은 남기는 쪽으로 바뀌었지만(12절) **이 검사는 그대로 둔다.**
   institution_invites.email 은 전역 UNIQUE 다(한 사람이 두 기관에 동시 초대되면 로그인 때
   어디로 보낼지 알 수 없어 그렇게 잠갔다). 그래서 초대 행을 남겨 두면 등록 해제된 기관
   하나가 외부 강사의 이메일을 영원히 붙들어 **그 사람이 다른 기관에도 못 들어간다.**
   게다가 그 초대를 풀 수 있는 사람은 그 기관 관리자뿐인데 그 로그인이 이미 막혀 있어,
   화면으로는 못 푸는 매듭이 된다. 초대는 이메일 한 줄이라 되살릴 때 다시 넣으면 그만이다. */
ok("초대 행이 실제로 지워진다", (await getInvite(env, "sub@naver.com")) === null);
iv = await inviteMember(env, "boss@other-center.or.kr", "other-center.or.kr", "sub@naver.com");
ok("놓여난 사람은 다른 기관에 추가할 수 있다", iv.ok === true, JSON.stringify(iv));
ok("소속이 새 기관으로 옮겨 간다", (await getInvite(env, "sub@naver.com")).domain === "other-center.or.kr");

/* 등록 해제까지 가지 않고 "사용 중지" 만 해 둔 기관은 초대 행이 그대로 남는다 —
   같은 매듭이 거기서도 생기므로 inviteMember 가 그 경우를 놓아 준다(control.js dup 검사). */
section("18-2. 사용 중지된 기관은 남의 이메일을 붙들고 있지 않는다");
await registerInstitution(env, "pm@sample-center.example.org", "paused-center.or.kr");
await setupInstitution(env, "head@paused-center.or.kr", "paused-center.or.kr", { name: "쉬는복지관" });
iv = await inviteMember(env, "head@paused-center.or.kr", "paused-center.or.kr", "moving.teacher@gmail.com");
ok("먼저 그 기관에 추가된다", iv.ok === true && (await getInvite(env, "moving.teacher@gmail.com")).domain === "paused-center.or.kr");
iv = await inviteMember(env, "boss@other-center.or.kr", "other-center.or.kr", "moving.teacher@gmail.com");
ok("살아 있는 기관이 붙들고 있으면 못 뺏는다(409)", iv.ok === false && iv.status === 409, JSON.stringify(iv));
await setInstitutionStatus(env, "pm@sample-center.example.org", "paused-center.or.kr", "suspended");
iv = await inviteMember(env, "boss@other-center.or.kr", "other-center.or.kr", "moving.teacher@gmail.com");
ok("중지된 기관이 붙들고 있으면 놓아 준다", iv.ok === true, JSON.stringify(iv));
ok("소속이 실제로 새 기관으로 바뀐다", (await getInvite(env, "moving.teacher@gmail.com")).domain === "other-center.or.kr");
a = await resolveAccess(env, user("moving.teacher@gmail.com"));
ok("옮겨 간 기관으로 로그인된다", a.ok === true && a.institution.domain === "other-center.or.kr", JSON.stringify(a));


// ── 19. 개발자가 최초 기관관리자를 미리 지정한다 ───────────────────────────
section("19. 개발자가 '이 사람이 첫 관리자다' 를 미리 지정한다");
await registerInstitution(env, "pm@sample-center.example.org", "newcenter.or.kr");
// 아직 아무도 지정 안 됨 → 그 도메인 아무나 열 수 있다(파일럿 편의)
a = await resolveAccess(env, user("anyone@newcenter.or.kr"));
ok("지정된 사람이 없으면 먼저 온 사람이 연다", a.ok === true && a.needsSetup === true);

// 개발자가 같은 도메인 사람을 지정
r = await grantAdmin(env, "pm@sample-center.example.org", "newcenter.or.kr", "boss@newcenter.or.kr");
ok("같은 도메인 계정 지정 성공", r.ok === true, JSON.stringify(r));
a = await resolveAccess(env, user("boss@newcenter.or.kr"));
ok("지정된 사람은 기관 등록 화면으로", a.ok === true && a.needsSetup === true && a.mode === MODE.ADMIN);
a = await resolveAccess(env, user("anyone@newcenter.or.kr"));
ok("★ 지정 안 된 같은 도메인 사람은 막힌다", a.ok === false && a.status === 403, JSON.stringify(a));
ok("누가 열어야 하는지 알려 준다", /boss@newcenter\.or\.kr/.test(a.error || ""), a.error);

// 지정된 사람이 기관을 연다
r = await setupInstitution(env, "boss@newcenter.or.kr", "newcenter.or.kr", { name: "새복지관" });
ok("지정된 사람이 기관을 연다", r.ok === true, JSON.stringify(r));
a = await resolveAccess(env, user("anyone@newcenter.or.kr"));
ok("열린 뒤에는 같은 도메인 사람도 들어온다", a.ok === true && a.mode === MODE.USER, a.mode);

section("20. 도메인이 다른 사람을 최초 관리자로 지정");
await registerInstitution(env, "pm@sample-center.example.org", "thirdcenter.or.kr");
r = await inviteMember(env, "pm@sample-center.example.org", "thirdcenter.or.kr", "director@gmail.com", "adm");
ok("외부 이메일을 관리자로 지정", r.ok === true, JSON.stringify(r));
ok("adm 초대 목록에 잡힌다", (await listAdminInvites(env, "thirdcenter.or.kr")).length === 1);
a = await resolveAccess(env, user("someone@thirdcenter.or.kr"));
ok("★ 기관 도메인 사람이라도 지정 안 됐으면 막힌다", a.ok === false && a.status === 403, JSON.stringify(a));
a = await resolveAccess(env, user("director@gmail.com"));
ok("지정된 외부 계정이 기관을 열 수 있다", a.ok === true && a.needsSetup === true && a.mode === MODE.ADMIN, JSON.stringify(a));
r = await setupInstitution(env, "director@gmail.com", "thirdcenter.or.kr", { name: "제3복지관" });
ok("외부 계정이 기관명을 정한다", r.ok === true && r.institution.name === "제3복지관");
a = await resolveAccess(env, user("someone@thirdcenter.or.kr"));
ok("열린 뒤 도메인 사람들이 사용자로 들어온다", a.ok === true && a.mode === MODE.USER);

// ── 21. 도메인 등록과 동시에 주소(slug) 부여 ───────────────────────────────
/* 이 경로는 "기관 행에 주소가 박히는 것" 만으로 끝나지 않는다 — institution_slugs 에
   이력이 **함께** 남아야 그 주소가 이 기관 것으로 영구히 잠긴다. 둘이 갈라지면
   (주소는 붙었는데 이력이 없으면) 그 주소는 나중에 다른 기관에 다시 나갈 수 있다.
   control.js 가 두 질의를 한 batch 에 넣는 이유가 그것이라, 여기서 함께 확인한다. */
section("21. 도메인을 등록하면서 주소(slug)도 함께 준다");
r = await registerInstitution(env, "pm@sample-center.example.org", "slug-a.or.kr", "sca");
ok("등록 성공", r.ok === true, JSON.stringify(r));
ok("기관 행에 주소가 박힌다", r.institution.slug === "sca", String(r.institution.slug));
ok("상태는 여전히 pending(이름은 첫 관리자가 짓는다)", r.institution.status === "pending");
ok("기관명은 아직 비어 있다", r.institution.name === null);
ok("주소로 기관을 되찾을 수 있다", (await getInstitutionBySlug(env, "sca"))?.domain === "slug-a.or.kr");
let claim = await getSlugClaim(env, "sca");
ok("★ 주소 이력(institution_slugs)에도 함께 남는다", !!claim, JSON.stringify(claim));
ok("이력이 이 기관을 가리킨다", Number(claim.institution_id) === Number(r.institution.id), JSON.stringify(claim));
ok("주소를 준 사람이 기록된다", claim.claimed_by === "pm@sample-center.example.org", JSON.stringify(claim));
let det = await env.CONTROL.prepare(
  "SELECT detail FROM control_audit WHERE action = 'institution.register' AND target = ?1").bind("slug-a.or.kr").first();
ok("조작 이력 문구에 주소가 적힌다", /주소 \/sca/.test(det?.detail || ""), det?.detail);

r = await registerInstitution(env, "pm@sample-center.example.org", "slug-b.or.kr", "  SC-B  ");
ok("앞뒤 공백과 대문자는 정리해 받는다", r.ok === true && r.institution.slug === "sc-b", JSON.stringify(r.institution));
ok("이력도 정리된 형태로 남는다", (await getSlugClaim(env, "sc-b"))?.slug === "sc-b");

// ── 22. 주소를 비운 채 등록 ────────────────────────────────────────────────
section("22. 주소 없이도 등록된다(나중에 setInstitutionSlug 로 붙인다)");
const slugRowCount = async () =>
  Number((await env.CONTROL.prepare("SELECT COUNT(*) AS n FROM institution_slugs").bind().first()).n);
const before = await slugRowCount();
r = await registerInstitution(env, "pm@sample-center.example.org", "noslug-1.or.kr");
ok("인자를 아예 안 주면 등록되고 주소는 null", r.ok === true && r.institution.slug === null, JSON.stringify(r.institution));
r = await registerInstitution(env, "pm@sample-center.example.org", "noslug-2.or.kr", null);
ok("null 을 줘도 등록되고 주소는 null", r.ok === true && r.institution.slug === null, JSON.stringify(r.institution));
r = await registerInstitution(env, "pm@sample-center.example.org", "noslug-3.or.kr", "   ");
ok("빈 문자열·공백만 줘도 등록되고 주소는 null", r.ok === true && r.institution.slug === null, JSON.stringify(r.institution));
ok("주소 없는 등록은 이력을 한 줄도 남기지 않는다", (await slugRowCount()) === before, `${before} → ${await slugRowCount()}`);
det = await env.CONTROL.prepare(
  "SELECT detail FROM control_audit WHERE action = 'institution.register' AND target = ?1").bind("noslug-1.or.kr").first();
ok("조작 이력에 '주소 미부여' 라고 적힌다", /주소 미부여/.test(det?.detail || ""), det?.detail);

// ── 23. 형식이 틀린 주소 ───────────────────────────────────────────────────
/* ★ 여기서 정말 중요한 것은 "거부된다" 가 아니라 **기관 행이 아예 안 생긴다** 는 것이다.
   주소만 튕기고 기관 행이 먼저 만들어져 버리면, 개발자는 실패 화면을 보고 다시 등록하는데
   그때는 409(이미 등록된 도메인)가 난다 — 주소도 이름도 없는 기관 하나가 영영 남는다. */
section("23. 형식이 틀린 주소는 거부되고 기관 행도 안 생긴다");
let bi = 0;
for (const bad of ["a", "-abc", "ab cd", "샘플", "ab.cd", "AB_CD", "x".repeat(33)]) {
  const dom = `bad-${bi}.or.kr`;
  const rr = await registerInstitution(env, "pm@sample-center.example.org", dom, bad);
  ok(`거부(400): ${JSON.stringify(bad)}`, rr.ok === false && rr.status === 400, JSON.stringify(rr));
  ok(`★ 부분 등록이 남지 않는다: ${dom}`, (await getInstitution(env, dom)) === null);
  bi++;
}
r = await registerInstitution(env, "pm@sample-center.example.org", "badmsg.or.kr", "-abc");
ok("규칙을 사람 말로 알려 준다", /영문 소문자·숫자·하이픈으로 2~32자/.test(r.error || ""), r.error);

// ── 24. 예약어 주소 ────────────────────────────────────────────────────────
/* 예약어를 내주면 그 기관 페이지가 영영 안 열리거나, 반대로 기관 하나가 /api 같은
   시스템 경로를 가려 버린다. 등록 시점 말고는 막을 자리가 없다. */
section("24. 예약어는 기관 주소로 줄 수 없다");
for (const w of ["api", "health", "admin"]) {
  const dom = `res-${w}.or.kr`;
  const rr = await registerInstitution(env, "pm@sample-center.example.org", dom, w);
  ok(`"${w}" 거부(400)`, rr.ok === false && rr.status === 400, JSON.stringify(rr));
  ok(`"${w}" — 시스템이 쓰는 주소라고 알려 준다`, /시스템이 쓰는 주소/.test(rr.error || ""), rr.error);
  ok(`"${w}" — 기관 행이 남지 않는다`, (await getInstitution(env, dom)) === null);
}

// ── 25. 이미 쓰이고 있는 주소 ──────────────────────────────────────────────
section("25. 다른 기관이 지금 쓰고 있는 주소는 못 가져간다");
r = await registerInstitution(env, "pm@sample-center.example.org", "dup-slug.or.kr", "SCA");
ok("409 로 거부", r.ok === false && r.status === 409, JSON.stringify(r));
ok("이미 쓰이는 주소라고 알려 준다", /이미 쓰이는 주소입니다: \/sca/.test(r.error || ""), r.error);
ok("★ 기관 행이 남지 않는다", (await getInstitution(env, "dup-slug.or.kr")) === null);
ok("원래 주인은 그대로다", (await getInstitutionBySlug(env, "sca"))?.domain === "slug-a.or.kr");

// ── 26. 예전에 다른 기관이 쓰다가 놓은 주소 ────────────────────────────────
/* ★ 이 검사가 깨지면 무엇이 사고인가 —
   주소는 곧 그 기관 D1 바인딩의 이름이다(slug 'sc-b' → wrangler.toml 의 DB_SC_B).
   A 기관이 주소를 옮기면 옛 주소는 institutions 에서 **다시 비지만** wrangler.toml 의 옛
   바인딩은 그대로 남아 있다. 그 빈자리에 B 기관을 넣는 순간, B 관리자가 A 기관의 수업·
   참여자 실명을 읽고 A 의 DB 에 출결을 쓴다 — 오류도 경고도 없다(control.js 의 2026-09-01
   실측 기록). institutions 의 UNIQUE 는 "지금 겹치는 것" 만 막으므로 이 검사(institution_slugs)
   가 유일한 방어다. 25절이 통과해도 이 절이 깨지면 사고는 그대로 열려 있다. */
section("26. ★ 예전에 다른 기관이 쓰다가 놓은 주소는 다시 줄 수 없다");
r = await setInstitutionSlug(env, "pm@sample-center.example.org", "slug-b.or.kr", "sc-b2");
ok("먼저 그 기관이 주소를 옮긴다", r.ok === true && r.institution.slug === "sc-b2", JSON.stringify(r));
ok("옛 주소는 institutions 에서 비었다", (await getInstitutionBySlug(env, "sc-b")) === null);
ok("그래도 주소 이력에는 남아 있다", !!(await getSlugClaim(env, "sc-b")));
r = await registerInstitution(env, "pm@sample-center.example.org", "reuse.or.kr", "sc-b");
ok("★ 놓아 준 주소로는 새 기관을 등록할 수 없다(409)", r.ok === false && r.status === 409, JSON.stringify(r));
ok("왜 막혔는지 이유를 적어 준다", /예전에 다른 기관이 쓰던 주소/.test(r.error || ""), r.error);
ok("어느 바인딩이 문제인지까지 짚어 준다(DB_SC_B)", /DB_SC_B/.test(r.error || ""), r.error);
ok("★ 기관 행이 남지 않는다", (await getInstitution(env, "reuse.or.kr")) === null);
claim = await getSlugClaim(env, "sc-b");
ok("옛 이력의 주인은 바뀌지 않는다",
  Number(claim.institution_id) === Number((await getInstitution(env, "slug-b.or.kr")).id), JSON.stringify(claim));

// ── 27. 도메인이 중복이면 함께 보낸 주소는 소모되지 않는다 ─────────────────
/* control.js 는 도메인 중복을 **주소 검사보다 먼저** 본다. 그래서 실패한 등록 시도가
   주소를 물고 가지 않는다 — 물고 가면 그 주소는 아무 기관 것도 아닌 채로 26절 규칙에
   걸려 영영 못 쓰게 된다(오타 한 번에 좋은 주소가 하나씩 죽는다). */
section("27. 이미 등록된 도메인을 다시 등록해도 그때 보낸 주소는 소모되지 않는다");
r = await registerInstitution(env, "pm@sample-center.example.org", "slug-a.or.kr", "still-free");
ok("도메인 중복이라 409", r.ok === false && r.status === 409, JSON.stringify(r));
ok("주소가 아니라 도메인 때문이라고 알려 준다", /이미 등록된 도메인입니다/.test(r.error || ""), r.error);
ok("★ 함께 보낸 주소가 이력에 잡히지 않는다", (await getSlugClaim(env, "still-free")) === null);
ok("원래 기관의 주소도 건드리지 않는다", (await getInstitution(env, "slug-a.or.kr")).slug === "sca");
r = await registerInstitution(env, "pm@sample-center.example.org", "later.or.kr", "still-free");
ok("★ 그 주소는 여전히 다른 기관에 줄 수 있다", r.ok === true && r.institution.slug === "still-free", JSON.stringify(r));


// ── 28. 로그인 감사 ────────────────────────────────────────────────────────
/* ★ 이 검사가 지키는 것 — "누가 언제 어느 제공자로 들어왔는가" 를 나중에 답할 수 있는가.
   2026-09-10 이전에는 로그인 기록이 한 줄도 없어서, "네이버 멤버관리에 등록한 아이디가
   전부 들어오는 것 같다" 는 물음에 코드를 읽어 연역하는 것 말고 방법이 없었다.
   실패한 로그인을 남기지 않는 것도 함께 지킨다 — 로그인 화면은 누구에게나 열려 있어,
   실패를 남기면 남의 이메일 주소를 아무나 이 표에 쌓을 수 있다. */
section("28. 로그인 감사 — 통과한 로그인만, 새로고침으로 늘지 않게");
const 감사읽기 = async (email) => {
  const { results } = await env.CONTROL.prepare(
    "SELECT at, actor, action, target, detail FROM control_audit WHERE action = 'auth.login' AND actor = ?1 ORDER BY id",
  ).bind(email).all();
  return results || [];
};

await auditLogin(env, {
  email: "audit-user@slug-a.or.kr", provider: "naver", mode: MODE.USER,
  institution: { domain: "slug-a.or.kr" }, via: "domain",
});
let 기록 = await 감사읽기("audit-user@slug-a.or.kr");
ok("로그인이 한 줄 남는다", 기록.length === 1, JSON.stringify(기록));
ok("제공자를 적는다", /제공자 naver/.test(기록[0]?.detail || ""), 기록[0]?.detail);
ok("등급을 적는다", /등급 user/.test(기록[0]?.detail || ""), 기록[0]?.detail);
ok("판정 경로를 적는다", /경로 domain/.test(기록[0]?.detail || ""), 기록[0]?.detail);
ok("어느 기관인지 적는다", 기록[0]?.target === "slug-a.or.kr", 기록[0]?.target);
ok("★ 토큰·tid 같은 값은 담지 않는다", !/tid|token|Bearer/i.test(기록[0]?.detail || ""), 기록[0]?.detail);

await auditLogin(env, {
  email: "audit-user@slug-a.or.kr", provider: "naver", mode: MODE.USER,
  institution: { domain: "slug-a.or.kr" }, via: "domain",
});
기록 = await 감사읽기("audit-user@slug-a.or.kr");
ok("★ 30분 안의 같은 제공자 재로그인은 줄을 늘리지 않는다", 기록.length === 1, JSON.stringify(기록));

await auditLogin(env, {
  email: "audit-user@slug-a.or.kr", provider: "google", mode: MODE.USER,
  institution: { domain: "slug-a.or.kr" }, via: "domain",
});
기록 = await 감사읽기("audit-user@slug-a.or.kr");
ok("★ 다른 제공자로 들어오면 그것은 새 줄이다", 기록.length === 2, JSON.stringify(기록));

await auditLogin(env, { email: "", provider: "naver", mode: MODE.USER });
const 전체 = await env.CONTROL.prepare(
  "SELECT actor FROM control_audit WHERE action = 'auth.login'",
).all();
ok("★ 이메일이 없으면 아무것도 남기지 않는다",
  (전체.results || []).every((r) => !!r.actor), JSON.stringify(전체.results));

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══\n`);
process.exit(fail ? 1 : 0);
