//! db.js — 기관 데이터 DB 를 고르는 **유일한 통로**. 바인딩 이름 = `DB_<슬러그 대문자, - → _>`.
//! 못 찾으면 기본 DB 로 떨어지지 않고 503.
use crate::common::{Ctx, Fail, R, D1};

const BINDING_PREFIX: &str = "DB_";

/// `/^[a-z0-9][a-z0-9-]{1,31}$/`
pub fn slug_ok(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 2 || b.len() > 32 { return false; }
    let first = b[0].is_ascii_lowercase() || b[0].is_ascii_digit();
    first && b[1..].iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

pub fn binding_name_for(slug: &str) -> Option<String> {
    let s = slug.trim().to_lowercase();
    if !slug_ok(&s) { return None; }
    Some(format!("{BINDING_PREFIX}{}", s.replace('-', "_").to_uppercase()))
}

fn no_binding(name: Option<&str>, why: &str) -> Fail {
    worker::console_error!("기관 D1 바인딩 없음: {} — {}", name.unwrap_or("(슬러그 없음)"), why);
    Fail::new(503, match name {
        Some(n) => format!("이 기관의 데이터베이스가 아직 연결되지 않았습니다({n}). 담당자에게 알려 주십시오."),
        None => "이 기관에는 아직 주소(slug)가 부여되지 않아 데이터를 열 수 없습니다. 담당자에게 알려 주십시오.".into(),
    })
}

/// dbFor() 결과.
#[derive(Clone)]
pub struct TenantDb {
    pub db: D1,
    pub inst_id: i64,
    pub slug: String,
    pub binding: String,
}

/// dbFor(env, { instId, slug }).
pub fn db_for(ctx: &Ctx, inst_id: Option<f64>, slug: Option<&str>) -> R<TenantDb> {
    let id = inst_id.unwrap_or(f64::NAN);
    if !crate::common::is_int(id) || id <= 0.0 {
        return Err(Fail::new(500, "기관이 정해지지 않은 요청입니다. 담당자에게 알려 주십시오."));
    }
    let id = id as i64;
    let Some(name) = binding_name_for(slug.unwrap_or("")) else {
        return Err(no_binding(None, &format!("기관 {id} 의 슬러그가 없거나 형식이 맞지 않습니다")));
    };
    let Some(db) = ctx.d1_raw(&name, true) else {
        return Err(no_binding(Some(&name), "wrangler.toml 에 이 바인딩이 없거나 D1 이 아닙니다"));
    };
    Ok(TenantDb { db, inst_id: id, slug: slug.unwrap_or("").to_lowercase(), binding: name })
}
