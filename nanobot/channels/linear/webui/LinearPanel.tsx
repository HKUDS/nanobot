import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

import { channelTranslator } from "@/channel-plugins/i18n";
import type { ChannelPluginPanelProps } from "@/channel-plugins/types";
import { channelFieldInputId, defaultChannelFieldValues } from "@/components/settings/channels/CredentialForm";
import { channelSetup } from "@/components/settings/channels/ChannelIdentity";
import { configureChannel, disableNanobotFeature, fetchNanobotFeatures } from "@/lib/api";
import type { NanobotFeaturesPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

import { manageLinearWorkspace } from "./api";
import type { LinearInstallationSummary } from "./types";
import { LinearConnectFlow } from "./LinearConnectFlow";
import { LinearMemberAccess } from "./LinearMemberAccess";
import { linearWorkspaceStore } from "./workspace-store";
import { linearMemberAccessStore } from "./member-access-store";
import { LinearResetConnection } from "./LinearResetConnection";
import { LinearPanelView } from "./LinearPanelView";

const PUBLIC_BASE_URL_KEY = "channels.linear.publicBaseUrl";

export function LinearPanel({
  connectRequestId: externalConnectRequestId = 0,
  token,
  feature,
  actionKey,
  onFeaturesUpdate,
  onBeforeCloseChange,
  onConfigureMcp,
}: ChannelPluginPanelProps) {
  const { client } = useClient();
  const { t, i18n } = useTranslation();
  const tx = channelTranslator(t, "linear");
  const setup = channelSetup(feature, i18n.resolvedLanguage ?? i18n.language);
  const fields = setup.fields ?? [];
  const advancedFields = setup.manualFields ?? [];
  const editableFields = [...fields, ...advancedFields];
  const configuredFields = useMemo(
    () => new Set(feature.configured_fields ?? []),
    [feature.configured_fields],
  );
  const savedValuesKey = JSON.stringify([feature.config_values, feature.configured_fields]);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() =>
    defaultChannelFieldValues(editableFields, feature.config_values),
  );
  const [touchedFields, setTouchedFields] = useState<Set<string>>(() => new Set());
  const [visibleSecrets, setVisibleSecrets] = useState<Record<string, boolean>>({});
  const [clearedSecrets, setClearedSecrets] = useState<Set<string>>(() => new Set());
  const [editingSecrets, setEditingSecrets] = useState<Set<string>>(() => new Set());
  const [secretErrors, setSecretErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connectAttemptId, setConnectAttemptId] = useState(0);
  const [connectionGeneration, setConnectionGeneration] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [discardSecretPromptOpen, setDiscardSecretPromptOpen] = useState(false);
  const workspaceStore = linearWorkspaceStore(client, token, JSON.stringify([
    feature.config_values?.["channels.linear.clientId"],
    feature.config_values?.[PUBLIC_BASE_URL_KEY],
  ]));
  const {
    installations: cachedInstallations,
    logos,
    webhookUrl: inspectedWebhookUrl,
    redirectUri: inspectedRedirectUri,
    loading: loadingInstallations,
    error: inspectionError,
  } = useSyncExternalStore(workspaceStore.subscribe, workspaceStore.getSnapshot);
  const installations = cachedInstallations ?? [];
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [workspaceNotice, setWorkspaceNotice] = useState<string | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const savePromiseRef = useRef<Promise<boolean> | null>(null);
  const editableFieldsRef = useRef(editableFields);
  editableFieldsRef.current = editableFields;
  const fieldValuesRef = useRef(fieldValues);
  fieldValuesRef.current = fieldValues;
  const discardPromptResolverRef = useRef<((discard: boolean) => void) | null>(null);
  const externalConnectHandledRef = useRef(0);
  const suppressNextInspectRef = useRef(false);
  const onFeaturesUpdateRef = useRef(onFeaturesUpdate);
  onFeaturesUpdateRef.current = onFeaturesUpdate;
  const workspaceStoreRef = useRef(workspaceStore);
  workspaceStoreRef.current = workspaceStore;

  useEffect(() => {
    setFieldValues(defaultChannelFieldValues(editableFields, feature.config_values));
    setTouchedFields(new Set());
    setVisibleSecrets({});
    setClearedSecrets(new Set());
    setEditingSecrets(new Set());
    setSecretErrors({});
    setNotice(null);
    setSaved(false);
  }, [feature.name]);

  useEffect(() => {
    const nextSavedValues = defaultChannelFieldValues(editableFields, feature.config_values);
    setFieldValues((current) => ({
      ...nextSavedValues,
      ...Object.fromEntries(Object.entries(current).filter(([key]) => touchedFields.has(key))),
    }));
  }, [savedValuesKey]);

  const busy = saving || resetting || Boolean(actionKey);
  const savedValues = defaultChannelFieldValues(editableFields, feature.config_values);
  const ordinaryDirty = editableFields.some(
    (field) => !field.secret && (fieldValues[field.key] ?? "") !== (savedValues[field.key] ?? ""),
  );
  const hasUnsavedSecretDraft = editableFields.some(
    (field) => field.secret && Boolean(fieldValues[field.key]?.trim()),
  );
  const hasWhitespaceSecretDraft = editableFields.some(
    (field) => field.secret && Boolean(fieldValues[field.key]) && !fieldValues[field.key].trim(),
  );
  const dirty = clearedSecrets.size > 0 || ordinaryDirty || hasUnsavedSecretDraft || hasWhitespaceSecretDraft;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const hasUnsavedSecretDraftRef = useRef(hasUnsavedSecretDraft);
  hasUnsavedSecretDraftRef.current = hasUnsavedSecretDraft;

  const memberConfigScope = JSON.stringify([
    feature.config_values?.["channels.linear.clientId"],
    feature.config_values?.["channels.linear.allowFrom"],
  ]);
  const forgetWorkspaceMembers = (organizationId: string) => {
    linearMemberAccessStore(client, token, memberConfigScope, organizationId).invalidate();
  };
  const credentialsSaved = fields.filter((field) => !field.optional).every((field) =>
    configuredFields.has(field.key) || Boolean(feature.config_values?.[field.key]?.trim()),
  );
  const orderedRequiredFields = [
    ...fields.filter((field) => !field.optional && field.key === PUBLIC_BASE_URL_KEY),
    ...fields.filter((field) => !field.optional && field.key !== PUBLIC_BASE_URL_KEY),
  ];
  const missingRequiredLabels = orderedRequiredFields
    .filter((field) => {
      if (field.secret) {
        return !configuredFields.has(field.key) && !fieldValues[field.key]?.trim();
      }
      return !fieldValues[field.key]?.trim();
    })
    .map((field) => field.label);
  const canConnect = missingRequiredLabels.length === 0;

  useEffect(() => {
    if (
      externalConnectRequestId
      && externalConnectRequestId !== externalConnectHandledRef.current
      && credentialsSaved
      && !dirty
    ) {
      externalConnectHandledRef.current = externalConnectRequestId;
      setConnectAttemptId((id) => id + 1);
    }
  }, [externalConnectRequestId, credentialsSaved, dirty]);

  const loadInstallations = useCallback(async (force = false) => {
    if (!credentialsSaved || dirty) return;
    if (!force && suppressNextInspectRef.current) {
      suppressNextInspectRef.current = false;
      return;
    }
    setWorkspaceNotice(null);
    setWorkspaceError(null);
    await workspaceStore.load(force);
  }, [workspaceStore, credentialsSaved, dirty]);

  useEffect(() => {
    void loadInstallations();
    let wasOpen = client.status === "open";
    return client.onStatus((status) => {
      if (status === "open" && !wasOpen) void loadInstallations(true);
      wasOpen = status === "open";
    });
  }, [client, feature.runtime_status, loadInstallations]);

  const disconnectWorkspace = async (installation: LinearInstallationSummary, onRemoved: () => void) => {
    setDisconnectingId(installation.organization_id);
    setWorkspaceNotice(null);
    setWorkspaceError(null);
    try {
      const payload = await manageLinearWorkspace(client, {
        operation: "disconnect",
        organization_id: installation.organization_id,
      });
      const remaining = payload.installations;
      if (!remaining || remaining.some(item => item.organization_id === installation.organization_id)) {
        throw new Error(tx("custom.resetInspectFailed", "Could not verify connected workspaces. App settings were kept."));
      }
      forgetWorkspaceMembers(installation.organization_id);
      workspaceStore.replace(remaining);
      setWorkspaceNotice(payload.message ?? null);
      onRemoved();
      setConnectAttemptId(0);
      setConnectionGeneration(value => value + 1);
      if (remaining.length === 0) {
        onFeaturesUpdate(await disableNanobotFeature(client, "linear"));
      }
    } catch (err) {
      setWorkspaceError((err as Error).message);
    } finally {
      setDisconnectingId(null);
    }
  };

  const setFieldValue = (key: string, value: string) => {
    setFieldValues((current) => ({ ...current, [key]: value }));
    setTouchedFields((current) => {
      const next = new Set(current);
      if (value === "" && editableFields.some((field) => field.key === key && field.secret)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
    setClearedSecrets((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    setSecretErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    setNotice(null);
    setSaved(false);
  };

  const handleSecretEditingChange = useCallback((key: string, editing: boolean) => {
    setEditingSecrets((current) => {
      if (editing === current.has(key)) return current;
      const next = new Set(current);
      if (editing) next.add(key);
      else next.delete(key);
      return next;
    });
    setSecretErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    if (!editing) {
      setFieldValues((current) => (current[key] === "" ? current : { ...current, [key]: "" }));
      setTouchedFields((current) => {
        if (!current.has(key)) return current;
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
    setNotice(null);
  }, []);

  const discardSecretDrafts = useCallback(() => {
    const secretKeys = new Set(editableFieldsRef.current.filter((field) => field.secret).map((field) => field.key));
    setFieldValues((current) => Object.fromEntries(
      Object.entries(current).map(([key, value]) => [key, secretKeys.has(key) ? "" : value]),
    ));
    setTouchedFields((current) => new Set([...current].filter((key) => !secretKeys.has(key))));
    setEditingSecrets(new Set());
    setSecretErrors({});
  }, []);

  const discardChanges = useCallback(() => {
    if (saving || resetting || Boolean(actionKey) || connecting) return;
    setFieldValues(defaultChannelFieldValues(editableFields, feature.config_values));
    setTouchedFields(new Set());
    setClearedSecrets(new Set());
    setVisibleSecrets({});
    setEditingSecrets(new Set());
    setSecretErrors({});
    setNotice(null);
  }, [saving, resetting, actionKey, connecting, editableFields, feature.config_values]);

  const saveSettings = useCallback(async (options?: { includeSecrets?: boolean }): Promise<boolean> => {
    if (savePromiseRef.current) return savePromiseRef.current;
    if (resetting || actionKey || connecting) return false;
    const includeSecrets = options?.includeSecrets ?? true;

    if (includeSecrets) {
      const nextSecretErrors: Record<string, string> = {};
      for (const field of editableFields) {
        if (!field.secret) continue;
        const raw = fieldValues[field.key] ?? "";
        if (raw.length > 0 && !raw.trim()) {
          nextSecretErrors[field.key] = tx("custom.enterSecret", "Enter secret");
        }
      }
      if (Object.keys(nextSecretErrors).length > 0) {
        setSecretErrors(nextSecretErrors);
        const firstInvalidKey = Object.keys(nextSecretErrors)[0];
        document.getElementById(channelFieldInputId(firstInvalidKey))?.focus();
        return false;
      }
    }

    const patch: Record<string, string | null> = {};
    let includesSecret = false;
    const submittedSecretValues: string[] = [];
    for (const field of editableFields) {
      if (field.secret) {
        if (!includeSecrets) continue;
        if (clearedSecrets.has(field.key)) {
          patch[field.key] = null;
          includesSecret = true;
        } else {
          const raw = fieldValues[field.key] ?? "";
          if (raw.trim()) {
            patch[field.key] = raw;
            includesSecret = true;
            submittedSecretValues.push(raw);
          }
        }
      } else {
        const currentValue = fieldValues[field.key] ?? "";
        const savedValue = savedValues[field.key] ?? "";
        if (currentValue !== savedValue) {
          patch[field.key] = currentValue;
        }
      }
    }

    if (Object.keys(patch).length === 0) {
      if (includeSecrets) setEditingSecrets(new Set());
      return true;
    }

    const submittedValues = fieldValues;
    const submittedTouched = touchedFields;
    const submittedCleared = clearedSecrets;
    const save = (async () => {
      setSaving(true);
      setSaved(false);
      setNotice(null);
      setSecretErrors({});
      try {
        const payload = await configureChannel(client, feature.name, patch);
        if (payload.saved === false) {
          throw new Error(
            tx("custom.secretSaveFailed", "Could not confirm the save. Try again or cancel."),
          );
        }
        const nextFeatures = payload.nanobot_features
          ?? (includesSecret ? await fetchNanobotFeatures(token) : undefined);
        if (nextFeatures) onFeaturesUpdate(nextFeatures);
        setTouchedFields((current) => (current === submittedTouched ? new Set() : current));
        setClearedSecrets((current) => (current === submittedCleared ? new Set() : current));
        setVisibleSecrets({});
        setFieldValues((current) => (current !== submittedValues ? current : Object.fromEntries(
          editableFields.map((field) => [field.key, field.secret ? "" : current[field.key] ?? ""]),
        )));
        if (includeSecrets) {
          setEditingSecrets((current) => (fieldValuesRef.current === submittedValues ? new Set() : current));
        }
        setSaved(true);
        return true;
      } catch (err) {
        const rawMessage = err instanceof Error ? err.message : "";
        const leaksSecret = submittedSecretValues.some((secret) => secret && rawMessage.includes(secret));
        setNotice(
          !rawMessage || leaksSecret
            ? tx("custom.secretSaveFailed", "Could not confirm the save. Try again or cancel.")
            : rawMessage,
        );
        return false;
      } finally {
        setSaving(false);
      }
    })();
    savePromiseRef.current = save;
    const result = await save;
    if (savePromiseRef.current === save) savePromiseRef.current = null;
    return result;
  }, [resetting, actionKey, connecting, editableFields, fieldValues, savedValues, clearedSecrets,
    touchedFields, client, feature.name, token, onFeaturesUpdate, tx]);

  const saveSettingsRef = useRef(saveSettings);
  saveSettingsRef.current = saveSettings;

  const ensureSavedBeforeConnect = useCallback((): boolean | Promise<boolean> => {
    if (!dirtyRef.current) return true;
    suppressNextInspectRef.current = true;
    return saveSettingsRef.current({ includeSecrets: true }).then((ok) => {
      if (!ok) suppressNextInspectRef.current = false;
      return ok;
    });
  }, []);

  const handleRequestConnection = useCallback(() => {
    const ready = ensureSavedBeforeConnect();
    if (typeof ready === "boolean") {
      if (ready) setConnectAttemptId((id) => id + 1);
      return;
    }
    void ready.then((ok) => {
      if (ok) setConnectAttemptId((id) => id + 1);
    });
  }, [ensureSavedBeforeConnect]);

  const confirmSecretDraftDiscard = useCallback((): Promise<boolean> => {
    if (!hasUnsavedSecretDraftRef.current) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      discardPromptResolverRef.current = resolve;
      setDiscardSecretPromptOpen(true);
    });
  }, []);

  const resolveDiscardSecretPrompt = useCallback((discard: boolean) => {
    setDiscardSecretPromptOpen(false);
    const resolve = discardPromptResolverRef.current;
    discardPromptResolverRef.current = null;
    resolve?.(discard);
  }, []);

  useEffect(() => {
    onBeforeCloseChange?.(dirty || saving ? async () => {
      if (savePromiseRef.current) {
        const ok = await savePromiseRef.current;
        if (!ok) return false;
      }
      if (hasUnsavedSecretDraftRef.current) {
        const discard = await confirmSecretDraftDiscard();
        if (!discard) return false;
        discardSecretDrafts();
      }
      return saveSettingsRef.current({ includeSecrets: false });
    } : null);
    return () => onBeforeCloseChange?.(null);
  }, [dirty, saving, confirmSecretDraftDiscard, discardSecretDrafts, onBeforeCloseChange]);

  const handleConfigureMcp = onConfigureMcp
    ? async (name: string) => {
        if (savePromiseRef.current) {
          const ok = await savePromiseRef.current;
          if (!ok) return;
        }
        if (hasUnsavedSecretDraftRef.current) {
          const discard = await confirmSecretDraftDiscard();
          if (!discard) return;
          discardSecretDrafts();
        }
        if (await saveSettingsRef.current({ includeSecrets: false })) onConfigureMcp(name);
      }
    : undefined;

  const handleConnectFeaturesUpdate = useCallback((payload: NanobotFeaturesPayload) => {
    onFeaturesUpdateRef.current(payload);
    void workspaceStoreRef.current.load(true);
  }, []);

  const formProps = {
    values: fieldValues,
    configuredFields,
    visibleSecrets,
    clearedSecrets,
    onChange: setFieldValue,
    onToggleSecret: (key: string) => {
      setVisibleSecrets((current) => ({ ...current, [key]: !current[key] }));
    },
    disabled: busy || connecting,
    compact: true,
  };

  return <LinearPanelView feature={feature} fields={fields}
    advancedFields={advancedFields} formProps={formProps}
    state={{
      busy,
      dirty,
      saving,
      saved,
      connecting,
      credentialsSaved,
      canConnect,
      missingRequiredLabels,
      connectionGeneration,
      notice,
    }}
    workspaces={{
      installations: cachedInstallations,
      logos,
      webhookUrl: inspectedWebhookUrl,
      redirectUri: inspectedRedirectUri,
      loading: loadingInstallations,
      inspectionError,
      disconnectingId,
      notice: workspaceNotice,
      error: workspaceError,
    }}
    editingSecrets={editingSecrets}
    secretErrors={secretErrors}
    onSecretChange={setFieldValue}
    onSecretEditingChange={handleSecretEditingChange}
    onSave={() => saveSettings({ includeSecrets: true })}
    onDiscardChanges={discardChanges}
    discardSecretPromptOpen={discardSecretPromptOpen}
    onResolveDiscardSecretPrompt={resolveDiscardSecretPrompt}
    onRefreshWorkspaces={loadInstallations}
    onDisconnectWorkspace={disconnectWorkspace} onClearWorkspaceError={() => setWorkspaceError(null)}
    onRequestConnection={handleRequestConnection} onConfigureMcp={handleConfigureMcp}
    renderMemberAccess={(organizationId, disabled) => <LinearMemberAccess organizationId={organizationId}
      configScope={memberConfigScope} disabled={disabled} />}
    renderResetConnection={({ disabled, onComplete }) => <LinearResetConnection fields={editableFields}
      disabled={disabled} onBusyChange={setResetting} onWorkspacesChange={workspaceStore.replace}
      onWorkspaceRemoved={forgetWorkspaceMembers} onFeaturesUpdate={onFeaturesUpdate}
      onComplete={() => {
        setConnectAttemptId(0);
        setConnectionGeneration(value => value + 1);
        setEditingSecrets(new Set());
        setSecretErrors({});
        setTouchedFields(new Set());
        setClearedSecrets(new Set());
        setNotice(null);
        setSaved(false);
        setWorkspaceNotice(null);
        setWorkspaceError(null);
        onComplete();
      }} />}
    renderConnectFlow={(renderActions) => <LinearConnectFlow key={connectionGeneration} token={token} feature={feature}
      connectRequestId={connectAttemptId} connected={feature.runtime_status === "running" && installations.length > 0}
      idleLabel={tx("custom.connect", "Connect Linear")} onFeaturesUpdate={handleConnectFeaturesUpdate}
      onActiveChange={setConnecting} onBeforeStart={ensureSavedBeforeConnect} renderActions={renderActions} />} />;
}
