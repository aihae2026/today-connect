//! 화면용 계획 상세·표식 키 (agent/src/pc/app/plan-view.mjs).
use crate::js;
use serde_json::{json, Map, Value};

pub const META_DEFERRED: &str = "pending_deletes.deferred_at";

fn pick(o: &Value, keys: &[&str]) -> Value {
    let mut m = Map::new();
    for k in keys {
        // JS Object.fromEntries 는 undefined 칸도 만들지만 JSON 으로 나갈 때 빠진다.
        if let Some(v) = o.get(*k) {
            m.insert((*k).into(), v.clone());
        }
    }
    Value::Object(m)
}
fn arr<'a>(p: &'a Value, k: &str) -> Vec<&'a Value> {
    p.get(k).and_then(|v| v.as_array()).map(|a| a.iter().collect()).unwrap_or_default()
}

pub fn plan_detail(plan: &Value) -> Value {
    if plan.is_null() {
        return Value::Null;
    }
    let mut o = Map::new();
    if let Some(v) = plan.get("planId") {
        o.insert("planId".into(), v.clone());
    }
    if let Some(v) = plan.get("scope") {
        o.insert("scope".into(), v.clone());
    }
    o.insert("snapshotMissing".into(), json!(js::truthy(js::get(plan, "snapshotMissing"))));
    o.insert(
        "clsNew".into(),
        Value::Array(
            arr(plan, "clsNew")
                .into_iter()
                .map(|c| {
                    let mut m = pick(c, &["name", "day", "time"]);
                    m["members"] = json!(c.get("_members").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0));
                    m
                })
                .collect(),
        ),
    );
    o.insert(
        "clsUpd".into(),
        Value::Array(
            arr(plan, "clsUpd")
                .into_iter()
                .map(|u| {
                    let mut m = Map::new();
                    if let Some(v) = u.get("id") {
                        m.insert("id".into(), v.clone());
                    }
                    if let Some(v) = u.get("rec").and_then(|r| r.get("name")) {
                        m.insert("name".into(), v.clone());
                    }
                    m.insert("diffs".into(), u.get("diffs").filter(|v| js::truthy(v)).cloned().unwrap_or(json!([])));
                    Value::Object(m)
                })
                .collect(),
        ),
    );
    o.insert("clsDel".into(), Value::Array(arr(plan, "clsDel").into_iter().map(|d| pick(d, &["id", "name"])).collect()));
    let keys: [(&str, &[&str]); 5] = [
        ("memAdd", &["classId", "className", "memberNo", "name"]),
        ("memRen", &["classId", "className", "memberNo", "from", "to"]),
        ("memDel", &["classId", "className", "memberNo", "name"]),
        ("att", &["classId", "className", "memberNo", "name", "date", "from", "to"]),
        ("webChanged", &["key", "kind", "label", "fileValue", "storeValue", "snapshotValue", "snapshotAt"]),
    ];
    for (k, ks) in keys {
        o.insert(k.into(), Value::Array(arr(plan, k).into_iter().map(|x| pick(x, ks)).collect()));
    }
    o.insert(
        "bad".into(),
        Value::Array(
            arr(plan, "bad")
                .into_iter()
                .map(|b| match b {
                    Value::String(s) => json!(s),
                    other => match other.get("message").filter(|v| js::truthy(v)) {
                        Some(m) => m.clone(),
                        None => json!(js::stringify(other)),
                    },
                })
                .collect(),
        ),
    );
    Value::Object(o)
}
