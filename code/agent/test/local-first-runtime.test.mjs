import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { LocalDatabase } from '../src/local-first/database.mjs';
import { createRelay } from '../src/local-first/relay.mjs';
import { createLocalService } from '../src/local-first/service.mjs';
import { seal, open, randomKey, id } from '../src/local-first/crypto.mjs';
import { restoreSnapshot } from '../src/local-first/restore.mjs';
import { readKey } from '../src/local-first/session.mjs';
const auth = service => ({ 'x-tc-local-key': readKey(service.keyFile) });
const actor = { id: 'test-admin', role: 'admin' };
const command = (action, payload, baseVersion = 0) => ({ operationId: randomUUID(), action, payload, baseVersion });
function seed(db) {
  db.execute(command('program.save',{code:'P1',name:'테스트 수업',time:'09:00',place:'교육실',instructor:'가상강사',capacity:1}),actor);
  for (const no of ['0001','0002']) db.execute(command('member.save',{no,name:`가상${no}`,phone:'01000000000'}),actor);
  db.execute(command('enrollment.change',{program:'P1',member:'0001',status:'active',effective:'2026-01-01T00:00:00Z'}),actor);
  db.execute(command('session.save',{id:'S1',program:'P1',starts:'2026-01-02T09:00:00Z',status:'scheduled'}),actor);
}
test('transactional lifecycle: capacity, waiting, withdrawal, history, re-entry and past intervention',()=>{
  const db = new LocalDatabase(':memory:','sample');
  try {
    seed(db);
    assert.throws(()=>db.execute(command('enrollment.change',{program:'P1',member:'0002',status:'active',effective:'2026-01-01T00:00:00Z'}),actor), /정원/);
    db.execute(command('enrollment.change',{program:'P1',member:'0002',status:'waiting',effective:'2026-01-01T00:00:00Z'}),actor);
    const mark = command('attendance.record',{session:'S1',member:'0001',status:'present'});
    db.execute(mark,actor); db.execute(mark,actor);
    assert.equal(db.one('SELECT count(*) n FROM attendance').n,1);
    assert.throws(()=>db.execute({...mark,payload:{...mark.payload,status:'absent'}},actor), /작업 번호/);
    db.execute(command('enrollment.change',{program:'P1',member:'0001',status:'cancelled',effective:'2026-01-03T00:00:00Z'},1),actor);
    assert.equal(db.read('roster.read',{program:'P1',session:'S1'},actor).rows.length,0);
    assert.equal(db.read('roster.read',{program:'P1',session:'S1'},actor,{history:true}).rows[0].attendance,'present');
    db.execute(command('intervention.create',{id:'I1',session:'S1',member:'0001',action:'대면',reasons:['건강']}),actor);
    db.execute(command('intervention.cancel',{id:'I1',session:'S1',member:'0001'},1),actor);
    assert.equal(db.one('SELECT cancelled FROM interventions').cancelled,1);
    assert.throws(()=>db.execute(command('enrollment.change',{program:'P1',member:'0001',status:'active',effective:'2026-01-04T00:00:00Z'},2),actor),/대기자/);
    db.execute(command('enrollment.change',{program:'P1',member:'0002',status:'active',effective:'2026-01-04T00:00:00Z'},1),actor);
    db.execute(command('enrollment.change',{program:'P1',member:'0002',status:'cancelled',effective:'2026-01-05T00:00:00Z'},2),actor);
    db.execute(command('enrollment.change',{program:'P1',member:'0001',status:'active',effective:'2026-01-06T00:00:00Z'},2),actor);
    assert.equal(db.activeAt('P1','0001','2026-01-05T00:00:00.000Z'),false);
    assert.equal(db.activeAt('P1','0001','2026-01-07T00:00:00.000Z'),true);
    const summary = db.read('catalog.read',{},actor).programs[0];
    assert.equal(summary.participants,1); assert.equal(summary.waiting,0);
    assert.equal(db.read('roster.read',{program:'P1',session:'S1'},actor,{history:true}).rows.length,2,'zero-attendance withdrawn participant remains visible');
    assert.equal(db.all('PRAGMA foreign_key_check').length,0);
  } finally { db.close(); }
});
test('teacher cannot edit members or access unassigned programs; optimistic versions reject stale writes',()=>{
  const db=new LocalDatabase(':memory:','sample');
  try { seed(db);
    assert.throws(()=>db.execute(command('member.save',{no:'0001',name:'changed'},1),{id:'teacher',role:'teacher',programs:['P1']}),/관리자/);
    assert.throws(()=>db.execute({action:'roster.read',payload:{program:'P1',session:'S1'}},{id:'teacher',role:'teacher',programs:[]}),/권한/);
    assert.throws(()=>db.execute(command('member.save',{no:'0001',name:'changed'},0),actor),/변경/);
  } finally {db.close();}
});
test('AES-GCM rejects cross-institution, modified ciphertext, wrong key and expired messages',async()=>{
  const key=randomKey(), metadata={institution:'sample',deviceId:id(),requestId:id(),direction:'request',expiresAt:Date.now()+30000};
  const e=await seal(key,metadata,{name:'PRIVATE_NAME'});
  assert.ok(!JSON.stringify(e).includes('PRIVATE_NAME'));
  assert.equal((await open(key,e,{institution:'sample',direction:'request'})).name,'PRIVATE_NAME');
  await assert.rejects(open(key,e,{institution:'another'}));
  await assert.rejects(open(randomKey(),e,{institution:'sample'}));
  await assert.rejects(open(key,{...e,expiresAt:Date.now()-1},{}));
  await assert.rejects(open(key,{...e,ciphertext:'A'+e.ciphertext.slice(1,-4)+'AAAA'},{}));
});
const listen=app=>new Promise(resolve=>{const server=app.listen(0,'127.0.0.1',()=>resolve({server,url:`http://127.0.0.1:${server.address().port}`}));});
const stop=server=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
test('HTTP: /sample encrypted writes reach durable local DB, local viewer is read-only, relay forgets payloads',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'tc-e2e-'));
  const token=randomKey(), relay=createRelay({agents:{sample:token},ttl:3000});
  const r=await listen(relay.app);
  const configFile=path.join(dir,'settings.json');
  const service=await createLocalService({configFile});
  const l=await listen(service.app);
  const localPost=async(endpoint,body)=>{
    const response=await fetch(l.url+endpoint,{method:'POST',headers:{...auth(service),Origin:l.url,'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.status,200,await response.clone().text());return response.json();
  };
  try {
    await localPost('/api/setup',{institution:'sample',relayUrl:r.url,agentToken:token,databaseDirectory:path.join(dir,'db'),backupDirectory:path.join(dir,'cloud')});
    const {pairing:bundle}=await localPost('/api/devices',{role:'admin'}), pairing=JSON.parse(bundle);
    await service.tick();
    const req=command('member.save',{no:'0007',name:'PRIVATE_SENTINEL',phone:'01012345678'});
    async function roundtrip(commandValue) {
      const metadata={institution:'sample',deviceId:pairing.deviceId,requestId:id(),direction:'request',expiresAt:Date.now()+30000};
      const e=await seal(pairing.key,metadata,commandValue);
      const response=await fetch(r.url+'/api/relay/sample/request',{method:'POST',headers:{Authorization:`Bearer ${pairing.relayToken}`,'Content-Type':'application/json'},body:JSON.stringify(e)});
      assert.equal(response.status,200,await response.clone().text());
      const wire=await response.text();assert.ok(!wire.includes('PRIVATE_SENTINEL'));assert.ok(!wire.includes('01012345678'));
      return open(pairing.key,JSON.parse(wire),{...metadata,direction:'response',expiresAt:JSON.parse(wire).expiresAt});
    }
    assert.equal((await roundtrip(req)).data.status,'committed');
    assert.equal((await roundtrip(req)).data.status,'committed');
    assert.equal(service.database.one('SELECT count(*) n FROM members').n,1);
    const read=await roundtrip({action:'catalog.read'});assert.equal(read.data.members[0].name,'PRIVATE_SENTINEL');
    const view=await fetch(l.url+'/api/view',{headers:auth(service)});assert.ok((await view.text()).includes('PRIVATE_SENTINEL'));
    assert.equal((await fetch(l.url+'/api/view',{method:'POST',headers:{...auth(service),Origin:l.url}})).status,404);
    assert.equal((await fetch(l.url+'/api/devices',{method:'POST',headers:{Origin:'https://evil.example','Content-Type':'application/json'},body:'{}'})).status,403);
    const b=await localPost('/api/backup',{});assert.ok(!(await readFile(b.path,'utf8')).includes('PRIVATE_SENTINEL'));
    const config=JSON.parse(await readFile(configFile,'utf8'));
    const restoredFile=path.join(dir,'restored.sqlite');
    await restoreSnapshot(b.path,config,restoredFile);
    const restored=new LocalDatabase(restoredFile,'sample');
    assert.equal(restored.one('SELECT name FROM members').name,'PRIVATE_SENTINEL'); restored.close();
    await assert.rejects(restoreSnapshot(b.path,config,restoredFile),'restore must not overwrite');
    await assert.rejects(restoreSnapshot(b.path,{...config,backupKey:randomKey()},path.join(dir,'wrong.sqlite')));
    assert.equal(relay.stats().pending,0);
    assert.equal((await fetch(r.url+'/sample')).status,200);
    await localPost('/api/devices/revoke',{id:pairing.deviceId});await service.tick();
    const metadata={institution:'sample',deviceId:pairing.deviceId,requestId:id(),direction:'request',expiresAt:Date.now()+30000};
    const denied=await fetch(r.url+'/api/relay/sample/request',{method:'POST',headers:{Authorization:`Bearer ${pairing.relayToken}`,'Content-Type':'application/json'},body:JSON.stringify(await seal(pairing.key,metadata,req))});
    assert.equal(denied.status,403);
  } finally {await stop(l.server);await stop(r.server);await service.close();relay.close();await rm(dir,{recursive:true,force:true});}
});
