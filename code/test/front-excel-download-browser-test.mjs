/*
 * X1 — 파일 내려받기 단계적 대체를 **실브라우저**에서 본다 (2026-10-13 패치팀 excel-patcher)
 *
 * 왜 실브라우저인가: 공유 시트는 "사용자가 방금 누른 동작"(transient activation) 안에서만 열린다.
 * jsdom 에는 그 개념이 없어, 동의창·서버 갱신 뒤 자격이 끊기는 자리를 흉내만 낼 수 있다.
 * chromium 은 navigator.userActivation 을 실제로 계산하므로 "스크립트가 부른 경우 → [파일 받기] 버튼,
 * 사람이 그 버튼을 누른 경우 → 공유" 를 진짜로 가른다. 아이폰 공유 시트 자체는 chromium 에 없어서
 * navigator.share/canShare 만 스텁한다 — 실기기 확인은 사용자 몫(보고서 체크리스트).
 *
 * 보는 것:
 *  ① PC(기본) → a[download] 로 실제 다운로드가 일어난다 (공유 안 씀)
 *  ② 아이폰 Safari 일반 탭 → 공유 가능해도 a[download] (검수 #3 — 메신저 반출 경로를 줄인다)
 *  ②-b 아이폰 홈 화면 앱 + 공유 가능 + 사람이 누름 → navigator.share 에 xlsx File 이 넘어간다
 *  ③ 아이폰 홈 화면 앱 + 공유 가능 + 스크립트 호출(자격 없음) → "offer" — [파일 받기] 버튼, 누르면 공유
 *     · 막대: z-index < 50(로그인창 아래) · 375px 에서 낮은 높이 · 떠 있는 동안 body 아래 여백 · 닫으면 요소가 사라진다
 *  ④ 아이폰 홈 화면 앱 + 공유 불가 → a[download] + "Safari 에서 열어" 안내
 *  ⑤ 카카오톡 앱 안 브라우저 + 공유 없음 → a[download] + "Chrome 에서 열어" 안내
 *  ⑤-b 아이폰 카카오톡(UA 에 wv 없음, KAKAOTALK) → 공유 가능하면 공유, 없으면 a[download] + "Safari" 안내
 *  ⑥ 안드로이드 크롬(xlsx 공유 불가) → 공유 시도 없이 a[download]
 *
 * playwright 브라우저가 설치돼 있지 않으면 건너뛴다(통과 처리) — npm test 가 환경 때문에 빨개지지 않게.
 * 실행: node test/front-excel-download-browser-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let pw;
try { pw = await import("playwright"); } catch { console.log("playwright 없음 — 건너뜀(통과 처리)"); process.exit(0); }
const { chromium, webkit } = pw;
const pick = [webkit, chromium].find((b) => { try { return fs.existsSync(b.executablePath()); } catch { return false; } });
if (!pick) { console.log("playwright 브라우저 미설치 — 건너뜀(통과 처리)"); process.exit(0); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../deploy");
const html = fs.readFileSync(path.join(ROOT, "index.html"));
const server = http.createServer((req, res) => {
  if (req.url === "/" || req.url.startsWith("/?")) { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(html); }
  /* ★ 2026-10-14 web-adapt — xlsxBlob 은 이제 /tc-xlsx.js(공유 모듈)에 있다. 셸의 한 짝인 tc-sync.js 도 같이 준다. */
  if (req.url === "/tc-xlsx.js" || req.url === "/tc-sync.js" || (IMPL.rust && req.url === "/wasm/tc-web.js")) { res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }); return res.end(fs.readFileSync(path.join(ROOT, req.url.slice(1)))); }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}/`;

let pass = 0, fail = 0;
const ok = (c, m, d = "") => { if (c) { pass++; console.log("  ✓ " + m); } else { fail++; console.log("  ✗ " + m + (d ? "  → " + d : "")); } };
const section = (t) => console.log("\n▌" + t);

const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const KAKAO_UA = "Mozilla/5.0 (Linux; Android 14; SM-S918N Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0 Mobile Safari/537.36 KAKAOTALK 10.8.0";
const IPHONE_KAKAO_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 KAKAOTALK 10.8.0";
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; SM-S918N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";

const browser = await pick.launch();
console.log(`브라우저: ${pick.name()}`);

/* stub: { canShare:true/false/null(없음), standalone:bool } — 페이지 스크립트보다 먼저 건다 */
async function open({ ua, canShare = null, standalone = false, noUserActivation = false } = {}) {
  const ctx = await browser.newContext({ userAgent: ua, acceptDownloads: true });
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());       /* 외부·API 전부 막는다 */
  await ctx.addInitScript(({ canShare, standalone, noUserActivation }) => {
    window.__shared = [];
    const UA0 = navigator.userActivation;   /* 스텁이 판정에 쓰는 진짜 자격 — 앱에서 가려도 여기는 본다 */
    /* Safari 16.3 이하처럼 navigator.userActivation 이 없는 브라우저 흉내 */
    if (noUserActivation) Object.defineProperty(navigator, "userActivation", { value: undefined, configurable: true });
    if (canShare === null) { try { delete Navigator.prototype.share; delete Navigator.prototype.canShare; } catch {}
      Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
      Object.defineProperty(navigator, "canShare", { value: undefined, configurable: true });
    } else {
      Object.defineProperty(navigator, "canShare", { value: (d) => canShare && !!(d && d.files && d.files.length), configurable: true });
      Object.defineProperty(navigator, "share", { configurable: true, value: async (d) => {
        /* 실제 브라우저처럼 — 사람이 방금 누른 동작 안이 아니면 거부한다 */
        if (!UA0.isActive) throw new DOMException("no activation", "NotAllowedError");
        const f = d.files[0];
        window.__shared.push({ name: f.name, type: f.type, size: f.size, isFile: f instanceof File });
      } });
    }
    if (standalone) Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
  }, { canShare, standalone, noUserActivation });
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => typeof window.downloadBlob === "function");
  /* 사람이 누를 버튼 — 누르면 downloadBlob 을 부르고 결과를 남긴다 */
  await page.evaluate(() => {
    /* 첫 화면의 노트 표지는 관리 화면에 들어가면 닫힌다 — 여기서는 걷어 내 막대가 실제로 눌리는 상태를 만든다 */
    const cover = document.getElementById("entryNotebook"); if (cover) cover.remove();
    const b = document.createElement("button");
    b.id = "__go"; b.textContent = "go"; b.style.cssText = "position:fixed;top:0;left:0;z-index:99999";
    b.onclick = () => { window.__how = downloadBlob(xlsxBlob([{ name: "출결", rows: [["이름"], ["김민수"]] }]), "테스트.xlsx"); };
    document.body.appendChild(b);
  });
  return { ctx, page };
}

section("① PC 크롬(기본) — a[download] 로 실제 내려받는다");
{
  const { ctx, page } = await open({});
  const dl = page.waitForEvent("download", { timeout: 5000 }).catch(() => null);
  await page.click("#__go");
  const d = await dl;
  ok(!!d && d.suggestedFilename() === "테스트.xlsx", "★ 다운로드 이벤트 · 파일명 그대로", d && d.suggestedFilename());
  ok(await page.evaluate(() => window.__how) === "download", "돌려준 경로 = download");
  ok(await page.evaluate(() => !document.getElementById("dlOffer")), "안내 막대 없음");
  await ctx.close();
}

section("② 아이폰 Safari 일반 탭 — 공유가 되더라도 a[download] 를 쓴다(검수 #3)");
{
  const { ctx, page } = await open({ ua: IPHONE_UA, canShare: true });
  const dl = page.waitForEvent("download", { timeout: 5000 }).catch(() => null);
  await page.click("#__go");
  ok(!!(await dl), "★ 다운로드 이벤트");
  ok(await page.evaluate(() => window.__how) === "download", "★ 경로 = download", await page.evaluate(() => window.__how));
  ok((await page.evaluate(() => window.__shared.length)) === 0, "공유 창을 열지 않았다");
  ok(await page.evaluate(() => dlWillShare()) === false, "동의창에 공유 주의 문구를 넣지 않는다(dlWillShare=false)");
  await ctx.close();
}

section("②-b 아이폰 홈 화면 앱 + 공유 가능 + 사람이 누름 → 공유 시트");
{
  const { ctx, page } = await open({ ua: IPHONE_UA, canShare: true, standalone: true });
  const dl = page.waitForEvent("download", { timeout: 1500 }).catch(() => null);
  await page.click("#__go");
  await page.waitForTimeout(200);
  const shared = await page.evaluate(() => window.__shared);
  ok(await page.evaluate(() => window.__how) === "share", "★ 경로 = share");
  ok(shared.length === 1 && shared[0].isFile && shared[0].name === "테스트.xlsx" && /spreadsheetml/.test(shared[0].type) && shared[0].size > 100,
     "★ navigator.share 에 xlsx File(이름·형식·크기) 이 넘어갔다", JSON.stringify(shared));
  ok(!(await dl), "a[download] 는 쓰지 않았다");
  ok(await page.evaluate(() => dlWillShare() && /메신저로 보내지 마십시오/.test(DL_SHARE_NOTE)), "★ 동의창에 \"메신저로 보내지 마십시오\" 를 넣는다(dlWillShare=true)");
  await ctx.close();
}

section("③ 홈 화면 앱 + 자격 없음 → [파일 받기] 막대 (z-index·높이·여백·닫기)");
{
  const { ctx, page } = await open({ ua: IPHONE_UA, canShare: true, standalone: true });
  const pb0 = await page.evaluate(() => getComputedStyle(document.body).paddingBottom);
  /* playwright 의 evaluate 는 사용자 동작으로 친다 — 크롬의 자격 유효시간(약 5초)이 지난 뒤에 부른다. */
  await page.evaluate(() => { setTimeout(() => { window.__how = downloadBlob(xlsxBlob([{ name: "출결", rows: [["이름"]] }]), "늦은.xlsx"); }, 5300); });
  await page.waitForFunction(() => window.__how, null, { timeout: 10000 });
  ok(await page.evaluate(() => window.__how) === "offer", "★ 자격이 끊긴 뒤 호출이면 억지로 열지 않고 offer", await page.evaluate(() => window.__how));
  ok(await page.isVisible("#dlOfferGo"), "[파일 받기] 버튼이 보인다");
  const z = await page.evaluate(() => Number(getComputedStyle(document.getElementById("dlOffer")).zIndex));
  ok(z < 50, "★ z-index 가 로그인창(.gate 50) 아래", String(z));
  const box = await page.locator("#dlOffer").boundingBox();
  ok(box && box.height <= 64 && box.x >= 0 && box.x + box.width <= 375, "★ 375px 에서 한 줄 높이(≤64px)·가로 넘침 없음", JSON.stringify(box));
  const pbOpen = await page.evaluate(() => parseFloat(getComputedStyle(document.body).paddingBottom));
  ok(box && pbOpen >= box.height, "★ 떠 있는 동안 body 아래 여백 ≥ 막대 높이", `${pbOpen} vs ${box && box.height}`);
  await page.click("#dlOfferX");
  ok(await page.evaluate(() => document.getElementById("dlOffer") === null), "★ 닫으면 #dlOffer 가 DOM 에서 사라진다");
  ok((await page.locator("#dlOffer").count()) === 0 && (await page.locator("#dlOffer").boundingBox().catch(() => null)) === null, "★ 빈 상자도 남지 않는다(boundingBox 없음)");
  ok(await page.evaluate(() => getComputedStyle(document.body).paddingBottom) === pb0, "★ body 여백 원복", pb0);

  /* 다시 띄우고 [파일 받기] → 공유 성공 → 사라진다 */
  await page.evaluate(() => { setTimeout(() => { window.__how2 = downloadBlob(xlsxBlob([{ name: "출결", rows: [["이름"]] }]), "늦은.xlsx"); }, 5300); });
  await page.waitForFunction(() => window.__how2, null, { timeout: 10000 });
  await page.click("#dlOfferGo");
  await page.waitForTimeout(200);
  const shared = await page.evaluate(() => window.__shared);
  ok(shared.length === 1 && shared[0].name === "늦은.xlsx", "★ 사람이 버튼을 누르면 공유된다(새 자격)", JSON.stringify(shared));
  ok(await page.evaluate(() => document.getElementById("dlOffer") === null), "★ 공유 뒤 막대가 DOM 에서 사라진다");
  ok(await page.evaluate(() => getComputedStyle(document.body).paddingBottom) === pb0, "공유 뒤 body 여백 원복");
  await ctx.close();
}

section("③-b userActivation 이 없는 Safari(16.3 이하) — 공유가 NotAllowedError 면 [파일 받기] 로 물러선다");
{
  const { ctx, page } = await open({ ua: IPHONE_UA, canShare: true, standalone: true, noUserActivation: true });
  await page.evaluate(() => { setTimeout(() => { window.__how = downloadBlob(xlsxBlob([{ name: "출결", rows: [["이름"]] }]), "늦은2.xlsx"); }, 5300); });
  await page.waitForFunction(() => window.__how, null, { timeout: 10000 });
  await page.waitForSelector("#dlOfferGo", { timeout: 3000 }).catch(() => null);
  ok(await page.isVisible("#dlOfferGo"), "★ 거부되면 [파일 받기] 버튼이 뜬다");
  await page.click("#dlOfferGo").catch(() => {});
  await page.waitForTimeout(200);
  const shared = await page.evaluate(() => window.__shared);
  ok(shared.length === 1 && shared[0].name === "늦은2.xlsx", "버튼을 누르면 공유된다", JSON.stringify(shared));
  await ctx.close();
}

section("④ 아이폰 홈 화면 앱 + 공유 불가 → a[download] + Safari 안내");
{
  const { ctx, page } = await open({ ua: IPHONE_UA, canShare: false, standalone: true });
  await page.click("#__go");
  ok(await page.evaluate(() => window.__how) === "download-warn", "경로 = download-warn");
  const t = await page.textContent("#dlOfferMsg").catch(() => "");
  ok(/Safari/.test(t), "★ \"Safari 에서 열어\" 안내", t);
  await ctx.close();
}

section("⑤ 안드로이드 카카오톡(wv) + 공유 없음 → a[download] + Chrome 안내");
{
  const { ctx, page } = await open({ ua: KAKAO_UA, canShare: null });
  await page.click("#__go");
  ok(await page.evaluate(() => window.__how) === "download-warn", "경로 = download-warn");
  const t = await page.textContent("#dlOfferMsg").catch(() => "");
  ok(/Chrome/.test(t), "★ \"Chrome 에서 열어\" 안내", t);
  await ctx.close();
}

section("⑤-b 아이폰 카카오톡(wv 없음 · KAKAOTALK)");
{
  let { ctx, page } = await open({ ua: IPHONE_KAKAO_UA, canShare: true });
  await page.click("#__go");
  await page.waitForTimeout(200);
  ok(await page.evaluate(() => window.__how) === "share" && (await page.evaluate(() => window.__shared.length)) === 1, "★ 공유 가능하면 공유 시트");
  await ctx.close();
  ({ ctx, page } = await open({ ua: IPHONE_KAKAO_UA, canShare: null }));
  await page.click("#__go");
  ok(await page.evaluate(() => window.__how) === "download-warn", "★ 공유 없으면 download-warn");
  const t = await page.textContent("#dlOfferMsg").catch(() => "");
  ok(/Safari/.test(t), "★ 아이폰이므로 \"Safari 에서 열어\" 안내", t);
  await ctx.close();
}

section("⑥ 안드로이드 크롬(브라우저 탭) — 공유를 시도하지 않고 내려받는다");
{
  const { ctx, page } = await open({ ua: ANDROID_UA, canShare: false });
  const dl = page.waitForEvent("download", { timeout: 5000 }).catch(() => null);
  await page.click("#__go");
  ok(!!(await dl), "다운로드 이벤트");
  ok(await page.evaluate(() => window.__how) === "download", "경로 = download");
  await ctx.close();
}

await browser.close();
server.close();
console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail === 0 ? 0 : 1);
