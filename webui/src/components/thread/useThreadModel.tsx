import type { TFunction } from "i18next";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSessionModelOptions } from "@/hooks/useSessionModelOptions";
import { ModelFallbackNotice } from "@/components/thread/ModelFallbackNotice";
import { modelPresetOptionsFromSettings, toModelBadgeInfo } from "@/components/thread/model-preset";
import { isImageRequestFailure, resolveModelRequestFailureCopy } from "@/lib/model-request-failure";
import type { useNanobotStream } from "@/hooks/useNanobotStream";
import { fetchSettings } from "@/lib/api";
import type { ChatSummary, SessionModelOptions, SettingsPayload } from "@/lib/types";
import { switchModelPreset } from "@/lib/switch-model-preset";
import { providerDisplayLabel } from "@/lib/provider-brand";
import { useClient } from "@/providers/ClientProvider";

export interface ThreadModelOptions {
  session: ChatSummary | null;
  temporary?: boolean;
  settingsSnapshot?: SettingsPayload | null;
  settingsLoading?: boolean;
  onInspectImagePreset?: (name: string) => void;
  onOpenModelSettings?: () => void;
}

export function useThreadModel({
  session, temporary = false, settingsSnapshot = null, settingsLoading = false, onInspectImagePreset, onOpenModelSettings,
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
  useEffect(() => setLocalModelPreset(null), [session?.key, sessionModelPreset]);
  const presets = useMemo(() => new Map(settings?.model_presets.map(preset => [preset.name, preset])), [settings]);
  const resolvePreset = useCallback((...candidates: (string | null | undefined)[]) => (
    candidates.find(name => name && (!settings || presets.has(name))) || settings?.agent.model_preset || "default"
  ), [presets, settings]);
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
      imageInputBlocked: settings?.image_fallback_configured === false && presets.get(preset)?.supports_images === false,
    };
  }, [modelName, onOpenModelSettings, presets, settings, t]);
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
      if (event.fallback !== true) return setModelFallback(null);
      const model = event.model_name.trim();
      if (!model) return;
      const reauthProvider = typeof event.reauth_provider === "string" ? event.reauth_provider.trim() || undefined : undefined;
      setModelFallback(current => current?.chatId === chatId && current.model === model
        && (!reauthProvider || current.reauthProvider === reauthProvider)
        ? current : { chatId, model, reauthProvider, dismissed: false });
    });
  }, [activeModelPreset, chatId, client]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [inspectedModelPreset, setInspectedModelPreset] = useState<string | null>(null);
  const handleModelMenuOpenChange = useCallback((open: boolean) => {
    setModelMenuOpen(open);
    if (!open) setInspectedModelPreset(null);
  }, []);
  const { data, getPresetData, select: onChange, reset, sendValue, moveToSession } = useSessionModelOptions({
    sessionKey: session?.key ?? null, preset: activeModelPreset, inspectedPreset: inspectedModelPreset, settings,
    open: modelMenuOpen, disabled: temporary, storedValue: session?.modelOptions,
  });
  const modelScope = useRef(0);
  const [requestedModel, setRequestedModel] = useState<{ scope: number; name: string } | null>(null);
  useLayoutEffect(() => () => { modelScope.current++; }, [client, chatId]);
  const handleModelPresetChange = useCallback((name: string, nextOptions?: SessionModelOptions) => {
    const select = (preset: string) => {
      reset(preset, nextOptions);
      setLocalModelPreset(preset);
    };
    if (!chatId) return select(name);
    const request = { scope: modelScope.current, name };
    setRequestedModel(request);
    return switchModelPreset(client, chatId, name).then((preset) => {
      if (request.scope === modelScope.current) select(preset);
    }).finally(() => setRequestedModel(current => current === request ? null : current));
  }, [chatId, client, reset]);
  const modelPresets = useMemo(() => modelPresetOptionsFromSettings(settings), [settings]);
  const modelOptionsControl = useMemo(
    () => ({ data, onChange, getPresetData, onInspectPresetChange: setInspectedModelPreset }),
    [data, getPresetData, onChange],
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
    if (settingsSnapshot) setSettings(settingsSnapshot);
    else if (!settingsLoading) void refreshModelSettings();
  }, [refreshModelSettings, settingsLoading, settingsSnapshot]);

  useEffect(() => client.onRuntimeModelUpdate(refreshModelSettings), [client, refreshModelSettings]);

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
    delivery: { localModelPreset, selectedModelOptions: sendValue, moveModelOptionsToSession: moveToSession },
    modelControls: {
      ...controls, modelPresets, modelOptionsControl,
      onInspectImagePreset: inspectImagePreset,
      onModelMenuOpenChange: handleModelMenuOpenChange,
      onModelPresetChange: handleModelPresetChange,
      onManageModels: onOpenModelSettings,
    },
  };
}
