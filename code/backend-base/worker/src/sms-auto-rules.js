// ═══════════════════════════════════════════════════════════════════════════
// 문자 발송 항목을 서버가 좁히는 규칙 (2026-10-29 w9-smsflow · 결함 R1·R2)
//
//   R2 — POST /api/sms/send-auto 는 동기화 키로 열린다. 그 전에는 키 소지자가 준 번호·문구를
//   그대로 보냈다: 실제 미발송 결석 건 하나만 붙이면 30일 전 결석·비활성 등록이어도 통과했고,
//   문구는 아무 장문(LMS)이어도 됐다. 키가 새면 "문자 발송 통로" 가 된다. 그래서 서버가 아는
//   것으로 항목을 좁힌다:
//     · 결석일 = KST 오늘. 근거: 기관 PC 프로그램은 오늘 결석만 후보로 올린다
//       (agent/src/sync.mjs 발송후보 `r.날짜 === today`, today 는 KST). 어제를 허용할 운영상
//       이유가 없다 — 자정 무렵은 기본 발송금지시간(21~8) 안이라 날짜를 걸치는 정상 요청도 없다.
//     · 등록(enrollments.status) = 'active'. 수업·회원 표에는 활성 칸이 없다(스키마) — 행이
//       있어야 한다는 것만 본다(JOIN).
//     · 번호 = 국내 휴대전화 형식(010·011·016·017·018·019 + 7~8자리). 서버는 번호의 주인을 모른다
//       (번호를 저장하지 않는다 — 개인정보처리방침). 형식만 본다.
//     · 문구 = 기관 자동발송 틀(sms_policy.tpl_absence)과 일치해야 한다. {수업} 자리는 그 수업ID 의
//       실제 수업 이름이어야 하고, {이름}·{기관} 자리는 줄바꿈 없는 짧은 글자(이름 20자·기관 40자)만.
//       틀 행이 없는 DB(이행 전)에서는 단문(SMS 90바이트) 상한만 본다.
//       ※ 틀이 있을 때 90바이트 상한을 따로 두지 않은 이유: 기본 틀 + 흔한 이름·수업명이 이미
//         77~78바이트이고(2026-10-29 실측), 수업명이 몇 글자만 길어도 90을 넘어 LMS 가 된다.
//         상한을 90으로 두면 정상 결석 안내가 수업명 길이 때문에 영영 안 나간다. 틀 일치가
//         임의 문구를 막고, 자리 길이 상한이 늘어날 수 있는 길이를 묶는다.
//
//   R1 — 수동 발송(/api/sms/send)은 자동발송 기록을 보지 않아 같은 결석에 두 번 갔다. 결석 건
//   식별(회원번호·날짜, 있으면 수업ID)이 실린 항목은 auto_sent_log 를 보고 기본은 건너뛴다.
//   담당자가 의도적으로 다시 보낼 때만 본문 resendAuto:true 로 보낸다.
//
//   거부 건은 응답의 `제외` 에 { 회원번호, 사유, 코드 } 로 담는다. 코드는 아래 R 상수다.
// ═══════════════════════════════════════════════════════════════════════════

/** 제외 사유 코드. 화면·PC 가 문장 대신 코드로 갈라 볼 수 있게 한다. */
export const R = {
  DUP: "DUP_IN_REQUEST",
  NOT_TODAY: "NOT_TODAY",
  BAD_PHONE: "BAD_PHONE",
  TOO_LONG: "CONTENT_TOO_LONG",
  TEMPLATE: "TEMPLATE_MISMATCH",
  NOT_ABSENT: "NOT_ABSENT",
  ENROLL_INACTIVE: "ENROLLMENT_INACTIVE",
  NOTICE: "ABSENCE_NOTICE",
  INTERVENED: "INTERVENED",
  ALREADY: "ALREADY_AUTO_SENT",
  BAD_TIME: "BAD_RECORDED_AT",
  TOO_EARLY: "TOO_EARLY",
  CAP: "DAILY_CAP",
  AUTO_SENT: "AUTO_SENT",
};

export const SMS_MAX_BYTES = 90;
const NAME_SLOT_MAX = 20;
const INST_SLOT_MAX = 40;

export function byteLen(text) {
  let n = 0;
  for (const ch of String(text)) n += ch.charCodeAt(0) > 127 ? 2 : 1;
  return n;
}

/** 국내 휴대전화(숫자만 남긴 값). */
export const isMobile = (digits) => /^01[016789]\d{7,8}$/.test(String(digits || ""));

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 틀(tpl_absence) → 문구 검사 함수. 반환 (content, className) => boolean.
 * 같은 자리가 두 번 나오면 같은 값이어야 한다.
 */
export function templateMatcher(tpl) {
  const t = String(tpl || "").trim();
  if (!t) return null;
  return (content, className) => {
    const seen = new Set();
    let re = "^";
    let last = 0;
    for (const m of t.matchAll(/\{(기관|이름|수업)\}/g)) {
      re += esc(t.slice(last, m.index));
      last = m.index + m[0].length;
      const k = m[1];
      if (k === "수업") { re += esc(className ?? ""); continue; }
      const g = k === "이름" ? "n" : "i";
      if (seen.has(g)) { re += `\\k<${g}>`; continue; }
      seen.add(g);
      re += `(?<${g}>[^\\r\\n{}]{1,${k === "이름" ? NAME_SLOT_MAX : INST_SLOT_MAX}})`;
    }
    re += esc(t.slice(last)) + "$";
    return new RegExp(re, "u").test(String(content).trim());
  };
}

/** 기관 DB 의 자동발송 틀. 행이 없거나 표가 없으면 null(=길이 상한만). */
export async function readAutoTemplate(db) {
  try {
    const row = await db.one("SELECT tpl_absence FROM sms_policy WHERE id = 1");
    return row?.tpl_absence ? String(row.tpl_absence) : null;
  } catch { return null; }
}

/**
 * DB 없이 볼 수 있는 항목 검사(날짜·번호). 통과한 것과 제외를 나눈다.
 * cand 항목: { to, content, memberNo, classId, date }
 */
export function precheckAuto(cand, today) {
  const ok = [], excluded = [];
  for (const m of cand) {
    const base = { 회원번호: m.memberNo, 수업ID: m.classId, 날짜: m.date };
    if (m.date !== today) {
      excluded.push({ ...base, 사유: `결석일이 오늘(${today})이 아닙니다 — 자동 안내는 당일 결석만 보냅니다`, 코드: R.NOT_TODAY });
      continue;
    }
    if (!isMobile(m.to)) {
      excluded.push({ ...base, 사유: "휴대전화 번호 형식이 아닙니다(문자는 010 등 휴대전화로만 보냅니다)", 코드: R.BAD_PHONE });
      continue;
    }
    ok.push(m);
  }
  return { ok, excluded };
}

/** 문구 검사 — finalCheck 가 수업 이름을 붙여 준 뒤에 부른다. */
export function contentCheck(list, tpl) {
  const match = templateMatcher(tpl);
  const ok = [], excluded = [];
  for (const m of list) {
    const base = { 회원번호: m.memberNo, 수업ID: m.classId, 날짜: m.date };
    if (match) {
      if (!match(m.content, m.className)) {
        excluded.push({ ...base, 사유: "문구가 기관 자동발송 문구 틀과 다릅니다(관리 › 알림의 문구로만 보냅니다)", 코드: R.TEMPLATE });
        continue;
      }
    } else if (byteLen(m.content) > SMS_MAX_BYTES) {
      excluded.push({ ...base, 사유: `문구가 단문 상한 ${SMS_MAX_BYTES}바이트를 넘습니다`, 코드: R.TOO_LONG });
      continue;
    }
    ok.push(m);
  }
  return { ok, excluded };
}

/**
 * 수동 발송: 결석 건 식별이 있는 항목 중 auto_sent_log 에 기록(발송됨·확인불가)이 있는 것을 가린다.
 * 수업ID 가 있으면 (수업·회원·날짜) 정확히, 없으면 (회원·날짜) — 화면이 아직 수업ID 를 싣지
 * 않으므로(deploy/index.html) 같은 날 어느 수업이든 자동으로 나갔으면 건너뛴다(보수적).
 * @returns Set<number> 걸린 항목 인덱스
 */
export async function autoSentHits(db, items) {
  const hits = new Set();
  for (const [i, m] of items.entries()) {
    if (!m.memberNo || !m.date) continue;
    const row = m.classId
      ? await db.one("SELECT 1 AS x FROM auto_sent_log WHERE class_id = ?1 AND member_no = ?2 AND session_date = ?3",
          m.classId, m.memberNo, m.date)
      : await db.one("SELECT 1 AS x FROM auto_sent_log WHERE member_no = ?1 AND session_date = ?2",
          m.memberNo, m.date);
    if (row) hits.add(i);
  }
  return hits;
}
