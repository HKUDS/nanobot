import { expect, test, type Locator, type Page } from "@playwright/test";

test.use({ reducedMotion: "reduce" });

async function openAccessMenuWithKeyboard(page: Page, trigger: Locator) {
  await page.getByRole("textbox", { name: "Message input" }).click();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Attach files" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitemradio", { name: "Workspace only" })).toBeFocused();
  // Wait for Radix DismissableLayer to finish layer setup and attach its deferred pointerdown outside listener.
  await expect(page.getByRole("menu")).toHaveCSS("pointer-events", "auto");
  await page.evaluate(() => new Promise<void>(resolve => { setTimeout(() => resolve(), 0); }));
}

async function expectPointerDismissal(page: Page, trigger: Locator) {
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(trigger).not.toBeFocused();
  expect(await trigger.evaluate(element => element.matches(":focus-visible"))).toBe(false);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
}

test("permission hints, dropdown descriptions, focus modality, and composer surface stay stable across widths, variants, and themes", async ({ page }) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.route("**/api/commands", route => route.fulfill({ json: { commands: [] } }));

  // Load new-chat-skeleton once in light mode for dropdown descriptions, focus modality rules, and light composer surface
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/browser/fixture.html?case=new-chat-skeleton");
  await page.getByRole("main").waitFor();
  const trigger = page.locator(".thread-composer-access");
  await expect(trigger).toBeVisible();

  // Permission dropdown inline descriptions across widths
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await trigger.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByText("Read and edit only this directory; skills and memory stay read-only.")).toBeVisible();
    await expect(menu.getByText("Access any directory and run commands on this machine.")).toBeVisible();
    const box = (await menu.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  }

  // Workspace access focus & dismissal modality rules (merged from workspace-access-focus.spec.ts)
  await page.setViewportSize({ width: 1280, height: 900 });

  // 1. pointer selection does not refocus the trigger or reopen its tooltip
  await trigger.click();
  await page.getByRole("menuitemradio", { name: "Workspace only" }).click();
  await expect(trigger).toHaveAccessibleName("Workspace access mode: Workspace only");
  await expectPointerDismissal(page, trigger);

  // Reset to Full access for subsequent checks
  await trigger.click();
  await page.getByRole("menuitemradio", { name: "Full access" }).click();
  await expect(trigger).toHaveAccessibleName("Workspace access mode: Full access");
  await expectPointerDismissal(page, trigger);

  // 2. keyboard selection restores visible focus to the permission trigger
  await openAccessMenuWithKeyboard(page, trigger);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(trigger).toHaveAccessibleName("Workspace access mode: Workspace only");
  await expect(trigger).toBeFocused();
  expect(await trigger.evaluate(element => element.matches(":focus-visible"))).toBe(true);

  // Reset to Full access
  await trigger.click();
  await page.getByRole("menuitemradio", { name: "Full access" }).click();
  await expectPointerDismissal(page, trigger);

  // 3. Escape restores keyboard focus even after pointer entry
  await trigger.click();
  const menu = page.getByRole("menu");
  // Under reduced motion the menu can appear before Radix finishes focus and layer setup.
  await expect(menu).toBeFocused();
  await expect(menu).toHaveCSS("pointer-events", "auto");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(trigger).toHaveAccessibleName("Workspace access mode: Full access");
  await expect(trigger).toBeFocused();
  expect(await trigger.evaluate(element => element.matches(":focus-visible"))).toBe(true);

  // 4. pointer selection after keyboard entry does not restore keyboard focus
  await openAccessMenuWithKeyboard(page, trigger);
  await page.getByRole("menuitemradio", { name: "Workspace only" }).click();
  await expectPointerDismissal(page, trigger);

  // 5. pointer dismissal outside a keyboard-opened menu does not refocus the trigger
  await trigger.click();
  await page.getByRole("menuitemradio", { name: "Full access" }).click();
  await expectPointerDismissal(page, trigger);
  await openAccessMenuWithKeyboard(page, trigger);
  const empty = (await page.getByTestId("thread-empty-region").boundingBox())!;
  await page.mouse.click(empty.x + empty.width / 2, empty.y + empty.height / 2);
  await expectPointerDismissal(page, trigger);

  // Composer focus keeps surface and actions stable in light and dark themes (merged from composer-surface.spec.ts)
  for (const theme of ["light", "dark"] as const) {
    if (theme === "dark") {
      await page.evaluate(() => {
        localStorage.setItem("nanobot-webui.theme", "dark");
        document.documentElement.classList.add("dark");
      });
      await page.goto("/browser/fixture.html?case=new-chat-skeleton&dark");
      await page.getByRole("main").waitFor();
    }
    const surface = page.locator(".thread-composer-surface");
    await expect(surface).toBeVisible();
    const input = page.getByRole("textbox", { name: "Message input" });
    await input.blur();
    await page.getByTestId("thread-empty-region").click();
    const rest = await surface.evaluate(element => getComputedStyle(element).boxShadow);
    const bounds = await surface.boundingBox();
    const footer = await page.locator(".thread-composer-footer").boundingBox();
    await input.focus();
    await expect(input).toBeFocused();
    await expect.poll(() => surface.evaluate(element => getComputedStyle(element).boxShadow)).toBe(rest);
    expect(await surface.boundingBox()).toEqual(bounds);
    expect(await page.locator(".thread-composer-footer").boundingBox()).toEqual(footer);
    await input.fill("Keep the work in focus.");
    await expect(input).toHaveValue("Keep the work in focus.");
  }

  // Permission tooltip hover checks (uses context clock, run last)
  await page.evaluate(() => {
    localStorage.removeItem("nanobot-webui.theme");
    document.documentElement.classList.remove("dark");
  });
  await page.clock.install();

  const variants = [
    ["hero", "new-chat-skeleton"],
    ["thread", "mobile-chat-layout&project"],
    ["locked-thread", "mobile-chat-layout&no-context"],
  ] as const;

  for (const [, fixtureQuery] of variants) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/browser/fixture.html?case=${fixtureQuery}`);
    const input = page.getByRole("textbox", { name: "Message input" });
    const access = page.locator(".thread-composer-access");
    const hint = page.locator("[data-radix-popper-content-wrapper] > [data-state]");

    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      for (const permission of ["Full access", "Workspace only"] as const) {
        const currentLabel = await access.getAttribute("aria-label");
        if (!currentLabel?.includes(permission)) {
          await access.click();
          await page.getByRole("menuitemradio", { name: permission }).click();
          await expect(page.getByRole("menu")).toHaveCount(0);
        }
        for (const draft of ["Keep this draft visible.", "Keep this draft visible.\n".repeat(6)]) {
          await input.fill(draft);
          await access.hover();
          await page.clock.fastForward(1000);
          await expect(hint).toBeVisible();
          await expect(hint).toHaveCSS("opacity", "1");
          const bounds = (await hint.boundingBox())!;
          const editor = (await input.boundingBox())!;
          const triggerBounds = (await access.boundingBox())!;
          expect(bounds.y >= editor.y + editor.height || bounds.y + bounds.height <= editor.y).toBe(true);
          expect(bounds.x).toBeGreaterThanOrEqual(0);
          expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
          expect(bounds.y).toBeGreaterThanOrEqual(0);
          expect(bounds.y + bounds.height).toBeLessThanOrEqual(900);
          if (await hint.getAttribute("data-side") === "top") {
            const composer = (await page.locator(".thread-composer-form").boundingBox())!;
            expect(bounds.y + bounds.height).toBeLessThanOrEqual(composer.y - 7);
          }
          if (triggerBounds.y + triggerBounds.height + bounds.height + 16 <= 900) {
            expect(bounds.y).toBeGreaterThanOrEqual(triggerBounds.y + triggerBounds.height + 7);
          }
          await page.keyboard.press("Escape");
          await page.mouse.move(0, 0);
        }
      }
    }
  }

  // Already on mobile-chat-layout&no-context: growing draft keeps top-side tooltip clear of the composer form
  await page.setViewportSize({ width: 1280, height: 600 });
  const growingInput = page.getByRole("textbox", { name: "Message input" });
  const growingHint = page.locator("[data-radix-popper-content-wrapper] > [data-state]");
  await growingInput.fill("Keep this draft visible.");
  await page.locator(".thread-composer-access").hover();
  await page.clock.fastForward(1000);
  await expect(growingHint).toBeVisible();
  await expect(growingHint).toHaveAttribute("data-side", "top");
  await page.keyboard.insertText("\nKeep this draft visible.".repeat(12));
  await expect(growingInput).toHaveValue("Keep this draft visible." + "\nKeep this draft visible.".repeat(12));
  await expect.poll(async () => {
    const bounds = (await growingHint.boundingBox())!;
    const composer = (await page.locator(".thread-composer-form").boundingBox())!;
    return composer.y - bounds.y - bounds.height;
  }).toBeGreaterThanOrEqual(7);
  const growingBounds = (await growingHint.boundingBox())!;
  expect(growingBounds.y).toBeGreaterThanOrEqual(0);
});
