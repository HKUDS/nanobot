import { expect, test, type Page } from "@playwright/test";

const fixture = "/browser/fixture.html?case=queued-guidance";
const storageKey = "nanobot.webui.composerQueuedGuidance.v1:queued-fixture";

async function queue(page: Page, text = "Confirm this instruction") {
  const input = page.getByRole("textbox", { name: "Message input", exact: true });
  await input.fill(text);
  await input.press("Enter");
  await expect(page.getByRole("group", { name: "Waiting to send" })).toContainText(text);
}

async function confirmWaitingMessage(page: Page) {
  await page.getByRole("textbox", { name: "Message input", exact: true }).press("Enter");
  await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
  await page.getByRole("button", { name: "Send now", exact: true }).click();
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
    await confirmWaitingMessage(page);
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
    await confirmWaitingMessage(page);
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
    await confirmWaitingMessage(page);
    await expect(page.getByLabel("Submitted messages")).toHaveText('[{"text":"Confirm this instruction","options":{"continueActiveTurn":true}}]');
    await expect(page.getByRole("group", { name: "Waiting to send" })).toHaveCount(0);
  });

  await withFreshPage(async (page) => {
    await page.goto(fixture);
    await queue(page);
    await page.getByRole("button", { name: "Switch topic" }).click();
    await page.getByRole("button", { name: "Switch topic" }).click();
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await confirmWaitingMessage(page);
    await expect(page.getByLabel("Submitted messages")).toHaveText('[{"text":"Confirm this instruction","options":{"continueActiveTurn":true}}]');
    await expect(page.getByRole("group", { name: "Waiting to send" })).toHaveCount(0);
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

  test("taps merge follow-ups and touch Enter keeps a restored message waiting", async ({ page }) => {
    await page.goto(fixture);
    const input = page.getByRole("textbox", { name: "Message input", exact: true });
    for (const text of ["First", "Second"]) {
      await input.fill(text);
      await page.getByRole("button", { name: "Queue for next turn" }).tap();
      await expect(input).toHaveValue("");
      await expect(page.getByRole("button", { name: "Stop response" })).toBeVisible();
    }
    await expect(page.getByRole("group", { name: "Waiting to send" })).toContainText("First Second");
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await page.getByRole("button", { name: "Complete original reply" }).click();
    await expect(page.getByLabel("Submitted messages")).toHaveText(JSON.stringify([{ text: "First\nSecond" }]));
    await page.evaluate((key) => localStorage.setItem(key, JSON.stringify([
      { id: "touch-draft", text: "Confirm this instruction", autoPaused: true },
    ])), storageKey);
    await page.reload();
    await input.press("Enter");
    await expect(input).toHaveValue("\n");
    await expect(page.getByLabel("Submitted messages")).toHaveText("[]");
    await expect(page.getByRole("group", { name: "Waiting to send" })).toContainText("Confirm this instruction");
    await page.getByRole("button", { name: "Send now", exact: true }).click();
    await expect(page.getByLabel("Submitted messages")).toHaveText('[{"text":"Confirm this instruction","options":{"continueActiveTurn":true}}]');
  });
});
