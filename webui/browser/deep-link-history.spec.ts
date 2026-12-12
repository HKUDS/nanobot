import { expect, test, type Page } from "@playwright/test";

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
  const historyResponse = page.waitForResponse(response =>
    decodeURIComponent(new URL(response.url()).pathname) === `/api/sessions/${key}/webui-thread`);
  await page.goto(`/#/chat/${encodeURIComponent(key)}`);
  const region = page.getByTestId("thread-message-region");
  const composer = page.getByTestId("active-pane-composer").getByRole("textbox");
  let readingRow: { id: string; y: number };
  try {
    // Cold lazy-module loading must not consume the history-render assertion budget.
    await historyResponse;
    await expect(region.getByText("Saved prompt 39", { exact: true })).toBeVisible();
    expect(catalogRequested).toBe(true);
    expect(historyAuth).toEqual(["Bearer test-api"]);
    await expect(composer).toBeHidden();
    await expect(page.locator("[data-session-info-trigger]")).toBeHidden();
    await region.hover();
    const start = await region.evaluate(el => el.scrollTop);
    await page.mouse.wheel(0, -400);
    await expect.poll(() => region.evaluate(el => el.scrollTop)).toBeLessThan(start - 300);
    readingRow = await region.evaluate(el => {
      const top = el.getBoundingClientRect().top;
      const row = Array.from(el.querySelectorAll<HTMLElement>("[data-user-prompt-id]"))
        .find(node => node.getBoundingClientRect().top >= top)!;
      return { id: row.dataset.userPromptId!, y: row.getBoundingClientRect().top };
    });
  } finally {
    releaseCatalog();
  }
  await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByText(title)).toBeVisible();
  await expect(composer).toBeEditable();
  await expect(region.getByText("Saved prompt 39", { exact: true })).toBeAttached();
  // The arriving breadcrumb can change top clearance, but not the text being read.
  const row = region.locator(`[data-user-prompt-id="${readingRow.id}"]`);
  await expect.poll(() => row.evaluate(el => el.getBoundingClientRect().top)).toBeCloseTo(readingRow.y, 0);
  expect(historyAuth).toEqual(["Bearer test-api"]);
});

async function selectColdResult(page: Page) {
  const sibling = "websocket:other";
  let release!: () => void;
  const latestPage = new Promise<void>(resolve => { release = resolve; });
  const key = "websocket:archive";
  const generation = "saved";
  const selection = { chatId: "archive", messageId: "answer13", generation, cursor: "hit-page", preview: "Old needle answer" };
  const reads: (string | null)[] = [];
  const events = Array.from({ length: 24 }, (_, i) => [
    { event: "user_message", chat_id: "archive", turn_id: `t${i}`, projection_id: `u${i}`, starts_turn: true, text: `Question ${i}` },
    { event: "message", chat_id: "archive", turn_id: `t${i}`, projection_id: `answer${i}`, text: i === 13 ? selection.preview : `Answer ${i}` },
  ]).flat();
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
    token: "test", api_token: "test-api", ws_path: "/search-events", expires_in: 300,
    terminal: { webui: { capabilities: ["webui.core.v1"] } },
  } }));
  await page.routeWebSocket("**/search-events*", () => {});
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url());
    const path = decodeURIComponent(url.pathname);
    if (path === "/api/sessions") return route.fulfill({ json: url.searchParams.has("view")
      ? { keys: [key, sibling] } : { sessions: [{ key, title: "Earlier conversation" }, { key: sibling, title: "Other" }] } });
    if (path === "/api/webui/sidebar-state") return route.fulfill({ json: { workbench: { version: 1, tabs: {
      split: { explicit: true, paneKeys: [sibling, key], layout: "columns" },
    } } } });
    if (path === `/api/sessions/${sibling}/webui-thread`) return route.fulfill({ json: { schemaVersion: 3, projection: "events",
      events: [{ ...events[0], chat_id: "other", text: "Other pane prompt" }],
    } });
    if (path === "/api/session-search") return route.fulfill({ json: { matches: [selection] } });
    if (path === `/api/sessions/${key}/webui-thread`) {
      const cursor = url.searchParams.get("after");
      reads.push(cursor);
      if (cursor === null) await latestPage;
      return route.fulfill({ json: { schemaVersion: 3, projection: "events", page: { history_generation: generation },
        events: cursor === selection.cursor ? events : [{ ...events[0], projection_id: "latest", text: "Current tail" }],
      } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto("/#/chat");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("needle");
  await dialog.getByRole("button", { name: /Earlier conversation/ }).click();
  await expect(page).toHaveURL(/#\/chat\/websocket%3Aarchive$/);
  await expect.poll(() => reads).toEqual([null]);
  const pane = page.getByTestId(`workbench-pane-${key}`);
  return { pane, region: pane.getByTestId("thread-message-region"), release, reads, selection };
}

test("selecting a cold conversation result lands on its answer, not its latest page", async ({ page }) => {
  const { pane, region, release, reads, selection } = await selectColdResult(page);
  release();
  await expect(pane).toHaveAttribute("data-active", "true");
  const row = region.locator('[data-search-hit-id="answer13"]');
  await expect(row).toContainText(selection.preview);
  await expect(row).toBeInViewport({ ratio: 1 });
  await expect(region.getByText("Current tail")).toHaveCount(0);
  await expect(page.getByTestId("active-pane-composer").getByRole("textbox")).not.toBeFocused();
  expect(reads).toEqual([null, selection.cursor]);
});

test("switching panes while the selected conversation hydrates supersedes the hit", async ({ page }) => {
  const { pane, region, release, reads } = await selectColdResult(page);
  try {
    await page.getByText("Other pane prompt", { exact: true }).click();
    await expect(pane).toHaveAttribute("data-active", "false");
  } finally { release(); }
  await expect(region.getByText("Current tail", { exact: true })).toBeInViewport();
  await expect(page).toHaveURL(/#\/chat\/websocket%3Aother$/);
  expect(reads).toEqual([null]);
});
