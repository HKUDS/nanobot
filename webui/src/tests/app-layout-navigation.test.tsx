import {
  scenario, connectSpy, requestMutationSpy, updateActiveDialogueSpy, getTopBar,
  clickTopBarMenuItem, mockFetchRoutes, baseSettingsPayload, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_TRANSCRIPTION_SETTINGS } from "@/components/settings/capabilities/TranscriptionSettings";
import App from "@/App";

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
      expect(await screen.findByRole("switch", { name: "Brand logos" })).toBeInTheDocument();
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
      expect(screen.queryByRole("heading", { name: "Region and timezone" })).not.toBeInTheDocument();
      expect(
        screen.queryByText("Used for schedules and time-aware replies."),
      ).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
      expect(screen.queryByPlaceholderText("Search timezone")).not.toBeInTheDocument();
      const systemSection = screen.getByRole("heading", { name: "System" }).closest("section");
      expect(systemSection).not.toBeNull();
      const system = within(systemSection as HTMLElement);
      expect(system.getByText("Timezone")).toBeInTheDocument();
      expect(within(screen.getByRole("complementary")).getByRole("button", { name: "Restart" })).toBeInTheDocument();
      expect(
        system.queryByText("Restart nanobot to apply runtime changes."),
      ).not.toBeInTheDocument();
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
      const payload = { ...baseSettingsPayload(), transcription: { ...DEFAULT_TRANSCRIPTION_SETTINGS, language: "en" } };
      mockFetchRoutes({ "/api/settings": payload });
      window.history.replaceState(null, "", "/#/settings?section=voice");
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      const language = await screen.findByPlaceholderText("Auto");
      fireEvent.focus(language);
      fireEvent.change(language, { target: { value: "ja" } });
      fireEvent.click(screen.getByRole("button", { name: "Configure provider" }));
      expect(await screen.findByText("Model presets")).toBeInTheDocument();
      expect(window.location.hash).toBe("#/settings?section=models");
      expect(requestMutationSpy).not.toHaveBeenCalled();
      fireEvent.click(within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("button", { name: "Capabilities" }));
      fireEvent.click(within(screen.getByRole("region", { name: "Transcription" })).getByRole("button", { name: "Configure" }));
      expect(screen.getByPlaceholderText("Auto")).toHaveValue("ja");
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

    // Duplicate popstate + hashchange for one navigation runs transitionSession once without cancelling it.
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

        // Switching between Overview and blank New Chat stays on the unified Hero with no transition flash.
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

    // Cancelling a guarded Back navigation from Settings restores the URL via pushState rather than clobbering prior history.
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
