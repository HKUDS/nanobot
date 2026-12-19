import { expect, test, type Page } from "@playwright/test";
import { canonicalThreadPayload } from "../src/tests/thread-test-payload";

// This visual fixture supplies its own API; the installed service worker must not bypass it.
test.use({ serviceWorkers: "block" });

const TEST_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGNUKF7GwMAAAAWlATsS0nsIAAAAAElFTkSuQmCC",
  "base64",
);

const THREAD_HISTORY = canonicalThreadPayload({
  schemaVersion: 3,
  messages: [
    { id: "u1", role: "user", content: "Check custom background", createdAt: 1_700_000_000_000 },
    { id: "a1", role: "assistant", content: "Checking top bar and overview.", createdAt: 1_700_000_001_000 },
  ],
});

async function installWallpaper(page: Page, colorScheme: "light" | "dark") {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ colorScheme });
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
      return route.fulfill({ status: 200, contentType: "image/png", body: TEST_PNG });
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
}

test("custom background clears the top bar, reveals overview, and renders translucent embedded overview glass", async ({ page }) => {
  await installWallpaper(page, "light");
  await page.goto("/#/overview");
  const overview = page.getByTestId("mission-control-view");
  const glassPanel = page.getByTestId("mission-control-glass-panel");
  const topBar = page.getByTestId("workspace-top-bar");
  const missionHeader = glassPanel.locator("header").first();

  await expect(overview).toBeVisible();
  await expect(glassPanel).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-custom-background", "");

  await expect(topBar).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(topBar).toHaveCSS("background-image", "none");
  await expect(overview).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(missionHeader).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  expect(await glassPanel.evaluate((element) => getComputedStyle(element).backgroundColor)).toMatch(/^rgba\(/);
  expect(await glassPanel.evaluate((element) => getComputedStyle(element).backdropFilter)).toContain("blur(");

  // Switch to chat and verify the desktop message viewport gets a top edge mask fade and the pinned panel is frosted.
  await page.getByRole("button", { name: /^Background surface topic 1\b/ }).click();
  const threadViewport = page.locator(".thread-message-viewport");
  await expect(threadViewport).toBeVisible();
  await expect(threadViewport.getByText("Checking top bar and overview.")).toBeVisible();
  await expect(topBar).toHaveCSS("background-image", "none");
  const viewportBox = (await threadViewport.boundingBox())!;
  await page.mouse.move(viewportBox.x + viewportBox.width / 2, viewportBox.y + viewportBox.height / 2);
  await page.mouse.wheel(0, -240);
  await expect(page.locator('.thread-history-status[data-state="exhausted"]')).toBeVisible();
  await expect(page.locator('.thread-history-status[data-state="exhausted"]')).toHaveCSS("background-image", "none");
  expect(await threadViewport.evaluate((element) => getComputedStyle(element).getPropertyValue("--thread-top-fade-height").trim())).toBe("18px");

  const activePanel = page.locator(".floating-panel-surface");
  await expect(activePanel).toBeVisible();
  expect(await activePanel.evaluate((element) => getComputedStyle(element).backgroundColor)).toMatch(/^rgba\(/);
  expect(await activePanel.evaluate((element) => getComputedStyle(element).backdropFilter)).toContain("blur(");

  // Settings view also keeps the top bar transparent and masks the scrollport edge.
  const more = page.getByTestId("topbar-global-menu");
  const capsule = page.getByTestId("topbar-right-capsule");
  await expect(capsule).toHaveAttribute("data-lg-refract", "");
  // No sharp (zero-blur) shadows around the refracting capsule.
  const blurs = await capsule.evaluate(element =>
    Array.from(getComputedStyle(element).boxShadow.matchAll(/-?[\d.]+px -?[\d.]+px ([\d.]+)px/g), match => Number(match[1])),
  );
  expect(blurs.length).toBeGreaterThan(0);
  expect(Math.min(...blurs)).toBeGreaterThan(0);
  await more.press("Enter");
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expect(more).toHaveCSS("background-image", "none");
  await expect(more).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.getByRole("menuitem", { name: /^Settings/ }).click();
  const settingsScrollport = page.locator("[data-settings-scrollport]");
  await expect(settingsScrollport).toBeVisible();
  await expect(topBar).toHaveCSS("background-image", "none");
  expect(await settingsScrollport.evaluate((element) => getComputedStyle(element).maskImage)).not.toBe("none");

  // Choosing Default restores opaque surfaces and the top-bar gradient.
  await page.goto("/#/settings?section=appearance");
  await page.getByRole("radio", { name: "Default", exact: true }).check();
  await expect(page.locator("html")).not.toHaveAttribute("data-custom-background");
  await expect(topBar).not.toHaveCSS("background-image", "none");
  await page.getByTestId("topbar-overview-button").click();
  await expect(overview).toBeVisible();
  expect(await page.locator("[data-workspace-stage]").evaluate((element) => getComputedStyle(element).backgroundColor)).toMatch(/^rgb\(/);
});

async function openAppearance(page: Page, colorScheme: "light" | "dark") {
  await installWallpaper(page, colorScheme);
  await page.goto("/#/settings?section=appearance");
  const root = page.locator("html");
  const custom = page.getByRole("button", { name: "Custom", exact: true });
  const dialog = page.getByRole("dialog", { name: "Custom style" });
  const threadViewport = page.locator(".thread-message-viewport");
  const artwork = () => page.locator(".thread-viewport").evaluate(node => {
    const style = getComputedStyle(node, "::before");
    return { image: style.backgroundImage, mask: style.maskImage, filter: style.filter, content: style.content };
  });
  await expect(custom).toHaveAttribute("aria-pressed", "true");
  return { root, custom, dialog, threadViewport, artwork };
}

test("built-in styles follow the theme and preserve the wallpaper across reloads", async ({ page }) => {
  const { root, custom, dialog, threadViewport, artwork } = await openAppearance(page, "light");
  await page.getByRole("radio", { name: "Paper" }).check();
  await expect(root).toHaveAttribute("data-theme-style", "paper");
  await expect(root).not.toHaveAttribute("data-custom-background");
  await page.getByRole("radio", { name: "Sunset" }).check();
  await expect(root).toHaveAttribute("data-theme-style", "sunset");
  await page.reload();
  await expect(page.getByRole("radio", { name: "Sunset" })).toBeChecked();
  await expect(custom).toBeVisible();
  await page.goto("/#/new");
  await expect.poll(artwork).toMatchObject({ image: expect.stringContaining("sunset-light"), mask: "none", filter: "none" });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(artwork).toMatchObject({ image: expect.stringContaining("sunset-dark") });
  await page.goto("/#/chat/websocket%3Atopic-1");
  await expect(threadViewport.getByText("Checking top bar and overview.")).toBeVisible();
  await expect.poll(artwork).toMatchObject({
    mask: expect.stringContaining("linear-gradient(to top"),
    filter: expect.stringContaining("blur("),
  });
  await page.goto("/#/settings?section=appearance");
  await expect(root).toHaveClass(/dark/);
  const reading = page.locator(".appearance-reading-card");
  const card = await root.evaluate(node => getComputedStyle(node).getPropertyValue("--card"));
  await expect(reading).toHaveCSS("--settings-surface", card);
  await custom.click();
  await expect(dialog.getByRole("radio", { name: "Wallpaper" })).toBeChecked();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(root).not.toHaveAttribute("data-theme-style");
  await expect(root).toHaveAttribute("data-custom-background", "");
});

test("Sunset spans settings, management, overview and active chats without a center cutout", async ({ page }) => {
  const { root, threadViewport, artwork } = await openAppearance(page, "dark");
  const shell = page.locator("[data-workspace-shell]");
  const stage = page.locator("[data-workspace-stage]");
  const topBar = page.getByTestId("workspace-top-bar");
  const shellArtwork = () => shell.evaluate((node) => {
    const style = getComputedStyle(node, "::before");
    return {
      content: style.content,
      image: style.backgroundImage,
      mask: style.maskImage,
      opacity: style.opacity,
    };
  });

  await page.getByRole("radio", { name: "Paper" }).check();
  await expect(root).toHaveAttribute("data-theme-style", "paper");
  await expect.poll(shellArtwork).toMatchObject({
    content: '""',
    mask: "none",
    opacity: "0.9",
  });

  await page.getByRole("radio", { name: "Sunset" }).check();
  await expect(root).toHaveAttribute("data-theme-style", "sunset");

  // Settings paints a full-width backdrop behind frosted cards with transparent canvas and scrollport top fade.
  const settingsScrollport = page.locator("[data-settings-scrollport]");
  const readingCard = page.locator(".appearance-reading-card");
  await expect(settingsScrollport).toBeVisible();
  await expect.poll(shellArtwork).toMatchObject({
    content: '""',
    image: expect.stringContaining("sunset-dark"),
    mask: "none",
    opacity: "0.45",
  });
  await expect(topBar).toHaveCSS("background-image", "none");
  await expect(topBar).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(stage).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(settingsScrollport).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(readingCard).toHaveCSS("background-color", /^rgba\(/);
  await expect(readingCard).toHaveCSS("backdrop-filter", /blur\(/);
  expect(await settingsScrollport.evaluate((node) => getComputedStyle(node).maskImage)).toContain("linear-gradient");

  // Feature pages (Automations) and Remote Connections inherit the same full-width backdrop.
  await page.goto("/#/automations");
  await expect(settingsScrollport).toBeVisible();
  await expect.poll(shellArtwork).toMatchObject({ content: '""', image: expect.stringContaining("sunset-dark"), mask: "none" });
  await expect(settingsScrollport).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

  await page.goto("/#/remote");
  await expect(page.locator('[data-settings-section="remote"]')).toBeVisible();
  await expect.poll(shellArtwork).toMatchObject({ content: '""', image: expect.stringContaining("sunset-dark"), mask: "none" });
  await expect(page.locator('[role="region"][aria-label="Remote connections"]')).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  expect(await page.locator("[data-settings-scrollport]").evaluate((node) => getComputedStyle(node).maskImage)).toContain("linear-gradient");

  // Overview delegates the full-bleed Hero backdrop to .thread-viewport without double-painting the shell.
  await page.goto("/#/overview");
  const overview = page.getByTestId("mission-control-view");
  await expect(overview).toBeVisible();
  await expect.poll(shellArtwork).toMatchObject({ content: "none" });
  await expect.poll(artwork).toMatchObject({
    image: expect.stringContaining("sunset-dark"),
    mask: "none",
  });
  await expect(overview).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(topBar).toHaveCSS("background-image", "none");

  // Chat delegates artwork to each .thread-viewport pane without double-painting the shell.
  await page.goto("/#/chat/websocket%3Atopic-1");
  await expect(threadViewport.getByText("Checking top bar and overview.")).toBeVisible();
  await expect.poll(shellArtwork).toMatchObject({ content: "none" });
  await expect(stage).toHaveCSS("background-color", /^rgb\(/);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(artwork).toMatchObject({
    content: '""',
    image: expect.stringContaining("sunset-dark"),
    mask: expect.stringContaining("linear-gradient(to top"),
  });
  await page.emulateMedia({ contrast: "more" });
  await expect.poll(artwork).toMatchObject({ content: "none" });
  await page.emulateMedia({ contrast: "no-preference" });
  await page.setViewportSize({ width: 1280, height: 720 });

  // Returning to Settings restores the full-width shell backdrop even while the hidden chat pane remains mounted.
  await page.goto("/#/settings?section=appearance");
  await expect(settingsScrollport).toBeVisible();
  await expect.poll(shellArtwork).toMatchObject({ content: '""', image: expect.stringContaining("sunset-dark"), mask: "none" });
  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(shellArtwork).toMatchObject({ content: '""', image: expect.stringContaining("sunset-light"), mask: "none" });

  // High contrast restores an opaque top bar, opaque cards, and disables scrollport masking.
  await page.emulateMedia({ contrast: "more" });
  await expect(topBar).toHaveCSS("background-color", /^rgb\(/);
  await expect(settingsScrollport).toHaveCSS("mask-image", "none");
  await expect(readingCard).toHaveCSS("background-color", /^rgb\(/);
  await expect(readingCard).toHaveCSS("backdrop-filter", "none");
  await page.emulateMedia({ contrast: "no-preference" });
  await expect(topBar).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(readingCard).toHaveCSS("background-color", /^rgba\(/);
  expect(await settingsScrollport.evaluate((node) => getComputedStyle(node).maskImage)).toContain("linear-gradient");

  // Switching back to Default clears the shell backdrop and restores opaque settings surfaces.
  await page.getByRole("radio", { name: "Default", exact: true }).check();
  await expect(root).not.toHaveAttribute("data-theme-style");
  await expect.poll(shellArtwork).toMatchObject({ content: "none" });
  await expect(topBar).not.toHaveCSS("background-image", "none");
  await expect(settingsScrollport).toHaveCSS("background-color", /^rgb\(/);
  await expect(readingCard).toHaveCSS("background-color", /^rgb\(/);
});

test("hero theme motion animates Paper and layered Sunset only in hero and respects reduced motion", async ({ page }) => {
  const sunsetLayerRequests: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (/sunset-.*(?:ridge|clouds)/.test(url)) sunsetLayerRequests.push(url);
  });

  const { root, threadViewport } = await openAppearance(page, "light");
  const scene = page.locator("[data-theme-hero-scene]");
  const animationNames = () => scene.evaluate((node) =>
    node.getAnimations({ subtree: true })
      .map((anim) => (anim as CSSAnimation).animationName)
      .filter(Boolean)
      .sort(),
  );

  // Paper hero animates light layers without loading Sunset ridge/cloud assets.
  await page.getByRole("radio", { name: "Paper" }).check();
  await page.goto("/#/new");
  await expect(scene).toBeVisible();
  await expect(scene.locator(".theme-paper-beam")).toBeVisible();
  await expect(scene.locator(".theme-paper-glow")).toBeVisible();
  await expect(scene.locator(".theme-sunset-clouds-high")).toBeHidden();
  await expect(scene.locator(".theme-sunset-ridge-near")).toBeHidden();
  await expect.poll(animationNames).toEqual(["theme-paper-beam-drift", "theme-paper-glow-drift"]);
  expect(sunsetLayerRequests).toEqual([]);

  // Reduced motion disables the hero scene completely.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(scene).toBeHidden();
  await expect.poll(animationNames).toEqual([]);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(scene).toBeVisible();

  // Sunset hero layers high clouds behind the far ridge and valley mist between far & near ridges.
  await page.goto("/#/settings?section=appearance");
  await page.getByRole("radio", { name: "Sunset" }).check();
  await expect(root).toHaveAttribute("data-theme-style", "sunset");
  await page.goto("/#/new");
  await expect(scene).toBeVisible();
  await expect(scene.locator(".theme-paper-beam")).toBeHidden();
  await expect(scene.locator(".theme-sunset-glow")).toBeVisible();
  await expect(scene.locator(".theme-sunset-clouds-high")).toBeVisible();
  await expect(scene.locator(".theme-sunset-ridge-far")).toBeVisible();
  await expect(scene.locator(".theme-sunset-clouds-valley")).toBeVisible();
  await expect(scene.locator(".theme-sunset-ridge-near")).toBeVisible();
  await expect.poll(animationNames).toEqual([
    "theme-sunset-clouds-drift",
    "theme-sunset-clouds-drift",
    "theme-sunset-glow-breathe",
  ]);
  await expect(scene.locator(".theme-sunset-ridge-far")).toHaveCSS("background-image", /sunset-light-ridge-far/);
  await expect(scene.locator(".theme-sunset-ridge-near")).toHaveCSS("background-image", /sunset-light-ridge-near/);

  // Switching color scheme swaps both Sunset mountain cutouts to dark artwork.
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(scene.locator(".theme-sunset-ridge-far")).toHaveCSS("background-image", /sunset-dark-ridge-far/);
  await expect(scene.locator(".theme-sunset-ridge-near")).toHaveCSS("background-image", /sunset-dark-ridge-near/);

  // Mobile hero applies the same bottom clearance mask to the layered Sunset scene.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => scene.evaluate((node) => getComputedStyle(node).maskImage)).toContain("linear-gradient");
  await page.setViewportSize({ width: 1280, height: 720 });

  // Active threads stay completely static without mounting the hero motion scene.
  await page.goto("/#/chat/websocket%3Atopic-1");
  await expect(threadViewport.getByText("Checking top bar and overview.")).toBeVisible();
  await expect(scene).toHaveCount(0);

  // Overview hosts the Hero composer above the embedded glass panel and shares the Hero motion scene.
  await page.goto("/#/overview");
  await expect(page.getByTestId("mission-control-view")).toBeVisible();
  await expect(page.getByTestId("thread-composer-dock")).toBeVisible();
  await expect(scene).toBeVisible();
  await expect.poll(animationNames).toEqual(["theme-sunset-clouds-drift", "theme-sunset-clouds-drift", "theme-sunset-glow-breathe"]);
});

test("custom textures persist, switch with the theme and can be removed without losing the wallpaper", async ({ page }) => {
  const { root, custom, dialog, threadViewport, artwork } = await openAppearance(page, "dark");
  await custom.click();
  await dialog.getByRole("radio", { name: "Texture" }).click();
  const inputs = dialog.locator('input[type="file"]');
  const png = { name: "sky.png", mimeType: "image/png", buffer: TEST_PNG };
  await inputs.first().setInputFiles({ ...png, buffer: Buffer.from("broken") });
  await expect(dialog.getByRole("alert")).toBeVisible();
  await inputs.first().setInputFiles(png);
  await expect(dialog.getByRole("button", { name: "Light, Remove" })).toBeVisible();
  await inputs.last().setInputFiles(png);
  await expect(dialog.getByRole("button", { name: "Dark, Remove" })).toBeVisible();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(root).toHaveAttribute("data-theme-style", "custom");
  await expect(root).not.toHaveAttribute("data-custom-background");
  await page.reload();
  await expect(custom).toHaveAttribute("aria-pressed", "true");
  await page.goto("/#/new");
  await expect.poll(artwork).toMatchObject({ image: expect.stringContaining("blob:"), mask: "none" });
  const darkImage = (await artwork()).image;
  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(async () => (await artwork()).image).not.toBe(darkImage);
  await page.goto("/#/chat/websocket%3Atopic-1");
  await expect(threadViewport.getByText("Checking top bar and overview.")).toBeVisible();
  await expect.poll(artwork).toMatchObject({ image: expect.stringContaining("blob:"), mask: expect.stringContaining("linear-gradient(to right") });
  await page.goto("/#/settings?section=appearance");
  await page.getByRole("radio", { name: "Paper" }).check();
  await custom.click();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(root).toHaveAttribute("data-theme-style", "custom");
  await custom.click();
  await dialog.getByRole("button", { name: "Light, Remove" }).click();
  await dialog.getByRole("button", { name: "Dark, Remove" }).click();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("radio", { name: "Default", exact: true })).toBeChecked();
  await expect(root).not.toHaveAttribute("data-custom-background");
  await custom.click();
  await expect(dialog.getByRole("radio", { name: "Wallpaper" })).toBeChecked();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(root).toHaveAttribute("data-custom-background", "");
});

test("capability forms share the dialog glass and keep the selected option under the pointer", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=skeleton-additions&section=capabilities&lang=en");
  const feature = page.getByRole("region", { name: "Image generation" });
  const card = feature.locator(".settings-group");
  await expect(card).toHaveCSS("background-color", /^rgb\(/);
  await feature.getByRole("button", { name: "Configure" }).click();
  const dialog = page.getByRole("dialog", { name: "Image generation" });
  const form = dialog.locator(".settings-group").first();
  await expect(form).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(dialog).toHaveCSS("backdrop-filter", /blur\(/);
  const ratio = dialog.getByRole("combobox", { name: "1:1", exact: true });
  await expect(ratio).toHaveCSS("border-color", "rgba(0, 0, 0, 0)");
  await expect(ratio).toHaveCSS("backdrop-filter", "none");
  await expect(ratio).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await ratio.click();
  await expect(page.locator('[role="option"]:hover')).toHaveText("1:1");
  await page.keyboard.press("Escape");

  await page.evaluate(() => {
    document.documentElement.classList.add("dark");
    document.documentElement.dataset.customBackground = "";
  });
  await expect(form).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(form).toHaveCSS("backdrop-filter", "none");
  await page.emulateMedia({ contrast: "more" });
  await expect(dialog).toHaveCSS("background-color", /^rgb\(/);
  await expect(dialog).toHaveCSS("backdrop-filter", "none");
  await expect(ratio).toHaveCSS("background-color", /^rgb\(/);
  await expect(ratio).not.toHaveCSS("border-color", "rgba(0, 0, 0, 0)");
  await page.keyboard.press("Escape");
  await expect(card).toHaveCSS("background-color", /^rgb\(/);
  await expect(card).toHaveCSS("backdrop-filter", "none");
  await page.emulateMedia({ contrast: "no-preference" });
  await expect(card).toHaveCSS("background-color", /^rgba\(/);
});
