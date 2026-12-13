import { expect, test, type Browser, type Page } from "@playwright/test";

async function withOverlayFocusPage(browser: Browser, baseURL: string | undefined, fn: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  try {
    await page.goto("/browser/overlay-focus.html");
    await expect(page.getByRole("textbox", { name: "Composer draft" })).toBeVisible();
    await fn(page);
  } finally {
    await context.close();
  }
}

async function armFocusCleanup(page: Page) {
  // The outer overlay owns the focus scope; pickers can contain nested listboxes.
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

test("model picker handles outside click, selection, Escape, flipped entry, management handoff, and exit interruption", async ({ browser, baseURL }) => {
  await withOverlayFocusPage(browser, baseURL, async (page) => {
    await page.getByRole("textbox", { name: "Composer draft" }).click();
    await page.getByRole("button", { name: "First model", exact: true }).click();
    await settleClose(page, () => page.getByRole("textbox", { name: "Outside field" }).click());
    await expect(page.getByRole("textbox", { name: "Outside field" })).toBeFocused();
  });

  await withOverlayFocusPage(browser, baseURL, async (page) => {
    await page.getByRole("button", { name: "First model", exact: true }).click();
    await settleClose(page, () => page.getByRole("option", { name: "Second model" }).click());
    await expect(page.getByRole("textbox", { name: "Composer draft" })).toBeFocused();
  });

  await withOverlayFocusPage(browser, baseURL, async (page) => {
    await page.getByRole("textbox", { name: "Composer draft" }).click();
    await page.keyboard.press("Tab");
    const trigger = page.getByRole("button", { name: "First model", exact: true });
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("option", { name: "First model" })).toBeFocused();
    await page.getByRole("dialog").evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
    await settleClose(page, () => page.keyboard.press("Escape"));
    await expect(trigger).toBeFocused();
    expect(await trigger.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
  });

  await withOverlayFocusPage(browser, baseURL, async (page) => {
    await page.setViewportSize({ width: 390, height: 720 });
    const trigger = page.getByRole("button", { name: "First model", exact: true });
    // Leave no room above the trigger so the preferred top placement must flip.
    await trigger.evaluate(node => Object.assign(node.style, { position: "fixed", top: "4px" }));
    await page.evaluate(() => {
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
    const picker = page.getByRole("dialog");
    await expect(picker).toHaveAttribute("data-side", "bottom");
    await expect.poll(() => picker.evaluate(node => {
      const transform = getComputedStyle(node).transform;
      return transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42;
    })).toBeLessThan(0);
  });

  await withOverlayFocusPage(browser, baseURL, async (page) => {
    await page.getByRole("button", { name: "First model", exact: true }).click();
    await settleClose(page, () => page.getByRole("button", { name: "Manage presets" }).click());
    await expect(page.getByRole("dialog", { name: "Manage models fixture" })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Manage models fixture" })).toBeFocused();
  });

  await withOverlayFocusPage(browser, baseURL, async (page) => {
    await page.getByRole("textbox", { name: "Composer draft" }).click();
    await page.getByRole("button", { name: "First model", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)); });
    await armFocusCleanup(page);
    await dialog.evaluate(node => {
      node.addEventListener("animationstart", () => {
        for (const animation of node.getAnimations()) animation.pause();
      }, { once: true });
    });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveAttribute("data-state", "closed");
    await expect.poll(() => dialog.evaluate(node => node.getAnimations().some(animation => animation.playState === "paused"))).toBe(true);
    const outside = page.getByRole("textbox", { name: "Outside field" });
    await outside.click();
    await dialog.evaluate(node => { for (const animation of node.getAnimations()) animation.finish(); });
    await expect(page.locator("html")).toHaveAttribute("data-overlay-focus-settled", "true");
    await expect(outside).toBeFocused();
  });
});

test("pointer-open Escape, Space-open Escape, and outside click preserve focus across composer overlays", async ({ browser, baseURL }) => {
  for (const name of ["First model", "Automations for this chat", "This reply switched to a fallback model, answered by Fallback model."]) {
    await withOverlayFocusPage(browser, baseURL, async (page) => {
      const composer = page.getByRole("textbox", { name: "Composer draft" });
      const trigger = page.getByRole("button", { name, exact: true });
      await composer.click();
      await trigger.click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.getByRole("dialog").evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
      await settleClose(page, () => page.keyboard.press("Escape"));
      await expect(composer).toBeFocused();
      expect(await trigger.evaluate((node) => node.matches(":focus-visible"))).toBe(false);
    });

    if (name !== "First model") {
      await withOverlayFocusPage(browser, baseURL, async (page) => {
        const trigger = page.getByRole("button", { name, exact: true });
        await page.getByRole("textbox", { name: "Composer draft" }).click();
        for (let count = 0; count < 4 && !await trigger.evaluate((node) => node === document.activeElement); count++) await page.keyboard.press("Tab");
        await expect(trigger).toBeFocused();
        await page.keyboard.press("Space");
        await expect(page.getByRole("dialog")).toBeVisible();
        await page.getByRole("dialog").evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
        await settleClose(page, () => page.keyboard.press("Escape"));
        await expect(trigger).toBeFocused();
        expect(await trigger.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
        expect(await trigger.evaluate((node) => getComputedStyle(node).boxShadow)).not.toBe("none");
      });

      await withOverlayFocusPage(browser, baseURL, async (page) => {
        await page.getByRole("button", { name, exact: true }).click();
        const outside = page.getByRole("button", { name: "Outside button", exact: true });
        await settleClose(page, () => outside.click());
        await expect(outside).toBeFocused();
      });
    }
  }
});

test("shared overlay keyboard Escape preserves trigger focus across dialog, menu, and select", async ({ browser, baseURL }) => {
  for (const name of ["Open dialog", "Open menu", "Example select"]) {
    await withOverlayFocusPage(browser, baseURL, async (page) => {
      const trigger = page.getByRole(name === "Example select" ? "combobox" : "button", { name, exact: true, includeHidden: true });
      await trigger.focus();
      await page.keyboard.press("Enter");
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await page.locator('[role="dialog"], [role="menu"], [role="listbox"]').evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
      await settleClose(page, () => page.keyboard.press("Escape"));
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await expect(trigger).toBeFocused();
      expect(await trigger.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
    });
  }
});

test("feature dialog returns to title trigger or fallback Configure trigger when save-on-close disables switch", async ({ browser, baseURL }) => {
  await withOverlayFocusPage(browser, baseURL, async (page) => {
    const trigger = page.getByRole("button", { name: "Example feature", exact: true });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Example feature", exact: true });
    await expect(dialog).toBeFocused();
    await dialog.evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
    await settleClose(page, () => page.keyboard.press("Escape"));
    await expect(trigger).toBeFocused();
  });

  await withOverlayFocusPage(browser, baseURL, async (page) => {
    const toggle = page.getByRole("switch", { name: "Example feature", includeHidden: true });
    await toggle.focus();
    await page.keyboard.press("Space");
    const dialog = page.getByRole("dialog", { name: "Example feature", exact: true });
    await expect(dialog).toBeFocused();
    await expect(toggle).toBeChecked();
    await dialog.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)); });
    await settleClose(page, () => page.keyboard.press("Escape"));
    await expect(dialog).toBeHidden();
    await expect(toggle).toBeDisabled();
    const configure = page.getByRole("button", { name: "Configure", exact: true });
    await expect(configure).toBeFocused();
    expect(await configure.evaluate(node => node.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press("Tab");
    await expect(page.getByRole("textbox", { name: "Outside field" })).toBeFocused();
  });
});

test("prompt search shortcut, prompt search button, and workspace picker restore expected focus on Escape", async ({ browser, baseURL }) => {
  await withOverlayFocusPage(browser, baseURL, async (page) => {
    const composer = page.getByRole("textbox", { name: "Composer draft" });
    await composer.click();
    await page.keyboard.press("Control+f");
    await expect(page.getByRole("textbox", { name: "Search messages" })).toBeFocused();
    await page.getByRole("dialog").evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
    await settleClose(page, () => page.keyboard.press("Escape"));
    await expect(composer).toBeFocused();
  });

  await withOverlayFocusPage(browser, baseURL, async (page) => {
    const trigger = page.getByRole("button", { name: "Message navigation", exact: true });
    await page.getByRole("textbox", { name: "Composer draft" }).click();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Space");
    const dialog = page.getByRole("dialog");
    const input = dialog.getByRole("textbox", { name: "Search messages" });
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("placeholder", "Search messages");
    await input.fill("budget");
    const row = dialog.locator(".session-search-input");
    await expect(row).toHaveText("");
    // Measure both centers in one frame while the dialog is animating in.
    const centerOffset = await row.evaluate(node => {
      const field = node.querySelector("input")!.getBoundingClientRect();
      const icon = node.querySelector("svg")!.getBoundingClientRect();
      return Math.abs((field.y + field.height / 2) - (icon.y + icon.height / 2));
    });
    expect(centerOffset).toBeLessThan(1);
    await expect(row.getByRole("button", { name: "Clear search" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Close", exact: true })).toHaveCount(0);
    await input.press("Tab");
    await expect(dialog.getByRole("button", { name: "Clear search", exact: true })).toHaveCount(1);
    await expect(row.getByRole("button", { name: "Clear search" })).toBeFocused();
    await dialog.evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
    await settleClose(page, () => page.keyboard.press("Escape"));
    await expect(trigger).toBeFocused();
  });

  await withOverlayFocusPage(browser, baseURL, async (page) => {
    const composer = page.getByRole("textbox", { name: "Composer draft" });
    await composer.click();
    await page.getByRole("button", { name: "Switch directory", exact: true }).click();
    await expect(page.getByRole("option", { name: "/workspace/project", exact: true })).toBeVisible();
    await page.getByRole("dialog").evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
    await settleClose(page, () => page.keyboard.press("Escape"));
    await expect(composer).toBeFocused();
  });
});
