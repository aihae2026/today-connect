// sync(server 모드)·local-first 순수 함수 골든 벡터 생성기. w15-rust 에서: node rust/golden/gen/sync-vectors.mjs
//   → rust/golden/data/sync/vectors/*.json, rust/golden/data/local-first/vectors/*.json
// 각 파일: [{name, fn, input, output}] — output 이 {error} 면 그 문구로 throw 해야 한다. 데이터는 전부 가짜.
// 시나리오 골든(sync/once·resident, local-first/session.json)은 rust/golden/gen/scenarios.mjs 가 만든다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const imp = p => import(pathToFileURL(path.join(ROOT, 'agent/src', p)).href);
const OUT = process.env.TC_GOLDEN_OUT || path.join(ROOT, 'rust/golden/data');
const write = (rel, v) => { const f = path.join(OUT, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 1) + '\n'); console.log(rel); };
const run = (fn, f, inputs) => inputs.map(([name, input]) => { let output; try { output = f(input); } catch (e) { output = { error: e.message }; } return { name, fn, input, output: output === undefined ? null : output }; });

const store = await imp('store.mjs');
const sens = await imp('sens.mjs');
const send = await imp('send.mjs');
const server = await imp('server.mjs');
const ws = await imp('workspace.mjs');
const svc = await imp('local-first/service.mjs');

// 전화번호검사
write('sync/vectors/phone.json', run('전화번호검사', store.전화번호검사, [
  ['mobile-dash', '010-0000-0001'], ['mobile-plain', '01000000002'], ['plus82', '+82 10-0000-0003'], ['seoul', '02-000-0000'],
  ['local', '031-000-0000'], ['voip', '070-0000-0000'], ['safe', '0505-000-0000'], ['missing-zero', '1000000006'],
  ['short', '0100000'], ['long', '0100000000100000'], ['odd', '0990000000'], ['empty', ''], ['null', null], ['spaces', '  '],
].map(([n, v]) => [n, v])));

// 바이트·종류 (SENS EUC-KR 근사)
const texts = [['ascii', 'hello'], ['hangul', '가나다'], ['mixed-90', 'a'.repeat(88) + '가'], ['mixed-91', 'a'.repeat(89) + '가'], ['emoji', '안녕😀'], ['newline', '줄\r\n바꿈']];
write('sync/vectors/bytes.json', [
  ...run('byteLength', sens.byteLength, texts), ...run('messageType', sens.messageType, texts)]);

// KST 시각 문자열(발송이력 시각)
write('sync/vectors/kst-time.json', run('KST시각', ms => send.KST시각(new Date(ms)), [
  ['utc-midnight', Date.parse('2026-10-29T15:00:00.000Z')], ['utc-noon', Date.parse('2026-10-30T03:04:05.678Z')]]));

// 제외맞추기
const 보낼것 = [
  { 회원번호: '90001', 수업ID: 'k1', 날짜: '2026-10-30' }, { 회원번호: '90001', 수업ID: 'k2', 날짜: '2026-10-30' },
  { 회원번호: '90002', 수업ID: 'k1', 날짜: '2026-10-30' }, { 회원번호: ' 90003 ', 수업ID: 'k1', 날짜: '2026-10-30' }];
const mapOut = ({ 맞음, 모호 }) => ({ 맞음: [...맞음].map(([i, x]) => [i, x]), 모호: [...모호].sort((a, b) => a - b) });
write('sync/vectors/exclusion-match.json', run('제외맞추기', ({ 보낼것, 제외 }) => mapOut(send.제외맞추기(보낼것, 제외)), [
  ['new-format', { 보낼것, 제외: [{ 회원번호: '90001', 수업ID: 'k2', 날짜: '2026-10-30', 사유: '결석이 아닙니다', 코드: 'NOT_ABSENT' }] }],
  ['old-format-unique', { 보낼것, 제외: [{ 회원번호: '90002', 사유: '결석계' }] }],
  ['old-format-ambiguous', { 보낼것, 제외: [{ 회원번호: '90001', 사유: '상한' }] }],
  ['dup-in-request', { 보낼것, 제외: [{ 회원번호: '90002', 코드: 'DUP_IN_REQUEST', 사유: '요청 안 중복' }, { 회원번호: '90002', 사유: '요청 안 중복입니다' }] }],
  ['trim', { 보낼것, 제외: [{ 회원번호: '90003', 수업ID: 'k1', 날짜: '2026-10-30', 사유: 'x' }] }],
  ['no-match', { 보낼것, 제외: [{ 회원번호: '99999', 수업ID: 'k9', 날짜: '2026-10-30', 사유: 'x' }] }],
  ['ambiguous-then-exact', { 보낼것, 제외: [{ 회원번호: '90001', 사유: 'a' }, { 회원번호: '90001', 수업ID: 'k1', 날짜: '2026-10-30', 사유: 'b' }] }],
]));

// 출결키·번호접기
write('sync/vectors/attendance-key.json', [
  ...run('번호접기', server.번호접기, [['zeros', '00090001'], ['zero', '0'], ['000', '000'], ['alpha', 'M0001'], ['space', ' 012 '], ['null', null]]),
  ...run('출결키', ({ 수업ID, 날짜, 회원번호 }) => server.출결키(수업ID, 날짜, 회원번호), [['basic', { 수업ID: 'k1', 날짜: '2026-10-30', 회원번호: '090001' }]]),
]);

// 한국어 정렬(localeCompare ko) — Rust 는 ICU 와 같은 차례를 내야 한다
const names = ['노래교실', '체조교실', '가나다', '가나', 'ㄱ교실', 'A반', 'a반', '1반', '10반', '2반', '한글', '힐링', '(명부에 없음)', '김가짜', '김 가짜', '', '老人'];
write('sync/vectors/collation.json', [{ name: 'ko-sort', fn: 'sortKo', input: names, output: [...names].sort((a, b) => a.localeCompare(b, 'ko')) },
  { name: 'plain-sort', fn: 'sortPlain(String.localeCompare 기본 로캘 — 회원번호·날짜 비교용)', input: ['90002', '090001', '9', 'M1', 'm1', '10', '2026-10-30', '2026-09-30'], output: ['90002', '090001', '9', 'M1', 'm1', '10', '2026-10-30', '2026-09-30'].sort((a, b) => a.localeCompare(b)) }]);

// 클라우드 폴더 판정
write('sync/vectors/cloud-folder.json', run('클라우드동기화폴더', store.클라우드동기화폴더, [
  ['onedrive-biz', 'C:\\Users\\a\\OneDrive - 가짜복지관\\자료'], ['onedrive-personal', 'C:/Users/a/OneDrive/자료'], ['dropbox', '/Users/a/Dropbox/x'],
  ['gdrive', 'G:\\내 드라이브\\x'], ['icloud', '/Users/a/iCloud Drive/x'], ['mybox', 'D:\\NAVER MYBOX\\x'], ['plain', 'C:\\오늘의연결\\자료'], ['empty', '']]));

// 주소 검증
write('sync/vectors/address.json', [
  ...run('기관주소', ws.기관주소, [['ok', 'https://web.example.invalid/Inst-A/extra'], ['encoded', 'https://web.example.invalid/%EA%B0%80'], ['http', 'http://web.example.invalid/inst-a'], ['no-slug', 'https://web.example.invalid/'], ['userinfo', 'https://u:p@web.example.invalid/inst-a'], ['bad', 'nope']]),
  ...run('서버주소', ws.서버주소, [['ok', 'https://api.example.invalid/path?q=1'], ['empty', ''], ['http', 'http://api.example.invalid'], ['bad', 'nope']]),
]);

// CSV 바이트(쓰기·덧붙이기) — 인용·BOM·CRLF·타입 변환
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-csv-gen-'));
const cols = ['a', 'b', 'c'];
const rows = [
  { a: 'plain', b: '쉼표,있음', c: '따옴표"있음' }, { a: '줄\n바꿈', b: '캐리지\r리턴', c: ' 앞뒤 공백 ' },
  { a: 0, b: true, c: false }, { a: null, b: undefined, c: '' }, { a: '=SUM(A1)', b: '+1', c: '-1' }, { a: '세미;콜론', b: '탭\t문자', c: '#' },
];
const csvCases = [];
{ const f = path.join(tmp, 'w.csv'); await store.쓰기(f, cols, rows); csvCases.push({ name: 'write', fn: '쓰기', input: { columns: cols, rows }, output: { base64: fs.readFileSync(f).toString('base64'), text: fs.readFileSync(f, 'utf8') } }); }
{ const f = path.join(tmp, 'a.csv'); await store.덧붙이기(f, cols, rows.slice(0, 1)); await store.덧붙이기(f, cols, rows.slice(1, 2)); csvCases.push({ name: 'append-twice', fn: '덧붙이기×2', input: { columns: cols, first: rows.slice(0, 1), second: rows.slice(1, 2) }, output: { base64: fs.readFileSync(f).toString('base64'), text: fs.readFileSync(f, 'utf8') } }); }
{ const f = path.join(tmp, 'e.csv'); await store.쓰기(f, cols, []); csvCases.push({ name: 'header-only', fn: '쓰기', input: { columns: cols, rows: [] }, output: { base64: fs.readFileSync(f).toString('base64'), text: fs.readFileSync(f, 'utf8') } }); }
{ const f = path.join(tmp, 'r.csv'); fs.writeFileSync(f, '\uFEFF a , b ,c\r\n 1 ,"x, y",\n\n2,"줄\r\n바꿈",z\r\n'); csvCases.push({ name: 'read', fn: '읽기', input: { text: fs.readFileSync(f, 'utf8') }, output: await store.읽기(f) }); }
fs.rmSync(tmp, { recursive: true, force: true });
write('sync/vectors/csv.json', csvCases);

// 명부 찾기(앞자리 0 보정·중복)
const 명부 = new store.명부맵();
for (const no of ['90001', '090002', '0090003', '90003', 'M0001']) 명부.set(no, { 회원번호: no });
write('sync/vectors/roster-lookup.json', run('명부맵.찾기', no => { const f = 명부.찾기(no); return { 항목: f.항목?.회원번호 ?? null, 명부번호: f.명부번호 ?? null, 보정: f.보정, 중복: f.중복 }; },
  [['exact', '90001'], ['strip-zero', '0090001'], ['add-zero', '90002'], ['dup', '90003'], ['dup-z', '000090003'], ['alpha', 'M0001'], ['alpha-nozero', 'M1'], ['none', '12345']]));

// 발송금지 판정식(시각을 입력으로 뺀 순수식 — auto.mjs:15-19)
const quiet = ({ 시작, 끝, h }) => (시작 > 끝 ? (h >= 시작 || h < 끝) : (h >= 시작 && h < 끝));
write('sync/vectors/quiet-hours.json', run('발송금지중(h)', quiet, [[21, 8], [0, 0], [9, 18], [23, 23], [12, 11]].flatMap(([s, e]) => [0, 7, 8, 12, 20, 21, 23].map(h => [`${s}-${e}@${h}`, { 시작: s, 끝: e, h }]))));

// local-first: 경로 비교·공개 오류 문구·요청 해시(JSON.stringify 키 순서)
write('local-first/vectors/same-path.json', run('samePath', ({ a, b, platform }) => svc.samePath(a, b, platform), [
  ['win-case', { a: 'C:\\Data\\DB', b: 'c:\\data\\db\\', platform: 'win32' }], ['win-diff', { a: 'C:\\Data\\DB', b: 'C:\\Data\\DB2', platform: 'win32' }],
  ['win-slash', { a: 'C:/Data/DB', b: 'C:\\Data\\DB', platform: 'win32' }], ['posix-case', { a: '/data/DB', b: '/data/db', platform: 'linux' }], ['posix-trailing', { a: '/data/db/', b: '/data/db', platform: 'linux' }]]));
const { createHash } = await import('node:crypto');
write('local-first/vectors/request-hash.json', run('sha256hex(JSON.stringify(request))', r => createHash('sha256').update(JSON.stringify(r)).digest('hex'), [
  ['attendance', { operationId: 'op9', action: 'attendance.record', payload: { session: 's1', member: 'm1', status: 'present' }, baseVersion: 0 }],
  ['key-order-matters', { action: 'attendance.record', operationId: 'op9', baseVersion: 0, payload: { member: 'm1', session: 's1', status: 'present' } }],
  ['unicode', { operationId: 'op2', action: 'member.save', payload: { no: 'm1', name: '홍길동', phone: '010-0000-0001' } }]]));
write('local-first/vectors/envelope-aad.json', run('aad', e => Buffer.from(JSON.stringify([e.v, e.institution, e.deviceId, e.requestId, e.direction, e.expiresAt])).toString('utf8'), [
  ['request', { v: 1, institution: 'inst-a', deviceId: '00000000-0000-4000-8000-000000000001', requestId: 'r1', direction: 'request', expiresAt: 1790000000000 }]]));
