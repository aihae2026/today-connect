//! deploy/tc-xlsx.js 포팅 — CSV·xlsx 쓰기(무압축 zip, 같은 OOXML)·읽기(최소 XML)·세 표·변경안·수업 날짜 계산.
//! 시트 = (이름, 행들). 행은 `Value::Array`(셀: Null=빈 칸, String, Number) 또는 `Value::Null`(JS 배열의 구멍).

use crate::js;
use crate::js::JsTrim;
use chrono::Datelike;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

static RE0: std::sync::LazyLock<regex_lite::Regex> = std::sync::LazyLock::new(|| regex_lite::Regex::new(&format!(r#"([^\t\n\x0B\x0C\r \x{{A0}}\x{{1680}}\x{{2000}}-\x{{200A}}\x{{2028}}\x{{2029}}\x{{202F}}\x{{205F}}\x{{3000}}\x{{FEFF}}=/>]+){ws}*={ws}*(?:"([^"]*)"|'([^']*)')"#, ws = js::WS)).unwrap());
static RE1: std::sync::LazyLock<regex_lite::Regex> = std::sync::LazyLock::new(|| regex_lite::Regex::new(r"^-?\d+(\.\d+)?([eE][+-]?\d+)?$").unwrap());
static RE2: std::sync::LazyLock<regex_lite::Regex> = std::sync::LazyLock::new(|| regex_lite::Regex::new(&format!(r"{}*명$", js::WS)).unwrap());
static RE3: std::sync::LazyLock<regex_lite::Regex> = std::sync::LazyLock::new(|| regex_lite::Regex::new(r"(\d{1,2}):(\d{2})").unwrap());
static RE4: std::sync::LazyLock<regex_lite::Regex> = std::sync::LazyLock::new(|| regex_lite::Regex::new(r"^(\d{4})[-./](\d{1,2})[-./](\d{1,2})").unwrap());
static RE5: std::sync::LazyLock<regex_lite::Regex> = std::sync::LazyLock::new(|| regex_lite::Regex::new(r"^(\d{1,2})[-./](\d{1,2})").unwrap());
static RE6: std::sync::LazyLock<regex_lite::Regex> = std::sync::LazyLock::new(|| regex_lite::Regex::new(&format!(r"^매주{}*", js::WS)).unwrap());
static RE7: std::sync::LazyLock<regex_lite::Regex> = std::sync::LazyLock::new(|| regex_lite::Regex::new(r"^\d{2}:\d{2}$").unwrap());
static RE8: std::sync::LazyLock<regex_lite::Regex> = std::sync::LazyLock::new(|| regex_lite::Regex::new(r"^[—–-]$").unwrap());

pub type Sheets = Vec<(String, Vec<Value>)>;

pub const BOM: &str = "\u{feff}";
pub const XLSX_FILE: &str = "현재출석.xlsx";
pub const BACKUP_PREFIX: &str = "백업 ";
pub const BACKUP_KEEP: usize = 12;
pub const WD_KR: [&str; 7] = ["일", "월", "화", "수", "목", "금", "토"];
pub const ATT_OK: [&str; 3] = ["출석", "결석", "공결"];
pub const SH_CLS: &str = "수업";
pub const SH_MEM: &str = "참여자";
pub const SH_ATT: &str = "출결";
pub const HD_CLS: [&str; 8] = ["수업ID", "수업명", "요일", "시간", "장소", "강사", "담당", "정원"];
pub const HD_MEM: [&str; 4] = ["회원번호", "이름", "수업ID", "수업명"];
pub const HD_ATT: [&str; 7] = ["날짜", "회차", "수업ID", "수업명", "회원번호", "이름", "상태"];
pub const SHEET_COLS: usize = 6;
const SCHEDULE_SCAN_DAYS: i64 = 730;
const SCHEDULE_SPAN_MAX_DAYS: i64 = 400;

pub fn sheet_get<'a>(s: &'a Sheets, name: &str) -> Option<&'a Vec<Value>> {
    s.iter().find(|(n, _)| n == name).map(|(_, r)| r)
}
pub fn sheet_has(s: &Sheets, name: &str) -> bool {
    s.iter().any(|(n, _)| n == name)
}
pub fn sheets_to_value(s: &Sheets) -> Value {
    Value::Array(s.iter().map(|(n, r)| json!([n, r])).collect())
}
pub fn sheets_from_value(v: &Value) -> Option<Sheets> {
    let a = v.as_array()?;
    Some(a.iter().filter_map(|p| Some((p.get(0)?.as_str()?.to_string(), p.get(1)?.as_array()?.clone()))).collect())
}

/// JS `String(v === null || v === undefined ? "" : v)`.
pub fn sv(v: &Value) -> String {
    if js::nullish(v) {
        String::new()
    } else {
        js::to_js_string(v)
    }
}
fn utf16_slice(s: &str, start: usize, end: usize) -> String {
    let u: Vec<u16> = s.encode_utf16().collect();
    let e = end.min(u.len());
    let st = start.min(e);
    String::from_utf16_lossy(&u[st..e])
}
fn first_char(s: &str) -> String {
    utf16_slice(s, 0, 1)
}
fn is_plain_num(s: &str) -> bool {
    // /^\d+(\.\d+)?$/
    let (a, b) = match s.split_once('.') {
        Some((a, b)) => (a, Some(b)),
        None => (s, None),
    };
    !a.is_empty() && a.bytes().all(|c| c.is_ascii_digit()) && b.map(|b| !b.is_empty() && b.bytes().all(|c| c.is_ascii_digit())).unwrap_or(true)
}

/* ── CSV ── */
pub fn csv_cell(v: &Value) -> String {
    let mut t = sv(v);
    if !js::is_num(v) {
        let trimmed = t.trim_start_matches('\'');
        let starts = trimmed.chars().next().map(|c| matches!(c, '=' | '+' | '-' | '@' | '\t' | '\r')).unwrap_or(false);
        let signed_num = {
            let u = t.strip_prefix(['+', '-']).unwrap_or(&t);
            is_plain_num(u)
        };
        if starts && !signed_num {
            t = format!("'{}", t);
        }
    }
    if t.contains(['"', ',', '\n', '\r']) {
        format!("\"{}\"", t.replace('"', "\"\""))
    } else {
        t
    }
}
pub fn to_csv(header: &[&str], rows: &[Vec<Value>]) -> String {
    let mut lines = vec![header.iter().map(|h| csv_cell(&json!(h))).collect::<Vec<_>>().join(",")];
    for r in rows {
        lines.push(r.iter().map(csv_cell).collect::<Vec<_>>().join(","));
    }
    format!("{}{}\r\n", BOM, lines.join("\r\n"))
}

pub fn to_csv_v(header: &Value, rows: &[Value]) -> String {
    let line = |r: &Value| r.as_array().map(|a| a.iter().map(csv_cell).collect::<Vec<_>>().join(",")).unwrap_or_default();
    let mut lines = vec![line(header)];
    for r in rows {
        lines.push(line(r));
    }
    format!("{}{}\r\n", BOM, lines.join("\r\n"))
}
/// csvUnguard — 이 앱이 낸 CSV(머리글이 HD 와 같다)에서만 csvCell 의 접두 ' 를 벗긴다.
/// JS: t.replace(/(^|,)(?:"'(?='*[=+\-@\t\r])|'(?='*[=+\-@\t]))/gm, …)
pub fn csv_unguard(t: &str) -> String {
    let body = t.strip_prefix('\u{feff}').unwrap_or(t);
    let first = body.split('\n').next().unwrap_or("");
    let head = first.strip_suffix('\r').unwrap_or(first);
    let ok = [&HD_CLS[..], &HD_MEM[..], &HD_ATT[..]].iter().any(|h| h.join(",") == head);
    if !ok {
        return t.to_string();
    }
    let c: Vec<char> = t.chars().collect();
    let look = |mut k: usize, with_cr: bool| -> bool {
        while k < c.len() && c[k] == '\'' {
            k += 1;
        }
        k < c.len() && (matches!(c[k], '=' | '+' | '-' | '@' | '\t') || (with_cr && c[k] == '\r'))
    };
    let is_lt = |ch: char| matches!(ch, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    let mut out = String::with_capacity(t.len());
    let mut i = 0;
    while i < c.len() {
        let line_start = i == 0 || is_lt(c[i - 1]);
        let mut matched = false;
        for (sep_len, allowed) in [(0usize, line_start), (1usize, c[i] == ',')] {
            if !allowed {
                continue;
            }
            let j = i + sep_len;
            if j + 1 < c.len() && c[j] == '"' && c[j + 1] == '\'' && look(j + 2, true) {
                if sep_len == 1 { out.push(','); }
                out.push('"');
                i = j + 2;
                matched = true;
                break;
            }
            if j < c.len() && c[j] == '\'' && look(j + 1, false) {
                if sep_len == 1 { out.push(','); }
                i = j + 1;
                matched = true;
                break;
            }
        }
        if !matched {
            out.push(c[i]);
            i += 1;
        }
    }
    out
}

/* ── zip ── */
fn crc_table() -> [u32; 256] {
    let mut t = [0u32; 256];
    for i in 0..256u32 {
        let mut c = i;
        for _ in 0..8 {
            c = if c & 1 != 0 { 0xEDB88320 ^ (c >> 1) } else { c >> 1 };
        }
        t[i as usize] = c;
    }
    t
}
pub fn crc32(b: &[u8]) -> u32 {
    let t = crc_table();
    let mut c = 0xFFFFFFFFu32;
    for x in b {
        c = t[((c ^ *x as u32) & 0xFF) as usize] ^ (c >> 8);
    }
    c ^ 0xFFFFFFFF
}
/// 무압축 zip — 시각은 로컬 시각(JS getHours 와 같다).
/// JS Date 의 로컬 시각 성분(getFullYear·getMonth()+1·getDate·getHours·getMinutes·getSeconds) — 시간대는 브라우저가 안다.
#[derive(Clone, Copy, Default)]
pub struct Lt {
    pub y: i64,
    pub mo: i64,
    pub d: i64,
    pub h: i64,
    pub mi: i64,
    pub s: i64,
}
impl Lt {
    pub fn from(v: &Value) -> Lt {
        let g = |k: &str| v.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0) as i64;
        Lt { y: g("y"), mo: g("mo"), d: g("d"), h: g("h"), mi: g("mi"), s: g("s") }
    }
}
pub fn zip_store(entries: &[(String, Vec<u8>)], d: Lt) -> Vec<u8> {
    let time = (((d.h << 11) | (d.mi << 5) | (d.s >> 1)) & 0xFFFF) as u16;
    let date = ((((d.y - 1980) << 9) | (d.mo << 5) | d.d) & 0xFFFF) as u16;
    let mut local = vec![];
    let mut central = vec![];
    let mut off: u32 = 0;
    for (name, data) in entries {
        let nbv = js::utf8(name);
        let nb = nbv.as_slice();
        let crc = crc32(data);
        let size = data.len() as u32;
        let mut h = vec![];
        h.extend(0x04034b50u32.to_le_bytes());
        h.extend(20u16.to_le_bytes());
        h.extend(0x0800u16.to_le_bytes());
        h.extend(0u16.to_le_bytes());
        h.extend(time.to_le_bytes());
        h.extend(date.to_le_bytes());
        h.extend(crc.to_le_bytes());
        h.extend(size.to_le_bytes());
        h.extend(size.to_le_bytes());
        h.extend((nb.len() as u16).to_le_bytes());
        h.extend(0u16.to_le_bytes());
        local.extend(h);
        local.extend(nb);
        local.extend(data);
        let mut c = vec![0u8; 46];
        c[0..4].copy_from_slice(&0x02014b50u32.to_le_bytes());
        c[4..6].copy_from_slice(&20u16.to_le_bytes());
        c[6..8].copy_from_slice(&20u16.to_le_bytes());
        c[8..10].copy_from_slice(&0x0800u16.to_le_bytes());
        c[12..14].copy_from_slice(&time.to_le_bytes());
        c[14..16].copy_from_slice(&date.to_le_bytes());
        c[16..20].copy_from_slice(&crc.to_le_bytes());
        c[20..24].copy_from_slice(&size.to_le_bytes());
        c[24..28].copy_from_slice(&size.to_le_bytes());
        c[28..30].copy_from_slice(&(nb.len() as u16).to_le_bytes());
        c[42..46].copy_from_slice(&off.to_le_bytes());
        central.extend(c);
        central.extend(nb);
        off += 30 + nb.len() as u32 + size;
    }
    let cd_size = central.len() as u32;
    let mut end = vec![0u8; 22];
    end[0..4].copy_from_slice(&0x06054b50u32.to_le_bytes());
    end[8..10].copy_from_slice(&(entries.len() as u16).to_le_bytes());
    end[10..12].copy_from_slice(&(entries.len() as u16).to_le_bytes());
    end[12..16].copy_from_slice(&cd_size.to_le_bytes());
    end[16..20].copy_from_slice(&off.to_le_bytes());
    let mut out = local;
    out.extend(central);
    out.extend(end);
    out
}

/* ── xlsx 쓰기 ── */
const XML_HEAD: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#;
pub fn xesc(v: &str) -> String {
    let mut o = String::with_capacity(v.len());
    for c in v.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '"' => o.push_str("&quot;"),
            '\'' => o.push_str("&apos;"),
            '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffe}' | '\u{ffff}' => {}
            c if js::is_lone_marker(c) => {}
            c => o.push(c),
        }
    }
    o
}
pub fn col_name(i: usize) -> String {
    let mut s = String::new();
    let mut n = i as i64 + 1;
    while n > 0 {
        let m = (n - 1) % 26;
        s.insert(0, (65 + m as u8) as char);
        n = (n - m - 1) / 26;
    }
    s
}
/// JS colIndex 그대로(배정밀도 누적 — 글자가 아닌 입력에서도 같은 값).
pub fn col_index_js(letters: &str) -> f64 {
    let mut n = 0f64;
    for c in js::to_u16(letters) {
        n = n * 26.0 + (c as f64 - 64.0);
    }
    n - 1.0
}
pub fn col_index(letters: &str) -> i64 {
    let mut n: i64 = 0;
    for c in letters.encode_utf16() {
        n = n * 26 + (c as i64 - 64);
    }
    n - 1
}
pub fn safe_sheet_name(name: &str, used: &mut HashSet<String>) -> String {
    let base0 = if name.is_empty() { "시트".to_string() } else { name.to_string() };
    let rep: String = base0.chars().map(|c| if matches!(c, ':' | '\\' | '/' | '?' | '*' | '[' | ']') { '-' } else { c }).collect();
    let mut s = utf16_slice(&rep, 0, 31).jt().to_string();
    if s.is_empty() {
        s = "시트".into();
    }
    let base = s.clone();
    let mut n = 1;
    while used.contains(&s) {
        n += 1;
        let tail = format!("({})", n);
        s = format!("{}{}", utf16_slice(&base, 0, 31 - tail.len()), tail);
    }
    used.insert(s.clone());
    s
}
pub fn sheet_xml(rows: &[Value]) -> String {
    let mut body = String::new();
    for (r, row) in rows.iter().enumerate() {
        let Value::Array(cells) = row else { continue };
        let mut cs = String::new();
        for (ci, val) in cells.iter().enumerate() {
            let rf = format!("{}{}", col_name(ci), r + 1);
            match val {
                Value::Null => {}
                Value::String(s) if s.is_empty() => {}
                v if js::special_num(v).is_some() => cs.push_str(&format!("<c r=\"{}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">{}</t></is></c>", rf, xesc(&sv(v)))),
                Value::Number(n) => {
                    let f = n.as_f64().unwrap_or(f64::NAN);
                    if f.is_finite() {
                        cs.push_str(&format!("<c r=\"{}\"><v>{}</v></c>", rf, js::number_str(n)));
                    } else {
                        cs.push_str(&format!("<c r=\"{}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">{}</t></is></c>", rf, xesc(&js::number_str(n))));
                    }
                }
                other => cs.push_str(&format!("<c r=\"{}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">{}</t></is></c>", rf, xesc(&sv(other)))),
            }
        }
        body.push_str(&format!("<row r=\"{}\">{}</row>", r + 1, cs));
    }
    format!("{}<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>{}</sheetData></worksheet>", XML_HEAD, body)
}
pub fn xlsx_blob(sheets: &Sheets, now: Lt) -> Vec<u8> {
    let mut used = HashSet::new();
    let named: Vec<(String, &Vec<Value>)> = sheets.iter().map(|(n, r)| (safe_sheet_name(n, &mut used), r)).collect();
    let overrides: String = (0..named.len())
        .map(|i| format!("<Override PartName=\"/xl/worksheets/sheet{}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>", i + 1))
        .collect();
    let content_types = format!(
        "{}<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>{}<Override PartName=\"/xl/styles.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml\"/></Types>",
        XML_HEAD, overrides
    );
    let root_rels = format!("{}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>", XML_HEAD);
    let workbook = format!(
        "{}<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets>{}</sheets></workbook>",
        XML_HEAD,
        named.iter().enumerate().map(|(i, (n, _))| format!("<sheet name=\"{}\" sheetId=\"{}\" r:id=\"rId{}\"/>", xesc(n), i + 1, i + 1)).collect::<String>()
    );
    let wb_rels = format!(
        "{}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">{}<Relationship Id=\"rId{}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\" Target=\"styles.xml\"/></Relationships>",
        XML_HEAD,
        (0..named.len()).map(|i| format!("<Relationship Id=\"rId{}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet{}.xml\"/>", i + 1, i + 1)).collect::<String>(),
        named.len() + 1
    );
    let styles = format!("{}<styleSheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><fonts count=\"1\"><font><sz val=\"11\"/><name val=\"맑은 고딕\"/></font></fonts><fills count=\"2\"><fill><patternFill patternType=\"none\"/></fill><fill><patternFill patternType=\"gray125\"/></fill></fills><borders count=\"1\"><border/></borders><cellStyleXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\"/></cellStyleXfs><cellXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\"/></cellXfs><cellStyles count=\"1\"><cellStyle name=\"Normal\" xfId=\"0\" builtinId=\"0\"/></cellStyles></styleSheet>", XML_HEAD);
    let mut files: Vec<(String, Vec<u8>)> = vec![
        ("[Content_Types].xml".into(), js::utf8(&content_types)),
        ("_rels/.rels".into(), js::utf8(&root_rels)),
        ("xl/workbook.xml".into(), js::utf8(&workbook)),
        ("xl/_rels/workbook.xml.rels".into(), js::utf8(&wb_rels)),
        ("xl/styles.xml".into(), js::utf8(&styles)),
    ];
    for (i, (_, rows)) in named.iter().enumerate() {
        files.push((format!("xl/worksheets/sheet{}.xml", i + 1), js::utf8(&sheet_xml(rows))));
    }
    zip_store(&files, now)
}

/* ── 최소 XML ── */
#[derive(Debug)]
pub enum XNode {
    Text(String),
    El(XEl),
}
#[derive(Debug, Default)]
pub struct XEl {
    pub tag: String,
    pub local: String,
    pub attrs: Vec<(String, String)>,
    pub children: Vec<XNode>,
}
impl XEl {
    pub fn by_tag(&self, local: &str) -> Vec<&XEl> {
        let mut out = vec![];
        fn walk<'a>(e: &'a XEl, n: &str, out: &mut Vec<&'a XEl>) {
            for c in &e.children {
                if let XNode::El(x) = c {
                    if n == "*" || x.local == n {
                        out.push(x);
                    }
                    walk(x, n, out);
                }
            }
        }
        walk(self, local, &mut out);
        out
    }
    pub fn attr(&self, n: &str) -> Option<String> {
        if let Some((_, v)) = self.attrs.iter().find(|(k, _)| k == n) {
            return Some(v.clone());
        }
        let local = n.split_once(':').map(|x| x.1).unwrap_or(n);
        self.attrs.iter().find(|(k, _)| k.split_once(':').map(|x| x.1).unwrap_or(k) == local).map(|(_, v)| v.clone())
    }
    pub fn text(&self) -> String {
        let mut s = String::new();
        fn walk(e: &XEl, s: &mut String) {
            for c in &e.children {
                match c {
                    XNode::Text(t) => s.push_str(t),
                    XNode::El(x) => walk(x, s),
                }
            }
        }
        walk(self, &mut s);
        s
    }
}
fn xml_unescape(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        let mut done = false;
        if let Some(j) = after.find(';') {
            let e = &after[..j];
            let rep: Option<String> = match e {
                "lt" => Some("<".into()),
                "gt" => Some(">".into()),
                "amp" => Some("&".into()),
                "quot" => Some("\"".into()),
                "apos" => Some("'".into()),
                _ if e.len() > 1 && e.starts_with("#x") && e[2..].chars().all(|c| c.is_ascii_hexdigit()) && e.len() > 2 => u32::from_str_radix(&e[2..], 16).ok().and_then(char::from_u32).map(|c| c.to_string()),
                _ if e.len() > 1 && e.starts_with('#') && e[1..].chars().all(|c| c.is_ascii_digit()) => e[1..].parse::<u32>().ok().and_then(char::from_u32).map(|c| c.to_string()),
                _ => None,
            };
            if let Some(r) = rep {
                out.push_str(&r);
                rest = &after[j + 1..];
                done = true;
            }
        }
        if !done {
            out.push('&');
            rest = after;
        }
    }
    out.push_str(rest);
    out
}
/// miniXml — JS miniXml(Node 대체 경로)과 같은 관대한 파서.
pub fn mini_xml(text: &str) -> std::result::Result<XEl, String> {
    mini_xml_mode(text, false)
}
/* ── 엄격 모드(W16 통합 결정) — 브라우저 JS 판은 DOMParser(application/xml)로 읽고, 형식이 틀린 XML 은
   parsererror → "엑셀 내부 파일을 읽지 못했습니다" 로 거부한다. Rust 판 xlsxParse 는 DOMParser 를 거치지 않으므로
   같은 경우를 여기서 거부한다: 정의되지 않은 엔티티(&nbsp;)·날것의 &·잘못된 문자 참조, 따옴표 없는/값 없는/중복/띄어쓰기 없는 속성,
   속성값 안의 <, 루트 밖 글자·루트 둘, 본문의 ]]>, XML 에 못 쓰는 제어 문자. ── */
fn xml_char_ok(c: u32) -> bool {
    matches!(c, 0x9 | 0xA | 0xD | 0x20..=0xD7FF | 0xE000..=0xFFFD | 0x10000..=0x10FFFF)
}
fn xml_ws(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r')
}
fn xml_unescape_strict(s: &str) -> std::result::Result<String, String> {
    if !s.contains('&') {
        return Ok(s.to_string());
    }
    let bad = || "xml: 엔티티를 읽지 못함".to_string();
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        let j = after.find(';').ok_or_else(bad)?;
        let e = &after[..j];
        match e {
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "amp" => out.push('&'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            _ => {
                let cp = if let Some(h) = e.strip_prefix("#x") {
                    if h.is_empty() || !h.chars().all(|c| c.is_ascii_hexdigit()) { return Err(bad()); }
                    u32::from_str_radix(h, 16).ok()
                } else if let Some(d) = e.strip_prefix('#') {
                    if d.is_empty() || !d.chars().all(|c| c.is_ascii_digit()) { return Err(bad()); }
                    d.parse::<u32>().ok()
                } else {
                    None
                };
                let c = cp.filter(|c| xml_char_ok(*c)).and_then(char::from_u32).ok_or_else(bad)?;
                out.push(c);
            }
        }
        rest = &after[j + 1..];
    }
    out.push_str(rest);
    Ok(out)
}
fn parse_attrs_strict(s: &str) -> std::result::Result<Vec<(String, String)>, String> {
    let mut out: Vec<(String, String)> = vec![];
    let mut it = s.char_indices().peekable();
    loop {
        let mut had_ws = false;
        while let Some((_, c)) = it.peek() {
            if xml_ws(*c) { had_ws = true; it.next(); } else { break; }
        }
        let Some(&(ns, _)) = it.peek() else { break };
        if !had_ws {
            return Err("xml: 속성 사이에 띄어쓰기 없음".into());
        }
        let mut ne = s.len();
        while let Some(&(k, c)) = it.peek() {
            if xml_ws(c) || c == '=' || c == '"' || c == '\'' || c == '<' || c == '>' { ne = k; break; }
            it.next();
        }
        let name = &s[ns..ne];
        if name.is_empty() {
            return Err("xml: 속성 이름 없음".into());
        }
        while let Some((_, c)) = it.peek() { if xml_ws(*c) { it.next(); } else { break; } }
        if !matches!(it.next(), Some((_, '='))) {
            return Err(format!("xml: 속성 값 없음({})", name));
        }
        while let Some((_, c)) = it.peek() { if xml_ws(*c) { it.next(); } else { break; } }
        let q = match it.next() {
            Some((_, q @ ('"' | '\''))) => q,
            _ => return Err(format!("xml: 속성 값에 따옴표 없음({})", name)),
        };
        let vs = it.peek().map(|x| x.0).unwrap_or(s.len());
        let mut ve = None;
        for (k, c) in it.by_ref() {
            if c == q { ve = Some(k); break; }
        }
        let ve = ve.ok_or_else(|| format!("xml: 속성 값이 닫히지 않음({})", name))?;
        let raw = &s[vs..ve];
        if raw.contains('<') {
            return Err(format!("xml: 속성 값에 < ({})", name));
        }
        let v = xml_unescape_strict(&raw.replace(['\t', '\n'], " "))?;
        if out.iter().any(|(k, _)| k == name) {
            return Err(format!("xml: 속성 중복({})", name));
        }
        out.push((name.to_string(), v));
    }
    Ok(out)
}
pub fn mini_xml_mode(text: &str, strict: bool) -> std::result::Result<XEl, String> {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    if strict && text.chars().any(|c| !xml_char_ok(c as u32)) {
        return Err("xml: 쓸 수 없는 문자".into());
    }
    let unesc = |t: &str| -> std::result::Result<String, String> {
        if strict {
            if t.contains("]]>") { return Err("xml: 본문에 ]]>".into()); }
            xml_unescape_strict(t)
        } else {
            Ok(xml_unescape(t))
        }
    };
    let outside = |stack: &Vec<XEl>, t: &str| -> std::result::Result<(), String> {
        if strict && stack.len() == 1 && !t.chars().all(xml_ws) { Err("xml: 루트 밖 글자".into()) } else { Ok(()) }
    };
    let mut stack: Vec<XEl> = vec![XEl { tag: "#document".into(), local: "#document".into(), ..Default::default() }];
    let n = text.len();
    let mut i = 0;
    let push_node = |stack: &mut Vec<XEl>, node: XNode| stack.last_mut().unwrap().children.push(node);
    while i < n {
        let Some(lt_rel) = text[i..].find('<') else {
            outside(&stack, &text[i..])?;
            if stack.len() > 1 && !text[i..].jt().is_empty() {
                push_node(&mut stack, XNode::Text(unesc(&text[i..])?));
            }
            break;
        };
        let lt = i + lt_rel;
        outside(&stack, &text[i..lt])?;
        if lt > i && stack.len() > 1 {
            push_node(&mut stack, XNode::Text(unesc(&text[i..lt])?));
        }
        let rest = &text[lt..];
        if rest.starts_with("<!--") {
            let ce = text[lt + 4..].find("-->").ok_or("xml: 주석이 닫히지 않음")?;
            i = lt + 4 + ce + 3;
            continue;
        }
        if rest.starts_with("<![CDATA[") {
            let de = text[lt + 9..].find("]]>").ok_or("xml: CDATA 가 닫히지 않음")?;
            push_node(&mut stack, XNode::Text(text[lt + 9..lt + 9 + de].to_string()));
            i = lt + 9 + de + 3;
            continue;
        }
        if rest.starts_with("<?") {
            let pe = text[lt + 2..].find("?>").ok_or("xml: 선언이 닫히지 않음")?;
            i = lt + 2 + pe + 2;
            continue;
        }
        if rest.starts_with("<!") {
            let be = text[lt + 2..].find('>').ok_or("xml: DOCTYPE 이 닫히지 않음")?;
            i = lt + 2 + be + 1;
            continue;
        }
        // 엄격 모드는 따옴표 안의 > 를 태그 끝으로 보지 않는다(DOMParser 와 같게 — <c s="a>b"> 는 바른 XML).
        let gt_rel = if strict {
            let mut q: Option<char> = None;
            text[lt + 1..].char_indices().find(|&(_, c)| match q {
                Some(qc) => { if c == qc { q = None; } false }
                None => { if c == '"' || c == '\'' { q = Some(c); } c == '>' }
            }).map(|x| x.0)
        } else {
            text[lt + 1..].find('>')
        };
        let gt = lt + 1 + gt_rel.ok_or("xml: 태그가 닫히지 않음")?;
        let mut tag = &text[lt + 1..gt];
        if let Some(close) = tag.strip_prefix('/') {
            let close = close.jt();
            if stack.len() <= 1 || stack.last().unwrap().tag != close {
                return Err(format!("xml: 닫는 태그가 맞지 않음({})", close));
            }
            let el = stack.pop().unwrap();
            push_node(&mut stack, XNode::El(el));
            i = gt + 1;
            continue;
        }
        let self_close = tag.ends_with('/');
        if self_close {
            tag = &tag[..tag.len() - 1];
        }
        let name_end = tag.find(|c: char| c.is_whitespace() || c == '/' || c == '>').unwrap_or(tag.len());
        let name = &tag[..name_end];
        if name.is_empty() {
            return Err("xml: 태그 이름을 읽지 못함".into());
        }
        if strict && stack.len() == 1 && stack[0].children.iter().any(|c| matches!(c, XNode::El(_))) {
            return Err("xml: 루트 요소가 둘 이상".into());
        }
        let attrs = if strict { parse_attrs_strict(&tag[name_end..])? } else { parse_attrs(&tag[name_end..]) };
        // localName = name.slice(name.indexOf(":")+1) — 첫 콜론 뒤
        let el = XEl { tag: name.to_string(), local: name.split_once(':').map(|x| x.1).unwrap_or(name).to_string(), attrs, children: vec![] };
        if self_close {
            push_node(&mut stack, XNode::El(el));
        } else {
            stack.push(el);
        }
        i = gt + 1;
    }
    if stack.len() > 1 {
        return Err(format!("xml: 요소가 닫히지 않음({})", stack.last().unwrap().tag));
    }
    let doc = stack.pop().unwrap();
    if !doc.children.iter().any(|c| matches!(c, XNode::El(_))) {
        return Err("xml: 루트 요소 없음".into());
    }
    Ok(doc)
}
fn parse_attrs(s: &str) -> Vec<(String, String)> {
    // /([^\s=\/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
    let re = &*RE0;
    let mut out: Vec<(String, String)> = vec![];
    for c in re.captures_iter(s) {
        let v = c.get(2).or_else(|| c.get(3)).map(|m| m.as_str()).unwrap_or("");
        let v = xml_unescape(&v.replace(['\t', '\n'], " "));
        let k = c[1].to_string();
        if let Some(e) = out.iter_mut().find(|(kk, _)| *kk == k) {
            e.1 = v;
        } else {
            out.push((k, v));
        }
    }
    out
}

/* ── xlsx 읽기 ── */
pub const XL_INFLATE_MSG: &str = "이 브라우저는 엑셀에서 저장한 파일(압축)을 풀지 못합니다. PC 에서는 최신 Chrome·Edge(또는 Firefox 113 이상), 아이폰·아이패드는 iOS 16.4 이상의 Safari, 안드로이드는 최신 Chrome 에서 올려 주십시오.";
/// zipRead — (이름, method, raw 시작, raw 끝) 목록. 같은 이름은 뒤의 것이 앞 자리를 덮는다(JS Map.set).
pub fn zip_read(u8s: &[u8]) -> std::result::Result<Vec<(String, u16, usize, usize)>, String> {
    let len = u8s.len();
    let u16at = |i: usize| -> std::result::Result<u16, String> { u8s.get(i..i + 2).map(|b| u16::from_le_bytes([b[0], b[1]])).ok_or_else(|| "Offset is outside the bounds of the DataView".to_string()) };
    let u32at = |i: usize| -> std::result::Result<u32, String> { u8s.get(i..i + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])).ok_or_else(|| "Offset is outside the bounds of the DataView".to_string()) };
    let mut eocd: Option<usize> = None;
    if len >= 22 {
        let mut i = (len - 22) as i64;
        while i >= 0 && i > len as i64 - 22 - 65536 {
            if u32at(i as usize)? == 0x06054b50 {
                eocd = Some(i as usize);
                break;
            }
            i -= 1;
        }
    }
    let Some(eocd) = eocd else { return Err("엑셀 파일이 아니거나 손상되었습니다.".into()) };
    let count = u16at(eocd + 10)?;
    let mut p = u32at(eocd + 16)? as usize;
    let mut out: Vec<(String, u16, usize, usize)> = vec![];
    for _ in 0..count {
        if p + 46 > len || u32at(p)? != 0x02014b50 {
            break;
        }
        let method = u16at(p + 10)?;
        let csize = u32at(p + 20)? as usize;
        let nlen = u16at(p + 28)? as usize;
        let elen = u16at(p + 30)? as usize;
        let clen = u16at(p + 32)? as usize;
        let lho = u32at(p + 42)? as usize;
        let ne = (p + 46 + nlen).min(len);
        let name = String::from_utf8_lossy(&u8s[(p + 46).min(ne)..ne]).into_owned();
        let lnlen = u16at(lho + 26)? as usize;
        let lelen = u16at(lho + 28)? as usize;
        let start = (lho + 30 + lnlen + lelen).min(len);
        let end = (start + csize).min(len);
        if let Some(e) = out.iter_mut().find(|e| e.0 == name) {
            *e = (name, method, start, end);
        } else {
            out.push((name, method, start, end));
        }
        p += 46 + nlen + elen + clen;
    }
    Ok(out)
}
/// zipText — None = 항목 없음. can_inflate=false 면 압축 항목에서 JS 와 같은 안내로 멈춘다.
pub fn zip_text(method: u16, raw: &[u8], can_inflate: bool) -> std::result::Result<String, String> {
    if method == 0 {
        return Ok(String::from_utf8_lossy(raw).into_owned());
    }
    if method != 8 {
        return Err("이 엑셀 파일의 압축 방식을 읽지 못합니다.".into());
    }
    if !can_inflate {
        return Err(XL_INFLATE_MSG.into());
    }
    let b = miniz_oxide::inflate::decompress_to_vec(raw).map_err(|_| "엑셀 내부 파일의 압축을 풀지 못했습니다.".to_string())?;
    Ok(String::from_utf8_lossy(&b).into_owned())
}
/// strict = 브라우저(DOMParser 있음)에서 JS 판과 같게 형식 오류를 거부한다. Node(대체 miniXml)에서는 false.
pub fn xlsx_parse(buf: &[u8], can_inflate: bool) -> std::result::Result<Sheets, String> {
    xlsx_parse_mode(buf, can_inflate, true)
}
pub fn xlsx_parse_mode(buf: &[u8], can_inflate: bool, strict: bool) -> std::result::Result<Sheets, String> {
    let entries = zip_read(buf)?;
    let text_of = |path: &str| -> std::result::Result<Option<String>, String> {
        let Some(e) = entries.iter().find(|e| e.0 == path) else { return Ok(None) };
        let t = zip_text(e.1, &buf[e.2..e.3], can_inflate)?;
        Ok(if t.is_empty() { None } else { Some(t) })
    };
    let xml = |path: &str| -> std::result::Result<Option<XEl>, String> {
        match text_of(path)? {
            None => Ok(None),
            Some(t) => mini_xml_mode(&t, strict).map(Some).map_err(|_| format!("엑셀 내부 파일을 읽지 못했습니다({}).", path)),
        }
    };
    let wb = xml("xl/workbook.xml")?.ok_or("엑셀 통합문서가 아닙니다.")?;
    let rels = xml("xl/_rels/workbook.xml.rels")?;
    let mut rel_map: HashMap<String, String> = HashMap::new();
    if let Some(r) = &rels {
        for x in r.by_tag("Relationship") {
            rel_map.insert(x.attr("Id").unwrap_or_default(), x.attr("Target").unwrap_or_default());
        }
    }
    let mut sst: Vec<String> = vec![];
    if let Some(ss) = xml("xl/sharedStrings.xml")? {
        for si in ss.by_tag("si") {
            sst.push(si.by_tag("t").iter().map(|x| x.text()).collect());
        }
    }
    let mut out: Sheets = vec![];
    for sh in wb.by_tag("sheet") {
        let name = sh.attr("name").unwrap_or_default();
        let target = sh.attr("r:id").and_then(|id| rel_map.get(&id).cloned()).unwrap_or_default();
        if target.is_empty() {
            continue;
        }
        let path = match target.strip_prefix('/') {
            Some(t) => t.to_string(),
            None => format!("xl/{}", target.strip_prefix("./").unwrap_or(&target)),
        };
        if let Some(doc) = xml(&path)? {
            let rows = xlsx_rows(&doc, &sst);
            if let Some(e) = out.iter_mut().find(|(n, _)| *n == name) {
                e.1 = rows;
            } else {
                out.push((name, rows));
            }
        }
    }
    Ok(out)
}
fn is_num_text(s: &str) -> bool {
    (*RE1).is_match(s)
}
fn xlsx_rows(doc: &XEl, sst: &[String]) -> Vec<Value> {
    let mut rows: Vec<Value> = vec![];
    for row in doc.by_tag("row") {
        let mut arr: Vec<Value> = vec![];
        let mut cursor: i64 = -1;
        for c in row.by_tag("c") {
            let rf = c.attr("r").unwrap_or_default();
            let letters: String = rf.chars().take_while(|ch| ch.is_ascii_uppercase()).collect();
            let col = if !letters.is_empty() { col_index(&letters) } else { cursor + 1 };
            cursor = col;
            let ty = c.attr("t");
            let val: Value = match ty.as_deref() {
                Some("s") => {
                    let v = c.by_tag("v").first().map(|x| x.text()).unwrap_or_else(|| "0".into());
                    let idx = js_parse_int(&v);
                    idx.and_then(|i| if i >= 0 { sst.get(i as usize) } else { None }).cloned().map(Value::String).unwrap_or(json!(""))
                }
                Some("inlineStr") => json!(c.by_tag("is").first().map(|is| is.by_tag("t").iter().map(|x| x.text()).collect::<String>()).unwrap_or_default()),
                _ => {
                    let v = c.by_tag("v").first().map(|x| x.text()).unwrap_or_default();
                    if (ty.is_none() || ty.as_deref() == Some("n")) && is_num_text(&v) {
                        let f: f64 = v.parse().unwrap_or(f64::NAN);
                        if f.is_finite() {
                            js::num(f)
                        } else {
                            json!(v)
                        }
                    } else {
                        json!(v)
                    }
                }
            };
            if col >= 0 {
                let ci = col as usize;
                if arr.len() <= ci {
                    arr.resize(ci + 1, Value::Null);
                }
                arr[ci] = val;
            }
        }
        let r = row.attr("r").and_then(|s| js_parse_int(&s)).unwrap_or(0);
        if r > 0 {
            let ri = (r - 1) as usize;
            if rows.len() <= ri {
                rows.resize(ri + 1, Value::Null);
            }
            rows[ri] = Value::Array(arr);
        } else {
            rows.push(Value::Array(arr));
        }
    }
    rows
}
/// JS parseInt(s, 10).
pub fn js_parse_int(s: &str) -> Option<i64> {
    let t = s.trim_start();
    let (neg, body) = match t.strip_prefix('-') {
        Some(b) => (true, b),
        None => (false, t.strip_prefix('+').unwrap_or(t)),
    };
    let d: String = body.chars().take_while(|c| c.is_ascii_digit()).collect();
    if d.is_empty() {
        return None;
    }
    let n: i64 = d.parse().ok()?;
    Some(if neg { -n } else { n })
}

/// sheetObjs — 머리글 이름으로 객체 배열.
pub fn sheet_objs(rows: Option<&Vec<Value>>, headers: &[&str]) -> Vec<Map<String, Value>> {
    let Some(rows) = rows else { return vec![] };
    if rows.len() < 2 {
        return vec![];
    }
    let head: Vec<String> = rows[0].as_array().map(|a| a.iter().map(|x| sv(x).jt().to_string()).collect()).unwrap_or_default();
    let idx: Vec<Option<usize>> = headers.iter().map(|h| head.iter().position(|x| x == h)).collect();
    let mut out = vec![];
    for (i, r) in rows.iter().enumerate().skip(1) {
        let Value::Array(cells) = r else { continue };
        let mut o = Map::new();
        o.insert("_row".into(), json!(i + 1));
        for (h, ix) in headers.iter().zip(&idx) {
            let v = match ix {
                Some(k) => sv(cells.get(*k).unwrap_or(&Value::Null)).jt().to_string(),
                None => String::new(),
            };
            o.insert(h.to_string(), json!(v));
        }
        if headers.iter().any(|h| o[*h].as_str() != Some("")) {
            out.push(o);
        }
    }
    out
}
fn os(o: &Map<String, Value>, k: &str) -> String {
    o.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string()
}

/* ── 세 표 ── */
fn weekday_of(iso: &str) -> usize {
    chrono::NaiveDate::parse_from_str(iso, "%Y-%m-%d").map(|d| d.weekday().num_days_from_sunday() as usize).unwrap_or(0)
}
pub struct FsRows {
    pub classes: Vec<Vec<Value>>,
    pub members: Vec<Vec<Value>>,
    pub att: Vec<Vec<Value>>,
}
fn arr<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v.get(k).and_then(|x| x.as_array()).map(|a| a.as_slice()).unwrap_or(&[])
}
fn or_empty(v: &Value) -> Value {
    if js::truthy(v) {
        v.clone()
    } else {
        json!("")
    }
}
pub fn fs_rows(classes: &[Value]) -> FsRows {
    let mut out = FsRows { classes: vec![], members: vec![], att: vec![] };
    for c in classes {
        let cap = if c.get("cap").map(|v| v.is_null()).unwrap_or(true) { json!("") } else { c["cap"].clone() };
        out.classes.push(vec![c["id"].clone(), c["name"].clone(), c["day"].clone(), c["time"].clone(), or_empty(&c["place"]), or_empty(&c["tch"]), or_empty(&c["mgr"]), cap]);
    }
    for c in classes {
        for r in arr(c, "rows") {
            out.members.push(vec![or_empty(&r["memberNo"]), r["name"].clone(), c["id"].clone(), c["name"].clone()]);
        }
    }
    for c in classes {
        let iso: Vec<String> = arr(c, "_iso").iter().map(sv).collect();
        let lab: Vec<Value> = arr(c, "dates")
            .iter()
            .enumerate()
            .map(|(j, d)| match iso.get(j).filter(|s| !s.is_empty()) {
                Some(i) => json!(format!("{}({})", i, WD_KR[weekday_of(i)])),
                None => d.clone(),
            })
            .collect();
        for r in arr(c, "rows") {
            let hist = arr(r, "hist");
            for (j, d) in lab.iter().enumerate() {
                out.att.push(vec![d.clone(), json!(j + 1), c["id"].clone(), c["name"].clone(), or_empty(&r["memberNo"]), r["name"].clone(), or_empty(hist.get(j).unwrap_or(&Value::Null))]);
            }
        }
    }
    out
}
/// fsReadme(o) — o 는 JS 객체 그대로(institution·stamp·sheetCols·scopeLabel·pcOriginal). now_ms 는 stamp 기본값용.
pub struct ReadmeOpts {
    pub institution: String,
    pub stamp: String,
    pub sheet_cols: Option<String>,
    pub scope_label: String,
    pub pc_original: bool,
}
impl ReadmeOpts {
    pub fn from(o: &Value, now_ms: f64) -> ReadmeOpts {
        let t = |k: &str| o.get(k).filter(|v| js::truthy(v)).map(sv);
        let stamp = t("stamp").unwrap_or_else(|| {
            let ms = now_ms + 9.0 * 3600.0 * 1000.0;
            let secs = (ms / 1000.0).floor() as i64;
            let days = secs.div_euclid(86400);
            let sod = secs.rem_euclid(86400);
            format!("{} {:02}:{:02} KST", js::iso_of_epoch_days(days), sod / 3600, (sod % 3600) / 60)
        });
        ReadmeOpts { institution: t("institution").unwrap_or_default(), stamp, sheet_cols: t("sheetCols"), scope_label: t("scopeLabel").unwrap_or_default(), pc_original: o.get("pcOriginal").map(js::truthy).unwrap_or(false) }
    }
}
pub fn fs_readme(o: &ReadmeOpts) -> String {
    let pc = o.pc_original;
    let mut lines: Vec<String> = vec![
        "오늘의연결 — 로컬 데이터 폴더".into(),
        if o.institution.is_empty() { String::new() } else { format!("기관: {}", o.institution) },
        format!("마지막 동기화: {}", o.stamp),
        "".into(),
        "파일 설명".into(),
        "  현재출석.xlsx  ★ 고치실 파일입니다. [수업][참여자][출결] 세 시트가 들어 있습니다.".into(),
        "  수업.csv       이 기관의 수업 목록 (읽기 전용 사본)".into(),
        "  참여자.csv     수업별 참여자 명단 (회원번호로 같은 사람을 이어 볼 수 있습니다)".into(),
        "  출결.csv       회차별 출결 기록 (상태가 비어 있으면 아직 체크하지 않은 것입니다)".into(),
        "".into(),
    ];
    if let Some(n) = &o.sheet_cols {
        lines.push("출결 시트는 최근 회차만 담습니다".into());
        lines.push(format!("  · [출결] 시트와 출결.csv 에는 수업당 최근 {}회차만 내려갑니다 — 화면 출석부와 같은 편집 창입니다.", n));
        lines.push("  · 전체 이력은 담당자 PC 프로그램(오늘의연결-동기화)의 출결_실명.csv 에 누적됩니다.".into());
        lines.push("".into());
    } else if !o.scope_label.is_empty() {
        lines.push("출결 시트의 범위".into());
        lines.push(format!("  · [출결] 시트와 출결.csv 에는 {} 의 회차가 들어 있습니다. 원본은 이 PC 프로그램입니다.", o.scope_label));
        lines.push("".into());
    }
    lines.extend([
        "동기화는 양방향입니다".to_string(),
        "  · 현재출석.xlsx 의 [수업][참여자][출결] 시트를 엑셀에서 고치고 저장해 두십시오.".into(),
        format!("  · 화면에서 [동기화]를 누르면 고친 내용을 먼저 읽어 보여 드리고, 확인하신 뒤 {}.", if pc { "PC 원본에 반영합니다" } else { "서버에 올립니다" }),
        format!("  · 그 다음 {}의 최신 내용으로 이 폴더의 파일을 다시 씁니다.", if pc { "PC 원본" } else { "서버" }),
        format!("  · 다시 쓰기 직전의 내용은 같은 파일 안에 '{}09-02 15시30분' 같은 시트로 남습니다", BACKUP_PREFIX),
        format!("    (최근 {}회분). 처음 입력하신 내용이 사라지지 않도록 하기 위한 것입니다.", BACKUP_KEEP),
        "  · 백업 시트는 읽지도 고치지도 않습니다 — 고치실 곳은 언제나 [수업][참여자][출결] 세 시트입니다.".into(),
        "".into(),
        "주의".into(),
        "  · 수업ID·회원번호 열은 지우지 마십시오. 이 열이 있어야 고친 내용을 제자리에 되돌립니다.".into(),
        format!("    (새 수업·새 참여자는 이 열을 비워 두시면 {} 번호를 만들어 드립니다.)", if pc { "PC 프로그램이" } else { "서버가" }),
        format!("  · 수업.csv·참여자.csv·출결.csv 를 고쳐도 {} — 사본입니다.", if pc { "반영되지 않습니다" } else { "서버로 올라가지 않습니다" }),
        "  · 전화번호는 들어 있지 않습니다.".into(),
        "  · 참여자 실명이 들어 있습니다. 기관 밖으로 나가지 않도록 관리해 주십시오.".into(),
        "  · CSV 는 UTF-8(BOM) 입니다. 엑셀에서 두 번 눌러 바로 열립니다.".into(),
    ]);
    lines.into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join("\r\n") + "\r\n"
}
pub fn fs_build_files(classes: &[Value], o: &ReadmeOpts) -> Vec<(String, String)> {
    let t = fs_rows(classes);
    vec![
        ("수업.csv".into(), to_csv(&HD_CLS, &t.classes)),
        ("참여자.csv".into(), to_csv(&HD_MEM, &t.members)),
        ("출결.csv".into(), to_csv(&HD_ATT, &t.att)),
        ("읽어주세요.txt".into(), format!("{}{}", BOM, fs_readme(o))),
    ]
}
fn header_row(h: &[&str]) -> Value {
    Value::Array(h.iter().map(|x| json!(x)).collect())
}
pub fn fs_current_sheets(classes: &[Value]) -> Sheets {
    let t = fs_rows(classes);
    let mk = |h: &[&str], rows: Vec<Vec<Value>>| -> Vec<Value> {
        let mut v = vec![header_row(h)];
        v.extend(rows.into_iter().map(Value::Array));
        v
    };
    vec![(SH_CLS.into(), mk(&HD_CLS, t.classes)), (SH_MEM.into(), mk(&HD_MEM, t.members)), (SH_ATT.into(), mk(&HD_ATT, t.att))]
}
pub fn fs_backup_name(d: Lt) -> String {
    format!("{}{:02}-{:02} {:02}시{:02}분", BACKUP_PREFIX, d.mo, d.d, d.h, d.mi)
}
pub fn fs_backup_name_unique(at: Lt, used: &HashSet<String>) -> String {
    let base = fs_backup_name(at);
    let mut s = base.clone();
    let mut n = 1;
    while used.contains(&s) {
        n += 1;
        let tail = format!("({})", n);
        s = format!("{}{}", utf16_slice(&base, 0, 31 - tail.len()), tail);
    }
    s
}
/// locale: JS `at.toLocaleString("ko-KR")`(로캘 문자열은 브라우저 Intl 이 만든다).
pub fn fs_backup_sheet(prev: &Sheets, locale: &str, name: &str) -> (String, Vec<Value>) {
    let mut rows: Vec<Value> = vec![json!(["백업 시점", locale]), json!([])];
    for (label, sh, hd) in [("[수업]", SH_CLS, &HD_CLS[..]), ("[참여자]", SH_MEM, &HD_MEM[..]), ("[출결]", SH_ATT, &HD_ATT[..])] {
        rows.push(json!([label]));
        match sheet_get(prev, sh) {
            Some(got) if !got.is_empty() => {
                for r in got {
                    if !r.is_null() {
                        rows.push(r.clone()); // forEach 는 구멍을 건너뛴다
                    }
                }
            }
            _ => {
                rows.push(header_row(hd));
                rows.push(json!(["(내용 없음)"]));
            }
        }
        rows.push(json!([]));
    }
    (name.to_string(), rows)
}
pub fn fs_workbook_sheets(current: Sheets, old: Option<&Sheets>, at: Lt, locale: &str) -> (Sheets, Option<String>) {
    let mut sheets = current;
    let mut backup_name = None;
    if let Some(old) = old.filter(|o| !o.is_empty()) {
        let olds: Vec<String> = old.iter().map(|(n, _)| n.clone()).filter(|n| n.starts_with(BACKUP_PREFIX)).collect();
        let used: HashSet<String> = old.iter().map(|(n, _)| n.clone()).chain(sheets.iter().map(|(n, _)| n.clone())).collect();
        let name = fs_backup_name_unique(at, &used);
        sheets.push(fs_backup_sheet(old, locale, &name));
        for n in olds.into_iter().take(BACKUP_KEEP - 1) {
            let rows = sheet_get(old, &n).cloned().unwrap_or_default();
            sheets.push((n, rows));
        }
        backup_name = Some(name);
    }
    (sheets, backup_name)
}

/* ── 되읽기 보조 ── */
pub fn fs_num(v: &Value) -> Option<i64> {
    let mut s = sv(v).jt().replace(',', "");
    if let Some(i) = (*RE2).find(&s).map(|m| m.start()) {
        s.truncate(i);
    }
    if !is_plain_num(&s) {
        return None;
    }
    let x: f64 = s.parse().ok()?;
    if x.fract() == 0.0 && x.is_finite() {
        Some(x as i64)
    } else {
        None
    }
}
pub fn fs_time_from_sheet(v: &Value) -> Option<String> {
    let s = sv(v).jt().to_string();
    if s.is_empty() {
        return Some(String::new());
    }
    if is_plain_num(&s) {
        let x: f64 = s.parse().unwrap_or(f64::NAN);
        if !(x >= 0.0 && x < 1.0) {
            return None;
        }
        let mins = ((x * 1440.0).round() as i64) % 1440;
        return Some(format!("{:02}:{:02}", mins / 60, mins % 60));
    }
    Some(s.replace(['~', '〜'], "-"))
}
pub fn fs_time_start(t: &str) -> String {
    let re = &*RE3;
    match re.captures(t) {
        Some(m) => format!("{:0>2}:{}", &m[1], &m[2]),
        None => String::new(),
    }
}
pub fn fs_same(a: &Value, b: &Value) -> bool {
    sv(a).jt() == sv(b).jt()
}
/// (iso, md)
pub fn fs_att_date_key(v: &Value) -> Option<(String, String)> {
    let s = sv(v).jt().to_string();
    if s.is_empty() {
        return None;
    }
    let p2 = |x: &str| format!("{:0>2}", x);
    if let Some(m) = (*RE4).captures(&s) {
        return Some((format!("{}-{}-{}", &m[1], p2(&m[2]), p2(&m[3])), format!("{}-{}", p2(&m[2]), p2(&m[3]))));
    }
    if let Some(m) = (*RE5).captures(&s) {
        return Some((String::new(), format!("{}-{}", p2(&m[1]), p2(&m[2]))));
    }
    if is_plain_num(&s) {
        let n = s.parse::<f64>().unwrap_or(0.0).floor() as i64;
        if n > 20000 && n < 80000 {
            let d = chrono::NaiveDate::from_ymd_opt(1899, 12, 30).unwrap() + chrono::Duration::days(n);
            return Some((format!("{}-{:02}-{:02}", d.year(), d.month(), d.day()), format!("{:02}-{:02}", d.month(), d.day())));
        }
    }
    None
}
pub fn fs_plan_total(p: &Value) -> usize {
    ["clsNew", "clsUpd", "memAdd", "memRen", "memDel", "att"].iter().map(|k| arr(p, k).len()).sum()
}

/// fsPlanFromWorkbook(sheets, classes) — 계획(JSON). sheets 는 넣지 않는다(호출부가 붙인다).
pub fn fs_plan_from_workbook(sheets: Option<&Sheets>, classes: &[Value]) -> Value {
    let mut bad: Vec<Value> = vec![];
    let mut cls_new: Vec<Value> = vec![];
    let mut cls_upd: Vec<Value> = vec![];
    let mut cls_del: Vec<Value> = vec![];
    let mut mem_add: Vec<Value> = vec![];
    let mut mem_ren: Vec<Value> = vec![];
    let mut mem_del: Vec<Value> = vec![];
    let mut att: Vec<Value> = vec![];
    let finish = |bad, cls_new, cls_upd, cls_del, mem_add, mem_ren, mem_del, att| {
        json!({ "bad": bad, "clsNew": cls_new, "clsUpd": cls_upd, "clsDel": cls_del, "memAdd": mem_add, "memRen": mem_ren, "memDel": mem_del, "att": att })
    };
    let Some(sheets) = sheets else { return finish(bad, cls_new, cls_upd, cls_del, mem_add, mem_ren, mem_del, att) };
    if !sheet_has(sheets, SH_CLS) {
        bad.push(json!(format!("통합문서에 [{}] 시트가 없습니다 — 되읽기를 건너뜁니다.", SH_CLS)));
        return finish(bad, cls_new, cls_upd, cls_del, mem_add, mem_ren, mem_del, att);
    }
    let cls_rows = sheet_objs(sheet_get(sheets, SH_CLS), &HD_CLS);
    let mem_rows = sheet_get(sheets, SH_MEM).map(|r| sheet_objs(Some(r), &HD_MEM));
    let att_rows = sheet_get(sheets, SH_ATT).map(|r| sheet_objs(Some(r), &HD_ATT));
    let by_id: HashMap<String, &Value> = classes.iter().map(|c| (sv(&c["id"]), c)).collect();
    let mut in_file: HashSet<String> = HashSet::new();
    let disp = |v: &Value| if js::truthy(v) { sv(v) } else { "—".to_string() };

    for r in &cls_rows {
        let id = os(r, "수업ID");
        let name = os(r, "수업명");
        if !id.is_empty() {
            in_file.insert(id.clone());
        }
        if name.is_empty() {
            continue;
        }
        let row = r["_row"].clone();
        let d0 = os(r, "요일");
        let d1 = d0.jt();
        let d2 = (*RE6).replace(d1, "").jt().to_string();
        let d3 = d2.strip_suffix("요일").unwrap_or(&d2).to_string();
        let day = first_char(&d3);
        if !"월화수목금토일".contains(day.as_str()) {
            bad.push(json!(format!("[{}] {}행 \"{}\" — 요일을 알 수 없습니다", SH_CLS, row, name)));
            continue;
        }
        let Some(cap) = fs_num(&r["정원"]) else {
            bad.push(json!(format!("[{}] {}행 \"{}\" — 정원이 비어 있거나 정수가 아닙니다(\"{}\")", SH_CLS, row, name, os(r, "정원"))));
            continue;
        };
        let Some(mut time) = fs_time_from_sheet(&r["시간"]) else {
            bad.push(json!(format!("[{}] {}행 \"{}\" — 시간 \"{}\" 을 시각으로 읽을 수 없습니다(예: 10:00-11:00)", SH_CLS, row, name, os(r, "시간"))));
            continue;
        };
        let old = if id.is_empty() { None } else { by_id.get(&id).copied() };
        if let Some(o) = old {
            let hhmm = &*RE7;
            if hhmm.is_match(&time) && is_plain_num(os(r, "시간").jt()) && fs_time_start(&sv(&o["time"])) == time {
                time = sv(&o["time"]);
            }
        }
        let rec = json!({ "id": id, "name": name, "day": day, "time": time, "place": r["장소"], "tch": r["강사"], "mgr": r["담당"], "cap": cap, "_row": row });
        let Some(old) = old else {
            cls_new.push(rec);
            continue;
        };
        let mut diffs: Vec<Value> = vec![];
        for (label, f) in [("수업명", "name"), ("요일", "day"), ("시간", "time"), ("장소", "place"), ("강사", "tch"), ("담당", "mgr"), ("정원", "cap")] {
            if !fs_same(&old[f], &rec[f]) {
                diffs.push(json!(format!("{} “{}” → “{}”", label, disp(&old[f]), disp(&rec[f]))));
            }
        }
        if !diffs.is_empty() {
            cls_upd.push(json!({ "id": id, "rec": rec, "diffs": diffs }));
        }
    }
    if cls_rows.is_empty() {
        bad.push(json!(format!("[{}] 시트에 데이터가 없습니다 — 안전을 위해 삭제 후보로 보지 않았습니다.", SH_CLS)));
    } else {
        for c in classes {
            if !in_file.contains(&sv(&c["id"])) {
                cls_del.push(json!({ "id": c["id"], "name": c["name"] }));
            }
        }
    }

    if let Some(mem_rows) = &mem_rows {
        let mut by_cls: Vec<(String, Vec<Value>)> = vec![];
        let mut by_name: Vec<(String, Vec<Value>)> = vec![];
        fn push_to(v: &mut Vec<(String, Vec<Value>)>, k: String, e: Value) {
            if let Some(x) = v.iter_mut().find(|(kk, _)| *kk == k) {
                x.1.push(e);
            } else {
                v.push((k, vec![e]));
            }
        }
        for m in mem_rows {
            if os(m, "이름").is_empty() {
                continue;
            }
            let e = json!({ "memberNo": os(m, "회원번호"), "name": os(m, "이름"), "_row": m["_row"] });
            let cid = os(m, "수업ID");
            if !cid.is_empty() && by_id.contains_key(&cid) {
                push_to(&mut by_cls, cid, e);
            } else {
                push_to(&mut by_name, os(m, "수업명"), e);
            }
        }
        for c in classes {
            let cid = sv(&c["id"]);
            let Some((_, list)) = by_cls.iter().find(|(k, _)| *k == cid) else { continue };
            let crows = arr(c, "rows");
            let mut old_by_no: Vec<(String, &Value)> = vec![];
            for r in crows {
                let no = sv(&r["memberNo"]);
                if !no.is_empty() {
                    if let Some(x) = old_by_no.iter_mut().find(|(k, _)| *k == no) {
                        x.1 = r;
                    } else {
                        old_by_no.push((no, r));
                    }
                }
            }
            let old_no_number: HashSet<String> = crows.iter().filter(|r| sv(&r["memberNo"]).is_empty()).map(|r| sv(&r["name"])).collect();
            let mut seen: HashSet<String> = HashSet::new();
            for m in list {
                let no = sv(&m["memberNo"]);
                let nm = sv(&m["name"]);
                if no.is_empty() {
                    if old_no_number.contains(&nm) {
                        continue;
                    }
                    mem_add.push(json!({ "classId": c["id"], "className": c["name"], "memberNo": "", "name": nm }));
                    continue;
                }
                let Some((_, old)) = old_by_no.iter().find(|(k, _)| *k == no) else {
                    mem_add.push(json!({ "classId": c["id"], "className": c["name"], "memberNo": no, "name": nm }));
                    continue;
                };
                seen.insert(no.clone());
                if !fs_same(&old["name"], &m["name"]) {
                    mem_ren.push(json!({ "classId": c["id"], "className": c["name"], "memberNo": no, "from": old["name"], "to": nm }));
                }
            }
            for (no, r) in &old_by_no {
                if !seen.contains(no) {
                    mem_del.push(json!({ "classId": c["id"], "className": c["name"], "memberNo": no, "name": r["name"] }));
                }
            }
        }
        let names: Vec<Value> = cls_new.iter().map(|n| n["name"].clone()).collect();
        for n in cls_new.iter_mut() {
            let same = names.iter().filter(|x| fs_same(x, &n["name"])).count();
            let key = sv(&n["name"]);
            let Some((_, list)) = by_name.iter().find(|(k, _)| *k == key) else { continue };
            if list.is_empty() {
                continue;
            }
            if same > 1 {
                bad.push(json!(format!("[{}] \"{}\" — 같은 이름의 새 수업이 여럿이라 명단을 잇지 못했습니다", SH_MEM, key)));
                continue;
            }
            n["_members"] = Value::Array(list.clone());
        }
    }

    if let Some(att_rows) = &att_rows {
        for a in att_rows {
            let st = os(a, "상태").jt().to_string();
            if st.is_empty() {
                continue;
            }
            if !ATT_OK.contains(&st.as_str()) {
                bad.push(json!(format!("[{}] {}행 — 상태 \"{}\" 는 {} 중 하나여야 합니다", SH_ATT, a["_row"], st, ATT_OK.join("/"))));
                continue;
            }
            let Some(c) = by_id.get(&os(a, "수업ID")).copied() else { continue };
            let cols: Vec<String> = arr(c, "_iso").iter().map(sv).collect();
            let key = fs_att_date_key(&a["날짜"]);
            let idx: Option<usize> = match &key {
                None => None,
                Some((iso, md)) if !iso.is_empty() => cols.iter().position(|x| x == iso),
                Some((_, md)) => cols.iter().position(|x| utf16_slice(x, 5, usize::MAX) == *md),
            };
            let cname = sv(&c["name"]);
            let crows = arr(c, "rows");
            let Some(idx) = idx else {
                let raw = os(a, "날짜").jt().to_string();
                if (*RE8).is_match(&raw) {
                    let rr = crows.iter().find(|r| js::truthy(&r["memberNo"]) && fs_same(&r["memberNo"], &a["회원번호"]));
                    let j = js_parse_int(&os(a, "회차")).map(|x| x - 1);
                    if let (Some(rr), Some(j)) = (rr, j) {
                        if j >= 0 {
                            let ju = j as usize;
                            let col_empty = cols.get(ju).map(|s| s.is_empty()).unwrap_or(true);
                            let h = arr(rr, "hist").get(ju).map(or_empty).map(|v| sv(&v)).unwrap_or_default();
                            if col_empty && h == st {
                                continue;
                            }
                        }
                    }
                    bad.push(json!(format!("[{}] {}행 \"{} · {}\" — 날짜가 없는 칸(\"—\", 학기 밖·방학 회차)이라 상태 \"{}\" 를 저장하지 않고 건너뜁니다", SH_ATT, a["_row"], cname, os(a, "이름"), st)));
                    continue;
                }
                let first = cols.first().cloned().unwrap_or_else(|| "undefined".into());
                let last = cols.last().cloned().unwrap_or_else(|| "undefined".into());
                bad.push(json!(format!(
                    "[{}] {}행 \"{} · {}\" — 날짜 {} 는 이 수업 출석부의 열({}~{})에 없습니다 — 회차 번호로 추측하지 않고 건너뜁니다",
                    SH_ATT,
                    a["_row"],
                    cname,
                    os(a, "이름"),
                    if raw.is_empty() { "(빈칸)".to_string() } else { format!("\"{}\"", raw) },
                    first,
                    last
                )));
                continue;
            };
            let round = idx + 1;
            let Some(row) = crows.iter().find(|r| js::truthy(&r["memberNo"]) && fs_same(&r["memberNo"], &a["회원번호"])) else { continue };
            let cur = arr(row, "hist").get(round - 1).map(|v| sv(&or_empty(v))).unwrap_or_default();
            if cur != st {
                let date = arr(c, "dates").get(idx).filter(|v| js::truthy(v)).cloned().unwrap_or_else(|| json!(cols[idx]));
                att.push(json!({ "classId": c["id"], "className": c["name"], "round": round, "date": date, "memberNo": row["memberNo"], "name": row["name"], "from": cur, "to": st }));
            }
        }
    }
    finish(bad, cls_new, cls_upd, cls_del, mem_add, mem_ren, mem_del, att)
}

/* ═══ 수업 날짜 계산 ═══ */
pub fn valid_schedule_date(v: &str) -> bool {
    v.len() == 10 && chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d").map(|d| d.format("%Y-%m-%d").to_string() == v).unwrap_or(false)
}
fn days_of(iso: &str) -> i64 {
    chrono::NaiveDate::parse_from_str(iso, "%Y-%m-%d").map(|d| d.num_days_from_ce() as i64).unwrap_or(0)
}
fn iso_of_days(n: i64) -> String {
    chrono::NaiveDate::from_num_days_from_ce_opt(n as i32).map(|d| d.format("%Y-%m-%d").to_string()).unwrap_or_default()
}
pub fn iso_add(iso: &str, days: i64) -> String {
    iso_of_days(days_of(iso) + days)
}
/// cls: {id, day, recurrence, anchorDate|anchor_date}
pub fn scheduled_on(cls: &Value, date: &str) -> bool {
    if !valid_schedule_date(date) {
        return false;
    }
    let kind = cls.get("recurrence").filter(|v| js::truthy(v)).map(sv).unwrap_or_else(|| "weekly".into());
    let anchor = match cls.get("anchorDate") {
        Some(v) if !v.is_null() => v.clone(),
        _ => cls.get("anchor_date").cloned().unwrap_or(Value::Null),
    };
    if kind == "daily" {
        return true;
    }
    if kind == "biweekly" {
        let a = anchor.as_str().unwrap_or("");
        return valid_schedule_date(a) && date >= a && (days_of(date) - days_of(a)) % 14 == 0;
    }
    let wd = WD_KR[weekday_of(date)];
    cls.get("day").and_then(|v| v.as_str()) == Some(wd)
}
fn s_or(v: &Value, d: &str) -> String {
    if js::truthy(v) {
        sv(v)
    } else {
        d.to_string()
    }
}
pub fn normalize_break_list(list: &Value) -> Value {
    Value::Array(list.as_array().map(|a| a.iter().map(|b| json!({ "name": s_or(js::get(b, "name"), ""), "start": s_or(js::get(b, "start"), ""), "end": s_or(js::get(b, "end"), "") })).collect()).unwrap_or_default())
}
pub fn normalize_term_calendar(raw: &Value) -> Value {
    let terms: Vec<Value> = raw
        .get("terms")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .enumerate()
                .map(|(i, t)| {
                    json!({ "id": s_or(js::get(t, "id"), &format!("tm{}", i + 1)), "name": s_or(js::get(t, "name"), &format!("학기 {}", i + 1)),
                        "start": s_or(js::get(t, "start"), ""), "end": s_or(js::get(t, "end"), ""), "breaks": normalize_break_list(js::get(t, "breaks")) })
                })
                .collect()
        })
        .unwrap_or_default();
    let mut co = Map::new();
    if let Some(Value::Object(ov)) = raw.get("classOverrides") {
        for (id, v) in ov {
            if !v.is_object() {
                continue;
            }
            co.insert(id.clone(), json!({ "start": s_or(js::get(v, "start"), ""), "end": s_or(js::get(v, "end"), ""), "breaks": normalize_break_list(js::get(v, "breaks")) }));
        }
    }
    json!({ "terms": terms, "classOverrides": co })
}
fn in_break(win: &Value, d: &str) -> bool {
    arr(win, "breaks").iter().any(|b| {
        let (s, e) = (sv(js::get(b, "start")), sv(js::get(b, "end")));
        valid_schedule_date(&s) && valid_schedule_date(&e) && d >= s.as_str() && d <= e.as_str()
    })
}
pub fn term_allows(cls: &Value, d: &str, cal: &Value) -> bool {
    let id = cls.get("id").filter(|v| js::truthy(v)).map(sv);
    let own = id.and_then(|id| cal.get("classOverrides").and_then(|o| o.get(&id)).filter(|v| js::truthy(v)));
    if let Some(own) = own {
        let (s, e) = (sv(js::get(own, "start")), sv(js::get(own, "end")));
        if valid_schedule_date(&s) && d < s.as_str() {
            return false;
        }
        if valid_schedule_date(&e) && d > e.as_str() {
            return false;
        }
        return !in_break(own, d);
    }
    let terms = arr(cal, "terms");
    if terms.is_empty() {
        return true;
    }
    let t = terms.iter().find(|t| {
        let (s, e) = (sv(js::get(t, "start")), sv(js::get(t, "end")));
        valid_schedule_date(&s) && valid_schedule_date(&e) && d >= s.as_str() && d <= e.as_str()
    });
    match t {
        Some(t) => !in_break(t, d),
        None => false,
    }
}
pub fn scheduled_on_in_term(cls: &Value, d: &str, cal: &Value) -> bool {
    scheduled_on(cls, d) && term_allows(cls, d, cal)
}
pub fn empty_cal() -> Value {
    json!({ "terms": [], "classOverrides": {} })
}
pub fn recent_schedule_dates(cls: &Value, today: &str, count: usize, cal: &Value) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let mut at = days_of(today);
    let mut n = 0;
    while n < SCHEDULE_SCAN_DAYS && out.len() < count {
        let d = iso_of_days(at);
        if scheduled_on_in_term(cls, &d, cal) {
            out.insert(0, d);
        }
        n += 1;
        at -= 1;
    }
    let mut pad = vec![String::new(); count.saturating_sub(out.len())];
    pad.extend(out);
    pad
}
pub fn schedule_dates_between(cls: &Value, from: &str, to: &str, cal: &Value) -> Vec<String> {
    if !valid_schedule_date(from) || !valid_schedule_date(to) || from > to {
        return vec![];
    }
    let end = days_of(to);
    let mut at = days_of(from);
    let mut out = vec![];
    let mut n = 0;
    while n < SCHEDULE_SPAN_MAX_DAYS && at <= end {
        let d = iso_of_days(at);
        if scheduled_on_in_term(cls, &d, cal) {
            out.push(d);
        }
        n += 1;
        at += 1;
    }
    out
}
pub fn today_kst_iso(now_ms: f64) -> String {
    js::kst_today_ms(now_ms)
}
pub fn class_dates_iso(cls: &Value, today: &str, cal: &Value, count: usize) -> Vec<String> {
    let kind = cls.get("recurrence").filter(|v| js::truthy(v)).map(sv).unwrap_or_else(|| "weekly".into());
    let day = cls.get("day").and_then(|v| v.as_str()).unwrap_or("");
    let mut fixed = cls.clone();
    if kind == "weekly" && !WD_KR.contains(&day) {
        fixed["day"] = json!(WD_KR[weekday_of(today)]);
    }
    recent_schedule_dates(&fixed, today, count, cal)
}

