import type { Page } from "@playwright/test";

// Exercise the real overview, optimistic archive, and Undo against a local catalog.
export async function installArchiveCatalog(page: Page, extraTopics = 0) {
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  const sessions = ["Review the outline", "Check the illustrations", "Proofread the captions", "Prepare the handoff", "Choose a cover"].map((title, i) => ({
    key: `websocket:sample-${i}`, title, archived: false,
    updated_at: `2026-01-01T10:0${5 - i}:00Z`, project_locked: true,
    workspace_scope: { project_path: i < 4 ? "/demo/guide" : "/demo/cover", project_name: i < 4 ? "Field guide" : "Cover design" },
  }));
  for (let i = 0; i < extraTopics; i++) {
    sessions.push({ ...sessions[0], key: `websocket:extra-${i}`, title: `Draft ${i}` });
  }
  await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
    token: "fixture", api_token: "fixture", ws_path: "/archive-events", expires_in: 300,
    terminal: { webui: { capabilities: ["webui.core.v1"] } },
  } }));
  await page.routeWebSocket("**/archive-events*", socket => socket.onMessage(data => {
    const message = JSON.parse(String(data));
    if (message.type !== "webui_request") return;
    if (message.action === "sessions.archive") {
      for (const row of sessions) if (message.payload.keys.includes(row.key)) row.archived = message.payload.archived;
    }
    socket.send(JSON.stringify({ event: "webui_response", request_id: message.request_id, ok: true, result: { ok: true } }));
  }));
  await page.route("**/api/**", route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === "/api/sessions") return route.fulfill({ json: searchParams.has("view")
      ? { keys: sessions.map(s => s.key) }
      : { sessions: sessions.filter(s => !searchParams.has("archived") || s.archived === (searchParams.get("archived") === "true")) } });
    if (pathname === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: {} });
  });
}
