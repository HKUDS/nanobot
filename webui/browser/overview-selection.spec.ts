import { expect, test } from "@playwright/test";

test("centers a legible checkmark in the overview selector on hover and after selection", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=new-chat-skeleton&overview");
  const select = page.getByRole("button", { name: "Select: Example thread" });
  const ring = select.locator("span");
  const mark = ring.locator("svg path");

  async function expectCenteredCheckmark() {
    await expect(async () => {
      const circle = (await ring.boundingBox())!;
      const tick = (await mark.boundingBox())!;
      expect(tick.width).toBeGreaterThanOrEqual(circle.width / 2);
      expect(Math.abs(tick.x + tick.width / 2 - circle.x - circle.width / 2)).toBeLessThan(0.5);
      expect(Math.abs(tick.y + tick.height / 2 - circle.y - circle.height / 2)).toBeLessThan(0.5);
    }).toPass({ timeout: 2000 });
  }

  await select.hover();
  await expectCenteredCheckmark();
  await select.click();
  await page.mouse.move(0, 0);
  await expect(select).toHaveAttribute("aria-pressed", "true");
  await expectCenteredCheckmark();
});
