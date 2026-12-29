import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";

const setupUser = () => userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
import { expect, it, vi } from "vitest";
import type { ProviderCreationUpdate, SettingsPayload } from "@/lib/types";
import { requestMutationMock, jsonResponse, settingsPayload, renderSettingsView, installSettingsViewTestHooks } from "@/tests/settings-test-utils";


function renderProviderManager(options: Parameters<typeof renderSettingsView>[0]) {
  const result = renderSettingsView(options);
  fireEvent.click(screen.getByRole("button", { name: "Manage providers" }));
  return result;
}

async function chooseProviderToConfigure(label: string) {
  fireEvent.click(
    await screen.findByRole("button", { name: "Add provider" }),
  );
  fireEvent.click(await screen.findByRole("option", { name: label }));
}

const miniMaxProviders: SettingsPayload["providers"] = [
  {
    name: "minimax", label: "MiniMax (OpenAI)", configured: false, connection_test_supported: true,
    default_api_base: "https://api.minimax.io/v1",
    endpoint_presets: {
      family: "MiniMax", protocol: "OpenAI", recommended: false,
      require_selection: true,
      choices: [
        { region: "global", plan: "", api_base: "https://api.minimax.io/v1", aliases: [] },
        { region: "cn", plan: "", api_base: "https://api.minimax.cn/v1", aliases: ["https://api.minimaxi.com/v1"] },
      ],
    },
  },
  {
    name: "minimax_anthropic", label: "MiniMax (Anthropic)", configured: false, connection_test_supported: true,
    default_api_base: "https://api.minimax.io/anthropic",
    endpoint_presets: {
      family: "MiniMax", protocol: "Anthropic", recommended: true,
      require_selection: true,
      choices: [
        { region: "global", plan: "", api_base: "https://api.minimax.io/anthropic", aliases: [] },
        { region: "cn", plan: "", api_base: "https://api.minimax.cn/anthropic", aliases: ["https://api.minimaxi.com/anthropic"] },
      ],
    },
  },
];


function resetProvidersView() {
  cleanup();
  localStorage.removeItem("nanobot-webui.settings-preferences");
  requestMutationMock.mockReset().mockResolvedValue(settingsPayload());
  vi.useRealTimers();
  vi.restoreAllMocks();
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
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
}

describe("Settings providers", () => {
  installSettingsViewTestHooks();

  it("confirms removal, retains the preset and shows its missing provider instead of an empty picker", async () => {
    const payload = settingsPayload();
    payload.model_presets[0].provider = payload.model_presets[0].resolved_provider = "custom-lab";
    requestMutationMock.mockResolvedValue(payload);
    const lab = { name: "custom-lab", label: "Lab", is_custom: true, configured: true };
    renderProviderManager({ initialSection: "models", initialSettings: { ...payload, providers: [...payload.providers, lab] } });
    const remove = screen.getByRole("button", { name: "Remove Lab" });
    fireEvent.click(remove);
    const confirm = await screen.findByRole("alertdialog", { name: "Remove Lab?" });
    expect(confirm).toHaveTextContent("Presets will stay");
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(remove);
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Lab" })).toBeNull());
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.delete", { provider: "custom-lab" }, 20_000);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
    expect(await screen.findByText("Provider setup required")).toBeVisible();
    fireEvent.click(screen.getByText("primary"));
    expect(await screen.findByRole("combobox", { name: "custom-lab" })).toHaveTextContent("custom-lab");
    expect(within(screen.getByRole("dialog", { name: "primary" })).getByTestId("provider-picker-unconfigured-icon")).toBeVisible();
  });

  it("returns to the same scroll position, search and keyboard selection after looking at a provider", async () => {
    const payload = settingsPayload();
    payload.providers = Array.from({ length: 48 }, (_, i) => ({
      name: `test-${i}`, label: `Test ${i}`, configured: false,
    }));
    renderProviderManager({ initialSection: "models", initialSettings: payload });
    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "Test" } });
    const list = screen.getByRole("listbox");
    fireEvent.scroll(list, { target: { scrollTop: 430 } });
    fireEvent.click(screen.getByRole("option", { name: "Test 36" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to providers" }));
    expect(screen.getByRole("combobox")).toHaveValue("Test");
    expect(screen.getByRole("listbox").scrollTop).toBe(430);
    expect(screen.getByRole("option", { name: "Test 36" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to providers" }));
    expect(screen.getByRole("listbox").scrollTop).toBe(430);
  });

  it("offers one BytePlus entry and saves the selected plan on its own connection", async () => {
    const user = setupUser();
    const payload = settingsPayload();
    const standard = "https://ark.ap-southeast.bytepluses.com/api/v3";
    const agent = "https://ark.ap-southeast.bytepluses.com/api/plan/v3";
    payload.providers = [
      { name: "byteplus", label: "BytePlus", configured: false, default_api_base: standard,
        endpoint_presets: { family: "BytePlus", require_selection: false,
          choices: [{ region: "", plan: "", api_base: standard, aliases: [] }] } },
      { name: "byteplus_coding_plan", label: "BytePlus Coding / Agent Plan", configured: false,
        endpoint_presets: { family: "BytePlus", require_selection: true, choices: [
          { region: "", plan: "Coding Plan", api_base: "https://ark.ap-southeast.bytepluses.com/api/coding/v3", aliases: [] },
          { region: "", plan: "Agent Plan", api_base: agent, aliases: [] },
        ] } },
    ];
    renderProviderManager({ initialSection: "models", initialSettings: payload });
    await chooseProviderToConfigure("BytePlus");
    expect(screen.queryByRole("radiogroup", { name: "API protocol" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("API URL")).toHaveValue(standard);
    await user.type(screen.getByPlaceholderText("Enter API key"), "plan-key");
    await user.click(screen.getByRole("radio", { name: "Agent Plan" }));
    expect(screen.getByLabelText("API URL")).toHaveValue(agent);
    await user.click(screen.getByRole("radio", { name: "Standard API" }));
    expect(screen.getByLabelText("API URL")).toHaveValue(standard);
    fireEvent.change(screen.getByLabelText("API URL"), { target: { value: agent } });
    expect(screen.getByRole("radio", { name: "Agent Plan" })).toHaveAttribute("aria-checked", "true");
    requestMutationMock.mockResolvedValueOnce(payload);
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.update", {
      provider: "byteplus_coding_plan", apiKey: "plan-key", apiBase: agent,
    }, 20_000));
  });

  it("groups API keys by vendor and inference platform and offers MiniMax once", async () => {
    const payload = settingsPayload();
    payload.providers = [
      { name: "openrouter", label: "OpenRouter", configured: false, is_inference_platform: true },
      { name: "deepseek", label: "DeepSeek", configured: false },
      ...miniMaxProviders,
    ];
    renderProviderManager({ initialSection: "models", initialSettings: payload });
    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    const vendors = within(screen.getByRole("group", { name: "Model vendors (API key)" }));
    expect(vendors.getAllByRole("option")).toHaveLength(2);
    expect(vendors.getByRole("option", { name: "DeepSeek" })).toBeVisible();
    expect(vendors.getByRole("option", { name: "MiniMax" })).toBeVisible();
    const platforms = within(screen.getByRole("group", { name: "Inference platforms (API key)" }));
    expect(platforms.getByRole("option", { name: "OpenRouter" })).toBeVisible();
    const user = setupUser();
    await user.type(screen.getByRole("combobox"), "稀宇");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "MiniMax" })).toBeVisible();
  });

  it("tests the unsaved key on the chosen endpoint and discards stale results", async () => {
    const user = setupUser();
    const payload = settingsPayload();
    payload.providers = miniMaxProviders;
    renderProviderManager({ initialSection: "models", initialSettings: payload });
    await chooseProviderToConfigure("MiniMax");
    const testButton = () => screen.getByRole("button", { name: "Test connection" });
    expect(testButton()).toBeDisabled();
    await user.type(screen.getByPlaceholderText("Enter API key"), "draft-key");
    expect(testButton()).toBeDisabled();
    await user.click(screen.getByRole("radio", { name: "Mainland China" }));
    let finish!: (result: unknown) => void;
    requestMutationMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await user.click(testButton());
    expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.test", expect.objectContaining({
      provider: "minimax_anthropic", apiKey: "draft-key", apiBase: "https://api.minimax.cn/anthropic",
    }), 20_000);
    expect(screen.getByRole("button", { name: "Testing..." })).toBeDisabled();
    await user.click(screen.getByRole("radio", { name: "Global" }));
    finish({ status: "ok", ok: true, verification: "verified" });
    requestMutationMock.mockResolvedValueOnce({ status: "auth_error", ok: false, verification: "unauthorized" });
    await user.click(testButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Check the API key, region and plan");
    await user.click(screen.getByRole("radio", { name: "OpenAI" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    requestMutationMock.mockResolvedValueOnce({ status: "ok", ok: true, verification: "verified" });
    await user.click(testButton());
    expect(await screen.findByText("API key verified for this endpoint.")).toBeVisible();
    await user.type(screen.getByPlaceholderText("Enter API key"), "2");
    expect(screen.queryByText("API key verified for this endpoint.")).not.toBeInTheDocument();
    expect(requestMutationMock).toHaveBeenCalledTimes(3);
    expect(requestMutationMock.mock.calls.every(([action]) => action === "settings.provider.test")).toBe(true);
  });

  it("tests custom URLs without saving and does not display raw errors", async () => {
    const user = setupUser();
    renderProviderManager({ initialSection: "models", initialSettings: settingsPayload() });
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    await user.click(screen.getByRole("button", { name: "Custom" }));
    const testButton = screen.getByRole("button", { name: "Test connection" });
    expect(testButton).toBeDisabled();
    fireEvent.change(screen.getByLabelText("API URL"), { target: { value: "http://localhost:4321/v1" } });
    requestMutationMock.mockRejectedValueOnce(new Error("sensitive details"));
    await user.click(testButton);
    expect(await screen.findByRole("alert")).toHaveTextContent("Connection test failed");
    expect(screen.queryByText(/sensitive details/)).not.toBeInTheDocument();
    expect(requestMutationMock.mock.calls[0][1].provider).toBe("custom");
  });

  it("requires a MiniMax region or custom URL and preserves the draft across protocols", async () => {
    const user = setupUser();
    const payload = settingsPayload();
    payload.providers = [
      { ...miniMaxProviders[0], advanced_fields: ["extra_headers"], extra_headers: { "X-Client": "openai" } },
      { ...miniMaxProviders[1], advanced_fields: ["extra_headers"], extra_headers: { "X-Client": "anthropic" } },
    ];
    requestMutationMock.mockResolvedValueOnce({
      ...payload, providers: [
        { ...miniMaxProviders[0], configured: true, api_base: "https://api.minimax.cn/v1", api_key_hint: "••••" },
        miniMaxProviders[1],
      ],
    });
    renderSettingsView({ initialSection: "models", initialSettings: payload });
    await user.click(screen.getByRole("button", { name: "New preset" }));
    const picker = screen.getByRole("combobox", { name: "No configured providers" });
    await user.click(picker);
    await user.click(screen.getByRole("option", { name: "Add provider" }));
    await user.click(screen.getByRole("option", { name: "MiniMax" }));
    const url = screen.getByLabelText("API URL");
    expect(url).toHaveValue("");
    await user.type(screen.getByPlaceholderText("Enter API key"), "test-key");
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Select an endpoint or enter a custom API URL");
    expect(requestMutationMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("radio", { name: "Global" }));
    expect(url).toHaveValue("https://api.minimax.io/anthropic");
    await user.keyboard("{ArrowLeft}");
    expect(url).toHaveValue("https://api.minimax.cn/anthropic");
    await user.click(screen.getByRole("radio", { name: "OpenAI" }));
    expect(url).toHaveValue("https://api.minimax.cn/v1");
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(picker).toHaveTextContent("MiniMax (OpenAI)"));
    expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.update", {
      provider: "minimax", apiBase: "https://api.minimax.cn/v1", apiKey: "test-key",
      extraHeaders: JSON.stringify({ "X-Client": "openai" }, null, 2),
    }, 20_000);
  });

  it("selects a regional plan without losing the key or applying an incorrect default", async () => {
    const user = setupUser();
    const payload = settingsPayload();
    payload.providers = [{
      name: "stepfun", label: "Step Fun", configured: false, default_api_base: "https://api.stepfun.com/v1",
      endpoint_presets: {
        require_selection: true,
        choices: [
          { region: "cn", plan: "", api_base: "https://api.stepfun.com/v1", aliases: [] },
          { region: "cn", plan: "Step Plan", api_base: "https://api.stepfun.com/step_plan/v1", aliases: [] },
          { region: "global", plan: "Step Plan", api_base: "https://api.stepfun.ai/step_plan/v1", aliases: [] },
        ],
      },
    }];
    renderProviderManager({ initialSection: "models", initialSettings: payload });
    await chooseProviderToConfigure("Step Fun");
    const base = screen.getByLabelText("API URL");
    const key = screen.getByPlaceholderText("Enter API key");
    await user.type(key, "test-key");
    expect(base).toHaveValue("");
    const endpoint = screen.getByRole("combobox", { name: "API endpoint" });
    await user.click(endpoint);
    await user.click(screen.getByRole("option", { name: "Mainland China – Step Plan" }));
    expect(base).toHaveValue("https://api.stepfun.com/step_plan/v1");
    await user.click(endpoint);
    await user.click(screen.getByRole("option", { name: "Global – Step Plan" }));
    expect(base).toHaveValue("https://api.stepfun.ai/step_plan/v1");
    expect(key).toHaveValue("test-key");
    await user.clear(base);
    await user.type(base, "https://proxy.test/v1");
    expect(endpoint).toHaveTextContent("Custom URL");
    expect(requestMutationMock).not.toHaveBeenCalled();
  });

  it("offers both key regions on single-protocol providers and keeps existing defaults", async () => {
    const user = setupUser();
    const payload = settingsPayload();
    payload.providers = [{
      name: "moonshot", label: "Moonshot", configured: true, default_api_base: "https://api.moonshot.ai/v1",
      endpoint_presets: {
        require_selection: true,
        choices: [
          { region: "global", plan: "", api_base: "https://api.moonshot.ai/v1", aliases: [] },
          { region: "cn", plan: "", api_base: "https://api.moonshot.cn/v1", aliases: [] },
        ],
      },
    }];
    renderProviderManager({ initialSection: "models", initialSettings: payload });
    await user.click(screen.getByRole("button", { name: "Moonshot" }));
    expect(screen.getByRole("radio", { name: "Global" })).toBeChecked();
    expect(screen.queryByRole("radio", { name: "Anthropic" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "Mainland China" }));
    expect(screen.getByLabelText("API URL")).toHaveValue("https://api.moonshot.cn/v1");
  });

  it("asks for a fresh key before testing or saving a different MiniMax region", async () => {
    const payload = settingsPayload();
    payload.providers = [{ ...miniMaxProviders[0], configured: true, api_key_hint: "stor••••-key" }];
    renderProviderManager({ initialSection: "models", initialSettings: payload });
    fireEvent.click(screen.getByRole("button", { name: "MiniMax (OpenAI)" }));
    const select = (name: string) => fireEvent.click(screen.getByRole("radio", { name }));
    const save = screen.getByRole("button", { name: "Save provider" });
    const test = screen.getByRole("button", { name: "Test connection" });
    select("Mainland China");
    fireEvent.click(save);
    expect(requestMutationMock).not.toHaveBeenCalled();
    expect(test).toBeDisabled();
    expect(screen.getByText(/Re-enter the key/)).toBeVisible();
    select("Global");
    expect(screen.queryByText(/Re-enter the key/)).not.toBeInTheDocument();
    expect(test).toBeEnabled();
    select("Mainland China");
    fireEvent.change(screen.getByPlaceholderText("Enter API key"), { target: { value: "mainland-key" } });
    expect(test).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.update", expect.objectContaining({
      provider: "minimax", apiBase: "https://api.minimax.cn/v1", apiKey: "mainland-key",
    }), 20_000));
  });

  it("allows optional-key providers to switch to a keyless endpoint and clears the old key", async () => {
    const payload = settingsPayload();
    payload.providers = [{
      ...miniMaxProviders[0],
      name: "ollama",
      label: "Ollama",
      configured: true,
      api_base: "https://remote-ollama.example/v1",
      default_api_base: "http://localhost:11434/v1",
      api_key_hint: "old-••••-key",
      api_key_required: false,
      endpoint_presets: undefined,
      connection_test_supported: true,
    }];
    renderProviderManager({ initialSection: "models", initialSettings: payload });
    fireEvent.click(screen.getByRole("button", { name: "Ollama" }));
    fireEvent.change(screen.getByLabelText("API URL"), { target: { value: "http://localhost:11434/v1" } });
    const test = screen.getByRole("button", { name: "Test connection" });
    const save = screen.getByRole("button", { name: "Save provider" });
    expect(test).toBeEnabled();
    expect(save).toBeEnabled();
    fireEvent.click(test);
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.test", expect.objectContaining({
      provider: "ollama", apiBase: "http://localhost:11434/v1", apiKey: "",
    }), 20_000));
    fireEvent.click(save);
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.update", expect.objectContaining({
      provider: "ollama", apiBase: "http://localhost:11434/v1", apiKey: "",
    }), 20_000));
  });

  it("keeps both saved MiniMax connections and preserves manual and old mainland URLs", async () => {
    const user = setupUser();
    const payload = settingsPayload();
    payload.providers = [
      { ...miniMaxProviders[0], configured: true, api_base: "https://api.minimaxi.com/v1/" },
      { ...miniMaxProviders[1], configured: true, api_base: "https://gateway.example/anthropic" },
    ];
    renderProviderManager({ initialSection: "models", initialSettings: payload });
    await user.click(screen.getByRole("button", { name: "MiniMax (OpenAI)" }));
    expect(screen.getByRole("radio", { name: "Mainland China" })).toBeChecked();
    expect(screen.getByLabelText("API URL")).toHaveValue("https://api.minimaxi.com/v1/");
    await user.click(screen.getByRole("radio", { name: "Global" }));
    expect(screen.getByLabelText("API URL")).toHaveValue("https://api.minimax.io/v1");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "MiniMax (Anthropic)" }));
    expect(screen.getByLabelText("API URL")).toHaveValue("https://gateway.example/anthropic");
    expect(screen.queryByRole("radio", { checked: true })).not.toBeInTheDocument();
    expect(requestMutationMock).not.toHaveBeenCalled();
  });


  it("manages providers with keyboard focus return and decorative logos", async () => {
    const user = setupUser();
    const payload = settingsPayload();
    payload.providers = [
      { name: "openai", label: "OpenAI", configured: true },
      { name: "deepseek", label: "DeepSeek", configured: true, api_base: "https://api.deepseek.com" },
    ];
    renderSettingsView({ initialSection: "models", initialSettings: payload });
    expect(screen.queryByRole("button", { name: "DeepSeek" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add provider" })).not.toBeInTheDocument();
    const trigger = screen.getByRole("button", { name: "Manage providers" });
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "DeepSeek" }));
    fireEvent.change(screen.getByLabelText("API URL"), {
      target: { value: "https://unsaved.example/v1" },
    });
    await user.click(screen.getByRole("button", { name: "Back to providers" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "DeepSeek" })).toHaveFocus());
    await user.keyboard("{Enter}");
    expect(screen.getByLabelText("API URL")).toHaveValue("https://api.deepseek.com");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(requestMutationMock).not.toHaveBeenCalled();

    resetProvidersView();
    const oauthPayload: SettingsPayload = {
      ...settingsPayload(),
      providers: [{
        name: "openai_codex",
        label: "OpenAI Codex",
        configured: true,
        auth_type: "oauth",
        api_key_required: false,
        api_key_hint: null,
        api_base: null,
        model_catalog: "builtin",
        oauth_account: "test-account",
        oauth_login_supported: true,
      }],
    };
    renderProviderManager({ initialSection: "models", initialSettings: oauthPayload });
    const provider = await screen.findByRole("button", { name: "OpenAI Codex" });
    expect(within(provider).getByText("Configure")).toBeInTheDocument();
    expect(within(provider).queryByRole("img")).not.toBeInTheDocument();
    provider.focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("dialog", { name: "OpenAI Codex" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeVisible());
    expect(screen.getByRole("button", { name: "OpenAI Codex" })).toHaveFocus();
    expect(requestMutationMock).not.toHaveBeenCalled();
  });

  it("configures or signs out of the current provider from a preset draft without losing edits", async () => {
    const user = setupUser();
    for (const save of [false, true]) {
      resetProvidersView();
      const payload = settingsPayload();
      payload.providers = [{
        name: "openai", label: "OpenAI", configured: true,
        api_key_hint: "configured", api_base: "https://api.openai.com/v1",
      }];
      requestMutationMock.mockResolvedValueOnce({
        ...payload,
        providers: [{ ...payload.providers[0], api_base: "https://gateway.example/v1" }],
      });
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      await user.click(screen.getByRole("button", { name: "New preset" }));
      const name = screen.getByRole("textbox", { name: "Preset name" });
      fireEvent.change(name, { target: { value: "Keep this draft" } });
      const model = screen.getByRole("combobox", { name: "Select model" });
      await user.click(model);
      fireEvent.change(model, { target: { value: "gpt-4o-mini" } });
      await user.keyboard("{Enter}");
      const picker = screen.getByRole("combobox", { name: "OpenAI" });
      await user.click(picker);
      await user.click(screen.getByRole("option", { name: "Configure OpenAI" }));
      fireEvent.change(screen.getByLabelText("API URL"), {
        target: { value: "https://gateway.example/v1" },
      });
      if (save) fireEvent.change(screen.getByPlaceholderText("Enter API key"), { target: { value: "gateway-key" } });
      await user.click(screen.getByRole("button", { name: save ? "Save provider" : "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "OpenAI" })).not.toBeInTheDocument());
      expect(screen.getByRole("dialog", { name: "New preset" }), `save=${save}`).toBeVisible();
      expect(name, `save=${save}`).toHaveValue("Keep this draft");
      expect(model, `save=${save}`).toHaveValue("gpt-4o-mini");
      expect(picker, `save=${save}`).toHaveTextContent("OpenAI");
      expect(picker, `save=${save}`).toHaveFocus();
      expect(requestMutationMock, `save=${save}`).toHaveBeenCalledTimes(save ? 1 : 0);
      await user.click(picker);
      await user.click(screen.getByRole("option", { name: "Configure OpenAI" }));
      expect(screen.getByLabelText("API URL"), `save=${save}`).toHaveValue(
        save ? "https://gateway.example/v1" : "https://api.openai.com/v1",
      );
    }

    resetProvidersView();
    const signOutPayload = settingsPayload();
    const provider = {
      name: "openai_codex", label: "OpenAI Codex", configured: true,
      auth_type: "oauth" as const, api_key_required: false, oauth_login_supported: true,
    };
    signOutPayload.providers = [provider];
    requestMutationMock.mockResolvedValueOnce({
      ...signOutPayload, providers: [{ ...provider, configured: false }],
    });
    renderSettingsView({ initialSection: "models", initialSettings: signOutPayload });
    await user.click(screen.getByRole("button", { name: "New preset" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Preset name" }), { target: { value: "OAuth draft" } });
    const picker = screen.getByRole("combobox", { name: "OpenAI Codex" });
    await user.click(picker);
    await user.click(screen.getByRole("option", { name: "Configure OpenAI Codex" }));
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    const signOutDialog = await screen.findByRole("alertdialog", { name: "Sign out of OpenAI Codex?" });
    await user.click(within(signOutDialog).getByRole("button", { name: "Cancel" }));
    expect(requestMutationMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("dialog", { name: "New preset" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Preset name" })).toHaveValue("OAuth draft");
    expect(picker).toHaveTextContent("OpenAI Codex");
    await waitFor(() => expect(picker).toHaveFocus());
    expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.provider.oauth_logout", { provider: "openai_codex" }, 20_000,
    );
  });

  it("opens provider setup from the preset picker, handles cancel, and selects newly added built-in or custom providers", async () => {
    const user = setupUser();
    const cancelPayload = settingsPayload();
    cancelPayload.providers = [{ name: "openai", label: "OpenAI", configured: true }];
    renderSettingsView({ initialSection: "models", initialSettings: cancelPayload });
    await user.click(screen.getByRole("button", { name: "New preset" }));
    const cancelName = screen.getByRole("textbox", { name: "Preset name" });
    fireEvent.change(cancelName, { target: { value: "Keep this draft" } });
    const cancelPicker = screen.getByRole("combobox", { name: "OpenAI" });
    await user.click(cancelPicker);
    await user.keyboard("{End}{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Add provider" });
    await waitFor(() => expect(within(dialog).getByRole("combobox", { name: "Search providers" })).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add provider" })).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "New preset" })).toBeVisible();
    expect(cancelName).toHaveValue("Keep this draft");
    expect(cancelPicker).toHaveTextContent("OpenAI");
    expect(cancelPicker).toHaveFocus();
    expect(requestMutationMock).not.toHaveBeenCalled();

    for (const custom of [false, true]) {
      resetProvidersView();
      const payload = settingsPayload();
      const provider = { name: custom ? "company" : "moonshot", label: custom ? "Company" : "Moonshot", configured: false };
      payload.providers = custom ? [] : [provider];
      requestMutationMock.mockResolvedValueOnce({
        ...payload, providers: [{ ...provider, configured: true, api_key_hint: "configured" }],
        ...(custom ? { created_provider: provider.name } : {}),
      });
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      await user.click(screen.getByRole("button", { name: "New preset" }));
      const name = screen.getByRole("textbox", { name: "Preset name" });
      fireEvent.change(name, { target: { value: "My first preset" } });
      const providerPicker = screen.getByRole("combobox", { name: "No configured providers" });
      expect(providerPicker, `custom=${custom}`).toBeEnabled();
      await user.click(providerPicker);
      await user.click(screen.getByRole("option", { name: "Add provider" }));
      await user.click(custom
        ? screen.getByRole("button", { name: "Custom" })
        : screen.getByRole("option", { name: "Moonshot" }));
      if (custom) {
        fireEvent.change(screen.getByPlaceholderText("My model provider"), { target: { value: "Company" } });
        fireEvent.change(screen.getByPlaceholderText("https://api.example.com/v1"), { target: { value: "https://gateway.example/v1" } });
      }
      fireEvent.change(screen.getByPlaceholderText("Enter API key"), { target: { value: "test-key" } });
      await user.click(screen.getByRole("button", { name: "Add provider" }));
      await waitFor(() => expect(screen.getByRole("dialog", { name: "New preset" })).toBeVisible());
      expect(name, `custom=${custom}`).toHaveValue("My first preset");
      await waitFor(() => expect(providerPicker).toHaveFocus());
      expect(providerPicker, `custom=${custom}`).toHaveTextContent(provider.label);
      expect(requestMutationMock, `custom=${custom}`).toHaveBeenCalledTimes(1);
      expect(requestMutationMock.mock.calls[0][0], `custom=${custom}`).toBe(custom ? "settings.provider.create" : "settings.provider.update");
    }
  });

  it("searches provider aliases, supports empty-search custom creation, and uses a mobile bottom sheet", async () => {
    const user = setupUser();
    const payload = settingsPayload();
    payload.providers = [
      { name: "deepseek", label: "DeepSeek", configured: true },
      { name: "volcengine", label: "VolcEngine", configured: false },
      { name: "volcengine_coding_plan", label: "VolcEngine Coding Plan", configured: false },
    ];
    renderProviderManager({ initialSection: "models", initialSettings: payload });
    const trigger = screen.getByRole("button", { name: "Add provider" });
    await user.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Add provider" });
    const search = within(dialog).getByRole("combobox", { name: "Search providers" });
    await waitFor(() => expect(search).toHaveFocus());
    expect(within(dialog).queryByRole("option", { name: "DeepSeek" })).not.toBeInTheDocument();
    await user.type(search, "火山");
    await waitFor(() => expect(within(dialog).getAllByRole("option")).toHaveLength(2));
    await user.keyboard("{ArrowDown}{Enter}");
    expect(screen.getByRole("dialog", { name: "VolcEngine Coding Plan" })).toBe(dialog);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(within(dialog).getByLabelText("API key", { selector: "input" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "VolcEngine Coding Plan" })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Back to providers" }));
    expect(screen.getByRole("dialog", { name: "Add provider" })).toBe(dialog);
    expect(screen.getByRole("combobox")).toHaveValue("火山");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeVisible());
    expect(screen.getByRole("button", { name: "Add provider" })).toHaveFocus();
    expect(requestMutationMock).not.toHaveBeenCalled();

    resetProvidersView();
    renderProviderManager({ initialSection: "models", initialSettings: settingsPayload() });
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "does-not-exist" } });
    expect(await screen.findByText("No providers match this search")).toBeVisible();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Results: 0"));
    const clearButtons = screen.getAllByRole("button", { name: "Clear search" });
    expect(clearButtons).toHaveLength(1);
    await user.click(clearButtons[0]);
    expect(screen.getByRole("combobox")).toHaveValue("");
    expect(screen.getByRole("combobox")).toHaveFocus();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "does-not-exist" } });
    expect(await screen.findByText("No providers match this search")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Custom" }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.change(screen.getByPlaceholderText("My model provider"), { target: { value: "Unsaved gateway" } });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    expect(screen.getByRole("combobox")).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Custom" }));
    expect(screen.getByPlaceholderText("My model provider")).toHaveValue("");
    expect(requestMutationMock).not.toHaveBeenCalled();

    resetProvidersView();
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query === "(max-width: 639px)", media: query,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    renderProviderManager({ initialSection: "models", initialSettings: settingsPayload() });
    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    const mobileDialog = screen.getByRole("dialog", { name: "Add provider" });
    expect(mobileDialog).toHaveClass("rounded-t-3xl", "bottom-0");
    expect(screen.getByRole("combobox")).not.toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    expect(screen.getByRole("dialog", { name: "Custom" })).toBe(mobileDialog);
  });

  it("adds built-in providers only on save and retains built-in or custom drafts after a failed save", async () => {
    const user = setupUser();
    const builtInPayload = settingsPayload();
    builtInPayload.providers = [{ name: "aimlapi_gateway", label: "aimlapi.com", configured: false }];
    requestMutationMock.mockResolvedValueOnce({
      ...builtInPayload, providers: [{ ...builtInPayload.providers[0], configured: true, api_key_hint: "configured" }],
    });
    renderProviderManager({ initialSection: "models", initialSettings: builtInPayload });
    const trigger = screen.getByRole("button", { name: "Add provider" });
    await user.click(trigger);
    fireEvent.change(screen.getByRole("combobox", { name: "Search providers" }), { target: { value: "AI/ML API" } });
    await user.click(screen.getByRole("option", { name: "aimlapi.com" }));
    fireEvent.change(screen.getByPlaceholderText("Enter API key"), { target: { value: "test-key" } });
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeVisible());
    expect(screen.getByRole("button", { name: "aimlapi.com" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "aimlapi.com" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    expect(screen.queryByRole("option", { name: "aimlapi.com" })).not.toBeInTheDocument();

    for (const custom of [false, true]) {
      resetProvidersView();
      const payload = settingsPayload();
      payload.providers = [{ name: "moonshot", label: "Moonshot", configured: false }];
      requestMutationMock.mockRejectedValueOnce(new Error("Provider could not be saved"));
      renderProviderManager({ initialSection: "models", initialSettings: payload });
      await user.click(screen.getByRole("button", { name: "Add provider" }));
      await user.click(custom
        ? screen.getByRole("button", { name: "Custom" })
        : screen.getByRole("option", { name: "Moonshot" }));
      const dialog = screen.getByRole("dialog");
      if (custom) {
        fireEvent.change(screen.getByPlaceholderText("My model provider"), { target: { value: "Company gateway" } });
        fireEvent.change(screen.getByPlaceholderText("https://api.example.com/v1"), { target: { value: "https://gateway.example/v1" } });
      }
      const key = within(dialog).getByPlaceholderText("Enter API key");
      key.focus();
      fireEvent.change(key, { target: { value: "test-key" } });
      expect(key, `custom=${custom}`).toHaveFocus();
      expect(key, `custom=${custom}`).toHaveAttribute("type", "password");
      await user.click(within(dialog).getByRole("button", { name: "Show API key" }));
      expect(key, `custom=${custom}`).toHaveAttribute("type", "text");
      expect(key, `custom=${custom}`).toHaveValue("test-key");
      await user.click(screen.getByRole("button", { name: "Add provider" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "Add provider" })).toBeEnabled());
      expect(screen.getByRole("dialog"), `custom=${custom}`).toBe(dialog);
      expect(within(dialog).getByPlaceholderText("Enter API key"), `custom=${custom}`).toHaveValue("test-key");
      await user.click(within(dialog).getByRole("button", { name: "Back to providers" }));
      expect(screen.getByRole("dialog", { name: "Add provider" }), `custom=${custom}`).toBe(dialog);
      await user.click(custom
        ? screen.getByRole("button", { name: "Custom" })
        : screen.getByRole("option", { name: "Moonshot" }));
      expect(screen.getByPlaceholderText("Enter API key"), `custom=${custom}`).toHaveValue("");
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeVisible());
      expect(screen.queryByRole("button", { name: "Moonshot" }), `custom=${custom}`).not.toBeInTheDocument();
    }
  });

  it("signs in to xAI Grok from manager or preset and recognizes remote access before starting", async () => {
    const makeXaiProvider = () => ({
      name: "xai_grok",
      label: "xAI Grok",
      configured: false,
      auth_type: "oauth",
      api_key_required: false,
      api_key_hint: null,
      api_base: null,
      default_api_base: "https://cli-chat-proxy.grok.com/v1",
      model_catalog: "builtin",
      oauth_account: null,
      oauth_expires_at: null,
      oauth_login_supported: true,
    } satisfies SettingsPayload["providers"][number]);

    for (const fromPreset of [false, true]) {
      resetProvidersView();
      const xaiProvider = makeXaiProvider();
      const payload: SettingsPayload = { ...settingsPayload(), providers: [xaiProvider] };
      const signedIn: SettingsPayload = {
        ...payload,
        providers: [{ ...xaiProvider, configured: true, oauth_account: "user@example.com" }],
      };
      const authorization = {
        status: "authorization_required",
        provider: "xai_grok",
        flow_id: "flow-123",
        authorization_url: "https://auth.x.ai/oauth2/authorize?state=test",
        expires_in: 600,
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(payload);
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        return jsonResponse({});
      }));
      requestMutationMock
        .mockResolvedValueOnce(authorization)
        .mockResolvedValueOnce(signedIn);
      const popup = { opener: window, location: { href: "about:blank" }, close: vi.fn() };
      vi.stubGlobal("open", vi.fn(() => popup));

      (fromPreset ? renderSettingsView : renderProviderManager)({ initialSection: "models", initialSettings: payload });

      if (fromPreset) {
        const user = setupUser();
        await user.click(screen.getByRole("button", { name: "New preset" }));
        fireEvent.change(screen.getByRole("textbox", { name: "Preset name" }), { target: { value: "OAuth preset" } });
        await user.click(screen.getByRole("combobox", { name: "No configured providers" }));
        await user.click(screen.getByRole("option", { name: "Add provider" }));
        await user.click(screen.getByRole("option", { name: "xAI Grok" }));
      } else {
        await chooseProviderToConfigure("xAI Grok");
      }

      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.provider.oauth_login",
          { provider: "xai_grok" },
          20_000,
        ),
      );
      expect(popup.opener).toBeNull();
      expect(popup.location.href).toBe(authorization.authorization_url);
      expect(
        screen.getByText(
          "Complete sign-in in your browser. If nanobot does not connect automatically, paste the authorization code below.",
        ),
      ).toBeInTheDocument();
      const callbackInput = await screen.findByRole("textbox", { name: "Authorization code" });
      fireEvent.change(callbackInput, { target: { value: "secret" } });
      fireEvent.click(screen.getByRole("button", { name: "Finish sign-in" }));

      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.provider.oauth_complete",
          { provider: "xai_grok", flow_id: "flow-123", authorization_response: "secret" },
          20_000,
        ),
      );
      if (fromPreset) {
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "xAI Grok" })).not.toBeInTheDocument());
        expect(screen.getByRole("combobox", { name: "xAI Grok" })).toHaveFocus();
        expect(screen.getByRole("textbox", { name: "Preset name" })).toHaveValue("OAuth preset");
      } else {
        expect(await screen.findByText("Signed in")).toBeInTheDocument();
      }
    }

    resetProvidersView();
    const happyWindow = window as typeof window & { happyDOM: { setURL: (url: string) => void } };
    const originalUrl = window.location.href;
    happyWindow.happyDOM.setURL("http://203.0.113.10:18887/#/settings?section=models");
    try {
      const payload: SettingsPayload = { ...settingsPayload(), providers: [makeXaiProvider()] };
      const authorization = {
        status: "authorization_required",
        provider: "xai_grok",
        flow_id: "flow-remote",
        authorization_url: "https://auth.x.ai/oauth2/authorize?state=remote",
        expires_in: 600,
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(payload);
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        return jsonResponse({});
      }));
      requestMutationMock.mockResolvedValueOnce(authorization);
      const popup = { opener: window, location: { href: "about:blank" }, close: vi.fn() };
      const openMock = vi.fn(() => popup);
      vi.stubGlobal("open", openMock);

      renderProviderManager({ initialSection: "models", initialSettings: payload });
      await chooseProviderToConfigure("xAI Grok");
      expect(
        screen.getByText(
          "Select Sign in to open xAI on your computer, then paste the authorization code shown after login.",
        ),
      ).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      const dialog = (await screen.findByText("Select Sign in to open xAI on your computer. After signing in, paste the authorization code shown by xAI below.")).closest('[role="dialog"]') as HTMLElement;
      expect(openMock).not.toHaveBeenCalled();
      expect(within(dialog).getByRole("textbox", { name: "Authorization code" })).toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
      expect(openMock).toHaveBeenCalledWith(authorization.authorization_url, "_blank", "noopener,noreferrer");
      expect(popup.opener).toBeNull();
    } finally {
      happyWindow.happyDOM.setURL(originalUrl);
    }
  });

  it("completes local polling and remote callback OpenAI Codex OAuth flows", async () => {
    const makeCodexProvider = () => ({
      name: "openai_codex",
      label: "OpenAI Codex",
      configured: false,
      auth_type: "oauth",
      api_key_required: false,
      api_key_hint: null,
      api_base: null,
      default_api_base: "https://chatgpt.com/backend-api",
      model_catalog: "builtin",
      oauth_account: null,
      oauth_expires_at: null,
      oauth_login_supported: true,
    } satisfies SettingsPayload["providers"][number]);

    const localCodex = makeCodexProvider();
    const localPayload: SettingsPayload = { ...settingsPayload(), providers: [localCodex] };
    const localSignedIn: SettingsPayload = {
      ...localPayload,
      providers: [{ ...localCodex, configured: true, oauth_account: "acct-codex" }],
    };
    const localAuth = {
      status: "authorization_required",
      provider: "openai_codex",
      flow_id: "flow-codex-local",
      authorization_url: "https://auth.openai.com/oauth/authorize?state=local",
      expires_in: 600,
      completion_input: "callback_url",
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(localPayload);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      return jsonResponse({});
    }));
    requestMutationMock.mockResolvedValueOnce(localAuth).mockResolvedValueOnce(localSignedIn);
    const localOpen = vi.fn();
    vi.stubGlobal("open", localOpen);

    renderProviderManager({ initialSection: "models", initialSettings: localPayload });
    await chooseProviderToConfigure("OpenAI Codex");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    const localDialog = (await screen.findByText("Finish signing in using your browser. If nanobot does not connect automatically, copy the full localhost URL from the address bar, even if the page did not load. Paste it below and select “Finish sign-in”.")).closest('[role="dialog"]') as HTMLElement;
    expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.oauth_login", { provider: "openai_codex" }, 20_000);
    expect(localOpen).not.toHaveBeenCalled();
    expect(within(localDialog).getByText("Waiting for sign-in to finish")).toBeInTheDocument();
    expect(await screen.findByText("Signed in", {}, { timeout: 2500 })).toBeInTheDocument();

    resetProvidersView();
    const happyWindow = window as typeof window & { happyDOM: { setURL: (url: string) => void } };
    const originalUrl = window.location.href;
    happyWindow.happyDOM.setURL("http://203.0.113.10:18887/#/settings?section=models");
    try {
      const remoteCodex = makeCodexProvider();
      const remotePayload: SettingsPayload = { ...settingsPayload(), providers: [remoteCodex] };
      const remoteSignedIn: SettingsPayload = {
        ...remotePayload,
        providers: [{ ...remoteCodex, configured: true, oauth_account: "acct-codex" }],
      };
      const remoteAuth = {
        status: "authorization_required",
        provider: "openai_codex",
        flow_id: "flow-codex",
        authorization_url: "https://auth.openai.com/oauth/authorize?state=test",
        expires_in: 600,
        completion_input: "callback_url",
      };
      const callbackUrl = "http://localhost:1455/auth/callback?code=secret&state=test";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(remotePayload);
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        return jsonResponse({});
      }));
      requestMutationMock.mockImplementation(async (action: string, mutationPayload: Record<string, unknown>) => {
        if (action === "settings.provider.oauth_login") return remoteAuth;
        if (mutationPayload.authorization_response === callbackUrl) return remoteSignedIn;
        return { status: "pending", provider: "openai_codex", flow_id: "flow-codex" };
      });
      const popup = { opener: window, location: { href: "about:blank" }, close: vi.fn() };
      const openMock = vi.fn(() => popup);
      vi.stubGlobal("open", openMock);

      renderProviderManager({ initialSection: "models", initialSettings: remotePayload });
      await chooseProviderToConfigure("OpenAI Codex");
      expect(
        screen.getByText("Sign in through this browser, then paste the full localhost callback URL back into nanobot."),
      ).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      const dialog = (await screen.findByText("Open ChatGPT in this browser and finish signing in. Copy the full localhost URL from the address bar, even if the page did not load. Paste it below and select “Finish sign-in”.")).closest('[role="dialog"]') as HTMLElement;
      expect(openMock).not.toHaveBeenCalled();
      expect(within(dialog).getByText("Paste the callback URL to continue.")).toBeInTheDocument();
      const callbackInput = within(dialog).getByRole("textbox", { name: "Callback URL" });
      expect(callbackInput).toHaveAttribute("placeholder", "Paste the full callback URL here");

      fireEvent.click(within(dialog).getByRole("button", { name: "Open ChatGPT" }));
      expect(openMock).toHaveBeenCalledWith(remoteAuth.authorization_url, "_blank", "noopener,noreferrer");
      expect(popup.opener).toBeNull();

      fireEvent.change(callbackInput, { target: { value: callbackUrl } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));
      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.provider.oauth_complete",
          { provider: "openai_codex", flow_id: "flow-codex", authorization_response: callbackUrl },
          20_000,
        ),
      );
      expect(await screen.findByText("Signed in")).toBeInTheDocument();
    } finally {
      happyWindow.happyDOM.setURL(originalUrl);
    }
  });

  it("saves proxy switches for OAuth providers before sign-in and API-key providers without changing credentials", async () => {
    const base = settingsPayload();
    const providers: SettingsPayload["providers"] = [
      {
        name: "xai_grok",
        label: "xAI Grok",
        configured: false,
        auth_type: "oauth",
        api_key_required: false,
        api_key_hint: null,
        api_base: null,
        default_api_base: "https://cli-chat-proxy.grok.com/v1",
        model_catalog: "builtin",
        oauth_account: null,
        oauth_expires_at: null,
        oauth_login_supported: true,
        use_proxy: true,
        advanced_fields: ["extra_body", "use_proxy"],
        extra_body: null,
      },
      {
        name: "openai_codex",
        label: "OpenAI Codex",
        configured: false,
        auth_type: "oauth",
        api_key_required: false,
        api_key_hint: null,
        api_base: null,
        default_api_base: "https://chatgpt.com/backend-api",
        model_catalog: "builtin",
        oauth_account: null,
        oauth_expires_at: null,
        oauth_login_supported: true,
        use_proxy: false,
        advanced_fields: ["extra_body", "use_proxy"],
        extra_body: null,
      },
    ];
    let payload: SettingsPayload = { ...base, providers };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(payload);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      return jsonResponse({});
    }));
    requestMutationMock.mockImplementation(async (
      _action: string,
      values: { provider?: string; use_proxy?: boolean; extraBody?: string },
    ) => {
      payload = {
        ...payload,
        providers: payload.providers.map((provider) =>
          provider.name === values.provider
            ? { ...provider, use_proxy: values.use_proxy, extra_body: values.extraBody ? JSON.parse(values.extraBody) : null }
            : provider,
        ),
      };
      return payload;
    });

    renderProviderManager({ initialSection: "models", initialSettings: payload });

    await chooseProviderToConfigure("xAI Grok");
    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    const xaiProxy = screen.getByRole("switch", { name: "Use proxy" });
    expect(xaiProxy).toBeChecked();
    expect(screen.queryByPlaceholderText("http://127.0.0.1:7890")).not.toBeInTheDocument();
    fireEvent.click(xaiProxy);
    expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Sign in" })).toHaveAttribute(
      "title",
      "Save advanced changes before signing in.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));

    await waitFor(() =>
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.provider.update",
        { provider: "xai_grok", extraBody: "", use_proxy: false },
        20_000,
      ),
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Back to providers" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to providers" }));
    await chooseProviderToConfigure("OpenAI Codex");
    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    const codexProxy = screen.getByRole("switch", { name: "Use proxy" });
    expect(codexProxy).not.toBeChecked();
    fireEvent.click(codexProxy);
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));

    await waitFor(() =>
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.provider.update",
        { provider: "openai_codex", extraBody: "", use_proxy: true },
        20_000,
      ),
    );

    resetProvidersView();
    let apiKeyPayload: SettingsPayload = { ...settingsPayload(), providers: [{
      name: "openrouter", label: "OpenRouter", configured: true,
      api_key_hint: "sk-••••test", api_base: "https://openrouter.ai/api/v1",
      use_proxy: true, advanced_fields: ["use_proxy"],
    }] };
    requestMutationMock.mockImplementation(async (_action, values) => {
      apiKeyPayload = { ...apiKeyPayload, providers: apiKeyPayload.providers.map((provider) => ({ ...provider, use_proxy: values.use_proxy })) };
      return apiKeyPayload;
    });
    renderProviderManager({ initialSection: "models", initialSettings: apiKeyPayload });
    fireEvent.click(screen.getByRole("button", { name: "OpenRouter" }));
    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    const useProxy = screen.getByRole("switch", { name: "Use proxy" });
    expect(useProxy).toBeChecked();
    fireEvent.click(useProxy);
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.provider.update",
      { provider: "openrouter", apiBase: "https://openrouter.ai/api/v1", apiKey: undefined, use_proxy: false },
      20_000,
    ));
    fireEvent.click(await screen.findByRole("button", { name: "OpenRouter" }));
    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    expect(screen.getByRole("switch", { name: "Use proxy" })).not.toBeChecked();
  });

  it("maps provider request switches to raw extraBody fields and removes versioned web search tools cleanly", async () => {
    const base = settingsPayload();
    const providers: SettingsPayload["providers"] = [
      {
        name: "xai_grok",
        label: "xAI Grok",
        configured: true,
        auth_type: "oauth",
        api_key_required: false,
        oauth_account: "grok@example.com",
        oauth_login_supported: true,
        advanced_fields: ["extra_body", "use_proxy"],
        extra_body: null,
      },
      {
        name: "openai_codex",
        label: "OpenAI Codex",
        configured: true,
        auth_type: "oauth",
        api_key_required: false,
        oauth_account: "codex@example.com",
        oauth_login_supported: true,
        advanced_fields: ["extra_body", "use_proxy"],
        extra_body: null,
      },
      {
        name: "deepseek",
        label: "DeepSeek",
        configured: true,
        api_key_required: true,
        api_key_hint: "deep••••test",
        api_base: "https://api.deepseek.com",
        advanced_fields: ["extra_body"],
        extra_body: null,
      },
      {
        name: "openai",
        label: "OpenAI",
        configured: true,
        api_key_required: true,
        api_key_hint: "sk-••••test",
        api_base: "https://api.openai.com/v1",
        provider_api_configurable: true,
        request_apis: ["chat_completions", "responses"],
        advanced_fields: ["extra_body"],
        extra_body: null,
      },
    ];
    let payload: SettingsPayload = { ...base, providers };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(payload);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      return jsonResponse({});
    }));
    requestMutationMock.mockImplementation(async (_action, values) => {
      payload = { ...payload, providers: payload.providers.map((provider) =>
        provider.name === values.provider ? {
          ...provider,
          extra_body: values.extraBody ? JSON.parse(values.extraBody) : null,
          api: values.api ?? provider.api,
        } : provider) };
      return payload;
    });

    renderProviderManager({ initialSection: "models", initialSettings: payload });

    fireEvent.click(screen.getByRole("button", { name: "xAI Grok" }));
    const xSearch = screen.getByRole("switch", { name: "X Search" });
    expect(xSearch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(xSearch);
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.provider.update", expect.objectContaining({ provider: "xai_grok" }), 20_000,
    ));
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeVisible());

    fireEvent.click(screen.getByRole("button", { name: "OpenAI Codex" }));
    fireEvent.click(screen.getByRole("switch", { name: "Fast" }));
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.provider.update", expect.objectContaining({ provider: "openai_codex" }), 20_000,
    ));
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeVisible());

    fireEvent.click(screen.getByRole("button", { name: /^DeepSeek/ }));
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to providers" }));
    fireEvent.click(screen.getByRole("button", { name: "OpenAI" }));
    fireEvent.click(screen.getByRole("switch", { name: "OpenAI web search" }));
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "OpenAI" })).toBeVisible());

    await waitFor(() => {
      const requestUpdates = requestMutationMock.mock.calls
        .filter(([action]) => action === "settings.provider.update")
        .map(([, values]) => {
          const update = values as {
            provider: string;
            api?: { supported_apis: string[]; preferred_api: string };
            extraBody?: string;
          };
          return [update.provider, {
            ...(update.api ? { api: update.api } : {}),
            extraBody: JSON.parse(update.extraBody ?? "{}"),
          }] as const;
        });
      expect(requestUpdates).toEqual([
        ["xai_grok", { extraBody: { tools: [] } }],
        ["openai_codex", { extraBody: { service_tier: "priority" } }],
        ["openai", {
          api: { supported_apis: ["responses"], preferred_api: "responses" },
          extraBody: { tools: [{ type: "web_search" }] },
        }],
      ]);
    });

    resetProvidersView();
    const versionedPayload: SettingsPayload = {
      ...settingsPayload(),
      providers: [{
        name: "openai",
        label: "OpenAI",
        configured: true,
        api_key_required: true,
        api_key_hint: "sk-••••test",
        api_base: "https://api.openai.com/v1",
        provider_api_configurable: true,
        request_apis: ["chat_completions", "responses"],
        advanced_fields: ["extra_body"],
        extra_body: {
          metadata: { owner: "legacy-config" },
          tools: [
            { type: "web_search_preview", search_context_size: "medium" },
            { type: "file_search", vector_store_ids: ["vs_legacy"] },
          ],
        },
      }],
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(versionedPayload);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      return jsonResponse({});
    }));
    requestMutationMock.mockResolvedValueOnce(versionedPayload);

    renderProviderManager({ initialSection: "models", initialSettings: versionedPayload });
    fireEvent.click(await screen.findByRole("button", { name: "OpenAI" }));
    const searchSwitch = screen.getByRole("switch", { name: "OpenAI web search" });
    expect(searchSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(searchSwitch);
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));

    await waitFor(() => {
      const updateCall = requestMutationMock.mock.calls.find(([action]) => action === "settings.provider.update");
      expect(updateCall).toBeTruthy();
      const values = updateCall?.[1] as { extraBody: string };
      expect(JSON.parse(values.extraBody)).toEqual({
        metadata: { owner: "legacy-config" },
        tools: [{ type: "file_search", vector_store_ids: ["vs_legacy"] }],
      });
    });
  });

  it("creates custom providers with advanced settings and capability-gated connection APIs", async () => {
    const user = setupUser();
    let payload: SettingsPayload = {
      ...settingsPayload(),
      providers: [
        {
          name: "deepseek", label: "DeepSeek", configured: true,
          api_key_required: true, api_key_hint: "deep••••test", api_base: "https://api.deepseek.com",
        },
        {
          name: "openrouter", label: "OpenRouter", configured: false,
          api_key_required: true, api_key_hint: null, api_base: null, default_api_base: "https://openrouter.ai/api/v1",
        },
      ],
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(payload);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
      return jsonResponse({});
    }));
    requestMutationMock.mockImplementationOnce(async (_action: string, values: ProviderCreationUpdate) => {
      payload = {
        ...payload,
        created_provider: "custom-company-gateway",
        providers: [
          ...payload.providers,
          {
            name: "custom-company-gateway",
            label: values.name,
            is_custom: true,
            configured: true,
            api_key_required: false,
            api_key_hint: "sk-c••••pany",
            api_base: values.apiBase,
            default_api_base: null,
            advanced_fields: ["extra_headers", "extra_body", "extra_query", "use_proxy", "thinking_style"],
            extra_headers: JSON.parse(values.extraHeaders ?? "{}"),
            extra_body: JSON.parse(values.extraBody ?? "{}"),
            extra_query: JSON.parse(values.extraQuery ?? "{}"),
            use_proxy: values.use_proxy,
            thinking_style: values.thinkingStyle,
          },
        ],
      };
      return payload;
    });

    renderProviderManager({ initialSection: "models", initialSettings: payload });
    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
    const customOption = await screen.findByRole("button", { name: "Custom" });
    const openRouterOption = screen.getByRole("option", { name: "OpenRouter" });
    expect(customOption.querySelector("svg, img")).not.toBeNull();
    expect(openRouterOption.querySelector("svg, img")).not.toBeNull();
    fireEvent.click(customOption);

    fireEvent.change(screen.getByPlaceholderText("My model provider"), { target: { value: "Company Gateway" } });
    fireEvent.change(screen.getByPlaceholderText("https://api.example.com/v1"), { target: { value: "https://gateway.example/v1" } });
    fireEvent.change(screen.getByPlaceholderText("Enter API key"), { target: { value: "sk-company" } });

    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    expect(screen.getByRole("combobox", { name: "Default API" })).toHaveTextContent("Chat Completions");
    expect(screen.getByRole("group", { name: "Supported APIs" })).toBeInTheDocument();

    for (const [title, value] of [
      ["Headers", '{"X-Tenant":"engineering"}'],
      ["Body parameters", '{"service_tier":"priority"}'],
      ["Query parameters", '{"api-version":"2026-01-01"}'],
    ]) {
      fireEvent.click(screen.getByRole("button", { name: `${title} Not configured Edit` }));
      const editor = screen.getByRole("dialog", { name: title });
      fireEvent.change(within(editor).getByRole("textbox", { name: title }), { target: { value } });
      fireEvent.click(within(editor).getByRole("button", { name: "Apply" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: title })).not.toBeInTheDocument());
    }
    fireEvent.click(screen.getByRole("switch", { name: "Use proxy" }));
    fireEvent.pointerDown(screen.getByRole("button", { name: "Reasoning format" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "enable_thinking" }));
    fireEvent.click(screen.getByRole("button", { name: "Add provider" }));

    await waitFor(() => {
      const createCall = requestMutationMock.mock.calls.find(([action]) => action === "settings.provider.create");
      expect(createCall).toBeTruthy();
      expect(createCall?.[1]).toEqual({
        name: "Company Gateway",
        apiKey: "sk-company",
        apiBase: "https://gateway.example/v1",
        api: { supported_apis: ["chat_completions"], preferred_api: "chat_completions" },
        use_proxy: true,
        extraHeaders: '{"X-Tenant":"engineering"}',
        extraBody: '{"service_tier":"priority"}',
        extraQuery: '{"api-version":"2026-01-01"}',
        thinkingStyle: "enable_thinking",
      });
    });
    expect(await screen.findByRole("button", { name: "Company Gateway" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add provider" })).toBeInTheDocument();

    resetProvidersView();
    let apiPayload = settingsPayload();
    const api = { supported_apis: ["anthropic_messages" as const], preferred_api: "anthropic_messages" as const };
    requestMutationMock.mockImplementation(async (action, args) => {
      if (action === "settings.provider.create") {
        apiPayload = {
          ...apiPayload,
          providers: [...apiPayload.providers, {
            name: "tenant", label: "Tenant", is_custom: true, configured: true,
            api_base: args.apiBase, api: args.api,
            provider_api_configurable: true,
            request_apis: args.api.supported_apis,
          }],
        };
      }
      if (action === "settings.provider.update") {
        apiPayload = { ...apiPayload, providers: apiPayload.providers.map((row) => row.name === "tenant"
          ? { ...row, api: args.api, request_apis: args.api.supported_apis } : row) };
      }
      return apiPayload;
    });
    renderProviderManager({ initialSection: "models", initialSettings: apiPayload });
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    await user.click(screen.getByRole("button", { name: "Custom" }));
    fireEvent.change(screen.getByPlaceholderText("My model provider"), { target: { value: "Tenant" } });
    fireEvent.change(screen.getByPlaceholderText("https://api.example.com/v1"), { target: { value: "https://tenant.test" } });
    expect(screen.queryByRole("group", { name: "Supported APIs" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    expect(screen.getByRole("switch", { name: "Chat Completions" })).toBeDisabled();
    await user.click(screen.getByRole("switch", { name: "Anthropic Messages" }));
    await user.click(screen.getByRole("switch", { name: "Chat Completions" }));
    expect(screen.getByRole("combobox", { name: "Default API" })).toHaveTextContent("Anthropic Messages");
    expect(screen.getByRole("switch", { name: "Anthropic Messages" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeVisible());
    expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.create", expect.objectContaining({ api }), 20_000);
    await user.click(screen.getByRole("button", { name: "Tenant" }));
    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    expect(screen.getByRole("combobox", { name: "Default API" })).toHaveTextContent("Anthropic Messages");
    await user.click(screen.getByRole("switch", { name: "Responses" }));
    await user.click(screen.getByRole("combobox", { name: "Default API" }));
    await user.click(screen.getByRole("option", { name: "Responses" }));
    await user.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.update", expect.objectContaining({
      provider: "tenant", api: { supported_apis: ["anthropic_messages", "responses"], preferred_api: "responses" },
    }), 20_000));
    await user.click(screen.getByRole("button", { name: "Tenant" }));
    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    expect(screen.getByRole("combobox", { name: "Default API" })).toHaveTextContent("Responses");
  });

  it("handles OpenAI API routing defaults, non-API-capable edits, provider ordering, and Test connection", async () => {
    const user = setupUser();
    let payload = settingsPayload();
    payload.providers = [{
      name: "openai", label: "OpenAI", configured: true,
      api_key_hint: "sk-...",
      provider_api_configurable: true, request_apis: ["chat_completions", "responses"],
      api: { supported_apis: ["responses"], preferred_api: "responses" },
    }];
    requestMutationMock.mockImplementation(async (_action, args) => {
      payload = { ...payload, providers: [{ ...payload.providers[0], api: args.api }] };
      return payload;
    });
    renderProviderManager({ initialSection: "models", initialSettings: payload });
    await user.click(screen.getByRole("button", { name: "OpenAI" }));
    expect(screen.queryByRole("combobox", { name: "Default API" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    expect(screen.getByRole("combobox", { name: "Default API" })).toHaveTextContent("Responses");
    await user.click(screen.getByRole("combobox", { name: "Default API" }));
    await user.click(screen.getByRole("option", { name: "Chat Completions" }));
    await user.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeVisible());
    expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.update", expect.objectContaining({
      provider: "openai", api: { supported_apis: ["chat_completions"], preferred_api: "chat_completions" },
    }), 20_000);
    await user.click(screen.getByRole("button", { name: "OpenAI" }));
    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    expect(screen.getByRole("combobox", { name: "Default API" })).toHaveTextContent("Chat Completions");
    await user.click(screen.getByRole("combobox", { name: "Default API" }));
    await user.click(screen.getByRole("option", { name: "Auto" }));
    await user.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeVisible());
    expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.update", expect.objectContaining({
      provider: "openai", api: null,
    }), 20_000);
    await user.click(screen.getByRole("button", { name: "OpenAI" }));
    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    expect(screen.getByRole("combobox", { name: "Default API" })).toHaveTextContent("Auto");

    resetProvidersView();
    const legacyPayload = settingsPayload();
    legacyPayload.providers = [{
      name: "openai", label: "OpenAI", configured: true,
      api_key_hint: "sk-...",
      api_base: "https://api.openai.com/v1", advanced_fields: ["extra_body"],
      extra_body: { tools: [{ type: "web_search" }] },
    }];
    renderProviderManager({ initialSection: "models", initialSettings: legacyPayload });
    fireEvent.click(screen.getByRole("button", { name: "OpenAI" }));
    expect(screen.queryByRole("combobox", { name: "Default API" })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "OpenAI web search" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("API URL"), { target: { value: "https://gateway.test/v1" } });
    fireEvent.change(screen.getByPlaceholderText("Enter API key"), { target: { value: "gateway-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith("settings.provider.update", expect.objectContaining({
      provider: "openai", apiBase: "https://gateway.test/v1", apiKey: "gateway-key",
    }), 20_000));
    const update = requestMutationMock.mock.calls.at(-1)?.[1];
    expect(JSON.parse(update.extraBody)).toEqual({ tools: [{ type: "web_search" }] });

    resetProvidersView();
    const orderPayload = settingsPayload();
    orderPayload.providers = [
      { name: "orcarouter", is_inference_platform: true, label: "OrcaRouter", configured: false, auth_type: "api_key", model_catalog: "catalog" },
      { name: "edenai", is_inference_platform: true, label: "Eden AI", configured: false, auth_type: "api_key", model_catalog: "catalog" },
      { name: "openrouter", is_inference_platform: true, label: "OpenRouter", configured: false, auth_type: "api_key", model_catalog: "catalog" },
      { name: "anthropic", label: "Anthropic", configured: false, auth_type: "api_key", model_catalog: "unsupported" },
      { name: "openai", connection_test_supported: true, label: "OpenAI", configured: false, auth_type: "api_key", api_key_required: true, default_api_base: "https://api.openai.com/v1", model_catalog: "official" },
      { name: "deepseek", label: "DeepSeek", configured: false, auth_type: "api_key", model_catalog: "official" },
      { name: "gemini", label: "Gemini", configured: false, auth_type: "api_key", model_catalog: "official" },
      { name: "ovms", label: "OpenVINO", configured: false, auth_type: "api_key", api_key_required: false, model_catalog: "local" },
      { name: "vllm", label: "vLLM", configured: false, auth_type: "api_key", api_key_required: false, model_catalog: "local" },
      { name: "ollama", connection_test_supported: true, label: "Ollama", configured: false, auth_type: "api_key", api_key_required: false, default_api_base: "http://localhost:11434/v1", model_catalog: "local" },
      { name: "lm_studio", label: "LM Studio", configured: false, auth_type: "api_key", api_key_required: false, model_catalog: "local" },
    ];
    requestMutationMock
      .mockResolvedValueOnce({
        provider: "ollama", status: "ok", ok: true, model_count: 3, message: "Connected (3 models available).",
      })
      .mockResolvedValueOnce({
        provider: "openai", status: "auth_error", ok: false, verification: "unauthorized", model_count: 0,
        message: "The provider rejected the configured credential (HTTP 401).",
      });
    renderProviderManager({ initialSection: "models", initialSettings: orderPayload });
    await user.click(screen.getByRole("button", { name: "Add provider" }));

    const apiKeyGroup = screen.getByRole("group", { name: "Model vendors (API key)" });
    const apiKeyLabels = within(apiKeyGroup).getAllByRole("option").map((el) => el.getAttribute("aria-label"));
    expect(apiKeyLabels).toEqual(["OpenAI", "Anthropic", "Gemini", "DeepSeek"]);
    const platforms = screen.getByRole("group", { name: "Inference platforms (API key)" });
    expect(within(platforms).getAllByRole("option").map((el) => el.getAttribute("aria-label")))
      .toEqual(["OpenRouter", "OrcaRouter", "Eden AI"]);

    const localGroup = screen.getByRole("group", { name: "Local" });
    const localLabels = within(localGroup).getAllByRole("option").map((el) => el.getAttribute("aria-label"));
    expect(localLabels).toEqual(["Ollama", "LM Studio", "vLLM", "OpenVINO"]);

    await user.click(screen.getByRole("option", { name: "Ollama" }));
    const ollamaDialog = screen.getByRole("dialog", { name: "Ollama" });
    expect(within(ollamaDialog).getByText("Optional")).toBeVisible();
    await user.click(within(ollamaDialog).getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.provider.test",
      expect.objectContaining({ provider: "ollama", apiBase: "http://localhost:11434/v1" }),
      20_000,
    ));
    expect(await screen.findByText("Connected (3 models available)")).toHaveTextContent("Connected (3 models available)");

    await user.click(within(ollamaDialog).getByRole("button", { name: "Back to providers" }));
    await user.click(screen.getByRole("option", { name: "OpenAI" }));
    const openaiDialog = screen.getByRole("dialog", { name: "OpenAI" });
    expect(within(openaiDialog).queryByText("Optional")).not.toBeInTheDocument();
    await user.type(within(openaiDialog).getByPlaceholderText("Enter API key"), "sk-bad");
    await user.click(within(openaiDialog).getByRole("button", { name: "Test connection" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Check the API key, region and plan",
    );
    await user.type(within(openaiDialog).getByPlaceholderText("Enter API key"), "-retry");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows provider save errors inside the modal toast viewport without bleeding, autofocuses API key edit with Keep existing cancel, and isolates OAuth sign-out busy state", async () => {
    const user = setupUser();

    const saveErrorPayload = settingsPayload();
    saveErrorPayload.providers = [{
      name: "openai", label: "OpenAI", configured: true,
      api_key_hint: "sk-••••test", api_base: "https://api.openai.com/v1",
      connection_test_supported: true,
    }];
    requestMutationMock.mockRejectedValueOnce(new Error("Gateway rejected provider save"));
    renderProviderManager({ initialSection: "models", initialSettings: saveErrorPayload });
    await user.click(screen.getByRole("button", { name: "OpenAI" }));

    const editKeyBtn = screen.getByRole("button", { name: "Edit API key" });
    await user.click(editKeyBtn);
    const keyInput = screen.getByPlaceholderText("Leave blank to keep the current key");
    expect(keyInput).toHaveFocus();
    expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Keep existing" }));
    expect(screen.getByRole("button", { name: "Edit API key" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Test connection" })).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Edit API key" }));
    await user.type(screen.getByPlaceholderText("Leave blank to keep the current key"), "sk-updated-key");
    await user.click(screen.getByRole("button", { name: "Save provider" }));
    const toastAlert = await screen.findByRole("alert");
    expect(toastAlert).toHaveTextContent("Gateway rejected provider save");
    expect(toastAlert.closest('body > [data-toast-viewport="catalog"]')).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByText("Gateway rejected provider save")).not.toBeInTheDocument();

    resetProvidersView();
    let resolveLogout!: (value: SettingsPayload) => void;
    const oauthProvider = {
      name: "openai_codex", label: "OpenAI Codex", configured: true,
      auth_type: "oauth" as const, api_key_required: false, oauth_login_supported: true,
    };
    const oauthPayload: SettingsPayload = { ...settingsPayload(), providers: [oauthProvider] };
    requestMutationMock.mockImplementationOnce(() => new Promise<SettingsPayload>((resolve) => { resolveLogout = resolve; }));
    renderProviderManager({ initialSection: "models", initialSettings: oauthPayload });
    expect(screen.queryByRole("button", { name: /^(Remove|Sign out) OpenAI Codex/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "OpenAI Codex" }));
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Signing out" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Signing in" })).not.toBeInTheDocument();
    await act(async () => {
      resolveLogout({ ...oauthPayload, providers: [{ ...oauthProvider, configured: false }] });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled());
  });

  it("guards dirty provider edits against accidental Escape and backdrop dismissal", async () => {
    const user = setupUser();
    const payload = settingsPayload();
    payload.providers = [{ name: "deepseek", label: "DeepSeek", configured: true, api_base: "https://api.deepseek.com" }];
    renderProviderManager({ initialSection: "models", initialSettings: payload });

    await user.click(screen.getByRole("button", { name: "DeepSeek" }));
    const dialog = screen.getByRole("dialog", { name: "DeepSeek" });
    const urlInput = within(dialog).getByLabelText("API URL");
    fireEvent.change(urlInput, { target: { value: "https://proxy.example/v1" } });

    fireEvent.keyDown(dialog, { key: "Escape" });
    let confirm = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "DeepSeek" })).toBeVisible();
    expect(urlInput).toHaveValue("https://proxy.example/v1");

    fireEvent.pointerDown(dialog.closest("[data-dialog-backdrop]")!);
    confirm = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(requestMutationMock).not.toHaveBeenCalled();
  });
});
