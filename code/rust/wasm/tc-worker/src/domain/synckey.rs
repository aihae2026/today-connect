//! synckey.js — 동기화 키(기관 PC 프로그램의 자격). 해시만 컨트롤 DB 에 남는다.
//! W1(export)·W2(sms send-auto·pcsync)가 require_sync_key 를 쓴다.
use super::pure::synckey as sk;
use super::util::{fail, ok_ns};
use crate::common::{Ctx, Fail, R};
use crate::core::{auth, control};
use serde_json::{json, Value};

/// requireSyncKey 성공 결과.
#[derive(Clone, Debug)]
pub struct SyncKey {
    pub key_hash: String,
    pub inst_id: i64,
    pub slug: String,
}

/// hashKey — crypto.subtle.digest("SHA-256") → 소문자 hex. DB 에는 이 값만 들어간다.
pub async fn hash_key(plain: &str) -> String {
    crate::common::wcrypto::sha256_hex(plain.as_bytes()).await
}

fn invalid() -> Fail {
    Fail::new(401, sk::KEY_INVALID)
}

/// requireSyncKey(env, request)
pub async fn require_sync_key(ctx: &Ctx, req: &worker::Request) -> R<SyncKey> {
    let auth_h = req.headers().get("authorization").ok().flatten();
    let Some(plain) = sk::parse_sync_plain(auth_h.as_deref()) else { return Err(invalid()) };
    let key_hash = hash_key(&plain).await;
    let owner = match control::find_sync_key_owner(ctx, &key_hash).await {
        Ok(o) => o,
        Err(e) => {
            worker::console_error!("sync_keys 조회 실패 — 컨트롤 DB 에 표가 없을 수 있습니다: {}", e.error);
            return Err(invalid());
        }
    };
    let Some(owner) = owner else { return Err(invalid()) };
    if owner.inst_id <= 0 || owner.slug.is_empty() {
        return Err(invalid());
    }
    let row = owner.ip_lock.clone().unwrap_or(Value::Null);
    let target = row.get("domain").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| owner.slug.clone());
    if let Some(b) = crate::core::iplock::ip_gate(ctx, req, &row, "pc", &format!("pc:{}", owner.slug), &target).await {
        return Err(b);
    }
    if let Err(e) = control::touch_sync_key(ctx, &key_hash).await {
        worker::console_error!("sync_keys.last_used_at 갱신 실패: {}", e.error);
    }
    Ok(SyncKey { key_hash, inst_id: owner.inst_id, slug: owner.slug })
}

async fn key_status(ctx: &Ctx, inst_id: i64) -> R<Value> {
    let row = control::get_sync_key_status(ctx, inst_id).await?;
    Ok(match row {
        Some(r) => json!({
            "issued": true,
            "createdAt": r.get("created_at").cloned().unwrap_or(Value::Null),
            "createdBy": crate::common::s_or(r.get("created_by")),
            "lastUsedAt": r.get("last_used_at").filter(|v| crate::common::truthy(v)).cloned().unwrap_or(Value::Null),
        }),
        None => json!({ "issued": false, "createdAt": null, "createdBy": "", "lastUsedAt": null }),
    })
}

fn merge(a: Value, b: Value) -> Value {
    Value::Object(super::util::spread(a.as_object().cloned().unwrap_or_default(), &b))
}

/// /api/sync-key (GET·POST·DELETE)
pub async fn route(req: &mut worker::Request, ctx: &Ctx, method: &worker::Method, path: &str) -> Option<worker::Result<worker::Response>> {
    if path != "/api/sync-key" {
        return None;
    }
    let m = method.clone();
    if !matches!(m, worker::Method::Get | worker::Method::Post | worker::Method::Delete) {
        return None;
    }
    Some(handle(req, ctx, m).await)
}

async fn handle(req: &mut worker::Request, ctx: &Ctx, m: worker::Method) -> worker::Result<worker::Response> {
    let u = match auth::require_admin(ctx, req).await {
        Ok(u) => u,
        Err(e) => return fail(&e),
    };
    let t = match auth::require_inst_u(ctx, &u) {
        Ok(t) => t,
        Err(e) => return fail(&e),
    };
    match m {
        worker::Method::Get => match key_status(ctx, t.inst_id).await {
            Ok(s) => ok_ns(&merge(json!({ "ok": true }), s), 200),
            Err(e) => fail(&e),
        },
        worker::Method::Post => {
            if t.slug.is_empty() {
                return super::util::err(409, "기관 주소가 아직 부여되지 않아 동기화 키를 만들 수 없습니다. 담당자에게 알려 주십시오.");
            }
            let plain = sk::plain_key_from(&super::util::random_bytes::<32>());
            let key_hash = hash_key(&plain).await;
            if let Err(e) = control::save_sync_key(ctx, t.inst_id, &key_hash, &u.email).await {
                worker::console_error!("sync_keys 발급 실패: {}", e.error);
                return super::util::err(500, "동기화 키를 저장하지 못했습니다. 담당자에게 알려 주십시오.");
            }
            match key_status(ctx, t.inst_id).await {
                Ok(s) => ok_ns(&merge(json!({
                    "ok": true,
                    "key": plain,
                    "notice": "이 키는 지금 한 번만 표시됩니다. 동기화 프로그램에 넣고 이 창을 닫으십시오.",
                }), s), 200),
                Err(e) => fail(&e),
            }
        }
        _ => {
            if let Err(e) = control::delete_sync_key(ctx, t.inst_id).await {
                worker::console_error!("sync_keys 폐기 실패: {}", e.error);
                return super::util::err(500, "동기화 키를 지우지 못했습니다. 담당자에게 알려 주십시오.");
            }
            match key_status(ctx, t.inst_id).await {
                Ok(s) => ok_ns(&merge(json!({ "ok": true }), s), 200),
                Err(e) => fail(&e),
            }
        }
    }
}
