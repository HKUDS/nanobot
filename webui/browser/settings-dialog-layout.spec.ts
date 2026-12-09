import { expect, test } from "@playwright/test";

test("an open dialog follows its settings column, including after a closed-window resize", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=settings-interactions");
  // Make the content column visibly off-centre, as it is beside a desktop sidebar.
  await page.locator('[data-settings-section="models"]').evaluate(node => {
    node.closest("main")!.style.marginInlineStart = "14vw";
  });
  await page.getByRole("button", { name: "Configure", exact: true }).first().click();
  const advanced = page.getByRole("button", { name: /Advanced options/ });
  const dialog = page.getByRole("dialog", { name: "Advanced options" });
  const expectCentered = async () => {
    await expect(dialog).toBeVisible();
    await expect.poll(() => dialog.evaluate(node => {
      const anchor = document.querySelector<HTMLElement>('[data-settings-section="models"]')!;
      const rect = anchor.getBoundingClientRect();
      const style = getComputedStyle(anchor);
      const center = (rect.left + parseFloat(style.paddingLeft) + rect.right - parseFloat(style.paddingRight)) / 2;
      const surface = node.getBoundingClientRect();
      return Math.abs(center - (surface.left + surface.right) / 2);
    })).toBeLessThan(1);
  };
  await advanced.click();
  await expectCentered();
  await page.setViewportSize({ width: 910, height: 730 });
  await expectCentered();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.setViewportSize({ width: 1170, height: 800 });
  await advanced.click();
  await expectCentered();
});
