import { expect, test, type Locator, type Page, type Route, type WebSocketRoute } from "@playwright/test";

import type { InboundEvent, ThreadProjectionEvent, UITurnPhase, WebuiThreadPersistedPayload } from "../src/lib/types";

const A = "nan311-a";
const B = "nan311-b";
const TURN = "nan311-active-turn";
const STARTED_AT = Date.parse("2026-10-21T00:00:00Z") / 1000;
const LIVE = "Live answer from the controlled wire";
const EARLY = "Independent closed segment before the live answer.";

function at(turn: string, sequence: number, phase: UITurnPhase, chatId = A) {
  return { chat_id: chatId, turn_id: turn, turn_seq: sequence, turn_phase: phase };
}

function input(turn: string, text: string, chatId = A): ThreadProjectionEvent {
  return { ...at(turn, 0, "user", chatId), event: "user_message", text, starts_turn: true,
    active_turn_id: turn, started_at: STARTED_AT, created_at_ms: STARTED_AT * 1000 };
}

function delta(sequence: number, text: string, streamId = "live-wire"): ThreadProjectionEvent {
  return { ...at(TURN, sequence, "answer"), event: "delta", stream_id: streamId, text };
}

function end(sequence: number, text: string, streamId: string, merge = false): Extract<ThreadProjectionEvent, { event: "stream_end" }> {
  return { ...at(TURN, sequence, "answer"), event: "stream_end", stream_id: streamId, text,
    ...(merge ? { resuming: true, merge_next: true } : { resuming: true }) };
}

function closedTurn(turn: string, question: string, answer: string, chatId = A): ThreadProjectionEvent[] {
  return [input(turn, question, chatId),
    { ...at(turn, 1, "answer", chatId), event: "message", text: answer },
    { ...at(turn, 2, "complete", chatId), event: "turn_end" }];
}

function history(events: ThreadProjectionEvent[], options: {
  before?: string; more?: boolean; offset?: number; active?: string; chatId?: string;
} = {}): WebuiThreadPersistedPayload {
  return {
    schemaVersion: 3, projection: "events", sessionKey: `websocket:${options.chatId ?? A}`,
    events: events.map((event, index) => ({ ...event,
      projection_id: `synthetic:${event.turn_id}:${event.event}:${event.turn_seq ?? index}`,
    })),
    completed_turn_ids: events.filter((event) => event.event === "turn_end").map((event) => event.turn_id!),
    active_turn_id: options.active ?? null, has_pending_tool_calls: false,
    page: { before_cursor: options.before ?? null, after_cursor: null,
      has_more_before: options.more ?? false, has_more_after: false,
      user_message_offset: options.offset ?? 0,
      truncated_oversized_turn: false },
  };
}

function liveFirstHistory() {
  return history([
    ...closedTurn("nan311-prefix-turn", "Historical prefix question", "Historical prefix answer."),
    input(TURN, "Active synthetic question"),
    end(2, EARLY, "early-wire"),
    { ...at(TURN, 3, "activity"), event: "message", kind: "tool_hint", text: "Synthetic history checkpoint" },
    end(6, LIVE, "live-wire", true),
  ], { before: "nan311-before-2", more: true, offset: 2, active: TURN });
}

interface HistoryRead {
  chatId: string;
  before: string | null;
  after: string | null;
  route: Route;
}

async function installBackend(page: Page) {
  const reads: HistoryRead[] = [];
  const attached: string[] = [];
  const unexpected: unknown[] = [];
  const errors: string[] = [];
  let socket: WebSocketRoute | undefined;
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/commands", (route) => route.fulfill({ json: { commands: [] } }));
  await page.route((url) => /^\/api\/sessions\/websocket:nan311-[ab]\/webui-thread$/.test(decodeURIComponent(url.pathname)), (route) => {
    const url = new URL(route.request().url());
    reads.push({ chatId: decodeURIComponent(url.pathname.split("/")[3]!).slice("websocket:".length),
      before: url.searchParams.get("before"), after: url.searchParams.get("after"), route });
  });
  await page.routeWebSocket((url) => url.pathname === "/nan311-fixture-ws", (wire) => {
    socket = wire;
    wire.onMessage((raw) => {
      const frame = JSON.parse(raw.toString()) as { type?: string; chat_id?: string };
      if (frame.type === "attach" && [A, B].includes(frame.chat_id ?? "")) {
        attached.push(frame.chat_id!);
        wire.send(JSON.stringify({ event: "attached", chat_id: frame.chat_id }));
      } else unexpected.push(frame);
    });
    wire.send(JSON.stringify({ event: "ready", chat_id: A, client_id: "nan311-synthetic-client" }));
  });
  return {
    reads,
    async read(chatId = A, before: string | null = null, occurrence = 0) {
      const matching = () => reads.filter((read) => read.chatId === chatId && read.before === before && read.after === null);
      await expect.poll(() => matching().length, { message: `Awaiting controlled ${chatId} history before=${before}` }).toBeGreaterThan(occurrence);
      return matching()[occurrence]!;
    },
    async release(read: HistoryRead, payload: WebuiThreadPersistedPayload) {
      await read.route.fulfill({ json: payload });
    },
    async send(event: InboundEvent) {
      expect(socket, "The fixture must establish its genuine WebSocket before input").toBeDefined();
      socket!.send(JSON.stringify(event));
      const turn = "turn_id" in event ? event.turn_id ?? "-" : "-";
      const sequence = "turn_seq" in event ? event.turn_seq ?? "-" : "-";
      await expect(page.getByLabel("Synthetic frame receipt")).toHaveText(`${"chat_id" in event ? event.chat_id : "-"}/${turn}/${event.event}/${sequence}`);
    },
    refreshThread() {
      expect(socket, "The fixture must establish its genuine WebSocket before refresh").toBeDefined();
      socket!.send(JSON.stringify({ event: "session_updated", chat_id: A, scope: "thread" }));
    },
    async ready() {
      await expect(page.getByLabel("Synthetic transport status")).toHaveText("open");
      await expect.poll(() => attached.includes(A)).toBe(true);
    },
    healthy() {
      expect(unexpected, "No unimplemented socket mutations should be needed by this fixture").toEqual([]);
      expect(errors, "The real ThreadShell must not throw in the browser").toEqual([]);
    },
  };
}

type Backend = Awaited<ReturnType<typeof installBackend>>;

async function openFixture(page: Page, width = 1440, preferences?: Record<string, unknown>) {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript((prefs) => {
    if (!sessionStorage.getItem("__seeded_hydration")) {
      sessionStorage.setItem("__seeded_hydration", "1");
      localStorage.clear();
      localStorage.setItem("nanobot.locale", "en");
      localStorage.setItem("nanobot_debug_ws", "0");
      if (prefs) localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify(prefs));
    }
  }, preferences ?? null);
  const backend = await installBackend(page);
  await page.goto("/browser/fixture.html?case=history-hydration");
  await expect(page.getByText("Synthetic NAN-311 history hydration fixture — not a user recording.", { exact: true })).toBeVisible();
  await backend.ready();
  return { backend, body: page.getByTestId("thread-message-region") };
}

async function requestOlder(page: Page, backend: Backend, body: Locator, before: string, chatId = A) {
  await body.hover();
  await page.mouse.wheel(0, -10_000);
  await expect.poll(() => body.evaluate((node) => node.scrollTop)).toBeLessThanOrEqual(1);
  await page.mouse.wheel(0, -120);
  const read = await backend.read(chatId, before);
  await expect(page.locator('.thread-history-status[data-state="loading"]')).toBeVisible();
  return read;
}

async function expectBefore(body: Locator, first: string, second: string) {
  const text = await body.innerText();
  expect(text.indexOf(first), `${first} must be in the rendered body`).toBeGreaterThanOrEqual(0);
  expect(text.indexOf(second), `${second} must follow ${first}`).toBeGreaterThan(text.indexOf(first));
}

test("oversized turn fragments, compaction, and live-first wheel/touch history hydrate cleanly", async ({ browser, baseURL, context }) => {
  test.setTimeout(120_000);
  {
    const page = await context.newPage();
    try {
      const { backend, body } = await openFixture(page);
      const events: ThreadProjectionEvent[] = [
        input(TURN, "Long-turn question"),
        end(1, "First answer segment.", "long-wire", true),
        { ...at(TURN, 2, "activity"), event: "message", kind: "tool_hint", text: "Inspecting long history" },
        end(3, "First answer segment. Final answer segment.", "long-wire"),
        { ...at(TURN, 4, "complete"), event: "turn_end" },
      ];
      const tail = history(events.slice(3), { before: "inside-turn", more: true });
      tail.page = { ...tail.page, record_range: { turn: 0, start: 3, end: 5 }, truncated_oversized_turn: true };
      await backend.release(await backend.read(), tail);
      await expect(body.getByText("First answer segment. Final answer segment.", { exact: true })).toBeVisible();

      const older = await requestOlder(page, backend, body, "inside-turn");
      const prefix = history(events.slice(0, 3));
      prefix.page = { ...prefix.page, record_range: { turn: 0, start: 0, end: 3 }, truncated_oversized_turn: true };
      await backend.release(older, prefix);
      await expect(body.getByText("Long-turn question", { exact: true })).toHaveCount(1);
      await expect(body.getByText("First answer segment.", { exact: true })).toHaveCount(1);
      await expect(body.getByText("Final answer segment.", { exact: true })).toHaveCount(1);
      await expectBefore(body, "Long-turn question", "Final answer segment.");
      const activity = body.getByRole("button", { name: /^Worked/ });
      await activity.click();
      await expect(body.getByTestId("agent-activity-content")).toContainText("Inspecting long history");
      await expectBefore(body, "First answer segment.", "Inspecting long history");
      await expectBefore(body, "Inspecting long history", "Final answer segment.");
      backend.healthy();
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      const { backend, body } = await openFixture(page);
      const active = history([end(3, "Partial answer", "partial-wire")], { before: "before-1", more: true, active: TURN });
      active.page = { ...active.page, history_generation: "generation", record_range: { turn: 0, start: 1, end: 4001 }, truncated_oversized_turn: true };
      await backend.release(await backend.read(), active);
      await expect(body.getByText("Partial answer", { exact: true })).toBeVisible();
      const recovered = history([
        { chat_id: A, turn_id: TURN, event: "message", text: "Correct final answer" },
        { ...at(TURN, 4002, "complete"), event: "turn_end" },
      ], { before: "before-2", more: true });
      recovered.page = { ...recovered.page, history_generation: "generation", record_range: { turn: 0, start: 2, end: 4002 },
        truncated_oversized_turn: true, recovered_answers: true };
      backend.refreshThread();
      await backend.release(await backend.read(A, null, 1), recovered);
      await expect(body.getByText("Correct final answer", { exact: true })).toBeVisible();
      await expect(body.getByText("Partial answer", { exact: true })).toHaveCount(0);
      await page.reload();
      await backend.ready();
      await backend.release(await backend.read(A, null, 2), recovered);
      await expect(body.getByText("Correct final answer", { exact: true })).toHaveCount(1);
      await expect(body.getByText("Partial answer", { exact: true })).toHaveCount(0);
      backend.healthy();
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      const { backend, body } = await openFixture(page);
      const prefix: ThreadProjectionEvent[] = [
        input(TURN, "Earlier question"),
        end(1, "Earlier answer", "earlier-wire"),
        { ...at(TURN, 2, "activity"), event: "message", kind: "tool_hint", text: "Earlier tool" },
      ];
      const tail: ThreadProjectionEvent[] = [];
      for (let index = 0; index < 24; index++) {
        tail.push(end(3 + index * 2, `Tail answer ${index}`, `tail-${index}`));
        tail.push({ ...at(TURN, 4 + index * 2, "activity"), event: "message", kind: "tool_hint", text: `Tail tool ${index}` });
      }
      tail.push({ ...at(TURN, 51, "complete"), event: "turn_end" });
      const latest = history(tail, { before: "inside-turn", more: true });
      latest.page = { ...latest.page, record_range: { turn: 0, start: 3, end: 3 + tail.length }, truncated_oversized_turn: true };
      await backend.release(await backend.read(), latest);
      await expect(body.getByText("Tail answer 23", { exact: true })).toBeAttached();
      const older = await requestOlder(page, backend, body, "inside-turn");
      const anchor = body.getByText("Tail answer 5", { exact: true });
      await expect(anchor).toBeAttached();
      await body.evaluate(async (node) => {
        const unit = Array.from(node.querySelectorAll<HTMLElement>("[data-thread-display-unit]"))
          .find((item) => item.textContent?.includes("Tail answer 5"))!;
        const scrolled = new Promise<void>((resolve) => node.addEventListener("scroll", () => resolve(), { once: true }));
        node.scrollTop += unit.getBoundingClientRect().top - node.getBoundingClientRect().top - 280;
        await scrolled;
      });
      const position = () => anchor.evaluate((node) => node.getBoundingClientRect().top);
      const before = await position();
      const first = history(prefix);
      first.page = { ...first.page, record_range: { turn: 0, start: 0, end: 3 }, truncated_oversized_turn: true };
      await backend.release(older, first);
      await expect(body.getByText("Earlier question", { exact: true })).toBeAttached();
      await expect(page.locator('.thread-history-status[data-state="loading"]')).toHaveCount(0);
      await expect.poll(async () => Math.abs((await position()) - before)).toBeLessThan(2);
      backend.healthy();
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      const { backend, body } = await openFixture(page);
      const base = closedTurn("idle-completed", "Before idle compression", "Completed answer before idle compression.");
      await backend.release(await backend.read(), history(base));
      await expect(body.getByText("Completed answer before idle compression.", { exact: true })).toBeVisible();
      const compaction = { event: "context_compaction" as const, chat_id: A, compaction_id: "idle-once" };
      await backend.send({ ...compaction, phase: "started" });
      await expect(body.locator('[data-context-compaction="started"]')).toHaveCount(1);
      await backend.send({ ...compaction, phase: "succeeded" });
      await expect(body.locator('[data-context-compaction="succeeded"]')).toHaveCount(1);

      const completed = history([...base, { ...compaction, phase: "succeeded" }]);
      backend.refreshThread();
      await backend.release(await backend.read(A, null, 1), completed);
      await expect(body.locator('[data-context-compaction="succeeded"]')).toHaveCount(1);
      await expectBefore(body, "Completed answer before idle compression.", "Context compacted");
      await page.reload();
      await backend.ready();
      await backend.release(await backend.read(A, null, 2), completed);
      await expect(body.locator('[data-context-compaction="succeeded"]')).toHaveCount(1);
      await expectBefore(body, "Completed answer before idle compression.", "Context compacted");
      backend.healthy();
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      const { backend, body } = await openFixture(page);
      const base = closedTurn("before-native", "Previous question", "Previous answer.");
      await backend.release(await backend.read(), history(base));
      await expect(body.getByText("Previous answer.", { exact: true })).toBeVisible();
      const question = input(TURN, "Question requiring native compression");
      const compact: ThreadProjectionEvent = { ...at(TURN, 2, "activity"), event: "context_compaction", compaction_id: "native-before-answer", phase: "succeeded" };
      await backend.send(question);
      await backend.send({ event: "context_compaction", chat_id: A, compaction_id: "native-before-answer", phase: "started" });
      const notice = body.locator("[data-context-compaction]");
      await expect(notice).toHaveCount(1);
      await notice.evaluate((element) => { element.setAttribute("data-retry-notice", "original"); });
      for (const attempt of [1, 2]) {
        await backend.send({ event: "retry_status", chat_id: A, state: "waiting", attempt,
          max_attempts: 4, error_kind: "timeout", retry_after_s: 1 });
        await expect(notice).toHaveCount(1);
        await expect(notice).toHaveAttribute("data-context-compaction", "started");
        await expect(notice).toHaveAttribute("data-retry-notice", "original");
      }
      await backend.send(compact);
      await expect(notice).toHaveCount(1);
      await expect(notice).toHaveAttribute("data-context-compaction", "succeeded");
      await backend.send(delta(3, LIVE));
      await backend.send(end(4, LIVE, "live-wire"));
      const complete: ThreadProjectionEvent = { ...at(TURN, 5, "complete"), event: "turn_end" };
      await backend.send(complete);
      await expectBefore(body, "Context compacted", LIVE);
      const completed = history([...base, question, compact, end(4, LIVE, "live-wire"), complete]);
      backend.refreshThread();
      await backend.release(await backend.read(A, null, 1), completed);
      await expect(body.locator('[data-context-compaction="succeeded"]')).toHaveCount(1);
      await expectBefore(body, "Context compacted", LIVE);
      await page.reload();
      await backend.ready();
      await backend.release(await backend.read(A, null, 2), completed);
      await expect(body.locator("[data-context-compaction]")).toHaveCount(1);
      await expect(body.locator('[data-context-compaction="succeeded"]')).toHaveCount(1);
      await expectBefore(body, "Context compacted", LIVE);
      backend.healthy();
    } finally {
      await page.close();
    }
  }

  // scrolling up recovers the first question when only its reply was buffered
  {
    const page = await context.newPage();
    try {
      const { backend, body } = await openFixture(page);
      await backend.release(await backend.read(), history([]));
      const first = closedTurn("first", "First question", "First answer", B);
      const second = closedTurn("second", "Second question", "Second answer", B);
      for (const event of [...first.slice(1), second[0]!]) await backend.send(event);

      await page.getByRole("button", { name: "Conversation B" }).click();
      const latest = await backend.read(B);
      await expect(body.getByText("First answer", { exact: true })).toBeVisible();
      await backend.release(latest, history(second, { chatId: B, before: "before-second", more: true, offset: 1 }));
      await expect(body.getByText("Second answer", { exact: true })).toBeVisible();
      const question = body.getByText("First question", { exact: true });
      await expect(question).toHaveCount(0);

      const older = await requestOlder(page, backend, body, "before-second", B);
      await backend.release(older, history(first, { chatId: B }));
      await expect(question).toBeInViewport();
      await expect(body.getByText("First answer", { exact: true })).toHaveCount(1);
      await expectBefore(body, "First question", "First answer");
      await expectBefore(body, "First answer", "Second question");
      backend.healthy();
    } finally {
      await page.close();
    }
  }

  for (const inputMethod of ["wheel", "touch"] as const) {
    const isolatedContext = inputMethod === "touch" ? await browser.newContext({ baseURL }) : null;
    const page = await (isolatedContext ?? context).newPage();
    try {
      const { backend, body } = await openFixture(page, inputMethod === "touch" ? 390 : 1440);
      const initial = await backend.read();
      await backend.send(delta(5, LIVE));
      await expect(body.getByText(LIVE, { exact: true })).toBeVisible();

      if (inputMethod === "touch") {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
        const bounds = (await body.boundingBox())!;
        const x = bounds.x + bounds.width / 2;
        const y = bounds.y + 80;
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        for (const travel of [40, 80, 120, 200]) {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + travel }] });
        }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await cdp.detach();
      } else {
        await body.hover();
        await page.mouse.wheel(0, -120);
      }
      await expect(page.getByText("No earlier messages", { exact: true })).toHaveCount(0);
      await expect(page.locator('.thread-history-status[data-state="loading"]')).toBeVisible();
      expect(backend.reads).toHaveLength(1);

      await initial.route.fulfill({ status: 503, body: "Synthetic history unavailable" });
      const retry = page.getByRole("button", { name: "Loading failed. Retry" });
      await expect(retry).toBeVisible();
      await expect(page.getByText("No earlier messages", { exact: true })).toHaveCount(0);
      await expect(body.getByText(LIVE, { exact: true })).toBeVisible();
      await retry.click();
      const retried = await backend.read(A, null, 1);
      await expect(page.locator('.thread-history-status[data-state="loading"]')).toBeVisible();
      await backend.release(retried, liveFirstHistory());
      await expect(body.getByText("Historical prefix question", { exact: true })).toBeAttached();
      await expect(body.getByText(LIVE, { exact: true })).toHaveCount(1);
      await expect(page.getByText("No earlier messages", { exact: true })).toHaveCount(0);

      const older = await requestOlder(page, backend, body, "nan311-before-2");
      await backend.release(older, history(closedTurn("first-turn", "First question", "First answer.")));
      await expect(body.getByText("First question", { exact: true })).toBeAttached();
      await body.hover();
      await page.mouse.wheel(0, -10_000);
      if (inputMethod === "touch") {
        await page.waitForTimeout(150);
        const topAfterWheel = await body.evaluate((node) => node.scrollTop);
        if (topAfterWheel > 1) {
          const cdp2 = await page.context().newCDPSession(page);
          await cdp2.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
          const bounds = (await body.boundingBox())!;
          const x = bounds.x + bounds.width / 2;
          const y = bounds.y + 80;
          await cdp2.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
          for (const travel of [60, 140, 240, 360]) {
            await cdp2.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + travel }] });
          }
          await cdp2.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await cdp2.detach();
        }
      }
      await expect.poll(() => body.evaluate((node) => node.scrollTop)).toBeLessThanOrEqual(1);
      await page.mouse.wheel(0, -120);
      await expect(page.getByText("No earlier messages", { exact: true })).toBeVisible();
      backend.healthy();
    } finally {
      if (isolatedContext) await isolatedContext.close();
      else await page.close();
    }
  }

  for (const width of [1440, 390]) {
    const page = await context.newPage();
    try {
      const { backend, body } = await openFixture(page, width);
      const latest = await backend.read();
      await backend.send(input(TURN, "Active synthetic question"));
      await backend.send(delta(5, LIVE));
      await expect(body.getByText(LIVE, { exact: true })).toBeVisible();
      await expect(body.getByText("Historical prefix question", { exact: true })).toHaveCount(0);

      await backend.release(latest, liveFirstHistory());
      await expect(body.getByText("Historical prefix question", { exact: true })).toBeVisible();
      await expect(body.getByText(EARLY, { exact: true })).toBeVisible();
      await expect(body.getByText(LIVE, { exact: true })).toHaveCount(1);
      await expectBefore(body, "Historical prefix question", EARLY);
      await expectBefore(body, EARLY, LIVE);
      expect(backend.reads.filter((read) => read.before === null)).toHaveLength(1);

      const older = await requestOlder(page, backend, body, "nan311-before-2");
      await backend.release(older, history(closedTurn("nan311-older-turn", "Older page question", "Older page answer."),
        { before: "nan311-before-1", more: true, offset: 1 }));
      const olderQuestion = body.getByText("Older page question", { exact: true });
      await expect(olderQuestion).toBeVisible();
      await olderQuestion.scrollIntoViewIfNeeded();
      await expect(olderQuestion).toBeInViewport();
      await expectBefore(body, "Older page question", "Historical prefix question");

      const earliest = await requestOlder(page, backend, body, "nan311-before-1");
      await backend.release(earliest, history(closedTurn("nan311-earliest-turn", "Earliest page question", "Earliest page answer.")));
      const firstQuestion = body.getByText("Earliest page question", { exact: true });
      await expect(firstQuestion).toBeVisible();
      await firstQuestion.scrollIntoViewIfNeeded();
      await expect(firstQuestion).toBeInViewport();
      await expectBefore(body, "Earliest page question", "Older page question");

      await backend.send(delta(7, " — fresh continuation"));
      await expect(body.getByText(`${LIVE} — fresh continuation`, { exact: true })).toHaveCount(1);
      await expect(body.getByText(LIVE, { exact: true })).toHaveCount(0);
      expect(backend.reads.map((read) => read.before)).toEqual([null, "nan311-before-2", "nan311-before-1"]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      backend.healthy();
    } finally {
      await page.close();
    }
  }
});

test("HTTP-first continuations, context graph compaction, sidebar slot, file edits, and fork activity survive switches", async ({ context }) => {
  test.setTimeout(120_000);
  {
    const page = await context.newPage();
    try {
      const { backend, body } = await openFixture(page);
      const latest = await backend.read();
      const canonical = "Canonical answer";
      await backend.release(latest, history([input(TURN, "HTTP-first question"),
        { ...end(3, canonical, "resume-wire", true), text_from_seq: 1 }], { active: TURN }));
      await expect(body.getByText(canonical, { exact: true })).toBeVisible();

      await backend.send(delta(1, "Canonical ", "resume-wire"));
      await backend.send(delta(2, "answer", "resume-wire"));
      await backend.send(delta(4, " plus fresh continuation", "resume-wire"));
      await backend.send({ event: "goal_status", chat_id: A, turn_id: TURN, status: "running", started_at: STARTED_AT });
      const continued = `${canonical} plus fresh continuation`;
      await expect(body.getByText(continued, { exact: true })).toHaveCount(1);
      await backend.send(end(3, canonical, "resume-wire", true));
      await backend.send(delta(5, " after delayed end", "resume-wire"));
      await expect(body.getByText(`${continued} after delayed end`, { exact: true })).toHaveCount(1);
      await expect(body.getByText(canonical, { exact: true })).toHaveCount(0);
      expect(backend.reads).toHaveLength(1);
      backend.healthy();
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      const { backend, body } = await openFixture(page);
      const initial = history([input(TURN, "Cache question"), end(3, "Cache answer", "cache-wire", true)], { active: TURN });
      await backend.release(await backend.read(), initial);
      await expect(body.getByText("Cache answer", { exact: true })).toBeVisible();
      await backend.send(delta(4, " painted", "cache-wire"));
      await expect(body.getByText("Cache answer painted", { exact: true })).toBeVisible();

      await page.clock.install({ time: new Date("2026-10-21T00:00:00Z") });
      await page.clock.pauseAt(new Date("2026-10-21T00:00:10Z"));
      await backend.send(delta(5, " buffered", "cache-wire"));
      await expect(body.getByText("Cache answer painted buffered", { exact: true })).toHaveCount(0);
      await page.getByRole("button", { name: "Conversation B", exact: true }).dispatchEvent("click");
      await expect(page.getByLabel("Synthetic active conversation")).toHaveText(B);
      await backend.release(await backend.read(B), history(closedTurn("nan311-b-turn", "Other conversation question", "Other conversation answer.", B), { chatId: B }));
      await expect(body.getByText("Other conversation answer.", { exact: true })).toBeVisible();
      await expect(body.getByText("Cache answer painted", { exact: true })).toHaveCount(0);
      await backend.send(delta(6, " while-away", "cache-wire"));

      await page.getByRole("button", { name: "Conversation A", exact: true }).dispatchEvent("click");
      await expect(page.getByLabel("Synthetic active conversation")).toHaveText(A);
      const revalidation = await backend.read(A, null, 1);
      await expect(body.getByText(/Cache answer painted buffered/)).toHaveCount(1);
      await backend.send(delta(7, " returned", "cache-wire"));
      await page.clock.resume();
      const restored = "Cache answer painted buffered while-away returned";
      await expect(body.getByText(restored, { exact: true })).toHaveCount(1);

      await backend.release(revalidation, history([
        ...closedTurn("nan311-return-prefix", "Return-only historical question", "Return-only historical prefix."),
        ...initial.events,
      ], { active: TURN }));
      await expect(body.getByText("Return-only historical prefix.", { exact: true })).toBeVisible();
      await backend.send(delta(8, " after revalidation", "cache-wire"));
      await expect(body.getByText(`${restored} after revalidation`, { exact: true })).toHaveCount(1);
      await expectBefore(body, "Return-only historical prefix.", `${restored} after revalidation`);
      expect(backend.reads.map((read) => read.chatId)).toEqual([A, B, A]);
      backend.healthy();
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      const { backend, body } = await openFixture(page);
      const latest = await backend.read();
      const repeated = "Repeated independent segment.";
      const foreground = "Unique foreground source";
      await backend.send(input(TURN, "Same-text segments question"));
      await backend.send(delta(8, foreground));
      await expect(body.getByText(foreground, { exact: true })).toBeVisible();
      await backend.release(latest, history([
        input(TURN, "Same-text segments question"),
        end(2, repeated, "independent-wire-a"),
        { ...at(TURN, 3, "activity"), event: "message", kind: "tool_hint", text: "Synthetic boundary A" },
        end(5, repeated, "independent-wire-b"),
        { ...at(TURN, 6, "activity"), event: "message", kind: "tool_hint", text: "Synthetic boundary B" },
        end(9, foreground, "live-wire", true),
      ], { active: TURN }));
      await expect(body.getByText(repeated, { exact: true })).toHaveCount(2);
      for (const segment of await body.getByText(repeated, { exact: true }).all()) await expect(segment).toBeVisible();
      await expectBefore(body, repeated, foreground);
      await backend.send(delta(10, " continues"));
      await expect(body.getByText(`${foreground} continues`, { exact: true })).toHaveCount(1);
      await expect(body.getByText(repeated, { exact: true })).toHaveCount(2);
      expect(backend.reads).toHaveLength(1);
      backend.healthy();
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      const { backend } = await openFixture(page);
      const base = closedTurn("before-graph", "Previous question", "Previous answer.");
      await backend.release(await backend.read(), history(base));
      const question = input(TURN, "Question requiring compaction");
      const system = { path: "/SOUL.md", name: "SOUL.md", state: "loaded" as const, tokens: 40 };
      const guide = { path: "/guide.md", name: "guide.md", state: "discovered" as const, tokens: 0 };
      const previous = { path: "/before.py", name: "before.py", state: "loaded" as const, tokens: 100 };
      const systemGraph = { nodes: [system, guide], edges: [{ source: system.path, target: guide.path }] };
      const started: ThreadProjectionEvent = { ...at(TURN, 1, "activity"), event: "model_request",
        run_id: "run", request_id: "active", sequence: 1, phase: "started",
        context_graph: { nodes: [system, guide, previous], edges: systemGraph.edges } };
      const compact: ThreadProjectionEvent = { ...at(TURN, 2, "activity"), event: "context_compaction",
        compaction_id: "active", phase: "succeeded", context_graph: systemGraph };
      await backend.send(question);
      await backend.send(started);
      await page.getByTestId("composer-context-usage").click();
      const sidebar = page.getByTestId("context-sidebar");
      await expect(sidebar.getByRole("button", { name: "/before.py, Loaded, About 100 tokens", exact: true })).toBeVisible();
      await backend.send(compact);
      await expect(sidebar.getByRole("button", { name: "/SOUL.md, Loaded, About 40 tokens", exact: true })).toBeVisible();
      await expect(sidebar.getByRole("button", { name: "/guide.md, Not loaded", exact: true })).toBeVisible();
      await expect(sidebar.getByRole("button", { name: "/before.py, Loaded, About 100 tokens", exact: true })).toHaveCount(0);

      const replay = history([...base, question, started, compact], { active: TURN });
      backend.refreshThread();
      await backend.release(await backend.read(A, null, 1), replay);
      await expect(sidebar.getByRole("button", { name: "/SOUL.md, Loaded, About 40 tokens", exact: true })).toBeVisible();
      await expect(sidebar.getByRole("button", { name: "/before.py, Loaded, About 100 tokens", exact: true })).toHaveCount(0);
      await page.reload();
      await backend.ready();
      await backend.release(await backend.read(A, null, 2), replay);
      if (!await sidebar.isVisible()) await page.getByTestId("composer-context-usage").click();
      await expect(sidebar.getByRole("button", { name: "/SOUL.md, Loaded, About 40 tokens", exact: true })).toBeVisible();
      await expect(sidebar.getByRole("button", { name: "/guide.md, Not loaded", exact: true })).toBeVisible();
      await expect(sidebar.getByRole("button", { name: "/before.py, Loaded, About 100 tokens", exact: true })).toHaveCount(0);
      backend.healthy();
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      const { backend } = await openFixture(page);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const contextHistory = (chatId: string, name: string, tokens: number) => {
        const turn = `${chatId}-context`;
        return history([
          input(turn, `Inspect ${name}`, chatId),
          { ...at(turn, 1, "activity", chatId), event: "model_request", request_id: `${turn}-request`,
            run_id: turn, sequence: 1, phase: "completed", context_window_tokens: 10000,
            usage: { prompt_tokens: tokens, context_tokens: tokens },
            request_usage: { prompt_tokens: tokens, context_tokens: tokens },
            context_graph: { nodes: [{ path: `/${name}`, name, state: "loaded", tokens: 100 }], edges: [] } },
          { ...at(turn, 2, "answer", chatId), event: "message", text: `Inspected ${name}.` },
          { ...at(turn, 3, "complete", chatId), event: "turn_end" },
        ], { chatId });
      };
      await backend.release(await backend.read(), contextHistory(A, "first.md", 1000));
      await page.getByTestId("composer-context-usage").click();
      const sidebar = page.getByTestId("context-sidebar");
      await expect(sidebar.getByRole("button", { name: "/first.md, Loaded, About 100 tokens", exact: true })).toBeVisible();
      await expect(sidebar.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "10");
      await sidebar.evaluate((node) => node.setAttribute("data-session-slot", "retained"));
      const expectSlot = async () => {
        await page.locator(".thread-layout").evaluate(async (node) => {
          await Promise.all(node.getAnimations().map((animation) => animation.finished));
        });
        await expect(sidebar).toHaveAttribute("data-session-slot", "retained");
        await expect.poll(() => sidebar.evaluate((node) => node.getBoundingClientRect().width)).toBe(420);
        await expect.poll(() => sidebar.locator(".file-preview-content").evaluate((node) => {
          const surface = document.querySelector(".thread-composer-surface")!;
          return Math.abs(node.getBoundingClientRect().bottom - surface.getBoundingClientRect().bottom);
        })).toBeLessThan(1);
        expect((await sidebar.locator(".file-preview-content").boundingBox())!.height).toBeGreaterThan(300);
      };
      await expectSlot();

      await page.getByRole("button", { name: "Conversation B", exact: true }).click();
      const target = await backend.read(B);
      await expect(sidebar.getByRole("button", { name: "/first.md, Loaded, About 100 tokens", exact: true })).toHaveCount(0);
      await expect(sidebar.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
      await expectSlot();

      await backend.release(target, history([], { chatId: B }));
      await expect(page.locator('.thread-layout[data-layout="hero"]')).toBeVisible();
      await expectSlot();
      for (const event of contextHistory(B, "second.md", 2000).events) await backend.send(event);
      await expect(sidebar.getByRole("button", { name: "/second.md, Loaded, About 100 tokens", exact: true })).toBeVisible();
      await expect(sidebar.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "20");
      await expectSlot();
      backend.healthy();
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      const { backend, body } = await openFixture(page, 1440, { activityMode: "expanded", fileEditDisplayMode: "diff" });
      const edited = history([
        input("edited-turn", "Review these synthetic edits"),
        { ...at("edited-turn", 1, "activity"), event: "file_edit", edits: [
          { call_id: "edit-1", tool: "edit_file", path: "src/example.ts", phase: "end",
            status: "done", added: 1, deleted: 1, approximate: false,
            diff: { format: "unified", text: "--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-const previous = 1;\n+const updated = 2;\n" } },
        ] },
        { ...at("edited-turn", 2, "answer"), event: "message", text: "Synthetic edits complete." },
        { ...at("edited-turn", 3, "complete"), event: "turn_end" },
      ]);
      await backend.release(await backend.read(), edited);
      await expect(body.getByTestId("syntax-highlighted-diff-hunk")).toBeVisible();
      const additions = await page.evaluateHandle(() => {
        const state = { diffs: 0 };
        const observer = new MutationObserver((records) => {
          for (const record of records) for (const node of record.addedNodes) {
            if (!(node instanceof Element)) continue;
            state.diffs += Number(node.matches('[data-testid="file-edit-diff"]'))
              + node.querySelectorAll('[data-testid="file-edit-diff"]').length;
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        return { state, observer };
      });
      await page.getByRole("button", { name: "Conversation B", exact: true }).click();
      const next = await backend.read(B);
      expect(await additions.evaluate(({ state, observer }) => {
        observer.disconnect();
        return state.diffs;
      })).toBe(0);
      await additions.dispose();
      await backend.release(next, history(closedTurn("other-turn", "Other question", "Other answer.", B), { chatId: B }));
      await expect(body.getByText("Other answer.", { exact: true })).toBeVisible();
      await expect(body.getByTestId("file-edit-diff")).toHaveCount(0);

      await page.getByRole("button", { name: "Conversation A", exact: true }).click();
      await backend.release(await backend.read(A, null, 1), edited);
      await expect(body.getByTestId("syntax-highlighted-diff-hunk")).toBeVisible();
      await expect(body.getByText("Synthetic edits complete.", { exact: true })).toBeVisible();
      backend.healthy();
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      const { backend, body } = await openFixture(page);
      const prefix: ThreadProjectionEvent[] = [
        input("shared-turn", "Shared question"),
        { ...at("shared-turn", 1, "activity"), event: "message", kind: "tool_hint", text: "Shared activity detail" },
        { ...at("shared-turn", 2, "answer"), event: "message", text: "Shared answer." },
        { ...at("shared-turn", 3, "complete"), event: "turn_end" },
      ];
      const source = history([...prefix, ...closedTurn("source-turn", "Source question", "Source answer.")]);
      const fork = history([
        ...prefix.map((event) => ({ ...event, chat_id: B })),
        ...closedTurn("fork-turn", "Fork question", "Fork answer.", B),
      ], { chatId: B });
      await backend.release(await backend.read(), source);
      await expect(body.getByText("Source answer.", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Conversation B", exact: true }).click();
      await backend.release(await backend.read(B), fork);
      await expect(body.getByText("Fork answer.", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Conversation A", exact: true }).click();
      await backend.read(A, null, 1);
      await expect(body.getByText("Source answer.", { exact: true })).toBeVisible();
      const activity = body.getByRole("button", { name: /^Worked/ });
      await expect(activity).toHaveAttribute("aria-expanded", "false");
      await activity.click();
      await expect(body.getByTestId("agent-activity-content")).toBeVisible();

      await page.getByRole("button", { name: "Conversation B", exact: true }).click();
      const forkRead = await backend.read(B, null, 1);
      await expect(body.getByText("Fork answer.", { exact: true })).toBeVisible();
      await expect(activity).toHaveAttribute("aria-expanded", "false");
      await backend.release(forkRead, fork);

      await page.getByRole("button", { name: "Conversation A", exact: true }).click();
      await backend.release(await backend.read(A, null, 2), source);
      await expect(body.getByText("Source answer.", { exact: true })).toBeVisible();
      await expect(activity).toHaveAttribute("aria-expanded", "false");
      backend.healthy();
    } finally {
      await page.close();
    }
  }
});
