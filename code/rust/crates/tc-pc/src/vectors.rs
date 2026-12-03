//! 순수 벡터 진입점(TC_BIN_VECTORS 훅, pc.md §17). tc-sync 의 `--vector` 가 부른다.
//! fn 이름은 rust/conformance/pc-vectors.test.mjs 의 run() switch 와 같다.
use crate::js;
use serde_json::{json, Value};

fn err_out(e: crate::error::PcError) -> Value {
    json!({ "error": if e.code.is_empty() { e.message } else { e.code } })
}
fn arr(v: &Value, k: &str) -> Vec<Value> {
    v.get(k).and_then(|x| x.as_array()).cloned().unwrap_or_default()
}
fn s(v: &Value, k: &str) -> String {
    v.get(k).map(js::to_js_string).unwrap_or_default()
}

pub fn vectors_cli(fn_name: &str, input: Value) -> anyhow::Result<Value> {
    let i = &input;
    Ok(match fn_name {
        "hashRows" => {
            let rows = arr(i, "rows");
            json!({ "text": crate::migration::contract::rows_text(&rows), "hash": crate::migration::contract::hash_rows(&rows) })
        }
        "handoverHash" => json!({ "hash": crate::sync::apply::handover_hash_of(&arr(i, "enrollments"), &arr(i, "attendance"), &arr(i, "notices")) }),
        "retentionDatedHash" => json!({ "hash": crate::sync::apply::retention_dated_hash_of(&arr(i, "attendance"), &arr(i, "notices")) }),
        "sortHandoverAttendance" => json!(crate::sync::apply::sort_handover_attendance(&arr(i, "rows"))),
        "sortRetentionAttendance" => json!(crate::sync::apply::sort_retention_attendance(&arr(i, "rows"))),
        "roundNoOfDate" => {
            let rec = i.get("recurrence").filter(|v| !v.is_null()).map(js::to_js_string).unwrap_or_else(|| "weekly".into());
            json!(crate::rounds::round_no_of_date(&s(i, "sessionDate"), &rec))
        }
        "scheduledOn" => json!(crate::excel::xlsx::scheduled_on(js::get(i, "cls"), &s(i, "date"))),
        "recentScheduleDates" => {
            let count = i.get("count").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            json!(crate::excel::xlsx::recent_schedule_dates(js::get(i, "cls"), &s(i, "today"), count, &Value::Null))
        }
        "scheduleDatesBetween" => json!(crate::excel::xlsx::schedule_dates_between(js::get(i, "cls"), &s(i, "from"), &s(i, "to"), js::get(i, "cal"))),
        "buildInput" => crate::analysis::projection::build_input(i).unwrap_or_else(err_out),
        "dueMonth" => {
            let now = js::parse_iso(&s(i, "now")).ok_or_else(|| anyhow::anyhow!("now"))?;
            let hour = i.get("hour").and_then(|v| v.as_u64()).unwrap_or(9) as u32;
            crate::app::analysis_schedule::due_month(now, hour).map(Value::String).unwrap_or(Value::Null)
        }
        "kstToday" => json!(js::kst_today_ms(i.get("nowMs").and_then(|v| v.as_f64()).unwrap_or(0.0) as i64)),
        "previousMonth" => json!(crate::analysis::previous_month(&s(i, "today"))),
        "monthEnd" => json!(crate::analysis::submit::month_end(&s(i, "month"))),
        "asOfFor" => crate::analysis::submit::as_of_for(&s(i, "month"), &s(i, "serverAsOf")).map(Value::String).unwrap_or_else(err_out),
        "normalizePcConfig" => {
            let env = i.get("env").and_then(|e| e.get("TC_SYNC_KEY")).map(js::to_js_string);
            crate::app::config::normalize_pc_config(js::get(i, "raw"), &s(i, "file"), env).to_json()
        }
        "installId" => json!(format!("pc-{}", &js::sha256_hex(format!("{}|{}|{}", s(i, "hostname"), s(i, "institution"), s(i, "db")).as_bytes())[..32])),
        "canonical" => {
            let v = js::get(i, "value");
            json!({ "canonical": crate::store::canonical(v), "hash": crate::store::hash_of(v) })
        }
        "canonicalizeEvent" => crate::store::canonicalize_event(js::get(i, "event")).map_err(|e| anyhow::anyhow!(e.message))?,
        "hashOf" => json!({ "hash": crate::store::hash_of(js::get(i, "value")) }),
        "aesGcmEncrypt" => {
            use aes_gcm::aead::{Aead, KeyInit, Payload};
            use base64::Engine;
            let b = base64::engine::general_purpose::STANDARD;
            let key = b.decode(s(i, "keyB64"))?;
            let iv: [u8; 12] = b.decode(s(i, "ivB64"))?.try_into().map_err(|_| anyhow::anyhow!("iv"))?;
            let pt = b.decode(s(i, "plaintextB64"))?;
            let c = aes_gcm::Aes256Gcm::new_from_slice(&key).map_err(|_| anyhow::anyhow!("key"))?;
            let aad = s(i, "aad");
            let mut out = c.encrypt(&aes_gcm::aead::Nonce::<aes_gcm::Aes256Gcm>::from(iv), Payload { msg: &pt, aad: aad.as_bytes() }).map_err(|_| anyhow::anyhow!("encrypt"))?;
            let tag = out.split_off(out.len() - 16);
            json!({ "ciphertextB64": b.encode(&out), "tagB64": b.encode(&tag) })
        }
        other => anyhow::bail!("모르는 fn {}", other),
    })
}
