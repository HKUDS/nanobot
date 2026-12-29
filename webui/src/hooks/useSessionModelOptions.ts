import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";

import { useProviderModelCatalog } from "@/hooks/useProviderModelCatalog";
import {
  codexUltrafastSupported,
  getProviderModelCatalog,
  isCatalogAvailable,
  reasoningEffortValues,
} from "@/lib/provider-model-catalog";
import type { SessionModelOptions, SettingsPayload } from "@/lib/types";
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

  const configuration = settings?.model_presets.find((entry) => entry.name === preset);
  const capability = configuration?.model_options;
  const providerName = configuration?.resolved_provider ?? configuration?.provider;
  const provider = settings?.providers.find((entry) => entry.name === providerName);
  const model = configuration?.model ?? "";
  const savedEfforts = capability?.reasoning_effort.values;
  const speed = capability?.codex_fast_mode;
  const allowsEffortOverride = savedEfforts?.length !== 0;
  const canLoadCatalog = enabled && !!capability && !!model && !!provider?.configured
    && (allowsEffortOverride || Boolean(speed)) && provider.model_catalog !== "unsupported";
  const { payload, loading, failed, retry } = useProviderModelCatalog({
    revision: provider ?? NO_PROVIDER, token, provider: provider?.name ?? "",
    enabled: canLoadCatalog && open,
  });
  const retryRef = useRef(retry);
  retryRef.current = retry;
  const onRetryEfforts = useCallback(() => { void retryRef.current(); }, []);
  const currentCapability = useMemo(
    () => speed && payload?.provider === "openai_codex"
      ? { ...capability, codex_fast_mode: { ...speed, ultrafast_supported: codexUltrafastSupported(payload, model, speed.ultrafast_supported) } }
      : capability,
    [capability, model, payload, speed],
  );
  const efforts = useMemo(
    () => allowsEffortOverride ? reasoningEffortValues(payload, model, savedEfforts) : [],
    [allowsEffortOverride, model, payload, savedEfforts],
  );
  const canLoadEfforts = canLoadCatalog && allowsEffortOverride;
  const effortsPending = canLoadEfforts && (loading || (!payload && !failed));
  const effortsFailed = canLoadEfforts && failed && !loading && !isCatalogAvailable(payload);

  const inspectedEntry = inspectedPreset && inspectedPreset !== preset
    ? settings?.model_presets.find((entry) => entry.name === inspectedPreset)
    : undefined;
  const inspectedCapability = inspectedEntry?.model_options;
  const inspectedProviderName = inspectedEntry?.resolved_provider ?? inspectedEntry?.provider;
  const inspectedProvider = settings?.providers.find((entry) => entry.name === inspectedProviderName);
  const inspectedModel = inspectedEntry?.model ?? "";
  const inspectedSavedEfforts = inspectedCapability?.reasoning_effort.values;
  const inspectedAllowsEffort = inspectedSavedEfforts?.length !== 0;
  const canLoadInspectedCatalog = enabled && open && !!inspectedCapability && !!inspectedModel
    && !!inspectedProvider?.configured && inspectedAllowsEffort && inspectedProvider.model_catalog !== "unsupported";
  const inspectedCatalog = useProviderModelCatalog({
    revision: inspectedProvider ?? NO_PROVIDER,
    token,
    provider: inspectedProvider?.name ?? "",
    enabled: canLoadInspectedCatalog,
  });
  const retryInspectedRef = useRef(inspectedCatalog.retry);
  retryInspectedRef.current = inspectedCatalog.retry;
  const onRetryInspectedEfforts = useCallback(() => { void retryInspectedRef.current(); }, []);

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
  const data = useMemo(
    () => enabled && currentCapability
      ? {
        value,
        capability: currentCapability,
        efforts,
        effortsPending,
        ...(effortsFailed ? { effortsFailed: true, onRetryEfforts } : {}),
      }
      : null,
    [currentCapability, efforts, effortsFailed, effortsPending, enabled, onRetryEfforts, value],
  );
  const getPresetData = useCallback((name: string) => {
    if (!enabled) return null;
    if (name === preset) return data;
    const entry = settings?.model_presets.find((item) => item.name === name);
    const entryCapability = entry?.model_options;
    if (!entry || !entryCapability) return null;
    const entrySavedEfforts = entryCapability.reasoning_effort.values;
    const entryAllowsEffort = entrySavedEfforts?.length !== 0;
    if (name === inspectedPreset) {
      const entryEfforts = entryAllowsEffort
        ? reasoningEffortValues(inspectedCatalog.payload, entry.model, entrySavedEfforts)
        : [];
      const pending = canLoadInspectedCatalog && (inspectedCatalog.loading || (!inspectedCatalog.payload && !inspectedCatalog.failed));
      const entryFailed = canLoadInspectedCatalog && inspectedCatalog.failed && !inspectedCatalog.loading
        && !isCatalogAvailable(inspectedCatalog.payload);
      return {
        value: INHERIT,
        capability: entryCapability,
        efforts: entryEfforts,
        effortsPending: pending,
        ...(entryFailed ? { effortsFailed: true, onRetryEfforts: onRetryInspectedEfforts } : {}),
      };
    }
    const entryProviderName = entry.resolved_provider ?? entry.provider;
    const entryProvider = settings?.providers.find((item) => item.name === entryProviderName);
    const cachedPayload = entryProvider
      ? getProviderModelCatalog(entryProvider, token, entryProvider.name).getSnapshot().payload
      : null;
    const entryEfforts = entryAllowsEffort
      ? reasoningEffortValues(cachedPayload, entry.model, entrySavedEfforts)
      : [];
    return {
      value: INHERIT,
      capability: entryCapability,
      efforts: entryEfforts,
      effortsPending: false,
    };
  }, [
    canLoadInspectedCatalog, data, enabled, inspectedCatalog.failed, inspectedCatalog.loading,
    inspectedCatalog.payload, inspectedPreset, onRetryInspectedEfforts, preset, settings, token,
  ]);
  return { data, getPresetData, select, reset, moveToSession, sendValue };
}
