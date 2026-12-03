//! PC 원본 저장소 어댑터 (agent/src/pc/excel/store-adapter.mjs). 폴더 동기화가 PcStore 를 쓰는 유일한 자리.

use super::xlsx::{self, sv};
use crate::error::{PcError, Result};
use crate::js;
use crate::rounds::round_no_for;
use crate::store::{PcStore, W};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};

pub const OUTBOX_CLASS_UPSERT: &str = "class.upsert";
pub const OUTBOX_CLASS_END: &str = "class.end";
pub const OUTBOX_ROSTER_UPSERT: &str = "roster.upsert";
pub const OUTBOX_ROSTER_REMOVE: &str = "roster.remove";
pub const OUTBOX_MEMBER_NEW: &str = "member.new";
pub const OUTBOX_ATTENDANCE_SET: &str = "attendance.set";
pub const OUTBOX_KINDS: [&str; 6] = [OUTBOX_CLASS_UPSERT, OUTBOX_CLASS_END, OUTBOX_ROSTER_UPSERT, OUTBOX_ROSTER_REMOVE, OUTBOX_MEMBER_NEW, OUTBOX_ATTENDANCE_SET];
pub const TMP_PREFIX: &str = "tmp-";
pub fn is_tmp_member_no(no: &str) -> bool {
    no.starts_with(TMP_PREFIX)
}

/// 서버 형식 수업ID: 's' + base36 10자.
pub fn new_class_id() -> String {
    let mut b = [0u8; 6];
    rand::fill(&mut b[..]);
    let mut s = String::from("s");
    let mut body = String::new();
    for x in b {
        let d = "0123456789abcdefghijklmnopqrstuvwxyz".as_bytes();
        let (hi, lo) = (x / 36, x % 36);
        if hi == 0 {
            body.push('0');
        } else {
            body.push(d[hi as usize] as char);
        }
        body.push(d[lo as usize] as char);
    }
    s.push_str(&body[..10]);
    s
}

/// getTerms() → TERM_CAL 모양.
pub fn term_calendar_from_store(got: &Value) -> Value {
    let terms = got.get("terms").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let t0_has_start = terms.first().map(|t| t.get("start").is_some()).unwrap_or(true);
    if got.get("classOverrides").map(js::truthy).unwrap_or(false) && t0_has_start {
        return xlsx::normalize_term_calendar(&json!({ "terms": terms, "classOverrides": got["classOverrides"] }));
    }
    let raw = got.get("raw").filter(|v| js::truthy(v)).unwrap_or(got);
    let rterms = raw.get("terms").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let class_terms = raw.get("classTerms").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let breaks = raw.get("breaks").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let brk = |scope: &str, owner: &Value| -> Value {
        Value::Array(
            breaks
                .iter()
                .filter(|b| b.get("scope").and_then(|v| v.as_str()) == Some(scope) && b.get("owner_id") == Some(owner))
                .map(|b| json!({ "name": sv(js::get(b, "name")), "start": sv(js::get(b, "start_date")), "end": sv(js::get(b, "end_date")) }))
                .collect(),
        )
    };
    let mut co = serde_json::Map::new();
    for c in &class_terms {
        co.insert(sv(&c["class_id"]), json!({ "start": sv(js::get(c, "start_date")), "end": sv(js::get(c, "end_date")), "breaks": brk("class", &c["class_id"]) }));
    }
    let ts: Vec<Value> = rterms.iter().map(|t| json!({ "id": t["id"], "name": sv(js::get(t, "name")), "start": sv(js::get(t, "start_date")), "end": sv(js::get(t, "end_date")), "breaks": brk("term", &t["id"]) })).collect();
    xlsx::normalize_term_calendar(&json!({ "terms": ts, "classOverrides": co }))
}

pub struct Adapter<'a> {
    pub store: &'a mut PcStore,
    pub today: Option<String>,
    pub device: String,
}

fn plain(msg: impl Into<String>) -> PcError {
    PcError::new("", msg)
}

impl<'a> Adapter<'a> {
    pub fn new(store: &'a mut PcStore, today: Option<String>) -> Self {
        Adapter { store, today, device: "pc".into() }
    }
    pub fn today(&self) -> String {
        self.today.clone().unwrap_or_else(xlsx::today_kst_iso)
    }
    pub fn list_classes(&self) -> Result<Vec<Value>> {
        self.store.class_rows(false)
    }
    pub fn class_status(&self, id: &str) -> Result<Option<String>> {
        Ok(self.store.get_class(id)?.and_then(|c| c.get("status").and_then(|v| v.as_str()).map(|s| s.to_string())))
    }
    pub fn list_enrollments(&self, class_id: &str) -> Result<Vec<Value>> {
        Ok(self
            .store
            .roster_rows(Some(class_id), &["active"], false, false)?
            .into_iter()
            .map(|r| json!({ "member_no": r["memberNo"], "name": r["name"], "status": r["status"] }))
            .collect())
    }
    pub fn list_attendance(&self, class_id: &str, from: Option<&str>, to: Option<&str>) -> Result<Vec<Value>> {
        let scope = if from.is_some() || to.is_some() { json!({ "from": from, "to": to }) } else { json!("all") };
        Ok(self
            .store
            .attendance_rows(&scope, None, Some(class_id), false, false)?
            .into_iter()
            .map(|r| {
                let st = if js::truthy(&r["status"]) { r["status"].clone() } else { Value::Null };
                json!({ "class_id": r["classId"], "member_no": r["memberNo"], "session_date": r["sessionDate"], "status": st, "deleted_at": r["deletedAt"] })
            })
            .collect())
    }
    pub fn calendar(&self) -> Result<Value> {
        Ok(term_calendar_from_store(&self.store.get_terms()?))
    }
    /// scope "term" | "all" | {from,to}
    pub fn session_dates(&self, class_id: &str, scope: &Value) -> Result<Vec<String>> {
        let Some(c) = self.store.get_class(class_id)? else { return Ok(vec![]) };
        let cls = json!({ "id": c["id"], "day": c["day"], "recurrence": c["recurrence"], "anchorDate": c["anchor_date"] });
        let today = self.today();
        let mut to = today.clone();
        let from: String;
        if scope.is_object() {
            from = sv(js::get(scope, "from"));
            let st = sv(js::get(scope, "to"));
            if !st.is_empty() && st < to {
                to = st;
            }
        } else if scope.as_str() == Some("all") {
            let dates: Vec<String> = self.store.attendance_rows(&json!("all"), Some(&today), Some(class_id), true, false)?.iter().map(|r| sv(&r["sessionDate"])).collect();
            let mut cand: Vec<String> = std::iter::once(sv(&c["anchor_date"])).chain(dates).filter(|d| xlsx::valid_schedule_date(d)).collect();
            cand.sort();
            from = cand.into_iter().next().unwrap_or_else(|| xlsx::iso_add(&today, -7 * 26));
        } else {
            let w = self.store.term_window(Some(&today), Some(class_id))?;
            from = match &w {
                Some(w) => sv(&w["from"]),
                None => xlsx::iso_add(&today, -7 * 26),
            };
            if let Some(w) = &w {
                let wt = sv(&w["to"]);
                if wt < to {
                    to = wt;
                }
            }
        }
        if !xlsx::valid_schedule_date(&from) || !xlsx::valid_schedule_date(&to) || from > to {
            return Ok(vec![]);
        }
        let cal = self.calendar()?;
        let mut set: BTreeSet<String> = BTreeSet::new();
        let mut a = from.clone();
        while a <= to {
            let b = if xlsx::iso_add(&a, 364) < to { xlsx::iso_add(&a, 364) } else { to.clone() };
            for d in xlsx::schedule_dates_between(&cls, &a, &b, &cal) {
                set.insert(d);
            }
            a = xlsx::iso_add(&a, 365);
        }
        for r in self.store.attendance_rows(&json!({ "from": from, "to": to }), Some(&today), Some(class_id), false, false)? {
            set.insert(sv(&r["sessionDate"]));
        }
        Ok(set.into_iter().collect())
    }
    /// 파일의 tmp- 키가 그새 서버 번호를 받았으면 그 번호로.
    pub fn resolve_tmp_keys(&self, keys: &[String]) -> Result<HashMap<String, String>> {
        let mut out = HashMap::new();
        let mut want: HashSet<String> = HashSet::new();
        for k in keys {
            if is_tmp_member_no(k) && self.store.get_member(k)?.is_none() {
                want.insert(k.clone());
            }
        }
        if want.is_empty() {
            return Ok(out);
        }
        for a in self.store.recent_audit(10000)? {
            if a.get("op").and_then(|v| v.as_str()) != Some("member.assigned") {
                continue;
            }
            let Some(tmp) = a.get("detail").and_then(|d| d.get("tmpKey")).and_then(|v| v.as_str()) else { continue };
            if !want.contains(tmp) || out.contains_key(tmp) {
                continue;
            }
            let key = sv(a.get("key").unwrap_or(&Value::Null));
            if self.store.get_member(&key)?.is_some() {
                out.insert(tmp.to_string(), key);
            }
        }
        Ok(out)
    }

    /// 한 operation(planId) = 한 트랜잭션 + 멱등. 반환 (replayed, {created, outbox}).
    pub fn apply_plan_ops(&mut self, plan_id: &str, ops: &[Value], actor: &str, at: &str) -> Result<(bool, Value)> {
        let request = json!({ "ops": ops });
        let device = self.device.clone();
        let actor_s = actor.to_string();
        let at_s = at.to_string();
        self.store.operation(plan_id, &device, Some(actor), "excel.apply", Some("folder-sync"), Some(&request), move |s| apply_ops(s, ops, &actor_s, &at_s))
    }
}

fn apply_ops(s: &mut PcStore, ops: &[Value], actor: &str, at: &str) -> Result<Value> {
    let src = || W::src("excel");
    let mut created_classes: Vec<Value> = vec![];
    let mut created_members: Vec<Value> = vec![];
    let mut outbox = 0i64;
    let mut enqueue = |s: &PcStore, kind: &str, key: &str, payload: Value, base_rev: Value| -> Result<()> {
        s.enqueue_outbox(&uuid::Uuid::new_v4().to_string(), kind, key, &payload, &base_rev, Some(at))?;
        outbox += 1;
        Ok(())
    };
    let class_rec = |rec: &Value| -> serde_json::Map<String, Value> {
        let or_e = |k: &str| if js::truthy(js::get(rec, k)) { rec[k].clone() } else { json!("") };
        let cap = match rec.get("cap") {
            None | Some(Value::Null) => Value::Null,
            Some(Value::String(s)) if s.is_empty() => Value::Null,
            Some(v) => v.clone(),
        };
        let mut m = serde_json::Map::new();
        m.insert("name".into(), rec.get("name").cloned().unwrap_or(Value::Null));
        m.insert("day".into(), rec.get("day").cloned().unwrap_or(Value::Null));
        m.insert("time".into(), rec.get("time").cloned().unwrap_or(Value::Null));
        m.insert("place".into(), or_e("place"));
        m.insert("tch".into(), or_e("tch"));
        m.insert("mgr".into(), or_e("mgr"));
        m.insert("cap".into(), cap);
        m
    };
    let with_id = |id: &str, rec: &serde_json::Map<String, Value>| -> Value {
        let mut m = serde_json::Map::new();
        m.insert("id".into(), json!(id));
        for (k, v) in rec {
            m.insert(k.clone(), v.clone());
        }
        Value::Object(m)
    };
    for (row, o) in ops.iter().enumerate() {
        let op = sv(js::get(o, "op"));
        match op.as_str() {
            "upsertClass" => {
                let rec = class_rec(js::get(o, "rec"));
                if !js::truthy(&rec["name"]) {
                    return Err(plain("upsertClass: 수업명 없음"));
                }
                let id = sv(js::get(o, "id"));
                if !id.is_empty() {
                    let Some(prior) = s.get_class(&id)? else { return Err(plain(format!("upsertClass: 없는 수업 {}", id))) };
                    if prior.get("status").and_then(|v| v.as_str()) == Some("ended") {
                        return Err(plain(format!("upsertClass: 종료된 수업 {}", id)));
                    }
                    let input = with_id(&id, &rec);
                    let r = s.upsert_class(&input, src())?;
                    if !r.changed.is_empty() {
                        let v = r.row.as_ref().and_then(|x| x.get("version")).cloned().unwrap_or(Value::Null);
                        enqueue(s, OUTBOX_CLASS_UPSERT, &id, input, v)?;
                    }
                } else {
                    let id = new_class_id();
                    let mut input = with_id(&id, &rec);
                    input["recurrence"] = json!("weekly");
                    input["anchorDate"] = json!(&at[..10.min(at.len())]);
                    let r = s.upsert_class(&input, src())?;
                    created_classes.push(json!({ "row": row, "id": id }));
                    let v = r.row.as_ref().and_then(|x| x.get("version")).cloned().unwrap_or(Value::Null);
                    enqueue(s, OUTBOX_CLASS_UPSERT, &id, input, v)?;
                }
            }
            "endClass" => {
                let id = sv(js::get(o, "id"));
                let r = s.end_class(&id, src().at(at).by(Some(actor.to_string())))?;
                if !r.changed.is_empty() {
                    let v = r.row.as_ref().and_then(|x| x.get("version")).cloned().unwrap_or(Value::Null);
                    enqueue(s, OUTBOX_CLASS_END, &id, json!({ "requestedAt": at, "requestedBy": actor }), v)?;
                }
            }
            "addEnrollment" => {
                let class_id = {
                    let cid = sv(js::get(o, "classId"));
                    if !cid.is_empty() {
                        cid
                    } else {
                        let cr = js::get(o, "classRow");
                        match created_classes.iter().find(|x| &x["row"] == cr) {
                            Some(x) => sv(&x["id"]),
                            None => return Err(plain(format!("addEnrollment: classRow {} 는 이 작업에서 만든 수업이 아닙니다", sv(cr)))),
                        }
                    }
                };
                if s.get_class(&class_id)?.is_none() {
                    return Err(plain(format!("addEnrollment: 없는 수업 {}", class_id)));
                }
                let name = sv(js::get(o, "name"));
                if name.is_empty() {
                    return Err(plain("addEnrollment: 이름 없음"));
                }
                let mut no = sv(js::get(o, "memberNo"));
                if no.is_empty() {
                    no = format!("{}{}", TMP_PREFIX, uuid::Uuid::new_v4());
                    s.upsert_member(&json!({ "memberNo": no, "name": name }), src())?;
                    created_members.push(json!({ "row": row, "tmpKey": no }));
                    enqueue(s, OUTBOX_MEMBER_NEW, &no, json!({ "tmpKey": no, "name": name, "classId": class_id }), Value::Null)?;
                } else if s.get_member(&no)?.is_none() {
                    s.upsert_member(&json!({ "memberNo": no, "name": name }), src())?;
                }
                let r = s.upsert_enrollment(&json!({ "classId": class_id, "memberNo": no, "status": "active" }), src().actor(Some(actor.into())).effective(at).reason(Some("excel".into())))?;
                if !is_tmp_member_no(&no) {
                    let v = r.row.as_ref().and_then(|x| x.get("local_rev")).cloned().unwrap_or(Value::Null);
                    enqueue(s, OUTBOX_ROSTER_UPSERT, &format!("{}|{}", class_id, no), json!({ "name": name, "status": "active" }), v)?;
                }
            }
            "setEnrollmentStatus" => {
                let (cid, no) = (sv(js::get(o, "classId")), sv(js::get(o, "memberNo")));
                if sv(js::get(o, "status")) != "inactive" {
                    return Err(plain("setEnrollmentStatus: 폴더 동기화는 inactive 만 만든다"));
                }
                if s.get_enrollment(&cid, &no)?.is_none() {
                    return Err(plain(format!("setEnrollmentStatus: 없는 등록 {}|{}", cid, no)));
                }
                let r = s.upsert_enrollment(&json!({ "classId": cid, "memberNo": no, "status": "inactive" }), src().actor(Some(actor.into())).effective(at).reason(Some("excel".into())))?;
                if !r.changed.is_empty() {
                    let v = r.row.as_ref().and_then(|x| x.get("local_rev")).cloned().unwrap_or(Value::Null);
                    enqueue(s, OUTBOX_ROSTER_REMOVE, &format!("{}|{}", cid, no), json!({ "removedAt": at }), v)?;
                }
            }
            "renameMember" => {
                let (no, name) = (sv(js::get(o, "memberNo")), js::get(o, "name").clone());
                if s.get_member(&no)?.is_none() {
                    return Err(plain(format!("renameMember: 없는 회원 {}", no)));
                }
                let r = s.upsert_member(&json!({ "memberNo": no, "name": name }), src())?;
                if !r.changed.is_empty() {
                    let v = r.row.as_ref().and_then(|x| x.get("version")).cloned().unwrap_or(Value::Null);
                    for e in s.roster_rows(None, &["active", "inactive", "waiting"], true, false)?.into_iter().filter(|x| sv(&x["memberNo"]) == no) {
                        enqueue(s, OUTBOX_ROSTER_UPSERT, &format!("{}|{}", sv(&e["classId"]), no), json!({ "name": name, "status": e["status"] }), v.clone())?;
                    }
                }
            }
            "setAttendance" => {
                let status = sv(js::get(o, "status"));
                if !xlsx::ATT_OK.contains(&status.as_str()) {
                    return Err(plain(format!("setAttendance: 상태 {}", status)));
                }
                let (cid, no, d) = (sv(js::get(o, "classId")), sv(js::get(o, "memberNo")), sv(js::get(o, "sessionDate")));
                if s.get_class(&cid)?.is_none() {
                    return Err(plain(format!("setAttendance: 없는 수업 {}", cid)));
                }
                let round_no = round_no_for(s, &cid, &no, &d)?;
                let r = s.set_attendance(&json!({ "classId": cid, "memberNo": no, "sessionDate": d, "roundNo": round_no, "status": status, "recordedAt": at, "recordedBy": actor }), src())?;
                if !r.changed.is_empty() {
                    let prev = match &r.prior {
                        Some(p) if p.get("deleted_at").map(|v| v.is_null()).unwrap_or(true) => p.get("status").cloned().unwrap_or(Value::Null),
                        _ => Value::Null,
                    };
                    let v = r.row.as_ref().and_then(|x| x.get("local_rev")).cloned().unwrap_or(Value::Null);
                    enqueue(
                        s,
                        OUTBOX_ATTENDANCE_SET,
                        r.key.as_deref().unwrap_or(""),
                        json!({ "roundNo": round_no, "status": status, "recordedAt": at, "recordedBy": actor, "prevStatus": prev }),
                        v,
                    )?;
                }
            }
            "recordConflict" => {
                let chosen = sv(js::get(o, "chosen"));
                let chosen = if chosen == "file" { "pc".to_string() } else { chosen };
                s.record_conflict(&sv(js::get(o, "key")), &sv(js::get(o, "field")), js::get(o, "pcValue"), js::get(o, "webValue"), Some(&chosen), Some(at))?;
            }
            other => return Err(plain(format!("applyPlanOps: 모르는 op {}", other))),
        }
    }
    Ok(json!({ "created": { "classes": created_classes, "members": created_members }, "outbox": outbox }))
}
