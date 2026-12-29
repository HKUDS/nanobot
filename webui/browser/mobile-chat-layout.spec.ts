import { expect, test, type Page } from "@playwright/test";

async function recordBottomButtonFrames(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { bottomButtonFrames: boolean[] }).bottomButtonFrames = [];
    let start = 0;
    const sample = () => {
      (window as unknown as { bottomButtonFrames: boolean[] }).bottomButtonFrames.push(
        Boolean(document.querySelector('button[aria-label="Scroll to bottom"]')),
      );
      if (performance.now() - start < 300) requestAnimationFrame(sample);
    };
    document.querySelector('button[aria-label="Scroll to bottom"]')!.addEventListener("click", () => {
      start = performance.now();
      requestAnimationFrame(sample);
    }, { once: true });
  });
}

test.describe("touch mobile transcript", () => {
  test.use({ hasTouch: true, reducedMotion: "reduce" });

  test("keeps the enlarged mobile input clear of the send action at a 32px browser root", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/browser/fixture.html?case=mobile-chat-layout&project");
    await page.evaluate(() => { document.documentElement.style.fontSize = "32px"; });
    const input = page.locator(".thread-composer-input textarea");
    await expect(input).toHaveCSS("font-size", "32px");
    const action = page.locator(".composer-primary-action");
    const bounds = (await input.boundingBox())!;
    const send = (await action.boundingBox())!;
    expect(send.y).toBeGreaterThanOrEqual(bounds.y + bounds.height);
    await input.fill("Review the plan");
    await expect(input).toHaveValue("Review the plan");
  });

  test("keeps metadata tappable on one row and the top fade fixed while scrolling across widths and themes", async ({ context }) => {
    for (const { width, dark } of [{ width: 360, dark: false }, { width: 314, dark: true }, { width: 600, dark: false }]) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 740 });
        await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
        await page.route("**/api/**", route => route.fulfill({ json: {} }));
        await page.goto(`/browser/fixture.html?case=mobile-chat-layout&project&long-project${dark ? "&dark" : ""}`);
        const workspace = page.getByRole("button", { name: "Switch directory" });
        const usage = page.getByRole("button", { name: "Context 22%. Open context usage" });
        const access = page.getByRole("button", { name: "Workspace access mode: Full access" });
        await expect(usage).toHaveText("22%");
        const boxes = await Promise.all([workspace, usage, access].map(control => control.boundingBox()));
        const [directoryBox, usageBox, accessBox] = boxes.map(box => box!);
        for (const box of boxes) {
          expect(box!.height).toBe(28);
          expect(box!.width).toBeGreaterThanOrEqual(44);
          expect(box!.y).toBeCloseTo(accessBox.y, 1);
        }
        for (const control of [workspace, usage, access]) {
          const hitRect = await control.evaluate((node) => {
            const r = node.getBoundingClientRect();
            const before = getComputedStyle(node, "::before");
            const topInset = Number.parseFloat(before.top) || 0;
            const bottomInset = Number.parseFloat(before.bottom) || 0;
            return { height: r.height - topInset - bottomInset };
          });
          expect(hitRect.height).toBeGreaterThanOrEqual(44);
        }
        expect(directoryBox.x + directoryBox.width).toBeLessThanOrEqual(usageBox.x);
        expect(usageBox.x + usageBox.width).toBeLessThanOrEqual(accessBox.x);
        expect(accessBox.x + accessBox.width).toBeLessThanOrEqual(width);
        expect(740 - accessBox.y - accessBox.height).toBeCloseTo(4, 1);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

        await usage.click();
        const details = page.getByRole("dialog", { name: "Context usage" });
        await expect(details.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "22");
        await page.keyboard.press("Escape");
        await expect(usage).toBeFocused();

        const scroller = page.locator(".thread-message-viewport");
        await expect(scroller).toHaveCSS("--thread-top-clearance", "6px");
        await expect(scroller).toHaveCSS("--thread-top-fade-height", "22px");
        await expect(scroller).toHaveCSS("--thread-composer-fade-height", "0px");
        const mask = await scroller.evaluate(node => getComputedStyle(node).maskImage);
        expect(mask).toContain("6px");
        expect(mask).toContain("22px");
        expect(mask).toContain("100%");
        await page.evaluate(() => document.fonts.ready);
        await expect.poll(() => scroller.evaluate(node => node.scrollHeight - node.clientHeight)).toBeGreaterThan(100);
        await expect.poll(() => scroller.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
        const before = (await scroller.boundingBox())!;
        const initialScrollTop = await scroller.evaluate(node => node.scrollTop);
        await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
        await page.mouse.wheel(0, -100);
        await expect.poll(() => scroller.evaluate(node => node.scrollTop)).toBeLessThan(initialScrollTop - 50);
        expect((await scroller.boundingBox())!.y).toBeCloseTo(before.y, 1);
        expect(await scroller.evaluate(node => getComputedStyle(node).maskImage)).toBe(mask);
      } finally {
        await page.close();
      }
    }
  });
});

test("goal overflow fade, desktop transcript spacing, scroll-to-bottom visibility, and prompt rail", async ({ context }) => {
  test.setTimeout(120_000);
  // 1. Mobile goal releases model label and restores overflow fade
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 360, height: 740 });
      await page.goto("/browser/fixture.html?case=mobile-chat-layout&goal&project");
      await page.getByRole("button", { name: "Finish goal" }).click();
      const label = page.locator(".thread-composer-model-label");
      await expect(label).toHaveText("Local multilingual reasoning model");
      expect(await label.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
      await expect(label).toHaveCSS("mask-image", /linear-gradient/);
    } finally {
      await page.close();
    }
  }

  // 2. Desktop transcript spacing and bottom-only fade
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.route("**/api/**", route => route.fulfill({ json: {} }));
      await page.goto("/browser/fixture.html?case=mobile-chat-layout&project");
      const access = page.getByRole("button", { name: "Workspace access mode: Full access" });
      await expect(access).toBeVisible();
      expect(await access.evaluate(node => !!node.closest(".thread-composer-footer-primary"))).toBe(true);
      const meta = (await page.locator(".thread-composer-meta").boundingBox())!;
      expect(900 - meta.y - meta.height).toBeCloseTo(18, 1);
      const scroller = page.locator(".thread-message-viewport");
      await expect(scroller).toHaveCSS("--thread-top-clearance", "0px");
      await expect(scroller).toHaveCSS("--thread-top-fade-height", "0px");
      await expect(scroller).toHaveCSS("--thread-composer-fade-height", "0px");
      expect(await scroller.evaluate(node => getComputedStyle(node).maskImage)).toContain("100%");
    } finally {
      await page.close();
    }
  }

  // 3. Bottom button stays hidden throughout smooth navigation
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 360, height: 740 });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.route("**/api/**", route => route.fulfill({ json: {} }));
      await page.goto("/browser/fixture.html?case=mobile-chat-layout&project");
      const scroller = page.locator(".thread-message-viewport");
      const button = page.getByRole("button", { name: "Scroll to bottom" });
      await expect.poll(() => scroller.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100);
      await expect(button).toBeHidden();
      const readableDistance = () => scroller.evaluate(el => {
        const rows = [...el.querySelectorAll<HTMLElement>(".thread-message-row")];
        const row = rows.reverse().find(item => item.getBoundingClientRect().height > 0)!;
        const gap = el.querySelector<HTMLElement>(".thread-message-end-gap")!;
        return row.getBoundingClientRect().bottom - (el.getBoundingClientRect().bottom - gap.getBoundingClientRect().height);
      });
      expect(await readableDistance()).toBeLessThanOrEqual(1);
      await scroller.hover();
      await page.mouse.wheel(0, -120);
      await expect(button).toBeVisible();
      expect(await readableDistance()).toBeGreaterThan(0);
      await expect(button).toBeVisible();
      await recordBottomButtonFrames(page);
      await button.click();
      await expect(button).toBeHidden();
      await expect.poll(() => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(1);
      await page.waitForTimeout(320);
      const frames = await page.evaluate(() => (window as unknown as { bottomButtonFrames: boolean[] }).bottomButtonFrames);
      expect(frames.length).toBeGreaterThan(1);
      expect(frames).not.toContain(true);
      await expect(button).toBeHidden();
    } finally {
      await page.close();
    }
  }

  // 4. Bottom button stays hidden after focus scrolls a following thread
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 360, height: 740 });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.route("**/api/sessions/**", route => route.fulfill({ json: { prompts: [] } }));
      await page.goto("/browser/fixture.html?case=rail&workbench=1&focus-links=1");
      const scroller = page.locator(".thread-message-viewport");
      const links = scroller.locator("a");
      const button = page.getByRole("button", { name: "Scroll to bottom" });
      await expect(links).toHaveCount(45);
      await expect.poll(() => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(1);
      await expect(button).toBeHidden();

      const index = await scroller.evaluate(el => {
        const top = el.getBoundingClientRect().top;
        return [...el.querySelectorAll("a")].findIndex(link => {
          const offset = link.getBoundingClientRect().top - top;
          return offset > 48 && offset < 100;
        });
      });
      expect(index).toBeGreaterThan(0);
      await links.nth(index).focus();
      const initialTop = await scroller.evaluate(el => el.scrollTop);
      await page.keyboard.press("Shift+Tab");
      await expect(links.nth(index - 1)).toBeFocused();
      await expect(button).toBeVisible();
      const distance = initialTop - await scroller.evaluate(el => el.scrollTop);
      expect(distance).toBeGreaterThan(0);
      expect(distance).toBeLessThan(48);

      await recordBottomButtonFrames(page);
      await button.click();
      await expect.poll(() => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(1);
      await page.waitForTimeout(320);
      const frames = await page.evaluate(() => (window as unknown as { bottomButtonFrames: boolean[] }).bottomButtonFrames);
      expect(frames.length).toBeGreaterThan(1);
      expect(frames).not.toContain(true);
      await expect(button).toBeHidden();
    } finally {
      await page.close();
    }
  }

  // 5. Complete prompt rail scrolls independently, jumps to unloaded history, and returns to latest
  {
    const page = await context.newPage();
    try {
      const reads: string[] = [];
      const prompts = Array.from({ length: 2000 }, (_, index) => ({ id: `u${index}`, preview: `Question ${index}`,
        answerPreview: "A synthetic answer", cursor: String(index), turnId: `turn${index}`, createdAt: index + 1 }));
      await page.route("**/api/sessions/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith("/prompts")) return route.fulfill({ json: { prompts } });
        reads.push(url.search);
        const start = Number(url.searchParams.get("after") ?? Number(url.searchParams.get("before")) - 10);
        await route.fulfill({ json: { schemaVersion: 3, projection: "events", events: Array.from({ length: 10 }, (_, offset) => [
          { event: "user_message", chat_id: "rail", projection_id: `u${start + offset}`, text: `Question ${start + offset}`, starts_turn: true },
          { event: "message", chat_id: "rail", projection_id: `a${start + offset}`, text: "Historical answer.\n\n".repeat(8) },
        ]).flat(), page: { before_cursor: String(start), after_cursor: String(start + 10), user_message_offset: start,
          has_more_before: start > 0, has_more_after: start + 10 < 2000 } } });
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/browser/fixture.html?case=rail&workbench=1");
      const rail = page.getByTestId("prompt-rail-scroll");
      const body = page.getByTestId("thread-message-region");
      await expect(rail).toBeVisible();
      const expectRailCentered = async () => {
        const pane = await page.getByRole("region", { name: "Workbench", exact: true }).boundingBox();
        const bounds = await rail.boundingBox();
        expect(Math.abs(bounds!.y + bounds!.height / 2 - (pane!.y + pane!.height / 2))).toBeLessThan(2);
      };
      await expectRailCentered();
      await expect.poll(() => rail.evaluate((node) => node.scrollHeight)).toBe(32024);
      expect(reads).toHaveLength(0);
      await expect(body.locator('[data-thread-display-unit="a1999"] .markdown-content p')).toHaveCount(8);
      await page.evaluate(async () => { await document.fonts.ready; });
      await body.evaluate(async (node) => {
        let previous = -1;
        let stable = 0;
        for (let frame = 0; frame < 120 && stable < 12; frame++) {
          await new Promise(requestAnimationFrame);
          const position = node.scrollTop + node.scrollHeight;
          stable = position === previous ? stable + 1 : 0;
          previous = position;
        }
      });
      const initialBodyTop = await body.evaluate((node) => node.scrollTop);
      await rail.hover();
      await page.mouse.wheel(0, -10000);
      await expect.poll(() => rail.evaluate((node) => node.scrollTop)).toBeLessThan(25000);
      expect(await body.evaluate((node) => node.scrollTop)).toBe(initialBodyTop);
      expect(await rail.getByRole("button").count()).toBeLessThan(70);
      await rail.getByRole("button").first().focus();
      await page.keyboard.press("Home");
      const first = rail.getByRole("button", { name: "Jump to message: Question 0", exact: true });
      await expect(first).toBeFocused();
      await first.press("Enter");
      await expect(body.getByText("Question 0", { exact: true })).toBeInViewport();
      expect(reads).toEqual(["?limit=24&after=0&include_model_requests=1&context_graph_encoding=references-v1"]);
      await expect(body.getByText("Question 1999", { exact: true })).toHaveCount(0);
      await body.evaluate((node) => node.addEventListener("wheel", () => undefined, { passive: false }));
      for (const after of [10, 20, 30, 40]) {
        await body.hover();
        await page.mouse.wheel(0, 10000);
        await expect.poll(() => reads.some((query) => query === `?limit=24&after=${after}&include_model_requests=1&context_graph_encoding=references-v1`)).toBe(true);
        await expect(body.getByText(`Question ${after + 9}`, { exact: true })).toBeAttached();
      }
      expect(await body.locator("[data-user-prompt-id]").count()).toBeLessThanOrEqual(30);
      await body.hover();
      await page.mouse.wheel(0, -100000);
      await expect.poll(() => reads.some((query) => (
        query.startsWith("?limit=24&before=") && query.endsWith("&include_model_requests=1&context_graph_encoding=references-v1")
      ))).toBe(true);
      await page.getByRole("button", { name: "Scroll to bottom" }).click();
      await expect(body.getByText("Question 1999", { exact: true })).toBeVisible();
      await expect(rail.locator('[aria-current="location"]')).toBeInViewport();
      expect(await rail.evaluate((node) => getComputedStyle(node).maskImage)).toContain("linear-gradient");

      await page.goto("/browser/fixture.html?case=rail&short=1&workbench=1");
      const markers = page.getByTestId("prompt-rail-marker");
      await expect(markers).toHaveCount(5);
      await expectRailCentered();
      const bounds = await page.getByRole("region", { name: "Workbench", exact: true }).boundingBox();
      const middle = await markers.nth(2).boundingBox();
      expect(Math.abs(middle!.y + middle!.height / 2 - (bounds!.y + bounds!.height / 2))).toBeLessThan(2);

      await page.setViewportSize({ width: 800, height: 900 });
      await expect(rail).not.toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(body).toBeVisible();
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect(rail).toBeVisible();
      await expectRailCentered();
      await rail.getByRole("button", { name: "Jump to message: Question 1995", exact: true }).click();
      await expect(body.getByText("Question 1995", { exact: true })).toBeInViewport();

      await page.setViewportSize({ width: 1440, height: 640 });
      await page.goto("/browser/fixture.html?case=rail&short=1&tall-composer=1&workbench=1");
      await expect(markers).toHaveCount(5);
      await expectRailCentered();
      const shortBounds = await page.getByRole("region", { name: "Workbench", exact: true }).boundingBox();
      const shortMiddle = await markers.nth(2).boundingBox();
      expect(Math.abs(shortMiddle!.y + shortMiddle!.height / 2 - (shortBounds!.y + shortBounds!.height / 2))).toBeLessThan(2);
      await expect(markers.first()).toBeInViewport();
      await expect(markers.last()).toBeInViewport();
    } finally {
      await page.close();
    }
  }
});
