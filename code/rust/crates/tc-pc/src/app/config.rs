//! PC 원본 모드 설정 (agent/src/pc/app/config.mjs).

use crate::error::{PcError, Result};
use crate::js;
use crate::store::{read_json_file, save_json};
use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf};

pub const DEFAULT_PORT: i64 = 8788;

/// node path.resolve — 상대 경로는 cwd 기준, `.`·`..` 정리, 끝 구분자 제거.
pub fn resolve_path(p: &Path) -> PathBuf {
    let base = if p.is_absolute() { p.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(p) };
    let mut out = PathBuf::new();
    for c in base.components() {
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
fn resolve_s(s: &str) -> String {
    resolve_path(Path::new(s)).display().to_string()
}

pub fn sync_key_ok(s: &str) -> bool {
    s.len() > 7 && s.starts_with("tcsync_") && s[7..].bytes().all(|b| (0x21..=0x7e).contains(&b))
}
pub fn institution_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 40 && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// workspace.mjs 기관주소(value) → (origin, slug).
pub fn institution_url(value: &str) -> std::result::Result<(String, String), String> {
    let u = url::Url::parse(value).map_err(|_| "Invalid URL".to_string())?;
    if u.scheme() != "https" || !u.username().is_empty() || u.password().is_some() {
        return Err("기관의 https 주소를 입력해 주세요.".into());
    }
    let first = u.path().split('/').find(|s| !s.is_empty()).unwrap_or("");
    let slug = percent_decode(first).to_lowercase();
    if slug.is_empty() || slug.contains(['/', '?', '#', '\\']) {
        return Err("기관코드까지 포함한 주소를 입력해 주세요.".into());
    }
    Ok((u.origin().ascii_serialization(), slug))
}
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = vec![];
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (b.get(i + 1).and_then(|c| (*c as char).to_digit(16)), b.get(i + 2).and_then(|c| (*c as char).to_digit(16))) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[derive(Clone, Debug, Default)]
pub struct PcConfig {
    pub institution: String,
    pub institution_name: String,
    pub db: String,
    pub server: String,
    pub sync_key: String,
    pub sync_key_from: String,
    pub pc_install_id: String,
    pub backup_directory: String,
    pub backup_key: String,
    pub excel_directory: String,
    pub web_origin: String,
    pub bridge_token: String,
    pub port: i64,
    pub file: String,
    pub missing: Vec<String>,
    pub problems: Vec<String>,
    pub web_slug: Option<String>,
    pub web_origin_only: Option<String>,
}

/// readConfigFile — 없으면 {}.
pub fn read_config_file(file: &Path) -> Result<Value> {
    match read_json_file(file) {
        Ok(v) => Ok(v.unwrap_or(json!({}))),
        Err(e) => {
            let why = if e.kind() == std::io::ErrorKind::InvalidData { "JSON 형식이 틀립니다(쉼표·따옴표·괄호를 확인하십시오)".to_string() } else { crate::error::io_code(&e).to_string() };
            Err(PcError::new("config", format!("설정 파일을 읽지 못했습니다: {}", why)))
        }
    }
}
pub fn is_pc_mode(raw: &Value) -> bool {
    raw.get("mode").and_then(|v| v.as_str()) == Some("pc")
}
pub fn hostname() -> String {
    hostname::get().map(|h| h.to_string_lossy().into_owned()).unwrap_or_default()
}
/// 결정적 설치 ID: pc- + sha256(hostname|institution|db) 앞 32.
pub fn derive_pc_install_id(institution: &str, db_file: &str) -> String {
    format!("pc-{}", &js::sha256_hex(format!("{}|{}|{}", hostname(), institution, db_file).as_bytes())[..32])
}

pub fn normalize_pc_config(raw: &Value, file: &str, env_sync_key: Option<String>) -> PcConfig {
    let s = |v: Option<&Value>| -> String {
        match v {
            None | Some(Value::Null) => String::new(),
            Some(v) => js::to_js_string(v).trim().to_string(),
        }
    };
    let nested = |a: &str, b: &str| raw.get(a).and_then(|x| x.get(b));
    let abs = |v: Option<&Value>| -> String {
        let t = s(v);
        if t.is_empty() {
            t
        } else {
            resolve_s(&t)
        }
    };
    let or = |a: String, b: String| if a.is_empty() { b } else { a };
    let env = env_sync_key.unwrap_or_default().trim().to_string();
    let mut out = PcConfig {
        institution: s(raw.get("institution")).to_lowercase(),
        institution_name: or(s(raw.get("institutionName")), s(nested("기관", "이름"))),
        db: abs(raw.get("db")),
        server: or(s(raw.get("server")), s(nested("기관", "서버"))),
        sync_key: or(or(s(raw.get("syncKey")), s(nested("기관", "동기화키"))), env.clone()),
        sync_key_from: if !s(raw.get("syncKey")).is_empty() {
            "syncKey".into()
        } else if !s(nested("기관", "동기화키")).is_empty() {
            "기관.동기화키".into()
        } else if !env.is_empty() {
            "env".into()
        } else {
            String::new()
        },
        pc_install_id: s(raw.get("pcInstallId")),
        backup_directory: abs(raw.get("backupDirectory")),
        backup_key: s(raw.get("backupKey")),
        excel_directory: or(abs(raw.get("excelDirectory")), abs(nested("폴더", "경로"))),
        web_origin: or(s(raw.get("webOrigin")), s(nested("기관", "주소"))),
        bridge_token: or(s(raw.get("bridgeToken")), s(nested("연결", "토큰"))),
        port: {
            let int_of = |v: Option<&Value>| v.and_then(|x| x.as_f64()).filter(|f| f.fract() == 0.0).map(|f| f as i64);
            int_of(raw.get("port")).or_else(|| int_of(nested("화면", "포트"))).unwrap_or(DEFAULT_PORT)
        },
        file: file.to_string(),
        ..Default::default()
    };
    if out.institution.is_empty() && !out.web_origin.is_empty() {
        if let Ok((_, slug)) = institution_url(&out.web_origin) {
            out.institution = slug;
        }
    }
    if out.institution.is_empty() {
        out.missing.push("institution".into());
    } else if !institution_ok(&out.institution) {
        out.problems.push("institution 은 영문 소문자·숫자·하이픈 기관 코드여야 합니다.".into());
    }
    if out.db.is_empty() {
        out.missing.push("db".into());
    }
    if out.server.is_empty() {
        out.missing.push("server".into());
    }
    if out.sync_key.is_empty() {
        out.missing.push("syncKey".into());
    } else if !sync_key_ok(&out.sync_key) {
        out.problems.push("syncKey 는 관리 화면에서 발급한 tcsync_ 로 시작하는 값이어야 합니다.".into());
    }
    if out.backup_directory.is_empty() {
        out.missing.push("backupDirectory".into());
    }
    if out.excel_directory.is_empty() {
        out.missing.push("excelDirectory".into());
    }
    if out.web_origin.is_empty() {
        out.missing.push("webOrigin".into());
    } else {
        match institution_url(&out.web_origin) {
            Ok((origin, slug)) => {
                if !out.institution.is_empty() && slug != out.institution {
                    out.problems.push(format!("webOrigin 의 기관코드({})와 institution({})이 다릅니다.", slug, out.institution));
                }
                out.web_slug = Some(slug);
                out.web_origin_only = Some(origin);
            }
            Err(m) => out.problems.push(format!("webOrigin: {}", m)),
        }
    }
    let dirname = |p: &str| Path::new(p).parent().map(|x| x.display().to_string()).unwrap_or_default();
    if !out.db.is_empty() && !out.backup_directory.is_empty() && dirname(&out.db) == out.backup_directory {
        out.problems.push("backupDirectory 는 원본 DB 와 다른 폴더여야 합니다.".into());
    }
    if !out.db.is_empty() && !out.excel_directory.is_empty() && dirname(&out.db) == out.excel_directory {
        out.problems.push("excelDirectory 는 원본 DB 폴더와 달라야 합니다(엑셀이 DB 를 건드리지 않게).".into());
    }
    if out.port < 1 || out.port > 65535 {
        out.problems.push("port 를 확인해 주세요.".into());
    }
    out
}

pub fn random_bridge_token() -> String {
    let mut b = [0u8; 32];
    rand::fill(&mut b[..]);
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, b)
}

/// 파일을 읽어 정규화하고, 비어 있던 pcInstallId·bridgeToken 을 만들어 같은 파일에 저장한다.
pub fn load_pc_config(file: &Path, save: bool) -> Result<PcConfig> {
    let raw = read_config_file(file)?;
    let mut conf = normalize_pc_config(&raw, &file.display().to_string(), std::env::var("TC_SYNC_KEY").ok());
    let mut patch = serde_json::Map::new();
    if conf.pc_install_id.is_empty() && !conf.institution.is_empty() && !conf.db.is_empty() {
        conf.pc_install_id = derive_pc_install_id(&conf.institution, &conf.db);
        patch.insert("pcInstallId".into(), json!(conf.pc_install_id));
    }
    if conf.bridge_token.is_empty() {
        conf.bridge_token = random_bridge_token();
        patch.insert("bridgeToken".into(), json!(conf.bridge_token));
    }
    let had_bom = std::fs::read(file).map(|b| b.starts_with(&[0xef, 0xbb, 0xbf])).unwrap_or(false);
    if save && (!patch.is_empty() || had_bom) {
        let mut m = raw.as_object().cloned().unwrap_or_default();
        for (k, v) in patch {
            m.insert(k, v);
        }
        save_json(file, &Value::Object(m))?;
    }
    Ok(conf)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn url_slug() {
        assert_eq!(institution_url("https://web.example/YH/x").unwrap(), ("https://web.example".into(), "yh".into()));
        assert!(institution_url("http://web.example/yh").is_err());
        assert!(institution_url("https://web.example/").is_err());
    }
}

impl PcConfig {
    /// normalizePcConfig 반환과 같은 모양(키 순서 포함).
    pub fn to_json(&self) -> Value {
        let mut m = serde_json::Map::new();
        for (k, v) in [
            ("mode", json!("pc")), ("institution", json!(self.institution)), ("institutionName", json!(self.institution_name)), ("db", json!(self.db)),
            ("server", json!(self.server)), ("syncKey", json!(self.sync_key)), ("syncKeyFrom", json!(self.sync_key_from)), ("pcInstallId", json!(self.pc_install_id)),
            ("backupDirectory", json!(self.backup_directory)), ("backupKey", json!(self.backup_key)), ("excelDirectory", json!(self.excel_directory)),
            ("webOrigin", json!(self.web_origin)), ("bridgeToken", json!(self.bridge_token)), ("port", json!(self.port)), ("file", json!(self.file)),
            ("missing", json!(self.missing)), ("problems", json!(self.problems)),
        ] {
            m.insert(k.into(), v);
        }
        if let Some(s) = &self.web_slug {
            m.insert("webSlug".into(), json!(s));
        }
        if let Some(s) = &self.web_origin_only {
            m.insert("webOriginOnly".into(), json!(s));
        }
        Value::Object(m)
    }
}
