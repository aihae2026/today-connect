//! csv-parse / csv-stringify (store.mjs 의 옵션) 과 같은 결과를 내는 CSV 읽기·쓰기.
//!  읽기: columns(머리줄 BOM·공백 제거) · skip_empty_lines · trim · bom · record_delimiter ["\r\n","\n"]
//!  쓰기: header · record_delimiter "windows"(\r\n) · quoted_match /[\r\n]/ · 쉼표·따옴표가 있으면 따옴표
use crate::js::{compact, to_str, Obj};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub struct CsvError {
    pub code: &'static str,
    pub message: String,
}
impl std::fmt::Display for CsvError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for CsvError {}

fn trimable(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n' | '\u{000C}' | '\u{000B}')
}

/// 레코드(필드 목록)들로 나눈다.
fn records(raw: &str) -> Result<Vec<Vec<String>>, CsvError> {
    let s = raw.strip_prefix('\u{FEFF}').unwrap_or(raw);
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    let mut out = Vec::new();
    let mut rec: Vec<String> = Vec::new();
    let mut i = 0usize;
    let mut line = 1usize;
    if n == 0 {
        return Ok(out);
    }
    loop {
        // 필드 하나
        let mut field = String::new();
        // 앞 공백(따옴표 밖)
        let mut j = i;
        while j < n && matches!(chars[j], ' ' | '\t' | '\u{000C}' | '\u{000B}') { j += 1; }
        let mut end_of_record = false;
        let mut eof = false;
        if j < n && chars[j] == '"' {
            i = j + 1;
            loop {
                if i >= n {
                    return Err(CsvError { code: "CSV_QUOTE_NOT_CLOSED", message: format!("Quote Not Closed: the parsing is finished with an opening quote at line {}", line) });
                }
                let c = chars[i];
                if c == '"' {
                    if i + 1 < n && chars[i + 1] == '"' { field.push('"'); i += 2; continue; }
                    i += 1;
                    // 닫는 따옴표 뒤: 공백 후 , 또는 줄끝 또는 끝
                    while i < n && matches!(chars[i], ' ' | '\t' | '\u{000C}' | '\u{000B}') { i += 1; }
                    if i >= n { eof = true; }
                    else if chars[i] == ',' { i += 1; }
                    else if chars[i] == '\n' { i += 1; end_of_record = true; }
                    else if chars[i] == '\r' && i + 1 < n && chars[i + 1] == '\n' { i += 2; end_of_record = true; }
                    else if chars[i] == '\r' {
                        // \r 뒤가 끝이면(트림 대상) 끝으로 본다
                        let mut k = i;
                        while k < n && trimable(chars[k]) && chars[k] != '\n' { k += 1; }
                        if k >= n { i = n; eof = true; }
                        else { return Err(CsvError { code: "CSV_INVALID_CLOSING_QUOTE", message: format!("Invalid Closing Quote: got \"{}\" at line {} instead of delimiter, record delimiter, trimable character (if activated) or comment", chars[i], line) }); }
                    }
                    else {
                        return Err(CsvError { code: "CSV_INVALID_CLOSING_QUOTE", message: format!("Invalid Closing Quote: got \"{}\" at line {} instead of delimiter, record delimiter, trimable character (if activated) or comment", chars[i], line) });
                    }
                    break;
                }
                if c == '\n' { line += 1; }
                field.push(c);
                i += 1;
            }
        } else {
            i = j;
            loop {
                if i >= n { eof = true; break; }
                let c = chars[i];
                if c == ',' { i += 1; break; }
                if c == '\n' { i += 1; end_of_record = true; break; }
                if c == '\r' && i + 1 < n && chars[i + 1] == '\n' { i += 2; end_of_record = true; break; }
                if c == '"' {
                    return Err(CsvError { code: "INVALID_OPENING_QUOTE", message: format!("Invalid Opening Quote: a quote is found on field {} at line {}, value is \"{}\"", rec.len(), line, field) });
                }
                field.push(c);
                i += 1;
            }
            let t = field.trim_end_matches(trimable).len();
            field.truncate(t);
        }
        rec.push(field);
        if end_of_record || eof {
            let empty = rec.len() == 1 && rec[0].is_empty();
            if !empty { out.push(std::mem::take(&mut rec)); } else { rec.clear(); }
            line += 1;
            if eof || i >= n { break; }
        }
    }
    Ok(out)
}

/// csv-parse(columns: true 변형) — 줄마다 {머리: 값}
pub fn parse(raw: &str) -> Result<Vec<Obj>, CsvError> {
    let recs = records(raw)?;
    let mut it = recs.into_iter();
    let head: Vec<String> = match it.next() {
        None => return Ok(vec![]),
        Some(h) => h.into_iter().map(|c| c.strip_prefix('\u{FEFF}').unwrap_or(&c).trim().to_string()).collect(),
    };
    let mut rows = Vec::new();
    for (ln, r) in it.enumerate() {
        if r.len() != head.len() {
            return Err(CsvError { code: "CSV_RECORD_INCONSISTENT_COLUMNS", message: format!("Invalid Record Length: columns length is {}, got {} on line {}", head.len(), r.len(), ln + 2) });
        }
        let mut o = Obj::new();
        for (k, v) in head.iter().zip(r) {
            o.insert(k.clone(), Value::String(v));
        }
        rows.push(o);
    }
    Ok(rows)
}

/// csv-stringify 의 기본 cast
pub fn cell(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::Bool(b)) => if *b { "1".into() } else { String::new() },
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(_)) => to_str(v.unwrap()),
        Some(x) => compact(x),
    }
}

fn quote(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\r') || s.contains('\n') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

/// csv-stringify(rows, { header, columns, record_delimiter: "windows", quoted_match: /[\r\n]/ })
pub fn stringify(rows: &[Value], columns: &[&str], header: bool) -> String {
    let mut out = String::new();
    if header {
        out.push_str(&columns.iter().map(|c| quote(c)).collect::<Vec<_>>().join(","));
        out.push_str("\r\n");
    }
    for r in rows {
        let line: Vec<String> = columns.iter().map(|c| quote(&cell(r.get(*c)))).collect();
        out.push_str(&line.join(","));
        out.push_str("\r\n");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn p(s: &str) -> Result<Value, &'static str> {
        parse(s).map(|v| Value::Array(v.into_iter().map(Value::Object).collect())).map_err(|e| e.code)
    }
    #[test]
    fn parse_like_csv_parse() {
        assert_eq!(p("a,b\n1,2\n\n3,4\n"), Ok(json!([{"a":"1","b":"2"},{"a":"3","b":"4"}])));
        assert_eq!(p("a,b\n  \n3,4\n"), Ok(json!([{"a":"3","b":"4"}])));
        assert_eq!(p("a,b\n1\n"), Err("CSV_RECORD_INCONSISTENT_COLUMNS"));
        assert_eq!(p("a,b\n1,2,3\n"), Err("CSV_RECORD_INCONSISTENT_COLUMNS"));
        assert_eq!(p("a,b\n \"x\" , y \n"), Ok(json!([{"a":"x","b":"y"}])));
        assert_eq!(p("a,b\n\"x\"z,y\n"), Err("CSV_INVALID_CLOSING_QUOTE"));
        assert_eq!(p("a,b\nx\"z,y\n"), Err("INVALID_OPENING_QUOTE"));
        assert_eq!(p("a,b\n\"x\ny\",\"q\"\"r\"\r\n"), Ok(json!([{"a":"x\ny","b":"q\"r"}])));
        assert_eq!(p("a,b\n1,2\r3\n"), Ok(json!([{"a":"1","b":"2\r3"}])));
        assert_eq!(p("a,b\n1,2\r"), Ok(json!([{"a":"1","b":"2"}])));
        assert_eq!(p("a,a\n1,2\n"), Ok(json!([{"a":"2"}])));
        assert_eq!(p("a,b\n\"unterminated,2\n"), Err("CSV_QUOTE_NOT_CLOSED"));
        assert_eq!(p("\u{FEFF}a,b\n1,2"), Ok(json!([{"a":"1","b":"2"}])));
        assert_eq!(p(" a , b \n1,2"), Ok(json!([{"a":"1","b":"2"}])));
        assert_eq!(p("a,b\n,\n"), Ok(json!([{"a":"","b":""}])));
        assert_eq!(p("a\n\n\n"), Ok(json!([])));
        assert_eq!(p("a,b\n1,\"2\"\r\n"), Ok(json!([{"a":"1","b":"2"}])));
        assert_eq!(p("a,b\n\t1\t,2\u{000C}\n"), Ok(json!([{"a":"1","b":"2"}])));
        assert_eq!(p(""), Ok(json!([])));
        assert_eq!(p("a,b\n\"1\" \t,2\n"), Ok(json!([{"a":"1","b":"2"}])));
    }
    #[test]
    fn stringify_like_csv_stringify() {
        let cols = ["a", "b"];
        assert_eq!(stringify(&[], &cols, true), "a,b\r\n");
        let rows = vec![json!({"a":true,"b":false}), json!({"a":1.5,"b":null}), json!({"a":"x,y","b":"q\"r"}),
            json!({"a":"l\nm","b":" sp "}), json!({"a":{"z":1},"b":[1,2]}), json!({"a":"#","b":"=1"})];
        assert_eq!(stringify(&rows, &cols, true),
            "a,b\r\n1,\r\n1.5,\r\n\"x,y\",\"q\"\"r\"\r\n\"l\nm\", sp \r\n\"{\"\"z\"\":1}\",\"[1,2]\"\r\n#,=1\r\n");
        assert_eq!(stringify(&[json!({"a":"x"})], &cols, false), "x,\r\n");
    }
}
