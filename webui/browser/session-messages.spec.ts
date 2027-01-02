import { expect, test } from "@playwright/test";

test("cross-session bubbles, triggered replies, and wrapped reply selection work across themes and widths", async ({ context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto("/browser/fixture.html?case=session-messages");
      const pane = page.locator('main[aria-label="Session messages"]');
      const incoming = page.locator("[data-session-message]");
      const review = incoming.last();
      const expand = review.getByRole("button", { name: "Show more" });
      const releaseNotes = review.getByRole("link", { name: "Release notes" });
      const endFits = () => releaseNotes.evaluate(link => {
        const clip = link.closest("[data-user-message-clip]")!.getBoundingClientRect();
        return link.getBoundingClientRect().bottom <= clip.bottom + 1;
      });
      const row = pane.locator("[data-thread-display-unit]").filter({ has: page.getByText("@mira", { exact: true }) });
      const menu = row.getByRole("button", { name: "Message actions" });

      for (const theme of ["light", "dark"] as const) {
        await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 900 });
          await pane.evaluate(node => { node.style.maxWidth = "none"; });
          await page.mouse.move(0, 0);

          await expect(incoming).toHaveCount(2);
          await expect(incoming.first().getByText("@mira", { exact: true })).toBeVisible();
          await expect(incoming.first().getByText("Looks good.", { exact: true })).toBeVisible();
          await expect(incoming.first().getByRole("button", { name: "Show more" })).toHaveCount(0);
          await expect(expand).toHaveAttribute("aria-expanded", "false");
          await expect.poll(endFits).toBe(false);
          await expect(incoming.last().locator("strong")).toHaveText("Review notes");
          await expect(incoming.last().locator("li")).toHaveCount(2);
          await expect(releaseNotes).toHaveAttribute("href", "https://example.com/release-notes");
          await expect(incoming.last().locator("pre")).toBeVisible();

          if (width >= 768) {
            await pane.evaluate(node => { node.style.maxWidth = "550px"; });
            await page.evaluate(() => { document.documentElement.style.fontSize = "20px"; });
            await menu.click();
            const sheet = page.getByRole("dialog", { name: "Message actions" });
            await expect(sheet).toBeVisible();
            await page.evaluate(() => document.documentElement.style.removeProperty("font-size"));
            await pane.evaluate(node => { node.style.maxWidth = "none"; });
            await expect(sheet).toBeHidden();
          }
          const layout = await pane.evaluate((main) => {
            const rows = [...main.querySelectorAll<HTMLElement>("[data-session-message]")];
            const own = main.querySelector<HTMLElement>("[data-user-text-bubble] > [data-user-message-body]")!;
            const ownStyle = getComputedStyle(own);
            const ownRect = own.getBoundingClientRect();
            const threadRow = own.closest<HTMLElement>("[data-thread-display-unit]")!;
            const rowStyle = getComputedStyle(threadRow);
            const rowRect = threadRow.getBoundingClientRect();
            return {
              left: rowRect.left + parseFloat(rowStyle.paddingLeft),
              right: rowRect.right - parseFloat(rowStyle.paddingRight),
              available: threadRow.clientWidth - parseFloat(rowStyle.paddingLeft) - parseFloat(rowStyle.paddingRight),
              ownRight: ownRect.right,
              ownBackground: ownStyle.backgroundColor,
              ownRadius: ownStyle.borderRadius,
              ownPaddingTop: ownStyle.paddingTop,
              pageOverflows: document.documentElement.scrollWidth > innerWidth,
              bubbles: rows.map((row) => {
                const bubble = row.querySelector<HTMLElement>("[data-theme-surface]")!;
                const style = getComputedStyle(bubble);
                const rect = bubble.getBoundingClientRect();
                const handle = row.firstElementChild!.firstElementChild!.getBoundingClientRect();
                const body = bubble.querySelector("[data-assistant-selectable]")!.getBoundingClientRect();
                return { left: rect.left, top: rect.top, width: rect.width, background: style.backgroundColor,
                  radius: style.borderRadius, paddingTop: style.paddingTop, handleBottom: handle.bottom,
                  handleLeft: handle.left, bodyLeft: body.left };
              }),
            };
          });
          expect(layout.pageOverflows).toBe(false);
          expect(Math.abs(layout.ownRight - layout.right)).toBeLessThan(1);
          expect(layout.bubbles[0].width).toBeLessThan(layout.bubbles[1].width);
          for (const bubble of layout.bubbles) {
            expect(Math.abs(bubble.left - layout.left)).toBeLessThan(1);
            expect(bubble.width).toBeLessThanOrEqual(Math.min(layout.available * 0.85, 576) + 1);
            expect(bubble.background).toBe(layout.ownBackground);
            expect(bubble.radius).toBe(layout.ownRadius);
            expect(bubble.paddingTop).toBe(layout.ownPaddingTop);
            expect(bubble.handleBottom).toBeLessThan(bubble.top);
            expect(Math.abs(bubble.handleLeft - bubble.bodyLeft)).toBeLessThan(1);
          }

          const copy = row.getByRole("button", { name: "Copy", exact: true });
          if (width >= 768) {
            const side = row.locator("[data-message-side-actions]");
            const controls = side.locator("[data-message-side-controls]");
            const metadata = side.locator("[data-message-block-metadata]");
            await expect(controls).toHaveCSS("opacity", "0");
            await expect(metadata).toHaveCSS("opacity", "0.55");
            const before = await incoming.first().boundingBox();
            await incoming.first().hover();
            await expect(controls).toHaveCSS("opacity", "1");
            await expect(metadata).toHaveCSS("opacity", "1");
            expect(await incoming.first().boundingBox()).toEqual(before);
            const bounds = (await side.boundingBox())!;
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(layout.left);
            for (const message of [incoming.first(), page.locator("[data-assistant-message]").last()]) {
              const { firstLineOffset, timestampIndent } = await message.evaluate((node) => {
                const firstLine = node.querySelector(".markdown-content p")!;
                const icon = node.querySelector("[data-message-block-copy-action] svg")!.getBoundingClientRect();
                const time = node.querySelector("[data-message-hover-time]")!.getBoundingClientRect();
                return {
                  firstLineOffset: icon.y + icon.height / 2 - (firstLine.getBoundingClientRect().y + parseFloat(getComputedStyle(firstLine).lineHeight) / 2),
                  timestampIndent: time.x - icon.x,
                };
              });
              expect(Math.abs(firstLineOffset)).toBeLessThan(1);
              expect(Math.abs(timestampIndent)).toBeLessThan(1);
            }
            const time = side.getByRole("time");
            await time.hover();
            await expect(page.getByRole("tooltip")).toBeVisible();
            await time.click();
            await expect(page.getByRole("dialog")).toHaveCount(0);
            await copy.hover();
          }
          await copy.click();
          await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Looks good.");
          if (width >= 768) {
            await pane.evaluate(node => { node.style.maxWidth = "550px"; });
            await expect(menu).toHaveAttribute("aria-expanded", "false");
          }
          await expand.click();
          await expect.poll(endFits).toBe(true);
          await review.getByRole("button", { name: "Show less" }).click();
          await expect(expand).toHaveAttribute("aria-expanded", "false");
          await expect.poll(endFits).toBe(false);
        }
      }

      // Triggered replies keep ordinary reply column with and without side actions visible
      await page.evaluate(() => document.documentElement.classList.remove("dark"));
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.mouse.move(0, 0);
      await pane.evaluate(node => { node.style.maxWidth = "1000px"; });
      const replies = pane.getByRole("paragraph");
      const ordinary = replies.filter({ hasText: "Thanks, I will keep those details." });
      const triggered = replies.filter({ hasText: "The scheduled update is ready." });
      const side = pane.locator("[data-message-side-actions]").filter({ has: page.locator("[data-automation-trigger]") });
      const sideControls = side.locator("[data-message-side-controls]");
      const sideMetadata = side.locator("[data-message-block-metadata]");
      await expect(sideControls).toHaveCSS("opacity", "0");
      await expect(sideMetadata).toHaveCSS("opacity", "0.55");
      const left = (await ordinary.boundingBox())!.x;
      expect((await triggered.boundingBox())!.x).toBeCloseTo(left, 0);
      await triggered.hover();
      await expect(sideControls).toHaveCSS("opacity", "1");
      await expect(sideMetadata).toHaveCSS("opacity", "1");
      const buttons = side.getByRole("button");
      await expect(buttons).toHaveCount(3);
      await expect(buttons.nth(0)).toHaveAccessibleName("Copy");
      await expect(buttons.nth(1)).toHaveAccessibleName(/Release fallback model/);
      await expect(buttons.nth(1)).not.toContainText("Release fallback model");
      await expect(buttons.nth(2)).toHaveAccessibleName("New chat from here");
      const activity = pane.getByRole("button", { name: /^Worked/ });
      await expect(activity).toBeVisible();
      expect((await activity.boundingBox())!.y).toBeLessThan((await triggered.boundingBox())!.y);
      const [copyBtn, source, fork] = await buttons.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
      expect(source.top).toBeCloseTo(copyBtn.top, 0);
      expect(source.width).toBeCloseTo(copyBtn.width, 0);
      expect(copyBtn.right).toBeLessThanOrEqual(source.left);
      expect(source.right).toBeLessThanOrEqual(fork.left);
      expect(fork.top).toBeCloseTo(copyBtn.top, 0);
      await buttons.nth(0).press("Tab");
      await expect(buttons.nth(1)).toBeFocused();
      await expect(page.getByRole("tooltip")).toHaveText("This reply switched to a fallback model, answered by Release fallback model.");
      const rail = (await side.boundingBox())!;
      expect(rail.x).toBeGreaterThanOrEqual((await pane.boundingBox())!.x);
      expect(copyBtn.left).toBeGreaterThanOrEqual(rail.x);
      expect(fork.right).toBeLessThanOrEqual(rail.x + rail.width);
      expect(rail.x + rail.width).toBeLessThanOrEqual(left);
      expect((await triggered.boundingBox())!.x).toBeCloseTo(left, 0);
      const indicator = side.locator("[data-automation-trigger]");
      await expect(indicator).toHaveAccessibleName("Release monitor");
      await expect(indicator).toHaveText("");
      await expect(indicator.locator('svg[data-icon="trigger"]')).toBeVisible();
      const timeBox = (await side.getByRole("time").boundingBox())!;
      const indicatorBox = (await indicator.boundingBox())!;
      expect(Math.abs((indicatorBox.y + indicatorBox.height / 2) - (timeBox.y + timeBox.height / 2))).toBeLessThan(1.5);
      expect(indicatorBox.x + indicatorBox.width).toBeLessThanOrEqual(rail.x + rail.width + 0.5);
      await side.getByRole("time").press("Tab");
      await expect(indicator).toBeFocused();
      await expect(page.getByRole("tooltip")).toHaveText("Release monitor");

      await page.goto("/browser/fixture.html?case=session-messages&automationKind=cron");
      await pane.evaluate(node => { node.style.maxWidth = "1000px"; });
      await triggered.hover();
      await expect(side).toHaveCSS("opacity", "1");
      await expect(indicator).toHaveAccessibleName("Release monitor");
      await expect(indicator).toHaveText("");
      await expect(indicator.locator('svg[data-icon="scheduled-automation"]')).toBeVisible();
      await side.getByRole("time").press("Tab");
      await expect(indicator).toBeFocused();
      await expect(page.getByRole("tooltip")).toHaveText("Release monitor");
    } finally {
      await page.close();
    }
  }

  // Wrapped reply selection keeps native range for copy and follow-up
  {
    const page = await context.newPage();
    try {
      await page.goto("/browser/fixture.html?case=session-messages");
      const reply = page.locator(".markdown-content p").filter({ hasText: "Thanks, I will keep those details." });
      await reply.scrollIntoViewIfNeeded();
      const nativeStyle = () => reply.evaluate(p => [getComputedStyle(p).position, getComputedStyle(p, "::selection").backgroundColor]);
      const originalStyle = await nativeStyle();
      const text = await reply.evaluate(p => {
        p.style.maxWidth = "12ch";
        const range = document.createRange();
        range.selectNodeContents(p);
        const selection = getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        return selection.toString();
      });
      const ink = reply.locator(".selection-ink");
      await expect(ink.locator("rect").nth(1)).toHaveAttribute("rx", "4");
      await expect.poll(() => reply.evaluate(p => getComputedStyle(p, "::selection").backgroundColor)).toBe("rgba(0, 0, 0, 0)");
      await page.keyboard.press("ControlOrMeta+c");
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text);
      await page.emulateMedia({ forcedColors: "active" });
      await expect(ink).toBeHidden();
      await page.getByRole("button", { name: "Ask about selection" }).click();
      await expect(page.getByRole("status").filter({ hasText: text })).toBeVisible();
      await expect(ink).toHaveCount(0);
      await page.emulateMedia({ forcedColors: "none" });
      await expect.poll(nativeStyle).toEqual(originalStyle);
    } finally {
      await page.close();
    }
  }
});
