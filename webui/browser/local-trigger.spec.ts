import { expect, test } from "@playwright/test";

const TRIGGER_COMMAND = `nanobot trigger trg_release --workspace "/tmp/team's workspace" "message"`;
const MULTILINE_MESSAGE = "**Deploy #42** finished\nCheck [release notes](https://example.invalid/42)\n- status: ok";

for (const theme of ["light", "dark"] as const) {
  for (const width of [1280, 390]) {
    test(`local trigger toast, history replay, and detail dialog fit cleanly at ${width}px in ${theme}`, async ({ page, context }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.setViewportSize({ width, height: 844 });
      await page.addInitScript((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
      await page.goto("/browser/fixture.html?case=local-trigger");

      // History replay must not show a toast, submitted named /trigger input, or persistent receipt/blank assistant row.
      await expect(page.locator(".toast-card")).toHaveCount(0);
      await expect(page.getByText("/trigger Release monitor")).toHaveCount(0);
      await expect(page.getByText(/decoy-command/)).toHaveCount(0);
      await expect(page.getByText(/nanobot trigger/)).toHaveCount(0);
      await expect(page.locator("[data-assistant-message]")).toHaveCount(3);
      await expect(page.getByText("/trigger", { exact: true })).toBeVisible();
      await expect(page.getByText("Usage: /trigger <name>")).toBeVisible();
      await expect(page.getByText(/Switched model preset to/)).toBeVisible();
      await expect(page.locator("strong", { hasText: "Normal reply" })).toBeVisible();

      // Replay the native actionable creation toast on demand.
      await page.getByRole("button", { name: "Replay trigger toast" }).click();
      const toast = page.locator(".toast-card");
      await expect(toast).toHaveCount(1);
      await expect(toast).toHaveAttribute("data-toast-tone", "success");
      const status = toast.getByRole("status");
      await expect(status).toHaveText("Trigger created: Release monitor");
      await expect(status.locator("span")).toHaveCount(1);
      await expect(toast.getByText(/nanobot trigger/)).toHaveCount(0);
      const copyButton = toast.getByRole("button", { name: "Copy command" });
      await expect(copyButton).toBeVisible();

      const toastGeometry = await toast.evaluate((card) => {
        const rect = card.getBoundingClientRect();
        return {
          fitsViewport: rect.left >= 0 && rect.right <= window.innerWidth + 1,
          pageOverflows: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      expect(toastGeometry.fitsViewport).toBe(true);
      expect(toastGeometry.pageOverflows).toBe(false);

      await copyButton.click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(TRIGGER_COMMAND);
      await expect(page.locator(".toast-card")).toHaveCount(1);
      await expect(page.locator(".toast-card")).toHaveAttribute("data-toast-tone", "success");
      await expect(page.locator(".toast-card").getByRole("status")).toHaveText("Copied");

      // Empty trigger detail dialog shows empty state instead of command as message.
      await page.getByRole("button", { name: "Open empty trigger" }).click();
      const emptyDialog = page.getByRole("dialog", { name: "Release monitor" });
      await expect(emptyDialog).toBeVisible();
      await expect(emptyDialog.getByText("Latest message")).toBeVisible();
      await expect(emptyDialog.locator("[data-trigger-message-empty]")).toHaveText("No message received yet");
      await expect(emptyDialog.locator("[data-trigger-command] code")).toHaveText(TRIGGER_COMMAND);
      expect(await emptyDialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      await emptyDialog.getByRole("button", { name: "Copy" }).click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(TRIGGER_COMMAND);
      await page.keyboard.press("Escape");
      await expect(emptyDialog).toBeHidden();

      // Populated trigger detail dialog emphasizes verbatim multiline message before the command.
      await page.getByRole("button", { name: "Open populated trigger" }).click();
      const populatedDialog = page.getByRole("dialog", { name: "Deploy watcher" });
      await expect(populatedDialog).toBeVisible();
      const preview = populatedDialog.locator("[data-trigger-message-preview] p");
      await expect(preview).toHaveText(MULTILINE_MESSAGE);
      expect(await preview.locator("strong, a, ul").count()).toBe(0);
      const geometry = await populatedDialog.evaluate((dialog) => {
        const messageBox = dialog.querySelector<HTMLElement>("[data-trigger-latest-message]")!.getBoundingClientRect();
        const commandBox = dialog.querySelector<HTMLElement>("[data-trigger-command]")!.getBoundingClientRect();
        const text = dialog.querySelector<HTMLElement>("[data-trigger-message-preview] p")!;
        const lineHeight = parseFloat(getComputedStyle(text).lineHeight);
        return {
          messageAboveCommand: messageBox.bottom <= commandBox.top + 1,
          multiline: text.getBoundingClientRect().height > lineHeight * 2,
          overflowsDialog: dialog.scrollWidth > dialog.clientWidth + 1,
        };
      });
      expect(geometry.messageAboveCommand).toBe(true);
      expect(geometry.multiline).toBe(true);
      expect(geometry.overflowsDialog).toBe(false);
    });
  }
}

test("local trigger toast and dialog localize chrome in zh-CN with one uniform interpolated toast message", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/browser/fixture.html?case=local-trigger&lang=zh-CN");

  await expect(page.locator(".toast-card")).toHaveCount(0);
  await page.getByRole("button", { name: "演示触发器创建提示" }).click();
  const toast = page.locator(".toast-card");
  await expect(toast).toHaveCount(1);
  const status = toast.getByRole("status");
  await expect(status).toHaveText("已创建触发器：Release monitor");
  await expect(status.locator("span")).toHaveCount(1);
  await expect(toast.getByText(/nanobot trigger/)).toHaveCount(0);
  await toast.getByRole("button", { name: "复制命令" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(TRIGGER_COMMAND);
  await expect(page.locator(".toast-card").getByRole("status")).toHaveText("已复制");

  await page.getByRole("button", { name: "Open empty trigger" }).click();
  const dialog = page.getByRole("dialog", { name: "Release monitor" });
  await expect(dialog.getByText("最近收到的消息")).toBeVisible();
  await expect(dialog.getByText("尚未收到消息")).toBeVisible();
  await expect(dialog.getByText("命令")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "复制" })).toBeVisible();
});
