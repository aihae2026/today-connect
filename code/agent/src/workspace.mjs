import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { 설정파일 } from "./paths.mjs";

/* 기관 서버(API) 주소에는 기본값이 없다 — 공개 배포본이 특정 운영 서버에 붙지 않게(각 기관이 자기 서버 주소를 넣는다).
   이미 설치된 PC 는 config.json 에 저장된 기관.서버 값을 그대로 쓴다(이전 판이 기본값을 파일에 적어 두었다). */
export const 편집파일 = new Set(["현재출석.xlsx", "수업.csv", "참여자.csv", "출결.csv", "읽어주세요.txt"]);
const 표식 = ".오늘의연결-기관.json";

export function 준비됨(conf) {
  return /^tcsync_[\x21-\x7e]+$/.test(conf.기관?.동기화키 || "") && !!conf.폴더?.경로;
}

export async function 설정저장(conf, file = 설정파일) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + crypto.randomUUID() + ".tmp";
  try {
    await fs.writeFile(tmp, JSON.stringify(conf, null, 2), { mode: 0o600 });
    await fs.rename(tmp, file);
  } finally { await fs.rm(tmp, { force: true }); }
}

export async function 설정불러오기(file = 설정파일) {
  let conf = {};
  try { conf = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "")); }
  catch (e) { if (e.code !== "ENOENT") throw new Error("설정 파일을 읽지 못했습니다. 기존 파일을 확인해 주세요."); }
  conf.기관 ??= {};
  conf.기관.서버 = String(conf.기관.서버 || "").trim();
  conf.기관.동기화키 = String(conf.기관.동기화키 || "").trim();
  conf.폴더 ??= {};
  conf.폴더.경로 ||= path.join(os.homedir(), "오늘의연결", "자료");
  conf.폴더.회원명부 ||= "회원명부.csv";
  conf.문자 ??= { 사용: false, 모의발송: true };
  conf.연결 ??= {};
  conf.연결.토큰 ||= crypto.randomBytes(32).toString("base64url");
  await 설정저장(conf, file);
  return conf;
}

export function 기관주소(value) {
  const u = new URL(value);
  if (u.protocol !== "https:" || u.username || u.password) throw new Error("기관의 https 주소를 입력해 주세요.");
  const slug = decodeURIComponent(u.pathname.split("/").filter(Boolean)[0] || "").toLowerCase();
  if (!slug || /[/?#\\]/.test(slug)) throw new Error("기관코드까지 포함한 주소를 입력해 주세요.");
  return { origin: u.origin, slug, url: u.origin + "/" + encodeURIComponent(slug) };
}

/** 기관 서버(API) 주소. https 의 origin 만 저장한다. 비어 있으면 입력을 요구한다. */
export function 서버주소(value) {
  if (!value) throw new Error("기관 서버(API) 주소를 입력해 주세요. 기관 운영 담당자에게 받은 https:// 주소입니다.");
  let u;
  try { u = new URL(value); } catch { throw new Error("기관 서버(API) 주소를 https:// 로 시작하는 전체 주소로 입력해 주세요."); }
  if (u.protocol !== "https:" || u.username || u.password) throw new Error("기관 서버(API) 주소를 https:// 로 시작하는 전체 주소로 입력해 주세요.");
  return u.origin;
}

export async function 폴더선택() {
  if (process.platform !== "win32") throw new Error("이 기기에서는 폴더의 전체 경로를 입력해 주세요.");
  const script = "Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='오늘의연결 자료 폴더'; if($d.ShowDialog() -eq 'OK'){[Console]::OutputEncoding=[Text.Encoding]::UTF8; Write-Output $d.SelectedPath}";
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-STA", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: 120000, windowsHide: true });
  return stdout.trim();
}

// 새 경로가 비어 있을 때만 기존 자료 전체를 복사한다. 기존 경로는 보존한다.
export async function 연결저장(conf, input, { verify, file = 설정파일 } = {}) {
  const next = structuredClone(conf);
  const address = 기관주소(String(input.주소 || "").trim());
  const key = String(input.동기화키 || conf.기관?.동기화키 || "").trim();
  if (!/^tcsync_[\x21-\x7e]+$/.test(key)) throw new Error("관리 화면에서 발급받은 동기화 키를 입력해 주세요.");
  const dir = String(input.폴더 || "").trim();
  if (!path.isAbsolute(dir)) throw new Error("자료 폴더의 전체 경로를 입력해 주세요.");
  const server = 서버주소(String(input.서버 || conf.기관?.서버 || "").trim());
  next.기관 = { ...next.기관, 이름: String(input.이름 || conf.기관?.이름 || "오늘의연결").trim(), 주소: address.url, 서버: server, 동기화키: key };
  const identity = await verify(next);
  if (identity.slug !== address.slug) throw new Error("기관 주소와 동기화 키의 기관이 다릅니다.");
  if (!conf.연결?.slug && 준비됨(conf) && conf.기관.동기화키 !== key) {
    const previous = await verify(conf);
    if(previous.slug !== identity.slug) throw new Error("기존 자료와 다른 기관으로 변경할 수 없습니다.");
  }
  if (conf.연결?.slug && conf.연결.slug !== identity.slug) throw new Error("다른 기관으로 변경할 수 없습니다. 해당 기관 전용 PC 설정을 사용해 주세요.");
  const target = path.resolve(dir);
  const old = conf.폴더?.경로 ? path.resolve(conf.폴더.경로) : null;
  if (old && target !== old && (target.startsWith(old + path.sep) || old.startsWith(target + path.sep))) throw new Error("기존 자료 폴더의 상위·하위 폴더는 선택할 수 없습니다.");
  await fs.mkdir(target, { recursive: true });
  const realTarget = await fs.realpath(target);
  const realOld = old ? await fs.realpath(old).catch(e => { if(e.code === "ENOENT") return null; throw e; }) : null;
  if (realOld && realTarget !== realOld && (realTarget.startsWith(realOld + path.sep) || realOld.startsWith(realTarget + path.sep))) throw new Error("기존 자료 폴더와 겹치는 경로입니다.");
  const probe = path.join(target, ".쓰기확인-" + crypto.randomUUID());
  await fs.writeFile(probe, "", { flag: "wx" }); await fs.unlink(probe);
  let mark = null;
  try { mark = JSON.parse(await fs.readFile(path.join(target, 표식), "utf8")); }
  catch(e) { if(e.code !== "ENOENT") throw new Error("폴더의 기관 정보를 읽지 못했습니다."); }
  if(mark && mark.slug !== identity.slug) throw new Error("다른 기관의 자료 폴더입니다.");
  const contents = await fs.readdir(target);
  if (realTarget !== realOld && contents.length) throw new Error("폴더 변경 시 빈 폴더를 선택해 주세요. 기존 자료를 자동으로 복사합니다.");
  const copied = [];
  try {
    if (realOld && realTarget !== realOld) {
      for (const name of await fs.readdir(old)) {
        // 임의 링크를 따라 다른 경로의 자료를 복사하지 않는다.
        const stat = await fs.lstat(path.join(old, name));
        if (!stat.isFile()) throw new Error("자료 폴더에 하위 폴더나 링크가 있습니다. 원본을 확인해 주세요.");
        await fs.copyFile(path.join(old, name), path.join(target, name), fs.constants.COPYFILE_EXCL);
        copied.push(name);
      }
    }
    const roster = path.join(target, path.basename(conf.폴더?.회원명부 || "회원명부.csv"));
    try { await fs.writeFile(roster, "\uFEFF회원번호,이름,전화번호,수신거부\r\n", { flag: "wx" }); copied.push(path.basename(roster)); }
    catch(e) { if(e.code !== "EEXIST") throw e; }
    if (!mark) { await fs.writeFile(path.join(target, 표식), JSON.stringify({ slug: identity.slug }), { flag: copied.includes(표식) ? "w" : "wx" }); if(!copied.includes(표식)) copied.push(표식); }
    next.폴더 = { ...next.폴더, 경로: target };
    next.연결 = { ...next.연결, slug: identity.slug, 토큰: (realTarget === realOld && next.연결?.토큰) || crypto.randomBytes(32).toString("base64url") };
    await 설정저장(next, file);
    Object.assign(conf, next);
    return { 폴더: target, 복사됨: realOld !== null && realTarget !== realOld };
  } catch(e) {
    for (const name of copied.reverse()) await fs.rm(path.join(target, name), { force: true }).catch(() => {});
    throw e;
  }
}
