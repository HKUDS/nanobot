import { expect, test } from "@playwright/test";

test("the narrow trigger detail preserves the message and copies the command", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/browser/fixture.html?case=local-trigger&lang=zh-CN");
  const dialog = page.getByRole("dialog", { name: "Release monitor" });
  await expect(dialog.getByText("最近收到的消息")).toBeVisible();
  await expect(dialog.getByText("**Deploy #42** finished", { exact: false })).toBeVisible();
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await page.evaluate(() => navigator.clipboard.writeText("old clipboard"));
  await dialog.getByRole("button", { name: "复制", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
    `nanobot --home '/tmp/team workspace' trigger trg_release "message"`,
  );
});
