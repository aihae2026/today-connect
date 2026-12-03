// Isolated local preview: fabricated records, ephemeral keys, no production APIs.
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRelay } from '../src/local-first/relay.mjs';
import { createLocalService } from '../src/local-first/service.mjs';
import { randomKey, id } from '../src/local-first/crypto.mjs';
import { readKey, launchUrl } from '../src/local-first/session.mjs';
const dir = await mkdtemp(path.join(os.tmpdir(),'tc-local-preview-'));
const token = randomKey(), actual = createRelay({agents:{demo:token}});
const relayServer = actual.app.listen(8790,'127.0.0.1');
await new Promise(r=>relayServer.once('listening',r));
const service=await createLocalService({configFile:path.join(dir,'settings.json')});
const localServer=service.app.listen(8789,'127.0.0.1');
await new Promise(r=>localServer.once('listening',r));
async function post(route,payload) {
  const response=await fetch(`http://127.0.0.1:8789${route}`,{method:'POST',headers:{Origin:'http://127.0.0.1:8789','Content-Type':'application/json','X-TC-Local-Key':readKey(service.keyFile)},body:JSON.stringify(payload)});
  if (!response.ok) throw new Error('Preview setup failed'); return response.json();
}
await post('/api/setup',{institution:'demo',relayUrl:'http://127.0.0.1:8790',agentToken:token,databaseDirectory:path.join(dir,'db'),backupDirectory:path.join(dir,'cloud')});
const cmd=(action,payload,baseVersion=0)=>service.database.execute({operationId:id(),action,payload,baseVersion},{id:'fixture',role:'admin'});
cmd('program.save',{code:'P1',name:'스마트폰 기초',time:'월·수 10:00~11:00',place:'정보교육실',instructor:'예시강사',capacity:10});
cmd('member.save',{no:'0001',name:'예시참여자',phone:'01000000000'});
cmd('member.save',{no:'0002',name:'예시퇴록자',phone:''});
for (const member of ['0001','0002']) cmd('enrollment.change',{program:'P1',member,status:'active',effective:'2026-01-01T00:00:00Z'});
cmd('session.save',{id:'S1',program:'P1',starts:'2026-01-02T01:00:00Z',status:'scheduled'});
cmd('attendance.record',{session:'S1',member:'0002',status:'present'});
cmd('enrollment.change',{program:'P1',member:'0002',status:'cancelled',effective:'2026-01-03T00:00:00Z'},1);
const {pairing}=await post('/api/devices',{role:'admin'});
await writeFile(path.join(dir,'preview-pairing.json'),pairing,{mode:0o600});
console.log(`PREVIEW_DIR=${dir}\n웹: http://127.0.0.1:8790/demo\n뷰어(1회용 링크, 2분 유효): ${launchUrl('http://localhost:8789',readKey(service.keyFile))}`);
process.on('SIGTERM',async()=>{await service.close();actual.close();localServer.close();relayServer.close();await rm(dir,{recursive:true,force:true});process.exit(0);});
