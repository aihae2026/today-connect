/*
 * PC 원본 전환 — 프로토콜: 롱폴 · push 멱등/충돌 · 수업 종료 이관 · 조회 대행 · 부트스트랩 (2026-10-13 신규).
 *
 *   E. 롱폴 — wait 동안 D1 을 tick 마다 한 행만 읽고, 사건·조회가 생기면 즉시 깬다
 *   F. push — 같은 opId·같은 내용은 duplicate(중복 반영 0) · 같은 opId·다른 내용은 rejected · PC 우선 + conflict.notice
 *             · member.new 번호 발급 · 미래 날짜 거절(C8) · 응답에 inbox 동봉
 *   G. 수업 종료 이관 — 삭제 요청은 DELETE 가 아니라 class_handover+class.end · ack 전 재삭제·수정 409 CLASS_ENDING
 *             · 해시 불일치 409 + DELETE 0건 · 본문 받기 전 ack 409 · 본문 뒤 push 있으면 HANDOVER_PENDING_PUSH
 *             · 일치 → 6개 DELETE · [종료 취소]
 *   H. 조회 대행 — 웹 GET /api/interventions 가 PC 답을 받아 돌려준다(≤wait) · PC 오프라인이면 offline + pcLastSeenAt
 *   I. 부트스트랩 — 승인 코드 두 요소 · 부분·해시 · done 불일치면 모드 불변 · 일치면 pc + 서버 개입 기록 0건
 *
 * 실행: cd backend-base/worker && node test/pcsync-protocol-test.mjs
 */
import { setup, harness, TODAY, kst } from "./pcsync-helpers.mjs";

globalThis.__TC_PC_POLL_MS__ = 25;          /* 롱폴 서버 확인 간격(운영 2000) */
globalThis.__TC_PC_QUERY_WAIT_MS__ = 1500;  /* 웹이 PC 답을 기다리는 상한(운영 5000) */
globalThis.__TC_PC_QUERY_TICK_MS__ = 20;
globalThis.__TC_PC_PAGE_ROWS__ = 2;         /* 이관·부트스트랩 페이지(운영 5000) */

const { ok, section, done } = harness();
const T = await setup();
const { env, insts, setMode, getMode, call, seed, outbox, state, count } = T;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await seed("sample", {
  classes: [{ id: "c1", name: "노래교실" }, { id: "c2", name: "종료할반", time: "14:00" }],
  members: [{ no: "M001", name: "김가나" }, { no: "M002", name: "이다라" }, { no: "M003", name: "박마바" }],
  enrollments: [{ classId: "c1", no: "M001" }, { classId: "c1", no: "M002" }, { classId: "c2", no: "M002" }, { classId: "c2", no: "M003" }],
});
setMode("sample", "pc");
const pc = (method, url, body) => call(method, url, { auth: "pc:sample", body });
const adm = (method, url, body) => call(method, url, { auth: "adm:sample", body });
const putAtt = (classId, rows, roundNo = 1, sessionDate = TODAY) => adm("PUT", "/api/attendance", { classId, roundNo, sessionDate, rows });
const uuid = () => crypto.randomUUID();

/* ════════════════════════════════════════════════════════════════════════ */
section("E. 롱폴");
{
  const stats = insts.sample.db._stats;
  stats.prepare = 0;
  const t0 = Date.now();
  const r = await pc("GET", "/api/pc/inbox?after=0&wait=1");
  const dt = Date.now() - t0;
  ok("사건이 없으면 wait 를 채우고 events:[] (204 아님)", r.status === 200 && r.json.events.length === 0 && dt >= 900 && dt < 1900, `${dt}ms`);
  /* 1초 / 25ms ≈ 40 tick. 관문(카운터 2) + 상태 1 + 조회 1 + tick 당 상태 1 — tick 당 **한 문장**만 나가야 한다. */
  ok(`★ wait 동안 tick 당 D1 질의 1개(총 ${stats.prepare} ≤ 48)`, stats.prepare <= 48, String(stats.prepare));

  /* 사건이 생기면 즉시 깬다 */
  const t1 = Date.now();
  const p = pc("GET", "/api/pc/inbox?after=0&wait=5");
  await sleep(120);
  await putAtt("c1", [{ memberNo: "M001", status: "출석" }]);
  const w = await p;
  const dt1 = Date.now() - t1;
  ok("★ 저장 뒤 한 tick 안에 깬다(5초를 기다리지 않는다)", w.status === 200 && w.json.events.length === 1 && w.json.events[0].kind === "attendance.set" && dt1 < 1500, `${dt1}ms ${JSON.stringify(w.json.events)}`);
  const bad = await pc("GET", "/api/pc/inbox?after=x&wait=99");
  ok("after 가 정수가 아니면 400", bad.status === 400);
  const clamp = await pc("GET", "/api/pc/inbox?after=0&wait=0&limit=99999");
  ok("limit 은 500 으로 접힌다(400 아님)", clamp.status === 200);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("F. push");
{
  const head0 = (await pc("GET", "/api/pc/inbox?after=0&wait=0")).json.headSeq;
  const op1 = { opId: uuid(), kind: "attendance.set", key: `c1|M002|${TODAY}`, baseRev: null, payload: { roundNo: 1, status: "결석", recordedBy: "pc-user" } };
  const r1 = await pc("POST", "/api/pc/push", { ops: [op1], after: head0 });
  ok("push 200 · applied · serverRev", r1.status === 200 && r1.json.results[0].status === "applied" && r1.json.results[0].serverRev, JSON.stringify(r1.json));
  ok("응답에 inbox 동봉(events·nextAfter)", r1.json.inbox && Array.isArray(r1.json.inbox.events) && "nextAfter" in r1.json.inbox);
  const row = () => insts.sample.db._raw.prepare("SELECT a.status, a.recorded_by, a.row_version FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id WHERE e.class_id='c1' AND e.member_no='M002' AND a.round_no=1").get();
  ok("D1 에 반영 · recorded_by 는 pc:…", row().status === "결석" && row().recorded_by === "pc:pc-user", JSON.stringify(row()));
  ok("★ 결과에 서버가 적은 recordedAt·recordedBy(PC 가 자기 행을 맞춰 이관 해시가 같게)", r1.json.results[0].recordedAt === r1.json.results[0].serverRev && r1.json.results[0].recordedBy === "pc:pc-user", JSON.stringify(r1.json.results[0]));
  ok("웹에서 안 바꾼 칸이라 conflict.notice 없음", !outbox("sample").some((x) => x.kind === "conflict.notice"));

  ok("★ appliedAtSeq = 반영 batch 안의 사건 머리(정수 · 그때 head)", Number.isInteger(r1.json.results[0].appliedAtSeq) && r1.json.results[0].appliedAtSeq === state("sample").head_seq, JSON.stringify([r1.json.results[0], state("sample").head_seq]));
  const ver = row().row_version;
  const r2 = await pc("POST", "/api/pc/push", { ops: [{ ...op1, payload: { recordedBy: "pc-user", status: "결석", roundNo: 1 } }], after: head0 });
  ok("duplicate 도 같은 appliedAtSeq", r2.json.results[0].appliedAtSeq === r1.json.results[0].appliedAtSeq);
  ok("★ 같은 opId·같은 내용(키 순서만 다름) → duplicate · 다시 쓰지 않는다(row_version 그대로)", r2.json.results[0].status === "duplicate" && r2.json.results[0].serverRev === r1.json.results[0].serverRev && row().row_version === ver, JSON.stringify(r2.json.results));
  const r3 = await pc("POST", "/api/pc/push", { ops: [{ ...op1, payload: { ...op1.payload, status: "출석" } }], after: head0 });
  ok("★ 같은 opId·다른 내용 → rejected OP_ID_REUSED · 반영 안 함", r3.json.results[0].status === "rejected" && r3.json.results[0].code === "OP_ID_REUSED" && row().status === "결석");

  /* C1 — 웹이 그 사이 바꿨으면 PC 값으로 덮고 conflict.notice 를 돌려준다 */
  await putAtt("c1", [{ memberNo: "M002", status: "공결" }]);
  const r4 = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "attendance.set", key: `c1|M002|${TODAY}`, payload: { roundNo: 1, status: "출석" } }], after: head0 });
  const notice = outbox("sample").find((x) => x.kind === "conflict.notice");
  ok("★ PC 우선 — 서버 값이 PC 값(출석)", r4.json.results[0].status === "applied" && row().status === "출석");
  ok("덮인 웹 값이 conflict.notice 로 받은편지함에(webValue 공결 · pcValue 출석 · origin pc)", notice && JSON.parse(notice.payload).webValue === "공결" && JSON.parse(notice.payload).pcValue === "출석" && notice.origin === "pc", JSON.stringify(notice));
  ok("push 응답의 inbox 에 그 notice 가 실려 온다", r4.json.inbox.events.some((e) => e.kind === "conflict.notice"));
  const webSeq = outbox("sample").filter((x) => x.kind === "attendance.set" && x.key === `c1|M002|${TODAY}` && x.origin === "web").map((x) => x.seq).pop();
  ok("★ 앞선 웹 사건 seq ≤ appliedAtSeq(PC 가 이긴 것) — PC 의 C1 경계", webSeq <= r4.json.results[0].appliedAtSeq, JSON.stringify([webSeq, r4.json.results[0].appliedAtSeq]));
  /* prevStatus — PC 가 고치기 전에 본 값이 지금 서버 값과 같으면 "웹이 그 사이 바꾼 것" 이 아니다 → 통지 없음 */
  await putAtt("c1", [{ memberNo: "M002", status: "결석" }]);
  const nBefore = outbox("sample").filter((x) => x.kind === "conflict.notice").length;
  const r5 = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "attendance.set", key: `c1|M002|${TODAY}`, payload: { roundNo: 1, status: "공결", prevStatus: "결석" } }], after: head0 });
  ok("★ prevStatus = 서버 현재 값(PC 가 보고 고침) → 덮되 conflict.notice 없음", r5.json.results[0].status === "applied" && row().status === "공결" && outbox("sample").filter((x) => x.kind === "conflict.notice").length === nBefore);
  await putAtt("c1", [{ memberNo: "M002", status: "출석" }]);
  const r6 = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "attendance.set", key: `c1|M002|${TODAY}`, payload: { roundNo: 1, status: "결석", prevStatus: "공결" } }], after: head0 });
  ok("★ prevStatus ≠ 서버 현재 값(웹이 그새 바꿈) → 통지", r6.json.results[0].status === "applied" && outbox("sample").filter((x) => x.kind === "conflict.notice").length === nBefore + 1);

  const fut = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "attendance.set", key: `c1|M001|${kst(2)}`, payload: { roundNo: 3, status: "출석" } }] });
  ok("C8 — 미래 날짜는 rejected FUTURE_DATE", fut.json.results[0].code === "FUTURE_DATE");
  const noEnr = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "attendance.set", key: `c1|M003|${TODAY}`, payload: { roundNo: 1, status: "출석" } }] });
  ok("등록이 없는 회원은 rejected NO_ENROLLMENT", noEnr.json.results[0].code === "NO_ENROLLMENT");
  const clr = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "attendance.clear", key: `c1|M002|${TODAY}`, payload: { roundNo: 1 } }] });
  ok("attendance.clear → 행 삭제", clr.json.results[0].status === "applied" && !row());

  /* member.new — 서버가 번호를 정한다 · 이름은 봉투로 저장 */
  const mn = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "member.new", key: "tmp-1", payload: { tmpKey: "tmp-1", name: "새회원", classId: "c1" } }] });
  const asg = mn.json.results[0].assigned;
  ok("roster 계열도 appliedAtSeq 유지(결과 갱신 뒤)", Number.isInteger(mn.json.results[0].appliedAtSeq), JSON.stringify(mn.json.results[0]));
  ok("member.new → assigned {tmpKey, memberNo}", mn.json.results[0].status === "applied" && asg && asg.tmpKey === "tmp-1" && asg.memberNo, JSON.stringify(mn.json.results));
  const mrow = asg && insts.sample.db._raw.prepare("SELECT name FROM members WHERE member_no = ?").get(asg.memberNo);
  ok("★ D1 의 이름은 봉투(평문 '새회원' 이 아니다)", mrow && mrow.name !== "새회원" && mrow.name.startsWith("v1."));
  const mnDup = await pc("POST", "/api/pc/push", { ops: [{ opId: mn.json.results[0].opId, kind: "member.new", key: "tmp-1", payload: { tmpKey: "tmp-1", name: "새회원", classId: "c1" } }] });
  ok("member.new 재전송 → duplicate · 같은 번호(두 번 발급 없음)", mnDup.json.results[0].status === "duplicate" && mnDup.json.results[0].assigned?.memberNo === asg.memberNo && count("sample", "members") === 4, JSON.stringify(mnDup.json.results));
  const tmpRu = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "roster.upsert", key: "c1|tmp-9", payload: { name: "임시", status: "active" } }] });
  ok("★ tmp- 번호 roster.upsert → rejected TMP_MEMBER_NO · D1 에 tmp 회원 없음", tmpRu.json.results[0].code === "TMP_MEMBER_NO" && count("sample", "members", "member_no LIKE 'tmp-%'") === 0, JSON.stringify(tmpRu.json.results));
  const ru = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "roster.upsert", key: "c1|M003", payload: { name: "박마바", status: "active" } }] });
  ok("roster.upsert(PC 발) applied · 등록 생김", ru.json.results[0].status === "applied" && count("sample", "enrollments", "class_id='c1' AND member_no='M003' AND status='active'") === 1, JSON.stringify(ru.json.results));
  const cu = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "class.upsert", key: "c9", payload: { name: "PC가만든반", day: "월", time: "09:00", cap: 10 } }] });
  ok("class.upsert(PC 발 · 새 id) applied", cu.json.results[0].status === "applied" && count("sample", "classes", "id='c9'") === 1, JSON.stringify(cu.json.results));
  const unk = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "memo.write", key: "x", payload: { memo: "자유 텍스트" } }] });
  ok("모르는 kind 는 rejected(메모가 통로를 타지 않는다)", unk.json.results[0].code === "UNKNOWN_KIND");
  const tooMany = await pc("POST", "/api/pc/push", { ops: Array.from({ length: 201 }, () => ({ opId: uuid(), kind: "attendance.clear", key: "a|b|c", payload: {} })) });
  ok("201개는 400", tooMany.status === 400);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("G. 수업 종료 이관");
{
  await putAtt("c2", [{ memberNo: "M002", status: "출석" }, { memberNo: "M003", status: "결석" }], 1);
  await putAtt("c2", [{ memberNo: "M002", status: "결석" }], 2, kst(-1));
  insts.sample.db._raw.prepare("INSERT INTO absence_notices (class_id, member_no, session_date) VALUES ('c2','M003',?)").run(TODAY);
  insts.sample.db._raw.prepare("INSERT INTO instructor_codes (class_id, code) VALUES ('c2','123456')").run();
  const attBefore = count("sample", "attendance", "enrollment_id IN (SELECT id FROM enrollments WHERE class_id='c2')");
  ok("준비: c2 에 출결 3·결석계 1·강사코드 1", attBefore === 3 && count("sample", "absence_notices", "class_id='c2'") === 1);

  const del = await adm("PUT", "/api/classes", { deletes: ["c2"] });
  ok("★ pc 모드 삭제 → 200 pendingHandover:['c2'] · deleted:[]", del.status === 200 && JSON.stringify(del.json.pendingHandover) === '["c2"]' && del.json.deleted.length === 0, JSON.stringify(del.json));
  ok("★ 아무것도 지워지지 않았다(수업·출결·등록·결석계·강사코드)", count("sample", "classes", "id='c2'") === 1 && count("sample", "attendance", "enrollment_id IN (SELECT id FROM enrollments WHERE class_id='c2')") === 3 && count("sample", "instructor_codes", "class_id='c2'") === 1);
  const hv = insts.sample.db._raw.prepare("SELECT * FROM class_handover WHERE class_id='c2'").get();
  ok("class_handover 1행(counts·hash·requested_by)", hv && JSON.parse(hv.counts).attendance === 3 && hv.hash.length === 64 && hv.requested_by === "adm@sample-test.or.kr", JSON.stringify(hv));
  const endEv = outbox("sample").find((x) => x.kind === "class.end" && x.key === "c2");
  ok("class.end 사건(counts·hash 동일)", endEv && JSON.parse(endEv.payload).hash === hv.hash && JSON.parse(endEv.payload).counts.enrollments === 2, JSON.stringify(endEv));

  const again = await adm("PUT", "/api/classes", { deletes: ["c2"] });
  ok("★ ack 전 재삭제 → 409 CLASS_ENDING", again.status === 409 && again.json.code === "CLASS_ENDING", JSON.stringify(again.json));
  const edit = await adm("PUT", "/api/classes", { classes: [{ id: "c2", name: "이름바꿈", day: "금", time: "14:00", cap: 20 }] });
  ok("ack 전 수정 → 409 CLASS_ENDING", edit.status === 409 && edit.json.code === "CLASS_ENDING");
  const same = await adm("PUT", "/api/classes", { classes: [{ id: "c2", name: "종료할반", day: "금", time: "14:00", cap: 20 }, { id: "c1", name: "노래교실", day: "금", time: "10:00", cap: 20 }] });
  ok("값이 같은 전체 저장은 통과(종료 대기 수업은 조용히 건너뜀)", same.status === 200 && !same.json.updated.some((x) => x.id === "c2"), JSON.stringify(same.json));
  const att = await putAtt("c2", [{ memberNo: "M002", status: "출석" }], 3);
  ok("ack 전 출결 저장 → 409 CLASS_ENDING", att.status === 409 && att.json.code === "CLASS_ENDING");
  const ros = await adm("PUT", "/api/classes/c2/roster", { members: [{ memberNo: "M001", name: "김가나" }] });
  ok("ack 전 명단 편집 → 409 CLASS_ENDING", ros.status === 409 && ros.json.code === "CLASS_ENDING");

  const early = await pc("POST", "/api/pc/class/c2/handover/ack", { counts: JSON.parse(hv.counts), hash: hv.hash });
  ok("★ 본문을 받아 가기 전 ack → 409 HANDOVER_PENDING_PUSH · DELETE 0", early.status === 409 && early.json.code === "HANDOVER_PENDING_PUSH" && count("sample", "classes", "id='c2'") === 1, JSON.stringify(early.json));

  const p0 = await pc("GET", "/api/pc/class/c2/handover?part=enrollments&page=0");
  ok("GET handover enrollments — 이름 평문 · counts · hash", p0.status === 200 && p0.json.rows.length === 2 && p0.json.rows.some((r) => r.name === "이다라") && p0.json.hash === hv.hash && p0.json.more === false, JSON.stringify(p0.json));
  const a0 = await pc("GET", "/api/pc/class/c2/handover?part=attendance&page=0");
  const a1 = await pc("GET", "/api/pc/class/c2/handover?part=attendance&page=1");
  ok("attendance 페이지(2행씩) — 0: 2행 more · 1: 1행 끝", a0.json.rows.length === 2 && a0.json.more === true && a1.json.rows.length === 1 && a1.json.more === false);
  const n0 = await pc("GET", "/api/pc/class/c2/handover?part=notices");
  ok("notices 1행", n0.json.rows.length === 1 && n0.json.rows[0].memberNo === "M003");
  const noHv = await pc("GET", "/api/pc/class/c1/handover?part=notices");
  ok("종료 요청 없는 수업은 404 HANDOVER_NONE", noHv.status === 404);

  const bad = await pc("POST", "/api/pc/class/c2/handover/ack", { counts: p0.json.counts, hash: "0".repeat(64), backupAt: new Date().toISOString() });
  ok("★ 해시 불일치 → 409 HANDOVER_MISMATCH + server{counts,hash} · DELETE 0건", bad.status === 409 && bad.json.code === "HANDOVER_MISMATCH" && bad.json.server.hash === hv.hash && count("sample", "classes", "id='c2'") === 1 && count("sample", "attendance", "enrollment_id IN (SELECT id FROM enrollments WHERE class_id='c2')") === 3, JSON.stringify(bad.json));
  const badCount = await pc("POST", "/api/pc/class/c2/handover/ack", { counts: { ...p0.json.counts, attendance: 2 }, hash: hv.hash });
  ok("건수 불일치도 409 · DELETE 0", badCount.status === 409 && count("sample", "classes", "id='c2'") === 1);

  /* C9 — 본문을 받은 뒤 PC 가 이 수업에 push 하면 본문이 낡았다 → 다시 받아야 한다 */
  await sleep(5);
  const late = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "attendance.set", key: `c2|M003|${TODAY}`, payload: { roundNo: 1, status: "출석" } }] });
  ok("준비: 이관 본문 뒤 push 반영", late.json.results[0].status === "applied");
  const stale = await pc("POST", "/api/pc/class/c2/handover/ack", { counts: p0.json.counts, hash: hv.hash });
  ok("★ 본문 뒤 올림이 있으면 409 HANDOVER_PENDING_PUSH(해시가 맞아도) · DELETE 0", stale.status === 409 && stale.json.code === "HANDOVER_PENDING_PUSH" && count("sample", "classes", "id='c2'") === 1, JSON.stringify(stale.json));
  const re = await pc("GET", "/api/pc/class/c2/handover?part=enrollments");
  ok("다시 받으면 새 해시(바뀐 출결 반영)", re.json.hash !== hv.hash);
  const good = await pc("POST", "/api/pc/class/c2/handover/ack", { counts: re.json.counts, hash: re.json.hash, backupAt: new Date().toISOString() });
  ok("★ 일치 → 200 deleted{attendance 3, enrollments 2, instructorCodes 1, notices 1, classes 1}", good.status === 200 && JSON.stringify(good.json.deleted) === JSON.stringify({ attendance: 3, enrollments: 2, instructorCodes: 1, notices: 1, classes: 1 }), JSON.stringify(good.json));
  ok("수업·출결·등록·결석계·강사코드·handover 행 전부 0", ["classes", "class_handover"].every((t) => count("sample", t, "class_id='c2'".replace("class_id", t === "classes" ? "id" : "class_id")) === 0) && count("sample", "enrollments", "class_id='c2'") === 0 && count("sample", "instructor_codes", "class_id='c2'") === 0);
  ok("다른 수업(c1)의 출결은 그대로", count("sample", "attendance", "enrollment_id IN (SELECT id FROM enrollments WHERE class_id='c1')") >= 1);
  const gone = await pc("POST", "/api/pc/class/c2/handover/ack", { counts: re.json.counts, hash: re.json.hash });
  ok("두 번째 ack 는 404(이미 끝남 · 무해)", gone.status === 404);

  /* [종료 취소] */
  const del2 = await adm("PUT", "/api/classes", { deletes: ["c9"] });
  ok("준비: c9 종료 요청", del2.json.pendingHandover?.[0] === "c9");
  const cancel = await adm("POST", "/api/classes/c9/end-cancel", {});
  ok("[종료 취소] 200 · class_handover 0 · class.end.cancel 사건", cancel.status === 200 && count("sample", "class_handover", "class_id='c9'") === 0 && outbox("sample").some((x) => x.kind === "class.end.cancel" && x.key === "c9"), JSON.stringify(cancel.json));
  const editOk = await adm("PUT", "/api/classes", { classes: [{ id: "c9", name: "PC가만든반2", day: "월", time: "09:00", cap: 10 }] });
  ok("취소 뒤 편집 가능", editOk.status === 200 && editOk.json.updated.length === 1);
  const st = await adm("GET", "/api/admin/pc-mode");
  ok("관리 상태 조회 — mode pc · pcBound · pendingHandover []", st.status === 200 && st.json.mode === "pc" && st.json.pcBound === true && st.json.pendingHandover.length === 0 && !("pcInstallId" in st.json), JSON.stringify(st.json));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("H. 조회 대행");
{
  /* PC 오프라인(아무도 답하지 않음) */
  const t0 = Date.now();
  const off = await adm("GET", `/api/interventions?date=${TODAY}`);
  const dt = Date.now() - t0;
  ok("★ PC 답이 없으면 {source:'offline', items:[], pcLastSeenAt} · wait 만큼만 기다린다", off.status === 200 && off.json.source === "offline" && off.json.items.length === 0 && "pcLastSeenAt" in off.json && dt >= 1400 && dt < 3000, `${dt}ms ${JSON.stringify(off.json)}`);
  ok("D1 에서 읽지 않는다(절대 absence_interventions 조회 아님)", !("memberNo" in off.json) && off.json.date === TODAY);
  const q = await pc("GET", "/api/pc/inbox?after=999999&wait=0");
  ok("미답 조회가 inbox.queries 로 PC 에 보인다", q.json.queries.length === 1 && q.json.queries[0].kind === "interventions" && q.json.queries[0].params.date === TODAY, JSON.stringify(q.json.queries));

  /* PC 가 붙어 있는 상태 — 롱폴이 조회로 깨고, 답을 올리면 웹이 받는다 */
  const pcLoop = (async () => {
    const r = await pc("GET", "/api/pc/inbox?after=999999&wait=5");
    const mine = r.json.queries.find((x) => x.params.memberNo === "M001");
    if (!mine) return { r, replied: false };
    const rep = await pc("POST", "/api/pc/reply", { queryId: mine.id, payload: { items: [{ id: "pc-iv-1", classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "유선연락", reasons: ["건강"], recordedBy: "pc", recordedAt: "2026-10-13T00:00:00.000Z" }] } });
    return { r, replied: rep.status === 200, rep };
  })();
  await sleep(60);
  const t1 = Date.now();
  const web = await adm("GET", "/api/interventions?memberNo=M001");
  const loop = await pcLoop;
  ok("★ 웹이 PC 답을 받는다 {source:'pc', items:[…]} · 1.5초 안", web.status === 200 && web.json.source === "pc" && web.json.items.length === 1 && web.json.items[0].action === "유선연락" && Date.now() - t1 < 1500, JSON.stringify(web.json) + JSON.stringify(loop.rep?.json));
  ok("롱폴이 조회로 깼다(events 없이 queries)", loop.r.json.queries.length >= 1 && loop.replied);
  ok("답을 가져간 조회 행은 삭제", count("sample", "pc_queries", "reply IS NOT NULL") === 0);
  const memo = await pc("POST", "/api/pc/reply", { queryId: "x", payload: { items: [{ id: "1", memo: "통화 내용" }] } });
  ok("답 항목에 허용 외 키(memo)가 있으면 400", memo.status === 400);
  const none = await pc("POST", "/api/pc/reply", { queryId: "no-such", payload: { items: [] } });
  ok("없는(만료된) 조회에 답하면 404 QUERY_NONE", none.status === 404 && none.json.code === "QUERY_NONE");
}

/* ════════════════════════════════════════════════════════════════════════ */
section("I. 부트스트랩 · 모드 전환");
{
  setMode("demo", "server");
  await seed("demo", { classes: [{ id: "k1", name: "demo반" }], members: [{ no: "A1", name: "평가자" }, { no: "A2", name: "둘째" }], enrollments: [{ classId: "k1", no: "A1" }, { classId: "k1", no: "A2" }] });
  insts.demo.db._raw.prepare("INSERT INTO absence_interventions (class_id, member_no, session_date, action, recorded_by) VALUES ('k1','A1',?,'대면','x')").run(TODAY);
  const noTables = await call("POST", "/api/admin/pc-mode/start", { auth: "adm:demo", body: {} });
  ok("start 200 · pc-migrating · 8자리 승인 코드", noTables.status === 200 && noTables.json.mode === "pc-migrating" && /^\d{8}$/.test(noTables.json.approvalCode), JSON.stringify(noTables.json));
  ok("컨트롤 DB data_mode = pc-migrating · 감사", getMode("demo").data_mode === "pc-migrating" && !!env.CONTROL._raw.prepare("SELECT 1 FROM control_audit WHERE action='pc.mode-change'").get());
  ok("승인 코드는 해시만 저장", state("demo").approval_hash?.length === 64 && !JSON.stringify(state("demo")).includes(noTables.json.approvalCode));
  const code = noTables.json.approvalCode;
  const mpc = (method, url, body) => call(method, url, { auth: "pc:demo", body });

  const noCode = await mpc("GET", "/api/pc/bootstrap?part=members&code=00000000");
  ok("★ 틀린 승인 코드 → 403 APPROVAL_CODE(키만으로는 못 받는다)", noCode.status === 403 && noCode.json.code === "APPROVAL_CODE");
  const mem = await mpc("GET", `/api/pc/bootstrap?part=members&code=${code}`);
  ok("members — 이름 평문 · counts · hash · inboxSeq", mem.status === 200 && mem.json.rows.length === 2 && mem.json.rows[0].name === "평가자" && mem.json.hash.length === 64 && "inboxSeq" in mem.json, JSON.stringify(mem.json));
  insts.demo.db._raw.exec("INSERT INTO terms (id, name, start_date, end_date, sort) VALUES ('t1','1학기','2026-03-01','2026-08-31',0); INSERT INTO term_breaks (scope, owner_id, name, start_date, end_date, sort) VALUES ('term','t1','추석','2026-09-24','2026-09-26',0)");
  const tm = await mpc("GET", `/api/pc/bootstrap?part=terms&code=${code}`);
  const brId = insts.demo.db._raw.prepare("SELECT id FROM term_breaks").get().id;
  ok("★ terms 부분의 breaks 행에 D1 id 가 실린다(classTerms 는 그대로)", tm.status === 200 && tm.json.rows[0].breaks[0].id === brId && Object.keys(tm.json.rows[0].breaks[0]).join() === "id,scope,ownerId,name,start,end,sort" && Array.isArray(tm.json.rows[0].classTerms), JSON.stringify(tm.json.rows));
  const iv = await mpc("GET", `/api/pc/bootstrap?part=interventions&code=${code}`);
  ok("interventions — 서버 개입 기록 마지막 반출(1건)", iv.json.rows.length === 1 && iv.json.rows[0].action === "대면");
  const collect = async () => { const hashes = {}, counts = {};
    for (const part of ["classes", "terms", "members", "enrollments", "attendance", "notices", "interventions", "analysisContext"]) {
      const r = await mpc("GET", `/api/pc/bootstrap?part=${part}&code=${code}`);
      hashes[part] = r.json.hash; counts[part] = r.json.counts.rows;
    } return { hashes, counts }; };
  let { hashes, counts } = await collect();
  /* 대처 기록(connection_actions · 분석 이행으로 생기는 표)도 done 이 같은 batch 에서 지운다 — FK 없이 칸만 같은 표로 흉내 */
  insts.demo.db._raw.exec("CREATE TABLE IF NOT EXISTS connection_actions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, member_no TEXT NOT NULL, action TEXT NOT NULL, recorded_by TEXT NOT NULL, recorded_at TEXT)");
  insts.demo.db._raw.exec("INSERT INTO connection_actions (id, run_id, member_no, action, recorded_by) VALUES ('ca1','r1','A1','대면','x')");
  /* S-3 — 단계별 실패 주입: ① 컨트롤 갱신 실패 → 503 · 아무것도 안 지움 · 모드 그대로 */
  const origPrep = env.CONTROL.prepare;
  env.CONTROL.prepare = (sql) => { if (/SET data_mode = 'pc'/.test(sql)) { env.CONTROL.prepare = origPrep; throw new Error("D1_ERROR: boom"); } return origPrep(sql); };
  const f1 = await mpc("POST", "/api/pc/bootstrap/done", { code, counts, hashes, seq: 0 });
  env.CONTROL.prepare = origPrep;
  ok("★ 컨트롤 갱신 실패 → 503 CONTROL_DOWN · 개입 그대로 · pc-migrating 그대로", f1.status === 503 && f1.json.code === "CONTROL_DOWN" && count("demo", "absence_interventions") === 1 && count("demo", "connection_actions") === 1 && getMode("demo").data_mode === "pc-migrating", JSON.stringify(f1.json));
  /* ② 컨트롤은 성공, 기관 D1 batch 실패 → 503 · 모드 pc · 개입 그대로(롤백) · 재시도가 이어서 마무리 */
  const origBatch = env.DB_DEMO.batch;
  env.DB_DEMO.batch = async (stmts) => { env.DB_DEMO.batch = origBatch; throw new Error("D1_ERROR: batch boom"); };
  const f2 = await mpc("POST", "/api/pc/bootstrap/done", { code, counts, hashes, seq: 0 });
  ok("★ 기관 batch 실패 → 503 BOOTSTRAP_INCOMPLETE · 모드는 pc · 개입 그대로 · bootstrap_at 비어 있음", f2.status === 503 && f2.json.code === "BOOTSTRAP_INCOMPLETE" && getMode("demo").data_mode === "pc" && count("demo", "absence_interventions") === 1 && count("demo", "connection_actions") === 1 && !state("demo").bootstrap_at, JSON.stringify(f2.json));
  const f3 = await mpc("POST", "/api/pc/bootstrap/done", { code, counts, hashes, seq: 0 });
  ok("★ 재시도 → 200 replayed · 이어서 마무리(개입 0 · bootstrap_at)", f3.status === 200 && f3.json.replayed === true && f3.json.purgedInterventions === 1 && count("demo", "absence_interventions") === 0 && count("demo", "connection_actions") === 0 && !!state("demo").bootstrap_at, JSON.stringify(f3.json));
  /* 되돌려서 정상 경로도 본다 */
  setMode("demo", "pc-migrating");
  insts.demo.db._raw.prepare("UPDATE pc_sync_state SET bootstrap_at = NULL, mode = 'pc-migrating' WHERE id = 1").run();
  insts.demo.db._raw.prepare("INSERT INTO absence_interventions (class_id, member_no, session_date, action, recorded_by) VALUES ('k1','A1',?,'대면','x')").run(TODAY);
  env.CONTROL._raw.prepare("DELETE FROM control_audit WHERE action='pc.mode-change' AND detail LIKE '%→ pc%'").run();
  insts.demo.db._raw.exec("INSERT INTO connection_actions (id, run_id, member_no, action, recorded_by) VALUES ('ca2','r1','A1','보류','x')");
  ({ hashes, counts } = await collect());   /* 다시 넣은 개입 행의 id·시각이 달라 해시가 바뀐다 */
  const badDone = await mpc("POST", "/api/pc/bootstrap/done", { code, counts, hashes: { ...hashes, attendance: "0".repeat(64) }, seq: 0 });
  ok("★ done 해시 불일치 → 409 · 모드 불변 · 개입 기록 그대로", badDone.status === 409 && badDone.json.code === "BOOTSTRAP_MISMATCH" && getMode("demo").data_mode === "pc-migrating" && count("demo", "absence_interventions") === 1, JSON.stringify(badDone.json));
  const pcGetDuringMig = await call("GET", `/api/interventions?date=${TODAY}`, { auth: "adm:demo" });
  ok("pc-migrating 동안 웹 개입 조회는 아직 D1(대행 아님)", pcGetDuringMig.json.items.length === 1 && !("source" in pcGetDuringMig.json));
  const doneOk = await mpc("POST", "/api/pc/bootstrap/done", { code, counts, hashes, seq: 0, backupAt: new Date().toISOString() });
  ok("★ done 일치 → {ok, mode:'pc', purgedInterventions:1}", doneOk.status === 200 && doneOk.json.mode === "pc" && doneOk.json.purgedInterventions === 1, JSON.stringify(doneOk.json));
  ok("컨트롤 DB data_mode = pc · 서버 개입 기록 0건 · 대처 기록 0건 · bootstrap_at", getMode("demo").data_mode === "pc" && count("demo", "absence_interventions") === 0 && count("demo", "connection_actions") === 0 && !!state("demo").bootstrap_at);
  const afterDone = await mpc("GET", `/api/pc/bootstrap?part=members&code=${code}`);
  ok("done 뒤 GET bootstrap 은 403(pc 모드에선 닫힘)", afterDone.status === 403 && afterDone.json.code === "PC_MODE_OFF");
  /* ★ 멱등 — 응답 유실 뒤 재시도: 이미 pc 모드 + 아직 만료 전 코드 → 200 replayed (해시 대조 생략) */
  const replay = await mpc("POST", "/api/pc/bootstrap/done", { code, counts, hashes: { ...hashes, attendance: "0".repeat(64) }, seq: 0 });
  ok("★ done 재시도 → 200 {ok, replayed:true, mode:'pc'} (해시가 달라도)", replay.status === 200 && replay.json.replayed === true && replay.json.mode === "pc", JSON.stringify(replay.json));
  ok("재시도는 아무것도 바꾸지 않는다(개입 0 · 감사 1건)", count("demo", "absence_interventions") === 0 && env.CONTROL._raw.prepare("SELECT COUNT(*) AS n FROM control_audit WHERE action='pc.mode-change' AND detail LIKE '%→ pc (%'").get().n === 1);
  const replayBad = await mpc("POST", "/api/pc/bootstrap/done", { code: "00000000", counts, hashes, seq: 0 });
  ok("틀린 코드로 재시도 → 403 PC_MODE_OFF", replayBad.status === 403 && replayBad.json.code === "PC_MODE_OFF");
  insts.demo.db._raw.prepare("UPDATE pc_sync_state SET approval_exp = '2000-01-01T00:00:00.000Z' WHERE id = 1").run();
  const replayExp = await mpc("POST", "/api/pc/bootstrap/done", { code, counts, hashes, seq: 0 });
  ok("★ 만료(30분) 뒤 재시도 → 403 PC_MODE_OFF(지금처럼)", replayExp.status === 403 && replayExp.json.code === "PC_MODE_OFF", JSON.stringify(replayExp.json));
  const startAgain = await call("POST", "/api/admin/pc-mode/start", { auth: "adm:demo", body: {} });
  ok("pc 모드에서 start → 409 ALREADY_PC", startAgain.status === 409 && startAgain.json.code === "ALREADY_PC");

  /* S-9 — 승인 코드 실패 5회면 폐기 */
  setMode("demo", "pc-migrating");
  const st2 = await call("POST", "/api/admin/pc-mode/start", { auth: "adm:demo", body: {} });
  const code2 = st2.json.approvalCode;
  for (let i = 0; i < 4; i++) await mpc("GET", "/api/pc/bootstrap?part=classes&code=11111111");
  ok("4회 실패까지는 맞는 코드가 산다", (await mpc("GET", `/api/pc/bootstrap?part=classes&code=${code2}`)).status === 200);
  insts.demo.db._raw.prepare("UPDATE pc_sync_state SET approval_fails = 4 WHERE id = 1").run();
  await mpc("GET", "/api/pc/bootstrap?part=classes&code=11111111");
  ok("★ 5회 실패 → 코드 폐기(맞는 코드도 403) · 해시 NULL", (await mpc("GET", `/api/pc/bootstrap?part=classes&code=${code2}`)).status === 403 && state("demo").approval_hash === null);
  ok("start 를 다시 하면 실패 횟수가 0 으로", (await call("POST", "/api/admin/pc-mode/start", { auth: "adm:demo", body: {} })).status === 200 && Number(state("demo").approval_fails) === 0);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("J. pcGate export — bind 옵션(retention 용 bind:false)");
{
  const { Hono } = await import("hono");
  const { pcGate } = await import("../src/pcsync.js");
  const mini = new Hono();
  mini.get("/t/bind", async (c) => { const g = await pcGate(c); return g.ok ? c.json({ ok: true, mode: g.mode, install: g.install }) : g.res; });
  mini.get("/t/nobind", async (c) => { const g = await pcGate(c, { modes: ["pc"], bind: false }); return g.ok ? c.json({ ok: true }) : g.res; });
  const req = async (url, slug, install) => { const r = await mini.request(url, { headers: { Authorization: "Bearer " + insts[slug].key, "X-PC-Install": install } }, env); return { status: r.status, json: await r.json() }; };
  setMode("demo", "pc", null);
  const nb = await req("/t/nobind", "demo", "inst-r");
  ok("★ bind:false — 미묶임이면 403 PC_INSTALL_UNBOUND(묶지 않는다)", nb.status === 403 && nb.json.code === "PC_INSTALL_UNBOUND" && getMode("demo").pc_install_id === null, JSON.stringify(nb.json));
  const b = await req("/t/bind", "demo", "inst-r");
  ok("bind:true — 첫 요청이 묶는다", b.status === 200 && getMode("demo").pc_install_id === "inst-r");
  ok("묶인 뒤 bind:false 도 열린다", (await req("/t/nobind", "demo", "inst-r")).status === 200);
  ok("bind:false 도 다른 식별자는 403", (await req("/t/nobind", "demo", "inst-x")).status === 403);
  setMode("demo", "pc-migrating");
  ok("modes:['pc'] 는 pc-migrating 에서 403 PC_MODE_OFF", (await req("/t/nobind", "demo", "inst-r")).json.code === "PC_MODE_OFF");
}

/* ════════════════════════════════════════════════════════════════════════ */
section("K. done 경합 — 재집계 뒤·모드 전환 전에 들어온 웹 개입이 사라지지 않는다(2026-10-14 종단 검수)");
{
  setMode("demo", "pc-migrating", null);   /* J 가 다른 설치 식별자로 묶어 둔 것을 푼다 */
  insts.demo.db._raw.prepare("UPDATE pc_sync_state SET bootstrap_at = NULL, mode = 'pc-migrating' WHERE id = 1").run();
  const code3 = (await call("POST", "/api/admin/pc-mode/start", { auth: "adm:demo", body: {} })).json.approvalCode;
  const mpc = (method, url, body) => call(method, url, { auth: "pc:demo", body });
  const collect = async () => { const hashes = {}, counts = {};
    for (const part of ["classes", "terms", "members", "enrollments", "attendance", "notices", "interventions", "analysisContext"]) {
      const r = await mpc("GET", `/api/pc/bootstrap?part=${part}&code=${code3}`); hashes[part] = r.json.hash; counts[part] = r.json.counts.rows;
    } return { hashes, counts }; };
  const addIv = (action) => insts.demo.db._raw.prepare("INSERT INTO absence_interventions (class_id, member_no, session_date, action, recorded_by) VALUES ('k1','A1',?,?,'web@x')").run(TODAY, action).lastInsertRowid;
  addIv("대면");
  let { hashes, counts } = await collect();
  /* 재집계 대상은 그대로(해시 일치)인데 그 뒤 새 개입이 생긴 상황 — 재집계 결과와 MAX(id) 비교로 잡는다 */
  const origDbPrep = env.DB_DEMO.prepare; let injected = false;
  env.DB_DEMO.prepare = (sql) => { if (!injected && /SELECT MAX\(id\) AS m FROM absence_interventions/.test(sql)) { injected = true; addIv("보류"); } return origDbPrep(sql); };
  const lateMis = await mpc("POST", "/api/pc/bootstrap/done", { code: code3, counts, hashes, seq: 0 });
  env.DB_DEMO.prepare = origDbPrep;
  ok("★ 재집계 뒤 새 개입 → 409 BOOTSTRAP_MISMATCH · 모드 불변 · 개입 2건 그대로", lateMis.status === 409 && lateMis.json.code === "BOOTSTRAP_MISMATCH" && getMode("demo").data_mode === "pc-migrating" && count("demo", "absence_interventions") === 2, JSON.stringify(lateMis.json));
  ({ hashes, counts } = await collect());
  /* 모드 전환 순간에 끼는 개입(검사 뒤) — finish 가 intervention.record 사건으로 PC 에 넘긴 뒤 지운다 */
  const origPrep = env.CONTROL.prepare; let lateId = null;
  env.CONTROL.prepare = (sql) => { const st = origPrep(sql); if (/SET data_mode = 'pc',/.test(sql) && lateId == null) { const run = st.run.bind(st); st.bind = ((b) => (...a) => { b(...a); return st; })(st.bind.bind(st)); st.run = async () => { lateId = addIv("가족연락"); return run(); }; } return st; };
  const ok2 = await mpc("POST", "/api/pc/bootstrap/done", { code: code3, counts, hashes, seq: 0 });
  env.CONTROL.prepare = origPrep;
  const ev = outbox("demo").find((x) => x.kind === "intervention.record" && x.key === String(lateId));
  ok("★ 전환 틈의 개입 → done 200 · D1 개입 0 · intervention.record 사건으로 PC 에 전달", ok2.status === 200 && count("demo", "absence_interventions") === 0 && !!ev && JSON.parse(ev.payload).action === "가족연락" && JSON.parse(ev.payload).memberNo === "A1", JSON.stringify({ s: ok2.json, ev }));
  ok("상한(bootstrap_iv_max)이 기록된다", Number(state("demo").bootstrap_iv_max) > 0, JSON.stringify(state("demo")));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("L. done 재개(BOOTSTRAP_INCOMPLETE 뒤) — 첫 시도가 남긴 상한 이하만 지우고, 그 뒤 개입은 사건으로 넘긴다(손실 0)");
for (const knowMax of [true, false]) {
  setMode("demo", "pc-migrating", null);
  insts.demo.db._raw.prepare("UPDATE pc_sync_state SET bootstrap_at = NULL, bootstrap_iv_max = NULL, mode = 'pc-migrating' WHERE id = 1").run();
  const codeL = (await call("POST", "/api/admin/pc-mode/start", { auth: "adm:demo", body: {} })).json.approvalCode;
  const mpc = (method, url, body) => call(method, url, { auth: "pc:demo", body });
  const addIv = (action) => Number(insts.demo.db._raw.prepare("INSERT INTO absence_interventions (class_id, member_no, session_date, action, recorded_by) VALUES ('k1','A1',?,?,'web@x')").run(TODAY, action).lastInsertRowid);
  const seen1 = addIv("대면"), seen2 = addIv("보류");
  const hashes = {}, counts = {};
  for (const part of ["classes", "terms", "members", "enrollments", "attendance", "notices", "interventions", "analysisContext"]) {
    const r = await mpc("GET", `/api/pc/bootstrap?part=${part}&code=${codeL}`); hashes[part] = r.json.hash; counts[part] = r.json.counts.rows;
  }
  const origBatch = env.DB_DEMO.batch;
  env.DB_DEMO.batch = async () => { env.DB_DEMO.batch = origBatch; throw new Error("D1_ERROR: batch boom"); };
  const f = await mpc("POST", "/api/pc/bootstrap/done", { code: codeL, counts, hashes, seq: 0 });
  ok(`[상한 ${knowMax ? "있음" : "모름"}] 첫 done → 503 BOOTSTRAP_INCOMPLETE · 모드 pc · 개입 그대로`, f.status === 503 && f.json.code === "BOOTSTRAP_INCOMPLETE" && getMode("demo").data_mode === "pc" && count("demo", "absence_interventions") === 2, JSON.stringify(f.json));
  ok(`[상한 ${knowMax ? "있음" : "모름"}] 상한 = 재집계 때 본 최대 id`, Number(state("demo").bootstrap_iv_max) === seen2);
  if (!knowMax) insts.demo.db._raw.prepare("UPDATE pc_sync_state SET bootstrap_iv_max = NULL WHERE id = 1").run();   /* 칸 없음·기록 실패 흉내 */
  const late = addIv("가족연락");   /* 재집계~마무리 사이 D1 에 들어온 개입(PC 는 못 받았다) */
  const seqBefore = Math.max(0, ...outbox("demo").map((x) => x.seq));
  const r = await mpc("POST", "/api/pc/bootstrap/done", { code: codeL, counts, hashes, seq: 0 });
  const evNew = outbox("demo").filter((x) => x.kind === "intervention.record" && x.seq > seqBefore).map((x) => x.key);
  ok(`[상한 ${knowMax ? "있음" : "모름"}] 재개 done 200 replayed · D1 개입 0`, r.status === 200 && r.json.replayed === true && count("demo", "absence_interventions") === 0 && !!state("demo").bootstrap_at, JSON.stringify(r.json));
  ok(`[상한 ${knowMax ? "있음" : "모름"}] ★ 상한 뒤 개입(${late})이 사건으로 PC 에 간다`, evNew.includes(String(late)), evNew.join());
  if (knowMax) ok("[상한 있음] 상한 이하(PC 가 이미 받은 것)는 사건으로 다시 보내지 않는다", !evNew.includes(String(seen1)) && !evNew.includes(String(seen2)), evNew.join());
  else ok("[상한 모름] 남은 개입 전부를 사건으로(PC 가 같은 id 는 건너뜀 — 중복 무해, 손실 0)", [seen1, seen2, late].every((id) => evNew.includes(String(id))), evNew.join());
}

/* ════════════════════════════════════════════════════════════════════════ */
section("M. [전환 취소] — pc-migrating 에서만 server 로 · 손실 0 · pc 에서는 불가 · done 과 겨루면 취소가 이긴다");
{
  setMode("demo", "server", null);
  insts.demo.db._raw.prepare("UPDATE pc_sync_state SET bootstrap_at = NULL, mode = NULL WHERE id = 1").run();
  const mpc = (method, url, body, install) => call(method, url, { auth: "pc:demo", body, install });
  const noAuth = await call("POST", "/api/admin/pc-mode/cancel", { body: {} });
  ok("관리자 세션 없으면 401", noAuth.status === 401, noAuth.status);
  const inServer = await call("POST", "/api/admin/pc-mode/cancel", { auth: "adm:demo", body: {} });
  ok("server 모드에서 취소 → 409 NOT_MIGRATING", inServer.status === 409 && inServer.json.code === "NOT_MIGRATING");
  const st = await call("POST", "/api/admin/pc-mode/start", { auth: "adm:demo", body: {} });
  const codeM = st.json.approvalCode;
  ok("전환 시작 → pc-migrating", getMode("demo").data_mode === "pc-migrating");
  ok("PC 가 받기 시작(설치 식별자 묶임)", (await mpc("GET", `/api/pc/bootstrap?part=classes&code=${codeM}`, undefined, "inst-old")).status === 200 && getMode("demo").pc_install_id === "inst-old");
  /* 전환 중 웹 저장 — 출결·개입. D1 에 쓰이고 사건(사본)도 쌓인다 */
  const att = await call("PUT", "/api/attendance", { auth: "adm:demo", body: { classId: "k1", roundNo: 41, sessionDate: TODAY, rows: [{ memberNo: "A1", status: "결석" }] } });
  const iv = await call("POST", "/api/interventions", { auth: "adm:demo", body: { classId: "k1", memberNo: "A1", sessionDate: TODAY, action: "유선연락" } });
  ok("전환 중 웹 저장 200", att.status === 200 && iv.json?.ok === true, JSON.stringify([att.json, iv.json]));
  const delReq = await call("PUT", "/api/classes", { auth: "adm:demo", body: { deletes: ["k1"] } });
  ok("전환 중 수업 삭제 요청 → 종료 대기(class_handover)", delReq.status === 200 && count("demo", "class_handover") === 1, JSON.stringify(delReq.json));
  const ivBefore = count("demo", "absence_interventions");
  ok("사건(사본)이 쌓여 있다", outbox("demo").length > 0);
  const cx = await call("POST", "/api/admin/pc-mode/cancel", { auth: "adm:demo", body: {} });
  ok("★ 취소 200 · mode server", cx.status === 200 && cx.json.mode === "server" && getMode("demo").data_mode === "server", JSON.stringify(cx.json));
  ok("★ 실행 안 된 수업 삭제 요청을 돌려주고 대기를 지운다(수업은 그대로)", JSON.stringify(cx.json.cancelledHandovers) === '["k1"]' && count("demo", "class_handover") === 0 && count("demo", "classes", "id='k1'") === 1, JSON.stringify(cx.json));
  const after = await call("PUT", "/api/attendance", { auth: "adm:demo", body: { classId: "k1", roundNo: 42, sessionDate: TODAY, rows: [{ memberNo: "A2", status: "출석" }] } });
  ok("취소 뒤 그 수업에 저장 200(종료 처리 중 아님)", after.status === 200, JSON.stringify(after.json));
  ok("★ 손실 0 — 전환 중 웹 출결·개입이 D1 에 그대로", insts.demo.db._raw.prepare("SELECT a.status FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id WHERE e.class_id='k1' AND e.member_no='A1' AND a.session_date=?").get(TODAY)?.status === "결석" && count("demo", "absence_interventions") === ivBefore && ivBefore >= 1);
  const g = await call("GET", `/api/interventions?date=${TODAY}`, { auth: "adm:demo" });
  ok("취소 뒤 웹 개입 조회는 D1(서버 모드 그대로)", g.json.items.some((x) => x.action === "유선연락") && !("source" in g.json), JSON.stringify(g.json));
  ok("사건 사본 비움 · 승인 코드 폐기 · 설치 묶음 풀림", outbox("demo").length === 0 && state("demo").approval_hash === null && getMode("demo").pc_install_id === null);
  ok("옛 승인 코드로 받기·done → 403 PC_MODE_OFF", (await mpc("GET", `/api/pc/bootstrap?part=classes&code=${codeM}`, undefined, "inst-old")).json.code === "PC_MODE_OFF"
     && (await mpc("POST", "/api/pc/bootstrap/done", { code: codeM, counts: {}, hashes: {}, seq: 0 }, "inst-old")).json.code === "PC_MODE_OFF");
  ok("감사 기록", !!env.CONTROL._raw.prepare("SELECT 1 FROM control_audit WHERE action='pc.mode-change' AND detail LIKE '%전환 취소%'").get());
  /* 다시 시작하면 다른 PC 로도 받을 수 있다 */
  const st2 = await call("POST", "/api/admin/pc-mode/start", { auth: "adm:demo", body: {} });
  ok("다시 시작 → 다른 설치 식별자로 받기 200", st2.status === 200 && (await mpc("GET", `/api/pc/bootstrap?part=classes&code=${st2.json.approvalCode}`, undefined, "inst-new")).status === 200);
  /* done 과 겨룸 — done 의 모드 전환 직전에 취소가 먼저 들어오면 done 은 409 MIGRATION_CANCELLED, 아무것도 지우지 않는다 */
  const hashes = {}, counts = {};
  for (const part of ["classes", "terms", "members", "enrollments", "attendance", "notices", "interventions", "analysisContext"]) {
    const r = await mpc("GET", `/api/pc/bootstrap?part=${part}&code=${st2.json.approvalCode}`, undefined, "inst-new"); hashes[part] = r.json.hash; counts[part] = r.json.counts.rows;
  }
  const origPrep = env.CONTROL.prepare; let raced = false;
  env.CONTROL.prepare = (sql) => { if (!raced && /SET data_mode = 'pc',/.test(sql)) { raced = true; env.CONTROL._raw.prepare("UPDATE institutions SET data_mode = 'server' WHERE id = ?").run(insts.demo.id); } return origPrep(sql); };
  const dn = await mpc("POST", "/api/pc/bootstrap/done", { code: st2.json.approvalCode, counts, hashes, seq: 0 }, "inst-new");
  env.CONTROL.prepare = origPrep;
  ok("★ 취소가 이김 → done 409 MIGRATION_CANCELLED · 모드 server · 개입 그대로", dn.status === 409 && dn.json.code === "MIGRATION_CANCELLED" && getMode("demo").data_mode === "server" && count("demo", "absence_interventions") === ivBefore, JSON.stringify(dn.json));
  /* pc(done 뒤) 에서는 취소 불가 */
  setMode("demo", "pc");
  const inPc = await call("POST", "/api/admin/pc-mode/cancel", { auth: "adm:demo", body: {} });
  ok("★ pc 모드에서 취소 → 409 PC_MODE_DONE(운영자 절차 안내) · 모드 그대로", inPc.status === 409 && inPc.json.code === "PC_MODE_DONE" && /운영자 절차/.test(inPc.json.error) && getMode("demo").data_mode === "pc");
}

done("pcsync-protocol");
