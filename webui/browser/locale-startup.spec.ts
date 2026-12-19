import { expect, test } from "@playwright/test";

test.use({ locale: "zh-CN" });

test("startup follows the browser without saving an automatic preference", async ({ page }) => {
  await page.route("**/webui/bootstrap*", route => route.fulfill({ status: 401 }));
  const expectBrowserLocale = async () => {
    await expect(page.getByRole("button", { name: "连接", exact: true })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    expect(await page.evaluate(() => localStorage.getItem("nanobot.locale"))).toBeNull();
  };
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/src/main.tsx", async route => {
    await pending;
    await route.continue();
  });
  try {
    await page.goto("/", { waitUntil: "commit" });
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.locator("[data-boot-copy]")).toHaveText("正在加载 nanobot");
    release();
    await page.waitForLoadState("domcontentloaded");
    await expectBrowserLocale();
    await page.reload();
    await expectBrowserLocale();
  } finally {
    release();
  }
});
