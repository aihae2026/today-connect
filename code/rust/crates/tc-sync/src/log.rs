//! console.log/warn/error 와 bootlog.mjs(--background/--log-file → 크기 상한 있는 로그 파일).
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

pub struct RotatingWriter {
    file: PathBuf,
    size: u64,
    max: u64,
}

impl RotatingWriter {
    pub fn new(file: PathBuf, max: u64) -> Self {
        if let Some(d) = file.parent() { let _ = fs::create_dir_all(d); }
        let size = fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
        RotatingWriter { file, size, max }
    }
    fn rotate(&mut self) -> bool {
        let one = PathBuf::from(format!("{}.1", self.file.display()));
        let _ = fs::remove_file(&one);
        match fs::rename(&self.file, &one) {
            Ok(_) => { self.size = 0; true }
            Err(_) => false,
        }
    }
    pub fn write(&mut self, text: &[u8]) {
        let n = text.len() as u64;
        if self.size > 0 && self.size + n > self.max { self.rotate(); }
        let r = fs::OpenOptions::new().create(true).append(true).open(&self.file).and_then(|mut f| f.write_all(text));
        if r.is_ok() { self.size += n; }
    }
}

static SINK: Mutex<Option<RotatingWriter>> = Mutex::new(None);

pub fn default_log_file(exe_dir: &Path) -> PathBuf {
    exe_dir.join("logs").join("오늘의연결.log")
}

/// logFileFromArgv
pub fn log_file_from_args(args: &[String], exe_dir: &Path) -> Option<PathBuf> {
    if let Some(i) = args.iter().position(|a| a == "--log-file") {
        if let Some(p) = args.get(i + 1) {
            if !p.is_empty() && !p.starts_with("--") { return Some(crate::paths::resolve(Path::new(p))); }
        }
    }
    if args.iter().any(|a| a == "--background") { return Some(default_log_file(exe_dir)); }
    None
}

pub fn install(file: PathBuf) {
    let mut w = RotatingWriter::new(file, LOG_MAX_BYTES);
    w.write(format!("\n[{}] ── 시작 (pid {}) ──\n", crate::js::now_iso(), std::process::id()).as_bytes());
    *SINK.lock().unwrap() = Some(w);
    std::panic::set_hook(Box::new(|info| {
        let msg = format!("[{}] 처리되지 않은 오류로 멈춥니다: {}\n", crate::js::now_iso(), info);
        if let Some(w) = SINK.lock().ok().as_mut().and_then(|g| g.as_mut()) { w.write(msg.as_bytes()); } else { eprint!("{}", msg); }
    }));
}

fn out(err: bool, line: &str) {
    let text = format!("{}\n", line);
    if let Ok(mut g) = SINK.lock() {
        if let Some(w) = g.as_mut() { w.write(text.as_bytes()); return; }
    }
    if err { let _ = std::io::stderr().write_all(text.as_bytes()); } else { let _ = std::io::stdout().write_all(text.as_bytes()); }
}

pub fn log(line: &str) { out(false, line) }
pub fn warn(line: &str) { out(true, line) }
pub fn error(line: &str) { out(true, line) }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rotates_at_cap() {
        let d = std::env::temp_dir().join(format!("tc-log-{}", uuid::Uuid::new_v4()));
        let f = d.join("logs").join("a.log");
        let mut w = RotatingWriter::new(f.clone(), 100);
        for _ in 0..3 { w.write(&[b'x'; 40]); }
        assert_eq!(fs::metadata(&f).unwrap().len(), 40);
        assert_eq!(fs::metadata(format!("{}.1", f.display())).unwrap().len(), 80);
        let _ = fs::remove_dir_all(d);
    }
}
