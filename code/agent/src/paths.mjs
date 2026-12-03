import path from "node:path";
import { fileURLToPath } from "node:url";

/** pkg 로 묶인 실행파일로 돌고 있는가. pkg 가 process.pkg 를 심어 둡니다. */
export const 묶인실행파일 = !!process.pkg;

const 프로그램뿌리 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 프로그램과 함께 묶여 다니는 자산(web/ 등). 쓰지 마십시오 — 읽기 전용입니다. */
export const 자산경로 = (...p) => path.join(프로그램뿌리, ...p);

export const 설정파일 = process.env.TC_CONFIG
  ? path.resolve(process.env.TC_CONFIG)
  : 묶인실행파일
    ? path.join(path.dirname(process.execPath), "config.json")
    : path.join(프로그램뿌리, "config.json");
