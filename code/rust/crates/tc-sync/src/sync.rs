//! sync.mjs — 출결 동기화(실명 복원·누적·삭제 판정·발송 후보) 와 지난 날짜 삭제 확인.
use crate::interventions;
use crate::js::{self, Obj};
use crate::log;
use crate::missed;
use crate::server;
use crate::state;
use crate::store::{self, Roster};
use anyhow::anyhow;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const WINDOW_DAYS: i64 = 60;
pub const ATT_COLS: [&str; 8] = ["날짜", "회차", "수업명", "회원번호", "이름", "상태", "결석계", "수업ID"];

pub fn att_order(a: &Value, b: &Value) -> std::cmp::Ordering {
    js::locale_cmp(&js::tpl(a, "날짜"), &js::tpl(b, "날짜"))
        .then_with(|| js::locale_cmp(&js::tpl(a, "수업명"), &js::tpl(b, "수업명")))
        .then_with(|| js::locale_cmp(&js::tpl(a, "회원번호"), &js::tpl(b, "회원번호")))
}

fn today_start() -> String {
    js::iso(js::parse_date(&format!("{}T00:00:00+09:00", js::kst_today())).unwrap_or(0))
}

/// String(no ?? "")
pub fn no_str(v: Option<&Value>) -> String {
    match v { None | Some(Value::Null) => String::new(), Some(x) => js::to_str(x) }
}

pub fn eq_str(r: &Value, k: &str, s: &str) -> bool {
    r.get(k).and_then(|v| v.as_str()) == Some(s)
}

/// 명부 찾기 + 보정·중복 기록
struct Lookup<'a> {
    roster: &'a Roster,
    fixed: Vec<(String, String)>,
    fixed_keys: HashSet<String>,
    dup: Vec<String>,
    dup_keys: HashSet<String>,
}
impl<'a> Lookup<'a> {
    fn find(&mut self, no: Option<&Value>) -> Option<&'a Value> {
        let s = no_str(no);
        let f = self.roster.find(&s);
        if f.fixed {
            let k = s.clone();
            let real = f.roster_no.clone().unwrap_or_default();
            if self.fixed_keys.insert(k.clone()) { self.fixed.push((k, real)); }
            else if let Some(p) = self.fixed.iter_mut().find(|p| p.0 == k) { p.1 = real; }
        }
        if f.dup && self.dup_keys.insert(s.clone()) { self.dup.push(s); }
        f.item
    }
    fn label(&self, no: Option<&Value>, m: Option<&Value>) -> String {
        match m {
            Some(m) => js::tpl(m, "이름"),
            None => if self.dup_keys.contains(&no_str(no)) { "(명부 번호 중복)".into() } else { "(명부에 없음)".into() },
        }
    }
}

fn push_unique(v: &mut Vec<Value>, x: Value) {
    if !v.iter().any(|y| y == &x) { v.push(x); }
}

fn get_or_undef(r: &Value, k: &str) -> Option<Value> { r.get(k).cloned() }

pub struct Intervention {
    pub set: HashSet<String>,
    pub summary: HashMap<String, Value>,
}

/// 동기화
pub async fn run(conf: &Value, full: bool, auto: Option<Value>) -> anyhow::Result<Value> {
    let start = js::now_iso();
    let mut st = state::read(conf).await?;
    state::tidy(&mut st);
    let roster = store::roster(conf)?;

    let cursor = st.get("커서").filter(|v| js::truthy(v)).or_else(|| st.get("마지막동기화").filter(|v| js::truthy(v))).cloned();
    let since: Option<String> = if full || cursor.is_none() { None } else {
        let c = js::to_str(cursor.as_ref().unwrap());
        let ts = today_start();
        Some(if js::js_cmp(&c, &ts).is_lt() { c } else { ts })
    };

    let raw = match server::attendance(conf, since.as_deref()).await {
        Ok(r) => r,
        Err(e) => {
            server::heartbeat(conf, 0, Some(&e.to_string()), None).await;
            return Err(anyhow!("서버에서 출결을 받지 못했습니다: {}", e));
        }
    };

    let mut unknown: Vec<Value> = Vec::new();
    let mut lk = Lookup { roster: &roster, fixed: vec![], fixed_keys: HashSet::new(), dup: vec![], dup_keys: HashSet::new() };
    let mut joined: Vec<Value> = Vec::new();
    for r in &raw {
        let no = r.get("회원번호");
        let m = lk.find(no);
        if m.is_none() { unknown.push(no.cloned().unwrap_or(Value::Null)); }
        let mut o = Obj::new();
        if let Some(v) = get_or_undef(r, "날짜") { o.insert("날짜".into(), v); }
        if let Some(v) = get_or_undef(r, "회차") { o.insert("회차".into(), v); }
        if let Some(v) = get_or_undef(r, "수업명") { o.insert("수업명".into(), v); }
        o.insert("수업ID".into(), r.get("수업ID").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("")));
        if let Some(v) = no { o.insert("회원번호".into(), v.clone()); }
        o.insert("이름".into(), json!(lk.label(no, m)));
        if let Some(v) = get_or_undef(r, "상태") { o.insert("상태".into(), v); }
        o.insert("결석계".into(), r.get("결석계").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("")));
        o.insert("기록시각".into(), r.get("기록시각").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("")));
        joined.push(Value::Object(o));
    }

    let now = start.clone();
    js::ensure_obj(&mut st, "처음본시각");
    for r in &joined {
        if !eq_str(r, "상태", "결석") { continue; }
        let k = state::send_key(r);
        if !state::has(&st, "처음본시각", &k) {
            let v = if js::truthy_k(r, "기록시각") { r["기록시각"].clone() } else { json!(now) };
            st["처음본시각"].as_object_mut().unwrap().insert(k, v);
        }
    }

    let new_cursor = raw.iter().fold(cursor.as_ref().map(js::to_str).unwrap_or_default(), |a, r| {
        match r.get("기록시각").filter(|v| js::truthy(v)) {
            Some(v) => { let s = js::to_str(v); if js::js_cmp(&s, &a).is_gt() { s } else { a } }
            None => a,
        }
    });

    let today = js::kst_today();
    // 이번오늘: Map(키 → 기록시각)
    let mut this_today: Vec<(String, Value)> = Vec::new();
    let mut this_idx: HashMap<String, usize> = HashMap::new();
    for r in joined.iter().filter(|r| eq_str(r, "날짜", &today)) {
        let k = state::send_key(r);
        let v = r["기록시각"].clone();
        match this_idx.get(&k) { Some(&i) => this_today[i].1 = v, None => { this_idx.insert(k.clone(), this_today.len()); this_today.push((k, v)); } }
    }
    let prev_today: Obj = match st.get("오늘본것") {
        Some(o) if js::tpl(o, "날짜") == today && eq_str(o, "날짜", &today) => o.get("항목").and_then(|v| v.as_object()).cloned().unwrap_or_default(),
        _ => Obj::new(),
    };
    let mut del_keys: HashSet<String> = HashSet::new();
    let mut del_order: Vec<String> = Vec::new();
    for (k, ts) in &prev_today {
        if this_idx.contains_key(k) { continue; }
        if !js::truthy(ts) { continue; }
        if let Some(s) = &since { if !js::js_cmp(&js::to_str(ts), s).is_gt() { continue; } }
        if del_keys.insert(k.clone()) { del_order.push(k.clone()); }
    }

    let win_start = js::kst_date(js::now_ms() - WINDOW_DAYS * 86_400_000);
    let snap = match server::attendance_keys(conf, Some(&win_start)).await {
        Ok(Some(s)) if s.truncated => { log::warn("[동기화] 출결 목록이 너무 커서 지난 날짜 삭제 판정을 건너뜁니다."); None }
        Ok(s) => s,
        Err(e) => { log::warn(&format!("[동기화] 출결 목록을 받지 못해 지난 날짜 삭제 판정을 건너뜁니다: {}", e)); None }
    };
    let gone = |r: &Value| -> bool {
        let s = match &snap { Some(s) => s, None => return false };
        let d = js::s_truthy(r, "날짜");
        let id = js::s_truthy(r, "수업ID").trim().to_string();
        if id.is_empty() || !s.class_ids.contains(&id) { return false; }
        let ymd = d.len() == 10 && d.bytes().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == b'-' } else { c.is_ascii_digit() });
        if !ymd || js::js_cmp(&d, &s.from).is_lt() || js::js_cmp(&d, &s.to).is_gt() || !js::js_cmp(&d, &today).is_lt() { return false; }
        !s.keys.contains(&server::att_key(&id, &d, &no_str(r.get("회원번호"))))
    };

    if let Some(Value::Object(m)) = st.get_mut("처음본시각") { for k in &del_order { m.shift_remove(k); } }

    let keep_days = js::num_or(js::path(conf, &["폴더"]).unwrap_or(&Value::Null), "보존일수", 400.0);
    let limit = js::kst_date(js::now_ms() - (keep_days * 86_400_000.0) as i64);

    let rows: Vec<Value> = joined.iter().map(|r| { let mut o = r.as_object().unwrap().clone(); o.shift_remove("기록시각"); Value::Object(o) }).collect();
    let mut keep = |r: &Value| !js::truthy_k(r, "날짜") || !js::js_cmp(&js::to_str(&r["날짜"]), &limit).is_lt();
    let all = store::merge_write(&store::at(conf, "출결_실명.csv"), &ATT_COLS, rows, &state::send_key, Some(&att_order), Some(&del_keys), Some(&mut keep)).await?;

    if snap.is_some() {
        let old = st.get("삭제대기").and_then(|v| v.as_object()).cloned().unwrap_or_default();
        let mut newq = Obj::new();
        for r in &all {
            if !gone(r) { continue; }
            let id = js::tpl(r, "수업ID").trim().to_string();
            let k = server::att_key(&id, &js::tpl(r, "날짜"), &no_str(r.get("회원번호")));
            if newq.get(&k).map(js::truthy).unwrap_or(false) { continue; }
            let v = match old.get(&k).filter(|v| js::truthy(v)) {
                Some(v) => v.clone(),
                None => {
                    let mut o = Obj::new();
                    for f in ["날짜", "수업명", "회원번호"] { if let Some(x) = r.get(f) { o.insert(f.into(), x.clone()); } }
                    o.insert("수업ID".into(), json!(id));
                    o.insert("이름".into(), json!(js::s_truthy(r, "이름")));
                    o.insert("상태".into(), json!(js::s_truthy(r, "상태")));
                    o.insert("등록".into(), json!(now));
                    // JS 객체 순서: 날짜, 수업명, 회원번호, 수업ID, 이름, 상태, 등록
                    Value::Object(o)
                }
            };
            newq.insert(k, v);
        }
        st.as_object_mut().unwrap().insert("삭제대기".into(), Value::Object(newq));
    }

    let items: Obj = this_today.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    st.as_object_mut().unwrap().insert("오늘본것".into(), json!({"날짜": today, "항목": items}));

    let mut ts_map: HashMap<String, Value> = HashMap::new();
    for r in &joined { ts_map.insert(state::send_key(r), r["기록시각"].clone()); }
    let mut today_joined: Vec<Value> = Vec::new();
    for r in all.iter().filter(|r| eq_str(r, "날짜", &today)) {
        let no = r.get("회원번호");
        let m = lk.find(no);
        if m.is_none() { unknown.push(no.cloned().unwrap_or(Value::Null)); }
        let mut o = r.as_object().unwrap().clone();
        o.insert("이름".into(), json!(lk.label(no, m)));
        let ts = ts_map.get(&state::send_key(r)).filter(|v| js::truthy(v)).cloned().unwrap_or(json!(""));
        o.insert("기록시각".into(), ts);
        today_joined.push(Value::Object(o));
    }
    for r in &today_joined {
        if !eq_str(r, "상태", "결석") { continue; }
        let k = state::send_key(r);
        if !state::has(&st, "처음본시각", &k) {
            let v = if js::truthy_k(r, "기록시각") { r["기록시각"].clone() } else { json!(now) };
            st["처음본시각"].as_object_mut().unwrap().insert(k, v);
        }
    }

    let mut iv = Intervention { set: HashSet::new(), summary: HashMap::new() };
    let mut iv_err: Option<String> = None;
    let mut cur = st.get("개입커서").cloned();
    match interventions::update(conf, &mut cur, &roster).await {
        Ok(u) => {
            if let Some(c) = cur { st.as_object_mut().unwrap().insert("개입커서".into(), c); }
            iv = Intervention { summary: interventions::summary(&u.all, &today), set: u.set };
        }
        Err(e) => {
            log::warn(&format!("[동기화] 개입 기록을 받지 못했습니다: {}", store::err_message(&e)));
            iv_err = Some(store::err_message(&e));
        }
    }

    let cands = candidates(conf, &today_joined, &roster, &st, &iv);

    let sms = conf.get("문자").cloned().unwrap_or(Value::Null);
    if js::truthy_k(&sms, "사용") && js::path_truthy(&sms, &["자동발송", "사용"]) && !js::path_truthy(&sms, &["자동발송", "로컬정지"]) {
        let yesterday = js::date_add(&today, -1);
        let mut ycands = Vec::new();
        for r in all.iter().filter(|r| eq_str(r, "날짜", &yesterday) && eq_str(r, "상태", "결석") && !js::truthy_k(r, "결석계") && !js::s_truthy(r, "수업ID").trim().is_empty()) {
            let no = r.get("회원번호");
            let m = lk.find(no);
            let ok = m.map(|m| !js::truthy_k(m, "수신거부") && js::truthy_k(m, "전화번호")).unwrap_or(false);
            if !ok { continue; }
            if iv.set.contains(&state::send_key(r)) { continue; }
            let m2 = lk.find(no);
            let mut o = Obj::new();
            for f in ["날짜", "수업명"] { if let Some(x) = r.get(f) { o.insert(f.into(), x.clone()); } }
            o.insert("수업ID".into(), json!(js::tpl(r, "수업ID").trim()));
            if let Some(x) = no { o.insert("회원번호".into(), x.clone()); }
            o.insert("이름".into(), json!(lk.label(no, m2)));
            ycands.push(Value::Object(o));
        }
        missed::close(&mut st, &today);
        let n = missed::yesterday_missing(&mut st, &yesterday, &ycands);
        if n > 0 { log::warn(&format!("[동기화] 어제 자동발송 점검이 돌지 않아 결석 {}건이 미발송입니다(자동으로 다시 보내지 않습니다).", n)); }
    }

    let cand_rows: Vec<Value> = cands.iter().map(|c| json!({
        "날짜": c.get("날짜").cloned().unwrap_or(Value::Null), "수업명": c.get("수업명").cloned().unwrap_or(Value::Null),
        "이름": c.get("이름").cloned().unwrap_or(Value::Null), "회원번호": c.get("회원번호").cloned().unwrap_or(Value::Null),
        "전화번호있음": if js::truthy_k(c, "전화번호") { "예" } else if js::truthy_k(c, "번호오류") { "번호오류" } else { "아니오" },
        "이미보냄": if js::truthy_k(c, "이미보냄") { "예" } else { "" },
        "개입": if js::truthy_k(c, "개입있음") { js::path(c, &["개입내용", "조치"]).filter(|v| js::truthy(v)).cloned().unwrap_or(json!("있음")) } else { json!("") },
    })).collect();
    store::write_csv(&store::at(conf, "문자_발송후보.csv"), &["날짜", "수업명", "이름", "회원번호", "전화번호있음", "이미보냄", "개입"], &cand_rows).await?;

    let mut warns: Vec<String> = Vec::new();
    if !roster.errors.is_empty() {
        warns.push(format!("번호오류 {}명(예: {}) — 명부의 전화번호를 고쳐 주십시오", roster.errors.len(), js::tpl(&roster.errors[0], "오류")));
    }
    if !lk.fixed.is_empty() {
        let (s, m) = &lk.fixed[0];
        warns.push(format!("명부 번호 형식 보정 {}건(예: 서버 {} ↔ 명부 {}) — 엑셀이 회원번호의 앞자리 0 을 지운 듯합니다. 회원번호 칸을 텍스트로 고쳐 주십시오", lk.fixed.len(), s, m));
    }
    if !lk.dup.is_empty() {
        warns.push(format!("명부 회원번호 중복 {}건(예: {}) — 0 을 떼면 같은 번호가 명부에 둘 이상 있어 맞추지 않았습니다", lk.dup.len(), lk.dup[0]));
    }
    for w in &warns { log::warn(&format!("[동기화] {}", w)); }

    let mut uniq: Vec<Value> = Vec::new();
    for u in unknown { push_unique(&mut uniq, u); }
    let fixed_v: Vec<Value> = lk.fixed.iter().map(|(s, m)| json!({"서버": s, "명부": m})).collect();
    {
        let m = st.as_object_mut().unwrap();
        m.insert("커서".into(), if new_cursor.is_empty() { Value::Null } else { json!(new_cursor) });
        m.insert("마지막동기화".into(), json!(start));
        m.insert("건수".into(), json!(today_joined.len()));
        m.insert("후보수".into(), json!(cands.len()));
        m.insert("미상".into(), Value::Array(uniq.clone()));
        m.insert("번호오류".into(), Value::Array(roster.errors.clone()));
        m.insert("명부보정".into(), Value::Array(fixed_v.clone()));
        m.insert("명부중복".into(), json!(lk.dup.clone()));
        m.insert("명부경고".into(), json!(warns.clone()));
    }
    state::write(conf, &st).await?;
    server::heartbeat(conf, raw.len() as i64, None, auto).await;

    let mut summary = Obj::new();
    for (no, m) in roster.iter() {
        summary.insert(no.clone(), json!({"이름": m["이름"], "수신거부": m["수신거부"], "번호있음": js::truthy_k(m, "전화번호"),
            "번호오류": m.get("번호오류").filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null)}));
    }

    let mut roll: Vec<Value> = Vec::new();
    let mut roll_keys: HashSet<String> = HashSet::new();
    for r in &all {
        let k = format!("{}|{}", js::tpl(r, "수업명"), js::tpl(r, "회원번호"));
        if !roll_keys.insert(k) { continue; }
        let no = r.get("회원번호");
        let m = lk.find(no);
        let name = match m { Some(m) => m["이름"].clone(), None => if js::truthy_k(r, "이름") { r["이름"].clone() } else { json!(lk.label(no, m)) } };
        let mut o = Obj::new();
        o.insert("수업명".into(), r.get("수업명").cloned().unwrap_or(Value::Null));
        if r.get("수업명").is_none() { o.shift_remove("수업명"); }
        if let Some(x) = no { o.insert("회원번호".into(), x.clone()); }
        o.insert("이름".into(), name);
        o.insert("전화번호".into(), match m { Some(m) if !js::truthy_k(m, "수신거부") => if js::truthy_k(m, "전화번호") { m["전화번호"].clone() } else { json!("") }, _ => json!("") });
        o.insert("수신거부".into(), json!(m.map(|m| js::truthy_k(m, "수신거부")).unwrap_or(false)));
        o.insert("번호있음".into(), json!(m.map(|m| js::truthy_k(m, "전화번호")).unwrap_or(false)));
        o.insert("번호오류".into(), m.and_then(|m| m.get("번호오류").filter(|v| js::truthy(v)).cloned()).unwrap_or(Value::Null));
        roll.push(Value::Object(o));
    }
    roll.sort_by(|a, b| js::locale_cmp(&js::tpl(a, "수업명"), &js::tpl(b, "수업명")).then_with(|| js::locale_cmp(&js::tpl(a, "이름"), &js::tpl(b, "이름"))));

    let pend = if snap.is_some() { json!(st.get("삭제대기").and_then(|v| v.as_object()).map(|m| m.len()).unwrap_or(0)) } else { Value::Null };
    Ok(json!({
        "마지막동기화": start, "건수": today_joined.len(), "후보수": cands.len(), "미상": uniq,
        "받은건수": raw.len(), "누적건수": all.len(),
        "삭제대기수": pend,
        "개입오류": iv_err,
        "후보": cands, "결합": today_joined, "명단": roll, "명부요약": summary,
        "번호오류": roster.errors, "명부보정": fixed_v, "명부중복": lk.dup, "명부경고": warns,
    }))
}

/// 발송후보
pub fn candidates(_conf: &Value, joined: &[Value], roster: &Roster, st: &Value, iv: &Intervention) -> Vec<Value> {
    let today = js::kst_today();
    let empty = js::obj();
    joined.iter()
        .filter(|r| eq_str(r, "날짜", &today) && eq_str(r, "상태", "결석") && !js::truthy_k(r, "결석계"))
        .map(|r| {
            let m = roster.get(&no_str(r.get("회원번호"))).unwrap_or(&empty);
            let k = state::send_key(r);
            let mut o = r.as_object().unwrap().clone();
            let refuse = js::truthy_k(m, "수신거부");
            o.insert("전화번호".into(), if refuse { json!("") } else { m.get("전화번호").filter(|v| js::truthy(v)).cloned().unwrap_or(json!("")) });
            o.insert("번호오류".into(), m.get("번호오류").filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null));
            o.insert("수신거부".into(), json!(refuse));
            let base = if js::truthy_k(r, "기록시각") { r["기록시각"].clone() }
                else { st.get("처음본시각").and_then(|m| m.get(&k)).filter(|v| js::truthy(v)).cloned().unwrap_or(Value::Null) };
            o.insert("기준시각".into(), base);
            o.insert("이미보냄".into(), json!(state::has(st, "보낸것", &k)));
            o.insert("개입있음".into(), json!(iv.set.contains(&k)));
            o.insert("개입내용".into(), iv.summary.get(&k).cloned().unwrap_or(Value::Null));
            Value::Object(o)
        })
        .filter(|c| !js::truthy_k(c, "수신거부"))
        .collect()
}

/// 문구만들기
pub fn make_text(conf: &Value, c: &Value, tmpl: Option<&str>) -> anyhow::Result<String> {
    let t = match tmpl.filter(|s| !s.is_empty()) {
        Some(t) => t.to_string(),
        None => match js::path(conf, &["문자", "기본문구"]) {
            Some(Value::String(s)) => s.clone(),
            Some(v) if js::truthy(v) => anyhow::bail!("(conf.문자.기본문구 || 틀).replaceAll is not a function"),
            _ => anyhow::bail!("Cannot read properties of undefined (reading 'replaceAll')"),
        },
    };
    let org = js::path(conf, &["기관", "이름"]).map(js::to_str).unwrap_or_else(|| "undefined".into());
    Ok(t.replace("{기관}", &org).replace("{이름}", &js::tpl(c, "이름")).replace("{수업}", &js::tpl(c, "수업명")))
}

/// 삭제대기목록
pub async fn pending_list(conf: &Value) -> anyhow::Result<Vec<Value>> {
    let st = state::read(conf).await?;
    let mut l: Vec<Value> = st.get("삭제대기").and_then(|v| v.as_object()).map(|m| m.iter().map(|(k, v)| {
        let mut o = Obj::new();
        o.insert("키".into(), json!(k));
        if let Some(vo) = v.as_object() { for (a, b) in vo { o.insert(a.clone(), b.clone()); } }
        Value::Object(o)
    }).collect()).unwrap_or_default();
    l.sort_by(att_order);
    Ok(l)
}

/// 지난삭제확정
pub async fn confirm_deletes(conf: &Value, keys: Option<&[String]>) -> anyhow::Result<Value> {
    let mut st = state::read(conf).await?;
    let mut q = st.get("삭제대기").and_then(|v| v.as_object()).cloned().unwrap_or_default();
    let chosen: Vec<String> = match keys { Some(k) => k.to_vec(), None => q.keys().cloned().collect() };
    let chosen: Vec<String> = { let mut seen = HashSet::new(); chosen.into_iter().filter(|k| q.get(k).map(js::truthy).unwrap_or(false) && seen.insert(k.clone())).collect() };
    if chosen.is_empty() { return Ok(json!({"지운수": 0, "남은대기": q.len()})); }
    let set: HashSet<String> = chosen.iter().cloned().collect();
    let mut deleted = 0usize;
    let mut keep = |r: &Value| {
        let id = js::s_truthy(r, "수업ID").trim().to_string();
        if !id.is_empty() && set.contains(&server::att_key(&id, &js::tpl(r, "날짜"), &no_str(r.get("회원번호")))) { deleted += 1; return false; }
        true
    };
    store::merge_write(&store::at(conf, "출결_실명.csv"), &ATT_COLS, vec![], &state::send_key, Some(&att_order), None, Some(&mut keep)).await?;
    for k in &chosen {
        let sk = state::send_key(&q[k]);
        if let Some(Value::Object(m)) = st.get_mut("처음본시각") { m.shift_remove(&sk); }
        q.shift_remove(k);
    }
    let left = q.len();
    st.as_object_mut().unwrap().insert("삭제대기".into(), Value::Object(q));
    state::write(conf, &st).await?;
    Ok(json!({"지운수": deleted, "남은대기": left}))
}

/// 지난삭제미루기
pub async fn postpone_deletes(conf: &Value) -> anyhow::Result<Value> {
    let mut st = state::read(conf).await?;
    st.as_object_mut().unwrap().insert("삭제대기미룸".into(), json!(js::now_iso()));
    state::write(conf, &st).await?;
    Ok(json!({"남은대기": st.get("삭제대기").and_then(|v| v.as_object()).map(|m| m.len()).unwrap_or(0)}))
}
