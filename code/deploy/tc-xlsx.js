/* 오늘의연결 — 엑셀(xlsx)·CSV 공유 모듈 (2026-10-13 PC 원본 전환 · excel-pc)
 *
 * ═══ 무엇을 하나 ══════════════════════════════════════════════════════════════
 * deploy/index.html 안에 있던 자체 구현 엑셀 코드(무압축 zip + OOXML 쓰기, 압축 zip 읽기, CSV 쓰기·
 * 수식 차단(X3), 세 표 머리글(HD), 연도 날짜(X5), 변경안 fsPlanFromWorkbook)를 **그대로** 떼어 내
 * 브라우저와 Node(PC 프로그램)가 한 벌로 쓴다. 두 벌로 갈라 두면 언젠가 어긋난다.
 *
 * ═══ 로드 방식 ═══════════════════════════════════════════════════════════════
 *   브라우저  script 태그(src="/tc-xlsx.js", index.html 의 tc-sync.js 와 같은 자리)  → window.TcXlsx 와 **같은 이름의 전역 함수**(xlsxParse …)
 *   Node      const X = require("./tc-xlsx.js")  또는  import X from "./tc-xlsx.js"  (CJS — 루트 package.json 에 type 없음)
 * 의존성 0 · CDN 0 — 기관 망이 CDN 을 막는다는 전제는 index.html 과 같다.
 *   · 압축 해제: 브라우저 DecompressionStream("deflate-raw") / Node node:zlib.inflateRawSync (X4 문제가 PC 엔 없다)
 *   · XML: 브라우저 DOMParser / Node 는 아래 miniXml(OOXML 에 필요한 만큼만 — 요소·속성·텍스트·엔티티·CDATA)
 *
 * ═══ index.html 과 다른 점(시그니처) — web-adapt 가 바꿀 때 볼 것 ═════════════════
 *   index.html 의 fsRows()·fsCurrentSheets()·fsPlanFromWorkbook(sheets) 는 전역 CLASSES 를 직접 읽었다.
 *   별도 파일에서는 그 렉시컬 전역에 닿을 수 없으므로 **classes 를 인자로 받는다**:
 *     fsRows(classes, opts) · fsCurrentSheets(classes, opts) · fsPlanFromWorkbook(sheets, classes, opts)
 *     fsBuildFiles(classes, { institution, stamp, sheetCols })
 *   opts.classDatesISO(c): c._iso 가 없을 때 열 날짜를 만드는 함수(index.html 의 classDatesISO). 없으면 c._iso 만 쓴다.
 *   그 밖의 함수는 이름·인자·동작이 index.html 과 같다. zipStore(entries, now)·xlsxBlob(sheets, now) 의
 *   둘째 인자는 시험용(zip 헤더 시각 고정) — 안 넘기면 new Date() 로 index.html 과 같다.
 */
(function (root, factory) {
  "use strict";
  var api = factory(root);
  if (typeof module === "object" && module && module.exports) module.exports = api;
  root.TcXlsx = api;
  /* 브라우저: index.html 의 현행 호출부가 같은 이름으로 부를 수 있게 전역에도 올린다.
     index.html 안에 같은 이름의 function 선언이 아직 남아 있으면 그쪽이 덮는다(렉시컬 const 는 그림자) — 충돌 없음. */
  if (typeof window !== "undefined" && root === window) {
    for (var k in api) if (Object.prototype.hasOwnProperty.call(api, k) && !(k in root)) root[k] = api[k];
  }
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this), function (root) {
  "use strict";

  var isNode = typeof process !== "undefined" && process && process.versions && !!process.versions.node;
  var nodeZlib = null;
  if (isNode && typeof require === "function") { try { nodeZlib = require("node:zlib"); } catch (_e) { nodeZlib = null; } }

  /* ── CSV — 엑셀에서 바로 열리게 UTF-8 BOM 을 붙인다. ── */
  var BOM = "﻿";
  /* ★ 2026-10-13 X3 — CSV 수식 주입 방어. = + - @ 탭·CR 로 시작하는 **글자** 값은 접두 '. 숫자 타입·순수 숫자 글자는 그대로. */
  var CSV_FORMULA = /^'*[=+\-@\t\r]/;
  function csvCell(v){
    var t = v === null || v === undefined ? "" : String(v);
    if(typeof v !== "number" && CSV_FORMULA.test(t) && !/^[+-]?\d+(\.\d+)?$/.test(t)) t = "'" + t;
    return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
  }
  /* csvCell 이 붙인 접두를 벗긴다 — **이 앱이 내보낸 CSV**(머리글이 HD 와 정확히 같다)에만. 규칙은 index.html 과 같다. */
  function csvUnguard(text){
    var t = String(text);
    var head = t.replace(/^﻿/, "").split(/\r?\n/, 1)[0];
    if(![HD.cls, HD.mem, HD.att].some(function (h) { return h.join(",") === head; })) return t;
    return t.replace(/(^|,)(?:"'(?='*[=+\-@\t\r])|'(?='*[=+\-@\t]))/gm, function (m, sep) {
      return sep + (m.slice(sep.length).startsWith('"') ? '"' : "");
    });
  }
  function toCsv(header, rows){
    return BOM + [header].concat(rows).map(function (r) { return r.map(csvCell).join(","); }).join("\r\n") + "\r\n";
  }

  /* ── 세 표의 머리글 — CSV 와 엑셀 시트가 같은 열을 쓴다. 이름을 바꾸면 폴더의 옛 파일을 못 읽는다. ── */
  var HD = {
    cls: ["수업ID","수업명","요일","시간","장소","강사","담당","정원"],
    mem: ["회원번호","이름","수업ID","수업명"],
    att: ["날짜","회차","수업ID","수업명","회원번호","이름","상태"],
  };
  var XLSX_FILE = "현재출석.xlsx";
  var SH = { cls:"수업", mem:"참여자", att:"출결" };
  var BACKUP_PREFIX = "백업 ";
  var BACKUP_KEEP = 12;
  var WD_KR = ["일","월","화","수","목","금","토"];
  var ATT_OK = ["출석","결석","공결"];

  /* ── zip: CRC-32 ── */
  var CRC32_TABLE = (function () {
    var t = new Uint32Array(256);
    for(var i = 0; i < 256; i++){
      var c = i;
      for(var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();
  function crc32(u8){
    var c = 0xFFFFFFFF;
    for(var i = 0; i < u8.length; i++) c = CRC32_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  /* ── zip 쓰기(무압축) — entries: [{name, data:Uint8Array}] → Blob ── */
  function zipStore(entries, now){
    var enc = new TextEncoder();
    var d = (now && typeof now.getFullYear === "function") ? now : new Date();   /* instanceof 는 다른 렐름(jsdom·iframe)의 Date 를 못 알아본다 */
    var time = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF;
    var date = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF;
    var local = [], central = [];
    var off = 0;
    for(var i = 0; i < entries.length; i++){
      var e = entries[i];
      var name = enc.encode(e.name);
      var crc = crc32(e.data), size = e.data.length;

      var h = new Uint8Array(30), hv = new DataView(h.buffer);
      hv.setUint32(0, 0x04034b50, true);
      hv.setUint16(4, 20, true);
      hv.setUint16(6, 0x0800, true);
      hv.setUint16(8, 0, true);
      hv.setUint16(10, time, true); hv.setUint16(12, date, true);
      hv.setUint32(14, crc, true); hv.setUint32(18, size, true); hv.setUint32(22, size, true);
      hv.setUint16(26, name.length, true); hv.setUint16(28, 0, true);
      local.push(h, name, e.data);

      var c = new Uint8Array(46), cv = new DataView(c.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true); cv.setUint16(10, 0, true);
      cv.setUint16(12, time, true); cv.setUint16(14, date, true);
      cv.setUint32(16, crc, true); cv.setUint32(20, size, true); cv.setUint32(24, size, true);
      cv.setUint16(28, name.length, true);
      cv.setUint32(42, off, true);
      central.push(c, name);
      off += 30 + name.length + size;
    }
    var cdSize = central.reduce(function (a, x) { return a + x.length; }, 0);
    var end = new Uint8Array(22), ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true); ev.setUint32(16, off, true);
    return new Blob(local.concat(central, [end]),
      { type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  }

  /* ── zip 읽기 — ArrayBuffer → Map(경로 → {method, raw}) ── */
  function toArrayBuffer(buf){
    if(buf instanceof ArrayBuffer) return buf;
    if(ArrayBuffer.isView(buf)) return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    return buf;
  }
  async function zipRead(buf){
    buf = toArrayBuffer(buf);
    var u8 = new Uint8Array(buf), v = new DataView(buf);
    var eocd = -1;
    for(var i = u8.length - 22; i >= 0 && i > u8.length - 22 - 65536; i--){
      if(v.getUint32(i, true) === 0x06054b50){ eocd = i; break; }
    }
    if(eocd < 0) throw new Error("엑셀 파일이 아니거나 손상되었습니다.");
    var count = v.getUint16(eocd + 10, true);
    var p = v.getUint32(eocd + 16, true);
    var dec = new TextDecoder("utf-8");
    var out = new Map();
    for(var n = 0; n < count; n++){
      if(p + 46 > u8.length || v.getUint32(p, true) !== 0x02014b50) break;
      var method = v.getUint16(p + 10, true);
      var csize  = v.getUint32(p + 20, true);
      var nlen = v.getUint16(p + 28, true), elen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true);
      var lho = v.getUint32(p + 42, true);
      var name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
      var lnlen = v.getUint16(lho + 26, true), lelen = v.getUint16(lho + 28, true);
      var start = lho + 30 + lnlen + lelen;
      out.set(name, { method: method, raw: u8.subarray(start, start + csize) });
      p += 46 + nlen + elen + clen;
    }
    return out;
  }
  var XL_INFLATE_MSG = "이 브라우저는 엑셀에서 저장한 파일(압축)을 풀지 못합니다. "
    + "PC 에서는 최신 Chrome·Edge(또는 Firefox 113 이상), 아이폰·아이패드는 iOS 16.4 이상의 Safari, "
    + "안드로이드는 최신 Chrome 에서 올려 주십시오.";
  function xlCanInflate(){
    if(nodeZlib && typeof nodeZlib.inflateRawSync === "function") return true;
    try { return typeof root.DecompressionStream === "function" && !!new root.DecompressionStream("deflate-raw"); }
    catch(_e){ return false; }
  }
  async function zipText(entry){
    if(!entry) return null;
    if(entry.method === 0) return new TextDecoder("utf-8").decode(entry.raw);
    if(entry.method !== 8) throw new Error("이 엑셀 파일의 압축 방식을 읽지 못합니다.");
    if(nodeZlib && typeof nodeZlib.inflateRawSync === "function"){
      return new TextDecoder("utf-8").decode(nodeZlib.inflateRawSync(entry.raw));
    }
    if(!xlCanInflate()) throw new Error(XL_INFLATE_MSG);
    var st = new Blob([entry.raw]).stream().pipeThrough(new root.DecompressionStream("deflate-raw"));
    return await new root.Response(st).text();
  }

  /* ── xlsx 쓰기 ── */
  var XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  var XML_ESC = { "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&apos;" };
  function xesc(v){
    return String(v === null || v === undefined ? "" : v)
      .replace(/[&<>"']/g, function (ch) { return XML_ESC[ch]; })
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
  }
  function colName(i){
    var s = "", n = i + 1;
    while(n > 0){ var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = (n - m - 1) / 26; }
    return s;
  }
  function colIndex(letters){
    var n = 0, s = String(letters);
    for(var i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64);
    return n - 1;
  }
  function safeSheetName(name, used){
    var s = String(name || "시트").replace(/[:\\\/?*\[\]]/g, "-").slice(0, 31).trim() || "시트";
    var n = 1, base = s;
    while(used.has(s)){ var tail = "(" + (++n) + ")"; s = base.slice(0, 31 - tail.length) + tail; }
    used.add(s);
    return s;
  }
  function sheetXml(rows){
    var body = rows.map(function (row, r) {
      var cells = (row || []).map(function (val, ci) {
        var ref = colName(ci) + (r + 1);
        if(val === null || val === undefined || val === "") return "";
        if(typeof val === "number" && Number.isFinite(val)) return '<c r="' + ref + '"><v>' + val + '</v></c>';
        return '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + xesc(val) + '</t></is></c>';
      }).join("");
      return '<row r="' + (r + 1) + '">' + cells + '</row>';
    }).join("");
    return XML_HEAD + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + body + '</sheetData></worksheet>';
  }
  /** sheets: [{name, rows:[[셀…]]}] → xlsx Blob */
  function xlsxBlob(sheets, now){
    var enc = new TextEncoder();
    var used = new Set();
    var named = sheets.map(function (s) { return { name: safeSheetName(s.name, used), rows: s.rows || [] }; });

    var overrides = named.map(function (_, i) {
      return '<Override PartName="/xl/worksheets/sheet' + (i+1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'; }).join("");
    var contentTypes = XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + overrides
      + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
      + '</Types>';
    var rootRels = XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
      + '</Relationships>';
    var workbook = XML_HEAD + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
      + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
      + named.map(function (s, i) { return '<sheet name="' + xesc(s.name) + '" sheetId="' + (i+1) + '" r:id="rId' + (i+1) + '"/>'; }).join("")
      + '</sheets></workbook>';
    var wbRels = XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + named.map(function (_, i) { return '<Relationship Id="rId' + (i+1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i+1) + '.xml"/>'; }).join("")
      + '<Relationship Id="rId' + (named.length+1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
      + '</Relationships>';
    var styles = XML_HEAD + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<fonts count="1"><font><sz val="11"/><name val="맑은 고딕"/></font></fonts>'
      + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
      + '<borders count="1"><border/></borders>'
      + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
      + '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>'
      + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
      + '</styleSheet>';

    var files = [
      { name:"[Content_Types].xml", data: enc.encode(contentTypes) },
      { name:"_rels/.rels",         data: enc.encode(rootRels) },
      { name:"xl/workbook.xml",     data: enc.encode(workbook) },
      { name:"xl/_rels/workbook.xml.rels", data: enc.encode(wbRels) },
      { name:"xl/styles.xml",       data: enc.encode(styles) },
    ].concat(named.map(function (s, i) { return { name:"xl/worksheets/sheet" + (i+1) + ".xml", data: enc.encode(sheetXml(s.rows)) }; }));
    return zipStore(files, now);
  }

  /* ── 최소 XML 파서(Node 용) — DOMParser 가 없는 곳에서 OOXML 몇 장을 읽는 데 필요한 만큼만.
     제공하는 것: getElementsByTagName(이름 — 접두 포함 qualified name 일치, 문서 순서) · getAttribute · textContent.
     형식 오류(닫히지 않은 태그·짝이 안 맞는 태그)는 throw → xlsxParse 가 "엑셀 내부 파일을 읽지 못했습니다" 로 바꾼다. ── */
  function xmlUnescape(s){
    if(s.indexOf("&") < 0) return s;
    return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, function (m, e) {
      if(e === "lt") return "<"; if(e === "gt") return ">"; if(e === "amp") return "&";
      if(e === "quot") return '"'; if(e === "apos") return "'";
      var cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    });
  }
  function MiniEl(name, attrs, parent){ this.tagName = name; this.localName = name.slice(name.indexOf(":") + 1); this._attrs = attrs; this.childNodes = []; this.parentNode = parent || null; }
  MiniEl.prototype.getAttribute = function (n) { return Object.prototype.hasOwnProperty.call(this._attrs, n) ? this._attrs[n] : null; };
  MiniEl.prototype.getElementsByTagName = function (n) {
    var out = [];
    (function walk(el){
      for(var i = 0; i < el.childNodes.length; i++){
        var c = el.childNodes[i];
        if(typeof c === "string") continue;
        if(n === "*" || c.tagName === n) out.push(c);
        walk(c);
      }
    })(this);
    return out;
  };
  /* B-6 — 접두가 붙은 OOXML(<x:sheet>) 도 읽는다: localName 으로 찾는다. DOMParser 쪽은 getElementsByTagNameNS("*", …). */
  MiniEl.prototype.getElementsByTagNameNS = function (_ns, n) {
    var out = [];
    (function walk(el){
      for(var i = 0; i < el.childNodes.length; i++){
        var c = el.childNodes[i];
        if(typeof c === "string") continue;
        if(n === "*" || c.localName === n) out.push(c);
        walk(c);
      }
    })(this);
    return out;
  };
  Object.defineProperty(MiniEl.prototype, "attributes", { get: function () {
    var self = this;
    return Object.keys(this._attrs).map(function (k) { return { name: k, localName: k.slice(k.indexOf(":") + 1), value: self._attrs[k] }; });
  } });
  /* 요소 찾기·속성 읽기 — DOM(브라우저)·MiniEl(Node) 공용. 이름은 localName 으로 맞춘다(접두 무시). */
  function byTag(el, n){ return Array.from(typeof el.getElementsByTagNameNS === "function" ? el.getElementsByTagNameNS("*", n) : el.getElementsByTagName(n)); }
  function attr(el, n){
    var v = el.getAttribute(n);
    if(v !== null && v !== undefined) return v;
    var local = n.slice(n.indexOf(":") + 1), list = el.attributes || [];
    for(var i = 0; i < list.length; i++){ var a = list[i]; if((a.localName || a.name.slice(a.name.indexOf(":") + 1)) === local) return a.value; }
    return null;
  }
  Object.defineProperty(MiniEl.prototype, "textContent", { get: function () {
    var s = "";
    (function walk(el){
      for(var i = 0; i < el.childNodes.length; i++){
        var c = el.childNodes[i];
        if(typeof c === "string") s += c; else walk(c);
      }
    })(this);
    return s;
  } });
  function miniXml(text){
    /* XML 1.0 줄끝 정규화(DOMParser 와 같게): 본문의 \r\n·\r 는 \n 이 된다. &#13; 로 적힌 CR 은 그대로 남는다
       (엔티티 해석 전에 정규화하므로). 속성값의 탭·개행은 공백 하나로(attribute-value normalization). */
    text = String(text).replace(/\r\n?/g, "\n");
    var doc = new MiniEl("#document", {}, null);
    var cur = doc, i = 0, n = text.length;
    var ATTR = /([^\s=\/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    var attrNorm = function (v) { return xmlUnescape(v.replace(/[\t\n]/g, " ")); };
    while(i < n){
      var lt = text.indexOf("<", i);
      if(lt < 0){ if(cur !== doc && text.slice(i).trim()) cur.childNodes.push(xmlUnescape(text.slice(i))); break; }
      if(lt > i && cur !== doc) cur.childNodes.push(xmlUnescape(text.slice(i, lt)));
      if(text.startsWith("<!--", lt)){ var ce = text.indexOf("-->", lt + 4); if(ce < 0) throw new Error("xml: 주석이 닫히지 않음"); i = ce + 3; continue; }
      if(text.startsWith("<![CDATA[", lt)){ var de = text.indexOf("]]>", lt + 9); if(de < 0) throw new Error("xml: CDATA 가 닫히지 않음"); cur.childNodes.push(text.slice(lt + 9, de)); i = de + 3; continue; }
      if(text.startsWith("<?", lt)){ var pe = text.indexOf("?>", lt + 2); if(pe < 0) throw new Error("xml: 선언이 닫히지 않음"); i = pe + 2; continue; }
      if(text.startsWith("<!", lt)){ var be = text.indexOf(">", lt + 2); if(be < 0) throw new Error("xml: DOCTYPE 이 닫히지 않음"); i = be + 1; continue; }
      var gt = text.indexOf(">", lt + 1);
      if(gt < 0) throw new Error("xml: 태그가 닫히지 않음");
      /* 속성값 안의 > 는 OOXML 이 이스케이프하므로(&gt;) 여기서는 고려하지 않는다 */
      var tag = text.slice(lt + 1, gt);
      if(tag[0] === "/"){
        var closeName = tag.slice(1).trim();
        if(cur === doc || cur.tagName !== closeName) throw new Error("xml: 닫는 태그가 맞지 않음(" + closeName + ")");
        cur = cur.parentNode; i = gt + 1; continue;
      }
      var selfClose = tag[tag.length - 1] === "/";
      if(selfClose) tag = tag.slice(0, -1);
      var m = tag.match(/^([^\s\/>]+)\s*([\s\S]*)$/);
      if(!m) throw new Error("xml: 태그 이름을 읽지 못함");
      var attrs = {}, am;
      ATTR.lastIndex = 0;
      while((am = ATTR.exec(m[2]))) attrs[am[1]] = attrNorm(am[2] !== undefined ? am[2] : (am[3] || ""));
      var el = new MiniEl(m[1], attrs, cur);
      cur.childNodes.push(el);
      if(!selfClose) cur = el;
      i = gt + 1;
    }
    if(cur !== doc) throw new Error("xml: 요소가 닫히지 않음(" + cur.tagName + ")");
    if(!doc.childNodes.some(function (c) { return typeof c !== "string"; })) throw new Error("xml: 루트 요소 없음");
    return doc;
  }
  function parseXml(text, path){
    if(typeof root.DOMParser === "function"){
      var doc = new root.DOMParser().parseFromString(text, "application/xml");
      if(byTag(doc, "parsererror").length) throw new Error("엑셀 내부 파일을 읽지 못했습니다(" + path + ").");
      return doc;
    }
    try { return miniXml(text); }
    catch(_e){ throw new Error("엑셀 내부 파일을 읽지 못했습니다(" + path + ")."); }
  }

  /* ── xlsx 읽기 → Map(시트이름 → 행 배열) ── */
  async function xlsxParse(buf){
    var zip = await zipRead(buf);
    var xml = async function (path) {
      var text = await zipText(zip.get(path));
      if(!text) return null;
      return parseXml(text, path);
    };
    var wb = await xml("xl/workbook.xml");
    if(!wb) throw new Error("엑셀 통합문서가 아닙니다.");

    var rels = await xml("xl/_rels/workbook.xml.rels");
    var relMap = new Map();
    if(rels) byTag(rels, "Relationship").forEach(function (r) { relMap.set(attr(r, "Id"), attr(r, "Target") || ""); });

    var sst = [];
    var ss = await xml("xl/sharedStrings.xml");
    if(ss) byTag(ss, "si").forEach(function (si) {
      sst.push(byTag(si, "t").map(function (x) { return x.textContent; }).join(""));
    });

    var out = new Map();
    var sheets = byTag(wb, "sheet");
    for(var i = 0; i < sheets.length; i++){
      var sh = sheets[i];
      var name = attr(sh, "name") || "";
      var target = relMap.get(attr(sh, "r:id")) || "";
      if(!target) continue;
      var path = target.startsWith("/") ? target.slice(1) : "xl/" + target.replace(/^\.\//, "");
      var doc = await xml(path);
      if(doc) out.set(name, xlsxRows(doc, sst));
    }
    return out;
  }
  function xlsxRows(doc, sst){
    var rows = [];
    byTag(doc, "row").forEach(function (row) {
      var arr = [];
      var cursor = -1;   /* B-11 — r 속성이 없는 셀은 "직전 셀의 다음 열"(OOXML 의 선택 속성 규칙). 예전엔 전부 A 열로 겹쳐 썼다. */
      byTag(row, "c").forEach(function (c) {
        var ref = attr(c, "r") || "";
        var m = ref.match(/^[A-Z]+/);
        var col = m ? colIndex(m[0]) : cursor + 1;
        cursor = col;
        var type = attr(c, "t");
        var val = "";
        if(type === "s"){
          var v = byTag(c, "v")[0];
          var got = sst[parseInt(v ? v.textContent : "0", 10)];
          val = got === undefined || got === null ? "" : got;
        } else if(type === "inlineStr"){
          var is = byTag(c, "is")[0];
          val = is ? byTag(is, "t").map(function (x) { return x.textContent; }).join("") : "";
        } else {
          var v2 = byTag(c, "v")[0];
          val = v2 ? v2.textContent : "";
          if((type === null || type === "n") && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(val)){
            var num = Number(val);
            if(Number.isFinite(num)) val = num;
          }
        }
        arr[col] = val;
      });
      var r = parseInt(attr(row, "r") || "0", 10);
      if(r > 0) rows[r - 1] = arr; else rows.push(arr);
    });
    return rows.map(function (r) { return r || []; });
  }
  /* 머리글 이름으로 열을 찾아 객체 배열로. 사람이 열 순서를 바꿔도 따라간다. */
  function sheetObjs(rows, headers){
    if(!rows || rows.length < 2) return [];
    var head = (rows[0] || []).map(function (x) { return String(x === null || x === undefined ? "" : x).trim(); });
    var idx = {};
    headers.forEach(function (h) { idx[h] = head.indexOf(h); });
    return rows.slice(1).map(function (r, i) {
      var o = { _row: i + 2 };
      headers.forEach(function (h) { var v = idx[h] >= 0 ? r[idx[h]] : ""; o[h] = idx[h] >= 0 ? String(v === null || v === undefined ? "" : v).trim() : ""; });
      return o;
    }).filter(function (o) { return headers.some(function (h) { return o[h] !== ""; }); });
  }

  /* ── 세 표를 classes(화면 CLASSES 와 같은 모양)에서 뽑는다 — CSV 와 엑셀 시트가 함께 쓴다.
     classes: [{id,name,day,time,place,tch,mgr,cap, dates:[라벨], _iso:[ISO], rows:[{memberNo,name,hist:[]}]}]
     ★ X5 — "날짜" 칸에 연도: "2026-09-02(화)". 날짜 없는 칸은 라벨 그대로("—"). 전화번호는 넣지 않는다. ── */
  function datesOf(c, opts){
    if(c._iso) return c._iso;
    if(opts && typeof opts.classDatesISO === "function") return opts.classDatesISO(c);
    return (c.dates || []).map(function () { return ""; });
  }
  function fsRows(classes, opts){
    var classesRows = classes.map(function (c) { return [c.id, c.name, c.day, c.time, c.place || "", c.tch || "", c.mgr || "", c.cap === null || c.cap === undefined ? "" : c.cap]; });
    var members = [];
    classes.forEach(function (c) { c.rows.forEach(function (r) { members.push([r.memberNo || "", r.name, c.id, c.name]); }); });
    var att = [];
    classes.forEach(function (c) {
      var iso = datesOf(c, opts);
      var lab = (c.dates || []).map(function (d, j) { return iso[j] ? iso[j] + "(" + WD_KR[new Date(iso[j] + "T12:00:00").getDay()] + ")" : d; });
      c.rows.forEach(function (r) {
        lab.forEach(function (d, j) { att.push([d, j + 1, c.id, c.name, r.memberNo || "", r.name, r.hist[j] || ""]); });
      });
    });
    return { classes: classesRows, members: members, att: att };
  }
  /* 읽어주세요.txt 본문 — index.html fsBuildFiles 와 같은 문구. o.sheetCols 가 없으면 "최근 회차" 단락을 뺀다(PC 원본은 학기 전체). */
  function fsReadme(o){
    o = o || {};
    var inst = o.institution || "";
    var stamp = o.stamp || (new Date(Date.now() + 9*3600*1000).toISOString().slice(0,16).replace("T"," ") + " KST");
    var lines = [
      "오늘의연결 — 로컬 데이터 폴더",
      inst ? "기관: " + inst : "",
      "마지막 동기화: " + stamp,
      "",
      "파일 설명",
      "  현재출석.xlsx  ★ 고치실 파일입니다. [수업][참여자][출결] 세 시트가 들어 있습니다.",
      "  수업.csv       이 기관의 수업 목록 (읽기 전용 사본)",
      "  참여자.csv     수업별 참여자 명단 (회원번호로 같은 사람을 이어 볼 수 있습니다)",
      "  출결.csv       회차별 출결 기록 (상태가 비어 있으면 아직 체크하지 않은 것입니다)",
      "",
    ];
    if(o.sheetCols){
      lines.push("출결 시트는 최근 회차만 담습니다",
        "  · [출결] 시트와 출결.csv 에는 수업당 최근 " + o.sheetCols + "회차만 내려갑니다 — 화면 출석부와 같은 편집 창입니다.",
        "  · 전체 이력은 담당자 PC 프로그램(오늘의연결-동기화)의 출결_실명.csv 에 누적됩니다.", "");
    } else if(o.scopeLabel){
      lines.push("출결 시트의 범위", "  · [출결] 시트와 출결.csv 에는 " + o.scopeLabel + " 의 회차가 들어 있습니다. 원본은 이 PC 프로그램입니다.", "");
    }
    lines.push(
      "동기화는 양방향입니다",
      "  · 현재출석.xlsx 의 [수업][참여자][출결] 시트를 엑셀에서 고치고 저장해 두십시오.",
      "  · 화면에서 [동기화]를 누르면 고친 내용을 먼저 읽어 보여 드리고, 확인하신 뒤 " + (o.pcOriginal ? "PC 원본에 반영합니다" : "서버에 올립니다") + ".",
      "  · 그 다음 " + (o.pcOriginal ? "PC 원본" : "서버") + "의 최신 내용으로 이 폴더의 파일을 다시 씁니다.",
      "  · 다시 쓰기 직전의 내용은 같은 파일 안에 '" + BACKUP_PREFIX + "09-02 15시30분' 같은 시트로 남습니다",
      "    (최근 " + BACKUP_KEEP + "회분). 처음 입력하신 내용이 사라지지 않도록 하기 위한 것입니다.",
      "  · 백업 시트는 읽지도 고치지도 않습니다 — 고치실 곳은 언제나 [수업][참여자][출결] 세 시트입니다.",
      "",
      "주의",
      "  · 수업ID·회원번호 열은 지우지 마십시오. 이 열이 있어야 고친 내용을 제자리에 되돌립니다.",
      "    (새 수업·새 참여자는 이 열을 비워 두시면 " + (o.pcOriginal ? "PC 프로그램이" : "서버가") + " 번호를 만들어 드립니다.)",
      "  · 수업.csv·참여자.csv·출결.csv 를 고쳐도 " + (o.pcOriginal ? "반영되지 않습니다" : "서버로 올라가지 않습니다") + " — 사본입니다.",
      "  · 전화번호는 들어 있지 않습니다.",
      "  · 참여자 실명이 들어 있습니다. 기관 밖으로 나가지 않도록 관리해 주십시오.",
      "  · CSV 는 UTF-8(BOM) 입니다. 엑셀에서 두 번 눌러 바로 열립니다.");
    return lines.filter(function (x) { return x !== ""; }).join("\r\n") + "\r\n";
  }
  /* CSV 세 개 + 읽어주세요.txt — [[이름, 본문]] */
  function fsBuildFiles(classes, o){
    var t = fsRows(classes, o);
    return [
      ["수업.csv",   toCsv(HD.cls, t.classes)],
      ["참여자.csv", toCsv(HD.mem, t.members)],
      ["출결.csv",   toCsv(HD.att, t.att)],
      ["읽어주세요.txt", BOM + fsReadme(o)],
    ];
  }
  /* 현재본 세 시트(엑셀 통합문서용) */
  function fsCurrentSheets(classes, opts){
    var t = fsRows(classes, opts);
    return [
      { name: SH.cls, rows: [HD.cls].concat(t.classes) },
      { name: SH.mem, rows: [HD.mem].concat(t.members) },
      { name: SH.att, rows: [HD.att].concat(t.att) },
    ];
  }

  /* 백업 시트 이름 — ':' 대신 '15시30분'. BACKUP_PREFIX 로 알아보므로 형식을 바꾸지 말 것. */
  function fsBackupName(at){
    var p = function (n) { return String(n).padStart(2, "0"); };
    return BACKUP_PREFIX + p(at.getMonth()+1) + "-" + p(at.getDate()) + " " + p(at.getHours()) + "시" + p(at.getMinutes()) + "분";
  }
  function fsBackupNameUnique(at, usedNames){
    var base = fsBackupName(at);
    var s = base, n = 1;
    while(usedNames.has(s)){ var tail = "(" + (++n) + ")"; s = base.slice(0, 31 - tail.length) + tail; }
    return s;
  }
  /* 직전 내용(세 시트)을 백업 시트 한 장으로 눕힌다 */
  function fsBackupSheet(prev, at, name){
    var rows = [["백업 시점", at.toLocaleString("ko-KR")], []];
    [["[수업]", SH.cls, HD.cls], ["[참여자]", SH.mem, HD.mem], ["[출결]", SH.att, HD.att]].forEach(function (t) {
      rows.push([t[0]]);
      var got = prev && prev.get(t[1]);
      if(got && got.length) got.forEach(function (r) { rows.push(r); });
      else rows.push(t[2], ["(내용 없음)"]);
      rows.push([]);
    });
    return { name: name || fsBackupName(at), rows: rows };
  }
  /* 현재본 세 시트 + (직전 내용 백업) + 옛 백업 BACKUP_KEEP-1 장 — fsWriteWorkbook 의 순수 부분.
     돌려주는 값: { sheets, backupName } (첫 쓰기면 backupName null). */
  function fsWorkbookSheets(current, old, at){
    var sheets = current.slice();
    var backupName = null;
    if(old && old.size){
      var olds = Array.from(old.keys()).filter(function (n) { return n.startsWith(BACKUP_PREFIX); });
      backupName = fsBackupNameUnique(at, new Set(Array.from(old.keys()).concat(sheets.map(function (s) { return s.name; }))));
      sheets.push(fsBackupSheet(old, at, backupName));
      olds.slice(0, Math.max(0, BACKUP_KEEP - 1)).forEach(function (name) { sheets.push({ name: name, rows: old.get(name) }); });
    }
    return { sheets: sheets, backupName: backupName };
  }

  /* ── 되읽기 보조 ── */
  var fsNum = function (v) {
    var s = String(v === null || v === undefined ? "" : v).trim().replace(/,/g, "").replace(/\s*명$/, "");
    if(!/^\d+(\.\d+)?$/.test(s)) return null;
    var x = Number(s);
    return Number.isInteger(x) ? x : null;
  };
  function fsTimeFromSheet(v){
    var s = String(v === null || v === undefined ? "" : v).trim();
    if(!s) return { time: "" };
    if(/^\d+(\.\d+)?$/.test(s)){
      var x = Number(s);
      if(!(x >= 0 && x < 1)) return null;
      var mins = Math.round(x * 1440) % 1440;
      var p2 = function (n) { return String(n).padStart(2, "0"); };
      return { time: p2(Math.floor(mins / 60)) + ":" + p2(mins % 60) };
    }
    return { time: s.replace(/[~〜]/g, "-") };
  }
  function fsTimeStart(t){
    var m = String(t === null || t === undefined ? "" : t).match(/(\d{1,2}):(\d{2})/);
    return m ? m[1].padStart(2, "0") + ":" + m[2] : "";
  }
  var fsSame = function (a, b) { return String(a === null || a === undefined ? "" : a).trim() === String(b === null || b === undefined ? "" : b).trim(); };
  /* [출결] "날짜" 칸 → { iso, md } / null. 연도 포함(X5)·"9/3(수)"·엑셀 일련번호 세 형태. */
  function fsAttDateKey(v){
    var s = String(v === null || v === undefined ? "" : v).trim();
    if(!s) return null;
    var p2 = function (n) { return String(n).padStart(2, "0"); };
    var m = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
    if(m) return { iso: m[1] + "-" + p2(m[2]) + "-" + p2(m[3]), md: p2(m[2]) + "-" + p2(m[3]) };
    m = s.match(/^(\d{1,2})[-./](\d{1,2})/);
    if(m) return { iso: "", md: p2(m[1]) + "-" + p2(m[2]) };
    if(/^\d+(\.\d+)?$/.test(s)){
      var n = Math.floor(Number(s));
      if(n > 20000 && n < 80000){
        var d = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
        return { iso: d.getUTCFullYear() + "-" + p2(d.getUTCMonth()+1) + "-" + p2(d.getUTCDate()),
                 md:  p2(d.getUTCMonth()+1) + "-" + p2(d.getUTCDate()) };
      }
    }
    return null;
  }
  function fsPlanTotal(p){
    return p.clsNew.length + p.clsUpd.length + p.memAdd.length + p.memRen.length + p.memDel.length + p.att.length;
  }

  /** 통합문서의 현재본 세 시트를 classes 와 견줘 변경안을 만든다. 서버·저장소를 부르지 않는다.
      규칙은 index.html fsPlanFromWorkbook 과 같다: 삭제 후보는 파일에 수업ID 가 한 줄도 없을 때만(시트가 비면 아님),
      출결 빈칸은 미체크, 상태값 검증, 같은 이름 새 수업 여럿은 명단을 잇지 않음, 날짜로 열 찾기, "—" 행. */
  function fsPlanFromWorkbook(sheets, classes, opts){
    var plan = { bad:[], clsNew:[], clsUpd:[], clsDel:[], memAdd:[], memRen:[], memDel:[], att:[], sheets: sheets };
    if(!sheets) return plan;
    if(!sheets.has(SH.cls)){
      plan.bad.push("통합문서에 [" + SH.cls + "] 시트가 없습니다 — 되읽기를 건너뜁니다.");
      return plan;
    }
    classes = classes || [];
    var clsRows = sheetObjs(sheets.get(SH.cls), HD.cls);
    var memRows = sheets.has(SH.mem) ? sheetObjs(sheets.get(SH.mem), HD.mem) : null;
    var attRows = sheets.has(SH.att) ? sheetObjs(sheets.get(SH.att), HD.att) : null;

    var byId = new Map(classes.map(function (c) { return [c.id, c]; }));
    var inFile = new Set();

    clsRows.forEach(function (r) {
      var id = r["수업ID"], name = r["수업명"];
      if(id) inFile.add(id);
      if(!name) return;
      var day = String(r["요일"] || "").trim().replace(/^매주\s*/, "").trim().replace(/요일$/, "").slice(0, 1);
      if(!"월화수목금토일".includes(day)){ plan.bad.push("[" + SH.cls + "] " + r._row + "행 \"" + name + "\" — 요일을 알 수 없습니다"); return; }
      var cap = fsNum(r["정원"]);
      if(cap === null){ plan.bad.push("[" + SH.cls + "] " + r._row + "행 \"" + name + "\" — 정원이 비어 있거나 정수가 아닙니다(\"" + (r["정원"] || "") + "\")"); return; }
      var tm = fsTimeFromSheet(r["시간"]);
      if(!tm){ plan.bad.push("[" + SH.cls + "] " + r._row + "행 \"" + name + "\" — 시간 \"" + r["시간"] + "\" 을 시각으로 읽을 수 없습니다(예: 10:00-11:00)"); return; }
      var old = id ? byId.get(id) : null;
      var time = tm.time;
      if(old && /^\d{2}:\d{2}$/.test(time) && /^\d+(\.\d+)?$/.test(String(r["시간"]).trim()) && fsTimeStart(old.time) === time) time = old.time;

      var rec = { id: id || "", name: name, day: day, time: time, place: r["장소"], tch: r["강사"], mgr: r["담당"], cap: cap, _row: r._row };
      if(!old){ plan.clsNew.push(rec); return; }

      var diffs = [];
      var cmp = function (label, a, b) { if(!fsSame(a, b)) diffs.push(label + " “" + (a || "—") + "” → “" + (b || "—") + "”"); };
      cmp("수업명", old.name, rec.name); cmp("요일", old.day, rec.day); cmp("시간", old.time, rec.time);
      cmp("장소", old.place, rec.place); cmp("강사", old.tch, rec.tch); cmp("담당", old.mgr, rec.mgr);
      cmp("정원", old.cap, rec.cap);
      if(diffs.length) plan.clsUpd.push({ id: id, rec: rec, diffs: diffs });
    });

    if(clsRows.length === 0){
      plan.bad.push("[" + SH.cls + "] 시트에 데이터가 없습니다 — 안전을 위해 삭제 후보로 보지 않았습니다.");
    } else {
      classes.forEach(function (c) { if(!inFile.has(c.id)) plan.clsDel.push({ id: c.id, name: c.name }); });
    }

    if(memRows){
      var byCls = new Map(), byName = new Map();
      memRows.forEach(function (m) {
        if(!m["이름"]) return;
        var e = { memberNo: m["회원번호"], name: m["이름"], _row: m._row };
        var cid = m["수업ID"];
        if(cid && byId.has(cid)){ if(!byCls.has(cid)) byCls.set(cid, []); byCls.get(cid).push(e); }
        else { var k = m["수업명"] || ""; if(!byName.has(k)) byName.set(k, []); byName.get(k).push(e); }
      });
      classes.forEach(function (c) {
        var list = byCls.get(c.id);
        if(!list) return;
        var oldByNo = new Map(c.rows.filter(function (r) { return r.memberNo; }).map(function (r) { return [r.memberNo, r]; }));
        var oldNoNumber = new Set(c.rows.filter(function (r) { return !r.memberNo; }).map(function (r) { return r.name; }));
        var seen = new Set();
        list.forEach(function (m) {
          if(!m.memberNo){
            if(oldNoNumber.has(m.name)) return;
            plan.memAdd.push({ classId:c.id, className:c.name, memberNo:"", name:m.name }); return;
          }
          var old = oldByNo.get(m.memberNo);
          if(!old){ plan.memAdd.push({ classId:c.id, className:c.name, memberNo:m.memberNo, name:m.name }); return; }
          seen.add(m.memberNo);
          if(!fsSame(old.name, m.name)) plan.memRen.push({ classId:c.id, className:c.name, memberNo:m.memberNo, from:old.name, to:m.name });
        });
        oldByNo.forEach(function (r, no) { if(!seen.has(no)) plan.memDel.push({ classId:c.id, className:c.name, memberNo:no, name:r.name }); });
      });
      plan.clsNew.forEach(function (n) {
        var same = plan.clsNew.filter(function (x) { return fsSame(x.name, n.name); });
        var list = byName.get(n.name);
        if(!list || !list.length) return;
        if(same.length > 1){ plan.bad.push("[" + SH.mem + "] \"" + n.name + "\" — 같은 이름의 새 수업이 여럿이라 명단을 잇지 못했습니다"); return; }
        n._members = list;
      });
    }

    if(attRows){
      attRows.forEach(function (a) {
        var st = (a["상태"] || "").trim();
        if(!st) return;
        if(!ATT_OK.includes(st)){ plan.bad.push("[" + SH.att + "] " + a._row + "행 — 상태 \"" + st + "\" 는 " + ATT_OK.join("/") + " 중 하나여야 합니다"); return; }
        var c = byId.get(a["수업ID"]);
        if(!c) return;
        var cols = datesOf(c, opts);
        var key = fsAttDateKey(a["날짜"]);
        var idx = !key ? -1
          : key.iso ? cols.indexOf(key.iso)
                    : cols.findIndex(function (iso) { return iso.slice(5) === key.md; });
        if(idx < 0){
          var raw = String(a["날짜"] === null || a["날짜"] === undefined ? "" : a["날짜"]).trim();
          if(/^[—–-]$/.test(raw)){
            var rr = c.rows.find(function (r) { return r.memberNo && fsSame(r.memberNo, a["회원번호"]); });
            var j = parseInt(a["회차"], 10) - 1;
            if(rr && j >= 0 && !cols[j] && (rr.hist[j] || "") === st) return;
            plan.bad.push("[" + SH.att + "] " + a._row + "행 \"" + c.name + " · " + (a["이름"] || "") + "\" — 날짜가 없는 칸(\"—\", 학기 밖·방학 회차)이라 "
              + "상태 \"" + st + "\" 를 저장하지 않고 건너뜁니다");
            return;
          }
          plan.bad.push("[" + SH.att + "] " + a._row + "행 \"" + c.name + " · " + (a["이름"] || "") + "\" — 날짜 "
            + (raw ? "\"" + raw + "\"" : "(빈칸)") + " 는 이 수업 출석부의 열(" + cols[0] + "~" + cols[cols.length-1] + ")에 없습니다"
            + " — 회차 번호로 추측하지 않고 건너뜁니다");
          return;
        }
        var round = idx + 1;
        var row = c.rows.find(function (r) { return r.memberNo && fsSame(r.memberNo, a["회원번호"]); });
        if(!row) return;
        var cur = row.hist[round - 1] || "";
        if(cur !== st) plan.att.push({ classId:c.id, className:c.name, round: round, date:(c.dates || [])[idx] || cols[idx],
                                       memberNo:row.memberNo, name:row.name, from:cur, to:st });
      });
    }
    return plan;
  }

  /* ═══ 수업 날짜 계산(B-7) — index.html 5535~5630·6055~6095 의 순수 이식 ═══════════════
     차이는 전역(TERM_CAL·todayKstISO·SHEET_COLS)을 **인자**로 받는 것뿐이다. cal 은 index.html 의
     TERM_CAL 모양 { terms:[{id,name,start,end,breaks:[{name,start,end}]}], classOverrides:{[classId]:{start,end,breaks}} }.
     cal 을 안 넘기면 빈 달력(= 제한 없음, termAllows 의 기본값과 같다). */
  function validScheduleDate(value){ return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + "T00:00:00Z")) && new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value; }
  function scheduledOn(cls, date){
    if(!validScheduleDate(date)) return false;
    var kind = cls.recurrence || "weekly", anchor = cls.anchorDate !== undefined && cls.anchorDate !== null ? cls.anchorDate : cls.anchor_date;
    if(kind === "daily") return true;
    if(kind === "biweekly") return validScheduleDate(anchor) && date >= anchor && (Date.parse(date + "T00:00:00Z") - Date.parse(anchor + "T00:00:00Z")) % (14 * 86400000) === 0;
    return "일월화수목금토"[new Date(date + "T00:00:00Z").getUTCDay()] === cls.day;
  }
  function normalizeBreakList(list){
    return (Array.isArray(list) ? list : []).map(function (b) { return { name: String((b && b.name) || ""), start: String((b && b.start) || ""), end: String((b && b.end) || "") }; });
  }
  function normalizeTermCalendar(raw){
    var src = (raw && typeof raw === "object") ? raw : {};
    var terms = (Array.isArray(src.terms) ? src.terms : []).map(function (t, i) {
      return { id: String((t && t.id) || ("tm" + (i + 1))), name: String((t && t.name) || ("학기 " + (i + 1))), start: String((t && t.start) || ""), end: String((t && t.end) || ""), breaks: normalizeBreakList(t && t.breaks) };
    });
    var classOverrides = {};
    var ov = (src.classOverrides && typeof src.classOverrides === "object") ? src.classOverrides : {};
    Object.keys(ov).forEach(function (id) { var v = ov[id]; if(!v || typeof v !== "object") return; classOverrides[id] = { start: String(v.start || ""), end: String(v.end || ""), breaks: normalizeBreakList(v.breaks) }; });
    return { terms: terms, classOverrides: classOverrides };
  }
  var EMPTY_CAL = { terms: [], classOverrides: {} };
  function termOn(cal, dateISO){
    return (cal.terms || []).find(function (t) { return validScheduleDate(t.start) && validScheduleDate(t.end) && dateISO >= t.start && dateISO <= t.end; }) || null;
  }
  function termWindowOf(cal, cls){ var id = cls && cls.id; return (id && cal.classOverrides && cal.classOverrides[id]) || null; }
  function inTermBreak(win, dateISO){
    return (win.breaks || []).some(function (b) { return validScheduleDate(b.start) && validScheduleDate(b.end) && dateISO >= b.start && dateISO <= b.end; });
  }
  function termAllows(cls, dateISO, cal){
    cal = cal || EMPTY_CAL;
    var own = termWindowOf(cal, cls);
    if(own){
      if(validScheduleDate(own.start) && dateISO < own.start) return false;
      if(validScheduleDate(own.end) && dateISO > own.end) return false;
      return !inTermBreak(own, dateISO);
    }
    if(!(cal.terms || []).length) return true;
    var t = termOn(cal, dateISO);
    if(t) return !inTermBreak(t, dateISO);
    return false;
  }
  function scheduledOnInTerm(cls, date, cal){ return scheduledOn(cls, date) && termAllows(cls, date, cal); }
  var SCHEDULE_SCAN_DAYS = 730, SCHEDULE_SPAN_MAX_DAYS = 400, SHEET_COLS = 6;
  /** today 까지 최근 count 회차(앞은 '' 로 채움) — index.html recentScheduleDates */
  function recentScheduleDates(cls, today, count, cal){
    if(count === undefined || count === null) count = SHEET_COLS;
    var out = [], at = Date.parse(today + "T00:00:00Z");
    for(var n = 0; n < SCHEDULE_SCAN_DAYS && out.length < count; n++, at -= 86400000){ var d = new Date(at).toISOString().slice(0, 10); if(scheduledOnInTerm(cls, d, cal)) out.unshift(d); }
    var pad = []; for(var i = 0; i < Math.max(0, count - out.length); i++) pad.push("");
    return pad.concat(out);
  }
  /** [fromISO, toISO] 안의 수업일 오름차순(상한 400일) — index.html scheduleDatesBetween */
  function scheduleDatesBetween(cls, fromISO, toISO, cal){
    if(!validScheduleDate(fromISO) || !validScheduleDate(toISO) || fromISO > toISO) return [];
    var out = [], end = Date.parse(toISO + "T00:00:00Z"), at = Date.parse(fromISO + "T00:00:00Z");
    for(var n = 0; n < SCHEDULE_SPAN_MAX_DAYS && at <= end; n++, at += 86400000){ var d = new Date(at).toISOString().slice(0, 10); if(scheduledOnInTerm(cls, d, cal)) out.push(d); }
    return out;
  }
  function todayKstISO(nowMs){ return new Date((nowMs === undefined ? Date.now() : nowMs) + 9 * 3600 * 1000).toISOString().slice(0, 10); }
  /** index.html classDatesISO(cls) 와 같다: today·cal·count 를 인자로. 요일이 이상하면 오늘 요일로 본다. */
  function classDatesISO(day, today, cal, count){
    var cls = (typeof day === "object" && day) ? day : { day: day, recurrence: "weekly" };
    today = today || todayKstISO();
    var kind = cls.recurrence || "weekly";
    var fixed = (kind === "weekly" && !WD_KR.includes(cls.day)) ? Object.assign({}, cls, { day: WD_KR[new Date(today + "T00:00:00Z").getUTCDay()] }) : cls;
    return recentScheduleDates(fixed, today, count === undefined ? SHEET_COLS : count, cal);
  }

  var api = {
    validScheduleDate: validScheduleDate, scheduledOn: scheduledOn, termAllows: termAllows, scheduledOnInTerm: scheduledOnInTerm,
    recentScheduleDates: recentScheduleDates, scheduleDatesBetween: scheduleDatesBetween, classDatesISO: classDatesISO,
    normalizeTermCalendar: normalizeTermCalendar, todayKstISO: todayKstISO, SHEET_COLS: SHEET_COLS, SCHEDULE_SCAN_DAYS: SCHEDULE_SCAN_DAYS, SCHEDULE_SPAN_MAX_DAYS: SCHEDULE_SPAN_MAX_DAYS,
    byTag: byTag, attr: attr,
    BOM: BOM, CSV_FORMULA: CSV_FORMULA, HD: HD, SH: SH, XLSX_FILE: XLSX_FILE, BACKUP_PREFIX: BACKUP_PREFIX, BACKUP_KEEP: BACKUP_KEEP,
    WD_KR: WD_KR, ATT_OK: ATT_OK, XL_INFLATE_MSG: XL_INFLATE_MSG,
    csvCell: csvCell, csvUnguard: csvUnguard, toCsv: toCsv,
    crc32: crc32, zipStore: zipStore, zipRead: zipRead, zipText: zipText, xlCanInflate: xlCanInflate,
    xesc: xesc, colName: colName, colIndex: colIndex, safeSheetName: safeSheetName, sheetXml: sheetXml, xlsxBlob: xlsxBlob,
    xlsxParse: xlsxParse, xlsxRows: xlsxRows, sheetObjs: sheetObjs, parseXml: parseXml, miniXml: miniXml,
    fsRows: fsRows, fsReadme: fsReadme, fsBuildFiles: fsBuildFiles, fsCurrentSheets: fsCurrentSheets,
    fsBackupName: fsBackupName, fsBackupNameUnique: fsBackupNameUnique, fsBackupSheet: fsBackupSheet, fsWorkbookSheets: fsWorkbookSheets,
    fsNum: fsNum, fsTimeFromSheet: fsTimeFromSheet, fsTimeStart: fsTimeStart, fsSame: fsSame, fsAttDateKey: fsAttDateKey,
    fsPlanTotal: fsPlanTotal, fsPlanFromWorkbook: fsPlanFromWorkbook,
  };
  /* ★ W16(2026-11-01) Rust 판 — /wasm/tc-web.js(rust/wasm/tc-web)가 먼저 실려 root.TcWeb 이 있으면 같은 이름·같은 인자의
     함수를 Rust(WASM) 구현으로 바꿔 끼운다. 없으면(옛 셸 캐시·WASM 미지원·시험의 JS 판) 위의 JS 구현이 그대로 돈다 —
     JS 원본은 지우지 않는다(전환은 PM 결정). 남는 JS: xlCanInflate(브라우저 기능 검사)·xlsxRows·byTag·attr(DOM 입력용)·Blob 포장. */
  var RS = root.TcWeb;
  if (RS && typeof RS.call === "function") useRust(api, RS);
  return api;

  function useRust(A, T){
    var C = T.call;
    var nowOf = function (now) { return (now && typeof now.getFullYear === "function") ? now : new Date(); };
    var XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    var u8of = function (buf) { buf = toArrayBuffer(buf); return buf instanceof Uint8Array ? buf : new Uint8Array(buf); };
    /* datesOf 는 opts.classDatesISO(JS 콜백)를 부를 수 있어 여기서 미리 _iso 를 채워 넘긴다(원본 객체는 건드리지 않는다). */
    var withIso = function (classes, opts) {
      return (classes || []).map(function (c) { return (c && !c._iso) ? Object.assign({}, c, { _iso: datesOf(c, opts) }) : c; });
    };
    var toMap = function (pairs) { var m = new Map(); (pairs || []).forEach(function (p) { m.set(p[0], T.rowsWithHoles(p[1])); }); return m; };
    A.csvCell = function (v) { return C("csvCell", [v]); };
    A.toCsv = function (header, rows) { return C("toCsv", [header, rows]); };
    A.csvUnguard = function (text) { return C("csvUnguard", [String(text)]); };
    A.crc32 = function (u8) { return T.callBytes("crc32", [], u8); };
    A.zipStore = function (entries, now) {
      var total = 0, i;
      for(i = 0; i < entries.length; i++) total += entries[i].data.length;
      var data = new Uint8Array(total), off = 0, meta = [];
      for(i = 0; i < entries.length; i++){ data.set(entries[i].data, off); off += entries[i].data.length; meta.push([entries[i].name, entries[i].data.length]); }
      return new Blob([T.bytesOut("zipStore", [meta, T.lt(nowOf(now))], data)], { type: XLSX_TYPE });
    };
    A.zipRead = async function (buf) {
      var u8 = u8of(buf), out = new Map();
      T.callBytes("zipRead", [], u8).forEach(function (e) { out.set(e[0], { method: e[1], raw: u8.subarray(e[2], e[3]) }); });
      return out;
    };
    A.zipText = async function (entry) {
      if(!entry) return null;
      return T.callBytes("zipText", [entry.method, entry.method !== 8 || A.xlCanInflate()], entry.raw);
    };
    A.xesc = function (v) { return C("xesc", [String(v === null || v === undefined ? "" : v)]); };
    A.colName = function (i) { return C("colName", [i]); };
    A.colIndex = function (letters) { return C("colIndex", [String(letters)]); };
    A.safeSheetName = function (name, used) { var s = C("safeSheetName", [name, Array.from(used)]); used.add(s); return s; };
    A.sheetXml = function (rows) { return C("sheetXml", [rows]); };
    A.xlsxBlob = function (sheets, now) {
      return new Blob([T.bytesOut("xlsxBlob", [sheets.map(function (s) { return { name: s.name, rows: s.rows || [] }; }), T.lt(nowOf(now))])], { type: XLSX_TYPE });
    };
    A.miniXml = function (text) {
      var build = function (j, parent) {
        var attrs = {};
        j.a.forEach(function (kv) { attrs[kv[0]] = kv[1]; });
        var el = new MiniEl(j.t, attrs, parent);
        j.c.forEach(function (c) { el.childNodes.push(typeof c === "string" ? c : build(c, el)); });
        return el;
      };
      return build(C("miniXml", [String(text)]), null);
    };
    A.parseXml = function (text, path) {
      if(typeof root.DOMParser === "function") return parseXml(text, path);
      try { return A.miniXml(text); }
      catch(_e){ throw new Error("엑셀 내부 파일을 읽지 못했습니다(" + path + ")."); }
    };
    /* 둘째 인자 strict — DOMParser 가 있으면(브라우저) JS 판처럼 형식이 틀린 XML 을 거부하고, 없으면(Node) 대체 miniXml 처럼 관대하게 읽는다 */
    A.xlsxParse = async function (buf) { return toMap(T.callBytes("xlsxParse", [A.xlCanInflate(), typeof root.DOMParser === "function"], u8of(buf))); };
    A.sheetObjs = function (rows, headers) { return C("sheetObjs", [rows || null, headers]); };
    A.fsRows = function (classes, opts) { return C("fsRows", [withIso(classes, opts)]); };
    A.fsReadme = function (o) { return C("fsReadme", [o || {}, Date.now()]); };
    A.fsBuildFiles = function (classes, o) { return C("fsBuildFiles", [withIso(classes, o), o || {}, Date.now()]); };
    A.fsCurrentSheets = function (classes, opts) { return C("fsCurrentSheets", [withIso(classes, opts)]); };
    A.fsBackupName = function (at) { return C("fsBackupName", [T.lt(at)]); };
    A.fsBackupNameUnique = function (at, usedNames) { return C("fsBackupNameUnique", [T.lt(at), Array.from(usedNames)]); };
    A.fsBackupSheet = function (prev, at, name) { return C("fsBackupSheet", [prev || null, at.toLocaleString("ko-KR"), name || null, T.lt(at)]); };
    A.fsWorkbookSheets = function (current, old, at) {
      var r = C("fsWorkbookSheets", [current, (old && old.size) ? old : null, T.lt(at), at.toLocaleString("ko-KR")]);
      /* 현재본 객체·옛 백업의 행 배열은 JS 판처럼 같은 것을 그대로 돌려준다 */
      var extra = r.sheets.slice(current.length).map(function (s, i) { return i === 0 ? s : { name: s.name, rows: old.get(s.name) }; });
      return { sheets: current.slice().concat(extra), backupName: r.backupName };
    };
    A.fsNum = function (v) { return C("fsNum", [v]); };
    A.fsTimeFromSheet = function (v) { return C("fsTimeFromSheet", [v]); };
    A.fsTimeStart = function (t) { return C("fsTimeStart", [t]); };
    A.fsSame = function (a, b) { return C("fsSame", [a, b]); };
    A.fsAttDateKey = function (v) { return C("fsAttDateKey", [v]); };
    A.fsPlanTotal = function (p) { return C("fsPlanTotal", [{ clsNew: p.clsNew, clsUpd: p.clsUpd, memAdd: p.memAdd, memRen: p.memRen, memDel: p.memDel, att: p.att }]); };
    A.fsPlanFromWorkbook = function (sheets, classes, opts) {
      var plan = C("fsPlanFromWorkbook", [sheets || null, withIso(classes || [], opts)]);
      plan.sheets = sheets;
      return plan;
    };
    A.validScheduleDate = function (v) { return C("validScheduleDate", [v]); };
    A.scheduledOn = function (cls, date) { return C("scheduledOn", [cls, date]); };
    A.termAllows = function (cls, d, cal) { return C("termAllows", [cls, d, cal || null]); };
    A.scheduledOnInTerm = function (cls, d, cal) { return C("scheduledOnInTerm", [cls, d, cal || null]); };
    A.recentScheduleDates = function (cls, today, count, cal) { return C("recentScheduleDates", [cls, today, count === undefined ? null : count, cal || null]); };
    A.scheduleDatesBetween = function (cls, a, b, cal) { return C("scheduleDatesBetween", [cls, a, b, cal || null]); };
    A.todayKstISO = function (nowMs) { return C("todayKstISO", [nowMs === undefined ? Date.now() : nowMs]); };
    A.classDatesISO = function (day, today, cal, count) { return C("classDatesISO", [day, today || A.todayKstISO(), cal || null, count === undefined ? null : count]); };
    A.normalizeTermCalendar = function (raw) { return C("normalizeTermCalendar", [raw]); };
    A.impl = "rust";
  }
});
