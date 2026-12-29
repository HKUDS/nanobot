import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { ChevronLeft } from "@/icons";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogLayoutContext, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useAutomationDeletion } from "@/components/AutomationDeletion";
import { PersistentToast, ToastViewport, useToast } from "@/components/ui/toast";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Scrollbar } from "@/components/ui/scrollbar";
import { useSettledSearch } from "@/components/ui/search";
import { imageInputPresetFromFocus, isAppsSection, providerFromFocus, sectionGroup, type AppsSectionKey, type SettingsExitGuard,
  type SettingsFocusTarget, type SettingsSectionKey } from "./contracts";
import { SettingsFeature } from "./shared/SettingsFeature";
import { SharedProxySetupDialog } from "./shared/SharedProxySetupDialog";
import { SettingsSectionSkeleton } from "./shared/SettingsSectionSkeleton";
import { SkillsCatalogPage, useSkillsCatalogSearch } from "./SkillsCatalogSettings";
import { CatalogSearch, CatalogSectionTransitionContext } from "./shared/CatalogToolbar";
import { ImageGenerationSettings } from "./capabilities/ImageGenerationSettings";
import { AdvancedSettings } from "./capabilities/SecuritySettings";
import { TranscriptionSettings } from "./capabilities/TranscriptionSettings";
import { WebSettings } from "./capabilities/WebSettings";
import { ModelPresetDeleteDialog, ModelsSettings } from "./models/ModelsSettings";
import { ProviderOAuthLoginDialog, ProvidersSettings, type ProviderSettingsEntry } from "./models/ProviderSettings";
import { AboutSettings, AppearanceSettings, OverviewSettings } from "./overview/OverviewSettings";
import { TokenUsageOverview } from "./TokenUsageOverview";
import { TokenUsagePage } from "./TokenUsagePage";
import { NotificationSettings } from "./notifications/NotificationSettings";
import { standaloneSectionTitle } from "./SettingsSidebar";
import { GatewaySettingsSidebar } from "./GatewaySettingsSidebar";
import { buildSettingsSearchItems, type SettingsSearchDestination } from "./settings-search-index";
import { clearSettingsSearchHighlight, revealSettingsSearchTarget } from "./settings-search-reveal";
import { NanobotFeatureInstallDialog, SettingsGroup, SettingsRow, SettingsSectionTitle, RestartRequiredNotice } from "./shared/SettingsControls";
import { AppsCatalogPage } from "./system/AppsSettings";
import { AutomationEditDialog, AutomationsSettings } from "./system/AutomationsSettings";
import { ChannelsSettings } from "./system/ChannelsSettings";
import type { RuntimeConfigPage } from "./system/runtime-config-fields";
import { RuntimeConfigSettings } from "./system/RuntimeConfigSettings";
import { ProfileImport } from "./system/ProfileImport";
import { RuntimeSettings } from "./system/RuntimeSettings";
import type { SettingsController } from "./useSettingsController";
import i18n from "@/i18n";
import { isManagedDesktopWindow } from "@/lib/runtime";
import { useClient } from "@/providers/ClientProvider";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import type { ThemePreference } from "@/hooks/useTheme";
import type { SessionAutomationJob, SkillSummary } from "@/lib/types";
import { cn } from "@/lib/utils";

interface SettingsPageProps extends Pick<ComponentProps<typeof AutomationsSettings>, "titleOverrides" | "sessions"> {
  registerExitGuard?: (guard: SettingsExitGuard | null) => void;
  focusTarget?: SettingsFocusTarget;
  controller: SettingsController;
  themePreference: ThemePreference;
  showSidebar?: boolean;
  mainNavigationExpanded?: boolean;
  onChangeTheme: (value: ThemePreference) => void;
  onBackToChat: () => void;
  skills?: SkillSummary[];
  skillsLoading?: boolean;
  skillsError?: boolean;
  onStartAutomationChat?: ComponentProps<typeof AutomationsSettings>["onStartChat"];
  onLogout?: () => void;
  isRestarting?: boolean;
  hostChromeInset?: boolean;
  hideHostSwitcher?: boolean;
  hideBackButton?: boolean;
}

type PendingNavigation = {
  leave: () => void;
  failed?: SettingsSectionKey;
  scope?: SettingsSectionKey;
};

function useSettingsNavigation({ controller, registerExitGuard, onBackToChat }: SettingsPageProps) {
  const { activeSection, selectSection, edits, runtimeConfigState } = controller;
  const [pending, setPending] = useState<PendingNavigation | null>(null);
  const [saving, setSaving] = useState(false);
  const latest = useRef(controller);
  latest.current = controller;
  const navigate = useCallback((leave: () => void, scope?: SettingsSectionKey, promptRestart = false) => {
    latest.current.edits.complete(failed => {
      if (failed || (promptRestart && latest.current.runtimeConfigState.hasManualDrafts(scope))) {
        setPending({ leave, failed, scope });
      } else leave();
    }, scope);
  }, []);
  const requestExit = useCallback<SettingsExitGuard>((leave, { promptRestart = true } = {}) => {
    navigate(leave, undefined, promptRestart);
  }, [navigate]);
  useEffect(() => {
    registerExitGuard?.(requestExit);
    return () => registerExitGuard?.(null);
  }, [registerExitGuard, requestExit]);

  const select = useCallback((section: SettingsSectionKey, onSelected?: () => void) => {
    if (section === activeSection) return onSelected?.();
    const surface = (key: SettingsSectionKey) => isAppsSection(key) ? "apps" : key === "automations" ? "automations" : "settings";
    const scope = surface(section) === surface(activeSection) ? sectionGroup(activeSection) : undefined;
    navigate(() => {
      selectSection(section);
      onSelected?.();
    }, scope, true);
  }, [activeSection, navigate, selectSection]);

  function cancel() {
    setPending(null);
    if (!pending?.failed) return;
    if (pending.failed !== sectionGroup(activeSection)) selectSection(pending.failed);
    window.requestAnimationFrame(() => {
      const invalid = document.querySelector<HTMLElement>('[aria-invalid="true"]');
      invalid?.focus?.({ preventScroll: false });
      invalid?.scrollIntoView?.({ block: "center" });
    });
  }

  function discard() {
    if (pending?.failed) edits.discard(pending.scope);
    runtimeConfigState.discardManual(pending?.scope);
    setPending(null);
    pending?.leave();
  }

  async function save() {
    setSaving(true);
    const { ok, failedSection } = await runtimeConfigState.saveManual(pending?.scope);
    setSaving(false);
    setPending(null);
    if (ok) pending?.leave();
    else if (failedSection && failedSection !== activeSection) selectSection(failedSection);
  }

  return {
    select, requestExit, backToChat: registerExitGuard ? onBackToChat : () => requestExit(onBackToChat),
    pending, saving, cancel, discard, save,
    onOpenChange: (open: boolean) => { if (!open && !saving) setPending(null); },
  };
}

function useSettingsSearch({ settings, runtimeConfigState, t }: SettingsController,
  select: ReturnType<typeof useSettingsNavigation>["select"], showSidebar: boolean,
  sandboxSupported: boolean, profileImportSupported: boolean) {
  const scrollportRef = useRef<HTMLDivElement | null>(null);
  const [englishReady, setEnglishReady] = useState(0);
  const [reveal, setReveal] = useState<(SettingsSearchDestination & { nonce: number }) | null>(null);
  const nonce = useRef(0);
  const locale = i18n.resolvedLanguage ?? i18n.language ?? "en";
  const hasEnglish = i18n.hasResourceBundle("en", "common");
  const runtimeValue = runtimeConfigState.value;
  const searchItems = useMemo(() => showSidebar ? buildSettingsSearchItems({
    t, settings, runtimeValue, sandboxSupported, profileImportSupported,
    englishT: locale !== "en" && hasEnglish ? i18n.getFixedT("en", "common") : null,
  }) : undefined, [locale, runtimeValue, hasEnglish, sandboxSupported, profileImportSupported, englishReady, settings, showSidebar, t]);
  const onSelectSearchDestination = useCallback((destination: SettingsSearchDestination) => {
    select(destination.section, () => setReveal({ ...destination, nonce: ++nonce.current }));
  }, [select]);
  useEffect(() => clearSettingsSearchHighlight, []);
  useEffect(() => {
    if (!reveal) return;
    if (!reveal.targetId) {
      scrollportRef.current?.scrollTo?.({ top: 0 });
      setReveal(null);
      return;
    }
    let attempts = 0;
    const maxAttempts = reveal.featureDialog || reveal.openAdvanced ? 12 : 6;
    const tryReveal = () => {
      const last = ++attempts >= maxAttempts;
      if (revealSettingsSearchTarget(reveal.targetId, reveal.fallbackTargetId, last) || last) setReveal(null);
      else frame = window.requestAnimationFrame(tryReveal);
    };
    let frame = window.requestAnimationFrame(tryReveal);
    return () => window.cancelAnimationFrame(frame);
  }, [reveal]);
  return {
    scrollportRef, reveal,
    sidebar: { searchItems, onSelectSearchDestination, onSearchEnglishLoaded: () => setEnglishReady(count => count + 1) },
  };
}

function useCatalogSearch({ activeSection, systemState, t }: SettingsController) {
  const searchRef = useRef<HTMLInputElement>(null);
  const [channelsQuery, setChannelsQuery] = useState("");
  const skills = useSkillsCatalogSearch();
  const installed = skills.view === "installed";
  const channelSearch = useSettledSearch(channelsQuery);
  const appsSearch = useSettledSearch(systemState.appsQuery);
  const installedSearch = useSettledSearch(installed ? skills.search.value : "");
  const clear = (reset: () => void) => () => {
    reset();
    searchRef.current?.focus();
  };
  const input = (search: typeof appsSearch, value: string, change: (query: string) => void, placeholder: string) => ({
    ...search.inputProps, value, placeholder,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => change(event.target.value),
    onClear: clear(() => change("")),
  });
  function renderSearch() {
    switch (activeSection) {
      case "skills":
        return <CatalogSearch inputRef={searchRef} {...skills.search} {...installed && installedSearch.inputProps} onClear={clear(skills.clear)} />;
      case "channels":
        return <CatalogSearch inputRef={searchRef} type="search" {...input(channelSearch, channelsQuery, setChannelsQuery, t("settings.channels.search"))} />;
      case "apps":
        return <CatalogSearch inputRef={searchRef} {...input(appsSearch, systemState.appsQuery, systemState.setAppsQuery, t("settings.apps.searchPlaceholder"))} />;
      default:
        return null;
    }
  }
  return {
    renderSearch,
    apps: { query: appsSearch.query, searchPending: appsSearch.pending, searchRef },
    channels: { query: channelSearch.query, searchPending: channelSearch.pending },
    skills: {
      searchPending: installed && installedSearch.pending,
      searchState: installed ? { ...skills, search: { ...skills.search, value: installedSearch.query } } : skills,
    },
  };
}

export function SettingsPage(props: SettingsPageProps) {
  const {
    controller, focusTarget, showSidebar = true, mainNavigationExpanded = false, hostChromeInset = false,
    hideHostSwitcher = false, hideBackButton = false, onLogout, skills = [], skillsLoading = false, skillsError = false,
  } = props;
  const {
    modelState, modelActions, systemState, systemActions, activeSection, clearError, error, featureCatalog,
    preferences, remoteBrowserAccess, restartViaSettingsSurface, retryLoadSettings, settings, t, token,
    runtimeConfigState: runtime, image, voice, web, featureErrors,
  } = controller;
  const { providerOAuthFlow, patchModel } = modelState;
  const { update, updateApps, automationPendingEdit, nanobotFeatureConfirm } = systemState;
  const { client, webuiCapabilities } = useClient();
  const sandboxSupported = webuiCapabilities.includes("webui.sandbox-settings.v1");
  const profileImportSupported = isManagedDesktopWindow() && webuiCapabilities.includes("webui.profile-import.v1");
  const navigation = useSettingsNavigation(props);
  const { select, requestExit, backToChat, pending, saving } = navigation;
  const { scrollportRef, reveal, sidebar } = useSettingsSearch(controller, select, showSidebar, sandboxSupported, profileImportSupported);
  const catalog = useCatalogSearch(controller);
  const deletion = useAutomationDeletion();
  const [dialogLayoutAnchor, setDialogLayoutAnchor] = useState<HTMLDivElement | null>(null);
  const [mcpSetupName, setMcpSetupName] = useState<string | null>(null);
  const [automationDetailReturn, setAutomationDetailReturn] = useState<SessionAutomationJob | null>(null);
  const [proxySetupOpen, setProxySetupOpen] = useState(false);
  const configureProxy = settings?.runtime_config && !String(settings.runtime_config["network.proxy"] ?? "").trim()
    ? () => setProxySetupOpen(true) : undefined;
  const presetDeletedCallback = useRef<(() => void) | null>(null);
  const standaloneHeadingRef = useRef<HTMLHeadingElement>(null);
  const [providerPanel, setProviderPanel] = useState<ProviderSettingsEntry | null>(null);
  const [providerRequest, setProviderRequest] = useState<{ provider?: string; nonce: number } | null>(null);
  const providerRequestNonce = useRef(0);
  const focusProvider = providerFromFocus(focusTarget);
  const handledFocusProvider = useRef<string | undefined>(undefined);
  const providerSetupOrigin = useRef<{
    trigger: HTMLButtonElement | null;
    onAdded?: (provider: string) => void;
  } | null>(null);
  useEffect(() => {
    if (!focusProvider) {
      handledFocusProvider.current = undefined;
      return;
    }
    if (sectionGroup(activeSection) !== "models" || focusProvider === handledFocusProvider.current) return;
    handledFocusProvider.current = focusProvider;
    setProviderRequest({ provider: focusProvider, nonce: ++providerRequestNonce.current });
  }, [activeSection, focusProvider]);
  useEffect(() => {
    if (sectionGroup(activeSection) !== "models") {
      setProviderPanel(null);
      setProviderRequest(null);
    }
  }, [activeSection]);
  const nativeHost = (settings?.surface ?? settings?.runtime_surface) === "native";
  const isRestarting = props.isRestarting || controller.hostEngineApplying;
  const restart = { onRestart: restartViaSettingsSurface, isRestarting };
  const inlineRestart = { onRestart: showSidebar ? undefined : restartViaSettingsSurface, isRestarting };
  const restartReasons = settings?.restart_required_reasons ?? [];
  const sectionPending = (section: string) => !showSidebar && Boolean(settings?.restart_required_sections.includes(section));
  const restartReasonKey = settings?.requires_restart ? restartReasons.join("|") : null;
  const [dismissedRestartKey, setDismissedRestartKey] = useState<string | null>(null);
  useEffect(() => { if (!settings?.requires_restart) setDismissedRestartKey(null); }, [settings?.requires_restart]);
  const mobile = useMediaQuery("(max-width: 1023px)");
  const channelNotice = activeSection === "channels" && featureCatalog.some(feature =>
    feature.type === "channel" && feature.settings_visible !== false &&
    (restartReasons.includes(`feature:${feature.name}`) || restartReasons.includes(`channel:${feature.name}`)));
  const showRestartToast = showSidebar && !mobile && !pending && !channelNotice &&
    settings?.requires_restart && dismissedRestartKey !== restartReasonKey;

  const appsSection = isAppsSection(activeSection);
  const breadcrumbPage = !showSidebar && (appsSection || activeSection === "automations");
  const localSection = activeSection === "appearance" || activeSection === "notifications";
  const sectionReady = localSection || settings !== null || appsSection || activeSection === "automations";
  const pageError = localSection && !settings ? null : error;
  const showToast = useToast();
  useEffect(() => {
    if (!pageError || !showToast) return;
    const toast = showToast({
      tone: "error", message: pageError, dedupeKey: "settings-page-error",
      secondaryAction: { label: t("common.dismiss"), run: clearError },
    });
    return () => toast.dismiss();
  }, [clearError, pageError, showToast, t]);
  const sectionKey = appsSection ? "apps" : activeSection;
  const initialSection = useRef(sectionKey);
  const [transition, setTransition] = useState({ section: activeSection, switched: false });
  if (transition.section !== activeSection) {
    setTransition({ section: activeSection, switched: appsSection && isAppsSection(transition.section) });
  }

  function renderSection() {
    switch (activeSection) {
      case "appearance":
        return <AppearanceSettings {...preferences} themePreference={props.themePreference} onChangeTheme={props.onChangeTheme} />;
      case "notifications":
        return <NotificationSettings {...preferences} />;
      case "channels":
        return (
          <ChannelsSettings
            {...catalog.channels}
            {...restart}
            onBeforeCloseChange={controller.registerChannelCompletion}
            onConfigureMcp={name => {
              setMcpSetupName(name);
              systemState.setAppsQuery(name);
              select("apps");
            }}
            token={token}
            nanobotFeatures={systemState.nanobotFeatures}
            loading={systemState.nanobotFeaturesLoading}
            actionKey={systemState.nanobotFeatureAction}
            chatAppsDocsUrl={settings?.docs?.chat_apps_url}
            error={systemState.nanobotFeaturesError}
            restartReasons={restartReasons}
            onAction={systemActions.handleNanobotFeatureAction}
            onFeaturesUpdate={systemActions.applyFeatureAction}
            onDismissStatus={() => update({ nanobotFeaturesError: null })}
          />
        );
      case "apps":
        return (
          <AppsCatalogPage
            {...systemState.apps}
            {...catalog.apps}
            {...restart}
            onConfigureProxy={configureProxy}
            mcpFilterSignal={reveal?.section === "apps" && reveal.targetId === "apps:mcp" ? reveal.nonce : undefined}
            setupName={mcpSetupName}
            onSetupOpened={() => setMcpSetupName(null)}
            cliApps={systemState.cliApps}
            mcpPresets={systemState.mcpPresets}
            cliAppsLoading={systemState.cliAppsLoading}
            mcpPresetsLoading={systemState.mcpPresetsLoading}
            cliActionKey={systemState.cli.key}
            mcpActionKey={systemState.mcp.key}
            mcpFieldValues={systemState.mcpFieldValues}
            customMcpForm={systemState.customMcpForm}
            mcpConfigImport={systemState.mcpConfigImport}
            requiresRestartPending={!showSidebar && restartReasons.includes("mcp")}
            onQueryChange={systemState.setAppsQuery}
            onCliAction={systemActions.handleCliAppAction}
            onMcpAction={systemActions.handleMcpPresetAction}
            onMcpOAuthConnect={systemActions.handleMcpOAuthConnect}
            onMcpOAuthCancel={systemActions.handleMcpOAuthCancel}
            onMcpOAuthOpen={systemActions.handleMcpOAuthOpen}
            onMcpOAuthCallbackUrlChange={mcpOAuthCallbackUrl => updateApps({ mcpOAuthCallbackUrl, mcpOAuthCallbackError: null })}
            onMcpOAuthComplete={systemActions.handleMcpOAuthComplete}
            onDismissStatus={() => updateApps({ cliMessage: null, cliError: null, mcpMessage: null, mcpError: null })}
            onBackToChat={props.onBackToChat}
            onMcpFieldChange={(name, field, value) => systemState.setMcpFieldValues(prev => ({
              ...prev, [name]: { ...prev[name], [field]: value },
            }))}
            onCustomMcpFormChange={systemState.setCustomMcpForm}
            onMcpConfigImportChange={systemState.setMcpConfigImport}
            onSaveCustomMcp={systemActions.handleSaveCustomMcp}
            onImportMcpConfig={systemActions.handleImportMcpConfig}
            onMcpToolsChange={systemActions.handleMcpToolsChange}
          />
        );
      case "automations":
        return (
          <div className="settings-stack">
            <AutomationsSettings
              token={token}
              payload={systemState.automations}
              titleOverrides={props.titleOverrides}
              sessions={props.sessions}
              settingsSnapshot={settings}
              onStartChat={props.onStartAutomationChat}
              loading={systemState.automationsLoading}
              filter={systemState.automationsFilter}
              actionKey={systemState.automationAction}
              error={systemState.automationsError}
              onFilterChange={systemState.setAutomationsFilter}
              onAction={systemActions.handleAutomationAction}
              onRequestEdit={job => {
                setAutomationDetailReturn(null);
                update({ automationDialogError: null, automationPendingEdit: job });
              }}
              onRequestDelete={job => deletion.stage(job, () => systemActions.handleAutomationAction("delete", job))}
              onChangeChat={systemActions.handleAutomationChat}
              onManageModels={() => select("models")}
              hideHeading={!showSidebar}
              headingRef={!showSidebar ? standaloneHeadingRef : undefined}
              returnToDetailJob={automationDetailReturn}
              onReturnToDetailHandled={() => setAutomationDetailReturn(null)}
            />
          </div>
        );
      case "skills":
        return <SkillsCatalogPage {...catalog.skills} skills={skills} loading={skillsLoading} error={skillsError} />;
    }
    if (!settings) return null;
    const usage = { initialUsage: settings.usage, timeZone: settings.agent.timezone };
    const runtimeConfiguration = (page: RuntimeConfigPage) => (
      <RuntimeConfigSettings
        {...inlineRestart}
        page={page}
        settings={settings}
        state={runtime}
        client={client}
        focusTarget={page === "advanced" ? focusTarget : undefined}
        advancedOpenSignal={page === "advanced" && reveal?.section === "advanced" && reveal.openAdvanced ? reveal.nonce : undefined}
        sandboxSupported={sandboxSupported}
        remoteBrowserAccess={remoteBrowserAccess}
      >
        {page === "advanced" && <AdvancedSettings
          {...controller.safety}
          {...restart}
          isNativeHostSurface={nativeHost}
          requiresRestartPending={!showSidebar && restartReasons.includes("tools.webui_allow_local_service_access")}
        />}
      </RuntimeConfigSettings>
    );
    switch (sectionGroup(activeSection)) {
      case "overview":
        return (
          <OverviewSettings
            settings={settings}
            onSelectSection={select}
            usageCard={<TokenUsageOverview {...usage} onOpenUsagePage={() => select("usage")} />}
          />
        );
      case "usage":
        return <TokenUsagePage {...usage} />;
      case "about":
        return <AboutSettings settings={settings} />;
      case "models":
        return (
          <div className="settings-stack">
            <ModelsSettings
              modelState={modelState}
              modelActions={modelActions}
              editCompletion={controller.modelEdits}
              token={token}
              imageInputPreset={imageInputPresetFromFocus(focusTarget)}
              requestedProvider={providerRequest}
              onProviderRequestHandled={() => setProviderRequest(null)}
              error={error}
              settings={settings}
              dirty={controller.modelDirty}
              onAddProvider={(trigger, onAdded) => {
                providerSetupOrigin.current = { trigger, onAdded };
                setProviderPanel({ kind: "add" });
              }}
              onConfigureProvider={(provider, trigger) => {
                providerSetupOrigin.current = { trigger };
                modelActions.resetProviderDraft(provider);
                setProviderPanel({ kind: "edit", provider });
              }}
              onManageProviders={trigger => {
                providerSetupOrigin.current = { trigger };
                setProviderPanel({ kind: "manage" });
              }}
              onDeleteConfiguration={(preset, onDeleted) => {
                presetDeletedCallback.current = onDeleted;
                patchModel({ modelPresetPendingDelete: preset, modelPresetDeleteError: null });
              }}
            />
            {providerPanel && <ProvidersSettings
              key={providerPanel.kind === "edit" ? `edit:${providerPanel.provider}` : providerPanel.kind}
              {...modelActions.providerEditor}
              onConfigureProxy={configureProxy}
              entry={providerPanel}
              onClose={() => setProviderPanel(null)}
              onProviderAdded={providerSetupOrigin.current?.onAdded
                ? provider => providerSetupOrigin.current?.onAdded?.(provider)
                : undefined}
              onCloseAutoFocus={event => {
                if (!providerSetupOrigin.current) return;
                event.preventDefault();
                providerSetupOrigin.current.trigger?.focus({ preventScroll: true });
                providerSetupOrigin.current = null;
              }}
              settings={settings}
              nanobotFeatures={systemState.nanobotFeatures}
              featureAction={systemState.nanobotFeatureAction}
              capabilityError={systemState.nanobotFeaturesError}
              remoteBrowserAccess={remoteBrowserAccess}
            />}
          </div>
        );
      case "capabilities": {
        const showPending = activeSection === "capabilities"
          ? ["image", "browser", "voice"].some(sectionPending) : sectionPending(activeSection);
        const feature = (id: keyof typeof featureErrors, editor: typeof image | typeof voice | typeof web) => ({
          openSignal: reveal?.featureDialog === id ? reveal.nonce : undefined,
          initialOpen: activeSection === id,
          error: featureErrors[id],
          onClose: () => { void editor.editCompletion.commit(); },
        });
        const embedded = (id: keyof typeof featureErrors) => ({
          ...restart, settings, embedded: true,
          advancedOpenSignal: reveal?.featureDialog === id && reveal.openAdvanced ? reveal.nonce : undefined,
          requiresRestartPending: sectionPending(id),
        });
        const openProviders = (provider?: string) => select("models", () => {
          setProviderRequest({ provider, nonce: ++providerRequestNonce.current });
        });
        const webEnabled = settings.runtime_config ? runtime.value("tools.web.enable") : settings.web.enable;
        return (
          <section className="settings-stack">
            <div className="settings-section-heading">
              <SettingsSectionTitle>{t("settings.nav.capabilities")}</SettingsSectionTitle>
              {showPending && <RestartRequiredNotice {...restart} message={t("settings.status.savedRestartApply")} />}
            </div>
            <SettingsFeature
              {...feature("image", image)}
              targetId="capabilities:image"
              title={t("settings.rows.imageGeneration")}
              enabled={image.form.enabled}
              disabled={isRestarting || image.saving}
              onChange={enabled => image.onChangeForm(prev => ({ ...prev, enabled }))}
            >
              <div className="settings-stack">
                <ImageGenerationSettings
                  {...image}
                  {...embedded("image")}
                  token={token}
                  onOpenProviders={openProviders}
                  onSaveRequestSettings={controller.onSaveImageRequest}
                >
                  {image.form.enabled ? runtimeConfiguration("image") : null}
                </ImageGenerationSettings>
              </div>
            </SettingsFeature>
            <SettingsFeature
              {...feature("voice", voice)}
              targetId="capabilities:voice"
              title={t("settings.rows.transcription")}
              enabled={voice.form.enabled}
              disabled={isRestarting || voice.saving}
              onChange={enabled => voice.onChangeForm(prev => ({ ...prev, enabled }))}
            >
              <TranscriptionSettings {...voice} {...embedded("voice")} onOpenProviders={openProviders} />
            </SettingsFeature>
            <SettingsFeature
              {...feature("browser", web)}
              targetId="runtime-tools.web.enable"
              title={t("settings.runtimeConfig.groups.web.title")}
              enabled={webEnabled === true}
              disabled={isRestarting || runtime.saving === "web" || !settings.runtime_config}
              onChange={enabled => runtime.toggle("tools.web.enable", enabled)}
            >
              <div className="settings-stack">
                <WebSettings
                  {...web}
                  {...embedded("browser")}
                  enabled={webEnabled !== false}
                  olostepFeature={featureCatalog.find(feature => feature.name === "olostep")}
                  olostepInstalling={systemState.nanobotFeatureAction === "enable:olostep"}
                  capabilityError={systemState.nanobotFeaturesError}
                >
                  {settings.runtime_config ? runtimeConfiguration("network") : null}
                </WebSettings>
              </div>
            </SettingsFeature>
            <SettingsFeature
              targetId="runtime-agents.defaults.dream.enabled"
              title={t("settings.runtimeConfig.fields.agents_defaults_dream_enabled.label")}
              enabled={runtime.value("agents.defaults.dream.enabled") === true}
              disabled={isRestarting || runtime.saving === "memory" || !settings.runtime_config}
              error={runtime.errors.memory}
              onChange={enabled => runtime.toggle("agents.defaults.dream.enabled", enabled)}
            />
            {!settings.runtime_config && <p className="settings-list-inset text-[13px] text-muted-foreground">{t("settings.runtimeConfig.unavailable")}</p>}
          </section>
        );
      }
      case "runtime":
        return (
          <div className="settings-stack">
            {profileImportSupported && (
              <section aria-label={t("profileImport.section")}>
                <SettingsSectionTitle>{t("profileImport.section")}</SettingsSectionTitle>
                <ProfileImport onModelsImported={retryLoadSettings} />
              </section>
            )}
            {runtimeConfiguration("runtime")}
            <RuntimeSettings
              {...inlineRestart}
              runtimeConfig={runtime}
              settings={settings}
              requiresRestartPending={sectionPending("runtime")}
              langfuseFeature={featureCatalog.find(feature => feature.name === "langfuse")}
              capabilitiesLoading={systemState.nanobotFeaturesLoading}
              capabilityAction={systemState.nanobotFeatureAction}
              capabilityError={systemState.nanobotFeaturesError}
              onInstallCapability={name => void systemActions.installCapabilities([name])}
            />
          </div>
        );
      case "advanced":
        return runtimeConfiguration("advanced");
    }
  }

  return (
    <DialogLayoutContext.Provider value={dialogLayoutAnchor}>
    <div className="zen-surface-enter flex min-h-0 flex-1 flex-col overflow-hidden bg-settings-canvas">
      {showRestartToast && (
        <RestartRequiredNotice {...restart} message={t("settings.status.savedRestartApply")}
          onLater={() => setDismissedRestartKey(restartReasonKey)} />
      )}
      {!showToast && pageError && (
        <ToastViewport>
          <PersistentToast tone="error" message={pageError} secondaryAction={{ label: t("common.dismiss"), run: clearError }} />
        </ToastViewport>
      )}
      <Dialog open={pending !== null} onOpenChange={navigation.onOpenChange}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{t("settings.exit.unsavedTitle")}</DialogTitle>
            <DialogDescription>
              {pending?.failed
                ? t("settings.exit.incompleteDescription", {
                    defaultValue: "Some settings are incomplete or invalid and could not be saved. Discard those changes to continue, or stay to fix them.",
                  })
                : t("settings.exit.unsavedDescription")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" disabled={saving} onClick={navigation.cancel}>{t("settings.actions.cancel")}</Button>
            <Button variant="outline" disabled={saving} onClick={navigation.discard}>{t("settings.runtimeConfig.discard")}</Button>
            {pending && !pending.failed && (
              <Button disabled={saving} onClick={navigation.save}>
                {saving ? t("settings.actions.saving") : t("settings.runtimeConfig.save")}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ModelPresetDeleteDialog
        preset={modelState.modelPresetPendingDelete}
        deleting={modelState.saving}
        error={modelState.modelPresetPendingDelete ? modelState.modelPresetDeleteError : null}
        onOpenChange={open => {
          if (!open) {
            patchModel({ modelPresetPendingDelete: null });
            presetDeletedCallback.current = null;
          }
        }}
        onConfirm={async () => {
          if (await modelActions.handleDeleteModelConfiguration()) {
            presetDeletedCallback.current?.();
            presetDeletedCallback.current = null;
          }
        }}
      />
      <ProviderOAuthLoginDialog
        flow={providerOAuthFlow}
        providerLabel={providerOAuthFlow
          ? settings?.providers.find(provider => provider.name === providerOAuthFlow.provider)?.label ?? providerOAuthFlow.provider
          : ""}
        authorizationResponse={modelState.providerOAuthResponse}
        completing={modelState.providerOAuthCompleting}
        error={modelState.providerOAuthDialogError}
        remoteBrowserAccess={remoteBrowserAccess}
        onAuthorizationResponseChange={providerOAuthResponse => patchModel({ providerOAuthResponse, providerOAuthDialogError: null })}
        onOpenAuthorization={() => {
          if (!providerOAuthFlow) return;
          const opened = window.open(providerOAuthFlow.authorization_url, "_blank", "noopener,noreferrer");
          if (opened) opened.opener = null;
        }}
        onComplete={() => void modelActions.completeProviderOAuthResponse()}
        onClose={controller.closeProviderOAuthFlow}
      />
      <NanobotFeatureInstallDialog
        feature={nanobotFeatureConfirm?.feature ?? null}
        installOnly={nanobotFeatureConfirm?.installOnly ?? false}
        installing={systemState.nanobotFeatureAction === `${nanobotFeatureConfirm?.installOnly ? "install" : "enable"}:${nanobotFeatureConfirm?.feature.name ?? ""}`}
        onOpenChange={open => { if (!open) update({ nanobotFeatureConfirm: null }); }}
        onConfirm={feature => systemActions.handleNanobotFeatureAction("enable", feature.name, {
          confirmed: true, installOnly: nanobotFeatureConfirm?.installOnly,
        })}
      />
      <AutomationEditDialog
        job={automationPendingEdit}
        saving={systemState.automationAction === `update:${automationPendingEdit?.id ?? ""}`}
        error={automationPendingEdit ? systemState.automationDialogError : null}
        onOpenChange={open => { if (!open) update({ automationPendingEdit: null }); }}
        onCancel={setAutomationDetailReturn}
        onSave={systemActions.handleAutomationEdit}
      />

      <div ref={scrollportRef} data-settings-scrollport="" className="min-w-0 flex-1 overflow-y-auto bg-settings-canvas">
        <Scrollbar />
        <div className={showSidebar ? "mx-auto flex w-full max-w-[960px] flex-col lg:flex-row lg:items-start lg:gap-8 lg:px-6" : "w-full"}>
        {showSidebar && <GatewaySettingsSidebar
          {...sidebar}
          requestExit={requestExit}
          activeSection={activeSection}
          onSelectSection={select}
          onBackToChat={backToChat}
          onLogout={onLogout ? () => requestExit(() => { deletion.flush(); onLogout(); }) : undefined}
          hostChromeInset={hostChromeInset}
          onRestart={settings ? restartViaSettingsSurface : undefined}
          isRestarting={isRestarting}
          restartPending={settings?.requires_restart}
          isNativeHost={nativeHost}
          hideHostSwitcher={hideHostSwitcher}
          hideBackButton={hideBackButton}
        />}
        <div
          key={sectionKey}
          data-testid="settings-section-transition"
          data-animate-section={sectionKey !== initialSection.current ? "true" : undefined}
          ref={setDialogLayoutAnchor}
          data-settings-section={activeSection}
          data-main-navigation-expanded={mainNavigationExpanded}
          className={cn(
            "zen-settings-section-enter w-full min-w-0 py-6",
            showSidebar ? "mx-auto flex-1 sm:py-8 lg:mx-0 lg:py-10" : "mx-auto sm:py-8 lg:py-12",
            "settings-grid",
            !showSidebar && "settings-feature-page",
            breadcrumbPage && "settings-breadcrumb-page",
            hostChromeInset && "pt-[4.25rem] sm:pt-[4.25rem] lg:pt-[4.75rem]",
          )}
        >
          {!showSidebar && (
            <div className="settings-feature-header mb-7">
              {!hideBackButton && (
                <button
                  type="button"
                  onClick={backToChat}
                  className="touch-target mb-4 inline-flex items-center gap-1.5 rounded-full ps-2.5 pe-3.5 py-1.5 text-[12px] font-medium text-muted-foreground transition-colors settings-hover hover:text-foreground lg:hidden"
                >
                  <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
                  {t("settings.backToChat")}
                </button>
              )}
              <h1
                ref={standaloneHeadingRef}
                tabIndex={activeSection === "automations" ? -1 : undefined}
                className="text-[24px] font-normal leading-tight tracking-normal text-foreground outline-none sm:text-[28px]"
              >
                {t(`settings.nav.${activeSection}`, { defaultValue: standaloneSectionTitle(activeSection) })}
              </h1>
            </div>
          )}
          {controller.loading && !sectionReady ? (
            <SettingsSectionSkeleton section={activeSection} showRestart={!showSidebar} sandboxSupported={sandboxSupported} />
          ) : controller.loadError && !sectionReady ? (
            <SettingsGroup>
              <SettingsRow title={t("settings.status.loadError")}>
                <div className="flex flex-wrap items-center gap-3">
                  <span role="alert" className="max-w-[520px] text-sm text-muted-foreground">{controller.loadError}</span>
                  <Button type="button" variant="outline" size="sm" onClick={retryLoadSettings} className="rounded-full">
                    {t("common.retry")}
                  </Button>
                </div>
              </SettingsRow>
            </SettingsGroup>
          ) : sectionReady ? (
            <div className={cn(appsSection ? "apps-catalog-layout" : "settings-stack", activeSection === "about" && "flex flex-1 flex-col")}>
              {appsSection && !showSidebar && (
                <SegmentedControl<AppsSectionKey>
                  value={activeSection}
                  onChange={select}
                  ariaLabel={t("settings.nav.apps")}
                  className="catalog-tabs min-h-9 shrink-0 rounded-control"
                  itemClassName="min-h-7 rounded-compact px-3 py-0"
                  indicatorClassName="rounded-compact"
                  options={[
                    { value: "apps", label: t("settings.apps.featured") },
                    { value: "skills", label: t("settings.nav.skills") },
                    { value: "channels", label: t("settings.nav.channels") },
                  ]}
                />
              )}
              {catalog.renderSearch()}
              <CatalogSectionTransitionContext.Provider value={transition.switched}>
                {renderSection()}
              </CatalogSectionTransitionContext.Provider>
            </div>
          ) : null}
        </div>
        </div>
      </div>
    </div>
    {proxySetupOpen && <SharedProxySetupDialog busy={runtime.saving !== null} onClose={() => setProxySetupOpen(false)} onSave={runtime.saveProxy} />}
    </DialogLayoutContext.Provider>
  );
}
