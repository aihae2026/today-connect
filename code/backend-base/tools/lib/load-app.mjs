/*
 * 검증 도구 3종이 함께 쓰는 JSDOM 로더.
 *
 * 왜 따로 뽑았나 — 세 도구가 각자 JSDOM 을 열었고, 그중 둘이 `resources:"usable"` 로 열어
 * 죽어 있었다. jsdom 이 MSAL·GSI 를 네트워크로 받으러 가는 동안 페이지 끝의 인라인 스크립트가
 * 뒤로 밀려, 한 틱 뒤에 봐도 window.enter 가 아직 없다(TypeError 로 크래시).
 * 동작하던 verify-screen-transitions.mjs 는 정반대로 했다 — 외부 <script src> 를 아예 지우고
 * resources 옵션을 주지 않아, 인라인 스크립트가 생성자 안에서 동기 실행된다. 그 방식을 여기로 옮겼다.
 *
 * 실행: 직접 실행하는 파일이 아니다. 도구에서 import 해서 쓴다.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { JSDOM } from "jsdom";

/* 절대경로를 박아 두면 폴더를 옮기거나 다른 PC 로 가면 즉시 깨진다 — 항상 이 파일 위치에서 센다.
   (backend-base/tools/lib → ../../.. → 프로젝트 루트) */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "../../..");

/* 프론트 정본은 deploy/index.html 하나다 — 사본(proto-v2)은 없다. 이름은 호환을 위해 남긴다. */
export const CANON = path.join(ROOT, "deploy/index.html");
export const DEPLOY = path.join(ROOT, "deploy/index.html");

/* 프론트가 쓰는 localStorage 키 — 새로고침 재현에 쓴다 */
export const STORE_KEY = "todaysconnection.v1";

export const rel = (f) => path.relative(ROOT, f);

/*
 * url 은 기본값을 두지 않고 도구마다 반드시 명시하게 한다.
 * 왜 — verify-screen-transitions 는 "https://example.test/" 에 의존하고(오리진 등록 점검,
 * 안내문에 주소가 그대로 들어간다), verify-attendance-save 는 "http://localhost/" 에 의존한다
 * (프론트의 API_BASE 가 localhost 일 때만 로컬 워커로 갈린다). 로더가 하나로 통일해 버리면
 * 둘 중 하나가 조용히 다른 경로를 타게 된다.
 */
/*
 * xlsxModule: true 면 공유 엑셀 모듈 deploy/tc-xlsx.js 를 인라인 스크립트보다 먼저 창에 싣는다
 * (= 실제 브라우저의 <head> <script src="/tc-xlsx.js">). jsdom 은 <script src> 를 받지 않는다.
 * 기본은 false — "모듈을 못 받은 셸" 을 재현하는 시험이 있어 일괄로 싣지 않는다(2026-10-14 통합).
 */
export function loadAppDom({ file = CANON, storage = null, url, beforeParse = null, xlsxModule = false } = {}) {
  if (!url) throw new Error("loadAppDom: url 을 도구마다 명시해 넘기십시오 (기본값을 두지 않습니다)");

  const html = readFileSync(file, "utf8")
    .replace(/<script src="https:\/\/[^"]+"[^>]*><\/script>/g, "");   // 외부 SDK 제거

  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    url,
    beforeParse(w) {
      /* 스텁은 반드시 여기서 건다 — 인라인 스크립트가 생성자 안에서 동기 실행되면서 이미
         공개 수업 목록을 fetch 하기 때문에, 생성자가 끝난 뒤에 걸면 그 첫 호출은 놓친다
         ("fetch is not defined" 가 결과에 섞인다). 네트워크는 항상 거부해 오프라인 경로를 태우고,
         alert·scrollTo 는 jsdom 미구현 경고를 막는다. */
      w.fetch = () => Promise.reject(new Error("no network in test"));
      w.alert = () => {};
      w.confirm = () => true;
      w.scrollTo = () => {};

      /* 페이지 끝의 <script> 는 JSDOM 생성자 안에서 파싱과 동시에 "동기" 실행된다.
         생성자가 끝난 "뒤"에 localStorage.setItem 을 해봐야 이미 실행된 스크립트는 그 값을 못 본다
         (빈 저장소 기준으로 이미 초기화됨) — 새로고침을 재현하려면 반드시 여기서, 스크립트 실행
         "전"에 저장값을 심어야 한다. */
      if (storage) w.localStorage.setItem(STORE_KEY, JSON.stringify(storage));

      /* 도구마다 더 걸 것이 있으면 여기서 건다 — 예: verify-folder-sync 는 엑셀(zip) 을
         다루느라 Node 의 DecompressionStream·Response 를 창에 넣어야 한다. jsdom 에는 없다.
         반드시 이 안이어야 한다(생성자가 끝난 뒤에 걸면 이미 실행된 스크립트는 못 본다). */
      if (beforeParse) beforeParse(w);
      /* 도구 스텁(Blob·DecompressionStream 등)을 건 **뒤에** 싣는다 — 모듈이 그 전역을 쓴다. */
      if (xlsxModule) w.eval(readFileSync(path.join(ROOT, "deploy/tc-xlsx.js"), "utf8"));
    },
  });

  /* beforeParse 에서 건 스텁이 스크립트에 덮여 쓰였을 경우를 대비해 한 번 더 건다 */
  const w = dom.window;
  w.fetch = () => Promise.reject(new Error("no network in test"));
  w.alert = () => {};
  w.confirm = () => true;
  w.scrollTo = () => {};
  return dom;
}

export function click(w, el) {
  el.dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true, view: w }));
}

/* 기본값이 0 이 아니라 60 인 것이 핵심이다 — 2026-09-01 부터 코드 확인이 비동기(await fetch)라
   한 틱(setTimeout 0)으로는 결과를 보기 전에 판정하게 된다. */
export const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));
