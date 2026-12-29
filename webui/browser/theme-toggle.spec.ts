import { expect, test, type Page } from "@playwright/test";

const themeActionName = /^Switch to (dark|light) mode$/;

async function workspaceThemeAction(page: Page) {
  await page.getByTestId("topbar-global-menu").click();
  return page.getByRole("menuitem", { name: themeActionName });
}

function modalBackground(page: Page) {
  return page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.backgroundColor = "var(--liquid-glass-modal-bg)";
    document.body.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
}

test("standalone toggle, settings highlight, home mark, star invitation, and fallback transitions work cleanly", async ({ context }) => {
  test.setTimeout(120_000);

  // Standalone toggle reduced motion
  {
    const page = await context.newPage();
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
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
        const sample: {
          themeFade: string | null;
          themeTransition: string | null;
          transitions: number;
          immediate: string;
        } = { themeFade: null, themeTransition: null, transitions: 0, immediate: "" };
        const observer = new MutationObserver(() => {
          if (document.documentElement.classList.contains("dark")) return;
          observer.disconnect();
          sample.themeFade = document.documentElement.getAttribute("data-theme-fade");
          sample.themeTransition = document.documentElement.getAttribute("data-theme-transition");
          const transitions = node.getAnimations().filter(animation => animation instanceof CSSTransition
            && animation.transitionProperty === "background-color");
          sample.transitions = transitions.length;
          sample.immediate = getComputedStyle(node).backgroundColor;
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
      expect(sample.themeFade).toBeNull();
      expect(sample.themeTransition).toBeNull();
      expect(sample.transitions).toBe(0);
      expect(sample.immediate).toBe("rgb(251, 250, 249)");
      await expect(page.locator("html")).not.toHaveAttribute("data-theme-fade");
      await expect(page.locator("html")).not.toHaveAttribute("data-theme-transition");
      await toggle.click();
      await expect(page.locator("html")).toHaveClass(/dark/);
      await expect(sun).toHaveCSS("opacity", "1");
      await expect(moon).toHaveCSS("opacity", "0");
      expect(await icon.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0);
    } finally {
      await page.close();
    }
  }

  // Settings selection highlight preserves transition & paint across theme change
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 844 });
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__seeded_settings_hl")) {
          sessionStorage.setItem("__seeded_settings_hl", "1");
          localStorage.setItem("nanobot.locale", "en");
          localStorage.setItem("nanobot-webui.theme", "light");
        }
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
      const sample = await highlight.evaluateHandle(node => {
        const paint: { themeFade: string | null; property: string; duration: string } = {
          themeFade: null,
          property: "",
          duration: "",
        };
        const observer = new MutationObserver(() => {
          if (!document.documentElement.classList.contains("dark")) return;
          observer.disconnect();
          const style = getComputedStyle(node);
          paint.themeFade = document.documentElement.getAttribute("data-theme-fade");
          paint.property = style.transitionProperty;
          paint.duration = style.transitionDuration;
        });
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
        return paint;
      });
      await page.getByRole("radio", { name: "Dark", exact: true }).click();
      await expect(page.locator("html")).toHaveClass(/dark/);
      expect(await sample.jsonValue()).toEqual({
        themeFade: null,
        property: "none",
        duration: "0s",
      });
      await sample.dispose();
      await expect(page.locator("html")).not.toHaveAttribute("data-theme-fade");
      await expect(page.locator("html")).not.toHaveAttribute("data-theme-transition");
      await expect(highlight).toHaveCSS("transition-property", "none");
      await expect(highlight).not.toHaveCSS("background-color", lightPaint);

      const notifications = page.getByRole("navigation").getByRole("button", { name: "Notifications" });
      await notifications.hover();
      await expect(notifications).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(notifications.locator('[data-icon="chevron-right"]')).toHaveCSS("opacity", "1");
      await expect(highlight).toHaveAttribute("data-active-id", "appearance");
      await expect(highlight).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(highlight).toHaveCSS("box-shadow", "none");
      await expect(highlight).not.toHaveCSS("clip-path", "none");
    } finally {
      await page.close();
    }
  }

  // Home brand mark stays visible and aligned when switching themes (merged from sidebar-brand-theme.spec.ts)
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.addInitScript(() => {
        localStorage.setItem("nanobot.locale", "en");
        localStorage.setItem("nanobot-webui.theme", "light");
      });
      await page.goto("/browser/fixture.html?case=theme-toggle");
      const logo = page.getByRole("button", { name: "Home", exact: true }).locator("img");
      await expect(logo).toBeVisible();
      const before = await logo.boundingBox();
      await page.getByTestId("topbar-global-menu").click();
      await page.getByRole("menuitem", { name: "Switch to dark mode" }).click();
      await expect(page.locator("html")).toHaveClass(/dark/);
      await expect(logo).toHaveAttribute("src", "/brand/nanobot_mark.svg");
      await expect(logo).toHaveCSS("opacity", "1");
      await expect.poll(() => logo.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(759);
      expect(await logo.boundingBox()).toEqual(before);

      const [stripe, face] = await logo.evaluate((image) => {
        const img = image as HTMLImageElement;
        const ctx = document.createElement("canvas").getContext("2d")!;
        return [200, 350].map((y) => {
          ctx.drawImage(img, img.naturalWidth / 2 - 4, y, 8, 1, 0, 0, 64, 8);
          const row = ctx.getImageData(0, 4, 64, 1).data;
          const midpoint = (row[0] + row[63 * 4]) / 2;
          return row.findIndex((red, i) => i % 4 === 0 && red < midpoint) / 4;
        });
      });
      expect(face).toBeGreaterThan(0);
      expect(Math.abs(stripe - face)).toBeLessThanOrEqual(1);
    } finally {
      await page.close();
    }
  }

  // Star invitation follows app theme across widths without losing artwork or layout (merged from theme-invitation.spec.ts)
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        localStorage.removeItem("nanobot-webui.theme");
        localStorage.setItem("nanobot.locale", "en");
      });
      await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto("/browser/fixture.html?case=theme-toggle&star");
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme: "light" });
        await page.evaluate(() => {
          localStorage.removeItem("nanobot-webui.theme");
          document.documentElement.classList.remove("dark");
        });
        await page.goto("/browser/fixture.html?case=theme-toggle&star");
        await page.getByRole("button", { name: "Open invitation", exact: true }).click();
        const dialog = page.getByRole("dialog");
        const images = dialog.locator(".star-prompt-art img");
        await expect(images).toHaveCount(2);
        await expect.poll(() => images.evaluateAll(elements => elements.every(element => {
          const image = element as HTMLImageElement;
          return image.complete && image.naturalWidth === 1672 && image.naturalHeight === 941;
        }))).toBe(true);
        await expect(images.nth(0)).toHaveCSS("opacity", "1");
        await expect(images.nth(1)).toHaveCSS("opacity", "0");
        await expect(dialog).toHaveCSS("animation-name", "none");
        const dayColor = await modalBackground(page);
        await expect(dialog).toHaveCSS("background-color", dayColor);
        const initial = (await dialog.boundingBox())!;

        await page.emulateMedia({ colorScheme: "dark" });
        await expect(images.nth(0)).toHaveCSS("opacity", "0");
        await expect(images.nth(1)).toHaveCSS("opacity", "1");
        const nightColor = await modalBackground(page);
        expect(nightColor).not.toBe(dayColor);
        await expect(dialog).toHaveCSS("background-color", nightColor);
        const night = (await dialog.boundingBox())!;
        expect(Math.abs(night.height - initial.height)).toBeLessThanOrEqual(1);
        expect(night.x).toBeGreaterThanOrEqual(0);
        expect(night.x + night.width).toBeLessThanOrEqual(width);
        await expect(dialog.getByRole("button", { name: "Maybe later" })).toBeInViewport();

        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await page.getByRole("button", { name: "Toggle theme", exact: true }).click();
        await page.getByRole("button", { name: "Open invitation", exact: true }).click();
        await expect(images.nth(0)).toHaveCSS("opacity", "1");
        await expect(images.nth(1)).toHaveCSS("opacity", "0");
        await expect(dialog).toHaveCSS("background-color", dayColor);
        await dialog.getByRole("button", { name: "Maybe later" }).click();
        await expect(dialog).toBeHidden();
      }
    } finally {
      await page.close();
    }
  }

  // Fallback fade without View Transitions and skipped transitions
  {
    const page = await context.newPage();
    try {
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
      expect(sample.before).toBe("rgb(251, 250, 249)");
      expect(sample.midpoint).not.toBeNull();
      expect(sample.midpoint).not.toBe("rgb(31, 31, 31)");
      expect(sample.midpoint).not.toBe(sample.before);
      await expect.poll(() => page.locator("html").getAttribute("data-theme-transition")).toBeNull();
      await expect(pane).toHaveCSS("background-color", "rgb(31, 31, 31)");
      const input = page.getByRole("textbox");
      await expect(input).toBeEditable();
      await input.fill("Editing remains available after the fallback fade");
      await expect(input).toHaveValue("Editing remains available after the fallback fade");
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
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
      await page.close();
    }
  }

  // Standalone toggle morphs and respects click guard (uses context clock, run last)
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__seeded_theme")) {
          sessionStorage.setItem("__seeded_theme", "1");
          localStorage.setItem("nanobot.locale", "en");
          localStorage.setItem("nanobot-webui.theme", "light");
        }
      });
      await page.clock.install();
      await page.goto("/browser/fixture.html?case=theme-toggle&standalone");
      const toggle = page.getByRole("button", { name: themeActionName });
      const icon = toggle.locator("svg");
      await expect(icon).toHaveAttribute("data-theme", "light");
      expect(await icon.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0);
      const initialBox = await toggle.boundingBox();

      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 60_000));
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

      await page.clock.runFor(100);
      const toggleBox = (await toggle.boundingBox())!;
      await page.mouse.click(toggleBox.x + toggleBox.width / 2, toggleBox.y + toggleBox.height / 2);
      await expect(icon).toHaveAttribute("data-theme", "dark");
      const input = page.getByRole("textbox");
      await input.fill("Typing stays available during the theme change");
      await expect(input).toHaveValue("Typing stays available during the theme change");
      await page.clock.resume();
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
      await page.clock.resume();
      await page.close();
    }
  }
});

test("reduced-motion instant switches and View Transition crossfades work across widths and initial themes", async ({ context }) => {
  test.setTimeout(120_000);

  // Reduced motion switches shared-composer chat surfaces immediately without fade across widths and initial themes
  for (const width of [1440, 390]) {
    for (const initial of ["light", "dark"] as const) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.addInitScript((theme) => {
          localStorage.setItem("nanobot.locale", "en");
          localStorage.setItem("nanobot-webui.theme", theme);
        }, initial);
        await page.goto("/browser/fixture.html?case=theme-toggle&split");
        const input = page.getByRole("textbox");
        await input.fill("Keep this draft while changing theme");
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
            themeFade: string | null;
            themeTransition: string | null;
            transitions: number;
            paint: string[];
            footer: string;
            topBar: string;
            gradient: string | undefined;
          } = {
            themeFade: null,
            themeTransition: null,
            transitions: 0,
            paint: [],
            footer: "",
            topBar: "",
            gradient: undefined,
          };
          const observer = new MutationObserver(() => {
            observer.disconnect();
            sample.themeFade = document.documentElement.getAttribute("data-theme-fade");
            sample.themeTransition = document.documentElement.getAttribute("data-theme-transition");
            sample.transitions = targets.reduce((count, selector) => count
              + document.querySelector(selector)!.getAnimations().filter(animation => animation instanceof CSSTransition).length, 0);
            const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
            sample.paint = targets.map(selector => style(selector).backgroundColor);
            sample.footer = style(".workbench-composer-footer").backgroundColor;
            sample.topBar = style("[data-workspace-topbar]").backgroundColor;
            sample.gradient = style(".thread-history-status").backgroundImage.match(/rgba?\([^)]+\)/)?.[0];
          });
          observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
          return sample;
        }, selectors);
        await (await workspaceThemeAction(page)).click();
        await expect(page.locator("html")).toHaveClass(initial === "light" ? /dark/ : /^(?!.*dark)/);
        await expect(page.locator("html")).not.toHaveAttribute("data-theme-fade");
        await expect(page.locator("html")).not.toHaveAttribute("data-theme-transition");
        const immediate = await capture.jsonValue();
        await capture.dispose();
        const after = await readPaint();
        expect(immediate.themeFade).toBeNull();
        expect(immediate.themeTransition).toBeNull();
        expect(immediate.transitions).toBe(0);
        for (const [index, selector] of selectors.entries()) {
          expect(immediate.paint[index], `${selector} must snap immediately to the target palette`).toBe(after[index]);
          expect(immediate.paint[index], `${selector} must leave the old palette`).not.toBe(before[index]);
        }
        expect(immediate.footer).toBe("rgba(0, 0, 0, 0)");
        expect(immediate.topBar).toBe("rgba(0, 0, 0, 0)");
        expect(immediate.gradient).toBe(immediate.paint[0]);
        await expect(input).toHaveValue("Keep this draft while changing theme");
        expect(await input.boundingBox()).toEqual(inputBox);
      } finally {
        await page.close();
      }
    }
  }

  // Whole-palette View Transition crossfade across widths and initial themes
  for (const width of [1440, 390]) {
    for (const initial of ["light", "dark"] as const) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 844 });
        await page.addInitScript((theme) => {
          if (!sessionStorage.getItem("__seeded_crossfade")) {
            sessionStorage.setItem("__seeded_crossfade", "1");
            localStorage.setItem("nanobot.locale", "en");
            localStorage.setItem("nanobot-webui.theme", theme);
          }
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
        await page.waitForTimeout(250);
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
        expect(middle.canvas).toBe(initial === "light" ? "rgb(31, 31, 31)" : "rgb(251, 250, 249)");
        expect(middle.bubble).toBe(initial === "light" ? "rgba(45, 45, 45, 0.7)" : "rgba(242, 240, 238, 0.7)");
        expect(middle.oldOpacity).toBeCloseTo(0.5);
        expect(middle.newOpacity).toBeCloseTo(0.5);
        expect(middle.oldOpacity + middle.newOpacity).toBeCloseTo(1);
        expect(middle.oldBlend).toBe("plus-lighter");
        expect(middle.newBlend).toBe("plus-lighter");
        expect(middle.isolation).toBe("isolate");
        expect(middle.mask).toBe("none");
        expect(middle.clip).toBe("none");
        expect(middle.artworkDuration).toBe("0s");
        await expect(attach).toHaveCSS("transition-duration", "0s");
        await expect(page.getByTestId("topbar-global-menu")).toBeFocused();
        expect(await input.boundingBox()).toEqual(box);
        for (let step = 0; step < 20 && !await input.evaluate(node => node === document.activeElement); step++) {
          await page.keyboard.press("Tab");
        }
        await expect(input).toBeFocused();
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
        await page.close();
      }
    }
  }
});
