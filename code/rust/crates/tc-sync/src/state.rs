//! state.mjs — .동기화상태.json (보낸 기록·커서·삭제대기·미발송 기억). 없으면 기본값, 잠기면 재시도 뒤 던짐, 깨지면 .손상-<시각>.
use crate::js::{self, Obj};
use crate::log;
use crate::store;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;

pub fn file(conf: &Value) -> PathBuf {
    store::at(conf, ".동기화상태.json")
}

/// 발송키 — `${날짜}|${수업명}|${회원번호}`
pub fn send_key(r: &Value) -> String {
    format!("{}|{}|{}", js::tpl(r, "날짜"), js::tpl(r, "수업명"), js::tpl(r, "회원번호"))
}

pub fn default() -> Value {
    json!({ "커서": null, "개입커서": null, "보낸것": {}, "처음본시각": {}, "오늘본것": null, "삭제대기": {}, "삭제대기미룸": null,
            "확인불가": {}, "이력남김": {}, "자동대상": {}, "점검일": {} })
}

pub async fn read(conf: &Value) -> anyhow::Result<Value> {
    let f = file(conf);
    let raw = match store::lock_retry(|| store::read_to_string(&f), &store::LOCK_WAITS).await {
        Ok(r) => r,
        Err(e) => {
            if store::io_code(&e) == "ENOENT" { return Ok(default()); }
            return Err(e.into());
        }
    };
    let parsed: Result<Value, String> = match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Object(m)) => Ok(Value::Object(m)),
        Ok(_) => Err("기억 파일의 모양이 아닙니다".into()),
        Err(e) => Err(json_err_msg(&raw, &e)),
    };
    match parsed {
        Ok(Value::Object(j)) => {
            let mut d = default();
            let m = d.as_object_mut().unwrap();
            for (k, v) in j { m.insert(k, v); }
            Ok(d)
        }
        Ok(_) => unreachable!(),
        Err(msg) => {
            let away = PathBuf::from(format!("{}.손상-{}", f.display(), js::stamp_for_name()));
            let _ = fs::rename(&f, &away);
            log::warn(&format!("[기억] {} 를 읽지 못해 {} 로 옮기고 새로 시작합니다: {}", store::base(&f), store::base(&away), msg));
            Ok(default())
        }
    }
}

/// JSON.parse 오류 문장(V8 문구 근사)
pub fn json_err_msg(raw: &str, e: &serde_json::Error) -> String {
    use serde_json::error::Category;
    if raw.trim().is_empty() || e.classify() == Category::Eof { return "Unexpected end of JSON input".into(); }
    // 줄·칸 → 글자 위치
    let mut byte = 0usize;
    for (i, l) in raw.split_inclusive('\n').enumerate() {
        if i + 1 == e.line() { byte += e.column().saturating_sub(1); break; }
        byte += l.len();
    }
    while byte > 0 && !raw.is_char_boundary(byte) { byte -= 1; }
    let chars: Vec<char> = raw.chars().collect();
    let pos = raw[..byte.min(raw.len())].chars().count().min(chars.len().saturating_sub(1));
    let msg = e.to_string();
    if msg.starts_with("trailing characters") {
        return format!("Unexpected non-whitespace character after JSON at position {} (line {} column {})", pos, e.line(), e.column());
    }
    let c = chars.get(pos).copied().unwrap_or(' ');
    let n = chars.len();
    let snippet = if n <= 20 { format!("\"{}\"", raw) } else {
        let st = pos.saturating_sub(10);
        let en = (pos + 10).min(n);
        format!("{}\"{}\"{}", if st > 0 { "..." } else { "" }, chars[st..en].iter().collect::<String>(), if en < n { "..." } else { "" })
    };
    format!("Unexpected token '{}', {} is not valid JSON", c, snippet)
}

pub async fn write(conf: &Value, st: &Value) -> anyhow::Result<()> {
    let f = file(conf);
    let tmp = PathBuf::from(format!("{}.tmp", f.display()));
    if let Some(d) = f.parent() { fs::create_dir_all(d)?; }
    let r = async {
        fs::write(&tmp, js::pretty(st))?;
        store::swap(&tmp, &f).await
    }.await;
    if let Err(e) = r {
        let _ = fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}

/// 정리 — 30일 지난 보낸것·처음본시각·확인불가
pub fn tidy(st: &mut Value) {
    let limit = js::now_ms() - 30 * 86_400_000;
    for slot in ["보낸것", "처음본시각", "확인불가"] {
        if let Some(Value::Object(m)) = st.get_mut(slot) {
            m.retain(|_, v| match js::date_of_value(v) { Some(t) => t >= limit, None => true });
        }
    }
}

pub fn get_obj<'a>(st: &'a Value, k: &str) -> Option<&'a Obj> {
    st.get(k).and_then(|v| v.as_object())
}
/// !!st[k]?.[key]
pub fn has(st: &Value, slot: &str, key: &str) -> bool {
    st.get(slot).and_then(|m| m.get(key)).map(js::truthy).unwrap_or(false)
}
