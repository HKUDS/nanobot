import { expect, test, type Page } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

const routes = [
  ["", "landing"], ["overview", "overview"], ["new", "chat"], ["chat/websocket%3Aexample", "chat"],
  ["temporary/example", "chat"], ["settings", "settings"], ["settings?section=models", "settings"],
  ["apps", "apps"], ["apps?section=skills", "skills"], ["channels", "channels"],
  ["automations", "automations"], ["remote", "remote"],
] as const;

async function selectColdResult(
  page: Page,
  {
    keyboard = false,
    query = "needle",
    preview = "Old needle answer",
    body = preview,
  }: { keyboard?: boolean; query?: string; preview?: string; body?: string } = {},
) {
  const sibling = "websocket:other";
  let release!: () => void;
  const latestPage = new Promise<void>(resolve => { release = resolve; });
  const key = "websocket:archive";
  const generation = "saved";
  const selection = { chatId: "archive", messageId: "answer13", generation, cursor: "hit-page", preview };
  const reads: (string | null)[] = [];
  const events = Array.from({ length: 24 }, (_, i) => [
    { event: "user_message", chat_id: "archive", turn_id: `t${i}`, projection_id: `u${i}`, starts_turn: true, text: `Question ${i}` },
    { event: "message", chat_id: "archive", turn_id: `t${i}`, projection_id: `answer${i}`, text: i === 13 ? body : `Answer ${i}` },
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
  await dialog.getByRole("textbox").fill(query);
  const result = dialog.getByRole("button", { name: /Earlier conversation/ });
  await expect(result).toBeVisible();
  await expect(result).toBeEnabled();
  await expect(dialog.getByTestId("session-search-scroll")).toHaveAttribute("aria-busy", "false");
  if (keyboard) await result.press("Enter");
  else await result.click();
  await expect(page).toHaveURL(/#\/chat\/websocket%3Aarchive$/);
  await expect.poll(() => reads).toEqual([null]);
  const pane = page.getByTestId(`workbench-pane-${key}`);
  return { pane, region: pane.getByTestId("thread-message-region"), release, reads, selection };
}

test("chat boot, overview geometry handoff, and deep-link/cold search hydration work cleanly", async ({ context }) => {
  test.setTimeout(120_000);

  // Chat is usable before loading the overview
  {
    const page = await context.newPage();
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    try {
      await installArchiveCatalog(page);
      let requested = false;
      await page.route(/\/MissionControlView(?:\.tsx|-[^/]+\.js)(?:\?|$)/, async route => {
        requested = true;
        await gate;
        await route.continue();
      });
      await page.goto("/#/chat/websocket%3Asample-0", { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("thread-composer-dock")).toBeVisible();
      expect(requested).toBe(false);
      await page.getByTestId("topbar-overview-button").click();
      await expect.poll(() => requested).toBe(true);
      await expect(page.locator('[data-workspace-stage] .startup-overview')).toBeVisible();
      await expect(page.getByTestId("workspace-top-bar")).toBeVisible();
      resume();
      await expect(page.getByRole("button", { name: /^Review the outline/ })).toBeVisible();
    } finally {
      resume();
      await page.close();
    }
  }

  // Opening overview retains topbar and list column geometry across widths
  for (const width of [412, 1440]) {
    const page = await context.newPage();
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    try {
      await page.setViewportSize({ width, height: 922 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.route("**/src/main.tsx", async r => {
        await gate;
        await r.continue();
      });
      await page.route("**/webui/bootstrap*", r =>
        r.fulfill({ json: { token: "fixture", api_token: "fixture", ws_path: "/skeleton-events" } }));
      await page.routeWebSocket("**/skeleton-events*", () => {});
      await page.route("**/api/**", r => {
        const { pathname, searchParams } = new URL(r.request().url());
        if (pathname === "/api/sessions") {
          const sample = [{ key: "websocket:sample", title: "Sample topic", archived: false, updated_at: "2026-01-01T10:00:00Z" }];
          return r.fulfill({ json: searchParams.has("view") ? { keys: ["websocket:sample"] } : { sessions: sample } });
        }
        if (pathname === "/api/webui/sidebar-state") return r.fulfill({ json: {} });
        return r.fulfill({ status: 404, json: {} });
      });
      await page.goto("/#/overview", { waitUntil: "commit" });
      await expect(page.locator(".startup-topbar")).toBeVisible();
      await expect(page.locator(".startup-overview-tabs")).toBeVisible();
      const bar = await page.locator(".startup-topbar").boundingBox();
      resume();
      await expect(page.getByTestId("mission-control-view")).toBeVisible();
      expect(await page.getByTestId("workspace-top-bar").boundingBox()).toEqual(bar);
      const composer = (await page.getByTestId("thread-composer-motion").boundingBox())!;
      const panel = (await page.getByTestId("mission-control-glass-panel").boundingBox())!;
      expect(Math.abs(panel.x - composer.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(panel.width - composer.width)).toBeLessThanOrEqual(1);
      if (width < 640) {
        expect(panel.y + panel.height).toBeLessThanOrEqual(composer.y);
      } else {
        expect(panel.y).toBeGreaterThanOrEqual(composer.y + composer.height);
      }
    } finally {
      resume();
      await page.close();
    }
  }

  // Deep-link saved chat renders authenticated history before catalog arrives (merged from deep-link-history.spec.ts)
  {
    const page = await context.newPage();
    let releaseCatalog!: () => void;
    const catalog = new Promise<void>(resolve => { releaseCatalog = resolve; });
    try {
      const key = "websocket:deep-link";
      const title = "Saved conversation";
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
      const readingRow = await region.evaluate(el => {
        const top = el.getBoundingClientRect().top;
        const row = Array.from(el.querySelectorAll<HTMLElement>("[data-user-prompt-id]"))
          .find(node => node.getBoundingClientRect().top >= top)!;
        return { id: row.dataset.userPromptId!, y: row.getBoundingClientRect().top };
      });
      releaseCatalog();
      await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByText(title)).toBeVisible();
      await expect(composer).toBeEditable();
      await expect(region.getByText("Saved prompt 39", { exact: true })).toBeAttached();
      const row = region.locator(`[data-user-prompt-id="${readingRow.id}"]`);
      await expect.poll(() => row.evaluate(el => el.getBoundingClientRect().top)).toBeCloseTo(readingRow.y, 0);
      expect(historyAuth).toEqual(["Bearer test-api"]);
    } finally {
      releaseCatalog();
      await page.close();
    }
  }

  // Cold conversation result lands on its answer; switching panes while hydrating supersedes the hit (merged from deep-link-history.spec.ts)
  {
    const page = await context.newPage();
    try {
      const { pane, region, release, reads, selection } = await selectColdResult(page);
      release();
      await expect(pane).toHaveAttribute("data-active", "true");
      const row = region.locator('[data-search-hit-id="answer13"]');
      await expect(row).toContainText(selection.preview);
      await expect(row).toBeInViewport({ ratio: 1 });
      await expect(region.getByText("Current tail")).toHaveCount(0);
      await expect(page.getByTestId("active-pane-composer").getByRole("textbox")).not.toBeFocused();
      expect(reads).toEqual([null, selection.cursor]);
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1600, height: 900 });
      const { region, release, selection } = await selectColdResult(page, {
        body: "Introduction to this topic.\n\n".repeat(50) + "Old needle answer",
      });
      release();
      const row = region.locator('[data-search-hit-id="answer13"]');
      await expect(row).toContainText(selection.preview);
      const ink = row.locator('[data-ink="search"]');
      await expect(ink).toHaveCSS("animation-delay", "2.5s");
      await expect(ink).toHaveCSS("animation-duration", "0.5s");
      // The Markdown renderer replaces the taller plain-text placeholder during the jump.
      const first = ink.locator("rect").first();
      await expect.poll(() => first.evaluate(line => {
        const viewport = line.closest(".thread-message-viewport")!;
        const top = viewport.getBoundingClientRect().top + parseFloat(getComputedStyle(viewport).scrollPaddingTop);
        return Math.abs(line.getBoundingClientRect().top - top);
      })).toBeLessThan(1);
      await expect(first).toBeInViewport();
      const visual = await row.evaluate((element) => {
        const rowStyle = getComputedStyle(element);
        const content = element.firstElementChild!;
        const line = element.querySelector('[data-ink="search"] rect')!;
        return {
          rowOutline: rowStyle.outlineStyle,
          contentWidth: element.clientWidth - parseFloat(rowStyle.paddingLeft) - parseFloat(rowStyle.paddingRight),
          contentBackground: getComputedStyle(content).backgroundColor,
          lineWidth: line.getBoundingClientRect().width,
          lineRadius: line.getAttribute("rx"),
          marked: element.querySelector('[data-ink="search"]')!.getBoundingClientRect().width,
        };
      });
      expect(visual.rowOutline).toBe("none");
      expect(visual.contentBackground).toBe("rgba(0, 0, 0, 0)");
      expect(visual.lineRadius).toBe("4");
      expect(visual.lineWidth).toBeLessThan(visual.contentWidth / 2);
      expect(visual.marked).toBeLessThanOrEqual(visual.contentWidth + 0.5);
      await expect(ink).toHaveCSS("z-index", "3");
      await expect(ink).toHaveCSS("mix-blend-mode", "multiply");
      await expect(ink).toHaveCSS("fill", /rgba?\(250, 204, 21/);
      await expect(ink).toHaveCount(0, { timeout: 4000 });
      await expect(row.locator(":scope > div")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1600, height: 900 });
      const { region, release } = await selectColdResult(page, {
        query: "secret.example",
        preview: "See [the docs](https://secret.example/ref)",
      });
      release();
      const row = region.locator('[data-search-hit-id="answer13"]');
      await expect(row.getByRole("link", { name: "the docs" })).toBeVisible();
      await expect(row.locator('[data-ink="search"]')).toHaveCount(0);
      await expect(row.getByRole("link", { name: "the docs" })).toBeInViewport();
      const content = row.locator(":scope > div");
      expect(await content.evaluate(element => getComputedStyle(element).animationName)).toBe("none");
      await expect(content).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(content).toHaveCSS("outline-style", "none");
    } finally {
      await page.close();
    }
  }
  for (const dark of [false, true]) {
    const page = await context.newPage();
    try {
      const { pane, region, release, selection } = await selectColdResult(page, { keyboard: true });
      await page.locator("html").evaluate((html, dark) => html.classList.toggle("dark", dark), dark);
      release();
      await expect(pane).toHaveAttribute("data-active", "true");
      const row = region.locator('[data-search-hit-id="answer13"]');
      await expect(row).toContainText(selection.preview);
      await expect(row).toHaveCSS("outline-style", "none");
      const ink = row.locator('[data-ink="search"]');
      await expect(ink).toHaveCSS("z-index", "3");
      await expect(ink).toHaveCSS("mix-blend-mode", dark ? "normal" : "multiply");
      const content = row.locator(":scope > div");
      await expect(content).toBeFocused();
      await expect(content).toHaveCSS("outline-style", "solid");
      await expect(content).toHaveCSS("outline-width", "2px");
      const alpha = await content.evaluate(element => {
        const match = getComputedStyle(element).outlineColor.match(/^rgba\((?:\s*[\d.]+,){3}\s*([\d.]+)\)$/);
        return match ? Number(match[1]) : 1;
      });
      expect(alpha).toBeLessThan(1);
      await page.emulateMedia({ contrast: "more" });
      const colors = await content.evaluate(element => {
        const probe = element.ownerDocument.createElement("span");
        probe.style.color = "Highlight";
        element.ownerDocument.body.append(probe);
        const highlight = getComputedStyle(probe).color;
        probe.remove();
        return { outline: getComputedStyle(element).outlineColor, highlight };
      });
      expect(colors.outline).toBe(colors.highlight);
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      const { region, release, selection } = await selectColdResult(page);
      release();
      const row = region.locator('[data-search-hit-id="answer13"]');
      await expect(row).toContainText(selection.preview);
      const ink = row.locator('[data-ink="search"]');
      await expect(ink).toHaveCSS("animation-name", "none");
      await expect(ink).toHaveCSS("opacity", "1");
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      const { pane, region, release, reads } = await selectColdResult(page);
      try {
        await page.getByText("Other pane prompt", { exact: true }).click();
        await expect(pane).toHaveAttribute("data-active", "false");
      } finally { release(); }
      await expect(region.getByText("Current tail", { exact: true })).toBeInViewport();
      await expect(page).toHaveURL(/#\/chat\/websocket%3Aother$/);
      expect(reads).toEqual([null]);
    } finally {
      await page.close();
    }
  }
});

test.describe("document startup skeleton", () => {
  test.use({ reducedMotion: "reduce" });

  test("all startup routes paint before scripts/styles download and restore restart destination across widths", async ({ context }) => {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        localStorage.setItem("nanobot.locale", "en");
        localStorage.setItem("nanobot-webui.sidebar.width", "480");
      });
      await page.route(/\/(?:src\/main\.tsx|assets\/index-[^/]+\.(?:js|css))$/, r => r.abort());
      for (const width of [412, 1440]) {
        await page.setViewportSize({ width, height: 922 });
        for (const [route, surface] of routes) {
          await page.goto("about:blank");
          await page.goto(`/#/${route}`, { waitUntil: "domcontentloaded" });
          const shell = page.locator(".startup-shell");
          await expect(shell).toHaveAttribute("data-startup-surface", surface);
          await expect(shell).toHaveAttribute("aria-busy", "true");
          const topbar = await shell.locator(".startup-topbar").boundingBox();
          expect(topbar).toMatchObject({ x: 0, y: 0, width, height: 48 });
          expect(await shell.locator(".startup-content").boundingBox()).toMatchObject({ x: 0, y: 36, width });
          if (surface === "chat") {
            await expect(shell).toHaveAttribute("data-existing-chat", String(route !== "new"));
            await expect(shell.locator(".startup-composer")).toBeVisible();
          } else if (surface === "overview") {
            await expect(shell.locator(".startup-overview")).toBeVisible();
          } else if (surface !== "landing") {
            await expect(shell.locator(".startup-content > :visible").first()).toBeVisible();
          }
          expect(await shell.getByRole("button").count()).toBe(0);
          expect(await shell.getByRole("textbox").count()).toBe(0);
          expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
          const status = shell.getByRole("status");
          await expect(status).toHaveText("Loading nanobot");
          expect(await status.evaluate(el => el.getBoundingClientRect().width)).toBe(1);
        }
      }

      // Restores restart destination and theme before React across widths
      await page.addInitScript(() => {
        localStorage.setItem("nanobot-webui.restartRoute", "#/settings?section=skills");
        localStorage.setItem("nanobot-webui.restartStartedAt", String(Date.now()));
        localStorage.setItem("nanobot-webui.theme", "dark");
        localStorage.setItem("nanobot.locale", "zh-CN");
      });
      for (const width of [412, 1440]) {
        await page.setViewportSize({ width, height: 922 });
        await page.goto("about:blank");
        await page.goto("/#/new");
        const shell = page.locator(".startup-shell");
        await expect(shell).toHaveAttribute("data-startup-surface", "skills");
        await expect(shell.locator(".startup-search")).toBeVisible();
        await expect(shell.getByRole("status")).toHaveText("正在加载 nanobot");
        await expect(page.locator("html")).toHaveClass(/dark/);
      }
      await page.evaluate(() => localStorage.clear());
    } finally {
      await page.close();
    }
  });
});

// Merged from locale-startup.spec.ts
test.describe("browser locale startup", () => {
  test.use({ locale: "zh-CN" });

  test("startup follows the browser without saving an automatic preference", async ({ page }) => {
    await page.route("**/webui/bootstrap*", route => route.fulfill({ status: 401 }));
    const expectBrowserLocale = async () => {
      await expect(page.getByRole("button", { name: "连接", exact: true })).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      expect(await page.evaluate(() => localStorage.getItem("nanobot.locale"))).toBeNull();
    };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/src/main.tsx", async route => {
      await pending;
      await route.continue();
    });
    try {
      await page.goto("/", { waitUntil: "commit" });
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      await expect(page.locator("[data-boot-copy]")).toHaveText("正在加载 nanobot");
      release();
      await page.waitForLoadState("domcontentloaded");
      await expectBrowserLocale();
      await page.reload();
      await expectBrowserLocale();
    } finally {
      release();
    }
  });
});
