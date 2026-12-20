import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ThreadShell } from "@/components/thread/ThreadShell";
import { ToastProvider } from "@/components/ui/toast";
import type { SettingsPayload } from "@/lib/types";
import {
  findSideActions,
  makeClient,
  wrap,
  session,
  resetThreadSubtest,
  setupThreadShell,
} from "./thread-shell-fixtures";
import { transcriptFromSimpleMessages, httpJson } from "./thread-shell-payloads";
import { modelSettings, settingsWithFastPreset, optionsSettings } from "./thread-shell-settings";

describe("ThreadShell", () => {
  async function changeOptions() {
    fireEvent.click(await screen.findByRole("button", { name: "Default" }));
    fireEvent.click(screen.getByRole("option", { selected: true }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "High (Deep)" }));
    fireEvent.click(screen.getByRole("button", { name: "Fast" }));
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Switch model" }), { key: "Escape" });
  }

  beforeEach(setupThreadShell);

  it("manages model option choices locally, migrates landing selections, and applies current options to queued prompts", async () => {
    {
      localStorage.clear();
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("model-options")} title="Options" onToggleSidebar={() => {}}
        settingsSnapshot={optionsSettings()} />, null, "tok", ["webui.model-options.v1"]));
      await changeOptions();
      expect(client.sendMessage).not.toHaveBeenCalled();
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "selected options" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(client.sendMessage).toHaveBeenCalledWith("model-options", "selected options", undefined,
        expect.objectContaining({ modelOptions: { reasoning_effort: "high", codex_fast_mode: false } })));
      fireEvent.click(screen.getByRole("button", { name: "Default" }));
      fireEvent.click(await screen.findByRole("option", { name: "fast" }));
      fireEvent.click(await screen.findByRole("button", { name: "fast" }));
      expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Light");
      expect(screen.getByRole("button", { name: "Fast" })).toHaveAttribute("aria-pressed", "true");
      expect(client.sendSystemCommand).toHaveBeenCalledWith("model-options", "/model fast");
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      await resetThreadSubtest();
    }

    {
      localStorage.clear();
      const client = makeClient();
      const settings = optionsSettings();
      const view = (currentSession: ReturnType<typeof session> | null) => wrap(client, <ThreadShell session={currentSession}
        title="Options" onToggleSidebar={() => {}} settingsSnapshot={settings} onCreateChat={async () => "options-created"} />,
      null, "tok", ["webui.model-options.v1"]);
      const rendered = render(view(null));
      await changeOptions();
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "first selection" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await act(async () => {});
      rendered.rerender(view(session("options-created")));
      await waitFor(() => expect(client.sendMessage).toHaveBeenCalledWith("options-created", "first selection", undefined,
        expect.objectContaining({ modelOptions: { reasoning_effort: "high", codex_fast_mode: false } })));
      fireEvent.click(await screen.findByRole("button", { name: "Default" }));
      expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Deep");
      expect(screen.getByRole("button", { name: "Fast" })).toHaveAttribute("aria-pressed", "false");
      await resetThreadSubtest();
    }

    localStorage.clear();
    const client = makeClient();
    const chatId = "options-queue";
    render(wrap(client, <ThreadShell session={session(chatId)} title="Options" onToggleSidebar={() => {}}
      settingsSnapshot={optionsSettings()} />, null, "tok", ["webui.model-options.v1"]));
    await screen.findByLabelText("Message input");
    act(() => client._emitChat(chatId, { event: "goal_status", chat_id: chatId, turn_id: "owner", status: "running", started_at: 1_000 }));
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "queued options" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Delete message" }));
    expect(client.sendMessage).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "queued options again" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await changeOptions();
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    fireEvent.change(input, { target: { value: "edited options" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(client.sendMessage).toHaveBeenCalledWith(chatId, "edited options", undefined,
      expect.objectContaining({ modelOptions: { reasoning_effort: "high", codex_fast_mode: false } })));
  });

  it("allows copying an automation reply before turn_end, keeps title static, and waits for parent settings with failure retry", async () => {
    {
      const client = makeClient();
      vi.mocked(fetch).mockImplementation(async (input) => (
        String(input).includes("websocket%3Aassistant-only-actions/webui-thread")
          ? httpJson(transcriptFromSimpleMessages([
              { role: "assistant", content: "old automation", turnId: "turn-old" },
            ]))
          : { ok: false, status: 404, json: async () => ({}) }
      ) as Response);
      render(wrap(client, <ThreadShell session={session("assistant-only-actions")} title="Assistant-only actions" onToggleSidebar={() => {}} />));
      const oldActions = await findSideActions("old automation");
      expect(within(oldActions).getByRole("button", { name: "Copy" })).toBeInTheDocument();
      const turnId = "turn-automation";
      act(() => client._emitChat("assistant-only-actions", {
        event: "goal_status", chat_id: "assistant-only-actions", status: "running", started_at: Date.now() / 1000, turn_id: turnId,
      }));
      expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(1);
      act(() => client._emitChat("assistant-only-actions", {
        event: "message", chat_id: "assistant-only-actions", text: "new automation", turn_id: turnId,
      }));
      const activeActions = await findSideActions("new automation");
      expect(within(activeActions).getByRole("button", { name: "Copy" })).toBeInTheDocument();
      act(() => client._emitChat("assistant-only-actions", {
        event: "turn_end", chat_id: "assistant-only-actions", turn_id: turnId,
      }));
      await waitFor(() => expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(2));
      const newActions = await findSideActions("new automation");
      expect(within(newActions).getByRole("button", { name: "Copy" })).toBeInTheDocument();
      await resetThreadSubtest();
    }

    // Does not navigate away when clicking the chat title.
    {
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("chat-title")} title="Important conversation" onToggleSidebar={() => {}} />));
      const header = within(screen.getByTestId("thread-header"));
      await waitFor(() => expect(header.getByText("Important conversation")).toBeInTheDocument());
      fireEvent.click(header.getByText("Important conversation"));
      expect(header.getByText("Important conversation")).toBeVisible();
      await resetThreadSubtest();
    }

    // Waits for parent settings and retries only on failure.
    for (const success of [true, false]) {
      const client = makeClient();
      const settings = modelSettings("deepseek-v4-pro", "deepseek");
      const settingsRequest = vi.fn(() => Promise.resolve(httpJson(settings)));
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => (
        String(input).endsWith("/api/settings") ? settingsRequest() : Promise.resolve(httpJson({}))
      )));
      const view = (loading: boolean, snapshot: SettingsPayload | null) => wrap(
        client,
        <ThreadShell session={null} title="New topic" onToggleSidebar={() => {}}
          settingsLoading={loading} settingsSnapshot={snapshot} />,
      );
      const { rerender } = render(view(true, null));
      await act(async () => {});
      expect(settingsRequest, String(success)).not.toHaveBeenCalled();
      rerender(view(false, success ? settings : null));
      expect(await screen.findByTestId("composer-model-logo-deepseek"), String(success)).toBeInTheDocument();
      expect(settingsRequest, String(success)).toHaveBeenCalledTimes(success ? 0 : 1);
      await resetThreadSubtest();
    }
  });

  it("updates composer model logo, keeps model/provider synced, and resolves active, stale-renamed, and auto session presets", async () => {
    // Updates composer model logo when settings snapshot changes.
    {
      const client = makeClient();
      const { rerender } = render(wrap(client, <ThreadShell session={session("model-logo")} title="Model logo"
        onToggleSidebar={() => {}} settingsSnapshot={modelSettings("deepseek-v4-pro", "deepseek")} />, "deepseek-v4-pro"));
      expect(await screen.findByTestId("composer-model-logo-deepseek")).toBeInTheDocument();
      await act(async () => {
        rerender(wrap(client, <ThreadShell session={session("model-logo")} title="Model logo"
          onToggleSidebar={() => {}} settingsSnapshot={modelSettings("openai-codex/gpt-5.5", "openai_codex")} />, "openai-codex/gpt-5.5"));
      });
      expect(await screen.findByTestId("composer-model-logo-openai_codex")).toBeInTheDocument();
      await resetThreadSubtest();
    }

    // Keeps composer model name and provider on the same settings snapshot.
    {
      render(wrap(makeClient(), <ThreadShell session={session("model-settings-sync")} title="Model settings sync"
        onToggleSidebar={() => {}} settingsSnapshot={modelSettings("openai-codex/gpt-5.5", "openai_codex")} />, "ling/ling-3.0-flash"));
      expect(await screen.findByTestId("composer-model-logo-openai_codex")).toBeInTheDocument();
      expect(screen.getByText("Default")).toBeInTheDocument();
      expect(screen.queryByText("ling-3.0-flash")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    // Resolves composer model from active session preset.
    {
      render(wrap(makeClient(), <ThreadShell session={session("chat-fast", "fast")} title="Fast session"
        onToggleSidebar={() => {}} settingsSnapshot={settingsWithFastPreset()} />, "deepseek-v4-pro"));
      fireEvent.focus(await screen.findByLabelText("fast"));
      expect(await screen.findByRole("tooltip")).toHaveTextContent("fast gpt-5.5 OpenAI Codex");
      fireEvent.blur(screen.getByLabelText("fast"));
      expect(screen.queryByLabelText("Default")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    // Falls back to current preset while renamed session reference is stale.
    {
      const settings = settingsWithFastPreset();
      settings.agent.model_preset = "fast";
      settings.model_presets = settings.model_presets.map((preset) => ({ ...preset, active: preset.name === "fast" }));
      render(wrap(makeClient(), <ThreadShell session={session("renamed-preset", "old-fast")} title="Renamed preset"
        onToggleSidebar={() => {}} settingsSnapshot={settings} />, "openai-codex/gpt-5.5"));
      fireEvent.focus(await screen.findByLabelText("fast"));
      expect(await screen.findByRole("tooltip")).toHaveTextContent("fast gpt-5.5 OpenAI Codex");
      fireEvent.blur(screen.getByLabelText("fast"));
      expect(screen.queryByRole("button", { name: "Set up model" })).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    // Uses backend-resolved provider for an auto session preset.
    const settings = modelSettings("deepseek-v4-pro", "deepseek");
    settings.providers.push({ name: "companyproxy", label: "Company Proxy", configured: true });
    settings.model_presets.push({
      ...settings.model_presets[0]!,
      name: "fast", active: false, is_default: false,
      model: "companyproxy/gpt-4", provider: "auto", resolved_provider: "companyproxy",
    });
    render(wrap(makeClient(), <ThreadShell session={session("chat-auto", "fast")} title="Auto provider session"
      onToggleSidebar={() => {}} settingsSnapshot={settings} />, "deepseek-v4-pro"));
    fireEvent.focus(await screen.findByLabelText("fast"));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("fast gpt-4 Company Proxy");
    fireEvent.blur(screen.getByLabelText("fast"));
    expect(screen.queryByRole("button", { name: "Set up model" })).not.toBeInTheDocument();
  });

  it("switches through every named preset while preserving call-order priority", async () => {
    const client = makeClient();
    const settings = settingsWithFastPreset();
    settings.model_presets.push({
      ...settings.model_presets.at(-1)!,
      name: "extra", model: "deepseek/extra", provider: "deepseek", active: false, is_default: false,
    });
    settings.model_call_order = ["fast"];
    const view = (preset: string) => wrap(client, (
      <ThreadShell session={session("preset-order", preset)} title="Preset order" onToggleSidebar={() => {}} settingsSnapshot={settings} />
    ));
    const { rerender } = render(view("default"), { wrapper: ToastProvider });

    const badge = await screen.findByRole("button", { name: "Default" });
    expect(badge).toHaveTextContent("Default");
    let reject!: (error: Error) => void;
    client.sendSystemCommand.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    fireEvent.click(badge);
    fireEvent.click(await screen.findByRole("option", { name: /^fast\b/i }));
    expect(badge).toHaveAccessibleName("fast");
    expect(badge).toBeDisabled();
    await act(async () => reject(new Error("Preset unavailable")));
    const toast = await screen.findByRole("alert");
    expect(toast.closest("[data-toast-tone=error]")).not.toBeNull();
    expect(toast).toHaveTextContent("Preset unavailable");
    expect(badge).toHaveAccessibleName("Default");
    fireEvent.click(badge);
    fireEvent.click(await screen.findByRole("option", { name: /^fast\b/i }));

    expect(client.sendSystemCommand).toHaveBeenCalledWith("preset-order", "/model fast");
    expect(await screen.findByLabelText("fast", { selector: "button" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "fast" }));
    fireEvent.click(await screen.findByRole("option", { name: /^extra\b/i }));
    expect(client.sendSystemCommand).toHaveBeenLastCalledWith("preset-order", "/model extra");
    expect(await screen.findByRole("button", { name: "extra" })).toBeVisible();

    rerender(view("fast"));
    expect(await screen.findByLabelText("fast", { selector: "button" })).toBeInTheDocument();
  });

  it("attributes replies to fallback sources and handles dismissible fallback, reauth, and replay notices", async () => {
    // Keeps selected composer preset and attributes only the reply to its actual source.
    {
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("fallback-model")} title="Fallback model" onToggleSidebar={() => {}}
        settingsSnapshot={modelSettings("openai-codex/gpt-5.5", "openai_codex")} />, "openai-codex/gpt-5.5"));
      expect(await screen.findByText("Default")).toBeInTheDocument();
      const configuredLogo = await screen.findByTestId("composer-model-logo-openai_codex");
      const configuredBadge = configuredLogo.parentElement;
      expect(configuredBadge).not.toBeNull();
      expect(configuredBadge).toHaveClass("composer-model-badge");
      expect(configuredBadge).not.toHaveAttribute("data-fallback");
      act(() => {
        client._emitChat("fallback-model", {
          event: "turn_model_updated", chat_id: "fallback-model", model_name: "openai-codex/gpt-5.5", model_preset: "Default",
        });
      });
      expect(configuredBadge).not.toHaveAttribute("data-fallback");
      expect(screen.getByText("Default")).toBeInTheDocument();
      act(() => {
        client._emitChat("fallback-model", {
          event: "turn_model_updated", chat_id: "fallback-model", model_name: "deepseek/deepseek-chat", fallback: true,
        });
      });
      expect(screen.getByTestId("composer-model-logo-openai_codex").parentElement).toBe(configuredBadge);
      expect(screen.getByText("Default")).toBeInTheDocument();
      expect(screen.queryByTestId("composer-model-logo-deepseek")).not.toBeInTheDocument();
      expect(configuredBadge).not.toHaveAttribute("data-fallback");
      fireEvent.focus(screen.getByLabelText("Default"));
      expect(await screen.findByRole("tooltip")).toHaveTextContent("Default gpt-5.5 OpenAI Codex");
      fireEvent.blur(screen.getByLabelText("Default"));
      act(() => {
        client._emitChat("fallback-model", {
          event: "message", chat_id: "fallback-model", text: "Reply from the actual provider",
          response_sources: [{ provider: "deepseek", model: "deepseek-chat", preset: "backup", fallback: true }],
        });
        client._emitChat("fallback-model", { event: "turn_end", chat_id: "fallback-model" });
      });
      await waitFor(() => {
        expect(screen.getByTestId("composer-model-logo-openai_codex").parentElement).not.toHaveAttribute("data-fallback");
      });
      expect(screen.getByText("Default")).toBeInTheDocument();
      const actions = await findSideActions("Reply from the actual provider");
      const fallbackBadge = within(actions).getByRole("button", { name: /fallback model.*backup/i });
      expect(fallbackBadge).toBeVisible();
      expect(fallbackBadge).not.toHaveTextContent("backup");
      await resetThreadSubtest();
    }

    // Dismissible session-scoped fallback notice without changing composer preset.
    {
      const client = makeClient();
      const openSettings = vi.fn();
      const settings = modelSettings("openai-codex/gpt-5.5", "openai_codex");
      const tree = (chatId: string) => wrap(client, <ThreadShell session={session(chatId)} title="Fallback notice"
        onToggleSidebar={() => {}} settingsSnapshot={settings} onOpenModelSettings={openSettings} />);
      const view = render(tree("notice-a"));
      await screen.findByTestId("composer-model-logo-openai_codex");
      const emit = (chatId: string, fallback: boolean) => act(() => client._emitChat(chatId, {
        event: "turn_model_updated", chat_id: chatId,
        model_name: fallback ? "xai-grok/grok-4.5" : "openai-codex/gpt-5.5", fallback,
      }));
      const notice = () => screen.queryByText("This response used a fallback model: xai-grok/grok-4.5.");
      emit("notice-b", true);
      emit("notice-a", false);
      expect(notice()).not.toBeInTheDocument();
      emit("notice-a", true);
      const banner = notice()!.closest(".toast-card") as HTMLElement;
      expect(banner).toBeVisible();
      expect(screen.getByTestId("composer-model-logo-openai_codex")).toBeInTheDocument();
      expect(banner.textContent).not.toMatch(/expired|sign in/i);
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "Keep my draft" } });
      fireEvent.click(within(banner).getByRole("button", { name: "Check model settings" }));
      expect(openSettings).toHaveBeenCalledTimes(1);
      fireEvent.click(within(banner).getByRole("button", { name: "Dismiss" }));
      expect(notice()).not.toBeInTheDocument();
      expect(input).toHaveValue("Keep my draft");
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      emit("notice-a", true);
      expect(notice()).not.toBeInTheDocument();
      emit("notice-a", false);
      emit("notice-a", true);
      expect(notice()).toBeVisible();
      view.rerender(tree("notice-b"));
      expect(notice()).not.toBeInTheDocument();
      emit("notice-a", true);
      expect(notice()).not.toBeInTheDocument();
      view.rerender(tree("notice-a"));
      await act(async () => {});
      expect(notice()).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    // Prioritizes rejected provider login over fallback details.
    {
      const client = makeClient();
      const openSettings = vi.fn();
      render(wrap(client, <ThreadShell session={session("reauth")} title="Auth notice" onToggleSidebar={() => {}}
        onOpenModelSettings={openSettings} settingsSnapshot={modelSettings("openai-codex/gpt-5.5", "openai_codex")} />));
      await screen.findByTestId("composer-model-logo-openai_codex");
      const emit = (reauth_provider?: string) => act(() => client._emitChat("reauth", {
        event: "turn_model_updated", chat_id: "reauth", model_name: "xai-grok/grok-4.5", fallback: true, reauth_provider,
      }));
      emit();
      const generic = screen.getByText(/This response used a fallback model/).closest(".toast-card")!;
      fireEvent.click(within(generic as HTMLElement).getByRole("button", { name: "Dismiss" }));
      emit("openai_codex");
      const title = screen.getByText("OpenAI Codex authorization expired. Please sign in again.");
      expect(title).toBeVisible();
      expect(screen.getByText("A fallback model handled this response.")).toBeVisible();
      expect(screen.queryByText(/This response used a fallback model/)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Open model settings" }));
      expect(openSettings).toHaveBeenCalledOnce();
      fireEvent.click(within(title.closest(".toast-card") as HTMLElement).getByRole("button", { name: "Dismiss" }));
      emit("openai_codex");
      emit();
      expect(screen.queryByText(/authorization expired/)).not.toBeInTheDocument();
      expect(screen.getByTestId("composer-model-logo-openai_codex")).toBeInTheDocument();
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      await resetThreadSubtest();
    }

    // Does not show a live fallback notice just from replayed response attribution.
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(
      String(input).includes("/webui-thread") ? httpJson({
        schemaVersion: 3,
        messages: [{ id: "old-reply", role: "assistant", content: "Previous reply", createdAt: 1_000,
          responseSources: [{ provider: "xai", model: "grok-4.5", preset: "backup", fallback: true }] }],
      }) : { ok: false, status: 404, json: async () => ({}) },
    )));
    render(wrap(makeClient(), <ThreadShell session={session("old-fallback")} title="History"
      onToggleSidebar={() => {}} settingsSnapshot={modelSettings("gpt-5.5", "openai_codex")} />));
    expect(await screen.findByText("Previous reply")).toBeInTheDocument();
    expect(screen.queryByText(/This response used a fallback model/)).not.toBeInTheDocument();
  });

  it("keeps model setup actionable without repeated tooltips, preserves drafts when opening settings, and omits composer image controls", async () => {
    for (const hasHistory of [false, true]) {
      const client = makeClient();
      const settings = modelSettings("anthropic/claude-opus-4-5", "anthropic");
      settings.agent.has_api_key = false;
      settings.providers = [{ name: "anthropic", label: "Anthropic", configured: false }];
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Asetup-tooltip/webui-thread")) {
          return Promise.resolve(httpJson(transcriptFromSimpleMessages(
            hasHistory ? [{ role: "user", content: "Previous message" }] : [],
          )));
        }
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      const onOpenModelSettings = vi.fn();
      render(wrap(client, <ThreadShell session={session("setup-tooltip")} title="Setup tooltip" onToggleSidebar={() => {}}
        settingsSnapshot={settings} onOpenModelSettings={onOpenModelSettings} />, "anthropic/claude-opus-4-5"));
      if (hasHistory) {
        await screen.findByText("Previous message");
      } else {
        await waitFor(() => expect(screen.getByTestId("thread-welcome-layout")).toHaveAttribute("data-layout", "hero"));
      }
      const badge = screen.getByRole("button", { name: "Set up model" });
      fireEvent.focus(badge);
      expect(screen.queryByRole("tooltip"), String(hasHistory)).not.toBeInTheDocument();
      fireEvent.click(badge);
      expect(onOpenModelSettings, String(hasHistory)).toHaveBeenCalledTimes(1);
      expect(client.sendMessage, String(hasHistory)).not.toHaveBeenCalled();
      await resetThreadSubtest();
    }

    // Opens model settings directly without clearing the draft.
    {
      const client = makeClient();
      const settings = modelSettings("openai-codex/gpt-5.1-codex", "openai_codex");
      settings.agent.has_api_key = false;
      settings.providers = settings.providers.map((provider) =>
        provider.name === "openai_codex" ? { ...provider, auth_type: "oauth", configured: false } : provider,
      );
      settings.providers.push(
        { name: "xai_grok", label: "xAI Grok", auth_type: "oauth", configured: true },
        { name: "ollama", label: "Ollama", configured: true, api_base: "http://127.0.0.1:11434" },
      );
      const onOpenModelSettings = vi.fn();
      render(wrap(client, <ThreadShell session={session("unconfigured-model")} title="Unconfigured model" onToggleSidebar={() => {}}
        settingsSnapshot={settings} onOpenModelSettings={onOpenModelSettings} />, "openai-codex/gpt-5.1-codex"));
      const badge = await screen.findByRole("button", { name: "Set up model" });
      const input = screen.getByRole("textbox", { name: "Message input" });
      const send = screen.getByRole("button", { name: "Send message" });
      fireEvent.change(input, { target: { value: "hello" } });
      expect(send).toBeDisabled();
      fireEvent.click(send);
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      expect(within(input.closest("form")!).getByRole("status")).toHaveTextContent("Set up a model before sending.");
      expect(onOpenModelSettings).not.toHaveBeenCalled();
      expect(client.sendMessage).not.toHaveBeenCalled();
      fireEvent.click(badge);
      expect(onOpenModelSettings).toHaveBeenCalledTimes(1);
      expect(input).toHaveValue("hello");
      await resetThreadSubtest();
    }

    // Keeps image generation controls out of the composer.
    const client = makeClient();
    const disabledSettings = modelSettings("deepseek-v4-pro", "deepseek");
    const enabledSettings: SettingsPayload = {
      ...disabledSettings,
      image_generation: { ...disabledSettings.image_generation, enabled: true, provider_configured: true },
    };
    const { rerender } = render(wrap(client, <ThreadShell session={session("image-generation-disabled")} title="Image generation disabled"
      onToggleSidebar={() => {}} settingsSnapshot={disabledSettings} />, "deepseek-v4-pro"));
    await screen.findByLabelText("Message input");
    expect(screen.queryByRole("button", { name: "Image mode" })).not.toBeInTheDocument();
    await act(async () => {
      rerender(wrap(client, <ThreadShell session={session("image-generation-disabled")} title="Image generation disabled"
        onToggleSidebar={() => {}} settingsSnapshot={enabledSettings} />, "deepseek-v4-pro"));
    });
    expect(screen.queryByRole("button", { name: "Image mode" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Image aspect ratio" })).not.toBeInTheDocument();
  });
});
