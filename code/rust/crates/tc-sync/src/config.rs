//! workspace.mjs + settings.mjs — config.json 읽기·저장, 기관 연결 저장, 화면에서 바꿀 수 있는 설정.
use crate::js::{self, Obj};
use crate::paths;
use anyhow::{anyhow, bail};
use base64::Engine;
use regex::Regex;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf, MAIN_SEPARATOR};
use std::sync::LazyLock;

pub const EDIT_FILES: [&str; 5] = ["현재출석.xlsx", "수업.csv", "참여자.csv", "출결.csv", "읽어주세요.txt"];
const MARK: &str = ".오늘의연결-기관.json";

static KEY_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^tcsync_[\x21-\x7e]+$").unwrap());

pub fn ready(conf: &Value) -> bool {
    let key = js::path(conf, &["기관", "동기화키"]).filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_default();
    KEY_RE.is_match(&key) && js::path_truthy(conf, &["폴더", "경로"])
}

pub fn random_token() -> String {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).expect("난수");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

/// 설정저장 — 임시 파일(+uuid) 에 쓰고 이름 바꾸기
pub fn save(conf: &Value, file: &Path) -> anyhow::Result<()> {
    if let Some(d) = file.parent() { fs::create_dir_all(d)?; }
    let tmp = PathBuf::from(format!("{}.{}.tmp", file.display(), uuid::Uuid::new_v4()));
    let r = (|| -> anyhow::Result<()> {
        write_private(&tmp, js::pretty(conf).as_bytes())?;
        fs::rename(&tmp, file)?;
        Ok(())
    })();
    let _ = fs::remove_file(&tmp);
    r
}

fn write_private(p: &Path, data: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(p)?;
        f.write_all(data)
    }
    #[cfg(not(unix))]
    { fs::write(p, data) }
}

fn sub<'a>(m: &'a mut Obj, k: &str) -> &'a mut Obj {
    // `m[k] ??= {}` (객체가 아닌 값은 객체로 바꾼다 — JS 는 여기서 TypeError)
    let need = !matches!(m.get(k), Some(Value::Object(_)));
    if need {
        let was_nullish = matches!(m.get(k), None | Some(Value::Null));
        if was_nullish || !m.get(k).map(|v| v.is_object()).unwrap_or(false) { m.insert(k.into(), js::obj()); }
    }
    m.get_mut(k).unwrap().as_object_mut().unwrap()
}

/// 설정불러오기
pub fn load(file: &Path) -> anyhow::Result<Value> {
    let mut conf = js::obj();
    match fs::read(file) {
        Ok(b) => {
            let s = String::from_utf8_lossy(&b);
            let s = s.strip_prefix('\u{FEFF}').unwrap_or(&s);
            match serde_json::from_str::<Value>(s) {
                Ok(v @ Value::Object(_)) => conf = v,
                Ok(_) => {}
                Err(_) => bail!("설정 파일을 읽지 못했습니다. 기존 파일을 확인해 주세요."),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => bail!("설정 파일을 읽지 못했습니다. 기존 파일을 확인해 주세요."),
    }
    {
        let m = conf.as_object_mut().unwrap();
        let g = sub(m, "기관");
        let srv = g.get("서버").filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_default().trim().to_string();
        g.insert("서버".into(), Value::String(srv));
        let key = g.get("동기화키").filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_default().trim().to_string();
        g.insert("동기화키".into(), Value::String(key));
        let f = sub(m, "폴더");
        if !f.get("경로").map(js::truthy).unwrap_or(false) {
            f.insert("경로".into(), Value::String(paths::home_dir().join("오늘의연결").join("자료").to_string_lossy().into_owned()));
        }
        if !f.get("회원명부").map(js::truthy).unwrap_or(false) {
            f.insert("회원명부".into(), Value::String("회원명부.csv".into()));
        }
        if matches!(m.get("문자"), None | Some(Value::Null)) {
            m.insert("문자".into(), json!({"사용": false, "모의발송": true}));
        }
        let c = sub(m, "연결");
        if !c.get("토큰").map(js::truthy).unwrap_or(false) {
            c.insert("토큰".into(), Value::String(random_token()));
        }
    }
    save(&conf, file)?;
    Ok(conf)
}

/// encodeURIComponent
pub fn encode_uri_component(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { o.push(b as char); } else { o.push_str(&format!("%{:02X}", b)); }
    }
    o
}

fn decode_uri_component(s: &str) -> anyhow::Result<String> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let h = s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()).ok_or_else(|| anyhow!("URI malformed"))?;
            out.push(h);
            i += 3;
        } else { out.push(b[i]); i += 1; }
    }
    String::from_utf8(out).map_err(|_| anyhow!("URI malformed"))
}

pub struct Address { pub origin: String, pub slug: String, pub url: String }

fn js_url(value: &str) -> anyhow::Result<url::Url> {
    url::Url::parse(value).map_err(|_| anyhow!("Invalid URL"))
}

/// 기관주소
pub fn org_address(value: &str) -> anyhow::Result<Address> {
    let u = js_url(value)?;
    if u.scheme() != "https" || !u.username().is_empty() || u.password().is_some() { bail!("기관의 https 주소를 입력해 주세요."); }
    let first = u.path().split('/').find(|s| !s.is_empty()).unwrap_or("");
    let slug = decode_uri_component(first)?.to_lowercase();
    if slug.is_empty() || slug.contains(['/', '?', '#', '\\']) { bail!("기관코드까지 포함한 주소를 입력해 주세요."); }
    let origin = u.origin().ascii_serialization();
    Ok(Address { url: format!("{}/{}", origin, encode_uri_component(&slug)), origin, slug })
}

/// 서버주소
pub fn server_address(value: &str) -> anyhow::Result<String> {
    if value.is_empty() { bail!("기관 서버(API) 주소를 입력해 주세요. 기관 운영 담당자에게 받은 https:// 주소입니다."); }
    let u = js_url(value).map_err(|_| anyhow!("기관 서버(API) 주소를 https:// 로 시작하는 전체 주소로 입력해 주세요."))?;
    if u.scheme() != "https" || !u.username().is_empty() || u.password().is_some() {
        bail!("기관 서버(API) 주소를 https:// 로 시작하는 전체 주소로 입력해 주세요.");
    }
    Ok(u.origin().ascii_serialization())
}

/// 폴더선택 — Windows 폴더 고르기 창(PowerShell)
pub async fn pick_folder() -> anyhow::Result<String> {
    if !cfg!(windows) { bail!("이 기기에서는 폴더의 전체 경로를 입력해 주세요."); }
    let script = "Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='오늘의연결 자료 폴더'; if($d.ShowDialog() -eq 'OK'){[Console]::OutputEncoding=[Text.Encoding]::UTF8; Write-Output $d.SelectedPath}";
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let enc = base64::engine::general_purpose::STANDARD.encode(utf16);
    let mut cmd = tokio::process::Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-STA", "-EncodedCommand", &enc]);
    #[cfg(windows)]
    { cmd.creation_flags(0x0800_0000); }
    let out = tokio::time::timeout(std::time::Duration::from_secs(120), cmd.output()).await
        .map_err(|_| anyhow!("Command failed: powershell.exe (timeout)"))??;
    if !out.status.success() { bail!("Command failed: powershell.exe\n{}", String::from_utf8_lossy(&out.stderr)); }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn starts_with_dir(a: &str, b: &str) -> bool {
    a.starts_with(&format!("{}{}", b, MAIN_SEPARATOR))
}

fn realpath(p: &Path) -> std::io::Result<String> {
    fs::canonicalize(p).map(|x| x.to_string_lossy().into_owned())
}

/// 연결저장 — verify 는 서버에 기관을 묻는다(연결확인).
pub async fn save_connection<F, Fut>(conf: &mut Value, input: &Value, verify: F, file: &Path) -> anyhow::Result<Value>
where
    F: Fn(Value) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<Value>>,
{
    let mut next = conf.clone();
    let address = org_address(js::s_truthy(input, "주소").trim())?;
    let key = {
        let a = js::s_truthy(input, "동기화키");
        let a = if a.is_empty() { js::path(conf, &["기관", "동기화키"]).filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_default() } else { a };
        a.trim().to_string()
    };
    if !KEY_RE.is_match(&key) { bail!("관리 화면에서 발급받은 동기화 키를 입력해 주세요."); }
    let dir = js::s_truthy(input, "폴더").trim().to_string();
    if !paths::is_absolute(Path::new(&dir)) { bail!("자료 폴더의 전체 경로를 입력해 주세요."); }
    let srv_in = {
        let a = js::s_truthy(input, "서버");
        if a.is_empty() { js::path(conf, &["기관", "서버"]).filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_default() } else { a }
    };
    let server = server_address(srv_in.trim())?;
    let name = {
        let a = js::s_truthy(input, "이름");
        let a = if a.is_empty() { js::path(conf, &["기관", "이름"]).filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_else(|| "오늘의연결".into()) } else { a };
        a.trim().to_string()
    };
    {
        let nm = next.as_object_mut().unwrap();
        let mut g = nm.get("기관").and_then(|v| v.as_object()).cloned().unwrap_or_default();
        g.insert("이름".into(), Value::String(name));
        g.insert("주소".into(), Value::String(address.url.clone()));
        g.insert("서버".into(), Value::String(server));
        g.insert("동기화키".into(), Value::String(key.clone()));
        nm.insert("기관".into(), Value::Object(g));
    }
    let identity = verify(next.clone()).await?;
    let id_slug = js::tpl(&identity, "slug");
    if id_slug != address.slug { bail!("기관 주소와 동기화 키의 기관이 다릅니다."); }
    let conn_slug = js::path(conf, &["연결", "slug"]).filter(|v| js::truthy(v)).map(js::to_str);
    let old_key = js::path(conf, &["기관", "동기화키"]).map(js::to_str).unwrap_or_default();
    if conn_slug.is_none() && ready(conf) && old_key != key {
        let previous = verify(conf.clone()).await?;
        if js::tpl(&previous, "slug") != id_slug { bail!("기존 자료와 다른 기관으로 변경할 수 없습니다."); }
    }
    if let Some(s) = &conn_slug {
        if *s != id_slug { bail!("다른 기관으로 변경할 수 없습니다. 해당 기관 전용 PC 설정을 사용해 주세요."); }
    }
    let target = paths::resolve(Path::new(&dir));
    let target_s = target.to_string_lossy().into_owned();
    let old_v = js::path(conf, &["폴더", "경로"]).filter(|v| js::truthy(v)).map(js::to_str);
    let old = old_v.map(|o| paths::resolve(Path::new(&o)));
    let old_s = old.as_ref().map(|o| o.to_string_lossy().into_owned());
    if let Some(o) = &old_s {
        if target_s != *o && (starts_with_dir(&target_s, o) || starts_with_dir(o, &target_s)) { bail!("기존 자료 폴더의 상위·하위 폴더는 선택할 수 없습니다."); }
    }
    fs::create_dir_all(&target)?;
    let real_target = realpath(&target)?;
    let real_old = match &old {
        Some(o) => match realpath(o) {
            Ok(r) => Some(r),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        },
        None => None,
    };
    if let Some(ro) = &real_old {
        if real_target != *ro && (starts_with_dir(&real_target, ro) || starts_with_dir(ro, &real_target)) { bail!("기존 자료 폴더와 겹치는 경로입니다."); }
    }
    let probe = target.join(format!(".쓰기확인-{}", uuid::Uuid::new_v4()));
    fs::OpenOptions::new().write(true).create_new(true).open(&probe)?;
    fs::remove_file(&probe)?;
    let mark: Option<Value> = match fs::read(target.join(MARK)) {
        Ok(b) => Some(serde_json::from_slice(&b).map_err(|_| anyhow!("폴더의 기관 정보를 읽지 못했습니다."))?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => bail!("폴더의 기관 정보를 읽지 못했습니다."),
    };
    if let Some(m) = &mark {
        if js::tpl(m, "slug") != id_slug { bail!("다른 기관의 자료 폴더입니다."); }
    }
    let contents = fs::read_dir(&target)?.count();
    if Some(&real_target) != real_old.as_ref() && contents > 0 { bail!("폴더 변경 시 빈 폴더를 선택해 주세요. 기존 자료를 자동으로 복사합니다."); }
    let mut copied: Vec<String> = Vec::new();
    let res: anyhow::Result<Value> = (|| {
        if let (Some(ro), Some(o)) = (&real_old, &old) {
            if real_target != *ro {
                let mut names: Vec<String> = fs::read_dir(o)?.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
                names.sort();
                for name in names {
                    let st = fs::symlink_metadata(o.join(&name))?;
                    if !st.is_file() { bail!("자료 폴더에 하위 폴더나 링크가 있습니다. 원본을 확인해 주세요."); }
                    let mut src = fs::File::open(o.join(&name))?;
                    let mut dst = fs::OpenOptions::new().write(true).create_new(true).open(target.join(&name))?;
                    std::io::copy(&mut src, &mut dst)?;
                    copied.push(name);
                }
            }
        }
        let roster_name = paths::basename(&js::path(conf, &["폴더", "회원명부"]).filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_else(|| "회원명부.csv".into()));
        let roster = target.join(&roster_name);
        match fs::OpenOptions::new().write(true).create_new(true).open(&roster) {
            Ok(mut f) => {
                use std::io::Write;
                f.write_all("\u{FEFF}회원번호,이름,전화번호,수신거부\r\n".as_bytes())?;
                copied.push(roster_name.clone());
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
        if mark.is_none() {
            let body = js::compact(&json!({"slug": identity.get("slug").cloned().unwrap_or(Value::Null)}));
            if copied.iter().any(|c| c == MARK) {
                fs::write(target.join(MARK), body)?;
            } else {
                use std::io::Write;
                let mut f = fs::OpenOptions::new().write(true).create_new(true).open(target.join(MARK))?;
                f.write_all(body.as_bytes())?;
                copied.push(MARK.into());
            }
        }
        let nm = next.as_object_mut().unwrap();
        let mut f = nm.get("폴더").and_then(|v| v.as_object()).cloned().unwrap_or_default();
        f.insert("경로".into(), Value::String(target_s.clone()));
        nm.insert("폴더".into(), Value::Object(f));
        let mut c = nm.get("연결").and_then(|v| v.as_object()).cloned().unwrap_or_default();
        c.insert("slug".into(), identity.get("slug").cloned().unwrap_or(Value::Null));
        let same = Some(&real_target) == real_old.as_ref();
        let keep_tok = c.get("토큰").filter(|v| js::truthy(v)).cloned();
        let tok = if same { keep_tok.unwrap_or_else(|| Value::String(random_token())) } else { Value::String(random_token()) };
        c.insert("토큰".into(), tok);
        nm.insert("연결".into(), Value::Object(c));
        save(&next, file)?;
        Ok(json!({"폴더": target_s, "복사됨": real_old.is_some() && Some(&real_target) != real_old.as_ref()}))
    })();
    match res {
        Ok(v) => { *conf = next; Ok(v) }
        Err(e) => {
            for name in copied.iter().rev() { let _ = fs::remove_file(target.join(name)); }
            Err(e)
        }
    }
}

// ── settings.mjs ─────────────────────────────────────────────────────

fn allowed(path: &str, v: &Value) -> Option<bool> {
    let int_in = |lo: f64, hi: f64| js::is_integer(v) && { let f = v.as_f64().unwrap(); f >= lo && f <= hi };
    Some(match path {
        "문자.사용" | "문자.모의발송" | "문자.자동발송.사용" | "문자.자동발송.로컬정지" => v.is_boolean(),
        "문자.기본문구" => v.as_str().map(|s| s.trim().encode_utf16().count() >= 5 && s.encode_utf16().count() <= 200).unwrap_or(false),
        "문자.자동발송.지연분" => int_in(60.0, 1440.0),
        "문자.자동발송.하루최대" => int_in(1.0, 500.0),
        "문자.발송금지시간.시작" | "문자.발송금지시간.끝" => int_in(0.0, 23.0),
        _ => return None,
    })
}

fn put(o: &mut Value, p: &str, v: Value) {
    let ks: Vec<&str> = p.split('.').collect();
    let mut t = o;
    for k in &ks[..ks.len() - 1] {
        let m = t.as_object_mut().unwrap();
        if matches!(m.get(*k), None | Some(Value::Null)) || !m.get(*k).unwrap().is_object() { m.insert((*k).into(), js::obj()); }
        t = m.get_mut(*k).unwrap();
    }
    let v = match &v { Value::Number(n) if n.as_f64().map(|f| f == f.trunc()).unwrap_or(false) && !n.is_i64() => json!(n.as_f64().unwrap() as i64), _ => v };
    t.as_object_mut().unwrap().insert(ks[ks.len() - 1].into(), v);
}

/// 옛자격
pub fn old_creds(conf: &Value) -> Vec<String> {
    let m = conf.get("문자").cloned().unwrap_or(Value::Null);
    ["serviceId", "accessKey", "secretKey", "발신번호"].iter()
        .filter(|k| !js::s_or(&m, k).trim().is_empty())
        .map(|k| k.to_string()).collect()
}

/// 설정바꾸기 — 바꿀것: {경로: 값}. 적용한 경로 목록.
pub fn change(conf: &mut Value, changes: &[(String, Value)], file: &Path) -> anyhow::Result<Vec<String>> {
    let mut applied = Vec::new();
    let mut next = conf.clone();
    for (p, v) in changes {
        match allowed(p, v) {
            None => bail!("화면에서 바꿀 수 없는 설정입니다: {}", p),
            Some(false) => bail!("값이 올바르지 않습니다: {} = {}", p, js::compact(v)),
            Some(true) => {}
        }
        put(&mut next, p, v.clone());
        applied.push(p.clone());
    }
    if applied.is_empty() { return Ok(vec![]); }
    save(&next, file)?;
    *conf = next;
    Ok(applied)
}

/// Object.entries(바꿀것 || {})
pub fn entries(v: Option<&Value>) -> Vec<(String, Value)> {
    match v {
        Some(Value::Object(m)) => m.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
        Some(Value::Array(a)) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        Some(Value::String(s)) => s.encode_utf16().enumerate().map(|(i, c)| (i.to_string(), Value::String(String::from_utf16_lossy(&[c])))).collect(),
        _ => vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn addresses() {
        let a = org_address("https://Example.org/AbC/x").unwrap();
        assert_eq!((a.origin.as_str(), a.slug.as_str(), a.url.as_str()), ("https://example.org", "abc", "https://example.org/abc"));
        assert!(org_address("http://e.org/a").is_err());
        assert_eq!(server_address("https://api.e.org/x/y").unwrap(), "https://api.e.org");
        assert_eq!(server_address("").unwrap_err().to_string(), "기관 서버(API) 주소를 입력해 주세요. 기관 운영 담당자에게 받은 https:// 주소입니다.");
    }
    #[test]
    fn settings_change() {
        let d = std::env::temp_dir().join(format!("tc-set-{}", uuid::Uuid::new_v4()));
        let f = d.join("config.json");
        let mut c = json!({"기관": {}});
        let r = change(&mut c, &[("문자.자동발송.지연분".into(), json!(120))], &f).unwrap();
        assert_eq!(r, vec!["문자.자동발송.지연분"]);
        assert_eq!(c["문자"]["자동발송"]["지연분"], json!(120));
        assert!(change(&mut c, &[("문자.자동발송.지연분".into(), json!(30))], &f).unwrap_err().to_string().contains("값이 올바르지 않습니다: 문자.자동발송.지연분 = 30"));
        assert!(change(&mut c, &[("x".into(), json!(1))], &f).is_err());
        let _ = fs::remove_dir_all(d);
    }
}
