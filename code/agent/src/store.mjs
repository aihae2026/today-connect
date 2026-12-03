/* 로컬 폴더 읽기·쓰기. CSV 파싱·생성은 검증된 오픈소스(csv-parse / csv-stringify)에 맡긴다.
   따옴표 안의 쉼표·줄바꿈, BOM, 빈 줄 같은 경계는 직접 짜면 반드시 어딘가에서 틀린다. */
import fs from "node:fs/promises";
import path from "node:path";
import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";

/** 엑셀이 한글을 바로 읽게 하는 UTF-8 BOM. 이걸 빼면 담당자 화면에서 글자가 깨진다. */
const BOM = "﻿";

export const 경로 = (conf, ...p) => path.join(conf.폴더.경로, ...p);

export function 클라우드동기화폴더(폴더경로) {
  const 조각 = String(폴더경로 || "").replace(/\\/g, "/").split("/");
  for (const 한조각 of 조각) {
    const 원본 = 한조각.trim();
    const c = 원본.toLowerCase();
    if (c.startsWith("onedrive")) {
      /* "OneDrive - 연희노인복지관" → 업무용(기관 테넌트). "OneDrive" 하나면 개인 계정이다. */
      const m = 원본.match(/^OneDrive\s*-\s*(.+)$/i);
      return m ? { 이름: "OneDrive", 업무용: true, 기관: m[1].trim() } : { 이름: "OneDrive", 업무용: false };
    }
    if (c === "dropbox") return { 이름: "Dropbox", 업무용: null };
    if (c === "google drive" || c === "googledrive" || c === "내 드라이브") return { 이름: "Google 드라이브", 업무용: null };
    if (c === "icloud drive" || c === "iclouddrive") return { 이름: "iCloud Drive", 업무용: false };
    if (c.startsWith("naver mybox") || c === "네이버 mybox") return { 이름: "네이버 MYBOX", 업무용: null };
  }
  return null;
}

/* ★ 2026-10-30 (W14) — OneDrive·백신·검색 색인이 자료 폴더의 파일을 **잠깐** 잡고 있으면 Windows 는 EPERM·EBUSY·EACCES 를 낸다.
   그 짧은 잠금 때문에 동기화 한 바퀴가 통째로 실패하거나(쓰기), 보낸 문자의 기억(.동기화상태.json)을 잃지 않도록
   파일 작업을 물러섰다 다시 시도한다(local-first 의 renameWithRetry 와 같은 규칙). 기다림 합계 약 6.7초 —
   그보다 길게 잡혀 있으면(엑셀로 열어 둔 파일 등) 원래 오류를 그대로 던져 다음 동기화에서 다시 한다.
   그 밖의 오류(ENOENT·ENOSPC 등)는 기다려도 나아지지 않으므로 바로 던진다. */
export const 잠김오류 = new Set(["EPERM", "EBUSY", "EACCES"]);
export const 잠김기다림 = [200, 500, 1000, 2000, 3000];
export async function 잠김재시도(작업, 기다림 = 잠김기다림) {
  for (let i = 0; ; i++) {
    try { return await 작업(); }
    catch (e) {
      if (!잠김오류.has(e?.code) || i >= 기다림.length) throw e;
      await new Promise((r) => setTimeout(r, 기다림[i]));
    }
  }
}

async function 바꿔치기(tmp, file, 기다림 = 잠김기다림) {
  return 잠김재시도(() => fs.rename(tmp, file), 기다림);
}
export { 바꿔치기 };

const 줄끝 = {
  record_delimiter: "windows",
  quoted_match: /[\r\n]/,
};

export async function 읽기(file) {
  const raw = await fs.readFile(file, "utf8");
  return parse(raw, { columns: (h) => h.map((c) => c.replace(/^﻿/, "").trim()),
                      skip_empty_lines: true, trim: true, bom: true,
                      record_delimiter: ["\r\n", "\n"] });
}

export async function 쓰기(file, columns, rows) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const csv = stringify(rows, { header: true, columns, bom: false, ...줄끝 });
  /* ★ W14 — 바로 덮어쓰지 않고 임시 파일 + 바꿔치기(병합쓰기와 같은 규칙). 덮어쓰다 잠기거나 꺼지면 반쯤 쓴 파일이 남고,
     OneDrive 가 그 반쪽을 올려 버린다. .tmp 는 OneDrive 가 올리지 않는 확장자다. */
  const tmp = file + ".tmp";
  try {
    await fs.writeFile(tmp, BOM + csv, "utf8");
    await 바꿔치기(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

export async function 덧붙이기(file, columns, rows) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  let exists = true;
  try { await fs.access(file); } catch { exists = false; }
  const csv = stringify(rows, { header: !exists, columns, bom: false, ...줄끝 });
  /* 덧붙이기는 열기에서 잠김 오류가 나면 아무것도 쓰지 않은 것이라 다시 시도해도 줄이 겹치지 않는다(W14). */
  await 잠김재시도(() => fs.writeFile(file, (exists ? "" : BOM) + csv, { flag: "a", encoding: "utf8" }));
}

export async function 병합쓰기(file, columns, rows, 키만들기, 정렬, 옵션 = {}) {
  const { 삭제, 보존 } = 옵션;
  await fs.mkdir(path.dirname(file), { recursive: true });

  let 기존 = [];
  try {
    기존 = await 읽기(file);
  } catch (e) {
    if (e.code !== "ENOENT") {
      /* 읽지 못한 파일을 조용히 빈 것으로 치면 그동안 쌓인 출석부가 이 자리에서 사라진다.
         옆으로 치워 두고 새로 쓴다 — 담당자가 원본을 되찾을 수 있어야 한다. */
      const 대피 = `${file}.손상-${new Date().toISOString().replace(/[:.]/g, "")}`;
      await fs.rename(file, 대피).catch(() => {});
      console.warn(`[저장] ${path.basename(file)} 를 읽지 못해 ${path.basename(대피)} 로 옮기고 새로 씁니다: ${e.message}`);
    }
  }

  const 합 = new Map();
  for (const r of 기존) 합.set(키만들기(r), r);
  /* 삭제는 새 줄을 얹기 **전에** 적용한다 — 이번에 다시 내려온 줄이 삭제 대상에 들어 있다면
     그것은 살아 있는 줄이므로 아래에서 다시 들어와야 한다(지운 뒤 얹으면 그 순서가 보장된다). */
  if (삭제) for (const k of 삭제) 합.delete(k);
  for (const r of rows) 합.set(키만들기(r), r);

  let 전체 = [...합.values()];
  if (보존) 전체 = 전체.filter(보존);
  if (정렬) 전체.sort(정렬);

  /* 임시 파일에 쓰다 죽으면 .tmp 가 폴더에 남는다. 담당자 눈에는 정체불명의 파일이고
     다음 쓰기가 그것을 덮어쓰기는 하지만, 쓰기가 계속 실패하면 계속 남는다 — 실패한 자리에서 치운다. */
  const tmp = file + ".tmp";
  try {
    await fs.writeFile(tmp, BOM + stringify(전체, { header: true, columns, bom: false, ...줄끝 }), "utf8");
    await 바꿔치기(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return 전체;
}

export function 전화번호검사(raw) {
  let d = String(raw ?? "").replace(/[^0-9]/g, "");
  if (!d) return { 번호: "", 오류: null };
  if (/^82(1[016789]|2|[3-6]\d|70|50\d)\d{7,8}$/.test(d)) d = "0" + d.slice(2);   /* +82 표기 */

  const 정상 = /^01[016789]\d{7,8}$/.test(d)       /* 휴대전화 */
          || /^02\d{7,8}$/.test(d)                /* 서울 */
          || /^0[3-6]\d\d{7,8}$/.test(d)          /* 지역 유선 */
          || /^070\d{8}$/.test(d)                 /* 인터넷전화 */
          || /^050\d\d{8}$/.test(d);              /* 안심번호 */
  if (정상) return { 번호: d, 오류: null };

  let 사유;
  if (/^1\d{8,9}$/.test(d))          사유 = "앞자리 0 이 빠진 듯(엑셀이 숫자로 저장하며 지운 것으로 보임)";
  else if (d.length <= 9)             사유 = `자리수 부족(${d.length}자리) — 앞자리 0 이 빠졌거나 번호가 잘렸을 수 있음`;
  else if (d.length > 12)             사유 = `자리수 초과(${d.length}자리) — 두 번호가 붙었거나 다른 값이 섞인 듯`;
  else                                사유 = "한국 전화번호 형식이 아님";
  return { 번호: "", 오류: `${d} — ${사유}` };
}

/** 회원번호를 '앞자리 0 을 뗀 숫자' 로 정규화한다. 숫자만으로 된 번호에만 쓴다(M100001 같은 접두어형은 null). */
const 숫자키 = (no) => (/^\d+$/.test(no) ? no.replace(/^0+(?=\d)/, "") : null);

export class 명부맵 extends Map {
  /* 빈 채로 만들고 set() 으로 채운다 — 생성자에 목록을 넘기면 아래 비공개 칸이 만들어지기 전에 set 이 불린다. */
  /** 정규화 값 → 명부의 실제 회원번호. 두 명 이상이 겹치면 null(중복). */
  #정규화 = new Map();
  /** 이번 명부에서 걸러 낸 전화번호 오류 [{회원번호, 이름, 오류}] — 화면·상태가 보여 준다. */
  번호오류 = [];

  set(no, v) {
    super.set(no, v);
    const k = 숫자키(no);
    if (k !== null) this.#정규화.set(k, this.#정규화.has(k) && this.#정규화.get(k) !== no ? null : no);
    return this;
  }

  /** 어떻게 맞았는지까지 돌려준다 — sync.mjs 가 '명부 번호 형식 보정 N건' 을 세는 데 쓴다.
   * @returns {{ 항목?: object, 명부번호?: string, 보정: boolean, 중복: boolean }} */
  찾기(no) {
    no = String(no ?? "");
    if (super.has(no)) return { 항목: super.get(no), 명부번호: no, 보정: false, 중복: false };
    const k = 숫자키(no);
    if (k === null || !this.#정규화.has(k)) return { 보정: false, 중복: false };
    const 실제 = this.#정규화.get(k);
    if (실제 === null) return { 보정: false, 중복: true };
    return { 항목: super.get(실제), 명부번호: 실제, 보정: true, 중복: false };
  }
  get(no) { return this.찾기(no).항목; }
  has(no) { return this.찾기(no).항목 !== undefined; }
}

export function 명부파일(conf) {
  const 적은값 = String(conf.폴더?.회원명부 || "회원명부.csv").trim();
  const 이름 = path.basename(적은값.replace(/\\/g, "/")) || "회원명부.csv";
  if (이름 !== 적은값) {
    console.warn(`회원명부는 동기화 폴더 안에서만 찾습니다 — 설정의 "${적은값}" 에서 파일 이름 "${이름}" 만 씁니다.`);
  }
  return 경로(conf, 이름);
}

export async function 회원명부(conf) {
  const file = 명부파일(conf);
  let rows;
  try { rows = await 읽기(file); }
  catch (e) {
    if (e.code === "ENOENT") throw new Error(
      `회원명부를 찾지 못했습니다: ${file}\n` +
      `(동기화 폴더 ${conf.폴더.경로} 안에 이 이름으로 두십시오 — 연락처와 동기화 결과는 같은 폴더에 있어야 문자가 나갑니다. README 2장의 양식대로 만들어 주십시오.)`);
    throw e;
  }
  const map = new 명부맵();
  for (const r of rows) {
    const no = r["회원번호"];
    if (!no) continue;
    const 전화 = 전화번호검사(r["전화번호"]);
    if (전화.오류) map.번호오류.push({ 회원번호: no, 이름: r["이름"] || "", 오류: 전화.오류 });
    map.set(no, {
      회원번호: no,
      이름: r["이름"] || "",
      전화번호: 전화.번호,
      번호오류: 전화.오류,
      수신거부: /^(y|Y|예|거부|1|true)$/.test(r["수신거부"] || ""),
    });
  }
  return map;
}
