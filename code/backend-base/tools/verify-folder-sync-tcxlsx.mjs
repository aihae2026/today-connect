/*
 * 폴더 양방향 동기화 검증 — **공유 모듈 deploy/tc-xlsx.js 기준** (2026-10-13 excel-pc 보조 스크립트)
 *
 * verify-folder-sync.mjs(36건, index.html 을 jsdom 으로 로드)와 **같은 검사**를 jsdom 없이 Node 에서
 * 모듈에 직접 돌린다. 원본 스크립트는 손대지 않는다 — 두 스크립트가 함께 통과해야 "코드 한 벌" 이다.
 * 차이는 호출 형태뿐이다: fsPlanFromWorkbook(sheets) → fsPlanFromWorkbook(sheets, CLASSES).
 *
 * 실행: cd backend-base && node tools/verify-folder-sync-tcxlsx.mjs
 */
import zlib from "node:zlib";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const w = require(path.join(ROOT, "deploy/tc-xlsx.js"));

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);
let CLASSES = [];
const setClasses = (list) => { CLASSES = list; };
const G = (name) => w[name];
const HD = w.HD, SH = w.SH;

// ── 1. 왕복 ────────────────────────────────────────────────────────────────
section("1. 우리가 쓴 엑셀을 우리가 다시 읽는다");
const sheets = [
  { name: "수업", rows: [
    ["수업ID","수업명","요일","시간","장소","강사","담당","정원"],
    ["k1","노래교실","월","10:00-11:00","3층 강당","박OO","김OO",15],
  ]},
  { name: "참여자", rows: [
    ["회원번호","이름","수업ID","수업명"],
    ["000123","김OO","k1","노래교실"],
    ["","이OO","k1","노래교실"],
  ]},
  { name: "출결", rows: [
    ["날짜","회차","수업ID","수업명","회원번호","이름","상태"],
    ["9/1(월)",1,"k1","노래교실","000123","김OO","출석"],
  ]},
];
const blob = w.xlsxBlob(sheets);
const back = await w.xlsxParse(await blob.arrayBuffer());
ok("시트 3장", back.size === 3, [...back.keys()].join(","));
const cls = w.sheetObjs(back.get("수업"), HD.cls);
ok("수업 1행", cls.length === 1, JSON.stringify(cls));
ok("한글이 깨지지 않는다", cls[0]["수업명"] === "노래교실" && cls[0]["장소"] === "3층 강당", JSON.stringify(cls[0]));
ok("정원은 숫자 셀로 나가고 문자로 돌아온다", cls[0]["정원"] === "15", cls[0]["정원"]);
const mem = w.sheetObjs(back.get("참여자"), HD.mem);
ok("회원번호의 앞자리 0 이 살아 있다", mem[0]["회원번호"] === "000123", mem[0]["회원번호"]);
ok("빈 회원번호는 빈 문자열", mem[1]["회원번호"] === "", JSON.stringify(mem[1]));

// ── 2. 엑셀이 저장한 파일 ─────────────────────────────────────────────────
section("2. 엑셀이 저장한 파일(압축 + sharedStrings)을 읽는다 — Node 는 zlib 경로");
function excelStyleXlsx() {
  const enc = new TextEncoder();
  const H = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const strings = ["수업ID","수업명","요일","시간","장소","강사","담당","정원","k1","합창교실","화","13:00-14:00","2층","최OO","김OO"];
  const sst = `${H}<sst xmlns="${NS}" count="${strings.length}" uniqueCount="${strings.length}">`
    + strings.map((s) => `<si><t>${s}</t></si>`).join("") + `</sst>`;
  const cell = (ref, i) => `<c r="${ref}" t="s"><v>${i}</v></c>`;
  const sheet = `${H}<worksheet xmlns="${NS}"><sheetData>`
    + `<row r="1">${["A1","B1","C1","D1","E1","F1","G1","H1"].map((r, i) => cell(r, i)).join("")}</row>`
    + `<row r="2">${cell("A2",8)}${cell("B2",9)}${cell("C2",10)}${cell("D2",11)}${cell("E2",12)}${cell("F2",13)}${cell("G2",14)}<c r="H2"><v>20</v></c></row>`
    + `</sheetData></worksheet>`;
  const wbXml = `${H}<workbook xmlns="${NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
    + `<sheets><sheet name="수업" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const rels = `${H}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>`
    + `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`
    + `</Relationships>`;
  const root = `${H}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const ct = `${H}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`;
  const files = [
    ["[Content_Types].xml", ct], ["_rels/.rels", root],
    ["xl/workbook.xml", wbXml], ["xl/_rels/workbook.xml.rels", rels],
    ["xl/sharedStrings.xml", sst], ["xl/worksheets/sheet1.xml", sheet],
  ].map(([name, text]) => { const raw = enc.encode(text); return { name, raw, comp: zlib.deflateRawSync(Buffer.from(raw)) }; });
  const parts = [], central = [];
  let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = w.crc32(f.raw);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(f.comp.length, 18); h.writeUInt32LE(f.raw.length, 22);
    h.writeUInt16LE(name.length, 26);
    parts.push(h, Buffer.from(name), f.comp);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(f.comp.length, 20); c.writeUInt32LE(f.raw.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
    central.push(c, Buffer.from(name));
    off += 30 + name.length + f.comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}
const excelBuf = excelStyleXlsx();
const fromExcel = await w.xlsxParse(excelBuf);
const eCls = w.sheetObjs(fromExcel.get("수업"), HD.cls);
ok("압축된 파일을 푼다", eCls.length === 1, JSON.stringify([...fromExcel.keys()]));
ok("sharedStrings 를 풀어 읽는다", eCls[0] && eCls[0]["수업명"] === "합창교실", JSON.stringify(eCls[0]));
ok("숫자 셀도 읽는다", eCls[0] && eCls[0]["정원"] === "20", eCls[0] && eCls[0]["정원"]);

// ── 3. 열 순서 ────────────────────────────────────────────────────────────
section("3. 사람이 엑셀에서 열을 옮겨도 머리글 이름으로 따라간다");
const moved = w.sheetObjs([["수업명","정원","수업ID","요일"], ["노래교실", 15, "k1", "월"]], HD.cls);
ok("옮긴 열을 제자리로", moved[0]["수업ID"] === "k1" && moved[0]["정원"] === "15" && moved[0]["요일"] === "월", JSON.stringify(moved[0]));
ok("없는 열은 빈 값", moved[0]["강사"] === "", JSON.stringify(moved[0]));

// ── 4~7. 변경안 ───────────────────────────────────────────────────────────
section("4. 변경안 — 새 수업·바뀐 수업·명단·출결을 잡는다");
setClasses([
  { id:"k1", name:"노래교실", day:"월", time:"10:00-11:00", place:"3층", tch:"박OO", mgr:"김OO", cap:15,
    cur:5, dates:["7/27(월)","8/3(월)","8/10(월)","8/17(월)","8/24(월)","8/31(월)"],
    _iso:["2026-07-27","2026-08-03","2026-08-10","2026-08-17","2026-08-24","2026-08-31"],
    rows:[{ name:"김OO", memberNo:"000123", tail:"", hist:["","","","출석","",""] },
          { name:"이OO", memberNo:"000124", tail:"", hist:["","","","","",""] }] },
  { id:"k2", name:"체조교실", day:"화", time:"14:00-15:00", place:"", tch:"", mgr:"", cap:12,
    cur:3, dates:["8/12(화)","8/19(화)","8/26(화)","9/2(화)","9/9(화)","9/16(화)"], rows:[] },
]);
const mk = (rows) => new Map(rows);
let plan = w.fsPlanFromWorkbook(mk([
  ["수업", [HD.cls,
    ["k1","노래교실","월","10:00-11:00","4층","박OO","김OO",20],
    ["","미술교실","목","09:00-10:00","2층","최OO","김OO",8],
    ["k2","체조교실","무","14:00-15:00","","","",12],
  ]],
  ["참여자", [HD.mem,
    ["000123","김OO","k1","노래교실"],
    ["000124","이△△","k1","노래교실"],
    ["","박OO","k1","노래교실"],
    ["","정OO","","미술교실"],
  ]],
  ["출결", [HD.att,
    ["8/17(월)",4,"k1","노래교실","000123","김OO","결석"],
    ["8/24(월)",5,"k1","노래교실","000124","이△△",""],
    ["9/1(월)",4,"k1","노래교실","000124","이△△","결석"],
  ]],
]), CLASSES);
ok("새 수업 1건", plan.clsNew.length === 1 && plan.clsNew[0].name === "미술교실", JSON.stringify(plan.clsNew));
ok("새 수업의 명단을 수업명으로 이었다", (plan.clsNew[0]._members || []).length === 1, JSON.stringify(plan.clsNew[0]._members));
ok("바뀐 수업 1건", plan.clsUpd.length === 1, JSON.stringify(plan.clsUpd));
ok("무엇이 바뀌었는지 적는다", plan.clsUpd[0].diffs.length === 2 && plan.clsUpd[0].diffs.join().includes("장소"), JSON.stringify(plan.clsUpd[0].diffs));
ok("참여자 추가 1건", plan.memAdd.length === 1 && plan.memAdd[0].name === "박OO", JSON.stringify(plan.memAdd));
ok("이름 정정 1건", plan.memRen.length === 1 && plan.memRen[0].to === "이△△", JSON.stringify(plan.memRen));
ok("빠진 사람 없음", plan.memDel.length === 0, JSON.stringify(plan.memDel));
ok("출결 변경 1건", plan.att.length === 1 && plan.att[0].to === "결석", JSON.stringify(plan.att));
ok("출결은 회차가 아니라 날짜로 열을 찾는다", plan.att[0] && plan.att[0].round === 4 && plan.att[0].date === "8/17(월)", JSON.stringify(plan.att));
ok("날짜가 열에 없으면 저장하지 않고 읽지 못한 줄로 보낸다", plan.bad.some((b) => /9\/1.*열.*없습니다/.test(b)), JSON.stringify(plan.bad));
ok("출결 빈칸은 변경으로 보지 않는다", !plan.att.some((a) => a.to === ""), JSON.stringify(plan.att));

section("5. 잘못 적힌 한 줄이 수업 삭제로 번지지 않는다");
ok("요일이 깨진 k2 를 건너뛴다", plan.bad.some((b) => /체조교실/.test(b)), JSON.stringify(plan.bad));
ok("그래도 k2 는 삭제 후보가 아니다", !plan.clsDel.some((c) => c.id === "k2"), JSON.stringify(plan.clsDel));

section("6. 진짜로 빠진 수업만 삭제 후보가 된다");
plan = w.fsPlanFromWorkbook(mk([["수업", [HD.cls, ["k1","노래교실","월","10:00-11:00","3층","박OO","김OO",15]]]]), CLASSES);
ok("k2 만 삭제 후보", plan.clsDel.length === 1 && plan.clsDel[0].id === "k2", JSON.stringify(plan.clsDel));
ok("명단 시트가 없으면 명단은 건드리지 않는다", plan.memDel.length === 0 && plan.memAdd.length === 0);

section("7. 수업 시트가 비면 삭제로 보지 않는다 (필터 걸고 저장한 파일)");
plan = w.fsPlanFromWorkbook(mk([["수업", [HD.cls]]]), CLASSES);
ok("삭제 후보 0건", plan.clsDel.length === 0, JSON.stringify(plan.clsDel));
ok("왜 건너뛰었는지 알려 준다", plan.bad.some((b) => /데이터가 없습니다/.test(b)), JSON.stringify(plan.bad));

section("8. 시트 이름 규칙");
const bname = w.fsBackupName(new Date(2026, 8, 2, 15, 30));
ok("백업 이름에 콜론이 없다", !bname.includes(":"), bname);
ok("엑셀 금지문자가 없다", !/[:\\\/?*\[\]]/.test(bname), bname);
ok("31자 이하", bname.length <= 31, String(bname.length));
ok("백업 접두사로 알아볼 수 있다", bname.startsWith(G("BACKUP_PREFIX")), bname);

section("9. [출결] 날짜 칸 — 연도 포함 형식(2026-10-13 X5)과 옛 형식을 함께 읽는다");
{
  const k1 = w.fsAttDateKey("2026-01-05(월)");
  ok("연도 포함 → iso 로 정확히", k1 && k1.iso === "2026-01-05" && k1.md === "01-05", JSON.stringify(k1));
  const k2 = w.fsAttDateKey("1/5(월)");
  ok("옛 파일(연도 없음) → 월-일", k2 && k2.iso === "" && k2.md === "01-05", JSON.stringify(k2));
  ok("날짜 없는 칸 \"—\" 은 날짜로 읽지 않는다", w.fsAttDateKey("—") === null);
  const csv = w.toCsv(HD.mem, [["000123", "=1+1", "k1", "노래교실"]]);
  ok("CSV 수식 주입 방어 — 접두가 붙는다", csv.includes(",'=1+1,"), JSON.stringify(csv));
}

console.log(`\n${fail === 0 ? "✅" : "❌"}  통과 ${pass} · 실패 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
