import { expect, test } from "@playwright/test";

const fixture = "/browser/fixture.html?case=settings-interactions";

for (const blockWorkers of [false, true]) {
  test(`manual timezone search works with ${blockWorkers ? "workers blocked" : "normal browser policy"}`, async ({ page }) => {
    if (blockWorkers) {
      await page.route("**/browser/fixture.html*", async route => {
        const response = await route.fetch();
        await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": "worker-src 'none'" } });
      });
    }
    // This fixture shows the real System form already set to a manual timezone.
    await page.addInitScript(() => localStorage.setItem("nanobot.locale", "zh-CN"));
    await page.goto("/browser/fixture.html?case=idle-compaction");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    const picker = page.locator('button[id="runtime-agents.defaults.timezone"]');
    await picker.click();
    const input = page.getByRole("combobox", { name: "搜索", exact: true });
    const zone = "Asia/Shanghai";
    const name = await page.evaluate(zone => new Intl.DateTimeFormat("zh-CN", { timeZone: zone, timeZoneName: "longGeneric" })
      .formatToParts().find(part => part.type === "timeZoneName")!.value, zone);
    for (const term of [name, "UTC+08:00"]) {
      await input.fill(term);
      await expect(page.getByRole("option").filter({ hasText: zone })).toBeVisible();
      await expect(page.getByRole("option").filter({ hasText: "America/Chicago" })).toHaveCount(0);
    }
    await input.fill(zone);
    await input.press("Enter");
    await expect(picker).toHaveText(zone);
    await expect(picker).toBeFocused();
  });
}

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
