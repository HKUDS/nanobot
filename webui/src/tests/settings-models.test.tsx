import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import type { ProviderModelsPayload, SettingsPayload } from "@/lib/types";
import { requestMutationMock, jsonResponse, settingsPayload, renderSettingsView, openPopover, installSettingsViewTestHooks } from "@/tests/settings-test-utils";

async function resetSubtest() {
  cleanup();
  await act(async () => {});
  localStorage.removeItem("nanobot-webui.settings-preferences");
  vi.useRealTimers();
  vi.restoreAllMocks();
  requestMutationMock.mockReset().mockResolvedValue(settingsPayload());
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
}

function settingsPayloadWithBackup() {
  const base = settingsPayload();
  const backupPreset = {
    ...base.model_presets[0],
    name: "backup",
    active: false,
    model: "anthropic/claude-sonnet-4",
    provider: "anthropic",
    resolved_provider: "anthropic",
  };
  return {
    backupPreset,
    payload: {
      ...base,
      model_presets: [base.model_presets[0], backupPreset],
      model_call_order: ["primary", "backup"],
      providers: [
        {
          name: "openai",
          label: "OpenAI",
          configured: true,
        },
        {
          name: "anthropic",
          label: "Anthropic",
          configured: true,
        },
      ],
    } satisfies SettingsPayload,
  };
}

function autoDynamicProviderPayload(
  options: {
    configured: boolean;
    hasApiKey: boolean;
    apiBase: string | null;
    apiKeyHint: string | null;
  },
): SettingsPayload {
  const base = settingsPayload();
  return {
    ...base,
    agent: {
      ...base.agent,
      model: "companyProxy/gpt-4o",
      provider: "companyProxy",
      resolved_provider: "companyProxy",
      has_api_key: options.hasApiKey,
    },
    model_presets: [
      {
        ...base.model_presets[0],
        model: "companyProxy/gpt-4o",
        provider: "auto",
        resolved_provider: "companyProxy",
      },
    ],
    providers: [
      {
        name: "companyProxy",
        label: "Company Proxy",
        configured: options.configured,
        auth_type: "api_key",
        api_key_required: false,
        api_key_hint: options.apiKeyHint,
        api_base: options.apiBase,
        default_api_base: null,
      },
    ],
  };
}

async function togglePresetEditor(name = "primary") {
  const row = await screen.findByTestId(`model-call-order-row-${name}`);
  fireEvent.click(within(row).getAllByRole("button")[0]);
}

function mockPresetRowLayout() {
  let top = 100;
  return screen.getAllByTestId(/^model-call-order-row-/).map((row, index) => {
    const rect = DOMRect.fromRect({ x: 0, y: top, width: 800, height: index === 0 ? 240 : 80 });
    vi.spyOn(row.closest('[role="listitem"]')!, "getBoundingClientRect").mockReturnValue(rect);
    top += rect.height + (index === 0 ? 72 : 8);
    return rect.top + rect.height / 2;
  });
}

async function openModelPicker() {
  const input = await screen.findByRole("combobox", { name: "Select model" });
  await openPopover(input);
  return input;
}

async function returnToPresetEditor() {
  const advanced = screen.queryByRole("dialog", { name: "Advanced options" });
  if (advanced) {
    fireEvent.click(within(advanced).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Advanced options" })).not.toBeInTheDocument());
  }
}

function presetSaveButton() {
  return within(screen.getByTestId("model-preset-editor")).getByRole("button", { name: "Save", hidden: true });
}

function expectPresetSaved() {
  expect(within(screen.getByTestId("model-preset-editor")).getByRole("button", { name: "Preset saved", hidden: true })).toBeDisabled();
}

function expectGuardedPresetSave() {
  const calls = requestMutationMock.mock.calls.length;
  const save = presetSaveButton();
  expect(save).toBeEnabled();
  fireEvent.click(save);
  expect(save).toHaveAccessibleDescription();
  expect(requestMutationMock).toHaveBeenCalledTimes(calls);
}

async function openPresetAdvancedOptions() {
  await togglePresetEditor();
  fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
}

function stubSettingsFetch(payload: SettingsPayload) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/settings") return jsonResponse(payload);
    if (url === "/api/settings/cli-apps") {
      return jsonResponse({ apps: [], installed_count: 0 });
    }
    if (url === "/api/settings/mcp-presets") {
      return jsonResponse({ presets: [], installed_count: 0 });
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("Settings models", () => {
  installSettingsViewTestHooks();

  it("saves request overrides in a preset and restores inheritance when cleared", async () => {
    const payload = settingsPayload();
    payload.providers = [{ name: "openai", label: "OpenAI", configured: true, advanced_fields: ["extra_headers", "extra_body", "extra_query"] }];
    payload.model_presets[0].provider = "openai";
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(payload)));
    requestMutationMock.mockImplementation(async (_action, args) => {
      if (args.extra_headers !== undefined) payload.model_presets[0].extra_headers = args.extra_headers ? JSON.parse(args.extra_headers) : null;
      return structuredClone(payload);
    });
    requestMutationMock.mockRejectedValueOnce(new Error("Could not save. Try again."));
    renderSettingsView({ initialSection: "models" });
    await openPresetAdvancedOptions();
    fireEvent.click(screen.getByRole("button", { name: "Headers Use provider settings Edit" }));
    let editor = screen.getByRole("dialog", { name: "Headers" });
    fireEvent.change(within(editor).getByRole("textbox", { name: "Headers" }), { target: { value: '{"X-Route":"preset"}' } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    expect(await within(editor).findByRole("alert")).toHaveTextContent("Could not save. Try again.");
    expect(within(editor).getByRole("textbox")).toHaveValue('{"X-Route":"preset"}');
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.model_configuration.update", { include_usage: false, name: "primary", extra_headers: '{"X-Route":"preset"}' }, 20_000,
    ));
    fireEvent.click(await screen.findByRole("button", { name: "Headers Entries: 1 Edit" }));
    editor = screen.getByRole("dialog", { name: "Headers" });
    fireEvent.change(within(editor).getByRole("textbox", { name: "Headers" }), { target: { value: "" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.model_configuration.update", { include_usage: false, name: "primary", extra_headers: "" }, 20_000,
    ));
    expect(await screen.findByRole("button", { name: "Headers Use provider settings Edit" })).toBeEnabled();
  });

  it("saves and restores preset API declarations, returning to automatic", async () => {
    let payload = settingsPayload();
    payload.providers = [{
      name: "openai", label: "OpenAI", configured: true,
      request_apis: ["chat_completions", "responses"],
    }];
    payload.model_presets[0].provider = "openai";
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(payload)));
    requestMutationMock.mockImplementation(async (action, args) => {
      expect(action).toBe("settings.model_configuration.update");
      payload = {
        ...payload,
        model_presets: payload.model_presets.map((preset) => ({ ...preset, api: args.api })),
      };
      return payload;
    });
    renderSettingsView({ initialSection: "models" });
    await togglePresetEditor();
    expect(screen.queryByRole("combobox", { name: "API connection" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    await openPopover(screen.getByLabelText("API connection"));
    expect(screen.getAllByRole("option")).toHaveLength(3);
    fireEvent.click(screen.getByRole("option", { name: "Responses" }));
    expect(screen.getByRole("switch", { name: "Try Chat Completions if Responses is unsupported" })).not.toBeChecked();
    await returnToPresetEditor();
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.model_configuration.update",
      { include_usage: false, name: "primary", api: { supported_apis: ["responses"], preferred_api: "responses" } },
      20_000,
    ));
    expectPresetSaved();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await openPresetAdvancedOptions();
    expect(screen.getByLabelText("API connection")).toHaveTextContent("Responses");
    fireEvent.click(screen.getByRole("switch", { name: "Try Chat Completions if Responses is unsupported" }));
    await returnToPresetEditor();
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.model_configuration.update",
      { include_usage: false, name: "primary", api: { supported_apis: ["responses", "chat_completions"], preferred_api: "responses" } },
      20_000,
    ));
    expectPresetSaved();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await openPresetAdvancedOptions();
    expect(screen.getByRole("switch", { name: "Try Chat Completions if Responses is unsupported" })).toBeChecked();
    await openPopover(screen.getByLabelText("API connection"));
    fireEvent.click(screen.getByRole("option", { name: "Responses" }));
    expect(screen.getByRole("switch", { name: "Try Chat Completions if Responses is unsupported" })).toBeChecked();
    expectPresetSaved();
    await openPopover(screen.getByLabelText("API connection"));
    fireEvent.click(screen.getByRole("option", { name: "Auto" }));
    expect(screen.queryByRole("switch", { name: "Try Chat Completions if Responses is unsupported" })).not.toBeInTheDocument();
    await returnToPresetEditor();
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.model_configuration.update", { include_usage: false, name: "primary", api: null }, 20_000,
    ));
  });

  it("saves Anthropic Messages for a custom gateway and explicit API after Auto provider model resolution", async () => {
    {
      let payload = settingsPayload();
      payload.providers = [{
        name: "tenant", label: "Tenant", configured: true,
        request_apis: ["chat_completions", "responses", "anthropic_messages"],
      }];
      payload.model_presets[0].provider = "tenant";
      payload.model_presets[0].resolved_provider = "tenant";
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(payload)));
      requestMutationMock.mockImplementation(async (action, args) => {
        expect(action).toBe("settings.model_configuration.update");
        payload = {
          ...payload,
          model_presets: payload.model_presets.map((preset) => ({ ...preset, api: args.api })),
        };
        return payload;
      });
      renderSettingsView({ initialSection: "models" });
      await openPresetAdvancedOptions();
      await openPopover(screen.getByLabelText("API connection"));
      expect(screen.getAllByRole("option")).toHaveLength(4);
      fireEvent.click(screen.getByRole("option", { name: "Anthropic Messages" }));
      expect(screen.queryByRole("switch", { name: "Try Chat Completions if Responses is unsupported" })).not.toBeInTheDocument();
      await returnToPresetEditor();
      await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
        "settings.model_configuration.update",
        { include_usage: false, name: "primary", api: { supported_apis: ["anthropic_messages"], preferred_api: "anthropic_messages" } },
        20_000,
      ));
      expectPresetSaved();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await openPresetAdvancedOptions();
      expect(screen.getByLabelText("API connection")).toHaveTextContent("Anthropic Messages");
      expectPresetSaved();
      await openPopover(screen.getByLabelText("API connection"));
      fireEvent.click(screen.getByRole("option", { name: "Responses" }));
      expect(screen.getByRole("switch", { name: "Try Chat Completions if Responses is unsupported" })).not.toBeChecked();
      await resetSubtest();
    }

    const payload = settingsPayload();
    payload.model_presets[0] = {
      ...payload.model_presets[0], provider: "auto", model: "anthropic/claude-sonnet-4",
      resolved_provider: "anthropic",
    };
    payload.providers = [
      { name: "anthropic", label: "Anthropic", configured: true, request_apis: ["anthropic_messages"] },
      { name: "openai", label: "OpenAI", configured: true, request_apis: ["chat_completions", "responses"] },
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname !== "/api/settings/model-api") return jsonResponse(payload);
      return jsonResponse(url.searchParams.get("model")?.startsWith("gpt")
        ? { provider: "openai", api: "chat_completions" }
        : { provider: "anthropic", api: "anthropic_messages" });
    }));
    requestMutationMock.mockImplementation(async (_action, args) => {
      payload.model_presets = payload.model_presets.map((preset) => preset.name !== args.name ? preset : {
        ...preset, model: args.model ?? preset.model, api: args.api ?? preset.api,
      });
      return { ...payload };
    });
    renderSettingsView({ initialSection: "models", initialSettings: payload });
    await openPresetAdvancedOptions();
    await returnToPresetEditor();
    const search = await openModelPicker();
    fireEvent.change(search, { target: { value: "gpt-4o" } });
    fireEvent.keyDown(search, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    await waitFor(() => expect(screen.getByLabelText("API connection")).toHaveTextContent("Auto (Chat Completions)"));
    await openPopover(screen.getByLabelText("API connection"));
    fireEvent.click(screen.getByRole("option", { name: "Responses" }));
    await returnToPresetEditor();
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.model_configuration.update", {
        include_usage: false, name: "primary",
        api: { supported_apis: ["responses"], preferred_api: "responses" },
      }, 20_000,
    ));
  });

  it("uses cached Codex options without discovery, then updates the draft from the opened catalog", async () => {
    const payload = settingsPayload();
    const model = "catalog-only-model";
    payload.providers = [{ name: "openai_codex", label: "Codex", configured: true, model_catalog: "hybrid",
      codex_fast_mode_supported: true, codex_ultrafast_models: [], supports_output_limit: false }];
    Object.assign(payload.model_presets[0], { model, provider: "openai_codex", resolved_provider: "openai_codex",
      reasoning_effort_values: ["cached"] });
    const fetchCatalog = vi.fn(() => jsonResponse({ provider: "openai_codex", status: "available", catalog_kind: "hybrid",
      models: [{ id: `openai-codex/${model}`, reasoning_efforts: ["refreshed"], supports_ultrafast: true }], model_count: 1 }));
    vi.stubGlobal("fetch", vi.fn(async (input) => String(input).includes("/provider-models?") ? fetchCatalog() : jsonResponse(payload)));
    renderSettingsView({ initialSection: "models", initialSettings: payload });
    await togglePresetEditor();
    expect(screen.queryByRole("button", { name: "Ultrafast" })).not.toBeInTheDocument();
    const advanced = screen.getByRole("button", { name: /Advanced options/ });
    expect(advanced).not.toHaveTextContent("Max");
    fireEvent.click(advanced);
    expect(screen.queryByRole("textbox", { name: "Max output tokens" })).not.toBeInTheDocument();
    await returnToPresetEditor();
    expect(fetchCatalog).not.toHaveBeenCalled();
    const picker = await openModelPicker();
    await waitFor(() => expect(fetchCatalog).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(picker, { key: "Escape" });
    expect(await screen.findByRole("button", { name: "Ultrafast" })).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Reasoning effort"));
    expect(await screen.findByRole("option", { name: "refreshed" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "cached" })).not.toBeInTheDocument();
  });

  it("saves Codex fast modes without editing connection and preserves existing Chat API preference on rename", async () => {
    for (const { model, label, modeValue } of [
      { model: "gpt-5.6-sol", label: "Off", modeValue: false },
      { model: "openai-codex/gpt-6.2-sol", label: "Ultrafast", modeValue: "ultrafast" },
    ] as const) {
      const payload = settingsPayload();
      payload.providers = [{ name: "openai_codex", label: "Codex", configured: true, codex_fast_mode_supported: true,
        codex_ultrafast_models: ["gpt-6.2-sol"], extra_body: { service_tier: "priority" } }];
      Object.assign(payload.model_presets[0], {
        provider: "openai_codex", resolved_provider: "openai_codex", model, codex_fast_mode: null,
      });
      requestMutationMock.mockResolvedValue(payload);
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      fireEvent.click(await screen.findByRole("button", { name: /primary/i }));
      const mode = within(screen.getByRole("group", { name: "Fast" }));
      const fast = mode.getByRole("button", { name: /^Fast$/ });
      expect(fast, label).toHaveAttribute("aria-pressed", "true");
      expect(requestMutationMock, label).not.toHaveBeenCalled();
      if (modeValue === false) expect(mode.queryByRole("button", { name: "Ultrafast" }), label).not.toBeInTheDocument();
      fireEvent.click(modeValue === false ? fast : mode.getByRole("button", { name: label }));
      fireEvent.click(presetSaveButton());
      await waitFor(() => expect(requestMutationMock, label).toHaveBeenCalledWith(
        "settings.model_configuration.update", { include_usage: false, name: "primary", codex_fast_mode: modeValue }, 20_000,
      ));
      await resetSubtest();
    }

    const payload = settingsPayload();
    payload.providers = [{
      name: "openai", label: "OpenAI", configured: true,
      request_apis: ["chat_completions", "responses"],
    }];
    payload.model_presets[0].api = {
      supported_apis: ["chat_completions", "responses"], preferred_api: "chat_completions",
    };
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(payload)));
    requestMutationMock.mockResolvedValue(payload);
    renderSettingsView({ initialSection: "models" });
    await togglePresetEditor();
    expect(screen.queryByRole("combobox", { name: "API connection" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Advanced options/ })).toHaveAttribute("aria-expanded", "false");
    expectPresetSaved();
    fireEvent.change(screen.getByLabelText("Preset name"), { target: { value: "Renamed" } });
    await returnToPresetEditor();
    fireEvent.click(presetSaveButton());
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.model_configuration.update", { include_usage: false, name: "primary", new_name: "Renamed" }, 20_000,
    ));
  });

  it("resolves host automatic API labels, updates Auto without changing declaration, and discards stale reasoning resolutions", async () => {
    {
      const payload = settingsPayload();
      payload.model_presets[0].provider = "openai";
      payload.providers = [{
        name: "openai", label: "OpenAI", configured: true,
        request_apis: ["chat_completions", "responses"],
      }];
      let finishHigh!: (response: Response) => void;
      const highResponse = new Promise<Response>((resolve) => { finishHigh = resolve; });
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname !== "/api/settings/model-api") return jsonResponse(payload);
        if (url.searchParams.get("reasoning_effort") === "high") return highResponse;
        return jsonResponse({ provider: "openai", api: "chat_completions" });
      });
      vi.stubGlobal("fetch", fetchMock);
      requestMutationMock.mockImplementation(async (_action, args) => {
        payload.model_presets = payload.model_presets.map((preset) => ({
          ...preset, reasoning_effort: args.reasoning_effort ?? preset.reasoning_effort,
        }));
        return { ...payload };
      });
      renderSettingsView({ initialSection: "models" });
      await openPresetAdvancedOptions();
      await waitFor(() => expect(screen.getByLabelText("API connection")).toHaveTextContent("Auto (Chat Completions)"));
      expectPresetSaved();
      await openPopover(screen.getByLabelText("API connection"));
      expect(screen.getByRole("option", { name: "Auto (Chat Completions)" })).toHaveAttribute("aria-selected", "true");
      fireEvent.click(screen.getByRole("option", { name: "Auto (Chat Completions)" }));
      await returnToPresetEditor();
      fireEvent.change(screen.getByLabelText("Reasoning effort"), { target: { value: "high" } });
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("reasoning_effort=high"))).toBe(true));
      await returnToPresetEditor();
      fireEvent.change(screen.getByLabelText("Reasoning effort"), { target: { value: "none" } });
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("reasoning_effort=none"))).toBe(true));
      await waitFor(() => expect(screen.getByLabelText("API connection")).toHaveTextContent("Auto (Chat Completions)"));
      await act(async () => { finishHigh(jsonResponse({ provider: "openai", api: "responses" })); });
      expect(screen.getByLabelText("API connection")).toHaveTextContent("Auto (Chat Completions)");
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.model_configuration.update", { include_usage: false, name: "primary", reasoning_effort: "high" }, 20_000,
      );
      await resetSubtest();
    }

    const payload = settingsPayload();
    payload.model_presets[0].provider = "openai";
    payload.providers = [{
      name: "openai", label: "OpenAI", configured: true,
      request_apis: ["chat_completions", "responses"],
    }];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname !== "/api/settings/model-api") return jsonResponse(payload);
      return jsonResponse({
        provider: "openai", api: url.searchParams.get("reasoning_effort") === "high" ? "responses" : "chat_completions",
      });
    }));
    renderSettingsView({ initialSection: "models" });
    await openPresetAdvancedOptions();
    await waitFor(() => expect(screen.getByLabelText("API connection")).toHaveTextContent("Auto (Chat Completions)"));
    await returnToPresetEditor();
    fireEvent.change(screen.getByLabelText("Reasoning effort"), { target: { value: "high" } });
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    await waitFor(() => expect(screen.getByLabelText("API connection")).toHaveTextContent("Auto (Responses)"));
    await returnToPresetEditor();
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.model_configuration.update", { include_usage: false, name: "primary", reasoning_effort: "high" }, 20_000,
    ));
  });

  it("leaves automatic API unconfirmed for unsupported results and hides API controls when request APIs are undeclared", async () => {
    for (const api of ["future_api", null]) {
      const payload = settingsPayload();
      payload.providers = [{
        name: "openai", label: "OpenAI", configured: true,
        request_apis: ["chat_completions", "responses"],
      }];
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input).includes("/model-api?")
        ? jsonResponse({ provider: "openai", api }) : jsonResponse(payload));
      vi.stubGlobal("fetch", fetchMock);
      renderSettingsView({ initialSection: "models" });
      await openPresetAdvancedOptions();
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/model-api?")), String(api)).toBe(true));
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByLabelText("API connection"), String(api)).toHaveTextContent(/^Auto$/);
      expectPresetSaved();
      await resetSubtest();
    }

    for (const requestAPIs of [undefined, ["future_api"], ["future_api", "future_api_v2"], "responses"]) {
      const payload = settingsPayload();
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
        ...payload,
        providers: [{ name: "openai", label: "OpenAI", configured: true, request_apis: requestAPIs }],
      })));
      renderSettingsView({ initialSection: "models" });
      await openPresetAdvancedOptions();
      expect(screen.queryByRole("combobox", { name: "API connection" }), JSON.stringify(requestAPIs)).not.toBeInTheDocument();
      await resetSubtest();
    }
  });

  it("shows fixed single-API connections for Codex, Anthropic, and Bedrock", async () => {
    for (const [provider, label, api, apiLabel] of [
      ["openai_codex", "OpenAI Codex", "responses", "Responses"],
      ["anthropic", "Anthropic", "anthropic_messages", "Anthropic Messages"],
      ["bedrock", "AWS Bedrock", "bedrock_converse", "Bedrock Converse"],
    ] as const) {
      const payload = settingsPayload();
      payload.providers = [{ name: provider, label, configured: true, request_apis: [api] }];
      payload.model_presets[0].provider = provider;
      payload.model_presets[0].resolved_provider = provider;
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(payload)));
      renderSettingsView({ initialSection: "models" });
      await openPresetAdvancedOptions();
      expect(screen.getByText(apiLabel, { exact: true }), provider).toBeVisible();
      expect(screen.queryByRole("combobox", { name: "API connection" }), provider).not.toBeInTheDocument();
      expect(screen.queryByRole("switch"), provider).not.toBeInTheDocument();
      expectPresetSaved();
      await resetSubtest();
    }
  });

  it("reauthenticates from the catalog via manual, poll, and direct flows while preserving the preset draft", async () => {
    for (const mode of ["manual", "poll", "direct"] as const) {
      const payload = settingsPayload();
      payload.providers = [{
        name: "openai_codex", label: "OpenAI Codex", configured: true,
        auth_type: "oauth", model_catalog: "hybrid", oauth_login_supported: true,
      }];
      let recovered = false;
      const signedIn = () => {
        recovered = true;
        return { ...payload, providers: payload.providers.map((row) => ({ ...row })) };
      };
      requestMutationMock.mockImplementation(async (action, args) => {
        if (action === "settings.provider.oauth_login") {
          return mode === "direct" ? signedIn() : {
            status: "authorization_required", provider: "openai_codex", flow_id: "flow-test",
            authorization_url: "https://example.com/authorize", expires_in: 600,
            completion_input: "callback_url",
          };
        }
        if (action === "settings.provider.oauth_complete") {
          return mode === "manual" && !args.authorization_response
            ? { status: "pending", provider: "openai_codex", flow_id: "flow-test" }
            : signedIn();
        }
        throw new Error(`Unexpected mutation: ${action}`);
      });
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/provider-models?")) return jsonResponse({
          provider: "openai_codex", label: "OpenAI Codex", status: "available", catalog_kind: "hybrid",
          source: recovered ? "remote" : "fallback", error_kind: recovered ? null : "auth_required",
          models: [{ id: recovered ? "openai-codex/new-model" : "openai-codex/offline-model" }], model_count: 1,
        });
        return jsonResponse(payload);
      }));
      renderSettingsView({ initialSection: "models" });
      fireEvent.click(await screen.findByRole("button", { name: "New preset" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Preset name" }), {
        target: { value: "My unsaved preset" },
      });
      await openModelPicker();
      fireEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
      if (mode === "manual") {
        fireEvent.change(await screen.findByRole("textbox", { name: "Callback URL" }), {
          target: { value: "http://localhost:1455/auth/callback?code=fixture&state=test" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Finish sign-in" }));
      }
      await waitFor(() => expect(recovered, mode).toBe(true), { timeout: 3000 });
      expect(screen.getByRole("textbox", { name: "Preset name" }), mode).toHaveValue("My unsaved preset");
      await openModelPicker();
      expect(await screen.findByRole("option", { name: /openai-codex\/new-model/ }), mode).toBeVisible();
      expect(screen.queryByText("Authorization expired. Please sign in again."), mode).not.toBeInTheDocument();
      expect(requestMutationMock.mock.calls.every(([action]) => action.startsWith("settings.provider.oauth_")), mode).toBe(true);
      await resetSubtest();
    }
  });

  it("uses preset name as canonical identity, edits legacy case-conflicting presets, renames presets, and maps 409 conflicts", async () => {
    {
      const payload = settingsPayload();
      payload.model_presets[0] = { ...payload.model_presets[0], name: "openai" };
      payload.model_call_order = ["openai"];
      payload.agent.model_preset = "openai";
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      await togglePresetEditor("openai");
      const editor = screen.getByTestId("model-preset-editor");
      expect(within(editor).getByText("Preset name")).toBeInTheDocument();
      expect(within(editor).getByRole("textbox", { name: "Preset name" })).toHaveValue("openai");
      await resetSubtest();
    }

    {
      const payload = settingsPayload();
      const primary = { ...payload.model_presets[0], name: "Fast", active: true };
      const legacyConflict = { ...primary, name: "fast", active: false };
      const legacyPayload: SettingsPayload = {
        ...payload,
        agent: { ...payload.agent, model_preset: "Fast" },
        model_presets: [primary, legacyConflict],
        model_call_order: ["Fast", "fast"],
      };
      requestMutationMock.mockResolvedValueOnce(legacyPayload);
      renderSettingsView({ initialSection: "models", initialSettings: legacyPayload });
      await togglePresetEditor("Fast");
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      fireEvent.change(screen.getByLabelText("Temperature"), { target: { value: "0.4" } });
      await returnToPresetEditor();
      await waitFor(() => {
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.model_configuration.update",
          { include_usage: false, name: "Fast", temperature: 0.4 },
          20_000,
        );
      });
      await resetSubtest();
    }

    {
      const payload = settingsPayload();
      const renamedPayload: SettingsPayload = {
        ...payload,
        agent: { ...payload.agent, model_preset: "Codex" },
        model_presets: payload.model_presets.map((preset) => ({ ...preset, name: "Codex" })),
        model_call_order: ["Codex"],
      };
      requestMutationMock.mockResolvedValueOnce(renamedPayload);
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      await togglePresetEditor();
      const nameInput = screen.getByRole("textbox", { name: "Preset name" });
      fireEvent.change(nameInput, { target: { value: "Codex" } });
      fireEvent.blur(nameInput);
      expect(await screen.findByRole("button", { name: "Preset saved" })).toBeDisabled();
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.model_configuration.update", { include_usage: false, name: "primary", new_name: "Codex" }, 20_000,
      );
      expect(await screen.findByTestId("model-call-order-row-Codex")).toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Preset name" })).toHaveValue("Codex");
      await resetSubtest();
    }

    const payload = settingsPayload();
    let rejectRename!: (reason: unknown) => void;
    requestMutationMock.mockImplementationOnce(() => new Promise((_, reject) => { rejectRename = reject; }));
    renderSettingsView({ initialSection: "models", initialSettings: payload });
    await togglePresetEditor();
    const nameInput = screen.getByRole("textbox", { name: "Preset name" });
    fireEvent.change(nameInput, { target: { value: "Codex" } });
    fireEvent.blur(nameInput);
    fireEvent.click(presetSaveButton());
    expect(await screen.findByTestId("model-call-order-row-Codex")).toBeInTheDocument();
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("model-call-order-row-primary")).not.toBeInTheDocument();
    await act(async () => { rejectRename(new ApiError(409, "configuration already exists")); });
    expect(await screen.findByRole("alert")).toHaveTextContent("A preset with this name already exists.");
    expect(screen.getByTestId("model-call-order-row-primary")).toBeInTheDocument();
    expect(nameInput).toHaveValue("Codex");
    expect(nameInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByRole("button", { name: "Preset saved" })).not.toBeInTheDocument();
    expect(nameInput).toHaveFocus();
  });

  it("keeps the draft and reports a migration conflict without blaming the preset name", async () => {
    const message = "convert the existing model configuration to presets first";
    requestMutationMock.mockRejectedValueOnce(new ApiError(409, message));
    renderSettingsView({ initialSection: "models", initialSettings: settingsPayloadWithBackup().payload });
    fireEvent.click(screen.getByRole("button", { name: "New preset" }));
    const name = screen.getByRole("textbox", { name: "Preset name" });
    fireEvent.change(name, { target: { value: "Writer" } });
    const model = await openModelPicker();
    fireEvent.change(model, { target: { value: "openai/gpt-4o-mini" } });
    fireEvent.keyDown(model, { key: "Enter" });
    fireEvent.click(presetSaveButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Convert primary and fallback models to presets.");
    expect(name).toBeInTheDocument();
    expect(name).toHaveValue("Writer");
    expect(name).not.toHaveAttribute("aria-invalid", "true");
  });

  it("opens preset editor and advanced options dialogs, protects primary deletion, and preserves advanced drafts", async () => {
    {
      stubSettingsFetch(settingsPayload());
      renderSettingsView({ initialSection: "models" });
      const row = await screen.findByTestId("model-call-order-row-primary");
      const trigger = within(row).getAllByRole("button")[0];
      expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
      fireEvent.click(trigger);

      const editor = screen.getByTestId("model-preset-editor");
      expect(trigger).toHaveAttribute("aria-pressed", "true");
      expect(row.closest('[role="listitem"]')).toBeInTheDocument();
      expect(row.closest('[role="list"]')).toBeInTheDocument();
      expect(screen.getByRole("dialog", { name: "primary" })).toContainElement(editor);
      expect(within(editor).getByRole("textbox", { name: "Preset name" })).toHaveValue("primary");
      const deleteButton = within(editor).getByRole("button", { name: "Delete" });
      expect(deleteButton).toBeDisabled();
      expect(deleteButton).toHaveAttribute("aria-describedby", "model-preset-delete-hint");
      expect(within(editor).getByText("Cannot delete the primary model")).toBeInTheDocument();

      fireEvent.click(await screen.findByRole("button", { name: /Advanced options/ }));
      expect(within(screen.getByRole("dialog", { name: "Advanced options" })).getByText("Context window")).toBeInTheDocument();
      expect(screen.getByText("Temperature")).toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Context window" })).toHaveValue("200k");
      await returnToPresetEditor();
      const reasoningEffort = screen.getByLabelText("Reasoning effort");
      expect(reasoningEffort).toHaveProperty("type", "text");
      fireEvent.change(reasoningEffort, { target: { value: "provider-native-mode" } });
      expect(reasoningEffort).toHaveValue("provider-native-mode");
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await resetSubtest();
    }

    const payload = settingsPayload();
    requestMutationMock.mockResolvedValue({
      ...payload, model_presets: payload.model_presets.map((preset) => ({ ...preset, context_window_tokens: 128000 })),
    });
    renderSettingsView({ initialSection: "models", initialSettings: payload });
    await togglePresetEditor();
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    const advanced = screen.getByRole("dialog", { name: "Advanced options" });
    fireEvent.change(within(advanced).getByLabelText("Context window"), { target: { value: "128k" } });
    fireEvent.click(within(advanced).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Advanced options" })).not.toBeInTheDocument());
    expect(screen.getByTestId("model-preset-editor")).toBeVisible();
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    expect(within(screen.getByRole("dialog", { name: "Advanced options" })).getByLabelText("Context window")).toHaveValue("128k");
  });

  it("saves custom context budgets and formats restored values", async () => {
    for (const [input, tokens, restored] of [
      ["128000", 128000, "128k"],
      ["131072", 131072, "131072"],
      ["272k", 272000, "272k"],
      ["256K", 256000, "256k"],
      ["1.5m", 1500000, "1500k"],
      ["1.001k", 1001, "1001"],
    ] as const) {
      const payload = settingsPayload();
      requestMutationMock.mockResolvedValue({
        ...payload,
        model_presets: payload.model_presets.map((preset) => ({ ...preset, context_window_tokens: tokens })),
      });
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      await togglePresetEditor();
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      fireEvent.change(screen.getByRole("textbox", { name: "Context window" }), { target: { value: input } });
      await returnToPresetEditor();
      await waitFor(() => expect(requestMutationMock, input).toHaveBeenCalledWith(
        "settings.model_configuration.update", expect.objectContaining({ context_window_tokens: tokens }), expect.any(Number),
      ));
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      expect(screen.getByRole("textbox", { name: "Context window" }), input).toHaveValue(restored);
      await resetSubtest();
    }
  });

  it("keeps invalid context inputs unsaved across all malformed formats", async () => {
    for (const value of ["", "0", "-1", "1.5", "abc", "2ki", "0.0001k", "9007199254740992"]) {
      renderSettingsView({ initialSection: "models", initialSettings: settingsPayload() });
      await togglePresetEditor();
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      const input = screen.getByRole("textbox", { name: "Context window" });
      vi.useFakeTimers();
      fireEvent.change(input, { target: { value } });
      expect(input, value).toHaveAttribute("aria-invalid", "true");
      expect(input, value).toHaveAccessibleDescription("Enter a positive token count, such as 200k, 1m, or 131072.");
      await act(() => vi.advanceTimersByTimeAsync(750));
      vi.useRealTimers();
      expect(requestMutationMock, value).not.toHaveBeenCalled();
      expect(input, value).toHaveValue(value);
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await act(async () => {});
      expect(screen.getByRole("dialog", { name: "Advanced options" }), value).toContainElement(input);
      expectGuardedPresetSave();
      await resetSubtest();
    }
  });

  it("saves abbreviated output budgets as integers and closes the preset editor only after deletion succeeds", async () => {
    {
      let payload = settingsPayload();
      requestMutationMock.mockImplementation(async (_action, args) => {
        payload = {
          ...payload,
          model_presets: payload.model_presets.map((preset) => ({ ...preset, max_tokens: args.max_tokens })),
        };
        return payload;
      });
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      await openPresetAdvancedOptions();
      let input = screen.getByRole("textbox", { name: "Max output tokens" });
      fireEvent.change(input, { target: { value: "32K" } });
      await returnToPresetEditor();
      await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
        "settings.model_configuration.update", expect.objectContaining({ max_tokens: 32000 }), expect.any(Number),
      ));
      expectPresetSaved();
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      input = screen.getByRole("textbox", { name: "Max output tokens" });
      expect(input).toHaveValue("32k");
      requestMutationMock.mockClear();
      vi.useFakeTimers();
      fireEvent.change(input, { target: { value: "" } });
      expect(input).toHaveAttribute("aria-invalid", "true");
      expectGuardedPresetSave();
      await act(() => vi.advanceTimersByTimeAsync(750));
      vi.useRealTimers();
      expect(requestMutationMock).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: "8.192k" } });
      await returnToPresetEditor();
      await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
        "settings.model_configuration.update", expect.objectContaining({ max_tokens: 8192 }), expect.any(Number),
      ));
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      input = screen.getByRole("textbox", { name: "Max output tokens" });
      fireEvent.change(input, { target: { value: "auto" } });
      await returnToPresetEditor();
      await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
        "settings.model_configuration.update", expect.objectContaining({ max_tokens: "auto" }), expect.any(Number),
      ));
      await resetSubtest();
    }

    for (const success of [true, false]) {
      const { payload } = settingsPayloadWithBackup();
      let finishDelete!: (value: SettingsPayload) => void;
      let failDelete!: (error: Error) => void;
      requestMutationMock.mockImplementationOnce(() => new Promise<SettingsPayload>((resolve, reject) => {
        finishDelete = resolve;
        failDelete = reject;
      }));
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      fireEvent.click(within(screen.getByTestId("model-call-order-row-backup")).getByRole("button", { name: "Configure" }));
      fireEvent.click(within(screen.getByTestId("model-preset-editor")).getByRole("button", { name: "Delete" }));
      const confirmation = screen.getByRole("dialog", { name: "Delete model preset?" });
      fireEvent.click(within(confirmation).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(requestMutationMock, String(success)).toHaveBeenCalledWith(
        "settings.model_configuration.delete", { name: "backup" }, 20_000,
      ));
      expect(screen.queryByTestId("model-call-order-row-backup"), String(success)).not.toBeInTheDocument();
      expect(within(confirmation).getByRole("button", { name: /Deleting/ }), String(success)).toBeDisabled();
      fireEvent.keyDown(confirmation, { key: "Escape" });
      expect(confirmation, String(success)).toBeVisible();
      fireEvent.pointerDown(confirmation.closest("[data-dialog-backdrop]")!);
      expect(confirmation, String(success)).toBeVisible();
      if (success) {
        await act(async () => finishDelete({
          ...payload,
          model_presets: payload.model_presets.filter((preset) => preset.name !== "backup"),
          model_call_order: ["primary"],
        }));
        await waitFor(() => expect(screen.queryByTestId("model-preset-editor"), "success").not.toBeInTheDocument());
        expect(screen.queryByTestId("model-call-order-row-backup"), "success").not.toBeInTheDocument();
      } else {
        await act(async () => failDelete(new Error("Delete failed")));
        expect(await within(confirmation).findByRole("alert"), "failure").toHaveTextContent("Delete failed");
        expect(screen.getByTestId("model-call-order-row-backup"), "failure").toBeInTheDocument();
        expect(within(confirmation).getByRole("button", { name: "Delete" }), "failure").toBeEnabled();
        expect(screen.getByTestId("model-preset-editor"), "failure").toBeInTheDocument();
      }
      await resetSubtest();
    }
  });

  it("shows saved preset summaries inside the shared layout and preserves per-preset summaries across primary changes", async () => {
    for (const showSidebar of [true, false]) {
      const payload = settingsPayload();
      payload.model_presets[0].context_window_tokens = 262_144;
      payload.model_presets[0].max_tokens = 32_768;
      renderSettingsView({ initialSection: "models", initialSettings: payload, showSidebar });

      expect(screen.queryAllByRole("heading", { name: "Models" }), String(showSidebar)).toHaveLength(showSidebar ? 0 : 1);
      expect(screen.getByRole("heading", { name: "Model presets" }), String(showSidebar)).toHaveClass("settings-section-title");
      expect(screen.queryByRole("heading", { name: "Fallback presets" }), String(showSidebar)).not.toBeInTheDocument();
      const summary = within(screen.getByTestId("model-call-order-row-primary"));
      expect(summary.getByText(payload.model_presets[0].model), String(showSidebar)).toBeInTheDocument();
      expect(summary.getByText("256K Default"), String(showSidebar)).toBeInTheDocument();

      await togglePresetEditor();
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      fireEvent.change(screen.getByLabelText("Context window"), { target: { value: "128k" } });
      expect(summary.getByText("256K Default"), String(showSidebar)).toBeInTheDocument();
      await resetSubtest();
    }

    const { payload } = settingsPayloadWithBackup();
    payload.model_presets[0].context_window_tokens = 262_144;
    payload.model_presets[1].context_window_tokens = 128_000;
    payload.model_presets[1].reasoning_effort = "xhigh";
    const disabledPreset = {
      ...payload.model_presets[1],
      name: "disabled",
      model: "openai/other-model",
      context_window_tokens: 1_048_576,
      reasoning_effort: "none",
    };
    payload.model_presets.push(disabledPreset);
    requestMutationMock.mockResolvedValueOnce({ ...payload, model_call_order: ["backup", "primary"] });
    renderSettingsView({ initialSection: "models", initialSettings: payload });

    const expectSummaries = () => {
      for (const [name, model, settings] of [
        ["primary", payload.model_presets[0].model, "256K Default"],
        ["backup", payload.model_presets[1].model, "128K xhigh"],
        ["disabled", disabledPreset.model, "1M none"],
      ]) {
        const row = within(screen.getByTestId(`model-call-order-row-${name}`));
        expect(row.getByText(model)).toBeInTheDocument();
        expect(row.getByText(settings)).toBeInTheDocument();
      }
    };
    expectSummaries();
    const backupHandle = within(screen.getByTestId("model-call-order-row-backup"))
      .getByRole("button", { name: /Reorder backup/ });
    backupHandle.focus();
    fireEvent.keyDown(backupHandle, { key: "ArrowUp" });
    await waitFor(() => expect(within(screen.getByTestId("model-call-order-row-backup"))
      .getByText("Primary")).toBeInTheDocument());
    expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.model_call_order.update", { order: ["backup", "primary"] }, 20_000,
    );
    expectSummaries();
  });

  it("drags primary or backup across different row heights and saves the model call order immediately", async () => {
    for (const [name, from, to] of [
      ["backup", 1, 0],
      ["primary", 0, 1],
    ] as const) {
      const { payload, backupPreset } = settingsPayloadWithBackup();
      const updatedPayload: SettingsPayload = {
        ...payload,
        agent: {
          ...payload.agent,
          model: backupPreset.model,
          provider: backupPreset.provider,
          resolved_provider: backupPreset.resolved_provider,
          model_preset: backupPreset.name,
        },
        model_presets: payload.model_presets.map((preset) => ({
          ...preset,
          active: preset.name === backupPreset.name,
          temperature: preset.name === "primary" ? 0.4 : preset.temperature,
        })),
        model_call_order: ["backup", "primary"],
      };
      const fetchMock = stubSettingsFetch(payload);
      requestMutationMock.mockResolvedValueOnce({
        ...payload, model_presets: payload.model_presets.map((preset) => preset.name === "primary" ? { ...preset, temperature: 0.4 } : preset),
      }).mockResolvedValueOnce(updatedPayload);

      renderSettingsView({ initialSection: "models", initialSettings: payload });

      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/settings",
          expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
        ),
      );
      await togglePresetEditor();
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      fireEvent.change(screen.getByLabelText("Temperature"), { target: { value: "0.4" } });
      await returnToPresetEditor();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      requestMutationMock.mockClear();
      const centers = mockPresetRowLayout();
      const draggedRow = screen.getByTestId(`model-call-order-row-${name}`);
      const draggedHandle = within(draggedRow).getByRole("button", { name: new RegExp(`Reorder ${name}`) });
      fireEvent.pointerDown(draggedHandle, { button: 0, clientY: centers[from], pointerId: 1 });
      fireEvent.pointerMove(draggedHandle, { clientY: centers[to] + (to > from ? 1 : -1), pointerId: 1, buttons: 1 });
      expect(within(screen.getByTestId("model-call-order-row-backup")).getByText("Primary"), name).toBeInTheDocument();
      expect(requestMutationMock, name).not.toHaveBeenCalled();
      fireEvent.pointerUp(draggedHandle, { pointerId: 1 });
      fireEvent.click(draggedHandle);

      await waitFor(() => {
        expect(requestMutationMock, name).toHaveBeenCalledWith(
          "settings.model_call_order.update",
          { order: ["backup", "primary"] },
          20_000,
        );
      });

      const newPrimary = screen.getByTestId("model-call-order-row-backup");
      expect(within(newPrimary).getByText("Primary"), name).toBeInTheDocument();
      expect(within(newPrimary).getByText(backupPreset.model), name).toBeInTheDocument();
      expect(within(newPrimary).getByText("200K Default"), name).toBeInTheDocument();
      fireEvent.click(within(screen.getByTestId("model-call-order-row-primary")).getByRole("button", { name: "Configure" }));
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      expect(screen.getByLabelText("Temperature"), name).toHaveValue(0.4);
      expectPresetSaved();
      await resetSubtest();
    }
  });

  it("handles post-drag switch clicks, cancelled pointer drags, repeated fallback rows, and call-order save failure rollback", async () => {
    {
      const { payload } = settingsPayloadWithBackup();
      requestMutationMock
        .mockResolvedValueOnce({ ...payload, model_call_order: ["backup", "primary"] })
        .mockResolvedValueOnce({ ...payload, model_call_order: ["backup"] });
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      const centers = mockPresetRowLayout();
      const backupRow = screen.getByTestId("model-call-order-row-backup");
      const backupHandle = within(backupRow).getByRole("button", { name: /Reorder backup/ });
      fireEvent.pointerDown(backupHandle, { button: 0, clientY: centers[1], pointerId: 1 });
      fireEvent.pointerMove(backupHandle, { clientY: centers[0], pointerId: 1, buttons: 1 });
      fireEvent.pointerUp(backupHandle, { pointerId: 1 });
      await waitFor(() => expect(within(backupRow).getByText("Primary")).toBeInTheDocument());

      const toggle = within(screen.getByTestId("model-call-order-row-primary")).getByRole("switch");
      await waitFor(() => expect(toggle).toBeEnabled());
      fireEvent.pointerDown(toggle, { button: 0, pointerId: 1 });
      fireEvent.pointerUp(toggle, { pointerId: 1 });
      fireEvent.click(toggle);
      await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
        "settings.model_call_order.update", { order: ["backup"] }, 20_000,
      ));
      await resetSubtest();
    }

    {
      const { payload } = settingsPayloadWithBackup();
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      const centers = mockPresetRowLayout();
      const backupRow = screen.getByTestId("model-call-order-row-backup");
      const backupHandle = within(backupRow).getByRole("button", { name: /Reorder backup/ });
      fireEvent.pointerDown(backupHandle, { button: 0, clientY: centers[1], pointerId: 1 });
      fireEvent.pointerMove(backupHandle, { clientY: centers[0] - 1, pointerId: 1, buttons: 1 });
      expect(within(backupRow).getByText("Primary")).toBeInTheDocument();
      fireEvent.pointerCancel(backupHandle, { pointerId: 1 });
      expect(within(screen.getByTestId("model-call-order-row-primary")).getByText("Primary")).toBeInTheDocument();
      expect(requestMutationMock).not.toHaveBeenCalled();
      await resetSubtest();
    }

    {
      const { payload, backupPreset } = settingsPayloadWithBackup();
      const initialPayload: SettingsPayload = {
        ...payload,
        agent: {
          ...payload.agent,
          model: backupPreset.model,
          provider: backupPreset.provider,
          resolved_provider: backupPreset.resolved_provider,
          model_preset: backupPreset.name,
        },
        model_presets: payload.model_presets.map((preset) => ({
          ...preset,
          active: preset.name === backupPreset.name,
        })),
        model_call_order: ["backup", "primary", "backup"],
      };
      const updatedPayload: SettingsPayload = {
        ...initialPayload,
        agent: { ...payload.agent, model_preset: "primary" },
        model_presets: payload.model_presets.map((preset) => ({ ...preset, active: preset.name === "primary" })),
        model_call_order: ["primary", "backup", "backup"],
      };
      stubSettingsFetch(initialPayload);
      requestMutationMock.mockResolvedValueOnce(updatedPayload);
      renderSettingsView({ initialSection: "models", initialSettings: initialPayload });
      const primaryRow = screen.getByTestId("model-call-order-row-primary");
      const secondBackupRow = screen.getAllByTestId("model-call-order-row-backup")[1];
      fireEvent.click(within(secondBackupRow).getAllByRole("button")[0]);
      expect(screen.getAllByTestId("model-preset-editor")).toHaveLength(1);
      expect(screen.getByRole("dialog", { name: "backup" })).toContainElement(screen.getByTestId("model-preset-editor"));
      expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));

      const centers = mockPresetRowLayout();
      const primaryHandle = within(primaryRow).getByRole("button", { name: /Reorder primary/ });
      fireEvent.pointerDown(primaryHandle, { button: 0, clientY: centers[1], pointerId: 1 });
      fireEvent.pointerMove(primaryHandle, { clientY: centers[0], pointerId: 1, buttons: 1 });
      fireEvent.pointerUp(primaryHandle, { pointerId: 1 });
      await waitFor(() =>
        expect(
          screen.getAllByTestId(/^model-call-order-row-/).map((row) => row.getAttribute("data-testid")),
        ).toEqual(["model-call-order-row-primary", "model-call-order-row-backup", "model-call-order-row-backup"]),
      );
      await resetSubtest();
    }

    const { payload } = settingsPayloadWithBackup();
    const fetchMock = stubSettingsFetch(payload);
    requestMutationMock.mockRejectedValueOnce(new ApiError(503, "WebUI connection is not open"));
    renderSettingsView({ initialSection: "models", initialSettings: payload });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/settings",
        expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
      ),
    );
    fireEvent.keyDown(
      within(screen.getByTestId("model-call-order-row-backup")).getByRole("button", { name: /Reorder backup/ }),
      { key: "ArrowUp" },
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Update settings failed");
    expect(
      screen.getAllByTestId(/^model-call-order-row-/).map((row) => row.getAttribute("data-testid")),
    ).toEqual(["model-call-order-row-primary", "model-call-order-row-backup"]);
  });

  it("adds presets outside the call order, blocks disabling the last preset, and validates duplicate new preset names", async () => {
    {
      const { payload } = settingsPayloadWithBackup();
      const codexPreset = {
        ...payload.model_presets[0],
        name: "codex",
        active: false,
        model: "openai-codex/gpt-5.5",
        provider: "openai",
        resolved_provider: "openai",
      };
      const payloadWithCodex: SettingsPayload = { ...payload, model_presets: [...payload.model_presets, codexPreset] };
      const orderedPayload: SettingsPayload = { ...payloadWithCodex, model_call_order: ["primary", "backup", "codex"] };
      stubSettingsFetch(payloadWithCodex);
      requestMutationMock.mockResolvedValueOnce(orderedPayload);
      renderSettingsView({ initialSection: "models", initialSettings: payloadWithCodex });
      const codexRow = await screen.findByTestId("model-call-order-row-codex");
      expect(codexRow).toHaveTextContent("codex");
      expect(codexRow).not.toHaveAttribute("tabindex");
      expect(within(codexRow).queryByRole("button", { name: /Reorder codex/ })).not.toBeInTheDocument();
      const enableSwitch = within(codexRow).getByRole("switch", { name: "Enable preset" });
      expect(enableSwitch).not.toBeChecked();
      expect(enableSwitch).toHaveClass("h-5", "w-9", "bg-muted-foreground/25");
      fireEvent.click(enableSwitch);
      await waitFor(() => {
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.model_call_order.update", { order: ["primary", "backup", "codex"] }, 20_000,
        );
      });
      const enabledCodexRow = await screen.findByTestId("model-call-order-row-codex");
      expect(enabledCodexRow).not.toHaveAttribute("tabindex");
      expect(within(enabledCodexRow).getByRole("button", { name: /Reorder codex/ })).toBeEnabled();
      expect(within(enabledCodexRow).getByRole("switch", { name: "Disable preset" })).toBeChecked();
      expect(within(enabledCodexRow).getByRole("switch")).toHaveClass("h-5", "w-9", "bg-foreground");
      await resetSubtest();
    }

    {
      renderSettingsView({ initialSection: "models", initialSettings: settingsPayload() });
      const toggle = screen.getByRole("switch", { name: "Disable preset" });
      expect(toggle).toBeChecked();
      expect(toggle).toBeDisabled();
      fireEvent.click(toggle);
      expect(requestMutationMock).not.toHaveBeenCalled();
      await resetSubtest();
    }

    const { payload } = settingsPayloadWithBackup();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) }) as Response));
    renderSettingsView({ initialSection: "models", initialSettings: payload });
    fireEvent.click(screen.getByRole("button", { name: "New preset" }));
    const nameInput = screen.getByRole("textbox", { name: "Preset name" });
    fireEvent.change(nameInput, { target: { value: "PRIMARY" } });
    const modelSearch = await openModelPicker();
    fireEvent.change(modelSearch, { target: { value: "openai/gpt-4o-mini" } });
    fireEvent.keyDown(modelSearch, { key: "Enter" });
    await returnToPresetEditor();
    fireEvent.click(presetSaveButton());
    expect(requestMutationMock).not.toHaveBeenCalled();
    expect(nameInput).toHaveAttribute("aria-invalid", "true");
    expect(nameInput).toHaveAttribute("aria-describedby", "model-preset-name-error");
    expect(screen.getByRole("alert")).toHaveTextContent("A preset with this name already exists.");
    expect(nameInput.parentElement).toHaveClass("animate-[preset-name-shake_180ms_ease-in-out]");
    fireEvent.change(nameInput, { target: { value: "Writer" } });
    expect(nameInput).toHaveAttribute("aria-invalid", "false");
  });

  it("appends a new model preset in a single mutation and preserves cached usage", async () => {
    const { payload: base } = settingsPayloadWithBackup();
    const payload: SettingsPayload = { ...base, usage: {
      days: [], total_tokens: 1500, total_tokens_30d: 1500, total_tokens_365d: 1500,
      peak_day_tokens: 1500, current_streak_days: 1, longest_streak_days: 1,
      active_days_30d: 1, requests_30d: 2,
    } };
    const onSettingsChange = vi.fn();
    const writerPreset = {
      ...payload.model_presets[0],
      name: "Writer",
      supports_images: false,
      active: false,
      model: "openai/gpt-4o-mini",
      provider: "openai",
      resolved_provider: "openai",
    };
    const createdPayload: SettingsPayload = {
      ...payload,
      model_presets: [...payload.model_presets, writerPreset],
      created_model_preset: writerPreset.name,
      model_call_order: ["primary", "backup", "Writer"],
    };
    delete createdPayload.usage;
    const fetchMock = stubSettingsFetch(payload);
    let ackCreate!: (payload: SettingsPayload) => void;
    requestMutationMock.mockImplementationOnce(() => new Promise((resolve) => { ackCreate = resolve; }));

    renderSettingsView({ initialSection: "models", initialSettings: payload, onSettingsChange });

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/settings",
        expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "New preset" }));
    expect(screen.getByRole("dialog", { name: "New preset" })).toBeInTheDocument();
    expectGuardedPresetSave();
    fireEvent.change(screen.getByRole("textbox", { name: "Preset name" }), { target: { value: "Writer" } });
    const modelSearch = await openModelPicker();
    fireEvent.change(modelSearch, { target: { value: "openai/gpt-4o-mini" } });
    fireEvent.keyDown(modelSearch, { key: "Enter" });
    expect(screen.getByRole("switch", { name: "Image input" })).toBeChecked();
    fireEvent.click(screen.getByRole("switch", { name: "Image input" }));
    const saveButton = presetSaveButton();
    expect(saveButton).toBeEnabled();
    fireEvent.click(saveButton);
    const projected = await screen.findByTestId("model-call-order-row-Writer");
    expect(within(projected).getByText("openai/gpt-4o-mini")).toBeInTheDocument();
    expect(onSettingsChange.mock.calls.at(-1)?.[0]?.model_call_order ?? []).not.toContain("Writer");
    await act(async () => { ackCreate(createdPayload); });

    await waitFor(() => {
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.model_configuration.create",
        expect.objectContaining({ name: "Writer", supports_images: false, append_to_order: true, include_usage: false }),
        20_000,
      );
      expect(requestMutationMock).toHaveBeenCalledTimes(1);
    });
    const writerRow = await screen.findByTestId("model-call-order-row-Writer");
    expect(onSettingsChange).toHaveBeenLastCalledWith(expect.objectContaining({ usage: payload.usage }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New preset" })).not.toBeInTheDocument());
    expect(screen.getByRole("status")).toHaveTextContent("Preset saved");
    expect(screen.getByRole("status")).toHaveTextContent("Writer");
    expect(within(writerRow).getByRole("switch", { name: "Disable preset" })).toBeChecked();
    expect(screen.getAllByText("Writer").length).toBeGreaterThan(0);
  });

  it("adopts typed custom model IDs on first preset setup and supports creating/cancelling presets in a dialog", async () => {
    {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const base = settingsPayload();
      const freshPayload: SettingsPayload = {
        ...base,
        agent: { ...base.agent, model: "", provider: "", resolved_provider: null, model_preset: null },
        model_presets: [],
        model_call_order: [],
        model_call_order_editable: true,
        model_configuration_migratable: false,
        providers: [{
          name: "deepseek", label: "DeepSeek", configured: true, auth_type: "api_key", model_catalog: "official",
        }],
      };
      const createdPayload: SettingsPayload = {
        ...freshPayload,
        created_model_preset: "deepseek-chat",
        agent: {
          ...freshPayload.agent, model: "deepseek-chat", provider: "deepseek", resolved_provider: "deepseek", model_preset: "deepseek-chat",
        },
        model_presets: [{
          name: "deepseek-chat", active: true, is_default: false,
          model: "deepseek-chat", provider: "deepseek", resolved_provider: "deepseek",
          max_tokens: 8192, context_window_tokens: 200000, temperature: 0.1, reasoning_effort: null,
        }],
        model_call_order: ["deepseek-chat"],
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return new Promise<Response>(() => {});
        if (url.includes("/provider-models?")) {
          return jsonResponse({
            provider: "deepseek", label: "DeepSeek", status: "available", catalog_kind: "official",
            models: [{ id: "deepseek-reasoner" }], model_count: 1,
          });
        }
        return jsonResponse(freshPayload);
      }));
      requestMutationMock.mockResolvedValueOnce(createdPayload);
      const onBackToChat = vi.fn();

      renderSettingsView({
        initialSection: "models",
        initialSettings: freshPayload,
        onBackToChat,
      });

      await user.click(screen.getByRole("button", { name: "New preset" }));
      const modelInput = screen.getByRole("combobox", { name: "Select model" });
      await user.click(modelInput);
      fireEvent.change(modelInput, { target: { value: "deepseek-chat" } });
      await user.click(presetSaveButton());

      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.model_configuration.create",
        expect.objectContaining({ name: "deepseek-chat", provider: "deepseek", model: "deepseek-chat" }),
        20_000,
      ));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "New preset" })).not.toBeInTheDocument());
      expect(screen.getByRole("status")).toHaveTextContent("Preset saved");
      const toastBackButton = screen.getAllByRole("button", { name: "Back to chat" }).at(-1)!;
      await user.click(toastBackButton);
      expect(onBackToChat).toHaveBeenCalledTimes(1);
      await resetSubtest();
    }

    const payload = settingsPayload();
    payload.providers = [{ name: "openai", label: "OpenAI", configured: true }];
    stubSettingsFetch(payload);
    renderSettingsView({ initialSection: "models" });
    const createButton = await screen.findByRole("button", { name: "New preset" });
    const previousPointerEvents = document.body.style.pointerEvents;
    fireEvent.click(createButton);
    expect(screen.getByRole("dialog", { name: "New preset" })).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toContainElement(screen.getByTestId("model-preset-editor"));
    expect(screen.getByRole("textbox", { name: "Preset name" })).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    expect(screen.getByText("Temperature")).toBeInTheDocument();
    await returnToPresetEditor();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.body.style.pointerEvents).toBe(previousPointerEvents));
    await waitFor(() => expect(createButton).toHaveFocus());

    fireEvent.click(screen.getByRole("button", { name: "New preset" }));
    const nameInput = await screen.findByRole("textbox", { name: "Preset name" });
    expect(nameInput).toHaveValue("");
    expect(nameInput).toHaveAttribute("placeholder", "e.g. Fast writing");
    const modelSearch = await openModelPicker();
    fireEvent.change(modelSearch, { target: { value: "openai/gpt-4o-mini" } });
    fireEvent.keyDown(modelSearch, { key: "Enter" });
    expect(nameInput).toHaveValue("gpt-4o-mini");
    expect(presetSaveButton()).toBeEnabled();
    fireEvent.change(nameInput, { target: { value: "Writer" } });
    const nextModelSearch = await openModelPicker();
    fireEvent.change(nextModelSearch, { target: { value: "openai/gpt-4.1-mini" } });
    fireEvent.keyDown(nextModelSearch, { key: "Enter" });
    expect(nameInput).toHaveValue("Writer");
  });

  it("handles legacy migration, fresh empty lists, and hides synthetic default presets in models and overview", async () => {
    {
      const migratedPayload = settingsPayload();
      const defaultPreset = { ...migratedPayload.model_presets[0], name: "default", is_default: true };
      const legacyPayload: SettingsPayload = {
        ...migratedPayload,
        agent: { ...migratedPayload.agent, model_preset: "default" },
        model_presets: [defaultPreset],
        model_call_order: [],
        model_call_order_editable: false,
        model_configuration_migratable: true,
      };
      stubSettingsFetch(legacyPayload);
      requestMutationMock.mockResolvedValueOnce(migratedPayload);
      renderSettingsView({ initialSection: "models", initialSettings: legacyPayload });
      fireEvent.click(await screen.findByRole("button", { name: "Convert to presets" }));
      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith("settings.model_configuration.migrate", {}, 20_000),
      );
      await resetSubtest();
    }

    {
      const base = settingsPayload();
      const freshPayload: SettingsPayload = {
        ...base,
        agent: {
          ...base.agent, model: "anthropic/claude-opus-4-5", provider: "auto",
          resolved_provider: null, has_api_key: false, model_preset: "default",
        },
        model_presets: [{
          ...base.model_presets[0], name: "default", active: true, is_default: true,
          model: "anthropic/claude-opus-4-5", provider: "auto", resolved_provider: null,
        }],
        model_call_order: [],
        model_call_order_editable: false,
        model_configuration_migratable: false,
        providers: [],
      };
      renderSettingsView({ initialSection: "models", initialSettings: freshPayload });
      expect(await screen.findByRole("button", { name: "New preset" })).toBeInTheDocument();
      await resetSubtest();
    }

    {
      const base = settingsPayload();
      const payload: SettingsPayload = {
        ...base,
        agent: {
          ...base.agent, model: "MiniMax-M3", provider: "minimax_anthropic",
          resolved_provider: "minimax_anthropic", model_preset: "fast",
        },
        model_presets: [
          {
            ...base.model_presets[0], name: "default", active: false, is_default: true,
            model: "openai-codex/gpt-5.5", provider: "openai_codex", resolved_provider: "openai_codex",
          },
          {
            ...base.model_presets[0], name: "fast", active: true, is_default: false,
            model: "MiniMax-M3", provider: "minimax_anthropic", resolved_provider: "minimax_anthropic",
          },
        ],
        model_call_order: ["fast"],
        providers: [
          {
            name: "openai_codex", label: "OpenAI Codex", configured: true, auth_type: "oauth",
            api_key_required: false, api_key_hint: null, api_base: null, default_api_base: null,
            oauth_account: "acct-test", oauth_expires_at: null, oauth_login_supported: true,
          },
          {
            name: "minimax_anthropic", label: "MiniMax (Anthropic)", configured: true, auth_type: "api_key",
            api_key_required: true, api_key_hint: "sk-...",
            api_base: "https://api.minimax.io/anthropic", default_api_base: "https://api.minimax.io/anthropic",
          },
        ],
      };
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      expect(screen.getAllByText("fast").length).toBeGreaterThan(0);
      await resetSubtest();
    }

    const base = settingsPayload();
    const overviewPayload: SettingsPayload = {
      ...base,
      agent: { ...base.agent, model_preset: "default" },
      model_presets: [{ ...base.model_presets[0], name: "default", is_default: true }],
      model_call_order: [],
      model_call_order_editable: false,
      providers: [{ name: "openai", label: "openai", configured: true, api_key_required: true, api_key_hint: "sk-..." }],
    };
    renderSettingsView({ initialSection: "overview", initialSettings: overviewPayload });
    expect(await screen.findByText("openai/gpt-4o")).toBeInTheDocument();
    expect(screen.getByText("openai")).toBeInTheDocument();
  });

  it("handles auto dynamic provider configuration and marks unconfigured OAuth providers requiring setup", async () => {
    renderSettingsView({
      initialSection: "models",
      initialSettings: autoDynamicProviderPayload({
        configured: true, hasApiKey: false, apiBase: "https://proxy.example.test/v1", apiKeyHint: null,
      }),
    });
    expect(screen.queryByText("Provider setup required")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Manage providers" }));
    expect(screen.getByRole("button", { name: "Company Proxy" })).toBeInTheDocument();
    await resetSubtest();

    renderSettingsView({
      initialSection: "models",
      initialSettings: autoDynamicProviderPayload({
        configured: false, hasApiKey: true, apiBase: null, apiKeyHint: "sk-...",
      }),
    });
    expect(screen.getByText("Provider setup required")).toBeInTheDocument();
    await resetSubtest();

    const payload: SettingsPayload = {
      ...settingsPayload(),
      agent: {
        ...settingsPayload().agent,
        model: "openai-codex/gpt-5.1-codex", provider: "openai_codex", resolved_provider: "openai_codex", has_api_key: false,
      },
      model_presets: [{ ...settingsPayload().model_presets[0], model: "openai-codex/gpt-5.1-codex", provider: "openai_codex" }],
      providers: [{
        name: "openai_codex", label: "OpenAI Codex", configured: false, auth_type: "oauth",
        api_key_required: false, api_key_hint: null, api_base: null, default_api_base: null,
        oauth_account: null, oauth_expires_at: null, oauth_login_supported: true,
      }],
    };
    stubSettingsFetch(payload);
    renderSettingsView({ initialSection: "models" });
    expect(await screen.findByText("Provider setup required")).toBeInTheDocument();
    await togglePresetEditor();
    fireEvent.click(screen.getByRole("button", { name: "Sign in required" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/Sign in before saving/);
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
  });

  it("excludes unsigned OAuth providers from picker and skips fetching their model lists", async () => {
    {
      const payload: SettingsPayload = {
        ...settingsPayload(),
        agent: { ...settingsPayload().agent, model: "deepseek-chat", provider: "deepseek", resolved_provider: "deepseek" },
        model_presets: [{ ...settingsPayload().model_presets[0], model: "deepseek-chat", provider: "deepseek" }],
        providers: [
          {
            name: "deepseek", label: "DeepSeek", configured: true, auth_type: "api_key",
            api_key_required: true, api_key_hint: "sk-...", api_base: "https://api.deepseek.com", default_api_base: "https://api.deepseek.com",
          },
          {
            name: "openai_codex", label: "OpenAI Codex", configured: false, auth_type: "oauth",
            api_key_required: false, api_key_hint: null, api_base: null, default_api_base: null,
            oauth_account: null, oauth_expires_at: null, oauth_login_supported: true,
          },
          {
            name: "github_copilot", label: "GitHub Copilot", configured: false, auth_type: "oauth",
            api_key_required: false, api_key_hint: null, api_base: null, default_api_base: "https://api.githubcopilot.com",
            oauth_account: null, oauth_expires_at: null, oauth_login_supported: true,
          },
        ],
      };
      stubSettingsFetch(payload);
      renderSettingsView({ initialSection: "models" });
      await togglePresetEditor();
      const providerPicker = await screen.findByRole("combobox", { name: /DeepSeek/ });
      fireEvent.keyDown(providerPicker, { key: "ArrowDown" });
      expect(await screen.findByRole("option", { name: "DeepSeek" })).toBeInTheDocument();
      expect(screen.queryByRole("option", { name: "OpenAI Codex" })).not.toBeInTheDocument();
      expect(screen.queryByRole("option", { name: "GitHub Copilot" })).not.toBeInTheDocument();
      await resetSubtest();
    }

    const payload: SettingsPayload = {
      ...settingsPayload(),
      agent: { ...settingsPayload().agent, model: "", provider: "openai_codex", resolved_provider: "openai_codex" },
      model_presets: [{ ...settingsPayload().model_presets[0], model: "", provider: "openai_codex" }],
      providers: [
        {
          name: "openai_codex", label: "OpenAI Codex", configured: false, auth_type: "oauth",
          api_key_required: false, api_key_hint: null, api_base: null, default_api_base: null,
          oauth_account: null, oauth_expires_at: null, oauth_login_supported: true,
        },
        {
          name: "github_copilot", label: "GitHub Copilot", configured: false, auth_type: "oauth",
          api_key_required: false, api_key_hint: null, api_base: null, default_api_base: "https://api.githubcopilot.com",
          oauth_account: null, oauth_expires_at: null, oauth_login_supported: true,
        },
      ],
    };
    const fetchMock = stubSettingsFetch(payload);
    renderSettingsView({ initialSection: "models" });
    await togglePresetEditor();
    await openModelPicker();
    expect(await screen.findByText("Configure this provider before loading models.")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith("/api/settings/provider-models"))).toBe(false);
  });

  it("prefills manual OAuth model IDs and defers OrcaRouter catalog until search", async () => {
    {
      const payload: SettingsPayload = {
        ...settingsPayload(),
        agent: { ...settingsPayload().agent, model: "open-codex/gpt-5.5", provider: "openai_codex", resolved_provider: "openai_codex" },
        model_presets: [{ ...settingsPayload().model_presets[0], model: "open-codex/gpt-5.5", provider: "openai_codex" }],
        providers: [{
          name: "openai_codex", label: "OpenAI Codex", configured: true, auth_type: "oauth",
          api_key_required: false, api_key_hint: null, api_base: null, default_api_base: null,
          oauth_account: "acct-test", oauth_expires_at: null, oauth_login_supported: true,
        }],
      };
      const fetchMock = stubSettingsFetch(payload);
      renderSettingsView({ initialSection: "models" });
      await togglePresetEditor();
      const input = await openModelPicker();
      expect(input).toHaveValue("open-codex/gpt-5.5");
      fireEvent.change(input, { target: { value: "openai-codex/gpt-5.5" } });
      expect(await screen.findByText("“openai-codex/gpt-5.5”")).toBeInTheDocument();
      expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/settings/provider-models"))).toBe(false);
      await resetSubtest();
    }

    const base = settingsPayload();
    const payload: SettingsPayload = {
      ...base,
      agent: { ...base.agent, model: "orcarouter/auto", provider: "orcarouter", resolved_provider: "orcarouter" },
      model_presets: [{ ...base.model_presets[0], model: "orcarouter/auto", provider: "orcarouter", resolved_provider: "orcarouter" }],
      providers: [{
        name: "orcarouter", label: "OrcaRouter", configured: true, auth_type: "api_key",
        api_key_required: true, api_key_hint: "sk-o••••test", api_base: null,
        default_api_base: "https://api.orcarouter.ai/v1", model_catalog: "catalog",
      }],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(payload);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      if (url === "/api/settings/provider-models?provider=orcarouter") {
        return jsonResponse({
          provider: "orcarouter", label: "OrcaRouter", status: "available", catalog_kind: "catalog",
          models: [
            { id: "orcarouter/auto", owned_by: "orcarouter" },
            { id: "anthropic/claude-sonnet-4.6", owned_by: "anthropic" },
          ],
          model_count: 2, fetched_at: 1,
        });
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    renderSettingsView({ initialSection: "models" });
    await togglePresetEditor();
    await openModelPicker();
    expect(await screen.findByText("Search this provider’s model catalog.")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/settings/provider-models"))).toBe(false);
    fireEvent.change(screen.getByPlaceholderText("Choose model"), { target: { value: "cl" } });
    await screen.findByText("anthropic/claude-sonnet-4.6");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings/provider-models?provider=orcarouter",
      expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
    );
  });

  it("loads curated builtin and hybrid online catalogs for configured OAuth providers", async () => {
    {
      const base = settingsPayload();
      const payload: SettingsPayload = {
        ...base,
        agent: { ...base.agent, model: "openai-codex/gpt-5.5", provider: "openai_codex", resolved_provider: "openai_codex" },
        model_presets: [{ ...base.model_presets[0], model: "openai-codex/gpt-5.5", provider: "openai_codex" }],
        providers: [{
          name: "openai_codex", label: "OpenAI Codex", configured: true, auth_type: "oauth",
          api_key_required: false, api_key_hint: null, api_base: null,
          default_api_base: "https://chatgpt.com/backend-api", model_catalog: "builtin",
          oauth_account: "acct-test", oauth_expires_at: null, oauth_login_supported: true,
        }],
      };
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings/provider-models?provider=openai_codex") {
          return jsonResponse({
            provider: "openai_codex", label: "OpenAI Codex", status: "available", catalog_kind: "builtin",
            models: [{
              id: "openai-codex/gpt-5.6-sol", label: "GPT-5.6-Sol",
              description: "Latest frontier agentic coding model.", owned_by: "OpenAI Codex", context_window: 372000,
            }],
            model_count: 1, fetched_at: 1,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      });
      vi.stubGlobal("fetch", fetchMock);
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      await togglePresetEditor();
      await openModelPicker();
      expect(await screen.findByText("GPT-5.6-Sol")).toBeInTheDocument();
      expect(screen.getByText(/Latest frontier agentic coding model\./)).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/settings/provider-models?provider=openai_codex",
        expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
      );
      await resetSubtest();
    }

    const base = settingsPayload();
    const payload: SettingsPayload = {
      ...base,
      agent: { ...base.agent, model: "xai-grok/grok-4.5", provider: "xai_grok", resolved_provider: "xai_grok" },
      model_presets: [{ ...base.model_presets[0], model: "xai-grok/grok-4.5", provider: "xai_grok" }],
      providers: [{
        name: "xai_grok", label: "xAI Grok", configured: true, auth_type: "oauth",
        api_key_required: false, api_key_hint: null, api_base: null,
        default_api_base: "https://cli-chat-proxy.grok.com/v1", model_catalog: "hybrid",
        oauth_account: "acct-test", oauth_expires_at: null, oauth_login_supported: true,
      }],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/settings/provider-models?provider=xai_grok") {
        return jsonResponse({
          provider: "xai_grok", label: "xAI Grok", status: "available", catalog_kind: "hybrid", source: "remote",
          models: [
            { id: "xai-grok/grok-4.6", label: "Grok 4.6", description: "Latest frontier model", owned_by: "xAI", context_window: 500_000 },
            { id: "xai-grok/grok-4.5", label: "Grok 4.5", owned_by: "xAI", context_window: 500_000 },
          ],
          model_count: 2, fetched_at: 1,
        });
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    renderSettingsView({ initialSection: "models", initialSettings: payload });
    await togglePresetEditor();
    const modelInput = await openModelPicker();
    expect(await screen.findByText("Grok 4.6")).toBeInTheDocument();
    expect(screen.getByText(/Latest frontier model/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings/provider-models?provider=xai_grok",
      expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
    );
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(modelInput).toHaveFocus());
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(within(screen.getByTestId("model-call-order-row-primary")).getAllByRole("button")[0]).toBeVisible());
  });

  it("initializes new preset context and output limits from selected catalog models while preserving manual overrides", async () => {
    for (const { context, manual, expected } of [
      { context: 1_000_000, manual: undefined, expected: "1m" },
      { context: 1_000_000, manual: "256k", expected: "256k" },
      { context: null, manual: undefined, expected: "200k" },
    ]) {
      const payload = settingsPayload();
      payload.model_presets[0].provider = "openai";
      payload.model_presets[0].context_window_tokens = 200_000;
      payload.providers = [{ name: "openai", label: "OpenAI", configured: true }];
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return new Promise<Response>(() => {});
        if (url.includes("/provider-models?")) return jsonResponse({
          provider: "openai", status: "available", catalog_kind: "official",
          models: [{ id: "catalog-model", context_window: context, reasoning_efforts: ["low", "high"] }], model_count: 1,
        });
        return jsonResponse(payload);
      }));
      requestMutationMock.mockResolvedValue(payload);
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      fireEvent.click(screen.getByRole("button", { name: "New preset" }));
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      if (manual) fireEvent.change(screen.getByRole("textbox", { name: "Context window" }), { target: { value: manual } });
      await returnToPresetEditor();
      await openModelPicker();
      fireEvent.click(await screen.findByRole("option", { name: /catalog-model/ }));
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      await waitFor(() => expect(screen.getByRole("textbox", { name: "Context window" }), expected).toHaveValue(expected));
      await returnToPresetEditor();
      fireEvent.click(presetSaveButton());
      await waitFor(() => expect(requestMutationMock, expected).toHaveBeenCalledWith(
        "settings.model_configuration.create", expect.objectContaining({ context_window_tokens: manual ? 256000 : context ?? 200000 }), expect.any(Number),
      ));
      await resetSubtest();
    }

    for (const { manual, expected } of [
      { manual: undefined, expected: 4096 },
      { manual: "2k", expected: 2000 },
    ]) {
      const payload = settingsPayload();
      payload.model_presets[0].provider = "aimlapi_gateway";
      payload.agent.max_tokens = 8192;
      payload.providers = [{ name: "aimlapi_gateway", label: "AI/ML API", configured: true }];
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return new Promise<Response>(() => {});
        if (url.includes("/provider-models?")) return jsonResponse({
          provider: "aimlapi_gateway", status: "available", catalog_kind: "official",
          models: [{ id: "catalog-model", context_window: 8192, max_output_tokens: 4096 }], model_count: 1,
        });
        return jsonResponse(payload);
      }));
      requestMutationMock.mockResolvedValue(payload);
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      fireEvent.click(screen.getByRole("button", { name: "New preset" }));
      if (manual) {
        fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
        fireEvent.change(screen.getByRole("textbox", { name: "Max output tokens" }), { target: { value: manual } });
        await returnToPresetEditor();
      }
      const modelSearch = await openModelPicker();
      fireEvent.change(modelSearch, { target: { value: "catalog" } });
      fireEvent.click(await screen.findByRole("option", { name: /catalog-model/ }));
      fireEvent.click(presetSaveButton());
      await waitFor(() => expect(requestMutationMock, String(expected)).toHaveBeenCalledWith(
        "settings.model_configuration.create", expect.objectContaining({ context_window_tokens: 8192, max_tokens: expected }), expect.any(Number),
      ));
      await resetSubtest();
    }
  });

  it("offers catalog reasoning levels with manual retention and lets users pick provider models without manual typing", async () => {
    {
      const payload = settingsPayload();
      payload.model_presets[0].provider = "deepseek";
      payload.model_presets[0].resolved_provider = "deepseek";
      payload.model_presets[0].model = "deepseek-flash";
      payload.model_presets[0].reasoning_effort = "high";
      payload.model_presets[0].reasoning_effort_values = ["", "low", "medium", "high"];
      payload.providers = [{ name: "deepseek", label: "DeepSeek", configured: true }];
      const catalog: ProviderModelsPayload = {
        provider: "deepseek", label: "DeepSeek", status: "available", catalog_kind: "official",
        models: [
          {
            id: payload.model_presets[0].model, max_output_tokens: 393_216,
            input_modalities: ["text", "image"], output_modalities: ["text"],
            reasoning_efforts: ["none", "low", "high", "max"], default_reasoning_effort: "high",
          },
          { id: "another-model", reasoning_efforts: ["ultra"] },
        ], model_count: 2,
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).includes("/provider-models?")
        ? jsonResponse(catalog) : jsonResponse(payload)));
      requestMutationMock.mockResolvedValue(payload);
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      await togglePresetEditor();
      const input = screen.getByRole("combobox", { name: "Reasoning effort" });
      fireEvent.click(input);
      fireEvent.click(await screen.findByRole("option", { name: "max" }));
      await waitFor(() => expect(input).toHaveValue("max"));
      fireEvent.click(input);
      expect(screen.queryByRole("option", { name: "ultra" })).not.toBeInTheDocument();
      expect(screen.queryByRole("option", { name: "medium" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("option", { name: "none" }));
      await waitFor(() => expect(input).toHaveValue("none"));
      fireEvent.click(input);
      fireEvent.click(screen.getByRole("option", { name: "Default" }));
      await waitFor(() => expect(input).toHaveValue(""));
      fireEvent.click(input);
      fireEvent.change(input, { target: { value: "provider-native-mode" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await returnToPresetEditor();
      fireEvent.click(presetSaveButton());
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.model_configuration.update", expect.objectContaining({ reasoning_effort: "provider-native-mode" }), expect.any(Number),
      ));
      await resetSubtest();
    }

    const payload: SettingsPayload = {
      ...settingsPayload(),
      agent: { ...settingsPayload().agent, model: "deepseek-chat", provider: "deepseek", resolved_provider: "deepseek" },
      model_presets: [{ ...settingsPayload().model_presets[0], model: "deepseek-chat", provider: "deepseek" }],
      providers: [{
        name: "deepseek", label: "DeepSeek", configured: true, auth_type: "api_key",
        api_key_required: true, api_key_hint: "sk-...",
        api_base: "https://api.deepseek.com", default_api_base: "https://api.deepseek.com",
      }],
    };
    const updatedPayload: SettingsPayload = {
      ...payload,
      agent: { ...payload.agent, model: "deepseek-reasoner" },
      model_presets: [{ ...payload.model_presets[0], model: "deepseek-reasoner" }],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(payload);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      if (url === "/api/settings/provider-models?provider=deepseek") {
        return jsonResponse({
          provider: "deepseek", label: "DeepSeek", status: "available", catalog_kind: "official",
          models: [
            { id: "deepseek-chat", owned_by: "deepseek", context_window: 65536 },
            { id: "deepseek-reasoner", owned_by: "deepseek", context_window: 65536 },
          ],
          model_count: 2, fetched_at: 1,
        });
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    requestMutationMock.mockResolvedValueOnce(updatedPayload);
    renderSettingsView({ initialSection: "models" });
    await togglePresetEditor();
    await openModelPicker();
    await screen.findByText("deepseek-reasoner");
    fireEvent.click(screen.getAllByText("deepseek-reasoner")[0]);
    expect(await screen.findByRole("button", { name: "Preset saved" })).toBeDisabled();
    expect(screen.getByLabelText("Preset name")).toHaveValue("primary");
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    fireEvent.change(screen.getByLabelText("Temperature"), { target: { value: "0.4" } });
    await returnToPresetEditor();
    fireEvent.change(screen.getByLabelText("Reasoning effort"), { target: { value: "provider-native-mode" } });
    fireEvent.blur(screen.getByLabelText("Reasoning effort"));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/settings/provider-models?provider=deepseek",
        expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
      ),
    );
    await waitFor(() => {
      const saveCall = requestMutationMock.mock.calls.find(([action]) =>
        action === "settings.model_configuration.update",
      );
      expect(saveCall).toBeDefined();
      expect(saveCall?.[1]).toEqual({ include_usage: false, name: "primary", model: "deepseek-reasoner" });
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.model_configuration.update", expect.objectContaining({ reasoning_effort: "provider-native-mode" }), 20_000,
      );
    });
  });
});

describe("Model preset image input", () => {
  installSettingsViewTestHooks();

  it("focuses targeted backup image switch, saves capability per preset across reopen, and defaults new presets to enabled", async () => {
    {
      const { payload, backupPreset } = settingsPayloadWithBackup();
      payload.model_presets[1] = { ...backupPreset, supports_images: false };
      requestMutationMock.mockResolvedValue(payload);
      renderSettingsView({ initialSection: "models", initialSettings: payload, focusTarget: "image-input:backup" });
      const editor = await screen.findByRole("dialog", { name: "backup" });
      const toggle = within(editor).getByRole("switch", { name: "Image input" });
      expect(toggle).not.toBeChecked();
      await waitFor(() => expect(toggle).toHaveFocus());
      expect(requestMutationMock).not.toHaveBeenCalledWith("settings.model_configuration.update", expect.anything(), expect.anything());
      await resetSubtest();
    }

    {
      let { payload } = settingsPayloadWithBackup();
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(payload)));
      requestMutationMock.mockImplementation(async (_action: string, args: Record<string, unknown>) => {
        payload = {
          ...payload,
          model_presets: payload.model_presets.map((preset) => preset.name === args.name
            ? { ...preset, supports_images: args.supports_images as boolean } : preset),
        };
        return payload;
      });
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      await togglePresetEditor();
      const control = screen.getByRole("switch", { name: "Image input" });
      expect(control).toBeChecked();
      fireEvent.click(control);
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.model_configuration.update", { name: "primary", supports_images: false, include_usage: false }, 20_000,
      ));
      await waitFor(() => expect(control).toBeEnabled());
      expect(control).not.toBeChecked();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await togglePresetEditor("backup");
      expect(screen.getByRole("switch", { name: "Image input" })).toBeChecked();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(requestMutationMock).toHaveBeenCalledTimes(1);
      cleanup();
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      await togglePresetEditor();
      expect(screen.getByRole("switch", { name: "Image input" })).not.toBeChecked();
      await resetSubtest();
    }

    const { payload } = settingsPayloadWithBackup();
    payload.model_presets[0] = { ...payload.model_presets[0], supports_images: false };
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(payload)));
    renderSettingsView({ initialSection: "models", initialSettings: payload });
    fireEvent.click(screen.getByRole("button", { name: "New preset" }));
    const control = screen.getByRole("switch", { name: "Image input" });
    expect(control).toBeChecked();
    fireEvent.click(control);
    expect(control).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "New preset" }));
    expect(screen.getByRole("switch", { name: "Image input" })).toBeChecked();
  });

  it("stacks mobile hero preset actions cleanly, validates empty/reserved names, missing models, and temperature range with Discard escape hatch", async () => {
    const { payload } = settingsPayloadWithBackup();
    payload.model_presets[0].provider = "openai";
    renderSettingsView({ initialSection: "models", initialSettings: payload });

    const primaryRow = screen.getByTestId("model-call-order-row-primary");
    expect(primaryRow).toHaveClass("grid-cols-[auto_minmax(0,1fr)_auto_auto_auto]", "gap-x-2", "sm:gap-x-3");
    const configureBtn = within(primaryRow).getByRole("button", { name: "Configure" });
    expect(configureBtn).toHaveClass("w-5", "sm:w-auto");

    const primaryInfoBtn = within(primaryRow).getAllByRole("button")[0];
    expect(primaryInfoBtn).toHaveAttribute("aria-pressed", "false");
    const fallbackHeading = screen.getByRole("heading", { name: "Fallback presets" });
    expect(primaryRow.compareDocumentPosition(fallbackHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(primaryInfoBtn);
    expect(primaryInfoBtn).toHaveAttribute("aria-pressed", "true");

    const nameInput = screen.getByRole("textbox", { name: "Preset name" });
    fireEvent.change(nameInput, { target: { value: "" } });
    expect(nameInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a preset name.");
    fireEvent.change(nameInput, { target: { value: "default" } });
    expect(screen.getByRole("alert")).toHaveTextContent(/default/i);
    expect(requestMutationMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(requestMutationMock).not.toHaveBeenCalled();

    await togglePresetEditor("primary");
    const providerPicker = await screen.findByRole("combobox", { name: /OpenAI/ });
    fireEvent.keyDown(providerPicker, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Anthropic" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Select or enter a model.");
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await togglePresetEditor("primary");
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    const tempInput = screen.getByLabelText("Temperature");
    expect(screen.getByText("Allowed range: 0 to 2.")).toBeVisible();
    fireEvent.change(tempInput, { target: { value: "5" } });
    expect(tempInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a temperature between 0 and 2.");
    fireEvent.change(screen.getByLabelText("Context window"), { target: { value: "bogus" } });
    expect(screen.getAllByRole("alert").some((el) => /token count/i.test(el.textContent ?? ""))).toBe(true);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Advanced options" })).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Advanced options" })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requestMutationMock).not.toHaveBeenCalled();
  });

  it("retains keyboard focus and announces position on preset reorder, and explains disabled parameter buttons while dirty", async () => {
    const { payload } = settingsPayloadWithBackup();
    payload.providers = payload.providers.map((provider) =>
      provider.name === "anthropic" ? { ...provider, advanced_fields: ["extra_headers"] } : provider,
    );
    requestMutationMock.mockResolvedValueOnce({ ...payload, model_call_order: ["backup", "primary"] });
    renderSettingsView({ initialSection: "models", initialSettings: payload });

    const handle = within(screen.getByTestId("model-call-order-row-backup"))
      .getByRole("button", { name: /Reorder backup/ });
    handle.focus();
    expect(handle).toHaveFocus();
    fireEvent.keyDown(handle, { key: "ArrowUp" });

    await waitFor(() => expect(within(screen.getByTestId("model-call-order-row-backup")).getByText("Primary")).toBeInTheDocument());
    await waitFor(() => {
      const movedHandle = within(screen.getByTestId("model-call-order-row-backup"))
        .getByRole("button", { name: /Reorder backup/ });
      expect(movedHandle).toHaveFocus();
    });
    expect(screen.getByText("Moved backup to position 1 of 2.")).toBeInTheDocument();

    await togglePresetEditor("backup");
    fireEvent.change(screen.getByRole("textbox", { name: "Preset name" }), { target: { value: "backup-renamed" } });
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    const headersBtn = screen.getByRole("button", { name: /Headers/ });
    expect(headersBtn).toBeDisabled();
    expect(headersBtn).toHaveClass("disabled:opacity-50");
    expect(screen.getByText("Save pending preset changes before editing request parameters.")).toBeVisible();
  });

  it("guards dirty new-preset creation dialogs against accidental Escape and backdrop dismissal", async () => {
    const { payload } = settingsPayloadWithBackup();
    renderSettingsView({ initialSection: "models", initialSettings: payload });

    fireEvent.click(screen.getByRole("button", { name: "New preset" }));
    let dialog = screen.getByRole("dialog", { name: "New preset" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New preset" })).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "New preset" }));
    dialog = screen.getByRole("dialog", { name: "New preset" });
    const nameInput = within(dialog).getByRole("textbox", { name: "Preset name" });
    fireEvent.change(nameInput, { target: { value: "Unsaved Draft" } });

    fireEvent.keyDown(dialog, { key: "Escape" });
    let confirm = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "New preset" })).toBeVisible();
    expect(nameInput).toHaveValue("Unsaved Draft");

    fireEvent.pointerDown(dialog.closest("[data-dialog-backdrop]")!);
    confirm = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New preset" })).not.toBeInTheDocument());
    expect(requestMutationMock).not.toHaveBeenCalled();
  });

  it("restricts preset drag to the handle with an 8px threshold, provides single-click Move up/down, and coalesces rapid optimistic keyboard reorders", async () => {
    {
      const { payload } = settingsPayloadWithBackup();
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      const centers = mockPresetRowLayout();
      const backupRow = screen.getByTestId("model-call-order-row-backup");
      const configureBtn = within(backupRow).getByRole("button", { name: "Configure" });

      // Dragging the row body or Configure button must never initiate reordering.
      for (const nonHandle of [backupRow, configureBtn]) {
        fireEvent.pointerDown(nonHandle, { button: 0, clientY: centers[1], pointerId: 1 });
        fireEvent.pointerMove(nonHandle, { clientY: centers[0] - 10, pointerId: 1, buttons: 1 });
        fireEvent.pointerUp(nonHandle, { pointerId: 1 });
        expect(within(screen.getByTestId("model-call-order-row-primary")).getByText("Primary")).toBeInTheDocument();
        expect(requestMutationMock).not.toHaveBeenCalled();
      }

      // Movements under 8px on the handle must not activate a drag.
      const handle = within(backupRow).getByRole("button", { name: /Reorder backup/ });
      fireEvent.pointerDown(handle, { button: 0, clientY: centers[1], pointerId: 2 });
      fireEvent.pointerMove(handle, { clientY: centers[1] - 7, pointerId: 2, buttons: 1 });
      fireEvent.pointerUp(handle, { pointerId: 2 });
      expect(requestMutationMock).not.toHaveBeenCalled();

      // Single-pointer Move up / Move down actions satisfy WCAG 2.5.7.
      requestMutationMock
        .mockResolvedValueOnce({ ...payload, model_call_order: ["backup", "primary"] })
        .mockResolvedValueOnce({ ...payload, model_call_order: ["primary", "backup"] });
      fireEvent.click(handle);
      const menu = await screen.findByRole("menu", { name: /Reorder backup/ });
      expect(within(menu).getByRole("menuitem", { name: "Move down" })).toBeDisabled();
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Move up" }));
      await waitFor(() => expect(within(screen.getByTestId("model-call-order-row-backup")).getByText("Primary")).toBeInTheDocument());
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.model_call_order.update", { order: ["backup", "primary"] }, 20_000,
      );

      const promotedHandle = within(screen.getByTestId("model-call-order-row-backup")).getByRole("button", { name: /Reorder backup/ });
      fireEvent.click(promotedHandle);
      const promotedMenu = await screen.findByRole("menu", { name: /Reorder backup/ });
      expect(within(promotedMenu).getByRole("menuitem", { name: "Move up" })).toBeDisabled();
      fireEvent.click(within(promotedMenu).getByRole("menuitem", { name: "Move down" }));
      await waitFor(() => expect(within(screen.getByTestId("model-call-order-row-primary")).getByText("Primary")).toBeInTheDocument());
      expect(requestMutationMock).toHaveBeenLastCalledWith(
        "settings.model_call_order.update", { order: ["primary", "backup"] }, 20_000,
      );
      await resetSubtest();
    }

    // Rapid ArrowUp keypresses update local order optimistically without blocking on in-flight saves and coalesce persistence.
    const { payload, backupPreset } = settingsPayloadWithBackup();
    const extraPreset = { ...backupPreset, name: "extra", model: "openai/gpt-4o-mini" };
    const threePayload: SettingsPayload = {
      ...payload,
      model_presets: [...payload.model_presets, extraPreset],
      model_call_order: ["primary", "backup", "extra"],
    };
    let resolveFirst!: (value: SettingsPayload) => void;
    let resolveSecond!: (value: SettingsPayload) => void;
    requestMutationMock
      .mockImplementationOnce(() => new Promise<SettingsPayload>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<SettingsPayload>((resolve) => { resolveSecond = resolve; }));

    renderSettingsView({ initialSection: "models", initialSettings: threePayload });
    const extraHandle = () => within(screen.getByTestId("model-call-order-row-extra")).getByRole("button", { name: /Reorder extra/ });
    extraHandle().focus();
    fireEvent.keyDown(extraHandle(), { key: "ArrowUp" });
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    expect(requestMutationMock).toHaveBeenNthCalledWith(
      1, "settings.model_call_order.update", { order: ["primary", "extra", "backup"] }, 20_000,
    );

    // Second ArrowUp while first request is still pending must NOT be blocked and must update visual order immediately.
    fireEvent.keyDown(extraHandle(), { key: "ArrowUp" });
    expect(within(screen.getByTestId("model-call-order-row-extra")).getByText("Primary")).toBeInTheDocument();
    expect(requestMutationMock).toHaveBeenCalledTimes(1);

    await act(async () => { resolveFirst({ ...threePayload, model_call_order: ["primary", "extra", "backup"] }); });
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(2));
    expect(requestMutationMock).toHaveBeenNthCalledWith(
      2, "settings.model_call_order.update", { order: ["extra", "primary", "backup"] }, 20_000,
    );
    expect(within(screen.getByTestId("model-call-order-row-extra")).getByText("Primary")).toBeInTheDocument();

    await act(async () => { resolveSecond({ ...threePayload, model_call_order: ["extra", "primary", "backup"] }); });
    await waitFor(() => expect(within(screen.getByTestId("model-call-order-row-extra")).getByText("Primary")).toBeInTheDocument());
  });
});
