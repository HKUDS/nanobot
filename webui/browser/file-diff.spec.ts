import { expect, test, type Locator } from "@playwright/test";

async function expectKeywordColor(rows: Locator) {
  await expect.poll(async () => rows.locator("span").evaluateAll(nodes => {
    const probe = document.createElement("span");
    probe.style.color = "var(--code-keyword)";
    document.body.append(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    return nodes.some(node => node.textContent?.trim() === "export" && getComputedStyle(node).color === expected);
  })).toBe(true);
}

async function expectTokenColor(section: Locator, text: string, variable: string) {
  await expect.poll(async () => section.locator("[data-line] span").evaluateAll((nodes, target) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${target.variable})`;
    document.body.append(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    return nodes.some(node => node.textContent?.trim() === target.text && getComputedStyle(node).color === expected);
  }, { text, variable })).toBe(true);
}

async function expectExpandedDiff(section: Locator) {
  const wrapper = section.getByTestId("syntax-highlighted-diff-hunk");
  // Expansion updates the window and its spacers on the next animation frame.
  await expect.poll(() => wrapper.evaluate(node => {
    const rowHeight = Math.floor((parseFloat(getComputedStyle(node).lineHeight) + 2) * 64) / 64;
    return node.getBoundingClientRect().height >= 600 * rowHeight - 1;
  })).toBe(true);
}

test("read-only diffs preserve source, colors, reading sizes, custom grammar, custom backgrounds, and cache updates", async ({ context }) => {
  test.setTimeout(120_000);
  for (const dark of [false, true]) {
    for (const narrow of [false, true]) {
      const page = await context.newPage();
      try {
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.setViewportSize({ width: narrow ? 390 : 1280, height: 900 });
        await page.addInitScript(theme => {
          localStorage.setItem("nanobot.locale", "en");
          localStorage.setItem("nanobot-webui.theme", theme);
        }, dark ? "dark" : "light");
        await page.goto("/browser/fixture.html?case=file-diff");
        const tsx = page.getByRole("region", { name: "Status.tsx", exact: true });
        const rows = tsx.locator("[data-code] [data-line]");
        await expect(rows).toHaveCount(5);
        await expect(rows.nth(2)).toHaveText('  return <span className="badge">old</span>;');
        await expect(rows.nth(3)).toHaveText('  return <span className="badge">ready</span>;');
        await expect(tsx.locator("[data-line][data-line-type=change-addition] [data-diff-span]")).not.toHaveCount(0);
        await expectKeywordColor(rows);
        for (const [size, body] of [["small", 15], ["standard", 16], ["large", 18]] as const) {
          await page.evaluate(value => { document.documentElement.dataset.readingTextSize = value; }, size);
          await expect(rows.first()).toHaveCSS("font-size", `${body * 0.75}px`);
          await expect.poll(async () => rows.first().evaluate(node => parseFloat(getComputedStyle(node).lineHeight)))
            .toBeCloseTo(body * 0.75 * 1.6);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        }
        const callbacks = page.getByRole("region", { name: "callbacks.tsx", exact: true });
        for (const [text, variable] of [["\"yes\"", "--code-string"], ["new", "--code-keyword"], ["save", "--code-function"], ["=>", "--code-function"], ["className", "--code-property"], ["span", "--code-property"]]) {
          await expectTokenColor(callbacks, text, variable);
        }
        const config = page.getByRole("region", { name: "config.ini", exact: true });
        await expect(config.locator("[data-code] [data-line]")).toHaveCount(4);
        await expectTokenColor(config, "; comment", "--code-comment");
        await expect(config.locator("[data-code] [data-line]").last()).toHaveText("host=localhost");
        const markdown = page.getByRole("region", { name: "table.md", exact: true });
        await expect(markdown.locator("[data-code] [data-line]")).toHaveCount(5);
        expect((await markdown.locator("[data-code] [data-line]").allTextContents()).map(line => line.replace(/\n$/, ""))).toEqual([
          "## 发布安排", "", "| 日期 | 角色 | 方向 |", "| --- | --- | --- |", "| 7/22 | trust / core | data-driven |",
        ]);
        await expect(page.getByRole("region", { name: "page.html", exact: true }).locator("[data-code] [data-line]"))
          .toHaveText('<script>alert("not executable")</script>');
        await expect(page.getByRole("region", { name: "bun.lock", exact: true }).locator("[data-code] [data-line]"))
          .toHaveText("unknown-language contents remain readable");
        const separated = page.getByRole("region", { name: "separated.ts", exact: true });
        await expect(separated.getByTestId("file-edit-diff-hunk-gap")).toHaveText(/21 unchanged lines hidden/);
        expect(await separated.getByTestId("file-edit-diff-hunk-gap").evaluate(node => node.closest("[data-separator]")!.getBoundingClientRect().height)).toBe(26);
        await expect(separated.locator("[data-code] [data-line]")).toHaveCount(8);
        await expect(separated.locator("[data-column-number]").last()).toContainText("27");
        await page.getByRole("button", { name: "Toggle theme" }).click();
        await expect(page.locator("html")).toHaveClass(dark ? "" : "dark");
        await expect(rows).toHaveCount(5);
        await expectKeywordColor(rows);
        for (const [text, variable] of [["\"yes\"", "--code-string"], ["new", "--code-keyword"], ["save", "--code-function"], ["=>", "--code-function"], ["className", "--code-property"], ["span", "--code-property"]]) {
          await expectTokenColor(callbacks, text, variable);
        }
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
  }

  {
    const page = await context.newPage();
    try {
      const worker = page.waitForEvent("worker");
      await page.goto("/browser/fixture.html?case=file-diff&shiki");
      await worker;
      const config = page.getByRole("region", { name: "config.hjson", exact: true });
      await expectTokenColor(config, "# shared settings", "--code-comment");
      await expect(config.locator("[data-line][data-line-type=change-addition]")).toHaveText("host: localhost");
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        localStorage.setItem("nanobot.locale", "en");
        localStorage.setItem("nanobot-webui.theme", "light");
      });
      await page.goto("/browser/fixture.html?case=file-diff");
      const diff = page.getByRole("region", { name: "Status.tsx", exact: true }).getByTestId("file-edit-diff");
      const contextLine = diff.locator("[data-line][data-line-type=context]").first();
      await expect(contextLine).toBeVisible();
      await page.evaluate(() => { document.documentElement.dataset.customBackground = ""; });
      for (let i = 0; i < 2; i++) {
        await expect(contextLine).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await expect(diff).toHaveCSS("backdrop-filter", "blur(12px)");
        await expect(diff.locator("[data-line][data-line-type=change-addition]")).toContainText("ready");
        await page.getByRole("button", { name: "Toggle theme" }).click();
      }
      await page.evaluate(() => { delete document.documentElement.dataset.customBackground; });
      await expect(contextLine).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

      const section = page.getByRole("region", { name: "Status.tsx", exact: true });
      await expect(section.locator("[data-code] [data-line]").nth(3)).toHaveText('  return <span className="badge">ready</span>;');
      await page.getByRole("button", { name: "Change source" }).click();
      await expect(section.locator("[data-code] [data-line]").nth(3)).toHaveText('  return <span className="badge">updated</span>;');
      await expectKeywordColor(section.locator("[data-code] [data-line]"));
      const gap = page.getByRole("region", { name: "separated.ts", exact: true }).getByTestId("file-edit-diff-hunk-gap");
      await page.getByRole("button", { name: "Chinese", exact: true }).click();
      await expect(gap).toContainText("21");
      await expect(gap).toHaveText("…  已隐藏 21 行未修改内容");
    } finally {
      await page.close();
    }
  }
});

test("large and windowed diffs retain bounded expansion, coordinates, and truncated-file actions", async ({ context }) => {
  test.setTimeout(120_000);
  {
    const page = await context.newPage();
    try {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.goto("/browser/fixture.html?case=file-diff");
      const long = page.getByRole("region", { name: "long.ts", exact: true });
      const toggle = long.getByTestId("file-edit-diff-toggle");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(long.locator("diffs-container")).toHaveCount(0);
      await toggle.click();
      await expect(long.locator("[data-code] [data-line]")).toHaveCount(160);
      await expect(long.locator("[data-code] [data-line]").last()).toHaveText('export const item160 = "第 160 行 — readable code";');
      await long.getByTestId("file-edit-diff-expand-lines").click();
      await expectExpandedDiff(long);
      const scroller = page.getByTestId("diff-fixture-scroller");
      const seen = new Set<number>();
      const height = await scroller.evaluate(node => node.scrollHeight);
      for (let top = 0; top <= height + 700; top += 700) {
        await scroller.evaluate((node, offset) => { node.scrollTop = offset; }, top);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const rows = await long.locator("[data-code] [data-line]").evaluateAll(nodes => nodes.map(node => ({ number: Number(node.getAttribute("data-line")), text: node.textContent?.replace(/\n$/, "") })));
        expect(rows.length).toBeLessThan(200);
        for (const row of rows) {
          expect(row.text).toBe(`export const item${row.number} = "第 ${row.number} 行 — readable code";`);
          seen.add(row.number);
        }
        expect(await scroller.evaluate(node => node.scrollHeight)).toBe(height);
      }
      expect([...seen].sort((a, b) => a - b)).toEqual(Array.from({ length: 600 }, (_, i) => i + 1));
      await expect(long.locator("[data-code] [data-line]").last()).toHaveText('export const item600 = "第 600 行 — readable code";');
      await long.getByTestId("file-edit-diff-collapse-lines").click();
      await expect(long.locator("[data-code] [data-line]")).toHaveCount(160);
      await toggle.click();
      await expect(long.getByTestId("file-edit-diff")).toHaveCount(0);
      await toggle.click();
      await expect(long.locator("[data-code] [data-line]")).toHaveCount(160);
      const truncated = page.getByRole("region", { name: "truncated.ts", exact: true });
      await truncated.getByTestId("file-edit-diff-toggle").click();
      await expect(truncated.getByTestId("file-edit-diff-truncated")).toContainText("Diff truncated");
      await truncated.getByTestId("file-edit-diff-open-file").click();
      await expect(page.getByRole("status", { name: "Opened file" })).toHaveText("/fixture/truncated.ts");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }

  for (const file of ["worker.ts", "long-separated.ts"]) {
    const page = await context.newPage();
    try {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.goto("/browser/fixture.html?case=file-diff");
      const section = page.getByRole("region", { name: file, exact: true });
      await section.getByTestId("file-edit-diff-toggle").click();
      await expect(section.locator("[data-code] [data-line]")).toHaveCount(160);
      await expectKeywordColor(section.locator("[data-code] [data-line]"));
      await section.getByTestId("file-edit-diff-expand-lines").click();
      await expectExpandedDiff(section);
      const scroller = page.getByTestId("diff-fixture-scroller");
      const seen = new Set<number>();
      const height = await scroller.evaluate(node => node.scrollHeight);
      for (let top = 0; top <= height + 700; top += 700) {
        await scroller.evaluate((node, offset) => { node.scrollTop = offset; }, top);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const rows = await section.locator("[data-code] [data-line]").evaluateAll(nodes => nodes.map(node => ({ number: Number(node.getAttribute("data-line")), text: node.textContent?.replace(/\n$/, ""), kind: node.getAttribute("data-line-type") })));
        expect(rows.length).toBeLessThan(200);
        for (const row of rows) {
          const index = file === "long-separated.ts" ? Math.floor((row.number - 1) / 500) * 200 + (row.number - 1) % 500 + 1 : row.number;
          expect(row.text).toBe(`export const item${index} = "第 ${index} 行 — readable code";${file === "worker.ts" ? ` // ${"worker source ".repeat(10)}` : ""}`);
          expect(row.kind).toBe("change-addition");
          seen.add(index);
        }
        expect(await scroller.evaluate(node => node.scrollHeight)).toBe(height);
      }
      expect([...seen].sort((a, b) => a - b)).toEqual(Array.from({ length: 600 }, (_, i) => i + 1));
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }
});

test("native selection survives moving diff windows and releases pinned rows across diff types", async ({ context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  for (const [file, renderedIndex, sourceLine, reverse] of [["long.ts", 58, 59, false], ["long-separated.ts", 249, 550, true]] as const) {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1280, height: 700 });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.goto("/browser/fixture.html?case=file-diff");
      const section = page.getByRole("region", { name: file, exact: true });
      await section.getByTestId("file-edit-diff-toggle").click();
      await expectKeywordColor(section.locator("[data-code] [data-line]"));
      await section.getByTestId("file-edit-diff-expand-lines").click();
      await expectExpandedDiff(section);
      const scroller = page.getByTestId("diff-fixture-scroller");
      const height = await scroller.evaluate(node => node.scrollHeight);
      await section.getByTestId("syntax-highlighted-diff-hunk").evaluate((node, index) => {
        const scroller = document.querySelector<HTMLElement>('[data-testid="diff-fixture-scroller"]')!;
        const lineHeight = parseFloat(getComputedStyle(node).lineHeight) + 2;
        scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + index * lineHeight - 200;
      }, renderedIndex);
      const line = section.locator(`[data-code] [data-line="${sourceLine}"]`);
      await expect(line).toBeVisible();
      // Settle the scheduled window update before beginning a physical drag.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const box = await line.evaluate(node => {
        const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode()!;
        const range = document.createRange();
        range.setStart(text, 0);
        range.setEnd(text, 1);
        const bounds = range.getBoundingClientRect();
        return { x: bounds.x, y: bounds.y, height: bounds.height };
      });
      const left = box.x + 1;
      const right = left + 200;
      await page.mouse.move(reverse ? right : left, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(reverse ? left : right, box.y + box.height / 2, { steps: 8 });
      await page.mouse.up();
      const selected = await page.evaluate(() => document.getSelection()!.toString());
      expect(selected).toContain("export const");
      const first = Number(await section.locator("[data-code] [data-line]").first().getAttribute("data-line"));
      await scroller.evaluate(node => { node.scrollTop += 3200; });
      await expect.poll(() => section.locator("[data-code] [data-line]").count()).toBeGreaterThan(200);
      expect(await page.evaluate(() => document.getSelection()!.toString())).toBe(selected);
      await page.keyboard.press("ControlOrMeta+C");
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(selected);
      await expect(line).toBeAttached();
      expect(await scroller.evaluate(node => node.scrollHeight)).toBe(height);
      const last = section.locator("[data-code] [data-line]").last();
      expect(Number(await last.getAttribute("data-line"))).toBeGreaterThan(sourceLine + 100);
      await page.evaluate(() => document.getSelection()!.removeAllRanges());
      await expect.poll(() => section.locator("[data-code] [data-line]").count()).toBeLessThan(200);
      expect(Number(await section.locator("[data-code] [data-line]").first().getAttribute("data-line"))).toBeGreaterThan(first);
      await expect(line).toHaveCount(0);
    } finally {
      await page.close();
    }
  }
});

test("diff toggle stays quiet on Shift+click and Escape, then shows ring on keyboard Tab", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=file-diff");
  const toggle = page.getByRole("region", { name: "long.ts", exact: true }).getByTestId("file-edit-diff-toggle");
  await page.keyboard.down("Shift");
  await toggle.click();
  await page.keyboard.press("Escape");
  await page.keyboard.up("Shift");
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveCSS("outline-style", "none");
  await expect(toggle).toHaveCSS("box-shadow", "none");

  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(toggle).toBeFocused();
  expect(await toggle.evaluate((node) => getComputedStyle(node).boxShadow)).not.toBe("none");
});
