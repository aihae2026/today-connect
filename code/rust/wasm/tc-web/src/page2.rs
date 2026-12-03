//! W16 2차 — index.html 의 업무 로직(표 붙여넣기·명단·전화 명부·결석자 발송 대상·[오늘의 확인] 목록·내려받기 표·
//! 수업 불러오기·저장 묶음·간격 설정·시연 명단)과 HTML 문자열 생성(esc 규칙 바이트 동일).
//! 경계는 callU(undefined 보존). 전역(CLASSES·PHONES·IV·TERM_CAL…)과 브라우저 값(Date.now·Date.parse·localeCompare)은 래퍼가 넘긴다.
use crate::js::{self, escv, jget, jidx, jtrim, nullish, to_js_string as jstr, truthy, JsTrim};
use crate::{page, xlsx};
use serde_json::{json, Map, Value};

type R = Result<Value, String>;
fn arr(v: &Value) -> &[Value] {
    v.as_array().map(|a| a.as_slice()).unwrap_or(&[])
}
fn or_empty_str(v: &Value) -> String {
    if truthy(v) {
        jstr(v)
    } else {
        String::new()
    }
}
/// v || "" (값 그대로)
fn or_empty(v: &Value) -> Value {
    if truthy(v) {
        v.clone()
    } else {
        json!("")
    }
}
fn is_js_ws(c: char) -> bool {
    js::is_js_ws(c)
}
fn strip_ws(s: &str) -> String {
    s.chars().filter(|c| !is_js_ws(*c)).collect()
}

/* ── 표 자르기 ── */
#[derive(Clone, Copy)]
pub enum Sep {
    Tab,
    Comma,
    Ws2,
}
fn sep_of(v: &Value) -> Sep {
    match v.as_str() {
        Some("\t") => Sep::Tab,
        Some(",") => Sep::Comma,
        _ => Sep::Ws2,
    }
}
fn split_by(l: &str, sep: Sep) -> Vec<String> {
    match sep {
        Sep::Tab => l.split('\t').map(String::from).collect(),
        Sep::Comma => l.split(',').map(String::from).collect(),
        Sep::Ws2 => {
            let c: Vec<char> = l.chars().collect();
            let mut out = vec![];
            let mut cur = String::new();
            let mut i = 0;
            while i < c.len() {
                if is_js_ws(c[i]) {
                    let mut j = i;
                    while j < c.len() && is_js_ws(c[j]) {
                        j += 1;
                    }
                    if j - i >= 2 {
                        out.push(std::mem::take(&mut cur));
                        i = j;
                        continue;
                    }
                }
                cur.push(c[i]);
                i += 1;
            }
            out.push(cur);
            out
        }
    }
}
/// cut(l) = l.split(sep).map(s => s.trim().replace(/^"|"$/g,""))
pub fn cut(l: &str, sep: Sep) -> Vec<String> {
    split_by(l, sep)
        .iter()
        .map(|s| {
            let t = jtrim(s);
            let t = t.strip_prefix('"').unwrap_or(t);
            t.strip_suffix('"').unwrap_or(t).to_string()
        })
        .collect()
}
pub struct Table {
    lines: Vec<String>,
    sep: Sep,
    head: Vec<String>,
}
pub fn split_table(raw: &str) -> Result<Table, Value> {
    let body = raw.strip_prefix('\u{feff}').unwrap_or(raw).replace('\r', "");
    let lines: Vec<String> = body.split('\n').map(|l| jtrim(l).to_string()).filter(|l| !l.is_empty()).collect();
    if lines.len() < 2 {
        return Err(json!({ "error": "머리글 1줄 + 데이터 1줄 이상이 필요합니다." }));
    }
    let sep = if lines[0].contains('\t') {
        Sep::Tab
    } else if lines[0].contains(',') {
        Sep::Comma
    } else {
        Sep::Ws2
    };
    let head = cut(&lines[0], sep).iter().map(|h| strip_ws(h).to_lowercase()).collect();
    Ok(Table { lines, sep, head })
}
/// matchHeads(head, alias) → [(키, 첨자)] (삽입 순서)
pub fn match_heads(head: &[String], alias: &Value) -> Vec<(String, usize)> {
    let mut idx: Vec<(String, usize)> = vec![];
    let Some(m) = alias.as_object() else { return idx };
    for (key, names) in m {
        let lower: Vec<String> = arr(names).iter().map(|n| jstr(n).to_lowercase()).collect();
        let used = |idx: &Vec<(String, usize)>, j: usize| idx.iter().any(|(_, x)| *x == j);
        let mut i = head.iter().position(|h| lower.iter().any(|n| n == h));
        if i.is_none() {
            i = head.iter().enumerate().position(|(j, h)| !used(&idx, j) && lower.iter().any(|n| h.contains(n.as_str())));
        }
        if let Some(i) = i {
            if !used(&idx, i) {
                if let Some(e) = idx.iter_mut().find(|(k, _)| k == key) {
                    e.1 = i;
                } else {
                    idx.push((key.clone(), i));
                }
            }
        }
    }
    idx
}
fn idx_obj(idx: &[(String, usize)]) -> Value {
    Value::Object(idx.iter().map(|(k, i)| (k.clone(), json!(i))).collect())
}
fn ix(idx: &[(String, usize)], k: &str) -> Option<usize> {
    idx.iter().find(|(kk, _)| kk == k).map(|x| x.1)
}
pub fn looks_like_roster(head: &[String]) -> bool {
    head.iter().any(|h| ["회원번호", "회원no", "memberno", "member_no"].contains(&h.as_str())) && head.iter().any(|h| ["이름", "성명", "회원명", "참여자명"].contains(&h.as_str()))
}
pub fn looks_like_classes(head: &[String]) -> bool {
    head.iter().any(|h| ["정원", "정원수", "cap", "capacity"].contains(&h.as_str())) || head.iter().any(|h| ["요일", "day"].contains(&h.as_str()))
}
fn heads_of(v: &Value) -> Vec<String> {
    arr(v).iter().map(jstr).collect()
}
fn all_ascii_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}
fn bad3(bad: &[String]) -> String {
    bad.iter().take(3).cloned().collect::<Vec<_>>().join(" / ")
}
pub fn parse_table(raw: &str, alias: &Value) -> Value {
    let t = match split_table(raw) {
        Ok(t) => t,
        Err(e) => return e,
    };
    if looks_like_roster(&t.head) && !looks_like_classes(&t.head) {
        return json!({ "error": "이 표는 참여자 명단으로 보입니다(회원번호·이름 열). 수업이 아니라 사람을 넣으시려면 같은 탭 아래 [② 수업별 참여자 명단] 칸에 넣으십시오." });
    }
    let idx = match_heads(&t.head, alias);
    let Some(iname) = ix(&idx, "name") else {
        return json!({ "error": format!("수업명 열을 찾지 못했습니다. 머리글에 '프로그램' 또는 '수업명'이 있어야 합니다. (읽은 머리글: {})", t.head.join(" · ")) });
    };
    let mut out = vec![];
    let mut bad: Vec<String> = vec![];
    for (n, l) in t.lines.iter().enumerate().skip(1) {
        let v = cut(l, t.sep);
        let name = v.get(iname).map(|s| jtrim(s).to_string()).unwrap_or_default();
        if name.is_empty() || all_ascii_digits(&name) {
            continue;
        }
        let cell = |k: &str| ix(&idx, k).and_then(|i| v.get(i)).map(|s| jtrim(s).to_string()).unwrap_or_default();
        let num = |k: &str| -> Option<Value> {
            let d: String = cell(k).chars().filter(|c| c.is_ascii_digit()).collect();
            if d.is_empty() {
                return None;
            }
            let f: f64 = d.parse().ok()?;
            if f.is_finite() {
                Some(js::num(f))
            } else {
                None
            }
        };
        let row_no = n + 1;
        let cap = if ix(&idx, "cap").is_some() { num("cap") } else { None };
        let Some(cap) = cap else {
            bad.push(format!("{}행 \"{}\" — 정원 없음", row_no, name));
            continue;
        };
        let d0 = if ix(&idx, "day").is_some() { cell("day") } else { String::new() };
        let d1 = d0.strip_suffix("요일").unwrap_or(&d0);
        let day = js::slice16(d1, 0, 1);
        if day.is_empty() || !"월화수목금토일".contains(day.as_str()) {
            bad.push(format!("{}행 \"{}\" — 요일 인식 실패", row_no, name));
            continue;
        }
        let time = if ix(&idx, "time").is_some() { cell("time").replace(['~', '〜'], "-") } else { String::new() };
        let mut rec = Map::new();
        rec.insert("name".into(), json!(name));
        rec.insert("day".into(), json!(day));
        rec.insert("time".into(), json!(time));
        rec.insert("cap".into(), cap);
        if ix(&idx, "id").is_some() && !cell("id").is_empty() {
            rec.insert("id".into(), json!(cell("id")));
        }
        for k in ["enr", "wait"] {
            if ix(&idx, k).is_some() {
                if let Some(x) = num(k) {
                    rec.insert(k.into(), x);
                }
            }
        }
        for k in ["place", "tch", "mgr"] {
            if ix(&idx, k).is_some() && !cell(k).is_empty() {
                rec.insert(k.into(), json!(cell(k)));
            }
        }
        out.push(Value::Object(rec));
    }
    if out.is_empty() {
        return json!({ "error": format!("읽을 수 있는 행이 없습니다. {}", bad3(&bad)) });
    }
    json!({ "rows": out, "skipped": bad, "cols": idx.iter().map(|(k, _)| k.clone()).collect::<Vec<_>>() })
}
pub fn parse_roster(raw: &str, alias: &Value) -> Value {
    let t = match split_table(raw) {
        Ok(t) => t,
        Err(e) => return e,
    };
    if looks_like_classes(&t.head) && !looks_like_roster(&t.head) {
        return json!({ "error": "이 표는 수업 표로 보입니다(정원·요일 열). 수업을 넣으시려면 이 탭 맨 위 [① 수업 데이터] 칸에 넣으십시오." });
    }
    let idx = match_heads(&t.head, alias);
    let has = |k: &str| ix(&idx, k).is_some();
    if !has("name") && !has("cls") && !has("memberNo") && t.head.join("").contains('\u{FFFD}') {
        return json!({ "error": "파일의 글자가 깨져 있습니다(한글 인코딩이 UTF-8 이 아닙니다). 엑셀에서 열어 '다른 이름으로 저장 → CSV UTF-8' 로 다시 저장해 주십시오." });
    }
    if !has("cls") && !has("classId") {
        return json!({ "error": format!("수업명 열을 찾지 못했습니다. 머리글에 '수업명' 이 있어야 합니다. (읽은 머리글: {})", t.head.join(" · ")) });
    }
    if !has("name") {
        return json!({ "error": format!("이름 열을 찾지 못했습니다. 머리글에 '이름' 이 있어야 합니다. (읽은 머리글: {})", t.head.join(" · ")) });
    }
    let mut out: Vec<Value> = vec![];
    let mut bad: Vec<String> = vec![];
    for (n, l) in t.lines.iter().enumerate().skip(1) {
        let v = cut(l, t.sep);
        let cell = |k: &str| ix(&idx, k).and_then(|i| v.get(i)).map(|s| jtrim(s).to_string()).unwrap_or_default();
        let (name, cls, class_id) = (cell("name"), cell("cls"), cell("classId"));
        if name.is_empty() && cls.is_empty() && class_id.is_empty() {
            continue;
        }
        let row_no = n + 1;
        if cls.is_empty() && class_id.is_empty() {
            bad.push(format!("{}행 \"{}\" — 수업명 없음", row_no, name));
            continue;
        }
        if name.is_empty() {
            bad.push(format!("{}행 {} — 이름 없음", row_no, if cls.is_empty() { &class_id } else { &cls }));
            continue;
        }
        out.push(json!({ "_row": row_no, "cls": cls, "classId": class_id, "memberNo": cell("memberNo"), "name": name }));
    }
    if out.is_empty() {
        return json!({ "error": format!("읽을 수 있는 행이 없습니다. {}", bad3(&bad)) });
    }
    let no_number = out.iter().filter(|r| r["memberNo"].as_str() == Some("")).count();
    json!({ "rows": out, "skipped": bad, "cols": idx.iter().filter(|(k, _)| k != "phone").map(|(k, _)| k.clone()).collect::<Vec<_>>(),
            "phoneIgnored": has("phone"), "noNumber": no_number })
}
pub fn parse_phones(raw: &str, alias: &Value, col_kr: &Value) -> Value {
    let t = match split_table(raw) {
        Ok(t) => t,
        Err(e) => return e,
    };
    let idx = match_heads(&t.head, alias);
    let has = |k: &str| ix(&idx, k).is_some();
    if !has("memberNo") && !has("phone") && t.head.join("").contains('\u{FFFD}') {
        return json!({ "error": "파일의 글자가 깨져 있습니다(한글 인코딩이 UTF-8 이 아닙니다). 엑셀에서 '다른 이름으로 저장 → CSV UTF-8' 로 다시 저장해 주십시오." });
    }
    if !has("memberNo") {
        return json!({ "error": format!("회원번호 열을 찾지 못했습니다. 머리글에 '회원번호' 가 있어야 합니다. (읽은 머리글: {})", t.head.join(" · ")) });
    }
    if !has("phone") {
        return json!({ "error": format!("전화번호 열을 찾지 못했습니다. 머리글에 '전화번호' 가 있어야 합니다. (읽은 머리글: {})", t.head.join(" · ")) });
    }
    let (mut rows, mut bad, mut dup) = (vec![], vec![], vec![]);
    let mut seen = std::collections::HashSet::new();
    for (n, l) in t.lines.iter().enumerate().skip(1) {
        let v = cut(l, t.sep);
        let cell = |k: &str| ix(&idx, k).and_then(|i| v.get(i)).map(|s| jtrim(s).to_string()).unwrap_or_default();
        let (no, nm, ph) = (cell("memberNo"), cell("name"), cell("phone"));
        if no.is_empty() && nm.is_empty() && ph.is_empty() {
            continue;
        }
        let row_no = n + 1;
        if no.is_empty() {
            bad.push(format!("{}행 {} — 회원번호 없음", row_no, if nm.is_empty() { &ph } else { &nm }));
            continue;
        }
        let c = page::phone_check(&json!(ph));
        let num = c["num"].as_str().unwrap_or("").to_string();
        if num.is_empty() {
            let why = c["why"].as_str().filter(|s| !s.is_empty()).unwrap_or("전화번호 없음");
            bad.push(format!("{}행 {} — {}", row_no, if nm.is_empty() { &no } else { &nm }, why));
            continue;
        }
        if !seen.insert(no.clone()) {
            dup.push(format!("{}행 회원번호 {} 중복", row_no, no));
            continue;
        }
        rows.push(json!({ "no": no, "nm": nm, "num": num }));
    }
    if rows.is_empty() {
        return json!({ "error": format!("읽을 수 있는 행이 없습니다. {}", bad3(&bad)) });
    }
    let cols: Vec<Value> = idx.iter().map(|(k, _)| { let kr = jget(col_kr, k); if truthy(kr) { kr.clone() } else { json!(k) } }).collect();
    json!({ "rows": rows, "bad": bad, "dup": dup, "cols": cols })
}
/// groupRoster(rows) — classes 는 CLASSES 의 [{id,name}]. 돌려줄 때 수업은 첨자(래퍼가 CLASSES[i] 로 되돌린다).
pub fn group_roster(rows: &Value, classes: &Value) -> Value {
    let norm = |v: &Value| -> String { strip_ws(&if nullish(v) { String::new() } else { jstr(v) }) };
    let cl = arr(classes);
    let by_id = |id: &Value| -> Option<usize> { cl.iter().rposition(|c| jget(c, "id") == id) };
    let by_name = |k: &str| -> Vec<usize> { cl.iter().enumerate().filter(|(_, c)| norm(jget(c, "name")) == k).map(|(i, _)| i).collect() };
    let mut groups: Vec<(Value, usize, Vec<Value>)> = vec![];
    let mut unknown: Vec<(Value, usize)> = vec![];
    let mut ambiguous: Vec<(Value, usize)> = vec![];
    let mut dup: Vec<String> = vec![];
    let mut seen = std::collections::HashSet::new();
    let bump = |m: &mut Vec<(Value, usize)>, k: Value| {
        if let Some(e) = m.iter_mut().find(|(kk, _)| *kk == k) {
            e.1 += 1;
        } else {
            m.push((k, 1));
        }
    };
    for r in arr(rows) {
        let cid = jget(r, "classId");
        let rcls = jget(r, "cls");
        let mut c = if truthy(cid) { by_id(cid) } else { None };
        if c.is_none() && truthy(rcls) {
            let hits = by_name(&norm(rcls));
            if hits.len() > 1 {
                bump(&mut ambiguous, rcls.clone());
                continue;
            }
            c = hits.first().copied();
        }
        let Some(ci) = c else {
            bump(&mut unknown, if truthy(rcls) { rcls.clone() } else { cid.clone() });
            continue;
        };
        let cobj = &cl[ci];
        let mno = jget(r, "memberNo");
        if truthy(mno) {
            let key = format!("{}|{}", jstr(jget(cobj, "id")), jstr(mno));
            if !seen.insert(key) {
                dup.push(format!("{}행 {} — 회원번호 {} 중복", jstr(jget(r, "_row")), jstr(jget(cobj, "name")), jstr(mno)));
                continue;
            }
        }
        let gid = jget(cobj, "id").clone();
        let m = json!({ "memberNo": mno, "name": jget(r, "name"), "_row": jget(r, "_row") });
        if let Some(g) = groups.iter_mut().find(|g| g.0 == gid) {
            g.2.push(m);
        } else {
            groups.push((gid, ci, vec![m]));
        }
    }
    json!({
        "groups": groups.into_iter().map(|(id, ci, ms)| json!([id, ci, ms])).collect::<Vec<_>>(),
        "unknown": unknown.into_iter().map(|(k, n)| json!([k, n])).collect::<Vec<_>>(),
        "ambiguous": ambiguous.into_iter().map(|(k, n)| json!([k, n])).collect::<Vec<_>>(),
        "dup": dup,
    })
}
/// memberKey(no) — 숫자만이면 앞자리 0 을 뗀다(한 자리는 남긴다).
pub fn member_key(no: &str) -> Option<String> {
    if !all_ascii_digits(no) {
        return None;
    }
    let t = no.trim_start_matches('0');
    Some(if t.is_empty() { "0".into() } else { t.to_string() })
}
struct Phones<'a> {
    map: &'a Map<String, Value>,
    norm: Vec<(String, Option<String>)>,
}
impl<'a> Phones<'a> {
    fn new(v: &'a Value) -> Phones<'a> {
        static EMPTY: std::sync::LazyLock<Map<String, Value>> = std::sync::LazyLock::new(Map::new);
        let map = v.as_object().unwrap_or(&EMPTY);
        let mut norm: Vec<(String, Option<String>)> = vec![];
        for no in map.keys() {
            let Some(k) = member_key(no) else { continue };
            if let Some(e) = norm.iter_mut().find(|e| e.0 == k) {
                e.1 = None;
            } else {
                norm.push((k, Some(no.clone())));
            }
        }
        Phones { map, norm }
    }
    /// phoneFor(memberNo) → {state, num, why}
    fn of(&self, member_no: &Value) -> Value {
        let raw = if nullish(member_no) { String::new() } else { jstr(member_no) };
        let raw = jtrim(&raw).to_string();
        if raw.is_empty() {
            return json!({ "state": "none", "num": "", "why": "회원번호가 없어 명부와 맞출 수 없습니다" });
        }
        let mut stored = self.map.get(&raw).filter(|v| !nullish(v));
        if stored.is_none() {
            if let Some(k) = member_key(&raw) {
                match self.norm.iter().find(|e| e.0 == k) {
                    Some((_, None)) => return json!({ "state": "bad", "num": "", "why": "명부에 같은 회원번호가 둘 이상입니다 — 명부를 고쳐 주십시오" }),
                    Some((_, Some(hit))) if !hit.is_empty() => stored = self.map.get(hit).filter(|v| !nullish(v)),
                    _ => {}
                }
            }
        }
        let Some(stored) = stored else { return json!({ "state": "none", "num": "", "why": "명부에 이 회원번호가 없습니다" }) };
        let c = page::phone_check(stored);
        if c["num"].as_str().map(|s| !s.is_empty()).unwrap_or(false) {
            json!({ "state": "ok", "num": c["num"], "why": null })
        } else {
            json!({ "state": "bad", "num": "", "why": c["why"] })
        }
    }
}
fn person_key(r: &Value) -> String {
    let m = jget(r, "memberNo");
    if truthy(m) {
        jstr(m)
    } else {
        format!("이름:{}", jstr(jget(r, "name")))
    }
}
/// absRows — classes: [{id,name,iso,rows:[{memberNo,name,hist}]}] (iso 는 래퍼가 c._iso || classDatesISO(c))
pub fn abs_rows(date: &str, classes: &Value, phones: &Value, auto: &Value) -> Value {
    let mut out = vec![];
    if date.is_empty() {
        return json!(out);
    }
    let ph = Phones::new(phones);
    for c in arr(classes) {
        let Some(i) = arr(jget(c, "iso")).iter().position(|d| d.as_str() == Some(date)) else { continue };
        for r in arr(jget(c, "rows")) {
            let h = jget(r, "hist");
            if jidx(h, i as f64).as_str() != Some("결석") {
                continue;
            }
            let p = ph.of(jget(r, "memberNo"));
            let key = format!("{}|{}|{}", date, jstr(jget(c, "id")), person_key(r));
            let a = jget(auto, &key);
            out.push(json!({
                "key": key, "clsId": jget(c, "id"), "cls": jget(c, "name"), "name": jget(r, "name"), "memberNo": or_empty(jget(r, "memberNo")), "date": date,
                "run": i > 0 && jidx(h, i as f64 - 1.0).as_str() == Some("결석"),
                "st": p["state"], "num": p["num"], "why": p["why"], "auto": if truthy(a) { a.clone() } else { Value::Null },
            }));
        }
    }
    json!(out)
}
pub fn free_rows(c: &Value, phones: &Value) -> Value {
    if !truthy(c) {
        return json!([]);
    }
    let ph = Phones::new(phones);
    json!(arr(jget(c, "rows")).iter().map(|r| {
        let p = ph.of(jget(r, "memberNo"));
        json!({ "key": format!("free|{}|{}", jstr(jget(c, "id")), person_key(r)), "clsId": jget(c, "id"), "cls": jget(c, "name"), "name": jget(r, "name"),
                "memberNo": or_empty(jget(r, "memberNo")), "st": p["state"], "num": p["num"], "why": p["why"] })
    }).collect::<Vec<_>>())
}
/// absMatchExcluded → [[행 key, excluded 첨자]]
pub fn abs_match_excluded(rows: &Value, excluded: &Value) -> Value {
    let mut out: Vec<(String, usize)> = vec![];
    for (ei, e) in arr(excluded).iter().enumerate() {
        if !truthy(e) {
            continue;
        }
        let cand: Vec<&Value> = arr(rows)
            .iter()
            .filter(|r| {
                let k = jstr(jget(r, "key"));
                !out.iter().any(|(kk, _)| *kk == k)
                    && or_empty_str(jget(r, "memberNo")) == or_empty_str(jget(e, "회원번호"))
                    && (!truthy(jget(e, "수업ID")) || jget(r, "clsId") == jget(e, "수업ID"))
                    && (!truthy(jget(e, "날짜")) || jget(r, "date") == jget(e, "날짜"))
            })
            .collect();
        let r = if jget(e, "코드").as_str() == Some("DUP_IN_REQUEST") { cand.last() } else { cand.first() };
        if let Some(r) = r {
            let k = jstr(jget(r, "key"));
            if let Some(x) = out.iter_mut().find(|(kk, _)| *kk == k) {
                x.1 = ei;
            } else {
                out.push((k, ei));
            }
        }
    }
    json!(out.into_iter().map(|(k, i)| json!([k, i])).collect::<Vec<_>>())
}
fn ci_has(m: &str, pats: &[&str]) -> bool {
    let l = m.to_ascii_lowercase();
    pats.iter().any(|p| l.contains(&p.to_ascii_lowercase()))
}
fn has(m: &str, pats: &[&str]) -> bool {
    pats.iter().any(|p| m.contains(p))
}
pub fn sms_what_to_do(msg: &Value) -> &'static str {
    let m = or_empty_str(msg);
    if ci_has(&m, &["HTTP 401", "HTTP 403", "authenticat", "Signature", "signature"]) {
        return "Access Key · Secret Key 가 맞지 않습니다(앞뒤 공백·줄바꿈이 섞여도 이렇게 됩니다). SENS 콘솔 › 마이페이지 › 인증키 관리에서 값을 다시 복사해 위 네 칸을 채워 [저장] 하십시오.";
    }
    if has(&m, &["3023", "발신번호", "사전등록"]) {
        return "이 발신번호가 SENS 콘솔에 사전등록·승인되지 않았습니다. SENS 콘솔 › 발신번호 등록에서 승인 상태를 확인하십시오(서류 심사에 1~3영업일 걸립니다). 승인된 번호로 바꾸어 다시 저장하셔도 됩니다.";
    }
    if has(&m, &["HTTP 404", "서비스 ID", "ncp:sms"]) {
        return "서비스 ID 가 이 계정의 것이 아닐 수 있습니다. SENS 콘솔 › 프로젝트에서 ncp:sms:kr:… 값을 다시 복사해 넣으십시오.";
    }
    if has(&m, &["3012", "스팸"]) {
        return "통신사가 스팸으로 막았습니다. 문구에서 링크·특수문자·반복 문구를 줄이고 다시 보내 주십시오.";
    }
    if has(&m, &["3001", "가입자", "수신번호"]) {
        return "받는 번호가 없는 번호입니다. [회원 연락처 명부]에서 그 분의 번호를 고쳐 주십시오.";
    }
    if ci_has(&m, &["네트워크", "timeout", "Timeout", "abort"]) {
        return "네이버 클라우드에 연결하지 못했습니다. 잠시 뒤 다시 [발송]을 눌러 주십시오 — 이번에는 한 통도 나가지 않았습니다.";
    }
    if has(&m, &["SENS_KEK", "봉투 암호", "열쇠"]) {
        return "서버 설정(봉투 암호 열쇠) 문제입니다 — 담당자가 아무리 다시 넣어도 되지 않습니다. 배포 관리자에게 이 문구를 그대로 전해 주십시오.";
    }
    if has(&m, &["HTTP 5", "담당자에게 알려"]) {
        return "서버 쪽 문제입니다. 잠시 뒤 다시 시도하시고, 계속되면 배포 관리자에게 이 문구를 그대로 전해 주십시오.";
    }
    if has(&m, &["자격이 등록되지"]) {
        return "위 [발송 자격]에 이 기관의 SENS 키 네 칸을 채워 [저장] 하십시오.";
    }
    "이 문구를 그대로 배포 관리자에게 전해 주시면 원인을 찾을 수 있습니다."
}
/* ── [오늘의 확인] ── */
/// vAbsences — 정렬 전(정렬은 localeCompare 라 래퍼가 한다)
pub fn v_absences(classes: &Value, span: f64) -> Value {
    let mut out = vec![];
    for c in arr(classes) {
        let iso = if truthy(jget(c, "_iso")) { jget(c, "_iso").clone() } else { json!([]) };
        let lab = if truthy(jget(c, "dates")) { jget(c, "dates").clone() } else { json!([]) };
        let cur = js::to_number(jget(c, "cur"));
        let from = if cur.is_nan() { f64::NAN } else { (cur - (span - 1.0)).max(0.0) };
        let rows = jget(c, "rows");
        for r in if truthy(rows) { arr(rows) } else { &[] } {
            let h = if truthy(jget(r, "hist")) { jget(r, "hist").clone() } else { json!([]) };
            let mut i = from;
            while i <= cur {
                if jidx(&h, i).as_str() == Some("결석") {
                    let l = or_empty_str(jidx(&lab, i));
                    out.push(json!({ "nm": jget(r, "name"), "memberNo": or_empty(jget(r, "memberNo")), "classId": jget(c, "id"), "className": jget(c, "name"),
                        "date": or_empty(jidx(&iso, i)), "dateLabel": or_empty(jidx(&lab, i)),
                        "meta": format!("{} {} 결석", jstr(jget(c, "name")), l), "run": jidx(&h, i - 1.0).as_str() == Some("결석") }));
                }
                i += 1.0;
            }
        }
    }
    json!(out)
}
/// vByPerson → [{nm, memberNo, rows:[첨자], cls:[…], days:[…], runs}]
pub fn v_by_person(list: &Value) -> Value {
    let mut per: Vec<(Value, Value, Vec<usize>, Vec<Value>, Vec<Value>, u64)> = vec![];
    for (i, v) in arr(list).iter().enumerate() {
        let m = jget(v, "memberNo");
        if !truthy(m) {
            continue;
        }
        let p = match per.iter().position(|p| p.0 == *m) {
            Some(k) => k,
            None => {
                per.push((m.clone(), jget(v, "nm").clone(), vec![], vec![], vec![], 0));
                per.len() - 1
            }
        };
        let p = &mut per[p];
        p.2.push(i);
        let c = jget(v, "classId").clone();
        if !p.3.contains(&c) {
            p.3.push(c);
        }
        let d = jget(v, "date").clone();
        if !p.4.contains(&d) {
            p.4.push(d);
        }
        if truthy(jget(v, "run")) {
            p.5 += 1;
        }
    }
    json!(per.into_iter().map(|(m, nm, rows, cls, days, runs)| json!({ "nm": nm, "memberNo": m, "rows": rows, "cls": cls, "days": days, "runs": runs })).collect::<Vec<_>>())
}
fn kst_ymdhm(t: &Value) -> String {
    page::ymdhm_kst(t)
}
/// vExportRows — list(정렬된 vAbsences)·ivs(행마다 IV 기록 [{action,pending,by,reasons,t}])
pub fn v_export_rows(list: &Value, ivs: &Value, alias: &Value, scope: &Value, span: &Value, now: f64) -> Value {
    let mut rows = vec![json!(["날짜", "수업", "회원번호", "이름", "상태", "조치", "사유", "기록시각", "기록자"])];
    let mut cls: Vec<Value> = vec![];
    let mut done = 0;
    let l = arr(list);
    for (k, v) in l.iter().enumerate() {
        let c = jget(v, "classId").clone();
        if !cls.contains(&c) {
            cls.push(c);
        }
        let items = arr(jidx(ivs, k as f64));
        if !items.is_empty() {
            done += 1;
        }
        let state = if !items.is_empty() { "확인완료" } else if truthy(jget(v, "run")) { "연속 결석" } else { "확인 필요" };
        let head = vec![or_empty(jget(v, "date")), or_empty(jget(v, "className")), or_empty(jget(v, "memberNo")), or_empty(jget(v, "nm")), json!(state)];
        if items.is_empty() {
            let mut h = head.clone();
            h.extend([json!(""), json!(""), json!(""), json!("")]);
            rows.push(Value::Array(h));
            continue;
        }
        for it in items {
            let _ = alias;
            let act = format!("{}{}", jstr(jget(it, "label")), if truthy(jget(it, "pending")) { " (저장 중)" } else { "" });
            let by = or_empty_str(jget(it, "by"));
            let who = by.split('@').next().unwrap_or("").to_string();
            let rs = jget(it, "reasons");
            let reasons = if truthy(rs) { arr(rs).iter().map(|x| if nullish(x) { String::new() } else { jstr(x) }).collect::<Vec<_>>().join(", ") } else { String::new() };
            let mut h = head.clone();
            h.extend([json!(act), json!(reasons), json!(kst_ymdhm(jget(it, "t"))), json!(who)]);
            rows.push(Value::Array(h));
        }
    }
    let total = l.len();
    let sum = json!([
        ["내려받은 시각(KST)", kst_ymdhm(&json!(now))],
        ["기관", scope],
        ["훑은 범위", format!("최근 {}회차", jstr(span))],
        ["총 결석", total],
        ["확인완료", done],
        ["미확인", total - done],
        ["수업 수", cls.len()]
    ]);
    json!({ "sheets": [{ "name": "확인목록", "rows": rows }, { "name": "요약", "rows": sum }], "total": total })
}
/* ── 수업 불러오기·저장 묶음 ── */
/// _buildClassesFromData(list, rosterOf) — rosters 는 래퍼가 list 순서대로 rosterOf(cls.id) || [] 를 부른 결과
pub fn build_classes(list: &Value, rosters: &Value, today: &str, cal: &Value, sheet_cols: usize, cur_col: &Value) -> R {
    let mut loaded = vec![];
    for (ci, cls) in arr(list).iter().enumerate() {
        let roster = arr(jidx(rosters, ci as f64));
        let dates = page::class_dates(cls, today, cal, sheet_cols);
        let iso = page::class_dates_iso(cls, today, cal, sheet_cols);
        let col_of = |d: &Value| -> Option<usize> { d.as_str().and_then(|d| iso.iter().rposition(|x| x == d)) };
        let mut o = cls.as_object().cloned().unwrap_or_default();
        o.insert("cur".into(), cur_col.clone());
        o.insert("dates".into(), json!(dates));
        o.insert("_iso".into(), json!(iso));
        let time = jget(cls, "time");
        let t = if truthy(time) { jstr(time) } else { String::new() };
        o.insert("start".into(), json!(t.split('-').next().unwrap_or("")));
        let enr = jget(cls, "enr");
        o.insert("enr".into(), if !roster.is_empty() { json!(roster.len()) } else if truthy(enr) { enr.clone() } else { json!(0) });
        let mut rows = vec![];
        for m in roster {
            let mut hist = vec![json!(""); sheet_cols];
            let mut hist_all = Map::new();
            let mut hist_at = Map::new();
            let h = jget(m, "history");
            for hh in if truthy(h) { arr(h) } else { &[] } {
                if hh.is_null() {
                    return Err("Cannot read properties of null (reading 'sessionDate')".into());
                }
                let sd = jget(hh, "sessionDate");
                if truthy(hh) && truthy(sd) {
                    hist_all.insert(jstr(sd), or_empty(jget(hh, "status")));
                    hist_at.insert(jstr(sd), or_empty(jget(hh, "recordedAt")));
                }
                if let Some(k) = col_of(sd) {
                    hist[k] = or_empty(jget(hh, "status"));
                }
            }
            if !iso.iter().any(|x| x == today) {
                if let Some(v) = hist_all.get(today) {
                    if hist.len() <= sheet_cols {
                        hist.resize(sheet_cols + 1, Value::Null);
                    }
                    hist[sheet_cols] = v.clone();
                }
            }
            rows.push(json!({ "name": jget(m, "name"), "tail": or_empty(jget(m, "phoneTail")), "memberNo": jget(m, "memberNo"), "hist": hist, "histAll": hist_all, "histAt": hist_at }));
        }
        o.insert("rows".into(), json!(rows));
        loaded.push(Value::Object(o));
    }
    Ok(json!(loaded))
}
pub fn class_commit_payload(classes: &Value) -> Value {
    json!(arr(classes).iter().map(|c| {
        let mut o = Map::new();
        for k in ["id", "name", "day", "time", "place", "tch", "mgr", "cap"] {
            o.insert(k.into(), jget(c, k).clone());
        }
        let rc = jget(c, "recurrence");
        o.insert("recurrence".into(), if truthy(rc) { rc.clone() } else { json!("weekly") });
        o.insert("anchorDate".into(), or_empty(jget(c, "anchorDate")));
        if let Some(u) = jget(c, "updatedAt").as_str() {
            if !u.is_empty() && !js::is_undef(jget(c, "updatedAt")) && js::special_num(jget(c, "updatedAt")).is_none() {
                o.insert("baseUpdatedAt".into(), json!(u));
            }
        }
        Value::Object(o)
    }).collect::<Vec<_>>())
}
pub fn wb_is_blank_template(sheets: &Value) -> bool {
    let Some(s) = sheets.as_array() else { return false };
    let pairs: xlsx::Sheets = s.iter().filter_map(|p| Some((xlsx::sv(p.get(0)?), p.get(1)?.as_array().cloned().unwrap_or_default()))).collect();
    [(xlsx::SH_CLS, &xlsx::HD_CLS[..]), (xlsx::SH_MEM, &xlsx::HD_MEM[..]), (xlsx::SH_ATT, &xlsx::HD_ATT[..])]
        .iter()
        .all(|(n, hd)| xlsx::sheet_has(&pairs, n) && xlsx::sheet_objs(xlsx::sheet_get(&pairs, n), hd).is_empty())
}
pub fn pc_migrate_note_text(m: &Value, error: &Value) -> String {
    if truthy(error) {
        return format!("연결은 했지만 예전에 직접 연결했던 폴더의 파일은 옮기지 못했습니다({}). 어느 쪽 파일도 덮어쓰지 않았습니다.", jstr(error));
    }
    let join = |v: &Value| arr(v).iter().map(|x| if nullish(x) { String::new() } else { jstr(x) }).collect::<Vec<_>>().join(", ");
    let mut parts = vec![];
    if !arr(jget(m, "copied")).is_empty() {
        parts.push(format!("예전에 직접 연결했던 폴더의 {} 을 PC 폴더로 복사했습니다(옛 폴더 파일은 그대로).", join(jget(m, "copied"))));
    }
    if !arr(jget(m, "differ")).is_empty() {
        parts.push(format!("{} 은 PC 폴더에 같은 이름의 다른 파일이 있어 옮기지 않았습니다 — 어느 쪽도 덮어쓰지 않았으니 필요하면 옛 폴더에서 직접 확인해 주세요.", join(jget(m, "differ"))));
    }
    parts.join(" ")
}
pub fn hist_on_date(row: &Value, iso: &Value) -> Value {
    if !truthy(row) || !truthy(jget(row, "histAll")) {
        return json!("");
    }
    let v = jget(jget(row, "histAll"), &jstr(iso));
    or_empty(v)
}
pub fn normalize_spacing(value: &Value, rules: &Value) -> Value {
    let mut o = Map::new();
    for (key, r) in rules.as_object().into_iter().flatten() {
        let (min, max, fb) = (js::to_number(jidx(r, 0.0)), js::to_number(jidx(r, 1.0)), jidx(r, 2.0).clone());
        let raw = if nullish(value) { &*js::UNDEF } else { jget(value, key) };
        let n = if js::is_num(raw) { js::to_number(raw) } else if raw.as_str().map(|s| !js::is_undef(raw) && !s.jt().is_empty()).unwrap_or(false) { js::to_number(raw) } else { f64::NAN };
        o.insert(key.clone(), if n.is_finite() { js::num(min.max(max.min(js::js_round(n)))) } else { fb });
    }
    Value::Object(o)
}
pub fn spacing_preset_name(values: &Value, presets: &Value, rules: &Value) -> Value {
    let keys: Vec<&String> = rules.as_object().map(|m| m.keys().collect()).unwrap_or_default();
    let eq = |a: &Value, b: &Value| -> bool { js::is_num(a) && js::is_num(b) && js::to_number(a) == js::to_number(b) || (!js::is_num(a) && a == b) };
    for (k, p) in presets.as_object().into_iter().flatten() {
        if keys.iter().all(|key| eq(jget(p, key), jget(values, key))) {
            return json!(k);
        }
    }
    json!("custom")
}
/// hash(str) — FNV-1a(코드포인트마다 첫 UTF-16 단위)
pub fn hash(s: &str) -> u32 {
    let mut h: u32 = 2166136261;
    for c in s.chars() {
        let u = if js::is_lone_marker(c) { c as u32 - js::LONE_BASE + 0xD800 } else if (c as u32) > 0xFFFF { 0xD800 + ((c as u32 - 0x10000) >> 10) } else { c as u32 };
        h ^= u;
        h = h.wrapping_mul(16777619);
    }
    h
}
pub fn make_roster(cls: &Value, surname: &Value, given: &Value, sheet_cols: usize) -> Value {
    let mut s: u32 = hash(&jstr(jget(cls, "id")));
    if s == 0 {
        s = 1;
    }
    let mut rnd = move || {
        s ^= s << 13;
        s ^= ((s as i32) >> 17) as u32;
        s ^= s << 5;
        s as f64 / 4294967296.0
    };
    let (sn, gv) = (arr(surname), arr(given));
    let pick = |a: &[Value], r: f64| -> String { jstr(jidx(&Value::Array(a.to_vec()), (r * a.len() as f64).floor())) };
    let enr = js::to_number(jget(cls, "enr"));
    let cur = jget(cls, "cur");
    let curn = js::to_number(cur);
    let mut seen = std::collections::HashSet::new();
    let mut out = vec![];
    let mut i = 0f64;
    while i < enr {
        let mut guard = 0;
        let mut nm;
        loop {
            nm = format!("{}{}", pick(sn, rnd()), pick(gv, rnd()));
            if !(seen.contains(&nm) && { guard += 1; guard < 80 }) {
                break;
            }
        }
        seen.insert(nm.clone());
        let tail = js::slice16(&js::num_str(1000.0 + (rnd() * 8999.0).floor()), 0, 4);
        let mut hist = vec![];
        for j in 0..sheet_cols {
            let jf = j as f64;
            if !nullish(cur) && jf > curn {
                hist.push("");
                continue;
            }
            let r = rnd();
            if js::is_num(cur) && jf == curn && r < 0.18 {
                hist.push("");
                continue;
            }
            hist.push(if r < 0.78 { "출석" } else if r < 0.93 { "결석" } else { "공결" });
        }
        out.push(json!({ "name": nm, "tail": tail, "hist": hist }));
        i += 1.0;
    }
    json!(out)
}
/// paperAttendanceColumns(c) — iso·rangeAllowed·bounds·todayCol 은 래퍼가 넘긴다
pub fn paper_attendance_columns(c: &Value, iso: &Value, range_allowed: bool, bounds: &Value, today_col: &Value, cal: &Value) -> Value {
    let iso_cols = arr(iso);
    let col_of = |d: &str| -> Option<usize> { iso_cols.iter().rposition(|x| truthy(x) && x.as_str() == Some(d)) };
    if range_allowed {
        let (f, t) = (jstr(jget(bounds, "from")), jstr(jget(bounds, "to")));
        let cols: Vec<Value> = xlsx::schedule_dates_between(c, &f, &t, cal)
            .into_iter()
            .map(|d| json!({ "iso": d, "j": col_of(&d), "label": page::sheet_date_label(&json!(d)) }))
            .collect();
        return json!({ "bounds": bounds, "columns": cols });
    }
    let dates = jget(c, "dates");
    let cols: Vec<Value> = iso_cols
        .iter()
        .enumerate()
        .map(|(k, d)| {
            let lab = jidx(dates, k as f64);
            let label = if truthy(lab) { lab.clone() } else if truthy(d) { json!(page::sheet_date_label(d)) } else { json!("—") };
            json!({ "iso": or_empty(d), "j": k, "label": label })
        })
        .filter(|col| truthy(&col["iso"]))
        .collect();
    if !cols.is_empty() {
        return json!({ "bounds": null, "columns": cols });
    }
    if truthy(today_col) {
        let ti = jget(today_col, "iso");
        return json!({ "bounds": null, "columns": [{ "iso": ti, "j": jget(today_col, "j"), "label": page::sheet_date_label(ti) }] });
    }
    json!({ "bounds": null, "columns": [] })
}

/* ── HTML 문자열 ── */
pub fn v_group_head(title: &Value, note: &Value, cls: &Value) -> String {
    format!(
        "<div class=\"grp{}\"><b>{}</b>{}</div>",
        if truthy(cls) { format!(" {}", jstr(cls)) } else { String::new() },
        escv(title),
        if truthy(note) { format!("<span class=\"n\">{}</span>", escv(note)) } else { String::new() }
    )
}
/// ivRow 의 머리(pill·이름·meta) — 뒤에 붙는 버튼·기록·패널은 각 함수(래퍼)가 잇는다.
pub fn iv_row_head(v: &Value, n: usize) -> String {
    let pill = if n > 0 { "<span class=\"pill y\">확인완료</span>".to_string() } else { format!("<span class=\"pill r\">{}</span>", if truthy(jget(v, "run")) { "연속 결석" } else { "확인 필요" }) };
    format!("<div class=\"row\">{}<span class=\"nm\">{}</span><span class=\"meta\">{}</span>", pill, escv(jget(v, "nm")), escv(jget(v, "meta")))
}
/// ivButtons — st: {can, busy, n, open, panelOpen, main:[…], more:[…]}
pub fn iv_buttons(key: &Value, member_no: &Value, date: &Value, st: &Value) -> String {
    if !truthy(jget(st, "can")) || !truthy(member_no) || !truthy(date) {
        return String::new();
    }
    let dis = if truthy(jget(st, "busy")) { " disabled" } else { "" };
    let k = escv(key);
    let btn = |a: &Value| format!("<button class=\"act iv\" data-iv-act=\"{}\" data-k=\"{}\"{}>{}</button>", escv(a), k, dis, escv(a));
    let n = js::to_number(jget(st, "n"));
    format!(
        "<span class=\"ivbtns\">{}<button class=\"act iv\" data-iv-more=\"{}\"{}>더보기▾</button><span class=\"ivmore\"{}>{}</span><button class=\"act iv\" data-iv-panel=\"{}\"{} aria-expanded=\"{}\">사유{}▾</button></span>",
        arr(jget(st, "main")).iter().map(btn).collect::<String>(),
        k,
        dis,
        if truthy(jget(st, "open")) { "" } else { " hidden" },
        arr(jget(st, "more")).iter().map(btn).collect::<String>(),
        k,
        dis,
        if truthy(jget(st, "panelOpen")) { "true" } else { "false" },
        if n != 0.0 && !n.is_nan() { format!(" {}", js::num_str(n)) } else { String::new() }
    )
}
/// ivPanel — st: {can, pick:[…], memo, open, reasons:[…]}
pub fn iv_panel(key: &Value, member_no: &Value, date: &Value, st: &Value) -> String {
    if !truthy(jget(st, "can")) || !truthy(member_no) || !truthy(date) {
        return String::new();
    }
    let k = escv(key);
    let pick = arr(jget(st, "pick"));
    format!(
        "<div class=\"ivpanel\"{}><p class=\"ivpl ui-explain\">사유 — 골라 두면 아래 조치와 함께 저장됩니다. 안 골라도 됩니다.</p><div class=\"ivchips\">{}</div><p class=\"ivpl\">메모 <span class=\"pill n\">이 브라우저에만</span></p><div class=\"ivmemo\"><input class=\"fld\" type=\"text\" maxlength=\"200\" data-iv-memo=\"{}\" value=\"{}\" placeholder=\"통화에서 확인한 것 (200자) — 서버로 가지 않습니다\" aria-label=\"개입 메모\"></div></div>",
        if truthy(jget(st, "open")) { "" } else { " hidden" },
        arr(jget(st, "reasons"))
            .iter()
            .map(|r| format!("<button type=\"button\" class=\"ivchip\" data-iv-reason=\"{}\" data-k=\"{}\" aria-pressed=\"{}\">{}</button>", escv(r), k, if pick.contains(r) { "true" } else { "false" }, escv(r)))
            .collect::<String>(),
        k,
        escv(jget(st, "memo"))
    )
}
/// ivRecLine — it 는 기록 그대로 + t(Date.parse(recordedAt))·label(ivLabel(action))·memo(래퍼가 조건대로 읽은 값)
pub fn iv_rec_line(key: &Value, it: &Value) -> String {
    let by = or_empty_str(jget(it, "recordedBy"));
    let who = by.split('@').next().unwrap_or("").to_string();
    let pending = truthy(jget(it, "_pending"));
    let undo = if pending || !truthy(jget(it, "id")) { String::new() } else { format!("<button class=\"act\" data-iv-undo=\"{}\" data-k=\"{}\">취소</button>", jstr(jget(it, "id")), escv(key)) };
    let rs = jget(it, "reasons");
    let rsn = if truthy(rs) && !arr(rs).is_empty() {
        format!("<span class=\"ivrsn\">{}</span>", arr(rs).iter().map(|r| format!("<span class=\"pill n\">{}</span>", escv(r))).collect::<String>())
    } else {
        String::new()
    };
    let memo = or_empty_str(jget(it, "memo"));
    format!(
        "<span class=\"ivrec{}\">{}{}{}{}{}{}</span>{}",
        if pending { " pend" } else { "" },
        escv(jget(it, "label")),
        if truthy(jget(it, "recordedAt")) { format!(" · {}", js::esc(&page::hhmm_kst(jget(it, "t")))) } else { String::new() },
        if who.is_empty() { String::new() } else { format!(" · {}", js::esc(&who)) },
        if pending { " · 저장 중…" } else { "" },
        rsn,
        undo,
        if memo.is_empty() { String::new() } else { format!("<span class=\"ivrec\">📝 {} <span class=\"pill n\">이 브라우저에만</span></span>", js::esc(&memo)) }
    )
}
/// personCard 의 "최근 조치" 부분 — st 는 PERSON_IV 값(items 마다 t 를 붙여서)
pub fn person_card_hist(st: &Value, member_no: &Value) -> String {
    if truthy(jget(st, "loading")) {
        return "<div class=\"pline plabel\">최근 조치를 불러오는 중…</div>".into();
    }
    if truthy(jget(st, "error")) {
        return format!(
            "<div class=\"pline plabel\">최근 조치를 불러오지 못했습니다 — {}{}</div>",
            escv(jget(st, "error")),
            if jget(st, "source").as_str() == Some("offline") { format!(" <button class=\"act\" data-iv-retry-person=\"{}\">다시 시도</button>", escv(member_no)) } else { String::new() }
        );
    }
    let items = arr(jget(st, "items"));
    if items.is_empty() {
        return "<div class=\"pline plabel ui-explain\">최근 180일 안에 기록된 조치가 없습니다.</div>".into();
    }
    items
        .iter()
        .take(8)
        .map(|it| {
            format!(
                "<div class=\"pline plabel\">{} · {}{} · {}</div>",
                escv(jget(it, "sessionDate")),
                escv(jget(it, "action")),
                if truthy(jget(it, "recordedAt")) { format!(" · {}", js::esc(&page::hhmm_kst(jget(it, "t")))) } else { String::new() },
                js::esc(or_empty_str(jget(it, "recordedBy")).split('@').next().unwrap_or(""))
            )
        })
        .collect()
}
pub fn person_card_wrap(hist: &str, act: &str) -> String {
    format!("<div class=\"pcard\"><div class=\"pline plabel\">최근 조치</div>{}<div class=\"pline plabel\" style=\"margin-top:6px\">이 회차 결석에 기록하기</div>{}</div>", hist, act)
}
pub fn person_card_abs_head(x: &Value) -> String {
    format!("<div class=\"pline\"><b>{}</b> <span class=\"plabel\">{} 결석</span>", escv(jget(x, "name")), escv(jget(x, "date")))
}
pub fn tch_foot(t: &Value) -> String {
    let unchecked = jget(t, "미체크");
    let done = unchecked.as_f64() == Some(0.0);
    format!(
        "<div class=\"tchfoot\">\n    <div class=\"tchtally\">\n      <span class=\"tt\"><i class=\"p g\"></i>출석 <b>{}</b>명</span>\n      <span class=\"tt\"><i class=\"p r\"></i>결석 <b>{}</b>명</span>\n      {}\n      <span class=\"tt{}\"><i class=\"p w\"></i>출석체크 미완료 <b>{}</b>명</span>\n    </div>\n    <button class=\"btn pri tchdone\" id=\"tchDone\" title=\"출석을 최종 저장하고 수업을 종료합니다. 미체크는 결석으로 바뀌지 않습니다.\">출석 제출·마치기</button>\n  </div>",
        jstr(jget(t, "출석")),
        jstr(jget(t, "결석")),
        if truthy(jget(t, "공결")) { format!("<span class=\"tt\"><i class=\"p y\"></i>공결 <b>{}</b>명</span>", jstr(jget(t, "공결"))) } else { String::new() },
        if done { "" } else { " left" },
        jstr(unchecked)
    )
}
/// pushPreview(c) — absentName 은 래퍼가 찾은 첫 결석자 이름(없으면 undefined), from 은 기관명
pub fn push_preview(c: &Value, absent: &Value, from: &Value) -> String {
    let nm = if truthy(absent) { jget(absent, "name").clone() } else { json!("○○○") };
    let from = if truthy(from) { from.clone() } else { json!("기관명") };
    let cur = js::to_number(jget(c, "cur"));
    let d = jidx(jget(c, "dates"), cur);
    format!(
        "\n  <h2 style=\"margin-top:22px\">결석 알림</h2>\n  <p class=\"desc ui-explain\">결석이 저장되면 두 경로로 나갑니다. 조건·문구·시점을 따로 설계합니다.</p>\n  <div class=\"pushgrid ui-explain\">\n    <div class=\"phone\"><div class=\"pl\"><span>담당 직원</span><span>즉시</span></div>\n      <div class=\"sms\"><div class=\"smsfrom\">[{f}]</div>\n        <p>{c} {d} <b>{n}</b> 님 결석. 결석계가 접수되지 않았습니다. 확인 부탁드립니다.</p></div>\n      <p class=\"pmeta\">수신 동의 불요(업무) · 참여자명 포함 가능<br>확인·연락은 <b>사람이</b> 합니다</p></div>\n    <div class=\"phone\"><div class=\"pl\"><span>참여자 본인</span><span>+3시간</span></div>\n      <div class=\"sms\"><div class=\"smsfrom\">[{f}]</div>\n        <p>{n} 님, 오늘 {c} 못 오셨네요. 괜찮으신지 연락 주세요.</p></div>\n      <p class=\"pmeta\">사전 통보 없는 결석에 한함 · 결석 저장 <b>3시간 후</b> 발송<br>문자라 <b>앱 설치가 필요 없습니다</b> · 발송 금지 시간에는 다음 허용 시각으로 미룹니다</p></div>\n  </div>\n",
        f = escv(&from),
        c = escv(jget(c, "name")),
        d = escv(&or_empty(d)),
        n = escv(&nm)
    )
}
/// buildPaperAttendanceHtml — cols 는 paperAttendanceColumns 결과, rows 는 c.rows(memberNo·name), today = todayKstISO()
pub fn paper_attendance_html(cols: &Value, rows: &Value, today: &str) -> String {
    let columns = arr(jget(cols, "columns"));
    let bounds = jget(cols, "bounds");
    let seed = if truthy(bounds) && truthy(jget(bounds, "from")) {
        jstr(jget(bounds, "from"))
    } else if let Some(c0) = columns.first().map(|c| jget(c, "iso")).filter(|v| truthy(v)) {
        jstr(c0)
    } else {
        today.to_string()
    };
    let m1 = js::str_to_number(&js::slice16(&seed, 5, 7));
    let month = if m1 != 0.0 && !m1.is_nan() { m1 } else { js::str_to_number(&js::slice16(today, 5, 7)) };
    let mut labels: Vec<String> = columns.iter().map(|c| page::paper_date_label(jget(c, "iso"))).take(5).collect();
    while labels.len() < 5 {
        labels.push("-".into());
    }
    let rs = arr(rows);
    let n = rs.len().max(25);
    let tds = labels.iter().map(|_| "<td></td>").collect::<String>();
    let body: String = (0..n)
        .map(|i| {
            let r = rs.get(i).filter(|r| truthy(r)).cloned().unwrap_or(json!({}));
            format!("<tr><td>{}</td><td>{}</td><td class=\"paper-name\">{}</td>{}</tr>", i + 1, js::esc(&or_empty_str(jget(&r, "memberNo"))), js::esc(&or_empty_str(jget(&r, "name"))), tds)
        })
        .collect();
    format!(
        "<section class=\"print-attendance\">\n    <h1>{}월 출석부</h1>\n    <div class=\"paper-roles\"><div>강사:</div><div>반장:</div></div>\n    <table>\n      <colgroup><col class=\"paper-no\"><col class=\"paper-member\"><col class=\"paper-name\">{}</colgroup>\n      <thead><tr><th>순번</th><th>회원번호</th><th>이름</th>{}</tr></thead>\n      <tbody><tr class=\"paper-count\"><td></td><td></td><td class=\"paper-name\">출석인원(명)</td>{}</tr>{}</tbody>\n    </table>\n  </section>",
        js::num_str(month),
        labels.iter().map(|_| "<col class=\"paper-date\">").collect::<String>(),
        labels.iter().map(|l| format!("<th>{}</th>", js::esc(l))).collect::<String>(),
        tds,
        body
    )
}
pub fn sso_button_html(k: &Value, mark: &Value, cta: &Value) -> String {
    let face = format!("{}<span class=\"ssolabel\">{}</span>", or_empty_str(mark), escv(cta));
    if k.as_str() != Some("google") {
        return format!("<button class=\"ssobtn\" data-prov=\"{}\">{}</button>", jstr(k), face);
    }
    format!("<div class=\"ssoslot\">\n      <span class=\"ssobtn ssoface\" aria-hidden=\"true\">{}</span>\n      <div id=\"googleBtnHolder\" class=\"ssogsi\"></div>\n    </div>", face)
}

pub fn dispatch(name: &str, args: &Value) -> Option<R> {
    if let Some(r) = dispatch3(name, args) {
        return Some(r);
    }
    let g = |i: usize| args.get(i).unwrap_or(&js::UNDEF);
    let s = |i: usize| jstr(g(i));
    Some(Ok(match name {
        "p2.splitTable" => match split_table(&s(0)) {
            Ok(t) => json!({ "lines": t.lines, "sep": match t.sep { Sep::Tab => json!("\t"), Sep::Comma => json!(","), Sep::Ws2 => Value::Null }, "head": t.head }),
            Err(e) => e,
        },
        "p2.cut" => json!(cut(&s(0), sep_of(g(1)))),
        "p2.matchHeads" => idx_obj(&match_heads(&heads_of(g(0)), g(1))),
        "p2.looksLikeRoster" => json!(looks_like_roster(&heads_of(g(0)))),
        "p2.looksLikeClasses" => json!(looks_like_classes(&heads_of(g(0)))),
        "p2.parseTable" => parse_table(&s(0), g(1)),
        "p2.parseRoster" => parse_roster(&s(0), g(1)),
        "p2.parsePhones" => parse_phones(&s(0), g(1), g(2)),
        "p2.groupRoster" => group_roster(g(0), g(1)),
        "p2.memberKey" => json!(member_key(&s(0))),
        "p2.phoneFor" => Phones::new(g(1)).of(g(0)),
        "p2.absRows" => abs_rows(&s(0), g(1), g(2), g(3)),
        "p2.freeRows" => free_rows(g(0), g(1)),
        "p2.absMatchExcluded" => abs_match_excluded(g(0), g(1)),
        "p2.smsWhatToDo" => json!(sms_what_to_do(g(0))),
        "p2.vAbsences" => v_absences(g(0), js::to_number(g(1))),
        "p2.vByPerson" => v_by_person(g(0)),
        "p2.vExportRows" => v_export_rows(g(0), g(1), g(2), g(3), g(4), js::to_number(g(5))),
        "p2.buildClasses" => return Some(build_classes(g(0), g(1), &s(2), g(3), js::to_number(g(4)) as usize, g(5))),
        "p2.classCommitPayload" => class_commit_payload(g(0)),
        "p2.wbIsBlankTemplate" => json!(wb_is_blank_template(g(0))),
        "p2.pcMigrateNoteText" => json!(pc_migrate_note_text(g(0), g(1))),
        "p2.histOnDate" => hist_on_date(g(0), g(1)),
        "p2.normalizeSpacing" => normalize_spacing(g(0), g(1)),
        "p2.spacingPresetName" => spacing_preset_name(g(0), g(1), g(2)),
        "p2.hash" => json!(hash(&s(0))),
        "p2.makeRoster" => make_roster(g(0), g(1), g(2), js::to_number(g(3)) as usize),
        "p2.paperAttendanceColumns" => paper_attendance_columns(g(0), g(1), truthy(g(2)), g(3), g(4), g(5)),
        "p2.esc" => json!(escv(g(0))),
        "p2.vGroupHead" => json!(v_group_head(g(0), g(1), g(2))),
        "p2.ivRowHead" => json!(iv_row_head(g(0), js::to_number(g(1)) as usize)),
        "p2.ivButtons" => json!(iv_buttons(g(0), g(1), g(2), g(3))),
        "p2.ivPanel" => json!(iv_panel(g(0), g(1), g(2), g(3))),
        "p2.ivRecLine" => json!(iv_rec_line(g(0), g(1))),
        "p2.personCardHist" => json!(person_card_hist(g(0), g(1))),
        "p2.personCardAbsHead" => json!(person_card_abs_head(g(0))),
        "p2.personCardWrap" => json!(person_card_wrap(&s(0), &s(1))),
        "p2.tchFoot" => json!(tch_foot(g(0))),
        "p2.pushPreview" => json!(push_preview(g(0), g(1), g(2))),
        "p2.paperAttendanceHtml" => json!(paper_attendance_html(g(0), g(1), &s(2))),
        "p2.ssoButtonHtml" => json!(sso_button_html(g(0), g(1), g(2))),
        _ => return None,
    }))
}

/* ═══ 3차 묶음 — 학사일정 검증·조회 범위·코드 게이트·오늘 기록 칸·문자 명부·표 ═══ */
fn u16cmp(a: &str, b: &str) -> std::cmp::Ordering {
    js::to_u16(a).cmp(&js::to_u16(b))
}
fn lt(a: &Value, b: &Value) -> bool {
    match (a.as_str(), b.as_str()) {
        (Some(x), Some(y)) if !js::is_undef(a) && !js::is_undef(b) => u16cmp(x, y).is_lt(),
        _ => {
            let (x, y) = (js::to_number(a), js::to_number(b));
            x < y
        }
    }
}
pub fn find_by_code(input: &Value, class_id: &Value, codes: &Value, today: &str) -> Value {
    let v = jtrim(&jstr(input)).to_uppercase();
    let t = json!(today);
    let check = |rec: &Value, ok: Value| -> Option<Value> {
        if !truthy(rec) || jget(rec, "code").as_str() != Some(v.as_str()) {
            return None;
        }
        let exp = jget(rec, "exp");
        if truthy(exp) && lt(exp, &t) {
            return Some(json!({ "expired": true }));
        }
        Some(ok)
    };
    if truthy(class_id) {
        return check(jget(codes, &jstr(class_id)), json!({ "classId": class_id })).unwrap_or(Value::Null);
    }
    for (cid, rec) in codes.as_object().into_iter().flatten() {
        if jget(rec, "code").as_str() != Some(v.as_str()) {
            continue;
        }
        if let Some(r) = check(rec, json!({ "classId": cid })) {
            return r;
        }
    }
    Value::Null
}
fn vsd(v: &Value) -> bool {
    v.as_str().map(xlsx::valid_schedule_date).unwrap_or(false)
}
pub fn validate_term_calendar(cal: &Value, classes: &Value) -> Value {
    let mut errs: Vec<String> = vec![];
    let name_of = |t: &Value| -> String { let n = jget(t, "name"); if truthy(n) { jstr(n) } else { "이름 없는 학기".into() } };
    let check_breaks = |errs: &mut Vec<String>, list: &Value, wh: &str, ws: &Value, we: &Value| {
        for (k, b) in (if truthy(list) { arr(list) } else { &[] }).iter().enumerate() {
            let bn = jget(b, "name");
            let bw = format!("{}의 {}번째 방학 「{}」", wh, k + 1, if truthy(bn) { jstr(bn) } else { "이름 없음".into() });
            let (bs, be) = (jget(b, "start"), jget(b, "end"));
            if !vsd(bs) || !vsd(be) {
                errs.push(format!("{}: 시작일과 종료일을 모두 넣어 주십시오.", bw));
                continue;
            }
            if lt(be, bs) {
                errs.push(format!("{}: 시작일({})이 종료일({})보다 뒤입니다.", bw, jstr(bs), jstr(be)));
                continue;
            }
            if truthy(ws) && truthy(we) && (lt(bs, ws) || lt(we, be)) {
                errs.push(format!("{}({}~{})이 기간({}~{}) 밖으로 나갑니다.", bw, jstr(bs), jstr(be), jstr(ws), jstr(we)));
            }
        }
    };
    let terms = arr(jget(cal, "terms"));
    for (i, t) in terms.iter().enumerate() {
        let wh = format!("{}번째 학기 「{}」", i + 1, name_of(t));
        let (s, e) = (jget(t, "start"), jget(t, "end"));
        if !vsd(s) || !vsd(e) {
            errs.push(format!("{}: 시작일과 종료일을 YYYY-MM-DD 로 모두 넣어 주십시오.", wh));
            continue;
        }
        if lt(e, s) {
            errs.push(format!("{}: 시작일({})이 종료일({})보다 뒤입니다.", wh, jstr(s), jstr(e)));
            continue;
        }
        check_breaks(&mut errs, jget(t, "breaks"), &wh, s, e);
    }
    let mut sorted: Vec<&Value> = terms.iter().filter(|t| vsd(jget(t, "start")) && vsd(jget(t, "end"))).collect();
    sorted.sort_by(|a, b| u16cmp(&jstr(jget(a, "start")), &jstr(jget(b, "start"))));
    for n in 1..sorted.len() {
        let (p, c) = (sorted[n - 1], sorted[n]);
        if !lt(jget(p, "end"), jget(c, "start")) {
            errs.push(format!("「{}」({}~{})와 「{}」({}~{})의 기간이 서로 겹칩니다.", name_of(p), jstr(jget(p, "start")), jstr(jget(p, "end")), name_of(c), jstr(jget(c, "start")), jstr(jget(c, "end"))));
        }
    }
    for (id, ov) in jget(cal, "classOverrides").as_object().into_iter().flatten() {
        let cls = arr(classes).iter().find(|c| jget(c, "id").as_str() == Some(id.as_str()) && !js::is_undef(jget(c, "id")));
        let cn = cls.map(|c| jget(c, "name")).filter(|n| truthy(n)).map(jstr).unwrap_or_else(|| id.clone());
        let wh = format!("수업 「{}」의 학사일정", cn);
        let (s, e) = (jget(ov, "start"), jget(ov, "end"));
        if !vsd(s) || !vsd(e) {
            errs.push(format!("{}: 시작일과 종료일을 모두 넣어 주십시오. (따로 쓰지 않으시려면 [기관 공통]으로 되돌려 주십시오.)", wh));
            continue;
        }
        if lt(e, s) {
            errs.push(format!("{}: 시작일({})이 종료일({})보다 뒤입니다.", wh, jstr(s), jstr(e)));
            continue;
        }
        check_breaks(&mut errs, jget(ov, "breaks"), &wh, s, e);
    }
    json!(errs)
}
/// termFallbackTerm → {i(TERM_CAL.terms 첨자), at} | null
pub fn term_fallback(cal: &Value, today: &str) -> Value {
    let terms = arr(jget(cal, "terms"));
    if terms.is_empty() || page::term_on_index(cal, today) >= 0 {
        return Value::Null;
    }
    let t = json!(today);
    let valid: Vec<(usize, &Value)> = terms.iter().enumerate().filter(|(_, x)| vsd(jget(x, "start")) && vsd(jget(x, "end"))).collect();
    if valid.is_empty() {
        return Value::Null;
    }
    let mut past: Option<(usize, &Value)> = None;
    for (i, x) in valid.iter().filter(|(_, x)| lt(jget(x, "end"), &t)) {
        if past.map(|(_, p)| !lt(jget(x, "end"), jget(p, "end"))).unwrap_or(true) {
            past = Some((*i, x));
        }
    }
    if let Some((i, _)) = past {
        return json!({ "i": i, "at": "past" });
    }
    let mut next: Option<(usize, &Value)> = None;
    for (i, x) in valid.iter().filter(|(_, x)| lt(&t, jget(x, "start"))) {
        if next.map(|(_, p)| lt(jget(x, "start"), jget(p, "start"))).unwrap_or(true) {
            next = Some((*i, x));
        }
    }
    next.map(|(i, _)| json!({ "i": i, "at": "future" })).unwrap_or(Value::Null)
}
fn fb_term<'a>(cal: &'a Value, f: &Value) -> &'a Value {
    jidx(jget(cal, "terms"), js::to_number(jget(f, "i")))
}
pub fn default_sheet_month(cal: &Value, today: &str) -> String {
    let f = term_fallback(cal, today);
    if f.is_null() {
        return js::slice16(today, 0, 7);
    }
    let t = fb_term(cal, &f);
    js::slice16(&jstr(jget(t, if f["at"] == "past" { "end" } else { "start" })), 0, 7)
}
fn is_ym(v: &Value) -> bool {
    let s = jstr(v);
    let b = s.as_bytes();
    b.len() == 7 && b[4] == b'-' && b[..4].iter().all(u8::is_ascii_digit) && b[5..].iter().all(u8::is_ascii_digit)
}
pub fn sheet_range_bounds(range: &Value, cal: &Value, today: &str) -> Value {
    if jget(range, "mode").as_str() == Some("range") && vsd(jget(range, "from")) && vsd(jget(range, "to")) {
        return json!({ "from": jget(range, "from"), "to": jget(range, "to") });
    }
    let m = if is_ym(jget(range, "month")) { jstr(jget(range, "month")) } else { default_sheet_month(cal, today) };
    let p: Vec<f64> = m.split('-').map(js::str_to_number).collect();
    let (y, mm) = (p.first().copied().unwrap_or(f64::NAN), p.get(1).copied().unwrap_or(f64::NAN));
    let to = page::js_date_utc_days(y, mm, 0.0).map(|d| js::iso_of_epoch_days(d as i64));
    match to {
        Some(to) => json!({ "from": format!("{}-01", m), "to": to }),
        None => Value::Null, // JS 는 RangeError(Invalid time value) — 래퍼가 JS 판으로 다시 돌린다
    }
}
pub fn term_outside_note(range: &Value, cal: &Value, today: &str) -> String {
    if jget(range, "mode").as_str() == Some("range") || is_ym(jget(range, "month")) {
        return String::new();
    }
    let f = term_fallback(cal, today);
    if f.is_null() {
        return String::new();
    }
    let t = fb_term(cal, &f);
    let n = jget(t, "name");
    format!("오늘은 학기 기간이 아닙니다 — {}({} ~ {})를 보고 있습니다.", if truthy(n) { jstr(n) } else { "학기".into() }, jstr(jget(t, "start")), jstr(jget(t, "end")))
}
pub fn today_sheet_col(cls: &Value, today: &str, cal: &Value, sheet_cols: usize) -> Value {
    if !cls.is_object() {
        return Value::Null;
    }
    if !xlsx::scheduled_on(cls, today) {
        // ★ 2026-11-11 같은 주 보강 — JS todaySheetCol 과 같다: 매주 수업 + cls._makeup == 오늘이면 오늘 기록 칸을 연다.
        let rec = jget(cls, "recurrence");
        let weekly = !truthy(rec) || rec.as_str() == Some("weekly");
        return if weekly && jget(cls, "_makeup").as_str() == Some(today) {
            json!({ "j": sheet_cols, "iso": today, "outsideTerm": false, "makeup": true })
        } else {
            Value::Null
        };
    }
    let iso: Vec<Value> = if truthy(jget(cls, "_iso")) { arr(jget(cls, "_iso")).to_vec() } else { page::class_dates_iso(cls, today, cal, sheet_cols).into_iter().map(Value::String).collect() };
    match iso.iter().position(|x| x.as_str() == Some(today)) {
        Some(j) => json!({ "j": j, "iso": today, "outsideTerm": false }),
        None => json!({ "j": sheet_cols, "iso": today, "outsideTerm": true }),
    }
}
pub fn session_date_of(cls: &Value, col: &Value, today_day: &Value, today: &str, cal: &Value, sheet_cols: usize) -> Value {
    let iso: Value = if truthy(cls) && truthy(jget(cls, "_iso")) {
        jget(cls, "_iso").clone()
    } else {
        json!(page::class_dates_iso(if truthy(cls) { cls } else { today_day }, today, cal, sheet_cols))
    };
    let ci = js::to_number(col);
    let cell = jidx(&iso, ci);
    if !truthy(cell) {
        let t = today_sheet_col(cls, today, cal, sheet_cols);
        if !t.is_null() && js::is_num(col) && t["j"].as_f64() == Some(ci) {
            return t["iso"].clone();
        }
    }
    or_empty(cell)
}
pub fn sms_journal_members(classes: &Value, journal: &Value) -> Value {
    let mut m: Vec<(Value, Value)> = vec![];
    for c in arr(classes) {
        for r in arr(jget(c, "rows")) {
            let no = jtrim(&or_empty_str(jget(r, "memberNo"))).to_string();
            if !no.is_empty() && !m.iter().any(|(k, _)| k.as_str() == Some(no.as_str())) {
                let nm = jget(r, "name");
                m.push((json!(no), if truthy(nm) { nm.clone() } else { json!(no) }));
            }
        }
    }
    for rec in arr(journal) {
        let no = jget(rec, "memberNo");
        if !m.iter().any(|(k, _)| k == no) {
            m.push((no.clone(), no.clone()));
        }
    }
    json!(m.into_iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>())
}
pub fn abs_dates(isos: &Value) -> Value {
    let mut set: Vec<String> = vec![];
    for l in arr(isos) {
        for d in arr(l) {
            let s = jstr(d);
            if !set.contains(&s) {
                set.push(s);
            }
        }
    }
    set.sort_by(|a, b| u16cmp(a, b));
    set.reverse();
    json!(set)
}
pub fn iv_offline_banner(off: &Value, now: f64) -> String {
    if !truthy(off) {
        return String::new();
    }
    let seen = if truthy(jget(off, "has")) { format!("마지막 연결 {}", page::ago_ko(jget(off, "t"), now)) } else { "연결 기록 없음".into() };
    format!("<div class=\"grp x\" id=\"ivOffline\" role=\"alert\"><b>기관 PC 가 꺼져 있어 지난 기록을 불러올 수 없습니다</b><span class=\"n\">{} · 이 화면에서 방금 저장한 기록만 보입니다. PC 를 켠 뒤 다시 시도해 주십시오.</span> <button class=\"act\" data-iv-retry=\"1\">다시 시도</button></div>", js::esc(&seen))
}
pub fn roster_editor_html(c: &Value, classes: &Value) -> String {
    if !truthy(c) {
        return String::new();
    }
    let rows = jget(c, "rows");
    let row_html: String = (if truthy(rows) { arr(rows) } else { &[] })
        .iter()
        .enumerate()
        .map(|(i, r)| {
            let (no, nm) = (js::esc(&or_empty_str(jget(r, "memberNo"))), js::esc(&or_empty_str(jget(r, "name"))));
            let label = if truthy(jget(r, "name")) { nm.clone() } else { "참여자".into() };
            format!("<tr data-roster-edit-row=\"{i}\" data-member-no=\"{no}\" data-original-name=\"{nm}\">\n    <td><input class=\"re-member fld\" value=\"{no}\" readonly title=\"기존 회원번호는 바꾸지 않습니다\"></td>\n    <td><input class=\"re-name fld\" value=\"{nm}\" maxlength=\"40\" aria-label=\"{label} 이름\"></td>\n    <td><label class=\"chk\" style=\"justify-content:center\"><input type=\"checkbox\" class=\"re-remove\"> 명단 제외</label></td>\n  </tr>")
        })
        .collect();
    let opts: String = arr(classes)
        .iter()
        .map(|x| format!("<option value=\"{}\"{}>{}</option>", escv(jget(x, "id")), if jget(x, "id") == jget(c, "id") { " selected" } else { "" }, escv(jget(x, "name"))))
        .collect();
    let body = if row_html.is_empty() { "<tr><td colspan=\"3\" class=\"hint\">등록된 참여자가 없습니다. [+ 참여자 추가]로 한 분씩 넣을 수 있습니다.</td></tr>".to_string() } else { row_html };
    format!("<div class=\"devcard\" id=\"rosterEditPanel\" style=\"margin-top:14px\">\n    <div class=\"arow\" style=\"justify-content:space-between\">\n      <h3 class=\"ah\" style=\"margin:0\">선택 수업 명단</h3>\n      <span class=\"hint ui-explain\">한 명 추가·이름 수정·선택 퇴록 모두 일괄 업로드와 같은 서버 저장 경로를 씁니다.</span>\n    </div>\n    <div class=\"arow\" style=\"margin:10px 0\">\n      <label class=\"inline\">수업\n        <select class=\"fld\" id=\"rosterEditClass\" style=\"width:auto\">{opts}</select>\n      </label>\n      <button type=\"button\" class=\"btn\" id=\"rosterEditAdd\">+ 참여자 추가</button>\n      <button type=\"button\" class=\"btn pri\" id=\"rosterEditSave\">명단 저장</button>\n      <span class=\"saved\" id=\"rosterEditSaved\" hidden>저장되었습니다</span>\n    </div>\n    <div class=\"gerr ui-explain\" id=\"rosterEditErr\" role=\"alert\" style=\"margin-bottom:8px\"></div>\n    <div class=\"scroll\"><table class=\"tbl edit\" id=\"rosterEditTable\">\n      <thead><tr><th>회원번호</th><th>이름</th><th>명단 제외</th></tr></thead>\n      <tbody>{body}</tbody>\n    </table></div>\n    <p class=\"hint ui-explain\" style=\"margin:8px 0 0\">명단 제외는 회원을 완전히 삭제하지 않고 이 수업의 등록만 inactive 로 내립니다. 지난 출결 기록은 보존됩니다.</p>\n  </div>")
}
pub fn dispatch3(name: &str, args: &Value) -> Option<R> {
    let g = |i: usize| args.get(i).unwrap_or(&js::UNDEF);
    let s = |i: usize| jstr(g(i));
    let n = |i: usize| js::to_number(g(i)) as usize;
    Some(Ok(match name {
        "p3.findByCode" => find_by_code(g(0), g(1), g(2), &s(3)),
        "p3.validateTermCalendar" => validate_term_calendar(g(0), g(1)),
        "p3.termFallback" => term_fallback(g(0), &s(1)),
        "p3.defaultSheetMonth" => json!(default_sheet_month(g(0), &s(1))),
        "p3.sheetRangeBounds" => sheet_range_bounds(g(0), g(1), &s(2)),
        "p3.termOutsideNote" => json!(term_outside_note(g(0), g(1), &s(2))),
        "p3.todaySheetCol" => today_sheet_col(g(0), &s(1), g(2), n(3)),
        "p3.sessionDateOf" => session_date_of(g(0), g(1), g(2), &s(3), g(4), n(5)),
        "p3.smsJournalMembers" => sms_journal_members(g(0), g(1)),
        "p3.absDates" => abs_dates(g(0)),
        "p3.ivOfflineBanner" => json!(iv_offline_banner(g(0), js::to_number(g(1)))),
        "p3.rosterEditorHtml" => json!(roster_editor_html(g(0), g(1))),
        "p3.normalizeBreakList" => xlsx::normalize_break_list(g(0)),
        _ => return None,
    }))
}
