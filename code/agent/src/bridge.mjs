import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";
import { 편집파일, 기관주소, 준비됨 } from "./workspace.mjs";
import { 단독실행 } from "./operations.mjs";
import { 바꿔치기 } from "./store.mjs";

const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
export function 로컬요청(req) {
  const hosts = new Set([`localhost:${req.socket.localPort}`, `127.0.0.1:${req.socket.localPort}`]);
  if (!hosts.has(req.get("host"))) return false;
  return !req.get("origin") || req.get("origin") === `http://${req.get("host")}`;
}

/* ═══ 브릿지 가드 (부록 F "기존 가드 그대로") ═══════════════════════════════════
   Origin 정확 일치 → Host(localhost/127.0.0.1:이 포트) → Bearer(연결 토큰, 상수 시간 비교) → slug 순.
   옛 동기화 프로그램(폴더연결라우트)과 PC 원본 모드(PC브릿지라우트)가 **이 한 벌**을 쓴다 — 가드를 둘로 복사하지 않는다.
   conf 모양: { 기관:{주소, 동기화키}, 폴더:{경로}, 연결:{slug, 토큰} } (PC 모드는 config.mjs bridgeConfOf 가 이 모양으로 바꿔 준다). */
export function 브릿지가드(conf) {
  return (req, res, next) => {
    res.set("Cache-Control", "no-store");
    let origin;
    try { origin = 기관주소(conf.기관.주소).origin; } catch { return res.status(409).json({ error: "PC에서 기관 연결을 먼저 완료해 주세요." }); }
    if (!준비됨(conf) || !conf.연결?.slug || req.get("origin") !== origin) return res.status(403).json({ error: "허용되지 않은 기관 화면입니다." });
    if (![`localhost:${req.socket.localPort}`, `127.0.0.1:${req.socket.localPort}`].includes(req.get("host"))) return res.sendStatus(403);
    res.set({ "Access-Control-Allow-Origin": origin, "Vary": "Origin", "Access-Control-Allow-Headers": "Authorization, Content-Type, X-TC-Version", "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS", "Access-Control-Allow-Private-Network": "true" });
    if (req.method === "OPTIONS") return res.sendStatus(204);
    const got = Buffer.from(req.get("authorization") || "");
    const expected = Buffer.from("Bearer " + conf.연결.토큰);
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return res.status(401).json({ error: "PC 연결 코드를 확인해 주세요." });
    if(req.query.slug !== conf.연결.slug) return res.status(403).json({ error: "다른 기관의 폴더입니다." });
    next();
  };
}

/* 파일 읽기·쓰기(GET/PUT /bridge/file/:name) — 폴더만 다르고 규칙은 같다(허용 이름·20MB·버전 해시·원자적 바꿔치기). */
function 파일라우트(router, 폴더, route) {
  const filename = async name => {
    if(!편집파일.has(name)) throw new Error("허용되지 않은 파일입니다.");
    const file = path.join(폴더(), name);
    try { if(!(await fs.lstat(file)).isFile()) throw new Error("일반 파일만 사용할 수 있습니다."); }
    catch(e) { if(e.code !== "ENOENT") throw e; }
    return file;
  };
  router.get("/file/:name", route(async (req, res) => {
    const file = await filename(req.params.name);
    try {
      const stat = await fs.stat(file);
      if(stat.size > 20 * 1024 * 1024) throw new Error("파일이 20MB를 넘습니다.");
      const bytes = await fs.readFile(file);
      res.json({ ok: true, version: hash(bytes), data: bytes.toString("base64") });
    } catch(e) {
      if(e.code === "ENOENT") return res.status(404).json({ error: "파일이 없습니다.", missing: true });
      throw e;
    }
  }));
  router.put("/file/:name", express.raw({ type: "application/octet-stream", limit: "20mb" }), route(async (req, res) => {
    const file = await filename(req.params.name);
    if (!Buffer.isBuffer(req.body)) throw new Error("파일 내용이 없습니다.");
    let version = "missing";
    try { version = hash(await fs.readFile(file)); } catch(e) { if(e.code !== "ENOENT") throw e; }
    if (req.get("X-TC-Version") !== version) return res.status(409).json({ error: "확인하는 동안 파일이 변경되었습니다. 다시 동기화해 주세요." });
    const tmp = file + "." + crypto.randomUUID() + ".tmp";
    try { await fs.writeFile(tmp, req.body, { flag: "wx" }); await 바꿔치기(tmp, file); }
    finally { await fs.rm(tmp, { force: true }); }
    res.json({ ok: true, version: hash(req.body) });
  }));
}

/** 옛 동기화 프로그램(server 모드 기관)의 브릿지 — 동작 그대로. */
export function 폴더연결라우트(app, conf, 상태) {
  const router = express.Router();
  router.use(브릿지가드(conf));
  const route = fn => (req, res) => 단독실행(conf, () => fn(req, res)).catch(e => res.status(e.status || 400).json({ error: e.message }));
  router.get("/status", route(async (req, res) => res.json({ ok: true, slug: conf.연결.slug, 폴더: conf.폴더.경로, 마지막동기화: 상태.마지막?.마지막동기화 || null })));
  router.post("/sync", route(async (req, res) => {
    if (!상태.동기화) throw new Error("동기화 프로그램이 준비되지 않았습니다.");
    await 상태.동기화(); res.json({ ok: true });
  }));
  파일라우트(router, () => conf.폴더.경로, route);
  app.use("/bridge", router);
}

/* ═══ PC 원본 모드 브릿지 (부록 F) ═══════════════════════════════════════════
   pc = { status(), syncNow(), folderSync({scope}), interventions(params), withLock(fn), excelDirectory }  — pc/app/index.mjs 가 준다.
   · POST /bridge/folder-sync : 계획만 만들어 요약을 돌려준다. **반영은 PC 화면에서 사람이**(openInPc).
   · GET/PUT /bridge/file/:name : 엑셀 폴더(PC 원본에서 방금 재생성한 파일) 기준. 폴더 동기화를 먼저 부르는 것은 웹 쪽 몫.
   · 모든 처리는 pc.withLock(= sync.withLock, 단독실행)으로 직렬화한다. */
export function PC브릿지라우트(app, conf, pc) {
  const router = express.Router();
  router.use(브릿지가드(conf));
  router.use(express.json({ limit: "64kb" }));
  const route = fn => (req, res) => pc.withLock(() => fn(req, res)).catch(e => res.status(e.status || 400).json({ ok: false, error: e.message, code: e.code || null }));
  router.get("/status", route(async (req, res) => res.json({ ok: true, mode: "pc", slug: conf.연결.slug, ...pc.status() })));
  router.post("/sync", route(async (req, res) => { await pc.syncNow(); res.json({ ok: true }); }));
  router.post("/folder-sync", route(async (req, res) => {
    /* scope 는 'all'|'term' 만(빠지면 'term'). 모르는 값을 그대로 넘기면 엑셀 범위가 엉뚱해진다 — 400. */
    const scope = req.body && Object.hasOwn(req.body, "scope") ? req.body.scope : "term";
    if (scope !== "all" && scope !== "term") return res.status(400).json({ ok: false, code: "BAD_SCOPE", error: "scope 는 'all' 또는 'term' 이어야 합니다." });
    const r = await pc.folderSync({ scope });
    if (!r.ok) return res.status(409).json({ ok: false, code: r.code, error: r.message });
    res.json({ ok: true, plan: r.plan ? r.summary : null, regenerated: r.plan ? null : (r.regenerated?.counts || null) });
  }));
  router.get("/interventions", route(async (req, res) => {
    const q = {};
    if (req.query.date) q.date = String(req.query.date);
    if (req.query.memberNo) q.memberNo = String(req.query.memberNo);
    if (!q.date && !q.memberNo) throw Object.assign(new Error("date 또는 memberNo 가 필요합니다."), { status: 400 });
    res.json({ ok: true, ...pc.interventions(q) });
  }));
  파일라우트(router, () => pc.excelDirectory, route);
  app.use("/bridge", router);
}
