import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startStaticServer } from "./static-server-safe.mjs";
import { buildDist, CONFIG } from "./rendered-index-_harness.mjs";
import { uiSlugs } from "../scripts/tc-config.mjs";

/* 설정 값(기관 꾸밈)을 채운 실제 빌드 결과를 띄운다 — deploy/index.html 은 예시 값 원본이다(test/rendered-index-_harness.mjs). */
const built = buildDist();
process.on("exit", built.cleanup);
const ROOT = built.dist;
/* ★ 2026-10-29 보안검토 1-5 — 127.0.0.1 전용 · 디코딩 실패 400 · ROOT 밖 403. test/static-server-safe.mjs 공용. */
const server = await startStaticServer(ROOT);
const port = server.address().port;
const browser = await chromium.launch();

try {
  /* 꾸밈을 받는 기관 주소는 설정(운영 config/deploy.json, 없으면 예시)에서 읽는다 — 공개본에서도 같은 시험이 돈다. */
  const ROUTES = uiSlugs(CONFIG).map(s => "/" + s);
  const cases = ROUTES.flatMap(route =>
    [{ width: 640, height: 1000 }, { width: 1280, height: 800 }].map(viewport => ({ route, viewport }))
  );
  for (const { route, viewport } of cases) {
    const label = `${route} ${viewport.width}x${viewport.height}`;
    const context = await browser.newContext({ viewport, locale: "ko-KR", reducedMotion: "reduce" });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}${route}?demo=1`, { waitUntil: "domcontentloaded" });
    const intro = page.locator("#entryNotebook .intro-cover");
    if (await intro.count()) {
      await intro.click();
      await page.waitForSelector("#entryNotebook", { state: "detached" });
    }
    await page.waitForSelector("#askBtn", { state: "visible" });

    const layout = await page.evaluate(() => {
      const visible = element => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return style.display !== "none" && !element.closest("[hidden]") && rect.width > 0 && rect.height > 0;
      };
      const topbar = document.querySelector(".notebook-top");
      const help = document.getElementById("uiHelp");
      const ask = document.getElementById("askBtn");
      const askMark = document.getElementById("askMark");
      const cover = document.querySelector(".cover");
      const wrap = document.querySelector(".wrap");
      const logo = document.querySelector(".notebook-footer .brand-lockup");
      const mark = logo.querySelector(".ringmark");
      const wordmark = logo.querySelector(".brandmark");
      const topRect = topbar.getBoundingClientRect();
      const askRect = ask.getBoundingClientRect();
      const coverRect = cover.getBoundingClientRect();
      const logoRect = logo.getBoundingClientRect();
      const markRect = mark.getBoundingClientRect();
      const wordmarkRect = wordmark.getBoundingClientRect();
      const circleRects = [...mark.querySelectorAll("i")].map(circle => circle.getBoundingClientRect());
      ask.focus();
      help.focus();
      return {
        tenant: document.documentElement.dataset.tenantUi,
        visibleQuestionButtons: [...document.querySelectorAll("button")].filter(button => visible(button) && button.textContent.trim() === "?").length,
        helpHidden: !visible(help) && getComputedStyle(help).display === "none",
        helpFocusable: document.activeElement === help,
        askRightGap: topRect.right - askRect.right - parseFloat(getComputedStyle(topbar).paddingRight || "0"),
        askInViewport: askRect.left >= 0 && askRect.right <= innerWidth,
        askVisible: visible(ask),
        askText: document.getElementById("lxAsk").textContent.trim(),
        askMarkHidden: !visible(askMark),
        noHorizontalOverflow: document.documentElement.scrollWidth <= innerWidth + 1,
        logoCentered: Math.abs((logoRect.left + logoRect.width / 2) - (coverRect.left + coverRect.width / 2)) <= 2,
        markAligned: Math.abs((markRect.top + markRect.height / 2) - (wordmarkRect.top + wordmarkRect.height / 2)) <= 3,
        circlesAligned: circleRects.length === 2 && circleRects.every(rect => Math.abs((rect.top + rect.height / 2) - (markRect.top + markRect.height / 2)) <= 2),
        frameInsetHidden: getComputedStyle(wrap, "::before").display === "none",
        coverShadowRemoved: getComputedStyle(cover).boxShadow === "none",
      };
    });

    assert.equal(layout.tenant, route.slice(1), `${label}: route selects its tenant styles`);
    assert.equal(layout.visibleQuestionButtons, 0, `${label}: no standalone question-mark button is visible`);
    assert.equal(layout.helpHidden, true, `${label}: public help switch is hidden`);
    assert.equal(layout.helpFocusable, false, `${label}: hidden help switch cannot receive focus`);
    assert.equal(layout.askVisible, true, `${label}: connect CTA remains visible`);
    assert.ok(Math.abs(layout.askRightGap) <= 2, `${label}: connect CTA is flush to the topbar right inset (${JSON.stringify(layout)})`);
    assert.equal(layout.askInViewport, true, `${label}: connect CTA stays inside the viewport`);
    assert.equal(layout.askText, "연결할까요?", `${label}: CTA retains its punctuation`);
    assert.equal(layout.askMarkHidden, true, `${label}: decorative question mark is hidden`);
    assert.equal(layout.noHorizontalOverflow, true, `${label}: notebook has no horizontal overflow`);
    assert.equal(layout.logoCentered, true, `${label}: footer logo lockup remains centered`);
    assert.equal(layout.markAligned, true, `${label}: circle mark and wordmark align vertically`);
    assert.equal(layout.circlesAligned, true, `${label}: both logo circles align within the mark`);
    assert.equal(layout.frameInsetHidden, true, `${label}: decorative inner frame line is removed`);
    assert.equal(layout.coverShadowRemoved, true, `${label}: extra cover shadow is removed`);
    await page.close();
    await context.close();
  }
  console.log(`Public notebook layout passed at ${ROUTES.join(" and ")}, ` + "640x1000 and 1280x800.");
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
