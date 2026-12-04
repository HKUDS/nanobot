import { expect, test } from "@playwright/test";

const TRIGGER_COMMAND = `nanobot trigger trg_release --workspace "/tmp/team's workspace" "message"`;
const MULTILINE_MESSAGE = "**Deploy #42** finished\nCheck [release notes](https://example.invalid/42)\n- status: ok";

for (const theme of ["light", "dark"] as const) {
  for (const width of [1280, 390]) {
    test(`local trigger receipt and detail dialog fit cleanly at ${width}px in ${theme}`, async ({ page, context }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.setViewportSize({ width, height: 844 });
      await page.addInitScript((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
      await page.goto("/browser/fixture.html?case=local-trigger");

      const receipt = page.locator("[data-trigger-receipt]");
      await expect(receipt).toHaveCount(1);
      await expect(receipt).toBeVisible();
      await expect(receipt.getByText("Trigger created")).toBeVisible();
      await expect(receipt.getByText("Release monitor")).toBeVisible();
      await expect(receipt.getByText(/nanobot trigger/)).toHaveCount(0);
      await expect(receipt.locator("pre, code")).toHaveCount(0);
      await expect(receipt.getByText(/decoy-command/)).toHaveCount(0);

      // /model and ordinary assistant Markdown messages keep their normal rendering.
      await expect(page.getByText(/Switched model preset to/)).toBeVisible();
      await expect(page.locator("strong", { hasText: "Normal reply" })).toBeVisible();

      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      await receipt.getByRole("button", { name: "Copy command" }).click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(TRIGGER_COMMAND);
      await expect(receipt.getByRole("button", { name: "Copied" })).toBeVisible();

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

test("local trigger surfaces localize chrome while keeping names, messages, and commands verbatim", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto("/browser/fixture.html?case=local-trigger&lang=zh-CN");

  const receipt = page.locator("[data-trigger-receipt]");
  await expect(receipt.getByText("已创建触发器")).toBeVisible();
  await expect(receipt.getByText("Release monitor")).toBeVisible();
  await expect(receipt.getByRole("button", { name: "复制命令" })).toBeVisible();
  await expect(receipt.getByText(/nanobot trigger/)).toHaveCount(0);
  await expect(receipt.locator("pre, code")).toHaveCount(0);

  await page.getByRole("button", { name: "Open empty trigger" }).click();
  const dialog = page.getByRole("dialog", { name: "Release monitor" });
  await expect(dialog.getByText("最近收到的消息")).toBeVisible();
  await expect(dialog.getByText("尚未收到消息")).toBeVisible();
  await expect(dialog.getByText("命令")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "复制" })).toBeVisible();
});
