import { expect, test, type Page } from "@playwright/test";

const fixture = "/browser/fixture.html?case=queued-guidance";
const storageKey = "nanobot.webui.composerQueuedGuidance.v1:queued-fixture";

async function queue(page: Page, text = "Confirm this instruction") {
  const input = page.getByRole("textbox", { name: "Message input", exact: true });
  await input.fill(text);
  await input.press("Enter");
  await expect(page.getByRole("group", { name: "Waiting to send" })).toContainText(text);
}

test("queued drafts follow persistence, keyboard, topic-switch, history, and legacy delivery rules", async ({ context }) => {
  const withFreshPage = async (fn: (page: Page) => Promise<void>) => {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__queuedSeed")) {
          sessionStorage.setItem("__queuedSeed", "1");
          localStorage.clear();
        }
      });
      await fn(page);
    } finally {
      await page.close();
    }
  };

  await withFreshPage(async (page) => {
    await page.goto(fixture);
    await queue(page);
    await page.goto(`${fixture}&complete`);
    await expect(page.getByRole("group", { name: "Waiting to send" })).toContainText("Confirm this instruction");
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await page.getByRole("textbox", { name: "Message input", exact: true }).press("Enter");
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await expect(page.getByRole("group", { name: "Waiting to send" })).toContainText("Confirm this instruction");
    await page.getByRole("button", { name: "Send now", exact: true }).click();
    await expect(page.getByLabel("Submitted messages")).toHaveText('[{"text":"Confirm this instruction"}]');
    await expect(page.getByRole("group", { name: "Waiting to send" })).toHaveCount(0);
  });

  await withFreshPage(async (page) => {
    await page.goto(fixture);
    await queue(page);
    const input = page.getByRole("textbox", { name: "Message input", exact: true });
    await input.press("Shift+Tab");
    await expect(input).not.toBeFocused();
    await page.keyboard.press("Tab");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await input.press("Enter");
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await expect(page.getByRole("group", { name: "Waiting to send" })).toContainText("Confirm this instruction");
    await page.getByRole("button", { name: "Send now", exact: true }).click();
    await expect(page.getByLabel("Submitted messages")).toHaveText('[{"text":"Confirm this instruction","options":{"continueActiveTurn":true}}]');
    await expect(page.getByRole("group", { name: "Waiting to send" })).toHaveCount(0);
  });

  await withFreshPage(async (page) => {
    await page.goto(fixture);
    await queue(page);
    const input = page.getByRole("textbox", { name: "Message input", exact: true });
    await input.press("Shift+Enter");
    await expect(input).toHaveValue("\n");
    await input.press("Enter");
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await expect(page.getByRole("group", { name: "Waiting to send" })).toContainText("Confirm this instruction");
    await input.press("x");
    await input.press("Backspace");
    await input.press("Backspace");
    await expect(input).toHaveValue("");
    await input.press("Enter");
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await page.getByRole("button", { name: "Send now", exact: true }).click();
    await expect(page.getByLabel("Submitted messages")).toHaveText('[{"text":"Confirm this instruction","options":{"continueActiveTurn":true}}]');
    await expect(page.getByRole("group", { name: "Waiting to send" })).toHaveCount(0);
  });

  await withFreshPage(async (page) => {
    await page.goto(fixture);
    await queue(page);
    await page.getByRole("button", { name: "Switch topic" }).click();
    await page.getByRole("button", { name: "Switch topic" }).click();
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await page.getByRole("textbox", { name: "Message input", exact: true }).press("Enter");
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await page.getByRole("button", { name: "Send now", exact: true }).click();
    await expect(page.getByLabel("Submitted messages")).toHaveText('[{"text":"Confirm this instruction","options":{"continueActiveTurn":true}}]');
    await expect(page.getByRole("group", { name: "Waiting to send" })).toHaveCount(0);
  });

  await withFreshPage(async (page) => {
    await page.goto(fixture);
    await queue(page, "First queued task");
    await queue(page, "Second queued task");
    const items = page.getByTestId("queued-prompt-item");
    await expect(items).toHaveCount(2);
    const input = page.getByRole("textbox", { name: "Message input", exact: true });
    await input.fill("Active draft stays intact");
    await expect(page.getByRole("button", { name: "Stop response", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Queue for next turn", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Send into current turn", exact: true })).toBeVisible();
    await items.first().getByRole("button", { name: "Edit message", exact: true }).click();
    const inlineEditor = items.first().getByRole("textbox", { name: "Edit message", exact: true });
    await inlineEditor.fill("First queued task edited");
    await items.first().getByRole("button", { name: "Save", exact: true }).click();
    await expect(items.first()).toContainText("First queued task edited");
    await expect(items.nth(1)).toContainText("Second queued task");
    await expect(input).toHaveValue("Active draft stays intact");
    await items.nth(1).getByRole("button", { name: "Delete message", exact: true }).click();
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText("First queued task edited");
    await page.getByRole("button", { name: "Stop response", exact: true }).click();
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await expect(input).toHaveValue("Active draft stays intact");
    await expect(page.getByText("Paused")).toBeVisible();
  });

  await withFreshPage(async (page) => {
    await page.goto(fixture);
    await queue(page);
    await page.getByRole("button", { name: "Switch topic" }).click();
    await page.getByRole("button", { name: "Complete original reply" }).click();
    await page.getByRole("button", { name: "Switch topic" }).click();
    await expect(page.getByLabel("Submitted messages")).toHaveText('[{"text":"Confirm this instruction"}]');
    await expect(page.getByRole("group", { name: "Waiting to send" })).toHaveCount(0);
  });

  await withFreshPage(async (page) => {
    await page.goto(fixture);
    await queue(page);
    await page.goto("about:blank");
    await page.goBack();
    await page.getByRole("button", { name: "Complete original reply" }).click();
    await expect(page.getByRole("group", { name: "Waiting to send" })).toContainText("Confirm this instruction");
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await page.getByRole("button", { name: "Send now", exact: true }).click();
    await expect(page.getByLabel("Submitted messages")).toHaveText('[{"text":"Confirm this instruction"}]');
  });

  await withFreshPage(async (page) => {
    await page.goto(fixture);
    const draft = {
      id: "queued-prompt-1792147773397-1", text: "Remember @alpha", autoAfterTurnId: "turn-a",
      quotedContext: "Original quote", sessionMentions: [{ name: "alpha", title: "Alpha", session_key: "websocket:alpha" }],
      images: [{ dataUrl: "data:text/plain;base64,aGVsbG8=", kind: "file", name: "notes.txt" }],
    };
    await page.evaluate(({ key, value }) => localStorage.setItem(key, JSON.stringify([value])), { key: storageKey, value: draft });
    await page.goto(`${fixture}&complete`);
    await expect(page.getByRole("group", { name: "Waiting to send" })).toContainText("Remember @alpha");
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await page.getByRole("button", { name: "Send now", exact: true }).click();
    const sent = JSON.parse(await page.getByLabel("Submitted messages").textContent() ?? "null");
    expect(sent).toEqual([{
      text: draft.text,
      images: [{ media: { data_url: draft.images[0].dataUrl, name: "notes.txt" }, preview: { kind: "file", url: draft.images[0].dataUrl, name: "notes.txt" } }],
      options: { quotedContext: draft.quotedContext, sessionMentions: draft.sessionMentions },
    }]);
  });
});

test.describe("touch queued guidance", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("touch Enter keeps a restored message waiting until Send now is clicked", async ({ page }) => {
    await page.goto(fixture);
    await page.evaluate((key) => localStorage.setItem(key, JSON.stringify([
      { id: "touch-draft", text: "Confirm this instruction", autoPaused: true },
    ])), storageKey);
    await page.reload();
    const input = page.getByRole("textbox", { name: "Message input", exact: true });
    await input.press("Enter");
    await expect(input).toHaveValue("\n");
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    const waiting = page.getByRole("group", { name: "Waiting to send" });
    await expect(waiting).toContainText("Confirm this instruction");
    await expect(waiting.getByText("Paused")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    expect(await waiting.getByText("Waiting to send").evaluate(label => label.scrollWidth <= label.clientWidth)).toBe(true);
    await page.getByRole("button", { name: "Send now", exact: true }).click();
    await expect(page.getByLabel("Submitted messages")).toHaveText('[{"text":"Confirm this instruction","options":{"continueActiveTurn":true}}]');

    await input.fill("Queue from touch");
    await expect(page.getByRole("button", { name: "Stop response", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Queue for next turn", exact: true }).tap();
    await expect(page.getByRole("group", { name: "Waiting to send" })).toContainText("Queue from touch");
    for (const name of ["Edit message", "Delete message"]) {
      const action = page.getByRole("button", { name, exact: true });
      await expect(action.locator("svg")).toBeVisible();
      expect(await action.evaluate(button => {
        const target = button.getBoundingClientRect();
        const icon = button.querySelector("svg")!.getBoundingClientRect();
        return Math.abs((target.left + target.right - icon.left - icon.right) / 2);
      })).toBeLessThan(1);
    }
    await input.fill("Steer from touch");
    await page.getByRole("button", { name: "Send into current turn", exact: true }).tap();
    await expect(page.getByLabel("Submitted messages")).toHaveText(
      '[{"text":"Confirm this instruction","options":{"continueActiveTurn":true}},{"text":"Steer from touch","options":{"continueActiveTurn":true}}]',
    );
    await expect(page.getByRole("group", { name: "Waiting to send" })).toContainText("Queue from touch");
  });
});
