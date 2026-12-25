import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import type { InboundEvent, ThreadProjectionEvent } from "../src/lib/types";

const chatId = "answer-order";
const desktopPromptInset = 16;

test.use({ serviceWorkers: "block" });

async function openThread(
  page: Page,
  withHistory: boolean,
  immediateReply = false,
  options: { shortHistory?: boolean; beforeSend?: () => Promise<void> } = {},
) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.route("**/api/**", (route) => route.fulfill({ status: 404, json: {} }));
  await page.route("**/api/commands", (route) => route.fulfill({ json: { commands: [] } }));
  const events: ThreadProjectionEvent[] = withHistory ? Array.from({ length: options.shortHistory ? 1 : 12 }, (_, index) => [
    { event: "user_message" as const, chat_id: chatId, turn_id: `old-${index}`, turn_seq: 1, text: `Earlier question ${index}`, starts_turn: true },
    { event: "message" as const, chat_id: chatId, turn_id: `old-${index}`, turn_seq: 2, text: (immediateReply ? `## Earlier answer ${index}\n\nFirst paragraph.\n\nSecond paragraph.\n\n` : `Earlier answer ${index}. `).repeat(options.shortHistory ? 1 : 8) },
    { event: "turn_end" as const, chat_id: chatId, turn_id: `old-${index}`, turn_seq: 3 },
  ]).flat() : [];
  await page.route("**/api/sessions/*/webui-thread?*", (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    return route.fulfill({ json: {
      schemaVersion: 3, projection: "events", events: path.includes(`/sessions/websocket:${chatId}/`) ? events : [],
      has_more: false, has_pending_tool_calls: false,
    } });
  });
  let socket!: WebSocketRoute;
  let attached = false;
  const sent: Array<{ type: string; turn_id?: string }> = [];
  await page.routeWebSocket("**/answer-order-socket", (route) => {
    socket = route;
    route.onMessage((raw) => {
      const frame = JSON.parse(String(raw)) as { type: string; chat_id: string; turn_id?: string };
      if (frame.type === "attach") {
        attached = true;
        route.send(JSON.stringify({ event: "attached", chat_id: frame.chat_id }));
      } else if (frame.type === "message") {
        sent.push(frame);
        if (immediateReply) {
          const base = { chat_id: chatId, turn_id: frame.turn_id, stream_id: "fast" };
          route.send(JSON.stringify({ event: "delta", ...base, turn_seq: 1, text: "Immediate answer" }));
          route.send(JSON.stringify({ event: "stream_end", ...base, turn_seq: 2 }));
          route.send(JSON.stringify({ event: "turn_end", chat_id: chatId, turn_id: frame.turn_id, turn_seq: 3 }));
        }
      }
    });
  });
  await page.goto("/browser/fixture.html?case=answer-order&sendable=1");
  await expect.poll(() => attached).toBe(true);
  await expect(page.getByRole("status", { name: "Loading conversation…" })).toHaveCount(0);
  const input = page.getByRole("textbox", { name: "Message input", exact: true });
  await input.fill("My anchored question");
  await options.beforeSend?.();
  await input.press("Enter");
  await expect.poll(() => sent.find((frame) => frame.turn_id)?.turn_id).toBeTruthy();
  const turnId = sent.find((frame) => frame.turn_id)!.turn_id!;
  return {
    errors,
    turnId,
    emit: (...frames: InboundEvent[]) => frames.forEach((frame) => socket.send(JSON.stringify(frame))),
  };
}

const topbarHistoryEvents: ThreadProjectionEvent[] = Array.from({ length: 4 }, (_, index) => [
  { event: "user_message" as const, chat_id: chatId, turn_id: `old-${index}`, turn_seq: 1, text: `Earlier question ${index}`, starts_turn: true },
  { event: "message" as const, chat_id: chatId, turn_id: `old-${index}`, turn_seq: 2, text: `Earlier answer ${index}. `.repeat(12) },
  { event: "turn_end" as const, chat_id: chatId, turn_seq: 3, turn_id: `old-${index}` },
]).flat();

async function verifyTopbarClearance(page: Page, viewport: { width: number; height: number }, hasTouch: boolean) {
  const title = "Review the release notes and prepare the deployment checklist";
  await page.setViewportSize(viewport);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem("nanobot.locale", "en");
    localStorage.setItem("nanobot-webui.active-dialogues-panel", JSON.stringify({ pinned: true }));
  });
  await page.route("**/webui/bootstrap*", (route) => route.fulfill({
    json: {
      token: "fixture",
      api_token: "fixture",
      ws_path: "/topbar-clearance-events",
      expires_in: 300,
      terminal: { webui: { capabilities: ["webui.core.v1"] } },
    },
  }));
  let attached = false;
  const sent: Array<{ type: string; turn_id?: string }> = [];
  await page.routeWebSocket("**/topbar-clearance-events*", (route) => {
    route.onMessage((raw) => {
      const frame = JSON.parse(String(raw)) as { type: string; chat_id: string; turn_id?: string };
      if (frame.type === "attach") {
        attached = true;
        route.send(JSON.stringify({ event: "attached", chat_id: frame.chat_id }));
      } else if (frame.type === "message") {
        sent.push(frame);
      }
    });
  });
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/sessions") {
      const list = [
        { key: `websocket:${chatId}`, title, handle: { id: "handle_0123456789abcdef0123456789abcdef", name: "fima" }, updated_at: "2026-12-08T10:00:00Z", preview: "Earlier question 3" },
        { key: "websocket:other-1", title: "2", handle: { id: "handle_0123456789abcdef0123456789abcde0", name: "alpha" }, updated_at: "2026-12-08T09:59:00Z", preview: "Other" },
      ];
      return route.fulfill({
        json: url.searchParams.has("view")
          ? { keys: list.map((item) => item.key) }
          : { sessions: url.searchParams.get("archived") === "true" ? [] : list },
      });
    }
    if (url.pathname === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
    if (url.pathname === "/api/settings") {
      return route.fulfill({
        json: {
          agent: {
            model: "gpt-5.4",
            provider: "openai",
            resolved_provider: "openai",
            has_api_key: true,
            model_preset: "default",
            max_tokens: 8192,
            context_window_tokens: 200_000,
            temperature: 0.1,
            reasoning_effort: null,
          },
          providers: [{ name: "openai", label: "OpenAI", configured: true, auth_type: "api_key" }],
          channels: [],
          model_presets: [{
            name: "default",
            active: true,
            is_default: true,
            model: "gpt-5.4",
            provider: "openai",
            resolved_provider: "openai",
            max_tokens: 8192,
            context_window_tokens: 200_000,
            temperature: 0.1,
            reasoning_effort: null,
          }],
          model_call_order: ["default"],
        },
      });
    }
    if (url.pathname === "/api/commands") return route.fulfill({ json: { commands: [] } });
    if (url.pathname.endsWith("/webui-thread")) {
      return route.fulfill({
        json: {
          schemaVersion: 3,
          projection: "events",
          events: topbarHistoryEvents,
          has_more: false,
          has_pending_tool_calls: false,
        },
      });
    }
    return route.fulfill({ status: 404, json: {} });
  });

  await page.goto(`/#/chat/${encodeURIComponent(`websocket:${chatId}`)}`);
  await expect.poll(() => attached).toBe(true);
  await expect(page.getByTestId("workspace-top-bar")).toHaveAttribute("data-topbar-overlay", "");
  const input = page.getByRole("textbox", { name: `Message ${title}` });
  await input.fill("u");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect.poll(() => sent.length).toBeGreaterThan(0);

  const viewportRegion = page.getByTestId("thread-message-region");
  const prompt = viewportRegion.locator("[data-user-prompt-id]").last();
  const bubble = prompt.locator("[data-user-text-bubble]");
  await expect(bubble).toContainText("u");

  const promptInset = () => prompt.evaluate((node) => Math.floor(node.getBoundingClientRect().top
    - node.closest('[data-testid="thread-message-region"]')!.getBoundingClientRect().top));
  const readHit = () => bubble.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const bar = document.querySelector<HTMLElement>("[data-workspace-topbar]")!;
    const row = node.closest<HTMLElement>(".thread-message-row")!;
    const bounds = row.getBoundingClientRect();
    const style = getComputedStyle(row);
    const left = bounds.left + parseFloat(style.paddingLeft);
    const right = bounds.right - parseFloat(style.paddingRight);
    const capsules = Array.from(bar.querySelectorAll(".liquid-glass-capsule"), (el) => el.getBoundingClientRect())
      .filter((capsule) => capsule.width && capsule.height);
    const topPoint = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 4);
    return {
      capsuleOverlaps: capsules.some((capsule) => capsule.right > left && capsule.left < right),
      belowBar: rect.top >= bar.getBoundingClientRect().bottom,
      topHitInsideBubble: Boolean(topPoint && node.contains(topPoint)),
    };
  });
  const clearOfControls = { capsuleOverlaps: true, belowBar: true, topHitInsideBubble: true };
  if (!hasTouch) {
    const detail = page.locator(".session-crumb-detail");
    await expect(detail).toHaveCSS("opacity", "0");
    await expect.poll(promptInset).toBe(desktopPromptInset);
    await expect.poll(readHit).toEqual({ capsuleOverlaps: true, belowBar: false, topHitInsideBubble: true });
    await page.getByRole("button", { name: "Unpin panel" }).click();
    await expect(detail).toHaveCSS("opacity", "1");
    await expect.poll(promptInset).toBe(48);
    await expect.poll(readHit).toEqual(clearOfControls);
    await page.setViewportSize({ width: 1920, height: viewport.height });
    await expect(viewportRegion).toHaveCSS("scroll-padding-top", `${desktopPromptInset}px`);
    await expect.poll(promptInset).toBe(desktopPromptInset);
    await expect.poll(readHit).toEqual({ capsuleOverlaps: false, belowBar: false, topHitInsideBubble: true });
    await page.setViewportSize({ width: 960, height: viewport.height });
  }
  await expect.poll(promptInset).toBe(48);
  await expect.poll(readHit).toEqual(clearOfControls);
  expect(errors).toEqual([]);
}

test("anchors submitted prompts smoothly, preserves anchor during streaming, completion, switching, and desktop topbar changes", async ({ context }) => {
  test.setTimeout(120_000);

  // Reduced-motion immediate prompt anchor
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 800 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      const { errors } = await openThread(page, true, false, { shortHistory: true });
      const prompt = page.getByTestId("thread-message-region").locator("[data-user-prompt-id]").filter({ hasText: "My anchored question" });
      const promptOffset = () => prompt.evaluate((node) => {
        const region = node.closest('[data-testid="thread-message-region"]')!;
        return node.getBoundingClientRect().top - region.getBoundingClientRect().top;
      });
      await expect.poll(async () => Math.floor(await promptOffset())).toBe(desktopPromptInset);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }

  // Anchors submitted prompts without following streamed text across widths and history states
  for (const width of [390, 1440]) {
    for (const withHistory of [false, true]) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 800 });
        const { emit, errors, turnId } = await openThread(page, withHistory);
        const viewport = page.getByTestId("thread-message-region");
        const prompt = viewport.locator("[data-user-prompt-id]").filter({ hasText: "My anchored question" });
        await expect(prompt).toHaveCount(1);
        const promptOffset = () => prompt.evaluate((node) => {
          const region = node.closest('[data-testid="thread-message-region"]')!;
          return node.getBoundingClientRect().top - region.getBoundingClientRect().top;
        });
        const anchoredInset = () => promptOffset().then(Math.floor);
        await expect.poll(anchoredInset).toBe(width === 390 ? 48 : desktopPromptInset);
        if (width === 1440 && withHistory) {
          const beforeResize = await viewport.evaluate((node) => node.scrollTop);
          await page.setViewportSize({ width, height: 1000 });
          await expect.poll(anchoredInset).toBe(desktopPromptInset);
          expect(await viewport.evaluate((node) => node.scrollTop)).toBe(beforeResize);
          await page.setViewportSize({ width: 390, height: 800 });
          await expect(prompt.getByRole("button", { name: "Message actions" })).toBeVisible();
          await expect.poll(anchoredInset).toBe(48);
          expect(await viewport.evaluate((node) => node.scrollTop)).toBeGreaterThan(beforeResize);
        }
        const initialOffset = await promptOffset();
        const initialTop = await viewport.evaluate((node) => node.scrollTop);
        const base = { chat_id: chatId, turn_id: turnId, stream_id: "answer" };
        emit({ event: "delta", ...base, turn_seq: 1, text: "The short opening." });
        await expect(page.getByText("The short opening.", { exact: true })).toBeVisible();
        await expect.poll(promptOffset).toBeCloseTo(initialOffset, 0);
        expect(await viewport.evaluate((node) => node.scrollTop)).toBeCloseTo(initialTop, 0);

        emit({ event: "delta", ...base, turn_seq: 2, text: `\n\n${"Long streamed answer line.\n\n".repeat(90)}END-FIRST-BATCH` });
        await expect(viewport).toContainText("END-FIRST-BATCH");
        expect(await viewport.evaluate((node) => node.scrollTop)).toBeCloseTo(initialTop, 0);
        await expect.poll(promptOffset).toBeCloseTo(initialOffset, 0);

        await viewport.hover();
        await page.mouse.wheel(0, 360);
        await expect.poll(() => viewport.evaluate((node) => node.scrollTop)).toBeGreaterThan(initialTop + 100);
        const readingTop = await viewport.evaluate((node) => node.scrollTop);
        emit({ event: "delta", ...base, turn_seq: 3, text: `\n\n${"More streamed text.\n\n".repeat(30)}END-SECOND-BATCH` });
        await expect(viewport).toContainText("END-SECOND-BATCH");
        expect(await viewport.evaluate((node) => node.scrollTop)).toBeCloseTo(readingTop, 0);

        await page.getByRole("button", { name: "Scroll to bottom" }).click();
        await expect.poll(() => viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop))
          .toBeLessThanOrEqual(0.5);
        const bottomTop = await viewport.evaluate((node) => node.scrollTop);
        emit({ event: "delta", ...base, turn_seq: 4, text: `\n\n${"New text after navigation.\n\n".repeat(20)}END-THIRD-BATCH` });
        await expect(viewport).toContainText("END-THIRD-BATCH");
        await expect.poll(() => viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop))
          .toBeLessThanOrEqual(0.5);
        expect(await viewport.evaluate((node) => node.scrollTop)).toBeGreaterThan(bottomTop + 100);

        // Scrolling up stops following immediately; further streaming stays put until clicking the arrow again.
        await viewport.hover();
        await page.mouse.wheel(0, -240);
        await expect.poll(() => viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop))
          .toBeGreaterThan(100);
        const pausedTop = await viewport.evaluate((node) => node.scrollTop);
        emit({ event: "delta", ...base, turn_seq: 5, text: `\n\n${"Paused after scroll up.\n\n".repeat(15)}END-FOURTH-BATCH` });
        await expect(viewport).toContainText("END-FOURTH-BATCH");
        expect(await viewport.evaluate((node) => node.scrollTop)).toBeCloseTo(pausedTop, 0);

        await page.getByRole("button", { name: "Scroll to bottom" }).click();
        await expect.poll(() => viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop))
          .toBeLessThanOrEqual(0.5);
        emit({ event: "delta", ...base, turn_seq: 6, text: `\n\n${"Resumed after second click.\n\n".repeat(10)}END-FIFTH-BATCH` });
        await expect(viewport).toContainText("END-FIFTH-BATCH");
        await expect.poll(() => viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop))
          .toBeLessThanOrEqual(0.5);
        const finalBottomTop = await viewport.evaluate((node) => node.scrollTop);
        emit({ event: "delta", ...base, turn_seq: 7, text: `\n\n${"Final lines.\n\n".repeat(20)}END-OF-REPLY` },
          { event: "stream_end", ...base, turn_seq: 8 },
          { event: "turn_end", chat_id: chatId, turn_id: turnId, turn_seq: 9 });
        await expect(page.getByRole("button", { name: "Stop response" })).toHaveCount(0);
        await expect(viewport).toContainText("END-OF-REPLY");
        await expect.poll(() => viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop))
          .toBeLessThanOrEqual(0.5);
        expect(await viewport.evaluate((node) => node.scrollTop)).toBeGreaterThan(finalBottomTop + 100);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
  }

  // Immediate completion & lazy Markdown layout
  {
    const page = await context.newPage();
    let releaseMarkdown = () => {};
    try {
      await page.setViewportSize({ width: 1440, height: 800 });
      const markdownReady = new Promise<void>((resolve) => { releaseMarkdown = resolve; });
      await page.route("**/src/components/MarkdownTextRenderer.tsx*", async (route) => {
        await markdownReady;
        await route.continue();
      });
      const { errors } = await openThread(page, true, true, {
        shortHistory: true,
        beforeSend: () => page.locator("[data-assistant-message]").click(),
      });
      const viewport = page.getByTestId("thread-message-region");
      const prompt = viewport.locator("[data-user-prompt-id]").filter({ hasText: "My anchored question" });
      await expect(viewport).toContainText("Immediate answer");
      await expect(page.getByRole("button", { name: "Stop response" })).toHaveCount(0);
      const promptOffset = () => prompt.evaluate((node) => {
        const region = node.closest('[data-testid="thread-message-region"]')!;
        return node.getBoundingClientRect().top - region.getBoundingClientRect().top;
      });
      const anchoredInset = () => promptOffset().then(Math.floor);
      await expect.poll(anchoredInset).toBe(desktopPromptInset);
      releaseMarkdown();
      await expect(viewport.getByRole("heading", { name: "Earlier answer 0" })).toBeAttached();
      await expect.poll(anchoredInset).toBe(desktopPromptInset);
      expect(errors).toEqual([]);
    } finally {
      releaseMarkdown();
      await page.close();
    }
  }

  // Clears anchor on conversation switch
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 800 });
      const { emit, errors, turnId } = await openThread(page, true);
      const viewport = page.getByTestId("thread-message-region");
      const base = { chat_id: chatId, turn_id: turnId, stream_id: "answer" };
      emit({ event: "delta", ...base, turn_seq: 1, text: `${"Long output before switching.\n\n".repeat(80)}BEFORE-SWITCH` });
      await expect(viewport).toContainText("BEFORE-SWITCH");
      await page.getByRole("button", { name: "Switch topic" }).click();
      await expect(page.getByText("My anchored question", { exact: true })).toHaveCount(0);
      emit({ event: "delta", ...base, turn_seq: 2, text: "\n\nOutput while away." });
      await expect(page.getByText("Output while away.", { exact: true })).toHaveCount(0);
      await page.getByRole("button", { name: "Switch topic" }).click();
      await expect(page.getByText("My anchored question", { exact: true })).toHaveCount(1);
      await expect(viewport).toContainText("Output while away.");
      await expect.poll(() => viewport.evaluate((node) => node.clientHeight)).toBeLessThan(800);
      await expect.poll(() => page.locator(".thread-layout").evaluate((node) =>
        node.getAnimations({ subtree: true }).some((animation) => animation instanceof CSSTransition && animation.playState === "running"),
      )).toBe(false);
      await expect.poll(() => viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop))
        .toBeLessThanOrEqual(1);
      const reopenedTop = await viewport.evaluate((node) => node.scrollTop);
      emit({ event: "delta", ...base, turn_seq: 3, text: `\n\n${"Output after returning.\n\n".repeat(30)}AFTER-RETURN` });
      await expect(viewport).toContainText("AFTER-RETURN");
      expect(await viewport.evaluate((node) => node.scrollTop)).toBeCloseTo(reopenedTop, 0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }

  // Scrolls latest prompt back to its send position after reopening a short answer
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1600, height: 900 });
      await openThread(page, true, true);
      const viewport = page.getByTestId("thread-message-region");
      const prompt = viewport.locator("[data-user-prompt-id]").filter({ hasText: "My anchored question" });
      const offset = () => prompt.evaluate((node) => node.getBoundingClientRect().top
        - node.closest('[data-testid="thread-message-region"]')!.getBoundingClientRect().top);
      await expect(viewport).toContainText("Immediate answer");
      const inset = await viewport.evaluate((node) => parseFloat(getComputedStyle(node).scrollPaddingTop));
      await expect.poll(async () => Math.abs(await offset() - inset)).toBeLessThan(1);

      const switchTopic = page.getByRole("button", { name: "Switch topic" });
      await switchTopic.click();
      await expect(prompt).toHaveCount(0);
      await switchTopic.click();
      await expect(prompt).toHaveCount(1);
      await expect.poll(offset).toBeGreaterThan(inset + 100);
      await viewport.hover();
      await page.mouse.wheel(0, -600);
      await expect.poll(offset).toBeGreaterThan(inset + 100);
      await page.mouse.wheel(0, 2400);
      await expect.poll(async () => Math.abs(await offset() - inset)).toBeLessThan(1);

      const input = page.getByRole("textbox", { name: "Message input", exact: true });
      await expect(input).not.toBeFocused();
      await input.click();
      await expect(input).toBeFocused();
      expect(Math.abs(await offset() - inset)).toBeLessThan(1);
    } finally {
      await page.close();
    }
  }

  // Desktop floating chat topbar clearance
  {
    const page = await context.newPage();
    try {
      await verifyTopbarClearance(page, { width: 1440, height: 760 }, false);
    } finally {
      await page.close();
    }
  }

  // Smooth prompt anchoring motion on send (uses context clock, run last)
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 800 });
      await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
      await openThread(page, true, false, {
        shortHistory: true,
        beforeSend: async () => {
          await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
          await page.evaluate(() => {
            const samples: number[] = [];
            Object.assign(window, { __promptMotion: { samples } });
            document.querySelector("textarea")!.addEventListener("keydown", (event) => {
              if (event.key !== "Enter") return;
              const started = performance.now();
              const sample = () => {
                const viewport = document.querySelector<HTMLElement>('[data-testid="thread-message-region"]');
                if (viewport) samples.push(viewport.scrollTop);
                if (performance.now() - started < 400) requestAnimationFrame(sample);
              };
              sample();
            }, { once: true });
          });
        },
      });
      await page.clock.runFor(400);
      const positions = await page.evaluate(() => (window as unknown as { __promptMotion: { samples: number[] } }).__promptMotion.samples);
      const distinctPositions = new Set(positions.map((position) => Math.round(position)));
      expect(distinctPositions.size).toBeGreaterThan(3);
      const viewport = page.getByTestId("thread-message-region");
      const prompt = viewport.locator("[data-user-prompt-id]").filter({ hasText: "My anchored question" });
      const promptTopOffset = await prompt.evaluate((node) => {
        const region = node.closest('[data-testid="thread-message-region"]')!;
        return node.getBoundingClientRect().top - region.getBoundingClientRect().top;
      });
      expect(Math.floor(promptTopOffset)).toBe(desktopPromptInset);
    } finally {
      await page.clock.resume();
      await page.close();
    }
  }
});

test.describe("touch floating topbar clearance", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: "reduce", serviceWorkers: "block" });

  test("keeps anchored prompt reachable below the floating chat topbar on touch", async ({ page }) => {
    await verifyTopbarClearance(page, { width: 390, height: 844 }, true);
  });
});
