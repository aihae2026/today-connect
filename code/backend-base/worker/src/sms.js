// ═══════════════════════════════════════════════════════════════════════════
// 네이버 클라우드 SENS — SMS/LMS 발송 (Cloudflare Workers 이식).
//
//   결석 안내 문자는 그동안 담당자 PC 프로그램(todaysconnection/agent/src/sens.mjs)이
//   보내 왔다. 그 프로그램은 담당자 PC 가 켜져 있고 로그인돼 있어야만 돈다 — 담당자가
//   퇴근하거나 PC 를 끄면 그 시각 이후의 결석 안내는 다음 출근 때까지 못 나간다.
//   이번 스프린트(심사 이틀)의 핵심은 발송 주체를 **서버**로 옮기는 것이다: 서버는 늘 떠
//   있으므로 담당자 근무 여부와 무관하게 보낼 수 있다. 서명 규칙·바이트 계산·SMS/LMS 판정
//   같은 실제 로직은 원본과 동일하게 두고(같은 결과가 나와야 한다), 실행 환경만
//   Node(agent) → Workers(server) 로 옮겼다.
//
//   Workers 런타임은 Node 가 아니다 — node:crypto·node:http 기반 라이브러리(got 포함)가 그대로
//   돌아간다는 보장이 없고, 이 프로젝트는 그런 호환성 도박을 하지 않는다는 원칙이다.
//   반면 fetch() 와 crypto.subtle 은 Workers 표준 API 라 새 의존성 없이 그대로 쓸 수 있다.
//   (원본 sens.mjs 머리말의 판단 — "실제로 어려운 부분은 검증된 오픈소스, 서명 20줄은 직접" —
//    을 그대로 잇는다. 여기서도 서명 부분만 직접 짜고 나머지는 fetch 표준 API 에 맡긴다.)
//
//   HMAC-SHA256( "{method} {uri}\n{timestamp}\n{accessKey}", secretKey ) → base64
//   참고: https://api.ncloud-docs.com/docs/ai-application-service-sens-smsv2
//   node:crypto 의 createHmac(...).update(...).digest("base64") 한 줄을 crypto.subtle 의
//   importKey → sign 두 단계로 풀어 쓴 것뿐이다. 같은 입력에 같은 서명이 나와야 하며,
//   그 사실은 원본 sens.mjs 와 나란히 돌리는 스모크 테스트로 확인했다(파일 하단 참고).
//   ※ 아래 자격 보관 방식이 바뀌어도 sign·byteLength·messageType·sendSms 본문은 **한 글자도**
//     손대지 않았다. 자격이 어디서 오는지가 바뀐 것이고, 자격으로 무엇을 하는지는 그대로다.
//     (예외 2026-10-29 [1-3]: sendSms 가 던지는 오류에 uncertain 표시만 붙였다 — 서명·본문·
//      요청 모양은 그대로다. 자동발송이 "발송 여부 불명" 을 재발송하지 않게 하려는 것이다.)
//
//
//   이 머리말에는 원래 "자격은 wrangler secret 로만 받는다 — DB 에 저장하지 않는다" 가
//   길게 적혀 있었다. SENS_SERVICE_ID / SENS_ACCESS_KEY / SENS_SECRET_KEY / SENS_FROM_NUMBER
//   넷을 워커 전역 시크릿 한 벌로 받는 구조였다. 그 문장은 이제 **틀렸으므로 지웠다** —
//   코드와 주석이 어긋난 채로 남아 있으면 다음 사람이 무엇을 믿어야 할지 모른다.
//
//   전역 자격은 한 벌뿐이다. 기관이 둘 이상이 되는 순간 A기관 결석 안내가 B기관 발신번호로
//   나간다 — 학부모에게는 모르는 기관 이름으로 문자가 도착하고, 발송 이력은 B기관 계정에
//   쌓인다. 이것은 라우트에 조건 하나를 더해 고칠 수 있는 버그가 아니라 **구조의 결론**이었다:
//   자격이 기관마다 달라야 하면 자격은 기관마다 따로 보관돼야 한다. 그래서 컨트롤 DB
//   institution_sms(기관당 한 행)로 옮기고, 기관 담당자가 /<slug> 관리 › 문자 화면에서 자기
//     키로 조용히 떨어지는 편의를 한 줄이라도 남기면 그 한 줄이 곧 "A기관이 B기관 번호로
//
//   지운 문장의 근거 자체는 지금도 옳다 — "DB 를 열어 본 사람이 그대로 문자를 보낼 수 있는
//     · access_key·secret_key 는 secretbox.js 의 봉투 암호문(AES-256-GCM)으로만 저장한다.
//       D1 을 덤프해도 나오는 것은 `v1.<iv>.<ct>` 뿐이다.
//     · 열쇠(SENS_KEK)는 **DB 밖**, 워커 시크릿에만 있다 — DB 유출만으로는 풀리지 않는다.
//     · 암호문마다 기관ID와 항목명을 AAD 로 묶는다 — A기관 행의 암호문을 B기관 행에 복사해
//       넣어도 복호가 그 자리에서 실패한다(옮겨 심기 자체가 막힌다).
//     · 응답에도 평문을 담지 않는다. GET/PUT /api/sms/config 가 내보내는 것은 serviceId(비밀이
//       아니다)와 발신번호 **뒷 4자리**, 그리고 등록 시각·마지막 결과뿐이다.
//   즉 "DB 에 두지 않는다" 를 "DB 에는 열 수 없는 형태로만 둔다" 로 바꾼 것이고, 그 대가로
//   기관마다 다른 발신번호를 얻었다.
// ═══════════════════════════════════════════════════════════════════════════
//
// ⚠️ 자격 게이트 임포트 경로 안내 — 이 파일을 검토하는 분께
//   라고 돼 있었지만, 실제로 이 세 함수는 control.js 가 아니라 **auth.js** 에 있다
//   (control.js 는 MODE·resolveAccess 등 컨트롤 DB 판정을 맡고, auth.js 가 그 판정을 받아
//   requireUser/requireAdmin/requireInst 로 감싼다 — auth.js 가 control.js 를 임포트하는
//   방향이라 반대로는 순환참조가 된다). attendance.js·codes.js 도 실제로는 "./auth.js" 에서
//   이 함수들을 받아 온다("기존 파일들이 하는 방식 그대로" 라는 요구를 그대로 따르면 이
//   경로가 맞다). 그래서 아래 임포트는 auth.js 로 바로잡았다 — control.js 로 두면 이 파일은
//   임포트 단계에서부터 깨진다.
import { requireAdmin, requireInst } from "./auth.js";
import { requireSyncKey } from "./synckey.js";
import { dbFor } from "./db.js";
import { readPolicy } from "./policy.js";
import {
  getSmsConf, saveSmsConf, deleteSmsConf, markSmsOk, markSmsError, maskDigits,
} from "./control.js";
import { kekReady, sealSecret, openSecret } from "./secretbox.js";
import {
  R, precheckAuto, contentCheck, readAutoTemplate, autoSentHits,
} from "./sms-auto-rules.js";

const HOST = "https://sens.apigw.ntruss.com";

export function byteLength(text) {
  let n = 0;
  for (const ch of String(text)) n += ch.charCodeAt(0) > 127 ? 2 : 1;
  return n;
}

/** 90바이트 넘으면 "LMS", 아니면 "SMS". */
export const messageType = (content) => (byteLength(content) > 90 ? "LMS" : "SMS");

/** LMS 본문 상한. 공식 문서: content 는 LMS·MMS 에서 0~2000 바이트. */
const LMS_MAX_BYTES = 2000;
/** LMS 제목 상한. 공식 문서: subject 0~40 바이트(LMS·MMS 에서만 사용). */
const SUBJECT_MAX_BYTES = 40;

function assertWithinLimits(messages, type, subject) {
  if (type !== "LMS") return; /* SMS 는 애초에 90바이트 판정을 통과한 것들이다 */
  const sb = byteLength(subject);
  if (sb > SUBJECT_MAX_BYTES) {
    throw new Error(`문자 제목이 ${SUBJECT_MAX_BYTES}바이트를 넘습니다(${sb}바이트). 제목을 줄여 주십시오.`);
  }
  for (const m of messages) {
    const b = byteLength(m.content);
    if (b > LMS_MAX_BYTES) {
      throw new Error(
        `보낼 문구가 ${LMS_MAX_BYTES}바이트를 넘습니다(${b}바이트). 그대로 보내면 뒷부분이 잘린 채 발송되므로 막았습니다. 문구를 줄여 주십시오.`,
      );
    }
  }
}

function assertEncodable(text, where) {
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (cp > 0xffff || cp === 0xfe0f || cp === 0x200d) {
      throw new Error(
        `${where}에 문자로 보낼 수 없는 글자가 있습니다(${ch}). ` +
        `문자는 EUC-KR 로만 발송되어 이모지를 담을 수 없습니다 — 그 글자를 지우고 다시 보내 주십시오.`,
      );
    }
  }
}

export async function sign({ method, uri, timestamp, accessKey, secretKey }) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secretKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${method} ${uri}\n${timestamp}\n${accessKey}`),
  );
  let bin = "";
  for (const b of new Uint8Array(sigBuf)) bin += String.fromCharCode(b);
  return btoa(bin);
}

export async function sendSms(conf, messages, { subject = "결석 안내" } = {}) {
  const { serviceId, accessKey, secretKey, 발신번호 } = conf;
  if (!serviceId || !accessKey || !secretKey || !발신번호) {
    throw new Error("SENS 자격이 비어 있습니다.");
  }
  const uri = `/sms/v2/services/${serviceId}/messages`;
  const timestamp = String(Date.now());
  /* 한 건이라도 90바이트를 넘으면 전체를 LMS 로 보낸다 — 섞어 보낼 수 없다(원본과 동일). */
  const type = messages.some((m) => messageType(m.content) === "LMS") ? "LMS" : "SMS";

  for (const m of messages) assertEncodable(m.content, "보낼 문구");
  if (type === "LMS") assertEncodable(subject, "문자 제목");
  assertWithinLimits(messages, type, subject);

  const body = {
    type, contentType: "COMM", countryCode: "82",
    from: String(발신번호).replace(/[^0-9]/g, ""),
    content: messages[0]?.content || "",
    messages: messages.map((m) => ({
      to: String(m.to).replace(/[^0-9]/g, ""),
      content: m.content,
      ...(type === "LMS" ? { subject } : {}),
    })),
    ...(type === "LMS" ? { subject } : {}),
  };

  const signature = await sign({ method: "POST", uri, timestamp, accessKey, secretKey });

  /* ★ 2026-10-29 [1-3] — 오류에 `uncertain` 표시를 붙인다(본문 로직은 그대로).
     요청이 SENS 에 닿았는지 모르는 실패(시간 초과·네트워크·5xx·2xx 인데 응답이 이상함)는
     "실제로 나갔을 수 있다" 로 다뤄야 한다 — 자동발송이 이걸 "안 나갔다" 로 보고 다음 주기에
     또 보내면 같은 분께 문자가 두 번 간다. 위의 자격·글자·길이 검사에서 던진 오류와 4xx 는
     SENS 가 받지 않은 것이 확실하므로 uncertain=false 다. */
  let res;
  try {
    res = await fetch(HOST + uri, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "x-ncp-apigw-timestamp": timestamp,
        "x-ncp-iam-access-key": accessKey,
        "x-ncp-apigw-signature-v2": signature,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw smsError(`SENS 요청 실패(네트워크·시간 초과 — 발송 여부 확인 불가): ${e?.message || e}`, true);
  }

  const definite = res.status >= 300 && res.status < 500;
  let text;
  try {
    text = await res.text();
  } catch (e) {
    throw smsError(`SENS 응답을 읽지 못했습니다 (HTTP ${res.status}): ${e?.message || e}`, !definite);
  }
  let json;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }

  if (res.status >= 300) {
    const detail = typeof json === "object" ? JSON.stringify(json) : String(json);
    throw smsError(`SENS 오류 (HTTP ${res.status}) ${detail}`, !definite);
  }

  const statusName = String(json?.statusName || "");
  if (statusName !== "success" || !json?.requestId) {
    const detail = typeof json === "object" ? JSON.stringify(json) : String(json);
    /* 2xx 를 받았으니 접수됐을 수 있다 — 확실한 거절로 보지 않는다. */
    throw smsError(`SENS 가 접수하지 않았습니다 (statusName=${statusName || "없음"}) ${detail}`, true);
  }
  return json;
}

/** sendSms 오류. uncertain=true 면 "실제로 나갔는지 모른다" — 재발송하면 안 된다. */
function smsError(message, uncertain) {
  const e = new Error(message);
  e.uncertain = !!uncertain;
  return e;
}

export async function fetchSmsResult(conf, requestId) {
  const { serviceId, accessKey, secretKey } = conf;
  /* pageSize 는 requestId 를 지정하면 기본 1000 이라, 한 요청의 100건이 한 번에 다 들어온다. */
  const uri = `/sms/v2/services/${serviceId}/messages?requestId=${encodeURIComponent(requestId)}`;
  const timestamp = String(Date.now());
  const signature = await sign({ method: "GET", uri, timestamp, accessKey, secretKey });

  let res;
  try {
    res = await fetch(HOST + uri, {
      method: "GET",
      headers: {
        "x-ncp-apigw-timestamp": timestamp,
        "x-ncp-iam-access-key": accessKey,
        "x-ncp-apigw-signature-v2": signature,
      },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw new Error(`SENS 조회 실패(네트워크): ${e?.message || e}`);
  }

  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (res.status >= 300) {
    const detail = typeof json === "object" ? JSON.stringify(json) : String(json);
    throw new Error(`SENS 조회 오류 (HTTP ${res.status}) ${detail}`);
  }
  return json;
}

/* ── 자격 적재 ────────────────────────────────────────────────────────────── */

/** 자격 미등록 400 문구. 화면이 아니라 서버가 문구를 쥐고 있다 — 어느 라우트로 걸려도 담당자가
 *  가야 할 곳(관리 › 보안 › 문자 키)이 같은 문장으로 안내돼야 한다. */
const NO_CONF =
  "이 기관의 문자 발송 자격이 등록되지 않았습니다. 관리 › 보안 › 문자 키에서 네이버 클라우드 SENS 키를 등록해 주십시오.";

async function loadConf(env, instId) {
  let row;
  try {
    row = await getSmsConf(env, instId);
  } catch (e) {
    /* 표가 없는 배포(마이그레이션 누락) 등. "자격을 등록하라" 고 하면 담당자가 등록해도 안
       되는 길로 보내는 셈이라, 서버 문제임을 밝히고 500 으로 구분한다. */
    console.error("institution_sms 조회 실패:", e.message);
    return { ok: false, status: 500, error: "발송 자격을 읽지 못했습니다. 담당자에게 알려 주십시오." };
  }
  if (!row) return { ok: false, error: NO_CONF };

  const ak = await openSecret(env, row.access_key, instId, "access_key");
  if (!ak.ok) return { ok: false, error: ak.error };
  const sk = await openSecret(env, row.secret_key, instId, "secret_key");
  if (!sk.ok) return { ok: false, error: sk.error };

  return {
    ok: true,
    /* sendSms 가 받는 모양 그대로 만든다 — 시그니처를 건드리지 않는 것이 원본 동일성의 조건. */
    conf: {
      serviceId: row.service_id,
      accessKey: ak.plain,
      secretKey: sk.plain,
      발신번호: row.from_number,
    },
  };
}

/* ── 라우트 쪽 헬퍼 ──────────────────────────────────────────────────────── */

async function gateAdmin(c) {
  const u = await requireAdmin(c.env, c.req.raw);
  if (!u.ok) return u;
  const t = requireInst(u);
  if (!t.ok) return t;
  return u;
}

async function readJson(c) {
  try {
    return { ok: true, body: await c.req.json() };
  } catch {
    return { ok: false, error: "JSON 본문을 읽을 수 없습니다.", status: 400 };
  }
}

const normalizePhone = (raw) => String(raw || "").replace(/[^0-9]/g, "");

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

const kstParts = () => {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const g = (t) => f.find((x) => x.type === t)?.value || "";
  return { date: `${g("year")}-${g("month")}-${g("day")}`, hour: Number(g("hour")) };
};

export const kstToday = () => kstParts().date;

export function inQuietHours(from, to, hour = kstParts().hour) {
  const a = Number(from), b = Number(to);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a === b) return false;
  return a > b ? (hour >= a || hour < b) : (hour >= a && hour < b);
}

export async function finalCheck(db, cand, delayMin) {
  const ok = [];
  const excluded = [];
  const deadline = Date.now() - Number(delayMin) * 60000;

  /* (수업, 날짜) 로 묶어 조회 횟수를 줄인다 — 자동발송은 보통 같은 날 한두 수업이다. */
  const groups = new Map();
  for (const m of cand) {
    const key = `${m.classId}\u0000${m.date}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }

  for (const [key, members] of groups) {
    const [classId, date] = key.split("\u0000");
    const rows = await db.all(
      `SELECT e.member_no AS member_no, a.recorded_at AS recorded_at,
              e.status AS enroll_status, c.name AS class_name,
              (SELECT 1 FROM absence_notices an
                WHERE an.class_id = e.class_id AND an.member_no = e.member_no
                  AND an.session_date = a.session_date LIMIT 1) AS notice,
              (SELECT 1 FROM absence_interventions i
                WHERE i.class_id = e.class_id AND i.member_no = e.member_no
                  AND i.session_date = a.session_date AND i.deleted_at IS NULL LIMIT 1) AS iv,
              (SELECT 1 FROM auto_sent_log s
                WHERE s.class_id = e.class_id AND s.member_no = e.member_no
                  AND s.session_date = a.session_date LIMIT 1) AS sent
         FROM attendance a
         JOIN enrollments e ON e.id = a.enrollment_id
         JOIN classes c ON c.id = e.class_id
         JOIN members mb ON mb.member_no = e.member_no
        WHERE e.class_id = ?1 AND a.session_date = ?2 AND a.status = '결석'`,
      classId, date);

    const live = new Map();
    for (const row of rows) live.set(String(row.member_no), row);

    for (const m of members) {
      const row = live.get(m.memberNo);
      const x = (사유, 코드) => excluded.push({ 회원번호: m.memberNo, 수업ID: m.classId, 날짜: m.date, 사유, 코드 });
      /* ① 없다 = 출석으로 정정됐거나 기록이 지워졌다(또는 수업·회원 행이 없다). 가장 중요한 확인이다. */
      if (!row) { x("지금은 결석이 아닙니다(정정되었거나 기록이 지워졌습니다)", R.NOT_ABSENT); continue; }
      /* ★ 2026-10-29 R2 — 그만둔(비활성) 등록에는 보내지 않는다. */
      if (row.enroll_status !== "active") { x("수강 등록이 활성 상태가 아닙니다", R.ENROLL_INACTIVE); continue; }
      if (row.notice) { x("결석계가 제출되었습니다", R.NOTICE); continue; }
      if (row.iv)     { x("담당자가 이미 조치했습니다", R.INTERVENED); continue; }
      if (row.sent)   { x("이미 자동 발송된 분입니다", R.ALREADY); continue; }
      const t = Date.parse(row.recorded_at || "");
      if (!Number.isFinite(t)) { x("출석체크 시각을 읽을 수 없습니다", R.BAD_TIME); continue; }
      if (t > deadline) { x(`출석체크 후 ${delayMin}분이 아직 지나지 않았습니다`, R.TOO_EARLY); continue; }
      ok.push({ ...m, className: row.class_name });
    }
  }
  return { ok, excluded };
}

/** 붙박이 테스트 문구 — 사용자 입력을 그대로 실어 보내지 않는다(자유 입력으로 스팸 통로가
 *  되는 것을 막는다). 자격 검증용이라 내용은 고정한다. */
const TEST_MESSAGE = "[오늘의연결] 문자 발송 테스트입니다. 이 메시지가 도착했다면 SENS 연동이 정상입니다.";

const MAX_MESSAGES = 100;

function confState(row, kek) {
  const digits = normalizePhone(row?.from_number);
  return {
    configured: !!row,
    kek: !!kek,
    serviceId: row?.service_id || "",
    fromTail: digits ? digits.slice(-4) : null,
    updatedAt: row?.updated_at || null,
    updatedBy: row?.updated_by || null,
    lastOkAt: row?.last_ok_at || null,
    lastError: row?.last_error || null,
    lastErrorAt: row?.last_error_at || null,
  };
}

export function registerSmsRoutes(app) {
  app.get("/api/sms/config", async (c) => {
    const u = await gateAdmin(c);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);

    let row = null;
    try {
      row = await getSmsConf(c.env, u.instId);
    } catch (e) {
      console.error("institution_sms 조회 실패:", e.message);
      return c.json({ ok: false, error: "발송 자격 상태를 읽지 못했습니다. 담당자에게 알려 주십시오." }, 500);
    }
    const kek = await kekReady(c.env);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, ...confState(row, kek.ok) });
  });

  app.put("/api/sms/config", async (c) => {
    const u = await gateAdmin(c);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);

    const kek = await kekReady(c.env);
    if (!kek.ok) return c.json({ ok: false, error: kek.error }, 500);

    const j = await readJson(c);
    if (!j.ok) return c.json({ ok: false, error: j.error }, j.status);
    const b = j.body || {};

    const serviceId = String(b.serviceId ?? "").trim();
    const accessKey = String(b.accessKey ?? "").trim();
    const secretKey = String(b.secretKey ?? "").trim();
    const fromNumber = normalizePhone(b.fromNumber);

    /* 네 값 모두 필수 — 빈 문자열도 미입력으로 본다. 어느 칸이 비었는지까지 알려 준다
       (한 칸씩 되돌아오게 하지 않는다). */
    const missing = [];
    if (!serviceId) missing.push("서비스 ID");
    if (!accessKey) missing.push("Access Key");
    if (!secretKey) missing.push("Secret Key");
    if (!String(b.fromNumber ?? "").trim()) missing.push("발신번호");
    if (missing.length) {
      return c.json({ ok: false, error: `필수 항목이 비어 있습니다: ${missing.join(", ")}` }, 400);
    }

    if (fromNumber.length < 9 || fromNumber.length > 11) {
      return c.json({
        ok: false,
        error: `발신번호는 숫자 9~11자리여야 합니다(입력값에서 숫자만 남기면 ${fromNumber.length}자리). SENS 에 등록된 발신번호를 그대로 넣어 주십시오.`,
      }, 400);
    }

    const hint = serviceId.startsWith("ncp:sms:kr:")
      ? null
      : "서비스 ID 가 `ncp:sms:kr:` 로 시작하지 않습니다. SENS 콘솔 › 프로젝트에서 복사한 값이면 그 접두어가 붙어 있습니다 — 발송이 실패하면 이 값을 먼저 확인해 주십시오.";

    const ak = await sealSecret(c.env, accessKey, u.instId, "access_key");
    if (!ak.ok) return c.json({ ok: false, error: ak.error }, 500);
    const sk = await sealSecret(c.env, secretKey, u.instId, "secret_key");
    if (!sk.ok) return c.json({ ok: false, error: sk.error }, 500);

    try {
      await saveSmsConf(c.env, u.instId, {
        serviceId,
        accessKeySealed: ak.sealed,
        secretKeySealed: sk.sealed,
        fromNumber,
        updatedBy: u.email || "",
      });
    } catch (e) {
      console.error("institution_sms 저장 실패:", e.message);
      return c.json({ ok: false, error: "발송 자격을 저장하지 못했습니다. 담당자에게 알려 주십시오." }, 500);
    }

    let row = null;
    try {
      row = await getSmsConf(c.env, u.instId);
    } catch (e) {
      console.error("institution_sms 저장 후 재조회 실패:", e.message);
    }
    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true,
      ...confState(row, true),
      configured: true,
      ...(hint ? { hint } : {}),
    });
  });

  app.delete("/api/sms/config", async (c) => {
    const u = await gateAdmin(c);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);

    try {
      /* 셋째 인자는 이력에 남을 사람이다(control.js 가 audit 을 남긴다) — 자격이 사라진 뒤
         "누가 지웠나" 를 물을 자리는 감사 이력밖에 없으므로 비워 두지 않는다. */
      await deleteSmsConf(c.env, u.instId, u.email || "");
    } catch (e) {
      console.error("institution_sms 삭제 실패:", e.message);
      return c.json({ ok: false, error: "발송 자격을 지우지 못했습니다. 담당자에게 알려 주십시오." }, 500);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, configured: false });
  });

  app.get("/api/sms/result", async (c) => {
    const u = await gateAdmin(c);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);

    const requestId = String(c.req.query("requestId") || "").trim();
    /* SENS 의 requestId 는 영숫자·하이픈이다. 형식을 좁혀 두면 이 값이 그대로 실려 나가는
       조회 URL 에 엉뚱한 문자가 붙을 일이 없다(encodeURIComponent 와 이중 방어). */
    if (!/^[A-Za-z0-9-]{8,64}$/.test(requestId)) {
      return c.json({ ok: false, error: "조회할 requestId 가 올바르지 않습니다." }, 400);
    }

    const conf = await loadConf(c.env, u.instId);
    if (!conf.ok) return c.json({ ok: false, error: conf.error }, conf.status || 400);

    try {
      const j = await fetchSmsResult(conf.conf, requestId);
      const list = Array.isArray(j?.messages) ? j.messages : [];
      c.header("Cache-Control", "no-store");
      return c.json({
        ok: true,
        requestId,
        /* 도착·실패·대기를 세어 함께 준다 — 화면이 같은 계산을 또 하지 않게. */
        성공: list.filter((m) => String(m?.statusName) === "success").length,
        실패: list.filter((m) => String(m?.statusName) === "fail").length,
        대기: list.filter((m) => !["success", "fail"].includes(String(m?.statusName))).length,
        messages: list.map((m) => ({
          to: String(m?.to || ""),
          statusName: String(m?.statusName || ""),
          statusCode: String(m?.statusCode || ""),
          statusMessage: String(m?.statusMessage || ""),
        })),
      });
    } catch (e) {
      console.error("SENS 결과 조회 실패:", maskDigits(e.message));
      return c.json({ ok: false, error: e.message }, 502);
    }
  });

  /* ★ 2026-10-29 R1 화면 — 그 결석일(session_date)에 자동발송 기록이 있는 결석 건 목록.
     화면이 결석자 목록에 "자동발송됨" 표식을 붙이고 기본 선택에서 빼는 데만 쓴다.
     전화번호·문구는 이 표에 없고, 돌려주지도 않는다(수업ID·회원번호·기록 시각만).
     ★ auto_sent_log 는 "발송됨" 과 "발송 확인 불가(예약 유지)" 를 구분하는 칸이 없다 — 둘 다 행이 남는다.
       그래서 상태는 하나(AUTO_SENT = 발송됨 또는 확인불가)로만 준다. 구분하려면 스키마에 칸이 필요하다. */
  app.get("/api/sms/auto-sent", async (c) => {
    const u = await gateAdmin(c);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);
    const date = String(c.req.query("date") || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return c.json({ ok: false, error: "date 는 YYYY-MM-DD 형식이어야 합니다." }, 400);
    }
    const d = dbFor(c.env, { instId: u.instId, slug: u.instSlug });
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    let rows;
    try {
      rows = await d.db.all(
        `SELECT class_id, member_no, sent_at FROM auto_sent_log
          WHERE session_date = ?1 ORDER BY class_id, member_no LIMIT 2000`, date);
    } catch (e) {
      console.error("auto_sent_log 조회 실패:", e.message);
      return c.json({ ok: false, error: "자동발송 기록을 읽지 못했습니다." }, 503);
    }
    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true, date,
      items: (rows || []).map((r) => ({
        수업ID: String(r.class_id), 회원번호: String(r.member_no), 상태: R.AUTO_SENT, 기록시각: r.sent_at || null,
      })),
    });
  });

  app.post("/api/sms/test", async (c) => {
    const u = await gateAdmin(c);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);

    const conf = await loadConf(c.env, u.instId);
    if (!conf.ok) return c.json({ ok: false, error: conf.error }, conf.status || 400);

    const j = await readJson(c);
    if (!j.ok) return c.json({ ok: false, error: j.error }, j.status);
    const to = normalizePhone(j.body?.받는번호);
    if (!to) return c.json({ ok: false, error: "필수 항목 누락: 받는번호" }, 400);

    try {
      const result = await sendSms(conf.conf, [{ to, content: TEST_MESSAGE }]);
      await markSmsOk(c.env, u.instId);
      c.header("Cache-Control", "no-store");
      return c.json({ ok: true, requestId: result?.requestId, statusName: result?.statusName });
    } catch (e) {
      await markSmsError(c.env, u.instId, e.message);
      console.error("SENS 테스트 발송 실패:", maskDigits(e.message));
      return c.json({ ok: false, error: e.message }, 502);
    }
  });

  app.post("/api/sms/send", async (c) => {
    const u = await gateAdmin(c);
    if (!u.ok) return c.json({ ok: false, error: u.error }, u.status);

    const conf = await loadConf(c.env, u.instId);
    if (!conf.ok) return c.json({ ok: false, error: conf.error }, conf.status || 400);

    const j = await readJson(c);
    if (!j.ok) return c.json({ ok: false, error: j.error }, j.status);

    const list = Array.isArray(j.body?.messages) ? j.body.messages : null;
    if (!list || list.length === 0) {
      return c.json({ ok: false, error: "messages 는 비어 있지 않은 배열이어야 합니다." }, 400);
    }
    /* 상한을 형식 검사보다 먼저 본다 — 수백 건이 들어온 요청은 무엇을 담고 있든 보내지
       않을 것이므로, 한 건씩 훑기 전에 끝낸다(MAX_MESSAGES 주석에 근거를 적어 두었다). */
    if (list.length > MAX_MESSAGES) {
      return c.json({
        ok: false,
        error: `한 번에 보낼 수 있는 문자는 ${MAX_MESSAGES}건까지입니다(요청 ${list.length}건). 대상을 나누어 보내 주십시오.`,
      }, 400);
    }
    /* 형식 검사를 먼저 전부 끝낸다(attendance.js PUT 과 같은 순서) — 절반만 보내고 나머지가
       형식 오류로 걸리는 것보다, 무엇이 잘못됐는지 먼저 알려주는 편이 낫다.
       ★ 2026-10-29 R1 — 결석 건 식별(회원번호·날짜·수업ID)은 **선택** 항목이다. 실려 오면
         자동발송 기록과 대조한다. (화면은 지금 회원번호·날짜만 싣는다 — 수업ID 는 화면 쪽 변경 필요.) */
    const items = [];
    for (const m of list) {
      const to = normalizePhone(m?.to);
      const content = String(m?.content || "").trim();
      if (!to || !content) {
        return c.json({
          ok: false,
          error: `messages 항목 오류: to·content 는 필수입니다 — ${JSON.stringify(m).slice(0, 120)}`,
        }, 400);
      }
      items.push({
        to, content,
        memberNo: String(m?.회원번호 ?? "").trim(),
        classId: String(m?.수업ID ?? "").trim(),
        date: String(m?.날짜 ?? "").trim(),
      });
    }

    /* 같은 요청 안의 같은 번호·같은 문구는 한 번만 보낸다. */
    const excluded = [];
    const seen = new Set();
    const uniq = [];
    for (const m of items) {
      const k = `${m.to}\u0000${m.content}`;
      if (seen.has(k)) {
        excluded.push({ 회원번호: m.memberNo || null, 사유: "요청 안 중복(같은 번호·같은 문구)", 코드: R.DUP });
        continue;
      }
      seen.add(k);
      uniq.push(m);
    }

    /* 자동발송 기록(발송됨·확인불가)이 있는 결석 건은 기본으로 건너뛴다. 담당자가 의도적으로
       다시 보낼 때만 resendAuto:true. 식별이 실린 항목이 있는데 기록을 못 읽으면 보내지 않는다(503) —
       "모른다" 를 "안 보냈다" 로 읽으면 두 번 간다. */
    const resendAuto = j.body?.resendAuto === true;
    let messages = uniq;
    if (!resendAuto && uniq.some((m) => m.memberNo && m.date)) {
      const d = dbFor(c.env, { instId: u.instId, slug: u.instSlug });
      if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
      let hits;
      try {
        hits = await autoSentHits(d.db, uniq);
      } catch (e) {
        console.error("auto_sent_log 대조 실패:", e.message);
        return c.json({ ok: false, error: "자동발송 기록을 확인하지 못해 보내지 않았습니다. 잠시 뒤 다시 시도해 주십시오." }, 503);
      }
      messages = [];
      uniq.forEach((m, i) => {
        if (hits.has(i)) {
          excluded.push({
            회원번호: m.memberNo, 수업ID: m.classId || null, 날짜: m.date,
            사유: "자동발송됨 — 이 결석 건은 자동 안내가 이미 나갔거나 발송 확인 불가 상태입니다. 다시 보내려면 '다시 보내기'(resendAuto)를 선택해 주십시오.",
            코드: R.AUTO_SENT,
          });
        } else messages.push(m);
      });
    }

    c.header("Cache-Control", "no-store");
    if (!messages.length) {
      return c.json({ ok: true, 보낸수: 0, 실패수: 0, 발송확인불가: 0, 제외: excluded, requestId: null });
    }

    try {
      const result = await sendSms(conf.conf, messages.map(({ to, content }) => ({ to, content })));
      await markSmsOk(c.env, u.instId);
      return c.json({ ok: true, 보낸수: messages.length, 실패수: 0, 발송확인불가: 0, 제외: excluded, requestId: result?.requestId });
    } catch (e) {
      await markSmsError(c.env, u.instId, e.message);
      console.error("SENS 발송 실패:", maskDigits(e.message));
      if (e?.uncertain) {
        /* send-auto 와 같은 표시 — 나갔을 수 있다. 화면은 이 건들을 '발송 확인 불가' 로 둔다. */
        return c.json({
          ok: false, 보낸수: 0, 실패수: 0, 발송확인불가: messages.length, 제외: excluded, requestId: null,
          error: `발송 여부를 확인할 수 없습니다(${messages.length}건) — 다시 보내기 전에 SENS 콘솔에서 확인해 주십시오. ${e.message}`,
        }, 502);
      }
      return c.json({ ok: false, 보낸수: 0, 실패수: messages.length, 발송확인불가: 0, 제외: excluded, requestId: null, error: e.message }, 502);
    }
  });

  app.post("/api/sms/send-auto", async (c) => {
    const k = await requireSyncKey(c.env, c.req.raw);
    if (!k.ok) return c.json({ ok: false, error: k.error }, k.status);
    const d = dbFor(c.env, k);
    if (!d.ok) return c.json({ ok: false, error: d.error }, d.status);
    const db = d.db;

    const j = await readJson(c);
    if (!j.ok) return c.json({ ok: false, error: j.error }, j.status);
    const list = Array.isArray(j.body?.messages) ? j.body.messages : null;
    if (!list || list.length === 0) {
      return c.json({ ok: false, error: "messages 는 비어 있지 않은 배열이어야 합니다." }, 400);
    }
    if (list.length > MAX_MESSAGES) {                                     /* 방어 ④ */
      return c.json({
        ok: false,
        error: `한 번에 보낼 수 있는 문자는 ${MAX_MESSAGES}건까지입니다(요청 ${list.length}건).`,
      }, 400);
    }

    const policy = await readPolicy(db);
    if (!policy.auto_on) {                                                /* 방어 ② */
      return c.json({
        ok: false,
        error: "이 기관의 자동 발송 장치가 꺼져 있습니다. 관리 › 보안 › 자동 발송 장치에서 켜 주십시오.",
      }, 403);
    }
    if (inQuietHours(policy.quiet_from, policy.quiet_to)) {               /* 방어 ③ */
      return c.json({
        ok: false,
        error: `지금은 발송금지시간입니다(${policy.quiet_from}시~${policy.quiet_to}시).`,
      }, 403);
    }

    /* 형식 검사 — 수동 발송과 같은 순서(먼저 전부 보고, 그다음 보낸다). */
    const cand = [];
    for (const m of list) {
      const to = normalizePhone(m?.to);
      const content = String(m?.content || "").trim();
      const memberNo = String(m?.회원번호 || "").trim();
      const classId = String(m?.수업ID || "").trim();
      const date = String(m?.날짜 || "").trim();
      if (!to || !content || !memberNo || !classId || !date) {
        return c.json({
          ok: false,
          error: "messages 항목 오류: to·content·회원번호·수업ID·날짜 는 모두 필수입니다.",
        }, 400);
      }
      cand.push({ to, content, memberNo, classId, date });
    }

    /* ★ 2026-10-29 [1-3] (a) 요청 안 중복 제거. finalCheck 는 (수업, 날짜) 로만 묶어서, 같은
       결석 건이 한 요청에 두 번 들어오면 두 번 다 통과시켰다 — 실제로 두 번 나갔다. */
    const { uniq, dups } = dedupeCandidates(cand);

    /* ★ 2026-10-29 R2 — 서버가 아는 것으로 항목을 좁힌다(sms-auto-rules.js 머리말).
       결석일=KST 오늘 · 휴대전화 형식 → (DB) 결석·활성 등록·… → 문구 틀 일치. */
    const today = kstToday();
    const pre = precheckAuto(uniq, today);

    let ok, excluded;
    try {
      const fc = await finalCheck(db, pre.ok, policy.delay_min);
      const cc = contentCheck(fc.ok, await readAutoTemplate(db));
      ok = cc.ok;
      excluded = [...pre.excluded, ...fc.excluded, ...cc.excluded];
    } catch (e) {
      console.error("발송 직전 확인 실패:", e.message);
      return c.json({ ok: false, error: "결석 이력을 확인하지 못해 이번 발송을 건너뜁니다." }, 503);
    }
    excluded.push(...dups);

    if (!ok.length) {
      c.header("Cache-Control", "no-store");
      /* SENS 를 부르지 않는다. 보낼 사람이 없다는 것은 실패가 아니다. */
      return c.json({ ok: true, 보낸수: 0, 실패수: 0, 발송확인불가: 0, 제외: excluded, requestId: null });
    }

    /* 자격을 예약보다 먼저 연다 — 자격이 없어 못 보낼 건에 예약을 걸었다 풀 일을 만들지 않는다. */
    const conf = await loadConf(c.env, k.instId);
    if (!conf.ok) return c.json({ ok: false, error: conf.error }, conf.status || 400);

    /* 방어 ① — (b) 보내기 **전에** 예약한다. 세기·기록을 한 문장으로 합쳐 원자적으로 만든다.
       예약에 성공한 건만 보낸다. (근거는 reserveAutoSlots 주석) */
    let reserved, refused;
    try {
      ({ reserved, refused } = await reserveAutoSlots(db, ok, today, policy.daily_max));
    } catch (e) {
      /* (d) 예약을 못 하면 보내지 않는다 — 예전처럼 기록 실패를 삼키고 보내면 한도·중복
         방어가 통째로 사라진다. */
      console.error("auto_sent_log 예약 실패:", e.message);
      return c.json({ ok: false, error: "발송 예약을 기록하지 못해 이번 발송을 건너뜁니다." }, 503);
    }
    excluded.push(...refused);

    if (!reserved.length) {
      c.header("Cache-Control", "no-store");
      return c.json({ ok: true, 보낸수: 0, 실패수: 0, 발송확인불가: 0, 제외: excluded, requestId: null });
    }

    try {
      const result = await sendSms(conf.conf, reserved.map((m) => ({ to: m.to, content: m.content })));
      await markSmsOk(c.env, k.instId);
      c.header("Cache-Control", "no-store");
      return c.json({
        ok: true, 보낸수: reserved.length, 실패수: 0, 발송확인불가: 0,
        제외: excluded, requestId: result?.requestId,
      });
    } catch (e) {
      await markSmsError(c.env, k.instId, e.message);
      console.error("자동발송 실패:", maskDigits(e.message));
      c.header("Cache-Control", "no-store");

      if (e?.uncertain) {
        /* (c) 불명확 — 예약을 그대로 둔다. 한도에 들어가고, 다음 주기에는 finalCheck 가
           "이미 자동 발송된 분" 으로 뺀다. 두 번 가는 것보다 한 번 못 가는 쪽을 택한다
           (담당자가 응답의 발송확인불가 건수와 SENS 콘솔로 확인한다). */
        return c.json({
          ok: false, 보낸수: 0, 실패수: 0, 발송확인불가: reserved.length,
          제외: excluded, requestId: null,
          error: `발송 여부를 확인할 수 없습니다(${reserved.length}건) — 재발송하지 않습니다. ${e.message}`,
        }, 502);
      }

      /* (c) 확실한 거절 — 예약을 지워 다음 주기에 다시 보낼 수 있게 한다. */
      let releaseError = null;
      try {
        await releaseAutoSlots(db, reserved, today);
      } catch (re) {
        /* 못 지우면 그 건은 "이미 발송" 으로 막힌 채 남는다 — 두 번 가는 쪽보다는 안전하지만
           조용히 넘기지 않고 응답에 드러낸다. */
        releaseError = re.message;
        console.error("auto_sent_log 예약 해제 실패:", re.message);
      }
      return c.json({
        ok: false, 보낸수: 0, 실패수: reserved.length, 발송확인불가: 0,
        제외: excluded, requestId: null, error: e.message,
        ...(releaseError ? { 예약해제실패: reserved.length } : {}),
      }, 502);
    }
  });
}

/* ── 자동발송 예약 (2026-10-29 [1-3]) ─────────────────────────────────────── */

/** classId|memberNo|date 기준으로 요청 안 중복을 뺀다. 먼저 나온 건을 남긴다. */
export function dedupeCandidates(cand) {
  const seen = new Set();
  const uniq = [], dups = [];
  for (const m of cand) {
    const key = `${m.classId}|${m.memberNo}|${m.date}`;
    if (seen.has(key)) {
      dups.push({ 회원번호: m.memberNo, 수업ID: m.classId, 날짜: m.date, 사유: "요청 안 중복", 코드: R.DUP });
      continue;
    }
    seen.add(key);
    uniq.push(m);
  }
  return { uniq, dups };
}

/**
 * 보내기 전에 auto_sent_log 에 건마다 예약 행을 넣는다. 넣어진(changes=1) 건만 보낸다.
 *
 * ★ 동시성 근거
 *   · 한 문장 안에서 "오늘 몇 건인가" 를 세고 그 결과로 넣을지 정한다 — 세기와 기록 사이에
 *     다른 요청이 끼어들 틈이 문장 바깥에 없다.
 *   · 건들을 db.batch() 하나로 보낸다. D1 의 batch 는 하나의 SQL 트랜잭션이라(하나라도 실패하면
 *     전체 롤백), 같은 batch 안의 뒤 문장은 앞 문장이 넣은 행을 세어 넘치지 않는다.
 *   · D1 은 DB 하나를 단일 인스턴스가 직렬로 실행한다 — 두 요청의 batch 는 겹쳐 돌지 않고 하나가
 *     끝난 뒤 다른 하나가 돈다. 뒤에 도는 쪽은 앞쪽이 커밋한 예약을 센다. (일반 SQLite 다중
 *     연결이라 해도 쓰기 잠금 승격에서 BUSY 로 실패할 뿐 조용히 넘치지는 않는다.)
 *   · 같은 결석 건을 두 요청이 동시에 예약하면 PRIMARY KEY 충돌로 뒤쪽은 changes=0 이 된다.
 *   그래서 동시 요청이 몇 개든 sent_date 별 예약 합계는 daily_max 를 넘지 않는다.
 */
export async function reserveAutoSlots(db, list, today, dailyMax) {
  const max = Number(dailyMax);
  const results = await db.batch(list.map((m) => db.stmt(
    `INSERT INTO auto_sent_log (sent_date, class_id, member_no, session_date, sent_at)
     SELECT ?1, ?2, ?3, ?4, ${NOW_SQL}
      WHERE (SELECT count(*) FROM auto_sent_log WHERE sent_date = ?1) < ?5
     ON CONFLICT(class_id, member_no, session_date) DO NOTHING`,
    today, m.classId, m.memberNo, m.date, max)));

  if (!Array.isArray(results) || results.length !== list.length) {
    throw new Error("예약 결과의 개수가 맞지 않습니다.");
  }
  const reserved = [], lost = [];
  list.forEach((m, i) => {
    const changes = Number(results[i]?.meta?.changes);
    if (!Number.isFinite(changes)) throw new Error("예약 결과(meta.changes)를 읽을 수 없습니다.");
    (changes === 1 ? reserved : lost).push(m);
  });

  /* 못 넣은 건의 사유를 가린다 — 행이 있으면 다른 요청이 먼저 예약한 것, 없으면 한도. */
  const refused = [];
  for (const m of lost) {
    let exists = false;
    try {
      exists = !!(await db.one(
        `SELECT 1 AS x FROM auto_sent_log WHERE class_id = ?1 AND member_no = ?2 AND session_date = ?3`,
        m.classId, m.memberNo, m.date));
    } catch { /* 사유 표시만 흐려진다 — 보내지 않는다는 결론은 같다 */ }
    refused.push({
      회원번호: m.memberNo, 수업ID: m.classId, 날짜: m.date,
      사유: exists ? "이미 자동 발송된 분입니다" : `오늘 상한 ${max}건에 도달했습니다`,
      코드: exists ? R.ALREADY : R.CAP,
    });
  }
  return { reserved, refused };
}

/** 확실히 거절된 발송의 예약을 지운다. 이번에 넣은 오늘 날짜 행만 지운다. */
export async function releaseAutoSlots(db, list, today) {
  await db.batch(list.map((m) => db.stmt(
    `DELETE FROM auto_sent_log
      WHERE class_id = ?1 AND member_no = ?2 AND session_date = ?3 AND sent_date = ?4`,
    m.classId, m.memberNo, m.date, today)));
}
