import fs from 'node:fs/promises';
import path from 'node:path';
import { restoreSnapshot } from '../src/local-first/restore.mjs';
const [configFile,snapshot,destination]=process.argv.slice(2);
if (!configFile || !snapshot || !destination || !path.isAbsolute(destination)) {
  console.error('사용법: node scripts/restore-local-first.mjs 설정파일 백업파일 새DB절대경로');process.exitCode=1;
} else {
  try { await restoreSnapshot(snapshot,JSON.parse(await fs.readFile(configFile,'utf8')),destination);console.log('새 DB로 복원·검증했습니다. 원본은 유지됩니다. 서비스 종료 후 검수한 DB 경로로 설정을 전환하세요.'); }
  catch {console.error('복원 실패: 기관·키·백업·빈 대상 경로를 확인해 주세요.');process.exitCode=1;}
}
