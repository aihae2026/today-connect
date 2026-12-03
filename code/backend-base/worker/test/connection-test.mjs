import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Hono } from 'hono';
import { pickApp } from './impl.mjs';
import { makeD1 } from './d1-shim.mjs';
import { registerInstitution, setupInstitution, saveSyncKey } from '../src/control.js';
import { registerExportRoutes } from '../src/export.js';

test('PC 연결 기관은 키에서 결정되고 잘못된 키·정지 기관·미연결 DB는 거절한다',async()=>{
  const read = p => fs.readFileSync(new URL(p,import.meta.url),'utf8');
  const env={CONTROL:makeD1(read('../../sql/schema-control.sql')),DB_YH:makeD1(read('../../sql/schema-d1.sql'))};
  await registerInstitution(env,'dev@example.test','review.example','yh');
  await setupInstitution(env,'admin@review.example','review.example',{name:'test'});
  const id=env.CONTROL._raw.prepare('SELECT id FROM institutions').get().id;
  const key='tcsync_'+crypto.randomBytes(32).toString('base64url');
  await saveSyncKey(env,id,crypto.createHash('sha256').update(key).digest('hex'),'admin@review.example');
  const partialApp=new Hono();registerExportRoutes(partialApp);
  const app=await pickApp(()=>partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */
  const request=(token=key)=>app.request('/api/export/connection?slug=another',{headers:{Authorization:'Bearer '+token}},env);
  let r=await request();assert.equal(r.status,200);assert.deepEqual(await r.json(),{ok:true,slug:'yh'});
  assert.equal((await request('tcsync_wrong')).status,401);
  const db=env.DB_YH;delete env.DB_YH;assert.equal((await request()).status,503);env.DB_YH=db;
  env.CONTROL._raw.exec("UPDATE institutions SET status='suspended'");
  assert.equal((await request()).status,401);
});
