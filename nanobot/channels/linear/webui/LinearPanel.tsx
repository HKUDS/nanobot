import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { channelTranslator } from "@/channel-plugins/i18n";
import type { ChannelPluginPanelProps } from "@/channel-plugins/types";
import { channelSetup } from "@/components/settings/channels/ChannelIdentity";
import { channelValuesForSubmit, defaultChannelFieldValues } from "@/components/settings/channels/CredentialForm";
import { useEditCompletion } from "@/components/settings/shared/useEditCompletion";
import { configureChannel, disableNanobotFeature, fetchNanobotFeatures } from "@/lib/api";
import type { NanobotFeaturesPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import { manageLinearWorkspace } from "./api";
import { LinearConnectFlow } from "./LinearConnectFlow";
import { LinearMemberAccess } from "./LinearMemberAccess";
import { LinearPanelView } from "./LinearPanelView";
import { LinearResetConnection } from "./LinearResetConnection";
import { linearMemberAccessStore } from "./member-access-store";
import type { LinearInstallationSummary } from "./types";
import { linearWorkspaceStore } from "./workspace-store";
const PUBLIC_BASE_URL_KEY = "channels.linear.publicBaseUrl";
export function LinearPanel({
  connectRequestId: externalConnectRequestId = 0, token, feature, actionKey, onFeaturesUpdate, onBeforeCloseChange, onConfigureMcp,
}: ChannelPluginPanelProps) {
  const { client } = useClient();
  const { t, i18n } = useTranslation();
  const tx = channelTranslator(t, "linear");
  const setup = channelSetup(feature, i18n.resolvedLanguage ?? i18n.language);
  const fields = setup.fields ?? [];
  const advancedFields = setup.manualFields ?? [];
  const editableFields = [...fields, ...advancedFields];
  const configuredFields = useMemo(() => new Set(feature.configured_fields ?? []), [feature.configured_fields]);
  const savedValuesKey = JSON.stringify([feature.config_values, feature.configured_fields]);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() => defaultChannelFieldValues(editableFields, feature.config_values));
  const [touchedFields, setTouchedFields] = useState<Set<string>>(() => new Set());
  const [visibleSecrets, setVisibleSecrets] = useState<Record<string, boolean>>({});
  const [clearedSecrets, setClearedSecrets] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connectAttemptId, setConnectAttemptId] = useState(0);
  const [connectionGeneration, setConnectionGeneration] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [dirtySecretKeys, setDirtySecretKeys] = useState<Set<string>>(() => new Set());
  const [discardSecretPromptOpen, setDiscardSecretPromptOpen] = useState(false);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [workspaceNotice, setWorkspaceNotice] = useState<string | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const workspaceStore = linearWorkspaceStore(client, token, JSON.stringify([
    feature.config_values?.["channels.linear.clientId"], feature.config_values?.[PUBLIC_BASE_URL_KEY],
  ]));
  const { installations: cachedInstallations, logos, webhookUrl, redirectUri, loading: loadingInstallations, error: inspectionError } =
    useSyncExternalStore(workspaceStore.subscribe, workspaceStore.getSnapshot);
  const installations = cachedInstallations ?? [];
  const savePromiseRef = useRef<Promise<boolean> | null>(null);
  const secretSavePromiseRef = useRef<Promise<void> | null>(null);
  const discardPromptResolverRef = useRef<((discard: boolean) => void) | null>(null);
  const externalConnectHandledRef = useRef(0);
  const latest = useRef({ dirtySecretKeys, onFeaturesUpdate, workspaceStore });
  latest.current = { dirtySecretKeys, onFeaturesUpdate, workspaceStore };
  useEffect(() => {
    setFieldValues(defaultChannelFieldValues(editableFields, feature.config_values));
    setTouchedFields(new Set());
    setVisibleSecrets({});
    setClearedSecrets(new Set());
  }, [feature.name]);
  useEffect(() => {
    const savedValues = defaultChannelFieldValues(editableFields, feature.config_values);
    setFieldValues(current => ({ ...savedValues, ...Object.fromEntries(Object.entries(current).filter(([k]) => touchedFields.has(k))) }));
  }, [savedValuesKey]);
  const locked = resetting || Boolean(actionKey) || connecting;
  const busy = saving || resetting || Boolean(actionKey);
  const savedValues = defaultChannelFieldValues(editableFields, feature.config_values);
  const dirty = clearedSecrets.size > 0 || editableFields.some(f => fieldValues[f.key] !== savedValues[f.key]);
  const memberConfigScope = JSON.stringify([feature.config_values?.["channels.linear.clientId"], feature.config_values?.["channels.linear.allowFrom"]]);
  const forgetWorkspaceMembers = (orgId: string) => linearMemberAccessStore(client, token, memberConfigScope, orgId).invalidate();
  const credentialsSaved = fields.filter(f => !f.optional).every(f => configuredFields.has(f.key) || Boolean(feature.config_values?.[f.key]?.trim()));
  useEffect(() => {
    if (externalConnectRequestId && externalConnectRequestId !== externalConnectHandledRef.current && credentialsSaved && !dirty) {
      externalConnectHandledRef.current = externalConnectRequestId;
      setConnectAttemptId(id => id + 1);
    }
  }, [externalConnectRequestId, credentialsSaved, dirty]);
  const loadInstallations = useCallback(async (force = false) => {
    if (!credentialsSaved || dirty) return;
    setWorkspaceNotice(null); setWorkspaceError(null);
    await workspaceStore.load(force);
  }, [workspaceStore, credentialsSaved, dirty]);
  useEffect(() => {
    void loadInstallations();
    let wasOpen = client.status === "open";
    return client.onStatus(status => { if (status === "open" && !wasOpen) void loadInstallations(true); wasOpen = status === "open"; });
  }, [client, feature.runtime_status, loadInstallations]);
  const disconnectWorkspace = async (installation: LinearInstallationSummary, onRemoved: () => void) => {
    setDisconnectingId(installation.organization_id); setWorkspaceNotice(null); setWorkspaceError(null);
    try {
      const payload = await manageLinearWorkspace(client, { operation: "disconnect", organization_id: installation.organization_id });
      const remaining = payload.installations;
      if (!remaining || remaining.some(i => i.organization_id === installation.organization_id)) {
        throw new Error(tx("custom.resetInspectFailed", "Could not verify connected workspaces. App settings were kept."));
      }
      forgetWorkspaceMembers(installation.organization_id);
      workspaceStore.replace(remaining);
      setWorkspaceNotice(payload.message ?? null);
      onRemoved();
      setConnectAttemptId(0);
      setConnectionGeneration(v => v + 1);
      if (remaining.length === 0) onFeaturesUpdate(await disableNanobotFeature(client, "linear"));
    } catch (err) { setWorkspaceError((err as Error).message); }
    finally { setDisconnectingId(null); }
  };
  const setFieldValue = (key: string, value: string) => {
    setFieldValues(c => ({ ...c, [key]: value }));
    setTouchedFields(c => new Set(c).add(key));
    setClearedSecrets(c => { if (!c.has(key)) return c; const next = new Set(c); next.delete(key); return next; });
    setNotice(null); setSaved(false);
  };
  const saveSettings = useCallback(async (): Promise<boolean> => {
    if (savePromiseRef.current) return savePromiseRef.current;
    if (locked) return false;
    const save = (async () => {
      setSaving(true); setSaved(false); setNotice(null);
      try {
        const payload = await configureChannel(client, feature.name, channelValuesForSubmit(editableFields, fieldValues, touchedFields, clearedSecrets));
        setTouchedFields(c => c === touchedFields ? new Set() : c);
        setClearedSecrets(c => c === clearedSecrets ? new Set() : c);
        setVisibleSecrets({});
        setFieldValues(c => c !== fieldValues ? c : Object.fromEntries(editableFields.map(f => [f.key, f.secret ? "" : c[f.key] ?? ""])));
        if (payload.nanobot_features) onFeaturesUpdate(payload.nanobot_features);
        setSaved(true);
        return true;
      } catch (err) { setNotice((err as Error).message); return false; }
      finally { setSaving(false); }
    })();
    savePromiseRef.current = save;
    const result = await save;
    if (savePromiseRef.current === save) savePromiseRef.current = null;
    return result;
  }, [locked, client, feature.name, editableFields, fieldValues, touchedFields, clearedSecrets, onFeaturesUpdate]);
  const edits = useEditCompletion({ fieldValues, clearedSecrets: [...clearedSecrets] }, dirty, saveSettings, true, feature.name);
  const handleSecretDraftChange = useCallback((key: string, hasDraft: boolean) => {
    setDirtySecretKeys(c => {
      if (hasDraft === c.has(key)) return c;
      const next = new Set(c);
      if (hasDraft) next.add(key); else next.delete(key);
      return next;
    });
  }, []);
  const confirmSecretDraftDiscard = useCallback(() => !latest.current.dirtySecretKeys.size
    ? Promise.resolve(true)
    : new Promise<boolean>(resolve => { discardPromptResolverRef.current = resolve; setDiscardSecretPromptOpen(true); }), []);
  const resolveDiscardSecretPrompt = useCallback((discard: boolean) => {
    setDiscardSecretPromptOpen(false);
    const resolve = discardPromptResolverRef.current;
    discardPromptResolverRef.current = null;
    resolve?.(discard);
  }, []);
  useEffect(() => {
    onBeforeCloseChange?.(dirty || saving || dirtySecretKeys.size > 0 ? async () => {
      if (secretSavePromiseRef.current) { try { await secretSavePromiseRef.current; } catch { return false; } }
      if (!(await confirmSecretDraftDiscard())) return false;
      return edits.commit();
    } : null);
    return () => onBeforeCloseChange?.(null);
  }, [dirty, saving, dirtySecretKeys.size, confirmSecretDraftDiscard, edits.commit, onBeforeCloseChange]);
  const handleConfigureMcp = onConfigureMcp ? async (name: string) => {
    if ((await confirmSecretDraftDiscard()) && await edits.commit()) onConfigureMcp(name);
  } : undefined;
  const handleConnectFeaturesUpdate = useCallback((payload: NanobotFeaturesPayload) => {
    latest.current.onFeaturesUpdate(payload);
    void latest.current.workspaceStore.load(true);
  }, []);
  // Unlike ordinary settings, secrets require an explicit save per field. Blur and reveal don't count.
  const saveSecret = async (key: string, value: string) => {
    if (locked || secretSavePromiseRef.current) throw new Error("Settings are busy");
    if (savePromiseRef.current) await savePromiseRef.current;
    const save = (async () => {
      setSaving(true); setSaved(false);
      try {
        const payload = await configureChannel(client, feature.name, { [key]: value });
        if (!payload.saved) throw new Error("Secret was not saved");
        onFeaturesUpdate(payload.nanobot_features ?? await fetchNanobotFeatures(token));
        setSaved(true);
      } finally { setSaving(false); }
    })();
    secretSavePromiseRef.current = save;
    try { await save; } finally { secretSavePromiseRef.current = null; }
  };
  return <div onChangeCapture={edits.onChangeCapture} onFocusCapture={edits.onFocusCapture} onBlurCapture={edits.onBlurCapture}>
    <LinearPanelView feature={feature} fields={fields} advancedFields={advancedFields}
      formProps={{
        values: fieldValues, configuredFields, visibleSecrets, clearedSecrets, onChange: setFieldValue,
        onToggleSecret: key => setVisibleSecrets(c => ({ ...c, [key]: !c[key] })), disabled: locked, compact: true,
      }}
      state={{ busy, dirty, saving, saved, connecting, credentialsSaved, connectionGeneration, notice }}
      workspaces={{ installations: cachedInstallations, logos, webhookUrl, redirectUri, loading: loadingInstallations, inspectionError, disconnectingId, notice: workspaceNotice, error: workspaceError }}
      onSave={edits.commit} onSaveSecret={saveSecret} onSecretDraftChange={handleSecretDraftChange}
      discardSecretPromptOpen={discardSecretPromptOpen} onResolveDiscardSecretPrompt={resolveDiscardSecretPrompt}
      onRefreshWorkspaces={loadInstallations} onDisconnectWorkspace={disconnectWorkspace}
      onClearWorkspaceError={() => setWorkspaceError(null)} onRequestConnection={() => setConnectAttemptId(id => id + 1)}
      onConfigureMcp={handleConfigureMcp}
      renderMemberAccess={(organizationId, disabled) => <LinearMemberAccess organizationId={organizationId} configScope={memberConfigScope} disabled={disabled} />}
      renderResetConnection={({ disabled, onComplete }) => <LinearResetConnection fields={editableFields} disabled={disabled}
        onBusyChange={setResetting} onWorkspacesChange={workspaceStore.replace} onWorkspaceRemoved={forgetWorkspaceMembers}
        onFeaturesUpdate={onFeaturesUpdate} onComplete={() => {
          setConnectAttemptId(0); setConnectionGeneration(v => v + 1); setWorkspaceNotice(null); setWorkspaceError(null); onComplete();
        }} />}
      renderConnectFlow={renderActions => <LinearConnectFlow key={connectionGeneration} token={token} feature={feature}
        connectRequestId={connectAttemptId} connected={feature.runtime_status === "running" && installations.length > 0}
        idleLabel={tx("custom.connect", "Connect Linear")} onFeaturesUpdate={handleConnectFeaturesUpdate}
        onActiveChange={setConnecting} renderActions={renderActions} />} />
  </div>;
}
