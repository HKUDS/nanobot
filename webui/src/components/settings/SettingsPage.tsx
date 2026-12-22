import { useSettledSearch } from "@/components/ui/search";
import { ChevronLeft, RestartIcon } from "@/icons";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogLayoutContext, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useAutomationDeletion } from "@/components/AutomationDeletion";
import { PersistentToast, ToastViewport, useToast, type ToastController } from "@/components/ui/toast";
import { imageInputPresetFromFocus, type SettingsExitGuard, type SettingsFocusTarget } from "@/components/settings/contracts";
import { isAppsSection, isCapabilitySection, type AppsSectionKey, type SettingsSectionKey } from "@/components/settings/contracts";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SettingsFeature } from "@/components/settings/shared/SettingsFeature";
import type { EditCompletion } from "@/components/settings/shared/useEditCompletion";
import { CatalogSkeleton } from "@/components/settings/shared/CatalogSkeleton";
import { SettingsSectionSkeleton } from "@/components/settings/shared/SettingsSectionSkeleton";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";

import { SkillsCatalogPage, useSkillsCatalogSearch } from "@/components/settings/SkillsCatalogSettings";
import { CatalogSearch, CatalogSectionTransitionContext } from "@/components/settings/shared/CatalogToolbar";
import { ImageGenerationSettings, imageGenerationNumbersValid } from "@/components/settings/capabilities/ImageGenerationSettings";
import { AdvancedSettings } from "@/components/settings/capabilities/SecuritySettings";
import { TranscriptionSettings, transcriptionNumbersValid } from "@/components/settings/capabilities/TranscriptionSettings";
import { WebSettings, webSearchNumbersValid } from "@/components/settings/capabilities/WebSettings";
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
import { NotificationSettings } from "@/components/settings/notifications/NotificationSettings";
import { standaloneSectionTitle } from "@/components/settings/SettingsSidebar";
import { GatewaySettingsSidebar } from "@/components/settings/GatewaySettingsSidebar";
import {
  buildSettingsSearchItems,
  type SettingsSearchDestination,
} from "@/components/settings/settings-search-index";
import { revealSettingsSearchTarget } from "@/components/settings/settings-search-reveal";
import i18n from "@/i18n";
import {
  NanobotFeatureInstallDialog,
  SettingsGroup,
  SettingsRow,
  SettingsSectionTitle,
  RestartRequiredNotice,
} from "@/components/settings/shared/SettingsControls";
import { AppsCatalogPage } from "@/components/settings/system/AppsSettings";
import { RUNTIME_CONFIG_FIELDS, type RuntimeConfigPage } from "@/components/settings/system/runtime-config-fields";
import { RuntimeConfigSettings } from "@/components/settings/system/RuntimeConfigSettings";
import { isManagedDesktopWindow } from "@/lib/runtime";
import { useClient } from "@/providers/ClientProvider";
import { RuntimeSettings } from "@/components/settings/system/RuntimeSettings";
import type { SettingsController } from "@/components/settings/useSettingsController";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import type { ThemePreference } from "@/hooks/useTheme";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import type { ChatSummary, SessionAutomationJob, SkillSummary } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";

const LazyTokenUsagePage = lazyWithPreload(() =>
  import("@/components/settings/TokenUsagePage").then((module) => ({
    default: module.TokenUsagePage,
  })),
);
const LazyChannelsSettings = lazyWithPreload(() =>
  import("@/components/settings/system/ChannelsSettings").then((module) => ({
    default: module.ChannelsSettings,
  })),
);
const loadAutomationsModule = () =>
  import("@/components/settings/system/AutomationsSettings");
const LazyAutomationsSettings = lazyWithPreload(() =>
  loadAutomationsModule().then((module) => ({
    default: module.AutomationsSettings,
  })),
);
const LazyAutomationEditDialog = lazyWithPreload(() =>
  loadAutomationsModule().then((module) => ({
    default: module.AutomationEditDialog,
  })),
);
const LazyProfileImport = lazyWithPreload(() =>
  import("@/components/settings/system/ProfileImport").then((module) => ({
    default: module.ProfileImport,
  })),
);
const LazySharedProxySetupDialog = lazyWithPreload(() =>
  import("@/components/settings/shared/SharedProxySetupDialog").then((module) => ({
    default: module.SharedProxySetupDialog,
  })),
);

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
  sessions?: readonly ChatSummary[];
  onLogout?: () => void;
  isRestarting: boolean;
  hostChromeInset: boolean;
  hideHostSwitcher?: boolean;
  hideBackButton?: boolean;
}

type SectionEditOwner = Pick<EditCompletion, "commit" | "needsCompletion">;
type PendingNavigation =
  | { kind: "manual"; leave: () => void }
  | { kind: "blocked"; leave: () => void; scopeSection?: SettingsSectionKey; failedSection?: SettingsSectionKey };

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
  const [pendingExit, setPendingExit] = useState<PendingNavigation | null>(null);
  const [savingBeforeExit, setSavingBeforeExit] = useState(false);
  const [dismissedRestartKey, setDismissedRestartKey] = useState<string | null>(null);
  const mobile = useMediaQuery("(max-width: 1023px)");
  const showToast = useToast();
  const errorToastRef = useRef<ToastController | null>(null);
  const [automationDetailReturn, setAutomationDetailReturn] =
    useState<SessionAutomationJob | null>(null);
  const [searchEnglishReady, setSearchEnglishReady] = useState(0);
  const [searchReveal, setSearchReveal] = useState<(SettingsSearchDestination & { nonce: number }) | null>(null);
  const searchRevealNonce = useRef(0);
  const scrollportRef = useRef<HTMLDivElement | null>(null);
  const {
    modelState,
    modelActions,
    capabilityState,
    capabilityActions,
    systemState,
    systemActions,
    activeSection,
    clearError,
    closeProviderOAuthFlow,
    discardAutoDrafts,
    error,
    featureCatalog,
    hostEngineApplying,
    imageGenerationDirty,
    loadError,
    loading,
    localPrefs,
    modelDirty,
    networkSafetyDirty,
    remoteBrowserAccess,
    restartViaSettingsSurface,
    retryLoadSettings,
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
  const flushEdits = useCallback(async (): Promise<{ ok: boolean; failedSection?: SettingsSectionKey }> => {
    const entries = [...latestEditOwners.current.entries()];
    const sectionResults = await Promise.all(
      entries.map(async ([section, owners]) => {
        const results = await Promise.all(owners.map((edits) => edits.commit()));
        return { section, ok: results.every(Boolean) };
      }),
    );
    const channelOk = await (channelCompletion.current?.() ?? true);
    const failed = sectionResults.find((entry) => !entry.ok);
    if (failed) return { ok: false, failedSection: failed.section };
    if (!channelOk) return { ok: false, failedSection: "channels" };
    return { ok: true };
  }, []);
  const needsCompletion = useCallback(() => {
    return Boolean(channelCompletion.current) ||
      [...latestEditOwners.current.values()].flat().some((edits) => edits.needsCompletion());
  }, []);
  const focusFirstInvalidField = useCallback(() => {
    window.requestAnimationFrame(() => {
      const invalid = document.querySelector<HTMLElement>('[aria-invalid="true"]');
      invalid?.focus?.({ preventScroll: false });
      invalid?.scrollIntoView?.({ block: "center" });
    });
  }, []);
  const selectSection = (section: SettingsSectionKey, onSelected?: () => void) => {
    if (section === activeSection) {
      onSelected?.();
      return;
    }
    const currentGroup: SettingsSectionKey = isCapabilitySection(activeSection) ? "capabilities" : activeSection;
    const owners = editOwners.get(currentGroup) ?? [];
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
      } else {
        setPendingExit({
          kind: "blocked",
          scopeSection: currentGroup,
          failedSection: currentGroup,
          leave: () => {
            selectSectionNow(section);
            onSelected?.();
          },
        });
      }
    });
  };
  const handleSelectSearchDestination = useCallback((destination: SettingsSearchDestination) => {
    selectSection(destination.section, () => {
      searchRevealNonce.current += 1;
      setSearchReveal({ ...destination, nonce: searchRevealNonce.current });
    });
  }, [activeSection]);

  const sandboxSupported = webuiCapabilities.includes("webui.sandbox-settings.v1");
  useEffect(() => {
    if (activeSection === "channels") {
      void LazyChannelsSettings.preload().catch(() => {});
    } else if (activeSection === "automations") {
      void Promise.all([
        LazyAutomationsSettings.preload(),
        LazyAutomationEditDialog.preload(),
      ]).catch(() => {});
    } else if (activeSection === "usage") {
      void LazyTokenUsagePage.preload().catch(() => {});
    }
  }, [activeSection]);
  const activeLocale = i18n.resolvedLanguage ?? i18n.language ?? "en";
  const hasEnglishBundle = i18n.hasResourceBundle("en", "common");
  const searchItems = useMemo(() => {
    if (!showSidebar) return undefined;
    const englishT =
      activeLocale !== "en" && i18n.hasResourceBundle("en", "common")
        ? i18n.getFixedT("en", "common")
        : null;
    return buildSettingsSearchItems({
      t,
      englishT,
      settings,
      runtimeValue: controller.runtimeConfigState.value,
      sandboxSupported,
    });
  }, [
    activeLocale,
    controller.runtimeConfigState.value,
    hasEnglishBundle,
    sandboxSupported,
    searchEnglishReady,
    settings,
    showSidebar,
    t,
  ]);

  useEffect(() => {
    if (!searchReveal) return;
    if (!searchReveal.targetId) {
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
      if (host || attempts >= maxAttempts) {
        setSearchReveal(null);
        return;
      }
      frameId = window.requestAnimationFrame(tryReveal);
    };
    frameId = window.requestAnimationFrame(tryReveal);
    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
    };
  }, [searchReveal]);
  const configureCapabilityProviders = () => selectSectionNow("models");
  const requestExit = useCallback<SettingsExitGuard>((leave, { promptRestart = true } = {}) => {
    const finish = () => {
      if (promptRestart && hasManualDrafts.current()) setPendingExit({ kind: "manual", leave });
      else leave();
    };
    if (!needsCompletion()) finish();
    else void flushEdits().then(({ ok, failedSection }) => {
      if (ok) finish();
      else setPendingExit({ kind: "blocked", failedSection, leave });
    });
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
                ? t("settings.image.missingCredential")
                : !imageGenerationNumbersValid(capabilityState.imageGenerationForm)
                  ? t("settings.runtimeConfig.numberError")
                  : capabilityState.capabilityErrors.image}
              disabled={restartInProgress || capabilityState.imageGenerationSaving} initialOpen={activeSection === "image"}
              onChange={(enabled) => capabilityState.setImageGenerationForm((prev) => ({ ...prev, enabled }))}>
              {renderSection("image", true)}
            </SettingsFeature>
            <SettingsFeature targetId="capabilities:voice"
              openSignal={searchReveal?.featureDialog === "voice" ? searchReveal.nonce : undefined}
              onClose={() => { void controller.transcriptionEdits.commit(); }} title={t("settings.rows.transcription")} enabled={capabilityState.transcriptionForm.enabled}
              error={!transcriptionNumbersValid(capabilityState.transcriptionForm)
                ? t("settings.runtimeConfig.numberError")
                : capabilityState.capabilityErrors.voice}
              disabled={restartInProgress || capabilityState.transcriptionSaving} initialOpen={activeSection === "voice"}
              onChange={(enabled) => capabilityState.setTranscriptionForm((prev) => ({ ...prev, enabled }))}>
              {renderSection("voice", true)}
            </SettingsFeature>
            <SettingsFeature targetId="runtime-tools.web.enable"
              openSignal={searchReveal?.featureDialog === "browser" ? searchReveal.nonce : undefined}
              onClose={() => { void controller.webEdits.commit(); }} title={t("settings.runtimeConfig.groups.web.title")}
              enabled={settings.runtime_config ? state.value("tools.web.enable") === true : settings.web.enable}
              disabled={restartInProgress || state.saving === "web" || !settings.runtime_config}
              initialOpen={activeSection === "browser"}
              error={!webSearchNumbersValid(settings, capabilityState.webSearchForm)
                ? t("settings.runtimeConfig.numberError")
                : state.errors.web || capabilityState.capabilityErrors.web}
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
        return (
          <Suspense
            fallback={
              <SettingsSectionSkeleton
                section="usage"
                showRestart={!showSidebar}
                sandboxSupported={sandboxSupported}
              />
            }
          >
            <LazyTokenUsagePage initialUsage={settings.usage} timeZone={settings.agent.timezone} />
          </Suspense>
        );
      case "about":
        return <AboutSettings settings={settings} />;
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
            {isManagedDesktopWindow() && webuiCapabilities.includes("webui.profile-import.v1") && (
              <section aria-label={t("profileImport.section")}>
                <SettingsSectionTitle>{t("profileImport.section")}</SettingsSectionTitle>
                <Suspense fallback={null}>
                  <LazyProfileImport onModelsImported={retryLoadSettings} />
                </Suspense>
              </section>
            )}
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
      case "notifications":
        return <NotificationSettings localPrefs={localPrefs} onChangeLocalPrefs={setLocalPrefs} />;
      case "channels": {
        const channelsFallback = (
          <SettingsGroup>
            <CatalogSkeleton label={t("settings.channels.loading")} layout="channels" />
          </SettingsGroup>
        );
        if (
          systemState.nanobotFeaturesLoading
          && !systemState.nanobotFeatures
          && !systemState.nanobotFeaturesError
        ) {
          return channelsFallback;
        }
        return (
          <Suspense fallback={channelsFallback}>
            <LazyChannelsSettings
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
          </Suspense>
        );
      }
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
      case "automations": {
        const automationsFallback = (
          <div className="automations-page">
            <header className="settings-feature-header mb-7">
              <h1 className="text-[24px] font-normal leading-tight tracking-normal text-foreground outline-none sm:text-[28px]">
                {t("settings.nav.automations")}
              </h1>
            </header>
            <SkeletonStatus label={t("settings.automations.loading")} className="space-y-1 p-1">
              {[0, 1, 2].map((index) => (
                <div key={index} data-automation-task-skeleton className="px-3 py-3">
                  <div className="flex h-[21px] items-center"><div className="h-3.5 w-2/5 rounded bg-muted-foreground/20" /></div>
                  <div className="mt-1 flex h-5 items-center"><div className="h-3 w-1/4 rounded bg-muted-foreground/15" /></div>
                </div>
              ))}
            </SkeletonStatus>
          </div>
        );
        if (
          systemState.automationsLoading
          && !systemState.automations
          && !systemState.automationsError
        ) {
          return <div className="settings-stack">{automationsFallback}</div>;
        }
        return (
          <div className="settings-stack">
            <Suspense fallback={automationsFallback}>
              <LazyAutomationsSettings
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
            </Suspense>
          </div>
        );
      }
      case "skills":
        return <SkillsCatalogPage skills={skills} loading={skillsLoading} error={skillsError}
          searchPending={skillsSearch.view === "installed" ? installedSearch.pending : false}
          searchState={skillsSearch.view === "installed" ? { ...skillsSearch, search: { ...skillsSearch.search, value: installedSearch.query } } : skillsSearch} />;
      default:
        return renderSettingsSection(section, embedded);
    }
  };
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
  const localSection = activeSection === "appearance" || activeSection === "notifications";
  const sectionReady = localSection || settings !== null || activeSection === "skills" || activeSection === "apps"
    || activeSection === "channels" || activeSection === "automations";
  const showPageActionError = Boolean(error && (!localSection || settings !== null));
  useEffect(() => {
    errorToastRef.current?.dismiss();
    errorToastRef.current = null;
    if (!showPageActionError || !error || !showToast) return;
    errorToastRef.current = showToast({
      tone: "error",
      message: error,
      dedupeKey: "settings-page-error",
      secondaryAction: { label: t("common.dismiss"), run: clearError },
    });
    return () => {
      errorToastRef.current?.dismiss();
      errorToastRef.current = null;
    };
  }, [clearError, error, showPageActionError, showToast, t]);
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
      searchItems={searchItems}
      onSelectSearchDestination={handleSelectSearchDestination}
      onSearchEnglishLoaded={() => setSearchEnglishReady((count) => count + 1)}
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
      {!showToast && showPageActionError && error ? (
        <ToastViewport>
          <PersistentToast
            tone="error"
            message={error}
            secondaryAction={{ label: t("common.dismiss"), run: clearError }}
          />
        </ToastViewport>
      ) : null}
      <Dialog open={pendingExit !== null} onOpenChange={(open) => { if (!open && !savingBeforeExit) setPendingExit(null); }}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{t("settings.exit.unsavedTitle")}</DialogTitle>
            <DialogDescription>
              {pendingExit?.kind === "blocked"
                ? t("settings.exit.incompleteDescription", {
                    defaultValue: "Some settings are incomplete or invalid and could not be saved. Discard those changes to continue, or stay to fix them.",
                  })
                : t("settings.exit.unsavedDescription")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" disabled={savingBeforeExit} onClick={() => {
              const current = pendingExit;
              setPendingExit(null);
              if (current?.kind === "blocked") {
                const currentGroup = isCapabilitySection(activeSection) ? "capabilities" : activeSection;
                if (current.failedSection && current.failedSection !== currentGroup) {
                  selectSectionNow(current.failedSection);
                }
                focusFirstInvalidField();
              }
            }}>{t("settings.actions.cancel")}</Button>
            <Button variant="outline" disabled={savingBeforeExit} onClick={() => {
              const current = pendingExit;
              if (current?.kind === "blocked") {
                discardAutoDrafts(current.scopeSection);
                if (!current.scopeSection) controller.runtimeConfigState.discardManual();
              } else {
                controller.runtimeConfigState.discardManual();
              }
              setPendingExit(null);
              current?.leave();
            }}>{t("settings.runtimeConfig.discard")}</Button>
            {pendingExit?.kind === "manual" ? (
              <Button disabled={savingBeforeExit} onClick={() => {
                const leave = pendingExit.leave;
                setSavingBeforeExit(true);
                void controller.runtimeConfigState.saveManual().then(({ ok, failedSection }) => {
                  setSavingBeforeExit(false);
                  setPendingExit(null);
                  if (ok) leave();
                  else if (failedSection && failedSection !== activeSection) selectSectionNow(failedSection);
                });
              }}>{savingBeforeExit ? t("settings.actions.saving") : t("settings.runtimeConfig.save")}</Button>
            ) : null}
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

      {systemState.automationPendingEdit ? (
        <Suspense fallback={null}>
          <LazyAutomationEditDialog
            job={systemState.automationPendingEdit}
            saving={systemState.automationAction === `update:${systemState.automationPendingEdit.id}`}
            error={systemState.automationDialogError}
            onOpenChange={(open) => {
              if (!open) systemState.setAutomationPendingEdit(null);
            }}
            onCancel={(job) => setAutomationDetailReturn(job)}
            onSave={systemActions.handleAutomationEdit}
          />
        </Suspense>
      ) : null}

      <div
        ref={scrollportRef}
        data-settings-scrollport=""
        className="min-w-0 flex-1 overflow-y-auto bg-settings-canvas"
      >
        <Scrollbar />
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
          ) : loadError && !sectionReady ? (
            <SettingsGroup>
              <SettingsRow title={t("settings.status.loadError")}>
                <div className="flex flex-wrap items-center gap-3">
                  <span role="alert" className="max-w-[520px] text-sm text-muted-foreground">{loadError}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={retryLoadSettings}
                    className="rounded-full"
                  >
                    {t("common.retry")}
                  </Button>
                </div>
              </SettingsRow>
            </SettingsGroup>
          ) : sectionReady ? (
            <div
              className={cn(
                appsSection ? "apps-catalog-layout" : "settings-stack",
                activeSection === "about" && "flex flex-1 flex-col",
              )}
            >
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
    {proxySetupOpen ? (
      <Suspense fallback={null}>
        <LazySharedProxySetupDialog
          busy={controller.runtimeConfigState.saving !== null}
          onClose={() => setProxySetupOpen(false)}
          onSave={controller.runtimeConfigState.saveProxy}
        />
      </Suspense>
    ) : null}
    </DialogLayoutContext.Provider>
  );
}
