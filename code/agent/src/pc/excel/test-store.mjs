/*
 * 시험용 저장소 — **실제 PcStore(SQLite)** 위에 PcStoreExcelAdapter 를 얹고 seed/웹변경 흉내 메서드를 더한 것.
 * (2026-10-14 반려 재작업: 예전 인메모리 모조는 pc-store 와 의미가 어긋나 불일치를 못 잡았다 → 모조를 버리고 실물에 붙인다.)
 * 운영 코드가 아니다. agent/test/pc-excel*.test.mjs 만 쓴다.
 */
import { PcStoreExcelAdapter, loadPcStore } from "./store-adapter.mjs";

export class TestPcStore extends PcStoreExcelAdapter {
  /** @param opts.file ':memory:'(기본) 또는 임시 파일 경로 @param opts.terms TERM_CAL 모양 [{id,name,start,end,breaks:[{start,end}]}] (start_date/end_date 도 받음) @param opts.classOverrides {[classId]:{start,end,breaks}} */
  static async create({ file = ":memory:", institution = "test-inst", today = null, terms = [], classOverrides = {} } = {}) {
    const mod = await loadPcStore();
    const store = mod.openStore(file, institution);
    if (terms.length || Object.keys(classOverrides).length) store.putTerms({ terms: terms.map((t) => ({ id: t.id, name: t.name, start: t.start || t.start_date, end: t.end || t.end_date, breaks: t.breaks || [] })), classOverrides });
    return new TestPcStore(store, { today });
  }
  close() { this.store.close(); }
  /* ── seed(부트스트랩 흉내: source 'bootstrap') ── */
  seedClass(rec) {
    const id = rec.id;
    this.store.upsertClass({ id, name: rec.name, day: rec.day || "월", recurrence: rec.recurrence || "weekly", anchorDate: rec.anchor_date || rec.anchorDate || null, time: rec.time || "", place: rec.place || "", tch: rec.tch || "", mgr: rec.mgr || "", cap: rec.cap ?? null, term: rec.term || null }, { source: "bootstrap" });
    if (rec.status === "ended") this.store.endClass(id, { source: "bootstrap" });
    return id;
  }
  seedMember(memberNo, name, { phone = null } = {}) { this.store.upsertMember({ memberNo, name, phone }, { source: "bootstrap" }); }
  seedEnrollment(classId, memberNo, status = "active") { this.store.upsertEnrollment({ classId, memberNo, status }, { source: "bootstrap", effective: "2026-01-01" }); }
  seedAttendance(classId, memberNo, date, status, { deleted_at = null, recorded_by = "bootstrap" } = {}) {
    this.store.setAttendance({ classId, memberNo, sessionDate: date, status, recordedBy: recorded_by }, { source: "bootstrap" });
    if (deleted_at) this.store.clearAttendance({ classId, memberNo, sessionDate: date }, { source: "bootstrap", clearedAt: deleted_at });
  }
  /* ── 받은편지함(웹) 변경 흉내: source 'web' ── */
  webSetAttendance(classId, memberNo, date, status) { this.store.setAttendance({ classId, memberNo, sessionDate: date, status, recordedBy: "web" }, { source: "web" }); }
  webSetClassField(classId, field, value) { this.store.upsertClass({ id: classId, [field]: value }, { source: "web" }); }
  webSetEnrollmentStatus(classId, memberNo, status) { this.store.upsertEnrollment({ classId, memberNo, status }, { source: "web" }); }
  webRenameMember(memberNo, name) { this.store.upsertMember({ memberNo, name }, { source: "web" }); }
  /* ── 조회 단축(assert 용) ── */
  cls(id) { return this.store.getClass(id); }
  enr(classId, memberNo) { return this.store.getEnrollment(classId, memberNo); }
  att(classId, memberNo, date) { return this.store.getAttendance(classId, memberNo, date); }
  member(no) { return this.store.getMember(no); }
  outbox() { return this.store.pendingOutbox(1000); }
  conflicts() { return this.store.listConflicts(); }
  counts() { return this.store.counts(); }
}
