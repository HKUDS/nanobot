import { expect, test, type Locator, type Page } from "@playwright/test";

async function imageFile(page: Page, name: string, background: string, width = 480, height = 320) {
  const data = await page.evaluate(({ fill, width, height }) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d")!;
    context.fillStyle = fill;
    context.fillRect(0, 0, width, height);
    context.fillStyle = "#7898a5";
    context.fillRect(48, 64, 260, 24);
    context.fillRect(48, 112, 380, 16);
    context.fillRect(48, 152, 320, 16);
    return canvas.toDataURL("image/png").split(",")[1];
  }, { fill: background, width, height });
  return { name, mimeType: "image/png", buffer: Buffer.from(data, "base64") };
}

async function expectAttachmentDetails(page: Page, chip: Locator, name: string, touch = false) {
  const info = chip.getByRole("button", { name, exact: true });
  const size = await info.getAttribute("aria-description");
  expect(size).toMatch(/^\d+(?:\.\d+)? (?:B|KiB|MiB)$/);
  if (touch) await info.tap();
  else {
    await info.hover();
    await expect(page.getByRole("tooltip")).toContainText(name);
    await expect(page.getByRole("tooltip")).toContainText(size!);
    await info.click();
  }
  const details = page.getByRole("dialog", { name, exact: true });
  await expect(details.getByText(name, { exact: true })).toBeVisible();
  await expect(details.getByText(size!, { exact: true })).toBeVisible();
  await expect(info).toHaveCSS("outline-style", "none");
  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
  await expect(info).toBeFocused();
  await page.mouse.move(0, 0);
}

async function verifyAttachmentChips(page: Page, { width, dark, variant, touch }: {
  width: number;
  dark: boolean;
  variant: "hero" | "thread";
  touch: boolean;
}) {
  await page.setViewportSize({ width, height: 800 });
  await page.goto(`/browser/fixture.html?case=composer-action&composerVariant=${variant}`);
  await page.locator("html").evaluate((node, enabled) => node.classList.toggle("dark", enabled), dark);
  const files = [
    await imageFile(page, "white.png", "#fff"),
    await imageFile(page, "dark.png", "#111"),
    await imageFile(page, "notes.png", "#dfebe4"),
    { name: "report.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\npreview fixture") },
  ];
  await page.locator('input[type="file"]').setInputFiles(files);
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  const chips = page.getByTestId("composer-chip");
  await expect(chips).toHaveCount(4);
  for (const name of ["white.png", "dark.png", "notes.png"]) {
    const image = page.getByRole("img", { name, exact: true });
    await expect(image).toBeVisible();
    expect(await image.evaluate(node => ({ width: (node as HTMLImageElement).naturalWidth, height: (node as HTMLImageElement).naturalHeight }))).toEqual({ width: 480, height: 320 });
    const chip = chips.filter({ has: image });
    const box = (await chip.boundingBox())!;
    expect(box.width).toBe(96);
    expect(box.height).toBe(96);
    expect(await chip.innerText()).toBe("");
    const remove = chip.getByRole("button", { name: "Remove attachment" });
    await expect(remove).toBeVisible();
    await expect(remove).toHaveAccessibleDescription(name);
    const target = (await remove.boundingBox())!;
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
    expect(target.x + target.width).toBeCloseTo(box.x + box.width - 1);
    expect(target.y).toBeCloseTo(box.y + 1);
    await expectAttachmentDetails(page, chip, name, touch);
  }
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  const notes = chips.getByRole("button", { name: "notes.png", exact: true });
  await expect(notes).toBeFocused();
  await expect(notes).toHaveCSS("outline-style", "solid");
  const document = chips.filter({ has: page.getByRole("button", { name: "report.pdf", exact: true }) });
  await expect(document).toContainText("report.pdf");
  await expect(document).toContainText("pdf");
  await expect(document).toContainText(`${files[3].buffer.byteLength} B`);
  await expect(document.getByRole("button", { name: "report.pdf", exact: true })).toHaveAccessibleDescription(`${files[3].buffer.byteLength} B`);
  const documentBox = (await document.boundingBox())!;
  expect(documentBox.width).toBe(176);
  expect(documentBox.height).toBe(56);
  await expectAttachmentDetails(page, document, "report.pdf", touch);
  expect(await page.evaluate(() => window.document.documentElement.scrollWidth)).toBe(width);
  await page.getByRole("textbox").fill("Compare these images with the report.");

  const whiteRemove = chips.filter({ has: page.getByRole("img", { name: "white.png", exact: true }) }).getByRole("button", { name: "Remove attachment", exact: true });
  if (touch) await whiteRemove.tap({ position: { x: 6, y: 22 } });
  else await whiteRemove.click();
  await expect(chips).toHaveCount(3);
  const darkRemove = chips.filter({ has: page.getByRole("img", { name: "dark.png", exact: true }) }).getByRole("button", { name: "Remove attachment", exact: true });
  await darkRemove.focus();
  await expect(darkRemove).toBeFocused();
  await page.keyboard.press("Delete");
  await expect(chips).toHaveCount(2);
  await chips.filter({ has: page.getByRole("img", { name: "notes.png", exact: true }) }).getByRole("button", { name: "Remove attachment", exact: true }).click();
  await document.getByRole("button", { name: "Remove attachment", exact: true }).click();
  await expect(page.getByRole("textbox")).toBeFocused();
  await expect(page.getByRole("textbox")).toHaveValue("Compare these images with the report.");
}

test("task dock, IME Enter, model setup feedback, voice error, edge presses, crossfades, contrast, and responsive placeholders", async ({ context }) => {
  test.setTimeout(120_000);

  // Task dock descenders + hover/focus stay on title or stop control (combined on one load)
  {
    const page = await context.newPage();
    try {
      await page.goto("/browser/fixture.html?case=composer-action&tasks");
      const liveLabel = page.getByTestId("subagent-dock-live").getByText("Running: 2");
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        expect(await liveLabel.evaluate(async node => {
          await document.fonts.ready;
          return node.scrollHeight - node.clientHeight;
        })).toBe(0);
      }
      await page.setViewportSize({ width: 1280, height: 844 });
      await page.getByTestId("subagent-task-dock-trigger").click();
      const row = page.getByTestId("subagent-task-tree").getByRole("listitem").last();
      await expect(row).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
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
    } finally {
      await page.close();
    }
  }

  // IME confirmation Enter commits to draft; next Enter sends
  {
    const page = await context.newPage();
    try {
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
    } finally {
      await page.close();
    }
  }

  // Missing model setup keeps draft & animates feedback across motion modes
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

  // Missing microphone toast on narrow viewport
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

  // Edge presses, action crossfades, theme ring/reduced motion, and contrast across variants & widths
  const measurements = [];
  for (const variant of ["hero", "thread"] as const) {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1280, height: 844 });
      await page.goto(`/browser/fixture.html?case=composer-action&composerVariant=${variant}`);
      const input = page.getByRole("textbox");
      const action = page.locator(".composer-primary-action");

      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await input.fill("");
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

        // Edge press keeps button bounds steady across Working and Stop requested
        await input.fill("An edge press");
        await expect(action).toHaveAccessibleName("Send message");
        for (const status of ["Working", "Stop requested"]) {
          const edgeBounds = (await action.boundingBox())!;
          await page.mouse.move(edgeBounds.x + edgeBounds.width - 0.5, edgeBounds.y + edgeBounds.height / 2);
          await page.mouse.down();
          await page.waitForTimeout(80);
          await page.mouse.up();
          await expect(page.getByLabel("Execution status")).toHaveText(status);
          expect(await action.boundingBox()).toEqual(edgeBounds);
        }
        await page.getByRole("button", { name: "Finish response" }).click();
        await expect(action).toHaveAccessibleName("Voice input");
      }

      // Theme & reduced motion checks (once on thread variant)
      if (variant === "thread") {
        await page.setViewportSize({ width: 1280, height: 844 });
        await input.fill("Run a task");
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        const stopAction = page.getByRole("button", { name: "Stop response", exact: true });
        const ring = stopAction.locator('[data-action-icon="stop"] svg:has(.loading-ring-arc)');
        const colors: string[] = [];
        for (const dark of [false, true]) {
          await page.evaluate((enabled) => document.documentElement.classList.toggle("dark", enabled), dark);
          await stopAction.evaluate((node) => Promise.all(node.getAnimations().map((a) => a.finished.catch(() => {}))));
          colors.push(await ring.evaluate((node) => getComputedStyle(node).color));
        }
        expect(colors[0]).not.toBe(colors[1]);
        for (const reducedMotion of ["reduce", "no-preference"] as const) {
          await page.emulateMedia({ reducedMotion });
          await expect.poll(() => ring.evaluate((node) => node.getAnimations({ subtree: true }).length))
            .toBe(reducedMotion === "reduce" ? 0 : 1);
        }
        // Typing must not move the spinning Stop glyph into the new Queue button, even for a frame.
        const spin = await ring.evaluateHandle(node => node.getAnimations({ subtree: true })[0]);
        await input.fill("Follow up");
        expect(await spin.evaluate(animation => animation.playState)).toBe("running");
        await input.fill("");
        expect(await spin.evaluate(animation => animation.playState)).toBe("running");
        await spin.dispose();
        await page.emulateMedia({ reducedMotion: "reduce" });
        await stopAction.hover();
        await page.mouse.down();
        expect(await stopAction.evaluate((node) => getComputedStyle(node).transform)).toBe("none");
        expect(await stopAction.locator(".composer-action-icons").evaluate((node) => getComputedStyle(node).transform)).toBe("none");
        await page.mouse.up();
        // Persistent Stop stays visible and clickable alongside Queue and Send-now while typing during an active turn
        await input.fill("Draft while running");
        await expect(page.getByRole("button", { name: "Stop response", exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "Queue for next turn", exact: true })).toBeEnabled();
        await expect(page.getByRole("button", { name: "Send into current turn", exact: true })).toBeEnabled();
        await page.getByRole("button", { name: "Stop response", exact: true }).click();
        await expect(page.getByLabel("Execution status")).toHaveText("Stop requested");
        await expect(input).toHaveValue("Draft while running");
        await page.getByRole("button", { name: "Finish response" }).click();
        await input.fill("Another draft");
        await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
        expect(await stopAction.count()).toBe(0);
        await page.emulateMedia({ reducedMotion: "no-preference" });
      }

      // Contrast across light and dark themes
      await page.setViewportSize({ width: 1280, height: 844 });
      for (const theme of ["light", "dark"]) {
        await page.locator("html").evaluate((element, dark) => element.classList.toggle("dark", dark), theme === "dark");
        for (const [state, value] of [["voice", ""], ["send", "A ready message"]]) {
          await input.fill(value);
          await expect(action).toBeEnabled();
          await expect(action).toHaveAccessibleName(state === "voice" ? "Voice input" : "Send message");
          await action.evaluate((node) => Promise.all(node.getAnimations().map((a) => a.finished.catch(() => {}))));
          const readContrast = () => action.evaluate((button) => {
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
          let contrast = await readContrast();
          await expect.poll(async () => {
            contrast = await readContrast();
            return contrast.surface >= 3 && contrast.glyph >= 4.5;
          }, { message: `${variant}/${theme}/${state} contrast` }).toBe(true);
          expect(contrast.surface, `${variant}/${theme}/${state} button boundary`).toBeGreaterThanOrEqual(3);
          expect(contrast.glyph, `${variant}/${theme}/${state} icon`).toBeGreaterThanOrEqual(4.5);
          measurements.push({ variant, theme, state, ...contrast });
        }
      }
      await page.locator("html").evaluate((element) => element.classList.remove("dark"));
    } finally {
      await page.close();
    }
  }
  await test.info().attach("action-contrast", { body: JSON.stringify(measurements, null, 2), contentType: "application/json" });

  // Responsive placeholder follows available input width (includes pixel-equality check on Ctrl+A empty selection)
  for (const variant of ["hero", "thread"]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1200, height: 900 });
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
      await page.close();
    }
  }
});

// Merged from composer-attachments.spec.ts (desktop scenarios)
test("drops follow the pointer and a thumbnail can reference the same upload twice", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=composer-action&composerVariant=thread&paths");
  const input = page.getByRole("textbox");
  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(new File(["abc"], "notes.txt", { type: "text/plain" }));
    return data;
  });
  const empty = (await input.boundingBox())!;
  await input.dispatchEvent("drop", { dataTransfer: transfer, clientX: empty.x + 60, clientY: empty.y + 20 });
  await expect(input).toHaveValue(/#1$/);
  await page.keyboard.insertText(" first");
  await expect(input).toHaveValue(/#1 first$/);
  await page.getByRole("button", { name: "Remove attachment" }).click();
  await input.fill("first\nsecond");
  const box = (await input.boundingBox())!;
  const bottom = { dataTransfer: transfer, clientX: box.x + 8, clientY: box.y + box.height - 14 };
  await input.dispatchEvent("dragenter", bottom);
  await input.dispatchEvent("dragover", bottom);
  const caret = page.getByTestId("attachment-drop-caret");
  await expect(caret).toBeVisible();
  const lower = (await caret.boundingBox())!;
  await input.dispatchEvent("dragover", { ...bottom, clientY: box.y + 16 });
  expect((await caret.boundingBox())!.y).toBeLessThan(lower.y);
  await input.dispatchEvent("drop", { ...bottom, clientY: box.y + 16 });
  await expect(caret).toHaveCount(0);
  await expect(input).toHaveValue(/#1first\nsecond$/);
  const chips = page.getByTestId("composer-chip");
  await chips.dragTo(input, { targetPosition: { x: 8, y: box.height - 14 } });
  await expect(input).toHaveValue(/#1first\n.*#1second$/);
  await expect(chips).toHaveCount(1);
  await input.press("Enter");
  await expect(page.getByRole("button", { name: "[File #1]", exact: true })).toHaveCount(2);
});

test("desktop attachments handle pasted duplicate names, thumbnails, extreme aspect targets, and corrupt image errors", async ({ context }) => {
  test.setTimeout(120_000);

  // Same-named pasted images before sending and in sent sentence
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.route("**/api/**", route => route.fulfill({ json: {} }));
      await page.route("**/api/media/*/chart.png", async route => {
        const color = route.request().url().includes("/keep/") ? "#47745d" : "#b06b46";
        await route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect width="160" height="100" fill="${color}"/></svg>` });
      });
      await page.goto("/browser/fixture.html?case=composer-action&composerVariant=thread&paths");
      const input = page.getByRole("textbox");
      await input.fill("Edit ; keep .");
      for (const [offset, path, value] of [
        [12, "./keep/chart.png", "Edit ; keep chart.png."],
        [5, "./edit/chart.png", "Edit chart.png; keep chart.png."],
      ] as const) {
        await input.evaluate((node: HTMLTextAreaElement, { offset, path }) => {
          node.setSelectionRange(offset, offset);
          const data = new DataTransfer();
          data.setData("text/plain", path);
          node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
        }, { offset, path });
        await expect(input).toHaveValue(value);
      }
      await page.reload();
      await expect(input).toHaveValue("Edit chart.png; keep chart.png.");
      await input.evaluate((node: HTMLTextAreaElement) => {
        node.focus();
        node.setSelectionRange(5, 14);
      });
      await page.keyboard.insertText("other.png");
      await input.press("Control+z");
      await expect(input).toHaveValue("Edit chart.png; keep chart.png.");
      await input.press("Control+Shift+z");
      await expect(input).toHaveValue("Edit other.png; keep chart.png.");
      await input.press("Control+z");
      const filenames = page.locator('form [aria-hidden="true"]').getByText("chart.png", { exact: true });
      await expect(filenames).toHaveCount(2);
      await input.press("ArrowLeft");
      const box = (await filenames.first().boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      const target = page.getByTestId("composer-chip").nth(1).getByRole("button", { name: "chart.png", exact: true });
      await expect(target).toBeFocused();
      await expect(page.getByRole("tooltip")).toContainText("chart.png");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      const sentRef = page.getByRole("button", { name: "[Image #2: chart.png]", exact: true });
      await sentRef.hover();
      await expect(page.getByRole("tooltip")).toHaveText("[Image #2: chart.png]");
      await expect(sentRef).not.toHaveAttribute("title");
      await sentRef.click();
      await expect(page.locator(":focus img")).toHaveAttribute("src", "/api/media/edit/chart.png");
      await page.getByRole("button", { name: "[Image #1: chart.png]", exact: true }).click();
      await expect(page.locator(":focus img")).toHaveAttribute("src", "/api/media/keep/chart.png");
    } finally {
      await page.close();
    }
  }

  // Desktop 1440px hero light and thread dark attachment chips
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.route("**/api/**", route => route.fulfill({ json: {} }));
      await verifyAttachmentChips(page, { width: 1440, dark: false, variant: "hero", touch: false });
      await verifyAttachmentChips(page, { width: 1440, dark: true, variant: "thread", touch: false });
      await page.locator("html").evaluate(node => node.classList.remove("dark"));

      // Corrupt image error card and removal
      await page.goto("/browser/fixture.html?case=composer-action");
      const input = page.getByRole("textbox");
      const draft = "Keep this draft while checking the attachment.";
      await input.fill(draft);
      const broken = Buffer.from("not a PNG image");
      await page.locator('input[type="file"]').setInputFiles({ name: "broken.png", mimeType: "image/png", buffer: broken });
      const chip = page.getByTestId("composer-chip");
      await expect(chip.getByRole("button", { name: "broken.png", exact: true })).toHaveText("png");
      await expect(chip.getByText("File doesn't look like a real image", { exact: true })).toBeVisible();
      await expectAttachmentDetails(page, chip, "broken.png", false);
      await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();
      await input.press("Enter");
      await expect(page.getByRole("status", { name: "Execution status", exact: true })).toHaveText("Idle");
      await expect(input).toHaveValue(draft);
      await expect(chip).toHaveCount(1);
      await chip.getByRole("button", { name: "Remove attachment", exact: true }).click();
      await expect(chip).toHaveCount(0);
      await expect(input).toBeFocused();
      await expect(input).toHaveValue(draft);
      await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
      await input.fill("");
      await expect(page.getByRole("button", { name: "Voice input", exact: true })).toBeEnabled();
    } finally {
      await page.close();
    }
  }

  // Tall and wide sent image hit targets
  for (const { name, width, height, previewWidth, previewHeight } of [
    { name: "tall.png", width: 360, height: 11520, previewWidth: 10, previewHeight: 320 },
    { name: "wide.png", width: 6000, height: 100, previewWidth: 360, previewHeight: 6 },
  ]) {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.route("**/api/**", route => route.fulfill({ json: {} }));
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto("/browser/fixture.html?case=composer-action&composerVariant=thread&paths");
      await page.getByRole("textbox").fill("Check this screenshot.");
      await page.locator('input[type="file"]').setInputFiles(await imageFile(page, name, "#7898a5", width, height));
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      const gallery = page.locator("[data-image-gallery]");
      await expect(gallery).toHaveCSS("width", `${previewWidth}px`);
      await expect(gallery).toHaveCSS("height", `${previewHeight}px`);
      const box = (await gallery.boundingBox())!;
      const clickOffset = (distance: number) => page.mouse.click(
        box.x + box.width / 2 - (width < height ? distance : 0),
        box.y + box.height / 2 - (width > height ? distance : 0),
      );
      await clickOffset(13);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await clickOffset(11);
      await expect(page.getByRole("dialog", { name })).toBeVisible();
    } finally {
      await page.close();
    }
  }
});

test.describe("touch composer and mobile attachments", () => {
  test.use({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });

  test("handles compact mobile French composer and touch attachment chips across narrow widths and themes", async ({ context }) => {
    {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width: 314, height: 844 });
        await page.emulateMedia({ reducedMotion: "reduce" });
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
        await page.close();
      }
    }

    {
      const page = await context.newPage();
      try {
        await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
        await page.route("**/api/**", route => route.fulfill({ json: {} }));
        await verifyAttachmentChips(page, { width: 360, dark: false, variant: "hero", touch: true });
        await verifyAttachmentChips(page, { width: 314, dark: true, variant: "thread", touch: true });
      } finally {
        await page.close();
      }
    }
  });
});
