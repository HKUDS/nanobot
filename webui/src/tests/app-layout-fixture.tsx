import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { Window as HappyWindow } from "happy-dom";
import i18n from "@/i18n";
import { useSessions } from "@/hooks/useSessions";
import { clearStoredComposerDrafts } from "@/lib/composer-draft";
import { TOAST_ACTION_MS } from "@/components/ui/toast";
import type { NanobotClientOptions, StreamError } from "@/lib/nanobot-client";
import { ClientRunLedger } from "../../../packages/client-core/client-run-ledger";
import type {
  ActiveDialogueRow, ChatSummary, ConnectionStatus, SidebarStatePayload, WorkspaceScopePayload,
} from "@/lib/types";
import {
  consumeUrlBootstrapSecret, deriveWsUrl, fetchBootstrap,
  loadSavedSecret,
} from "@/lib/bootstrap";
import { preloadPairingCodePopup } from "@/components/pairing/ChannelPairing";
import { preloadHostSwitcherViews } from "@/components/remote/LazyHostSwitcher";
import { preloadRemoteConnectionsPage } from "@/components/remote/LazyRemoteConnectionsPage";
import { preloadHostCompatibilityDialog } from "@/components/remote/RemoteInstances";
import { SettingsView } from "@/components/shell/useShellNavigation";
import { LazyThreadShell } from "@/components/thread/lazy-thread-shell";
import { preloadThreadShellSubtrees } from "@/components/thread/ThreadShell";
import { preloadUpdateFlowDialog } from "@/providers/UpdateFlowProvider";
import App, { MissionControlView, preloadAuthForm } from "@/App";

(window as unknown as HappyWindow).happyDOM.settings.disableIframePageLoading = true;

export const scenario = {
  mockSessions: [] as ChatSummary[],
  mockDefaultChatId: null as string | null,
  startupRecovery: undefined as { id: string; count: number; expiresAt: number } | undefined,
  mockClientStatus: "idle" as ConnectionStatus,
  mockArchivedKeys: [] as string[],
  restoreBrowserFocus: undefined as (() => void) | undefined,
};

export const connectSpy = vi.fn();
export let clientOptions: NanobotClientOptions | undefined;
export const archiveSessionsSpy = vi.fn<(keys: string[], archived: boolean) => Promise<{ ok: true }>>();
export const createChatSpy = vi.fn().mockResolvedValue("chat-1");
export const deleteChatSpy = vi.fn();
export const toggleThemeSpy = vi.fn();
export const updateUrlSpy = vi.fn();
export const attachSpy = vi.fn();
export const setSidebarStateSpy = vi.fn();
export const requestMutationSpy = vi.fn();
export const discardTemporaryChatSpy = vi.fn();
const newTemporaryChatSpy = vi.fn<() => Promise<string>>();
export const sendMessageSpy = vi.fn();
export const sendSystemCommandSpy = vi.fn().mockResolvedValue(undefined);
export const setWorkspaceScopeSpy = vi.fn();
export const errorHandlers = new Set<(error: StreamError) => void>();
export const statusHandlers = new Set<(status: ConnectionStatus) => void>();
export const activeDialogueHandlers = new Set<(rows: ActiveDialogueRow[]) => void>();
export const updateActiveDialogueSpy = vi.fn();
let runs: ClientRunLedger;
export function setRunning(active: boolean) {
  runs.observe({ kind: "status", chatId: "chat-a", turnId: null,
    activity: active ? "running" : "idle", startedAt: active ? 12_345 : undefined });
}
export const sessionsChangedHandlers = new Set<() => void>();
function onSessionsChanged(handler: () => void) {
  sessionsChangedHandlers.add(handler);
  return () => { sessionsChangedHandlers.delete(handler); };
}
export const sessionUpdateHandlers = new Set<(
  chatId: string,
  scope?: string,
  workspaceScope?: WorkspaceScopePayload,
) => void>();
export const sidebarStateUpdateHandlers = new Set<(state: SidebarStatePayload) => void>();
export const pairingChangeHandlers = new Set<() => void>();
export const readyHandlers = new Set<() => void>();

export async function clickDeleteAction(action: HTMLElement) {
  fireEvent.click(action);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const dialog = screen.queryByRole("alertdialog");
  if (dialog) {
    const confirm = within(dialog).getAllByRole("button").at(-1);
    if (confirm) {
      fireEvent.click(confirm);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    }
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function getTopBar(): HTMLElement {
  return screen.getByTestId("workspace-top-bar");
}

export async function openTopBarGlobalMenu(topBar: HTMLElement = getTopBar()): Promise<HTMLElement> {
  fireEvent.pointerDown(within(topBar).getByTestId("topbar-global-menu"), { button: 0, ctrlKey: false });
  return await screen.findByRole("menu");
}

export async function clickTopBarMenuItem(name: string | RegExp, topBar: HTMLElement = getTopBar()): Promise<void> {
  const menu = await openTopBarGlobalMenu(topBar);
  fireEvent.click(within(menu).getByRole("menuitem", { name }));
}

export function queryDrawerButton(drawer: HTMLElement, name: string): HTMLElement | null {
  return within(drawer).queryByRole("button", { name })
    ?? within(drawer).queryByRole("button", { name: new RegExp(`^${escapeRegExp(name)}(?:\\b|\\s|$)`) });
}

export function getDrawerButton(drawer: HTMLElement, name: string): HTMLElement {
  const exact = within(drawer).queryAllByRole("button", { name });
  if (exact.length > 0) return exact[exact.length - 1];
  const prefixed = within(drawer).getAllByRole("button", { name: new RegExp(`^${escapeRegExp(name)}(?:\\b|\\s|$)`) });
  return prefixed[prefixed.length - 1];
}

export async function findDrawerButton(drawer: HTMLElement, name: string): Promise<HTMLElement> {
  return await waitFor(() => getDrawerButton(drawer, name));
}

export function setNavigatorPlatform(platform: string): void {
  Object.defineProperty(window.navigator, "platform", {
    configurable: true,
    value: platform,
  });
}

export function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response;
}

export function mockFetchRoutes(routes: Record<string, unknown>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const route = routes[String(input)]
        ?? (String(input) === "/api/workspaces?locations=1" ? routes["/api/workspaces"] : undefined)
        ?? (String(input) === "/api/webui/sidebar-state" ? {} : undefined);
      const body =
        typeof route === "function"
          ? await (route as () => unknown | Promise<unknown>)()
          : route;
      return body === undefined
        ? ({ ok: false, status: 404, json: async () => ({}) } as Response)
        : jsonResponse(body);
    }),
  );
}

export function currentMonthTimestamp(day: number, hour = 10, minute = 0): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), day, hour, minute).getTime();
}

export function baseSettingsPayload() {
  return {
    agent: {
      model: "openai/gpt-4o",
      provider: "auto",
      resolved_provider: "openai",
      has_api_key: true,
      model_preset: "default",
      max_tokens: 8192,
      context_window_tokens: 65536,
      temperature: 0.1,
      reasoning_effort: null,
      timezone: "UTC",
      tool_hint_max_length: 40,
    },
    model_presets: [{
      name: "default",
      active: true,
      is_default: true,
      model: "openai/gpt-4o",
      provider: "auto",
      max_tokens: 8192,
      context_window_tokens: 65536,
      temperature: 0.1,
      reasoning_effort: null,
    }],
    model_call_order: [],
    model_call_order_editable: false,
    providers: [],
    web_search: {
      provider: "duckduckgo",
      api_key_hint: null,
      base_url: null,
      max_results: 5,
      timeout: 30,
      providers: [{ name: "duckduckgo", label: "DuckDuckGo", credential: "none" }],
    },
    web: {
      enable: true,
      use_proxy: false,
      user_agent: null,
      search: { max_results: 5, timeout: 30 },
      fetch: { use_jina_reader: true },
    },
    image_generation: {
      enabled: false,
      provider: "openrouter",
      provider_configured: false,
      model: "openai/gpt-5.4-image-2",
      default_aspect_ratio: "1:1",
      default_image_size: "1K",
      max_images_per_turn: 4,
      save_dir: "generated",
      providers: [],
    },
    runtime: {
      config_path: "/tmp/config.json",
      workspace_path: "/tmp/workspace",
      gateway_host: "127.0.0.1",
      gateway_port: 18790,
      dream: {
        schedule: "every 2h",
      },
    },
    advanced: {
      restrict_to_workspace: false,
      webui_allow_local_service_access: true,
      webui_default_access_mode: "default",
      private_service_protection_enabled: true,
      ssrf_whitelist_count: 0,
      mcp_server_count: 0,
      exec_enabled: true,
      exec_sandbox: null,
      exec_path_prepend_set: false,
      exec_path_append_set: false,
    },
    requires_restart: false,
    restart_required_reasons: [],
    restart_required_sections: [],
  };
}

vi.mock("@/hooks/useSessions", async (importOriginal) => {
  const React = await import("react");
  const actual = await importOriginal<typeof import("@/hooks/useSessions")>();
  return {
    ...actual,
    useSessions: vi.fn(function useMockSessions(archivesLoaded = false) {
      const [allSessions, setSessions] = React.useState(scenario.mockSessions);
      const [archived, setArchived] = React.useState(scenario.mockArchivedKeys);
      const sessions = React.useMemo(() => archivesLoaded ? allSessions
        : allSessions.filter((session) => !archived.includes(session.key)), [allSessions, archived, archivesLoaded]);
      const archivedKeys = React.useMemo(() => archivesLoaded ? archived : [], [archived, archivesLoaded]);
      const refresh = React.useCallback(async () => { setArchived([...scenario.mockArchivedKeys]); }, []);
      React.useEffect(() => onSessionsChanged(refresh), [refresh]);
      return {
        sessions, archivesLoaded, archivedKeys,
        loading: false,
        error: null,
        refresh,
        createChat: async (scope?: WorkspaceScopePayload | null) => {
          const chatId = await createChatSpy(scope);
          const now = new Date().toISOString();
          setSessions((prev: ChatSummary[]) => [
            {
              key: `websocket:${chatId}`,
              channel: "websocket",
              chatId,
              createdAt: now,
              updatedAt: now,
              title: "",
              preview: "",
              workspaceScope: scope ?? null,
            },
            ...prev.filter((session) => session.chatId !== chatId),
          ]);
          return chatId;
        },
        forkChat: async () => "fork-chat",
        forgetOptimisticChats: (keys: string[]) => {
          const removed = new Set(allSessions.filter(s => s.projectLocked === false && keys.includes(s.key)).map(s => s.key));
          setSessions(prev => prev.filter(s => !removed.has(s.key)));
          return removed;
        },
        deleteChat: async (key: string, options?: { confirmedAutomationIds?: string[] }) => {
          const result = options === undefined ? await deleteChatSpy(key) : await deleteChatSpy(key, options);
          if (result && !result.deleted) return result;
          setSessions((prev: ChatSummary[]) => prev.filter((s) => s.key !== key));
          return { deleted: true };
        },
      };
    }),
  };
});

vi.mock("@/hooks/useTheme", async () => {
  const React = await import("react");
  return {
    ThemeProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    useTheme: () => ({
      theme: "light" as const,
      preference: "light" as const,
      setTheme: vi.fn(),
      toggle: toggleThemeSpy,
    }),
    useThemeValue: () => "light" as const,
  };
});

vi.mock("@/lib/bootstrap", () => ({
  BootstrapAuthRequiredError: class BootstrapAuthRequiredError extends Error {
    constructor(message = "bootstrap authentication required") {
      super(message);
      this.name = "BootstrapAuthRequiredError";
    }
  },
  fetchBootstrap: vi.fn().mockResolvedValue({
    token: "tok",
    api_token: "api-tok",
    ws_path: "/",
    expires_in: 300,
  }),
  deriveWsUrl: vi.fn(() => "ws://test"),
  consumeUrlBootstrapSecret: vi.fn(() => ""),
  loadSavedSecret: vi.fn(() => ""),
  saveSecret: vi.fn(),
  clearSavedSecret: vi.fn(),
}));

vi.mock("@/lib/nanobot-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/nanobot-client")>();
  const { createSessionCatalog } = await import("@/lib/session-catalog");
  class MockClient {
    private readonly identities: InstanceType<typeof actual.NanobotClient>;
    readonly sessionCatalog: ReturnType<typeof createSessionCatalog>;
    get threadCache() { return this.identities.threadCache; }
    constructor(options: NanobotClientOptions) {
      clientOptions = options;
      this.identities = new actual.NanobotClient(options);
      this.sessionCatalog = createSessionCatalog(this, options.reloadCache);
    }
    onTaskNotice = () => () => {};
    onActiveDialogues = (handler: (rows: ActiveDialogueRow[]) => void) => {
      activeDialogueHandlers.add(handler);
      return () => activeDialogueHandlers.delete(handler);
    };
    requestActiveDialogues = vi.fn();
    updateActiveDialogue = updateActiveDialogueSpy;
    get status() { return scenario.mockClientStatus; }
    setWorkspaceScope = setWorkspaceScopeSpy;
    defaultChatId = scenario.mockDefaultChatId;
    get startupRecovery() { return scenario.startupRecovery; }
    sendSystemCommand = sendSystemCommandSpy;
    connect = connectSpy;
    onStatus = (handler: (status: ConnectionStatus) => void) => {
      statusHandlers.add(handler);
      return () => statusHandlers.delete(handler);
    };
    onRuntimeModelUpdate = () => () => {};
    onPairingChange = (handler: () => void) => {
      pairingChangeHandlers.add(handler);
      return () => pairingChangeHandlers.delete(handler);
    };
    onReady = (handler: () => void) => {
      readyHandlers.add(handler);
      return () => readyHandlers.delete(handler);
    };
    onError = (handler: (error: StreamError) => void) => {
      errorHandlers.add(handler);
      return () => errorHandlers.delete(handler);
    };
    onChat = () => () => {};
    onTranscript = () => () => {};
    onSessionUpdate = (handler: (
      chatId: string,
      scope?: string,
      workspaceScope?: WorkspaceScopePayload,
    ) => void) => {
      sessionUpdateHandlers.add(handler);
      return () => sessionUpdateHandlers.delete(handler);
    };
    onSidebarStateUpdate = (handler: (state: SidebarStatePayload) => void) => {
      sidebarStateUpdateHandlers.add(handler);
      return () => sidebarStateUpdateHandlers.delete(handler);
    };
    get subagentTasks() { return this.identities.subagentTasks; }
    get stops() { return this.identities.stops; }
    runStore = runs;
    onRunStatus = () => () => {};
    onRunCompletion = () => () => {};
    getRunState = (chatId: string) => this.runStore.getSnapshot(chatId);
    restorePendingRun = vi.fn();
    getRunTurnId = () => null;
    getUnsettledRunChatIds = () => [];
    forkChat = vi.fn();
    sessionKeyForChat = (chatId: string) => this.sessionCatalog.sessionKeyForChat(chatId);
    getRunGeneration = () => 0;
    hasUnsettledRun = () => false;
    canReconcileCanonicalCompletion = () => true;
    reconcileCanonicalCompletion = () => true;
    fenceCanonicalCompletedTurns = vi.fn();
    getGoalState = () => undefined;
    sendMessage = sendMessageSpy;
    newChat = vi.fn();
    newTemporaryChat = newTemporaryChatSpy;
    attach = attachSpy;
    archiveSessions = archiveSessionsSpy;
    onSessionsChanged = onSessionsChanged;
    setSidebarState = setSidebarStateSpy;
    requestMutation = requestMutationSpy;
    discardTemporaryChat = discardTemporaryChatSpy;
    close = vi.fn();
    updateUrl = updateUrlSpy;
    updateMaxFrameBytes = vi.fn();
  }

  return { ...actual, NanobotClient: MockClient };
});

const defaultUseSessions = vi.mocked(useSessions).getMockImplementation()!;

export async function resetAppScenario(): Promise<void> {
  cleanup();
  clearStoredComposerDrafts("ws://test/");
  scenario.restoreBrowserFocus?.();
  scenario.restoreBrowserFocus = undefined;
  Reflect.deleteProperty(window, "nanobotHost");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.documentElement.classList.remove("native-host");
  document.documentElement.lang = "";
  document.title = "";
  document.body.style.pointerEvents = "";

  localStorage.clear();
  sessionStorage.clear();
  await i18n.changeLanguage("en");
  localStorage.setItem("nanobot.locale", "en");
  scenario.mockSessions = [];
  vi.mocked(useSessions).mockImplementation(defaultUseSessions);
  connectSpy.mockClear();
  clientOptions = undefined;
  updateUrlSpy.mockClear();
  scenario.mockArchivedKeys = [];
  archiveSessionsSpy.mockReset().mockImplementation(async (keys, archived) => {
    scenario.mockArchivedKeys = archived ? [...new Set([...scenario.mockArchivedKeys, ...keys])]
      : scenario.mockArchivedKeys.filter((key) => !keys.includes(key));
    return { ok: true };
  });
  createChatSpy.mockReset().mockResolvedValue("chat-1");
  deleteChatSpy.mockReset();
  toggleThemeSpy.mockReset();
  attachSpy.mockReset();
  setSidebarStateSpy.mockReset().mockImplementation(
    async (state: SidebarStatePayload) => state,
  );
  requestMutationSpy.mockReset();
  discardTemporaryChatSpy.mockReset();
  let temporaryChatCounter = 0;
  newTemporaryChatSpy.mockReset().mockImplementation(async () => (
    `00000000-0000-4000-8000-${String(++temporaryChatCounter).padStart(12, "0")}`
  ));
  sendMessageSpy.mockReset();
  sendSystemCommandSpy.mockReset().mockResolvedValue(undefined);
  scenario.mockDefaultChatId = null;
  scenario.startupRecovery = undefined;
  scenario.mockClientStatus = "idle";
  setWorkspaceScopeSpy.mockClear();
  errorHandlers.clear();
  statusHandlers.clear();
  activeDialogueHandlers.clear();
  updateActiveDialogueSpy.mockClear();
  runs = new ClientRunLedger();
  sessionUpdateHandlers.clear();
  sessionsChangedHandlers.clear();
  sidebarStateUpdateHandlers.clear();
  pairingChangeHandlers.clear();
  readyHandlers.clear();
  window.history.replaceState(null, "", "/");
  sessionStorage.removeItem("nanobot.remote-instance");
  setNavigatorPlatform("Linux x86_64");
  localStorage.removeItem("nanobot-webui.sidebar");
  localStorage.removeItem("nanobot-webui.sidebar.width");
  localStorage.removeItem("nanobot-webui.sidebar.session-updates.v1");
  localStorage.removeItem("nanobot-webui.restartStartedAt");
  localStorage.removeItem("nanobot-webui.restartRoute");
  vi.mocked(fetchBootstrap).mockReset().mockResolvedValue({
    token: "tok",
    api_token: "api-tok",
    ws_path: "/",
    expires_in: 300,
  });
  vi.mocked(deriveWsUrl).mockReset().mockReturnValue("ws://test");
  vi.mocked(loadSavedSecret).mockReset().mockReturnValue("");
  vi.mocked(consumeUrlBootstrapSecret).mockReset().mockReturnValue("");
  mockFetchRoutes({});
}

beforeEach(async () => {
  await Promise.all([
    preloadPairingCodePopup(),
    preloadHostSwitcherViews(),
    preloadHostCompatibilityDialog(),
    preloadRemoteConnectionsPage(),
    preloadAuthForm(),
    preloadUpdateFlowDialog(),
    SettingsView.preload(),
    MissionControlView.preload(),
    LazyThreadShell.preload(),
    preloadThreadShellSubtrees(),
  ]);
  await resetAppScenario();
});

afterEach(() => {
  cleanup();
  clearStoredComposerDrafts("ws://test/");
  scenario.restoreBrowserFocus?.();
  scenario.restoreBrowserFocus = undefined;
  Reflect.deleteProperty(window, "nanobotHost");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

export async function archiveComposer(expire: boolean) {
  const menu = await openTopBarGlobalMenu();
  vi.useFakeTimers();
  try {
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Archive session" }));
    expect(window.location.hash).toBe("#/overview");
    expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
    expect(archiveSessionsSpy).not.toHaveBeenCalled();
    if (expire) {
      await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
      expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    }
  } finally { vi.useRealTimers(); }
}

export const topicKey = (id: string) => `websocket:chat-${id}`;
export function archiveTopics(ids: string[], draft?: string): ChatSummary[] {
  return ids.map(id => ({ key: topicKey(id), channel: "websocket", chatId: `chat-${id}`,
    createdAt: "2026-04-16T10:00:00Z", updatedAt: "2026-04-16T10:00:00Z", title: `Topic ${id}`, preview: "", projectLocked: id !== draft }));
}

export async function openArchiveTarget(target: string, sidebar: object, topics = archiveTopics(["a", "b"])) {
  scenario.mockSessions = topics;
  mockFetchRoutes({ "/api/webui/sidebar-state": sidebar });
  window.history.replaceState(null, "", `/#/chat/${encodeURIComponent(target)}`);
  render(<App />);
  await screen.findByTestId("workspace-top-bar");
  act(() => statusHandlers.forEach(handler => handler("open")));
  await act(async () => { await import("@/components/thread/ThreadShell"); });
}
