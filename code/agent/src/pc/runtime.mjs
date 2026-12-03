// PC 원본 모드가 요구하는 Node 런타임 — node:sqlite 의 backup() 은 Node 22.16+ / 23.8+ / 24+ 에만 있다(설계 §2-7 백업 뒤 ack).
// 실행 파일(pkg)은 build.mjs 가 node24 를 붙인다. 이 검사는 그보다 낮은 런타임(직접 node 로 돌리거나 옛 빌드)에서
// PC 원본 모드·이행 CLI 를 시작하기 **전에** 사람이 읽을 문구로 멈추게 한다. server 모드(옛 동기화 프로그램)는 검사하지 않는다.
// 의존성 없음 — src/index.mjs 가 정적으로 불러도 node:sqlite 를 끌어오지 않는다.
export const PC_NODE_MIN = '22.16.0';

const parse = v => String(v || '').replace(/^v/, '').split('.').map(n => Number.parseInt(n, 10) || 0);

/** 이 Node 버전에서 PC 원본 모드를 돌릴 수 있는가. */
export function pcRuntimeOk(version = process.versions.node) {
  const [major, minor] = parse(version);
  if (major >= 24) return true;
  if (major === 23) return minor >= 8;
  if (major === 22) return minor >= 16;
  return false;
}

/** 부족하면 화면·콘솔에 그대로 보여 줄 문구, 충분하면 null. */
export function pcRuntimeProblem(version = process.versions.node) {
  if (pcRuntimeOk(version)) return null;
  return `이 실행 파일의 Node 런타임(${version})이 PC 원본 모드에 필요한 버전(${PC_NODE_MIN} 이상, 백업 기능)보다 낮습니다. ` +
    '최신 설치본(오늘의연결-동기화.exe)으로 바꾼 뒤 다시 켜 주세요. 옛 동기화(server 모드)는 이 버전으로도 그대로 돕니다.';
}
