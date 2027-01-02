import { expect, test, type Page } from "@playwright/test";
import { canonicalThreadPayload } from "../src/tests/thread-test-payload";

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

async function installWallpaper(
  page: Page,
  colorScheme: "light" | "dark",
  options: { capabilities?: string[]; themeStyle?: string } = {},
) {
  const { capabilities = ["webui.core.v1"], themeStyle } = options;
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ colorScheme, reducedMotion: "no-preference", contrast: "no-preference" });
  await page.addInitScript((style) => {
    if (!sessionStorage.getItem("__seeded_wallpaper_prefs")) {
      sessionStorage.setItem("__seeded_wallpaper_prefs", "1");
      localStorage.removeItem("nanobot-webui.theme");
      localStorage.setItem("nanobot.locale", "en");
      localStorage.setItem("nanobot-webui.active-dialogues-panel", JSON.stringify({ pinned: true }));
      if (style) {
        localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({ schemaVersion: 1, themeStyle: style }));
      } else {
        localStorage.removeItem("nanobot-webui.settings-preferences");
      }
    }
  }, themeStyle ?? null);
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
      terminal: { webui: { capabilities } },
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

async function expectTransparentHistoryHint(page: Page) {
  await page.locator(".thread-message-viewport").hover();
  // The hint can unmount between checking the label and reading its style.
  const hint = page.locator('.thread-history-status[data-state="exhausted"]').filter({
    has: page.getByText("No earlier messages", { exact: true }).filter({ visible: true }),
  });
  await Promise.all([
    expect(hint).toHaveCSS("background-image", "none"),
    page.mouse.wheel(0, -240),
  ]);
}

function artworkFor(page: Page) {
  return () => page.locator("[data-thread-art]").evaluate(node => {
    const style = getComputedStyle(node, "::before");
    return { image: style.backgroundImage, mask: style.maskImage, filter: style.filter, content: style.content };
  });
}

async function openAppearance(page: Page, colorScheme: "light" | "dark") {
  await installWallpaper(page, colorScheme);
  await page.goto("/#/settings?section=appearance");
  const root = page.locator("html");
  const custom = page.getByRole("button", { name: "Custom", exact: true });
  const dialog = page.getByRole("dialog", { name: "Custom style" });
  const threadViewport = page.locator(".thread-message-viewport");
  const artwork = artworkFor(page);
  await expect(custom).toHaveAttribute("aria-pressed", "true");
  return { root, custom, dialog, threadViewport, artwork };
}

test("dark wallpaper keeps Markdown at full foreground contrast at minimum fade", async ({ page }) => {
  await installWallpaper(page, "dark");
  await page.route("**/api/settings/background-style", route => route.fulfill({ json: { blur: 0, veil: 0 } }));
  await page.goto("/#/chat/websocket%3Atopic-1");
  const root = page.locator("html[data-custom-background]");
  await expect(root).toHaveCSS("--custom-background-tint", "0.7");
  const message = page.getByText("Checking top bar and overview.", { exact: true });
  await expect(message).toHaveCSS("color", await page.locator("body").evaluate(node => getComputedStyle(node).color));
});

test("custom wallpaper covers overview, remote connections, calendar, capability forms, and chat sidebars", async ({ context }) => {
  test.setTimeout(120_000);
  {
    const page = await context.newPage();
    try {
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

      await page.getByRole("button", { name: /^Background surface topic 1\b/ }).click();
      const threadViewport = page.locator(".thread-message-viewport");
      await expect(threadViewport).toBeVisible();
      await expect(threadViewport.getByText("Checking top bar and overview.")).toBeVisible({ timeout: 15_000 });
      await expect(topBar).toHaveCSS("background-image", "none");
      await expectTransparentHistoryHint(page);
      expect(await threadViewport.evaluate((element) => getComputedStyle(element).getPropertyValue("--thread-top-fade-height").trim())).toBe("18px");

      const activePanel = page.locator(".floating-panel-surface");
      await expect(activePanel).toBeVisible();
      expect(await activePanel.evaluate((element) => getComputedStyle(element).backgroundColor)).toMatch(/^rgba\(/);
      expect(await activePanel.evaluate((element) => getComputedStyle(element).backdropFilter)).toContain("blur(");

      const more = page.getByTestId("topbar-global-menu");
      const capsule = page.getByTestId("topbar-right-capsule");
      await expect(capsule).toHaveAttribute("data-lg-refract", "");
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

      // Calendar lets the wallpaper show through a single glass panel
      await page.goto("/#/automations");
      await expect(page.locator("html")).toHaveAttribute("data-custom-background", "");
      const panel = page.locator(".automation-panel");
      await expect(panel).toHaveCSS("background-color", /^rgba\(/);
      await expect(panel).toHaveCSS("backdrop-filter", /blur\(/);
      await expect(panel.locator(".automation-calendar")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await page.emulateMedia({ contrast: "more" });
      await expect(panel).toHaveCSS("background-color", /^rgb\(/);
      await expect(panel).toHaveCSS("backdrop-filter", "none");
      await page.emulateMedia({ contrast: "no-preference" });

      await page.goto("/#/settings?section=appearance");
      await page.getByRole("radio", { name: "Default", exact: true }).check();
      await expect(page.locator("html")).not.toHaveAttribute("data-custom-background");
      await expect(topBar).not.toHaveCSS("background-image", "none");
      await page.getByTestId("topbar-overview-button").click();
      await expect(overview).toBeVisible();
      expect(await page.locator("[data-workspace-stage]").evaluate((element) => getComputedStyle(element).backgroundColor)).toMatch(/^rgb\(/);
      await expect(glassPanel).toHaveCSS("backdrop-filter", "none");
      await expect(glassPanel).toHaveCSS("background-color", /^rgb\(/);
      await expect(capsule).toHaveCSS("backdrop-filter", "none");
      await expect(capsule).not.toHaveAttribute("data-lg-refract");
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await installWallpaper(page, "light");
      const host = { id: "11111111-1111-1111-1111-111111111111", name: "Studio", hostname: "studio", host: "studio.test", connected: true, gateway_id: "studio" };
      await page.route("**/api/remote-instances*", route => route.fulfill({ json: { available: true, profiles: [host] } }));
      await page.routeWebSocket("**/custom-background-events*", ws => ws.onMessage(raw => {
        const frame = JSON.parse(String(raw));
        if (frame.action === "remote.connect") ws.send(JSON.stringify({ event: "webui_response", request_id: frame.request_id,
          ok: true, result: { ...host, url: new URL("/", page.url()).href } }));
      }));
      await page.goto("/#/remote");
      await expect(page.locator("html")).toHaveAttribute("data-custom-background", "");
      await page.getByRole("button", { name: "Studio studio.test" }).click();
      await page.frameLocator('iframe[title="nanobot on Studio"]').getByRole("button", { name: "Switch host" }).click();
      await page.getByRole("menuitem", { name: "Manage connections" }).click();
      const management = page.getByTestId("remote-management-surface");
      await expect(management).toBeVisible();
      await expect(management).toHaveCSS("background-image", await page.locator("body").evaluate(node => getComputedStyle(node).backgroundImage));
      await expect(management).toHaveCSS("background-attachment", "fixed");
      await page.emulateMedia({ contrast: "more" });
      await expect.poll(() => management.evaluate(node => getComputedStyle(node, "::before").backgroundColor)).toMatch(/^rgb\(/);
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await installWallpaper(page, "light", { capabilities: ["webui.core.v1", "webui.subagents.v1"], themeStyle: "sunset" });
      await page.route("**/api/sessions/*/subagents", route => route.fulfill({ json: { tasks: [{
        task_id: "task-1", session_key: "websocket:task-1", parent_session_key: "websocket:topic-0",
        title: "Check notes", task_description: "Check notes", model_preset: null, state: "running",
        promoted: false, revision: 1, origin_turn_id: null, origin_message_id: null, created_at: 100,
        completed_at: null, elapsed_seconds: 3, result: null, stop_reason: null, error: null,
      }] } }));
      await page.route("**/api/sessions/*/webui-thread?*", route => route.fulfill({ json: canonicalThreadPayload({
        schemaVersion: 3, messages: [{ id: "a", role: "assistant", content: "See [notes.txt](notes.txt).", createdAt: 1 }],
      }) }));
      await page.route("**/file-preview?*", route => route.fulfill({ json: new URL(route.request().url()).searchParams.has("probe")
        ? { available: true } : { path: "/notes.txt", display_path: "notes.txt", kind: "text", content: "Notes", size: 5, truncated: false } }));
      await page.goto("/#/chat/websocket%3Atopic-0");
      const scene = page.locator('[data-scene="reading"]');
      const stage = page.locator("[data-workspace-stage]");
      await expect(scene).toBeVisible();
      const bounds = await stage.boundingBox();
      await page.getByTestId("subagent-task-dock-trigger").click();
      await page.getByRole("button", { name: /^Check notes/ }).click();
      const sheet = page.locator("[data-subagent-sheet]");
      await expect(sheet).toBeVisible();
      expect(await scene.boundingBox()).toEqual(bounds);
      await expect(sheet).toHaveCSS("backdrop-filter", /blur\(/);
      await page.getByTestId("composer-context-usage").click();
      const graph = page.getByTestId("context-sidebar").locator(".context-inspector-surface").first();
      await expect(graph).toHaveCSS("backdrop-filter", /blur\(/);
      expect(await scene.boundingBox()).toEqual(bounds);
      await page.getByRole("button", { name: "notes.txt" }).click();
      await expect(page.getByTestId("preview-pane")).toBeVisible();
      const divider = page.getByTestId("preview-pane").getByRole("separator");
      await divider.press("ArrowLeft");
      expect(await scene.boundingBox()).toEqual(bounds);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator(".thread-conversation")).toBeHidden();
      await expect(scene).toBeVisible();
      expect(await scene.boundingBox()).toEqual(await stage.boundingBox());
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(scene).toHaveCount(0);
      await expect(page.locator("[data-thread-art]")).toBeVisible();
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await page.goto("/browser/fixture.html?case=skeleton-additions&section=capabilities&lang=en");
      const feature = page.getByRole("region", { name: "Image generation" });
      const card = feature.locator(".settings-group");
      await expect(card).toHaveCSS("background-color", /^rgb\(/);
      await feature.getByRole("button", { name: "Configure" }).click();
      const dialog = page.getByRole("dialog", { name: "Image generation" });
      const form = dialog.locator(".settings-group").first();
      await expect(form).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(dialog).toHaveCSS("background-color", /^rgb\(/);
      await expect(dialog).toHaveCSS("backdrop-filter", "none");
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
      await expect(dialog).toHaveCSS("background-color", /^rgba\(/);
      await expect(dialog).toHaveCSS("backdrop-filter", /blur\(/);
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
    } finally {
      await page.close();
    }
  }
});

test("built-in styles follow themes across settings, split panes, home scenes, and custom textures", async ({ context }) => {
  test.setTimeout(120_000);
  {
    const page = await context.newPage();
    try {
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
      await expect(threadViewport.getByText("Checking top bar and overview.")).toBeVisible({ timeout: 15_000 });
      await expect.poll(artwork).toMatchObject({
        mask: expect.stringContaining("linear-gradient(to top"),
        filter: "none",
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
    } finally {
      await page.close();
    }
  }

  for (const themeStyle of ["sunset", "paper"] as const) {
    const page = await context.newPage();
    try {
      await installWallpaper(page, themeStyle === "sunset" ? "dark" : "light", { themeStyle });
      const paneKeys = ["websocket:topic-0", "websocket:topic-1"];
      const layout = themeStyle === "sunset" ? "columns" : "rows";
      await page.route("**/api/webui/sidebar-state*", route => route.fulfill({ json: {
        workbench: { version: 1, tabs: { split: { explicit: true, paneKeys, layout } } },
      } }));
      await page.goto("/#/chat/websocket%3Atopic-0");
      await expect(page.getByText("Checking top bar and overview.")).toHaveCount(2, { timeout: 15_000 });
      const scene = page.locator('[data-scene="reading"]');
      const stage = page.locator("[data-workspace-stage]");
      await expect(scene).toHaveCount(1);
      await expect(scene.locator(themeStyle === "sunset" ? "canvas" : ".theme-paper-leaves")).toBeVisible();
      await expect(page.getByTestId("pane-grid")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      for (const key of paneKeys) {
        await expect(page.getByTestId(`workbench-pane-${key}`)).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      }
      const bounds = await stage.boundingBox();
      expect(await scene.boundingBox()).toEqual(bounds);
      const divider = page.getByRole("separator", { name: /Resize pane boundary/ });
      await divider.press(layout === "columns" ? "ArrowRight" : "ArrowDown");
      await expect(divider).not.toHaveAttribute("aria-valuenow", "50");
      expect(await scene.boundingBox()).toEqual(bounds);

      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(scene).toHaveCount(0);
      const art = page.locator("[data-thread-art]");
      expect(await art.boundingBox()).toEqual(bounds);
      // The shared background keeps its static grain even without a motion scene.
      const grain = await art.evaluate(node => {
        const style = getComputedStyle(node, "::after");
        return [style.backgroundImage, style.mixBlendMode, style.pointerEvents];
      });
      expect(grain).toEqual([expect.stringContaining("film-grain"), "overlay", "none"]);
      expect(await art.evaluate(node => getComputedStyle(node, "::before").backgroundImage))
        .toContain(themeStyle === "sunset" ? "sunset-dark" : "radial-gradient");
      const viewports = page.locator(".thread-viewport");
      expect(await viewports.evaluateAll(nodes => nodes.map(node => getComputedStyle(node, "::before").content)))
        .toEqual(["none", "none"]);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(viewports).toHaveCount(1);
      await expect.poll(() => art.evaluate(node => getComputedStyle(node, "::before").content)).toBe('""');
      expect(await art.boundingBox()).toEqual(await stage.boundingBox());
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await installWallpaper(page, "dark", { themeStyle: "paper" });
      const threadViewport = page.locator(".thread-message-viewport");
      const artwork = artworkFor(page);
      await page.goto("/#/chat/websocket%3Atopic-1");
      await expect(threadViewport.getByText("Checking top bar and overview.")).toBeVisible({ timeout: 15_000 });
      await expect.poll(artwork).toMatchObject({ mask: "none", image: expect.stringContaining("radial-gradient") });
      await expect(page.locator('[data-scene="reading"] .theme-paper-leaves')).toBeVisible();
      await expectTransparentHistoryHint(page);

      // A computed blur can still leak sharp strokes. Probe the rendered glass over 4px stripes.
      const stripes = await page.addStyleTag({ content: `
        .thread-message-viewport { background: repeating-linear-gradient(90deg, white 0 4px, transparent 4px 8px); }
      ` });
      const surface = page.locator(".thread-composer-surface");
      await expect(surface).toHaveCSS("background-color", /^rgba\(/);
      const glass = await surface.screenshot({ scale: "css" });
      const contrast = await page.evaluate(async src => {
        const image = new Image();
        image.src = src;
        await image.decode();
        const ctx = document.createElement("canvas").getContext("2d")!;
        ctx.drawImage(image, -Math.floor(image.width * 0.75), 0);
        const red = ctx.getImageData(0, 24, 32, 1).data.filter((_, i) => i % 4 === 0);
        return Math.max(...red) - Math.min(...red);
      }, `data:image/png;base64,${glass.toString("base64")}`);
      expect(contrast).toBeLessThan(5);
      await stripes.evaluate(node => node.parentNode?.removeChild(node));

      await page.setViewportSize({ width: 390, height: 844 });
      await expect.poll(artwork).toMatchObject({ content: '""', image: expect.stringContaining("radial-gradient"), mask: "none" });
      await page.emulateMedia({ contrast: "more" });
      await expect.poll(artwork).toMatchObject({ content: "none" });
      expect(await page.locator("[data-thread-art]").evaluate(node => getComputedStyle(node, "::after").content)).toBe("none");
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      const { root, artwork } = await openAppearance(page, "dark");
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

      await page.goto("/#/automations");
      await expect(settingsScrollport).toBeVisible();
      await expect.poll(shellArtwork).toMatchObject({ content: '""', image: expect.stringContaining("sunset-dark"), mask: "none" });
      await expect(settingsScrollport).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

      await page.goto("/#/remote");
      await expect(page.locator('[data-settings-section="remote"]')).toBeVisible();
      await expect.poll(shellArtwork).toMatchObject({ content: '""', image: expect.stringContaining("sunset-dark"), mask: "none" });
      await expect(page.locator('[role="region"][aria-label="Remote connections"]')).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      expect(await page.locator("[data-settings-scrollport]").evaluate((node) => getComputedStyle(node).maskImage)).toContain("linear-gradient");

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

      await page.goto("/#/settings?section=appearance");
      await expect(settingsScrollport).toBeVisible();
      await expect.poll(shellArtwork).toMatchObject({ content: '""', image: expect.stringContaining("sunset-dark"), mask: "none" });
      await page.emulateMedia({ colorScheme: "light" });
      await expect.poll(shellArtwork).toMatchObject({ content: '""', image: expect.stringContaining("sunset-light"), mask: "none" });

      await page.emulateMedia({ contrast: "more" });
      await expect(topBar).toHaveCSS("background-color", /^rgb\(/);
      await expect(settingsScrollport).toHaveCSS("mask-image", "none");
      await expect(readingCard).toHaveCSS("background-color", /^rgb\(/);
      await expect(readingCard).toHaveCSS("backdrop-filter", "none");
      await page.emulateMedia({ contrast: "no-preference" });
      await expect(topBar).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(readingCard).toHaveCSS("background-color", /^rgba\(/);
      expect(await settingsScrollport.evaluate((node) => getComputedStyle(node).maskImage)).toContain("linear-gradient");

      await page.getByRole("radio", { name: "Default", exact: true }).check();
      await expect(root).not.toHaveAttribute("data-theme-style");
      await expect.poll(shellArtwork).toMatchObject({ content: "none" });
      await expect(topBar).not.toHaveCSS("background-image", "none");
      await expect(settingsScrollport).toHaveCSS("background-color", /^rgb\(/);
      await expect(readingCard).toHaveCSS("background-color", /^rgb\(/);
    } finally {
      await page.close();
    }
  }
});

test("Sunset WebGL motion, fallback clouds, portrait layouts, reading recovery, and custom textures work cleanly", async ({ context }) => {
  test.setTimeout(120_000);
  {
    const page = await context.newPage();
    try {
      const sunsetLayerRequests: string[] = [];
      page.on("request", (request) => {
        const url = request.url();
        if (request.resourceType() === "image" && /sunset-.*(?:ridge|wind|layers|clouds)/.test(url)) sunsetLayerRequests.push(url);
      });

      const { root } = await openAppearance(page, "light");
      const scene = page.locator("[data-scene]");
      const sunset = scene.locator("canvas[data-ready]");
      const animationNames = () => scene.evaluate((node) =>
        node.getAnimations({ subtree: true })
          .map((anim) => (anim as CSSAnimation).animationName)
          .filter(Boolean)
          .sort(),
      );

      await page.getByRole("radio", { name: "Paper" }).check();
      await page.goto("/#/new");
      await expect(scene).toBeVisible();
      await expect(scene.locator(".theme-paper-beam")).toBeVisible();
      await expect(scene.locator(".theme-paper-glow")).toBeVisible();
      await expect(sunset).toHaveCount(0);
      await expect.poll(animationNames).toEqual(["theme-canopy", "theme-canopy", "theme-paper-beam-drift", "theme-paper-glow-drift"]);
      expect(sunsetLayerRequests).toEqual([]);

      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(scene).toHaveCount(0);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await expect(scene).toBeVisible();

      await page.goto("/#/settings?section=appearance");
      await page.getByRole("radio", { name: "Sunset" }).check();
      await expect(root).toHaveAttribute("data-theme-style", "sunset");
      await page.goto("/#/new");
      await expect(scene).toBeVisible();
      await expect(scene.locator(".theme-paper-beam")).toBeHidden();
      await expect(sunset).toHaveAttribute("data-sunset", "light");
      expect(sunsetLayerRequests.some(url => url.includes("sunset-light-ridges"))).toBe(true);
      expect(sunsetLayerRequests.some(url => url.includes("sunset-wind"))).toBe(true);
      expect(sunsetLayerRequests.some(url => url.includes("sunset-mountain-layers"))).toBe(true);

      await page.emulateMedia({ colorScheme: "dark" });
      await expect(sunset).toHaveAttribute("data-sunset", "dark");
      // With motion running the artwork must still be visible, not replaced by an opaque canvas.
      const backdrop = await page.locator("[data-thread-art]").evaluate(node => {
        const style = getComputedStyle(node, "::before");
        return [style.backgroundImage, style.backgroundPosition, style.backgroundSize, style.opacity];
      });
      expect(backdrop).toEqual([expect.stringContaining("sunset-dark.webp"), "78% 70%", "cover", "1"]);
      expect(await sunset.evaluate((node: HTMLCanvasElement) => node.getContext("webgl2")?.getContextAttributes()?.alpha)).toBe(true);
      await expect(scene.locator(".theme-sunset-ridge-far")).toHaveCSS("background-image", /sunset-dark-ridge-far/);
      await expect(scene.locator(".theme-sunset-ridge-near")).toHaveCSS("background-image", /sunset-dark-ridge-near/);
      expect(sunsetLayerRequests.filter(url => url.includes("sunset-clouds"))).toEqual([]);
      await expect.poll(animationNames).toEqual(["theme-sunset-clouds-drift", "theme-sunset-clouds-drift", "theme-sunset-glow-breathe"]);

      // Dark Sunset moves clouds and valley mist without moving the foreground
      await page.setViewportSize({ width: 1280, height: 800 });
      const heroScene = page.locator('[data-scene="hero"]');
      const overlay = heroScene.locator('canvas[data-sunset="dark"][data-ready]');
      await expect(overlay).toHaveCSS("opacity", "1");
      for (const cloud of await heroScene.locator(".theme-sunset-clouds").all()) {
        await expect(cloud).toHaveCSS("opacity", "0");
        await expect(cloud).toHaveCSS("animation-play-state", "paused");
      }
      const motion = await overlay.evaluate((canvas: HTMLCanvasElement) => {
        // Render two instants synchronously, before the browser discards the drawing buffer.
        const gl = canvas.getContext("webgl2")!;
        const program = gl.getParameter(gl.CURRENT_PROGRAM);
        const time = gl.getUniformLocation(program, "time")!;
        const original = gl.getUniform(program, time);
        const { width, height } = canvas;
        const draw = (t: number) => {
          gl.uniform1f(time, t);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        };
        const sample = (t: number) => {
          draw(t);
          const pixels = new Uint8Array(width * height * 4);
          gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          return pixels;
        };
        const a = sample(3);
        const b = sample(21);
        draw(original);
        const changed = (top: number, bottom: number) => {
          let count = 0;
          let total = 0;
          for (let y = Math.floor(height * top); y < height * bottom; y += 3) {
            for (let x = 0; x < width; x += 3) {
              const i = ((height - y - 1) * width + x) * 4;
              if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 3] - b[i + 3]) > 3) count++;
              total++;
            }
          }
          return count / total;
        };
        return { error: gl.getError(), clouds: changed(.22, .55), fog: changed(.74, .8), foreground: changed(.94, 1) };
      });
      expect(motion.error).toBe(0);
      expect(motion.clouds).toBeGreaterThan(.1);
      expect(motion.fog).toBeGreaterThan(.05);
      expect(motion.foreground).toBe(0);
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await installWallpaper(page, "dark", { themeStyle: "sunset" });
      await page.route("**/sunset-mountain-layers.webp*", route =>
        route.request().resourceType() === "image" ? route.abort() : route.continue(),
      );
      await page.goto("/#/new");
      const scene = page.locator("[data-scene]");
      await expect(scene.locator("canvas[data-fallback]")).toHaveCSS("opacity", "0");
      await expect(scene.locator(".theme-sunset-clouds-high")).toHaveCSS("background-image", /sunset-clouds-high-dark/);
      await expect(scene.locator(".theme-sunset-clouds-valley")).toHaveCSS("background-image", /sunset-clouds-valley-dark/);
      for (const cloud of await scene.locator(".theme-sunset-clouds").all()) {
        await expect(cloud).toBeVisible();
        await expect(cloud).toHaveCSS("animation-name", "theme-sunset-clouds-drift");
        await expect(cloud).toHaveCSS("animation-play-state", "running");
      }
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await installWallpaper(page, "light", { themeStyle: "sunset" });
      await page.goto("/#/new");
      const scene = page.locator('[data-scene="hero"]');
      const sunset = scene.locator("canvas[data-ready]");
      await page.setViewportSize({ width: 390, height: 844 });
      const panel = page.getByTestId("mission-control-glass-panel");
      await expect(panel).toBeVisible();
      const viewport = page.locator("[data-thread-art]");
      const bounds = (await viewport.boundingBox())!;
      await expect.poll(() => sunset.boundingBox()).toEqual(bounds);
      await expect(scene).toHaveCSS("mask-image", "none");
      expect((await panel.boundingBox())!.y).toBeGreaterThan(bounds.height * .42);
      await page.reload();
      await expect(sunset).toBeVisible();
      await expect.poll(() => sunset.boundingBox()).toEqual(bounds);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(scene).toBeHidden();
      const backdrop = await viewport.evaluate(node => {
        const style = getComputedStyle(node, "::before");
        return { height: parseFloat(style.height), mask: style.maskImage, image: style.backgroundImage };
      });
      expect(backdrop).toEqual({ height: bounds.height, mask: "none", image: expect.stringContaining("sunset-light-portrait") });
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await installWallpaper(page, "dark", { themeStyle: "sunset" });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/#/new");
      const viewport = page.locator("[data-thread-art]");
      const panel = page.getByTestId("mission-control-glass-panel");
      const overlay = viewport.locator('canvas[data-sunset="dark"][data-ready]');
      const art = () => viewport.evaluate(node => {
        const sky = getComputedStyle(node, "::before");
        return { sky: sky.backgroundImage, height: parseFloat(sky.height), forest: getComputedStyle(node).backgroundImage };
      });
      await expect(panel).toBeVisible();
      await expect(overlay).toBeVisible();
      const initial = await art();
      expect(initial.sky).toContain("sunset-dark.webp");
      expect(initial.forest).toContain("sunset-dark-ridge-near");
      expect(initial.height * .70).toBeCloseTo(844 * .40, 0);
      expect((await panel.boundingBox())!.y).toBeGreaterThan(844 * .42);
      await page.reload();
      await expect(overlay).toBeVisible();
      expect((await overlay.boundingBox())!.height).toBeCloseTo(initial.height, 0);
      expect(await art()).toEqual(initial);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(overlay).toBeHidden();
      expect(await art()).toEqual(initial);
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await installWallpaper(page, "dark", { themeStyle: "sunset" });
      const threadViewport = page.locator(".thread-message-viewport");
      const artwork = artworkFor(page);
      await page.goto("/#/chat/websocket%3Atopic-1");
      await expect(threadViewport.getByText("Checking top bar and overview.")).toBeVisible({ timeout: 15_000 });
      const scene = page.locator("[data-scene]");
      const sunset = scene.locator("canvas[data-ready]");
      await expect(scene).toHaveAttribute("data-scene", "reading");
      await expect(sunset).toBeVisible();
      await expect.poll(() => sunset.evaluate((node: HTMLCanvasElement) => node.width * node.height)).toBeLessThan(525_000);
      await expect.poll(() => page.locator("[data-workspace-shell]").evaluate(node => getComputedStyle(node, "::before").content)).toBe("none");
      await expect(page.locator("[data-workspace-stage]")).toHaveCSS("background-color", /^rgb\(/);
      await expect.poll(artwork).toMatchObject({ filter: "none" });
      await expectTransparentHistoryHint(page);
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
      await expect(sunset).toBeVisible();
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(scene).toHaveCount(0);
      await page.emulateMedia({ reducedMotion: "no-preference" });

      await page.goto("/#/overview");
      await expect(page.getByTestId("mission-control-view")).toBeVisible();
      await expect(page.getByTestId("thread-composer-dock")).toBeVisible();
      await expect(scene).toBeVisible();
      await expect(scene).toHaveAttribute("data-scene", "hero");
      await expect(sunset).toBeVisible();
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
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
      await expect(threadViewport.getByText("Checking top bar and overview.")).toBeVisible({ timeout: 15_000 });
      await expect.poll(artwork).toMatchObject({ image: expect.stringContaining("blob:"), mask: "none" });
      await page.setViewportSize({ width: 390, height: 844 });
      await expect.poll(artwork).toMatchObject({ content: '""', image: expect.stringContaining("blob:"), mask: "none" });
      await page.emulateMedia({ contrast: "more" });
      await expect.poll(artwork).toMatchObject({ content: "none" });
      await page.emulateMedia({ contrast: "no-preference" });
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto("/#/settings?section=appearance");
      await page.getByRole("radio", { name: "Paper" }).check();
      await custom.click();
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(root).toHaveAttribute("data-theme-style", "custom");
      await custom.click();
      await dialog.getByRole("button", { name: "Light, Remove" }).click();
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(dialog).toBeHidden();
      await page.goto("/#/new");
      await expect.poll(artwork).toMatchObject({ image: "none" });
      await page.emulateMedia({ colorScheme: "dark" });
      await expect.poll(artwork).toMatchObject({ image: expect.stringContaining("blob:"), mask: "none" });
      await page.goto("/#/settings?section=appearance");
      await custom.click();
      await dialog.getByRole("button", { name: "Dark, Remove" }).click();
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("radio", { name: "Default", exact: true })).toBeChecked();
      await expect(root).not.toHaveAttribute("data-custom-background");
      await custom.click();
      await expect(dialog.getByRole("radio", { name: "Wallpaper" })).toBeChecked();
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(root).toHaveAttribute("data-custom-background", "");
    } finally {
      await page.close();
    }
  }
});
