import { expect, test } from "@playwright/test";

for (const width of [1280, 360]) {
  test(`shows command activity and keeps long check histories inspectable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
    await page.goto("/browser/fixture.html?case=exec-session");
    const activity = page.getByRole("region", { name: "Command activity" });
    await expect(activity).toContainText("$ curl -u •••• https://example.invalid");
    await page.getByRole("button", { name: "running", exact: true }).click();
    await expect(activity).toContainText("$ curl -u •••• https://example.invalid");
    await page.getByRole("button", { name: "input", exact: true }).click();
    await expect(activity).toContainText("Sent input curl -u •••• https://example.invalid");
    await page.getByRole("button", { name: "failed", exact: true }).click();
    await expect(activity).toContainText("$ curl -u •••• https://example.invalid exit 7");
    await page.getByRole("button", { name: "many", exact: true }).click();
    await expect(activity.getByTestId("latest-activity-wheel")).toContainText("$ curl -u •••• https://example.invalid");
    await activity.getByRole("button", { name: /^Running command/ }).click();
    const content = activity.getByTestId("agent-activity-content");
    const scrollport = activity.locator(".trajectory-scrollport").first();
    const disclosure = activity.getByRole("button", { name: "Show 24 earlier checks" });
    await expect(content.getByTestId("activity-line")).toHaveCount(1);
    const initialScrollHeight = await scrollport.evaluate((el) => el.scrollHeight);
    await disclosure.click();
    await expect(content.getByTestId("activity-line")).toHaveCount(25);
    await expect.poll(() => scrollport.evaluate((el) => el.scrollHeight)).toBeGreaterThan(initialScrollHeight + 200);
    await activity.getByRole("button", { name: "Hide 24 earlier checks" }).click();
    await expect(content.getByTestId("activity-line")).toHaveCount(1);
    await expect.poll(() => scrollport.evaluate((el) => {
      const svgHeight = Number(el.querySelector('[data-testid="trajectory-graph-svg"]')?.getAttribute("height") ?? 0);
      const rowsHeight = (el.querySelector(".trajectory-rows-column") as HTMLElement | null)?.offsetHeight ?? 0;
      return {
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        svgMatchesRows: svgHeight > 0 && svgHeight === rowsHeight,
      };
    })).toEqual({
      scrollHeight: initialScrollHeight,
      clientHeight: initialScrollHeight,
      svgMatchesRows: true,
    });
    await expect(activity).not.toContainText("012345abcdef");
    await expect(activity).not.toContainText("private-stdin");
    await expect(activity).not.toContainText("secret-value");
    expect(await activity.innerHTML()).not.toContain("secret-value");
    expect(await activity.innerHTML()).not.toContain("012345abcdef");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });
}
