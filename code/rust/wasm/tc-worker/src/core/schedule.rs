//! schedule.js — 반복 규칙(매주·격주·매일). 날짜는 ISO 달력 날짜.
use crate::common::{time, Row};
use serde_json::Value;

/// validScheduleDate
pub fn valid_schedule_date(v: &str) -> bool {
    let b = v.as_bytes();
    if b.len() != 10 || !b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() }) { return false; }
    let ms = time::parse_ms(&format!("{v}T00:00:00Z"));
    !ms.is_nan() && time::iso(ms)[..10] == *v
}
pub fn valid_schedule_date_v(v: &Value) -> bool { v.as_str().map(valid_schedule_date).unwrap_or(false) }

const DAYS: [&str; 7] = ["일", "월", "화", "수", "목", "금", "토"];

/// scheduledOn(cls, date) — cls 는 행(recurrence, anchorDate|anchor_date, day)
pub fn scheduled_on(cls: &Value, date: &str) -> bool {
    if !valid_schedule_date(date) { return false; }
    let kind = if cls.t("recurrence") { cls.s("recurrence") } else { "weekly".into() };
    let anchor = match cls.g("anchorDate") { Some(v) if !v.is_null() => Some(v.clone()), _ => cls.g("anchor_date").cloned() };
    if kind == "daily" { return true; }
    if kind == "biweekly" {
        let Some(a) = anchor.as_ref().and_then(|v| v.as_str()).filter(|a| valid_schedule_date(a)) else { return false };
        let diff = time::parse_ms(&format!("{date}T00:00:00Z")) - time::parse_ms(&format!("{a}T00:00:00Z"));
        return date >= a && diff % (14.0 * 86_400_000.0) == 0.0;
    }
    match time::weekday(date) { Some(d) => cls.g("day").and_then(|v| v.as_str()) == Some(DAYS[d as usize]), None => false }
}

/// recentScheduleDates(cls, today, count)
pub fn recent_schedule_dates(cls: &Value, today: &str, count: usize) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let mut at = time::parse_ms(&format!("{today}T00:00:00Z"));
    let mut n = 0;
    while n < count * 14 + 14 && out.len() < count {
        let d = time::iso(at)[..10].to_string();
        if scheduled_on(cls, &d) { out.insert(0, d); }
        n += 1; at -= 86_400_000.0;
    }
    let mut pad = vec![String::new(); count.saturating_sub(out.len())];
    pad.extend(out);
    pad
}
