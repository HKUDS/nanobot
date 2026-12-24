import { expect, test } from "@playwright/test";

test("menus, popovers, tooltips, context menus, sidebar exit, inline folding, and reduced motion preserve continuity", async ({ context }) => {
  // 1. Menus, popovers, tooltips, and file context menus scale from anchors across widths and inputs
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto("/browser/fixture.html?case=continuity");

      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const name of ["Conversation actions", "Quick note"]) {
          await page.evaluate(() => {
            const win = window as unknown as { __continuityCapture?: (event: AnimationEvent) => void };
            if (win.__continuityCapture) document.removeEventListener("animationstart", win.__continuityCapture);
            const capture = (event: AnimationEvent) => {
              const element = event.target as HTMLElement;
              if (!element.matches("[role=menu], [role=dialog]") || element.getAttribute("data-state") !== "open") return;
              for (const animation of element.getAnimations()) if (animation instanceof CSSAnimation) animation.pause();
              document.removeEventListener("animationstart", capture);
              win.__continuityCapture = undefined;
            };
            win.__continuityCapture = capture;
            document.addEventListener("animationstart", capture);
          });
          const trigger = page.getByRole("button", { name, exact: true, includeHidden: true });
          const before = (await trigger.boundingBox())!;
          await trigger.click();
          const surface = page.getByRole(name === "Quick note" ? "dialog" : "menu");
          await expect(surface).toBeVisible();
          await expect(surface).toHaveCSS("pointer-events", "auto");
          await surface.evaluate(element => { for (const animation of element.getAnimations()) if (animation instanceof CSSAnimation) animation.pause(); });
          await expect(surface).toHaveCSS("transform-origin", "0px 0px");
          if (name === "Quick note") await expect(page.getByRole("textbox", { name: "Quick note draft" })).toBeFocused();
          else await expect(surface).toBeFocused();
          const motion = await surface.evaluate(element => {
            const animation = element.getAnimations().find(item => item instanceof CSSAnimation);
            if (!animation) return null;
            animation.pause();
            animation.currentTime = 75;
            const css = getComputedStyle(element);
            const sample = { transform: css.transform, origin: css.transformOrigin, side: element.getAttribute("data-side"), width: element.clientWidth };
            animation.play();
            return sample;
          });
          expect(motion).not.toBeNull();
          expect(motion!.transform).not.toBe("none");
          const origin = motion!.origin.split(" ").map(Number.parseFloat);
          if (motion!.side === "bottom") expect(origin[1]).toBe(0);
          else if (motion!.side === "top") expect(origin[1]).toBeGreaterThan(0);
          expect(Math.abs((await trigger.boundingBox())!.x - before.x)).toBeLessThan(1);
          const box = (await surface.boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(width);
          await surface.evaluate((element) => {
            const win = window as unknown as { __continuityCapture?: (event: AnimationEvent) => void };
            if (win.__continuityCapture) {
              document.removeEventListener("animationstart", win.__continuityCapture);
              win.__continuityCapture = undefined;
            }
            for (const animation of element.getAnimations()) animation.play();
            return new Promise(requestAnimationFrame);
          });
          if (name === "Quick note") await page.getByRole("textbox", { name: "Quick note draft" }).press("Escape");
          else await surface.press("Escape");
          await expect(surface).toBeHidden();
          await expect(trigger).toBeFocused();
        }
      }

      await page.setViewportSize({ width: 390, height: 720 });
      await page.getByRole("button", { name: "Help", exact: true }).hover();
      const tip = page.locator('[data-side][data-state="delayed-open"]').filter({ hasText: "Keyboard help" });
      await expect(tip).toHaveAttribute("data-side", "bottom");
      await expect(tip).toHaveCSS("transform-origin", /px 0px$/);
      await page.mouse.move(0, 0);
      await page.keyboard.press("Escape");

      for (const input of ["pointer", "keyboard"]) {
        const trigger = page.getByRole("button", { name: "Report file" });
        const bounds = (await trigger.boundingBox())!;
        const anchorX = input === "pointer" ? Math.floor(bounds.x + bounds.width - 6) : Math.round(bounds.x);
        if (input === "pointer") await page.mouse.click(anchorX, Math.floor(bounds.y + bounds.height / 2), { button: "right" });
        else await trigger.press("Shift+F10");
        const menu = page.getByRole("menu");
        await expect(menu).toHaveAttribute("data-side", "bottom");
        await expect.poll(() => menu.evaluate(node => {
          const [x, y] = getComputedStyle(node).transformOrigin.split(" ").map(Number.parseFloat);
          return { x: Math.round(node.parentElement!.getBoundingClientRect().left + x), y };
        })).toEqual({ x: anchorX, y: 0 });
        await menu.press("Escape");
        await expect(trigger).toBeFocused();
      }
    } finally {
      await page.close();
    }
  }

  // 2. Sidebar exit (with edge shadow pixel check) and inline folding preserve drafts and continuous geometry
  {
    const page = await context.newPage();
    try {
      await page.goto("/browser/fixture.html?case=continuity");
      const toggle = page.getByRole("button", { name: "Toggle details", exact: true });
      const panel = page.locator(".file-preview-pane");
      await toggle.click();
      await expect.poll(() => panel.evaluate(element => Math.round(element.getBoundingClientRect().width))).toBe(420);
      await expect(panel.locator(".file-preview-content")).toHaveCSS("opacity", "1");
      await expect(panel).toHaveCSS("overflow", "visible");
      const slotBox = (await panel.boundingBox())!;
      const surfaceBox = (await panel.locator(".file-preview-content").boundingBox())!;
      const sampleY = Math.round(surfaceBox.y + surfaceBox.height / 2);
      const pixel = (x: number) => page.screenshot({ clip: { x, y: sampleY, width: 1, height: 1 } });
      expect(await pixel(Math.floor(slotBox.x) - 2)).not.toEqual(await pixel(Math.floor(slotBox.x) - 60));
      await page.getByRole("textbox", { name: "Details draft" }).fill("Keep this draft");
      const original = (await panel.elementHandle())!;
      await page.evaluate(async () => {
        (document.querySelector("button[aria-expanded=true]") as HTMLButtonElement).click();
        await new Promise(requestAnimationFrame);
        const node = document.querySelector(".file-preview-pane")!;
        const animations = [node, node.firstElementChild!].flatMap(element => element.getAnimations());
        for (const animation of animations) { animation.pause(); animation.currentTime = 80; }
      });
      await expect(panel).toHaveAttribute("inert");
      await expect(panel).toHaveAttribute("aria-hidden", "true");
      const heldSince = Date.now();
      await expect.poll(async () => ({
        connected: await original.evaluate(element => element.isConnected),
        held: Date.now() - heldSince >= 350,
      })).toEqual({ connected: true, held: true });
      await toggle.click();
      await expect(panel).not.toHaveAttribute("inert");
      expect(await original.evaluate(element => element === document.querySelector(".file-preview-pane"))).toBe(true);
      await expect(page.getByRole("textbox", { name: "Details draft" })).toHaveValue("Keep this draft");
      await page.getByRole("textbox", { name: "Details draft" }).focus();
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(toggle).toBeFocused();

      const advancedToggle = page.getByRole("button", { name: "Advanced options", exact: true });
      const content = page.locator(".inline-disclosure");
      const row = page.getByTestId("following-row");
      const closed = (await row.boundingBox())!.y;
      await advancedToggle.click();
      await expect.poll(() => content.evaluate(element => element.getAnimations().length)).toBe(0);
      await page.getByRole("textbox", { name: "Advanced draft" }).fill("Keep folded draft");
      const expanded = (await row.boundingBox())!.y;
      expect(expanded).toBeGreaterThan(closed + 50);
      await advancedToggle.click();
      const middle = await content.evaluate(element => {
        for (const animation of element.getAnimations()) { animation.pause(); animation.currentTime = 110; }
        const top = document.querySelector("[data-testid=following-row]")!.getBoundingClientRect().y;
        for (const animation of element.getAnimations()) animation.play();
        return top;
      });
      expect(middle).toBeGreaterThan(closed);
      expect(middle).toBeLessThan(expanded);
      await expect(content).toHaveAttribute("inert");
      await advancedToggle.click();
      await expect(page.getByRole("textbox", { name: "Advanced draft" })).toHaveValue("Keep folded draft");
    } finally {
      await page.close();
    }
  }

  // 3. Reduced motion keeps tooltips, menus, popovers, and sidebars functional without scaling or travel
  {
    const page = await context.newPage();
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto("/browser/fixture.html?case=continuity");
      await page.getByRole("button", { name: "Help", exact: true }).focus();
      const tip = page.locator('[data-side][data-state="instant-open"]').filter({ hasText: "Keyboard help" });
      await expect(tip).toHaveAttribute("data-side", "bottom");
      await expect(tip).toHaveCSS("animation-name", "none");

      for (const name of ["Conversation actions", "Quick note"]) {
        const trigger = page.getByRole("button", { name, exact: true });
        await trigger.click();
        const surface = page.getByRole(name === "Quick note" ? "dialog" : "menu");
        await expect(surface).toHaveCSS("animation-name", "none");
        await expect(surface).toHaveCSS("pointer-events", "auto");
        if (name === "Quick note") await expect(page.getByRole("textbox", { name: "Quick note draft" })).toBeFocused();
        else await expect(surface).toBeFocused();
        await surface.evaluate(() => new Promise(requestAnimationFrame));
        if (name === "Quick note") await page.getByRole("textbox", { name: "Quick note draft" }).press("Escape");
        else await surface.press("Escape");
        await expect(surface).toBeHidden();
        await expect(trigger).toBeFocused();
      }
      await page.getByRole("button", { name: "Toggle details", exact: true }).click();
      const panel = page.locator(".file-preview-pane");
      await expect(page.getByRole("textbox", { name: "Details draft" })).toBeVisible();
      await page.getByRole("button", { name: "Close details", exact: true }).click();
      await expect(panel).toHaveCount(0);
    } finally {
      await page.close();
    }
  }
});
