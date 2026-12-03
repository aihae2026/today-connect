/*
 * PC 원본 저장소 어댑터 — [폴더 동기화]가 pc-store(PcStore, agent/src/pc/store/index.mjs) 를 쓰는 유일한 자리
 * (2026-10-13 excel-pc · 2026-10-14 반려 재작업: 실구현, 소유 excel-pc)
 *
 * ═══ 역할 ═══════════════════════════════════════════════════════════════════
 *   folder-sync.mjs 는 이 어댑터(PcStoreExcelAdapter)만 부른다. pc-store 공개 API 가 바뀌면 **이 파일만** 고친다 —
 *   바뀔 것으로 예고된 지점(recordBackup 비공개·assignMemberNo onExisting·출결·등록 version)은 아래 `_` 메서드로 얇게 감쌌다.
 *
 * ═══ pc-store 에 기대는 것(d8dc152 기준) ═══════════════════════════════════
 *   classRows() · rosterRows({classId, statuses}) · attendanceRows({scope, classId}) · getClass · getTerms · termWindow
 *   getMeta/setMeta · transaction(fn 동기) · operation(id, {device, actor, op, key, request}, fn) 멱등
 *   upsertClass/endClass/upsertMember/upsertEnrollment/setAttendance(…, {source:'excel'}) · enqueueOutbox({opId,kind,key,payload}) · recordConflict
 *
 * ═══ 원칙 ═══════════════════════════════════════════════════════════════════
 *   · 물리 삭제 없음: 수업 종료 = status 'ended', 명단 빠짐 = enrollment inactive(roster.remove).
 *   · 새 참여자 번호는 PC 가 만들지 않는다(설계 §2-4·M-6): `tmp-<uuid>` 로 저장하고 outbox `member.new` 를 실어 서버가 번호를 준다.
 *   · 새 수업 id 는 서버 형식 `s`+10자(M-5)를 PC 가 만든다.
 *   · outbox kind 는 부록 C-3 어휘만: class.upsert · class.end · roster.upsert · roster.remove · member.new · attendance.set. opId 는 UUID.
 *   · 모든 쓰기는 source:'excel' 명시, 하나의 operation(planId) 안 = 한 트랜잭션 + 멱등(같은 plan 재시도는 replay).
 *   · 전화번호는 어떤 반환값에도 싣지 않는다.
 */
import { randomUUID, randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
/* 공유 모듈은 **정적 import** — esbuild(build.mjs)가 실행 파일 묶음에 함께 싣는다. deploy/tc-xlsx.js 는 CJS(UMD)라 default 가 module.exports. */
import TcXlsx from "../../../../deploy/tc-xlsx.js";
import { roundNoFor } from "../rounds.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
export const OUTBOX_KIND = { classUpsert: "class.upsert", classEnd: "class.end", rosterUpsert: "roster.upsert", rosterRemove: "roster.remove", memberNew: "member.new", attendanceSet: "attendance.set" };
export const TMP_PREFIX = "tmp-";
export const isTmpMemberNo = (no) => typeof no === "string" && no.startsWith(TMP_PREFIX);
export { roundNoOfDate, roundNoFor } from "../rounds.mjs";
/** 서버 형식 수업ID(catalog.js newClassId 와 같은 모양): 's' + base36 10자 */
export function newClassId() { return "s" + Array.from(randomBytes(6), (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 10); }

/** pc-store 모듈을 찾는다: 같은 트리(../store/index.mjs) → 환경변수 PC_STORE_SRC. */
export async function loadPcStore() {
  const candidates = [process.env.PC_STORE_SRC, path.resolve(HERE, "../store/index.mjs")].filter(Boolean);
  let lastErr = null;
  for (const c of candidates) { try { return await import(c.startsWith("file:") ? c : "file://" + c); } catch (e) { lastErr = e; } }
  throw new Error("pc-store 를 찾지 못했습니다(agent/src/pc/store/index.mjs 또는 PC_STORE_SRC): " + (lastErr && lastErr.message));
}
/** 공유 모듈(tc-xlsx.js) — 기본은 위 정적 import(저장소에선 deploy/, 실행 파일에선 묶음 안). TC_XLSX_PATH 를 주면 그 파일로 덮어쓴다(현장 긴급 교체용). */
export function loadXlsx(explicit) {
  if (explicit) return explicit;
  return process.env.TC_XLSX_PATH ? require(path.resolve(process.env.TC_XLSX_PATH)) : TcXlsx;
}

/** pc-store getTerms() → index.html TERM_CAL 모양(공유 모듈 termAllows 가 읽는다).
 *  getTerms() 가 이미 { terms:[{id,name,start,end,breaks}], classOverrides, raw } 를 주면 그대로 정규화하고,
 *  표 그대로({ terms:[{start_date…}], classTerms, breaks:[{scope,owner_id…}] })가 오면 여기서 조립한다(API 가 바뀔 지점을 한 곳에). */
export function termCalendarFromStore(got = {}, X = loadXlsx()) {
  const t0 = Array.isArray(got.terms) ? got.terms[0] : null;
  if (got.classOverrides && (!t0 || "start" in t0)) return X.normalizeTermCalendar({ terms: got.terms || [], classOverrides: got.classOverrides });
  const { terms = [], classTerms = [], breaks = [] } = got.raw || got;
  const brk = (scope, ownerId) => breaks.filter((b) => b.scope === scope && b.owner_id === ownerId).map((b) => ({ name: b.name || "", start: b.start_date || "", end: b.end_date || "" }));
  const cal = { terms: terms.map((t) => ({ id: t.id, name: t.name || "", start: t.start_date || "", end: t.end_date || "", breaks: brk("term", t.id) })), classOverrides: {} };
  for (const c of classTerms) cal.classOverrides[c.class_id] = { start: c.start_date || "", end: c.end_date || "", breaks: brk("class", c.class_id) };
  return X.normalizeTermCalendar(cal);
}
const isoAdd = (iso, days) => new Date(Date.parse(iso + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);

export class PcStoreExcelAdapter {
  /** @param store PcStore(열린 것) @param opts.today 'YYYY-MM-DD'(시험용 고정) @param opts.xlsx 공유 모듈 주입 */
  constructor(store, { today = null, xlsx = null, device = "pc" } = {}) {
    this.store = store; this._today = today; this.X = loadXlsx(xlsx); this.device = device;
  }
  get today() { return this._today || this.X.todayKstISO(); }
  /* ── 읽기 ── */
  async listClasses() {
    return this.store.classRows().map((c) => ({ id: c.id, name: c.name, day: c.day, recurrence: c.recurrence, anchorDate: c.anchorDate, time: c.time, place: c.place, tch: c.tch, mgr: c.mgr, cap: c.cap, status: c.status, version: c.version }));
  }
  /** 수업 상태('active'|'ended'|null=없음) — 종료된 수업 포함(listClasses 는 종료 수업을 싣지 않는다). */
  async classStatus(id) { return this.store.getClass(id)?.status ?? null; }
  async listEnrollments(classId) {
    return this.store.rosterRows({ classId, statuses: ["active"] }).map((r) => ({ member_no: r.memberNo, name: r.name, status: r.status }));   /* withPhone 기본 false — 전화번호 없음 */
  }
  async listAttendance({ classIds = null, from = null, to = null } = {}) {
    const scope = from || to ? { from, to } : "all";
    const ids = classIds || this.store.classRows().map((c) => c.id);
    const out = [];
    for (const id of ids) for (const r of this.store.attendanceRows({ scope, classId: id })) out.push({ class_id: r.classId, member_no: r.memberNo, session_date: r.sessionDate, status: r.status || null, deleted_at: r.deletedAt });
    return out;
  }
  calendar() { return termCalendarFromStore(this.store.getTerms(), this.X); }
  /** scope 'term'|'all'|{from,to} 의 수업일(오름차순, 오늘까지). 일정 밖 날짜에 출결이 있으면 그 날짜도 넣는다(기록이 파일에서 숨지 않게). */
  async sessionDates(classId, scope = "term") {
    const c = this.store.getClass(classId);
    if (!c) return [];
    const cls = { id: c.id, day: c.day, recurrence: c.recurrence, anchorDate: c.anchor_date };
    const today = this.today;
    let from, to = today;
    if (scope && typeof scope === "object") { from = scope.from; if (scope.to && scope.to < to) to = scope.to; }
    else if (scope === "all") {
      const dates = this.store.attendanceRows({ scope: "all", classId, includeDeleted: true }).map((r) => r.sessionDate);
      from = [c.anchor_date, ...dates].filter((d) => this.X.validScheduleDate(d)).sort()[0] || isoAdd(today, -7 * 26);
    } else {
      const w = this.store.termWindow({ today, classId });
      from = w ? w.from : isoAdd(today, -7 * 26);
      if (w && w.to < to) to = w.to;
    }
    if (!this.X.validScheduleDate(from) || !this.X.validScheduleDate(to) || from > to) return [];
    const cal = this.calendar();
    const set = new Set();
    for (let a = from; a <= to; a = isoAdd(a, 365)) {          /* scheduleDatesBetween 은 400일 상한 — 해 단위로 잘라 잇는다 */
      const b = isoAdd(a, 364) < to ? isoAdd(a, 364) : to;
      for (const d of this.X.scheduleDatesBetween(cls, a, b, cal)) set.add(d);
    }
    for (const r of this.store.attendanceRows({ scope: { from, to }, classId })) set.add(r.sessionDate);
    return [...set].sort();
  }
  /** 파일에 남은 임시 키(tmp-…)가 그새 서버 번호를 받았으면(member.assigned) 그 번호로. audit 에서 찾는다 — pc-store 가 전용 조회를 내면 여기만 바꾼다. */
  async resolveTmpKeys(tmpKeys) {
    const out = new Map();
    const want = new Set(tmpKeys.filter((k) => isTmpMemberNo(k) && !this.store.getMember(k)));
    if (!want.size) return out;
    for (const a of this.store.recentAudit(10000)) {
      if (a.op !== "member.assigned" || !a.detail || !want.has(a.detail.tmpKey) || out.has(a.detail.tmpKey)) continue;
      if (this.store.getMember(a.key)) out.set(a.detail.tmpKey, a.key);
    }
    return out;
  }
  async getMeta(key) { return this.store.getMeta(key); }
  async setMeta(key, value) { this.store.setMeta(key, value); }

  /* ── 쓰기: 한 operation(planId) = 한 트랜잭션 + 멱등 ── */
  /** @returns {{replayed:boolean, result:{created:{classes:[{row,id}], members:[{row,tmpKey}]}, outbox:number}}} */
  async applyPlanOps(planId, ops, { actor = "excel", at = new Date().toISOString() } = {}) {
    return this.store.operation(planId, { device: this.device, actor, op: "excel.apply", key: "folder-sync", request: { ops } }, () => this._apply(ops, { actor, at }));
  }
  _apply(ops, { actor, at }) {
    const s = this.store, src = { source: "excel" };
    const created = { classes: [], members: [] };
    let outbox = 0;
    const enqueue = (kind, key, payload, baseRev = null) => { s.enqueueOutbox({ opId: randomUUID(), kind, key, payload, baseRev, createdAt: at }); outbox++; };
    const classRec = (rec) => ({ name: rec.name, day: rec.day, time: rec.time, place: rec.place || "", tch: rec.tch || "", mgr: rec.mgr || "", cap: rec.cap === "" || rec.cap === undefined ? null : rec.cap });
    const resolveClass = (o) => {
      if (o.classId) return o.classId;
      const cr = created.classes.find((x) => x.row === o.classRow);
      if (!cr) throw new Error("addEnrollment: classRow " + o.classRow + " 는 이 작업에서 만든 수업이 아닙니다");
      return cr.id;
    };
    const activate = (classId, memberNo, name) => {
      const r = s.upsertEnrollment({ classId, memberNo, status: "active" }, { ...src, actor, effective: at, reason: "excel" });
      /* 임시 번호(tmp-)의 등록은 member.new(classId 동봉)가 서버에서 회원+등록을 함께 만든다 — roster.upsert 를 따로 보내면
         서버가 tmp 번호를 거절한다(TMP_MEMBER_NO). 번호가 확정되면(member.assigned) 이 등록도 정식 번호로 바뀐다. */
      if (isTmpMemberNo(memberNo)) return;
      enqueue(OUTBOX_KIND.rosterUpsert, `${classId}|${memberNo}`, { name, status: "active" }, r.row && r.row.local_rev);
    };
    ops.forEach((o, row) => {
      switch (o.op) {
        case "upsertClass": {
          const rec = classRec(o.rec || {});
          if (!rec.name) throw new Error("upsertClass: 수업명 없음");
          if (o.id) {
            const prior = s.getClass(o.id);
            if (!prior) throw new Error("upsertClass: 없는 수업 " + o.id);
            if (prior.status === "ended") throw new Error("upsertClass: 종료된 수업 " + o.id);
            const r = s.upsertClass({ id: o.id, ...rec }, src);
            if (r.changed.length) enqueue(OUTBOX_KIND.classUpsert, o.id, { id: o.id, ...rec }, r.row.version);
          } else {
            const id = newClassId();
            const r = s.upsertClass({ id, ...rec, recurrence: "weekly", anchorDate: at.slice(0, 10) }, src);
            created.classes.push({ row, id });
            enqueue(OUTBOX_KIND.classUpsert, id, { id, ...rec, recurrence: "weekly", anchorDate: at.slice(0, 10) }, r.row.version);
          }
          break;
        }
        case "endClass": {
          const r = s.endClass(o.id, { ...src, endedAt: at, endedBy: actor });
          if (r.changed.length) enqueue(OUTBOX_KIND.classEnd, o.id, { requestedAt: at, requestedBy: actor }, r.row.version);
          break;
        }
        case "addEnrollment": {
          const classId = resolveClass(o);
          if (!s.getClass(classId)) throw new Error("addEnrollment: 없는 수업 " + classId);
          if (!o.name) throw new Error("addEnrollment: 이름 없음");
          let no = o.memberNo || "";
          if (!no) {
            no = this._newMember(o.name, { actor, at });
            created.members.push({ row, tmpKey: no });
            enqueue(OUTBOX_KIND.memberNew, no, { tmpKey: no, name: o.name, classId });   /* 서버 applyRoster 는 classId 가 있어야 등록까지 만든다 */
          } else if (!s.getMember(no)) {
            s.upsertMember({ memberNo: no, name: o.name }, src);          /* 번호를 사람이 적어 넣은 새 회원 — 번호는 그대로 쓴다(서버에 같은 번호가 없으면 push 가 거절한다) */
          }
          activate(classId, no, o.name);
          break;
        }
        case "setEnrollmentStatus": {
          if (o.status !== "inactive") throw new Error("setEnrollmentStatus: 폴더 동기화는 inactive 만 만든다");
          if (!s.getEnrollment(o.classId, o.memberNo)) throw new Error("setEnrollmentStatus: 없는 등록 " + o.classId + "|" + o.memberNo);
          const r = s.upsertEnrollment({ classId: o.classId, memberNo: o.memberNo, status: "inactive" }, { ...src, actor, effective: at, reason: "excel" });
          if (r.changed.length) enqueue(OUTBOX_KIND.rosterRemove, `${o.classId}|${o.memberNo}`, { removedAt: at }, r.row.local_rev);
          break;
        }
        case "renameMember": {
          if (!s.getMember(o.memberNo)) throw new Error("renameMember: 없는 회원 " + o.memberNo);
          const r = s.upsertMember({ memberNo: o.memberNo, name: o.name }, src);
          if (r.changed.length) for (const e of s.rosterRows({ statuses: ["active", "inactive", "waiting"], includeEnded: true }).filter((x) => x.memberNo === o.memberNo)) {
            enqueue(OUTBOX_KIND.rosterUpsert, `${e.classId}|${o.memberNo}`, { name: o.name, status: e.status }, r.row.version);
          }
          break;
        }
        case "setAttendance": {
          if (!this.X.ATT_OK.includes(o.status)) throw new Error("setAttendance: 상태 " + o.status);
          if (!s.getClass(o.classId)) throw new Error("setAttendance: 없는 수업 " + o.classId);
          const roundNo = roundNoFor(s, o.classId, o.memberNo, o.sessionDate);
          const r = s.setAttendance({ classId: o.classId, memberNo: o.memberNo, sessionDate: o.sessionDate, roundNo, status: o.status, recordedAt: at, recordedBy: actor }, src);
          /* prevStatus: 고치기 전 PC 가 알던 값 — 서버는 이 값과 지금 값이 같으면 C1 통지를 하지 않는다(웹이 그새 바꾼 게 아니므로). */
          if (r.changed.length) enqueue(OUTBOX_KIND.attendanceSet, r.key, { roundNo, status: o.status, recordedAt: at, recordedBy: actor, prevStatus: r.prior && !r.prior.deleted_at ? (r.prior.status ?? null) : null }, r.row.local_rev);
          break;
        }
        case "recordConflict": { this._conflict(o, at); break; }
        default: throw new Error("applyPlanOps: 모르는 op " + o.op);
      }
    });
    return { created, outbox };
  }
  /* ── pc-store API 가 바뀔 지점을 얇게 감싼 것 ── */
  /** 새 참여자: 임시 키 tmp-<uuid>. 서버가 번호를 주면 sync-client 가 assignMemberNo(tmpKey, memberNo) 를 부른다. */
  _newMember(name, { actor: _actor, at: _at }) {
    const tmp = TMP_PREFIX + randomUUID();
    this.store.upsertMember({ memberNo: tmp, name }, { source: "excel" });
    return tmp;
  }
  /** C3 에서 사람이 파일(=PC) 값을 고른 칸. chosen 어휘는 pc-store 의 'pc'|'web'. */
  _conflict(o, at) {
    this.store.recordConflict({ key: o.key, field: o.field, pcValue: o.pcValue, webValue: o.webValue, chosen: o.chosen === "file" ? "pc" : o.chosen, at });
  }
}
