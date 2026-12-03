import { expect, test } from "@playwright/test";

test("renames a lone session from its breadcrumb title and reopens the editor from mobile More", async ({ page }) => {
  const key = "websocket:review";
  const title = "Review the release checklist";
  let sidebar = {};
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
    token: "test", api_token: "test", ws_path: "/rename-events", expires_in: 300,
    terminal: { webui: { capabilities: ["webui.core.v1"] } },
  } }));
  await page.routeWebSocket("**/rename-events*", ws => ws.onMessage(data => {
    const request = JSON.parse(String(data));
    if (request.action === "sidebar.update") {
      sidebar = request.payload.state;
      ws.send(JSON.stringify({ event: "webui_response", request_id: request.request_id, ok: true, result: sidebar }));
    }
  }));
  await page.route("**/api/**", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/sessions") return route.fulfill({ json: url.searchParams.has("view")
      ? { keys: [key] } : { sessions: url.searchParams.get("archived") === "true" ? [] : [{ key, title, preview: title,
        project_locked: true, workspace_scope: { project_path: "/demo/release", project_name: "Release" } }] } });
    if (url.pathname === "/api/webui/sidebar-state") return route.fulfill({ json: sidebar });
    if (url.pathname.endsWith("/webui-thread")) return route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto("/#/chat/websocket%3Areview");
  const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
  const project = breadcrumb.getByRole("button", { name: "Release", exact: true });
  const label = breadcrumb.getByRole("button", { name: title });
  // Playwright's toBeVisible() alone counts fully transparent controls as visible.
  const titleIsPainted = () => label.evaluateAll(nodes => nodes.some(node =>
    node.checkVisibility({ opacityProperty: true, visibilityProperty: true })));
  await expect(project).toBeVisible();
  await expect.poll(titleIsPainted).toBe(false);
  await project.hover();
  await expect.poll(titleIsPainted).toBe(true);
  await expect(breadcrumb.getByRole("button", { name: "Switch session" })).toHaveCount(0);
  await expect(breadcrumb.getByRole("button", { name: "Rename", exact: true })).toHaveCount(0);

  const input = page.getByRole("textbox", { name: "Topic name" });
  await label.dblclick();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(title);
  // Typing, rather than fill(), proves the original title was selected in full.
  await page.keyboard.insertText("Discard this draft");
  await expect(input).toHaveValue("Discard this draft");
  await breadcrumb.getByRole("button", { name: "Cancel" }).click();
  await expect(label).toBeFocused();

  await page.mouse.move(0, 200);
  await breadcrumb.getByRole("button", { name: "Switch project" }).focus();
  await page.keyboard.press("Tab");
  await expect(label).toBeFocused();
  await expect.poll(titleIsPainted).toBe(true);
  await page.keyboard.press("F2");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(title);
  await page.keyboard.press("Escape");
  await expect(label).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(input).toBeFocused();
  await input.fill("Reviewed release checklist");
  await breadcrumb.getByRole("button", { name: "Save" }).click();
  const savedTitle = breadcrumb.getByRole("button", { name: "Reviewed release checklist" });
  await expect(savedTitle).toBeVisible();
  await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  await expect(savedTitle).not.toBeFocused();
  // On a cold reload the top bar can be interactive before the chat composer mounts.
  let loadThread!: () => void;
  const threadGate = new Promise<void>(resolve => { loadThread = resolve; });
  await page.route("**/components/thread/ThreadShell.tsx*", async route => {
    await threadGate;
    await route.continue();
  });
  await page.reload();
  await page.setViewportSize({ width: 390, height: 844 });
  const more = page.getByTestId("topbar-mobile-menu");
  await more.click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await expect(input).toBeFocused();
  loadThread();
  await expect(page.getByPlaceholder("Type a message")).toBeVisible();
  await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Reviewed release checklist");
  await input.fill("Discard this draft");
  await input.press("Escape");
  await expect(more).toBeFocused();
  await expect(page.getByRole("button", { name: "Reviewed release checklist" })).toBeVisible();
});

test.describe("mobile overflow menu", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test("moves search, prompt navigation, and host switcher into mobile More", async ({ page }) => {
    const key = "websocket:mobile-menu";
    await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
    await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
      token: "test", api_token: "test", ws_path: "/mobile-menu-events", expires_in: 300,
      terminal: { webui: { capabilities: ["webui.core.v1"] } },
    } }));
    await page.routeWebSocket("**/mobile-menu-events*", () => {});
    await page.route("**/api/**", route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/sessions") return route.fulfill({ json: url.searchParams.has("view")
        ? { keys: [key] } : { sessions: url.searchParams.get("archived") === "true" ? [] : [{ key, title: "Mobile menu check", preview: "Mobile menu check" }] } });
      if (url.pathname === "/api/remote-instances") return route.fulfill({ json: { available: true, machine_name: "Local machine", profiles: [] } });
      if (url.pathname === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
      if (url.pathname.endsWith("/webui-thread")) return route.fulfill({ json: {
        schemaVersion: 3,
        projection: "events",
        events: [
          { event: "user_message", chat_id: "mobile-menu", projection_id: "p1", turn_id: "t1", starts_turn: true, text: "First prompt", created_at: 1_700_000_000 },
          { event: "message", chat_id: "mobile-menu", projection_id: "a1", turn_id: "t1", text: "First reply", created_at: 1_700_000_005 },
        ],
      } });
      return route.fulfill({ status: 404, json: {} });
    });
    await page.goto("/#/chat/websocket%3Amobile-menu");
    await expect(page.getByText("First prompt", { exact: true })).toBeVisible();
    await expect(page.getByTestId("topbar-search-button")).toBeHidden();
    await expect(page.locator("[data-host-switcher]")).toBeHidden();
    await expect(page.locator("[data-prompt-navigator-trigger]")).toBeHidden();
    await expect(page.locator("[data-session-info-trigger]")).toBeHidden();

    const more = page.getByTestId("topbar-mobile-menu");
    await more.click();
    await expect(page.getByRole("menuitem", { name: "Message navigation" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Automations" }).first()).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Search" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /Switch host/ })).toBeVisible();

    await page.getByRole("menuitem", { name: "Message navigation" }).click();
    await expect(page.getByRole("dialog", { name: "My messages" })).toBeVisible();
    await page.keyboard.press("Escape");

    await more.click();
    await page.getByRole("menuitem", { name: "Automations" }).first().click();
    await expect(page.getByRole("dialog", { name: "Automations" })).toBeVisible();
    await page.keyboard.press("Escape");

    await more.click();
    await page.getByRole("menuitem", { name: /Switch host/ }).click();
    await expect(page.getByRole("dialog", { name: "Switch host" })).toBeVisible();
    await page.keyboard.press("Escape");

    await more.click();
    await page.getByRole("menuitem", { name: "Search" }).click();
    await expect(page.getByRole("dialog", { name: "Search" })).toBeVisible();
  });
});
