// 골든 벡터 ① JS → Rust: **원본 JS 모듈**로 암호문·서명·해시를 만들어 js-vectors.json 에 쓴다.
// Rust 시험(domain/tests/native/tests/golden.rs)이 이것을 읽어 풀고 검증한다.
//
// 실행(저장소 뿌리에서): node rust/wasm/tc-worker/src/domain/tests/golden/gen-js.mjs
//   필요: backend-base/worker 에서 `npm ci --omit=dev` (push.js·synckey.js 가 jose 를 가져온다)
//
// 열쇠는 전부 **이 스크립트가 새로 만든 시험용**이다. 운영 열쇠는 쓰지 않는다.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../../../..");
const src = (f) => pathToFileURL(path.join(root, "backend-base/worker/src", f)).href;

const { makeBox, sealSecret, isSealed } = await import(src("secretbox.js"));
const { sealName, openName } = await import(src("namebox.js"));
const { pushOne, notifyStaffAbsence } = await import(src("push.js"));

const b64u = (bytes) => Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const newKek = () => b64u(crypto.getRandomValues(new Uint8Array(32)));

/* 이름 — 한글·영문·빈 문자열·이모지(서로게이트 쌍)·결합 문자·BOM·긴 이름·특수문자 */
const NAMES = ["김복순", "박영자", "", "Kim Bok-sun", "🌸할머니", "é", "﻿앞BOM", "가".repeat(200), "a.b.c", "줄\n바꿈\t탭", "\u0000널"];
const MEMBERS = ["M0001", "M0002", "0001", "1", "M-가"];
const FIELDS = ["accessKey", "secretKey", "serviceId", "callingNumber"];

const nameEnv = { NAME_KEK: newKek() };
const smsEnv = { SENS_KEK: newKek() };

const names = [];
for (const [i, plain] of NAMES.entries()) {
  const instId = [1, 2, 37, 1000000][i % 4];
  const memberNo = MEMBERS[i % MEMBERS.length];
  const r = await sealName(nameEnv, plain, instId, memberNo);
  if (!r.ok) throw new Error("sealName 실패: " + r.error);
  if (!isSealed(r.sealed)) throw new Error("isSealed 거짓");
  /* 같은 값을 JS 가 다시 열 수 있는지(자기 확인) */
  const back = await openName(nameEnv, r.sealed, instId, memberNo);
  names.push({ instId, memberNo, plain, sealed: r.sealed, jsOpened: back.name });
}

const sms = [];
for (const [i, f] of FIELDS.entries()) {
  const plain = ["AKIA" + "x".repeat(16), "s3cr3t/+=키", "ncp:sms:kr:1234:svc", "01012345678"][i];
  const instId = i + 1;
  const r = await sealSecret(smsEnv, plain, instId, f);
  if (!r.ok) throw new Error(r.error);
  sms.push({ instId, field: f, plain, sealed: r.sealed });
}

/* 동기화 키 해시 — synckey.js 의 hashKey 는 내보내지 않는 함수라, 원본 소스에서 그 함수 본문을 그대로 떼어 실행한다. */
const synckeySrc = fs.readFileSync(path.join(root, "backend-base/worker/src/synckey.js"), "utf8");
const hashKeySrc = synckeySrc.match(/async function hashKey\(plain\) \{[\s\S]*?\n\}/)[0];
const newPlainKeySrc = synckeySrc.match(/function newPlainKey\(\) \{[\s\S]*?\n\}/)[0];
const prefix = synckeySrc.match(/const KEY_PREFIX = "([^"]+)"/)[1];
const hashKey = new Function("KEY_PREFIX", `${hashKeySrc}; return hashKey;`)(prefix);
const newPlainKey = new Function("KEY_PREFIX", `${newPlainKeySrc}; return newPlainKey;`)(prefix);
const syncKeys = [];
for (const k of [newPlainKey(), newPlainKey(), "tcsync_", "tcsync_가나다", "Bearer-ish"]) {
  syncKeys.push({ plain: k, hash: await hashKey(k) });
}

/* VAPID — 시험용 키쌍을 만들고, 원본 pushOne 이 fetch 에 싣는 Authorization 머리를 가로챈다. */
const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const privJwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
const pubJwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
const pubRaw = b64u(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)));
const vapidEnv = {
  VAPID_PRIVATE_JWK: JSON.stringify({ kty: privJwk.kty, crv: privJwk.crv, d: privJwk.d, x: privJwk.x, y: privJwk.y }),
  VAPID_PUBLIC_KEY: pubRaw,
  VAPID_SUBJECT: "mailto:test@example.invalid",
};
const signKey = await crypto.subtle.importKey("jwk", { ...JSON.parse(vapidEnv.VAPID_PRIVATE_JWK), key_ops: ["sign"], ext: true },
  { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
const seen = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => { seen.push({ url, headers: init.headers }); return new Response(null, { status: 201 }); };
const endpoints = ["https://fcm.googleapis.com/fcm/send/abc:def", "https://updates.push.services.mozilla.com:443/wpush/v2/x", "https://web.push.apple.com/Q?x=1"];
const vapid = [];
for (const ep of endpoints) {
  const before = Math.floor(Date.now() / 1000);
  const r = await pushOne(vapidEnv, signKey, ep);
  if (!r.ok) throw new Error("pushOne: " + r.error);
  const h = seen.at(-1).headers;
  vapid.push({ endpoint: ep, authorization: h.Authorization, ttl: h.TTL, urgency: h.Urgency, contentLength: h["Content-Length"], nowSecBefore: before });
}

/* 결석 명단 열쇠 — 원본 notifyStaffAbsence 가 staff_notified 에 넣는 absent_key 를 가로챈다. */
const absentCases = [["M0002", "M0001"], ["10", "9", "100"], ["가", "A", "a", "😀", "～"], ["M0001"]];
const absent = [];
for (const list of absentCases) {
  let saved = null;
  const db = {
    one: async (sql) => sql.includes("staff_push_on") ? { staff_push_on: 1 } : null,
    all: async (sql) => sql.includes("FROM attendance") ? list.map((m) => ({ member_no: m })) : [{ endpoint: endpoints[0] }],
    run: async (sql, classId, sessionDate, key) => { if (sql.includes("staff_notified")) saved = key; },
    batch: async () => [],
    stmt: () => ({}),
  };
  const r = await notifyStaffAbsence(vapidEnv, db, { classId: 1, sessionDate: "2026-11-01" });
  if (!saved) throw new Error("absent_key 를 가로채지 못함: " + JSON.stringify(r));
  absent.push({ memberNos: list, key: saved });
}
globalThis.fetch = realFetch;

const out = {
  note: "시험용 열쇠만 들어 있다(운영 열쇠 아님). gen-js.mjs 가 원본 JS 로 만들었다.",
  nameKek: nameEnv.NAME_KEK,
  smsKek: smsEnv.SENS_KEK,
  names, sms, syncKeys,
  vapidPublicJwk: { kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, y: pubJwk.y },
  vapidPrivateJwk: vapidEnv.VAPID_PRIVATE_JWK,
  vapidPublicKey: pubRaw,
  vapidSubject: vapidEnv.VAPID_SUBJECT,
  vapid, absent,
};
fs.writeFileSync(path.join(here, "js-vectors.json"), JSON.stringify(out, null, 1) + "\n");
console.log(`js-vectors.json: 이름 ${names.length} · 발송자격 ${sms.length} · 동기화키 ${syncKeys.length} · VAPID ${vapid.length} · 결석열쇠 ${absent.length}`);
