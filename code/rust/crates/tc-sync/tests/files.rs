//! 상태 파일 보호·잠김 재시도·CSV 골든 바이트 비교. 잠김 고리가 전역이라 한 시험 안에서 차례로 돈다.
use serde_json::{json, Value};
use std::io;
use tc_sync::{state, store};

fn conf() -> (Value, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("tc-files-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    (json!({"폴더": {"경로": dir.to_string_lossy()}}), dir)
}
fn set_hook(n: usize, code: i32, op: &'static str) {
    let mut left = n;
    *store::hooks::HOOK.lock().unwrap() = Some(Box::new(move |o, _p| {
        if o == op && left > 0 { left -= 1; Some(io::Error::from_raw_os_error(code)) } else { None }
    }));
}
static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());
fn clear_hook() { *store::hooks::HOOK.lock().unwrap() = None; }
#[cfg(windows)] const BUSY: i32 = 32;
#[cfg(not(windows))] const BUSY: i32 = 16;
#[cfg(windows)] const NOENT_CODE: i32 = 2;
#[cfg(not(windows))] const NOENT_CODE: i32 = 2;

#[tokio::test]
async fn state_protection_and_lock_retry() {
    let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let (c, dir) = conf();
    // 없으면 기본값
    assert_eq!(state::read(&c).await.unwrap(), state::default());
    // 쓰기 → 잠깐 잠김(rename 두 번) → 성공, .tmp 없음
    let mut st = state::default();
    st["보낸것"]["2026-10-30|a|1"] = json!("2026-10-30T00:00:00.000Z");
    set_hook(2, BUSY, "rename");
    state::write(&c, &st).await.unwrap();
    clear_hook();
    assert!(!dir.join(".동기화상태.json.tmp").exists());
    // 읽기 잠깐 잠김 → 실제 값
    set_hook(3, BUSY, "read");
    assert_eq!(state::read(&c).await.unwrap()["보낸것"], st["보낸것"]);
    // 끝내 잠김 → 빈 기억이 아니라 오류
    set_hook(99, BUSY, "read");
    let t0 = std::time::Instant::now();
    assert!(state::read(&c).await.is_err());
    assert!(t0.elapsed().as_millis() >= 6500, "약 6.7초 기다린 뒤 던진다");
    // ENOENT 이외의 비잠김 오류는 바로(여기서는 ENOENT 가 아닌 다른 코드 대신 ENOENT → 기본값)
    set_hook(1, NOENT_CODE, "read");
    assert_eq!(state::read(&c).await.unwrap(), state::default());
    clear_hook();
    // 쓰기가 끝내 잠기면 오류 · 원래 파일 그대로 · .tmp 치움
    set_hook(99, BUSY, "rename");
    let mut st2 = st.clone(); st2["커서"] = json!("x");
    assert!(state::write(&c, &st2).await.is_err());
    clear_hook();
    assert!(!dir.join(".동기화상태.json.tmp").exists());
    assert_eq!(state::read(&c).await.unwrap()["커서"], Value::Null);
    // 깨진 내용 → .손상-* 로 치우고 기본값
    std::fs::write(dir.join(".동기화상태.json"), "{\"커서\": ").unwrap();
    assert_eq!(state::read(&c).await.unwrap(), state::default());
    let moved: Vec<_> = std::fs::read_dir(&dir).unwrap().filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with(".동기화상태.json.손상-")).collect();
    assert_eq!(moved.len(), 1);
    std::fs::write(dir.join(".동기화상태.json"), "[]").unwrap();
    assert_eq!(state::read(&c).await.unwrap(), state::default());
    // 덧붙이기: 열기에서 잠기면 다시 시도, 줄은 한 번만
    set_hook(2, BUSY, "append");
    store::append_csv(&dir.join("h.csv"), &["a"], &[json!({"a": "1"})]).await.unwrap();
    clear_hook();
    assert_eq!(std::fs::read_to_string(dir.join("h.csv")).unwrap(), "\u{FEFF}a\r\n1\r\n");
    // lock_retry: 잠김 아닌 오류는 바로 던진다
    let mut calls = 0;
    let r: io::Result<()> = store::lock_retry(|| { calls += 1; Err(io::Error::from_raw_os_error(NOENT_CODE)) }, &store::LOCK_WAITS).await;
    assert!(r.is_err() && calls == 1);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn csv_bytes_equal_js_golden() {
    let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../golden/data/sync/vectors/csv.json");
    let cases: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(g).unwrap()).unwrap();
    for v in cases {
        let f = v["fn"].as_str().unwrap();
        let out = tc_sync::vectors::sync_vector(f, &v["input"]).unwrap().unwrap();
        assert_eq!(out, v["output"], "{}", v["name"]);
    }
    for name in ["phone", "exclusion-match", "collation", "quiet-hours", "roster-lookup", "attendance-key", "bytes", "address", "cloud-folder", "kst-time"] {
        let g = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../../golden/data/sync/vectors/{}.json", name));
        let cases: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(g).unwrap()).unwrap();
        for v in cases {
            let out = tc_sync::vectors::sync_vector(v["fn"].as_str().unwrap(), &v["input"]).unwrap().unwrap();
            assert_eq!(out, v["output"], "{} {}", name, v["name"]);
        }
    }
}
