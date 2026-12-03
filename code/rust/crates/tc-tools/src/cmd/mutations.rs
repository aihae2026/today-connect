//! verify-contract-mutations.mjs — 계약 검사 두 개가 정말 결함을 잡는지 보는 변이 시험.
//!
//! JS 판과 같은 변이 14개를 같은 규칙(from 이 정확히 1곳, all 이면 1곳 이상)으로 심고,
//! 이 바이너리의 verify-attendance-contract / verify-worker-contract 하위 명령을 돌린다.
//! 주의: Rust 판 verify-attendance-contract 는 §1~3 정적 검사만 하므로, 동적 검사(§4~8)만 잡던
//! 변이는 Rust 판에서 "놓침" 으로 나올 수 있다(그것이 이 도구가 보여 줘야 하는 사실이다).

use crate::paths;
use std::process::Command;

struct Mut {
    id: &'static str,
    tool: &'static str,
    on_canon: bool,
    from: &'static str,
    to: &'static str,
    all: bool,
}
const ATT: &str = "verify-attendance-contract";
const WRK: &str = "verify-worker-contract";

const MUTS: &[Mut] = &[
    Mut { id: "M1 sessionDate 를 배열로 보냄 (1차 blocker 그대로)", tool: ATT, on_canon: true,
        from: "roundNo: roundNoOf(sessionDate), sessionDate,", to: "roundNo: roundNoOf(sessionDate), sessionDate: [sessionDate],", all: false },
    Mut { id: "M2 제출 경로가 roundNo 를 따로 만듦 (두 벌째)", tool: ATT, on_canon: true,
        from: "const r = await putAttendance(cls, idx, list.map(", to: "const roundNo = idx + 1; const r = await putAttendance(cls, idx, list.map(", all: false },
    Mut { id: "M3 회차식 +1 → +2", tool: ATT, on_canon: true,
        from: "- ROUND_EPOCH_UTC) / 86400000 / 7) + 1;", to: "- ROUND_EPOCH_UTC) / 86400000 / 7) + 2;", all: false },
    Mut { id: "M4 기준일 2026-01-01 → 2026-01-05", tool: ATT, on_canon: true,
        from: "const ROUND_EPOCH_UTC = Date.UTC(2026, 0, 1);", to: "const ROUND_EPOCH_UTC = Date.UTC(2026, 0, 5);", all: false },
    Mut { id: "M5 빈 상태를 걸러내고 보냄 (C2 위반 — 삭제가 안 간다)", tool: ATT, on_canon: true,
        from: "rows: rows.map(r => ({ memberNo: r.memberNo, status: r.status || \"\" })),",
        to: "rows: rows.filter(r => r.status).map(r => ({ memberNo: r.memberNo, status: r.status || \"\" })),", all: false },
    Mut { id: "M6 roundNo = 열 번호(colIdx+1) — 날짜가 아닌 열로 셈", tool: ATT, on_canon: true,
        from: "roundNo: roundNoOf(sessionDate), sessionDate,", to: "roundNo: colIdx + 1, sessionDate,", all: false },
    Mut { id: "M7 워커가 회차를 다시 계산 (계산 지점 둘)", tool: ATT, on_canon: false,
        from: "const rawRound = body.roundNo;",
        to: "const rawRound = Math.floor((Date.parse(body.sessionDate) - Date.UTC(2026, 0, 1)) / 86400000 / 7) + 1;", all: false },
    Mut { id: "M8 셀 클릭이 putAttendance() 를 우회해 api() 직접 호출", tool: ATT, on_canon: true,
        from: "const j = await putAttendance(cls, colIdx, [{ memberNo: row.memberNo, status }]);",
        to: "const j = await api(\"/api/attendance\", { method:\"PUT\", body:{ classId: cls.id, roundNo: colIdx+1, sessionDate: sessionDateOf(cls, colIdx), rows:[{ memberNo: row.memberNo, status }] } });", all: false },
    Mut { id: "W1 워커 응답 skipped → skippedRows", tool: WRK, on_canon: false,
        from: "ok: true, saved, deleted, skipped,", to: "ok: true, saved, deleted, skippedRows: skipped,", all: false },
    Mut { id: "W2 워커 응답에서 deleted 누락 (C2 응답)", tool: WRK, on_canon: false,
        from: "ok: true, saved, deleted, skipped,", to: "ok: true, saved, skipped,", all: false },
    Mut { id: "W3 정본이 j.skippedRows 를 읽음 (워커는 skipped)", tool: WRK, on_canon: true,
        from: "if((j.skipped || []).length) throw new Error(`${row.name}", to: "if((j.skippedRows || []).length) throw new Error(`${row.name}", all: false },
    Mut { id: "W4 워커 필수 필드에서 sessionDate 제거", tool: WRK, on_canon: false,
        from: "for (const f of [\"classId\", \"roundNo\", \"sessionDate\", \"rows\"])", to: "for (const f of [\"classId\", \"roundNo\", \"rows\"])", all: false },
    Mut { id: "W5 정본 본문 필드 sessionDate → date", tool: WRK, on_canon: true,
        from: "roundNo: roundNoOf(sessionDate), sessionDate,", to: "roundNo: roundNoOf(sessionDate), date: sessionDate,", all: false },
    Mut { id: "W6 워커 rows 항목 키 row.status → row.state", tool: WRK, on_canon: false,
        from: "row.status", to: "row.state", all: true },
];

fn tmp_dir() -> std::path::PathBuf {
    let base = std::env::temp_dir();
    let n: u64 = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
    let d = base.join(format!("tc-mut-{:06x}{}", n & 0xffffff, std::process::id()));
    let _ = std::fs::create_dir_all(&d);
    d
}

pub fn run(_args: &[String]) -> i32 {
    let root = paths::root();
    let canon = super::read_utf8(&root.join("deploy/index.html")).unwrap_or_default();
    let worker = super::read_utf8(&root.join("backend-base/worker/src/attendance.js")).unwrap_or_default();
    let exe = std::env::current_exe().expect("실행 파일 경로");
    let (mut pass, mut fail) = (0, 0);
    let dir = tmp_dir();
    println!("변이 사본 폴더: {} (끝나면 지움)\n", dir.display());
    for m in MUTS {
        let src = if m.on_canon { &canon } else { &worker };
        let n = src.matches(m.from).count();
        if n == 0 || (!m.all && n != 1) {
            fail += 1;
            println!("  ✗ {}  → 치환 대상이 {}곳 — 변이 자체가 안 됨. 정본이 바뀌었으면 MUTS 의 from 을 맞추라", m.id, n);
            continue;
        }
        let mutated = src.replace(m.from, m.to);
        let cf = dir.join("canon.html");
        let wf = dir.join("attendance.js");
        let _ = std::fs::write(&cf, if m.on_canon { &mutated } else { &canon });
        let _ = std::fs::write(&wf, if m.on_canon { &worker } else { &mutated });
        let r = Command::new(&exe)
            .arg(m.tool)
            .arg(format!("--canon={}", cf.display()))
            .arg(format!("--worker={}", wf.display()))
            .env("TC_ROOT", &root)
            .output();
        let (status, out) = match r {
            Ok(o) => (o.status.code(), format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr))),
            Err(e) => (None, e.to_string()),
        };
        let hit_re = crate::js::re(r"^\s*[✗✘] ");
        let hits: Vec<String> = out
            .split('\n')
            .filter(|l| hit_re.is_match(l).unwrap_or(false))
            .map(|l| crate::js::slice(&crate::js::trim(l), 2, usize::MAX))
            .collect();
        let caught = status != Some(0) && !hits.is_empty();
        let short = m.tool.replace("verify-", "");
        if caught {
            pass += 1;
            println!("  ✓ {}  — {} 가 {}건 잡음", m.id, short, hits.len());
        } else {
            fail += 1;
            let st = status.map(|s| s.to_string()).unwrap_or_else(|| "null".into());
            println!("  ✗ {}  → 검사가 통과해 버림 (종료 {st}) — 이 결함은 지금 검사에 뚫려 있다", m.id);
        }
        if let Some(h) = hits.first() {
            println!("      · {}", crate::js::slice(h, 0, 140));
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    let head = if fail == 0 { "전체 통과".to_string() } else { format!("{fail}건 실패") };
    println!("\n{head} — 변이 {}개 중 {pass}개 잡힘 · {fail}개 놓침", MUTS.len());
    if fail == 0 { 0 } else { 1 }
}
