import { expect, test } from "@playwright/test";

test("paced Blur-in reveal, settled plain text, reduced motion, and Appearance preference", async ({
  browser,
  baseURL,
}) => {
  // 1. Uneven bursts blur in and unwrap cleanly to plain text with zero lingering spans.
  {
    const context = await browser.newContext({ baseURL });
    try {
      const page = await context.newPage();
      await page.goto("/browser/fixture.html?case=streaming-blur-in&mode=word");

      await page.getByTestId("start-fast-stream").click();

      // Observe active Blur-in spans with real CSS blur filter while streaming.
      await page.waitForFunction(() => {
        const spans = Array.from(document.querySelectorAll<HTMLElement>("[data-stream-blur-unit]"));
        return spans.some((el) => getComputedStyle(el).filter.includes("blur("));
      }, undefined, { timeout: 4000 });

      // Wait until stream finishes and all spans unwrap cleanly back to plain text.
      const stage = page.getByTestId("stream-stage");
      await expect(stage).toContainText("110 cps", { timeout: 6000 });
      await page.waitForFunction(
        () => document.querySelectorAll("[data-stream-blur-unit]").length === 0,
        undefined,
        { timeout: 3000 },
      );

      // Verify code block and table rendered cleanly, and assistant message is no longer aria-busy.
      await expect(stage.locator("table")).toBeVisible();
      await expect(stage.locator("pre code")).toContainText("const pace = 110;");
      await expect(stage.locator("[data-assistant-message]")).not.toHaveAttribute("aria-busy", "true");
      await expect(stage).toContainText("春风拂面，文字如水般自然展开。");
    } finally {
      await context.close();
    }
  }

  // 2. Reduced motion: zero blur filter is ever applied.
  {
    const context = await browser.newContext({ baseURL, reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      await page.goto("/browser/fixture.html?case=streaming-blur-in&mode=letter");

      await page.getByTestId("start-fast-stream").click();

      let sawBlur = false;
      const stage = page.getByTestId("stream-stage");
      for (let i = 0; i < 12; i += 1) {
        const hasBlur = await page.evaluate(() => {
          const spans = Array.from(document.querySelectorAll<HTMLElement>("[data-stream-blur-unit]"));
          return spans.some((el) => getComputedStyle(el).filter.includes("blur("));
        });
        if (hasBlur) sawBlur = true;
        await page.waitForTimeout(80);
      }
      expect(sawBlur).toBe(false);
      await expect(stage).toContainText("110 cps", { timeout: 6000 });
      await page.waitForFunction(
        () => document.querySelectorAll("[data-stream-blur-unit]").length === 0,
        undefined,
        { timeout: 3000 },
      );
    } finally {
      await context.close();
    }
  }

  // 3. Reading settings hosts Streaming text (Letter / Word / Phrase) and Code wrapping with live preview.
  {
    const context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 1440 } });
    try {
      const page = await context.newPage();
      await page.route("**/api/**", (route) => route.abort());
      await page.goto("/browser/fixture.html?case=appearance");

      const readingCard = page.locator(".appearance-reading-card");
      const row = readingCard.locator('[data-settings-target="appearance:streaming-text"]');
      await expect(row).toBeVisible();
      await expect(row.getByRole("button", { name: "Letter", exact: true })).toHaveAttribute("aria-pressed", "true");

      await row.getByRole("button", { name: "Word", exact: true }).click();
      await expect(row.getByRole("button", { name: "Word", exact: true })).toHaveAttribute("aria-pressed", "true");

      // Code wrapping is inside the Reading card and updates the live preview code block immediately.
      const codeWrapRow = readingCard.locator('[data-settings-target="appearance:code-wrap"]');
      const codeWrapSwitch = codeWrapRow.getByRole("switch", { name: "Code wrapping" });
      await expect(codeWrapSwitch).toHaveAttribute("aria-checked", "true");
      const previewPre = readingCard.getByTestId("highlighted-code");
      await expect(previewPre).toBeVisible();
      await expect(previewPre).toHaveCSS("white-space", "pre-wrap");
      const wrappedHeight = (await previewPre.boundingBox())!.height;

      await codeWrapSwitch.click();
      await expect(codeWrapSwitch).toHaveAttribute("aria-checked", "false");
      await expect(previewPre).toHaveCSS("white-space", "pre");
      const unwrappedHeight = (await previewPre.boundingBox())!.height;
      expect(unwrappedHeight).toBeLessThan(wrappedHeight);
      expect(await previewPre.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

      await page.reload();
      const reloadedCard = page.locator(".appearance-reading-card");
      const reloadedRow = reloadedCard.locator('[data-settings-target="appearance:streaming-text"]');
      await expect(reloadedRow.getByRole("button", { name: "Word", exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(reloadedCard.getByRole("switch", { name: "Code wrapping" })).toHaveAttribute("aria-checked", "false");
    } finally {
      await context.close();
    }
  }
});
