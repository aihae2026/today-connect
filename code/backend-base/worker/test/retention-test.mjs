/*
 * PC 원본 전환 — 학기 경계 서버 정리(/api/pc/retention/*) 시험 (2026-10-13 신규). 설계안 §3 · 부록 C-6.
 *
 *   R0. 관문 — pc 모드만 · 설치 식별자 일치 · 학기 미등록(NO_TERM)
 *   R1. 제안 — 창 밖 행만 묶음으로(수업별 예외 · 아직 안 시작한 예외 · NULL 날짜 제외 · 퇴록 등록 조건) · ack 안 된 묶음 제외 · 종료 요청 수업 제외
 *   R2. commit 거절 — 해시 불일치 · 건수 불일치 · 백업 없음/오래됨/제안 이전 · 학기표 변경 · 만료 · 모르는 제안 · ack 안 됨 · 종료 요청 중 → 전부 409 + 삭제 0
 *   R3. commit 성공 — ★ 창 안 행은 한 줄도 안 사라진다(같은 달 안에 창 경계가 있어도) · 기관 격리 · 삭제 사건 0 · 이력 · 멱등(replay)
 *   R4. 받은편지함 keep14 정리 · 다음 제안은 비어 있다 · ack 뒤 제외됐던 묶음이 나온다
 *
 * 시간·순서 의존 없음 — 날짜는 전부 오늘(KST) 기준 상대값이고, 만료는 표를 직접 고쳐 재현한다.
 * 실행: cd backend-base/worker && node test/retention-test.mjs
 */
import { setup, harness, TODAY, read } from "./pcsync-helpers.mjs";
import { institutionWindow, WINDOW, computeBuckets } from "../src/retention.js";
import { dbFor } from "../src/db.js";

const { ok, section, done } = harness();
const T = await setup();
const { insts, setMode, call, seed, outbox, count } = T;

/* 새 이행(정리 제안 표)을 두 기관 DB 에 건다 — schema-d1.sql 에는 아직 없다. */
const MIG = read("../../sql/migrate-d1-retention.sql");
insts.sample.db._raw.exec(MIG);
insts.demo.db._raw.exec(MIG);

/* ── 날짜 도우미 — 전부 오늘 기준 상대 ───────────────────────────────────── */
const d = (iso, days) => new Date(Date.parse(iso + "T00:00:00Z") + days * 86400e3).toISOString().slice(0, 10);
const monthOf = (iso) => iso.slice(0, 7);
/* 보관 하한 K = 석 달 전 달의 15일 — 같은 달 안에 창 경계가 생기게(14일은 밖, 16일은 안). */
const K = (() => { const t = new Date(TODAY + "T00:00:00Z"); t.setUTCMonth(t.getUTCMonth() - 3, 15); return t.toISOString().slice(0, 10); })();
const O = d(K, -40);                 /* c2 의 수업별 예외 시작일(기관 하한보다 앞) */
const ISO = (daysAgo) => new Date(Date.now() - daysAgo * 86400e3).toISOString();

const raw = (slug) => insts[slug].db._raw;
function addTerms(slug, terms) {
  for (const t of terms) raw(slug).prepare("INSERT INTO terms (id, name, start_date, end_date, sort) VALUES (?,?,?,?,?)").run(t.id, t.name, t.start, t.end, t.sort || 0);
}
function enrId(slug, classId, no) { return raw(slug).prepare("SELECT id FROM enrollments WHERE class_id=? AND member_no=?").get(classId, no).id; }
let roundSeq = 100;
function addAtt(slug, classId, no, date, status = "출석") {
  raw(slug).prepare("INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at, recorded_by) VALUES (?,?,?,?,?,?)")
    .run(enrId(slug, classId, no), roundSeq++, date, status, "2026-01-01T00:00:00.000Z", "seed");
}
function addNotice(slug, classId, no, date) {
  raw(slug).prepare("INSERT INTO absence_notices (class_id, member_no, session_date, method) VALUES (?,?,?,?)").run(classId, no, date, "전화");
}
function setEnr(slug, classId, no, status, createdAt) {
  raw(slug).prepare("UPDATE enrollments SET status=?, created_at=? WHERE class_id=? AND member_no=?").run(status, createdAt, classId, no);
}
function emit(slug, kind, key) {
  raw(slug).prepare("INSERT INTO pc_outbox (op_id, kind, key, payload) VALUES (?,?,?,?)").run(crypto.randomUUID(), kind, key, "{}");
  raw(slug).prepare("INSERT INTO pc_sync_state (id, head_seq) VALUES (1,(SELECT MAX(seq) FROM pc_outbox)) ON CONFLICT(id) DO UPDATE SET head_seq=(SELECT MAX(seq) FROM pc_outbox)").run();
}
/* ★ 창 안 행의 전체 스냅숏 — commit 전후가 바이트 단위로 같아야 한다(어떤 변이에서도). */
function inWindowSnapshot(slug) {
  const r = raw(slug);
  const att = r.prepare(`SELECT e.class_id, e.member_no, a.round_no, a.session_date, a.status FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id
                          WHERE NOT ${WINDOW("e.class_id", "a.session_date")} ORDER BY a.id`).all(K, TODAY);
  const nt = r.prepare(`SELECT class_id, member_no, session_date FROM absence_notices n WHERE NOT ${WINDOW("n.class_id", "n.session_date")} ORDER BY id`).all(K, TODAY);
  const en = r.prepare(`SELECT class_id, member_no, status FROM enrollments e WHERE NOT ${WINDOW("e.class_id", "substr(e.created_at,1,10)")} ORDER BY id`).all(K, TODAY);
  return JSON.stringify({ att, nt, en });
}
const allRows = (slug) => JSON.stringify({
  a: raw(slug).prepare("SELECT * FROM attendance ORDER BY id").all(), n: raw(slug).prepare("SELECT * FROM absence_notices ORDER BY id").all(),
  e: raw(slug).prepare("SELECT * FROM enrollments ORDER BY id").all(), m: raw(slug).prepare("SELECT * FROM members ORDER BY member_no").all(),
});

/* ── 데이터 ──────────────────────────────────────────────────────────────── */
await seed("sample", {
  classes: [{ id: "c1", name: "노래교실" }, { id: "c2", name: "예외반" }, { id: "c3", name: "미래예외반" }, { id: "c4", name: "미확인반" }],
  members: ["M001", "M002", "M003", "M004", "M005", "M006", "M007", "M008"].map((no) => ({ no, name: "회원" + no })),
  enrollments: [
    /* M006(이번 학기 퇴록)은 M004 보다 **앞 id** — DELETE 의 id 상한이 created_at 창 조건을 가리지 못하게 */
    { classId: "c1", no: "M001" }, { classId: "c1", no: "M002" }, { classId: "c1", no: "M006" }, { classId: "c1", no: "M004" }, { classId: "c1", no: "M005" }, { classId: "c1", no: "M008" },
    { classId: "c2", no: "M003" }, { classId: "c3", no: "M001" }, { classId: "c4", no: "M007" },
  ],
});
await seed("demo", { classes: [{ id: "c1", name: "평가반" }], members: [{ no: "P001", name: "평가회원" }], enrollments: [{ classId: "c1", no: "P001" }] });
setMode("sample", "pc", "inst-sample");
setMode("demo", "pc", "inst-demo");
const pc = (method, url, body, extra = {}) => call(method, url, { auth: "pc:sample", body, ...extra });
const pcm = (method, url, body) => call(method, url, { auth: "pc:demo", body });

/* sample 학기: 직전 학기 [K-200, K-30] · 현재 학기 [K, 오늘+60] → 하한 K. */
addTerms("sample", [{ id: "tm1", name: "지난학기", start: d(K, -200), end: d(K, -30), sort: 0 }, { id: "tm2", name: "이번학기", start: K, end: d(TODAY, 60), sort: 1 }]);
raw("sample").prepare("INSERT INTO class_terms (class_id, start_date, end_date) VALUES (?,?,?)").run("c2", O, d(TODAY, 30));        /* 시작한 예외 */
raw("sample").prepare("INSERT INTO class_terms (class_id, start_date, end_date) VALUES (?,?,?)").run("c3", d(TODAY, 10), d(TODAY, 90)); /* 아직 안 시작한 예외 */

addAtt("sample", "c1", "M001", d(K, -120), "출석"); /* ★ 가장 낮은 id — c1 의 다른 달 · ack 안 됨 → 그 달만 제외. id 상한이 월 조건을 가리지 못하게 맨 앞에 */
addAtt("sample", "c1", "M001", d(K, -1), "결석");   /* 밖 · K 와 같은 달 */
addAtt("sample", "c1", "M001", d(K, 1), "출석");    /* ★ 안 · 같은 달 — 절대 안 지워져야 */
addAtt("sample", "c1", "M002", d(K, -60), "출석");  /* 밖 · 다른 달 */
raw("sample").prepare("INSERT INTO attendance (enrollment_id, round_no, session_date, status) VALUES (?,?,NULL,'출석')").run(enrId("sample", "c1", "M002"), 999); /* 날짜 없음 */
addNotice("sample", "c1", "M001", d(K, -1));        /* 밖 */
addNotice("sample", "c1", "M001", d(K, 1));         /* 안 */
addAtt("sample", "c2", "M003", d(O, -1), "출석");   /* 밖(예외 시작 전) */
addAtt("sample", "c2", "M003", d(O, 1), "출석");    /* ★ 안(예외 안 · 기관 하한 K 보다는 앞) — 안 지워져야 */
addAtt("sample", "c3", "M001", d(K, -100), "출석"); /* 예외가 미래 → 이 수업은 정리 안 함 */
addAtt("sample", "c4", "M007", d(K, -70), "출석");  /* ack 안 된 사건이 걸린 수업 */
setEnr("sample", "c1", "M004", "inactive", d(K, -100) + "T00:00:00.000Z");   /* 퇴록 · 창 안 흔적 없음 → 정리 대상 */
setEnr("sample", "c1", "M005", "inactive", d(K, -100) + "T00:00:00.000Z");   /* 퇴록 · 창 안 출결 있음 → 제외 */
addAtt("sample", "c1", "M005", d(K, 2), "출석");
setEnr("sample", "c1", "M006", "inactive", TODAY + "T00:00:00.000Z");         /* 퇴록 · 이번 학기에 등록 → 제외 */
setEnr("sample", "c1", "M008", "inactive", d(K, -100) + "T00:00:00.000Z");   /* 퇴록 · 날짜 없는 출결만 있음 → 판정 불가 → 제외 */
raw("sample").prepare("INSERT INTO attendance (enrollment_id, round_no, session_date, status) VALUES (?,?,NULL,'출석')").run(enrId("sample", "c1", "M008"), 998);
emit("sample", "attendance.set", `c4|M007|${d(K, -70)}`);                     /* ack 안 됨 → c4 묶음 제외 */
emit("sample", "attendance.set", `c1|M001|${d(K, -120)}`);
/* 받은편지함 keep14 — 20일 전 ack 는 지워지고 1일 전 ack 는 남는다. */
raw("sample").prepare("INSERT INTO pc_outbox (op_id, kind, key, payload, acked_at) VALUES (?,?,?,?,?)").run("old-acked", "schedule.put", "M001", "{}", ISO(20));
raw("sample").prepare("INSERT INTO pc_outbox (op_id, kind, key, payload, acked_at) VALUES (?,?,?,?,?)").run("new-acked", "schedule.put", "M002", "{}", ISO(1));
/* demo — 같은 날짜의 옛 행. sample 의 commit 이 건드리면 안 된다. */
addTerms("demo", [{ id: "tm1", name: "이번학기", start: K, end: d(TODAY, 60) }]);
addAtt("demo", "c1", "P001", d(K, -1), "출석");

const mAtt = (m) => `c1|${m}`;
const KEY_SAME = mAtt(monthOf(d(K, -1))), KEY_OTHER = mAtt(monthOf(d(K, -60))), KEY_C2 = `c2|${monthOf(d(O, -1))}`, KEY_ENR = "c1|enrollments", KEY_C4 = `c4|${monthOf(d(K, -70))}`;

/* ════════════════════════════════════════════════════════════════════════ */
section("R0. 관문");
{
  setMode("sample", "server");
  ok("server 모드 → 403 PC_MODE_OFF", (await pc("POST", "/api/pc/retention/propose")).json?.code === "PC_MODE_OFF");
  setMode("sample", "pc-migrating");
  ok("pc-migrating 도 403(아직 PC 가 원본이 아니다)", (await pc("POST", "/api/pc/retention/propose")).json?.code === "PC_MODE_OFF");
  setMode("sample", "pc", "inst-sample");
  ok("설치 식별자 없음 → 400", (await pc("POST", "/api/pc/retention/propose", undefined, { install: null })).status === 400);
  ok("다른 설치 식별자 → 403 PC_INSTALL_MISMATCH", (await pc("POST", "/api/pc/retention/propose", undefined, { install: "other-pc" })).json?.code === "PC_INSTALL_MISMATCH");
  setMode("sample", "pc", null);
  /* 통합(2026-10-14): 관문을 pcsync.pcGate(bind:false) 로 바꾸면서 미묶임 코드는 PC_INSTALL_UNBOUND(sync-server 계약). */
  ok("★ 묶이지 않은 기관에 첫 접속이 와도 정리 경로는 묶어 주지 않는다(403 PC_INSTALL_UNBOUND)", (await pc("POST", "/api/pc/retention/propose")).json?.code === "PC_INSTALL_UNBOUND" && T.getMode("sample").pc_install_id === null);
  setMode("sample", "pc", "inst-sample");
  ok("웹 세션 토큰으로는 401", (await call("POST", "/api/pc/retention/propose", { auth: "adm:sample" })).status === 401);

  const w0 = institutionWindow([], TODAY);
  ok("학기 없음 → NO_TERM", !w0.ok && w0.code === "NO_TERM");
  const w1 = institutionWindow([{ id: "a", name: "미래", start: d(TODAY, 5), end: d(TODAY, 90) }], TODAY);
  ok("전부 미래 학기 → NO_TERM", !w1.ok && w1.code === "NO_TERM");
  const w2 = institutionWindow([{ id: "a", name: "지난", start: d(TODAY, -300), end: d(TODAY, -100) }, { id: "b", name: "다음", start: d(TODAY, 5), end: d(TODAY, 90) }], TODAY);
  ok("방학(학기 사이) → 직전 학기 시작일", w2.ok && w2.phase === "break" && w2.keepFrom === d(TODAY, -300) && w2.term.id === "a");
  const w3 = institutionWindow([{ id: "b", name: "이번", start: d(TODAY, -10), end: d(TODAY, 10) }, { id: "a", name: "지난", start: d(TODAY, -300), end: d(TODAY, -100) }], TODAY);
  ok("학기 안 → 그 학기 시작일(정렬은 날짜 기준)", w3.ok && w3.phase === "in-term" && w3.keepFrom === d(TODAY, -10));
  /* 학기 표 비어 있는 기관(라우트) */
  raw("demo").prepare("DELETE FROM terms").run();
  const nt = await pcm("POST", "/api/pc/retention/propose");
  ok("라우트: 학기 미등록 기관 → 409 NO_TERM (Q1)", nt.status === 409 && nt.json.code === "NO_TERM", JSON.stringify(nt.json));
  addTerms("demo", [{ id: "tm1", name: "이번학기", start: K, end: d(TODAY, 60) }]);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("R1. 제안");
let P;
{
  const before = allRows("sample");
  const r = await pc("POST", "/api/pc/retention/propose");
  P = r.json;
  ok("200 · proposalId · termsHash · window.keepFrom = 현재 학기 시작일", r.status === 200 && P.proposalId && P.termsHash && P.window.keepFrom === K && P.window.phase === "in-term" && P.window.term.id === "tm2", JSON.stringify(P.window));
  ok("제안은 아무것도 바꾸지 않는다", allRows("sample") === before);
  const keys = P.buckets.map((b) => b.key);
  ok(`묶음 key = 정확히 4개 [${KEY_SAME}, ${KEY_OTHER}, ${KEY_ENR}, ${KEY_C2}]`, keys.length === 4 && [KEY_SAME, KEY_OTHER, KEY_ENR, KEY_C2].every((k) => keys.includes(k)), keys.join(","));
  const same = P.buckets.find((b) => b.key === KEY_SAME);
  ok("★ 경계 달 묶음: 출결 1 · 결석계 1 (같은 달의 창 안 행은 세지 않는다)", same && same.counts.attendance === 1 && same.counts.notices === 1, JSON.stringify(same));
  ok("수업별 예외 묶음: 예외 시작 전 1건만", P.buckets.find((b) => b.key === KEY_C2)?.counts.attendance === 1);
  ok("퇴록 묶음: M004 만(창 안 출결 있는 M005 · 이번 학기 등록 M006 · 날짜 없는 출결뿐인 M008 제외)", JSON.stringify(P.buckets.find((b) => b.key === KEY_ENR)?.counts) === JSON.stringify({ enrollmentsInactive: 1 }));
  ok("아직 안 시작한 예외의 수업(c3)은 제안에 없고 skipped.notStarted 에", !keys.some((k) => k.startsWith("c3|")) && P.skipped.notStarted.includes("c3"));
  ok("ack 안 된 사건이 걸린 묶음(c4)은 제안에 없고 skipped.unacked 에", !keys.includes(KEY_C4) && P.skipped.unacked.includes(KEY_C4));
  ok("summary", P.summary.attendance === 3 && P.summary.notices === 1 && P.summary.enrollmentsInactive === 1 && P.summary.buckets === 4, JSON.stringify(P.summary));
  ok("제안이 표에 저장됨 · 만료 시각 있음", count("sample", "retention_proposals", `proposal_id='${P.proposalId}'`) === 1 && P.expiresAt > new Date().toISOString());
  ok("GET /proposal(부록 C-6 이름)도 같은 응답 모양", (await pc("GET", "/api/pc/retention/proposal")).json?.buckets?.length === 4);
  /* W16 통합 — 변이 검사(묶음 해시 규칙 변경)가 잡히지 않았다: 구현이 만든 해시를 같은 구현이 다시 확인할 뿐이라서다.
     PC 는 원본 규칙으로 검산하므로, 해시를 JS 원본 computeBuckets(같은 DB·같은 하한)로 다시 계산해 견준다. 앞 단언은 그대로. */
  const oracle = await computeBuckets(dbFor(T.env, { instId: insts.sample.id, slug: "sample" }).db, P.window.keepFrom, TODAY);
  const want = Object.fromEntries(oracle.map((b) => [b.key, b.hash]));
  ok("★ 묶음 해시 = JS 원본 규칙(computeBuckets)으로 다시 계산한 값", P.buckets.length === 4 && P.buckets.every((b) => want[b.key] === b.hash),
    JSON.stringify(P.buckets.map((b) => [b.key, b.hash, want[b.key]])));

  const sl = await pc("GET", `/api/pc/retention/slice?proposalId=${P.proposalId}&key=${encodeURIComponent(KEY_SAME)}`);
  ok("slice: 묶음 원문 · 해시 동일 · 창 안 행 없음", sl.status === 200 && sl.json.hash === same.hash && sl.json.rows.attendance.length === 1 && sl.json.rows.attendance[0].sessionDate === d(K, -1) && sl.json.rows.notices[0].sessionDate === d(K, -1), JSON.stringify(sl.json));
  ok("slice: 제안에 없는 묶음 → 404", (await pc("GET", `/api/pc/retention/slice?proposalId=${P.proposalId}&key=zzz|2020-01`)).status === 404);
  ok("★ 어떤 묶음의 원문에도 창 안(>= 하한) 행이 없다", (await Promise.all(P.buckets.map((b) => pc("GET", `/api/pc/retention/slice?proposalId=${P.proposalId}&key=${encodeURIComponent(b.key)}`))))
    .every((s) => Object.values(s.json.rows).flat().every((row) => !row.sessionDate || (row.sessionDate < K))));
  /* 종료 요청 중 수업은 빠진다 */
  raw("sample").prepare("INSERT INTO class_handover (class_id, requested_by, counts, hash) VALUES ('c2','adm','{}','x')").run();
  const r2 = await pc("POST", "/api/pc/retention/propose");
  ok("종료 요청 중(class_handover) 수업의 묶음은 제안에서 빠진다", !r2.json.buckets.some((b) => b.classId === "c2") && r2.json.skipped.ending.includes(KEY_C2));
  raw("sample").prepare("DELETE FROM class_handover").run();
  /* demo 는 자기 것만 */
  const m = await pcm("POST", "/api/pc/retention/propose");
  ok("기관 격리: demo 제안에는 demo 행만(1묶음 · 출결 1)", m.json.buckets.length === 1 && m.json.buckets[0].counts.attendance === 1, JSON.stringify(m.json.buckets));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("R2. commit 거절 — 전부 409 · 삭제 0");
const hashesOf = (p) => Object.fromEntries(p.buckets.map((b) => [b.key, b.hash]));
{
  const before = allRows("sample"), outboxBefore = outbox("sample").length;
  const good = { proposalId: P.proposalId, hashes: hashesOf(P), backupAt: new Date().toISOString() };
  const cases = [
    ["해시 하나 다름 → RETENTION_MISMATCH", { ...good, hashes: { ...good.hashes, [KEY_SAME]: "0".repeat(64) } }, "RETENTION_MISMATCH"],
    ["묶음 하나 빠짐 → RETENTION_MISMATCH", { ...good, hashes: Object.fromEntries(Object.entries(good.hashes).filter(([k]) => k !== KEY_ENR)) }, "RETENTION_MISMATCH"],
    ["backupAt 없음 → BACKUP_STALE", { ...good, backupAt: undefined }, "BACKUP_STALE"],
    ["backupAt 25시간 전 → BACKUP_STALE", { ...good, backupAt: ISO(25 / 24) }, "BACKUP_STALE"],
    ["backupAt 이 제안보다 앞 → BACKUP_STALE", { ...good, backupAt: new Date(Date.now() - 3600e3).toISOString() }, "BACKUP_STALE"],
    ["backupAt 이 먼 미래 → BACKUP_STALE", { ...good, backupAt: new Date(Date.now() + 3600e3).toISOString() }, "BACKUP_STALE"],
    ["모르는 proposalId → RETENTION_STALE", { ...good, proposalId: "nope" }, "RETENTION_STALE"],
    ["본문 없음 → 400", {}, null],
  ];
  for (const [label, body, code] of cases) {
    const r = await pc("POST", "/api/pc/retention/commit", body);
    ok(label, code ? (r.status === 409 && r.json.code === code) : r.status === 400, `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  }
  /* 24시간 검사만 따로 — 제안을 26시간 전 것으로 꾸며 "제안 이후" 검사를 통과시킨 뒤 25시간 전 백업을 보낸다 */
  const createdAt0 = raw("sample").prepare("SELECT created_at FROM retention_proposals WHERE proposal_id=?").get(P.proposalId).created_at;
  raw("sample").prepare("UPDATE retention_proposals SET created_at=? WHERE proposal_id=?").run(ISO(26 / 24), P.proposalId);
  const old = await pc("POST", "/api/pc/retention/commit", { ...good, backupAt: ISO(25 / 24) });
  ok("★ 제안 이후지만 24시간 넘은 백업 → BACKUP_STALE(too-old)", old.status === 409 && old.json.code === "BACKUP_STALE" && old.json.reason === "too-old", JSON.stringify(old.json).slice(0, 200));
  raw("sample").prepare("UPDATE retention_proposals SET created_at=? WHERE proposal_id=?").run(createdAt0, P.proposalId);
  const mm = await pc("POST", "/api/pc/retention/commit", { ...good, hashes: { ...good.hashes, [KEY_SAME]: "0".repeat(64) } });
  ok("불일치 응답에 어느 묶음이 왜 다른지(server·proposal·sent)", mm.json.buckets?.[KEY_SAME]?.sent === "0".repeat(64) && mm.json.buckets[KEY_SAME].server?.hash, JSON.stringify(mm.json.buckets));

  /* 서버 쪽이 달라진 경우 — 제안 뒤 그 묶음에 행이 늘었다 */
  addAtt("sample", "c1", "M002", d(K, -61), "출석");
  const chg = await pc("POST", "/api/pc/retention/commit", good);
  ok("★ 제안 뒤 서버 행이 바뀜(PC 해시는 제안과 같음) → RETENTION_MISMATCH(서버 재계산이 잡는다)", chg.status === 409 && chg.json.code === "RETENTION_MISMATCH" && chg.json.buckets[KEY_OTHER], JSON.stringify(chg.json).slice(0, 300));
  raw("sample").prepare("DELETE FROM attendance WHERE session_date = ?").run(d(K, -61));

  /* 학기표 변경 */
  raw("sample").prepare("UPDATE terms SET name='이름만바꿈' WHERE id='tm2'").run();
  const tc = await pc("POST", "/api/pc/retention/commit", good);
  ok("학기표가 한 글자라도 바뀜 → TERMS_CHANGED", tc.status === 409 && tc.json.code === "TERMS_CHANGED");
  raw("sample").prepare("UPDATE terms SET name='이번학기' WHERE id='tm2'").run();
  raw("sample").prepare("UPDATE class_terms SET end_date=? WHERE class_id='c2'").run(d(TODAY, 31));
  ok("수업별 예외가 바뀌어도 TERMS_CHANGED", (await pc("POST", "/api/pc/retention/commit", good)).json.code === "TERMS_CHANGED");
  raw("sample").prepare("UPDATE class_terms SET end_date=? WHERE class_id='c2'").run(d(TODAY, 30));
  ok("되돌리면 학기표 검사는 통과(다른 이유로는 안 막힘 확인용 — 아래 성공 절)", (await pc("POST", "/api/pc/retention/propose")).json.termsHash === P.termsHash);

  /* ack 안 된 사건이 제안 뒤에 생김 */
  emit("sample", "attendance.clear", `c1|M001|${d(K, -1)}`);
  const ua = await pc("POST", "/api/pc/retention/commit", good);
  ok("제안 뒤 ack 안 된 사건이 묶음에 걸림 → RETENTION_UNACKED", ua.status === 409 && ua.json.code === "RETENTION_UNACKED" && ua.json.buckets.includes(KEY_SAME), JSON.stringify(ua.json));
  const head = T.state("sample").head_seq;
  raw("sample").prepare("UPDATE pc_sync_state SET last_ack_seq=? WHERE id=1").run(head);   /* c4 의 사건까지 ack 된 셈 */
  raw("sample").prepare("UPDATE pc_outbox SET acked_at=? WHERE acked_at IS NULL").run(new Date().toISOString());

  /* 종료 요청 중 */
  raw("sample").prepare("INSERT INTO class_handover (class_id, requested_by, counts, hash) VALUES ('c1','adm','{}','x')").run();
  const ce = await pc("POST", "/api/pc/retention/commit", good);
  ok("제안 뒤 수업이 종료 요청됨 → RETENTION_STALE(class-ending)", ce.status === 409 && ce.json.code === "RETENTION_STALE" && ce.json.reason === "class-ending");
  raw("sample").prepare("DELETE FROM class_handover").run();

  /* 만료 */
  raw("sample").prepare("UPDATE retention_proposals SET expires_at=? WHERE proposal_id=?").run(ISO(0.01), P.proposalId);
  const ex = await pc("POST", "/api/pc/retention/commit", good);
  ok("만료된 제안 → RETENTION_STALE(expired)", ex.status === 409 && ex.json.code === "RETENTION_STALE" && ex.json.reason === "expired");
  raw("sample").prepare("UPDATE retention_proposals SET expires_at=? WHERE proposal_id=?").run(new Date(Date.now() + 3600e3).toISOString(), P.proposalId);

  /* 창이 움직인 제안(자정 넘김 재현) */
  raw("sample").prepare("UPDATE retention_proposals SET keep_from=? WHERE proposal_id=?").run(d(K, -1), P.proposalId);
  const wm = await pc("POST", "/api/pc/retention/commit", good);
  ok("제안의 하한과 지금 하한이 다름 → RETENTION_STALE(window-moved)", wm.status === 409 && wm.json.reason === "window-moved");
  raw("sample").prepare("UPDATE retention_proposals SET keep_from=? WHERE proposal_id=?").run(K, P.proposalId);

  ok("★ 거절 열 번 뒤에도 행이 하나도 안 바뀜", allRows("sample") === before);
  ok("거절 중 받은편지함에 새 사건 없음(정리 ≠ 삭제)", outbox("sample").length === outboxBefore + 1 /* 시험이 직접 넣은 1건 */);
  ok("retention_runs 비어 있음", count("sample", "retention_runs") === 0);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("R3-0. 재계산 ↔ DELETE 사이의 경합 — 그 뒤에 온 행은 절대 안 지운다");
{
  /* 같은 수업(c1)의 **제안에 없는 달**(K-120 · 행은 시드 때 넣어 id 가 낮다) 에 ack 안 된 사건을 다시 건다 — commit 은 제안의 묶음만 지워야 한다 */
  emit("sample", "attendance.set", `c1|M001|${d(K, -120)}`);
  const body = { proposalId: P.proposalId, hashes: hashesOf(P), backupAt: new Date().toISOString() };
  const before = allRows("sample");
  globalThis.__TC_SNAP__ = { inBefore: inWindowSnapshot("sample"), demoBefore: allRows("demo"), outboxBefore: outbox("sample").map((x) => x.op_id).filter((id) => id !== "old-acked").join(","), members: count("sample", "members"), backupAt: body.backupAt };
  /* (b) 재계산 뒤 묶음의 행이 **사라짐** → 경비 문장이 batch 를 되돌린다(0건) */
  const gone = raw("sample").prepare("SELECT a.id, a.enrollment_id, a.round_no, a.recorded_at, a.recorded_by FROM attendance a WHERE a.session_date=?").get(d(K, -60));
  globalThis.__TC_RETENTION_BEFORE_DELETE__ = async () => { globalThis.__TC_RETENTION_BEFORE_DELETE__ = undefined; raw("sample").prepare("DELETE FROM attendance WHERE id=?").run(gone.id); };
  const rb = await pc("POST", "/api/pc/retention/commit", body);
  ok("★ 재계산 뒤 행이 사라짐 → 409 RETENTION_STALE(batch-failed) · 다른 묶음도 0건(K-1 행 생존)", rb.status === 409 && rb.json.reason === "batch-failed" && count("sample", "attendance", `session_date='${d(K, -1)}'`) === 1 && count("sample", "absence_notices", `session_date='${d(K, -1)}'`) === 1 && count("sample", "retention_runs") === 0, JSON.stringify(rb.json).slice(0, 200));
  raw("sample").prepare("INSERT INTO attendance (id, enrollment_id, round_no, session_date, status, recorded_at, recorded_by) VALUES (?,?,?,?,?,?,?)").run(gone.id, gone.enrollment_id, gone.round_no, d(K, -60), "출석", gone.recorded_at, gone.recorded_by);
  ok("되돌리면 행 집합이 그대로", allRows("sample") === before);
  /* (c) 재계산 뒤 창 밖 옛 행이 **UPDATE** 됨(건수·id 불변 · PC 가 아직 못 받은 값) → 지문이 달라져 batch 롤백(0건) */
  globalThis.__TC_RETENTION_BEFORE_DELETE__ = async () => { globalThis.__TC_RETENTION_BEFORE_DELETE__ = undefined; raw("sample").prepare("UPDATE attendance SET status='공결' WHERE session_date=?").run(d(K, -60)); };
  const rc = await pc("POST", "/api/pc/retention/commit", body);
  ok("★ 재계산 뒤 행이 UPDATE 됨 → 409 batch-failed · 0건(고친 행도 다른 묶음도 그대로)", rc.status === 409 && rc.json.reason === "batch-failed" && count("sample", "attendance", `session_date='${d(K, -60)}' AND status='공결'`) === 1 && count("sample", "attendance", `session_date='${d(K, -1)}'`) === 1 && count("sample", "enrollments", "member_no='M004'") === 1 && count("sample", "retention_runs") === 0, JSON.stringify(rc.json).slice(0, 200));
  raw("sample").prepare("UPDATE attendance SET status='출석' WHERE session_date=?").run(d(K, -60));
  ok("되돌리면 행 집합이 그대로(UPDATE 뒤)", allRows("sample") === before);
  /* (a) 재계산 뒤 같은 묶음에 창 밖 행이 **들어옴**(PC 가 아직 못 받았을 수 있는 행) → commit 은 되지만 그 행은 남는다 */
  globalThis.__TC_RETENTION_BEFORE_DELETE__ = async () => {
    globalThis.__TC_RETENTION_BEFORE_DELETE__ = undefined;
    addAtt("sample", "c1", "M002", d(K, -62), "결석");                                   /* KEY_OTHER 묶음 */
    addNotice("sample", "c1", "M002", d(K, -2));                                        /* KEY_SAME 묶음 */
    raw("sample").prepare("INSERT INTO enrollments (class_id, member_no, status, created_at) VALUES ('c1','M007','inactive',?)").run(d(K, -100) + "T00:00:00.000Z"); /* KEY_ENR 묶음 */
  };
  const ra = await pc("POST", "/api/pc/retention/commit", body);
  ok("★ 재계산 뒤 들어온 행 3건은 전부 생존 · deleted = expected(3·1·1)", ra.status === 200 && ra.json.deleted.attendance === 3 && ra.json.deleted.notices === 1 && ra.json.deleted.enrollmentsInactive === 1
     && count("sample", "attendance", `session_date='${d(K, -62)}'`) === 1 && count("sample", "absence_notices", `session_date='${d(K, -2)}'`) === 1 && count("sample", "enrollments", "class_id='c1' AND member_no='M007'") === 1, JSON.stringify(ra.json).slice(0, 300));
  ok("훅은 한 번만 돌았다", globalThis.__TC_RETENTION_BEFORE_DELETE__ === undefined);
  /* 끼워 넣은 행은 치우고, 아래 절은 이 commit 의 결과를 이어서 본다 */
  raw("sample").prepare("DELETE FROM attendance WHERE session_date=?").run(d(K, -62));
  raw("sample").prepare("DELETE FROM absence_notices WHERE session_date=?").run(d(K, -2));
  raw("sample").prepare("DELETE FROM enrollments WHERE class_id='c1' AND member_no='M007'").run();
  globalThis.__TC_RETENTION_RUN__ = ra.json;
}

/* ════════════════════════════════════════════════════════════════════════ */
section("R3. commit 결과 — 창 안 행 보존 · 격리 · 사건 0 · 멱등");
let RUN;
{
  /* 위에서 c4 사건도 ack 됐으니 새 제안엔 c4 가 들어온다. 옛 제안(P)에는 없다 — P 로 commit 하면 c4 는 남아야 한다. commit 자체는 R3-0 에서 됐다. */
  const { inBefore, demoBefore, outboxBefore, members } = globalThis.__TC_SNAP__;
  const body = { proposalId: P.proposalId, hashes: hashesOf(P), backupAt: globalThis.__TC_SNAP__.backupAt };
  RUN = globalThis.__TC_RETENTION_RUN__;
  ok("200 · runId · deleted {attendance 3, notices 1, enrollmentsInactive 1, members 0}", RUN.ok && RUN.runId && RUN.deleted.attendance === 3 && RUN.deleted.notices === 1 && RUN.deleted.enrollmentsInactive === 1 && RUN.deleted.members === 0, JSON.stringify(RUN));
  ok("★★ 창 안 행(출결·결석계·등록)은 바이트 단위로 그대로", inWindowSnapshot("sample") === inBefore);
  ok("★ 같은 달의 창 안 출결(K+1) 생존", count("sample", "attendance", `session_date='${d(K, 1)}'`) === 1);
  ok("★ 수업별 예외 안(O+1 · 기관 하한보다 앞) 생존", count("sample", "attendance", `session_date='${d(O, 1)}'`) === 1);
  ok("★ 날짜 없는 출결 생존(2건)", count("sample", "attendance", "session_date IS NULL") === 2);
  ok("★ 아직 안 시작한 예외의 수업(c3) 옛 출결 생존", count("sample", "attendance", `session_date='${d(K, -100)}'`) === 1);
  ok("★ 제안에 없던 묶음(c4 · 당시 ack 전)은 안 지운다", count("sample", "attendance", `session_date='${d(K, -70)}'`) === 1);
  ok("★ 같은 수업의 제안에 없는 달(c1 · K-120)도 안 지운다", count("sample", "attendance", `session_date='${d(K, -120)}'`) === 1);
  ok("창 안 결석계 생존 · 창 밖 결석계 삭제", count("sample", "absence_notices", `session_date='${d(K, 1)}'`) === 1 && count("sample", "absence_notices", `session_date='${d(K, -1)}'`) === 0);
  ok("퇴록: M004 삭제 · M005(창 안 출결) · M006(이번 학기 등록) 생존", count("sample", "enrollments", "member_no='M004'") === 0 && count("sample", "enrollments", "member_no IN ('M005','M006','M008')") === 3);
  ok("회원 행은 지우지 않는다(번호 재사용 방지)", count("sample", "members") === members);
  ok("★ 기관 격리: demo 는 바이트 단위로 그대로", allRows("demo") === demoBefore);
  ok("★ 정리 ≠ 삭제: 받은편지함에 사건 0건 추가(keep14 만료분만 빠짐)", outbox("sample").map((x) => x.op_id).join(",") === outboxBefore);
  ok("retention_runs 1행 · expected = deleted", count("sample", "retention_runs") === 1 && (() => { const c = JSON.parse(raw("sample").prepare("SELECT counts FROM retention_runs").get().counts); return c.deleted.attendance === 3 && c.expected.attendance === 3; })());
  ok("pc_sync_state.last_backup_at 갱신", T.state("sample").last_backup_at === new Date(Date.parse(body.backupAt)).toISOString());
  ok("control_audit 에 정리 기록", T.env.CONTROL._raw.prepare("SELECT COUNT(*) AS n FROM control_audit WHERE action='pc.retention-commit'").get().n === 1);

  const snap = allRows("sample");
  const again = await pc("POST", "/api/pc/retention/commit", body);
  ok("★ 같은 제안 재commit → replay · 같은 runId · 아무것도 더 안 지움", again.status === 200 && again.json.replay === true && again.json.runId === RUN.runId && allRows("sample") === snap && count("sample", "retention_runs") === 1, JSON.stringify(again.json));
  const wrong = await pc("POST", "/api/pc/retention/commit", { ...body, hashes: {} });
  ok("replay 는 해시를 다시 보지 않는다(이미 지워진 뒤라 대조할 것이 없다)", wrong.status === 200 && wrong.json.replay === true);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("R4. 받은편지함 keep14 · 다음 제안");
{
  ok("20일 전 ack 행 삭제 · 1일 전 ack 행 생존 · purged.inbox=1", count("sample", "pc_outbox", "op_id='old-acked'") === 0 && count("sample", "pc_outbox", "op_id='new-acked'") === 1 && RUN.purged.inbox === 1, JSON.stringify(RUN.purged));
  const r = await pc("POST", "/api/pc/retention/propose");
  ok("다음 제안: ack 된 c4 묶음만 남는다(1건)", r.json.buckets.length === 1 && r.json.buckets[0].key === KEY_C4 && r.json.buckets[0].counts.attendance === 1, JSON.stringify(r.json.buckets));
  const c = await pc("POST", "/api/pc/retention/commit", { proposalId: r.json.proposalId, hashes: hashesOf(r.json), backupAt: new Date().toISOString() });
  ok("c4 commit → 출결 1", c.status === 200 && c.json.deleted.attendance === 1);
  const nProposals = count("sample", "retention_proposals");
  const e = await pc("POST", "/api/pc/retention/propose");
  ok("대상이 없으면 proposalId:null · buckets:[] · 저장 안 함", e.status === 200 && e.json.proposalId === null && e.json.buckets.length === 0 && count("sample", "retention_proposals") === nProposals);
  ok("demo 의 옛 행은 여전히 있다(sample 정리 두 번 뒤에도)", count("demo", "attendance") === 1);
}

done("retention-test");
