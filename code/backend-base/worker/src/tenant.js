// ═══════════════════════════════════════════════════════════════════════════
// 주소(슬러그) → 기관. **로그인 없이 열리는 라우트만** 이 파일을 쓴다.
//
// 주소로 갈린다." 교실 태블릿의 강사는 로그인하지 않으므로, 오늘의 수업 카드와 강사 코드
// 진입은 주소 말고는 기관을 알 방법이 없다.
//
//
//     URL 슬러그는 **자격증명이 하나도 없을 때만** 기관을 정한다.
//     자격증명(SSO 토큰·강사 출입증·동기화 키)이 있으면 기관은 **언제나 자격증명에서** 나오고
//     URL 은 쳐다보지도 않는다.
//
//   신뢰하는 코드가 한 줄도 없으면 그 공격 자체가 성립하지 않는다. 그래서 auth.js 를 거치는
//   라우트는 슬러그를 아예 받지 않고(경로에도 없다), 이 파일은 공개 라우트 세 곳만 부른다.
//
//   **DB 에 저장된 슬러그**(inst.slug)이지 요청에서 온 문자열이 아니다.
//   확인되지 않은 문자열로 바인딩을 고르게 두면 값만 바꿔 가며 기관을 훑을 수 있다.
//   (db.js 도 형식을 한 번 더 보지만, 방어는 여기가 먼저다.)
// ═══════════════════════════════════════════════════════════════════════════
import { getInstitutionBySlug, validateSlug, normalizeTextSize, normalizeAppRatio } from "./control.js";
import { ipGate } from "./iplock.js";

/* 없는 주소와 형식이 틀린 주소와 아직 준비 중인 기관을 **한 문구로** 합친다.
   "형식은 맞는데 없는 주소" 라고 알려 주면 그것 자체가 기관 목록을 훑는 힌트가 된다. */
const NOT_FOUND = { ok: false, status: 404, error: "등록되지 않은 주소입니다." };

/**
 * @param opts.gate  요청(Request). 주면 접속 IP 고정을 **인증 전에** 건다(2026-10-14) — 공개 수업 목록·강사 코드 세션.
 *                   기관 머리글(/institution · /logo)은 주지 않는다: 관리자가 밖에서 로그인 화면을 열 수 있어야 한다.
 */
export async function tenantFromSlug(env, raw, { gate = null } = {}) {
  const v = validateSlug(raw);
  if (!v.ok) return NOT_FOUND;              /* 형식 오류도 "없는 주소" 와 같은 답을 준다 */

  let inst;
  try {
    inst = await getInstitutionBySlug(env, v.slug);
  } catch (e) {
    console.error("기관 주소 조회 실패:", e.message);
    return { ok: false, status: 503, error: "기관 정보를 읽지 못했습니다. 잠시 뒤 다시 시도해 주세요." };
  }
  if (!inst) return NOT_FOUND;

  if (inst.status === "suspended") {
    return { ok: false, status: 403, error: "사용이 중지된 기관입니다." };
  }
  if (inst.status !== "active" || !inst.name) return NOT_FOUND;

  if (gate) {
    const blocked = await ipGate(env, gate, { row: inst, kind: "public", actor: "공개경로", target: inst.domain });
    if (blocked) return blocked;
  }

  return { ok: true, instId: Number(inst.id), slug: String(inst.slug || "").toLowerCase(), inst };
}

/**
 * 로그인 **전** 화면에 내보내는 기관 모양. 인증이 하나도 없는 사람이 보는 응답이므로
 * 여기 실리는 것은 전부 "아무나 봐도 되는 값" 이어야 한다.
 *
 * ★ 이 함수가 좁은 것은 우연이 아니라 의도다. control.js 의 publicInstitution(로그인 뒤)과
 *   견주면 domain · status · id · registered_by · named_by · entra_tenant_id · row_version 이
 *   전부 빠져 있다. 그것들은 **기관 운영·식별 정보**다 — 도메인과 테넌트ID 는 그 기관의
 *   메일 체계와 Microsoft 조직을 알려 주고, status 는 "지금 중지된 기관" 을 밖에서 세게 한다.
 *   주소만 바꿔 가며 훑는 사람에게 기관 목록을 넘겨주는 셈이 되므로 여기서는 내보내지 않는다.
 *   **필드를 더할 때는 매번 그 기준을 다시 통과해야 한다.**
 *
 * ★ 2026-09-16 · 2026-09-17 — 그 기준을 통과한 것이 **화면 설정 둘뿐**이다(textSize · appRatio).
 *   둘은 근거가 글자 그대로 같아서 아래 세 줄을 함께 읽으면 된다. appRatio 는 "이 기관 화면이
 *   노트처럼 세로로 긴가, 화면 폭에 맞추는가" 라는 값이고, 로그인 전 공개 표지·코드 게이트가
 *   **바로 그 폭으로 떠야** 하므로 로그인 뒤에만 걸리면 로그인 순간 화면이 한 번 덜컥 좁아진다.
 *   (그 값 역시 화면을 연 사람이 이미 눈으로 보고 있고, 네 값 중 하나라 기관을 식별하지 못한다.)
 *
 * ★ 2026-09-16 — 처음 그 기준을 통과한 것이 textSize 였다. 더한 근거:
 *   ① **감출 수 있는 값이 아니다.** /<slug> 를 연 사람은 그 기관 화면의 글자 크기를 눈으로
 *      이미 본다. 응답에서 뺀다고 가려지는 값이 아니라, 화면이 그 값을 쓰지 못할 뿐이다.
 *   ② **기관에 관한 정보가 아니라 화면 표시 설정이다.** 참여자·직원·연락처·규모·운영 상태를
 *      한 톨도 알려 주지 않는다(D31 과 무관하다). 세 값 중 하나라, 기관을 식별하거나
 *      다른 기관과 구별하는 데에도 쓸 수 없다.
 *   ③ **빼면 기능이 가장 필요한 자리에 안 닿는다.** 큰글씨를 코드 게이트까지 넓힌 이유가
 *      "68세 강사가 먼저 막히는 곳이 코드 입력 화면" 이었다. 기관 기본값이 로그인 뒤에만
 *      걸리면 새 태블릿의 게이트는 보통으로 뜨고, 강사가 그 작은 글씨로 코드를 넣어
 *      로그인에 성공해야 비로소 커진다 — 순서가 거꾸로다.
 *   그래서 **이것 하나만** 더한다. 위의 빠진 필드들은 그대로 둔다.
 *
 * ★ 이행 전 컨트롤 DB(text_size·app_ratio 칸이 없음)에서도 던지지 않는다. inst 는 tenantFromSlug 가
 *   getInstitutionBySlug 로 읽어 온 행이고, 그 함수가 이미 control.js 의 탐침을 타고
 *   withTextSizeDefault 로 'normal' 을 채워 둔다. 여기서 한 번 더 접는 것은 누가 이 함수에
 *   생행(raw row)을 넘겨도 undefined 가 새어 나가지 않게 하려는 이중 방어다.
 *   ⚠️ 이 경로가 던지면 `/api/public/:slug/classes` 가 통째로 죽고 **로그아웃 상태의 공개
 *     표지가 깨진다**(아침에 태블릿을 든 강사가 처음 보는 화면이다). attendance.js 의
 *     같은 자리 주석과 한 벌로 읽을 것.
 */
export function openInstitution(inst) {
  if (!inst) return null;
  return {
    slug: inst.slug || null,
    name: inst.name || null,
    hasLogo: !!inst.logo_mime,
    logoMime: inst.logo_mime || null,
    textSize: normalizeTextSize(inst.text_size),
    appRatio: normalizeAppRatio(inst.app_ratio),
  };
}

/* ═══ PC 원본 전환 — 기관의 data_mode 읽기 (2026-10-13 · 설계안 부록 E) ═══════════════
   컨트롤 DB institutions.data_mode ('server' | 'pc-migrating' | 'pc') 와 pc_install_id 를 읽는다.
   ★ **읽기 전용 헬퍼다.** 모드를 바꾸는 쓰기는 pcsync.js 의 관리자 라우트에만 있다.
   ★ 칸이 아직 없는 컨트롤 DB(이행 전)·기관 행 없음·조회 실패 → 전부 'server' 로 퇴행한다.
     'server' 는 "새 코드가 전부 휴면" 이므로, 퇴행 방향이 곧 안전한 방향이다(control.js 의
     instSetting 탐침과 같은 정신 — 여기서 던지면 모든 기관의 쓰기 라우트가 함께 죽는다).
   ★ 캐시하지 않는다. 모드 전환 직후 몇 초라도 'server' 로 읽히면 그 사이 사건이 받은편지함에
     안 남고, 그것은 PC 원본에서 영영 빈 칸이 된다(데이터 손실 방향). 한 요청에 한 번 읽는 비용이
     그보다 싸다. */
export const DATA_MODES = ["server", "pc-migrating", "pc"];
const SERVER_MODE = Object.freeze({ mode: "server", pcInstallId: null, available: false });

export async function dataModeFor(env, instId) {
  const n = Number(instId);
  if (!Number.isInteger(n) || n <= 0 || !env?.CONTROL) return SERVER_MODE;
  let row;
  try {
    row = await env.CONTROL.prepare(
      "SELECT data_mode, pc_install_id FROM institutions WHERE id = ?1 LIMIT 1",
    ).bind(n).first();
  } catch (e) {
    /* "no such column: data_mode" / "no such table" = 이행 전 → server(휴면). 그 밖의 오류(컨트롤 D1 일시 장애)는
       **던진다** — pc 모드 기관에서 조용히 'server' 로 읽히면 쓰기는 200 인데 사건이 안 적혀 PC 원본에 영구 빈칸이
       생긴다(S-1). 호출자는 503 으로 거절한다. */
    if (/no such (column|table)/i.test(String(e?.message || ""))) return SERVER_MODE;
    throw new Error("컨트롤 DB 모드 조회 실패: " + (e?.message || e));
  }
  if (!row) return SERVER_MODE;
  const mode = DATA_MODES.includes(row.data_mode) ? row.data_mode : "server";
  return { mode, pcInstallId: row.pc_install_id || null, available: true };
}

/** 받은편지함을 적는 모드인가 — 'pc-migrating' 부터 적는다(§4-1 ① "받은편지함 기록 시작"). */
export const isPcMode = (mode) => mode === "pc" || mode === "pc-migrating";
