/*
 * [폴더 동기화] 본체 — PC 원본(PcStore, store-adapter 경유) ↔ 엑셀 폴더(현재출석.xlsx·CSV 3개·읽어주세요.txt)
 * 2026-10-13 excel-pc · 2026-10-14 반려 재작업(B-1~B-7·M-1~M-7). 설계안 §5-1 ①~⑤, §2-5 C3, 부록 F `POST /bridge/folder-sync` 가 부르는 함수.
 *
 *   folderSync({ store, dir, scope })     ① 받은편지함 반영(applyInbox 훅) → ② 파일 읽기 → ③ 계획
 *                                         → 변경 없음: ⑤ 원본에서 파일 재생성, { plan:null }
 *                                         → 변경 있음: { plan } 만 돌려주고 **아무것도 쓰지 않는다**(사람이 PC 화면에서 고른다)
 *                                         → 수업 시트 없음·파일 잠김: { ok:false, code } 로 멈춘다(B-6·B-3)
 *   applyPlan({ store, dir, plan, deleteIds, choices })   ④ 반영(operation(planId) 한 트랜잭션·멱등) → 성공했을 때만 ⑤ 재생성
 *                                         결과 { ok, applied:true, replayed, regenerateError:null|{code,message} } 두 단계(B-2)
 *   regenerateFiles({ store, dir, scope, prevSheets })     ⑤ 단독(= "내려받기")
 *
 * ═══ 데이터 손실 방향 가드 ════════════════════════════════════════════════════
 *   · 삭제는 체크해야만: deleteIds 에 명시된 수업만, 그것도 plan.clsDel 안에 있는 것만 종료(status 'ended'). 하드 DELETE 없음.
 *   · "명단에서 빠짐"은 등록을 inactive 로 내릴 뿐 기록을 지우지 않는다.
 *   · C3: 파일을 만든 뒤 원본에서 바뀐 칸은 plan.webChanged 로 따로 — 기본은 원본(웹) 값, choices[key]==='file' 일 때만 파일 값 + conflicts.
 *   · B-4: 같은 수업에서 번호 있는 memAdd 와 memDel 의 이름이 같으면 "번호 정정 의심"(앞자리 0 탈락)으로 webChanged 급 확인 항목.
 *   · B-5: 스냅숏이 없거나(snapshotMissing) 묵었으면 applyPlan 은 acceptFileAsTruth:true 없이 거부(SNAPSHOT_MISSING).
 *   · B-1: 스냅숏은 파일 rename 이 **전부 성공한 뒤**에 쓴다. 실패하면 스냅숏을 지우고 stale 표식 → 다음 계획은 snapshotMissing.
 *   · B-3: 엑셀이 파일을 열어 둔 상태(Windows EBUSY/EPERM)는 재생성·반영 **전에** 선검사해 FILE_LOCKED 로 멈춘다.
 *   · 반영(applyPlanOps) 이 실패하면 throw — 파일을 덮지 않는다. 파일을 읽지 못해도(손상) 덮지 않는다. 임시 파일은 finally 에서 지운다.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { buildView, snapshotOf } from "./view.mjs";
import { loadXlsx } from "./store-adapter.mjs";
export { loadXlsx };

export const FILES = { xlsx: "현재출석.xlsx", csv: ["수업.csv", "참여자.csv", "출결.csv"], readme: "읽어주세요.txt" };
export const META = { snapshot: "excel.snapshot", snapshotStale: "excel.snapshot_stale", lastSync: "excel.last_sync_at", lastApply: "excel.last_apply_at", lastPlan: "excel.last_plan_id" };
const CLS_FIELDS = ["name", "day", "time", "place", "tch", "mgr", "cap"];
const CLS_LABEL = { name: "수업명", day: "요일", time: "시간", place: "장소", tch: "강사", mgr: "담당", cap: "정원" };
const S = (v) => String(v === null || v === undefined ? "" : v).trim();

export class FolderSyncError extends Error {
  constructor(code, message, detail) { super(message); this.code = code; if (detail !== undefined) this.detail = detail; }
}
const fail = (code, message, detail) => { throw new FolderSyncError(code, message, detail); };

/* ── 파일 ── */
const allFileNames = () => [FILES.xlsx, ...FILES.csv, FILES.readme];
/** B-3 — 재생성 전에 쓸 수 있는지 본다. 엑셀이 열어 둔 파일(EBUSY/EPERM/EACCES)이면 FILE_LOCKED. 없는 파일은 통과. */
export async function checkWritable(dir, names = allFileNames()) {
  const locked = [];
  for (const name of names) {
    const file = path.join(dir, name);
    let h = null;
    try { h = await fs.open(file, "r+"); }
    catch (e) { if (e && e.code === "ENOENT") continue; if (["EBUSY", "EPERM", "EACCES"].includes(e && e.code)) { locked.push(name); continue; } throw e; }
    finally { if (h) await h.close(); }
  }
  if (locked.length) fail("FILE_LOCKED", `${locked.join(", ")} 을(를) 다른 프로그램(엑셀)이 열어 두고 있습니다. 엑셀을 닫고 다시 눌러 주세요.`, { files: locked });
}
/** 통합문서의 모든 시트. 파일이 없거나 비어 있으면 null(첫 동기화). 읽지 못하면 throw(FILE_UNREADABLE) — 호출부가 덮어쓰지 않는다. */
export async function readWorkbook(dir, xlsx) {
  const X = loadXlsx(xlsx);
  const file = path.join(dir, FILES.xlsx);
  let buf;
  try { buf = await fs.readFile(file); }
  catch (e) { if (e && e.code === "ENOENT") return null; throw e; }
  if (!buf.length) return null;
  try { return await X.xlsxParse(buf); }
  catch (e) { fail("FILE_UNREADABLE", `${FILES.xlsx} 을 읽지 못해 덮어쓰지 않았습니다(백업이 사라지지 않도록 멈췄습니다): ` + (e.message || e)); }
}
/** B-6 — 시트가 하나도 없거나 [수업] 시트가 없는 파일은 "고친 파일" 도 "빈 파일" 도 아니다. 사람이 확인하기 전엔 덮지 않는다. */
export function workbookProblem(sheets, X) {
  if (!sheets) return null;
  if (sheets.size === 0) return { code: "SHEET_MISSING", message: `${FILES.xlsx} 에 시트가 하나도 없습니다 — 다른 프로그램이 만든 파일이거나 손상됐을 수 있어 덮어쓰지 않았습니다. 확인 뒤 [원본에서 다시 만들기]를 눌러 주세요.` };
  if (!sheets.has(X.SH.cls)) return { code: "SHEET_MISSING", message: `${FILES.xlsx} 에 [${X.SH.cls}] 시트가 없습니다 — 시트 이름을 바꾸셨거나 다른 파일입니다. 확인 뒤 [원본에서 다시 만들기]를 눌러 주세요.` };
  return null;
}

/* ── ③ 계획 ── */
/** 파일의 임시 회원번호(tmp-…)가 그새 서버 번호를 받았으면 계획용 사본에서 바꿔 읽는다. 원본 Map(백업 시트용)은 손대지 않는다. */
export async function remapTmpKeys(sheets, store, X) {
  if (!sheets || typeof store.resolveTmpKeys !== "function") return sheets;
  const col = (name) => { const head = (sheets.get(name) || [])[0] || []; return head.findIndex((h) => String(h ?? "").trim() === "회원번호"); };
  const keys = new Set();
  for (const name of [X.SH.mem, X.SH.att]) { const i = col(name); if (i < 0) continue; for (const r of sheets.get(name).slice(1)) { const v = String((r || [])[i] ?? "").trim(); if (v.startsWith("tmp-")) keys.add(v); } }
  if (!keys.size) return sheets;
  const map = await store.resolveTmpKeys([...keys]);
  if (!map.size) return sheets;
  const out = new Map(sheets);
  for (const name of [X.SH.mem, X.SH.att]) {
    const i = col(name); if (i < 0) continue;
    out.set(name, sheets.get(name).map((r, n) => { if (!n || !r) return r; const v = String(r[i] ?? "").trim(); if (!map.has(v)) return r; const c = r.slice(); c[i] = map.get(v); return c; }));
  }
  return out;
}
export async function makePlan({ store, scope = "term", sheets, xlsx } = {}) {
  const X = loadXlsx(xlsx);
  const view = await buildView(store, scope);
  const plan = X.fsPlanFromWorkbook(await remapTmpKeys(sheets, store, X), view.classes);
  /* ★ 2026-10-14 종단 시험 — 파일을 만든 뒤 종료(이관)된 수업의 행은 공유 모듈 눈에 "모르는 수업ID" 라 새 수업으로 잡힌다 →
     새 id 로 되살아나 서버에 다시 올라갔다. 원본에 **종료된** 같은 ID 가 있으면 만들지 않고 건너뛴 항목(bad)으로 알린다. */
  if (sheets && plan.clsNew.length) {
    const ended = new Set();
    for (const n of plan.clsNew) if (n.id && (await store.classStatus?.(n.id)) === "ended") ended.add(n.id);
    plan.clsNew = plan.clsNew.filter((n) => {
      if (!n.id || !ended.has(n.id)) return true;
      plan.bad.push(`[${X.SH.cls}] ${n._row}행 "${n.name}" — 종료된 수업입니다(수업ID ${n.id}). 다시 만들지 않았습니다(다음 파일에서는 빠집니다).`);
      return false;
    });
  }
  plan.sheets = sheets;                                   /* 백업 시트에는 읽은 그대로(B21) */
  plan.planId = "excel-plan-" + randomUUID();
  plan.view = view.classes;
  plan.scope = scope;
  plan.webChanged = [];
  plan.snapshotMissing = false;
  if (!sheets) return plan;
  let snap = null;
  try { const raw = await store.getMeta(META.snapshot); snap = raw ? JSON.parse(raw) : null; } catch (_e) { snap = null; }
  const stale = await store.getMeta(META.snapshotStale);
  if (!snap || !snap.cells || stale) { plan.snapshotMissing = true; plan.snapshotStale = !!stale; }
  else splitWebChanged(plan, snap.cells, snap.at || "");
  splitMemberNoSuspects(plan);
  return plan;
}

/** C3 — 파일 생성 뒤 원본에서 바뀐 칸을 plan 의 각 목록에서 빼내 plan.webChanged 로 옮긴다.
 *  항목: { key, kind, label, fileValue, storeValue, snapshotValue, item }  (item = 'file' 선택 시 반영할 op). */
export function splitWebChanged(plan, cells, snapshotAt) {
  const byId = new Map(plan.view.map((c) => [c.id, c]));
  const has = (k) => Object.prototype.hasOwnProperty.call(cells, k);
  const push = (o) => plan.webChanged.push({ snapshotAt, ...o });
  plan.clsUpd = plan.clsUpd.filter((u) => {
    const old = byId.get(u.id);
    if (!old) return true;
    let keep = false;
    const diffs = [];
    for (const f of CLS_FIELDS) {
      if (S(old[f]) === S(u.rec[f])) continue;
      const k = `cls|${u.id}|${f}`;
      if (has(k) && cells[k] !== S(old[f])) {
        push({ key: k, kind: "clsUpd", classId: u.id, className: old.name, field: f, label: `${old.name} — ${CLS_LABEL[f]}`,
               fileValue: S(u.rec[f]), storeValue: S(old[f]), snapshotValue: cells[k], item: { op: "upsertClassField", id: u.id, field: f, value: u.rec[f] } });
        u.rec[f] = old[f];
      } else { keep = true; diffs.push(`${CLS_LABEL[f]} “${S(old[f]) || "—"}” → “${S(u.rec[f]) || "—"}”`); }
    }
    u.diffs = diffs;
    return keep;
  });
  plan.clsDel = plan.clsDel.filter((d) => {
    if (has(`clsx|${d.id}`)) return true;
    push({ key: `clsx|${d.id}`, kind: "clsDel", classId: d.id, className: d.name, label: `${d.name} — 파일을 만든 뒤 생긴 수업`, fileValue: "(없음)", storeValue: "(있음)", snapshotValue: "(없음)", item: null });
    return false;
  });
  plan.memAdd = plan.memAdd.filter((m) => {
    if (!m.memberNo) return true;
    const k = `roster|${m.classId}|${m.memberNo}`;
    if (!has(k)) return true;
    push({ key: k, kind: "memAdd", classId: m.classId, className: m.className, memberNo: m.memberNo, label: `${m.className} — ${m.name} (${m.memberNo}) 파일을 만든 뒤 명단에서 빠짐`,
           fileValue: "명단에 있음", storeValue: "명단에 없음", snapshotValue: "명단에 있음", item: { op: "addEnrollment", classId: m.classId, memberNo: m.memberNo, name: m.name } });
    return false;
  });
  plan.memDel = plan.memDel.filter((m) => {
    const k = `roster|${m.classId}|${m.memberNo}`;
    if (has(k) || !has(`clsx|${m.classId}`)) return true;
    push({ key: k, kind: "memDel", classId: m.classId, className: m.className, memberNo: m.memberNo, label: `${m.className} — ${m.name} (${m.memberNo}) 파일을 만든 뒤 명단에 추가됨`,
           fileValue: "명단에 없음", storeValue: "명단에 있음", snapshotValue: "명단에 없음", item: { op: "setEnrollmentStatus", classId: m.classId, memberNo: m.memberNo, status: "inactive" } });
    return false;
  });
  plan.memRen = plan.memRen.filter((m) => {
    const k = `mem|${m.classId}|${m.memberNo}`;
    if (!has(k) || cells[k] === S(m.from)) return true;
    push({ key: k, kind: "memRen", classId: m.classId, className: m.className, memberNo: m.memberNo, label: `${m.className} — 이름 (${m.memberNo})`,
           fileValue: m.to, storeValue: m.from, snapshotValue: cells[k], item: { op: "renameMember", memberNo: m.memberNo, name: m.to } });
    return false;
  });
  plan.att = plan.att.filter((a) => {
    const c = byId.get(a.classId);
    const iso = c && c._iso[a.round - 1];
    const k = `att|${a.classId}|${a.memberNo}|${iso}`;
    if (!iso || !has(k) || cells[k] === S(a.from)) return true;
    push({ key: k, kind: "att", classId: a.classId, className: a.className, memberNo: a.memberNo, date: iso, label: `${a.className} ${a.date} — ${a.name}`,
           fileValue: a.to, storeValue: a.from || "미체크", snapshotValue: cells[k] || "미체크", item: { op: "setAttendance", classId: a.classId, memberNo: a.memberNo, sessionDate: iso, status: a.to } });
    return false;
  });
}
/** B-4 — 같은 수업에서 번호 있는 memAdd 와 memDel 의 이름이 같으면 회원번호 앞자리 0 탈락("000123"→"123") 의심.
 *  자동 반영하지 않고 webChanged 급 확인 항목(kind 'memberNoFix')으로. 'file' 을 고르면 파일대로(새 번호 추가 + 옛 번호 inactive), 기본은 아무것도 안 한다. */
export function splitMemberNoSuspects(plan) {
  const S2 = (v) => S(v);
  const dels = new Map();
  for (const d of plan.memDel) dels.set(`${d.classId}|${S2(d.name)}`, d);
  const keepAdd = [], usedDel = new Set();
  for (const a of plan.memAdd) {
    const d = a.memberNo ? dels.get(`${a.classId}|${S2(a.name)}`) : null;
    if (!d || usedDel.has(d)) { keepAdd.push(a); continue; }
    usedDel.add(d);
    plan.webChanged.push({ key: `memno|${a.classId}|${d.memberNo}|${a.memberNo}`, kind: "memberNoFix", classId: a.classId, className: a.className, memberNo: d.memberNo,
      label: `${a.className} — ${a.name}: 회원번호 “${d.memberNo}” → “${a.memberNo}” (번호 정정 의심 — 엑셀이 앞자리 0 을 지웠을 수 있습니다)`,
      fileValue: a.memberNo, storeValue: d.memberNo, snapshotValue: d.memberNo,
      item: { op: "memberNoFix", classId: a.classId, oldNo: d.memberNo, newNo: a.memberNo, name: a.name } });
  }
  plan.memAdd = keepAdd;
  plan.memDel = plan.memDel.filter((d) => !usedDel.has(d));
}

/** 부록 F 응답 모양 — pc-ui 가 그대로 내보낸다. */
export function planSummary(plan) {
  if (!plan) return null;
  return {
    planId: plan.planId,
    adds: plan.clsNew.length + plan.memAdd.length,
    changes: plan.clsUpd.length + plan.memRen.length + plan.att.length,
    deletes: plan.clsDel.length,
    rosterDrops: plan.memDel.length,
    webChanged: plan.webChanged.length,
    bad: plan.bad.length,
    snapshotMissing: !!plan.snapshotMissing,
    openInPc: true,
  };
}
export function planIsEmpty(plan, xlsx) {
  const X = loadXlsx(xlsx);
  return X.fsPlanTotal(plan) === 0 && plan.clsDel.length === 0 && plan.webChanged.length === 0;
}

/* ── ④ 반영 ── */
/** 계획 → 저장소 op 목록. deleteIds ⊆ plan.clsDel 만 종료, choices[key]==='file' 인 webChanged 만 파일 값. 결정적(같은 입력 → 같은 ops, 멱등 해시의 근거). */
export function opsFromPlan(plan, { deleteIds = [], choices = {} } = {}) {
  const delSet = new Set(plan.clsDel.map((d) => d.id));
  for (const id of deleteIds) if (!delSet.has(id)) fail("DELETE_NOT_IN_PLAN", `삭제 요청 수업 ${id} 은 계획의 삭제 후보가 아닙니다 — 반영하지 않았습니다`, { id });
  const byId = new Map(plan.view.map((c) => [c.id, c]));
  const ops = [];
  for (const u of plan.clsUpd) ops.push({ op: "upsertClass", id: u.id, rec: pickRec(u.rec) });
  const newRow = new Map();
  plan.clsNew.forEach((n, i) => { newRow.set(i, ops.length); ops.push({ op: "upsertClass", id: "", rec: pickRec(n) }); });
  for (const id of deleteIds) ops.push({ op: "endClass", id });
  plan.clsNew.forEach((n, i) => { for (const m of (n._members || [])) ops.push({ op: "addEnrollment", classId: "", classRow: newRow.get(i), memberNo: m.memberNo || "", name: m.name }); });
  for (const m of plan.memAdd) ops.push({ op: "addEnrollment", classId: m.classId, memberNo: m.memberNo || "", name: m.name });
  for (const m of plan.memRen) ops.push({ op: "renameMember", memberNo: m.memberNo, name: m.to });
  for (const m of plan.memDel) ops.push({ op: "setEnrollmentStatus", classId: m.classId, memberNo: m.memberNo, status: "inactive" });
  for (const a of plan.att) {
    const c = byId.get(a.classId); const iso = c && c._iso[a.round - 1];
    if (!iso) continue;
    ops.push({ op: "setAttendance", classId: a.classId, memberNo: a.memberNo, sessionDate: iso, status: a.to });
  }
  const fieldOps = new Map();
  for (const wc of plan.webChanged) {
    if (choices[wc.key] !== "file" || !wc.item) continue;
    if (wc.item.op === "upsertClassField") {
      const c = byId.get(wc.item.id); if (!c) continue;
      let o = fieldOps.get(wc.item.id);
      if (!o) { o = { op: "upsertClass", id: wc.item.id, rec: pickRec(c) }; fieldOps.set(wc.item.id, o); ops.push(o); }
      o.rec[wc.item.field] = wc.item.value;
    } else if (wc.item.op === "memberNoFix") {
      ops.push({ op: "addEnrollment", classId: wc.item.classId, memberNo: wc.item.newNo, name: wc.item.name });
      ops.push({ op: "setEnrollmentStatus", classId: wc.item.classId, memberNo: wc.item.oldNo, status: "inactive" });
    } else ops.push({ ...wc.item });
    ops.push({ op: "recordConflict", key: wc.key, field: wc.field || wc.kind, pcValue: String(wc.fileValue), webValue: String(wc.storeValue), chosen: "file" });
  }
  return ops;
}
function pickRec(r) { return { name: r.name, day: r.day, time: r.time, place: r.place || "", tch: r.tch || "", mgr: r.mgr || "", cap: r.cap }; }

/**
 * ④ 반영 → ⑤ 재생성. 두 단계 결과(B-2):
 *   { ok:true, applied:true, replayed, counts, created, bad, files }                    정상
 *   { ok:false, applied:true, replayed, regenerateError:{code,message}, counts, created } 저장소엔 반영됐으나 파일 재생성 실패 — 같은 plan 으로 다시 부르면 replay 후 재생성만 다시 한다
 * 반영 자체가 실패하면 throw(applied 아님).
 */
export async function applyPlan({ store, dir, plan, deleteIds = [], choices = {}, acceptFileAsTruth = false, now, actor = "excel", institution, xlsx } = {}) {
  if (!plan) fail("NO_PLAN", "반영할 계획이 없습니다");
  if (plan.snapshotMissing && !acceptFileAsTruth) fail("SNAPSHOT_MISSING", "이 파일을 만들 때의 기록(스냅숏)이 없어 웹에서 바뀐 칸을 가려낼 수 없습니다. 파일 내용을 그대로 믿고 반영하려면 '파일을 기준으로' 를 확인해 주세요.", { planId: plan.planId });
  const ops = opsFromPlan(plan, { deleteIds, choices });
  await checkWritable(dir);                                            /* B-3 — 저장소에 쓰기 전에 파일을 쓸 수 있는지 먼저 */
  const at = (now || new Date()).toISOString();
  let applied = { replayed: false, result: { created: { classes: [], members: [] }, outbox: 0 } };
  if (ops.length) applied = await store.applyPlanOps(plan.planId, ops, { actor, at });   /* 실패하면 throw — 파일을 덮지 않는다 */
  await store.setMeta(META.lastApply, at);
  await store.setMeta(META.lastPlan, plan.planId);
  const X = loadXlsx(xlsx);
  const counts = { 반영: X.fsPlanTotal(plan), 수업종료: deleteIds.length, 파일값선택: Object.values(choices).filter((v) => v === "file").length, outbox: applied.result ? applied.result.outbox : 0 };
  const base = { applied: true, replayed: !!applied.replayed, counts, created: applied.result ? applied.result.created : null, bad: plan.bad, planId: plan.planId };
  try {
    /* ⑤ 백업 시트에는 **읽었던 그 내용**(plan.sheets)을 남긴다(B21) — 확인하는 사이 파일이 또 바뀌었어도 그 내용이 백업으로 둔갑하지 않게 */
    const files = await regenerateFiles({ store, dir, scope: plan.scope, prevSheets: plan.sheets, now, institution, xlsx });
    return { ok: true, ...base, files };
  } catch (e) {
    return { ok: false, ...base, regenerateError: { code: e.code || "REGENERATE_FAILED", message: e.message || String(e) } };
  }
}

/* ── ⑤ 원본에서 파일 재생성 ── */
export async function regenerateFiles({ store, dir, scope = "term", prevSheets, now, institution = "", xlsx, _fs = fs } = {}) {
  const X = loadXlsx(xlsx);
  const at = now || new Date();
  let old = prevSheets;
  if (old === undefined) old = await readWorkbook(dir, xlsx);           /* 읽지 못하면 throw — 백업을 잃지 않도록 멈춘다 */
  await fs.mkdir(dir, { recursive: true });
  await checkWritable(dir);                                             /* B-3 */
  const view = await buildView(store, scope);
  const current = X.fsCurrentSheets(view.classes);
  const { sheets, backupName } = X.fsWorkbookSheets(current, old, at);
  const blob = X.xlsxBlob(sheets, at);
  const stamp = new Date(at.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ") + " KST";
  const scopeLabel = scope === "all" ? "전체 기간" : (scope && typeof scope === "object") ? `${scope.from}~${scope.to}` : `현재 학기(${view.scopeRange.from || "?"}~${view.scopeRange.to || "?"})`;
  const texts = X.fsBuildFiles(view.classes, { institution, stamp, scopeLabel, pcOriginal: true });
  const outputs = [[FILES.xlsx, Buffer.from(await blob.arrayBuffer())], ...texts];

  /* B-1 — 순서: 스냅숏 무효화 → 임시 파일 전부 쓰기 → rename 전부 → 스냅숏 기록. 중간에 실패하면 스냅숏은 stale 로 남아 다음 계획이 snapshotMissing 이 된다. */
  const tmpTag = `.tmp-${process.pid}-${Date.now()}`;
  const tmps = [];
  await store.setMeta(META.snapshotStale, "1");
  try {
    for (const [name, data] of outputs) { const tmp = path.join(dir, name + tmpTag); await _fs.writeFile(tmp, data); tmps.push(tmp); }
    for (const [name] of outputs) await _fs.rename(path.join(dir, name + tmpTag), path.join(dir, name));
    tmps.length = 0;
  } catch (e) {
    await store.setMeta(META.snapshot, null);                            /* 스냅숏과 파일이 어긋났을 수 있다 — 지운다(B-1) */
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { code: e && e.code && typeof e.code === "string" && /^[A-Z_]+$/.test(e.code) ? "FILE_WRITE_" + e.code : "FILE_WRITE_FAILED" });
  } finally {
    for (const t of tmps) { try { await _fs.unlink(t); } catch (_e) { /* 이미 없음 */ } }
  }
  await store.setMeta(META.snapshot, JSON.stringify({ at: at.toISOString(), scope, cells: snapshotOf(view.classes) }));
  await store.setMeta(META.snapshotStale, null);
  await store.setMeta(META.lastSync, at.toISOString());
  const counts = { 수업: view.classes.length, 참여자: view.classes.reduce((a, c) => a + c.rows.length, 0), 출결: view.classes.reduce((a, c) => a + c.rows.length * c._iso.length, 0) };
  return { backupName, counts, scopeRange: view.scopeRange, files: outputs.map((o) => o[0]) };
}

/* ── 한 버튼 ── */
/**
 * @param applyInbox  sync-client 훅 — 받은편지함을 원본에 먼저 반영한다(X2). 실패하면 던져서 멈춘다.
 * @returns { ok:true, plan:null, regenerated } | { ok:true, plan, summary } | { ok:false, code, message }
 */
export async function folderSync({ store, dir, scope = "term", applyInbox, now, institution, xlsx } = {}) {
  const X = loadXlsx(xlsx);
  if (typeof applyInbox === "function") await applyInbox();
  try {
    const sheets = await readWorkbook(dir, xlsx);
    const problem = workbookProblem(sheets, X);
    if (problem) return { ok: false, ...problem };
    const plan = await makePlan({ store, scope, sheets, xlsx });
    if (planIsEmpty(plan, xlsx)) {
      const regenerated = await regenerateFiles({ store, dir, scope, prevSheets: sheets, now, institution, xlsx });
      return { ok: true, plan: null, firstSync: !sheets, bad: plan.bad, regenerated };
    }
    return { ok: true, plan, summary: planSummary(plan) };
  } catch (e) {
    if (e instanceof FolderSyncError) return { ok: false, code: e.code, message: e.message, detail: e.detail };   /* FILE_LOCKED · FILE_UNREADABLE — pc-ui 가 문구 그대로 보여 준다 */
    throw e;
  }
}
