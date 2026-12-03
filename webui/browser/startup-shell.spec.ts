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
    await page.goto("/#/new", { waitUntil: "domcontentloaded" });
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

for (const width of [412, 1440]) {
  test.describe(`${width}px document startup skeleton`, () => {
    test.use({ viewport: { width, height: 922 }, reducedMotion: "reduce" });
    for (const [route, surface] of routes) {
      test(`${route || "/"} paints before the application and stylesheet download`, async ({ page }) => {
        await page.addInitScript(() => {
          localStorage.setItem("nanobot.locale", "en");
          // An upgrading browser can still have a wide sidebar preference.
          localStorage.setItem("nanobot-webui.sidebar.width", "480");
        });
        await page.route(/\/(?:src\/main\.tsx|assets\/index-[^/]+\.(?:js|css))$/, r => r.abort());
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
      });
    }

    test("opening the overview retains the topbar and list column geometry", async ({ page }) => {
      let resume!: () => void;
      const gate = new Promise<void>(resolve => { resume = resolve; });
      await page.route("**/webui/bootstrap*", async r => {
        await gate;
        await r.fulfill({ json: { token: "fixture", api_token: "fixture", ws_path: "/skeleton-events" } });
      });
      await page.routeWebSocket("**/skeleton-events*", () => {});
      await page.route("**/api/**", r => {
        const { pathname, searchParams } = new URL(r.request().url());
        if (pathname === "/api/sessions") return r.fulfill({ json: searchParams.has("view") ? { keys: [] } : { sessions: [] } });
        if (pathname === "/api/webui/sidebar-state") return r.fulfill({ json: {} });
        return r.fulfill({ status: 404, json: {} });
      });
      const bootstrap = page.waitForRequest("**/webui/bootstrap*");
      await page.goto("/#/overview");
      await bootstrap;
      await expect(page.locator(".startup-topbar")).toBeVisible();
      const bar = await page.locator(".startup-topbar").boundingBox();
      const rail = await page.locator(".startup-overview-tabs").boundingBox();
      resume();
      await expect(page.getByTestId("mission-control-view")).toBeVisible();
      expect(await page.getByTestId("workspace-top-bar").boundingBox()).toEqual(bar);
      const header = await page.getByTestId("mission-control-view").locator("header").first().boundingBox();
      expect(header).toMatchObject({ x: rail!.x, width: rail!.width, y: rail!.y });
    });

    test("restores the restart destination and theme before React", async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem("nanobot-webui.restartRoute", "#/settings?section=skills");
        localStorage.setItem("nanobot-webui.restartStartedAt", String(Date.now()));
        localStorage.setItem("nanobot-webui.theme", "dark");
        localStorage.setItem("nanobot.locale", "zh-CN");
      });
      await page.route("**/src/main.tsx", r => r.abort());
      await page.goto("/#/new");
      const shell = page.locator(".startup-shell");
      await expect(shell).toHaveAttribute("data-startup-surface", "skills");
      await expect(shell.locator(".startup-search")).toBeVisible();
      await expect(shell.getByRole("status")).toHaveText("正在加载 nanobot");
      await expect(page.locator("html")).toHaveClass(/dark/);
    });
  });
}
