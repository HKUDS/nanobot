import type { TFunction } from "i18next";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSessionModelOptions } from "@/hooks/useSessionModelOptions";
import { ModelFallbackNotice } from "@/components/thread/ModelFallbackNotice";
import { modelPresetOptionsFromSettings, toModelBadgeInfo } from "@/components/thread/model-preset";
import { isImageRequestFailure, resolveModelRequestFailureCopy } from "@/lib/model-request-failure";
import type { useNanobotStream } from "@/hooks/useNanobotStream";
import { fetchSettings } from "@/lib/api";
import type { ChatSummary, SettingsPayload } from "@/lib/types";
import { switchModelPreset } from "@/lib/switch-model-preset";
import { providerDisplayLabel } from "@/lib/provider-brand";
import { useClient } from "@/providers/ClientProvider";

interface ThreadModelOptions {
  session: ChatSummary | null;
  temporary: boolean;
  settingsSnapshot: SettingsPayload | null;
  settingsLoading: boolean;
  onInspectImagePreset?: (name: string) => void;
  onOpenModelSettings?: () => void;
}

export function useThreadModel({
  session, temporary, settingsSnapshot, settingsLoading, onInspectImagePreset, onOpenModelSettings,
}: ThreadModelOptions, { messagesReady, streamError, dismissStreamError }: Pick<
  ReturnType<typeof useNanobotStream>, "messagesReady" | "streamError" | "dismissStreamError"
>, t: TFunction) {
  const { client, modelName, getToken } = useClient();
  const chatId = session?.chatId ?? null;
  const [settings, setSettings] = useState<SettingsPayload | null>(settingsSnapshot);
  const [modelFallback, setModelFallback] = useState<{
    chatId: string;
    model: string;
    reauthProvider?: string;
    dismissed: boolean;
  } | null>(null);
  const sessionModelPreset = session?.modelPreset?.trim() || null;
  const [localModelPreset, setLocalModelPreset] = useState<string | null>(null);
  useEffect(() => {
    setLocalModelPreset(null);
  }, [session?.key, sessionModelPreset]);
  const configuredPresetNames = useMemo(
    () => new Set(settings?.model_presets.map((preset) => preset.name) ?? []),
    [settings],
  );
  const resolvePreset = useCallback((...candidates: (string | null | undefined)[]) => (
    candidates.find(name => name && (!settings || configuredPresetNames.has(name)))
    || settings?.agent.model_preset || "default"
  ), [configuredPresetNames, settings]);
  const activeModelPreset = resolvePreset(localModelPreset, sessionModelPreset);
  const inspectorFor = useCallback((preset: string) => onInspectImagePreset
    ? () => onInspectImagePreset(preset) : onOpenModelSettings, [onInspectImagePreset, onOpenModelSettings]);
  const composerModel = useCallback((preset: string, display = preset) => {
    const badge = toModelBadgeInfo(modelName, settings, display);
    return {
      modelLabel: badge.needsSetup ? t("thread.composer.configureModel") : badge.label,
      modelDetail: badge.model,
      modelPreset: preset,
      modelProvider: badge.provider,
      modelProviderLabel: badge.providerLabel,
      modelNeedsSetup: badge.needsSetup,
      onModelBadgeClick: badge.needsSetup ? onOpenModelSettings : undefined,
      imageInputBlocked: settings?.image_fallback_configured === false
        && settings.model_presets.find(item => item.name === preset)?.supports_images === false,
    };
  }, [modelName, onOpenModelSettings, settings, t]);
  const subagentModel = useCallback((name?: string | null) => {
    const preset = resolvePreset(name?.trim());
    return { ...composerModel(preset), onInspectImagePreset: inspectorFor(preset) };
  }, [composerModel, inspectorFor, resolvePreset]);
  const inspectImagePreset = useMemo(() => inspectorFor(activeModelPreset), [activeModelPreset, inspectorFor]);
  const beginPresetError = useToastAttempt(inspectImagePreset);
  const imageRequestError = streamError?.kind === "model_request_failed" && isImageRequestFailure(streamError.errorKind)
    ? streamError
    : null;
  useEffect(() => {
    if (!messagesReady || !imageRequestError) return;
    beginPresetError().show?.({
      message: resolveModelRequestFailureCopy(imageRequestError, t).title,
      tone: "error",
      dedupeKey: `image-request-failed:${imageRequestError.chatId}`,
      action: inspectImagePreset ? { label: t("settings.models.viewPreset"), run: inspectImagePreset } : undefined,
    });
    dismissStreamError();
  }, [dismissStreamError, imageRequestError, inspectImagePreset, messagesReady, beginPresetError, t]);
  useEffect(() => {
    setModelFallback(null);
    if (!chatId) return;
    return client.onChat(chatId, (event) => {
      if (event.event !== "turn_model_updated") return;
      if (event.fallback !== true) {
        setModelFallback(null);
        return;
      }
      const model = event.model_name.trim();
      if (!model) return;
      const reauthProvider = typeof event.reauth_provider === "string"
        ? event.reauth_provider.trim() || undefined : undefined;
      setModelFallback((current) => {
        if (current?.chatId === chatId && current.model === model) {
          return reauthProvider && reauthProvider !== current.reauthProvider
            ? { ...current, reauthProvider, dismissed: false } : current;
        }
        return { chatId, model, reauthProvider, dismissed: false };
      });
    });
  }, [activeModelPreset, chatId, client]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const { data: modelOptionsData, select: selectModelOptions, reset: resetModelOptions,
    sendValue: selectedModelOptions, moveToSession: moveModelOptionsToSession } = useSessionModelOptions({
    sessionKey: session?.key ?? null, preset: activeModelPreset, settings,
    open: modelMenuOpen, disabled: temporary, storedValue: session?.modelOptions,
  });
  const modelScope = useRef(0);
  const [requestedModel, setRequestedModel] = useState<{ scope: number; name: string } | null>(null);
  useLayoutEffect(() => () => { modelScope.current++; }, [client, chatId]);
  const handleModelPresetChange = useCallback((name: string) => {
    const select = (preset: string) => {
      resetModelOptions(preset);
      setLocalModelPreset(preset);
    };
    if (!chatId) return select(name);
    const request = { scope: modelScope.current, name };
    setRequestedModel(request);
    return switchModelPreset(client, chatId, name).then((preset) => {
      if (request.scope === modelScope.current) select(preset);
    }).finally(() => setRequestedModel(current => current === request ? null : current));
  }, [chatId, client, resetModelOptions]);
  const modelPresetOptions = useMemo(
    () => modelPresetOptionsFromSettings(settings),
    [settings],
  );
  const displayedModelPreset = requestedModel?.scope === modelScope.current ? requestedModel.name : activeModelPreset;
  const controls = useMemo(() => composerModel(activeModelPreset, displayedModelPreset),
    [activeModelPreset, composerModel, displayedModelPreset]);

  const refreshModelSettings = useCallback(async () => {
    try {
      setSettings(await fetchSettings(getToken()));
    } catch {
      if (!settingsSnapshot) setSettings(null);
    }
  }, [getToken, settingsSnapshot]);

  useEffect(() => {
    if (settingsSnapshot) {
      setSettings(settingsSnapshot);
      return;
    }
    if (!settingsLoading) void refreshModelSettings();
  }, [refreshModelSettings, settingsLoading, settingsSnapshot]);

  useEffect(() => {
    return client.onRuntimeModelUpdate(() => {
      void refreshModelSettings();
    });
  }, [client, refreshModelSettings]);

  const modelOptionsControl = useMemo(
    () => ({ data: modelOptionsData, onChange: selectModelOptions }),
    [modelOptionsData, selectModelOptions],
  );
  const fallbackNotice = modelFallback?.chatId === chatId && !modelFallback.dismissed ? (
    <ModelFallbackNotice
      model={modelFallback.model}
      reauthProvider={modelFallback.reauthProvider}
      reauthProviderLabel={modelFallback.reauthProvider
        ? providerDisplayLabel(settings?.providers ?? [], modelFallback.reauthProvider)
        : undefined}
      onOpenSettings={onOpenModelSettings}
      onDismiss={() => setModelFallback((current) => current && { ...current, dismissed: true })}
    />
  ) : null;

  return {
    settings, subagentModel, fallbackNotice, imageRequestError, imageInputBlocked: controls.imageInputBlocked, inspectImagePreset,
    delivery: { localModelPreset, selectedModelOptions, moveModelOptionsToSession },
    modelControls: {
      ...controls,
      onInspectImagePreset: inspectImagePreset,
      modelPresets: modelPresetOptions,
      modelOptionsControl,
      onModelMenuOpenChange: setModelMenuOpen,
      onModelPresetChange: handleModelPresetChange,
      onManageModels: onOpenModelSettings,
    },
  };
}
