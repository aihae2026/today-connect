//! 저장소 루트 찾기와 node:path 의 resolve/relative 흉내.
//!
//! JS 도구는 자기 파일 위치(backend-base/tools)에서 루트를 센다. 바이너리는 어디에나 놓일 수 있으므로
//! --root / TC_ROOT → 현재 폴더에서 위로 → 실행 파일 위치에서 위로, 순서로 `backend-base/tools` 가 있는 곳을 찾는다.

use std::path::{Component, Path, PathBuf};

pub fn root() -> PathBuf {
    if let Ok(r) = std::env::var("TC_ROOT") {
        return resolve(&r);
    }
    let is_root = |p: &Path| p.join("backend-base/tools").is_dir();
    if let Ok(cwd) = std::env::current_dir() {
        for a in cwd.ancestors() {
            if is_root(a) {
                return a.to_path_buf();
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        for a in exe.ancestors() {
            if is_root(a) {
                return a.to_path_buf();
            }
        }
    }
    std::env::current_dir().unwrap_or_default()
}

/// path.resolve(p) — 현재 폴더 기준 절대경로 + `.`/`..` 정리(심볼릭 링크는 풀지 않는다)
pub fn resolve(p: &str) -> PathBuf {
    let pb = Path::new(p);
    let abs = if pb.is_absolute() { pb.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(pb) };
    normalize(&abs)
}

pub fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// path.relative(from, to)
pub fn relative(from: &Path, to: &Path) -> String {
    let f: Vec<_> = normalize(from).components().map(|c| c.as_os_str().to_owned()).collect();
    let t: Vec<_> = normalize(to).components().map(|c| c.as_os_str().to_owned()).collect();
    let mut i = 0;
    while i < f.len() && i < t.len() && f[i] == t[i] {
        i += 1;
    }
    let mut parts: Vec<String> = Vec::new();
    for _ in i..f.len() {
        parts.push("..".into());
    }
    for c in &t[i..] {
        parts.push(c.to_string_lossy().into_owned());
    }
    parts.join("/")
}

pub fn rel(f: &Path) -> String {
    relative(&root(), f)
}

/// fs.readdirSync — libuv 는 이름을 strcmp 순으로 정렬해 준다. 같은 순서로 맞춘다.
pub fn readdir_sorted(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = match std::fs::read_dir(dir) {
        Ok(rd) => rd.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect(),
        Err(_) => Vec::new(),
    };
    v.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
    v
}

/// `--name=value` 인자를 path.resolve 해서 준다.
pub fn arg_of(args: &[String], name: &str) -> Option<PathBuf> {
    let pre = format!("--{name}=");
    args.iter().find(|a| a.starts_with(&pre)).map(|a| resolve(&a[pre.len()..]))
}
