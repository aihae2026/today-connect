//! 하위 명령들. 파일 하나 = JS 도구 하나.

pub mod attendance_contract;
pub mod check_origins;
pub mod db_viewer;
pub mod deploy_state;
pub mod keys;
pub mod mssql;
pub mod mutations;
pub mod stale_refs;
pub mod ui_changes;
pub mod verify_all;
pub mod worker_contract;

/// JS 도구들의 `ok(label, cond, detail)` · `section(t)` 관례.
#[derive(Default)]
pub struct Checker {
    pub pass: usize,
    pub fail: usize,
}
impl Checker {
    pub fn ok(&mut self, label: &str, cond: bool, detail: &str) {
        if cond {
            self.pass += 1;
            println!("  ✓ {label}");
        } else {
            self.fail += 1;
            if detail.is_empty() {
                println!("  ✗ {label}");
            } else {
                println!("  ✗ {label}  → {detail}");
            }
        }
    }
    pub fn section(&self, t: &str) {
        println!("\n▌{t}");
    }
    pub fn finish(&self) -> i32 {
        let head = if self.fail == 0 { "전체 통과".to_string() } else { format!("{}건 실패", self.fail) };
        println!("\n{head} — {} 통과 · {} 실패", self.pass, self.fail);
        if self.fail == 0 { 0 } else { 1 }
    }
}

pub fn read_utf8(p: &std::path::Path) -> std::io::Result<String> {
    let b = std::fs::read(p)?;
    // readFileSync(…, "utf8") 는 BOM 을 남긴다. 잘못된 바이트는 U+FFFD 로 바꾼다 — 같은 동작.
    Ok(String::from_utf8_lossy(&b).into_owned())
}
