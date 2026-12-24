import { expect, test, type Page } from "@playwright/test";

async function expectAlignedWorkspaceGlyph(page: Page) {
  const attachment = page.getByRole("button", { name: "Attach files" }).locator("svg");
  const workspace = page.getByRole("button", { name: "Switch directory" }).locator('[data-product-icon="workspace"]');
  await expect(workspace).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(async () => {
    const [attachmentBox, workspaceBox] = await Promise.all([attachment.boundingBox(), workspace.boundingBox()]);
    return attachmentBox && workspaceBox ? Math.abs(workspaceBox.x - attachmentBox.x) : Number.POSITIVE_INFINITY;
  }).toBeLessThan(0.05);
}

async function expectPermissionPlacement(page: Page, width: number) {
  const workspace = page.getByRole("button", { name: "Switch directory" });
  const access = page.getByRole("button", { name: "Workspace access mode: Full access" });
  await expect(access).toBeVisible();
  await expect.poll(() => access.evaluate(
    (element, mobile) => !!element.closest(mobile ? ".thread-composer-meta" : ".thread-composer-footer-primary"),
    width < 640,
  )).toBe(true);
  if ([390, 1024, 1280].includes(width)) await expectAlignedWorkspaceGlyph(page);
  const [surface, accessBox] = await Promise.all([
    page.locator(".thread-composer-surface").boundingBox(),
    access.boundingBox(),
  ]);
  if (width < 640) {
    const workspaceBox = (await workspace.boundingBox())!;
    expect(accessBox!.y).toBeGreaterThanOrEqual(surface!.y + surface!.height);
    expect(Math.abs(accessBox!.y + accessBox!.height / 2 - workspaceBox.y - workspaceBox.height / 2)).toBeLessThan(1);
    expect(accessBox!.x).toBeGreaterThan(workspaceBox.x + workspaceBox.width);
    expect(surface!.x + surface!.width - accessBox!.x - accessBox!.width).toBeLessThan(16);
    expect(await access.evaluate(element => !!element.closest(".thread-composer-meta"))).toBe(true);
  } else {
    expect(accessBox!.y + accessBox!.height).toBeLessThanOrEqual(surface!.y + surface!.height);
    expect(await access.evaluate(element => !!element.closest(".thread-composer-footer-primary"))).toBe(true);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  await access.click();
  await page.getByRole("menuitemradio", { name: "Workspace only" }).click();
  const workspaceOnly = page.getByRole("button", { name: "Workspace access mode: Workspace only" });
  await expect(workspaceOnly).toBeVisible();
  await workspaceOnly.click();
  await page.getByRole("menuitemradio", { name: "Full access" }).click();
  await expect(access).toBeVisible();
}

test.describe("desktop workspace alignment and permission placement", () => {
  test.use({ hasTouch: false, reducedMotion: "reduce" });

  test("aligns directory glyph and preserves desktop permission placement across variants and widths", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
    await page.route("**/api/commands", route => route.fulfill({ json: { commands: [] } }));
    for (const variant of ["hero", "thread"]) {
      await page.setViewportSize({ width: 600, height: 900 });
      await page.goto(`/browser/fixture.html?case=workspace-alignment&composerVariant=${variant}`);
      await expectAlignedWorkspaceGlyph(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);

      await page.setViewportSize({ width: 1280, height: 900 });
      await expectPermissionPlacement(page, 1280);

      await page.setViewportSize({ width: 1024, height: 900 });
      await page.goto(`/browser/fixture.html?case=workspace-alignment&composerVariant=${variant}&containerWidth=480`);
      await expectPermissionPlacement(page, 1024);
    }
  });
});

test.describe("touch workspace alignment, permission, usage, and viewport transitions", () => {
  test.use({ hasTouch: true, reducedMotion: "reduce" });

  test("aligns glyphs, places mobile permission with usage, and keeps drafts across phone and desktop widths", async ({ page }) => {
    test.setTimeout(120_000);
    await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
    await page.route("**/api/commands", route => route.fulfill({ json: { commands: [] } }));

    for (const variant of ["hero", "thread"]) {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`/browser/fixture.html?case=workspace-alignment&composerVariant=${variant}`);
      await expectAlignedWorkspaceGlyph(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);

      for (const width of [280, 320, 390, 600]) {
        await page.setViewportSize({ width, height: 900 });
        await expectPermissionPlacement(page, width);
      }

      await page.setViewportSize({ width: 320, height: 900 });
      await page.goto(`/browser/fixture.html?case=workspace-alignment&composerVariant=${variant}&usage=1`);
      for (const width of [320, 600]) {
        await page.setViewportSize({ width, height: 900 });
        const workspaceBtn = page.getByRole("button", { name: "Switch directory" });
        const accessBtn = page.getByRole("button", { name: "Workspace access mode: Full access" });
        const usageEl = page.getByTestId("composer-context-usage");
        await expect.poll(async () => {
          const [w, a, u] = await Promise.all([workspaceBtn.boundingBox(), accessBtn.boundingBox(), usageEl.boundingBox()]);
          return Boolean(w && a && u && Math.abs(a.y - w.y) < 1 && Math.abs(u.y - a.y) < 1);
        }).toBe(true);
        const workspace = (await workspaceBtn.boundingBox())!;
        const access = (await accessBtn.boundingBox())!;
        const usage = (await usageEl.boundingBox())!;
        expect(Math.abs(access.y - workspace.y)).toBeLessThan(1);
        expect(Math.abs(usage.y - access.y)).toBeLessThan(1);
        expect(workspace.x + workspace.width).toBeLessThanOrEqual(usage.x);
        expect(usage.x + usage.width).toBeLessThanOrEqual(access.x);
        expect(access.x + access.width).toBeLessThanOrEqual(width);
        expect(await usageEl.textContent()).toBe("50%");
        await workspaceBtn.focus();
        await page.keyboard.press("Tab");
        await expect(usageEl).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(accessBtn).toBeFocused();
      }
    }

    // Draft and single permission trigger preserved across phone <-> desktop viewport changes
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/browser/fixture.html?case=workspace-alignment&composerVariant=hero");
    const input = page.getByRole("textbox", { name: "Message input" });
    await input.fill("keep this draft");
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(input).toHaveValue("keep this draft");
      const access = page.getByRole("button", { name: "Workspace access mode: Full access" });
      await expect(access).toHaveCount(1);
      await expect.poll(() => access.evaluate((element, mobile) => !!element.closest(mobile ? ".thread-composer-meta" : ".thread-composer-footer-primary"), width < 640)).toBe(true);
    }
    await page.getByRole("button", { name: "Workspace access mode: Full access" }).click();
    await expect(page.getByRole("menuitemradio", { name: "Workspace only" })).toBeVisible();
  });
});
