import { expect, test } from "@playwright/test";

const FIXTURE_URL = "/browser/fixture.html?case=trajectory-growth";

test("progressively grows trunk, parallel forks, and branch merges without re-animating on layout resize", async ({ page }) => {
  await page.setViewportSize({ width: 680, height: 580 });
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.goto(FIXTURE_URL);

  const stage = page.getByTestId("trajectory-capture-stage");
  const next = page.getByRole("button", { name: "Next", exact: true });
  const svg = stage.getByTestId("trajectory-graph-svg");
  const settled = (selector: string) =>
    svg.locator(selector).evaluateAll((els) => els.every((el) => el.getAnimations().length === 0));

  await expect(svg).toBeVisible();
  await expect.poll(() => settled('[data-trajectory-stroke="trunk"]')).toBe(true);

  // Stage 0 -> 1: live trunk append animates only the new span (0 < offset < total).
  const trunkGrowth = await page.evaluate(async () => {
    const btn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Next") as HTMLButtonElement;
    const beforeLen = (document.querySelector('[data-trajectory-stroke="trunk"]') as SVGPathElement).getTotalLength();
    btn.click();
    await new Promise(requestAnimationFrame);
    const trunk = document.querySelector('[data-trajectory-stroke="trunk"]') as SVGPathElement;
    return {
      beforeLen,
      afterLen: trunk.getTotalLength(),
      offset: parseFloat(getComputedStyle(trunk).strokeDashoffset || "0"),
      animCount: trunk.getAnimations().length,
    };
  });
  expect(trunkGrowth.afterLen).toBeGreaterThan(trunkGrowth.beforeLen);
  expect(trunkGrowth.animCount).toBeGreaterThan(0);
  expect(trunkGrowth.offset).toBeGreaterThan(0);
  expect(trunkGrowth.offset).toBeLessThan(trunkGrowth.afterLen);
  await expect.poll(() => settled('[data-trajectory-stroke="trunk"]')).toBe(true);

  // Stage 2 -> 3: parallel fork strands animate progressively; stage 3 -> 4 merges outer strand from fork prefix.
  await next.click();
  await expect.poll(() => settled('[data-trajectory-stroke="trunk"]')).toBe(true);
  await next.click();
  await expect(svg.locator('[data-trajectory-stroke="parallel"]')).toHaveCount(2);
  await expect.poll(() => settled('[data-trajectory-stroke="parallel"]')).toBe(true);

  const outerMerge = await page.evaluate(async () => {
    const btn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Next") as HTMLButtonElement;
    const outer = document.querySelectorAll<SVGPathElement>('[data-trajectory-stroke="parallel"]')[1];
    const forkLen = outer.getTotalLength();
    btn.click();
    await new Promise(requestAnimationFrame);
    return {
      forkLen,
      mergedLen: outer.getTotalLength(),
      offset: parseFloat(getComputedStyle(outer).strokeDashoffset || "0"),
      animCount: outer.getAnimations().length,
    };
  });
  expect(outerMerge.mergedLen).toBeGreaterThan(outerMerge.forkLen);
  expect(outerMerge.animCount).toBeGreaterThan(0);
  expect(outerMerge.offset).toBeGreaterThan(0);
  expect(outerMerge.offset).toBeLessThan(outerMerge.mergedLen - outerMerge.forkLen * 0.5);

  // Layout-only resize (expanding terminal drawer) keeps settled strokes idle.
  await page.getByRole("button", { name: "Final", exact: true }).click();
  await expect.poll(() => settled("[data-trajectory-stroke]")).toBe(true);
  const heightBefore = Number(await svg.getAttribute("height"));
  await stage.locator("[data-trajectory-command]").filter({ hasText: "bun run typecheck" }).first().click();
  await expect(stage.getByTestId("trajectory-terminal-drawer")).toBeVisible();
  await expect.poll(async () => Number(await svg.getAttribute("height"))).toBeGreaterThan(heightBefore + 20);
  expect(await settled("[data-trajectory-stroke]")).toBe(true);
});

test("honors prefers-reduced-motion with immediate settled strokes", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.goto(FIXTURE_URL);
  const svg = page.getByTestId("trajectory-capture-stage").getByTestId("trajectory-graph-svg");
  await expect(svg).toBeVisible();
  await page.getByRole("button", { name: "Next", exact: true }).click({ clickCount: 3 });
  await expect(page.getByTestId("growth-stage-label")).toHaveText("stage 3/14");
  const animCounts = await svg.locator("[data-trajectory-stroke]").evaluateAll((els) => els.map((el) => el.getAnimations().length));
  expect(animCounts.length).toBeGreaterThan(1);
  expect(animCounts.every((count) => count === 0)).toBe(true);
});
