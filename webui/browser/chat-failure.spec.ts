import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

async function openChatFailure(page: Page, query = "") {
  await page.goto(`/browser/fixture.html?case=chat-failure${query}`);
  await page.getByRole("main").waitFor({ state: "visible" });
}

async function setLocale(page: Page, locale: string) {
  await page.evaluate(async (language) => {
    const mod = "/src/i18n/index.ts";
    const { setAppLanguage } = await import(/* @vite-ignore */ mod);
    await setAppLanguage(language);
  }, locale);
}

test("recovery toasts, sandbox notices across locales, composer clearance, and responsive message actions stay stable", async ({ context }) => {
  test.setTimeout(120_000);

  // Recovery continuation toast preserves draft
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "zh-CN"));
      await openChatFailure(page, "&notice=recovery&reason=empty_final_response_length");
      const toast = page.locator('[data-toast-viewport="thread"] .toast-card[data-toast-timed="false"]');
      await expect(toast).toContainText("输出上限");
      const input = page.getByRole("textbox");
      await input.fill("保留草稿");
      await toast.getByRole("button", { name: "继续" }).click();
      await expect(page.getByLabel("Fixture action")).toHaveText("continued");
      await expect(toast).toBeHidden();
      await expect(input).toHaveValue("保留草稿");
    } finally {
      await page.close();
    }
  }

  // Provider authorization failure diagnostics across widths
  for (const width of [390, 1440]) {
    const page = await context.newPage();
    try {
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
    } finally {
      await page.close();
    }
  }

  // Sandbox launcher notice across unknown, bwrap, and seatbelt and 10 locales via live language switching
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 390, height: 1000 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await openChatFailure(page, "&notice=sandbox&gateway=unknown");
      const genericNotice = page.locator('[data-toast-viewport="thread"] .toast-card[data-toast-timed="false"]');
      await expect(genericNotice).toContainText("sandbox launcher");
      await expect(genericNotice).not.toContainText(/bwrap|sandbox-exec/);
      await genericNotice.getByRole("button", { name: "Open sandbox settings" }).click();
      await expect(page.getByLabel("Fixture action")).toHaveText("settings");

      const locales = ["en", "zh-CN", "zh-TW", "fr", "ja", "ko", "es", "pt-BR", "vi", "id"] as const;
      const copies = Object.fromEntries(locales.map((locale) => [
        locale,
        JSON.parse(readFileSync(new URL(`../src/i18n/locales/${locale}/common.json`, import.meta.url), "utf8")).settings.sandbox,
      ]));

      for (const gateway of ["bwrap", "seatbelt"] as const) {
        const executable = gateway === "bwrap" ? "bwrap" : "sandbox-exec";
        await openChatFailure(page, `&notice=sandbox&gateway=${gateway}`);
        const notice = page.locator('[data-toast-viewport="thread"] .toast-card[data-toast-timed="false"]');
        for (const locale of locales) {
          await setLocale(page, locale);
          await expect(notice).toContainText(gateway === "bwrap" ? "Bubblewrap (bwrap)" : "macOS Seatbelt (sandbox-exec)");
          await expect(notice).not.toContainText(/{{|settings\.sandbox/);
          const action = notice.getByRole("button", { name: copies[locale].notice.configurePath.replace("{{launcher}}", executable), exact: true });
          await expect(action).toBeInViewport({ ratio: 1 });
          const bounds = (await notice.boundingBox())!;
          const button = (await action.boundingBox())!;
          expect(button.x).toBeGreaterThanOrEqual(bounds.x);
          expect(button.x + button.width).toBeLessThanOrEqual(bounds.x + bounds.width);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
          await action.click();
          await expect(page.getByLabel("Fixture action")).toHaveText("settings");
        }
      }
    } finally {
      await page.close();
    }
  }

  // Thread notices render without crowding thread or hero composer at 1440px (en) and 390px (zh-CN)
  {
    const page = await context.newPage();
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.addInitScript(() => {
        localStorage.setItem("nanobot.locale", "en");
        localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({ schemaVersion: 1, readingTextSize: "large" }));
      });
      for (const variant of ["thread", "hero"] as const) {
        for (const notice of ["stream", "fallback", "sandbox"] as const) {
          await page.setViewportSize({ width: 1440, height: 1000 });
          await openChatFailure(page, `&notice=${notice}&variant=${variant}`);
          await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), variant === "hero");
          const toast = page.locator('[data-toast-viewport="thread"] .toast-card[data-toast-timed="false"]');
          const composer = page.locator(".thread-composer-surface");

          for (const [width, locale] of [[1440, "en"], [390, "zh-CN"]] as const) {
            await page.setViewportSize({ width, height: 1000 });
            await setLocale(page, locale);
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
            if (notice === "sandbox") {
              await expect(toast.getByRole("status")).toBeVisible();
              const input = page.getByRole("textbox");
              await input.fill("Keep this unsent draft / 保留草稿");
              await expect(input).toBeFocused();
              await toast.getByRole("button").last().click();
              await expect(page.getByLabel("Fixture action")).toHaveText("settings");
              await expect(input).toHaveValue("Keep this unsent draft / 保留草稿");
            }
          }
          const dismissLocale = variant === "thread" ? "en" : "zh-CN";
          await setLocale(page, dismissLocale);
          await toast.getByRole("button", { name: dismissLocale === "zh-CN" ? "关闭" : "Dismiss" }).click();
          await expect(toast).toBeHidden();
          await expect(page.getByLabel("Fixture action")).toHaveText("dismissed");
        }
      }
      await page.evaluate(() => {
        document.documentElement.classList.remove("dark");
        localStorage.removeItem("nanobot-webui.settings-preferences");
      });
    } finally {
      await page.close();
    }
  }

  // Image and quote retain responsive message actions across text sizes and widths
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await openChatFailure(page);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 1000 });
        await setLocale(page, width === 390 ? "zh-CN" : "en");
        for (const size of ["small", "standard", "large"] as const) {
          await page.evaluate((readingTextSize) => {
            localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({ schemaVersion: 1, readingTextSize }));
            window.dispatchEvent(new Event("focus"));
          }, size);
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
            await page.keyboard.press("Escape");
            await expect(page.locator("[data-message-mobile-sheet]")).toHaveCount(0);
          }
        }
      }
      await page.evaluate(() => localStorage.removeItem("nanobot-webui.settings-preferences"));
    } finally {
      await page.close();
    }
  }
});
