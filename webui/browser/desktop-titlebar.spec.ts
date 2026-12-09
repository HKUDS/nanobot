import { devices, expect, test } from "@playwright/test";

// The same WebUI and gateway can open in either a decorated window or a full-size WebView.
for (const overlay of [false, true]) {
  test.describe(overlay ? "left window controls over the page" : "window controls outside the page", () => {
    test.use({
      viewport: { width: 800, height: 600 },
      userAgent: devices["Desktop Safari"].userAgent + (overlay ? " nanobot-window/overlay-left" : ""),
    });

    test("keeps toolbar actions clickable and reserves the native controls' space through resize", async ({ page }) => {
      if (overlay) {
        await page.addInitScript(() => {
          const postMessage = () => {
            const root = document.documentElement;
            root.dataset.drags = String(Number(root.dataset.drags ?? 0) + 1);
          };
          window.webkit = { messageHandlers: { nanobotTitlebarDrag: { postMessage } } };
        });
      }
      let resume!: () => void;
      const gate = new Promise<void>(resolve => { resume = resolve; });
      await page.route("**/webui/bootstrap*", async route => {
        await gate;
        await route.fulfill({ json: { token: "fixture", api_token: "fixture", ws_path: "/window-events" } });
      });
      await page.routeWebSocket("**/window-events*", () => {});
      await page.route("**/api/**", route => {
        const { pathname, searchParams } = new URL(route.request().url());
        if (pathname === "/api/sessions") return route.fulfill({ json: searchParams.has("view")
          ? { keys: ["websocket:demo"] }
          : { sessions: searchParams.get("archived") === "true" ? [] : [{ key: "websocket:demo", title: "Demo topic", preview: "Demo topic" }] } });
        if (pathname === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
        return route.fulfill({ status: 404, json: {} });
      });

      const left = overlay ? 76 : 16;
      await page.goto("/#/new", { waitUntil: "domcontentloaded" });
      try {
        await expect(page.locator(".startup-topbar")).toHaveCSS("padding-left", `${left}px`);
      } finally {
        resume();
      }
      const leftCapsule = page.getByTestId("topbar-left-capsule");
      const cat = page.getByTestId("topbar-overview-button");
      await expect(cat).toBeVisible();
      for (const width of [800, 1280, 800]) {
        await page.setViewportSize({ width, height: 600 });
        await expect.poll(async () => (await leftCapsule.boundingBox())?.x).toBe(left);
      }
      if (overlay) {
        const topbar = page.getByTestId("workspace-top-bar");
        await topbar.click({ position: { x: 400, y: 2 } });
        await expect(page.locator("html")).toHaveAttribute("data-drags", "1");
      }
      await cat.click();
      await expect(page.getByTestId("mission-control-view")).toBeVisible();
      await page.getByTestId("topbar-search-button").click();
      await expect(page.getByRole("dialog").getByRole("textbox")).toBeVisible();
      if (overlay) await expect(page.locator("html")).toHaveAttribute("data-drags", "1");
    });
  });
}
