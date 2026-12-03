import { 설정저장 } from "./workspace.mjs";

/** 화면이 바꿀 수 있는 값과, 값이 올바른지 보는 함수. 여기 없는 것은 무시한다. */
const 허용 = {
  "문자.사용":              (v) => typeof v === "boolean",
  "문자.모의발송":          (v) => typeof v === "boolean",
  "문자.기본문구":          (v) => typeof v === "string" && v.trim().length >= 5 && v.length <= 200,
  "문자.자동발송.사용":     (v) => typeof v === "boolean",
  "문자.자동발송.지연분":   (v) => Number.isInteger(v) && v >= 60 && v <= 1440,
  "문자.자동발송.로컬정지": (v) => typeof v === "boolean",
  "문자.자동발송.하루최대": (v) => Number.isInteger(v) && v >= 1 && v <= 500,
  "문자.발송금지시간.시작": (v) => Number.isInteger(v) && v >= 0 && v <= 23,
  "문자.발송금지시간.끝":   (v) => Number.isInteger(v) && v >= 0 && v <= 23,
};

const 다듬기 = {};

const 넣기 = (o, 경로, v) => {
  const k = 경로.split(".");
  let t = o;
  for (const key of k.slice(0, -1)) t = (t[key] ??= {});
  t[k.at(-1)] = v;
};

export function 옛자격(conf) {
  const 문자 = conf?.문자 || {};
  return ["serviceId", "accessKey", "secretKey", "발신번호"]
    .filter((k) => String(문자[k] ?? "").trim() !== "");
}

export async function 설정바꾸기(conf, 바꿀것) {
  const 적용 = [];
  const next = structuredClone(conf);
  for (const [경로, v] of Object.entries(바꿀것 || {})) {
    const 검사 = 허용[경로];
    if (!검사) throw new Error(`화면에서 바꿀 수 없는 설정입니다: ${경로}`);
    if (!검사(v)) throw new Error(`값이 올바르지 않습니다: ${경로} = ${JSON.stringify(v)}`);
    const 값 = 다듬기[경로] ? 다듬기[경로](v) : v;
    넣기(next, 경로, 값);
    적용.push(경로);
  }
  if (!적용.length) return [];

  await 설정저장(next);
  Object.assign(conf, next);
  return 적용;
}
