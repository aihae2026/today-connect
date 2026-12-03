//! tc-web — 오늘의연결 브라우저 화면의 Rust(WASM) 판.
//!
//! 경계는 **JSON 한 가지**다: `call(이름, 인자 JSON 배열)` → `{"v": 결과}` 또는 `{"e": "오류 문구"}`.
//! 바이트가 오가는 몇 가지만 `call_bytes_in`/`call_bytes_out` 을 쓴다.
//! 왜 JSON 인가 — JS 문자열의 짝 없는 서로게이트·숫자 표기(1e+21)·배열 구멍(null)을 JS 와 같게 다루려면
//! 한 군데(js.rs)에서만 변환하는 편이 틀릴 곳이 적다. 래퍼(deploy/wasm/tc-web.js 의 머리말)가 JSON.stringify/parse 를 맡는다.
pub mod js;
pub mod page;
pub mod pf;
pub mod page2;
pub mod sync;
pub mod xlsx;

use serde_json::{json, Value};
use wasm_bindgen::prelude::*;
use xlsx::*;

type R = Result<Value, String>;

fn s(v: &Value) -> String {
    sv(v)
}
fn a(v: &Value) -> &[Value] {
    v.as_array().map(|x| x.as_slice()).unwrap_or(&[])
}
fn strs(v: &Value) -> Vec<String> {
    a(v).iter().map(sv).collect()
}
fn sheets_of_pairs(v: &Value) -> Option<Sheets> {
    v.as_array().map(|arr| arr.iter().filter_map(|p| Some((sv(p.get(0)?), p.get(1).and_then(|r| r.as_array()).cloned().unwrap_or_default()))).collect())
}
fn sheets_of_objs(v: &Value) -> Sheets {
    a(v).iter().map(|o| (sv(js::get(o, "name")), js::get(o, "rows").as_array().cloned().unwrap_or_default())).collect()
}
fn objs_of_sheets(s: &Sheets) -> Value {
    Value::Array(s.iter().map(|(n, r)| json!({ "name": n, "rows": r })).collect())
}
fn cal_or_empty(v: &Value) -> Value {
    if js::truthy(v) {
        v.clone()
    } else {
        empty_cal()
    }
}
fn count_or(v: &Value, d: usize) -> usize {
    v.as_f64().map(|f| if f > 0.0 { f as usize } else { 0 }).unwrap_or(d)
}
fn str_or_false(v: &Value) -> Option<&str> {
    v.as_str()
}

fn dispatch(name: &str, args: &Value) -> R {
    let g = |i: usize| args.get(i).unwrap_or(&Value::Null);
    if let Some(r) = pf::dispatch(name, args) {
        return r;
    }
    if let Some(r) = page2::dispatch(name, args) {
        return r;
    }
    if let Some(r) = page::dispatch(name, args) {
        return r;
    }
    if let Some(r) = sync::dispatch(name, args) {
        return r;
    }
    Ok(match name {
        /* ── tc-xlsx ── */
        "csvCell" => json!(csv_cell(g(0))),
        "toCsv" => json!(to_csv_v(g(0), a(g(1)))),
        "csvUnguard" => json!(csv_unguard(&s(g(0)))),
        "xesc" => json!(xesc(&s(g(0)))),
        "colName" => json!(col_name(g(0).as_f64().unwrap_or(0.0) as usize)),
        "colIndex" => js::num(col_index_js(&s(g(0)))),
        "safeSheetName" => {
            let mut used: std::collections::HashSet<String> = strs(g(1)).into_iter().collect();
            let n = if js::truthy(g(0)) { s(g(0)) } else { "시트".into() };
            json!(safe_sheet_name(&n, &mut used))
        }
        "sheetXml" => json!(sheet_xml(a(g(0)))),
        "miniXml" => mini_xml(&s(g(0))).map(|d| xel_json(&d))?,
        "sheetObjs" => {
            let hs = strs(g(1));
            let hr: Vec<&str> = hs.iter().map(|x| x.as_str()).collect();
            let rows = g(0).as_array();
            Value::Array(sheet_objs(rows, &hr).into_iter().map(Value::Object).collect())
        }
        "fsRows" => {
            let t = fs_rows(a(g(0)));
            json!({ "classes": t.classes, "members": t.members, "att": t.att })
        }
        "fsReadme" => json!(fs_readme(&ReadmeOpts::from(g(0), g(1).as_f64().unwrap_or(0.0)))),
        "fsBuildFiles" => json!(fs_build_files(a(g(0)), &ReadmeOpts::from(g(1), g(2).as_f64().unwrap_or(0.0)))),
        "fsCurrentSheets" => objs_of_sheets(&fs_current_sheets(a(g(0)))),
        "fsBackupName" => json!(fs_backup_name(Lt::from(g(0)))),
        "fsBackupNameUnique" => json!(fs_backup_name_unique(Lt::from(g(0)), &strs(g(1)).into_iter().collect())),
        "fsBackupSheet" => {
            let prev = sheets_of_pairs(g(0)).unwrap_or_default();
            let nm = if js::truthy(g(2)) { s(g(2)) } else { fs_backup_name(Lt::from(g(3))) };
            let (n, rows) = fs_backup_sheet(&prev, &s(g(1)), &nm);
            json!({ "name": n, "rows": rows })
        }
        "fsWorkbookSheets" => {
            let old = sheets_of_pairs(g(1));
            let (sh, bn) = fs_workbook_sheets(sheets_of_objs(g(0)), old.as_ref(), Lt::from(g(2)), &s(g(3)));
            json!({ "sheets": objs_of_sheets(&sh), "backupName": bn })
        }
        "fsNum" => json!(fs_num(g(0))),
        "fsTimeFromSheet" => match fs_time_from_sheet(g(0)) {
            Some(t) => json!({ "time": t }),
            None => Value::Null,
        },
        "fsTimeStart" => json!(fs_time_start(&s(g(0)))),
        "fsSame" => json!(fs_same(g(0), g(1))),
        "fsAttDateKey" => match fs_att_date_key(g(0)) {
            Some((iso, md)) => json!({ "iso": iso, "md": md }),
            None => Value::Null,
        },
        "fsPlanTotal" => json!(fs_plan_total(g(0))),
        "fsPlanFromWorkbook" => fs_plan_from_workbook(sheets_of_pairs(g(0)).as_ref(), a(g(1))),
        "validScheduleDate" => json!(str_or_false(g(0)).map(valid_schedule_date).unwrap_or(false)),
        "scheduledOn" => json!(str_or_false(g(1)).map(|d| scheduled_on(g(0), d)).unwrap_or(false)),
        "termAllows" => json!(term_allows(g(0), &s(g(1)), &cal_or_empty(g(2)))),
        "scheduledOnInTerm" => json!(str_or_false(g(1)).map(|d| scheduled_on_in_term(g(0), d, &cal_or_empty(g(2)))).unwrap_or(false)),
        "recentScheduleDates" => json!(recent_schedule_dates(g(0), &s(g(1)), count_or(g(2), SHEET_COLS), &cal_or_empty(g(3)))),
        "scheduleDatesBetween" => json!(schedule_dates_between(g(0), &s(g(1)), &s(g(2)), &cal_or_empty(g(3)))),
        "todayKstISO" => json!(today_kst_iso(g(0).as_f64().unwrap_or(0.0))),
        "classDatesISO" => {
            let cls = if g(0).is_object() { g(0).clone() } else { json!({ "day": g(0), "recurrence": "weekly" }) };
            json!(class_dates_iso(&cls, &s(g(1)), &cal_or_empty(g(2)), count_or(g(3), SHEET_COLS)))
        }
        "normalizeTermCalendar" => normalize_term_calendar(if g(0).is_object() { g(0) } else { &Value::Null }),
        _ => return Err(format!("tc-web: 모르는 함수 {}", name)),
    })
}
fn xel_json(e: &XEl) -> Value {
    json!({
        "t": e.tag,
        "a": e.attrs.iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>(),
        "c": e.children.iter().map(|c| match c { XNode::Text(t) => json!(t), XNode::El(x) => xel_json(x) }).collect::<Vec<_>>(),
    })
}
fn wrap(r: R) -> String {
    match r {
        Ok(v) => js::stringify(&json!({ "v": v })),
        Err(e) => js::stringify(&json!({ "e": e })),
    }
}

/// 일반 호출 — args 는 JSON 배열 텍스트. 돌려주는 값도 JSON 텍스트({"v"} 또는 {"e"}).
#[wasm_bindgen]
pub fn call(name: &str, args: &str) -> String {
    let args = js::parse(args);
    wrap(dispatch(name, &args))
}

/// 바이트를 받는 호출(crc32·zipRead·zipText·xlsxParse·sha256).
#[wasm_bindgen]
pub fn call_bytes_in(name: &str, args: &str, bytes: &[u8]) -> String {
    let args = js::parse(args);
    let g = |i: usize| args.get(i).unwrap_or(&Value::Null);
    let r: R = match name {
        "crc32" => Ok(json!(crc32(bytes))),
        "zipRead" => zip_read(bytes).map(|v| Value::Array(v.into_iter().map(|(n, m, st, en)| json!([n, m, st, en])).collect())),
        "zipText" => zip_text(g(0).as_u64().unwrap_or(0) as u16, bytes, js::truthy(g(1))).map(Value::String),
        "xlsxParse" => xlsx_parse_mode(bytes, js::truthy(g(0)), g(1).as_bool().unwrap_or(true)).map(|sh| Value::Array(sh.into_iter().map(|(n, r)| json!([n, r])).collect())),
        "sha256hex" => Ok(json!(sync::sha256_hex(bytes))),
        _ => Err(format!("tc-web: 모르는 함수 {}", name)),
    };
    wrap(r)
}

/// 바이트를 내는 호출(xlsxBlob·zipStore). 실패는 JS 예외.
#[wasm_bindgen]
pub fn call_bytes_out(name: &str, args: &str, data: &[u8]) -> Result<Vec<u8>, JsError> {
    let args = js::parse(args);
    let g = |i: usize| args.get(i).unwrap_or(&Value::Null);
    match name {
        "xlsxBlob" => Ok(xlsx_blob(&sheets_of_objs(g(0)), Lt::from(g(1)))),
        "zipStore" => {
            // g(0) = [[이름, 길이]…], data = 이어 붙인 본문
            let mut off = 0usize;
            let mut entries = vec![];
            for e in a(g(0)) {
                let n = s(js::get(e, "0"));
                let n = if n.is_empty() { e.get(0).map(sv).unwrap_or_default() } else { n };
                let len = e.get(1).and_then(|x| x.as_u64()).unwrap_or(0) as usize;
                let end = (off + len).min(data.len());
                entries.push((n, data[off..end].to_vec()));
                off = end;
            }
            Ok(zip_store(&entries, Lt::from(g(1))))
        }
        _ => Err(JsError::new(&format!("tc-web: 모르는 함수 {}", name))),
    }
}
