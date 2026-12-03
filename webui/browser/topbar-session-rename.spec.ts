import { expect, test } from "@playwright/test";

test("renames from the breadcrumb without shifting the title and reopens from mobile More", async ({ page }) => {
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
      ? { keys: [key] } : { sessions: url.searchParams.get("archived") === "true" ? [] : [{ key, title, preview: title }] } });
    if (url.pathname === "/api/webui/sidebar-state") return route.fulfill({ json: sidebar });
    if (url.pathname.endsWith("/webui-thread")) return route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto("/#/chat/websocket%3Areview");
  const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
  const label = breadcrumb.getByText(title, { exact: true });
  const rename = breadcrumb.getByRole("button", { name: "Rename" });
  await expect(rename).toHaveCSS("opacity", "0");
  const before = await label.boundingBox();
  // Enter through an always-interactive part of the breadcrumb to reveal its title.
  const switcher = breadcrumb.getByRole("button", { name: "Switch session" });
  await switcher.hover();
  const anchor = await switcher.boundingBox();
  await switcher.click();
  await expect(page.getByRole("menuitem", { name: title })).toBeVisible();
  await expect(label).toBeHidden();
  expect(await switcher.boundingBox()).toEqual(anchor);
  await page.keyboard.press("Escape");
  await expect(switcher).toBeFocused();
  await label.hover();
  await expect(rename).toHaveCSS("opacity", "1");
  expect(await label.boundingBox()).toEqual(before);
  await page.mouse.move(0, 200);
  await switcher.focus();
  await page.keyboard.press("Tab");
  await expect(rename).toBeFocused();
  await expect(rename).toHaveCSS("opacity", "1");
  await rename.press("Enter");
  const input = page.getByRole("textbox", { name: "Topic name" });
  await switcher.hover();
  await input.fill("Reviewed release checklist");
  await input.press("Enter");
  await expect(breadcrumb.getByText("Reviewed release checklist")).toBeVisible();
  await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  await expect(rename).not.toBeFocused();
  await expect(page.getByRole("tooltip", { name: "Rename" })).toBeHidden();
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
