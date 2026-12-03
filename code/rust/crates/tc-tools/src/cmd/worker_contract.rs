//! verify-worker-contract.mjs — 워커 ↔ 정본 출결 API 필드 계약 (전부 정적 검사라 그대로 옮겼다).

use super::Checker;
use crate::js::{self, Text};
use crate::paths;

const RESPONSE_REQUIRED: &[&str] = &["ok", "saved", "deleted", "skipped", "skippedMemberNos"];

fn show(v: &[String]) -> String {
    let mut a = v.to_vec();
    js::js_sort(&mut a);
    format!("{{{}}}", a.join(", "))
}
fn set_eq(a: &[String], b: &[&str]) -> bool {
    let mut x = a.to_vec();
    let mut y: Vec<String> = b.iter().map(|s| s.to_string()).collect();
    js::js_sort(&mut x);
    js::js_sort(&mut y);
    a.len() == b.len() && x.join(",") == y.join(",")
}

/// 어떤 위치를 감싸는 가장 안쪽 블록
fn enclosing_block(code: &[u16], at: usize) -> Option<(usize, Option<usize>)> {
    let mut depth = 0i32;
    let mut i = at as isize;
    while i >= 0 {
        let c = code[i as usize];
        if c == b'}' as u16 {
            depth += 1;
        } else if c == b'{' as u16 {
            if depth == 0 {
                return Some((i as usize, js::block_end(code, i as usize)));
            }
            depth -= 1;
        }
        i -= 1;
    }
    None
}

pub struct Keys {
    pub keys: Vec<String>,
    pub spread: bool,
}
/// 객체 리터럴 { … } 의 최상위 키
pub fn object_keys(code: &[u16], open: usize) -> Keys {
    let Some(end) = js::block_end(code, open) else { return Keys { keys: vec![], spread: true } };
    let inner = js::s(&code[open + 1..end - 1]);
    let mut parts: Vec<String> = Vec::new();
    let mut depth = 0i32;
    let mut cur = String::new();
    for ch in inner.chars() {
        if "([{".contains(ch) {
            depth += 1;
        } else if ")]}".contains(ch) {
            depth -= 1;
        }
        if ch == ',' && depth == 0 {
            parts.push(std::mem::take(&mut cur));
        } else {
            cur.push(ch);
        }
    }
    parts.push(cur);
    let r_key = js::re(r"^([A-Za-z_$][\w$]*)\s*:");
    let r_short = js::re(r"^([A-Za-z_$][\w$]*)$");
    let mut keys = Vec::new();
    let mut spread = false;
    for p in parts.iter().map(|s| js::trim(s)).filter(|s| !s.is_empty()) {
        if let Some(c) = r_key.captures(&p).ok().flatten() {
            keys.push(c[1].to_string());
        } else if p.starts_with("...") {
            spread = true;
        } else if let Some(c) = r_short.captures(&p).ok().flatten() {
            keys.push(c[1].to_string());
        }
    }
    Keys { keys, spread }
}

pub fn run(args: &[String]) -> i32 {
    let root = paths::root();
    let html = paths::arg_of(args, "canon").unwrap_or_else(|| root.join("deploy/index.html"));
    let worker = paths::arg_of(args, "worker").unwrap_or_else(|| root.join("backend-base/worker/src/attendance.js"));
    let mut ck = Checker::default();

    let Ok(html_src) = super::read_utf8(&html) else {
        eprintln!("ENOENT: no such file or directory, open '{}'", html.display());
        return 1;
    };
    let Ok(w_src) = super::read_utf8(&worker) else {
        eprintln!("ENOENT: no such file or directory, open '{}'", worker.display());
        return 1;
    };
    let f_raw = js::inline_script_of(&html_src);
    let f_code = Text::new(js::strip_comments_and_strings(&f_raw));
    let w_raw = Text::from_str(&w_src);
    let w_code = Text::new(js::strip_comments_and_strings(&w_raw.u));
    println!("대상: {} · {}", paths::rel(&html), paths::rel(&worker));

    // 워커 PUT 핸들러 범위
    let put_at = js::index_of(&w_raw.u, &js::u("app.put(\"/api/attendance\""), 0);
    let handler: Option<(usize, Option<usize>)> = put_at.map(|p| {
        let arrow = js::index_of(&w_code.u, &js::u("=>"), p);
        // JS: indexOf 가 -1 이면 -1 부터 찾는다 → 0 부터
        let from = arrow.map(|a| a).unwrap_or(0);
        let open = js::index_of(&w_code.u, &[b'{' as u16], from);
        match open {
            Some(o) => (o, js::block_end(&w_code.u, o)),
            None => (usize::MAX, None),
        }
    });
    let (h_code, h_raw) = match handler {
        Some((st, Some(en))) if st != usize::MAX => (w_code.slice(st, en), w_raw.slice(st, en)),
        // JS: slice(start, -1) — 끝이 없으면 마지막 한 글자 전까지
        Some((st, None)) if st != usize::MAX => {
            let l = w_code.len();
            (w_code.slice(st, l.saturating_sub(1)), w_raw.slice(st, l.saturating_sub(1)))
        }
        _ => (Text::from_str(""), Text::from_str("")),
    };

    ck.section("1. 요청 본문 — 워커가 요구하는 필드 = 정본이 보내는 필드");
    ck.ok("워커에 app.put(\"/api/attendance\") 핸들러가 있다", matches!(handler, Some((st, Some(e))) if st != usize::MAX && e > 0), "");
    let req_m = h_raw.find(&js::re(r"for\s*\(\s*const\s+\w+\s+of\s+\[([^\]]*)\]\s*\)"));
    let worker_required: Vec<String> = req_m
        .as_ref()
        .map(|h| {
            let g = h.groups[1].clone().unwrap_or_default();
            Text::from_str(&g).find_all(&js::re(r#"["']([^"']+)["']"#)).into_iter().map(|m| m.groups[1].clone().unwrap()).collect()
        })
        .unwrap_or_default();
    ck.ok(
        &format!("워커가 필수로 검사하는 본문 필드를 읽었다 {}", show(&worker_required)),
        worker_required.len() >= 4,
        if req_m.is_some() { "" } else { "필수 목록을 못 찾음" },
    );

    let put_range = js::body_range_of(&f_code.u, "async function putAttendance(");
    let put_code = match put_range {
        Some(r) => f_code.slice(r.start, r.end),
        None => Text::from_str(""),
    };
    ck.ok("정본에 putAttendance() 가 있다", put_range.is_some(), "");
    let body_key = put_code.find(&js::re(r"\bbody\s*:\s*\{"));
    let front_body = match &body_key {
        Some(h) => object_keys(&put_code.u, h.end - 1),
        None => Keys { keys: vec![], spread: true },
    };
    ck.ok(
        &format!("정본 putAttendance() 가 보내는 본문 필드를 읽었다 {} (펼침 없음)", show(&front_body.keys)),
        !front_body.keys.is_empty() && !front_body.spread,
        "",
    );
    let wr: Vec<&str> = worker_required.iter().map(|s| s.as_str()).collect();
    ck.ok(
        &format!("요청 필드 집합이 같다 — 워커 {} = 정본 {}", show(&worker_required), show(&front_body.keys)),
        set_eq(&front_body.keys, &wr),
        "",
    );
    for f in ["classId", "roundNo", "sessionDate", "rows"] {
        ck.ok(
            &format!("계약 필드 \"{f}\" 를 양쪽이 다 쓴다"),
            worker_required.iter().any(|x| x == f) && front_body.keys.iter().any(|x| x == f),
            "",
        );
    }

    ck.section("2. rows 항목 — memberNo · status 를 양쪽이 같은 이름으로 쓴다");
    let rows_map = put_code.find(&js::re(r"\brows\s*:\s*rows\.map\(\s*\w+\s*=>\s*\(\s*\{"));
    let front_row = match &rows_map {
        Some(h) => object_keys(&put_code.u, h.end - 1),
        None => Keys { keys: vec![], spread: true },
    };
    ck.ok(
        &format!("정본 rows 항목 키 {}", show(&front_row.keys)),
        set_eq(&front_row.keys, &["memberNo", "status"]) && !front_row.spread,
        "",
    );
    let mut worker_row_fields: Vec<String> = Vec::new();
    for m in h_code.find_all(&js::re(r"\brow\.([A-Za-z_$][\w$]*)")) {
        let g = m.groups[1].clone().unwrap();
        if !worker_row_fields.contains(&g) {
            worker_row_fields.push(g);
        }
    }
    ck.ok(
        &format!("워커가 rows 항목에서 읽는 키 {} ⊆ 정본이 보내는 키", show(&worker_row_fields)),
        !worker_row_fields.is_empty() && worker_row_fields.iter().all(|k| front_row.keys.contains(k)),
        "",
    );
    ck.ok(
        "워커가 memberNo 와 status 둘 다 읽는다",
        worker_row_fields.iter().any(|x| x == "memberNo") && worker_row_fields.iter().any(|x| x == "status"),
        "",
    );

    ck.section("3. 응답 — 워커 성공 응답 필드");
    struct Succ {
        line: usize,
        keys: Vec<String>,
        spread: bool,
    }
    let mut successes: Vec<Succ> = Vec::new();
    let cjson = js::re(r"c\.json\(\s*\{");
    let ok_true = js::re(r"\bok\s*:\s*true\b");
    let h_start = handler.map(|h| h.0).unwrap_or(0);
    for m in h_code.find_all(&cjson) {
        let open = m.end - 1;
        let k = object_keys(&h_code.u, open);
        let end = js::block_end(&h_code.u, open).unwrap_or(h_code.len().saturating_sub(1));
        let seg = js::s(&h_code.u[open..end.max(open)]);
        if ok_true.is_match(&seg).unwrap_or(false) {
            successes.push(Succ { line: js::line_of(&w_code.u, h_start + open), keys: k.keys, spread: k.spread });
        }
    }
    let lines = successes.iter().map(|s| format!("{}줄", s.line)).collect::<Vec<_>>().join(", ");
    ck.ok(
        &format!("성공 응답(ok: true)이 핸들러에 1곳 ({})", if lines.is_empty() { "없음".into() } else { lines }),
        successes.len() == 1,
        &format!("{}곳", successes.len()),
    );
    let worker_resp: Vec<String> = successes.first().map(|s| s.keys.clone()).unwrap_or_default();
    ck.ok(
        &format!("성공 응답 필드 {} (펼침 없음)", show(&worker_resp)),
        !worker_resp.is_empty() && successes.first().map_or(false, |s| !s.spread),
        "",
    );
    for f in RESPONSE_REQUIRED {
        ck.ok(&format!("응답에 \"{f}\" 가 있다"), worker_resp.iter().any(|x| x == f), "");
    }
    let extra: Vec<String> = worker_resp.iter().filter(|k| !RESPONSE_REQUIRED.contains(&k.as_str())).cloned().collect();
    if !extra.is_empty() {
        println!("  … 계약 밖 추가 필드 {} — 정본이 읽지 않으면 무해하다", show(&extra));
    }

    ck.section("4. 응답 — 정본이 putAttendance() 결과에서 읽는 필드 ⊆ 워커 응답");
    let mut reads: Vec<(String, Vec<usize>)> = Vec::new();
    struct Call {
        line: usize,
        v: Option<String>,
    }
    let mut call_sites: Vec<Call> = Vec::new();
    let head_rx = js::re(r"(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*await\s*$");
    for m in f_code.find_all(&js::re(r"\bputAttendance\s*\(")) {
        if let Some(r) = put_range {
            if m.index >= r.start && m.index < r.end {
                continue;
            }
        }
        let ls = js::last_index_of_unit(&f_code.u, 10, m.index).map(|x| x + 1).unwrap_or(0);
        let head = js::s(&f_code.u[ls..m.index]);
        let v = head_rx.captures(&head).ok().flatten().map(|c| c[1].to_string());
        call_sites.push(Call { line: js::line_of(&f_code.u, m.index), v: v.clone() });
        let Some(v) = v else { continue };
        let scope_end = match enclosing_block(&f_code.u, m.index) {
            Some((_, Some(e))) => e,
            Some((_, None)) => f_code.len().saturating_sub(1),
            None => f_code.len(),
        };
        let scope = f_code.slice(m.index, scope_end);
        let rx = js::re(&format!(r"\b{}\.([A-Za-z_$][\w$]*)", fancy_regex::escape(&v)));
        for r in scope.find_all(&rx) {
            let f = r.groups[1].clone().unwrap();
            let ln = js::line_of(&f_code.u, m.index + r.index);
            if let Some(e) = reads.iter_mut().find(|e| e.0 == f) {
                e.1.push(ln);
            } else {
                reads.push((f, vec![ln]));
            }
        }
    }
    ck.ok(
        &format!(
            "putAttendance() 호출처 {}곳 ({}) — 모두 결과를 변수에 받는다",
            call_sites.len(),
            call_sites.iter().map(|c| format!("{}줄", c.line)).collect::<Vec<_>>().join(", ")
        ),
        call_sites.len() >= 3 && call_sites.iter().all(|c| c.v.is_some()),
        &call_sites.iter().filter(|c| c.v.is_none()).map(|c| format!("{}줄 결과 버림", c.line)).collect::<Vec<_>>().join(", "),
    );
    let front_reads: Vec<String> = reads.iter().map(|e| e.0.clone()).collect();
    ck.ok(
        &format!(
            "정본이 응답에서 읽는 필드 {} — {}",
            show(&front_reads),
            reads
                .iter()
                .map(|(f, ls)| format!("{f}({}줄)", ls.iter().map(|l| l.to_string()).collect::<Vec<_>>().join(",")))
                .collect::<Vec<_>>()
                .join(" · ")
        ),
        !front_reads.is_empty(),
        "",
    );
    for f in &front_reads {
        ck.ok(
            &format!("정본이 읽는 \"{f}\" 를 워커가 돌려준다"),
            worker_resp.contains(f),
            &format!("워커 응답 {}", show(&worker_resp)),
        );
    }
    ck.ok("정본이 응답에서 skipped 를 읽는다 — 건너뛴 사람을 화면이 알린다", front_reads.iter().any(|x| x == "skipped"), "");

    ck.section("5. 응답 — api() 는 j.ok 로 성공을 판정한다");
    let api_range = js::body_range_of(&f_code.u, "async function api(");
    let api_code = match api_range {
        Some(r) => f_code.slice(r.start, r.end),
        None => Text::from_str(""),
    };
    ck.ok("정본 api() 가 응답의 .ok 를 본다", api_code.test(&js::re(r"\.ok\b")), "");
    ck.ok("워커 성공 응답의 ok 가 true 다", successes.len() == 1, "");
    let ok_false = js::re(r"\bok\s*:\s*false\b");
    let err_key = js::re(r"\berror\s*:");
    let err_keys_ok = h_code.find_all(&cjson).iter().all(|m| {
        let open = m.end - 1;
        let end = js::block_end(&h_code.u, open).unwrap_or(h_code.len().saturating_sub(1));
        let seg = js::s(&h_code.u[open..end.max(open)]);
        !ok_false.is_match(&seg).unwrap_or(false) || err_key.is_match(&seg).unwrap_or(false)
    });
    ck.ok(
        "워커 실패 응답(ok:false)마다 error 필드가 있다 · 정본 api() 가 j.error 를 읽는다",
        err_keys_ok && api_code.test(&js::re(r"\.error\b")),
        "",
    );
    ck.finish()
}
