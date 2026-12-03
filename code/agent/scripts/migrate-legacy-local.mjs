#!/usr/bin/env node
// Existing CSV -> new local-first SQLite. Never writes to the source files.
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import { LocalDatabase } from '../src/local-first/database.mjs';
import { id } from '../src/local-first/crypto.mjs';

const arg = name => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? '' : process.argv[i + 1] || ''; };
const required = (value, name) => { if (!value) throw new Error(`--${name} 인자가 필요합니다.`); return path.resolve(value); };
async function csv(file) {
  const raw = (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '');
  return parse(raw, { columns: h => h.map(v => String(v).trim().toLowerCase()), skip_empty_lines: true, bom: true, trim: true, relax_column_count: true });
}
const pick = (r, ...keys) => keys.map(k => r[k]).find(v => v !== undefined && String(v).trim() !== '') || '';
const iso = value => { const d = new Date(value); return Number.isFinite(d.getTime()) ? d.toISOString() : ''; };
const cmd = (action, payload, baseVersion = 0) => ({ operationId: id(), action, payload, baseVersion });
const actor = { id: 'legacy-migration', role: 'admin' };

const institution = arg('institution');
const destination = required(arg('db'), 'db');
const dryRun = process.argv.includes('--dry-run');
if (!/^[a-z0-9-]{1,40}$/.test(institution)) throw new Error('--institution 은 영문 소문자·숫자·하이픈 코드여야 합니다.');
const files = { classes: arg('classes'), members: arg('members'), roster: arg('roster'), attendance: arg('attendance') };
if (!Object.values(files).some(Boolean)) throw new Error('--classes/--members/--roster/--attendance 중 하나는 필요합니다.');
for (const [key, file] of Object.entries(files)) if (file) await fs.access(path.resolve(file));

const report = { institution, destination, dryRun, counts: {}, warnings: [], sourceFingerprints: {} };
for (const [key, file] of Object.entries(files)) if (file) report.sourceFingerprints[key] = (await fs.stat(path.resolve(file))).size;
if (dryRun) { console.log(JSON.stringify({ ...report, message: '드라이런: 원본과 DB를 변경하지 않았습니다.' }, null, 2)); process.exit(0); }
const db = new LocalDatabase(destination, institution);
try {
  const classes = files.classes ? await csv(path.resolve(files.classes)) : [];
  const members = files.members ? await csv(path.resolve(files.members)) : [];
  const roster = files.roster ? await csv(path.resolve(files.roster)) : [];
  const attendance = files.attendance ? await csv(path.resolve(files.attendance)) : [];
  for (const r of classes) {
    const code = pick(r, 'program_code', 'programcode', 'program_id', 'class_id', 'classid', '수업id', 'id') || `legacy-${id().slice(0,8)}`;
    const name = pick(r, 'program_name', 'programname', 'class_name', 'name');
    if (!name) { report.warnings.push('프로그램명 누락 행'); continue; }
    const capacity = Number(pick(r, 'capacity', 'cap', '정원') || 0);
    if (!Number.isInteger(capacity) || capacity < 0) { report.warnings.push(`${code}: 정원 오류`); continue; }
    db.execute(cmd('program.save', { code, name, time: pick(r,'time','시간') || '미정', place: pick(r,'place','location','장소') || '미정', instructor: pick(r,'instructor','teacher','tch','강사명') || '미정', capacity }), actor);
    report.counts.programs = (report.counts.programs || 0) + 1;
  }
  for (const r of members) {
    const no = pick(r, 'member_no','memberno','회원번호');
    const name = pick(r, 'name','이름');
    if (!no || !name) { report.warnings.push('회원번호·이름 누락 행'); continue; }
    db.execute(cmd('member.save', { no, name, phone: pick(r,'phone','mobile','연락처','전화번호') }), actor);
    report.counts.members = (report.counts.members || 0) + 1;
  }
  for (const r of roster) {
    const member = pick(r,'member_no','memberno','회원번호'), program = pick(r,'program_code','programcode','class_id','program','class_name','수업명');
    if (!member || !program) { report.warnings.push('참여 연결 누락 행'); continue; }
    const known = db.one('SELECT code FROM programs WHERE code=?', program) || db.one('SELECT code FROM programs WHERE name=?', program);
    if (!known) { report.warnings.push(`${member}: 프로그램을 찾지 못함 (${program})`); continue; }
    const existing = db.one('SELECT version FROM enrollments WHERE program=? AND member=?', known.code, member);
    // Legacy rosters rarely contain the original registration time. Use an explicit historical
    // epoch so old attendance can be imported; do not pretend it was registered today.
    db.execute(cmd('enrollment.change',{program:known.code,member,status:pick(r,'status','상태') === 'waiting' ? 'waiting' : 'active',effective:iso(pick(r,'effective','registered_at','신청일')) || '1970-01-01T00:00:00.000Z'} , existing?.version || 0),actor);
    report.counts.enrollments = (report.counts.enrollments || 0) + 1;
  }
  for (const r of attendance) {
    const member = pick(r,'member_no','memberno','회원번호'), program = pick(r,'program_code','programcode','program','class_name','수업명'), when = iso(pick(r,'starts','date','session_date','출석일'));
    if (!member || !program || !when) { report.warnings.push('출석 필수값 누락 행'); continue; }
    const p = db.one('SELECT code FROM programs WHERE code=?', program) || db.one('SELECT code FROM programs WHERE name=?', program);
    if (!p) { report.warnings.push(`출석 프로그램을 찾지 못함 (${program})`); continue; }
    const session = `legacy-${when.slice(0,10)}-${p.code}`;
    const existingSession = db.one('SELECT version FROM sessions WHERE id=?', session);
    db.execute(cmd('session.save',{id:session,program:p.code,starts:when,status:'scheduled'},existingSession?.version || 0),actor);
    const status = pick(r,'status','attendance','출석여부','출석') || 'unrecorded';
    const normalized = { present:'present',출석:'present', absent:'absent',결석:'absent', excused:'excused',공결:'excused', unrecorded:'unrecorded' }[String(status).toLowerCase()] || 'unrecorded';
    db.execute(cmd('attendance.record',{session,member,status:normalized}),actor); report.counts.attendance = (report.counts.attendance || 0) + 1;
  }
  const integrity = db.one('PRAGMA integrity_check').integrity_check;
  if (integrity !== 'ok' || db.all('PRAGMA foreign_key_check').length) throw new Error('이관 후 DB 무결성 검증 실패');
  report.message = '이관·무결성 검증 완료';
  console.log(JSON.stringify(report, null, 2));
} finally { db.close(); }
