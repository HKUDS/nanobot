import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import {
  AlertCircle,
  Check,
  Clipboard,
  ExternalLink,
  Info,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Unplug,
} from "@/icons";
import { useTranslation } from "react-i18next";

import { channelTranslator } from "@/channel-plugins/i18n";
import type { ChannelPluginPanelProps } from "@/channel-plugins/types";
import { CredentialForm, channelFieldInputId } from "@/components/settings/channels/CredentialForm";
import { ChannelAdvancedButton } from "@/components/settings/channels/ChannelSetupParts";
import { CHANNEL_SETUP_PANEL_CLASS_NAME, ChannelLogo, ChannelRuntimeError, localizedChannelDisplayName } from "@/components/settings/channels/ChannelIdentity";
import type { ChannelConfigField } from "@/channel-plugins/catalog";
import { Button } from "@/components/ui/button";
import { DisclosureContent } from "@/components/ui/disclosure";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { LoadingRing } from "@/components/ui/loading-ring";
import { AnimatedPresencePanel, BlurMorph, MorphCopyIcon } from "@/components/ui/motion-primitives";
import { channelValidationStatusClass } from "@/components/settings/channels/ChannelValidationProgress";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { useToast } from "@/components/ui/toast";
import { copyTextToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

import { LinearAvatar } from "./LinearAvatar";
import { LinearSecretField } from "./LinearSecretField";
import type { LinearInstallationSummary } from "./types";
import { linearManifestUrl } from "./manifest";

const setupAction = {
  size: "sm", variant: "ghost",
  className: "h-auto min-h-9 min-w-0 gap-1.5 whitespace-normal rounded-full px-3 py-1.5 text-[12px] text-muted-foreground",
} as const;
const PUBLIC_BASE_URL_KEY = "channels.linear.publicBaseUrl";
const WEBHOOK_PATH_KEY = "channels.linear.webhookPath";
const CALLBACK_PATH_KEY = "channels.linear.oauthCallbackPath";

interface LinearPanelState {
  busy: boolean;
  dirty: boolean;
  saving: boolean;
  saved: boolean;
  connecting: boolean;
  credentialsSaved: boolean;
  canConnect: boolean;
  missingRequiredLabels: string[];
  connectionGeneration: number;
  notice: string | null;
}

interface LinearPanelWorkspaces {
  installations: LinearInstallationSummary[] | null;
  logos: Record<string, string | null>;
  webhookUrl?: string;
  redirectUri?: string;
  loading: boolean;
  inspectionError: string | null;
  disconnectingId: string | null;
  notice: string | null;
  error: string | null;
}

interface LinearPanelViewProps {
  feature: ChannelPluginPanelProps["feature"];
  fields: ChannelConfigField[];
  advancedFields: ChannelConfigField[];
  formProps: Omit<ComponentProps<typeof CredentialForm>, "fields">;
  state: LinearPanelState;
  workspaces: LinearPanelWorkspaces;
  editingSecrets: Set<string>;
  secretErrors: Record<string, string>;
  onSecretChange: (key: string, value: string) => void;
  onSecretEditingChange: (key: string, editing: boolean) => void;
  onSave: () => Promise<boolean>;
  onDiscardChanges: () => void;
  discardSecretPromptOpen?: boolean;
  onResolveDiscardSecretPrompt?: (discard: boolean) => void;
  onRefreshWorkspaces: (force?: boolean) => Promise<void>;
  onDisconnectWorkspace: (installation: LinearInstallationSummary, onRemoved: () => void) => Promise<void>;
  onClearWorkspaceError: () => void;
  onRequestConnection: () => void;
  onConfigureMcp?: ChannelPluginPanelProps["onConfigureMcp"];
  renderMemberAccess: (organizationId: string, disabled: boolean) => ReactNode;
  renderResetConnection: (props: { disabled: boolean; onComplete: () => void }) => ReactNode;
  renderConnectFlow: (renderActions: (connectButton: ReactNode) => ReactNode) => ReactNode;
}

function validHttpsBaseUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || !parsed.hostname) return null;
    return trimmed.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function normalizeCallbackPath(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() || fallback;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function LinearPanelView({ feature, fields, advancedFields, formProps, state, workspaces,
  editingSecrets, secretErrors, onSecretChange, onSecretEditingChange,
  onSave: saveSettings, onDiscardChanges, discardSecretPromptOpen = false,
  onResolveDiscardSecretPrompt, onRefreshWorkspaces: loadInstallations,
  onDisconnectWorkspace: disconnectWorkspace, onClearWorkspaceError, onRequestConnection, onConfigureMcp,
  renderMemberAccess, renderResetConnection, renderConnectFlow }: LinearPanelViewProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const tx = channelTranslator(t, "linear");
  const displayName = localizedChannelDisplayName(feature, t);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [advancedVisible, setAdvancedVisible] = useState(false);
  const [copiedUrlId, setCopiedUrlId] = useState<"webhook" | "redirect" | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (advancedOpen) setAdvancedVisible(true);
  }, [advancedOpen]);
  useEffect(() => () => {
    if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
  }, []);
  const [publicUrlPromptOpen, setPublicUrlPromptOpen] = useState(false);
  const [disconnectConfirmId, setDisconnectConfirmId] = useState<string | null>(null);
  const workspaceActionRef = useRef<HTMLButtonElement | null>(null);
  const skipMenuRestoreFocus = useRef(false);
  const advancedPanelId = useId();
  const connectHintId = useId();
  const {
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
  } = state;
  const { installations: cachedInstallations, logos, loading: loadingInstallations, inspectionError,
    disconnectingId, notice: workspaceNotice, error: workspaceError } = workspaces;
  const installations = cachedInstallations ?? [];
  const disconnectTarget = installations.find(item => item.organization_id === disconnectConfirmId);
  const configuredFields = formProps.configuredFields ?? new Set<string>();
  const fieldValues = formProps.values;
  const hasSavedSecrets = [...fields, ...advancedFields].some(field => field.secret && configuredFields.has(field.key));
  const workspaceActionsDisabled = busy || dirty || connecting || loadingInstallations || disconnectingId !== null;
  const savedBaseUrl = feature.config_values?.[PUBLIC_BASE_URL_KEY]?.replace(/\/$/, "");
  const liveBaseUrl = validHttpsBaseUrl(fieldValues[PUBLIC_BASE_URL_KEY]);
  const liveWebhookPath = normalizeCallbackPath(fieldValues[WEBHOOK_PATH_KEY], "/linear/webhook");
  const liveCallbackPath = normalizeCallbackPath(fieldValues[CALLBACK_PATH_KEY], "/linear/oauth/callback");
  const liveManifestUrl = liveBaseUrl
    ? linearManifestUrl(liveBaseUrl, liveWebhookPath, liveCallbackPath)
    : null;
  const webhookUrl = liveBaseUrl
    ? `${liveBaseUrl}${liveWebhookPath}`
    : workspaces.webhookUrl || "";
  const redirectUri = liveBaseUrl
    ? `${liveBaseUrl}${liveCallbackPath}`
    : workspaces.redirectUri || "";
  const copyCallbackUrl = (id: "webhook" | "redirect", url: string, label: string) => {
    void copyTextToClipboard(url).then((ok) => {
      if (ok) {
        setCopiedUrlId(id);
        if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopiedUrlId(null), 1600);
      } else {
        toast?.({
          tone: "error",
          message: t("settings.channels.helperCopyFailed", {
            name: label,
            defaultValue: "Could not copy {{name}}.",
          }),
        });
      }
    });
  };
  return (
    <aside className={CHANNEL_SETUP_PANEL_CLASS_NAME}>
      <form noValidate className="flex min-w-0 flex-col gap-3" onSubmit={(event) => event.preventDefault()}>
        <div className="flex flex-wrap items-center gap-2 pe-20">
          <div className="flex items-center gap-3">
            <ChannelLogo feature={feature} />
            <h3 className="text-ui-heading">{displayName}</h3>
          </div>
          <span role="status" aria-live="polite" aria-atomic="true"
            className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
            <BlurMorph
              contentKey={saving ? "saving" : saved ? "saved" : "idle"}
              className="justify-start gap-1.5"
            >
              {saving ? (
                <>
                  <LoadingRing className="h-3 w-3" />
                  {t("settings.actions.saving", { defaultValue: "Saving" })}
                </>
              ) : saved ? (
                <>
                  <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" aria-hidden />
                  {t("settings.channels.savedSettings", { defaultValue: "Settings saved." })}
                </>
              ) : null}
            </BlurMorph>
          </span>
          {feature.runtime_status === "running" ? (
            <BlurMorph contentKey="running" className="ms-auto shrink-0">
              <span role="status" className={cn(
                "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-medium leading-none",
                channelValidationStatusClass("connected"),
              )}>
                <Check className="h-3.5 w-3.5" aria-hidden />
                <span>{tx("custom.channelRunning", "Channel running")}</span>
              </span>
            </BlurMorph>
          ) : null}
          <ChannelAdvancedButton open={advancedOpen} panelId={advancedPanelId} onClick={() => {
            setAdvancedOpen(current => !current);
          }} />
        </div>
        <ChannelRuntimeError message={feature.runtime_error} />
        <CredentialForm {...formProps} fields={fields.filter((field) => field.key === PUBLIC_BASE_URL_KEY)} />
        {webhookUrl || redirectUri ? (
          <div className="space-y-2 rounded-control border border-border/50 bg-muted/35 px-3 py-2.5 text-[11.5px]">
            {webhookUrl ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-foreground/85">{tx("custom.webhookUrl", "Webhook URL")}</div>
                  <code className="block break-all select-text font-mono text-[11px] text-muted-foreground">
                    {webhookUrl}
                  </code>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 shrink-0 rounded-full px-2.5 text-[11.5px]"
                  aria-label={tx("custom.copyWebhookUrl", "Copy webhook URL")}
                  onClick={() => copyCallbackUrl("webhook", webhookUrl, tx("custom.webhookUrl", "Webhook URL"))}
                >
                  <MorphCopyIcon copied={copiedUrlId === "webhook"} icon={Clipboard} className="mr-1 h-3.5 w-3.5" />
                  {tx("custom.copyUrl", "Copy")}
                </Button>
              </div>
            ) : null}
            {redirectUri ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-foreground/85">{tx("custom.redirectUri", "OAuth callback URL")}</div>
                  <code className="block break-all select-text font-mono text-[11px] text-muted-foreground">
                    {redirectUri}
                  </code>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 shrink-0 rounded-full px-2.5 text-[11.5px]"
                  aria-label={tx("custom.copyRedirectUri", "Copy OAuth callback URL")}
                  onClick={() => copyCallbackUrl("redirect", redirectUri, tx("custom.redirectUri", "OAuth callback URL"))}
                >
                  <MorphCopyIcon copied={copiedUrlId === "redirect"} icon={Clipboard} className="mr-1 h-3.5 w-3.5" />
                  {tx("custom.copyUrl", "Copy")}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
        <div>
          <div className="grid gap-y-3">
            {fields.filter(field => field.key !== PUBLIC_BASE_URL_KEY).map(field => field.secret ? (
              <LinearSecretField
                key={`${field.key}:${connectionGeneration}`}
                field={field}
                configured={configuredFields.has(field.key)}
                disabled={Boolean(formProps.disabled)}
                value={fieldValues[field.key] ?? ""}
                editing={editingSecrets.has(field.key)}
                error={secretErrors[field.key]}
                saving={saving}
                onChange={onSecretChange}
                onEditingChange={onSecretEditingChange}
              />
            ) : <CredentialForm key={field.key} {...formProps} fields={[field]} />)}
          </div>
          <DisclosureContent
            id={advancedPanelId}
            open={advancedOpen}
            onExitComplete={() => setAdvancedVisible(false)}
          >
            <div hidden={!advancedOpen && !advancedVisible} className="pt-4">
              <CredentialForm {...formProps} fields={advancedFields} />
              {installations.some(installation => installation.scopes?.length) ? (
                <div className="mt-3 space-y-2 rounded-control bg-muted/45 p-3 text-[12px] text-muted-foreground">
                  <p className="font-medium">{tx("custom.workspacesTitle", "Authorized workspaces")}</p>
                  {installations.filter(installation => installation.scopes?.length).map(installation => (
                    <p key={installation.organization_id} className="break-words">
                      {installation.organization_name || installation.organization_id}: {installation.scopes?.join(", ")}
                    </p>
                  ))}
                </div>
              ) : null}
              {renderResetConnection({
                disabled: busy || dirty || connecting || loadingInstallations || disconnectingId !== null
                  || !(hasSavedSecrets || feature.config_values?.["channels.linear.clientId"] || savedBaseUrl),
                onComplete: () => setAdvancedOpen(false),
              })}
            </div>
          </DisclosureContent>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {dirty ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy || connecting}
              onClick={onDiscardChanges}
              className="h-9 rounded-full px-3 text-[12px] text-muted-foreground"
            >
              {tx("custom.discardChanges", "Discard changes")}
            </Button>
          ) : null}
          <Button
            type="button"
            onClick={() => void saveSettings()}
            variant={dirty ? "default" : "secondary"}
            size="sm"
            disabled={busy || connecting || !dirty}
            className="h-9 min-w-28 rounded-full px-4 text-[12px] font-semibold"
          >
            <BlurMorph contentKey={saving ? "saving" : "save"} className="gap-1.5">
              {saving ? (
                <>
                  <LoadingRing className="h-3.5 w-3.5" />
                  {t("settings.actions.saving", { defaultValue: "Saving" })}
                </>
              ) : (
                tx("custom.saveSettings", "Save configuration")
              )}
            </BlurMorph>
          </Button>
        </div>
        <AnimatedPresencePanel open={Boolean(notice)}>
          {notice ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-control bg-muted/55 px-3 py-2.5 text-[12px] leading-5">
              <p role="alert">{notice}</p>
              {!fields.some(field => field.secret && fieldValues[field.key]) ? (
                <Button type="button" variant="secondary" size="sm" disabled={busy || connecting}
                  onClick={() => void saveSettings()} className="min-h-10 rounded-full text-[12px]">
                  {tx("custom.retrySave", "Retry")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </AnimatedPresencePanel>
      </form>
      {credentialsSaved || installations.length > 0 ? (
        <section className="mt-5 space-y-3" aria-labelledby="linear-workspaces-heading">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 id="linear-workspaces-heading" className="text-[13px] font-semibold text-foreground">
              {tx("custom.workspacesTitle", "Authorized workspaces")}
            </h4>
            <Button type="button" variant="ghost" size="sm"
              disabled={busy || dirty || connecting || loadingInstallations || disconnectingId !== null}
              className="h-8 gap-2 rounded-full text-[12px] text-muted-foreground"
              onClick={() => void loadInstallations(true)}>
              <RefreshCw
                className={cn(
                  "h-3.5 w-3.5 transition-transform",
                  loadingInstallations && "motion-safe:animate-spin",
                )}
                aria-hidden
              />
              {tx("custom.refreshWorkspaces", "Refresh workspaces")}
            </Button>
          </div>
          {dirty && !busy && !connecting ? (
            <p className="text-xs leading-5 text-muted-foreground">
              {tx("custom.saveBeforeManagingWorkspaces", "Save or discard changes to manage workspaces.")}
            </p>
          ) : null}
          <div role="status" aria-live="polite" className="sr-only">
            {loadingInstallations ? tx("custom.loadingWorkspaces", "Loading workspaces") : ""}
          </div>
          {loadingInstallations && !cachedInstallations ? (
            <p className="px-3 py-2.5 text-[12px] text-muted-foreground">
              {tx("custom.loadingWorkspaces", "Loading workspaces")}
            </p>
          ) : null}
          {!loadingInstallations && !workspaceError && !inspectionError && cachedInstallations?.length === 0 ? (
            <p className="rounded-control bg-muted/45 px-3 py-2.5 text-[12px] leading-5 text-muted-foreground">
              {tx("custom.noWorkspaces", "No workspaces are authorized. Connect a workspace to receive Linear agent requests.")}
            </p>
          ) : null}
          <div className="space-y-2">
            {installations.map((installation) => {
              const name = installation.organization_name || installation.organization_id;
              const needsAuthorization = installation.authorization_status === "missing_scopes"
                || installation.authorization_status === "refresh_required";
              const authorizationWarning = needsAuthorization ? (
                <span className="inline-flex items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
                  <AlertCircle className="h-3 w-3 shrink-0" aria-hidden />
                  {installation.authorization_status === "missing_scopes"
                    ? tx("custom.missingScopes", "Reconnect to grant: {{scopes}}", {
                      scopes: installation.missing_scopes?.join(", ") || tx("custom.requiredScopes", "required scopes"),
                    })
                    : installation.authorization_status === "refresh_required"
                      ? tx("custom.refreshRequired", "Authorization refresh required")
                      : tx("custom.authorized", "Authorized")}
                </span>
              ) : null;
              return (
                <article key={installation.organization_id} aria-label={name}
                  className="overflow-hidden rounded-panel border border-border/70 bg-background">
                  <header className="flex flex-wrap items-center justify-between gap-3 p-4">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <LinearAvatar name={name} url={logos[installation.organization_id]} workspace />
                      <div className="min-w-0">
                        <h5 className="truncate text-[14px] font-semibold text-foreground" title={name}>{name}</h5>
                        {authorizationWarning ? <div className="mt-1">{authorizationWarning}</div> : null}
                      </div>
                    </div>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button type="button" variant="ghost" size="icon"
                          disabled={workspaceActionsDisabled}
                          onPointerDown={event => { workspaceActionRef.current = event.currentTarget; }}
                          onFocus={event => { workspaceActionRef.current = event.currentTarget; }}
                          aria-label={tx("custom.workspaceActions", "Manage {{name}}", { name })}
                          title={tx("custom.workspaceActions", "Manage {{name}}", { name })}
                          className="h-8 w-8 shrink-0 rounded-full text-muted-foreground">
                          <MoreHorizontal className="h-4 w-4" aria-hidden />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" onCloseAutoFocus={event => {
                        if (skipMenuRestoreFocus.current) event.preventDefault();
                        skipMenuRestoreFocus.current = false;
                      }}>
                        <DropdownMenuItem disabled={workspaceActionsDisabled || !credentialsSaved}
                          onSelect={() => {
                            skipMenuRestoreFocus.current = true;
                            onRequestConnection();
                          }}>
                          <RefreshCw className="h-4 w-4" aria-hidden />
                          {tx("custom.reauthorize", "Reauthorize")}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem tone="destructive" disabled={workspaceActionsDisabled}
                          onSelect={() => {
                            skipMenuRestoreFocus.current = true;
                            onClearWorkspaceError();
                            setDisconnectConfirmId(installation.organization_id);
                          }}>
                          <Unplug className="h-4 w-4" aria-hidden />
                          {tx("custom.disconnect", "Remove workspace")}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </header>
                  {renderMemberAccess(installation.organization_id,
                    busy || dirty || connecting || disconnectingId !== null)}
                </article>
              );
            })}
          </div>
          {installations.length > 0 ? (
            <div className="flex items-center gap-1">
              <Button type="button" variant="ghost" size="sm"
                disabled={workspaceActionsDisabled || !credentialsSaved}
                className="h-9 gap-2 rounded-full text-[12px] text-muted-foreground"
                onClick={() => onRequestConnection()}>
                <Plus className="h-3.5 w-3.5" aria-hidden />
                {tx("custom.addWorkspace", "Connect workspace")}
              </Button>
              <SettingsHint description={tx("custom.addWorkspaceHelp", "Uses the current Linear app. To connect another workspace, the app must allow installation in other workspaces; private apps only work in their own workspace. Authorizing an existing workspace updates its connection without creating a duplicate.")}>
                <span className="flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground">
                  <Info className="h-3.5 w-3.5" aria-hidden />
                  <span className="sr-only">{tx("custom.addWorkspaceDetails", "About connecting workspaces")}</span>
                </span>
              </SettingsHint>
            </div>
          ) : null}
          {(workspaceError && !disconnectTarget) || inspectionError ? (
            <p role="alert" className="text-[12px] leading-5 text-destructive">{workspaceError || inspectionError}</p>
          ) : null}
          {workspaceNotice ? (
            <p role="status" className="text-[12px] leading-5 text-muted-foreground">
              {workspaceNotice}
            </p>
          ) : null}
        </section>
      ) : null}
      {renderConnectFlow((connectButton) => {
        const showConnectAction = installations.length === 0 || feature.runtime_status !== "running" || connecting;
        const connectDisabled = busy || !canConnect || loadingInstallations || disconnectingId !== null;
        const showMissingHint = showConnectAction && !busy && !connecting && !loadingInstallations
          && disconnectingId === null && !canConnect;
        return (
          <div className="space-y-1.5">
            <div className="grid items-center gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
              <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
                <Button type="button" {...setupAction}
                  disabled={busy || connecting || !onConfigureMcp}
                  onClick={() => {
                    void onConfigureMcp?.("linear");
                  }}>
                  {tx("custom.configureTools", "Configure Linear MCP")}
                </Button>
                {liveManifestUrl ? (
                  <Button asChild {...setupAction}>
                    <a href={liveManifestUrl} target="_blank" rel="noreferrer">
                      {tx("custom.createApp", "Create Linear app")}
                      <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    </a>
                  </Button>
                ) : (
                  <Button type="button" {...setupAction} onClick={() => setPublicUrlPromptOpen(true)}>
                    {tx("custom.createApp", "Create Linear app")}
                  </Button>
                )}
              </div>
              {showConnectAction ? (
                <fieldset
                  disabled={connectDisabled}
                  aria-describedby={showMissingHint ? connectHintId : undefined}
                  className="grid min-w-0 [&>button]:rounded-full [&>button]:text-[12px] [&>button]:font-semibold"
                >
                  <legend className="sr-only">{tx("custom.authorizeTitle", "Authorize in Linear")}</legend>
                  {connectButton}
                </fieldset>
              ) : null}
            </div>
            {showMissingHint ? (
              <p id={connectHintId} className="text-xs leading-5 text-muted-foreground sm:text-end">
                {missingRequiredLabels.length > 0
                  ? tx("custom.connectRequiresFields", "Complete required fields to connect: {{fields}}", {
                    fields: missingRequiredLabels.join(", "),
                  })
                  : tx("custom.saveSecretsBeforeConnecting", "Save your secrets before connecting")}
              </p>
            ) : null}
          </div>
        );
      })}
      <AlertDialog open={Boolean(disconnectTarget)} onOpenChange={open => {
        if (!open && !disconnectingId) {
          setDisconnectConfirmId(null);
          onClearWorkspaceError();
        }
      }}>
        <AlertDialogContent onEscapeKeyDown={event => {
          if (disconnectingId) event.preventDefault();
        }} onCloseAutoFocus={event => {
          event.preventDefault();
          if (workspaceActionRef.current?.isConnected) workspaceActionRef.current.focus();
          else document.getElementById(channelFieldInputId(PUBLIC_BASE_URL_KEY))?.focus();
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {tx("custom.disconnectTitle", "Remove {{name}}?", {
                name: disconnectTarget?.organization_name || disconnectTarget?.organization_id || "",
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {tx("custom.disconnectDescription", "Revoke this workspace's authorization and clear its member access settings in nanobot. Linear issues, comments, and nanobot conversation history will be kept. Other workspaces are not affected. You can authorize this workspace again later.")}
              {installations.length === 1 ? <> {tx("custom.disconnectLast", "This is the last connected workspace, so the Linear channel will also be turned off.")}</> : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {workspaceError ? <p role="alert" className="text-[12px] leading-5 text-destructive">{workspaceError}</p> : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={disconnectingId !== null}>
              {t("settings.actions.cancel", { defaultValue: "Cancel" })}
            </AlertDialogCancel>
            <Button type="button" variant="destructive"
              disabled={workspaceActionsDisabled || !disconnectTarget}
              onClick={() => { if (disconnectTarget) void disconnectWorkspace(disconnectTarget, () => setDisconnectConfirmId(null)); }}>
              {disconnectingId ? <LoadingRing className="mr-2 h-4 w-4" /> : null}
              {disconnectingId
                ? tx("custom.disconnecting", "Removing…")
                : tx("custom.confirmDisconnect", "Remove workspace")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={publicUrlPromptOpen} onOpenChange={setPublicUrlPromptOpen}>
        <AlertDialogContent onCloseAutoFocus={(event) => {
          event.preventDefault();
          document.getElementById(channelFieldInputId(PUBLIC_BASE_URL_KEY))?.focus();
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {tx("setup.fields.publicBaseUrl.label", "Public HTTPS URL")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {tx("custom.savePublicUrl", "Enter a public HTTPS URL to create a Linear app.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("common.close", { defaultValue: "Close" })}
            </AlertDialogCancel>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={discardSecretPromptOpen}
        onOpenChange={(open) => {
          if (!open) onResolveDiscardSecretPrompt?.(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {tx("custom.unsavedSecretTitle", "Unsaved secret draft")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {tx(
                "custom.unsavedSecretDescription",
                "You entered a secret that has not been saved yet. Stay to save it, or discard the draft.",
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => onResolveDiscardSecretPrompt?.(false)}>
              {tx("custom.keepEditing", "Keep editing")}
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              onClick={() => onResolveDiscardSecretPrompt?.(true)}
            >
              {tx("custom.discardDraft", "Discard draft")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
}
