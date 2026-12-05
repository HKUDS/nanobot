import { expect, test } from "@playwright/test";

test("a saved chat renders authenticated history before its catalog row arrives", async ({ page }) => {
  const key = "websocket:deep-link";
  const title = "Saved conversation";
  let releaseCatalog!: () => void;
  const catalog = new Promise<void>(resolve => { releaseCatalog = resolve; });
  let catalogRequested = false;
  const historyAuth: (string | null)[] = [];
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
    token: "test", api_token: "test-api", ws_path: "/deep-link-events", expires_in: 300,
    terminal: { webui: { capabilities: ["webui.core.v1"] } },
  } }));
  await page.routeWebSocket("**/deep-link-events*", () => {});
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/sessions") {
      if (url.searchParams.has("view")) return route.fulfill({ json: { keys: [key] } });
      catalogRequested = true;
      await catalog;
      return route.fulfill({ json: { sessions: [{ key, title }] } });
    }
    if (url.pathname === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
    if (decodeURIComponent(url.pathname) === `/api/sessions/${key}/webui-thread`) {
      historyAuth.push(await route.request().headerValue("authorization"));
      return route.fulfill({ json: { schemaVersion: 3, projection: "events",
        events: Array.from({ length: 40 }, (_, i) => ({ event: "user_message", chat_id: "deep-link",
          projection_id: `p${i}`, turn_id: `t${i}`, starts_turn: true, text: `Saved prompt ${i}` })),
      } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto(`/#/chat/${encodeURIComponent(key)}`);
  const region = page.getByTestId("thread-message-region");
  const composer = page.getByTestId("active-pane-composer").getByRole("textbox");
  let readingPosition: number;
  try {
    await expect(region.getByText("Saved prompt 39", { exact: true })).toBeVisible();
    expect(catalogRequested).toBe(true);
    expect(historyAuth).toEqual(["Bearer test-api"]);
    await expect(composer).toBeHidden();
    await expect(page.locator("[data-session-info-trigger]")).toBeHidden();
    await region.hover();
    await page.mouse.wheel(0, -400);
    await expect.poll(() => region.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeGreaterThan(300);
    readingPosition = await region.evaluate(el => el.scrollTop);
  } finally {
    releaseCatalog();
  }
  await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByText(title)).toBeVisible();
  await expect(composer).toBeEditable();
  await expect(region.getByText("Saved prompt 39", { exact: true })).toBeAttached();
  expect(await region.evaluate(el => el.scrollTop)).toBe(readingPosition);
  expect(historyAuth).toEqual(["Bearer test-api"]);
});
