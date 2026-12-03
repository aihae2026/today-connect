import { 회원명부 } from "./store.mjs";
import * as state from "./state.mjs";
import { 발송후보, 문구만들기 } from "./sync.mjs";
import { 개입갱신 } from "./interventions.mjs";
import { 발송 } from "./send.mjs";
import { 개입집합from저장소 } from "./pc/sync/interventions.mjs";
import * as 미발송 from "./missed.mjs";

const 오늘 = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const 지금시 = () => Number(new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul", hour: "2-digit", hour12: false }));

/* ★ 2026-10-29 D5 — 설정에 발송금지시간이 없을 때의 기본값을 서버(sms_policy)·config.example 과 같은 21~8 로 맞춘다.
   (예전 PC 기본값은 18~9 였다. 이미 설정 파일에 값이 있는 PC 는 그 값을 그대로 쓴다.) */
export const 기본발송금지 = Object.freeze({ 시작: 21, 끝: 8 });
export function 발송금지중(conf) {
  const { 시작 = 기본발송금지.시작, 끝 = 기본발송금지.끝 } = conf.문자?.발송금지시간 || {};
  const h = 지금시();
  return 시작 > 끝 ? (h >= 시작 || h < 끝) : (h >= 시작 && h < 끝);
}

function 오늘보낸수(st) {
  const d = 오늘();
  return Object.entries(st.보낸것 || {}).filter(([k]) => k.startsWith(d + "|")).length;
}
/* 서버는 '발송확인불가' 건도 하루 한도에 넣는다(예약 유지) — PC 한도 계산에도 넣는다. */
function 오늘확인불가수(st) {
  const d = 오늘();
  return Object.keys(st.확인불가 || {}).filter((k) => k.startsWith(d + "|")).length;
}

export async function 장치상태(conf, 상태) {
  let 오늘보냄 = 0, 확인불가 = 0, 요약 = 미발송.요약({}, 오늘());
  try {
    const st = await state.읽기(conf);
    미발송.마감(st, 오늘());
    오늘보냄 = 오늘보낸수(st); 확인불가 = 오늘확인불가수(st); 요약 = 미발송.요약(st, 오늘());
  } catch { /* 기억 파일이 없으면 0 */ }
  const r = 상태?.자동 || {};
  const 미발송문구 = 요약.오늘미발송수 || 요약.어제미발송수 || 확인불가
    ? `미발송 오늘 ${요약.오늘미발송수}건·어제 ${요약.어제미발송수}건${확인불가 ? ` · 발송확인불가 ${확인불가}건` : ""}(자동 재발송 안 함)`
    : "";
  return {
    사용: !!conf.문자?.자동발송?.사용,
    로컬정지: !!conf.문자?.자동발송?.로컬정지,
    마지막점검: r.시각 || null,
    오늘보낸수: 오늘보냄,
    /* ★ 2026-10-29 — 새 필드. 지금 서버(heartbeat)는 모르는 필드를 무시한다(export.js 는 아는 칸만 읽는다).
       서버·관리 화면이 이 값을 저장·표시하려면 서버 변경이 필요하다(보고서 참고). */
    오늘확인불가수: 확인불가,
    오늘미발송수: 요약.오늘미발송수,
    어제미발송수: 요약.어제미발송수,
    /* 규칙을 못 받아 온 것도 관리자가 알아야 한다 — 화면에서 바꾼 값이 반영되지 않은 상태다.
       미발송이 있으면 지금 서버가 이미 저장·표시하는 '이유' 칸에도 한 줄 붙인다(서버 변경 없이 관리 화면에 보이게). */
    이유: (상태?.규칙 && 상태.규칙.받음 === false
      ? `발송 규칙을 받지 못했습니다(옛 규칙으로 돌고 있습니다): ${상태.규칙.오류 || ""}`
      : [r.이유 || "", 미발송문구].filter(Boolean).join(" · ")).slice(0, 200),
  };
}

/* 미발송 기록을 읽고·고치고·저장하는 짧은 묶음. 실패해도 자동발송 자체는 막지 않는다. */
async function 미발송기록(conf, fn) {
  try {
    const st = await state.읽기(conf);
    미발송.마감(st, 오늘());
    fn(st);
    await state.쓰기(conf, st);
  } catch (e) { console.warn(`[자동발송] 미발송 기록을 남기지 못했습니다: ${e.message}`); }
}
/* 서버 '제외' 를 미발송 기록으로 옮긴다. 정당한 제외(정정·결석계·조치·비활성 등록)는 기록에서 지운다. */
function 서버제외반영(st, h) {
  const 코드 = h.코드 || "", 사유 = h.사유 || "";
  if (/^(NOT_ABSENT|ABSENCE_NOTICE|INTERVENED|ENROLLMENT_INACTIVE)$/.test(코드)
      || (!코드 && /결석이 아닙니다|결석계|이미 조치/.test(사유))) return 미발송.지우기(st, h.d);
  if (코드 === "TOO_EARLY" || (!코드 && /아직 지나지 않았습니다/.test(사유))) return 미발송.적기(st, h.d, "대기");
  if (코드 === "DAILY_CAP" || (!코드 && /상한/.test(사유))) return 미발송.적기(st, h.d, "미발송", `${미발송.사유.한도()} — 서버: ${사유}`, 코드);
  return 미발송.적기(st, h.d, "미발송", `서버 거절: ${사유}`, 코드);
}

export async function 자동발송(conf, 상태, 옵션 = {}) {
  const 설정 = conf.문자?.자동발송 || {};
  if (!conf.문자?.사용) return { 돌았나: false, 보낸수: 0, 이유: "문자 기능이 꺼져 있습니다" };
  if (설정.로컬정지)     return { 돌았나: false, 보낸수: 0, 이유: "이 PC 에서 정지시켰습니다(화면에서 풀 수 있습니다)" };
  if (!설정.사용)        return { 돌았나: false, 보낸수: 0, 이유: "자동발송이 꺼져 있습니다" };
  if (발송금지중(conf)) {
    /* 이미 대상으로 잡혀 기다리던 오늘 건에 사유를 붙인다 — 금지시간이 끝나기 전에 날이 바뀌면 '미발송'으로 굳는다. */
    await 미발송기록(conf, (st) => {
      for (const v of Object.values(st.자동대상?.[오늘()] || {})) if (v.상태 === "대기") v.사유 = 미발송.사유.금지;
    });
    return { 돌았나: false, 보낸수: 0, 이유: "지금은 발송금지시간입니다" };
  }
  if (!상태.마지막?.결합) return { 돌았나: false, 보낸수: 0, 이유: "아직 동기화된 출결이 없습니다" };
  const st = await state.읽기(conf);
  /* PC 원본 모드(pc/app/auto-sms.mjs)는 SQLite 회원표로 만든 명부를 넘긴다. 서버 모드는 지금처럼 회원명부.csv. */
  const 명부 = 옵션.명부 || await 회원명부(conf);

  /* 개입 있는 결석 제외(설계안 §6-2·§6-3 c).
     PC 모드(원본 저장소가 붙어 있으면) — SQLite interventions 가 유일한 원본이라 서버에 묻지 않는다.
     서버 모드 — 지금처럼 서버(개입기록.csv 경로)에서 받는다. */
  const 원본 = 옵션.store || 상태.원본저장소 || null;
  let 개입집합;
  if (원본) {
    try { 개입집합 = 개입집합from저장소(원본, 오늘()).개입집합; }
    catch (e) { return { 돌았나: false, 보낸수: 0, 이유: `PC 원본의 개입 기록을 읽지 못해 이번 자동발송을 건너뜁니다 (${e.message})` }; }
  } else {
    try {
      const r = await 개입갱신(conf, { 개입커서: st.개입커서 || null }, 명부);
      개입집합 = r.개입집합;
    } catch (e) {
      return { 돌았나: false, 보낸수: 0,
               이유: `개입 기록을 확인하지 못해 이번 자동발송을 건너뜁니다 (${e.message})` };
    }
  }

  const 지연 = Number(설정.지연분 ?? 90);
  const 상한 = Number(설정.하루최대 ?? 50);
  const 남은 = 상한 - 오늘보낸수(st) - 오늘확인불가수(st);

  const 기한 = Date.now() - 지연 * 60000;
  const 모의보낸것 = st.모의보낸것 || {};
  let 모의로건너뜀 = 0;
  let 개입으로건너뜀 = 0;
  let 수업ID없음 = 0;
  /* 오늘 자동발송 대상(번호 있음·개입 없음·모의로 안 보냄·수업ID 있음) — 미발송 기록의 기준. 확인불가 건은 다시 묻지 않는다. */
  const 자격 = 발송후보(conf, 상태.마지막.결합, 명부, st, { 집합: 개입집합 })
    .filter((c) => c.전화번호 && !c.이미보냄 && !st.확인불가?.[state.발송키(c)] && !c.개입있음 && !모의보낸것[state.발송키(c)] && c.수업ID);
  const 때됨 = 자격.filter((c) => c.기준시각 && new Date(c.기준시각).getTime() <= 기한);
  const 한도밖 = 남은 > 0 ? 때됨.slice(남은) : 때됨;
  await 미발송기록(conf, (s2) => {
    미발송.점검표시(s2, 오늘());
    미발송.오늘정리(s2, 오늘(), new Set(자격.map((c) => state.발송키(c))));
    for (const c of 자격) 미발송.적기(s2, c, "대기");
    for (const c of 한도밖) 미발송.적기(s2, c, "미발송", 미발송.사유.한도(상한));
  });
  if (남은 <= 0) return { 돌았나: false, 보낸수: 0, 미발송수: 한도밖.length, 이유: `오늘 상한 ${상한}건에 도달했습니다` + (한도밖.length ? ` — ${한도밖.length}건 미발송(자동으로 다시 보내지 않습니다)` : "") };

  const 대상 = 발송후보(conf, 상태.마지막.결합, 명부, st, { 집합: 개입집합 })
    .filter((c) => c.전화번호 && !c.이미보냄 && !st.확인불가?.[state.발송키(c)])
    .filter((c) => {
      if (!c.개입있음) return true;
      개입으로건너뜀++;
      return false;
    })
    .filter((c) => {
      if (!모의보낸것[state.발송키(c)]) return true;
      모의로건너뜀++;
      return false;
    })
    .filter((c) => c.기준시각 && new Date(c.기준시각).getTime() <= 기한)
    .filter((c) => {
      if (c.수업ID) return true;
      수업ID없음++;
      return false;
    })
    .slice(0, 남은)   /* 위 '자격·때됨' 과 같은 순서로 자른다 — 잘린 건이 곧 '한도밖'(미발송) 이다 */
    .map((c) => ({ to: c.전화번호, content: 문구만들기(conf, c), 회원번호: c.회원번호,
                   이름: c.이름, 수업명: c.수업명, 수업ID: c.수업ID, 날짜: c.날짜 }));

  if (수업ID없음) console.warn(`[자동발송] 수업ID 가 없어 ${수업ID없음}건을 건너뛰었습니다 — 서버가 구버전이면 배포 후 해소됩니다.`);
  if (!대상.length) return { 돌았나: true, 보낸수: 0, 모의로건너뜀, 개입으로건너뜀, 수업ID없음,
    이유: 수업ID없음 && !개입으로건너뜀 && !모의로건너뜀
      ? `수업ID 를 받지 못해 ${수업ID없음}건을 보내지 않았습니다(서버 배포가 필요합니다)`
      : 개입으로건너뜀
      ? `담당자가 이미 개입한 결석 ${개입으로건너뜀}건을 건너뛰었습니다`
        + (모의로건너뜀 ? ` · 모의로 이미 보낸 분 ${모의로건너뜀}명도 건너뛰었습니다` : "")
      : 모의로건너뜀
        ? `모의로 이미 보낸 분 ${모의로건너뜀}명이라 건너뛰었습니다(보낸 기록 초기화로 지울 수 있습니다)`
        : "보낼 때가 된 사람이 없습니다" };

  const r = await 발송(conf, 대상, "자동");
  await 미발송기록(conf, (s2) => {
    for (const h of r.항목 || []) {
      if (h.결과 === "보냄" || h.결과 === "이미발송") 미발송.적기(s2, h.d, "보냄");
      else if (h.결과 === "모의") 미발송.지우기(s2, h.d);
      else if (h.결과 === "확인불가") 미발송.적기(s2, h.d, "확인불가", h.사유);
      else if (h.결과 === "제외") 서버제외반영(s2, h);
      else if (h.결과 === "실패") 미발송.적기(s2, h.d, "대기", `서버 오류: ${h.사유}`.slice(0, 120));
    }
  });
  /* 실제로 나간 수는 send.mjs 가 센다 — 거기서 중복으로 걸러낸 건이 있으면 대상 수와 다르다.
     (동기화 뒤에 담당자가 손으로 보낸 분이 여기 섞여 들어올 수 있다.) */
  return { 돌았나: true, 보낸수: r.보낸수, 결과: r.결과, 이유: r.비고,
           확인불가수: r.확인불가수 || 0, 미발송수: 한도밖.length,
           중복건너뜀: r.중복건너뜀, 모의로건너뜀, 개입으로건너뜀, 수업ID없음,
           /* 서버가 발송 직전에 뺀 사람들(정정·결석계·개입·지연미달·중복) — 화면이 그대로 보여 준다. */
           서버제외: r.서버제외 || [] };
}
