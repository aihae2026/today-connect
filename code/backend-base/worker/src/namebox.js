// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ConnectnAI
// ═══════════════════════════════════════════════════════════════════════════
// 참여자 이름 봉투 — 서버 DB 에는 **실명이 남지 않는다**.
//
//   원칙: 이름을 볼 수 있는 곳은 기관 PC 뿐이다. 서버는 회원번호(member_no)와
//   암호문만으로 참여자를 구분하고, 열쇠는 DB 밖에 둔다(secretbox.js).
//
// ── 무엇이 어디에 남는가 ────────────────────────────────────────────────────
//   서버 D1            member_no + **암호문** (v1.<iv>.<ct>) · 열쇠는 DB 밖
//   기관 PC            실명 명부 (원본은 늘 여기다 — 서버는 사본을 갖지 않는다)
//   반출 API           member_no 만 (export.js · 애초에 이름을 내보내지 않는다)
//   문자 발송          서버는 이름을 **쓰지 않는다** — 문구는 화면·기관 PC 가 조립해
//                      content 로 보내고, 서버는 to/content 를 그대로 SENS 에 넘긴다
//                      (sms.js 의 /api/sms/send · /send-auto 둘 다 그렇다)
//
//   ★ 그래서 이름을 되살릴 필요가 있는 곳은 **출석부 조회 한 곳뿐**이다
//     (attendance.js GET /api/classes/:id/attendance). 강사가 출석을 찍으려면 이름을
//     봐야 하고, 담당자가 결석자를 확인하려면 이름을 봐야 한다. 그 두 사람은 이미
//     기관 인증(강사코드 · 관리자 로그인)을 통과한 사람이다 = "기관에서 관리자와
//     사용자만" 이 성립하는 자리.
//
// ── 왜 해시가 아니라 가역 암호인가 ──────────────────────────────────────────
//   이름은 화면에 **다시 보여 줘야** 한다. 해시는 되살릴 수 없으므로 쓸 수 없다.
//   되살릴 수 있다는 것은 그만큼 약하다는 뜻이므로 secretbox.js 와 같은 두 가지로 좁힌다:
//     ① 열쇠(NAME_KEK)는 DB 밖 워커 시크릿에만 있다 — D1 유출만으로는 못 푼다
//     ② 암호문마다 **기관ID와 회원번호를 AAD 로 묶는다**(아래 aad) — 다른 회원 행이나
//        다른 기관 DB 로 암호문을 옮겨 심으면 복호가 그 자리에서 실패한다.
//        PM 이 말한 "회원번호 ID 기준으로 구분" 이 암호 자체에 박혀 있는 셈이다.
//
//   ⚠️ NAME_KEK 은 SENS_KEK 과 **다른 열쇠다**. 이유는 secretbox.js 머리말에 적었다 —
//      한 열쇠를 공유하면 SENS 자격을 갈아야 하는 날 이름 전부가 함께 죽는다.
//   ⚠️ NAME_KEK 을 잃으면 저장된 이름을 **영구히 복구할 수 없다.** 다만 원본 명부는
//      기관 PC 에 있으므로, 명단을 다시 올리면 회복된다(사고이지만 막다른 길은 아니다).
//      그래서 열쇠를 잃었을 때의 절차는 "명단 재업로드" 다 — docs/legal/데이터-파기-절차.md
// ═══════════════════════════════════════════════════════════════════════════

import { makeBox, isSealed } from "./secretbox.js";

const box = makeBox({
  kekVar: "NAME_KEK",
  /* 기관ID + 회원번호. 둘 중 하나만 달라도 복호가 실패한다. */
  aad: (instId, memberNo) => `tc-name:${Number(instId)}:${String(memberNo)}`,
  label: "참여자 이름",
  onFail: "이 참여자의 이름을 읽을 수 없습니다. 명단을 다시 올려 주십시오.",
});

/** 화면에 이름 대신 내려보내는 문구. 한 행이 깨져도 출석부 전체가 비지 않게 한다. */
export const NAME_UNREADABLE = "(이름을 읽을 수 없음)";

export const nameKekReady = (env) => box.ready(env);
export { isSealed };

/** 저장용. 실패하면 **평문으로 떨어지지 않고** 오류를 올린다. */
export const sealName = (env, plain, instId, memberNo) => box.seal(env, plain, instId, memberNo);

/**
 * 조회용. 봉투가 없는 값도 그대로 돌려준다 — 이관(§sealAllNames) 도중에
 * 출석부가 비면 강사가 출석을 못 찍는다.
 *
 * @returns {{name: string, sealed: boolean, broken: boolean}}
 */
export async function openName(env, stored, instId, memberNo) {
  const v = stored == null ? "" : String(stored);
  if (!v) return { name: "", sealed: false, broken: false };

  if (!isSealed(v)) {
    /* ── 전환기 전용 · 이관 후 삭제 ──────────────────────────────────────────
       봉투가 없는 값 = 이관 전에 들어간 평문이다. 그대로 보여 주되, 로그에 남겨
       "아직 평문 행이 있다" 는 사실이 보이게 한다. 이름 자체는 절대 찍지 않는다. */
    console.warn('LEGACY-NAME 이관 필요');
    return { name: v, sealed: false, broken: false };
  }

  const r = await box.open(env, v, instId, memberNo);
  if (!r.ok) return { name: NAME_UNREADABLE, sealed: true, broken: true };
  return { name: r.plain, sealed: true, broken: false };
}

/** 여러 행을 한꺼번에. 이름 기준 가나다순은 **복호한 뒤** 여기서 매긴다(SQL 은 못 한다). */
export async function openNames(env, rows, instId, { sortByName = true } = {}) {
  const out = [];
  for (const r of rows) {
    const o = await openName(env, r.name, instId, r.member_no);
    out.push({ ...r, name: o.name, nameSealed: o.sealed, nameBroken: o.broken });
  }
  if (sortByName) {
    /* ORDER BY m.name 이 하던 일. 암호문을 정렬하면 뜻 없는 순서가 나오므로 여기로 옮겼다.
       한 수업 명단은 수십 명이라 비용이 문제 되지 않는다. */
    out.sort((a, b) => String(a.name).localeCompare(String(b.name), "ko"));
  }
  return out;
}

/**
 * 이관 — 평문으로 남아 있는 이름을 전부 봉투에 넣는다. 몇 번 돌려도 안전하다
 * (이미 봉투가 씌워진 행은 건드리지 않는다).
 *
 * 열쇠가 워커 시크릿에만 있으므로 이 일은 **워커 안에서만** 할 수 있다 — 로컬
 * 스크립트로는 불가능하다. 그래서 관리자 전용 라우트로 노출한다(catalog.js).
 */
export async function sealAllNames(env, db, instId, { limit = 500 } = {}) {
  const k = await nameKekReady(env);
  if (!k.ok) return { ok: false, status: 503, error: k.error };

  const rows = await db.all("SELECT member_no, name FROM members ORDER BY member_no");
  const plain = rows.filter((r) => r.name && !isSealed(r.name));

  const stmts = [];
  const failed = [];
  for (const r of plain.slice(0, limit)) {
    const sealed = await sealName(env, r.name, instId, r.member_no);
    if (!sealed.ok) { failed.push({ memberNo: r.member_no, error: sealed.error }); continue; }
    stmts.push(db.stmt("UPDATE members SET name = ?2 WHERE member_no = ?1 AND name = ?3", r.member_no, sealed.sealed, r.name));
  }
  const results = stmts.length ? await db.batch(stmts) : [];
  const changed = results.reduce((n,r)=>n+(r.meta?.changes || 0),0);
  const latest = await db.all("SELECT name FROM members");

  const remaining = latest.filter(r=>r.name&&!isSealed(r.name)).length;
  return {
    ok: true,
    전체: rows.length,
    이번에봉투씌움: changed,
    이미봉투: rows.filter((r) => isSealed(r.name)).length,
    남은평문: remaining,
    실패: failed,
    /* 남은평문 이 0 이 아니면 한 번 더 부르면 된다(limit 때문에 잘렸다는 뜻). */
    완료: remaining === 0 && failed.length === 0,
  };
}

/** 이관 상태만 본다 — 이름을 복호하지 않으므로 PM 이 눌러도 안전하다. */
export async function nameSealStatus(env, db) {
  const rows = await db.all("SELECT member_no, name FROM members");
  const sealed = rows.filter((r) => isSealed(r.name)).length;
  const plain = rows.filter((r) => r.name && !isSealed(r.name)).length;
  const k = await nameKekReady(env);
  return {
    ok: true,
    열쇠등록됨: k.ok,
    열쇠오류: k.ok ? null : k.error,
    전체: rows.length,
    봉투: sealed,
    평문: plain,
    빈값: rows.length - sealed - plain,
    완료: plain === 0,
  };
}
