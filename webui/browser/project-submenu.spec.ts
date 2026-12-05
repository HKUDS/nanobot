import { expect, test } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

test("selects a conversation from a hovered project submenu", async ({ page }) => {
  await installArchiveCatalog(page);
  await page.route("**/api/sessions/*/webui-thread*", route => route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } }));
  await page.goto("/#/chat/websocket%3Asample-0");
  const label = page.getByRole("button", { name: "Field guide", exact: true }).getByText("Field guide");
  expect(await label.evaluate(el => {
    const text = document.createRange();
    text.selectNodeContents(el);
    const bounds = el.getBoundingClientRect();
    const glyphs = text.getBoundingClientRect();
    return glyphs.top >= bounds.top && glyphs.bottom <= bounds.bottom;
  })).toBe(true);
  const project = page.getByRole("button", { name: "Switch project" });
  const arrow = project.locator('[data-icon="chevron-right"]');
  await expect(arrow).toHaveCSS("transform", "none");
  await project.click();
  await expect(arrow).toHaveCSS("transform", "matrix(0, 1, -1, 0, 0, 0)");
  await page.getByRole("menuitem", { name: "Cover design" }).hover();
  const session = page.getByRole("menuitem", { name: "Choose a cover" });
  await expect(session).toBeVisible();
  // Check the unscrolled menu: locator.click() can scroll a clipped item into view.
  await expect.poll(() => session.evaluate(item => {
    const { x, y, width, height } = item.getBoundingClientRect();
    return item.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })).toBe(true);
  await session.click();
  await expect(page).toHaveURL(/#\/chat\/websocket%3Asample-4$/);
});
