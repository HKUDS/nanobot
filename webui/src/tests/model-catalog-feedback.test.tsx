import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ModelIdPicker } from "@/components/settings/shared/ModelControls";
import type { ProviderModelsPayload } from "@/lib/types";
import { installSettingsViewTestHooks, jsonResponse, openPopover, settingsPayload } from "@/tests/settings-test-utils";
import en from "@/i18n/locales/en/common.json";
import zhCN from "@/i18n/locales/zh-CN/common.json";

async function openModelPicker(input = screen.getByRole("combobox", { name: "Select model" })) {
  await openPopover(input);
}

function settings() {
  return {
    ...settingsPayload(),
    providers: [{
      name: "openai_codex", label: "OpenAI Codex", configured: true,
      auth_type: "oauth" as const, model_catalog: "hybrid" as const,
      oauth_login_supported: true,
    }],
  };
}

function catalog(
  source: ProviderModelsPayload["source"],
  error_kind: ProviderModelsPayload["error_kind"],
): ProviderModelsPayload {
  return {
    provider: "openai_codex", label: "OpenAI Codex", status: "available",
    catalog_kind: "hybrid", source, error_kind,
    models: [{ id: "openai-codex/offline-model", label: "Offline model" }],
    model_count: 1,
    // Never use raw provider text as a translated, user-facing catalog notice.
    message: "private upstream response fixture",
  };
}

function resetScenario() {
  cleanup();
  localStorage.removeItem("nanobot-webui.settings-preferences");
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
}

describe("OAuth catalog feedback", () => {
  installSettingsViewTestHooks();

  it("replaces stale or fallback models with sign-in after auth fails and removes pending custom choices", async () => {
    for (const source of ["stale", "fallback"] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(catalog(source, "auth_required"))));
      const onChange = vi.fn();
      const login = vi.fn();
      render(<ModelIdPicker token="tok" settings={settings()} provider="openai_codex"
        value="openai-codex/saved-model" showProviderLogos onChange={onChange} onProviderOAuthLogin={login} />);
      await openModelPicker();
      const notice = await screen.findByRole("status");
      expect(notice, source).toHaveTextContent("Authorization expired. Please sign in again.");
      expect(notice, source).not.toHaveTextContent("out of date");
      expect(screen.queryByText(/private upstream/), source).not.toBeInTheDocument();
      expect(screen.queryByRole("option"), source).not.toBeInTheDocument();
      expect(screen.queryByRole("listbox"), source).not.toBeInTheDocument();
      expect(screen.getByRole("combobox"), source).toHaveAttribute("readonly");
      expect(screen.getByRole("combobox"), source).toHaveValue("openai-codex/saved-model");
      expect(onChange, source).not.toHaveBeenCalled();
      const signIn = screen.getByRole("button", { name: "Sign in again" });
      expect(signIn, source).toHaveAttribute("aria-describedby", notice.id);
      expect(signIn, source).toHaveFocus();
      fireEvent.click(signIn);
      expect(login, source).toHaveBeenCalledWith("openai_codex");
      expect(screen.getByRole("combobox"), source).toHaveAttribute("readonly");
      resetScenario();
    }

    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    const onChange = vi.fn();
    render(<ModelIdPicker token="tok" settings={settings()} provider="openai_codex"
      value="" showProviderLogos onChange={onChange} onProviderOAuthLogin={vi.fn()} />);
    await openModelPicker();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "openai-codex/custom-model" } });
    expect(screen.getByRole("option", { name: /Use.*custom-model/ })).toBeVisible();
    await act(async () => { finish(jsonResponse(catalog("stale", "auth_required"))); });
    expect(screen.getByRole("combobox")).toHaveAttribute("readonly");
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in again" })).toHaveFocus();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps stale and fallback models for temporary or legacy failures", async () => {
    for (const [source, kind] of [
      ["fallback", "unavailable"], ["fallback", undefined], ["stale", "unavailable"],
    ] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(catalog(source, kind))));
      const onChange = vi.fn();
      render(<ModelIdPicker token="tok" settings={settings()} provider="openai_codex"
        value="" showProviderLogos onChange={onChange} onProviderOAuthLogin={vi.fn()} />);
      await openModelPicker();
      const notice = await screen.findByRole("status");
      expect(notice, `${source}:${kind}`).toHaveTextContent("Refresh failed. Click to retry");
      expect(notice, `${source}:${kind}`).toHaveTextContent(source === "stale" ? "Cached list" : "Built-in list");
      expect(notice, `${source}:${kind}`).toHaveTextContent("out of date");
      expect(screen.queryByRole("button", { name: "Sign in again" }), `${source}:${kind}`).not.toBeInTheDocument();
      expect(screen.getByRole("option", { name: /Offline model/ }), `${source}:${kind}`).toBeVisible();
      const search = screen.getByRole("combobox");
      expect(search, `${source}:${kind}`).toHaveAttribute("aria-describedby", notice.id);
      fireEvent.change(search, { target: { value: "openai-codex/custom-model" } });
      fireEvent.click(screen.getByRole("option", { name: /Use.*custom-model/ }));
      expect(onChange, `${source}:${kind}`).toHaveBeenCalledWith("openai-codex/custom-model");
      resetScenario();
    }
  });

  it("preserves known catalog state on reopen/refresh and isolates or clears stale auth failures", async () => {
    for (const errorKind of ["auth_required", null] as const) {
      let finish!: (response: Response) => void;
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(jsonResponse(catalog(errorKind ? "fallback" : "remote", errorKind)))
        .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
      vi.stubGlobal("fetch", fetchMock);
      const onChange = vi.fn();
      render(<ModelIdPicker token="tok" settings={settings()} provider="openai_codex"
        value="" showProviderLogos onChange={onChange} onProviderOAuthLogin={vi.fn()} />);
      const trigger = screen.getByRole("combobox", { name: "Select model" });
      await openModelPicker(trigger);
      if (errorKind) await screen.findByRole("button", { name: "Sign in again" });
      else await screen.findByRole("option", { name: /Offline model/ });
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
      await waitFor(() => expect(trigger).toHaveFocus());
      if (errorKind) fireEvent.keyDown(trigger, { key: "ArrowDown" });
      else fireEvent.change(trigger, { target: { value: "offline" } });
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      if (errorKind) {
        expect(trigger).toHaveAttribute("readonly");
        expect(screen.queryByRole("option")).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Sign in again" })).toBeVisible();
      } else {
        expect(trigger).toHaveValue("offline");
        expect(trigger).not.toHaveAttribute("readonly");
        expect(screen.getByRole("option", { name: /Offline model/ })).toBeVisible();
        expect(screen.queryByRole("status", { name: "Loading models" })).not.toBeInTheDocument();
      }
      await act(async () => { finish(jsonResponse(catalog("remote", null))); });
      expect(screen.getByRole("combobox")).toBeVisible();
      expect(screen.getByRole("option", { name: /Offline model/ })).toBeVisible();
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
      resetScenario();
    }

    const switchFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse(catalog("fallback", "auth_required")))
      .mockImplementationOnce(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", switchFetch);
    const payload = settings();
    payload.providers.push({ ...payload.providers[0], name: "xai_grok", label: "xAI Grok" });
    const switchProps = { token: "tok", settings: payload, value: "", showProviderLogos: true, onChange: vi.fn() };
    const switchView = render(<ModelIdPicker {...switchProps} provider="openai_codex" />);
    await openModelPicker();
    expect(await screen.findByRole("status")).toHaveTextContent("Authorization expired");
    switchView.rerender(<ModelIdPicker {...switchProps} provider="xai_grok" />);
    await waitFor(() => expect(switchFetch).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("status", { name: "Loading models" })).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("combobox")).toBeVisible();
    resetScenario();

    const reloadFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse(catalog("stale", "auth_required")))
      .mockResolvedValueOnce(jsonResponse({
        ...catalog("remote", null), message: null,
        models: [{ id: "openai-codex/new-model", label: "New model" }],
      }));
    vi.stubGlobal("fetch", reloadFetch);
    const reloadProps = { token: "tok", provider: "openai_codex", value: "", showProviderLogos: true, onChange: vi.fn() };
    const reloadView = render(<ModelIdPicker {...reloadProps} settings={settings()} />);
    await openModelPicker();
    expect(await screen.findByRole("status")).toHaveTextContent("Authorization expired");
    expect(screen.getByRole("combobox")).toHaveAttribute("readonly");
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
    reloadView.rerender(<ModelIdPicker {...reloadProps} settings={settings()} />);
    expect(await screen.findByRole("option", { name: /New model/ })).toBeVisible();
    expect(screen.getByRole("combobox")).toBeVisible();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(reloadFetch).toHaveBeenCalledTimes(2);
    resetScenario();

    let finishOld!: (response: Response) => void;
    const raceFetch = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finishOld = resolve; }))
      .mockResolvedValueOnce(jsonResponse(catalog("remote", null)));
    vi.stubGlobal("fetch", raceFetch);
    const raceProps = { token: "tok", provider: "openai_codex", value: "", showProviderLogos: true, onChange: vi.fn() };
    const raceView = render(<ModelIdPicker {...raceProps} settings={settings()} />);
    await openModelPicker();
    await waitFor(() => expect(raceFetch).toHaveBeenCalledTimes(1));
    raceView.rerender(<ModelIdPicker {...raceProps} settings={settings()} />);
    await screen.findByRole("option", { name: /Offline model/ });
    await act(async () => { finishOld(jsonResponse(catalog("fallback", "auth_required"))); });
    expect(screen.getByRole("option", { name: /Offline model/ })).toBeVisible();
    expect(screen.getByRole("combobox")).not.toHaveAttribute("readonly");
  });

  it("includes localized catalog notices", () => {
    for (const locale of [en, zhCN]) {
      for (const key of ["catalogAuthRequired", "catalogAuthError", "catalogUnavailable", "catalogStale", "catalogFallback", "presetCreated"] as const) {
        expect(locale.settings.models[key].length, key).toBeGreaterThan(0);
      }
    }
  });
});

describe("API-key and local model catalog feedback", () => {
  installSettingsViewTestHooks();

  it("surfaces backend auth and server errors without showing the not-configured fallback", async () => {
    const authPayload: ProviderModelsPayload = {
      provider: "deepseek", label: "DeepSeek", status: "auth_error", catalog_kind: "official",
      models: [], model_count: 0, message: "The provider rejected the configured credential (HTTP 401).",
    };
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(authPayload)));
    render(<ModelIdPicker token="tok" provider="deepseek" value="" showProviderLogos onChange={vi.fn()} settings={{
      ...settingsPayload(),
      providers: [{ name: "deepseek", label: "DeepSeek", configured: true, auth_type: "api_key", model_catalog: "official" }],
    }} />);
    await openModelPicker();
    const authNotice = await screen.findByRole("status");
    expect(authNotice).toHaveTextContent("The provider rejected the configured credential (HTTP 401).");
    expect(screen.queryByText("Configure this provider before loading models.")).not.toBeInTheDocument();
    resetScenario();

    const errorPayload: ProviderModelsPayload = {
      provider: "custom_proxy", label: "My Proxy", status: "error", catalog_kind: "custom",
      models: [], model_count: 0, message: "Model list request failed with HTTP 502.",
    };
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(errorPayload)));
    render(<ModelIdPicker token="tok" provider="custom_proxy" value="" showProviderLogos onChange={vi.fn()} settings={{
      ...settingsPayload(),
      providers: [{ name: "custom_proxy", label: "My Proxy", configured: true, auth_type: "api_key", model_catalog: "custom" }],
    }} />);
    await openModelPicker();
    const proxyNotice = await screen.findByRole("status");
    expect(proxyNotice).toHaveTextContent("Refresh failed. Click to retry");
    expect(proxyNotice).toHaveTextContent("Model list request failed with HTTP 502.");
  });

  it("immediately fetches local /models on open and commits or discards typed custom model IDs", async () => {
    for (const { name, label } of [
      { name: "ollama", label: "Ollama" },
      { name: "lm_studio", label: "LM Studio" },
      { name: "vllm", label: "vLLM" },
    ]) {
      const fetchMock = vi.fn(async () => jsonResponse({
        provider: name, label, status: "available", catalog_kind: "local",
        models: [{ id: "qwen2.5:7b" }], model_count: 1,
      }));
      vi.stubGlobal("fetch", fetchMock);
      render(<ModelIdPicker token="tok" provider={name} value="" showProviderLogos onChange={vi.fn()} settings={{
        ...settingsPayload(),
        providers: [{
          name, label, configured: true, auth_type: "api_key",
          api_key_required: false, model_catalog: "local",
        }],
      }} />);
      await openModelPicker();
      await waitFor(() => expect(fetchMock, name).toHaveBeenCalledTimes(1));
      expect(await screen.findByRole("option", { name: /qwen2\.5:7b/ }), name).toBeVisible();
      resetScenario();
    }

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      provider: "deepseek", label: "DeepSeek", status: "available", catalog_kind: "official",
      models: [{ id: "deepseek-reasoner" }], model_count: 1,
    })));
    const onChange = vi.fn();
    render(<ModelIdPicker token="tok" provider="deepseek" value="" showProviderLogos onChange={onChange} settings={{
      ...settingsPayload(),
      providers: [{ name: "deepseek", label: "DeepSeek", configured: true, auth_type: "api_key", model_catalog: "official" }],
    }} />);
    const input = screen.getByRole("combobox", { name: "Select model" });
    await openModelPicker(input);
    fireEvent.change(input, { target: { value: "deepseek-chat" } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledWith("deepseek-chat");

    onChange.mockClear();
    await openModelPicker(input);
    fireEvent.change(input, { target: { value: "should-discard" } });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
  });
});
