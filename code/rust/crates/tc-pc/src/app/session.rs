//! PC 원본 화면 세션 — 같은 PC 의 **다른 OS 계정**이 127.0.0.1 화면 API 로 회원 자료·연결코드를 보거나
//! 상태를 바꾸지(동기화·충돌 선택·삭제 결정·학기 정리·끄기) 못하게 한다.
//! tc-local(rust/crates/tc-local/src/session.rs)·agent/src/local-first/session.mjs 와 **같은 규칙·같은 토큰 형식**
//! (v1.<nonce>.<만료ms>.<HMAC-SHA256>, 2분·1회용). tc-local 은 실행 크레이트(lib 없음)라 의존하지 않고 옮겨 적었다.
//! 다른 점: 열쇠 파일 `pc-session.key`, 쿠키 `tc_pc_sid` — 쿠키는 포트를 가리지 않으므로(127.0.0.1:8788/8789 가 같은 쿠키 통)
//! local-first 와 이름이 겹치면 서로 덮어쓴다. JS 판: agent/src/pc/app/session.mjs.
//!
//! 1. 프로그램이 켜질 때마다(단일 인스턴스 잠금을 잡은 뒤) 32바이트 무작위 열쇠를 설정 파일 옆 `pc-session.key` 에 쓴다.
//!    Unix 0600, Windows 는 현재 사용자+SYSTEM 전용 ACL(icacls). 다른 OS 계정은 이 파일을 읽지 못한다.
//! 2. 화면은 프로그램(`--open`)이 연다: `http://127.0.0.1:<포트>/launch?t=<토큰>` ([`screen_base`]).
//!    ★ localhost 가 아니다 — 브라우저는 localhost 를 [::1] 먼저 붙는데 화면은 127.0.0.1 에 열리므로, 다른 OS 계정이
//!    [::1]:<포트> 를 먼저 잡으면 토큰을 가로챈다(2026-11-25 적대 검증). web.rs listen 은 [::1]:<포트> 도 잡아 자리를 막는다.
//!    쿠키는 Domain 없이(host-only) 127.0.0.1 에 붙고, `/launch` 는 상대 경로 `/` 로 보내므로 같은 호스트에 남는다.
//!    이미 실행 중이면 두 번째 실행이 열쇠 파일을 읽어 토큰을 만든다.
//! 3. `/launch` 는 토큰을 HttpOnly·SameSite=Strict 세션 쿠키로 바꾸고 `/` 로 보낸다.
//! 4. `/api/*` 와 화면 첫 장(`/`·`/index.html`)은 세션 쿠키 또는 `X-TC-Local-Key: <열쇠 파일 내용>`
//!    (같은 계정의 설치·제거 스크립트용)이 있어야 한다. 없으면 401. 나머지 정적 파일(css·js·그림)은 자료가 없어 공개.
//!    `/bridge/*` 는 지금처럼 Bearer(연결코드) — 연결코드는 세션이 있어야 보이는 /api/state 에만 나온다.
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const KEY_FILE: &str = "pc-session.key";
pub const COOKIE: &str = "tc_pc_sid";
pub const KEY_HEADER: &str = "x-tc-local-key";
pub const LAUNCH_TTL_MS: i64 = 120_000;
pub const SESSION_TTL_MS: i64 = 12 * 3600 * 1000;
const MAX_SESSIONS: usize = 64;
pub const AUTH_REQUIRED: &str = "이 화면을 연 계정의 세션이 없습니다. PC 원본 프로그램을 켠 Windows 계정에서 바탕화면의 오늘의연결 화면 열기 바로가기(또는 오늘의연결-동기화.exe --open)로 화면을 다시 여세요.";
pub const LAUNCH_INVALID: &str = "화면 열기 링크가 만료되었거나 이미 사용되었습니다. 바탕화면의 오늘의연결 화면 열기 바로가기(또는 오늘의연결-동기화.exe --open)로 다시 여세요.";

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    rand::fill(&mut b[..]);
    b
}

pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let inner = Sha256::new().chain_update(ipad).chain_update(msg).finalize();
    Sha256::new().chain_update(opad).chain_update(inner).finalize().into()
}

/// 길이가 같을 때 끝까지 비교(시간차로 값을 짐작하지 못하게).
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn mac_input(nonce: &str, exp: i64) -> String {
    format!("tc-launch-v1|{nonce}|{exp}")
}

/// 열쇠(파일 내용 문자열)로 1회용 실행 토큰 `v1.<nonce>.<만료ms>.<mac>` 을 만든다.
pub fn mint_launch_token(key: &str, now: i64) -> String {
    let nonce = URL_SAFE_NO_PAD.encode(random::<16>());
    let exp = now + LAUNCH_TTL_MS;
    let mac = URL_SAFE_NO_PAD.encode(hmac_sha256(key.as_bytes(), mac_input(&nonce, exp).as_bytes()));
    format!("v1.{nonce}.{exp}.{mac}")
}

/// 설정 파일 옆 열쇠 파일 경로.
pub fn key_file_for(config_file: &Path) -> PathBuf {
    match config_file.parent() {
        Some(d) if !d.as_os_str().is_empty() => d.join(KEY_FILE),
        _ => PathBuf::from(KEY_FILE),
    }
}

/// 이미 실행 중인 프로그램의 열쇠(같은 OS 계정만 읽을 수 있다).
pub fn read_key(key_file: &Path) -> Option<String> {
    let s = std::fs::read_to_string(key_file).ok()?;
    let s = s.trim().to_string();
    if s.len() >= 43 {
        Some(s)
    } else {
        None
    }
}

/// Windows: 현재 사용자(SID)+SYSTEM 만 전체 권한, 상속 끊기(agent/src/local-first/acl.mjs 와 같은 icacls 순서 —
/// 먼저 부여, 성공했을 때만 상속 제거). 다른 OS 는 할 일 없음. 돌려주는 값: 경고 문구.
#[cfg(not(windows))]
fn restrict_to_current_user(_file: &Path) -> Option<String> {
    None
}
#[cfg(windows)]
fn restrict_to_current_user(file: &Path) -> Option<String> {
    use std::os::windows::process::CommandExt;
    let run = |prog: &str, args: &[&std::ffi::OsStr]| -> Option<String> {
        let out = std::process::Command::new(prog).args(args).creation_flags(0x08000000).output().ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
    };
    let os = |s: &str| std::ffi::OsString::from(s);
    let who = run("whoami", &[&os("/user"), &os("/fo"), &os("csv"), &os("/nh")]);
    let sid = who.and_then(|t| regex::Regex::new(r"\bS-1-\d+(?:-\d+)+").ok()?.find(&t).map(|m| m.as_str().to_string()));
    let Some(sid) = sid else { return Some("현재 Windows 사용자를 확인하지 못해 화면 열쇠 파일 권한을 좁히지 않았습니다. 설치 폴더 접근 권한을 직접 확인해 주세요.".into()) };
    let (g1, g2) = (os(&format!("*{sid}:F")), os("*S-1-5-18:F"));
    let f = file.as_os_str();
    if run("icacls", &[f, &os("/grant:r"), &g1, &os("/grant:r"), &g2]).is_none() || run("icacls", &[f, &os("/inheritance:r")]).is_none() {
        return Some("화면 열쇠 파일의 Windows 권한을 좁히지 못했습니다(공유 폴더·NAS 등). 설치 폴더에 접근할 수 있는 사람을 직접 제한해 주세요.".into());
    }
    None
}

/// 새 열쇠를 만들어 소유자 전용 파일로 쓴다. 돌려주는 값: (열쇠, 권한 경고).
pub fn write_new_key(key_file: &Path) -> std::io::Result<(String, Option<String>)> {
    if let Some(d) = key_file.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(d)?;
    }
    let key = URL_SAFE_NO_PAD.encode(random::<32>());
    let temp = PathBuf::from(format!("{}.{}.tmp", key_file.display(), uuid::Uuid::new_v4()));
    let r = (|| {
        use std::io::Write;
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        let mut f = o.open(&temp)?;
        // Windows: 내용을 쓰기 전에 빈 파일의 ACL 부터 좁힌다(상속 권한으로 잠깐이라도 읽히지 않게).
        let warning = restrict_to_current_user(&temp);
        f.write_all(key.as_bytes())?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&temp, key_file)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(key_file, std::fs::Permissions::from_mode(0o600))?;
        }
        Ok(warning)
    })();
    let _ = std::fs::remove_file(&temp);
    r.map(|w| (key, w))
}

struct Inner {
    used_nonces: HashMap<String, i64>,
    sessions: HashMap<String, i64>,
}

pub struct Auth {
    key: String,
    pub key_file: PathBuf,
    pub warning: Option<String>,
    inner: Mutex<Inner>,
}

impl Auth {
    pub fn create(key_file: PathBuf) -> std::io::Result<Auth> {
        let (key, warning) = write_new_key(&key_file)?;
        Ok(Auth { key, key_file, warning, inner: Mutex::new(Inner { used_nonces: HashMap::new(), sessions: HashMap::new() }) })
    }
    pub fn key(&self) -> &str {
        &self.key
    }
    fn inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }
    /// 실행 토큰을 검사하고, 맞으면 쓰인 것으로 표시한 뒤 새 세션 id 를 돌려준다.
    pub fn redeem(&self, token: &str, now: i64) -> Option<String> {
        let parts: Vec<&str> = token.split('.').collect();
        let [v, nonce, exp, mac] = parts.as_slice() else { return None };
        if *v != "v1" || nonce.is_empty() || nonce.len() > 64 || exp.is_empty() || !exp.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let exp: i64 = exp.parse().ok()?;
        let mac = URL_SAFE_NO_PAD.decode(mac).ok()?;
        let want = hmac_sha256(self.key.as_bytes(), mac_input(nonce, exp).as_bytes());
        if !ct_eq(&mac, &want) || exp <= now || exp > now + LAUNCH_TTL_MS + 5_000 {
            return None;
        }
        let mut inner = self.inner();
        inner.used_nonces.retain(|_, e| *e > now);
        if inner.used_nonces.contains_key(*nonce) {
            return None;
        }
        inner.used_nonces.insert(nonce.to_string(), exp);
        inner.sessions.retain(|_, e| *e > now);
        if inner.sessions.len() >= MAX_SESSIONS {
            if let Some(oldest) = inner.sessions.iter().min_by_key(|(_, e)| **e).map(|(k, _)| k.clone()) {
                inner.sessions.remove(&oldest);
            }
        }
        let sid = URL_SAFE_NO_PAD.encode(random::<32>());
        inner.sessions.insert(sid.clone(), now + SESSION_TTL_MS);
        Some(sid)
    }
    /// 요청 헤더(Cookie 또는 X-TC-Local-Key)가 이 프로그램의 세션인지.
    pub fn check(&self, cookie_header: Option<&str>, key_header: Option<&str>, now: i64) -> bool {
        if let Some(k) = key_header {
            if ct_eq(k.trim().as_bytes(), self.key.as_bytes()) {
                return true;
            }
        }
        let Some(cookies) = cookie_header else { return false };
        let inner = self.inner();
        for c in cookies.split(';') {
            if let Some((name, value)) = c.trim().split_once('=') {
                if name.trim() == COOKIE {
                    let value = value.trim();
                    if inner.sessions.iter().any(|(sid, exp)| *exp > now && ct_eq(sid.as_bytes(), value.as_bytes())) {
                        return true;
                    }
                }
            }
        }
        false
    }
    pub fn check_now(&self, cookie_header: Option<&str>, key_header: Option<&str>) -> bool {
        self.check(cookie_header, key_header, now_ms())
    }
    pub fn redeem_now(&self, token: &str) -> Option<String> {
        self.redeem(token, now_ms())
    }
}

/// 브라우저로 열 주소: 열쇠가 있으면 1회용 실행 토큰을 붙인다.
/// 화면 주소 — 늘 127.0.0.1(위 2 참고). main.rs 의 실행 링크·안내 문구가 이것을 쓴다(JS session.mjs screenBase).
pub fn screen_base(port: impl std::fmt::Display) -> String {
    format!("http://127.0.0.1:{}", port)
}

pub fn launch_url(base: &str, key: Option<&str>) -> String {
    match key {
        Some(k) => format!("{base}/launch?t={}", mint_launch_token(k, now_ms())),
        None => base.to_string(),
    }
}

pub fn set_cookie_value(sid: &str) -> String {
    format!("{COOKIE}={sid}; Path=/; HttpOnly; SameSite=Strict")
}

/// 기본 브라우저로 연다(tc-local open_browser 와 같다).
pub fn open_browser(url: &str) {
    let mut cmd = if cfg!(windows) {
        let mut c = std::process::Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", url]);
        c
    } else if cfg!(target_os = "macos") {
        let mut c = std::process::Command::new("open");
        c.arg(url);
        c
    } else {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(url);
        c
    };
    cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000 | 0x00000008); // CREATE_NO_WINDOW | DETACHED_PROCESS
    }
    let _ = cmd.spawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 실행 링크·안내 주소는 127.0.0.1 — localhost 는 브라우저가 [::1] 먼저 붙어 다른 계정이 가로챌 수 있다.
    #[test]
    fn screen_base_is_ipv4_loopback() {
        assert_eq!(screen_base(8788), "http://127.0.0.1:8788");
        assert!(launch_url(&screen_base(8788), Some("k")).starts_with("http://127.0.0.1:8788/launch?t=v1."));
    }

    #[test]
    fn hmac_rfc4231_case2() {
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    }

    fn auth() -> (Auth, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let a = Auth::create(dir.path().join("설정").join(KEY_FILE)).unwrap();
        (a, dir)
    }

    #[test]
    fn launch_token_single_use_expiry_and_forgery() {
        let (a, _d) = auth();
        let now = 1_700_000_000_000;
        let t = mint_launch_token(a.key(), now);
        let sid = a.redeem(&t, now + 1000).expect("유효 토큰");
        assert!(a.check(Some(&format!("x=1; {COOKIE}={sid}")), None, now + 2000));
        assert!(a.redeem(&t, now + 1500).is_none(), "1회용");
        let t2 = mint_launch_token(a.key(), now);
        assert!(a.redeem(&t2, now + LAUNCH_TTL_MS + 1).is_none(), "만료");
        let forged = mint_launch_token(&"A".repeat(43), now);
        assert!(a.redeem(&forged, now + 10).is_none(), "다른 열쇠로 지어낸 토큰");
        let t3 = mint_launch_token(a.key(), now);
        let mut p: Vec<String> = t3.split('.').map(String::from).collect();
        p[2] = (now + 3_600_000).to_string();
        assert!(a.redeem(&p.join("."), now + 10).is_none(), "만료 시각 고침");
        assert!(a.redeem("garbage", now).is_none());
        assert!(!a.check(Some(&format!("{COOKIE}=forged")), None, now), "지어낸 쿠키");
        assert!(!a.check(Some(&format!("tc_local_sid={sid}")), None, now), "다른 프로그램 쿠키 이름");
        assert!(!a.check(None, Some("wrong"), now));
        assert!(a.check(None, Some(a.key()), now));
        assert!(!a.check(Some(&format!("{COOKIE}={sid}")), None, now + 1000 + SESSION_TTL_MS + 1), "세션 만료");
    }

    #[test]
    fn key_rotates_on_each_start_and_old_sessions_die() {
        let (a, _d) = auth();
        let now = 1_700_000_000_000;
        let sid = a.redeem(&mint_launch_token(a.key(), now), now).unwrap();
        let b = Auth::create(a.key_file.clone()).unwrap();
        assert_ne!(a.key(), b.key());
        assert_eq!(read_key(&b.key_file).as_deref(), Some(b.key()));
        assert!(!b.check(Some(&format!("{COOKIE}={sid}")), None, now));
        assert!(b.redeem(&mint_launch_token(a.key(), now), now).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn key_file_owner_only_on_unix() {
        use std::os::unix::fs::PermissionsExt;
        let (a, _d) = auth();
        let mode = std::fs::metadata(&a.key_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "열쇠 파일은 소유자만 읽고 쓴다");
    }
}
