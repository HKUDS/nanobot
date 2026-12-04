import { expect, test } from "@playwright/test";

const fixture = "/browser/fixture.html?case=settings-interactions";

test.describe("coarse pointer settings controls", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("the outer 23px still belongs to each action and not its neighbor", async ({ page }) => {
    await page.goto(fixture);
    const configure = page.getByRole("button", { name: "Configure", exact: true }).first();
    for (const control of [page.getByRole("button", { name: "Check again" }), page.getByRole("button", { name: "Reading size" }), configure, page.getByRole("switch").first()]) {
      await control.scrollIntoViewIfNeeded();
      expect(await control.evaluate(el => {
        const r = el.getBoundingClientRect();
        return [[23, 0], [-23, 0], [0, 23], [0, -23]].every(([x, y]) => el.contains(document.elementFromPoint(r.x + r.width / 2 + x, r.y + r.height / 2 + y)));
      })).toBe(true);
    }
    const busy = page.getByRole("button", { name: "Busy" });
    await expect(busy).toBeDisabled();
    await expect(busy).toHaveCSS("cursor", "not-allowed");
    expect(Number(await busy.evaluate(el => getComputedStyle(el).opacity))).toBeLessThan(1);
    await configure.tap();
    await expect(page.getByRole("textbox", { name: "Preset name" })).toBeVisible();
  });
});

test("hover waits, remains open over the hint, and focus opens immediately", async ({ page }) => {
  await page.goto(fixture);
  const trigger = page.getByRole("button", { name: "Check again" });
  await expect(trigger).toBeVisible();
  await page.clock.install();
  await trigger.hover();
  await page.clock.fastForward(799);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await page.clock.fastForward(201);
  const content = page.locator('[data-radix-popper-content-wrapper] > [data-state="delayed-open"]');
  await expect(content).toBeVisible();
  await content.hover();
  await page.clock.fastForward(1500);
  await expect(page.getByRole("tooltip")).toHaveText("Check again");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await trigger.focus();
  await expect(trigger).toHaveAttribute("data-state", "instant-open");
});
