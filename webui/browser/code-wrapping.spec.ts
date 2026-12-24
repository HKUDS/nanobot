import { expect, test, type Locator, type Page } from "@playwright/test";

const sourceText = (section: Locator) => section.locator("[data-code-text], [data-highlighted]").allTextContents().then(lines => lines.join(""));

async function expectHighlightingCore(page: Page, expected: string) {
  const code = page.getByRole("region", { name: "TypeScript", exact: true });
  await code.waitFor();
  await expect(code.getByTestId("highlighted-code")).toBeVisible();
  expect(await sourceText(code)).toBe(expected);
  for (const variable of ["keyword", "string", "property"]) {
    await expect.poll(async () => code.locator("[data-code-token]").evaluateAll((nodes, category) => {
      const probe = document.createElement("span");
      probe.style.color = `var(--code-${category})`;
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return nodes.some(node => getComputedStyle(node).color === color);
    }, variable)).toBe(true);
  }
  const ini = page.getByRole("region", { name: "INI", exact: true });
  await expect(ini.getByTestId("highlighted-code")).toContainText("host=localhost");
  await expect(ini.locator('[data-code-token][style*="--code-comment"]')).toHaveText("; comment");
  expect(await sourceText(ini)).toBe("; comment\n[server]\nhost=localhost\n");
  const hjson = page.getByRole("region", { name: "HJSON", exact: true });
  await expect(hjson.getByTestId("highlighted-code")).toContainText("host: localhost");
  expect(await sourceText(hjson)).toBe("# comment\n{ host: localhost }\n");
  await expect(page.getByRole("region", { name: "Unknown", exact: true }).getByTestId("highlighted-code")).toHaveText('<script>alert("not executable")</script>');
  await expect(page.getByRole("region", { name: "ANSI", exact: true }).getByTestId("ansi-code")).toHaveText('PASS <img src=x onerror="bad()">');
  expect(await page.locator("main script, main img").count()).toBe(0);
  for (const size of ["small", "standard", "large"]) {
    await page.evaluate(size => { document.documentElement.dataset.readingTextSize = size; }, size);
    const expectedBody = size === "small" ? 15 : size === "large" ? 18 : 16;
    await expect(code.getByTestId("highlighted-code")).toHaveCSS("font-size", `${expectedBody * 0.875}px`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
}

test("code wrapping, inline code in streaming/lists/quotes, custom background, and horizontal drag rails", async ({ context }) => {
  test.setTimeout(120_000);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__codeWrapSeed")) {
          sessionStorage.setItem("__codeWrapSeed", "1");
          localStorage.clear();
          localStorage.setItem("nanobot.locale", "en");
        }
      });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto("/browser/fixture.html?case=code-wrapping");

      const inline = page.getByTestId("inline-code-wrapping");
      const expectedInline = [
        { prefix: "Before", text: `${"word ".repeat(23)}wordx` },
        { prefix: "Before", text: `${"word ".repeat(24)}x` },
        { prefix: "Spaces", text: `begin  \t${"word ".repeat(30)}end` },
        { prefix: "Token", text: "x".repeat(180) },
        { prefix: "CJK", text: "中文".repeat(70) },
        { prefix: "Short", text: "one  \ttwo" },
      ];
      const checkInlineWrapping = async () => {
        for (const width of [390, 900]) {
          await page.setViewportSize({ width, height: 900 });
          for (const [index, { prefix, text }] of expectedInline.entries()) {
            const code = inline.locator("p").nth(index).locator("code");
            await expect(code).toHaveText(text);
            expect(await code.textContent()).toBe(text);
            const metrics = await code.evaluate(element => {
              const style = getComputedStyle(element);
              const paragraph = element.parentElement!;
              return {
                display: style.display,
                whiteSpace: style.whiteSpace,
                lines: element.getClientRects().length,
                contained: paragraph.scrollWidth <= paragraph.clientWidth + 1,
                surrounding: paragraph.textContent,
              };
            });
            expect(metrics.display).toBe("inline");
            expect(metrics.whiteSpace).toBe("break-spaces");
            expect(metrics.contained).toBe(true);
            expect(metrics.surrounding).toBe(`${prefix} ${text} after.`);
            if (width === 390 && index < 5) expect(metrics.lines).toBeGreaterThan(1);
          }
          const linkedCode = inline.locator('p a[href="https://example.com"] code');
          expect(await linkedCode.textContent()).toBe("x".repeat(180));
          const linkLayout = await linkedCode.evaluate(node => ({
            display: getComputedStyle(node).display,
            lines: node.getClientRects().length,
            contained: node.closest("p")!.scrollWidth <= node.closest("p")!.clientWidth + 1,
          }));
          expect(linkLayout.display).toBe("inline");
          expect(linkLayout.contained).toBe(true);
          if (width === 390) expect(linkLayout.lines).toBeGreaterThan(1);
          const selected = await inline.locator("p").nth(2).locator("code").evaluate(element => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const selection = window.getSelection()!;
            selection.removeAllRanges();
            selection.addRange(range);
            return selection.toString();
          });
          expect(selected).toBe(expectedInline[2].text);
          const shortSelected = await inline.locator("p").nth(5).locator("code").evaluate(element => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const selection = window.getSelection()!;
            selection.removeAllRanges();
            selection.addRange(range);
            return selection.toString();
          });
          expect(shortSelected).toBe(expectedInline[5].text);
          const table = inline.getByTestId("markdown-data-table").first();
          await expect(table.locator("code")).toHaveText(["default", "release", "private", "enabled", "compact"]);
          expect(await table.locator("code").evaluateAll(nodes => nodes.map(node => node.getClientRects().length))).toEqual([1, 1, 1, 1, 1]);
          if (width === 390) {
            expect(await table.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
            await table.evaluate(node => { node.scrollLeft = node.scrollWidth; });
            expect(await table.evaluate(node => {
              const bounds = node.getBoundingClientRect();
              const lastCell = node.querySelector("tbody td:last-child")!.getBoundingClientRect();
              return lastCell.right <= bounds.right + 1 && lastCell.left >= bounds.left - 1;
            })).toBe(true);
          }
          const outsideCode = `begin  \t${"word ".repeat(25)}end`;
          for (const code of [
            inline.getByTestId("markdown-data-table").last().locator("code"),
            inline.locator("h2 code"),
            inline.locator("li code"),
          ]) {
            expect(await code.textContent()).toBe(outsideCode);
            const keptInline = await code.evaluate(node => {
              const range = document.createRange();
              range.selectNodeContents(node);
              const selection = window.getSelection()!;
              selection.removeAllRanges();
              selection.addRange(range);
              return { display: getComputedStyle(node).display, whiteSpace: getComputedStyle(node).whiteSpace, selected: selection.toString() };
            });
            expect(keptInline).toEqual({ display: "inline", whiteSpace: "break-spaces", selected: outsideCode });
          }
          const blocks = inline.locator("[data-language='text'] pre");
          await expect(blocks).toHaveCount(2);
          for (const [index, text] of [`${"f".repeat(180)}\nsecond line`, `${"i".repeat(180)}\nindented line two`].entries()) {
            const block = blocks.nth(index);
            const content = await block.locator("code").evaluate(node => {
              const lines = [...node.querySelectorAll(":scope > span")];
              return lines.map(line => line.children[1]?.textContent ?? "").join("\n");
            });
            expect(content).toBe(text);
            expect(await block.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
          }
        }
      };

      // Inline code streaming check before completion
      await checkInlineWrapping();

      // Numbered Markdown code streaming -> complete
      await page.setViewportSize({ width: 1280, height: 900 });
      const source = await page.getByRole("textbox", { name: "Code source" }).inputValue();
      const block = page.locator('[data-language="markdown"]');
      await expect(block.getByTestId("plain-code-fallback")).toBeVisible();
      const pre = block.locator("pre");
      const numbers = pre.locator("code > span > span[aria-hidden]");
      const expected = source.split("\n").map((_, index) => String(index + 1));
      const textStart = () => pre.locator("[data-code-text]").first().evaluate(node => node.getBoundingClientRect().left);
      await expect(numbers).toHaveText(expected);
      const streamingStart = await textStart();
      await page.getByRole("button", { name: "Complete message" }).click();
      await expect(pre.locator("[data-code-token]").first()).toBeVisible();
      await expect(numbers).toHaveText(expected);
      expect(await textStart()).toBe(streamingStart);

      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(() => document.fonts.ready);
        await expect.poll(() => pre.evaluate(element => {
          const phrase = "启动器在";
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          let node: Node | null;
          while ((node = walker.nextNode())) {
            const start = node.textContent!.indexOf(phrase);
            if (start < 0) continue;
            const range = document.createRange();
            range.setStart(node, start);
            range.setEnd(node, start + 1);
            const first = range.getBoundingClientRect();
            range.setStart(node, start + phrase.length - 1);
            range.setEnd(node, start + phrase.length);
            const last = range.getBoundingClientRect();
            return {
              horizontal: Math.abs(first.y - last.y) < 1 && last.x > first.x,
              contained: element.scrollWidth <= element.clientWidth + 1,
            };
          }
          throw new Error("The Chinese phrase is missing from the rendered source");
        })).toEqual({ horizontal: true, contained: true });
      }
      await block.getByRole("button", { name: "Copy code", exact: true }).click();
      await expect.poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n", "\n")).toBe(source);

      // Inline code complete check
      await checkInlineWrapping();

      // Inline code translucent surface over custom background
      const inlineCode = inline.locator(".markdown-inline-code").first();
      await expect(inlineCode).toBeVisible();
      const original = await inlineCode.evaluate(element => getComputedStyle(element).backgroundColor);
      await page.evaluate(() => { document.documentElement.dataset.customBackground = ""; });
      for (let i = 0; i < 2; i++) {
        await expect(inlineCode).toHaveCSS("background-color", /rgba\(.+, 0\.45\)/);
        await page.evaluate(() => document.documentElement.classList.toggle("dark"));
      }
      await page.evaluate(() => { delete document.documentElement.dataset.customBackground; });
      await expect(inlineCode).toHaveCSS("background-color", original);
    } finally {
      await page.close();
    }
  }

  // Streaming message growing inline code through completion
  {
    const page = await context.newPage();
    try {
      await page.goto("/browser/fixture.html?case=code-wrapping");
      const source = page.getByRole("textbox", { name: "Inline message source" });
      const message = page.getByTestId("inline-message-wrapping");

      for (const width of [390, 900]) {
        await page.setViewportSize({ width, height: 900 });
        for (const length of [1, 119, 120, 121, 122, 260]) {
          const text = "x".repeat(length);
          await source.fill(`Before \`${text}`);
          const code = message.locator("p code");
          await expect(code).toHaveText(text);
          const layout = await code.evaluate(node => ({
            display: getComputedStyle(node).display,
            lines: node.getClientRects().length,
            contained: node.parentElement!.scrollWidth <= node.parentElement!.clientWidth + 1,
          }));
          expect(layout.display).toBe("inline");
          expect(layout.contained).toBe(true);
          if (width === 390 && length === 260) expect(layout.lines).toBeGreaterThan(1);
        }
      }

      const text = `begin  \t${"word ".repeat(30)}end`;
      await source.fill(`Before \`${text}\` after.`);
      await page.getByRole("button", { name: "Complete inline message" }).click();
      await expect(message.locator("[data-assistant-selectable]")).toHaveAttribute("data-assistant-selectable", "true");
      for (const width of [390, 900]) {
        await page.setViewportSize({ width, height: 900 });
        const code = message.locator("p code");
        await expect(code).toHaveText(text);
        expect(await code.textContent()).toBe(text);
        const result = await code.evaluate(node => {
          const range = document.createRange();
          range.selectNodeContents(node);
          const selection = window.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
          return {
            display: getComputedStyle(node).display,
            contained: node.parentElement!.scrollWidth <= node.parentElement!.clientWidth + 1,
            selected: selection.toString(),
            paragraph: node.parentElement!.textContent,
          };
        });
        expect(result).toEqual({ display: "inline", contained: true, selected: text, paragraph: `Before ${text} after.` });
      }
    } finally {
      await page.close();
    }
  }

  // Message lists and quotes keep long single-line inline code inline while preserving whitespace
  {
    const page = await context.newPage();
    try {
      await page.goto("/browser/fixture.html?case=code-wrapping");
      const source = page.getByRole("textbox", { name: "Inline message source" });
      const message = page.getByTestId("inline-message-wrapping");
      const text = `begin  \t${"word ".repeat(25)}end`;
      const cases = [
        { markdown: `- List \`${text}\` after`, target: "li", parent: "LI" },
        { markdown: `- List \`${text}\` after\n\n- Second`, target: "li", parent: "P" },
        { markdown: `> List \`${text}\` after`, target: "blockquote", parent: "P" },
        { markdown: `- List \`one  \ttwo\` after\n\n- Second`, target: "li", parent: "P", short: true },
        { markdown: "> List `one  \ttwo` after", target: "blockquote", parent: "P", short: true },
      ];

      for (const width of [390, 900]) {
        await page.setViewportSize({ width, height: 900 });
        for (const item of cases) {
          await source.fill(item.markdown);
          const target = message.locator(item.target).first();
          const code = target.locator("code");
          const codeText = item.short ? "one  \ttwo" : text;
          await expect(code).toHaveText(codeText);
          if (item.markdown.includes("- Second")) {
            await expect(message).toContainText("Second");
          }
          const result = await code.evaluate(node => {
            const target = node.closest("li, blockquote")!;
            const range = document.createRange();
            range.selectNodeContents(target);
            const selection = window.getSelection()!;
            selection.removeAllRanges();
            selection.addRange(range);
            const style = getComputedStyle(node);
            return {
              text: node.textContent, parent: node.parentElement!.tagName,
              display: style.display, whiteSpace: style.whiteSpace, overflowX: style.overflowX,
              scrollable: node.scrollWidth > node.clientWidth,
              selected: selection.toString(),
            };
          });
          expect(result).toEqual(item.short ? {
            text: codeText, parent: item.parent, display: "inline", whiteSpace: "normal", overflowX: "visible",
            scrollable: false, selected: "List one two after",
          } : {
            text: codeText, parent: item.parent, display: "inline", whiteSpace: "break-spaces", overflowX: "visible",
            scrollable: false, selected: `List ${text} after`,
          });
        }
      }
      await source.fill(`> List \`${text}\` after`);
      await page.getByRole("button", { name: "Complete inline message" }).click();
      await expect(message.locator("[data-assistant-selectable]")).toHaveAttribute("data-assistant-selectable", "true");
      const quote = message.locator("blockquote code");
      await expect(quote).toHaveText(text);
      expect(await quote.evaluate(node => ({
        display: getComputedStyle(node).display,
        whiteSpace: getComputedStyle(node).whiteSpace,
        overflowX: getComputedStyle(node).overflowX,
      }))).toEqual({ display: "inline", whiteSpace: "break-spaces", overflowX: "visible" });
    } finally {
      await page.close();
    }
  }

  // Drag wide content without scrolling past the first rows at 390px and 1280px
  const table = ["| File | Description |", "|---|---|", ...Array.from({ length: 50 }, (_, i) => `| ${i} | ${"file".repeat(50)} |`)];
  const code = Array.from({ length: 50 }, (_, i) => `const line${i} = '${"long".repeat(50)}';`);
  const wideText = [...table, "", "```js", ...code, "```", "", "Done"].join("\n");
  for (const width of [390, 1280]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width, height: 720 });
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__dragWideSeed")) {
          sessionStorage.setItem("__dragWideSeed", "1");
          localStorage.clear();
          localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({ codeWrap: false }));
        }
      });
      await page.route("**/api/commands", route => route.fulfill({ json: [] }));
      await page.route("**/webui-thread/prompts*", route => route.fulfill({ json: { prompts: [] } }));
      await page.route("**/api/sessions/*/webui-thread?*", route => route.fulfill({ json: {
        schemaVersion: 3, projection: "events", has_more: false, has_pending_tool_calls: false,
        events: [
          { event: "user_message", chat_id: "boundary-a", turn_id: "t", turn_seq: 1, starts_turn: true, text: "Show the files" },
          { event: "message", chat_id: "boundary-a", turn_id: "t", turn_seq: 2, text: wideText },
          { event: "turn_end", chat_id: "boundary-a", turn_id: "t", turn_seq: 3 },
        ],
      } }));
      await page.goto("/browser/fixture.html?case=history-boundary");
      const region = page.getByTestId("thread-message-region");
      const dock = page.getByTestId("thread-composer-dock");
      const rails = region.locator('[data-scrollbar="x"]');
      for (const [index, block] of [region.getByTestId("markdown-data-table"), region.getByTestId("highlighted-code")].entries()) {
        await expect(block).toBeVisible();
        await block.evaluate(node => node.scrollIntoView({ block: "start" }));
        const rail = rails.nth(index);
        const bottom = (await dock.boundingBox())!.y;
        await expect.poll(async () => (await rail.boundingBox())?.y ?? Infinity).toBeLessThan(bottom);
        const box = (await rail.boundingBox())!;
        expect(box.y).toBeGreaterThan(bottom - 45);
        await block.evaluate(node => { node.scrollLeft = 1; });
        await expect(rail).toHaveCSS("opacity", "1");
        const start = await region.evaluate(n => n.scrollTop);
        await page.mouse.move(box.x + 4, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width, box.y + box.height / 2);
        await page.mouse.up();
        await expect.poll(() => block.evaluate(n => n.scrollWidth - n.scrollLeft - n.clientWidth)).toBeLessThan(2);
        expect(await region.evaluate(n => n.scrollTop)).toBeCloseTo(start, 0);
        await region.evaluate(n => { n.scrollTop += 160; });
        await expect.poll(async () => (await rail.boundingBox())!.y).toBeCloseTo(box.y, 0);
      }
      await region.evaluate(n => { n.scrollTop = n.scrollHeight; });
      const codeBottom = await region.locator("pre").evaluate(n => n.getBoundingClientRect().bottom);
      await expect.poll(() => rails.last().evaluate(n => n.getBoundingClientRect().bottom)).toBeCloseTo(codeBottom, 0);
    } finally {
      await page.close();
    }
  }
});

test("shared highlighting retains code, preview, large copy, and grammar-failure fallback", async ({ context }) => {
  test.setTimeout(120_000);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  // Run grammar failure first before hjson chunk can warm the HTTP cache
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__hlFailSeed")) {
          sessionStorage.setItem("__hlFailSeed", "1");
          localStorage.clear();
          localStorage.setItem("nanobot.locale", "en");
        }
      });
      const failed: string[] = [];
      const warning = page.waitForEvent("console", message => message.type() === "warning" && message.text().startsWith("Code highlighting failed."));
      await page.route(/\/hjson-[^/]*\.js(?:\?|$)/, async route => {
        failed.push(route.request().url());
        await route.abort("failed");
      });
      await page.goto("/browser/fixture.html?case=code-highlighting");
      await warning;
      expect(failed).toHaveLength(1);
      const hjson = page.getByRole("region", { name: "HJSON", exact: true });
      const source = "# comment\n{ host: localhost }\n";
      await expect(hjson.getByTestId("plain-code-fallback")).toHaveText(source);
      expect(await hjson.getByTestId("plain-code-fallback").textContent()).toBe(source);
      await hjson.getByRole("button", { name: "Copy code", exact: true }).click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(process.platform === "win32" ? source.replace(/\n/g, "\r\n") : source);
      await page.getByRole("button", { name: "Change source", exact: true }).click();
      await expect(page.getByRole("region", { name: "TypeScript", exact: true }).getByTestId("highlighted-code")).toContainText("export const updated");
      await page.getByRole("button", { name: "Toggle theme", exact: true }).click();
      expect(await hjson.getByTestId("plain-code-fallback").textContent()).toBe(source);
    } finally {
      await page.close();
    }
  }

  const expected = 'export const result = <span className="badge">中文 😀</span>;\n';
  for (const dark of [false, true]) {
    const page = await context.newPage();
    try {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.setViewportSize({ width: dark ? 390 : 1280, height: 900 });
      await page.addInitScript(theme => {
        if (!sessionStorage.getItem("__hlSeed")) {
          sessionStorage.setItem("__hlSeed", "1");
          localStorage.clear();
          localStorage.setItem("nanobot.locale", "en");
          localStorage.setItem("nanobot-webui.theme", theme);
        }
      }, dark ? "dark" : "light");
      await page.goto("/browser/fixture.html?case=code-highlighting");
      await expectHighlightingCore(page, expected);

      await page.setViewportSize({ width: dark ? 1280 : 390, height: 900 });
      await expectHighlightingCore(page, expected);

      await page.setViewportSize({ width: dark ? 390 : 1280, height: 900 });
      const code = page.getByRole("region", { name: "TypeScript", exact: true });
      await page.getByRole("button", { name: "Toggle theme", exact: true }).click();
      await expect(page.locator("html")).toHaveClass(dark ? "" : "dark");
      expect(await sourceText(code)).toBe(expected);
      await page.getByRole("button", { name: "Change source", exact: true }).click();
      await expect(code.locator("[data-code-text]").first()).toHaveText(expected.replace("result", "updated").trimEnd());
      const markdown = page.getByRole("region", { name: "Markdown", exact: true });
      await page.getByRole("button", { name: "Start streaming", exact: true }).click();
      await expect(markdown.getByTestId("plain-code-fallback")).toContainText("export const result");
      await page.getByRole("button", { name: "Finish streaming", exact: true }).click();
      await expect(markdown.getByTestId("highlighted-code")).toContainText("中文 😀");
      const preview = page.getByRole("region", { name: "File preview", exact: true });
      await expect(preview.getByTestId("viewport-code-rows")).toBeVisible();
      const original = await sourceText(preview);
      expect(original).toContain("Line 519 😀");
      expect(await page.evaluate(() => "find" in window && typeof window.find === "function" && window.find("Line 519 😀"))).toBe(true);
      await page.evaluate(() => { document.getSelection()?.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
      const scroller = preview.locator("[data-file-preview-scroll]");
      await scroller.scrollIntoViewIfNeeded();
      await scroller.evaluate(node => { node.scrollTop = node.scrollHeight; node.scrollLeft = 120; });
      await expect(preview.locator('[data-code-chunk="15"] [data-highlighted]')).toHaveAttribute("data-highlighted", "true");
      expect(await sourceText(preview)).toBe(original);
      expect(await scroller.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
      const line = preview.locator('[data-highlighted="true"]').last();
      await line.evaluate(node => {
        const range = document.createRange(); range.selectNodeContents(node);
        const selection = document.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      });
      const selected = await page.evaluate(() => document.getSelection()?.toString());
      await scroller.evaluate(node => { node.scrollTop = 0; });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(selected);
      await page.evaluate(() => { document.getSelection()?.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
      await expect(preview.locator('[data-code-chunk="0"] [data-highlighted]')).toHaveAttribute("data-highlighted", "true");
      const beforeWidth = await scroller.evaluate(node => node.scrollWidth);
      await page.getByRole("button", { name: "Toggle wrapping", exact: true }).click();
      await expect(preview.getByTestId("highlighted-code")).toHaveCSS("white-space", "pre-wrap");
      expect(await scroller.evaluate(node => node.scrollWidth)).toBeLessThan(beforeWidth);

      if (!dark) {
        await page.getByRole("button", { name: "Show large code", exact: true }).click();
        const section = page.getByRole("region", { name: "Large code", exact: true });
        await expect(section.getByTestId("highlighted-code")).toBeAttached();
        const largeExpected = Array.from({ length: 1200 }, (_, index) => `const value${index} = ${index};`).join("\n");
        expect(await sourceText(section)).toBe(largeExpected);
        await expect(section.getByTestId("highlighted-code").locator("span[aria-hidden]").last()).toHaveText("1200");
        await section.getByRole("button", { name: "Copy code", exact: true }).click();
        const clipboardText = process.platform === "win32" ? largeExpected.replace(/\n/g, "\r\n") : largeExpected;
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(clipboardText);
      }
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }
});
