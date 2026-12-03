import fs from "node:fs/promises";
import path from "node:path";
import { 경로, 바꿔치기, 잠김재시도 } from "./store.mjs";

const 파일 = (conf) => 경로(conf, ".동기화상태.json");
export const 발송키 = (r) => `${r.날짜}|${r.수업명}|${r.회원번호}`;

/* 삭제대기 — 서버에서 사라져 담당자 확인을 기다리는 지난 날짜 출결(sync.mjs). 키 → {날짜, 수업명, 회원번호, 수업ID, 이름, 상태, 등록}.
   삭제대기미룸 — 담당자가 [나중에] 를 누른 시각. 재시작해도 이 파일에 남는다. */
/* 확인불가 — 서버가 '발송확인불가'라고 답한 결석 건(키 → 시각). 다시 묻지 않는다(R4).
   이력남김 — 같은 결석 건의 같은 '제외'·'확인필요' 줄을 이력 CSV 에 되풀이해 쌓지 않으려는 표식.
   자동대상·점검일 — 미발송 기록(missed.mjs). */
const 기본값 = () => ({ 커서: null, 개입커서: null, 보낸것: {}, 처음본시각: {}, 오늘본것: null, 삭제대기: {}, 삭제대기미룸: null,
  확인불가: {}, 이력남김: {}, 자동대상: {}, 점검일: {} });

/* ★ 2026-10-30 (W14) — 예전에는 **어떤 오류든** 빈 기억(기본값)을 돌려줬다. 자료 폴더가 OneDrive 안이면 파일이 잠깐 잠기거나
   (EBUSY·EPERM) 클라우드 전용 자리표시자를 못 내려받는 일이 생기는데, 그때 빈 기억으로 돌다가 다음 쓰기에서 그것을 저장하면
   보낸 문자 기록(보낸것)·커서·삭제대기가 통째로 사라진다 → 같은 결석 안내를 다시 보낼 수 있다.
   이제 파일이 **없을 때만** 기본값이고, 잠김은 다시 시도한 뒤에도 안 되면 오류를 던진다(이번 바퀴만 건너뛰고 다음에 다시).
   내용이 깨졌으면(JSON 오류·빈 파일) 옆 이름으로 치워 두고(.손상-<시각>, 병합쓰기와 같은 규칙) 기본값으로 시작한다. */
export async function 읽기(conf) {
  const f = 파일(conf);
  let raw;
  try { raw = await 잠김재시도(() => fs.readFile(f, "utf8")); }
  catch (e) { if (e.code === "ENOENT") return 기본값(); throw e; }
  try {
    const j = JSON.parse(raw);
    if (!j || typeof j !== "object" || Array.isArray(j)) throw new SyntaxError("기억 파일의 모양이 아닙니다");
    return { ...기본값(), ...j };
  } catch (e) {
    const 대피 = `${f}.손상-${new Date().toISOString().replace(/[:.]/g, "")}`;
    await fs.rename(f, 대피).catch(() => {});
    console.warn(`[기억] ${path.basename(f)} 를 읽지 못해 ${path.basename(대피)} 로 옮기고 새로 시작합니다: ${e.message}`);
    return 기본값();
  }
}

export async function 쓰기(conf, 상태) {
  const f = 파일(conf), tmp = f + ".tmp";
  await fs.mkdir(path.dirname(f), { recursive: true });
  /* 쓰다 실패하면 .tmp 를 그 자리에서 치운다 — store.병합쓰기 와 같은 규칙(C-4).
     남겨 두면 담당자 폴더에 정체불명의 파일이 쌓이고, 실패가 반복되면 계속 남는다. */
  try {
    await fs.writeFile(tmp, JSON.stringify(상태, null, 2), "utf8");
    await 바꿔치기(tmp, f);   /* OneDrive·백신이 파일을 잡고 있을 때를 위해 재시도한다 */
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** 오래된 기억은 버린다 — 30일이 지난 발송·목격 기록은 판단에 쓰이지 않는다. */
export function 정리(상태) {
  const 한계 = Date.now() - 30 * 86400e3;
  for (const 칸 of ["보낸것", "처음본시각", "확인불가"]) {
    for (const [k, v] of Object.entries(상태[칸] || {})) {
      if (new Date(v).getTime() < 한계) delete 상태[칸][k];
    }
  }
  return 상태;
}
