// ═══════════════════════════════════════════════════════════════════════════
// 봉투 암호 — 기관이 스스로 등록한 자격증명을 컨트롤 DB 에 넣을 때 쓴다.
//
//   그전까지 SENS 자격은 `wrangler secret` **하나뿐**이었다. 워커 전체가 한 벌의 발신 자격을
//   공유하는 구조라, 기관이 늘면 A기관 결석 안내가 B기관 발신번호로 나간다. 그것은 고칠 수
//   있는 버그가 아니라 구조의 결론이었다 — 자격이 기관마다 달라야 하면, 자격은 기관마다
//   따로 보관돼야 한다. 그래서 자격을 DB(컨트롤 DB institution_sms)로 옮겼다.
//
//   "DB 를 열어 본 사람이 그대로 문자를 보낼 수 있다는 경로를 아예 만들지 않기 위해서다."
//   그 우려는 지금도 옳다. 그래서 **평문으로 옮기지 않고** 이 파일이 봉투에 넣는다.
//   D1 을 덤프해도 나오는 것은 암호문뿐이고, 열쇠(SENS_KEK)는 워커 시크릿에만 있다.
//
//   secretKey 는 **매 발송마다 원문으로 HMAC 서명을 만들어야** 하므로 되살릴 수 있어야
//   한다. 그래서 해시가 아니라 가역 암호(AES-256-GCM)를 쓴다. 되살릴 수 있다는 것은
//   그만큼 약하다는 뜻이므로, 아래 두 가지로 좁혀 둔다:
//     ① 열쇠는 DB 밖(워커 시크릿)에 있다 — DB 유출만으로는 못 푼다
//     ② 암호문마다 **기관ID와 항목명을 AAD 로 묶는다**(아래 aadFor) — A기관 행의 암호문을
//        B기관 행에 복사해 넣어도 복호가 실패한다. GCM 의 인증 태그가 AAD 까지 포함해
//        계산되므로, 붙여넣기 한 글자만 어긋나도 그 자리에서 터진다.
//
//   프로젝트 원칙은 "실제로 어려운 부분은 검증된 오픈소스, 20줄짜리는 직접"이다(sens.mjs
//   머리말). AES-GCM 봉투는 crypto.subtle 이 **표준 API 로 직접 제공**하는 기능이라
//   가져다 쓸 라이브러리가 사실 없다 — jose 를 넣어도 결국 이 두 함수를 감싼 것을 쓴다.
//   새 의존성 없이 Workers 표준 API 로 끝나므로 여기서는 직접 쓴다.
//   (한때 검토한 JWE A256KW+A256GCM 은 **키를 여러 개 쓸 때** 값을 하는 형식이다. 우리는
//    워커 시크릿 하나로 감싸므로 그 층이 통째로 낭비다.)
// ═══════════════════════════════════════════════════════════════════════════

const VERSION = "v1";

/* base64url — 패딩과 +/ 를 뺀다. DB 문자열·JSON 에 그대로 들어가고 눈으로도 잘린 자리가 보인다. */
function toB64u(bytes) {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64u(s) {
  const b64 = String(s).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* ═══ 2026-09-11 — 봉투를 **열쇠 하나에 묶어 두지 않는다** ═════════════════════
   참여자 이름도 이 봉투에 넣기로 했다(PM 확정 · 처리방침 제5조의2). 그때 가장 쉬운
   길은 SENS_KEK 을 그대로 쓰는 것이었지만, 그러면 **열쇠 하나의 사고가 두 가지를
   함께 죽인다** — SENS 자격을 새로 발급받아 KEK 를 갈아야 하는 날, 그 순간 저장된
   이름 전부가 못 읽는 문자열이 된다. 두 값의 성격도 다르다:

     · SENS 자격 — 잃어도 담당자가 화면에서 **다시 등록**하면 끝난다
     · 참여자 이름 — 잃으면 기관 PC 의 명부를 **다시 올려야** 복구된다(가능하지만 사고다)

   그래서 열쇠 이름을 인자로 받게 고치고, 이름은 NAME_KEK 로 따로 감싼다. 아래
   sealSecret/openSecret 의 겉모습은 그대로 두었다 — sms.js 는 한 글자도 고치지 않는다.
   ═══════════════════════════════════════════════════════════════════════════ */

async function loadKek(env, kekVar) {
  const raw = String(env?.[kekVar] || "").trim();
  if (!raw) {
    return { ok: false, error: `서버에 암호화 열쇠(${kekVar})가 등록되지 않았습니다. 배포 담당자에게 알려 주십시오.` };
  }
  let bytes;
  try {
    bytes = fromB64u(raw);
  } catch {
    return { ok: false, error: `암호화 열쇠(${kekVar}) 형식이 올바르지 않습니다 — base64url 이어야 합니다.` };
  }
  if (bytes.length !== 32) {
    return {
      ok: false,
      error: `암호화 열쇠(${kekVar})는 32바이트여야 합니다(현재 ${bytes.length}바이트). docs/self-hosting.md 「3. 비밀값」을 참고하십시오.`,
    };
  }
  try {
    const key = await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    return { ok: true, key };
  } catch (e) {
    return { ok: false, error: `암호화 열쇠를 적재하지 못했습니다: ${e?.message || e}` };
  }
}

/**
 * 봉투 한 벌 = 열쇠 하나 + AAD 규칙 하나. 이 둘이 다르면 서로의 암호문을 절대 못 읽는다.
 *
 * @param kekVar  워커 시크릿 이름 (SENS_KEK · NAME_KEK)
 * @param aad     (a, b) => 문자열. 이 값이 GCM 인증 태그에 함께 들어가므로,
 *                다른 자리에서 만든 암호문을 옮겨 심으면 복호가 **그 자리에서** 실패한다.
 * @param label   오류 문구에 쓰는 이름("발송 자격" · "참여자 이름")
 * @param onFail  복호 실패 시 사람에게 보여 줄 문구
 */
export function makeBox({ kekVar, aad, label, onFail }) {
  const aadBytes = (a, b) => new TextEncoder().encode(aad(a, b));

  return {
    /** 열쇠가 쓸 수 있는 상태인지만 본다(값은 돌려주지 않는다). */
    async ready(env) {
      const k = await loadKek(env, kekVar);
      return k.ok ? { ok: true } : { ok: false, error: k.error };
    },

    async seal(env, plain, a, b) {
      const k = await loadKek(env, kekVar);
      if (!k.ok) return k;
      const iv = new Uint8Array(12);
      crypto.getRandomValues(iv);
      try {
        const ct = await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: aadBytes(a, b) },
          k.key,
          new TextEncoder().encode(String(plain)),
        );
        return { ok: true, sealed: `${VERSION}.${toB64u(iv)}.${toB64u(ct)}` };
      } catch (e) {
        return { ok: false, error: `${label}을 암호화하지 못했습니다: ${e?.message || e}` };
      }
    },

    async open(env, sealed, a, b) {
      const k = await loadKek(env, kekVar);
      if (!k.ok) return k;
      const parts = String(sealed || "").split(".");
      if (parts.length !== 3 || parts[0] !== VERSION) {
        console.error(`${label} 복호 실패 — 형식이 v1 이 아님(${a}, ${b})`);
        return { ok: false, error: onFail };
      }
      try {
        const pt = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: fromB64u(parts[1]), additionalData: aadBytes(a, b) },
          k.key,
          fromB64u(parts[2]),
        );
        return { ok: true, plain: new TextDecoder().decode(pt) };
      } catch (e) {
        /* 여기 오는 경우는 셋이다 — 열쇠가 바뀌었다 · 암호문이 손상됐다 · 다른 자리에서
           옮겨 심었다(AAD 불일치). 어느 쪽인지는 로그로만 구분한다. */
        console.error(`${label} 복호 실패(${a}, ${b}): ${e?.message || e}`);
        return { ok: false, error: onFail };
      }
    },
  };
}

/** 봉투가 씌워진 값인가. 전환기에 평문 행과 갈라내는 유일한 판정이다. */
export function isSealed(v) {
  return typeof v === "string" && v.startsWith(VERSION + ".") && v.split(".").length === 3;
}

/* ── SENS 발송 자격 (기존) ─────────────────────────────────────────────────── */

const smsBox = makeBox({
  kekVar: "SENS_KEK",
  aad: (instId, field) => `tc-sms:${Number(instId)}:${field}`,
  label: "발송 자격",
  onFail: "저장된 발송 자격을 읽을 수 없습니다. 관리 › 보안 › 문자 키에서 다시 등록해 주십시오.",
});

/** 열쇠가 쓸 수 있는 상태인지만 본다(값은 돌려주지 않는다). 자격 등록 화면이 먼저 부른다. */
export const kekReady = (env) => smsBox.ready(env);
export const sealSecret = (env, plain, instId, field) => smsBox.seal(env, plain, instId, field);
export const openSecret = (env, sealed, instId, field) => smsBox.open(env, sealed, instId, field);
