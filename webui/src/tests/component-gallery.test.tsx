import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cwd } from "node:process";
import { act, cleanup, render, screen, within, waitFor } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import type { ViteDevServer } from "vite";
import { afterEach, beforeAll, beforeEach, expect, it, vi, describe } from "vitest";
import { Gallery, examples } from "@/dev/gallery/Gallery";
import { componentGallery, componentInventory } from "@/dev/gallery/inventory-plugin";
import { foundationPath, galleryInventoryUrl, normalizeGalleryBasePath } from "@/dev/gallery/inventory";
import { initializeGalleryI18n } from "@/dev/gallery/i18n";
import { DOMAIN_ORDER, DOMAIN_SUBCATEGORIES, classifyComponent, formatModuleLeafName } from "@/dev/gallery/taxonomy";
import { registeredChannelUiContributions } from "@/channel-plugins/registry";
import i18n, { setAppLanguage } from "@/i18n";
import { supportedLocales } from "@/i18n/config";

describe("component-gallery", () => {
  const inventory = componentInventory(resolve(cwd(), ".."));

  beforeAll(initializeGalleryI18n);
  beforeEach(() => {
    window.history.replaceState({}, "", "/gallery.html");
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("indexes shared components, foundations, and registered channels in the gallery inventory", () => {
    const toggle = inventory.find((item) => item.path === `${foundationPath}toggle-button.tsx`);
    expect(toggle?.exports).toContain("ToggleButton");
    expect(toggle?.usedBy).toEqual(expect.arrayContaining([
      "webui/src/components/thread/WorkspaceControls.tsx",
      "nanobot/channels/linear/webui/LinearMemberAccessView.tsx",
    ]));
    expect(inventory.find((item) => item.path === "nanobot/channels/linear/webui/LinearMemberAccess.tsx")?.group)
      .toBe("Channels / linear");
    expect(inventory.find((item) => item.path === "nanobot/channels/linear/webui/index.tsx")?.exports).toContain("default");
    expect(inventory.find((item) => item.path === "webui/src/components/MarkdownTextRenderer.tsx")?.exports).toContain("default");

    const previewed = new Set(examples.flatMap((example) => example.files));
    for (const item of inventory.filter((source) => source.group === "Foundations")) {
      expect(previewed.has(item.path), `Missing foundation example: ${item.path}`).toBe(true);
    }
    const known = new Set(inventory.map((source) => source.path));
    for (const file of previewed) expect(known.has(file), `Unknown example source: ${file}`).toBe(true);

    for (const { channel, webui } of registeredChannelUiContributions()) {
      const entry = `nanobot/channels/${channel}/${webui}`;
      expect(inventory.find((source) => source.path === entry)?.exports).toContain("default");
      expect(previewed.has(entry), `Missing channel entry preview: ${channel}`).toBe(true);
    }
    for (const source of inventory.filter((item) => item.path.startsWith("nanobot/channels/"))) {
      const hasView = inventory.some((view) => previewed.has(view.path) && view.usedBy.includes(source.path));
      expect(previewed.has(source.path) || hasView, `Missing channel component preview: ${source.path}`).toBe(true);
    }
  });

  function renderGallery(fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => inventory })) {
    vi.stubGlobal("fetch", fetch);
    render(<Gallery />);
  }

  it("filters gallery links while keeping the current preview interactive", async () => {
    window.history.replaceState({}, "", `/gallery.html#${new URLSearchParams({ component: `${foundationPath}button.tsx` })}`);
    renderGallery();
    await screen.findByRole("heading", { name: "Buttons" });
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).type(screen.getByRole("searchbox", { name: "Search components" }), "toggle-button");
    expect(screen.getByRole("link", { name: /toggle-button/ })).toHaveAttribute("href", expect.stringContaining("toggle-button"));
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("button", { name: "destructive" }));
    expect(screen.getByText("Button clicks: 1")).toBeVisible();
    expect(screen.getByRole("button", { name: "Unavailable" })).toBeDisabled();
  });

  it("retries a failed gallery inventory request", async () => {
    renderGallery(vi.fn().mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, json: async () => inventory }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the inventory");
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("button", { name: "Refresh inventory" }));
    expect(await screen.findByRole("heading", { name: "Buttons" })).toBeVisible();
  });

  it("shows related previews for source-only components and returns to previews", async () => {
    renderGallery();
    await screen.findByRole("heading", { name: "Buttons" });
    expect(screen.queryByRole("link", { name: /SettingsPage/ })).not.toBeInTheDocument();

    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("button", { name: "All source" }));
    const sourceLink = screen.getByRole("link", { name: /SettingsPage Source only/ });
    act(() => {
      window.location.hash = sourceLink.getAttribute("href")!;
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(await screen.findByRole("heading", { name: "Source only" })).toBeVisible();
    expect(screen.getByRole("link", { name: /Settings composition/ })).toBeVisible();

    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("button", { name: "Previews" }));
    expect(await screen.findByRole("region", { name: "Component preview" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Source only" })).not.toBeInTheDocument();
  });

  it("opens a source-only bookmark and finds it by path outside previews", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const source = "webui/src/components/settings/SettingsView.tsx";
    window.history.replaceState({}, "", `/gallery.html#${new URLSearchParams({ component: source })}`);
    renderGallery();
    expect(await screen.findByRole("heading", { name: "SettingsView" })).toBeVisible();
    expect(screen.getByRole("link", { name: /^SettingsView Source only/ })).toHaveAttribute("aria-current", "page");

    await user.click(screen.getByRole("button", { name: "Previews" }));
    await user.click(screen.getByRole("searchbox", { name: "Search components" }));
    await user.paste(source);
    expect(screen.getByText("No matching previews.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Search all source" }));
    expect(screen.getByRole("link", { name: /^SettingsView Source only/ })).toBeVisible();
  });

  it("previews composer, pairing route, and provider manager entirely in local state", async () => {
    {
      const source = "webui/src/components/thread/ThreadComposer.tsx";
      window.history.replaceState({}, "", `/gallery.html#${new URLSearchParams({ component: source })}`);
      const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => inventory });
      vi.stubGlobal("fetch", fetch);
      render(<Gallery />);
      const input = await screen.findByRole("textbox", { name: "Example message" });
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).type(input, "Try the real composer{Enter}");
      expect(await screen.findByText("Submitted: Try the real composer")).toBeVisible();
      expect(input).toHaveValue("");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0][0]).toBe("/__nanobot_components");
      cleanup();
    }

    {
      const source = "webui/src/components/remote/PairRouteSettingsView.tsx";
      window.history.replaceState({}, "", `/gallery.html#${new URLSearchParams({ component: source })}`);
      const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => inventory });
      vi.stubGlobal("fetch", fetch);
      render(<Gallery />);
      await screen.findByRole("heading", { name: "PairRouteSettingsView · Pairing route" });
      const preview = within(screen.getByRole("region", { name: "Component preview" }));
      expect(preview.getByRole("button", { name: "Save changes" })).toBeDisabled();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("combobox", { name: "Network route" }));
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("option", { name: "VPN 路由" }));
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("button", { name: "Save changes" }));
      expect(preview.getByRole("status")).toHaveTextContent("Saved");
      expect(preview.getByRole("button", { name: "Save changes" })).toBeDisabled();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0][0]).toBe("/__nanobot_components");
      cleanup();
    }

    {
      const source = "webui/src/components/settings/models/ProviderSettings.tsx";
      window.history.replaceState({}, "", `/gallery.html#${new URLSearchParams({ component: source })}`);
      const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => inventory });
      vi.stubGlobal("fetch", fetch);
      render(<Gallery />);
      await screen.findByRole("heading", { name: "Provider management" });
      const preview = within(screen.getByRole("region", { name: "Component preview" }));
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("button", { name: "Manage providers" }));
      let dialog = within(screen.getByRole("dialog", { name: "Manage providers" }));
      expect(dialog.getByRole("button", { name: "Anthropic" })).toBeVisible();
      expect(dialog.getByTestId("provider-logo-anthropic")).toBeVisible();
      expect(dialog.queryByRole("button", { name: "OpenAI" })).not.toBeInTheDocument();

      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(dialog.getByRole("button", { name: "Add provider" }));
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("option", { name: "OpenAI" }));
      dialog = within(screen.getByRole("dialog", { name: "OpenAI" }));
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).type(dialog.getByLabelText("API key", { selector: "input" }), "gallery-example-key");
      const apiURL = dialog.getByLabelText("API URL");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).clear(apiURL);
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).type(apiURL, "https://preview.example/v1");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(dialog.getByRole("button", { name: "Add provider" }));

      dialog = within(await screen.findByRole("dialog", { name: "Manage providers" }));
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(dialog.getByRole("button", { name: "OpenAI" }));
      expect(screen.getByLabelText("API URL")).toHaveValue("https://preview.example/v1");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("{Escape}{Escape}");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(preview.getByRole("button", { name: "Manage providers" })).toHaveFocus();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0][0]).toBe("/__nanobot_components");
    }
  });

  it("previews registered Telegram and QQ channel setups without a gateway", async () => {
    {
      const source = "nanobot/channels/telegram/webui/index.ts";
      window.history.replaceState({}, "", `/gallery.html#${new URLSearchParams({ component: source })}`);
      const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => inventory });
      vi.stubGlobal("fetch", fetch);
      render(<Gallery />);
      await screen.findByRole("heading", { name: "Telegram · Channel setup" });
      const preview = within(screen.getByRole("region", { name: "Component preview" }));
      const token = preview.getByLabelText("Bot token", { selector: "input" });
      expect(token).toHaveAttribute("type", "password");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("switch", { name: "Enable channel" }));
      expect(token).toHaveAttribute("aria-invalid", "true");
      expect(preview.getByRole("switch", { name: "Enable channel" })).not.toBeChecked();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).type(token, "gallery-example-token");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("switch", { name: "Enable channel" }));
      expect(preview.getByRole("switch", { name: "Enable channel" })).toBeChecked();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("button", { name: "Advanced" }));
      expect(preview.getByRole("group", { name: "Connection mode" })).toBeVisible();
      expect(preview.getByRole("radio", { name: "Long polling" })).toBeChecked();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0][0]).toBe("/__nanobot_components");
      cleanup();
    }

    {
      const source = "nanobot/channels/qq/webui/index.tsx";
      window.history.replaceState({}, "", `/gallery.html#${new URLSearchParams({ component: source })}`);
      const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => inventory });
      vi.stubGlobal("fetch", fetch);
      render(<Gallery />);
      await screen.findByRole("heading", { name: "QQConnectFlowView · QQ QR connection" });
      const preview = within(screen.getByRole("region", { name: "Component preview" }));
      expect(await preview.findByRole("img", { name: "QQ binding QR code" })).toBeVisible();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("button", { name: "Cancel" }));
      expect(preview.queryByRole("img", { name: "QQ binding QR code" })).not.toBeInTheDocument();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("button", { name: "Bind QQ bot" }));
      expect(await preview.findByRole("img", { name: "QQ binding QR code" })).toBeVisible();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("combobox", { name: "QQ connection state" }));
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("option", { name: "succeeded" }));
      expect(preview.getByText("Configured")).toBeVisible();
      expect(preview.queryByText(/Rebinding may interrupt other apps/)).not.toBeInTheDocument();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("button", { name: "Rebind bot" }));
      const confirmation = screen.getByRole("alertdialog", { name: "Rebind bot" });
      expect(confirmation).toHaveTextContent("Rebinding may interrupt other apps using this QQ bot. If the App Secret is reset, the old secret becomes invalid and those apps need the new secret.");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(within(confirmation).getByRole("button", { name: "Cancel" }));
      expect(preview.getByText("Configured")).toBeVisible();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0][0]).toBe("/__nanobot_components");
    }
  });

  it("renders the library bento grid by default and navigates to detail view and back", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    renderGallery();
    expect(await screen.findByRole("heading", { name: "Open-source UI components for AI agents, channels, and workbenches." })).toBeVisible();
    await user.click(screen.getByRole("button", { name: /^Category:/ }));
    await user.click(await screen.findByRole("menuitemradio", { name: /^Foundations/ }));
    expect(screen.getByRole("button", { name: "Category: Foundations" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Buttons" }));
    expect(window.location.hash).toContain("button.tsx");
    expect(await screen.findByRole("heading", { name: "Buttons", level: 2 })).toBeVisible();

    const breadcrumbs = screen.getAllByRole("navigation", { name: "Component navigation" })[0];
    await user.click(within(breadcrumbs).getByRole("button", { name: "Library" }));
    expect(await screen.findByRole("heading", { name: "Open-source UI components for AI agents, channels, and workbenches." })).toBeVisible();
  });

  it("switches between preview and code tabs, resets preview state, and applies living visual styles", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    window.history.replaceState({}, "", `/gallery.html#${new URLSearchParams({ component: `${foundationPath}button.tsx` })}`);
    renderGallery();
    await screen.findByRole("heading", { name: "Buttons", level: 2 });

    await user.click(screen.getByRole("button", { name: "destructive" }));
    expect(screen.getByText("Button clicks: 1")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Reset preview" }));
    expect(screen.getByText("Button clicks: 0")).toBeVisible();

    await user.click(screen.getByRole("tab", { name: "Code" }));
    expect(screen.getByRole("region", { name: "Source code" })).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Previews" }));
    expect(screen.getByRole("region", { name: "Component preview" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: /Style:/ }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Paper" }));
    expect(document.documentElement.dataset.themeStyle).toBe("paper");

    await user.click(screen.getByRole("button", { name: /Style:/ }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Clean" }));
    expect(document.documentElement.dataset.themeStyle).toBeUndefined();
  });

  it("classifies every module into 2-level taxonomy, labels channel indices cleanly, and filters from the sidebar tree", async () => {
    for (const item of inventory) {
      const { domain, subcategory } = classifyComponent(item);
      expect(DOMAIN_ORDER).toContain(domain);
      expect(DOMAIN_SUBCATEGORIES[domain]).toContain(subcategory);
      expect(formatModuleLeafName(item)).not.toBe("index");
    }

    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    renderGallery();
    await screen.findByRole("heading", { name: "Open-source UI components for AI agents, channels, and workbenches." });

    // Collapse all domains into a 7-item outline and expand again.
    await user.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(screen.queryByRole("link", { name: /toggle-button/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Expand all" }));
    expect(screen.getByRole("link", { name: /toggle-button/ })).toBeVisible();

    // Filter the Library Bento Grid directly by clicking a subcategory in the sidebar tree.
    await user.click(screen.getByRole("button", { name: "Diffs & Trajectory" }));
    expect(screen.getByRole("button", { name: "Category: Diffs & Trajectory" })).toBeVisible();
    expect(screen.getByRole("button", { name: "File edits" })).toBeVisible();

    // Searching by subcategory keyword expands matching branches even when collapsed.
    await user.click(screen.getByRole("button", { name: "Collapse all" }));
    const searchbox = screen.getByRole("searchbox", { name: "Search components" });
    await user.type(searchbox, "telegram");
    expect(screen.getByRole("link", { name: /^telegram\b/ })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(searchbox).toHaveValue("");
  });

  it("enforces gallery cleanliness invariants: only component modules and zero orphan components", () => {
    expect(inventory.length).toBeGreaterThan(0);

    for (const item of inventory) {
      const hasComponentExport = item.exports.some((name) => name === "default" || /^[A-Z]/.test(name));
      expect(
        hasComponentExport,
        `Non-component module indexed in gallery: ${item.path} (exports: ${item.exports.join(", ")})`,
      ).toBe(true);
      expect(
        item.usedBy.length,
        `Orphan component unused by production: ${item.path}`,
      ).toBeGreaterThan(0);
    }

    const indexedPaths = new Set(inventory.map((item) => item.path));
    for (const excluded of [
      "webui/src/components/thread/useThreadGoal.tsx",
      "webui/src/components/thread/useComposerPalette.tsx",
      "webui/src/components/SelectionInk.tsx",
      "webui/src/icons/factory.tsx",
    ]) {
      expect(indexedPaths.has(excluded), `Excluded helper should not be indexed: ${excluded}`).toBe(false);
    }
  });

  it("replaces the obsolete flat Agent activity preview with the git-graph Agent trajectory preview", async () => {
    expect(examples.some((example) => example.title === "controls.activity.title")).toBe(false);
    expect(i18n.getResource("en", "gallery", "controls.activity")).toBeUndefined();
    expect(i18n.getResource("en", "gallery", "previews.channelHelp.open")).toBeUndefined();

    const clusterExample = examples.find((example) => example.title === "previews.cluster.title");
    expect(clusterExample?.files).toEqual(expect.arrayContaining([
      "webui/src/components/thread/AgentActivityCluster.tsx",
      "webui/src/components/thread/activity/TrajectoryTimeline.tsx",
      "webui/src/components/thread/activity/TrajectoryGraphRail.tsx",
      "webui/src/components/thread/activity/TrajectoryMiniGraph.tsx",
      "webui/src/components/thread/activity/TrajectoryScrollRail.tsx",
    ]));

    const source = "webui/src/components/thread/AgentActivityCluster.tsx";
    window.history.replaceState({}, "", `/gallery.html#${new URLSearchParams({ component: source })}`);
    renderGallery();

    expect(await screen.findByRole("heading", { name: "Agent trajectory", level: 2 })).toBeVisible();
    const previewRegion = screen.getByRole("region", { name: "Component preview" });
    const preview = within(previewRegion);
    const miniGraph = previewRegion.querySelector('svg[data-icon="trajectory-mini-graph"]');
    expect(miniGraph).not.toBeNull();
    expect(miniGraph?.querySelector('path[stroke="var(--traj-branch-1)"]')).not.toBeNull();
    const activityContent = preview.getByTestId("agent-activity-content");
    expect(activityContent).toBeVisible();
    expect(activityContent.querySelectorAll("[data-trajectory-anchor]").length).toBeGreaterThanOrEqual(4);
    expect(preview.getByTestId("trajectory-reasoning-row")).toBeVisible();
    expect(preview.getAllByTestId("trajectory-subagent-row").length).toBeGreaterThanOrEqual(2);
    expect(preview.getByTestId("trajectory-terminal-toggle")).toBeVisible();
    expect(preview.getByTestId("activity-file-reference")).toHaveTextContent("TrajectoryGraphRail.tsx");
    expect(preview.getByTestId("activity-diff-pair")).toBeVisible();

    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    await user.click(preview.getByRole("combobox", { name: "Trajectory state" }));
    await user.click(await screen.findByRole("option", { name: "running" }));
    expect(preview.getByTestId("agent-activity-content")).toBeVisible();
    expect(previewRegion.querySelector('svg[data-icon="trajectory-mini-graph"]')).not.toBeNull();
  });

  it("resolves dev middleware and static GitHub Pages inventory URLs cleanly", () => {
    expect(normalizeGalleryBasePath(undefined)).toBe("/");
    expect(normalizeGalleryBasePath("/")).toBe("/");
    expect(normalizeGalleryBasePath("///")).toBe("/");
    expect(normalizeGalleryBasePath("nanobot")).toBe("/nanobot/");
    expect(normalizeGalleryBasePath("/nanobot")).toBe("/nanobot/");
    expect(normalizeGalleryBasePath("/nanobot/")).toBe("/nanobot/");

    expect(galleryInventoryUrl(true, "/")).toBe("/__nanobot_components");
    expect(galleryInventoryUrl(true, "/nanobot/")).toBe("/__nanobot_components");
    expect(galleryInventoryUrl(false, "/")).toBe("/components-inventory.json");
    expect(galleryInventoryUrl(false, "/nanobot/")).toBe("/nanobot/components-inventory.json");
  });

  it("caches the dev gallery inventory until watched source files change", () => {
    const repo = mkdtempSync(join(tmpdir(), "nanobot-gallery-plugin-"));
    try {
      const componentFile = join(repo, "webui/src/components/ui/sample.tsx");
      const ignoredTestFile = join(repo, "webui/src/tests/ignored.tsx");
      mkdirSync(join(repo, "webui/src/components/ui"), { recursive: true });
      mkdirSync(join(repo, "webui/src/tests"), { recursive: true });
      mkdirSync(join(repo, "nanobot/channels"), { recursive: true });
      writeFileSync(componentFile, "export function Sample() { return 'initial'; }\n", "utf8");
      writeFileSync(ignoredTestFile, "export const ignored = true;\n", "utf8");

      const listeners = new Map<string, Array<(file: string) => void>>();
      let handler: ((request: unknown, response: {
        statusCode?: number;
        setHeader: (name: string, value: string) => void;
        end: (body: string) => void;
      }) => void) | undefined;

      const plugin = componentGallery(repo);
      const configure = typeof plugin.configureServer === "function"
        ? plugin.configureServer
        : plugin.configureServer?.handler;
      configure?.call({} as never, {
        config: { logger: { error: vi.fn() } },
        watcher: {
          on: (event: string, listener: (file: string) => void) => {
            const existing = listeners.get(event) ?? [];
            existing.push(listener);
            listeners.set(event, existing);
          },
        },
        middlewares: {
          use: (route: string, fn: typeof handler) => {
            if (route === "/__nanobot_components") handler = fn;
          },
        },
      } as unknown as ViteDevServer);

      expect(handler).toBeDefined();
      const requestInventory = () => {
        let body = "";
        handler!({}, { setHeader: () => {}, end: (chunk: string) => { body = chunk; } });
        return JSON.parse(body) as Array<{ path: string; source: string }>;
      };

      expect(requestInventory()[0]?.source).toContain("initial");

      writeFileSync(componentFile, "export function Sample() { return 'updated'; }\n", "utf8");
      expect(requestInventory()[0]?.source).toContain("initial");

      for (const listener of listeners.get("change") ?? []) {
        listener(join(repo, "README.md"));
        listener(ignoredTestFile);
      }
      expect(requestInventory()[0]?.source).toContain("initial");

      for (const listener of listeners.get("change") ?? []) {
        listener(componentFile);
      }
      expect(requestInventory()[0]?.source).toContain("updated");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("gallery-i18n", () => {
  type Copy = { [key: string]: string | Copy };
  const bundles = import.meta.glob<{ default: Copy }>("../dev/gallery/locales/*/*.json", { eager: true });

  function strings(copy: Copy, prefix = ""): Record<string, string> {
    return Object.fromEntries(Object.entries(copy).flatMap(([key, value]) => {
      const path = prefix ? `${prefix}.${key}` : key;
      return typeof value === "string" ? [[path, value]] : Object.entries(strings(value, path));
    }));
  }

  function placeholders(text: string): string[] {
    return (text.match(/{{\s*[^{}]+\s*}}/g) ?? []).sort();
  }

  beforeAll(initializeGalleryI18n);

  it("provides complete gallery copy and interpolation variables in every supported locale", () => {
    for (const domain of ["ui", "controls", "previews"]) {
      const english = strings(bundles[`../dev/gallery/locales/${domain}/en.json`].default);
      for (const { code } of supportedLocales) {
        const copy = strings(bundles[`../dev/gallery/locales/${domain}/${code}.json`].default);
        expect(Object.keys(copy).sort(), `${domain}/${code}`).toEqual(Object.keys(english).sort());
        for (const [key, text] of Object.entries(copy)) {
          expect(text.trim(), `${domain}/${code}/${key}`).not.toBe("");
          expect(placeholders(text), `${domain}/${code}/${key}`).toEqual(placeholders(english[key]));
          expect(i18n.getResource(code, "gallery", `${domain}.${key}`)).toBe(text);
        }
      }
    }
  });

  it("resolves every example's title and usage notes directly from each locale", () => {
    for (const { code } of supportedLocales) {
      for (const example of examples) {
        for (const key of [example.title, example.description, example.options]) {
          expect(i18n.getResource(code, "gallery", key), `${code}/${key}`).toBeTypeOf("string");
        }
      }
    }
  });
});

describe("gallery-language", () => {
  const inventory = componentInventory(resolve(cwd(), ".."));

  beforeAll(initializeGalleryI18n);
  beforeEach(() => {
    window.history.replaceState({}, "", "/gallery.html#component=webui%2Fsrc%2Fcomponents%2Fui%2Finput.tsx");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  async function chooseChinese() {
    await act(async () => { await setAppLanguage("zh-CN"); });
  }

  it("switches the gallery interface and sample controls without replacing the active draft", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => inventory });
    vi.stubGlobal("fetch", fetch);
    render(<Gallery />);
    expect(await screen.findByRole("heading", { name: "Component gallery" })).toBeVisible();
    const preview = within(await screen.findByRole("region", { name: "Component preview" }));
    const input = preview.getAllByRole("textbox")[0];
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).type(input, "Keep this draft 中文");
    const hash = window.location.hash;

    await chooseChinese();

    expect(await screen.findByRole("heading", { name: "组件图鉴" })).toBeVisible();
    expect(screen.getByRole("searchbox", { name: "搜索组件" })).toBeVisible();
    expect(screen.getByRole("button", { name: "刷新目录" })).toBeVisible();
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue("Keep this draft 中文");
    expect(input).toHaveAccessibleName(/[\u4e00-\u9fff]/);
    expect(window.location.hash).toBe(hash);
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(localStorage.getItem("nanobot.locale")).toBe("zh-CN");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("translates a visible inventory failure without retrying or losing search input", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal("fetch", fetch);
    render(<Gallery />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the inventory");
    const search = screen.getByRole("searchbox", { name: "Search components" });
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).type(search, "ThreadComposer");

    await chooseChinese();

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("无法加载组件目录"));
    expect(search).toHaveValue("ThreadComposer");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the visible assistant identity when translating existing interaction feedback", async () => {
    const source = "nanobot/channels/feishu/webui/FeishuAssistantsPanelView.tsx";
    window.history.replaceState({}, "", `/gallery.html#${new URLSearchParams({ component: source })}`);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => inventory }));
    render(<Gallery />);
    const preview = within(await screen.findByRole("region", { name: "Component preview" }));
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("switch", { name: "Support assistant assistant" }));
    expect(await preview.findByText("Support assistant: off")).toBeVisible();

    await chooseChinese();

    expect(preview.getByText("Support assistant：已关闭")).toBeVisible();
  });

  it("quietly keeps Preview selection and translates update feedback without executing an update", async () => {
    const source = "webui/src/components/settings/overview/VersionCheckRowView.tsx";
    window.history.replaceState({}, "", `/gallery.html#${new URLSearchParams({ component: source })}`);
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => inventory });
    vi.stubGlobal("fetch", fetch);
    render(<Gallery />);
    const preview = within(await screen.findByRole("region", { name: "Component preview" }));
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("combobox", { name: "Version state" }));
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(await screen.findByRole("option", { name: "preview" }));
    const toggle = preview.getByRole("switch", { name: "Receive preview updates" });
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(toggle);
    expect(toggle).toBeChecked();
    expect(preview.queryByText("Sample preference saved; nothing will be installed or restarted.")).toBeNull();
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(preview.getByRole("button", { name: "Update" }));
    expect(preview.getByText("Update review selected; this preview does not install or restart anything.")).toBeVisible();

    await chooseChinese();

    expect(preview.getByText("已选择查看更新；组件预览不会安装或重启。")).toBeVisible();
    expect(toggle).toBeChecked();
    expect(preview.getByText("v0.3.7.dev2026101501")).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
