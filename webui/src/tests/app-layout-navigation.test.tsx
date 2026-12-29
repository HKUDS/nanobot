import { scenario, connectSpy, requestMutationSpy, updateActiveDialogueSpy, getTopBar, clickTopBarMenuItem, mockFetchRoutes, baseSettingsPayload, resetAppScenario, openTopBarGlobalMenu } from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_TRANSCRIPTION_SETTINGS } from "@/components/settings/capabilities/TranscriptionSettings";
import App from "@/App";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { openOverview } from "./open-overview";

describe("App layout", () => {
  it("navigates Settings sections, restores URL hashes, handles retired URLs, timezone display, and blank start return", async () => {
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/version-check": { updateAvailable: null },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Settings/);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      const nav = await screen.findByRole("navigation", { name: "Settings sections" });
      for (const name of ["Overview", "Appearance", "Models", "Capabilities", "System", "Advanced", "About"]) {
        expect(within(nav).getByRole("button", { name })).toBeInTheDocument();
      }
      fireEvent.click(within(nav).getByRole("button", { name: "Appearance" }));
      expect(await screen.findByRole("spinbutton", { name: "Custom text size" })).toBeInTheDocument();
      fireEvent.click(within(nav).getByRole("button", { name: "Models" }));
      expect(await screen.findByText("Model presets")).toBeInTheDocument();
      fireEvent.click(within(nav).getByRole("button", { name: "Capabilities" }));
      expect(screen.getByRole("switch", { name: "Image generation" })).toBeInTheDocument();
      fireEvent.click(within(nav).getByRole("button", { name: "About" }));
      expect(await screen.findByText("You're up to date")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
    }

    await resetAppScenario();
    {
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      window.history.replaceState(null, "", "/#/settings?section=voice");

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect(await screen.findByRole("dialog", { name: "Transcription" })).toBeInTheDocument();
      expect(window.location.hash).toBe("#/settings?section=voice");
    }

    await resetAppScenario();
    {
      const initialSettings = baseSettingsPayload();
      mockFetchRoutes({
        "/api/settings": initialSettings,
      });
      window.history.replaceState(null, "", "/#/settings?section=runtime");

      render(<App />);

      expect(await screen.findByText("UTC")).toBeInTheDocument();
      expect(
        requestMutationSpy.mock.calls.some(([action]) => action === "settings.agent.update"),
      ).toBe(false);
      expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
      const systemSection = screen.getByRole("heading", { name: "System" }).closest("section");
      expect(systemSection).not.toBeNull();
      const system = within(systemSection as HTMLElement);
      expect(system.getByText("Timezone")).toBeInTheDocument();
      expect(within(screen.getByRole("complementary")).getByRole("button", { name: "Restart" })).toBeInTheDocument();
    }

    await resetAppScenario();
    {
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      window.history.replaceState(null, "", "/#/settings?section=files");

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Overview" })).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Settings/);
      expect(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).toBeInTheDocument();
      expect(window.location.hash).toBe("#/settings");

      const settingsNav = screen.getByRole("navigation", { name: "Settings sections" });
      const overviewButton = within(settingsNav).getByRole("button", {
        name: "Overview",
      });
      const modelsButton = within(settingsNav).getByRole("button", {
        name: "Models",
      });
      const settingsHighlight = within(settingsNav).getByTestId(
        "settings-selection-highlight",
      );

      expect(overviewButton).toHaveAttribute("aria-current", "page");
      expect(overviewButton).not.toHaveClass("bg-sidebar-accent");
      expect(overviewButton).toHaveClass("transition-[color,background-color]");
      expect(settingsHighlight).toHaveAttribute("data-active-id", "overview");

      fireEvent.click(modelsButton);

      expect(await screen.findByText("Model presets")).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Models" })).not.toBeInTheDocument();
      expect(window.location.hash).toBe("#/settings?section=models");
      expect(modelsButton).toHaveAttribute("aria-current", "page");
      expect(settingsHighlight).toHaveAttribute("data-active-id", "models");

      const voiceButton = within(settingsNav).getByRole("button", {
        name: "Capabilities",
      });
      fireEvent.click(voiceButton);

      expect(await screen.findByRole("switch", { name: "Transcription" })).toBeInTheDocument();
      expect(window.location.hash).toBe("#/settings?section=capabilities");
      expect(voiceButton).toHaveAttribute("aria-current", "page");
      expect(settingsHighlight).toHaveAttribute("data-active-id", "capabilities");
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "First chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Second chat",
        },
      ];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          if (String(input) === "/api/settings") {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                agent: {
                  model: "openai/gpt-4o",
                  provider: "openai",
                  resolved_provider: "openai",
                  has_api_key: true,
                  model_preset: "default",
                  max_tokens: 8192,
                  context_window_tokens: 65536,
                  temperature: 0.1,
                  reasoning_effort: null,
                  timezone: "UTC",
                  tool_hint_max_length: 40,
                },
                model_presets: [
                  {
                    name: "default",
                    active: true,
                    is_default: true,
                    model: "openai/gpt-4o",
                    provider: "openai",
                    max_tokens: 8192,
                    context_window_tokens: 65536,
                    temperature: 0.1,
                    reasoning_effort: null,
                  },
                ],
                providers: [{ name: "openai", label: "OpenAI", configured: true }],
                web_search: {
                  provider: "duckduckgo",
                  api_key_hint: null,
                  base_url: null,
                  max_results: 5,
                  timeout: 30,
                  providers: [
                    { name: "duckduckgo", label: "DuckDuckGo", credential: "none" },
                    { name: "brave", label: "Brave Search", credential: "api_key" },
                  ],
                },
                web: {
                  enable: true,
                  use_proxy: false,
                  user_agent: null,
                  search: { max_results: 5, timeout: 30 },
                  fetch: { use_jina_reader: true },
                },
                image_generation: {
                  enabled: false,
                  provider: "openrouter",
                  provider_configured: false,
                  model: "openai/gpt-5.4-image-2",
                  default_aspect_ratio: "1:1",
                  default_image_size: "1K",
                  max_images_per_turn: 4,
                  save_dir: "generated",
                  providers: [
                    {
                      name: "openrouter",
                      label: "OpenRouter",
                      configured: false,
                      api_key_hint: null,
                      api_base: null,
                      default_api_base: "https://openrouter.ai/api/v1",
                    },
                  ],
                },
                runtime: {
                  config_path: "/tmp/config.json",
                  workspace_path: "/tmp/workspace",
                  gateway_host: "127.0.0.1",
                  gateway_port: 18790,
                  dream: {
                    schedule: "every 2h",
                  },
                },
                advanced: {
                  restrict_to_workspace: false,
                  webui_allow_local_service_access: true,
                  webui_default_access_mode: "default",
                  private_service_protection_enabled: true,
                  ssrf_whitelist_count: 0,
                  mcp_server_count: 0,
                  exec_enabled: true,
                  exec_sandbox: null,
                  exec_path_prepend_set: false,
                  exec_path_append_set: false,
                },
                requires_restart: false,
              }),
            };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        }),
      );

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      expect(within(topBar).queryByTestId("topbar-new-chat-button")).not.toBeInTheDocument();
      await waitFor(() => expect(document.title).toBe("nanobot"));

      await clickTopBarMenuItem(/^Settings/, topBar);
      expect(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).toBeInTheDocument();
      expect(within(topBar).getByTestId("topbar-new-chat-button")).toBeInTheDocument();
      fireEvent.click(within(topBar).getByTestId("topbar-back-to-chat"));

      await waitFor(() => expect(window.location.hash).toBe("#/overview"));
      expect(await screen.findByTestId("mission-control-view")).toBeInTheDocument();
    }
  }, 25_000);

  it("completes settings and channel drafts across history navigation and retains capability drafts", async () => {
    for (const saved of [true, false]) {
      await resetAppScenario();
      const payload = { ...baseSettingsPayload(), transcription: { ...DEFAULT_TRANSCRIPTION_SETTINGS, language: "en" } };
      mockFetchRoutes({ "/api/settings": payload });
      let resolveSave!: (value: unknown) => void;
      let rejectSave!: (error: Error) => void;
      requestMutationSpy.mockImplementationOnce(() => new Promise((resolve, reject) => { resolveSave = resolve; rejectSave = reject; }));
      window.history.replaceState(null, "", "/#/settings?section=voice");
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      const language = await screen.findByPlaceholderText("Auto");
      fireEvent.focus(language);
      fireEvent.change(language, { target: { value: "ja" } });
      expect(requestMutationSpy).not.toHaveBeenCalled();
      act(() => {
        window.history.replaceState(null, "", "/#/settings?section=models");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await waitFor(() => expect(requestMutationSpy).toHaveBeenCalledWith(
        "settings.transcription.update", expect.objectContaining({ language: "ja" }), 20_000,
      ));
      expect(window.location.hash).toBe("#/settings?section=voice");
      expect(language).toHaveValue("ja");
      await act(async () => {
        if (saved) resolveSave({ ...payload, transcription: { ...payload.transcription, language: "ja" } });
        else rejectSave(new Error("Save failed"));
      });
      if (saved) {
        await waitFor(() => expect(window.location.hash).toBe("#/settings?section=models"));
        expect(await screen.findByText("Model presets")).toBeInTheDocument();
      } else {
        expect(window.location.hash).toBe("#/settings?section=voice");
        expect(language).toHaveValue("ja");
        expect(await screen.findByText("Save failed")).toBeVisible();
      }
    }

    await resetAppScenario();
    {
      const payload = {
        ...baseSettingsPayload(),
        providers: [{ name: "groq", label: "Groq", configured: false }],
        transcription: { ...DEFAULT_TRANSCRIPTION_SETTINGS, language: "en" },
      };
      mockFetchRoutes({ "/api/settings": payload });
      requestMutationSpy.mockRejectedValueOnce(new Error("Save failed"));
      requestMutationSpy.mockResolvedValueOnce({ ...payload, transcription: { ...payload.transcription, language: "ja" } });
      window.history.replaceState(null, "", "/#/settings?section=voice");
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      const language = await screen.findByPlaceholderText("Auto");
      fireEvent.focus(language);
      fireEvent.change(language, { target: { value: "ja" } });
      fireEvent.click(screen.getByRole("button", { name: "Configure provider" }));
      await waitFor(() => expect(requestMutationSpy).toHaveBeenCalledWith(
        "settings.transcription.update", expect.objectContaining({ language: "ja" }), 20_000,
      ));
      const guard = await screen.findByRole("dialog", { name: "Unsaved changes" });
      expect(window.location.hash).toBe("#/settings?section=voice");
      fireEvent.click(within(guard).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).not.toBeInTheDocument());
      expect(screen.getByPlaceholderText("Auto")).toHaveValue("ja");

      fireEvent.click(screen.getByRole("button", { name: "Configure provider" }));
      await waitFor(() => expect(window.location.hash).toBe("#/settings?section=models"));
      const groqDialog = await screen.findByRole("dialog", { name: "Groq" });
      expect(groqDialog).toBeInTheDocument();
      fireEvent.click(within(groqDialog).getByRole("button", { name: "Close" }));
      expect(await screen.findByText("Model presets")).toBeInTheDocument();
    }

    for (const saved of [true, false]) {
      await resetAppScenario();
      const feature = {
        name: "email", display_name: "Email", type: "channel", webui: "webui/index.ts", enabled: false,
        configured: true, installed: true, requires_dependencies: false, ready: false, status: "not_enabled",
        install_supported: true, requires_restart: false, configured_fields: ["channels.email.imapHost"],
        config_values: { "channels.email.imapHost": "imap.example.test" },
        setup: { fields: [{ key: "channels.email.imapHost", field: "imapHost", kind: "string", required: true, choices: [] }], requirements: [] },
      };
      mockFetchRoutes({ "/api/settings": baseSettingsPayload(),
        "/api/settings/nanobot-features": { features: [feature], enabled_count: 0 } });
      let resolveSave!: (value: unknown) => void;
      let rejectSave!: (error: Error) => void;
      requestMutationSpy.mockImplementationOnce(() => new Promise((resolve, reject) => { resolveSave = resolve; rejectSave = reject; }));
      window.history.replaceState(null, "", "/#/channels");
      render(<App />);
      await act(async () => {
        await import("@/components/settings/SettingsView");
        await import("@/components/settings/channels/ChannelSetupPanel");
      });
      fireEvent.click(await screen.findByRole("button", { name: "View Email settings" }));
      const host = await screen.findByLabelText("IMAP host");
      fireEvent.focus(host);
      fireEvent.change(host, { target: { value: "imap.changed.test" } });
      act(() => {
        window.history.replaceState(null, "", "/#/new");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await waitFor(() => expect(requestMutationSpy).toHaveBeenCalledWith(
        "settings.channel.configure", expect.objectContaining({ name: "email", values: { "channels.email.imapHost": "imap.changed.test" } }), 150_000,
      ));
      expect(window.location.hash).toBe("#/apps?section=channels");
      expect(host).toHaveValue("imap.changed.test");
      await act(async () => {
        if (saved) resolveSave({ name: "email", saved: true, saved_keys: ["channels.email.imapHost"] });
        else rejectSave(new Error("Save failed"));
      });
      if (saved) {
        await waitFor(() => expect(window.location.hash).toBe("#/new"));
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      } else {
        expect(window.location.hash).toBe("#/apps?section=channels");
        expect(host).toHaveValue("imap.changed.test");
        expect(await screen.findByText("Save failed")).toBeVisible();
      }
    }

    await resetAppScenario();
    {
      await import("@/components/session/MissionControlView");
      scenario.mockSessions = [{
        key: "websocket:chat-a",
        channel: "websocket",
        chatId: "chat-a",
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        preview: "Chat A",
      }];
      window.history.replaceState(null, "", "#/chat/websocket%3Achat-a");
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());

      const descriptor = Object.getOwnPropertyDescriptor(document, "startViewTransition");
      const skipSpies: ReturnType<typeof vi.fn>[] = [];
      const captures: (() => void)[] = [];
      const startTransition = vi.fn((update: () => void) => {
        const skipTransition = vi.fn();
        skipSpies.push(skipTransition);
        const finished = new Promise<void>((resolve) => {
          captures.push(() => { update(); resolve(); });
        });
        return { ready: finished, finished, skipTransition };
      });
      Object.defineProperty(document, "startViewTransition", { configurable: true, value: startTransition });
      try {
        act(() => {
          window.history.replaceState(null, "", "#/overview");
          window.dispatchEvent(new PopStateEvent("popstate"));
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });
        expect(startTransition).toHaveBeenCalledTimes(1);
        expect(document.documentElement).toHaveAttribute("data-session-transition", "");
        expect(document.documentElement).not.toHaveAttribute("data-shell-transition");
        expect(skipSpies[0]).not.toHaveBeenCalled();
        while (captures.length) await act(async () => { captures.shift()!(); });
        expect(await screen.findByTestId("mission-control-view")).toBeInTheDocument();

        startTransition.mockClear();
        act(() => {
          window.history.replaceState(null, "", "#/new");
          window.dispatchEvent(new PopStateEvent("popstate"));
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });
        expect(startTransition).not.toHaveBeenCalled();
        expect(screen.getByTestId("mission-control-view")).toBeInTheDocument();

        updateActiveDialogueSpy.mockClear();
        startTransition.mockClear();
        act(() => {
          window.history.replaceState(null, "", "#/chat/websocket%3Achat-a");
          window.dispatchEvent(new PopStateEvent("popstate"));
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });
        expect(startTransition).toHaveBeenCalledTimes(1);
        expect(document.documentElement).toHaveAttribute("data-session-transition", "");
        expect(document.documentElement).not.toHaveAttribute("data-shell-transition");
        while (captures.length) await act(async () => { captures.shift()!(); });
        expect(updateActiveDialogueSpy).toHaveBeenCalledTimes(1);
      } finally {
        while (captures.length) await act(async () => { captures.shift()!(); });
        if (descriptor) Object.defineProperty(document, "startViewTransition", descriptor);
        else Reflect.deleteProperty(document, "startViewTransition");
      }
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [{
        key: "websocket:chat-a",
        channel: "websocket",
        chatId: "chat-a",
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        preview: "Chat A",
      }];
      mockFetchRoutes({
        "/api/settings": {
          ...baseSettingsPayload(),
          runtime_config: {
            "gateway.host": "127.0.0.1",
            "gateway.port": 18790,
          },
        },
      });
      window.history.replaceState(null, "", "#/settings?section=advanced");
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      const portInput = await screen.findByRole("spinbutton", { name: "Gateway port" });
      fireEvent.change(portInput, { target: { value: "18799" } });

      const pushSpy = vi.spyOn(window.history, "pushState");
      const replaceSpy = vi.spyOn(window.history, "replaceState");
      try {
        window.history.replaceState(null, "", "#/chat/websocket%3Achat-a");
        pushSpy.mockClear();
        replaceSpy.mockClear();

        act(() => {
          window.dispatchEvent(new PopStateEvent("popstate"));
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });

        const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
        expect(window.location.hash).toBe("#/settings?section=advanced");
        expect(pushSpy).toHaveBeenCalledTimes(1);
        expect(replaceSpy).not.toHaveBeenCalled();

        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).not.toBeInTheDocument());
        expect(window.location.hash).toBe("#/settings?section=advanced");
      } finally {
        pushSpy.mockRestore();
        replaceSpy.mockRestore();
      }
    }
  }, 25_000);
});

describe("App layout", () => {
  it("enforces desktop settings layout, single load, attachment errors, and first-run model setup", async () => {
    {
      scenario.mockSessions = [{
        key: "websocket:chat-a",
        channel: "websocket",
        chatId: "chat-a",
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        preview: "First chat",
      }];
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("1024px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
        removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      const { container } = render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());

      const main = container.querySelector("main");
      expect(main).toBeInTheDocument();
      expect(main).not.toHaveAttribute("style");
      const topBar = getTopBar();
      expect(topBar).toBeInTheDocument();
      await openOverview();
      expect(main).not.toHaveAttribute("style");
    }

    await resetAppScenario();
    {
      window.location.hash = "#/settings";
      mockFetchRoutes({ "/api/settings": baseSettingsPayload(), "/api/settings/usage": { days: [] } });
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      expect(await screen.findByRole("navigation", { name: "Settings sections" })).toBeInTheDocument();
      expect(await screen.findByText("Token usage")).toBeInTheDocument();
      const reads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === "/api/settings");
      expect(reads()).toHaveLength(1);
      fireEvent.click(within(getTopBar()).getByTestId("topbar-back-to-chat"));
      await screen.findByRole("heading", { level: 1, name: "New topic" });
      expect(reads()).toHaveLength(1);
    }

    await resetAppScenario();
    {
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      const { container } = render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      const composer = await screen.findByRole("textbox", { name: /^Message / });
      const topBar = getTopBar();
      fireEvent.change(composer.closest("form")!.querySelector('input[type="file"]')!, {
        target: { files: [new File([], "empty.csv", { type: "text/csv" })] },
      });
      const notice = screen.getByText("Empty files cannot be attached");
      expect(notice).toBeVisible();
      await clickTopBarMenuItem(/^Settings/, topBar);
      await act(async () => { await import("@/components/settings/SettingsView"); });

      const settingsNav = screen.getByRole("navigation", { name: "Settings sections" });
      expect(settingsNav).toBeInTheDocument();
      expect(within(topBar).getByTestId("topbar-back-to-chat")).toBeInTheDocument();
      expect(within(container.querySelector("main")!).queryByRole("button", { name: "Back to chat" })).not.toBeInTheDocument();
      expect(container.querySelectorAll("main")).toHaveLength(1);

      fireEvent.click(within(topBar).getByTestId("topbar-back-to-chat"));
      await waitFor(() => expect(notice).toBeVisible());
      fireEvent.click(within(notice.closest("[data-toast-tone]") as HTMLElement).getByRole("button", { name: "Dismiss" }));
      expect(notice).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const base = baseSettingsPayload();
      mockFetchRoutes({
        "/api/settings": {
          ...base,
          agent: {
            ...base.agent,
            model: "",
            resolved_provider: "",
            has_api_key: false,
            model_preset: "",
          },
          model_presets: [],
          model_call_order: [],
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await user.click(await screen.findByRole("button", { name: "Set up model" }));

      expect(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Model presets" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Manage providers" }));
      expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Add provider" })).toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "Choose model" })).not.toBeInTheDocument();
    }
  }, 20_000);

  it("opens Apps catalog and preserves focus and independent searches across sections", async () => {
    {
      scenario.mockSessions = [{ key: "websocket:chat-a", channel: "websocket", chatId: "chat-a", createdAt: null, updatedAt: null, preview: "First chat" }];
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0 },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await within(topBar).findByRole("button", { name: "Switch host" });
      const menu = await openTopBarGlobalMenu(topBar);
      expect(within(menu).getByRole("menuitem", { name: /^Apps/ })).toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: /^Automations/ })).toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: /^Settings/ })).toBeInTheDocument();
      fireEvent.click(within(menu).getByRole("menuitem", { name: /^Apps/ }));
      await act(async () => { await import("@/components/settings/SettingsView"); });
      const sections = await screen.findByRole("group", { name: "Apps" });
      expect(within(sections).getAllByRole("button").map((button) => button.textContent)).toEqual(["Tools", "Skills", "Channels"]);
      expect(within(sections).getByRole("button", { name: "Tools" })).toHaveAttribute("aria-pressed", "true");
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0 },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/settings/nanobot-features": { features: [], enabled_count: 0 },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await clickTopBarMenuItem(/^Apps/, topBar);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      await screen.findByRole("button", { name: "Tools", pressed: true });
      const search = screen.getByLabelText("Search tools");
      fireEvent.change(search, { target: { value: "mcp" } });
      fireEvent.click(screen.getByRole("button", { name: "Channels" }));
      expect(await screen.findByRole("searchbox", { name: "Search channels" })).toBe(search);
      expect(search).toHaveValue("");
      expect(window.location.hash).toBe("#/apps?section=channels");
      expect(screen.getByRole("heading", { level: 1, name: "Channels" })).toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Channels");
      expect(document.title).toBe("Apps");
      fireEvent.change(search, { target: { value: "telegram" } });
      search.focus();

      act(() => {
        window.history.replaceState(window.history.state, "", "#/apps?section=skills");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(await screen.findByLabelText("Search installed skills")).toBe(search);
      expect(search).toHaveFocus();
      expect(search).toHaveValue("");
      fireEvent.click(screen.getByRole("button", { name: "Channels" }));
      expect(await screen.findByRole("searchbox", { name: "Search channels" })).toHaveValue("telegram");
      fireEvent.click(screen.getByRole("button", { name: "Tools" }));
      expect(await screen.findByLabelText("Search tools")).toHaveValue("mcp");
    }
  }, 15_000);

  it("resets Tools Ready filter and keeps Apps navigation stable across tab transitions", async () => {
    {
      const app = {
        name: "example", display_name: "Example App", category: "productivity", description: "Example",
        requires: "", source: "catalog", entry_point: "example", install_supported: true,
        installed: true, available: true, status: "installed", skill_installed: false,
      };
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [app], installed_count: 1 },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": { skills: [] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Apps/);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      expect(await screen.findByRole("heading", { name: "Example App" })).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "Ready only" })).toBeChecked();
      const types = within(screen.getByRole("radiogroup", { name: "Tool type" }));
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(types.getByRole("radio", { name: "MCP" }));
      expect(types.getByRole("radio", { name: "MCP" })).toBeChecked();
      fireEvent.click(screen.getByRole("button", { name: "Skills" }));
      expect(screen.getByRole("button", { name: "Skills" })).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(screen.getByRole("button", { name: "Tools" }));
      expect(await screen.findByRole("heading", { name: "Example App" })).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "Ready only" })).toBeChecked();
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0, catalog_updated_at: "2026-04-18" },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": { skills: [] },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await clickTopBarMenuItem(/^Apps/, topBar);

      expect(await screen.findByRole("heading", { name: "Apps" })).toBeInTheDocument();
      expect(topBar).toBeInTheDocument();
      expect(screen.queryByRole("navigation", { name: "Settings sections" })).not.toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Apps");
      expect(screen.getByTestId("settings-section-transition")).toHaveAttribute(
        "data-settings-section",
        "apps",
      );
      expect(screen.getByTestId("settings-section-transition")).toHaveClass(
        "zen-settings-section-enter",
      );
      expect(document.title).toBe("Apps");
      const sections = screen.getByRole("group", { name: "Apps" });
      fireEvent.click(within(sections).getByRole("button", { name: "Skills" }));

      expect(screen.getByRole("group", { name: "Apps" })).toBe(sections);
      expect(within(sections).getByRole("button", { name: "Skills" })).toHaveAttribute("aria-pressed", "true");
      expect(window.location.hash).toBe("#/apps?section=skills");
      expect(screen.getByRole("textbox", { name: "Search installed skills" })).toBeVisible();
      await waitFor(() => {
        expect(screen.getByTestId("settings-section-transition")).toHaveAttribute(
          "data-settings-section",
          "skills",
        );
      });
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Skills");
      expect(screen.getByRole("heading", { level: 1, name: "Skills" })).toBeInTheDocument();
      expect(document.title).toBe("Apps");
    }
  }, 15_000);
});

describe("App layout", () => {
  it("manages Skills list, details, toggle, custom deletion, and marketplace install", async () => {
    {
      const longSkillDescription = [
        "Work with GitHub repositories, issues, pull requests, releases, workflows,",
        "and code search through the GitHub CLI.",
        "Use this skill for repository maintenance, review automation, release preparation,",
        "and other GitHub workflows that need authenticated command-line access.",
      ].join(" ");
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0, catalog_updated_at: "2026-04-18" },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": {
          skills: [
            {
              name: "cron",
              description: "Schedule reminders.",
              source: "builtin",
              enabled: true,
              deletable: false,
              available: true,
            },
            {
              name: "github",
              description: "Work with GitHub.",
              source: "builtin",
              enabled: true,
              deletable: false,
              available: false,
              unavailable_reason: "CLI: gh",
            },
            {
              name: "custom-skill",
              description: "A workspace skill.",
              source: "workspace",
              enabled: true,
              deletable: true,
              available: true,
            },
          ],
        },
        "/api/webui/skills/github": {
          name: "github",
          description: longSkillDescription,
          source: "builtin",
          enabled: true,
          deletable: false,
          available: false,
          unavailable_reason: "CLI: gh",
          requirements: {
            bins: ["gh"],
            env: [],
            missing_bins: ["gh"],
            missing_env: [],
          },
          install_options: [{
            id: "brew",
            kind: "brew",
            label: "Install GitHub CLI (brew)",
            command: "brew install gh",
          }],
          raw_markdown: "---\nname: github\n---\nUse GitHub CLI.",
        },
      });
      requestMutationSpy.mockResolvedValueOnce({
        skills: [
          {
            name: "cron",
            description: "Schedule reminders.",
            source: "builtin",
            enabled: true,
            deletable: false,
            available: true,
          },
          {
            name: "github",
            description: "Work with GitHub.",
            source: "builtin",
            enabled: false,
            deletable: false,
            available: false,
            unavailable_reason: "CLI: gh",
          },
          {
            name: "custom-skill",
            description: "A workspace skill.",
            source: "workspace",
            enabled: true,
            deletable: true,
            available: true,
          },
        ],
        last_action: { name: "github", enabled: false, deleted: false },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await clickTopBarMenuItem(/^Apps/, topBar);
      fireEvent.click(await screen.findByRole("button", { name: "Skills" }));

      expect(await screen.findByRole("button", { name: "Skills" })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("textbox", { name: "Search installed skills" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Custom" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Built-in" })).toBeInTheDocument();
      expect(screen.getByText("cron")).toBeInTheDocument();
      expect(screen.getByText("github")).toBeInTheDocument();
      expect(screen.getByText("Needs setup")).toBeInTheDocument();
      expect(topBar).toBeInTheDocument();
      expect(screen.queryByRole("navigation", { name: "Settings sections" })).not.toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Skills");
      expect(screen.getByRole("heading", { level: 1, name: "Skills" })).toBeInTheDocument();
      expect(document.title).toBe("Apps");

      fireEvent.click(within(topBar).getByTestId("topbar-back-to-chat"));
      expect(await screen.findByRole("heading", { level: 1, name: "New topic" })).toBeInTheDocument();

      await clickTopBarMenuItem(/^Skills/, topBar);
      expect(await screen.findByRole("button", { name: "Skills" })).toHaveAttribute("aria-pressed", "true");

      fireEvent.click(screen.getByRole("button", { name: "Open details for github" }));

      expect(await screen.findByRole("heading", { name: "github" })).toBeInTheDocument();
      const showMore = await screen.findByRole("button", { name: "Show more" });
      expect(showMore).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(showMore);
      expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      expect(screen.getByText("Setup required")).toBeInTheDocument();
      expect(screen.getByText("brew install gh")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
      fireEvent.click(screen.getByText("Skill instructions"));
      expect(screen.getByText(/Use GitHub CLI/)).toBeInTheDocument();
      const enabledSwitch = screen.getByRole("switch", { name: "Disable github" });
      expect(enabledSwitch).toHaveAttribute("aria-checked", "true");
      expect(enabledSwitch).toHaveClass("h-5", "w-9", "bg-foreground");
      fireEvent.click(enabledSwitch);
      await waitFor(() => {
        expect(screen.getByRole("switch", { name: "Enable github" })).toHaveAttribute(
          "aria-checked",
          "false",
        );
      });
      expect(screen.getByRole("switch", { name: "Enable github" })).toHaveClass("h-5", "w-9", "bg-muted-foreground/25");
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0, catalog_updated_at: "2026-04-18" },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": {
          skills: [
            {
              name: "custom-skill",
              description: "A workspace skill.",
              source: "workspace",
              enabled: true,
              deletable: true,
              available: true,
            },
          ],
        },
        "/api/webui/skills/custom-skill": {
          name: "custom-skill",
          description: "A workspace skill.",
          source: "workspace",
          enabled: true,
          deletable: true,
          available: true,
          requirements: {
            bins: [],
            env: [],
            missing_bins: [],
            missing_env: [],
          },
          raw_markdown: "---\nname: custom-skill\n---\nWorkspace instructions.",
        },
      });
      requestMutationSpy.mockResolvedValueOnce({
        skills: [],
        last_action: { name: "custom-skill", enabled: false, deleted: true },
      });

      window.history.replaceState(null, "", "#/apps?section=skills");
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Open details for custom-skill" }, { timeout: 10_000 }));
      expect(await screen.findByRole("heading", { name: "custom-skill" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      const dialog = screen.getByRole("alertdialog", { name: "Delete custom-skill?" });
      expect(within(dialog).getByRole("heading", { name: "Delete custom-skill?" })).toHaveTextContent("Delete skill");
      const confirmation = () => screen.getByRole("textbox", { name: "Type custom-skill to confirm deletion." });
      const submit = () => screen.getByRole("button", { name: "Delete skill" });
      expect(confirmation()).toHaveFocus();
      for (const value of ["", "Custom-skill", "custom-skill "]) {
        fireEvent.change(confirmation(), { target: { value } });
        expect(submit()).toBeDisabled();
        fireEvent.click(submit());
      }
      fireEvent.change(confirmation(), { target: { value: "custom-skill" } });
      expect(submit()).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      const deleteButton = await screen.findByRole("button", { name: "Delete" });
      await waitFor(() => expect(deleteButton).toHaveFocus());
      fireEvent.click(deleteButton);
      expect(confirmation()).toHaveValue("");
      expect(submit()).toBeDisabled();
      expect(requestMutationSpy.mock.calls.filter(([action]) => action === "skill.delete")).toHaveLength(0);
      fireEvent.change(confirmation(), { target: { value: "custom-skill" } });
      fireEvent.click(submit());
      expect(requestMutationSpy.mock.calls.filter(([action]) => action === "skill.delete")).toEqual([
        ["skill.delete", { name: "custom-skill" }, 20_000],
      ]);

      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: "Open details for custom-skill" }),
        ).not.toBeInTheDocument();
      });
      expect(screen.getByText("No skills are available")).toBeInTheDocument();
    }

    await resetAppScenario();
    {
      let finishInstall!: (value: unknown) => void;
      const pendingInstall = new Promise<unknown>((resolve) => {
        finishInstall = resolve;
      });
      const installedPayload = {
        skills: [
          {
            name: "react-testing",
            description: "Test React apps.",
            source: "workspace",
            available: true,
          },
          { name: "cron", description: "Schedule reminders.", source: "builtin", available: true },
        ],
        last_action: {
          installed: true,
          already_installed: false,
          name: "react-testing",
        },
      };
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0, catalog_updated_at: "2026-04-18" },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": {
          skills: [
            { name: "cron", description: "Schedule reminders.", source: "builtin", available: true },
          ],
        },
        "/api/webui/skills/trending?provider=all": {
          period: "mixed",
          provider: "all",
          install_supported: true,
          skills: [
            {
              id: "vercel-labs/skills/find-skills",
              skill_id: "find-skills",
              name: "find-skills",
              source: "vercel-labs/skills",
              provider: "skills_sh",
              installs: 14_481,
              url: "https://skills.sh/vercel-labs/skills/find-skills",
              installed: false,
              install_supported: true,
              metric: "installs_24h",
              rank: 18,
            },
            {
              id: "skillhub:ima-skills",
              skill_id: "ima-skills",
              name: "ima-skills",
              source: "@tencent-adm/ima-skills",
              provider: "skillhub",
              installs: 11_831,
              downloads: 142_525,
              url: "https://skillhub.cn/skills/tencent-adm/ima-skills",
              installed: false,
              install_supported: true,
              metric: "installs_total",
              version: "1.1.8",
              verified: true,
              rank: 1,
            },
          ],
        },
        "/api/webui/skills/trends?id=vercel-labs%2Fskills%2Ffind-skills": {
          trends: {
            "vercel-labs/skills/find-skills": [20, 32, 28, 45, 41, 50, 62, 58],
          },
        },
        "/api/webui/skills/search?q=React&provider=all": {
          query: "React",
          provider: "all",
          install_supported: true,
          skills: [
            {
              id: "acme/agent-skills/react-testing",
              skill_id: "react-testing",
              name: "React Testing",
              source: "acme/agent-skills",
              provider: "skills_sh",
              installs: 42,
              url: "https://skills.sh/acme/agent-skills/react-testing",
              installed: false,
              install_supported: true,
              metric: "installs_total",
            },
            {
              id: "skillhub:react",
              skill_id: "react",
              name: "React",
              source: "@ivangdavila/react",
              provider: "skillhub",
              installs: 693,
              downloads: 7_718,
              url: "https://skillhub.cn/skills/ivangdavila/react",
              installed: false,
              install_supported: true,
              metric: "installs_total",
              version: "1.0.4",
            },
          ],
        },
        "/api/webui/skills/trends?id=acme%2Fagent-skills%2Freact-testing": {
          trends: { "acme/agent-skills/react-testing": [] },
        },
      });
      requestMutationSpy.mockImplementationOnce(() => pendingInstall);

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Skills/);
      const selectView = async (view: string) => {
        const views = await screen.findByRole("radiogroup", { name: "Skills views" });
        await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(within(views).getByRole("radio", { name: view }));
      };
      await selectView("Marketplace");
      expect(
        await screen.findByRole("heading", { name: "Popular skills" }),
      ).toBeInTheDocument();
      expect(screen.getByText("find-skills")).toBeInTheDocument();
      expect(screen.getByText("ima-skills")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Open ima-skills on SkillHub" })).toHaveAttribute(
        "href", "https://skillhub.cn/skills/tencent-adm/ima-skills",
      );
      expect(screen.getByRole("link", { name: "Open SkillHub" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Open skills.sh" })).toBeInTheDocument();
      expect(screen.getByText(/14,481 installs \/ 24h/)).toBeInTheDocument();
      expect(screen.queryByText(/11,831 installs/)).not.toBeInTheDocument();
      const sources = within(screen.getByRole("radiogroup", { name: "Skill source" }));
      fireEvent.click(sources.getByRole("radio", { name: "SkillHub" }));
      expect(screen.getByText("ima-skills")).toBeInTheDocument();
      expect(screen.queryByText("find-skills")).not.toBeInTheDocument();
      expect(
        vi.mocked(fetch).mock.calls.some(
          ([input]) =>
            String(input) === "/api/webui/skills/trending?provider=skillhub",
        ),
      ).toBe(false);
      fireEvent.click(sources.getByRole("radio", { name: "All" }));
      expect(screen.getByText("find-skills")).toBeInTheDocument();
      expect(screen.getByText("ima-skills")).toBeInTheDocument();
      expect(
        await screen.findByRole("img", { name: "8-week install trend" }),
      ).toBeInTheDocument();
      fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), {
        target: { value: "React" },
      });

      expect(await screen.findByText("React Testing")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Open React on SkillHub" })).toHaveAttribute(
        "href", "https://skillhub.cn/skills/ivangdavila/react",
      );
      fireEvent.click(screen.getByRole("button", { name: "Install React Testing" }));
      expect(
        await screen.findByRole("heading", { name: "Install React Testing?" }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Install skill" }));

      await waitFor(() => {
        expect(requestMutationSpy).toHaveBeenCalledWith(
          "skill.install",
          {
            provider: "skills_sh",
            source: "acme/agent-skills",
            skill: "react-testing",
          },
          150_000,
        );
      });
      await selectView("Installed");
      await selectView("Marketplace");
      expect(screen.getByRole("textbox", { name: "Search skills" })).toHaveValue("React");
      fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), { target: { value: "" } });
      expect(
        await screen.findByRole("button", { name: "Install find-skills" }),
      ).toBeDisabled();

      await act(async () => {
        finishInstall(installedPayload);
        await pendingInstall;
      });

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Install find-skills" })).toBeEnabled();
      });
      await selectView("Installed");
      expect(screen.getByText("react-testing")).toBeInTheDocument();
    }
  }, 25_000);

  it("keeps the active view open when re-selected from the top-bar menu and bridges Settings sidebar back to Automations", async () => {
    mockFetchRoutes({
      "/api/settings": baseSettingsPayload(),
      "/api/webui/automations": { jobs: [] },
      "/api/settings/nanobot-features": { features: [], enabled_count: 0 },
    });
    render(<App />);
    await waitFor(() => expect(connectSpy).toHaveBeenCalled());
    const topBar = getTopBar();

    await clickTopBarMenuItem(/^Settings/, topBar);
    const nav = await screen.findByRole("navigation", { name: "Settings sections" });
    expect(window.location.hash).toBe("#/settings");

    const settingsMenu = await openTopBarGlobalMenu(topBar);
    const activeSettings = within(settingsMenu).getByRole("menuitem", { name: /^Settings/ });
    expect(activeSettings).toHaveAttribute("aria-current", "page");
    fireEvent.click(activeSettings);
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(window.location.hash).toBe("#/settings");
    expect(screen.getByRole("navigation", { name: "Settings sections" })).toBeInTheDocument();

    fireEvent.click(within(nav).getByRole("button", { name: "Automations" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Automations" })).toBeInTheDocument();
    expect(window.location.hash).toBe("#/automations");
    expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Automations");

    const automationsMenu = await openTopBarGlobalMenu(topBar);
    const activeAutomations = within(automationsMenu).getByRole("menuitem", { name: /^Automations/ });
    expect(activeAutomations).toHaveAttribute("aria-current", "page");
    fireEvent.click(activeAutomations);
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(window.location.hash).toBe("#/automations");
    expect(screen.getByRole("heading", { level: 1, name: "Automations" })).toBeInTheDocument();

    await clickTopBarMenuItem(/^Channels/, topBar);
    expect(await screen.findByRole("heading", { level: 1, name: "Channels" })).toBeInTheDocument();
    expect(window.location.hash).toBe("#/apps?section=channels");
    const channelsMenu = await openTopBarGlobalMenu(topBar);
    const activeChannels = within(channelsMenu).getByRole("menuitem", { name: /^Channels/ });
    expect(activeChannels).toHaveAttribute("aria-current", "page");
    fireEvent.click(activeChannels);
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(window.location.hash).toBe("#/apps?section=channels");
    expect(screen.getByRole("heading", { level: 1, name: "Channels" })).toBeInTheDocument();
  });
});
