// PC 원본 모드 설정 (pc-ui, 설계안 §4·§8-1).
//   ★ 초기 이행 CLI(scripts/migrate-to-pc-original.mjs --config <파일>)와 **같은 파일·같은 키**를 쓴다:
//     institution · db · server · syncKey · pcInstallId · backupDirectory · backupKey(loadOrCreateBackupKey 가 채움)
//   (institution 이 없으면 webOrigin 의 기관코드를 쓴다. syncKey 가 파일에 없으면 환경변수 TC_SYNC_KEY — 이행 CLI 와 같은 이름.)
//   pc-ui 가 더 읽는 키: mode('pc') · excelDirectory · webOrigin(기관 웹 주소, 브릿지 Origin 정확 일치·slug) · bridgeToken · port · institutionName
//   옛 config.json(동기화 프로그램)과 한 파일을 쓰는 기관을 위해 기관.주소 → webOrigin, 연결.토큰 → bridgeToken, 기관.이름 → institutionName,
//   기관.동기화키 → syncKey, 기관.서버 → server, 화면.포트 → port 로 물러난다(§4-2 "키·브릿지 토큰 재사용").
//   값은 로그·응답에 싣지 않는다(syncKey·backupKey·bridgeToken).
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { saveJson } from '../store/index.mjs';
import { 기관주소 } from '../../workspace.mjs';

export const DEFAULT_PORT = 8788;
export const SYNC_KEY_RE = /^tcsync_[\x21-\x7e]+$/;
export const INSTITUTION_RE = /^[a-z0-9-]{1,40}$/;

/** 파일의 원문 JSON(BOM 허용). 없으면 {}. */
export async function readConfigFile(file) {
  try { return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^﻿/, '')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw new Error(`설정 파일을 읽지 못했습니다: ${e instanceof SyntaxError ? 'JSON 형식이 틀립니다(쉼표·따옴표·괄호를 확인하십시오)' : (e.code || '읽기 실패')}`); } // 원문(키 포함)을 문구에 싣지 않는다
}

/** 설정 파일이 PC 원본 모드인가(index.mjs 가 분기할 때). */
export function isPcMode(raw) { return raw?.mode === 'pc'; }

/** 결정적 설치 ID(이행 CLI 와 같은 식) — 드라이런·이행·실행이 같은 값을 쓴다. */
export function derivePcInstallId(institution, dbFile) {
  return `pc-${createHash('sha256').update(`${os.hostname()}|${institution}|${dbFile}`).digest('hex').slice(0, 32)}`;
}

/**
 * 원문 → 정규화된 PC 설정. 빠진 값은 옛 키에서 물러나고, 없으면 missing 에 적는다(화면이 "설정이 더 필요합니다" 로 보여 준다).
 * 반환 { institution, institutionName, db, server, syncKey, pcInstallId, backupDirectory, backupKey, excelDirectory, webOrigin, bridgeToken, port, missing[], problems[] }
 */
export function normalizePcConfig(raw = {}, { file = '', env = process.env } = {}) {
  const legacy = raw || {};
  const s = v => (v == null ? '' : String(v)).trim();
  const abs = v => (s(v) ? path.resolve(s(v)) : '');
  const out = {
    mode: 'pc',
    institution: s(legacy.institution).toLowerCase(),
    institutionName: s(legacy.institutionName) || s(legacy.기관?.이름) || '',
    db: abs(legacy.db),
    server: s(legacy.server) || s(legacy.기관?.서버) || '',
    syncKey: s(legacy.syncKey) || s(legacy.기관?.동기화키) || s(env.TC_SYNC_KEY) || '',
    syncKeyFrom: s(legacy.syncKey) ? 'syncKey' : s(legacy.기관?.동기화키) ? '기관.동기화키' : s(env.TC_SYNC_KEY) ? 'env' : '',
    pcInstallId: s(legacy.pcInstallId),
    backupDirectory: abs(legacy.backupDirectory),
    backupKey: s(legacy.backupKey),
    excelDirectory: abs(legacy.excelDirectory) || abs(legacy.폴더?.경로),
    webOrigin: s(legacy.webOrigin) || s(legacy.기관?.주소) || '',
    bridgeToken: s(legacy.bridgeToken) || s(legacy.연결?.토큰) || '',
    port: Number.isInteger(legacy.port) ? legacy.port : (Number.isInteger(legacy.화면?.포트) ? legacy.화면.포트 : DEFAULT_PORT),
    file,
    missing: [], problems: [],
  };
  if (!out.institution && out.webOrigin) { try { out.institution = 기관주소(out.webOrigin).slug; } catch { /* 아래에서 problems 로 */ } }
  if (!out.institution) out.missing.push('institution');
  else if (!INSTITUTION_RE.test(out.institution)) out.problems.push('institution 은 영문 소문자·숫자·하이픈 기관 코드여야 합니다.');
  if (!out.db) out.missing.push('db');
  if (!out.server) out.missing.push('server');
  if (!out.syncKey) out.missing.push('syncKey');
  else if (!SYNC_KEY_RE.test(out.syncKey)) out.problems.push('syncKey 는 관리 화면에서 발급한 tcsync_ 로 시작하는 값이어야 합니다.');
  if (!out.backupDirectory) out.missing.push('backupDirectory');
  if (!out.excelDirectory) out.missing.push('excelDirectory');
  if (!out.webOrigin) out.missing.push('webOrigin');
  else {
    try { const a = 기관주소(out.webOrigin); out.webSlug = a.slug; out.webOriginOnly = a.origin; if (out.institution && a.slug !== out.institution) out.problems.push(`webOrigin 의 기관코드(${a.slug})와 institution(${out.institution})이 다릅니다.`); }
    catch (e) { out.problems.push(`webOrigin: ${e.message}`); }
  }
  if (out.db && out.backupDirectory && path.dirname(out.db) === out.backupDirectory) out.problems.push('backupDirectory 는 원본 DB 와 다른 폴더여야 합니다.');
  if (out.db && out.excelDirectory && path.dirname(out.db) === out.excelDirectory) out.problems.push('excelDirectory 는 원본 DB 폴더와 달라야 합니다(엑셀이 DB 를 건드리지 않게).');
  if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) out.problems.push('port 를 확인해 주세요.');
  return out;
}

/**
 * 파일을 읽어 정규화하고, 비어 있던 pcInstallId·bridgeToken 을 만들어 **같은 파일에 저장**한다(다른 키는 그대로 둔다).
 * backupKey 는 여기서 만들지 않는다 — loadOrCreateBackupKey(파일) 이 한다(이행 CLI 와 같은 함수).
 */
export async function loadPcConfig(file, { save = true, env = process.env } = {}) {
  const raw = await readConfigFile(file);
  const conf = normalizePcConfig(raw, { file, env });
  const patch = {};
  if (!conf.pcInstallId && conf.institution && conf.db) { conf.pcInstallId = derivePcInstallId(conf.institution, conf.db); patch.pcInstallId = conf.pcInstallId; }
  if (!conf.bridgeToken) { conf.bridgeToken = randomBytes(32).toString('base64url'); patch.bridgeToken = conf.bridgeToken; }
  /* BOM 이 붙은 파일(메모장 저장)은 BOM 없이 다시 쓴다(loadOrCreateBackupKey·이행 CLI 도 이제 BOM 을 걷지만, 다른 도구를 위해 정리). */
  const hadBom = await fs.readFile(file).then(b => b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf, () => false);
  if (save && (Object.keys(patch).length || hadBom)) await saveJson(file, { ...raw, ...patch });
  return conf;
}

/** 브릿지 가드(bridge.mjs)가 보는 옛 conf 모양으로 바꾼다 — 가드 코드는 한 벌만 둔다. */
export function bridgeConfOf(conf) {
  return { 기관: { 주소: conf.webOrigin, 동기화키: conf.syncKey, 이름: conf.institutionName }, 폴더: { 경로: conf.excelDirectory }, 연결: { slug: conf.webSlug || conf.institution, 토큰: conf.bridgeToken }, 화면: { 포트: conf.port } };
}
