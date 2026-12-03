//! 자동문자 후보 제외 (agent/src/pc/sync/interventions.mjs) — PC 모드 개입 기록의 원본은 SQLite interventions.
use crate::error::Result;
use crate::js;
use crate::store::PcStore;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub struct InterventionSet {
    /// `날짜|수업명|회원번호`
    pub keys: HashSet<String>,
    /// 키 → (조치, 기록시각) — 가장 늦은 기록
    pub summary: HashMap<String, (String, String)>,
    pub count: usize,
}

/// 개입집합from저장소(store, 날짜)
pub fn intervention_set_from_store(st: &PcStore, date: Option<&str>) -> Result<InterventionSet> {
    let date = date.map(|s| s.to_string()).unwrap_or_else(js::kst_today);
    let rows = st.list_interventions(&json!({ "sessionDate": date, "limit": 5000 }))?;
    let mut names: HashMap<String, String> = HashMap::new();
    let mut out = InterventionSet { keys: HashSet::new(), summary: HashMap::new(), count: rows.len() };
    for r in &rows {
        let cid = js::to_js_string(&r["class_id"]);
        if !names.contains_key(&cid) {
            let n = st.get_class(&cid)?.and_then(|c| c["name"].as_str().map(|s| s.to_string())).unwrap_or_default();
            names.insert(cid.clone(), n);
        }
        let k = format!("{}|{}|{}", js::to_js_string(&r["session_date"]), names[&cid], js::to_js_string(&r["member_no"]));
        out.keys.insert(k.clone());
        let at = if r["recorded_at"].is_null() { String::new() } else { js::to_js_string(&r["recorded_at"]) };
        let newer = match out.summary.get(&k) {
            None => true,
            Some((_, prev)) => at > *prev,
        };
        if newer {
            out.summary.insert(k, (js::to_js_string(&r["action"]), at));
        }
    }
    let _: Option<Value> = None;
    Ok(out)
}
