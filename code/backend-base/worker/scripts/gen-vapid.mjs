/*
 * VAPID 키쌍 만들기 — 웹 푸시(RFC 8292)에 쓴다.
 *
 * ★ 이 키는 **어디에도 등록하지 않는다.** Firebase 도, 애플 개발자 계정도 필요 없다.
 *   우리가 만든 키쌍으로 우리가 서명하면 브라우저 푸시 서버가 받아 준다. 그래서 요금이 없다.
 *
 * ★ 서비스 전체에 **한 쌍**이다(기관마다 다르지 않다). SENS 자격이 기관마다인 것과 다른데,
 *   이유가 다르다: SENS 는 "누구 계정으로 보내고 누구에게 요금이 붙나" 라서 기관마다 갈라야
 *   했지만, VAPID 는 "이 서버가 보낸 것이 맞나" 를 증명하는 신원일 뿐이고 요금도 수신자도
 *   여기에 걸리지 않는다. 기관마다 나누면 기관 증설 때마다 키를 만들어야 하고 얻는 것이 없다.
 *
 * ★ 비밀키는 **화면에 찍지 않는다.** 파일로만 쓴다.
 *   처음에는 콘솔에 찍었는데, 그러면 터미널 스크롤백·세션 기록·화면 공유에 그대로 남는다.
 *   시크릿은 사람 눈과 클립보드를 최대한 적게 거쳐야 한다.
 *
 * 쓰는 법:
 *   npm run vapid
 *   → 공개키는 **화면에 찍힌다**(공개해도 되는 값이다 — 브라우저가 구독할 때 쓰므로
 *     어차피 화면에 나간다). wrangler.toml 의 [vars] VAPID_PUBLIC_KEY 에 넣는다.
 *   → 비밀키는 .vapid-private.json 에 쓰인다. 아래 한 줄로 넣고 **즉시 지운다**:
 *       npx wrangler secret put VAPID_PRIVATE_JWK < .vapid-private.json && rm .vapid-private.json
 *
 * ⚠️ 비밀키를 바꾸면 **이미 구독한 기기들이 전부 무효**가 된다(푸시 서버가 옛 공개키로
 *    묶인 구독을 거절한다). 직원들이 다시 [알림 받기]를 눌러야 한다 — SENS_KEK 과 같은 성격이다.
 */
import fs from "node:fs";

const pair = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"],
);

const b64url = (buf) => Buffer.from(buf).toString("base64")
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/* 공개키는 **비압축 점**(0x04 || x || y · 65바이트) 형식이어야 한다 —
   브라우저의 pushManager.subscribe({ applicationServerKey }) 가 그 형식만 받는다. */
const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);

/* ★ 비밀키는 파일로만 나간다. 0600 으로 만들어 같은 PC 의 다른 계정도 못 읽게 한다. */
const OUT = new URL("../.vapid-private.json", import.meta.url).pathname;
fs.writeFileSync(OUT, JSON.stringify({ kty: "EC", crv: "P-256", d: jwk.d, x: jwk.x, y: jwk.y }), { mode: 0o600 });

console.log("\n── ① 공개키 — wrangler.toml 의 [vars] 에 넣으십시오 ──────────────");
console.log(`VAPID_PUBLIC_KEY = "${b64url(raw)}"`);
console.log("\n── ② 비밀키 — 아래 한 줄을 그대로 실행하십시오 ────────────────────");
console.log("  npx wrangler secret put VAPID_PRIVATE_JWK < .vapid-private.json && rm .vapid-private.json");
console.log(`\n  (비밀키는 화면에 찍지 않았습니다 — ${OUT} 에만 있습니다.)`);
console.log("\n⚠️ 넣은 뒤 그 파일을 반드시 지우십시오(위 명령이 함께 지웁니다).");
console.log("⚠️ 나중에 키를 바꾸면 이미 구독한 기기가 전부 무효가 됩니다 — 직원들이 각자");
console.log("   화면에서 [이 기기로 알림 받기]를 다시 눌러야 합니다. 교체하지 마십시오.\n");
