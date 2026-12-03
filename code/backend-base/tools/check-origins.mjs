/*
 * 배포 주소가 로그인 제공자 3사에 등록돼 있는지 확인한다.
 *
 * 왜 필요한가 — 2026-08-31 Vercel → Cloudflare Pages 로 옮기면서 세 곳 중 한 곳(Entra)만
 * 등록하고 나머지를 빠뜨렸다. 화면은 아무 말도 하지 않았고, 사용자가 로그인을 눌러
 * `AADSTS50011`·`400 origin_mismatch` 같은 영문 오류를 만나야 알 수 있었다.
 * 주소를 옮길 때마다 이 스크립트를 돌리면 어디가 빠졌는지 즉시 나온다.
 *
 * 실행: cd backend-base && node tools/check-origins.mjs [origin]
 *   origin 생략 시 설정(config/deploy.json, 또는 TC_CONFIG 가 가리키는 파일)의 web.appOrigin.
 *   둘 다 없으면 아무 데도 요청하지 않고 안내만 찍은 뒤 종료코드 2 로 끝난다(엉뚱한 서비스로 가지 않게).
 *   Microsoft·네이버 앱 ID 는 설정의 web.clientIds.ms · .naver 에서 읽는다. 비어 있으면 그 항목을 건너뛴다.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import { configPath, loadConfig } from "../../scripts/tc-config.mjs";
const exec = promisify(execFile);

/* 설정 읽기 — 파일이 없으면 null(인자만으로 돌 수 있다), 있는데 틀리면 멈춘다(종료코드 2).
   Rust 판(tc-tools check-origins)도 같은 규칙·같은 문구다. */
function readDeployConfig() {
  let file = null;
  try { file = configPath(); } catch { return { cfg: null, file: null }; }
  if (!fs.existsSync(file)) return { cfg: null, file };
  try { return { cfg: loadConfig(), file }; }
  catch (e) { console.error(`check-origins: 설정 파일을 읽지 못했습니다 — ${e.message}`); process.exit(2); }
}
const { cfg, file: CFG_FILE } = readDeployConfig();

const ORIGIN = process.argv[2] || cfg?.web?.appOrigin || "";
if (!ORIGIN) {
  console.error([
    "check-origins: 확인할 주소가 없습니다 — 아무 곳에도 요청하지 않고 끝냅니다.",
    "  · 주소를 인자로 넘기거나        예) check-origins https://app.example.org",
    "  · config/deploy.example.json 을 config/deploy.json 으로 복사해 web.appOrigin 을 채우십시오(docs/self-hosting.md).",
    "    다른 설정 파일을 쓰려면 TC_CONFIG=<경로>.",
    ...(CFG_FILE ? [`  (TC_CONFIG 가 가리키는 파일이 없습니다: ${CFG_FILE})`] : []),
  ].join("\n"));
  process.exit(2);
}
const ENTRA_CLIENT_ID = cfg?.web?.clientIds?.ms || "";
const NAVER_CLIENT_ID = cfg?.web?.clientIds?.naver || "";
const skipHint = (key) => `설정의 web.clientIds.${key} 가 비어 있어 이 항목 점검을 건너뜁니다`;

const pad = (s, n) => String(s).padEnd(n);
let missing = 0;
let skipped = 0;

/* ── Microsoft — az CLI 로 앱 등록의 redirect URI 를 직접 읽는다(가장 확실하다) ── */
async function checkEntra() {
  if (!ENTRA_CLIENT_ID) { skipped++; return ["건너뜀", skipHint("ms")]; }
  try {
    const { stdout } = await exec("az", [
      "ad", "app", "show", "--id", ENTRA_CLIENT_ID, "--query", "spa.redirectUris", "-o", "json",
    ]);
    const list = JSON.parse(stdout);
    const ok = list.includes(ORIGIN);
    if (!ok) missing++;
    return [ok ? "등록됨" : "★ 없음", ok ? "" : `az ad app update --id ${ENTRA_CLIENT_ID} --set spa='{"redirectUris":[...,"${ORIGIN}"]}'`];
  } catch (e) {
    return ["확인 못함", "az login 이 필요합니다 — " + (e.message || "").split("\n")[0].slice(0, 60)];
  }
}

/* ── 네이버 — 인가 엔드포인트에 실제로 요청해 본다.
   등록되지 않은 redirect_uri 면 로그인 화면 대신 error.inapp(disp_stat=207) 로 넘긴다.
   등록돼 있으면 실제 로그인 페이지(수십 KB)가 온다. ── */
async function naverAccepts(uri) {
  const url = `https://nid.naver.com/oauth2.0/authorize?response_type=code&client_id=${NAVER_CLIENT_ID}`
    + `&redirect_uri=${encodeURIComponent(uri)}&state=check`;
  const body = await fetch(url).then((r) => r.text());
  return !/error\.inapp/.test(body) && body.length > 5000;
}

async function checkNaver() {
  if (!NAVER_CLIENT_ID) { skipped++; return ["건너뜀", skipHint("naver")]; }
  try {
    if (await naverAccepts(ORIGIN)) return ["등록됨", ""];
    /* ★ 2026-08-31 실측 — 네이버는 **완전 일치**를 요구한다. 끝 슬래시 하나가 달라도 거부한다.
       실제로 `…pages.dev/` 는 통과하고 `…pages.dev` 는 disp_stat=207 로 거부됐다.
       우리 코드는 location.origin(슬래시 없음)을 보내므로, 슬래시 있는 형태만 등록돼 있으면
       화면에서는 계속 실패한다. 그 상태를 정확히 짚어 준다. */
    missing++;
    if (await naverAccepts(ORIGIN + "/")) {
      return ["★ 형태 불일치",
        `끝 슬래시가 있는 "${ORIGIN}/" 로만 등록돼 있습니다. 앱은 슬래시 없는 "${ORIGIN}" 을 보냅니다 — Callback URL 에 슬래시 없는 형태도 추가하십시오`];
    }
    return ["★ 없음", `네이버가 거부했습니다. 개발자센터 › API 설정 › Callback URL 에 "${ORIGIN}" 을 추가하십시오`];
  } catch (e) {
    return ["확인 못함", (e.message || "").slice(0, 60)];
  }
}

/* ── Google — 공개된 확인 방법이 없다.
   OAuth 클라이언트의 승인된 JavaScript 원본은 API 로 읽을 수 없고, GSI 의 상태 엔드포인트는
   등록된 주소에도 403 을 준다(2026-08-31 실측). 브라우저 콘솔에서만 확실히 알 수 있다. ── */
async function checkGoogle() {
  return ["확인 못함", "Cloud Console 에서만 확인 가능합니다. 실패 시 브라우저 콘솔에 `400 origin_mismatch` 가 찍힙니다"];
}

console.log(`\n확인할 주소: ${ORIGIN}\n`);
for (const [name, fn] of [["Microsoft", checkEntra], ["Google", checkGoogle], ["네이버", checkNaver]]) {
  const [status, hint] = await fn();
  console.log(`  ${pad(name, 10)} ${pad(status, 8)} ${hint}`);
}
console.log(missing ? `\n★ ${missing}곳이 등록되지 않았습니다. 등록 후 프론트의 REGISTERED_ORIGINS 도 함께 고치십시오.\n`
                    : `\n확인 가능한 곳은 모두 등록돼 있습니다.${skipped ? ` (건너뜀 ${skipped}곳 — 설정의 client ID 가 비어 있음)` : ""}\n`);
process.exit(missing ? 1 : 0);
