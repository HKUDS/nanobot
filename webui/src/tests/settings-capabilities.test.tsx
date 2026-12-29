import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { SettingsView } from "@/components/settings/SettingsView";
import { ClientProvider } from "@/providers/ClientProvider";
import { describe, expect, it, vi } from "vitest";
import type { SettingsPayload } from "@/lib/types";
import { DEFAULT_TRANSCRIPTION_SETTINGS } from "@/components/settings/capabilities/TranscriptionSettings";
import { requestMutationMock, jsonResponse, settingsPayload, renderSettingsView, openPopover, installSettingsViewTestHooks } from "@/tests/settings-test-utils";

function delaySettingsRead() {
  let resolve!: (response: Response) => void;
  const read = new Promise<Response>((done) => { resolve = done; });
  vi.stubGlobal("fetch", vi.fn((url: string) => url === "/api/settings" ? read : new Promise<Response>(() => {})));
  return (payload: SettingsPayload) => act(async () => resolve(jsonResponse(payload)));
}

async function resetScenario() {
  cleanup();
  await act(async () => {});
  localStorage.removeItem("nanobot-webui.settings-preferences");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  requestMutationMock.mockReset().mockResolvedValue(settingsPayload());
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query === "(min-width: 1280px)",
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => {})),
  );
}

describe("Settings capabilities", () => {
  installSettingsViewTestHooks();

  it.each(["refresh", "save"])("does not write back stale settings when an image edit overlaps a %s", async (source) => {
    const cached = settingsPayload();
    cached.image_generation.enabled = true;
    cached.image_generation.providers = [{ name: "openrouter", label: "OpenRouter", configured: true }];
    const fresh = structuredClone(cached);
    fresh.advanced.webui_allow_local_service_access = false;
    fresh.web_search.timeout = fresh.web.search.timeout = 60;
    const saved = { ...fresh, image_generation: { ...fresh.image_generation, max_images_per_turn: 7 } };
    const refresh = delaySettingsRead();
    requestMutationMock.mockImplementation((action) =>
      action === "settings.image_generation.update" ? Promise.resolve(saved) : new Promise(() => {}));
    const publish = vi.fn();
    renderSettingsView({ initialSection: "image", initialSettings: cached, onSettingsChange: publish });
    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    const field = screen.getByRole("spinbutton");
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "7" } });
    if (source === "refresh") {
      await refresh(fresh);
      expect(publish).toHaveBeenCalledWith(fresh);
      expect(field).toHaveValue(7);
      expect(requestMutationMock).not.toHaveBeenCalled();
    }
    fireEvent.blur(field);
    await waitFor(() => expect(publish).toHaveBeenCalledWith(saved));
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.image_generation.update", expect.objectContaining({ max_images_per_turn: 7 }), 20_000,
    );
  });

  it("does not interpret an open key editor as clearing a different provider's key on refresh", async () => {
    const cached = settingsPayload();
    cached.web_search = { ...cached.web_search, provider: "deepseek", api_key_hint: "old-key", providers: [
      { name: "deepseek", label: "DeepSeek", credential: "api_key" },
      { name: "keenable", label: "Keenable", credential: "optional_api_key" },
    ] };
    const refresh = delaySettingsRead();
    requestMutationMock.mockImplementation(() => new Promise(() => {}));
    renderSettingsView({ initialSection: "browser", initialSettings: cached });
    fireEvent.click(within(screen.getByText("old-key").parentElement!).getByRole("button", { name: "Edit" }));
    await refresh({ ...cached, web_search: { ...cached.web_search, provider: "keenable", api_key_hint: "new-key" } });
    expect(requestMutationMock).not.toHaveBeenCalled();
    expect(screen.getByText("new-key")).toBeVisible();
  });

  it("manages named image connections, missing connections, provider-specific models, and image-only parameters", async () => {
    const payload = settingsPayload();
    payload.image_generation = {
      ...payload.image_generation, enabled: true, provider: "custom-sensenova",
      request_overrides_supported: true,
      providers: [{ name: "custom-sensenova", label: "SenseNova", configured: true, uses_images_api: true, api_base: "https://images.test/v1" }],
    };
    requestMutationMock.mockImplementation(async (_action, args) => ({
      ...payload, image_generation: {
        ...payload.image_generation,
        extra_headers: args.extra_headers ? JSON.parse(args.extra_headers) : null,
        extra_body: args.extra_body ? JSON.parse(args.extra_body) : null,
      },
    }));
    requestMutationMock.mockRejectedValueOnce(new Error("Could not save. Try again."));
    renderSettingsView({ initialSection: "image", initialSettings: payload });
    expect(screen.getByRole("combobox", { name: "SenseNova" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Provider" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    fireEvent.click(screen.getByRole("button", { name: "Body parameters Use provider settings Edit" }));
    const editor = screen.getByRole("dialog", { name: "Body parameters" });
    fireEvent.change(within(editor).getByRole("textbox", { name: "Body parameters" }), { target: { value: '{"watermark":false}' } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    expect(await within(editor).findByRole("alert")).toHaveTextContent("Could not save. Try again.");
    expect(within(editor).getByRole("textbox")).toHaveValue('{"watermark":false}');
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.image_generation.update",
      expect.objectContaining({ provider: "custom-sensenova", extra_body: '{"watermark":false}' }),
      20_000,
    ));
    expect(await screen.findByRole("button", { name: "Body parameters Entries: 1 Edit" })).toBeEnabled();

    await resetScenario();
    const missingPayload = settingsPayload();
    missingPayload.image_generation = {
      ...missingPayload.image_generation, enabled: true, provider: "missing-connection",
      providers: [{ name: "openai", label: "OpenAI", configured: true, api_base: "https://unrelated.test" }],
    };
    renderSettingsView({ initialSection: "image", initialSettings: missingPayload });
    expect(screen.queryByText("https://unrelated.test")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Configure this provider");

    await resetScenario();
    const base = settingsPayload();
    const modelsPayload: SettingsPayload = {
      ...base,
      image_generation: {
        ...base.image_generation,
        enabled: true,
        providers: [
          {
            name: "openrouter",
            label: "OpenRouter",
            configured: true,
            models: ["openai/gpt-5.4-image-2"],
            default_model: "openai/gpt-5.4-image-2",
          },
          {
            name: "gemini",
            label: "Gemini",
            configured: true,
            models: ["gemini-2.5-flash-image", "imagen-4.0-generate-001"],
            default_model: "gemini-2.5-flash-image",
          },
          {
            name: "custom",
            label: "Custom",
            configured: true,
            models: [],
            default_model: null,
          },
        ],
      },
    };

    requestMutationMock.mockImplementation(async (_action, args) => {
      modelsPayload.image_generation = { ...modelsPayload.image_generation, provider: args.provider, model: args.model };
      return { ...modelsPayload };
    });
    renderSettingsView({ initialSection: "image", initialSettings: modelsPayload });

    fireEvent.keyDown(screen.getByRole("combobox", { name: "OpenRouter" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Gemini" }));

    const modelInput = screen.getByRole("combobox", { name: "Select image model" });
    await waitFor(() => expect(modelInput).toHaveValue("gemini-2.5-flash-image"));
    await openPopover(modelInput);
    fireEvent.click(await screen.findByRole("option", { name: "imagen-4.0-generate-001" }));
    await waitFor(() => expect(modelInput).toHaveValue("imagen-4.0-generate-001"));

    await openPopover(modelInput);
    fireEvent.change(modelInput, { target: { value: "imagen-5-preview" } });
    fireEvent.click(await screen.findByRole("option", { name: "Use “imagen-5-preview”" }));
    await waitFor(() => expect(modelInput).toHaveValue("imagen-5-preview"));

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Gemini" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Custom" }));
    const customProviderInput = screen.getByRole("combobox", { name: "Select image model" });
    expect(customProviderInput).toHaveValue("imagen-5-preview");

    await openPopover(customProviderInput);
    fireEvent.change(customProviderInput, { target: { value: "private/image-v2" } });
    fireEvent.keyDown(customProviderInput, { key: "Enter" });
    await waitFor(() => expect(customProviderInput).toHaveValue("private/image-v2"));
  });

  it("manages capability disclosure, switch queuing, and enabling or disabling image settings", async () => {
    const disabledPayload = settingsPayload();
    disabledPayload.image_generation.enabled = false;
    disabledPayload.transcription = { ...DEFAULT_TRANSCRIPTION_SETTINGS, enabled: false };
    disabledPayload.runtime_config = { "tools.web.enable": false };
    renderSettingsView({ initialSection: "capabilities", initialSettings: disabledPayload });
    for (const name of ["Image generation", "Transcription", "Web access"]) {
      expect(screen.getByRole("switch", { name })).not.toBeChecked();
      fireEvent.click(within(screen.getByRole("region", { name })).getByRole("button", { name: "Configure" }));
      const dialog = screen.getByRole("dialog", { name });
      expect(within(dialog).getAllByRole("combobox").length).toBeGreaterThan(0);
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      expect(screen.getByRole("switch", { name })).not.toBeChecked();
    }
    expect(requestMutationMock).not.toHaveBeenCalled();

    await resetScenario();
    const queuePayload = { ...settingsPayload(), runtime_config: {
      "tools.web.enable": true, "agents.defaults.dream.enabled": true,
    } };
    const memorySaved = { ...queuePayload, runtime_config: { ...queuePayload.runtime_config, "agents.defaults.dream.enabled": false } };
    let finishMemory!: (value: SettingsPayload) => void;
    requestMutationMock.mockImplementationOnce(() => new Promise<SettingsPayload>((resolve) => { finishMemory = resolve; }))
      .mockResolvedValueOnce({ ...memorySaved, runtime_config: { ...memorySaved.runtime_config, "tools.web.enable": false } });
    renderSettingsView({ initialSection: "capabilities", initialSettings: queuePayload });
    const memory = screen.getByRole("switch", { name: "Memory consolidation" });
    const web = screen.getByRole("switch", { name: "Web access" });
    expect(memory).toHaveClass("h-5", "w-9", "bg-foreground");
    expect(web).toHaveClass("h-5", "w-9", "bg-foreground");
    const webStyle = web.className;
    fireEvent.click(memory);
    await waitFor(() => expect(memory).toBeDisabled());
    expect(web).toBeEnabled();
    expect(web).toBeChecked();
    expect(web.className).toBe(webStyle);
    fireEvent.click(web);
    expect(web).not.toBeChecked();
    expect(web).toHaveClass("bg-muted-foreground/25");
    await act(async () => finishMemory(memorySaved));
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.runtime_config.update", { values: { "tools.web.enable": false } }, 20_000,
    ));
    await waitFor(() => expect(web).toBeEnabled());
    expect(memory).not.toBeChecked();
    expect(web).not.toBeChecked();

    await resetScenario();
    const expandPayload = settingsPayload();
    expandPayload.image_generation.enabled = true;
    expandPayload.image_generation.providers = [{ name: "openrouter", label: "OpenRouter", configured: true }];
    expandPayload.runtime_config = { "tools.web.enable": true, "agents.defaults.dream.enabled": true };
    renderSettingsView({ initialSection: "capabilities", initialSettings: expandPayload });
    expect(screen.getAllByRole("switch")).toHaveLength(4);
    expect(screen.getByRole("button", { name: "Capabilities" })).toHaveAttribute("aria-current", "page");
    const editor = screen.getByRole("button", { name: "Image generation" });
    expect(editor).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(editor);
    expect(editor).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("combobox", { name: "OpenRouter" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("switch", { name: "Image generation" })).toBeChecked();
    expect(requestMutationMock).not.toHaveBeenCalled();

    await resetScenario();
    const togglePayload = settingsPayload();
    togglePayload.image_generation.providers = [{ name: "openrouter", label: "OpenRouter", configured: true }];
    requestMutationMock.mockImplementation(async (_method, update) => ({
      ...togglePayload,
      image_generation: { ...togglePayload.image_generation, enabled: update.enabled },
      requires_restart: true,
      restart_required_sections: ["image"],
    }));
    renderSettingsView({ initialSection: "image", initialSettings: togglePayload });

    fireEvent.click(screen.getByRole("switch", { name: "Image generation" }));
    expect(screen.getByRole("combobox", { name: "OpenRouter" })).toBeVisible();
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.image_generation.update", expect.objectContaining({ enabled: true }), 20_000,
    ));
    expect(await screen.findByText("Changes take effect after restart")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("switch", { name: "Image generation" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.image_generation.update", expect.objectContaining({
        enabled: false, provider: "openrouter", model: togglePayload.image_generation.model,
      }), 20_000,
    ));
    expect(await screen.findByText("Changes take effect after restart")).toBeVisible();
  });

  it("retains invalid, rejected, and focused image drafts across dialog close, navigation, and retry", async () => {
    renderSettingsView({ initialSection: "image", initialSettings: settingsPayload() });
    fireEvent.click(screen.getByRole("switch", { name: "Image generation" }));
    const invalidImage = within(screen.getByRole("dialog", { name: "Image generation" }));
    expect(invalidImage.getByRole("alert")).toHaveTextContent("Configure this provider before enabling image generation.");
    fireEvent.click(invalidImage.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const invalidFeature = within(screen.getByRole("region", { name: "Image generation" }));
    expect(invalidFeature.getByRole("switch")).toBeChecked();
    expect(invalidFeature.getByRole("alert")).toHaveTextContent("Configure this provider before enabling image generation.");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    fireEvent.click(invalidFeature.getByRole("button", { name: "Configure" }));
    const reopened = screen.getByRole("dialog", { name: "Image generation" });
    expect(within(reopened).getByRole("alert")).toHaveTextContent("Configure this provider before enabling image generation.");
    fireEvent.keyDown(reopened, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(invalidFeature.getByRole("switch"));
    expect(invalidFeature.getByRole("switch")).not.toBeChecked();
    expect(invalidFeature.queryByRole("alert")).not.toBeInTheDocument();
    await act(async () => {});
    expect(requestMutationMock).not.toHaveBeenCalled();

    await resetScenario();
    renderSettingsView({ initialSection: "capabilities", initialSettings: settingsPayload() });
    fireEvent.click(screen.getByRole("switch", { name: "Image generation" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Image generation" })).getByRole("button", { name: "Configure provider" }));
    expect(screen.getByRole("button", { name: "Models" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));
    expect(screen.getByRole("switch", { name: "Image generation" })).toBeChecked();
    expect(requestMutationMock).not.toHaveBeenCalled();

    await resetScenario();
    const rejectedPayload = settingsPayload();
    rejectedPayload.image_generation.providers = [{ name: "openrouter", label: "OpenRouter", configured: true }];
    requestMutationMock.mockRejectedValue(new Error("image generation provider is not configured"));
    renderSettingsView({ initialSection: "capabilities", initialSettings: rejectedPayload });
    fireEvent.click(screen.getByRole("switch", { name: "Image generation" }));
    const rejectedImage = within(screen.getByRole("dialog", { name: "Image generation" }));
    await waitFor(() => expect(rejectedImage.getByRole("alert")).toHaveTextContent("Configure this provider before enabling image generation."));
    fireEvent.click(rejectedImage.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const rejectedFeature = within(screen.getByRole("region", { name: "Image generation" }));
    await waitFor(() => expect(rejectedFeature.getByRole("alert")).toHaveTextContent("Configure this provider before enabling image generation."));
    expect(rejectedFeature.getByRole("switch")).toBeChecked();
    requestMutationMock.mockResolvedValue({ ...rejectedPayload, image_generation: { ...rejectedPayload.image_generation, enabled: true } });
    fireEvent.click(rejectedFeature.getByRole("button", { name: "Configure" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Image generation" })).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(rejectedFeature.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.image_generation.update", expect.objectContaining({ enabled: true }), 20_000,
    );

    await resetScenario();
    const focusedPayload = settingsPayload();
    focusedPayload.image_generation.enabled = true;
    focusedPayload.image_generation.providers = [{ name: "openrouter", label: "OpenRouter", configured: true }];
    let finish!: (value: SettingsPayload) => void;
    requestMutationMock.mockImplementationOnce(() => new Promise<SettingsPayload>((resolve) => { finish = resolve; }));
    renderSettingsView({ initialSection: "image", initialSettings: focusedPayload });
    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    const limit = screen.getByRole("spinbutton");
    fireEvent.focus(limit);
    fireEvent.change(limit, { target: { value: "2" } });
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.image_generation.update", expect.objectContaining({ max_images_per_turn: 2 }), 20_000,
    ));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("region", { name: "Image generation" })).getByRole("button", { name: "Configure" }));
    await act(async () => finish({ ...focusedPayload, image_generation: { ...focusedPayload.image_generation, max_images_per_turn: 2 } }));
    expect(screen.getByRole("dialog", { name: "Image generation" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    expect(screen.getByRole("spinbutton")).toHaveValue(2);
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
  });

  it("can leave settings after closing an invalid transcription language edit, or correct it and autosave", async () => {
    const user = userEvent.setup();
    const payload = { ...settingsPayload(), transcription: { ...DEFAULT_TRANSCRIPTION_SETTINGS, language: "en" } };
    requestMutationMock.mockImplementation(async (_action, args) => {
      if (args.language === "zh-CN") throw new Error("transcription language must be 2-3 lowercase letters");
      return { ...payload, transcription: { ...payload.transcription, language: args.language } };
    });
    const back = vi.fn();
    renderSettingsView({ initialSection: "capabilities", initialSettings: payload, showSidebar: true, onBackToChat: back });
    const openLanguage = async () => {
      await user.click(within(screen.getByRole("region", { name: "Transcription" })).getByRole("button", { name: "Configure" }));
      return within(screen.getByRole("dialog", { name: "Transcription" })).getByRole("textbox", { name: "Language" });
    };
    const enterInvalid = async (field: HTMLElement) => {
      await user.clear(field);
      await user.type(field, "zh-CN");
      await user.tab();
    };
    await enterInvalid(await openLanguage());
    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(back).toHaveBeenCalledOnce();
    const appearance = screen.getByRole("button", { name: "Appearance" });
    await user.click(appearance);
    expect(appearance).toHaveAttribute("aria-current", "page");
    await user.click(screen.getByRole("button", { name: "Capabilities" }));
    const field = await openLanguage();
    expect(field).toHaveValue("en");
    await enterInvalid(field);
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleErrorMessage(/2 or 3 letters/);
    expect(requestMutationMock).not.toHaveBeenCalled();
    await user.clear(field);
    await user.type(field, "zh");
    await user.tab();
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.transcription.update", { enabled: true, provider: "groq", model: "whisper-large-v3", language: "zh" }, 20_000,
    ));
    expect(field).not.toHaveAttribute("aria-invalid", "true");
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(await openLanguage()).toHaveValue("zh");
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
  });

  it("reveals web and transcription settings when enabled and keeps focused transcription drafts across parent refreshes", async () => {
    const webPayload = { ...settingsPayload(), runtime_config: { "tools.web.enable": false } };
    requestMutationMock.mockResolvedValue({
      ...webPayload, runtime_config: { "tools.web.enable": true },
    });
    renderSettingsView({ initialSection: "browser", initialSettings: webPayload });
    fireEvent.click(screen.getByRole("switch", { name: "Web access" }));
    expect(screen.getByRole("combobox", { name: "DuckDuckGo" })).toBeVisible();
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.web.enable": true } }, 20_000,
    ));

    await resetScenario();
    const voicePayload: SettingsPayload = { ...settingsPayload(), transcription: {
      enabled: false, provider: "groq", provider_configured: true, model: "whisper-large-v3",
      language: null,
      providers: [{ name: "groq", label: "Groq", configured: true }],
    } };
    renderSettingsView({ initialSection: "voice", initialSettings: voicePayload });
    fireEvent.click(screen.getByRole("switch", { name: "Transcription" }));
    expect(screen.getByRole("combobox", { name: "Groq" })).toBeVisible();
    expect(screen.getByDisplayValue("whisper-large-v3")).toBeVisible();

    await resetScenario();
    const nativePayload = {
      ...settingsPayload(), surface: "native" as const, runtime_surface: "native" as const,
      runtime_capabilities: { can_restart_engine: true, can_open_logs: true, can_export_diagnostics: true },
      transcription: { ...DEFAULT_TRANSCRIPTION_SETTINGS, enabled: true, language: "en" },
    };
    const saved = { ...nativePayload, requires_restart: true, restart_required_sections: ["browser"],
      restart_required_reasons: ["tools.web.fetch.use_jina_reader"], transcription: { ...nativePayload.transcription, language: "zh" } };
    const restart = vi.fn(async () => "fresh-token");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/settings") return jsonResponse(nativePayload);
      return jsonResponse({ apps: [], presets: [], installed_count: 0 });
    }));
    requestMutationMock.mockResolvedValueOnce(saved);
    let refreshParent!: (snapshot: SettingsPayload) => void;
    let parentSnapshot: SettingsPayload = nativePayload;
    const client = { requestMutation: requestMutationMock, status: "open",
      onStatus: (handler: (status: "open") => void) => { handler("open"); return () => {}; },
    } as never;
    function Parent() {
      const [snapshot, setSnapshot] = useState<SettingsPayload>(nativePayload);
      parentSnapshot = snapshot;
      refreshParent = setSnapshot;
      return <ClientProvider client={client} token="tok">
        <SettingsView themePreference="light" initialSection="voice" initialSettings={snapshot} showSidebar={false}
          onSettingsChange={setSnapshot} onNativeEngineRestart={restart}
          onChangeTheme={() => {}} onBackToChat={() => {}} onModelNameChange={() => {}} />
      </ClientProvider>;
    }
    render(<Parent />);
    await act(async () => {});
    const language = screen.getByPlaceholderText("Auto");
    fireEvent.focus(language);
    fireEvent.change(language, { target: { value: "zh" } });
    fireEvent.blur(language);
    await waitFor(() => expect(parentSnapshot.transcription?.language).toBe("zh"));
    expect(restart).not.toHaveBeenCalled();
    expect(screen.queryByText("Changes take effect after restart")).not.toBeInTheDocument();
    fireEvent.focus(language);
    fireEvent.change(language, { target: { value: "ja" } });
    expect(parentSnapshot.requires_restart).toBe(true);
    await act(async () => refreshParent({ ...saved, requires_restart: false, restart_required_sections: [], restart_required_reasons: [] }));
    expect(language).toHaveValue("ja");
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
  });

  it("saves optional-key, required-key, and concurrent credential drafts for web search providers", async () => {
    const optionalPayload = {
      ...settingsPayload(),
      web_search: {
        ...settingsPayload().web_search,
        provider: "duckduckgo",
        providers: [
          { name: "duckduckgo", label: "DuckDuckGo", credential: "none" as const },
          { name: "keenable", label: "Keenable", credential: "optional_api_key" as const },
        ],
      },
    };
    const updatedPayload = {
      ...optionalPayload,
      web_search: {
        ...optionalPayload.web_search,
        provider: "keenable",
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(optionalPayload);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    requestMutationMock.mockResolvedValueOnce(updatedPayload);

    renderSettingsView({ initialSection: "browser" });

    fireEvent.keyDown(await screen.findByRole("combobox", { name: /DuckDuckGo/ }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Keenable" }));

    await waitFor(() =>
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.web_search.update",
        {
          provider: "keenable",
          max_results: 5,
          timeout: 30,
          use_jina_reader: true,
        },
        20_000,
      ),
    );

    await resetScenario();
    let requiredPayload: SettingsPayload = settingsPayload();
    requiredPayload.web_search.providers.push({
      name: "deepseek", label: "DeepSeek", credential: "api_key",
    });
    requestMutationMock.mockImplementation(async (_method, update) => {
      requiredPayload = { ...requiredPayload, web_search: {
        ...requiredPayload.web_search, provider: update.provider, timeout: update.timeout,
        api_key_hint: "sk-d...key",
      } };
      return requiredPayload;
    });
    renderSettingsView({ initialSection: "browser", initialSettings: requiredPayload });

    fireEvent.keyDown(screen.getByRole("combobox", { name: "DuckDuckGo" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "DeepSeek" }));
    expect(await screen.findByText("Add the required credential before saving.")).toBeVisible();
    expect(requestMutationMock).not.toHaveBeenCalled();
    const key = screen.getByPlaceholderText("Enter API key");
    fireEvent.change(key, { target: { value: "sk-deepseek-search-key" } });
    fireEvent.blur(key);
    await act(async () => {});
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.web_search.update",
      { provider: "deepseek", api_key: "sk-deepseek-search-key", max_results: 5, timeout: 30, use_jina_reader: true },
      20_000,
    ));
    expect(await screen.findByText("sk-d...key")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    const timeout = screen.getAllByRole("spinbutton").find((input) => (input as HTMLInputElement).value === "30")!;
    fireEvent.change(timeout, { target: { value: "45" } });
    fireEvent.blur(timeout);
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.web_search.update",
      { provider: "deepseek", max_results: 5, timeout: 45, use_jina_reader: true },
      20_000,
    ));

    await resetScenario();
    const racePayload = settingsPayload();
    racePayload.web_search = { ...racePayload.web_search, provider: "deepseek", api_key_hint: "old-key",
      providers: [...racePayload.web_search.providers, { name: "deepseek", label: "DeepSeek", credential: "api_key" }] };
    let finish!: (value: SettingsPayload) => void;
    requestMutationMock.mockImplementationOnce(() => new Promise<SettingsPayload>((resolve) => { finish = resolve; }))
      .mockRejectedValueOnce(new Error("Search key not saved"))
      .mockResolvedValue({ ...racePayload, web_search: { ...racePayload.web_search, api_key_hint: "latest-key" } });
    renderSettingsView({ initialSection: "browser", initialSettings: racePayload });
    const credential = screen.getByText("old-key").parentElement!;
    fireEvent.click(within(credential).getByRole("button", { name: "Edit" }));
    const raceKey = credential.querySelector("input")!;
    fireEvent.focus(raceKey);
    fireEvent.change(raceKey, { target: { value: "first-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(1));
    fireEvent.focus(raceKey);
    fireEvent.change(raceKey, { target: { value: "latest-key" } });
    await act(async () => finish({ ...racePayload, web_search: { ...racePayload.web_search, api_key_hint: "first-key" } }));
    expect(raceKey).toBeVisible();
    expect(raceKey).toHaveValue("latest-key");
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    fireEvent.blur(raceKey);
    await act(async () => {});
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Search key not saved")).toBeVisible();
    expect(raceKey).toHaveValue("latest-key");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("latest-key")).toBeVisible();
    expect(requestMutationMock).toHaveBeenCalledTimes(3);
    expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.web_search.update", expect.objectContaining({ api_key: "latest-key" }), 20_000,
    );
  });

  it("saves the web proxy switch separately from the shared address in Advanced", async () => {
    let payload = { ...settingsPayload(), runtime_config: {
      "tools.web.enable": false, "tools.web.use_proxy": false,
      "network.proxy": "http://old-proxy.example:8080", "tools.web.user_agent": null,
    } } as SettingsPayload;
    requestMutationMock.mockImplementation(async (_method, update) => {
      payload = { ...payload, runtime_config: { ...payload.runtime_config, ...update.values },
        requires_restart: true, restart_required_sections: ["runtime"] };
      return payload;
    });
    renderSettingsView({ initialSection: "capabilities", initialSettings: payload });
    fireEvent.click(within(screen.getByRole("region", { name: "Web access" })).getByRole("button", { name: "Configure" }));
    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    const useProxy = screen.getByRole("switch", { name: "Use proxy" });
    expect(useProxy).not.toBeChecked();
    expect(screen.queryByRole("textbox", { name: /proxy/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Shared proxy")).not.toBeInTheDocument();
    fireEvent.click(useProxy);
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.web.use_proxy": true } }, 20_000,
    ));
    await waitFor(() => expect(useProxy).toBeEnabled());
    expect(useProxy).toBeChecked();
    fireEvent.click(useProxy);
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.runtime_config.update", { values: { "tools.web.use_proxy": false } }, 20_000,
    ));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Web access" })).getByRole("button", { name: "Close" }));
    expect(screen.getByRole("switch", { name: "Web access" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    const proxy = screen.getByRole("textbox", { name: "Shared proxy" });
    expect(proxy).toHaveAttribute("type", "text");
    expect(proxy).toHaveValue("http://old-proxy.example:8080");
    expect(screen.queryByRole("switch", { name: "Use proxy" })).not.toBeInTheDocument();
    const address = "http://user:secret@new-proxy.example:7890";
    fireEvent.change(proxy, { target: { value: address } });
    expect(proxy).toHaveValue("http://new-proxy.example:7890");
    expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
    fireEvent.click(within(screen.getByRole("region", { name: "Shared proxy" })).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.runtime_config.update", { values: { "network.proxy": address } }, 20_000,
    ));
    fireEvent.click(screen.getByRole("button", { name: "System" }));
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByLabelText("Shared proxy", { selector: "input" })).toHaveValue("http://new-proxy.example:7890");
    expect(screen.getByLabelText("Username")).toHaveValue("user");
    expect(screen.getByLabelText("Password")).toHaveValue("secret");
    expect(document.body).not.toHaveTextContent(address);
  });

  it("saves web and native host safety settings and refreshes settings with a fresh token after native restart", async () => {
    const webSafetyPayload = settingsPayload();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(webSafetyPayload);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    }));
    requestMutationMock.mockResolvedValueOnce({
      ...webSafetyPayload,
      advanced: { ...webSafetyPayload.advanced, webui_allow_local_service_access: false },
      requires_restart: true,
      restart_required_sections: ["runtime"],
    });

    renderSettingsView({ initialSection: "advanced" });

    expect(await screen.findByText("Web safety")).toBeInTheDocument();
    expect(screen.getByText("Default access")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Default Permission" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Full Access" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "Local services" }));

    await waitFor(() =>
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.network_safety.update",
        {
          webui_allow_local_service_access: false,
          webui_default_access_mode: "default",
        },
        20_000,
      ),
    );

    await resetScenario();
    const nativeCopyPayload = {
      ...settingsPayload(),
      surface: "native" as const,
      runtime_surface: "native" as const,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(nativeCopyPayload);
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }),
    );

    renderSettingsView({ initialSection: "advanced" });

    expect(await screen.findByText("App safety")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Local services" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Allow Full Access shell commands to reach services on this Mac.");

    await resetScenario();
    const restartPayload = {
      ...settingsPayload(),
      surface: "native" as const,
      runtime_surface: "native" as const,
      runtime_capabilities: {
        can_restart_engine: true,
        can_open_logs: true,
        can_export_diagnostics: true,
      },
    };
    const restartedPayload = {
      ...restartPayload,
      advanced: { ...restartPayload.advanced, webui_allow_local_service_access: false },
      requires_restart: true,
      restart_required_sections: ["runtime"],
      restart_required_reasons: ["tools.webui_allow_local_service_access"],
    };
    const refreshedPayload = {
      ...restartedPayload,
      requires_restart: false,
      restart_required_sections: [],
      restart_required_reasons: [],
    };
    const restartEngine = vi.fn(async () => "fresh-token");
    const fetchRestart = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (url === "/api/settings" && auth === "Bearer fresh-token") {
        return jsonResponse(refreshedPayload);
      }
      if (url === "/api/settings") return jsonResponse(restartPayload);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchRestart);
    requestMutationMock.mockResolvedValueOnce(restartedPayload);

    renderSettingsView({
      initialSection: "advanced",
      onNativeEngineRestart: restartEngine,
    });

    expect(await screen.findByText("App safety")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "Local services" }));

    expect(await screen.findByText("Changes take effect after restart")).toBeVisible();
    expect(restartEngine).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(restartEngine).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(fetchRestart).toHaveBeenCalledWith(
        "/api/settings",
        expect.objectContaining({
          headers: { Authorization: "Bearer fresh-token" },
        }),
      ),
    );
  });

  it("keeps the optional search key on blur and ordinary saves, and clears it only after confirmation", async () => {
    const optionalSavedPayload = {
      ...settingsPayload(),
      web_search: {
        ...settingsPayload().web_search,
        provider: "keenable",
        api_key_hint: "kn-1...99",
        providers: [
          { name: "duckduckgo", label: "DuckDuckGo", credential: "none" as const },
          { name: "keenable", label: "Keenable", credential: "optional_api_key" as const },
        ],
      },
    };
    const updated = { ...optionalSavedPayload.web_search, max_results: 8 };
    requestMutationMock.mockResolvedValueOnce({ ...optionalSavedPayload, web_search: updated })
      .mockResolvedValueOnce({ ...optionalSavedPayload, web_search: { ...updated, api_key_hint: null } });
    renderSettingsView({ initialSection: "browser", initialSettings: optionalSavedPayload });

    const credential = screen.getByText("kn-1...99").parentElement!;
    fireEvent.click(within(credential).getByRole("button", { name: "Edit" }));
    await act(async () => {});
    expect(requestMutationMock).not.toHaveBeenCalled();

    const keyInput = credential.querySelector("input")!;
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    expect(requestMutationMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await user.type(keyInput, "partial");
    const count = screen.getByDisplayValue("5");
    fireEvent.change(count, { target: { value: "8" } });
    fireEvent.blur(count);
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.web_search.update", { provider: "keenable", max_results: 8, timeout: 30, use_jina_reader: true }, 20_000,
    ));
    expect(keyInput).toHaveValue("partial");
    await user.clear(keyInput);
    const remove = screen.getByRole("button", { name: "Remove credentials" });
    await user.click(remove);
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    await user.click(remove);
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove credentials" }));

    await waitFor(() =>
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.web_search.update",
        {
          provider: "keenable",
          api_key: "",
          max_results: 8,
          timeout: 30,
          use_jina_reader: true,
        },
        20_000,
      ),
    );
  });

  it("cancels web search API key edits with Keep existing or Escape without erasing saved secrets", async () => {
    const user = userEvent.setup();
    const requiredSavedPayload = {
      ...settingsPayload(),
      web_search: {
        ...settingsPayload().web_search,
        provider: "deepseek",
        api_key_hint: "sk-d...key",
        providers: [
          { name: "duckduckgo", label: "DuckDuckGo", credential: "none" as const },
          { name: "deepseek", label: "DeepSeek", credential: "api_key" as const },
          { name: "keenable", label: "Keenable", credential: "optional_api_key" as const },
        ],
      },
    };
    requestMutationMock.mockResolvedValue({
      ...requiredSavedPayload,
      web: { ...requiredSavedPayload.web, fetch: { use_jina_reader: false } },
    });
    renderSettingsView({ initialSection: "browser", initialSettings: requiredSavedPayload });

    const editButton = () => within(screen.getByText("sk-d...key").parentElement!).getByRole("button", { name: "Edit" });
    await user.click(editButton());
    const keyInput = screen.getByLabelText("API key");
    expect(keyInput).toHaveFocus();
    await user.type(keyInput, "sk-partial-typo");
    await user.tab();
    expect(requestMutationMock).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(keyInput).toHaveAttribute("type", "text");
    await user.tab();
    expect(screen.getByRole("button", { name: "Keep existing" })).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Hide API key" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Keep existing" }));
    expect(requestMutationMock).not.toHaveBeenCalled();
    expect(screen.getByText("sk-d...key")).toBeVisible();
    expect(editButton()).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Keep existing" })).not.toBeInTheDocument();

    await user.click(editButton());
    expect(screen.getByLabelText("API key")).toHaveValue("");
    expect(screen.getByLabelText("API key")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(requestMutationMock).not.toHaveBeenCalled();
    expect(screen.getByText("sk-d...key")).toBeVisible();
    expect(editButton()).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    await user.click(screen.getByRole("switch", { name: "Jina reader" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.web_search.update",
      expect.objectContaining({ provider: "deepseek", use_jina_reader: false }),
      20_000,
    ));

    await resetScenario();
    const optionalSavedPayload = {
      ...settingsPayload(),
      web_search: {
        ...settingsPayload().web_search,
        provider: "keenable",
        api_key_hint: "kn-1...99",
        providers: [
          { name: "duckduckgo", label: "DuckDuckGo", credential: "none" as const },
          { name: "keenable", label: "Keenable", credential: "optional_api_key" as const },
        ],
      },
    };
    renderSettingsView({ initialSection: "browser", initialSettings: optionalSavedPayload });

    const editOptional = within(screen.getByText("kn-1...99").parentElement!).getByRole("button", { name: "Edit" });
    await user.click(editOptional);
    expect(screen.getByLabelText("API key")).toHaveFocus();
    await user.tab();
    await user.keyboard("{Escape}");
    expect(editOptional).toHaveFocus();
    expect(requestMutationMock).not.toHaveBeenCalled();

    await user.click(editOptional);
    await user.click(screen.getByRole("button", { name: "Keep existing" }));
    expect(requestMutationMock).not.toHaveBeenCalled();
    expect(screen.getByText("kn-1...99")).toBeVisible();
  });

  it("validates capability numbers inline without stuck saving, unblocks navigation via Unsaved changes dialog, and clears stale errors on section switch", async () => {
    const invalidPayload = settingsPayload();
    invalidPayload.image_generation.enabled = true;
    invalidPayload.image_generation.providers = [{ name: "openrouter", label: "OpenRouter", configured: true }];
    const back = vi.fn();
    renderSettingsView({
      initialSection: "image",
      initialSettings: invalidPayload,
      showSidebar: true,
      onBackToChat: back,
    });

    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    const limit = screen.getByRole("spinbutton");
    fireEvent.focus(limit);
    fireEvent.change(limit, { target: { value: "" } });
    fireEvent.blur(limit);

    expect(limit).toHaveAttribute("aria-invalid", "true");
    const rangeAlert = screen.getByRole("alert");
    expect(rangeAlert).toHaveTextContent("Enter a number between 1 and 8.");
    expect(limit.getAttribute("aria-describedby")).toContain(rangeAlert.id);
    expect(screen.queryByText("Saving")).not.toBeInTheDocument();
    expect(requestMutationMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    const blockedNav = await screen.findByRole("dialog", { name: "Unsaved changes" });
    expect(blockedNav).toHaveTextContent(/incomplete or invalid/i);
    fireEvent.click(within(blockedNav).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Capabilities" })).toHaveAttribute("aria-current", "page");

    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    const blockedExit = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(blockedExit).getByRole("button", { name: "Discard changes" }));
    expect(back).toHaveBeenCalledOnce();
    expect(requestMutationMock).not.toHaveBeenCalled();

    await resetScenario();
    const restart = vi.fn().mockRejectedValue(new Error("Engine restart failed"));
    renderSettingsView({
      initialSection: "appearance",
      showSidebar: true,
      initialSettings: {
        ...settingsPayload(),
        surface: "native",
        runtime_capabilities: { can_restart_engine: true, can_open_logs: false, can_export_diagnostics: false },
      },
      onNativeEngineRestart: restart,
    });
    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    expect(await screen.findByText("Engine restart failed")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Overview" }));
    await waitFor(() => expect(screen.queryByText("Engine restart failed")).not.toBeInTheDocument());
  });

  it("requires confirmation before enabling local service access or switching default access to Full Access, while re-tightening stays instant", async () => {
    let current: SettingsPayload = {
      ...settingsPayload(),
      advanced: {
        ...settingsPayload().advanced,
        webui_allow_local_service_access: false,
        webui_default_access_mode: "default",
      },
    };
    requestMutationMock.mockImplementation(async (_method, update) => {
      current = {
        ...current,
        advanced: {
          ...current.advanced,
          webui_allow_local_service_access: update.webui_allow_local_service_access,
          webui_default_access_mode: update.webui_default_access_mode,
        },
      };
      return current;
    });

    renderSettingsView({ initialSection: "advanced", initialSettings: current });

    const localServices = screen.getByRole("switch", { name: "Local services" });
    expect(localServices).not.toBeChecked();
    fireEvent.click(localServices);
    let dialog = await screen.findByRole("alertdialog", { name: "Allow local service access?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep blocked" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(localServices).not.toBeChecked();
    expect(requestMutationMock).not.toHaveBeenCalled();

    fireEvent.click(localServices);
    dialog = await screen.findByRole("alertdialog", { name: "Allow local service access?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow local services" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.network_safety.update",
      {
        webui_allow_local_service_access: true,
        webui_default_access_mode: "default",
      },
      20_000,
    ));
    await waitFor(() => expect(localServices).toBeChecked());

    fireEvent.click(screen.getByRole("button", { name: "Full Access" }));
    dialog = await screen.findByRole("alertdialog", { name: "Use Full Access by default?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep Default Permission" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(requestMutationMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Full Access" }));
    dialog = await screen.findByRole("alertdialog", { name: "Use Full Access by default?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Use Full Access" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.network_safety.update",
      {
        webui_allow_local_service_access: true,
        webui_default_access_mode: "full",
      },
      20_000,
    ));
    await waitFor(() => expect(screen.getByRole("button", { name: "Full Access" })).toHaveAttribute("aria-pressed", "true"));

    fireEvent.click(screen.getByRole("button", { name: "Default Permission" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.network_safety.update",
      {
        webui_allow_local_service_access: true,
        webui_default_access_mode: "default",
      },
      20_000,
    ));
  });
});
