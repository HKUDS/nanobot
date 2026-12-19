import { expect, test, type Locator, type Page } from "@playwright/test";

async function openPicker(page: Page, query = "") {
  await page.goto(`/browser/fixture.html?case=model-options${query}`);
  const badge = (name = "Default") => page.getByRole("button", { name, exact: true });
  // Wait for the empty thread to move the composer into its welcome layout.
  await page.getByTestId("thread-welcome-layout").waitFor();
  const pill = badge().locator(".composer-model-pill");
  await expect(pill).toHaveCSS("background-image", "none");
  await expect(pill).toHaveCSS("box-shadow", "none");
  const restingFill = await pill.evaluate((el) => getComputedStyle(el).backgroundColor);
  await badge().click();
  if (page.viewportSize()?.width === 1280) {
    await page.mouse.move(0, 0);
    await expect(pill).not.toHaveCSS("background-color", restingFill);
  }
  const dialog = page.getByRole("dialog", { name: "Switch model", exact: true });
  const list = dialog.getByRole("listbox");
  const preset = (name: string) => list.getByRole("option", { name, exact: true });
  const selected = list.getByRole("option", { selected: true });
  const summary = selected.locator(".thinking-summary");
  const footer = dialog.locator(".model-options-row");
  const fast = footer.getByRole("button", { name: "Fast", exact: true });
  const menu = dialog.getByRole("menu", { name: "Thinking mode", exact: true });
  const labels: Record<string, string> = { Light: "Low (Light)", Balanced: "Med (Balanced)", Deep: "High (Deep)" };
  const mode = (name: string) => menu.getByRole("menuitemradio", { name: labels[name] ?? name, exact: true });
  const checked = menu.getByRole("menuitemradio", { checked: true });
  const title = dialog.locator(".thinking-title");
  await expect(selected).toHaveAttribute("aria-label", "default");

  async function expectCurrent(name: string) {
    await expect(checked).toHaveAccessibleName(labels[name] ?? name);
    await expect(checked).toBeFocused();
  }
  async function expectPreview(name: string, current: string) {
    await expect(title).toHaveText(name);
    await expect(mode(name)).toHaveAttribute("aria-checked", "false");
    await expect(checked).toHaveAccessibleName(labels[current] ?? current);
  }
  async function expectList(name: string) {
    await expect(menu).toBeHidden();
    await expect(selected).toBeFocused();
    await expect(summary).toHaveText(name);
  }
  async function send(expected: string) {
    await selected.focus();
    await page.mouse.move(0, 0);
    await expect(page.getByRole("tooltip")).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.getByLabel("Message input").fill("Send with these options");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(page.getByLabel("Sent model options")).toHaveText(expected);
  }
  return { badge, dialog, list, preset, selected, summary, footer, fast, mode, title, expectCurrent, expectPreview, expectList, send };
}

async function expectCenteredModelPill(button: Locator) {
  const pill = button.locator(".composer-model-pill");
  const { start, top, end, logoY, labelY, logoBg, logoSurface, alignedWithPrimary } = await pill.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const logoNode = element.querySelector<HTMLElement>('[data-testid^="composer-model-logo"]')!;
    const logo = logoNode.getBoundingClientRect();
    const label = element.querySelector(".thread-composer-model-label")!.getBoundingClientRect();
    const centerY = box.y + box.height / 2;
    const footerActions = element.closest(".thread-composer-footer-actions");
    const primaryAction = footerActions?.querySelector<HTMLElement>(".composer-primary-action");
    const pillStyle = getComputedStyle(element);
    const pillInset = pillStyle.backgroundClip === "padding-box" ? parseFloat(pillStyle.borderTopWidth) || 0 : 0;
    let primaryDiff: { bgClip: string; topDiff: number; bottomDiff: number } | null = null;
    if (primaryAction) {
      const actionBox = primaryAction.getBoundingClientRect();
      const actionStyle = getComputedStyle(primaryAction);
      const actionInset = actionStyle.backgroundClip === "padding-box" ? parseFloat(actionStyle.borderTopWidth) || 0 : 0;
      primaryDiff = {
        bgClip: pillStyle.backgroundClip,
        topDiff: Math.abs((box.top + pillInset) - (actionBox.top + actionInset)),
        bottomDiff: Math.abs((box.bottom - pillInset) - (actionBox.bottom - actionInset)),
      };
    }
    return {
      start: logo.left - (box.left + pillInset),
      top: logo.top - (box.top + pillInset),
      end: (box.right - pillInset) - label.right,
      logoY: logo.y + logo.height / 2 - centerY,
      labelY: label.y + label.height / 2 - centerY,
      logoBg: getComputedStyle(logoNode).backgroundColor,
      logoSurface: logoNode.dataset.logoSurface,
      alignedWithPrimary: primaryDiff,
    };
  });
  // Keep the leading logo concentric with the pill's left semicircle and give
  // the shorter text cap slightly more breathing room on the trailing end.
  expect(Math.abs(start - top)).toBeLessThan(0.5);
  expect(end - start).toBeCloseTo(4, 0);
  expect(Math.abs(logoY)).toBeLessThan(0.5);
  expect(Math.abs(labelY)).toBeLessThan(1);
  if (logoSurface === "monochrome" || logoSurface === "mark") {
    expect(logoBg).toBe("rgba(0, 0, 0, 0)");
  }
  if (alignedWithPrimary) {
    expect(alignedWithPrimary.bgClip).toBe("padding-box");
    expect(alignedWithPrimary.topDiff).toBeLessThan(0.5);
    expect(alignedWithPrimary.bottomDiff).toBeLessThan(0.5);
  }
}

async function settle(dialog: Locator) {
  await dialog.evaluate((node) => Promise.all(node.getAnimations({ subtree: true }).map((animation) => animation.finished)));
}

async function levelPoint(level: Locator) {
  await expect(level).toContainClass("thinking-level");
  const { x, y, width } = (await level.boundingBox())!;
  return { x: x + width / 2, y: y + 16 };
}

for (const width of [390, 1280]) {
  test(`thinking and Fast apply on send, survive reload and reset on preset switch at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const picker = await openPicker(page);
    const { badge, dialog, list, selected, summary, footer, fast, mode } = picker;
    await expectCenteredModelPill(badge());
    await expect(list).toHaveCSS("mask-image", "none");
    await expect(selected).toHaveAttribute("aria-haspopup", "menu");
    await expect(summary).toHaveText("Balanced");
    await expect(fast).toHaveAttribute("aria-pressed", "false");
    await selected.click();
    await picker.expectCurrent("Balanced");
    await expect(list).toBeHidden();
    await expect(footer).toBeHidden();
    await expect(dialog.getByRole("button", { name: "Manage presets" })).toBeHidden();
    for (const name of ["Off", "Light", "Balanced", "Deep", "Extra deep"]) await expect(mode(name)).toBeVisible();
    await mode("Deep").click();
    await picker.expectList("Deep");
    await fast.click();
    await expect(fast).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByLabel("Sent model options")).toHaveText("No model options sent");
    await page.mouse.move(0, 0);
    await settle(dialog);
    if (width === 390) {
      expect((await selected.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect((await fast.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`model-options-${width}.png`) });
    await picker.send("Reasoning: high; Codex Fast: on");
    await expectCenteredModelPill(badge());
    await page.reload();
    await badge().click();
    await expect(summary).toHaveText("Deep");
    await expect(fast).toHaveAttribute("aria-pressed", "true");
    await picker.preset("Review").click();
    await badge("Review").click();
    await expect(selected).toHaveAttribute("aria-label", "Review");
    await expect(summary).toHaveText("Balanced");
    await expect(fast).toHaveAttribute("aria-pressed", "false");
    if (width === 1280) {
      await fast.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(fast).toBeFocused();
      await expect(page.getByRole("tooltip")).toContainText("Faster responses, increased usage.");
    }
  });
}

test("keyboard preview cancels back to the selected preset before Escape closes the dialog", async ({ page }) => {
  const picker = await openPicker(page);
  await expect(picker.selected).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await picker.expectCurrent("Balanced");
  await picker.mode("Extra deep").hover();
  await picker.dialog.locator(".thinking-help").hover();
  await expect(picker.title).toHaveText("Balanced");
  await page.keyboard.press("ArrowRight");
  await page.mouse.move(0, 0);
  await expect(picker.mode("Deep")).toBeFocused();
  await picker.expectPreview("Deep", "Balanced");
  await page.keyboard.press("Shift+Tab");
  await expect(picker.dialog.getByRole("button", { name: "Back" })).toBeFocused();
  await expect(picker.title).toHaveText("Balanced");
  await page.keyboard.press("Tab");
  await picker.expectCurrent("Balanced");
  await page.keyboard.press("ArrowLeft");
  await picker.expectPreview("Light", "Balanced");
  await page.keyboard.press("Escape");
  await picker.expectList("Balanced");
  await page.keyboard.press("Escape");
  await expect(picker.dialog).toBeHidden();
});

test("long presets fade on the badge and open with the mode in view on short screens", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 720 });
  const { badge, preset, summary, dialog } = await openPicker(page, "&many-presets&ultrafast");
  const long = "Multilingual document analysis with a large context window";
  const expectLabel = async (name: string, clipped: boolean) => {
    const label = badge(name).locator(".thread-composer-model-label");
    await expect(label).toHaveText(name);
    await expect.poll(() => label.evaluate((node) => ({
      clipped: node.scrollWidth > node.clientWidth + 1,
      faded: getComputedStyle(node).maskImage.includes("linear-gradient"),
    }))).toEqual({ clipped, faded: clipped });
  };
  await expectLabel("Default", false);
  await preset(long).click();
  await expectLabel(long, true);
  await page.setViewportSize({ width: 320, height: 350 });
  await badge(long).click();
  await settle(dialog);
  await expect(summary).toBeInViewport({ ratio: 1 });
  await preset("Codex").click();
  await expectLabel("Codex", false);
});

test("the preset list scrolls independently of Manage presets and Fast", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 380 });
  const { dialog, list, selected, preset, badge, footer, fast } = await openPicker(page, "&many-presets&ultrafast");
  await settle(dialog);
  await expect(footer.getByRole("button", { name: "Manage presets" })).toBeInViewport({ ratio: 1 });
  await expect(fast).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
  await expect(list).toHaveCSS("scrollbar-width", "none");
  await expect(list).toHaveCSS("mask-image", /linear-gradient/);
  const before = await footer.boundingBox();
  await list.hover();
  await page.mouse.wheel(0, 100);
  await expect.poll(() => list.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  expect(await footer.boundingBox()).toEqual(before);
  await selected.press("End");
  const last = preset("Example 12");
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 0.9 });
  await expect(list).toHaveCSS("mask-image", "none");
  await last.press("Enter");
  await expect(badge("Example 12")).toBeVisible();
});

test("hover and drag preview before release; Fast and Ultrafast remain independent of thinking", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const picker = await openPicker(page, "&ultrafast&dark");
  const { dialog, selected, mode, footer, fast } = picker;
  const speeds = footer.getByRole("group", { name: "Fast" });
  const ultrafast = speeds.getByRole("button", { name: "Ultrafast", exact: true });
  await selected.click();
  await picker.expectCurrent("Balanced");
  await expect(speeds).toBeHidden();
  await settle(dialog);
  const start = await levelPoint(mode("Light"));
  const end = await levelPoint(mode("Deep"));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y + 65);
  await page.mouse.up();
  await picker.expectCurrent("Balanced");
  await expect(picker.title).toHaveText("Balanced");
  await page.mouse.move(start.x, start.y);
  await picker.expectPreview("Light", "Balanced");
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 5 });
  await picker.expectPreview("Deep", "Balanced");
  await page.mouse.up();
  await picker.expectList("Deep");
  await page.mouse.move(0, 0);
  await page.keyboard.press("Enter");
  await picker.expectCurrent("Deep");
  await page.keyboard.press("ArrowLeft");
  await expect(mode("Balanced")).toBeFocused();
  await picker.expectPreview("Balanced", "Deep");
  await page.keyboard.press("Enter");
  await picker.expectList("Balanced");
  await fast.press("Space");
  await expect(fast).toHaveAttribute("aria-pressed", "true");
  await ultrafast.click();
  await expect(ultrafast).toHaveAttribute("aria-pressed", "true");
  await expect(fast).toHaveAttribute("aria-pressed", "false");
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  expect(await speeds.evaluate((group) => [...group.querySelectorAll("button")].every((button) =>
    button.scrollWidth <= button.clientWidth + 1 && button.offsetWidth >= 44 && button.offsetHeight >= 44,
  ))).toBe(true);
  await footer.screenshot({ path: testInfo.outputPath("model-options-ultrafast-320.png") });
  await picker.send("Reasoning: medium; Codex Fast: ultrafast");
  await page.reload();
  await picker.badge().click();
  await expect(picker.summary).toHaveText("Balanced");
  await expect(ultrafast).toHaveAttribute("aria-pressed", "true");
  await ultrafast.click();
  await expect(ultrafast).toHaveAttribute("aria-pressed", "false");
  await picker.send("Reasoning: medium; Codex Fast: off");
});

test("touch cancel restores the current mode, while a drag or tap commits on release", async ({ page, context }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const picker = await openPicker(page, "&ultrafast&dark");
  const { selected, dialog, mode } = picker;
  await selected.click();
  await picker.expectCurrent("Balanced");
  await settle(dialog);
  const start = await levelPoint(mode("Balanced"));
  const end = await levelPoint(mode("Deep"));
  const touch = (type: "touchStart" | "touchMove" | "touchCancel" | "touchEnd", point?: typeof start) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: point ? [point] : [] });
  const drag = async () => {
    await touch("touchStart", start);
    await touch("touchMove", end);
    await picker.expectPreview("Deep", "Balanced");
  };
  // A tiny drag out of the top edge can synthesize a click back on the starting level.
  await touch("touchStart", { x: end.x, y: end.y - 14 });
  await touch("touchMove", { x: end.x, y: end.y - 27 });
  await touch("touchEnd");
  await picker.expectCurrent("Balanced");
  await expect(picker.title).toHaveText("Balanced");
  await drag();
  await touch("touchCancel");
  await expect(picker.title).toHaveText("Balanced");
  await expect(mode("Balanced")).toHaveAttribute("aria-checked", "true");
  await drag();
  await touch("touchEnd");
  await picker.expectList("Deep");
  await selected.click();
  await picker.expectCurrent("Deep");
  await settle(dialog);
  await touch("touchStart", await levelPoint(mode("Off")));
  await touch("touchEnd");
  await picker.expectList("Off");
});

test("provider capabilities determine thinking choices, including Maximum and Auto", async ({ page }) => {
  const picker = await openPicker(page, "&group=direct");
  const { dialog, selected, summary, mode } = picker;
  await expect(summary).toHaveText("Deep");
  await expect(dialog.getByRole("button", { name: "Fast", exact: true })).toHaveCount(0);
  await selected.click();
  await picker.expectCurrent("Deep");
  await expect(mode("Balanced")).toHaveCount(0);
  await mode("Maximum").click();
  await picker.expectList("Maximum");
  await picker.send("Reasoning: max; Codex Fast: unchanged");
  await page.getByRole("link", { name: "Gateways" }).click();
  await picker.badge().click();
  await expect(summary).toHaveText("Auto");
  await selected.click();
  await picker.expectCurrent("Auto");
});

test("long provider modes leave room for the preset name on narrow screens", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const { selected, summary, mode } = await openPicker(page, "&group=local&long-mode");
  const custom = "very-long-custom-provider-mode-v2";
  await expect(summary).toHaveText(custom);
  await expect(selected.getByText("default", { exact: true })).toBeVisible();
  expect((await selected.boundingBox())!.height).toBeLessThan(80);
  await selected.click();
  await expect(mode(custom)).toBeChecked();
});

test.describe("localized thinking summaries", () => {
  test.use({ locale: "ru-RU", viewport: { width: 320, height: 568 } });

  test("the ticks and arrow leave room for the full mode name", async ({ page }) => {
    await page.goto("/browser/fixture.html?case=model-options&ultrafast");
    await page.getByTestId("thread-welcome-layout").waitFor();
    await page.locator(".thread-composer-model-badge").click();
    const label = page.locator(".thinking-summary .truncate");
    await expect(label).toHaveText("Умеренный");
    expect(await label.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  });
});

test("temporary chats and presets without reasoning keep plain model options", async ({ page }) => {
  const { dialog, selected, preset, badge, summary } = await openPicker(page, "&group=direct");
  await preset("Mistral").click();
  await badge("Mistral").click();
  await expect(selected).toHaveAttribute("aria-label", "Mistral");
  await expect(selected).not.toHaveAttribute("aria-haspopup", "menu");
  await expect(summary).toHaveCount(0);
  await selected.click();
  await expect(dialog).toBeHidden();

  const temporary = await openPicker(page, "&temporary");
  await expect(temporary.dialog.locator(".thinking-summary")).toHaveCount(0);
  await expect(temporary.selected).not.toHaveAttribute("aria-haspopup", "menu");
  await expect(temporary.dialog.getByRole("button", { name: "Fast", exact: true })).toHaveCount(0);
});

test("the pending catalog shows the current mode without a menu until the choices arrive", async ({ page }) => {
  const catalogUrl = /\/api\/settings\/provider-models\?provider=openai_codex$/;
  let releaseCatalog!: () => void;
  const gated = new Promise<void>((resolve) => { releaseCatalog = resolve; });
  await page.route(catalogUrl, async (route) => {
    await gated;
    await route.fulfill({ json: {
      provider: "openai_codex", label: "OpenAI Codex", status: "available", catalog_kind: "hybrid", source: "remote", model_count: 1,
      models: [{ id: "openai-codex/gpt-6.2-sol", reasoning_efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] }],
    } });
  });
  const [, picker] = await Promise.all([page.waitForRequest(catalogUrl), openPicker(page, "&codex-catalog")]);
  const { selected, summary, mode } = picker;
  try {
    await expect(summary).toHaveText("Extra deep");
    await expect(selected).not.toHaveAttribute("aria-haspopup", "menu");
    await expect(picker.fast).toBeEnabled();
  } finally {
    releaseCatalog();
  }
  await expect(selected).toHaveAttribute("aria-haspopup", "menu");
  await selected.click();
  await picker.expectCurrent("Extra deep");
  await expect(mode("Persistent")).toBeVisible();
  await mode("Ultra").click();
  await picker.expectList("Ultra");
  await picker.send("Reasoning: ultra; Codex Fast: unchanged");
});

for (const { width, height, theme } of [
  { width: 1280, height: 900, theme: "light" },
  { width: 390, height: 440, theme: "dark" },
]) {
  test(`custom thinking modes stay selectable alongside standard levels in ${theme} theme`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    const picker = await openPicker(page, `&group=local&${theme}`);
    const { selected, mode } = picker;
    await picker.preset("Custom API").click();
    await picker.badge("Custom API").click();
    await expect(picker.summary).toHaveText("extended");
    await selected.press("Enter");
    await picker.expectCurrent("extended");
    await expect(mode("extended")).not.toContainClass("thinking-level");
    await expect(mode("Light")).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath(`custom-thinking-${theme}.png`) });
    await page.keyboard.press("Escape");
    await picker.expectList("extended");
    await selected.click();
    await mode("Light").click();
    await picker.expectList("Light");
    await picker.send("Reasoning: low; Codex Fast: unchanged");
  });
}

test("reopening at the exit boundary keeps focus on the new preset and its current mode", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 440 });
  const picker = await openPicker(page, "&group=local&dark");
  const { dialog, selected } = picker;
  // Reopen before the old surface can restore focus.
  await dialog.evaluate((closing) => {
    const observer = new MutationObserver(() => {
      if (closing.isConnected) return;
      observer.disconnect();
      const trigger = document.querySelector<HTMLButtonElement>(`button[aria-controls="${closing.id}"]`);
      trigger?.focus();
      trigger?.click();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await picker.preset("Custom API").click();
  await expect(picker.badge("Custom API")).toHaveAttribute("aria-expanded", "true");
  await settle(dialog);
  await expect(selected).toHaveAttribute("aria-label", "Custom API");
  await expect(selected).toBeFocused();
  await page.keyboard.press("Enter");
  await picker.expectCurrent("extended");
});
