/**
 * 자동 결석 문자 "미발송" 건수 — 담당자 PC 하트비트 → auto_status → 관리 화면 (2026-10-29 · w12-front)
 *
 * PM 결정: 자동 결석 문자가 못 나간 건은 이월 발송하지 않고 화면에 '미발송' 으로 보인다.
 * PC(agent/src/auto.mjs 장치상태)는 하트비트의 자동발송 칸에 오늘미발송수·어제미발송수·오늘확인불가수 를 싣는다.
 *
 * ★ 스키마를 바꾸지 않는다 — 칸을 새로 만들면 운영 D1 이행(ALTER TABLE)이 생긴다. 그래서 기존 TEXT 칸
 *   auto_status.reason 끝에 **사람이 읽어도 뜻이 통하는 꼬리표** 로 담는다:
 *     "…마지막 결과 문구 ⟦미발송 오늘 3건·어제 1건·확인불가 0건 — 자동 재발송 안 함⟧"
 *   GET /api/sms/policy 가 꼬리표를 떼어 auto.미발송 = { 오늘, 어제, 확인불가 } 로 주고 reason 에서는 지운다.
 *   옛 셸(꼬리표를 모르는 화면)은 reason 을 그대로 보이므로 이 문장이 "마지막 결과:" 뒤에 읽히는 글로 보인다.
 * ★ PC 는 서버가 이 칸을 모르던 동안 같은 뜻의 문장을 이유 칸에도 붙여 보낸다(agent/src/auto.mjs 미발송문구).
 *   숫자가 정상으로 왔으면 그 문장은 꼬리표와 중복이므로 떼어 낸다.
 * ★ 숫자 검증: 세 값 모두 0 이상 정수이고 MISSED_MAX 이하일 때만 받는다(하나라도 틀리면 셋 다 버린다 —
 *   절반만 맞는 숫자를 보이면 더 헷갈린다). 셋 다 0 이면 꼬리표를 달지 않는다(화면에 보일 것이 없다).
 */
export const MISSED_MAX = 10000;

const TAG_RE = /\s*⟦미발송 오늘 (\d+)건·어제 (\d+)건·확인불가 (\d+)건 — 자동 재발송 안 함⟧/;
const TAG_RE_G = new RegExp(TAG_RE.source, "g");
/* agent/src/auto.mjs 의 미발송문구와 같은 모양 */
const PC_SENTENCE_RE = /(?:\s*·\s*)?미발송 오늘 \d+건·어제 \d+건(?: · 발송확인불가 \d+건)?\(자동 재발송 안 함\)/g;

const okCount = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MISSED_MAX;

/** 하트비트 자동발송 칸 → { 오늘, 어제, 확인불가 } 또는 null(없음·형식 오류). */
export function parseMissedCounts(au) {
  if (!au || typeof au !== "object") return null;
  const 오늘 = au.오늘미발송수, 어제 = au.어제미발송수, 확인불가 = au.오늘확인불가수;
  if (오늘 === undefined && 어제 === undefined && 확인불가 === undefined) return null;
  if (!okCount(오늘) || !okCount(어제) || !okCount(확인불가)) return null;
  return { 오늘, 어제, 확인불가 };
}

export const missedTag = (m) => (m && (m.오늘 || m.어제 || m.확인불가)
  ? `⟦미발송 오늘 ${m.오늘}건·어제 ${m.어제}건·확인불가 ${m.확인불가}건 — 자동 재발송 안 함⟧` : "");

/**
 * 저장할 reason 을 만든다. text 는 이미 마스킹된 이유 문구. 총 길이 max 이하, 꼬리표는 잘리지 않는다.
 * m 이 null 이면(옛 PC·형식 오류) 예전과 똑같이 text 를 자르기만 한다.
 */
export function composeReason(text, m, max = 200) {
  let t = String(text || "").replace(TAG_RE_G, "");           /* PC 가 꼬리표 모양을 흉내 내도 서버 것만 남긴다 */
  if (!m) return t.slice(0, max);
  t = t.replace(PC_SENTENCE_RE, "").replace(/^\s*·\s*|\s*·\s*$/g, "").trim();
  const tag = missedTag(m);
  if (!tag) return t.slice(0, max);
  const room = max - tag.length - 1;
  return (t ? t.slice(0, Math.max(0, room)) + " " : "") + tag;
}

/** 저장된 reason → { reason(꼬리표 뗀 글), missed } */
export function splitReason(reason) {
  const s = reason == null ? reason : String(reason);
  if (!s) return { reason: s ?? null, missed: null };
  const mt = s.match(TAG_RE);
  if (!mt) return { reason: s, missed: null };
  const n = mt.slice(1, 4).map(Number);
  const missed = n.every((x) => okCount(x)) ? { 오늘: n[0], 어제: n[1], 확인불가: n[2] } : null;
  return { reason: s.replace(TAG_RE_G, "").trim(), missed };
}
