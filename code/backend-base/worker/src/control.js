// ═══════════════════════════════════════════════════════════════════════════
// 컨트롤 DB — 도메인 → 기관 매핑과 3모드 판정을 여기 한 곳에서만 한다.
//
//   · 개발자 모드 전용 도메인은 wrangler.toml [vars] DEV_EMAIL_DOMAIN 한 곳에서 정한다
//     (도메인 소유자·코드 공급자). 기관 로그인과는 무관하다.
//   · 새 기관은 아무나 만들 수 없다. **개발자가 도메인을 먼저 등록**하고(status='pending'),
//     그 도메인으로 **처음 로그인한 사람이 기관명·로고를 입력**하면서 그 기관의
//     첫 관리자가 된다(status='active').
//
// D31: 이 DB 에는 참여자 데이터가 한 줄도 들어가지 않는다. 도메인·기관명·로고·관리자 이메일뿐.
// ═══════════════════════════════════════════════════════════════════════════

/** 세 가지 모드. 화면·권한·진입경로가 전부 이 값으로 갈린다. */
export const MODE = {
  DEV: "dev", // 개발자 — 전체 코드 유지보수 · 전체 기관 계정 관리. 기관 데이터는 못 본다
  ADMIN: "adm", // 관리자 — 강사 코드 부여 · 수업 데이터 입력 · 전체 회차 열람
  USER: "user", // 사용자(강사) — 담당 수업 당일 출석 입력만
};

/* 개발자 모드 도메인. **값이 없으면 빈 문자열** — 그때는 개발자 모드가 아무에게도 열리지 않는다
   (fail-closed). 예전에는 특정 기관 도메인으로 떨어지는 기본값이 있어서, 이 값을 빠뜨린 다른
   배포에서 그 도메인 계정이 개발자 판정 후보가 됐다. 운영 값은 wrangler.toml [vars] 에 명시돼 있다. */
export function devDomain(env) {
  return String(env.DEV_EMAIL_DOMAIN || "").trim().toLowerCase().replace(/^@/, "");
}

const 도메인정규화 = (v) => String(v || "").trim().toLowerCase().replace(/^@/, "");

export function devReservedDomains(env) {
  const 목록 = 도메인정규화(env.DEV_RESERVED_DOMAINS || "").split(",").map(도메인정규화).filter(Boolean);
  return new Set([devDomain(env), ...목록].filter(Boolean));
}

/** 이 도메인은 개발자용으로 비워 둔 이름인가(= 기관이 될 수 없다). */
export function isDevReservedDomain(env, domain) {
  return devReservedDomains(env).has(도메인정규화(domain));
}

/** 이메일에서 도메인만. 없으면 null. */
export function domainOf(email) {
  const at = String(email || "").lastIndexOf("@");
  return at < 0 ? null : email.slice(at + 1).toLowerCase();
}

export function isDevAccount(env, email, tid) {
  const d = domainOf(email);
  const dev = devDomain(env);
  if (!dev || !d || d !== dev) return false;
  const devTid = String(env.DEV_ENTRA_TENANT_ID || "").toLowerCase();
  return !!devTid && String(tid || "").toLowerCase() === devTid;
}

const now = () => new Date().toISOString();

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;

/* 예약어 — 프론트 주소나 API 경로와 겹치면 그 기관 페이지가 영영 안 열리거나,
   반대로 기관 하나가 시스템 경로를 가려 버린다. 등록 시점에 막는 것이 유일한 수단이다. */
const RESERVED_SLUGS = new Set([
  "api", "t", "health", "assets", "static", "public", "admin", "dev",
  "setup", "login", "index", "favicon",
]);

/** 저장·조회 모두 이 함수를 통과시킨다. COLLATE NOCASE 는 ASCII 만 접으므로 앱에서도 낮춘다. */
export function normalizeSlug(raw) {
  return String(raw || "").trim().toLowerCase();
}

/** 형식·예약어 검사. @returns {{ok:true, slug}} | {{ok:false, status, error}} */
export function validateSlug(raw) {
  const slug = normalizeSlug(raw);
  if (!SLUG_RE.test(slug)) {
    return {
      ok: false, status: 400,
      error: "기관 주소는 영문 소문자·숫자·하이픈으로 2~32자여야 하고, 하이픈으로 시작할 수 없습니다.",
    };
  }
  if (RESERVED_SLUGS.has(slug)) {
    return { ok: false, status: 400, error: `"${slug}" 는 시스템이 쓰는 주소라 기관 주소로 쓸 수 없습니다.` };
  }
  return { ok: true, slug };
}

const SLUG_USED_BEFORE = (sg) =>
  `/${sg} 는 예전에 다른 기관이 쓰던 주소라 다시 줄 수 없습니다. ` +
  `주소는 곧 그 기관 D1 바인딩의 이름(DB_${sg.replace(/-/g, "_").toUpperCase()})이어서, ` +
  `다시 주면 새 기관이 옛 기관의 데이터베이스에 쓰게 됩니다. 다른 주소를 쓰십시오.`;

/** 컨트롤 DB 바인딩. 없으면 설정 실수이므로 명확히 알린다. */
function ctl(env) {
  if (!env.CONTROL) throw new Error("컨트롤 DB 바인딩(CONTROL)이 없습니다. wrangler.toml 을 확인하십시오.");
  return env.CONTROL;
}

// ── 기관이 정하는 화면 설정 두 가지 — 뼈대 하나를 공유한다 ──────────────────
//
//   ① institutions.text_size  강사 화면 글씨 크기의 기본값        (2026-09-16)
//   ② institutions.app_ratio  앱 전체 화면의 세로:가로 비율 상한  (2026-09-17)
//
// ★ 왜 한 벌로 묶었나(두 벌로 베끼지 않은 이유):
//   둘은 성질이 완전히 같다 — 값이 몇 개 안 되는 문자열, 컨트롤 DB 의 institutions 한 칸,
//   로그인 응답(publicInstitution)과 로그인 전 공개 응답(tenant.js 의 openInstitution)에
//   함께 실림, **그리고 이행이 늦어도 로그인이 막히면 안 됨**.
//   마지막 항목이 결정적이다. 컨트롤 DB 는 한 곳이라 여기서 던지면 **모든 기관의 로그인이
//   한꺼번에** 막힌다. 탐침·퇴행을 두 벌 만들면 "한쪽만 고쳤다" 가 반드시 생기고, 그 실수의
//   대가가 전 기관 로그인 중단이다. 그래서 목록·정규화·검증·탐침·퇴행을 instSetting 하나에
//   두고 **값만 갈아 끼운다.** 세 번째 설정이 생겨도 여기에 한 줄 더할 뿐이다.
//
// ★ 갈라 둔 것은 딱 둘이다 — 값 목록과 사람이 읽는 이름. 그 둘은 화면과 한 벌이라
//   공유할 수 있는 성질이 아니다(글씨 크기는 순서가 곧 단계, 비율은 순서가 의미 없다).

/**
 * 기관 설정 한 칸을 만든다. 돌려주는 것은 그 칸을 다루는 함수 묶음이다.
 *
 * @param column      컬럼 이름(탐침 SELECT 에 그대로 들어간다 — 바깥 입력을 넣지 말 것)
 * @param choices     [[값, 사람이 읽는 이름], …]. **순서가 의미를 갖는 설정도 있다**(글씨 크기)
 * @param fallback    이행 전·모르는 값·빈 값이 접히는 곳. **이행 SQL 의 DEFAULT 와 같아야 한다**
 * @param say         오류 문구에 쓰는 설정 이름("글씨 크기")
 * @param migration   이 칸을 붙이는 이행 파일 이름(409 문구가 사람에게 알려 준다)
 * @param meanwhile   이행 전까지 사람이 어떻게 지내는지 한 문장
 */
function instSetting({ column, choices, fallback, say, migration, meanwhile }) {
  const values = choices.map(([v]) => v);
  const nameList = choices.map(([v, n]) => `${n}(${v})`).join("·");

  /** 읽을 때 쓰는 관대한 정규화 — 모르는 값·빈 값·컬럼 자체가 없는 경우 전부 기본값으로. */
  const normalize = (raw) => {
    const v = String(raw ?? "").trim().toLowerCase();
    return values.includes(v) ? v : fallback;
  };

  /**
   * 쓸 때 쓰는 엄격한 검사 — 모르는 값은 **400 으로 거절**한다.
   *
   * ★ DB 의 CHECK 제약에만 맡기지 않는 이유: 거기 걸리면 D1 이 던지고 라우트는 500 을 낸다.
   *   500 화면은 "무엇이 잘못됐는지" 를 사람에게 말해 주지 못한다. 여기서 먼저 잡아
   *   고칠 수 있는 문장으로 돌려준다. CHECK 는 그 뒤의 마지막 그물로 남겨 둔다.
   */
  const validate = (raw) => {
    const v = String(raw ?? "").trim().toLowerCase();
    if (!values.includes(v)) {
      return {
        ok: false, status: 400,
        error: `${say} 값이 올바르지 않습니다(${raw}). ${nameList} 중 하나여야 합니다.`,
      };
    }
    return { ok: true, value: v };
  };

  /**
   * 컨트롤 DB 에 이 칸이 있는가 — **탐침 SELECT 한 줄로** 판정한다.
   *
   * ★ 이 파일에서 제일 조심스러운 자리다. 컨트롤 DB 는 **로그인 경로**다.
   *   워커 배포와 이행 SQL 은 다른 명령이라 반드시 어긋나는 창이 생기는데, 배포가 먼저
   *   나가면 `SELECT … <칸>` 이 `no such column` 으로 죽고 그 순간 **모든 기관의 로그인
   *   전체가 막힌다**(기관 DB 와 달리 컨트롤 DB 는 한 곳이라 한 기관이 아니라 전부가 막힌다).
   *   그래서 칸이 없으면 그 칸을 빼고 질의하고 값은 fallback 으로 곱게 퇴행한다.
   *   모양은 class-schema.js 의 hasRecurrenceColumns() 와 같다. 그쪽 머리말에 왜 PRAGMA 가
   *   아니라 탐침 SELECT 인지가 길게 적혀 있다(요지: 이 질의가 D1 에서 되는 것은 운영이 증명한다).
   *
   * ★ **true 만 캐시한다. false 는 절대 캐시하지 않는다.** 칸은 한 번 생기면 사라지지 않으므로
   *   true 는 영원히 유효하다. 반대로 false 를 캐시하면 담당자가 이행을 건 **뒤에도** 살아 있는
   *   isolate 가 계속 옛 경로를 타서 "걸었는데 왜 그대로냐" 가 된다. false 인 동안의 대가는
   *   요청마다 탐침 한 번인데, 그것은 비정상 상태(이행 전)에서만 내는 비용이다.
   *
   * ★ 캐시 키가 **바인딩 객체 자체**(WeakSet)인 이유: 컨트롤 DB 는 한 곳뿐이라 이름으로 키를
   *   잡으면 사실상 전역 불리언이 되고, 서로 다른 컨트롤 DB 를 든 두 env(테스트가 그렇다.
   *   칸 없는 판과 있는 판을 나란히 띄운다)가 **남의 답을 물려받는다.** 객체 신원으로 잡으면
   *   그 일이 없다. 신원이 요청마다 바뀌는 환경이라면 캐시가 안 맞을 뿐 — 탐침 한 번이 더
   *   나갈 뿐이고 판정은 언제나 안전한 쪽이다.
   *
   * ★ WeakSet 은 **설정마다 하나씩** 만들어진다(이 함수가 부를 때마다 새로 닫힌다).
   *   한 벌로 합치면 text_size 만 이행된 DB 에서 app_ratio 까지 있다고 잘못 답한다.
   */
  const READY = new WeakSet();
  const has = async (env) => {
    const db = ctl(env);
    if (READY.has(db)) return true;
    try {
      await db.prepare(`SELECT ${column} FROM institutions LIMIT 1`).all();
    } catch (e) {
      /* class-schema.js 와 같은 가름 — `no such column` 은 이행 전이라는 뜻이고 정상 상태라
         로그를 내지 않는다(이행 전에는 요청마다 여기를 지나므로 한 줄만 찍어도 운영 로그가
         도배된다). 그 밖의 오류만 남긴다. 못 갈라도 판정은 false 로 같다. */
      const msg = String(e?.message || e);
      if (!/no such column/i.test(msg)) {
        console.error(`institutions 스키마 확인 실패(${say} 없이 진행합니다):`, msg);
      }
      return false;
    }
    READY.add(db);
    return true;
  };

  /* 칸이 아직 없는 컨트롤 DB 에 저장을 시도했을 때 — **조용히 무시하지 않는다.**
     무시하면 관리자는 저장됐다고 믿고 화면을 떠나는데 값은 어디에도 없다.
     무엇을 해야 하는지(이행 파일 이름)와 그때까지 어떻게 지내는지까지 말해 준다.
     (읽기 쪽은 그냥 fallback 으로 퇴행한다 — 로그인은 이 상태에서도 막히지 않는다.) */
  const notMigrated = () => ({
    ok: false, status: 409,
    error: `이 기능은 컨트롤 데이터베이스 이행이 아직 안 된 상태입니다. `
         + `담당 개발자에게 sql/${migration} 적용을 요청해 주십시오. ${meanwhile}`,
  });

  return { column, values, fallback, normalize, validate, has, notMigrated };
}

// ── ① 강사 화면 글씨 크기 ───────────────────────────────────────────────────
// 값 세 개가 화면의 세 단계와 한 벌이다: normal(1배) · large(1.5배) · xlarge(2배).
// deploy/index.html 의 TEXT_SIZE_CLASSES(["", "tsize-lg", "tsize-xl"])와 **순서까지** 같다 —
// 프런트가 이 배열의 첨자로 단계를 주고받으므로 순서를 바꾸면 화면이 엉뚱한 크기로 뜬다.
const TEXT_SIZE = instSetting({
  column: "text_size",
  choices: [["normal", "보통"], ["large", "크게"], ["xlarge", "아주 크게"]],
  fallback: "normal",
  say: "글씨 크기",
  migration: "migrate-control-add-text-size.sql",
  meanwhile: "그때까지 강사 화면은 '보통' 으로 시작하고, 강사가 기기에서 직접 키울 수 있습니다.",
});

/** 순서가 곧 단계(0·1·2)다. DB CHECK · schema-control.sql 과 같은 목록이어야 한다. */
export const TEXT_SIZES = TEXT_SIZE.values;
/** 이행 SQL 의 DEFAULT 와 같아야 한다 — 다르면 "이행 전 화면" 과 "이행 후 화면" 이 갈린다. */
export const TEXT_SIZE_DEFAULT = TEXT_SIZE.fallback;
export const normalizeTextSize = TEXT_SIZE.normalize;
export const validateTextSize = TEXT_SIZE.validate;
export const hasTextSizeColumn = TEXT_SIZE.has;

// ── ② 앱 화면의 세로:가로 비율 상한 ─────────────────────────────────────────
//
// ★ 2026-09-18 — **'half' 가 정식 값이 되었고, 그것이 기본값이다.**
//   'half' 는 "본문 폭 = 창 폭의 절반(50vw) · 가운데 · 1025px 이상에서만" 이다. 2026-09-17 에는
//   프런트 안에만 있던 토큰이었는데, 서버가 값을 내려보내는 순간 프런트 기본값이 밀려나
//   어느 기관에도 걸리지 않았다(라이브 실측: /yh → '4:3' · /demo → 'none'). 그래서 서버·DB·
//   셀렉터가 함께 아는 값으로 올렸다. 이행은 sql/migrate-control-app-ratio-half.sql.
//
// ★ 값은 **세로:가로** 순서로 읽는다. '5:3' 은 세로가 5, 가로가 3 — 곧 노트처럼 세로로 긴
//   모양이다. CSS 가 실제로 쓰는 것은 그 역수(가로/세로)이고, 그 변환표는 화면 쪽에 있다
//   (deploy/index.html 의 APP_RATIO_WH: '5:3'→0.6 · '4:3'→0.75 · '3:2'→0.6667).
//   서버는 문자열을 그대로 보관하고 숫자를 모른다 — 숫자를 아는 곳이 둘이면 어긋난다.
//
// ★ 'half' 와 'none' 은 그 변환표(APP_RATIO_WH)에 **없다.** 둘 다 높이에서 폭을 끌어오는
//   산수를 쓰지 않기 때문이다 — 'half' 는 뷰포트 **폭** 기준이고 'none' 은 상한 자체가 없다.
//
// ★ 'none' 은 "상한 없음" 이고, 그 화면은 이 기능이 생기기 전과 **완전히 같다.**
//   관리자가 누를 수 있는 되돌리기 버튼이 곧 이 값이다(관리 화면의 표가 좁아서 쓰기 나쁘면
//   사람이 여기로 돌아갈 수 있어야 한다 — 그래서 값 하나를 그 용도로 비워 두었다).
//
// ★ 순서에 의미가 없다(글씨 크기와 다른 점). 프런트는 문자열로만 주고받는다.
const APP_RATIO = instSetting({
  column: "app_ratio",
  choices: [
    ["half", "화면 절반"],
    ["5:3", "세로로 긴 노트형"],
    ["4:3", "조금 넓게"],
    ["3:2", "중간"],
    ["none", "제한 없음"],
  ],
  fallback: "half",
  say: "화면 비율",
  /* ⚠️ 칸 자체가 아예 없는 컨트롤 DB(2026-09-17 이전 판)라면 먼저
        migrate-control-add-app-ratio.sql 로 칸을 붙인 뒤 아래 파일을 걸어야 한다.
        아래 파일은 표를 **재생성**하는 것이라 칸이 이미 있다고 전제한다. */
  migration: "migrate-control-app-ratio-half.sql",
  meanwhile: "그때까지 화면은 기본값(창 폭의 절반)으로 보입니다.",
});

/** DB CHECK · schema-control.sql · deploy/index.html 의 <select id="instAppRatio"> 옵션과
 *  **순서까지** 같은 목록이어야 한다. (APP_RATIO_WH 사전은 이 목록에서 'half'·'none' 을 뺀 것이다.) */
export const APP_RATIOS = APP_RATIO.values;
/** 이행 SQL 의 DEFAULT 와 같아야 한다 — 2026-09-18 부터 **'half'** 다.
 *  ⚠️ text_size 와 달리 이 기본값은 **도입 전 화면과 같지 않다**(도입 전에는 상한이 없었다).
 *     그래서 이행 파일 머리말이 "거는 순간 화면이 실제로 바뀐다" 고 경고한다.
 *  ★ deploy/index.html 의 APP_RATIO_DEFAULT 와 **같은 값**이다. 2026-09-17 판에서는 둘이
 *    일부러 어긋나 있었으나(서버 '5:3' / 화면 'half'), 지금은 어긋나면 그것이 회귀다. */
export const APP_RATIO_DEFAULT = APP_RATIO.fallback;
export const normalizeAppRatio = APP_RATIO.normalize;
export const validateAppRatio = APP_RATIO.validate;
export const hasAppRatioColumn = APP_RATIO.has;

/** 두 설정을 한 줄에 세워 둔다 — 질의 칸 고르기·퇴행이 이 배열 하나만 돈다. */
const INST_SETTINGS = [TEXT_SIZE, APP_RATIO];

const INST_COLS = "id, domain, slug, name, logo_mime, status, registered_by, named_by, created_at, updated_at, row_version, entra_tenant_id";
const INST_COLS_LOGO = INST_COLS.replace("logo_mime", "logo_mime, logo_data");

/**
 * 이행 여부에 맞춘 칸 목록. 아직 없는 칸은 질의에서 통째로 사라진다.
 * ★ 설정마다 탐침이 따로 돈다 — text_size 는 이행됐는데 app_ratio 는 아직인 **중간 상태**가
 *   실제로 존재하기 때문이다(이행 SQL 이 두 파일이라 두 번에 나눠 걸린다).
 */
async function instCols(env, withLogo) {
  const base = withLogo ? INST_COLS_LOGO : INST_COLS;
  const extra = [];
  for (const s of INST_SETTINGS) if (await s.has(env)) extra.push(s.column);
  /* ★ 2026-10-14 접속 IP 고정 — 같은 행에 얹어 읽는다(요청당 추가 D1 읽기 0). 칸이 없으면 빠지고
     iplock.js policyFromRow 가 '꺼짐' 으로 읽는다. */
  if (await hasIpLockColumns(env)) extra.push(IP_LOCK_COLS);
  return extra.length ? `${base}, ${extra.join(", ")}` : base;
}

// ── 접속 IP 고정(2026-10-14) — 칸 탐침 · 정책 읽기 · 저장 ───────────────────────
// 이행: sql/migrate-control-add-ip-lock.sql. 판정 규칙·예외는 iplock.js 머리말.
// ★ 탐침 캐시: true 는 영구(바인딩 객체 신원 WeakSet). ★ 2026-10-14 D9 — false("no such column")도 **60초** 캐시한다.
//   예전엔 true 만 캐시해 이행 전에는 인증 요청마다 탐침 질의가 +1 이었다(컨트롤 D1 읽기 낭비). 대가: 이행을 건 뒤 최대 60초
//   다른 isolate 가 '꺼짐'(칸 없음)으로 읽는다 — 이번 배포는 이행을 워커보다 먼저 걸므로 실제로는 생기지 않는다(방어용).
//   관리자 GET /api/admin/ip-lock·저장은 { fresh:true } 로 캐시를 건너뛰어 이행 직후에도 바로 쓸 수 있다.
//   "no such column" 이 아닌 오류(일시 장애)는 캐시하지 않는다 — 다음 요청이 다시 확인한다.
//   칸이 없으면 질의에서 빠지고 정책은 '꺼짐' 이다 → 이행 전 배포에서 기존 기관 동작 변화 0.
const IP_LOCK_COLS = "ip_lock, ip_allow, ip_lock_changed_at, ip_lock_changed_by";
const IP_LOCK_READY = new WeakSet();
const IP_LOCK_ABSENT = new WeakMap();   /* db → 다시 확인할 시각(ms) */
export const IP_LOCK_ABSENT_TTL_MS = 60_000;
export async function hasIpLockColumns(env, { nowMs = Date.now(), fresh = false } = {}) {
  const db = ctl(env);
  if (IP_LOCK_READY.has(db)) return true;
  if (!fresh && (IP_LOCK_ABSENT.get(db) ?? 0) > nowMs) return false;
  try {
    await db.prepare(`SELECT ${IP_LOCK_COLS} FROM institutions LIMIT 1`).all();
  } catch (e) {
    const msg = String(e?.message || e);
    if (/no such column/i.test(msg)) IP_LOCK_ABSENT.set(db, nowMs + IP_LOCK_ABSENT_TTL_MS);
    else console.error("institutions 스키마 확인 실패(접속 IP 고정 없이 진행합니다):", msg);
    return false;
  }
  IP_LOCK_ABSENT.delete(db);
  IP_LOCK_READY.add(db);
  return true;
}

/* 강사 출입증처럼 기관 행을 따로 읽지 않는 경로용 — isolate 캐시 30초.
   ★ 캐시 이유: 출입증 요청마다 컨트롤 D1 을 한 번 더 읽지 않게(무료 한도). 대가는 관리자가 바꾼 뒤
     **최대 30초** 다른 isolate 가 옛 정책을 쓰는 것뿐이다(같은 isolate 는 저장 즉시 비운다).
   ★ 조회 실패(컨트롤 D1 일시 장애)는 던진다 — 호출자가 503 으로 거절한다(조용히 '꺼짐' 으로 읽지 않는다).
   ★ 2026-10-29 [1-2] — 같은 질의에 **status** 를 함께 읽는다(추가 조회 0). auth.js requireActor 가
     status !== 'active' 인 기관의 출입증을 401 로 거절한다. 그래서 IP 고정 이행 **전** DB 에서도
     이제 행을 읽는다(ip_* 칸만 빠진다 — policyFromRow 가 '꺼짐' 으로 읽는다).
     행이 없으면(null) 캐시하지 않는다. setInstitutionStatus·deleteInstitution 은 끝에서 forgetIpPolicy 로 비운다. */
export const IP_POLICY_TTL_MS = 30_000;
const IP_POLICY_CACHE = new WeakMap();
export async function ipLockRowForInst(env, instId, { nowMs = Date.now() } = {}) {
  const n = Number(instId);
  if (!Number.isInteger(n) || n <= 0) return null;
  const db = ctl(env);
  let m = IP_POLICY_CACHE.get(db);
  if (!m) { m = new Map(); IP_POLICY_CACHE.set(db, m); }
  const hit = m.get(n);
  if (hit && nowMs - hit.at < IP_POLICY_TTL_MS) {
    /* ★ 2026-11-04 status 는 캐시하지 않는다 — 기관 중지가 다른 isolate 에서도 다음 요청부터 반영된다.
       캐시가 따뜻할 때도 컨트롤 D1 을 PK 1행 읽는다(요청당 1회 — 캐시가 식었을 때 아래 전체 조회와 같은 수).
       IP 정책(ip_*)만 30초 캐시를 그대로 쓴다. 조회 실패는 던진다 → 호출자 503. */
    const st = await db.prepare("SELECT status FROM institutions WHERE id = ?1 LIMIT 1").bind(n).first();
    if (!st) { m.delete(n); return null; }
    return { ...hit.row, status: st.status };
  }
  /* 이행 전이면 ip_* 칸만 빠진다 → policyFromRow 가 '꺼짐'. status 는 언제나 읽는다. */
  const cols = (await hasIpLockColumns(env)) ? `id, domain, slug, status, ${IP_LOCK_COLS}` : "id, domain, slug, status";
  const row = await db.prepare(`SELECT ${cols} FROM institutions WHERE id = ?1 LIMIT 1`).bind(n).first();
  if (!row) return null;   /* 없는 기관은 캐시하지 않는다 */
  m.set(n, { at: nowMs, row });
  if (m.size > 500) m.clear();
  return row;
}
export function forgetIpPolicy(env, instId) {
  try { IP_POLICY_CACHE.get(ctl(env))?.delete(Number(instId)); } catch { /* 바인딩 없음 */ }
}

/**
 * 관리자 저장. 값 검사(목록 형식·켜기+빈 목록)는 라우트가 iplock.js 로 먼저 끝낸 뒤 부른다.
 * ★ 기관은 언제나 **토큰이 판정한 자기 기관 id** 로만 부른다(updateInstitution 과 같은 규칙).
 */
export async function saveIpLock(env, actorEmail, instId, { enabled, list }) {
  const n = Number(instId);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`saveIpLock(): 기관ID 가 올바르지 않습니다(${instId}).`);
  if (!(await hasIpLockColumns(env, { fresh: true }))) {
    return { ok: false, status: 409, code: "IP_LOCK_NOT_MIGRATED",
      error: "이 기능은 컨트롤 데이터베이스 이행이 아직 안 된 상태입니다. 담당 개발자에게 sql/migrate-control-add-ip-lock.sql 적용을 요청해 주십시오. 그때까지 접속 IP 고정은 꺼진 상태로 동작합니다." };
  }
  const at = now();
  await ctl(env).prepare(
    `UPDATE institutions SET ip_lock = ?1, ip_allow = ?2, ip_lock_changed_at = ?3, ip_lock_changed_by = ?4,
            updated_at = ?3, row_version = row_version + 1 WHERE id = ?5`,
  ).bind(enabled ? 1 : 0, JSON.stringify(list || []), at, String(actorEmail || "").toLowerCase() || null, n).run();
  forgetIpPolicy(env, n);
  const inst = await getInstitutionById(env, n);
  /* 감사에는 주소 자체를 적지 않는다(기관 회선 정보) — 켜짐/꺼짐과 개수만. */
  await audit(env, actorEmail, "institution.ip-lock", inst?.domain || `inst:${n}`,
    `접속 IP 고정 ${enabled ? "켜기" : "끄기"} · 허용 ${(list || []).length}개`);
  return { ok: true, institution: inst };
}

/**
 * 조회한 기관 행에 화면 설정 기본값을 채운다 — 칸이 없는 DB 의 행을 기본값으로 읽는 자리.
 *
 * ★ 이 함수를 거친 뒤에는 호출부가 두 상태(이행 전·후)를 구분할 필요가 없어야 한다.
 *   프런트가 "이 기관은 이행 전" 을 아는 일이 없어야 한다 — 알게 되면 그 분기가 프런트에도
 *   하나 생기고, 이행이 끝난 뒤에도 남는다(class-schema.js 의 withRecurrenceDefaults 와 같은 뜻).
 */
export function withInstDefaults(row) {
  if (!row) return row;
  const out = { ...row };
  for (const s of INST_SETTINGS) out[s.column] = s.normalize(row[s.column]);
  return out;
}

/** 기관 1건. 로고는 무거우니 기본적으로 빼고 읽는다(withLogo 로 켠다). */
export async function getInstitution(env, domain, { withLogo = false } = {}) {
  if (!domain) return null;
  const cols = await instCols(env, withLogo);
  return withInstDefaults(
    await ctl(env).prepare(`SELECT ${cols} FROM institutions WHERE domain = ?1 LIMIT 1`)
      .bind(domain.toLowerCase()).first());
}

export async function getInstitutionBySlug(env, slug, { withLogo = false } = {}) {
  const sg = String(slug || "").trim().toLowerCase();
  if (!sg) return null;
  const cols = await instCols(env, withLogo);
  return withInstDefaults(
    await ctl(env).prepare(`SELECT ${cols} FROM institutions WHERE slug = ?1 LIMIT 1`)
      .bind(sg).first());
}

export async function getSlugClaim(env, slug) {
  const sg = String(slug || "").trim().toLowerCase();
  if (!sg) return null;
  return ctl(env).prepare(
    "SELECT slug, institution_id, claimed_at, claimed_by FROM institution_slugs WHERE slug = ?1 LIMIT 1",
  ).bind(sg).first();
}

function claimSlugStmt(env, { slug, instId, forDomain, actorEmail }) {
  if (instId != null) {
    return ctl(env).prepare(
      "INSERT OR IGNORE INTO institution_slugs (slug, institution_id, claimed_at, claimed_by) VALUES (?1, ?2, ?3, ?4)",
    ).bind(slug, Number(instId), now(), actorEmail || null);
  }
  /* 갓 INSERT 한 기관은 id 를 아직 모른다. 같은 batch 안에서 domain 으로 되찾아 넣는다 —
     id 를 읽으려고 batch 를 쪼개면 원자성이 깨진다. */
  return ctl(env).prepare(
    `INSERT OR IGNORE INTO institution_slugs (slug, institution_id, claimed_at, claimed_by)
     SELECT ?1, id, ?2, ?3 FROM institutions WHERE domain = ?4`,
  ).bind(slug, now(), actorEmail || null, forDomain);
}

/** 기관ID → 기관. 기관ID 만 들고 있을 때 사람이 읽을 이름을 붙이는 용도(감사·오류 문구). */
export async function getInstitutionById(env, id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  const cols = await instCols(env, false);
  return withInstDefaults(
    await ctl(env).prepare(`SELECT ${cols} FROM institutions WHERE id = ?1 LIMIT 1`)
      .bind(n).first());
}

export async function findSyncKeyOwner(env, keyHash) {
  /* ★ 2026-10-14 접속 IP 고정 — 이미 기관 행을 JOIN 하므로 ip_* 칸을 같은 질의에 얹는다(추가 읽기 0).
     칸이 없는 컨트롤 DB(이행 전)에서는 빠지고 ipLock 은 null(=꺼짐)이다. */
  const ipCols = (await hasIpLockColumns(env)) ? ", i.ip_lock AS ip_lock, i.ip_allow AS ip_allow, i.domain AS domain" : "";
  const row = await ctl(env).prepare(
    `SELECT i.id AS inst_id, i.slug AS slug, i.status AS status${ipCols}
       FROM sync_keys k JOIN institutions i ON i.id = k.inst_id
      WHERE k.key_hash = ?1 LIMIT 1`,
  ).bind(keyHash).first();
  if (!row) return null;
  if (row.status !== "active") return null;
  return { instId: Number(row.inst_id), slug: String(row.slug || "").toLowerCase(),
           ipLock: ipCols ? { ip_lock: row.ip_lock, ip_allow: row.ip_allow, domain: row.domain } : null };
}

/** 마지막 사용 시각 갱신. 감사·현황 표시용이지 인증의 일부가 아니므로 실패해도 본 작업을 막지 않는다. */
export async function touchSyncKey(env, keyHash) {
  await ctl(env).prepare(
    "UPDATE sync_keys SET last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE key_hash = ?1",
  ).bind(keyHash).run();
}

/** 관리자 화면용 현황 1건. **평문 키도 해시도 내보내지 않는다.** */
export async function getSyncKeyStatus(env, instId) {
  return ctl(env).prepare(
    `SELECT created_at, created_by, last_used_at FROM sync_keys
      WHERE inst_id = ?1 ORDER BY created_at DESC LIMIT 1`,
  ).bind(Number(instId)).first();
}

export async function saveSyncKey(env, instId, keyHash, createdBy) {
  const n = Number(instId);
  await ctl(env).batch([
    ctl(env).prepare("DELETE FROM sync_keys WHERE inst_id = ?1").bind(n),
    ctl(env).prepare(
      `INSERT INTO sync_keys (key_hash, inst_id, created_at, created_by, last_used_at)
       VALUES (?1, ?2, ?3, ?4, NULL)`,
    ).bind(keyHash, n, now(), createdBy || ""),
  ]);
}

/** 폐기 — 담당자 PC 를 잃어버렸을 때 즉시 끊는 수단. 그 기관 것만 지운다. */
export async function deleteSyncKey(env, instId) {
  await ctl(env).prepare("DELETE FROM sync_keys WHERE inst_id = ?1").bind(Number(instId)).run();
}

const SMS_COLS = "inst_id, service_id, access_key, secret_key, from_number, " +
  "updated_at, updated_by, last_ok_at, last_error, last_error_at";

export async function getSmsConf(env, instId) {
  const n = Number(instId);
  if (!Number.isInteger(n) || n <= 0) return null;
  return ctl(env).prepare(`SELECT ${SMS_COLS} FROM institution_sms WHERE inst_id = ?1 LIMIT 1`)
    .bind(n).first();
}

async function smsAuditTarget(env, instId) {
  try {
    const inst = await getInstitutionById(env, instId);
    if (inst && inst.domain) return String(inst.domain);
  } catch (e) {
    console.error("문자 자격 이력의 기관 조회 실패:", e.message);
  }
  return `inst:${Number(instId)}`;
}

export async function saveSmsConf(env, instId, { serviceId, accessKeySealed, secretKeySealed, fromNumber, updatedBy } = {}) {
  const n = Number(instId);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`saveSmsConf(): 기관ID 가 올바르지 않습니다(${instId}).`);
  /* 발신번호는 표 주석대로 숫자만 넣는다. 하이픈이 섞인 값은 SENS 가 거부하는데 그 실패는
     발송 시점에야 드러나므로(등록 화면은 성공으로 보인다), 저장하는 여기서 접어 둔다. */
  const from = String(fromNumber || "").replace(/\D/g, "");
  const svc = String(serviceId || "").trim();
  await ctl(env).batch([
    ctl(env).prepare("DELETE FROM institution_sms WHERE inst_id = ?1").bind(n),
    ctl(env).prepare(
      `INSERT INTO institution_sms
         (inst_id, service_id, access_key, secret_key, from_number, updated_at, updated_by,
          last_ok_at, last_error, last_error_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, NULL, NULL)`,
    ).bind(n, svc, String(accessKeySealed || ""), String(secretKeySealed || ""), from, now(), updatedBy || null),
  ]);
  await audit(env, updatedBy, "sms.config.save", await smsAuditTarget(env, n),
    `문자 발송 자격 등록·교체(서비스ID ${svc || "미입력"} · 발신번호 …${from.slice(-4) || "????"})`);
}

export async function deleteSmsConf(env, instId, actorEmail = "") {
  const n = Number(instId);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`deleteSmsConf(): 기관ID 가 올바르지 않습니다(${instId}).`);
  await ctl(env).prepare("DELETE FROM institution_sms WHERE inst_id = ?1").bind(n).run();
  await audit(env, actorEmail, "sms.config.delete", await smsAuditTarget(env, n),
    "문자 발송 자격 삭제 — 이 기관은 재등록 전까지 문자를 보낼 수 없다");
}

/** 발송 성공. 옛 오류를 함께 지운다 — 안 지우면 고쳐진 뒤에도 관리 화면에 붉은 줄이 남는다. */
export async function markSmsOk(env, instId) {
  try {
    await ctl(env).prepare(
      `UPDATE institution_sms
          SET last_ok_at = ?1, last_error = NULL, last_error_at = NULL
        WHERE inst_id = ?2`,
    ).bind(now(), Number(instId)).run();
  } catch (e) {
    console.error("institution_sms 성공 기록 실패:", e.message);
  }
}

export const maskDigits = (s) => String(s).replace(/\d{7,}/g, "**********");

export async function markSmsError(env, instId, message) {
  const msg = maskDigits(String(message || "알 수 없는 오류")).slice(0, 300);
  try {
    await ctl(env).prepare(
      "UPDATE institution_sms SET last_error = ?1, last_error_at = ?2 WHERE inst_id = ?3",
    ).bind(msg, now(), Number(instId)).run();
  } catch (e) {
    console.error("institution_sms 실패 기록 실패:", e.message);
  }
}

export async function listInstitutions(env) {
  // 목록에는 로고 본문을 넣지 않는다 — 수십 KB 씩 붙으면 응답이 금방 커진다.
  const { results } = await ctl(env).prepare(
    `SELECT id, domain, slug, name, logo_mime, status, registered_by, named_by, created_at, updated_at,
            entra_tenant_id
       FROM institutions ORDER BY created_at`,
  ).all();
  return (results || []).map((r) => ({ ...r, hasLogo: !!r.logo_mime }));
}

export async function isInstitutionAdmin(env, domain, email) {
  if (!domain || !email) return false;
  const row = await ctl(env).prepare(
    "SELECT 1 AS ok FROM institution_admins WHERE domain = ?1 AND email = ?2 LIMIT 1",
  ).bind(domain.toLowerCase(), email.toLowerCase()).first();
  return !!row;
}

export async function listInstitutionAdmins(env, domain) {
  const { results } = await ctl(env).prepare(
    "SELECT email, granted_by, created_at FROM institution_admins WHERE domain = ?1 ORDER BY created_at",
  ).bind(String(domain).toLowerCase()).all();
  return results || [];
}

export async function audit(env, actor, action, target, detail) {
  try {
    await ctl(env).prepare(
      "INSERT INTO control_audit (at, actor, action, target, detail) VALUES (?1, ?2, ?3, ?4, ?5)",
    ).bind(now(), actor || "", action, target || null, detail || null).run();
  } catch (e) {
    // 이력 실패가 본 작업을 막지는 않는다. 다만 조용히 삼키지 않고 로그에 남긴다.
    console.error("control_audit 기록 실패:", e.message);
  }
}

const LOGIN_AUDIT_GAP_MS = 30 * 60 * 1000;

export async function auditLogin(env, u) {
  const actor = String(u?.email || "").toLowerCase();
  if (!actor) return;
  const provider = u?.provider || "unknown";
  try {
    /* 최근 같은 제공자 로그인이 30분 안에 있으면 남기지 않는다. 표가 작아 훑어도 싸다. */
    const { results } = await ctl(env).prepare(
      "SELECT at FROM control_audit WHERE actor = ?1 AND action = 'auth.login' AND detail LIKE ?2 ORDER BY id DESC LIMIT 1",
    ).bind(actor, `제공자 ${provider}%`).all();
    const last = results && results[0] && results[0].at;
    if (last && Date.now() - Date.parse(last) < LOGIN_AUDIT_GAP_MS) return;
  } catch (e) {
    /* 조회가 실패해도 기록은 남긴다 — 중복이 없는 것보다 기록이 있는 것이 중요하다. */
    console.error("로그인 감사 중복 확인 실패:", e.message);
  }
  const parts = [
    `제공자 ${provider}`,
    `등급 ${u?.mode || "?"}`,
    u?.via ? `경로 ${u.via}` : `경로 ${u?.isDev ? "dev" : "?"}`,
  ];
  await audit(env, actor, "auth.login", u?.institution?.domain || null, parts.join(" · "));
}

// ── 개발자 전용 조작 ────────────────────────────────────────────────────────

async function lookupEntraTenant(domain) {
  try {
    const r = await fetch(
      `https://login.microsoftonline.com/${domain}/v2.0/.well-known/openid-configuration`,
      { cf: { cacheTtl: 3600 } },
    );
    if (!r.ok) return null;
    const m = String((await r.json()).issuer || "").match(/\/([0-9a-f-]{36})\/v2\.0$/i);
    return m ? m[1].toLowerCase() : null;
  } catch { return null; }
}

export async function registerInstitution(env, actorEmail, domain, slug) {
  const d = String(domain || "").trim().toLowerCase().replace(/^@/, "");
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d)) {
    return { ok: false, status: 400, error: `도메인 형식이 올바르지 않습니다: ${domain}` };
  }
  if (isDevReservedDomain(env, d)) {
    return { ok: false, status: 400,
      error: `개발자 도메인(@${d})은 기관으로 등록할 수 없습니다(개발자와 기관 분리 운영 · 2026-09-07 결정).` };
  }
  const existing = await getInstitution(env, d);
  if (existing) return { ok: false, status: 409, error: `이미 등록된 도메인입니다: ${d}` };

  let sg = null;
  if (slug !== undefined && slug !== null && String(slug).trim() !== "") {
    const v = validateSlug(slug);
    if (!v.ok) return v;
    const taken = await getInstitutionBySlug(env, v.slug);
    if (taken) return { ok: false, status: 409, error: `이미 쓰이는 주소입니다: /${v.slug}` };
    const past = await getSlugClaim(env, v.slug);
    if (past) return { ok: false, status: 409, error: SLUG_USED_BEFORE(v.slug) };
    sg = v.slug;
  }

  /* 기관 행과 주소 이력은 한 batch 로 함께 들어간다. 갈라지면 "주소는 붙었는데 이력이 없는"
     기관이 생기고, 그 주소는 나중에 다른 기관에 다시 나갈 수 있게 된다. */
  const entraTid = await lookupEntraTenant(d);
  const insertInst = ctl(env).prepare(
    `INSERT INTO institutions (domain, slug, status, registered_by, created_at, updated_at, row_version,
                               entra_tenant_id)
     VALUES (?1, ?2, 'pending', ?3, ?4, ?4, 1, ?5)`,
  ).bind(d, sg, actorEmail, now(), entraTid);
  if (sg) {
    await ctl(env).batch([insertInst, claimSlugStmt(env, { slug: sg, instId: null, forDomain: d, actorEmail })]);
  } else {
    await insertInst.run();
  }
  await audit(env, actorEmail, "institution.register", d,
    (sg ? `도메인 등록(기관명 미설정) · 주소 /${sg}` : "도메인 등록(기관명 미설정, 주소 미부여)")
    + (entraTid ? ` · Entra 테넌트 ${entraTid}` : " · Entra 테넌트 없음(Google/초대 전용)"));
  return { ok: true, institution: await getInstitution(env, d) };
}

export async function setInstitutionSlug(env, actorEmail, domain, slug) {
  const d = String(domain || "").trim().toLowerCase();
  const inst = await getInstitution(env, d);
  if (!inst) return { ok: false, status: 404, error: `등록되지 않은 도메인입니다: ${d}` };

  const v = validateSlug(slug);
  if (!v.ok) return v;
  const taken = await getInstitutionBySlug(env, v.slug);
  if (taken && taken.id !== inst.id) {
    return { ok: false, status: 409, error: `이미 쓰이는 주소입니다: /${v.slug}` };
  }
  const past = await getSlugClaim(env, v.slug);
  if (past && Number(past.institution_id) !== Number(inst.id)) {
    return { ok: false, status: 409, error: SLUG_USED_BEFORE(v.slug) };
  }
  await ctl(env).batch([
    ctl(env).prepare(
      "UPDATE institutions SET slug = ?1, updated_at = ?2, row_version = row_version + 1 WHERE domain = ?3",
    ).bind(v.slug, now(), d),
    claimSlugStmt(env, { slug: v.slug, instId: inst.id, actorEmail }),
  ]);
  await audit(env, actorEmail, "institution.slug", d, `주소 ${inst.slug ? "/" + inst.slug : "(없음)"} → /${v.slug}`);
  return { ok: true, institution: await getInstitution(env, d) };
}

export async function deleteInstitution(env, actorEmail, domain) {
  const d = String(domain || "").trim().toLowerCase();
  const inst = await getInstitution(env, d);
  if (!inst) return { ok: false, status: 404, error: `등록되지 않은 도메인입니다: ${d}` };

  const stmts = [ctl(env).prepare("DELETE FROM institution_invites WHERE domain = ?1").bind(d)];
  if (inst.status !== "suspended") {
    stmts.push(ctl(env).prepare(
      "UPDATE institutions SET status = 'suspended', updated_at = ?1, row_version = row_version + 1 WHERE domain = ?2",
    ).bind(now(), d));
  }
  await ctl(env).batch(stmts);
  forgetIpPolicy(env, inst.id);   /* [1-2] 중지 즉시 출입증도 401 */
  await audit(env, actorEmail, "institution.suspend", d,
    `기관 사용 중지(${inst.name || "이름 없음"}) — 행은 남긴다(주소 /${inst.slug || "미부여"} 재사용 금지) · 초대 명단은 해제`);
  return { ok: true, institution: await getInstitution(env, d) };
}

export async function setInstitutionStatus(env, actorEmail, domain, status) {
  if (!["pending", "active", "suspended"].includes(status)) {
    return { ok: false, status: 400, error: `허용되지 않은 상태값입니다: ${status}` };
  }
  const d = String(domain || "").trim().toLowerCase();
  const inst = await getInstitution(env, d);
  if (!inst) return { ok: false, status: 404, error: `등록되지 않은 도메인입니다: ${d}` };
  await ctl(env).prepare(
    "UPDATE institutions SET status = ?1, updated_at = ?2, row_version = row_version + 1 WHERE domain = ?3",
  ).bind(status, now(), d).run();
  /* [1-2] 출입증 경로(requireActor)가 읽는 30초 캐시를 같은 isolate 에서 바로 비운다 — 중지 즉시 401. */
  forgetIpPolicy(env, inst.id);
  await audit(env, actorEmail, "institution.status", d, `${inst.status} → ${status}`);
  return { ok: true, institution: await getInstitution(env, d) };
}

// ── 기관 최초 설정 · 수정 ───────────────────────────────────────────────────

/** 로고 검증 — 서버가 받아 두는 것이므로 형식·크기를 여기서 막는다. */
const LOGO_MIMES = ["image/png", "image/jpeg", "image/webp", "image/svg+xml"];
const LOGO_MAX_B64 = 260_000; // base64 기준 약 260KB ≈ 원본 약 195KB

export function validateLogo(mime, data) {
  if (!mime && !data) return { ok: true, mime: null, data: null }; // 로고 없음도 허용
  if (!LOGO_MIMES.includes(mime)) {
    return { ok: false, error: `지원하지 않는 이미지 형식입니다(${mime}). PNG·JPG·WebP·SVG 만 됩니다.` };
  }
  const b64 = String(data || "").replace(/^data:[^;]+;base64,/, "");
  if (!b64) return { ok: false, error: "이미지 데이터가 비어 있습니다." };
  if (b64.length > LOGO_MAX_B64) {
    return { ok: false, error: `이미지가 너무 큽니다(약 ${Math.round(b64.length / 1365)}KB). 200KB 이하로 줄여 주십시오.` };
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return { ok: false, error: "이미지 데이터 형식이 올바르지 않습니다." };
  return { ok: true, mime, data: b64 };
}

export async function setupInstitution(env, actorEmail, domain, { name, logoMime, logoData }) {
  const d = String(domain || "").trim().toLowerCase();
  const inst = await getInstitution(env, d);
  if (!inst) return { ok: false, status: 403, error: `등록되지 않은 도메인입니다(${d}). 개발자에게 기관 등록을 요청하십시오.` };
  if (inst.status === "suspended") return { ok: false, status: 403, error: "사용이 중지된 기관입니다." };
  if (inst.name) {
    return { ok: false, status: 409, error: `이미 "${inst.name}" 으로 설정된 기관입니다. 기관명 변경은 관리자 화면에서 하십시오.` };
  }
  const nm = String(name || "").trim();
  if (nm.length < 2 || nm.length > 60) return { ok: false, status: 400, error: "기관명은 2자 이상 60자 이하로 입력해 주십시오." };

  const logo = validateLogo(logoMime, logoData);
  if (!logo.ok) return { ok: false, status: 400, error: logo.error };

  const t = now();
  await ctl(env).batch([
    ctl(env).prepare(
      `UPDATE institutions SET name = ?1, logo_mime = ?2, logo_data = ?3, status = 'active',
              named_by = ?4, updated_at = ?5, row_version = row_version + 1
         WHERE domain = ?6 AND name IS NULL`,
    ).bind(nm, logo.mime, logo.data, actorEmail, t, d),
    ctl(env).prepare(
      `INSERT INTO institution_admins (domain, email, granted_by, created_at)
       VALUES (?1, ?2, 'first-login', ?3)
       ON CONFLICT(domain, email) DO NOTHING`,
    ).bind(d, actorEmail.toLowerCase(), t),
  ]);
  await audit(env, actorEmail, "institution.setup", d, `기관명 "${nm}" 설정 · 최초 관리자 등록`);
  return { ok: true, institution: await getInstitution(env, d) };
}

/** 기관명·로고·화면 설정(글씨 크기·화면 비율) 수정 — 그 기관의 관리자만.
 *
 * ★ "자기 기관만" 은 여기가 아니라 **부르는 쪽**이 지킨다. 라우트(institutions.js 의
 *   PUT /api/institution)가 도메인을 본문에서 받지 않고 `u.institution.domain` — 토큰이
 *   판정한 그 사람의 기관 — 으로만 부른다. 그래서 남의 기관 도메인을 실어 보낼 자리가
 *   아예 없다. 이 함수에 도메인을 자유롭게 넘길 수 있는 새 경로를 만들지 말 것. */
export async function updateInstitution(env, actorEmail, domain, { name, logoMime, logoData, clearLogo, textSize, appRatio }) {
  const d = String(domain || "").trim().toLowerCase();
  const inst = await getInstitution(env, d);
  if (!inst) return { ok: false, status: 404, error: `등록되지 않은 도메인입니다: ${d}` };

  const sets = [];
  const binds = [];
  let i = 1;
  if (name !== undefined) {
    const nm = String(name || "").trim();
    if (nm.length < 2 || nm.length > 60) return { ok: false, status: 400, error: "기관명은 2자 이상 60자 이하로 입력해 주십시오." };
    sets.push(`name = ?${i++}`); binds.push(nm);
  }
  if (clearLogo) {
    sets.push(`logo_mime = NULL`, `logo_data = NULL`);
  } else if (logoData !== undefined) {
    const logo = validateLogo(logoMime, logoData);
    if (!logo.ok) return { ok: false, status: 400, error: logo.error };
    sets.push(`logo_mime = ?${i++}`, `logo_data = ?${i++}`); binds.push(logo.mime, logo.data);
  }
  /* ── 화면 설정 두 칸(글씨 크기 · 화면 비율) — **같은 규칙을 한 곳에서** 돈다 ──
     두 칸을 따로 적으면 "한쪽만 409 를 빼먹었다" 가 생기고, 그러면 관리자는 저장됐다고
     믿고 나가는데 값은 어디에도 없다. 규칙 순서도 한 벌이다:
       ① 값부터 본다 — 이행 여부보다 먼저 걸러야 "오타를 냈는데 이행 안내가 뜨는" 일이 없다
       ② 칸이 없으면 409 로 **거절**한다(조용히 삼키지 않는다)
       ③ 감사 문구를 한 줄 만든다(누가 무엇을 무엇으로 바꿨는가) */
  const changes = [];
  for (const [key, given, setting, label] of [
    ["textSize", textSize, TEXT_SIZE, "글씨 크기 기본값"],
    ["appRatio", appRatio, APP_RATIO, "화면 비율"],
  ]) {
    if (given === undefined) continue;          /* 키가 없으면 손대지 않는다 */
    const v = setting.validate(given);          /* ① */
    if (!v.ok) return v;
    if (!(await setting.has(env))) return setting.notMigrated();   /* ② */
    sets.push(`${setting.column} = ?${i++}`); binds.push(v.value);
    changes.push(`${label} ${inst[setting.column] || setting.fallback} → ${v.value}`);   /* ③ */
  }
  if (!sets.length) return { ok: false, status: 400, error: "바꿀 내용이 없습니다." };

  sets.push(`updated_at = ?${i++}`, `row_version = row_version + 1`);
  binds.push(now());
  binds.push(d);
  await ctl(env).prepare(`UPDATE institutions SET ${sets.join(", ")} WHERE domain = ?${i}`).bind(...binds).run();
  await audit(env, actorEmail, "institution.update", d,
    [name !== undefined ? `기관명 → "${name}"` : "", ...changes].filter(Boolean).join(" · ") || "로고 변경");
  return { ok: true, institution: await getInstitution(env, d) };
}

/** 관리자 추가 — 같은 기관의 관리자만 부를 수 있다(라우트에서 확인). */
export async function grantAdmin(env, actorEmail, domain, email) {
  const d = String(domain || "").trim().toLowerCase();
  const e = String(email || "").trim().toLowerCase();
  if (domainOf(e) !== d) {
    return { ok: false, status: 400, error: `이 기관의 도메인(@${d}) 계정만 관리자로 지정할 수 있습니다.` };
  }
  if (isDevReservedDomain(env, d)) {
    return { ok: false, status: 400,
      error: `@${d} 는 개발자 도메인이라 기관 관리자를 지정할 수 없습니다. `
           + `그 기관에 사람을 붙여야 한다면 기관 도메인이 아닌 주소를 관리자로 초대하십시오.` };
  }
  await ctl(env).prepare(
    `INSERT INTO institution_admins (domain, email, granted_by, created_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(domain, email) DO NOTHING`,
  ).bind(d, e, actorEmail, now()).run();
  await audit(env, actorEmail, "admin.grant", d, `관리자 추가: ${e}`);
  return { ok: true };
}

export async function revokeAdmin(env, actorEmail, domain, email) {
  const d = String(domain || "").trim().toLowerCase();
  const e = String(email || "").trim().toLowerCase();
  if (e === String(actorEmail).toLowerCase()) {
    return { ok: false, status: 400, error: "자기 자신의 관리자 권한은 해제할 수 없습니다." };
  }
  const rest = await listInstitutionAdmins(env, d);
  if (rest.length <= 1) return { ok: false, status: 400, error: "마지막 관리자는 해제할 수 없습니다." };
  await ctl(env).prepare("DELETE FROM institution_admins WHERE domain = ?1 AND email = ?2").bind(d, e).run();
  await audit(env, actorEmail, "admin.revoke", d, `관리자 해제: ${e}`);
  return { ok: true };
}

// ── 초대 — 도메인이 다른 사람을 기관에 붙인다 ────────────────────────────────
// 외부 강사처럼 기관 메일 주소가 없는 사람을 관리자가 이메일로 직접 붙여 준다.
// 초대받은 사람은 **Microsoft·Google·네이버 중 하나로** 그 이메일을 인증해야 들어온다
// (우리가 비밀번호를 받지 않으므로, 그 주소의 주인인지는 제공자가 증명한다).

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function getInvite(env, email) {
  if (!email) return null;
  return ctl(env).prepare(
    "SELECT id, domain, email, role, invited_by, created_at, accepted_at FROM institution_invites WHERE email = ?1 LIMIT 1",
  ).bind(email.toLowerCase()).first();
}

/** 그 기관의 'adm' 초대만 — 개발자가 지정해 둔 (도메인이 다른) 예정 관리자들 */
export async function listAdminInvites(env, domain) {
  const { results } = await ctl(env).prepare(
    "SELECT email, invited_by, created_at, accepted_at FROM institution_invites WHERE domain = ?1 AND role = 'adm' ORDER BY created_at",
  ).bind(String(domain).toLowerCase()).all();
  return results || [];
}

export async function listInvites(env, domain) {
  const { results } = await ctl(env).prepare(
    `SELECT email, role, invited_by, created_at, accepted_at
       FROM institution_invites WHERE domain = ?1 ORDER BY created_at`,
  ).bind(String(domain).toLowerCase()).all();
  return results || [];
}

export async function inviteMember(env, actorEmail, domain, email, role = "user") {
  const d = String(domain || "").trim().toLowerCase();
  const e = String(email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(e)) return { ok: false, status: 400, error: `이메일 주소 형식이 올바르지 않습니다: ${email}` };
  if (!["user", "adm"].includes(role)) return { ok: false, status: 400, error: `허용되지 않은 역할입니다: ${role}` };

  const ed = domainOf(e);
  if (isDevReservedDomain(env, ed)) {
    return { ok: false, status: 400, error: `개발자 도메인(@${ed}) 계정은 기관 사용자로 추가할 수 없습니다.` };
  }
  if (ed === d) {
    return { ok: false, status: 400, error: `@${d} 계정은 따로 추가하지 않아도 됩니다 — 로그인하면 자동으로 이 기관에 들어옵니다.` };
  }
  const own = await getInstitution(env, ed);
  if (own) {
    return { ok: false, status: 409, error: `@${ed} 는 이미 다른 기관("${own.name || ed}")의 도메인입니다. 그 기관 소속으로 로그인해야 합니다.` };
  }
  const dup = await getInvite(env, e);
  if (dup && dup.domain !== d) {
    const holder = await getInstitution(env, dup.domain);
    if (holder && holder.status !== "suspended") {
      return { ok: false, status: 409, error: `${e} 는 이미 다른 기관에 추가돼 있습니다. 한 사람은 한 기관에만 속할 수 있습니다.` };
    }
  }

  await ctl(env).prepare(
    `INSERT INTO institution_invites (domain, email, role, invited_by, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(email) DO UPDATE SET
       domain      = excluded.domain,
       role        = excluded.role,
       invited_by  = excluded.invited_by,
       accepted_at = CASE WHEN institution_invites.domain = excluded.domain
                          THEN institution_invites.accepted_at ELSE NULL END`,
  ).bind(d, e, role, actorEmail, now()).run();
  await audit(env, actorEmail, "member.invite", d, `${role === "adm" ? "관리자" : "사용자"} 추가: ${e}`);
  return { ok: true };
}

export async function removeInvite(env, actorEmail, domain, email) {
  const d = String(domain || "").trim().toLowerCase();
  const e = String(email || "").trim().toLowerCase();
  const inv = await getInvite(env, e);
  if (!inv || inv.domain !== d) return { ok: false, status: 404, error: `이 기관에 추가된 계정이 아닙니다: ${e}` };
  await ctl(env).prepare("DELETE FROM institution_invites WHERE email = ?1 AND domain = ?2")
    .bind(e, d).run();
  await audit(env, actorEmail, "member.remove", d, `추가 해제: ${e}`);
  return { ok: true };
}

/** 초대받은 사람이 처음 들어온 시각을 남긴다. 실패해도 로그인은 막지 않는다. */
async function markInviteAccepted(env, email) {
  try {
    await ctl(env).prepare(
      "UPDATE institution_invites SET accepted_at = ?1 WHERE email = ?2 AND accepted_at IS NULL",
    ).bind(now(), email.toLowerCase()).run();
  } catch (e) { console.error("초대 수락 시각 기록 실패:", e.message); }
}

// ── 접근 판정 — 모든 라우트가 이 함수 하나를 통과한다 ────────────────────────

export async function resolveAccess(env, user) {
  const email = (user.email || "").toLowerCase();
  const domain = domainOf(email);
  if (!domain) return { ok: false, status: 403, error: "이메일 주소를 확인할 수 없는 계정입니다." };

  const dev = devDomain(env);
  if (dev && domain === dev) {
    if (user.provider !== "ms") {
      return { ok: false, status: 403,
        error: "개발자 계정은 Microsoft 로만 들어올 수 있습니다. 로고를 눌러 개발자 로그인을 쓰십시오." };
    }
    if (!isDevAccount(env, email, user.tid)) {
      return { ok: false, status: 403,
        error: `개발자 테넌트에서 발급된 토큰이 아닙니다(tid ${user.tid || "없음"}).` };
    }
    return { ok: true, mode: MODE.DEV, institution: null, needsSetup: false, isDev: true };
  }

  const inst = await getInstitution(env, domain);

  if (!inst) {
    const invite = await getInvite(env, email);
    if (invite) {
      const host = await getInstitution(env, invite.domain);
      if (!host) {
        return { ok: false, status: 403, error: "추가된 기관이 더 이상 존재하지 않습니다. 관리자에게 문의하십시오." };
      }
      if (host.status === "suspended") {
        return { ok: false, status: 403, error: `사용이 중지된 기관입니다(${host.name || host.domain}).` };
      }
      if (!host.name) {
        if (invite.role === "adm") {
          return { ok: true, mode: MODE.ADMIN, institution: host, needsSetup: true, isDev: false, via: "invite" };
        }
        return {
          ok: false,
          status: 403,
          error: "이 기관은 아직 준비 중입니다. 기관 관리자가 먼저 기관 등록을 마쳐야 합니다.",
        };
      }
      await markInviteAccepted(env, email);
      return {
        ok: true,
        mode: invite.role === "adm" ? MODE.ADMIN : MODE.USER,
        institution: host,
        needsSetup: false,
        isDev: false,
        via: "invite",
      };
    }
    /* 들어올 길이 두 가지라 둘 다 알려 준다 — 기관 도메인으로 들어오거나, 관리자가 이 주소를
       추가해 주거나. 어느 쪽인지는 쓰는 사람이 안다. */
    return {
      ok: false,
      status: 403,
      error: `등록되지 않은 계정입니다(${email}).\n`
        + `· 기관 메일 주소(@${domain})를 쓰신다면 — 아직 등록되지 않은 기관입니다. 도메인 등록을 먼저 요청하십시오.\n`
        + `· 개인 메일 주소라면 — 기관 관리자에게 이 주소를 추가해 달라고 요청하십시오.`,
    };
  }
  if (inst.status === "suspended") {
    return { ok: false, status: 403, error: `사용이 중지된 기관입니다(${inst.name || domain}).` };
  }

  if (user.provider === "ms") {
    if (!user.tid) {
      return { ok: false, status: 403, error: "토큰에 조직 정보가 없습니다. 다시 로그인해 주십시오." };
    }
    const want = String(inst.entra_tenant_id || "").toLowerCase();
    if (want && want !== String(user.tid).toLowerCase()) {
      return { ok: false, status: 403,
        error: `이 계정의 Microsoft 조직이 기관(${inst.name || domain})에 등록된 조직과 다릅니다. 기관 관리자에게 문의하십시오.` };
    }
    if (!want) {
      /* 등록 시 조회에 실패했던 기관 — 첫 Microsoft 로그인에 묶고 이력에 남긴다
         (개발자 화면에서 '자동 바인딩' 으로 확인할 수 있어야 하므로 감사에 남긴다). */
      await ctl(env).prepare(
        "UPDATE institutions SET entra_tenant_id = ?1, updated_at = ?2 WHERE id = ?3 AND entra_tenant_id IS NULL",
      ).bind(String(user.tid).toLowerCase(), now(), inst.id).run();
      await audit(env, email, "institution.bind-tenant", domain,
        `Entra 테넌트 ${user.tid} 자동 바인딩(첫 Microsoft 로그인)`);
    }
  }

  if (!inst.name) {
    const designated = await listInstitutionAdmins(env, domain);
    const designatedInvites = await listAdminInvites(env, domain);
    const anyDesignated = designated.length > 0 || designatedInvites.length > 0;
    const iAmDesignated = designated.some((a) => a.email === email)
      || designatedInvites.some((a) => a.email === email);

    if (anyDesignated && !iAmDesignated) {
      const who = [...designated, ...designatedInvites].map((a) => a.email).join(", ");
      return {
        ok: false,
        status: 403,
        error: `이 기관은 아직 등록이 끝나지 않았습니다.\n기관 관리자로 지정된 분(${who})이 먼저 기관명을 정해야 합니다.`,
      };
    }
    return { ok: true, mode: MODE.ADMIN, institution: inst, needsSetup: true, isDev: false };
  }

  /* 같은 도메인 사람도 관리자 명단에 있으면 관리자다. 초대로 'adm' 을 받은 경우도 인정한다
     (개발자가 기관에 관리자를 지정할 때 이 경로를 쓴다). */
  const invite = await getInvite(env, email);
  const admin = (await isInstitutionAdmin(env, domain, email))
             || (invite && invite.domain === domain && invite.role === "adm");
  return {
    ok: true,
    mode: admin ? MODE.ADMIN : MODE.USER,
    institution: inst,
    needsSetup: false,
    isDev: false,
    via: "domain",
  };
}

/** 응답에 실어 보내는 기관 정보(로고 본문은 별도 요청으로 받는다 — /api/institution/logo). */
export function publicInstitution(inst) {
  if (!inst) return null;
  return {
    domain: inst.domain,
    /* 로그인한 사람의 **자기 기관** 주소. 프론트가 로그인 뒤 주소창을 /<slug> 로 되돌리는 데 쓴다.
       (로그인 전 화면에 쓰는 공개용 모양은 tenant.js 의 openInstitution — 도메인·상태·ID 가 빠진다.
        두 모양이 **함께 싣는 값은 slug·name·로고·textSize·appRatio 다섯뿐**이고, 무엇을 왜 빼는지는
        그쪽 함수 머리말에 적어 두었다. 여기에 필드를 더할 때 그쪽도 더해야 하는 것은 아니다 —
        기준이 다르다.) */
    slug: inst.slug || null,
    name: inst.name || null,
    status: inst.status,
    hasLogo: !!inst.logo_mime,
    logoMime: inst.logo_mime || null,
    /* 이 기관의 화면 설정 두 가지(강사 화면 글씨 크기 · 앱 화면 세로:가로 비율).
       **자기 기관 행에서만** 나온다 — 이 함수는 resolveAccess/getInstitution 이 도메인·슬러그로
       찾아 준 그 한 행만 받는다(전 기관을 훑는 경로가 없다). 이행 전이라 칸이 없으면
       withInstDefaults 가 이미 기본값을 채워 두었고, 그래도 비어 있으면 여기서 한 번 더
       접는다 — 프런트에 undefined 를 내보내지 않는다(그쪽에서 "값이 바뀌었다" 로 오해할
       여지를 만들지 않는다). */
    textSize: normalizeTextSize(inst.text_size),
    appRatio: normalizeAppRatio(inst.app_ratio),
  };
}
