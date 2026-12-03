//! 암호화 백업·복원 (agent/src/pc/store/backup.mjs 포팅). `.tcbackup` 은 JS 와 바이트 호환.

use super::database::PcStore;
use super::schema::SCHEMA_VERSION;
use crate::error::{fail, fail_d, PcError, Result};
use crate::js;
use crate::{Clock, StoreHandle};
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::Aes256Gcm;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub const BACKUP_FORMAT: i64 = 2;
fn aad(institution: &str) -> Vec<u8> {
    format!("tc-backup-v{}:{}", BACKUP_FORMAT, institution).into_bytes()
}
pub fn random_key() -> String {
    let mut k = [0u8; 32];
    rand::fill(&mut k[..]);
    B64.encode(k)
}
/// Node `Buffer.from(s,'base64')` 와 같이 관대하게 푼다(공백·잘못된 글자는 건너뜀, 패딩 없어도 됨, url-safe 허용).
pub fn b64_loose(s: &str) -> Vec<u8> {
    let mut clean: String = s.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '+' || *c == '/' || *c == '-' || *c == '_').collect();
    clean = clean.replace('-', "+").replace('_', "/");
    // Node 는 '=' 이후를 버린다.
    if let Some(i) = s.find('=') {
        let pre: String = s[..i].chars().filter(|c| c.is_ascii_alphanumeric() || *c == '+' || *c == '/' || *c == '-' || *c == '_').collect();
        clean = pre.replace('-', "+").replace('_', "/");
    }
    let rem = clean.len() % 4;
    if rem == 1 {
        clean.pop();
    }
    let e = base64::engine::GeneralPurpose::new(&base64::alphabet::STANDARD, base64::engine::GeneralPurposeConfig::new().with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true));
    e.decode(clean.as_bytes()).unwrap_or_default()
}
fn key_bytes(backup_key: &str) -> Result<[u8; 32]> {
    let k = b64_loose(backup_key);
    if k.len() != 32 {
        return fail("invalid", "백업 키(32바이트 base64)를 확인해 주세요.");
    }
    let mut a = [0u8; 32];
    a.copy_from_slice(&k);
    Ok(a)
}

/// 원자적 저장: `<file>.<uuid>.tmp` (wx, 0600) → rename. JSON.stringify(들여쓰기 없음).
pub fn save_json(file: &Path, value: &Value) -> Result<()> {
    save_bytes(file, js::stringify(value).as_bytes())
}
pub fn save_bytes(file: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(d) = file.parent() {
        if !d.as_os_str().is_empty() {
            mkdir_700(d)?;
        }
    }
    let temp = PathBuf::from(format!("{}.{}.tmp", file.display(), uuid::Uuid::new_v4()));
    let r = (|| -> Result<()> {
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        let mut f = o.open(&temp)?;
        use std::io::Write;
        f.write_all(bytes)?;
        f.sync_all().ok();
        drop(f);
        std::fs::rename(&temp, file)?;
        Ok(())
    })();
    let _ = std::fs::remove_file(&temp);
    r
}
pub fn mkdir_700(d: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(d)?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(d)?;
    Ok(())
}

/// 설정 원문 JSON 을 읽는다(BOM 허용). 없으면 None.
pub fn read_json_file(file: &Path) -> std::io::Result<Option<Value>> {
    match std::fs::read(file) {
        Ok(b) => {
            let s = String::from_utf8_lossy(&b);
            let s = s.strip_prefix('\u{feff}').unwrap_or(&s);
            serde_json::from_str(s).map(Some).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// 설정 파일에서 backupKey 를 읽고, 없으면 만들어 저장한다.
pub fn load_or_create_backup_key(config_file: &Path) -> Result<String> {
    let config = match read_json_file(config_file) {
        Ok(v) => v.unwrap_or(json!({})),
        Err(_) => return fail_d("invalid", "설정 파일을 확인해 주세요.", json!({ "configFile": config_file.display().to_string() })),
    };
    let bk = config.get("backupKey").cloned().unwrap_or(Value::Null);
    if let Value::String(s) = &bk {
        if b64_loose(s).len() == 32 {
            return Ok(s.clone());
        }
    }
    if !bk.is_null() && bk != json!("") {
        return fail_d(
            "invalid",
            "설정 파일의 backupKey 모양이 틀립니다(32바이트 base64 여야 합니다). 새 키로 바꾸면 옛 백업을 열 수 없으므로 멈췄습니다 — 원래 값을 되살려 주세요.",
            json!({ "configFile": config_file.display().to_string() }),
        );
    }
    let key = random_key();
    let mut m = config.as_object().cloned().unwrap_or_default();
    m.insert("backupKey".into(), json!(key));
    save_json(config_file, &Value::Object(m))?;
    Ok(key)
}

#[derive(Debug, Clone)]
pub struct BackupRecord {
    pub at: String,
    pub path: String,
    pub ack_seq: i64,
    pub db_hash: String,
}

/// 평문 바이트 → .tcbackup JSON 값(키 순서 그대로). iv 를 주면 그것으로(시험·골든용).
pub fn seal(plain: &[u8], institution: &str, backup_key: &str, at: &str, ack_seq: i64, iv: Option<[u8; 12]>) -> Result<(Value, String)> {
    let key = key_bytes(backup_key)?;
    let iv = iv.unwrap_or_else(|| {
        let mut b = [0u8; 12];
        rand::fill(&mut b[..]);
        b
    });
    let db_hash = js::sha256_hex(plain);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| PcError::new("invalid", "백업 키(32바이트 base64)를 확인해 주세요."))?;
    let nonce = aes_gcm::aead::Nonce::<Aes256Gcm>::from(iv);
    let a = aad(institution);
    let mut out = cipher.encrypt(&nonce, Payload { msg: plain, aad: &a }).map_err(|_| PcError::new("invalid", "암호화 실패"))?;
    let tag = out.split_off(out.len() - 16);
    let mut m = Map::new();
    m.insert("v".into(), json!(BACKUP_FORMAT));
    m.insert("schema".into(), json!(SCHEMA_VERSION));
    m.insert("institution".into(), json!(institution));
    m.insert("at".into(), json!(at));
    m.insert("ackSeq".into(), json!(ack_seq));
    m.insert("dbHash".into(), json!(db_hash));
    m.insert("iv".into(), json!(B64.encode(iv)));
    m.insert("tag".into(), json!(B64.encode(&tag)));
    m.insert("ciphertext".into(), json!(B64.encode(&out)));
    Ok((Value::Object(m), db_hash))
}

/// .tcbackup 값 → 평문. 실패는 decrypt_failed.
pub fn open_archive(archive: &Value, institution: &str, backup_key: &str) -> Result<Vec<u8>> {
    let key = key_bytes(backup_key);
    let r = (|| -> Option<Vec<u8>> {
        let key = key.ok()?;
        let iv = b64_loose(archive.get("iv")?.as_str()?);
        let tag = b64_loose(archive.get("tag")?.as_str()?);
        let mut ct = b64_loose(archive.get("ciphertext")?.as_str()?);
        if iv.len() != 12 || tag.len() != 16 {
            return None;
        }
        ct.extend_from_slice(&tag);
        let cipher = Aes256Gcm::new_from_slice(&key).ok()?;
        let mut ivb = [0u8; 12];
        ivb.copy_from_slice(&iv);
        let nonce = aes_gcm::aead::Nonce::<Aes256Gcm>::from(ivb);
        let a = aad(institution);
        cipher.decrypt(&nonce, Payload { msg: &ct, aad: &a }).ok()
    })();
    r.ok_or_else(|| PcError::new("decrypt_failed", "백업을 열지 못했습니다. 백업 키를 확인해 주세요."))
}

/// 열린 저장소의 SQLite 스냅숏(평문 바이트).
pub fn snapshot_bytes(store: &PcStore) -> Result<Vec<u8>> {
    let dir = tempfile::Builder::new().prefix(&format!("tc-pc-backup-{}-", std::process::id())).tempdir()?;
    let file = dir.path().join("snapshot.sqlite");
    {
        let mut dst = rusqlite::Connection::open(&file)?;
        let b = rusqlite::backup::Backup::new(store.conn(), &mut dst)?;
        b.run_to_completion(256, std::time::Duration::from_millis(0), None)?;
    }
    Ok(std::fs::read(&file)?)
}

/// 스냅숏 한 번.
pub fn write_backup(store: &PcStore, backup_directory: &str, backup_key: &str, now: &Clock) -> Result<BackupRecord> {
    if !store.is_open() {
        return fail("invalid", "원본 DB 가 열려 있지 않습니다.");
    }
    if backup_directory.is_empty() || !Path::new(backup_directory).is_absolute() {
        return fail("invalid", "백업 폴더를 먼저 지정해 주세요(전체 경로).");
    }
    if store.file != ":memory:" {
        let dbdir = crate::app::config::resolve_path(&Path::new(&store.file).parent().map(|p| p.to_path_buf()).unwrap_or_default());
        if dbdir == crate::app::config::resolve_path(Path::new(backup_directory)) {
            return fail("invalid", "백업 폴더는 운영 DB 와 다른 폴더여야 합니다.");
        }
    }
    key_bytes(backup_key)?;
    let ack_seq = store.inbox_cursor()?.0;
    let bytes = snapshot_bytes(store)?;
    let at = js::iso(now());
    let (archive, db_hash) = seal(&bytes, &store.institution, backup_key, &at, ack_seq, None)?;
    std::fs::create_dir_all(backup_directory)?;
    let name = format!("{}-{}.tcbackup", store.institution, at.replace([':', '.'], "-"));
    let target = Path::new(backup_directory).join(name);
    save_json(&target, &archive)?;
    let path = target.display().to_string();
    store.record_backup(&at, &path, ack_seq, &db_hash)?;
    Ok(BackupRecord { at, path, ack_seq, db_hash })
}

/// 복원: 새 파일에만 쓴다.
pub fn restore_backup(snapshot_file: &Path, institution: &str, backup_key: &str, destination: &Path) -> Result<Value> {
    let archive: Value = std::fs::read(snapshot_file)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or_else(|| PcError::new("invalid", "백업 파일을 읽지 못했습니다.").with_detail(json!({ "snapshotFile": snapshot_file.display().to_string() })))?;
    if archive.get("v").and_then(|v| v.as_i64()) != Some(BACKUP_FORMAT) || archive.get("institution").and_then(|v| v.as_str()) != Some(institution) {
        return fail_d("institution_mismatch", "백업 기관 또는 판이 다릅니다.", json!({ "v": archive.get("v"), "institution": archive.get("institution") }));
    }
    if !destination.is_absolute() {
        return fail("invalid", "복원 위치는 전체 경로여야 합니다.");
    }
    let plain = open_archive(&archive, institution, backup_key)?;
    let db_hash = js::sha256_hex(&plain);
    if let Some(h) = archive.get("dbHash").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        if h != db_hash {
            return fail("corrupt", "백업 내용 해시가 다릅니다.");
        }
    }
    if let Some(d) = destination.parent() {
        mkdir_700(d)?;
    }
    {
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        let mut f = match o.open(destination) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                return fail_d("exists", "복원 위치에 이미 파일이 있습니다. 기존 원본을 덮지 않습니다.", json!({ "destination": destination.display().to_string() }))
            }
            Err(e) => return Err(e.into()),
        };
        use std::io::Write;
        f.write_all(&plain)?;
    }
    let check = (|| -> Result<Value> {
        let db = rusqlite::Connection::open_with_flags(destination, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let ic: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        if ic != "ok" {
            return fail("corrupt", "복원한 DB 무결성 검사 실패");
        }
        let mut st = db.prepare("PRAGMA foreign_key_check")?;
        if st.query([])?.next()?.is_some() {
            return fail("corrupt", "복원한 DB 외래키 검사 실패");
        }
        drop(st);
        let uv: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if uv != SCHEMA_VERSION {
            return fail("schema_mismatch", "복원한 DB 의 스키마 판이 다릅니다.");
        }
        let inst: Option<String> = db.query_row("SELECT value FROM meta WHERE key='institution'", [], |r| r.get(0)).ok();
        if inst.as_deref() != Some(institution) {
            return fail("institution_mismatch", "복원한 DB 의 기관이 다릅니다.");
        }
        let (last, acked): (i64, i64) = db.query_row("SELECT last_seq, acked_seq FROM inbox_cursor WHERE id=1", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap_or((0, 0));
        let last_ack: Option<String> = db.query_row("SELECT value FROM meta WHERE key='last_ack_seq'", [], |r| r.get(0)).ok();
        Ok(json!({
            "destination": destination.display().to_string(), "lastSeq": last, "ackedSeq": acked,
            "lastAckSeq": last_ack.map(|s| js::num(js::to_number(&json!(s)))), "backupAt": archive.get("at"), "dbHash": db_hash,
        }))
    })();
    if check.is_err() {
        let _ = std::fs::remove_file(destination);
    }
    check
}

#[derive(Debug, Clone, Default)]
pub struct BackupState {
    pub at: Option<String>,
    pub error: Option<String>,
    pub running: bool,
}

/// 디바운스 백업 관리자. 저장소 잠금 안에서는 `backup_now(&store)`, 밖에서는 `schedule()`/`flush()`.
#[derive(Clone)]
pub struct BackupManager {
    inner: Arc<BmInner>,
}
struct BmInner {
    store: StoreHandle,
    dir: String,
    key: String,
    debounce_ms: u64,
    now: Clock,
    state: Mutex<BackupState>,
    timer: Mutex<Option<tokio::task::JoinHandle<()>>>,
    closed: AtomicBool,
}

impl BackupManager {
    pub fn new(store: StoreHandle, latest_at: Option<String>, backup_directory: &str, backup_key: &str, debounce_ms: u64, now: Clock) -> Self {
        BackupManager {
            inner: Arc::new(BmInner {
                store,
                dir: backup_directory.into(),
                key: backup_key.into(),
                debounce_ms,
                now,
                state: Mutex::new(BackupState { at: latest_at, error: None, running: false }),
                timer: Mutex::new(None),
                closed: AtomicBool::new(false),
            }),
        }
    }
    pub fn state(&self) -> BackupState {
        self.inner.state.lock().unwrap().clone()
    }
    pub fn pending(&self) -> bool {
        self.inner.timer.lock().unwrap().as_ref().map(|t| !t.is_finished()).unwrap_or(false)
    }
    /// 즉시 백업(호출자가 저장소 잠금을 쥐고 있다).
    pub fn backup_now(&self, store: &PcStore) -> Result<BackupRecord> {
        if self.inner.closed.load(Ordering::SeqCst) {
            return fail("closed", "백업 관리자가 닫혔습니다.");
        }
        self.inner.state.lock().unwrap().running = true;
        let r = write_backup(store, &self.inner.dir, &self.inner.key, &self.inner.now);
        let mut st = self.inner.state.lock().unwrap();
        st.running = false;
        match &r {
            Ok(b) => {
                st.at = Some(b.at.clone());
                st.error = None;
            }
            Err(e) => st.error = Some(if e.code == "invalid" { e.message.clone() } else { "백업 폴더의 연결·권한을 확인해 주세요.".into() }),
        }
        r
    }
    /// 잠금을 잡고 즉시 백업.
    pub async fn backup_now_locking(&self) -> Result<BackupRecord> {
        let st = self.inner.store.lock().await;
        self.backup_now(&st)
    }
    pub fn schedule(&self) {
        if self.inner.closed.load(Ordering::SeqCst) {
            return;
        }
        let me = self.clone();
        let mut t = self.inner.timer.lock().unwrap();
        if let Some(h) = t.take() {
            h.abort();
        }
        let ms = self.inner.debounce_ms;
        *t = Some(tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
            // 타이머 표식을 먼저 걷는다(flush 가 같은 일을 두 번 하지 않게).
            let _ = me.inner.timer.lock().unwrap().take();
            let _ = me.backup_now_locking().await;
        }));
    }
    /// 예약된 백업이 있으면 지금 실행(잠금을 잡는다).
    pub async fn flush(&self) -> Option<Result<BackupRecord>> {
        let pending = {
            let mut t = self.inner.timer.lock().unwrap();
            match t.take() {
                Some(h) if !h.is_finished() => {
                    h.abort();
                    true
                }
                _ => false,
            }
        };
        if pending {
            Some(self.backup_now_locking().await)
        } else {
            None
        }
    }
    pub fn close(&self) {
        self.inner.closed.store(true, Ordering::SeqCst);
        if let Some(h) = self.inner.timer.lock().unwrap().take() {
            h.abort();
        }
    }
}
