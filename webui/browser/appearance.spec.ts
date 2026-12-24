import { expect, test } from "@playwright/test";

test("appearance covers theme sync, translucency, tooltips, streaming/code-wrap prefs, custom reading size validation, and localized narrow layouts", async ({ context }) => {
  test.setTimeout(120_000);
  await context.route("**/api/**", (route) => route.abort());

  // Translucency with custom backgrounds + streaming text & code wrapping preferences (merged from streaming-blur-in.spec.ts)
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1280, height: 1440 });
      await page.emulateMedia({ colorScheme: "light" });
      await page.goto("/browser/fixture.html?case=appearance");
      const card = page.locator(".appearance-reading-card");
      const preview = page.locator(".appearance-reading-preview");
      const theme = page.locator(".appearance-theme-card").first();
      const canvas = page.locator("[data-appearance-fixture]");
      await canvas.evaluate(element => element.setAttribute("data-theme-surface", ""));
      await expect(preview).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(preview).toHaveCSS("border-top-width", "1px");
      await expect(canvas).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await page.evaluate(() => { document.documentElement.dataset.customBackground = ""; });
      await expect(canvas).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      for (const surface of [card, preview, theme]) {
        expect(await surface.evaluate(node => getComputedStyle(node).backgroundColor)).toMatch(/^rgba\(/);
      }
      await page.getByRole("radio", { name: "Dark", exact: true }).click();
      await expect(page.locator("html")).toHaveClass(/dark/);
      for (const surface of [card, preview, theme]) {
        expect(await surface.evaluate(node => getComputedStyle(node).backgroundColor)).toMatch(/^rgba\(/);
      }
      await page.evaluate(() => { delete document.documentElement.dataset.customBackground; });
      await expect(canvas).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      expect(await card.evaluate(node => getComputedStyle(node).backgroundColor)).toMatch(/^rgb\(/);

      // Streaming text unit & code wrapping persistence (merged from streaming-blur-in.spec.ts)
      const streamRow = card.locator('[data-settings-target="appearance:streaming-text"]');
      await expect(streamRow).toBeVisible();
      await expect(streamRow.getByRole("button", { name: "Letter", exact: true })).toHaveAttribute("aria-pressed", "true");
      await streamRow.getByRole("button", { name: "Word", exact: true }).click();
      await expect(streamRow.getByRole("button", { name: "Word", exact: true })).toHaveAttribute("aria-pressed", "true");

      const codeWrapRow = card.locator('[data-settings-target="appearance:code-wrap"]');
      const codeWrapSwitch = codeWrapRow.getByRole("switch", { name: "Code wrapping" });
      await expect(codeWrapSwitch).toHaveAttribute("aria-checked", "true");
      const previewPre = card.getByTestId("highlighted-code");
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
      await expect(reloadedCard.locator('[data-settings-target="appearance:streaming-text"]').getByRole("button", { name: "Word", exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(reloadedCard.getByRole("switch", { name: "Code wrapping" })).toHaveAttribute("aria-checked", "false");
      await page.evaluate(() => localStorage.clear());
    } finally {
      await page.close();
    }
  }

  // Theme follows system and syncs explicit choices across reloads and tabs
  {
    const page = await context.newPage();
    try {
      await page.emulateMedia({ colorScheme: "light" });
      await page.goto("/browser/fixture.html?case=appearance");
      await expect(page.getByRole("radio", { name: "System", exact: true })).toBeChecked();
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("html")).toHaveClass(/dark/);
      await page.getByRole("radio", { name: "Light", exact: true }).click();
      await expect(page.getByRole("radio", { name: "Light", exact: true })).toBeChecked();
      await expect(page.locator("html")).not.toHaveClass(/dark/);
      await page.reload();
      await expect(page.getByRole("radio", { name: "Light", exact: true })).toBeChecked();
      await expect(page.locator("html")).not.toHaveClass(/dark/);
      await page.getByRole("radio", { name: "System", exact: true }).click();
      await expect(page.getByRole("radio", { name: "System", exact: true })).toBeChecked();
      await expect(page.locator("html")).toHaveClass(/dark/);
      const other = await context.newPage();
      try {
        await other.goto("/browser/fixture.html?case=appearance");
        await expect(other.getByRole("radio", { name: "System", exact: true })).toBeChecked();
        await other.getByRole("radio", { name: "Light", exact: true }).click();
        await expect(other.getByRole("radio", { name: "Light", exact: true })).toBeChecked();
        await expect(page.getByRole("radio", { name: "Light", exact: true })).toBeChecked();
        await expect(page.locator("html")).not.toHaveClass(/dark/);
      } finally {
        await other.close();
      }
      await page.evaluate(() => localStorage.clear());
    } finally {
      await page.close();
    }
  }

  // Appearance tooltips explain activity and edit display settings
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1280, height: 1640 });
      await page.goto("/browser/fixture.html?case=appearance");
      await expect(page.locator(".appearance-page > section > h2")).toHaveText([
        "Theme", "Style", "Reading", "Interface", "Activity display",
      ]);
      const explanations = [
        ["Reading text size", "Resize text in messages, code and the composer. Navigation stays the same."],
        ["Activity display", "Choose how much detail appears as nanobot works."],
        ["Activity details", "Keep details collapsed by default. Show the latest activity while working."],
        ["Edit preview", "Show changed files and line counts."],
      ];
      for (const [label, description] of explanations) {
        await expect(page.getByText(description, { exact: true })).toBeHidden();
        await page.getByRole("button", { name: label, exact: true }).hover();
        await expect(page.getByRole("tooltip")).toHaveText(description);
        await page.keyboard.press("Escape");
        await expect(page.getByRole("tooltip")).toBeHidden();
      }

      const collapsed = page.getByRole("button", { name: "Collapsed", exact: true });
      const expanded = page.getByRole("button", { name: "Expanded", exact: true });
      await expect(collapsed).toHaveAttribute("aria-pressed", "true");
      await expanded.click();
      await page.reload();
      await expect(expanded).toHaveAttribute("aria-pressed", "true");
      const activity = page.getByRole("button", { name: "Activity details", exact: true });
      await expect(activity).toBeInViewport({ ratio: 1 });
      await activity.focus();
      await expect(page.getByRole("tooltip")).toHaveText("Keep activity details expanded by default.");
      await activity.press("Escape");
      await expect(page.getByRole("tooltip")).toBeHidden();
      await collapsed.click();
      await page.reload();
      await expect(collapsed).toHaveAttribute("aria-pressed", "true");
      await page.getByRole("button", { name: "Diff", exact: true }).click();
      const edits = page.getByRole("button", { name: "Edit preview", exact: true });
      await expect(edits).toBeInViewport({ ratio: 1 });
      await edits.focus();
      await expect(page.getByRole("tooltip")).toHaveText("Show code changes directly in the conversation.");
      await page.evaluate(() => localStorage.clear());
    } finally {
      await page.close();
    }
  }

  // Custom reading size preview, persistence, sibling preference preservation
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__seeded_reading")) {
          sessionStorage.setItem("__seeded_reading", "1");
          localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({
            schemaVersion: 1, notificationSound: true, browserNotifications: true, brandLogos: false,
          }));
        }
      });
      await page.goto("/browser/fixture.html?case=appearance");
      const title = page.getByRole("heading", { name: "Appearance", exact: true });
      const titleSize = await title.evaluate((element) => getComputedStyle(element).fontSize);
      await page.getByRole("spinbutton", { name: "Custom text size", exact: true }).click();
      const input = page.getByRole("spinbutton", { name: "Custom text size" });
      await input.fill("23");
      const paragraph = page.locator("[data-reading-preview-content] .markdown-content p").first();
      await expect(paragraph).toHaveCSS("font-size", "23px");
      await expect(page.locator("[data-reading-preview-content] code")).toHaveCSS("font-size", "20.125px");
      await input.press("ArrowUp");
      await input.press("Enter");
      await expect(input).toHaveValue("24");
      await page.reload();
      await expect(input).toHaveValue("24");
      await page.getByRole("radio", { name: "Small reading text", exact: true }).click();
      await expect(paragraph).toHaveCSS("font-size", "15px");
      await page.locator(".appearance-custom-label").click();
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("24");
      await expect(paragraph).toHaveCSS("font-size", "24px");
      await expect(title).toHaveCSS("font-size", titleSize);
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem("nanobot-webui.settings-preferences")!))).toMatchObject({
        readingTextSize: "custom", customReadingTextSize: 24, notificationSound: true, browserNotifications: true, brandLogos: false,
      });
      await page.evaluate(() => localStorage.clear());
    } finally {
      await page.close();
    }
  }

  // Custom reading size composer reflow on narrow viewport
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/browser/fixture.html?case=typography");
      await page.getByRole("spinbutton", { name: "Custom text size", exact: true }).click();
      await page.getByRole("spinbutton", { name: "Custom text size" }).fill("14");
      const composer = page.getByRole("textbox", { name: "Message input", exact: true });
      await composer.fill("Hello @typography\nKeep reading\nAnother thought");
      await expect(composer).toHaveCSS("font-size", "16px");
      const before = (await composer.boundingBox())!.height;
      await page.getByRole("spinbutton", { name: "Custom text size" }).fill("28");
      await expect(composer).toHaveCSS("font-size", "28px");
      await expect.poll(async () => (await composer.boundingBox())!.height).toBeGreaterThan(before);
      expect(await composer.evaluate((element) => element.scrollHeight <= element.clientHeight + 1)).toBe(true);
      const lineHeight = await composer.evaluate((element) => getComputedStyle(element).lineHeight);
      expect(parseFloat(lineHeight)).toBeGreaterThanOrEqual(28);
      const mentions = page.locator(".thread-composer-input > div[aria-hidden]");
      await expect(mentions).toHaveCSS("font-size", "28px");
      await expect(mentions).toHaveCSS("line-height", lineHeight);
      await expect(composer).toHaveValue("Hello @typography\nKeep reading\nAnother thought");
      await page.evaluate(() => localStorage.clear());
    } finally {
      await page.close();
    }
  }

  // Preset alignment + Tab into custom input + keyboard validation
  {
    const page = await context.newPage();
    try {
      await page.goto("/browser/fixture.html?case=appearance");
      const preset = page.getByRole("radio", { name: "Large reading text", exact: true });
      await preset.click();
      const input = page.getByRole("spinbutton", { name: "Custom text size", exact: true });
      const before = (await input.boundingBox())!;
      await preset.press("Tab");
      await expect(input).toBeFocused();
      await expect(page.locator(".appearance-custom-option")).toHaveCSS("outline-style", "solid");
      await input.pressSequentially("22");
      await expect(input).toHaveValue("22");
      await input.press("Enter");
      await expect(page.locator("[data-reading-preview-content] .markdown-content p").first()).toHaveCSS("font-size", "22px");
      const after = (await input.boundingBox())!;
      expect(after.y).toBe(before.y);
      expect(after.height).toBe(before.height);
      const presetBox = (await preset.boundingBox())!;
      const groupBox = (await page.locator(".appearance-size-presets").boundingBox())!;
      const customBox = (await page.locator(".appearance-custom-option").boundingBox())!;
      expect(Math.abs((customBox.y + customBox.height / 2) - (presetBox.y + presetBox.height / 2))).toBeLessThan(1);
      expect(customBox.height).toBe(groupBox.height);
      expect(presetBox.width).toBe(presetBox.height);
      expect(customBox.x - (groupBox.x + groupBox.width)).toBeGreaterThanOrEqual(8);
      await input.fill("");
      await input.press("Enter");
      await expect(input).toHaveValue("22");
      await page.evaluate(() => localStorage.clear());
    } finally {
      await page.close();
    }
  }

  // Out-of-range and bad-input validation on custom reading size
  {
    const page = await context.newPage();
    try {
      await page.goto("/browser/fixture.html?case=appearance");
      const input = page.getByRole("spinbutton", { name: "Custom text size", exact: true });
      await input.hover();
      const hint = page.getByRole("tooltip");
      await expect(hint).toContainText("Enter a whole number from 14 to 28 px.");
      await expect(page.getByRole("radio", { name: "Standard reading text" })).toBeChecked();
      await input.click();
      await expect(page.locator(".appearance-custom-option")).toHaveCSS("outline-style", "none");
      await expect(hint).toContainText("the composer stays at least 16px");
      await input.fill("40");
      await input.press("Enter");
      await expect(input).toHaveValue("40");
      await expect(input).toHaveAttribute("aria-invalid", "true");
      await expect(hint).toContainText("Your text remains at 18 px.");
      await expect(page.locator("[data-reading-preview-content] .markdown-content p").first()).toHaveCSS("font-size", "18px");
      await input.fill("22");
      await input.press("Enter");
      await expect(input).not.toHaveAttribute("aria-invalid", "true");
      await expect(page.locator("[data-reading-preview-content] .markdown-content p").first()).toHaveCSS("font-size", "22px");
      await expect(hint).toBeHidden();
      await page.reload();
      await expect(input).toHaveValue("22");
      await page.evaluate(() => localStorage.clear());

      await page.reload();
      const paragraph = page.locator("[data-reading-preview-content] .markdown-content p").first();
      for (const text of ["-", "1e"]) {
        await input.click();
        await input.pressSequentially(text);
        expect(await input.evaluate((element: HTMLInputElement) => element.validity.badInput)).toBe(true);
        await input.press("Enter");
        await expect(input).toHaveAttribute("aria-invalid", "true");
        await page.mouse.move(0, 0);
        await expect(page.getByRole("tooltip", { name: /Your text remains at 18 px\./ })).toBeVisible();
        await expect(input).toBeFocused();
        await expect(paragraph).toHaveCSS("font-size", "18px");
        await input.click();
        await input.press("Escape");
        await expect(input).toHaveValue("18");
        await expect(input).not.toHaveAttribute("aria-invalid", "true");
        await input.press("Tab");
      }
      await input.fill("22");
      await input.press("Enter");
      await expect(paragraph).toHaveCSS("font-size", "22px");
      await input.fill("");
      await input.press("Enter");
      await expect(input).toHaveValue("22");
      await expect(input).not.toHaveAttribute("aria-invalid", "true");
      await page.evaluate(() => localStorage.clear());
    } finally {
      await page.close();
    }
  }

  // Maximum size with zh-CN labels across desktop light and narrow dark viewports
  for (const narrow of [false, true]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize(narrow ? { width: 390, height: 844 } : { width: 1280, height: 1000 });
      await page.addInitScript((dark) => {
        localStorage.setItem("nanobot.locale", "zh-CN");
        localStorage.setItem("nanobot-webui.theme", dark ? "dark" : "light");
      }, narrow);
      await page.goto("/browser/fixture.html?case=appearance");
      await page.getByRole("spinbutton", { name: "自定义字号", exact: true }).click();
      await page.getByRole("spinbutton", { name: "自定义字号" }).fill("28");
      await expect(page.locator("[data-reading-preview-content] .markdown-content p").first()).toHaveCSS("font-size", "28px");
      expect(await page.locator("main").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      const label = (await page.getByText("语言", { exact: true }).boundingBox())!;
      const picker = (await page.getByRole("combobox").boundingBox())!;
      expect(picker.x).toBeGreaterThan(label.x + label.width);
      expect(Math.abs(picker.y + picker.height / 2 - (label.y + label.height / 2))).toBeLessThan(1);
      const checkbox = page.getByRole("switch", { name: "品牌图标" });
      await checkbox.click();
      await expect(checkbox).toHaveAttribute("aria-checked", "false");
      await page.getByRole("button", { name: "折叠修改", exact: true }).click();
      await page.getByRole("button", { name: "修改预览", exact: true }).click();
      await expect(page.getByRole("tooltip")).toHaveText("默认收起代码差异，需要时点开。");
      await page.keyboard.press("Escape");
      await page.evaluate(() => localStorage.clear());
    } finally {
      await page.close();
    }
  }
});

test.describe("touch localized appearance", () => {
  test.use({ viewport: { width: 320, height: 800 }, hasTouch: true, isMobile: true });

  test("French narrow touch appearance keeps custom size input, tooltip, and buttons within bounds", async ({ page }) => {
    await page.route("**/api/**", (route) => route.abort());
    await page.goto("/browser/fixture.html?case=appearance&lang=fr");
    const custom = page.locator(".appearance-size-options").getByRole("spinbutton");
    await page.locator(".appearance-custom-label").tap();
    await expect(custom).toBeFocused();
    await expect(custom).toHaveCSS("font-size", "16px");
    const hint = page.getByRole("tooltip");
    await expect(hint).toBeVisible();
    const hintSurface = page.locator("[data-radix-popper-content-wrapper]").filter({ has: hint });
    const hintBox = (await hintSurface.boundingBox())!;
    expect(hintBox.x).toBeGreaterThanOrEqual(0);
    expect(hintBox.x + hintBox.width).toBeLessThanOrEqual(320);
    expect(await page.locator(".appearance-theme-label, .appearance-size-options, .appearance-custom-label, .appearance-size-options button").evaluateAll(
      (elements) => elements.every((element) => element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1),
    )).toBe(true);
    const labelBox = (await page.locator(".appearance-custom-label").boundingBox())!;
    const fieldBox = (await page.locator(".appearance-custom-option").boundingBox())!;
    expect(fieldBox.height).toBeGreaterThanOrEqual(44);
    expect(labelBox.y).toBeGreaterThan(fieldBox.y);
    expect(labelBox.y + labelBox.height).toBeLessThan((await custom.boundingBox())!.y + 1);
  });
});
