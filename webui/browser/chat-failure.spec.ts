import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

async function openChatFailure(page: Page, query = "") {
  await page.goto(`/browser/fixture.html?case=chat-failure${query}`);
  // The fixture imports its components and initializes i18n before React mounts.
  await page.getByRole("main").waitFor({ state: "visible" });
}

test("recovery toasts preserve drafts, promote provider settings, and show diagnostics across viewports", async ({ context }) => {
  const continuationPage = await context.newPage();
  try {
    await continuationPage.setViewportSize({ width: 390, height: 844 });
    await continuationPage.addInitScript(() => localStorage.setItem("nanobot.locale", "zh-CN"));
    await openChatFailure(continuationPage, "&notice=recovery&reason=empty_final_response_length");
    const toast = continuationPage.getByRole("main").locator('[data-toast-viewport="thread"] .toast-card[data-toast-timed="false"]');
    await expect(toast).toContainText("输出上限");
    const input = continuationPage.getByRole("textbox");
    await input.fill("保留草稿");
    await toast.getByRole("button", { name: "继续" }).click();
    await expect(continuationPage.getByLabel("Fixture action")).toHaveText("continued");
    await expect(toast).toBeHidden();
    await expect(input).toHaveValue("保留草稿");
  } finally {
    await continuationPage.close();
  }

  for (const width of [390, 1440]) {
    const authPage = await context.newPage();
    try {
      await authPage.setViewportSize({ width, height: 844 });
      await authPage.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await openChatFailure(authPage, "&notice=recovery");
      const toast = authPage.locator(".toast-card");
      await expect(toast).toContainText("Model provider authorization failed");
      const settingsButton = toast.getByRole("button", { name: /settings/i });
      await expect(settingsButton).toBeInViewport({ ratio: 1 });
      await toast.getByRole("button", { name: /details/i }).click();
      const dialog = authPage.getByRole("dialog");
      await expect(dialog).toBeInViewport({ ratio: 1 });
      await expect(dialog).toContainText("OpenAI");
      await expect(dialog).toContainText("openai/gpt-4o");
      await expect(dialog).toContainText("401 Incorrect API key provided");
      const toastBox = (await toast.boundingBox())!;
      const dialogBox = (await dialog.boundingBox())!;
      expect(Math.abs((dialogBox.x + dialogBox.width / 2) - (toastBox.x + toastBox.width / 2))).toBeLessThan(2);
      expect(dialogBox.y).toBeGreaterThanOrEqual(toastBox.y + toastBox.height);
      await settingsButton.click();
      await expect(authPage.getByLabel("Fixture action")).toHaveText("settings");
    } finally {
      await authPage.close();
    }
  }
});

for (const gateway of ["bwrap", "seatbelt"] as const) {
  test(`sandbox path action fits a narrow view across locales: ${gateway}`, async ({ page }) => {
    test.setTimeout(120_000);
    const executable = gateway === "bwrap" ? "bwrap" : "sandbox-exec";
    await page.setViewportSize({ width: 390, height: 1000 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    if (gateway === "bwrap") {
      await openChatFailure(page, "&notice=sandbox&gateway=unknown");
      const genericNotice = page.locator('[data-toast-viewport="thread"] .toast-card[data-toast-timed="false"]');
      await expect(genericNotice).toContainText("sandbox launcher");
      await expect(genericNotice).not.toContainText(/bwrap|sandbox-exec/);
      await genericNotice.getByRole("button", { name: "Open sandbox settings" }).click();
      await expect(page.getByLabel("Fixture action")).toHaveText("settings");
    } else {
      await openChatFailure(page, "&notice=sandbox&gateway=unknown");
    }
    for (const locale of ["en", "zh-CN", "zh-TW", "fr", "ja", "ko", "es", "pt-BR", "vi", "id"]) {
      const copy = JSON.parse(readFileSync(new URL(`../src/i18n/locales/${locale}/common.json`, import.meta.url), "utf8")).settings.sandbox;
      await page.evaluate((loc) => localStorage.setItem("nanobot.locale", loc), locale);
      await openChatFailure(page, `&notice=sandbox&gateway=${gateway}`);
      const notice = page.locator('[data-toast-viewport="thread"] .toast-card[data-toast-timed="false"]');
      await expect(notice).toContainText(gateway === "bwrap" ? "Bubblewrap (bwrap)" : "macOS Seatbelt (sandbox-exec)");
      await expect(notice).not.toContainText(/{{|settings\.sandbox/);
      const action = notice.getByRole("button", { name: copy.notice.configurePath.replace("{{launcher}}", executable), exact: true });
      await expect(action).toBeInViewport({ ratio: 1 });
      const bounds = (await notice.boundingBox())!;
      const button = (await action.boundingBox())!;
      expect(button.x).toBeGreaterThanOrEqual(bounds.x);
      expect(button.x + button.width).toBeLessThanOrEqual(bounds.x + bounds.width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await action.click();
      await expect(page.getByLabel("Fixture action")).toHaveText("settings");
    }
  });
}

for (const width of [1440, 390]) {
  test(`thread notices render without crowding thread or hero composer at ${width}px`, async ({ context }, info) => {
    test.setTimeout(120_000);
    for (const variant of ["thread", "hero"]) {
      for (const notice of ["stream", "fallback", "sandbox"]) {
        const page = await context.newPage();
        try {
          await page.setViewportSize({ width, height: 1000 });
          await page.emulateMedia({ reducedMotion: "reduce" });
          await page.addInitScript(({ dark, locale }) => {
            localStorage.setItem("nanobot.locale", locale);
            localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({ schemaVersion: 1, readingTextSize: "large" }));
            document.addEventListener("DOMContentLoaded", () => {
              document.documentElement.classList.toggle("dark", dark);
            });
          }, { dark: variant === "hero", locale: width === 390 ? "zh-CN" : "en" });
          await openChatFailure(page, `&notice=${notice}&variant=${variant}`);
          const toast = page.locator('[data-toast-viewport="thread"] .toast-card[data-toast-timed="false"]');
          const composer = page.locator(".thread-composer-surface");
          await expect(toast).toBeVisible();
          await expect(composer).toBeVisible();
          const noticeBox = (await toast.boundingBox())!;
          const composerBox = (await composer.boundingBox())!;
          expect(noticeBox.y + noticeBox.height).toBeLessThanOrEqual(composerBox.y);
          for (const button of await toast.getByRole("button").all()) {
            await expect(button).toBeInViewport({ ratio: 1 });
            const box = (await button.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(noticeBox.x);
            expect(box.x + box.width).toBeLessThanOrEqual(noticeBox.x + noticeBox.width);
          }
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
          const dismissLabel = width === 390 ? "关闭" : "Dismiss";
          if (notice === "sandbox") {
            await expect(toast.getByRole("status")).toBeVisible();
            const input = page.getByRole("textbox");
            await input.fill("Keep this unsent draft / 保留草稿");
            await expect(input).toBeFocused();
            await toast.getByRole("button").last().click();
            await expect(page.getByLabel("Fixture action")).toHaveText("settings");
            await expect(input).toHaveValue("Keep this unsent draft / 保留草稿");
            await page.screenshot({ path: info.outputPath(`sandbox-notice-${width}-${variant}.png`) });
          }
          await toast.getByRole("button", { name: dismissLabel }).click();
          await expect(toast).toBeHidden();
          await expect(page.getByLabel("Fixture action")).toHaveText("dismissed");
        } finally {
          await page.close();
        }
      }
    }
  });
}

test("image and quote retain responsive message actions across text sizes and widths", async ({ context }, info) => {
  test.setTimeout(120_000);
  for (const width of [1440, 390]) {
    for (const size of ["small", "standard", "large"] as const) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 1000 });
        await page.addInitScript(({ size, locale }) => {
          localStorage.setItem("nanobot.locale", locale);
          localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({ schemaVersion: 1, readingTextSize: size }));
        }, { size, locale: width === 390 ? "zh-CN" : "en" });
        await openChatFailure(page);
        const image = page.getByAltText("Failure screenshot");
        await expect(image).toBeVisible();
        await expect(page.getByText("Earlier context / 之前的上下文")).toBeVisible();
        const bubble = page.locator("[data-user-text-bubble]");
        const text = bubble.locator("[data-user-message-body]");
        const trigger = page.locator(width === 390 ? "[data-message-block-menu-trigger]" : "[data-message-side-actions] [data-message-block-copy-action]");
        const fontSize = { small: 15, standard: 16, large: 18 }[size];
        await expect(text).toHaveCSS("font-size", `${fontSize}px`);
        await bubble.hover();
        await expect(trigger).toBeVisible();
        const bubbleBox = (await bubble.boundingBox())!;
        const triggerBox = (await trigger.boundingBox())!;
        const imageBox = (await image.boundingBox())!;
        expect(imageBox.y + imageBox.height).toBeLessThan(bubbleBox.y);
        if (width === 390) {
          await expect(page.locator("[data-message-mobile-actions]")).toBeVisible();
          expect(triggerBox.y).toBeGreaterThanOrEqual(bubbleBox.y + bubbleBox.height);
          expect(triggerBox.height).toBeGreaterThanOrEqual(44);
          await expect(trigger).toBeInViewport({ ratio: 1 });
        } else {
          const firstLineCenter = await text.evaluate(node => {
            const style = getComputedStyle(node);
            return node.getBoundingClientRect().y + parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2;
          });
          expect(triggerBox.x).toBeGreaterThan(bubbleBox.x + bubbleBox.width);
          expect(Math.abs(triggerBox.y + triggerBox.height / 2 - firstLineCenter)).toBeLessThan(1);
        }
        await trigger.click();
        if (width === 390) {
          await expect(page.locator("[data-message-mobile-sheet]")).toBeInViewport({ ratio: 1 });
        }
        await page.screenshot({ path: info.outputPath(`message-menu-${width}-${size}.png`) });
      } finally {
        await page.close();
      }
    }
  }
});
