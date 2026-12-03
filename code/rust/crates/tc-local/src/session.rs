//! 로컬 API 세션 — 같은 PC 의 **다른 OS 계정**이 127.0.0.1 API 로 명부를 보거나 기기를 승인하지 못하게 한다.
//! (agent/src/local-first/session.mjs 와 같은 규칙·같은 토큰 형식)
//!
//! 1. 서비스가 켜질 때마다 32바이트 무작위 열쇠를 만들어 설정 폴더의 `local-session.key` 에 쓴다.
//!    Unix 0600(폴더 0700), Windows 는 현재 사용자+SYSTEM 전용 ACL. 다른 OS 계정은 이 파일을 읽지 못한다.
//! 2. 화면은 프로그램(`--open`)이 연다. 열쇠로 서명한 1회용 실행 토큰을 주소에 붙여
//!    `http://127.0.0.1:<포트>/launch?t=<토큰>` 을 연다. 이미 실행 중이면 두 번째 실행이 열쇠 파일을 읽어 토큰을 만든다.
//! 3. `/launch` 는 토큰(2분 유효·1회용)을 HttpOnly·SameSite=Strict 세션 쿠키로 바꾸고 `/` 로 보낸다.
//! 4. `/api/*` 는 세션 쿠키 또는 `X-TC-Local-Key: <열쇠 파일 내용>`(같은 계정의 로컬 스크립트용)이 있어야 한다.
//!    없으면 401. `/api/status` 만은 세션 없이 `{"configured":…}` 최소 응답(설치 스크립트의 기동 대기용)을 준다.
//! 화면 파일(`/`, `/assets/*`)은 자료가 없으므로 공개다.

use crate::acl::restrict_to_current_user;
use crate::database::{chmod, mkdir_private};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;

pub const KEY_FILE: &str = "local-session.key";
pub const COOKIE: &str = "tc_local_sid";
pub const KEY_HEADER: &str = "x-tc-local-key";
/// 실행 토큰 유효 시간(밀리초).
pub const LAUNCH_TTL_MS: i64 = 120_000;
/// 세션 쿠키 유효 시간(밀리초) — 서비스를 다시 켜면 어차피 모두 무효.
pub const SESSION_TTL_MS: i64 = 12 * 3600 * 1000;
const MAX_SESSIONS: usize = 64;
pub const AUTH_REQUIRED: &str = "이 화면을 연 계정의 세션이 없습니다. 바탕화면의 TodaysConnection Local 바로가기(또는 todaysconnection-local --open)로 화면을 다시 여세요.";
pub const LAUNCH_INVALID: &str = "화면 열기 링크가 만료되었거나 이미 사용되었습니다. 바탕화면의 TodaysConnection Local 바로가기(또는 todaysconnection-local --open)로 다시 여세요.";

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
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
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn mac_input(nonce: &str, exp: i64) -> String {
    format!("tc-launch-v1|{nonce}|{exp}")
}

/// 열쇠(파일 내용 문자열)로 1회용 실행 토큰 `v1.<nonce>.<만료ms>.<mac>` 을 만든다.
pub fn mint_launch_token(key: &str, now: i64) -> String {
    let nonce = URL_SAFE_NO_PAD.encode(crate::crypto::random_bytes::<16>());
    let exp = now + LAUNCH_TTL_MS;
    let mac = URL_SAFE_NO_PAD.encode(hmac_sha256(key.as_bytes(), mac_input(&nonce, exp).as_bytes()));
    format!("v1.{nonce}.{exp}.{mac}")
}

/// 설정 파일 옆 열쇠 파일 경로.
pub fn key_file_for(config_file: &str) -> String {
    let win = cfg!(windows);
    crate::jsutil::join(&crate::jsutil::dirname(config_file, win), KEY_FILE, win)
}

/// 이미 실행 중인 서비스의 열쇠를 읽는다(같은 OS 계정만 읽을 수 있다).
pub fn read_key(key_file: &str) -> Option<String> {
    let s = std::fs::read_to_string(key_file).ok()?;
    let s = s.trim().to_string();
    if s.len() >= 43 {
        Some(s)
    } else {
        None
    }
}

/// 새 열쇠를 만들어 소유자 전용 파일로 쓴다. 돌려주는 값: (열쇠, 권한 경고).
pub fn write_new_key(key_file: &str) -> std::io::Result<(String, Option<String>)> {
    let win = cfg!(windows);
    mkdir_private(&crate::jsutil::dirname(key_file, win))?;
    let key = URL_SAFE_NO_PAD.encode(crate::crypto::random_bytes::<32>());
    let temp = format!("{key_file}.{}.tmp", crate::crypto::id());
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
        let warning = restrict_to_current_user(&temp, false);
        f.write_all(key.as_bytes())?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&temp, key_file)?;
        chmod(key_file, 0o600)?;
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
    #[cfg_attr(not(test), allow(dead_code))]
    pub key_file: String,
    pub warning: Option<String>,
    inner: Mutex<Inner>,
}

impl Auth {
    pub fn create(key_file: String) -> std::io::Result<Auth> {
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
        if *v != "v1" || nonce.is_empty() || nonce.len() > 64 {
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
        let sid = URL_SAFE_NO_PAD.encode(crate::crypto::random_bytes::<32>());
        inner.sessions.insert(sid.clone(), now + SESSION_TTL_MS);
        Some(sid)
    }

    /// 요청 헤더(Cookie 또는 X-TC-Local-Key)가 이 서비스의 세션인지.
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
pub fn launch_url(base: &str, key: Option<&str>) -> String {
    match key {
        Some(k) => format!("{base}/launch?t={}", mint_launch_token(k, now_ms())),
        None => base.to_string(),
    }
}

pub fn set_cookie_value(sid: &str) -> String {
    format!("{COOKIE}={sid}; Path=/; HttpOnly; SameSite=Strict")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_rfc4231_case2() {
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    }

    fn auth() -> (Auth, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("tc-sess-{}", crate::crypto::id()));
        let a = Auth::create(dir.join(KEY_FILE).to_string_lossy().into_owned()).unwrap();
        (a, dir)
    }

    #[test]
    fn launch_token_single_use_expiry_and_forgery() {
        let (a, dir) = auth();
        let now = 1_700_000_000_000;
        let t = mint_launch_token(a.key(), now);
        let sid = a.redeem(&t, now + 1000).expect("유효 토큰");
        assert!(a.check(Some(&format!("x=1; {COOKIE}={sid}")), None, now + 2000));
        // 1회용: 같은 토큰을 다시 쓰면 거절.
        assert!(a.redeem(&t, now + 1500).is_none());
        // 만료.
        let t2 = mint_launch_token(a.key(), now);
        assert!(a.redeem(&t2, now + LAUNCH_TTL_MS + 1).is_none());
        // 다른 열쇠(= 열쇠 파일을 못 읽는 다른 OS 계정이 지어낸 값)로 만든 토큰은 거절.
        let forged = mint_launch_token("A".repeat(43).as_str(), now);
        assert!(a.redeem(&forged, now + 10).is_none());
        // 만료 시각을 늘리려고 고친 토큰은 서명이 맞지 않는다.
        let t3 = mint_launch_token(a.key(), now);
        let mut p: Vec<String> = t3.split('.').map(String::from).collect();
        p[2] = (now + 3_600_000).to_string();
        assert!(a.redeem(&p.join("."), now + 10).is_none());
        assert!(a.redeem("garbage", now).is_none());
        // 지어낸 세션 쿠키·틀린 열쇠 헤더는 거절, 맞는 열쇠 헤더는 통과.
        assert!(!a.check(Some(&format!("{COOKIE}=forged")), None, now));
        assert!(!a.check(None, Some("wrong"), now));
        assert!(a.check(None, Some(a.key()), now));
        // 세션 만료.
        assert!(!a.check(Some(&format!("{COOKIE}={sid}")), None, now + 1000 + SESSION_TTL_MS + 1));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn key_rotates_on_each_start_and_old_sessions_die() {
        let (a, dir) = auth();
        let now = 1_700_000_000_000;
        let sid = a.redeem(&mint_launch_token(a.key(), now), now).unwrap();
        let b = Auth::create(a.key_file.clone()).unwrap();
        assert_ne!(a.key(), b.key());
        assert_eq!(read_key(&b.key_file).as_deref(), Some(b.key()));
        assert!(!b.check(Some(&format!("{COOKIE}={sid}")), None, now));
        assert!(b.redeem(&mint_launch_token(a.key(), now), now).is_none());
        std::fs::remove_dir_all(dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn key_file_owner_only_on_unix() {
        use std::os::unix::fs::PermissionsExt;
        let (a, dir) = auth();
        let mode = std::fs::metadata(&a.key_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "열쇠 파일은 소유자만 읽고 쓴다");
        let dmode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dmode, 0o700, "새로 만든 설정 폴더는 소유자 전용");
        std::fs::remove_dir_all(dir).ok();
    }
}
