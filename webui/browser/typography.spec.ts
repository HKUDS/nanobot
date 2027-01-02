import { expect, test, type Locator } from "@playwright/test";

async function readMetrics(elements: Locator) {
  return elements.evaluateAll((nodes) => nodes.map((node) => {
    const style = getComputedStyle(node);
    return {
      size: parseFloat(style.fontSize), line: parseFloat(style.lineHeight), weight: style.fontWeight,
      family: style.fontFamily, letterSpacing: style.letterSpacing,
      padding: style.padding, autospace: style.getPropertyValue("text-autospace"),
    };
  }));
}

async function metrics(element: Locator): Promise<Awaited<ReturnType<typeof readMetrics>>[number]> {
  let value: Awaited<ReturnType<typeof readMetrics>>[number] | undefined;
  await expect.poll(async () => {
    [value] = await readMetrics(element);
    return value !== undefined && Number.isFinite(value.size) && Number.isFinite(value.line);
  }).toBe(true);
  return value!;
}

test("reading hierarchy, control selection, keyboard persistence, and stress layout", async ({ context }) => {
  test.setTimeout(120_000);
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__typoSeed")) {
          sessionStorage.setItem("__typoSeed", "1");
          localStorage.clear();
          localStorage.setItem("nanobot.locale", "zh-CN");
          localStorage.setItem("nanobot-webui.theme", "light");
        }
      });
      await page.goto("/browser/fixture.html?case=typography");
      const group = page.getByRole("radiogroup", { name: "阅读字号", exact: true });
      await expect(group.getByRole("radio", { name: "阅读字号：标准", exact: true })).toBeChecked();
      await expect(group.getByRole("radio")).toHaveCount(3);
      const stable = await metrics(page.locator(".settings-row").first().locator(".text-control-label"));
      const tables = page.getByTestId("markdown-data-table");
      const formulaTable = tables.last();
      await expect(tables).toHaveCount(2);
      await expect(formulaTable.locator(".katex")).toHaveCount(7);
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => Array.from(document.fonts).some((font) => font.family === "Open Sans" && font.status === "loaded"))).toBe(true);

      for (const narrow of [false, true]) {
        await page.setViewportSize(narrow ? { width: 390, height: 844 } : { width: 1440, height: 1000 });
        for (const [size, label, bodySize] of [
          ["small", "阅读字号：小", 15],
          ["standard", "阅读字号：标准", 16],
          ["large", "阅读字号：大", 18],
        ] as const) {
          await group.getByRole("radio", { name: label, exact: true }).click();
          await expect(page.locator("html")).toHaveAttribute("data-reading-text-size", size);
          const paragraph = page.locator('section[aria-label="Reading preview"] .markdown-content p').first();
          await expect(paragraph).toHaveCSS("font-size", `${bodySize}px`);
          const body = await metrics(paragraph);
          expect(body.size).toBe(bodySize);
          expect(body.line).toBeCloseTo(bodySize * 1.6);
          expect(body.weight).toBe("400");
          expect(body.family).toContain("Open Sans");
          expect((await metrics(page.locator("[data-user-message-body]"))).size).toBe(bodySize);
          for (const selector of ["blockquote", "ol > li", ".task-list-item"]) {
            expect((await metrics(page.locator(`.markdown-content ${selector}`).first())).size).toBe(bodySize);
          }
          for (const [selector, ratio] of [["h1", 2], ["h2", 1.5], ["h3", 1.25], ["h4", 1.125]] as const) {
            const heading = await metrics(page.locator(`.markdown-content ${selector}`));
            expect(heading.size).toBeCloseTo(bodySize * ratio);
            expect(heading.weight).toBe("600");
          }
          for (const selector of ["table", "th", "td"]) {
            expect((await metrics(page.locator(`.markdown-content ${selector}`).first())).size).toBeCloseTo(bodySize * 0.875);
          }
          const textTable = tables.first();
          await expect(textTable).toHaveCSS("overflow-x", "auto");
          await textTable.evaluate(node => { node.scrollLeft = node.scrollWidth; });
          expect(await textTable.evaluate(node => {
            const bounds = node.getBoundingClientRect();
            const lastCell = node.querySelector("tbody td:last-child")!.getBoundingClientRect();
            return lastCell.right <= bounds.right + 1 && lastCell.right > bounds.left;
          })).toBe(true);
          await textTable.evaluate(node => { node.scrollLeft = 0; });
          await expect.poll(() => formulaTable.locator(".katex-html > .base").evaluateAll((nodes) => nodes.every((node) => {
            const formula = node.getBoundingClientRect();
            const cell = node.closest("th, td")!;
            const bounds = cell.getBoundingClientRect();
            const style = getComputedStyle(cell);
            return formula.width > 0
              && formula.left >= bounds.left + parseFloat(style.paddingLeft) - 1
              && formula.right <= bounds.right - parseFloat(style.paddingRight) + 1;
          }))).toBe(true);
          if (narrow) {
            expect(await formulaTable.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
            await formulaTable.evaluate(node => { node.scrollLeft = node.scrollWidth; });
            await expect.poll(() => formulaTable.evaluate((node) => {
              const bounds = node.getBoundingClientRect();
              const lastCell = node.querySelector("tbody td:last-child")!.getBoundingClientRect();
              return lastCell.left >= bounds.left - 1 && lastCell.right <= bounds.right + 1;
            })).toBe(true);
            await formulaTable.evaluate(node => { node.scrollLeft = 0; });
          }
          expect((await metrics(page.locator(".code-content pre"))).size).toBeCloseTo(bodySize * 0.875);
          expect((await metrics(page.locator(".markdown-inline-code"))).size).toBeCloseTo(bodySize * 0.875);
          expect((await metrics(page.locator("textarea"))).size).toBe(Math.max(16, bodySize));
          expect(await metrics(page.locator(".settings-row").first().locator(".text-control-label"))).toEqual(stable);
          const targets = await group.getByRole("radio").evaluateAll((nodes) => nodes.map((node) => {
            const { width, height } = node.getBoundingClientRect();
            return { width, height };
          }));
          for (const target of targets) {
            expect(target.width).toBeGreaterThanOrEqual(36);
            expect(target.width).toBe(target.height);
          }
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        }
        if (!narrow) {
          await page.getByRole("button", { name: "复制代码", exact: true }).click();
          await expect(page.getByRole("button", { name: "已复制", exact: true })).toBeVisible();
        }
        await page.locator("summary").click();
        await expect(page.getByText("这里的正文与折叠标题也应保持协调，不因字号变化发生裁切。")).toBeVisible();
        if (!narrow) {
          await page.locator("summary").click();
          await expect(page.getByText("这里的正文与折叠标题也应保持协调，不因字号变化发生裁切。")).toBeHidden();
        }
      }
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__typoSelectSeed")) {
          sessionStorage.setItem("__typoSelectSeed", "1");
          localStorage.clear();
          localStorage.setItem("nanobot.locale", "en");
        }
      });
      await page.goto("/browser/fixture.html?case=typography");
      const selection = () => page.evaluate(() => window.getSelection()?.toString());

      await expect(page.locator("label").filter({ hasText: "Custom" })).toHaveCSS("user-select", "none");
      const expanded = page.getByRole("button", { name: "Expanded", exact: true });
      await expanded.dblclick();
      await expect(expanded).toHaveAttribute("aria-pressed", "true");
      expect(await selection()).toBe("");

      await page.locator("code.markdown-inline-code").filter({ hasText: /^readingTextSize$/ }).dblclick();
      expect(await selection()).toMatch(/^readingTextSize ?$/);

      const composer = page.getByRole("textbox", { name: "Message input" });
      await composer.fill("editable draft");
      await composer.press("Shift+Home");
      await composer.press("Backspace");
      await expect(composer).toHaveValue("");
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__typoPersistSeed")) {
          sessionStorage.setItem("__typoPersistSeed", "1");
          localStorage.clear();
          localStorage.setItem("nanobot.locale", "en");
          localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({
            schemaVersion: 1, codeWrap: false, activityMode: "expanded", notificationSound: true,
          }));
        }
      });
      await page.goto("/browser/fixture.html?case=typography");
      const standard = page.getByRole("radio", { name: "Standard reading text", exact: true });
      await standard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(standard).toBeFocused();
      await expect(page.getByRole("tooltip")).toHaveText("Standard reading text");
      expect(await standard.evaluate(node => node.matches(":focus-visible"))).toBe(true);
      await page.keyboard.press("ArrowRight");
      const large = page.getByRole("radio", { name: "Large reading text", exact: true });
      await expect(large).toBeFocused();
      await expect(large).toBeChecked();
      await expect(page.locator(".markdown-content p").first()).toHaveCSS("line-height", `${18 * 1.6}px`);
      await page.reload();
      await expect(page.getByRole("radio", { name: "Large reading text", exact: true })).toBeChecked();
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem("nanobot-webui.settings-preferences")!))).toMatchObject({
        readingTextSize: "large", codeWrap: false, activityMode: "expanded", notificationSound: true,
      });
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__typoStressSeed")) {
          sessionStorage.setItem("__typoStressSeed", "1");
          localStorage.clear();
          localStorage.setItem("nanobot.locale", "en");
          localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({ schemaVersion: 1, readingTextSize: "large" }));
        }
      });
      await page.goto("/browser/fixture.html?case=typography&stress");
      const lastItem = page.getByText("第 30 项：中文与 English 混排的长列表内容，保持自然换行和清楚的编号。", { exact: true });
      await lastItem.click();
      await expect(lastItem).toBeVisible();
      await expect(lastItem).toHaveCSS("font-size", "18px");
      const pre = page.locator(".code-content pre").last();
      await expect(pre).toContainText('const item79 = "第 80 行 — readable code";');
      await expect(pre).toHaveCSS("font-size", "15.75px");
      const finalLine = pre.getByText('"第 80 行 — readable code"', { exact: true });
      await finalLine.click();
      await expect(finalLine).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.getByRole("button", { name: "Copy code", exact: true }).last().click();
      await expect(page.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
      const input = page.getByRole("textbox", { name: "Message input", exact: true });
      await input.fill("读完长内容后仍然可以发送。Still usable.");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await expect(page.locator("[data-user-text-bubble]").last()).toContainText("Still usable.");
    } finally {
      await page.close();
    }
  }
});

test.describe("touch composer typography", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("touch composer keeps literal mention metrics and a safe editable minimum", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
    await page.goto("/browser/fixture.html?case=typography");
    const readingGroup = page.getByRole("radiogroup", { name: "Reading text size", exact: true });
    await expect(readingGroup.getByRole("radio")).toHaveCount(3);
    const radios = await readingGroup.getByRole("radio").all();
    for (const [index, radio] of radios.entries()) {
      await radio.scrollIntoViewIfNeeded();
      const target = await radio.boundingBox();
      expect(target!.width).toBeGreaterThanOrEqual(44);
      expect(target!.height).toBeGreaterThanOrEqual(44);
      for (const edge of [-20, 20]) {
        await radios[(index + 1) % radios.length].tap();
        await page.touchscreen.tap(target!.x + target!.width / 2, target!.y + target!.height / 2 + edge);
        await expect(radio).toBeChecked();
      }
    }
    const input = page.getByRole("textbox", { name: "Message input", exact: true });
    const overlay = page.locator(".thread-composer-input > div[aria-hidden]");
    const layers = page.locator(".thread-composer-input > :is(div[aria-hidden], textarea)");
    const readingSizes = [
      ["small", "Small reading text", 16],
      ["standard", "Standard reading text", 16],
      ["large", "Large reading text", 18],
    ] as const;
    await input.fill("中文 English @typography 混排\n多行内容与光标保持一致，继续输入 more text.\n最后一行。");
    for (const [size, label, fontSize] of readingSizes) {
      await readingGroup.getByRole("radio", { name: label, exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-reading-text-size", size);
      await expect(input).toHaveCSS("font-size", `${fontSize}px`);
      await input.focus();
      await expect(overlay).toContainText("@typography");
      const [decoration, text] = await readMetrics(layers);
      expect(text.size).toBe(fontSize);
      expect(decoration).toEqual(text);
      expect(text.autospace).toBe("no-autospace");
      expect(await input.evaluate(node => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
      expect(await page.evaluate(() => visualViewport?.scale)).toBe(1);
    }
    await input.fill([...Array.from({ length: 18 }, (_, i) => `第 ${i + 1} 行 中文 English @typography 光标与装饰层。`), "最后一行。"].join("\n"));
    for (const [size, label, fontSize] of readingSizes) {
      await readingGroup.getByRole("radio", { name: label, exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-reading-text-size", size);
      await expect(input).toHaveCSS("font-size", `${fontSize}px`);
      await input.focus();
      await input.press("Control+End");
      expect(await input.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
      await expect.poll(async () => Math.abs(await input.evaluate(node => node.scrollTop) - await overlay.evaluate(node => node.scrollTop))).toBeLessThanOrEqual(1);
      const [decoration, text] = await readMetrics(layers);
      expect(text.size).toBe(fontSize);
      expect(decoration).toEqual(text);
    }
    await page.keyboard.press("End");
    await page.keyboard.type("追加文字");
    await expect(input).toHaveValue(/最后一行。追加文字$/);
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(page.locator("[data-user-text-bubble]").last()).toContainText("最后一行。追加文字");
  });
});

test("reading typography prose measure, heading proximity, settled text-wrap, and calibrated fallback metrics", async ({ context }) => {
  test.setTimeout(120_000);
  const loadedPage = await context.newPage();
  const fallbackPage = await context.newPage();
  try {
    for (const page of [loadedPage, fallbackPage]) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.addInitScript(() => {
        localStorage.clear();
        localStorage.setItem("nanobot.locale", "zh-CN");
        localStorage.setItem("nanobot-webui.theme", "light");
      });
    }
    await fallbackPage.route("**/*.woff2", (route) => route.abort());

    await loadedPage.goto("/browser/fixture.html?case=typography");
    const preview = loadedPage.locator('section[aria-label="Reading preview"] .markdown-content');
    const firstParagraph = preview.locator("> p").first();
    await expect(firstParagraph).toBeVisible();
    await expect(preview.locator(".katex")).toHaveCount(7);
    await loadedPage.evaluate(() => document.fonts.ready);

    const bodyStyle = await firstParagraph.evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        family: style.fontFamily,
        textWrap: style.getPropertyValue("text-wrap"),
        width: node.getBoundingClientRect().width,
      };
    });
    expect(bodyStyle.family).toContain("Open Sans");
    expect(bodyStyle.family).toContain("Open Sans Fallback");
    expect(bodyStyle.family).toContain("PingFang SC");
    expect(bodyStyle.family).toContain("Noto Sans SC");
    expect(bodyStyle.family).toContain("Microsoft YaHei");
    expect(bodyStyle.textWrap).toBe("pretty");

    // Streaming prose stays greedy-wrapped to prevent line bounces during reveal.
    const streamingWrap = await preview.evaluate((node) => {
      node.classList.add("markdown-streaming");
      const wrap = getComputedStyle(node.querySelector("p")!).getPropertyValue("text-wrap");
      node.classList.remove("markdown-streaming");
      return wrap;
    });
    expect(streamingWrap).toBe("wrap");

    // Two-tier editorial measure: 42 * reading-size for prose vs full column for tables/code.
    expect(bodyStyle.width).toBeGreaterThanOrEqual(670);
    expect(bodyStyle.width).toBeLessThanOrEqual(674);
    const tableWidth = await preview.getByTestId("markdown-data-table").first().evaluate((node) => node.getBoundingClientRect().width);
    const codeWidth = await preview.locator(".code-content").first().evaluate((node) => node.getBoundingClientRect().width);
    expect(tableWidth).toBeGreaterThanOrEqual(750);
    expect(codeWidth).toBeGreaterThanOrEqual(750);

    // Heading optical tracking, tighter display leading, and proximity ("上宽下紧").
    for (const selector of ["h1", "h2"] as const) {
      const heading = await preview.locator(selector).first().evaluate((node) => {
        const style = getComputedStyle(node);
        return {
          size: parseFloat(style.fontSize),
          line: parseFloat(style.lineHeight),
          letterSpacing: parseFloat(style.letterSpacing),
        };
      });
      expect(heading.letterSpacing).toBeLessThan(0);
      expect(heading.line / heading.size).toBeLessThanOrEqual(1.26);
    }

    for (const selector of ["h2", "h3", "h4"] as const) {
      const gaps = await preview.locator(selector).first().evaluate((node) => {
        const prev = node.previousElementSibling!.getBoundingClientRect();
        const curr = node.getBoundingClientRect();
        const next = node.nextElementSibling!.getBoundingClientRect();
        return { above: curr.top - prev.bottom, below: next.top - curr.bottom };
      });
      expect(gaps.above).toBeGreaterThan(0);
      expect(gaps.below).toBeGreaterThan(0);
      expect(gaps.above / gaps.below).toBeGreaterThanOrEqual(2.5);
    }

    // Prose measure scales up proportionally at large reading size (42 * 18 = 756px).
    await loadedPage.getByRole("radio", { name: "阅读字号：大", exact: true }).click();
    await expect(loadedPage.locator("html")).toHaveAttribute("data-reading-text-size", "large");
    const largeWidth = await firstParagraph.evaluate((node) => node.getBoundingClientRect().width);
    expect(largeWidth).toBeGreaterThanOrEqual(754);
    expect(largeWidth).toBeLessThanOrEqual(760);

    // Elastic reading column expands for large custom sizes instead of clamping prose to 792px.
    const customInput = loadedPage.getByRole("spinbutton", { name: "自定义字号", exact: true });
    await customInput.click();
    await customInput.fill("24");
    await expect(loadedPage.locator("html")).toHaveAttribute("data-reading-text-size", "custom");
    await expect(firstParagraph).toHaveCSS("font-size", "24px");
    const customLargeWidth = await firstParagraph.evaluate((node) => node.getBoundingClientRect().width);
    expect(customLargeWidth).toBeGreaterThanOrEqual(1004);
    expect(customLargeWidth).toBeLessThanOrEqual(1012);

    // Dense diff code preserves a 12px (0.75rem) legibility floor at 14px custom reading size.
    await customInput.fill("14");
    await customInput.press("Enter");
    await expect(firstParagraph).toHaveCSS("font-size", "14px");
    await expect(loadedPage.locator('[data-testid="file-edit-diff"] .text-code-dense').first()).toHaveCSS("font-size", "12px");

    await loadedPage.getByRole("radio", { name: "阅读字号：标准", exact: true }).click();
    await expect(loadedPage.locator("html")).toHaveAttribute("data-reading-text-size", "standard");

    // Browser root font-size zoom scales rem-based reading prose and code proportionally.
    await loadedPage.evaluate(() => { document.documentElement.style.fontSize = "20px"; });
    await expect(firstParagraph).toHaveCSS("font-size", "20px");
    await expect(preview.locator(".code-content pre").first()).toHaveCSS("font-size", "17.5px");
    await loadedPage.evaluate(() => { document.documentElement.style.fontSize = ""; });
    await expect(firstParagraph).toHaveCSS("font-size", "16px");

    // Appearance controls group by proximity without redundant inner top dividers.
    await expect(loadedPage.locator('.appearance-reading-controls [data-settings-target="appearance:streaming-text"]')).toHaveCSS("border-top-width", "0px");
    await expect(loadedPage.locator('.appearance-reading-controls [data-settings-target="appearance:code-wrap"]')).toHaveCSS("border-top-width", "0px");
    await expect(loadedPage.locator(".appearance-reading-preview")).toHaveCSS("border-top-width", "1px");

    // Calibrated Open Sans Fallback keeps paragraph line count and height aligned before webfont swap.
    await fallbackPage.goto("/browser/fixture.html?case=typography");
    await expect(fallbackPage.locator('section[aria-label="Reading preview"] .markdown-content > p').first()).toBeVisible();
    await fallbackPage.evaluate(() => document.fonts.ready);
    const measureParagraphs = async (page: typeof loadedPage) =>
      page.locator('section[aria-label="Reading preview"] .markdown-content > p').evaluateAll((nodes) =>
        nodes.map((node) => {
          const rect = node.getBoundingClientRect();
          const line = parseFloat(getComputedStyle(node).lineHeight);
          return { height: rect.height, lines: Math.round(rect.height / line) };
        }),
      );
    const loadedMetrics = await measureParagraphs(loadedPage);
    const fallbackMetrics = await measureParagraphs(fallbackPage);
    expect(fallbackMetrics).toHaveLength(loadedMetrics.length);
    for (let index = 0; index < loadedMetrics.length; index += 1) {
      expect(fallbackMetrics[index].lines).toBe(loadedMetrics[index].lines);
      expect(Math.abs(fallbackMetrics[index].height - loadedMetrics[index].height)).toBeLessThanOrEqual(4);
    }
  } finally {
    await loadedPage.close();
    await fallbackPage.close();
  }
});
