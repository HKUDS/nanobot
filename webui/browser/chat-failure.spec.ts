import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

async function openChatFailure(page: Page, query = "") {
  await page.goto(`/browser/fixture.html?case=chat-failure${query}`);
  // The fixture imports its components and initializes i18n before React mounts.
  await page.getByRole("main").waitFor({ state: "visible" });
}

test("recovery toast offers continuation without taking the composer's space", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "zh-CN"));
  await openChatFailure(page, "&notice=recovery&reason=empty_final_response_length");
  const toast = page.getByRole("main").locator('[data-toast-viewport="thread"] .toast-card[data-toast-timed="false"]');
  await expect(toast).toContainText("输出上限");
  const input = page.getByRole("textbox");
  await input.fill("保留草稿");
  await toast.getByRole("button", { name: "继续" }).click();
  await expect(page.getByLabel("Fixture action")).toHaveText("continued");
  await expect(toast).toBeHidden();
  await expect(input).toHaveValue("保留草稿");
});

for (const width of [390, 1440]) {
  test(`authentication recovery promotes provider settings and shows diagnostics in details at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
    await openChatFailure(page, "&notice=recovery");
    const toast = page.locator(".toast-card");
    await expect(toast).toContainText("Model provider authorization failed");
    const settingsButton = toast.getByRole("button", { name: /settings/i });
    await expect(settingsButton).toBeInViewport({ ratio: 1 });
    await toast.getByRole("button", { name: /details/i }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expect(dialog).toContainText("OpenAI");
    await expect(dialog).toContainText("openai/gpt-4o");
    await expect(dialog).toContainText("401 Incorrect API key provided");
    const toastBox = (await toast.boundingBox())!;
    const dialogBox = (await dialog.boundingBox())!;
    expect(Math.abs((dialogBox.x + dialogBox.width / 2) - (toastBox.x + toastBox.width / 2))).toBeLessThan(2);
    expect(dialogBox.y).toBeGreaterThanOrEqual(toastBox.y + toastBox.height);
    await settingsButton.click();
    await expect(page.getByLabel("Fixture action")).toHaveText("settings");
  });
}

for (const locale of ["en", "zh-CN", "zh-TW", "fr", "ja", "ko", "es", "pt-BR", "vi", "id"]) {
  for (const gateway of ["bwrap", "seatbelt"]) {
    test(`sandbox path action fits a narrow view: ${gateway}, ${locale}`, async ({ page }) => {
      const copy = JSON.parse(readFileSync(new URL(`../src/i18n/locales/${locale}/common.json`, import.meta.url), "utf8")).settings.sandbox;
      const executable = gateway === "bwrap" ? "bwrap" : "sandbox-exec";
      await page.setViewportSize({ width: 390, height: 1000 });
      await page.addInitScript((locale) => localStorage.setItem("nanobot.locale", locale), locale);
      await page.emulateMedia({ reducedMotion: "reduce" });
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
    });
  }
}

test("sandbox guidance stays generic without gateway backend details", async ({ page }) => {
  await openChatFailure(page, "&notice=sandbox&gateway=unknown");
  const notice = page.locator('[data-toast-viewport="thread"] .toast-card[data-toast-timed="false"]');
  await expect(notice).toContainText("sandbox launcher");
  await expect(notice).not.toContainText(/bwrap|sandbox-exec/);
  await notice.getByRole("button", { name: "Open sandbox settings" }).click();
  await expect(page.getByLabel("Fixture action")).toHaveText("settings");
});

for (const width of [1440, 390]) {
  for (const variant of ["thread", "hero"]) {
    for (const notice of ["stream", "fallback", "sandbox"]) {
      test(`${notice} renders as a thread toast without crowding ${variant} composer at ${width}px`, async ({ page }, info) => {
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
          await page.screenshot({ path: info.outputPath("sandbox-notice.png") });
        }
        await toast.getByRole("button", { name: dismissLabel }).click();
        await expect(toast).toBeHidden();
        await expect(page.getByLabel("Fixture action")).toHaveText("dismissed");
      });
    }
  }
}

for (const width of [1440, 390]) {
  for (const size of ["small", "standard", "large"] as const) {
    test(`image and quote retain the responsive message actions: ${size}, ${width}px`, async ({ page }, info) => {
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
      await page.screenshot({ path: info.outputPath("message-menu.png") });
    });
  }
}
