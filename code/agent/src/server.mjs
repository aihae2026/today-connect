/* 서버(Cloudflare Workers)에서 가명 출결을 받아 온다.
   재시도·타임아웃은 got 에 맡긴다 — 지수 백오프와 재시도 가능한 상태코드 판정이 이미 들어 있다. */
import got from "got";

const client = (conf) => got.extend({
  prefixUrl: conf.기관.서버.replace(/\/+$/, ""),
  headers: { Authorization: "Bearer " + conf.기관.동기화키 },
  responseType: "json",
  timeout: { request: 20000 },
  retry: { limit: 3, methods: ["GET"], backoffLimit: 8000 },
});

/* ★ 2026-10-13 S4 — 이어받기는 서버가 주는 nextCursor(시각|id)로 한다. 예전처럼 next(시각)를
   since 로 되보내면, 같은 시각의 묶음이 페이지 경계에 걸렸을 때 경계 뒤쪽 줄을 영영 못 받았다.
   nextCursor 가 없는 구 서버면 예전 방식(since=next)으로 그대로 간다. 첫 요청은 언제나 since 다. */
async function 이어받기(conf, 경로, since, 이름) {
  const 모은것 = [];
  let q = since ? `?since=${encodeURIComponent(since)}` : "";
  for (let 회 = 0; 회 < 50; 회++) {          /* 무한 반복 방지 — 25만 줄이면 사람이 볼 문제다 */
    const body = await client(conf).get(`${경로}${q}`).json();
    if (!body.ok) throw new Error(body.error || `서버가 ${이름}을 주지 않았습니다.`);
    모은것.push(...(body.rows || []));
    if (!body.truncated) return 모은것;
    let 다음;
    if (body.nextCursor) 다음 = `?cursor=${encodeURIComponent(body.nextCursor)}`;
    else if (body.next) 다음 = `?since=${encodeURIComponent(body.next)}`;
    if (!다음 || 다음 === q) {
      console.warn(`[동기화] 같은 시각에 ${이름}이 너무 많아 일부만 받았습니다:`, body.next);
      return 모은것;
    }
    q = 다음;
  }
  console.warn(`[동기화] ${이름} 이어받기 50회를 넘겨 중단했습니다. 다음 동기화에서 이어집니다.`);
  return 모은것;
}

export async function 출결받기(conf, since) {
  return 이어받기(conf, "api/export/attendance", since, "출결");
}

export async function 개입받기(conf, since) {
  return 이어받기(conf, "api/export/interventions", since, "개입 기록");
}

/**
 * ★ 2026-10-13 S2 — 창(날짜) 안에 서버에 **지금 살아 있는** 출결 키. 지난 날짜에서 지운 출결을
 * 로컬 CSV 에서도 내리는 근거다(sync.mjs). 구 서버(라우트 없음 → 404)면 null 을 돌려준다 —
 * 그때는 예전처럼 오늘치만 판정한다. 그 밖의 실패는 던진다(호출측이 경고만 남기고 계속한다).
 * ★ 2026-10-13 검수 H1 — 판정 기준은 **수업ID** 다(수업명은 UNIQUE 가 아니다). 응답 모양이 기대와
 *   다르면(keys·classIds 가 배열이 아니거나 키에 수업ID 가 없으면) null — 판정을 건너뛴다.
 * @returns null | { from, to, truncated, 수업ID: Set, 키: Set<출결키(수업ID, 날짜, 회원번호)> }
 */
export async function 출결키받기(conf, from) {
  const q = from ? `?from=${encodeURIComponent(from)}` : "";
  const res = await client(conf).get(`api/export/attendance-keys${q}`, { throwHttpErrors: false, retry: { limit: 1 } });
  if (res.statusCode === 404) return null;
  const body = res.body && typeof res.body === "object" ? res.body : {};
  if (res.statusCode >= 400 || !body.ok) throw new Error(body.error || `HTTP ${res.statusCode}`);
  if (!Array.isArray(body.keys) || !Array.isArray(body.classIds)) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.from)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(body.to))) return null;
  const 키 = new Set();
  for (const k of body.keys) {
    if (!Array.isArray(k) || k.length < 4 || !k[3]) return null;   /* 수업ID 없는 키 — 구 판 응답 */
    키.add(출결키(k[3], k[0], k[2]));
  }
  return { from: body.from, to: body.to, truncated: !!body.truncated, 수업ID: new Set(body.classIds.map(String)), 키 };
}

/** 삭제 판정용 키. 회원번호는 앞자리 0 을 떼고 본다(엑셀이 0 을 지운 줄을 실수로 지우지 않게). */
export const 번호접기 = (no) => String(no ?? "").trim().replace(/^0+(?=.)/, "");
export const 출결키 = (수업ID, 날짜, 회원번호) => `${수업ID}\u001f${날짜}\u001f${번호접기(회원번호)}`;

export async function 정책받기(conf) {
  const body = await client(conf).get("api/export/sms-policy").json();
  if (!body.ok) throw new Error(body.error || "서버가 발송 규칙을 주지 않았습니다.");
  return body.정책 || {};
}

export async function 서버발송(conf, 대상) {
  let body;
  try {
    body = await client(conf).post("api/sms/send-auto", {
      json: { messages: 대상 },
      retry: { limit: 0 },
      throwHttpErrors: false,
    }).json();
  } catch (e) {
    throw new Error(`서버에 발송을 요청하지 못했습니다: ${e.message}`);
  }
  /* ★ 2026-10-29 R4 — 서버가 '발송확인불가'(SENS 결과를 알 수 없음, 예약 유지·재발송 안 함)를 주면
     실패로 던지지 않고 그 수를 돌려준다. PC 는 그 건을 '확인 불가'로 기억해 다시 묻지 않는다. */
  const 확인불가 = Number(body?.발송확인불가) || 0;
  if (!body.ok && 확인불가 > 0) {
    return { 보낸수: 0, 발송확인불가: 확인불가, 제외: Array.isArray(body.제외) ? body.제외 : [],
             requestId: body.requestId || "", 오류: body.error || "" };
  }
  if (!body.ok) throw new Error(body.error || "서버가 발송을 거절했습니다.");
  return { 보낸수: body.보낸수 || 0, 발송확인불가: 0, 제외: Array.isArray(body.제외) ? body.제외 : [], requestId: body.requestId || "" };
}

export async function 완료보고(conf, { 건수, 오류, 자동 }) {
  try {
    await client(conf).post("api/sync/heartbeat", {
      json: {
        at: new Date().toISOString(), rows: 건수, error: 오류 || null,
        ...(자동 ? { 자동발송: 자동 } : {}),
      },
      retry: { limit: 1 },
    });
  } catch (e) {
    console.warn("[동기화] 완료 보고 실패(무시하고 계속):", e.message);
  }
}

export async function 연결확인(conf) {
  const body = await client(conf).get("api/export/connection").json();
  if (!body.ok || !body.slug) throw new Error("기관 연결을 확인하지 못했습니다. 서버 업데이트 여부를 확인해 주세요.");
  return body;
}
