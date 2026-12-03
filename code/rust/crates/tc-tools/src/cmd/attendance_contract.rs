//! verify-attendance-contract.mjs — 출결 저장 계약(C1·C2).
//!
//! §1~3(정적: 주석·문자열을 걷어낸 소스 검사)은 그대로 옮겼다.
//! §4~8(동적: jsdom 으로 정본을 실행해 실제 PUT 본문을 본다)은 JS 엔진과 DOM 이 있어야 해서 옮기지 않았다.
//! 그 부분은 `node backend-base/tools/verify-attendance-contract.mjs` 가 계속 맡는다.

use super::Checker;
use crate::js::{self, Hit, Range, Text};
use crate::paths;

fn lines(h: &[Hit]) -> String {
    h.iter().map(|x| x.line.to_string()).collect::<Vec<_>>().join(", ")
}
fn in_range(r: Option<Range>, idx: usize) -> bool {
    matches!(r, Some(r) if idx >= r.start && idx < r.end)
}
/// `re` 에 걸린 곳 중 바로 뒤가 `=` 인 것은 뺀다 — JS 의 `(?!=)` 와 같다.
fn not_followed_eq(t: &Text, hits: Vec<Hit>) -> Vec<Hit> {
    hits.into_iter().filter(|h| t.u.get(h.end) != Some(&(b'=' as u16))).collect()
}

pub fn run(args: &[String]) -> i32 {
    let root = paths::root();
    let html = paths::arg_of(args, "canon").unwrap_or_else(|| root.join("deploy/index.html"));
    let worker = paths::arg_of(args, "worker").unwrap_or_else(|| root.join("backend-base/worker/src/attendance.js"));
    let agent_src = root.join("agent/src");
    let mut ck = Checker::default();

    println!("대상: {} · {}", paths::rel(&html), paths::rel(&worker));
    let Ok(html_src) = super::read_utf8(&html) else {
        eprintln!("ENOENT: no such file or directory, open '{}'", html.display());
        return 1;
    };
    let raw = Text::new(js::inline_script_of(&html_src));
    let code = Text::new(js::strip_comments_and_strings(&raw.u));
    let weight = |t: &Text| t.u.iter().filter(|&&c| !js::is_space(c)).count();
    let kept = weight(&code);
    let total = weight(&raw);
    ck.ok(
        &format!("주석·문자열 걷어내기가 정상 (실행 코드 {}% 남음)", js::round_half_up(kept as f64 / total as f64 * 100.0)),
        (kept as f64) > total as f64 * 0.35,
        &format!("{kept}/{total}"),
    );

    let rng = |h: &str| js::body_range_of(&code.u, h);
    let r_put = rng("async function putAttendance(");
    let r_round = rng("function roundNoOf(");
    let r_cell = rng("async function saveAttendanceToServer(");
    let r_submit = rng("async function submitAttendance(");
    let r_folder = rng("async function fsApplyPlan(");

    ck.section("1. roundNo 를 만드는 실행 코드는 한 곳뿐이다 (C1)");
    ck.ok("putAttendance() · roundNoOf() 함수가 정본에 있다", r_put.is_some() && r_round.is_some(), "");
    let mut makers = code.find_all(&js::re(r"\broundNo\s*:"));
    makers.extend(not_followed_eq(&code, code.find_all(&js::re(r"\broundNo\s*="))));
    let ml = lines(&makers);
    ck.ok(
        &format!("roundNo 를 만드는 자리가 정본 전체에 정확히 1곳 ({}줄)", if ml.is_empty() { "없음" } else { &ml }),
        makers.len() == 1,
        &format!("{}곳", makers.len()),
    );
    ck.ok("그 1곳이 putAttendance() 안이다", makers.len() == 1 && in_range(r_put, makers[0].index), "");
    let round_value = if makers.len() == 1 { js::s(&code.u[makers[0].index..(makers[0].index + 60).min(code.len())]) } else { String::new() };
    ck.ok(
        "그 값은 roundNoOf(sessionDate) 다 — 열 번호(colIdx·cur+1)가 아니다",
        js::test(r"^roundNo\s*:\s*roundNoOf\(\s*sessionDate\s*\)", &round_value),
        &js::slice(&js::trim(&round_value), 0, 50),
    );

    ck.section("2. 회차 계산식은 정본 roundNoOf() 한 곳뿐이다 — 워커·에이전트에 두 벌째가 없다");
    let epoch_re = js::re(r"Date\.UTC\(\s*2026\s*,\s*0\s*,\s*1\s*\)");
    let week_re = js::re(r"86400000\s*/\s*7");
    let epoch = code.find_all(&epoch_re);
    let week = code.find_all(&week_re);
    let el = lines(&epoch);
    let wl = lines(&week);
    ck.ok(
        &format!("기준일 Date.UTC(2026,0,1) 이 정본에 1곳 ({}줄)", if el.is_empty() { "없음" } else { &el }),
        epoch.len() == 1,
        &format!("{}곳", epoch.len()),
    );
    ck.ok(
        &format!("주 단위 나눗셈(86400000/7) 이 정본에 1곳 ({}줄)", if wl.is_empty() { "없음" } else { &wl }),
        week.len() == 1,
        &format!("{}곳", week.len()),
    );
    ck.ok("그 나눗셈이 roundNoOf() 안이다", week.len() == 1 && in_range(r_round, week[0].index), "");
    let rn_body = match r_round {
        Some(r) => code.slice(r.start, r.end),
        None => Text::from_str(""),
    };
    ck.ok("roundNoOf() 가 그 기준일을 쓴다", rn_body.test(&js::re(r"ROUND_EPOCH_UTC|Date\.UTC\(\s*2026\s*,\s*0\s*,\s*1\s*\)")), "");

    let Ok(w_src) = super::read_utf8(&worker) else {
        eprintln!("ENOENT: no such file or directory, open '{}'", worker.display());
        return 1;
    };
    let wcode = Text::new(js::strip_comments_and_strings(&js::u(&w_src)));
    let we = wcode.find_all(&epoch_re).len();
    let ww = wcode.find_all(&week_re).len();
    ck.ok(
        "워커(attendance.js) 실행 코드에 기준일·주 나눗셈이 없다 (주석 인용은 제외)",
        we == 0 && ww == 0 && !wcode.test(&js::re(r"roundNoOf\s*\(")),
        &format!("기준일 {we}곳 · 나눗셈 {ww}곳"),
    );
    ck.ok("워커는 body.roundNo 를 받아 쓰기만 한다", wcode.test(&js::re(r"body\.roundNo")), "");

    if agent_src.exists() {
        let mut agent_hits: Vec<String> = Vec::new();
        let rn_call = js::re(r"roundNoOf\s*\(");
        for f in paths::readdir_sorted(&agent_src).into_iter().filter(|n| n.ends_with(".mjs") || n.ends_with(".js")) {
            let src = super::read_utf8(&agent_src.join(&f)).unwrap_or_default();
            let c = Text::new(js::strip_comments_and_strings(&js::u(&src)));
            for h in c.find_all(&epoch_re).into_iter().chain(c.find_all(&week_re)).chain(c.find_all(&rn_call)) {
                agent_hits.push(format!("{f}:{}", h.line));
            }
        }
        ck.ok("에이전트(agent/src) 실행 코드에 회차 계산식이 없다", agent_hits.is_empty(), &agent_hits.join(", "));
    } else {
        println!("  … agent/src 가 없어 에이전트 검사는 건너뜀");
    }

    ck.section("3. 세 저장 경로가 전부 putAttendance() 를 지난다 — 그 안에서 회차·날짜를 따로 만들지 않는다");
    let call_re = js::re(r"\bputAttendance\s*\(");
    let fn_tail = js::re(r"function\s*$");
    let call_sites: Vec<Hit> = code
        .find_all(&call_re)
        .into_iter()
        .filter(|h| !in_range(r_put, h.index) || h.index != r_put.unwrap().start)
        .filter(|h| !fn_tail.is_match(&js::s(&code.u[h.index.saturating_sub(12)..h.index])).unwrap_or(false))
        .collect();
    ck.ok(
        &format!("putAttendance() 호출이 3곳 이상 ({}줄)", lines(&call_sites)),
        call_sites.len() >= 3,
        &format!("{}곳", call_sites.len()),
    );
    for (r, label) in [
        (r_cell, "셀 클릭 saveAttendanceToServer()"),
        (r_submit, "일괄 제출 submitAttendance()"),
        (r_folder, "폴더 동기화 fsApplyPlan()"),
    ] {
        let body = match r {
            Some(r) => code.slice(r.start, r.end),
            None => Text::from_str(""),
        };
        ck.ok(&format!("{label} 가 putAttendance() 를 부른다"), r.is_some() && body.test(&call_re), if r.is_some() { "" } else { "함수 없음" });
        let mut own = not_followed_eq(&body, body.find_all(&js::re(r"\broundNo\s*[:=]")));
        own.extend(not_followed_eq(&body, body.find_all(&js::re(r"\bsessionDate\s*[:=]"))));
        own.extend(body.find_all(&js::re(r"\bclassDatesISO\s*\(")));
        own.extend(body.find_all(&js::re(r"\broundNoOf\s*\(")));
        ck.ok(
            &format!("{label} 안에서 roundNo·sessionDate·classDatesISO 를 직접 만들지 않는다"),
            r.is_some() && own.is_empty(),
            &own.iter().map(|h| js::trim(&h.text)).collect::<Vec<_>>().join(", "),
        );
    }
    let line_is_blank = |idx: usize| {
        let a = js::last_index_of_unit(&code.u, 10, idx).map(|x| x + 1).unwrap_or(0);
        let b = js::index_of(&code.u, &[10], idx).unwrap_or(code.len());
        js::trim(&js::s(&code.u[a..b])).is_empty()
    };
    let api_hits: Vec<Hit> = raw.find_all(&js::re(r#"["'`]/api/attendance["'`]"#)).into_iter().filter(|h| !line_is_blank(h.index)).collect();
    let al = lines(&api_hits);
    ck.ok(
        &format!("\"/api/attendance\" 호출이 정본에 1곳이고 putAttendance() 안이다 ({}줄)", if al.is_empty() { "없음" } else { &al }),
        api_hits.len() == 1 && in_range(r_put, api_hits[0].index),
        &format!("{}곳", api_hits.len()),
    );
    let put_body = match r_put {
        Some(r) => code.slice(r.start, r.end),
        None => Text::from_str(""),
    };
    ck.ok(
        "putAttendance() 는 sessionDate 를 sessionDateOf(cls, colIdx) 한 번으로 만든다",
        put_body.test(&js::re(r"const\s+sessionDate\s*=\s*sessionDateOf\(\s*cls\s*,\s*colIdx\s*\)")),
        "",
    );
    ck.ok(
        "putAttendance() 는 status 를 걸러내지 않는다 — 빈 값은 \"\" 로 보낸다 (C2)",
        put_body.test(&js::re(r"status\s*:\s*r\.status\s*\|\|\s*")) && !put_body.test(&js::re(r"\.filter\s*\(")),
        "",
    );

    println!("\n▌4~8. 동적 검사 — Rust 판에서는 생략");
    println!("  … roundNoOf() 값·실제 PUT 본문·세 경로 교차 비교는 정본을 jsdom 으로 실행해야 한다");
    println!("  … node backend-base/tools/verify-attendance-contract.mjs 로 확인할 것");
    ck.finish()
}
