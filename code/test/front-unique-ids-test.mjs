// index.html 의 id 는 하나씩만 — getElementById 는 **첫 번째**만 돌려주므로, 같은 id 가 둘이면 뒤쪽 요소는 영영 갱신되지 않는다
// (2026-10-14 실제 사례: 전환 카드의 승인 코드 <code id="pcCode"> 가 숨은 #pFolder 의 옛 연결 코드 입력과 id 가 같아
//  [원본 PC로 전환 시작] 뒤 코드가 숨은 input 에 써지고 카드에는 안 보였다).
// ① 정본 HTML 을 그대로 파싱(스크립트 미실행)한 DOM ② 스크립트가 돈 뒤(관리자 화면을 그린 뒤)의 DOM — 둘 다 중복 0.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { open, CLS, baseResponder, tick } from "./front-pc-mode-_harness.mjs";

const require = createRequire(path.resolve("backend-base/package.json"));
const { JSDOM } = require("jsdom");
const dupOf = (doc) => { const c = new Map(); for (const e of doc.querySelectorAll("[id]")) c.set(e.id, (c.get(e.id) || 0) + 1); return [...c].filter(([, n]) => n > 1); };

const staticDoc = new JSDOM(fs.readFileSync("deploy/index.html", "utf8")).window.document;
const d1 = dupOf(staticDoc);
assert.deepEqual(d1, [], "정본 HTML 에 같은 id 가 여럿: " + JSON.stringify(d1));
assert.ok(staticDoc.getElementById("pcSwitchCode") && staticDoc.getElementById("pcCode")?.tagName === "INPUT", "전환 카드 코드와 옛 연결 코드 입력은 서로 다른 id");

const h = open();
h.respond(baseResponder({ mode: "pc-migrating" }));
h.T.installAdmin([CLS(), CLS({ id: "c2", name: "실버요가" })], {});
await h.T.loadPcMode(); h.T.renderAll(); h.T.renderClasses(); await tick(80);
const d2 = dupOf(h.w.document);
assert.deepEqual(d2, [], "관리자 화면을 그린 뒤 같은 id 가 여럿: " + JSON.stringify(d2));
console.log(`✓ front-unique-ids: 정적 ${staticDoc.querySelectorAll("[id]").length}개 · 그린 뒤 ${h.w.document.querySelectorAll("[id]").length}개 id 모두 하나씩`);
