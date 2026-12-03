// 교차 확인용(시험 전용): node excel-xcheck.mjs <tc-xlsx.js> <우리 xlsx> <JS 출력 xlsx>
//  stdout: { readOurs, readTheirs }  — 시트는 [[이름, 행들]] (구멍은 JSON null)
//  부수 파일: <JS 출력>.plain (무압축 원본), <JS 출력> (deflate 로 다시 묶은 것)
import fs from 'node:fs';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const [, , xlsxPath, ours, jsOut] = process.argv;
const X = require(xlsxPath);
const toJson = m => [...m].map(([n, rows]) => [n, rows]);
const readOurs = await X.xlsxParse(fs.readFileSync(ours));
const sample = [
  { name: '수업', rows: [X.HD.cls, ['k1', '노래 "교실"', '월', '10:00', '<1층>&', '', null, 15], ['k2', '=SUM(A1)', '화', 0.4166666666666667, "it's", 'x\ny', 'tab\tz', 12.5]] },
  { name: '참여자', rows: [X.HD.mem, ['000123', '한글 이름', 'k1', '노래'], [], ['tmp-abc', '새사람', '', '미술']] },
  { name: '백업 10-13 15시00분', rows: [['백업 시점', '2026. 10. 13. 오후 3:00:00'], [], ['[수업]'], ['a', , 'c']] },
];
sample[1].rows[5] = ['999', '구멍 뒤 행'];
const now = new Date('2026-09-16T01:00:00.000Z');
const plain = Buffer.from(await X.xlsxBlob(sample, now).arrayBuffer());
fs.writeFileSync(jsOut + '.plain', plain);
const zip = await X.zipRead(plain);
const enc = new TextEncoder();
const parts = [], central = []; let off = 0, n = 0;
for (const [name, e] of zip) {
  const raw = e.raw, comp = zlib.deflateRawSync(Buffer.from(raw)), nm = enc.encode(name), crc = X.crc32(raw);
  const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
  h.writeUInt32LE(crc, 14); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(nm.length, 26);
  parts.push(h, Buffer.from(nm), comp);
  const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
  c.writeUInt32LE(crc, 16); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(nm.length, 28); c.writeUInt32LE(off, 42);
  central.push(c, Buffer.from(nm)); off += 30 + nm.length + comp.length; n++;
}
const cd = Buffer.concat(central), end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(n, 8); end.writeUInt16LE(n, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
fs.writeFileSync(jsOut, Buffer.concat([...parts, cd, end]));
const readTheirs = await X.xlsxParse(fs.readFileSync(jsOut));
process.stdout.write(JSON.stringify({ readOurs: toJson(readOurs), readTheirs: toJson(readTheirs) }));
