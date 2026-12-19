import { expect, test } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

test("chat is usable before loading the overview", async ({ page }) => {
  await installArchiveCatalog(page);
  let requested = false;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  await page.route(/\/MissionControlView(?:\.tsx|-[^/]+\.js)(?:\?|$)/, async route => {
    requested = true;
    await gate;
    await route.continue();
  });
  try {
    await page.goto("/#/chat/websocket%3Asample-0", { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("thread-composer-dock")).toBeVisible();
    expect(requested).toBe(false);
    await page.getByTestId("topbar-overview-button").click();
    await expect.poll(() => requested).toBe(true);
    await expect(page.locator('[data-workspace-stage] .startup-overview')).toBeVisible();
    await expect(page.getByTestId("workspace-top-bar")).toBeVisible();
  } finally {
    resume();
  }
  await expect(page.getByRole("button", { name: /^Review the outline/ })).toBeVisible();
});

const routes = [
  ["", "landing"], ["overview", "overview"], ["new", "chat"], ["chat/websocket%3Aexample", "chat"],
  ["temporary/example", "chat"], ["settings", "settings"], ["settings?section=models", "settings"],
  ["apps", "apps"], ["apps?section=skills", "skills"], ["channels", "channels"],
  ["automations", "automations"], ["remote", "remote"],
] as const;

test.describe("document startup skeleton", () => {
  test.use({ reducedMotion: "reduce" });

  test("all startup routes paint before the application and stylesheet download across widths", async ({ context }) => {
    await context.addInitScript(() => {
      localStorage.setItem("nanobot.locale", "en");
      // An upgrading browser can still have a wide sidebar preference.
      localStorage.setItem("nanobot-webui.sidebar.width", "480");
    });
    await context.route(/\/(?:src\/main\.tsx|assets\/index-[^/]+\.(?:js|css))$/, r => r.abort());
    for (const width of [412, 1440]) {
      for (const [route, surface] of routes) {
        const page = await context.newPage();
        try {
          await page.setViewportSize({ width, height: 922 });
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
        } finally {
          await page.close();
        }
      }
    }
  });

  test("opening the overview retains the topbar and list column geometry across widths", async ({ context }) => {
    for (const width of [412, 1440]) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 922 });
        let resume!: () => void;
        const gate = new Promise<void>(resolve => { resume = resolve; });
        // Bootstrap is prefetched before createRoot. Hold the entry script itself so
        // React cannot replace the document skeleton while its boxes are measured.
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
        await page.close();
      }
    }
  });

  test("restores the restart destination and theme before React across widths", async ({ context }) => {
    await context.addInitScript(() => {
      localStorage.setItem("nanobot-webui.restartRoute", "#/settings?section=skills");
      localStorage.setItem("nanobot-webui.restartStartedAt", String(Date.now()));
      localStorage.setItem("nanobot-webui.theme", "dark");
      localStorage.setItem("nanobot.locale", "zh-CN");
    });
    await context.route("**/src/main.tsx", r => r.abort());
    for (const width of [412, 1440]) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 922 });
        await page.goto("/#/new");
        const shell = page.locator(".startup-shell");
        await expect(shell).toHaveAttribute("data-startup-surface", "skills");
        await expect(shell.locator(".startup-search")).toBeVisible();
        await expect(shell.getByRole("status")).toHaveText("正在加载 nanobot");
        await expect(page.locator("html")).toHaveClass(/dark/);
      } finally {
        await page.close();
      }
    }
  });
});
