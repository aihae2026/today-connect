//! 충돌에서 사람이 '웹 값' 을 고른 경우 (agent/src/pc/sync/resolve.mjs).
//! 웹 값을 PC 원본에 PC 변경(source pc, dirty)으로 적고 outbox 에 실어 서버까지 되돌린다. 한 트랜잭션.

use super::apply::CLASS_COL;
use crate::error::{PcError, Result};
use crate::js;
use crate::rounds::round_no_for;
use crate::store::{PcStore, W};
use serde_json::{json, Map, Value};

const ATT_FIELDS: &[(&str, &str)] = &[("status", "status"), ("roundNo", "round_no"), ("recordedBy", "recorded_by")];

fn unsupported(id: i64, field: &str, why: &str) -> PcError {
    PcError::new("unsupported", format!("이 충돌({})은 웹 값을 자동으로 넣을 수 없습니다 — {}. 웹 화면에서 직접 확인해 주세요.", field, why)).with_detail(json!({ "id": id, "field": field }))
}
fn s_js(v: &Value) -> String {
    if v.is_null() {
        String::new()
    } else {
        js::to_js_string(v)
    }
}

/// 반환 { id, applied, key, outbox } 또는 { id, already:true, key, outbox:0 }.
pub fn resolve_conflict_with_web(st: &mut PcStore, id: i64, now: &dyn Fn() -> String, actor: &str) -> Result<Value> {
    let at = now();
    st.transaction(|st| {
        let Some(c) = st.get_conflict(id)? else { return Err(PcError::new("missing", "그 충돌 항목이 없습니다.").with_detail(json!({ "id": id }))) };
        let key = js::to_js_string(&c["key"]);
        let field = js::to_js_string(&c["field"]);
        if c["chosen"].as_str() == Some("web") {
            return Ok(json!({ "id": id, "already": true, "key": key, "outbox": 0 }));
        }
        let web = c["web_value"].clone();
        let pc_value = c["pc_value"].clone();
        let parts: Vec<String> = key.split('|').map(|s| s.to_string()).collect();
        let mut outbox = 0i64;
        let mut enqueue = |st: &PcStore, kind: &str, k: &str, payload: Value, base_rev: Value| -> Result<()> {
            st.enqueue_outbox(&uuid::Uuid::new_v4().to_string(), kind, k, &payload, &base_rev, Some(&at))?;
            outbox += 1;
            Ok(())
        };
        if field == "row" || field == "push.rejected" {
            return Err(unsupported(id, &field, if field == "row" { "행을 지우거나 되살리는 충돌입니다" } else { "서버가 거절한 변경입니다" }));
        }
        if web.is_object() || web.is_array() {
            return Err(unsupported(id, &field, "웹 값이 한 칸 값이 아닙니다"));
        }
        let stale = |cur: &Value| -> Result<()> {
            if s_js(cur) != s_js(&pc_value) {
                return Err(PcError::new(
                    "CONFLICT_STALE",
                    format!("그 뒤 PC 에서 이 칸이 다시 바뀌었습니다(충돌 때 PC 값 \"{}\" → 지금 \"{}\"). 지금 값을 확인한 뒤 필요하면 직접 고쳐 주세요.", s_js(&pc_value), s_js(cur)),
                )
                .with_detail(json!({ "id": id, "current": cur })));
            }
            Ok(())
        };
        let class_col = |f: &str| CLASS_COL.iter().find(|x| x.0 == f).map(|x| x.1);
        let is_class = parts.len() == 1
            && class_col(&field).is_some()
            && st.get_class(&parts[0])?.is_some()
            && !(field == "name" && st.get_member(&parts[0])?.is_some() && st.get_class(&parts[0])?.is_none());
        let applied;
        if parts.len() == 3 && ATT_FIELDS.iter().any(|x| x.0 == field) {
            let (class_id, member_no, session_date) = (&parts[0], &parts[1], &parts[2]);
            let Some(prior) = st.get_attendance(class_id, member_no, session_date)? else { return Err(unsupported(id, &field, "이 PC 에 그 출결 행이 없습니다")) };
            let deleted = !prior["deleted_at"].is_null();
            let col = ATT_FIELDS.iter().find(|x| x.0 == field).unwrap().1;
            stale(&if deleted { Value::Null } else { prior[col].clone() })?;
            let round_no = if field == "roundNo" { web.clone() } else { json!(round_no_for(st, class_id, member_no, session_date)?) };
            let mut input = Map::new();
            input.insert("classId".into(), json!(class_id));
            input.insert("memberNo".into(), json!(member_no));
            input.insert("sessionDate".into(), json!(session_date));
            input.insert("roundNo".into(), round_no);
            input.insert(field.clone(), web.clone());
            if field == "status" {
                input.insert("recordedAt".into(), json!(at));
            }
            let r = st.set_attendance(&Value::Object(input), W::src("pc"))?;
            let row = r.row.unwrap_or_default();
            let recorded_by = if row["recorded_by"].is_null() { json!(actor) } else { row["recorded_by"].clone() };
            let prev = if deleted { Value::Null } else { prior["status"].clone() };
            enqueue(st, "attendance.set", &key, json!({ "roundNo": row["round_no"], "status": row["status"], "recordedAt": row["recorded_at"], "recordedBy": recorded_by, "prevStatus": prev }), row["local_rev"].clone())?;
            applied = "attendance";
        } else if is_class {
            let class_id = &parts[0];
            let prior = st.get_class(class_id)?.unwrap();
            if prior["status"].as_str() == Some("ended") {
                return Err(unsupported(id, &field, "종료된 수업입니다"));
            }
            stale(&prior[class_col(&field).unwrap()])?;
            let mut input = Map::new();
            input.insert("id".into(), json!(class_id));
            input.insert(field.clone(), web.clone());
            let r = st.upsert_class(&Value::Object(input), W::src("pc"))?;
            let row = r.row.unwrap_or_default();
            let mut payload = Map::new();
            payload.insert("id".into(), json!(class_id));
            for (f, col) in CLASS_COL {
                payload.insert(f.to_string(), row.get(*col).cloned().unwrap_or(Value::Null));
            }
            enqueue(st, "class.upsert", class_id, Value::Object(payload), row["version"].clone())?;
            applied = "class";
        } else if parts.len() == 1 && field == "name" {
            let member_no = &parts[0];
            let Some(m) = st.get_member(member_no)? else { return Err(unsupported(id, &field, "이 PC 에 그 회원이 없습니다")) };
            stale(&m["name"])?;
            let web_s = match &web {
                Value::String(s) if !s.trim().is_empty() => s.clone(),
                _ => return Err(unsupported(id, &field, "웹 이름이 비어 있습니다")),
            };
            let r = st.upsert_member(&json!({ "memberNo": member_no, "name": web_s }), W::src("pc"))?;
            let version = r.row.map(|r| r["version"].clone()).unwrap_or(Value::Null);
            for e in st.roster_rows(None, &["active", "inactive", "waiting"], true, false)?.into_iter().filter(|x| x["memberNo"].as_str() == Some(member_no.as_str())) {
                enqueue(st, "roster.upsert", &format!("{}|{}", js::to_js_string(&e["classId"]), member_no), json!({ "name": web_s, "status": e["status"] }), version.clone())?;
            }
            applied = "member";
        } else if parts.len() == 2 && field == "status" {
            let (class_id, member_no) = (&parts[0], &parts[1]);
            let Some(enr) = st.get_enrollment(class_id, member_no)? else { return Err(unsupported(id, &field, "이 PC 에 그 등록이 없습니다")) };
            stale(&enr["status"])?;
            let r = st.upsert_enrollment(&json!({ "classId": class_id, "memberNo": member_no, "status": web }), W::src("pc").effective(at.clone()).actor(Some(actor.into())).reason(Some("conflict-web".into())))?;
            let local_rev = r.row.map(|r| r["local_rev"].clone()).unwrap_or(Value::Null);
            if web.as_str() == Some("inactive") {
                enqueue(st, "roster.remove", &key, json!({ "removedAt": at }), local_rev)?;
            } else {
                let name = st.get_member(member_no)?.map(|m| m["name"].clone()).unwrap_or(Value::Null);
                enqueue(st, "roster.upsert", &key, json!({ "name": name, "status": web }), local_rev)?;
            }
            applied = "enrollment";
        } else if parts.len() == 1 && class_col(&field).is_some() {
            return Err(unsupported(id, &field, "이 PC 에 그 수업이 없습니다"));
        } else {
            return Err(unsupported(id, &field, "알 수 없는 항목입니다"));
        }
        st.resolve_conflict(id, "web")?;
        st.audit(Some(actor), "conflict.web", Some(&key), &json!({ "id": id, "field": field, "outbox": outbox }))?;
        Ok(json!({ "id": id, "applied": applied, "key": key, "outbox": outbox }))
    })
}
