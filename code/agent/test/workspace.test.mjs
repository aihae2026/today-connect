import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { 설정불러오기, 연결저장 } from '../src/workspace.mjs';
import { 단독실행 } from '../src/operations.mjs';
import { 폴더연결라우트, 로컬요청 } from '../src/bridge.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'tc-workspace-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const file = path.join(root,'config.json');
  const conf = await 설정불러오기(file);
  conf.폴더.경로 = path.join(root,'old');
  conf.기관.이름 = '시험기관';
  const input = {주소:'https://institution.example/inst-a',서버:'https://api.institution.example',동기화키:'tcsync_test',폴더:conf.폴더.경로};
  const options = {file,verify:async () => ({slug:'inst-a'})};
  return {root,file,conf,input,options};
}
test('설정 없이 시작해도 기본 설정과 PC 연결 코드가 생성되고 재시작 시 유지된다',async t => {
  const f=await fixture(t); const again=await 설정불러오기(f.file);
  assert.equal(again.연결.토큰,f.conf.연결.토큰); assert.equal(again.문자.사용,false);
  await fs.writeFile(f.file,'broken'); await assert.rejects(설정불러오기(f.file));
  assert.equal(await fs.readFile(f.file,'utf8'),'broken');
});
test('최초 연결은 명부 양식을 만들고 잘못된 기관 키는 기존 설정을 바꾸지 않는다',async t => {
  const f=await fixture(t);
  await assert.rejects(연결저장(f.conf,f.input,{...f.options,verify:async()=>({slug:'other'})}),/기관이 다릅니다/);
  assert.equal(f.conf.기관.동기화키,'');
  await 연결저장(f.conf,f.input,f.options);
  assert.match(await fs.readFile(path.join(f.conf.폴더.경로,'회원명부.csv'),'utf8'),/회원번호,이름/);
  assert.equal(f.conf.연결.slug,'inst-a');
});
test('폴더 변경은 자료를 복사하고 원본을 보존하며 기존 웹 연결을 만료시킨다',async t => {
  const f=await fixture(t); await 연결저장(f.conf,f.input,f.options);
  const old=f.conf.폴더.경로; const token=f.conf.연결.토큰;
  await fs.writeFile(path.join(old,'현재출석.xlsx'),'workbook');
  const target=path.join(f.root,'new');
  const result=await 연결저장(f.conf,{...f.input,폴더:target},f.options);
  assert.equal(result.복사됨,true);
  for(const dir of [old,target]) assert.equal(await fs.readFile(path.join(dir,'현재출석.xlsx'),'utf8'),'workbook');
  assert.notEqual(f.conf.연결.토큰,token);
  assert.equal(JSON.parse(await fs.readFile(f.file)).폴더.경로,target);
});
test('비어 있지 않은 폴더·하위 폴더·링크는 기존 자료를 훼손하지 않고 거절한다',async t => {
  const f=await fixture(t); await 연결저장(f.conf,f.input,f.options);
  const target=path.join(f.root,'occupied'); await fs.mkdir(target); await fs.writeFile(path.join(target,'keep'),'keep');
  await assert.rejects(연결저장(f.conf,{...f.input,폴더:target},f.options),/빈 폴더/);
  await assert.rejects(연결저장(f.conf,{...f.input,폴더:path.join(f.input.폴더,'child')},f.options),/상위·하위/);
  await fs.symlink(target,path.join(f.input.폴더,'link'));
  await assert.rejects(연결저장(f.conf,{...f.input,폴더:path.join(f.root,'new')},f.options),/링크/);
  assert.equal(await fs.readFile(path.join(target,'keep'),'utf8'),'keep');
  assert.equal(f.conf.폴더.경로,f.input.폴더);
});
test('설정 저장 실패 시 복사본을 회수하고 원본과 실행 중 설정을 유지한다',async t => {
  const f=await fixture(t); await 연결저장(f.conf,f.input,f.options);
  const old=f.conf.폴더.경로; const target=path.join(f.root,'rollback');
  const impossible=path.join(f.root,'directory'); await fs.mkdir(impossible);
  await assert.rejects(연결저장(f.conf,{...f.input,폴더:target},{...f.options,file:impossible}));
  assert.equal(f.conf.폴더.경로,old); assert.deepEqual(await fs.readdir(target),[]);
  assert.ok((await fs.readdir(old)).includes('회원명부.csv'));
});
test('예약·수동 작업은 순서대로 실행되고 중첩 작업과 실패 뒤 작업도 멈추지 않는다',async()=>{
  const conf={}; const order=[];
  await Promise.all([
    단독실행(conf,async()=>{order.push(1); await new Promise(r=>setTimeout(r,10)); await 단독실행(conf,()=>order.push(2));}),
    단독실행(conf,()=>order.push(3))
  ]);
  await assert.rejects(단독실행(conf,()=>{throw new Error('failure');}));
  await 단독실행(conf,()=>order.push(4)); assert.deepEqual(order,[1,2,3,4]);
});

async function bridgeFixture(t) {
  const f=await fixture(t); await 연결저장(f.conf,f.input,f.options);
  const app=express(); let syncs=0;
  폴더연결라우트(app,f.conf,{동기화:async()=>{syncs++;}});
  app.use((req,res)=>res.status(로컬요청(req)?200:403).json({ok:true}));
  const server=app.listen(0,'127.0.0.1'); await new Promise(r=>server.once('listening',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port;
  const headers={Origin:'https://institution.example',Authorization:'Bearer '+f.conf.연결.토큰};
  const call=(route,init={})=>fetch(base+'/bridge'+route,{...init,headers:{...headers,...init.headers}});
  return {...f,call,base,syncs:()=>syncs};
}
test('기관 출처·연결 코드·기관코드를 모두 확인하고 사전 요청만 무인증 허용한다',async t=>{
  const f=await bridgeFixture(t);
  assert.equal((await f.call('/status?slug=inst-a')).status,200);
  assert.equal((await f.call('/status?slug=other')).status,403);
  assert.equal((await f.call('/status?slug=inst-a',{headers:{Origin:'https://evil.example'}})).status,403);
  assert.equal((await f.call('/status?slug=inst-a',{headers:{Authorization:'Bearer wrong'}})).status,401);
  assert.equal((await f.call('/status?slug=inst-a',{method:'OPTIONS',headers:{Authorization:''}})).status,204);
  assert.equal((await fetch(f.base+'/api/connection',{headers:{Origin:'https://evil.example'}})).status,403);
  assert.equal((await f.call('/sync?slug=inst-a',{method:'POST'})).status,200); assert.equal(f.syncs(),1);
});
test('허용된 파일만 원자적으로 저장하고 오래된 수정·명부 접근·링크를 차단한다',async t=>{
  const f=await bridgeFixture(t); const url='/file/'+encodeURIComponent('현재출석.xlsx')+'?slug=inst-a';
  assert.equal((await f.call(url)).status,404);
  const put=(version,data)=>f.call(url,{method:'PUT',headers:{'Content-Type':'application/octet-stream','X-TC-Version':version},body:data});
  assert.equal((await put('missing','first')).status,200);
  const r=await (await f.call(url)).json(); assert.equal(Buffer.from(r.data,'base64').toString(),'first');
  await fs.writeFile(path.join(f.conf.폴더.경로,'현재출석.xlsx'),'edited in Excel');
  assert.equal((await put(r.version,'stale')).status,409);
  assert.equal(await fs.readFile(path.join(f.conf.폴더.경로,'현재출석.xlsx'),'utf8'),'edited in Excel');
  assert.equal((await f.call('/file/'+encodeURIComponent('회원명부.csv')+'?slug=inst-a')).status,400);
  await fs.symlink(f.file,path.join(f.conf.폴더.경로,'수업.csv'));
  assert.equal((await f.call('/file/'+encodeURIComponent('수업.csv')+'?slug=inst-a')).status,400);
});

test('실제 웹 폴더 어댑터가 PC 파일을 읽고 수정 충돌을 감지하며 재읽기 후 저장한다',async t=>{
  const f=await bridgeFixture(t);
  const {default:vm}=await import('node:vm');
  const html=await fs.readFile(new URL('../../deploy/index.html',import.meta.url),'utf8');
  const code=html.slice(html.indexOf('function pcFolder(record){'),html.indexOf('async function pcConnect(){'));
  const factory=vm.runInNewContext(code+'\npcFolder',{INST_SLUG:'inst-a',AbortSignal,Blob,Uint8Array,atob,
    fetch:(url,init)=>fetch(url,{...init,headers:{...init.headers,Origin:'https://institution.example'}})});
  const h=factory({port:Number(new URL(f.base).port),token:f.conf.연결.토큰,name:'test'});
  assert.equal(await h.queryPermission(),'granted');
  const fh=await h.getFileHandle('현재출석.xlsx',{create:true});
  const w=await fh.createWritable(); await w.write(new Blob(['original'])); await w.close();
  await fs.writeFile(path.join(f.conf.폴더.경로,'현재출석.xlsx'),'edited');
  await assert.rejects(h.verify(),/바뀌었습니다/);
  const changed=await h.getFileHandle('현재출석.xlsx');
  assert.equal(await (await changed.getFile()).text(),'edited');
  await h.verify();
  const w2=await changed.createWritable(); await w2.write(new Blob(['new'])); await w2.close();
  assert.equal(await fs.readFile(path.join(f.conf.폴더.경로,'현재출석.xlsx'),'utf8'),'new');
});

test('기존 브라우저 폴더 이관은 빈 PC 폴더에 복사하고 다른 내용이 있으면 보존한다',async t=>{
  const f=await bridgeFixture(t); const {default:vm}=await import('node:vm');
  const html=await fs.readFile(new URL('../../deploy/index.html',import.meta.url),'utf8');
  const code=html.slice(html.indexOf('function pcFolder(record){'),html.indexOf('async function pcConnect(){'));
  const {pcFolder,pcMigrateFolder}=vm.runInNewContext(code+'\n({pcFolder,pcMigrateFolder})',{INST_SLUG:'inst-a',AbortSignal,Blob,Uint8Array,atob,fsEnsurePermission:async()=>true,
    fetch:(url,init)=>fetch(url,{...init,headers:{...init.headers,Origin:'https://institution.example'}})});
  const h=pcFolder({port:Number(new URL(f.base).port),token:f.conf.연결.토큰,name:'test'});
  const source={async getFileHandle(name){
    if(name!=='현재출석.xlsx'){const e=new Error('missing');e.name='NotFoundError';throw e;}
    return {getFile:async()=>new Blob(['legacy workbook'])};
  }};
  const first=await pcMigrateFolder(source,h);
  assert.deepEqual([...first.copied],['현재출석.xlsx']);
  const file=path.join(f.conf.폴더.경로,'현재출석.xlsx');
  assert.equal(await fs.readFile(file,'utf8'),'legacy workbook');
  await fs.writeFile(file,'other workbook');
  /* 2026-10-14 D5 — 다르면 던지지 않고(연결을 막지 않는다) 이름만 돌려준다. 덮어쓰기는 여전히 없다. */
  const second=await pcMigrateFolder(source,h);
  assert.deepEqual([...second.differ],['현재출석.xlsx']); assert.equal(second.copied.length,0);
  assert.equal(await fs.readFile(file,'utf8'),'other workbook');
});

test('잘못된 설정이 섞여 있으면 앞에서 검사한 값도 실행 설정에 반영하지 않는다',async()=>{
  const {설정바꾸기}=await import('../src/settings.mjs');
  const conf={문자:{사용:false,모의발송:true}};
  await assert.rejects(설정바꾸기(conf,{'문자.사용':true,'문자.하루최대':-1}));
  assert.equal(conf.문자.사용,false);
});
test('기관 서버(API) 주소에는 기본값이 없고, 이미 저장된 값은 그대로 유지하며, 없으면 연결 저장을 거절한다',async t => {
  const f=await fixture(t);
  assert.equal(f.conf.기관.서버,'','새 설정에 운영 서버 기본값을 넣지 않는다');
  assert.ok(!JSON.stringify(JSON.parse(await fs.readFile(f.file,'utf8'))).includes('workers.dev'));
  await assert.rejects(연결저장(f.conf,{...f.input,서버:''},f.options),/서버\(API\) 주소/);
  await assert.rejects(연결저장(f.conf,{...f.input,서버:'http://api.example'},f.options),/https/);
  await 연결저장(f.conf,{...f.input,서버:'https://api.example/path'},f.options);
  assert.equal(f.conf.기관.서버,'https://api.example');
  // 기존 설치: 이전 판이 저장해 둔 서버 값은 읽기·연결 저장 뒤에도 그대로다.
  const old=path.join(f.root,'old-config.json');
  await fs.writeFile(old,JSON.stringify({기관:{서버:'https://legacy-api.example',동기화키:''},폴더:{경로:path.join(f.root,'legacy')}}));
  const legacy=await 설정불러오기(old);
  assert.equal(legacy.기관.서버,'https://legacy-api.example');
  await 연결저장(legacy,{주소:'https://institution.example/inst-a',동기화키:'tcsync_test',폴더:legacy.폴더.경로},{file:old,verify:async()=>({slug:'inst-a'})});
  assert.equal(JSON.parse(await fs.readFile(old,'utf8')).기관.서버,'https://legacy-api.example');
});
