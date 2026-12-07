import { expect, test } from "@playwright/test";

test("the home mark stays visible and in place when switching themes", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    localStorage.setItem("nanobot.locale", "en");
    localStorage.setItem("nanobot-webui.theme", "light");
  });
  await page.goto("/browser/fixture.html?case=theme-toggle");
  const logo = page.getByRole("button", { name: "Home", exact: true }).locator("img");
  await expect(logo).toBeVisible();
  const before = await logo.boundingBox();
  await page.getByTestId("topbar-global-menu").click();
  await page.getByRole("menuitem", { name: "Switch to dark mode" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(logo).toHaveAttribute("src", "/brand/nanobot_mark.svg");
  await expect(logo).toHaveCSS("opacity", "1");
  await expect.poll(() => logo.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(759);
  expect(await logo.boundingBox()).toEqual(before);
});
