import { expect, test } from "@playwright/test";

test("loaded session search covers desktop/mobile selection, placeholder contrast, dismiss motion, and focus modality", async ({ context }) => {
  // 1. Desktop (1280px) + placeholder contrast in both themes + mobile (390px) selection
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize(viewport);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto("/browser/fixture.html?case=loaded-session-search");
      await page.getByRole("button", { name: "Search", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Search", exact: true });
      const input = dialog.getByRole("combobox", { name: "Search", exact: true });

      if (viewport.width === 1280) {
        for (const dark of [false, true]) {
          await page.locator("html").evaluate((html, dark) => html.classList.toggle("dark", dark), dark);
          await expect.poll(() => input.evaluate((el, dark) => {
            const ctx = document.createElement("canvas").getContext("2d")!;
            const paint = (color: string) => {
              ctx.fillStyle = color;
              ctx.fillRect(0, 0, 1, 1);
            };
            const luminance = () => {
              const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, byte => {
                const c = byte / 255;
                return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
              });
              return 0.2126 * r + 0.7152 * g + 0.0722 * b;
            };
            paint(dark ? "white" : "black");
            paint(getComputedStyle(el.closest('[role="dialog"]')!).backgroundColor);
            paint(getComputedStyle(el).backgroundColor);
            const bg = luminance();
            const placeholder = getComputedStyle(el, "::placeholder");
            ctx.globalAlpha = Number(placeholder.opacity);
            paint(placeholder.color);
            const fg = luminance();
            return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
          }, dark), { message: dark ? "dark" : "light" }).toBeGreaterThanOrEqual(4.5);
        }
        await page.locator("html").evaluate((html) => html.classList.remove("dark"));
      }

      await input.fill("no-such-topic");
      const empty = dialog.getByText("No matching topics", { exact: true });
      await expect(empty).toBeVisible();
      const clearButton = dialog.getByRole("button", { name: "Clear search" });
      await expect(clearButton).toHaveCount(1);
      const offset = await empty.evaluate(node => {
        const area = node.closest('[data-testid="session-search-scroll"]')!.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(node);
        const line = text.getBoundingClientRect();
        return [line.x + line.width / 2 - area.x - area.width / 2, line.y + line.height / 2 - area.y - area.height / 2];
      });
      for (const pixels of offset) expect(Math.abs(pixels)).toBeLessThanOrEqual(2);
      await clearButton.click();
      await expect(dialog.getByText("Topic 0", { exact: true })).toBeVisible();
      await input.fill("权限");
      await expect(dialog.getByRole("option").filter({ hasText: /Topic/ })).toHaveCount(1);
      await expect(dialog.getByText("Topic 1", { exact: true })).toBeVisible();
      await expect(dialog.getByText("我们讨论权限与配对")).toBeVisible();
      if (viewport.width === 390) {
        const clear = dialog.getByRole("button", { name: "Clear search" });
        await clear.click({ trial: true });
        const target = await clear.boundingBox();
        expect(target!.width).toBeGreaterThanOrEqual(44);
        expect(target!.height).toBeGreaterThanOrEqual(44);
        await clear.click();
        await expect(input).toHaveValue("");
        await expect(dialog.getByText("Topic 0", { exact: true })).toBeVisible();
        await input.fill("权限");
        await expect(dialog.getByText("我们讨论权限与配对")).toBeVisible();
      }
      const box = await dialog.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
      await input.press("Enter");
      await expect(dialog).not.toBeVisible();
      await expect(page.getByLabel("Selected topic")).toHaveText("websocket:topic-1");
      await expect(page.getByLabel("Selected topic")).toBeFocused();
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }

  // 2. Dismiss search and restore opener across reducedMotion preferences
  {
    const page = await context.newPage();
    try {
      await page.goto("/browser/fixture.html?case=loaded-session-search");
      const trigger = page.getByRole("button", { name: "Search", exact: true, includeHidden: true });
      for (const reducedMotion of ["no-preference", "reduce"] as const) {
        await page.emulateMedia({ reducedMotion });
        await trigger.click();
        const input = page.getByRole("combobox", { name: "Search" });
        await input.fill("Topic 1");
        await expect(page.getByText("Topic 1", { exact: true })).toBeVisible();
        const hold = await page.addStyleTag({ content: '[role="dialog"][data-state="closed"] { animation-play-state: paused !important; }' });
        await page.keyboard.press("Escape");
        if (reducedMotion === "no-preference") {
          const closing = page.locator('[role="dialog"][data-state="closed"]');
          await expect(closing.locator("input")).toHaveValue("Topic 1");
          await expect(closing.getByText("Topic 1", { exact: true })).toBeVisible();
          await expect(trigger).not.toBeFocused();
          await hold.evaluate(node => node.parentNode?.removeChild(node));
        } else {
          await hold.evaluate(node => node.parentNode?.removeChild(node));
        }
        await expect(page.locator('[role="dialog"]')).toHaveCount(0);
        await expect(trigger).toBeFocused();
        await trigger.press("Enter");
        await expect(input).toHaveValue("");
        await expect(input).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(page.locator('[role="dialog"]')).toHaveCount(0);
      }
    } finally {
      await page.close();
    }
  }

  // 3. Focus modality: quiet on pointer, ring on keyboard, outline on high-contrast
  {
    const page = await context.newPage();
    try {
      await page.goto("/browser/fixture.html?case=loaded-session-search");
      const trigger = page.getByRole("button", { name: "Search", exact: true, includeHidden: true });
      await trigger.click();

      const dialog = page.getByRole("dialog", { name: "Search", exact: true });
      const searchRow = dialog.locator(".session-search-input");
      const input = dialog.getByRole("combobox", { name: "Search", exact: true });
      await expect(input).toBeFocused();
      await expect(page.locator("html")).toHaveAttribute("data-focus-modality", "pointer");
      await expect(searchRow).toHaveCSS("box-shadow", "none");
      await expect(searchRow).toHaveCSS("outline-style", "none");
      await expect(input).toHaveCSS("outline-style", "none");

      await input.click();
      await page.keyboard.type("f");
      await expect(input).toHaveValue("f");
      await expect(page.locator("html")).toHaveAttribute("data-focus-modality", "pointer");
      await expect(searchRow).toHaveCSS("box-shadow", "none");
      await expect(searchRow).toHaveCSS("outline-style", "none");

      await dialog.getByRole("button", { name: "Clear search" }).click();
      await expect(input).toBeFocused();
      await expect(page.locator("html")).toHaveAttribute("data-focus-modality", "pointer");
      await expect(searchRow).toHaveCSS("box-shadow", "none");

      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await trigger.press("Enter");
      await expect(input).toBeFocused();
      await expect(page.locator("html")).toHaveAttribute("data-focus-modality", "keyboard");
      await expect(searchRow).toHaveCSS("box-shadow", /0px 0px 0px 2px inset/);

      await input.fill("no-such-topic");
      await expect(dialog.getByText("No matching topics", { exact: true })).toBeVisible();
      const clearButton = dialog.getByRole("button", { name: "Clear search" });
      await input.press("Tab");
      await expect(clearButton).toBeFocused();
      await expect(searchRow).toHaveCSS("box-shadow", "none");
      await expect(clearButton).toHaveCSS("box-shadow", /0px 0px 0px 2px inset/);

      await input.click();
      await expect(input).toBeFocused();
      await expect(page.locator("html")).toHaveAttribute("data-focus-modality", "pointer");
      await expect(searchRow).toHaveCSS("box-shadow", "none");

      await page.emulateMedia({ contrast: "more" });
      await expect(searchRow).toHaveCSS("outline-style", "solid");
      await page.emulateMedia({ contrast: "no-preference" });
      await expect(searchRow).toHaveCSS("outline-style", "none");
      await expect(searchRow).toHaveCSS("box-shadow", "none");
    } finally {
      await page.close();
    }
  }
});
