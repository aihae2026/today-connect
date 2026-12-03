// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ConnectnAI
/*
 * NAME_KEK 생성 — 참여자 이름을 감싸는 봉투 열쇠(AES-256, 32바이트).
 *
 *   실행:  node scripts/gen-name-kek.mjs
 *   그다음: npx wrangler secret put NAME_KEK      ← 출력값을 붙여 넣는다
 *
 * ⚠️ 이 값을 잃으면 **저장된 참여자 이름을 영구히 복구할 수 없다.** 다만 원본 명부는
 *    기관 PC 에 있으므로, 명단을 다시 올리면 회복된다(사고이지만 막다른 길은 아니다).
 * ⚠️ 이 값을 **바꾸면** 이미 저장된 이름 전부가 못 읽는 문자열이 된다. 화면에는
 *    "(이름을 읽을 수 없음)" 이 뜨고, 복구는 명단 재업로드 하나뿐이다.
 *    VAPID_PRIVATE_JWK · SENS_KEK 과 같은 성격이니 **교체하지 말 것.**
 * ⚠️ 터미널 기록에 남는다. 붙여 넣은 뒤 스크롤백을 지우거나 새 창을 쓰는 편이 낫다
 *    (gen-vapid.mjs 는 그래서 파일로 쓴다 — 이 값은 한 줄이라 화면으로 낸다).
 *
 * SENS_KEK 과 **다른 열쇠여야 한다.** 이유는 src/secretbox.js 머리말에 적었다 —
 * 한 열쇠를 공유하면 SENS 자격을 갈아야 하는 날 이름 전부가 함께 죽는다.
 */

const bytes = new Uint8Array(32);
crypto.getRandomValues(bytes);

const b64u = Buffer.from(bytes)
  .toString("base64")
  .replace(/\+/g, "-")
  .replace(/\//g, "_")
  .replace(/=+$/, "");

console.log("");
console.log("NAME_KEK (base64url · 32바이트)");
console.log("");
console.log("  " + b64u);
console.log("");
console.log("다음 명령에 붙여 넣으십시오:");
console.log("");
console.log("  npx wrangler secret put NAME_KEK");
console.log("");
console.log("넣은 뒤 확인:");
console.log("");
console.log("  npx wrangler secret list        # NAME_KEK 이 목록에 있어야 한다");
console.log("");
console.log("⚠️  이 값을 바꾸면 이미 저장된 참여자 이름을 못 읽습니다. 한 번 넣고 두십시오.");
console.log("");
