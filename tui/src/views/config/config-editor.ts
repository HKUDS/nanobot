import {
  BoxRenderable,
  RGBA,
  ScrollBoxRenderable,
  TextareaRenderable,
  TextAttributes,
  TextRenderable,
  decodePasteBytes,
  stripAnsiSequences,
  type CliRenderer,
  type ColorInput,
  type KeyEvent,
  type PasteEvent,
} from "@opentui/core"

import {
  decodeSettingsPayload,
  type ChannelFeatureInfo,
  type ChannelValidationResult,
  type OAuthAccessStatus,
  type OAuthAuthorizationFlow,
  type ProviderModelItem,
  type ProviderModelsResult,
  type SettingsModelPreset,
  type SettingsPayloadSnapshot,
  type SettingsProvider,
} from "../../client"
import { isLoopbackUrl } from "../../platform/setup-callback"
import { hideScrollbars } from "../../rendering/scrollbox"
import {
  applySelectedModelToPresetDraft,
  buildChannelSubmitValues,
  buildCustomProviderCreatePayload,
  buildPresetMutationPayload,
  buildProviderTestPayload,
  buildProviderUpdatePayload,
  channelDraftFromFeature,
  createNewPresetDraft,
  emptyCustomProviderDraft,
  presetDraftFromExisting,
  providerDraftFromRow,
  providerEndpointError,
} from "./drafts"
import { configColumns } from "./grid"
import { PAGE_SIZE, type ConfigPageController } from "./pages/context"
import {
  buildCustomProviderRows,
  buildHomeRows,
  buildModelsRows,
  buildProvidersRows,
  buildSetupConnectRows,
  buildSetupDoneRows,
  buildSetupModelRows,
  buildSetupPresetRows,
  buildSetupProviderRows,
} from "./pages/models-providers"
import {
  buildCapabilitiesRows,
  buildChannelDetailRows,
  buildChannelsRows,
  buildRuntimeGroupRows,
  buildRuntimeRows,
  buildSearchRows,
} from "./pages/system-hubs"
import {
  DEFERRED_MODEL_LIST_PROVIDERS,
  decodeModelProbeResult,
  decodeOAuthAuthorization,
  decodeProviderConnectionTest,
  oauthStatusFromCatalog,
  providerTestNotice,
} from "./provider-catalog"
import {
  RUNTIME_GROUPS,
  parseRuntimeFieldInput,
  runtimeFieldInitialInput,
  type RuntimeFieldSpec,
} from "./runtime-fields"
import type {
  ChannelDraft,
  ConfigEditorOptions,
  ConfigEditorTheme,
  ConfigPage,
  ConfigRow,
  InputSession,
  PresetDraft,
  ProviderDraft,
  ProviderGroupKind,
  ProviderTestNotice,
  RowTone,
  SetupContext,
} from "./types"

const OAUTH_POLL_INTERVAL_MS = 1_500
const PROVIDER_TEST_LABEL = "Testing connection…"

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Full-screen WebUI-native configuration & guided onboarding overlay shared by
 * `/config`, `nanobot agent` (first run / `--open config`), and `nanobot onboard --wizard`.
 */
export class ConfigEditor implements ConfigPageController {
  readonly root: BoxRenderable
  private readonly header: TextRenderable
  private readonly intro: TextRenderable
  private readonly filterInput: TextareaRenderable
  private readonly scroll: ScrollBoxRenderable
  private readonly editorFrame: BoxRenderable
  private readonly editorLabel: TextRenderable
  private readonly editorInput: TextareaRenderable
  private readonly secretInput: TextRenderable
  private readonly feedback: TextRenderable
  private readonly detail: TextRenderable
  private readonly footer: TextRenderable

  settings: SettingsPayloadSnapshot | null = null
  channels: ChannelFeatureInfo[] = []
  channelsLoaded = false
  busyLabel: string | null = null

  private rows: ConfigRow[] = []
  private selected = 0
  private page: ConfigPage = "home"
  runtimeGroupId = RUNTIME_GROUPS[0]!.id
  searchQuery = ""
  private searchReturnPage: ConfigPage = "home"

  private loading = false
  private waitingForGateway = false
  private onboarding = false
  private destroyed = false
  private terminalWidth = 80
  private generation = 0
  private probeGeneration = 0
  private modelsGeneration = 0

  private feedbackTone: RowTone = "muted"
  confirmActionKey: string | null = null
  private activeInput: InputSession | null = null
  private secretBuffer = ""
  private inputSubmitting = false

  // Guided setup & Models/Providers state
  setupContext: SetupContext = { fromQuickStart: false, returnPage: "home" }
  providerGroupFilter: ProviderGroupKind | "all" = "account"
  providerQuery = ""
  providerOffset = 0
  activeProviderName = ""
  providerDraft: ProviderDraft | null = null
  providerTestNotice: ProviderTestNotice | null = null

  presetDraft: PresetDraft | null = null
  savedPresetName = ""
  savedPresetIsPrimary = true
  modelQuery = ""
  modelOffset = 0
  modelCatalog: ProviderModelsResult | null = null
  modelCatalogLoading = false
  selectedModelInfo: ProviderModelItem | null = null
  probeNotice: { ok: boolean; text: string } | null = null
  sandboxCheckNotice: { ok: boolean; text: string } | null = null

  // OAuth live account checks & login flow state
  oauthAccess = new Map<string, OAuthAccessStatus>()
  private oauthCheckSeq = new Map<string, number>()
  oauthFlow: OAuthAuthorizationFlow | null = null
  private oauthPollTimer: ReturnType<typeof setTimeout> | null = null
  private oauthPollInFlight = false
  oauthManualHelp = false
  oauthSubmitted = false
  private stopCallbackListener: (() => void) | null = null
  private pendingCallbackUrl: { flowId: string; provider: string; url: string } | null = null

  // Channel detail state
  activeChannelName = ""
  channelDraft: ChannelDraft | null = null
  channelValidation: ChannelValidationResult | null = null

  constructor(
    private readonly renderer: CliRenderer,
    private theme: ConfigEditorTheme,
    private readonly options: ConfigEditorOptions,
  ) {
    this.root = new BoxRenderable(renderer, {
      id: "nanobot-tui-config-editor",
      position: "absolute",
      top: 0,
      left: 0,
      width: "100%",
      height: "100%",
      zIndex: 120,
      flexDirection: "column",
      padding: 1,
      backgroundColor: RGBA.defaultBackground(),
      visible: false,
    })
    this.header = new TextRenderable(renderer, {
      id: "nanobot-tui-config-header",
      content: "Configuration",
      width: "100%",
      height: 1,
      flexShrink: 0,
      fg: theme.text,
      attributes: TextAttributes.BOLD,
      selectable: false,
    })
    this.intro = new TextRenderable(renderer, {
      id: "nanobot-tui-config-intro",
      content: "",
      width: "100%",
      height: 2,
      flexShrink: 0,
      fg: theme.muted,
      wrapMode: "word",
      selectable: false,
    })
    this.filterInput = new TextareaRenderable(renderer, {
      id: "nanobot-tui-config-filter",
      width: "100%",
      height: 1,
      flexShrink: 0,
      visible: false,
      placeholder: "Type to search…",
      placeholderColor: theme.faint,
      textColor: theme.text,
      focusedTextColor: theme.text,
      backgroundColor: RGBA.defaultBackground(),
      focusedBackgroundColor: RGBA.defaultBackground(),
      onContentChange: () => this.onFilterChanged(),
    })
    this.scroll = new ScrollBoxRenderable(renderer, {
      id: "nanobot-tui-config-scroll",
      width: "100%",
      minHeight: 0,
      flexGrow: 1,
      scrollX: false,
      scrollY: true,
      viewportCulling: true,
      contentOptions: { flexDirection: "column", paddingTop: 1, paddingBottom: 1 },
      verticalScrollbarOptions: { visible: false },
      horizontalScrollbarOptions: { visible: false },
    })
    hideScrollbars(this.scroll)

    this.editorFrame = new BoxRenderable(renderer, {
      id: "nanobot-tui-config-input-frame",
      width: "100%",
      minHeight: 3,
      maxHeight: 9,
      flexShrink: 0,
      flexDirection: "column",
      border: ["left"],
      borderColor: theme.accent,
      paddingLeft: 1,
      paddingRight: 1,
      backgroundColor: RGBA.defaultBackground(),
      visible: false,
    })
    this.editorLabel = new TextRenderable(renderer, {
      id: "nanobot-tui-config-input-label",
      content: "",
      width: "100%",
      height: 1,
      flexShrink: 0,
      fg: theme.accent,
      attributes: TextAttributes.BOLD,
      selectable: false,
    })
    this.editorInput = new TextareaRenderable(renderer, {
      id: "nanobot-tui-config-input",
      width: "100%",
      minHeight: 1,
      maxHeight: 6,
      wrapMode: "word",
      textColor: theme.text,
      focusedTextColor: theme.text,
      backgroundColor: RGBA.defaultBackground(),
      focusedBackgroundColor: RGBA.defaultBackground(),
      cursorColor: theme.accent,
      showCursor: true,
      keyBindings: [
        { name: "return", shift: true, action: "newline" },
        { name: "kpenter", shift: true, action: "newline" },
        { name: "return", action: "submit" },
        { name: "kpenter", action: "submit" },
        { name: "return", ctrl: true, action: "submit" },
      ],
      onSubmit: () => void this.commitInput(),
    })
    this.secretInput = new TextRenderable(renderer, {
      id: "nanobot-tui-config-secret",
      content: "",
      width: "100%",
      height: 1,
      flexShrink: 0,
      fg: theme.text,
      visible: false,
      selectable: false,
    })
    this.editorFrame.add(this.editorLabel)
    this.editorFrame.add(this.editorInput)
    this.editorFrame.add(this.secretInput)

    this.feedback = new TextRenderable(renderer, {
      id: "nanobot-tui-config-feedback",
      content: "",
      width: "100%",
      height: 1,
      flexShrink: 0,
      fg: theme.muted,
      selectable: false,
    })
    this.detail = new TextRenderable(renderer, {
      id: "nanobot-tui-config-detail",
      content: "",
      width: "100%",
      height: 2,
      flexShrink: 0,
      fg: theme.faint,
      wrapMode: "word",
      selectable: false,
    })
    this.footer = new TextRenderable(renderer, {
      id: "nanobot-tui-config-footer",
      content: "",
      width: "100%",
      height: 1,
      flexShrink: 0,
      fg: theme.faint,
      selectable: false,
    })

    this.root.add(this.header)
    this.root.add(this.intro)
    this.root.add(this.filterInput)
    this.root.add(this.scroll)
    this.root.add(this.editorFrame)
    this.root.add(this.feedback)
    this.root.add(this.detail)
    this.root.add(this.footer)
  }

  get visible(): boolean {
    return this.root.visible
  }

  setTheme(theme: ConfigEditorTheme): void {
    this.theme = theme
    this.header.fg = theme.text
    this.intro.fg = theme.muted
    this.filterInput.textColor = theme.text
    this.filterInput.focusedTextColor = theme.text
    this.filterInput.placeholderColor = theme.faint
    this.editorFrame.borderColor = theme.accent
    this.editorLabel.fg = theme.accent
    this.editorInput.textColor = theme.text
    this.editorInput.focusedTextColor = theme.text
    this.editorInput.cursorColor = theme.accent
    this.secretInput.fg = theme.text
    this.detail.fg = theme.faint
    this.footer.fg = theme.faint
    this.applyFeedbackColor()
    if (this.visible) this.renderAll()
  }

  resize(width: number): void {
    this.terminalWidth = Math.max(24, width)
    if (this.visible) this.renderAll()
  }

  showWaitingForGateway(): void {
    if (this.destroyed) return
    this.onboarding = true
    this.waitingForGateway = true
    this.loading = true
    this.root.visible = true
    this.options.onVisibilityChange?.(true)
    this.setFeedback("Starting local gateway…", "muted")
    this.rebuildAndRender()
  }

  updateConnectionStatus(message: string): void {
    if (!this.visible || !this.waitingForGateway) return
    this.setFeedback(message || "Connecting to gateway…", "muted")
    this.renderAll()
  }

  async open(onboarding = false): Promise<void> {
    if (this.destroyed) return
    this.onboarding = onboarding
    this.waitingForGateway = false
    this.root.visible = true
    this.options.onVisibilityChange?.(true)
    this.closeTextInput(false)
    this.cancelOAuthFlow()
    this.confirmActionKey = null
    this.page = "home"
    this.selected = 0
    this.setFeedback("Loading configuration…", "muted")
    await this.loadAll()
  }

  close(): void {
    if (!this.root.visible) return
    this.closeTextInput(false)
    this.cancelOAuthFlow()
    this.confirmActionKey = null
    this.waitingForGateway = false
    this.root.visible = false
    this.options.onVisibilityChange?.(false)
  }

  destroy(): void {
    this.destroyed = true
    this.generation += 1
    this.probeGeneration += 1
    this.modelsGeneration += 1
    this.cancelOAuthFlow()
    this.closeTextInput(false)
    this.root.visible = false
  }

  handlePaste(event: PasteEvent): boolean {
    if (!this.visible || !this.activeInput || !this.activeInput.secret) return false
    const raw = stripAnsiSequences(decodePasteBytes(event.bytes)).replace(/[\r\n]+/g, "")
    if (!raw) return true
    this.secretBuffer += raw
    this.updateSecretDisplay()
    event.preventDefault()
    return true
  }

  handleKey(key: KeyEvent): boolean {
    if (!this.visible) return false
    if (this.waitingForGateway) {
      if (key.name === "escape") {
        this.close()
        key.preventDefault()
        return true
      }
      return true
    }

    if (this.activeInput) {
      return this.handleInputKey(key)
    }

    const filterFocused = this.filterInput.visible && this.filterInput.focused
    if (key.name === "escape") {
      key.preventDefault()
      this.handleEscape()
      return true
    }
    if (key.ctrl && key.name === "s") {
      key.preventDefault()
      void this.handleSaveShortcut()
      return true
    }
    if (key.name === "up" || (key.ctrl && key.name === "p")) {
      key.preventDefault()
      this.moveSelection(-1)
      return true
    }
    if (key.name === "down" || (key.ctrl && key.name === "n")) {
      key.preventDefault()
      this.moveSelection(1)
      return true
    }
    if (key.name === "pageup") {
      key.preventDefault()
      this.moveSelection(-PAGE_SIZE)
      return true
    }
    if (key.name === "pagedown") {
      key.preventDefault()
      this.moveSelection(PAGE_SIZE)
      return true
    }
    if (key.name === "home" && !filterFocused) {
      key.preventDefault()
      this.selectFirstInteractive()
      return true
    }
    if (key.name === "end" && !filterFocused) {
      key.preventDefault()
      this.selectLastInteractive()
      return true
    }
    if (key.name === "return" || key.name === "kpenter") {
      key.preventDefault()
      this.activateSelected()
      return true
    }

    // When filter box is active, let printable typing / backspace flow into it.
    if (filterFocused) {
      if (key.name === "tab") {
        key.preventDefault()
        this.filterInput.blur()
        this.renderFooter()
        return true
      }
      return false
    }

    if (key.name === "space") {
      key.preventDefault()
      this.activateSelected()
      return true
    }
    if (key.name === "left" || key.name === "right") {
      const row = this.rows[this.selected]
      if (row?.kind === "action" && row.onLeftRight) {
        key.preventDefault()
        row.onLeftRight(key.name === "left" ? -1 : 1)
        return true
      }
      return true
    }
    if (key.name === "delete" || key.name === "backspace") {
      const row = this.rows[this.selected]
      if (row?.kind === "action" && row.onDelete) {
        key.preventDefault()
        row.onDelete()
        return true
      }
      return true
    }
    if (key.sequence === "/" && !key.ctrl && !key.meta) {
      key.preventDefault()
      this.openGlobalSearch()
      return true
    }
    if (!key.ctrl && !key.meta && key.sequence && key.sequence.length === 1) {
      if (this.filterInput.visible && key.sequence !== " ") {
        this.filterInput.focus()
        this.renderFooter()
        return false
      }
      const row = this.rows[this.selected]
      if (row?.kind === "action" && row.onShortcut?.(key.sequence.toLowerCase())) {
        key.preventDefault()
        return true
      }
    }
    return true
  }

  // ---------------------------------------------------------------------------
  // Data loading & live refresh (100% WebUI-native gateway endpoints)
  // ---------------------------------------------------------------------------

  async loadAll(): Promise<void> {
    const gen = ++this.generation
    this.loading = true
    this.rebuildAndRender()
    try {
      const settings = await this.options.loadSettings()
      if (this.destroyed || gen !== this.generation) return
      this.applySettings(settings)
      this.loading = false
      this.selected = 0
      this.setFeedback("", "muted")
      this.rebuildAndRender()
      // Verify configured OAuth accounts in the background via the WebUI model catalog.
      this.checkOAuthAccounts()
    } catch (error) {
      if (this.destroyed || gen !== this.generation) return
      this.loading = false
      this.setFeedback(`Could not load configuration: ${errorMessage(error)}`, "error")
      this.rebuildAndRender()
    }
  }

  async refreshSettings(notify = true): Promise<SettingsPayloadSnapshot | null> {
    try {
      const settings = await this.options.loadSettings()
      if (this.destroyed) return null
      this.applySettings(settings, notify)
      return settings
    } catch (error) {
      if (!this.destroyed) this.setFeedback(`Refresh failed: ${errorMessage(error)}`, "error")
      return null
    }
  }

  private applySettings(settings: SettingsPayloadSnapshot, notify = false): void {
    this.settings = settings
    if (notify) this.options.onSettingsUpdated?.(settings)
  }

  async loadChannels(force = false): Promise<void> {
    if (this.channelsLoaded && !force) return
    const gen = this.generation
    this.busyLabel = "Loading channels…"
    this.renderAll()
    try {
      const channels = await this.options.loadChannels()
      if (this.destroyed || gen !== this.generation) return
      this.channels = channels.filter((ch) => ch.settingsVisible)
      this.channelsLoaded = true
    } catch (error) {
      if (!this.destroyed) this.setFeedback(`Could not load channels: ${errorMessage(error)}`, "error")
    } finally {
      if (!this.destroyed) {
        this.busyLabel = null
        this.rebuildAndRender()
      }
    }
  }

  checkOAuthAccounts(onlyProvider?: string, forceIndicator = false): void {
    const settings = this.settings
    if (!settings) return
    const targets = settings.providers.filter((provider) => {
      if (provider.authType !== "oauth") return false
      if (onlyProvider && provider.name !== onlyProvider) return false
      return provider.configured || provider.oauthExpiresAt !== null
    })
    let changed = false
    for (const provider of targets) {
      const seq = (this.oauthCheckSeq.get(provider.name) ?? 0) + 1
      this.oauthCheckSeq.set(provider.name, seq)
      const gen = this.generation
      if (forceIndicator || !this.oauthAccess.has(provider.name)) {
        this.oauthAccess.set(provider.name, "checking")
        changed = true
      }
      void this.options
        .loadProviderModels(provider.name, true)
        .then((result) => {
          if (this.destroyed || gen !== this.generation || this.oauthCheckSeq.get(provider.name) !== seq) {
            return
          }
          this.oauthAccess.set(provider.name, oauthStatusFromCatalog(result))
          if (this.visible) this.rebuildAndRender()
        })
        .catch(() => {
          if (this.destroyed || gen !== this.generation || this.oauthCheckSeq.get(provider.name) !== seq) {
            return
          }
          this.oauthAccess.set(provider.name, "error")
          if (this.visible) this.rebuildAndRender()
        })
    }
    if (changed && this.visible) this.rebuildAndRender()
  }

  async loadModelsForProvider(providerName: string, refresh = false): Promise<void> {
    const reqGen = ++this.modelsGeneration
    this.modelCatalogLoading = true
    if (refresh) this.modelCatalog = null
    this.rebuildAndRender()
    try {
      const result = await this.options.loadProviderModels(providerName, refresh)
      if (this.destroyed || reqGen !== this.modelsGeneration) return
      if (this.findProvider(providerName)?.authType === "oauth") {
        this.oauthAccess.set(providerName, oauthStatusFromCatalog(result))
      }
      this.modelCatalog = result
      this.modelCatalogLoading = false
      this.selected = 0
      this.rebuildAndRender()
    } catch (error) {
      if (this.destroyed || reqGen !== this.modelsGeneration) return
      this.modelCatalogLoading = false
      this.modelCatalog = {
        status: "error",
        source: null,
        errorKind: "unavailable",
        models: [],
        message: errorMessage(error),
      }
      this.rebuildAndRender()
    }
  }

  // ---------------------------------------------------------------------------
  // Navigation & filter state
  // ---------------------------------------------------------------------------

  navigate(page: ConfigPage, options: { resetSelection?: boolean; clearFeedback?: boolean } = {}): void {
    this.confirmActionKey = null
    if (page !== "setup-connect") this.cancelOAuthFlow()
    this.page = page
    if (options.resetSelection !== false) this.selected = 0
    if (options.clearFeedback !== false) this.setFeedback("", "muted")
    this.syncFilterVisibility()
    this.rebuildAndRender()
  }

  resetSelection(): void {
    this.selected = 0
  }

  private syncFilterVisibility(): void {
    const showFilter = !this.activeInput && (
      this.page === "setup-provider" || this.page === "setup-model" || this.page === "search"
    )
    this.filterInput.visible = showFilter
    if (showFilter) {
      const expected = this.page === "setup-provider"
        ? this.providerQuery
        : this.page === "setup-model"
          ? this.modelQuery
          : this.searchQuery
      if (this.filterInput.plainText !== expected) {
        this.filterInput.setText(expected)
        this.filterInput.cursorOffset = expected.length
      }
      this.filterInput.placeholder = this.page === "setup-provider"
        ? "Search providers (e.g. openai, claude, 智谱, 千问, ollama)…"
        : this.page === "setup-model"
          ? "Search models or press Enter on manual entry…"
          : "Search settings, hubs, sandbox, proxy, gateway…"
      this.filterInput.focus()
    } else {
      this.filterInput.blur()
    }
  }

  private onFilterChanged(): void {
    if (!this.filterInput.visible || this.activeInput) return
    const raw = this.filterInput.plainText
    const next = raw.replace(/[\r\n]+/g, " ")
    if (next !== raw) {
      this.filterInput.setText(next)
      this.filterInput.cursorOffset = next.length
    }
    if (this.page === "setup-provider") {
      this.providerQuery = next
      this.providerOffset = 0
    } else if (this.page === "setup-model") {
      this.modelQuery = next
      this.modelOffset = 0
      const provider = this.findProvider(this.presetDraft?.provider ?? this.activeProviderName)
      if (
        provider
        && DEFERRED_MODEL_LIST_PROVIDERS.has(provider.name)
        && next.trim().length >= 2
        && !this.modelCatalog
        && !this.modelCatalogLoading
      ) {
        void this.loadModelsForProvider(provider.name, false)
      }
    } else if (this.page === "search") {
      this.searchQuery = next
    }
    this.selected = 0
    this.rebuildAndRender()
  }

  handleEscape(): void {
    // Allow cancelling slow non-mutating probes/checks immediately on Esc.
    if (this.busyLabel && (this.busyLabel.includes("Testing") || this.busyLabel.includes("Checking"))) {
      this.probeGeneration += 1
      this.busyLabel = null
      this.setFeedback("Cancelled.", "muted")
      this.rebuildAndRender()
      return
    }
    if (this.oauthFlow) {
      this.cancelOAuthFlow()
      this.selected = 0
      this.setFeedback("Sign-in cancelled.", "muted")
      this.rebuildAndRender()
      return
    }
    switch (this.page) {
      case "home":
        this.close()
        return
      case "models":
      case "providers":
      case "channels":
      case "capabilities":
      case "runtime":
        this.navigate("home")
        return
      case "channel-detail":
        this.channelDraft = null
        this.channelValidation = null
        this.navigate("channels")
        return
      case "runtime-group":
        this.navigate("runtime")
        return
      case "search":
        this.navigate(this.searchReturnPage)
        return
      case "setup-provider":
        this.navigate(this.setupContext.returnPage)
        return
      case "setup-custom-provider":
        this.providerDraft = null
        this.providerTestNotice = null
        this.navigate(this.setupContext.returnPage)
        return
      case "setup-connect": {
        const wasCustom = this.findProvider(this.activeProviderName)?.isCustom === true
        this.providerDraft = null
        this.providerTestNotice = null
        this.navigate(this.setupContext.fromQuickStart && !wasCustom ? "setup-provider" : this.setupContext.returnPage)
        return
      }
      case "setup-model":
        this.modelsGeneration += 1
        this.modelCatalogLoading = false
        this.navigate("setup-preset")
        return
      case "setup-preset": {
        const wasCustom = this.findProvider(this.activeProviderName)?.isCustom === true
        this.presetDraft = null
        this.navigate(this.setupContext.fromQuickStart && !wasCustom ? "setup-connect" : this.setupContext.returnPage)
        return
      }
      case "setup-done":
        this.navigate("home")
        return
    }
  }

  private async handleSaveShortcut(): Promise<void> {
    if (this.busyLabel) return
    if (this.page === "setup-connect") {
      await this.saveCurrentProvider()
    } else if (this.page === "setup-custom-provider") {
      await this.saveCustomProvider()
    } else if (this.page === "setup-preset") {
      await this.saveCurrentPreset()
    } else if (this.page === "channel-detail") {
      await this.saveChannel(true)
    } else {
      this.setFeedback("Changes in this view save automatically.", "muted")
      this.renderAll()
    }
  }

  private openGlobalSearch(): void {
    this.searchReturnPage = this.page === "search" ? this.searchReturnPage : this.page
    this.searchQuery = ""
    this.navigate("search")
  }

  // ---------------------------------------------------------------------------
  // Row dispatch & shared helpers
  // ---------------------------------------------------------------------------

  findProvider(name: string): SettingsProvider | null {
    return this.settings?.providers.find((provider) => provider.name === name) ?? null
  }

  activeConfiguredProvider(): SettingsProvider | null {
    const settings = this.settings
    if (!settings) return null
    const primaryName = settings.modelCallOrder[0] ?? settings.agent.modelPreset
    const primaryPreset = settings.modelPresets.find((p) => !p.isDefault && p.name === primaryName)
    const providerKey = primaryPreset?.resolvedProvider
      || primaryPreset?.provider
      || settings.agent.resolvedProvider
      || settings.agent.provider
    const found = this.findProvider(providerKey)
    if (found?.configured) return found
    return settings.providers.find((p) => p.configured && p.modelSelectable) ?? null
  }

  private buildRows(): ConfigRow[] {
    if (this.waitingForGateway) {
      return [{
        kind: "action",
        id: "waiting-cancel",
        label: "Exit",
        value: "Esc / Ctrl+C",
        tone: "muted",
        description: "Waiting for the local gateway to become ready.",
        run: () => this.close(),
      }]
    }
    if (this.loading && !this.settings) {
      return [{
        kind: "action",
        id: "loading-close",
        label: "Cancel",
        value: "Esc",
        tone: "muted",
        description: "Loading configuration from the gateway…",
        run: () => this.close(),
      }]
    }
    switch (this.page) {
      case "home": return buildHomeRows(this)
      case "models": return buildModelsRows(this)
      case "providers": return buildProvidersRows(this)
      case "setup-provider": return buildSetupProviderRows(this)
      case "setup-connect": return buildSetupConnectRows(this)
      case "setup-custom-provider": return buildCustomProviderRows(this)
      case "setup-preset": return buildSetupPresetRows(this)
      case "setup-model": return buildSetupModelRows(this)
      case "setup-done": return buildSetupDoneRows(this)
      case "channels": return buildChannelsRows(this)
      case "channel-detail": return buildChannelDetailRows(this)
      case "capabilities": return buildCapabilitiesRows(this)
      case "runtime": return buildRuntimeRows(this)
      case "runtime-group": return buildRuntimeGroupRows(this)
      case "search": return buildSearchRows(this)
    }
  }

  jsonDraftRow(id: string, label: string, current: string, assign: (value: string) => void): ConfigRow {
    const trimmed = current.trim()
    return {
      kind: "action",
      id,
      label,
      value: trimmed ? "Configured (JSON)" : "(none)",
      description: "Edit a JSON object (Shift+Enter for newline, Enter to apply; leave empty to clear).",
      run: () => this.openTextInput({
        label,
        hint: "JSON object   Shift+Enter newline   Enter apply   Esc cancel",
        secret: false,
        initialValue: current,
        onSubmit: (val) => {
          const text = val.trim()
          if (!text) { assign(""); return null }
          try {
            const parsed: unknown = JSON.parse(text)
            if (!isRecord(parsed)) return "Must be a JSON object."
            assign(JSON.stringify(parsed, null, 2))
            return null
          } catch (err) {
            return err instanceof Error ? `Invalid JSON: ${err.message}` : "Invalid JSON"
          }
        },
      }),
    }
  }

  // ---------------------------------------------------------------------------
  // Flow launchers & Model/Provider mutations
  // ---------------------------------------------------------------------------

  startQuickStart(group: ProviderGroupKind): void {
    this.openProviderPicker(group, { fromQuickStart: true, returnPage: "home" })
  }

  openProviderPicker(group: ProviderGroupKind | "all", ctx: SetupContext): void {
    this.setupContext = ctx
    this.providerGroupFilter = group
    this.providerQuery = ""
    this.providerOffset = 0
    this.navigate("setup-provider")
    if (group === "account" || group === "all") this.checkOAuthAccounts()
  }

  openProviderConnect(providerName: string, ctx: SetupContext): void {
    const provider = this.findProvider(providerName)
    if (!provider) return
    this.setupContext = ctx
    this.activeProviderName = providerName
    this.providerDraft = providerDraftFromRow(provider)
    this.providerTestNotice = null
    this.oauthManualHelp = false
    this.oauthSubmitted = false
    this.navigate("setup-connect")
    if (provider.authType === "oauth" && (provider.configured || provider.oauthExpiresAt !== null)) {
      this.checkOAuthAccounts(provider.name)
    }
  }

  openCustomProviderForm(ctx: SetupContext): void {
    this.setupContext = ctx
    this.activeProviderName = "custom"
    this.providerDraft = emptyCustomProviderDraft()
    this.providerTestNotice = null
    this.navigate("setup-custom-provider")
  }

  beginCreatePreset(returnPage: ConfigPage, preferredProvider?: string, fromQuickStart = false): void {
    const settings = this.settings
    if (!settings) return
    const configured = settings.providers.filter((p) => p.configured && p.modelSelectable)
    const providerName = preferredProvider || configured[0]?.name || ""
    if (!providerName) {
      this.openProviderPicker("all", { fromQuickStart: true, returnPage })
      this.setFeedback("Connect a provider first, then choose a model.", "warning")
      this.renderAll()
      return
    }
    this.setupContext = { fromQuickStart, returnPage }
    this.activeProviderName = providerName
    this.presetDraft = createNewPresetDraft(settings, providerName, {
      makePrimary: fromQuickStart || settings.modelPresets.filter((p) => !p.isDefault).length === 0,
    })
    this.selectedModelInfo = null
    this.modelCatalog = null
    this.navigate("setup-preset")
  }

  openEditPreset(preset: SettingsModelPreset, returnPage: ConfigPage): void {
    if (!this.settings) return
    this.setupContext = { fromQuickStart: false, returnPage }
    this.activeProviderName = preset.provider
    this.presetDraft = presetDraftFromExisting(this.settings, preset)
    this.selectedModelInfo = null
    this.modelCatalog = null
    this.navigate("setup-preset")
  }

  cyclePresetProvider(dir: -1 | 1): void {
    const draft = this.presetDraft
    const settings = this.settings
    if (!draft || !settings) return
    const configured = settings.providers.filter((p) => p.configured && p.modelSelectable)
    if (configured.length < 2) return
    const idx = Math.max(0, configured.findIndex((p) => p.name === draft.provider))
    const next = configured[(idx + dir + configured.length) % configured.length]!
    draft.provider = next.name
    draft.model = ""
    draft.api = null
    draft.codexFastMode = null
    if (draft.creating && !draft.nameTouched) draft.name = ""
    this.selectedModelInfo = null
    this.modelCatalog = null
    this.rebuildAndRender()
  }

  openModelPicker(): void {
    const draft = this.presetDraft
    if (!draft) return
    this.modelQuery = ""
    this.modelOffset = 0
    const provider = this.findProvider(draft.provider)
    const deferred = Boolean(provider && !provider.isLocal && DEFERRED_MODEL_LIST_PROVIDERS.has(provider.name))
    this.modelCatalogLoading = !deferred
    this.navigate("setup-model")
    if (!deferred) {
      void this.loadModelsForProvider(draft.provider, false)
    }
  }

  openManualModelInput(): void {
    const draft = this.presetDraft
    if (!draft) return
    this.openTextInput({
      label: "Model ID",
      hint: "Enter model identifier   Enter apply   Esc cancel",
      secret: false,
      initialValue: this.modelQuery.trim() || draft.model,
      onSubmit: (val) => {
        const trimmed = val.trim()
        if (!trimmed) return "Model ID is required."
        this.chooseModel(trimmed, null)
        return null
      },
    })
  }

  chooseModel(modelId: string, info: ProviderModelItem | null): void {
    const draft = this.presetDraft
    const settings = this.settings
    if (!draft || !settings) return
    const existingNames = settings.modelPresets.filter((p) => !p.isDefault).map((p) => p.name)
    this.presetDraft = applySelectedModelToPresetDraft(draft, modelId, info, existingNames)
    this.selectedModelInfo = info
    this.navigate("setup-preset")
  }

  handlePresetRowShortcut(
    preset: SettingsModelPreset,
    orderIndex: number,
    orderedNames: string[],
    shortcut: string,
  ): boolean {
    if (shortcut === "p") {
      const next = [preset.name, ...orderedNames.filter((n) => n !== preset.name)]
      void this.updateCallOrder(next, `Set "${preset.name}" as primary model.`)
      return true
    }
    if (shortcut === "[" && orderIndex > 0) {
      const next = [...orderedNames]
      ;[next[orderIndex - 1], next[orderIndex]] = [next[orderIndex]!, next[orderIndex - 1]!]
      void this.updateCallOrder(next, `Moved "${preset.name}" up to #${orderIndex}.`)
      return true
    }
    if (shortcut === "]" && orderIndex >= 0 && orderIndex < orderedNames.length - 1) {
      const next = [...orderedNames]
      ;[next[orderIndex], next[orderIndex + 1]] = [next[orderIndex + 1]!, next[orderIndex]!]
      void this.updateCallOrder(next, `Moved "${preset.name}" down to #${orderIndex + 2}.`)
      return true
    }
    if (shortcut === "f") {
      if (orderIndex === 0) {
        this.setFeedback("Cannot remove the primary model from call order. Promote another preset first.", "warning")
        this.renderAll()
        return true
      }
      if (orderIndex > 0) {
        const next = orderedNames.filter((_, i) => i !== orderIndex)
        void this.updateCallOrder(next, `Removed "${preset.name}" from fallback order.`)
      } else {
        const next = [...orderedNames, preset.name]
        void this.updateCallOrder(next, `Added "${preset.name}" to fallback order.`)
      }
      return true
    }
    if (shortcut === "t") {
      void this.runPresetProbe(preset.name)
      return true
    }
    if (shortcut === "d") {
      if (orderIndex === 0) {
        this.setFeedback("Cannot delete the primary model preset. Promote another preset first.", "warning")
        this.renderAll()
        return true
      }
      const key = `delete-preset:${preset.name}`
      if (this.confirmActionKey !== key) {
        this.confirmActionKey = key
        this.setFeedback(`Press d again to delete preset "${preset.name}". Provider credentials are kept.`, "warning")
        this.renderAll()
        return true
      }
      this.confirmActionKey = null
      void this.deletePreset(preset.name)
      return true
    }
    return false
  }

  clearProviderTest(): void {
    if (this.busyLabel === PROVIDER_TEST_LABEL) {
      this.probeGeneration += 1
      this.busyLabel = null
    }
    this.providerTestNotice = null
    this.setFeedback("", "muted")
  }

  async runProviderConnectionTest(provider: SettingsProvider | null, draft: ProviderDraft): Promise<void> {
    if (this.busyLabel) return
    // An omitted key asks the gateway to use the saved one, even after a draft clear.
    const error = provider?.apiKeyHint && draft.apiKeyEdited && !draft.apiKey.trim()
      ? "Enter a key to test. The saved key is marked for removal."
      : provider && providerEndpointError(provider, draft)
    if (error) {
      this.setFeedback(error, "error")
      this.renderAll()
      return
    }
    const probeGen = ++this.probeGeneration
    this.busyLabel = PROVIDER_TEST_LABEL
    this.providerTestNotice = null
    this.setFeedback("Testing provider connection…", "muted")
    this.renderAll()
    try {
      const raw = await this.options.requestMutation(
        "settings.provider.test",
        buildProviderTestPayload(provider, draft),
        20_000,
      )
      if (this.destroyed || probeGen !== this.probeGeneration) return
      const notice = providerTestNotice(decodeProviderConnectionTest(raw))
      this.providerTestNotice = notice
      this.setFeedback(notice.tone === "success" ? `✓ ${notice.text}` : notice.text, notice.tone)
    } catch (error) {
      if (this.destroyed || probeGen !== this.probeGeneration) return
      const text = errorMessage(error)
      this.providerTestNotice = { tone: "error", text }
      this.setFeedback(text, "error")
    } finally {
      if (!this.destroyed && probeGen === this.probeGeneration) {
        this.busyLabel = null
        this.rebuildAndRender()
      }
    }
  }

  async saveCurrentProvider(advance = true): Promise<void> {
    const provider = this.findProvider(this.activeProviderName)
    const draft = this.providerDraft
    if (!provider || !draft || this.busyLabel) return
    const built = buildProviderUpdatePayload(provider, draft)
    if (!built.ok) {
      this.setFeedback(built.error, "error")
      this.renderAll()
      return
    }
    this.busyLabel = "Saving provider…"
    this.renderAll()
    try {
      const raw = await this.options.requestMutation("settings.provider.update", built.payload)
      if (this.destroyed) return
      this.applySettings(decodeSettingsPayload(raw), true)
      this.busyLabel = null
      if (!advance) {
        const refreshed = this.findProvider(provider.name)
        if (refreshed) this.providerDraft = providerDraftFromRow(refreshed)
        this.setFeedback("Provider options saved.", "success")
        this.rebuildAndRender()
        return
      }
      if (this.setupContext.fromQuickStart) {
        this.setFeedback(`${provider.label} saved.`, "success")
        this.beginCreatePreset("setup-connect", provider.name, true)
      } else {
        this.providerDraft = null
        this.navigate(this.setupContext.returnPage, { clearFeedback: false })
        this.setFeedback(`${provider.label} saved.`, "success")
        this.renderAll()
      }
    } catch (error) {
      if (!this.destroyed) {
        this.busyLabel = null
        this.setFeedback(`Could not save provider: ${errorMessage(error)}`, "error")
        this.renderAll()
      }
    }
  }

  async saveCustomProvider(): Promise<void> {
    const draft = this.providerDraft
    if (!draft || this.busyLabel) return
    const built = buildCustomProviderCreatePayload(draft)
    if (!built.ok) {
      this.setFeedback(built.error, "error")
      this.renderAll()
      return
    }
    this.busyLabel = "Creating custom provider…"
    this.renderAll()
    try {
      const raw = await this.options.requestMutation("settings.provider.create", built.payload)
      if (this.destroyed) return
      const createdKey = isRecord(raw) && typeof raw.created_provider === "string" ? raw.created_provider : ""
      this.applySettings(decodeSettingsPayload(raw), true)
      this.busyLabel = null
      if (this.setupContext.fromQuickStart && createdKey) {
        this.setFeedback(`Created custom provider "${draft.displayName}".`, "success")
        this.beginCreatePreset(this.setupContext.returnPage, createdKey, true)
      } else {
        this.providerDraft = null
        this.navigate("providers", { clearFeedback: false })
        this.setFeedback(`Created custom provider "${draft.displayName}".`, "success")
        this.renderAll()
      }
    } catch (error) {
      if (!this.destroyed) {
        this.busyLabel = null
        this.setFeedback(`Could not create custom provider: ${errorMessage(error)}`, "error")
        this.renderAll()
      }
    }
  }

  async saveCurrentPreset(): Promise<void> {
    const draft = this.presetDraft
    const settings = this.settings
    if (!draft || !settings || this.busyLabel) return
    const built = buildPresetMutationPayload(draft, settings)
    if (!built.ok) {
      this.setFeedback(built.error, "error")
      this.renderAll()
      return
    }
    this.busyLabel = "Saving preset…"
    this.renderAll()
    try {
      const raw = await this.options.requestMutation(built.action, built.payload)
      if (this.destroyed) return
      let updated = decodeSettingsPayload(raw)
      const savedName = (isRecord(raw) && typeof raw.created_model_preset === "string" && raw.created_model_preset)
        || draft.name.trim()
      if (draft.makePrimary && updated.modelCallOrder[0] !== savedName) {
        const nextOrder = [savedName, ...updated.modelCallOrder.filter((n) => n !== savedName)]
        const orderRaw = await this.options.requestMutation("settings.model_call_order.update", {
          order: JSON.stringify(nextOrder),
        })
        if (this.destroyed) return
        updated = decodeSettingsPayload(orderRaw)
      }
      this.applySettings(updated, true)
      this.savedPresetName = savedName
      this.savedPresetIsPrimary = updated.modelCallOrder[0] === savedName
      this.probeNotice = null
      this.busyLabel = null
      if (this.setupContext.fromQuickStart) {
        this.navigate("setup-done", { clearFeedback: false })
        this.setFeedback(`✓ Preset "${savedName}" saved.`, "success")
        this.renderAll()
      } else {
        this.presetDraft = null
        this.navigate("models", { clearFeedback: false })
        this.setFeedback(`✓ Preset "${savedName}" saved.`, "success")
        this.renderAll()
      }
    } catch (error) {
      if (!this.destroyed) {
        this.busyLabel = null
        this.setFeedback(`Could not save preset: ${errorMessage(error)}`, "error")
        this.renderAll()
      }
    }
  }

  private async updateCallOrder(nextOrder: string[], successMessage: string): Promise<void> {
    await this.mutateSettings("settings.model_call_order.update", { order: JSON.stringify(nextOrder) }, successMessage)
  }

  async migrateLegacyModels(): Promise<void> {
    await this.mutateSettings(
      "settings.model_configuration.migrate",
      {},
      "Converted legacy model configuration to named presets.",
    )
  }

  async deletePreset(name: string, leaveEditor = false): Promise<void> {
    if (this.busyLabel) return
    this.busyLabel = `Deleting "${name}"…`
    this.renderAll()
    try {
      const raw = await this.options.requestMutation("settings.model_configuration.delete", { name })
      if (this.destroyed) return
      this.applySettings(decodeSettingsPayload(raw), true)
      if (leaveEditor) {
        this.presetDraft = null
        this.navigate("models", { clearFeedback: false })
      }
      this.setFeedback(`Deleted preset "${name}".`, "success")
    } catch (error) {
      if (!this.destroyed) this.setFeedback(errorMessage(error), "error")
    } finally {
      if (!this.destroyed) {
        this.busyLabel = null
        this.rebuildAndRender()
      }
    }
  }

  async runPresetProbe(presetName: string): Promise<void> {
    const probeGen = ++this.probeGeneration
    this.busyLabel = "Testing model reply…"
    this.probeNotice = null
    this.setFeedback(`Sending test message to "${presetName}"… (Esc to cancel)`, "muted")
    this.renderAll()
    try {
      const raw = await this.options.requestMutation("settings.model.probe", { preset_name: presetName }, 25_000)
      if (this.destroyed || probeGen !== this.probeGeneration) return
      const result = decodeModelProbeResult(raw)
      if (result.status === "ok") {
        const timing = result.elapsedSeconds !== null ? ` (${result.elapsedSeconds}s)` : ""
        const text = `Reply${timing}: ${result.message.replace(/\s+/g, " ").trim()}`
        this.probeNotice = { ok: true, text }
        this.setFeedback(`✓ ${text}`, "success")
      } else {
        this.probeNotice = { ok: false, text: result.message }
        this.setFeedback(result.message, "error")
      }
    } catch (error) {
      if (this.destroyed || probeGen !== this.probeGeneration) return
      const text = errorMessage(error)
      this.probeNotice = { ok: false, text }
      this.setFeedback(text, "error")
    } finally {
      if (!this.destroyed && probeGen === this.probeGeneration) {
        this.busyLabel = null
        this.rebuildAndRender()
      }
    }
  }

  // ---------------------------------------------------------------------------
  // OAuth login / callback / polling / logout
  // ---------------------------------------------------------------------------

  async startOAuthLogin(provider: SettingsProvider): Promise<void> {
    this.cancelOAuthFlow()
    this.oauthManualHelp = false
    this.oauthSubmitted = false
    this.busyLabel = `Starting ${provider.label} sign-in…`
    this.renderAll()
    try {
      const raw = await this.options.requestMutation("settings.provider.oauth_login", {
        provider: provider.name,
        remote_browser: true,
        interactive_flow: true,
      }, 25_000)
      if (this.destroyed) return
      this.busyLabel = null
      const flow = decodeOAuthAuthorization(raw)
      if (!flow) {
        this.applySettings(decodeSettingsPayload(raw), true)
        this.onOAuthCompleted(provider.name)
        return
      }
      this.oauthFlow = flow
      this.selected = 0
      const opened = await this.launchBrowser(flow.authorizationUrl)
      if (!opened) this.oauthManualHelp = true

      if (flow.completionInput === "callback_url") {
        const localGateway = isLoopbackUrl(this.options.apiUrl())
        const stop = this.options.listenForCallback?.(flow.authorizationUrl, (callbackUrl) => {
          this.pendingCallbackUrl = { flowId: flow.flowId, provider: flow.provider, url: callbackUrl }
          void this.pollOAuthOnce()
        }) ?? null
        this.stopCallbackListener = stop
        if (!stop && !localGateway) {
          this.oauthManualHelp = true
          this.setFeedback("After signing in, paste the callback URL from your browser here.", "muted")
        } else {
          this.setFeedback("Waiting for browser sign-in to complete…", "muted")
        }
        this.scheduleOAuthPoll()
      } else if (flow.completionInput === "device_code") {
        this.setFeedback(
          flow.userCode
            ? `Enter code ${flow.userCode} in your browser. Waiting for GitHub approval…`
            : "Waiting for GitHub approval…",
          "muted",
        )
        this.scheduleOAuthPoll()
      } else {
        this.setFeedback("Complete sign-in in your browser, or paste the authorization code below.", "muted")
        this.scheduleOAuthPoll()
      }
      this.rebuildAndRender()
    } catch (error) {
      if (!this.destroyed) {
        this.busyLabel = null
        this.setFeedback(`Sign-in failed: ${errorMessage(error)}`, "error")
        this.rebuildAndRender()
      }
    }
  }

  openOAuthManualInput(flow: OAuthAuthorizationFlow): void {
    const expectsUrl = flow.completionInput === "callback_url"
    this.openTextInput({
      label: expectsUrl ? "Paste callback URL" : "Paste authorization code",
      hint: "Masked input   Enter submit   Esc cancel",
      secret: true,
      initialValue: "",
      onSubmit: (val) => {
        const trimmed = val.trim()
        if (!trimmed) return expectsUrl ? "Paste the full callback URL." : "Paste the authorization code."
        this.oauthSubmitted = true
        this.pendingCallbackUrl = { flowId: flow.flowId, provider: flow.provider, url: trimmed }
        void this.pollOAuthOnce()
        return null
      },
    })
  }

  private scheduleOAuthPoll(): void {
    if (this.oauthPollTimer || !this.oauthFlow || this.destroyed) return
    this.oauthPollTimer = setTimeout(() => {
      this.oauthPollTimer = null
      void this.pollOAuthOnce()
    }, OAUTH_POLL_INTERVAL_MS)
  }

  private async pollOAuthOnce(): Promise<void> {
    const flow = this.oauthFlow
    if (!flow || this.oauthPollInFlight || this.destroyed) return
    this.oauthPollInFlight = true
    const pending = this.pendingCallbackUrl
      && this.pendingCallbackUrl.flowId === flow.flowId
      && this.pendingCallbackUrl.provider === flow.provider
      ? this.pendingCallbackUrl.url
      : null
    if (pending) this.pendingCallbackUrl = null
    try {
      const raw = await this.options.requestMutation("settings.provider.oauth_complete", {
        provider: flow.provider,
        flow_id: flow.flowId,
        ...(pending ? { authorization_response: pending } : {}),
      }, 20_000)
      if (this.destroyed || this.oauthFlow?.flowId !== flow.flowId) return
      if (isRecord(raw) && raw.status === "pending") {
        this.scheduleOAuthPoll()
        return
      }
      if (isRecord(raw) && raw.status === "cancelled") {
        this.clearOAuthState()
        this.rebuildAndRender()
        return
      }
      this.applySettings(decodeSettingsPayload(raw), true)
      this.clearOAuthState()
      this.onOAuthCompleted(flow.provider)
    } catch (error) {
      if (this.destroyed || this.oauthFlow?.flowId !== flow.flowId) return
      const msg = errorMessage(error)
      if (msg.includes("HTTP 400:")) {
        this.oauthSubmitted = false
        this.oauthManualHelp = true
        this.setFeedback(msg, "error")
        this.scheduleOAuthPoll()
      } else {
        this.clearOAuthState()
        this.setFeedback(`Sign-in failed: ${msg}`, "error")
      }
      this.rebuildAndRender()
    } finally {
      this.oauthPollInFlight = false
    }
  }

  private onOAuthCompleted(providerName: string): void {
    this.checkOAuthAccounts(providerName)
    if (this.setupContext.fromQuickStart) {
      this.setFeedback("✓ Account signed in.", "success")
      this.beginCreatePreset("setup-connect", providerName, true)
    } else {
      const refreshed = this.findProvider(providerName)
      if (refreshed) this.providerDraft = providerDraftFromRow(refreshed)
      this.setFeedback("✓ Account signed in.", "success")
      this.rebuildAndRender()
    }
  }

  async logoutOAuth(provider: SettingsProvider): Promise<void> {
    if (this.busyLabel) return
    this.busyLabel = `Signing out of ${provider.label}…`
    this.renderAll()
    try {
      const raw = await this.options.requestMutation("settings.provider.oauth_logout", { provider: provider.name })
      if (this.destroyed) return
      this.oauthAccess.delete(provider.name)
      this.applySettings(decodeSettingsPayload(raw), true)
      const refreshed = this.findProvider(provider.name)
      if (refreshed) this.providerDraft = providerDraftFromRow(refreshed)
      this.setFeedback(`Signed out of ${provider.label}.`, "success")
    } catch (error) {
      if (!this.destroyed) this.setFeedback(`Sign-out failed: ${errorMessage(error)}`, "error")
    } finally {
      if (!this.destroyed) {
        this.busyLabel = null
        this.rebuildAndRender()
      }
    }
  }

  cancelOAuthFlow(): void {
    const flow = this.oauthFlow
    this.clearOAuthState()
    if (flow) {
      void this.options.requestMutation("settings.provider.oauth_complete", {
        provider: flow.provider,
        flow_id: flow.flowId,
        cancel: true,
      }).catch(() => {})
    }
  }

  private clearOAuthState(): void {
    this.oauthFlow = null
    this.oauthPollInFlight = false
    this.oauthSubmitted = false
    this.pendingCallbackUrl = null
    if (this.oauthPollTimer) {
      clearTimeout(this.oauthPollTimer)
      this.oauthPollTimer = null
    }
    if (this.stopCallbackListener) {
      this.stopCallbackListener()
      this.stopCallbackListener = null
    }
  }

  // ---------------------------------------------------------------------------
  // Channel, Capability & Runtime mutations (all validated by Python gateway)
  // ---------------------------------------------------------------------------

  openChannelDetail(channel: ChannelFeatureInfo): void {
    this.activeChannelName = channel.name
    this.channelDraft = channelDraftFromFeature(channel)
    this.channelValidation = null
    this.navigate("channel-detail")
  }

  async validateChannel(channel: ChannelFeatureInfo, draft: ChannelDraft): Promise<void> {
    if (this.busyLabel) return
    this.busyLabel = `Validating ${channel.displayName}…`
    this.renderAll()
    try {
      const raw = await this.options.requestMutation("settings.channel.validate", {
        name: channel.name,
        values: buildChannelSubmitValues(channel, draft),
      }, 20_000)
      if (this.destroyed) return
      const res: ChannelValidationResult = isRecord(raw)
        ? {
            ok: raw.ok === true || raw.status === "connected" || raw.status === "configured",
            message: typeof raw.message === "string" ? raw.message : (raw.ok ? "Validation passed." : "Validation failed."),
            fieldErrors: isRecord(raw.field_errors)
              ? Object.fromEntries(
                  Object.entries(raw.field_errors).filter((e): e is [string, string] => typeof e[1] === "string"),
                )
              : {},
          }
        : { ok: false, message: "Unexpected validation response.", fieldErrors: {} }
      this.channelValidation = res
      draft.fieldErrors = res.fieldErrors
      this.setFeedback(res.ok ? `✓ ${res.message}` : res.message, res.ok ? "success" : "error")
    } catch (error) {
      if (!this.destroyed) this.setFeedback(`Validation failed: ${errorMessage(error)}`, "error")
    } finally {
      if (!this.destroyed) {
        this.busyLabel = null
        this.rebuildAndRender()
      }
    }
  }

  async saveChannel(enable: boolean): Promise<void> {
    const channel = this.channels.find((c) => c.name === this.activeChannelName)
    const draft = this.channelDraft
    if (!channel || !draft || this.busyLabel) return
    this.busyLabel = `Saving ${channel.displayName}…`
    this.renderAll()
    try {
      await this.options.requestMutation("settings.channel.configure", {
        name: channel.name,
        enable,
        values: buildChannelSubmitValues(channel, draft),
      }, 30_000)
      if (this.destroyed) return
      await this.loadChannels(true)
      const updated = this.channels.find((c) => c.name === channel.name)
      if (updated) this.channelDraft = channelDraftFromFeature(updated)
      void this.refreshSettings(true)
      this.setFeedback(`✓ ${channel.displayName} saved${enable ? " and enabled" : ""}.`, "success")
    } catch (error) {
      if (!this.destroyed) this.setFeedback(`Could not save channel: ${errorMessage(error)}`, "error")
    } finally {
      if (!this.destroyed) {
        this.busyLabel = null
        this.rebuildAndRender()
      }
    }
  }

  async runChannelFeatureAction(
    action: "enable" | "disable",
    name: string,
    installOnly: boolean,
  ): Promise<void> {
    if (this.busyLabel) return
    this.busyLabel = installOnly ? `Installing ${name} dependencies…` : `${action === "enable" ? "Enabling" : "Disabling"} ${name}…`
    this.renderAll()
    try {
      await this.options.requestMutation(`settings.feature.${action}`, {
        name,
        ...(installOnly ? { install_only: "true" } : {}),
      }, installOnly ? 120_000 : 30_000)
      if (this.destroyed) return
      await this.loadChannels(true)
      const updated = this.channels.find((c) => c.name === name)
      if (updated && this.activeChannelName === name) {
        this.channelDraft = channelDraftFromFeature(updated)
      }
      void this.refreshSettings(true)
      this.setFeedback(
        installOnly ? `✓ Installed dependencies for ${name}.` : `✓ ${name} ${action === "enable" ? "enabled" : "disabled"}.`,
        "success",
      )
    } catch (error) {
      if (!this.destroyed) this.setFeedback(errorMessage(error), "error")
    } finally {
      if (!this.destroyed) {
        this.busyLabel = null
        this.rebuildAndRender()
      }
    }
  }

  openRuntimeGroup(groupId: string): void {
    this.runtimeGroupId = groupId
    this.navigate("runtime-group")
  }

  async runSandboxCheck(): Promise<void> {
    if (this.busyLabel) return
    const probeGen = ++this.probeGeneration
    this.busyLabel = "Checking sandbox…"
    this.sandboxCheckNotice = null
    this.renderAll()
    try {
      const raw = await this.options.requestMutation("settings.sandbox.check", {}, 20_000)
      if (this.destroyed || probeGen !== this.probeGeneration) return
      const sandbox = isRecord(raw) && isRecord(raw.sandbox) ? raw.sandbox : (isRecord(raw) ? raw : {})
      const ok = sandbox.ok === true || sandbox.available === true || sandbox.status === "ready"
      const message = typeof sandbox.message === "string" && sandbox.message.trim()
        ? sandbox.message.trim()
        : typeof sandbox.detail === "string" && sandbox.detail.trim()
          ? sandbox.detail.trim()
          : ok ? "Sandbox is ready" : "Sandbox check failed"
      this.sandboxCheckNotice = { ok, text: message }
      this.setFeedback(ok ? `✓ ${message}` : message, ok ? "success" : "error")
    } catch (error) {
      if (!this.destroyed && probeGen === this.probeGeneration) {
        const msg = errorMessage(error)
        this.sandboxCheckNotice = { ok: false, text: msg }
        this.setFeedback(msg, "error")
      }
    } finally {
      if (!this.destroyed && probeGen === this.probeGeneration) {
        this.busyLabel = null
        this.rebuildAndRender()
      }
    }
  }

  async saveRuntimeFields(values: Record<string, unknown>, message: string): Promise<void> {
    await this.applySettingsMutation("settings.runtime_config.update", { values }, message)
  }

  nudgeRuntimeField(field: RuntimeFieldSpec, dir: -1 | 1): void {
    const current = this.settings?.runtimeConfig[field.path]
    if (field.kind === "boolean") {
      const next = !(current === true)
      void this.saveRuntimeFields({ [field.path]: next }, `${field.label}: ${next ? "On" : "Off"}`)
      return
    }
    if ((field.kind === "select" || field.kind === "toggle") && field.options && field.options.length > 0) {
      const curStr = typeof current === "string" ? current : ""
      const idx = Math.max(0, field.options.indexOf(curStr))
      const next = field.options[(idx + dir + field.options.length) % field.options.length] ?? ""
      if (field.path === "tools.exec.sandbox") this.sandboxCheckNotice = null
      void this.saveRuntimeFields({ [field.path]: next }, `${field.label}: ${next || "None"}`)
    }
  }

  editRuntimeField(field: RuntimeFieldSpec): void {
    if (field.kind === "boolean" || field.kind === "select" || field.kind === "toggle") {
      this.nudgeRuntimeField(field, 1)
      return
    }
    const current = this.settings?.runtimeConfig[field.path]
    const hint = field.kind === "list"
      ? "Comma or newline separated   Shift+Enter newline   Enter save   Esc cancel"
      : field.kind === "nullable"
        ? "Leave empty to clear   Enter save   Esc cancel"
        : "Enter save   Esc cancel"
    this.openTextInput({
      label: field.label,
      hint,
      secret: false,
      initialValue: runtimeFieldInitialInput(field, current),
      onSubmit: async (raw) => {
        const parsed = parseRuntimeFieldInput(field, raw)
        if (!parsed.ok) return parsed.error
        return await this.applySettingsMutation(
          "settings.runtime_config.update",
          { values: { [field.path]: parsed.value } },
          `${field.label} saved.`,
        )
      },
    })
  }

  async mutateSettings(
    action: string,
    payload: Record<string, unknown>,
    successMessage: string,
  ): Promise<void> {
    await this.applySettingsMutation(action, payload, successMessage)
  }

  private async applySettingsMutation(
    action: string,
    payload: Record<string, unknown>,
    successMessage: string,
  ): Promise<string | null> {
    if (this.busyLabel) return null
    const wasRestartRequired = this.settings?.requiresRestart === true
    this.busyLabel = "Saving…"
    this.renderAll()
    try {
      const raw = await this.options.requestMutation(action, payload)
      if (this.destroyed) return null
      const updated = decodeSettingsPayload(raw)
      this.applySettings(updated, true)
      const needsRestartNow = updated.requiresRestart && !wasRestartRequired
      this.setFeedback(
        needsRestartNow ? `✓ ${successMessage} (restart nanobot to apply)` : `✓ ${successMessage}`,
        needsRestartNow ? "warning" : "success",
      )
      return null
    } catch (error) {
      const msg = errorMessage(error)
      if (!this.destroyed) this.setFeedback(msg, "error")
      return msg
    } finally {
      if (!this.destroyed) {
        this.busyLabel = null
        this.rebuildAndRender()
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Inline input editor (plain / masked secret)
  // ---------------------------------------------------------------------------

  openTextInput(session: InputSession): void {
    this.activeInput = session
    this.inputSubmitting = false
    this.filterInput.blur()
    this.filterInput.visible = false
    this.editorLabel.content = session.label
    this.editorFrame.visible = true
    if (session.secret) {
      this.secretBuffer = session.initialValue
      this.editorInput.visible = false
      this.editorInput.blur()
      this.secretInput.visible = true
      this.updateSecretDisplay()
    } else {
      this.secretInput.visible = false
      this.editorInput.visible = true
      this.editorInput.setText(session.initialValue)
      this.editorInput.cursorOffset = session.initialValue.length
      this.editorInput.focus()
    }
    this.renderFooter()
  }

  private closeTextInput(restoreFilter = true): void {
    this.activeInput = null
    this.secretBuffer = ""
    this.inputSubmitting = false
    this.editorInput.blur()
    this.editorFrame.visible = false
    this.secretInput.visible = false
    this.editorInput.visible = true
    if (restoreFilter) this.syncFilterVisibility()
    this.renderFooter()
  }

  private updateSecretDisplay(): void {
    const mask = this.secretBuffer.length > 0 ? "•".repeat(this.secretBuffer.length) : ""
    this.secretInput.content = mask ? `${mask}_` : "(paste or type secret)_"
  }

  private handleInputKey(key: KeyEvent): boolean {
    const session = this.activeInput
    if (!session) return false
    if (key.name === "escape") {
      key.preventDefault()
      this.closeTextInput(true)
      this.rebuildAndRender()
      return true
    }
    if (!session.secret) {
      return false
    }
    key.preventDefault()
    if (key.name === "return" || key.name === "kpenter") {
      void this.commitInput()
      return true
    }
    if (key.name === "backspace") {
      this.secretBuffer = this.secretBuffer.slice(0, -1)
      this.updateSecretDisplay()
      return true
    }
    if (key.ctrl && key.name === "u") {
      this.secretBuffer = ""
      this.updateSecretDisplay()
      return true
    }
    if (!key.ctrl && !key.meta && key.sequence && key.sequence.length >= 1 && !/[\r\n\x00-\x1f]/.test(key.sequence)) {
      this.secretBuffer += key.sequence
      this.updateSecretDisplay()
    }
    return true
  }

  private async commitInput(): Promise<void> {
    const session = this.activeInput
    if (!session || this.inputSubmitting) return
    this.inputSubmitting = true
    const value = session.secret ? this.secretBuffer : this.editorInput.plainText
    try {
      const error = await session.onSubmit(value)
      if (this.destroyed) return
      if (error) {
        this.inputSubmitting = false
        this.setFeedback(error, "error")
        this.renderAll()
        return
      }
      if (this.page === "setup-connect" || this.page === "setup-custom-provider") this.clearProviderTest()
      this.closeTextInput(true)
      this.rebuildAndRender()
    } catch (err) {
      if (!this.destroyed) {
        this.inputSubmitting = false
        this.setFeedback(errorMessage(err), "error")
        this.renderAll()
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Selection, activation & rendering
  // ---------------------------------------------------------------------------

  private isSelectable(row: ConfigRow | undefined): boolean {
    return row !== undefined && row.kind !== "divider"
  }

  private clampSelection(): void {
    if (this.rows.length === 0) {
      this.selected = 0
      return
    }
    if (this.selected < 0) this.selected = 0
    if (this.selected >= this.rows.length) this.selected = this.rows.length - 1
    if (!this.isSelectable(this.rows[this.selected])) {
      const next = this.rows.findIndex((r, i) => i > this.selected && this.isSelectable(r))
      if (next >= 0) this.selected = next
      else {
        const prev = this.lastSelectableIndex(this.selected)
        if (prev >= 0) this.selected = prev
      }
    }
  }

  private lastSelectableIndex(before = this.rows.length): number {
    for (let i = Math.min(before, this.rows.length) - 1; i >= 0; i -= 1) {
      if (this.isSelectable(this.rows[i])) return i
    }
    return -1
  }

  private moveSelection(delta: number): void {
    if (this.rows.length === 0) return
    const step = delta >= 0 ? 1 : -1
    let remaining = Math.abs(delta)
    let cursor = this.selected
    while (remaining > 0) {
      let next = cursor + step
      while (next >= 0 && next < this.rows.length && !this.isSelectable(this.rows[next])) {
        next += step
      }
      if (next < 0 || next >= this.rows.length) break
      cursor = next
      remaining -= 1
    }
    if (cursor !== this.selected) {
      this.selected = cursor
      this.confirmActionKey = null
      this.renderRows()
      this.renderDetail()
    }
  }

  private selectFirstInteractive(): void {
    const idx = this.rows.findIndex((r) => this.isSelectable(r))
    if (idx >= 0) {
      this.selected = idx
      this.renderRows()
      this.renderDetail()
    }
  }

  private selectLastInteractive(): void {
    const idx = this.lastSelectableIndex()
    if (idx >= 0) {
      this.selected = idx
      this.renderRows()
      this.renderDetail()
    }
  }

  private activateSelected(): void {
    const row = this.rows[this.selected]
    if (row?.kind === "action") row.run()
  }

  rebuildAndRender(): void {
    this.rows = this.buildRows()
    this.clampSelection()
    this.renderAll()
  }

  renderAll(): void {
    this.renderHeader()
    this.renderIntro()
    this.renderRows()
    this.renderDetail()
    this.renderFooter()
  }

  private renderHeader(): void {
    const subtitle = this.pageSubtitle()
    const badges: string[] = []
    if (this.busyLabel) badges.push(this.busyLabel)
    else if (this.loading && !this.waitingForGateway) badges.push("Loading…")
    if (this.settings?.requiresRestart) badges.push("Restart needed")
    const left = subtitle ? `Configuration   ${subtitle}` : "Configuration"
    this.header.content = badges.length > 0 ? `${left}   [${badges.join("   ")}]` : left
  }

  private pageSubtitle(): string {
    if (this.waitingForGateway) return "Quick start"
    switch (this.page) {
      case "home": return this.onboarding ? "Quick start" : "Overview"
      case "models": return "Models & presets"
      case "providers": return "Providers"
      case "setup-provider": return this.setupContext.fromQuickStart ? "1/4 Choose a provider" : "Add provider"
      case "setup-connect": {
        const label = this.findProvider(this.activeProviderName)?.label ?? this.activeProviderName
        return this.setupContext.fromQuickStart ? `2/4 Connect ${label}` : `Provider   ${label}`
      }
      case "setup-custom-provider": return "Add custom provider"
      case "setup-preset": {
        const title = this.presetDraft?.creating ? "New preset" : `Edit ${this.presetDraft?.originalName ?? "preset"}`
        return this.setupContext.fromQuickStart ? "3/4 Configure preset" : `Models   ${title}`
      }
      case "setup-model": return this.setupContext.fromQuickStart ? "3/4 Choose model" : "Choose model"
      case "setup-done": return "4/4 Test & chat"
      case "channels": return "Channels"
      case "channel-detail": {
        const ch = this.channels.find((c) => c.name === this.activeChannelName)
        return `Channels   ${ch?.displayName ?? this.activeChannelName}`
      }
      case "capabilities": return "Capabilities"
      case "runtime": return "Runtime & security"
      case "runtime-group": {
        const group = RUNTIME_GROUPS.find((g) => g.id === this.runtimeGroupId)
        return `Runtime & security   ${group?.label ?? this.runtimeGroupId}`
      }
      case "search": return `Search${this.searchQuery.trim() ? `   ${this.searchQuery.trim()}` : ""}`
    }
  }

  private renderIntro(): void {
    if (this.waitingForGateway) {
      this.intro.content = "Opening guided setup while the local gateway boots. Press Ctrl+C anytime to exit."
      return
    }
    const settings = this.settings
    if (this.page === "home") {
      const active = this.activeConfiguredProvider()
      if (active && settings) {
        const primaryName = settings.modelCallOrder[0] || settings.agent.modelPreset
        const presetLabel = primaryName && primaryName !== "default" ? ` (${primaryName})` : ""
        this.intro.content = `Active model: ${settings.agent.model || "not set"}${presetLabel} via ${active.label}. Changes apply live.`
      } else {
        this.intro.content = "Connect an account, API key, or local model server to start chatting. Press / anytime to search."
      }
      return
    }
    if (this.page === "models") {
      this.intro.content = "Nanobot tries your primary model first, then falls back in order. Use [ / ] to reorder or p to promote."
      return
    }
    if (this.page === "setup-provider") {
      this.intro.content = "Type to filter by name or alias (e.g. claude, deepseek, 智谱, 千问, ollama). Use ↑/↓ and Enter."
      return
    }
    if (this.page === "setup-connect") {
      const provider = this.findProvider(this.activeProviderName)
      if (provider?.authType === "oauth") {
        this.intro.content = `Authorize ${provider.label} with your browser. Saved tokens are verified against the live model catalog.`
      } else {
        const hint = provider?.connectionTestSupported ? " You can test the connection before saving." : ""
        this.intro.content = `Enter credentials for ${provider?.label ?? "this provider"}.${hint}`
      }
      return
    }
    if (this.page === "setup-preset") {
      this.intro.content = "Choose a model, adjust vision/reasoning options, and save. Picking from the catalog auto-fills limits."
      return
    }
    if (this.page === "setup-done") {
      this.intro.content = `Preset "${this.savedPresetName}" is saved and ready. Optionally run a quick reply test or start chatting.`
      return
    }
    if (this.page === "channels") {
      this.intro.content = "Select a chat channel to configure credentials, validate connectivity, or toggle it live."
      return
    }
    if (this.page === "capabilities") {
      this.intro.content = "Toggle and configure web search, image generation (live hot-reload), voice transcription, and Dream."
      return
    }
    if (this.page === "runtime") {
      this.intro.content = "Workspace isolation, shell sandbox, shared proxy, and all validated runtime settings (applied live)."
      return
    }
    if (this.page === "runtime-group") {
      const group = RUNTIME_GROUPS.find((g) => g.id === this.runtimeGroupId)
      this.intro.content = group?.description ?? "Validated runtime settings saved directly through the gateway."
      return
    }
    this.intro.content = ""
  }

  private toneColor(tone: RowTone | undefined): ColorInput {
    switch (tone) {
      case "accent": return this.theme.accent
      case "success": return this.theme.success
      case "warning": return this.theme.warning
      case "error": return this.theme.error
      case "muted": return this.theme.muted
      default: return this.theme.text
    }
  }

  private renderRows(): void {
    const contentWidth = Math.max(24, this.terminalWidth - 4)
    const children = [...this.scroll.getChildren()]
    for (const child of children) this.scroll.remove(child)

    let cursorY = 0
    let selectedY = 0
    this.rows.forEach((row, index) => {
      if (row.kind === "divider") {
        const height = row.label ? 2 : 1
        const label = new TextRenderable(this.renderer, {
          id: `cfg-div-${index}`,
          content: row.label ? `\n${row.label}` : "",
          width: "100%",
          height,
          fg: this.theme.faint,
          attributes: TextAttributes.BOLD,
          selectable: false,
        })
        this.scroll.add(label)
        cursorY += height
        return
      }

      const isSelected = index === this.selected
      if (isSelected) selectedY = cursorY
      const prefix = isSelected ? "▸ " : "  "
      const line = `${prefix}${configColumns(row.label, row.value ?? "", contentWidth - 2)}`
      const item = new TextRenderable(this.renderer, {
        id: `cfg-row-${index}`,
        content: line,
        width: "100%",
        height: 1,
        fg: isSelected ? this.theme.text : this.toneColor(row.tone),
        bg: isSelected ? this.theme.selectedBackground : RGBA.defaultBackground(),
        attributes: isSelected ? TextAttributes.BOLD : 0,
        selectable: false,
        onMouseDown: (event) => {
          if (event.button !== 0) return
          event.preventDefault()
          event.stopPropagation()
          this.selected = index
          this.renderRows()
          this.renderDetail()
          this.activateSelected()
        },
      })
      this.scroll.add(item)
      cursorY += 1
    })

    if (selectedY < this.scroll.scrollTop) {
      this.scroll.scrollTo(selectedY)
    } else if (selectedY > this.scroll.scrollTop + Math.max(6, PAGE_SIZE)) {
      this.scroll.scrollTo(Math.max(0, selectedY - 3))
    }
  }

  private renderDetail(): void {
    const row = this.rows[this.selected]
    this.detail.content = row?.kind === "action" ? row.description : ""
  }

  private renderFooter(): void {
    if (this.waitingForGateway) {
      this.footer.content = "ctrl+c exit   esc close"
      return
    }
    if (this.activeInput) {
      this.footer.content = this.activeInput.hint
      return
    }
    if (this.page === "models") {
      this.footer.content = "↑/↓ move   enter edit   p primary   [ / ] reorder   f fallback   t test   d delete   / search   esc back"
      return
    }
    if (this.page === "setup-provider" || this.page === "setup-model" || this.page === "search") {
      this.footer.content = "type filter   ↑/↓ select   enter choose   esc back   ctrl+c exit"
      return
    }
    if (this.page === "setup-connect" || this.page === "setup-custom-provider" || this.page === "setup-preset" || this.page === "channel-detail") {
      this.footer.content = "↑/↓ move   enter edit   ←/→ toggle   ctrl+s save   esc back   ctrl+c exit"
      return
    }
    if (this.page === "runtime" || this.page === "runtime-group" || this.page === "capabilities") {
      this.footer.content = "↑/↓ move   enter edit   ←/→ toggle   / search   esc back   ctrl+c exit"
      return
    }
    this.footer.content = "↑/↓ move   enter open   / search   esc back/close   ctrl+c exit"
  }

  setFeedback(text: string, tone: RowTone): void {
    this.feedbackTone = tone
    this.feedback.content = text
    this.applyFeedbackColor()
  }

  private applyFeedbackColor(): void {
    this.feedback.fg = this.toneColor(this.feedbackTone)
  }

  async launchBrowser(url: string): Promise<boolean> {
    try {
      const ok = await this.options.openUrl?.(url)
      return ok !== false
    } catch {
      return false
    }
  }

  async copyAndNotify(text: string, notice: string): Promise<void> {
    try {
      await this.options.copyText?.(text)
      this.setFeedback(`✓ ${notice}`, "success")
    } catch {
      this.setFeedback("Copy unavailable in this terminal.", "warning")
    }
    this.renderAll()
  }

  startNewChat(): void {
    this.options.onStartNewChat?.()
  }
}
