import { pastedFilePath, PastedPathRange } from "../../../packages/client-events/attachments"
import { replaceTextRange } from "../../../packages/client-events/text-edit"
import {
  BoxRenderable,
  CliRenderEvents,
  RGBA,
  SyntaxStyle,
  TextareaRenderable,
  TextRenderable,
  createCliRenderer,
  decodePasteBytes,
  getTreeSitterClient,
  parseColor,
  stripAnsiSequences,
  type CliRenderer,
  type KeyEvent,
  type PasteEvent,
  type ThemeMode,
  type TreeSitterClient,
} from "@opentui/core"

import {
  NanobotClient,
  applySidebarState,
  connectionEndpoint,
  fetchAvailableSkills,
  fetchChannelFeatures,
  fetchGatewayHealth,
  fetchHistory,
  fetchGatewayConnection,
  fetchMentionCandidates,
  fetchProviderModels,
  fetchSessionCatalog,
  fetchSessionContext,
  fetchSessionUsage,
  fetchSettingsSnapshot,
  fetchSlashCommands,
  type ApiReauthenticator,
  type ConnectionStatus,
  type ConnectionStatusInfo,
  type FileEditEvent,
  type GatewayApiConnection,
  type GatewayConnection,
  type HistoryMessage,
  type InboundEvent,
  type MentionCandidate,
  type MessageOptions,
  type RecoveryState,
  type SessionCatalog,
  type SettingsPayloadSnapshot,
  type SidebarStatePayload,
  type SkillCandidate,
  type SlashCommand,
  type SessionSummary,
  type TokenUsage,
  type WorkspaceScopePayload,
} from "../client"
import {
  CommandMenu,
  resolveSlashCommandLifecycle,
  type ResolvedSlashCommandLifecycle,
} from "../menus/command-menu"
import { SessionMenu, sessionLabel } from "../menus/session-menu"
import { ContextPanel, formatTokenCount } from "../views/context-panel"
import { ConfigEditor } from "../views/config"
import { UsagePanel } from "../views/usage-panel"
import {
  DiffViewer,
  latestTurnFileEdits,
  mergeFileEdits,
} from "../views/diff-viewer"
import { Transcript, type TranscriptNavigation } from "../rendering/transcript"
import { ComposerDraft, MAX_DRAFT_IMAGES } from "../composer/composer-draft"
import {
  createClipboardImageReader,
  type ClipboardImageReader,
} from "../composer/clipboard-image"
import { BranchMenu, branchPoints } from "../menus/branch-menu"
import {
  MentionMenu,
  insertMention,
  mentionOptions,
  mentionQuery,
  type MentionQuery,
} from "../menus/mention-menu"
import {
  insertSkill,
  SkillMenu,
  skillQuery,
  type SkillQuery,
} from "../menus/skill-menu"
import { PromptQueue, type QueuedPrompt } from "../composer/prompt-queue"
import { QueuePreview } from "../composer/queue-preview"
import { RecoveryNotice } from "../views/recovery-notice"
import { RuntimeControls } from "../views/runtime-controls"
import {
  contextualFooterHints,
  readyFooter,
  type FooterMode,
} from "../views/footer-hints"
import { localCommandLabels } from "../menus/local-command-copy"
import { copyWithSystemClipboard } from "../platform/clipboard"
import { configureOpenTuiEnvironment, createTuiHost, type ProgramStatus, type TuiHost } from "../platform/host"
import { exitConfirmLine, localHelpCopy, terminalLocale } from "../platform/locale"
import { applySelectionColors } from "../platform/selection"
import { listenForSetupCallback, openExternalUrl } from "../platform/setup-callback"
import { LOCAL_COMMANDS } from "./commands"
import { CooperativeEventQueue } from "./event-queue"
import { HistoryEditor } from "./history-editor"
import {
  ACTIVE_COMPOSER_PLACEHOLDER,
  COMPACT_ACTIVE_COMPOSER_PLACEHOLDER,
  COMPOSER_PLACEHOLDER,
  createAppLayout,
} from "./layout"
import { turnFailureLine } from "../platform/turn-failure"
import {
  connectionStatusText,
  formatElapsed,
  retryStatusLine,
  type RenderedRetryStatus,
} from "./status"
import {
  DARK,
  IMAGE_PLACEHOLDER_STYLE,
  LIGHT,
  SHIMMER_INTERVAL_MS,
  StatusShimmer,
  TERMINAL,
  commandMenuTheme,
  composerSyntaxStyle,
  configEditorTheme,
  contextPanelTheme,
  diffViewerTheme,
  footerHintTheme,
  queuePreviewTheme,
  recoveryNoticeTheme,
  runtimeControlsTheme,
  transcriptTheme,
  usagePanelTheme,
  type Palette,
} from "./theme"
import type { AppOptions, ChatClient } from "./types"

export class NanobotTui {
  private readonly renderer: CliRenderer
  private readonly transcript: Transcript
  private readonly historyEditor: HistoryEditor
  private readonly commandMenu: CommandMenu
  private readonly sessionMenu: SessionMenu
  private readonly mentionMenu: MentionMenu
  private readonly skillMenu: SkillMenu
  private readonly branchMenu: BranchMenu
  private readonly runtimeControls: RuntimeControls
  private readonly contextPanel: ContextPanel
  private readonly usagePanel: UsagePanel
  private usageRequest: AbortController | null = null
  private usageRefreshPending = false
  private readonly diffViewer: DiffViewer
  private readonly configEditor: ConfigEditor
  private readonly queuePreview: QueuePreview
  private readonly recoveryNotice: RecoveryNotice
  private readonly client: ChatClient
  private readonly shell: BoxRenderable
  private readonly title: BoxRenderable
  private readonly composerFrame: BoxRenderable
  private readonly composer: TextareaRenderable
  private composerSyntax: SyntaxStyle
  private readonly status: TextRenderable
  private readonly meta: TextRenderable
  private readonly host: TuiHost
  private readonly draft = new ComposerDraft()
  private readonly promptQueues = new Map<string, PromptQueue>()
  private currentChatId = ""
  private palette: Palette
  private activeThemeMode: ThemeMode
  private backgroundKnown: boolean
  private turnStatus: ProgramStatus = "idle"
  private get activeTurn(): boolean { return this.turnStatus === "working" }
  private activeTurnId: string | null = null
  private activeLabel = "Thinking"
  private retryStatus: RenderedRetryStatus | null = null
  private activeStartedAt = 0
  private finalMessage = ""
  private turnHadAnswer = false
  private historyLoaded = false
  private historyBeforeCursor: string | null = null
  private historyHasMore = false
  private historyLoadingOlder = false
  private attachedOnce = false
  private pendingEvents: InboundEvent[] | null = null
  private awaitingEditRun: InboundEvent[] | null = null
  private readonly eventQueue: CooperativeEventQueue<InboundEvent>
  private hydrationId = 0
  private ready = false
  private readonly shimmer = new StatusShimmer()
  private shimmerFrame = 0
  private shimmerTimer: ReturnType<typeof setInterval> | null = null
  private activeStatusNotice: { message: string; expiresAt: number } | null = null
  private attachmentSendPending = false
  private submitPending = false
  private submitGeneration = 0
  private unsentSubmit = false
  private connectionMessage = "Getting ready…"
  private readonly promptHistory: string[] = []
  private historyCursor = 0
  private historyDraft = ""
  private defaultModelName: string
  private defaultModelPreset: string
  private modelName: string
  private modelPreset: string
  private sessionModelPreset: string | null | undefined
  private sessionTitle = ""
  private sessionMetadataId = 0
  private contextTokens: number | null = null
  private contextWindowTokens: number | null = null
  private lastUsage: TokenUsage | null = null
  private readyDetail = ""
  private mentionCandidates: MentionCandidate[] = []
  private activeMentionQuery: MentionQuery | null = null
  private skillCandidates: SkillCandidate[] = []
  private activeSkillQuery: SkillQuery | null = null
  private transcriptNavigation: TranscriptNavigation = {
    awayFromBottom: false,
    unseenOutput: false,
  }
  private static readonly EXIT_CONFIRM_WINDOW_MS = 1_500
  private quitting = false
  private exitConfirmTimer: ReturnType<typeof setTimeout> | null = null
  private connectedOnce = false
  private rendererStarted = false
  private initialViewOpened = false
  private sessionLoadId = 0
  private sessionLoading = false
  private sessionRefreshScheduled = false
  private sessionRefreshInFlight = false
  private sessionRefreshQueued = false
  private activeSessionMetadataPending = false
  private loadedSessions: SessionSummary[] = []
  private sessionBaseTitles: ReadonlyMap<string, string> = new Map()
  private sidebarState: SidebarStatePayload | null = null
  private sidebarStateVersion = 0
  private readonly commandTurns = new Map<string, ResolvedSlashCommandLifecycle>()
  private readonly modelCommandTurns = new Set<string>()
  private readonly silentCommandTurns = new Set<string>()
  private currentFileEdits: FileEditEvent[] = []
  private lastFileEdits: FileEditEvent[] = []
  private recoveryState: RecoveryState | null = null
  private recoveryPending = false
  private readonly apiReauthenticator: ApiReauthenticator | undefined
  private readonly clipboardImageReader: ClipboardImageReader
  private apiRefreshPromise: Promise<GatewayApiConnection> | null = null
  private skillLoadId = 0
  private clipboardImagePending = false
  private pathInspection: PastedPathRange | null = null
  private get pathInspectionPending(): boolean { return this.pathInspection !== null }
  private clipboardPasteGeneration = 0
  private composerValue = ""
  private composerCursor = 0
  private reconcilingComposer = false

  private constructor(
    renderer: CliRenderer,
    private readonly options: AppOptions,
    client?: ChatClient,
    treeSitterClient = getTreeSitterClient(),
    host: TuiHost = createTuiHost({}, undefined, null),
    clipboardImageReader: ClipboardImageReader = createClipboardImageReader(),
  ) {
    this.renderer = renderer
    this.clipboardImageReader = clipboardImageReader
    this.defaultModelName = options.model
    this.defaultModelPreset = options.modelPreset
    this.modelName = options.model
    this.modelPreset = options.modelPreset
    this.apiReauthenticator = options.bootstrapUrl || options.resolveConnection
      ? (rejectedApiToken) => this.refreshApiConnection(rejectedApiToken)
      : undefined
    this.sessionModelPreset = options.chatId ? undefined : null
    this.backgroundKnown = options.theme !== "auto" || renderer.themeMode !== null
    this.activeThemeMode = this.resolveThemeMode(renderer.themeMode)
    this.palette = !this.backgroundKnown ? TERMINAL
      : this.activeThemeMode === "light" ? LIGHT : DARK
    this.composerSyntax = composerSyntaxStyle(this.palette)
    this.host = host
    this.eventQueue = new CooperativeEventQueue({
      dispatch: (event) => this.accept(event),
      paused: () => this.quitting || this.submitPending || Boolean(this.pendingEvents),
    })
    this.transcript = new Transcript(
      renderer,
      transcriptTheme(this.palette, this.backgroundKnown),
      treeSitterClient,
      (state) => this.handleTranscriptNavigation(state),
      options.workspace,
    )
    this.historyEditor = new HistoryEditor(this.transcript, {
      available: () => this.ready && !this.activeTurn,
      getText: () => this.composer.plainText,
      replace: async (sourceId, text, turnId) => {
        const chatId = this.client.activeChatId
        await this.client.editMessage(sourceId, text, turnId)
        this.eventQueue.enqueueTask(() => {
          if (chatId === this.currentChatId) this.restoreEditedChat(chatId, turnId)
        })
      },
      setText: (text) => this.setComposer(text),
      status: (text) => { this.status.content = text },
      refresh: () => {
        if (this.quitting) return
        this.syncComposerPlaceholder()
        this.updateMeta()
        if (this.activeTurn) this.renderActiveStatus()
        else this.status.content = this.ready ? this.readyStatus() : this.connectionMessage
      },
      older: () => this.loadOlderHistory(),
    })
    this.commandMenu = new CommandMenu(
      renderer,
      commandMenuTheme(this.palette),
      (completion) => {
        this.setComposer(completion)
        this.commandMenu.hide(completion)
        this.updateMeta()
        this.composer.focus()
      },
    )
    this.commandMenu.setCommands([], LOCAL_COMMANDS)
    this.sessionMenu = new SessionMenu(
      renderer,
      commandMenuTheme(this.palette),
      (session) => this.switchSession(session),
    )
    this.mentionMenu = new MentionMenu(
      renderer,
      commandMenuTheme(this.palette),
      (candidate) => {
        if (this.activeMentionQuery) this.chooseMention(candidate, this.activeMentionQuery)
        this.composer.focus()
      },
    )
    this.skillMenu = new SkillMenu(
      renderer,
      commandMenuTheme(this.palette),
      (candidate) => {
        if (this.activeSkillQuery) this.chooseSkill(candidate, this.activeSkillQuery)
        this.composer.focus()
      },
    )
    this.branchMenu = new BranchMenu(
      renderer,
      commandMenuTheme(this.palette),
      (point) => {
        this.createBranch(point.beforeUserIndex, point.preview)
        this.composer.focus()
      },
    )
    this.contextPanel = new ContextPanel(renderer, contextPanelTheme(this.palette))
    this.usagePanel = new UsagePanel(renderer, usagePanelTheme(this.palette))
    this.diffViewer = new DiffViewer(
      renderer,
      diffViewerTheme(this.palette, this.backgroundKnown),
      treeSitterClient,
    )
    this.queuePreview = new QueuePreview(renderer, queuePreviewTheme(this.palette))
    this.recoveryNotice = new RecoveryNotice(
      renderer,
      recoveryNoticeTheme(this.palette),
      {
        onContinue: () => void this.updateRecovery("continue"),
        onDismiss: () => void this.updateRecovery("dismiss"),
      },
    )
    this.client = client || new NanobotClient({
      ...(options.resolveConnection ? {
        resolveConnection: options.resolveConnection,
        onConnection: (connection: GatewayConnection) => this.useGatewayConnection(connection.apiUrl, connection.apiToken),
        expectedGatewayId: options.desktopGatewayId,
        reconnect: false,
        targetEndpoint: "Nanobot Desktop",
      } : options.bootstrapUrl
        ? {
            resolveConnection: () => fetchGatewayConnection(
              options.bootstrapUrl || "",
              options.bootstrapSecret || "",
              options.apiUrl,
              `tui-${process.pid}`,
            ),
            ...(options.healthUrl
              ? { checkHealth: () => fetchGatewayHealth(options.healthUrl || "") }
              : {}),
            onConnection: (connection) => this.useGatewayConnection(
              connection.apiUrl,
              connection.apiToken,
            ),
            targetEndpoint: connectionEndpoint(options.bootstrapUrl),
            reconnectDelayMs: 100,
            startupRetryMaxDelayMs: 250,
          }
        : { url: options.wsUrl }),
      chatId: options.chatId,
      initialWorkspaceScope: options.desktopGatewayId ? undefined : {
        project_path: options.workspace,
        access_mode: options.access.toLocaleLowerCase().includes("full") ? "full" : "restricted",
      },
      onEvent: (event) => this.enqueueEvent(event),
      onStatus: (status, detail, info) => this.handleStatus(status, detail, info),
    })

    this.runtimeControls = new RuntimeControls(
      renderer,
      runtimeControlsTheme(this.palette),
      {
        apiUrl: options.apiUrl,
        apiToken: options.apiToken,
        model: this.modelName,
        modelPreset: this.modelPreset,
        workspace: options.workspace,
        access: options.access,
        reauthenticateApi: this.apiReauthenticator,
        available: () => this.ready && !this.historyEditor.phase,
        beforeOpen: () => this.closeTransientMenus(),
        refreshScope: () => this.refreshSessionMetadata(this.client.activeChatId),
        onModel: (preset) => this.sendGatewayCommand(`/model ${preset}`, "side_channel", true),
        onAccess: (scope) => {
          try {
            this.client.setWorkspaceScope(scope)
            this.status.content = "Changing access…"
          } catch (error) {
            this.status.content = error instanceof Error ? error.message : String(error)
          }
        },
        onStatus: (message) => { this.status.content = message },
        onVisibilityChange: (visible) => {
          this.updateMeta()
          if (!visible) this.composer.focus()
        },
      },
    )
    this.configEditor = new ConfigEditor(renderer, configEditorTheme(this.palette), {
      apiUrl: () => this.options.apiUrl,
      loadSettings: () => fetchSettingsSnapshot(
        this.options.apiUrl,
        this.options.apiToken,
        this.apiReauthenticator,
      ),
      loadProviderModels: (provider, refresh) => fetchProviderModels(
        this.options.apiUrl,
        this.options.apiToken,
        provider,
        refresh,
        this.apiReauthenticator,
      ),
      loadChannels: () => fetchChannelFeatures(
        this.options.apiUrl,
        this.options.apiToken,
        this.apiReauthenticator,
      ),
      requestMutation: (action, payload, timeoutMs) => this.requestConfigMutation(action, payload, timeoutMs),
      openUrl: openExternalUrl,
      copyText: async (text) => {
        if (!this.renderer.copyToClipboardOSC52(text)) await copyWithSystemClipboard(text)
      },
      listenForCallback: listenForSetupCallback,
      onVisibilityChange: (visible) => {
        if (visible) {
          this.closeTransientMenus()
          this.composer.blur()
        } else {
          this.composer.focus()
          if (this.activeTurn) this.renderActiveStatus()
          else this.status.content = this.readyStatus()
          this.updateMeta()
        }
      },
      onSettingsUpdated: (settings) => this.syncSettingsToRuntime(settings),
      onStartNewChat: () => this.startNewChat(),
    })
    const layout = createAppLayout(
      renderer,
      this.palette,
      this.composerSyntax,
      this.composerSurface(),
      {
        transcript: this.transcript,
        commandMenu: this.commandMenu,
        sessionMenu: this.sessionMenu,
        mentionMenu: this.mentionMenu,
        skillMenu: this.skillMenu,
        branchMenu: this.branchMenu,
        contextPanel: this.contextPanel,
        usagePanel: this.usagePanel,
        runtimeControls: this.runtimeControls,
        queuePreview: this.queuePreview,
        recoveryNotice: this.recoveryNotice,
        diffViewer: this.diffViewer,
        configEditor: this.configEditor,
      },
      {
        onPrimaryMouseDown: () => {
          const restoreComposerFocus = !this.configEditor.visible
            && !this.diffViewer.visible
            && !this.transcript.diagrams.viewer.visible
          if (restoreComposerFocus) this.composer.focus()
          this.dismissRuntimeControls()
          if (this.sessionLoading || this.sessionMenu.visible) this.closeSessions()
          return restoreComposerFocus
        },
        onComposerCursorChange: () => {
          this.keepComposerCursorOutsideImages()
          if (!this.sessionMenu.visible && !this.branchMenu.visible) this.syncComposerMenus()
        },
        onComposerContentChange: () => this.handleComposerContentChange(),
        onComposerPointer: () => this.keepComposerCursorOutsideImages(),
        onSubmit: () => this.deferSubmit(),
        onPaste: (event) => {
          this.flushSubmit()
          if (!this.composer.isDestroyed) this.handlePaste(event)
        },
      },
    )
    this.shell = layout.shell
    this.title = layout.title
    this.composerFrame = layout.composerFrame
    this.composer = layout.composer
    this.status = layout.status
    this.meta = layout.meta
    this.renderer.root.add(this.shell)
    this.renderer.root.add(this.transcript.diagrams.viewer.root)
    this.transcript.diagrams.onOpen = () => {
      this.composer.blur()
    }
    this.transcript.diagrams.viewer.onClose = () => {
      this.composer.focus()
      if (this.activeTurn) this.renderActiveStatus()
      else this.status.content = this.readyStatus()
      this.updateMeta()
    }
    this.shell.renderBefore = () => {
      const selection = this.renderer.getSelection()
      if (selection) applySelectionColors(selection, this.palette.selection)
    }

    this.renderer.keyInput.on("keypress", this.handleKey)
    this.renderer.keyInput.on("paste", this.handleGlobalPaste)
    this.renderer.on(CliRenderEvents.THEME_MODE, this.handleTheme)
    this.renderer.on(CliRenderEvents.CAPABILITIES, this.handleCapabilities)
    this.renderer.on(CliRenderEvents.RESIZE, this.handleResize)
    this.renderer.on(CliRenderEvents.DESTROY, this.handleDestroy)
    this.renderer.console.onCopySelection = (text) => void this.copySelection(text)
    this.handleResize()
    this.transcript.header({ workspace: options.workspace, version: options.version })
    if (options.initialView === "config") {
      this.composer.blur()
      this.configEditor.showWaitingForGateway()
    } else {
      this.composer.focus()
    }
    this.host.reportStatus(this.turnStatus)
  }

  static async create(options: AppOptions): Promise<NanobotTui> {
    configureOpenTuiEnvironment()
    const host = createTuiHost()
    const renderer = await createCliRenderer({
      targetFps: 30,
      exitOnCtrlC: false,
      useMouse: true,
      screenMode: "alternate-screen",
      externalOutputMode: "passthrough",
      consoleMode: "disabled",
    })
    return NanobotTui.mount(renderer, options, undefined, undefined, host)
  }

  static mount(
    renderer: CliRenderer,
    options: AppOptions,
    client?: ChatClient,
    treeSitterClient?: TreeSitterClient,
    host?: TuiHost,
    clipboardImageReader?: ClipboardImageReader,
  ): NanobotTui {
    return new NanobotTui(
      renderer,
      options,
      client,
      treeSitterClient,
      host,
      clipboardImageReader,
    )
  }

  async start(): Promise<void> {
    this.client.connect()
    void this.loadCommands()
    void this.loadMentions()
    void this.loadSkills()
    this.runtimeControls.preload()
    this.renderer.requestRender()
    this.rendererStarted = true
    this.openInitialViewIfReady()
    if (this.options.theme === "auto") await this.renderer.waitForThemeMode(1_000)
    if (this.quitting) return
    if (this.options.theme === "auto" && this.renderer.themeMode) {
      this.applyTheme(this.renderer.themeMode)
    }
  }

  stop(): void {
    this.quit("shutdown")
  }

  private deferSubmit(): void {
    if (this.submitPending) return
    this.submitPending = true
    const generation = ++this.submitGeneration
    // An IME can commit the final glyph after OpenTUI dispatches Enter.
    setTimeout(() => setTimeout(() => this.flushSubmit(generation), 0), 0)
  }

  private flushSubmit(generation = this.submitGeneration): void {
    if (!this.submitPending || generation !== this.submitGeneration) return
    this.submitPending = false
    this.submitGeneration += 1
    try {
      if (!this.composer.isDestroyed) this.submit()
    } finally {
      this.eventQueue.resume()
    }
  }

  private submit(): void {
    if (this.quitting || this.composer.isDestroyed) return
    if (this.historyEditor.phase) {
      void this.historyEditor.submit(this.composer.plainText)
      return
    }
    const visibleContent = this.composer.plainText.trim()
    if (this.pathInspectionPending) {
      this.status.content = "Checking local attachment…"
      return
    }
    if (this.sessionLoading) {
      this.status.content = "Loading sessions…"
      return
    }
    if (this.runtimeControls.visible) {
      this.runtimeControls.choose()
      return
    }
    if (this.sessionMenu.visible) {
      const session = this.sessionMenu.choose()
      if (session) this.switchSession(session)
      return
    }
    if (this.branchMenu.visible) {
      const point = this.branchMenu.choose()
      if (point) this.createBranch(point.beforeUserIndex, point.preview)
      return
    }
    if (this.mentionMenu.visible && this.activeMentionQuery) {
      const candidate = this.mentionMenu.choose()
      if (candidate) this.chooseMention(candidate, this.activeMentionQuery)
      return
    }
    if (this.skillMenu.visible && this.activeSkillQuery) {
      const candidate = this.skillMenu.choose()
      if (candidate) {
        this.chooseSkill(candidate, this.activeSkillQuery)
        return
      }
      this.skillMenu.hide()
      this.activeSkillQuery = null
    }
    if (!visibleContent) return
    if (["/exit", "/quit"].includes(visibleContent.toLowerCase())) {
      this.quit()
      return
    }
    if (["/continue", "/dismiss"].includes(visibleContent.toLowerCase())) {
      if (!this.ready) {
        this.markSubmitUnsent()
        return
      }
      this.clearComposer()
      this.commandMenu.hide()
      void this.updateRecovery(visibleContent.toLowerCase() === "/continue" ? "continue" : "dismiss")
      return
    }
    const completion = this.commandMenu.completion(visibleContent)
    if (completion) {
      this.setComposer(completion)
      this.commandMenu.hide(completion)
      this.updateMeta()
      return
    }
    const command = this.commandMenu.resolve(visibleContent)
    if ((command || visibleContent.startsWith("!")) && this.draft.project(visibleContent).media.length) {
      this.status.content = "Remove attachments before running a command."
      return
    }
    if (command?.source === "tui") {
      if (command.command.action === "help") this.showLocalHelp()
      else if (command.command.action === "edit") this.openHistoryEditor()
      else if (command.command.action === "access") {
        this.clearComposer()
        this.commandMenu.hide()
        void this.runtimeControls.openAccess()
      } else if (command.command.action === "config") void this.openConfig(false)
      else if (command.command.action === "sessions") void this.openSessions()
      else if (command.command.action === "context") void this.openContext()
      else if (command.command.action === "usage") this.openUsage()
      else if (command.command.action === "diff") this.openDiff()
      else if (command.command.action === "diagrams") { this.clearComposer(); this.transcript.diagrams.open() }
      else if (command.command.action === "branch") void this.openBranch()
      else if (command.command.action === "detach") this.quit("detach")
      else if (command.command.action === "exit") this.quit()
      else this.startNewChat()
      return
    }
    if (command?.source === "gateway") {
      const lifecycle = resolveSlashCommandLifecycle(visibleContent, command.command)
      if (lifecycle) this.sendGatewayCommand(visibleContent, lifecycle)
      return
    }
    if (visibleContent.startsWith("!")) {
      this.sendGatewayCommand(visibleContent, "side_channel", false, { userShell: true })
      return
    }
    if (!this.ready) {
      this.markSubmitUnsent()
      return
    }
    const prompt = this.composerPrompt()
    if (prompt) this.sendPrompt(prompt, Boolean(this.activeTurn))
  }

  private sendPrompt(prompt: QueuedPrompt, steering = false, acceptedTurnId?: string): void {
    if (!acceptedTurnId && prompt.options.media?.length) {
      if (this.attachmentSendPending) return
      this.attachmentSendPending = true
      const originalText = this.composer.plainText
      const chatId = this.client.activeChatId
      this.status.content = "Sending attachments…"
      void this.client.sendAttachments(prompt.content, prompt.options).then((turnId) => {
        if (this.client.activeChatId !== chatId || this.composer.plainText !== originalText) return
        this.sendPrompt(prompt, steering, turnId)
      }).catch((error: unknown) => {
        this.unsentSubmit = true
        this.status.content = error instanceof Error ? error.message : "Attachment send failed · draft retained"
      }).finally(() => { this.attachmentSendPending = false })
      return
    }
    let turnId: string
    try {
      turnId = acceptedTurnId ?? this.client.send(prompt.content, prompt.options)
    } catch {
      this.markSubmitUnsent(true)
      return
    }
    this.unsentSubmit = false
    this.clearComposer()
    this.commandMenu.hide()
    this.mentionMenu.hide()
    this.skillMenu.hide()
    this.recordPrompt(prompt.content)
    this.transcript.user(
      prompt.content,
      turnId,
      prompt.options.media,
      prompt.displayContent,
    )
    if (acceptedTurnId) this.transcript.acceptUser(acceptedTurnId)
    this.host.reportTitle(prompt.content)
    if (steering) {
      this.activeStatusNotice = null
      this.renderActiveStatus()
      this.updateMeta()
      return
    }
    this.beginTurn(turnId)
  }

  private beginTurn(turnId: string | null, startedAt?: number): void {
    this.activeTurnId = turnId
    this.readyDetail = ""
    this.finalMessage = ""
    this.turnHadAnswer = false
    this.activeLabel = "Thinking"
    this.retryStatus = null
    this.currentFileEdits = []
    this.setTurnStatus("working", startedAt)
  }

  private reconcileTurnOwnership(event: {
    turn_id?: string
    active_turn_id?: string
    starts_turn?: boolean
    started_at?: number
  }): void {
    if (event.active_turn_id && this.activeTurn) {
      this.activeTurnId = event.active_turn_id
    } else if (event.active_turn_id || (event.starts_turn && !this.activeTurn)) {
      this.beginTurn(
        event.active_turn_id || event.turn_id || null,
        typeof event.started_at === "number" ? event.started_at * 1000 : undefined,
      )
    }
  }

  private enqueueEvent(event: InboundEvent): void {
    if (this.quitting) return
    if (event.event === "attached") {
      this.eventQueue.clear()
      this.accept(event)
      return
    }
    this.eventQueue.enqueue(event)
  }

  accept(event: InboundEvent): void {
    if (event.event === "attached") {
      this.awaitingEditRun = null
      this.disarmExitConfirm(false)
      const switchedSession = Boolean(this.currentChatId && this.currentChatId !== event.chat_id)
      if (switchedSession || this.historyEditor.phase === "select") this.historyEditor.close()
      this.historyEditor.disarm()
      this.currentChatId = event.chat_id
      this.host.reportSession(event.chat_id)
      this.closeUsage()
      if (event.usage) this.lastUsage = event.usage
      if (event.model_preset !== undefined) {
        this.applyModelPreset(event.model_preset)
        this.updateTitle()
      }
      this.commandTurns.clear()
      this.modelCommandTurns.clear()
      const restoring = this.attachedOnce
      this.attachedOnce = true
      if (restoring) this.activeTurnId = null
      this.setTurnStatus("idle")
      const queuesEvents = restoring || (!this.historyLoaded && Boolean(this.options.chatId))
      if (queuesEvents) {
        this.ready = false
        this.pendingEvents = []
      }
      const hydrationId = ++this.hydrationId
      void this.prepareChat(event.chat_id, restoring, hydrationId).then(() => {
        if (hydrationId !== this.hydrationId) return
        this.applyRecoveryState(event.recovery_state ?? null)
        this.flushPendingEvents()
        this.syncQueuePreview()
        if (switchedSession) this.sendNextFollowUp()
      })
      return
    }
    if (event.event === "sessions_changed") {
      this.scheduleSessionMenuRefresh()
      return
    }
    if (event.event === "sidebar_state_updated") {
      this.handleSidebarStateUpdated(event.state)
      return
    }
    if (
      "chat_id" in event
      && event.chat_id
      && this.client.activeChatId
      && event.chat_id !== this.client.activeChatId
    ) {
      if (event.event === "session_updated") {
        this.scheduleSessionMenuRefresh()
      }
      return
    }
    if (this.pendingEvents) {
      this.pendingEvents.push(event)
      return
    }

    if (event.event === "history_invalidated") {
      this.ready = false
      this.beginTurn(null)
      this.awaitingEditRun = []
      return
    }
    if (this.awaitingEditRun) {
      this.awaitingEditRun.push(event)
      switch (event.event) {
        case "user_message": case "message_accepted":
          if (event.active_turn_id) this.restoreEditedChat(this.currentChatId, event.active_turn_id)
          break
        case "goal_status": case "delta": case "reasoning_delta": case "stream_end": case "file_edit": case "turn_end":
          if (event.turn_id) this.restoreEditedChat(this.currentChatId, event.turn_id)
          break
        case "message":
          if (event.turn_id && !event.side_channel && event.render_as !== "text") this.restoreEditedChat(this.currentChatId, event.turn_id)
          break
      }
      return
    }

    switch (event.event) {
      case "context_compaction":
        this.transcript.compaction({ id: event.compaction_id, phase: event.phase })
        if (event.phase === "succeeded" && this.usagePanel.visible) void this.refreshUsage()
        return
      case "message_accepted":
        this.transcript.acceptUser(event.turn_id)
        this.reconcileTurnOwnership(event)
        return
      case "user_message": {
        if (this.transcript.user(
          event.text,
          event.turn_id,
          event.media_urls,
          undefined,
          event.editSourceId,
        )) {
          this.recordPrompt(event.text)
        }
        this.host.reportTitle(event.text)
        this.reconcileTurnOwnership(event)
        return
      }
      case "delta":
        this.retryStatus = null
        this.setTurnStatus("working")
        this.activeLabel = "Writing"
        this.turnHadAnswer = true
        this.transcript.stream(event.text)
        return
      case "message":
        if (event.turn_id && this.commandTurns.has(event.turn_id) && !event.kind) {
          const lifecycle = this.commandTurns.get(event.turn_id)
          if (lifecycle !== "agent_turn") {
            this.commandTurns.delete(event.turn_id)
            const silent = this.silentCommandTurns.delete(event.turn_id)
            if (this.modelCommandTurns.delete(event.turn_id)) {
              void this.refreshSessionMetadata(event.chat_id)
            }
            if (!silent) this.transcript.assistant(event.text, event.render_as)
            if (!this.activeTurn) this.status.content = "Ready"
            return
          }
        }
        if (event.kind) {
          this.retryStatus = null
          this.activeLabel = event.kind === "tool_hint" ? "Working" : "Thinking"
          this.transcript.progress(event.text, event.tool_events)
          this.setTurnStatus("working")
        } else if (event.side_channel === true || event.render_as === "text") {
          this.transcript.assistant(event.text, event.render_as)
        } else {
          this.finalMessage = event.text
        }
        return
      case "file_edit":
        this.retryStatus = null
        this.activeLabel = "Editing"
        this.currentFileEdits = mergeFileEdits(this.currentFileEdits, event.edits)
        if (this.diffViewer.visible) this.diffViewer.update(this.currentFileEdits)
        this.transcript.fileEdits(event.edits)
        this.setTurnStatus("working")
        return
      case "reasoning_delta":
        this.retryStatus = null
        this.activeLabel = "Thinking"
        this.setTurnStatus("working")
        return
      case "reasoning_end":
        return
      case "stream_end":
        if (event.text && !this.turnHadAnswer) this.turnHadAnswer = true
        if (event.resuming && event.merge_next) {
          this.transcript.reconcileStream(event.text || "")
        } else {
          this.transcript.finishStream(event.text || "")
        }
        return
      case "retry_status":
        if (event.turn_id && this.activeTurnId && event.turn_id !== this.activeTurnId) return
        if (event.state === "recovered" || event.state === "cleared") {
          this.retryStatus = null
          if (this.activeTurn) this.renderActiveStatus()
          return
        }
        const retryAfterSeconds = typeof event.retry_after_s === "number"
          && Number.isFinite(event.retry_after_s)
          && event.retry_after_s >= 0
          ? event.retry_after_s
          : undefined
        this.retryStatus = {
          ...event,
          ...(retryAfterSeconds !== undefined
            ? { nextRetryAtMs: Date.now() + retryAfterSeconds * 1000 }
            : {}),
        }
        this.setTurnStatus("working")
        this.renderActiveStatus()
        return
      case "turn_failure_notice":
        this.transcript.deliveryFailure(turnFailureLine(event))
        return
      case "turn_end":
        if (event.turn_id && this.activeTurnId && event.turn_id !== this.activeTurnId) return
        if (event.turn_id) {
          this.commandTurns.delete(event.turn_id)
          this.modelCommandTurns.delete(event.turn_id)
        }
        const failed = event.outcome === "failed"
        this.transcript.finishStream(failed || this.turnHadAnswer ? "" : this.finalMessage)
        if (failed) {
          this.transcript.turnFailure(turnFailureLine(event), event.turn_id)
        }
        this.transcript.finishActivity()
        if (this.currentFileEdits.length) this.lastFileEdits = this.currentFileEdits
        this.currentFileEdits = []
        if (this.diffViewer.visible) this.diffViewer.update(this.lastFileEdits)
        this.finalMessage = ""
        this.turnHadAnswer = false
        this.retryStatus = null
        this.activeTurnId = null
        if (event.usage) this.lastUsage = event.usage
        if (typeof event.context_window_tokens === "number") {
          this.contextWindowTokens = event.context_window_tokens
        }
        this.updateTitle()
        if (failed) this.setTurnStatus("error")
        else if (event.outcome === "cancelled" || event.outcome === "interrupted") this.setTurnStatus("idle")
        else if (event.goal_state?.status === "blocked") this.setTurnStatus("blocked")
        else this.setTurnStatus("done")
        this.updateMeta()
        this.readyDetail = !failed && typeof event.latency_ms === "number"
          ? `${(event.latency_ms / 1000).toFixed(1)}s`
          : ""
        this.status.content = this.readyStatus()
        if (this.contextTokens !== null) void this.refreshContextEstimate(event.chat_id)
        if (this.usagePanel.visible) void this.refreshUsage()
        this.sendNextFollowUp()
        return
      case "goal_status":
        if (event.turn_id && this.activeTurnId && event.turn_id !== this.activeTurnId) return
        if (event.status === "running") {
          if (event.turn_id) this.activeTurnId = event.turn_id
          this.activeLabel = "Working"
          this.setTurnStatus("working", typeof event.started_at === "number" ? event.started_at * 1000 : undefined)
        } else if (this.activeTurn) {
          this.setTurnStatus("idle")
        }
        return
      case "goal_state":
        if (!this.activeTurn && !this.recoveryState) {
          if (event.goal_state.status === "blocked") this.setTurnStatus("blocked")
          else if (this.turnStatus === "blocked") this.setTurnStatus("idle")
        }
        return
      case "recovery_state":
        this.applyRecoveryState(event)
        return
      case "turn_model_updated":
        if (typeof event.context_window_tokens === "number") {
          this.contextWindowTokens = event.context_window_tokens
        }
        this.setTurnModel(event.model_name, event.model_preset)
        return
      case "runtime_model_updated":
        this.setDefaultModel(event.model_name, event.model_preset)
        return
      case "session_updated": {
        if (event.workspace_scope) this.applyWorkspaceScope(event.workspace_scope)
        const needsActiveMetadata = !this.sessionTitle
          || this.sessionTitle === "New chat"
          || this.sessionTitle === "Untitled chat"
          || event.scope === "metadata"
        if (this.sessionMenu.visible || this.sessionLoading) {
          if (needsActiveMetadata) this.activeSessionMetadataPending = true
          this.scheduleSessionMenuRefresh()
        } else if (needsActiveMetadata) {
          void this.refreshSessionMetadata(event.chat_id)
        }
        return
      }
      case "error":
        const commandLifecycle = event.turn_id ? this.commandTurns.get(event.turn_id) : undefined
        if (event.turn_id) {
          this.commandTurns.delete(event.turn_id)
          this.modelCommandTurns.delete(event.turn_id)
          this.silentCommandTurns.delete(event.turn_id)
        }
        if (event.turn_id && this.activeTurnId && event.turn_id !== this.activeTurnId) {
          this.transcript.notice(event.reason || event.detail || "Unknown gateway error", true)
          return
        }
        this.transcript.finishStream(this.turnHadAnswer ? "" : this.finalMessage)
        this.transcript.notice(event.reason || event.detail || "Unknown gateway error", true)
        if (!commandLifecycle || commandLifecycle === "agent_turn") {
          if (this.currentFileEdits.length) this.lastFileEdits = this.currentFileEdits
          this.currentFileEdits = []
          if (this.diffViewer.visible) this.diffViewer.update(this.lastFileEdits)
        }
        this.finalMessage = ""
        this.turnHadAnswer = false
        this.restoreQueuedPrompts()
        this.setTurnStatus("error")
        return
    }
  }

  private restoreEditedChat(chatId: string, turnId: string): void {
    if (!this.awaitingEditRun || this.quitting) return
    this.pendingEvents = this.awaitingEditRun
    this.awaitingEditRun = null
    this.activeTurnId = turnId
    const generation = ++this.hydrationId
    void this.prepareChat(chatId, true, generation, turnId).then(() => {
      if (this.hydrationId === generation) this.flushPendingEvents()
    })
  }

  private async prepareChat(chatId: string, restoring: boolean, hydrationId: number, replacementTurn?: string): Promise<void> {
    try {
      if (restoring) {
        this.contextPanel.hide()
        this.diffViewer.hide()
        this.currentFileEdits = []
        this.lastFileEdits = []
        this.historyBeforeCursor = null
        this.historyHasMore = false
        this.historyLoadingOlder = false
        this.transcript.reset({
          workspace: this.options.workspace,
          version: this.options.version,
        })
      }
      if (restoring || (!this.historyLoaded && this.options.chatId)) {
        this.historyLoaded = true
        const page = (before?: string) => fetchHistory(
          this.options.apiUrl, this.options.apiToken, chatId, before, this.apiReauthenticator,
        )
        let history = await page()
        if (hydrationId !== this.hydrationId) return
        let messages = history.messages
        if (replacementTurn) {
          const boundary = () => history.messages.findIndex((row) => row.role === "user" && row.turnId === replacementTurn)
          let end = boundary()
          while (end < 0 && history.hasMoreBefore && history.beforeCursor) {
            history = await page(history.beforeCursor)
            if (hydrationId !== this.hydrationId) return
            end = boundary()
          }
          if (end < 0) throw new Error("Edited message is no longer in this chat")
          messages = history.messages.slice(0, end + 1)
        }
        this.historyBeforeCursor = history.beforeCursor
        this.historyHasMore = history.hasMoreBefore
        this.transcript.history(messages)
        this.restorePromptHistory(messages)
        const reversedHistory = [...messages].reverse()
        const lastUser = reversedHistory.find((message) => message.role === "user")
        if (lastUser) this.host.reportTitle(lastUser.content)
        this.lastFileEdits = latestTurnFileEdits(messages)
        if (this.diffViewer.visible) this.diffViewer.update(this.lastFileEdits)
      }
    } catch (error) {
      if (hydrationId !== this.hydrationId) return
      this.transcript.notice(error instanceof Error ? error.message : String(error), true)
    } finally {
      if (hydrationId !== this.hydrationId) return
      this.ready = true
      if (!this.activeTurn && !this.sessionLoading && !this.sessionMenu.visible) {
        this.status.content = this.readyStatus()
      }
    }
  }

  private flushPendingEvents(): void {
    const events = this.pendingEvents
    this.pendingEvents = null
    if (events?.length) this.eventQueue.prepend(events)
    else this.eventQueue.resume()
  }

  private clearRecoveryState(): void {
    this.recoveryState = null
    this.recoveryPending = false
    this.recoveryNotice.hide()
    this.updateMeta()
  }

  private applyRecoveryState(state: RecoveryState | null): void {
    if (!state) {
      if (this.recoveryState && (this.turnStatus === "blocked" || this.turnStatus === "error")) {
        this.setTurnStatus("idle")
      }
      this.clearRecoveryState()
      return
    }
    const previous = this.recoveryState?.status
    this.recoveryState = state
    this.recoveryPending = false
    if (state.status === "resuming") {
      this.recoveryNotice.hide()
      this.activeLabel = "Continuing"
      this.setTurnStatus("working")
      this.updateMeta()
      return
    }
    if (state.status === "awaiting_user" || state.status === "failed") {
      this.activeTurnId = null
      this.setTurnStatus(state.status === "failed" ? "error" : "blocked")
      this.recoveryNotice.show(state)
      this.status.content = state.can_continue === false
        ? "Interrupted. Dismiss to start a new message."
        : "Interrupted. Continue or dismiss."
      this.updateMeta()
      this.composer.focus()
      return
    }
    this.clearRecoveryState()
    this.activeTurnId = null
    if (this.activeTurn || previous === "awaiting_user" || previous === "failed") this.setTurnStatus("idle")
    if (this.ready) this.status.content = this.readyStatus()
  }

  private async updateRecovery(action: "continue" | "dismiss"): Promise<void> {
    const state = this.recoveryState
    if (
      !state
      || (state.status !== "awaiting_user" && state.status !== "failed")
      || (action === "continue" && state.can_continue === false)
    ) {
      this.status.content = "No interrupted task"
      this.composer.focus()
      return
    }
    if (this.recoveryPending) return
    this.recoveryPending = true
    this.recoveryNotice.setBusy(true)
    this.status.content = action === "continue" ? "Continuing…" : "Dismissing…"
    try {
      const next = await this.client.updateRecovery(
        action,
        this.client.activeChatId,
        state.recovery_id,
      )
      if (this.recoveryState?.recovery_id === state.recovery_id) {
        this.applyRecoveryState(next)
      }
    } catch (error) {
      if (this.recoveryState?.recovery_id !== state.recovery_id) return
      this.recoveryPending = false
      this.recoveryNotice.setBusy(false)
      this.status.content = error instanceof Error ? error.message : String(error)
    } finally {
      this.composer.focus()
    }
  }

  private updateGatewayApiConnection(apiUrl: string, apiToken: string): void {
    this.options.apiUrl = apiUrl
    this.options.apiToken = apiToken
    this.runtimeControls.useApiConnection(apiUrl, apiToken)
  }

  private useGatewayConnection(apiUrl: string, apiToken: string): void {
    this.updateGatewayApiConnection(apiUrl, apiToken)
    if (this.quitting) return
    this.openInitialViewIfReady()
    void this.loadCommands()
    void this.loadMentions()
    void this.loadSkills()
  }

  private openInitialViewIfReady(): void {
    if (
      this.options.initialView !== "config"
      || this.initialViewOpened
      || this.quitting
      || !this.rendererStarted
      || !this.options.apiUrl
      || !this.options.apiToken
    ) return
    this.initialViewOpened = true
    void this.openConfig(true)
  }

  private async openConfig(onboarding: boolean): Promise<void> {
    this.clearComposer()
    this.commandMenu.hide()
    await this.configEditor.open(onboarding)
  }

  private requestConfigMutation<T = unknown>(
    action: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 20_000,
  ): Promise<T> {
    if (!this.client.requestMutation) {
      return Promise.reject(new Error("gateway mutations are unavailable on this client"))
    }
    return this.client.requestMutation<T>(action, payload, timeoutMs)
  }

  private syncSettingsToRuntime(settings: SettingsPayloadSnapshot): void {
    const primary = settings.modelCallOrder[0] || settings.agent.modelPreset || "default"
    const model = settings.agent.model || this.defaultModelName
    this.defaultModelName = model
    this.defaultModelPreset = primary
    if (!this.sessionModelPreset) {
      this.modelName = model
      this.modelPreset = primary
      this.updateTitle()
    }
    if (this.options.apiUrl && this.options.apiToken) {
      this.runtimeControls.useApiConnection(this.options.apiUrl, this.options.apiToken)
    }
  }

  private async refreshApiConnection(
    rejectedApiToken: string,
  ): Promise<GatewayApiConnection> {
    if (this.options.apiToken && rejectedApiToken !== this.options.apiToken) {
      return { apiUrl: this.options.apiUrl, apiToken: this.options.apiToken }
    }
    if (this.apiRefreshPromise) return this.apiRefreshPromise
    const refresh = (this.options.resolveConnection ? this.options.resolveConnection() : fetchGatewayConnection(
      this.options.bootstrapUrl || "",
      this.options.bootstrapSecret || "",
      this.options.apiUrl,
      `tui-${process.pid}`,
    )).then((connection) => {
      this.updateGatewayApiConnection(connection.apiUrl, connection.apiToken)
      return connection
    })
    this.apiRefreshPromise = refresh
    try {
      return await refresh
    } finally {
      if (this.apiRefreshPromise === refresh) this.apiRefreshPromise = null
    }
  }

  private handleStatus(
    status: ConnectionStatus,
    _detail?: string,
    info?: ConnectionStatusInfo,
  ): void {
    if (status === "error" && !info) return
    this.ready = false
    if (this.eventQueue.length) {
      this.eventQueue.enqueueTask(() => this.applyStatus(status, info))
      return
    }
    this.applyStatus(status, info)
  }

  private applyStatus(status: ConnectionStatus, info?: ConnectionStatusInfo): void {
    this.connectionMessage = connectionStatusText(status, info)
    if (this.options.desktopGatewayId && status === "error") {
      this.connectionMessage = "Desktop disconnected or incompatible. Exit and run nanobot to reconnect."
    }
    if (status === "connected") {
      this.ready = false
      const reconnected = this.connectedOnce
      this.connectedOnce = true
      if (reconnected) this.invalidateSidebarState()
      this.renderConnectionMessage()
      this.scheduleSessionMenuRefresh()
      return
    }
    if (["starting", "connecting", "reconnecting", "unavailable"].includes(status)) {
      this.ready = false
      if (status === "reconnecting" || status === "unavailable") {
        this.invalidateSidebarState()
        this.setTurnStatus("idle")
      }
      this.renderConnectionMessage()
      return
    }
    if (status === "error") {
      this.ready = false
      this.invalidateSidebarState()
      this.setTurnStatus("error")
      this.renderConnectionMessage()
      return
    }
    if (!this.quitting) {
      this.ready = false
      this.invalidateSidebarState()
      this.setTurnStatus("idle")
      this.renderConnectionMessage()
    }
  }

  private renderConnectionMessage(): void {
    this.configEditor.updateConnectionStatus(this.connectionMessage)
    this.status.content = this.unsentSubmit
      ? `Not sent. ${this.connectionMessage} Press Enter to retry when ready.`
      : this.connectionMessage
  }

  private markSubmitUnsent(sendFailed = false): void {
    this.unsentSubmit = true
    if (sendFailed) {
      this.status.content = "Send failed. Press Enter to retry when ready."
      return
    }
    this.renderConnectionMessage()
  }

  private setTurnStatus(status: ProgramStatus, startedAt?: number): void {
    const wasActive = this.activeTurn
    if (status === this.turnStatus) {
      if (wasActive && startedAt !== undefined) this.activeStartedAt = startedAt
      return
    }
    this.turnStatus = status
    this.host.reportStatus(status)
    if (wasActive === this.activeTurn) return
    if (this.activeTurn) {
      this.historyEditor.disarm()
      if (this.historyEditor.phase === "select") this.historyEditor.close()
    }
    this.updateMeta()
    this.syncComposerPlaceholder()
    if (this.activeTurn) {
      this.activeStartedAt = startedAt ?? Date.now()
      this.shimmerFrame = 0
      this.renderActiveStatus()
      this.shimmerTimer = setInterval(() => {
        this.shimmerFrame += 1
        this.renderActiveStatus()
      }, SHIMMER_INTERVAL_MS)
      return
    }
    if (this.shimmerTimer) clearInterval(this.shimmerTimer)
    this.shimmerTimer = null
    this.retryStatus = null
    this.activeStatusNotice = null
    this.status.content = this.readyStatus()
  }

  private showTransientStatus(message: string, durationMs = 2_500): void {
    this.status.content = message
    this.activeStatusNotice = this.activeTurn
      ? { message, expiresAt: Date.now() + durationMs }
      : null
  }

  private renderActiveStatus(): void {
    if (this.sessionLoading || this.sessionMenu.visible) return
    if (this.activeStatusNotice) {
      if (Date.now() < this.activeStatusNotice.expiresAt) {
        this.status.content = this.activeStatusNotice.message
        return
      }
      this.activeStatusNotice = null
    }
    if (this.retryStatus) {
      const navigation = this.transcriptNavigation.awayFromBottom ? "  Ctrl+End latest" : ""
      const queued = this.promptQueue.length ? `  ${this.promptQueue.length} queued` : ""
      this.status.content = `${retryStatusLine(this.retryStatus)}${queued}${navigation}`
      return
    }
    const elapsed = formatElapsed(Date.now() - this.activeStartedAt)
    const navigation = this.transcriptNavigation.awayFromBottom ? "  Ctrl+End latest" : ""
    const queued = this.promptQueue.length ? `  ${this.promptQueue.length} queued` : ""
    this.status.content = this.shimmer.render(
      this.activeLabel,
      `  ${elapsed}${queued}${navigation}`,
      this.shimmerFrame,
      this.palette,
    )
  }

  private readyStatus(): string {
    if (this.exitConfirmTimer) return exitConfirmLine()
    if (this.historyEditor.hint) return this.historyEditor.hint
    if (this.unsentSubmit) return "Not sent. Press Enter to retry."
    if (this.transcriptNavigation.awayFromBottom) {
      return this.transcriptNavigation.unseenOutput
        ? "New output  Ctrl+End latest"
        : "History  Ctrl+End latest"
    }
    if (this.readyDetail) return `Ready  ${this.readyDetail}`
    return this.historyHasMore ? "Ready  PageUp for earlier history" : "Ready"
  }

  private sendNextFollowUp(): void {
    if (!this.ready || this.activeTurn || this.quitting) return
    if (this.eventQueue.length) {
      this.eventQueue.whenIdle(() => this.sendNextFollowUp())
      return
    }
    const prompt = this.promptQueue.takeFollowUp()
    if (!prompt) return
    this.syncQueuePreview()
    this.sendPrompt(prompt)
  }

  private get promptQueue(): PromptQueue {
    const chatId = this.currentChatId || this.client.activeChatId
    let queue = this.promptQueues.get(chatId)
    if (!queue) {
      queue = new PromptQueue()
      this.promptQueues.set(chatId, queue)
    }
    return queue
  }

  private composerPrompt(): QueuedPrompt | null {
    const { content: caption, media, displayContent, labelConflict } = this.draft.project(this.composer.plainText.trim())
    if (labelConflict) {
      this.status.content = "Duplicate image placeholder. Rename or remove it before sending."
      return null
    }
    const content = caption.trim()
    if (!content && !media.length) return null
    return {
      content,
      ...(media.length ? { displayContent: displayContent.trim() } : {}),
      options: {
        ...mentionOptions(content, this.availableMentions()),
        ...(media.length ? { media } : {}),
      },
    }
  }

  private restoreQueuedPrompts(): void {
    const queued = this.promptQueue.restore()
    if (!queued.length) return
    this.syncQueuePreview()
    const current = this.composer.plainText.trim()
    this.setComposer(
      [current, ...queued.map((prompt) => prompt.content)].filter(Boolean).join("\n\n"),
      true,
    )
  }

  private queueFollowUp(): void {
    if (!this.activeTurn || !this.ready) return
    const visibleContent = this.composer.plainText.trim()
    const { content: caption, media } = this.draft.project(visibleContent)
    if (media.length) {
      this.showTransientStatus("Attachments cannot be queued. Press Enter to send now.")
      return
    }
    if (this.commandMenu.resolve(visibleContent)?.source === "tui") {
      this.showTransientStatus("Local commands cannot be queued. Press Enter to run.")
      return
    }
    const content = caption.trim()
    if (!content) return
    this.promptQueue.enqueue({
      content,
      options: mentionOptions(content, this.availableMentions()),
    })
    this.clearComposer()
    this.commandMenu.hide()
    this.mentionMenu.hide()
    this.skillMenu.hide()
    this.recordPrompt(content)
    this.syncQueuePreview()
    this.activeStatusNotice = null
    this.renderActiveStatus()
    this.updateMeta()
  }

  private editLastFollowUp(): boolean {
    const prompt = this.promptQueue.takeLast()
    if (!prompt) return false
    const current = this.composer.plainText.trim()
    this.setComposer(
      [prompt.content, current].filter(Boolean).join("\n\n"),
      true,
    )
    this.syncQueuePreview()
    this.activeStatusNotice = null
    this.renderActiveStatus()
    this.updateMeta()
    return true
  }

  private clearPromptQueue(): void {
    this.promptQueue.clear()
    this.syncQueuePreview()
  }

  private syncQueuePreview(): void {
    this.queuePreview.update(this.promptQueue.snapshot().map(({ content }) => content))
  }

  private handleTranscriptNavigation(state: TranscriptNavigation): void {
    this.transcriptNavigation = state
    if (this.activeTurn) this.renderActiveStatus()
    else if (this.ready) this.status.content = this.readyStatus()
    this.updateMeta()
  }

  private handleKey = (key: KeyEvent): void => {
    // OpenTUI dispatches here before the focused textarea inserts the next draft's first character.
    if (this.submitPending) {
      this.flushSubmit()
      if (this.quitting || this.composer.isDestroyed) {
        key.preventDefault()
        return
      }
    }
    const isCtrlC = Boolean(key.ctrl && key.name === "c")
    if (!isCtrlC) this.disarmExitConfirm()
    if (this.configEditor.visible) {
      if (isCtrlC) {
        key.preventDefault()
        if (this.configEditor.cancelActiveInput()) return
        if (this.configEditor.isWaitingForGateway) this.confirmOrQuitOnCtrlC()
        else this.configEditor.close()
        return
      }
      this.configEditor.handleKey(key)
      return
    }
    if (key.name !== "escape") this.historyEditor.disarm()
    if (this.historyEditor.handleKey(key)) return
    if (this.transcript.diagrams.viewer.visible) {
      if (isCtrlC) {
        const selected = this.renderer.getSelection()?.getSelectedText()
        if (selected) void this.copySelection(selected)
        else {
          this.transcript.diagrams.viewer.hide()
          this.transcript.diagrams.viewer.onClose?.()
        }
        key.preventDefault()
        return
      }
      this.transcript.diagrams.viewer.handleKey(key)
      key.preventDefault()
      return
    }
    if (key.ctrl && key.name === "g") {
      this.commandMenu.hide()
      this.transcript.diagrams.open()
      key.preventDefault()
      return
    }
    if (this.diffViewer.visible) {
      if (isCtrlC) {
        const selected = this.renderer.getSelection()?.getSelectedText()
        if (selected) void this.copySelection(selected)
        else {
          this.diffViewer.hide()
          this.composer.focus()
          this.status.content = this.readyStatus()
          this.updateMeta()
        }
      } else if (this.diffViewer.handleKey(key) && !this.diffViewer.visible) {
        this.composer.focus()
        this.status.content = this.readyStatus()
        this.updateMeta()
      }
      key.preventDefault()
      return
    }
    if (this.usagePanel.visible && !key.ctrl && !key.meta) {
      if (key.name === "escape") {
        this.closeUsage()
        if (this.activeTurn) this.renderActiveStatus()
        else this.status.content = this.readyStatus()
        this.updateMeta()
        key.preventDefault()
        return
      }
      if (key.name === "left" || key.name === "right") {
        this.usagePanel.move(key.name === "left" ? -1 : 1)
        key.preventDefault()
        return
      }
    }
    if (this.contextPanel.visible && key.name === "escape") {
      this.contextPanel.hide()
      this.status.content = this.readyStatus()
      this.updateMeta()
      key.preventDefault()
      return
    }
    if (this.sessionLoading && key.name === "escape") {
      this.closeSessions()
      this.status.content = this.readyStatus()
      key.preventDefault()
      return
    }
    if (this.runtimeControls.handleKey(key)) return
    if (this.sessionMenu.visible) {
      if (!key.ctrl && !key.meta && (key.name === "up" || key.name === "down")) {
        this.sessionMenu.move(key.name === "up" ? -1 : 1)
        key.preventDefault()
        return
      }
      if (key.name === "escape") {
        this.closeSessions()
        key.preventDefault()
        return
      }
    }
    if (this.branchMenu.visible) {
      if (!key.ctrl && !key.meta && (key.name === "up" || key.name === "down")) {
        this.branchMenu.move(key.name === "up" ? -1 : 1)
        key.preventDefault()
        return
      }
      if (key.name === "escape") {
        this.closeBranch()
        key.preventDefault()
        return
      }
    }
    if (this.mentionMenu.visible) {
      if (!key.ctrl && !key.meta && (key.name === "up" || key.name === "down")) {
        this.mentionMenu.move(key.name === "up" ? -1 : 1)
        key.preventDefault()
        return
      }
      if (!key.ctrl && !key.meta && !key.shift && key.name === "tab" && this.activeMentionQuery) {
        const candidate = this.mentionMenu.choose()
        if (candidate) this.chooseMention(candidate, this.activeMentionQuery)
        key.preventDefault()
        return
      }
      if (key.name === "escape") {
        this.mentionMenu.hide()
        this.activeMentionQuery = null
        this.updateMeta()
        key.preventDefault()
        return
      }
    }
    if (this.skillMenu.visible) {
      if (!key.ctrl && !key.meta && (key.name === "up" || key.name === "down")) {
        this.skillMenu.move(key.name === "up" ? -1 : 1)
        key.preventDefault()
        return
      }
      if (!key.ctrl && !key.meta && !key.shift && key.name === "tab" && this.activeSkillQuery) {
        const candidate = this.skillMenu.choose()
        if (candidate) {
          this.chooseSkill(candidate, this.activeSkillQuery)
          key.preventDefault()
          return
        }
        this.skillMenu.hide()
        this.activeSkillQuery = null
        this.updateMeta()
        key.preventDefault()
        return
      }
      if (key.name === "escape") {
        this.skillMenu.hide()
        this.activeSkillQuery = null
        this.updateMeta()
        key.preventDefault()
        return
      }
    }
    if (this.commandMenu.visible) {
      if (!key.ctrl && !key.meta && (key.name === "up" || key.name === "down")) {
        this.commandMenu.move(key.name === "up" ? -1 : 1)
        key.preventDefault()
        return
      }
      if (!key.ctrl && !key.meta && !key.shift && key.name === "tab") {
        const completion = this.commandMenu.complete()
        if (completion) {
          this.setComposer(completion)
          this.commandMenu.hide(completion)
        }
        this.updateMeta()
        key.preventDefault()
        return
      }
      if (key.name === "escape") {
        this.commandMenu.hide()
        this.updateMeta()
        key.preventDefault()
        return
      }
    }
    if (this.recoveryNotice.handleKey(key)) return
    if (!key.ctrl && !key.meta && key.shift && key.name === "tab" && !this.sessionLoading) {
      key.preventDefault()
      void this.runtimeControls.openAccess()
      return
    }
    // Legacy terminals can deliver two fast Esc presses as one Meta+Esc event.
    const pairedEscape = key.sequence === "\x1b\x1b"
    if (key.name === "escape" && !key.ctrl && (!key.meta || pairedEscape) && !key.shift
      && this.ready && !this.activeTurn && !this.composer.plainText
      && !this.attachmentSendPending && !this.clipboardImagePending && !this.recoveryNotice.root.visible) {
      this.historyEditor.escape(pairedEscape)
      key.preventDefault()
      return
    }
    if (
      (key.ctrl || key.meta)
      && key.name.toLocaleLowerCase() === "v"
      && !this.sessionLoading
      && !this.sessionMenu.visible
      && !this.branchMenu.visible
      && !this.contextPanel.visible
    ) {
      key.preventDefault()
      void this.pasteClipboard()
      return
    }
    if (this.activeTurn && !key.ctrl && !key.meta && !key.shift && key.name === "tab") {
      this.queueFollowUp()
      key.preventDefault()
      return
    }
    if (this.activeTurn && key.meta && key.name === "up") {
      if (this.editLastFollowUp()) key.preventDefault()
      return
    }
    if (key.ctrl && key.name === "o") {
      const expanded = this.transcript.toggleActivityDetails()
      if (expanded === null) return
      this.status.content = expanded ? "Tool details expanded" : "Tool details collapsed"
      key.preventDefault()
      return
    }
    if (!key.ctrl && !key.meta && (key.name === "left" || key.name === "right")) {
      const direction = key.name === "left" ? -1 : 1
      const cursor = this.composerStringCursor()
      const target = this.draft.moveImageCursor(
        this.composer.plainText,
        cursor,
        direction,
      )
      if (target !== null) {
        this.composerCursor = target
        if (key.shift) {
          const cursorOffset = this.composerOffsetForStringIndex(this.composer.plainText, cursor)
          const targetOffset = this.composerOffsetForStringIndex(this.composer.plainText, target)
          this.composer.setSelection(
            Math.min(cursorOffset, targetOffset),
            Math.max(cursorOffset, targetOffset),
          )
          // OpenTUI 0.5.10's public cursor setter clears the placeholder selection.
          this.composer.editBuffer.setCursorByOffset(targetOffset)
        } else {
          this.setComposerStringCursor(this.composer.plainText, target)
        }
        key.preventDefault()
        return
      }
    }
    if (!key.ctrl && !key.meta && (key.name === "up" || key.name === "down")) {
      const direction = key.name === "up" ? -1 : 1
      const boundary = direction < 0 ? 0 : this.composer.plainText.length
      if (this.composer.cursorOffset !== boundary) {
        const visualRow = this.composer.scrollY + this.composer.visualCursor.visualRow
        const edgeRow = direction < 0 ? 0 : Math.max(0, this.composer.virtualLineCount - 1)
        if (visualRow === edgeRow) this.composer.cursorOffset = boundary
        return
      }
      if (this.navigateHistory(direction)) {
        key.preventDefault()
        return
      }
    }
    if (isCtrlC) {
      key.preventDefault()
      this.handleCtrlC()
      return
    }
    if (key.ctrl && key.name === "d" && !this.composer.plainText && !this.activeTurn && !this.hasTransientOverlay()) {
      key.preventDefault()
      this.quit()
      return
    }
    if (key.name === "pageup" || key.name === "pagedown") {
      key.preventDefault()
      const pageUp = key.name === "pageup"
      const wasAtTop = this.transcript.atTop
      this.transcript.scrollByPage(pageUp ? -1 : 1)
      if (pageUp && (wasAtTop || this.transcript.atTop)) void this.loadOlderHistory()
      return
    }
    if (key.ctrl && (key.name === "home" || key.name === "end")) {
      key.preventDefault()
      this.transcript.scrollToEdge(key.name === "home" ? "top" : "bottom")
    }
  }

  private navigateHistory(direction: -1 | 1): boolean {
    if (this.promptHistory.length === 0 || this.draft.imageCount) return false
    if (direction < 0) {
      if (this.historyCursor === this.promptHistory.length) this.historyDraft = this.composer.plainText
      if (this.historyCursor === 0) return false
      this.historyCursor -= 1
    } else {
      if (this.historyCursor >= this.promptHistory.length) return false
      this.historyCursor += 1
    }
    const content = this.historyCursor === this.promptHistory.length
      ? this.historyDraft
      : this.promptHistory[this.historyCursor] || ""
    this.composer.setText(content)
    this.composer.cursorOffset = direction < 0 ? 0 : content.length
    return true
  }

  private handleTheme = (mode: ThemeMode): void => {
    if (this.options.theme !== "auto") return
    this.applyTheme(mode)
  }

  private handleCapabilities = (): void => {
    this.updateMeta()
  }

  private resolveThemeMode(detected: ThemeMode | null): ThemeMode {
    return this.options.theme === "auto" ? detected ?? "dark" : this.options.theme
  }

  private applyTheme(mode: ThemeMode): void {
    const backgroundWasUnknown = !this.backgroundKnown
    this.backgroundKnown = true
    if (this.activeThemeMode === mode && !backgroundWasUnknown) return
    this.activeThemeMode = mode
    this.palette = mode === "light" ? LIGHT : DARK
    this.transcript.setTheme(transcriptTheme(this.palette, this.backgroundKnown))
    this.commandMenu.setTheme(commandMenuTheme(this.palette))
    this.sessionMenu.setTheme(commandMenuTheme(this.palette))
    this.mentionMenu.setTheme(commandMenuTheme(this.palette))
    this.skillMenu.setTheme(commandMenuTheme(this.palette))
    this.branchMenu.setTheme(commandMenuTheme(this.palette))
    this.runtimeControls.setTheme(runtimeControlsTheme(this.palette))
    this.contextPanel.setTheme(contextPanelTheme(this.palette))
    this.usagePanel.setTheme(usagePanelTheme(this.palette))
    this.diffViewer.setTheme(diffViewerTheme(this.palette, this.backgroundKnown))
    this.configEditor.setTheme(configEditorTheme(this.palette))
    this.queuePreview.setTheme(queuePreviewTheme(this.palette))
    this.recoveryNotice.setTheme(recoveryNoticeTheme(this.palette))
    this.updateComposerAppearance()
    this.composer.textColor = this.palette.text
    this.composer.focusedTextColor = this.palette.text
    this.composer.cursorColor = this.palette.accent
    const previousComposerSyntax = this.composerSyntax
    this.composerSyntax = composerSyntaxStyle(this.palette)
    this.composer.syntaxStyle = this.composerSyntax
    this.syncComposerImageHighlights(this.composer.plainText)
    void this.renderer.idle().catch(() => {}).finally(() => previousComposerSyntax.destroy())
    this.status.fg = this.palette.muted
    this.meta.fg = this.palette.faint
    this.updateMeta()
  }

  private handleResize = (): void => {
    this.resizeComposer()
    this.syncComposerPlaceholder()
    this.contextPanel.resize(this.renderer.height)
    this.usagePanel.resize(this.renderer.width, this.renderer.height)
    this.diffViewer.resize(this.renderer.width)
    this.configEditor.resize(this.renderer.width, this.renderer.height)
    this.recoveryNotice.resize(this.renderer.width)
    this.runtimeControls.resize(this.renderer.width)
    this.updateTitle()
    this.updateMeta()
  }

  private updateMeta(): void {
    if (this.historyEditor.phase) {
      this.meta.content = ""
      return
    }
    const mode: FooterMode = this.runtimeControls.visible ? "runtime"
      : this.mentionMenu.visible ? "mention"
      : this.skillMenu.visible ? "skill"
      : this.usagePanel.visible ? "usage"
      : this.activeTurn ? "active"
      : this.branchMenu.visible ? "branch"
      : this.commandMenu.visible ? "command"
      : this.sessionMenu.visible ? "session"
      : this.contextPanel.visible ? "context"
      : this.recoveryNotice.visible
        ? (this.recoveryNotice.canContinue ? "recovery" : "recovery-dismiss")
      : this.transcriptNavigation.awayFromBottom ? "history"
      : "ready"
    if (mode === "ready") {
      this.meta.content = readyFooter(
        this.renderer.width,
        this.lastUsage?.context_tokens ?? null,
        this.contextWindowTokens,
        footerHintTheme(this.palette),
      )
      return
    }
    this.meta.content = contextualFooterHints(
      mode,
      this.renderer.width,
      footerHintTheme(this.palette),
    )
  }

  private setTurnModel(model: string, preset?: string | null): void {
    this.modelName = model
    this.modelPreset = preset?.trim() || "default"
    this.updateTitle()
  }

  private setDefaultModel(model: string, preset?: string | null): void {
    this.defaultModelName = model
    this.defaultModelPreset = preset?.trim() || "default"
    if (this.sessionModelPreset === null) {
      this.modelName = this.defaultModelName
      this.modelPreset = this.defaultModelPreset
      this.updateTitle()
    }
  }

  private applySessionModel(session: SessionSummary): void {
    this.applyModelPreset(session.modelPreset)
  }

  private applySessionScope(session: SessionSummary): void {
    if (session.workspaceScope) this.applyWorkspaceScope(session.workspaceScope)
  }

  private applyModelPreset(preset: string | null): void {
    const currentModel = this.modelName
    const currentPreset = this.modelPreset
    this.sessionModelPreset = preset
    this.modelPreset = preset || this.defaultModelPreset
    this.modelName = this.modelPreset === this.defaultModelPreset
      ? this.defaultModelName
      : this.modelPreset === currentPreset ? currentModel : ""
  }

  private updateTitle(): void {
    this.title.visible = this.renderer.height >= 14 || this.runtimeControls.workspaceScope.access_mode === "full"
    const context = this.contextTokens === null
      ? ""
      : `     ~${formatTokenCount(this.contextTokens)}${this.contextWindowTokens
        ? `/${formatTokenCount(this.contextWindowTokens)}`
        : ""} ctx`
    this.runtimeControls.updateModel(this.modelName, this.modelPreset)
    this.runtimeControls.updateContext(context)
  }

  private resizeComposer(): void {
    const verticalPadding = this.renderer.height >= 12 ? 1 : 0
    const maxContentHeight = Math.max(1, Math.min(12, Math.floor(this.renderer.height / 3)))
    this.composer.minHeight = 1
    this.composer.maxHeight = maxContentHeight
    this.composerFrame.paddingTop = verticalPadding
    this.composerFrame.paddingBottom = verticalPadding
    this.composerFrame.minHeight = 1 + verticalPadding * 2
    this.composerFrame.maxHeight = maxContentHeight + verticalPadding * 2
  }

  private composerSurface(): RGBA {
    return this.backgroundKnown
      ? parseColor(this.palette.userBackground)
      : RGBA.defaultBackground()
  }

  private updateComposerAppearance(): void {
    const surface = this.composerSurface()
    this.composerFrame.backgroundColor = surface
    this.composerFrame.borderColor = this.palette.accent
    this.composer.backgroundColor = surface
    this.composer.focusedBackgroundColor = surface
    this.composer.selectionBg = this.palette.selection.background
    this.composer.selectionFg = this.palette.selection.foreground
    this.composer.placeholderColor = this.palette.muted
  }

  private syncComposerPlaceholder(): void {
    const activePlaceholder = this.renderer.width >= 40
      ? ACTIVE_COMPOSER_PLACEHOLDER
      : COMPACT_ACTIVE_COMPOSER_PLACEHOLDER
    // OpenTUI hides the placeholder on input but differential repaints can leave its old cells visible.
    const placeholder = this.composer.plainText
      ? null
      : this.historyEditor.phase === "select" ? "Select a message to edit"
      : this.historyEditor.phase ? "Edit message"
      : this.sessionMenu.visible
        ? "Search sessions"
        : this.branchMenu.visible
          ? "Search branch points"
          : this.activeTurn ? activePlaceholder : COMPOSER_PLACEHOLDER
    if (this.composer.placeholder !== placeholder) this.composer.placeholder = placeholder
  }

  private syncCommandMenu(): void {
    if (this.historyEditor.phase) return
    const limit = this.renderer.height >= 20 ? 8 : 3
    this.commandMenu.update(this.composer.plainText, limit)
    this.updateMeta()
  }

  private syncComposerMenus(): void {
    if (this.historyEditor.phase) return
    const value = this.composer.plainText
    const cursor = this.composerStringCursor()
    this.activeMentionQuery = mentionQuery(value, cursor)
    this.activeSkillQuery = skillQuery(value, cursor)
    const mentionCandidates = this.availableMentions()
    if (this.activeMentionQuery && mentionCandidates.length) {
      this.commandMenu.hide()
      this.skillMenu.hide()
      const limit = this.renderer.height >= 20 ? 7 : 4
      if (this.mentionMenu.visible) this.mentionMenu.update(this.activeMentionQuery.query, limit)
      else this.mentionMenu.show(mentionCandidates, this.activeMentionQuery.query, limit)
      this.updateMeta()
      return
    }
    this.mentionMenu.hide()
    if (this.activeSkillQuery && this.skillCandidates.length) {
      this.commandMenu.hide()
      const limit = this.renderer.height >= 20 ? 7 : 4
      if (this.skillMenu.visible) this.skillMenu.update(this.activeSkillQuery.query, limit)
      else this.skillMenu.show(this.skillCandidates, this.activeSkillQuery.query, limit)
      this.updateMeta()
      return
    }
    this.skillMenu.hide()
    this.syncCommandMenu()
  }

  private syncSessionMenu(): void {
    const limit = this.renderer.height >= 20 ? 8 : 4
    this.sessionMenu.update(this.composer.plainText, limit)
    this.updateMeta()
  }

  private syncBranchMenu(): void {
    const limit = this.renderer.height >= 20 ? 8 : 4
    this.branchMenu.update(this.composer.plainText, limit)
    this.updateMeta()
  }

  private chooseMention(candidate: MentionCandidate, query: MentionQuery): void {
    const inserted = insertMention(this.composer.plainText, candidate, query)
    this.composer.setText(inserted.value)
    this.setComposerStringCursor(inserted.value, inserted.cursor)
    this.mentionMenu.hide()
    this.activeMentionQuery = null
    this.syncComposerPlaceholder()
    this.updateMeta()
  }

  private chooseSkill(candidate: SkillCandidate, query: SkillQuery): void {
    const inserted = insertSkill(this.composer.plainText, candidate, query)
    this.composer.setText(inserted.value)
    this.setComposerStringCursor(inserted.value, inserted.cursor)
    this.skillMenu.hide()
    this.activeSkillQuery = null
    this.syncComposerPlaceholder()
    this.updateMeta()
  }

  private composerStringCursor(): number {
    return this.composer.editBuffer.getTextRange(0, this.composer.cursorOffset).length
  }

  private keepComposerCursorOutsideImages(): void {
    if (this.reconcilingComposer) return
    const value = this.composer.plainText
    const cursor = this.composerStringCursor()
    const target = this.draft.snapImageCursor(value, cursor, this.composerCursor)
    this.composerCursor = target
    if (target !== cursor) this.setComposerStringCursor(value, target)
  }

  private handleComposerContentChange(): void {
    if (this.reconcilingComposer) return
    let value = this.composer.plainText
    let cursor = this.composerStringCursor()
    const edit = this.draft.reconcileImageEdit(this.composerValue, value, cursor)
    if (edit.value !== value) {
      this.reconcilingComposer = true
      try {
        this.composer.replaceText(edit.value)
        this.composer.clearSelection()
        this.setComposerStringCursor(edit.value, edit.cursor)
      } finally {
        this.reconcilingComposer = false
      }
      value = edit.value
      cursor = edit.cursor
    }
    if (this.pathInspection && !this.pathInspection.update(value, cursor)) {
      this.pathInspection = null
      if (this.activeTurn) this.renderActiveStatus()
      else this.status.content = this.ready ? this.readyStatus() : this.connectionMessage
    }
    this.composerValue = value
    this.composerCursor = cursor
    this.syncComposerImageHighlights(value)
    const clearedUnsent = this.unsentSubmit && !value.trim()
    if (clearedUnsent) this.unsentSubmit = false
    if (value) this.runtimeControls.hide()
    if (this.contextPanel.visible && value) this.contextPanel.hide()
    if (this.usagePanel.visible && value) this.closeUsage()
    this.syncComposerPlaceholder()
    if (this.sessionMenu.visible) this.syncSessionMenu()
    else if (this.branchMenu.visible) this.syncBranchMenu()
    else this.syncComposerMenus()
    this.resizeComposer()
    if (clearedUnsent && !this.activeTurn) {
      this.status.content = this.ready ? this.readyStatus() : this.connectionMessage
    }
    if (edit.removedImages.length) {
      this.status.content = `Removed ${edit.removedImages.join(", ")}`
    }
  }

  private setComposerStringCursor(value: string, cursor: number): void {
    this.composer.cursorOffset = this.composerOffsetForStringIndex(value, cursor)
  }

  private composerOffsetForStringIndex(value: string, cursor: number): number {
    const target = Math.min(Math.max(cursor, 0), value.length)
    const before = value.slice(0, target)
    const row = before.split("\n").length - 1
    const line = before.slice(before.lastIndexOf("\n") + 1)
    let offset = row === 0 ? 0 : this.composer.editBuffer.getLineStartOffset(row)
    const maxColumn = Math.max(8, line.length * 8 + 8)
    for (let column = 0; column <= maxColumn; column += 1) {
      const candidate = this.composer.editBuffer.positionToOffset(row, column)
      if (candidate === 0 && (row !== 0 || column !== 0)) break
      const candidateLength = this.composer.editBuffer.getTextRange(0, candidate).length
      if (candidateLength > target) break
      if (candidateLength === target) offset = candidate
    }
    return offset
  }

  private syncComposerImageHighlights(value: string): void {
    this.composer.clearAllHighlights()
    const styleId = this.composerSyntax.getStyleId(IMAGE_PLACEHOLDER_STYLE)
    if (styleId === null) return
    for (const range of this.draft.imagePlaceholderRanges(value)) {
      this.composer.addHighlightByCharRange({
        start: this.composerOffsetForStringIndex(value, range.start),
        end: this.composerOffsetForStringIndex(value, range.end),
        styleId,
        priority: 100,
      })
    }
  }

  private setComposer(content: string, preserveDraft = false): void {
    this.clipboardPasteGeneration += 1
    this.pathInspection = null
    if (!preserveDraft) {
      this.draft.clear()
      this.composer.setText(content)
      this.composer.cursorOffset = content.length
      return
    }
    this.reconcilingComposer = true
    try {
      this.composer.setText(content)
      this.composer.clearSelection()
      this.setComposerStringCursor(content, content.length)
    } finally {
      this.reconcilingComposer = false
    }
    this.draft.prune(content)
    this.composerValue = content
    this.composerCursor = content.length
    this.syncComposerImageHighlights(content)
    if (this.unsentSubmit && !content.trim()) this.unsentSubmit = false
    this.runtimeControls.hide()
    if (this.contextPanel.visible && content) this.contextPanel.hide()
    if (this.usagePanel.visible && content) this.closeUsage()
    this.syncComposerPlaceholder()
    if (this.sessionMenu.visible) this.syncSessionMenu()
    else if (this.branchMenu.visible) this.syncBranchMenu()
    else this.syncComposerMenus()
    this.resizeComposer()
  }

  private clearComposer(): void {
    this.unsentSubmit = false
    this.setComposer("")
  }

  private async pasteClipboard(): Promise<void> {
    if (this.clipboardImagePending) return
    const generation = this.clipboardPasteGeneration
    this.clipboardImagePending = true
    this.activeStatusNotice = null
    this.status.content = "Reading clipboard…"
    try {
      const content = await this.clipboardImageReader.read()
      if (
        this.quitting
        || this.composer.isDestroyed
        || generation !== this.clipboardPasteGeneration
      ) return
      if (content.kind === "text") {
        if (this.activeTurn) this.renderActiveStatus()
        else this.status.content = this.ready ? this.readyStatus() : this.connectionMessage
        this.pasteText(stripAnsiSequences(content.text))
        return
      }
      const insertion = this.draft.image(content, this.composer.plainText)
      if (!insertion) {
        this.showTransientStatus(`A message can include up to ${MAX_DRAFT_IMAGES} images or files`)
        return
      }
      this.composer.insertText(insertion.text)
      this.showTransientStatus(`Pasted ${insertion.description}. Review before sending.`)
    } catch (error) {
      if (
        this.quitting
        || this.composer.isDestroyed
        || generation !== this.clipboardPasteGeneration
      ) return
      const message = error instanceof Error
        ? error.message
        : "Clipboard paste is unavailable"
      this.showTransientStatus(message)
    } finally {
      this.clipboardImagePending = false
    }
  }

  private handlePaste(event: PasteEvent): void {
    event.preventDefault()
    this.pasteText(stripAnsiSequences(decodePasteBytes(event.bytes)))
  }

  private pasteText(value: string): void {
    this.historyEditor.disarm()
    if (this.historyEditor.phase) {
      if (this.historyEditor.phase === "edit") this.composer.insertText(value)
      return
    }
    const path = pastedFilePath(value)
    if (path && !this.pathInspectionPending) {
      this.composer.insertText(value)
      const pasted = this.composer.plainText
      const cursor = this.composerStringCursor()
      const generation = this.clipboardPasteGeneration
      const chatId = this.client.activeChatId
      const range = new PastedPathRange(pasted, { start: cursor - value.length, end: cursor })
      this.pathInspection = range
      this.status.content = "Checking local attachment…"
      void this.client.inspectAttachment(path).then((file) => {
        if (this.quitting || this.composer.isDestroyed || generation !== this.clipboardPasteGeneration
          || chatId !== this.client.activeChatId || this.pathInspection !== range) return
        const caret = this.composerStringCursor()
        const bounds = range.update(this.composer.plainText, caret)
        if (!bounds) return
        const insertion = this.draft.localFile(file, this.composer.plainText)
        if (!insertion) throw new Error("Too many attachments; remove one and paste the path again")
        const edited = replaceTextRange(this.composer.plainText, bounds, insertion.text, caret)
        this.pathInspection = null
        this.composer.setText(edited.value)
        this.setComposerStringCursor(edited.value, edited.cursor)
        this.showTransientStatus(`Attached ${file.name}. Review before sending.`)
      }).catch((error: unknown) => {
        if (generation !== this.clipboardPasteGeneration || this.quitting || this.pathInspection !== range) return
        this.pathInspection = null
        this.showTransientStatus(error instanceof Error ? error.message : "Attachment unavailable; path retained")
      }).finally(() => {
        if (this.pathInspection !== range) return
        this.pathInspection = null
        if (!this.quitting && !this.composer.isDestroyed) {
          if (this.activeTurn) this.renderActiveStatus()
          else this.status.content = this.ready ? this.readyStatus() : this.connectionMessage
        }
      })
      return
    }
    const insertion = this.draft.paste(value)
    if (!insertion.text) return
    this.composer.insertText(insertion.text)
    if (insertion.compacted) {
      this.showTransientStatus(`Pasted ${insertion.description}. Review before sending.`)
    }
  }

  private async loadCommands(): Promise<void> {
    let discovered: SlashCommand[] = []
    try {
      discovered = await fetchSlashCommands(
        this.options.apiUrl,
        this.options.apiToken,
        this.apiReauthenticator,
      )
    } catch {
      // Local navigation remains available if command discovery fails.
    }
    const commands = new Map(discovered.map((command) => [command.command, command]))
    this.commandMenu.setCommands([...commands.values()], LOCAL_COMMANDS)
    this.syncCommandMenu()
  }

  private hasTransientOverlay(): boolean {
    return this.usagePanel.visible
      || this.contextPanel.visible
      || this.sessionLoading
      || this.sessionMenu.visible
      || this.branchMenu.visible
      || this.runtimeControls.visible
      || this.mentionMenu.visible
      || this.skillMenu.visible
      || this.commandMenu.visible
  }

  private dismissTransientOverlayForCtrlC(): boolean {
    if (this.usagePanel.visible) {
      this.closeUsage()
      if (this.activeTurn) this.renderActiveStatus()
      else this.status.content = this.readyStatus()
      this.updateMeta()
      return true
    }
    if (this.contextPanel.visible) {
      this.contextPanel.hide()
      if (this.activeTurn) this.renderActiveStatus()
      else this.status.content = this.readyStatus()
      this.updateMeta()
      return true
    }
    if (this.sessionLoading || this.sessionMenu.visible) {
      this.closeSessions()
      return true
    }
    if (this.branchMenu.visible) {
      this.closeBranch()
      return true
    }
    if (this.runtimeControls.visible) {
      this.runtimeControls.hide()
      return true
    }
    if (this.mentionMenu.visible) {
      this.mentionMenu.hide()
      this.activeMentionQuery = null
      this.updateMeta()
      return true
    }
    if (this.skillMenu.visible) {
      this.skillMenu.hide()
      this.activeSkillQuery = null
      this.updateMeta()
      return true
    }
    if (this.commandMenu.visible) {
      this.commandMenu.hide()
      this.updateMeta()
      return true
    }
    return false
  }

  private handleCtrlC(): void {
    const selected = this.renderer.getSelection()?.getSelectedText()
    if (selected) {
      this.disarmExitConfirm()
      void this.copySelection(selected)
      return
    }
    if (this.dismissTransientOverlayForCtrlC()) {
      this.disarmExitConfirm()
      return
    }
    if (this.activeTurn) {
      this.disarmExitConfirm()
      this.restoreQueuedPrompts()
      try {
        this.client.send("/stop")
        this.status.content = "Stopping…"
      } catch {
        this.setTurnStatus("error")
      }
      return
    }
    if (this.composer.plainText) {
      this.disarmExitConfirm()
      this.clearComposer()
      this.status.content = this.readyStatus()
      return
    }
    this.confirmOrQuitOnCtrlC()
  }

  private confirmOrQuitOnCtrlC(): void {
    if (this.exitConfirmTimer !== null) {
      this.disarmExitConfirm(false)
      // Restoring terminal input during ETX dispatch can leak the same Ctrl+C to the Windows shell.
      setTimeout(() => this.quit(), 0)
      return
    }
    this.armExitConfirm()
  }

  private armExitConfirm(): void {
    if (this.exitConfirmTimer) clearTimeout(this.exitConfirmTimer)
    const message = exitConfirmLine()
    this.exitConfirmTimer = setTimeout(
      () => this.disarmExitConfirm(),
      NanobotTui.EXIT_CONFIRM_WINDOW_MS,
    )
    if (this.configEditor.visible && this.configEditor.isWaitingForGateway) {
      this.configEditor.setFeedback(message, "warning")
    } else {
      this.status.content = message
    }
  }

  private disarmExitConfirm(refresh = true): void {
    if (!this.exitConfirmTimer) return
    clearTimeout(this.exitConfirmTimer)
    this.exitConfirmTimer = null
    if (!refresh || this.quitting) return
    if (this.configEditor.visible && this.configEditor.isWaitingForGateway) {
      this.configEditor.updateConnectionStatus(this.connectionMessage)
      return
    }
    if (this.activeTurn) this.renderActiveStatus()
    else this.status.content = this.ready ? this.readyStatus() : this.connectionMessage
  }

  private showLocalHelp(): void {
    this.closeTransientMenus()
    this.clearComposer()
    const locale = terminalLocale()
    const copy = localHelpCopy(locale)
    const commandLines = LOCAL_COMMANDS.map((cmd) => {
      const [, description] = localCommandLabels(cmd, locale)
      return `${cmd.command.padEnd(11)} ${description}`
    })
    const shortcutLines = copy.shortcuts.map(([shortcut, description]) => (
      `${shortcut.padEnd(11)} ${description}`
    ))
    this.transcript.assistant(
      [
        copy.commandsTitle,
        ...commandLines,
        "",
        copy.shortcutsTitle,
        ...shortcutLines,
      ].join("\n"),
      "text",
    )
    this.status.content = this.ready ? this.readyStatus() : this.connectionMessage
    this.updateMeta()
  }

  private openHistoryEditor(): void {
    this.closeTransientMenus()
    this.clearComposer()
    if (this.activeTurn) {
      this.status.content = "Wait for the current turn or press Ctrl+C"
      return
    }
    if (!this.ready) {
      this.status.content = "Preparing chat…"
      return
    }
    if (this.attachmentSendPending || this.clipboardImagePending || this.recoveryNotice.root.visible) {
      this.status.content = "Finish the active notice before editing"
      return
    }
    this.historyEditor.open()
  }

  private closeTransientMenus(): void {
    this.commandMenu.hide()
    this.hideSessionMenu()
    this.mentionMenu.hide()
    this.skillMenu.hide()
    this.branchMenu.hide()
    this.contextPanel.hide()
    this.closeUsage()
    this.activeMentionQuery = null
    this.activeSkillQuery = null
  }

  private dismissRuntimeControls(): void {
    if (this.runtimeControls.visible) this.runtimeControls.hide()
  }

  private applyWorkspaceScope(scope: WorkspaceScopePayload): void {
    this.runtimeControls.updateWorkspaceScope(scope)
    this.updateTitle()
    if (!this.activeTurn && this.ready) this.status.content = this.readyStatus()
  }

  private async loadMentions(): Promise<void> {
    try {
      this.mentionCandidates = await fetchMentionCandidates(
        this.options.apiUrl,
        this.options.apiToken,
        this.apiReauthenticator,
      )
      if (this.activeMentionQuery) this.syncComposerMenus()
    } catch {
    }
  }

  private async loadSkills(): Promise<void> {
    const loadId = ++this.skillLoadId
    try {
      const candidates = await fetchAvailableSkills(
        this.options.apiUrl,
        this.options.apiToken,
        this.apiReauthenticator,
      )
      if (loadId !== this.skillLoadId) return
      this.skillCandidates = candidates
      if (this.activeSkillQuery) {
        this.skillMenu.hide()
        this.syncComposerMenus()
      }
    } catch {
    }
  }

  private availableMentions(): MentionCandidate[] {
    const currentKey = this.client.activeChatId
      ? `websocket:${this.client.activeChatId}`
      : ""
    return this.mentionCandidates.filter((candidate) => (
      candidate.session?.session_key !== currentKey
    ))
  }

  private async openBranch(): Promise<void> {
    this.closeUsage()
    if (this.activeTurn) {
      this.status.content = "Wait for the current turn or press Ctrl+C"
      return
    }
    if (!this.ready) {
      this.status.content = "Preparing chat…"
      return
    }
    this.commandMenu.hide()
    this.hideSessionMenu()
    this.contextPanel.hide()
    this.clearComposer()
    this.status.content = "Loading branch points…"
    const chatId = this.client.activeChatId
    try {
      const history = await fetchHistory(
        this.options.apiUrl,
        this.options.apiToken,
        chatId,
        undefined,
        this.apiReauthenticator,
      )
      if (chatId !== this.client.activeChatId) return
      const points = branchPoints(history.messages)
      const limit = this.renderer.height >= 20 ? 8 : 4
      this.branchMenu.open(points, limit)
      this.syncComposerPlaceholder()
      this.updateMeta()
      this.status.content = points.length ? `${points.length} branch points` : "No completed replies"
    } catch (error) {
      this.status.content = error instanceof Error ? error.message : String(error)
    }
  }

  private createBranch(beforeUserIndex: number, preview: string): void {
    if (!this.ready || this.activeTurn) return
    this.branchMenu.hide()
    this.clearComposer()
    try {
      if (!this.client.forkChat) throw new Error("branching is unavailable")
      this.ready = false
      this.clearPromptQueue()
      this.sessionMetadataId += 1
      this.sessionTitle = `Fork: ${preview.slice(0, 48)}`
      this.host.reportTitle(preview)
      this.contextTokens = null
      this.lastUsage = null
      this.readyDetail = ""
      this.updateTitle()
      this.status.content = "Creating branch…"
      this.client.forkChat(
        this.client.activeChatId,
        beforeUserIndex,
        this.sessionTitle,
      )
    } catch (error) {
      this.ready = true
      this.status.content = error instanceof Error ? error.message : String(error)
    }
  }

  private closeBranch(): void {
    this.branchMenu.hide()
    this.clearComposer()
    this.syncComposerPlaceholder()
    if (!this.activeTurn && this.ready) this.status.content = this.readyStatus()
    this.updateMeta()
  }

  private async openSessions(): Promise<void> {
    this.closeUsage()
    this.commandMenu.hide()
    this.dismissRuntimeControls()
    this.mentionMenu.hide()
    this.skillMenu.hide()
    this.branchMenu.hide()
    this.contextPanel.hide()
    this.clearComposer()
    this.sessionLoading = true
    this.sessionRefreshQueued = false
    const loadId = ++this.sessionLoadId
    const sidebarVersion = this.sidebarStateVersion
    this.status.content = "Loading sessions…"
    try {
      const catalog = await fetchSessionCatalog(
        this.options.apiUrl,
        this.options.apiToken,
        this.apiReauthenticator,
        this.sidebarState ?? undefined,
      )
      if (this.quitting || loadId !== this.sessionLoadId) return
      this.sessionLoading = false
      const sessions = this.adoptSessionCatalog(catalog, sidebarVersion)
      const current = sessions.find((session) => session.chatId === this.client.activeChatId)
      if (current) {
        this.activeSessionMetadataPending = false
        this.sessionTitle = sessionLabel(current)
        this.applySessionModel(current)
        this.applySessionScope(current)
        this.applyRecoveryState(current.recoveryState ?? null)
        this.updateTitle()
      }
      const limit = this.renderer.height >= 20 ? 8 : 4
      this.sessionMenu.open(
        sessions,
        this.client.activeChatId,
        limit,
        this.defaultModelPreset,
      )
      this.sessionMenu.update(this.composer.plainText, limit)
      this.syncComposerPlaceholder()
      this.updateMeta()
      this.status.content = sessions.length ? `${sessions.length} sessions` : "No saved sessions"
      if (this.sessionRefreshQueued) {
        this.sessionRefreshQueued = false
        this.scheduleSessionMenuRefresh()
      }
    } catch (error) {
      if (loadId !== this.sessionLoadId) return
      this.sessionLoading = false
      this.sessionRefreshQueued = false
      this.status.content = error instanceof Error ? error.message : String(error)
    }
  }

  private switchSession(session: SessionSummary): void {
    this.sessionMenu.markRead(session.chatId)
    if (session.chatId === this.client.activeChatId) {
      this.sessionTitle = sessionLabel(session)
      this.applySessionModel(session)
      this.applySessionScope(session)
      this.applyRecoveryState(session.recoveryState ?? null)
      this.updateTitle()
      this.closeSessions()
      return
    }
    if (!this.ready) {
      this.status.content = "Preparing chat…"
      return
    }
    this.closeSessions()
    try {
      this.ready = false
      this.activeTurnId = null
      this.setTurnStatus("idle")
      this.clearRecoveryState()
      this.queuePreview.update([])
      this.sessionMetadataId += 1
      this.host.reportTitle("")
      this.sessionTitle = sessionLabel(session)
      this.applySessionModel(session)
      this.applySessionScope(session)
      this.contextTokens = null
      this.lastUsage = null
      this.readyDetail = ""
      this.updateTitle()
      this.status.content = "Opening session…"
      this.client.attach(session.chatId)
    } catch (error) {
      this.status.content = error instanceof Error ? error.message : String(error)
    }
  }

  private startNewChat(): void {
    this.closeUsage()
    if (this.activeTurn) {
      this.status.content = "Wait for the current turn or press Ctrl+C"
      return
    }
    if (!this.ready) {
      this.status.content = "Preparing chat…"
      return
    }
    this.commandMenu.hide()
    this.hideSessionMenu()
    this.mentionMenu.hide()
    this.skillMenu.hide()
    this.branchMenu.hide()
    this.contextPanel.hide()
    this.clearComposer()
    try {
      this.ready = false
      this.clearRecoveryState()
      this.clearPromptQueue()
      this.sessionMetadataId += 1
      this.host.reportTitle("")
      this.sessionTitle = "New chat"
      this.sessionModelPreset = null
      this.modelName = this.defaultModelName
      this.modelPreset = this.defaultModelPreset
      this.contextTokens = null
      this.lastUsage = null
      this.readyDetail = ""
      this.updateTitle()
      this.status.content = "Starting a new chat…"
      this.client.newChat(this.runtimeControls.workspaceScope)
    } catch (error) {
      this.status.content = error instanceof Error ? error.message : String(error)
    }
  }

  private sendGatewayCommand(
    content: string,
    lifecycle: ResolvedSlashCommandLifecycle,
    silent = false,
    options: MessageOptions = {},
  ): void {
    if (!this.ready) {
      this.markSubmitUnsent()
      return
    }
    if (lifecycle === "agent_turn") {
      this.sendPrompt({ content, options }, this.activeTurn)
      return
    }
    let turnId: string
    try {
      turnId = this.client.send(content, options)
    } catch {
      this.markSubmitUnsent(true)
      return
    }
    this.unsentSubmit = false
    this.commandTurns.set(turnId, lifecycle)
    if (silent) this.silentCommandTurns.add(turnId)
    if (/^\/model(?:\s|$)/iu.test(content)) this.modelCommandTurns.add(turnId)
    this.clearComposer()
    this.commandMenu.hide()
    if (!silent) this.recordPrompt(content)
    if (lifecycle === "stop_active_turn") {
      this.restoreQueuedPrompts()
      if (this.activeTurn) this.status.content = "Stopping…"
      else this.status.content = this.readyStatus()
      return
    }
    if (!silent) this.transcript.user(content)

    if (lifecycle === "finalize_active_turn") {
      this.activeTurnId = null
      this.transcript.finishStream(this.turnHadAnswer ? "" : this.finalMessage)
      this.transcript.finishActivity()
      this.finalMessage = ""
      this.turnHadAnswer = false
      this.setTurnStatus("idle")
      this.status.content = "Resetting chat…"
    } else if (!this.activeTurn) {
      this.status.content = `Running ${content.split(/\s+/u, 1)[0]}…`
    }
  }

  private recordPrompt(content: string): void {
    if (!content) return
    if (this.promptHistory.at(-1) !== content) this.promptHistory.push(content)
    if (this.promptHistory.length > 50) this.promptHistory.shift()
    this.historyCursor = this.promptHistory.length
    this.historyDraft = ""
  }

  private restorePromptHistory(messages: HistoryMessage[], prepend = false): void {
    const restored = messages
      .filter((message) => message.role === "user")
      .map((message) => message.content.trim())
      .filter(Boolean)
    const combined = prepend ? [...restored, ...this.promptHistory] : restored
    const compacted = combined.filter((content, index) => content !== combined[index - 1])
    this.promptHistory.splice(0, this.promptHistory.length, ...compacted.slice(-50))
    this.historyCursor = this.promptHistory.length
    this.historyDraft = ""
  }

  private closeSessions(): void {
    this.sessionLoadId += 1
    this.sessionLoading = false
    this.hideSessionMenu()
    this.clearComposer()
    this.syncComposerPlaceholder()
    this.composer.focus()
    if (this.activeTurn) this.renderActiveStatus()
    else if (this.ready) this.status.content = this.readyStatus()
    this.updateMeta()
    if (this.activeSessionMetadataPending && this.client.activeChatId) {
      this.activeSessionMetadataPending = false
      void this.refreshSessionMetadata(this.client.activeChatId)
    }
  }

  private hideSessionMenu(): void {
    this.sessionRefreshScheduled = false
    this.sessionRefreshQueued = false
    this.sessionMenu.hide()
  }

  private invalidateSidebarState(): void {
    this.sidebarStateVersion += 1
    this.sidebarState = null
  }

  private adoptSessionCatalog(
    catalog: SessionCatalog,
    sidebarVersion: number,
  ): SessionSummary[] {
    this.sessionBaseTitles = catalog.baseTitles
    if (this.sidebarStateVersion === sidebarVersion) {
      this.sidebarState = catalog.sidebarState
      this.loadedSessions = catalog.sessions
    } else if (this.sidebarState) {
      this.loadedSessions = applySidebarState(
        catalog.sessions,
        catalog.baseTitles,
        this.sidebarState,
      )
    } else {
      this.loadedSessions = catalog.sessions
    }
    return this.loadedSessions
  }

  private handleSidebarStateUpdated(state: SidebarStatePayload): void {
    this.sidebarStateVersion += 1
    this.sidebarState = state
    const activeKey = this.client.activeChatId ? `websocket:${this.client.activeChatId}` : ""
    if (!this.loadedSessions.length) {
      const override = activeKey ? state.title_overrides?.[activeKey]?.trim() : undefined
      if (override) this.sessionTitle = override
      return
    }
    this.loadedSessions = applySidebarState(
      this.loadedSessions,
      this.sessionBaseTitles,
      state,
    )
    const current = this.loadedSessions.find((session) => session.chatId === this.client.activeChatId)
    if (current) {
      this.sessionTitle = sessionLabel(current)
    } else if (activeKey) {
      const override = state.title_overrides?.[activeKey]?.trim()
      if (override) this.sessionTitle = override
    }
    if (this.sessionMenu.visible) {
      this.sessionMenu.replace(
        this.loadedSessions,
        this.client.activeChatId,
        this.defaultModelPreset,
      )
    }
  }

  private scheduleSessionMenuRefresh(): void {
    if (this.quitting) return
    if (this.sessionLoading) {
      this.sessionRefreshQueued = true
      return
    }
    if (!this.sessionMenu.visible) return
    if (this.sessionRefreshInFlight) {
      this.sessionRefreshQueued = true
      return
    }
    if (this.sessionRefreshScheduled) return
    this.sessionRefreshScheduled = true
    queueMicrotask(() => {
      if (!this.sessionRefreshScheduled) return
      this.sessionRefreshScheduled = false
      void this.refreshSessionMenu()
    })
  }

  private async refreshSessionMenu(): Promise<void> {
    if (this.sessionRefreshInFlight || !this.sessionMenu.visible || this.quitting) return
    this.sessionRefreshInFlight = true
    const loadId = this.sessionLoadId
    const metadataId = this.sessionMetadataId
    const sidebarVersion = this.sidebarStateVersion
    try {
      const catalog = await fetchSessionCatalog(
        this.options.apiUrl,
        this.options.apiToken,
        this.apiReauthenticator,
        this.sidebarState ?? undefined,
      )
      if (this.quitting) return
      const sessions = this.adoptSessionCatalog(catalog, sidebarVersion)
      if (metadataId === this.sessionMetadataId) {
        const current = sessions.find((session) => session.chatId === this.client.activeChatId)
        if (current) {
          this.activeSessionMetadataPending = false
          this.sessionTitle = sessionLabel(current)
          this.applySessionModel(current)
          this.applySessionScope(current)
          this.updateTitle()
        }
      }
      if (loadId !== this.sessionLoadId || !this.sessionMenu.visible) return
      this.sessionMenu.replace(
        sessions,
        this.client.activeChatId,
        this.defaultModelPreset,
      )
      this.status.content = sessions.length ? `${sessions.length} sessions` : "No saved sessions"
    } catch {
    } finally {
      this.sessionRefreshInFlight = false
      if (this.sessionRefreshQueued && this.sessionMenu.visible && !this.quitting) {
        this.sessionRefreshQueued = false
        this.scheduleSessionMenuRefresh()
      } else {
        this.sessionRefreshQueued = false
      }
    }
  }

  private openUsage(): void {
    this.closeTransientMenus()
    this.clearComposer()
    this.usagePanel.showMessage("Loading usage…")
    this.updateMeta()
    void this.refreshUsage()
  }

  private closeUsage(): void {
    this.usagePanel.hide()
    this.usageRequest?.abort()
    this.usageRequest = null
    this.usageRefreshPending = false
  }

  private async refreshUsage(): Promise<void> {
    if (this.quitting || !this.usagePanel.visible) return
    if (this.usageRequest) {
      this.usageRefreshPending = true
      return
    }
    const request = new AbortController()
    this.usageRequest = request
    const chatId = this.client.activeChatId
    const current = () => !this.quitting && this.usagePanel.visible
      && request === this.usageRequest && chatId === this.client.activeChatId
    try {
      const snapshot = await fetchSessionUsage(
        this.options.apiUrl,
        this.options.apiToken,
        chatId,
        this.apiReauthenticator,
        request.signal,
      )
      if (!current() || this.usageRefreshPending) return
      this.usagePanel.show(snapshot)
    } catch {
      if (!current() || this.usageRefreshPending) return
      this.usagePanel.showMessage("Usage unavailable. Reopen /usage to retry.")
    } finally {
      if (request === this.usageRequest) {
        this.usageRequest = null
        if (this.usageRefreshPending) {
          this.usageRefreshPending = false
          void this.refreshUsage()
        }
      }
    }
  }

  private async openContext(): Promise<void> {
    this.closeUsage()
    this.commandMenu.hide()
    this.hideSessionMenu()
    this.mentionMenu.hide()
    this.skillMenu.hide()
    this.branchMenu.hide()
    this.clearComposer()
    this.status.content = "Reading agent context…"
    try {
      const context = await fetchSessionContext(
        this.options.apiUrl,
        this.options.apiToken,
        this.client.activeChatId,
        this.apiReauthenticator,
      )
      if (!context) {
        this.status.content = "Context unavailable for this session or gateway."
        return
      }
      this.contextTokens = context.estimatedSessionTokens
      this.lastUsage = context.lastUsage
      this.updateTitle()
      this.contextPanel.show(context)
      this.status.content = "Context snapshot"
      this.updateMeta()
    } catch (error) {
      this.status.content = error instanceof Error ? error.message : String(error)
    }
  }

  private async refreshSessionMetadata(chatId: string): Promise<void> {
    if (!this.options.apiUrl || !this.options.apiToken) return
    const requestId = ++this.sessionMetadataId
    const sidebarVersion = this.sidebarStateVersion
    try {
      const catalog = await fetchSessionCatalog(
        this.options.apiUrl,
        this.options.apiToken,
        this.apiReauthenticator,
        this.sidebarState ?? undefined,
      )
      if (
        requestId !== this.sessionMetadataId
        || chatId !== this.client.activeChatId
      ) return
      const sessions = this.adoptSessionCatalog(catalog, sidebarVersion)
      const session = sessions.find((candidate) => candidate.chatId === chatId)
      if (!session) return
      this.activeSessionMetadataPending = false
      this.sessionTitle = sessionLabel(session)
      this.applySessionModel(session)
      this.applySessionScope(session)
      this.updateTitle()
    } catch {
      // Session metadata is decorative; conversation transport stays authoritative.
    }
  }

  private async refreshContextEstimate(chatId: string): Promise<void> {
    try {
      const context = await fetchSessionContext(
        this.options.apiUrl,
        this.options.apiToken,
        chatId,
        this.apiReauthenticator,
      )
      if (!context || chatId !== this.client.activeChatId) return
      this.contextTokens = context.estimatedSessionTokens
      this.lastUsage = context.lastUsage || this.lastUsage
      this.updateTitle()
      if (!this.activeTurn) this.status.content = this.readyStatus()
      this.updateMeta()
    } catch {
    }
  }

  private openDiff(): void {
    this.closeUsage()
    this.commandMenu.hide()
    this.hideSessionMenu()
    this.mentionMenu.hide()
    this.skillMenu.hide()
    this.branchMenu.hide()
    this.contextPanel.hide()
    this.clearComposer()
    this.composer.blur()
    const edits = this.currentFileEdits.length ? this.currentFileEdits : this.lastFileEdits
    this.diffViewer.show(edits)
    this.diffViewer.resize(this.renderer.width)
    this.status.content = edits.length ? "Last turn diff" : "No file changes in the last turn"
    this.updateMeta()
  }

  private async loadOlderHistory(): Promise<void> {
    if (
      this.historyLoadingOlder
      || !this.historyHasMore
      || !this.historyBeforeCursor
      || !this.client.activeChatId
    ) return
    const hydrationId = this.hydrationId
    const chatId = this.client.activeChatId
    this.historyLoadingOlder = true
    this.status.content = "Loading earlier messages…"
    try {
      const history = await fetchHistory(
        this.options.apiUrl,
        this.options.apiToken,
        chatId,
        this.historyBeforeCursor,
        this.apiReauthenticator,
      )
      if (hydrationId !== this.hydrationId || chatId !== this.client.activeChatId) return
      await this.transcript.prependHistory(history.messages)
      if (hydrationId !== this.hydrationId) return
      this.restorePromptHistory(history.messages, true)
      this.historyBeforeCursor = history.beforeCursor
      this.historyHasMore = history.hasMoreBefore
      this.status.content = this.historyEditor.hint || (history.hasMoreBefore
        ? `${history.messages.length} earlier messages  PageUp for more`
        : "Start of session")
    } catch (error) {
      if (hydrationId !== this.hydrationId) return
      this.status.content = error instanceof Error ? error.message : String(error)
    } finally {
      if (hydrationId === this.hydrationId) this.historyLoadingOlder = false
    }
  }

  private async copySelection(text: string): Promise<void> {
    if (!text) return
    try {
      if (!this.renderer.copyToClipboardOSC52(text)) await copyWithSystemClipboard(text)
      this.renderer.clearSelection()
      this.status.content = "Copied"
    } catch {
      this.status.content = "Copy unavailable"
    }
  }

  private handleGlobalPaste = (event: PasteEvent): void => {
    if (this.configEditor.visible) this.configEditor.handlePaste(event)
  }

  private quit(reason: "exit" | "detach" | "shutdown" = "exit"): void {
    if (this.quitting) return
    this.quitting = true
    this.disarmExitConfirm(false)
    this.submitGeneration += 1
    this.submitPending = false
    this.configEditor.destroy()
    this.sessionRefreshScheduled = false
    this.sessionRefreshQueued = false
    if (reason !== "shutdown") this.host.reportSession(null)
    this.host.release()
    this.client.close()
    this.renderer.destroy()
    const chatId = this.client.activeChatId || this.options.chatId
    if (reason === "detach") this.options.onDetach?.(chatId)
    else if (chatId) this.options.onExit?.(chatId)
  }

  private handleDestroy = (): void => {
    this.quitting = true
    this.disarmExitConfirm(false)
    this.eventQueue.clear()
    this.historyEditor.disarm()
    this.usageRequest?.abort()
    this.clipboardPasteGeneration += 1
    if (this.shimmerTimer) clearInterval(this.shimmerTimer)
    this.sessionRefreshScheduled = false
    this.sessionRefreshQueued = false
    this.composerSyntax.destroy()
    this.transcript.destroy()
    this.diffViewer.destroy()
    this.configEditor.destroy()
    void this.clipboardImageReader.dispose().catch(() => {})
    this.host.release()
    this.client.close()
  }
}

export { sessionExitMessage } from "./status"
export type { AppOptions } from "./types"
