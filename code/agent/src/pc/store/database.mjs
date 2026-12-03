// PC 원본 저장소(SQLite, 스키마 v2). local-first/database.mjs 의 구조(작업ID 멱등 operations, 버전 충돌,
// BEGIN IMMEDIATE 트랜잭션, audit)를 가져와 부록 D 표에 맞춰 다시 짰다. local-first 폴더는 손대지 않는다.
//
// 원칙
//  - 물리 삭제 API 는 없다. 수업은 status='ended', 출결·개입은 deleted_at 묘비.
//  - 실명·전화는 평문(기관 PC 안). 파일 권한 0600 을 시도한다(Windows 에선 무효일 수 있다).
//  - 이 모듈은 "원시 연산"만 제공한다. 받은편지함 사건을 어떻게 반영할지(C1~C9 판정)는 sync-client 가 정한다.
//    각 upsert 는 반영 전 행(prior)·반영 후 행(row)·바뀐 칸(changed) 을 돌려주어 판정 재료를 준다.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DDL, PRAGMAS, SCHEMA_VERSION, TABLES, ATTENDANCE_STATUS, ENROLLMENT_STATUS, EVENT_SOURCE, INTERVENTION_SOURCE } from './schema.mjs';

export class StoreError extends Error {
  constructor(code, message, detail) { super(message); this.code = code; if (detail !== undefined) this.detail = detail; }
}
const fail = (code, text, detail) => { throw new StoreError(code, text, detail); };
const now = () => new Date().toISOString();
const text = (v, max = 500) => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') v = String(v);
  if (v.length > max) fail('invalid', '입력값이 너무 깁니다.', { max });
  return v;
};
const required = (v, max = 200) => {
  const s = text(v, max);
  if (!s || !s.trim()) fail('invalid', '필수 입력값을 확인해 주세요.');
  return s.trim();
};
const dateKey = v => {
  const s = required(v, 10);
  if (!/^\d{4}-\d\d-\d\d$/.test(s)) fail('invalid', '날짜는 YYYY-MM-DD 형식이어야 합니다.', { value: s });
  return s;
};
const oneOf = (v, list, label) => { if (!list.includes(v)) fail('invalid', `${label} 값을 확인해 주세요.`, { value: v, allowed: list }); return v; };
const int = v => (v === undefined || v === null || v === '' ? null : Number.isInteger(Number(v)) ? Number(v) : fail('invalid', '정수를 확인해 주세요.', { value: v }));
const json = v => (v === undefined || v === null ? null : JSON.stringify(v));
const parse = v => { try { return v == null ? null : JSON.parse(v); } catch { return null; } };
/**
 * 키 순서에 무관한 정규화 문자열 — 같은 작업ID 의 재전송이 같은 해시가 되게.
 *  - null 과 undefined 는 같게 본다(객체 칸이면 빠진 것과 같고, 배열 원소·최상위면 null).
 *  - 숫자 1 과 문자열 "1" 은 **다르게** 둔다(의미가 다를 수 있다). 서버 JSON 왕복에서 형이 바뀌는 사건은
 *    sync-client 가 canonicalizeEvent() 로 먼저 정규화해 넘긴다.
 *  - Date·Map·Set·함수·bigint 는 JSON 으로 안정 표현이 없으므로 invalid.
 */
export function canonical(value) {
  if (value === undefined || value === null) return 'null';
  const t = typeof value;
  if (t === 'function' || t === 'bigint' || t === 'symbol' || value instanceof Date || value instanceof Map || value instanceof Set || ArrayBuffer.isView(value)) fail('invalid', 'JSON 으로 표현할 수 없는 값은 멱등 해시에 쓸 수 없습니다.', { type: value?.constructor?.name || t });
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (t === 'object') return `{${Object.keys(value).sort().filter(k => value[k] !== undefined && value[k] !== null).map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
/**
 * 받은편지함 사건의 멱등 신원(identity) — `{opId, kind, key, payload}` 만 남기고(seq·createdAt·origin 제외),
 * 키 정렬·undefined 제거·null 보존한 새 객체. sync-client 는 operation(opId, {request: canonicalizeEvent(ev)}) 로 넘긴다.
 */
export function canonicalizeEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) fail('invalid', '사건은 객체여야 합니다.');
  const walk = v => {
    if (v === undefined) return undefined;
    if (v === null) return null;
    const t = typeof v;
    if (t === 'function' || t === 'bigint' || t === 'symbol' || v instanceof Date || v instanceof Map || v instanceof Set || ArrayBuffer.isView(v)) fail('invalid', 'JSON 으로 표현할 수 없는 값이 사건에 있습니다.', { type: v?.constructor?.name || t });
    if (Array.isArray(v)) return v.map(x => { const y = walk(x); return y === undefined ? null : y; });
    if (t === 'object') { const o = {}; for (const k of Object.keys(v).sort()) { const y = walk(v[k]); if (y !== undefined) o[k] = y; } return o; }
    return v;
  };
  return walk({ opId: event.opId, kind: event.kind, key: event.key, payload: event.payload });
}
export const hashOf = value => createHash('sha256').update(canonical(value)).digest('hex');
/** 두 행에서 값이 다른 칸 목록(비교 대상 칸만). */
export function changedFields(prior, next, fields) {
  if (!prior) return fields.filter(f => next[f] !== undefined && next[f] !== null);
  return fields.filter(f => next[f] !== undefined && (prior[f] ?? null) !== (next[f] ?? null));
}
const attKey = (classId, memberNo, sessionDate) => `${classId}|${memberNo}|${sessionDate}`;

const CLASS_FIELDS = ['name','term','day','recurrence','anchor_date','time','start_time','end_time','place','tch','mgr','cap'];
const MEMBER_FIELDS = ['name','name_broken','phone','opt_out'];
/** camelCase 입력(classId, sessionDate, …)을 snake_case 열 이름으로. 이미 snake 면 그대로. */
const snake = obj => { const out = {}; for (const [k, v] of Object.entries(obj || {})) out[k.replace(/[A-Z]/g, c => '_' + c.toLowerCase())] = v; return out; };

/** 원본 DB 를 연다. 없으면 부록 D 로 만들고, v1(local-first) DB 면 열지 않고 'migration_required' 로 거절한다. */
export function openStore(file, institution, { readOnly = false } = {}) {
  return new PcStore(file, institution, { readOnly });
}

export class PcStore {
  constructor(file, institution, { readOnly = false } = {}) {
    this.institution = required(institution, 40);
    this.file = file;
    this.permissionWarning = null;
    const fresh = file === ':memory:' || !fs.existsSync(file);
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (readOnly && fresh) fail('missing', '원본 DB 파일이 없습니다.', { file });
    this.db = new DatabaseSync(file, readOnly ? { readOnly: true } : {});
    this.depth = 0;
    try {
      if (!readOnly) this.db.exec(PRAGMAS); else this.db.exec('PRAGMA busy_timeout=5000;');
      const userVersion = this._one('PRAGMA user_version').user_version;
      const tables = new Set(this._all("SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name));
      if (tables.size === 0 && userVersion === 0) {
        if (readOnly) fail('missing', '원본 DB 가 비어 있습니다.', { file });
        this.db.exec('BEGIN IMMEDIATE');
        try {
          this.db.exec(DDL);
          this._run("INSERT INTO meta VALUES ('institution',?)", this.institution);
          this._run("INSERT INTO meta VALUES ('schema',?)", String(SCHEMA_VERSION));
          this._run('INSERT INTO inbox_cursor(id,last_seq,acked_seq) VALUES (1,0,0)');
          this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
          this.db.exec('COMMIT');
        } catch (e) { this.db.exec('ROLLBACK'); throw e; }
      } else {
        const metaSchema = tables.has('meta') ? this._one("SELECT value FROM meta WHERE key='schema'")?.value : null;
        const looksV1 = tables.has('programs') || tables.has('sessions') || metaSchema === '1';
        if (userVersion !== SCHEMA_VERSION || looksV1 || !TABLES.every(t => tables.has(t))) {
          if (looksV1 || userVersion < SCHEMA_VERSION) fail('migration_required', '이전 판(local-first v1) 원본입니다. 이행 절차(migrate-to-pc-original)를 먼저 실행해 주세요.', { file, userVersion, metaSchema });
          fail('schema_mismatch', '이 프로그램이 모르는 원본 판입니다. 프로그램을 최신으로 갱신해 주세요.', { file, userVersion, expected: SCHEMA_VERSION });
        }
        const prior = this._one("SELECT value FROM meta WHERE key='institution'")?.value;
        if (prior !== this.institution) fail('institution_mismatch', '다른 기관의 원본 DB 입니다.', { file, institution: prior });
      }
    } catch (e) { this.db.close(); throw e; }
    if (file !== ':memory:' && !readOnly) {
      try { fs.chmodSync(file, 0o600); } catch (e) { this.permissionWarning = e.message; }
      if (process.platform === 'win32') this.permissionWarning = 'Windows 에서는 chmod 0600 이 적용되지 않습니다. 폴더 ACL 로 보호해 주세요.';
    }
  }
  // ── 저수준 ─────────────────────────────────────────────────────────────
  /** 저수준(내부·테스트용). 공개 API 가 아니다 — 다른 담당은 아래 upsert/조회 함수를 쓴다. */
  _one(sql, ...args) { return this.db.prepare(sql).get(...args); }
  _all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  _run(sql, ...args) { return this.db.prepare(sql).run(...args); }
  close() { if (this.db.isOpen) this.db.close(); }
  get isOpen() { return this.db.isOpen; }
  /** BEGIN IMMEDIATE … COMMIT. 중첩이면 SAVEPOINT. 예외 시 전부 되돌리고 다시 던진다. */
  transaction(fn) {
    const nested = this.depth > 0, sp = `sp${this.depth}`;
    this.db.exec(nested ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE'); // 실패하면 depth 를 건드리지 않는다
    this.depth++;
    try {
      const out = fn(this);
      this.db.exec(nested ? `RELEASE ${sp}` : 'COMMIT'); // COMMIT 자체가 실패(지연 FK 등)해도 아래 catch 가 되돌린다
      return out;
    } catch (e) {
      try { this.db.exec(nested ? `ROLLBACK TO ${sp}; RELEASE ${sp}` : 'ROLLBACK'); } catch { /* 이미 닫힌 트랜잭션 */ }
      throw e;
    } finally { this.depth = Math.max(0, this.depth - 1); } // 증감은 여기서 한 번만
  }
  /**
   * 작업ID 멱등. 같은 id·같은 request 면 fn 을 다시 실행하지 않고 이전 결과를 돌려준다(값을 덮지 않음).
   * 같은 id·다른 request 면 'conflict'. 전체가 한 트랜잭션이고 audit 한 줄을 남긴다.
   * @returns {{replayed:boolean, result:any}}
   */
  operation(operationId, { device = 'pc', actor = device, op = 'op', key = null, request = null } = {}, fn) {
    const id = required(operationId, 80), hash = hashOf(request ?? { op, key });
    return this.transaction(() => {
      const prior = this._one('SELECT * FROM operations WHERE id=?', id);
      if (prior) {
        if (prior.hash !== hash) fail('conflict', '이미 사용된 작업 번호입니다(내용이 다름).', { operationId: id, device: prior.device });
        return { replayed: true, result: parse(prior.result) };
      }
      const result = fn(this) ?? null;
      this._run('INSERT INTO operations VALUES (?,?,?,?,?)', id, text(device, 80), hash, JSON.stringify(result), now());
      this.audit(actor, op, key, { operationId: id });
      return { replayed: false, result };
    });
  }
  hasOperation(operationId) { return !!this._one('SELECT 1 FROM operations WHERE id=?', operationId); }
  audit(actor, op, key, detail) {
    this._run('INSERT INTO audit(at,actor,op,key,detail) VALUES (?,?,?,?,?)', now(), text(actor, 80) || 'pc', required(op, 80), text(key, 300), json(detail));
  }
  recentAudit(limit = 100) { return this._all('SELECT * FROM audit ORDER BY seq DESC LIMIT ?', limit).map(r => ({ ...r, detail: parse(r.detail) })); }
  // ── meta ───────────────────────────────────────────────────────────────
  getMeta(key) { return this._one('SELECT value FROM meta WHERE key=?', key)?.value ?? null; }
  setMeta(key, value) {
    if (key === 'institution' || key === 'schema') fail('forbidden', '기관·스키마 표식은 바꿀 수 없습니다.');
    this._run('INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', required(key, 80), value == null ? null : String(value));
  }
  // ── 버전 충돌 검출 ───────────────────────────────────────────────────────
  /** 기대 버전과 다르면 'conflict' (현재 행을 detail 로). classes·members 는 version, 나머지는 local_rev. */
  version(row, expected) {
    if (expected === undefined || expected === null) return;
    const current = row ? (row.version ?? row.local_rev ?? 0) : 0;
    if (current !== expected) fail('conflict', '다른 작업에서 변경됐습니다. 새로 조회하고 다시 확인해 주세요.', { expected, current, row: row || null });
  }
  /**
   * rev 표식. **local_rev = 이 행의 변경 횟수(모든 출처가 +1) = 출결·등록의 버전**(부록 D 에 version 열이 없어 local_rev 가 그 역할).
   * dirty 는 PC 발(pc·excel) 변경이 아직 서버에 안 올라갔다는 표식, server_rev 는 서버가 알려 준 행 버전.
   */
  static revs(prior, source, serverRev, bump = true) {
    const local = source === 'pc' || source === 'excel';
    return {
      local_rev: (prior?.local_rev || 0) + (bump ? 1 : 0),
      dirty: local ? 1 : (prior?.dirty || 0),
      server_rev: serverRev ?? prior?.server_rev ?? null,
    };
  }
  /** push 가 서버에 반영된 뒤: dirty 를 내리고 server_rev 를 기록한다. */
  markSynced(kind, key, serverRev = null, stamp = null) {
    const k = typeof key === 'string' ? key.split('|') : key;
    if (kind === 'class') return this._run('UPDATE classes SET dirty=0, server_rev=COALESCE(?,server_rev) WHERE id=?', serverRev, k[0]).changes;
    if (kind === 'member') return this._run('UPDATE members SET dirty=0, server_rev=COALESCE(?,server_rev) WHERE member_no=?', serverRev, k[0]).changes;
    if (kind === 'enrollment') return this._run('UPDATE enrollments SET dirty=0, server_rev=COALESCE(?,server_rev) WHERE class_id=? AND member_no=?', serverRev, k[0], k[1]).changes;
    if (kind === 'attendance' && stamp?.recordedAt) return this._run('UPDATE attendance SET dirty=0, server_rev=COALESCE(?,server_rev), recorded_at=?, recorded_by=? WHERE class_id=? AND member_no=? AND session_date=?', serverRev, text(stamp.recordedAt, 40), text(stamp.recordedBy, 80), k[0], k[1], k[2]).changes;
    if (kind === 'attendance') return this._run('UPDATE attendance SET dirty=0, server_rev=COALESCE(?,server_rev) WHERE class_id=? AND member_no=? AND session_date=?', serverRev, k[0], k[1], k[2]).changes;
    fail('invalid', '알 수 없는 종류입니다.', { kind });
  }
  // ── 수업 ───────────────────────────────────────────────────────────────
  getClass(id) { return this._one('SELECT * FROM classes WHERE id=?', id) || null; }
  /** @returns {{prior, row, changed:string[]}} */
  upsertClass(input, { source = 'pc', expectVersion, serverRev } = {}) {
    oneOf(source, EVENT_SOURCE, '출처');
    const p = snake(input), id = required(p.id, 40);
    const prior = this.getClass(id); this.version(prior, expectVersion);
    const next = { name: prior ? text(p.name, 200) ?? prior.name : required(p.name, 200), term: text(p.term, 80), day: text(p.day, 40), recurrence: text(p.recurrence, 40), anchor_date: text(p.anchor_date, 10),
      time: text(p.time, 40), start_time: text(p.start_time, 10), end_time: text(p.end_time, 10), place: text(p.place, 200), tch: text(p.tch, 100), mgr: text(p.mgr, 100), cap: int(p.cap) };
    const merged = { ...prior, ...Object.fromEntries(Object.entries(next).filter(([k, v]) => v !== null || !prior || p[k] !== undefined)) };
    const changed = changedFields(prior, merged, CLASS_FIELDS);
    const r = PcStore.revs(prior, source, serverRev, !prior || changed.length > 0);
    if (!prior) {
      this._run('INSERT INTO classes(id,name,term,day,recurrence,anchor_date,time,start_time,end_time,place,tch,mgr,cap,server_rev,local_rev,dirty,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)',
        id, ...CLASS_FIELDS.map(f => merged[f] ?? null), r.server_rev, r.local_rev, r.dirty);
    } else if (changed.length || serverRev !== undefined) {
      this._run(`UPDATE classes SET ${CLASS_FIELDS.map(f => `${f}=?`).join(',')}, server_rev=?, local_rev=?, dirty=?, version=version+? WHERE id=?`,
        ...CLASS_FIELDS.map(f => merged[f] ?? null), r.server_rev, r.local_rev, r.dirty, changed.length ? 1 : 0, id);
    }
    return { prior, row: this.getClass(id), changed };
  }
  /** 수업 종료(웹 삭제의 원본 표현). 물리 삭제 없음. 이미 종료면 그대로(멱등). */
  endClass(id, { endedAt = now(), endedBy = null, source = 'web', expectVersion } = {}) {
    const prior = this.getClass(required(id, 40));
    if (!prior) fail('missing', '수업이 없습니다.', { id });
    this.version(prior, expectVersion);
    if (prior.status !== 'ended') {
      const r = PcStore.revs(prior, source);
      this._run("UPDATE classes SET status='ended', ended_at=?, ended_by=?, local_rev=?, dirty=?, version=version+1 WHERE id=?", endedAt, text(endedBy, 80), r.local_rev, r.dirty, id);
    }
    return { prior, row: this.getClass(id), changed: prior.status !== 'ended' ? ['status'] : [] };
  }
  /** 종료 취소(class.end.cancel). */
  reopenClass(id, { source = 'web' } = {}) {
    const prior = this.getClass(required(id, 40));
    if (!prior) fail('missing', '수업이 없습니다.', { id });
    if (prior.status === 'ended') {
      const r = PcStore.revs(prior, source);
      this._run("UPDATE classes SET status='active', ended_at=NULL, ended_by=NULL, local_rev=?, dirty=?, version=version+1 WHERE id=?", r.local_rev, r.dirty, id);
    }
    return { prior, row: this.getClass(id), changed: prior.status === 'ended' ? ['status'] : [] };
  }
  listClasses({ includeEnded = false } = {}) {
    return this._all(`SELECT * FROM classes ${includeEnded ? '' : "WHERE status='active'"} ORDER BY name, id`);
  }
  // ── 회원 ───────────────────────────────────────────────────────────────
  getMember(memberNo) { return this._one('SELECT * FROM members WHERE member_no=?', memberNo) || null; }
  upsertMember(input, { source = 'pc', expectVersion, serverRev } = {}) {
    oneOf(source, EVENT_SOURCE, '출처');
    const p = snake(input), no = required(p.member_no, 40);
    const prior = this.getMember(no); this.version(prior, expectVersion);
    const next = { name: prior ? text(p.name, 100) ?? prior.name : required(p.name, 100),
      name_broken: p.name_broken === undefined ? (prior?.name_broken ?? 0) : (p.name_broken ? 1 : 0),
      phone: p.phone === undefined ? (prior?.phone ?? null) : text(p.phone, 30),
      opt_out: p.opt_out === undefined ? (prior?.opt_out ?? 0) : (p.opt_out ? 1 : 0) };
    const changed = changedFields(prior, next, MEMBER_FIELDS);
    const r = PcStore.revs(prior, source, serverRev, !prior || changed.length > 0);
    if (!prior) this._run('INSERT INTO members(member_no,name,name_broken,phone,opt_out,server_rev,local_rev,dirty,version) VALUES (?,?,?,?,?,?,?,?,1)', no, next.name, next.name_broken, next.phone, next.opt_out, r.server_rev, r.local_rev, r.dirty);
    else if (changed.length || serverRev !== undefined) this._run('UPDATE members SET name=?,name_broken=?,phone=?,opt_out=?,server_rev=?,local_rev=?,dirty=?,version=version+? WHERE member_no=?', next.name, next.name_broken, next.phone, next.opt_out, r.server_rev, r.local_rev, r.dirty, changed.length ? 1 : 0, no);
    return { prior, row: this.getMember(no), changed };
  }
  /**
   * member.assigned: 임시 키(tmp-…) 를 서버가 정한 회원번호로 바꾼다. 등록·이력·출결·결석계·개입·메모·대처의 키도 함께.
   * 대상 번호에 이미 행이 있으면 onExisting:'fail'(기본) → StoreError('conflict', detail.collisions).
   * onExisting:'merge' → 대상 행은 덮지 않는다. 겹치는 tmp 출결은 묘비(deleted_by='merged'), 겹치는 tmp 등록은 inactive 로 두고
   * 겹치지 않는 행만 옮긴다. tmp 회원 행은 남는다(물리 삭제 없음; 명단엔 활성 등록이 없어 안 보인다).
   */
  assignMemberNo(tmpKey, memberNo, { onExisting = 'fail', actor = 'server' } = {}) {
    const from = required(tmpKey, 60), to = required(memberNo, 40);
    oneOf(onExisting, ['fail', 'merge'], 'onExisting');
    if (from === to) return { changes: 0, merged: false, collisions: {} };
    if (!this.getMember(from)) fail('missing', '임시 회원이 없습니다.', { tmpKey: from });
    const collisions = {
      members: this.getMember(to) ? 1 : 0,
      enrollments: this._one('SELECT COUNT(*) n FROM enrollments a JOIN enrollments b ON a.class_id=b.class_id WHERE a.member_no=? AND b.member_no=?', from, to).n,
      attendance: this._one('SELECT COUNT(*) n FROM attendance a JOIN attendance b ON a.class_id=b.class_id AND a.session_date=b.session_date WHERE a.member_no=? AND b.member_no=?', from, to).n,
      absence_notices: this._one('SELECT COUNT(*) n FROM absence_notices a JOIN absence_notices b ON a.class_id=b.class_id AND a.session_date=b.session_date WHERE a.member_no=? AND b.member_no=?', from, to).n,
    };
    const any = Object.values(collisions).some(n => n > 0);
    if (any && onExisting === 'fail') fail('conflict', '대상 회원번호에 이미 행이 있습니다.', { tmpKey: from, memberNo: to, collisions });
    return this.transaction(() => {
      this.db.exec('PRAGMA defer_foreign_keys=ON');
      let changes = 0;
      if (!collisions.members) changes += this._run('UPDATE members SET member_no=? WHERE member_no=?', to, from).changes;
      // 겹치는 tmp 행은 묘비·inactive 로 남기고(대상 행을 덮지 않음), 나머지만 옮긴다
      changes += this._run("UPDATE attendance SET deleted_at=COALESCE(deleted_at,?), deleted_by=COALESCE(deleted_by,'merged') WHERE member_no=? AND EXISTS(SELECT 1 FROM attendance b WHERE b.member_no=? AND b.class_id=attendance.class_id AND b.session_date=attendance.session_date)", now(), from, to).changes;
      changes += this._run('UPDATE attendance SET member_no=? WHERE member_no=? AND NOT EXISTS(SELECT 1 FROM attendance b WHERE b.member_no=? AND b.class_id=attendance.class_id AND b.session_date=attendance.session_date)', to, from, to).changes;
      for (const e of this._all('SELECT class_id, status FROM enrollments WHERE member_no=? AND EXISTS(SELECT 1 FROM enrollments b WHERE b.member_no=? AND b.class_id=enrollments.class_id)', from, to)) {
        if (e.status !== 'inactive') { this._run("UPDATE enrollments SET status='inactive', local_rev=local_rev+1 WHERE class_id=? AND member_no=?", e.class_id, from); this._run("INSERT INTO enrollment_events(class_id,member_no,status,effective,actor,source,reason) VALUES (?,?,'inactive',?,?,'pc','merged')", e.class_id, from, now(), text(actor, 80)); changes++; }
      }
      changes += this._run('UPDATE enrollments SET member_no=? WHERE member_no=? AND NOT EXISTS(SELECT 1 FROM enrollments b WHERE b.member_no=? AND b.class_id=enrollments.class_id)', to, from, to).changes;
      changes += this._run('UPDATE enrollment_events SET member_no=? WHERE member_no=? AND NOT EXISTS(SELECT 1 FROM enrollments e WHERE e.member_no=? AND e.class_id=enrollment_events.class_id)', to, from, from).changes;
      changes += this._run('UPDATE absence_notices SET member_no=? WHERE member_no=? AND NOT EXISTS(SELECT 1 FROM absence_notices b WHERE b.member_no=? AND b.class_id=absence_notices.class_id AND b.session_date=absence_notices.session_date)', to, from, to).changes;
      for (const t of ['interventions','memos','analysis_actions']) changes += this._run(`UPDATE ${t} SET member_no=? WHERE member_no=?`, to, from).changes;
      this.audit(actor, 'member.assigned', to, { tmpKey: from, merged: any, collisions });
      return { changes, merged: any, collisions };
    });
  }
  listMembers() { return this._all('SELECT * FROM members ORDER BY name, member_no'); }
  // ── 등록 ───────────────────────────────────────────────────────────────
  getEnrollment(classId, memberNo) { return this._one('SELECT * FROM enrollments WHERE class_id=? AND member_no=?', classId, memberNo) || null; }
  /** 등록 상태를 바꾸고 enrollment_events 에 이력을 남긴다(상태가 같으면 이력 없음). */
  upsertEnrollment(input, { source = 'pc', effective = now(), actor = null, reason = null, expectVersion, serverRev } = {}) {
    oneOf(source, EVENT_SOURCE, '출처');
    const p = snake(input), classId = required(p.class_id, 40), memberNo = required(p.member_no, 60), status = oneOf(p.status, ENROLLMENT_STATUS, '등록 상태');
    const prior = this.getEnrollment(classId, memberNo); this.version(prior, expectVersion);
    const changed = prior?.status === status ? [] : ['status'];
    const r = PcStore.revs(prior, source, serverRev, !prior || changed.length > 0);
    if (!prior) this._run('INSERT INTO enrollments(class_id,member_no,status,server_rev,local_rev,dirty) VALUES (?,?,?,?,?,?)', classId, memberNo, status, r.server_rev, r.local_rev, r.dirty);
    else if (changed.length || serverRev !== undefined) this._run('UPDATE enrollments SET status=?,server_rev=?,local_rev=?,dirty=? WHERE class_id=? AND member_no=?', status, r.server_rev, r.local_rev, r.dirty, classId, memberNo);
    if (changed.length) this._run('INSERT INTO enrollment_events(class_id,member_no,status,effective,actor,source,reason) VALUES (?,?,?,?,?,?,?)', classId, memberNo, status, effective, text(actor, 80), source, text(reason, 500));
    return { prior, row: this.getEnrollment(classId, memberNo), changed };
  }
  /** roster.remove 의 원본 표현 — 물리 삭제가 아니라 inactive. */
  removeEnrollment(classId, memberNo, opts = {}) {
    if (!this.getEnrollment(classId, memberNo)) return { prior: null, row: null, changed: [] };
    return this.upsertEnrollment({ classId, memberNo, status: 'inactive' }, { ...opts, source: opts.source || 'web' });
  }
  enrollmentHistory(classId, memberNo) { return this._all('SELECT * FROM enrollment_events WHERE class_id=? AND member_no=? ORDER BY effective, seq', classId, memberNo); }
  /** 해당 시점에 활성 등록이었는가(local-first activeAt 개념). */
  activeAt(classId, memberNo, at) {
    return this._one('SELECT status FROM enrollment_events WHERE class_id=? AND member_no=? AND effective<=? ORDER BY effective DESC, seq DESC LIMIT 1', classId, memberNo, at)?.status === 'active';
  }
  // ── 출결 ───────────────────────────────────────────────────────────────
  getAttendance(classId, memberNo, sessionDate) { return this._one('SELECT * FROM attendance WHERE class_id=? AND member_no=? AND session_date=?', classId, memberNo, sessionDate) || null; }
  /** 출결 기록(묘비가 있으면 되살리며 덮는다). status null 은 "미체크 칸". */
  setAttendance(input, { source = 'pc', expectVersion, serverRev } = {}) {
    oneOf(source, EVENT_SOURCE, '출처');
    const p = snake(input), classId = required(p.class_id, 40), memberNo = required(p.member_no, 60), sessionDate = dateKey(p.session_date);
    const status = p.status == null || p.status === '' ? null : oneOf(p.status, ATTENDANCE_STATUS, '출결 상태');
    const prior = this.getAttendance(classId, memberNo, sessionDate); this.version(prior, expectVersion);
    const next = { round_no: p.round_no === undefined ? (prior?.round_no ?? null) : int(p.round_no), status, recorded_at: text(p.recorded_at, 40) ?? (status === prior?.status ? prior?.recorded_at ?? null : now()), recorded_by: text(p.recorded_by, 80) ?? prior?.recorded_by ?? null, deleted_at: null, deleted_by: null };
    const changed = changedFields(prior, next, ['status','round_no','recorded_by','deleted_at']);
    const r = PcStore.revs(prior, source, serverRev, !prior || changed.length > 0);
    if (!prior) this._run('INSERT INTO attendance(class_id,member_no,session_date,round_no,status,recorded_at,recorded_by,server_rev,local_rev,dirty) VALUES (?,?,?,?,?,?,?,?,?,?)', classId, memberNo, sessionDate, next.round_no, status, next.recorded_at, next.recorded_by, r.server_rev, r.local_rev, r.dirty);
    else if (changed.length || serverRev !== undefined) this._run('UPDATE attendance SET round_no=?,status=?,recorded_at=?,recorded_by=?,deleted_at=NULL,deleted_by=NULL,server_rev=?,local_rev=?,dirty=? WHERE class_id=? AND member_no=? AND session_date=?', next.round_no, status, next.recorded_at, next.recorded_by, r.server_rev, r.local_rev, r.dirty, classId, memberNo, sessionDate);
    return { prior, row: this.getAttendance(classId, memberNo, sessionDate), changed, key: attKey(classId, memberNo, sessionDate) };
  }
  /** attendance.clear 의 원본 표현 — 묘비(deleted_at). 행이 없으면 아무 것도 안 한다. */
  clearAttendance(input, { source = 'web', clearedAt = now(), clearedBy = null, expectVersion } = {}) {
    oneOf(source, EVENT_SOURCE, '출처');
    const p = snake(input), classId = required(p.class_id, 40), memberNo = required(p.member_no, 60), sessionDate = dateKey(p.session_date);
    const prior = this.getAttendance(classId, memberNo, sessionDate); this.version(prior, expectVersion);
    if (!prior) return { prior: null, row: null, changed: [], key: attKey(classId, memberNo, sessionDate) };
    if (!prior.deleted_at) {
      const r = PcStore.revs(prior, source);
      this._run('UPDATE attendance SET deleted_at=?,deleted_by=?,local_rev=?,dirty=? WHERE class_id=? AND member_no=? AND session_date=?', clearedAt, text(clearedBy, 80), r.local_rev, r.dirty, classId, memberNo, sessionDate);
    }
    return { prior, row: this.getAttendance(classId, memberNo, sessionDate), changed: prior.deleted_at ? [] : ['deleted_at'], key: attKey(classId, memberNo, sessionDate) };
  }
  /** C5 되살림(attendance.restore): 묘비만 걷는다. */
  restoreAttendance(input, { source = 'pc' } = {}) {
    const p = snake(input), classId = required(p.class_id, 40), memberNo = required(p.member_no, 60), sessionDate = dateKey(p.session_date);
    const prior = this.getAttendance(classId, memberNo, sessionDate);
    if (!prior) fail('missing', '출결 행이 없습니다.', { classId, memberNo, sessionDate });
    if (prior.deleted_at) {
      const r = PcStore.revs(prior, source);
      this._run('UPDATE attendance SET deleted_at=NULL,deleted_by=NULL,local_rev=?,dirty=? WHERE class_id=? AND member_no=? AND session_date=?', r.local_rev, r.dirty, classId, memberNo, sessionDate);
    }
    return { prior, row: this.getAttendance(classId, memberNo, sessionDate), changed: prior.deleted_at ? ['deleted_at'] : [], key: attKey(classId, memberNo, sessionDate) };
  }
  upsertAbsenceNotice({ classId, memberNo, sessionDate, submittedAt = null, method = null }) {
    this._run('INSERT INTO absence_notices VALUES (?,?,?,?,?) ON CONFLICT(class_id,member_no,session_date) DO UPDATE SET submitted_at=excluded.submitted_at, method=excluded.method', required(classId, 40), required(memberNo, 60), dateKey(sessionDate), text(submittedAt, 40), text(method, 40));
  }
  // ── 개입·메모·대처 ──────────────────────────────────────────────────────
  getIntervention(id) { const r = this._one('SELECT * FROM interventions WHERE id=?', id); return r ? { ...r, reasons: parse(r.reasons) || [] } : null; }
  /** 개입 기록(서버 무보관 — 여기가 유일한 원본). 같은 id 면 값을 덮지 않고 기존 행을 돌려준다. */
  recordIntervention(input, { source = 'pc' } = {}) {
    oneOf(source, INTERVENTION_SOURCE, '출처');
    const p = snake(input), id = required(p.id, 80);
    const prior = this.getIntervention(id);
    if (prior) return { prior, row: prior, changed: [] };
    const reasons = Array.isArray(p.reasons) ? [...new Set(p.reasons.map(x => required(x, 40)))] : [];
    this._run('INSERT INTO interventions(id,class_id,member_no,session_date,action,reasons,recorded_by,recorded_at,source) VALUES (?,?,?,?,?,?,?,?,?)',
      id, required(p.class_id, 40), required(p.member_no, 60), dateKey(p.session_date), required(p.action, 40), JSON.stringify(reasons), required(p.recorded_by, 80), text(p.recorded_at, 40) || now(), source);
    return { prior: null, row: this.getIntervention(id), changed: ['id'] };
  }
  /** 취소 표시(묘비). 물리 삭제 없음. */
  deleteIntervention(id, { deletedAt = now(), deletedBy = null } = {}) {
    const prior = this.getIntervention(required(id, 80));
    if (!prior) fail('missing', '개입 기록이 없습니다.', { id });
    if (!prior.deleted_at) this._run('UPDATE interventions SET deleted_at=?,deleted_by=? WHERE id=?', deletedAt, text(deletedBy, 80), id);
    return { prior, row: this.getIntervention(id), changed: prior.deleted_at ? [] : ['deleted_at'] };
  }
  /** 조회(§6-3 대행·자동문자 후보 제외용). includeDeleted 기본 false. */
  listInterventions({ sessionDate, memberNo, classId, from, to, includeDeleted = false, limit = 500 } = {}) {
    const where = [], args = [];
    if (sessionDate) { where.push('session_date=?'); args.push(dateKey(sessionDate)); }
    if (memberNo) { where.push('member_no=?'); args.push(memberNo); }
    if (classId) { where.push('class_id=?'); args.push(classId); }
    if (from) { where.push('session_date>=?'); args.push(dateKey(from)); }
    if (to) { where.push('session_date<=?'); args.push(dateKey(to)); }
    if (!includeDeleted) where.push('deleted_at IS NULL');
    return this._all(`SELECT * FROM interventions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY recorded_at DESC LIMIT ?`, ...args, limit).map(r => ({ ...r, reasons: parse(r.reasons) || [] }));
  }
  addMemo({ memo, sessionDate = null, classId = null, memberNo = null, writtenBy = null, writtenAt = now() }) {
    const r = this._run('INSERT INTO memos(written_at,session_date,class_id,member_no,memo,written_by) VALUES (?,?,?,?,?,?)', writtenAt, sessionDate ? dateKey(sessionDate) : null, text(classId, 40), text(memberNo, 60), required(memo, 4000), text(writtenBy, 80));
    return { id: Number(r.lastInsertRowid) };
  }
  listMemos({ memberNo, classId, sessionDate, limit = 500 } = {}) {
    const where = [], args = [];
    if (memberNo) { where.push('member_no=?'); args.push(memberNo); }
    if (classId) { where.push('class_id=?'); args.push(classId); }
    if (sessionDate) { where.push('session_date=?'); args.push(dateKey(sessionDate)); }
    return this._all(`SELECT * FROM memos ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY written_at DESC, id DESC LIMIT ?`, ...args, limit);
  }
  recordAnalysisAction({ id, memberNo, action, recordedBy = null, recordedAt = now(), resultMonth = null }) {
    const prior = this._one('SELECT * FROM analysis_actions WHERE id=?', required(id, 80));
    if (prior) return { prior, row: prior, changed: [] };
    this._run('INSERT INTO analysis_actions VALUES (?,?,?,?,?,?)', id, required(memberNo, 60), required(action, 40), text(recordedBy, 80), recordedAt, text(resultMonth, 7));
    return { prior: null, row: this._one('SELECT * FROM analysis_actions WHERE id=?', id), changed: ['id'] };
  }
  listAnalysisActions({ memberNo, resultMonth } = {}) {
    const where = [], args = [];
    if (memberNo) { where.push('member_no=?'); args.push(memberNo); }
    if (resultMonth) { where.push('result_month=?'); args.push(resultMonth); }
    return this._all(`SELECT * FROM analysis_actions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY recorded_at DESC`, ...args);
  }
  // ── 문자 발송 이력 ───────────────────────────────────────────────────────
  smsLogGet(key) { return this._one('SELECT * FROM sms_log WHERE key=?', key) || null; }
  smsLogSeen(key, { firstSeenAt = now(), kind = null } = {}) {
    this._run('INSERT INTO sms_log(key,first_seen_at,kind) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET first_seen_at=COALESCE(sms_log.first_seen_at,excluded.first_seen_at), kind=COALESCE(excluded.kind,sms_log.kind)', required(key, 300), firstSeenAt, text(kind, 40));
  }
  smsLogSent(key, { sentAt = now(), kind = null } = {}) {
    this._run('INSERT INTO sms_log(key,sent_at,first_seen_at,kind) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET sent_at=excluded.sent_at, kind=COALESCE(excluded.kind,sms_log.kind)', required(key, 300), sentAt, sentAt, text(kind, 40));
  }
  // ── 설정 사본(서버 정본, Q2) ────────────────────────────────────────────
  /**
   * terms.put 한 벌 통째 교체(설정 사본이므로 교체가 맞다 — 기록 삭제가 아니다).
   * 입력은 서버 `terms.js` readTermCalendar 의 GET 응답 모양 그대로:
   *   { terms:[{id,name,start,end,breaks:[{id?,name,start,end}]}], classOverrides:{ [classId]:{start,end,breaks:[…]} } }
   * (옛 모양 {terms:[{startDate,endDate}], classTerms:[{classId,start,end}], breaks:[{scope,ownerId,…}]} 도 받는다.)
   * breaks 의 id 는 D1 term_breaks.id(INTEGER) 를 그대로 쓴다(sync-server 가 실어 준다). 없으면 자동 번호.
   */
  putTerms(input = {}) {
    const cal = input?.termCalendar && typeof input.termCalendar === 'object' ? input.termCalendar : input;
    const terms = Array.isArray(cal.terms) ? cal.terms : [];
    const overrides = cal.classOverrides && typeof cal.classOverrides === 'object' && !Array.isArray(cal.classOverrides)
      ? Object.entries(cal.classOverrides).map(([classId, v]) => ({ classId, ...(v || {}) }))
      : Array.isArray(cal.classTerms) ? cal.classTerms : [];
    const looseBreaks = Array.isArray(cal.breaks) ? cal.breaks : [];
    const d = (a, b) => { const v = a ?? b ?? null; return v == null ? null : dateKey(v); };
    return this.transaction(() => {
      this._run('DELETE FROM terms'); this._run('DELETE FROM class_terms'); this._run('DELETE FROM term_breaks');
      const seen = new Set();
      const putBreak = (scope, ownerId, b, i) => {
        const id = int(b.id);
        if (id != null) { if (seen.has(id)) fail('invalid', '방학 id 가 겹칩니다.', { id }); seen.add(id); }
        this._run('INSERT INTO term_breaks(id,scope,owner_id,name,start_date,end_date,sort) VALUES (?,?,?,?,?,?,?)', id, oneOf(scope, ['term', 'class'], 'scope'), required(ownerId, 80), text(b.name, 100) ?? '', d(b.start, b.startDate ?? b.start_date), d(b.end, b.endDate ?? b.end_date), int(b.sort ?? i));
      };
      let nb = 0;
      terms.forEach((t, i) => {
        this._run('INSERT INTO terms VALUES (?,?,?,?,?)', required(t.id, 80), text(t.name, 100), d(t.start, t.startDate ?? t.start_date), d(t.end, t.endDate ?? t.end_date), int(t.sort ?? i));
        (Array.isArray(t.breaks) ? t.breaks : []).forEach((b, j) => { putBreak('term', t.id, b, j); nb++; });
      });
      overrides.forEach(c => {
        const classId = required(c.classId ?? c.class_id, 40);
        this._run('INSERT INTO class_terms VALUES (?,?,?)', classId, d(c.start, c.startDate ?? c.start_date), d(c.end, c.endDate ?? c.end_date));
        (Array.isArray(c.breaks) ? c.breaks : []).forEach((b, j) => { putBreak('class', classId, b, j); nb++; });
      });
      looseBreaks.forEach((b, i) => { putBreak(b.scope, b.ownerId ?? b.owner_id, b, i); nb++; });
      return { terms: terms.length, classTerms: overrides.length, breaks: nb };
    });
  }
  /** 저장된 사본을 서버 GET 응답 모양으로 돌려준다 (+ raw: 표 그대로). */
  getTerms() {
    const terms = this._all('SELECT * FROM terms ORDER BY sort, id'), classTerms = this._all('SELECT * FROM class_terms ORDER BY class_id'), breaks = this._all('SELECT * FROM term_breaks ORDER BY scope, owner_id, sort, id');
    const by = (scope, id) => breaks.filter(b => b.scope === scope && b.owner_id === id).map(b => ({ id: b.id, name: b.name || '', start: b.start_date, end: b.end_date }));
    const classOverrides = {};
    for (const c of classTerms) classOverrides[c.class_id] = { start: c.start_date, end: c.end_date, breaks: by('class', c.class_id) };
    return { terms: terms.map(t => ({ id: t.id, name: t.name, start: t.start_date, end: t.end_date, breaks: by('term', t.id) })), classOverrides, raw: { terms, classTerms, breaks } };
  }
  /**
   * 현재 학기 창(§3-1): 오늘을 품는 학기(경계 포함), 없으면 **직전**(끝난) 학기. 학기가 없거나 전부 미래면 null.
   * classId 의 class_terms 예외(start·end 둘 다 있을 때)가 있으면 그것을 쓰고, 없거나 비어 있으면 기관 학기로.
   */
  termWindow({ today = kstToday(), classId = null } = {}) {
    const t = dateKey(today);
    if (classId) {
      const own = this._one('SELECT * FROM class_terms WHERE class_id=?', classId);
      if (own && own.start_date && own.end_date) {
        if (own.start_date > t) return null; // 예외 기간이 아직 시작 전
        return { termId: null, from: own.start_date, to: own.end_date, classSpecific: true };
      }
    }
    const terms = this._all('SELECT * FROM terms WHERE start_date IS NOT NULL AND end_date IS NOT NULL ORDER BY start_date, sort, id');
    const cur = terms.find(x => x.start_date <= t && t <= x.end_date) || [...terms].reverse().find(x => x.end_date < t);
    if (!cur) return null;
    return { termId: cur.id, name: cur.name, from: cur.start_date, to: cur.end_date, classSpecific: false };
  }
  putAnalysisContext(key, value) { this._run('INSERT INTO analysis_context VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', required(key, 80), json(value)); }
  getAnalysisContext(key) { return parse(this._one('SELECT value FROM analysis_context WHERE key=?', key)?.value); }
  putAnalysisInput({ month, periodDays, input, submittedAt = now() }) { this._run('INSERT INTO analysis_inputs VALUES (?,?,?,?) ON CONFLICT(month) DO UPDATE SET period_days=excluded.period_days, input_json=excluded.input_json, submitted_at=excluded.submitted_at', required(month, 7), int(periodDays), json(input), submittedAt); }
  putAnalysisResult({ month, result, receivedAt = now() }) { this._run('INSERT INTO analysis_results VALUES (?,?,?) ON CONFLICT(month) DO UPDATE SET result_json=excluded.result_json, received_at=excluded.received_at', required(month, 7), json(result), receivedAt); }
  getAnalysisResult(month) { const r = month ? this._one('SELECT * FROM analysis_results WHERE month=?', month) : this._one('SELECT * FROM analysis_results ORDER BY month DESC LIMIT 1'); return r ? { ...r, result: parse(r.result_json) } : null; }
  // ── 올림 대기(pc_outbox) ────────────────────────────────────────────────
  enqueueOutbox({ opId, kind, key, payload, baseRev = null, createdAt = now() }) {
    const id = required(opId, 80);
    const prior = this._one('SELECT * FROM pc_outbox WHERE op_id=?', id);
    if (prior) return { replayed: true, row: prior };
    this._run('INSERT INTO pc_outbox(op_id,kind,key,payload,base_rev,created_at) VALUES (?,?,?,?,?,?)', id, required(kind, 40), required(key, 300), JSON.stringify(payload ?? {}), int(baseRev), createdAt);
    return { replayed: false, row: this._one('SELECT * FROM pc_outbox WHERE op_id=?', id) };
  }
  /** 아직 서버에 올리지 않은 것(생성 순). */
  pendingOutbox(limit = 200) { return this._all('SELECT * FROM pc_outbox WHERE pushed_at IS NULL ORDER BY created_at, rowid LIMIT ?', limit).map(r => ({ ...r, payload: parse(r.payload) })); }
  /** 같은 키에 미전송 PC 변경이 있는가 — §2-5 판정 재료. */
  /** 번호 확정(member.assigned) 뒤 아직 안 올린 작업의 키에서 임시 번호를 정식 번호로 바꾼다(키의 '|' 칸 단위로만). 반환 바뀐 건수. */
  remapOutboxKey(tmpKey, memberNo) {
    let n = 0;
    for (const r of this._all("SELECT op_id, key FROM pc_outbox WHERE pushed_at IS NULL AND ('|' || key || '|') LIKE ?", `%|${tmpKey}|%`)) {
      const next = String(r.key).split('|').map(k => (k === tmpKey ? memberNo : k)).join('|');
      if (next !== r.key) n += this._run('UPDATE pc_outbox SET key=? WHERE op_id=?', next, r.op_id).changes;
    }
    return n;
  }
  pendingOutboxFor(key) { return this._all('SELECT * FROM pc_outbox WHERE key=? AND pushed_at IS NULL ORDER BY created_at, rowid', key).map(r => ({ ...r, payload: parse(r.payload) })); }
  markPushed(opId, result, { pushedAt = now() } = {}) { return this._run('UPDATE pc_outbox SET pushed_at=?, result=? WHERE op_id=? AND pushed_at IS NULL', pushedAt, json(result ?? null), opId).changes; }
  // ── 받은편지함 커서·ack ─────────────────────────────────────────────────
  inboxCursor() { const r = this._one('SELECT last_seq, acked_seq FROM inbox_cursor WHERE id=1'); return { last_seq: r.last_seq, acked_seq: r.acked_seq }; }
  /** 사건을 반영한 뒤 커서를 올린다. 뒤로 가지 않는다. */
  advanceInbox(seq) {
    const s = int(seq); if (s == null || s < 0) fail('invalid', 'seq 를 확인해 주세요.', { seq });
    this._run('UPDATE inbox_cursor SET last_seq=MAX(last_seq,?) WHERE id=1', s);
    return this.inboxCursor();
  }
  /** 사건 seq 가 이미 반영됐는가(중복 수신 방어). */
  inboxSeen(seq) { return this.inboxCursor().last_seq >= int(seq); }
  /**
   * ack 전 백업 강제(§2-7·§8-1 ②): upTo 까지 반영된 뒤 만들어진 백업(backups.ack_seq >= upTo)이 없으면 'backup_required'.
   * 통과하면 acked_seq·meta.last_ack_seq 를 올리고 ack 요청에 실을 {backupAt, dbHash} 를 돌려준다.
   */
  markAcked(upTo) {
    const s = int(upTo); if (s == null) fail('invalid', 'upTo 를 확인해 주세요.');
    const cur = this.inboxCursor();
    if (s > cur.last_seq) fail('ack_ahead', '아직 반영하지 않은 seq 입니다.', { upTo: s, lastSeq: cur.last_seq });
    const backup = this._all('SELECT at, path, db_hash, ack_seq FROM backups WHERE ack_seq>=? ORDER BY at DESC LIMIT 5', s).find(b => PcStore.backupFileMatches(b));
    if (!backup) fail('backup_required', 'ack 전에 백업을 먼저 써야 합니다(백업 파일이 있고 해시가 맞아야 합니다).', { upTo: s, latestBackup: this.latestBackup() });
    this._run('UPDATE inbox_cursor SET acked_seq=MAX(acked_seq,?) WHERE id=1', s);
    this._run("INSERT INTO meta VALUES ('last_ack_seq',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(Math.max(s, cur.acked_seq)));
    return { ackedSeq: Math.max(s, cur.acked_seq), backupAt: backup.at, dbHash: backup.db_hash };
  }
  /** 백업 파일이 실제로 있고 머리의 dbHash·institution 이 backups 행과 맞는가(markAcked 가 run()+가짜 행 우회를 막는 검사). */
  static backupFileMatches(row) {
    if (!row?.path || !row.db_hash) return false;
    let fd;
    try {
      if (!fs.statSync(row.path).isFile()) return false;
      fd = fs.openSync(row.path, 'r');
      const head = Buffer.alloc(1024); const n = fs.readSync(fd, head, 0, 1024, 0);
      const m = head.subarray(0, n).toString('utf8').match(/"dbHash":"([0-9a-f]{64})"/);
      return !!m && m[1] === row.db_hash;
    } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  /** writeBackup 전용(내부). 스냅숏을 쓴 뒤 기록한다. ackSeq = 스냅숏이 담은 inbox last_seq. */
  _recordBackup({ at = now(), path: file, ackSeq, dbHash }) {
    this._run('INSERT INTO backups VALUES (?,?,?,?) ON CONFLICT(at) DO UPDATE SET path=excluded.path, ack_seq=excluded.ack_seq, db_hash=excluded.db_hash', at, required(file, 1000), int(ackSeq) ?? 0, text(dbHash, 64));
    return { at, path: file, ackSeq, dbHash };
  }
  latestBackup() { return this._one('SELECT * FROM backups ORDER BY at DESC LIMIT 1') || null; }
  // ── 삭제 대기·충돌·이관·정리 기록 ──────────────────────────────────────
  notePendingDelete({ key, kind, fromSeq = null, seenAt = now() }) {
    this._run('INSERT INTO pending_deletes(key,kind,from_seq,seen_at) VALUES (?,?,?,?) ON CONFLICT(key) DO NOTHING', required(key, 300), required(kind, 40), int(fromSeq), seenAt);
    return this._one('SELECT * FROM pending_deletes WHERE key=?', key);
  }
  decidePendingDelete(key, decided) {
    oneOf(decided, ['delete','keep'], '결정');
    if (!this._run('UPDATE pending_deletes SET decided=? WHERE key=?', decided, key).changes) fail('missing', '삭제 대기 항목이 없습니다.', { key });
    return this._one('SELECT * FROM pending_deletes WHERE key=?', key);
  }
  listPendingDeletes({ undecidedOnly = true } = {}) { return this._all(`SELECT * FROM pending_deletes ${undecidedOnly ? 'WHERE decided IS NULL' : ''} ORDER BY seen_at`); }
  recordConflict({ key, field, pcValue, webValue, chosen = null, at = now() }) {
    const r = this._run('INSERT INTO conflicts(key,field,pc_value,web_value,chosen,at) VALUES (?,?,?,?,?,?)', required(key, 300), required(field, 80), json(pcValue), json(webValue), text(chosen, 20), at);
    return { id: Number(r.lastInsertRowid) };
  }
  listConflicts({ limit = 200, since = null } = {}) { return this._all(`SELECT * FROM conflicts ${since ? 'WHERE at>=?' : ''} ORDER BY at DESC, id DESC LIMIT ?`, ...(since ? [since] : []), limit).map(r => ({ ...r, pc_value: parse(r.pc_value), web_value: parse(r.web_value) })); }
  getConflict(id) { const r = this._one('SELECT * FROM conflicts WHERE id=?', id); return r ? { ...r, pc_value: parse(r.pc_value), web_value: parse(r.web_value) } : null; }
  resolveConflict(id, chosen) { oneOf(chosen, ['pc','web'], '선택'); return this._run('UPDATE conflicts SET chosen=? WHERE id=?', chosen, id).changes; }
  upsertHandover({ classId, status, requestedAt = null, receivedAt = null, counts = null, hash = null, ackedAt = null }) {
    oneOf(status, ['pending','received','acked','mismatch'], '이관 상태');
    this._run('INSERT INTO handover_log VALUES (?,?,?,?,?,?,?) ON CONFLICT(class_id) DO UPDATE SET requested_at=COALESCE(excluded.requested_at,handover_log.requested_at), received_at=COALESCE(excluded.received_at,handover_log.received_at), counts=COALESCE(excluded.counts,handover_log.counts), hash=COALESCE(excluded.hash,handover_log.hash), acked_at=COALESCE(excluded.acked_at,handover_log.acked_at), status=excluded.status',
      required(classId, 40), text(requestedAt, 40), text(receivedAt, 40), json(counts), text(hash, 64), text(ackedAt, 40), status);
    return this.getHandover(classId);
  }
  getHandover(classId) { const r = this._one('SELECT * FROM handover_log WHERE class_id=?', classId); return r ? { ...r, counts: parse(r.counts) } : null; }
  listHandovers({ pendingOnly = false } = {}) { return this._all(`SELECT * FROM handover_log ${pendingOnly ? "WHERE status IN ('pending','received','mismatch')" : ''} ORDER BY requested_at`).map(r => ({ ...r, counts: parse(r.counts) })); }
  recordRetention({ runId, proposalId, committedAt = now(), counts = null, hashes = null }) {
    this._run('INSERT INTO retention_log VALUES (?,?,?,?,?) ON CONFLICT(run_id) DO NOTHING', required(runId, 80), text(proposalId, 80), committedAt, json(counts), json(hashes));
  }
  listRetention() { return this._all('SELECT * FROM retention_log ORDER BY committed_at DESC').map(r => ({ ...r, counts: parse(r.counts), hashes: parse(r.hashes) })); }
  // ── 엑셀·화면용 조회(§5 fsRows 모양) ─────────────────────────────────────
  /** 수업 행: [id, name, day, time, place, tch, mgr, cap] 에 대응하는 객체. */
  classRows({ includeEnded = false } = {}) {
    return this.listClasses({ includeEnded }).map(c => ({ id: c.id, name: c.name, day: c.day, time: c.time, place: c.place, tch: c.tch, mgr: c.mgr, cap: c.cap, status: c.status, term: c.term, recurrence: c.recurrence, anchorDate: c.anchor_date, startTime: c.start_time, endTime: c.end_time, version: c.version }));
  }
  /** 명단 행: 수업마다 한 줄 [memberNo, name, classId, className]. 기본 활성 등록만. */
  rosterRows({ classId = null, statuses = ['active'], includeEnded = false, withPhone = false } = {}) {
    const marks = statuses.map(() => '?').join(',');
    return this._all(`SELECT e.member_no, m.name, m.name_broken, m.phone, m.opt_out, e.class_id, c.name class_name, e.status, c.status class_status FROM enrollments e JOIN members m ON m.member_no=e.member_no JOIN classes c ON c.id=e.class_id
      WHERE e.status IN (${marks}) ${classId ? 'AND e.class_id=?' : ''} ${includeEnded ? '' : "AND c.status='active'"} ORDER BY c.name, c.id, e.member_no`, ...statuses, ...(classId ? [classId] : []))
      .map(r => ({ memberNo: r.member_no, name: r.name, nameBroken: !!r.name_broken, classId: r.class_id, className: r.class_name, status: r.status, classStatus: r.class_status, optOut: !!r.opt_out, ...(withPhone ? { phone: r.phone } : {}) }));
  }
  /**
   * 출결 행 집합: [date, round, classId, className, memberNo, name, status].
   * scope: 'term'(기본, 현재 학기 §3-1 — 수업별 예외 기간 반영) | 'all' | {from,to}. 묘비 행은 기본 제외.
   */
  attendanceRows({ scope = 'term', today = kstToday(), classId = null, includeDeleted = false, includeEnded = false } = {}) {
    const where = [], args = [];
    if (classId) { where.push('a.class_id=?'); args.push(classId); }
    if (!includeDeleted) where.push('a.deleted_at IS NULL');
    if (!includeEnded) where.push("c.status='active'");
    let rows = this._all(`SELECT a.*, c.name class_name, c.status class_status, m.name member_name FROM attendance a JOIN classes c ON c.id=a.class_id LEFT JOIN members m ON m.member_no=a.member_no ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY a.session_date, a.class_id, a.round_no, a.member_no`, ...args);
    if (scope === 'term') {
      const cache = new Map(), base = this.termWindow({ today });
      rows = rows.filter(r => {
        if (!cache.has(r.class_id)) cache.set(r.class_id, this.termWindow({ today, classId: r.class_id }) || base);
        const w = cache.get(r.class_id);
        return w ? r.session_date >= w.from && r.session_date <= w.to : true; // 학기 미등록 기관은 자르지 않는다(Q1)
      });
    } else if (scope && typeof scope === 'object') {
      const from = scope.from ? dateKey(scope.from) : null, to = scope.to ? dateKey(scope.to) : null;
      rows = rows.filter(r => (!from || r.session_date >= from) && (!to || r.session_date <= to));
    } else if (scope !== 'all') fail('invalid', 'scope 를 확인해 주세요.', { scope });
    return rows.map(r => ({ sessionDate: r.session_date, roundNo: r.round_no, classId: r.class_id, className: r.class_name, memberNo: r.member_no, name: r.member_name ?? '', status: r.status ?? '', recordedAt: r.recorded_at, recordedBy: r.recorded_by, deletedAt: r.deleted_at, dirty: !!r.dirty, localRev: r.local_rev, serverRev: r.server_rev }));
  }
  /** 수업 한 개의 원본 전체(이관 대조용): 등록·출결(묘비 포함)·결석계 건수. */
  classCounts(classId) {
    return { enrollments: this._one('SELECT COUNT(*) n FROM enrollments WHERE class_id=?', classId).n, attendance: this._one('SELECT COUNT(*) n FROM attendance WHERE class_id=? AND deleted_at IS NULL', classId).n, notices: this._one('SELECT COUNT(*) n FROM absence_notices WHERE class_id=?', classId).n };
  }
  counts() {
    const out = {};
    for (const t of ['classes','members','enrollments','attendance','interventions','memos','pc_outbox','pending_deletes','conflicts','handover_log','operations','backups']) out[t] = this._one(`SELECT COUNT(*) n FROM ${t}`).n;
    out.attendanceDeleted = this._one('SELECT COUNT(*) n FROM attendance WHERE deleted_at IS NOT NULL').n;
    out.outboxPending = this._one('SELECT COUNT(*) n FROM pc_outbox WHERE pushed_at IS NULL').n;
    return out;
  }
  integrity() {
    return { integrity: this._one('PRAGMA integrity_check').integrity_check, foreignKeys: this._all('PRAGMA foreign_key_check').length, userVersion: this._one('PRAGMA user_version').user_version };
  }
}
/** 오늘 날짜(KST) YYYY-MM-DD. */
export function kstToday(nowMs = Date.now()) { return new Date(nowMs + 9 * 3600 * 1000).toISOString().slice(0, 10); }
