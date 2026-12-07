import { expect, test } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

test("selects a conversation from a hovered project submenu", async ({ page }) => {
  await installArchiveCatalog(page);
  await page.route("**/api/sessions/*/webui-thread*", route => route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } }));
  await page.goto("/#/chat/websocket%3Asample-0");
  const detail = page.locator(".session-crumb-detail");
  await expect(detail).toHaveCSS("opacity", "0");
  await expect(detail).toHaveCSS("pointer-events", "none");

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
  await expect(detail).toHaveCSS("opacity", "1");
  await expect(detail).toHaveCSS("pointer-events", "auto");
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

test("starts a new topic in the hovered workspace or current session switcher", async ({ page }) => {
  await installArchiveCatalog(page);
  await page.route("**/api/workspaces", route => route.fulfill({ json: {
    default_scope: { project_path: "/demo/workspace", project_name: "workspace", access_mode: "restricted" },
    recent_projects: [
      { name: "Field guide", path: "/demo/guide" },
      { name: "Cover design", path: "/demo/cover" },
    ],
    controls: { can_change_project: true, can_browse_directories: true },
  } }));
  await page.route("**/api/sessions/*/webui-thread*", route => route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } }));
  await page.goto("/#/chat/websocket%3Asample-0");

  // Hovering the breadcrumb reveals the session detail pill; opening Switch session offers New topic.
  const project = page.getByRole("button", { name: "Switch project" });
  const detail = page.locator(".session-crumb-detail");
  await project.hover();
  await expect(detail).toHaveCSS("opacity", "1");
  await page.getByTestId("topbar-session-switcher").click();
  await page.getByTestId("topbar-session-switcher-popover").getByRole("menuitem", { name: "New topic" }).click();
  await expect(page).toHaveURL(/#\/new$/);
  await expect(page.getByRole("button", { name: "Switch directory" })).toHaveText("Field guide");

  // Opening a different project submenu lets you start a new topic directly in that workspace.
  await page.goto("/#/chat/websocket%3Asample-0");
  await project.click();
  await page.getByRole("menuitem", { name: "Cover design" }).hover();
  await page.getByRole("menuitem", { name: "New topic" }).click();
  await expect(page).toHaveURL(/#\/new$/);
  await expect(page.getByRole("button", { name: "Switch directory" })).toHaveText("Cover design");
});
