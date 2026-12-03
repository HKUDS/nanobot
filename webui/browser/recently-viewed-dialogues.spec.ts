import { expect, test, type WebSocketRoute } from "@playwright/test";
import type { ActiveDialogueRow } from "../src/lib/types";

test("explicit visits reach open and newly connected tabs in the same order without a refresh renewing them", async ({ page }) => {
  const topics = [
    { id: "release", title: "Release notes", prompt: "What changed in this release?", answer: "The release notes are ready for review." },
    { id: "guide", title: "Onboarding guide", prompt: "Where should new teammates start?", answer: "Start with the onboarding checklist." },
  ];
  const sessions = topics.map(({ id, title, prompt }) => ({ key: `websocket:${id}`, title, preview: prompt,
    created_at: "2025-01-02T10:00:00Z", updated_at: "2025-01-02T10:05:00Z" }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  const context = page.context();
  await context.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.clock.install({ time: new Date("2025-02-01T08:00:00Z") });
  await context.route("**/webui/bootstrap*", route => route.fulfill({ json: {
    token: "fixture", api_token: "fixture", ws_path: "/dialogue-events", expires_in: 300,
    terminal: { webui: { capabilities: ["webui.core.v1"] } },
  } }));
  const peers = new Set<WebSocketRoute>();
  const rows = new Map<string, ActiveDialogueRow>();
  const snapshot = () => JSON.stringify({ event: "active_dialogues", rows: [...rows.values()] });
  const visits: string[] = [];
  let now = Date.parse("2025-02-01T08:00:00Z");
  await context.routeWebSocket("**/dialogue-events*", ws => {
    peers.add(ws);
    ws.onClose(() => { peers.delete(ws); });
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw));
      if (frame.type === "get_active_dialogues") {
        ws.send(snapshot());
      } else if (frame.type === "update_active_dialogue" && frame.viewed) {
        visits.push(frame.key);
        rows.set(frame.key, { key: frame.key, sequence: rows.get(frame.key)?.sequence ?? rows.size + 1,
          viewed_until_ms: now + 8 * 3_600_000, active_until_ms: 0, running: false, queued: false, unread: false, recovery: false });
        for (const peer of peers) peer.send(snapshot());
      }
    });
  });
  await context.route("**/api/**", route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === "/api/sessions") return route.fulfill({ json: searchParams.has("view")
      ? { keys: sessions.map(s => s.key) } : { sessions: searchParams.get("archived") === "true" ? [] : sessions } });
    if (pathname.endsWith("/webui-thread")) {
      const topic = topics.find(t => decodeURIComponent(pathname).includes(`/websocket:${t.id}/`))!;
      return route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [
        { event: "user_message", chat_id: topic.id, projection_id: "prompt", turn_id: "turn", starts_turn: true, text: topic.prompt },
        { event: "message", chat_id: topic.id, projection_id: "answer", turn_id: "turn", text: topic.answer },
      ] } });
    }
    if (pathname === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: {} });
  });

  const [release, guide] = topics;
  const read = async (topic: typeof release) => {
    await expect(page).toHaveURL(new RegExp(`${topic.id}$`));
    await expect(page.getByText(topic.answer, { exact: true })).toBeVisible();
  };
  const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
  const switcher = breadcrumb.getByRole("button", { name: "Switch session" });
  const openSwitcher = async (current: typeof release, destination: typeof release) => {
    await breadcrumb.getByRole("button", { name: "Home", exact: true }).hover();
    const label = breadcrumb.getByRole("button", { name: current.title });
    await label.focus();
    await page.keyboard.press("Tab");
    await expect(switcher).toBeFocused();
    const anchor = await switcher.boundingBox();
    await page.keyboard.press("Enter");
    const option = page.getByRole("menuitem", { name: destination.title });
    await option.hover(); // The pointer is now outside the breadcrumb.
    await expect(page.getByRole("menuitem", { name: current.title })).toHaveCount(0);
    await expect.poll(() => label.evaluate(node =>
      node.checkVisibility({ opacityProperty: true, visibilityProperty: true }))).toBe(true);
    expect(await switcher.boundingBox()).toEqual(anchor);
    return option;
  };
  const panel = page.getByRole("region", { name: "Active conversations" });
  const viewed = (title: string) => panel.getByRole("button", { name: title, exact: true });
  await page.goto("/#/chat/websocket%3Arelease");
  await read(release);
  await expect(panel).toHaveCount(0); // Deep link alone is not a selection.
  const guideOption = await openSwitcher(release, guide);
  await page.keyboard.press("Escape");
  await expect(switcher).toBeFocused();
  await switcher.click();
  await guideOption.click();
  await read(guide);
  await expect(viewed(guide.title)).toBeVisible();
  const freshTab = await context.newPage();
  await freshTab.goto(page.url());
  const otherRows = freshTab.getByRole("region", { name: "Active conversations" }).getByRole("listitem");
  await expect(otherRows).toHaveText([guide.title]);
  now += 3_600_000;
  await page.clock.fastForward("01:00:00");
  const releaseOption = await openSwitcher(guide, release);
  await releaseOption.click();
  await read(release);
  await expect(otherRows).toHaveText([guide.title, release.title]);
  await expect(viewed(guide.title)).toBeVisible();
  await expect(viewed(release.title)).toHaveAttribute("aria-current", "page");
  await page.clock.fastForward("06:59:00");
  await page.reload();
  await read(release);
  await expect(viewed(guide.title)).toBeVisible();
  await expect(viewed(release.title)).toBeVisible();
  await expect(panel.getByRole("listitem")).toHaveText([guide.title, release.title]);
  expect(visits).toEqual([`websocket:${guide.id}`, `websocket:${release.id}`]);
  await freshTab.close();
  await page.clock.fastForward("00:02:00");
  await expect(viewed(guide.title)).toHaveCount(0);
  await expect(viewed(release.title)).toBeVisible();
  await page.clock.fastForward("01:00:00");
  await expect(panel).toHaveCount(0); // Refresh did not renew even the open thread.
  await read(release);
});
