import { expect, test, type Locator, type Page } from "@playwright/test";

const longEditPath = "C:/Users/HR/.nanobot-ncode/workspace/artifacts/nan284-local-file-attachments/review-fixes-20261022-133833/serve_fixture.py";
const imageEditPath = longEditPath.replace("serve_fixture.py", "screenshot.png");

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
  await expect.poll(() => wrapper.evaluate(node => {
    const rowHeight = Math.floor((parseFloat(getComputedStyle(node).lineHeight) + 2) * 64) / 64;
    return node.getBoundingClientRect().height >= 600 * rowHeight - 1;
  })).toBe(true);
}

async function expectReadOnlyDiffLayout(page: Page) {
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
}

test("read-only diffs preserve source, colors, reading sizes, custom grammar, custom backgrounds, and cache updates", async ({ context }) => {
  test.setTimeout(120_000);
  for (const dark of [false, true]) {
    const page = await context.newPage();
    try {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.setViewportSize({ width: dark ? 390 : 1280, height: 900 });
      await page.addInitScript(theme => {
        if (!sessionStorage.getItem("__diffSeed")) {
          sessionStorage.setItem("__diffSeed", "1");
          localStorage.clear();
          localStorage.setItem("nanobot.locale", "en");
          localStorage.setItem("nanobot-webui.theme", theme);
        }
      }, dark ? "dark" : "light");
      await page.goto("/browser/fixture.html?case=file-diff");
      await expectReadOnlyDiffLayout(page);

      await page.setViewportSize({ width: dark ? 1280 : 390, height: 900 });
      await expectReadOnlyDiffLayout(page);

      const tsx = page.getByRole("region", { name: "Status.tsx", exact: true });
      const rows = tsx.locator("[data-code] [data-line]");
      const callbacks = page.getByRole("region", { name: "callbacks.tsx", exact: true });
      await page.getByRole("button", { name: "Toggle theme" }).click();
      await expect(page.locator("html")).toHaveClass(dark ? "" : "dark");
      await expect(rows).toHaveCount(5);
      await expectKeywordColor(rows);
      for (const [text, variable] of [["\"yes\"", "--code-string"], ["new", "--code-keyword"], ["save", "--code-function"], ["=>", "--code-function"], ["className", "--code-property"], ["span", "--code-property"]]) {
        await expectTokenColor(callbacks, text, variable);
      }

      if (!dark) {
        await expect(page.locator("html")).not.toHaveAttribute("data-theme-transition");
        await page.getByRole("button", { name: "Toggle theme" }).click();
        await expect(page.locator("html")).toHaveClass("");
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.evaluate(() => { delete document.documentElement.dataset.readingTextSize; });
        const diff = tsx.getByTestId("file-edit-diff");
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

        await expect(rows.nth(3)).toHaveText('  return <span className="badge">ready</span>;');
        await page.getByRole("button", { name: "Change source" }).click();
        await expect(rows.nth(3)).toHaveText('  return <span className="badge">updated</span>;');
        await expectKeywordColor(rows);
        const gap = page.getByRole("region", { name: "separated.ts", exact: true }).getByTestId("file-edit-diff-hunk-gap");
        await page.getByRole("button", { name: "Chinese", exact: true }).click();
        await expect(gap).toContainText("21");
        await expect(gap).toHaveText("…  已隐藏 21 行未修改内容");
      }
      expect(errors).toEqual([]);
    } finally {
      await page.close();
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
});

test("large and windowed diffs retain bounded expansion, coordinates, truncated-file actions, and toggle focus ring", async ({ context }) => {
  test.setTimeout(120_000);
  const page = await context.newPage();
  try {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
      if (!sessionStorage.getItem("__diffLargeSeed")) {
        sessionStorage.setItem("__diffLargeSeed", "1");
        localStorage.clear();
        localStorage.setItem("nanobot.locale", "en");
      }
    });
    await page.goto("/browser/fixture.html?case=file-diff");
    const scroller = page.getByTestId("diff-fixture-scroller");

    const long = page.getByRole("region", { name: "long.ts", exact: true });
    const toggle = long.getByTestId("file-edit-diff-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(long.locator("diffs-container")).toHaveCount(0);
    await toggle.click();
    await expect(long.locator("[data-code] [data-line]")).toHaveCount(160);
    await expect(long.locator("[data-code] [data-line]").last()).toHaveText('export const item160 = "第 160 行 — readable code";');
    await long.getByTestId("file-edit-diff-expand-lines").click();
    await expect(long.getByTestId("file-edit-diff-expand-lines")).toHaveText("Show 200 more lines");
    await long.getByTestId("file-edit-diff-expand-all").click();
    await expectExpandedDiff(long);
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
    await toggle.click();
    await expect(long.getByTestId("file-edit-diff")).toHaveCount(0);

    const truncated = page.getByRole("region", { name: "truncated.ts", exact: true });
    await truncated.getByTestId("file-edit-diff-toggle").click();
    await expect(truncated.getByTestId("file-edit-diff-truncated")).toContainText("Diff truncated");
    await truncated.getByTestId("file-edit-diff-open-file").click();
    await expect(page.getByRole("status", { name: "Opened file" })).toHaveText("/fixture/truncated.ts");
    await truncated.getByTestId("file-edit-diff-toggle").click();

    for (const file of ["worker.ts", "long-separated.ts"]) {
      await scroller.evaluate(node => { node.scrollTop = 0; });
      const section = page.getByRole("region", { name: file, exact: true });
      const sectionToggle = section.getByTestId("file-edit-diff-toggle");
      await sectionToggle.click();
      await expect(section.locator("[data-code] [data-line]")).toHaveCount(160);
      await expectKeywordColor(section.locator("[data-code] [data-line]"));
      await section.getByTestId("file-edit-diff-expand-all").click();
      await expectExpandedDiff(section);
      const fileSeen = new Set<number>();
      const fileHeight = await scroller.evaluate(node => node.scrollHeight);
      for (let top = 0; top <= fileHeight + 700; top += 700) {
        await scroller.evaluate((node, offset) => { node.scrollTop = offset; }, top);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const rows = await section.locator("[data-code] [data-line]").evaluateAll(nodes => nodes.map(node => ({ number: Number(node.getAttribute("data-line")), text: node.textContent?.replace(/\n$/, ""), kind: node.getAttribute("data-line-type") })));
        expect(rows.length).toBeLessThan(200);
        for (const row of rows) {
          const index = file === "long-separated.ts" ? Math.floor((row.number - 1) / 500) * 200 + (row.number - 1) % 500 + 1 : row.number;
          expect(row.text).toBe(`export const item${index} = "第 ${index} 行 — readable code";${file === "worker.ts" ? ` // ${"worker source ".repeat(10)}` : ""}`);
          expect(row.kind).toBe("change-addition");
          fileSeen.add(index);
        }
        expect(await scroller.evaluate(node => node.scrollHeight)).toBe(fileHeight);
      }
      expect([...fileSeen].sort((a, b) => a - b)).toEqual(Array.from({ length: 600 }, (_, i) => i + 1));
      await sectionToggle.click();
      await expect(section.getByTestId("file-edit-diff")).toHaveCount(0);
    }

    // Diff toggle stays quiet on Shift+click and Escape, then shows ring on keyboard Tab
    await scroller.evaluate(node => { node.scrollTop = 0; });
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

    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

test("native selection survives moving diff windows and releases pinned rows across diff types", async ({ context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: 1280, height: 700 });
    await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
    await page.goto("/browser/fixture.html?case=file-diff");
    const scroller = page.getByTestId("diff-fixture-scroller");
    for (const [file, renderedIndex, sourceLine, reverse] of [["long.ts", 58, 59, false], ["long-separated.ts", 249, 550, true]] as const) {
      await scroller.evaluate(node => { node.scrollTop = 0; });
      const section = page.getByRole("region", { name: file, exact: true });
      const toggle = section.getByTestId("file-edit-diff-toggle");
      await toggle.click();
      await expectKeywordColor(section.locator("[data-code] [data-line]"));
      await section.getByTestId("file-edit-diff-expand-all").click();
      await expectExpandedDiff(section);
      const height = await scroller.evaluate(node => node.scrollHeight);
      await section.getByTestId("syntax-highlighted-diff-hunk").evaluate((node, index) => {
        const scroller = document.querySelector<HTMLElement>('[data-testid="diff-fixture-scroller"]')!;
        const lineHeight = parseFloat(getComputedStyle(node).lineHeight) + 2;
        scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + index * lineHeight - 200;
      }, renderedIndex);
      const line = section.locator(`[data-code] [data-line="${sourceLine}"]`);
      await expect(line).toBeVisible();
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
      await toggle.click();
      await expect(section.getByTestId("file-edit-diff")).toHaveCount(0);
    }
  } finally {
    await page.close();
  }
});

test("file edit paths preserve statistics and reveal full paths at 360px and 1024px", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/browser/fixture.html?case=file-edit-path");
  const timeline = page.getByRole("region", { name: "File edits", exact: true });
  const references = timeline.getByTestId("activity-file-reference");
  await expect(references).toHaveCount(4);

  for (const width of [360, 1024]) {
    await page.setViewportSize({ width, height: 800 });
    await page.mouse.move(0, 0);
    for (let index = 0; index < 4; index++) {
      const row = timeline.getByTestId("activity-step").nth(index);
      const stats = row.getByTestId("activity-diff-pair");
      await expect(stats).toHaveText(index === 1 ? "+33" : "+12345-6789");
      const geometry = await row.evaluate((element) => {
        const path = element.querySelector('[data-testid="activity-file-reference"]')!.getBoundingClientRect();
        const stats = element.querySelector('[data-testid="activity-diff-pair"]')!.getBoundingClientRect();
        return { pathRight: path.right, statsLeft: stats.left, statsRight: stats.right, rowRight: element.getBoundingClientRect().right };
      });
      expect(geometry.pathRight).toBeLessThanOrEqual(geometry.statsLeft);
      expect(geometry.statsRight).toBeLessThanOrEqual(geometry.rowRight);
    }
    const longPath = references.first();
    await expect(longPath).toContainText("…");
    await expect(references.nth(1)).not.toContainText("…");
    const filename = longPath.locator(".font-semibold");
    const tail = await filename.evaluate((element) => {
      const clip = element.parentElement!.parentElement!.getBoundingClientRect();
      const name = element.getBoundingClientRect();
      return { left: name.left, right: name.right, clipLeft: clip.left, clipRight: clip.right };
    });
    expect(tail.left).toBeGreaterThanOrEqual(tail.clipLeft - 1);
    expect(tail.right).toBeLessThanOrEqual(tail.clipRight + 1);
    await references.nth(1).hover();
    await expect(page.getByRole("tooltip")).toHaveText("src/verify.py");
    await longPath.hover();
    const hint = page.getByRole("tooltip");
    await expect(hint).toHaveText(longEditPath);
    const surface = page.locator('[data-radix-popper-content-wrapper] > [data-state="delayed-open"], [data-radix-popper-content-wrapper] > [data-state="instant-open"]');
    const hintBounds = await surface.boundingBox();
    expect(hintBounds!.x).toBeGreaterThanOrEqual(0);
    expect(hintBounds!.x + hintBounds!.width).toBeLessThanOrEqual(width);
    expect(await surface.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.mouse.move(0, 0, { steps: 2 });
    await page.keyboard.press("Escape");
    await expect(hint).toBeHidden();

    const imagePath = page.getByTestId("interactive-image-file-reference");
    await expect(imagePath).toContainText("…");
    const imageName = imagePath.locator(".font-semibold");
    await expect(imageName).toHaveCSS("color", "rgb(32, 119, 129)");
    await imagePath.hover();
    await expect(imageName).toHaveCSS("color", "rgb(27, 99, 110)");
    await expect(hint).toContainText(imageEditPath);
    await expect(surface.locator(".select-text")).toHaveText(imageEditPath);
    await expect(page.getByTestId("file-image-quick-look")).toHaveCount(1);
    await expect(surface.locator('[data-testid="file-image-quick-look"] img:visible')).toHaveCount(1);
    expect(await surface.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.mouse.move(0, 0);
    await imagePath.focus();
    await expect(hint).toContainText(imageEditPath);
    await imagePath.press("Escape");
    await expect(hint).toBeHidden();

    const expandable = page.getByRole("region", { name: "Expandable file edits", exact: true });
    const marker = expandable.getByTestId("file-edit-status");
    await expect(marker).toHaveText("Edited");
    await marker.hover();
    await expect(hint).toHaveText("Edited");
    await page.mouse.move(0, 0, { steps: 2 });
    await page.keyboard.press("Escape");
    await expect(hint).toBeHidden();
    const toggle = expandable.getByTestId("file-edit-diff-toggle");
    const diff = expandable.getByTestId("file-edit-diff");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(diff).toBeVisible();
    await expect(page.getByLabel("Opened file")).toBeEmpty();
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(diff).toBeHidden();
    const counts = (await expandable.getByTestId("activity-diff-pair").boundingBox())!;
    await page.mouse.click(counts.x + counts.width / 2, counts.y + counts.height / 2);
    await expect(diff).toBeVisible();
    await toggle.press("Space");
    await expect(diff).toBeHidden();

    await page.setViewportSize({ width: 1600, height: 800 });
    await timeline.evaluate((element) => { (element as HTMLElement).style.maxWidth = "none"; });
    await expect(longPath).not.toContainText("…");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width, height: 800 });
    await timeline.evaluate((element) => { (element as HTMLElement).style.maxWidth = "640px"; });
    await expect(longPath).toContainText("…");
    await expect(references.nth(1)).not.toContainText("…");
  }
});
