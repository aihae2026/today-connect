//! class-schema.js — classes.recurrence · anchor_date 칸 탐침(true 만 영구 캐시, 바인딩 이름 키).
use crate::common::D1;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashSet;

pub const RECURRENCE_DEFAULT: &str = "weekly";

thread_local! { static READY: RefCell<HashSet<String>> = RefCell::new(HashSet::new()); }

/// hasRecurrenceColumns(db, cacheKey) — 무슨 일이 있어도 던지지 않는다.
pub async fn has_recurrence_columns(db: &D1, cache_key: Option<&str>) -> bool {
    let key = cache_key.map(String::from).or_else(|| if db.binding.is_empty() { None } else { Some(db.binding.clone()) });
    if let Some(k) = &key { if READY.with(|r| r.borrow().contains(k)) { return true; } }
    if let Err(e) = db.all("SELECT recurrence, anchor_date FROM classes LIMIT 1", &[]).await {
        if !e.no_such_column() { worker::console_error!("classes 스키마 확인 실패(옛 경로로 진행합니다): {}", e.0); }
        return false;
    }
    if let Some(k) = key { READY.with(|r| r.borrow_mut().insert(k)); }
    true
}
pub fn recurrence_select(ready: bool) -> &'static str { if ready { ", recurrence, anchor_date" } else { "" } }

/// withRecurrenceDefaults(row)
pub fn with_recurrence_defaults(mut row: Value) -> Value {
    if let Some(m) = row.as_object_mut() {
        let rec = match m.get("recurrence") { None | Some(Value::Null) => json!(RECURRENCE_DEFAULT), Some(v) => v.clone() };
        m.insert("recurrence".into(), rec);
        if !m.contains_key("anchor_date") { m.insert("anchor_date".into(), Value::Null); }
    }
    row
}
pub fn with_recurrence_defaults_all(rows: Vec<Value>) -> Vec<Value> { rows.into_iter().map(with_recurrence_defaults).collect() }
