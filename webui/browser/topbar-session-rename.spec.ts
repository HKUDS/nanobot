import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// The fixture serves its API through Playwright routes, not the service worker.
test.use({ serviceWorkers: "block" });

const key = "websocket:review";
const title = "Review the release checklist";
const secondKey = "websocket:notes";
async function openReview(page: Page, split = false) {
  const sessions = [{ key, title }, ...(split ? [{ key: secondKey, title: "Release notes" }] : [])];
  let sidebar = split ? { workbench: { version: 1, tabs: { [`tab:${key}`]: {
    explicit: true, title: "Review", paneKeys: [key, secondKey], layout: "columns",
  } } } } : {};
  let socket!: WebSocketRoute;
  const sent: { chat_id: string; content: string; media?: { reference: string; name?: string }[] }[] = [];
  const model = { model: "gpt-5.4", provider: "openai", resolved_provider: "openai",
    max_tokens: 8192, context_window_tokens: 200_000 };
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
    token: "test", api_token: "test", ws_path: "/rename-events", expires_in: 300,
    terminal: { webui: { capabilities: ["webui.core.v1"] } },
  } }));
  await page.routeWebSocket("**/rename-events*", ws => {
    socket = ws;
    ws.onMessage(data => {
      const request = JSON.parse(String(data));
      if (request.type === "attach") {
        ws.send(JSON.stringify({ event: "attached", chat_id: request.chat_id }));
      } else if (request.type === "message") {
        const { chat_id, content, media, turn_id } = request;
        sent.push({ chat_id, content, ...(media ? { media } : {}) });
        ws.send(JSON.stringify({ event: "message_accepted", chat_id, turn_id }));
      }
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
    if (url.pathname === "/api/settings") return route.fulfill({ json: {
      agent: { ...model, has_api_key: true, model_preset: "default" },
      providers: [{ name: "openai", label: "OpenAI", configured: true, auth_type: "api_key" }],
      channels: [],
      model_presets: [{ ...model, name: "default", label: "Default", active: true, is_default: true }],
      model_call_order: ["default"],
    } });
    if (url.pathname.endsWith("/webui-thread")) return route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto("/#/chat/websocket%3Areview");
  const startReview = (reply?: string) => {
    const turn = { chat_id: "review", turn_id: "check" };
    socket.send(JSON.stringify({ ...turn, event: "user_message",
      active_turn_id: "check", starts_turn: true, text: "Check the release" }));
    if (reply) {
      socket.send(JSON.stringify({ ...turn, event: "message", text: reply }));
      socket.send(JSON.stringify({ ...turn, event: "turn_end" }));
    }
  };
  const enableUpload = () => socket.send(JSON.stringify({
    event: "ready", chat_id: "review", client_id: "test",
    upload: { path: "/api/attachments", token: "test" },
  }));
  return { startReview, enableUpload, sent };
}

test("switches split panes with a click and renames directly from the current title", async ({ page }) => {
  const { startReview } = await openReview(page, true);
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

test("context clicks and focus in another split pane do not retarget the draft or the send", async ({ page }) => {
  await page.context().route("https://example.test/**", route => route.fulfill({ status: 204 }));
  const { startReview, sent } = await openReview(page, true);
  await expect(page.getByRole("banner").getByText("Connected", { exact: true })).toBeAttached();
  startReview("Open the [checklist link](https://example.test/checklist).");
  const reviewPane = page.getByTestId(`workbench-pane-${key}`);
  const message = reviewPane.getByText("Check the release", { exact: true }).first();
  const link = reviewPane.getByRole("link", { name: "checklist link" });
  const copy = reviewPane.locator("[data-thread-display-unit]")
    .filter({ has: page.getByRole("link", { name: "checklist link" }) })
    .getByRole("button", { name: /^Cop(?:y|ied)$/ });
  await expect(link).toBeVisible();
  await page.getByRole("navigation", { name: "Breadcrumb" })
    .getByRole("button", { name: /^(?:Rename: )?Release notes$/ }).click();
  const composer = page.getByTestId("workbench-composer-host");
  const draft = composer.getByRole("textbox");
  const target = composer.getByTestId("workbench-composer-target");
  await draft.fill("Only for release notes");

  async function expectNotesDraft() {
    await expect(page.getByTestId(`workbench-pane-${secondKey}`)).toHaveAttribute("data-active", "true");
    await expect(target).toHaveText("Release notes");
    await expect(draft).toHaveValue("Only for release notes");
  }

  for (const [label, control] of [["text", message], ["link", link], ["button", copy]] as const) {
    for (const gesture of ["right click", "Control-click"]) {
      await test.step(`${gesture} on ${label}`, async () => {
        await draft.focus();
        if (control === copy) await link.hover(); // Reveal the reply actions.
        await control.click(gesture === "right click" ? { button: "right" } : { modifiers: ["Control"] });
        await expectNotesDraft();
      });
    }
  }
  await link.focus();
  await expect(link).toBeFocused();
  await expectNotesDraft();
  await draft.press("Enter");
  await expect.poll(() => sent).toEqual([{ chat_id: "notes", content: "Only for release notes" }]);

  await message.click();
  await expect(reviewPane).toHaveAttribute("data-active", "true");
  await expect(target).toHaveText(title);
  await target.press("Enter");
  await page.getByRole("menuitem", { name: "Release notes", exact: true }).press("Enter");
  await expect(target).toHaveText("Release notes");
});

test("asking about selected text activates the source pane and sends the quote there", async ({ page }) => {
  const { startReview, sent } = await openReview(page, true);
  await expect(page.getByRole("banner").getByText("Connected", { exact: true })).toBeAttached();
  const quote = "The checklist covers all four releases.";
  startReview(quote);
  const reviewPane = page.getByTestId(`workbench-pane-${key}`);
  const reply = reviewPane.getByText(quote, { exact: true });
  await expect(reply).toBeVisible();

  const notes = page.getByRole("navigation", { name: "Breadcrumb" })
    .getByRole("button", { name: /^(?:Rename: )?Release notes$/ });
  await notes.click();
  const composer = page.getByTestId("active-pane-composer");
  const target = composer.getByTestId("workbench-composer-target");
  const draft = composer.getByRole("textbox");
  await expect(target).toHaveText("Release notes");
  await draft.fill("Unsubmitted release notes");

  // Set the selection without a pane click, as when a drag ends outside the pane.
  await reply.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole("button", { name: "Ask about selection" }).click();
  await expect(reviewPane).toHaveAttribute("data-active", "true");
  await expect(target).toHaveText(title);
  await expect(composer.getByLabel("Quoted context")).toHaveText(quote);
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue("");

  await draft.fill("Can you explain this?");
  await draft.press("Enter");
  await expect.poll(() => sent).toEqual([{
    chat_id: "review", content: `> [!QUOTE]\n> ${quote}\n\nCan you explain this?`,
  }]);
  await notes.click();
  await expect(target).toHaveText("Release notes");
  await expect(draft).toHaveValue("Unsubmitted release notes");
  await expect(composer.getByLabel("Quoted context")).toHaveCount(0);
});

test("switching panes during an attachment upload does not change the submitted chat", async ({ page }) => {
  const { enableUpload, sent } = await openReview(page, true);
  await expect(page.getByRole("banner").getByText("Connected", { exact: true })).toBeAttached();
  enableUpload();
  let releaseUpload!: () => void;
  const uploadPending = new Promise<void>(resolve => { releaseUpload = resolve; });
  await page.route("**/api/attachments", async route => {
    await uploadPending;
    await route.fulfill({ status: 201, json: { reference: "checklist-ref" } });
  });

  const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
  const composer = page.getByTestId("active-pane-composer");
  const draft = composer.getByRole("textbox");
  const target = composer.getByTestId("workbench-composer-target");
  await expect(target).toHaveText(title);
  await draft.fill("Review this file");
  await composer.locator('input[type="file"]').setInputFiles({
    name: "checklist.txt", mimeType: "text/plain", buffer: Buffer.from("checklist"),
  });
  await expect(composer.getByRole("button", { name: "Send message" })).toBeEnabled();
  const upload = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/attachments");
  try {
    await draft.press("Enter");
    await upload;
    expect(sent).toEqual([]);
    await breadcrumb.getByRole("button", { name: /^(?:Rename: )?Release notes$/ }).click();
    await expect(target).toHaveText("Release notes");
    await expect(draft).toHaveValue("");
    await draft.fill("Unsubmitted notes draft");
  } finally {
    releaseUpload();
  }
  await expect.poll(() => sent).toEqual([{
    chat_id: "review", content: "Review this file", media: [{ reference: "checklist-ref", name: "checklist.txt" }],
  }]);
  await expect(draft).toHaveValue("Unsubmitted notes draft");
  await breadcrumb.getByRole("button", { name: new RegExp(`^(?:Rename: )?${title}$`) }).click();
  await expect(draft).toHaveValue("");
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
    await page.getByRole("menuitem", { name: "Automations" }).first().click();
    await dismissDialog("Automations");

    await more.click();
    await page.getByRole("menuitem", { name: /Switch host/ }).click();
    await dismissDialog("Switch host");

    await more.click();
    await page.getByRole("menuitem", { name: "Search" }).click();
    await expect(page.getByRole("dialog", { name: "Search" })).toBeVisible();
  });
});
