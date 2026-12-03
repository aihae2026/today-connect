// PC 원본 모드 실행 (src/index.mjs 가 설정 mode:'pc' 일 때 부른다). 콘솔 안내·신호 처리·종료 순서만 — 조립은 index.mjs(startPcApp).
import { startPcApp } from './index.mjs';
import { pcRuntimeProblem } from '../runtime.mjs';
import { readKey, keyFileFor, launchUrl, openBrowser, screenBase } from './session.mjs';
import { loadPcConfig } from './config.mjs';

/* 엑셀 공유 모듈(deploy/tc-xlsx.js)은 store-adapter 가 정적 import 해 실행 파일 묶음에 들어 있다(TC_XLSX_PATH 는 덮어쓰기용으로만). */

/**
 * @returns {Promise<object>} app — 종료는 app.stop()
 * 종료 신호(SIGINT·SIGTERM·SIGBREAK·SIGHUP)를 받으면 동기화 stop → 백업 flush → 저장소 close → 잠금 해제 뒤 끝낸다.
 */
/* --open: 화면을 1회용 실행 토큰(session.mjs)을 붙인 주소로 연다 — 다른 OS 계정은 열쇠 파일을 못 읽어 토큰을 못 만든다.
   이미 켜져 있으면(running) 그 프로그램의 열쇠 파일을 읽어 화면만 열고 0 으로 끝난다(바탕화면 바로가기용). */
export async function PC원본실행(configFile, { log = console, exit = code => process.exit(code), signals = true, nodeVersion = process.versions.node, open = process.argv.includes('--open'), browser = openBrowser, ...opts } = {}) {
  const 런타임문제 = pcRuntimeProblem(nodeVersion);
  if (런타임문제) { log.error?.(`\nPC 원본 프로그램을 시작하지 못했습니다: ${런타임문제}\n`); exit(1); return null; }
  let app;
  try { app = await startPcApp({ configFile, log, ...opts }); }
  catch (e) {
    if (e.code === 'running') {
      const key = open ? readKey(keyFileFor(configFile)) : null;
      if (key) {
        const port = (await loadPcConfig(configFile, { save: false }).catch(() => null))?.port || 8788;
        log.log?.('이미 켜져 있는 PC 원본 프로그램의 화면을 엽니다.');
        await browser(launchUrl(screenBase(port), key));
        exit(0); return null;
      }
      log.error?.(`\n${e.message}`);
      log.error?.('이미 켜져 있는 프로그램의 화면은 바탕화면의 오늘의연결 화면 열기 바로가기(또는 이 실행 파일 --open)로 여세요.\n');
      exit(0); return null;
    }
    log.error?.(`\nPC 원본 프로그램을 시작하지 못했습니다: ${e.message}`);
    if (e.code === 'PORT_IN_USE') log.error?.('설정 파일의 "port" 를 바꾸거나 옛 동기화 프로그램을 끈 뒤 다시 켜 주세요.');
    exit(1); return null;
  }
  const c = app.conf;
  log.log?.('\n오늘의연결 PC 원본 프로그램이 돌고 있습니다.');
  log.log?.(`  담당자 화면 : ${screenBase(c.port)} (화면 열기: 이 실행 파일 --open — 다른 Windows 계정에서는 열리지 않습니다)`);
  log.log?.(`  설정 파일   : ${c.file || configFile}`);
  if (app.mode === 'setup') {
    log.log?.(`  상태        : 준비 전 — ${app.ready.reason === 'config' ? `설정에 빠진 값 ${c.missing.join(', ') || '-'} ${c.problems.join(' ')}` : '초기 이행이 필요합니다(화면 안내 참고)'}`);
    log.log?.('  동기화      : 멈춤(준비가 끝나면 프로그램을 다시 켜 주세요)\n');
  } else {
    log.log?.(`  원본 DB     : ${c.db}`);
    log.log?.(`  백업 폴더   : ${c.backupDirectory}`);
    log.log?.(`  엑셀 폴더   : ${c.excelDirectory}`);
    log.log?.(`  서버        : ${c.server}\n`);
  }
  if (open) await browser(launchUrl(screenBase(c.port), app.auth.key));
  let closing = false;
  const 끄기 = async sig => {
    if (closing) return; closing = true;
    log.log?.(`\n[${sig}] 끄는 중입니다 — 동기화를 멈추고 백업을 마친 뒤 닫습니다.`);
    try { await app.stop(); exit(0); }
    catch (e) { log.error?.(`종료 중 오류: ${e.message}`); exit(1); }
  };
  app.requestShutdown = 끄기; // 화면 POST /api/shutdown(설치 스크립트의 정상 종료 요청)
  if (signals) {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) { try { process.once(sig, () => 끄기(sig)); } catch { /* 이 플랫폼에 없는 신호 */ } }
  }
  return app;
}
