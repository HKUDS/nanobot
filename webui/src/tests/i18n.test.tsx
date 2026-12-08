import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { StartupSkeleton } from "@/components/StartupSkeleton";
import { ContextCompactionNotice } from "@/components/thread/ContextCompactionNotice";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { loadAllLocaleResources, resources, setAppLanguage } from "@/i18n";
import {
  LOCALE_STORAGE_KEY,
  resolveInitialLocale,
  supportedLocales,
} from "@/i18n/config";

beforeAll(async () => {
  await loadAllLocaleResources();
});
const SETTINGS_NAV_KEYS = [
  "overview",
  "appearance",
  "models",
  "image",
  "browser",
  "apps",
  "automations",
  "runtime",
  "advanced",
];
const LOCALIZED_SETTINGS_COPY_KEYS = [
  "settings.providers.maskedSecretMissing",
  "settings.backToChat",
  "settings.sidebar.title",
  "settings.sidebar.ariaLabel",
  "settings.nav.overview",
  "settings.nav.appearance",
  "settings.nav.models",
  "settings.nav.providers",
  "settings.nav.apps",
  "settings.nav.automations",
  "settings.nav.runtime",
  "settings.nav.advanced",
  "sidebar.automations",
  "settings.automations.filters.active",
  "settings.automations.queue",
  "settings.automations.empty",
  "settings.automations.systemTask",
  "settings.automations.labels.schedule",
  "settings.automations.status.active",
  "settings.automations.deleteTitle",
  "settings.automations.trigger.latestMessage",
  "settings.automations.trigger.noMessageYet",
  "toast.triggerCreated",
  "common.copyCommand",
  "settings.sections.interface",
  "settings.sections.localPreferences",
  "settings.sections.webSearch",
  "settings.sections.webBehavior",
  "settings.sections.webuiSafety",
  "settings.sections.capabilities",
  "settings.sections.apps",
  "settings.apps.description",
  "settings.apps.restartRequired",
  "settings.mcp.connectingAccount",
  "settings.mcp.continueSignIn",
  "settings.mcp.preparingSignIn",
  "settings.mcp.openSignInToContinue",
  "settings.mcp.finishSignInInBrowser",
  "settings.mcp.finishingConnection",
  "settings.mcp.activatingTools",
  "settings.mcp.connected",
  "settings.mcp.connectionFailed",
  "settings.mcp.connectionCancelled",
  "settings.mcp.reloadFailed",
  "settings.mcp.oauthFailed",
  "settings.skills.views",
  "settings.skills.installedTab",
  "settings.skills.discoverTab",
  "settings.skills.customGroup",
  "settings.skills.builtinGroup",
  "settings.skills.otherGroup",
  "settings.skills.searchInstalled",
  "settings.skills.filterAll",
  "settings.skills.filterEnabled",
  "settings.skills.filterDisabled",
  "settings.skills.noMatching",
  "settings.skills.statusDisabled",
  "settings.skills.statusEnabled",
  "settings.skills.statusNeedsSetup",
  "settings.skills.showLess",
  "settings.skills.showMore",
  "settings.skills.enabledControl",
  "settings.skills.enabledDescription",
  "settings.skills.enableSkill",
  "settings.skills.disableSkill",
  "settings.skills.updateFailed",
  "settings.skills.deleteTitle",
  "settings.skills.deleteDescription",
  "settings.skills.deleteAction",
  "settings.skills.deleteFailed",
  "settings.skills.deleteConfirmTitle",
  "settings.skills.deleteConfirmDescription",
  "settings.skills.deleteConfirmAction",
  "settings.skills.instructionsTitle",
  "settings.skills.setupRequired",
  "settings.skills.setupDescription",
  "settings.skills.copySetupCommand",
  "settings.skills.checkAgain",
  "settings.skills.marketplaceSearchFailed",
  "settings.skills.marketplaceInstallFailed",
  "settings.skills.marketplaceSearchPlaceholder",
  "settings.skills.marketplaceSearching",
  "settings.skills.marketplaceProviderFilter",
  "settings.skills.marketplaceProviderAll",
  "settings.skills.marketplaceTrendingTitle",
  "settings.skills.marketplaceTrendingDescription",
  "settings.skills.marketplaceViewAll",
  "settings.skills.marketplaceTrendingUnavailable",
  "settings.skills.marketplaceEmpty",
  "settings.skills.marketplaceConfirmTitle",
  "settings.skills.marketplaceConfirmDescription",
  "settings.skills.marketplaceConfirmInstall",
  "settings.skills.marketplaceOpen",
  "settings.skills.marketplaceOpenProvider",
  "settings.skills.marketplaceInstalls24h",
  "settings.skills.marketplaceInstalls",
  "settings.skills.marketplaceNpxRequired",
  "settings.skills.marketplaceInstalling",
  "settings.skills.marketplaceInstalled",
  "settings.skills.marketplaceInstall",
  "settings.skills.marketplaceNoTrend",
  "settings.skills.marketplaceTrendLabel",
  "settings.nanobotFeatures.disable",
  "settings.nanobotFeatures.ready",
  "settings.nanobotFeatures.missingDependency",
  "settings.nanobotFeatures.installConfirmTitle",
  "settings.nanobotFeatures.installConfirmDescription",
  "settings.nanobotFeatures.installConfirmAction",
  "settings.nanobotFeatures.channelDisabled",
  "settings.nanobotFeatures.notEnabled",
  "settings.sections.about",
  "settings.rows.theme",
  "settings.rows.language",
  "settings.rows.activityMode",
  "settings.rows.fileEditDisplay",
  "settings.rows.codeWrap",
  "settings.rows.brandLogos",
  "settings.rows.browserNotifications",
  "settings.rows.notificationReplyPreview",
  "settings.rows.notificationSound",
  "settings.rows.currentModel",
  "settings.rows.localServiceAccess",
  "settings.rows.webuiDefaultAccess",
  "settings.rows.contextWindow",
  "settings.help.theme",
  "settings.help.language",
  "settings.help.activityMode",
  "settings.help.fileEditDisplay",
  "settings.help.codeWrap",
  "settings.help.brandLogos",
  "settings.help.browserNotifications",
  "settings.help.notificationReplyPreview",
  "settings.nav.notifications",
  "settings.notifications.scope",
  "settings.notifications.intro",
  "settings.notifications.revoked",
  "settings.notifications.retry",
  "settings.notifications.statusOff",
  "settings.notifications.statusPermission",
  "settings.notifications.statusOn",
  "settings.notifications.statusBlocked",
  "settings.notifications.statusRevoked",
  "settings.notifications.statusUnavailable",
  "settings.notifications.statusWorker",
  "settings.notifications.statusBusy",
  "settings.notifications.statusError",
  "settings.notifications.test",
  "settings.notifications.testBody",
  "settings.notifications.insecure",
  "settings.notifications.unsupported",
  "settings.notifications.denied",
  "settings.notifications.dismissed",
  "settings.notifications.permissionFailed",
  "settings.notifications.workerUnavailable",
  "settings.notifications.displayFailed",
  "settings.notifications.submitted",
  "settings.notifications.completed",
  "settings.notifications.failed",
  "settings.notifications.interrupted",
  "settings.help.notificationSound",
  "settings.help.currentModel",
  "settings.help.localServiceAccess",
  "settings.help.webuiDefaultAccess",
  "settings.values.light",
  "settings.values.dark",
  "settings.values.collapsed",
  "settings.values.expanded",
  "settings.values.enabled",
  "settings.values.disabled",
  "settings.values.defaultPermission",
  "settings.values.fullAccess",
  "settings.values.configured",
  "settings.values.notConfigured",
  "settings.status.loading",
  "settings.status.unsaved",
  "settings.status.upToDate",
  "settings.actions.save",
  "settings.actions.saving",
  "settings.about.checking",
  "settings.about.checkForUpdates",
  "settings.about.upToDate",
  "settings.about.updateAvailable",
];
const LOCALIZED_WORKSPACE_COPY_KEYS = [
  "thread.composer.workspace.accessAria",
  "thread.composer.workspace.default",
  "thread.composer.workspace.full",
  "thread.composer.workspace.defaultDescription",
  "thread.composer.workspace.fullDescription",
  "errors.workspaceScopeRejected.title",
  "errors.workspaceScopeRejected.body",
];
const LOCALIZED_CHANNEL_SHELL_KEYS = [
  "settings.channels.advanced",
  "settings.channels.checkAndEnable",
  "settings.channels.checkConnection",
  "settings.channels.checkedAndEnabled",
  "settings.channels.checking",
  "settings.channels.checkOnly",
  "settings.channels.commandCopied",
  "settings.channels.commandCopyFailed",
  "settings.channels.configuredInstances",
  "settings.channels.connectPreview",
  "settings.channels.enabledOnly",
  "settings.channels.filterOff",
  "settings.channels.filterOn",
  "settings.channels.helperCopied",
  "settings.channels.helperCopyFailed",
  "settings.channels.hideSecret",
  "settings.channels.instanceConfigured",
  "settings.channels.instanceNeedsSetup",
  "settings.channels.managedByWebui",
  "settings.channels.optional",
  "settings.channels.providerPreset",
  "settings.channels.requiredSetup",
  "settings.channels.savedSecret",
  "settings.channels.savedSecretPlaceholder",
  "settings.channels.savedSettings",
  "settings.channels.saveSettings",
  "settings.channels.selectChannel",
  "settings.channels.showSecret",
  "settings.channels.toggleChannel",
  "settings.channels.toggleInstance",
  "settings.channels.validation.connected",
  "settings.channels.validation.configured",
  "settings.channels.validation.invalid",
  "settings.channels.validation.needs_setup",
  "settings.channels.validation.unsupported",
  "settings.channels.validationFailed",
];
const LOCALIZED_NEW_SURFACE_KEYS = [
  "chat.activity.running",
  "chat.activity.complete",
  "chat.activity.updated",
  "chat.activity.recovery",
  "chat.pin",
  "chat.unpin",
  "chat.rename",
  "chat.renameProjectTitle",
  "chat.renameProjectDescription",
  "chat.renameProjectPlaceholder",
  "chat.renameSave",
  "chat.archive",
  "chat.unarchive",
  "chat.groups.pinned",
  "chat.groups.projects",
  "chat.groups.today",
  "chat.groups.yesterday",
  "chat.groups.earlier",
  "chat.groups.archived",
  "workbench.tabAria",
  "workbench.panesInTab",
  "workbench.collapseTabGroup",
  "workbench.expandTabGroup",
  "workbench.dropPane",
  "workbench.createGroup",
  "workbench.moveTo",
  "workbench.renameGroupTitle",
  "workbench.renameGroupDescription",
  "workbench.renameGroupPlaceholder",
  "workbench.dissolveTab",
  "workbench.deleteConversations",
  "workbench.paneLimit",
  "workbench.paneActions",
  "workbench.detachPane",
  "workbench.composerAria",
  "thread.promptNavigator.railAria",
  "thread.composer.mentions.cliTitle",
  "thread.composer.mentions.mcpTitle",
  "message.openLink",
  "message.openAttachment",
  "message.skill",
  "settings.channels.connectionChecks",
  "settings.channels.open",
  "recovery.actionFailed",
  "recovery.interrupted",
  "recovery.completed",
  "recovery.failed",
  "recovery.failedHelp",
  "recovery.resuming",
  "recovery.review",
  "recovery.safeResume",
  "recovery.dismiss",
  "recovery.continue",
];
const ACCIDENTALLY_SPANISH_SETTINGS_KEYS = [
  "settings.help.provider",
  "settings.help.configPath",
  "settings.help.selectedPreset",
  "settings.help.maxResults",
  "settings.help.timeout",
  "settings.help.jinaReader",
  "settings.help.imageGeneration",
  "settings.help.imageProvider",
  "settings.help.imageProviderStatus",
  "settings.help.imageModel",
  "settings.help.defaultAspectRatio",
  "settings.help.timezone",
  "settings.help.securityManagedControls",
  "settings.help.selectedModelProvider",
  "settings.help.selectedModelValue",
  "settings.help.cliAppsCatalog",
  "settings.help.cliAppsFilter",
  "settings.help.logs",
  "settings.help.diagnostics",
  "settings.help.localServiceAccessNative",
  "settings.help.webuiDefaultAccessNative",
  "settings.status.savedRestart",
  "settings.status.restartAfterSaving",
  "settings.status.savedRestartApply",
  "settings.status.imageProviderRestart",
  "settings.status.hostRestartAfterSaving",
  "settings.status.hostRestartPending",
  "settings.status.hostApiUnavailable",
  "settings.status.logsOpened",
  "settings.status.logsOpenFailed",
  "settings.status.diagnosticsExported",
  "settings.status.diagnosticsExportFailed",
  "settings.image.missingCredential",
  "settings.oauth.signInHelp",
];
const INDEX_HTML = readFileSync(resolve(process.cwd(), "index.html"), "utf8")
  .replace("<!--startup-shell-->", renderToStaticMarkup(<StartupSkeleton />));
async function runPrebootLocale(storedLocale: string) {
  const preboot = new Window({
    url: "http://preboot.test",
    settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true },
  });
  try {
    preboot.localStorage.setItem(LOCALE_STORAGE_KEY, storedLocale);
    // Parse the shipped document and execute inline scripts in parser order.
    // External/module loading stays disabled: React must not repair the splash.
    preboot.document.write(INDEX_HTML);
    return {
      lang: preboot.document.documentElement.lang,
      boot: preboot.document.querySelector('[role="status"]')?.textContent.trim(),
      description: preboot.document.querySelector('meta[name="description"]')?.getAttribute("content"),
    };
  } finally {
    await preboot.happyDOM.close();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function flattenResource(value: unknown, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (!isRecord(value)) return out;
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isRecord(child)) {
      for (const [childPath, childValue] of flattenResource(child, path)) {
        out.set(childPath, childValue);
      }
    } else {
      out.set(path, child);
    }
  }
  return out;
}

function interpolationKeys(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return Array.from(value.matchAll(/{{\s*([\w.-]+)\s*}}/g))
    .map((match) => match[1])
    .sort();
}

describe("webui i18n", () => {
  it("localizes compaction states and reasons in every registered locale", async () => {
    for (const { code } of supportedLocales) {
      await setAppLanguage(code);
      const copy = resources[code].common.thread.compaction;
      const { container, rerender } = render(
        <ContextCompactionNotice compaction={{ id: "compact-1", phase: "started", announce: true }} />,
      );
      for (const phase of ["started", "succeeded", "failed", "cancelled"] as const) {
        rerender(<ContextCompactionNotice compaction={{
          id: "compact-1", phase, announce: true,
        }} />);
        const notice = container.querySelector("[data-context-compaction]");
        expect(copy[phase], `locale=${code} phase=${phase}`).toBeTruthy();
        expect(notice?.textContent, `locale=${code} phase=${phase}`).toBe(copy[phase]);
        expect(notice, `locale=${code} phase=${phase}`).toHaveAttribute("aria-busy", String(phase === "started"));
      }
      for (const reason of ["idle", "context_pressure", "manual", "provider_native"] as const) {
        for (const phase of ["started", "succeeded", "failed", "cancelled"] as const) {
          rerender(<ContextCompactionNotice compaction={{ id: "compact-1", reason, phase, announce: true }} />);
          const notice = container.querySelector("[data-context-compaction]");
          expect(copy.reasons[reason][phase], `locale=${code} reason=${reason} phase=${phase}`).toBeTruthy();
          expect(notice?.textContent, `locale=${code} reason=${reason} phase=${phase}`).toBe(copy.reasons[reason][phase]);
          expect(notice, `locale=${code} reason=${reason} phase=${phase}`).toHaveAttribute("aria-busy", String(phase === "started"));
        }
      }
      cleanup();
    }
  });

  it("localizes the preboot splash for every registered locale and normalizes Portuguese variants", async () => {
    for (const { code } of supportedLocales) {
      const result = await runPrebootLocale(code);
      const expected = resources[code].common.app;

      expect({ code, ...result }).toEqual({
        code,
        lang: code,
        boot: expected.loading.boot,
        description: expected.meta.description,
      });
    }

    const ptExpected = resources["pt-BR"].common.app;
    for (const locale of ["pt", "pt-PT"]) {
      expect(await runPrebootLocale(locale), `locale=${locale}`).toEqual({
        lang: "pt-BR",
        boot: ptExpected.loading.boot,
        description: ptExpected.meta.description,
      });
    }
  });

  it("resolves initial locale from browser or storage, falls back to English, and persists explicit selection", async () => {
    localStorage.removeItem(LOCALE_STORAGE_KEY);
    vi.stubGlobal("navigator", { languages: ["zh-CN"], language: "zh-CN" });
    try {
      expect(resolveInitialLocale()).toBe("zh-CN");
      localStorage.setItem(LOCALE_STORAGE_KEY, "fr");
      expect(resolveInitialLocale()).toBe("fr");
    } finally {
      vi.unstubAllGlobals();
    }

    localStorage.removeItem(LOCALE_STORAGE_KEY);
    vi.stubGlobal("navigator", { languages: ["de-DE"], language: "de-DE" });
    try {
      expect(resolveInitialLocale()).toBe("en");
    } finally {
      vi.unstubAllGlobals();
    }

    localStorage.removeItem(LOCALE_STORAGE_KEY);
    await setAppLanguage("en");
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en");
  });

  it("lists every language by native name and switches UI copy and document locale through LanguageSwitcher", async () => {
    const user = userEvent.setup();

    render(
      <>
        <LanguageSwitcher />
        <ThreadComposer onSend={vi.fn()} />
      </>,
    );

    expect(
      screen.getByPlaceholderText("Type / for commands, @ for chats or apps, $ for skills"),
    ).toBeInTheDocument();
    expect(document.documentElement.lang).toBe("en");

    await user.click(screen.getByRole("combobox", { name: "Change language" }));
    for (const { nativeLabel } of supportedLocales) {
      expect(screen.getByRole("option", { name: nativeLabel })).toBeInTheDocument();
    }

    await user.click(screen.getByRole("option", { name: /简体中文/i }));

    await waitFor(() => {
      expect(document.documentElement.lang).toBe("zh-CN");
    });
    expect(localStorage.getItem("nanobot.locale")).toBe("zh-CN");
    expect(screen.getByPlaceholderText("输入 / 查看命令，@ 引用会话或应用，$ 选择技能")).toBeInTheDocument();
  });

  it("updates composer aria label on language changes and localizes backend-provided slash commands", async () => {
    render(<ThreadComposer onSend={vi.fn()} />);

    await act(async () => {
      await setAppLanguage("ja");
    });
    expect(screen.getByLabelText("メッセージ入力欄")).toBeInTheDocument();

    cleanup();
    await act(async () => {
      await setAppLanguage("zh-CN");
    });

    render(
      <ThreadComposer
        onSend={vi.fn()}
        slashCommands={[{
          command: "/compact",
          title: "Compact context",
          description: "Compact this chat's context and continue the conversation.",
          icon: "archive",
          lifecycle: "side_channel",
          acceptsArgs: false,
        }]}
      />,
    );

    fireEvent.change(screen.getByLabelText("消息输入框"), {
      target: { value: "/co" },
    });

    expect(screen.getByRole("listbox", { name: "斜杠命令" })).toBeInTheDocument();
    const option = screen.getByRole("option", { name: /\/compact/ });
    expect(option).toHaveTextContent("/compact");
    expect(option).toHaveTextContent("压缩上下文");
    expect(option).toHaveTextContent("压缩上下文后继续对话");
  });

  it("keeps every locale aligned with English shape, localized chrome, slash hints, and settings navigation", () => {
    const english = flattenResource(resources.en.common);

    for (const [locale, resource] of Object.entries(resources)) {
      const common = resource.common;
      const slash = common.thread.composer.slash;
      expect(slash.badges.current, `locale=${locale}`).toBeTruthy();
      expect(slash.badges.recent, `locale=${locale}`).toBeTruthy();
      expect(slash.details.goalActive, `locale=${locale}`).toBeTruthy();
      expect(slash.details.goalReady, `locale=${locale}`).toBeTruthy();
      expect(slash.details.stopRunning, `locale=${locale}`).toBeTruthy();

      expect(common.app.system.restarting, `locale=${locale}`).toBeTruthy();
      expect(common.sidebar.settings, `locale=${locale}`).toBeTruthy();
      expect(common.chat.showMore, `locale=${locale}`).toBeTruthy();
      expect(common.settings.sidebar.title, `locale=${locale}`).toBeTruthy();
      expect(common.settings.backToChat, `locale=${locale}`).toBeTruthy();
      for (const key of SETTINGS_NAV_KEYS) {
        expect(common.settings.nav[key as keyof typeof common.settings.nav], `locale=${locale} nav=${key}`).toBeTruthy();
      }
      expect(common.settings.sections.about, `locale=${locale}`).toBeTruthy();
      expect(common.settings.rows.theme, `locale=${locale}`).toBeTruthy();
      expect(common.settings.status.loading, `locale=${locale}`).toBeTruthy();
      expect(common.settings.actions.save, `locale=${locale}`).toBeTruthy();
      expect(common.settings.actions.edit, `locale=${locale}`).toBeTruthy();
      expect(common.settings.byok.configured, `locale=${locale}`).toBeTruthy();
      expect(common.settings.byok.configuredSection, `locale=${locale}`).toBeTruthy();
      expect(common.settings.byok.showMore, `locale=${locale}`).toBeTruthy();
      expect(common.settings.byok.apiKeyRequired, `locale=${locale}`).toBeTruthy();
      expect(common.settings.byok.showApiKey, `locale=${locale}`).toBeTruthy();
      expect(common.settings.byok.hideApiKey, `locale=${locale}`).toBeTruthy();
      expect(common.settings.byok.configuredKeyHint, `locale=${locale}`).toBeTruthy();
      expect(common.settings.about.version, `locale=${locale}`).toBeTruthy();
      expect(common.settings.about.checkForUpdates, `locale=${locale}`).toBeTruthy();
      expect(common.settings.about.updateAvailable, `locale=${locale}`).toContain("{{version}}");

      if (locale === "en") continue;
      const reference = new Map(english);
      // i18next requests a distinct form at count 2 in Hebrew, even for nouns
      // whose dual and general plural are written alike.
      if (new Intl.PluralRules(locale).select(2) === "two") {
        for (const [key, value] of english) {
          if (key.endsWith("_other")) reference.set(key.replace(/_other$/, "_two"), value);
        }
      }
      const current = flattenResource(common);
      const missing = Array.from(reference.keys()).filter((key) => !current.has(key));
      const extra = Array.from(current.keys()).filter((key) => !reference.has(key));
      const interpolationMismatches = Array.from(reference.entries())
        .filter(([key]) => current.has(key))
        .filter(([key, value]) =>
          interpolationKeys(value).join(",") !== interpolationKeys(current.get(key)).join(",")
        )
        .map(([key]) => key);

      expect({ locale, missing, extra, interpolationMismatches }).toEqual({
        locale,
        missing: [],
        extra: [],
        interpolationMismatches: [],
      });

      const leaked = [
        ...LOCALIZED_SETTINGS_COPY_KEYS,
        ...LOCALIZED_WORKSPACE_COPY_KEYS,
        ...LOCALIZED_CHANNEL_SHELL_KEYS,
        ...LOCALIZED_NEW_SURFACE_KEYS,
      ].filter(
        // “Notifications” is also the native French label.
        (key) => current.get(key) === english.get(key)
          && !(locale === "fr" && key === "settings.nav.notifications"),
      );

      expect({ locale, leaked }).toEqual({ locale, leaked: [] });
    }
  });

  it("preserves locale-specific copy for zh-CN, pt-BR, and prevents Spanish leakage in id/vi", () => {
    const zhSettings = resources["zh-CN"].common.settings;
    expect(zhSettings.nav.browser).toBe("网络");
    expect(zhSettings.sections.webSearch).toBe("网络搜索");
    expect(zhSettings.byok.tabs.webSearch).toBe("网络搜索");
    expect(zhSettings.overview.webSearch).toBe("网络搜索");
    expect(zhSettings.overview.workspace).toBe("工作目录");
    expect(zhSettings.skills.installedTab).toBe("已安装");
    expect(zhSettings.skills.discoverTab).toBe("技能市场");
    expect(zhSettings.skills.marketplaceProviderFilter).toBe("技能来源");
    expect(zhSettings.skills.marketplaceProviderAll).toBe("全部");
    expect(zhSettings.skills.marketplaceSearchPlaceholder).toBe("搜索技能");
    expect(zhSettings.skills.marketplaceTrendingTitle).toBe("热门技能");

    const zhWorkbench = resources["zh-CN"].common.workbench;
    expect(zhWorkbench.tabAria).toBe("分组：{{title}}");
    expect(zhWorkbench.createGroup).toBe("创建分组");
    expect(zhWorkbench.renameGroupTitle).toBe("分组改名");
    expect(zhWorkbench.renameGroupDescription).toBe("为这个分组命名。");
    expect(zhWorkbench.renameGroupPlaceholder).toBe("分组名称");
    expect(zhWorkbench.moveTo).toBe("移动到");
    expect(zhWorkbench.detachPane).toBe("移出");

    const spanish = flattenResource(resources.es.common);
    for (const locale of ["id", "vi"] as const) {
      const current = flattenResource(resources[locale].common);
      const copied = ACCIDENTALLY_SPANISH_SETTINGS_KEYS.filter(
        (key) => current.get(key) === spanish.get(key),
      );
      expect({ locale, copied }).toEqual({ locale, copied: [] });
    }

    const ptSettings = resources["pt-BR"].common.settings;
    const ptSidebar = resources["pt-BR"].common.sidebar;
    const ptChat = resources["pt-BR"].common.chat;
    expect(ptSidebar.settings).toBe("Configurações");
    expect(ptChat.newChat).toBe("Novo tópico");
    expect(ptSettings.nav.browser).toBe("Web");
    expect(ptSettings.sections.webSearch).toBe("Busca na web");
    expect(ptSettings.byok.tabs.webSearch).toBe("Busca na web");
    expect(ptSettings.overview.webSearch).toBe("Busca na web");
    expect(ptSettings.overview.workspace).toBe("Diretório de trabalho");
  });
});
