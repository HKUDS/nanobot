import { expect, test, type Locator, type Page } from "@playwright/test";

const VIEWPORTS: ReadonlyArray<[number, number]> = [
  [390, 844],
  [844, 390],
  [768, 1024],
  [820, 1180],
  [896, 414],
  [1024, 768],
  [360, 640],
];

async function assertHitUnobstructed(locator: Locator, label: string) {
  await expect(locator, `${label} should be visible`).toBeVisible();
  const hit = await locator.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const topEl = document.elementFromPoint(cx, cy);
    return {
      ok: Boolean(topEl && (el === topEl || el.contains(topEl))),
      cx: Math.round(cx),
      cy: Math.round(cy),
      hit: topEl?.closest("[data-testid]")?.getAttribute("data-testid") ?? topEl?.tagName ?? "none",
    };
  });
  expect(hit, `${label} hit-test at (${hit.cx},${hit.cy}) was blocked by ${hit.hit}`).toMatchObject({ ok: true });
  await locator.tap({ trial: true, timeout: 1_500 });
}

async function runViewportSweep(page: Page, options: { mode: "hero" | "thread"; pages: boolean }) {
  const presets = [
    {
      name: "plugin-svc-alpha",
      display_name: "Service Alpha",
      category: "Plugin",
      description: "Service Alpha",
      docs_url: "",
      transport: "stdio",
      requires: "",
      note: "",
      install_supported: false,
      installed: true,
      configured: true,
      enabled: false,
      available: false,
      status: "disabled",
      required_fields: [],
      connection_summary: "",
      source: "agent-plugin",
      runtime_service: { declared: true, authorized: false, running: false, fingerprint_changed: false, status: "disabled" },
    },
    {
      name: "plugin-svc-beta",
      display_name: "Service Beta",
      category: "Plugin",
      description: "Service Beta",
      docs_url: "",
      transport: "stdio",
      requires: "",
      note: "",
      install_supported: false,
      installed: true,
      configured: true,
      enabled: false,
      available: false,
      status: "disabled",
      required_fields: [],
      connection_summary: "",
      source: "agent-plugin",
      runtime_service: { declared: true, authorized: true, running: true, fingerprint_changed: false, status: "running" },
    },
    {
      name: "plugin-svc-gamma",
      display_name: "Service Gamma",
      category: "Plugin",
      description: "Service Gamma",
      docs_url: "",
      transport: "stdio",
      requires: "",
      note: "",
      install_supported: false,
      installed: true,
      configured: true,
      enabled: false,
      available: false,
      status: "disabled",
      required_fields: [],
      connection_summary: "",
      source: "agent-plugin",
      runtime_service: { declared: true, authorized: true, running: true, fingerprint_changed: false, status: "running" },
    },
    ...(options.pages
      ? [
          {
            name: "plugin-board",
            display_name: "Sample Board",
            category: "Plugin",
            description: "Sample Board",
            docs_url: "",
            transport: "stdio",
            requires: "",
            note: "",
            install_supported: false,
            installed: true,
            configured: true,
            enabled: false,
            available: false,
            status: "disabled",
            required_fields: [],
            connection_summary: "",
            source: "agent-plugin",
            plugin_fingerprint: "a".repeat(64),
            webui_authorized: true,
            webui_views: [{ id: "board", title: "Task Board", authorized: true }],
          },
          {
            name: "plugin-notes",
            display_name: "Peer Notes",
            category: "Plugin",
            description: "Peer Notes",
            docs_url: "",
            transport: "stdio",
            requires: "",
            note: "",
            install_supported: false,
            installed: true,
            configured: true,
            enabled: false,
            available: false,
            status: "disabled",
            required_fields: [],
            connection_summary: "",
            source: "agent-plugin",
            plugin_fingerprint: "b".repeat(64),
            webui_authorized: true,
            webui_views: [{ id: "notes", title: "Scratch Pad", authorized: true }],
          },
        ]
      : []),
  ];
  await page.route("**/api/settings/mcp-presets", (route) =>
    route.fulfill({ json: { presets, installed_count: options.pages ? 4 : 2 } }),
  );
  const query = `case=plugin-dock-layout&mode=${options.mode}${options.pages ? "&pages=1" : ""}`;
  await page.goto(`/browser/fixture.html?${query}`);
  await page.getByTestId("chat-plugin-rail").waitFor();

  const textarea = page.locator("textarea:visible").first();
  await textarea.fill("Draft text to enable send button");
  const send = page.getByRole("button", { name: "Send message", exact: true });
  await expect(send).toBeEnabled();

  for (const [width, height] of VIEWPORTS) {
    await page.setViewportSize({ width, height });
    // Let ResizeObserver + single rAF layout settle cleanly.
    await page.waitForTimeout(120);

    const tag = `${options.mode}/${options.pages ? "pages" : "services"}@${width}x${height}`;
    await assertHitUnobstructed(send, `send(rail) ${tag}`);
    await assertHitUnobstructed(page.getByTestId("chat-plugin-rail-all"), `rail-all ${tag}`);
    if (options.pages) {
      await assertHitUnobstructed(page.getByTestId("rail-open-view:board:board"), `rail-board ${tag}`);
      await assertHitUnobstructed(page.getByTestId("rail-open-view:notes:notes"), `rail-notes ${tag}`);
    }
    const fold = page.getByTestId("chat-plugin-rail-fold");
    await assertHitUnobstructed(fold, `rail-fold ${tag}`);

    // Fold to handle -> verify send & handle are both unobstructed, then expand back.
    await fold.tap();
    const handle = page.getByTestId("chat-plugin-rail-handle");
    await assertHitUnobstructed(handle, `rail-handle ${tag}`);
    await assertHitUnobstructed(send, `send(handle) ${tag}`);

    await handle.tap();
    await page.getByTestId("chat-plugin-rail").waitFor();
    await assertHitUnobstructed(send, `send(re-expanded) ${tag}`);
  }
}

test.use({ hasTouch: true, isMobile: true, colorScheme: "dark" });

test.describe("ChatPluginDock avoids chat composer primary actions across viewports", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/api/commands", (route) => route.fulfill({ json: { commands: [] } }));
    await page.addInitScript(() => {
      localStorage.setItem("nanobot.locale", "en");
      localStorage.setItem("nanobot-webui.theme", "dark");
      document.documentElement.classList.add("dark");
    });
  });

  test("empty hero composer with 3 background services stays unobstructed on phone, landscape, and tablet", async ({ page }) => {
    await runViewportSweep(page, { mode: "hero", pages: false });
  });

  test("empty hero composer with 2 plugin pages + 3 services stays unobstructed on phone, landscape, and tablet", async ({ page }) => {
    await runViewportSweep(page, { mode: "hero", pages: true });
  });

  test("active thread bottom composer with 2 plugin pages stays unobstructed across viewports", async ({ page }) => {
    await runViewportSweep(page, { mode: "thread", pages: true });
  });
});
