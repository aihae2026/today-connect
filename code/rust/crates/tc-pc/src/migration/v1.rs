//! local-first v1 DB → PC 원본 v2 (agent/src/pc/migration/v1.mjs).

use crate::error::{PcError, Result};
use crate::js::{self, Row};
use crate::store::{PcStore, W};
use rusqlite::types::ValueRef;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;

pub fn file_hash(file: &Path) -> Result<String> {
    Ok(js::sha256_hex(&std::fs::read(file)?))
}
fn kst_date(iso: &Value) -> String {
    let ms = iso.as_str().and_then(crate::analysis::projection::parse_date_ms).unwrap_or(0);
    js::kst_today_ms(ms)
}
fn rows(db: &rusqlite::Connection, sql: &str) -> Result<Vec<Row>> {
    let mut st = db.prepare(sql)?;
    let names: Vec<String> = st.column_names().map(|s| s.to_string()).collect();
    let it = st.query_map([], |r| {
        let mut m = Map::new();
        for (i, n) in names.iter().enumerate() {
            let v = match r.get_ref(i)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(x) => json!(x),
                ValueRef::Real(f) => js::num(f),
                ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
                ValueRef::Blob(_) => Value::Null,
            };
            m.insert(n.clone(), v);
        }
        Ok(m)
    })?;
    let mut out = vec![];
    for r in it {
        out.push(r?);
    }
    Ok(out)
}
fn status_of(s: &Value) -> Value {
    match s.as_str() {
        Some("present") => json!("출석"),
        Some("absent") => json!("결석"),
        Some("excused") => json!("공결"),
        _ => Value::Null,
    }
}
fn enroll_of(s: &Value) -> &'static str {
    match s.as_str() {
        Some("active") => "active",
        Some("waiting") => "waiting",
        _ => "inactive",
    }
}
fn ostr(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        o => Some(js::to_js_string(o)),
    }
}

pub fn import_v1(st: &mut PcStore, v1_file: &Path, log: &dyn Fn(&str)) -> Result<Value> {
    let hash = file_hash(v1_file)?;
    let db = rusqlite::Connection::open_with_flags(v1_file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tables: HashSet<String> = rows(&db, "SELECT name FROM sqlite_master WHERE type='table'")?.iter().filter_map(|r| r["name"].as_str().map(|s| s.to_string())).collect();
    for t in ["programs", "members", "enrollments", "enrollment_events", "sessions", "attendance", "interventions"] {
        if !tables.contains(t) {
            return Err(PcError::new("error", format!("local-first v1 DB 가 아닙니다(표 {} 없음): {}", t, v1_file.display())));
        }
    }
    let inst = if tables.contains("meta") { rows(&db, "SELECT value FROM meta WHERE key='institution'")?.into_iter().next().and_then(|r| r["value"].as_str().map(|s| s.to_string())) } else { None };
    if inst.as_deref() != Some(st.institution.as_str()) {
        return Err(PcError::new("error", format!("v1 DB 의 기관({})이 원본 기관({})과 다릅니다.", inst.unwrap_or_else(|| "없음".into()), st.institution)));
    }
    let programs = rows(&db, "SELECT * FROM programs ORDER BY code")?;
    let members = rows(&db, "SELECT * FROM members ORDER BY no")?;
    let events = rows(&db, "SELECT * FROM enrollment_events ORDER BY seq")?;
    let enrollments = rows(&db, "SELECT * FROM enrollments")?;
    let sess_rows = rows(&db, "SELECT * FROM sessions")?;
    let sessions: HashMap<String, Row> = sess_rows.into_iter().map(|s| (js::to_js_string(&s["id"]), s)).collect();
    let attendance = rows(&db, "SELECT * FROM attendance ORDER BY session, member")?;
    let interventions = rows(&db, "SELECT * FROM interventions ORDER BY created, id")?;
    drop(db);
    let mut counts = json!({ "programs": programs.len(), "members": members.len(), "enrollments": enrollments.len(), "enrollmentEvents": events.len(), "sessions": sessions.len(),
        "attendance": attendance.len(), "interventions": interventions.len(), "attendanceSameDayCollisions": 0, "cancelledSessionAttendance": 0 });
    log(&format!(
        "[이행] v1 DB 읽음 — 프로그램 {} · 회원 {} · 등록 {} · 회차 {} · 출석 {} · 개입 {}",
        programs.len(),
        members.len(),
        enrollments.len(),
        sessions.len(),
        attendance.len(),
        interventions.len()
    ));
    let file_s = v1_file.display().to_string();
    let req = json!({ "hash": hash });
    let (replayed, result) = st.operation(&format!("v1-import|{}", &hash[..16]), "v1", Some("v1-migration"), "v1.import", Some(&file_s), Some(&req), |st| {
        for p in &programs {
            st.upsert_class(&json!({ "id": p["code"], "name": p["name"], "time": p["time"], "place": p["place"], "tch": p["instructor"], "cap": p["capacity"] }), W::src("bootstrap"))?;
        }
        for m in &members {
            let phone = if js::truthy(&m["phone"]) { m["phone"].clone() } else { Value::Null };
            st.upsert_member(&json!({ "memberNo": m["no"], "name": m["name"], "phone": phone }), W::src("bootstrap"))?;
        }
        for e in &events {
            let mut w = W::src("bootstrap").actor(ostr(&e["actor"])).reason(ostr(&e["reason"]).filter(|s| !s.is_empty()));
            w.effective = ostr(&e["effective"]);
            st.upsert_enrollment(&json!({ "classId": e["program"], "memberNo": e["member"], "status": enroll_of(&e["status"]) }), w)?;
        }
        for e in &enrollments {
            let want = enroll_of(&e["status"]);
            let cur = st.get_enrollment(&js::to_js_string(&e["program"]), &js::to_js_string(&e["member"]))?;
            if cur.as_ref().and_then(|r| r.get("status")).and_then(|v| v.as_str()) != Some(want) {
                let mut w = W::src("bootstrap").actor(Some("v1-migration".into())).reason(Some("v1 최종 상태 보정".into()));
                w.effective = ostr(&e["effective"]);
                st.upsert_enrollment(&json!({ "classId": e["program"], "memberNo": e["member"], "status": want }), w)?;
            }
        }
        let mut seen_day = HashSet::new();
        for a in &attendance {
            let Some(s) = sessions.get(&js::to_js_string(&a["session"])) else { continue };
            if s["status"].as_str() == Some("cancelled") {
                counts["cancelledSessionAttendance"] = json!(counts["cancelledSessionAttendance"].as_i64().unwrap() + 1);
            }
            let date = kst_date(&s["starts"]);
            let k = format!("{}|{}|{}", js::to_js_string(&s["program"]), js::to_js_string(&a["member"]), date);
            if seen_day.contains(&k) {
                counts["attendanceSameDayCollisions"] = json!(counts["attendanceSameDayCollisions"].as_i64().unwrap() + 1);
            }
            seen_day.insert(k);
            st.set_attendance(&json!({ "classId": s["program"], "memberNo": a["member"], "sessionDate": date, "status": status_of(&a["status"]), "recordedAt": a["updated"], "recordedBy": a["actor"] }), W::src("bootstrap"))?;
        }
        for i in &interventions {
            let Some(s) = sessions.get(&js::to_js_string(&i["session"])) else { continue };
            let reasons: Value = i["reasons"].as_str().filter(|x| !x.is_empty()).and_then(|x| serde_json::from_str(x).ok()).unwrap_or(json!([]));
            st.record_intervention(
                &json!({ "id": i["id"], "classId": s["program"], "memberNo": i["member"], "sessionDate": kst_date(&s["starts"]), "action": i["action"], "reasons": reasons, "recordedBy": i["actor"], "recordedAt": i["created"] }),
                "bootstrap",
            )?;
            if js::truthy(&i["cancelled"]) {
                st.delete_intervention(&js::to_js_string(&i["id"]), ostr(&i["created"]).as_deref(), ostr(&i["actor"]).as_deref())?;
            }
        }
        st.set_meta("v1_imported_from", Some(&js::stringify(&json!({ "file": file_s, "hash": hash, "at": js::now_iso() }))))?;
        Ok(counts.clone())
    })?;
    if file_hash(v1_file)? != hash {
        return Err(PcError::new("error", "이관 중 v1 DB 파일이 바뀌었습니다. 다른 프로그램을 끄고 다시 실행해 주세요."));
    }
    log(&format!("[이행] v1 → v2 {}", if replayed { "(같은 파일로 이미 적용됨, 건너뜀)" } else { "적용 완료" }));
    Ok(json!({ "counts": result, "replayed": replayed, "hash": hash }))
}
