import type {
  ChannelFeatureInfo,
  ChannelValidationResult,
  OAuthAccessStatus,
  OAuthAuthorizationFlow,
  ProviderModelItem,
  ProviderModelsResult,
  SettingsModelPreset,
  SettingsPayloadSnapshot,
  SettingsProvider,
} from "../../../client"
import type { RuntimeFieldSpec } from "../runtime-fields"
import type {
  ChannelDraft,
  ConfigPage,
  ConfigRow,
  InputSession,
  PresetDraft,
  ProviderDraft,
  ProviderGroupKind,
  ProviderTestNotice,
  RowTone,
  SandboxCheckNotice,
  SetupContext,
} from "../types"

export const PAGE_SIZE = 12

export interface ConfigPageController {
  readonly settings: SettingsPayloadSnapshot | null
  readonly channels: ChannelFeatureInfo[]
  readonly channelsLoaded: boolean
  readonly busyLabel: string | null
  readonly setupContext: SetupContext
  readonly providerGroupFilter: ProviderGroupKind | "all"
  readonly providerQuery: string
  providerOffset: number
  readonly activeProviderName: string
  readonly providerDraft: ProviderDraft | null
  readonly providerTestNotice: ProviderTestNotice | null
  clearProviderTest(): void
  presetDraft: PresetDraft | null
  selectedModelInfo: ProviderModelItem | null
  readonly savedPresetName: string
  readonly savedPresetIsPrimary: boolean
  readonly modelQuery: string
  modelOffset: number
  readonly modelCatalog: ProviderModelsResult | null
  readonly modelCatalogLoading: boolean
  readonly probeNotice: { ok: boolean; text: string } | null
  readonly sandboxCheckNotice: SandboxCheckNotice | null
  readonly oauthAccess: Map<string, OAuthAccessStatus>
  readonly oauthFlow: OAuthAuthorizationFlow | null
  oauthManualHelp: boolean
  readonly oauthSubmitted: boolean
  readonly activeChannelName: string
  readonly channelDraft: ChannelDraft | null
  readonly channelValidation: ChannelValidationResult | null
  readonly runtimeGroupId: string
  readonly searchQuery: string
  confirmActionKey: string | null

  findProvider(name: string): SettingsProvider | null
  activeConfiguredProvider(): SettingsProvider | null
  navigate(page: ConfigPage, options?: { resetSelection?: boolean; clearFeedback?: boolean }): void
  close(): void
  handleEscape(): void
  resetSelection(): void
  rebuildAndRender(): void
  renderAll(): void
  setFeedback(text: string, tone: RowTone): void
  openTextInput(session: InputSession): void
  jsonDraftRow(id: string, label: string, current: string, assign: (value: string) => void): ConfigRow

  loadAll(): Promise<void>
  loadChannels(force?: boolean): Promise<void>
  refreshSettings(notify?: boolean): Promise<SettingsPayloadSnapshot | null>
  checkOAuthAccounts(onlyProvider?: string, forceIndicator?: boolean): void
  loadModelsForProvider(providerName: string, refresh?: boolean): Promise<void>

  startQuickStart(group: ProviderGroupKind): void
  openProviderPicker(group: ProviderGroupKind | "all", ctx: SetupContext): void
  openProviderConnect(providerName: string, ctx: SetupContext): void
  openCustomProviderForm(ctx: SetupContext): void
  beginCreatePreset(returnPage: ConfigPage, preferredProvider?: string, fromQuickStart?: boolean): void
  openEditPreset(preset: SettingsModelPreset, returnPage: ConfigPage): void
  cyclePresetProvider(dir: -1 | 1): void
  openModelPicker(): void
  openManualModelInput(): void
  chooseModel(modelId: string, info: ProviderModelItem | null): void

  runProviderConnectionTest(provider: SettingsProvider | null, draft: ProviderDraft): Promise<void>
  saveCurrentProvider(advance?: boolean): Promise<void>
  saveCustomProvider(): Promise<void>
  saveCurrentPreset(): Promise<void>
  handlePresetRowShortcut(
    preset: SettingsModelPreset,
    orderIndex: number,
    orderedNames: string[],
    shortcut: string,
  ): boolean
  migrateLegacyModels(): Promise<void>
  deletePreset(name: string, leaveEditor?: boolean): Promise<void>
  runPresetProbe(presetName: string): Promise<void>

  startOAuthLogin(provider: SettingsProvider): Promise<void>
  openOAuthManualInput(flow: OAuthAuthorizationFlow): void
  cancelOAuthFlow(): void
  logoutOAuth(provider: SettingsProvider): Promise<void>

  openChannelDetail(channel: ChannelFeatureInfo): void
  validateChannel(channel: ChannelFeatureInfo, draft: ChannelDraft): Promise<void>
  saveChannel(enable: boolean): Promise<void>
  runChannelFeatureAction(action: "enable" | "disable", name: string, installOnly: boolean): Promise<void>

  openRuntimeGroup(groupId: string): void
  runSandboxCheck(): Promise<void>
  saveRuntimeFields(values: Record<string, unknown>, message: string): Promise<void>
  editRuntimeField(field: RuntimeFieldSpec): void
  nudgeRuntimeField(field: RuntimeFieldSpec, dir: -1 | 1): void
  mutateSettings(action: string, payload: Record<string, unknown>, successMessage: string): Promise<void>

  launchBrowser(url: string): Promise<boolean>
  copyAndNotify(text: string, notice: string): Promise<void>
  startNewChat(): void
}

export function safeParseObj(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}
