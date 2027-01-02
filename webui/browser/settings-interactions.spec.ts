import { expect, test } from "@playwright/test";

const fixture = "/browser/fixture.html?case=settings-interactions";

test("timezone picker policies, tooltips, form highlights, dialog alignment, shell exit guard, search, and mobile heatmap work cleanly", async ({ context }) => {
  test.setTimeout(120_000);

  // Manual timezone search across browser policies
  for (const policy of ["normal browser policy", "workers blocked", "optional list code offline"]) {
    const page = await context.newPage();
    try {
      let offlineListRequested = false;
      if (policy === "optional list code offline") await page.route("**/WindowedTimezoneRows*", route => {
        offlineListRequested = true;
        return route.abort();
      });
      if (policy === "workers blocked") {
        await page.route("**/browser/fixture.html*", async route => {
          const response = await route.fetch();
          await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": "worker-src 'none'" } });
        });
      }
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "zh-CN"));
      await page.goto("/browser/fixture.html?case=idle-compaction");
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      const picker = page.locator('button[id="runtime-agents.defaults.timezone"]');
      await picker.click();
      const input = page.getByRole("combobox", { name: "搜索", exact: true });
      const zone = "Asia/Shanghai";
      const name = await page.evaluate(z => new Intl.DateTimeFormat("zh-CN", { timeZone: z, timeZoneName: "longGeneric" })
        .formatToParts().find(part => part.type === "timeZoneName")!.value, zone);
      for (const term of [name, "UTC+08:00"]) {
        await input.fill(term);
        await expect(page.getByRole("option").filter({ hasText: zone })).toBeVisible();
        await expect(page.getByRole("option").filter({ hasText: "America/Chicago" })).toHaveCount(0);
      }
      await input.fill(zone);
      await input.press("Enter");
      await expect(picker).toHaveText(zone);
      await expect(picker).toBeFocused();
      if (policy === "optional list code offline") expect(offlineListRequested).toBe(true);
    } finally {
      await page.close();
    }
  }

  // Full timezone list keyboard/wheel navigation + short list draggable thumb (combined on 1 en page)
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.goto("/browser/fixture.html?case=idle-compaction");
      const picker = page.locator('button[id="runtime-agents.defaults.timezone"]');
      const names = await page.evaluate(() => [...new Set(["UTC", ...Intl.supportedValuesOf("timeZone")])].sort());
      const first = names[0], last = names[names.length - 1];
      const input = page.getByRole("combobox", { name: "Search", exact: true });
      const list = page.getByRole("listbox", { name: "Timezone" });
      await picker.click();
      const penultimate = names[names.length - 2];
      await input.fill(penultimate);
      await input.press("Enter");
      await expect(picker).toHaveText(penultimate);
      await picker.click();
      const active = list.locator("[data-highlighted]");
      await expect(list.locator('[aria-selected="true"]').locator("span").first()).toHaveText(penultimate);
      await expect(active.locator("span").first()).toHaveText(penultimate);
      for (const [key, name, position] of [["ArrowDown", last, names.length], ["ArrowDown", first, 1], ["ArrowUp", last, names.length]] as const) {
        await input.press(key);
        await expect(active.locator("span").first()).toHaveText(name);
        await expect(active).toHaveAttribute("aria-posinset", String(position));
        await expect(active).toHaveAttribute("aria-setsize", String(names.length));
        await expect(active).toBeInViewport();
        await expect(input).toHaveAttribute("aria-activedescendant", (await active.getAttribute("id"))!);
      }
      const bottom = await list.evaluate(node => node.scrollTop);
      expect(bottom).toBeGreaterThan(0);
      await list.hover();
      await page.mouse.wheel(0, -1000);
      await expect.poll(() => list.evaluate(node => node.scrollTop)).toBeLessThan(bottom - 50);
      const hits = await list.evaluate(async node => {
        const result = [];
        for (let frame = 0; frame < 4; frame++) {
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          const r = node.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          result.push({ zone: hit?.closest('[role="option"]')?.firstElementChild?.textContent, hit: hit?.tagName, role: hit?.getAttribute("role"), position: node.scrollTop });
        }
        return result;
      });
      expect(hits.every(hit => !!hit.zone), JSON.stringify(hits)).toBe(true);
      const visibleZone = hits[hits.length - 1].zone;
      await list.getByText(visibleZone!, { exact: true }).first().click();
      await expect(picker).toHaveText(visibleZone!);

      // Short timezone list keeps draggable thumb without taking width from options
      await picker.click();
      const rail = list.locator('[data-scrollbar="y"]');
      const thumb = rail.locator("div");
      await expect(thumb).toHaveCSS("height", "28px");
      const width = await list.evaluate(node => node.clientWidth);
      await input.fill("Africa/B");
      await expect(list.getByRole("option").first()).toContainText("Africa/B");
      await expect.poll(async () => (await thumb.boundingBox())!.height / (await rail.boundingBox())!.height).toBeCloseTo(0.6, 2);
      await list.hover();
      await page.mouse.wheel(0, 15);
      await expect(rail).toHaveCSS("opacity", "1");
      await thumb.hover();
      await expect(rail).toHaveCSS("--thumb-inset", "3px");
      await page.mouse.down();
      await expect(rail).toHaveAttribute("data-dragging", "");
      const box = (await rail.boundingBox())!;
      await page.mouse.move(box.x + 5, box.y + box.height);
      await page.mouse.up();
      await expect.poll(() => list.evaluate(n => n.scrollHeight - n.scrollTop - n.clientHeight)).toBeLessThan(2);
      await expect(input).toBeFocused();
      await page.mouse.move(0, 0);
      const autoHide = await page.locator("html").evaluate(n => n.hasAttribute("data-auto-hide-scrollbars"));
      await expect(rail).toHaveCSS("opacity", autoHide ? "0" : "1");
      await input.fill("Africa/Bamako");
      await expect(rail).toBeHidden();
      expect(await list.evaluate(node => node.clientWidth)).toBe(width);
      await page.emulateMedia({ forcedColors: "active" });
      await expect(list).toHaveCSS("scrollbar-width", "auto");
    } finally {
      await page.close();
    }
  }

  // Settings form rows highlight + preset dialog layout across desktop/mobile resizes (merged from settings-dialog-layout.spec.ts)
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.route("**/api/settings/provider-models?*", route => route.fulfill({ json: {
        provider: "openai", status: "available",
        models: [{ id: "gpt-5.4", reasoning_efforts: ["low", "medium", "high", "xhigh", "max"] }],
      } }));
      await page.goto(fixture);
      await page.locator('[data-settings-section="models"]').evaluate(node => {
        node.closest("main")!.style.marginInlineStart = "14vw";
      });
      await page.getByRole("button", { name: "Configure", exact: true }).first().click();
      const editor = page.getByRole("dialog", { name: "Writing" });
      await expect(editor).toBeVisible();

      // Preset dialog keeps fields steady and follows settings column across resizes
      const effort = editor.getByRole("combobox", { name: "Reasoning effort" });
      await effort.hover();
      const fieldX = () => effort.evaluate(node => node.getBoundingClientRect().x);
      const initialX = await fieldX();
      const scrollHeight = await editor.evaluate(node => node.scrollHeight);
      await effort.click();
      const lastOption = page.getByRole("option", { name: "max", exact: true });
      await expect(lastOption).toBeInViewport({ ratio: 1 });
      expect(await editor.evaluate(node => node.scrollHeight)).toBe(scrollHeight);
      expect(await fieldX()).toBe(initialX);
      await effort.press("Escape");
      await expect(lastOption).toBeHidden();

      await page.setViewportSize({ width: page.viewportSize()!.width, height: 450 });
      await expect.poll(() => editor.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
      expect(await fieldX()).toBe(initialX);

      const advancedButton = editor.getByRole("button", { name: /Advanced options/ });
      const advDialog = page.getByRole("dialog", { name: "Advanced options" });
      const expectCentered = async () => {
        await expect(advDialog).toBeVisible();
        await expect.poll(() => advDialog.evaluate(node => {
          const anchor = document.querySelector<HTMLElement>('[data-settings-section="models"]')!;
          const rect = anchor.getBoundingClientRect();
          const style = getComputedStyle(anchor);
          const center = (rect.left + parseFloat(style.paddingLeft) + rect.right - parseFloat(style.paddingRight)) / 2;
          const surface = node.getBoundingClientRect();
          return Math.abs(center - (surface.left + surface.right) / 2);
        })).toBeLessThan(1);
      };
      await advancedButton.click();
      await expectCentered();
      await page.setViewportSize({ width: 910, height: 730 });
      await expectCentered();
      await expect.poll(() => advDialog.evaluate(n => n.contains(document.activeElement))).toBe(true);
      await expect(advDialog).toHaveCSS("pointer-events", "auto");
      await page.keyboard.press("Escape");
      await expect(advDialog).toBeHidden();
      await page.setViewportSize({ width: 1170, height: 800 });
      await advancedButton.click();
      await expectCentered();
      await expect.poll(() => advDialog.evaluate(n => n.contains(document.activeElement))).toBe(true);
      await expect(advDialog).toHaveCSS("pointer-events", "auto");
      await page.keyboard.press("Escape");
      await expect(advDialog).toBeHidden();

      // Form row highlight rules (runs after layout assertions so reduced-motion toggle doesn't replay dialog zoom)
      const presetNameInput = editor.getByRole("textbox", { name: "Preset name" });
      const presetNameRow = editor.locator(".settings-row").filter({ has: page.getByRole("textbox", { name: "Preset name" }) });
      await page.emulateMedia({ reducedMotion: "reduce" });
      const idleFill = await presetNameInput.evaluate(input => getComputedStyle(input).backgroundColor);
      await presetNameInput.click();
      await expect(presetNameInput).toBeFocused();
      await expect(presetNameInput).not.toHaveCSS("background-color", idleFill);
      await expect(presetNameInput).toHaveCSS("box-shadow", "none");
      await expect(presetNameRow).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      await expect(presetNameInput).toBeFocused();
      await expect(presetNameInput).toHaveCSS("box-shadow", /0px 0px 0px 2px inset/);

      const modelRow = editor.locator(".settings-row").filter({ hasText: "Model" }).first();
      await modelRow.hover();
      await expect(modelRow).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await modelRow.getByRole("combobox").hover();
      await expect(modelRow).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

      await advancedButton.hover();
      await expect(advancedButton).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await page.emulateMedia({ reducedMotion: "no-preference" });

      // Wrapped settings-row controls align flush-left with labels in mobile dialogs
      await page.locator('[data-settings-section="models"]').evaluate(node => {
        node.closest("main")!.style.marginInlineStart = "";
      });
      await page.setViewportSize({ width: 390, height: 812 });
      const offsets = await editor.evaluate((dialogNode) => {
        const rows = Array.from(dialogNode.querySelectorAll<HTMLElement>(".settings-row"));
        return rows.flatMap((row) => {
          const label = row.firstElementChild as HTMLElement | null;
          const control = row.querySelector<HTMLElement>(":scope > .settings-control");
          if (!label || !control || !control.querySelector(":scope > .w-full")) return [];
          const labelRect = label.getBoundingClientRect();
          const controlRect = control.getBoundingClientRect();
          if (controlRect.top < labelRect.bottom - 1) return [];
          return [{
            leftDelta: Math.abs(controlRect.left - labelRect.left),
            rightDelta: Math.abs((row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight)) - controlRect.right),
          }];
        });
      });
      expect(offsets.length).toBeGreaterThan(0);
      for (const offset of offsets) {
        expect(offset.leftDelta).toBeLessThanOrEqual(2);
        expect(offset.rightDelta).toBeLessThanOrEqual(2);
      }
    } finally {
      await page.close();
    }
  }

  // Settings shell: restart toast, unsaved exit guard, narrow Sign out, and sidebar search
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`${fixture}&mode=shell&restart=1`);

      const toast = page.locator('[data-toast-viewport="settings-restart"] .toast-card');
      const notice = toast.getByText("Changes take effect after restart");
      await expect(notice).toBeVisible();
      const box = await notice.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThan(20);
      expect(box!.height).toBeGreaterThan(10);

      await toast.getByRole("button", { name: "Restart nanobot" }).click();
      await expect(page.getByTestId("settings-fixture-events")).toHaveText("restart");

      await toast.getByRole("button", { name: "Later" }).click();
      await expect(toast).toHaveCount(0);

      const port = page.getByRole("spinbutton", { name: "Gateway port" });
      await port.fill("18791");
      await page.getByRole("button", { name: "Back to chat" }).click();

      const unsavedDialog = page.getByRole("dialog", { name: "Unsaved changes" });
      await expect(unsavedDialog).toBeVisible();
      await unsavedDialog.getByRole("button", { name: "Cancel" }).click();
      await expect(unsavedDialog).toHaveCount(0);
      await expect(port).toHaveValue("18791");

      await page.getByRole("button", { name: "Back to chat" }).click();
      await page.getByRole("dialog", { name: "Unsaved changes" }).getByRole("button", { name: "Discard changes" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByTestId("settings-fixture-events")).toHaveText("restart,back");

      // Shell search (desktop + mobile) and Sign out menu at <=1023px
      await page.goto(`${fixture}&mode=shell`);
      await expect(page.getByRole("listbox", { name: "Search settings" })).toHaveCount(0);
      await page.getByRole("button", { name: "Search settings" }).click();

      const searchInput = page.getByRole("combobox", { name: "Search settings" });
      await expect(searchInput).toBeVisible();
      await expect(page.getByRole("listbox", { name: "Search settings" })).toHaveCount(0);

      await searchInput.pressSequentially("C");
      const popup = page.getByRole("listbox", { name: "Search settings" });
      await expect(popup).toBeVisible();
      await page.evaluate(() => {
        (window as unknown as { __searchPopup: Element | null }).__searchPopup =
          document.querySelector('[role="listbox"][aria-label="Search settings"]');
      });
      for (const ch of "ode wrap") {
        await searchInput.pressSequentially(ch, { delay: 25 });
        expect(
          await page.evaluate(
            () =>
              document.querySelector('[role="listbox"][aria-label="Search settings"]') ===
              (window as unknown as { __searchPopup: Element | null }).__searchPopup,
          ),
        ).toBe(true);
      }
      await popup.getByRole("option", { name: /Code wrapping/ }).click();

      await expect(popup).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Search settings" })).toBeVisible();
      const codeWrapSwitch = page.getByRole("switch", { name: "Code wrapping" });
      await expect(codeWrapSwitch).toBeVisible();
      await expect(codeWrapSwitch).toBeFocused();

      await page.getByRole("button", { name: "Search settings" }).click();
      await page.getByRole("combobox", { name: "Search settings" }).fill("Jina reader");
      await page.getByRole("listbox", { name: "Search settings" }).getByRole("option", { name: /Jina reader/ }).click();

      const jinaSwitch = page.getByRole("switch", { name: "Jina reader" });
      await expect(jinaSwitch).toBeVisible();
      await expect(jinaSwitch).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(jinaSwitch).toHaveCount(0);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "Search settings" }).click();
      const mobileInput = page.getByRole("combobox", { name: "Search settings" });
      await expect(mobileInput).toBeVisible();
      await mobileInput.fill("gateway.port");
      await page.getByRole("listbox", { name: "Search settings" }).getByRole("option", { name: /Gateway port/ }).click();

      const portInput = page.getByRole("spinbutton", { name: "Gateway port" });
      await expect(portInput).toBeVisible();
      await expect(portInput).toBeFocused();

      await page.setViewportSize({ width: 1023, height: 800 });
      await page.getByRole("button", { name: "Settings: Advanced" }).click();
      const menu = page.getByRole("menu", { name: "Settings sections" });
      const restartItem = menu.getByRole("menuitem", { name: "Restart" });
      const signOutItem = menu.getByRole("menuitem", { name: "Sign out" });
      await expect(restartItem).toBeVisible();
      await expect(signOutItem).toBeVisible();
      const restartBox = await restartItem.boundingBox();
      const signOutBox = await signOutItem.boundingBox();
      expect(restartBox).not.toBeNull();
      expect(signOutBox).not.toBeNull();
      expect(signOutBox!.y).toBeGreaterThan(restartBox!.y);

      await signOutItem.click();
      await expect(page.getByTestId("settings-fixture-events")).toHaveText("logout");
    } finally {
      await page.close();
    }
  }

  // Mobile overview token heatmap opens at today and keeps reading position on refresh (merged from token-usage-selection.spec.ts)
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.clock.setFixedTime(new Date("2026-09-09T12:00:00Z"));
      let tokens = 100;
      await page.route("**/api/settings/usage", route => route.fulfill({ json: {
        days: [{ date: "2026-09-09", total_tokens: tokens, input_tokens: tokens, output_tokens: 0,
          cache_read_tokens: 0, cache_write_tokens: 0, cache_read_observed_input_tokens: 0,
          cache_write_observed_input_tokens: 0, requests: 1 }],
      } }));
      await page.goto(`${fixture}&mode=shell&section=overview`);
      const viewport = page.locator(".token-heatmap-viewport");
      const today = viewport.locator('[data-today="true"]');
      await expect(today).toHaveAccessibleName(/100 tokens/);
      expect(await viewport.evaluate(el => el.scrollWidth - el.clientWidth)).toBeGreaterThan(0);
      await expect(today).toBeInViewport({ ratio: 1 });

      await viewport.evaluate(el => { el.scrollLeft = 0; });
      tokens = 200;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(today).toHaveAccessibleName(/200 tokens/);
      await expect(viewport).toHaveJSProperty("scrollLeft", 0);
    } finally {
      await page.close();
    }
  }

  // Tooltips honor hover delay and focus (uses context clock, run last)
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.goto(fixture);
      const trigger = page.getByRole("button", { name: "Check again" });
      await expect(trigger).toBeVisible();
      await page.clock.install();
      await trigger.hover();
      await page.clock.fastForward(799);
      await expect(page.getByRole("tooltip")).toHaveCount(0);
      await page.clock.fastForward(201);
      const content = page.locator('[data-radix-popper-content-wrapper] > [data-state="delayed-open"]');
      await expect(content).toBeVisible();
      await content.hover();
      await page.clock.fastForward(1500);
      await expect(page.getByRole("tooltip")).toHaveText("Check again");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("tooltip")).toHaveCount(0);
      await trigger.focus();
      await expect(trigger).toBeFocused();
      await expect(trigger).toHaveAttribute("data-state", "closed");
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(trigger).toBeFocused();
      await expect(trigger).toHaveAttribute("data-state", "instant-open");
    } finally {
      await page.close();
    }
  }
});

test.describe("coarse pointer settings controls", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("command edit icons stay aligned when the allowlist warning wraps", async ({ page }) => {
    await page.goto(`${fixture}&mode=shell`);
    const editors = ["Environment variables", "Allowed commands", "Blocked commands"].map(name =>
      page.getByRole("button", { name, expanded: false }));
    const icons = await Promise.all(editors.map(editor => editor.locator("svg").boundingBox()));
    for (const icon of icons) {
      expect(icon?.width).toBe(16);
      expect(icon?.x).toBe(icons[0]?.x);
    }
    await editors[1].tap();
    await expect(page.getByRole("dialog", { name: "Allowed commands" })).toBeVisible();
  });

  test("the outer 23px still belongs to each action and not its neighbor", async ({ page }) => {
    await page.goto(fixture);
    const configure = page.getByRole("button", { name: "Configure", exact: true }).first();
    for (const control of [page.getByRole("button", { name: "Check again" }), page.getByRole("button", { name: "Reading size" }), configure, page.getByRole("switch").first()]) {
      await control.scrollIntoViewIfNeeded();
      expect(await control.evaluate(el => {
        const r = el.getBoundingClientRect();
        return [[23, 0], [-23, 0], [0, 23], [0, -23]].every(([x, y]) => el.contains(document.elementFromPoint(r.x + r.width / 2 + x, r.y + r.height / 2 + y)));
      })).toBe(true);
    }
    const busy = page.getByRole("button", { name: "Busy" });
    await expect(busy).toBeDisabled();
    await expect(busy).toHaveCSS("cursor", "not-allowed");
    expect(Number(await busy.evaluate(el => getComputedStyle(el).opacity))).toBeLessThan(1);
    await configure.tap();
    await expect(page.getByRole("textbox", { name: "Preset name" })).toBeVisible();
  });
});
