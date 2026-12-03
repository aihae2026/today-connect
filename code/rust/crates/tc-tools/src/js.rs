//! JS 문자열 의미(UTF-16 단위 index·길이)를 그대로 흉내 내는 작은 도구 모음 +
//! backend-base/tools/lib/source.mjs 의 Rust 판.
//!
//! 왜 UTF-16 인가 — JS 도구의 출력에는 `slice(0, 60)` 같은 길이 자르기와 index→줄 번호가 섞여 있다.
//! 정본 HTML 에 BMP 밖 글자(이모지)가 있어서, char 단위로 세면 몇 곳에서 JS 와 한두 글자씩 어긋난다.
//! 차등 비교가 글자 단위로 같아야 하므로 처음부터 JS 와 같은 단위로 센다.

use fancy_regex::Regex;

pub type U = Vec<u16>;

pub fn u(s: &str) -> U {
    s.encode_utf16().collect()
}
pub fn s(u: &[u16]) -> String {
    String::from_utf16_lossy(u)
}

/// JS `\s` (ECMAScript WhiteSpace + LineTerminator)
pub fn is_space(c: u16) -> bool {
    matches!(c, 0x09..=0x0D | 0x20 | 0xA0 | 0x1680 | 0x2000..=0x200A | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000 | 0xFEFF)
}
pub fn is_word(c: u16) -> bool {
    c < 128 && ((c as u8).is_ascii_alphanumeric() || c == b'_' as u16)
}

/// JS String.prototype.trim
pub fn trim(x: &str) -> String {
    let v = u(x);
    let mut a = 0;
    let mut b = v.len();
    while a < b && is_space(v[a]) {
        a += 1;
    }
    while b > a && is_space(v[b - 1]) {
        b -= 1;
    }
    s(&v[a..b])
}

/// JS `str.slice(a, b)` (UTF-16 단위, 범위 밖은 잘라 맞춤)
pub fn slice(x: &str, a: usize, b: usize) -> String {
    let v = u(x);
    let b = b.min(v.len());
    let a = a.min(b);
    s(&v[a..b])
}
pub fn ulen(x: &str) -> usize {
    x.encode_utf16().count()
}

/// JS `indexOf(needle, from)` — UTF-16 단위
pub fn index_of(hay: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if needle.is_empty() {
        return Some(from.min(hay.len()));
    }
    if hay.len() < needle.len() {
        return None;
    }
    (from..=hay.len() - needle.len()).find(|&i| &hay[i..i + needle.len()] == needle)
}
/// JS `lastIndexOf(needle, from)` (단일 글자용)
pub fn last_index_of_unit(hay: &[u16], c: u16, from: usize) -> Option<usize> {
    if hay.is_empty() {
        return None;
    }
    let mut i = from.min(hay.len() - 1) as isize;
    while i >= 0 {
        if hay[i as usize] == c {
            return Some(i as usize);
        }
        i -= 1;
    }
    None
}

/// JS 문자열 정렬(기본 sort)은 UTF-16 단위 비교다.
pub fn js_sort(v: &mut [String]) {
    v.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
}

/// 정규식 매치 하나 — index 는 UTF-16 단위.
#[derive(Debug, Clone)]
pub struct Hit {
    pub index: usize,
    pub end: usize,
    pub line: usize,
    pub text: String,
    pub groups: Vec<Option<String>>,
}

/// String 위에서 정규식을 돌리고 byte offset 을 UTF-16 index 로 되돌린다.
pub struct Text {
    pub u: U,
    pub s: String,
    b2u: Vec<usize>,
}
impl Text {
    pub fn new(units: U) -> Self {
        let st = s(&units);
        let mut b2u = vec![0usize; st.len() + 1];
        let mut acc = 0;
        for (bi, ch) in st.char_indices() {
            b2u[bi] = acc;
            acc += ch.len_utf16();
        }
        b2u[st.len()] = acc;
        // 다바이트 글자 중간 byte 는 쓰이지 않는다(정규식 매치 경계는 항상 글자 경계).
        Text { u: units, s: st, b2u }
    }
    pub fn from_str(x: &str) -> Self {
        Self::new(u(x))
    }
    pub fn find_all(&self, re: &Regex) -> Vec<Hit> {
        let mut out = Vec::new();
        for c in re.captures_iter(&self.s) {
            let Ok(c) = c else { break };
            let m = c.get(0).unwrap();
            let index = self.b2u[m.start()];
            out.push(Hit {
                index,
                end: self.b2u[m.end()],
                line: line_of(&self.u, index),
                text: m.as_str().to_string(),
                groups: (0..c.len()).map(|i| c.get(i).map(|g| g.as_str().to_string())).collect(),
            });
        }
        out
    }
    pub fn find(&self, re: &Regex) -> Option<Hit> {
        self.find_all_first(re)
    }
    fn find_all_first(&self, re: &Regex) -> Option<Hit> {
        let c = re.captures(&self.s).ok().flatten()?;
        let m = c.get(0).unwrap();
        let index = self.b2u[m.start()];
        Some(Hit {
            index,
            end: self.b2u[m.end()],
            line: line_of(&self.u, index),
            text: m.as_str().to_string(),
            groups: (0..c.len()).map(|i| c.get(i).map(|g| g.as_str().to_string())).collect(),
        })
    }
    pub fn test(&self, re: &Regex) -> bool {
        re.is_match(&self.s).unwrap_or(false)
    }
    pub fn slice(&self, a: usize, b: usize) -> Text {
        let b = b.min(self.u.len());
        let a = a.min(b);
        Text::new(self.u[a..b].to_vec())
    }
    pub fn len(&self) -> usize {
        self.u.len()
    }
}

pub fn re(p: &str) -> Regex {
    Regex::new(p).unwrap_or_else(|e| panic!("정규식 {p}: {e}"))
}
pub fn test(p: &str, x: &str) -> bool {
    re(p).is_match(x).unwrap_or(false)
}

/// index → 1부터 세는 줄 번호
pub fn line_of(code: &[u16], index: usize) -> usize {
    code[..index.min(code.len())].iter().filter(|&&c| c == 10).count() + 1
}

fn blank(seg: &[u16]) -> U {
    seg.iter().map(|&c| if c == 10 { 10 } else { 32 }).collect()
}

/// lib/source.mjs inlineScriptOf — 인라인 <script> 본문만 남기고 나머지는 같은 길이 공백.
pub fn inline_script_of(html: &str) -> U {
    // JS: /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi — 역추적 한도를 피하려고 손으로 같은 일을 한다.
    let h = u(html);
    let low: U = h.iter().map(|&c| if (65..=90).contains(&c) { c + 32 } else { c }).collect();
    let open_pat = u("<script");
    let close_pat = u("</script>");
    let src_rx = re(r"\bsrc=");
    let mut out: U = Vec::with_capacity(h.len());
    let mut at = 0usize;
    let mut pos = 0usize;
    while let Some(st) = index_of(&low, &open_pat, pos) {
        let after = st + open_pat.len();
        // [^>]* 까지(첫 '>' 전)
        let gt = h[after..].iter().position(|&c| c == b'>' as u16).map(|p| p + after);
        let Some(gt) = gt else { break };
        let tag_rest = s(&h[after..gt]);
        // lookahead: [^>]*\bsrc= — '>' 전 어딘가에 \bsrc= 가 있으면 이 자리는 매치 실패.
        // \b 는 앞 글자(<script 의 t 포함)와의 경계라 앞 한 글자를 붙여 본다.
        let probe = format!("t{tag_rest}");
        if src_rx.find(&probe).ok().flatten().map_or(false, |m| m.start() >= 1) {
            pos = st + 1;
            continue;
        }
        let body_start = gt + 1;
        let Some(close) = index_of(&low, &close_pat, body_start) else { break };
        out.extend(blank(&h[at..body_start]));
        out.extend_from_slice(&h[body_start..close]);
        at = close;
        pos = close + close_pat.len();
    }
    out.extend(blank(&h[at..]));
    out
}

const REGEX_OK: &[&str] = &["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "~", "^", "<", ">", "\n"];
const REGEX_KEYWORDS: &[&str] = &["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "do", "else", "yield", "await"];

/// lib/source.mjs stripCommentsAndStrings — 주석·문자열·정규식 리터럴을 같은 길이 공백으로.
pub fn strip_comments_and_strings(code: &[u16]) -> U {
    let n = code.len();
    let mut out: U = Vec::with_capacity(n);
    let mut i = 0usize;
    let mut prev: Option<u16> = None; // None = ""
    let mut word: U = Vec::new();
    let slash = b'/' as u16;
    let star = b'*' as u16;
    while i < n {
        let c = code[i];
        let d = code.get(i + 1).copied();
        if c == slash && d == Some(star) {
            let end = index_of(code, &u("*/"), i + 2);
            let seg = match end {
                None => &code[i..],
                Some(e) => &code[i..e + 2],
            };
            out.extend(blank(seg));
            i += seg.len();
            continue;
        }
        if c == slash && d == Some(slash) {
            let end = code[i..].iter().position(|&x| x == 10).map(|p| p + i).unwrap_or(n);
            out.extend(blank(&code[i..end]));
            i = end;
            continue;
        }
        if c == b'"' as u16 || c == b'\'' as u16 || c == b'`' as u16 {
            let mut j = i + 1;
            while j < n {
                if code[j] == b'\\' as u16 {
                    j += 2;
                    continue;
                }
                if code[j] == c {
                    j += 1;
                    break;
                }
                j += 1;
            }
            let j = j.min(n);
            let seg = &code[i..j];
            if c == b'`' as u16 {
                out.extend(blank_template(seg));
            } else {
                out.extend(blank(seg));
            }
            i = j;
            continue;
        }
        let regex_allowed = {
            let p = prev.map(|p| s(&[p])).unwrap_or_default();
            REGEX_OK.contains(&p.as_str()) || REGEX_KEYWORDS.contains(&s(&word).as_str())
        };
        if c == slash && regex_allowed {
            let mut j = i + 1;
            let mut cls = false;
            let mut ok = false;
            while j < n && code[j] != 10 {
                if code[j] == b'\\' as u16 {
                    j += 2;
                    continue;
                }
                if code[j] == b'[' as u16 {
                    cls = true;
                } else if code[j] == b']' as u16 {
                    cls = false;
                } else if code[j] == slash && !cls {
                    j += 1;
                    ok = true;
                    break;
                }
                j += 1;
            }
            if ok {
                let j = j.min(n);
                out.extend(blank(&code[i..j]));
                i = j;
                continue;
            }
        }
        out.push(c);
        if is_word(c) || c == b'$' as u16 {
            word.push(c);
        } else if !is_space(c) {
            word.clear();
        }
        if !is_space(c) {
            prev = Some(c);
        } else if c == 10 {
            prev = Some(10);
        }
        i += 1;
    }
    out
}

fn blank_template(seg: &[u16]) -> U {
    let mut out: U = Vec::new();
    let mut i = 0usize;
    let n = seg.len();
    while i < n {
        if seg[i] == b'\\' as u16 {
            out.extend([32, 32]);
            i += 2;
            continue;
        }
        if seg[i] == b'$' as u16 && seg.get(i + 1) == Some(&(b'{' as u16)) {
            let mut depth = 1i32;
            let mut j = i + 2;
            while j < n && depth > 0 {
                if seg[j] == b'{' as u16 {
                    depth += 1;
                } else if seg[j] == b'}' as u16 {
                    depth -= 1;
                }
                j += 1;
            }
            out.extend([32, 32]);
            // JS: seg.slice(i + 2, j - 1)
            let a = (i + 2).min(n);
            let b = (j.saturating_sub(1)).max(a).min(n);
            out.extend(strip_comments_and_strings(&seg[a..b]));
            out.push(32);
            i = j;
            continue;
        }
        out.push(if seg[i] == 10 { 10 } else { 32 });
        i += 1;
    }
    out
}

#[derive(Debug, Clone, Copy)]
pub struct Range {
    pub start: usize,
    pub end: usize,
}

/// lib/source.mjs bodyRangeOf
pub fn body_range_of(stripped: &[u16], header: &str) -> Option<Range> {
    let at = index_of(stripped, &u(header), 0)?;
    let mut from = at;
    let paren = index_of(stripped, &[b'(' as u16], at);
    let first_brace = index_of(stripped, &[b'{' as u16], at);
    if let Some(p) = paren {
        if first_brace.map_or(true, |fb| p < fb) {
            let mut depth = 0i32;
            for i in p..stripped.len() {
                if stripped[i] == b'(' as u16 {
                    depth += 1;
                } else if stripped[i] == b')' as u16 {
                    depth -= 1;
                    if depth == 0 {
                        from = i + 1;
                        break;
                    }
                }
            }
        }
    }
    let open = index_of(stripped, &[b'{' as u16], from)?;
    let mut depth = 0i32;
    for i in open..stripped.len() {
        if stripped[i] == b'{' as u16 {
            depth += 1;
        } else if stripped[i] == b'}' as u16 {
            depth -= 1;
            if depth == 0 {
                return Some(Range { start: at, end: i + 1 });
            }
        }
    }
    None
}

/// verify-worker-contract 의 blockEnd — 없으면 -1 대신 None
pub fn block_end(code: &[u16], open: usize) -> Option<usize> {
    let mut depth = 0i32;
    for i in open..code.len() {
        if code[i] == b'{' as u16 {
            depth += 1;
        } else if code[i] == b'}' as u16 {
            depth -= 1;
            if depth == 0 {
                return Some(i + 1);
            }
        }
    }
    None
}

/// JS 숫자 → 문자열 (정수/유한소수 단순형)
pub fn round_half_up(x: f64) -> i64 {
    (x + 0.5).floor() as i64
}

/// JS `String(s).padEnd(n, " ")` — UTF-16 길이 기준
pub fn pad_end(x: &str, n: usize) -> String {
    let l = ulen(x);
    if l >= n {
        x.to_string()
    } else {
        format!("{x}{}", " ".repeat(n - l))
    }
}

/// Number.prototype.toLocaleString() (en/ko 공통: 세 자리 쉼표)
pub fn locale_int(n: usize) -> String {
    let d = n.to_string();
    let mut out = String::new();
    for (i, ch) in d.chars().enumerate() {
        if i > 0 && (d.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// JSON.stringify(string)
pub fn json_str(x: &str) -> String {
    serde_json::to_string(x).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strip_keeps_length_and_lines() {
        let src = "const a = \"x/y\"; // c\nreturn /[\",]/.test(t); `a${b + \"q\"}c` /* z */ x / 2";
        let out = strip_comments_and_strings(&u(src));
        assert_eq!(out.len(), u(src).len());
        let o = s(&out);
        assert!(o.contains("const a ="));
        assert!(o.contains("return"));
        assert!(!o.contains("test(t)") || o.contains(".test(t)"));
        assert!(o.contains("b +"));
        assert!(o.contains("x / 2"));
    }
}
