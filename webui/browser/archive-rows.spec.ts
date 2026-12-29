import { expect, test, type Page } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

async function verifyRowScrollAndDrafting(page: Page, touch: boolean) {
  await installArchiveCatalog(page, 30);
  await page.goto("/#/overview");
  const panel = page.getByTestId("mission-control-glass-panel");
  const rows = page.getByTestId("mission-control-scrollport");
  const composer = page.getByTestId("thread-composer-motion");
  const input = composer.locator("textarea");
  await expect(rows.getByText("Draft 20", { exact: true })).toBeAttached();
  await page.evaluate(() => document.fonts.ready);
  const initial = (await composer.boundingBox())!;
  const top = (await panel.boundingBox())!.y;
  if (touch) {
    expect(top).toBeLessThan(initial.y);
    expect(initial.y + initial.height).toBeGreaterThan(800);
  } else {
    expect(top).toBeGreaterThan(initial.y + initial.height);
  }
  await rows.hover({ position: { x: 20, y: 40 } });
  await page.mouse.wheel(0, 180);
  await expect.poll(() => rows.evaluate(el => el.scrollTop)).toBeGreaterThan(170);
  expect((await composer.boundingBox())!.y).toBeCloseTo(initial.y);
  expect((await panel.boundingBox())!.y).toBeCloseTo(top);
  await input.focus();
  if (touch) await page.setViewportSize({ width: 390, height: 440 });
  await expect(panel).toBeVisible();
  const send = composer.locator(".composer-primary-action");
  await expect(send).toBeInViewport({ ratio: 1 });
  const sendY = (await send.boundingBox())!.y;
  await input.fill("Draft");
  await expect(panel).toBeHidden();
  await expect(input).toBeFocused();
  expect((await send.boundingBox())!.y).toBeCloseTo(sendY);
  if (touch) {
    await input.fill("A paragraph\n".repeat(20));
    expect((await send.boundingBox())!.y).toBeCloseTo(sendY);
    await expect(send).toBeInViewport({ ratio: 1 });
  }
  await input.fill("");
  await expect(panel).toBeVisible();
  expect(await rows.evaluate(el => el.scrollTop)).toBeGreaterThan(170);
  const expand = panel.getByRole("button", { name: "Expand Topics" });
  if (touch) await expand.tap();
  else await expand.click();
  await expect(input).toBeHidden();
  await expect(panel).toBeInViewport({ ratio: 1 });
  if (!touch) await page.mouse.move(0, 0);
  const collapse = panel.getByRole("button", { name: "Collapse Topics" });
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(collapse).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.keyboard.press("Escape");
  await expect(input).toBeVisible();
  await input.fill("Keep this draft");
  await expect(panel).toBeHidden();
  await page.getByTestId("topbar-overview-button").click();
  await panel.getByRole("button", { name: "Collapse Topics" }).click();
  await expect(input).toHaveValue("Keep this draft");
  await expect(input).toBeVisible();
}

async function verifyGrowShrinkAnimation(page: Page) {
  const panel = page.getByTestId("mission-control-glass-panel");
  await expect(panel.getByRole("button", { name: "Expand Topics" })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const toggle = () => panel.evaluate(async node => {
    const button = node.querySelector<HTMLButtonElement>("header button[aria-expanded]:not([aria-haspopup])")!;
    const measure = () => ({
      top: node.getBoundingClientRect().top,
      height: node.getBoundingClientRect().height,
      button: button.getBoundingClientRect().height,
    });
    const before = measure();
    button.click();
    await new Promise(requestAnimationFrame);
    const animations = node.getAnimations();
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = Number(animation.effect!.getComputedTiming().endTime) / 2;
    }
    const middle = measure();
    for (const animation of animations) animation.finish();
    return { before, middle, after: measure() };
  });
  for (const direction of [1, -1]) {
    const { before, middle, after } = await toggle();
    expect(direction * (middle.height - before.height)).toBeGreaterThan(1);
    expect(direction * (after.height - middle.height)).toBeGreaterThan(1);
    expect(direction * (before.top - middle.top)).toBeGreaterThan(1);
    expect(direction * (middle.top - after.top)).toBeGreaterThan(1);
    expect(middle.button).toBeCloseTo(before.button);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { middle, after } = await toggle();
  expect(middle).toEqual(after);
  // Collapse back so caller stays on resting overview state
  await toggle();
  await page.emulateMedia({ reducedMotion: "no-preference" });
}

test("desktop overview topics handle menus, keyboard nav, hover/archive actions, Undo, animations, and hit areas", async ({ context }) => {
  test.setTimeout(120_000);

  // Page 1: menu alignment, hover actions, Home keyboard nav, grow/shrink animation, topbar Undo, full-row hit area
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.clock.setFixedTime(new Date("2026-01-01T10:14:00Z"));
      await installArchiveCatalog(page);
      await page.goto("/#/overview");

      // Overview menu stays aligned with resting edge during press
      const more = page.getByTestId("mission-control-more-menu");
      const menu = page.getByRole("menu");
      await more.hover();
      const right = await more.evaluate(el => el.getBoundingClientRect().right);
      await page.mouse.down();
      await expect(menu).toHaveCSS("opacity", "1");
      expect(await menu.evaluate(el => el.getBoundingClientRect().right)).toBe(right);
      await page.mouse.up();
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);

      // Hover actions take clicks where timestamp was
      await page.getByRole("button", { name: "Check the illustrations", exact: true }).hover();
      const hoverActions = page.getByRole("button", { name: "Topic actions for Check the illustrations" });
      await expect.poll(() => hoverActions.evaluate(el => getComputedStyle(el.parentElement!).opacity)).toBe("1");
      await hoverActions.click();
      await expect(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
      await expect(menu).toHaveCSS("opacity", "1");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);

      // Home reaches first topic and actions without tabbing through composer
      const first = page.locator("[data-mission-session-row]").first();
      await expect(first).toBeVisible();
      await page.getByTestId("topbar-overview-button").press("ArrowDown");
      await expect(first).toBeFocused();
      await page.keyboard.press("Tab");
      const firstArchive = page.getByRole("button", { name: "Archive: Review the outline" });
      await expect(firstArchive).toBeFocused();
      const firstActions = page.getByRole("button", { name: "Topic actions for Review the outline" });
      let steps = 1;
      while (steps < 5 && !(await firstActions.evaluate(node => node === document.activeElement))) {
        await page.keyboard.press("Tab");
        steps++;
      }
      await expect(firstActions).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("menuitem", { name: "Archive", exact: true })).toBeVisible();
      await expect(menu).toHaveCSS("opacity", "1");
      await page.keyboard.press("Escape");
      await expect(firstActions).toBeFocused();
      for (let i = 0; i < steps; i++) await page.keyboard.press("Shift+Tab");
      await expect(first).toBeFocused();

      // Topics grows and shrinks without stretching its rows
      await verifyGrowShrinkAnimation(page);

      // Undo returns to the topic archived from the top bar
      await page.getByRole("button", { name: "Review the outline", exact: true }).click();
      await expect(page).toHaveURL(/sample-0$/);
      const topicUrl = page.url();
      const topBarMore = page.getByTestId("topbar-global-menu");
      const archiveSession = menu.getByRole("menuitem", { name: "Archive session", exact: true });
      await topBarMore.click();
      await archiveSession.click();
      await expect(page).toHaveURL(/#\/overview$/);
      await page.getByRole("button", { name: "Undo", exact: true }).click();
      await expect(page).toHaveURL(topicUrl);
      await topBarMore.click();
      await expect(archiveSession).toBeVisible();
      await page.keyboard.press("Escape");

      // Full row height opens or selects the topic
      await page.getByTestId("topbar-overview-button").click();
      await expect(page).toHaveURL(/#\/overview$/);
      const row = page.locator('[data-archive-row="websocket:sample-1"]');
      const select = page.getByRole("button", { name: "Select: Check the illustrations" });
      const hit = (y: number) => row.click({ position: { x: 64, y } });
      await select.click();
      await expect(select).toHaveAttribute("aria-pressed", "true");
      await hit((await row.boundingBox())!.height - 4);
      await expect(select).toHaveAttribute("aria-pressed", "false");
      await hit(4);
      await expect(page).toHaveURL(/#\/chat\/websocket%3Asample-1$/);
    } finally {
      await page.close();
    }
  }

  // Page 2: archived row actions do not cover project name at 1440px and narrow 360px
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__archiveSeed")) {
          sessionStorage.setItem("__archiveSeed", "1");
          localStorage.clear();
        }
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.clock.setFixedTime(new Date("2026-01-01T10:06:00Z"));
      const { archiveRequests } = await installArchiveCatalog(page, 0, true);
      await page.goto("/#/overview");
      await page.getByTestId("mission-control-more-menu").click();
      await page.getByTestId("mission-control-archived-toggle").click();

      for (const [id, title, project] of [
        [0, "Review the outline", "Field guide"],
        [1, "Check the illustrations", "Topics"],
      ] as const) {
        const row = page.locator(`[data-archive-row="websocket:sample-${id}"]`);
        const label = row.getByText(project, { exact: true });
        const restore = row.getByRole("button", { name: `Restore: ${title}` });
        const checkLayout = async () => {
          await expect.poll(() => restore.evaluate(el => getComputedStyle(el.parentElement!).opacity)).toBe("1");
          const [nameBox, actionBox] = await Promise.all([label.boundingBox(), restore.boundingBox()]);
          expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(actionBox!.x);
        };

        await row.hover();
        await checkLayout();
        await page.mouse.move(0, 0);
        await row.locator(":scope > button").focus();
        await checkLayout();
        await page.keyboard.press("Tab");
        await expect(restore).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(row).toHaveCount(0);
        await expect.poll(() => archiveRequests).toContainEqual({ keys: [`websocket:sample-${id}`], archived: false });
      }

      // Narrow 360px screen: long archived project name fits beside actions
      await page.setViewportSize({ width: 360, height: 800 });
      const longRow = page.locator('[data-archive-row="websocket:sample-4"]');
      const project = longRow.getByText("A very long project name for archive layout", { exact: true });
      const restore = longRow.getByRole("button", { name: "Restore: Choose a cover" });
      await longRow.hover();
      const [nameBox, actionBox] = await Promise.all([project.boundingBox(), restore.boundingBox()]);
      expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(actionBox!.x);
      expect(await project.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
      await restore.click();
      await expect(longRow).toHaveCount(0);
    } finally {
      await page.close();
    }
  }

  // Page 3: desktop 30-row scroll and drafting position restore
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__archiveSeed")) {
          sessionStorage.setItem("__archiveSeed", "1");
          localStorage.clear();
        }
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await verifyRowScrollAndDrafting(page, false);
    } finally {
      await page.close();
    }
  }

  // Page 4: archiving settles only siblings across motion preferences (normal & reduced on same warm page)
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__archiveSeed")) {
          sessionStorage.setItem("__archiveSeed", "1");
          localStorage.clear();
        }
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await installArchiveCatalog(page);
      await page.goto("/#/overview");
      const row = (i: number) => page.locator(`[data-mission-session-row="websocket:sample-${i}"]`);
      for (const reduced of [false, true]) {
        await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
        await row(1).focus();
        await page.keyboard.press("Shift+Tab");
        const select = page.getByRole("button", { name: "Select: Check the illustrations" });
        await expect(select).toBeFocused();
        const marker = select.locator(":scope > span");
        expect(await marker.evaluate(el => {
          const style = getComputedStyle(el);
          return style.boxShadow !== "none" && !/(all|box-shadow)/.test(style.transitionProperty);
        })).toBe(true);
        await page.keyboard.press("Tab");
        await expect(row(1)).toBeFocused();
        const sample = await row(1).evaluateHandle(archived => {
          const result = { moving: null as string[] | null };
          const observer = new MutationObserver(() => {
            if (archived.isConnected) return;
            observer.disconnect();
            result.moving = [...document.querySelectorAll("li")].filter(li => li.getAnimations().length)
              .map(li => li.querySelector<HTMLElement>("[data-mission-session-row]")?.dataset.missionSessionRow ?? "");
          });
          observer.observe(archived.closest("ul")!, { childList: true });
          return result;
        });
        await page.keyboard.press("e");
        await expect(row(1)).toHaveCount(1);
        await expect(row(1)).toBeFocused();
        const archiveButton = page.getByRole("button", { name: "Archive: Check the illustrations" });
        await archiveButton.focus();
        await page.keyboard.press("Enter");
        await expect(row(1)).toHaveCount(0);
        await expect.poll(() => sample.evaluate(result => result.moving)).toEqual(reduced ? [] : ["websocket:sample-2", "websocket:sample-3"]);
        await sample.dispose();
        await expect(row(2)).toBeFocused();
        await page.keyboard.press("j");
        await expect(row(3)).toBeFocused();
        await page.getByRole("button", { name: "Undo", exact: true }).click();
        await expect(row(1)).toBeVisible();
      }
    } finally {
      await page.close();
    }
  }
});

test.describe("touch topic actions", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: "block" });

  test("touch overview handles narrow batch bar, grow/shrink, full-row tap, archived layout, toolbar Undo, and scrolling", async ({ context }) => {
    test.setTimeout(120_000);

    // Page 1: narrow 320px batch actions, 390px grow/shrink animation, and full-row tap
    {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width: 320, height: 640 });
        await installArchiveCatalog(page);
        await page.goto("/#/overview");
        await page.getByRole("button", { name: "Select: Check the illustrations" }).tap();
        await page.getByRole("button", { name: "Select: Review the outline" }).tap();

        const bar = page.getByTestId("mission-control-batch-bar");
        expect(await bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
        const actions = bar.getByRole("button");
        expect(await actions.evaluateAll(buttons => new Set(buttons.map(b => b.getBoundingClientRect().top)).size)).toBe(1);
        for (const name of ["Select all", "Archive", "Delete", "Clear selection"]) {
          await expect(bar.getByRole("button", { name, exact: true }).locator("svg")).toBeInViewport({ ratio: 1 });
        }
        await bar.getByRole("button", { name: "Select all" }).tap();
        const clear = bar.getByRole("button", { name: "Clear", exact: true });
        await expect(clear).toBeVisible();
        await expect.poll(() => clear.evaluate(button => button.getAnimations().length)).toBe(0);
        await expect(clear).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await bar.getByRole("button", { name: "Clear selection" }).tap();
        await expect(bar).toBeHidden();

        // Grow/shrink animation at 390x844
        await page.setViewportSize({ width: 390, height: 844 });
        await verifyGrowShrinkAnimation(page);

        // Full row height opens or selects the topic with touch
        const row = page.locator('[data-archive-row="websocket:sample-1"]');
        const select = page.getByRole("button", { name: "Select: Check the illustrations" });
        const hit = (y: number) => row.tap({ position: { x: 64, y } });
        await select.click();
        await expect(select).toHaveAttribute("aria-pressed", "true");
        await hit((await row.boundingBox())!.height - 4);
        await expect(select).toHaveAttribute("aria-pressed", "false");
        await hit(4);
        await expect(page).toHaveURL(/#\/chat\/websocket%3Asample-1$/);
      } finally {
        await page.close();
      }
    }

    // Page 2: long archived project name clear of restore action at 360x800
    {
      const page = await context.newPage();
      try {
        await page.addInitScript(() => {
          if (!sessionStorage.getItem("__archiveTouchSeed")) {
            sessionStorage.setItem("__archiveTouchSeed", "1");
            localStorage.clear();
          }
        });
        await page.setViewportSize({ width: 360, height: 800 });
        const { archiveRequests } = await installArchiveCatalog(page, 0, true);
        await page.goto("/#/overview");
        await page.getByTestId("mission-control-more-menu").tap();
        await page.getByTestId("mission-control-archived-toggle").tap();
        const row = page.locator('[data-archive-row="websocket:sample-4"]');
        const project = row.getByText("A very long project name for archive layout", { exact: true });
        const restore = row.getByRole("button", { name: "Restore: Choose a cover" });
        const [nameBox, actionBox] = await Promise.all([project.boundingBox(), restore.boundingBox()]);
        expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(actionBox!.x);
        expect(await project.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
        await restore.tap();
        await expect(row).toHaveCount(0);
        await expect.poll(() => archiveRequests).toContainEqual({ keys: ["websocket:sample-4"], archived: false });
      } finally {
        await page.close();
      }
    }

    // Page 3: touch 30-row scroll and drafting position restore
    {
      const page = await context.newPage();
      try {
        await page.addInitScript(() => {
          if (!sessionStorage.getItem("__archiveTouchSeed")) {
            sessionStorage.setItem("__archiveTouchSeed", "1");
            localStorage.clear();
          }
        });
        await verifyRowScrollAndDrafting(page, true);
      } finally {
        await page.close();
      }
    }

    // Page 4: mobile toolbar stays usable between archive and Undo (uses context clock, run last)
    {
      const page = await context.newPage();
      try {
        await page.addInitScript(() => {
          if (!sessionStorage.getItem("__archiveTouchSeed")) {
            sessionStorage.setItem("__archiveTouchSeed", "1");
            localStorage.clear();
          }
        });
        await page.clock.install();
        await installArchiveCatalog(page);
        await page.goto("/#/overview");
        const title = "Check the illustrations";
        const topic = page.getByRole("button", { name: title, exact: true });
        await page.getByRole("button", { name: `Topic actions for ${title}` }).tap();
        await page.getByRole("menuitem", { name: "Archive", exact: true }).tap();
        await expect(topic).toHaveCount(0);
        const topbar = (await page.getByTestId("workspace-top-bar").boundingBox())!;
        const toast = page.locator(".toast-card").filter({ hasText: title });
        expect((await toast.boundingBox())!.y).toBeGreaterThanOrEqual(topbar.y + topbar.height);
        await page.getByTestId("topbar-global-menu").tap();
        await page.getByRole("menuitem").first().tap({ trial: true });
        await page.clock.fastForward(9_000);
        await page.keyboard.press("Escape");
        await toast.getByRole("button", { name: "Undo", exact: true }).tap();
        await expect(topic).toBeVisible();
      } finally {
        await page.close();
      }
    }
  });
});
