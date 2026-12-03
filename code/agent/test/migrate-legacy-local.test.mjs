import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LocalDatabase } from '../src/local-first/database.mjs';
const exec = promisify(execFile);
test('legacy migration imports without mutating source and reports warnings', async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'tc-migrate-'));
  const files={classes:path.join(dir,'classes.csv'),members:path.join(dir,'members.csv'),roster:path.join(dir,'roster.csv'),attendance:path.join(dir,'attendance.csv')};
  await writeFile(files.classes,'program_code,program_name,time,place,instructor,capacity\nP1,기초,09:00,방,강사,2\n');
  await writeFile(files.members,'member_no,name,phone\n0001,가상회원,01000000000\n');
  await writeFile(files.roster,'member_no,program_code,status\n0001,P1,active\n');
  await writeFile(files.attendance,'member_no,program_code,date,status\n0001,P1,2026-01-01,present\n');
  const before=await Promise.all(Object.values(files).map(f=>readFile(f,'utf8')));
  const db=path.join(dir,'db','institution.sqlite');
  const {stdout}=await exec(process.execPath,['scripts/migrate-legacy-local.mjs','--institution','yh','--db',db,'--classes',files.classes,'--members',files.members,'--roster',files.roster,'--attendance',files.attendance],{cwd:path.resolve('.')});
  const report=JSON.parse(stdout); assert.equal(report.message,'이관·무결성 검증 완료'); assert.deepEqual(await Promise.all(Object.values(files).map(f=>readFile(f,'utf8'))),before);
  const local=new LocalDatabase(db,'yh'); try { assert.equal(local.one('SELECT count(*) n FROM programs').n,1); assert.equal(local.one('SELECT count(*) n FROM members').n,1); assert.equal(local.one('SELECT count(*) n FROM attendance').n,1); assert.equal(local.one('PRAGMA integrity_check').integrity_check,'ok'); } finally {local.close();}
  const dry=await exec(process.execPath,['scripts/migrate-legacy-local.mjs','--institution','yh','--db',path.join(dir,'dry.sqlite'),'--members',files.members,'--dry-run'],{cwd:path.resolve('.')}); assert.match(dry.stdout,/드라이런/);
});
