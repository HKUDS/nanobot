import { useSettledSearch } from "@/components/ui/search";
import { ChevronLeft, RestartIcon } from "@/icons";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogLayoutContext, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useAutomationDeletion } from "@/components/AutomationDeletion";
import { PersistentToast, ToastViewport } from "@/components/ui/toast";
import { imageInputPresetFromFocus, type SettingsExitGuard, type SettingsFocusTarget } from "@/components/settings/contracts";
import { isAppsSection, isCapabilitySection, type AppsSectionKey, type SettingsSectionKey } from "@/components/settings/contracts";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SettingsFeature } from "@/components/settings/shared/SettingsFeature";
import type { EditCompletion } from "@/components/settings/shared/useEditCompletion";
import { SharedProxySetupDialog } from "@/components/settings/shared/SharedProxySetupDialog";
import { SettingsSectionSkeleton } from "@/components/settings/shared/SettingsSectionSkeleton";

import { SkillsCatalogPage, useSkillsCatalogSearch } from "@/components/settings/SkillsCatalogSettings";
import { CatalogSearch, CatalogSectionTransitionContext } from "@/components/settings/shared/CatalogToolbar";
import { ImageGenerationSettings } from "@/components/settings/capabilities/ImageGenerationSettings";
import { AdvancedSettings } from "@/components/settings/capabilities/SecuritySettings";
import { TranscriptionSettings } from "@/components/settings/capabilities/TranscriptionSettings";
import { WebSettings } from "@/components/settings/capabilities/WebSettings";
import {
  ModelPresetDeleteDialog,
  ModelsSettings,
} from "@/components/settings/models/ModelsSettings";
import {
  ProviderOAuthLoginDialog,
  ProvidersSettings,
  type ProviderSettingsEntry,
} from "@/components/settings/models/ProviderSettings";
import { providerFormFromRow } from "@/components/settings/models/providerForm";
import { AboutSettings, AppearanceSettings, OverviewSettings } from "@/components/settings/overview/OverviewSettings";
import { TokenUsageOverview } from "@/components/settings/TokenUsageOverview";
import { TokenUsagePage } from "@/components/settings/TokenUsagePage";
import { NotificationSettings } from "@/components/settings/notifications/NotificationSettings";
import { standaloneSectionTitle } from "@/components/settings/SettingsSidebar";
import { GatewaySettingsSidebar } from "@/components/settings/GatewaySettingsSidebar";
import { SettingsSearchDialog } from "@/components/settings/SettingsSearchDialog";
import type { SettingsSearchDestination } from "@/components/settings/settings-search-index";
import { clearSettingsSearchHighlights, revealSettingsSearchTarget } from "@/components/settings/settings-search-reveal";
import { hasAnyOverlayMounted, hasOpenDialogSurface } from "@/lib/dom-overlays";
import {
  NanobotFeatureInstallDialog,
  SettingsGroup,
  SettingsRow,
  SettingsSectionTitle,
  RestartRequiredNotice,
} from "@/components/settings/shared/SettingsControls";
import { AppsCatalogPage } from "@/components/settings/system/AppsSettings";
import {
  AutomationEditDialog,
  AutomationsSettings,
} from "@/components/settings/system/AutomationsSettings";
import { ChannelsSettings } from "@/components/settings/system/ChannelsSettings";
import { RUNTIME_CONFIG_FIELDS, type RuntimeConfigPage } from "@/components/settings/system/runtime-config-fields";
import { RuntimeConfigSettings } from "@/components/settings/system/RuntimeConfigSettings";
import { useClient } from "@/providers/ClientProvider";
import { RuntimeSettings } from "@/components/settings/system/RuntimeSettings";
import type { SettingsController } from "@/components/settings/useSettingsController";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import type { ThemePreference } from "@/hooks/useTheme";
import type { ChatSummary, SessionAutomationJob, SkillSummary } from "@/lib/types";
import { cn } from "@/lib/utils";

interface SettingsPageProps {
  registerExitGuard?: (guard: SettingsExitGuard | null) => void;
  focusTarget?: SettingsFocusTarget;
  controller: SettingsController;
  themePreference: ThemePreference;
  showSidebar: boolean;
  mainNavigationExpanded: boolean;
  onChangeTheme: (value: ThemePreference) => void;
  onBackToChat: () => void;
  skills: SkillSummary[];
  skillsLoading: boolean;
  skillsError: boolean;
  onStartAutomationChat?: (
    content: string,
    images?: SendAttachment[],
    options?: SendOptions,
    modelPreset?: string | null,
  ) => boolean | void | Promise<boolean | void>;
  titleOverrides?: Record<string, string>;
  sessions?: ChatSummary[];
  onLogout?: () => void;
  isRestarting: boolean;
  hostChromeInset: boolean;
  hideHostSwitcher?: boolean;
  hideBackButton?: boolean;
}

type SectionEditOwner = Pick<EditCompletion, "commit" | "needsCompletion">;

export function SettingsPage({
  registerExitGuard,
  focusTarget,
  controller,
  themePreference,
  showSidebar,
  mainNavigationExpanded,
  onChangeTheme,
  onBackToChat,
  skills,
  skillsLoading,
  skillsError,
  onStartAutomationChat,
  titleOverrides,
  sessions,
  onLogout,
  isRestarting,
  hostChromeInset,
  hideHostSwitcher = false,
  hideBackButton = false,
}: SettingsPageProps) {
  const { client, webuiCapabilities } = useClient();
  const [dialogLayoutAnchor, setDialogLayoutAnchor] = useState<HTMLDivElement | null>(null);
  const [mcpSetupName, setMcpSetupName] = useState<string | null>(null);
  const [channelsQuery, setChannelsQuery] = useState("");
  const skillsSearch = useSkillsCatalogSearch();
  const presetDeletedCallback = useRef<(() => void) | null>(null);
  const [providerPanel, setProviderPanel] = useState<ProviderSettingsEntry | null>(null);
  const [proxySetupOpen, setProxySetupOpen] = useState(false);
  const providerSetupOrigin = useRef<{
    trigger: HTMLButtonElement | null;
    onAdded?: (provider: string) => void;
  } | null>(null);
  const [pendingExit, setPendingExit] = useState<(() => void) | null>(null);
  const [savingBeforeExit, setSavingBeforeExit] = useState(false);
  const [dismissedRestartKey, setDismissedRestartKey] = useState<string | null>(null);
  const mobile = useMediaQuery("(max-width: 1023px)");
  const [automationDetailReturn, setAutomationDetailReturn] =
    useState<SessionAutomationJob | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchClosingForJump, setSearchClosingForJump] = useState(false);
  const [searchReveal, setSearchReveal] = useState<(SettingsSearchDestination & { nonce: number }) | null>(null);
  const searchRevealNonce = useRef(0);
  const highlightTimerRef = useRef<number | null>(null);
  const scrollportRef = useRef<HTMLDivElement | null>(null);
  const {
    modelState,
    modelActions,
    capabilityState,
    capabilityActions,
    systemState,
    systemActions,
    activeSection,
    closeProviderOAuthFlow,
    error,
    featureCatalog,
    hostEngineApplying,
    imageGenerationDirty,
    loading,
    localPrefs,
    modelDirty,
    networkSafetyDirty,
    remoteBrowserAccess,
    restartViaSettingsSurface,
    selectSection: selectSectionNow,
    setLocalPrefs,
    settings,
    t,
    token,
    transcriptionDirty,
  } = controller;
  const deletion = useAutomationDeletion();
  const channelSearch = useSettledSearch(channelsQuery);
  const appsSearch = useSettledSearch(systemState.appsQuery);
  const installedSearch = useSettledSearch(skillsSearch.view === "installed" ? skillsSearch.search.value : "");
  const catalogSearchRef = useRef<HTMLInputElement>(null);
  const { providerOAuthFlow } = modelState;
  const configureProxy = settings?.runtime_config && !String(settings.runtime_config["network.proxy"] ?? "").trim()
    ? () => setProxySetupOpen(true)
    : undefined;

  const restartInProgress = isRestarting || hostEngineApplying;
  const restartReasons = settings?.restart_required_reasons ?? [];
  const restartReasonKey = settings?.requires_restart ? restartReasons.join("|") : null;
  useEffect(() => { if (!settings?.requires_restart) setDismissedRestartKey(null); }, [settings?.requires_restart]);
  const hasPendingChannelRestart = Boolean(
    restartReasons.length
    && featureCatalog.some((feature) => (
      feature.type === "channel"
      && feature.settings_visible !== false
      && (
        restartReasons.includes(`feature:${feature.name}`)
        || restartReasons.includes(`channel:${feature.name}`)
      )
    )),
  );
  const showDesktopRestartToast =
    showSidebar && !mobile && pendingExit === null && Boolean(settings?.requires_restart)
    && dismissedRestartKey !== restartReasonKey
    && !(activeSection === "channels" && hasPendingChannelRestart);
  const hasManualDrafts = useRef(controller.runtimeConfigState.hasManualDrafts);
  hasManualDrafts.current = controller.runtimeConfigState.hasManualDrafts;
  const channelCompletion = useRef<(() => Promise<boolean>) | null>(null);
  const registerChannelCompletion = useCallback((handler: (() => Promise<boolean>) | null) => {
    channelCompletion.current = handler;
  }, []);
  const editOwners = new Map<SettingsSectionKey, SectionEditOwner[]>([
    ["models", [controller.modelEdits]],
    ["runtime", [controller.runtimeConfigState.editOwner("runtime")]],
    ["advanced", [controller.safetyEdits, controller.runtimeConfigState.editOwner("advanced")]],
    ["capabilities", [
      controller.imageEdits,
      controller.transcriptionEdits,
      controller.webEdits,
      controller.runtimeConfigState.editOwner("capabilities"),
    ]],
  ]);
  const latestEditOwners = useRef(editOwners);
  latestEditOwners.current = editOwners;
  const flushEdits = useCallback(async () => {
    const results = await Promise.all([
      ...[...latestEditOwners.current.values()].flat().map((edits) => edits.commit()),
      channelCompletion.current?.() ?? true,
    ]);
    return results.every(Boolean);
  }, []);
  const needsCompletion = useCallback(() => {
    return Boolean(channelCompletion.current) ||
      [...latestEditOwners.current.values()].flat().some((edits) => edits.needsCompletion());
  }, []);
  const selectSection = (section: SettingsSectionKey, onSelected?: () => void) => {
    if (section === activeSection) {
      onSelected?.();
      return;
    }
    const owners = editOwners.get(isCapabilitySection(activeSection) ? "capabilities" : activeSection) ?? [];
    const channel = activeSection === "channels" ? channelCompletion.current : null;
    if (!channel && !owners.some((edits) => edits.needsCompletion())) {
      selectSectionNow(section);
      onSelected?.();
      return;
    }
    void Promise.all([...owners.map((edits) => edits.commit()), channel?.() ?? true]).then((results) => {
      if (results.every(Boolean)) {
        selectSectionNow(section);
        onSelected?.();
      }
    });
  };
  const handleSelectSearchDestination = (destination: SettingsSearchDestination) => {
    setSearchClosingForJump(true);
    selectSection(destination.section, () => {
      searchRevealNonce.current += 1;
      setSearchReveal({ ...destination, nonce: searchRevealNonce.current });
    });
  };
  useEffect(() => {
    if (!showSidebar) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey) return;
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "f") {
        if (!searchOpen && hasOpenDialogSurface()) return;
        event.preventDefault();
        setSearchOpen(true);
        return;
      }
      if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (searchOpen || hasAnyOverlayMounted()) return;
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable ||
            Boolean(target.closest('[role="combobox"], [role="textbox"], [role="spinbutton"], [contenteditable="true"]')))
        ) {
          return;
        }
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [searchOpen, showSidebar]);

  useEffect(() => {
    if (!searchReveal || searchClosingForJump) return;
    if (!searchReveal.targetId) {
      clearSettingsSearchHighlights();
      scrollportRef.current?.scrollTo?.({ top: 0 });
      setSearchReveal(null);
      return;
    }
    let frameId: number | null = null;
    let attempts = 0;
    const maxAttempts = searchReveal.featureDialog || searchReveal.openAdvanced ? 12 : 6;
    const tryReveal = () => {
      attempts += 1;
      const host = revealSettingsSearchTarget(
        searchReveal.targetId,
        searchReveal.fallbackTargetId,
        attempts >= maxAttempts,
      );
      if (host) {
        if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = window.setTimeout(() => {
          host.removeAttribute("data-settings-search-highlight");
          highlightTimerRef.current = null;
        }, 1800);
        setSearchReveal(null);
        return;
      }
      if (attempts < maxAttempts) {
        frameId = window.requestAnimationFrame(tryReveal);
      } else {
        setSearchReveal(null);
      }
    };
    frameId = window.requestAnimationFrame(tryReveal);
    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
    };
  }, [searchClosingForJump, searchReveal]);
  useEffect(() => () => {
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    clearSettingsSearchHighlights();
  }, []);
  // Credential repair retains the capability draft in this controller rather than discarding it.
  const configureCapabilityProviders = () => selectSectionNow("models");
  const requestExit = useCallback<SettingsExitGuard>((leave, { promptRestart = true } = {}) => {
    const finish = () => {
      if (promptRestart && hasManualDrafts.current()) setPendingExit(() => leave);
      else leave();
    };
    if (!needsCompletion()) finish();
    else void flushEdits().then((saved) => { if (saved) finish(); });
  }, [flushEdits, needsCompletion]);
  useEffect(() => {
    registerExitGuard?.(requestExit);
    return () => registerExitGuard?.(null);
  }, [registerExitGuard, requestExit]);
  const backToChat = () => registerExitGuard ? onBackToChat() : requestExit(onBackToChat);
  const sectionPending = (section: string) => !showSidebar && Boolean(settings?.restart_required_sections.includes(section));

  const runtimeConfiguration = (page: RuntimeConfigPage) => settings && (
    <RuntimeConfigSettings page={page} settings={settings} state={controller.runtimeConfigState} client={client}
      focusTarget={page === "advanced" ? focusTarget : undefined}
      advancedOpenSignal={page === "advanced" && searchReveal?.section === "advanced" && searchReveal.openAdvanced ? searchReveal.nonce : undefined}
      sandboxSupported={webuiCapabilities.includes("webui.sandbox-settings.v1")}
      onRestart={showSidebar ? undefined : restartViaSettingsSurface} isRestarting={restartInProgress}
      remoteBrowserAccess={remoteBrowserAccess}>
      {page === "advanced" ? (
        <AdvancedSettings
          editCompletion={controller.safetyEdits}
          error={capabilityState.capabilityErrors.safety}
          form={capabilityState.networkSafetyForm}
          dirty={networkSafetyDirty}
          saving={capabilityState.networkSafetySaving}
          isNativeHostSurface={(settings.surface ?? settings.runtime_surface) === "native"}
          onChangeForm={capabilityState.setNetworkSafetyForm}
          onSave={capabilityActions.saveNetworkSafetySettings}
          onRestart={restartViaSettingsSurface}
          isRestarting={restartInProgress}
          requiresRestartPending={!showSidebar && settings.restart_required_reasons.includes("tools.webui_allow_local_service_access")}
        />
      ) : null}
    </RuntimeConfigSettings>
  );

  const renderSettingsSection = (section: SettingsSectionKey, embedded = false): ReactNode => {
    if (!settings) return null;
    switch (section) {
      case "capabilities": {
        const state = controller.runtimeConfigState;
        const pending = activeSection === "capabilities"
          ? ["image", "browser", "voice"].some(sectionPending)
          : sectionPending(activeSection);
        const toggleRuntime = (path: string, enabled: boolean) => {
          const field = RUNTIME_CONFIG_FIELDS.find((item) => item.path === path);
          if (field) state.change(field, enabled);
        };
        return (
          <section className="settings-stack">
            <div className="settings-section-heading">
              <SettingsSectionTitle>{t("settings.nav.capabilities")}</SettingsSectionTitle>
              {pending ? <RestartRequiredNotice message={t("settings.status.savedRestartApply")}
                onRestart={restartViaSettingsSurface} isRestarting={restartInProgress} /> : null}
            </div>
            <SettingsFeature targetId="capabilities:image"
              openSignal={searchReveal?.featureDialog === "image" ? searchReveal.nonce : undefined}
              onClose={() => { void controller.imageEdits.commit(); }} title={t("settings.rows.imageGeneration")} enabled={capabilityState.imageGenerationForm.enabled}
              error={capabilityState.imageGenerationForm.enabled && !settings.image_generation.providers.find((provider) => provider.name === capabilityState.imageGenerationForm.provider)?.configured
                ? t("settings.image.missingCredential") : capabilityState.capabilityErrors.image}
              disabled={restartInProgress || capabilityState.imageGenerationSaving} initialOpen={activeSection === "image"}
              onChange={(enabled) => capabilityState.setImageGenerationForm((prev) => ({ ...prev, enabled }))}>
              {renderSection("image", true)}
            </SettingsFeature>
            <SettingsFeature targetId="capabilities:voice"
              openSignal={searchReveal?.featureDialog === "voice" ? searchReveal.nonce : undefined}
              onClose={() => { void controller.transcriptionEdits.commit(); }} title={t("settings.rows.transcription")} enabled={capabilityState.transcriptionForm.enabled}
              error={capabilityState.capabilityErrors.voice}
              disabled={restartInProgress || capabilityState.transcriptionSaving} initialOpen={activeSection === "voice"}
              onChange={(enabled) => capabilityState.setTranscriptionForm((prev) => ({ ...prev, enabled }))}>
              {renderSection("voice", true)}
            </SettingsFeature>
            <SettingsFeature targetId="runtime-tools.web.enable"
              openSignal={searchReveal?.featureDialog === "browser" ? searchReveal.nonce : undefined}
              onClose={() => { void controller.webEdits.commit(); }} title={t("settings.runtimeConfig.groups.web.title")}
              enabled={settings.runtime_config ? state.value("tools.web.enable") === true : settings.web.enable}
              disabled={restartInProgress || state.saving === "web" || !settings.runtime_config}
              initialOpen={activeSection === "browser"} error={state.errors.web || capabilityState.capabilityErrors.web}
              onChange={(enabled) => toggleRuntime("tools.web.enable", enabled)}>
              {renderSection("browser", true)}
            </SettingsFeature>
            <SettingsFeature targetId="runtime-agents.defaults.dream.enabled"
              title={t("settings.runtimeConfig.fields.agents_defaults_dream_enabled.label")}
              enabled={state.value("agents.defaults.dream.enabled") === true}
              disabled={restartInProgress || state.saving === "memory" || !settings.runtime_config} error={state.errors.memory}
              onChange={(enabled) => toggleRuntime("agents.defaults.dream.enabled", enabled)} />
            {!settings.runtime_config ? <p className="settings-list-inset text-[13px] text-muted-foreground">{t("settings.runtimeConfig.unavailable")}</p> : null}
          </section>
        );
      }
      case "overview":
        return (
          <OverviewSettings
            settings={settings}
            showBrandLogos={localPrefs.brandLogos}
            onSelectSection={selectSection}
            usageCard={
              <TokenUsageOverview
                initialUsage={settings.usage}
                timeZone={settings.agent.timezone}
                onOpenUsagePage={() => selectSection("usage")}
              />
            }
          />
        );
      case "usage":
        return <TokenUsagePage initialUsage={settings.usage} timeZone={settings.agent.timezone} />;
      case "about":
        return <AboutSettings settings={settings} />;
      case "notifications":
        return <NotificationSettings localPrefs={localPrefs} onChangeLocalPrefs={setLocalPrefs} />;
      case "models":
        return (
          <div className="settings-stack">
            <ModelsSettings
              editCompletion={controller.modelEdits}
              token={token}
              form={modelState.form}
              setForm={modelState.setForm}
              editingPresetName={modelState.modelPresetEditingName}
              presetPreview={modelState.presetPreview}
              imageInputPreset={imageInputPresetFromFocus(focusTarget)}
              presetNameError={modelState.modelPresetNameError}
              error={error}
              settings={settings}
              dirty={modelDirty}
              creating={modelState.modelPresetCreating}
              creatingSaving={modelState.modelConfigurationSaving}
              callOrder={modelState.modelCallOrder}
              saving={modelState.saving}
              orderSaving={modelState.modelCallOrderSaving || modelState.modelConfigurationSaving}
              migrationSaving={modelState.modelMigrationSaving}
              showBrandLogos={localPrefs.brandLogos}
              providerSaving={modelState.providerOperation?.action === "login" ? modelState.providerSaving : null}
              onChangeCallOrder={modelActions.changeModelCallOrder}
              onProviderOAuthLogin={(provider) => modelActions.runProviderOAuth(provider, "login")}
              onAddProvider={(trigger, onAdded) => {
                providerSetupOrigin.current = { trigger, onAdded };
                setProviderPanel({ kind: "add" });
              }}
              onConfigureProvider={(provider, trigger) => {
                providerSetupOrigin.current = { trigger };
                modelActions.resetProviderDraft(provider);
                setProviderPanel({ kind: "edit", provider });
              }}
              onManageProviders={(trigger) => {
                providerSetupOrigin.current = { trigger };
                setProviderPanel({ kind: "manage" });
              }}
              onSave={modelActions.saveModelSettings}
              onSaveRequestSettings={modelActions.saveModelRequestSettings}
              onMigrate={modelActions.handleMigrateModelConfigurations}
              onBeginCreate={modelActions.beginModelPresetCreation}
              onCancelCreate={modelActions.cancelModelPresetCreation}
              onClearPresetNameError={() => modelState.setModelPresetNameError(null)}
              onSelectConfiguration={(name) => {
                modelState.setModelPresetCreating(false);
                modelState.setModelPresetEditingName(name);
                modelState.setModelPresetNameError(null);
                modelState.modelPresetBeforeCreateRef.current = null;
              }}
              onDeleteConfiguration={(preset, onDeleted) => {
                presetDeletedCallback.current = onDeleted;
                modelState.setModelPresetDeleteError(null);
                modelState.setModelPresetPendingDelete(preset);
              }}
            />
            {providerPanel ? <ProvidersSettings
              onConfigureProxy={configureProxy}
              entry={providerPanel}
              onClose={() => setProviderPanel(null)}
              onProviderAdded={providerSetupOrigin.current?.onAdded
                ? (provider) => providerSetupOrigin.current?.onAdded?.(provider)
                : undefined}
              onCloseAutoFocus={(event) => {
                if (providerSetupOrigin.current) {
                  event.preventDefault();
                  providerSetupOrigin.current.trigger?.focus({ preventScroll: true });
                  providerSetupOrigin.current = null;
                }
              }}
              settings={settings}
              nanobotFeatures={systemState.nanobotFeatures}
              featureAction={systemState.nanobotFeatureAction}
              capabilityError={systemState.nanobotFeaturesError}
              providerForms={modelState.providerForms}
              visibleProviderKeys={modelState.visibleProviderKeys}
              editingProviderKeys={modelState.editingProviderKeys}
              providerSaving={modelState.providerSaving}
              showBrandLogos={localPrefs.brandLogos}
              remoteBrowserAccess={remoteBrowserAccess}
              onResetProviderDraft={modelActions.resetProviderDraft}
              onToggleProviderKey={modelActions.toggleProviderKeyVisibility}
              onToggleProviderKeyEditing={modelActions.toggleProviderKeyEditing}
              onChangeProviderForm={(provider, value) => {
                const row = settings.providers.find((item) => item.name === provider);
                if (!row) return;
                modelState.setProviderForms((prev) => ({
                  ...prev,
                  [provider]: {
                    ...(prev[provider] ?? providerFormFromRow(row)),
                    ...value,
                  },
                }));
              }}
              onSaveProvider={modelActions.saveProvider}
              onCreateCustomProvider={modelActions.createCustomProvider}
              onTestProvider={modelActions.testProvider}
              providerOperation={modelState.providerOperation}
              onProviderOAuthLogin={(provider) => modelActions.runProviderOAuth(provider, "login")}
              onProviderOAuthLogout={(provider) => modelActions.runProviderOAuth(provider, "logout")}
            /> : null}
          </div>
        );
      case "image":
        return (
          <div className="settings-stack">
            <ImageGenerationSettings
              editCompletion={controller.imageEdits}
              advancedOpenSignal={searchReveal?.featureDialog === "image" && searchReveal.openAdvanced ? searchReveal.nonce : undefined}
              error={capabilityState.capabilityErrors.image}
              embedded={embedded}
              token={token}
              settings={settings}
              form={capabilityState.imageGenerationForm}
              dirty={imageGenerationDirty}
              saving={capabilityState.imageGenerationSaving}
              onChangeForm={capabilityState.setImageGenerationForm}
              onSave={capabilityActions.saveImageGenerationSettings}
              onSaveRequestSettings={capabilityActions.saveImageRequestSettings}
              onOpenProviders={configureCapabilityProviders}
              showBrandLogos={localPrefs.brandLogos}
              onRestart={restartViaSettingsSurface}
              isRestarting={restartInProgress}
              requiresRestartPending={sectionPending("image")}
            >
              {capabilityState.imageGenerationForm.enabled ? runtimeConfiguration("image") : null}
            </ImageGenerationSettings>
          </div>
        );
      case "voice":
        return (
          <TranscriptionSettings
            editCompletion={controller.transcriptionEdits}
            advancedOpenSignal={searchReveal?.featureDialog === "voice" && searchReveal.openAdvanced ? searchReveal.nonce : undefined}
            error={capabilityState.capabilityErrors.voice}
            embedded={embedded}
            settings={settings}
            form={capabilityState.transcriptionForm}
            dirty={transcriptionDirty}
            saving={capabilityState.transcriptionSaving}
            onChangeForm={capabilityState.setTranscriptionForm}
            onSave={capabilityActions.saveTranscriptionSettings}
            onOpenProviders={configureCapabilityProviders}
            showBrandLogos={localPrefs.brandLogos}
            onRestart={restartViaSettingsSurface}
            isRestarting={restartInProgress}
            requiresRestartPending={sectionPending("voice")}
          />
        );
      case "browser":
        return (
          <div className="settings-stack">
            {!embedded ? runtimeConfiguration("browser") : null}
            <WebSettings
              editCompletion={controller.webEdits}
              advancedOpenSignal={searchReveal?.featureDialog === "browser" && searchReveal.openAdvanced ? searchReveal.nonce : undefined}
              error={capabilityState.capabilityErrors.web || controller.runtimeConfigState.errors.web}
              embedded={embedded}
              enabled={settings.runtime_config
                ? controller.runtimeConfigState.value("tools.web.enable") !== false
                : settings.web.enable}
              settings={settings}
              form={capabilityState.webSearchForm}
              keyVisible={capabilityState.webSearchKeyVisible}
              keyEditing={capabilityState.webSearchKeyEditing}
              saving={capabilityState.webSearchSaving}
              onChangeForm={capabilityState.setWebSearchForm}
              onChangeProvider={capabilityActions.handleWebSearchProviderChange}
              onToggleKey={() => capabilityState.setWebSearchKeyVisible((visible) => !visible)}
              onToggleKeyEditing={() => {
                capabilityState.setWebSearchKeyEditing((editing) => !editing);
                capabilityState.setWebSearchKeyVisible(false);
                capabilityState.setWebSearchForm((prev) => ({ ...prev, apiKey: "" }));
              }}
              onReset={capabilityActions.resetWebSearchDraft}
              onSave={capabilityActions.saveWebSearch}
              showBrandLogos={localPrefs.brandLogos}
              onRestart={restartViaSettingsSurface}
              isRestarting={restartInProgress}
              requiresRestartPending={sectionPending("browser")}
              olostepFeature={featureCatalog.find((feature) => feature.name === "olostep")}
              olostepInstalling={systemState.nanobotFeatureAction === "enable:olostep"}
              capabilityError={systemState.nanobotFeaturesError}
            >
              {settings.runtime_config ? runtimeConfiguration("network") : null}
            </WebSettings>
          </div>
        );
      case "runtime":
        return (
          <div className="settings-stack">
            {runtimeConfiguration("runtime")}
            <RuntimeSettings
              form={modelState.form}
              runtimeConfig={controller.runtimeConfigState}
              settings={settings}
              onRestart={showSidebar ? undefined : restartViaSettingsSurface}
              isRestarting={restartInProgress}
              requiresRestartPending={sectionPending("runtime")}
              langfuseFeature={featureCatalog.find((feature) => feature.name === "langfuse")}
              capabilitiesLoading={systemState.nanobotFeaturesLoading}
              capabilityAction={systemState.nanobotFeatureAction}
              capabilityError={systemState.nanobotFeaturesError}
              onInstallCapability={(name) => void systemActions.installCapabilities([name])}
            />
          </div>
        );
      case "memory":
        return runtimeConfiguration("memory");
      case "advanced":
        return runtimeConfiguration("advanced");
      default:
        return null;
    }
  };

  const renderSection = (section: SettingsSectionKey, embedded = false): ReactNode => {
    switch (section) {
      case "appearance":
        return <AppearanceSettings themePreference={themePreference} onChangeTheme={onChangeTheme}
          localPrefs={localPrefs} onChangeLocalPrefs={setLocalPrefs} />;
      case "channels":
        return (
          <ChannelsSettings
            query={channelSearch.query} searchPending={channelSearch.pending}
            onBeforeCloseChange={registerChannelCompletion}
            onConfigureMcp={(name) => {
              setMcpSetupName(name);
              systemState.setAppsQuery(name);
              selectSection("apps");
            }}
            token={token}
            nanobotFeatures={systemState.nanobotFeatures}
            loading={systemState.nanobotFeaturesLoading}
            actionKey={systemState.nanobotFeatureAction}
            chatAppsDocsUrl={settings?.docs?.chat_apps_url}
            showBrandLogos={localPrefs.brandLogos}
            error={systemState.nanobotFeaturesError}
            restartReasons={settings?.restart_required_reasons ?? []}
            onAction={systemActions.handleNanobotFeatureAction}
            onFeaturesUpdate={systemActions.applyFeatureAction}
            onDismissStatus={() => {
              systemState.setNanobotFeaturesError(null);
            }}
            onRestart={restartViaSettingsSurface}
            isRestarting={restartInProgress}
          />
        );
      case "apps":
        return (
            <AppsCatalogPage
              onConfigureProxy={configureProxy}
              setupName={mcpSetupName}
              onSetupOpened={() => setMcpSetupName(null)}
              cliApps={systemState.cliApps}
              mcpPresets={systemState.mcpPresets}
              cliAppsLoading={systemState.cliAppsLoading}
              mcpPresetsLoading={systemState.mcpPresetsLoading}
              query={appsSearch.query} searchPending={appsSearch.pending} searchRef={catalogSearchRef}
              cliActionKey={systemState.cliAppsAction}
              mcpActionKey={systemState.mcpPresetAction}
              mcpOAuthFlow={systemState.mcpOAuthFlow}
              mcpOAuthPopupBlocked={systemState.mcpOAuthPopupBlocked}
              mcpOAuthCallbackUrl={systemState.mcpOAuthCallbackUrl}
              mcpOAuthCompleting={systemState.mcpOAuthCompleting}
              mcpOAuthCallbackError={systemState.mcpOAuthCallbackError}
              cliMessage={systemState.cliAppsMessage}
              cliError={systemState.cliAppsError}
              cliFocusName={systemState.cliAppsFocusName}
              mcpMessage={systemState.mcpMessage}
              mcpError={systemState.mcpError}
              mcpFieldValues={systemState.mcpFieldValues}
              customMcpForm={systemState.customMcpForm}
              mcpConfigImport={systemState.mcpConfigImport}
              showBrandLogos={localPrefs.brandLogos}
              requiresRestartPending={!showSidebar && Boolean(settings?.restart_required_reasons.includes("mcp"))}
              onQueryChange={systemState.setAppsQuery}
              onCliAction={systemActions.handleCliAppAction}
              onMcpAction={systemActions.handleMcpPresetAction}
              onMcpOAuthConnect={systemActions.handleMcpOAuthConnect}
              onMcpOAuthCancel={() => void systemActions.handleMcpOAuthCancel()}
              onMcpOAuthOpen={systemActions.handleMcpOAuthOpen}
              onMcpOAuthCallbackUrlChange={(value) => {
                systemState.setMcpOAuthCallbackUrl(value);
                systemState.setMcpOAuthCallbackError(null);
              }}
              onMcpOAuthComplete={() => void systemActions.handleMcpOAuthComplete()}
              onDismissStatus={() => {
                systemState.setCliAppsMessage(null);
                systemState.setCliAppsError(null);
                systemState.setMcpMessage(null);
                systemState.setMcpError(null);
              }}
              onBackToChat={onBackToChat}
              onMcpFieldChange={(presetName, fieldName, value) => {
                systemState.setMcpFieldValues((prev) => ({
                  ...prev,
                  [presetName]: {
                    ...(prev[presetName] ?? {}),
                    [fieldName]: value,
                  },
                }));
              }}
              onCustomMcpFormChange={systemState.setCustomMcpForm}
              onMcpConfigImportChange={systemState.setMcpConfigImport}
              onSaveCustomMcp={systemActions.handleSaveCustomMcp}
              onImportMcpConfig={systemActions.handleImportMcpConfig}
              onMcpToolsChange={systemActions.handleMcpToolsChange}
              onRestart={restartViaSettingsSurface}
              isRestarting={restartInProgress}
            />
        );
      case "automations":
        return (
          <div className="settings-stack">
            <AutomationsSettings
              token={token}
              payload={systemState.automations}
              titleOverrides={titleOverrides}
              sessions={sessions}
              settingsSnapshot={controller.settings}
              onStartChat={onStartAutomationChat}
              loading={systemState.automationsLoading}
              filter={systemState.automationsFilter}
              actionKey={systemState.automationAction}
              error={systemState.automationsError}
              onFilterChange={systemState.setAutomationsFilter}
              onAction={systemActions.handleAutomationAction}
              onRequestEdit={(job) => {
                setAutomationDetailReturn(null);
                systemState.setAutomationDialogError(null);
                systemState.setAutomationPendingEdit(job);
              }}
              onRequestDelete={(job) => deletion.stage(job, () => systemActions.handleAutomationAction("delete", job))}
              onChangeChat={systemActions.handleAutomationChat}
              onManageModels={() => selectSection("models")}
              returnToDetailJob={automationDetailReturn}
              onReturnToDetailHandled={() => setAutomationDetailReturn(null)}
            />
          </div>
        );
      case "skills":
        return <SkillsCatalogPage skills={skills} loading={skillsLoading} error={skillsError}
          searchPending={skillsSearch.view === "installed" ? installedSearch.pending : false}
          searchState={skillsSearch.view === "installed" ? { ...skillsSearch, search: { ...skillsSearch.search, value: installedSearch.query } } : skillsSearch} />;
      default:
        return renderSettingsSection(section, embedded);
    }
  };
  // Appearance reads only browser-local preferences, not the gateway settings snapshot.
  const appsSection = isAppsSection(activeSection);
  const breadcrumbPage = !showSidebar && (appsSection || activeSection === "automations");
  const catalogSearch = activeSection === "skills" ? {
      ...skillsSearch.search,
      ...(skillsSearch.view === "installed" ? installedSearch.inputProps : {}),
      onClear: () => { skillsSearch.clear(); catalogSearchRef.current?.focus(); },
    }
    : activeSection === "channels" ? {
      type: "search", ...channelSearch.inputProps,
      value: channelsQuery,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => setChannelsQuery(event.target.value),
      onClear: () => { setChannelsQuery(""); catalogSearchRef.current?.focus(); },
      placeholder: t("settings.channels.search"),
    } : activeSection === "apps" ? {
      ...appsSearch.inputProps, value: systemState.appsQuery,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => systemState.setAppsQuery(event.target.value),
      onClear: () => { systemState.setAppsQuery(""); catalogSearchRef.current?.focus(); },
      placeholder: t("settings.apps.searchPlaceholder"),
    } : null;
  const localSection = activeSection === "appearance";
  const sectionReady = localSection || settings !== null || activeSection === "skills" || activeSection === "apps"
    || activeSection === "channels" || activeSection === "automations";
  const sectionKey = appsSection ? "apps" : activeSection;
  const initialSectionKeyRef = useRef(sectionKey);
  const animateSectionSwitch = sectionKey !== initialSectionKeyRef.current;
  const [appsSwitchState, setAppsSwitchState] = useState<{ section: SettingsSectionKey; switched: boolean }>({
    section: activeSection,
    switched: false,
  });
  if (appsSwitchState.section !== activeSection) {
    setAppsSwitchState({
      section: activeSection,
      switched: isAppsSection(activeSection) && isAppsSection(appsSwitchState.section),
    });
  }

  const sidebarNode = showSidebar ? (
    <GatewaySettingsSidebar
      requestExit={requestExit}
      activeSection={activeSection}
      onSelectSection={(section) => selectSection(section)}
      onBackToChat={backToChat}
      onOpenSearch={() => setSearchOpen(true)}
      onLogout={onLogout ? () => requestExit(onLogout) : undefined}
      hostChromeInset={hostChromeInset}
      onRestart={settings ? restartViaSettingsSurface : undefined}
      isRestarting={restartInProgress}
      restartPending={settings?.requires_restart}
      isNativeHost={(settings?.surface ?? settings?.runtime_surface) === "native"}
      hideHostSwitcher={hideHostSwitcher}
      hideBackButton={hideBackButton}
    />
  ) : null;

  return (
    <DialogLayoutContext.Provider value={dialogLayoutAnchor}>
    <div className="zen-surface-enter flex min-h-0 flex-1 flex-col overflow-hidden bg-settings-canvas">
      {showDesktopRestartToast ? (
        <ToastViewport surface="settings-restart">
          <PersistentToast
            statusId="settings-restart-status"
            tone="success"
            icon={RestartIcon}
            iconClassName="text-orange-600 dark:text-orange-400"
            message={t("settings.status.savedRestartApply")}
            secondaryAction={{ label: t("settings.status.restartLater"), run: () => setDismissedRestartKey(restartReasonKey) }}
            action={{
              label: restartInProgress ? t("app.system.restarting") : t("app.system.restart"),
              disabled: restartInProgress,
              run: () => { void restartViaSettingsSurface(); },
            }}
          />
        </ToastViewport>
      ) : null}
      <Dialog open={pendingExit !== null} onOpenChange={(open) => { if (!open && !savingBeforeExit) setPendingExit(null); }}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{t("settings.exit.unsavedTitle")}</DialogTitle>
            <DialogDescription>{t("settings.exit.unsavedDescription")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" disabled={savingBeforeExit} onClick={() => setPendingExit(null)}>{t("settings.actions.cancel")}</Button>
            <Button variant="outline" disabled={savingBeforeExit} onClick={() => {
              const leave = pendingExit;
              controller.runtimeConfigState.discardManual();
              setPendingExit(null);
              leave?.();
            }}>{t("settings.runtimeConfig.discard")}</Button>
            <Button disabled={savingBeforeExit} onClick={() => {
              const leave = pendingExit;
              setSavingBeforeExit(true);
              void controller.runtimeConfigState.saveManual().then(({ ok, failedSection }) => {
                setSavingBeforeExit(false);
                setPendingExit(null);
                if (ok) leave?.();
                else if (failedSection && failedSection !== activeSection) selectSectionNow(failedSection);
              });
            }}>{savingBeforeExit ? t("settings.actions.saving") : t("settings.runtimeConfig.save")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ModelPresetDeleteDialog
        preset={modelState.modelPresetPendingDelete}
        deleting={modelState.saving}
        error={modelState.modelPresetPendingDelete ? modelState.modelPresetDeleteError : null}
        onOpenChange={(open) => {
          if (!open) {
            modelState.setModelPresetPendingDelete(null);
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
        providerLabel={
          providerOAuthFlow
            ? settings?.providers.find((provider) => provider.name === providerOAuthFlow.provider)
              ?.label ?? providerOAuthFlow.provider
            : ""
        }
        authorizationResponse={modelState.providerOAuthResponse}
        completing={modelState.providerOAuthCompleting}
        error={modelState.providerOAuthDialogError}
        remoteBrowserAccess={remoteBrowserAccess}
        onAuthorizationResponseChange={(value) => {
          modelState.setProviderOAuthResponse(value);
          modelState.setProviderOAuthDialogError(null);
        }}
        onOpenAuthorization={() => {
          if (!providerOAuthFlow) return;
          const opened = window.open(
            providerOAuthFlow.authorization_url,
            "_blank",
            "noopener,noreferrer",
          );
          if (opened) opened.opener = null;
        }}
        onComplete={() => void modelActions.completeProviderOAuthResponse()}
        onClose={closeProviderOAuthFlow}
      />

      <NanobotFeatureInstallDialog
        feature={systemState.nanobotFeatureConfirm?.feature ?? null}
        installOnly={systemState.nanobotFeatureConfirm?.installOnly ?? false}
        installing={systemState.nanobotFeatureAction === `${systemState.nanobotFeatureConfirm?.installOnly ? "install" : "enable"}:${systemState.nanobotFeatureConfirm?.feature.name ?? ""}`}
        onOpenChange={(open) => {
          if (!open) systemState.setNanobotFeatureConfirm(null);
        }}
        onConfirm={(feature) => systemActions.handleNanobotFeatureAction("enable", feature.name, {
          confirmed: true,
          installOnly: systemState.nanobotFeatureConfirm?.installOnly,
        })}
      />

      <AutomationEditDialog
        job={systemState.automationPendingEdit}
        saving={systemState.automationAction === `update:${systemState.automationPendingEdit?.id ?? ""}`}
        error={systemState.automationPendingEdit ? systemState.automationDialogError : null}
        onOpenChange={(open) => {
          if (!open) systemState.setAutomationPendingEdit(null);
        }}
        onCancel={(job) => setAutomationDetailReturn(job)}
        onSave={systemActions.handleAutomationEdit}
      />

      {showSidebar ? (
        <SettingsSearchDialog
          open={searchOpen}
          onOpenChange={setSearchOpen}
          onJumpSettled={() => setSearchClosingForJump(false)}
          activeSection={activeSection}
          settings={settings}
          localPrefs={localPrefs}
          themePreference={themePreference}
          runtimeValue={controller.runtimeConfigState.value}
          sandboxSupported={webuiCapabilities.includes("webui.sandbox-settings.v1")}
          onSelect={handleSelectSearchDestination}
        />
      ) : null}

      <div
        ref={scrollportRef}
        data-settings-scrollport=""
        className={cn(
          "min-w-0 flex-1 overflow-y-auto bg-settings-canvas [scrollbar-gutter:stable]",
          breadcrumbPage && "sm:[scrollbar-gutter:stable_both-edges]",
        )}
      >
        <div
          className={cn(
            showSidebar
              ? "mx-auto flex w-full max-w-[960px] flex-col lg:flex-row lg:items-start lg:gap-8 lg:px-6"
              : "w-full",
          )}
        >
        {sidebarNode}
        <div
          key={sectionKey}
          data-testid="settings-section-transition"
          data-animate-section={animateSectionSwitch ? "true" : undefined}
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
          {!showSidebar ? (
            <div className={activeSection === "automations" ? "lg:hidden" : "settings-feature-header mb-7"}>
              {!hideBackButton ? (
                <button
                  type="button"
                  onClick={backToChat}
                  className="touch-target mb-4 inline-flex items-center gap-1.5 rounded-full ps-2.5 pe-3.5 py-1.5 text-[12px] font-medium text-muted-foreground transition-colors settings-hover hover:text-foreground lg:hidden"
                >
                  <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
                  {t("settings.backToChat")}
                </button>
              ) : null}
              {activeSection !== "automations" ? <h1 className="text-[24px] font-normal leading-tight tracking-normal text-foreground sm:text-[28px]">
                {t(`settings.nav.${appsSection ? "apps" : activeSection}`, {
                  defaultValue: standaloneSectionTitle(activeSection),
                })}
              </h1> : null}
            </div>
          ) : null}

          {loading && !sectionReady ? (
            <SettingsSectionSkeleton section={activeSection} showRestart={!showSidebar}
              sandboxSupported={webuiCapabilities.includes("webui.sandbox-settings.v1")} />
          ) : error && !sectionReady ? (
            <SettingsGroup>
              <SettingsRow title={t("settings.status.loadError")}>
                <span className="max-w-[520px] text-sm text-muted-foreground">{error}</span>
              </SettingsRow>
            </SettingsGroup>
          ) : sectionReady ? (
            <div
              className={cn(
                appsSection ? "apps-catalog-layout" : "settings-stack",
                activeSection === "about" && "flex flex-1 flex-col",
              )}
            >
              {error && (!localSection || settings !== null) ? (
                <div className="col-span-full rounded-floating border border-destructive/20 bg-destructive/5 px-4 py-3 text-[13px] text-destructive">
                  {error}
                </div>
              ) : null}
              {appsSection && !showSidebar ? (
                <SegmentedControl<AppsSectionKey>
                  value={activeSection}
                  onChange={selectSection}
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
              ) : null}
              {catalogSearch && <CatalogSearch inputRef={catalogSearchRef} {...catalogSearch} />}
              <CatalogSectionTransitionContext.Provider value={appsSwitchState.switched}>
                {renderSection(isCapabilitySection(activeSection) ? "capabilities" : activeSection)}
              </CatalogSectionTransitionContext.Provider>
            </div>
          ) : null}
        </div>
        </div>
      </div>
    </div>
    {proxySetupOpen ? <SharedProxySetupDialog
      busy={controller.runtimeConfigState.saving !== null}
      onClose={() => setProxySetupOpen(false)}
      onSave={controller.runtimeConfigState.saveProxy}
    /> : null}
    </DialogLayoutContext.Provider>
  );
}
