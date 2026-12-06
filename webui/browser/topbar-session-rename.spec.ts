import { expect, test, type Locator, type Page, type WebSocketRoute } from "@playwright/test";

const key = "websocket:review";
const title = "Review the release checklist";
const secondKey = "websocket:notes";
async function openReview(page: Page, split = false) {
  const sessions = [{ key, title }, ...(split ? [{ key: secondKey, title: "Release notes" }] : [])];
  let sidebar = split ? { workbench: { version: 1, tabs: { [`tab:${key}`]: {
    explicit: true, title: "Review", paneKeys: [key, secondKey], layout: "columns",
  } } } } : {};
  let socket!: WebSocketRoute;
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
    token: "test", api_token: "test", ws_path: "/rename-events", expires_in: 300,
    terminal: { webui: { capabilities: ["webui.core.v1"] } },
  } }));
  await page.routeWebSocket("**/rename-events*", ws => {
    socket = ws;
    ws.onMessage(data => {
      const request = JSON.parse(String(data));
      if (request.action === "sidebar.update") {
        sidebar = request.payload.state;
        ws.send(JSON.stringify({ event: "webui_response", request_id: request.request_id, ok: true, result: sidebar }));
      }
    });
  });
  await page.route("**/api/**", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/sessions") return route.fulfill({ json: url.searchParams.has("view")
      ? { keys: sessions.map(s => s.key) } : { sessions: url.searchParams.get("archived") === "true" ? [] : sessions } });
    if (url.pathname === "/api/webui/sidebar-state") return route.fulfill({ json: sidebar });
    if (url.pathname.endsWith("/webui-thread")) return route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto("/#/chat/websocket%3Areview");
  return () => socket.send(JSON.stringify({ event: "user_message", chat_id: "review", turn_id: "check",
    active_turn_id: "check", starts_turn: true, text: "Check the release" }));
}

test("centers the breadcrumb label and chevron with the home mark", async ({ page }) => {
  await openReview(page);
  const capsule = page.getByTestId("topbar-left-capsule");
  const centerY = ({ y, height }: { y: number; height: number }) => y + height / 2;
  for (const chat of [true, false]) {
    if (!chat) await page.goto("/#/settings");
    const label = capsule.getByText(chat ? "Topics" : "Settings", { exact: true });
    const chevron = capsule.getByRole("button", { name: chat ? "Switch project" : "Switch view" }).locator("svg path");
    await expect(label).toBeVisible();
    const [pill, mark, text, arrow] = await Promise.all(
      [capsule, capsule.locator("img"), label, chevron].map(async el => (await el.boundingBox())!),
    );
    for (const part of [mark, text, arrow]) {
      expect(Math.abs(centerY(part) - centerY(pill))).toBeLessThanOrEqual(0.5);
    }
    if (chat) {
      const left = mark.x - pill.x;
      const right = (pill.x + pill.width) - (arrow.x + arrow.width);
      expect(Math.abs(left - right)).toBeLessThanOrEqual(2);
    }
  }
});

test("switches split panes with a click and renames directly from the current title", async ({ page }) => {
  const startReview = await openReview(page, true);
  const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
  const review = breadcrumb.getByRole("button", { name: new RegExp(`^(?:Rename: )?${title}$`) });
  const notes = breadcrumb.getByRole("button", { name: /^(?:Rename: )?Release notes$/ });
  await expect(page.getByRole("banner").getByText("Connected", { exact: true })).toBeAttached();
  startReview();
  await expect(page.getByText("Check the release", { exact: true }).first()).toBeVisible();

  // Split panes bleed to the top viewport edge with a visible divider between them.
  const pane = (await page.getByTestId(`workbench-pane-${key}`).boundingBox())!;
  const x = Math.round(pane.x + pane.width);
  const y = Math.round(pane.y);
  expect(y).toBe(0);
  const pixel = (x: number, y: number) => page.screenshot({ clip: { x, y, width: 1, height: 1 } });
  expect(await pixel(x, y + 24)).not.toEqual(await pixel(x - 1, y + 24));

  await review.hover();
  await expect(review.getByRole("img")).toHaveCount(0);
  await expect(breadcrumb.getByRole("button", { name: "Rename", exact: true })).toHaveCount(0);
  await notes.click();
  await expect(notes).toHaveAttribute("aria-current", "page");
  await notes.dblclick();
  const input = page.getByRole("textbox", { name: "Topic name" });
  await expect(input).toHaveValue("Release notes");
  await input.press("Escape");
  await expect(notes).toBeFocused();
  await notes.press("F2");
  await input.fill("Published notes");
  await input.press("Enter");
  await expect(breadcrumb.getByRole("button", { name: /^(?:Rename: )?Published notes$/ })).toHaveAttribute("aria-current", "page");
  await expect(review).toBeVisible();
});

// Travel out of the previous hoverable hint's grace area instead of teleporting between triggers.
async function moveToHint(page: Page, trigger: Locator) {
  const box = await trigger.boundingBox();
  if (!box) throw new Error("Tooltip trigger is not visible");
  await page.mouse.move(box.x + box.width / 2, box.y - 2, { steps: 8 });
  await trigger.hover();
}

test("renames a lone session from its breadcrumb title and reopens the editor from mobile More", async ({ page }) => {
  await openReview(page);
  await page.getByRole("textbox", { name: `Message ${title}` }).waitFor();
  const sessionJobs = page.getByRole("button", { name: "Automations for this chat" });
  await sessionJobs.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Automations for this chat");
  const search = page.getByTestId("topbar-search-button");
  await moveToHint(page, search);
  await expect(search).toHaveAttribute("data-state", "instant-open");
  await expect(page.getByRole("tooltip")).toHaveText(/Search\s*(Ctrl\+K|⌘K)/);
  const connection = page.getByRole("banner").getByRole("status").filter({ hasText: "Connected" });
  await moveToHint(page, connection);
  await expect(page.getByRole("tooltip")).toHaveText("Connected");
  const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
  await breadcrumb.getByRole("button", { name: "Switch project" }).hover();
  const label = breadcrumb.getByRole("button", { name: title });
  await expect(breadcrumb.getByRole("button", { name: "Switch session" })).toHaveCount(0);
  const input = page.getByRole("textbox", { name: "Topic name" });
  await label.dblclick();
  await expect(input).toBeFocused();
  // Type over the selection rather than filling the field: the old title must be replaced.
  await page.keyboard.insertText("Reviewed release checklist");
  await input.press("Enter");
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
  const more = page.getByTestId("topbar-global-menu");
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

    const more = page.getByTestId("topbar-global-menu");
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
