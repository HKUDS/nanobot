import { expect, test, type Locator } from "@playwright/test";

const signalLogo = 'img[src="/brand/channels/signal.svg"]';

async function expectSignalLogo(image: Locator, surface: string) {
  await image.scrollIntoViewIfNeeded();
  await expect(image).toHaveCSS("opacity", "1");
  // Measure painted pixels, not the image box: a logo can have a transparent margin.
  const bounds = await image.evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const imageBox = img.getBoundingClientRect();
    const frame = img.parentElement!.getBoundingClientRect();
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(4 * imageBox.width);
    canvas.height = Math.round(4 * imageBox.height);
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const alpha = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let left = canvas.width, top = canvas.height, right = 0, bottom = 0;
    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        if (alpha[4 * (y * canvas.width + x) + 3] === 0) continue;
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x + 1);
        bottom = Math.max(bottom, y + 1);
      }
    }
    const sx = imageBox.width / canvas.width, sy = imageBox.height / canvas.height;
    return {
      width: (right - left) * sx,
      height: (bottom - top) * sy,
      clearance: {
        top: imageBox.top + top * sy - frame.top,
        right: frame.right - (imageBox.left + right * sx),
        bottom: frame.bottom - (imageBox.top + bottom * sy),
        left: imageBox.left + left * sx - frame.left,
      },
    };
  });
  await test.info().attach(surface, { body: JSON.stringify(bounds), contentType: "application/json" });
  expect(bounds.width, surface).toBeGreaterThanOrEqual(26);
  expect(bounds.height, surface).toBeGreaterThanOrEqual(26);
  for (const [side, clearance] of Object.entries(bounds.clearance)) {
    expect(clearance, `${surface}: ${side} clear space`).toBeGreaterThanOrEqual(bounds.width / 2);
  }
}

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
});

test("Signal has clear space in the channels catalog and setup dialog", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.route("**/api/settings/nanobot-features", route => route.fulfill({ json: {
    enabled_count: 2,
    features: [["signal", "Signal"], ["telegram", "Telegram"]].map(([name, display_name]) => ({
      name, display_name, type: "channel", webui: "webui/index.ts", status: "enabled",
      enabled: true, installed: true, configured: true, ready: true, runtime_status: "running",
      install_supported: false, requires_restart: false,
    })),
  } }));
  await page.goto("/browser/fixture.html?case=tools-catalog&layout&section=channels");
  const row = page.getByRole("button", { name: "View Signal settings" });
  await expectSignalLogo(row.locator(signalLogo), "catalog");
  await expect(page.getByTestId("channel-logo-telegram").locator("img")).toHaveCSS("width", "24px");

  await row.click();
  const dialog = page.getByRole("dialog", { name: "Channels" });
  await expectSignalLogo(dialog.locator(signalLogo), "setup dialog");
});

test("the Signal pairing popup reserves clear space for its logo", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.route("**/webui/bootstrap*", route => route.fulfill({ json: {
    token: "fixture-token", api_token: "fixture-api-token", ws_path: "/signal-pairing-fixture", expires_in: 300,
    terminal: { webui: { capabilities: ["webui.core.v1"] } },
  } }));
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/settings/pairing") return route.fulfill({ json: { requests: [
      { code: "ABCD-EFGH", channel: "signal", sender_id: "fixture-user", delivery_status: "sent" },
    ] } });
    if (path === "/api/sessions") return route.fulfill({ json: { sessions: [] } });
    if (path === "/api/skills") return route.fulfill({ json: { skills: [] } });
    if (path === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.routeWebSocket("**/signal-pairing-fixture*", ws => {
    ws.send(JSON.stringify({ event: "ready", chat_id: "fixture-chat" }));
  });
  await page.goto("/");
  const popup = page.getByRole("dialog", { name: "Pair account" });
  await expect(popup.getByText("Signal: fixture-user")).toBeVisible();
  await expectSignalLogo(popup.locator(signalLogo), "pairing popup");
  await expect(popup.getByRole("textbox", { name: "Pairing code" })).toBeEnabled();
});

test("the automation chat picker does not shrink the Signal logo", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const current = { id: "signal-chat", title: "Signal chat", channel: "signal" };
  const other = { id: "web-chat", title: "Web chat", channel: "websocket" };
  await page.route("**/api/webui/automations", route => route.fulfill({ json: { jobs: [{
    id: "daily", name: "Daily report", enabled: true, chat_binding_revision: "rev-1",
    schedule: { kind: "every", every_ms: 86400000 }, state: {},
    payload: { message: "Summarize the work." }, origin: current,
  }] } }));
  await page.route("**/api/webui/automations/chats?*", route => route.fulfill({ json: {
    revision: "rev-1", current, chats: [current, other],
  } }));
  await page.goto("/browser/fixture.html?case=tools-catalog&layout&section=automations");
  await page.getByRole("button", { name: "Tasks", exact: true }).click();
  await page.getByRole("button", { name: /Daily report/ }).click();
  const picker = page.getByRole("combobox", { name: "Run in chat" });
  await expect(picker).toBeEnabled();
  await expectSignalLogo(picker.locator(signalLogo), "automation chat picker");
  await picker.click();
  await expectSignalLogo(page.getByRole("option", { name: /Signal chat/ }).locator(signalLogo), "automation chat option");
});
