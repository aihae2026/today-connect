//! 학기 정리 — PC 쪽 (agent/src/pc/sync/retention.mjs). PC 원본에서는 아무것도 지우지 않는다.

use super::apply::{apply_attendance_set, pick_present, hash_rows, retention_dated_digest, sort_by_keys, Ctx};
use super::http::{Api, Cancel};
use crate::error::{PcError, Result};
use crate::js;
use crate::store::{BackupManager, PcStore, W};
use serde_json::{json, Map, Value};
use std::sync::Arc;

const ENR: &str = "enrollments";

fn enrollment_bucket_digest(st: &PcStore, class_id: &str, slice_rows: &[Value]) -> Result<Value> {
    let mut rows: Vec<Value> = slice_rows
        .iter()
        .map(|r| json!({ "memberNo": r.get("memberNo").cloned().unwrap_or(Value::Null), "status": r.get("status").cloned().unwrap_or(Value::Null), "createdAt": r.get("createdAt").cloned().unwrap_or(Value::Null) }))
        .collect();
    sort_by_keys(&mut rows, &["memberNo"]);
    let mut missing = vec![];
    for r in &rows {
        let no = js::to_js_string(&r["memberNo"]);
        let s = st.get_enrollment(class_id, &no)?.and_then(|e| e["status"].as_str().map(|s| s.to_string()));
        if s.as_deref() != Some("inactive") {
            missing.push(r["memberNo"].clone());
        }
    }
    let hash = if missing.is_empty() { json!(hash_rows(&rows)) } else { Value::Null };
    Ok(json!({ "counts": { "enrollmentsInactive": rows.len() }, "hash": hash, "missing": missing }))
}

fn merge_dated_slice(st: &mut PcStore, class_id: &str, slice: &Value, now: &Arc<dyn Fn() -> String + Send + Sync>) -> Result<()> {
    let ctx = Ctx { now: now.clone(), ..Ctx::default() };
    st.transaction(|st| {
        if st.get_class(class_id)?.is_none() {
            st.upsert_class(&json!({ "id": class_id, "name": format!("(수업 {})", class_id) }), W::src("web"))?;
        }
        for r in slice.get("attendance").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
            let no = js::to_js_string(&r["memberNo"]);
            let d = js::to_js_string(&r["sessionDate"]);
            if st.get_member(&no)?.is_none() {
                st.upsert_member(&json!({ "memberNo": no, "name": "(이름 확인 필요)", "nameBroken": true }), W::src("web"))?;
            }
            if st.get_attendance(class_id, &no, &d)?.is_none() {
                apply_attendance_set(st, &format!("{}|{}|{}", class_id, no, d), &pick_present(&r, &["roundNo", "status", "recordedAt", "recordedBy"]), &ctx)?;
            }
        }
        for r in slice.get("notices").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
            st.upsert_absence_notice(class_id, &js::to_js_string(&r["memberNo"]), &js::to_js_string(&r["sessionDate"]), js::s_of(&r["submittedAt"]).as_deref(), js::s_of(&r["method"]).as_deref())?;
        }
        Ok(())
    })
}

/// 제안을 받아 대조. 대상 없으면 None.
pub async fn check_retention(api: &Api, st: &mut PcStore, now: Arc<dyn Fn() -> String + Send + Sync>, cancel: Option<&Cancel>) -> Result<Option<Value>> {
    let proposal = api.retention_proposal(cancel).await?;
    let pid = proposal.get("proposalId").filter(|v| js::truthy(v)).map(js::to_js_string);
    let pbuckets = proposal.get("buckets").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let Some(pid) = pid else { return Ok(None) };
    if pbuckets.is_empty() {
        return Ok(None);
    }
    let mut buckets = vec![];
    for b in &pbuckets {
        let class_id = js::to_js_string(&b["classId"]);
        let month = b.get("month").filter(|v| !v.is_null()).cloned();
        let key = b.get("key").filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_else(|| format!("{}|{}", class_id, month.as_ref().map(js::to_js_string).unwrap_or_else(|| ENR.into())));
        let kind = b.get("kind").filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_else(|| if month.as_ref().map(js::truthy).unwrap_or(false) { "dated".into() } else { ENR.into() });
        let pc = if kind == ENR {
            let slice = api.retention_slice(&pid, &key, cancel).await?;
            let rows = slice.get("rows").and_then(|r| r.get("enrollments")).and_then(|v| v.as_array()).cloned().unwrap_or_default();
            enrollment_bucket_digest(st, &class_id, &rows)?
        } else {
            let m = month.as_ref().map(js::to_js_string).unwrap_or_default();
            let mut pc = retention_dated_digest(st, &class_id, &m)?;
            if pc["hash"] != b["hash"] {
                let slice = api.retention_slice(&pid, &key, cancel).await?;
                let rows = slice.get("rows").filter(|v| js::truthy(v)).cloned().unwrap_or(json!({}));
                merge_dated_slice(st, &class_id, &rows, &now)?;
                pc = retention_dated_digest(st, &class_id, &m)?;
            }
            pc
        };
        let matched = pc["hash"] == b["hash"];
        buckets.push(json!({
            "key": key, "classId": b["classId"], "month": month.unwrap_or(Value::Null), "kind": kind,
            "server": { "counts": b.get("counts").cloned().unwrap_or(Value::Null), "hash": b.get("hash").cloned().unwrap_or(Value::Null) },
            "pc": { "counts": pc["counts"], "hash": pc["hash"], "missing": pc.get("missing").cloned().unwrap_or(json!([])) },
            "match": matched,
        }));
    }
    let ok = buckets.iter().all(|x| x["match"] == json!(true));
    let o = |k: &str| proposal.get(k).cloned().unwrap_or(Value::Null);
    Ok(Some(json!({ "proposalId": pid, "termsHash": o("termsHash"), "window": o("window"), "expiresAt": o("expiresAt"), "skipped": o("skipped"), "buckets": buckets, "ok": ok, "checkedAt": now() })))
}

/// 확정 전 조건 검사. 빈 목록이면 통과.
pub fn retention_blockers(st: &PcStore, now_iso: &str) -> Result<Vec<String>> {
    let mut out = vec![];
    let (last, acked) = st.inbox_cursor()?;
    let latest = st.latest_backup()?;
    let now_ms = js::parse_ms(now_iso).unwrap_or(0);
    let stale = match latest.as_ref().and_then(|b| b.get("at")).and_then(|v| v.as_str()).and_then(js::parse_ms) {
        None => true,
        Some(at) => now_ms - at > 24 * 3600 * 1000,
    };
    if stale {
        out.push("24시간 내 백업이 없습니다.".into());
    }
    if last > acked {
        out.push("받은편지함에 아직 확인(ack)하지 않은 사건이 있습니다.".into());
    }
    if !st.pending_outbox(1)?.is_empty() {
        out.push("서버에 올리지 않은 PC 변경이 있습니다.".into());
    }
    if !st.list_handovers(true)?.is_empty() {
        out.push("수업 종료 이관이 끝나지 않은 수업이 있습니다.".into());
    }
    Ok(out)
}

/// 사람이 [서버에서 정리] 를 누른 뒤. checked 는 check_retention 결과.
pub async fn commit_retention(api: &Api, st: &mut PcStore, backup: &BackupManager, checked: &Value, now: &(dyn Fn() -> String + Send + Sync), cancel: Option<&Cancel>) -> Result<Value> {
    let buckets = checked.get("buckets").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    if checked.get("ok") != Some(&json!(true)) {
        let bad: Vec<Value> = buckets.iter().filter(|b| b["match"] != json!(true)).map(|b| b["key"].clone()).collect();
        return Err(PcError::new("RETENTION_MISMATCH", "대조가 일치하지 않아 정리할 수 없습니다.").with_extra(json!({ "buckets": bad })));
    }
    let blockers = retention_blockers(st, &now())?;
    if !blockers.is_empty() {
        return Err(PcError::new("RETENTION_BLOCKED", blockers.join(" ")).with_detail(json!(blockers)).with_extra(json!({ "blockers": blockers })));
    }
    let b = backup.backup_now(st)?;
    let mut hashes = Map::new();
    for x in &buckets {
        hashes.insert(js::to_js_string(&x["key"]), x["pc"]["hash"].clone());
    }
    let pid = checked["proposalId"].clone();
    let r = match api.retention_commit(&json!({ "proposalId": pid, "hashes": hashes, "backupAt": b.at }), cancel).await {
        Ok(r) => r,
        Err(e) => {
            if e.http_status().is_some() && !e.code.is_empty() {
                let reason = e.extra.get("reason").cloned().unwrap_or(Value::Null);
                return Err(PcError::new(e.code.clone(), e.message.clone()).with_extra(json!({ "reason": reason, "body": e.extra })));
            }
            return Err(e);
        }
    };
    let (mut a, mut n, mut ei) = (0i64, 0i64, 0i64);
    for x in &buckets {
        let c = &x["pc"]["counts"];
        a += c.get("attendance").and_then(|v| v.as_i64()).unwrap_or(0);
        n += c.get("notices").and_then(|v| v.as_i64()).unwrap_or(0);
        ei += c.get("enrollmentsInactive").and_then(|v| v.as_i64()).unwrap_or(0);
    }
    let counts = json!({ "attendance": a, "notices": n, "enrollmentsInactive": ei, "buckets": buckets.len() });
    let run_id = r.get("runId").filter(|v| js::truthy(v)).map(js::to_js_string).unwrap_or_else(|| format!("{}-{}", js::to_js_string(&pid), chrono::Utc::now().timestamp_millis()));
    let deleted = r.get("deleted").cloned().unwrap_or(Value::Null);
    let replay = r.get("replay").map(js::truthy).unwrap_or(false);
    let mut log_counts = counts.as_object().cloned().unwrap();
    log_counts.insert("deleted".into(), deleted.clone());
    log_counts.insert("replay".into(), json!(replay));
    st.record_retention(&run_id, pid.as_str(), Some(&now()), &Value::Object(log_counts), &Value::Object(hashes))?;
    Ok(json!({ "runId": r.get("runId").cloned().unwrap_or(Value::Null), "deleted": deleted, "replay": replay, "counts": counts }))
}
