//! agent/test/pc-excel-folder-sync.test.mjs 포팅 — 실제 PcStore(SQLite) ↔ 엑셀 폴더.

use chrono::{DateTime, TimeZone, Utc};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use tc_pc::excel::folder_sync::{self as fsx, Opts};
use tc_pc::excel::xlsx::{self as X, sheet_get, sheet_objs, Sheets};
use tc_pc::excel::{is_tmp_member_no, Adapter, FAULTS};
use tc_pc::store::{open_store, PcStore, W};

const TODAY: &str = "2026-10-13";
fn at() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 10, 13, 6, 0, 0).unwrap()
}
fn opts() -> Opts {
    Opts { today: Some(TODAY.into()), actor: "excel".into(), institution: String::new() }
}

fn put_terms(s: &mut PcStore, terms: Value, overrides: Value) {
    s.put_terms(&json!({ "terms": terms, "classOverrides": overrides })).unwrap();
}
fn seed_class(s: &PcStore, rec: Value) {
    let g = |k: &str, d: Value| rec.get(k).filter(|v| !v.is_null()).cloned().unwrap_or(d);
    s.upsert_class(
        &json!({ "id": rec["id"], "name": rec["name"], "day": g("day", json!("월")), "recurrence": g("recurrence", json!("weekly")), "anchorDate": g("anchor_date", Value::Null),
            "time": g("time", json!("")), "place": g("place", json!("")), "tch": g("tch", json!("")), "mgr": g("mgr", json!("")), "cap": g("cap", Value::Null), "term": null }),
        W::src("bootstrap"),
    )
    .unwrap();
    if rec.get("status").and_then(|v| v.as_str()) == Some("ended") {
        s.end_class(rec["id"].as_str().unwrap(), W::src("bootstrap")).unwrap();
    }
}
fn seed_member(s: &PcStore, no: &str, name: &str, phone: Option<&str>) {
    s.upsert_member(&json!({ "memberNo": no, "name": name, "phone": phone }), W::src("bootstrap")).unwrap();
}
fn seed_enr(s: &PcStore, c: &str, m: &str, st: &str) {
    s.upsert_enrollment(&json!({ "classId": c, "memberNo": m, "status": st }), W::src("bootstrap").effective("2026-01-01")).unwrap();
}
fn seed_att(s: &PcStore, c: &str, m: &str, d: &str, st: &str, deleted: Option<&str>) {
    s.set_attendance(&json!({ "classId": c, "memberNo": m, "sessionDate": d, "status": st, "recordedBy": "bootstrap" }), W::src("bootstrap")).unwrap();
    if let Some(at) = deleted {
        s.clear_attendance(&json!({ "classId": c, "memberNo": m, "sessionDate": d }), W::src("bootstrap").at(at)).unwrap();
    }
}
fn web_att(s: &PcStore, c: &str, m: &str, d: &str, st: &str) {
    s.set_attendance(&json!({ "classId": c, "memberNo": m, "sessionDate": d, "status": st, "recordedBy": "web" }), W::src("web")).unwrap();
}
fn make_store_at(file: &str) -> PcStore {
    let mut s = open_store(file, "test-inst", false).unwrap();
    put_terms(&mut s, json!([{ "id": "t1", "name": "2026 가을", "start": "2026-09-01", "end": "2026-12-31", "breaks": [] }]), json!({}));
    seed_class(&s, json!({ "id": "k1", "name": "노래교실", "day": "월", "time": "10:00-11:00", "place": "3층 강당", "tch": "박OO", "mgr": "김OO", "cap": 15 }));
    seed_class(&s, json!({ "id": "k2", "name": "체조교실", "day": "화", "time": "14:00-15:00", "place": "", "tch": "", "mgr": "", "cap": 12 }));
    seed_class(&s, json!({ "id": "k9", "name": "지난수업", "day": "수", "time": "", "cap": 5, "status": "ended" }));
    seed_member(&s, "000123", "김민수", Some("01099990001"));
    seed_member(&s, "000124", "이영희", Some("01099990002"));
    seed_member(&s, "000200", "=HYPERLINK(\"x\")", Some("01099990003"));
    seed_member(&s, "000300", "옛사람", None);
    seed_enr(&s, "k1", "000123", "active");
    seed_enr(&s, "k1", "000124", "active");
    seed_enr(&s, "k2", "000200", "active");
    seed_enr(&s, "k1", "000300", "inactive");
    seed_att(&s, "k1", "000123", "2026-09-07", "출석", None);
    seed_att(&s, "k1", "000123", "2026-10-12", "결석", None);
    seed_att(&s, "k2", "000200", "2026-10-06", "공결", None);
    seed_att(&s, "k1", "000124", "2026-09-14", "출석", Some("2026-09-15T00:00:00Z"));
    s
}
fn make_store() -> PcStore {
    make_store_at(":memory:")
}
fn tmpdir() -> tempfile::TempDir {
    tempfile::Builder::new().prefix("pc-excel-").tempdir().unwrap()
}
fn sync(s: &mut PcStore, dir: &Path, now: DateTime<Utc>) -> Value {
    fsx::folder_sync_with(s, dir, "term", now, &opts()).unwrap()
}
fn apply(s: &mut PcStore, dir: &Path, plan: &Value, del: &[&str], choices: Value, accept: bool) -> tc_pc::error::Result<Value> {
    let ch: Map<String, Value> = choices.as_object().cloned().unwrap_or_default();
    let d: Vec<String> = del.iter().map(|x| x.to_string()).collect();
    fsx::apply_plan_with(s, dir, plan, &d, &ch, accept, at(), &Opts { actor: "excel".into(), ..opts() })
}
fn read_xlsx(dir: &Path) -> Sheets {
    X::xlsx_parse(&std::fs::read(dir.join("현재출석.xlsx")).unwrap()).unwrap()
}
fn bytes(dir: &Path, name: &str) -> Vec<u8> {
    std::fs::read(dir.join(name)).unwrap()
}
fn names(s: &Sheets) -> Vec<String> {
    s.iter().map(|x| x.0.clone()).collect()
}
struct Rows {
    cls: Vec<Vec<Value>>,
    mem: Vec<Vec<Value>>,
    att: Vec<Vec<Value>>,
}
fn rows_of(s: &Sheets, n: &str) -> Vec<Vec<Value>> {
    sheet_get(s, n)
        .unwrap()
        .iter()
        .map(|r| {
            let mut v = r.as_array().cloned().unwrap_or_default();
            if v.len() < 8 {
                v.resize(8, Value::Null);
            }
            v
        })
        .collect()
}
fn edit_workbook(dir: &Path, compress: bool, f: impl FnOnce(&mut Rows)) {
    let sheets = read_xlsx(dir);
    let mut r = Rows { cls: rows_of(&sheets, X::SH_CLS), mem: rows_of(&sheets, X::SH_MEM), att: rows_of(&sheets, X::SH_ATT) };
    f(&mut r);
    let w = |v: Vec<Vec<Value>>| v.into_iter().map(Value::Array).collect::<Vec<_>>();
    let mut out: Sheets = vec![(X::SH_CLS.into(), w(r.cls)), (X::SH_MEM.into(), w(r.mem)), (X::SH_ATT.into(), w(r.att))];
    for (n, rows) in &sheets {
        if n.starts_with(X::BACKUP_PREFIX) {
            out.push((n.clone(), rows.clone()));
        }
    }
    let mut buf = X::xlsx_blob(&out, at());
    if compress {
        buf = deflate_copy(&buf);
    }
    std::fs::write(dir.join("현재출석.xlsx"), buf).unwrap();
}
fn deflate_copy(buf: &[u8]) -> Vec<u8> {
    let mut z = zip::ZipArchive::new(std::io::Cursor::new(buf)).unwrap();
    let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for i in 0..z.len() {
        let mut f = z.by_index(i).unwrap();
        let name = f.name().to_string();
        let mut data = vec![];
        std::io::Read::read_to_end(&mut f, &mut data).unwrap();
        w.start_file(name, zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated)).unwrap();
        std::io::Write::write_all(&mut w, &data).unwrap();
    }
    w.finish().unwrap().into_inner()
}
fn s(v: &str) -> Value {
    json!(v)
}
fn find<'a>(rows: &'a mut [Vec<Value>], f: impl Fn(&Vec<Value>) -> bool) -> &'a mut Vec<Value> {
    rows.iter_mut().find(|r| f(r)).expect("row")
}
fn objs(sheets: &Sheets, n: &str, hd: &[&str]) -> Vec<Map<String, Value>> {
    sheet_objs(sheet_get(sheets, n), hd)
}
fn att_row(s: &PcStore, c: &str, m: &str, d: &str) -> Option<Map<String, Value>> {
    s.get_attendance(c, m, d).unwrap()
}
fn cls(s: &PcStore, id: &str) -> Map<String, Value> {
    s.get_class(id).unwrap().unwrap()
}
fn enr(s: &PcStore, c: &str, m: &str) -> Option<Map<String, Value>> {
    s.get_enrollment(c, m).unwrap()
}
fn outbox(s: &PcStore) -> Vec<Map<String, Value>> {
    s.pending_outbox(1000).unwrap()
}
fn str_of(v: &Value) -> String {
    X::sv(v)
}
fn bad_list(p: &Value) -> Vec<String> {
    p["bad"].as_array().unwrap().iter().map(str_of).collect()
}

#[test]
fn first_sync_creates_files() {
    let mut st = make_store();
    let d = tmpdir();
    let dir = d.path();
    let r = fsx::folder_sync_with(&mut st, dir, "term", at(), &Opts { institution: "시험기관".into(), ..opts() }).unwrap();
    assert_eq!(r["ok"], true);
    assert!(r["plan"].is_null());
    assert_eq!(r["firstSync"], true);
    assert_eq!(r["regenerated"]["files"], json!(["현재출석.xlsx", "수업.csv", "참여자.csv", "출결.csv", "읽어주세요.txt"]));
    let sheets = read_xlsx(dir);
    assert_eq!(names(&sheets), vec!["수업", "참여자", "출결"]);
    let c = objs(&sheets, X::SH_CLS, &X::HD_CLS);
    assert_eq!(c.iter().map(|x| x["수업ID"].clone()).collect::<Vec<_>>(), vec![s("k1"), s("k2")]);
    let m = objs(&sheets, X::SH_MEM, &X::HD_MEM);
    assert_eq!(m.iter().map(|x| x["회원번호"].clone()).collect::<Vec<_>>(), vec![s("000123"), s("000124"), s("000200")]);
    let a = objs(&sheets, X::SH_ATT, &X::HD_ATT);
    let mut k2: Vec<String> = a.iter().filter(|x| x["수업ID"] == "k2").map(|x| str_of(&x["날짜"])).collect();
    k2.dedup();
    assert_eq!(k2.len(), 7);
    assert!(k2.iter().all(|d| d.starts_with("2026-") && d.ends_with("(화)")));
    assert_eq!(a.iter().find(|x| x["회원번호"] == "000123" && x["날짜"] == "2026-10-12(월)").unwrap()["상태"], "결석");
    assert_eq!(a.iter().find(|x| x["회원번호"] == "000124" && x["날짜"] == "2026-09-14(월)").unwrap()["상태"], "");
    for f in ["현재출석.xlsx", "수업.csv", "참여자.csv", "출결.csv", "읽어주세요.txt"] {
        assert!(!String::from_utf8_lossy(&bytes(dir, f)).contains("0109999"), "{} 에 전화번호", f);
    }
    let mem_csv = String::from_utf8(bytes(dir, "참여자.csv")).unwrap();
    assert!(mem_csv.starts_with('\u{feff}') && mem_csv.contains("\"'=HYPERLINK(\"\"x\"\")\""));
    assert!(String::from_utf8(bytes(dir, "출결.csv")).unwrap().contains("\r\n2026-09-07(월),1,k1,"));
    let snap: Value = serde_json::from_str(&st.get_meta(fsx::META_SNAPSHOT).unwrap().unwrap()).unwrap();
    assert_eq!(snap["cells"]["att|k1|000123|2026-10-12"], "결석");
    assert_eq!(st.get_meta(fsx::META_SNAPSHOT_STALE).unwrap(), None);
    assert_eq!(st.get_meta(fsx::META_LAST_SYNC).unwrap().unwrap(), "2026-10-13T06:00:00.000Z");
    assert!(std::fs::read_dir(dir).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().contains(".tmp-")));
    let readme = String::from_utf8(bytes(dir, "읽어주세요.txt")).unwrap();
    assert!(readme.contains("PC 원본") && readme.contains("시험기관") && !readme.contains("최근 회차만"));
}

#[test]
fn resync_keeps_backup_keep_sheets() {
    let mut st = make_store();
    let d = tmpdir();
    sync(&mut st, d.path(), at());
    for i in 0..14 {
        let r = sync(&mut st, d.path(), at() + chrono::Duration::minutes(i + 1));
        assert!(r["plan"].is_null());
        assert!(str_of(&r["regenerated"]["backupName"]).starts_with(X::BACKUP_PREFIX));
    }
    let sheets = read_xlsx(d.path());
    let backups: Vec<String> = names(&sheets).into_iter().filter(|n| n.starts_with(X::BACKUP_PREFIX)).collect();
    assert_eq!(backups.len(), X::BACKUP_KEEP);
    assert_eq!(names(&sheets)[..3].to_vec(), vec!["수업", "참여자", "출결"]);
    assert!(serde_json::to_string(sheet_get(&sheets, &backups[0]).unwrap()).unwrap().contains("노래교실"));
}

#[test]
fn edited_file_plan_apply_regenerate() {
    let mut st = make_store();
    let d = tmpdir();
    let dir = d.path();
    sync(&mut st, dir, at());
    edit_workbook(dir, true, |r| {
        find(&mut r.cls, |x| x[0] == "k1")[4] = s("4층");
        find(&mut r.cls, |x| x[0] == "k1")[3] = s("0.4166666666666667");
        r.cls.retain(|x| x[0] != "k2");
        r.cls.push(vec![s(""), s("미술교실"), s("목"), s("09:00-10:00"), s("2층"), s("최OO"), s("김OO"), json!(8)]);
        r.mem.push(vec![s(""), s("정OO"), s(""), s("미술교실")]);
        r.mem.push(vec![s("000777"), s("새사람"), s("k1"), s("노래교실")]);
        r.mem.push(vec![s(""), s("번호없음"), s("k1"), s("노래교실")]);
        find(&mut r.mem, |x| x[0] == "000124")[1] = s("이영희 정정");
        r.mem.retain(|x| x[0] != "000123");
        find(&mut r.att, |x| x[0] == "2026-10-05(월)" && x[4] == "000124")[6] = s("결석");
        find(&mut r.att, |x| x[0] == "2026-09-28(월)" && x[4] == "000124")[6] = s("지각");
        r.att.push(vec![s("9/7(월)"), json!(1), s("k1"), s("노래교실"), s("000123"), s("김민수"), s("공결")]);
    });
    let before = bytes(dir, "현재출석.xlsx");
    let r = sync(&mut st, dir, at());
    let p = r["plan"].clone();
    assert!(p.is_object());
    assert_eq!(bytes(dir, "현재출석.xlsx"), before, "계획 단계는 파일을 쓰지 않는다");
    assert!(str_of(&p["planId"]).starts_with("excel-plan-"));
    assert_eq!(p["clsUpd"].as_array().unwrap().iter().map(|u| u["diffs"].clone()).collect::<Vec<_>>(), vec![json!(["장소 “3층 강당” → “4층”"])]);
    assert_eq!(p["clsDel"].as_array().unwrap().iter().map(|x| x["id"].clone()).collect::<Vec<_>>(), vec![s("k2")]);
    assert_eq!(p["clsNew"].as_array().unwrap().len(), 1);
    assert_eq!(p["clsNew"][0]["_members"].as_array().unwrap().len(), 1);
    let mut adds: Vec<String> = p["memAdd"].as_array().unwrap().iter().map(|m| format!("{}:{}", str_of(&m["memberNo"]), str_of(&m["name"]))).collect();
    adds.sort();
    assert_eq!(adds, vec!["000777:새사람", ":번호없음"]);
    assert_eq!(p["memRen"][0]["to"], "이영희 정정");
    assert_eq!(p["memDel"].as_array().unwrap().iter().map(|x| x["memberNo"].clone()).collect::<Vec<_>>(), vec![s("000123")]);
    let mut atts: Vec<String> = p["att"].as_array().unwrap().iter().map(|a| format!("{}@{}:{}>{}", str_of(&a["memberNo"]), a["round"], str_of(&a["from"]), str_of(&a["to"]))).collect();
    atts.sort();
    assert_eq!(atts, vec!["000123@1:출석>공결", "000124@5:>결석"]);
    assert_eq!(bad_list(&p).len(), 1);
    assert!(bad_list(&p)[0].contains("지각"));
    assert_eq!(p["webChanged"], json!([]));
    assert_eq!(p["snapshotMissing"], false);
    assert_eq!(r["summary"], json!({ "planId": p["planId"], "adds": 3, "changes": 4, "deletes": 1, "rosterDrops": 1, "webChanged": 0, "bad": 1, "snapshotMissing": false, "openInPc": true }));

    let att_before = st.counts().unwrap()["attendance"].as_i64().unwrap();
    let ar = fsx::apply_plan_with(&mut st, dir, &p, &[], &Map::new(), false, at(), &Opts { actor: "담당자".into(), ..opts() }).unwrap();
    assert_eq!(ar["ok"], true);
    assert_eq!(ar["applied"], true);
    assert_eq!(ar["replayed"], false);
    assert_eq!(ar["counts"]["수업종료"], 0);
    assert_eq!(cls(&st, "k2")["status"], "active");
    assert_eq!(cls(&st, "k1")["place"], "4층");
    assert_eq!(cls(&st, "k1")["time"], "10:00-11:00");
    let a1 = att_row(&st, "k1", "000124", "2026-10-05").unwrap();
    assert_eq!(a1["status"], "결석");
    assert_eq!(a1["recorded_by"], "담당자");
    assert_eq!(a1["dirty"], 1);
    assert_eq!(a1["local_rev"], 1);
    assert_eq!(att_row(&st, "k1", "000123", "2026-09-07").unwrap()["status"], "공결");
    assert_eq!(st.counts().unwrap()["attendance"].as_i64().unwrap(), att_before + 1);
    assert_eq!(enr(&st, "k1", "000123").unwrap()["status"], "inactive");
    assert_eq!(att_row(&st, "k1", "000123", "2026-10-12").unwrap()["status"], "결석");
    assert_eq!(enr(&st, "k2", "000200").unwrap()["status"], "active");
    assert_eq!(st.get_member("000124").unwrap().unwrap()["name"], "이영희 정정");
    let new_cls = st.list_classes(false).unwrap().into_iter().find(|c| c["name"] == "미술교실").unwrap();
    let nid = str_of(&new_cls["id"]);
    assert!(regex::Regex::new(r"^s[0-9a-z]{10}$").unwrap().is_match(&nid), "{}", nid);
    let roster = st.roster_rows(Some(&nid), &["active"], false, false).unwrap();
    assert_eq!(roster.len(), 1);
    assert!(is_tmp_member_no(&str_of(&roster[0]["memberNo"])) && roster[0]["name"] == "정OO");
    let k1 = st.roster_rows(Some("k1"), &["active"], false, false).unwrap();
    assert!(k1.iter().any(|e| e["memberNo"] == "000777") && k1.iter().any(|e| e["name"] == "번호없음" && is_tmp_member_no(&str_of(&e["memberNo"]))));
    let ob = outbox(&st);
    assert!(ob.iter().all(|o| tc_pc::excel::OUTBOX_KINDS.contains(&o["kind"].as_str().unwrap())));
    let ids: std::collections::HashSet<String> = ob.iter().map(|o| str_of(&o["op_id"])).collect();
    assert_eq!(ids.len(), ob.len());
    assert_eq!(ob.iter().filter(|o| o["kind"] == "member.new").count(), 2);
    assert!(ob.iter().any(|o| o["kind"] == "roster.remove" && o["key"] == "k1|000123"));
    assert!(ob.iter().any(|o| o["kind"] == "attendance.set" && o["key"] == "k1|000124|2026-10-05" && o["payload"]["status"] == "결석"));
    for o in ob.iter().filter(|o| o["kind"] == "attendance.set") {
        let k: Vec<String> = str_of(&o["key"]).split('|').map(|x| x.to_string()).collect();
        let rn = o["payload"]["roundNo"].as_i64().expect("roundNo");
        assert!(rn >= 0);
        assert_eq!(json!(rn), att_row(&st, &k[0], &k[1], &k[2]).unwrap()["round_no"]);
        assert!(o["payload"].get("prevStatus").is_some());
    }
    assert_eq!(tc_pc::rounds::round_no_of_date("2026-01-01", "weekly"), 1);
    assert_eq!(tc_pc::rounds::round_no_of_date("2026-01-08", "weekly"), 2);
    assert_eq!(tc_pc::rounds::round_no_of_date("2026-10-05", "daily"), 20261005);
    for o in ob.iter().filter(|o| o["kind"] == "member.new") {
        assert!(X::sv(&o["payload"]["classId"]).len() > 0 && o["payload"]["tmpKey"] == o["key"]);
    }
    assert!(!ob.iter().any(|o| o["kind"] == "roster.upsert" && is_tmp_member_no(str_of(&o["key"]).split('|').nth(1).unwrap())));
    assert!(ob.iter().any(|o| o["kind"] == "class.upsert" && o["key"] == json!(nid)));
    assert!(st.recent_audit(5).unwrap().iter().any(|a| a["op"] == "excel.apply" && a["actor"] == "담당자"));
    assert!(st.enrollment_history("k1", "000777").unwrap().iter().all(|h| h["source"] == "excel"));

    let again = fsx::apply_plan_with(&mut st, dir, &p, &[], &Map::new(), false, at(), &Opts { actor: "담당자".into(), ..opts() }).unwrap();
    assert_eq!(again["replayed"], true);
    assert_eq!(again["ok"], true);
    assert_eq!(st.list_classes(false).unwrap().iter().filter(|c| c["name"] == "미술교실").count(), 1);
    assert_eq!(outbox(&st).len(), ob.len());

    let sheets = read_xlsx(dir);
    let backup = names(&sheets).into_iter().find(|n| n.starts_with(X::BACKUP_PREFIX)).unwrap();
    assert!(serde_json::to_string(sheet_get(&sheets, &backup).unwrap()).unwrap().contains("지각"));
    let a2 = objs(&sheets, X::SH_ATT, &X::HD_ATT);
    assert_eq!(a2.iter().find(|x| x["회원번호"] == "000124" && x["날짜"] == "2026-10-05(월)").unwrap()["상태"], "결석");
    assert!(objs(&sheets, X::SH_CLS, &X::HD_CLS).iter().any(|c| c["수업명"] == "미술교실" && c["수업ID"] == json!(nid)));
    let r3 = sync(&mut st, dir, at());
    assert!(r3["plan"].is_null(), "재생성 직후 변경 0: {}", r3["plan"]);
}

#[test]
fn delete_only_when_checked() {
    let mut st = make_store();
    let d = tmpdir();
    let dir = d.path();
    sync(&mut st, dir, at());
    edit_workbook(dir, false, |r| r.cls.retain(|x| x[0] != "k2"));
    let plan = sync(&mut st, dir, at())["plan"].clone();
    assert_eq!(plan["clsDel"][0]["id"], "k2");
    let before = bytes(dir, "현재출석.xlsx");
    let c0 = st.counts().unwrap();
    let e = apply(&mut st, dir, &plan, &["k1"], json!({}), false).unwrap_err();
    assert_eq!(e.code, "DELETE_NOT_IN_PLAN");
    assert_eq!(cls(&st, "k1")["status"], "active");
    assert_eq!(bytes(dir, "현재출석.xlsx"), before);
    let r = apply(&mut st, dir, &plan, &["k2"], json!({}), false).unwrap();
    assert_eq!(r["ok"], true);
    assert_eq!(cls(&st, "k2")["status"], "ended");
    assert_eq!(cls(&st, "k2")["ended_at"], "2026-10-13T06:00:00.000Z");
    let c1 = st.counts().unwrap();
    for k in ["attendance", "enrollments", "classes"] {
        assert_eq!(c1[k], c0[k]);
    }
    assert!(outbox(&st).iter().any(|o| o["kind"] == "class.end" && o["key"] == "k2"));
    assert_eq!(objs(&read_xlsx(dir), X::SH_CLS, &X::HD_CLS).iter().map(|c| c["수업ID"].clone()).collect::<Vec<_>>(), vec![s("k1")]);
}

fn zip_sync(pairs: &[(&str, String)]) -> Vec<u8> {
    let entries: Vec<(String, Vec<u8>)> = pairs.iter().map(|(n, t)| (n.to_string(), t.clone().into_bytes())).collect();
    X::zip_store(&entries, at())
}
fn prefixed_xlsx() -> Vec<u8> {
    let h = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#;
    let ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    let row = |r: usize, vals: &[&str]| format!("<x:row r=\"{}\">{}</x:row>", r, vals.iter().enumerate().map(|(i, v)| format!("<x:c r=\"{}{}\" t=\"inlineStr\"><x:is><x:t>{}</x:t></x:is></x:c>", (65 + i as u8) as char, r, v)).collect::<String>());
    let sheet = format!("{}<x:worksheet xmlns:x=\"{}\"><x:sheetData>{}{}</x:sheetData></x:worksheet>", h, ns, row(1, &X::HD_CLS), row(2, &["k1", "노래교실", "월", "10:00-11:00", "3층 강당", "박OO", "김OO", "15"]));
    let wb = format!("{}<x:workbook xmlns:x=\"{}\" xmlns:rr=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><x:sheets><x:sheet name=\"수업\" sheetId=\"1\" rr:id=\"rId1\"/></x:sheets></x:workbook>", h, ns);
    let rels = format!("{}<p:Relationships xmlns:p=\"http://schemas.openxmlformats.org/package/2006/relationships\"><p:Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/></p:Relationships>", h);
    zip_sync(&[("xl/workbook.xml", wb), ("xl/_rels/workbook.xml.rels", rels), ("xl/worksheets/sheet1.xml", sheet)])
}

#[test]
fn empty_class_sheet_and_sheet_missing() {
    let mut st = make_store();
    let d = tmpdir();
    let dir = d.path();
    sync(&mut st, dir, at());
    edit_workbook(dir, false, |r| {
        r.cls = vec![X::HD_CLS.iter().map(|h| s(h)).collect()];
        for (i, x) in r.att.iter_mut().enumerate() {
            if i > 0 {
                x[6] = s("");
            }
        }
    });
    let r = sync(&mut st, dir, at());
    assert!(r["plan"].is_null());
    assert!(bad_list(&r).iter().any(|b| b.contains("데이터가 없습니다")));
    assert_eq!(att_row(&st, "k1", "000123", "2026-10-12").unwrap()["status"], "결석");

    std::fs::write(dir.join("현재출석.xlsx"), X::xlsx_blob(&vec![("엉뚱한시트".into(), vec![json!(["x"])])], at())).unwrap();
    let before = bytes(dir, "현재출석.xlsx");
    let r = sync(&mut st, dir, at());
    assert_eq!(r["ok"], false);
    assert_eq!(r["code"], "SHEET_MISSING");
    assert_eq!(bytes(dir, "현재출석.xlsx"), before);
    std::fs::write(dir.join("현재출석.xlsx"), prefixed_xlsx()).unwrap();
    let before = bytes(dir, "현재출석.xlsx");
    let r = sync(&mut st, dir, at());
    assert_eq!(r["ok"], true);
    assert_eq!(r["plan"]["clsDel"].as_array().unwrap().iter().map(|x| x["id"].clone()).collect::<Vec<_>>(), vec![s("k2")]);
    assert_eq!(bytes(dir, "현재출석.xlsx"), before);
}

#[test]
fn c3_web_changed_cells() {
    let mut st = make_store();
    let d = tmpdir();
    let dir = d.path();
    sync(&mut st, dir, at());
    web_att(&st, "k1", "000124", "2026-10-05", "결석");
    web_att(&st, "k1", "000124", "2026-09-21", "출석");
    st.upsert_class(&json!({ "id": "k1", "place": "별관" }), W::src("web")).unwrap();
    st.upsert_enrollment(&json!({ "classId": "k1", "memberNo": "000123", "status": "inactive" }), W::src("web")).unwrap();
    seed_member(&st, "000555", "웹추가", None);
    st.upsert_enrollment(&json!({ "classId": "k1", "memberNo": "000555", "status": "active" }), W::src("web")).unwrap();
    st.upsert_member(&json!({ "memberNo": "000200", "name": "웹이름" }), W::src("web")).unwrap();
    seed_class(&st, json!({ "id": "k3", "name": "웹수업", "day": "금", "time": "", "cap": 3 }));
    edit_workbook(dir, false, |r| {
        find(&mut r.att, |x| x[0] == "2026-10-05(월)" && x[4] == "000124")[6] = s("공결");
        find(&mut r.att, |x| x[0] == "2026-09-28(월)" && x[4] == "000124")[6] = s("출석");
        find(&mut r.cls, |x| x[0] == "k1")[4] = s("4층");
        find(&mut r.cls, |x| x[0] == "k1")[3] = s("11:00-12:00");
        find(&mut r.mem, |x| x[0] == "000200")[1] = s("파일이름");
    });
    let r = sync(&mut st, dir, at());
    let plan = r["plan"].clone();
    let wc: Map<String, Value> = plan["webChanged"].as_array().unwrap().iter().map(|w| (str_of(&w["key"]), w.clone())).collect();
    let mut keys: Vec<&String> = wc.keys().collect();
    keys.sort();
    assert_eq!(keys, vec!["att|k1|000124|2026-10-05", "clsx|k3", "cls|k1|place", "mem|k2|000200", "roster|k1|000123", "roster|k1|000555"]);
    let w = &wc["att|k1|000124|2026-10-05"];
    assert_eq!((w["fileValue"].clone(), w["storeValue"].clone(), w["snapshotValue"].clone()), (s("공결"), s("결석"), s("미체크")));
    assert_eq!(plan["att"].as_array().unwrap().iter().map(|a| format!("{}:{}", a["round"], str_of(&a["to"]))).collect::<Vec<_>>(), vec!["4:출석"]);
    assert_eq!(plan["clsUpd"][0]["diffs"], json!(["시간 “10:00-11:00” → “11:00-12:00”"]));
    for k in ["clsDel", "memAdd", "memDel", "memRen"] {
        assert_eq!(plan[k], json!([]), "{}", k);
    }
    assert_eq!(r["summary"]["webChanged"], 6);
    apply(&mut st, dir, &plan, &[], json!({}), false).unwrap();
    assert_eq!(att_row(&st, "k1", "000124", "2026-10-05").unwrap()["status"], "결석");
    assert_eq!(att_row(&st, "k1", "000124", "2026-09-21").unwrap()["status"], "출석");
    assert_eq!(att_row(&st, "k1", "000124", "2026-09-28").unwrap()["status"], "출석");
    assert_eq!(cls(&st, "k1")["place"], "별관");
    assert_eq!(cls(&st, "k1")["time"], "11:00-12:00");
    assert_eq!(enr(&st, "k1", "000123").unwrap()["status"], "inactive");
    assert_eq!(enr(&st, "k1", "000555").unwrap()["status"], "active");
    assert_eq!(st.get_member("000200").unwrap().unwrap()["name"], "웹이름");
    assert_eq!(cls(&st, "k3")["status"], "active");
    assert_eq!(st.list_conflicts(200, None).unwrap().len(), 0);

    edit_workbook(dir, false, |r| {
        find(&mut r.att, |x| x[0] == "2026-10-05(월)" && x[4] == "000124")[6] = s("공결");
        find(&mut r.cls, |x| x[0] == "k1")[4] = s("4층");
    });
    web_att(&st, "k1", "000124", "2026-10-05", "출석");
    st.upsert_class(&json!({ "id": "k1", "place": "별관2" }), W::src("web")).unwrap();
    let r2 = sync(&mut st, dir, at());
    assert_eq!(r2["plan"]["webChanged"].as_array().unwrap().len(), 2);
    apply(&mut st, dir, &r2["plan"], &[], json!({ "att|k1|000124|2026-10-05": "file", "cls|k1|place": "web" }), false).unwrap();
    assert_eq!(att_row(&st, "k1", "000124", "2026-10-05").unwrap()["status"], "공결");
    assert_eq!(cls(&st, "k1")["place"], "별관2");
    let cf: Vec<Value> = st.list_conflicts(200, None).unwrap().iter().map(|c| json!([c["key"], c["pc_value"], c["web_value"], c["chosen"]])).collect();
    assert_eq!(cf, vec![json!(["att|k1|000124|2026-10-05", "공결", "출석", "pc"])]);
}

#[test]
fn snapshot_missing_requires_accept() {
    let mut st = make_store();
    let d = tmpdir();
    let dir = d.path();
    sync(&mut st, dir, at());
    web_att(&st, "k1", "000124", "2026-10-05", "결석");
    let r = sync(&mut st, dir, at());
    assert!(r["plan"].is_null());
    st.set_meta(fsx::META_SNAPSHOT, None).unwrap();
    edit_workbook(dir, false, |r| find(&mut r.att, |x| x[0] == "2026-10-05(월)" && x[4] == "000124")[6] = s("공결"));
    let r = sync(&mut st, dir, at());
    assert_eq!(r["plan"]["snapshotMissing"], true);
    assert_eq!(r["summary"]["snapshotMissing"], true);
    assert_eq!(r["plan"]["att"].as_array().unwrap().len(), 1);
    assert_eq!(apply(&mut st, dir, &r["plan"], &[], json!({}), false).unwrap_err().code, "SNAPSHOT_MISSING");
    assert_eq!(att_row(&st, "k1", "000124", "2026-10-05").unwrap()["status"], "결석");
    let ok = apply(&mut st, dir, &r["plan"], &[], json!({}), true).unwrap();
    assert_eq!(ok["ok"], true);
    assert_eq!(att_row(&st, "k1", "000124", "2026-10-05").unwrap()["status"], "공결");
    st.set_meta(fsx::META_SNAPSHOT_STALE, Some("1")).unwrap();
    edit_workbook(dir, false, |r| find(&mut r.att, |x| x[0] == "2026-10-05(월)" && x[4] == "000124")[6] = s("결석"));
    let r = sync(&mut st, dir, at());
    assert_eq!(r["plan"]["snapshotMissing"], true);
    assert_eq!(r["plan"]["snapshotStale"], true);
}

#[test]
fn member_no_leading_zero_suspect() {
    let mut st = make_store();
    let d = tmpdir();
    let dir = d.path();
    sync(&mut st, dir, at());
    let edit = |r: &mut Rows| {
        find(&mut r.mem, |x| x[0] == "000123")[0] = s("123");
        for x in r.att.iter_mut() {
            if x[4] == "000123" {
                x[4] = s("123");
            }
        }
    };
    edit_workbook(dir, false, edit);
    let plan = sync(&mut st, dir, at())["plan"].clone();
    assert_eq!(plan["memAdd"], json!([]));
    assert_eq!(plan["memDel"], json!([]));
    assert_eq!(plan["webChanged"].as_array().unwrap().len(), 1);
    assert_eq!(plan["webChanged"][0]["kind"], "memberNoFix");
    assert!(regex::Regex::new("000123.*123.*번호 정정 의심").unwrap().is_match(&str_of(&plan["webChanged"][0]["label"])));
    apply(&mut st, dir, &plan, &[], json!({}), false).unwrap();
    assert_eq!(enr(&st, "k1", "000123").unwrap()["status"], "active");
    assert!(st.get_member("123").unwrap().is_none());
    edit_workbook(dir, false, edit);
    let r2 = sync(&mut st, dir, at());
    let k = str_of(&r2["plan"]["webChanged"][0]["key"]);
    apply(&mut st, dir, &r2["plan"], &[], json!({ k: "file" }), false).unwrap();
    assert_eq!(enr(&st, "k1", "000123").unwrap()["status"], "inactive");
    assert_eq!(enr(&st, "k1", "123").unwrap()["status"], "active");
    assert_eq!(st.list_conflicts(200, None).unwrap().len(), 1);
}

#[test]
fn failures_do_not_overwrite() {
    let mut st = make_store();
    let d = tmpdir();
    let dir = d.path();
    sync(&mut st, dir, at());
    edit_workbook(dir, false, |r| find(&mut r.att, |x| x[0] == "2026-10-05(월)" && x[4] == "000124")[6] = s("결석"));
    let before = bytes(dir, "현재출석.xlsx");
    let snap_before = st.get_meta(fsx::META_SNAPSHOT).unwrap();
    let plan = sync(&mut st, dir, at())["plan"].clone();
    FAULTS.with(|f| f.borrow_mut().apply_fail = Some("disk full".into()));
    let e = apply(&mut st, dir, &plan, &[], json!({}), false).unwrap_err();
    FAULTS.with(|f| f.borrow_mut().apply_fail = None);
    assert!(e.message.contains("disk full"));
    assert_eq!(bytes(dir, "현재출석.xlsx"), before);
    assert_eq!(st.get_meta(fsx::META_SNAPSHOT).unwrap(), snap_before);
    assert_eq!(st.get_meta(fsx::META_LAST_APPLY).unwrap(), None);
    assert!(att_row(&st, "k1", "000124", "2026-10-05").is_none());
    // 원자성
    let ops = vec![json!({ "op": "setAttendance", "classId": "k1", "memberNo": "000124", "sessionDate": "2026-10-05", "status": "결석" }), json!({ "op": "endClass", "id": "없음" })];
    let e = Adapter::new(&mut st, Some(TODAY.into())).apply_plan_ops("excel-plan-x", &ops, "excel", "2026-10-13T06:00:00.000Z").unwrap_err();
    assert!(e.message.contains("수업이 없습니다"), "{}", e.message);
    assert!(att_row(&st, "k1", "000124", "2026-10-05").is_none());
    assert!(!st.has_operation("excel-plan-x").unwrap());

    std::fs::write(dir.join("현재출석.xlsx"), "PK\x03\x04 깨진 파일".as_bytes()).unwrap();
    let r = sync(&mut st, dir, at());
    assert_eq!(r["ok"], false);
    assert_eq!(r["code"], "FILE_UNREADABLE");
    assert!(String::from_utf8_lossy(&bytes(dir, "현재출석.xlsx")).contains("깨진 파일"));
    assert_eq!(fsx::regenerate_with(&mut st, dir, "term", None, at(), &opts()).unwrap_err().code, "FILE_UNREADABLE");
}

#[test]
fn regenerate_failure_invalidates_snapshot() {
    let mut st = make_store();
    let d = tmpdir();
    let dir = d.path();
    sync(&mut st, dir, at());
    edit_workbook(dir, false, |r| find(&mut r.att, |x| x[0] == "2026-10-05(월)" && x[4] == "000124")[6] = s("결석"));
    let before = bytes(dir, "현재출석.xlsx");
    let plan = sync(&mut st, dir, at())["plan"].clone();
    FAULTS.with(|f| f.borrow_mut().blob_fail = Some("blob 실패".into()));
    let r = apply(&mut st, dir, &plan, &[], json!({}), false).unwrap();
    FAULTS.with(|f| f.borrow_mut().blob_fail = None);
    assert_eq!(r["ok"], false);
    assert_eq!(r["applied"], true);
    assert!(str_of(&r["regenerateError"]["message"]).contains("blob 실패"));
    assert_eq!(att_row(&st, "k1", "000124", "2026-10-05").unwrap()["status"], "결석");
    assert_eq!(bytes(dir, "현재출석.xlsx"), before);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let rd = tmpdir();
        let ro = rd.path();
        let mut st2 = make_store();
        sync(&mut st2, ro, at());
        std::fs::set_permissions(ro, std::fs::Permissions::from_mode(0o555)).unwrap();
        let e = fsx::regenerate_with(&mut st2, ro, "term", None, at(), &opts()).unwrap_err();
        std::fs::set_permissions(ro, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(e.code.starts_with("FILE_WRITE_"), "{}", e.code);
        assert_eq!(st2.get_meta(fsx::META_SNAPSHOT).unwrap(), None);
        assert_eq!(st2.get_meta(fsx::META_SNAPSHOT_STALE).unwrap().as_deref(), Some("1"));
        assert!(std::fs::read_dir(ro).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().contains(".tmp-")));
        edit_workbook(ro, false, |r| find(&mut r.att, |x| x[0] == "2026-10-05(월)" && x[4] == "000124")[6] = s("결석"));
        let p2 = sync(&mut st2, ro, at());
        assert_eq!(p2["plan"]["snapshotMissing"], true);
    }
    // 원자 쓰기 — 두 번째 파일 쓰기에서 죽어도 다섯 파일 모두 그대로
    let d3 = tmpdir();
    let dir3 = d3.path();
    let mut st3 = make_store();
    sync(&mut st3, dir3, at());
    web_att(&st3, "k1", "000124", "2026-10-05", "결석");
    let names5 = ["현재출석.xlsx", "수업.csv", "참여자.csv", "출결.csv", "읽어주세요.txt"];
    let snap: Vec<Vec<u8>> = names5.iter().map(|n| bytes(dir3, n)).collect();
    FAULTS.with(|f| f.borrow_mut().write_fail_at = Some((2, "ENOSPC".into())));
    let e = fsx::regenerate_with(&mut st3, dir3, "term", None, at() + chrono::Duration::minutes(1), &opts()).unwrap_err();
    FAULTS.with(|f| f.borrow_mut().write_fail_at = None);
    assert_eq!(e.code, "FILE_WRITE_ENOSPC");
    for (i, n) in names5.iter().enumerate() {
        assert_eq!(bytes(dir3, n), snap[i], "{}", n);
    }
    assert!(std::fs::read_dir(dir3).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().contains(".tmp-")));
    assert_eq!(st3.get_meta(fsx::META_SNAPSHOT).unwrap(), None);

    let r2 = apply(&mut st, dir, &plan, &[], json!({}), false).unwrap();
    assert_eq!(r2["ok"], true);
    assert_eq!(r2["replayed"], true);
    let snap: Value = serde_json::from_str(&st.get_meta(fsx::META_SNAPSHOT).unwrap().unwrap()).unwrap();
    assert_eq!(snap["cells"]["att|k1|000124|2026-10-05"], "결석");
    assert_eq!(outbox(&st).iter().filter(|o| o["kind"] == "attendance.set").count(), 1);
}

#[cfg(unix)]
#[test]
fn file_locked_stops_before_writing() {
    use std::os::unix::fs::PermissionsExt;
    let mut st = make_store();
    let d = tmpdir();
    let dir = d.path();
    sync(&mut st, dir, at());
    edit_workbook(dir, false, |r| find(&mut r.att, |x| x[0] == "2026-10-05(월)" && x[4] == "000124")[6] = s("결석"));
    let plan = sync(&mut st, dir, at())["plan"].clone();
    let file = dir.join("현재출석.xlsx");
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o444)).unwrap();
    let e = apply(&mut st, dir, &plan, &[], json!({}), false).unwrap_err();
    assert_eq!(e.code, "FILE_LOCKED");
    assert!(e.message.contains("엑셀을 닫고"));
    assert!(att_row(&st, "k1", "000124", "2026-10-05").is_none());
    let d2 = tmpdir();
    sync(&mut st, d2.path(), at());
    std::fs::set_permissions(d2.path().join("현재출석.xlsx"), std::fs::Permissions::from_mode(0o444)).unwrap();
    let r = sync(&mut st, d2.path(), at());
    assert_eq!(r["ok"], false);
    assert_eq!(r["code"], "FILE_LOCKED");
    assert_eq!(r["detail"]["files"], json!(["현재출석.xlsx"]));
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert_eq!(apply(&mut st, dir, &plan, &[], json!({}), false).unwrap()["ok"], true);
}

#[test]
fn schedule_biweekly_breaks_overrides() {
    let mut st = open_store(":memory:", "test-inst", false).unwrap();
    put_terms(
        &mut st,
        json!([{ "id": "t1", "name": "2026 가을", "start": "2026-09-01", "end": "2026-12-31", "breaks": [{ "start": "2026-09-28", "end": "2026-10-04" }] }]),
        json!({ "b2": { "start": "2026-09-15", "end": "2026-12-31", "breaks": [{ "start": "2026-10-01", "end": "2026-10-07" }] } }),
    );
    seed_class(&st, json!({ "id": "w1", "name": "매주", "day": "월", "cap": 1 }));
    seed_class(&st, json!({ "id": "b1", "name": "격주", "day": "수", "recurrence": "biweekly", "anchor_date": "2026-09-02", "cap": 1 }));
    seed_class(&st, json!({ "id": "b2", "name": "예외수업", "day": "수", "cap": 1 }));
    seed_class(&st, json!({ "id": "d1", "name": "매일", "day": "월", "recurrence": "daily", "cap": 1 }));
    let term = json!("term");
    {
        let a = Adapter::new(&mut st, Some(TODAY.into()));
        assert_eq!(a.session_dates("w1", &term).unwrap(), vec!["2026-09-07", "2026-09-14", "2026-09-21", "2026-10-05", "2026-10-12"]);
        assert_eq!(a.session_dates("b1", &term).unwrap(), vec!["2026-09-02", "2026-09-16"]);
        assert_eq!(a.session_dates("b2", &term).unwrap(), vec!["2026-09-16", "2026-09-23", "2026-09-30"]);
        assert_eq!(a.session_dates("d1", &term).unwrap().len(), 36);
        assert_eq!(a.session_dates("w1", &json!({ "from": "2026-10-01", "to": "2026-12-31" })).unwrap(), vec!["2026-10-05", "2026-10-12"]);
    }
    seed_att(&st, "w1", "000123x", "2026-03-02", "출석", None);
    let a = Adapter::new(&mut st, Some(TODAY.into()));
    assert_eq!(a.session_dates("w1", &json!("all")).unwrap()[0], "2026-03-02");
    let cal = a.calendar().unwrap();
    assert_eq!(cal["terms"][0]["breaks"].as_array().unwrap().len(), 1);
    assert_eq!(cal["classOverrides"]["b2"]["breaks"].as_array().unwrap().len(), 1);
    assert_eq!(X::class_dates_iso(&json!({ "id": "w1", "day": "월" }), TODAY, &cal, 6), vec!["", "2026-09-07", "2026-09-14", "2026-09-21", "2026-10-05", "2026-10-12"]);
}

#[test]
fn reopen_file_db_and_replay_and_tmp_assigned() {
    let dbd = tmpdir();
    let d = tmpdir();
    let dir = d.path();
    let file = dbd.path().join("원본.sqlite").display().to_string();
    let mut s1 = make_store_at(&file);
    sync(&mut s1, dir, at());
    edit_workbook(dir, false, |r| r.mem.push(vec![s(""), s("파일참여자"), s("k1"), s("노래교실")]));
    let plan = sync(&mut s1, dir, at())["plan"].clone();
    assert_eq!(apply(&mut s1, dir, &plan, &[], json!({}), false).unwrap()["ok"], true);
    s1.close();
    let mut s2 = open_store(&file, "test-inst", false).unwrap();
    let roster = s2.roster_rows(Some("k1"), &["active"], false, false).unwrap();
    let tmp = roster.iter().find(|e| e["name"] == "파일참여자").map(|e| str_of(&e["memberNo"])).unwrap();
    assert!(is_tmp_member_no(&tmp));
    assert_eq!(s2.get_meta(fsx::META_LAST_PLAN).unwrap(), Some(str_of(&plan["planId"])));
    assert!(s2.pending_outbox(200).unwrap().iter().any(|o| o["kind"] == "member.new"));
    let r2 = apply(&mut s2, dir, &plan, &[], json!({}), false).unwrap();
    assert_eq!(r2["replayed"], true);
    assert_eq!(s2.roster_rows(Some("k1"), &["active"], false, false).unwrap().iter().filter(|e| e["name"] == "파일참여자").count(), 1);
    s2.assign_member_no(&tmp, "000999", "fail", "server").unwrap();
    let r3 = sync(&mut s2, dir, at());
    assert!(r3["plan"].is_null(), "{}", r3["plan"]);
    assert!(objs(&read_xlsx(dir), X::SH_MEM, &X::HD_MEM).iter().any(|m| m["회원번호"] == "000999" && m["이름"] == "파일참여자"));
}

#[test]
fn ended_class_rows_not_resurrected() {
    let mut st = make_store();
    let d = tmpdir();
    let dir = d.path();
    sync(&mut st, dir, at());
    st.end_class("k2", W::src("web").at("2026-10-13T06:00:00.000Z").by(Some("web".into()))).unwrap();
    edit_workbook(dir, false, |_| {});
    let r = sync(&mut st, dir, at());
    let plan = &r["plan"];
    if plan.is_object() {
        assert!(plan["clsNew"].as_array().unwrap().iter().all(|n| n["id"] != "k2"));
        assert!(bad_list(plan).iter().any(|b| b.contains("종료된 수업")));
    }
    assert_eq!(outbox(&st).iter().filter(|o| o["kind"] == "class.upsert").count(), 0);
}

#[allow(dead_code)]
fn _p(_: PathBuf) {}
