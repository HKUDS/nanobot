import { expect, test, type Page } from "@playwright/test";
import { canonicalThreadPayload } from "../src/tests/thread-test-payload";

const draftStart = process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home";
const draftEnd = process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End";

const history = canonicalThreadPayload({
  schemaVersion: 3,
  messages: [
    { id: "question", role: "user", content: "Explain stable layout.", createdAt: 1_700_000_000_000 },
    {
      id: "answer", role: "assistant", createdAt: 1_700_000_001_000,
      content: Array.from({ length: 25 }, (_, index) =>
        `## Section ${index + 1}\n\nA completed answer stays in place while the next draft is edited. 中文与 English 混排，保持阅读位置稳定。`,
      ).join("\n\n"),
    },
  ],
});

async function openThread(page: Page) {
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.route("**/api/commands", route => route.fulfill({ json: { commands: [] } }));
  await page.route("**/api/sessions/*/webui-thread?*", route => route.fulfill({ json: history }));
  await page.goto("/browser/fixture.html?case=thread-loading");
  await page.getByRole("heading", { name: "Section 25", exact: true }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  const input = page.getByRole("textbox", { name: "Message input", exact: true });
  await input.fill("Next steps:\n1. Check layout\n2. ");
  await input.focus();
  const scroller = page.getByTestId("thread-message-region");
  await expect.poll(() => scroller.evaluate(async node => {
    const bottom = () => node.scrollHeight - node.clientHeight;
    const previous = bottom();
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return bottom() === previous && Math.abs(bottom() - node.scrollTop) <= 1;
  })).toBe(true);
  return { input, scroller };
}

async function sampleWhileTyping(page: Page) {
  return page.evaluate(async () => {
    const scroller = document.querySelector<HTMLElement>(".thread-message-viewport")!;
    const input = document.querySelector<HTMLTextAreaElement>("textarea")!;
    const baseline = { top: scroller.scrollTop, inputHeight: input.clientHeight, viewportHeight: scroller.clientHeight };
    const samples: typeof baseline[] = [];
    let active = true;
    const sample = () => {
      samples.push({ top: scroller.scrollTop, inputHeight: input.clientHeight, viewportHeight: scroller.clientHeight });
      if (active) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    return new Promise<{ baseline: typeof baseline; samples: typeof samples }>(resolve => {
      document.addEventListener("typing-sample-end", async () => {
        await new Promise(requestAnimationFrame);
        active = false;
        resolve({ baseline, samples });
      }, { once: true });
    });
  });
}

async function verifyExpandCollapse(page: Page, input: ReturnType<Page["getByRole"]>, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  const expand = page.getByRole("button", { name: "Expand editor" });
  const collapse = page.getByRole("button", { name: "Collapse editor" });
  const footer = page.locator(".thread-composer-footer");
  const selection = () => input.evaluate(node => {
    const { selectionStart, selectionEnd } = node as HTMLTextAreaElement;
    return [selectionStart, selectionEnd];
  });
  await input.fill("Short draft");
  await expect(expand).not.toBeVisible();
  const draft = ["Which warnings should I fix?", ...Array.from({ length: 11 }, (_, i) => `Line ${i + 1}: build output`)].join("\n");
  await input.fill(draft);
  await expect(expand).toBeVisible();
  const smallHeight = await input.evaluate(node => node.clientHeight);
  const footerBounds = await footer.boundingBox();
  await input.press(draftStart);
  await input.press(draftEnd);
  await expect.poll(() => input.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  expect(await footer.boundingBox()).toEqual(footerBounds);

  await expand.click();
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(input).toBeFocused();
  await expect.poll(() => input.evaluate(node => node.clientHeight)).toBeGreaterThan(smallHeight + 24);
  expect(await selection()).toEqual([draft.length, draft.length]);
  const expandedFooter = (await footer.boundingBox())!;
  expect(expandedFooter.y + expandedFooter.height).toBeLessThanOrEqual(viewport.height);
  expect(await input.evaluate(node => node.scrollHeight)).toBe(await input.evaluate(node => node.clientHeight));
  await collapse.click();
  await expect(expand).toBeVisible();
  await expect.poll(() => input.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);

  await expand.click();
  await input.press(draftStart);
  await input.press(process.platform === "darwin" ? "Meta+Shift+ArrowRight" : "Shift+End");
  const firstLine = [0, draft.indexOf("\n")];
  expect(await selection()).toEqual(firstLine);
  await collapse.press("Enter");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(draft);
  expect(await selection()).toEqual(firstLine);
  await expect.poll(() => input.evaluate(node => node.clientHeight)).toBe(smallHeight);
}

test("typing, IME composition, autosizing, typography resize, and expand/collapse preserve transcript and composer layout", async ({ context }) => {
  test.setTimeout(120_000);

  // Desktop page: typing at bottom & scrolled history, IME composition, autosize grow/cap/shrink, desktop expand/collapse
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1500, height: 940 });
      const { input, scroller } = await openThread(page);
      for (const readingHistory of [false, true]) {
        await input.fill("Next steps:\n1. Check layout\n2. ");
        await input.focus();
        if (readingHistory) {
          const box = (await scroller.boundingBox())!;
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.wheel(0, -350);
          await expect.poll(() => scroller.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeGreaterThan(300);
        }
        const sampling = sampleWhileTyping(page);
        await input.pressSequentially("abcdefghijklmnopqrstuvwxyz", { delay: 25 });
        await page.evaluate(() => document.dispatchEvent(new Event("typing-sample-end")));
        const { baseline, samples } = await sampling;
        expect(samples.length).toBeGreaterThan(10);
        expect(Math.max(...samples.map(sample => Math.abs(sample.top - baseline.top)))).toBeLessThanOrEqual(1);
        expect(samples.every(sample => sample.inputHeight === baseline.inputHeight && sample.viewportHeight === baseline.viewportHeight)).toBe(true);
      }

      // Return to bottom for IME composition and autosizing
      await scroller.evaluate(node => { node.scrollTop = node.scrollHeight; });
      await expect.poll(() => scroller.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
      await input.fill("Next steps:\n1. Check layout\n2. ");
      await input.focus();
      const original = await input.inputValue();
      const cdp = await context.newCDPSession(page);
      try {
        const sampling = sampleWhileTyping(page);
        for (const text of ["z", "zhong", "拼音候选".repeat(60), "zhongwen"]) {
          await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
          await page.evaluate(() => new Promise(requestAnimationFrame));
        }
        await expect(input).toHaveValue(`${original}zhongwen`);
        await cdp.send("Input.insertText", { text: "中文" });
        await expect(input).toHaveValue(`${original}中文`);
        await page.evaluate(() => document.dispatchEvent(new Event("typing-sample-end")));
        const { baseline, samples } = await sampling;
        expect(samples.length).toBeGreaterThan(0);
        expect(Math.max(...samples.map(sample => Math.abs(sample.top - baseline.top)))).toBeLessThanOrEqual(1);
        expect(samples.every(sample => sample.inputHeight === baseline.inputHeight)).toBe(true);
      } finally {
        await cdp.detach();
      }

      // Autosizing grow, cap at 260px with rail, and shrink back
      const initialHeight = await input.evaluate(node => node.clientHeight);
      const rail = input.locator("..").locator('[data-scrollbar="y"]');
      await expect(rail).toBeHidden();
      await input.fill(Array.from({ length: 6 }, (_, index) => `Line ${index + 1}`).join("\n"));
      await expect.poll(() => input.evaluate(node => node.clientHeight)).toBeGreaterThan(initialHeight);
      expect(await input.evaluate(node => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
      await input.fill(Array.from({ length: 20 }, (_, index) => `Line ${index + 1}`).join("\n"));
      await expect(input).toHaveCSS("height", "260px");
      expect(await input.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
      await expect(rail).toBeVisible();
      expect(await input.evaluate(node => Math.round(node.getBoundingClientRect().width) - node.clientWidth)).toBe(0);
      await input.press(draftStart);
      await input.press(draftEnd);
      await expect.poll(() => input.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
      await input.fill("Short draft");
      await expect(rail).toBeHidden();
      await expect.poll(() => input.evaluate(node => node.clientHeight)).toBeLessThan(initialHeight);
      expect(await input.evaluate(node => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
      await expect.poll(() => scroller.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);

      // Desktop expand/collapse
      await verifyExpandCollapse(page, input, { width: 1440, height: 900 });
    } finally {
      await page.close();
    }
  }

  // Mobile 390px page: typing at bottom & scrolled history, plus compact 390x500 expand/collapse
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 390, height: 940 });
      const { input, scroller } = await openThread(page);
      for (const readingHistory of [false, true]) {
        await input.fill("Next steps:\n1. Check layout\n2. ");
        await input.focus();
        if (readingHistory) {
          const box = (await scroller.boundingBox())!;
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.wheel(0, -350);
          await expect.poll(() => scroller.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeGreaterThan(300);
        }
        const sampling = sampleWhileTyping(page);
        await input.pressSequentially("abcdefghijklmnopqrstuvwxyz", { delay: 25 });
        await page.evaluate(() => document.dispatchEvent(new Event("typing-sample-end")));
        const { baseline, samples } = await sampling;
        expect(samples.length).toBeGreaterThan(10);
        expect(Math.max(...samples.map(sample => Math.abs(sample.top - baseline.top)))).toBeLessThanOrEqual(1);
        expect(samples.every(sample => sample.inputHeight === baseline.inputHeight && sample.viewportHeight === baseline.viewportHeight)).toBe(true);
      }

      await verifyExpandCollapse(page, input, { width: 390, height: 500 });
    } finally {
      await page.close();
    }
  }

  // Typography reading-size resize
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.goto("/browser/fixture.html?case=typography");
      const input = page.getByRole("textbox", { name: "Message input", exact: true });
      await input.fill("First line\nSecond line\nThird line");
      const standardHeight = await input.evaluate(node => node.clientHeight);
      const sizes = [
        ["large", "Large reading text", 18],
        ["small", "Small reading text", 16],
        ["standard", "Standard reading text", 16],
      ] as const;
      for (const [size, label, fontSize] of sizes) {
        await page.getByRole("radio", { name: label, exact: true }).click();
        await expect(page.locator("html")).toHaveAttribute("data-reading-text-size", size);
        await expect(input).toHaveCSS("font-size", `${fontSize}px`);
        expect(await input.evaluate(node => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
        const height = await input.evaluate(node => node.clientHeight);
        if (size === "large") expect(height).toBeGreaterThan(standardHeight);
        else expect(height).toBe(standardHeight);
      }
      await page.evaluate(() => localStorage.removeItem("nanobot-webui.settings-preferences"));
    } finally {
      await page.close();
    }
  }
});
