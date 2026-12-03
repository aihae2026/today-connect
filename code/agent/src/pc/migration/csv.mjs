// 옛 agent(CSV) 자료 폴더 → PC 원본(설계 §4-2). 원본 파일은 읽기만 한다(해시로 불변 확인).
//   회원명부.csv   → members.phone/opt_out (이름이 서버와 다르면 대조 목록, Q9)
//   출결_실명.csv  → 서버와 겹치면 서버값 유지, CSV 에만 있는 줄은 이관 검토 목록
//   개입기록.csv   → interventions (개입ID 로 병합, 서버 값 우선)
//   연락메모.csv   → memos (줄 해시로 중복 방지)
//   .동기화상태.json → sms_log(보낸것·처음본시각), pending_deletes(삭제대기), meta.legacy_cursor
// 쓰기는 한 operation(id = 'csv-import|파일 해시') 안에서 전부 또는 전무. 같은 파일로 다시 돌리면 건너뛴다.
// 명부 판정(앞자리 0 정규화·중복·전화 형식·수신거부)은 옛 agent 의 store.mjs 함수를 그대로 쓴다 — 같은 잣대.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { stringify } from 'csv-stringify/sync';
import { 읽기, 회원명부 } from '../../store.mjs';
import { NAME_BROKEN } from './contract.mjs';

export const CSV_FILES = ['회원명부.csv', '출결_실명.csv', '개입기록.csv', '연락메모.csv', '.동기화상태.json'];
export const REVIEW_FILES = { attendance: '이관검토_출결.csv', members: '이관검토_회원명부.csv', interventions: '이관검토_개입.csv', summary: '이관검토.json' };
const BOM = '﻿';
const noop = () => {};
const sha = buf => createHash('sha256').update(buf).digest('hex');
const 숫자키 = no => (/^\d+$/.test(no) ? no.replace(/^0+(?=\d)/, '') : null);
const yes = v => /^(y|Y|예|1|true|적용)$/.test(String(v ?? '').trim());
const placeholderName = s => !s || /^\((명부에 없음|명부 번호 중복|이름 확인 필요)\)$/.test(String(s).trim());

/** 폴더 안 대상 파일의 SHA-256(없는 파일은 null). 이관 전후 비교로 "원본 불변" 을 확인한다. */
export async function fingerprintFolder(folder) {
  const out = {};
  for (const f of CSV_FILES) {
    try { out[f] = sha(await fs.readFile(path.join(folder, f))); } catch (e) { if (e.code !== 'ENOENT') throw e; out[f] = null; }
  }
  return out;
}
async function readCsvIfExists(file) { try { return await 읽기(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
async function readJsonIfExists(file) { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }

/** 원본 DB 의 회원·수업을 옛 agent 와 같은 방식으로 찾는 해결기. */
export function createResolver(store) {
  const members = store.listMembers();
  const byNorm = new Map();
  for (const m of members) { const k = 숫자키(m.member_no); if (k !== null) byNorm.set(k, byNorm.has(k) && byNorm.get(k) !== m.member_no ? null : m.member_no); }
  const classes = store.listClasses({ includeEnded: true });
  const byName = new Map();
  for (const c of classes) byName.set(c.name, byName.has(c.name) ? null : c.id);
  return {
    /** @returns {{memberNo?:string, 보정:boolean, 중복:boolean}} */
    member(no) {
      no = String(no ?? '').trim();
      if (!no) return { 보정: false, 중복: false };
      if (store.getMember(no)) return { memberNo: no, 보정: false, 중복: false };
      const k = 숫자키(no);
      if (k === null || !byNorm.has(k)) return { 보정: false, 중복: false };
      const real = byNorm.get(k);
      return real === null ? { 보정: false, 중복: true } : { memberNo: real, 보정: true, 중복: false };
    },
    /** 수업ID 가 있으면 그것(존재 여부와 무관하게 신뢰 — H1), 없으면 수업명이 유일할 때만. */
    classId(id, name) {
      id = String(id ?? '').trim();
      if (id) return { classId: id, known: !!store.getClass(id), byName: false };
      const n = String(name ?? '').trim();
      if (!n || !byName.has(n)) return { classId: null, known: false, byName: false, ambiguous: byName.get(n) === null };
      const found = byName.get(n);
      return found === null ? { classId: null, known: false, byName: true, ambiguous: true } : { classId: found, known: true, byName: true };
    },
  };
}

/**
 * 옛 CSV 폴더를 읽어 (1) 검토 목록을 계산하고 (2) 서버와 어긋나지 않는 것만 원본에 적용한다.
 * @returns {{counts, review:{attendance:[], members:[], interventions:[]}, fingerprints, replayed}}
 */
export async function importLegacyCsv(store, folder, { log = noop, now = () => new Date().toISOString() } = {}) {
  folder = path.resolve(folder);
  const fingerprints = await fingerprintFolder(folder);
  if (Object.values(fingerprints).every(v => v === null)) throw new Error(`옛 자료 폴더에 이관할 파일이 없습니다: ${folder}`);
  const importHash = sha(JSON.stringify(fingerprints)).slice(0, 16);
  const resolve = createResolver(store);
  const counts = { 명부: {}, 출결: {}, 개입: {}, 메모: {}, 상태: {} };
  const review = { attendance: [], members: [], interventions: [] };
  const writes = []; // 적용할 쓰기(닫힘 함수) — 검토 계산(읽기)과 분리해 한 트랜잭션에서 실행

  // ── 회원명부.csv ─────────────────────────────────────────────────────────
  let 명부 = null;
  try { 명부 = await 회원명부({ 폴더: { 경로: folder, 회원명부: '회원명부.csv' } }); } catch (e) { if (!/찾지 못했습니다/.test(e.message)) throw e; }
  if (명부) {
    const c = counts.명부; c.읽음 = 명부.size; c.번호오류 = 명부.번호오류.length; c.수신거부 = 0; c.전화반영 = 0; c.이름불일치 = 0; c.서버에없음 = 0; c.번호보정 = 0; c.번호중복 = 0; c.이름깨짐후보 = 0;
    for (const [no, m] of 명부) {
      if (m.수신거부) c.수신거부++;
      const f = resolve.member(no);
      if (f.보정) c.번호보정++;
      if (f.중복) { c.번호중복++; review.members.push({ 회원번호: '', 명부회원번호: no, 서버이름: '', 명부이름: m.이름, 명부전화번호: m.전화번호, 수신거부: m.수신거부 ? 'Y' : '', 사유: '회원번호 중복(앞자리 0 을 떼면 서버에 둘 이상)', 적용: '' }); continue; }
      if (!f.memberNo) { c.서버에없음++; review.members.push({ 회원번호: '', 명부회원번호: no, 서버이름: '', 명부이름: m.이름, 명부전화번호: m.전화번호, 수신거부: m.수신거부 ? 'Y' : '', 사유: '서버에 없음', 적용: '' }); continue; }
      const sm = store.getMember(f.memberNo);
      const same = String(sm.name).trim() === String(m.이름).trim();
      if (sm.name_broken) { c.이름깨짐후보++; review.members.push({ 회원번호: f.memberNo, 명부회원번호: no, 서버이름: sm.name, 명부이름: m.이름, 명부전화번호: m.전화번호, 수신거부: m.수신거부 ? 'Y' : '', 사유: '서버 이름 복호 실패 — 명부 이름 후보', 적용: '' }); }
      else if (!same) { c.이름불일치++; review.members.push({ 회원번호: f.memberNo, 명부회원번호: no, 서버이름: sm.name, 명부이름: m.이름, 명부전화번호: m.전화번호, 수신거부: m.수신거부 ? 'Y' : '', 사유: '이름 불일치(서버 ≠ 명부)', 적용: '' }); continue; }
      // 이름이 같거나(또는 서버 이름이 깨졌으면) 전화·수신거부는 명부가 유일한 원본 — 반영
      c.전화반영++;
      writes.push(st => st.upsertMember({ memberNo: f.memberNo, phone: m.전화번호 || null, optOut: m.수신거부 }, { source: 'bootstrap' }));
    }
  }
  // ── 출결_실명.csv (대조·검토만, 서버 우선) ──────────────────────────────────
  const att = await readCsvIfExists(path.join(folder, '출결_실명.csv'));
  if (att) {
    const c = counts.출결; c.읽음 = att.length; c.서버와겹침 = 0; c.상태다름 = 0; c.검토 = 0; c.수업불명 = 0; c.회원미상 = 0;
    for (const r of att) {
      const cl = resolve.classId(r.수업ID, r.수업명), mem = resolve.member(r.회원번호);
      let 사유 = null;
      if (!cl.classId) { 사유 = cl.ambiguous ? '수업명이 둘 이상(수업ID 없음)' : '수업ID 없음·수업명 미발견'; c.수업불명++; }
      else if (!mem.memberNo) { 사유 = mem.중복 ? '회원번호 중복' : '회원번호 미상(서버에 없음)'; c.회원미상++; }
      else {
        const a = store.getAttendance(cl.classId, mem.memberNo, String(r.날짜 || '').trim());
        if (a) { c.서버와겹침++; if ((a.status ?? '') !== String(r.상태 ?? '').trim()) c.상태다름++; continue; }
        사유 = cl.known ? '서버에 없음(지난 학기·삭제된 줄 등)' : '서버에 없음(수업도 서버에 없음 — 지난 수업)';
      }
      c.검토++;
      review.attendance.push({ 날짜: r.날짜, 회차: r.회차, 수업명: r.수업명, 수업ID: cl.classId || '', 회원번호: mem.memberNo || r.회원번호, 이름: r.이름, 상태: r.상태, 결석계: r.결석계 || '', 사유, 적용: '' });
    }
  }
  // ── 개입기록.csv ────────────────────────────────────────────────────────────
  const iv = await readCsvIfExists(path.join(folder, '개입기록.csv'));
  if (iv) {
    const c = counts.개입; c.읽음 = iv.length; c.서버와겹침 = 0; c.추가 = 0; c.삭제표시 = 0; c.검토 = 0;
    const seen = new Set();
    for (const r of iv) {
      const id = String(r.개입ID || '').trim(), cl = resolve.classId(r.수업ID, r.수업명), mem = resolve.member(r.회원번호);
      if (!id || seen.has(id) || !cl.classId || !mem.memberNo || !/^\d{4}-\d\d-\d\d$/.test(String(r.결석일 || '')) || !String(r.조치 || '').trim()) {
        c.검토++; review.interventions.push({ 개입ID: id, 결석일: r.결석일, 수업명: r.수업명, 수업ID: cl.classId || '', 회원번호: mem.memberNo || r.회원번호, 이름: r.이름, 조치: r.조치, 기록시각: r.기록시각, 삭제: r.삭제 || '', 사유: !id ? '개입ID 없음' : seen.has(id) ? '개입ID 중복 줄' : !cl.classId ? '수업 불명' : !mem.memberNo ? '회원번호 미상' : '날짜·조치 형식', 적용: '' });
        continue;
      }
      seen.add(id);
      if (store.getIntervention(id)) c.서버와겹침++; else c.추가++;
      const del = String(r.삭제 || '').trim() === 'Y';
      if (del) c.삭제표시++;
      const row = { id, classId: cl.classId, memberNo: mem.memberNo, sessionDate: String(r.결석일).trim(), action: String(r.조치).trim(), reasons: [], recordedBy: '(옛 CSV)', recordedAt: r.기록시각 || null };
      writes.push(st => { st.recordIntervention(row, { source: 'csv' }); if (del && !st.getIntervention(id).deleted_at) st.deleteIntervention(id, { deletedAt: r.수정시각 || now(), deletedBy: '(옛 CSV)' }); });
    }
  }
  // ── 연락메모.csv ───────────────────────────────────────────────────────────
  const memos = await readCsvIfExists(path.join(folder, '연락메모.csv'));
  if (memos) {
    const c = counts.메모; c.읽음 = memos.length; c.추가 = 0; c.중복 = 0;
    const seenMemo = new Set();
    for (const r of memos) {
      const text = String(r.메모 || '').trim(); if (!text) continue;
      const key = `csv-memo|${sha(JSON.stringify([r.적은시각, r.결석일, r.수업명, r.회원번호, text, r.적은사람])).slice(0, 32)}`;
      if (seenMemo.has(key) || store.hasOperation(key)) { c.중복++; continue; }
      seenMemo.add(key); c.추가++;
      const cl = resolve.classId('', r.수업명), mem = resolve.member(r.회원번호);
      const sd = /^\d{4}-\d\d-\d\d$/.test(String(r.결석일 || '')) ? String(r.결석일) : null;
      writes.push(st => st.operation(key, { device: 'csv', actor: 'csv', op: 'memo.import', key: mem.memberNo || null, request: { key } }, s => s.addMemo({ memo: text, sessionDate: sd, classId: cl.classId, memberNo: mem.memberNo || String(r.회원번호 || '') || null, writtenBy: r.적은사람 || null, writtenAt: r.적은시각 || now() })));
    }
  }
  // ── .동기화상태.json ───────────────────────────────────────────────────────
  const st0 = await readJsonIfExists(path.join(folder, '.동기화상태.json'));
  if (st0) {
    const c = counts.상태; c.보낸것 = 0; c.모의보낸것 = 0; c.처음본시각 = 0; c.삭제대기 = 0;
    // 처음본시각을 먼저 — smsLogSent 는 새 행의 first_seen_at 을 발송 시각으로 채우므로 순서가 바뀌면 "처음 본 시각" 을 잃는다.
    for (const [k, v] of Object.entries(st0.처음본시각 || {})) { c.처음본시각++; writes.push(s => s.smsLogSeen(k, { firstSeenAt: v, kind: 'absence' })); }
    for (const [k, v] of Object.entries(st0.보낸것 || {})) { c.보낸것++; writes.push(s => s.smsLogSent(k, { sentAt: typeof v === 'string' ? v : v?.시각 || now(), kind: 'absence' })); }
    for (const [k, v] of Object.entries(st0.모의보낸것 || {})) { c.모의보낸것++; writes.push(s => s.smsLogSent(`모의|${k}`, { sentAt: typeof v === 'string' ? v : v?.시각 || now(), kind: '모의' })); }
    for (const [k, v] of Object.entries(st0.삭제대기 || {})) {
      const id = String(v?.수업ID || '').trim(), no = String(v?.회원번호 || '').trim(), d = String(v?.날짜 || '').trim();
      if (!id || !no || !d) continue;
      c.삭제대기++;
      writes.push(s => s.notePendingDelete({ key: `${id}|${resolve.member(no).memberNo || no}|${d}`, kind: 'attendance.clear', seenAt: v.등록 || now() }));
    }
    writes.push(s => s.setMeta('legacy_cursor', JSON.stringify({ 커서: st0.커서 ?? null, 개입커서: st0.개입커서 ?? null, 마지막동기화: st0.마지막동기화 ?? null, 삭제대기미룸: st0.삭제대기미룸 ?? null, 가져온시각: now() })));
  }
  // ── 적용(한 트랜잭션, 멱등) ─────────────────────────────────────────────
  const op = store.operation(`csv-import|${importHash}`, { device: 'csv', actor: 'csv', op: 'csv.import', key: folder, request: { fingerprints } }, s => { for (const w of writes) w(s); return { writes: writes.length }; });
  const after = await fingerprintFolder(folder);
  if (JSON.stringify(after) !== JSON.stringify(fingerprints)) throw new Error('이관 중 원본 파일이 바뀌었습니다(다른 프로그램이 쓰는 중?). 옛 agent 를 끄고 다시 실행해 주세요.');
  log(`[이행] 옛 CSV ${op.replayed ? '(같은 파일로 이미 적용됨, 건너뜀)' : `적용 ${writes.length}건`} · 검토 목록: 출결 ${review.attendance.length} · 명부 ${review.members.length} · 개입 ${review.interventions.length}`);
  return { counts, review, fingerprints, replayed: op.replayed, writes: writes.length };
}

/** 검토 목록을 폴더에 CSV(UTF-8 BOM, 엑셀용)+JSON 으로 쓴다. 담당자가 `적용` 칸에 Y 를 적어 applyReview 로 넘긴다. */
export async function writeReviewFiles(outDir, review, summary = {}) {
  await fs.mkdir(outDir, { recursive: true });
  const written = [];
  const cols = { attendance: ['날짜', '회차', '수업명', '수업ID', '회원번호', '이름', '상태', '결석계', '사유', '적용'], members: ['회원번호', '명부회원번호', '서버이름', '명부이름', '명부전화번호', '수신거부', '사유', '적용'], interventions: ['개입ID', '결석일', '수업명', '수업ID', '회원번호', '이름', '조치', '기록시각', '삭제', '사유', '적용'] };
  for (const kind of ['attendance', 'members', 'interventions']) {
    const rows = review[kind] || [];
    const file = path.join(outDir, REVIEW_FILES[kind]);
    await fs.writeFile(file, BOM + stringify(rows, { header: true, columns: cols[kind], record_delimiter: 'windows' }), 'utf8');
    written.push({ kind, file, rows: rows.length });
  }
  await fs.writeFile(path.join(outDir, REVIEW_FILES.summary), JSON.stringify({ ...summary, at: new Date().toISOString(), rows: { attendance: review.attendance.length, members: review.members.length, interventions: review.interventions.length } }, null, 2), 'utf8');
  return written;
}

/** 담당자가 `적용=Y` 로 고른 검토 줄만 원본에 넣는다. 줄마다 operation(줄 해시) 로 멱등. */
export async function applyReview(store, outDir, { log = noop, now = () => new Date().toISOString() } = {}) {
  const result = { attendance: { 적용: 0, 건너뜀: 0, 이미적용: 0 }, members: { 적용: 0, 건너뜀: 0, 이미적용: 0 }, interventions: { 적용: 0, 건너뜀: 0, 이미적용: 0 } };
  const ensureClass = (st, id, name) => { if (!id) return false; if (!st.getClass(id)) { st.upsertClass({ id, name: name || id }, { source: 'bootstrap' }); st.endClass(id, { endedBy: '(옛 CSV 이관)', source: 'bootstrap' }); } return true; };
  const ensureMember = (st, no, name) => { if (!no) return false; if (!st.getMember(no)) st.upsertMember({ memberNo: no, name: placeholderName(name) ? NAME_BROKEN : String(name).trim(), nameBroken: placeholderName(name) }, { source: 'bootstrap' }); return true; };
  const run = (kind, r, fn) => {
    if (!yes(r.적용)) { result[kind].건너뜀++; return; }
    const id = `review-apply|${kind}|${sha(JSON.stringify(r)).slice(0, 32)}`;
    const out = store.operation(id, { device: 'csv', actor: 'review', op: `review.${kind}`, key: null, request: { id } }, fn);
    if (out.replayed) result[kind].이미적용++; else if (out.result === false) result[kind].건너뜀++; else result[kind].적용++;
  };
  const rows = {};
  for (const kind of ['attendance', 'members', 'interventions']) rows[kind] = (await readCsvIfExists(path.join(outDir, REVIEW_FILES[kind]))) || [];
  for (const r of rows.members) run('members', r, st => {
    const no = String(r.회원번호 || r.명부회원번호 || '').trim(); if (!no || placeholderName(r.명부이름)) return false;
    st.upsertMember({ memberNo: no, name: String(r.명부이름).trim(), nameBroken: false, phone: r.명부전화번호 || null, optOut: yes(r.수신거부) }, { source: 'bootstrap' });
  });
  for (const r of rows.attendance) run('attendance', r, st => {
    const id = String(r.수업ID || '').trim(), no = String(r.회원번호 || '').trim(), d = String(r.날짜 || '').trim();
    if (!/^\d{4}-\d\d-\d\d$/.test(d) || !ensureClass(st, id, r.수업명) || !ensureMember(st, no, r.이름)) return false;
    st.setAttendance({ classId: id, memberNo: no, sessionDate: d, roundNo: r.회차 === '' ? null : r.회차, status: String(r.상태 || '').trim() || null, recordedBy: '(옛 CSV 이관)', recordedAt: now() }, { source: 'bootstrap' });
    if (String(r.결석계 || '').trim()) st.upsertAbsenceNotice({ classId: id, memberNo: no, sessionDate: d, method: String(r.결석계).trim() });
  });
  for (const r of rows.interventions) run('interventions', r, st => {
    const id = String(r.개입ID || '').trim(), cid = String(r.수업ID || '').trim(), no = String(r.회원번호 || '').trim(), d = String(r.결석일 || '').trim();
    if (!id || !/^\d{4}-\d\d-\d\d$/.test(d) || !String(r.조치 || '').trim() || !ensureClass(st, cid, r.수업명) || !ensureMember(st, no, r.이름)) return false;
    st.recordIntervention({ id, classId: cid, memberNo: no, sessionDate: d, action: String(r.조치).trim(), reasons: [], recordedBy: '(옛 CSV)', recordedAt: r.기록시각 || null }, { source: 'csv' });
    if (String(r.삭제 || '').trim() === 'Y' && !st.getIntervention(id).deleted_at) st.deleteIntervention(id, { deletedAt: now(), deletedBy: '(옛 CSV)' });
  });
  log(`[이행] 검토 반영 — 출결 ${result.attendance.적용} · 명부 ${result.members.적용} · 개입 ${result.interventions.적용} (이미 반영 ${result.attendance.이미적용 + result.members.이미적용 + result.interventions.이미적용})`);
  return result;
}
