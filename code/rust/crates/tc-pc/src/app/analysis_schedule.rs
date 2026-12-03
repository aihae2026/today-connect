//! 연결 분석 자동 제출 (agent/src/pc/app/analysis-schedule.mjs).
use crate::js;
use chrono::{DateTime, Datelike, Timelike, Utc};
use serde_json::{json, Value};

pub const META_AUTO_MONTH: &str = "analysis.auto_month";

/// 지금(KST)이 이번 달 1일 hour 시 이후인가 → 'YYYY-MM', 아니면 None.
pub fn due_month(now: DateTime<Utc>, hour: u32) -> Option<String> {
    let k = now + chrono::Duration::hours(9);
    if k.day() == 1 && k.hour() < hour {
        return None;
    }
    Some(js::iso(k)[..7].to_string())
}

/// 점검 한 번. 잠금은 호출자가 잡는다(app 이 store 를 넘긴다). 반환 {ran, month?, reason?, target?, error?}.
pub async fn check_auto_analysis(app: &super::index::Core, hour: u32) -> Value {
    let now = (app.now)();
    let Some(month) = due_month(now, hour) else { return json!({ "ran": false, "reason": "before-due" }) };
    let mut st = app.store.lock().await;
    match st.get_meta(META_AUTO_MONTH) {
        Ok(Some(m)) if m == month => return json!({ "ran": false, "reason": "done", "month": month }),
        _ => {}
    }
    if st.get_meta("bootstrap_at").ok().flatten().is_none() {
        return json!({ "ran": false, "reason": "not-bootstrapped", "month": month });
    }
    let today = js::kst_today_ms(now.timestamp_millis());
    let target = crate::analysis::previous_month(&today);
    app.analysis_begin();
    let r = crate::analysis::submit_analysis(&mut st, &app.analysis_client, Some(&target), None, &today, None).await;
    app.analysis_end(&r);
    match r {
        Ok(result) => {
            let _ = st.set_meta(META_AUTO_MONTH, Some(&month));
            app.log("log", &format!("[분석] {} 지표를 자동 제출했습니다.", target));
            json!({ "ran": true, "month": month, "target": target, "result": result })
        }
        Err(e) => {
            app.log("warn", &format!("[분석] 자동 제출 실패(다음 점검에 다시): {}", e.message));
            json!({ "ran": false, "reason": "error", "month": month, "target": target, "error": e.message })
        }
    }
}
