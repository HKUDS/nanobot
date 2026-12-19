import { expect, test } from "@playwright/test";

for (const width of [390, 1280]) {
  test(`preset summary keeps its settings visible at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/browser/fixture.html?case=skeleton-additions&surface=settings&state=loaded&section=models");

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
  });
}
