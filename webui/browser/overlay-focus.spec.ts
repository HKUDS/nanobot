import { expect, test, type Page } from "@playwright/test";

async function armFocusCleanup(page: Page) {
  await page.locator('[role="dialog"], [role="menu"], [role="listbox"]').first().evaluate(node => {
    document.documentElement.removeAttribute("data-overlay-focus-settled");
    node.addEventListener("focusScope.autoFocusOnUnmount", () => {
      queueMicrotask(() => document.documentElement.setAttribute("data-overlay-focus-settled", "true"));
    }, { once: true });
  });
}

async function settleClose(page: Page, action: () => Promise<unknown>) {
  await armFocusCleanup(page);
  await action();
  await expect(page.locator("html")).toHaveAttribute("data-overlay-focus-settled", "true");
}

test("model picker, composer overlays, shared overlays, feature dialog, and prompt/workspace overlays restore expected focus", async ({ context }) => {
  test.setTimeout(120_000);

  // Page 1: reuse a single mounted fixture across all focus restoration scenarios
  const page = await context.newPage();
  try {
    await page.goto("/browser/overlay-focus.html");
    const composer = page.getByRole("textbox", { name: "Composer draft" });
    await expect(composer).toBeVisible();

    // Pointer dismissal outside model picker focuses the clicked target
    await composer.click();
    await page.getByRole("button", { name: "First model", exact: true }).click();
    await settleClose(page, () => page.getByRole("textbox", { name: "Outside field" }).click());
    await expect(page.getByRole("textbox", { name: "Outside field" })).toBeFocused();

    // Keyboard open and Escape on model picker restores visible keyboard focus to trigger
    await composer.click();
    await page.keyboard.press("Tab");
    const modelTrigger = page.getByRole("button", { name: "First model", exact: true });
    await expect(modelTrigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("option", { name: "First model" })).toBeFocused();
    await page.getByRole("dialog").evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
    await settleClose(page, () => page.keyboard.press("Escape"));
    await expect(modelTrigger).toBeFocused();
    expect(await modelTrigger.evaluate((node) => node.matches(":focus-visible"))).toBe(true);

    // Clicking outside during exit animation keeps focus on the outside field after animation finishes
    await composer.click();
    await modelTrigger.click();
    const exitDialog = page.getByRole("dialog");
    await exitDialog.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)); });
    await armFocusCleanup(page);
    await exitDialog.evaluate(node => {
      node.addEventListener("animationstart", () => {
        for (const animation of node.getAnimations()) animation.pause();
      }, { once: true });
    });
    await page.keyboard.press("Escape");
    await expect(exitDialog).toHaveAttribute("data-state", "closed");
    await expect.poll(() => exitDialog.evaluate(node => node.getAnimations().some(animation => animation.playState === "paused"))).toBe(true);
    const outsideField = page.getByRole("textbox", { name: "Outside field" });
    await outsideField.click();
    await exitDialog.evaluate(node => { for (const animation of node.getAnimations()) animation.finish(); });
    await expect(page.locator("html")).toHaveAttribute("data-overlay-focus-settled", "true");
    await expect(outsideField).toBeFocused();

    // Composer popovers: pointer click -> Escape restores composer without focus ring; keyboard -> Escape restores trigger; outside click focuses outside
    for (const name of ["First model", "Automations for this chat", "This reply switched to a fallback model, answered by Fallback model."]) {
      const trigger = page.getByRole("button", { name, exact: true });
      await composer.click();
      await trigger.click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.getByRole("dialog").evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
      await settleClose(page, () => page.keyboard.press("Escape"));
      await expect(composer).toBeFocused();
      expect(await trigger.evaluate((node) => node.matches(":focus-visible"))).toBe(false);

      if (name !== "First model") {
        await composer.click();
        for (let count = 0; count < 4 && !await trigger.evaluate((node) => node === document.activeElement); count++) await page.keyboard.press("Tab");
        await expect(trigger).toBeFocused();
        await page.keyboard.press("Space");
        await expect(page.getByRole("dialog")).toBeVisible();
        await page.getByRole("dialog").evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
        await settleClose(page, () => page.keyboard.press("Escape"));
        await expect(trigger).toBeFocused();
        expect(await trigger.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
        expect(await trigger.evaluate((node) => getComputedStyle(node).boxShadow)).not.toBe("none");

        await trigger.click();
        const outside = page.getByRole("button", { name: "Outside button", exact: true });
        await settleClose(page, () => outside.click());
        await expect(outside).toBeFocused();
      }
    }

    // Shared dialog, dropdown menu, and select keyboard Escape restoration
    for (const name of ["Open dialog", "Open menu", "Example select"]) {
      const trigger = page.getByRole(name === "Example select" ? "combobox" : "button", { name, exact: true, includeHidden: true });
      await trigger.focus();
      await page.keyboard.press("Enter");
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await page.locator('[role="dialog"], [role="menu"], [role="listbox"]').evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
      await settleClose(page, () => page.keyboard.press("Escape"));
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await expect(trigger).toBeFocused();
      expect(await trigger.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
    }

    // Prompt navigator via Ctrl+F
    await composer.click();
    await page.keyboard.press("Control+f");
    await expect(page.getByRole("combobox", { name: "Search messages" })).toBeFocused();
    await page.getByRole("dialog").evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
    await settleClose(page, () => page.keyboard.press("Escape"));
    await expect(composer).toBeFocused();

    // Prompt navigator via keyboard Tab + Space, input alignment & Clear search button
    const navTrigger = page.getByRole("button", { name: "Message navigation", exact: true });
    await composer.click();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(navTrigger).toBeFocused();
    await page.keyboard.press("Space");
    const navDialog = page.getByRole("dialog");
    const navInput = navDialog.getByRole("combobox", { name: "Search messages" });
    await expect(navInput).toBeFocused();
    await expect(navInput).toHaveAttribute("placeholder", "Search messages");
    await navInput.fill("budget");
    const row = navDialog.locator(".session-search-input");
    await expect(row).toHaveText("");
    await navDialog.evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
    const [field, icon] = await Promise.all([navInput.boundingBox(), row.locator("svg").first().boundingBox()]);
    expect(Math.abs((field!.y + field!.height / 2) - (icon!.y + icon!.height / 2))).toBeLessThan(1);
    await expect(row.getByRole("button", { name: "Clear search" })).toBeVisible();
    await expect(navDialog.getByRole("button", { name: "Close", exact: true })).toHaveCount(0);
    await navInput.press("Tab");
    await expect(navDialog.getByRole("button", { name: "Clear search", exact: true })).toHaveCount(1);
    await expect(row.getByRole("button", { name: "Clear search" })).toBeFocused();
    await settleClose(page, () => page.keyboard.press("Escape"));
    await expect(navTrigger).toBeFocused();

    // Workspace picker Escape returns focus to composer
    await composer.click();
    await page.getByRole("button", { name: "Switch directory", exact: true }).click();
    await expect(page.getByRole("option", { name: "/workspace/project", exact: true })).toBeVisible();
    await page.getByRole("dialog").evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
    await settleClose(page, () => page.keyboard.press("Escape"));
    await expect(composer).toBeFocused();

    // Selecting Second model restores composer focus
    await modelTrigger.click();
    await settleClose(page, () => page.getByRole("option", { name: "Second model" }).click());
    await expect(composer).toBeFocused();

    // Manage presets opens and focuses Manage models fixture dialog
    await page.getByRole("button", { name: "Second model", exact: true }).click();
    await settleClose(page, () => page.getByRole("button", { name: "Manage presets" }).click());
    const manageDialog = page.getByRole("dialog", { name: "Manage models fixture" });
    await expect(manageDialog).toBeVisible();
    await expect(manageDialog).toBeFocused();
    await manageDialog.evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
    await page.keyboard.press("Escape");
    await expect(manageDialog).toBeHidden();

    // Example feature pointer open & Escape
    const featureTrigger = page.getByRole("button", { name: "Example feature", exact: true });
    await featureTrigger.click();
    const featureDialog = page.getByRole("dialog", { name: "Example feature", exact: true });
    await expect(featureDialog).toBeFocused();
    const heading = featureDialog.getByRole("heading", { name: "Example feature" });
    expect(await heading.evaluate(node => node.clientHeight)).toBeGreaterThan(1);
    await featureDialog.evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
    await settleClose(page, () => page.keyboard.press("Escape"));
    await expect(featureTrigger).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-focus-modality", "keyboard");
    expect(await featureTrigger.evaluate((node) => node.matches(":focus-visible"))).toBe(true);

    // Example feature switch disable transfers visible keyboard focus to Configure button (mutates featureSaving=true, run last)
    const toggle = page.getByRole("switch", { name: "Example feature", includeHidden: true });
    await toggle.focus();
    await page.keyboard.press("Space");
    await expect(featureDialog).toBeFocused();
    await expect(toggle).toBeChecked();
    await featureDialog.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)); });
    await settleClose(page, () => page.keyboard.press("Escape"));
    await expect(featureDialog).toBeHidden();
    await expect(toggle).toBeDisabled();
    const configure = page.getByRole("button", { name: "Configure", exact: true });
    await expect(configure).toBeFocused();
    expect(await configure.evaluate(node => node.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press("Tab");
    await expect(outsideField).toBeFocused();
  } finally {
    await page.close();
  }

  // Page 2: flipped model picker entry transform when pinned to top of mobile viewport
  const mobilePage = await context.newPage();
  try {
    await mobilePage.setViewportSize({ width: 390, height: 720 });
    await mobilePage.goto("/browser/overlay-focus.html");
    await expect(mobilePage.getByRole("textbox", { name: "Composer draft" })).toBeVisible();
    const trigger = mobilePage.getByRole("button", { name: "First model", exact: true });
    await trigger.evaluate(node => Object.assign(node.style, { position: "fixed", top: "4px" }));
    await mobilePage.evaluate(() => {
      document.addEventListener("animationstart", event => {
        const node = event.target;
        if (!(node instanceof HTMLElement) || node.getAttribute("role") !== "dialog") return;
        const entry = node.getAnimations().find(animation => animation instanceof CSSAnimation);
        if (!entry) return;
        entry.pause();
        entry.currentTime = 0;
      });
    });
    await trigger.click();
    const picker = mobilePage.getByRole("dialog");
    await expect(picker).toHaveAttribute("data-side", "bottom");
    await expect.poll(() => picker.evaluate(node => {
      const transform = getComputedStyle(node).transform;
      return transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42;
    })).toBeLessThan(0);
  } finally {
    await mobilePage.close();
  }
});
