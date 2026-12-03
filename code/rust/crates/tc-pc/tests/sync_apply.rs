//! agent/test/pc-sync-apply.test.mjs 포팅 — 받은편지함 사건 반영(멱등·C1~C9·삭제 대기·조회 대행·웹 값 적용) + 골든 해시.
use serde_json::{json, Value};
use std::sync::atomic::{AtomicI64, Ordering};
use tc_pc::store::{open_store, PcStore, W};
use tc_pc::sync::apply::{apply_event, apply_events, decide_pending_delete, Ctx};
use tc_pc::sync::{answer_intervention_query, hash_parts, hash_rows, resolve_conflict_with_web};

const TODAY: &str = "2026-10-13";
const NOW: &str = "2026-10-13T03:00:00.000Z";
fn ctx() -> Ctx {
    Ctx::fixed(NOW, TODAY)
}
fn now() -> String {
    NOW.into()
}
fn seeded() -> PcStore {
    let s = open_store(":memory:", "yh", false).unwrap();
    s.upsert_class(&json!({ "id": "c1", "name": "수업A", "day": "화", "place": "교육실", "cap": 10 }), W::src("bootstrap").rev(Some(1))).unwrap();
    s.upsert_member(&json!({ "memberNo": "0001", "name": "가상회원", "phone": "01000000000" }), W::src("bootstrap")).unwrap();
    s.upsert_member(&json!({ "memberNo": "0002", "name": "가상둘" }), W::src("bootstrap")).unwrap();
    s.upsert_enrollment(&json!({ "classId": "c1", "memberNo": "0001", "status": "active" }), W::src("bootstrap")).unwrap();
    s.upsert_enrollment(&json!({ "classId": "c1", "memberNo": "0002", "status": "active" }), W::src("bootstrap")).unwrap();
    s
}
static SEQ: AtomicI64 = AtomicI64::new(0);
fn ev(kind: &str, key: &str, payload: Value) -> Value {
    let seq = SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    json!({ "seq": seq, "opId": format!("op-{}-{}-{}", kind, key, seq), "kind": kind, "key": key, "payload": payload, "origin": "web", "createdAt": NOW })
}
fn att(s: &PcStore, c: &str, m: &str, d: &str) -> Value {
    json!(s.get_attendance(c, m, d).unwrap())
}
fn last_seq(s: &PcStore) -> i64 {
    s.inbox_cursor().unwrap().0
}

#[test]
fn idempotent_replay_seen_and_reorder() {
    let mut s = seeded();
    let e1 = ev("attendance.set", "c1|0001|2026-10-13", json!({ "roundNo": 1, "status": "출석", "recordedAt": NOW, "recordedBy": "web", "rowVersion": 1 }));
    let r1 = apply_event(&mut s, &e1, &mut ctx()).unwrap();
    assert_eq!(r1["replayed"], json!(false));
    assert_eq!(att(&s, "c1", "0001", "2026-10-13")["status"], "출석");
    assert_eq!(last_seq(&s), e1["seq"].as_i64().unwrap());
    s.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-13", "status": "결석" }), W::src("pc")).unwrap();
    assert_eq!(apply_event(&mut s, &e1, &mut ctx()).unwrap()["skipped"], "seen");
    let base = last_seq(&s);
    let a = ev("attendance.set", "c1|0002|2026-10-13", json!({ "status": "출석" }));
    let b = ev("attendance.set", "c1|0002|2026-10-12", json!({ "status": "결석" }));
    let c = ev("attendance.set", "c1|0002|2026-10-11", json!({ "status": "공결" }));
    let r = apply_events(&mut s, &[c.clone(), a.clone(), b.clone(), b.clone()], &mut ctx());
    assert_eq!(r.applied, 3);
    assert_eq!(r.skipped + r.replayed, 1);
    assert!(r.error.is_none());
    assert_eq!(last_seq(&s), [&a, &b, &c].iter().map(|x| x["seq"].as_i64().unwrap()).max().unwrap());
    assert!(last_seq(&s) > base);
    assert_eq!(s.counts().unwrap()["attendance"], 4);
    let mut dup = a.clone();
    dup["seq"] = json!(999);
    dup["payload"] = json!({ "status": "결석" });
    let rd = apply_event(&mut s, &dup, &mut ctx()).unwrap();
    assert_eq!(rd["opIdConflict"], true);
    assert_eq!(att(&s, "c1", "0002", "2026-10-13")["status"], "출석");
    assert!(s.recent_audit(100).unwrap().iter().any(|x| x["op"] == "inbox.opid-conflict"));
    assert_eq!(last_seq(&s), 999);
    let mut e1b = e1.clone();
    e1b["seq"] = json!(1000);
    assert_eq!(apply_event(&mut s, &e1b, &mut ctx()).unwrap()["replayed"], true);
    assert_eq!(att(&s, "c1", "0001", "2026-10-13")["status"], "결석");
}

#[test]
fn partial_failure_stops_cursor() {
    let mut s = seeded();
    let ok1 = ev("attendance.set", "c1|0001|2026-10-13", json!({ "status": "출석" }));
    let bad = ev("attendance.set", "c1|0001|10/13", json!({ "status": "출석" }));
    let ok2 = ev("attendance.set", "c1|0002|2026-10-13", json!({ "status": "출석" }));
    let r = apply_events(&mut s, &[ok1.clone(), bad.clone(), ok2], &mut ctx());
    assert_eq!(r.applied, 1);
    assert!(r.error.is_some());
    assert_eq!(r.failed_at, bad["seq"].as_i64());
    assert_eq!(last_seq(&s), ok1["seq"].as_i64().unwrap());
    assert!(s.get_attendance("c1", "0002", "2026-10-13").unwrap().is_none());
    assert!(!s.has_operation(bad["opId"].as_str().unwrap()).unwrap());
}

#[test]
fn c1_c2_field_level() {
    let mut s = seeded();
    let key = "c1|0001|2026-10-13";
    s.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-13", "status": "출석", "roundNo": 1, "recordedBy": "web" }), W::src("web").rev(Some(1))).unwrap();
    s.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-13", "status": "결석", "roundNo": 1, "recordedBy": "web" }), W::src("pc")).unwrap();
    s.enqueue_outbox("pc-1", "attendance.set", key, &json!({ "status": "결석" }), &Value::Null, None).unwrap();
    let r = apply_event(&mut s, &ev("attendance.set", key, json!({ "status": "공결", "roundNo": 2, "recordedBy": "staff", "rowVersion": 2 })), &mut ctx()).unwrap();
    let row = att(&s, "c1", "0001", "2026-10-13");
    assert_eq!(row["status"], "결석");
    assert_eq!(row["round_no"], 2);
    assert_eq!(row["recorded_by"], "staff");
    assert_eq!(row["server_rev"], 2);
    let cf = s.list_conflicts(200, None).unwrap();
    assert_eq!(cf.len(), 1);
    assert_eq!(cf[0]["field"], "status");
    assert_eq!(cf[0]["web_value"], "공결");
    assert_eq!(cf[0]["chosen"], "pc");
    assert_eq!(r["result"]["conflicts"], json!(["status"]));
    apply_event(&mut s, &ev("attendance.set", key, json!({ "status": "결석" })), &mut ctx()).unwrap();
    assert_eq!(s.list_conflicts(200, None).unwrap().len(), 1);
    s.mark_pushed("pc-1", &json!({ "status": "applied" }), None).unwrap();
    apply_event(&mut s, &ev("attendance.set", key, json!({ "status": "출석" })), &mut ctx()).unwrap();
    assert_eq!(att(&s, "c1", "0001", "2026-10-13")["status"], "출석");
    s.upsert_class(&json!({ "id": "c1", "place": "PC장소" }), W::src("pc")).unwrap();
    s.enqueue_outbox("pc-2", "class.upsert", "c1", &json!({ "place": "PC장소" }), &Value::Null, None).unwrap();
    apply_event(&mut s, &ev("class.upsert", "c1", json!({ "place": "웹장소", "cap": 20, "rowVersion": 5 })), &mut ctx()).unwrap();
    let c = s.get_class("c1").unwrap().unwrap();
    assert_eq!(c["place"], "PC장소");
    assert_eq!(c["cap"], 20);
    assert_eq!(c["name"], "수업A");
    assert_eq!(c["server_rev"], 5);
    s.upsert_member(&json!({ "memberNo": "0001", "name": "PC이름" }), W::src("pc")).unwrap();
    s.enqueue_outbox("pc-3", "roster.upsert", "c1|0001", &json!({ "name": "PC이름" }), &Value::Null, None).unwrap();
    apply_event(&mut s, &ev("roster.upsert", "c1|0001", json!({ "name": "웹이름", "status": "waiting" })), &mut ctx()).unwrap();
    assert_eq!(s.get_member("0001").unwrap().unwrap()["name"], "PC이름");
    assert_eq!(s.get_enrollment("c1", "0001").unwrap().unwrap()["status"], "waiting");
    assert!(s.list_conflicts(200, None).unwrap().iter().any(|x| x["field"] == "name" && x["web_value"] == "웹이름"));
    apply_event(&mut s, &ev("roster.upsert", "c1|0002", json!({ "name": "", "nameBroken": true, "status": "active" })), &mut ctx()).unwrap();
    assert_eq!(s.get_member("0002").unwrap().unwrap()["name"], "가상둘");
    apply_event(&mut s, &ev("roster.upsert", "c1|0009", json!({ "name": "새회원", "status": "active" })), &mut ctx()).unwrap();
    assert_eq!(s.get_member("0009").unwrap().unwrap()["name"], "새회원");
    assert_eq!(s.get_enrollment("c1", "0009").unwrap().unwrap()["status"], "active");
}

#[test]
fn c4_c5_pending_delete() {
    let mut s = seeded();
    let (today, past) = ("c1|0001|2026-10-13", "c1|0001|2026-10-06");
    for d in ["2026-10-13", "2026-10-06"] {
        s.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": d, "status": "출석" }), W::src("web")).unwrap();
    }
    s.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-13", "status": "결석" }), W::src("pc")).unwrap();
    s.enqueue_outbox("pc-1", "attendance.set", today, &json!({ "status": "결석" }), &Value::Null, None).unwrap();
    let r5 = apply_event(&mut s, &ev("attendance.clear", today, json!({ "clearedAt": NOW, "clearedBy": "web" })), &mut ctx()).unwrap();
    assert_eq!(r5["result"]["skipped"], "C5");
    assert!(att(&s, "c1", "0001", "2026-10-13")["deleted_at"].is_null());
    s.mark_pushed("pc-1", &json!({}), None).unwrap();
    apply_event(&mut s, &ev("attendance.clear", today, json!({ "clearedAt": NOW, "clearedBy": "web" })), &mut ctx()).unwrap();
    assert_eq!(att(&s, "c1", "0001", "2026-10-13")["deleted_at"], NOW);
    s.enqueue_outbox("pc-2", "attendance.clear", today, &json!({}), &Value::Null, None).unwrap();
    let r4 = apply_event(&mut s, &ev("attendance.set", today, json!({ "status": "공결" })), &mut ctx()).unwrap();
    assert_eq!(r4["result"]["skipped"], "C4");
    assert_eq!(att(&s, "c1", "0001", "2026-10-13")["status"], "결석");
    assert!(s.list_conflicts(200, None).unwrap().iter().any(|x| x["field"] == "row" && x["chosen"].is_null()));
    let e = ev("attendance.clear", past, json!({ "clearedAt": NOW, "clearedBy": "web" }));
    assert_eq!(apply_event(&mut s, &e, &mut ctx()).unwrap()["result"]["pendingDelete"], true);
    assert!(att(&s, "c1", "0001", "2026-10-06")["deleted_at"].is_null());
    assert_eq!(s.list_pending_deletes(true).unwrap()[0]["from_seq"], e["seq"]);
    decide_pending_delete(&mut s, past, "keep", None, &now).unwrap();
    assert_eq!(s.list_pending_deletes(true).unwrap().len(), 0);
    let keep = s.pending_outbox_for(past).unwrap();
    assert_eq!(keep.len(), 1);
    assert_eq!(keep[0]["kind"], "pending.keep");
    assert_eq!(keep[0]["payload"]["status"], "출석");
    s.mark_pushed(keep[0]["op_id"].as_str().unwrap(), &json!({}), None).unwrap();
    s.note_pending_delete(past, "attendance.clear", None, None).unwrap();
    decide_pending_delete(&mut s, past, "delete", None, &now).unwrap();
    assert_eq!(att(&s, "c1", "0001", "2026-10-06")["deleted_at"], NOW);
    assert_eq!(apply_event(&mut s, &ev("attendance.clear", "c1|0002|2026-10-13", json!({})), &mut ctx()).unwrap()["result"]["skipped"], "absent");
    s.enqueue_outbox("pc-3", "roster.upsert", "c1|0002", &json!({ "status": "waiting" }), &Value::Null, None).unwrap();
    assert_eq!(apply_event(&mut s, &ev("roster.remove", "c1|0002", json!({ "removedAt": NOW })), &mut ctx()).unwrap()["result"]["skipped"], "C5");
    s.mark_pushed("pc-3", &json!({}), None).unwrap();
    apply_event(&mut s, &ev("roster.remove", "c1|0002", json!({ "removedAt": NOW })), &mut ctx()).unwrap();
    assert_eq!(s.get_enrollment("c1", "0002").unwrap().unwrap()["status"], "inactive");
}

#[test]
fn other_kinds() {
    let mut s = seeded();
    let mut c = ctx();
    apply_event(&mut s, &ev("class.end", "c1", json!({ "requestedAt": NOW, "requestedBy": "admin", "counts": { "attendance": 0, "enrollments": 2, "notices": 0 }, "hash": "h" })), &mut c).unwrap();
    assert_eq!(s.get_handover("c1").unwrap().unwrap()["status"], "pending");
    assert_eq!(s.get_class("c1").unwrap().unwrap()["status"], "active");
    apply_event(&mut s, &ev("class.end.cancel", "c1", json!({ "cancelledAt": NOW })), &mut c).unwrap();
    assert_eq!(s.get_handover("c1").unwrap().unwrap()["status"], "acked");
    assert_eq!(s.get_handover("c1").unwrap().unwrap()["counts"]["cancelled"], true);
    apply_event(&mut s, &ev("intervention.record", "iv-1", json!({ "classId": "c1", "memberNo": "0001", "sessionDate": TODAY, "action": "유선연락", "reasons": ["건강"], "recordedBy": "담당", "recordedAt": NOW })), &mut c).unwrap();
    assert_eq!(s.get_intervention("iv-1").unwrap().unwrap()["action"], "유선연락");
    assert_eq!(s.get_intervention("iv-1").unwrap().unwrap()["source"], "web");
    let items = answer_intervention_query(&s, &json!({ "date": TODAY })).unwrap()["items"].clone();
    assert_eq!(items.as_array().unwrap().iter().map(|i| (i["id"].clone(), i["memberNo"].clone(), i["action"].clone())).collect::<Vec<_>>(), vec![(json!("iv-1"), json!("0001"), json!("유선연락"))]);
    assert!(answer_intervention_query(&s, &json!({ "memberNo": "0001" })).unwrap()["items"][0].get("name").is_none());
    apply_event(&mut s, &ev("intervention.delete", "iv-1", json!({ "deletedAt": NOW, "deletedBy": "web" })), &mut c).unwrap();
    assert!(!s.get_intervention("iv-1").unwrap().unwrap()["deleted_at"].is_null());
    assert_eq!(answer_intervention_query(&s, &json!({ "date": TODAY })).unwrap()["items"].as_array().unwrap().len(), 0);
    assert_eq!(apply_event(&mut s, &ev("intervention.delete", "iv-없음", json!({})), &mut c).unwrap()["result"]["skipped"], "absent");
    apply_event(&mut s, &ev("action.record", "ac-1", json!({ "memberNo": "0001", "action": "유선연락", "recordedBy": "web", "recordedAt": NOW, "resultMonth": "2026-09" })), &mut c).unwrap();
    assert_eq!(s.list_analysis_actions(Some("0001"), None).unwrap().len(), 1);
    apply_event(&mut s, &ev("terms.put", "terms", json!({ "terms": [{ "id": "t1", "name": "2학기", "startDate": "2026-09-01", "endDate": "2026-12-20" }], "classTerms": [], "breaks": [] })), &mut c).unwrap();
    assert_eq!(s.term_window(Some(TODAY), None).unwrap().unwrap()["termId"], "t1");
    apply_event(&mut s, &ev("schedule.put", "0001", json!({ "startDate": "2026-10-01", "endDate": "2026-10-31" })), &mut c).unwrap();
    assert_eq!(s.get_analysis_context("schedule:0001").unwrap()["endDate"], "2026-10-31");
    apply_event(&mut s, &ev("analysis.request", "2026-09", json!({ "requestedBy": "web", "periodDays": 168 })), &mut c).unwrap();
    assert_eq!(c.after[0]["month"], "2026-09");
    s.upsert_member(&json!({ "memberNo": "tmp-x", "name": "임시" }), W::src("pc")).unwrap();
    s.upsert_enrollment(&json!({ "classId": "c1", "memberNo": "tmp-x", "status": "active" }), W::src("pc")).unwrap();
    apply_event(&mut s, &ev("member.assigned", "tmp-x", json!({ "memberNo": "0003" })), &mut c).unwrap();
    assert_eq!(s.get_enrollment("c1", "0003").unwrap().unwrap()["status"], "active");
    assert_eq!(apply_event(&mut s, &ev("member.assigned", "tmp-x", json!({ "memberNo": "0003" })), &mut c).unwrap()["result"]["skipped"], "already");
    apply_event(&mut s, &ev("conflict.notice", "c1|0001|2026-10-13", json!({ "field": "status", "webValue": "출석", "pcValue": "결석", "at": NOW })), &mut c).unwrap();
    assert!(s.list_conflicts(200, None).unwrap().iter().any(|x| x["field"] == "status"));
    apply_event(&mut s, &ev("query.interventions", "q-1", json!({ "queryId": "q-1", "params": { "date": TODAY } })), &mut c).unwrap();
    assert_eq!(c.queries[0]["id"], "q-1");
    let unknown = ev("future.kind", "k", json!({ "x": 1 }));
    apply_event(&mut s, &unknown, &mut c).unwrap();
    assert_eq!(last_seq(&s), unknown["seq"].as_i64().unwrap());
    assert!(s.recent_audit(100).unwrap().iter().any(|a| a["op"] == "inbox.unknown" && a["detail"]["payload"]["x"] == 1));
    assert_ne!(hash_rows(&[json!({ "a": 1 }), json!({ "a": 2 })]), hash_rows(&[json!({ "a": 2 }), json!({ "a": 1 })]));
    assert_ne!(hash_parts(&[&[json!({ "a": 1 })], &[]]), hash_rows(&[json!({ "a": 1 })]));
}

#[test]
fn resolve_with_web_all_kinds() {
    let mut s = seeded();
    s.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-12", "status": "결석", "roundNo": 3 }), W::src("pc")).unwrap();
    s.enqueue_outbox("pc-1", "attendance.set", "c1|0001|2026-10-12", &json!({ "status": "결석" }), &Value::Null, None).unwrap();
    apply_event(&mut s, &ev("attendance.set", "c1|0001|2026-10-12", json!({ "status": "출석" })), &mut ctx()).unwrap();
    let find = |s: &PcStore, k: &str, f: &str| s.list_conflicts(200, None).unwrap().into_iter().find(|c| c["key"] == k && c["field"] == f).unwrap()["id"].as_i64().unwrap();
    let ca = find(&s, "c1|0001|2026-10-12", "status");
    assert_eq!(att(&s, "c1", "0001", "2026-10-12")["status"], "결석");
    s.mark_pushed("pc-1", &json!({ "status": "applied" }), None).unwrap();
    let ra = resolve_conflict_with_web(&mut s, ca, &now, "pc").unwrap();
    assert_eq!(ra["applied"], "attendance");
    assert_eq!(ra["outbox"], 1);
    let a = att(&s, "c1", "0001", "2026-10-12");
    assert_eq!(a["status"], "출석");
    assert_eq!(a["dirty"], 1);
    let oa = s.pending_outbox_for("c1|0001|2026-10-12").unwrap();
    assert_eq!(oa.len(), 1);
    assert_eq!(oa[0]["kind"], "attendance.set");
    assert_eq!((oa[0]["payload"]["status"].clone(), oa[0]["payload"]["roundNo"].clone()), (json!("출석"), json!(3)));
    assert_eq!(s.get_conflict(ca).unwrap().unwrap()["chosen"], "web");
    assert_eq!(resolve_conflict_with_web(&mut s, ca, &now, "pc").unwrap()["already"], true);
    assert_eq!(s.pending_outbox_for("c1|0001|2026-10-12").unwrap().len(), 1);
    // 이름
    s.upsert_member(&json!({ "memberNo": "0002", "name": "PC이름" }), W::src("pc")).unwrap();
    s.enqueue_outbox("pc-2", "roster.upsert", "c1|0002", &json!({ "name": "PC이름", "status": "active" }), &Value::Null, None).unwrap();
    apply_event(&mut s, &ev("roster.upsert", "c1|0002", json!({ "name": "웹이름", "status": "active" })), &mut ctx()).unwrap();
    let cn = find(&s, "0002", "name");
    s.mark_pushed("pc-2", &json!({ "status": "applied" }), None).unwrap();
    assert_eq!(resolve_conflict_with_web(&mut s, cn, &now, "pc").unwrap()["applied"], "member");
    assert_eq!(s.get_member("0002").unwrap().unwrap()["name"], "웹이름");
    let o: Vec<_> = s.pending_outbox_for("c1|0002").unwrap().iter().map(|o| (o["kind"].clone(), o["payload"]["name"].clone(), o["payload"]["status"].clone())).collect();
    assert_eq!(o, vec![(json!("roster.upsert"), json!("웹이름"), json!("active"))]);
    // 등록 상태
    s.upsert_enrollment(&json!({ "classId": "c1", "memberNo": "0001", "status": "inactive" }), W::src("pc")).unwrap();
    s.enqueue_outbox("pc-3", "roster.upsert", "c1|0001", &json!({ "status": "inactive" }), &Value::Null, None).unwrap();
    apply_event(&mut s, &ev("roster.upsert", "c1|0001", json!({ "name": "가상회원", "status": "active" })), &mut ctx()).unwrap();
    let ce = find(&s, "c1|0001", "status");
    s.mark_pushed("pc-3", &json!({ "status": "applied" }), None).unwrap();
    assert_eq!(resolve_conflict_with_web(&mut s, ce, &now, "pc").unwrap()["applied"], "enrollment");
    assert_eq!(s.get_enrollment("c1", "0001").unwrap().unwrap()["status"], "active");
    let o: Vec<_> = s.pending_outbox_for("c1|0001").unwrap().iter().map(|o| (o["kind"].clone(), o["payload"]["status"].clone(), o["payload"]["name"].clone())).collect();
    assert_eq!(o, vec![(json!("roster.upsert"), json!("active"), json!("가상회원"))]);
    // 수업 칸
    s.upsert_class(&json!({ "id": "c1", "place": "PC장소" }), W::src("pc")).unwrap();
    s.enqueue_outbox("pc-4", "class.upsert", "c1", &json!({ "place": "PC장소" }), &Value::Null, None).unwrap();
    apply_event(&mut s, &ev("class.upsert", "c1", json!({ "place": "웹장소" })), &mut ctx()).unwrap();
    let cc = find(&s, "c1", "place");
    s.mark_pushed("pc-4", &json!({ "status": "applied" }), None).unwrap();
    assert_eq!(resolve_conflict_with_web(&mut s, cc, &now, "pc").unwrap()["applied"], "class");
    assert_eq!(s.get_class("c1").unwrap().unwrap()["place"], "웹장소");
    assert_eq!(s.get_class("c1").unwrap().unwrap()["dirty"], 1);
    let oc = s.pending_outbox_for("c1").unwrap();
    assert_eq!(oc.len(), 1);
    assert_eq!(oc[0]["kind"], "class.upsert");
    assert_eq!(oc[0]["payload"]["place"], "웹장소");
    assert_eq!(oc[0]["payload"]["name"], "수업A");
    // 행 단위·없는 항목 거절
    s.record_conflict("c1|0002|2026-10-11", "row", &json!("deleted"), &json!({ "status": "출석" }), None, None).unwrap();
    let before = s.pending_outbox(500).unwrap().len();
    let rid = s.list_conflicts(200, None).unwrap().into_iter().find(|c| c["field"] == "row").unwrap()["id"].as_i64().unwrap();
    assert_eq!(resolve_conflict_with_web(&mut s, rid, &now, "pc").unwrap_err().code, "unsupported");
    assert!(s.get_conflict(rid).unwrap().unwrap()["chosen"].is_null());
    assert_eq!(s.pending_outbox(500).unwrap().len(), before);
    assert_eq!(resolve_conflict_with_web(&mut s, 99999, &now, "pc").unwrap_err().code, "missing");
}

#[test]
fn resolve_with_web_stale_and_class_name() {
    let mut s = seeded();
    s.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-12", "status": "결석", "roundNo": 3 }), W::src("pc")).unwrap();
    s.record_conflict("c1|0001|2026-10-12", "status", &json!("결석"), &json!("공결"), Some("pc"), None).unwrap();
    let id = s.list_conflicts(200, None).unwrap()[0]["id"].as_i64().unwrap();
    s.set_attendance(&json!({ "classId": "c1", "memberNo": "0001", "sessionDate": "2026-10-12", "status": "출석" }), W::src("excel")).unwrap();
    let before = s.pending_outbox(500).unwrap().len();
    let e = resolve_conflict_with_web(&mut s, id, &now, "pc").unwrap_err();
    assert_eq!(e.code, "CONFLICT_STALE");
    assert!(e.message.contains("다시 바뀌었습니다"));
    assert_eq!(att(&s, "c1", "0001", "2026-10-12")["status"], "출석");
    assert_eq!(s.get_conflict(id).unwrap().unwrap()["chosen"], "pc");
    assert_eq!(s.pending_outbox(500).unwrap().len(), before);
    s.upsert_class(&json!({ "id": "c1", "name": "PC수업명" }), W::src("pc")).unwrap();
    s.record_conflict("c1", "name", &json!("PC수업명"), &json!("웹수업명"), Some("pc"), None).unwrap();
    let cid = s.list_conflicts(200, None).unwrap().into_iter().find(|c| c["key"] == "c1" && c["field"] == "name").unwrap()["id"].as_i64().unwrap();
    let r = resolve_conflict_with_web(&mut s, cid, &now, "pc").unwrap();
    assert_eq!(r["applied"], "class");
    assert_eq!(s.get_class("c1").unwrap().unwrap()["name"], "웹수업명");
    let o: Vec<_> = s.pending_outbox_for("c1").unwrap().iter().map(|o| (o["kind"].clone(), o["payload"]["name"].clone())).collect();
    assert_eq!(o, vec![(json!("class.upsert"), json!("웹수업명"))]);
}

// ── 골든(rust/golden/data/shared) ─────────────────────────────────
fn golden(name: &str) -> Option<Vec<Value>> {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../golden/data/shared").join(name);
    let b = std::fs::read(&p).ok()?;
    serde_json::from_slice(&b).ok()
}

#[test]
fn golden_contract_hash() {
    let Some(v) = golden("contract-hash.json") else { eprintln!("골든 없음 — 건너뜀"); return };
    assert!(!v.is_empty());
    for e in v {
        let rows = e["input"]["rows"].as_array().unwrap().clone();
        assert_eq!(tc_pc::sync::rows_text(&rows), e["output"]["text"].as_str().unwrap(), "{}", e["name"]);
        assert_eq!(hash_rows(&rows), e["output"]["hash"].as_str().unwrap(), "{}", e["name"]);
    }
}

#[test]
fn golden_handover_hash() {
    let Some(v) = golden("handover-hash.json") else { eprintln!("골든 없음 — 건너뜀"); return };
    let arr = |x: &Value| x.as_array().cloned().unwrap_or_default();
    for e in v {
        let i = &e["input"];
        match i.get("fn").and_then(|f| f.as_str()) {
            Some("sortHandoverAttendance") => assert_eq!(json!(tc_pc::sync::sort_handover_attendance(&arr(&i["rows"]))), e["output"], "{}", e["name"]),
            Some("sortRetentionAttendance") => assert_eq!(json!(tc_pc::sync::sort_retention_attendance(&arr(&i["rows"]))), e["output"], "{}", e["name"]),
            _ if i.get("enrollments").is_some() => {
                assert_eq!(tc_pc::sync::handover_hash_of(&arr(&i["enrollments"]), &arr(&i["attendance"]), &arr(&i["notices"])), e["output"]["hash"].as_str().unwrap(), "{}", e["name"])
            }
            _ => assert_eq!(tc_pc::sync::retention_dated_hash_of(&arr(&i["attendance"]), &arr(&i["notices"])), e["output"]["hash"].as_str().unwrap(), "{}", e["name"]),
        }
    }
}
