import { execFileSync } from "node:child_process";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { expect, test, type WebSocketRoute } from "@playwright/test";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/2uoAAAAASUVORK5CYII=";

test("message edits handle moved/replaced sources, offline reconnects, and rejected refreshes", async ({ context }) => {
  test.setTimeout(120_000);
  const chat_id = "answer-order";

  for (const paged of [true, false]) {
    const page = await context.newPage();
    try {
      const snapshot = (id: string, text: string, hasEarlier: boolean, media_urls?: { name: string; url: string }[]) => ({
        schemaVersion: 3, projection: "events",
        events: [
          { event: "user_message", chat_id, turn_id: id, input_id: `input-${id}`, turn_seq: 1, starts_turn: true, text, media_urls },
          { event: "turn_end", chat_id, turn_id: id, turn_seq: 2 },
        ],
        page: { has_more_before: hasEarlier, before_cursor: hasEarlier ? "earlier" : null, user_message_offset: hasEarlier ? 1 : 0 },
      });
      let thread = snapshot("original", "", false, [{ name: "notes.pdf", url: "/media/original-notes" }]);
      const edits: unknown[] = [];
      let socket: WebSocketRoute;
      await page.route("**/api/**", (route) => route.fulfill({ status: 404, json: {} }));
      await page.route("**/api/sessions/*/webui-thread?*", (route) => route.fulfill({ json: thread }));
      await page.routeWebSocket("**/answer-order-socket", (ws) => ws.onMessage((raw) => {
        const frame = JSON.parse(String(raw));
        if (frame.type === "attach") {
          socket = ws;
          ws.send(JSON.stringify({ event: "attached", chat_id }));
        }
        if (frame.action === "chat.edit") {
          edits.push(frame.payload);
          ws.send(JSON.stringify({ event: "webui_response", request_id: frame.request_id, ok: true, result: { accepted: true } }));
        }
      }));
      await page.goto("/browser/fixture.html?case=answer-order");
      const row = page.locator("[data-user-prompt-id]").first();
      await row.hover();
      const edit = row.getByRole("button", { name: "Edit message" });
      await expect(edit).toBeInViewport({ ratio: 1 });
      await edit.click();
      const editor = page.getByRole("textbox", { name: "Edit message" });
      await expect(editor).toBeFocused();
      await expect(editor).toHaveValue("");
      await editor.fill("My edit");
      const attachment = page.getByRole("button", { name: "notes.pdf" });
      await expect(attachment).toBeVisible();

      await expect.poll(() => !!socket).toBe(true);
      thread = snapshot("other", "Question from another tab", paged);
      socket!.send(JSON.stringify({ event: "history_invalidated", chat_id }));
      await expect(page.getByText("Question from another tab", { exact: true })).toBeVisible();
      await expect(editor).toHaveValue("My edit");
      await expect(attachment).toBeVisible();
      if (paged) {
        await page.getByRole("button", { name: "Resend" }).click();
        const confirmDialog = page.getByRole("alertdialog");
        await expect(confirmDialog).toBeVisible();
        await confirmDialog.getByRole("button", { name: "Resend" }).click();
        await expect(editor).toHaveCount(0);
        expect(edits).toEqual([{ chat_id, turn_id: expect.any(String), text: "My edit", source_id: "input-original" }]);
      } else {
        await expect(page.getByText(/copy your draft/)).toHaveCount(0);
        await editor.press("Control+Enter");
        await expect(page.locator('[data-toast-viewport="thread"]')).toContainText("copy your draft");
        await expect(editor).not.toHaveAttribute("aria-invalid", "true");
        await expect(editor).toHaveValue("My edit");
        expect(edits).toEqual([]);
      }
    } finally {
      await page.close();
    }
  }

  // Reconnect that discovers an offline edit keeps the new socket's live reply
  {
    const page = await context.newPage();
    try {
      const prompt = (id: string, text: string) => ({ event: "user_message", chat_id, turn_id: id, turn_seq: 1, starts_turn: true, text });
      const delta = (id: string, seq: number, text: string) => ({ event: "delta", chat_id, turn_id: id, turn_seq: seq, stream_id: id, text });
      let socket: WebSocketRoute;
      let attachments = 0;
      let edited = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route("**/api/**", (route) => route.fulfill({ status: 404, json: {} }));
      await page.route("**/api/sessions/*/webui-thread?*", async (route) => {
        if (edited) await held;
        await route.fulfill({ json: {
          schemaVersion: 3, projection: "events", page: { history_generation: edited ? "edited" : "original", has_more_before: false },
          events: edited ? [prompt("new", "Edited prompt"), delta("new", 2, "Stored ")] : [prompt("old", "Original prompt")],
        } });
      });
      await page.routeWebSocket("**/answer-order-socket", (ws) => ws.onMessage((raw) => {
        if (JSON.parse(String(raw)).type !== "attach") return;
        socket = ws;
        attachments++;
        ws.send(JSON.stringify({ event: "attached", chat_id }));
        if (edited) {
          ws.send(JSON.stringify(delta("new", 2, "Stored ")));
          ws.send(JSON.stringify(delta("new", 3, "live reply")));
        }
      }));
      const initialHistory = page.waitForResponse("**/api/sessions/*/webui-thread?*");
      await page.goto("/browser/fixture.html?case=answer-order&reconnect=1");
      await initialHistory;
      await expect(page.getByText("Original prompt", { exact: true })).toBeVisible();
      await expect.poll(() => attachments).toBe(1);
      socket!.send(JSON.stringify(delta("old", 2, "Retired live reply")));
      await expect(page.getByText("Retired live reply", { exact: true })).toBeVisible();
      edited = true;
      await socket!.close({ code: 1011, reason: "miss edit while offline" });
      await expect.poll(() => attachments).toBe(2);
      await expect(page.getByText("Stored live reply", { exact: true })).toBeVisible();
      release();
      await expect(page.getByText("Edited prompt", { exact: true })).toBeVisible();
      await expect(page.getByText("Stored live reply", { exact: true })).toBeVisible();
      await expect(page.getByText("Original prompt", { exact: true })).toHaveCount(0);
      await expect(page.getByText("Retired live reply", { exact: true })).toHaveCount(0);
    } finally {
      await page.close();
    }
  }

  for (const changed of [true, false]) {
    const page = await context.newPage();
    try {
      const edits: unknown[] = [];
      await page.route("**/api/**", (route) => route.fulfill({ status: 404, json: {} }));
      let releaseRefresh!: () => void;
      const reviewing = new Promise<void>((resolve) => { releaseRefresh = resolve; });
      await page.route("**/api/sessions/*/webui-thread?*", async (route) => {
        const updated = edits.length > 0;
        if (updated) await reviewing;
        await route.fulfill({ json: {
          schemaVersion: 3, projection: "events", page: { has_more_before: false }, events: [
            { event: "user_message", chat_id, turn_id: "original", turn_seq: 1, starts_turn: true, text: "Summarize the meeting notes." },
            { event: "turn_end", chat_id, turn_id: "original", turn_seq: 2 },
            ...(updated && changed ? [
              { event: "user_message", chat_id, turn_id: "new", turn_seq: 1, starts_turn: true, text: "Include the latest decisions." },
              { event: "turn_end", chat_id, turn_id: "new", turn_seq: 2 },
            ] : []),
          ],
        } });
      });
      await page.routeWebSocket("**/answer-order-socket", (ws) => ws.onMessage((raw) => {
        const frame = JSON.parse(String(raw));
        if (frame.type === "attach") ws.send(JSON.stringify({ event: "attached", chat_id }));
        if (frame.action === "chat.edit") {
          edits.push(frame.payload);
          ws.send(JSON.stringify({ event: "webui_response", request_id: frame.request_id, ...(edits.length === 1
            ? { ok: false, error: { status: 409, message: "edit_session_busy" } }
            : { ok: true, result: { accepted: true } }) }));
        }
      }));
      await page.goto("/browser/fixture.html?case=answer-order&sendable=1");
      const row = page.locator("[data-user-prompt-id]").first();
      await row.hover();
      await row.getByRole("button", { name: "Edit message" }).click();
      const editor = page.getByRole("textbox", { name: "Edit message" });
      const resend = page.getByRole("button", { name: "Resend" });
      await editor.fill("Summarize the decisions and list the next steps.");
      await resend.click();
      const toasts = page.locator('[data-toast-viewport="thread"]');
      const notice = toasts.getByText(/The conversation has changed/);
      await expect(toasts.getByText("Refreshing the conversation…")).toBeVisible();
      await expect(resend).toBeDisabled();
      await editor.press("Control+Enter");
      releaseRefresh();
      await expect(resend).toBeEnabled();
      if (changed) {
        await expect(page.getByText("Include the latest decisions.", { exact: true })).toBeVisible();
        await expect(notice).toBeVisible();
      } else {
        await expect(notice).toHaveCount(0);
      }
      expect(edits).toHaveLength(1);
      await expect(editor).not.toHaveAttribute("aria-invalid", "true");
      await expect(editor).toHaveValue("Summarize the decisions and list the next steps.");
      await editor.press("Control+Enter");
      if (changed) {
        const confirmDialog = page.getByRole("alertdialog");
        await expect(confirmDialog).toBeVisible();
        await confirmDialog.getByRole("button", { name: "Resend" }).click();
      }
      await expect(editor).toHaveCount(0);
      await expect(notice).toHaveCount(0);
      expect(edits).toHaveLength(2);
      expect(edits[1]).toEqual(edits[0]);
    } finally {
      await page.close();
    }
  }
});

// Merged from mcp-activity-icons.spec.ts
test.describe("MCP activity icon caching", () => {
  test.use({ ignoreHTTPSErrors: true });

  test("direct and restored MCP calls share catalog reads and reuse a cacheable HTTPS icon", async ({ page }, info) => {
    // Playwright HTTP routing disables Chromium's native HTTP cache.
    let pem: string | undefined;
    try {
      pem = execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-days", "1", "-keyout", "-", "-out", "-"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      info.annotations.push({ type: "coverage", description: "No OpenSSL; tested inline icons, not HTTP cache reuse." });
    }
    const hits: (string | undefined)[] = [];
    const server = pem && createServer({ key: pem, cert: pem }, (req, res) => {
      hits.push(req.headers.referer);
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" });
      res.end(Buffer.from(png, "base64"));
    });
    if (server) await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const inline = `data:image/png;base64,${png}`;
      const src = server ? `https://127.0.0.1:${(server.address() as AddressInfo).port}/mark.png` : inline;
      const base = { chat_id: "answer-order", turn_id: "mcp-turn" };
      const events = [
        { ...base, event: "user_message", turn_seq: 1, text: "Look up records", starts_turn: true },
        { ...base, event: "message", turn_seq: 2, kind: "tool_hint", text: "mcp_team_docs_find_page({})" },
        { ...base, event: "message", turn_seq: 3, kind: "tool_hint", text: "mcp_reader--local_lookup({})" },
      ];
      await page.addInitScript(({ src, inline, events }) => {
        localStorage.setItem("nanobot.locale", "en");
        localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({ schemaVersion: 1, activityMode: "expanded" }));
        const original = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input), location.href);
          if (!url.pathname.startsWith("/api/")) return original(input, init);
          let body: unknown = {};
          if (url.pathname.endsWith("/mcp-presets")) {
            sessionStorage.setItem("catalogReads", String(Number(sessionStorage.getItem("catalogReads")) + 1));
            body = { installed_count: 2, presets: [{ name: "team", icons: [] }, { name: "team_docs", icons: [{ src }] }],
              plugin_server_icons: { "reader--local": [{ src: inline }] } };
          } else if (url.pathname.endsWith("/webui-thread")) {
            body = { schemaVersion: 3, projection: "events", events: sessionStorage.getItem("restore") ? events : [], has_more: false };
          }
          return Promise.resolve(Response.json(body));
        };
      }, { src, inline, events });
      let socket: WebSocketRoute | undefined;
      await page.routeWebSocket("**/answer-order-socket", route => route.onMessage(raw => {
        const frame = JSON.parse(String(raw));
        if (frame.type === "attach") {
          socket = route;
          route.send(JSON.stringify({ event: "attached", chat_id: frame.chat_id }));
        }
      }));
      await page.goto("/browser/fixture.html?case=answer-order");
      await expect.poll(() => !!socket).toBe(true);
      await expect(page.getByRole("status", { name: "Loading conversation…" })).toHaveCount(0);
      for (const frame of events) socket!.send(JSON.stringify(frame));
      for (const reads of [1, 2]) {
        const mark = page.getByTestId("activity-mcp-logo-team_docs").locator("img").first();
        await expect(mark).toHaveAttribute("src", src);
        await expect.poll(() => mark.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(1);
        await expect(page.getByTestId("activity-mcp-logo-reader--local").locator("img").first()).toHaveAttribute("src", inline);
        expect(await page.evaluate(() => Number(sessionStorage.getItem("catalogReads")))).toBe(reads);
        if (server) expect(hits).toEqual([undefined]);
        if (reads === 1) {
          await page.evaluate(() => sessionStorage.setItem("restore", "1"));
          await page.reload();
        }
      }
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }
  });
});
