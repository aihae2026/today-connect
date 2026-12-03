//! verify-stale-refs.mjs — 폐기된 자원 이름이 코드 자리에 남아 있는지.

use crate::js;
use crate::paths;
use std::path::{Path, PathBuf};

struct Dead {
    name: &'static str,
    now: &'static str,
    what: &'static str,
}
const DEAD: &[Dead] = &[
    Dead { name: "todaysconnection-api", now: "todaysconnection-pwa-api", what: "삭제된 원본 워커" },
    Dead { name: "todaysconnection.pages.dev", now: "today.connectnai.com", what: "삭제된 원본 Pages" },
    Dead { name: "todaysconnection-control", now: "todaysconnection-pwa-control", what: "삭제된 원본 컨트롤 D1" },
];
const SKIP_DIR: &[&str] = &[
    "node_modules", ".git", ".wrangler", "dist", "build", "backdata", ".local-tool-state", "download", "archive", "reports", "incoming",
    "restored",
];
const EXT: &[&str] = &[".mjs", ".js", ".json", ".sh", ".toml", ".sql", ".html", ".ps1", ".bat", ".txt", ".webmanifest"];

/// node path.extname
fn extname(name: &str) -> String {
    let base = name.trim_start_matches('.');
    if base.len() != name.len() && !base.contains('.') {
        return String::new();
    }
    match name.rfind('.') {
        Some(i) if i > 0 => name[i..].to_string(),
        _ => String::new(),
    }
}

fn walk(dir: &Path, selfp: &Path, out: &mut Vec<PathBuf>) {
    for e in paths::readdir_sorted(dir) {
        if SKIP_DIR.contains(&e.as_str()) {
            continue;
        }
        let p = dir.join(&e);
        let Ok(st) = std::fs::metadata(&p) else { continue };
        if st.is_dir() {
            walk(&p, selfp, out);
        } else if EXT.contains(&extname(&e).as_str()) && st.len() < 4_000_000 && paths::normalize(&p) != selfp {
            out.push(p);
        }
    }
}

fn is_comment(line: &str) -> bool {
    let t = js::trim(line);
    t.starts_with("//") || t.starts_with('*') || t.starts_with("/*") || t.starts_with("--") || t.starts_with('#') || t.starts_with("\"//")
}

pub fn run(_args: &[String]) -> i32 {
    let root = paths::root();
    let selfp = paths::normalize(&root.join("backend-base/tools/verify-stale-refs.mjs"));
    let mut files = Vec::new();
    walk(&root, &selfp, &mut files);

    struct HitL {
        file: String,
        line: usize,
        dead: usize,
        text: String,
    }
    let mut hits: Vec<HitL> = Vec::new();
    for f in &files {
        let Ok(text) = super::read_utf8(f) else { continue };
        let lines: Vec<&str> = text.split('\n').collect();
        for (di, d) in DEAD.iter().enumerate() {
            if !text.contains(d.name) {
                continue;
            }
            let nu = js::u(d.name);
            for (n, line) in lines.iter().enumerate() {
                let lu = js::u(line);
                let Some(i) = js::index_of(&lu, &nu, 0) else { continue };
                let tail0 = lu.get(i + nu.len()).copied();
                let false_hit = matches!(tail0, Some(c) if c < 128 && ((c as u8).is_ascii_alphanumeric() || c == b'-' as u16));
                if false_hit || is_comment(line) {
                    continue;
                }
                hits.push(HitL { file: paths::relative(&root, f), line: n + 1, dead: di, text: js::slice(&js::trim(line), 0, 120) });
            }
        }
    }

    let (mut pass, mut fail) = (0, 0);
    println!("▌폐기된 자원 이름이 코드 자리에 남아 있는지 (2026-09-09 삭제분)");
    for (di, d) in DEAD.iter().enumerate() {
        let mine: Vec<&HitL> = hits.iter().filter(|h| h.dead == di).collect();
        if mine.is_empty() {
            pass += 1;
            println!("  ✓ {} — 코드 자리에 없음 ({} → {})", d.name, d.what, d.now);
        } else {
            fail += 1;
            println!("  ✗ {} — {}곳. {}이라 부르면 죽은 주소를 찌른다 → {} 로 바꿀 것", d.name, mine.len(), d.what, d.now);
            for h in mine {
                println!("      {}:{}  {}", h.file, h.line, h.text);
            }
        }
    }
    println!("\n══ 결과: {pass} 통과 · {fail} 실패 · 파일 {}개 훑음 ══", files.len());
    if fail > 0 { 1 } else { 0 }
}
