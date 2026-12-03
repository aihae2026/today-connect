/* ── TcWeb 공개 API(손으로 쓴 부분 — rust/wasm/tc-web/js/api.js) ── */
var tcBytes = (function () {
  if (typeof atob === "function") {
    var bin = atob(TC_WEB_WASM_B64), u = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }
  return new Uint8Array(Buffer.from(TC_WEB_WASM_B64, "base64"));
})();
wasm_bindgen.initSync({ module: new WebAssembly.Module(tcBytes) });
tcBytes = null;

/* JSON 경계 — Map 은 [[키, 값]…], 유한하지 않은 수는 글자("NaN"…)로. 배열 구멍·undefined 는 null 이 된다. */
function tcEnc(x) {
  return JSON.stringify(x, function (k, v) {
    if (typeof v === "number" && !isFinite(v)) return "\uDBFF\uDFFE" + String(v);   /* = js.rs SPECIAL_NUM */
    if (v && typeof v === "object" && Object.prototype.toString.call(v) === "[object Map]") return Array.from(v);
    if (v && typeof v === "object" && Object.prototype.toString.call(v) === "[object Set]") return Array.from(v);
    return v;
  });
}
/* callU — undefined 도 표지로 보낸다(index.html 의 String(x)·템플릿 문자열은 undefined 를 "undefined" 로 찍는다). */
function tcEncU(x) {
  return JSON.stringify(x, function (k, v) {
    if (v === undefined) return "\uDBFF\uDFFEundefined";
    if (typeof v === "number" && !isFinite(v)) return "\uDBFF\uDFFE" + String(v);
    if (v && typeof v === "object" && Object.prototype.toString.call(v) === "[object Map]") return Array.from(v);
    if (v && typeof v === "object" && Object.prototype.toString.call(v) === "[object Set]") return Array.from(v);
    return v;
  });
}
var TC_SPECIAL = { "\uDBFF\uDFFENaN": NaN, "\uDBFF\uDFFEInfinity": Infinity, "\uDBFF\uDFFE-Infinity": -Infinity, "\uDBFF\uDFFEundefined": undefined };
var tcHas = Object.prototype.hasOwnProperty;
/* 표지 글자를 제자리에서 값으로 되돌린다(reviver 와 달리 undefined 인 속성도 키를 남긴다 — JS 판 객체와 같은 모양). */
function tcFix(v) {
  if (typeof v === "string") return tcHas.call(TC_SPECIAL, v) ? TC_SPECIAL[v] : v;
  if (v && typeof v === "object") for (var k in v) if (tcHas.call(v, k)) v[k] = tcFix(v[k]);
  return v;
}
function tcOut(text) {
  var r = JSON.parse(text);
  if (text.indexOf("\uDBFF\uDFFE") >= 0) r = tcFix(r);
  if (Object.prototype.hasOwnProperty.call(r, "e")) throw new Error(r.e);
  return r.v;
}
function tcCall(name, args) { return tcOut(wasm_bindgen.call(name, tcEnc(args || []))); }
function tcCallU(name, args) { return tcOut(wasm_bindgen.call(name, tcEncU(args || []))); }
function tcCallBytes(name, args, bytes) { return tcOut(wasm_bindgen.call_bytes_in(name, tcEnc(args || []), bytes)); }
function tcBytesOut(name, args, data) { return wasm_bindgen.call_bytes_out(name, tcEnc(args || []), data || new Uint8Array(0)); }
/* JS Date → 로컬 시각 성분(시간대는 브라우저·Node 가 안다) */
function tcLt(d) { return { y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate(), h: d.getHours(), mi: d.getMinutes(), s: d.getSeconds() }; }
/* Rust 가 null 로 돌려준 배열 구멍을 JS 구멍으로 되돌린다(셀·행에 null 값은 없다) */
function tcHoles(a) {
  if (!Array.isArray(a)) return a;
  var out = [];
  out.length = a.length;
  for (var i = 0; i < a.length; i++) if (a[i] !== null) out[i] = a[i];
  return out;
}
function tcRowsWithHoles(rows) {
  var out = tcHoles(rows);
  for (var i = 0; i < out.length; i++) if (out[i] !== undefined) out[i] = tcHoles(out[i]);
  return out;
}

var TcWeb = {
  version: TC_WEB_WASM_SHA,
  call: tcCall, callU: tcCallU, callBytes: tcCallBytes, bytesOut: tcBytesOut, lt: tcLt, holes: tcHoles, rowsWithHoles: tcRowsWithHoles,
};
root.TcWeb = TcWeb;
if (typeof module === "object" && module && module.exports) module.exports = TcWeb;
