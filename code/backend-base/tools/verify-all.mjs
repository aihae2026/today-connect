/*
 * 검증 도구를 한 번에 돌리고 합계만 보여 준다.
 *
 * 왜 필요한가 — 도구가 늘어나면서 "어느 것을 돌려야 하는지"를 사람이 기억해야 했고, 실제로
 * 두 개가 몇 주째 죽어 있는 줄도 몰랐다. 커밋 전에 이것 하나만 돌리면 된다.
 *
 * 통과·실패 판정은 각 도구의 종료코드를 따른다(숫자는 눈으로 보는 용도다).
 * 실패한 도구가 있으면 그 도구의 출력만 통째로 다시 보여 주고 종료코드 1 로 끝낸다.
 *
 * check-origins.mjs 는 기본에서 뺐다 — 인터넷과 `az login` 이 있어야 돌고, 없으면 항상
 * 실패로 잡혀 나머지 결과를 가린다. 주소를 옮긴 날에만 `--with-origins` 로 함께 돌린다.
 *
 * 실행: cd backend-base && node tools/verify-all.mjs [--with-origins] [--with-mutations]
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const TOOLS = [
  ["verify-screen-transitions.mjs", "화면 전환 (프론트)"],
  ["verify-attendance-save.mjs", "출결 저장·새로고침 (프론트)"],
  ["verify-ui-changes.mjs", "화면 표시 (프론트)"],
  ["verify-folder-sync.mjs", "폴더 양방향 동기화 (엑셀 읽기·쓰기)"],
  /* 2026-09-03 추가 — 위 네 개는 전부 초록인 채로 1차 blocker(sessionDate 배열·roundNo 이원화)가
     배포 직전까지 갔다. 아래 둘은 그 계약(C1·C2·응답 필드)만 본다. */
  ["verify-attendance-contract.mjs", "출결 저장 계약 C1·C2 (세 경로 본문)"],
  ["verify-worker-contract.mjs", "워커↔정본 출결 API 필드 계약"],
  /* 2026-09-11 추가 — 위 여섯이 전부 초록인 채로, 배포 후 검증 도구가 **삭제된 원본 주소**를
     찔러 세 달 내내 거짓 빨강을 냈다(라우트 61개 전부 없음). 사람이 눈으로 잡는 종류가 아니다. */
  ["verify-stale-refs.mjs", "폐기 자원 참조 (삭제된 원본 주소·DB)"],
];
if (process.argv.includes("--with-origins")) {
  TOOLS.push(["check-origins.mjs", "로그인 3사 오리진 등록 (네트워크 필요)"]);
}
/* 변이 시험도 기본에서 뺐다 — 정본·워커 사본 14개에 jsdom 을 다시 띄워 십수 초가 걸리고,
   계약 검사 자체를 고친 날에만 의미가 있다. "검사가 정말 잡는가" 를 확인할 때 켠다. */
if (process.argv.includes("--with-mutations")) {
  TOOLS.push(["verify-contract-mutations.mjs", "계약 검사 변이 시험 (검사가 결함을 잡는가)"]);
}

function run(file) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(__dirname, file)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { out += d; });
    p.on("close", (code) => resolve({ code, out }));
  });
}

/* 도구마다 통과 표시가 ✓ 와 ✔ 로 갈린다 — 둘 다 센다.
   빈 줄을 세지 않도록 정규식으로 "줄머리 기호 + 공백" 을 못박는다
   (charAt(0) 를 includes 로 보면 빈 문자열이 항상 참이라 빈 줄이 전부 통과로 잡힌다). */
const countOf = (out, re) => (out.match(re) || []).length;
const PASS_RE = /^[ \t]*[✓✔][ \t]/gm;
const FAIL_RE = /^[ \t]*[✗✘][ \t]/gm;

let totalPass = 0, totalFail = 0, broken = [];
const pad = (s, n) => String(s).padEnd(n, " ");

console.log("");
for (const [file, label] of TOOLS) {
  const { code, out } = await run(file);
  const pass = countOf(out, PASS_RE);
  const fail = countOf(out, FAIL_RE);
  totalPass += pass; totalFail += fail;
  const mark = code === 0 ? "통과" : "실패";
  console.log(`  ${pad(label, 34)} ${pad(`${pass} 통과 · ${fail} 실패`, 20)} ${mark}`);
  if (code !== 0) broken.push([file, out]);
}

for (const [file, out] of broken) {
  console.log(`\n──── ${file} 출력 ────\n${out.trim()}`);
}

console.log(`\n══ 합계: ${totalPass} 통과 · ${totalFail} 실패 · 도구 ${TOOLS.length}개 중 ${TOOLS.length - broken.length}개 통과 ══\n`);
process.exit(broken.length ? 1 : 0);
