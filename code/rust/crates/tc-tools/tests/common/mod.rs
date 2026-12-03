//! 차등 시험 공통 도우미 — JS 판(node)과 Rust 판(tc-tools)을 같은 입력으로 돌려 비교한다.
#![allow(dead_code)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::Arc;

pub fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap()
}
pub fn bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_tc-tools"))
}
pub fn node() -> Option<PathBuf> {
    for c in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
        if Path::new(c).exists() {
            return Some(c.into());
        }
    }
    let o = Command::new("which").arg("node").output().ok()?;
    let p = String::from_utf8_lossy(&o.stdout).trim().to_string();
    (!p.is_empty()).then(|| p.into())
}
/// jsdom 이 필요한 JS 도구를 돌릴 수 있나(backend-base 에서 npm ci 했나)
pub fn has_jsdom() -> bool {
    root().join("backend-base/node_modules/jsdom").is_dir()
}

/// 시험마다 새 임시 폴더(끝나면 지운다)
pub struct Tmp(pub PathBuf);
impl Tmp {
    pub fn new(tag: &str) -> Tmp {
        let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let p = std::env::temp_dir().join(format!("tc-tools-test-{tag}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&p).unwrap();
        Tmp(p.canonicalize().unwrap())
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Debug)]
pub struct Run {
    pub code: Option<i32>,
    pub out: String,
    pub err: String,
}
fn to_run(o: Output) -> Run {
    Run { code: o.status.code(), out: String::from_utf8_lossy(&o.stdout).into_owned(), err: String::from_utf8_lossy(&o.stderr).into_owned() }
}

pub fn js(script: &Path, args: &[&str], env: &[(&str, &str)], cwd: &Path) -> Run {
    let mut c = Command::new(node().expect("node"));
    c.arg(script).args(args).current_dir(cwd).stdin(Stdio::null());
    for (k, v) in env {
        c.env(k, v);
    }
    to_run(c.output().unwrap())
}
pub fn js_with(pre: &[&str], script: &Path, args: &[&str], env: &[(&str, &str)], cwd: &Path) -> Run {
    let mut c = Command::new(node().expect("node"));
    c.args(pre).arg(script).args(args).current_dir(cwd).stdin(Stdio::null());
    for (k, v) in env {
        c.env(k, v);
    }
    to_run(c.output().unwrap())
}
pub fn rs(args: &[&str], env: &[(&str, &str)], cwd: &Path) -> Run {
    let mut c = Command::new(bin());
    c.args(args).current_dir(cwd).stdin(Stdio::null()).env("TC_ROOT", root());
    for (k, v) in env {
        c.env(k, v);
    }
    to_run(c.output().unwrap())
}
pub fn tool(name: &str) -> PathBuf {
    root().join("backend-base/tools").join(format!("{name}.mjs"))
}

/// 두 출력이 같아야 한다 — 다르면 첫 차이 줄을 보여 준다.
pub fn same(label: &str, a: &str, b: &str) {
    if a == b {
        return;
    }
    let al: Vec<&str> = a.lines().collect();
    let bl: Vec<&str> = b.lines().collect();
    for i in 0..al.len().max(bl.len()) {
        if al.get(i) != bl.get(i) {
            panic!("{label}: {}번째 줄이 다르다\n  JS  : {:?}\n  Rust: {:?}\n(JS {}줄 · Rust {}줄)", i + 1, al.get(i), bl.get(i), al.len(), bl.len());
        }
    }
    panic!("{label}: 줄은 같은데 바이트가 다르다(끝 줄바꿈 등)");
}

pub fn skip(why: &str) {
    eprintln!("[생략] {why}");
}

/// 아주 작은 HTTP 서버 — (메서드, 경로) → (상태, content-type, 본문)
pub type Handler = Arc<dyn Fn(&str, &str) -> (u16, String, Vec<u8>) + Send + Sync>;
pub fn serve(h: Handler) -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let h = h.clone();
            std::thread::spawn(move || {
                let mut rd = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                if rd.read_line(&mut line).is_err() {
                    return;
                }
                let mut clen = 0usize;
                loop {
                    let mut x = String::new();
                    if rd.read_line(&mut x).unwrap_or(0) == 0 || x == "\r\n" {
                        break;
                    }
                    let lx = x.to_ascii_lowercase();
                    if let Some(v) = lx.strip_prefix("content-length:") {
                        clen = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; clen];
                let _ = rd.read_exact(&mut body);
                let mut it = line.split_whitespace();
                let m = it.next().unwrap_or("GET").to_string();
                let p = it.next().unwrap_or("/").to_string();
                let (st, ct, b) = h(&m, &p);
                let mut s = s;
                let head = format!(
                    "HTTP/1.1 {st} X\r\ncontent-type: {ct}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    b.len()
                );
                let _ = s.write_all(head.as_bytes());
                let _ = s.write_all(&b);
            });
        }
    });
    port
}

/// 닫힌 포트(연결 거부)
pub fn closed_port() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let p = l.local_addr().unwrap().port();
    drop(l);
    p
}
