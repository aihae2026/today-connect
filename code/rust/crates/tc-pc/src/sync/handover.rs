//! 수업 종료 이관 (agent/src/pc/sync/handover.mjs).
//! class.end 수신 → (C9) 미전송 push 먼저 → part 별 page=0.. 전부 받기 → 저장 → 종료 → PC 재구성 해시 대조 → 백업 → ack.

use super::apply::{apply_attendance_set, apply_roster_upsert, attendance_row, handover_digest, handover_enrollment_row, handover_hash_of, notice_row, pick_present, Ctx};
use super::client::Inner;
use crate::error::{PcError, Result};
use crate::js;
use crate::rounds::round_no_for;
use crate::store::{PcStore, W};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

const PARTS: &[&str] = &["enrollments", "attendance", "notices"];

pub struct Part {
    pub rows: Vec<Value>,
    pub counts: Value,
    pub hash: Value,
}

/// 이 수업에서 서버 값과 다른 PC dirty 행(출결·등록).
pub fn unsynced_rows(st: &PcStore, class_id: &str, parts: &HashMap<&str, Part>) -> Result<Vec<Value>> {
    let mut out = vec![];
    let srv_att: HashMap<String, &Value> = parts["attendance"].rows.iter().map(|r| (format!("{}|{}", js::to_js_string(&r["memberNo"]), js::to_js_string(&r["sessionDate"])), r)).collect();
    for a in st.all("SELECT member_no, session_date, status, round_no, deleted_at FROM attendance WHERE class_id=? AND dirty=1", [class_id])? {
        let mno = js::to_js_string(&a["member_no"]);
        let sd = js::to_js_string(&a["session_date"]);
        let sv = srv_att.get(&format!("{}|{}", mno, sd));
        let pc_status = if a["deleted_at"].is_null() { a["status"].clone() } else { Value::Null };
        let differs = match sv {
            None => !pc_status.is_null(),
            Some(sv) => sv.get("status").cloned().unwrap_or(Value::Null) != pc_status,
        };
        if differs {
            let server = sv.map(|sv| json!({ "status": sv.get("status").cloned().unwrap_or(Value::Null), "roundNo": sv.get("roundNo").cloned().unwrap_or(Value::Null), "recordedAt": sv.get("recordedAt").cloned().unwrap_or(Value::Null), "recordedBy": sv.get("recordedBy").cloned().unwrap_or(Value::Null) })).unwrap_or(Value::Null);
            out.push(json!({ "key": format!("{}|{}|{}", class_id, mno, sd), "kind": "attendance", "memberNo": mno, "sessionDate": sd, "pc": { "status": pc_status, "roundNo": a["round_no"] }, "server": server }));
        }
    }
    let srv_enr: HashMap<String, &Value> = parts["enrollments"].rows.iter().map(|r| (js::to_js_string(&r["memberNo"]), r)).collect();
    for e in st.all("SELECT member_no, status FROM enrollments WHERE class_id=? AND dirty=1", [class_id])? {
        let mno = js::to_js_string(&e["member_no"]);
        let sv = srv_enr.get(&mno);
        let st_s = e["status"].clone();
        let differs = match sv {
            None => st_s.as_str() == Some("active"),
            Some(sv) => sv.get("status").filter(|v| !v.is_null()).cloned().unwrap_or(json!("active")) != st_s,
        };
        if differs {
            let server = sv.map(|sv| json!({ "status": sv.get("status").filter(|v| !v.is_null()).cloned().unwrap_or(json!("active")) })).unwrap_or(Value::Null);
            out.push(json!({ "key": format!("{}|{}", class_id, mno), "kind": "enrollment", "memberNo": mno, "pc": { "status": st_s }, "server": server }));
        }
    }
    Ok(out)
}

fn first_non_null(vals: &[&Value]) -> Value {
    vals.iter().find(|v| !v.is_null()).map(|v| (*v).clone()).unwrap_or(Value::Null)
}

impl Inner {
    async fn fetch_part(&self, class_id: &str, part: &str) -> Result<Part> {
        let mut rows = vec![];
        let mut counts = Value::Null;
        let mut hash = Value::Null;
        let mut page = 0i64;
        for _ in 0..1000 {
            let c = self.cancel();
            let r = self.api.handover(class_id, part, page, Some(&c)).await?;
            rows.extend(r.get("rows").and_then(|v| v.as_array()).cloned().unwrap_or_default());
            if let Some(v) = r.get("counts").filter(|v| !v.is_null()) {
                counts = v.clone();
            }
            if let Some(v) = r.get("hash").filter(|v| !v.is_null()) {
                hash = v.clone();
            }
            if !r.get("more").map(js::truthy).unwrap_or(false) {
                break;
            }
            page += 1;
        }
        Ok(Part { rows, counts, hash })
    }

    /// 이관 한 건. 반환 {status:'acked'|'mismatch'|'pending-push'|..., reason?, …}.
    pub(crate) async fn process_handover(&self, st: &mut PcStore, class_id: &str, push_first: bool) -> Result<Value> {
        let Some(entry) = st.get_handover(class_id)? else { return Ok(json!({ "status": "absent" })) };
        if entry["status"].as_str() == Some("acked") {
            return Ok(json!({ "status": "acked" }));
        }
        if push_first && !st.pending_outbox(1)?.is_empty() {
            self.push_pending(st).await?;
        }
        if !st.pending_outbox(1)?.is_empty() {
            return Ok(json!({ "status": "pending-push" }));
        }
        let mut parts: HashMap<&str, Part> = HashMap::new();
        for p in PARTS {
            parts.insert(p, self.fetch_part(class_id, p).await?);
        }
        let server_hash = first_non_null(&[&parts["notices"].hash, &parts["attendance"].hash, &parts["enrollments"].hash, &entry["hash"]]);
        let server_counts = {
            let v = first_non_null(&[&parts["notices"].counts, &parts["attendance"].counts, &parts["enrollments"].counts, &entry["counts"]]);
            if v.is_null() {
                json!({})
            } else {
                v
            }
        };
        let received_at = self.iso();

        // 전송 무결성
        let enr: Vec<Value> = parts["enrollments"].rows.iter().map(handover_enrollment_row).collect();
        let att: Vec<Value> = parts["attendance"].rows.iter().map(attendance_row).collect();
        let not: Vec<Value> = parts["notices"].rows.iter().map(notice_row).collect();
        let received_hash = handover_hash_of(&enr, &att, &not);
        if js::truthy(&server_hash) && json!(received_hash) != server_hash {
            st.upsert_handover(&json!({ "classId": class_id, "status": "mismatch", "receivedAt": received_at, "counts": { "server": server_counts, "transfer": true } }))?;
            self.warn(&format!("[이관] {} 전송 해시 불일치(받은 행 ≠ 서버 해시)", class_id));
            return Ok(json!({ "status": "mismatch", "reason": "transfer" }));
        }

        // PC 미확정(dirty) 행 가드
        let unsynced = unsynced_rows(st, class_id, &parts)?;
        if !unsynced.is_empty() {
            let keys: Vec<Value> = unsynced.iter().take(20).map(|u| u["key"].clone()).collect();
            let items: Vec<Value> = unsynced.iter().take(200).cloned().collect();
            st.upsert_handover(&json!({ "classId": class_id, "status": "mismatch", "receivedAt": received_at, "counts": { "server": server_counts, "pcUnsynced": unsynced.len(), "keys": keys, "items": items } }))?;
            self.warn(&format!("[이관] {} PC 미확정 수정 {}건 — 덮지 않고 멈춤", class_id, unsynced.len()));
            return Ok(json!({ "status": "mismatch", "reason": "pc-unsynced", "keys": unsynced.iter().map(|u| u["key"].clone()).collect::<Vec<_>>() }));
        }

        let ctx = Ctx { now: self.now_fn(), ..Ctx::default() };
        let ended_at = if js::truthy(&entry["requested_at"]) { js::to_js_string(&entry["requested_at"]) } else { received_at.clone() };
        st.transaction(|st| {
            if st.get_class(class_id)?.is_none() {
                st.upsert_class(&json!({ "id": class_id, "name": format!("(종료된 수업 {})", class_id) }), W::src("web"))?;
                st.audit(Some("server"), "handover.class-stub", Some(class_id), &json!({}))?;
            }
            for r in &parts["enrollments"].rows {
                let status = r.get("status").filter(|v| !v.is_null()).cloned().unwrap_or(json!("active"));
                let mut p = Map::new();
                p.insert("name".into(), r.get("name").cloned().unwrap_or(Value::Null));
                p.insert("status".into(), status);
                if let Some(nb) = r.get("nameBroken") {
                    p.insert("nameBroken".into(), nb.clone());
                }
                apply_roster_upsert(st, &format!("{}|{}", class_id, js::to_js_string(&r["memberNo"])), &Value::Object(p), &ctx)?;
            }
            for r in &parts["attendance"].rows {
                let mno = js::to_js_string(&r["memberNo"]);
                if st.get_member(&mno)?.is_none() {
                    st.upsert_member(&json!({ "memberNo": mno, "name": "(이름 확인 필요)", "nameBroken": true }), W::src("web"))?;
                }
                apply_attendance_set(st, &format!("{}|{}|{}", class_id, mno, js::to_js_string(&r["sessionDate"])), &pick_present(r, &["roundNo", "status", "recordedAt", "recordedBy"]), &ctx)?;
            }
            for r in &parts["notices"].rows {
                st.upsert_absence_notice(class_id, &js::to_js_string(&r["memberNo"]), &js::to_js_string(&r["sessionDate"]), js::s_of(js::get(r, "submittedAt")).as_deref(), js::s_of(js::get(r, "method")).as_deref())?;
            }
            st.end_class(class_id, W::src("web").at(ended_at.clone()).by(Some("web".into())))?;
            Ok(())
        })?;

        let pc = handover_digest(st, class_id)?;
        let counts_match = PARTS.iter().all(|k| {
            let s = js::to_number(server_counts.get(*k).unwrap_or(&Value::Null));
            let s = if server_counts.get(*k).is_none() { f64::NAN } else { s };
            pc["counts"][*k].as_f64() == Some(s)
        });
        let hash_match = !js::truthy(&server_hash) || pc["hash"] == server_hash;
        if !counts_match || !hash_match {
            st.upsert_handover(&json!({ "classId": class_id, "status": "mismatch", "receivedAt": received_at, "counts": { "pc": pc["counts"], "server": server_counts }, "hash": pc["hash"] }))?;
            self.warn(&format!(
                "[이관] {} 대조 불일치({}) pc={} server={}",
                class_id,
                if counts_match { "hash" } else { "counts" },
                js::stringify(&pc["counts"]),
                js::stringify(&server_counts)
            ));
            return Ok(json!({ "status": "mismatch", "reason": if counts_match { "hash" } else { "counts" }, "pcCounts": pc["counts"], "serverCounts": server_counts, "hash": pc["hash"] }));
        }
        st.upsert_handover(&json!({ "classId": class_id, "status": "received", "receivedAt": received_at, "counts": pc["counts"], "hash": pc["hash"] }))?;

        let b = self.backup.backup_now(st)?;
        let c = self.cancel();
        if let Err(e) = self.api.handover_ack(class_id, &json!({ "counts": pc["counts"], "hash": pc["hash"], "backupAt": b.at }), Some(&c)).await {
            if e.http_status().is_some() {
                match e.code.as_str() {
                    "HANDOVER_MISMATCH" => {
                        let sc = e.extra.get("server").and_then(|s| s.get("counts")).filter(|v| !v.is_null()).cloned().unwrap_or(server_counts.clone());
                        st.upsert_handover(&json!({ "classId": class_id, "status": "mismatch", "counts": { "pc": pc["counts"], "server": sc }, "hash": pc["hash"] }))?;
                        return Ok(json!({ "status": "mismatch", "reason": "server", "server": e.extra.get("server").cloned().unwrap_or(Value::Null) }));
                    }
                    "HANDOVER_PENDING_PUSH" => {
                        st.upsert_handover(&json!({ "classId": class_id, "status": "pending" }))?;
                        return Ok(json!({ "status": "pending-push" }));
                    }
                    "HANDOVER_NONE" => {
                        let mut cnt = pc["counts"].as_object().cloned().unwrap_or_default();
                        cnt.insert("serverGone".into(), json!(true));
                        st.upsert_handover(&json!({ "classId": class_id, "status": "acked", "ackedAt": self.iso(), "counts": cnt }))?;
                        return Ok(json!({ "status": "acked", "reason": "server-none" }));
                    }
                    _ => {}
                }
            }
            return Err(e);
        }
        st.upsert_handover(&json!({ "classId": class_id, "status": "acked", "ackedAt": self.iso() }))?;
        Ok(json!({ "status": "acked", "counts": pc["counts"], "hash": pc["hash"] }))
    }
}

/// 이관을 막은 PC 미확정 칸 하나를 사람이 푼다. choice 'pc' | 'server'. 반환 {key, choice, outbox, remaining}.
pub fn resolve_unsynced(st: &mut PcStore, class_id: &str, key: &str, choice: &str, now: &dyn Fn() -> String, actor: &str) -> Result<Value> {
    if choice != "pc" && choice != "server" {
        return Err(PcError::new("invalid", "선택은 pc 또는 server 여야 합니다.").with_status(400));
    }
    let at = now();
    st.transaction(|st| {
        let h = st.get_handover(class_id)?;
        let items: Vec<Value> = h.as_ref().and_then(|h| h["counts"].get("items")).and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let it = items.iter().find(|x| x["key"].as_str() == Some(key)).cloned();
        let (Some(h), Some(it)) = (h, it) else {
            return Err(PcError::new("stale", "이관을 막은 칸 목록에 없는 항목입니다. 화면을 새로 고쳐 주세요.").with_status(409));
        };
        if h["status"].as_str() != Some("mismatch") {
            return Err(PcError::new("stale", "이관을 막은 칸 목록에 없는 항목입니다. 화면을 새로 고쳐 주세요.").with_status(409));
        }
        let mut outbox = 0i64;
        let member_no = js::to_js_string(&it["memberNo"]);
        let server = it["server"].clone();
        let new_id = || uuid::Uuid::new_v4().to_string();
        if it["kind"].as_str() == Some("attendance") {
            let sd = js::to_js_string(&it["sessionDate"]);
            let att = st.get_attendance(class_id, &member_no, &sd)?;
            if choice == "pc" {
                match &att {
                    Some(a) if a["deleted_at"].is_null() => {
                        let round = if a["round_no"].is_null() { json!(round_no_for(st, class_id, &member_no, &sd)?) } else { a["round_no"].clone() };
                        let rb = if a["recorded_by"].is_null() { json!(actor) } else { a["recorded_by"].clone() };
                        st.enqueue_outbox(&new_id(), "attendance.set", key, &json!({ "roundNo": round, "status": a["status"], "recordedAt": a["recorded_at"], "recordedBy": rb, "prevStatus": server.get("status").cloned().unwrap_or(Value::Null) }), &a["local_rev"], Some(&at))?;
                    }
                    _ => {
                        let round = match server.get("roundNo").filter(|v| !v.is_null()) {
                            Some(r) => r.clone(),
                            None => match att.as_ref().map(|a| a["round_no"].clone()).filter(|v| !v.is_null()) {
                                Some(r) => r,
                                None => json!(round_no_for(st, class_id, &member_no, &sd)?),
                            },
                        };
                        let base = att.as_ref().map(|a| a["local_rev"].clone()).unwrap_or(Value::Null);
                        st.enqueue_outbox(&new_id(), "attendance.clear", key, &json!({ "roundNo": round }), &base, Some(&at))?;
                    }
                }
                outbox += 1;
            } else {
                if !server.is_null() {
                    st.set_attendance(
                        &json!({ "classId": class_id, "memberNo": member_no, "sessionDate": sd, "roundNo": server["roundNo"], "status": server["status"], "recordedAt": server["recordedAt"], "recordedBy": server["recordedBy"] }),
                        W::src("web"),
                    )?;
                } else if att.is_some() {
                    st.clear_attendance(&json!({ "classId": class_id, "memberNo": member_no, "sessionDate": sd }), W::src("web").at(at.clone()).by(Some("pc-accept-server".into())))?;
                }
                st.mark_synced("attendance", key, None, None)?;
            }
        } else {
            let enr = st.get_enrollment(class_id, &member_no)?;
            if choice == "pc" {
                if enr.as_ref().and_then(|e| e["status"].as_str()) == Some("inactive") {
                    st.enqueue_outbox(&new_id(), "roster.remove", key, &json!({ "removedAt": at }), &enr.as_ref().unwrap()["local_rev"], Some(&at))?;
                } else {
                    let name = st.get_member(&member_no)?.map(|m| m["name"].clone()).unwrap_or(Value::Null);
                    let status = enr.as_ref().map(|e| e["status"].clone()).unwrap_or(json!("active"));
                    let base = enr.as_ref().map(|e| e["local_rev"].clone()).unwrap_or(Value::Null);
                    st.enqueue_outbox(&new_id(), "roster.upsert", key, &json!({ "name": name, "status": status }), &base, Some(&at))?;
                }
                outbox += 1;
            } else {
                let status = server.get("status").filter(|v| !v.is_null()).cloned().unwrap_or(json!("inactive"));
                st.upsert_enrollment(&json!({ "classId": class_id, "memberNo": member_no, "status": status }), W::src("web").effective(at.clone()).actor(Some(actor.into())).reason(Some("pc-accept-server".into())))?;
                st.mark_synced("enrollment", key, None, None)?;
            }
        }
        for c in st.list_conflicts(500, None)? {
            if c["key"].as_str() == Some(key) && c["field"].as_str() == Some("push.rejected") && c["chosen"].is_null() {
                st.resolve_conflict(c["id"].as_i64().unwrap_or(0), if choice == "pc" { "pc" } else { "web" })?;
            }
        }
        st.audit(Some(actor), if choice == "pc" { "handover.repush" } else { "handover.accept-server" }, Some(key), &json!({ "classId": class_id, "pc": it["pc"], "server": it["server"] }))?;
        let rest: Vec<Value> = items.into_iter().filter(|x| x["key"].as_str() != Some(key)).collect();
        let mut counts = h["counts"].as_object().cloned().unwrap_or_default();
        counts.insert("pcUnsynced".into(), json!(rest.len()));
        counts.insert("keys".into(), json!(rest.iter().take(20).map(|u| u["key"].clone()).collect::<Vec<_>>()));
        counts.insert("items".into(), json!(rest));
        st.upsert_handover(&json!({ "classId": class_id, "status": "mismatch", "counts": counts }))?;
        Ok(json!({ "key": key, "choice": choice, "outbox": outbox, "remaining": rest.len() }))
    })
}
