// 골든 벡터 ② Rust → JS: Rust 가 만든 rust-vectors.json 을 **원본 JS 모듈**로 푼다.
// 실행(저장소 뿌리에서): node rust/wasm/tc-worker/src/domain/tests/golden/verify-rust.mjs
// 하나라도 어긋나면 종료 코드 1.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../../../..");
const src = (f) => pathToFileURL(path.join(root, "backend-base/worker/src", f)).href;
const { openSecret, isSealed } = await import(src("secretbox.js"));
const { openName, openNames } = await import(src("namebox.js"));

const js = JSON.parse(fs.readFileSync(path.join(here, "js-vectors.json"), "utf8"));
const rs = JSON.parse(fs.readFileSync(path.join(here, "rust-vectors.json"), "utf8"));
const nameEnv = { NAME_KEK: js.nameKek };
const smsEnv = { SENS_KEK: js.smsKek };

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => { if (cond) pass++; else { fail++; console.log("  ✗ " + label + (detail ? "  ← " + detail : "")); } };
const fromB64u = (s) => new Uint8Array(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
const b64u = (bytes) => Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/* 이름: Rust 암호문 → JS openName */
for (const v of rs.names) {
  ok(`isSealed ${v.memberNo}`, isSealed(v.sealed));
  const r = await openName(nameEnv, v.sealed, v.instId, v.memberNo);
  ok(`이름 열기 ${v.instId}/${v.memberNo}`, r.sealed && !r.broken && r.name === v.expect, JSON.stringify(r));
  const wrong = await openName(nameEnv, v.sealed, v.instId + 1, v.memberNo);
  ok(`다른 기관이면 실패 ${v.memberNo}`, wrong.broken);
  /* 같은 IV 로 WebCrypto 가 만든 암호문이 Rust 것과 바이트까지 같은가 */
  const key = await crypto.subtle.importKey("raw", fromB64u(js.nameKek), { name: "AES-GCM" }, false, ["encrypt"]);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: fromB64u(v.iv), additionalData: new TextEncoder().encode(`tc-name:${Number(v.instId)}:${String(v.memberNo)}`) },
    key, new TextEncoder().encode(String(v.plain)));
  ok(`바이트 일치 ${v.memberNo}`, v.sealed === `v1.${v.iv}.${b64u(new Uint8Array(ct))}`);
}
const many = await openNames(nameEnv, rs.names.map((v) => ({ member_no: v.memberNo, name: v.sealed })), rs.names[0].instId, { sortByName: false });
ok("openNames(첫 기관 행) 은 깨지지 않는다", many[0].nameBroken === false);

/* SENS 자격 */
for (const v of rs.sms) {
  const r = await openSecret(smsEnv, v.sealed, v.instId, v.field);
  ok(`발송 자격 ${v.field}`, r.ok && r.plain === v.plain, JSON.stringify(r));
}

/* VAPID: Rust 서명을 WebCrypto 가 검증 */
const pub = await crypto.subtle.importKey("jwk", js.vapidPublicJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
for (const v of rs.vapid) {
  const m = v.authorization.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
  ok(`VAPID 머리 모양 ${v.endpoint}`, !!m);
  if (!m) continue;
  ok("k= 공개키", m[4] === js.vapidPublicKey);
  const claims = JSON.parse(Buffer.from(m[2], "base64url").toString("utf8"));
  ok("aud = origin", claims.aud === new URL(v.endpoint).origin, claims.aud);
  ok("sub", claims.sub === js.vapidSubject);
  ok("키 순서 aud,exp,sub", Object.keys(claims).join() === "aud,exp,sub");
  const good = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, fromB64u(m[3]), new TextEncoder().encode(`${m[1]}.${m[2]}`));
  ok(`ES256 서명 검증 ${v.endpoint}`, good);
}

/* 동기화 키 해시 · 키 모양 */
for (const v of rs.syncKeys) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v.plain));
  ok(`동기화 키 해시 ${v.plain}`, [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("") === v.hash);
}
ok("동기화 키 모양", rs.plainKeyFromFixed === "tcsync_" + b64u(fromB64u(rs.fixedKeyBytes)));

console.log(`Rust → JS 골든 벡터: 통과 ${pass} · 실패 ${fail}`);
process.exit(fail ? 1 : 0);
