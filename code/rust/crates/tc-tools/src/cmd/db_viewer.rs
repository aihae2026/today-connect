//! tools/db-viewer.mjs — 로컬 전용 읽기 전용 DB 뷰어(127.0.0.1).
//!
//! JS 판은 `../api/db.mjs`(SQL Server 연결)를 import 하는데 그 파일이 저장소에 없어 지금은 뜨지 않는다.
//! Rust 판은 같은 화면·같은 경로(/ · /table/<t>?top=)·같은 테이블 화이트리스트를 **로컬 sqlite 파일**
//! (`--db <파일>`, 읽기 전용으로 연다)에 대해 보여 준다. SQL 의 차이는 `dbo.` 접두어와 `TOP n` → `LIMIT n` 뿐이다.

use rusqlite::{types::ValueRef, Connection, OpenFlags};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};

const TABLES: &[&str] = &[
    "members", "classes", "enrollments", "attendance", "absence_notices", "notification_outbox", "notification_audit", "instructor_codes", "admins",
    "app_config",
];

fn esc(s: &str) -> String {
    let mut o = String::new();
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '"' => o.push_str("&quot;"),
            '\'' => o.push_str("&#39;"),
            _ => o.push(c),
        }
    }
    o
}

fn page(title: &str, body: &str) -> String {
    format!(
        r#"<!doctype html><meta charset="utf-8"><title>{}</title>
  <style>
    body{{font-family:-apple-system,sans-serif;margin:0;padding:24px;background:#f7f7f5;color:#1c1f23}}
    h1{{font-size:18px}} a{{color:#2E7DE8;text-decoration:none}} a:hover{{text-decoration:underline}}
    table{{border-collapse:collapse;width:100%;background:#fff;font-size:12.5px;margin-top:12px}}
    th,td{{border:1px solid #e2e2df;padding:5px 8px;text-align:left;white-space:nowrap;max-width:280px;overflow:hidden;text-overflow:ellipsis}}
    th{{background:#eef0ee;position:sticky;top:0}}
    .cnt{{color:#666;font-size:12px}}
    .tbls{{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0}}
    .tbls a{{background:#fff;border:1px solid #ddd;border-radius:8px;padding:6px 12px}}
  </style>
  <p><a href="/">← 전체 요약</a></p>
  <h1>{}</h1>
  {}"#,
        esc(title),
        esc(title),
        body
    )
}

fn cell(v: ValueRef) -> String {
    match v {
        ValueRef::Null => String::new(),
        ValueRef::Integer(i) => i.to_string(),
        ValueRef::Real(f) => {
            if f.fract() == 0.0 && f.abs() < 1e21 {
                format!("{}", f as i64)
            } else {
                f.to_string()
            }
        }
        ValueRef::Text(t) => String::from_utf8_lossy(t).into_owned(),
        ValueRef::Blob(b) => String::from_utf8_lossy(b).into_owned(),
    }
}

/// 요청 하나를 처리해 (상태, content-type, 본문) 을 돌려준다.
pub fn handle(db: &Connection, port: &str, target: &str) -> (u16, Option<&'static str>, String) {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let html = Some("text/html; charset=utf-8");
    if path == "/" {
        let rows: Vec<String> = TABLES
            .iter()
            .map(|t| match db.query_row(&format!("SELECT COUNT(*) AS n FROM {t}"), [], |r| r.get::<_, i64>(0)) {
                Ok(n) => format!(r#"<a href="/table/{t}">{t} <span class="cnt">({n})</span></a>"#),
                Err(_) => format!(r#"<span class="cnt">{t} — 없음</span>"#),
            })
            .collect();
        let body = format!(
            "<div class=\"tbls\">{}</div>\n        <p class=\"cnt\">읽기 전용 로컬 뷰어. localhost:{port} — 외부 노출 금지.</p>",
            rows.join("")
        );
        return (200, html, page("todaysconnection 로컬 DB — 요약", &body));
    }
    if let Some(t) = path.strip_prefix("/table/") {
        if !t.is_empty() && t.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') {
            if !TABLES.contains(&t) {
                return (404, None, "unknown table".into());
            }
            let topq = query.split('&').find_map(|kv| kv.strip_prefix("top=")).unwrap_or("");
            // Number(x) || 200 — 숫자가 아니거나 0 이면 200
            let n: f64 = if topq.trim().is_empty() { 0.0 } else { topq.trim().parse().unwrap_or(f64::NAN) };
            let n = if n.is_nan() || n == 0.0 { 200.0 } else { n };
            let top = n.min(500.0);
            let top_s = if top.fract() == 0.0 { format!("{}", top as i64) } else { top.to_string() };
            let r = (|| -> rusqlite::Result<(Vec<String>, Vec<Vec<String>>)> {
                let mut st = db.prepare(&format!("SELECT * FROM {t} ORDER BY 1 DESC LIMIT {}", top.max(0.0).floor() as i64))?;
                let cols: Vec<String> = st.column_names().map(|s| s.to_string()).collect();
                let n = cols.len();
                let rows = st.query_map([], |r| (0..n).map(|i| r.get_ref(i).map(cell)).collect::<rusqlite::Result<Vec<String>>>())?;
                Ok((cols, rows.collect::<rusqlite::Result<Vec<_>>>()?))
            })();
            return match r {
                Ok((cols, rows)) => {
                    let head = format!("<tr>{}</tr>", cols.iter().map(|c| format!("<th>{}</th>", esc(c))).collect::<String>());
                    let body: String =
                        rows.iter().map(|row| format!("<tr>{}</tr>", row.iter().map(|v| format!("<td>{}</td>", esc(v))).collect::<String>())).collect();
                    (200, html, page(&format!("{t} (상위 {top_s}행)"), &format!("<table>{head}{body}</table>")))
                }
                Err(e) => (500, Some("text/plain; charset=utf-8"), format!("오류: {e}")),
            };
        }
    }
    (404, None, "not found".into())
}

fn serve(db: &Connection, port: &str, mut s: TcpStream) {
    let mut line = String::new();
    let mut rd = BufReader::new(s.try_clone().unwrap());
    if rd.read_line(&mut line).is_err() {
        return;
    }
    loop {
        let mut h = String::new();
        if rd.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" || h == "\n" {
            break;
        }
    }
    let target = line.split_whitespace().nth(1).unwrap_or("/").to_string();
    let (status, ctype, body) = handle(db, port, &target);
    let reason = match status {
        200 => "OK",
        404 => "Not Found",
        _ => "Internal Server Error",
    };
    let mut resp = format!("HTTP/1.1 {status} {reason}\r\n");
    if let Some(c) = ctype {
        resp.push_str(&format!("content-type: {c}\r\n"));
    }
    resp.push_str(&format!("content-length: {}\r\nconnection: close\r\n\r\n", body.len()));
    let _ = s.write_all(resp.as_bytes());
    let _ = s.write_all(body.as_bytes());
}

pub fn run(args: &[String]) -> i32 {
    let Some(db_path) = args.iter().position(|a| a == "--db").and_then(|i| args.get(i + 1)) else {
        eprintln!("❌ 사용법: tc-tools db-viewer --db <sqlite 파일>   (VIEWER_PORT 로 포트, 기본 4300)");
        return 1;
    };
    let db = match Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("❌ {e}");
            return 1;
        }
    };
    let port = std::env::var("VIEWER_PORT").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "4300".into());
    let l = match TcpListener::bind(format!("127.0.0.1:{port}")) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("❌ {e}");
            return 1;
        }
    };
    println!("DB 뷰어: http://127.0.0.1:{port}");
    use std::io::Write as _;
    let _ = std::io::stdout().flush();
    for s in l.incoming().flatten() {
        serve(&db, &port, s);
    }
    0
}
