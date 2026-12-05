import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import type { ActiveDialogueRow } from "../src/lib/types";

// This test serves its session history through Playwright routes, not the service worker.
test.use({ serviceWorkers: "block" });

const titles = ["Review release notes", "Check browser layout", "Update the guide"];

// Use the application shell, not a panel fixture: a visible running topic must count too.
async function openChats(page: Page, options?: { width?: number; pinned?: boolean }) {
  await page.setViewportSize({ width: options?.width ?? 1440, height: 800 });
  await page.addInitScript((pinned) => {
    localStorage.setItem("nanobot.locale", "en");
    if (pinned) localStorage.setItem("nanobot-webui.active-dialogues-panel", JSON.stringify({ pinned: true }));
  }, options?.pinned ?? false);
  const sessions = titles.map((title, i) => ({ key: `websocket:topic-${i}`, title,
    handle: i < 2 ? { id: `handle_${String(i + 1).padStart(32, "0")}`, name: ["notes", "layout"][i] } : null,
    created_at: "2025-01-02T10:00:00Z", updated_at: "2025-01-02T10:05:00Z", preview: title }));
  await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
    token: "fixture", api_token: "fixture", ws_path: "/active-dialogues-events", expires_in: 300,
    terminal: { webui: { capabilities: ["webui.core.v1"] } },
  } }));
  await page.route("**/api/**", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/remote-instances") return route.fulfill({ json: { available: true, profiles: [] } });
    if (url.pathname === "/api/sessions") return route.fulfill({ json: url.searchParams.has("view")
      ? { keys: sessions.map(s => s.key) } : { sessions: url.searchParams.get("archived") === "true" ? [] : sessions } });
    if (url.pathname.endsWith("/webui-thread")) {
      const key = decodeURIComponent(url.pathname.split("/")[3]);
      const chatId = key.slice("websocket:".length);
      return route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [
        { event: "message", chat_id: chatId, projection_id: "reply", turn_id: "turn-1", text: `Saved reply for ${key}` },
        { event: "turn_end", chat_id: chatId, projection_id: "reply:complete", turn_id: "turn-1",
          usage: { context_tokens: 12_000, prompt_tokens: 12_000 }, context_window_tokens: 128_000 },
      ] } });
    }
    if (url.pathname === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: {} });
  });
  let socket: WebSocketRoute;
  const rows: ActiveDialogueRow[] = [];
  const snapshot = () => JSON.stringify({ event: "active_dialogues", rows });
  await page.routeWebSocket("**/active-dialogues-events*", ws => {
    socket = ws;
    ws.onMessage(raw => {
      if (JSON.parse(String(raw)).type === "get_active_dialogues") ws.send(snapshot());
    });
  });
  await page.goto("/#/chat/websocket%3Atopic-0");
  await expect(page.getByRole("textbox", { name: "Message Review release notes" })).toBeVisible();
  await expect.poll(() => Boolean(socket)).toBe(true);
  const start = (i: number) => {
    rows.push({ key: sessions[i].key, sequence: i + 1, running: true, queued: false, unread: false,
      recovery: false, viewed_until_ms: 0, active_until_ms: 0 });
    socket.send(snapshot());
  };
  start(0); start(1);
  return start;
}

test("starts unpinned on desktop, supports explicit pinning with cross-view and narrow-viewport retreat, and uses a mobile bottom sheet", async ({ page }) => {
  const start = await openChats(page);
  const trigger = (count: number) => page.getByRole("button", { name: `Chats: ${count}` });
  const floatingPanel = page.getByRole("region", { name: "Chats" });
  await expect(trigger(2)).toBeVisible();
  await expect(floatingPanel).toHaveCount(0);

  const composer = page.getByRole("textbox", { name: "Message Review release notes" });
  await composer.focus();
  await trigger(2).hover();
  const popover = page.getByRole("dialog", { name: "Chats" });
  const anchor = (await trigger(2).boundingBox())!;
  await expect.poll(async () => (await popover.boundingBox())?.x).toBeCloseTo(anchor.x, 0);
  await page.mouse.move(20, 400);
  await expect(popover).toBeHidden();
  await expect(composer).toBeFocused();
  await trigger(2).hover();
  await expect(popover).toBeVisible();
  await page.mouse.move(anchor.x + anchor.width / 2, anchor.y + anchor.height + 4);
  await popover.getByRole("button", { name: /^Check browser layout @layout Running$/ }).click();
  await expect(page).toHaveURL(/topic-1$/);
  await expect(page.getByText("Saved reply for websocket:topic-1", { exact: true })).toBeVisible();
  await expect(popover).toBeHidden();
  await trigger(2).focus();
  await page.keyboard.press("Enter");
  await expect(popover).toBeVisible();
  await expect(popover).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await expect(trigger(2)).toBeFocused();
  await trigger(2).click();
  const pin = page.getByRole("button", { name: "Pin panel" });
  await pin.hover();
  await expect(page.getByRole("tooltip", { name: "Pin panel" })).toBeVisible();
  await pin.click();
  const grip = page.getByRole("button", { name: "Move panel" });
  await expect(grip).toBeFocused();
  await expect(page.getByRole("tooltip", { name: "Move panel" })).toBeVisible();
  const before = (await grip.boundingBox())!;
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
  await page.mouse.down();
  await page.mouse.move(before.x - 150, before.y + 120, { steps: 5 });
  await page.mouse.up();
  const moved = (await grip.boundingBox())!;
  expect(moved.x).toBeLessThan(before.x - 100);
  expect(moved.y).toBeGreaterThan(before.y + 90);
  start(2);
  const panelRows = floatingPanel.getByRole("listitem");
  await expect(panelRows.last()).toContainText(titles[2]);
  await expect(page.getByTestId("live-pulse-trigger")).toHaveCount(0);

  // Navigating to Remote management retreats the pinned panel to the top-bar capsule.
  const logo = page.getByTestId("topbar-overview-button");
  const chatLogo = (await logo.boundingBox())!;
  await page.getByRole("button", { name: "Switch host" }).click();
  await page.getByRole("menuitem", { name: "Manage connections" }).click();
  await expect(page.getByRole("region", { name: "Remote connections" })).toBeVisible();
  expect(await logo.boundingBox()).toEqual(chatLogo);
  await expect(floatingPanel).toHaveCount(0);
  await trigger(3).click();
  await expect(popover.getByRole("button", { name: "Pin panel" })).toHaveCount(0);
  await popover.getByRole("button", { name: /^Check browser layout @layout Running$/ }).click();
  await expect(page.getByRole("textbox", { name: "Message Check browser layout" })).toBeVisible();
  await expect(page).toHaveURL(/topic-1$/);
  await expect(grip).toBeVisible();
  expect((await grip.boundingBox())!.x).toBeCloseTo(moved.x, 0);

  // Narrow desktop (<1360px) retreats the pinned panel to the capsule without erasing the saved pin.
  await page.setViewportSize({ width: 1200, height: 800 });
  await expect(floatingPanel).toHaveCount(0);
  await expect(trigger(3)).toBeVisible();
  await trigger(3).click();
  await expect(popover.getByRole("button", { name: "Pin panel" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Mobile uses a bottom sheet without erasing the desktop pin.
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(grip).toHaveCount(0);
  await trigger(3).click();
  const mobileSheet = page.getByRole("dialog", { name: "Chats" });
  await expect(mobileSheet).toBeVisible();
  await expect.poll(async () => {
    const bounds = await mobileSheet.boundingBox();
    return bounds ? bounds.y + bounds.height : 0;
  }).toBeCloseTo(800, 0);
  await expect(mobileSheet.getByRole("button", { name: /^Check browser layout @layout Running$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Pin panel" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Returning to wide desktop restores the pinned panel at its moved position across reloads.
  await page.setViewportSize({ width: 1440, height: 800 });
  await expect(grip).toBeVisible();
  expect((await grip.boundingBox())!.x).toBeCloseTo(moved.x, 0);
  await page.reload();
  await expect(grip).toBeVisible();
  expect((await grip.boundingBox())!.y).toBeCloseTo(moved.y, 0);

  // Explicit unpin restores focus to the top-bar capsule.
  const unpin = page.getByRole("button", { name: "Unpin panel" });
  await unpin.hover();
  await expect(page.getByRole("tooltip", { name: "Unpin panel" })).toBeVisible();
  await unpin.click();
  await expect(trigger(3)).toBeFocused();
});

test("retreats a pinned Chats panel on Overview, Settings, and open Context Inspector", async ({ page }) => {
  await openChats(page, { width: 1440, pinned: true });
  const floatingPanel = page.getByRole("region", { name: "Chats" });
  const trigger = page.getByTestId("live-pulse-trigger");
  await expect(floatingPanel).toBeVisible();

  // Opening Context Inspector retreats the pinned panel so its close/expand controls stay unobstructed.
  await page.getByTestId("composer-context-usage").click();
  const contextSidebar = page.getByTestId("context-sidebar");
  await expect(contextSidebar).toBeVisible();
  await expect(floatingPanel).toHaveCount(0);
  await expect(trigger).toBeVisible();
  await contextSidebar.getByRole("button", { name: "Close" }).click();
  await expect(contextSidebar).toHaveCount(0);
  await expect(floatingPanel).toBeVisible();

  // Overview retreats the pinned panel to avoid duplicating the session list.
  await page.getByTestId("topbar-overview-button").click();
  await expect(page.getByTestId("mission-control-view")).toBeVisible();
  await expect(floatingPanel).toHaveCount(0);
  await expect(trigger).toBeVisible();

  // Settings retreats the pinned panel so right-hand header controls remain unobstructed.
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.locator("[data-settings-scrollport]")).toBeVisible();
  await expect(floatingPanel).toHaveCount(0);
  await expect(trigger).toBeVisible();

  // Narrow half-screen desktop (900px) keeps it retreated even back in Chat.
  await trigger.click();
  await page.getByRole("dialog", { name: "Chats" }).getByRole("button", { name: /^Review release notes/ }).click();
  await expect(floatingPanel).toBeVisible();
  await page.setViewportSize({ width: 900, height: 800 });
  await expect(floatingPanel).toHaveCount(0);
  await expect(trigger).toBeVisible();
});

test("only an explicitly opened chat list takes keyboard focus", async ({ page }) => {
  await openChats(page);
  const trigger = page.getByRole("button", { name: "Chats: 2" });
  const list = page.getByRole("dialog", { name: "Chats" });
  const composer = page.getByRole("textbox", { name: "Message Review release notes" });

  await composer.fill("Unsent");
  await trigger.hover();
  await expect(list).toBeVisible();
  await page.setViewportSize({ width: 600, height: 800 });
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(composer).toBeFocused();
  await page.keyboard.type(" draft");
  await expect(composer).toHaveValue("Unsent draft");

  await page.mouse.move(20, 400);
  await page.setViewportSize({ width: 1440, height: 800 });
  await expect(list).toBeHidden();
  await trigger.hover();
  await expect(list).toBeVisible();
  await trigger.click();
  await expect(list).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(list.getByRole("button", { name: "Pin panel" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(list.getByRole("button", { name: /Review release notes/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();
  await expect(trigger).toBeFocused();

  // Hold only the exit animation so Enter reopens a still-mounted preview.
  await page.addStyleTag({ content: '[role="dialog"][data-state="closed"] { animation-play-state: paused; }' });
  await page.mouse.move(20, 400);
  await trigger.hover();
  await expect(list).toHaveAttribute("data-state", "open");
  await page.mouse.move(20, 400);
  await expect(list).toHaveAttribute("data-state", "closed");
  await page.keyboard.press("Enter");
  await expect(list).toBeFocused();
});
