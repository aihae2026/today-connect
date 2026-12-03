//! backend-base/scripts/*.mjs — Azure SQL / 로컬 SQL Server 대상 스크립트 5종.
//!
//! ★ JS 판 넷(apply-schema · seed-admin · grant-managed-identity · import-institution-data)은
//!   `../api/db.mjs` 를 import 하는데 그 파일이 저장소 이력 어디에도 없다 → JS 는 지금 import 단계에서 죽는다.
//!   그래서 Rust 판은 "그 스크립트가 DB 로 보내려던 요청" 을 기준으로 옮겼다:
//!     · 기본은 --dry-run: 보낼 요청(종류·매개변수·SQL)을 그대로 보여 주고 끝낸다(원격에 닿지 않는다).
//!     · --execute: `sqlcmd` 로 실제 실행(코드만 둔다 — 이 작업에서 실행·시험하지 않았다).
//!     · import-institution-data · seed-admin 은 --sqlite <파일> 로 같은 업서트를 로컬 sqlite 에 해 볼 수 있다.
//!   차등 시험은 JS 원본을 임시 폴더에 복사하고 api/db.mjs 자리에 "요청을 같은 형식으로 찍는 가짜" 를 두어 비교한다.

use crate::paths;
use md5::{Digest, Md5};
use std::collections::HashMap;
use std::process::Command;

#[derive(Clone, Debug)]
enum V {
    S(String),
    I(i64),
    Null,
}
impl V {
    fn json(&self) -> String {
        match self {
            V::S(s) => serde_json::to_string(s).unwrap(),
            V::I(i) => i.to_string(),
            V::Null => "null".into(),
        }
    }
    fn tsql(&self) -> String {
        match self {
            V::S(s) => format!("N'{}'", s.replace('\'', "''")),
            V::I(i) => i.to_string(),
            V::Null => "NULL".into(),
        }
    }
}
struct P {
    name: &'static str,
    ty: String,
    v: V,
}
fn p(name: &'static str, ty: &str, v: V) -> P {
    P { name, ty: ty.into(), v }
}

/// 요청 하나(mssql 의 request().batch / request().query)
struct Req {
    kind: &'static str,
    params: Vec<P>,
    sql: String,
}

#[derive(PartialEq)]
enum Mode {
    DryRun,
    Execute,
    Sqlite(String),
}

struct Pool {
    mode: Mode,
    master: bool,
    sqlite: Option<rusqlite::Connection>,
}

const SQLITE_SCHEMA: &str = "
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS admins (email TEXT NOT NULL PRIMARY KEY, oid TEXT, note TEXT NOT NULL DEFAULT '', added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS classes (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, term TEXT, day TEXT NOT NULL CHECK (day IN ('월','화','수','목','금','토','일')),
  time TEXT NOT NULL DEFAULT '', place TEXT, tch TEXT, mgr TEXT, cap INTEGER NOT NULL CHECK (cap >= 0), enr INTEGER NOT NULL DEFAULT 0, wait INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS members (member_no TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, phone TEXT, phone_tail TEXT, consent_confirmed INTEGER NOT NULL DEFAULT 0,
  consent_confirmed_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS enrollments (id INTEGER PRIMARY KEY AUTOINCREMENT, class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  member_no TEXT NOT NULL REFERENCES members(member_no), status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (class_id, member_no));
";

impl Pool {
    fn get(mode: Mode, master: bool) -> Result<Pool, String> {
        match &mode {
            Mode::DryRun => {
                let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "(없음)".into());
                println!(
                    "-- dry-run: 실행하지 않고 보낼 요청만 보입니다 (SQL_SERVER={} · SQL_DATABASE={})",
                    env("SQL_SERVER"),
                    if master { "master".into() } else { env("SQL_DATABASE") }
                );
                Ok(Pool { mode, master, sqlite: None })
            }
            Mode::Execute => {
                if std::env::var("SQL_SERVER").map_or(true, |v| v.is_empty()) || (!master && std::env::var("SQL_DATABASE").map_or(true, |v| v.is_empty())) {
                    return Err("SQL_SERVER / SQL_DATABASE 환경변수가 필요합니다. (.env 확인)".into());
                }
                Ok(Pool { mode, master, sqlite: None })
            }
            Mode::Sqlite(path) => {
                let c = rusqlite::Connection::open(path).map_err(|e| e.to_string())?;
                c.execute_batch(SQLITE_SCHEMA).map_err(|e| e.to_string())?;
                println!("-- sqlite: {path}");
                Ok(Pool { mode, master, sqlite: Some(c) })
            }
        }
    }

    /// 요청을 보낸다. 돌려주는 것은 recordset(열 이름 → 값 문자열).
    fn send(&self, r: Req, sqlite: impl FnOnce(&rusqlite::Connection) -> Result<Vec<HashMap<String, String>>, String>) -> Result<Vec<HashMap<String, String>>, String> {
        match &self.mode {
            Mode::DryRun => {
                println!("-- [{}]", r.kind);
                for p in &r.params {
                    println!("-- @{} {} = {}", p.name, p.ty, p.v.json());
                }
                println!("{}", r.sql.trim_end_matches('\n'));
                Ok(vec![])
            }
            Mode::Sqlite(_) => sqlite(self.sqlite.as_ref().unwrap()),
            Mode::Execute => self.sqlcmd(&r),
        }
    }

    /// 실제 실행 — go-sqlcmd. 매개변수는 DECLARE 로 앞에 붙여 같은 이름(@x)으로 쓴다.
    /// Azure SQL 은 az login 계정(ActiveDirectoryAzCli), init-local-db 는 SQL 인증(SQL_USER/SQL_PASSWORD).
    /// 비밀번호는 argv 대신 SQLCMDPASSWORD 환경변수로만 넘긴다.
    fn sqlcmd(&self, r: &Req) -> Result<Vec<HashMap<String, String>>, String> {
        let mut script = String::new();
        for p in &r.params {
            script.push_str(&format!("DECLARE @{} {} = {};\n", p.name, p.ty.to_uppercase(), p.v.tsql()));
        }
        script.push_str(&r.sql);
        let server = std::env::var("SQL_SERVER").unwrap_or_default();
        let db = if self.master { "master".to_string() } else { std::env::var("SQL_DATABASE").unwrap_or_default() };
        let mut c = Command::new("sqlcmd");
        c.args(["-S", &server, "-d", &db, "-b", "-W", "-h", "-1", "-s", "\t", "-Q", &script]);
        if self.master {
            c.args(["-U", &std::env::var("SQL_USER").unwrap_or_default(), "-N"]);
            c.env("SQLCMDPASSWORD", std::env::var("SQL_PASSWORD").unwrap_or_default());
            if std::env::var("SQL_TRUST_SERVER_CERT").map_or(false, |v| v.eq_ignore_ascii_case("true")) {
                c.arg("-C");
            }
        } else {
            c.args(["--authentication-method", "ActiveDirectoryAzCli"]);
        }
        let o = c.output().map_err(|e| format!("sqlcmd 실행 실패: {e}"))?;
        if !o.status.success() {
            return Err(String::from_utf8_lossy(&o.stderr).trim().to_string() + &String::from_utf8_lossy(&o.stdout));
        }
        Ok(String::from_utf8_lossy(&o.stdout)
            .lines()
            .filter(|l| !l.trim().is_empty() && !l.contains("rows affected"))
            .map(|l| {
                let mut m = HashMap::new();
                for (i, v) in l.split('\t').enumerate() {
                    m.insert(i.to_string(), if v == "NULL" { String::new() } else { v.to_string() });
                }
                m
            })
            .collect())
    }
}

fn mode_of(args: &[String]) -> (Mode, Vec<String>) {
    let mut rest = Vec::new();
    let mut mode = Mode::DryRun;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--dry-run" => mode = Mode::DryRun,
            "--execute" => mode = Mode::Execute,
            "--sqlite" if i + 1 < args.len() => {
                mode = Mode::Sqlite(args[i + 1].clone());
                i += 1;
            }
            _ => rest.push(args[i].clone()),
        }
        i += 1;
    }
    (mode, rest)
}

pub fn run(name: &str, args: &[String]) -> i32 {
    let (mode, rest) = mode_of(args);
    let r = match name {
        "apply-schema" => apply_schema(mode),
        "seed-admin" => seed_admin(mode, &rest),
        "grant-managed-identity" => grant(mode, &rest),
        "init-local-db" => init_local_db(mode),
        _ => import_data(mode, &rest),
    };
    match r {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("❌ {e}");
            1
        }
    }
}

fn no_sqlite(mode: &Mode, what: &str) -> Result<(), String> {
    if matches!(mode, Mode::Sqlite(_)) {
        return Err(format!("{what} 은 SQL Server 전용입니다 — --sqlite 를 지원하지 않습니다"));
    }
    Ok(())
}

fn apply_schema(mode: Mode) -> Result<(), String> {
    no_sqlite(&mode, "apply-schema")?;
    let file = paths::normalize(&paths::root().join("backend-base/sql/schema.sql"));
    let ddl = std::fs::read(&file).map_err(|_| format!("ENOENT: no such file or directory, open '{}'", file.display()))?;
    let ddl = String::from_utf8_lossy(&ddl).into_owned();
    let pool = Pool::get(mode, false)?;
    pool.send(Req { kind: "batch", params: vec![], sql: ddl }, |_| Ok(vec![]))?;
    println!("✅ 스키마 적용 완료: {}", file.display());
    Ok(())
}

fn seed_admin(mode: Mode, args: &[String]) -> Result<(), String> {
    let email = crate::js::trim(args.first().map(|s| s.as_str()).unwrap_or("")).to_lowercase();
    let note = args.get(1).cloned().unwrap_or_default();
    if email.is_empty() || !email.contains('@') {
        return Err("사용법: node seed-admin.mjs <email> [note]".into());
    }
    let pool = Pool::get(mode, false)?;
    let (e2, n2) = (email.clone(), note.clone());
    pool.send(
        Req {
            kind: "query",
            params: vec![p("email", "NVarChar(320)", V::S(email.clone())), p("note", "NVarChar(200)", V::S(note.clone()))],
            sql: "\nMERGE dbo.admins AS t\nUSING (SELECT @email AS email) AS s ON t.email = s.email\nWHEN MATCHED THEN UPDATE SET note = @note\nWHEN NOT MATCHED THEN INSERT (email, note) VALUES (@email, @note);".into(),
        },
        move |c| {
            c.execute("INSERT INTO admins (email, note) VALUES (?1, ?2) ON CONFLICT(email) DO UPDATE SET note = excluded.note", [&e2, &n2])
                .map_err(|e| e.to_string())?;
            Ok(vec![])
        },
    )?;
    let rows = pool.send(Req { kind: "query", params: vec![], sql: "SELECT email, note FROM dbo.admins ORDER BY email".into() }, |c| {
        let mut st = c.prepare("SELECT email, note FROM admins ORDER BY email").map_err(|e| e.to_string())?;
        let rows = st
            .query_map([], |r| {
                let mut m = HashMap::new();
                m.insert("0".to_string(), r.get::<_, String>(0)?);
                m.insert("1".to_string(), r.get::<_, String>(1)?);
                Ok(m)
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    })?;
    println!("✅ 관리자 목록:");
    for a in rows {
        let em = a.get("0").cloned().unwrap_or_default();
        let nt = a.get("1").cloned().unwrap_or_default();
        println!("  - {em}{}", if nt.is_empty() { String::new() } else { format!(" ({nt})") });
    }
    Ok(())
}

fn grant(mode: Mode, args: &[String]) -> Result<(), String> {
    no_sqlite(&mode, "grant-managed-identity")?;
    let principal = args.first().cloned().unwrap_or_default();
    if principal.is_empty() {
        return Err("사용법: node grant-managed-identity.mjs \"<function-app-이름>\"".into());
    }
    if !crate::js::test(r"^[A-Za-z0-9-]{1,128}$", &principal) {
        return Err(format!("허용되지 않는 이름: {principal}"));
    }
    let q = format!(
        "\nIF EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'{principal}')\n  DROP USER [{principal}];\nCREATE USER [{principal}] FROM EXTERNAL PROVIDER;\nALTER ROLE db_datareader ADD MEMBER [{principal}];\nALTER ROLE db_datawriter ADD MEMBER [{principal}];\n"
    );
    let pool = Pool::get(mode, false)?;
    pool.send(Req { kind: "batch", params: vec![], sql: q }, |_| Ok(vec![]))?;
    println!("✅ '{principal}' 에 db_datareader / db_datawriter 부여 완료.");
    Ok(())
}

fn init_local_db(mode: Mode) -> Result<(), String> {
    no_sqlite(&mode, "init-local-db")?;
    let server = std::env::var("SQL_SERVER").unwrap_or_default();
    let database = std::env::var("SQL_DATABASE").unwrap_or_default();
    if server.is_empty() || database.is_empty() {
        return Err("SQL_SERVER / SQL_DATABASE 환경변수가 필요합니다. (.env 확인)".into());
    }
    if std::env::var("SQL_AUTH").unwrap_or_default().to_lowercase() != "sqlpassword" {
        return Err("init-local-db 는 로컬 전용입니다. SQL_AUTH=sqlpassword 일 때만 실행하십시오 (Azure SQL은 이 스크립트가 필요 없습니다 — 데이터베이스를 Azure Portal/Bicep으로 만듭니다).".into());
    }
    if !crate::js::test(r"^[A-Za-z0-9_]{1,64}$", &database) {
        return Err(format!("허용되지 않는 데이터베이스 이름: {database}"));
    }
    let pool = Pool::get(mode, true)?;
    pool.send(Req { kind: "batch", params: vec![], sql: format!("IF DB_ID(N'{database}') IS NULL CREATE DATABASE [{database}];") }, |_| Ok(vec![]))?;
    println!("✅ 데이터베이스 준비 완료: {database}");
    Ok(())
}

/* ── import-institution-data ── */

/// parseInt(x, 10)
pub fn js_parse_int(x: &str) -> Option<i64> {
    let t = crate::js::trim(x);
    let (neg, body) = match t.chars().next() {
        Some('-') => (true, &t[1..]),
        Some('+') => (false, &t[1..]),
        _ => (false, &t[..]),
    };
    let digits: String = body.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    let n: i64 = digits.parse().unwrap_or(i64::MAX);
    Some(if neg { -n } else { n })
}

type Row = HashMap<String, String>;

fn parse_csv(path: &str) -> Result<Vec<Row>, String> {
    let raw = std::fs::read(path).map_err(|_| format!("ENOENT: no such file or directory, open '{path}'"))?;
    let raw = String::from_utf8_lossy(&raw).into_owned();
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(&raw).replace("\r\n", "\n");
    let lines: Vec<String> = raw.split('\n').map(crate::js::trim).filter(|l| !l.is_empty()).collect();
    if lines.len() < 2 {
        return Err(format!("{path}: 머리글 + 데이터 1행 이상 필요"));
    }
    let sep = if lines[0].contains('\t') { "\t" } else { "," };
    let cut = |l: &str| -> Vec<String> {
        l.split(sep)
            .map(|s| {
                let t = crate::js::trim(s);
                let t = t.strip_prefix('"').unwrap_or(&t).to_string();
                t.strip_suffix('"').unwrap_or(&t).to_string()
            })
            .collect()
    };
    let head: Vec<String> = cut(&lines[0]).into_iter().map(|h| h.to_lowercase()).collect();
    Ok(lines[1..]
        .iter()
        .map(|l| {
            let v = cut(l);
            let mut row = Row::new();
            for (i, h) in head.iter().enumerate() {
                row.insert(h.clone(), v.get(i).cloned().unwrap_or_default());
            }
            row
        })
        .collect())
}

pub fn class_id(name: &str) -> String {
    let d = Md5::digest(name.as_bytes());
    let hex: String = d.iter().map(|b| format!("{b:02x}")).collect();
    format!("cls-{}", &hex[..10])
}

fn arg(args: &[String], name: &str) -> Option<String> {
    let k = format!("--{name}");
    args.iter().position(|a| *a == k).and_then(|i| args.get(i + 1).cloned())
}

fn import_data(mode: Mode, args: &[String]) -> Result<(), String> {
    let classes_path = arg(args, "classes");
    let members_path = arg(args, "members");
    let roster_path = arg(args, "roster");
    if classes_path.is_none() && members_path.is_none() && roster_path.is_none() {
        return Err("--classes / --members / --roster 중 최소 하나는 있어야 합니다.".into());
    }
    let pool = Pool::get(mode, false)?;
    let (mut nc, mut nm, mut nr) = (0, 0, 0);
    let mut skipped: Vec<String> = Vec::new();
    let g = |r: &Row, k: &str| r.get(k).cloned().unwrap_or_default();
    let or_null = |s: String| if s.is_empty() { V::Null } else { V::S(s) };

    if let Some(path) = &classes_path {
        for r in parse_csv(path)? {
            let (name, day, cap) = (g(&r, "name"), g(&r, "day"), g(&r, "cap"));
            if name.is_empty() || day.is_empty() || cap.is_empty() {
                skipped.push(format!("classes: \"{}\" — name/day/cap 누락", if name.is_empty() { "?" } else { &name }));
                continue;
            }
            let id = class_id(&name);
            let d1 = crate::js::slice(&day, 0, 1);
            let capn = js_parse_int(&cap).unwrap_or(0);
            let (time, place, tch) = (g(&r, "time"), or_null(g(&r, "place")), or_null(g(&r, "tch")));
            let params = vec![
                p("id", "NVarChar(64)", V::S(id.clone())),
                p("name", "NVarChar(200)", V::S(name.clone())),
                p("day", "NChar(1)", V::S(d1.clone())),
                p("time", "NVarChar(20)", V::S(time.clone())),
                p("place", "NVarChar(200)", place.clone()),
                p("tch", "NVarChar(100)", tch.clone()),
                p("cap", "Int", V::I(capn)),
            ];
            let sqlv = |v: &V| match v {
                V::S(s) => rusqlite::types::Value::Text(s.clone()),
                V::I(i) => rusqlite::types::Value::Integer(*i),
                V::Null => rusqlite::types::Value::Null,
            };
            let vals: Vec<rusqlite::types::Value> = params.iter().map(|p| sqlv(&p.v)).collect();
            pool.send(
                Req {
                    kind: "query",
                    params,
                    sql: "\nIF EXISTS (SELECT 1 FROM dbo.classes WHERE id=@id)\n  UPDATE dbo.classes SET name=@name, day=@day, time=@time, place=@place, tch=@tch, cap=@cap, updated_at=SYSUTCDATETIME() WHERE id=@id\nELSE\n  INSERT INTO dbo.classes (id, name, day, time, place, tch, cap) VALUES (@id, @name, @day, @time, @place, @tch, @cap)".into(),
                },
                |c| {
                    let n = c
                        .execute(
                            "UPDATE classes SET name=?2, day=?3, time=?4, place=?5, tch=?6, cap=?7, updated_at=CURRENT_TIMESTAMP WHERE id=?1",
                            rusqlite::params_from_iter(vals.iter()),
                        )
                        .map_err(|e| e.to_string())?;
                    if n == 0 {
                        c.execute("INSERT INTO classes (id, name, day, time, place, tch, cap) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)", rusqlite::params_from_iter(vals.iter()))
                            .map_err(|e| e.to_string())?;
                    }
                    Ok(vec![])
                },
            )?;
            nc += 1;
        }
    }

    if let Some(path) = &members_path {
        for r in parse_csv(path)? {
            let (mn, name) = (g(&r, "member_no"), g(&r, "name"));
            if mn.is_empty() || name.is_empty() {
                let who = if !name.is_empty() { name.clone() } else if !mn.is_empty() { mn.clone() } else { "?".into() };
                skipped.push(format!("members: \"{who}\" — member_no/name 누락"));
                continue;
            }
            let phone = or_null(g(&r, "phone"));
            let ph = match &phone {
                V::S(s) => Some(s.clone()),
                _ => None,
            };
            let (a, b) = (mn.clone(), name.clone());
            pool.send(
                Req {
                    kind: "query",
                    params: vec![p("mn", "NVarChar(20)", V::S(mn.clone())), p("name", "NVarChar(100)", V::S(name.clone())), p("phone", "NVarChar(20)", phone)],
                    sql: "\nIF EXISTS (SELECT 1 FROM dbo.members WHERE member_no=@mn)\n  UPDATE dbo.members SET name=@name, phone=@phone WHERE member_no=@mn\nELSE\n  INSERT INTO dbo.members (member_no, name, phone, consent_confirmed) VALUES (@mn, @name, @phone, 0)".into(),
                },
                move |c| {
                    let n = c.execute("UPDATE members SET name=?2, phone=?3 WHERE member_no=?1", rusqlite::params![a, b, ph]).map_err(|e| e.to_string())?;
                    if n == 0 {
                        c.execute("INSERT INTO members (member_no, name, phone, consent_confirmed) VALUES (?1, ?2, ?3, 0)", rusqlite::params![a, b, ph])
                            .map_err(|e| e.to_string())?;
                    }
                    Ok(vec![])
                },
            )?;
            nm += 1;
        }
    }

    if let Some(path) = &roster_path {
        for r in parse_csv(path)? {
            let (mn, cn) = (g(&r, "member_no"), g(&r, "class_name"));
            if mn.is_empty() || cn.is_empty() {
                skipped.push(format!("roster: \"{}\" — member_no/class_name 누락", if mn.is_empty() { "?" } else { &mn }));
                continue;
            }
            let cid = class_id(&cn);
            let (a, b) = (cid.clone(), mn.clone());
            let res = pool.send(
                Req {
                    kind: "query",
                    params: vec![p("cid", "NVarChar(64)", V::S(cid.clone())), p("mn", "NVarChar(20)", V::S(mn.clone()))],
                    sql: "\nIF NOT EXISTS (SELECT 1 FROM dbo.enrollments WHERE class_id=@cid AND member_no=@mn)\n  INSERT INTO dbo.enrollments (class_id, member_no, status) VALUES (@cid, @mn, N'active')".into(),
                },
                move |c| {
                    c.execute("INSERT OR IGNORE INTO enrollments (class_id, member_no, status) VALUES (?1, ?2, 'active')", rusqlite::params![a, b])
                        .map_err(|e| e.to_string())?;
                    Ok(vec![])
                },
            );
            match res {
                Ok(_) => nr += 1,
                Err(e) => skipped.push(format!("roster: {mn} → {cn} — {e}")),
            }
        }
    }

    println!("✅ 적재 완료 — 수업 {nc} · 회원 {nm} · 수강등록 {nr}");
    if !skipped.is_empty() {
        println!("⚠️ 건너뜀 {}건:", skipped.len());
        for s in skipped.iter().take(20) {
            println!("  - {s}");
        }
        if skipped.len() > 20 {
            println!("  … 외 {}건", skipped.len() - 20);
        }
    }
    Ok(())
}
