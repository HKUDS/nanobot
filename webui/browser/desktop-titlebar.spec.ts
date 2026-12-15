import { devices, expect, test } from "@playwright/test";

// The same WebUI and gateway can open in either a decorated window or a full-size WebView.
for (const { layout, left, right, rightHeight = 0 } of [
  { layout: "", left: 16, right: 16 },
  { layout: "overlay-left", left: 76, right: 16 },
  { layout: "overlay", left: 96, right: 82 },
  { layout: "overlay", left: 16, right: 16, rightHeight: 22 },
]) {
  test.describe(rightHeight ? "toolbar below window controls" : layout || "window controls outside the page", () => {
    test.use({
      viewport: { width: 800, height: 600 },
      userAgent: devices["Desktop Safari"].userAgent + (layout ? ` nanobot-window/${layout}` : ""),
    });

    test("keeps toolbar actions clickable and reserves the native controls' space through resize", async ({ page }) => {
      if (layout) {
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

      await page.goto("/#/new", { waitUntil: "domcontentloaded" });
      try {
        if (layout === "overlay") {
          await page.addStyleTag({ content: rightHeight
            ? `:root { --window-controls-right-height: ${rightHeight}px; }`
            : `:root { --window-controls-left: ${left}px; --window-controls-right: ${right}px; }` });
        }
        const startup = page.locator(".startup-topbar");
        await expect(startup).toHaveCSS("padding-left", `${left}px`);
        await expect(startup).toHaveCSS("padding-right", `${right}px`);
        await expect(startup).toHaveCSS("height", `${48 + rightHeight}px`);
        const actions = await startup.locator(".startup-utilities").boundingBox();
        expect(actions!.y + actions!.height / 2).toBe(20 + rightHeight);
      } finally {
        resume();
      }
      const leftCapsule = page.getByTestId("topbar-left-capsule");
      const rightCapsule = page.getByTestId("topbar-right-capsule");
      const cat = page.getByTestId("topbar-overview-button");
      await expect(cat).toBeVisible();
      const topbar = page.getByTestId("workspace-top-bar");
      await expect(topbar).toHaveCSS("height", `${48 + rightHeight}px`);
      for (const width of [800, 1280, 800]) {
        await page.setViewportSize({ width, height: 600 });
        await expect.poll(() => leftCapsule.boundingBox()).toMatchObject({ x: left, y: 6 });
        await expect.poll(async () => {
          const box = await rightCapsule.boundingBox();
          return box && { right: Math.round(width - box.x - box.width), y: box.y };
        }).toEqual({ right, y: 6 + rightHeight });
      }
      if (layout) {
        await topbar.click({ position: { x: 400, y: 2 } });
        await expect(page.locator("html")).toHaveAttribute("data-drags", "1");
      }
      await cat.click();
      await expect(page.getByTestId("mission-control-view")).toBeVisible();
      await page.getByTestId("topbar-search-button").click();
      await expect(page.getByRole("dialog").getByRole("textbox")).toBeVisible();
      if (layout) await expect(page.locator("html")).toHaveAttribute("data-drags", "1");
    });
  });
}
