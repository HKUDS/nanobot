import { expect, test, type Locator } from "@playwright/test";

const fixture = "/browser/fixture.html?case=toast&lang=en&scene=";
const shadowStyle = (card: Locator, property: string) => card.evaluate(
  (element, key) => getComputedStyle(element, "::before").getPropertyValue(key),
  property,
);

async function expectSolidToast(card: Locator) {
  const shadow = await card.evaluate(element => getComputedStyle(element).boxShadow);
  expect(shadow).not.toBe("none");
  expect(shadow).not.toContain("inset");
  await expect(card).toHaveCSS("backdrop-filter", "none");
}

test("toasts honor top-layer alignment, timing tiers, narrow clipping, hover pause, and modal pause", async ({ context }) => {
  // 1. Top-layer layering & pane/dialog horizontal alignment (runs before installing fake clock)
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`${fixture}layering`);
      const centerX = async (loc: Locator) => { const b = (await loc.boundingBox())!; return b.x + b.width / 2; };
      const hitTop = (loc: Locator) => loc.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return Boolean(hit && (el === hit || el.contains(hit)));
      });
      const leftToast = page.locator(".toast-card", { hasText: "Notice left" });
      const rightToast = page.locator(".toast-card", { hasText: "Notice right" });
      expect(Math.abs(await centerX(leftToast) - await centerX(page.getByTestId("pane-left")))).toBeLessThanOrEqual(2);
      expect(Math.abs(await centerX(rightToast) - await centerX(page.getByTestId("pane-right")))).toBeLessThanOrEqual(2);
      await expect(leftToast).toHaveCSS("pointer-events", "auto");
      expect(await hitTop(leftToast)).toBe(true);

      await page.getByRole("button", { name: "Open menu" }).click();
      await expect(page.getByRole("menu")).toBeVisible();
      await expect(leftToast).toBeVisible();

      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Open dialog" }).click();
      const dialog = page.getByRole("dialog", { name: "MCP" });
      const dialogToast = page.locator(".toast-card", { hasText: "Dialog catalog toast" });
      expect(Math.abs(await centerX(dialogToast) - await centerX(dialog))).toBeLessThanOrEqual(2);
      expect((await dialogToast.boundingBox())!.y).toBeLessThan((await dialog.boundingBox())!.y);
      await dialog.getByRole("button", { name: "Notify global" }).click();
      const globalToast = page.locator(".toast-card", { hasText: "Global error" });
      expect(await hitTop(globalToast)).toBe(true);
      await globalToast.getByRole("button", { name: "Retry" }).click();
      await expect(dialog).toBeVisible();
    } finally {
      await page.close();
    }
  }

  // Install fake clock once on the shared context for all timed toast scenarios
  await context.clock.install();

  // 2. Plain feedback expires in short tier while pending delete stays available
  {
    const page = await context.newPage();
    try {
      await page.goto(`${fixture}stack`);
      await page.getByRole("button", { name: "Play timing" }).click();

      const copied = page.locator('[data-toast-tone="success"]');
      const deletion = page.locator('[data-toast-tone="pending"]');
      await expect(copied.getByRole("status")).toHaveText("Copied");
      await expect(deletion.getByText("Research notes")).toBeVisible();
      await expectSolidToast(deletion);
      expect(await shadowStyle(copied, "animation-duration")).toBe("3s");
      expect(await shadowStyle(deletion, "animation-duration")).toBe("8s");
      const { card, sweep } = await deletion.evaluate(element => {
        const outer = getComputedStyle(element);
        const fill = getComputedStyle(element, "::before");
        return { card: [outer.width, outer.height], sweep: [fill.width, fill.height] };
      });
      expect(sweep).toEqual(card);
      await context.clock.runFor(2_000);
      await expect(copied).toBeVisible();
      await context.clock.runFor(1_001);
      await expect(copied).toHaveCount(0);
      await deletion.getByRole("button", { name: "Undo" }).click();
      await expect(page.getByText("Undo applied")).toBeVisible();
      await context.clock.runFor(8_001);
      await expect(page.getByText("Simulated delete committed")).toHaveCount(0);
    } finally {
      await page.close();
    }
  }

  // 3. Long title wraps cleanly across lines without crowding keyboard undo on narrow screen
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 320, height: 650 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(`${fixture}delete&dark&long-title`);
      await page.getByRole("button", { name: "Play timing" }).click();

      const card = page.locator('[data-toast-tone="pending"]');
      const status = card.getByRole("status");
      const undo = card.getByRole("button", { name: "Undo" });
      await expect(status).toContainText("Research notes: cross-platform layout and keyboard accessibility verification");
      await expect(undo).toBeInViewport();
      await expectSolidToast(card);
      const bounds = (await card.boundingBox())!;
      const content = (await status.boundingBox())!;
      const button = (await undo.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(12);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(308);
      expect(bounds.height).toBeGreaterThan(44);
      expect(bounds.height).toBeLessThanOrEqual(96);
      expect(button.x).toBeGreaterThan(content.x + content.width);
      expect(Math.abs((content.y + content.height / 2) - (button.y + button.height / 2))).toBeLessThanOrEqual(1);
      expect(await status.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

      await undo.focus();
      await expect(undo).toBeFocused();
      await context.clock.runFor(8_001);
      await undo.press("Enter");
      await expect(page.getByText("Undo applied")).toBeVisible();
    } finally {
      await page.close();
    }
  }

  // 4. Pending delete waits while hovered and commits after leaving card
  {
    const page = await context.newPage();
    try {
      await page.goto(`${fixture}delete`);
      await page.getByRole("button", { name: "Play timing" }).click();

      const undo = page.getByRole("button", { name: "Undo" });
      const committed = page.getByText("Simulated delete committed");
      const card = page.locator('[data-toast-tone="pending"]');
      await undo.hover();
      await expect.poll(() => shadowStyle(card, "animation-play-state")).toBe("paused");
      expect(await card.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
      await context.clock.runFor(8_001);
      await expect(undo).toBeVisible();
      await expect(committed).toHaveCount(0);

      await page.getByRole("heading", { name: "Toast fixtures" }).hover();
      await expect.poll(() => shadowStyle(card, "animation-play-state")).toBe("running");
      await context.clock.runFor(8_001);
      await expect(committed).toBeVisible();
      await expect(undo).toHaveCount(0);
    } finally {
      await page.close();
    }
  }

  // 5. Modal sheet keeps Undo visible on top layer while pausing its focus-trapped timer
  {
    const page = await context.newPage();
    try {
      await page.goto(`${fixture}delete&modal`);
      await page.getByRole("button", { name: "Play timing" }).click();
      const undo = page.getByRole("button", { name: "Undo" });
      const card = page.locator('[data-toast-tone="pending"]');
      const committed = page.getByText("Simulated delete committed");
      await expect(undo).toBeVisible();
      await context.clock.runFor(3_000);
      await page.getByRole("button", { name: "Open sheet" }).click();
      await expect(page.getByRole("dialog", { name: "Navigation sheet" })).toBeVisible();
      await expect(undo).toBeVisible();
      await expect.poll(() => shadowStyle(card, "animation-play-state")).toBe("paused");
      await context.clock.runFor(8_001);
      await expect(card).toBeVisible();
      await expect(committed).toHaveCount(0);

      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: "Navigation sheet" })).toHaveCount(0);
      await expect(undo).toBeVisible();
      await context.clock.runFor(4_000);
      await expect(undo).toBeVisible();
      await context.clock.runFor(1_100);
      await expect(committed).toBeVisible();
      await expect(undo).toHaveCount(0);
    } finally {
      await page.close();
    }
  }

  // 6. 3s timed details toast pauses while details popover is open, burst stack stays capped, and PersistentToast blocks click-through
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 640, height: 480 });
      await page.goto(`${fixture}details`);
      await page.getByRole("button", { name: "Show details toast" }).click();
      const card = page.locator(".toast-card");
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await expect(page.locator("[data-toast-popover]")).toBeVisible();
      await page.mouse.move(10, 460);
      await expect.poll(() => shadowStyle(card, "animation-play-state")).toBe("paused");
      await context.clock.runFor(4_000);
      await expect(card).toBeVisible();
      await expect(page.locator("[data-toast-popover]")).toBeVisible();
      await expect(page.getByText("Details toast expired")).toHaveCount(0);

      await page.mouse.click(10, 460);
      await expect(page.locator("[data-toast-popover]")).toHaveCount(0);
      await expect.poll(() => shadowStyle(card, "animation-play-state")).toBe("running");
      await context.clock.runFor(3_100);
      await expect(card).toHaveCount(0);
      await expect(page.getByText("Details toast expired")).toBeVisible();

      await page.goto(`${fixture}burst`);
      await page.getByRole("button", { name: "Burst toasts" }).click();
      await expect(page.locator(".toast-card")).toHaveCount(3);
      const viewportBox = (await page.locator("[data-toast-viewport]").boundingBox())!;
      expect(viewportBox.height).toBeLessThanOrEqual(240);

      await page.goto(`${fixture}clickthrough`);
      const persistent = page.locator(".toast-card");
      await expect(persistent).toHaveCSS("pointer-events", "auto");
      const cardBox = (await persistent.boundingBox())!;
      await page.mouse.click(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
      await page.getByRole("button", { name: /Outside control/ }).click();
      await expect(page.getByTestId("clickthrough-summary")).toHaveText("Underlying clicks: 0, Outside clicks: 1");
    } finally {
      await page.close();
    }
  }
});
