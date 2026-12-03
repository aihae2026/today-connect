// ═══════════════════════════════════════════════════════════════════════════
// classes 표에 반복주기 두 칸(recurrence · anchor_date)이 **있는지 없는지**를 판정한다.
//
// 왜 이 파일이 필요한가 —
//   워커 배포와 D1 이행(sql/migrate-d1-recurrence.sql)은 **다른 명령**이고, 따라서
//   반드시 어긋난 순간이 생긴다. 이행을 먼저 걸면 옛 워커가 모르는 칸이 하나 늘 뿐이라
//   아무 일도 없지만(SELECT 가 그 칸을 부르지 않는다), **배포가 먼저 나가면** 새 워커의
//   기본 질의가 `no such column: recurrence` 로 전부 죽는다 — 출석부도, 로그인 전
//   공개 화면도. 운영 중인 기관에서 그 창은 사람이 이행 SQL 을 치는 데 걸리는 시간만큼
//   열려 있다. 게다가 기관마다 DB 가 따로라(db.js) **새 기관을 열 때마다** 같은 창이
//   다시 생긴다 — 한 번 겪고 끝나는 사고가 아니다.
//
//   그래서 "칸이 없으면 그 두 칸을 빼고 질의하고, 옛 기본값으로 채운다" 를 이 파일 한
//   곳에 모은다. 퇴행의 모양은 terms.js 의 readTermCalendar() 와 같다 — 표·칸이 아직
//   없는 배포에서 던지지 않고, 그 대신 **도입 전과 똑같이 행동한다.**
//
// ★ 기본값이 옛 동작과 같아야 한다는 것이 이 퇴행의 전부다.
//   이행 SQL 은 `recurrence TEXT NOT NULL DEFAULT 'weekly'` · `anchor_date TEXT NULL` 이다.
//   즉 이행을 걸면 기존 222명짜리 수업들은 전부 'weekly' 가 된다. 칸이 없는 DB 를
//   "전부 매주 수업" 으로 읽으면 이행 전과 이행 후가 같은 화면을 낸다 — 그게 목표다.
//   ※ 이 두 상수를 고칠 일이 생기면 **이행 SQL 의 DEFAULT 도 함께** 고쳐야 한다.
//     둘이 갈리는 순간 "이행 전에 본 화면" 과 "이행 후에 본 화면" 이 달라진다.
// ═══════════════════════════════════════════════════════════════════════════

/** 칸이 없는 DB 를 읽을 때 채워 넣을 값 — sql/migrate-d1-recurrence.sql 의 DEFAULT 와 같아야 한다. */
export const RECURRENCE_DEFAULT = "weekly";
export const ANCHOR_DATE_DEFAULT = null;

/**
 * 판정 결과 캐시. 키는 **기관 D1 바인딩 이름**(db.js 의 bindingNameFor 가 만드는 `DB_YH` 같은 것)이다.
 *
 * ★ 전역 단일 캐시는 안 된다. 기관마다 DB 가 따로라 이행 상태도 기관마다 다르다 —
 *   yh 는 아직 칸이 없고 demo 는 있는 상태가 **지금 실제로 존재한다.** 하나로 묶으면
 *   먼저 들어온 기관의 답이 다른 기관의 질의를 정한다(남의 기관 상태로 내 질의를 만든다).
 */
const READY_BY_BINDING = new Map();

/**
 * classes 에 recurrence · anchor_date 가 둘 다 있는가.
 *
 * ★ 캐시 규칙이 이 함수의 핵심이다 — **true 만 영구 캐시한다. false 는 절대 캐시하지 않는다.**
 *   칸은 한 번 생기면 사라지지 않으므로 true 는 영원히 유효하다. 반대로 false 를 캐시하면
 *   담당자가 이행 SQL 을 건 **뒤에도** 살아 있는 워커 isolate 가 계속 옛 경로를 타고,
 *   "고쳤는데 왜 그대로냐 · 새로고침해도 그대로냐" 가 된다. isolate 수명은 아무도 모르므로
 *   그건 재현도 설명도 안 되는 증상이다. 그 대가로 false 인 동안에는 요청마다 탐침 질의가
 *   한 번 더 나가는데, 그것은 **비정상 상태(이행 전)에서만 내는 비용**이고 정상 상태에서는 0 이다.
 *
 * ★ 판정 방법은 **탐침 SELECT 한 줄**이다 — PRAGMA 가 아니다.
 *     SELECT recurrence, anchor_date FROM classes LIMIT 1
 *   칸이 있으면 성공하고(행이 0개인 빈 표여도 성공한다 — 질의를 해석하는 단계에서 갈리지,
 *   행을 세는 단계에서 갈리는 게 아니다), 칸이 없으면 `no such column` 으로 던진다.
 *
 *   ※ 왜 PRAGMA 를 안 쓰나 — PRAGMA 로 짰다가 바꿨다. 그 판은 "원격 D1 이 PRAGMA 를
 *     지원하는가 · 인자 없이 bind() 한 PRAGMA 가 D1 바인딩에서도 되는가" 를 **배포해 보기
 *     전에는 알 수 없는 상태로** 남겼다. 틀렸을 때의 증상도 나빴다: 판정이 영영 false 로
 *     굳어, 운영은 멈추지 않지만 이행을 걸어도 매일·격주가 살아나지 않는다(조용한 고장).
 *     지금의 탐침은 **운영 워커가 이미 돌리고 있는 무바인드 SELECT 와 글자 그대로 같은
 *     모양**이다(attendance.js 의 수업 목록 질의). 그것이 되는 것은 운영이 증명하고 있으므로
 *     "D1 이 이 질의를 받아 주는가" 라는 물음 자체가 사라진다.
 *
 * ★ 무슨 일이 있어도 던지지 않는다 — 모르면 안전한 쪽(옛 경로)이다. 옛 경로는 칸이 있는
 *   DB 에서도 그냥 돌아간다(그 두 칸을 안 부를 뿐이다). 반대로 모르는데 true 로 낙관하면
 *   칸 없는 DB 에서 라우트 전체가 500 이 된다 — 틀렸을 때의 값이 서로 다르다.
 *
 * @param {object} db   dbFor(env, t).db (또는 같은 모양의 도구). all() 만 쓴다.
 * @param {string} [cacheKey]  기관 바인딩 이름. 없으면 db.binding 을 쓰고, 그것도 없으면
 *                             **캐시하지 않는다**(순수 함수를 직접 부르는 테스트가 그렇다).
 */
export async function hasRecurrenceColumns(db, cacheKey) {
  const key = cacheKey || db?.binding || null;
  if (key && READY_BY_BINDING.get(key) === true) return true;

  try {
    /* 두 칸을 **함께** 부른다. 하나만 부르면 이행이 중간에 끊겨 ALTER 한 줄만 걸린 DB
       (recurrence 는 있고 anchor_date 는 없는 상태 — 실제로 가능하다)를 true 로 잘못
       읽고, 그 뒤 모든 조회가 anchor_date 에서 500 이 난다. */
    await db.all("SELECT recurrence, anchor_date FROM classes LIMIT 1");
  } catch (e) {
    /* ★ 여기 잡히는 오류는 두 종류다.
       (a) `no such column` — 이행 전이라는 뜻이고 **정상 상태**다. 조용히 false 로 떨어진다.
           로그를 내지 않는다: 이행 전 기관은 요청마다 이 경로를 타므로, 한 줄이라도 찍으면
           운영 로그가 "오류" 로 도배돼 진짜 오류가 그 속에 묻힌다.
       (b) 그 밖의 전부(`no such table`, 연결 오류 등) — 진짜 이상이다. 남긴다.
       가르는 기준이 **오류 메시지 문자열**이라는 점은 약점이 맞다. D1 이 문구를 바꾸면
       (a) 가 (b) 로 새어 로그가 시끄러워질 수 있다. 다만 **못 갈라도 판정은 false 로
       같다** — 갈림의 대가는 로그 소음뿐이고 동작은 어느 쪽이든 안전한 쪽이다. */
    const msg = String(e?.message || e);
    if (!/no such column/i.test(msg)) {
      console.error("classes 스키마 확인 실패(옛 경로로 진행합니다):", msg);
    }
    return false;
  }

  if (key) READY_BY_BINDING.set(key, true);
  return true;
}

/**
 * SELECT 의 꼬리에 붙일 칸 목록. 칸이 없으면 빈 문자열이라 질의에서 통째로 사라진다.
 *
 * ★ 두 칸을 **질의의 맨 끝**에 두는 관례를 지킬 것. 그래야 위치 인자(?N)를 쓰는 쓰기
 *   질의에서도 앞 칸들의 번호가 그대로 남는다(catalog.js 의 INSERT 주석을 볼 것).
 */
export function recurrenceSelect(ready) {
  return ready ? ", recurrence, anchor_date" : "";
}

/**
 * 조회 결과 행에 옛 기본값을 채운다 — 칸이 없는 DB 의 행을 "전부 매주 수업" 으로 읽는 자리.
 *
 * ★ 이 함수를 거친 뒤에는 호출부가 두 상태를 구분할 필요가 없어야 한다. 응답 DTO 도,
 *   scheduledOn() 에 넘기는 행도 모양이 같다 — 프런트가 "이 기관은 이행 전" 을 아는 일이
 *   없어야 한다. 알게 되는 순간 그 분기가 프런트에도 하나 생기고, 이행이 끝난 뒤에도 남는다.
 */
export function withRecurrenceDefaults(row) {
  if (!row) return row;
  return {
    ...row,
    recurrence: row.recurrence ?? RECURRENCE_DEFAULT,
    anchor_date: row.anchor_date === undefined ? ANCHOR_DATE_DEFAULT : row.anchor_date,
  };
}

/** 여러 행에 한꺼번에. 빈 목록도 그대로 빈 목록이다. */
export function withRecurrenceDefaultsAll(rows) {
  return (rows || []).map(withRecurrenceDefaults);
}
