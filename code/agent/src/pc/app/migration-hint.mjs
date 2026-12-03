// 초기 이행 안내 (pc-ui, 설계 §4). 원본 DB 가 아직 부트스트랩되지 않았거나 설정이 모자랄 때 화면에 보여 줄 명령·상태.
//   · 명령은 scripts/migrate-to-pc-original.mjs 의 실제 인자 이름 그대로(--config 는 이 프로그램과 **같은 파일**).
//   · 동기화 키·승인 코드 값은 싣지 않는다 — 자리표시자(<승인코드>)만. 키는 설정 파일 또는 환경변수 TC_SYNC_KEY.
//   · 실행 파일로 설치된 PC 는 node 가 없을 수 있다 → 묶음 실행 파일의 --migrate 로도 같은 CLI 를 부른다(index.mjs).
import path from 'node:path';

const q = v => `"${String(v).replace(/"/g, '')}"`;

/** 이행 명령 묶음. conf 는 normalizePcConfig 결과(모자란 값은 자리표시자). */
export function CLI_HINT(conf = {}, { packaged = !!process.pkg, exe = process.execPath } = {}) {
  const run = packaged ? `${q(exe)} --migrate` : 'node scripts/migrate-to-pc-original.mjs';
  const cfg = conf.file ? ` --config ${q(conf.file)}` : ' --config <설정 파일>';
  const legacy = conf.syncKeyFrom === '기관.동기화키' && conf.file ? ` --legacy-config ${q(conf.file)}` : '';
  const base = `${run}${cfg}${legacy} --institution ${conf.institution || '<기관코드>'} --db ${q(conf.db || '<원본 DB 파일>')}`;
  const server = `--from-server --server ${conf.server || '<서버 주소>'} --backup-dir ${q(conf.backupDirectory || '<백업 폴더>')} --approval-code <승인코드>`;
  return {
    순서: [
      '① 기관 웹 관리 화면의 보안 책갈피에서 [동기화 키] 칸을 펼치고, 그 아래 [원본 PC 전환]의 [원본 PC로 전환 시작]을 누르고 8자리 승인 코드를 받습니다(30분 동안 유효 — 지나면 같은 자리에서 새 코드를 받습니다).',
      // ★ 2026-10-14 R6 — 끄기는 이 화면 아래 [프로그램 끄기](정상 종료). 작업 관리자로 강제로 끄면 숨김 시작기가 5분 뒤 다시 띄워
      //   이행 도중 원본 DB 를 함께 열 수 있다. 다시 켜기는 작업 스케줄러 실행(같은 PowerShell 창) 또는 PC 다시 로그인.
      '② 이 화면 아래 [프로그램 끄기] 를 눌러 이 프로그램을 끕니다(작업 관리자로 강제로 끄지 마십시오 — 5분 뒤 저절로 다시 켜져 이행과 겹칩니다). 이행 중에는 원본 DB 를 두 프로그램이 함께 열면 안 됩니다.',
      '③ PowerShell 에서 아래 "미리 보기" 명령으로 결과를 먼저 확인합니다(아무것도 바꾸지 않습니다).',
      '④ 이상이 없으면 "실제 이행" 명령을 실행합니다. 끝나면 같은 창에서 schtasks /run /tn "오늘의연결 동기화" 로 프로그램을 다시 켜거나 PC 에 다시 로그인합니다.',
    ],
    미리보기: `${base} ${server}`,
    실제이행: `${base} ${server} --commit`,
    옛자료: [
      `${base} --from-csv ${q(path.join(conf.excelDirectory || '<옛 자료 폴더>'))} --out ${q(path.join(path.dirname(conf.db || '.'), '이관검토'))} --commit`,
    ],
    동기화키: conf.syncKey ? (conf.syncKeyFrom === 'env' ? '환경변수 TC_SYNC_KEY 에서 읽었습니다.' : '설정 파일에 있습니다.') : '설정 파일에 syncKey 가 없습니다. 관리 화면에서 발급한 키를 넣거나 환경변수 TC_SYNC_KEY 로 주십시오.',
  };
}
