/* 발송 — 자동이든 사람이 고른 것이든 **반드시 여기를 지난다.**
   중복 차단·이력 기록·모의발송 판정이 한 곳에만 있어야 두 경로가 어긋나지 않는다. */
import { 경로, 덧붙이기 } from "./store.mjs";
import * as state from "./state.mjs";
import { byteLength, messageType } from "./sens.mjs";
import { 서버발송 } from "./server.mjs";

const 마스킹 = (p) => (p && p.length >= 4 ? "****-" + p.slice(-4) : "");

export const KST시각 = (d = new Date()) =>
  new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 19) + "+09:00";

/** 중복 판정에 쓸 열쇠. 날짜가 없는 임의 발송(휴강 안내 등)은 '오늘 결석 안내'가 아니라 판정 대상이 아니다. */
const 판정키 = (d) => (d.날짜 && d.회원번호 ? state.발송키(d) : null);

function 모의정리(st) {
  const 한계 = Date.now() - 30 * 86400e3;
  for (const [k, v] of Object.entries(st.모의보낸것 || {})) {
    if (new Date(v?.시각 || v).getTime() < 한계) delete st.모의보낸것[k];
  }
  return st;
}

/* ★ 2026-10-29 R3 — 서버의 '제외' 를 맞추는 열쇠. 결석 건은 (수업ID·날짜·회원번호)로 하나다.
   회원번호만으로 맞추면 같은 날 두 수업에 결석한 분 중 한쪽만 빠졌을 때 실제로 나간 쪽까지 '제외' 로 적었다. */
const 건키 = (수업ID, 날짜, 회원번호) => `${String(수업ID ?? "").trim()}|${String(날짜 ?? "").trim()}|${String(회원번호 ?? "").trim()}`;
const 요청안중복 = (x) => x?.코드 === "DUP_IN_REQUEST" || /^요청 안 중복/.test(String(x?.사유 || ""));
const 이미자동발송 = (x) => x?.코드 === "ALREADY_AUTO_SENT" || /이미 자동 발송/.test(String(x?.사유 || ""));

/**
 * 서버 '제외' 목록을 보낸 항목에 맞춘다. 두 형식을 모두 받는다.
 *  - 새 형식 { 회원번호, 수업ID, 날짜, 사유, 코드 } → (수업ID·날짜·회원번호)로 정확히 맞춘다.
 *  - 옛 형식 { 회원번호, 사유 }               → 그 회원번호가 이번 요청에 한 건뿐일 때만 맞추고,
 *    여러 건이면 어느 것인지 가릴 수 없으므로 '확인필요' 로 둔다(보냈다고도 뺐다고도 기억하지 않는다 —
 *    서버 auto_sent_log 가 다음 점검의 중복을 막는다).
 *  '요청 안 중복' 은 같은 건의 두 번째 줄이라 보낸 쪽을 가리키지 않는다 — 맞추지 않는다(PC 가 미리 걸러 보낸다).
 * @returns {{ 맞음: Map<number, object>, 모호: Set<number> }}
 */
export function 제외맞추기(보낼것, 제외) {
  const 키로 = new Map(), 번호로 = new Map();
  보낼것.forEach((d, i) => {
    키로.set(건키(d.수업ID, d.날짜, d.회원번호), i);
    const no = String(d.회원번호 ?? "").trim();
    if (!번호로.has(no)) 번호로.set(no, []);
    번호로.get(no).push(i);
  });
  const 맞음 = new Map(), 모호 = new Set();
  for (const x of 제외 || []) {
    if (요청안중복(x)) continue;
    if (x?.수업ID && x?.날짜) {
      const i = 키로.get(건키(x.수업ID, x.날짜, x.회원번호));
      if (i !== undefined) 맞음.set(i, x);
      continue;
    }
    const 후보 = 번호로.get(String(x?.회원번호 ?? "").trim()) || [];
    if (후보.length === 1) 맞음.set(후보[0], x);
    else for (const i of 후보) 모호.add(i);
  }
  for (const i of 맞음.keys()) 모호.delete(i);
  return { 맞음, 모호 };
}

export async function 발송(conf, 대상, 구분) {
  if (!conf.문자?.사용) throw new Error("문자 기능이 꺼져 있습니다(config.json 의 문자.사용).");
  if (!대상.length) throw new Error("보낼 대상이 없습니다.");

  const st = await state.읽기(conf);

  const 이미보낸것 = (k) =>
    !!st.보낸것?.[k] || !!st.확인불가?.[k] || (구분 === "자동" && !!st.모의보낸것?.[k]);

  /* 같은 결석 건(수업ID·날짜·회원번호)이 대상에 두 줄 들어오면(결합 중복 줄) 한 줄만 보낸다. */
  const 보낼것 = [], 중복 = [], 본건 = new Set();
  for (const d of 대상) {
    const k = 판정키(d);
    const 건 = d.날짜 && d.회원번호 ? 건키(d.수업ID, d.날짜, d.회원번호) : null;
    if ((k && 이미보낸것(k)) || (건 && 본건.has(건))) { 중복.push(d); continue; }
    if (건) 본건.add(건);
    보낼것.push(d);
  }

  const 모의 = conf.문자.모의발송 !== false;
  /* 고른 사람이 전부 이미 보낸 사람이면 서버를 부르지 않는다 — 실패가 아니라 '생략'이다. */
  let 결과 = !보낼것.length ? "생략" : 모의 ? "모의" : "성공";
  let 비고 = !보낼것.length ? "모두 이미 보낸 분들입니다" : 모의 ? "실제로 보내지 않았습니다" : "";

  let 서버제외 = [];
  /* 항목별 결과 — 이력·기억·미발송 기록이 모두 이것을 본다. */
  const 항목 = 보낼것.map((d) => ({ d, 결과: 모의 ? "모의" : "보냄", 사유: "", 코드: "" }));
  let 확인불가수 = 0;
  try {
    if (보낼것.length && !모의) {
      const r = await 서버발송(conf, 보낼것.map(({ to, content, 회원번호, 날짜, 수업ID }) => ({
        to, content, 회원번호, 날짜, 수업ID,
      })));
      서버제외 = r.제외 || [];
      const { 맞음, 모호 } = 제외맞추기(보낼것, 서버제외);
      for (const [i, x] of 맞음) {
        항목[i].결과 = 이미자동발송(x) ? "이미발송" : "제외";
        항목[i].사유 = String(x.사유 || ""); 항목[i].코드 = String(x.코드 || "");
      }
      for (const i of 모호) {
        항목[i].결과 = "확인필요";
        항목[i].사유 = "서버 응답으로 어느 수업 건인지 가릴 수 없습니다(서버가 다음 점검에서 중복을 막습니다)";
      }
      if (r.발송확인불가) {
        /* 서버가 결과를 모른다 — 남은(빠지지 않은) 건은 '확인불가'. 서버는 예약을 유지하고 재발송하지 않는다. */
        for (const h of 항목) if (h.결과 === "보냄") { h.결과 = "확인불가"; h.사유 = r.오류 || "발송 여부를 확인할 수 없습니다"; 확인불가수++; }
      }
      const 보낸 = 항목.filter((h) => h.결과 === "보냄").length;
      비고 = [`requestId ${r.requestId || ""}`.trim(),
              서버제외.length ? `서버가 ${서버제외.length}명을 뺐습니다` : "",
              확인불가수 ? `발송확인불가 ${확인불가수}건(재발송 안 함)${r.오류 ? ` — ${r.오류}` : ""}` : ""].filter(Boolean).join(" · ");
      if (!보낸) {
        결과 = 확인불가수 ? "확인불가" : "생략";
        비고 = 비고 || "서버가 전원을 제외했습니다";
      }
    }
  } catch (e) {
    결과 = "실패"; 비고 = e.message;
    for (const h of 항목) { h.결과 = "실패"; h.사유 = e.message; }
  }

  const 시각 = KST시각();
  const 이력 = (d, 결과, 비고) => ({
    시각, 결과, 구분, 종류: messageType(d.content),
    수업명: d.수업명 || "", 이름: d.이름 || "", 회원번호: d.회원번호 || "",
    전화뒷자리: 마스킹(d.to), 바이트: byteLength(d.content),
    문구: d.content, 비고,
  });

  /* 같은 건의 같은 '제외'·'확인필요'·'이미발송' 줄은 한 번만 적는다(10분마다 같은 줄이 쌓이지 않게 — R4). */
  st.이력남김 ||= {};
  const 한번만 = (h) => {
    const k = 판정키(h.d);
    if (!k) return true;
    const 표 = `${h.결과}|${h.코드 || h.사유}`;
    if (st.이력남김[k] === 표) return false;
    st.이력남김[k] = 표;
    return true;
  };
  const 줄 = [];
  for (const h of 항목) {
    if (h.결과 === "보냄" || h.결과 === "모의") 줄.push(이력(h.d, 결과 === "확인불가" ? "성공" : 결과, 비고));
    else if (h.결과 === "실패") 줄.push(이력(h.d, "실패", 비고));
    else if (h.결과 === "확인불가") 줄.push(이력(h.d, "확인불가", "발송 여부를 확인할 수 없어 다시 보내지 않습니다 — SENS 콘솔에서 확인"));
    else if (한번만(h)) 줄.push(이력(h.d, h.결과, h.사유));
  }
  줄.push(...중복.map((d) => 이력(d, "중복", "이미 보낸 분이라 보내지 않았습니다")));
  const 이력열 = ["시각", "결과", "구분", "종류", "수업명", "이름", "회원번호", "전화뒷자리", "바이트", "문구", "비고"];
  /* ★ 2026-10-30 (W14) — 발송은 이미 끝났다. 이력 파일이 잠겨(엑셀로 열어 둠·OneDrive) 여기서 던지면 아래 '보낸 기억'(state)을
     못 남기고, 다음 점검에서 같은 분께 다시 보낼 수 있다. 그래서 이력은 옆 파일(문자_발송이력-보류.csv)에라도 적고 계속한다. */
  try { await 덧붙이기(경로(conf, "문자_발송이력.csv"), 이력열, 줄); }
  catch (e) {
    console.warn(`[문자] 문자_발송이력.csv 에 적지 못해(${e.code || e.message}) 문자_발송이력-보류.csv 에 적습니다 — 파일을 닫은 뒤 옮겨 붙이십시오.`);
    await 덧붙이기(경로(conf, "문자_발송이력-보류.csv"), 이력열, 줄)
      .catch((e2) => console.warn(`[문자] 보류 이력도 적지 못했습니다(${e2.code || e2.message}) — 보낸 기억은 남깁니다.`));
  }

  /* 실패한 것은 "보냈다"고 기억하지 않는다 — 담당자가 다시 누를 수 있어야 한다.
     서버가 '이미 자동 발송' 이라고 한 건은 보낸 것으로, '발송확인불가' 건은 확인불가로 기억한다(다시 묻지 않는다). */
  const 보낸키 = [], 확인불가키 = [];
  const now = new Date().toISOString();
  st.보낸것 ||= {}; st.모의보낸것 ||= {}; st.확인불가 ||= {};
  for (const h of 항목) {
    const k = 판정키(h.d);
    if (!k) continue;
    if (h.결과 === "모의") { st.모의보낸것[k] = { 시각: now, 모의: true }; 보낸키.push(k); }
    else if (h.결과 === "보냄" || h.결과 === "이미발송") { st.보낸것[k] = now; if (h.결과 === "보냄") 보낸키.push(k); }
    else if (h.결과 === "확인불가") { st.확인불가[k] = now; 확인불가키.push(k); }
  }
  const 일주일전 = new Date(Date.now() - 7 * 86400e3 + 9 * 3600e3).toISOString().slice(0, 10);
  for (const k of Object.keys(st.이력남김)) if (k.slice(0, 10) < 일주일전) delete st.이력남김[k];
  await state.쓰기(conf, 모의정리(state.정리(st)));

  return {
    결과, 비고, 모의,
    보낸수: 항목.filter((h) => h.결과 === "보냄" || h.결과 === "모의").length,
    확인불가수,
    중복건너뜀: 중복.length,
    서버제외,
    보낸키,
    확인불가키,
    중복키: 중복.map(판정키).filter(Boolean),
    항목: 항목.map(({ d, 결과: r, 사유, 코드 }) => ({ d, 결과: r, 사유, 코드 })),
  };
}

export async function 보낸기록초기화(conf) {
  const st = await state.읽기(conf);
  const 지운수 = Object.keys(st.보낸것 || {}).length;
  const 모의지운수 = Object.keys(st.모의보낸것 || {}).length;
  st.보낸것 = {};
  st.모의보낸것 = {};
  await state.쓰기(conf, st);
  return { 지운수, 모의지운수 };
}
