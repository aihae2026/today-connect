/*
 * 정본 HTML·워커 소스를 "주석을 걷어낸 실행 코드" 로 보게 해 주는 작은 도우미.
 *
 * 왜 따로 뽑았나 — 이 저장소의 계약 검사는 대부분 "그 계산이 파일에 몇 군데 있는가" 를 센다.
 * 그런데 이 프로젝트는 주석 밀도가 매우 높고, 주석 안에서 코드를 그대로 인용한다
 * (예: attendance.js 의 UPSERT 주석은 roundNo 계산식을 통째로 적어 두었다).
 * 문자열 검색만 하면 그 인용문이 "두 번째 구현" 으로 잡혀, 검사가 항상 빨갛거나
 * 반대로 임계값을 올려 두는 바람에 진짜 두 벌째가 들어와도 조용히 통과한다.
 * 그래서 세는 것은 언제나 **주석을 걷어낸 뒤**여야 한다.
 *
 * 실행: 직접 실행하는 파일이 아니다. 도구에서 import 해서 쓴다.
 */
import { readFileSync } from "node:fs";

/*
 * 정본 HTML 을 "인라인 <script> 본문만 남긴" 같은 길이의 문자열로 준다.
 * 스크립트 밖(마크업·CSS·안내 문구)은 같은 길이의 공백으로 덮는다.
 *
 * 왜 이어 붙이지 않고 덮는가 — 잘라 이어 붙이면 찾은 위치의 줄 번호가 원본 HTML 과 어긋난다.
 * 검사가 "몇 줄을 보라" 고 말해 주지 못하면 사람은 5,245줄 파일에서 그것을 다시 찾아야 한다.
 * 외부 src 스크립트는 우리 코드가 아니라 빼고, HTML 본문의 안내 문구에도 "roundNo" 같은
 * 낱말이 그대로 나오므로 파일 전체를 그냥 세는 것은 처음부터 틀린 방법이다.
 */
export function inlineScriptOf(file) {
  const html = readFileSync(file, "utf8");
  const blank = (s) => s.replace(/[^\n]/g, " ");
  let out = "";
  let at = 0;
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const bodyStart = m.index + m[0].indexOf(">") + 1;
    out += blank(html.slice(at, bodyStart));
    out += m[1];
    at = bodyStart + m[1].length;
  }
  out += blank(html.slice(at));
  return out;
}

/*
 * 주석·문자열을 지운 코드를 돌려준다. 지우지 않고 **같은 길이의 공백으로 바꾼다** —
 * 그래야 결과에서 찾은 위치(index)를 원본 줄 번호로 그대로 되돌릴 수 있다.
 *
 * 문자열까지 비우는 이유: 안내 문구(alert·error 메시지)에 "roundNo", "sessionDate" 같은
 * 낱말이 그대로 들어 있어서, 문자열을 남겨 두면 그것이 구현으로 잡힌다.
 *
 * 정규식 리터럴은 **앞 토큰**으로 판별한다. 앞 "글자" 만 보면 안 된다 —
 * `return /[",\n\r]/.test(t)` 의 앞 글자는 return 의 n 이라 나눗셈으로 오판하고,
 * 그러면 정규식 안의 큰따옴표 하나가 문자열 시작으로 잡혀 그 뒤 400줄이 통째로 문자열이 된다
 * (실제로 이 파일 csvCell() 에서 그렇게 깨졌다 — 걷어낸 코드가 원본의 8%만 남았다).
 * 그래서 앞이 낱말이면 그 낱말이 키워드인지까지 본다.
 */
export function stripCommentsAndStrings(code) {
  const blank = (s) => s.replace(/[^\n]/g, " ");   /* 줄 수를 유지해야 줄 번호가 안 어긋난다 */
  let out = "";
  let i = 0;
  let prev = "";                                    /* 직전의 공백 아닌 글자 */
  const REGEX_OK = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "~", "^", "<", ">", "\n"]);
  /* 이 낱말 뒤의 `/` 는 나눗셈일 수 없다 — 값이 아니라 값을 기다리는 자리이기 때문이다. */
  const REGEX_KEYWORDS = new Set([
    "return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "do", "else", "yield", "await",
  ]);
  /* 앞 낱말은 걸어가면서 모아 둔다 — out 전체를 매번 정규식으로 뒤에서 찾으면
     `/` 가 나올 때마다 19만 자를 훑어 도구가 눈에 띄게 느려진다. */
  let word = "";
  const regexAllowed = () => REGEX_OK.has(prev) || REGEX_KEYWORDS.has(word);
  while (i < code.length) {
    const c = code[i], d = code[i + 1];
    if (c === "/" && d === "*") {
      const end = code.indexOf("*/", i + 2);
      const seg = end < 0 ? code.slice(i) : code.slice(i, end + 2);
      out += blank(seg); i += seg.length; continue;
    }
    if (c === "/" && d === "/") {
      let end = code.indexOf("\n", i);
      if (end < 0) end = code.length;
      out += blank(code.slice(i, end)); i = end; continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < code.length) {
        if (code[j] === "\\") { j += 2; continue; }
        if (code[j] === c) { j++; break; }
        j++;
      }
      const seg = code.slice(i, j);
      /* 템플릿 문자열 안의 ${...} 는 코드다 — 통째로 비우면 그 안의 호출을 놓친다.
         내용만 비우고 ${ } 안은 재귀로 처리한다. */
      if (c === "`") {
        out += blankTemplate(seg);
      } else {
        out += blank(seg);
      }
      i = j; continue;
    }
    if (c === "/" && regexAllowed()) {
      /* 정규식 리터럴 후보 — 같은 줄 안에서 닫히는 경우만 인정한다 */
      let j = i + 1, cls = false, ok = false;
      while (j < code.length && code[j] !== "\n") {
        if (code[j] === "\\") { j += 2; continue; }
        if (code[j] === "[") cls = true;
        else if (code[j] === "]") cls = false;
        else if (code[j] === "/" && !cls) { j++; ok = true; break; }
        j++;
      }
      if (ok) { out += blank(code.slice(i, j)); i = j; continue; }
    }
    out += c;
    if (/[\w$]/.test(c)) word += c;
    else if (!/\s/.test(c)) word = "";      /* 기호가 오면 낱말이 끊긴다 */
    if (!/\s/.test(c)) prev = c;
    else if (c === "\n") prev = "\n";
    i++;
  }
  return out;
}

/* 템플릿 문자열: 리터럴 부분만 공백으로, ${ } 안의 코드는 살린다. */
function blankTemplate(seg) {
  const blank = (s) => s.replace(/[^\n]/g, " ");
  let out = "", i = 0;
  while (i < seg.length) {
    if (seg[i] === "\\") { out += "  "; i += 2; continue; }
    if (seg[i] === "$" && seg[i + 1] === "{") {
      let depth = 1, j = i + 2;
      while (j < seg.length && depth > 0) {
        if (seg[j] === "{") depth++;
        else if (seg[j] === "}") depth--;
        j++;
      }
      out += "  " + stripCommentsAndStrings(seg.slice(i + 2, j - 1)) + " ";
      i = j; continue;
    }
    out += blank(seg[i]); i++;
  }
  return out;
}

/* index → 1부터 세는 줄 번호. 검사가 실패했을 때 "몇 줄" 을 말해 줘야 사람이 찾아간다. */
export function lineOf(code, index) {
  return code.slice(0, index).split("\n").length;
}

/* 코드에서 정규식에 걸리는 곳을 전부 [{index,line,text}] 로 준다. */
export function findAll(code, re) {
  const out = [];
  const r = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  let m;
  while ((m = r.exec(code))) {
    out.push({ index: m.index, line: lineOf(code, m.index), text: m[0], groups: m });
    if (m.index === r.lastIndex) r.lastIndex++;
  }
  return out;
}

/* 함수 하나의 본문 범위를 { start, end } 로 준다 — 중괄호를 세어 끝을 찾는다.
   (주석·문자열이 이미 비워진 코드를 넘겨야 한다. 안 그러면 문자열 속 중괄호에 속는다.)
   ★ 매개변수 목록을 먼저 건너뛴다 — `function api(path, opts = {})` 처럼 기본값에 중괄호가 있으면
     "첫 {" 가 본문이 아니라 그 빈 객체라서, 본문 범위가 `{}` 두 글자로 잡혔다(실제로 그렇게 깨졌다). */
export function bodyRangeOf(stripped, header) {
  const at = stripped.indexOf(header);
  if (at < 0) return null;
  let from = at;
  const paren = stripped.indexOf("(", at);
  const firstBrace = stripped.indexOf("{", at);
  if (paren >= 0 && (firstBrace < 0 || paren < firstBrace)) {
    let depth = 0;
    for (let i = paren; i < stripped.length; i++) {
      if (stripped[i] === "(") depth++;
      else if (stripped[i] === ")") { depth--; if (depth === 0) { from = i + 1; break; } }
    }
  }
  const open = stripped.indexOf("{", from);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < stripped.length; i++) {
    if (stripped[i] === "{") depth++;
    else if (stripped[i] === "}") { depth--; if (depth === 0) return { start: at, end: i + 1 }; }
  }
  return null;
}
