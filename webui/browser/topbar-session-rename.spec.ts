import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

const key = "websocket:review";
const title = "Review the release checklist";
const secondKey = "websocket:notes";

async function openReview(page: Page, split = false) {
  const sessions = [{ key, title }, ...(split ? [{ key: secondKey, title: "Release notes" }] : [])];
  let sidebar = split ? { workbench: { version: 1, tabs: { [`tab:${key}`]: {
    explicit: true, title: "Review", paneKeys: [key, secondKey], layout: "columns",
  } } } } : {};
  let socket!: WebSocketRoute;
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("__seeded_review")) {
      sessionStorage.setItem("__seeded_review", "1");
      localStorage.clear();
      localStorage.setItem("nanobot.locale", "en");
    }
  });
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

test("leaving a textbox does not let a topic shortcut discard an edit or interrupt a draft", async ({ page }) => {
  const { archiveRequests } = await installArchiveCatalog(page);
  await page.route("**/api/sessions/*/webui-thread*", route => route.fulfill({ json: {
    schemaVersion: 3, projection: "events", events: [
      { event: "user_message", chat_id: "sample-0", turn_id: "t1", input_id: "original", starts_turn: true, text: "Review the outline" },
      { event: "message", chat_id: "sample-0", turn_id: "t1", text: "The outline looks good" },
      { event: "turn_end", chat_id: "sample-0", turn_id: "t1" },
    ],
  } }));
  await page.goto("/#/chat/websocket%3Asample-0");
  await page.locator("[data-user-prompt-id]").hover();
  await page.getByRole("button", { name: "Edit message" }).click();
  const editor = page.getByRole("textbox", { name: "Edit message" });
  await editor.fill("Review the new outline");
  const composer = page.getByRole("textbox", { name: "Message Review the outline" });
  await editor.press("Shift+Escape");
  await expect(composer).toBeFocused();
  await expect(editor).toHaveValue("Review the new outline");
  await page.getByText("The outline looks good", { exact: true }).click();
  await expect(editor).not.toBeFocused();
  await page.keyboard.press("Alt+ArrowDown");
  await expect(editor).toHaveValue("Review the new outline");
  await page.keyboard.press("Control+Shift+e");
  await expect(editor).toHaveValue("Review the new outline");
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "Search" }).press(">");
  await expect(page.getByRole("combobox", { name: "Commands" })).toBeFocused();
  await expect(page.getByRole("option", { name: /Archive session|Next topic/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await editor.press("Escape");
  await composer.fill("Continue here");
  await composer.press("Tab");
  await expect(composer).not.toBeFocused();
  await page.keyboard.press("Control+Shift+e");
  await page.keyboard.press("Alt+ArrowDown");
  await expect(composer).toHaveValue("Continue here");
  expect(archiveRequests).toEqual([]);
  await composer.fill("");
  await composer.press("Alt+ArrowDown");
  await expect(page).toHaveURL(/sample-1$/);
});

test("split panes, breadcrumb rename, topbar tooltips, Settings focus, and project submenus work cleanly", async ({ context }) => {
  test.setTimeout(120_000);

  // Split panes click, divider pixel check, direct dblclick/F2 rename
  {
    const page = await context.newPage();
    try {
      const startReview = await openReview(page, true);
      const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
      const review = breadcrumb.getByRole("button", { name: new RegExp(`^(?:Rename: )?${title}$`) });
      const notes = breadcrumb.getByRole("button", { name: /^(?:Rename: )?Release notes$/ });
      await expect(page.getByRole("banner").getByText("Connected", { exact: true })).toBeAttached();
      startReview();
      await expect(page.getByText("Check the release", { exact: true }).first()).toBeVisible();

      const pane = (await page.getByTestId(`workbench-pane-${key}`).boundingBox())!;
      const x = Math.round(pane.x + pane.width);
      const y = Math.round(pane.y);
      expect(y).toBe(0);
      const pixel = (px: number, py: number) => page.screenshot({ clip: { x: px, y: py, width: 1, height: 1 } });
      expect(await pixel(x, y + 24)).not.toEqual(await pixel(x - 1, y + 24));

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

      await page.keyboard.press("Alt+Shift+ArrowUp");
      const composer = page.getByRole("textbox", { name: `Message ${title}` });
      await expect(composer).toBeFocused();
      await composer.press("?");
      await expect(composer).toHaveValue("?");
      await composer.press("Tab");
      await page.keyboard.press("Alt+Shift+ArrowDown");
      await expect(review).toHaveAttribute("aria-current", "page");
      await composer.press("Control+/");
      const guide = page.getByRole("dialog", { name: "Keyboard shortcuts" });
      await expect(guide.getByText("Archive session")).toBeVisible();
      await expect(guide.getByRole("button", { name: "Commands" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(composer).toBeFocused();
      await composer.press("Control+k");
      const search = page.getByRole("combobox", { name: "Search" });
      await search.press(">");
      const commands = page.getByRole("combobox", { name: "Commands" });
      await expect(commands).toBeFocused();
      await expect(page.getByRole("option", { name: /Archive session/ })).toHaveCount(0);
      await commands.fill("Message navigation");
      await commands.press("Enter");
      await expect(page.getByRole("combobox", { name: "Search messages" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(composer).toBeFocused();
      await expect(composer).toHaveValue("?");
      await composer.press("Control+k");
      await search.press(">");
      await commands.press("Backspace");
      await expect(search).toBeFocused();
      await page.getByRole("button", { name: "Commands", exact: true }).click();
      await commands.fill("pane");
      await commands.press("ArrowDown");
      await expect(page.getByRole("option", { name: /Next pane/ })).toHaveAttribute("aria-selected", "true");
      await commands.press("Enter");
      await expect(page.getByRole("textbox", { name: "Message Published notes" })).toBeFocused();
      await page.keyboard.press("Alt+Shift+ArrowUp");
      await expect(composer).toBeFocused();
      await expect(composer).toHaveValue("?");
    } finally {
      await page.close();
    }
  }

  // Lone session tooltips, instant skip-delay, breadcrumb rename, Settings mouse focus, and mobile More reopen
  {
    const page = await context.newPage();
    try {
      await openReview(page);
      await page.getByRole("textbox", { name: `Message ${title}` }).waitFor();

      // Opening Settings with the mouse returns focus to More without showing its hint
      const more = page.getByTestId("topbar-global-menu");
      await more.click();
      await page.getByRole("menuitem", { name: /Settings/ }).click();
      await expect(page).toHaveURL(/#\/settings/);
      await expect(more).toBeFocused();
      await expect(page.getByRole("tooltip")).toHaveCount(0);
      await page.goBack();
      await expect(page.getByRole("textbox", { name: `Message ${title}` })).toBeVisible();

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
      await page.mouse.move(searchBox.x + searchBox.width / 2, lowerEdgeY, { steps: 12 });
      await expect(newTopic).toHaveAttribute("data-state", "closed");
      await expect(search).toHaveAttribute("data-state", "instant-open");
      await expect(page.getByRole("tooltip")).toHaveText(/Search\s*(Ctrl\+K|⌘K)/);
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
      await expect(capsule.getByText("Topics", { exact: true })).toHaveCSS("font-weight", "500");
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
      await page.keyboard.insertText("Reviewed release checklist");
      await input.press("Enter");
      const savedTitle = breadcrumb.getByRole("button", { name: "Reviewed release checklist" });
      await expect(savedTitle).toBeVisible();
      await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      await expect(savedTitle).not.toBeFocused();
      let loadThread!: () => void;
      const threadGate = new Promise<void>(resolve => { loadThread = resolve; });
      await page.route("**/components/thread/ThreadShell.tsx*", async route => {
        await threadGate;
        await route.continue();
      });
      await page.reload();
      await page.setViewportSize({ width: 390, height: 844 });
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
    } finally {
      await page.close();
    }
  }

  // Project submenu selection, pinned Active topics title visibility, and starting new topics from menus (merged from project-submenu.spec.ts)
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 800 });
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__seeded_project_submenu")) {
          sessionStorage.setItem("__seeded_project_submenu", "1");
          localStorage.clear();
          localStorage.setItem("nanobot.locale", "en");
          localStorage.setItem("nanobot-webui.active-dialogues-panel", JSON.stringify({ pinned: true, position: null }));
        }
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

      await expect(page.getByRole("region", { name: "Active topics" })).toBeVisible();
      const project = page.getByRole("button", { name: "Switch project" });
      const detail = page.locator(".session-crumb-detail");
      await page.mouse.move(720, 400);
      await expect(detail).toHaveCSS("opacity", "1");
      await expect(detail).toHaveCSS("pointer-events", "auto");
      await expect(detail).toBeVisible();

      await project.hover();
      await expect(detail).toHaveCSS("opacity", "1");
      await expect(detail).toHaveCSS("pointer-events", "auto");

      await page.getByRole("button", { name: "Unpin panel" }).click();
      await expect(page.getByRole("region", { name: "Active topics" })).toHaveCount(0);
      await page.mouse.move(720, 400);
      await expect(detail).toHaveCSS("opacity", "1");
      await expect(detail).toHaveCSS("pointer-events", "auto");

      // Check glyph containment, arrow rotation, and hovered project submenu selection
      const label = page.getByRole("button", { name: "Field guide", exact: true }).getByText("Field guide");
      expect(await label.evaluate(el => {
        const text = document.createRange();
        text.selectNodeContents(el);
        const bounds = el.getBoundingClientRect();
        const glyphs = text.getBoundingClientRect();
        return glyphs.top >= bounds.top && glyphs.bottom <= bounds.bottom;
      })).toBe(true);
      const arrow = project.locator('[data-icon="chevron-right"]');
      await expect(arrow).toHaveCSS("transform", "none");
      await project.click();
      await expect(arrow).toHaveCSS("transform", "matrix(0, 1, -1, 0, 0, 0)");
      await page.getByRole("menuitem", { name: "Cover design" }).hover();
      const session = page.getByRole("menuitem", { name: "Choose a cover" });
      await expect(session).toBeVisible();
      await expect.poll(() => session.evaluate(item => {
        const { x, y, width, height } = item.getBoundingClientRect();
        return item.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      })).toBe(true);
      await session.click();
      await expect(page).toHaveURL(/#\/chat\/websocket%3Asample-4$/);

      // Start new topics from session switcher and project submenu
      await page.goto("/#/chat/websocket%3Asample-0");
      await page.getByTestId("topbar-session-switcher").click();
      await page.getByTestId("topbar-session-switcher-popover").getByRole("menuitem", { name: "New topic" }).click();
      await expect(page).toHaveURL(/#\/new$/);
      await expect(page.getByRole("button", { name: "Switch directory" })).toHaveText("Field guide");

      await page.goto("/#/chat/websocket%3Asample-0");
      await project.click();
      await page.getByRole("menuitem", { name: "Cover design" }).hover();
      await page.getByRole("menuitem", { name: "New topic" }).click();
      await expect(page).toHaveURL(/#\/new$/);
      await expect(page.getByRole("button", { name: "Switch directory" })).toHaveText("Cover design");
      await page.evaluate(() => localStorage.clear());
    } finally {
      await page.close();
    }
  }

  // Navigation clears pending and visible hints on persistent top bar (uses context clock, run last)
  {
    const page = await context.newPage();
    try {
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
    } finally {
      await page.close();
    }
  }
});

test.describe("mobile overflow menu", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: "block" });

  test("handles touch rename focus, Settings/Language menus, and overflow search/navigation/host actions", async ({ context }) => {
    // Page 1: touch rename Enter + More Settings focus & Language choices across portrait & landscape
    {
      const page = await context.newPage();
      try {
        await openReview(page);
        const more = page.getByTestId("topbar-global-menu");
        await more.tap();
        await page.getByRole("menuitem", { name: "Rename" }).tap();
        await page.getByRole("textbox", { name: "Topic name" }).press("Enter");
        await expect(more).toBeFocused();
        await expect(page.getByRole("tooltip")).toHaveCount(0);

        await more.tap();
        await page.getByRole("menuitem", { name: "Keyboard shortcuts" }).tap();
        const guide = page.getByRole("dialog", { name: "Keyboard shortcuts" });
        await expect(guide.getByText("Archive session")).toBeInViewport();
        await guide.getByRole("button", { name: "Commands" }).tap();
        await expect(page.getByRole("combobox", { name: "Commands" })).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(more).toBeFocused();

        await more.tap();
        await page.getByRole("menuitem", { name: /Settings/ }).tap();
        await expect(page).toHaveURL(/#\/settings/);
        await expect(more).toBeFocused();
        await expect(page.getByRole("tooltip")).toHaveCount(0);

        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await expect(more).toBeFocused();
        await expect(page.getByRole("tooltip")).toHaveText("More");

        const backToChat = page.getByTestId("topbar-back-to-chat");
        await backToChat.hover();
        const offset = await backToChat.evaluate(async button => {
          const arrow = button.querySelector("svg")!;
          await Promise.all(arrow.getAnimations().map(animation => animation.finished));
          const icon = arrow.getBoundingClientRect();
          const capsule = button.getBoundingClientRect();
          return icon.x + icon.width / 2 - (capsule.x + capsule.width / 2);
        });
        expect(offset).toBe(0);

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
        await page.evaluate(() => localStorage.clear());
      } finally {
        await page.close();
      }
    }

    // Page 2: search, prompt navigation, and host switcher inside mobile More
    {
      const page = await context.newPage();
      try {
        const mobileKey = "websocket:mobile-menu";
        await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
        await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
          token: "test", api_token: "test", ws_path: "/mobile-menu-events", expires_in: 300,
          terminal: { webui: { capabilities: ["webui.core.v1"] } },
        } }));
        let socket!: WebSocketRoute;
        await page.routeWebSocket("**/mobile-menu-events*", ws => { socket = ws; });
        await page.route("**/api/**", route => {
          const url = new URL(route.request().url());
          if (url.pathname === "/api/sessions") return route.fulfill({ json: url.searchParams.has("view")
            ? { keys: [mobileKey] } : { sessions: url.searchParams.get("archived") === "true" ? [] : [{ key: mobileKey, title: "Mobile menu check", preview: "Mobile menu check" }] } });
          if (url.pathname === "/api/remote-instances") return route.fulfill({ json: { available: true, machine_name: "Local machine", profiles: [] } });
          if (url.pathname === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
          if (url.pathname.endsWith("/webui-thread")) return route.fulfill({ json: {
            schemaVersion: 3,
            projection: "events",
            events: [
              { event: "user_message", chat_id: "mobile-menu", projection_id: "p1", turn_id: "t1", starts_turn: true, text: "First prompt", created_at: 1_700_000_000 },
              { event: "message", chat_id: "mobile-menu", projection_id: "a1", turn_id: "t1", text: "First reply", created_at: 1_700_000_005 },
              { event: "user_message", chat_id: "mobile-menu", projection_id: "p2", turn_id: "t2", starts_turn: true, text: "Second prompt", created_at: 1_700_000_010 },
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
        const capsule = page.getByTestId("topbar-right-capsule");
        const copy = page.locator("[data-message-mobile-actions] [data-message-block-copy-action]").first();
        for (const action of [more, copy]) {
          const button = (await action.boundingBox())!;
          const icon = (await action.locator("svg").boundingBox())!;
          expect.soft(button.width).toBeGreaterThanOrEqual(44);
          expect.soft(icon.width).toBe(16);
          expect.soft(icon.x + icon.width / 2).toBeCloseTo(button.x + button.width / 2, 1);
        }
        for (const width of [700, 390]) {
          await page.setViewportSize({ width, height: 844 });
          const [pill, button] = await Promise.all([capsule.boundingBox(), more.boundingBox()]);
          expect.soft(button!.x + button!.width / 2).toBeCloseTo(pill!.x + pill!.width / 2, 1);
        }
        await more.tap();
        await expect(page.getByRole("menuitem", { name: "Message navigation" })).toBeVisible();
        await expect.poll(() => more.evaluate(button => button.getAnimations().length)).toBe(0);
        await expect(more).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await expect(page.getByRole("menuitem", { name: "Automations for this chat" })).toBeVisible();
        await expect(page.getByRole("menuitem", { name: "Automations", exact: true })).toBeVisible();
        await expect(page.getByRole("menuitem", { name: "Search" })).toBeVisible();
        await expect(page.getByRole("menuitem", { name: /Switch host/ })).toBeVisible();
        await expect(page.getByRole("menu").locator("kbd")).toHaveCount(0);

        const dismissDialog = async (name: string) => {
          const dialog = page.getByRole("dialog", { name, exact: true });
          await dialog.click({ trial: true });
          await page.keyboard.press("Escape");
          await expect(dialog).toBeHidden();
        };
        const navigate = page.getByRole("menuitem", { name: "Message navigation" });
        await navigate.tap();
        await dismissDialog("My messages");
        await expect.soft(more).toBeFocused();

        await more.tap();
        await page.getByRole("menuitem", { name: "Keyboard shortcuts" }).tap();
        await page.getByRole("button", { name: "Commands" }).tap();
        await page.getByRole("option", { name: /Message navigation/ }).tap();
        await dismissDialog("My messages");
        await expect(more).toBeFocused();

        await more.tap();
        await page.keyboard.press("End");
        await navigate.tap();
        await expect(page.getByRole("combobox", { name: "Search messages" })).toBeFocused();
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Enter");
        await expect(page.getByRole("dialog", { name: "My messages" })).toBeHidden();
        const destination = page.locator('[data-user-prompt-id="p2"]');
        const bubble = destination.locator("[data-user-text-bubble]");
        await expect(bubble).toBeFocused();
        await expect(bubble).toHaveCSS("outline-style", "solid");
        await page.keyboard.press("Tab");
        await expect(destination.locator("[data-message-block-copy-action]")).toBeFocused();
        await expect(bubble).not.toHaveAttribute("tabindex");

        await more.tap();
        await navigate.tap();
        await page.getByRole("option", { name: "Jump to message: First prompt" }).tap();
        const first = page.locator('[data-user-prompt-id="p1"] [data-user-text-bubble]');
        await expect(first).toBeFocused();
        await expect(first).toHaveCSS("outline-style", "none");

        await more.click();
        await page.getByRole("menuitem", { name: "Automations for this chat" }).click();
        await dismissDialog("Automations");

        await more.click();
        await page.getByRole("menuitem", { name: /Switch host/ }).click();
        await dismissDialog("Switch host");

        await more.click();
        await page.getByRole("menuitem", { name: "Search" }).click();
        await expect(page.getByRole("dialog", { name: "Search" })).toBeVisible();

        // The embedded app owns the only host switcher, including in Settings.
        await page.route("**/host-shell", route => route.fulfill({ contentType: "text/html",
          body: '<iframe width="390" height="844" src="/#/new"></iframe>' }));
        await page.goto("/host-shell");
        const embedded = page.frameLocator("iframe");
        await expect(embedded.getByTestId("topbar-global-menu")).toBeVisible();
        const nonce = await page.evaluate(() => crypto.randomUUID());
        const setHost = (name: string) => page.evaluate(({ nonce, name }) => document.querySelector("iframe")!.contentWindow!.postMessage({
          channel: "nanobot.host-navigation.v1", type: "init", nonce, name, hostname: `${name}.example`,
        }, location.origin), { nonce, name });
        await setHost("prod-01");
        const host = embedded.locator("[data-workspace-topbar] [data-host-switcher]");
        await expect(host).toBeVisible();
        await host.evaluate(() => { location.hash = "#/settings?section=appearance"; });
        await expect(embedded.getByText("Reading text size", { exact: true })).toBeVisible();
        expect.soft(await embedded.locator("[data-host-switcher]:visible").count()).toBe(1);
        const name = host.locator("span[data-sidebar-host-label]");
        await expect(name).toHaveText("prod-01");
        const connected = await name.boundingBox();
        await socket.close({ code: 1011 });
        await expect(host.getByRole("status")).toHaveText("prod-01, prod-01.example, Reconnecting");
        expect.soft(await name.boundingBox()).toEqual(connected);
        expect(await name.evaluate(el => el.clientWidth >= el.scrollWidth)).toBe(true);
        const longName = "production-eu-west-database-primary-02";
        await setHost(longName);
        await expect(name).toHaveText(longName);
        const settings = embedded.getByTestId("topbar-left-capsule").getByText("Settings", { exact: true });
        expect(await settings.evaluate(el => el.clientWidth)).toBeGreaterThan(24);
        // The distinguishing number must remain in the visible part of the label.
        expect(await name.evaluate(el => {
          const range = document.createRange();
          const end = el.lastChild!;
          range.selectNodeContents(end);
          const suffix = range.getBoundingClientRect();
          return suffix.width > 0 && suffix.right <= el.getBoundingClientRect().right + 1;
        })).toBe(true);
      } finally {
        await page.close();
      }
    }
  });
});
