//! PC 원본 → 화면 CLASSES 모양 보기 (agent/src/pc/excel/view.mjs).

use super::store_adapter::Adapter;
use super::xlsx::{sv, WD_KR};
use crate::error::Result;
use crate::js;
use chrono::Datelike;
use serde_json::{json, Map, Value};
use std::collections::HashMap;

pub fn label_of(iso: &str) -> String {
    match chrono::NaiveDate::parse_from_str(iso, "%Y-%m-%d") {
        Ok(d) => format!("{}/{}({})", d.month(), d.day(), WD_KR[d.weekday().num_days_from_sunday() as usize]),
        Err(_) => "NaN/NaN(undefined)".into(),
    }
}

pub struct View {
    pub classes: Vec<Value>,
    pub from: Option<String>,
    pub to: Option<String>,
}
impl View {
    pub fn scope_range(&self) -> Value {
        json!({ "from": self.from, "to": self.to })
    }
}

pub fn build_view(a: &Adapter, scope: &Value) -> Result<View> {
    let all = a.list_classes()?;
    let mut classes = vec![];
    let (mut from, mut to): (Option<String>, Option<String>) = (None, None);
    for c in all.iter().filter(|c| {
        let st = c.get("status").filter(|v| js::truthy(v)).map(sv).unwrap_or_else(|| "active".into());
        st == "active"
    }) {
        let id = sv(&c["id"]);
        let iso = a.session_dates(&id, scope)?;
        if let (Some(f), Some(l)) = (iso.first(), iso.last()) {
            if from.as_ref().map(|x| f < x).unwrap_or(true) {
                from = Some(f.clone());
            }
            if to.as_ref().map(|x| l > x).unwrap_or(true) {
                to = Some(l.clone());
            }
        }
        let enr: Vec<Value> = a.list_enrollments(&id)?.into_iter().filter(|e| e["status"] == "active").collect();
        let att = a.list_attendance(&id, iso.first().map(|s| s.as_str()), iso.last().map(|s| s.as_str()))?;
        let mut cell: HashMap<String, String> = HashMap::new();
        for x in &att {
            if x["deleted_at"].is_null() && js::truthy(&x["status"]) {
                cell.insert(format!("{}|{}", sv(&x["member_no"]), sv(&x["session_date"])), sv(&x["status"]));
            }
        }
        let rows: Vec<Value> = enr
            .iter()
            .map(|e| {
                let no = sv(&e["member_no"]);
                json!({ "memberNo": e["member_no"], "name": e["name"], "hist": iso.iter().map(|d| cell.get(&format!("{}|{}", no, d)).cloned().unwrap_or_default()).collect::<Vec<_>>() })
            })
            .collect();
        let or_e = |k: &str| if js::truthy(&c[k]) { c[k].clone() } else { json!("") };
        classes.push(json!({
            "id": c["id"], "name": c["name"], "day": c["day"], "time": or_e("time"), "place": or_e("place"), "tch": or_e("tch"), "mgr": or_e("mgr"),
            "cap": if c["cap"].is_null() { json!("") } else { c["cap"].clone() },
            "dates": iso.iter().map(|d| label_of(d)).collect::<Vec<_>>(), "_iso": iso, "rows": rows,
        }));
    }
    Ok(View { classes, from, to })
}

/// C3 판정용 스냅숏 칸.
pub fn snapshot_of(classes: &[Value]) -> Map<String, Value> {
    let mut cells = Map::new();
    for c in classes {
        let id = sv(&c["id"]);
        for f in ["name", "day", "time", "place", "tch", "mgr", "cap"] {
            cells.insert(format!("cls|{}|{}", id, f), json!(sv(&c[f])));
        }
        cells.insert(format!("clsx|{}", id), json!("1"));
        let iso: Vec<String> = c["_iso"].as_array().map(|a| a.iter().map(sv).collect()).unwrap_or_default();
        for r in c["rows"].as_array().cloned().unwrap_or_default() {
            let no = sv(&r["memberNo"]);
            if js::truthy(&r["memberNo"]) {
                cells.insert(format!("roster|{}|{}", id, no), json!("1"));
                cells.insert(format!("mem|{}|{}", id, no), r["name"].clone());
            }
            for (j, d) in iso.iter().enumerate() {
                if !d.is_empty() {
                    let h = r["hist"].get(j).filter(|v| js::truthy(v)).map(sv).unwrap_or_default();
                    cells.insert(format!("att|{}|{}|{}", id, no, d), json!(h));
                }
            }
        }
    }
    cells
}
