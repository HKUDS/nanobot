import { expect, test } from "@playwright/test";
import { canonicalThreadPayload } from "../src/tests/thread-test-payload";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8bQAAAAASUVORK5CYII=",
  "base64",
);

const THREAD_HISTORY = canonicalThreadPayload({
  schemaVersion: 3,
  messages: [
    { id: "u1", role: "user", content: "Check custom background", createdAt: 1_700_000_000_000 },
    { id: "a1", role: "assistant", content: "Checking top bar and overview.", createdAt: 1_700_000_001_000 },
  ],
});

test("custom background clears the top bar, reveals overview, and frosts the overview header on scroll", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript(() => {
    localStorage.setItem("nanobot.locale", "en");
    localStorage.setItem("nanobot-webui.active-dialogues-panel", JSON.stringify({ pinned: true }));
  });
  const sessions = Array.from({ length: 24 }, (_, index) => ({
    key: `websocket:topic-${index}`,
    title: `Background surface topic ${index + 1}`,
    created_at: "2025-01-02T10:00:00Z",
    updated_at: `2025-01-02T10:${String(24 - index).padStart(2, "0")}:00Z`,
    preview: `Preview ${index + 1}`,
  }));

  let hasCustomBackground = true;
  await page.route("**/webui/bootstrap*", (route) => route.fulfill({
    json: {
      token: "fixture",
      api_token: "fixture",
      ws_path: "/custom-background-events",
      expires_in: 300,
      terminal: { webui: { capabilities: ["webui.core.v1"] } },
    },
  }));
  await page.routeWebSocket("**/custom-background-events*", () => {});
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/settings/background") {
      return hasCustomBackground
        ? route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG })
        : route.fulfill({ status: 404, body: "" });
    }
    if (url.pathname === "/api/settings/background-style") {
      return route.fulfill({ json: { blur: 5, veil: 88 } });
    }
    if (url.pathname === "/api/sessions") {
      return route.fulfill({
        json: url.searchParams.has("view")
          ? { keys: sessions.map((session) => session.key) }
          : { sessions: url.searchParams.get("archived") === "true" ? [] : sessions },
      });
    }
    if (url.pathname === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
    if (url.pathname.endsWith("/webui-thread")) return route.fulfill({ json: THREAD_HISTORY });
    return route.fulfill({ status: 404, json: {} });
  });

  await page.goto("/#/overview");
  const overview = page.getByTestId("mission-control-view");
  const topBar = page.getByTestId("workspace-top-bar");
  const missionHeader = overview.locator("[data-mission-header]");

  await expect(overview).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-custom-background", "");

  await expect(topBar).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(topBar).toHaveCSS("background-image", "none");
  await expect(overview).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(missionHeader).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  expect(await overview.evaluate((element) => getComputedStyle(element).maskImage)).not.toBe("none");

  await overview.evaluate((element) => element.scrollTo(0, 120));
  await expect(missionHeader).toHaveAttribute("data-scrolled", "true");
  expect(await missionHeader.evaluate((element) => getComputedStyle(element).backgroundColor)).toMatch(/^rgba\(/);
  expect(await missionHeader.evaluate((element) => getComputedStyle(element).backdropFilter)).toContain("blur(");

  // Switch to chat and verify the desktop message viewport gets a top edge mask fade and the pinned panel is frosted.
  await page.getByRole("button", { name: /^Background surface topic 1\b/ }).click();
  const threadViewport = page.locator(".thread-message-viewport");
  await expect(threadViewport).toBeVisible();
  await expect(topBar).toHaveCSS("background-image", "none");
  expect(await threadViewport.evaluate((element) => getComputedStyle(element).getPropertyValue("--thread-top-fade-height").trim())).toBe("18px");

  const activePanel = page.locator(".floating-panel-surface");
  await expect(activePanel).toBeVisible();
  expect(await activePanel.evaluate((element) => getComputedStyle(element).backgroundColor)).toMatch(/^rgba\(/);
  expect(await activePanel.evaluate((element) => getComputedStyle(element).backdropFilter)).toContain("blur(");

  // Settings view also keeps the top bar transparent and masks the scrollport edge.
  await page.getByRole("button", { name: "Settings" }).click();
  const settingsScrollport = page.locator("[data-settings-scrollport]");
  await expect(settingsScrollport).toBeVisible();
  await expect(topBar).toHaveCSS("background-image", "none");
  expect(await settingsScrollport.evaluate((element) => getComputedStyle(element).maskImage)).not.toBe("none");

  // Without a custom background, standard opaque surfaces and top-bar gradient remain intact.
  hasCustomBackground = false;
  await page.evaluate(() => { delete document.documentElement.dataset.customBackground; });
  await expect(topBar).not.toHaveCSS("background-image", "none");
  await page.getByTestId("topbar-overview-button").click();
  await expect(overview).toBeVisible();
  expect(await overview.evaluate((element) => getComputedStyle(element).backgroundColor)).toMatch(/^rgb\(/);
});

test("capability forms share the dialog glass without flattening the settings page", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=skeleton-additions&section=capabilities&lang=en");
  const feature = page.getByRole("region", { name: "Image generation" });
  const card = feature.locator(".settings-group");
  await expect(card).toHaveCSS("background-color", /^rgb\(/);
  await feature.getByRole("button", { name: "Configure" }).click();
  const dialog = page.getByRole("dialog", { name: "Image generation" });
  const form = dialog.locator(".settings-group").first();
  await expect(form).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(dialog).toHaveCSS("backdrop-filter", /blur\(/);

  await page.evaluate(() => {
    document.documentElement.classList.add("dark");
    document.documentElement.dataset.customBackground = "";
  });
  await expect(form).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(form).toHaveCSS("backdrop-filter", "none");
  await page.emulateMedia({ contrast: "more" });
  await expect(dialog).toHaveCSS("background-color", /^rgb\(/);
  await expect(dialog).toHaveCSS("backdrop-filter", "none");
  await page.keyboard.press("Escape");
  await expect(card).toHaveCSS("background-color", /^rgba\(/);
});

for (const width of [1280, 390]) {
  test(`image aspect ratio menu stays aligned in the settings dialog at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/browser/fixture.html?case=skeleton-additions&section=capabilities&lang=en");
    await page.getByRole("region", { name: "Image generation" }).getByRole("button", { name: "Configure" }).click();
    const dialog = page.getByRole("dialog", { name: "Image generation" });
    const trigger = dialog.getByRole("combobox", { name: "1:1", exact: true });
    await trigger.click();
    await page.getByRole("option", { name: "2:3", exact: true }).click();
    const updated = dialog.getByRole("combobox", { name: "2:3", exact: true });
    await expect(updated).toBeFocused();
    const box = (await updated.boundingBox())!;
    await updated.click();
    const selected = page.getByRole("option", { name: "2:3", exact: true });
    expect(await selected.evaluate((option, { x, y, width, height }) =>
      option.contains(document.elementFromPoint(x + width / 2, y + height / 2)), box)).toBe(true);
    await page.getByRole("option", { name: "1:1", exact: true }).click();
    await expect(trigger).toBeFocused();
  });
}
