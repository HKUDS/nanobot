import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block" });

test("Other ways opens with every pairing option reachable before the pointer moves", async ({ page }) => {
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
  // Open from the settled dialog, once its entrance transform no longer positions the menu.
  await dialog.evaluate(async el => { await Promise.all(el.getAnimations().map(animation => animation.finished)); });
  await dialog.getByRole("button", { name: "Other ways" }).click();
  const options = page.getByRole("menuitem");
  await expect(options).toHaveCount(3);
  // A clipped item still has a box; hit-test before Playwright can scroll it into view.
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
});
