//! 서버 D1 → PC 원본 부트스트랩 (agent/src/pc/migration/bootstrap.mjs).

use super::client::{retried_after_transient, BootstrapClient};
use super::contract::{count_of, hash_rows, normalize_row, NAME_BROKEN, PARTS};
use crate::error::{PcError, Result};
use crate::js;
use crate::store::{write_backup, PcStore, W};
use serde_json::{json, Map, Value};

pub const DONE_PENDING_META: &str = "bootstrap_done_pending";
const DONE_DEFINITELY_NOT_APPLIED: [&str; 3] = ["BOOTSTRAP_MISMATCH", "APPROVAL_CODE", "MIGRATION_CANCELLED"];

fn berr(code: &str, msg: impl Into<String>) -> PcError {
    PcError::new(code, msg)
}
fn cancelled_by_admin(e: &PcError) -> bool {
    e.code == "MIGRATION_CANCELLED" || (e.code == "PC_MODE_OFF" && e.message.contains("data_mode=server"))
}

/// 남아 있는 미확정 done 본문(없으면 None).
pub fn pending_done(st: &PcStore) -> Result<Option<Value>> {
    let Some(raw) = st.get_meta(DONE_PENDING_META)? else { return Ok(None) };
    if raw.is_empty() {
        return Ok(None);
    }
    Ok(serde_json::from_str::<Value>(&raw).ok().filter(|v| v.is_object() && js::truthy(v.get("body").unwrap_or(&Value::Null))))
}

fn sv(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        other => Some(js::to_js_string(other)),
    }
}

/// 한 part 의 행 묶음을 원본에 적용(멱등 upsert). 반환 {applied, broken}.
pub fn apply_rows(st: &mut PcStore, part: &str, rows: &[Value]) -> Result<Value> {
    let mut broken = 0;
    for row in rows {
        let g = |k: &str| js::get(row, k);
        match part {
            "classes" => {
                let rv = g("rowVersion");
                let n = js::to_number(rv);
                let rev = if !rv.is_null() && n.is_finite() && n.fract() == 0.0 { Some(Some(n as i64)) } else { None };
                let mut cls = row.as_object().cloned().unwrap_or_default();
                cls.remove("rowVersion");
                let w = W { source: Some("bootstrap".into()), server_rev: rev, ..Default::default() };
                st.upsert_class(&Value::Object(cls), w)?;
            }
            "terms" => {
                st.put_terms(row)?;
            }
            "members" => {
                let broken_row = js::truthy(g("nameBroken")) || !js::truthy(g("name"));
                if broken_row {
                    broken += 1;
                }
                st.upsert_member(&json!({ "memberNo": g("memberNo"), "name": if broken_row { json!(NAME_BROKEN) } else { g("name").clone() }, "nameBroken": broken_row }), W::src("bootstrap"))?;
            }
            "enrollments" => {
                let status = if js::truthy(g("status")) { g("status").clone() } else { json!("active") };
                let eff = if js::truthy(g("effective")) { js::to_js_string(g("effective")) } else { "1970-01-01T00:00:00.000Z".into() };
                st.upsert_enrollment(&json!({ "classId": g("classId"), "memberNo": g("memberNo"), "status": status }), W::src("bootstrap").effective(eff).actor(Some("bootstrap".into())))?;
            }
            "attendance" => {
                let rv = g("rowVersion");
                let mut w = W::src("bootstrap");
                if !rv.is_null() {
                    w.server_rev = Some(js::i_of(rv));
                }
                st.set_attendance(
                    &json!({ "classId": g("classId"), "memberNo": g("memberNo"), "sessionDate": g("sessionDate"), "roundNo": g("roundNo"), "status": g("status"), "recordedAt": g("recordedAt"), "recordedBy": g("recordedBy") }),
                    w,
                )?;
            }
            "notices" => {
                st.upsert_absence_notice(
                    &js::to_js_string(g("classId")),
                    &js::to_js_string(g("memberNo")),
                    &js::to_js_string(g("sessionDate")),
                    sv(g("submittedAt")).as_deref(),
                    sv(g("method")).as_deref(),
                )?;
            }
            "interventions" => {
                let by = if js::truthy(g("recordedBy")) { g("recordedBy").clone() } else { json!("web") };
                st.record_intervention(
                    &json!({ "id": g("id"), "classId": g("classId"), "memberNo": g("memberNo"), "sessionDate": g("sessionDate"), "action": g("action"), "reasons": g("reasons"), "recordedBy": by, "recordedAt": g("recordedAt") }),
                    "bootstrap",
                )?;
                if js::truthy(g("deletedAt")) {
                    st.delete_intervention(&js::to_js_string(g("id")), sv(g("deletedAt")).as_deref(), sv(g("deletedBy")).as_deref())?;
                }
            }
            "analysisContext" => {
                for e in g("entries").as_array().cloned().unwrap_or_default() {
                    st.put_analysis_context(&js::to_js_string(&e[0]), &e[1])?;
                }
            }
            _ => {}
        }
    }
    Ok(json!({ "applied": rows.len(), "broken": broken }))
}

/// 받은 키가 원본 DB 에 전부 있는가. 없는 건수.
pub fn missing_in_store(st: &PcStore, part: &str, rows: &[Value]) -> Result<i64> {
    let mut missing = 0;
    for r in rows {
        let s = |k: &str| js::to_js_string(js::get(r, k));
        let ok = match part {
            "classes" => st.get_class(&s("id"))?.is_some(),
            "members" => st.get_member(&s("memberNo"))?.is_some(),
            "enrollments" => st.get_enrollment(&s("classId"), &s("memberNo"))?.is_some(),
            "attendance" => st.get_attendance(&s("classId"), &s("memberNo"), &s("sessionDate"))?.is_some(),
            "interventions" => st.get_intervention(&s("id"))?.is_some(),
            "notices" => st
                .one("SELECT 1 FROM absence_notices WHERE class_id=? AND member_no=? AND session_date=?", rusqlite::params![s("classId"), s("memberNo"), s("sessionDate")])?
                .is_some(),
            "analysisContext" => {
                let mut all = true;
                for e in js::get(r, "entries").as_array().cloned().unwrap_or_default() {
                    if st.one("SELECT 1 FROM analysis_context WHERE key=?", rusqlite::params![js::to_js_string(&e[0])])?.is_none() {
                        all = false;
                    }
                }
                all
            }
            _ => true,
        };
        if !ok {
            missing += 1;
        }
    }
    Ok(missing)
}

pub struct BackupTarget {
    pub backup_directory: String,
    pub backup_key: String,
}

pub struct BootstrapOpts<'a> {
    pub backup: Option<BackupTarget>,
    pub dry_run: bool,
    pub log: &'a (dyn Fn(&str) + Send + Sync),
    pub parts: Vec<&'a str>,
    pub resume_done: bool,
    pub allow_existing: bool,
}
impl<'a> BootstrapOpts<'a> {
    pub fn new(log: &'a (dyn Fn(&str) + Send + Sync)) -> Self {
        BootstrapOpts { backup: None, dry_run: false, log, parts: PARTS.to_vec(), resume_done: false, allow_existing: false }
    }
}

fn num_or_null(v: Option<f64>) -> Value {
    v.map(js::num).unwrap_or(Value::Null)
}

pub async fn run_bootstrap(st: &mut PcStore, client: &BootstrapClient, o: &BootstrapOpts<'_>) -> Result<Value> {
    let log = o.log;
    if let Some(at) = st.get_meta("bootstrap_at")? {
        return Ok(json!({ "skipped": true, "bootstrapAt": at, "message": "이미 부트스트랩을 마친 원본입니다(done 전송 완료). 다시 받지 않습니다." }));
    }
    let new_file = "새 원본 DB 파일 경로(--db)로 다시 실행해 주세요. 이 파일은 지우지 말고 따로 보관하십시오.";
    if let Some(c) = st.get_meta("migration_cancelled")?.filter(|s| !s.is_empty()) {
        return Err(berr("db_from_cancelled", format!("이 원본 DB 는 관리 화면에서 취소된 전환에서 만든 것입니다({}). {}", c, new_file)));
    }
    let tag = client.code_tag.clone();
    let prev_tag = st.get_meta("bootstrap_code")?.filter(|s| !s.is_empty());
    let progress = st.get_meta("bootstrap_progress")?.filter(|s| !s.is_empty());
    if progress.is_some() && prev_tag.as_deref().map(|p| p != tag).unwrap_or(false) {
        return Err(berr("db_from_other_attempt", format!("이 원본 DB 는 다른 승인 코드(이전 전환 시도)로 받다 만 것입니다. {}", new_file)));
    }
    if progress.is_none() && !o.allow_existing {
        let c = st.counts()?;
        let n = |k: &str| c[k].as_i64().unwrap_or(0);
        let rows = n("classes") + n("members") + n("enrollments") + n("attendance") + n("interventions");
        if rows > 0 {
            return Err(berr("db_not_empty", format!("이 원본 DB 에 이미 자료가 {}건 있습니다(부트스트랩 전). 서버에서 받는 이행은 빈 DB 에만 합니다. {}", rows, new_file)));
        }
    }
    if prev_tag.is_none() {
        st.set_meta("bootstrap_code", Some(&tag))?;
    }
    let pending = pending_done(st)?;
    if o.resume_done && pending.is_none() {
        return Err(berr("no_pending_done", "다시 보낼 done 이 없습니다(이 원본은 done 을 보낸 적이 없습니다). --resume-done 없이 다시 실행하십시오."));
    }
    if let Some(p) = pending {
        if o.dry_run {
            return Ok(json!({ "dryRun": true, "done": false, "donePending": true, "pendingSince": p.get("at").cloned().unwrap_or(Value::Null),
                "message": "앞서 보낸 done 이 확정되지 않았습니다. --commit 으로 다시 실행하면 받기 없이 done 만 다시 보냅니다(드라이런은 보내지 않음)." }));
        }
        log("[이행] 앞서 보낸 done 이 확정되지 않았습니다 — 받기를 건너뛰고 같은 본문으로 done 을 다시 보냅니다.");
        let body = p["body"].clone();
        let mut report = Map::new();
        report.insert("resumed".into(), json!(true));
        report.insert("received".into(), body.get("counts").cloned().unwrap_or(Value::Null));
        report.insert("hashes".into(), body.get("hashes").cloned().unwrap_or(Value::Null));
        report.insert("inboxSeq".into(), body.get("seq").cloned().unwrap_or(Value::Null));
        report.insert("backupAt".into(), body.get("backupAt").cloned().unwrap_or(Value::Null));
        report.insert("mismatches".into(), json!([]));
        report.insert("dryRun".into(), json!(false));
        match send_done(st, client, &body, report, true, log).await {
            Ok(v) => return Ok(v),
            Err(e) => {
                if o.resume_done || !DONE_DEFINITELY_NOT_APPLIED.contains(&e.code.as_str()) {
                    return Err(e);
                }
                log(&format!("[이행] 서버가 앞선 done 을 반영하지 않았다고 답했습니다({}) — 처음부터 다시 받습니다.", e.code));
            }
        }
    }
    let backup = match (&o.backup, o.dry_run) {
        (_, true) => None,
        (Some(b), false) if !b.backup_directory.is_empty() && !b.backup_key.is_empty() => Some(b),
        _ => return Err(berr("backup_required", "백업 폴더와 백업 키가 있어야 부트스트랩을 마칠 수 있습니다(--backup-dir, 설정 파일).")),
    };
    let mut report = Map::new();
    for k in ["parts", "received", "serverCounts", "hashes", "serverHashes"] {
        report.insert(k.into(), json!({}));
    }
    report.insert("mismatches".into(), json!([]));
    report.insert("brokenNames".into(), json!(0));
    report.insert("replayedPages".into(), json!(0));
    report.insert("appliedPages".into(), json!(0));
    report.insert("inboxSeq".into(), Value::Null);
    report.insert("dryRun".into(), json!(o.dry_run));
    let mut mismatches: Vec<Value> = vec![];
    let (mut broken_names, mut replayed_pages, mut applied_pages) = (0i64, 0i64, 0i64);
    let mut inbox_seq: Option<f64> = None;
    for part in &o.parts {
        let part = *part;
        let mut all: Vec<Value> = vec![];
        let mut raw: Vec<Value> = vec![];
        let mut page = 0i64;
        let mut server_hash: Option<String> = None;
        let mut server_count: Option<f64> = None;
        let mut pages = 0;
        loop {
            let res = match client.get_part(part, page).await {
                Ok(r) => r,
                Err(e) => {
                    if cancelled_by_admin(&e) && st.get_meta("bootstrap_progress")?.filter(|s| !s.is_empty()).is_some() {
                        st.set_meta("migration_cancelled", Some(&js::now_iso()))?;
                        return Err(berr("migration_cancelled", "웹 관리 화면에서 원본 PC 전환이 취소되었습니다(기관은 서버 모드). 이 PC 원본은 쓰지 마십시오.").with_detail(json!({ "serverCode": e.code })));
                    }
                    return Err(e);
                }
            };
            if res.get("part").and_then(|v| v.as_str()) != Some(part) {
                return Err(berr("bad_response", format!("서버가 다른 part 를 돌려주었습니다({} → {}).", part, res.get("part").map(js::to_js_string).unwrap_or_else(|| "undefined".into()))));
            }
            let raw_rows: Vec<Value> = res.get("rows").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let rows: Vec<Value> = raw_rows.iter().map(|r| normalize_row(part, r)).collect::<Result<_>>()?;
            if let Some(h) = res.get("hash").filter(|v| js::truthy(v)) {
                server_hash = Some(js::to_js_string(h));
            }
            if let Some(c) = count_of(res.get("counts").unwrap_or(&Value::Null), part) {
                server_count = Some(c);
            }
            if let Some(s) = res.get("inboxSeq").filter(|v| !v.is_null()) {
                let n = js::to_number(s);
                inbox_seq = Some(inbox_seq.unwrap_or(0.0).max(n));
            }
            let page_hash = hash_rows(&raw_rows);
            let rows_for_apply = rows.clone();
            let req = json!({ "part": part, "page": page, "hash": page_hash, "n": rows.len() });
            let (replayed, result) = st.operation(
                &format!("bootstrap|{}|{}|{}", part, page, &page_hash[..16]),
                "server",
                Some("bootstrap"),
                "bootstrap.page",
                Some(part),
                Some(&req),
                move |s| apply_rows(s, part, &rows_for_apply),
            )?;
            if replayed {
                replayed_pages += 1;
            } else {
                applied_pages += 1;
            }
            broken_names += result.get("broken").and_then(|v| v.as_i64()).unwrap_or(0);
            let n = rows.len();
            all.extend(rows);
            raw.extend(raw_rows);
            pages += 1;
            st.set_meta("bootstrap_progress", Some(&js::stringify(&json!({ "part": part, "page": page, "at": js::now_iso() }))))?;
            log(&format!("[이행] {} 페이지 {}: {}건 {}", part, page + 1, n, if replayed { "(이미 적용됨, 건너뜀)" } else { "적용" }));
            if !js::truthy(res.get("more").unwrap_or(&Value::Null)) {
                break;
            }
            page += 1;
        }
        let hash = hash_rows(&raw);
        let sc = num_or_null(server_count);
        let sh = server_hash.clone().map(Value::String).unwrap_or(Value::Null);
        report["parts"][part] = json!({ "received": all.len(), "pages": pages, "serverCount": sc, "hash": hash, "serverHash": sh });
        report["received"][part] = json!(all.len());
        report["serverCounts"][part] = sc.clone();
        report["hashes"][part] = json!(hash);
        report["serverHashes"][part] = sh;
        if server_count.map(|c| c != all.len() as f64).unwrap_or(true) {
            mismatches.push(json!({ "part": part, "kind": "count", "received": all.len(), "server": sc }));
        }
        if server_hash.as_deref() != Some(hash.as_str()) {
            mismatches.push(json!({ "part": part, "kind": "hash" }));
        }
        let missing = missing_in_store(st, part, &all)?;
        if missing > 0 {
            mismatches.push(json!({ "part": part, "kind": "missing_in_db", "missing": missing }));
        }
        log(&format!(
            "[이행] {} 합계 {}건 (서버 {}건) 해시 {}{}",
            part,
            all.len(),
            server_count.map(js::num_str).unwrap_or_else(|| "?".into()),
            if server_hash.as_deref() == Some(hash.as_str()) { "일치" } else { "불일치" },
            if missing > 0 { format!(" DB 누락 {}건", missing) } else { String::new() }
        ));
    }
    report.insert("mismatches".into(), Value::Array(mismatches.clone()));
    report.insert("brokenNames".into(), json!(broken_names));
    report.insert("replayedPages".into(), json!(replayed_pages));
    report.insert("appliedPages".into(), json!(applied_pages));
    report.insert("inboxSeq".into(), num_or_null(inbox_seq));
    if !mismatches.is_empty() {
        return Err(berr("mismatch", format!("표별 대조 불일치 {}건 — done 을 보내지 않았습니다. 다시 실행하면 이어서 받습니다.", mismatches.len())).with_detail(Value::Object(report)));
    }
    if o.dry_run {
        report.insert("done".into(), json!(false));
        report.insert("message".into(), json!("드라이런: 대조까지만 하고 백업·done 은 하지 않았습니다."));
        return Ok(Value::Object(report));
    }
    let backup = backup.unwrap();
    if let Some(s) = inbox_seq {
        st.advance_inbox(s as i64)?;
    }
    let snap = write_backup(st, &backup.backup_directory, &backup.backup_key, &crate::system_clock())?;
    report.insert("backupAt".into(), json!(snap.at));
    report.insert("backupPath".into(), json!(snap.path));
    let latest_ack = st.latest_backup()?.and_then(|r| r.get("ack_seq").and_then(|v| v.as_f64()));
    if latest_ack.map(|a| a < inbox_seq.unwrap_or(0.0)).unwrap_or(false) {
        return Err(berr("backup_required", "백업이 inbox seq 를 담지 못했습니다."));
    }
    let body = json!({ "counts": report["received"], "hashes": report["hashes"], "seq": js::num(inbox_seq.unwrap_or(0.0)), "backupAt": snap.at });
    send_done(st, client, &body, report, false, log).await
}

async fn send_done(st: &mut PcStore, client: &BootstrapClient, body: &Value, mut report: Map<String, Value>, resumed: bool, log: &(dyn Fn(&str) + Send + Sync)) -> Result<Value> {
    st.set_meta(DONE_PENDING_META, Some(&js::stringify(&json!({ "body": body, "at": js::now_iso() }))))?;
    let done_res = match client.done(body).await {
        Ok(r) => r,
        Err(e) => {
            if cancelled_by_admin(&e) {
                st.set_meta(DONE_PENDING_META, None)?;
                st.set_meta("migration_cancelled", Some(&js::now_iso()))?;
                return Err(berr("migration_cancelled", "웹 관리 화면에서 원본 PC 전환이 취소되었습니다(기관은 서버 모드). 이 PC 원본은 쓰지 마십시오 — 다시 전환하려면 관리 화면에서 [원본 PC로 전환 시작] 부터 다시 하고, 새 원본 DB 파일로 이행하십시오.")
                    .with_detail(json!({ "serverCode": e.code })));
            }
            if DONE_DEFINITELY_NOT_APPLIED.contains(&e.code.as_str()) {
                st.set_meta(DONE_PENDING_META, None)?;
            }
            if e.code == "PC_MODE_OFF" && (resumed || retried_after_transient(&e)) {
                return Err(berr("done_unconfirmed", "done 응답을 받지 못한 채 서버가 이미 PC 모드라고 답했습니다(승인 코드 만료). 웹 관리 화면에서 기관 모드가 pc 인지 확인하고, 맞으면 새 승인 코드 없이 이 PC 원본을 그대로 쓰면 됩니다(--mark-bootstrapped).")
                    .with_detail(json!({ "serverCode": e.code })));
            }
            if ["CONTROL_DOWN", "BOOTSTRAP_INCOMPLETE", "NETWORK"].contains(&e.code.as_str()) {
                return Err(berr("done_retry", format!("서버가 done 을 아직 확정하지 못했습니다({}). 잠시 뒤 같은 명령으로 다시 실행하면 받기 없이 done 만 다시 보냅니다.", e.code))
                    .with_detail(json!({ "serverCode": e.code })));
            }
            return Err(e);
        }
    };
    let replayed = js::truthy(done_res.get("replayed").unwrap_or(&Value::Null));
    if replayed {
        log("[이행] done 재전송 → 서버가 replayed 로 답함(앞선 요청이 이미 반영됨).");
    }
    report.insert("done".into(), json!(true));
    report.insert("serverMode".into(), done_res.get("mode").cloned().unwrap_or(Value::Null));
    report.insert("purgedInterventions".into(), done_res.get("purgedInterventions").cloned().unwrap_or(Value::Null));
    report.insert("doneReplayed".into(), json!(replayed));
    let counts = body.get("counts").cloned().unwrap_or(Value::Null);
    let mut detail = json!({ "counts": counts, "seq": body.get("seq").cloned().unwrap_or(Value::Null), "backupAt": body.get("backupAt").cloned().unwrap_or(Value::Null) });
    if resumed {
        detail["resumed"] = json!(true);
    }
    st.transaction(|s| {
        s.set_meta("bootstrap_at", Some(&js::now_iso()))?;
        s.set_meta("bootstrap_counts", Some(&js::stringify(&counts)))?;
        s.set_meta(DONE_PENDING_META, None)?;
        s.audit(Some("bootstrap"), "bootstrap.done", None, &detail)
    })?;
    log(&format!(
        "[이행] done 전송 완료 — 서버 모드 {}, 서버 개입 삭제 {}건",
        done_res.get("mode").map(js::to_js_string).unwrap_or_else(|| "undefined".into()),
        done_res.get("purgedInterventions").filter(|v| !v.is_null()).map(js::to_js_string).unwrap_or_else(|| "?".into())
    ));
    Ok(Value::Object(report))
}
