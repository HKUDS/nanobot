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

  const [stripe, face] = await logo.evaluate((image) => {
    const img = image as HTMLImageElement;
    const ctx = document.createElement("canvas").getContext("2d")!;
    // Magnify the same strip across the forehead and the face to locate the light/dark split.
    return [200, 350].map((y) => {
      ctx.drawImage(img, img.naturalWidth / 2 - 4, y, 8, 1, 0, 0, 64, 8);
      const row = ctx.getImageData(0, 4, 64, 1).data;
      const midpoint = (row[0] + row[63 * 4]) / 2;
      return row.findIndex((red, i) => i % 4 === 0 && red < midpoint) / 4;
    });
  });
  expect(face).toBeGreaterThan(0);
  expect(Math.abs(stripe - face)).toBeLessThanOrEqual(1);
});
