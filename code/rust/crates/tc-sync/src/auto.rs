//! auto.mjs — 자동발송(10분마다), 발송금지시간, 장치상태(하트비트).
use crate::interventions;
use crate::js::{self, Obj};
use crate::log;
use crate::missed;
use crate::send;
use crate::state;
use crate::store;
use crate::sync::{self, Intervention};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

pub const QUIET_START: i64 = 21;
pub const QUIET_END: i64 = 8;

/// 발송금지중
pub fn quiet_now(conf: &Value) -> bool {
    let q = js::path(conf, &["문자", "발송금지시간"]).filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null);
    let get = |k: &str, d: i64| -> f64 { match q.get(k) { None => d as f64, Some(v) => js::to_number(v) } };
    // JS: 기본값은 undefined 일 때만. 숫자가 아니면 비교가 문자열/NaN 규칙을 따른다 — 숫자만 다룬다.
    let (s, e) = (get("시작", QUIET_START), get("끝", QUIET_END));
    let h = js::kst_hour() as f64;
    if s > e { h >= s || h < e } else { h >= s && h < e }
}

fn today_count(st: &Value, slot: &str) -> usize {
    let d = format!("{}|", js::kst_today());
    st.get(slot).and_then(|v| v.as_object()).map(|m| m.keys().filter(|k| k.starts_with(&d)).count()).unwrap_or(0)
}

/// 상태 중 자동발송에 필요한 부분
#[derive(Default, Clone)]
pub struct Rt {
    pub last: Option<Value>,
    pub error: Value,
    pub auto: Value,
    pub rule: Value,
    pub started: String,
}

/// 장치상태
pub async fn device_status(conf: &Value, rt: &Rt) -> Value {
    let today = js::kst_today();
    let (mut sent, mut unk) = (0usize, 0usize);
    let mut sum = missed::summary(&js::obj(), &today);
    if let Ok(mut st) = state::read(conf).await {
        missed::close(&mut st, &today);
        sent = today_count(&st, "보낸것");
        unk = today_count(&st, "확인불가");
        sum = missed::summary(&st, &today);
    }
    let r = if rt.auto.is_object() { rt.auto.clone() } else { js::obj() };
    let tm = sum["오늘미발송수"].as_u64().unwrap_or(0);
    let ym = sum["어제미발송수"].as_u64().unwrap_or(0);
    let missed_text = if tm > 0 || ym > 0 || unk > 0 {
        format!("미발송 오늘 {}건·어제 {}건{}(자동 재발송 안 함)", tm, ym, if unk > 0 { format!(" · 발송확인불가 {}건", unk) } else { String::new() })
    } else { String::new() };
    let why = if rt.rule.is_object() && rt.rule.get("받음") == Some(&Value::Bool(false)) {
        format!("발송 규칙을 받지 못했습니다(옛 규칙으로 돌고 있습니다): {}", js::s_truthy(&rt.rule, "오류"))
    } else {
        [js::s_truthy(&r, "이유"), missed_text].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" · ")
    };
    let why: String = String::from_utf16_lossy(&why.encode_utf16().take(200).collect::<Vec<u16>>());
    json!({
        "사용": js::path_truthy(conf, &["문자", "자동발송", "사용"]),
        "로컬정지": js::path_truthy(conf, &["문자", "자동발송", "로컬정지"]),
        "마지막점검": r.get("시각").filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null),
        "오늘보낸수": sent,
        "오늘확인불가수": unk,
        "오늘미발송수": tm,
        "어제미발송수": ym,
        "이유": why,
    })
}

async fn missed_record(conf: &Value, f: impl FnOnce(&mut Value)) {
    let r: anyhow::Result<()> = async {
        let mut st = state::read(conf).await?;
        missed::close(&mut st, &js::kst_today());
        f(&mut st);
        state::write(conf, &st).await
    }.await;
    if let Err(e) = r { log::warn(&format!("[자동발송] 미발송 기록을 남기지 못했습니다: {}", store::err_message(&e))); }
}

static R_OK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(NOT_ABSENT|ABSENCE_NOTICE|INTERVENED|ENROLLMENT_INACTIVE)$").unwrap());
static R_OK2: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"결석이 아닙니다|결석계|이미 조치").unwrap());

fn server_excluded(st: &mut Value, h: &send::Item) {
    let code = h.code.as_str();
    let why = h.why.as_str();
    if R_OK.is_match(code) || (code.is_empty() && R_OK2.is_match(why)) { return missed::remove(st, &h.d); }
    if code == "TOO_EARLY" || (code.is_empty() && why.contains("아직 지나지 않았습니다")) { return missed::put(st, &h.d, "대기", "", ""); }
    if code == "DAILY_CAP" || (code.is_empty() && why.contains("상한")) {
        return missed::put(st, &h.d, "미발송", &format!("{} — 서버: {}", missed::why_cap(None), why), code);
    }
    missed::put(st, &h.d, "미발송", &format!("서버 거절: {}", why), code)
}

fn res(ran: bool, sent: usize, why: &str) -> Obj {
    json!({"돌았나": ran, "보낸수": sent, "이유": why}).as_object().unwrap().clone()
}

/// 자동발송(conf, 상태) — 결과 객체(JS 와 같은 키)
pub async fn run(conf: &Value, rt: &Rt) -> anyhow::Result<Obj> { run_with(conf, rt, None).await }

/// PC 원본 모드(pc_auto.rs)가 넘기는 출처 — SQLite 회원으로 만든 명부와 SQLite interventions 개입 키(auto.mjs 옵션.명부·옵션.store).
pub struct PcSource { pub roster: store::Roster, pub iv: HashSet<String> }

pub async fn run_with(conf: &Value, rt: &Rt, pc: Option<PcSource>) -> anyhow::Result<Obj> {
    let set = js::path(conf, &["문자", "자동발송"]).cloned().unwrap_or(Value::Null);
    if !js::path_truthy(conf, &["문자", "사용"]) { return Ok(res(false, 0, "문자 기능이 꺼져 있습니다")); }
    if js::truthy_k(&set, "로컬정지") { return Ok(res(false, 0, "이 PC 에서 정지시켰습니다(화면에서 풀 수 있습니다)")); }
    if !js::truthy_k(&set, "사용") { return Ok(res(false, 0, "자동발송이 꺼져 있습니다")); }
    if quiet_now(conf) {
        missed_record(conf, |st| {
            let today = js::kst_today();
            if let Some(Value::Object(t)) = st.get_mut("자동대상").and_then(|a| a.get_mut(&today)) {
                for v in t.values_mut() { if js::tpl(v, "상태") == "대기" { v.as_object_mut().unwrap().insert("사유".into(), json!(missed::WHY_QUIET)); } }
            }
        }).await;
        return Ok(res(false, 0, "지금은 발송금지시간입니다"));
    }
    let joined: Vec<Value> = match rt.last.as_ref().and_then(|l| l.get("결합")) {
        Some(Value::Array(a)) => a.clone(),
        Some(v) if js::truthy(v) => vec![],
        _ => return Ok(res(false, 0, "아직 동기화된 출결이 없습니다")),
    };
    let st = state::read(conf).await?;
    let (roster, pc_iv) = match pc { Some(p) => (p.roster, Some(p.iv)), None => (store::roster(conf)?, None) };

    let iv_set = if let Some(s) = pc_iv { s } else {
        let mut cur = st.get("개입커서").filter(|v| js::truthy(v)).cloned();
        match interventions::update(conf, &mut cur, &roster).await {
            Ok(u) => u.set,
            Err(e) => return Ok(res(false, 0, &format!("개입 기록을 확인하지 못해 이번 자동발송을 건너뜁니다 ({})", store::err_message(&e)))),
        }
    };
    let iv = Intervention { set: iv_set, summary: HashMap::new() };

    let delay = js::num_or(&set, "지연분", 90.0);
    let cap = js::num_or(&set, "하루최대", 50.0);
    let left = cap - today_count(&st, "보낸것") as f64 - today_count(&st, "확인불가") as f64;
    let deadline = js::now_ms() as f64 - delay * 60000.0;
    let mock_sent = st.get("모의보낸것").filter(|v| js::truthy(v)).cloned().unwrap_or_else(js::obj);
    let unk_has = |k: &str| state::has(&st, "확인불가", k);
    let mock_has = |k: &str| mock_sent.get(k).map(js::truthy).unwrap_or(false);
    let due = |c: &Value| -> bool {
        match c.get("기준시각").filter(|v| js::truthy(v)) {
            Some(v) => js::date_of_value(v).map(|t| (t as f64) <= deadline).unwrap_or(false),
            None => false,
        }
    };

    let base = sync::candidates(conf, &joined, &roster, &st, &iv);
    let eligible: Vec<Value> = base.iter().filter(|c| {
        let k = state::send_key(c);
        js::truthy_k(c, "전화번호") && !js::truthy_k(c, "이미보냄") && !unk_has(&k) && !js::truthy_k(c, "개입있음") && !mock_has(&k) && js::truthy_k(c, "수업ID")
    }).cloned().collect();
    let ready: Vec<&Value> = eligible.iter().filter(|c| due(c)).collect();
    let over: Vec<&Value> = if left > 0.0 { ready.iter().skip(left as usize).cloned().collect() } else { ready.clone() };
    let cap_i = if cap.is_finite() { Some(cap as i64) } else { None };
    {
        let today = js::kst_today();
        let keys: HashSet<String> = eligible.iter().map(state::send_key).collect();
        let elig = eligible.clone();
        let over_v: Vec<Value> = over.iter().map(|v| (*v).clone()).collect();
        missed_record(conf, move |s2| {
            missed::mark_checked(s2, &today);
            missed::tidy_today(s2, &today, &keys);
            for c in &elig { missed::put(s2, c, "대기", "", ""); }
            for c in &over_v { missed::put(s2, c, "미발송", &missed::why_cap(cap_i), ""); }
        }).await;
    }
    if left <= 0.0 {
        let mut o = Obj::new();
        o.insert("돌았나".into(), json!(false));
        o.insert("보낸수".into(), json!(0));
        o.insert("미발송수".into(), json!(over.len()));
        o.insert("이유".into(), json!(format!("오늘 상한 {}건에 도달했습니다{}", js::num_str(cap), if over.is_empty() { String::new() } else { format!(" — {}건 미발송(자동으로 다시 보내지 않습니다)", over.len()) })));
        return Ok(o);
    }

    let (mut by_iv, mut by_mock, mut no_class) = (0usize, 0usize, 0usize);
    let mut targets: Vec<Value> = Vec::new();
    let mut picked: Vec<&Value> = Vec::new();
    for c in &base {
        let k = state::send_key(c);
        if !(js::truthy_k(c, "전화번호") && !js::truthy_k(c, "이미보냄") && !unk_has(&k)) { continue; }
        if js::truthy_k(c, "개입있음") { by_iv += 1; continue; }
        if mock_has(&k) { by_mock += 1; continue; }
        if !due(c) { continue; }
        if !js::truthy_k(c, "수업ID") { no_class += 1; continue; }
        picked.push(c);
    }
    for c in picked.into_iter().take(left as usize) {
        let content = sync::make_text(conf, c, None)?;
        let mut o = Obj::new();
        o.insert("to".into(), c["전화번호"].clone());
        o.insert("content".into(), json!(content));
        for k in ["회원번호", "이름", "수업명", "수업ID", "날짜"] { if let Some(v) = c.get(k) { o.insert(k.into(), v.clone()); } }
        targets.push(Value::Object(o));
    }
    if no_class > 0 { log::warn(&format!("[자동발송] 수업ID 가 없어 {}건을 건너뛰었습니다 — 서버가 구버전이면 배포 후 해소됩니다.", no_class)); }
    if targets.is_empty() {
        let why = if no_class > 0 && by_iv == 0 && by_mock == 0 {
            format!("수업ID 를 받지 못해 {}건을 보내지 않았습니다(서버 배포가 필요합니다)", no_class)
        } else if by_iv > 0 {
            format!("담당자가 이미 개입한 결석 {}건을 건너뛰었습니다{}", by_iv, if by_mock > 0 { format!(" · 모의로 이미 보낸 분 {}명도 건너뛰었습니다", by_mock) } else { String::new() })
        } else if by_mock > 0 {
            format!("모의로 이미 보낸 분 {}명이라 건너뛰었습니다(보낸 기록 초기화로 지울 수 있습니다)", by_mock)
        } else { "보낼 때가 된 사람이 없습니다".into() };
        return Ok(json!({"돌았나": true, "보낸수": 0, "모의로건너뜀": by_mock, "개입으로건너뜀": by_iv, "수업ID없음": no_class, "이유": why}).as_object().unwrap().clone());
    }

    let r = send::send(conf, targets, "자동").await?;
    let items = r.items.clone();
    missed_record(conf, move |s2| {
        for h in &items {
            match h.result.as_str() {
                "보냄" | "이미발송" => missed::put(s2, &h.d, "보냄", "", ""),
                "모의" => missed::remove(s2, &h.d),
                "확인불가" => missed::put(s2, &h.d, "확인불가", &h.why, ""),
                "제외" => server_excluded(s2, h),
                "실패" => {
                    let w: String = format!("서버 오류: {}", h.why).encode_utf16().take(120).collect::<Vec<u16>>().pipe_utf16();
                    missed::put(s2, &h.d, "대기", &w, "")
                }
                _ => {}
            }
        }
    }).await;
    let mut o = Obj::new();
    o.insert("돌았나".into(), json!(true));
    o.insert("보낸수".into(), json!(r.sent));
    o.insert("결과".into(), json!(r.result));
    o.insert("이유".into(), json!(r.note));
    o.insert("확인불가수".into(), json!(r.unknown));
    o.insert("미발송수".into(), json!(over.len()));
    o.insert("중복건너뜀".into(), json!(r.dup));
    o.insert("모의로건너뜀".into(), json!(by_mock));
    o.insert("개입으로건너뜀".into(), json!(by_iv));
    o.insert("수업ID없음".into(), json!(no_class));
    o.insert("서버제외".into(), Value::Array(r.excluded));
    Ok(o)
}

trait PipeUtf16 { fn pipe_utf16(self) -> String; }
impl PipeUtf16 for Vec<u16> { fn pipe_utf16(self) -> String { String::from_utf16_lossy(&self) } }
