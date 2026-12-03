//! agent/src/pc/app/auto-sms.mjs — PC 원본 모드 자동 결석 문자. 서버 모드 auto.rs·send.rs·missed.rs 를 그대로 쓰고
//! 데이터 출처만 PC SQLite 로 바꾸는 어댑터. tc-pc 는 tc-sync 에 기대지 않으므로 tc-pc 의 on_ready 훅으로 붙는다(main.rs).
use crate::auto::{self, PcSource, Rt};
use crate::js;
use crate::log;
use crate::server;
use crate::state;
use crate::store::{phone_check, Roster};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use tc_pc::app::index::{Core, ReadyHook};
use tc_pc::store::PcStore;

const MOCK: &str = "모의|";
const UNK: &str = "확인불가|";

fn s(v: Option<&Value>) -> String { v.map(|v| if v.is_null() { String::new() } else { js::to_str(v) }).unwrap_or_default() }

/// 자동문자설정(conf, raw)
pub fn auto_conf(core: &Core, raw: &Value) -> Value {
    let c = &core.conf;
    let m = raw.get("문자").cloned().unwrap_or(Value::Null);
    let a = m.get("자동발송").cloned().unwrap_or(Value::Null);
    let dir = std::path::Path::new(&c.db).parent().map(|p| p.join("자동문자")).unwrap_or_default();
    json!({
        "기관": { "이름": if c.institution_name.is_empty() { c.institution.clone() } else { c.institution_name.clone() }, "서버": c.server, "동기화키": c.sync_key },
        "폴더": { "경로": dir.display().to_string() },
        "문자": {
            "사용": m.get("사용") == Some(&Value::Bool(true)),
            "모의발송": m.get("모의발송") != Some(&Value::Bool(false)),
            "발송금지시간": { "시작": 21, "끝": 8 },
            "기본문구": "",
            "자동발송": { "사용": false, "로컬정지": a.get("로컬정지") == Some(&Value::Bool(true)), "지연분": 90, "하루최대": 50 },
        },
    })
}

async fn rules(ac: &mut Value, rt: &mut Rt) {
    match server::policy(ac).await {
        Ok(p) => {
            let m = ac.get_mut("문자").unwrap();
            let int = |v: Option<&Value>| v.and_then(|x| x.as_i64().filter(|_| x.is_i64() || x.as_f64().map(|f| f.fract() == 0.0).unwrap_or(false)));
            if let Some(b) = js::path(&p, &["자동발송", "사용"]).and_then(|v| v.as_bool()) { m["자동발송"]["사용"] = json!(b); }
            if let Some(n) = int(js::path(&p, &["자동발송", "지연분"])) { m["자동발송"]["지연분"] = json!(n); }
            if let Some(n) = int(js::path(&p, &["자동발송", "하루최대"])) { m["자동발송"]["하루최대"] = json!(n); }
            if let Some(n) = int(js::path(&p, &["발송금지시간", "시작"])) { m["발송금지시간"]["시작"] = json!(n); }
            if let Some(n) = int(js::path(&p, &["발송금지시간", "끝"])) { m["발송금지시간"]["끝"] = json!(n); }
            if let Some(t) = p.get("기본문구").and_then(|v| v.as_str()).filter(|t| !t.trim().is_empty()) { m["기본문구"] = json!(t); }
            rt.rule = json!({ "받음": true, "시각": js::now_iso() });
        }
        Err(e) => rt.rule = json!({ "받음": false, "시각": js::now_iso(), "오류": e.to_string() }),
    }
}

/// 명부from저장소
pub fn roster_from_store(st: &PcStore) -> anyhow::Result<Roster> {
    let mut r = Roster::default();
    for m in st.all("SELECT member_no, name, phone, opt_out FROM members", []).map_err(|e| anyhow::anyhow!(e.message))? {
        let no = s(m.get("member_no"));
        let (phone, err) = phone_check(&s(m.get("phone")));
        let name = s(m.get("name"));
        if let Some(e) = &err { r.errors.push(json!({ "회원번호": no, "이름": name, "오류": e })); }
        let opt = m.get("opt_out").and_then(|v| v.as_i64()).unwrap_or(0) != 0;
        r.set(no.clone(), json!({ "회원번호": no, "이름": name, "전화번호": phone, "번호오류": err, "수신거부": opt }));
    }
    Ok(r)
}

/// 결합from저장소 — 오늘 출결(지운 것·비활성 등록 제외)
pub fn joined_from_store(st: &PcStore, date: &str) -> anyhow::Result<Vec<Value>> {
    let rows = st.all(
        "SELECT a.class_id, c.name AS class_name, a.member_no, a.status, a.recorded_at, m.name AS member_name,
            EXISTS(SELECT 1 FROM absence_notices n WHERE n.class_id=a.class_id AND n.member_no=a.member_no AND n.session_date=a.session_date) AS notice
          FROM attendance a JOIN classes c ON c.id=a.class_id
          LEFT JOIN members m ON m.member_no=a.member_no
          LEFT JOIN enrollments e ON e.class_id=a.class_id AND e.member_no=a.member_no
          WHERE a.session_date=?1 AND a.deleted_at IS NULL AND (e.status IS NULL OR e.status='active')
          ORDER BY c.name, a.member_no", [date]).map_err(|e| anyhow::anyhow!(e.message))?;
    Ok(rows.iter().map(|r| json!({
        "날짜": date, "수업명": s(r.get("class_name")), "수업ID": s(r.get("class_id")), "회원번호": s(r.get("member_no")),
        "이름": s(r.get("member_name")), "상태": s(r.get("status")),
        "결석계": if r.get("notice").and_then(|v| v.as_i64()).unwrap_or(0) != 0 { "예" } else { "" }, "기록시각": s(r.get("recorded_at")),
    })).collect())
}

fn sent_rows(st: &PcStore) -> anyhow::Result<Vec<(String, String)>> {
    Ok(st.all("SELECT key, sent_at FROM sms_log WHERE sent_at IS NOT NULL", []).map_err(|e| anyhow::anyhow!(e.message))?
        .iter().map(|r| (s(r.get("key")), s(r.get("sent_at")))).collect())
}

/// sms_log → 기억 파일(보낸것·모의보낸것·확인불가). sms_log 가 원본이다.
async fn fill_state(rows: &[(String, String)], ac: &Value) -> anyhow::Result<()> {
    let mut m = state::read(ac).await?;
    for slot in ["보낸것", "모의보낸것", "확인불가"] { if !m.get(slot).map(|v| v.is_object()).unwrap_or(false) { m[slot] = json!({}); } }
    for (k, at) in rows {
        let (slot, key, v) = if let Some(x) = k.strip_prefix(MOCK) { ("모의보낸것", x.to_string(), json!({ "시각": at, "모의": true })) }
            else if let Some(x) = k.strip_prefix(UNK) { ("확인불가", x.to_string(), json!(at)) }
            else { ("보낸것", k.clone(), json!(at)) };
        let o = m[slot].as_object_mut().unwrap();
        if !o.get(&key).map(js::truthy).unwrap_or(false) { o.insert(key, v); }
    }
    state::write(ac, &m).await
}

/// 기억 파일의 새 발송 기록 → sms_log
fn move_records(st: &mut PcStore, m: &Value) -> anyhow::Result<()> {
    let have: HashSet<String> = sent_rows(st)?.into_iter().map(|(k, _)| k).collect();
    let at = |v: &Value| if let Some(t) = v.as_str() { t.to_string() } else { v.get("시각").filter(|x| js::truthy(x)).map(js::to_str).unwrap_or_else(js::now_iso) };
    let mut w: Vec<(String, String, &str)> = Vec::new();
    for (slot, pre, kind) in [("보낸것", "", "absence"), ("모의보낸것", MOCK, "모의"), ("확인불가", UNK, "확인불가")] {
        if let Some(o) = m.get(slot).and_then(|v| v.as_object()) {
            for (k, v) in o { let key = format!("{}{}", pre, k); if !have.contains(&key) { w.push((key, at(v), kind)); } }
        }
    }
    st.transaction(|s2| { for (k, a, kind) in &w { s2.sms_log_sent(k, Some(a), Some(kind))?; } Ok(()) }).map_err(|e| anyhow::anyhow!(e.message))
}

/// 한 주기 = 규칙받기 + 자동점검 + 하트비트(auto-sms.mjs 한번)
pub async fn cycle(core: &Core, ac: &mut Value, rt: &mut Rt) -> Value {
    rules(ac, rt).await;
    let prep: anyhow::Result<PcSource> = async {
        let mut st = core.store.lock().await;
        let (joined, roster, iv, rows) = {
            let st: &PcStore = &st;
            let iv = tc_pc::sync::interventions::intervention_set_from_store(st, None).map_err(|e| anyhow::anyhow!("PC 원본의 개입 기록을 읽지 못해 이번 자동발송을 건너뜁니다 ({})", e.message))?.keys;
            (joined_from_store(st, &js::kst_today())?, roster_from_store(st)?, iv, sent_rows(st)?)
        };
        fill_state(&rows, ac).await?;
        let _ = &mut st;
        rt.last = Some(json!({ "결합": joined }));
        Ok(PcSource { roster, iv })
    }.await;
    let r = match prep {
        Err(e) => json!({ "돌았나": false, "보낸수": 0, "이유": e.to_string() }),
        Ok(src) => match auto::run_with(ac, rt, Some(src)).await {
            Ok(o) => Value::Object(o),
            Err(e) => { log::error(&format!("[자동발송] 실패 — {}", crate::store::err_message(&e))); json!({ "돌았나": false, "보낸수": 0, "이유": crate::store::err_message(&e) }) }
        },
    };
    let moved = match state::read(ac).await {
        Ok(m) => { let mut st = core.store.lock().await; move_records(&mut st, &m) }
        Err(e) => Err(e),
    };
    if let Err(e) = moved { log::warn(&format!("[자동발송] 보낸 기록을 원본에 옮기지 못했습니다: {}", e)); }
    let mut r = r;
    r["시각"] = json!(js::now_iso());
    if r.get("보낸수").and_then(|v| v.as_u64()).unwrap_or(0) > 0 { log::log(&format!("[자동발송] {}건 ({})", r["보낸수"], js::to_str(&r["결과"]))); }
    rt.auto = r.clone();
    let dev = auto::device_status(ac, rt).await;
    server::heartbeat(ac, 0, None, Some(dev)).await;
    r
}

/// on_ready 훅 — 설정의 문자.자동발송.점검주기(기본 */10 분) 로 cycle 을 돈다.
pub fn hook() -> ReadyHook {
    Arc::new(|core: Arc<Core>| {
        let raw = std::fs::read(&core.conf.file).ok()
            .and_then(|b| { let t = String::from_utf8_lossy(&b).trim_start_matches('\u{FEFF}').to_string(); serde_json::from_str::<Value>(&t).ok() })
            .unwrap_or(Value::Null);
        let expr = js::path(&raw, &["문자", "자동발송", "점검주기"]).filter(|v| js::truthy(v)).map(js::to_str).unwrap_or_else(|| "*/10 * * * *".into());
        let cron = match croner::parser::CronParser::builder().seconds(croner::parser::Seconds::Optional).build().parse(&expr) {
            Ok(c) => c,
            Err(e) => { log::warn(&format!("[자동발송] 점검주기 식이 틀렸습니다({}): {}", expr, e)); return None; }
        };
        Some(tokio::spawn(async move {
            let mut ac = auto_conf(&core, &raw);
            let mut rt = Rt::default();
            loop {
                let next = match cron.find_next_occurrence(&chrono::Local::now(), false) { Ok(n) => n, Err(_) => return };
                tokio::time::sleep((next - chrono::Local::now()).to_std().unwrap_or_default()).await;
                cycle(&core, &mut ac, &mut rt).await;
            }
        }))
    })
}
