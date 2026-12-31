import { expect, test } from "@playwright/test";

test("preset summary keeps settings visible across widths and About layout reserves row height and wordmark space", async ({ context }) => {
  // Preset summary keeps settings visible at 390px and 1280px (reusing 1 warm page)
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 390, height: 900 });
      await page.goto("/browser/fixture.html?case=skeleton-additions&surface=settings&state=loaded&section=models");
      await page.getByTestId("skeleton-additions").waitFor({ state: "attached" });

      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        const row = page.getByTestId("model-call-order-row-primary");
        const model = row.getByText("openai-codex/gpt-6.1-sol", { exact: true });
        const settings = row.getByText("500K max", { exact: true });
        await expect(model).toBeVisible();
        await expect(settings).toBeVisible();
        expect(await settings.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

        if (width === 390) {
          expect(await row.getAttribute("tabindex")).toBeNull();
          const titleBox = await row.getByText("primary", { exact: true }).boundingBox();
          const modelBox = await model.boundingBox();
          expect(titleBox?.width ?? 0).toBeGreaterThanOrEqual(40);
          expect(modelBox?.width ?? 0).toBeGreaterThanOrEqual(80);
          const modelTruncated = await model.evaluate((element) => element.scrollWidth > element.clientWidth);
          if (modelTruncated) {
            await row.getByRole("button", { name: "Configure" }).press("Shift+Tab");
            await expect(row.getByRole("button", { name: /openai-codex/ })).toBeFocused();
            await expect(page.getByRole("tooltip")).toContainText("openai-codex/gpt-6.1-sol");
            await page.keyboard.press("Tab");
            await expect(page.getByRole("tooltip")).not.toBeVisible();
            await model.hover();
            await expect(page.getByRole("tooltip")).toContainText("openai-codex/gpt-6.1-sol");
          }
        }

        await row.getByRole("button", { name: "Configure" }).click();
        const editor = page.getByRole("dialog");
        await expect(editor).toBeFocused();
        await expect(page.getByRole("tooltip")).not.toBeVisible();
        await page.keyboard.press("Tab");
        await expect(editor.getByRole("button", { name: "Preset name" })).toBeFocused();
        await expect(page.getByRole("tooltip")).toContainText("/model");
        await editor.getByRole("button", { name: "Close" }).click();

        await page.getByRole("button", { name: "New preset", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "New preset", exact: true });
        const imageInput = dialog.getByRole("switch", { name: "Image input", exact: true });
        await expect(imageInput).toBeVisible();
        await expect(imageInput).toBeChecked();
        await imageInput.focus();
        await imageInput.press("Space");
        await expect(imageInput).not.toBeChecked();
        expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(dialog).not.toBeVisible();
        await page.getByRole("button", { name: "New preset", exact: true }).click();
        await expect(imageInput).toBeChecked();
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(dialog).not.toBeVisible();

        await page.getByRole("button", { name: "Manage providers" }).click();
        const manager = page.getByRole("dialog", { name: "Manage providers" });
        const close = manager.getByRole("button", { name: "Close", exact: true });
        const remove = manager.getByRole("button", { name: "Remove OpenAI", exact: true });
        await expect(remove).toBeVisible();
        const centers = await close.or(remove).locator("svg").evaluateAll(icons => icons.map(icon => {
          const rect = icon.getBoundingClientRect();
          return rect.x + rect.width / 2;
        }));
        expect(centers).toHaveLength(2);
        expect(Math.abs(centers[0] - centers[1])).toBeLessThan(1);
        await close.click();
        await expect(manager).not.toBeVisible();
      }

      await page.goto("/browser/fixture.html?case=model-options&group=direct&missing=openai");
      await page.getByRole("button", { name: "Default", exact: true }).click();
      for (const surface of ["picker", "settings"]) {
        if (surface === "settings") await page.getByRole("button", { name: "Manage presets" }).click();
        const preset = (name: string) => surface === "picker"
          ? page.getByRole("option", { name, exact: true }) : page.getByTestId(`model-call-order-row-${name}`);
        await expect(preset("OpenAI").getByText("Provider setup required")).toBeVisible();
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 900 });
          const height = (name: string) => preset(name).evaluate(row => row.clientHeight);
          expect.soft(await height("OpenAI"), `${surface} at ${width}px`).toBe(await height("Anthropic"));
        }
      }
    } finally {
      await page.close();
    }
  }

  // Check both About layouts on the same two page loads.
  const positions: number[] = [];
  for (const state of ["loaded", "loading"]) {
    const page = await context.newPage();
    let release!: () => void;
    const pendingImage = new Promise<void>(resolve => { release = resolve; });
    try {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.route("**/brand/nanobot_wordmark.svg", async route => {
        await pendingImage;
        await route.continue();
      });
      await page.goto(`/browser/fixture.html?case=skeleton-additions&surface=settings&state=${state}&section=about`, { waitUntil: "domcontentloaded" });
      const row = page.locator("[data-settings-section] .settings-list-row").first();
      await row.waitFor();
      const before = await row.boundingBox();
      release();
      const wordmark = page.locator('img[alt="nanobot"]');
      await expect(wordmark).toHaveJSProperty("complete", true);
      expect(await wordmark.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      const after = await row.boundingBox();
      expect(Math.abs(after!.y - before!.y)).toBeLessThan(0.5);

      await page.addStyleTag({ content: "body { font-family: monospace; }" });
      if (state === "loaded") await page.getByText("You're up to date", { exact: true }).waitFor();
      positions.push((await row.boundingBox())!.y);
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    } finally {
      release();
      await page.close();
    }
  }
  expect(Math.abs(positions[0] - positions[1])).toBeLessThan(0.5);
});
