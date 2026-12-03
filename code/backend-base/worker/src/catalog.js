// 수업·명단 **쓰기** — 폴더(엑셀) 되읽기와 화면 [저장]이 서버에 닿는 유일한 경로.
//
// STORE.write(localStorage) 에서 끝났고, 폴더 동기화는 앱 → 파일 단방향이었다. 설계 의도(양방향)와
// 정본 코드가 어긋나 있던 자리다 — 직원이 폴더의 파일을 고쳐 두고 [동기화]를 누르면 고친 내용이
// 서버로 가는 게 아니라 앱 내용으로 덮어써져 사라졌다. 그 구멍을 여기서 막는다.
//
//   control.js(로직) + institutions.js(라우트) 처럼 나누는 것이 이 코드베이스의 기존 방식이지만,
//   여기 세 함수는 이 파일의 라우트 셋에서만 쓰인다. 대신 **db 를 첫 인자로 받는 순수 함수**로
//   만들어 두어(Hono 컨텍스트를 모른다) test/catalog-test.mjs 가 D1 셰임으로 직접 부를 수 있다.
//
//   안에서만 질의가 돈다 — attendance.js 머리말과 db.js 를 볼 것.
//
//   수업이나 명단을 바꿀 수 없다. 개발자 모드는 requireInst 가 막는다(D31).
import { requireUser, requireInst } from "./auth.js";
import { MODE } from "./control.js";
import { dbFor } from "./db.js";
import { validScheduleDate } from "./schedule.js";
import { DAY_CHARS } from "./attendance.js";
/* 반복주기 두 칸이 아직 없는 기관 DB 에서도 수업 저장이 죽지 않게 한다(class-schema.js 머리 주석). */
import { hasRecurrenceColumns, withRecurrenceDefaults } from "./class-schema.js";
import { sealName, sealAllNames, nameSealStatus, nameKekReady } from "./namebox.js";
/* ★ PC 원본(2026-10-13) — pc 모드면 사건을 같은 batch 에 끼우고, 수업 삭제는 이관 절차를 탄다(설계안 §2-3 · §2-8).
   server 모드면 아래 pcEmit 은 stmts 를 건드리지 않는다. ctx 를 안 주는 호출(시험·내부)은 모드를 보지 않는다. */
import { pcEmit, outboxStmts, endingClasses, classEnding, readModeOr503 } from "./pc-outbox.js";
import { isPcMode } from "./tenant.js";
import { classSnapshot } from "./pc-queries.js";

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/** class.upsert 사건의 payload — 쓴 뒤의 실제 행에서 만든다(부록 C-1). rowVersion = updated_at. */
const CLASS_EVENT_SQL = `SELECT json_object('name', name, 'day', day, 'recurrence', recurrence, 'anchorDate', anchor_date, 'time', time,
  'startTime', start_time, 'endTime', end_time, 'place', place, 'tch', tch, 'mgr', mgr, 'cap', cap, 'rowVersion', updated_at) AS payload
  FROM classes WHERE id = ?1`;
const CLASS_EVENT_SQL_LEGACY = CLASS_EVENT_SQL.replace("'recurrence', recurrence, 'anchorDate', anchor_date, ", "");

/* 엑셀에서 온 값은 무엇이든 올 수 있다(숫자 셀·빈 셀·공백만 있는 셀). 여기서 한 번에 눕힌다. */
const s = (v) => (v === null || v === undefined ? "" : String(v).trim());
const nOrNull = (v) => {
  const t = s(v).replace(/[^\d-]/g, "");
  if (!t) return null;
  const x = parseInt(t, 10);
  return Number.isFinite(x) && x >= 0 ? x : null;
};
const optText = (v) => (v === undefined || v === null ? undefined : s(v));
const isExcelSerialTime = (v) => {
  if (typeof v === "number") return true;
  const t = s(v);
  if (!/^-?\d*\.\d+$/.test(t)) return false;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n < 1;
};

function newClassId() {
  const r = crypto.getRandomValues(new Uint8Array(6));
  return "s" + Array.from(r, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 10);
}

export function normalizeClass(raw) {
  const name = s(raw?.name);
  if (!name) return { ok: false, error: "수업명이 비어 있습니다" };
  if (name.length > 100) return { ok: false, error: "수업명이 100자를 넘습니다" };

  const recurrence=raw?.recurrence===undefined?undefined:s(raw.recurrence);
  if(recurrence!==undefined&&!['weekly','daily','biweekly'].includes(recurrence))return {ok:false,error:'반복 주기는 매주·매일·격주 중에서 선택해 주세요'};
  const anchorDate=recurrence==='biweekly'?s(raw.anchorDate):null;
  if(recurrence==='biweekly'&&!validScheduleDate(anchorDate))return {ok:false,error:'격주 첫 수업 날짜를 입력해 주세요'};
  const day = s(recurrence==='biweekly'?'일월화수목금토'[new Date(anchorDate+'T00:00:00Z').getUTCDay()]:recurrence==='daily'?'월':raw?.day).trim().replace(/^매주\s*/, "").trim().replace(/요일$/, "").slice(0, 1);
  if (!DAY_CHARS.includes(day)) return { ok: false, error: `요일을 알 수 없습니다("${s(raw?.day)}")` };

  const cap = nOrNull(raw?.cap);
  if (cap === null) return { ok: false, error: "정원이 비어 있거나 숫자가 아닙니다" };

  const time = s(raw?.time).replace(/[~〜]/g, "-");
  const [start, end] = time.split("-").map((x) => s(x));
  if (isExcelSerialTime(raw?.time) || [start, end].some((x) => x && isExcelSerialTime(x))) {
    return { ok: false, error: "시간이 엑셀 시간값으로 들어왔습니다 — 10:00-11:00 형태로 적어 주십시오" };
  }

  return {
    ok: true,
    value: {
      id: s(raw?.id) || null,
      name,
      day, recurrence, anchorDate,
      time,
      startTime: start || null,
      endTime: end || null,
      term: optText(raw?.term),
      place: optText(raw?.place),
      tch: optText(raw?.tch),
      mgr: optText(raw?.mgr),
      cap,
      enr: nOrNull(raw?.enr),
      wait: nOrNull(raw?.wait),
    },
  };
}

export async function upsertClasses(db, payload = {}, ctx = null) {
  const incoming = Array.isArray(payload.classes) ? payload.classes : [];
  const deletes = (Array.isArray(payload.deletes) ? payload.deletes : []).map(s).filter(Boolean);

  /* ★ PC 원본 — 모드는 ctx({env, instId}) 가 있을 때만 본다. 없으면 'server'(지금 그대로). */
  let pcMode = false;
  if (ctx?.env && ctx?.instId) {
    const dm = await readModeOr503(ctx.env, ctx.instId);
    if (!dm.ok) return { ...dm, upserted: 0, created: [], updated: [], deleted: [], skipped };
    pcMode = isPcMode(dm.mode);
  }
  const ending = pcMode
    ? new Set(await endingClasses(db, [...incoming.map((r) => s(r?.id)).filter(Boolean), ...deletes]))
    : new Set();

  /* 이행 전 기관(칸 없음)이면 두 칸을 빼고 읽은 뒤 옛 기본값으로 채운다. 채워 두면 아래
     "출석 기록이 있는 수업의 주기 변경 금지" 판정이 두 상태에서 같은 뜻이 된다 — 칸이 없는
     DB 의 수업은 전부 'weekly' 이므로, 거기에 '매일' 로 바꿔 저장하려는 요청은 (저장할 칸이
     없으니 어차피 반영되지 않을 값이라) 조용히 무시되는 대신 skipped 로 보인다. */
  const ready = await hasRecurrenceColumns(db);
  const previous=new Map((await db.all(
    `SELECT c.id${ready ? ",c.recurrence,c.anchor_date" : ""},c.name,c.term,c.day,c.time,c.start_time,c.end_time,c.place,c.tch,c.mgr,c.cap,c.enr,c.wait,c.updated_at,EXISTS(SELECT 1 FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id WHERE e.class_id=c.id) AS has_attendance FROM classes c`,
  )).map(r=>[r.id,withRecurrenceDefaults(r)]));
  const existing=new Set(previous.keys());

  const stmts = [];
  const created = [];
  const updated = [];
  const skipped = [];
  const conflicts = [];
  const seen = new Set();
  const classEndingHit = [];   /* pc 모드: 종료 대기 수업을 고치거나 다시 지우려는 시도 → 409 CLASS_ENDING */
  const events = [];

  incoming.forEach((raw, i) => {
    const v = normalizeClass(raw);
    if (!v.ok) { skipped.push({ row: i + 1, name: s(raw?.name), reason: v.error }); return; }
    const c = v.value;
    const old=previous.get(c.id);
    if (old && ending.has(c.id)) {
      /* 화면은 전체 목록을 저장하므로 종료 대기 수업이 그대로 실려 올 수 있다 — 값이 같으면 조용히 건너뛰고,
         실제로 바꾸려 했을 때만 거절한다(설계안 §2-8 ① "재삭제·수정 시도는 409 CLASS_ENDING"). */
      if (classDiffers(c, old)) classEndingHit.push(c.id);
      return;
    }
    /* ★ S3(2026-10-13) 낙관적 동시성 — 화면이 baseUpdatedAt(불러올 때 본 updated_at)을 보냈는데
       지금 값과 다르고, 보낸 값이 지금 DB 와 **실제로 다르면** 다른 사람이 그 사이에 고친 것을 옛 값으로
       덮으려는 것이다 → 저장하지 않고 conflicts 로 돌려준다(라우트가 409). 보낸 값이 지금과 같으면
       덮어도 잃을 것이 없으니 통과. baseUpdatedAt 을 안 보내는 구 화면·폴더 동기화·붙여넣기 교체는
       예전처럼 그냥 쓴다(하위호환). */
    const base = typeof raw?.baseUpdatedAt === "string" ? raw.baseUpdatedAt : undefined;
    if (old && base !== undefined && base !== (old.updated_at || "") && classDiffers(c, old)) {
      conflicts.push({ id: c.id, name: old.name, updatedAt: old.updated_at || "" });
      return;
    }
    if(old?.has_attendance&&c.recurrence!==undefined&&(c.recurrence!==old.recurrence||(c.anchorDate||'')!==(old.anchor_date||''))){skipped.push({row:i+1,name:c.name,reason:'출석 기록이 있는 수업의 반복 주기는 바꿀 수 없습니다. 새 수업으로 등록해 주세요.'});return;}

    let id = c.id;
    if (!id || !existing.has(id)) {
      if (id && seen.has(id)) { skipped.push({ row: i + 1, name: c.name, reason: "같은 수업ID 가 두 번 나옵니다" }); return; }
      /* ★ PC 원본 — PC 가 서버 형식으로 만든 id 는 그대로 받는다(설계안 §2-4). 웹은 새 줄에 id 를 보내지 않으므로 예전과 같다. */
      id = existing.has(c.id) ? c.id : (ctx?.origin === "pc" && c.id && /^[A-Za-z0-9_-]{1,32}$/.test(c.id) ? c.id : newClassId());
      created.push({ id, name: c.name, row: i, sourceId: c.id || null });
    } else {
      if (seen.has(id)) { skipped.push({ row: i + 1, name: c.name, reason: "같은 수업ID 가 두 번 나옵니다" }); return; }
      updated.push({ id, name: c.name, row: i });
    }
    seen.add(id);

    const opt = (v) => (v === undefined ? null : v);
    /* ?1 … ?13 은 두 판이 똑같고, 반복주기 두 칸만 ?14 · ?15 로 **맨 뒤에** 붙는다.
       그래서 칸이 없는 판은 뒤 두 개를 잘라 내기만 하면 되고 앞 번호는 하나도 안 밀린다.
       ★ 이 성질은 "두 칸이 마지막" 이라서 성립하는 것이지 저절로 되는 게 아니다. 칸을
         중간에 끼워 넣으면 그 뒤 번호가 전부 밀리고, 그러면 **오류 없이** 정원 자리에
         등록인원이 들어가는 식으로 조용히 틀린다. 칸을 더할 일이 생기면 반드시 뒤에 붙이고,
         못 하겠으면 두 판의 ?N 을 각각 다시 세어라(test/class-schema-fallback-test.mjs 가
         이 어긋남을 잡는 검사를 들고 있다). */
    const binds = [id, c.name, opt(c.term), c.day, c.time, c.startTime, c.endTime,
                   opt(c.place), opt(c.tch), opt(c.mgr), c.cap, c.enr, c.wait];
    stmts.push(ready ? db.stmt(`
      INSERT INTO classes (id, name, term, day, time, start_time, end_time, place, tch, mgr, cap, enr, wait, recurrence, anchor_date, created_at, updated_at)
      VALUES (?1, ?2, NULLIF(?3, ''), ?4, ?5, ?6, ?7, NULLIF(?8, ''), NULLIF(?9, ''), NULLIF(?10, ''), ?11,
              COALESCE(?12, 0), COALESCE(?13, 0), COALESCE(?14,'weekly'), ?15, ${NOW}, ${NOW})
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, day = excluded.day, time = excluded.time,
        start_time = excluded.start_time, end_time = excluded.end_time, cap = excluded.cap,
        term  = NULLIF(COALESCE(?3,  classes.term),  ''),
        place = NULLIF(COALESCE(?8,  classes.place), ''),
        tch   = NULLIF(COALESCE(?9,  classes.tch),   ''),
        mgr   = NULLIF(COALESCE(?10, classes.mgr),   ''),
        enr = COALESCE(?12, classes.enr), wait = COALESCE(?13, classes.wait),
        recurrence=COALESCE(?14,classes.recurrence), anchor_date=CASE WHEN ?14 IS NULL THEN classes.anchor_date ELSE ?15 END,
        updated_at = CASE WHEN ${CHANGED_COLS}
                          OR classes.recurrence IS NOT COALESCE(?14,classes.recurrence)
                          OR classes.anchor_date IS NOT (CASE WHEN ?14 IS NULL THEN classes.anchor_date ELSE ?15 END)
                     THEN ${NOW} ELSE classes.updated_at END
    `, ...binds, c.recurrence??null, c.anchorDate) : db.stmt(`
      INSERT INTO classes (id, name, term, day, time, start_time, end_time, place, tch, mgr, cap, enr, wait, created_at, updated_at)
      VALUES (?1, ?2, NULLIF(?3, ''), ?4, ?5, ?6, ?7, NULLIF(?8, ''), NULLIF(?9, ''), NULLIF(?10, ''), ?11,
              COALESCE(?12, 0), COALESCE(?13, 0), ${NOW}, ${NOW})
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, day = excluded.day, time = excluded.time,
        start_time = excluded.start_time, end_time = excluded.end_time, cap = excluded.cap,
        term  = NULLIF(COALESCE(?3,  classes.term),  ''),
        place = NULLIF(COALESCE(?8,  classes.place), ''),
        tch   = NULLIF(COALESCE(?9,  classes.tch),   ''),
        mgr   = NULLIF(COALESCE(?10, classes.mgr),   ''),
        enr = COALESCE(?12, classes.enr), wait = COALESCE(?13, classes.wait),
        updated_at = CASE WHEN ${CHANGED_COLS} THEN ${NOW} ELSE classes.updated_at END
    `, ...binds));
    /* S-7 — PC 발(origin 'pc') 저장은 PC 가 원본이라 사건을 되돌려 보내지 않는다. 단 서버가 값을 **바꿔** 저장했으면
       (정규화: 요일 글자·시간 물결표·새 id 발급 등) PC 가 그 값을 알아야 하므로 그때만 낸다. */
    if (pcMode && (ctx?.origin !== "pc" || serverAltered(raw, c, id))) {
      events.push({ kind: "class.upsert", key: id, payload: { fromSql: ready ? CLASS_EVENT_SQL : CLASS_EVENT_SQL_LEGACY, binds: [id] } });
    }
  });

  const deleted = [];
  const pendingHandover = [];
  for (const id of deletes) {
    if (!existing.has(id)) { skipped.push({ row: 0, name: id, reason: "삭제 대상 수업이 이 기관에 없습니다" }); continue; }
    if (seen.has(id)) { skipped.push({ row: 0, name: id, reason: "같은 요청에서 저장과 삭제를 함께 지시했습니다" }); continue; }
    if (pcMode) {
      /* ★ PC 원본 — 하드 DELETE 대신 "종료 요청"(설계안 §2-8 ①). class_handover 한 행 + class.end 사건을
         같은 batch 에 넣고, 실제 삭제는 PC 가 GET handover → ack(해시 일치) 한 뒤 pcsync.js 가 한다.
         이미 종료 대기면 재삭제 → 409. */
      if (ending.has(id)) { classEndingHit.push(id); continue; }
      const snap = await classSnapshot(ctx.env, db, ctx.instId, id);
      const requestedAt = new Date().toISOString();
      const requestedBy = String(ctx.email || ctx.origin || "web");
      stmts.push(db.stmt(
        "INSERT INTO class_handover (class_id, requested_at, requested_by, counts, hash) VALUES (?1, ?2, ?3, ?4, ?5)",
        id, requestedAt, requestedBy, JSON.stringify(snap.counts), snap.hash));
      events.push({ kind: "class.end", key: id, payload: { requestedAt, requestedBy, counts: snap.counts, hash: snap.hash } });
      pendingHandover.push(id);
      continue;
    }
    stmts.push(db.stmt("DELETE FROM attendance WHERE enrollment_id IN (SELECT id FROM enrollments WHERE class_id = ?1)", id));
    stmts.push(db.stmt("DELETE FROM absence_interventions WHERE class_id = ?1", id));
    stmts.push(db.stmt("DELETE FROM absence_notices WHERE class_id = ?1", id));
    stmts.push(db.stmt("DELETE FROM enrollments WHERE class_id = ?1", id));
    stmts.push(db.stmt("DELETE FROM instructor_codes WHERE class_id = ?1", id));
    stmts.push(db.stmt("DELETE FROM classes WHERE id = ?1", id));
    deleted.push(id);
  }

  /* 충돌이 하나라도 있으면 **아무것도 쓰지 않는다** — 화면 전체 저장이라 반쪽만 들어가면 어느 쪽이
     맞는지 아무도 모른다. 화면은 최신을 다시 받아 보여 주고 사람이 다시 고친다. */
  if (conflicts.length) return { conflicts, upserted: 0, created: [], updated: [], deleted: [], skipped };
  /* 종료 대기 수업을 건드리는 요청도 같다 — 전부 거절(라우트가 409 CLASS_ENDING). */
  if (classEndingHit.length) return { ...classEnding(classEndingHit), upserted: 0, created: [], updated: [], deleted: [], skipped };

  if (pcMode && events.length) stmts.push(...outboxStmts(db, events, ctx.origin || "web"));
  if (Array.isArray(ctx?.extraStmts)) stmts.push(...ctx.extraStmts);   /* PC 올림의 멱등 기록 등 — 같은 batch */

  // D1 은 대화형 트랜잭션이 없다 — batch() 가 유일한 원자 단위다.
  if (stmts.length) await db.batch(stmts);

  /* 다음 저장의 기대 버전 — 화면이 c.updatedAt 을 이 값으로 바꿔 둔다(안 그러면 자기 저장과 충돌한다). */
  const versions = {};
  const touched = [...created, ...updated].map((x) => x.id);
  if (touched.length) {
    for (const r of await db.all("SELECT id, updated_at FROM classes")) {
      if (touched.includes(r.id)) versions[r.id] = r.updated_at;
    }
  }
  const out = { upserted: created.length + updated.length, created, updated, deleted, skipped, versions };
  /* pc 모드에서만 실린다 — server 모드 응답은 예전과 키 하나 다르지 않다. */
  if (pcMode) out.pendingHandover = pendingHandover;
  return out;
}

/* ★ S3 — "값이 실제로 바뀌었나". 바뀌지 않은 수업까지 updated_at 을 밀면, 화면 전체를 저장하는
   방식이라 한 사람의 저장이 **모든 수업**의 버전을 올려 다른 사람의 저장을 전부 충돌로 만든다.
   새 값 식은 아래 ON CONFLICT 의 SET 과 같은 식이다(SET 의 오른쪽은 갱신 전 행을 본다). */
const CHANGED_COLS = `(classes.name, classes.day, classes.time, classes.start_time, classes.end_time, classes.cap,
          classes.term, classes.place, classes.tch, classes.mgr, classes.enr, classes.wait)
   IS NOT (excluded.name, excluded.day, excluded.time, excluded.start_time, excluded.end_time, excluded.cap,
          NULLIF(COALESCE(?3, classes.term), ''), NULLIF(COALESCE(?8, classes.place), ''),
          NULLIF(COALESCE(?9, classes.tch), ''), NULLIF(COALESCE(?10, classes.mgr), ''),
          COALESCE(?12, classes.enr), COALESCE(?13, classes.wait))`;

/** S-7 — 서버가 PC 가 보낸 값과 다르게 저장했는가(정규화·id 발급). 같으면 PC 발 저장은 사건을 내지 않는다. */
function serverAltered(raw, c, id) {
  if (s(raw?.id) !== id) return true;
  const same = (a, b) => s(a) === s(b ?? "");
  if (!same(raw?.name, c.name) || !same(raw?.day, c.day) || !same(raw?.time, c.time) || String(nOrNull(raw?.cap)) !== String(c.cap)) return true;
  if (raw?.startTime !== undefined && !same(raw.startTime, c.startTime)) return true;
  if (raw?.endTime !== undefined && !same(raw.endTime, c.endTime)) return true;
  if (raw?.recurrence !== undefined && (!same(raw.recurrence, c.recurrence) || !same(raw.anchorDate, c.anchorDate))) return true;
  return false;
}

/** 정규화한 입력(c)이 지금 행(old)과 다른가 — 보낸 칸만 본다(안 보낸 칸은 서버 값이 그대로 남는다). */
function classDiffers(c, old) {
  const n = (v) => (v === undefined || v === null || v === "" ? null : v);
  const pairs = [[c.name, old.name], [c.day, old.day], [c.time, old.time],
                 [c.startTime, old.start_time], [c.endTime, old.end_time], [c.cap, old.cap]];
  for (const [k, col] of [["term", "term"], ["place", "place"], ["tch", "tch"], ["mgr", "mgr"]]) {
    if (c[k] !== undefined) pairs.push([c[k], old[col]]);
  }
  if (c.enr !== null && c.enr !== undefined) pairs.push([c.enr, old.enr]);
  if (c.wait !== null && c.wait !== undefined) pairs.push([c.wait, old.wait]);
  if (c.recurrence !== undefined) {
    pairs.push([c.recurrence, old.recurrence]);
    pairs.push([c.anchorDate, old.anchor_date]);
  }
  return pairs.some(([a, b]) => n(a) !== n(b) && String(n(a)) !== String(n(b)));
}

function nextMemberNoFactory(existingNos) {
  let max = 0;
  for (const no of existingNos) {
    const m = /^\D*(\d+)\D*$/.exec(String(no));
    if (m) max = Math.max(max, parseInt(m[1], 10) || 0);
  }
  /* 접두어 판정 — 숫자로 읽힌 번호가 하나 이상이고, 그 전부가 같은 접두어(앞 비숫자, 뒤 비숫자 없음)일 때만. */
  let prefix = null, prefixOk = true, prefixWidth = 0;
  for (const no of existingNos) {
    const m = /^(\D*)(\d+)$/.exec(String(no));
    if (!m) { if (/\d/.test(String(no))) prefixOk = false; continue; }   /* '1234A' 같은 꼬리표 → 접두어 규칙 포기 */
    if (prefix === null) prefix = m[1];
    else if (prefix !== m[1]) prefixOk = false;
    prefixWidth = Math.max(prefixWidth, m[2].length);
  }
  const usePrefix = prefixOk && !!prefix;
  let width = 0;
  for (const no of existingNos) { const m = /^(\d+)$/.exec(String(no)); if (m) width = Math.max(width, m[1].length); }
  return () => {
    max += 1;
    if (usePrefix) return prefix + String(max).padStart(prefixWidth, "0");
    return String(max).padStart(Math.max(width, 6), "0");
  };
}

/**
 * 명단 저장.
 *
 * ★ 2026-09-11 — 네 번째 인자 ctx({env, instId})가 **필수**가 됐다. 이름을 봉투에 넣어
 *   저장하기 때문이다(namebox.js). ctx 를 안 주면 평문으로 떨어지는 대신 **거절한다** —
 *   폴백을 하나라도 남기면 그 경로로 평문이 다시 쌓이고, 개인정보처리방침이 거짓이 된다.
 */
export async function upsertRoster(db, classId, payload = {}, ctx = null) {
  const env = ctx?.env;
  const instId = Number(ctx?.instId);
  if (!env || !Number.isInteger(instId) || instId <= 0) {
    return { ok: false, status: 500, error: "명단을 저장할 수 없습니다(기관 정보 없음). 담당자에게 알려 주십시오." };
  }
  /* 열쇠를 먼저 본다 — 한 줄이라도 쓰기 전에. 중간에 실패하면 절반은 봉투, 절반은
     평문인 상태가 남는다. */
  const k = await nameKekReady(env);
  if (!k.ok) return { ok: false, status: 503, error: k.error };

  const cls = await db.one("SELECT id FROM classes WHERE id = ?1 LIMIT 1", s(classId));
  if (!cls) return { ok: false, status: 404, error: "해당 id 의 수업이 없습니다." };

  const incoming = Array.isArray(payload.members) ? payload.members : [];
  const removes = (Array.isArray(payload.removes) ? payload.removes : []).map(s).filter(Boolean);
  const events = [];   /* ★ PC 원본 — roster.upsert / roster.remove 사건(이름은 봉투 그대로, inbox 에서만 연다) */

  const known = await db.all("SELECT member_no FROM members");
  const knownNos = new Set(known.map((r) => r.member_no));
  for (const raw of incoming) { const no = s(raw?.memberNo); if (no) knownNos.add(no); }
  const nextNo = nextMemberNoFactory(knownNos);

  const stmts = [];
  const assigned = [];   /* 서버가 번호를 새로 준 사람 — 화면이 파일에 되써 넣어야 한다 */
  const linked = [];
  const skipped = [];
  const seen = new Set();

  /* forEach 였다가 for..of 로 바꿨다 — 이름 봉투 씌우기가 await 이고, forEach 는
     await 를 기다려 주지 않는다(그대로 뒀다면 stmts 가 빈 채로 batch 가 돌았다). */
  for (let i = 0; i < incoming.length; i++) {
    const raw = incoming[i];
    const name = s(raw?.name);
    if (!name) { skipped.push({ row: i + 1, reason: "이름이 비어 있습니다" }); continue; }

    let no = s(raw?.memberNo);
    if (!no) {
      no = nextNo();
      while (knownNos.has(no) || seen.has(no)) no = nextNo();
      assigned.push({ name, memberNo: no });
    }
    if (seen.has(no)) { skipped.push({ row: i + 1, reason: `회원번호 ${no} 가 이 수업에 두 번 나옵니다` }); continue; }
    seen.add(no);
    knownNos.add(no);
    linked.push({ memberNo: no, name });

    /* ★ 여기서 평문이 사라진다. AAD 에 회원번호가 묶이므로 번호가 정해진 **뒤**에
       씌워야 한다 — 위에서 nextNo() 로 번호를 받은 사람도 마찬가지다. */
    const sealed = await sealName(env, name, instId, no);
    if (!sealed.ok) return {ok:false,status:503,error:'이름을 암호화하지 못해 명단을 저장하지 않았습니다.'};

    stmts.push(db.stmt(`
      INSERT INTO members (member_no, name) VALUES (?1, ?2)
      ON CONFLICT(member_no) DO UPDATE SET name = excluded.name
    `, no, sealed.sealed));
    stmts.push(db.stmt(`
      INSERT INTO enrollments (class_id, member_no, status) VALUES (?1, ?2, 'active')
      ON CONFLICT(class_id, member_no) DO UPDATE SET status = 'active'
    `, s(classId), no));
    /* S-7 — PC 발이면 서버가 번호를 **발급한** 사람만 사건으로(PC 는 tmp 키로 들고 있다). 나머지는 PC 가 원본. */
    /* E(2026-10-14) — payload 를 **쓴 뒤의 등록 행**에서 만든다(fromSql): 등록 createdAt(enrollments.created_at)을 실어
       PC 가 학기 정리의 퇴록 묶음 해시를 완전 재구성하게 한다. 재등록(inactive→active)은 처음 등록 시각이 그대로다. */
    if (ctx.origin !== "pc" || !s(raw?.memberNo)) events.push({ kind: "roster.upsert", key: `${s(classId)}|${no}`, payload: {
      fromSql: "SELECT json_object('name', ?3, 'status', status, 'createdAt', created_at) AS payload FROM enrollments WHERE class_id = ?1 AND member_no = ?2",
      binds: [s(classId), no, sealed.sealed] } });
  }

  for (const no of removes) {
    if (seen.has(no)) { skipped.push({ row: 0, reason: `회원번호 ${no} 를 같은 요청에서 넣고 빼라고 했습니다` }); continue; }
    stmts.push(db.stmt("UPDATE enrollments SET status = 'inactive' WHERE class_id = ?1 AND member_no = ?2", s(classId), no));
    if (ctx.origin !== "pc") events.push({ kind: "roster.remove", key: `${s(classId)}|${no}`, payload: { removedAt: new Date().toISOString() } });
  }

  /* classes.enr 은 파생값이다 — 명단을 고친 뒤 반드시 다시 센다.
     (여기서 안 세면 화면의 "등록 12" 가 실제 12명과 어긋난 채 굳는다.) */
  stmts.push(db.stmt(`
    UPDATE classes SET enr = (SELECT COUNT(*) FROM enrollments WHERE class_id = ?1 AND status = 'active'),
                       updated_at = ${NOW}
     WHERE id = ?1
  `, s(classId)));

  /* ★ PC 원본 — pc 모드면 사건을 같은 batch 에. 종료 대기 수업의 명단 편집은 409 CLASS_ENDING. server 모드면 아무것도 안 한다. */
  const pc = await pcEmit(env, { instId, db }, stmts, events, { classIds: [s(classId)], origin: ctx.origin || "web" });
  if (!pc.ok) return { ok: false, status: pc.status, code: pc.code, error: pc.error };
  if (Array.isArray(ctx.extraStmts)) stmts.push(...ctx.extraStmts);

  if (stmts.length) await db.batch(stmts);
  return { ok: true, linked, assigned, removed: removes.filter((no) => !seen.has(no)), skipped };
}

/* ── 라우트 ────────────────────────────────────────────────────────────────── */

/** 관리자 + 기관 + DB 를 한 번에. 세 관문 중 하나라도 빠지면 남의 기관 DB 에 쓰게 된다. */
async function adminDb(c) {
  const u = await requireUser(c.env, c.req.raw);
  if (!u.ok) return { ok: false, status: u.status, error: u.error };
  if (u.mode !== MODE.ADMIN) {
    return { ok: false, status: 403, error: "수업·명단을 바꾸려면 관리자 권한이 필요합니다." };
  }
  const t = requireInst(u);
  if (!t.ok) return { ok: false, status: t.status, error: "개발자 모드는 기관 데이터를 수정할 수 없습니다." };
  const d = dbFor(c.env, t);
  if (!d.ok) return { ok: false, status: d.status, error: d.error };
  /* instId 를 함께 돌려준다 — 이름 봉투의 AAD 에 들어가는 값이다(namebox.js). */
  return { ok: true, db: d.db, email: u.email, instId: d.instId, slug: d.slug };
}

async function readJson(c) {
  try { return { ok: true, body: await c.req.json() }; }
  catch { return { ok: false, status: 400, error: "JSON 본문을 읽을 수 없습니다." }; }
}

export function registerCatalogRoutes(app) {
  app.put("/api/classes", async (c) => {
    const a = await adminDb(c);
    if (!a.ok) return c.json({ ok: false, error: a.error }, a.status);
    const b = await readJson(c);
    if (!b.ok) return c.json({ ok: false, error: b.error }, b.status);
    if (!Array.isArray(b.body?.classes) && !Array.isArray(b.body?.deletes)) {
      return c.json({ ok: false, error: "classes 또는 deletes 배열이 필요합니다." }, 400);
    }
    const r = await upsertClasses(a.db, b.body, { env: c.env, instId: a.instId, email: a.email });
    c.header("Cache-Control", "no-store");
    if (r.conflicts && r.conflicts.length) {
      return c.json({
        ok: false, conflict: true,
        error: `다른 사람이 먼저 고친 수업이 있어 저장하지 않았습니다(${r.conflicts.map((x) => x.name).join(", ")}).`,
        conflicts: r.conflicts,
      }, 409);
    }
    if (r.code === "CLASS_ENDING") return c.json({ ok: false, error: r.error, code: r.code, classIds: r.classIds }, 409);
    if (r.code === "CONTROL_DOWN") return c.json({ ok: false, error: r.error, code: r.code }, 503);
    return c.json({ ok: true, ...r });
  });

  app.put("/api/classes/:id/roster", async (c) => {
    const a = await adminDb(c);
    if (!a.ok) return c.json({ ok: false, error: a.error }, a.status);
    const b = await readJson(c);
    if (!b.ok) return c.json({ ok: false, error: b.error }, b.status);
    const r = await upsertRoster(a.db, c.req.param("id"), b.body, { env: c.env, instId: a.instId });
    if (!r.ok) return c.json({ ok: false, error: r.error, ...(r.code ? { code: r.code } : {}) }, r.status);
    c.header("Cache-Control", "no-store");
    return c.json(r);
  });

  /* ═══ 이름 봉투 이관 (2026-09-11) ══════════════════════════════════════════
     열쇠(NAME_KEK)가 워커 시크릿에만 있으므로 이관은 워커 안에서만 할 수 있다 —
     로컬 스크립트나 `wrangler d1 execute` 로는 불가능하다. 그래서 라우트로 낸다.

     ★ 관리자 전용이고 **기관 하나만** 다룬다(adminDb 가 요청의 기관 DB 를 고른다).
       기관이 늘면 기관마다 한 번씩 눌러야 한다 — 전 기관을 한 번에 훑는 경로는
       일부러 만들지 않았다(그 경로가 있으면 남의 기관 DB 를 여는 문이 된다).
     ★ 상태 조회는 이름을 복호하지 않는다. PM 이 눌러도 안전하다. */

  app.get("/api/admin/member-names/status", async (c) => {
    const a = await adminDb(c);
    if (!a.ok) return c.json({ ok: false, error: a.error }, a.status);
    c.header("Cache-Control", "no-store");
    return c.json(await nameSealStatus(c.env, a.db));
  });

  app.post("/api/admin/member-names/seal", async (c) => {
    const a = await adminDb(c);
    if (!a.ok) return c.json({ ok: false, error: a.error }, a.status);
    const r = await sealAllNames(c.env, a.db, a.instId);
    if (!r.ok) return c.json({ ok: false, error: r.error }, r.status || 500);
    console.log(`이름 봉투 이관(inst ${a.instId}): ${r.이번에봉투씌움}건 · 남은평문 ${r.남은평문}`);
    c.header("Cache-Control", "no-store");
    return c.json(r);
  });
}
