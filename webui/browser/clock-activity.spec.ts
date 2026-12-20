import { expect, test } from "@playwright/test";

test.use({ timezoneId: "Asia/Shanghai" });

for (const width of [1280, 360]) {
  test(`renders custom clock icon, local time, wait states, and live header at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await page.goto("/browser/fixture.html?case=clock-activity&mode=timeline&theme=dark&lang=en");

    const region = page.getByRole("region", { name: "Clock activity" });
    const clockRows = region.locator('[data-testid="activity-line"]:has([data-icon="clock-activity"])');
    await expect(clockRows).toHaveCount(4);

    await expect(clockRows.nth(0)).toContainText("Checked time");
    await expect(clockRows.nth(0)).toContainText("17:52:12");
    await expect(clockRows.nth(0).locator('[data-icon="clock-activity"]')).toHaveAttribute("data-clock-mode", "read");

    await expect(clockRows.nth(1)).toContainText("Waited");
    await expect(clockRows.nth(1)).toContainText("30s");
    await expect(clockRows.nth(1)).not.toContainText("17:52:42");

    await expect(clockRows.nth(2)).toContainText("Wait interrupted");
    await expect(clockRows.nth(2)).toContainText("8s");
    await expect(clockRows.nth(2).locator('[data-icon="clock-activity"]')).toHaveAttribute("data-clock-state", "woken");

    await expect(clockRows.nth(3)).toContainText("Wait failed");
    await expect(clockRows.nth(3).locator('[data-icon="clock-activity"]')).toHaveAttribute("data-clock-state", "error");

    // Clock icons align flush with sibling rows (Read, Searched, $)
    const alignment = await region.evaluate((el) => {
      const readLine = Array.from(el.querySelectorAll<HTMLElement>('[data-testid="activity-line"]'))
        .find((line) => line.textContent?.includes("Read"));
      const readLeft = readLine?.firstElementChild?.getBoundingClientRect().left ?? 0;
      const icons = Array.from(el.querySelectorAll<SVGSVGElement>('[data-icon="clock-activity"]'));
      return { readLeft, maxDrift: Math.max(...icons.map((svg) => Math.abs(svg.getBoundingClientRect().left - readLeft))) };
    });
    expect(alignment.readLeft).toBeGreaterThan(0);
    expect(alignment.maxDrift).toBeLessThanOrEqual(0.5);

    await page.getByRole("button", { name: "waiting-live", exact: true }).click();
    await expect(region.locator(".activity-shell-trigger")).toContainText("Waiting");
    await expect(clockRows.first()).toContainText("30s");
    await expect(clockRows.first()).toContainText("left");
    await expect(clockRows.first().locator('[data-icon="clock-activity"]')).toHaveAttribute("data-clock-state", "running");

    await page.getByRole("button", { name: "collapsed-wait", exact: true }).click();
    await expect(region.locator(".activity-shell-trigger")).toHaveAccessibleName(/^Waiting/);
    await expect(region.getByTestId("latest-activity-wheel")).toContainText("left");
    await expect(region.getByTestId("latest-activity-wheel")).not.toContainText("Waiting");

    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });
}
