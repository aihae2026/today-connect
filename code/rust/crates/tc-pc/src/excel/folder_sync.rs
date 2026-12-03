//! [폴더 동기화] 본체 (agent/src/pc/excel/folder-sync.mjs).

use super::store_adapter::Adapter;
use super::view::{build_view, snapshot_of};
use super::xlsx::{self, sheet_get, sheets_from_value, sheets_to_value, sv, Sheets};
use crate::error::{PcError, Result};
use crate::js;
use crate::store::PcStore;
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

pub const FILE_XLSX: &str = "현재출석.xlsx";
pub const FILE_CSV: [&str; 3] = ["수업.csv", "참여자.csv", "출결.csv"];
pub const FILE_README: &str = "읽어주세요.txt";
pub const META_SNAPSHOT: &str = "excel.snapshot";
pub const META_SNAPSHOT_STALE: &str = "excel.snapshot_stale";
pub const META_LAST_SYNC: &str = "excel.last_sync_at";
pub const META_LAST_APPLY: &str = "excel.last_apply_at";
pub const META_LAST_PLAN: &str = "excel.last_plan_id";
const CLS_FIELDS: [&str; 7] = ["name", "day", "time", "place", "tch", "mgr", "cap"];
fn cls_label(f: &str) -> &'static str {
    match f {
        "name" => "수업명",
        "day" => "요일",
        "time" => "시간",
        "place" => "장소",
        "tch" => "강사",
        "mgr" => "담당",
        _ => "정원",
    }
}
/// FolderSyncError 의 코드들 — folder_sync 는 이것을 {ok:false} 로 돌려준다.
pub const FOLDER_SYNC_CODES: [&str; 7] = ["FILE_LOCKED", "FILE_UNREADABLE", "SHEET_MISSING", "NO_PLAN", "SNAPSHOT_MISSING", "DELETE_NOT_IN_PLAN", "PLAN_STALE"];

fn fse(code: &str, message: impl Into<String>, detail: Option<Value>) -> PcError {
    let e = PcError::new(code, message);
    match detail {
        Some(d) => e.with_detail(d),
        None => e,
    }
}

/// 시험·주입용 선택지(JS 의 now/actor/today/xlsx/_fs 주입).
#[derive(Clone, Debug)]
pub struct Opts {
    pub today: Option<String>,
    pub actor: String,
    pub institution: String,
}
impl Default for Opts {
    fn default() -> Self {
        Opts { today: None, actor: "excel".into(), institution: String::new() }
    }
}

/// 시험용 장애 주입(스레드 한정): xlsx 생성 실패, n 번째 파일 쓰기 실패.
#[derive(Default, Clone)]
pub struct Faults {
    pub blob_fail: Option<String>,
    pub write_fail_at: Option<(usize, String)>,
    pub apply_fail: Option<String>,
}
thread_local! {
    pub static FAULTS: RefCell<Faults> = RefCell::new(Faults::default());
}
fn faults() -> Faults {
    FAULTS.with(|f| f.borrow().clone())
}

fn all_file_names() -> Vec<&'static str> {
    let mut v = vec![FILE_XLSX];
    v.extend(FILE_CSV);
    v.push(FILE_README);
    v
}

/// B-3 — 쓸 수 있는지 먼저 본다.
pub fn check_writable(dir: &Path) -> Result<()> {
    let mut locked = vec![];
    for name in all_file_names() {
        let file = dir.join(name);
        match std::fs::OpenOptions::new().read(true).write(true).open(&file) {
            Ok(_) => {}
            Err(e) => {
                let code = crate::error::io_code(&e);
                if code == "ENOENT" {
                    continue;
                }
                #[cfg(windows)]
                let is_lock = matches!(code, "EBUSY" | "EACCES") || matches!(e.raw_os_error(), Some(32) | Some(33) | Some(5));
                #[cfg(not(windows))]
                let is_lock = matches!(code, "EBUSY" | "EACCES") || e.raw_os_error() == Some(1);
                if is_lock {
                    locked.push(name.to_string());
                    continue;
                }
                return Err(e.into());
            }
        }
    }
    if !locked.is_empty() {
        return Err(fse(
            "FILE_LOCKED",
            format!("{} 을(를) 다른 프로그램(엑셀)이 열어 두고 있습니다. 엑셀을 닫고 다시 눌러 주세요.", locked.join(", ")),
            Some(json!({ "files": locked })),
        ));
    }
    Ok(())
}

/// 통합문서의 모든 시트. 없거나 비어 있으면 None.
pub fn read_workbook(dir: &Path) -> Result<Option<Sheets>> {
    let file = dir.join(FILE_XLSX);
    let buf = match std::fs::read(&file) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if buf.is_empty() {
        return Ok(None);
    }
    xlsx::xlsx_parse(&buf).map(Some).map_err(|m| fse("FILE_UNREADABLE", format!("{} 을 읽지 못해 덮어쓰지 않았습니다(백업이 사라지지 않도록 멈췄습니다): {}", FILE_XLSX, m), None))
}

/// B-6
pub fn workbook_problem(sheets: Option<&Sheets>) -> Option<(String, String)> {
    let s = sheets?;
    if s.is_empty() {
        return Some(("SHEET_MISSING".into(), format!("{} 에 시트가 하나도 없습니다 — 다른 프로그램이 만든 파일이거나 손상됐을 수 있어 덮어쓰지 않았습니다. 확인 뒤 [원본에서 다시 만들기]를 눌러 주세요.", FILE_XLSX)));
    }
    if !xlsx::sheet_has(s, xlsx::SH_CLS) {
        return Some(("SHEET_MISSING".into(), format!("{} 에 [{}] 시트가 없습니다 — 시트 이름을 바꾸셨거나 다른 파일입니다. 확인 뒤 [원본에서 다시 만들기]를 눌러 주세요.", FILE_XLSX, xlsx::SH_CLS)));
    }
    None
}

fn header_col(sheets: &Sheets, name: &str) -> Option<usize> {
    let rows = sheet_get(sheets, name)?;
    let head = rows.first()?.as_array()?;
    head.iter().position(|h| sv(h).trim() == "회원번호")
}
pub fn remap_tmp_keys(sheets: Option<&Sheets>, a: &Adapter) -> Result<Option<Sheets>> {
    let Some(sheets) = sheets else { return Ok(None) };
    let mut keys: Vec<String> = vec![];
    for name in [xlsx::SH_MEM, xlsx::SH_ATT] {
        let Some(i) = header_col(sheets, name) else { continue };
        for r in sheet_get(sheets, name).unwrap().iter().skip(1) {
            let v = sv(r.get(i).unwrap_or(&Value::Null)).trim().to_string();
            if v.starts_with("tmp-") && !keys.contains(&v) {
                keys.push(v);
            }
        }
    }
    if keys.is_empty() {
        return Ok(Some(sheets.clone()));
    }
    let map = a.resolve_tmp_keys(&keys)?;
    if map.is_empty() {
        return Ok(Some(sheets.clone()));
    }
    let mut out = sheets.clone();
    for name in [xlsx::SH_MEM, xlsx::SH_ATT] {
        let Some(i) = header_col(sheets, name) else { continue };
        if let Some((_, rows)) = out.iter_mut().find(|(n, _)| n == name) {
            for (n, r) in rows.iter_mut().enumerate() {
                if n == 0 {
                    continue;
                }
                let Value::Array(cells) = r else { continue };
                let v = sv(cells.get(i).unwrap_or(&Value::Null)).trim().to_string();
                if let Some(to) = map.get(&v) {
                    if cells.len() <= i {
                        cells.resize(i + 1, Value::Null);
                    }
                    cells[i] = json!(to);
                }
            }
        }
    }
    Ok(Some(out))
}

fn arr_mut<'a>(p: &'a mut Value, k: &str) -> &'a mut Vec<Value> {
    if !p[k].is_array() {
        p[k] = json!([]);
    }
    p[k].as_array_mut().unwrap()
}
fn arr<'a>(p: &'a Value, k: &str) -> &'a [Value] {
    p.get(k).and_then(|v| v.as_array()).map(|a| a.as_slice()).unwrap_or(&[])
}
fn trimmed(v: &Value) -> String {
    sv(v).trim().to_string()
}

pub fn make_plan(a: &Adapter, scope: &str, sheets: Option<&Sheets>) -> Result<Value> {
    let scope_v = json!(scope);
    let view = build_view(a, &scope_v)?;
    let remapped = remap_tmp_keys(sheets, a)?;
    let mut plan = xlsx::fs_plan_from_workbook(remapped.as_ref(), &view.classes);
    if sheets.is_some() && !arr(&plan, "clsNew").is_empty() {
        let mut ended: HashSet<String> = HashSet::new();
        for n in arr(&plan, "clsNew") {
            let id = sv(&n["id"]);
            if !id.is_empty() && a.class_status(&id)?.as_deref() == Some("ended") {
                ended.insert(id);
            }
        }
        let news: Vec<Value> = arr(&plan, "clsNew").to_vec();
        let mut keep = vec![];
        for n in news {
            let id = sv(&n["id"]);
            if id.is_empty() || !ended.contains(&id) {
                keep.push(n);
                continue;
            }
            arr_mut(&mut plan, "bad").push(json!(format!("[{}] {}행 \"{}\" — 종료된 수업입니다(수업ID {}). 다시 만들지 않았습니다(다음 파일에서는 빠집니다).", xlsx::SH_CLS, n["_row"], sv(&n["name"]), id)));
        }
        plan["clsNew"] = Value::Array(keep);
    }
    plan["sheets"] = sheets.map(sheets_to_value).unwrap_or(Value::Null);
    plan["planId"] = json!(format!("excel-plan-{}", uuid::Uuid::new_v4()));
    plan["view"] = Value::Array(view.classes.clone());
    plan["scope"] = scope_v;
    plan["webChanged"] = json!([]);
    plan["snapshotMissing"] = json!(false);
    if sheets.is_none() {
        return Ok(plan);
    }
    let snap: Option<Value> = a.store.get_meta(META_SNAPSHOT)?.and_then(|raw| serde_json::from_str(&raw).ok());
    let stale = a.store.get_meta(META_SNAPSHOT_STALE)?.filter(|s| !s.is_empty());
    let cells = snap.as_ref().and_then(|s| s.get("cells")).filter(|c| js::truthy(c)).cloned();
    match (cells, &stale) {
        (Some(cells), None) => {
            let at = snap.as_ref().and_then(|s| s.get("at")).filter(|v| js::truthy(v)).map(sv).unwrap_or_default();
            let cells = cells.as_object().cloned().unwrap_or_default();
            split_web_changed(&mut plan, &cells, &at);
        }
        _ => {
            plan["snapshotMissing"] = json!(true);
            plan["snapshotStale"] = json!(stale.is_some());
        }
    }
    split_member_no_suspects(&mut plan);
    Ok(plan)
}

fn push_wc(plan: &mut Value, at: &str, o: Value) {
    let mut m = Map::new();
    m.insert("snapshotAt".into(), json!(at));
    if let Value::Object(x) = o {
        for (k, v) in x {
            m.insert(k, v);
        }
    }
    arr_mut(plan, "webChanged").push(Value::Object(m));
}

/// C3 — 파일 생성 뒤 원본에서 바뀐 칸을 webChanged 로 옮긴다.
pub fn split_web_changed(plan: &mut Value, cells: &Map<String, Value>, at: &str) {
    let view: Vec<Value> = arr(plan, "view").to_vec();
    let by_id: HashMap<String, &Value> = view.iter().map(|c| (sv(&c["id"]), c)).collect();
    let has = |k: &str| cells.contains_key(k);
    let cell = |k: &str| cells.get(k).cloned().unwrap_or(Value::Null);
    let cell_s = |k: &str| sv(&cell(k));

    let upd: Vec<Value> = arr(plan, "clsUpd").to_vec();
    let mut keep_upd = vec![];
    for mut u in upd {
        let id = sv(&u["id"]);
        let Some(old) = by_id.get(&id).copied() else {
            keep_upd.push(u);
            continue;
        };
        let mut keep = false;
        let mut diffs: Vec<Value> = vec![];
        for f in CLS_FIELDS {
            if trimmed(&old[f]) == trimmed(&u["rec"][f]) {
                continue;
            }
            let k = format!("cls|{}|{}", id, f);
            if has(&k) && cell(&k) != json!(trimmed(&old[f])) {
                push_wc(
                    plan,
                    at,
                    json!({ "key": k, "kind": "clsUpd", "classId": id, "className": old["name"], "field": f, "label": format!("{} — {}", sv(&old["name"]), cls_label(f)),
                        "fileValue": trimmed(&u["rec"][f]), "storeValue": trimmed(&old[f]), "snapshotValue": cell(&k), "item": { "op": "upsertClassField", "id": id, "field": f, "value": u["rec"][f] } }),
                );
                u["rec"][f] = old[f].clone();
            } else {
                keep = true;
                let dash = |s: String| if s.is_empty() { "—".to_string() } else { s };
                diffs.push(json!(format!("{} “{}” → “{}”", cls_label(f), dash(trimmed(&old[f])), dash(trimmed(&u["rec"][f])))));
            }
        }
        u["diffs"] = Value::Array(diffs);
        if keep {
            keep_upd.push(u);
        }
    }
    plan["clsUpd"] = Value::Array(keep_upd);

    let dels: Vec<Value> = arr(plan, "clsDel").to_vec();
    let mut keep = vec![];
    for d in dels {
        let id = sv(&d["id"]);
        if has(&format!("clsx|{}", id)) {
            keep.push(d);
            continue;
        }
        push_wc(plan, at, json!({ "key": format!("clsx|{}", id), "kind": "clsDel", "classId": id, "className": d["name"], "label": format!("{} — 파일을 만든 뒤 생긴 수업", sv(&d["name"])), "fileValue": "(없음)", "storeValue": "(있음)", "snapshotValue": "(없음)", "item": null }));
    }
    plan["clsDel"] = Value::Array(keep);

    let adds: Vec<Value> = arr(plan, "memAdd").to_vec();
    let mut keep = vec![];
    for m in adds {
        let no = sv(&m["memberNo"]);
        if no.is_empty() {
            keep.push(m);
            continue;
        }
        let k = format!("roster|{}|{}", sv(&m["classId"]), no);
        if !has(&k) {
            keep.push(m);
            continue;
        }
        push_wc(
            plan,
            at,
            json!({ "key": k, "kind": "memAdd", "classId": m["classId"], "className": m["className"], "memberNo": no, "label": format!("{} — {} ({}) 파일을 만든 뒤 명단에서 빠짐", sv(&m["className"]), sv(&m["name"]), no),
                "fileValue": "명단에 있음", "storeValue": "명단에 없음", "snapshotValue": "명단에 있음", "item": { "op": "addEnrollment", "classId": m["classId"], "memberNo": no, "name": m["name"] } }),
        );
    }
    plan["memAdd"] = Value::Array(keep);

    let mdel: Vec<Value> = arr(plan, "memDel").to_vec();
    let mut keep = vec![];
    for m in mdel {
        let (cid, no) = (sv(&m["classId"]), sv(&m["memberNo"]));
        let k = format!("roster|{}|{}", cid, no);
        if has(&k) || !has(&format!("clsx|{}", cid)) {
            keep.push(m);
            continue;
        }
        push_wc(
            plan,
            at,
            json!({ "key": k, "kind": "memDel", "classId": cid, "className": m["className"], "memberNo": no, "label": format!("{} — {} ({}) 파일을 만든 뒤 명단에 추가됨", sv(&m["className"]), sv(&m["name"]), no),
                "fileValue": "명단에 없음", "storeValue": "명단에 있음", "snapshotValue": "명단에 없음", "item": { "op": "setEnrollmentStatus", "classId": cid, "memberNo": no, "status": "inactive" } }),
        );
    }
    plan["memDel"] = Value::Array(keep);

    let ren: Vec<Value> = arr(plan, "memRen").to_vec();
    let mut keep = vec![];
    for m in ren {
        let (cid, no) = (sv(&m["classId"]), sv(&m["memberNo"]));
        let k = format!("mem|{}|{}", cid, no);
        if !has(&k) || cell(&k) == json!(trimmed(&m["from"])) {
            keep.push(m);
            continue;
        }
        push_wc(
            plan,
            at,
            json!({ "key": k, "kind": "memRen", "classId": cid, "className": m["className"], "memberNo": no, "label": format!("{} — 이름 ({})", sv(&m["className"]), no),
                "fileValue": m["to"], "storeValue": m["from"], "snapshotValue": cell(&k), "item": { "op": "renameMember", "memberNo": no, "name": m["to"] } }),
        );
    }
    plan["memRen"] = Value::Array(keep);

    let atts: Vec<Value> = arr(plan, "att").to_vec();
    let mut keep = vec![];
    for a in atts {
        let cid = sv(&a["classId"]);
        let round = a["round"].as_i64().unwrap_or(0);
        let iso = by_id.get(&cid).and_then(|c| c["_iso"].get((round - 1).max(0) as usize).filter(|_| round >= 1)).map(sv).filter(|s| !s.is_empty());
        let Some(iso) = iso else {
            keep.push(a);
            continue;
        };
        let k = format!("att|{}|{}|{}", cid, sv(&a["memberNo"]), iso);
        if !has(&k) || cell(&k) == json!(trimmed(&a["from"])) {
            keep.push(a);
            continue;
        }
        let from_s = sv(&a["from"]);
        let snap_s = cell_s(&k);
        push_wc(
            plan,
            at,
            json!({ "key": k, "kind": "att", "classId": cid, "className": a["className"], "memberNo": a["memberNo"], "date": iso, "label": format!("{} {} — {}", sv(&a["className"]), sv(&a["date"]), sv(&a["name"])),
                "fileValue": a["to"], "storeValue": if from_s.is_empty() { json!("미체크") } else { a["from"].clone() }, "snapshotValue": if snap_s.is_empty() { json!("미체크") } else { cell(&k) },
                "item": { "op": "setAttendance", "classId": cid, "memberNo": a["memberNo"], "sessionDate": iso, "status": a["to"] } }),
        );
    }
    plan["att"] = Value::Array(keep);
}

/// B-4 — 회원번호 앞자리 0 탈락 의심.
pub fn split_member_no_suspects(plan: &mut Value) {
    let dels: Vec<Value> = arr(plan, "memDel").to_vec();
    let mut by: Vec<(String, usize)> = vec![];
    for (i, d) in dels.iter().enumerate() {
        let k = format!("{}|{}", sv(&d["classId"]), trimmed(&d["name"]));
        if let Some(x) = by.iter_mut().find(|(kk, _)| *kk == k) {
            x.1 = i;
        } else {
            by.push((k, i));
        }
    }
    let adds: Vec<Value> = arr(plan, "memAdd").to_vec();
    let mut keep_add = vec![];
    let mut used: HashSet<usize> = HashSet::new();
    for a in adds {
        let di = if js::truthy(&a["memberNo"]) { by.iter().find(|(k, _)| *k == format!("{}|{}", sv(&a["classId"]), trimmed(&a["name"]))).map(|x| x.1) } else { None };
        let Some(di) = di.filter(|i| !used.contains(i)) else {
            keep_add.push(a);
            continue;
        };
        used.insert(di);
        let d = &dels[di];
        let (cid, old_no, new_no) = (sv(&a["classId"]), sv(&d["memberNo"]), sv(&a["memberNo"]));
        arr_mut(plan, "webChanged").push(json!({
            "key": format!("memno|{}|{}|{}", cid, old_no, new_no), "kind": "memberNoFix", "classId": cid, "className": a["className"], "memberNo": old_no,
            "label": format!("{} — {}: 회원번호 “{}” → “{}” (번호 정정 의심 — 엑셀이 앞자리 0 을 지웠을 수 있습니다)", sv(&a["className"]), sv(&a["name"]), old_no, new_no),
            "fileValue": new_no, "storeValue": old_no, "snapshotValue": old_no,
            "item": { "op": "memberNoFix", "classId": cid, "oldNo": old_no, "newNo": new_no, "name": a["name"] }
        }));
    }
    plan["memAdd"] = Value::Array(keep_add);
    plan["memDel"] = Value::Array(dels.into_iter().enumerate().filter(|(i, _)| !used.contains(i)).map(|x| x.1).collect());
}

pub fn plan_summary(plan: &Value) -> Value {
    if plan.is_null() {
        return Value::Null;
    }
    let n = |k: &str| arr(plan, k).len();
    json!({
        "planId": plan["planId"], "adds": n("clsNew") + n("memAdd"), "changes": n("clsUpd") + n("memRen") + n("att"), "deletes": n("clsDel"),
        "rosterDrops": n("memDel"), "webChanged": n("webChanged"), "bad": n("bad"), "snapshotMissing": js::truthy(&plan["snapshotMissing"]), "openInPc": true,
    })
}
pub fn plan_is_empty(plan: &Value) -> bool {
    xlsx::fs_plan_total(plan) == 0 && arr(plan, "clsDel").is_empty() && arr(plan, "webChanged").is_empty()
}

fn pick_rec(r: &Value) -> Value {
    let or_e = |k: &str| if js::truthy(js::get(r, k)) { r[k].clone() } else { json!("") };
    json!({ "name": js::get(r, "name"), "day": js::get(r, "day"), "time": js::get(r, "time"), "place": or_e("place"), "tch": or_e("tch"), "mgr": or_e("mgr"), "cap": js::get(r, "cap") })
}

/// 계획 → 저장소 op 목록.
pub fn ops_from_plan(plan: &Value, delete_ids: &[String], choices: &Map<String, Value>) -> Result<Vec<Value>> {
    let del_set: HashSet<String> = arr(plan, "clsDel").iter().map(|d| sv(&d["id"])).collect();
    for id in delete_ids {
        if !del_set.contains(id) {
            return Err(fse("DELETE_NOT_IN_PLAN", format!("삭제 요청 수업 {} 은 계획의 삭제 후보가 아닙니다 — 반영하지 않았습니다", id), Some(json!({ "id": id }))));
        }
    }
    let view = arr(plan, "view");
    let by_id: HashMap<String, &Value> = view.iter().map(|c| (sv(&c["id"]), c)).collect();
    let mut ops: Vec<Value> = vec![];
    for u in arr(plan, "clsUpd") {
        ops.push(json!({ "op": "upsertClass", "id": u["id"], "rec": pick_rec(&u["rec"]) }));
    }
    let mut new_row: Vec<usize> = vec![];
    for n in arr(plan, "clsNew") {
        new_row.push(ops.len());
        ops.push(json!({ "op": "upsertClass", "id": "", "rec": pick_rec(n) }));
    }
    for id in delete_ids {
        ops.push(json!({ "op": "endClass", "id": id }));
    }
    for (i, n) in arr(plan, "clsNew").iter().enumerate() {
        for m in arr(n, "_members") {
            ops.push(json!({ "op": "addEnrollment", "classId": "", "classRow": new_row[i], "memberNo": if js::truthy(&m["memberNo"]) { m["memberNo"].clone() } else { json!("") }, "name": m["name"] }));
        }
    }
    for m in arr(plan, "memAdd") {
        ops.push(json!({ "op": "addEnrollment", "classId": m["classId"], "memberNo": if js::truthy(&m["memberNo"]) { m["memberNo"].clone() } else { json!("") }, "name": m["name"] }));
    }
    for m in arr(plan, "memRen") {
        ops.push(json!({ "op": "renameMember", "memberNo": m["memberNo"], "name": m["to"] }));
    }
    for m in arr(plan, "memDel") {
        ops.push(json!({ "op": "setEnrollmentStatus", "classId": m["classId"], "memberNo": m["memberNo"], "status": "inactive" }));
    }
    for a in arr(plan, "att") {
        let round = a["round"].as_i64().unwrap_or(0);
        let iso = by_id.get(&sv(&a["classId"])).and_then(|c| if round >= 1 { c["_iso"].get((round - 1) as usize) } else { None }).map(sv).filter(|s| !s.is_empty());
        let Some(iso) = iso else { continue };
        ops.push(json!({ "op": "setAttendance", "classId": a["classId"], "memberNo": a["memberNo"], "sessionDate": iso, "status": a["to"] }));
    }
    let mut field_ops: HashMap<String, usize> = HashMap::new();
    for wc in arr(plan, "webChanged") {
        let key = sv(&wc["key"]);
        if choices.get(&key).and_then(|v| v.as_str()) != Some("file") || !js::truthy(&wc["item"]) {
            continue;
        }
        let item = &wc["item"];
        match item["op"].as_str() {
            Some("upsertClassField") => {
                let id = sv(&item["id"]);
                let Some(c) = by_id.get(&id) else { continue };
                let idx = match field_ops.get(&id) {
                    Some(i) => *i,
                    None => {
                        ops.push(json!({ "op": "upsertClass", "id": id, "rec": pick_rec(c) }));
                        field_ops.insert(id.clone(), ops.len() - 1);
                        ops.len() - 1
                    }
                };
                ops[idx]["rec"][sv(&item["field"])] = item["value"].clone();
            }
            Some("memberNoFix") => {
                ops.push(json!({ "op": "addEnrollment", "classId": item["classId"], "memberNo": item["newNo"], "name": item["name"] }));
                ops.push(json!({ "op": "setEnrollmentStatus", "classId": item["classId"], "memberNo": item["oldNo"], "status": "inactive" }));
            }
            _ => ops.push(item.clone()),
        }
        let field = if js::truthy(&wc["field"]) { wc["field"].clone() } else { wc["kind"].clone() };
        ops.push(json!({ "op": "recordConflict", "key": key, "field": field, "pcValue": js::to_js_string(&wc["fileValue"]), "webValue": js::to_js_string(&wc["storeValue"]), "chosen": "file" }));
    }
    Ok(ops)
}

/// ④ 반영 → ⑤ 재생성.
#[allow(clippy::too_many_arguments)]
pub fn apply_plan_with(st: &mut PcStore, dir: &Path, plan: &Value, delete_ids: &[String], choices: &Map<String, Value>, accept_file_as_truth: bool, now: DateTime<Utc>, o: &Opts) -> Result<Value> {
    if plan.is_null() {
        return Err(fse("NO_PLAN", "반영할 계획이 없습니다", None));
    }
    if js::truthy(&plan["snapshotMissing"]) && !accept_file_as_truth {
        return Err(fse(
            "SNAPSHOT_MISSING",
            "이 파일을 만들 때의 기록(스냅숏)이 없어 웹에서 바뀐 칸을 가려낼 수 없습니다. 파일 내용을 그대로 믿고 반영하려면 '파일을 기준으로' 를 확인해 주세요.",
            Some(json!({ "planId": plan["planId"] })),
        ));
    }
    let ops = ops_from_plan(plan, delete_ids, choices)?;
    check_writable(dir)?;
    let at = js::iso(now);
    let plan_id = sv(&plan["planId"]);
    let mut applied = (false, json!({ "created": { "classes": [], "members": [] }, "outbox": 0 }));
    if !ops.is_empty() {
        if let Some(m) = faults().apply_fail {
            return Err(PcError::new("", m));
        }
        let mut a = Adapter::new(st, o.today.clone());
        applied = a.apply_plan_ops(&plan_id, &ops, &o.actor, &at)?;
    }
    st.set_meta(META_LAST_APPLY, Some(&at))?;
    st.set_meta(META_LAST_PLAN, Some(&plan_id))?;
    let result = &applied.1;
    let mut counts = Map::new();
    counts.insert("반영".into(), json!(xlsx::fs_plan_total(plan)));
    counts.insert("수업종료".into(), json!(delete_ids.len()));
    counts.insert("파일값선택".into(), json!(choices.values().filter(|v| v.as_str() == Some("file")).count()));
    counts.insert("outbox".into(), if result.is_null() { json!(0) } else { result["outbox"].clone() });
    let mut base = Map::new();
    base.insert("applied".into(), json!(true));
    base.insert("replayed".into(), json!(applied.0));
    base.insert("counts".into(), Value::Object(counts));
    base.insert("created".into(), if result.is_null() { Value::Null } else { result["created"].clone() });
    base.insert("bad".into(), plan["bad"].clone());
    base.insert("planId".into(), plan["planId"].clone());
    let scope = sv(&plan["scope"]);
    let prev = sheets_from_value(&plan["sheets"]);
    let mut out = Map::new();
    match regenerate_with(st, dir, if scope.is_empty() { "term" } else { &scope }, Some(prev), now, o) {
        Ok(files) => {
            out.insert("ok".into(), json!(true));
            out.extend(base);
            out.insert("files".into(), files);
        }
        Err(e) => {
            out.insert("ok".into(), json!(false));
            out.extend(base);
            out.insert("regenerateError".into(), json!({ "code": if e.code.is_empty() { "REGENERATE_FAILED".to_string() } else { e.code.clone() }, "message": e.message }));
        }
    }
    Ok(Value::Object(out))
}

/// ⑤ 원본에서 파일 재생성. prev: None = 파일에서 읽는다, Some(None) = 이전 내용 없음.
pub fn regenerate_with(st: &mut PcStore, dir: &Path, scope: &str, prev: Option<Option<Sheets>>, now: DateTime<Utc>, o: &Opts) -> Result<Value> {
    let old = match prev {
        Some(p) => p,
        None => read_workbook(dir)?,
    };
    std::fs::create_dir_all(dir)?;
    check_writable(dir)?;
    let a = Adapter::new(st, o.today.clone());
    let view = build_view(&a, &json!(scope))?;
    let current = xlsx::fs_current_sheets(&view.classes);
    let (sheets, backup_name) = xlsx::fs_workbook_sheets(current, old.as_ref(), now);
    if let Some(m) = faults().blob_fail {
        return Err(PcError::new("", m));
    }
    let blob = xlsx::xlsx_blob(&sheets, now);
    let kst = js::iso(now + chrono::Duration::hours(9));
    let stamp = format!("{} KST", kst[..16].replace('T', " "));
    let scope_label = if scope == "all" {
        "전체 기간".to_string()
    } else {
        format!("현재 학기({}~{})", view.from.clone().unwrap_or_else(|| "?".into()), view.to.clone().unwrap_or_else(|| "?".into()))
    };
    let texts = xlsx::fs_build_files(&view.classes, &xlsx::ReadmeOpts { institution: o.institution.clone(), stamp, scope_label, pc_original: true });
    let mut outputs: Vec<(String, Vec<u8>)> = vec![(FILE_XLSX.into(), blob)];
    outputs.extend(texts);

    let tmp_tag = format!(".tmp-{}-{}", std::process::id(), now_ms());
    let mut tmps: Vec<PathBuf> = vec![];
    st.set_meta(META_SNAPSHOT_STALE, Some("1"))?;
    let fail_at = faults().write_fail_at;
    let r = (|| -> std::result::Result<(), PcError> {
        for (i, (name, data)) in outputs.iter().enumerate() {
            if let Some((n, code)) = &fail_at {
                if i + 1 == *n {
                    return Err(PcError::new(code.clone(), code.clone()));
                }
            }
            let tmp = dir.join(format!("{}{}", name, tmp_tag));
            std::fs::write(&tmp, data)?;
            tmps.push(tmp);
        }
        for (name, _) in &outputs {
            std::fs::rename(dir.join(format!("{}{}", name, tmp_tag)), dir.join(name))?;
        }
        tmps.clear();
        Ok(())
    })();
    for t in &tmps {
        let _ = std::fs::remove_file(t);
    }
    if let Err(e) = r {
        st.set_meta(META_SNAPSHOT, None)?;
        let ok = !e.code.is_empty() && e.code.chars().all(|c| c.is_ascii_uppercase() || c == '_');
        let code = if ok { format!("FILE_WRITE_{}", e.code) } else { "FILE_WRITE_FAILED".into() };
        return Err(PcError { code, ..e });
    }
    let snap = json!({ "at": js::iso(now), "scope": scope, "cells": snapshot_of(&view.classes) });
    st.set_meta(META_SNAPSHOT, Some(&js::stringify(&snap)))?;
    st.set_meta(META_SNAPSHOT_STALE, None)?;
    st.set_meta(META_LAST_SYNC, Some(&js::iso(now)))?;
    let rows: usize = view.classes.iter().map(|c| arr(c, "rows").len()).sum();
    let att: usize = view.classes.iter().map(|c| arr(c, "rows").len() * arr(c, "_iso").len()).sum();
    let mut counts = Map::new();
    counts.insert("수업".into(), json!(view.classes.len()));
    counts.insert("참여자".into(), json!(rows));
    counts.insert("출결".into(), json!(att));
    Ok(json!({ "backupName": backup_name, "counts": counts, "scopeRange": view.scope_range(), "files": outputs.iter().map(|o| o.0.clone()).collect::<Vec<_>>() }))
}
fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

/// 한 버튼(applyInbox 제외).
pub fn folder_sync_with(st: &mut PcStore, dir: &Path, scope: &str, now: DateTime<Utc>, o: &Opts) -> Result<Value> {
    let r = (|| -> Result<Value> {
        let sheets = read_workbook(dir)?;
        if let Some((code, message)) = workbook_problem(sheets.as_ref()) {
            return Ok(json!({ "ok": false, "code": code, "message": message }));
        }
        let plan = {
            let a = Adapter::new(st, o.today.clone());
            make_plan(&a, scope, sheets.as_ref())?
        };
        if plan_is_empty(&plan) {
            let regenerated = regenerate_with(st, dir, scope, Some(sheets.clone()), now, o)?;
            return Ok(json!({ "ok": true, "plan": null, "firstSync": sheets.is_none(), "bad": plan["bad"], "regenerated": regenerated }));
        }
        let summary = plan_summary(&plan);
        Ok(json!({ "ok": true, "plan": plan, "summary": summary }))
    })();
    match r {
        Err(e) if FOLDER_SYNC_CODES.contains(&e.code.as_str()) => {
            let mut m = Map::new();
            m.insert("ok".into(), json!(false));
            m.insert("code".into(), json!(e.code));
            m.insert("message".into(), json!(e.message));
            if !e.detail.is_null() {
                m.insert("detail".into(), e.detail);
            }
            Ok(Value::Object(m))
        }
        other => other,
    }
}
