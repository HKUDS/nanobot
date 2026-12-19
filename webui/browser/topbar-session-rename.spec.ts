import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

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

test("opening Settings with the mouse returns focus to More without showing its hint", async ({ page }) => {
  await openReview(page);
  const more = page.getByTestId("topbar-global-menu");
  await more.click();
  await page.getByRole("menuitem", { name: /Settings/ }).click();
  await expect(page).toHaveURL(/#\/settings/);
  await expect(more).toBeFocused();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
});

test("navigation clears pending and visible hints on the persistent top bar", async ({ page }) => {
  await page.clock.install();
  await openReview(page, true);
  const notes = page.getByRole("navigation").getByRole("button", { name: /^(?:Rename: )?Release notes$/ });
  await notes.click();
  await expect(notes).toHaveAttribute("aria-current", "page");
  const more = page.getByTestId("topbar-global-menu");
  const hint = page.getByRole("tooltip");
  await more.hover();
  await page.goBack();
  await expect(page).toHaveURL(/websocket%3Areview$/);
  await page.clock.fastForward(1000);
  await expect(hint).toHaveCount(0);

  await more.hover({ position: { x: 10, y: 10 } });
  await expect(hint).toHaveText("More");
  await page.keyboard.press("Control+,");
  await expect(page).toHaveURL(/#\/settings/);
  await expect(hint).toHaveCount(0);
});

test("renames a lone session from its breadcrumb title and reopens the editor from mobile More", async ({ page }) => {
  await openReview(page);
  await page.getByRole("textbox", { name: `Message ${title}` }).waitFor();
  const sessionJobs = page.getByRole("button", { name: "Automations for this chat" });
  await sessionJobs.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Automations for this chat");
  const newTopic = page.getByTestId("topbar-new-chat-button");
  const search = page.getByTestId("topbar-search-button");
  const [newTopicBox, searchBox] = await Promise.all([newTopic.boundingBox(), search.boundingBox()]);
  if (!newTopicBox || !searchBox) throw new Error("Top-bar tooltip triggers are not visible");
  const lowerEdgeY = newTopicBox.y + newTopicBox.height - 3;
  await page.mouse.move(newTopicBox.x + newTopicBox.width / 2, lowerEdgeY);
  await expect(page.getByRole("tooltip")).toHaveText(/New topic\s*(Ctrl\+Shift\+O|⌘⇧O)/);
  // Slide horizontally along the lower edge directly into Search without leaving the previous hint's grace area.
  await page.mouse.move(searchBox.x + searchBox.width / 2, lowerEdgeY, { steps: 12 });
  await expect(newTopic).toHaveAttribute("data-state", "closed");
  await expect(search).toHaveAttribute("data-state", "instant-open");
  await expect(page.getByRole("tooltip")).toHaveText(/Search\s*(Ctrl\+K|⌘K)/);
  // Moving downward onto the open hint bubble keeps it visible.
  const searchTipBox = await page.locator("[data-radix-popper-content-wrapper]").boundingBox();
  if (!searchTipBox) throw new Error("Search tooltip bubble is not visible");
  await page.mouse.move(searchTipBox.x + searchTipBox.width / 2, searchTipBox.y + searchTipBox.height / 2, { steps: 6 });
  await expect(page.getByRole("tooltip")).toHaveText(/Search\s*(Ctrl\+K|⌘K)/);
  const connection = page.getByRole("banner").getByRole("status").filter({ hasText: "Connected" });
  await connection.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Connected");
  const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
  const switchProject = breadcrumb.getByRole("button", { name: "Switch project" });
  const capsule = breadcrumb.getByTestId("topbar-left-capsule");
  const [pill, mark, arrow] = await Promise.all(
    [capsule, capsule.locator("img"), switchProject.locator("svg path")].map(async el => (await el.boundingBox())!),
  );
  const leftGap = mark.x - pill.x;
  const rightGap = pill.x + pill.width - (arrow.x + arrow.width);
  expect(Math.abs(leftGap - rightGap)).toBeLessThanOrEqual(2);
  await switchProject.hover();
  await expect(switchProject).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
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

  test("Enter in the touch rename editor restores focus without requesting a hint", async ({ page }) => {
    await openReview(page);
    const more = page.getByTestId("topbar-global-menu");
    await more.tap();
    await page.getByRole("menuitem", { name: "Rename" }).tap();
    await page.getByRole("textbox", { name: "Topic name" }).press("Enter");
    await expect(more).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
  });

  test("More restores focus after opening Settings and keeps language choices on screen", async ({ page }) => {
    await openReview(page);
    const more = page.getByTestId("topbar-global-menu");
    await more.tap();
    await page.getByRole("menuitem", { name: /Settings/ }).tap();
    await expect(page).toHaveURL(/#\/settings/);
    await expect(more).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveCount(0);

    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(more).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveText("More");

    await more.tap();
    const language = page.getByRole("menuitem", { name: /Language/ });
    await language.tap();
    const chinese = page.getByRole("menuitem", { name: "简体中文" });
    await expect(page.getByRole("menu").filter({ has: chinese })).toBeInViewport({ ratio: 1 });
    const back = page.getByRole("menuitem", { name: "Back" });
    await back.tap();

    await page.setViewportSize({ width: 568, height: 320 });
    await language.tap();
    await expect(back).toBeInViewport({ ratio: 1 });
    await chinese.tap();
    await expect(more).toHaveAccessibleName("更多");
  });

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
    await expect(page.getByRole("menuitem", { name: "Automations for this chat" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Automations", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Search" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /Switch host/ })).toBeVisible();
    await expect(page.getByRole("menu").locator("kbd")).toHaveCount(0);

    const dismissDialog = async (name: string) => {
      const dialog = page.getByRole("dialog", { name, exact: true });
      // A dialog can be visible before its entrance finishes and it accepts input.
      await dialog.click({ trial: true });
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    };
    await page.getByRole("menuitem", { name: "Message navigation" }).click();
    await dismissDialog("My messages");

    await more.click();
    await page.getByRole("menuitem", { name: "Automations for this chat" }).click();
    await dismissDialog("Automations");

    await more.click();
    await page.getByRole("menuitem", { name: /Switch host/ }).click();
    await dismissDialog("Switch host");

    await more.click();
    await page.getByRole("menuitem", { name: "Search" }).click();
    await expect(page.getByRole("dialog", { name: "Search" })).toBeVisible();
  });
});
