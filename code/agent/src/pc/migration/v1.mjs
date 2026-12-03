// local-first v1 DB(agent/src/local-first/database.mjs 스키마) → PC 원본 v2 (설계 §4-3, migrate-legacy-local.mjs 의 틀).
//   programs → classes(id=code, tch=instructor, cap=capacity; 요일은 v1 에 없어 비움)
//   members → members(no→member_no, phone)
//   enrollment_events(seq 순) → enrollments + enrollment_events (cancelled → inactive)
//   sessions × attendance → attendance(session_date = starts 의 KST 날짜; present/absent/excused/unrecorded → 출석/결석/공결/NULL)
//   interventions → interventions(session 의 program·날짜, cancelled → 묘비)
// v1 파일은 읽기 전용으로 열고 해시로 불변을 확인한다. 전체가 operation('v1-import|파일해시') 하나 — 재실행은 건너뛴다.
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const STATUS = { present: '출석', absent: '결석', excused: '공결', unrecorded: null };
const ENROLL = { active: 'active', waiting: 'waiting', cancelled: 'inactive' };
const kstDate = iso => new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(0, 10);
const noop = () => {};

export async function fileHash(file) { return createHash('sha256').update(await fs.readFile(file)).digest('hex'); }

export async function importV1(store, v1File, { log = noop } = {}) {
  const hash = await fileHash(v1File);
  const db = new DatabaseSync(v1File, { readOnly: true });
  try {
    const one = (sql, ...a) => db.prepare(sql).get(...a), all = (sql, ...a) => db.prepare(sql).all(...a);
    const tables = new Set(all("SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name));
    for (const t of ['programs', 'members', 'enrollments', 'enrollment_events', 'sessions', 'attendance', 'interventions']) if (!tables.has(t)) throw new Error(`local-first v1 DB 가 아닙니다(표 ${t} 없음): ${v1File}`);
    const inst = one("SELECT value FROM meta WHERE key='institution'")?.value;
    if (inst !== store.institution) throw new Error(`v1 DB 의 기관(${inst ?? '없음'})이 원본 기관(${store.institution})과 다릅니다.`);
    const programs = all('SELECT * FROM programs ORDER BY code'), members = all('SELECT * FROM members ORDER BY no');
    const events = all('SELECT * FROM enrollment_events ORDER BY seq'), enrollments = all('SELECT * FROM enrollments');
    const sessions = new Map(all('SELECT * FROM sessions').map(s => [s.id, s]));
    const attendance = all('SELECT * FROM attendance ORDER BY session, member'), interventions = all('SELECT * FROM interventions ORDER BY created, id');
    const counts = { programs: programs.length, members: members.length, enrollments: enrollments.length, enrollmentEvents: events.length, sessions: sessions.size, attendance: attendance.length, interventions: interventions.length, attendanceSameDayCollisions: 0, cancelledSessionAttendance: 0 };
    log(`[이행] v1 DB 읽음 — 프로그램 ${counts.programs} · 회원 ${counts.members} · 등록 ${counts.enrollments} · 회차 ${counts.sessions} · 출석 ${counts.attendance} · 개입 ${counts.interventions}`);
    const op = store.operation(`v1-import|${hash.slice(0, 16)}`, { device: 'v1', actor: 'v1-migration', op: 'v1.import', key: v1File, request: { hash } }, st => {
      for (const p of programs) st.upsertClass({ id: p.code, name: p.name, time: p.time, place: p.place, tch: p.instructor, cap: p.capacity }, { source: 'bootstrap' });
      for (const m of members) st.upsertMember({ memberNo: m.no, name: m.name, phone: m.phone || null }, { source: 'bootstrap' });
      for (const e of events) st.upsertEnrollment({ classId: e.program, memberNo: e.member, status: ENROLL[e.status] || 'inactive' }, { source: 'bootstrap', effective: e.effective, actor: e.actor, reason: e.reason || null });
      for (const e of enrollments) { // 이력이 비었거나 어긋난 행도 최종 상태는 보장
        const want = ENROLL[e.status] || 'inactive';
        if (st.getEnrollment(e.program, e.member)?.status !== want) st.upsertEnrollment({ classId: e.program, memberNo: e.member, status: want }, { source: 'bootstrap', effective: e.effective, actor: 'v1-migration', reason: 'v1 최종 상태 보정' });
      }
      const seenDay = new Set();
      for (const a of attendance) {
        const s = sessions.get(a.session); if (!s) continue;
        if (s.status === 'cancelled') counts.cancelledSessionAttendance++;
        const date = kstDate(s.starts), k = `${s.program}|${a.member}|${date}`;
        if (seenDay.has(k)) counts.attendanceSameDayCollisions++; seenDay.add(k);
        st.setAttendance({ classId: s.program, memberNo: a.member, sessionDate: date, status: STATUS[a.status] ?? null, recordedAt: a.updated, recordedBy: a.actor }, { source: 'bootstrap' });
      }
      for (const i of interventions) {
        const s = sessions.get(i.session); if (!s) continue;
        let reasons = []; try { reasons = JSON.parse(i.reasons || '[]'); } catch { reasons = []; }
        st.recordIntervention({ id: i.id, classId: s.program, memberNo: i.member, sessionDate: kstDate(s.starts), action: i.action, reasons, recordedBy: i.actor, recordedAt: i.created }, { source: 'bootstrap' });
        if (i.cancelled) st.deleteIntervention(i.id, { deletedAt: i.created, deletedBy: i.actor });
      }
      st.setMeta('v1_imported_from', JSON.stringify({ file: v1File, hash, at: new Date().toISOString() }));
      return counts;
    });
    const after = await fileHash(v1File);
    if (after !== hash) throw new Error('이관 중 v1 DB 파일이 바뀌었습니다. 다른 프로그램을 끄고 다시 실행해 주세요.');
    log(`[이행] v1 → v2 ${op.replayed ? '(같은 파일로 이미 적용됨, 건너뜀)' : '적용 완료'}`);
    return { counts: op.result, replayed: op.replayed, hash };
  } finally { db.close(); }
}
