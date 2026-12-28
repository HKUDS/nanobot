import { expect, test, type Locator, type Page, type WebSocketRoute } from "@playwright/test";
import { sessionHandleColor } from "../src/lib/session-handle";
import type { ActiveDialogueRow } from "../src/lib/types";

test.use({ serviceWorkers: "block" });

const titles = ["Review release notes", "Check browser layout", "Update the guide"];
const channelKey = "telegram:123:topic:5", channelAlias = "channel.dGVsZWdyYW06MTIzOnRvcGljOjU";

type SeedSession = {
  title: string;
  channel?: boolean;
  project?: { path: string; name: string };
  handle?: string;
  row?: Partial<ActiveDialogueRow>;
  reply?: string;
};

async function openActiveTopics(
  page: Page,
  width = 1440,
  sessionTitles: readonly (string | SeedSession)[] = titles,
  split = false,
  panelPrefs?: Record<string, unknown>,
  themeStyle?: "paper" | "sunset",
) {
  await page.setViewportSize({ width, height: 800 });
  await page.addInitScript(({ prefs, style }) => {
    if (!sessionStorage.getItem("__seeded_active_topics")) {
      sessionStorage.setItem("__seeded_active_topics", "1");
      localStorage.clear();
      localStorage.setItem("nanobot.locale", "en");
      if (prefs) localStorage.setItem("nanobot-webui.active-dialogues-panel", JSON.stringify(prefs));
      if (style) localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({ schemaVersion: 1, themeStyle: style }));
    }
  }, { prefs: panelPrefs ?? null, style: themeStyle ?? null });
  const sessions = sessionTitles.map((entry, i) => {
    const spec: SeedSession = typeof entry === "string"
      ? {
        title: entry,
        project: i === 2 ? { path: "/demo/docs", name: "Docs" } : undefined,
        handle: i < 2 ? ["notes", "layout"][i] : undefined,
      }
      : entry;
    return {
      key: spec.channel ? channelKey : `websocket:topic-${i}`,
      ...(spec.channel ? { kind: "channel", chat_id: channelAlias } : {}),
      title: spec.title,
      workspace_scope: spec.project ? { project_path: spec.project.path, project_name: spec.project.name } : undefined,
      handle: spec.handle ? { id: `handle_${String(i + 1).padStart(32, "0")}`, name: spec.handle } : null,
      created_at: "2025-01-02T10:00:00Z",
      updated_at: "2025-01-02T10:05:00Z",
      preview: spec.title,
      seedRow: spec.row,
      reply: spec.reply,
    };
  });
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
      const chatId = key === channelKey ? channelAlias : key.slice("websocket:".length);
      const reply = sessions.find(s => s.key === key)?.reply ?? `Saved reply for ${key}`;
      return route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [
        { event: "message", chat_id: chatId, projection_id: "reply", turn_id: "turn-1", text: reply },
        { event: "turn_end", chat_id: chatId, projection_id: "reply:complete", turn_id: "turn-1",
          usage: { context_tokens: 12_000, prompt_tokens: 12_000 }, context_window_tokens: 128_000 },
      ] } });
    }
    if (url.pathname === "/api/webui/sidebar-state") return route.fulfill({ json: split ? {
      workbench: { version: 1, tabs: { [`tab:${sessions[0].key}`]: {
        explicit: true, title: "Split tab", paneKeys: [sessions[0].key, sessions[1].key], layout: "columns",
      } } },
    } : {} });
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
      else if (command.type === "update_active_dialogue") {
        const target = rows.find(r => r.key === command.key);
        if (target) {
          if (typeof command.pinned === "boolean") {
            target.pinned = command.pinned;
            rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.sequence - b.sequence);
          }
          if (typeof command.unread === "boolean") target.unread = command.unread;
          if (command.viewed) target.viewed_until_ms = Date.now() + 8 * 3600_000;
          ws.send(snapshot());
        }
      }
    });
  });
  await page.goto("/#/chat/websocket%3Atopic-0");
  await expect(page.getByRole("textbox", { name: `Message ${sessions[0].title}` })).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => Boolean(socket)).toBe(true);
  const start = (i: number, override?: Partial<ActiveDialogueRow>) => {
    rows.push({
      key: sessions[i].key,
      sequence: i + 1,
      running: true,
      queued: false,
      unread: false,
      recovery: false,
      viewed_until_ms: 0,
      active_until_ms: 0,
      pinned: false,
      ...sessions[i].seedRow,
      ...override,
    });
    socket.send(snapshot());
  };
  start(0); start(1);
  const update = (i: number, fields: Partial<ActiveDialogueRow>) => {
    Object.assign(rows.find(r => r.key === sessions[i].key)!, fields);
    socket.send(snapshot());
  };
  return { start, update, commands, send: (event: object) => socket.send(JSON.stringify(event)) };
}

test("running topics swap tool icons inside a continuous loading ring", async ({ page }) => {
  const { send } = await openActiveTopics(page);
  const panel = page.getByRole("region", { name: "Active topics" });
  const row = panel.getByRole("button", { name: /Review release notes/ });
  const ring = row.locator(".loading-ring-arc");
  await expect(ring).toBeVisible();
  const arc = await ring.elementHandle();
  const turn = { chat_id: "topic-0", turn_id: "turn-2" };
  send({
    ...turn, event: "goal_status", status: "running", started_at: Date.now() / 1000,
    tool_events: [{ call_id: "init", name: "local_trigger", arguments: {}, phase: "start" }],
  });
  await expect(row.locator('[data-icon="trigger"]')).toBeVisible();
  await expect(row.getByRole("img", { name: "Calling Local trigger" })).toBeVisible();
  function tool(call_id: string, name: string, command: string, phase = "start") {
    send({ ...turn, event: "message", kind: "tool_hint", text: "",
      tool_events: [{ call_id, name, arguments: { command }, phase }] });
  }
  tool("a", "exec", "git status");
  const prompt = row.locator('[data-icon="command-prompt"]');
  await expect(prompt).toBeVisible();
  await expect(row.getByRole("img", { name: "Calling Exec" })).toBeVisible();
  // Check the first render of the new icon, before a delayed exit could finish.
  const firstSwap = await row.evaluateHandle(element => {
    const result: { previousIconVisible?: boolean } = {};
    const observer = new MutationObserver(() => {
      if (!element.querySelector('[data-icon="python"]')) return;
      result.previousIconVisible = !!element.querySelector('[data-icon="command-prompt"]');
      observer.disconnect();
    });
    observer.observe(element, { childList: true, subtree: true });
    return result;
  });
  tool("b", "exec_session", "python3 script.py");
  await expect(row.locator('[data-icon="python"]')).toBeVisible();
  expect(await firstSwap.jsonValue()).toEqual({ previousIconVisible: false });
  await expect(row.getByRole("img", { name: "Calling Python" })).toBeVisible();
  await expect(prompt).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /Check browser layout/ }).locator('[data-icon="python"]')).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  tool("b", "exec_session", "python3 script.py", "end");
  await expect(prompt).toBeVisible();
  await expect(row.locator('[data-icon="python"]')).toHaveCount(0);
  tool("a", "exec", "git status", "error");
  await expect(row.locator('[data-icon="trigger"]')).toBeVisible();
  send({ ...turn, event: "message", kind: "tool_hint", text: "",
    tool_events: [{ call_id: "init", name: "local_trigger", phase: "end" }] });
  await expect(row.locator('[data-icon="trigger"]')).toHaveCount(0);
  // With hints disabled only the status frame arrives, without a command or chat message.
  send({ ...turn, event: "tool_activity", tool_events: [{ call_id: "c", name: "python", phase: "start" }] });
  await expect(row.locator('[data-icon="python"]')).toBeVisible();
  await expect(row.getByRole("img", { name: "Calling Python" })).toBeVisible();
  send({ ...turn, event: "tool_activity", tool_events: [{ call_id: "c", name: "exec", phase: "end" }] });
  await expect(row.locator('[data-icon="python"]')).toHaveCount(0);
  expect(await ring.evaluate((node, previous) => node === previous, arc)).toBe(true);
});

async function minPatchLuma(page: Page, clip: { x: number; y: number; width: number; height: number }): Promise<number> {
  const png = await page.screenshot({ clip });
  return page.evaluate(async (base64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${base64}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let min = 255;
    for (let i = 0; i < data.length; i += 4) {
      const luma = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      if (luma < min) min = luma;
    }
    return Math.round(min);
  }, png.toString("base64"));
}

test("project breathing fill, movable panel/mobile sheet, handle colors across themes, and auto-pin yielding", async ({ context }) => {
  test.setTimeout(120_000);

  // Project fill breathing and unread hold across 1440px and 390px
  for (const width of [1440, 390]) {
    const page = await context.newPage();
    try {
      const { start, update } = await openActiveTopics(page, width, [
        { title: "Open note" },
        { title: "First reply", project: { path: "/demo/core", name: "Core" } },
        { title: "Second reply", project: { path: "/demo/core", name: "Core" }, row: { running: false, unread: true } },
      ], false, { groupBy: "project" });
      start(2);
      const mobile = width === 390;
      const surface = page.getByRole(mobile ? "dialog" : "region", { name: "Active topics" });
      const group = surface.getByTestId(`active-dialogue-${mobile ? "mobile" : "dimension"}-group-project:/demo/core`);
      const folder = group.locator('svg[data-icon="folder"]');
      const show = async () => { if (mobile) await page.getByTestId("live-pulse-trigger").click(); };
      const visit = async (title: string) => {
        await group.click();
        const menu = mobile ? surface : page.getByTestId("active-dialogue-dimension-menu-project:/demo/core");
        await menu.getByRole("button", { name: new RegExp(title) }).click();
        await expect(page.getByRole("textbox", { name: `Message ${title}` })).toBeVisible();
        await show();
      };
      await show();
      await expect(folder).toHaveAttribute("data-activity", "running");
      await expect(folder).toHaveCSS("animation-duration", "4s");
      await expect(folder).not.toHaveCSS("fill", "none");
      const stroke = await folder.evaluate(node => getComputedStyle(node).stroke);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(folder).toHaveCSS("animation-name", "none");
      await expect(folder).not.toHaveCSS("fill", "none");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      update(1, { running: false, unread: true });
      await expect(folder).toHaveAttribute("data-activity", "updated");
      await expect(folder).toHaveCSS("animation-name", "none");
      await expect(folder).not.toHaveCSS("fill", "none");
      await visit("First reply");
      await expect(folder).toHaveAttribute("data-activity", "updated");
      await visit("Second reply");
      await expect(folder).toHaveCSS("fill", "none");
      await expect(folder).toHaveCSS("stroke", stroke);
    } finally {
      await page.close();
    }
  }

  // Movable desktop list while switching conversations; mobile uses a bottom sheet
  {
    const page = await context.newPage();
    try {
      const { start, commands } = await openActiveTopics(page, 1440, [titles[0], { title: "Telegram", handle: "cats", channel: true }, titles[2]]);
      const trigger = (count: number) => page.getByRole("button", { name: `Active topics: ${count}` });
      const unpin = page.getByRole("button", { name: "Unpin panel" });
      const pinned = page.getByRole("region", { name: "Active topics" });
      const viewAll = pinned.getByRole("button", { name: "View all" });
      const headerHeight = await pinned.locator("header").evaluate((el: HTMLElement) => el.offsetHeight);
      const footerHeight = await viewAll.evaluate(el => el.parentElement!.offsetHeight);
      expect(footerHeight).toBe(headerHeight);
      await unpin.hover();
      await expect(page.getByRole("tooltip", { name: "Unpin panel" })).toBeVisible();
      await unpin.click();
      await expect(trigger(2)).toBeFocused();
      const composer = page.getByRole("textbox", { name: "Message Review release notes" });
      await composer.focus();
      await trigger(2).hover();
      const popover = page.getByRole("dialog", { name: "Active topics" });
      const anchor = (await trigger(2).boundingBox())!;
      await expect.poll(async () => (await popover.boundingBox())?.x).toBeCloseTo(anchor.x, 0);
      await page.mouse.move(20, 400);
      await expect(popover).toBeHidden();
      await expect(composer).toBeFocused();
      await trigger(2).hover();
      await expect(popover).toBeVisible();
      await page.mouse.move(anchor.x + anchor.width / 2, anchor.y + anchor.height + 4);
      await popover.getByRole("button", { name: /^Telegram Telegram @cats Running$/ }).click();
      await expect(page).toHaveURL(new RegExp(`${encodeURIComponent(channelKey)}$`));
      await expect(page.getByText(`Saved reply for ${channelKey}`, { exact: true })).toBeVisible();
      await expect(popover).toBeHidden();
      await trigger(2).focus();
      await page.keyboard.press("Enter");
      await expect(popover).toBeVisible();
      await expect(popover).toBeFocused();
      await popover.evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
      await page.keyboard.press("Escape");
      await expect(popover).toBeHidden();
      await expect(trigger(2)).toBeFocused();
      await trigger(2).click();
      await expect(popover.getByText("Active topics", { exact: true })).toBeVisible();
      const pin = page.getByRole("button", { name: "Pin panel" });
      await pin.hover();
      await expect(page.getByRole("tooltip", { name: "Pin panel" })).toBeVisible();
      await pin.click();
      await expect(page.getByRole("region", { name: "Active topics" }).getByText("Active topics", { exact: true })).toBeVisible();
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
      const panelRows = page.getByRole("region", { name: "Active topics" }).getByRole("listitem");
      await expect(panelRows.last()).toContainText(titles[2]);
      await expect(page.getByTestId("live-pulse-trigger")).toHaveCount(0);
      const row = page.getByRole("button", { name: /^Telegram Telegram @cats Running$/ });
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
        { type: "attach", chat_id: channelAlias, include_streams: true },
        { type: "update_active_dialogue", key: channelKey, viewed: true, unread: false },
      ]));
      await expect(grip).toBeVisible();
      await page.setViewportSize({ width: 390, height: 800 });
      await expect(grip).toHaveCount(0);
      await trigger(3).click();
      const mobileSheet = page.getByRole("dialog", { name: "Active topics" });
      await expect(mobileSheet).toBeVisible();
      await expect(mobileSheet.getByRole("heading", { name: "Active topics" })).toBeVisible();
      await expect.poll(async () => {
        const bounds = await mobileSheet.boundingBox();
        return bounds ? bounds.y + bounds.height : 0;
      }).toBeCloseTo(800, 0);
      await expect(row).toBeVisible();
      await expect(page.getByRole("button", { name: "Pin panel" })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1440, height: 800 });
      await expect(grip).toBeVisible();
      expect((await grip.boundingBox())!.x).toBeCloseTo(moved.x, 0);
      await page.reload();
      await expect(grip).toBeVisible();
      expect((await grip.boundingBox())!.y).toBeCloseTo(moved.y, 0);
    } finally {
      await page.close();
    }
  }

  // Handle colors in Active topics and session menu across light and dark themes
  {
    const page = await context.newPage();
    try {
      await page.emulateMedia({ colorScheme: "light" });
      const { start } = await openActiveTopics(page, 1440, [
        { title: titles[0], handle: "notes" },
        { title: titles[1], handle: "layout" },
        { title: titles[2], handle: "docs" },
      ], true);
      start(2);

      async function expectHandleColor(surface: Locator, i: number, name: string) {
        const color = await page.evaluate(value => {
          const reference = document.body.appendChild(document.createElement("span"));
          reference.style.color = value;
          const resolved = getComputedStyle(reference).color;
          reference.remove();
          return resolved;
        }, sessionHandleColor(`handle_${String(i).padStart(32, "0")}`));
        await expect(surface.getByText(`@${name}`, { exact: true })).toHaveCSS("color", color);
      }

      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), colorScheme === "dark");
        await page.getByRole("button", { name: "Active topics: 3" }).click();
        const panel = page.getByRole("dialog", { name: "Active topics" });
        const splitRow = panel.getByTestId("active-dialogue-group-tab:websocket:topic-0");
        await expectHandleColor(panel, 3, "docs");
        await expectHandleColor(splitRow, 1, "notes");
        await splitRow.hover();
        const panes = page.getByTestId("active-dialogue-group-menu-tab:websocket:topic-0");
        await expectHandleColor(panes, 1, "notes");
        await expectHandleColor(panes, 2, "layout");
        await page.keyboard.press("Escape");

        await page.getByTestId("topbar-session-switcher").press("ArrowDown");
        const menu = page.getByTestId("topbar-session-switcher-popover");
        await expectHandleColor(menu, 2, "layout");
        await expectHandleColor(menu, 3, "docs");
        await page.keyboard.press("Escape");
      }
    } finally {
      await page.close();
    }
  }

  // Automatic pinning yields on constrained views, narrow desktop, and open Context Inspector while honoring explicit Pin
  {
    const page = await context.newPage();
    try {
      await openActiveTopics(page, 1440);
      const floatingPanel = page.getByRole("region", { name: "Active topics" });
      const trigger = page.getByTestId("live-pulse-trigger");
      await expect(floatingPanel).toBeVisible();

      await page.getByTestId("composer-context-usage").click();
      const contextSidebar = page.getByTestId("context-sidebar");
      await expect(contextSidebar).toBeVisible();
      await expect(floatingPanel).toHaveCount(0);
      await expect(trigger).toBeVisible();
      await contextSidebar.getByRole("button", { name: "Close" }).click();
      await expect(contextSidebar).toHaveCount(0);
      await expect(floatingPanel).toBeVisible();

      await page.getByTestId("topbar-overview-button").click();
      await expect(page.getByTestId("mission-control-view")).toBeVisible();
      await expect(floatingPanel).toHaveCount(0);
      await expect(trigger).toBeVisible();

      await page.getByTestId("topbar-global-menu").click();
      await page.getByRole("menuitem", { name: /^Settings/ }).click();
      await expect(page.locator("[data-settings-scrollport]")).toBeVisible();
      await expect(floatingPanel).toHaveCount(0);
      await expect(trigger).toBeVisible();

      await trigger.click();
      await page.getByRole("dialog", { name: "Active topics" }).getByRole("button", { name: /^Review release notes/ }).click();
      await expect(floatingPanel).toBeVisible();
      await page.setViewportSize({ width: 900, height: 800 });
      await expect(floatingPanel).toHaveCount(0);
      await expect(trigger).toBeVisible();

      await trigger.click();
      await page.getByRole("button", { name: "Pin panel" }).click();
      await expect(floatingPanel).toBeVisible();
      await page.getByTestId("topbar-global-menu").click();
      await page.getByRole("menuitem", { name: /^Settings/ }).click();
      await expect(page.locator("[data-settings-scrollport]")).toBeVisible();
      await expect(floatingPanel).toBeVisible();
    } finally {
      await page.close();
    }
  }
});

test("bottom edge fade, grouping/filtering, diagonal submenu paths, and focus ownership work cleanly", async ({ context }) => {
  test.setTimeout(120_000);

  // Bottom-edge fade mask only while more topics are below
  {
    const page = await context.newPage();
    try {
      const names = [...titles, ...Array.from({ length: 12 }, (_, i) => `Chat ${i + 4}`)];
      const { start } = await openActiveTopics(page, 1280, names);
      await page.getByRole("button", { name: "Active topics: 2" }).click();
      const panel = page.getByRole("dialog", { name: "Active topics" });
      const list = panel.getByRole("list").first();
      const footer = panel.getByRole("button", { name: "View all" });
      await expect(list).toHaveCSS("mask-image", "none");

      for (let i = 2; i < names.length; i++) start(i);
      const topicButtons = list.locator("button[data-active-dialogue-item]");
      await expect(topicButtons).toHaveCount(names.length);
      await expect(list).toHaveCSS("mask-image", /linear-gradient/);
      await panel.evaluate(node => Promise.all(node.getAnimations().map(a => a.finished)).then(() => {}));
      const footerTop = (await footer.boundingBox())!.y;
      await list.hover();
      await page.mouse.wheel(0, 100);
      await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      await expect(list).toHaveCSS("mask-image", /linear-gradient/);
      await topicButtons.last().focus();
      await expect(list).toHaveCSS("mask-image", "none");
      expect((await footer.boundingBox())!.y).toBeCloseTo(footerTop, 0);

      await panel.getByTestId("active-dialogues-group-trigger").click();
      await page.getByTestId("active-dialogues-group-menu").getByRole("menuitemradio", { name: "Project" }).click();
      await expect(list).toHaveCSS("mask-image", "none");
    } finally {
      await page.close();
    }
  }

  // Standalone topics grouped when Project grouping is restored on mobile
  {
    const page = await context.newPage();
    try {
      await openActiveTopics(page, 390, [{ title: "Release checks" }, { title: "Loose note" }], false, { groupBy: "project" });
      await page.getByRole("button", { name: "Active topics: 2", exact: true }).click();
      const sheet = page.getByRole("dialog", { name: "Active topics" });
      await expect(sheet.getByRole("button", { name: "Group by: Project", exact: true })).toBeVisible();
      await expect(sheet.getByRole("button", { name: /^Release checks/ })).toHaveCount(0);
      await sheet.getByRole("button", { name: "Topics 2", exact: true }).click();
      await expect(sheet.getByRole("button", { name: /^Release checks/ })).toBeVisible();
      await sheet.getByRole("button", { name: /^Loose note/ }).click();
      await expect(page).toHaveURL(/websocket%3Atopic-1$/);
      await expect(page.getByText("Saved reply for websocket:topic-1", { exact: true })).toBeVisible();
      await expect(sheet).toBeHidden();
    } finally {
      await page.close();
    }
  }

  // Group by + Filter across dimensions with cascading submenus, edge collision, and mobile drill-down
  {
    const page = await context.newPage();
    try {
      const future = Date.now() + 8 * 3600_000;
      const seed: SeedSession[] = [
        { title: "Release checks", project: { path: "/demo/atlas", name: "Atlas" }, handle: "atlas-1", row: { running: false, recovery: true } },
        { title: "Release checks", project: { path: "/demo/beacon", name: "Beacon" }, handle: "beacon-1", row: { running: false, unread: true } },
        { title: "Smoke run", project: { path: "/demo/atlas", name: "Atlas" }, handle: "atlas-2", row: { running: false, unread: true } },
        { title: "Docs sweep", project: { path: "/demo/cedar", name: "Cedar" }, handle: "cedar-1", row: { running: false, active_until_ms: future } },
        { title: "Loose note", handle: "inbox-1", row: { running: false, viewed_until_ms: future } },
      ];
      const { start } = await openActiveTopics(page, 1440, seed);
      start(2); start(3); start(4);

      const panel = page.getByRole("region", { name: "Active topics" });
      const groupBtn = panel.getByTestId("active-dialogues-group-trigger");
      const filterBtn = panel.getByTestId("active-dialogues-filter-trigger");
      const filterMenu = page.getByTestId("active-dialogues-filter-menu");
      const selectGroup = async (scope: typeof panel, name: string) => {
        await scope.getByTestId("active-dialogues-group-trigger").click();
        await page.getByTestId("active-dialogues-group-menu").getByRole("menuitemradio", { name }).click();
      };

      const [titleBox, groupBox, filterBox, unpinBox] = (await Promise.all([
        panel.getByText("Active topics", { exact: true }).boundingBox(),
        groupBtn.boundingBox(),
        filterBtn.boundingBox(),
        panel.getByRole("button", { name: "Unpin panel" }).boundingBox(),
      ])).map(b => b!);
      expect(groupBox.x).toBeGreaterThan(titleBox.x);
      expect(filterBox.x).toBeGreaterThan(groupBox.x);
      expect(unpinBox.x).toBeGreaterThan(filterBox.x);
      expect(Math.abs(groupBox.y - unpinBox.y)).toBeLessThanOrEqual(4);

      await selectGroup(panel, "Project");
      for (const name of [/Atlas 2/, /Beacon 1/, /Cedar 1/, /Topics 1/]) {
        await expect(panel.getByRole("button", { name })).toBeVisible();
      }
      await filterBtn.click();
      await filterMenu.getByRole("group", { name: "Status" }).getByRole("checkbox", { name: /New reply/ }).click();
      await expect(filterBtn).toHaveAttribute("data-active", "true");
      await expect(filterBtn).toHaveAttribute("aria-label", "Filter (1)");
      await page.mouse.click(400, 400);
      await expect(filterMenu).toHaveCount(0);

      await expect(panel.getByRole("button", { name: /Atlas 1/ })).toBeVisible();
      await expect(panel.getByRole("button", { name: /Beacon 1/ })).toBeVisible();
      await expect(panel.getByRole("button", { name: /Cedar/ })).toHaveCount(0);
      await expect(panel.getByRole("button", { name: /Topics/ })).toHaveCount(0);

      await panel.getByRole("button", { name: /Beacon 1/ }).hover();
      const beaconMenu = page.getByTestId("active-dialogue-dimension-menu-project:/demo/beacon");
      await expect(beaconMenu).toHaveAttribute("data-side", "left");
      const submenuBox = (await beaconMenu.boundingBox())!;
      expect(submenuBox.x).toBeGreaterThanOrEqual(8);
      expect(submenuBox.x + submenuBox.width).toBeLessThanOrEqual(1440 - 8);
      await beaconMenu.getByRole("button", { name: /Release checks/ }).click();
      await expect(page).toHaveURL(/topic-1$/);

      await selectGroup(panel, "Status");
      await filterBtn.click();
      await filterMenu.getByRole("button", { name: "Clear filters" }).click();
      const projectGroup = filterMenu.getByRole("group", { name: "Project" });
      await projectGroup.getByRole("checkbox", { name: /Atlas/ }).click();
      await projectGroup.getByRole("checkbox", { name: /Topics/ }).click();
      await page.keyboard.press("Escape");

      for (const name of [/Needs attention 1/, /New reply 1/, /Recently viewed 1/]) {
        await expect(panel.getByRole("button", { name })).toBeVisible();
      }
      await expect(panel.getByRole("button", { name: /Recently active/ })).toHaveCount(0);
      await panel.getByRole("button", { name: /Recently viewed 1/ }).hover();
      await page.getByTestId("active-dialogue-dimension-menu-status:viewed").getByRole("button", { name: /Loose note/ }).click();
      await expect(page).toHaveURL(/topic-4$/);

      await filterBtn.click();
      await filterMenu.getByRole("group", { name: "Status" }).getByRole("checkbox", { name: /Recently active/ }).click();
      await page.keyboard.press("Escape");
      await expect(panel.getByText("No matching active topics")).toBeVisible();
      await panel.getByRole("button", { name: "Clear filters" }).click();
      await expect(filterBtn).not.toHaveAttribute("data-active");

      await page.setViewportSize({ width: 390, height: 800 });
      await page.getByTestId("live-pulse-trigger").click();
      const sheet = page.getByRole("dialog", { name: "Active topics" });
      await selectGroup(sheet, "Project");
      await sheet.getByRole("button", { name: /Atlas 2/ }).click();
      await expect(sheet.getByTestId("active-dialogues-mobile-back")).toBeVisible();
      await expect(sheet.getByRole("button", { name: /Smoke run/ })).toBeVisible();
      await sheet.getByTestId("active-dialogues-mobile-back").click();
      await sheet.getByRole("button", { name: /Cedar 1/ }).click();
      await sheet.getByRole("button", { name: /Docs sweep/ }).click();
      await expect(page).toHaveURL(/topic-3$/);
      await expect(sheet).toBeHidden();
    } finally {
      await page.close();
    }
  }

  // Only explicitly opened Active topics list takes keyboard focus
  {
    const page = await context.newPage();
    try {
      await openActiveTopics(page, 1280);
      const trigger = page.getByRole("button", { name: "Active topics: 2" });
      const list = page.getByRole("dialog", { name: "Active topics" });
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
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(list).toBeHidden();
      await trigger.hover();
      await expect(list).toBeVisible();
      await trigger.click();
      await expect(list).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(list.getByTestId("active-dialogues-group-trigger")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(list.getByTestId("active-dialogues-filter-trigger")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(list.getByRole("button", { name: "Pin panel" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(list.getByRole("button", { name: /Review release notes/ })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(list).toBeHidden();
      await expect(trigger).toBeFocused();

      await page.addStyleTag({ content: '[role="dialog"][data-state="closed"] { animation-play-state: paused; }' });
      await page.mouse.move(20, 400);
      await trigger.hover();
      await expect(list).toHaveAttribute("data-state", "open");
      await page.mouse.move(20, 400);
      await expect(list).toHaveAttribute("data-state", "closed");
      await page.keyboard.press("Enter");
      await expect(list).toBeFocused();
    } finally {
      await page.close();
    }
  }

  // Diagonal pointer paths keep cascading group submenu open (uses context clock, run last)
  {
    const page = await context.newPage();
    try {
      await page.clock.install();
      const future = Date.now() + 8 * 3600_000;
      const viewed = { running: false, viewed_until_ms: future };
      const seed: SeedSession[] = [
        { title: "Atlas check", project: { path: "/demo/atlas", name: "Atlas" }, handle: "a1", row: viewed },
        ...["Beacon 1", "Beacon 2", "Beacon 3", "Beacon 4", "Beacon bottom item"].map((title, i) => ({
          title, project: { path: "/demo/beacon", name: "Beacon" }, handle: `b${i + 1}`, row: i === 0 ? { running: false, unread: true } : viewed,
        })),
        { title: "Cedar check", project: { path: "/demo/cedar", name: "Cedar" }, handle: "c1", row: viewed },
        { title: "Loose note", handle: "i1", row: viewed },
      ];
      const { start } = await openActiveTopics(page, 1440, seed);
      for (let i = 2; i < seed.length; i++) start(i);

      const panel = page.getByRole("region", { name: "Active topics" });
      const beaconMenu = page.getByTestId("active-dialogue-dimension-menu-project:/demo/beacon");
      await panel.getByTestId("active-dialogues-group-trigger").click();
      await page.getByTestId("active-dialogues-group-menu").getByRole("menuitemradio", { name: "Project" }).click();

      const sweepToBottom = async (expectedSide: "left" | "right", startXRatio: number) => {
        const rowBox = (await panel.getByRole("button", { name: /Beacon 5/ }).boundingBox())!;
        const from = { x: rowBox.x + rowBox.width * startXRatio, y: rowBox.y + rowBox.height / 2 };
        await page.mouse.move(from.x, from.y);
        await expect(beaconMenu).toHaveAttribute("data-side", expectedSide);
        const bottomItem = beaconMenu.getByRole("button", { name: /Beacon bottom item/ });
        const bottomBox = (await bottomItem.boundingBox())!;
        const to = { x: bottomBox.x + bottomBox.width / 2, y: bottomBox.y + bottomBox.height / 2 };
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 60_000));
        for (let step = 1; step <= 14; step++) {
          const t = step / 14;
          await page.mouse.move(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
          await page.clock.runFor(32);
        }
        await page.clock.resume();
        await expect(beaconMenu).toBeVisible();
        await expect(page.getByTestId("active-dialogue-dimension-menu-project:/demo/cedar")).toHaveCount(0);
        expect(await bottomItem.evaluate(item => item.matches(":hover"))).toBe(true);
        await bottomItem.click();
        await expect(page).toHaveURL(/topic-5$/);
      };

      const beaconRowBox = (await panel.getByRole("button", { name: /Beacon 5/ }).boundingBox())!;
      await page.mouse.move(beaconRowBox.x + beaconRowBox.width * 0.7, beaconRowBox.y + beaconRowBox.height / 2);
      await expect(beaconMenu).toBeVisible();
      await panel.getByTestId("active-dialogues-group-trigger").click();
      const groupMenu = page.getByTestId("active-dialogues-group-menu");
      await expect(groupMenu).toBeVisible();
      await expect(beaconMenu).toHaveCount(0);
      const looseBox = (await panel.getByRole("button", { name: /Topics 1/ }).boundingBox())!;
      await page.mouse.move(looseBox.x + looseBox.width - 12, looseBox.y + looseBox.height / 2);
      await expect(page.locator("[data-active-dialogue-submenu][data-testid^='active-dialogue-dimension-menu-']")).toHaveCount(0);
      await page.mouse.click(looseBox.x + looseBox.width - 12, looseBox.y + looseBox.height / 2);
      await expect(groupMenu).toHaveCount(0);

      await sweepToBottom("left", 0.7);
      const gripBox = (await panel.getByRole("button", { name: "Move panel" }).boundingBox())!;
      await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(40, gripBox.y + gripBox.height / 2, { steps: 6 });
      await page.mouse.up();
      await sweepToBottom("right", 0.3);
    } finally {
      await page.clock.resume();
      await page.close();
    }
  }
});

test("liquid glass layering, overnight pinning TTL, and cross-tab recently viewed visits work cleanly", async ({ context }) => {
  test.setTimeout(120_000);

  // Liquid glass above underlying pane text throughout session, overview, and shell transitions
  {
    const page = await context.newPage();
    try {
      const cdp = await context.newCDPSession(page);
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "no-preference" }] });
      const denseBlock = Array.from({ length: 14 }, () => "**████████████████████████████████████████████████**").join("  \n");
      await openActiveTopics(page, 1440, [
        { title: "Review release notes", handle: "notes", reply: "Short starter note." },
        { title: "Check browser layout", handle: "layout", reply: denseBlock },
      ], false, undefined, "paper");

      const panel = page.getByRole("region", { name: "Active topics" });
      const grip = panel.getByRole("button", { name: "Move panel" });
      const viewAll = panel.getByRole("button", { name: "View all" });
      const topic0Btn = panel.getByRole("button", { name: /^Review release notes/ });
      const topic1Btn = panel.getByRole("button", { name: /^Check browser layout/ });

      await topic1Btn.click();
      await expect(page).toHaveURL(/topic-1$/);
      await expect(page.locator(".thread-message-viewport")).toContainText("████");
      await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-session-transition"))).toBe(false);

      const msgBox = (await page.locator(".thread-message-viewport strong").nth(4).boundingBox())!;
      const gripBox = (await grip.boundingBox())!;
      const viewAllBox = (await viewAll.boundingBox())!;
      const dx = (msgBox.x + 80) - (viewAllBox.x + viewAllBox.width - 55);
      const dy = (msgBox.y + msgBox.height / 2) - (viewAllBox.y + viewAllBox.height / 2);
      await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(gripBox.x + gripBox.width / 2 + dx, gripBox.y + gripBox.height / 2 + dy, { steps: 6 });
      await page.mouse.up();

      const settledFooter = (await viewAll.boundingBox())!;
      const glassClip = {
        x: Math.round(settledFooter.x + settledFooter.width - 70),
        y: Math.round(settledFooter.y + 4),
        width: 56,
        height: Math.max(12, Math.round(settledFooter.height - 8)),
      };

      const settledLuma = await minPatchLuma(page, glassClip);
      expect(settledLuma).toBeGreaterThanOrEqual(140);

      await topic0Btn.click();
      await expect(page).toHaveURL(/topic-0$/);
      await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-session-transition"))).toBe(false);

      await page.evaluate(() => {
        const start = document.startViewTransition.bind(document);
        (window as unknown as Record<string, unknown>).__pauseReady = new Promise<{
          animationName: string;
          viewTransitionName: string;
          opacity: number;
        }>((resolve) => {
          document.startViewTransition = (cb) => {
            const vt = start(cb);
            document.startViewTransition = start;
            void vt.ready.then(() => {
              for (const anim of document.getAnimations()) {
                anim.pause();
                anim.currentTime = 160;
              }
              requestAnimationFrame(() => {
                const viewport = document.querySelector<HTMLElement>(".thread-message-viewport")!;
                const style = getComputedStyle(viewport);
                resolve({
                  animationName: style.animationName,
                  viewTransitionName: style.viewTransitionName,
                  opacity: Number(style.opacity),
                });
              });
            });
            return vt;
          };
        });
      });

      await topic1Btn.click();
      const midSession = await page.evaluate(() => (window as unknown as {
        __pauseReady: Promise<{ animationName: string; viewTransitionName: string; opacity: number }>;
      }).__pauseReady);

      const midSessionLuma = await minPatchLuma(page, glassClip);
      await page.evaluate(() => {
        for (const anim of document.getAnimations()) anim.play();
      });
      await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-session-transition"))).toBe(false);

      expect(midSession.animationName).toBe("session-thread-in");
      expect(midSession.viewTransitionName).toBe("none");
      expect(midSession.opacity).toBeGreaterThan(0.5);
      expect(midSession.opacity).toBeLessThan(1);
      expect(midSessionLuma).toBeGreaterThanOrEqual(140);
      expect(midSessionLuma).toBeLessThan(245);

      await panel.getByRole("button", { name: "Unpin panel" }).click();
      await page.getByTestId("live-pulse-trigger").click();
      await page.getByRole("button", { name: "Pin panel" }).click();
      await expect(panel).toBeVisible();

      const overviewChunk = page.waitForResponse(
        (response) => /\/MissionControlView(?:\.tsx|-[^/]+\.js)(?:\?|$)/.test(response.url()),
      );
      await page.getByTestId("topbar-overview-button").hover();
      await page.evaluate(async (url) => { await import(url); }, (await overviewChunk).url());

      await page.evaluate(() => {
        document.addEventListener("animationstart", function pauseOverview(event) {
          const el = event.target;
          if (!(el instanceof HTMLElement) || !el.matches('[data-testid="mission-control-glass-panel"]')) return;
          for (const anim of el.getAnimations()) {
            anim.pause();
            anim.currentTime = 150;
          }
          document.removeEventListener("animationstart", pauseOverview);
        });
      });

      await page.getByTestId("topbar-overview-button").click();
      const overviewPanel = page.getByTestId("mission-control-glass-panel");
      await expect.poll(() => overviewPanel.evaluate(el => el.getAnimations().some(anim => anim.playState === "paused"))).toBe(true);
      await expect(overviewPanel).toHaveCSS("animation-name", "session-overview-in");
      await expect(overviewPanel).toHaveCSS("view-transition-name", "none");
      await overviewPanel.evaluate(el => { for (const anim of el.getAnimations()) anim.play(); });
      await expect(page.getByTestId("mission-control-view")).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-session-transition"))).toBe(false);

      await page.goto("/#/remote");
      await expect(page.locator('[data-settings-section="remote"]')).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-shell-transition"))).toBe(false);

      await page.evaluate(() => {
        const start = document.startViewTransition.bind(document);
        (window as unknown as Record<string, unknown>).__shellReady = new Promise<{
          animationName: string;
          viewTransitionName: string;
          opacity: number;
        }>((resolve) => {
          document.startViewTransition = (cb) => {
            const vt = start(cb);
            document.startViewTransition = start;
            void vt.ready.then(() => {
              const el = document.querySelector<HTMLElement>("[data-workspace-stage]")!;
              for (const anim of el.getAnimations()) {
                anim.pause();
                anim.currentTime = 150;
              }
              requestAnimationFrame(() => {
                const style = getComputedStyle(el);
                resolve({
                  animationName: style.animationName,
                  viewTransitionName: style.viewTransitionName,
                  opacity: Number(style.opacity),
                });
              });
            });
            return vt;
          };
        });
      });

      await topic1Btn.click();
      const midShell = await page.evaluate(() => (window as unknown as {
        __shellReady: Promise<{ animationName: string; viewTransitionName: string; opacity: number }>;
      }).__shellReady);

      const midShellLuma = await minPatchLuma(page, glassClip);
      await page.evaluate(() => {
        for (const anim of document.getAnimations()) anim.play();
      });
      await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-shell-transition"))).toBe(false);

      expect(midShell.animationName).toBe("zen-view-in");
      expect(midShell.viewTransitionName).toBe("none");
      expect(midShell.opacity).toBeGreaterThan(0.5);
      expect(midShellLuma).toBeGreaterThanOrEqual(140);
      expect(midShellLuma).toBeLessThan(245);
      await page.evaluate(() => { delete document.documentElement.dataset.themeStyle; });
      await expect(panel).toHaveCSS("backdrop-filter", "none");
      expect(await minPatchLuma(page, glassClip)).toBeGreaterThanOrEqual(250);
      await cdp.detach();
    } finally {
      await page.close();
    }
  }

  // Overnight topic pinning across 8-hour TTL and Pinned filter
  {
    const page = await context.newPage();
    try {
      await page.clock.install({ time: new Date("2026-12-10T10:00:00Z") });
      const baseNow = Date.parse("2026-12-10T10:00:00Z");
      const eightHours = 8 * 3_600_000;
      const seed: SeedSession[] = [
        { title: "Quick scratch", handle: "quick", row: { running: false, viewed_until_ms: baseNow + eightHours } },
        { title: "Overnight bug fix", project: { path: "/demo/nanobot", name: "nanobot" }, handle: "tira", row: { running: false, viewed_until_ms: baseNow + eightHours } },
      ];
      const { commands } = await openActiveTopics(page, 1440, seed);
      const panel = page.getByRole("region", { name: "Active topics" });
      const topicRows = panel.locator("button[data-active-dialogue-item]");
      await expect(topicRows).toHaveCount(2);
      await expect(topicRows.nth(0)).toContainText("Quick scratch");
      await expect(topicRows.nth(1)).toContainText("Overnight bug fix");

      await topicRows.nth(1).hover();
      const pinBug = panel.getByTestId("active-dialogue-pin-websocket:topic-1");
      await pinBug.hover();
      await expect(page.getByRole("tooltip", { name: "Pin topic" })).toBeVisible();
      await pinBug.click();
      await expect.poll(() => commands).toContainEqual({ type: "update_active_dialogue", key: "websocket:topic-1", pinned: true });
      await expect(topicRows.nth(0)).toContainText("Overnight bug fix");
      await expect(topicRows.nth(1)).toContainText("Quick scratch");
      await expect(panel.locator('li[role="separator"]')).toHaveCount(1);
      await expect(pinBug).toHaveAttribute("aria-pressed", "true");
      await expect(pinBug).toHaveAttribute("aria-label", "Unpin topic");

      await panel.getByTestId("active-dialogues-filter-trigger").click();
      const filterMenu = page.getByTestId("active-dialogues-filter-menu");
      const pinnedCheckbox = filterMenu.getByRole("group", { name: "Status" }).getByRole("checkbox", { name: /Pinned/ });
      await expect(pinnedCheckbox).toBeVisible();
      await pinnedCheckbox.click();
      await page.keyboard.press("Escape");
      await expect(topicRows).toHaveCount(1);
      await expect(topicRows.first()).toContainText("Overnight bug fix");
      await panel.getByTestId("active-dialogues-filter-trigger").click();
      await filterMenu.getByRole("button", { name: "Clear filters" }).click();
      await page.keyboard.press("Escape");

      await page.clock.fastForward("09:00:00");
      await expect(topicRows).toHaveCount(1);
      await expect(topicRows.first()).toContainText("Overnight bug fix");
      await expect(panel.locator('li[role="separator"]')).toHaveCount(0);

      await pinBug.click();
      await expect.poll(() => commands).toContainEqual({ type: "update_active_dialogue", key: "websocket:topic-1", pinned: false });
      await expect(panel).toHaveCount(0);
    } finally {
      await page.close();
    }
  }
});

// Merged from recently-viewed-dialogues.spec.ts (own context for isolated clock.install)
test("explicit visits reach open and newly connected tabs in the same order without a refresh renewing them", async ({ page }) => {
  const context = page.context();
  const topics = [
    { id: "release", title: "Release notes", prompt: "What changed in this release?", answer: "The release notes are ready for review." },
    { id: "guide", title: "Onboarding guide", prompt: "Where should new teammates start?", answer: "Start with the onboarding checklist." },
  ];
  const sessions = topics.map(({ id, title, prompt }) => ({ key: `websocket:${id}`, title, preview: prompt,
    created_at: "2025-01-02T10:00:00Z", updated_at: "2025-01-02T10:05:00Z" }));
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.clock.install({ time: new Date("2025-02-01T08:00:00Z") });
  const peers = new Set<WebSocketRoute>();
  const rows = new Map<string, ActiveDialogueRow>();
  const snapshot = () => JSON.stringify({ event: "active_dialogues", rows: [...rows.values()] });
  const visits: string[] = [];
  let now = Date.parse("2025-02-01T08:00:00Z");
  await context.route("**/webui/bootstrap*", route => route.fulfill({ json: {
    token: "fixture", api_token: "fixture", ws_path: "/dialogue-events", expires_in: 300,
    terminal: { webui: { capabilities: ["webui.core.v1"] } },
  } }));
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
          viewed_until_ms: now + 8 * 3_600_000, active_until_ms: 0, running: false, queued: false, unread: false, recovery: false, pinned: false });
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
  const select = async (topic: typeof release) => {
    await page.getByRole("button", { name: "Switch project" }).hover();
    await page.getByTestId("topbar-session-switcher").click();
    await page.getByRole("menuitem", { name: new RegExp(topic.title) }).click();
    await read(topic);
  };
  const panel = page.getByRole("region", { name: "Active topics" });
  const viewed = (title: string) => panel.getByRole("button", { name: title, exact: true });
  await page.goto("/#/chat/websocket%3Arelease");
  await read(release);
  await expect(panel).toHaveCount(0);
  await select(guide);
  await expect(viewed(guide.title)).toBeVisible();
  const freshTab = await context.newPage();
  try {
    await freshTab.setViewportSize({ width: 1440, height: 800 });
    await freshTab.goto(page.url());
    const otherRows = freshTab.getByRole("region", { name: "Active topics" }).getByRole("listitem");
    await expect(otherRows).toHaveText([guide.title]);
    now += 3_600_000;
    await page.clock.fastForward("01:00:00");
    await select(release);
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
  } finally {
    await freshTab.close();
  }
  await page.clock.fastForward("00:02:00");
  await expect(viewed(guide.title)).toHaveCount(0);
  await expect(viewed(release.title)).toBeVisible();
  await page.clock.fastForward("01:00:00");
  await expect(panel).toHaveCount(0);
  await read(release);
});
