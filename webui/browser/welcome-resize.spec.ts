import { expect, test } from "@playwright/test";

test("a new chat returns its focused draft to the same position after resizing", async ({ page }) => {
  const size = { width: 1270, height: 646 };
  await page.setViewportSize(size);
  await page.route("**/api/commands", route => route.fulfill({ json: { commands: [] } }));
  await page.goto("/browser/fixture.html?case=new-chat-skeleton");
  const draft = page.getByRole("textbox");
  await draft.fill("hi");
  await page.evaluate(() => document.fonts.ready);
  const composer = page.locator(".thread-composer-surface");
  const top = () => composer.evaluate(el => el.getBoundingClientRect().top);
  const initial = await top();

  for (let cycle = 0; cycle < 2; cycle++) {
    await page.setViewportSize({ ...size, height: 1040 });
    await expect.poll(top).toBeGreaterThan(initial);
    await page.setViewportSize(size);
    await expect.poll(top).toBe(initial);
    await expect(draft).toHaveValue("hi");
    await expect(draft).toBeFocused();
  }
});
