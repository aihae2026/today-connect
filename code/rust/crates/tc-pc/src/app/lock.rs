//! 단일 인스턴스 잠금 (agent/src/pc/app/lock.mjs). `<db>.lock` 에 pid 를 wx 로 쓴다.
use crate::error::{PcError, Result};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static HELD: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

pub fn pid_alive(pid: i64) -> bool {
    if pid <= 0 {
        return false;
    }
    #[cfg(unix)]
    {
        // kill(pid, 0): 0 = 살아 있음, EPERM = 살아 있지만 신호 불가
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        let r = unsafe { kill(pid as i32, 0) };
        if r == 0 {
            return true;
        }
        return std::io::Error::last_os_error().raw_os_error() == Some(1);
    }
    #[cfg(windows)]
    {
        extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut core::ffi::c_void;
            fn GetExitCodeProcess(h: *mut core::ffi::c_void, code: *mut u32) -> i32;
            fn CloseHandle(h: *mut core::ffi::c_void) -> i32;
            fn GetLastError() -> u32;
        }
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        const STILL_ACTIVE: u32 = 259;
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
            if h.is_null() {
                return GetLastError() == 5; // ACCESS_DENIED = 살아 있음
            }
            let mut code = 0u32;
            let ok = GetExitCodeProcess(h, &mut code) != 0;
            CloseHandle(h);
            return ok && code == STILL_ACTIVE;
        }
    }
    #[allow(unreachable_code)]
    false
}

fn held_has(p: &Path) -> bool {
    HELD.lock().unwrap().as_ref().map(|s| s.contains(p)).unwrap_or(false)
}

pub struct Lock {
    pub file: PathBuf,
    pub pid: i64,
    released: Mutex<bool>,
}
impl Lock {
    pub fn release(&self) {
        let mut r = self.released.lock().unwrap();
        if *r {
            return;
        }
        *r = true;
        if let Some(s) = HELD.lock().unwrap().as_mut() {
            s.remove(&self.file);
        }
        let _ = std::fs::remove_file(&self.file);
    }
}

fn read_prior(file: &Path) -> Option<Value> {
    std::fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok())
}

/// 잡지 않고 살아 있는 소유자만 — {pid, at}.
pub fn lock_holder(file: &Path) -> Option<Value> {
    let prior = read_prior(file)?;
    let pid = prior.get("pid").and_then(|v| v.as_i64())?;
    if pid != 0 && pid_alive(pid) {
        Some(json!({ "pid": pid, "at": prior.get("at").cloned().unwrap_or(Value::Null) }))
    } else {
        None
    }
}

pub fn acquire_lock(file: &Path) -> Result<Lock> {
    let pid = std::process::id() as i64;
    if let Some(d) = file.parent() {
        std::fs::create_dir_all(d)?;
    }
    let host = std::env::var("COMPUTERNAME").ok().or_else(|| std::env::var("HOSTNAME").ok());
    let body = crate::js::stringify(&json!({ "pid": pid, "at": crate::js::now_iso(), "host": host }));
    for _ in 0..2 {
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        match o.open(file) {
            Ok(mut f) => {
                use std::io::Write;
                f.write_all(body.as_bytes())?;
                HELD.lock().unwrap().get_or_insert_with(HashSet::new).insert(file.to_path_buf());
                return Ok(Lock { file: file.to_path_buf(), pid, released: Mutex::new(false) });
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let prior = read_prior(file);
                let ppid = prior.as_ref().and_then(|p| p.get("pid")).and_then(|v| v.as_i64());
                let alive = ppid.map(|p| p != 0 && p != pid && pid_alive(p)).unwrap_or(false);
                if held_has(file) || alive {
                    let shown = ppid.unwrap_or(pid);
                    return Err(PcError::new("running", format!("이미 PC 원본 프로그램이 돌고 있습니다(pid {}). 두 번 켜지 마세요.", shown))
                        .with_detail(json!({ "file": file.display().to_string(), "pid": shown, "at": prior.as_ref().and_then(|p| p.get("at")).cloned().unwrap_or(Value::Null) })));
                }
                let _ = std::fs::remove_file(file);
            }
            Err(e) => return Err(e.into()),
        }
    }
    Err(PcError::new("busy", "잠금 파일을 잡지 못했습니다.").with_detail(json!({ "file": file.display().to_string() })))
}
