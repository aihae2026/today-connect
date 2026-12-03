import { 경로, 쓰기, 병합쓰기, 회원명부 } from "./store.mjs";
import { 출결받기, 출결키받기, 출결키, 완료보고 } from "./server.mjs";
import { 개입갱신, 개입요약 } from "./interventions.mjs";
import * as state from "./state.mjs";
import * as 미발송 from "./missed.mjs";

const 오늘 = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);   /* KST */
const 오늘시작 = () => new Date(`${오늘()}T00:00:00+09:00`).toISOString();

const 출석키 = state.발송키;
/* 지난 날짜 삭제 판정 창 — 서버 내보내기의 기본 창(export.js DEFAULT_WINDOW_DAYS)과 같은 60일. */
const 창일수 = 60;
/* 출결_실명.csv 열 — 수업ID 는 맨 뒤(지난 날짜 삭제 판정의 기준, 검수 H1). 옛 줄은 빈칸이다. */
const 출결열 = ["날짜", "회차", "수업명", "회원번호", "이름", "상태", "결석계", "수업ID"];
/* 담당자가 파일을 열었을 때 읽히는 차례 — 날짜, 그 안에서 수업, 그 안에서 사람. */
const 출석차례 = (a, b) =>
  String(a.날짜).localeCompare(String(b.날짜)) ||
  String(a.수업명).localeCompare(String(b.수업명), "ko") ||
  String(a.회원번호).localeCompare(String(b.회원번호));

export async function 동기화(conf, { 전체 = false, 자동 = null } = {}) {
  const 시작 = new Date();
  const st = state.정리(await state.읽기(conf));
  const 명부 = await 회원명부(conf);

  const 커서 = st.커서 || st.마지막동기화 || null;
  const since = 전체 || !커서 ? null : (커서 < 오늘시작() ? 커서 : 오늘시작());

  let 원본;
  try {
    원본 = await 출결받기(conf, since);
  } catch (e) {
    await 완료보고(conf, { 건수: 0, 오류: e.message }).catch(() => {});
    throw new Error(`서버에서 출결을 받지 못했습니다: ${e.message}`);
  }

  /* 실명 복원. 명부에 없는 번호는 조용히 버리지 않고 그대로 표시한다 —
     "사라진 사람"이 생기면 담당자가 알아채야 한다. */
  const 미상 = [];
  const 명부보정 = new Map();          /* 서버 회원번호 → 명부에 적힌 회원번호 */
  const 명부중복 = new Set();
  const 명부찾기 = (no) => {
    const f = 명부.찾기(no);
    if (f.보정) 명부보정.set(no, f.명부번호);
    if (f.중복) 명부중복.add(no);
    return f.항목;
  };
  const 이름표 = (no, m) => (m ? m.이름 : 명부중복.has(no) ? "(명부 번호 중복)" : "(명부에 없음)");
  const 결합 = 원본.map((r) => {
    const m = 명부찾기(r.회원번호);
    if (!m) 미상.push(r.회원번호);
    return {
      날짜: r.날짜, 회차: r.회차, 수업명: r.수업명, 수업ID: r.수업ID || "", 회원번호: r.회원번호,
      이름: 이름표(r.회원번호, m),
      상태: r.상태, 결석계: r.결석계 || "",
      기록시각: r.기록시각 || "",
    };
  });

  /* 결석을 **처음 본 시각**을 남긴다. 자동발송의 "결석 뒤 N시간"은 이 값을 기준으로 잰다 —
     서버가 기록시각을 주면 그것을 쓰고, 안 주더라도 이 값으로 굴러간다. */
  const now = 시작.toISOString();
  for (const r of 결합) {
    if (r.상태 !== "결석") continue;
    const k = state.발송키(r);
    if (!st.처음본시각[k]) st.처음본시각[k] = r.기록시각 || now;
  }

  const 새커서 = 원본.reduce((a, r) => (r.기록시각 && r.기록시각 > a ? r.기록시각 : a), 커서 || "");

  const today = 오늘();

  const 이번오늘 = new Map(
    결합.filter((r) => r.날짜 === today).map((r) => [출석키(r), r.기록시각 || ""]));
  const 지난오늘 = st.오늘본것?.날짜 === today ? (st.오늘본것.항목 || {}) : {};
  const 삭제키 = new Set();
  for (const [k, ts] of Object.entries(지난오늘)) {
    if (이번오늘.has(k)) continue;                    /* 이번에도 왔다 — 살아 있다 */
    if (!ts) continue;                                /* 기록시각을 모른다 — 판단하지 않는다 */
    if (since !== null && !(ts > since)) continue;    /* 이번 창 밖 — 안 온 것이 당연하다 */
    삭제키.add(k);
  }
  /* ★ 2026-10-13 S2 — 지난 날짜 삭제 **판정**. 서버는 출결 지우기를 하드 DELETE 로 하므로 위 델타에는
     "사라졌다" 가 실려 오지 않는다(위 오늘치 판정은 오늘만 본다). 그래서 창(기본 60일) 안에
     **지금 살아 있는 키 목록**을 받아, 로컬 CSV 의 지난 날짜 줄 중 목록에 없는 것을 찾는다.
     ★ 찾은 줄을 **바로 지우지 않는다**(PM 결정 2026-10-13). 이 프로그램은 매시 자동으로 돌아 그 자리에서
       사람에게 물을 수 없으므로, **삭제 대기 목록**(.동기화상태.json 의 삭제대기)에 올려 두고 담당자가
       PC 화면에서 [삭제] 를 눌러야 지운다(지난삭제확정). 대기 중 서버에 그 줄이 다시 나타나면 대기에서 뺀다.
     대기에 올리는 줄은 아래 조건을 **모두** 만족할 때뿐이다 — 하나라도 애매하면 올리지 않는다:
       · 스냅숏을 끝까지 받았다(truncated 아님 · 구 서버 404 아님 · 오류·모양 이상 아님)
       · 줄에 수업ID 가 있고, 그 수업ID 가 **지금 서버에 있는 수업**이다(수업명으로 판정하지 않는다 — H1)
       · 날짜가 YYYY-MM-DD 이고 창(from~to) 안이며 **오늘보다 앞**이다 — 오늘치는 위 기존 판정(오늘본것)이
         지금처럼 자동으로 처리한다. 확인 대상은 S2 로 새로 생긴 지난 날짜 삭제뿐이다.
       · 회원번호가 앞자리 0 을 떼고 봐도 목록에 없다 */
  let 스냅숏 = null;
  try {
    const 창시작 = new Date(Date.now() + 9 * 3600e3 - 창일수 * 86400e3).toISOString().slice(0, 10);
    스냅숏 = await 출결키받기(conf, 창시작);
    if (스냅숏?.truncated) { console.warn("[동기화] 출결 목록이 너무 커서 지난 날짜 삭제 판정을 건너뜁니다."); 스냅숏 = null; }
  } catch (e) {
    console.warn(`[동기화] 출결 목록을 받지 못해 지난 날짜 삭제 판정을 건너뜁니다: ${e.message}`);
    스냅숏 = null;
  }
  const 사라짐 = (r) => {
    if (!스냅숏) return false;
    const d = String(r.날짜 || ""), id = String(r.수업ID || "").trim();
    if (!id || !스냅숏.수업ID.has(id)) return false;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d < 스냅숏.from || d > 스냅숏.to || d >= today) return false;
    return !스냅숏.키.has(출결키(id, d, r.회원번호));
  };

  /* 처음본시각도 함께 지운다. 남겨 두면 같은 결석이 다시 저장됐을 때 **옛 시각**이 기준이 되어
     지연 기준(기본 180분)을 이미 넘긴 상태로 되살아난다 — 저장하자마자 문자가 나간다. */
  for (const k of 삭제키) delete st.처음본시각[k];

  const 보존일수 = Number(conf.폴더?.보존일수 ?? 400);
  const 한계날짜 = new Date(Date.now() + 9 * 3600e3 - 보존일수 * 86400e3).toISOString().slice(0, 10);

  const 누적 = await 병합쓰기(경로(conf, "출결_실명.csv"), 출결열,
    결합.map(({ 기록시각, ...r }) => r), 출석키, 출석차례,
    { 삭제: 삭제키, 보존: (r) => !r.날짜 || String(r.날짜) >= 한계날짜 });

  /* 삭제 대기 목록을 다시 만든다 — 판정은 **병합한 뒤의 누적본**으로 한다(이번에 내려온 줄 포함).
     · 이번에도 사라진 줄 → 대기 유지(처음 올린 시각 보존) · 새로 사라진 줄 → 추가(같은 키는 한 번만)
     · 서버에 다시 나타났거나 · 파일에서 이미 없어졌거나 · 판정 조건을 벗어난 줄 → 대기에서 뺀다
     스냅숏이 없으면(구 서버·오류) 대기 목록을 **건드리지 않는다** — 모르는 것을 근거로 빼지도 넣지도 않는다. */
  if (스냅숏) {
    const 옛대기 = st.삭제대기 || {};
    const 새대기 = {};
    for (const r of 누적) {
      if (!사라짐(r)) continue;
      const k = 출결키(String(r.수업ID).trim(), r.날짜, r.회원번호);
      if (새대기[k]) continue;
      새대기[k] = 옛대기[k] || { 날짜: r.날짜, 수업명: r.수업명, 회원번호: r.회원번호, 수업ID: String(r.수업ID).trim(),
                                 이름: r.이름 || "", 상태: r.상태 || "", 등록: now };
    }
    st.삭제대기 = 새대기;
  }

  /* 다음 동기화가 '지워졌는지' 를 판단할 근거. 이번 응답에 있던 오늘치를 그대로 남긴다. */
  st.오늘본것 = { 날짜: today, 항목: Object.fromEntries(이번오늘) };

  const 기록시각맵 = new Map(결합.map((r) => [출석키(r), r.기록시각 || ""]));
  const 오늘결합 = 누적.filter((r) => r.날짜 === today).map((r) => {
    const m = 명부찾기(r.회원번호);
    if (!m) 미상.push(r.회원번호);
    return { ...r, 이름: 이름표(r.회원번호, m), 기록시각: 기록시각맵.get(출석키(r)) || "" };
  });

  for (const r of 오늘결합) {
    if (r.상태 !== "결석") continue;
    const k = state.발송키(r);
    if (!st.처음본시각[k]) st.처음본시각[k] = r.기록시각 || now;
  }

  let 개입 = { 집합: new Set(), 요약: new Map() };
  let 개입오류 = null;
  try {
    const r = await 개입갱신(conf, st, 명부);
    개입 = { 집합: r.개입집합, 요약: 개입요약(r.누적, today) };
  } catch (e) {
    개입오류 = e.message;
    console.warn(`[동기화] 개입 기록을 받지 못했습니다: ${e.message}`);
  }

  const 후보 = 발송후보(conf, 오늘결합, 명부, st, 개입);

  /* ★ 2026-10-29 PM 결정 — 어제 결석인데 어제 자동 점검이 한 번도 돌지 않았다면(PC 꺼짐) 그 건을 '미발송'으로 남긴다.
     이월 발송은 하지 않는다(발송후보는 오늘 날짜만 올린다). 자동발송이 켜져 있을 때만 '대상'이었다고 본다. */
  if (conf.문자?.사용 && conf.문자?.자동발송?.사용 && !conf.문자?.자동발송?.로컬정지) {
    const 어제 = new Date(Date.parse(today + "T00:00:00Z") - 86400e3).toISOString().slice(0, 10);
    const 어제후보 = 누적.filter((r) => r.날짜 === 어제 && r.상태 === "결석" && !r.결석계 && String(r.수업ID || "").trim())
      .filter((r) => { const m = 명부찾기(r.회원번호); return m && !m.수신거부 && m.전화번호; })
      .filter((r) => !개입.집합.has(state.발송키(r)))
      .map((r) => ({ 날짜: r.날짜, 수업명: r.수업명, 수업ID: String(r.수업ID).trim(), 회원번호: r.회원번호, 이름: 이름표(r.회원번호, 명부찾기(r.회원번호)) }));
    미발송.마감(st, today);
    const n = 미발송.어제누락(st, 어제, 어제후보);
    if (n) console.warn(`[동기화] 어제 자동발송 점검이 돌지 않아 결석 ${n}건이 미발송입니다(자동으로 다시 보내지 않습니다).`);
  }
  await 쓰기(경로(conf, "문자_발송후보.csv"),
    ["날짜", "수업명", "이름", "회원번호", "전화번호있음", "이미보냄", "개입"],
    /* 형식이 틀려 비운 번호는 '아니오' 가 아니라 '번호오류' 로 적는다 — "번호가 없는 분" 과
       "번호를 잘못 적은 분" 은 담당자가 할 일이 다르다. 틀린 번호 자체는 이 파일에 싣지 않는다. */
    후보.map((c) => ({ 날짜: c.날짜, 수업명: c.수업명, 이름: c.이름, 회원번호: c.회원번호,
                       전화번호있음: c.전화번호 ? "예" : c.번호오류 ? "번호오류" : "아니오",
                       이미보냄: c.이미보냄 ? "예" : "",
                       개입: c.개입있음 ? (c.개입내용?.조치 || "있음") : "" })));

  const 명부경고 = [];
  if (명부.번호오류.length)
    명부경고.push(`번호오류 ${명부.번호오류.length}명(예: ${명부.번호오류[0].오류}) — 명부의 전화번호를 고쳐 주십시오`);
  if (명부보정.size) {
    const [서버, 명부쪽] = [...명부보정][0];
    명부경고.push(`명부 번호 형식 보정 ${명부보정.size}건(예: 서버 ${서버} ↔ 명부 ${명부쪽}) — 엑셀이 회원번호의 앞자리 0 을 지운 듯합니다. 회원번호 칸을 텍스트로 고쳐 주십시오`);
  }
  if (명부중복.size)
    명부경고.push(`명부 회원번호 중복 ${명부중복.size}건(예: ${[...명부중복][0]}) — 0 을 떼면 같은 번호가 명부에 둘 이상 있어 맞추지 않았습니다`);
  for (const 줄 of 명부경고) console.warn(`[동기화] ${줄}`);

  Object.assign(st, {
    /* 다음 동기화의 시작점. 서버 시각이다 — 이 PC 시계와 섞지 않는다. */
    커서: 새커서 || null,
    마지막동기화: 시작.toISOString(),
    건수: 오늘결합.length,
    후보수: 후보.length,
    미상: [...new Set(미상)],
    번호오류: 명부.번호오류,
    명부보정: [...명부보정].map(([서버, 명부쪽]) => ({ 서버: 서버, 명부: 명부쪽 })),
    명부중복: [...명부중복],
    명부경고,
  });
  await state.쓰기(conf, st);
  /* 하트비트의 rows 는 '이번에 실제로 받은 줄 수' 다 — 동기화가 도는지 보는 값이라
     화면의 오늘치 건수(위 st.건수)와 뜻이 다르다. */
  await 완료보고(conf, { 건수: 원본.length, 자동 });

  /* 화면과 임의 발송이 "이 사람에게 보내도 되는가"를 판단하려면 수신거부·번호 유무를 알아야 한다.
     전화번호 자체는 넘기지 않는다 — 화면에는 뒷자리만 보이면 된다. */
  const 명부요약 = Object.fromEntries([...명부].map(([no, m]) =>
    [no, { 이름: m.이름, 수신거부: m.수신거부, 번호있음: !!m.전화번호, 번호오류: m.번호오류 || null }]));

  const 명단맵 = new Map();
  for (const r of 누적) {
    const k = `${r.수업명}|${r.회원번호}`;
    if (명단맵.has(k)) continue;
    const m = 명부찾기(r.회원번호);
    명단맵.set(k, {
      수업명: r.수업명, 회원번호: r.회원번호,
      이름: m ? m.이름 : (r.이름 || 이름표(r.회원번호, m)),
      전화번호: m && !m.수신거부 ? (m.전화번호 || "") : "",
      수신거부: !!m?.수신거부,
      번호있음: !!m?.전화번호,
      번호오류: m?.번호오류 || null,
    });
  }
  const 명단 = [...명단맵.values()].sort(
    (a, b) => String(a.수업명).localeCompare(String(b.수업명), "ko") ||
              String(a.이름).localeCompare(String(b.이름), "ko"));

  /* 번호오류·명부보정·명부중복·명부경고 는 새 필드다 — 화면이 이 이름으로 담당자에게 알린다. */
  return { 마지막동기화: st.마지막동기화, 건수: st.건수, 후보수: st.후보수, 미상: st.미상,
           받은건수: 원본.length, 누적건수: 누적.length,
           /* 삭제대기수 는 새 필드다(S2) — 서버에서 사라져 담당자 확인을 기다리는 지난 날짜 줄 수.
              판정을 못 했으면(구 서버·오류·목록 과다) null — 대기 목록은 그대로 남아 있다. */
           삭제대기수: 스냅숏 ? Object.keys(st.삭제대기 || {}).length : null,
           /* 개입오류 는 새 필드다 — 화면이 "개입 기록을 받지 못했습니다" 를 그대로 보여 준다.
              null 이면 정상이다("받았는데 0건" 과 구별하려고 빈 문자열을 쓰지 않는다). */
           개입오류,
           후보, 결합: 오늘결합, 명단, 명부요약,
           번호오류: st.번호오류, 명부보정: st.명부보정, 명부중복: st.명부중복, 명부경고: st.명부경고 };
}

export function 발송후보(conf, 결합, 명부, st = { 보낸것: {}, 처음본시각: {} }, 개입 = {}) {
  const today = 오늘();
  const 집합 = 개입.집합 || new Set();
  const 요약 = 개입.요약 || new Map();
  return 결합
    .filter((r) => r.날짜 === today && r.상태 === "결석" && !r.결석계)
    .map((r) => {
      const m = 명부.get(r.회원번호) || {};
      const k = state.발송키(r);
      return {
        ...r,
        전화번호: m.수신거부 ? "" : (m.전화번호 || ""),
        번호오류: m.번호오류 || null,
        수신거부: !!m.수신거부,
        기준시각: r.기록시각 || st.처음본시각[k] || null,
        이미보냄: !!st.보낸것[k],
        개입있음: 집합.has(k),
        개입내용: 요약.get(k) || null,
      };
    })
    .filter((r) => !r.수신거부);
}

/** {기관}·{이름}·{수업} 을 채워 실제로 나갈 문장을 만든다. */
export function 문구만들기(conf, 후보, 틀) {
  return (틀 || conf.문자.기본문구)
    .replaceAll("{기관}", conf.기관.이름)
    .replaceAll("{이름}", 후보.이름)
    .replaceAll("{수업}", 후보.수업명);
}

/* ═══ 지난 날짜 삭제 — 담당자 확인 (2026-10-13 PM 결정) ═══════════════════════════════
   동기화가 올려 둔 삭제대기(.동기화상태.json)를 화면이 보여 주고, [삭제] 를 눌렀을 때만 여기서 지운다.
   호출측(web.mjs)이 단독실행 안에서 부른다 — 동기화와 같은 파일을 동시에 고치지 않는다. */

/** 대기 목록(화면용). 날짜·수업명·회원번호·이름 — 이 PC 안에서만 쓰인다. */
export async function 삭제대기목록(conf) {
  const st = await state.읽기(conf);
  return Object.entries(st.삭제대기 || {}).map(([키, v]) => ({ 키, ...v }))
    .sort((a, b) => 출석차례(a, b));
}

/**
 * [삭제] — 대기 목록의 줄을 출결_실명.csv 에서 지우고 처음본시각도 정리한다.
 * @param 키들 지울 대기 키 배열. 생략하면 대기 전체. 대기에 없는 키는 무시한다(대기를 거치지 않은 삭제는 없다).
 * @returns { 지운수, 남은대기 }
 */
export async function 지난삭제확정(conf, 키들) {
  const st = await state.읽기(conf);
  const 대기 = st.삭제대기 || {};
  const 고른 = new Set((Array.isArray(키들) ? 키들 : Object.keys(대기)).filter((k) => 대기[k]));
  if (!고른.size) return { 지운수: 0, 남은대기: Object.keys(대기).length };
  let 지운수 = 0;
  await 병합쓰기(경로(conf, "출결_실명.csv"), 출결열, [], 출석키, 출석차례, {
    보존: (r) => {
      const id = String(r.수업ID || "").trim();
      if (id && 고른.has(출결키(id, r.날짜, r.회원번호))) { 지운수++; return false; }
      return true;
    },
  });
  for (const k of 고른) {
    delete st.처음본시각[state.발송키(대기[k])];
    delete 대기[k];
  }
  st.삭제대기 = 대기;
  await state.쓰기(conf, st);
  return { 지운수, 남은대기: Object.keys(대기).length };
}

/** [나중에] — 아무것도 지우지 않는다. 화면이 같은 목록으로 다시 묻지 않도록 미룬 시각만 남긴다
    (그 뒤에 새로 올라온 줄이 있으면 화면이 다시 묻는다). */
export async function 지난삭제미루기(conf) {
  const st = await state.읽기(conf);
  st.삭제대기미룸 = new Date().toISOString();
  await state.쓰기(conf, st);
  return { 남은대기: Object.keys(st.삭제대기 || {}).length };
}
