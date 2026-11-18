import { expect, test, type WebSocketRoute } from "@playwright/test";
import type { ActiveDialogueRow } from "../src/lib/types";

// Use the application shell, not a panel fixture: a visible running topic must count too.
test("keeps a movable desktop list while switching conversations; mobile uses a bottom sheet", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  const titles = ["Review release notes", "Telegram", "Update the guide"];
  const channelKey = "telegram:123:topic:5", channelAlias = "channel.dGVsZWdyYW06MTIzOnRvcGljOjU";
  const sessions = titles.map((title, i) => ({ key: i === 1 ? channelKey : `websocket:topic-${i}`, title,
    ...(i === 1 ? { kind: "channel", chat_id: channelAlias } : {}),
    handle: i < 2 ? { id: `handle_${String(i + 1).padStart(32, "0")}`, name: ["notes", "cats"][i] } : null,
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
    if (url.pathname.endsWith("/webui-thread")) return route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } });
    if (url.pathname === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: {} });
  });
  let socket: WebSocketRoute;
  const commands: unknown[] = [];
  const rows: ActiveDialogueRow[] = [];
  const snapshot = () => JSON.stringify({ event: "active_dialogues", rows });
  await page.routeWebSocket("**/active-dialogues-events*", ws => {
    socket = ws;
    ws.onMessage(raw => {
      const command = JSON.parse(String(raw));
      commands.push(command);
      if (command.type === "get_active_dialogues") ws.send(snapshot());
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
  const trigger = (count: number) => page.getByRole("button", { name: `Active conversations: ${count}` });
  const unpin = page.getByRole("button", { name: "Unpin panel" });
  await unpin.hover();
  await expect(page.getByRole("tooltip", { name: "Unpin panel" })).toBeVisible();
  await unpin.click();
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
  const panelRows = page.getByRole("region", { name: "Active conversations" }).getByRole("listitem");
  await expect(panelRows.last()).toContainText(titles[2]);
  await expect(page.getByTestId("live-pulse-trigger")).toHaveCount(0);
  const row = page.getByRole("button", { name: /^Telegram @cats Running$/ });
  const logo = page.getByTestId("topbar-overview-button");
  const chatLogo = (await logo.boundingBox())!;
  await page.getByRole("button", { name: "Switch host" }).click();
  await page.getByRole("menuitem", { name: "Manage connections" }).click();
  await expect(page.getByRole("region", { name: "Remote connections" })).toBeVisible();
  expect(await logo.boundingBox()).toEqual(chatLogo);
  await expect(grip).toBeVisible();
  expect(await grip.boundingBox()).toEqual(moved);
  await row.click();
  await expect(page.getByRole("textbox", { name: "Message input" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${encodeURIComponent(channelKey)}$`));
  await expect.poll(() => commands).toEqual(expect.arrayContaining([
    { type: "attach", chat_id: channelAlias },
    { type: "update_active_dialogue", key: channelKey, viewed: true, unread: false },
  ]));
  await expect(grip).toBeVisible();
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(grip).toHaveCount(0);
  await trigger(3).click();
  const mobileSheet = page.getByRole("dialog", { name: "Active conversations" });
  await expect(mobileSheet).toBeVisible();
  await expect.poll(async () => {
    const bounds = await mobileSheet.boundingBox();
    return bounds ? bounds.y + bounds.height : 0;
  }).toBeCloseTo(800, 0);
  await expect(row).toBeVisible();
  await expect(page.getByRole("button", { name: "Pin panel" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(grip).toBeVisible();
  expect((await grip.boundingBox())!.x).toBeCloseTo(moved.x, 0);
  await page.reload();
  await expect(grip).toBeVisible();
  expect((await grip.boundingBox())!.y).toBeCloseTo(moved.y, 0);
});
