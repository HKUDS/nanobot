import { expect, test } from "@playwright/test";

test("the collapsed task dock leaves room for descenders in the running count", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=composer-action&tasks");
  const label = page.getByTestId("subagent-dock-live").getByText("Running: 2");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await label.evaluate(async node => {
      await document.fonts.ready;
      return node.scrollHeight - node.clientHeight;
    })).toBe(0);
  }
});

test("task hover and keyboard focus stay on the title or stop control, never the whole row", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=composer-action&tasks");
  await page.getByTestId("subagent-task-dock-trigger").click();
  const row = page.getByTestId("subagent-task-tree").getByRole("listitem").last();
  const title = row.getByRole("button").first();
  const stop = row.getByRole("button").last();
  const arrow = title.locator('[data-icon="chevron-right"]');
  const clear = "rgba(0, 0, 0, 0)";
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await title.hover({ trial: true });
    await page.mouse.move(0, 0);
    const idleColor = await stop.evaluate(node => getComputedStyle(node).color);
    const label = title.getByText(/^Compare the published/);
    const before = await label.boundingBox();
    await title.hover();
    await expect(row).toHaveCSS("background-color", clear);
    await expect(title).toHaveCSS("background-color", clear);
    await expect(arrow).toHaveCSS("opacity", "1");
    expect(await label.boundingBox()).toEqual(before);
    await expect(stop).toHaveCSS("color", idleColor);
    await stop.hover();
    await expect(arrow).toHaveCSS("opacity", "0");
    await expect(stop).toHaveCSS("background-color", clear);
    await expect(stop).not.toHaveCSS("color", idleColor);
    await expect(row).toHaveCSS("background-color", clear);
    await page.mouse.move(0, 0);
    await expect(stop).toHaveCSS("color", idleColor);
    await title.press("Tab");
    await expect(stop).toBeFocused();
    await expect(row).toHaveCSS("background-color", clear);
    await expect(stop).not.toHaveCSS("box-shadow", "none");
  }
  await page.emulateMedia({ forcedColors: "active" });
  await expect(stop).toHaveCSS("outline-style", "solid");
});

test("IME confirmation Enter commits to the draft; the next Enter sends", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=composer-action&paths");
  const draft = page.getByRole("textbox");
  await draft.focus();
  await draft.dispatchEvent("compositionstart");
  await page.keyboard.insertText("asdasd");
  await draft.dispatchEvent("compositionend", { data: "asdasd" });
  const allowed = await draft.evaluate(el => el.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", code: "Enter", keyCode: 229, isComposing: false, bubbles: true, cancelable: true,
  })));
  await expect(page.getByLabel("Execution status")).toHaveText("Idle");
  expect(allowed).toBe(true);
  await expect(draft).toHaveValue("asdasd");

  await draft.press("Enter");
  await expect(page.getByText("asdasd", { exact: true })).toBeVisible();
  await expect(draft).toHaveValue("");
});

test("missing model setup keeps draft, animates setup feedback across motion modes, and handles missing microphone", async ({ context }) => {
  {
    const page = await context.newPage();
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto("/browser/fixture.html?case=composer-action&modelSetup");
      const draft = page.getByRole("textbox");
      const send = page.getByRole("button", { name: "Send message" });
      await draft.fill("Hello");
      await expect(send).toBeDisabled();
      await draft.press("Enter");
      await expect(page.locator("form").getByRole("status")).toHaveText("Set up a model before sending.");
      await expect(draft).toBeFocused();
      await page.getByRole("button", { name: "Set up model" }).press("Enter");
      await expect(draft).toHaveValue("Hello");
      await expect(send).toBeEnabled();
      await expect(page.getByText("Set up a model before sending.")).toBeHidden();
      await send.click();
      await expect(draft).toHaveValue("");
      await expect(page.getByText("Hello", { exact: true })).toBeVisible();
    } finally {
      await page.close();
    }
  }

  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    const page = await context.newPage();
    try {
      await page.emulateMedia({ reducedMotion });
      await page.goto("/browser/fixture.html?case=composer-action&modelSetup");
      const draft = page.getByRole("textbox");
      const badge = page.getByRole("button", { name: "Set up model" });
      const pill = badge.locator("[data-needs-setup]");
      await draft.fill("Hello");
      await page.evaluate(() => document.fonts.ready);
      const form = page.locator("form");
      const bounds = await form.evaluate(el => el.getBoundingClientRect().toJSON());
      const baselineBorder = await pill.evaluate(el => getComputedStyle(el).borderTopColor);
      await page.addStyleTag({ content: "[data-needs-setup] { animation-play-state: paused !important; }" });
      await draft.press("Enter");
      const frames = await pill.evaluate(el => {
        const animation = el.getAnimations().find(a => a instanceof CSSAnimation);
        const effect = animation?.effect;
        if (!animation || !(effect instanceof KeyframeEffect)) throw new Error("Expected model setup feedback");
        return effect.getKeyframes().map(({ computedOffset }) => {
          animation.currentTime = computedOffset * Number(effect.getComputedTiming().duration);
          const { x, y } = el.getBoundingClientRect();
          return { x, y, border: getComputedStyle(el).borderTopColor, form: el.closest("form")!.getBoundingClientRect().toJSON() };
        });
      });
      expect(new Set(frames.map(frame => frame.y)).size).toBe(1);
      if (reducedMotion === "reduce") {
        expect(new Set(frames.map(frame => frame.x)).size).toBe(1);
        expect(frames.some(frame => frame.border !== baselineBorder)).toBe(true);
      } else {
        expect(new Set(frames.map(frame => frame.x)).size).toBeGreaterThan(1);
      }
      for (const frame of frames) expect(frame.form).toEqual(bounds);
      await expect(draft).toBeFocused();
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 320, height: 720 });
      await page.goto("/browser/fixture.html?case=composer-action&voiceError=noDevice");
      const voice = page.getByRole("button", { name: "Voice input" });
      const composer = page.locator(".thread-composer-form");
      await expect(voice).toBeVisible();
      await page.evaluate(async () => { await document.fonts.ready; });
      await voice.hover();
      await expect(composer).toHaveAttribute("data-compact-controls", "true");
      const footer = composer.locator(".thread-composer-footer");
      await expect.poll(() => footer.evaluate((element) => element.getAnimations().some((animation) =>
        animation instanceof CSSTransition && animation.transitionProperty === "padding-bottom",
      ))).toBe(false);
      const bounds = await composer.boundingBox();
      await voice.click();
      const alert = page.locator('[data-toast-tone="error"]').getByRole("alert");
      await expect(alert).toHaveText("Connect a microphone to record.");
      expect(await alert.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      expect(await composer.boundingBox()).toEqual(bounds);
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      await expect(alert).toBeHidden();
      await expect(voice).toBeEnabled();
    } finally {
      await page.close();
    }
  }
});

test("composer edge presses and action crossfades preserve alignment across widths and variants", async ({ context }) => {
  test.setTimeout(120_000);
  for (const width of [1280, 390]) {
    for (const variant of ["hero", "thread"]) {
      {
        const page = await context.newPage();
        try {
          await page.setViewportSize({ width, height: 844 });
          await page.goto(`/browser/fixture.html?case=composer-action&composerVariant=${variant}`);
          await page.getByRole("textbox").fill("An edge press");
          const action = page.locator(".composer-primary-action");
          await expect(action).toHaveAccessibleName("Send message");
          for (const status of ["Working", "Stop requested"]) {
            const bounds = (await action.boundingBox())!;
            await page.mouse.move(bounds.x + bounds.width - 0.5, bounds.y + bounds.height / 2);
            await page.mouse.down();
            await page.waitForTimeout(200);
            await page.mouse.up();
            await expect(page.getByLabel("Execution status")).toHaveText(status);
            expect(await action.boundingBox()).toEqual(bounds);
          }
        } finally {
          await page.close();
        }
      }
      {
        const page = await context.newPage();
        try {
          await page.setViewportSize({ width, height: 844 });
          await page.goto(`/browser/fixture.html?case=composer-action&composerVariant=${variant}`);
          const input = page.getByRole("textbox");
          const action = page.locator(".composer-primary-action");
          await expect(action).toHaveAccessibleName("Voice input");
          const bounds = await action.boundingBox();
          const pillBounds = await page.locator(".composer-model-pill").boundingBox();
          if (width < 640 && variant === "thread") {
            expect(pillBounds!.height).toBe(28);
            const surface = (await page.locator(".thread-composer-surface").boundingBox())!;
            expect(pillBounds!.y).toBeGreaterThanOrEqual(surface.y + surface.height);
          } else {
            expect(bounds!.height).toBe(pillBounds!.height);
            expect(bounds!.y + bounds!.height / 2).toBe(pillBounds!.y + pillBounds!.height / 2);
          }
          const model = page.getByText("Preview", { exact: true });
          const modelBounds = await model.boundingBox();
          const send = action.locator('[data-action-icon="send"]');
          await expect(send).toHaveCSS("opacity", "0");
          const capture = await send.evaluateHandle((icon) => {
            const sample = { opacity: 0 };
            const observer = new MutationObserver(() => {
              if (!icon.hasAttribute("data-active")) return;
              observer.disconnect();
              const fade = icon.getAnimations().find((animation) => animation instanceof CSSTransition
                && animation.transitionProperty === "opacity");
              if (!fade || !fade.effect) return;
              fade.pause();
              fade.currentTime = Number(fade.effect.getTiming().duration) / 2;
              sample.opacity = Number(getComputedStyle(icon).opacity);
              fade.play();
            });
            observer.observe(icon, { attributes: true, attributeFilter: ["data-active"] });
            return sample;
          });
          await input.fill("Please work");
          await expect(action).toHaveAccessibleName("Send message");
          const { opacity } = await capture.jsonValue();
          await capture.dispose();
          expect(opacity).toBeGreaterThan(0);
          expect(opacity).toBeLessThan(1);
          await expect(send).toHaveCSS("opacity", "1");
          expect(await action.boundingBox()).toEqual(bounds);
          expect(await model.boundingBox()).toEqual(modelBounds);

          await input.fill("");
          await input.fill("A newer draft");
          await action.click();
          await expect(action).toHaveAccessibleName("Stop response");
          const stop = action.locator('[data-action-icon="stop"]');
          const ring = stop.locator(".loading-ring-arc");
          await expect.poll(() => ring.evaluate((node) => node.getAnimations().length)).toBe(1);
          const phase = await ring.evaluate((node) => Number(node.getAnimations()[0].currentTime));
          await expect.poll(() => ring.evaluate((node) => Number(node.getAnimations()[0].currentTime))).toBeGreaterThan(phase);
          await action.click();
          await expect(page.getByLabel("Execution status")).toHaveText("Stop requested");
          await expect(action).toHaveAccessibleName("Stop response");
          await expect.poll(() => stop.evaluate((node) => getComputedStyle(node).opacity)).toBe("1");
          expect(await action.boundingBox()).toEqual(bounds);
          await page.getByRole("button", { name: "Finish response" }).click();
          await expect(action).toHaveAccessibleName("Voice input");
          await expect.poll(() => stop.evaluate((node) => getComputedStyle(node).opacity)).toBe("0");
          expect(await ring.evaluate((node) => node.getAnimations().length)).toBe(0);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        } finally {
          await page.close();
        }
      }
    }
  }
});

test("composer activity follows themes, reduced-motion preferences, and contrast across variants", async ({ context }) => {
  {
    const page = await context.newPage();
    try {
      await page.goto("/browser/fixture.html?case=composer-action");
      await page.getByRole("textbox").fill("Run a task");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      const action = page.getByRole("button", { name: "Stop response", exact: true });
      const ring = action.locator('[data-action-icon="stop"] svg:has(.loading-ring-arc)');
      const colors: string[] = [];
      for (const dark of [false, true]) {
        await page.evaluate((enabled) => document.documentElement.classList.toggle("dark", enabled), dark);
        colors.push(await ring.evaluate((node) => getComputedStyle(node).color));
      }
      expect(colors[0]).not.toBe(colors[1]);
      for (const reducedMotion of ["reduce", "no-preference"] as const) {
        await page.emulateMedia({ reducedMotion });
        await expect.poll(() => ring.evaluate((node) => node.getAnimations({ subtree: true }).length))
          .toBe(reducedMotion === "reduce" ? 0 : 1);
      }
      await page.emulateMedia({ reducedMotion: "reduce" });
      await action.hover();
      await page.mouse.down();
      expect(await action.evaluate((node) => getComputedStyle(node).transform)).toBe("none");
      expect(await action.locator(".composer-action-icons").evaluate((node) => getComputedStyle(node).transform)).toBe("none");
      await page.mouse.up();
      await page.getByRole("button", { name: "Finish response" }).click();
      await page.getByRole("textbox").fill("Another draft");
      await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
      expect(await action.count()).toBe(0);
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      const measurements = [];
      for (const variant of ["hero", "thread"]) {
        for (const theme of ["light", "dark"]) {
          await page.goto(`/browser/fixture.html?case=composer-action&composerVariant=${variant}`);
          await page.locator("html").evaluate((element, dark) => element.classList.toggle("dark", dark), theme === "dark");
          const action = page.locator(".composer-primary-action");
          for (const [state, value] of [["voice", ""], ["send", "A ready message"]]) {
            await page.getByRole("textbox").fill(value);
            await expect(action).toBeEnabled();
            await expect(action).toHaveAccessibleName(state === "voice" ? "Voice input" : "Send message");
            await page.waitForTimeout(250);
            const contrast = await action.evaluate((button) => {
              const parse = (color: string) => color.match(/[\d.]+/g)!.map(Number);
              const composite = (foreground: number[], background: number[]) => {
                const alpha = foreground[3] ?? 1;
                return background.map((channel, index) => foreground[index] * alpha + channel * (1 - alpha));
              };
              const luminance = (color: number[]) => {
                const channels = color.map((value) => {
                  const channel = value / 255;
                  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
                });
                return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
              };
              const ratio = (first: number[], second: number[]) => {
                const a = luminance(first), b = luminance(second);
                return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
              };
              const ancestors: Element[] = [];
              for (let node = button.parentElement; node; node = node.parentElement) ancestors.unshift(node);
              let background = [255, 255, 255];
              for (const node of ancestors) background = composite(parse(getComputedStyle(node).backgroundColor), background);
              const style = getComputedStyle(button);
              const surface = composite(parse(style.backgroundColor), background);
              const glyph = composite(parse(style.color), surface);
              return { surface: ratio(surface, background), glyph: ratio(glyph, surface) };
            });
            expect(contrast.surface, `${variant}/${theme}/${state} button boundary`).toBeGreaterThanOrEqual(3);
            expect(contrast.glyph, `${variant}/${theme}/${state} icon`).toBeGreaterThanOrEqual(4.5);
            measurements.push({ variant, theme, state, ...contrast });
          }
        }
      }
      await test.info().attach("action-contrast", { body: JSON.stringify(measurements, null, 2), contentType: "application/json" });
    } finally {
      await page.close();
    }
  }
});

test("compact mobile composer and responsive placeholder follow available input width", async ({ browser, baseURL }) => {
  {
    const context = await browser.newContext({ baseURL, viewport: { width: 314, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "fr"));
      await page.goto("/browser/fixture.html?case=composer-action&composerVariant=thread");
      await page.evaluate(() => document.fonts.ready);
      const input = page.locator(".thread-composer-input textarea");
      const action = page.locator(".composer-primary-action");
      await expect(input).toHaveAttribute("placeholder", "Votre message");
      await expect.poll(() => input.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      const placeholder = (await input.getAttribute("aria-description"))!;
      expect(placeholder).toContain("compétences");
      const before = (await action.boundingBox())!;
      const initialHeight = await input.evaluate(node => node.clientHeight);

      await input.tap();
      await expect(input).toBeFocused();
      expect(await action.boundingBox()).toEqual(before);

      await input.fill("Bonjour");
      expect(await action.boundingBox()).toEqual(before);
      await input.fill("Première ligne\nDeuxième ligne\nTroisième ligne");
      await expect.poll(() => input.evaluate(node => node.clientHeight)).toBeGreaterThan(initialHeight);
      await input.fill("");
      await expect.poll(() => input.evaluate(node => node.clientHeight)).toBe(initialHeight);
      expect(await action.boundingBox()).toEqual(before);

      await page.locator(".thread-composer-footer button").first().focus();
      await page.keyboard.press("Shift+Tab");
      await expect(input).toBeFocused();
    } finally {
      await context.close();
    }
  }

  for (const variant of ["hero", "thread"]) {
    const context = await browser.newContext({ baseURL, viewport: { width: 1200, height: 900 } });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.goto(`/browser/fixture.html?case=composer-action&composerVariant=${variant}`);
      await page.evaluate(() => document.fonts.ready);
      const container = page.locator("main");
      const input = page.locator(".thread-composer-input textarea");
      const fullHint = "Type / for commands, @ for chats or apps, $ for skills";
      await expect(input).toHaveCSS("padding-inline", variant === "hero" ? "20px" : "16px");
      await expect(input).toHaveAttribute("placeholder", fullHint);

      await input.blur();
      const empty = await input.screenshot();
      await page.keyboard.press("ControlOrMeta+a");
      expect(await page.evaluate(() => getSelection()?.isCollapsed)).toBe(false);
      expect((await input.screenshot()).equals(empty)).toBe(true);

      await container.evaluate(node => { node.style.maxWidth = "340px"; });
      await expect(input).toHaveAttribute("placeholder", "Type a message");
      await expect(input).toHaveAttribute("aria-description", fullHint);
      await expect.poll(() => input.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);

      await input.fill("Keep this draft");
      await input.press("ControlOrMeta+a");
      expect(await page.evaluate(() => getSelection()?.toString())).toBe("Keep this draft");
      await container.evaluate(node => { node.style.maxWidth = "600px"; });
      await expect(input).toHaveAttribute("placeholder", fullHint);
      await container.evaluate(node => { node.style.setProperty("--text-reading-size", "28px"); });
      await expect(input).toHaveAttribute("placeholder", "Type a message");
      await container.evaluate(node => { node.style.maxWidth = "900px"; });
      await expect(input).toHaveAttribute("placeholder", fullHint);
      await expect(input).toHaveValue("Keep this draft");

      await page.goto(`/browser/fixture.html?case=composer-action&composerVariant=${variant}&opening`);
      await page.locator("main").evaluate(node => { node.style.maxWidth = "340px"; });
      await expect(input).toHaveAttribute("placeholder", "Opening a new topic");
    } finally {
      await context.close();
    }
  }
});
