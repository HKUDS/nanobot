import { expect, test, type Page } from "@playwright/test";

const themeActionName = /^Switch to (dark|light) mode$/;

async function workspaceThemeAction(page: Page) {
  await page.getByTestId("topbar-global-menu").click();
  return page.getByRole("menuitem", { name: themeActionName });
}

test("standalone toggle morphs, handles reduced motion, and preserves settings selection highlight", async ({ browser, baseURL }) => {
  {
    const context = await browser.newContext({ baseURL });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        localStorage.setItem("nanobot.locale", "en");
        if (!localStorage.getItem("nanobot-webui.theme")) localStorage.setItem("nanobot-webui.theme", "light");
      });
      await page.goto("/browser/fixture.html?case=theme-toggle&standalone");
      const toggle = page.getByRole("button", { name: themeActionName });
      const icon = toggle.locator("svg");
      await expect(icon).toHaveAttribute("data-theme", "light");
      expect(await icon.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0);
      const initialBox = await toggle.boundingBox();

      const intermediate = await icon.evaluate(async node => {
        const changed = new Promise<void>(resolve => {
          const observer = new MutationObserver(() => {
            if (node.getAttribute("data-theme") !== "dark") return;
            observer.disconnect();
            resolve();
          });
          observer.observe(node, { attributes: true, attributeFilter: ["data-theme"] });
        });
        node.closest<HTMLButtonElement>("button")!.click();
        await changed;
        // Sample in the commit microtask, before a protocol round-trip can outlive the morph.
        const transitions = node.getAnimations({ subtree: true });
        for (const transition of transitions) {
          transition.pause();
          transition.currentTime = 100;
        }
        const moon = getComputedStyle(node.querySelector(".theme-toggle-moon")!);
        const sun = getComputedStyle(node.querySelector(".theme-toggle-sun")!);
        const result = {
          moonOpacity: parseFloat(moon.opacity),
          sunOpacity: parseFloat(sun.opacity),
          sunTransform: sun.transform,
          count: transitions.length,
        };
        for (const transition of transitions) transition.play();
        return result;
      });
      await expect(page.locator("html")).toHaveClass(/dark/);
      expect(intermediate.count).toBeGreaterThan(0);
      expect(intermediate.moonOpacity).toBeGreaterThan(0);
      expect(intermediate.moonOpacity).toBeLessThan(1);
      expect(intermediate.sunOpacity).toBeGreaterThan(0);
      expect(intermediate.sunOpacity).toBeLessThan(1);
      expect(intermediate.sunTransform).not.toBe("none");
      expect(await toggle.boundingBox()).toEqual(initialBox);

      const toggleBox = (await toggle.boundingBox())!;
      await page.mouse.click(toggleBox.x + toggleBox.width / 2, toggleBox.y + toggleBox.height / 2);
      await expect(icon).toHaveAttribute("data-theme", "dark");
      const input = page.getByRole("textbox");
      await input.fill("Typing stays available during the theme change");
      await expect(input).toHaveValue("Typing stays available during the theme change");
      await expect.poll(() => page.locator("html").getAttribute("data-theme-transition")).toBeNull();
      await expect(icon).toHaveAttribute("data-theme", "dark");
      await toggle.focus();
      await page.keyboard.press("Space");
      await expect(icon).toHaveAttribute("data-theme", "light");
      await expect(page.locator("html")).not.toHaveClass(/dark/);
      await expect(toggle).toBeFocused();
      await expect.poll(() => page.locator("html").getAttribute("data-theme-transition")).toBeNull();
      expect(await toggle.boundingBox()).toEqual(initialBox);
      await page.reload();
      await expect(icon).toHaveAttribute("data-theme", "light");
      expect(await icon.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0);
    } finally {
      await context.close();
    }
  }

  {
    const context = await browser.newContext({ baseURL, reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        localStorage.setItem("nanobot.locale", "en");
        localStorage.setItem("nanobot-webui.theme", "dark");
      });
      await page.goto("/browser/fixture.html?case=theme-toggle&standalone");
      const toggle = page.getByRole("button", { name: themeActionName });
      const icon = toggle.locator("svg");
      const moon = icon.locator(".theme-toggle-moon");
      const sun = icon.locator(".theme-toggle-sun");
      await expect(sun).toHaveCSS("opacity", "1");
      await expect(moon).toHaveCSS("opacity", "0");
      const capture = await page.locator(".workbench-pane").evaluateHandle(node => {
        const sample = { transitions: 0, middle: "" };
        const observer = new MutationObserver(() => {
          if (document.documentElement.classList.contains("dark")) return;
          observer.disconnect();
          // Capture at the class commit, before a protocol round-trip can outlive the fade.
          const transitions = node.getAnimations().filter(animation => animation instanceof CSSTransition
            && animation.transitionProperty === "background-color");
          sample.transitions = transitions.length;
          for (const transition of transitions) {
            transition.pause();
            transition.currentTime = 140;
          }
          sample.middle = getComputedStyle(node).backgroundColor;
          for (const transition of transitions) transition.play();
        });
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
        return sample;
      });
      await toggle.click();
      await expect(page.locator("html")).not.toHaveClass(/dark/);
      await expect(sun).toHaveCSS("opacity", "0");
      await expect(moon).toHaveCSS("opacity", "1");
      expect(await icon.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0);
      const sample = await capture.jsonValue();
      await capture.dispose();
      expect(sample.transitions).toBe(1);
      const red = Number(sample.middle.match(/[\d.]+/)![0]);
      expect(red).toBeGreaterThan(48);
      expect(red).toBeLessThan(255);
      await expect.poll(() => page.locator("html").getAttribute("data-theme-transition")).toBeNull();
      await toggle.click();
      await expect(sun).toHaveCSS("opacity", "1");
      await expect(moon).toHaveCSS("opacity", "0");
      expect(await icon.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0);
    } finally {
      await context.close();
    }
  }

  {
    const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 844 } });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        localStorage.setItem("nanobot.locale", "en");
        if (!localStorage.getItem("nanobot-webui.theme")) localStorage.setItem("nanobot-webui.theme", "light");
      });
      await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
        token: "fixture", api_token: "fixture", ws_path: "/theme-events",
      } }));
      await page.routeWebSocket("**/theme-events*", () => {});
      await page.route("**/api/**", route => route.fulfill({ status: 404, json: {} }));
      await page.goto("/#/settings?section=appearance");
      const highlight = page.getByTestId("settings-selection-highlight");
      await expect(highlight).toHaveAttribute("data-active-id", "appearance");
      await expect(highlight).toHaveCSS("transition-property", "transform, background-color");
      await expect(highlight).toHaveCSS("transition-duration", "0.3s, 0s");
      await expect(highlight).toHaveCSS("transition-timing-function", "ease-out, ease");

      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(highlight).toHaveCSS("transition-property", "none");
      const lightPaint = await highlight.evaluate(node => getComputedStyle(node).backgroundColor);
      // Sample the transition at the class change, not after the click's protocol round trip.
      const sample = await highlight.evaluateHandle(node => {
        const paint = { property: "", duration: "" };
        const observer = new MutationObserver(() => {
          if (!document.documentElement.classList.contains("dark")) return;
          observer.disconnect();
          const style = getComputedStyle(node);
          paint.property = style.transitionProperty;
          paint.duration = style.transitionDuration;
        });
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
        return paint;
      });
      await page.getByRole("radio", { name: "Dark", exact: true }).click();
      await expect(page.locator("html")).toHaveClass(/dark/);
      expect(await sample.jsonValue()).toEqual({
        property: "background-color, border-color, box-shadow",
        duration: "0.28s, 0.28s, 0.28s",
      });
      await sample.dispose();
      await expect.poll(() => page.locator("html").getAttribute("data-theme-transition")).toBeNull();
      await expect(highlight).toHaveCSS("transition-property", "none");
      await expect(highlight).not.toHaveCSS("background-color", lightPaint);

      const notifications = page.getByRole("navigation").getByRole("button", { name: "Notifications" });
      await notifications.hover();
      for (const row of [highlight, notifications]) {
        await expect(row).toHaveCSS("background-image", "none");
        await expect(row).toHaveCSS("box-shadow", "none");
        await expect(row).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      }
      const selectedFill = await highlight.evaluate(node => getComputedStyle(node).backgroundColor);
      await expect(notifications).not.toHaveCSS("background-color", selectedFill);
    } finally {
      await context.close();
    }
  }
});

test("reduced motion fades shared-composer chat surfaces together across widths and initial themes", async ({ browser, baseURL }) => {
  for (const width of [1440, 390]) {
    for (const initial of ["light", "dark"] as const) {
      const context = await browser.newContext({ baseURL, viewport: { width, height: 844 }, reducedMotion: "reduce" });
      try {
        const page = await context.newPage();
        await page.addInitScript((theme) => {
          localStorage.setItem("nanobot.locale", "en");
          localStorage.setItem("nanobot-webui.theme", theme);
        }, initial);
        await page.goto("/browser/fixture.html?case=theme-toggle&split");
        const input = page.getByRole("textbox");
        await input.fill("Keep this draft while changing theme");
        // On narrow screens the draft can wrap when Open Sans replaces the fallback font.
        await page.evaluate(() => document.fonts.ready);
        const inputBox = await input.boundingBox();
        await expect(page.locator("[data-user-text-bubble]").first()).toBeInViewport();
        const selectors = [
          ".thread-workspace", ".workbench-pane", ".thread-composer-surface",
          "[data-user-message-body]",
          "blockquote", "[data-session-message] [data-theme-surface]",
        ];
        const readPaint = () => page.evaluate((targets) => targets.map(selector =>
          getComputedStyle(document.querySelector(selector)!).backgroundColor), selectors);
        const before = await readPaint();
        const capture = await page.evaluateHandle((targets) => {
          const sample: {
            paint: string[];
            footer: string;
            topBar: string;
            gradient: string | undefined;
          } = { paint: [], footer: "", topBar: "", gradient: undefined };
          const observer = new MutationObserver(() => {
            observer.disconnect();
            // Capture at the class commit, before a protocol round-trip can outlive the fade.
            const transitions = document.getAnimations().filter(animation => animation instanceof CSSTransition);
            for (const transition of transitions) {
              transition.pause();
              transition.currentTime = 140;
            }
            const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
            sample.paint = targets.map(selector => style(selector).backgroundColor);
            sample.footer = style(".workbench-composer-footer").backgroundColor;
            sample.topBar = style("[data-workspace-topbar]").backgroundColor;
            sample.gradient = style(".thread-history-status").backgroundImage.match(/rgba?\([^)]+\)/)?.[0];
            for (const transition of transitions) transition.finish();
          });
          observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
          return sample;
        }, selectors);
        await (await workspaceThemeAction(page)).click();
        await expect.poll(() => page.locator("html").getAttribute("data-theme-transition")).toBeNull();
        const middle = await capture.jsonValue();
        await capture.dispose();
        const after = await readPaint();
        for (const [index, selector] of selectors.entries()) {
          expect(middle.paint[index], `${selector} must not snap to the target palette`).not.toBe(after[index]);
          expect(middle.paint[index], `${selector} must leave the old palette`).not.toBe(before[index]);
        }
        expect(middle.footer).toBe("rgba(0, 0, 0, 0)");
        expect(middle.topBar).toBe("rgba(0, 0, 0, 0)");
        expect(middle.gradient).toBe(middle.paint[0]);
        await expect(input).toHaveValue("Keep this draft while changing theme");
        expect(await input.boundingBox()).toEqual(inputBox);
      } finally {
        await context.close();
      }
    }
  }
});

test("crossfades the whole palette without a blank stage across widths and initial themes", async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  for (const width of [1440, 390]) {
    for (const initial of ["light", "dark"] as const) {
      const context = await browser.newContext({ baseURL, viewport: { width, height: 844 } });
      try {
        const page = await context.newPage();
        await page.addInitScript((theme) => {
          localStorage.setItem("nanobot.locale", "en");
          if (!localStorage.getItem("nanobot-webui.theme")) localStorage.setItem("nanobot-webui.theme", theme);
        }, initial);
        await page.goto("/browser/fixture.html?case=theme-toggle");
        const input = page.getByRole("textbox");
        await input.fill("Crossfade keeps the draft and layout");
        const attach = page.getByRole("button", { name: "Attach files", exact: true });
        const hoverFade = await attach.evaluate(node => getComputedStyle(node).transitionDuration);
        expect(parseFloat(hoverFade)).toBeGreaterThan(0);
        const box = await input.boundingBox();
        await expect(page.locator("[data-user-text-bubble]").first()).toBeInViewport();
        const capture = await page.evaluateHandle(() => {
          const sample: { ready: Promise<string | null> | null } = { ready: null };
          const start = document.startViewTransition.bind(document);
          document.startViewTransition = (...args) => {
            const transition = start(...args);
            document.startViewTransition = start;
            sample.ready = transition.ready.then(() => {
              // Capture in the renderer before a protocol round-trip can outlive the fade.
              const fades = document.getAnimations().filter(animation => animation instanceof CSSAnimation
                && animation.animationName.startsWith("theme-crossfade-"));
              for (const fade of fades) {
                fade.pause();
                fade.currentTime = 100;
              }
              return null;
            }, error => String(error));
            return transition;
          };
          return sample;
        });
        const toggle = await workspaceThemeAction(page);
        await toggle.focus();
        await page.keyboard.press("Space");
        expect(await capture.evaluate(sample => sample.ready)).toBeNull();
        await capture.dispose();
        // Keep the observer later than the 200ms lifetime to guard the original race.
        await page.waitForTimeout(350);
        await expect.poll(() => page.evaluate(() => document.getAnimations().filter(animation => animation instanceof CSSAnimation
          && animation.animationName.startsWith("theme-crossfade-")).length)).toBe(2);
        const middle = await page.evaluate(() => {
          const root = document.documentElement;
          const fades = document.getAnimations().filter(animation => animation instanceof CSSAnimation
            && animation.animationName.startsWith("theme-crossfade-"));
          const oldTheme = getComputedStyle(root, "::view-transition-old(root)");
          const newTheme = getComputedStyle(root, "::view-transition-new(root)");
          return {
            durations: fades.map(fade => fade.effect!.getTiming().duration),
            canvas: getComputedStyle(document.querySelector(".workbench-pane")!).backgroundColor,
            bubble: getComputedStyle(document.querySelector("[data-user-message-body]")!).backgroundColor,
            oldOpacity: Number(oldTheme.opacity), newOpacity: Number(newTheme.opacity),
            oldBlend: oldTheme.mixBlendMode, newBlend: newTheme.mixBlendMode,
            isolation: getComputedStyle(root, "::view-transition-image-pair(root)").isolation,
            mask: newTheme.maskImage, clip: newTheme.clipPath,
            artworkDuration: getComputedStyle(document.querySelector("[data-testid=topbar-overview-button] img")!).transitionDuration,
          };
        });
        expect(middle.durations).toEqual([200, 200]);
        expect(middle.canvas).toBe(initial === "light" ? "rgb(48, 48, 48)" : "rgb(255, 255, 255)");
        expect(middle.bubble).toBe(initial === "light" ? "rgba(56, 56, 56, 0.7)" : "rgba(245, 245, 245, 0.7)");
        expect(middle.oldOpacity).toBeCloseTo(0.5);
        expect(middle.newOpacity).toBeCloseTo(0.5);
        expect(middle.oldOpacity + middle.newOpacity).toBeCloseTo(1);
        expect(middle.oldBlend).toBe("plus-lighter");
        expect(middle.newBlend).toBe("plus-lighter");
        expect(middle.isolation).toBe("isolate");
        expect(middle.mask).toBe("none");
        expect(middle.clip).toBe("none");
        expect(middle.artworkDuration).toBe("0s");
        // The new snapshot owns the palette; the button must not start a second
        // color fade underneath it or lose its normal hover feedback afterwards.
        await expect(attach).toHaveCSS("transition-duration", "0s");
        await expect(page.getByTestId("topbar-global-menu")).toBeFocused();
        expect(await input.boundingBox()).toEqual(box);
        await page.screenshot({ path: test.info().outputPath(`crossfade-${width}-${initial}-mid.png`), animations: "allow" });
        for (let step = 0; step < 20 && !await input.evaluate(node => node === document.activeElement); step++) {
          await page.keyboard.press("Tab");
        }
        await expect(input).toBeFocused();
        // WebKit can restore the caret at the start on keyboard focus. This
        // interaction appends to the draft, rather than relying on a focus default.
        await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
        await page.keyboard.type(" — typed during the crossfade");
        await expect(input).toHaveValue("Crossfade keeps the draft and layout — typed during the crossfade");
        await page.evaluate(() => document.getAnimations().filter(animation => animation instanceof CSSAnimation
          && animation.animationName.startsWith("theme-crossfade-")).forEach(animation => animation.finish()));
        await expect.poll(() => page.locator("html").getAttribute("data-theme-snapshot")).toBeNull();
        await expect.poll(() => page.locator("html").getAttribute("data-theme-transition")).toBeNull();
        await expect(attach).toHaveCSS("transition-duration", hoverFade);
        await expect(page.locator("html")).toHaveClass(initial === "light" ? /dark/ : /^(?!.*dark)/);
        await page.reload();
        await expect((await workspaceThemeAction(page)).locator("svg")).toHaveAttribute("data-theme", initial === "light" ? "dark" : "light");
        expect(await page.evaluate(() => document.getAnimations().some(animation => animation instanceof CSSAnimation
          && animation.animationName.startsWith("theme-crossfade-")))).toBe(false);
      } finally {
        await context.close();
      }
    }
  }
});

test("fallback fade without View Transitions and skipped transitions still apply theme cleanly", async ({ browser, baseURL }) => {
  {
    const context = await browser.newContext({ baseURL });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        localStorage.setItem("nanobot-webui.theme", "light");
        Object.defineProperty(document, "startViewTransition", { value: undefined });
      });
      await page.goto("/browser/fixture.html?case=theme-toggle");
      const pane = page.locator(".workbench-pane");
      const sampleHandle = await pane.evaluateHandle(node => {
        const sample: { before: string; midpoint: string | null; transitions: number; duration: number | null } = {
          before: getComputedStyle(node).backgroundColor, midpoint: null, transitions: 0, duration: null,
        };
        const observer = new MutationObserver(() => {
          if (!document.documentElement.classList.contains("dark")) return;
          observer.disconnect();
          // Capture at the class commit, before a protocol round-trip can outlive the fade.
          const paint = node.getAnimations().filter(animation => animation instanceof CSSTransition
            && animation.transitionProperty === "background-color");
          sample.transitions = paint.length;
          const duration = paint[0]?.effect?.getTiming().duration;
          sample.duration = typeof duration === "number" ? duration : null;
          if (sample.duration !== null) {
            paint.forEach(animation => { animation.pause(); animation.currentTime = sample.duration! / 2; });
          }
          sample.midpoint = getComputedStyle(node).backgroundColor;
          paint.forEach(animation => animation.finish());
        });
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
        return sample;
      });
      await (await workspaceThemeAction(page)).click();
      await expect(page.locator("html")).toHaveClass(/dark/);
      const sample = await sampleHandle.jsonValue();
      await sampleHandle.dispose();
      expect(sample.transitions).toBe(1);
      expect(sample.duration).toBeGreaterThan(0);
      expect(sample.before).toBe("rgb(255, 255, 255)");
      expect(sample.midpoint).not.toBeNull();
      expect(sample.midpoint).not.toBe("rgb(48, 48, 48)");
      expect(sample.midpoint).not.toBe(sample.before);
      await expect.poll(() => page.locator("html").getAttribute("data-theme-transition")).toBeNull();
      await expect(pane).toHaveCSS("background-color", "rgb(48, 48, 48)");
      const input = page.getByRole("textbox");
      await expect(input).toBeEditable();
      await input.fill("Editing remains available after the fallback fade");
      await expect(input).toHaveValue("Editing remains available after the fallback fade");
    } finally {
      await context.close();
    }
  }
  {
    const context = await browser.newContext({ baseURL });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        localStorage.setItem("nanobot-webui.theme", "light");
        const start = document.startViewTransition.bind(document);
        document.startViewTransition = (...args) => {
          const transition = start(...args);
          transition.skipTransition();
          return transition;
        };
      });
      await page.goto("/browser/fixture.html?case=theme-toggle");
      await (await workspaceThemeAction(page)).click();
      await expect(page.locator("html")).toHaveClass(/dark/);
      await expect.poll(() => page.locator("html").getAttribute("data-theme-snapshot")).toBeNull();
      await expect.poll(() => page.locator("html").getAttribute("data-theme-transition")).toBeNull();
      await (await workspaceThemeAction(page)).click();
      await expect(page.locator("html")).not.toHaveClass(/dark/);
    } finally {
      await context.close();
    }
  }
});
