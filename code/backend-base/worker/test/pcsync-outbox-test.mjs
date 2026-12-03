/*
 * PC 원본 전환 — 받은편지함(outbox)·모드 분기·ack·한도·기관 격리 (2026-10-13 신규).
 *
 *   A. server 모드 휴면 — 쓰기 라우트 응답 키 집합·하드 DELETE·개입 D1 보관이 예전 그대로, outbox 0건, /api/pc/* 403
 *   B. pc 모드 — 사건이 **같은 batch** 에 남는다. batch 가 실패하면 본 데이터도 사건도 함께 안 남는다(트리거로 재현)
 *   C. inbox·ack — 이름은 inbox 에서만 열린다 · immediate 는 ack 즉시 0건 · 같은 seq 중복 ack 무해 · ACK_AHEAD · seq 재사용 없음
 *   D. 설치 식별자·하루 한도(429 Retry-After)·기관 격리(남의 키로 남의 받은편지함을 볼 수 없다)
 *
 * 실행: cd backend-base/worker && node test/pcsync-outbox-test.mjs
 */
import { setup, harness, TODAY } from "./pcsync-helpers.mjs";
import { isSealed } from "../src/namebox.js";

const { ok, section, done } = harness();
const T = await setup();
const { env, insts, setMode, getMode, call, seed, outbox, state, count } = T;

await seed("sample", {
  classes: [{ id: "c1", name: "노래교실" }, { id: "c2", name: "실버요가", time: "14:00" }, { id: "c3", name: "지울반", time: "16:00" }],
  members: [{ no: "M001", name: "김가나" }, { no: "M002", name: "이다라" }, { no: "M003", name: "박마바" }],
  enrollments: [{ classId: "c1", no: "M001" }, { classId: "c1", no: "M002" }, { classId: "c2", no: "M003" }, { classId: "c3", no: "M003" }],
});
await seed("demo", { classes: [{ id: "c1", name: "demo반" }], members: [{ no: "A1", name: "평가자" }], enrollments: [{ classId: "c1", no: "A1" }] });

const putAtt = (rows, extra = {}) => call("PUT", "/api/attendance", { auth: "adm:sample", body: { classId: "c1", roundNo: 1, sessionDate: TODAY, rows, ...extra } });

/* ════════════════════════════════════════════════════════════════════════ */
section("A. server 모드(기본) — 새 코드 휴면");
{
  ok("기관 모드 기본값은 server", getMode("sample").data_mode === "server");
  const r = await putAtt([{ memberNo: "M001", status: "출석" }, { memberNo: "M002", status: "결석" }]);
  ok("출결 저장 200", r.status === 200, JSON.stringify(r.json));
  ok("★ 응답 키 집합이 예전 그대로(pc 흔적 없음)", JSON.stringify(Object.keys(r.json).sort()) === JSON.stringify(["deleted", "ok", "saved", "skipped", "skippedMemberNos", "smsQueued", "versions"]), Object.keys(r.json).join(","));
  ok("★ outbox 0건", count("sample", "pc_outbox") === 0);
  ok("head_seq 그대로 0", Number(state("sample").head_seq) === 0);

  const iv = await call("POST", "/api/interventions", { auth: "adm:sample", body: { classId: "c1", memberNo: "M002", sessionDate: TODAY, action: "유선연락" } });
  ok("개입 기록은 D1 에 들어간다(201 · 정수 id)", iv.status === 201 && Number.isInteger(iv.json.item.id), JSON.stringify(iv.json));
  ok("개입 응답에 source 가 없다(예전 모양)", !("source" in iv.json));
  const g = await call("GET", `/api/interventions?date=${TODAY}`, { auth: "adm:sample" });
  ok("개입 조회는 D1 에서 바로(대행 없음 · source 없음)", g.status === 200 && g.json.items.length === 1 && !("source" in g.json));
  const ex = await call("GET", "/api/export/interventions", { auth: "pc:sample" });
  ok("옛 내보내기는 server 모드에서 행을 준다", ex.status === 200 && ex.json.rows.length === 1, JSON.stringify(ex.json));

  const del = await call("PUT", "/api/classes", { auth: "adm:sample", body: { deletes: ["c3"] } });
  ok("수업 삭제는 **하드 DELETE** 그대로", del.status === 200 && del.json.deleted.length === 1 && count("sample", "classes", "id='c3'") === 0, JSON.stringify(del.json));
  ok("응답에 pendingHandover 키가 없다", !("pendingHandover" in del.json));
  ok("class_handover 0건", count("sample", "class_handover") === 0);

  const inbox = await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:sample" });
  ok("★ /api/pc/inbox 는 403 PC_MODE_OFF", inbox.status === 403 && inbox.json.code === "PC_MODE_OFF", JSON.stringify(inbox.json));
  const push = await call("POST", "/api/pc/push", { auth: "pc:sample", body: { ops: [] } });
  ok("/api/pc/push 도 403", push.status === 403);
  ok("설치 식별자가 묶이지 않았다(server 모드는 관문을 통과 못 한다)", getMode("sample").pc_install_id === null);
  ok("★ outbox 여전히 0건", count("sample", "pc_outbox") === 0);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("B. pc 모드 — 사건이 같은 batch 에 남는다");
setMode("sample", "pc");
{
  const r = await putAtt([{ memberNo: "M001", status: "결석" }, { memberNo: "M002", status: "" }]);
  ok("출결 저장 200(모양 그대로)", r.status === 200 && r.json.saved.length === 1 && r.json.deleted.length === 1, JSON.stringify(r.json));
  const ob = outbox("sample");
  ok("사건 2건(attendance.set + attendance.clear)", ob.length === 2 && ob.map((x) => x.kind).sort().join() === "attendance.clear,attendance.set", JSON.stringify(ob));
  const set = ob.find((x) => x.kind === "attendance.set");
  const p = JSON.parse(set.payload);
  ok("key 가 classId|memberNo|sessionDate", set.key === `c1|M001|${TODAY}`, set.key);
  const row = insts.sample.db._raw.prepare("SELECT a.recorded_at, a.row_version FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id WHERE e.member_no='M001' AND a.round_no=1").get();
  ok("★ payload 는 쓴 뒤의 실제 행(recordedAt·rowVersion 이 DB 와 같다)", p.status === "결석" && p.recordedAt === row.recorded_at && p.rowVersion === row.row_version && p.roundNo === 1, JSON.stringify(p));
  ok("head_seq = 마지막 seq", Number(state("sample").head_seq) === ob[ob.length - 1].seq);
  ok("origin 'web' · purge keep14", ob.every((x) => x.origin === "web" && x.purge_policy === "keep14"));

  /* S3 — 기대 버전이 틀려 409 로 거절되면 사건도 남지 않는다 */
  const before = count("sample", "pc_outbox");
  const c409 = await putAtt([{ memberNo: "M001", status: "출석", baseRecordedAt: "1999-01-01T00:00:00.000Z" }]);
  ok("S3 409 그대로", c409.status === 409 && c409.json.conflict === true);
  ok("거절된 저장은 사건도 0", count("sample", "pc_outbox") === before);

  /* ★ 같은 batch 롤백 — 트리거로 두 번째 줄을 터뜨린다. 첫 줄도, 사건도, head_seq 도 남지 않아야 한다. */
  const raw = insts.sample.db._raw;
  const e2 = raw.prepare("SELECT id FROM enrollments WHERE class_id='c1' AND member_no='M002'").get().id;
  raw.exec(`CREATE TRIGGER t_boom BEFORE INSERT ON attendance WHEN NEW.enrollment_id = ${e2} AND NEW.round_no = 7 BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
  const head0 = Number(state("sample").head_seq);
  const att0 = count("sample", "attendance");
  const boom = await call("PUT", "/api/attendance", { auth: "adm:sample", body: { classId: "c1", roundNo: 7, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "출석" }, { memberNo: "M002", status: "출석" }] } });
  raw.exec("DROP TRIGGER t_boom");
  ok("batch 가 실패하면 라우트는 5xx", boom.status >= 500, String(boom.status));
  ok("★ 본 데이터가 한 줄도 안 남았다(M001 도 롤백)", count("sample", "attendance") === att0 && count("sample", "attendance", "round_no=7") === 0);
  ok("★ 사건도 안 남았다 · head_seq 그대로", count("sample", "pc_outbox") === before && Number(state("sample").head_seq) === head0, `${count("sample", "pc_outbox")} vs ${before}`);

  /* 명단 — 이름은 봉투 그대로 outbox 에 들어간다 */
  const ro = await call("PUT", "/api/classes/c2/roster", { auth: "adm:sample", body: { members: [{ memberNo: "M003", name: "박마바" }, { name: "새사람" }], removes: [] } });
  ok("명단 저장 200 · 번호 발급", ro.status === 200 && ro.json.assigned.length === 1, JSON.stringify(ro.json));
  const rosterEv = outbox("sample").filter((x) => x.kind === "roster.upsert");
  ok("roster.upsert 2건", rosterEv.length === 2);
  ok("★ outbox 의 이름은 봉투(평문이 아니다)", rosterEv.every((x) => isSealed(JSON.parse(x.payload).name)), rosterEv.map((x) => x.payload).join());
  const enrCreated = (no) => insts.sample.db._raw.prepare("SELECT created_at FROM enrollments WHERE class_id='c2' AND member_no=?").get(no)?.created_at;
  ok("★ roster.upsert payload 에 등록 createdAt(enrollments.created_at 그대로) · status", rosterEv.every((x) => { const p = JSON.parse(x.payload); const no = x.key.split("|")[1];
    return typeof p.createdAt === "string" && p.createdAt === enrCreated(no) && p.status === "active"; }), rosterEv.map((x) => x.payload).join());
  const newNo = ro.json.assigned[0].memberNo;
  const rm = await call("PUT", "/api/classes/c2/roster", { auth: "adm:sample", body: { members: [], removes: [newNo] } });
  ok("명단 제외 → roster.remove", rm.status === 200 && outbox("sample").some((x) => x.kind === "roster.remove" && x.key === `c2|${newNo}`));

  /* 수업 수정 → class.upsert(쓴 뒤 행에서) */
  const cu = await call("PUT", "/api/classes", { auth: "adm:sample", body: { classes: [{ id: "c2", name: "실버요가B", day: "금", time: "14:00", cap: 15 }] } });
  const cuEv = outbox("sample").filter((x) => x.kind === "class.upsert");
  ok("class.upsert 1건 · payload 가 DB 행", cu.status === 200 && cuEv.length === 1 && JSON.parse(cuEv[0].payload).name === "실버요가B" && JSON.parse(cuEv[0].payload).rowVersion, JSON.stringify(cuEv));

  /* 학사일정 → terms.put */
  const tp = await call("PUT", "/api/terms", { auth: "adm:sample", body: { terms: [{ id: "t1", name: "1학기", start: "2026-03-01", end: "2026-08-31", breaks: [{ name: "여름방학", start: "2026-07-27", end: "2026-08-07" }] }] } });
  const tpEv = outbox("sample").filter((x) => x.kind === "terms.put");
  const tpP = tpEv.length ? JSON.parse(tpEv[0].payload) : {};
  ok("terms.put 1건(key 'terms') · 쓴 뒤의 전체 한 벌", tp.status === 200 && tpEv.length === 1 && tpEv[0].key === "terms" && tpP.terms?.length === 1 && Array.isArray(tpP.classTerms) && tpP.breaks?.length === 1, JSON.stringify(tp.json) + JSON.stringify(tpEv));
  const brRow = insts.sample.db._raw.prepare("SELECT id FROM term_breaks WHERE scope='term' AND owner_id='t1'").get();
  ok("★ breaks 행에 D1 id(INTEGER)가 실린다 · 칸 순서 id,scope,ownerId,name,start,end,sort", brRow && tpP.breaks[0].id === brRow.id && Number.isInteger(tpP.breaks[0].id) && Object.keys(tpP.breaks[0]).join() === "id,scope,ownerId,name,start,end,sort", JSON.stringify(tpP.breaks));

  /* 개입 — pc 모드에서는 D1 에 넣지 않고 사건만(immediate) */
  const ivBefore = count("sample", "absence_interventions");
  const iv = await call("POST", "/api/interventions", { auth: "adm:sample", body: { classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "대면", reasons: ["건강"] } });
  ok("개입 201 · source pc · id 는 opId(문자열)", iv.status === 201 && iv.json.source === "pc" && typeof iv.json.item.id === "string" && iv.json.item.id.length > 20, JSON.stringify(iv.json));
  ok("★ absence_interventions 에 안 들어간다", count("sample", "absence_interventions") === ivBefore);
  const ivEv = outbox("sample").filter((x) => x.kind === "intervention.record");
  ok("intervention.record 1건 · key=opId · purge immediate", ivEv.length === 1 && ivEv[0].key === iv.json.item.id && ivEv[0].purge_policy === "immediate" && ivEv[0].op_id === iv.json.item.id, JSON.stringify(ivEv));
  ok("payload 에 reasons 배열·recordedBy", JSON.parse(ivEv[0].payload).reasons[0] === "건강" && JSON.parse(ivEv[0].payload).recordedBy === "adm@sample-test.or.kr");
  const ivMemo = await call("POST", "/api/interventions", { auth: "adm:sample", body: { classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "대면", memo: "통화 내용" } });
  ok("pc 모드에서도 memo 는 400(화이트리스트 그대로)", ivMemo.status === 400);
  const ivDel = await call("DELETE", `/api/interventions/${iv.json.item.id}`, { auth: "adm:sample" });
  ok("개입 취소 → intervention.delete(immediate)", ivDel.status === 200 && outbox("sample").some((x) => x.kind === "intervention.delete" && x.key === iv.json.item.id && x.purge_policy === "immediate"), JSON.stringify(ivDel.json));
  const ex = await call("GET", "/api/export/interventions", { auth: "pc:sample" });
  ok("옛 개입 내보내기는 pc 모드에서 빈 응답(모양 그대로)", ex.status === 200 && ex.json.rows.length === 0 && ex.json.truncated === false, JSON.stringify(ex.json));
}

section("B'. pc-migrating 도 받은편지함을 적는다(개입은 아직 D1)");
{
  setMode("sample", "pc-migrating");
  const n0 = count("sample", "pc_outbox");
  const r = await putAtt([{ memberNo: "M002", status: "공결" }]);
  ok("출결 저장 → 사건 1건 추가", r.status === 200 && count("sample", "pc_outbox") === n0 + 1);
  const iv = await call("POST", "/api/interventions", { auth: "adm:sample", body: { classId: "c1", memberNo: "M002", sessionDate: TODAY, action: "보류" } });
  ok("pc-migrating 의 개입은 D1 에(정수 id) · 사건 없음", iv.status === 201 && Number.isInteger(iv.json.item.id) && count("sample", "pc_outbox") === n0 + 1, JSON.stringify(iv.json));
  setMode("sample", "pc");
}

/* ════════════════════════════════════════════════════════════════════════ */
section("C. inbox · ack");
{
  const miss = await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:sample", install: null });
  ok("X-PC-Install 없으면 400", miss.status === 400 && miss.json.code === "PC_INSTALL_REQUIRED", JSON.stringify(miss.json));
  const r = await call("GET", "/api/pc/inbox?after=0&wait=0&limit=500", { auth: "pc:sample" });
  ok("inbox 200 · 모양(events·nextAfter·headSeq·serverTime·queries)", r.status === 200 && ["events", "nextAfter", "headSeq", "serverTime", "queries"].every((k) => k in r.json), JSON.stringify(r.json).slice(0, 200));
  ok("★ 첫 접속에서 설치 식별자가 묶였다(컨트롤 DB)", getMode("sample").pc_install_id === "inst-sample", JSON.stringify(getMode("sample")));
  const ev = r.json.events;
  ok("seq 오름차순 · nextAfter = 마지막 seq · headSeq 같다", ev.every((e, i) => i === 0 || e.seq > ev[i - 1].seq) && r.json.nextAfter === ev[ev.length - 1].seq && r.json.headSeq === r.json.nextAfter);
  const ro = ev.filter((e) => e.kind === "roster.upsert");
  ok("★ roster.upsert 의 이름이 inbox 에서는 평문으로 열린다", ro.length === 2 && ro.some((e) => e.payload.name === "박마바") && ro.some((e) => e.payload.name === "새사람"), JSON.stringify(ro.map((e) => e.payload)));
  ok("열린 건수가 감사에 남는다(이름은 안 남는다)", (() => { const a = env.CONTROL._raw.prepare("SELECT detail FROM control_audit WHERE action='pc.names-opened' ORDER BY id DESC LIMIT 1").get(); return a && /2건/.test(a.detail) && !/박마바/.test(a.detail); })());
  ok("last_seen_at 갱신", !!state("sample").last_seen_at);

  const lim = await call("GET", "/api/pc/inbox?after=0&wait=0&limit=2", { auth: "pc:sample" });
  ok("limit 2 → 2건 · nextAfter 는 2번째 seq", lim.json.events.length === 2 && lim.json.nextAfter === lim.json.events[1].seq);
  const cont = await call("GET", `/api/pc/inbox?after=${lim.json.nextAfter}&wait=0`, { auth: "pc:sample" });
  ok("이어 받으면 나머지 전부 · 중복 없음", cont.json.events.length === ev.length - 2 && cont.json.events[0].seq > lim.json.nextAfter);

  const head = r.json.headSeq;
  const immBefore = count("sample", "pc_outbox", "purge_policy='immediate'");
  ok("ack 전 immediate 행이 있다", immBefore === 2);
  const ahead = await call("POST", "/api/pc/ack", { auth: "pc:sample", body: { upTo: head + 100, backupAt: new Date().toISOString(), dbHash: "x" } });
  ok("★ upTo > headSeq → 409 ACK_AHEAD · 아무것도 안 지움", ahead.status === 409 && ahead.json.code === "ACK_AHEAD" && count("sample", "pc_outbox", "purge_policy='immediate'") === immBefore);
  const ack = await call("POST", "/api/pc/ack", { auth: "pc:sample", body: { upTo: head, backupAt: "2026-10-13T01:00:00.000Z", dbHash: "abc" } });
  ok("ack 200 · lastAckSeq · purged.immediate=2", ack.status === 200 && ack.json.lastAckSeq === head && ack.json.purged.immediate === 2, JSON.stringify(ack.json));
  ok("★ immediate 행이 ack 뒤 0건(서버 무보관)", count("sample", "pc_outbox", "purge_policy='immediate'") === 0);
  ok("keep14 행은 acked_at 만 찍히고 남아 있다", count("sample", "pc_outbox", "acked_at IS NULL") === 0 && count("sample", "pc_outbox") === ev.length - 2);
  ok("last_ack_seq · last_backup_at 갱신", Number(state("sample").last_ack_seq) === head && state("sample").last_backup_at === "2026-10-13T01:00:00.000Z");
  const ack2 = await call("POST", "/api/pc/ack", { auth: "pc:sample", body: { upTo: head, backupAt: "2026-10-13T01:00:00.000Z", dbHash: "abc" } });
  ok("★ 같은 seq 중복 ack 무해(200 · purged 0 · 행 수 그대로)", ack2.status === 200 && ack2.json.purged.immediate === 0 && count("sample", "pc_outbox") === ev.length - 2, JSON.stringify(ack2.json));
  const back = await call("POST", "/api/pc/ack", { auth: "pc:sample", body: { upTo: 1 } });
  ok("뒤로 가는 ack 도 last_ack_seq 를 내리지 않는다", back.status === 200 && Number(state("sample").last_ack_seq) === head);
  const after = await call("GET", `/api/pc/inbox?after=${head}&wait=0`, { auth: "pc:sample" });
  ok("ack 뒤 after=head → events []", after.json.events.length === 0 && after.json.nextAfter === head);

  /* 14일 지난 acked 행은 다음 ack 에서 정리된다 */
  insts.sample.db._raw.prepare("UPDATE pc_outbox SET acked_at = '2026-09-01T00:00:00.000Z' WHERE seq = (SELECT MIN(seq) FROM pc_outbox)").run();
  const ack3 = await call("POST", "/api/pc/ack", { auth: "pc:sample", body: { upTo: head } });
  ok("14일 지난 acked 행 1건 정리(purged.expired=1)", ack3.json.purged.expired === 1 && count("sample", "pc_outbox") === ev.length - 3, JSON.stringify(ack3.json));

  /* seq 는 지운 뒤에도 재사용되지 않는다 */
  const maxBefore = insts.sample.db._raw.prepare("SELECT MAX(seq) AS m FROM pc_outbox").get().m;
  insts.sample.db._raw.prepare("DELETE FROM pc_outbox WHERE seq = ?").run(maxBefore);
  await putAtt([{ memberNo: "M001", status: "출석" }]);
  const maxAfter = insts.sample.db._raw.prepare("SELECT MAX(seq) AS m FROM pc_outbox").get().m;
  ok("★ 마지막 행을 지워도 새 seq 는 더 크다(단조 증가)", maxAfter > maxBefore, `${maxBefore} → ${maxAfter}`);
  ok("head_seq 도 그 seq", Number(state("sample").head_seq) === maxAfter);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("D. 설치 식별자 · 하루 한도 · 기관 격리");
{
  const other = await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:sample", install: "inst-other" });
  ok("★ 다른 설치본이 같은 키로 오면 403 PC_INSTALL_MISMATCH", other.status === 403 && other.json.code === "PC_INSTALL_MISMATCH");
  ok("감사에 남는다", !!env.CONTROL._raw.prepare("SELECT 1 FROM control_audit WHERE action='pc.install-mismatch'").get());
  /* S-8 — 같은 (기관, 식별자) 불일치 감사는 분당 1회 */
  const auditN = () => env.CONTROL._raw.prepare("SELECT COUNT(*) AS n FROM control_audit WHERE action='pc.install-mismatch'").get().n;
  const n1 = auditN();
  for (let i = 0; i < 5; i++) await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:sample", install: "inst-other" });
  ok("불일치 5회 반복해도 감사는 늘지 않는다(분당 1회)", auditN() === n1, `${n1} → ${auditN()}`);
  /* S-2 — [원본 PC 교체] 는 새 식별자를 받아 그 값으로만 묶는다 */
  const repNone = await call("POST", "/api/admin/pc-mode/replace", { auth: "adm:sample", body: {} });
  ok("교체에 pcInstallId 가 없으면 400", repNone.status === 400 && repNone.json.code === "PC_INSTALL_REQUIRED");
  const rep = await call("POST", "/api/admin/pc-mode/replace", { auth: "adm:sample", body: { pcInstallId: "inst-new" } });
  ok("[원본 PC 교체] → 새 식별자로 묶임", rep.status === 200 && rep.json.pcBound === true && getMode("sample").pc_install_id === "inst-new", JSON.stringify(rep.json));
  const repSame = await call("POST", "/api/admin/pc-mode/replace", { auth: "adm:sample", body: { pcInstallId: "inst-new" } });
  ok("지금 묶인 식별자로 다시 교체 → 409 PC_INSTALL_SAME", repSame.status === 409 && repSame.json.code === "PC_INSTALL_SAME");
  const old = await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:sample", install: "inst-sample" });
  ok("★ 옛 설치본은 즉시 403(다시 묶이지 않는다)", old.status === 403 && getMode("sample").pc_install_id === "inst-new");
  const third = await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:sample", install: "inst-other" });
  ok("제3의 설치본도 403", third.status === 403);
  const rebound = await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:sample", install: "inst-new" });
  ok("새 설치본만 200", rebound.status === 200);
  setMode("sample", "pc", "inst-sample");

  /* 하루 한도 */
  env.PC_DAILY_LIMIT = "3";
  insts.sample.db._raw.prepare("UPDATE pc_sync_state SET req_count = 0, req_day = NULL").run();
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push(await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:sample" }));
  ok("★ 상한(3) 안은 200, 넘으면 429 PC_RATE", codes.slice(0, 3).every((r) => r.status === 200) && codes.slice(3).every((r) => r.status === 429 && r.json.code === "PC_RATE" && r.json.retryAfter === 60), codes.map((r) => r.status).join());
  ok("Retry-After: 60 헤더", codes[4].headers.get("retry-after") === "60");
  const ackLimited = await call("POST", "/api/pc/ack", { auth: "pc:sample", body: { upTo: 0 } });
  ok("ack·push 도 같은 관문(429)", ackLimited.status === 429);
  insts.sample.db._raw.prepare("UPDATE pc_sync_state SET req_day = '2000-01-01'").run();
  const nextDay = await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:sample" });
  ok("날짜가 바뀌면 카운터가 1 부터", nextDay.status === 200 && Number(state("sample").req_count) === 1);
  delete env.PC_DAILY_LIMIT;

  /* 기관 격리 */
  ok("★ sample 의 사건이 demo DB 에 한 줄도 없다", count("demo", "pc_outbox") === 0 && Number(state("demo").head_seq) === 0);
  const demoOff = await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:demo" });
  ok("demo(server) 키는 403 — 모드는 기관마다 따로", demoOff.status === 403 && demoOff.json.code === "PC_MODE_OFF");
  setMode("demo", "pc");
  const demoIn = await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:demo" });
  ok("★ demo 키로 열면 demo 받은편지함(비어 있다) — sample 사건은 보이지 않는다", demoIn.status === 200 && demoIn.json.events.length === 0 && demoIn.json.headSeq === 0, JSON.stringify(demoIn.json));
  const demoAtt = await call("PUT", "/api/attendance", { auth: "adm:demo", body: { classId: "c1", roundNo: 1, sessionDate: TODAY, rows: [{ memberNo: "A1", status: "출석" }] } });
  ok("demo 쓰기 → demo outbox 1건 · sample 는 그대로", demoAtt.status === 200 && count("demo", "pc_outbox") === 1 && outbox("sample").every((x) => x.key.indexOf("A1") < 0));
  await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:demo" });
  const crossAck = await call("POST", "/api/pc/ack", { auth: "pc:demo", body: { upTo: 1 } });
  ok("demo ack 는 sample 행을 건드리지 않는다", crossAck.status === 200 && count("sample", "pc_outbox", "acked_at IS NULL") >= 1);
  setMode("demo", "server");
  const demoSrv = await call("PUT", "/api/attendance", { auth: "adm:demo", body: { classId: "c1", roundNo: 1, sessionDate: TODAY, rows: [{ memberNo: "A1", status: "결석" }] } });
  ok("demo 를 server 로 되돌리면 다시 휴면(outbox 그대로 1건)", demoSrv.status === 200 && count("demo", "pc_outbox") === 1);
  const wrongKey = await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:sample", headers: { Authorization: "Bearer tcsync_nope" } });
  ok("틀린 키는 401", wrongKey.status === 401);
  const admOnPc = await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "adm:sample" });
  ok("관리자 토큰으로는 /api/pc/* 가 열리지 않는다", admOnPc.status === 401 || admOnPc.status === 400, String(admOnPc.status));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("E. S-6 전달 전 ack 금지 · S31 경합에 진 조건부 쓰기 · S-1 컨트롤 장애 · S-4 종료 대기 수업 개입 · S-7 PC 발 echo");
{
  setMode("sample", "pc", "inst-sample");
  const head = Number(state("sample").head_seq);
  await putAtt([{ memberNo: "M001", status: "출석" }, { memberNo: "M002", status: "결석" }]);
  await putAtt([{ memberNo: "M001", status: "결석" }]);
  const newHead = Number(state("sample").head_seq);
  ok("준비: 사건 3건 추가", newHead === head + 3);
  const part = await call("GET", `/api/pc/inbox?after=${head}&wait=0&limit=2`, { auth: "pc:sample" });
  ok("limit 2 로 잘려 내려감", part.json.events.length === 2 && part.json.headSeq === newHead);
  const ahead = await call("POST", "/api/pc/ack", { auth: "pc:sample", body: { upTo: newHead } });
  ok("★ 전달 안 된 seq 까지 ack → 409 ACK_AHEAD(deliveredSeq 동봉)", ahead.status === 409 && ahead.json.code === "ACK_AHEAD" && ahead.json.deliveredSeq === part.json.nextAfter, JSON.stringify(ahead.json));
  const okAck = await call("POST", "/api/pc/ack", { auth: "pc:sample", body: { upTo: part.json.nextAfter } });
  ok("전달된 seq 까지는 200", okAck.status === 200);
  await call("GET", `/api/pc/inbox?after=${part.json.nextAfter}&wait=0`, { auth: "pc:sample" });
  ok("나머지를 받은 뒤엔 headSeq ack 가 된다", (await call("POST", "/api/pc/ack", { auth: "pc:sample", body: { upTo: newHead } })).status === 200);

  /* S31 — 확인과 쓰기 사이에 누가 끼어들어 조건부 쓰기가 지면 사건도 0 */
  const curM1 = insts.sample.db._raw.prepare("SELECT a.recorded_at FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id WHERE e.member_no='M001' AND a.round_no=1").get().recorded_at;
  const origBatch = env.DB_SAMPLE.batch;
  env.DB_SAMPLE.batch = async (stmts) => { env.DB_SAMPLE.batch = origBatch;
    insts.sample.db._raw.prepare("UPDATE attendance SET status='공결', recorded_at='2026-10-14T00:00:00.000Z' WHERE enrollment_id=(SELECT id FROM enrollments WHERE member_no='M001' AND class_id='c1') AND round_no=1").run();
    return origBatch(stmts); };
  const n0 = count("sample", "pc_outbox");
  const lost = await putAtt([{ memberNo: "M001", status: "출석", baseRecordedAt: curM1 }]);
  ok("경합에 진 조건부 쓰기 → 409", lost.status === 409 && lost.json.conflict === true, JSON.stringify(lost.json));
  ok("★ 안 써진 저장은 사건도 0(outbox 그대로) · 값은 끼어든 사람 것", count("sample", "pc_outbox") === n0 && insts.sample.db._raw.prepare("SELECT a.status FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id WHERE e.member_no='M001' AND a.round_no=1").get().status === "공결");

  /* S-1 — 컨트롤 DB 일시 오류 → 503, 저장 0, 사건 0 (조용히 server 로 읽지 않는다) */
  const origPrep = env.CONTROL.prepare;
  env.CONTROL.prepare = (sql) => { if (/SELECT data_mode/.test(sql)) { env.CONTROL.prepare = origPrep; throw new Error("D1_ERROR: internal error"); } return origPrep(sql); };
  const att0 = count("sample", "attendance");
  const down = await putAtt([{ memberNo: "M002", status: "출석" }], { roundNo: 9 });
  ok("★ 컨트롤 DB 오류 → 503 CONTROL_DOWN · 저장 0 · 사건 0", down.status === 503 && down.json.code === "CONTROL_DOWN" && count("sample", "attendance") === att0 && count("sample", "pc_outbox") === n0, JSON.stringify(down.json));
  env.CONTROL.prepare = (sql) => { if (/SELECT data_mode/.test(sql)) { env.CONTROL.prepare = origPrep; throw new Error("no such column: data_mode"); } return origPrep(sql); };
  const pre = await putAtt([{ memberNo: "M002", status: "출석" }], { roundNo: 9 });
  ok("이행 전(no such column)만 server 로 퇴행 → 200 · 사건 0", pre.status === 200 && count("sample", "pc_outbox") === n0);
  env.CONTROL.prepare = origPrep;
  env.CONTROL.prepare = (sql) => { if (/SELECT data_mode/.test(sql)) { env.CONTROL.prepare = origPrep; throw new Error("D1_ERROR: internal error"); } return origPrep(sql); };
  const gate503 = await call("GET", "/api/pc/inbox?after=0&wait=0", { auth: "pc:sample" });
  ok("PC 관문도 503 CONTROL_DOWN", gate503.status === 503 && gate503.json.code === "CONTROL_DOWN");
  env.CONTROL.prepare = origPrep;

  /* S-4 — pc-migrating 에서 종료 대기 수업의 개입 POST/DELETE 는 409 */
  setMode("sample", "pc-migrating");
  const ivOk = await call("POST", "/api/interventions", { auth: "adm:sample", body: { classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "보류" } });
  ok("준비: 개입 D1 기록", ivOk.status === 201 && Number.isInteger(ivOk.json.item.id));
  const endReq = await call("PUT", "/api/classes", { auth: "adm:sample", body: { deletes: ["c1"] } });
  ok("준비: c1 종료 요청", endReq.json.pendingHandover?.[0] === "c1");
  const ivEnding = await call("POST", "/api/interventions", { auth: "adm:sample", body: { classId: "c1", memberNo: "M001", sessionDate: TODAY, action: "대면" } });
  ok("★ 종료 대기 수업 개입 POST → 409 CLASS_ENDING", ivEnding.status === 409 && ivEnding.json.code === "CLASS_ENDING");
  const ivDelEnding = await call("DELETE", `/api/interventions/${ivOk.json.item.id}`, { auth: "adm:sample" });
  ok("★ 종료 대기 수업 개입 DELETE → 409 CLASS_ENDING", ivDelEnding.status === 409 && ivDelEnding.json.code === "CLASS_ENDING");
  await call("POST", "/api/classes/c1/end-cancel", { auth: "adm:sample", body: {} });
  ok("취소 뒤 DELETE 가능", (await call("DELETE", `/api/interventions/${ivOk.json.item.id}`, { auth: "adm:sample" })).status === 200);
  setMode("sample", "pc");

  /* S-7 — PC 발 저장은 사건을 되돌려 보내지 않는다(서버가 값을 바꾼 경우만) */
  const ob0 = count("sample", "pc_outbox");
  const pushClean = await call("POST", "/api/pc/push", { auth: "pc:sample", body: { ops: [
    { opId: crypto.randomUUID(), kind: "class.upsert", key: "c2", payload: { name: "실버요가B", day: "금", time: "14:00", cap: 15 } },
    { opId: crypto.randomUUID(), kind: "roster.upsert", key: "c2|M003", payload: { name: "박마바", status: "active" } },
    { opId: crypto.randomUUID(), kind: "roster.remove", key: "c2|M003", payload: {} },
  ] } });
  ok("★ 깨끗한 PC 발 class/roster 저장 → applied · 사건 0(echo 없음)", pushClean.json.results.every((r) => r.status === "applied") && count("sample", "pc_outbox") === ob0, JSON.stringify(pushClean.json.results) + count("sample", "pc_outbox"));
  const pushNorm = await call("POST", "/api/pc/push", { auth: "pc:sample", body: { ops: [
    { opId: crypto.randomUUID(), kind: "class.upsert", key: "c2", payload: { name: "실버요가B", day: "금요일", time: "14:00~15:00", cap: 15 } },
    { opId: crypto.randomUUID(), kind: "member.new", key: "tmp-9", payload: { tmpKey: "tmp-9", name: "발급대상", classId: "c2" } },
  ] } });
  const newEv = outbox("sample").filter((x) => x.seq > Number(state("sample").head_seq) - 2);
  ok("★ 서버가 바꿔 저장(요일·물결표 정규화 / 번호 발급)하면 그때만 사건(class.upsert·roster.upsert, origin pc)", pushNorm.json.results.every((r) => r.status === "applied") && count("sample", "pc_outbox") === ob0 + 2 && newEv.map((x) => x.kind).sort().join() === "class.upsert,roster.upsert" && newEv.every((x) => x.origin === "pc"), JSON.stringify(newEv.map((x) => [x.kind, x.origin])));
}

done("pcsync-outbox");
