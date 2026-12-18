import { expect, test } from "@playwright/test";

test("preset dialogs keep fields steady and follow the settings column across resizes", async ({ page }) => {
  await page.route("**/api/settings/provider-models?*", route => route.fulfill({ json: {
    provider: "openai", status: "available",
    models: [{ id: "gpt-5.4", reasoning_efforts: ["low", "medium", "high", "xhigh", "max"] }],
  } }));
  await page.goto("/browser/fixture.html?case=settings-interactions");
  // Make the content column visibly off-centre, as it is beside a desktop sidebar.
  await page.locator('[data-settings-section="models"]').evaluate(node => {
    node.closest("main")!.style.marginInlineStart = "14vw";
  });
  await page.getByRole("button", { name: "Configure", exact: true }).first().click();
  const editor = page.getByRole("dialog", { name: "Writing" });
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

  // A short viewport needs a real scrollbar, but the controls should not move sideways.
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 450 });
  await expect.poll(() => editor.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  expect(await fieldX()).toBe(initialX);

  const advanced = page.getByRole("button", { name: /Advanced options/ });
  const dialog = page.getByRole("dialog", { name: "Advanced options" });
  const expectCentered = async () => {
    await expect(dialog).toBeVisible();
    await expect.poll(() => dialog.evaluate(node => {
      const anchor = document.querySelector<HTMLElement>('[data-settings-section="models"]')!;
      const rect = anchor.getBoundingClientRect();
      const style = getComputedStyle(anchor);
      const center = (rect.left + parseFloat(style.paddingLeft) + rect.right - parseFloat(style.paddingRight)) / 2;
      const surface = node.getBoundingClientRect();
      return Math.abs(center - (surface.left + surface.right) / 2);
    })).toBeLessThan(1);
  };
  await advanced.click();
  await expectCentered();
  await page.setViewportSize({ width: 910, height: 730 });
  await expectCentered();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.setViewportSize({ width: 1170, height: 800 });
  await advanced.click();
  await expectCentered();
});

test("aligns wrapped settings-row controls flush-left with labels in mobile dialogs", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 812 });
  await page.route("**/api/settings/provider-models?*", route => route.fulfill({ json: {
    provider: "openai", status: "available",
    models: [{ id: "gpt-5.4", reasoning_efforts: ["low", "medium", "high"] }],
  } }));
  await page.goto("/browser/fixture.html?case=settings-interactions");
  await page.getByRole("button", { name: "Configure", exact: true }).first().click();
  const editor = page.getByRole("dialog", { name: "Writing" });
  await expect(editor).toBeVisible();

  const offsets = await editor.evaluate((dialog) => {
    const rows = Array.from(dialog.querySelectorAll<HTMLElement>(".settings-row"));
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
});
