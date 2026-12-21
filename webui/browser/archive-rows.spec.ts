import { expect, test } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

test("Undo returns to the topic archived from the top bar", async ({ page }) => {
  await installArchiveCatalog(page);
  await page.goto("/#/overview");
  await page.getByRole("button", { name: "Review the outline", exact: true }).click();
  await expect(page).toHaveURL(/sample-0$/);
  const topic = page.url();
  await page.getByTestId("topbar-done-button").click();
  await expect(page).toHaveURL(/#\/overview$/);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page).toHaveURL(topic);
  await expect(page.getByTestId("topbar-done-button")).toBeVisible();
});

test.describe("touch topic actions", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: "block" });

  test("keeps batch actions in one row of named icons on narrow screens", async ({ page }) => {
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
  });

  test("keeps a long archived project name clear of the restore action", async ({ page }) => {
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
  });

  test("keeps the mobile toolbar usable between archive and Undo", async ({ page }) => {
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
  });
});

for (const touch of [false, true]) {
  test.describe(`topic hit area (touch=${touch})`, () => {
    test.use({ hasTouch: touch, viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 } });

    test("scrolls only the topic rows and restores their position after drafting", async ({ page }) => {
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
    });

    test("Topics grows and shrinks without stretching its rows", async ({ page }) => {
      await installArchiveCatalog(page);
      await page.goto("/#/overview");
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
    });

    test("the title opens or selects the topic across the full row height", async ({ page }) => {
      await installArchiveCatalog(page);
      await page.goto("/#/overview");
      const row = page.locator('[data-archive-row="websocket:sample-1"]');
      const select = page.getByRole("button", { name: "Select: Check the illustrations" });
      const hit = (y: number) => {
        const position = { x: 64, y };
        return touch ? row.tap({ position }) : row.click({ position });
      };
      await select.click();
      await expect(select).toHaveAttribute("aria-pressed", "true");
      await hit((await row.boundingBox())!.height - 4);
      await expect(select).toHaveAttribute("aria-pressed", "false");
      await hit(4);
      await expect(page).toHaveURL(/#\/chat\/websocket%3Asample-1$/);
    });
  });
}

test("the overview menu stays aligned with the button's resting edge during a press", async ({ page }) => {
  await installArchiveCatalog(page);
  await page.goto("/#/overview");
  const more = page.getByTestId("mission-control-more-menu");
  const menu = page.getByRole("menu");
  await more.hover();
  const right = await more.evaluate(el => el.getBoundingClientRect().right);
  await page.mouse.down();
  await expect(menu).toHaveCSS("opacity", "1");
  expect(await menu.evaluate(el => el.getBoundingClientRect().right)).toBe(right);
  await page.mouse.up();
});

test("archived row actions do not cover the project name on hover or focus", async ({ page }) => {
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
});

test("long archived project names fit beside the actions on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await installArchiveCatalog(page, 0, true);
  await page.goto("/#/overview");
  await page.getByTestId("mission-control-more-menu").click();
  await page.getByTestId("mission-control-archived-toggle").click();
  const row = page.locator('[data-archive-row="websocket:sample-4"]');
  const project = row.getByText("A very long project name for archive layout", { exact: true });
  const restore = row.getByRole("button", { name: "Restore: Choose a cover" });
  await row.hover();
  const [nameBox, actionBox] = await Promise.all([project.boundingBox(), restore.boundingBox()]);
  expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(actionBox!.x);
  expect(await project.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  await restore.click();
  await expect(row).toHaveCount(0);
});

test("a topic's hover actions take clicks where its timestamp was", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-01-01T10:14:00Z"));
  await installArchiveCatalog(page);
  await page.goto("/#/overview");
  await page.getByRole("button", { name: "Check the illustrations", exact: true }).hover();
  const actions = page.getByRole("button", { name: "Topic actions for Check the illustrations" });
  await expect.poll(() => actions.evaluate(el => getComputedStyle(el.parentElement!).opacity)).toBe("1");
  await actions.click();
  await expect(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
});

test("Home reaches the first topic and its actions without tabbing through the composer", async ({ page }) => {
  await installArchiveCatalog(page);
  await page.goto("/#/overview");
  const first = page.locator("[data-mission-session-row]").first();
  await expect(first).toBeVisible();
  await page.getByTestId("topbar-overview-button").press("ArrowDown");
  await expect(first).toBeFocused();
  await page.keyboard.press("Tab");
  const actions = page.getByRole("button", { name: "Topic actions for Review the outline" });
  await expect(actions).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Archive", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(first).toBeFocused();
});

for (const reduced of [false, true]) {
  test(`archiving settles only siblings and leaves keyboard and Undo available (reduce=${reduced})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
    await installArchiveCatalog(page);
    await page.goto("/#/overview");
    const row = (i: number) => page.locator(`[data-mission-session-row="websocket:sample-${i}"]`);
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
    await expect(row(1)).toHaveCount(0);
    await expect.poll(() => sample.evaluate(result => result.moving)).toEqual(reduced ? [] : ["websocket:sample-2", "websocket:sample-3"]);
    await sample.dispose();
    await expect(row(2)).toBeFocused();
    await page.keyboard.press("j");
    await expect(row(3)).toBeFocused();
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(row(1)).toBeVisible();
  });
}
