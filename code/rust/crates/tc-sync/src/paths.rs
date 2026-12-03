//! paths.mjs — 설정 파일 위치(--config > TC_CONFIG > 실행 파일 옆 config.json)와 경로 다듬기(path.resolve).
use std::path::{Component, Path, PathBuf};

pub fn exe_dir() -> PathBuf {
    std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf())).unwrap_or_else(|| PathBuf::from("."))
}

/// path.resolve(p) — 절대 경로로 만들고 . .. 와 끝 구분자를 정리한다.
pub fn resolve(p: &Path) -> PathBuf {
    let abs = if is_absolute(p) {
        p.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(p)
    };
    normalize(&abs)
}

pub fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => { out.pop(); }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// path.isAbsolute — Windows 에서는 "\foo" 같은 뿌리 경로도 절대로 본다(Node 와 같게).
pub fn is_absolute(p: &Path) -> bool {
    if cfg!(windows) { p.has_root() } else { p.is_absolute() }
}

/// 설정경로(): --config <파일> > TC_CONFIG > 실행 파일 옆 config.json
pub fn config_path(args: &[String]) -> PathBuf {
    if let Some(i) = args.iter().position(|a| a == "--config") {
        if i > 0 {
            if let Some(p) = args.get(i + 1) {
                if !p.is_empty() { return resolve(Path::new(p)); }
            }
        }
    }
    if let Ok(c) = std::env::var("TC_CONFIG") {
        if !c.is_empty() { return resolve(Path::new(&c)); }
    }
    exe_dir().join("config.json")
}

pub fn home_dir() -> PathBuf {
    #[cfg(windows)]
    { if let Some(h) = std::env::var_os("USERPROFILE") { return PathBuf::from(h); } }
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

/// path.basename — / 와 \ 둘 다 구분자로(store.mjs 가 \ 를 / 로 바꾼 뒤 부른다)
pub fn basename(s: &str) -> String {
    let t = s.trim_end_matches(['/', '\\']);
    t.rsplit(['/', '\\']).next().unwrap_or("").to_string()
}
