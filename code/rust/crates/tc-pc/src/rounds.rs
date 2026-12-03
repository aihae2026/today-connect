//! 회차 번호 (agent/src/pc/rounds.mjs) — 웹 roundNoOf 와 같은 식.
use crate::error::Result;
use crate::store::PcStore;

pub fn round_no_of_date(session_date: &str, recurrence: &str) -> i64 {
    let p: Vec<i64> = session_date.split('-').map(|x| x.trim().parse::<f64>().map(|f| f as i64).unwrap_or(0)).collect();
    if p.len() != 3 || p.iter().any(|x| *x == 0) {
        return 0;
    }
    if recurrence == "daily" {
        return session_date.replace('-', "").parse::<i64>().unwrap_or(0);
    }
    let days = |y: i64, m: i64, d: i64| -> i64 {
        // Date.UTC 와 같게 달 넘침을 허용한다.
        let y2 = y + (m - 1).div_euclid(12);
        let m2 = (m - 1).rem_euclid(12) + 1;
        let base = chrono::NaiveDate::from_ymd_opt(y2 as i32, m2 as u32, 1).map(|x| x.and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp_millis() / 86_400_000).unwrap_or(0);
        base + d - 1
    };
    let diff = days(p[0], p[1], p[2]) - days(2026, 1, 1);
    (diff as f64 / 7.0).floor() as i64 + 1
}
/// 저장소 기준 회차: 기존 행(묘비 포함)의 round_no → 없으면 수업 반복 방식으로.
pub fn round_no_for(st: &PcStore, class_id: &str, member_no: &str, session_date: &str) -> Result<i64> {
    if let Some(prior) = st.get_attendance(class_id, member_no, session_date)? {
        if let Some(n) = prior.get("round_no").and_then(|v| v.as_i64()) {
            return Ok(n);
        }
    }
    let rec = st.get_class(class_id)?.and_then(|c| c.get("recurrence").and_then(|v| v.as_str()).map(|s| s.to_string())).filter(|s| !s.is_empty()).unwrap_or_else(|| "weekly".into());
    Ok(round_no_of_date(session_date, &rec))
}
