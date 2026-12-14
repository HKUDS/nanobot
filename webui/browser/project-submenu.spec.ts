import { expect, test } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

test("selects a conversation from a hovered project submenu", async ({ page }) => {
  await installArchiveCatalog(page);
  await page.route("**/api/sessions/*/webui-thread*", route => route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } }));
  await page.goto("/#/chat/websocket%3Asample-0");
  const detail = page.locator(".session-crumb-detail");
  // Without a pinned Active topics panel, the session title pill stays visible at rest.
  await expect(detail).toHaveCSS("opacity", "1");
  await expect(detail).toHaveCSS("pointer-events", "auto");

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

test("hides session title at rest only while Active topics panel is pinned and starts new topics from menus", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.addInitScript(() => {
    localStorage.setItem("nanobot-webui.active-dialogues-panel", JSON.stringify({ pinned: true, position: null }));
  });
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

  // With the Active topics panel pinned, the session detail pill hides at rest and reveals on hover.
  await expect(page.getByRole("region", { name: "Active topics" })).toBeVisible();
  const project = page.getByRole("button", { name: "Switch project" });
  const detail = page.locator(".session-crumb-detail");
  await page.mouse.move(720, 400);
  await expect(detail).toHaveCSS("opacity", "0");
  await expect(detail).toHaveCSS("pointer-events", "none");

  await project.hover();
  await expect(detail).toHaveCSS("opacity", "1");
  await expect(detail).toHaveCSS("pointer-events", "auto");

  // Unpinning the Active topics panel restores the always-visible session title at rest.
  await page.getByRole("button", { name: "Unpin panel" }).click();
  await expect(page.getByRole("region", { name: "Active topics" })).toHaveCount(0);
  await page.mouse.move(720, 400);
  await expect(detail).toHaveCSS("opacity", "1");
  await expect(detail).toHaveCSS("pointer-events", "auto");

  // Opening Switch session offers New topic in the current workspace.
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
