import { expect, test, type WebSocketRoute } from "@playwright/test";

test.use({ serviceWorkers: "block" });

test("pairing appears on real client events across widths and remote pair menu keeps every option reachable", async ({ context }) => {
  for (const width of [1440, 390]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.clock.install();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      const sockets: WebSocketRoute[] = [];
      let reads = 0;
      let requests: Record<string, unknown>[] = [];
      await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
        token: "fixture-token", api_token: "fixture-api-token", ws_path: "/pairing-events-fixture", expires_in: 300,
        terminal: { webui: { capabilities: ["webui.core.v1"] } },
      } }));
      await page.route("**/api/**", route => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/api/settings/pairing") {
          expect(route.request().headers().authorization).toBe("Bearer fixture-api-token");
          reads += 1;
          return route.fulfill({ json: { requests } });
        }
        if (path === "/api/sessions") return route.fulfill({ json: { sessions: [] } });
        if (path === "/api/skills") return route.fulfill({ json: { skills: [] } });
        if (path === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
        if (path === "/api/remote-instances") return route.fulfill({ status: 403, json: {} });
        return route.fulfill({ status: 404, json: {} });
      });
      await page.routeWebSocket("**/pairing-events-fixture*", ws => {
        expect(new URL(ws.url()).searchParams.get("token")).toBe("fixture-token");
        sockets.push(ws);
      });
      await page.goto("/");
      const composer = page.getByRole("textbox", { name: "Message input" });
      await expect(composer).toBeVisible();
      await expect.poll(() => reads).toBe(1);
      await expect.poll(() => sockets.length).toBe(1);
      sockets[0].send(JSON.stringify({ event: "ready", chat_id: "fixture-chat" }));
      await expect.poll(() => reads).toBe(2);
      await composer.fill("Keep this draft during pairing and reconnect");
      await page.clock.fastForward(1_000);
      expect(reads).toBe(2);
      requests = [{ code: "ABCD-EFGH", channel: "feishu", sender_id: "fixture-user", delivery_status: "sent" }];
      expect(sockets).toHaveLength(1);
      sockets[0].send(JSON.stringify({ event: "pairing_changed" }));
      const popup = page.getByRole("dialog", { name: "Pair account" });
      await expect(popup).toBeVisible();
      await expect(popup.getByText("Enter pairing code")).toBeVisible();
      await expect(popup.getByText("fixture-user")).toBeVisible();
      await expect(popup.getByRole("button", { name: "Deny" })).toBeVisible();
      const popupBox = await popup.boundingBox();
      const topBarBox = await page.locator("header").first().boundingBox();
      expect(popupBox).not.toBeNull();
      expect(topBarBox).not.toBeNull();
      expect(popupBox!.y).toBeGreaterThanOrEqual(topBarBox!.y + topBarBox!.height);
      const code = popup.getByRole("textbox", { name: "Pairing code" });
      await expect(code).toBeEnabled();
      await code.fill("ABCDEF");
      await expect(code).toHaveValue("ABCD-EF");
      const slot = (index: number) => popup.locator(`[data-slot-index="${index}"]`);
      const selected = () => code.evaluate((input: HTMLInputElement) => input.value.slice(input.selectionStart!, input.selectionEnd!));
      await composer.focus();
      const e = (await slot(4).boundingBox())!;
      await page.mouse.click(e.x + e.width * 0.8, e.y + e.height / 2);
      await expect(code).toBeFocused();
      expect(await selected()).toBe("E");
      await page.keyboard.press("Delete");
      await expect(code).toHaveValue("ABCD-F");
      expect(await selected()).toBe("D");
      await expect(slot(3).locator("span")).toHaveClass(/bg-foreground\/10/);
      await page.keyboard.press("Backspace");
      await expect(code).toHaveValue("ABCF");
      expect(await selected()).toBe("C");
      await expect(slot(2).locator("span")).toHaveClass(/bg-foreground\/10/);
      await page.keyboard.press("x");
      await expect(code).toHaveValue("ABXF");
      expect(await selected()).toBe("F");
      await page.keyboard.press("Home");
      await page.keyboard.press("A");
      expect(await selected()).toBe("B");
      await page.keyboard.press("End");
      await page.keyboard.press("Backspace");
      await page.keyboard.type("de");
      await expect(code).toHaveValue("ABXD-E");
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("Shift+ArrowLeft");
      expect(await selected()).toBe("D-E");
      await page.keyboard.press("y");
      await expect(code).toHaveValue("ABXY");
      await expect.poll(() => reads).toBe(3);
      requests = [];
      sockets[0].close({ code: 1012, reason: "pairing fixture reconnect" });
      await page.clock.fastForward(1_000);
      await expect.poll(() => sockets.length).toBe(2);
      sockets[1].send(JSON.stringify({ event: "ready", chat_id: "fixture-chat" }));
      await expect.poll(() => reads).toBe(4);
      await expect(popup).toBeHidden();
      requests = [{ code: "IJKL-MNOP", channel: "feishu", sender_id: "fixture-user", delivery_status: "sent" }];
      await page.clock.runFor(15_000);
      await expect(popup).toBeVisible();
      await expect.poll(() => reads).toBe(5);
      await popup.getByRole("button", { name: "Handle later" }).click();
      await expect(popup).toBeHidden();
      const pairingBadge = page.getByTestId("topbar-pairing-badge");
      await expect(pairingBadge).toBeVisible();
      await expect(pairingBadge).toHaveAccessibleName("Pending pairing (1)");
      await page.clock.fastForward(35_000);
      await expect.poll(() => reads).toBe(6);
      await expect(popup).toBeHidden();
      await expect(pairingBadge).toBeVisible();
      await pairingBadge.click();
      await expect(popup).toBeVisible();
      await expect(pairingBadge).toBeHidden();
      requests = [];
      await page.clock.runFor(5_000);
      await expect(popup).toBeHidden();
      await expect(pairingBadge).toBeHidden();
      await expect.poll(() => reads).toBe(7);
      await expect(composer).toHaveValue("Keep this draft during pairing and reconnect");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }

  // Other ways opens with every pairing option reachable before the pointer moves (merged from remote-pair-menu.spec.ts)
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
        token: "fixture", api_token: "fixture", ws_path: "/pair-events", expires_in: 300,
        terminal: { webui: { capabilities: ["webui.core.v1"] } },
      } }));
      await page.route("**/api/**", route => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/api/remote-instances") return route.fulfill({ json: { available: true, profiles: [] } });
        if (path === "/api/sessions") return route.fulfill({ json: { sessions: [] } });
        return route.fulfill({ status: 404, json: {} });
      });

      await page.routeWebSocket("**/pair-events*", ws => ws.onMessage(raw => {
        const frame = JSON.parse(String(raw));
        if (frame.action === "remote.pair_start") ws.send(JSON.stringify({ event: "webui_response", request_id: frame.request_id, ok: true,
          result: { id: "fixture", command: "nanobot remote pair fixture", expires: Date.now() / 1000 + 600 } }));
      }));
      await page.goto("/#/remote");
      await page.getByRole("button", { name: "Connect to remote nanobot" }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("button", { name: "View command" })).toBeVisible();
      await dialog.evaluate(async el => { await Promise.all(el.getAnimations().map(animation => animation.finished)); });
      await dialog.getByRole("button", { name: "Other ways" }).click();
      const options = page.getByRole("menuitem");
      await expect(options).toHaveCount(3);
      // Clipped items still have boxes, and a Playwright click can scroll them into view.
      await expect.poll(() => options.evaluateAll(items => items.map(item => {
        const rect = item.getBoundingClientRect();
        return item.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }))).toEqual([true, true, true]);
      const bounds = (await dialog.boundingBox())!;
      const scrollTop = await dialog.evaluate(el => el.scrollTop);
      await options.first().hover();
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height + 4, { steps: 8 });
      expect(await dialog.evaluate(el => el.scrollTop)).toBe(scrollTop);
      await page.getByRole("menuitem", { name: "Connection code" }).click();
      await expect(dialog.getByRole("textbox", { name: "Connection code" })).toBeFocused();
    } finally {
      await page.close();
    }
  }
});
