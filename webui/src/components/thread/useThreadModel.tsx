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
  const activeModelPreset = (
    (localModelPreset && (!settings || configuredPresetNames.has(localModelPreset))
      ? localModelPreset
      : null)
    || (sessionModelPreset && (!settings || configuredPresetNames.has(sessionModelPreset))
      ? sessionModelPreset
      : null)
    || settings?.agent.model_preset
    || "default"
  );
  const imageInputBlocked = settings?.image_fallback_configured === false
    && settings.model_presets.find((preset) => preset.name === activeModelPreset)?.supports_images === false;
  const inspectImagePreset = useMemo(() => onInspectImagePreset
    ? () => onInspectImagePreset(activeModelPreset)
    : onOpenModelSettings, [activeModelPreset, onInspectImagePreset, onOpenModelSettings]);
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
        // The next turn starts with its configured model, not the previous fallback.
        setModelFallback(null);
        return;
      }
      const model = event.model_name.trim();
      if (!model) return;
      const reauthProvider = typeof event.reauth_provider === "string"
        ? event.reauth_provider.trim() || undefined : undefined;
      // A tool loop may report the same fallback repeatedly. Closing the notice
      // lasts until the next turn/model change, without changing the actual preset.
      setModelFallback((current) => {
        if (current?.chatId === chatId && current.model === model) {
          // An explicit auth rejection is actionable even after dismissing a
          // generic fallback. A circuit-skipped call must not erase that reason.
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
  // A receipt for the previous chat must not change the newly opened chat's badge.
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
  // Only the label previews a request: options and payloads use the receipt.
  const displayedModelPreset = requestedModel?.scope === modelScope.current ? requestedModel.name : activeModelPreset;
  const modelBadge = useMemo(
    () => toModelBadgeInfo(modelName, settings, displayedModelPreset),
    [displayedModelPreset, modelName, settings],
  );
  const modelBadgeLabel = modelBadge.needsSetup
    ? t("thread.composer.configureModel")
    : modelBadge.label;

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
    settings, configuredPresetNames, fallbackNotice, imageRequestError, imageInputBlocked, inspectImagePreset,
    delivery: { localModelPreset, selectedModelOptions, moveModelOptionsToSession },
    modelControls: {
      modelLabel: modelBadgeLabel,
      modelDetail: modelBadge.model,
      modelPreset: activeModelPreset,
      modelPresets: modelPresetOptions,
      modelOptionsControl,
      onModelMenuOpenChange: setModelMenuOpen,
      onModelPresetChange: handleModelPresetChange,
      modelProvider: modelBadge.provider,
      modelProviderLabel: modelBadge.providerLabel,
      modelNeedsSetup: modelBadge.needsSetup,
      onModelBadgeClick: modelBadge.needsSetup ? onOpenModelSettings : undefined,
      onManageModels: onOpenModelSettings,
    },
  };
}
