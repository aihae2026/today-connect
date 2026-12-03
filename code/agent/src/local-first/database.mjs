import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class CommandError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, text) => { throw new CommandError(code, text); };
const required = (v, max = 200) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) fail('invalid', '필수 입력값을 확인해 주세요.');
  return v.trim();
};
const stamp = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value))) fail('invalid', '적용 시각을 확인해 주세요.');
  return new Date(value).toISOString();
};
const schema = `
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS programs(code TEXT PRIMARY KEY,name TEXT NOT NULL,time TEXT NOT NULL,place TEXT NOT NULL,instructor TEXT NOT NULL,capacity INTEGER NOT NULL CHECK(capacity>=0),version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS members(no TEXT PRIMARY KEY,name TEXT NOT NULL,phone TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS enrollments(program TEXT REFERENCES programs(code),member TEXT REFERENCES members(no),status TEXT NOT NULL CHECK(status IN ('active','waiting','cancelled')),effective TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(program,member));
CREATE TABLE IF NOT EXISTS enrollment_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,program TEXT NOT NULL,member TEXT NOT NULL,status TEXT NOT NULL,effective TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL,FOREIGN KEY(program,member) REFERENCES enrollments(program,member));
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,program TEXT NOT NULL REFERENCES programs(code),starts TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('scheduled','cancelled')),version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS attendance(session TEXT REFERENCES sessions(id),member TEXT REFERENCES members(no),status TEXT NOT NULL CHECK(status IN ('present','absent','excused','unrecorded')),actor TEXT NOT NULL,updated TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(session,member));
CREATE TABLE IF NOT EXISTS interventions(id TEXT PRIMARY KEY,session TEXT REFERENCES sessions(id),member TEXT REFERENCES members(no),action TEXT NOT NULL,reasons TEXT NOT NULL,actor TEXT NOT NULL,created TEXT NOT NULL,cancelled INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,device TEXT NOT NULL,hash TEXT NOT NULL,result TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,operation TEXT NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS history_by_member ON enrollment_events(program,member,effective,seq);
`;

export class LocalDatabase {
  constructor(file, institution) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(schema);
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
    const prior = this.one("SELECT value FROM meta WHERE key='institution'");
    if (prior && prior.value !== institution) { this.db.close(); throw new Error('다른 기관의 DB입니다.'); }
    this.run("INSERT OR IGNORE INTO meta VALUES ('institution',?)", institution);
    this.run("INSERT OR IGNORE INTO meta VALUES ('schema','1')");
    if (file !== ':memory:') fs.chmodSync(file, 0o600);
    this.institution = institution;
  }
  one(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  run(sql, ...args) { return this.db.prepare(sql).run(...args); }
  close() { this.db.close(); }
  version(row, expected) { if ((row?.version || 0) !== expected) fail('conflict', '다른 작업에서 변경됐습니다. 새로 조회하고 다시 확인해 주세요.'); }
  programPermission(actor, program) {
    if (actor.role !== 'admin' && !actor.programs?.includes(program)) fail('forbidden', '이 프로그램의 권한이 없습니다.');
  }
  activeAt(program, member, at) {
    return this.one('SELECT status FROM enrollment_events WHERE program=? AND member=? AND effective<=? ORDER BY effective DESC,seq DESC LIMIT 1', program, member, at)?.status === 'active';
  }
  read(action, p, actor, { history = false } = {}) {
    if (action === 'catalog.read') {
      let programs = this.all(`SELECT p.*,COUNT(CASE WHEN e.status='active' THEN 1 END) participants,COUNT(CASE WHEN e.status='waiting' THEN 1 END) waiting FROM programs p LEFT JOIN enrollments e ON e.program=p.code GROUP BY p.code ORDER BY p.name`);
      if (actor.role !== 'admin') programs = programs.filter(p => actor.programs?.includes(p.code));
      programs = programs.map(p => ({ ...p, available: Math.max(0, p.capacity - p.participants - p.waiting) }));
      const members = actor.role === 'admin' ? this.all('SELECT * FROM members ORDER BY name LIMIT 2000') : [];
      return { programs, members, limit: 2000, memberCount: actor.role === 'admin' ? this.one('SELECT COUNT(*) n FROM members').n : 0 };
    }
    const program = required(p.program);
    this.programPermission(actor, program);
    if (action === 'program.read') {
      const rows = this.all(`SELECT e.*,m.name,m.phone FROM enrollments e JOIN members m ON m.no=e.member WHERE e.program=? ORDER BY m.name`, program);
      return {
        enrollments: rows.map(r => actor.role === 'admin' ? r : { ...r, phone: undefined }),
        sessions: this.all('SELECT * FROM sessions WHERE program=? ORDER BY starts DESC LIMIT 180', program),
        events: actor.role === 'admin' ? this.all('SELECT * FROM enrollment_events WHERE program=? ORDER BY seq DESC LIMIT 500', program) : [],
      };
    }
    if (action !== 'roster.read') fail('invalid', '지원하지 않는 조회입니다.');
    const session = this.one('SELECT * FROM sessions WHERE id=? AND program=?', required(p.session), program);
    if (!session) fail('invalid', '회차를 선택해 주세요.');
    const rows = this.all(`SELECT e.member,e.status registrationStatus,m.name,a.status attendance,a.version attendanceVersion FROM enrollments e JOIN members m ON m.no=e.member LEFT JOIN attendance a ON a.member=e.member AND a.session=? WHERE e.program=? AND ${history ? "EXISTS(SELECT 1 FROM enrollment_events h WHERE h.program=e.program AND h.member=e.member AND h.status='active')" : "e.status='active'"} ORDER BY m.name`, session.id, program);
    return { session, rows: rows.map(r => {
      const eligible = session.status !== 'cancelled' && this.activeAt(program, r.member, session.starts);
      return { ...r, attendanceVersion: r.attendanceVersion || 0, eligible, display: r.attendance || (eligible ? 'unrecorded' : session.status === 'cancelled' ? '휴강' : '참여 전·퇴록 기간') };
    }), interventions: actor.role === 'admin' ? this.all('SELECT i.*,m.name FROM interventions i JOIN members m ON m.no=i.member WHERE i.session=? ORDER BY i.created DESC', session.id) : [] };
  }
  execute(request, actor) {
    if (!actor || !['admin', 'teacher'].includes(actor.role)) fail('forbidden', '승인된 기기가 아닙니다.');
    const { action, payload: p = {} } = request;
    if (typeof action !== 'string') fail('invalid', '잘못된 요청입니다.');
    if (action.endsWith('.read')) return this.read(action, p, actor);
    const operationId = required(request.operationId, 80);
    const hash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.one('SELECT * FROM operations WHERE id=?', operationId);
      if (prior) {
        if (prior.device !== actor.id || prior.hash !== hash) fail('conflict', '이미 사용된 작업 번호입니다.');
        this.db.exec('COMMIT'); return JSON.parse(prior.result);
      }
      if (actor.role !== 'admin' && action !== 'attendance.record') fail('forbidden', '관리자 권한이 필요합니다.');
      const result = this.mutate(action, p, request.baseVersion, actor);
      const response = { status: 'committed', ...result };
      this.run('INSERT INTO operations VALUES (?,?,?,?)', operationId, actor.id, hash, JSON.stringify(response));
      this.run('INSERT INTO audit(operation,actor,action,at) VALUES (?,?,?,?)', operationId, actor.id, action, new Date().toISOString());
      this.db.exec('COMMIT'); return response;
    } catch (e) { this.db.exec('ROLLBACK'); if (e instanceof CommandError) throw e; fail('invalid', '자료 연결이나 입력값을 확인해 주세요.'); }
  }
  mutate(action, p, version, actor) {
    if (action === 'member.save') {
      const no = required(p.no), name = required(p.name), phone = typeof p.phone === 'string' ? p.phone.trim() : '';
      if (phone && !/^[+\d() -]{7,30}$/.test(phone)) fail('invalid', '연락처 형식을 확인해 주세요.');
      const row = this.one('SELECT * FROM members WHERE no=?', no); this.version(row, version);
      this.run('INSERT INTO members VALUES (?,?,?,1) ON CONFLICT(no) DO UPDATE SET name=excluded.name,phone=excluded.phone,version=members.version+1', no, name, phone);
      return { version: (row?.version || 0) + 1 };
    }
    if (action === 'program.save') {
      const code = required(p.code), name = required(p.name);
      if (!Number.isInteger(p.capacity) || p.capacity < 0 || p.capacity > 100000) fail('invalid', '정원을 확인해 주세요.');
      const row = this.one('SELECT * FROM programs WHERE code=?', code); this.version(row, version);
      if (this.one("SELECT COUNT(*) n FROM enrollments WHERE program=? AND status='active'", code).n > p.capacity) fail('conflict', '현재 참여인원보다 정원을 줄일 수 없습니다.');
      this.run('INSERT INTO programs VALUES (?,?,?,?,?,?,1) ON CONFLICT(code) DO UPDATE SET name=excluded.name,time=excluded.time,place=excluded.place,instructor=excluded.instructor,capacity=excluded.capacity,version=programs.version+1', code, name, required(p.time), required(p.place), required(p.instructor), p.capacity);
      return { version: (row?.version || 0) + 1 };
    }
    if (action === 'session.save') {
      this.programPermission(actor, required(p.program));
      const sessionId = required(p.id), starts = stamp(p.starts);
      const row = this.one('SELECT * FROM sessions WHERE id=?', sessionId); this.version(row, version);
      if (row && (row.program !== p.program || row.starts !== starts)) fail('conflict', '기존 회차의 프로그램·시각은 변경할 수 없습니다. 새 회차를 등록해 주세요.');
      if (!['scheduled', 'cancelled'].includes(p.status)) fail('invalid', '회차 상태를 확인해 주세요.');
      this.run('INSERT INTO sessions VALUES (?,?,?,?,1) ON CONFLICT(id) DO UPDATE SET status=excluded.status,version=sessions.version+1', sessionId, p.program, starts, p.status);
      return { version: (row?.version || 0) + 1 };
    }
    if (action === 'enrollment.change') {
      const program = required(p.program), member = required(p.member), effective = stamp(p.effective);
      if (Date.parse(effective) > Date.now()) fail('invalid', '미래 예약 변경은 지원하지 않습니다.');
      if (!['active', 'waiting', 'cancelled'].includes(p.status)) fail('invalid', '등록 상태를 확인해 주세요.');
      const row = this.one('SELECT * FROM enrollments WHERE program=? AND member=?', program, member); this.version(row, version);
      if (row?.status === p.status) fail('conflict', '이미 같은 등록 상태입니다.');
      if (row && effective <= row.effective) fail('invalid', '마지막 변경 이후의 적용 시각을 지정해 주세요.');
      if (!row && p.status === 'cancelled') fail('invalid', '등록 이력이 없습니다.');
      if (p.status === 'active') {
        const course = this.one('SELECT * FROM programs WHERE code=?', program);
        if (!course) fail('invalid', '프로그램을 확인해 주세요.');
        const count = this.one("SELECT COUNT(*) n FROM enrollments WHERE program=? AND status='active'", program).n;
        if (count >= course.capacity) fail('conflict', '정원이 찼습니다. 대기로 등록해 주세요.');
        const first = this.one("SELECT member FROM enrollments WHERE program=? AND status='waiting' ORDER BY effective,member LIMIT 1", program);
        if (first && first.member !== member) fail('conflict', '먼저 등록한 대기자의 참여 여부를 확인해 주세요.');
      }
      if (p.status !== 'active' && this.one('SELECT 1 FROM attendance a JOIN sessions s ON s.id=a.session WHERE s.program=? AND a.member=? AND s.starts>=? LIMIT 1', program, member, effective)) fail('conflict', '적용 시각 이후 출석 기록이 있습니다. 기록을 확인하고 시각을 조정해 주세요.');
      this.run('INSERT INTO enrollments VALUES (?,?,?,?,1) ON CONFLICT(program,member) DO UPDATE SET status=excluded.status,effective=excluded.effective,version=enrollments.version+1', program, member, p.status, effective);
      this.run('INSERT INTO enrollment_events(program,member,status,effective,actor,reason) VALUES (?,?,?,?,?,?)', program, member, p.status, effective, actor.id, String(p.reason || '').slice(0,500));
      return { version: (row?.version || 0) + 1 };
    }
    const session = this.one('SELECT * FROM sessions WHERE id=?', required(p.session));
    if (!session) fail('invalid', '회차를 확인해 주세요.');
    this.programPermission(actor, session.program);
    const member = required(p.member);
    if (!this.activeAt(session.program, member, session.starts)) fail('invalid', '해당 회차의 참여 대상이 아닙니다.');
    if (action === 'attendance.record') {
      if (session.status === 'cancelled') fail('invalid', '휴강 회차에는 출석을 입력할 수 없습니다.');
      if (!['present','absent','excused','unrecorded'].includes(p.status)) fail('invalid', '출석 상태를 확인해 주세요.');
      const row = this.one('SELECT * FROM attendance WHERE session=? AND member=?', session.id, member); this.version(row, version);
      this.run('INSERT INTO attendance VALUES (?,?,?,?,?,1) ON CONFLICT(session,member) DO UPDATE SET status=excluded.status,actor=excluded.actor,updated=excluded.updated,version=attendance.version+1', session.id, member, p.status, actor.id, new Date().toISOString());
      return { version: (row?.version || 0) + 1 };
    }
    if (action === 'intervention.create') {
      if (!['문자회신','유선연락','대면','보류','메모','이상없음'].includes(p.action)) fail('invalid', '조치를 선택해 주세요.');
      const reasons = p.reasons || [];
      if (!Array.isArray(reasons) || reasons.some(r => !['건강','입원','가족','이동','우울·고립','참여곤란'].includes(r))) fail('invalid', '사유 코드를 확인해 주세요.');
      this.run('INSERT INTO interventions VALUES (?,?,?,?,?,?,?,0,1)', required(p.id), session.id, member, p.action, JSON.stringify([...new Set(reasons)]), actor.id, new Date().toISOString());
      return { version: 1 };
    }
    if (action === 'intervention.cancel') {
      const row = this.one('SELECT * FROM interventions WHERE id=? AND session=? AND member=?', required(p.id), session.id, member);
      if (!row) fail('invalid', '개입 기록이 없습니다.');
      this.version(row, version);
      this.run('UPDATE interventions SET cancelled=1,version=version+1 WHERE id=?', p.id); return { version: row.version + 1 };
    }
    fail('invalid', '지원하지 않는 작업입니다.');
  }
}
