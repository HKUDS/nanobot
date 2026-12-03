import { expect, test } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

test.beforeEach(async ({ page }) => {
  await installArchiveCatalog(page);
  await page.route("**/api/sessions/*/webui-thread*", route => route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } }));
  await page.goto("/#/chat/websocket%3Asample-0");
});

test("selects a conversation from a hovered project submenu", async ({ page }) => {
  const left = page.getByTestId("topbar-left-capsule");
  const project = left.getByRole("button", { name: "Field guide" });
  const projects = left.getByRole("button", { name: "Switch project" });
  await expect(left.getByRole("button", { name: "Home", exact: true })).toBeVisible();
  await expect(project).toBeVisible();
  const projectBox = (await project.boundingBox())!;
  expect((await projects.boundingBox())!.x).toBeGreaterThanOrEqual(projectBox.x + projectBox.width);
  await projects.click();
  await expect(page.getByRole("menuitem", { name: "Field guide" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "All", exact: true })).toHaveCount(0);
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
  await expect(page.getByRole("textbox", { name: "Message Choose a cover" })).toBeVisible();
});

test("clicking a project in the switcher opens its filtered overview", async ({ page }) => {
  await page.getByRole("button", { name: "Switch project" }).click();
  await page.getByRole("menuitem", { name: "Cover design" }).click();
  await expect(page).toHaveURL(/#\/overview$/);
  const cover = page.getByRole("region", { name: "Cover design" });
  await expect(cover.getByRole("button", { name: "Choose a cover", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Field guide" })).toHaveCount(0);
});
