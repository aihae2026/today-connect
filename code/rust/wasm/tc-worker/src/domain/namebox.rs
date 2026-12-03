//! namebox.js — 참여자 이름 봉투(NAME_KEK · AAD = 기관ID+회원번호). 암호 본체는 pure::secretbox.
//! W1(catalog·attendance)도 이 모듈의 seal_name / open_name / open_names / seal_all_names / name_seal_status 를 쓴다.
use super::pure::{js, secretbox as sb};
use crate::common::{Ctx, DbErr, D1};
use serde_json::{json, Value};

pub use sb::{is_sealed, NAME_UNREADABLE};

fn kek(ctx: &Ctx) -> Result<[u8; 32], String> {
    sb::load_kek(Some(&ctx.var(sb::NAME_KEK)), sb::NAME_KEK)
}

/// nameKekReady(env) — Ok 이면 열쇠를 쓸 수 있다.
pub fn name_kek_ready(ctx: &Ctx) -> Result<(), String> {
    kek(ctx).map(|_| ())
}

/// sealName — 실패하면 평문으로 떨어지지 않고 Err(문구). 암호는 crypto.subtle(AES-GCM).
pub async fn seal_name(ctx: &Ctx, plain: &str, inst_id: i64, member_no: &str) -> Result<String, String> {
    let k = kek(ctx)?;
    let iv = super::util::random_bytes::<12>();
    super::sbox::seal(&k, plain, &sb::aad_name(inst_id, member_no), &iv).await.map_err(|e| format!("{}을 암호화하지 못했습니다: {e}", sb::NAME_LABEL))
}

#[derive(Clone, Debug)]
pub struct Opened {
    pub name: String,
    pub sealed: bool,
    pub broken: bool,
}

fn log_fail(f: &sb::OpenFail, inst_id: i64, member_no: &str) {
    match f {
        sb::OpenFail::Format => worker::console_error!("{} 복호 실패 — 형식이 v1 이 아님({}, {})", sb::NAME_LABEL, inst_id, member_no),
        sb::OpenFail::Decrypt => worker::console_error!("{} 복호 실패({}, {}): The operation failed for an operation-specific reason", sb::NAME_LABEL, inst_id, member_no),
    }
}

/// openName(env, stored, instId, memberNo)
pub async fn open_name(ctx: &Ctx, stored: &Value, inst_id: i64, member_no: &str) -> Opened {
    open_name_many(ctx, &[(stored, member_no.to_string())], inst_id).await.pop().expect("one")
}

/// openName 을 여러 행에 — 복호는 한꺼번에 띄워 기다린다(결과·로그는 행 순서대로, JS 와 같다).
pub async fn open_name_many(ctx: &Ctx, items: &[(&Value, String)], inst_id: i64) -> Vec<Opened> {
    let vals: Vec<String> = items.iter().map(|(v, _)| if v.is_null() { String::new() } else { js::to_js_string(v) }).collect();
    let need: Vec<usize> = (0..items.len()).filter(|&i| !vals[i].is_empty() && sb::is_sealed(&vals[i])).collect();
    let k = if need.is_empty() { Err(String::new()) } else { kek(ctx) };
    let opened: Vec<Result<String, sb::OpenFail>> = match &k {
        Ok(k) => {
            let req: Vec<(&str, String)> = need.iter().map(|&i| (vals[i].as_str(), sb::aad_name(inst_id, &items[i].1))).collect();
            super::sbox::open_many(k, &req).await
        }
        Err(_) => vec![],
    };
    let mut it = opened.into_iter();
    let mut out = Vec::with_capacity(items.len());
    for (i, v) in vals.into_iter().enumerate() {
        if v.is_empty() {
            out.push(Opened { name: String::new(), sealed: false, broken: false });
            continue;
        }
        if !sb::is_sealed(&v) {
            worker::console_warn!("LEGACY-NAME 이관 필요");
            out.push(Opened { name: v, sealed: false, broken: false });
            continue;
        }
        if k.is_err() {
            out.push(Opened { name: NAME_UNREADABLE.into(), sealed: true, broken: true });
            continue;
        }
        match it.next().unwrap_or(Err(sb::OpenFail::Decrypt)) {
            Ok(p) => out.push(Opened { name: p, sealed: true, broken: false }),
            Err(f) => {
                log_fail(&f, inst_id, &items[i].1);
                out.push(Opened { name: NAME_UNREADABLE.into(), sealed: true, broken: true });
            }
        }
    }
    out
}

/// openNames(env, rows, instId, {sortByName}) — 각 행에 name·nameSealed·nameBroken.
pub async fn open_names(ctx: &Ctx, rows: Vec<Value>, inst_id: i64, sort_by_name: bool) -> Vec<Value> {
    let items: Vec<(&Value, String)> = rows
        .iter()
        .map(|r| (r.get("name").unwrap_or(&Value::Null), js::to_js_string(r.get("member_no").unwrap_or(&Value::Null))))
        .collect();
    let opened = open_name_many(ctx, &items, inst_id).await;
    drop(items);
    let mut out: Vec<Value> = rows
        .into_iter()
        .zip(opened)
        .map(|(r, o)| {
            let mut m = r.as_object().cloned().unwrap_or_default();
            m.insert("name".into(), json!(o.name));
            m.insert("nameSealed".into(), json!(o.sealed));
            m.insert("nameBroken".into(), json!(o.broken));
            Value::Object(m)
        })
        .collect();
    if sort_by_name {
        // String(a.name).localeCompare(String(b.name), "ko") — 안정 정렬, 비교는 런타임 Intl.Collator("ko").
        super::util::sort_ko(&mut out, |v| js::to_js_string(&v["name"]));
    }
    out
}

/// sealAllNames — 평문으로 남은 이름을 봉투에 넣는다(몇 번 돌려도 안전).
/// 반환: Ok(본문 JSON) / Err((status, error)) — 열쇠가 없으면 503.
pub async fn seal_all_names(ctx: &Ctx, db: &D1, inst_id: i64, limit: usize) -> Result<Result<Value, (u16, String)>, DbErr> {
    if let Err(e) = name_kek_ready(ctx) {
        return Ok(Err((503, e)));
    }
    let rows = db.all("SELECT member_no, name FROM members ORDER BY member_no", &[]).await?;
    let sealed_of = |r: &Value| r.get("name").and_then(|v| v.as_str()).map(sb::is_sealed).unwrap_or(false);
    let plain: Vec<&Value> = rows.iter().filter(|r| js::truthy(&r["name"]) && !sealed_of(r)).collect();
    let mut stmts = vec![];
    let mut failed = vec![];
    for r in plain.iter().take(limit) {
        let mno = js::to_js_string(&r["member_no"]);
        match seal_name(ctx, &js::to_js_string(&r["name"]), inst_id, &mno).await {
            Ok(s) => stmts.push(db.stmt("UPDATE members SET name = ?2 WHERE member_no = ?1 AND name = ?3", &[r["member_no"].clone(), json!(s), r["name"].clone()])?),
            Err(e) => failed.push(json!({ "memberNo": r["member_no"], "error": e })),
        }
    }
    let results = if stmts.is_empty() { vec![] } else { db.batch(stmts).await? };
    let changed: i64 = results.iter().map(crate::common::changes).sum();
    let latest = db.all("SELECT name FROM members", &[]).await?;
    let remaining = latest.iter().filter(|r| js::truthy(&r["name"]) && !sealed_of(r)).count();
    Ok(Ok(json!({
        "ok": true,
        "전체": rows.len(),
        "이번에봉투씌움": changed,
        "이미봉투": rows.iter().filter(|r| sealed_of(r)).count(),
        "남은평문": remaining,
        "실패": failed,
        "완료": remaining == 0 && failed.is_empty(),
    })))
}

/// nameSealStatus — 이관 상태만(복호하지 않는다).
pub async fn name_seal_status(ctx: &Ctx, db: &D1) -> Result<Value, DbErr> {
    let rows = db.all("SELECT member_no, name FROM members", &[]).await?;
    let sealed_of = |r: &Value| r.get("name").and_then(|v| v.as_str()).map(sb::is_sealed).unwrap_or(false);
    let sealed = rows.iter().filter(|r| sealed_of(r)).count();
    let plain = rows.iter().filter(|r| js::truthy(&r["name"]) && !sealed_of(r)).count();
    let k = name_kek_ready(ctx);
    Ok(json!({
        "ok": true,
        "열쇠등록됨": k.is_ok(),
        "열쇠오류": k.err(),
        "전체": rows.len(),
        "봉투": sealed,
        "평문": plain,
        "빈값": rows.len() - sealed - plain,
        "완료": plain == 0,
    }))
}
