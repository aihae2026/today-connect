import { 경로, 병합쓰기, 덧붙이기 } from "./store.mjs";
import { 개입받기 } from "./server.mjs";

const 오늘 = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);   /* KST */

/* 개입기록.csv 의 열. 실명(이름)은 이 PC 에서 붙인 것이고 서버 응답에는 없다. */
const 열 = ["결석일", "수업명", "수업ID", "회원번호", "이름", "조치", "기록시각", "수정시각", "삭제", "개입ID"];

/* 담당자가 파일을 열었을 때 읽히는 차례 — 날짜, 그 안에서 수업, 사람, 기록 순서. */
const 차례 = (a, b) =>
  String(a.결석일).localeCompare(String(b.결석일)) ||
  String(a.수업명).localeCompare(String(b.수업명), "ko") ||
  String(a.회원번호).localeCompare(String(b.회원번호)) ||
  String(a.기록시각).localeCompare(String(b.기록시각));

const 개입키 = (r) => `${r.결석일}|${r.수업명}|${r.회원번호}`;

export async function 개입갱신(conf, st, 명부) {
  const 원본 = await 개입받기(conf, st.개입커서 || null);

  /* 실명 결합 — 명부에 없는 번호는 조용히 버리지 않고 그대로 표시한다(출결과 같은 태도). */
  const 이름찾기 = (no) => {
    const f = 명부.찾기 ? 명부.찾기(no) : { 항목: 명부.get(no) };
    return f.항목 ? f.항목.이름 : "(명부에 없음)";
  };

  const rows = 원본.map((r) => ({
    결석일: r.결석일, 수업명: r.수업명, 수업ID: r.수업ID,
    회원번호: r.회원번호, 이름: 이름찾기(r.회원번호),
    조치: r.조치, 기록시각: r.기록시각 || "", 수정시각: r.수정시각 || "",
    삭제: r.삭제 || "",
    개입ID: r.개입ID,
  }));

  /* 보존 기간은 출결 누적본과 같은 설정을 쓴다(conf.폴더.보존일수 · 기본 400일).
     날짜 칸이 비거나 깨진 줄은 남긴다 — 조용히 버리지 않는다. */
  const 보존일수 = Number(conf.폴더?.보존일수 ?? 400);
  const 한계날짜 = new Date(Date.now() + 9 * 3600e3 - 보존일수 * 86400e3).toISOString().slice(0, 10);

  /* 병합 키는 개입ID 다 — 한 결석에 여러 조치가 정상이라 자연키로는 접을 수 없다
     (연락함 → 보류 → 대면함 세 줄이 다 남아야 한다). */
  const 누적 = await 병합쓰기(경로(conf, "개입기록.csv"), 열, rows, (r) => String(r.개입ID), 차례,
    { 보존: (r) => !r.결석일 || String(r.결석일) >= 한계날짜 });

  /* 커서는 이번에 받은 것의 수정시각 최댓값. 받은 것이 없으면 그대로 둔다(뒤로 밀지 않는다). */
  const 새커서 = rows.reduce((a, r) => (r.수정시각 > a ? r.수정시각 : a), "");
  if (새커서) st.개입커서 = 새커서;

  const today = 오늘();
  const 개입집합 = new Set(
    누적.filter((r) => r.결석일 === today && String(r.삭제 || "") !== "Y").map(개입키));

  return { 누적, 개입집합, 받은수: rows.length };
}

/* 개입 한 줄에 붙는 마지막 조치 — 화면 배지("개입 있음(연락함 10:32)")용.
   누적본을 그대로 받아 오늘치만 훑는다. 취소된 줄은 세지 않는다. */
export function 개입요약(누적, 날짜 = 오늘()) {
  const out = new Map();          /* 발송키 → { 조치, 시각 } */
  for (const r of 누적 || []) {
    if (r.결석일 !== 날짜 || String(r.삭제 || "") === "Y") continue;
    const k = 개입키(r);
    const 전 = out.get(k);
    if (!전 || String(r.기록시각) > String(전.기록시각)) {
      out.set(k, { 조치: r.조치, 기록시각: r.기록시각 || "" });
    }
  }
  return out;
}

const 메모열 = ["적은시각", "결석일", "수업명", "회원번호", "이름", "메모", "적은사람"];
export const 메모상한 = 200;

export async function 메모적기(conf, { 결석일, 수업명, 회원번호, 이름, 메모, 적은사람 }) {
  const 본문 = String(메모 || "").trim();
  if (!본문) throw new Error("메모가 비어 있습니다.");
  if (본문.length > 메모상한) throw new Error(`메모는 ${메모상한}자까지 적을 수 있습니다(지금 ${본문.length}자).`);
  if (!회원번호) throw new Error("회원번호가 없어 메모를 적을 수 없습니다.");

  const 줄 = {
    적은시각: new Date().toISOString(),
    결석일: String(결석일 || 오늘()),
    수업명: String(수업명 || ""),
    회원번호: String(회원번호),
    이름: String(이름 || ""),
    메모: 본문,
    적은사람: String(적은사람 || ""),
  };
  await 덧붙이기(경로(conf, "연락메모.csv"), 메모열, [줄]);
  return 줄;
}
