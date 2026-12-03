//! store.mjs — 자료 폴더 읽기·쓰기(CSV), OneDrive 잠김 재시도, 명부.
use crate::csvjs;
use crate::js::{self, Obj};
use crate::log;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

const BOM: &str = "\u{FEFF}";

pub fn folder(conf: &Value) -> PathBuf {
    PathBuf::from(js::s_or(js::path(conf, &["폴더"]).unwrap_or(&Value::Null), "경로"))
}
/// 경로(conf, ...p)
pub fn at(conf: &Value, name: &str) -> PathBuf {
    folder(conf).join(name)
}

/// Node 의 오류 코드(e.code) 에 해당하는 이름
pub fn io_code(e: &io::Error) -> &'static str {
    if let Some(n) = e.raw_os_error() {
        #[cfg(windows)]
        {
            return match n {
                2 | 3 => "ENOENT",
                5 => "EPERM",
                32 | 33 => "EBUSY",
                80 | 183 => "EEXIST",
                112 => "ENOSPC",
                145 => "ENOTEMPTY",
                267 => "ENOTDIR",
                _ => "EUNKNOWN",
            };
        }
        #[cfg(not(windows))]
        {
            return match n {
                1 => "EPERM",
                2 => "ENOENT",
                13 => "EACCES",
                16 => "EBUSY",
                17 => "EEXIST",
                20 => "ENOTDIR",
                21 => "EISDIR",
                28 => "ENOSPC",
                39 | 66 => "ENOTEMPTY",
                _ => "EUNKNOWN",
            };
        }
    }
    match e.kind() {
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::PermissionDenied => "EPERM",
        io::ErrorKind::AlreadyExists => "EEXIST",
        _ => "EUNKNOWN",
    }
}

pub fn err_code(e: &anyhow::Error) -> Option<&'static str> {
    if let Some(io) = e.downcast_ref::<io::Error>() { return Some(io_code(io)); }
    if let Some(c) = e.downcast_ref::<csvjs::CsvError>() { return Some(c.code); }
    None
}

/// Node 의 fs 오류 문장 흉내 — "EBUSY: resource busy or locked, rename 'a' -> 'b'"
pub fn io_msg(e: &io::Error) -> String {
    let c = io_code(e);
    let d = match c {
        "ENOENT" => "no such file or directory",
        "EPERM" => "operation not permitted",
        "EACCES" => "permission denied",
        "EBUSY" => "resource busy or locked",
        "EEXIST" => "file already exists",
        "ENOSPC" => "no space left on device",
        _ => return e.to_string(),
    };
    format!("{}: {}", c, d)
}

pub const LOCK_CODES: [&str; 3] = ["EPERM", "EBUSY", "EACCES"];
pub const LOCK_WAITS: [u64; 5] = [200, 500, 1000, 2000, 3000];

/// 잠김재시도 — 잠김(EPERM·EBUSY·EACCES)만 물러섰다 다시, 합계 약 6.7초
pub async fn lock_retry<T>(mut f: impl FnMut() -> io::Result<T>, waits: &[u64]) -> io::Result<T> {
    let mut i = 0usize;
    loop {
        match f() {
            Ok(v) => return Ok(v),
            Err(e) => {
                if !LOCK_CODES.contains(&io_code(&e)) || i >= waits.len() { return Err(e); }
                tokio::time::sleep(std::time::Duration::from_millis(waits[i])).await;
                i += 1;
            }
        }
    }
}

/// 시험에서 잠김을 흉내 내기 위한 고리 — rename/append/read 가 이 함수를 지난다.
pub mod hooks {
    use std::io;
    use std::path::Path;
    use std::sync::Mutex;
    type Hook = Box<dyn FnMut(&str, &Path) -> Option<io::Error> + Send>;
    pub static HOOK: Mutex<Option<Hook>> = Mutex::new(None);
    pub fn check(op: &str, p: &Path) -> io::Result<()> {
        if let Ok(mut g) = HOOK.lock() {
            if let Some(h) = g.as_mut() {
                if let Some(e) = h(op, p) { return Err(e); }
            }
        }
        Ok(())
    }
}

pub fn rename(a: &Path, b: &Path) -> io::Result<()> {
    hooks::check("rename", b)?;
    fs::rename(a, b)
}
pub fn read_to_string(p: &Path) -> io::Result<String> {
    hooks::check("read", p)?;
    let b = fs::read(p)?;
    Ok(String::from_utf8_lossy(&b).into_owned())
}
fn append(p: &Path, data: &[u8]) -> io::Result<()> {
    use std::io::Write;
    hooks::check("append", p)?;
    let mut f = fs::OpenOptions::new().create(true).append(true).open(p)?;
    f.write_all(data)
}

/// 바꿔치기(tmp, file)
pub async fn swap(tmp: &Path, file: &Path) -> io::Result<()> {
    lock_retry(|| rename(tmp, file), &LOCK_WAITS).await
}

fn mkdir_parent(file: &Path) -> io::Result<()> {
    if let Some(d) = file.parent() { fs::create_dir_all(d)?; }
    Ok(())
}

fn tmp_of(file: &Path) -> PathBuf {
    PathBuf::from(format!("{}.tmp", file.display()))
}

/// 읽기(file) — csv-parse
pub fn read_csv(file: &Path) -> anyhow::Result<Vec<Obj>> {
    let raw = read_to_string(file)?;
    Ok(csvjs::parse(&raw)?)
}

/// 쓰기 — 임시 파일 + 바꿔치기
pub async fn write_csv(file: &Path, columns: &[&str], rows: &[Value]) -> io::Result<()> {
    mkdir_parent(file)?;
    let csv = csvjs::stringify(rows, columns, true);
    let tmp = tmp_of(file);
    let r = async {
        fs::write(&tmp, format!("{}{}", BOM, csv))?;
        swap(&tmp, file).await
    }.await;
    if r.is_err() { let _ = fs::remove_file(&tmp); }
    r
}

/// 덧붙이기
pub async fn append_csv(file: &Path, columns: &[&str], rows: &[Value]) -> io::Result<()> {
    mkdir_parent(file)?;
    let exists = file.exists();
    let csv = csvjs::stringify(rows, columns, !exists);
    let data = format!("{}{}", if exists { "" } else { BOM }, csv);
    lock_retry(|| append(file, data.as_bytes()), &LOCK_WAITS).await
}

/// 병합쓰기
pub async fn merge_write(
    file: &Path,
    columns: &[&str],
    rows: Vec<Value>,
    key: &(dyn Fn(&Value) -> String + Sync),
    order: Option<&(dyn Fn(&Value, &Value) -> std::cmp::Ordering + Sync)>,
    delete: Option<&HashSet<String>>,
    keep: Option<&mut (dyn FnMut(&Value) -> bool + Send)>,
) -> anyhow::Result<Vec<Value>> {
    mkdir_parent(file)?;
    let mut existing: Vec<Value> = Vec::new();
    match read_csv(file) {
        Ok(v) => existing = v.into_iter().map(Value::Object).collect(),
        Err(e) => {
            if err_code(&e) != Some("ENOENT") {
                let away = PathBuf::from(format!("{}.손상-{}", file.display(), js::stamp_for_name()));
                let _ = fs::rename(file, &away);
                log::warn(&format!("[저장] {} 를 읽지 못해 {} 로 옮기고 새로 씁니다: {}", base(file), base(&away), err_message(&e)));
            }
        }
    }
    // Map: 키 → 줄 (처음 들어온 자리 유지, 같은 키는 값만 바뀜)
    let mut idx: HashMap<String, usize> = HashMap::new();
    let mut slots: Vec<Option<Value>> = Vec::new();
    let set = |k: String, r: Value, idx: &mut HashMap<String, usize>, slots: &mut Vec<Option<Value>>| {
        if let Some(&i) = idx.get(&k) {
            if slots[i].is_some() { slots[i] = Some(r); return; }
        }
        idx.insert(k, slots.len());
        slots.push(Some(r));
    };
    for r in existing { let k = key(&r); set(k, r, &mut idx, &mut slots); }
    if let Some(d) = delete {
        for k in d {
            if let Some(i) = idx.remove(k) { slots[i] = None; }
        }
    }
    for r in rows { let k = key(&r); set(k, r, &mut idx, &mut slots); }
    let mut all: Vec<Value> = slots.into_iter().flatten().collect();
    if let Some(keep) = keep { all.retain(|r| keep(r)); }
    if let Some(o) = order { all.sort_by(|a, b| o(a, b)); }
    let tmp = tmp_of(file);
    let r = async {
        fs::write(&tmp, format!("{}{}", BOM, csvjs::stringify(&all, columns, true)))?;
        swap(&tmp, file).await
    }.await;
    if let Err(e) = r { let _ = fs::remove_file(&tmp); return Err(e.into()); }
    Ok(all)
}

pub fn base(p: &Path) -> String {
    p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
}

/// e.message 흉내
pub fn err_message(e: &anyhow::Error) -> String {
    if let Some(io) = e.downcast_ref::<io::Error>() { return io_msg(io); }
    e.to_string()
}

pub fn cloud_folder(p: &str) -> Value {
    static ONE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^OneDrive\s*-\s*(.+)$").unwrap());
    for piece in p.replace('\\', "/").split('/') {
        let orig = piece.trim();
        let c = orig.to_lowercase();
        if c.starts_with("onedrive") {
            return match ONE.captures(orig) {
                Some(m) => json!({"이름": "OneDrive", "업무용": true, "기관": m[1].trim()}),
                None => json!({"이름": "OneDrive", "업무용": false}),
            };
        }
        if c == "dropbox" { return json!({"이름": "Dropbox", "업무용": null}); }
        if c == "google drive" || c == "googledrive" || c == "내 드라이브" { return json!({"이름": "Google 드라이브", "업무용": null}); }
        if c == "icloud drive" || c == "iclouddrive" { return json!({"이름": "iCloud Drive", "업무용": false}); }
        if c.starts_with("naver mybox") || c == "네이버 mybox" { return json!({"이름": "네이버 MYBOX", "업무용": null}); }
    }
    Value::Null
}

/// 전화번호검사 → (번호, 오류)
pub fn phone_check(raw: &str) -> (String, Option<String>) {
    static P82: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^82(1[016789]|2|[3-6]\d|70|50\d)\d{7,8}$").unwrap());
    static OK: LazyLock<[Regex; 5]> = LazyLock::new(|| [
        Regex::new(r"^01[016789]\d{7,8}$").unwrap(),
        Regex::new(r"^02\d{7,8}$").unwrap(),
        Regex::new(r"^0[3-6]\d\d{7,8}$").unwrap(),
        Regex::new(r"^070\d{8}$").unwrap(),
        Regex::new(r"^050\d\d{8}$").unwrap(),
    ]);
    static ZERO: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^1\d{8,9}$").unwrap());
    let mut d: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    if d.is_empty() { return (String::new(), None); }
    if P82.is_match(&d) { d = format!("0{}", &d[2..]); }
    if OK.iter().any(|r| r.is_match(&d)) { return (d, None); }
    let n = d.len();
    let why = if ZERO.is_match(&d) { "앞자리 0 이 빠진 듯(엑셀이 숫자로 저장하며 지운 것으로 보임)".to_string() }
        else if n <= 9 { format!("자리수 부족({}자리) — 앞자리 0 이 빠졌거나 번호가 잘렸을 수 있음", n) }
        else if n > 12 { format!("자리수 초과({}자리) — 두 번호가 붙었거나 다른 값이 섞인 듯", n) }
        else { "한국 전화번호 형식이 아님".to_string() };
    (String::new(), Some(format!("{} — {}", d, why)))
}

fn num_key(no: &str) -> Option<String> {
    if !no.is_empty() && no.bytes().all(|c| c.is_ascii_digit()) {
        let t = no.trim_start_matches('0');
        Some(if t.is_empty() { "0".to_string() } else { t.to_string() })
    } else { None }
}

/// 찾기 결과
pub struct Found<'a> {
    pub item: Option<&'a Value>,
    pub roster_no: Option<String>,
    pub fixed: bool,
    pub dup: bool,
}

/// 명부맵
#[derive(Default, Clone)]
pub struct Roster {
    map: HashMap<String, Value>,
    order: Vec<String>,
    norm: HashMap<String, Option<String>>,
    pub errors: Vec<Value>,
}

impl Roster {
    pub fn set(&mut self, no: String, v: Value) {
        if !self.map.contains_key(&no) { self.order.push(no.clone()); }
        self.map.insert(no.clone(), v);
        if let Some(k) = num_key(&no) {
            let nv = match self.norm.get(&k) { Some(prev) if prev.as_deref() != Some(no.as_str()) => None, _ => Some(no.clone()) };
            self.norm.insert(k, nv);
        }
    }
    pub fn find(&self, no: &str) -> Found<'_> {
        if let Some(v) = self.map.get(no) {
            return Found { item: Some(v), roster_no: Some(no.to_string()), fixed: false, dup: false };
        }
        let k = match num_key(no) { Some(k) => k, None => return Found { item: None, roster_no: None, fixed: false, dup: false } };
        match self.norm.get(&k) {
            None => Found { item: None, roster_no: None, fixed: false, dup: false },
            Some(None) => Found { item: None, roster_no: None, fixed: false, dup: true },
            Some(Some(real)) => Found { item: self.map.get(real), roster_no: Some(real.clone()), fixed: true, dup: false },
        }
    }
    pub fn get(&self, no: &str) -> Option<&Value> { self.find(no).item }
    /// [...명부] 순서
    pub fn iter(&self) -> impl Iterator<Item = (&String, &Value)> {
        self.order.iter().map(move |k| (k, &self.map[k]))
    }
}

/// 명부파일(conf)
pub fn roster_file(conf: &Value) -> PathBuf {
    let written = js::path(conf, &["폴더", "회원명부"]).filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_else(|| "회원명부.csv".into());
    let written = written.trim().to_string();
    let mut name = crate::paths::basename(&written.replace('\\', "/"));
    if name.is_empty() { name = "회원명부.csv".into(); }
    if name != written {
        log::warn(&format!("회원명부는 동기화 폴더 안에서만 찾습니다 — 설정의 \"{}\" 에서 파일 이름 \"{}\" 만 씁니다.", written, name));
    }
    at(conf, &name)
}

/// 회원명부(conf)
pub fn roster(conf: &Value) -> anyhow::Result<Roster> {
    static NO: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(y|Y|예|거부|1|true)$").unwrap());
    let file = roster_file(conf);
    let rows = match read_csv(&file) {
        Ok(r) => r,
        Err(e) => {
            if err_code(&e) == Some("ENOENT") {
                anyhow::bail!("회원명부를 찾지 못했습니다: {}\n(동기화 폴더 {} 안에 이 이름으로 두십시오 — 연락처와 동기화 결과는 같은 폴더에 있어야 문자가 나갑니다. README 2장의 양식대로 만들어 주십시오.)",
                    file.display(), folder(conf).display());
            }
            return Err(e);
        }
    };
    let mut map = Roster::default();
    for r in rows {
        let rv = Value::Object(r);
        let no = js::s_or(&rv, "회원번호");
        if no.is_empty() { continue; }
        let (num, err) = phone_check(&js::s_or(&rv, "전화번호"));
        let name = js::s_truthy(&rv, "이름");
        if let Some(e) = &err {
            map.errors.push(json!({"회원번호": no, "이름": name, "오류": e}));
        }
        let refuse = NO.is_match(&js::s_truthy(&rv, "수신거부"));
        map.set(no.clone(), json!({"회원번호": no, "이름": name, "전화번호": num, "번호오류": err, "수신거부": refuse}));
    }
    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phones() {
        assert_eq!(phone_check("010-1234-5678"), ("01012345678".into(), None));
        assert_eq!(phone_check("+82 10-1234-5678"), ("01012345678".into(), None));
        assert_eq!(phone_check(""), ("".into(), None));
        assert_eq!(phone_check("1023456789").1.unwrap(), "1023456789 — 앞자리 0 이 빠진 듯(엑셀이 숫자로 저장하며 지운 것으로 보임)");
        assert_eq!(phone_check("12345").1.unwrap(), "12345 — 자리수 부족(5자리) — 앞자리 0 이 빠졌거나 번호가 잘렸을 수 있음");
    }
    #[test]
    fn roster_map() {
        let mut m = Roster::default();
        m.set("000123".into(), json!({"이름":"가"}));
        m.set("M100001".into(), json!({"이름":"나"}));
        let f = m.find("123");
        assert!(f.fixed && f.item.is_some());
        assert!(m.find("100001").item.is_none());
        m.set("0123".into(), json!({"이름":"다"}));
        assert!(m.find("123").dup);
        assert!(m.find("0123").item.is_some());
    }
    #[test]
    fn cloud() {
        assert_eq!(cloud_folder(r"C:\Users\a\OneDrive - 연희노인복지관\자료"), json!({"이름":"OneDrive","업무용":true,"기관":"연희노인복지관"}));
        assert_eq!(cloud_folder("/x/y"), Value::Null);
    }
}
