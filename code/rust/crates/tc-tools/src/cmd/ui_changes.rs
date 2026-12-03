//! verify-ui-changes.mjs — 화면 표시 회귀.
//!
//! §4~6(소스 글자 검사: SSO 왕복 slug 복원·네이버 실패 사유·개발자 기관 등록 slug)은 그대로 옮겼다.
//! §1~3(jsdom 실클릭: 열 제목·코드 입력창·강사/담당 span)은 정본을 실행해야 해서 옮기지 않았다.

use crate::js::{self, Text};
use crate::paths;

struct A {
    failures: usize,
}
impl A {
    fn assert(&mut self, cond: bool, msg: &str) {
        if cond {
            println!("  ✔ {msg}");
        } else {
            println!("  ✘ {msg}");
            self.failures += 1;
        }
    }
}

/// src.search(re) → UTF-16 index
fn search(t: &Text, p: &str) -> Option<usize> {
    t.find(&js::re(p)).map(|h| h.index)
}
fn block_of(src: &Text, start_re: &str, end_re: &str) -> Text {
    let Some(s) = search(src, start_re) else { return Text::from_str("") };
    let rest = src.slice(s, src.len());
    match search(&rest, end_re) {
        None => rest,
        Some(e) => rest.slice(0, e),
    }
}

fn verify_source(a: &mut A, src_s: &str) {
    let src = Text::from_str(src_s);
    let slug = block_of(&src, r"const\s+INST_SLUG_KEY\s*=", r"const\s+NEED_SLUG_MSG\b");
    a.assert(slug.len() > 0, "INST_SLUG 구역(INST_SLUG_KEY ~ NEED_SLUG_MSG)을 소스에서 찾음");
    a.assert(
        slug.test(&js::re(r#"const\s+INST_SLUG_KEY\s*=\s*["']todaysconnection\.instSlug["']"#)),
        "INST_SLUG_KEY 가 \"todaysconnection.instSlug\" 값으로 있음 — 키가 바뀌면 왕복 전후가 서로 다른 칸을 본다",
    );
    a.assert(
        slug.test(&js::re(r"sessionStorage\.setItem\(\s*INST_SLUG_KEY\s*,")),
        "기관 주소로 들어오면 sessionStorage 에 적어 둠 — 안 적으면 돌아왔을 때 되살릴 값이 없다",
    );
    let sso = r"/(?=[^/\n]*code)(?=[^/\n]*state)(?=[^/\n]*error)[^/\n]+/\s*\.test\(\s*location\.search\s*\)";
    a.assert(
        slug.test(&js::re(sso)),
        "★ 기관 주소 복원은 SSO 콜백일 때만 — code/state/error 검사가 빠지면 루트 접속자가 지난 기관으로 끌려간다",
    );
    let guard_at = search(&slug, sso);
    let restore_at = search(&slug, r"sessionStorage\.getItem\(\s*INST_SLUG_KEY");
    a.assert(
        matches!((guard_at, restore_at), (Some(g), Some(r)) if g < r),
        "SSO 콜백 검사가 sessionStorage 읽기보다 앞에 있음 — 순서가 뒤집히면 검사해도 이미 되살린 뒤다",
    );
    a.assert(
        slug.test(&js::re(r#"history\.replaceState\([^;]*?["']/["']\s*\+"#)),
        "복원할 때 history.replaceState 로 주소창도 기관 주소로 되돌림 — 안 되돌리면 새로고침에서 재발한다",
    );
    a.assert(
        slug.test(&js::re(r"try\s*\{[^{}]*sessionStorage\.setItem\(\s*INST_SLUG_KEY[^{}]*\}\s*catch"))
            && slug.test(&js::re(r"try\s*\{[^{}]*sessionStorage\.getItem\(\s*INST_SLUG_KEY[^{}]*\}\s*catch")),
        "sessionStorage 읽기·쓰기가 모두 try/catch 안에 있음 — 사생활 보호 모드에서 던지면 화면이 백지가 된다",
    );

    let naver = block_of(&src, r"function\s+handleNaverReturn\s*\(", r"\n\}");
    a.assert(naver.len() > 0, "handleNaverReturn 구역을 소스에서 찾음");
    let desc = naver.find(&js::re(r#"(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*qs\.get\(\s*["']error_description["']\s*\)"#));
    a.assert(desc.is_some(), "네이버가 준 error_description 을 읽음 — 안 읽으면 '취소'와 '미등록 아이디'를 구분할 수 없다");
    let shown = match &desc {
        Some(d) => {
            let v = d.groups[1].clone().unwrap();
            let vr = js::re(&format!(r"\b{}\b", fancy_regex::escape(&v)));
            naver.find_all(&js::re(r"alert\(")).iter().any(|m| {
                let seg = naver.slice(m.index, m.index + 400);
                seg.test(&vr)
            })
        }
        None => false,
    };
    a.assert(shown, "읽은 error_description 을 alert 로 사용자에게 보여 줌 — 콘솔에만 남기면 현장에서 못 본다");
    let mm_at = search(&naver, r"state\s*!==");
    let mm_branch = match mm_at {
        None => String::new(),
        Some(i) => {
            let rest = naver.slice(i, naver.len());
            match rest.find(&js::re(r"\breturn\b")) {
                Some(h) => js::s(&rest.u[..h.index]),
                None => rest.s.clone(),
            }
        }
    };
    a.assert(
        mm_at.is_some() && js::test(r"console\.error\(", &mm_branch) && js::test(r"alert\(", &mm_branch),
        "state 불일치 때 console.error 로 끝내지 않고 alert 로 사용자에게도 알림 — 조용한 실패가 가장 비쌌다",
    );

    a.assert(
        src.test(&js::re(r#"<input[^>]*\bid="devInstSlug""#)),
        "개발자 기관 등록 화면에 접속주소 입력칸(#devInstSlug)이 있음 — 없으면 주소를 별도 API 로만 붙일 수 있다",
    );
    a.assert(
        src.test(&js::re(r#"\$\(\s*["']devInstSlug["']\s*\)\s*\.value"#)),
        "접속주소 입력칸의 값을 실제로 읽음 — 읽지 않으면 무엇을 쳐도 주소 없이 등록된다",
    );
    a.assert(dev_inst_body_has_domain_slug(&src), "POST /api/dev/institutions 본문에 domain 과 slug 가 함께 실림 — slug 가 빠지면 입력칸이 조용히 무시된다");
}

/// JS: /api\(\s*["']\/api\/dev\/institutions["'][\s\S]{0,200}?body\s*:\s*\{(?=[^}]*\bdomain\b)(?=[^}]*\bslug\b)[^}]*\}/
/// 큰 문서 전체에 전방탐색을 거는 역추적을 피하려고, 시작점(api("/api/dev/institutions"))마다 나눠 본다.
fn dev_inst_body_has_domain_slug(src: &Text) -> bool {
    let head = js::re(r#"api\(\s*["']/api/dev/institutions["']"#);
    let tail = js::re(r"^[\s\S]{0,200}?body\s*:\s*\{(?=[^}]*\bdomain\b)(?=[^}]*\bslug\b)[^}]*\}");
    for h in src.find_all(&head) {
        let rest = js::s(&src.u[h.end..(h.end + 2000).min(src.len())]);
        if tail.is_match(&rest).unwrap_or(false) {
            return true;
        }
    }
    false
}

pub fn run(_args: &[String]) -> i32 {
    let root = paths::root();
    let canon = root.join("deploy/index.html");
    let targets = [canon.clone(), canon];
    let mut a = A { failures: 0 };
    for f in &targets {
        println!("\n=== {} ===", paths::rel(f));
        println!("  … §1~3(jsdom 실클릭)은 Rust 판에서 생략 — node backend-base/tools/verify-ui-changes.mjs");
        let src = match super::read_utf8(f) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("{e}");
                return 1;
            }
        };
        verify_source(&mut a, &src);
    }
    let head = if a.failures == 0 { "전체 통과".to_string() } else { format!("{}건 실패", a.failures) };
    println!("\n{head} — {}개 파일 검증", targets.len());
    if a.failures == 0 { 0 } else { 1 }
}
