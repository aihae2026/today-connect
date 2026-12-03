#!/usr/bin/env node
import "./bootlog.mjs";   /* ★ 반드시 첫 import — --background/--log-file 이면 콘솔 출력을 크기 상한 있는 로그 파일로(R4) */
import { 설정불러오기, 준비됨 } from "./workspace.mjs";
import { 단독실행 } from "./operations.mjs";
import cron from "node-cron";
import { 동기화 } from "./sync.mjs";
import { 자동발송, 장치상태 } from "./auto.mjs";
import { 화면열기 } from "./web.mjs";
import { 명부파일, 클라우드동기화폴더 } from "./store.mjs";
import { 옛자격 } from "./settings.mjs";
import { 정책받기 } from "./server.mjs";
import { 설정바꾸기 } from "./settings.mjs";
import path from "node:path";
import fs from "node:fs/promises";
import { 설정파일 } from "./paths.mjs";
import { pcRuntimeProblem } from "./pc/runtime.mjs";
import { quietSqliteExperimentalWarning } from "./quiet-sqlite-warning.mjs";
import 패키지 from "../package.json" with { type: "json" };
/* D16 — PC 원본 모드가 node:sqlite 를 불러올 때 찍히는 "ExperimentalWarning: SQLite …" 한 줄만 거른다(다른 경고는 그대로 로그로). */
quietSqliteExperimentalWarning();

const 시각 = () => new Date().toLocaleString("ko-KR");

async function 규칙받기(conf, 상태) {
  try {
    const p = await 정책받기(conf);
    const 바꿀것 = {};
    if (typeof p.자동발송?.사용 === "boolean") 바꿀것["문자.자동발송.사용"] = p.자동발송.사용;
    if (Number.isInteger(p.자동발송?.지연분)) 바꿀것["문자.자동발송.지연분"] = p.자동발송.지연분;
    if (Number.isInteger(p.자동발송?.하루최대)) 바꿀것["문자.자동발송.하루최대"] = p.자동발송.하루최대;
    if (Number.isInteger(p.발송금지시간?.시작)) 바꿀것["문자.발송금지시간.시작"] = p.발송금지시간.시작;
    if (Number.isInteger(p.발송금지시간?.끝))   바꿀것["문자.발송금지시간.끝"] = p.발송금지시간.끝;
    if (typeof p.기본문구 === "string" && p.기본문구.trim()) 바꿀것["문자.기본문구"] = p.기본문구;
    const 적용 = await 설정바꾸기(conf, 바꿀것);
    상태.규칙 = { 받음: true, 시각: new Date().toISOString(), 적용수: 적용.length };
    if (적용.length) console.log(`[${시각()}] 발송 규칙 ${적용.length}개 반영`);
  } catch (e) {
    상태.규칙 = { 받음: false, 시각: new Date().toISOString(), 오류: e.message };
    console.warn(`[${시각()}] 발송 규칙을 받지 못했습니다(옛 규칙으로 계속): ${e.message}`);
  }
}

async function 한번(conf, 상태, options = {}) {
  if (!준비됨(conf)) throw new Error("기관 연결을 먼저 완료해 주세요.");
  try {
    await 규칙받기(conf, 상태);
    const r = await 동기화(conf, { ...options, 자동: await 장치상태(conf, 상태) });
    상태.마지막 = r;
    상태.오류 = null;
    console.log(`[${시각()}] 동기화 완료 — 출결 ${r.건수}줄 · 오늘 발송 후보 ${r.후보수}명`);
    if (r.미상?.length) console.warn(`  ⚠ 명부에 없는 회원번호 ${r.미상.length}건: ${r.미상.slice(0, 5).join(", ")}`);
  } catch (e) {
    상태.오류 = { 메시지: e.message, 시각: new Date().toISOString() };
    console.error(`[${시각()}] 동기화 실패 — ${e.message}`);
    throw e;
  }
}

async function 자동점검(conf, 상태) {
  try {
    const r = await 자동발송(conf, 상태);
    상태.자동 = { ...r, 시각: new Date().toISOString() };
    if (r.보낸수) console.log(`[${시각()}] 자동발송 ${r.보낸수}건 (${r.결과})`);
    if (r.서버제외?.length) {
      console.log(`[${시각()}] 서버가 발송 직전 확인으로 ${r.서버제외.length}명을 제외: `
        + r.서버제외.map((x) => x.사유).filter((v, i, a) => a.indexOf(v) === i).join(" · "));
    }
  } catch (e) {
    상태.자동 = { 돌았나: false, 보낸수: 0, 이유: e.message, 시각: new Date().toISOString() };
    console.error(`[${시각()}] 자동발송 실패 — ${e.message}`);
  }
}

/* 설정 파일: --config <파일> > 환경변수 TC_CONFIG > 실행 파일 옆 config.json (paths.mjs).
   ★ mode:'pc' 면 PC 원본 프로그램(src/pc/app)으로 간다 — 옛 동기화 프로그램(server 모드 기관)은 아래 그대로, local-first 는 별도 실행본.
   ★ --migrate 는 초기 이행 CLI(scripts/migrate-to-pc-original.mjs)를 같은 실행 파일로 부른다(설치된 PC 에는 node 가 없을 수 있다). */
function 설정경로() {
  const i = process.argv.indexOf("--config");
  return i > 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : 설정파일;
}

/* 원문의 mode 만 본다(설정불러오기 처럼 기본값을 써 넣지 않는다). 읽지 못하면 옛 경로가 원래대로 오류를 낸다.
   ★ PC 모듈(node:sqlite)은 pc 모드일 때만 동적으로 불러온다 — server 모드 기관의 옛 프로그램 기동을 sqlite 에 묶지 않는다. */
async function 설정모드(file) {
  try { return JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""))?.mode === "pc" ? "pc" : "server"; }
  catch { return "server"; }
}

/* PC 원본 모드·이행 CLI 는 node:sqlite backup() 이 있는 런타임에서만(pc/runtime.mjs). 모자라면 모듈을 불러오기 전에 문구로 멈춘다. */
function PC런타임확인() {
  const 문제 = pcRuntimeProblem();
  if (!문제) return true;
  console.error(`\nPC 원본 프로그램을 시작하지 못했습니다: ${문제}\n`);
  process.exitCode = 1;
  return false;
}

async function 시작() {
  /* 빌드 확인용(build.mjs): 붙은 Node 런타임 버전과 PC 원본 모드 가능 여부만 찍고 끝낸다. */
  /* 판 번호 — package.json version(= 저장소 루트 VERSION). esbuild 가 묶을 때 값으로 넣는다. */
  if (process.argv.includes("--version")) { console.log(패키지.version); return; }
  if (process.argv.includes("--runtime-version")) { console.log(JSON.stringify({ node: process.versions.node, pcOk: !pcRuntimeProblem() })); return; }
  if (process.argv.includes("--migrate")) { if (!PC런타임확인()) return; await import("../scripts/migrate-to-pc-original.mjs"); return; }
  /* ★ 2026-10-14 G4 — 백업 복원(새 파일로만, 프로그램 꺼져 있을 때만). scripts/restore-pc-backup.mjs 머리말 참고. */
  if (process.argv.includes("--restore-backup")) { if (!PC런타임확인()) return; await import("../scripts/restore-pc-backup.mjs"); return; }
  const 파일 = 설정경로();
  if (await 설정모드(파일) === "pc") {
    if (!PC런타임확인()) return;
    if (process.argv.includes("--once")) console.warn("PC 원본 모드에는 --once 가 없습니다(동기화가 상시 돕니다). 화면을 엽니다.");
    const { PC원본실행 } = await import("./pc/app/main.mjs");
    await PC원본실행(파일);
    return;
  }
  const conf = await 설정불러오기(파일);
  const 상태 = { 마지막: null, 오류: null, 자동: null, 시작: new Date().toISOString() };
  const 인자 = new Set(process.argv.slice(2));
  상태.동기화 = options => 단독실행(conf, () => 한번(conf, 상태, options));
  const 예약동기화 = () => 준비됨(conf) ? 상태.동기화().catch(() => {}) : Promise.resolve();

  if (인자.has("--once")) {
    await 상태.동기화().catch(e => { 상태.오류 = { 메시지: e.message }; });
    process.exit(상태.오류 ? 1 : 0);
  }

  // 설정 전에도 화면을 먼저 열어 첫 연결을 화면에서 끝낸다.
  화면열기(conf, 상태);
  void 예약동기화();
  cron.schedule(conf.동기화?.주기 || "0 * * * *", 예약동기화);
  /* 자동발송은 동기화보다 자주 본다 — "결석 뒤 3시간"을 시간 단위로만 재면 최대 1시간이 늦어진다. */
  cron.schedule(conf.문자?.자동발송?.점검주기 || "*/10 * * * *", () => 준비됨(conf) && 단독실행(conf, () => 자동점검(conf, 상태)));

  console.log(`\n오늘의연결 동기화 프로그램이 돌고 있습니다.`);
  console.log(`  담당자 화면 : http://localhost:${conf.화면?.포트 || 8788}`);
  console.log(`  저장 폴더   : ${conf.폴더.경로}`);
  /* 연락처와 동기화 결과가 같은 폴더에 있는지 담당자가 한눈에 보게 나란히 적는다 —
     문자가 한 통도 안 나갈 때 첫 번째로 확인하는 자리다(store.mjs 의 명부파일 주석 참고). */
  console.log(`  회원명부    : ${명부파일(conf)}`);
  /* 옛 SENS 자격이 설정에 남아 있으면 켤 때마다 말한다. 지우지는 않는다(settings.옛자격 주석).
     키 이름만 찍는다 — 값을 로그에 남기면 평문이 한 곳 더 늘어난다. */
  const 남은자격 = 옛자격(conf);
  if (남은자격.length) {
    console.warn(`  ⚠ config.json 에 옛 발송 자격이 남아 있습니다: ${남은자격.join(" · ")}`);
    console.warn(`    이 프로그램은 그 값을 읽지 않습니다(발송은 서버가 기관 자격으로 합니다).`);
    console.warn(`    그래도 평문으로 남아 있으므로, 네이버 클라우드 콘솔에서 폐기·재발급해 서버에만 등록하고`);
    console.warn(`    이 파일의 그 네 줄은 지우십시오.`);
  }

  const 클라우드 = 클라우드동기화폴더(conf.폴더.경로);
  if (클라우드?.업무용) {
    console.log(`  보관 위치   : ${클라우드.이름} 업무용(${클라우드.기관}) — 기관 보관 원칙에 맞습니다`);
    console.log(`                한 기관 = 한 PC 를 지키십시오. 같은 계정을 두 PC 에서 쓰면 충돌 사본이 생깁니다`);
  } else if (클라우드) {
    console.warn(`  ⚠ 자료 폴더가 ${클라우드.이름} 안에 있습니다${클라우드.업무용 === false ? "(개인 계정)" : ""} —`);
    console.warn(`    회원명부·연락메모가 기관이 관리하지 않는 저장소로 올라갈 수 있습니다.`);
    console.warn(`    기관 계정(업무용)인지 확인하십시오. 이 프로그램의 원칙은 '기관이 각자 보관' 입니다.`);
  }
  console.log(`  동기화 주기 : ${conf.동기화?.주기 || "0 * * * *"}`);
  console.log(`  문자        : ${conf.문자?.사용 ? (conf.문자.모의발송 ? "모의발송(실제로 나가지 않음)" : "실발송") : "꺼짐"}`);
  console.log(`  자동발송    : ${
    conf.문자?.자동발송?.로컬정지 ? "이 PC 에서 정지시킴 (화면에서 풀 수 있습니다)"
    : conf.문자?.자동발송?.사용
      ? `켜짐 — 출석체크 제출 ${conf.문자.자동발송.지연분 ?? 90}분 뒤 · 하루 최대 ${conf.문자.자동발송.하루최대 ?? 50}건`
      : "꺼짐 (기관 관리 화면 › 문자 › 자동 발송 장치에서 켭니다)"}`);
  console.log(`  발송 자격   : 서버가 보관합니다 — 이 PC 에는 없습니다\n`);
}

시작().catch((e) => {
  console.error("프로그램을 시작하지 못했습니다:", e.message);
  process.exit(1);
});
