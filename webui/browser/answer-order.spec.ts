import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import type { InboundEvent, ThreadProjectionEvent } from "../src/lib/types";

const chatId = "answer-order";
const turnId = "answer-order-turn";
const source = { provider: "fixture", model: "fixture", preset: "fixture" };
const base = { chat_id: chatId, turn_id: turnId };

async function openThread(page: Page, events: ThreadProjectionEvent[] = [], locale = "en", reconnect = false) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript((language) => { localStorage.setItem("nanobot.locale", language); }, locale);
  await page.route("**/api/**", (route) => route.fulfill({ status: 404, json: {} }));
  await page.route("**/api/commands", (route) => route.fulfill({ json: { commands: [] } }));
  await page.route("**/api/sessions/*/webui-thread?*", (route) => {
    const requestedPath = decodeURIComponent(new URL(route.request().url()).pathname);
    const history = requestedPath.includes(`/sessions/websocket:${chatId}/`) ? events : [];
    return route.fulfill({ json: {
      schemaVersion: 3, projection: "events", events: history, has_more: false,
      has_pending_tool_calls: history.length > 0,
    } });
  });
  let socket!: WebSocketRoute;
  let attachmentCount = 0;
  const attached = new Set<string>();
  await page.routeWebSocket("**/answer-order-socket", (route) => {
    socket = route;
    route.onMessage((raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.type === "attach") {
        attached.add(frame.chat_id);
        if (frame.chat_id === chatId) attachmentCount += 1;
        route.send(JSON.stringify({ event: "attached", chat_id: frame.chat_id }));
      }
    });
  });
  await page.goto(`/browser/fixture.html?case=answer-order${reconnect ? "&reconnect=1" : ""}`);
  // The load event does not await the fixture module's asynchronous startup.
  await page.evaluate(async (entry) => { await import(entry); }, "/browser/fixture.tsx");
  await expect.poll(() => attached.has(chatId)).toBe(true);
  await expect(page.getByRole("status", { name: "Loading conversation…" })).toHaveCount(0);
  return {
    emit: (...frames: InboundEvent[]) => frames.forEach((frame) => socket.send(JSON.stringify(frame))),
    dropAndReconnect: async () => {
      const previous = attachmentCount;
      await socket.close({ code: 1011, reason: "fixture disconnect" });
      await expect.poll(() => attachmentCount).toBeGreaterThan(previous);
    },
    errors,
  };
}

async function expectAnswerOrder(page: Page) {
  await expect(page.getByText("Earlier answer", { exact: true })).toHaveCount(1);
  await expect(page.getByText("Later answer", { exact: true })).toHaveCount(1);
  const texts = await page.locator("[data-thread-display-unit]").allTextContents();
  expect(texts.findIndex((text) => text.includes("Earlier answer")))
    .toBeLessThan(texts.findIndex((text) => text.includes("Later answer")));
}

test("shows retry progress in the live thread across locales and widths", async ({ context }, info) => {
  for (const scenario of [
    { locale: "en", width: 1440, working: /^Thinking(?: \d.*)?$/, waiting: /Connection failed Retry in [1-9][0-9]*s/, retrying: "Connection failed Retrying" },
    { locale: "zh-CN", width: 390, working: "思考中", waiting: /连接失败 [1-9][0-9]*s 后重试/, retrying: "连接失败 重试中" },
  ]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: scenario.width, height: 900 });
      await page.clock.install();
      const { emit, errors } = await openThread(page, [], scenario.locale);
      emit({ event: "user_message", ...base, text: "Retry fixture", starts_turn: true, active_turn_id: turnId });
      await expect(page.getByText("Retry fixture", { exact: true })).toBeVisible();
      emit({ event: "goal_status", ...base, status: "running", started_at: Date.now() / 1000 });
      await expect(page.getByRole("status", { name: scenario.working })).toHaveText(scenario.working);
      emit({ event: "retry_status", ...base, state: "waiting", attempt: 1, max_attempts: 4, error_kind: "connection", retry_after_s: 30 });
      await expect(page.getByRole("status", { name: scenario.waiting })).toBeVisible();
      await page.screenshot({ path: info.outputPath(`retry-waiting-${scenario.locale}.png`) });
      await page.clock.fastForward(30_000);
      await expect(page.getByRole("status", { name: scenario.retrying, exact: true })).toBeVisible();
      await page.screenshot({ path: info.outputPath(`retry-status-${scenario.locale}.png`) });
      emit({ event: "retry_status", ...base, state: "recovered", attempt: 2, max_attempts: 4, error_kind: "connection" });
      await expect(page.getByRole("status", { name: scenario.retrying, exact: true })).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }
});

test.describe("answer order", () => {
  test.use({ viewport: { width: 1440, height: 1000 } });

  for (const width of [1440, 390]) {
    test(`copies and quotes a closed answer while the turn continues at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      const { emit, errors } = await openThread(page);
      emit(
        { event: "user_message", ...base, text: "Check this", starts_turn: true, active_turn_id: turnId },
        { event: "message", ...base, turn_seq: 1, kind: "tool_hint", text: "read_file(first)" },
        { event: "delta", ...base, stream_id: "first", turn_seq: 2, text: "First answer" },
      );
      const first = page.getByText("First answer", { exact: true });
      const row = page.locator("[data-thread-display-unit]").filter({ has: first });
      const copy = row.getByRole("button", { name: "Copy", exact: true });
      await first.hover();
      await expect(copy).toHaveCount(0);
      await expect(row.locator("[data-assistant-selectable]")).toHaveCount(0);
      emit({ event: "stream_end", ...base, stream_id: "first", turn_seq: 3, resuming: true });
      if (width >= 768) await expect(row.locator("[data-message-side-actions]")).toHaveCSS("opacity", "1");
      await expect(copy).toBeVisible();
      emit(
        { event: "message", ...base, turn_seq: 4, kind: "tool_hint", text: "read_file(next)" },
        { event: "delta", ...base, stream_id: "second", turn_seq: 5, text: "Still writing" },
      );
      await expect(page.getByText("Still writing", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Stop response" })).toBeVisible();
      await copy.click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("First answer");
      // The reveal animation replaces its temporary spans with text nodes, clearing a selection on them.
      await expect(row.locator("[data-stream-blur-unit]")).toHaveCount(0);
      await first.dblclick({ position: { x: 10, y: 10 } });
      expect(await page.evaluate(() => getSelection()?.toString().trim())).toBe("First");
      const addQuote = page.getByRole("button", { name: "Add quote and keep reading" });
      await expect(addQuote).toBeVisible();
      await addQuote.click();
      await expect(page.getByLabel("Quoted context")).toHaveText("First");
      expect(errors).toEqual([]);
    });
  }

  test("keeps closed, hosted-tool, legacy cumulative, and merge_next answer order across paths and widths", async ({ context }, info) => {
    test.setTimeout(120_000);
    for (const path of ["callback", "cached return"] as const) {
      const page = await context.newPage();
      try {
        const { emit, errors } = await openThread(page);
        emit(
          { event: "goal_status", ...base, status: "running", started_at: 100 },
          { event: "delta", ...base, stream_id: "first", turn_seq: 1, text: "Earlier answer" },
          { event: "stream_end", ...base, stream_id: "first", turn_seq: 2, resuming: true, response_sources: [source] },
          { event: "message", ...base, turn_seq: 3, kind: "tool_hint", text: "read_file(earlier)" },
          { event: "delta", ...base, stream_id: "second", turn_seq: 4, text: "Later answer" },
          { event: "stream_end", ...base, stream_id: "second", turn_seq: 5, resuming: true, response_sources: [source] },
          { event: "message", ...base, turn_seq: 6, kind: "tool_hint", text: "read_file(later)" },
        );
        await expectAnswerOrder(page);
        if (path === "callback") {
          await page.getByRole("button", { name: "Rebuild subscription" }).click();
        } else {
          await page.getByRole("button", { name: "Switch topic" }).click();
          await expect(page.getByText("Earlier answer", { exact: true })).toHaveCount(0);
        }
        emit(
          { event: "stream_end", ...base, stream_id: "empty-one", turn_seq: 7, resuming: true, response_sources: [source] },
          { event: "stream_end", ...base, stream_id: "empty-two", turn_seq: 8, resuming: true, response_sources: [source] },
        );
        if (path === "cached return") await page.getByRole("button", { name: "Switch topic" }).click();
        // The late final snapshot belongs to the first row, not the latest row.
        emit({ event: "stream_end", ...base, stream_id: "first", turn_seq: 9, text: "Earlier answer", response_sources: [] });
        await expectAnswerOrder(page);
        await expect(page.getByRole("button", { name: "Stop response" })).toBeVisible();
        await page.screenshot({ path: info.outputPath(`answer-order-${path.replace(" ", "-")}.png`) });
        emit({ event: "turn_end", ...base, turn_seq: 10 });
        await expect(page.getByRole("button", { name: "Stop response" })).toHaveCount(0);
        emit({ event: "delta", ...base, stream_id: "late", turn_seq: 11, text: "Obsolete answer" });
        // Ordered WebSocket processing: a subsequent new-turn frame is the barrier.
        emit({ event: "message", chat_id: chatId, turn_id: "new-turn", text: "Next turn" });
        await expect(page.getByText("Next turn", { exact: true })).toBeVisible();
        await expect(page.getByText("Obsolete answer", { exact: true })).toHaveCount(0);
        await expectAnswerOrder(page);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }

    {
      const page = await context.newPage();
      try {
        const { emit, errors } = await openThread(page);
        emit(
          { event: "goal_status", ...base, status: "running", started_at: 100 },
          { event: "delta", ...base, stream_id: "hosted", turn_seq: 1, text: "First " },
          { event: "stream_end", ...base, stream_id: "hosted", turn_seq: 2, resuming: true },
          { event: "message", ...base, turn_seq: 3, kind: "tool_hint", text: "web_search(query)" },
          { event: "delta", ...base, stream_id: "after-tool", turn_seq: 4, text: "second" },
          { event: "stream_end", ...base, stream_id: "after-tool", turn_seq: 5, text: "second", resuming: true, merge_next: true },
        );
        await expect(page.getByText("First", { exact: true })).toHaveCount(1);
        await expect(page.getByText("second", { exact: true })).toHaveCount(1);
        await page.getByRole("button", { name: "Switch topic" }).click();
        await expect(page.getByText("second", { exact: true })).toHaveCount(0);
        await page.getByRole("button", { name: "Switch topic" }).click();
        await expect(page.getByText("second", { exact: true })).toHaveCount(1);
        emit(
          { event: "delta", ...base, stream_id: "after-tool", turn_seq: 6, text: " last" },
          { event: "stream_end", ...base, stream_id: "after-tool", turn_seq: 7, text: "second last", response_sources: [source] },
        );
        await expect(page.getByText("First", { exact: true })).toHaveCount(1);
        await expect(page.getByText("second last", { exact: true })).toHaveCount(1);
        const texts = await page.locator("[data-thread-display-unit]").allTextContents();
        expect(texts.findIndex((text) => text.includes("First"))).toBeLessThan(texts.findIndex((text) => text.includes("second last")));
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }

    for (const width of [1440, 390]) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 1000 });
        const { errors } = await openThread(page, [
          { event: "stream_end", ...base, stream_id: "legacy", turn_seq: 2, text: "First ", resuming: true, merge_next: true },
          { event: "message", ...base, turn_seq: 3, kind: "tool_hint", text: "web_search(query)" },
          { event: "stream_end", ...base, stream_id: "legacy", turn_seq: 5, text: "First last" },
          { event: "turn_end", ...base, turn_seq: 6 },
        ]);
        const first = page.getByText("First", { exact: true });
        const last = page.getByText("last", { exact: true });
        await expect(first).toHaveCount(1);
        await expect(last).toHaveCount(1);
        await expect(page.getByRole("button", { name: "Stop response" })).toHaveCount(0);
        await page.getByRole("button", { name: /^Worked/ }).click();
        const tool = page.getByText(/Searched web/).first();
        await expect(tool).toBeVisible();
        const [firstNode, lastNode] = await Promise.all([first.elementHandle(), last.elementHandle()]);
        expect(await tool.evaluate((node, [before, after]) => (
          !!(before.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)
          && !!(node.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING)
        ), [firstNode!, lastNode!])).toBe(true);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }

    {
      const page = await context.newPage();
      try {
        const events: ThreadProjectionEvent[] = [
          { event: "stream_end", ...base, stream_id: "answer", turn_seq: 2, text: "First ", resuming: true, merge_next: true, projection_id: "http-first" },
          { event: "reasoning_end", ...base, stream_id: "answer", turn_seq: 3, text: "More reasoning", projection_id: "http-reasoning" },
          { event: "stream_end", ...base, stream_id: "answer", turn_seq: 5, text: "First last", resuming: true, merge_next: true, projection_id: "http-last" },
        ];
        const { emit, errors } = await openThread(page, events);
        await expect(page.getByText("First last", { exact: true })).toHaveCount(1);
        await page.getByRole("button", { name: "Switch topic" }).click();
        await expect(page.getByText("First last", { exact: true })).toHaveCount(0);
        await page.getByRole("button", { name: "Switch topic" }).click();
        await expect(page.getByText("First last", { exact: true })).toHaveCount(1);
        emit(
          { event: "goal_status", ...base, status: "running", started_at: 100 },
          { event: "delta", ...base, stream_id: "answer", turn_seq: 6, text: " continued" },
          { event: "stream_end", ...base, stream_id: "answer", turn_seq: 7, text: "First last continued", response_sources: [source] },
        );
        await expect(page.getByText("First last continued", { exact: true })).toHaveCount(1);
        await expect(page.getByText("First last", { exact: true })).toHaveCount(0);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
  });

  test("shows only real reasoning across restored history, assistant-only runs, empty tool-only replays, and reconnect", async ({ context }) => {
    {
      const page = await context.newPage();
      try {
        const history: ThreadProjectionEvent[] = [
          { event: "user_message", ...base, turn_seq: 1, text: "检查工具", starts_turn: true },
          { event: "stream_end", ...base, stream_id: "empty", turn_seq: 2, text: "", resuming: true },
        ];
        const { emit, dropAndReconnect, errors } = await openThread(page, history, "zh-CN", true);
        await expect(page.getByText("检查工具", { exact: true })).toHaveCount(1);
        emit(
          { event: "goal_status", ...base, status: "running", started_at: 100 },
          { event: "message", ...base, turn_seq: 3, kind: "tool_hint", text: "web_search({\"query\":\"alpha\"})" },
          { event: "stream_end", ...base, stream_id: "live-empty", turn_seq: 4, resuming: true },
          { event: "message", ...base, turn_seq: 5, kind: "tool_hint", text: "read_file({\"path\":\"beta\"})" },
        );
        const wheel = page.getByTestId("latest-activity-wheel");
        await expect(wheel).toContainText("beta");
        await expect(page.getByTestId("agent-activity-content")).toHaveCount(0);
        await expect(page.getByText("思考过程", { exact: true })).toHaveCount(0);
        await expect(page.getByTestId("trajectory-reasoning-row")).toHaveCount(0);
        await page.getByRole("button", { name: "Switch topic" }).click();
        await expect(page.getByText("检查工具", { exact: true })).toHaveCount(0);
        await page.getByRole("button", { name: "Switch topic" }).click();
        await expect(wheel).toContainText("beta");
        await expect(page.getByTestId("trajectory-reasoning-row")).toHaveCount(0);
        await dropAndReconnect();
        await expect(wheel).toContainText("beta");
        await expect(page.getByTestId("trajectory-reasoning-row")).toHaveCount(0);

        emit(
          { event: "delta", ...base, stream_id: "empty", turn_seq: 6, text: "过期内容" },
          { event: "reasoning_delta", ...base, stream_id: "thought", turn_seq: 7, text: "真正的推理" },
          { event: "reasoning_end", ...base, stream_id: "thought", turn_seq: 8, text: "真正的推理" },
          { event: "delta", ...base, stream_id: "answer", turn_seq: 9, text: "最终答案" },
        );
        await expect(page.getByText("最终答案", { exact: true })).toHaveCount(1);
        await expect(wheel).toContainText("真正的推理");
        await page.getByRole("button", { name: /^思考中/ }).click();
        await expect(page.getByText("真正的推理", { exact: true })).toHaveCount(1);
        const activity = await page.getByTestId("agent-activity-content").textContent();
        expect(activity).toContain("网页");
        expect(activity).toContain("真正的推理");
        expect(activity!.indexOf("网页")).toBeLessThan(activity!.indexOf("真正的推理"));
        await expect(page.getByTestId("trajectory-reasoning-row")).toHaveCount(1);
        await expect(page.getByText("过期内容", { exact: true })).toHaveCount(0);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
    {
      const page = await context.newPage();
      try {
        const previous = { chat_id: chatId, turn_id: "previous-turn" };
        const history: ThreadProjectionEvent[] = [
          { event: "message", ...previous, turn_seq: 1, kind: "tool_hint", text: "read_file(previous)" },
          { event: "message", ...previous, turn_seq: 2, text: "Previous automation answer" },
          { event: "turn_end", ...previous, turn_seq: 3 },
          { event: "stream_end", ...base, stream_id: "empty", turn_seq: 1, text: "", resuming: true },
        ];
        const { emit, errors } = await openThread(page, history);
        await page.evaluate(() => { document.documentElement.style.fontSize = "20px"; });
        const answer = page.getByRole("paragraph").filter({ hasText: /^Previous automation answer$/ });
        await expect(answer).toBeVisible();
        const answerLeft = (await answer.boundingBox())!.x;
        await page.getByRole("button", { name: /^Worked/ }).click();
        const completed = page.getByRole("button", { name: /Collapse activity/ });
        const icon = (await completed.locator('svg[data-icon="trajectory-mini-graph"]').boundingBox())!;
        expect(icon.x).toBeCloseTo(answerLeft, 0);
        const rail = (await page.getByTestId("trajectory-graph-svg").boundingBox())!;
        expect(rail.x).toBeGreaterThanOrEqual(answerLeft - 2);
        await completed.click();
        emit({ event: "goal_status", ...base, status: "running", started_at: Date.now() / 1000 });
        const working = page.getByRole("status", { name: /^Thinking/ });
        await expect(working).toBeVisible();
        expect((await working.locator("svg").boundingBox())!.x).toBeCloseTo(answerLeft, 0);
        await expect(page.getByTestId("trajectory-reasoning-row")).toHaveCount(0);
        emit({ event: "message", ...base, turn_seq: 2, kind: "tool_hint", text: "web_search({\"query\":\"alpha\"})" });
        await expect(page.getByTestId("latest-activity-wheel")).toContainText("alpha");
        await page.getByRole("button", { name: /^Searching web/ }).click();
        await expect(page.getByTestId("agent-activity-content")).toContainText("web");
        await expect(page.getByTestId("trajectory-reasoning-row")).toHaveCount(0);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
    {
      const page = await context.newPage();
      try {
        const events: ThreadProjectionEvent[] = [
          { event: "user_message", ...base, turn_seq: 1, text: "恢复工具", starts_turn: true },
          { event: "stream_end", ...base, stream_id: "empty", turn_seq: 2, text: "", resuming: true },
          { event: "message", ...base, turn_seq: 3, kind: "tool_hint", text: "web_search({\"query\":\"beta\"})" },
        ];
        const { emit, errors } = await openThread(page, events, "zh-CN");
        await page.getByRole("button", { name: "已处理" }).click();
        await expect(page.getByTestId("agent-activity-content")).toContainText("网页");
        await expect(page.getByText("思考过程", { exact: true })).toHaveCount(0);
        await expect(page.getByTestId("trajectory-reasoning-row")).toHaveCount(0);
        await page.getByRole("button", { name: "Rebuild subscription" }).click();
        await expect(page.getByTestId("agent-activity-content")).toContainText("网页");
        await expect(page.getByTestId("trajectory-reasoning-row")).toHaveCount(0);
        emit(
          { event: "goal_status", ...base, status: "running", started_at: 100 },
          { event: "delta", ...base, stream_id: "empty", turn_seq: 4, text: "过期内容" },
          { event: "delta", ...base, stream_id: "answer", turn_seq: 5, text: "恢复后的答案" },
        );
        await expect(page.getByText("恢复后的答案", { exact: true })).toHaveCount(1);
        await expect(page.getByText("过期内容", { exact: true })).toHaveCount(0);
        await expect(page.getByTestId("trajectory-reasoning-row")).toHaveCount(0);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
  });

  test("preserves Markdown image caption placement, rewritten images before hosted tools, and in-place file edits", async ({ browser, baseURL }, info) => {
    {
      const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
      try {
        const page = await context.newPage();
        const { emit } = await openThread(page);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        await page.route("**/api/media/sign/portrait*", async (route) => {
          await gate;
          await route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="300"><rect width="120" height="300" fill="navy"/></svg>' });
        });
        emit(
          { event: "message", ...base, turn_seq: 1, text: "![Portrait](/api/media/sign/portrait#nb-size=120x300)\n\nFigure caption." },
          { event: "turn_end", ...base, turn_seq: 2 },
        );
        const image = page.getByRole("img", { name: "Portrait", exact: true });
        const caption = page.getByText("Figure caption.", { exact: true });
        await expect(caption).toBeVisible();
        await expect(image).toHaveJSProperty("naturalWidth", 0);
        const captionOffset = async () => (await caption.boundingBox())!.y - (await image.boundingBox())!.y;
        const before = await captionOffset();
        release();
        await expect(image).toHaveJSProperty("naturalHeight", 300);
        expect(await captionOffset()).toBeCloseTo(before, 0);
      } finally {
        await context.close();
      }
    }
    {
      const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 1000 } });
      try {
        const page = await context.newPage();
        const { emit, errors } = await openThread(page);
        await page.route("**/api/media/**", (route) => route.fulfill({ contentType: "image/png", body: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5hUAAAAASUVORK5CYII=", "base64",
        ) }));
        emit(
          { event: "delta", ...base, stream_id: "image", turn_seq: 1, text: "![plot](plot.png)" },
          { event: "stream_end", ...base, stream_id: "image", turn_seq: 2, text: "![plot](/api/media/signature/plot.png)", resuming: true },
          { event: "message", ...base, turn_seq: 3, kind: "tool_hint", text: "web_search(query)" },
          { event: "delta", ...base, stream_id: "after-tool", turn_seq: 4, text: "After tool." },
          { event: "stream_end", ...base, stream_id: "after-tool", turn_seq: 5 },
        );
        const image = page.getByRole("img", { name: "plot", exact: true });
        await expect(image).toHaveCount(1);
        await expect(image).toHaveAttribute("src", /\/api\/media\/signature\/plot.png/);
        await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1);
        await expect(page.getByText("After tool.", { exact: true })).toHaveCount(1);
        const units = page.locator("[data-thread-display-unit]");
        const imageIndex = await units.evaluateAll((elements) => elements.findIndex((element) => element.querySelector('img[alt="plot"]')));
        const texts = await units.allTextContents();
        const toolIndex = texts.findIndex((text) => text.includes("Searching web"));
        expect(imageIndex).toBeLessThan(toolIndex);
        expect(toolIndex).toBeLessThan(texts.findIndex((text) => text.includes("After tool.")));
        await page.screenshot({ path: info.outputPath("hosted-tool-image.png") });
        emit({ event: "turn_end", ...base, turn_seq: 6 });
        await expect(page.getByRole("button", { name: "Stop response" })).toHaveCount(0);
        await expect(image).toHaveCount(1);
        await expect(page.getByText("After tool.", { exact: true })).toHaveCount(1);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
    // Exercise the socket projection as well as the row: the content can change
    // while the net counters stay exactly the same.
    {
      const context = await browser.newContext({ baseURL });
      try {
        const page = await context.newPage();
        await page.addInitScript(() => localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({ fileEditDisplayMode: "collapsed_diff" })));
        const { emit, errors } = await openThread(page);
        emit({ event: "user_message", ...base, text: "Update timeout", starts_turn: true, active_turn_id: turnId });
        const patch = (from: number, to: number) => ({ format: "unified" as const, text: `--- a/infer.py\n+++ b/infer.py\n@@ -1 +1 @@\n-timeout = ${from}\n+timeout = ${to}\n` });
        const edit = { call_id: "first", path: "infer.py", tool: "edit_file", phase: "end", status: "done" as const, added: 1, deleted: 1, diff: patch(5, 10) };
        emit({ event: "file_edit", ...base, turn_seq: 2, edits: [edit] });
        const toggle = page.getByTestId("file-edit-diff-toggle");
        await toggle.click();
        const diff = page.getByTestId("file-edit-diff");
        await expect(diff.getByText("timeout = 10", { exact: true })).toBeVisible();
        // An interim answer separates activity surfaces, but does not start a new turn.
        emit({ event: "delta", ...base, stream_id: "progress", turn_seq: 3, text: "Checking the timeout." },
          { event: "stream_end", ...base, stream_id: "progress", turn_seq: 4, resuming: true });
        await expect(page.getByText("Checking the timeout.", { exact: true })).toBeVisible();
        emit({ event: "file_edit", ...base, turn_seq: 5, edits: [{ ...edit, call_id: "second", diff: patch(10, 30), turn_diff: { added: 1, deleted: 1, diff: patch(5, 30) } }] });
        await expect(toggle).toHaveCount(1);
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        await expect(diff.getByText("timeout = 30", { exact: true })).toBeVisible();
        await expect(diff.getByText("timeout = 5", { exact: true })).toBeVisible();
        await expect(page.getByTestId("activity-diff-pair")).toHaveText("+1-1");
        const composer = (await page.locator(".thread-composer-surface").boundingBox())!;
        const liveShell = (await page.locator(".activity-shell").boundingBox())!;
        expect(Math.abs(liveShell.x - composer.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(liveShell.width - composer.width)).toBeLessThanOrEqual(1);
        emit({ event: "turn_end", ...base, turn_seq: 6 });
        await expect(page.locator("button[data-thread-disclosure]")).toHaveCount(0);
        const pinnedShell = (await page.locator(".activity-shell").boundingBox())!;
        expect(Math.abs(pinnedShell.x - composer.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(pinnedShell.width - composer.width)).toBeLessThanOrEqual(1);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  });
});
