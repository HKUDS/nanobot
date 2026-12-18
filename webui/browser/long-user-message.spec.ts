import { expect, test } from "@playwright/test";

for (const theme of ["light", "dark"] as const) {
  test(`the fold and pull tab follow the message color in ${theme} mode`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`/browser/fixture.html?case=long-user-message${theme === "dark" ? "&dark" : ""}`);
    await page.evaluate(() => { document.documentElement.dataset.themeStyle = "paper"; });
    const bubble = page.locator("[data-user-text-bubble]").last();
    const toggle = bubble.locator("[data-user-message-toggle]");
    const tab = toggle.locator("[data-user-message-pull-tab]");
    const checkFold = async () => {
      const [first, second, pull] = await toggle.evaluate(el => {
        const parts = el.querySelectorAll(".user-message-stack-sheet, [data-user-message-pull-tab]");
        const colors = () => Array.from(parts, part => getComputedStyle(part).backgroundColor);
        const themed = colors();
        // Isolate the message color from the style's changes to the page background.
        el.style.setProperty("--style-message", "initial");
        const plain = colors();
        el.style.removeProperty("--style-message");
        return themed.map((fill, i) => ({ fill, plain: plain[i] }));
      });
      expect(first.fill).not.toBe(first.plain);
      expect(second.fill).not.toBe(second.plain);
      expect(pull.fill).toBe(second.fill);
    };

    await checkFold();
    await toggle.hover();
    await checkFold();
    await toggle.click();
    const message = await bubble.locator(".user-message-surface").evaluate(node => getComputedStyle(node).backgroundColor);
    await expect(tab).toHaveCSS("background-color", message);
  });

  for (const width of [1280, 390]) {
    test(`collapses user messages exceeding half viewport height at ${width}px in ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`/browser/fixture.html?case=long-user-message${theme === "dark" ? "&dark" : ""}`);

      const bubbles = page.locator("[data-user-text-bubble]");
      await expect(bubbles).toHaveCount(2);

      const shortBubble = bubbles.first();
      const longBubble = bubbles.last();

      await expect(shortBubble).not.toHaveAttribute("data-user-message-collapsible");
      await expect(shortBubble.locator("[data-user-message-toggle]")).toHaveCount(0);

      await expect(longBubble).toHaveAttribute("data-user-message-collapsible", "true");
      await expect(longBubble).toHaveAttribute("data-user-message-collapsed", "true");

      const toggle = longBubble.locator("[data-user-message-toggle]");
      const stack = longBubble.locator("[data-user-message-stack]");
      await expect(toggle).toBeVisible();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(toggle).toHaveAttribute("data-thread-disclosure", "");
      await expect(toggle).toHaveText("Show more");
      await expect(stack).toHaveAttribute("data-state", "visible");

      const collapsedMetrics = await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>("[data-testid='thread-message-region']")!;
        const longRow = document.querySelectorAll<HTMLElement>("[data-user-text-bubble]")[1]!;
        const pill = longRow.querySelector<HTMLElement>(":scope > [data-user-message-body]")!;
        const clip = pill.querySelector<HTMLElement>("[data-user-message-clip]")!;
        const stackEl = longRow.querySelector<HTMLElement>("[data-user-message-stack]")!;
        const sheet2El = stackEl.querySelector<HTMLElement>(".user-message-stack-sheet-second")!;
        const toggleEl = longRow.querySelector<HTMLElement>("[data-user-message-toggle]")!;
        const pullTabEl = toggleEl.querySelector<HTMLElement>("[data-user-message-pull-tab]")!;
        const mobileActionsEl = longRow
          .closest<HTMLElement>("[data-thread-display-unit]")
          ?.querySelector<HTMLElement>("[data-message-mobile-actions]") ?? null;
        const nextRow = longRow.closest<HTMLElement>("[data-thread-display-unit]")?.nextElementSibling as HTMLElement | null;
        const scrollerRect = scroller.getBoundingClientRect();
        const pillRect = pill.getBoundingClientRect();
        const stackRect = stackEl.getBoundingClientRect();
        const toggleRect = toggleEl.getBoundingClientRect();
        const pullTabRect = pullTabEl.getBoundingClientRect();
        const clipStyle = getComputedStyle(clip);
        const pillStyle = getComputedStyle(pill);
        return {
          scrollerHeight: scrollerRect.height,
          pillHeight: pillRect.height,
          pillPaddingBottom: Number.parseFloat(pillStyle.paddingBottom) || 0,
          stackHeight: stackRect.height,
          sheet2Bottom: sheet2El.getBoundingClientRect().bottom,
          nextRowTop: nextRow?.getBoundingClientRect().top ?? 0,
          clipHeight: clip.getBoundingClientRect().height,
          naturalTextHeight: clip.firstElementChild!.getBoundingClientRect().height,
          maskImage: clipStyle.maskImage || clipStyle.webkitMaskImage,
          toggleBelowPill: toggleRect.top >= pillRect.bottom - 1,
          pullTabHeight: pullTabRect.height,
          tabTop: pullTabRect.top,
          tabBottom: pullTabRect.bottom,
          tabFill: getComputedStyle(pullTabEl).backgroundColor,
          sheetFill: getComputedStyle(sheet2El).backgroundColor,
          clearsMobileActions: mobileActionsEl
            ? toggleRect.bottom <= mobileActionsEl.getBoundingClientRect().top + 1
            : true,
          pageOverflows: document.documentElement.scrollWidth > innerWidth,
        };
      });

      expect(collapsedMetrics.pageOverflows).toBe(false);
      expect(collapsedMetrics.naturalTextHeight).toBeGreaterThan(collapsedMetrics.scrollerHeight * 0.5);
      expect(collapsedMetrics.pillHeight).toBeLessThanOrEqual(collapsedMetrics.scrollerHeight * 0.5);
      expect(collapsedMetrics.pillPaddingBottom).toBeLessThanOrEqual(10);
      expect(collapsedMetrics.stackHeight).toBeGreaterThan(6);
      expect(collapsedMetrics.clipHeight).toBeLessThan(collapsedMetrics.naturalTextHeight - 60);
      expect(collapsedMetrics.maskImage).toContain("linear-gradient");
      expect(collapsedMetrics.toggleBelowPill).toBe(true);
      expect(collapsedMetrics.pullTabHeight).toBeLessThanOrEqual(22);
      expect(collapsedMetrics.tabTop).toBeLessThan(collapsedMetrics.sheet2Bottom);
      expect(collapsedMetrics.tabBottom).toBeGreaterThan(collapsedMetrics.sheet2Bottom + 16);
      expect(collapsedMetrics.tabFill).toBe(collapsedMetrics.sheetFill);
      expect(collapsedMetrics.clearsMobileActions).toBe(true);
      await expect(toggle.locator("svg")).toBeVisible();

      if (width >= 1024) {
        await toggle.hover();
        await expect.poll(async () => {
          return longBubble.evaluate((el, baselineBottom) => {
            const sheet2El = el.querySelector<HTMLElement>(".user-message-stack-sheet-second")!;
            const labelWrap = el.querySelector<HTMLElement>(".user-message-pull-label-wrap")!;
            const tab = el.querySelector<HTMLElement>("[data-user-message-pull-tab]")!;
            const sheetBottom = sheet2El.getBoundingClientRect().bottom;
            return (
              sheetBottom > baselineBottom + 4
              && tab.getBoundingClientRect().top < sheetBottom
              && getComputedStyle(tab).backgroundColor === getComputedStyle(sheet2El).backgroundColor
              && (Number.parseFloat(getComputedStyle(labelWrap).opacity) || 0) > 0.95
              && labelWrap.getBoundingClientRect().width > 20
            );
          }, collapsedMetrics.sheet2Bottom);
        }).toBe(true);

        // Equal CSS fills can still paint differently if the tab covers the upper sheet's shadow.
        const sheet = await stack.locator(".user-message-stack-sheet-second").screenshot({ scale: "css" });
        const [paper, tab] = await page.evaluate(async (png) => {
          const image = new Image();
          image.src = `data:image/png;base64,${png}`;
          await image.decode();
          const ctx = document.createElement("canvas").getContext("2d")!;
          ctx.canvas.width = image.width;
          ctx.drawImage(image, 0, 0);
          const pixel = (x: number) => Array.from(ctx.getImageData(x, image.height - 3, 1, 1).data);
          return [pixel(image.width / 4), pixel(image.width / 2)];
        }, sheet.toString("base64"));
        expect(tab).toEqual(paper);

        const nextRowTop = await longBubble.evaluate((el) => {
          const nextRow = el.closest<HTMLElement>("[data-thread-display-unit]")?.nextElementSibling as HTMLElement | null;
          return nextRow?.getBoundingClientRect().top ?? 0;
        });
        expect(Math.abs(nextRowTop - collapsedMetrics.nextRowTop)).toBeLessThan(1);
      }

      await toggle.click();
      // Read the first layout after the click, without polling through a height transition.
      const heightError = await longBubble.evaluate((el) => {
        const clip = el.querySelector<HTMLElement>("[data-user-message-clip]")!;
        const stackEl = el.querySelector<HTMLElement>("[data-user-message-stack]")!;
        return Math.abs(clip.getBoundingClientRect().height - clip.firstElementChild!.getBoundingClientRect().height)
          + stackEl.getBoundingClientRect().height;
      });
      expect(heightError).toBeLessThan(2);
      await expect(longBubble).not.toHaveAttribute("data-user-message-collapsed");
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(toggle).toHaveText("Show less");
      await expect(stack).toHaveAttribute("data-state", "hidden");

      const expandedMetrics = await longBubble.evaluate((el) => {
        const pill = el.querySelector<HTMLElement>(":scope > [data-user-message-body]")!;
        const clip = pill.querySelector<HTMLElement>("[data-user-message-clip]")!;
        const toggleEl = el.querySelector<HTMLElement>("[data-user-message-toggle]")!;
        const pillRect = pill.getBoundingClientRect();
        const clipRect = clip.getBoundingClientRect();
        const toggleRect = toggleEl.getBoundingClientRect();
        const clipStyle = getComputedStyle(clip);
        return {
          pillHeight: pillRect.height,
          maskImage: clipStyle.maskImage || clipStyle.webkitMaskImage,
          textClearsToggle: clipRect.bottom <= toggleRect.top + 1,
          toggleBelowPill: toggleRect.top >= pillRect.bottom - 1,
          pageOverflows: document.documentElement.scrollWidth > innerWidth,
        };
      });

      expect(expandedMetrics.pageOverflows).toBe(false);
      expect(expandedMetrics.pillHeight).toBeGreaterThan(collapsedMetrics.pillHeight + 100);
      expect(expandedMetrics.maskImage).toBe("none");
      expect(expandedMetrics.textClearsToggle).toBe(true);
      expect(expandedMetrics.toggleBelowPill).toBe(true);

      await toggle.click();
      await expect(longBubble).toHaveAttribute("data-user-message-collapsed", "true");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(toggle).toHaveText("Show more");
    });
  }
}

test("copies full user message text while collapsed and anchors scroll when collapsing from bottom", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/browser/fixture.html?case=long-user-message");

  const longUnit = page.locator("[data-user-prompt-id='long-user']");
  const longBubble = longUnit.locator("[data-user-text-bubble]");
  await expect(longBubble).toHaveAttribute("data-user-message-collapsed", "true");

  await longUnit.hover();
  await longUnit.getByRole("button", { name: "Copy", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("Final line sentinel");

  const toggle = longBubble.locator("[data-user-message-toggle]");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.poll(async () => {
    return longBubble.evaluate((el) => {
      const clip = el.querySelector<HTMLElement>("[data-user-message-clip]")!;
      return Math.abs(clip.getBoundingClientRect().height - clip.firstElementChild!.getBoundingClientRect().height);
    });
  }).toBeLessThan(2);

  // Scroll the expanded bubble's top above the viewport, then collapse from the bottom toggle.
  await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>("[data-testid='thread-message-region']")!;
    const pill = document.querySelector<HTMLElement>("[data-user-prompt-id='long-user'] [data-user-message-body]")!;
    const pillTop = scroller.scrollTop + (pill.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
    scroller.scrollTop = pillTop + 260;
  });

  await toggle.click();
  await expect(longBubble).toHaveAttribute("data-user-message-collapsed", "true");

  const topVisible = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>("[data-testid='thread-message-region']")!;
    const pill = document.querySelector<HTMLElement>("[data-user-prompt-id='long-user'] [data-user-message-body]")!;
    return pill.getBoundingClientRect().top >= scroller.getBoundingClientRect().top;
  });
  expect(topVisible).toBe(true);
});

test("a collapsed prompt expands for editing on a narrow screen and restores focus on Escape", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/browser/fixture.html?case=long-user-message");
  const row = page.locator('[data-user-prompt-id="long-user"]');
  const showMore = row.getByRole("button", { name: "Show more" });
  await expect(showMore).toBeVisible();
  const trigger = row.getByRole("button", { name: "Message actions" });
  await trigger.press("Enter");
  await page.getByRole("button", { name: "Edit message" }).click();
  const editor = row.getByRole("textbox", { name: "Edit message" });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(/Final line sentinel/);
  await expect(showMore).toBeHidden();
  expect(await editor.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  await row.getByRole("button", { name: "Resend" }).click({ trial: true });

  const tall = (await editor.boundingBox())!;
  await editor.fill("Hi");
  const small = (await editor.boundingBox())!;
  expect(small.height).toBeLessThan(tall.height);
  expect(small.width).toBeLessThan(tall.width);
  await editor.press("Enter");
  expect((await editor.boundingBox())!.height).toBeGreaterThan(small.height);
  await editor.press("Escape");
  await expect(showMore).toBeVisible();
  await expect(trigger).toBeFocused();
});
