import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";

import { useProviderModelCatalog } from "@/hooks/useProviderModelCatalog";
import {
  codexUltrafastSupported,
  getProviderModelCatalog,
  isCatalogAvailable,
  reasoningEffortValues,
} from "@/lib/provider-model-catalog";
import type { ModelOptionsCapability, ProviderModelsPayload, SessionModelOptions, SettingsPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

const NO_PROVIDER = {};
const PREFIX = "nanobot.model-options.v1.";
const INHERIT: SessionModelOptions = { reasoning_effort: null, codex_fast_mode: null };
type Preference = { preset: string; options: SessionModelOptions };
const preferenceKey = (host: string, session: string | null) => `${PREFIX}${JSON.stringify([host, session])}`;

function readPreference(key: string): Preference | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    if (typeof value?.preset !== "string" || !value.options) return null;
    const { reasoning_effort, codex_fast_mode } = value.options;
    if (reasoning_effort !== null && typeof reasoning_effort !== "string") return null;
    if (codex_fast_mode !== null && typeof codex_fast_mode !== "boolean" && codex_fast_mode !== "ultrafast") return null;
    return { preset: value.preset, options: { reasoning_effort, codex_fast_mode } };
  } catch { return null; }
}

function storePreference(key: string, value: Preference | null) {
  try {
    if (value) localStorage.setItem(key, JSON.stringify(value));
    else localStorage.removeItem(key);
  } catch { /* Browser preferences must not block sending. */ }
}

interface PresetOptions {
  model: string;
  provider?: SettingsPayload["providers"][number];
  capability: ModelOptionsCapability;
  allowsEffort: boolean;
}

function presetData(entry: PresetOptions, payload: ProviderModelsPayload | null, sessionValue?: SessionModelOptions) {
  const { model, capability, allowsEffort } = entry;
  const speed = sessionValue && capability.codex_fast_mode;
  return {
    value: sessionValue ?? INHERIT,
    capability: speed && payload?.provider === "openai_codex"
      ? { ...capability, codex_fast_mode: { ...speed, ultrafast_supported: codexUltrafastSupported(payload, model, speed.ultrafast_supported) } }
      : capability,
    efforts: allowsEffort ? reasoningEffortValues(payload, model, capability.reasoning_effort.values) : [],
    effortsPending: false,
  };
}

function usePresetData(entry: PresetOptions | undefined, token: string, open: boolean, sessionValue?: SessionModelOptions) {
  const provider = entry?.provider;
  const canLoad = !!entry?.model && !!provider?.configured && provider.model_catalog !== "unsupported";
  const loadEfforts = canLoad && entry.allowsEffort;
  const loadSpeed = canLoad && !!sessionValue && !!entry.capability.codex_fast_mode;
  const { payload, loading, failed, retry } = useProviderModelCatalog({
    revision: provider ?? NO_PROVIDER, token, provider: provider?.name ?? "",
    enabled: open && (loadEfforts || loadSpeed),
  });
  const effortsPending = loadEfforts && (loading || (!payload && !failed));
  const effortsFailed = loadEfforts && failed && !loading && !isCatalogAvailable(payload);
  return useMemo(() => entry ? {
    ...presetData(entry, payload, sessionValue),
    effortsPending,
    ...(effortsFailed ? { effortsFailed, onRetryEfforts: sessionValue && retry } : {}),
  } : null, [entry, payload, sessionValue, effortsPending, effortsFailed, retry]);
}

export function useSessionModelOptions({ sessionKey, preset, inspectedPreset = null, settings, open, disabled, storedValue }: {
  sessionKey: string | null;
  preset: string;
  inspectedPreset?: string | null;
  settings: SettingsPayload | null;
  open: boolean;
  disabled: boolean;
  storedValue?: SessionModelOptions;
}) {
  const { client, token, webuiCapabilities } = useClient();
  const enabled = !disabled && settings !== null && webuiCapabilities.includes("webui.model-options.v1");
  const host = client.preferenceScope;
  const key = preferenceKey(host, sessionKey);
  const entries = useRef(new Map<string, Preference | null>());
  const [, redraw] = useReducer((revision: number) => revision + 1, 0);
  let saved = entries.current.get(key);
  if (saved === undefined) {
    saved = readPreference(key);
    entries.current.set(key, saved);
  }
  const localOptions = saved?.preset === preset ? saved.options : undefined;
  const value = localOptions ?? storedValue ?? INHERIT;
  const dirty = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    for (const key of dirty.current) storePreference(key, entries.current.get(key) ?? null);
    dirty.current.clear();
  }, []);
  const remember = useCallback((entryKey: string, entry: Preference | null) => {
    entries.current.set(entryKey, entry);
    dirty.current.add(entryKey);
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, 250);
    redraw();
  }, [flush]);
  useEffect(() => {
    if (enabled && saved && saved.preset !== preset) remember(key, null);
  }, [enabled, key, preset, remember, saved]);
  useEffect(() => {
    window.addEventListener("pagehide", flush);
    return () => { window.removeEventListener("pagehide", flush); flush(); };
  }, [flush]);

  const presets = useMemo(() => {
    const options = new Map<string, PresetOptions>();
    if (!enabled) return options;
    const providers = new Map(settings.providers.map(provider => [provider.name, provider]));
    for (const { name, model, provider, resolved_provider, model_options } of settings.model_presets) {
      if (!model_options) continue;
      options.set(name, {
        model, provider: providers.get(resolved_provider ?? provider), capability: model_options,
        allowsEffort: model_options.reasoning_effort.values?.length !== 0,
      });
    }
    return options;
  }, [enabled, settings]);
  const data = usePresetData(presets.get(preset), token, open, value);
  const inspected = open && inspectedPreset && inspectedPreset !== preset ? presets.get(inspectedPreset) : undefined;
  const inspectedData = usePresetData(inspected, token, open);
  const getPresetData = useCallback((name: string) => {
    if (name === preset) return data;
    const entry = presets.get(name);
    if (!entry) return null;
    if (entry === inspected) return inspectedData;
    // List rows read the shared cache without starting a request.
    const { provider } = entry;
    const payload = provider ? getProviderModelCatalog(provider, token, provider.name).getSnapshot().payload : null;
    return presetData(entry, payload);
  }, [data, inspected, inspectedData, preset, presets, token]);

  const select = useCallback((options: SessionModelOptions) => {
    if (enabled) remember(key, { preset, options });
  }, [enabled, key, preset, remember]);
  const reset = useCallback((nextPreset: string, initialOptions?: SessionModelOptions) => {
    if (enabled) remember(key, { preset: nextPreset, options: initialOptions ?? INHERIT });
  }, [enabled, key, remember]);
  const moveToSession = useCallback((target: string, sentValue: SessionModelOptions | undefined) => {
    if (!enabled || sessionKey || !sentValue) return;
    const targetKey = preferenceKey(host, target);
    const targetChoice = entries.current.get(targetKey) ?? readPreference(targetKey);
    if (!targetChoice) remember(targetKey, { preset, options: sentValue });
    remember(key, null);
    flush();
  }, [enabled, flush, host, key, preset, remember, sessionKey]);

  const sendValue = useCallback(() => enabled ? localOptions : undefined, [enabled, localOptions]);
  return { data, getPresetData, select, reset, moveToSession, sendValue };
}
