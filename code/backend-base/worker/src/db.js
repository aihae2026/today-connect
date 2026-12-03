// ═══════════════════════════════════════════════════════════════════════════
// 기관 데이터 DB 를 고르는 **유일한 통로.**
//
//   [[d1_databases]] binding = "DB_<슬러그대문자>"
// 를 적고, 이 파일이 요청의 기관 슬러그로 그 바인딩을 찾아 준다.
// 기관 구분은 SQL 컬럼이 아니라 **연결 자체**가 한다 — 그래서 기관 DB 스키마
// (sql/schema-d1.sql)에는 기관을 가리키는 컬럼이 한 칸도 없다.
//
// (같은 날 낮에 "DB 하나 + 표마다 inst_id + 모든 질의에 :inst 강제" 로 한 번 갔다가 뒤집혔다.
//  이 파일의 **개념**은 그때 것을 그대로 살렸다 — "라우트는 DB 바인딩을 직접 만지지 않는다"
//  는 규율이 핵심이고, 그 규율이 지키는 대상만 `:inst 조건` 에서 `바인딩 선택` 으로 바뀌었다.)
//
//   기관 데이터를 두드리는 질의가 서른 개 가까이 있고, 그중 한 곳이라도 엉뚱한 바인딩을 쓰면
//   **남의 기관 DB 에 쓴다.** 오류가 나지 않고 조용히 일어나는 종류라 사람 눈으로는 못 지킨다.
//   그래서 바인딩을 고르는 코드를 여기 한 함수에만 두고, 나머지 파일은 이 함수가 돌려주는
//   래퍼로만 질의한다.
//
//   바인딩을 못 찾으면 기본 DB 로 떨어지지 않고 **503 으로 거절**한다. 폴백이 있으면
//   "바인딩을 깜빡한 새 기관" 이 남의 기관 DB 에 자기 회원·출결을 쓰기 시작한다 —
//   `DB` 라는 이름의 기본 바인딩 자체를 두지 않는다.
//
//     grep -rn "env\.DB"       backend-base/worker/src/ | grep -v "/db.js"   ← 주석 말고는 0건
//     grep -rn "env\[\|DB_"    backend-base/worker/src/ | grep -v "/db.js"   ← 주석 말고는 0건
//   (컨트롤 DB(env.CONTROL)는 예외다 — 기관을 **정하기 전에** 보는 DB 라 성격이 다르고,
//    control.js 한 곳이 그것을 맡는다.)
// ═══════════════════════════════════════════════════════════════════════════

/** 바인딩 이름 접두사. wrangler.toml 과 이 상수가 어긋나면 전부 503 이 되므로 한 곳에만 적는다. */
const BINDING_PREFIX = "DB_";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;

export function bindingNameFor(slug) {
  const s = String(slug || "").trim().toLowerCase();
  if (!SLUG_RE.test(s)) return null;
  return BINDING_PREFIX + s.replace(/-/g, "_").toUpperCase();
}

function noBinding(name, why) {
  console.error(`기관 D1 바인딩 없음: ${name || "(슬러그 없음)"} — ${why}`);
  return {
    ok: false,
    status: 503,
    error: name
      ? `이 기관의 데이터베이스가 아직 연결되지 않았습니다(${name}). 담당자에게 알려 주십시오.`
      : "이 기관에는 아직 주소(slug)가 부여되지 않아 데이터를 열 수 없습니다. 담당자에게 알려 주십시오.",
  };
}

export function dbFor(env, t) {
  const instId = Number(t?.instId);
  if (!Number.isInteger(instId) || instId <= 0) {
    return { ok: false, status: 500, error: "기관이 정해지지 않은 요청입니다. 담당자에게 알려 주십시오." };
  }

  const name = bindingNameFor(t?.slug);
  if (!name) return noBinding(null, `기관 ${instId} 의 슬러그가 없거나 형식이 맞지 않습니다`);

  const bound = env?.[name];
  /* 이름만 맞고 실제로 D1 이 아닌 경우(예: 같은 이름의 [vars] 문자열)를 걸러 낸다.
     그대로 두면 `bound.prepare is not a function` 이라는 500 이 나서 원인이 안 보인다. */
  if (!bound || typeof bound.prepare !== "function") {
    return noBinding(name, "wrangler.toml 에 이 바인딩이 없거나 D1 이 아닙니다");
  }

  return { ok: true, db: wrap(bound, name), instId, slug: String(t.slug).toLowerCase(), binding: name };
}

const LEFTOVER = ":inst";

function wrap(d1, name) {
  const prep = (sql, binds) => {
    if (sql.includes(LEFTOVER)) {
      throw new Error(
        `SQL 에 옛 기관 조건(${LEFTOVER})이 남아 있습니다 — 기관마다 DB 가 따로라 그 조건은 없어야 합니다: ` +
        sql.trim().replace(/\s+/g, " ").slice(0, 90),
      );
    }
    return d1.prepare(sql).bind(...binds);
  };

  return {
    /** 이 도구가 어느 바인딩을 쓰는지(로그·오류 문구용). */
    binding: name,
    /** batch() 에 넣을 준비질의 하나 */
    stmt: (sql, ...b) => prep(sql, b),
    one: (sql, ...b) => prep(sql, b).first(),
    all: async (sql, ...b) => (await prep(sql, b).all()).results || [],
    run: (sql, ...b) => prep(sql, b).run(),
    /* D1 은 대화형 트랜잭션이 없다 — batch() 가 유일한 원자 단위다. 여기 들어오는 준비질의는
       전부 위 stmt() 를 거쳤으므로 같은 기관 DB 에 묶여 있다. */
    batch: (stmts) => d1.batch(stmts),
  };
}
