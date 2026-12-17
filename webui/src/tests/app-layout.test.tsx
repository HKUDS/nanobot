import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window as HappyWindow } from "happy-dom";

import i18n from "@/i18n";
import { DEFAULT_TRANSCRIPTION_SETTINGS } from "@/components/settings/capabilities/TranscriptionSettings";
import { useSessions } from "@/hooks/useSessions";
import { clearStoredComposerDrafts } from "@/lib/composer-draft";
import { TOAST_ACTION_MS } from "@/components/ui/toast";
import type { NanobotClientOptions, StreamError } from "@/lib/nanobot-client";
import { ClientRunLedger } from "../../../packages/client-core/client-run-ledger";
import { ReloadCache } from "@/lib/reload-cache";
import type {
  ActiveDialogueRow,
  ChatSummary,
  ConnectionStatus,
  SessionAutomationJob,
  SidebarStatePayload,
  WorkspaceScopePayload,
} from "@/lib/types";

(window as unknown as HappyWindow).happyDOM.settings.disableIframePageLoading = true;

const connectSpy = vi.fn();
let clientOptions: NanobotClientOptions | undefined;
const archiveSessionsSpy = vi.fn<(keys: string[], archived: boolean) => Promise<{ ok: true }>>();
const createChatSpy = vi.fn().mockResolvedValue("chat-1");
const deleteChatSpy = vi.fn();
const toggleThemeSpy = vi.fn();
const updateUrlSpy = vi.fn();
const attachSpy = vi.fn();
const setSidebarStateSpy = vi.fn();
const requestMutationSpy = vi.fn();
const discardTemporaryChatSpy = vi.fn();
const newTemporaryChatSpy = vi.fn<() => Promise<string>>();
const sendMessageSpy = vi.fn();
const sendSystemCommandSpy = vi.fn().mockResolvedValue(undefined);
let mockDefaultChatId: string | null = null;
let mockClientStatus: ConnectionStatus = "idle";
const setWorkspaceScopeSpy = vi.fn();
const errorHandlers = new Set<(error: StreamError) => void>();
const statusHandlers = new Set<(status: ConnectionStatus) => void>();
const activeDialogueHandlers = new Set<(rows: ActiveDialogueRow[]) => void>();
const updateActiveDialogueSpy = vi.fn();
let runs: ClientRunLedger;
function setRunning(active: boolean) {
  runs.observe({ kind: "status", chatId: "chat-a", turnId: null,
    activity: active ? "running" : "idle", startedAt: active ? 12_345 : undefined });
}
const sessionsChangedHandlers = new Set<() => void>();
function onSessionsChanged(handler: () => void) {
  sessionsChangedHandlers.add(handler);
  return () => { sessionsChangedHandlers.delete(handler); };
}
const sessionUpdateHandlers = new Set<(
  chatId: string,
  scope?: string,
  workspaceScope?: WorkspaceScopePayload,
) => void>();
const sidebarStateUpdateHandlers = new Set<(state: SidebarStatePayload) => void>();
const pairingChangeHandlers = new Set<() => void>();
const readyHandlers = new Set<() => void>();
let mockSessions: ChatSummary[] = [];
let mockArchivedKeys: string[] = [];

async function clickDeleteAction(action: HTMLElement) {
  fireEvent.click(action);
  // Flush menu dismissal and Happy DOM's aria-hidden observer before timing Undo.
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getTopBar(): HTMLElement {
  return screen.getByTestId("workspace-top-bar");
}

async function openTopBarGlobalMenu(topBar: HTMLElement = getTopBar()): Promise<HTMLElement> {
  fireEvent.pointerDown(within(topBar).getByTestId("topbar-global-menu"), { button: 0, ctrlKey: false });
  return await screen.findByRole("menu");
}

async function clickTopBarMenuItem(name: string | RegExp, topBar: HTMLElement = getTopBar()): Promise<void> {
  const menu = await openTopBarGlobalMenu(topBar);
  fireEvent.click(within(menu).getByRole("menuitem", { name }));
}

function queryDrawerButton(drawer: HTMLElement, name: string): HTMLElement | null {
  return within(drawer).queryByRole("button", { name })
    ?? within(drawer).queryByRole("button", { name: new RegExp(`^${escapeRegExp(name)}(?:\\b|\\s|$)`) });
}

function getDrawerButton(drawer: HTMLElement, name: string): HTMLElement {
  const exact = within(drawer).queryAllByRole("button", { name });
  if (exact.length > 0) return exact[exact.length - 1];
  const prefixed = within(drawer).getAllByRole("button", { name: new RegExp(`^${escapeRegExp(name)}(?:\\b|\\s|$)`) });
  return prefixed[prefixed.length - 1];
}

async function findDrawerButton(drawer: HTMLElement, name: string): Promise<HTMLElement> {
  return await waitFor(() => getDrawerButton(drawer, name));
}

function setNavigatorPlatform(platform: string): void {
  Object.defineProperty(window.navigator, "platform", {
    configurable: true,
    value: platform,
  });
}

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response;
}

function mockFetchRoutes(routes: Record<string, unknown>): void {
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

function currentMonthTimestamp(day: number, hour = 10, minute = 0): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), day, hour, minute).getTime();
}

function baseSettingsPayload() {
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
      label: "Default",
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
      const [allSessions, setSessions] = React.useState(mockSessions);
      const [archived, setArchived] = React.useState(mockArchivedKeys);
      const sessions = React.useMemo(() => archivesLoaded ? allSessions
        : allSessions.filter((session) => !archived.includes(session.key)), [allSessions, archived, archivesLoaded]);
      const archivedKeys = React.useMemo(() => archivesLoaded ? archived : [], [archived, archivesLoaded]);
      const refresh = React.useCallback(async () => { setArchived([...mockArchivedKeys]); }, []);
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
    get status() { return mockClientStatus; }
    setWorkspaceScope = setWorkspaceScopeSpy;
    defaultChatId = mockDefaultChatId;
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

import {
  BootstrapAuthRequiredError,
  consumeUrlBootstrapSecret,
  deriveWsUrl,
  fetchBootstrap,
  loadSavedSecret,
} from "@/lib/bootstrap";
import App from "@/App";
import { openOverview } from "./open-overview";
import { mockBrowserFocus } from "./browser-focus";

const defaultUseSessions = vi.mocked(useSessions).getMockImplementation()!;

describe("App layout", () => {
  let restoreBrowserFocus: (() => void) | undefined;

  async function resetAppScenario(): Promise<void> {
    cleanup();
    clearStoredComposerDrafts("ws://test/");
    restoreBrowserFocus?.();
    restoreBrowserFocus = undefined;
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
    mockSessions = [];
    vi.mocked(useSessions).mockImplementation(defaultUseSessions);
    connectSpy.mockClear();
    clientOptions = undefined;
    updateUrlSpy.mockClear();
    mockArchivedKeys = [];
    archiveSessionsSpy.mockReset().mockImplementation(async (keys, archived) => {
      mockArchivedKeys = archived ? [...new Set([...mockArchivedKeys, ...keys])]
        : mockArchivedKeys.filter((key) => !keys.includes(key));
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
    mockDefaultChatId = null;
    mockClientStatus = "idle";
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
    await resetAppScenario();
  });

  afterEach(() => {
    cleanup();
    clearStoredComposerDrafts("ws://test/");
    restoreBrowserFocus?.();
    restoreBrowserFocus = undefined;
    Reflect.deleteProperty(window, "nanobotHost");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps document skeletons during bootstrap", async () => {
    for (const surface of ["skills", "apps", "channels", "automations", "settings", "chat"]) {
      await resetAppScenario();
      window.history.replaceState(null, "", `/#/${surface}`);
      vi.mocked(fetchBootstrap).mockReturnValueOnce(new Promise(() => {}));
      render(<App />);
      expect(screen.getByRole("main")).toHaveAttribute("aria-busy", "true");
      expect(screen.getByRole("main")).toHaveAttribute("data-startup-surface", surface);
      expect(screen.getByRole("status")).toHaveTextContent("Loading nanobot");
    }

    // Bare `/` keeps an embedded overview skeleton while initial sessions load instead of flashing blank.
    await resetAppScenario();
    {
      vi.mocked(useSessions).mockReturnValue({
        sessions: [],
        archivedKeys: [],
        archivesLoaded: false,
        loading: true,
        initialLoading: true,
        error: null,
        refresh: vi.fn().mockResolvedValue(undefined),
        createChat: vi.fn(),
        forkChat: vi.fn(),
        deleteChat: vi.fn(),
        forgetOptimisticChats: vi.fn(() => new Set<string>()),
      });
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const main = screen.getByRole("main");
      expect(main.querySelector('[data-startup-surface="overview"][aria-busy="true"]')).not.toBeNull();
    }

    // Bootstrap HTTP 500 exposes Retry, Reload page, and Sign in recovery actions.
    await resetAppScenario();
    {
      vi.mocked(loadSavedSecret).mockReturnValue("saved-secret");
      vi.mocked(fetchBootstrap)
        .mockRejectedValueOnce(new Error("bootstrap failed: HTTP 500"))
        .mockResolvedValueOnce({
          token: "tok",
          api_token: "api-tok",
          ws_path: "/",
          expires_in: 300,
        });
      const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
      try {
        render(<App />);
        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Couldn't reach nanobot");
        expect(alert).toHaveTextContent("bootstrap failed: HTTP 500");

        fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
        expect(reload).toHaveBeenCalledOnce();

        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        await waitFor(() => expect(fetchBootstrap).toHaveBeenCalledTimes(2));
        expect(fetchBootstrap).toHaveBeenLastCalledWith("", "saved-secret");
        await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      } finally {
        reload.mockRestore();
      }
    }

    await resetAppScenario();
    {
      vi.mocked(fetchBootstrap).mockRejectedValueOnce(new Error("bootstrap failed: HTTP 500"));
      render(<App />);
      await screen.findByRole("alert");
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      expect(await screen.findByRole("heading", { level: 1, name: "Connect to nanobot" })).toBeInTheDocument();
    }
  });

  it("handles auth sign-in form states, language switch, help dialog, and URL bootstrapSecret", async () => {
    for (const savedPassword of ["", "stale-password"]) {
      await resetAppScenario();
      vi.mocked(loadSavedSecret).mockReturnValueOnce(savedPassword);
      vi.mocked(fetchBootstrap).mockRejectedValueOnce(
        new BootstrapAuthRequiredError("bootstrap failed: HTTP 401"),
      );

      render(<App />);

      expect(await screen.findByRole("heading", { level: 1, name: "Connect to nanobot" }))
        .toBeInTheDocument();
      const password = screen.getByLabelText("WebUI password");
      expect(password).not.toHaveAttribute("aria-describedby");
      expect(password).toHaveAttribute(
        "autocomplete",
        "current-password",
      );
      expect(password).toHaveValue("");
      expect(password).toHaveFocus();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(fetchBootstrap).toHaveBeenCalledWith("", savedPassword);
      expect(connectSpy).not.toHaveBeenCalled();
    }

    await resetAppScenario();
    {
      vi.mocked(fetchBootstrap).mockRejectedValueOnce(
        new Error("bootstrap failed: HTTP 401"),
      );
      const user = userEvent.setup();

      render(<App />);

      await user.type(await screen.findByLabelText("WebUI password"), "draft-password");
      await screen.findByRole("combobox", { name: "Change language" });
      await user.tab({ shift: true });
      await user.tab({ shift: true });
      expect(screen.getByRole("combobox", { name: "Change language" })).toHaveFocus();
      await user.keyboard("{Enter}");
      await screen.findByRole("listbox");
      await user.keyboard("{ArrowDown}{Enter}");

      expect(await screen.findByRole("heading", { name: "连接到 nanobot" }))
        .toBeInTheDocument();
      const password = screen.getByLabelText("WebUI 密码");
      expect(password).toHaveValue("draft-password");
      expect(password).toHaveAttribute("placeholder", "WebUI 密码");
      expect(screen.getByRole("button", { name: "连接" })).toBeEnabled();
      expect(document.documentElement.lang).toBe("zh-CN");
      expect(localStorage.getItem("nanobot.locale")).toBe("zh-CN");
      expect(fetchBootstrap).toHaveBeenCalledTimes(1);
      expect(connectSpy).not.toHaveBeenCalled();
    }

    await resetAppScenario();
    {
      vi.mocked(fetchBootstrap).mockRejectedValueOnce(
        new Error("bootstrap failed: HTTP 401"),
      );
      const user = userEvent.setup();

      render(<App />);

      const password = await screen.findByLabelText("WebUI password");
      await user.type(password, "draft-password");
      await user.tab({ shift: true });
      const helpTitle = "Where can I find the password?";
      const [help, inlineHelp] = screen.getAllByRole("button", { name: helpTitle });
      expect(help).toHaveFocus();
      expect(inlineHelp).toBeVisible();
      expect(await screen.findByRole("tooltip")).toHaveTextContent(helpTitle);

      await user.keyboard("{Enter}");

      const dialog = await screen.findByRole("dialog", { name: helpTitle });
      expect(dialog).toHaveFocus();
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      expect(dialog).toHaveTextContent("nanobot webui --no-open");
      expect(dialog).toHaveTextContent("bootstrapSecret");
      expect(dialog).toHaveTextContent("~/.nanobot/config.json");
      expect(dialog).toHaveTextContent("channels.websocket.tokenIssueSecret");
      expect(dialog).toHaveTextContent("If that value is empty, use channels.websocket.token.");

      await user.keyboard("{Escape}");

      await waitFor(() => expect(help).toHaveFocus());
      expect(dialog).not.toBeInTheDocument();
      expect(password).toHaveValue("draft-password");
      expect(fetchBootstrap).toHaveBeenCalledTimes(1);

      // Inline card entry opens the same help dialog and restores focus back to itself.
      await user.click(inlineHelp);
      const inlineDialog = await screen.findByRole("dialog", { name: helpTitle });
      expect(inlineDialog).toHaveTextContent("nanobot webui --no-open");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(inlineHelp).toHaveFocus());
    }

    await resetAppScenario();
    {
      const actualBootstrap = await vi.importActual<typeof import("@/lib/bootstrap")>("@/lib/bootstrap");
      vi.mocked(consumeUrlBootstrapSecret).mockImplementation(actualBootstrap.consumeUrlBootstrapSecret);
      try {
        vi.mocked(fetchBootstrap)
          .mockRejectedValueOnce(new BootstrapAuthRequiredError("bootstrap failed: HTTP 401"))
          .mockResolvedValueOnce({
            ws_path: "/ws",
            token: "tok",
            api_token: "api-tok",
            model_name: "openai/gpt-4o",
          });
        mockFetchRoutes({
          "/api/settings": baseSettingsPayload(),
          "/api/workspaces": {
            default_scope: { project_path: "/tmp/ws", access_mode: "default" },
            controls: { can_browse: false, can_switch: false, favorite_projects: [] },
          },
          "/api/skills": { skills: [] },
          "/api/commands": { commands: [] },
          "/api/sessions": { sessions: [], archived_keys: [] },
        });

        render(<App />);
        expect(await screen.findByLabelText("WebUI password")).toBeInTheDocument();

        act(() => {
          window.history.replaceState(null, "", "/#/?bootstrapSecret=terminal-secret");
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });

        await waitFor(() => {
          expect(fetchBootstrap).toHaveBeenLastCalledWith("", "terminal-secret");
        });
        expect(window.location.hash).toBe("#/");
        expect(window.location.href).not.toContain("terminal-secret");
        await waitFor(() => {
          expect(screen.queryByLabelText("WebUI password")).not.toBeInTheDocument();
        });
      } finally {
        vi.mocked(consumeUrlBootstrapSecret).mockImplementation(() => "");
      }
    }
  }, 20_000);

  it("validates auth password visibility, empty input, submission lifecycle, and persistent errors", async () => {
    {
      vi.mocked(fetchBootstrap).mockRejectedValueOnce(
        new Error("bootstrap failed: HTTP 401"),
      );
      const user = userEvent.setup();

      render(<App />);

      const password = await screen.findByLabelText("WebUI password");
      await user.type(password, "correct horse battery staple");
      expect(password).toHaveAttribute("type", "password");

      await user.click(screen.getByRole("button", { name: "Show password" }));

      expect(password).toHaveAttribute("type", "text");
      expect(password).toHaveValue("correct horse battery staple");
      const hidePassword = screen.getByRole("button", { name: "Hide password" });
      expect(hidePassword).toHaveFocus();

      await user.click(hidePassword);

      expect(password).toHaveAttribute("type", "password");
      expect(password).toHaveValue("correct horse battery staple");
      expect(screen.getByRole("button", { name: "Show password" })).toHaveFocus();
    }

    await resetAppScenario();
    {
      vi.mocked(fetchBootstrap).mockRejectedValue(
        new Error("bootstrap failed: HTTP 401"),
      );

      render(<App />);

      const password = await screen.findByLabelText("WebUI password");
      const connect = screen.getByRole("button", { name: "Connect" });
      expect(connect).toBeEnabled();
      fireEvent.click(connect);

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Enter password",
      );
      expect(password).toHaveAttribute("aria-invalid", "true");
      expect(password).toHaveAccessibleDescription("Enter password");
      expect(password).toHaveFocus();
      fireEvent.change(password, { target: { value: "   " } });
      fireEvent.click(connect);
      expect(password).toHaveValue("");
      expect(password).toHaveAccessibleDescription("Enter password");
      expect(fetchBootstrap).toHaveBeenCalledTimes(1);
    }

    await resetAppScenario();
    {
      let rejectAttempt!: (error: Error) => void;
      vi.mocked(fetchBootstrap)
        .mockRejectedValueOnce(new Error("bootstrap failed: HTTP 401"))
        .mockReturnValueOnce(new Promise((_, reject) => { rejectAttempt = reject; }));
      const user = userEvent.setup();

      render(<App />);

      const password = await screen.findByLabelText("WebUI password");
      const submit = screen.getByRole("button", { name: "Connect" });
      await user.type(password, "wrong-password");
      await user.click(screen.getByRole("button", { name: "Show password" }));
      await user.click(submit);

      expect(screen.getByLabelText("WebUI password")).toBe(password);
      expect(submit).toBeDisabled();
      expect(submit).toHaveAttribute("aria-busy", "true");
      expect(password).toHaveAttribute("readonly");
      expect(fetchBootstrap).toHaveBeenCalledTimes(2);
      expect(fetchBootstrap).toHaveBeenLastCalledWith("", "wrong-password");

      await act(async () => rejectAttempt(new Error("bootstrap failed: HTTP 401")));

      expect(screen.getByRole("alert")).toHaveTextContent("Incorrect password");
      expect(screen.getByLabelText("WebUI password")).toBe(password);
      expect(submit).toBeEnabled();
      expect(password).toHaveAccessibleDescription("Incorrect password");
      expect(password).toHaveValue("");
      expect(password).toHaveAttribute("type", "password");
      expect(password).toHaveAttribute("aria-invalid", "true");
      expect(password).toHaveFocus();
      expect(connectSpy).not.toHaveBeenCalled();
      await user.type(password, "retry-password");
      expect(password).toHaveValue("retry-password");
      expect(password).not.toHaveAccessibleDescription();
      expect(password).not.toHaveAttribute("aria-invalid");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      vi.mocked(fetchBootstrap).mockRejectedValue(
        new Error("bootstrap failed: HTTP 401"),
      );
      render(<App />);
      const password = await screen.findByLabelText("WebUI password");
      vi.useFakeTimers();
      try {
        fireEvent.click(screen.getByRole("button", { name: "Connect" }));
        act(() => vi.advanceTimersByTime(5_000));
        expect(screen.getByRole("alert")).toHaveTextContent("Enter password");
        expect(password).toHaveAccessibleDescription("Enter password");
        expect(password).toHaveFocus();

        await act(async () => {
          fireEvent.change(password, { target: { value: "wrong-password" } });
          fireEvent.click(screen.getByRole("button", { name: "Connect" }));
        });
        const retryPassword = screen.getByLabelText("WebUI password");
        act(() => vi.advanceTimersByTime(5_000));
        expect(screen.getByRole("alert")).toHaveTextContent("Incorrect password");
        expect(retryPassword).toHaveAccessibleDescription("Incorrect password");
        expect(retryPassword).toHaveAttribute("aria-invalid", "true");
        expect(retryPassword).toHaveFocus();
      } finally {
        vi.useRealTimers();
      }
    }
  }, 20_000);

  it("enforces desktop settings layout, single load, attachment errors, and first-run model setup", async () => {
    {
      mockSessions = [{
        key: "websocket:chat-a",
        channel: "websocket",
        chatId: "chat-a",
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        preview: "First chat",
      }];
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("1024px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
        removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      const { container } = render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());

      const main = container.querySelector("main");
      expect(main).toBeInTheDocument();
      expect(main).not.toHaveAttribute("style");
      const topBar = getTopBar();
      expect(topBar).toBeInTheDocument();
      await openOverview();
      expect(main).not.toHaveAttribute("style");
    }

    await resetAppScenario();
    {
      window.location.hash = "#/settings";
      mockFetchRoutes({ "/api/settings": baseSettingsPayload(), "/api/settings/usage": { days: [] } });
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      expect(await screen.findByRole("navigation", { name: "Settings sections" })).toBeInTheDocument();
      expect(await screen.findByText("Token usage")).toBeInTheDocument();
      const reads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === "/api/settings");
      expect(reads()).toHaveLength(1);
      fireEvent.click(within(getTopBar()).getByTestId("topbar-back-to-chat"));
      await screen.findByRole("heading", { level: 1, name: "New topic" });
      expect(reads()).toHaveLength(1);
    }

    await resetAppScenario();
    {
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      const { container } = render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      const composer = await screen.findByRole("textbox", { name: /^Message / });
      const topBar = getTopBar();
      fireEvent.change(composer.closest("form")!.querySelector('input[type="file"]')!, {
        target: { files: [new File([], "empty.csv", { type: "text/csv" })] },
      });
      const notice = screen.getByText("Empty files cannot be attached");
      expect(notice).toBeVisible();
      await clickTopBarMenuItem(/^Settings/, topBar);
      await act(async () => { await import("@/components/settings/SettingsView"); });

      const settingsNav = screen.getByRole("navigation", { name: "Settings sections" });
      expect(settingsNav).toBeInTheDocument();
      expect(within(topBar).getByTestId("topbar-back-to-chat")).toBeInTheDocument();
      expect(within(container.querySelector("main")!).queryByRole("button", { name: "Back to chat" })).not.toBeInTheDocument();
      expect(container.querySelectorAll("main")).toHaveLength(1);

      fireEvent.click(within(topBar).getByTestId("topbar-back-to-chat"));
      await waitFor(() => expect(notice).toBeVisible());
      fireEvent.click(within(notice.closest("[data-toast-tone]") as HTMLElement).getByRole("button", { name: "Dismiss" }));
      expect(notice).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      const user = userEvent.setup();
      const base = baseSettingsPayload();
      mockFetchRoutes({
        "/api/settings": {
          ...base,
          agent: {
            ...base.agent,
            model: "",
            resolved_provider: "",
            has_api_key: false,
            model_preset: "",
          },
          model_presets: [],
          model_call_order: [],
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await user.click(await screen.findByRole("button", { name: "Set up model" }));

      expect(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Model presets" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Manage providers" }));
      expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Add provider" })).toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "Choose model" })).not.toBeInTheDocument();
    }
  }, 20_000);

  it("opens Apps catalog and preserves focus and independent searches across sections", async () => {
    {
      mockSessions = [{ key: "websocket:chat-a", channel: "websocket", chatId: "chat-a", createdAt: null, updatedAt: null, preview: "First chat" }];
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0 },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await within(topBar).findByRole("button", { name: "Switch host" });
      const menu = await openTopBarGlobalMenu(topBar);
      expect(within(menu).getByRole("menuitem", { name: /^Apps/ })).toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: /^Automations/ })).toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: /^Settings/ })).toBeInTheDocument();
      fireEvent.click(within(menu).getByRole("menuitem", { name: /^Apps/ }));
      await act(async () => { await import("@/components/settings/SettingsView"); });
      const sections = await screen.findByRole("group", { name: "Apps" });
      expect(within(sections).getAllByRole("button").map((button) => button.textContent)).toEqual(["Tools", "Skills", "Channels"]);
      expect(within(sections).getByRole("button", { name: "Tools" })).toHaveAttribute("aria-pressed", "true");
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0 },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/settings/nanobot-features": { features: [], enabled_count: 0 },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await clickTopBarMenuItem(/^Apps/, topBar);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      await screen.findByRole("button", { name: "Tools", pressed: true });
      const search = screen.getByLabelText("Search tools");
      fireEvent.change(search, { target: { value: "mcp" } });
      fireEvent.click(screen.getByRole("button", { name: "Channels" }));
      expect(await screen.findByRole("searchbox", { name: "Search channels" })).toBe(search);
      expect(search).toHaveValue("");
      expect(window.location.hash).toBe("#/apps?section=channels");
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Channels");
      expect(document.title).toBe("Apps");
      fireEvent.change(search, { target: { value: "telegram" } });
      search.focus();

      act(() => {
        window.history.replaceState(window.history.state, "", "#/apps?section=skills");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(await screen.findByLabelText("Search installed skills")).toBe(search);
      expect(search).toHaveFocus();
      expect(search).toHaveValue("");
      fireEvent.click(screen.getByRole("button", { name: "Channels" }));
      expect(await screen.findByRole("searchbox", { name: "Search channels" })).toHaveValue("telegram");
      fireEvent.click(screen.getByRole("button", { name: "Tools" }));
      expect(await screen.findByLabelText("Search tools")).toHaveValue("mcp");
    }
  }, 15_000);

  it("manages remote connections, deep links, top-bar exit, and mobile host switching", async () => {
    {
      requestMutationSpy.mockResolvedValue({ hosts: [], files: [], incomplete: false });
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      const originalHash = window.location.hash;
      const originalTitle = document.title;
      expect(within(topBar).queryByRole("button", { name: "Remote connections" })).not.toBeInTheDocument();
      fireEvent.pointerDown(await within(topBar).findByRole("button", { name: "Switch host" }), { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Manage connections" }));
      expect(await screen.findByRole("heading", { name: "Remote connections" })).toBeVisible();
      expect(screen.getByRole("main")).toContainElement(screen.getByRole("region", { name: "Remote connections" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(topBar).toBeVisible();
      fireEvent.click(await screen.findByRole("button", { name: "Connect to remote nanobot" }));
      fireEvent.pointerDown(screen.getByRole("button", { name: "Other ways" }), { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole("menuitem", { name: "SSH connection" }));
      const host = await screen.findByRole("textbox", { name: "SSH address" });
      expect(screen.getByRole("dialog", { name: "Add connection" })).toContainElement(host);
      expect(window.location.hash).toBe(originalHash);
      expect(document.title).toBe(originalTitle);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(within(topBar).getByTestId("topbar-new-chat-button"));
      expect(window.location.hash).toBe("#/new");
      expect(screen.queryByRole("textbox", { name: "SSH address" })).not.toBeInTheDocument();
      act(() => {
        window.history.replaceState(null, "", "#/remote");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(await screen.findByRole("button", { name: "Connect to remote nanobot" })).toBeVisible();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(within(topBar).queryByRole("button", { name: "Remote connections" })).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      const topBar = await screen.findByTestId("workspace-top-bar");
      await clickTopBarMenuItem(/^Settings/, topBar);
      const switchView = await within(topBar).findByRole("button", { name: "Switch view" });
      fireEvent.pointerDown(switchView, { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remote connections" }));
      expect(await screen.findByRole("region", { name: "Remote connections" })).toBeVisible();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Remote connections");
      fireEvent.pointerDown(switchView, { button: 0, ctrlKey: false });
      expect(screen.getByRole("menuitem", { name: "Remote connections" })).toHaveAttribute("aria-current", "page");
      fireEvent.click(screen.getByRole("menuitem", { name: "Apps" }));
      expect(await screen.findByRole("heading", { name: "Apps" }, { timeout: 4000 })).toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Apps");
      expect(screen.queryByRole("region", { name: "Remote connections" })).not.toBeInTheDocument();
      expect(window.location.hash).toBe("#/apps");
    }

    await resetAppScenario();
    {
      const user = userEvent.setup();
      requestMutationSpy.mockResolvedValue({ hosts: [], files: [], incomplete: false });
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: !query.includes("1024px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
        removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      fireEvent.pointerDown(within(topBar).getAllByRole("button", { name: "Switch host" })[0], { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Manage connections" }));
      expect(screen.getByRole("main")).toContainElement(screen.getByRole("region", { name: "Remote connections" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(await screen.findByRole("heading", { name: "Remote connections" })).toBeVisible();
      expect(window.location.hash).not.toBe("#/remote");
      expect(screen.queryByRole("button", { name: "Remote connections" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
      expect(await screen.findByRole("dialog", { name: "Connect to remote nanobot" })).toBeVisible();
    }

    await resetAppScenario();
    {
      const user = userEvent.setup();
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: !query.includes("1024px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
        removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      const profile = { id: "3b968d52-081d-4898-9970-ff0a1fc93817", name: "Team server",
        host: "team", port: null, ssh_config: "", identity_file: "",
        config_path: "~/.nanobot/config.json", runtime_user: "", connected: false };
      requestMutationSpy.mockResolvedValue({ ...profile, hostname: "team-host", gateway_id: "remote-gateway",
        url: "http://127.0.0.1:23456/#/?bootstrapSecret=test-only" });
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [profile] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await user.click(within(topBar).getAllByRole("button", { name: "Switch host" })[0]);
      await user.click(await screen.findByRole("menuitem", { name: "Team server team" }));
      const frame = await screen.findByTitle("nanobot on Team server");
      fireEvent.load(frame);
      await waitFor(() => expect(document.body.style.pointerEvents).not.toBe("none"));
      expect(frame).toBeVisible();
    }

    await resetAppScenario();
    {
      requestMutationSpy.mockResolvedValue({ hosts: [], files: [], incomplete: false });
      window.history.replaceState(null, "", "#/remote");
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      expect(await screen.findByRole("button", { name: "Connect to remote nanobot" })).toBeVisible();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(getTopBar()).toBeVisible();
      expect(screen.queryByRole("navigation", { name: "Settings sections" })).not.toBeInTheDocument();
      expect(window.location.hash).toBe("#/remote");
    }
  }, 25_000);

  it("manages topic creation, temporary chats, hero toggle, reload guards, and reconnect read-only", async () => {
    {
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const firstMessage = "keep this first turn visible";
      fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), {
        target: { value: firstMessage },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));

      await waitFor(() => expect(createChatSpy).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(window.location.hash).toBe(
          `#/chat/${encodeURIComponent("websocket:chat-1")}`,
        ),
      );
      expect(await screen.findByText(firstMessage)).toBeInTheDocument();
    }

    for (const pendingCapture of [false, true]) {
      await resetAppScenario();
      const { unmount } = render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      const firstToggle = await screen.findByRole("button", { name: "Temporary chat" });
      expect(firstToggle).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(firstToggle);
      expect(firstToggle).toHaveAttribute("aria-pressed", "true");
      expect(window.location.hash).toBe("");

      fireEvent.change(screen.getByLabelText("Message input"), {
        target: { value: "first private message" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));

      await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\/[0-9a-f-]+$/));
      const firstHash = window.location.hash;
      expect(firstHash).toMatch(/^#\/temporary\/[0-9a-f-]+$/);
      expect(screen.queryByRole("button", { name: "Temporary chat" })).not.toBeInTheDocument();
      expect(createChatSpy).not.toHaveBeenCalled();

      fireEvent.click(within(topBar).getByTestId("topbar-new-chat-button"));
      expect(discardTemporaryChatSpy).not.toHaveBeenCalled();
      const secondToggle = screen.getByRole("button", { name: "Temporary chat" });
      expect(secondToggle).toHaveAttribute("aria-pressed", "false");

      fireEvent.click(secondToggle);
      fireEvent.change(screen.getByLabelText("Message input"), {
        target: { value: "second private message" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\/[0-9a-f-]+$/));
      const secondHash = window.location.hash;
      expect(secondHash).toMatch(/^#\/temporary\/[0-9a-f-]+$/);
      expect(secondHash).not.toBe(firstHash);
      expect(screen.queryByRole("button", { name: "Temporary chat" })).not.toBeInTheDocument();
      expect(discardTemporaryChatSpy).not.toHaveBeenCalled();

      const openQuickSwitcher = () => {
        if (!screen.queryByTestId("topbar-session-switcher-popover")) {
          fireEvent.pointerDown(screen.getByTestId("topbar-session-switcher"), { button: 0 });
        }
        return screen.getByTestId("topbar-session-switcher-popover");
      };
      const switcher = openQuickSwitcher();
      expect(within(switcher).getByRole("menuitem", {
        name: "first private message",
      })).toBeInTheDocument();
      expect(within(switcher).queryByRole("menuitem", {
        name: "second private message",
      })).not.toBeInTheDocument();

      // Native capture delays the update callback, so React can run the route
      // cleanup effect before it. Do not replace transitionSession with a sync mock.
      const descriptor = Object.getOwnPropertyDescriptor(document, "startViewTransition");
      const captures: (() => void)[] = [];
      const capture = vi.fn((update: () => void) => {
        const finished = new Promise<void>((resolve) => {
          captures.push(() => { update(); resolve(); });
        });
        return { ready: finished, finished, skipTransition: vi.fn() };
      });
      const completeCaptures = async () => {
        while (captures.length) await act(async () => { captures.shift()!(); });
      };
      Object.defineProperty(document, "startViewTransition", { configurable: true, value: capture });
      try {
        fireEvent.click(within(switcher).getByRole("menuitem", {
          name: "first private message",
        }));
        expect(capture).toHaveBeenCalledTimes(1);
        expect(window.location.hash).toBe(secondHash);
        await completeCaptures();
        await waitFor(() => expect(window.location.hash).toBe(firstHash));
        expect(within(topBar).getAllByText("first private message").length).toBeGreaterThan(0);
        await waitFor(() => expect(document.title).toBe("first private message"));
        expect(screen.queryByRole("button", { name: "Temporary chat" })).not.toBeInTheDocument();

        if (pendingCapture) {
          fireEvent.click(within(openQuickSwitcher()).getByRole("menuitem", { name: "second private message" }));
          expect(window.location.hash).toBe(firstHash);
          expect(captures).toHaveLength(1);
        }
        vi.useFakeTimers();
        try {
          fireEvent.click(within(topBar).getByRole("button", {
            name: "Close temporary chat: first private message",
          }));
          await completeCaptures();
          expect(window.location.hash).toBe(secondHash);
          expect(within(topBar).getAllByText("second private message").length).toBeGreaterThan(0);
          expect(within(topBar).queryByRole("button", { name: "Switch session" })).not.toBeInTheDocument();
          expect(within(topBar).getByRole("button", { name: "Close temporary chat: second private message" })).toBeInTheDocument();
          expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
          expect(discardTemporaryChatSpy).not.toHaveBeenCalled();
          await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
          expect(discardTemporaryChatSpy).toHaveBeenCalledTimes(1);

          unmount();
          expect(discardTemporaryChatSpy).toHaveBeenCalledTimes(2);
        } finally {
          vi.useRealTimers();
        }
        const discardedChatIds = discardTemporaryChatSpy.mock.calls.map(([chatId]) => chatId);
        expect(new Set(discardedChatIds).size).toBe(2);
        expect(discardedChatIds).toEqual([
          "00000000-0000-4000-8000-000000000001",
          "00000000-0000-4000-8000-000000000002",
        ]);
      } finally {
        await completeCaptures();
        if (descriptor) Object.defineProperty(document, "startViewTransition", descriptor);
        else Reflect.deleteProperty(document, "startViewTransition");
      }
    }

    await resetAppScenario();
    {
      mockSessions = [{
        key: "websocket:existing-chat",
        channel: "websocket",
        chatId: "existing-chat",
        createdAt: "2026-08-06T10:00:00Z",
        updatedAt: "2026-08-06T10:00:00Z",
        preview: "Existing topic",
      }];
      mockFetchRoutes({
        "/api/workspaces": {
          schema_version: 1,
          default_access_mode: "default",
          default_scope: { project_path: "/srv/workspace", project_name: "workspace", access_mode: "restricted" },
          recent_projects: [{ name: "docs", path: "/srv/docs" }],
          controls: { can_change_project: true, can_browse_directories: true },
        },
        "/api/workspaces/directories?path=%2Fsrv%2Fworkspace&q=&hidden=0&partial=1": {
          path: "/srv/workspace", parent: "/srv", entries: [], truncated: false, host: "test-host", platform: "Linux",
        },
        "/api/workspaces/directories?path=%2Fsrv%2Fdocs&q=&hidden=0&partial=1": {
          path: "/srv/docs", parent: "/srv", entries: [], truncated: false, host: "test-host", platform: "Linux",
        },
      });
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      fireEvent.click(within(topBar).getByTestId("topbar-new-chat-button"));
      const heroTemporaryToggle = await within(topBar).findByRole("button", {
        name: "Temporary chat",
      });
      const globalMenu = within(topBar).getByTestId("topbar-global-menu");
      expect(within(screen.getByTestId("thread-composer-motion")).queryByRole("button", {
        name: "Temporary chat",
      })).not.toBeInTheDocument();
      expect(heroTemporaryToggle.compareDocumentPosition(globalMenu)
        & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      const user = userEvent.setup();
      await user.hover(heroTemporaryToggle);
      const temporaryTooltip = await screen.findByRole("tooltip");
      expect(temporaryTooltip).toHaveTextContent("Temporary chat");
      await user.unhover(heroTemporaryToggle);

      fireEvent.click(getDrawerButton(await openOverview(), "Existing topic"));
      expect(window.location.hash).toBe("#/chat/websocket%3Aexisting-chat");
      expect(screen.queryByRole("button", { name: "Temporary chat" })).not.toBeInTheDocument();

      fireEvent.click(within(topBar).getByTestId("topbar-new-chat-button"));
      const switchDir = await screen.findByRole("button", { name: "Switch directory" });
      fireEvent.click(switchDir);
      fireEvent.click(await screen.findByRole("button", { name: "/srv/docs" }));
      fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Switch directory" })).toHaveTextContent("docs"));

      const temporaryToggle = screen.getByRole("button", { name: "Temporary chat" });
      expect(within(temporaryToggle).queryByText("Temporary chat")).not.toBeInTheDocument();
      fireEvent.click(temporaryToggle);
      expect(temporaryToggle).toHaveAttribute("aria-pressed", "true");
      expect(temporaryToggle).toHaveClass("icon-action");
      expect(within(temporaryToggle).getByTestId("temporary-chat-icon")).toHaveClass(
        "motion-safe:duration-150",
        "text-[var(--temporary-control-active)]",
      );
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      fireEvent.click(temporaryToggle);
      expect(temporaryToggle).toHaveAttribute("aria-pressed", "false");
      expect(within(temporaryToggle).getByTestId("temporary-chat-icon")).toHaveClass(
        "motion-safe:duration-75",
        "text-current",
      );
      expect(screen.getByRole("button", { name: "Switch directory" })).toHaveTextContent("docs");

      fireEvent.click(temporaryToggle);
      expect(window.location.hash).toBe("#/new");
      expect(temporaryToggle).toHaveAttribute("aria-pressed", "true");

      fireEvent.change(screen.getByLabelText("Message input"), {
        target: { value: "start temporary chat" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\/[0-9a-f-]+$/));

      expect(screen.queryByText("Not saved")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Clear chat" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Temporary chat" })).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      fireEvent.click(screen.getByRole("button", { name: "Temporary chat" }));

      // Empty temporary chat does not block reload.
      const emptyUnload = new Event("beforeunload", { cancelable: true });
      act(() => window.dispatchEvent(emptyUnload));
      expect(emptyUnload.defaultPrevented).toBe(false);

      // Typing an unsent draft in temporary mode enables beforeunload protection.
      fireEvent.change(screen.getByLabelText("Message input"), {
        target: { value: "do not lose this" },
      });
      const draftUnload = new Event("beforeunload", { cancelable: true });
      act(() => window.dispatchEvent(draftUnload));
      expect(draftUnload.defaultPrevented).toBe(true);

      // Sending creates an active temporary chat which also blocks accidental reload.
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\/[0-9a-f-]+$/));

      const activeUnload = new Event("beforeunload", { cancelable: true });
      act(() => window.dispatchEvent(activeUnload));
      expect(activeUnload.defaultPrevented).toBe(true);
    }

    await resetAppScenario();
    {
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => {
        statusHandlers.forEach((handler) => handler("open"));
      });
      fireEvent.click(screen.getByRole("button", { name: "Temporary chat" }));
      fireEvent.change(await screen.findByLabelText("Message input"), {
        target: { value: "connection-sensitive message" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(window.location.hash).toMatch(/^#\/temporary\/[0-9a-f-]+$/));
      const tempHash = window.location.hash;

      act(() => {
        statusHandlers.forEach((handler) => handler("reconnecting"));
      });

      // Does not silently redirect to #/new or wipe the user's messages.
      expect(window.location.hash).toBe(tempHash);
      expect(within(screen.getByTestId("thread-message-region")).getByText("connection-sensitive message")).toBeVisible();
      expect(screen.getByLabelText("Message input")).toBeDisabled();
      const notice = await screen.findByText(
        "Connection interrupted. Temporary chat kept read-only so you can copy content.",
      );
      expect(notice.closest('[role="status"]')).not.toBeNull();
    }
  }, 25_000);

  async function archiveComposer(expire: boolean) {
    vi.useFakeTimers();
    try {
      fireEvent.click(within(getTopBar()).getByRole("button", { name: "Archive session" }));
      expect(window.location.hash).toBe("#/overview");
      expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
      expect(archiveSessionsSpy).not.toHaveBeenCalled();
      if (expire) {
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
      }
    } finally { vi.useRealTimers(); }
  }

  async function startProjectTopic(entry: "project menu" | "chat toolbar" = "project menu") {
    const projectScope = {
      project_path: "/tmp/selected-project",
      project_name: "selected-project",
      access_mode: "full" as const,
      restrict_to_workspace: false,
    };
    mockSessions = [{
      key: "websocket:existing-chat",
      channel: "websocket",
      chatId: "existing-chat",
      createdAt: null,
      updatedAt: null,
      preview: "Existing topic",
      workspaceScope: { ...projectScope, access_mode: "restricted", restrict_to_workspace: true },
    }];
    mockFetchRoutes({
      "/api/workspaces": {
        schema_version: 1,
        default_access_mode: "full",
        default_scope: { ...projectScope, project_path: "/tmp/workspace", project_name: "workspace" },
        controls: { can_change_project: true },
      },
    });
    window.history.replaceState(null, "", "/#/chat/websocket%3Aexisting-chat");
    render(<App />);
    await waitFor(() => expect(connectSpy).toHaveBeenCalled());
    if (entry === "chat toolbar") {
      fireEvent.click(await screen.findByTestId("topbar-new-chat-button"));
    } else {
      const projectSection = await within(await openOverview()).findByRole("region", { name: "selected-project" });
      fireEvent.click(within(projectSection).getByRole("button", { name: "Start a new topic in selected-project" }));
    }
    await waitFor(() => expect(window.location.hash).toBe("#/new"));
    expect(await screen.findByRole("button", { name: "Switch directory" }, { timeout: 5000 })).toHaveTextContent("selected-project");
    fireEvent.change(screen.getByLabelText("Message input"), {
      target: { value: "project topic" },
    });
    return projectScope;
  }

  it("manages project topic creation, unsent draft dismissal, permission preview, and scope rejection", async () => {
    for (const entry of ["project menu", "chat toolbar"] as const) {
      await resetAppScenario();
      const projectScope = await startProjectTopic(entry);
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(createChatSpy).toHaveBeenCalledWith(projectScope));
    }

    for (const outcome of ["Undo", "newer draft", "expiry"] as const) {
      await resetAppScenario();
      const projectScope = await startProjectTopic();
      const input = () => screen.getByRole("textbox", { name: /^Message / });
      const file = { name: "notes.txt" };
      fireEvent.change(input().closest("form")!.querySelector('input[type="file"]')!, {
        target: { files: [new File(["notes"], file.name, { type: "text/plain" })] },
      });
      await screen.findByRole("button", file);
      await archiveComposer(outcome === "expiry");
      await act(async () => { fireEvent.click(screen.getByTestId("topbar-new-chat-button")); });
      expect(input()).toHaveValue("");
      expect(screen.queryByRole("button", file)).not.toBeInTheDocument();
      expect(archiveSessionsSpy).not.toHaveBeenCalled();
      if (outcome === "expiry") {
        expect(createChatSpy).not.toHaveBeenCalled();
        continue;
      }
      if (outcome === "newer draft") fireEvent.change(input(), { target: { value: "Newer topic" } });
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      if (outcome === "newer draft") {
        await screen.findByText("Topic unarchived");
        expect(createChatSpy).toHaveBeenCalledWith(projectScope);
        expect(input()).toHaveValue("Newer topic");
        fireEvent.click(await findDrawerButton(await openOverview(), "New topic"));
      } else {
        expect(createChatSpy).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Switch directory" })).toHaveTextContent("selected-project");
      }
      expect(input()).toHaveValue("project topic");
      expect(await screen.findByRole("button", file)).toBeVisible();
    }

    await resetAppScenario();
    {
      const confirmed: WorkspaceScopePayload = { project_path: "/repo", project_name: "repo", access_mode: "restricted", restrict_to_workspace: true };
      mockSessions = [{ key: "websocket:scoped", chatId: "scoped", channel: "websocket", title: "Scoped",
        createdAt: null, updatedAt: null, preview: "", workspaceScope: confirmed }];
      mockClientStatus = "open";
      window.history.replaceState(null, "", "/#/chat/websocket%3Ascoped");
      const user = userEvent.setup();
      render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      act(() => statusHandlers.forEach(handler => handler("open")));
      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "keep this draft" } });
      await user.click(screen.getByRole("button", { name: "Workspace access mode: Workspace only" }));
      await user.click(await screen.findByRole("menuitemradio", { name: "Full access" }));
      expect(setWorkspaceScopeSpy).toHaveBeenCalledWith("scoped", expect.objectContaining({ access_mode: "full" }));
      expect(screen.getByRole("button", { name: "Workspace access mode: Full access" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
      act(() => errorHandlers.forEach(handler => handler({ kind: "workspace_scope_rejected", chatId: "scoped" })));
      expect(await screen.findByRole("button", { name: "Workspace access mode: Workspace only" })).toBeEnabled();
      expect(input).toHaveValue("keep this draft");
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(sendMessageSpy.mock.calls.at(-1)?.[3]?.workspaceScope).toEqual(confirmed));
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/workspaces": {
          schema_version: 1,
          default_access_mode: "full",
          default_scope: {
            project_path: "/tmp/workspace",
            project_name: "workspace",
            access_mode: "full",
            restrict_to_workspace: false,
          },
          controls: { can_change_project: true },
        },
      });
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect(await screen.findByRole("button", { name: "Switch directory" })).toBeInTheDocument();
      act(() => {
        sessionUpdateHandlers.forEach((handler) => handler("selected-chat", "metadata", {
          project_path: "/tmp/selected-project",
          project_name: "selected-project",
          access_mode: "full",
          restrict_to_workspace: false,
        }));
      });
      fireEvent.click(screen.getByRole("button", { name: "Temporary chat" }));

      expect(screen.queryByRole("button", { name: "Switch directory" })).not.toBeInTheDocument();
      expect(screen.queryByText("Full access")).not.toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Message input"), {
        target: { value: "temporary project check" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(sendMessageSpy).toHaveBeenCalled());
      const options = sendMessageSpy.mock.calls.at(-1)?.[3];
      expect(options?.workspaceScope).toMatchObject({
        project_path: "/tmp/workspace",
        access_mode: "restricted",
        restrict_to_workspace: true,
      });
    }

    await resetAppScenario();
    {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const projectPath = "C:\\missing-project";
        const directory = (path: string) => ({
          path, parent: null, entries: [], partial: false,
          truncated: false, host: "test-host", platform: "Windows",
        });
        const directoryUrl = (path: string) => `/api/workspaces/directories?${new URLSearchParams({ path, q: "", hidden: "0", partial: "1" })}`;
        requestMutationSpy.mockResolvedValue({ path: projectPath, name: "missing-project" });
        createChatSpy.mockRejectedValueOnce(
          new Error("workspace_scope_rejected:project_path must be an existing directory"),
        );
        mockFetchRoutes({
          "/api/workspaces": {
            schema_version: 1,
            default_access_mode: "default",
            default_scope: {
              project_path: "C:\\workspace",
              project_name: "workspace",
              access_mode: "restricted",
              restrict_to_workspace: true,
            },
            controls: { can_change_project: true, can_browse_directories: true, can_resolve_project: true },
          },
          [directoryUrl("C:\\workspace")]: directory("C:\\workspace"),
          [directoryUrl("C:\\workspace\\")]: directory("C:\\workspace"),
          [directoryUrl(projectPath)]: directory(projectPath),
          [directoryUrl(`${projectPath}\\`)]: directory(projectPath),
        });

        render(<App />);

        await waitFor(() => expect(connectSpy).toHaveBeenCalled());
        fireEvent.click(await screen.findByRole("button", { name: "Switch directory" }));
        fireEvent.click(screen.getByRole("button", { name: /^Edit path:/ }));
        fireEvent.change(await screen.findByRole("combobox"), {
          target: { value: projectPath },
        });
        await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

        const message = screen.getByLabelText("Message input");
        fireEvent.change(message, { target: { value: "keep this first message" } });
        fireEvent.click(screen.getByRole("button", { name: "Send message" }));

        await waitFor(() => expect(createChatSpy).toHaveBeenCalledTimes(1));
        expect(message).toHaveValue("keep this first message");
        const projectButton = screen.getByRole("button", { name: "Switch directory" });
        await waitFor(() => expect(projectButton).toHaveFocus());
        expect(screen.getByRole("alert")).toHaveTextContent(
          "The gateway rejected this project or access mode. Choose an existing project or a different access mode, then try again.",
        );
        fireEvent.click(projectButton);
        fireEvent.click(screen.getByRole("button", { name: /^Edit path:/ }));
        const pathInput = await screen.findByRole("combobox");
        expect(pathInput).toHaveValue(`${projectPath}\\`);
        expect(pathInput).toHaveAttribute("aria-invalid", "true");
        expect(pathInput).toHaveFocus();
        expect(screen.getByRole("alert")).toHaveTextContent(
          "The gateway rejected this project or access mode. Choose an existing project or a different access mode, then try again.",
        );
        expect(window.location.hash).toBe("");
      } finally {
        consoleError.mockRestore();
      }
    }
  }, 30_000);

  it("recovers restart routes, cross-tab restart markers, and post-restart settings refresh", async () => {
    {
      localStorage.setItem("nanobot-webui.restartStartedAt", String(Date.now()));
      localStorage.setItem("nanobot-webui.restartRoute", "#/settings?section=channels");
      window.history.replaceState(null, "", "/#/new");
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/nanobot-features": {
          features: [{
            name: "websocket",
            display_name: "Websocket",
            type: "channel",
            enabled: true,
            installed: true,
            ready: true,
            status: "enabled",
            install_supported: true,
            requires_restart: true,
          }],
          enabled_count: 1,
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect(
        await screen.findByRole("heading", { name: "Apps" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Channels" })).toHaveAttribute("aria-pressed", "true");
      expect(within(getTopBar()).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Channels");
      expect(window.location.hash).toBe("#/settings?section=channels");
    }

    for (const clearWhen of ["before disconnect", "after disconnect"]) {
      await resetAppScenario();
      mockDefaultChatId = "restart-fixture";
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Restart" }));
      expect(sendSystemCommandSpy).toHaveBeenCalledWith("restart-fixture", "/restart");
      expect(screen.getByRole("button", { name: "Restarting" })).toBeDisabled();
      act(() => {
        if (clearWhen === "before disconnect") localStorage.removeItem("nanobot-webui.restartStartedAt");
        for (const handler of statusHandlers) handler("reconnecting");
        localStorage.removeItem("nanobot-webui.restartStartedAt");
        for (const handler of statusHandlers) handler("open");
      });
      await waitFor(() => expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled());
      expect(createChatSpy).not.toHaveBeenCalled();
    }

    // Rejected /restart resets isRestarting, clears restart storage keys, and toasts with Retry.
    await resetAppScenario();
    {
      mockDefaultChatId = "restart-fixture";
      sendSystemCommandSpy
        .mockRejectedValueOnce(new Error("Restart rejected"))
        .mockResolvedValueOnce(undefined);
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Restart" }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Could not restart nanobot.");
      expect(alert).toHaveTextContent("Restart rejected");
      expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
      expect(localStorage.getItem("nanobot-webui.restartStartedAt")).toBeNull();
      expect(localStorage.getItem("nanobot-webui.restartRoute")).toBeNull();

      fireEvent.click(within(alert.closest("[data-toast-tone]") as HTMLElement).getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(sendSystemCommandSpy).toHaveBeenCalledTimes(2));
    }

    // Missing chatId or disconnected socket fails fast without spinning forever.
    await resetAppScenario();
    {
      mockDefaultChatId = null;
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Restart" }));

      expect(sendSystemCommandSpy).not.toHaveBeenCalled();
      expect(await screen.findByRole("alert")).toHaveTextContent("Could not restart nanobot.");
      expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
    }

    await resetAppScenario();
    {
      let restartCompleted = false;
      let refreshedSettingsRequests = 0;
      let releaseRefreshedSettings!: () => void;
      const refreshedSettingsReady = new Promise<void>((resolve) => {
        releaseRefreshedSettings = resolve;
      });
      const pendingSettings = {
        ...baseSettingsPayload(),
        requires_restart: true,
        restart_required_sections: ["runtime"],
      };
      const refreshedSettings = {
        ...baseSettingsPayload(),
        requires_restart: false,
        restart_required_sections: [],
      };
      localStorage.setItem("nanobot-webui.restartStartedAt", String(Date.now() - 2_000));
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({
        "/api/settings": () => {
          if (!restartCompleted) return pendingSettings;
          refreshedSettingsRequests += 1;
          if (refreshedSettingsRequests === 1) throw new Error("gateway is still starting");
          return refreshedSettingsReady.then(() => refreshedSettings);
        },
      });

      render(<App />);

      await waitFor(() => {
        expect(screen.getAllByText("Changes take effect after restart").length).toBeGreaterThan(0);
      }, { timeout: 10_000 });

      restartCompleted = true;
      act(() => {
        for (const handler of statusHandlers) handler("reconnecting");
        for (const handler of statusHandlers) handler("open");
      });

      await waitFor(() => expect(refreshedSettingsRequests).toBeGreaterThan(1));
      await act(async () => {
        releaseRefreshedSettings();
        await refreshedSettingsReady;
      });
      fireEvent.click(within(getTopBar()).getByTestId("topbar-back-to-chat"));
      await waitFor(() => expect(window.location.hash).toBe("#/new"));
      expect(await screen.findByRole("heading", { level: 1, name: "New topic" }, { timeout: 10_000 })).toBeInTheDocument();
    }
  }, 30_000);

  it("manages Skills list, details, toggle, custom deletion, and marketplace install", async () => {
    {
      const longSkillDescription = [
        "Work with GitHub repositories, issues, pull requests, releases, workflows,",
        "and code search through the GitHub CLI.",
        "Use this skill for repository maintenance, review automation, release preparation,",
        "and other GitHub workflows that need authenticated command-line access.",
      ].join(" ");
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0, catalog_updated_at: "2026-04-18" },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": {
          skills: [
            {
              name: "cron",
              description: "Schedule reminders.",
              source: "builtin",
              enabled: true,
              deletable: false,
              available: true,
            },
            {
              name: "github",
              description: "Work with GitHub.",
              source: "builtin",
              enabled: true,
              deletable: false,
              available: false,
              unavailable_reason: "CLI: gh",
            },
            {
              name: "custom-skill",
              description: "A workspace skill.",
              source: "workspace",
              enabled: true,
              deletable: true,
              available: true,
            },
          ],
        },
        "/api/webui/skills/github": {
          name: "github",
          description: longSkillDescription,
          source: "builtin",
          enabled: true,
          deletable: false,
          available: false,
          unavailable_reason: "CLI: gh",
          requirements: {
            bins: ["gh"],
            env: [],
            missing_bins: ["gh"],
            missing_env: [],
          },
          install_options: [{
            id: "brew",
            kind: "brew",
            label: "Install GitHub CLI (brew)",
            command: "brew install gh",
          }],
          raw_markdown: "---\nname: github\n---\nUse GitHub CLI.",
        },
      });
      requestMutationSpy.mockResolvedValueOnce({
        skills: [
          {
            name: "cron",
            description: "Schedule reminders.",
            source: "builtin",
            enabled: true,
            deletable: false,
            available: true,
          },
          {
            name: "github",
            description: "Work with GitHub.",
            source: "builtin",
            enabled: false,
            deletable: false,
            available: false,
            unavailable_reason: "CLI: gh",
          },
          {
            name: "custom-skill",
            description: "A workspace skill.",
            source: "workspace",
            enabled: true,
            deletable: true,
            available: true,
          },
        ],
        last_action: { name: "github", enabled: false, deleted: false },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await clickTopBarMenuItem(/^Apps/, topBar);
      fireEvent.click(await screen.findByRole("button", { name: "Skills" }));

      expect(await screen.findByRole("button", { name: "Skills" })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("textbox", { name: "Search installed skills" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Custom" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Built-in" })).toBeInTheDocument();
      expect(screen.getByText("cron")).toBeInTheDocument();
      expect(screen.getByText("github")).toBeInTheDocument();
      expect(screen.getByText("Needs setup")).toBeInTheDocument();
      expect(topBar).toBeInTheDocument();
      expect(screen.queryByRole("navigation", { name: "Settings sections" })).not.toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Skills");
      expect(document.title).toBe("Apps");

      fireEvent.click(within(topBar).getByTestId("topbar-back-to-chat"));
      expect(await screen.findByRole("heading", { level: 1, name: "New topic" })).toBeInTheDocument();

      await clickTopBarMenuItem(/^Skills/, topBar);
      expect(await screen.findByRole("button", { name: "Skills" })).toHaveAttribute("aria-pressed", "true");

      fireEvent.click(screen.getByRole("button", { name: "Open details for github" }));

      expect(await screen.findByRole("heading", { name: "github" })).toBeInTheDocument();
      const showMore = await screen.findByRole("button", { name: "Show more" });
      expect(showMore).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(showMore);
      expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      expect(screen.getByText("Setup required")).toBeInTheDocument();
      expect(screen.getByText("brew install gh")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
      fireEvent.click(screen.getByText("Skill instructions"));
      expect(screen.getByText(/Use GitHub CLI/)).toBeInTheDocument();
      const enabledSwitch = screen.getByRole("switch", { name: "Disable github" });
      expect(enabledSwitch).toHaveAttribute("aria-checked", "true");
      expect(enabledSwitch).toHaveClass("h-5", "w-9", "bg-foreground");
      fireEvent.click(enabledSwitch);
      await waitFor(() => {
        expect(screen.getByRole("switch", { name: "Enable github" })).toHaveAttribute(
          "aria-checked",
          "false",
        );
      });
      expect(screen.getByRole("switch", { name: "Enable github" })).toHaveClass("h-5", "w-9", "bg-muted-foreground/25");
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0, catalog_updated_at: "2026-04-18" },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": {
          skills: [
            {
              name: "custom-skill",
              description: "A workspace skill.",
              source: "workspace",
              enabled: true,
              deletable: true,
              available: true,
            },
          ],
        },
        "/api/webui/skills/custom-skill": {
          name: "custom-skill",
          description: "A workspace skill.",
          source: "workspace",
          enabled: true,
          deletable: true,
          available: true,
          requirements: {
            bins: [],
            env: [],
            missing_bins: [],
            missing_env: [],
          },
          raw_markdown: "---\nname: custom-skill\n---\nWorkspace instructions.",
        },
      });
      requestMutationSpy.mockResolvedValueOnce({
        skills: [],
        last_action: { name: "custom-skill", enabled: false, deleted: true },
      });

      window.history.replaceState(null, "", "#/apps?section=skills");
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Open details for custom-skill" }, { timeout: 10_000 }));
      expect(await screen.findByRole("heading", { name: "custom-skill" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      expect(screen.getByRole("heading", { name: "Delete custom-skill?" })).toBeInTheDocument();
      const confirmation = () => screen.getByRole("textbox", { name: "Type custom-skill to confirm deletion." });
      const submit = () => screen.getByRole("button", { name: "Delete skill" });
      expect(confirmation()).toHaveFocus();
      for (const value of ["", "Custom-skill", "custom-skill "]) {
        fireEvent.change(confirmation(), { target: { value } });
        expect(submit()).toBeDisabled();
        fireEvent.click(submit());
      }
      fireEvent.change(confirmation(), { target: { value: "custom-skill" } });
      expect(submit()).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      const deleteButton = await screen.findByRole("button", { name: "Delete" });
      await waitFor(() => expect(deleteButton).toHaveFocus());
      fireEvent.click(deleteButton);
      expect(confirmation()).toHaveValue("");
      expect(submit()).toBeDisabled();
      expect(requestMutationSpy.mock.calls.filter(([action]) => action === "skill.delete")).toHaveLength(0);
      fireEvent.change(confirmation(), { target: { value: "custom-skill" } });
      fireEvent.click(submit());
      expect(requestMutationSpy.mock.calls.filter(([action]) => action === "skill.delete")).toEqual([
        ["skill.delete", { name: "custom-skill" }, 20_000],
      ]);

      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: "Open details for custom-skill" }),
        ).not.toBeInTheDocument();
      });
      expect(screen.getByText("No skills are available")).toBeInTheDocument();
    }

    await resetAppScenario();
    {
      let finishInstall!: (value: unknown) => void;
      const pendingInstall = new Promise<unknown>((resolve) => {
        finishInstall = resolve;
      });
      const installedPayload = {
        skills: [
          {
            name: "react-testing",
            description: "Test React apps.",
            source: "workspace",
            available: true,
          },
          { name: "cron", description: "Schedule reminders.", source: "builtin", available: true },
        ],
        last_action: {
          installed: true,
          already_installed: false,
          name: "react-testing",
        },
      };
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0, catalog_updated_at: "2026-04-18" },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": {
          skills: [
            { name: "cron", description: "Schedule reminders.", source: "builtin", available: true },
          ],
        },
        "/api/webui/skills/trending?provider=all": {
          period: "mixed",
          provider: "all",
          install_supported: true,
          skills: [
            {
              id: "vercel-labs/skills/find-skills",
              skill_id: "find-skills",
              name: "find-skills",
              source: "vercel-labs/skills",
              provider: "skills_sh",
              installs: 14_481,
              url: "https://skills.sh/vercel-labs/skills/find-skills",
              installed: false,
              install_supported: true,
              metric: "installs_24h",
              rank: 18,
            },
            {
              id: "skillhub:ima-skills",
              skill_id: "ima-skills",
              name: "ima-skills",
              source: "@tencent-adm/ima-skills",
              provider: "skillhub",
              installs: 11_831,
              downloads: 142_525,
              url: "https://skillhub.cn/skills/tencent-adm/ima-skills",
              installed: false,
              install_supported: true,
              metric: "installs_total",
              version: "1.1.8",
              verified: true,
              rank: 1,
            },
          ],
        },
        "/api/webui/skills/trends?id=vercel-labs%2Fskills%2Ffind-skills": {
          trends: {
            "vercel-labs/skills/find-skills": [20, 32, 28, 45, 41, 50, 62, 58],
          },
        },
        "/api/webui/skills/search?q=React&provider=all": {
          query: "React",
          provider: "all",
          install_supported: true,
          skills: [
            {
              id: "acme/agent-skills/react-testing",
              skill_id: "react-testing",
              name: "React Testing",
              source: "acme/agent-skills",
              provider: "skills_sh",
              installs: 42,
              url: "https://skills.sh/acme/agent-skills/react-testing",
              installed: false,
              install_supported: true,
              metric: "installs_total",
            },
            {
              id: "skillhub:react",
              skill_id: "react",
              name: "React",
              source: "@ivangdavila/react",
              provider: "skillhub",
              installs: 693,
              downloads: 7_718,
              url: "https://skillhub.cn/skills/ivangdavila/react",
              installed: false,
              install_supported: true,
              metric: "installs_total",
              version: "1.0.4",
            },
          ],
        },
        "/api/webui/skills/trends?id=acme%2Fagent-skills%2Freact-testing": {
          trends: { "acme/agent-skills/react-testing": [] },
        },
      });
      requestMutationSpy.mockImplementationOnce(() => pendingInstall);

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Skills/);
      const selectView = async (view: string) => {
        const views = await screen.findByRole("radiogroup", { name: "Skills views" });
        await userEvent.click(within(views).getByRole("radio", { name: view }));
      };
      await selectView("Marketplace");
      expect(
        await screen.findByRole("heading", { name: "Popular skills" }),
      ).toBeInTheDocument();
      expect(screen.getByText("find-skills")).toBeInTheDocument();
      expect(screen.getByText("ima-skills")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Open ima-skills on SkillHub" })).toHaveAttribute(
        "href", "https://skillhub.cn/skills/tencent-adm/ima-skills",
      );
      expect(screen.getByRole("link", { name: "Open SkillHub" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Open skills.sh" })).toBeInTheDocument();
      expect(screen.getByText(/14,481 installs \/ 24h/)).toBeInTheDocument();
      expect(screen.queryByText(/11,831 installs/)).not.toBeInTheDocument();
      const sources = within(screen.getByRole("radiogroup", { name: "Skill source" }));
      fireEvent.click(sources.getByRole("radio", { name: "SkillHub" }));
      expect(screen.getByText("ima-skills")).toBeInTheDocument();
      expect(screen.queryByText("find-skills")).not.toBeInTheDocument();
      expect(
        vi.mocked(fetch).mock.calls.some(
          ([input]) =>
            String(input) === "/api/webui/skills/trending?provider=skillhub",
        ),
      ).toBe(false);
      fireEvent.click(sources.getByRole("radio", { name: "All" }));
      expect(screen.getByText("find-skills")).toBeInTheDocument();
      expect(screen.getByText("ima-skills")).toBeInTheDocument();
      expect(
        await screen.findByRole("img", { name: "8-week install trend" }),
      ).toBeInTheDocument();
      fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), {
        target: { value: "React" },
      });

      expect(await screen.findByText("React Testing")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Open React on SkillHub" })).toHaveAttribute(
        "href", "https://skillhub.cn/skills/ivangdavila/react",
      );
      fireEvent.click(screen.getByRole("button", { name: "Install React Testing" }));
      expect(
        await screen.findByRole("heading", { name: "Install React Testing?" }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Install skill" }));

      await waitFor(() => {
        expect(requestMutationSpy).toHaveBeenCalledWith(
          "skill.install",
          {
            provider: "skills_sh",
            source: "acme/agent-skills",
            skill: "react-testing",
          },
          150_000,
        );
      });
      await selectView("Installed");
      await selectView("Marketplace");
      expect(screen.getByRole("textbox", { name: "Search skills" })).toHaveValue("React");
      fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), { target: { value: "" } });
      expect(
        await screen.findByRole("button", { name: "Install find-skills" }),
      ).toBeDisabled();

      await act(async () => {
        finishInstall(installedPayload);
        await pendingInstall;
      });

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Install find-skills" })).toBeEnabled();
      });
      await selectView("Installed");
      expect(screen.getByText("react-testing")).toBeInTheDocument();
    }
  }, 25_000);

  it("renders Automations surface, stable chat links, one-shot editing, expandable details, and zh-CN localization", async () => {
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/automations": {
          jobs: [
            {
              id: "job-1",
              name: "Daily repo check",
              enabled: true,
              protected: false,
              delete_after_run: false,
              schedule: { kind: "every", every_ms: 86_400_000 },
              payload: {
                message: "Check the repo status",
                kind: "agent_turn",
              },
              state: {
                next_run_at_ms: currentMonthTimestamp(17),
                last_status: "ok",
                pending: false,
                run_history: [],
              },
              origin: {
                session_key: "websocket:chat-a",
                channel: "websocket",
                chat_id: "chat-a",
                title: "Release prep",
                preview: "Check release blockers",
              },
            },
            {
              id: "external-quiz",
              name: "WeChat quiz",
              enabled: true,
              protected: false,
              delete_after_run: false,
              schedule: { kind: "cron", expr: "30 9-23 * * *", tz: "Asia/Shanghai" },
              payload: {
                message: "Send a quiz",
                kind: "agent_turn",
              },
              state: {
                next_run_at_ms: currentMonthTimestamp(17, 11, 30),
                last_status: "ok",
                pending: false,
                run_history: [],
              },
              origin: {
                channel: "weixin",
                title: "",
                preview: "",
              },
            },
            {
              id: "dream",
              name: "dream",
              enabled: true,
              protected: true,
              schedule: { kind: "every", every_ms: 60_000 },
              payload: { message: "", kind: "system_event" },
              state: { next_run_at_ms: null, pending: false, run_history: [] },
              origin: null,
            },
          ],
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await clickTopBarMenuItem(/^Automations/, topBar);

      const heading = await screen.findByRole(
        "heading",
        { name: "Automations" },
        { timeout: 5_000 },
      );
      expect(heading).toBeInTheDocument();
      const automationsMain = heading.closest("main");
      expect(automationsMain).not.toBeNull();
      expect(within(automationsMain as HTMLElement).queryByText("Settings")).not.toBeInTheDocument();
      expect((await screen.findAllByText(
        "Daily repo check",
        {},
        { timeout: 5_000 },
      )).length).toBeGreaterThanOrEqual(1);
      expect(screen.queryByText("Check the repo status")).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Daily repo check/ }));
      expect(within(screen.getByRole("dialog", { name: "Daily repo check" })).getByText("Check the repo status")).toBeVisible();
      const detail = within(screen.getByRole("dialog", { name: "Daily repo check" }));
      expect(detail.queryByText("Release prep")).not.toBeInTheDocument();
      const user = userEvent.setup();
      await user.click(detail.getByRole("button", { name: "More actions" }));
      expect(screen.getByRole("menuitem", { name: "Open a chat" })).toHaveAttribute(
        "href", "#/chat/websocket%3Achat-a",
      );
      await user.keyboard("{Escape}");
      expect(detail.getByRole("button", { name: "More actions" })).toHaveFocus();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.getByText("WeChat quiz")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /WeChat quiz/ }));
      expect(screen.getByText("WeChat")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.queryByText("weixin:wx-chat")).not.toBeInTheDocument();
      expect(screen.queryByText("memory with dream state")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /dream/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "System tasks 1" })).not.toBeInTheDocument();
      expect(screen.queryByText("dream")).not.toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Automations");
      expect(document.title).toBe("Automations");
    }

    await resetAppScenario();
    {
      const key = "websocket:linked-chat";
      mockSessions = [{
        key, channel: "websocket", chatId: "linked-chat", createdAt: null, updatedAt: null,
        title: "Stored title", preview: "Original preview",
      }];
      const sidebarState: SidebarStatePayload = {
        schema_version: 1, pinned_keys: [], session_order: [],
        title_overrides: { [key]: "推特大战场" }, project_name_overrides: {},
        tags_by_key: {}, collapsed_groups: {}, workbench: { version: 1, tabs: {} },
        view: { density: "comfortable", show_archived: false, sort: "updated_desc" },
      };
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/sidebar-state": sidebarState,
        "/api/webui/automations": { jobs: [{
          id: "reminder", name: "Drink water", enabled: true,
          schedule: { kind: "every", every_ms: 60_000 },
          payload: { message: "Take a break" },
          state: { next_run_at_ms: currentMonthTimestamp(17) },
          origin: { session_key: key, channel: "websocket", chat_id: "linked-chat",
            title: "Stored title", preview: "Original preview" },
        }] },
      });
      render(<App />);
      const topBar = await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      await findDrawerButton(drawer, "推特大战场");
      await clickTopBarMenuItem(/^Automations/, topBar);
      fireEvent.click(await screen.findByRole("button", { name: /Drink water/ }));
      const dialog = screen.getByRole("dialog", { name: "Drink water" });
      expect(within(dialog).queryByText("推特大战场")).not.toBeInTheDocument();
      expect(within(dialog).queryByText("Stored title")).not.toBeInTheDocument();
      const user = userEvent.setup();
      await user.click(within(dialog).getByRole("button", { name: "More actions" }));
      expect(screen.getByRole("menuitem", { name: "Open a chat" })).toHaveAttribute(
        "href", "#/chat/websocket%3Alinked-chat",
      );
      for (const title of ["新会话名称", ""]) {
        act(() => {
          sidebarStateUpdateHandlers.forEach((handler) => handler({
            ...sidebarState, title_overrides: title ? { [key]: title } : {},
          }));
        });
        const expected = title || "Stored title";
        expect(within(dialog).queryByText(expected)).not.toBeInTheDocument();
        expect(screen.getByRole("menuitem", { name: "Open a chat" })).toHaveAttribute(
          "href", "#/chat/websocket%3Alinked-chat",
        );
      }
      await user.keyboard("{Escape}");
      expect(within(dialog).getByRole("button", { name: "More actions" })).toHaveFocus();
      expect(requestMutationSpy).not.toHaveBeenCalled();
    }

    await resetAppScenario();
    {
      const pastOneShot = {
        id: "past-one-shot",
        name: "Past one-shot",
        enabled: true,
        protected: false,
        delete_after_run: true,
        schedule: { kind: "at", at_ms: 1 },
        payload: {
          message: "Old one-shot message",
          kind: "agent_turn",
        },
        state: {
          next_run_at_ms: null,
          last_run_at_ms: currentMonthTimestamp(12),
          last_status: "ok",
          pending: false,
          run_history: [],
        },
        origin: {
          session_key: "websocket:chat-a",
          channel: "websocket",
          chat_id: "chat-a",
          title: "Release prep",
          preview: "Check release blockers",
        },
      };
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/automations": { jobs: [pastOneShot] },
      });
      requestMutationSpy.mockResolvedValueOnce({
        jobs: [{
          ...pastOneShot,
          payload: { ...pastOneShot.payload, message: "Updated one-shot message" },
        }],
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Automations/);

      expect((await screen.findAllByText("Past one-shot")).length).toBeGreaterThanOrEqual(1);
      fireEvent.click(screen.getByRole("button", { name: /Past one-shot/ }));
      const runDetail = within(screen.getByRole("dialog", { name: "Past one-shot" }));
      expect(runDetail.getByText("Completed")).toBeVisible();
      expect(runDetail.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
      fireEvent.click(runDetail.getByRole("button", { name: "Close" }));
      fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
      fireEvent.click(screen.getByRole("button", { name: /Past one-shot/ }));
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      await screen.findByRole("dialog", { name: "Edit task" });
      expect(screen.queryByText("Run time must be in the future.")).not.toBeInTheDocument();
      expect(
        screen.queryByText("Update the prompt and schedule. The linked chat stays unchanged."),
      ).not.toBeInTheDocument();
      expect(screen.getByDisplayValue("Old one-shot message")).toHaveClass(
        "min-h-[160px]",
        "resize-none",
      );

      fireEvent.change(screen.getByDisplayValue("Old one-shot message"), {
        target: { value: "Updated one-shot message" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => {
        expect(requestMutationSpy).toHaveBeenCalledWith(
          "automation.update",
          {
            id: "past-one-shot",
            values: {
              name: "Past one-shot",
              message: "Updated one-shot message",
            },
          },
          20_000,
        );
      });
    }

    await resetAppScenario();
    {
      const longMessage = [
        "Review the release plan and prepare a concise status update for the channel.",
        "Include blockers, owners, follow-up dates, and any risky assumptions that changed since yesterday.",
        "Keep the output actionable and avoid repeating context that the team already confirmed in the thread.",
        "If a dependency looks stale, call it out explicitly and ask for a fresh owner update.",
        "This message is intentionally long enough to require progressive disclosure in the automation details panel.",
        "The full content should remain available without forcing the user into a small nested scroll area.",
      ].join("\n");
      const history = [
        { run_at_ms: currentMonthTimestamp(12), status: "error", duration_ms: 900, error: "oldest failure" },
        { run_at_ms: currentMonthTimestamp(13), status: "error", duration_ms: 800, error: "second oldest failure" },
        { run_at_ms: currentMonthTimestamp(14), status: "ok", duration_ms: 700 },
        { run_at_ms: currentMonthTimestamp(15), status: "ok", duration_ms: 600 },
        { run_at_ms: currentMonthTimestamp(16), status: "ok", duration_ms: 500 },
        { run_at_ms: currentMonthTimestamp(17), status: "ok", duration_ms: 400 },
      ];
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/automations": {
          jobs: [
            {
              id: "long-details",
              name: "Long detail automation",
              enabled: true,
              protected: false,
              delete_after_run: false,
              schedule: { kind: "every", every_ms: 3_600_000 },
              payload: {
                message: longMessage,
                kind: "agent_turn",
              },
              state: {
                next_run_at_ms: currentMonthTimestamp(18),
                last_status: "ok",
                pending: false,
                run_history: history,
              },
              origin: {
                session_key: "websocket:chat-a",
                channel: "websocket",
                chat_id: "chat-a",
                title: "Release prep",
                preview: "Check release blockers",
              },
            },
          ],
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Automations/);

      fireEvent.click(await screen.findByRole(
        "button",
        { name: /Long detail automation.*Planned/ },
        { timeout: 5_000 },
      ));
      const detailPanel = await screen.findByRole("dialog", { name: "Long detail automation" });
      const message = Array.from(detailPanel.querySelectorAll("section p")).find(
        (node) => node.textContent === longMessage,
      ) as HTMLElement | undefined;
      expect(message).toBeTruthy();
      const preview = message!.closest(".expandable-text")!;
      expect(preview).toHaveAttribute("data-state", "closed");

      fireEvent.click(within(detailPanel).getByRole("button", { name: "Show more" }));
      expect(within(detailPanel).getByRole("button", { name: "Show less" })).toBeInTheDocument();
      expect(preview).toHaveAttribute("data-state", "open");
      expect(preview).toContainElement(message!);

      expect(within(detailPanel).queryByText("Recent health")).not.toBeInTheDocument();
      expect(within(detailPanel).queryByRole("button", { name: /Run history/ })).not.toBeInTheDocument();
      expect(within(detailPanel).queryByText(/oldest failure/)).not.toBeInTheDocument();
      expect(within(detailPanel).queryByText("No error recorded")).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      await i18n.changeLanguage("zh-CN");
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/automations": {
          jobs: [
            {
              id: "job-zh",
              name: "每日检查",
              enabled: true,
              protected: false,
              delete_after_run: false,
              schedule: { kind: "every", every_ms: 86_400_000 },
              payload: {
                message: "检查仓库状态",
                kind: "agent_turn",
              },
              state: {
                next_run_at_ms: currentMonthTimestamp(17),
                last_run_at_ms: currentMonthTimestamp(16),
                last_status: "ok",
                pending: false,
                run_history: [
                  {
                    run_at_ms: currentMonthTimestamp(16),
                    status: "ok",
                    duration_ms: 500,
                  },
                ],
              },
              origin: {
                session_key: "websocket:chat-a",
                channel: "websocket",
                chat_id: "chat-a",
                title: "发布准备",
                preview: "检查发布阻塞项",
              },
            },
          ],
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^任务/);

      const heading = await screen.findByRole("heading", { name: "任务" });
      expect(heading).toBeInTheDocument();
      const automationsMain = heading.closest("main");
      expect(automationsMain).not.toBeNull();
      expect(within(automationsMain as HTMLElement).queryByText("设置")).not.toBeInTheDocument();
      expect(screen.queryByText("任务队列")).not.toBeInTheDocument();
      expect(screen.getAllByText("每日检查").length).toBeGreaterThanOrEqual(1);
      expect(screen.queryByText("检查仓库状态")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /每日检查.*计划运行/ }));
      const detail = within(screen.getByRole("dialog", { name: "每日检查" }));
      expect(detail.getByText("检查仓库状态")).toBeVisible();
      expect(detail.queryByText(/每 1天/)).not.toBeInTheDocument();
      fireEvent.click(detail.getByRole("button", { name: "任务信息" }));
      expect(within(screen.getByRole("dialog", { name: "任务信息" })).getByText(/每 1天/)).toBeVisible();
      expect(screen.queryByText("最近健康状态")).not.toBeInTheDocument();
      expect(screen.queryByText("近期无问题")).not.toBeInTheDocument();
      expect(screen.queryByText("Workspace automations")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "刷新" })).not.toBeInTheDocument();
      expect(document.title).toBe("任务");
    }
  }, 25_000);

  it("applies native host chrome from bootstrap or host bridge overrides", async () => {
    {
      vi.mocked(fetchBootstrap).mockResolvedValue({
        token: "tok",
        api_token: "api-tok",
        ws_path: "/",
        expires_in: 300,
        runtime_surface: "native",
      });
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      expect(topBar).toHaveClass("host-drag-region");
      expect(document.documentElement).toHaveClass("native-host");

      await clickTopBarMenuItem(/^Settings/, topBar);
      const settingsNav = await screen.findByRole("navigation", { name: "Settings sections" });
      expect(settingsNav.closest("aside")).not.toHaveClass("pt-[4.25rem]");
    }

    await resetAppScenario();
    {
      Reflect.set(window, "nanobotHost", { getRuntimeInfo: vi.fn() });
      vi.mocked(fetchBootstrap).mockResolvedValue({
        token: "tok",
        api_token: "api-tok",
        ws_path: "/",
        expires_in: 300,
        runtime_surface: "browser",
      });
      mockFetchRoutes({
        "/api/settings": {
          ...baseSettingsPayload(),
          surface: "browser",
          runtime_surface: "browser",
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await waitFor(() => {
        expect(getTopBar()).toHaveClass("host-drag-region");
      });
      expect(document.documentElement).toHaveClass("native-host");
    }
  });

  const topicKey = (id: string) => `websocket:chat-${id}`;
  function archiveTopics(ids: string[], draft?: string): ChatSummary[] {
    return ids.map(id => ({ key: topicKey(id), channel: "websocket", chatId: `chat-${id}`,
      createdAt: "2026-04-16T10:00:00Z", updatedAt: "2026-04-16T10:00:00Z", title: `Topic ${id}`, preview: "", projectLocked: id !== draft }));
  }
  async function archiveFixture(ids: string[], pinned: string[], draft?: string) {
    mockSessions = archiveTopics(ids, draft);
    mockFetchRoutes({ "/api/webui/sidebar-state": { pinned_keys: pinned.map(topicKey) } });
    render(<App />);
    await screen.findByTestId("workspace-top-bar");
    act(() => statusHandlers.forEach(handler => handler("open")));
    const drawer = await openOverview();
    const menu = async (id: string, name: string) => {
      fireEvent.pointerDown(await within(drawer).findByLabelText(`Topic actions for Topic ${id}`), { button: 0 });
      const item = await screen.findByRole("menuitem", { name });
      await act(async () => { fireEvent.click(item); });
    };
    return { drawer, menu };
  }

  async function openArchiveTarget(target: string, sidebar: object, topics = archiveTopics(["a", "b"])) {
    mockSessions = topics;
    mockFetchRoutes({ "/api/webui/sidebar-state": sidebar });
    window.history.replaceState(null, "", `/#/chat/${encodeURIComponent(target)}`);
    render(<App />);
    await screen.findByTestId("workspace-top-bar");
    act(() => statusHandlers.forEach(handler => handler("open")));
    await act(async () => { await import("@/components/thread/ThreadShell"); });
  }

  it("archives unsent and persisted topics, handles top-bar unarchive, progression, and split restoration", async () => {
    for (const outcome of ["Undo", "expiry"] as const) {
      await resetAppScenario();
      const { drawer } = await archiveFixture(["a"], [], "a");
      const key = `nanobot.composer-draft.v2.${encodeURIComponent("ws://test/")}:${topicKey("a")}`;
      const draft = JSON.stringify({ text: "Unsent", sessionMentions: [], quotedContext: null,
        attachments: [{ path: "/notes.txt", name: "notes.txt", size: 5, mime: "text/plain", kind: "file", url: "" }],
      });
      localStorage.setItem(key, draft);
      fireEvent.click(await findDrawerButton(drawer, "Topic a"));
      await screen.findByRole("button", { name: "notes.txt" }, { timeout: 5000 });
      await archiveComposer(outcome === "expiry");
      expect(queryDrawerButton(await openOverview(), "Topic a")).not.toBeInTheDocument();
      if (outcome === "Undo") {
        fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        const topic = await findDrawerButton(await openOverview(), "Topic a");
        await act(async () => { fireEvent.click(topic); });
        expect(screen.getByRole("textbox", { name: "Message Topic a" })).toHaveValue("Unsent");
        expect(screen.getByRole("button", { name: "notes.txt" })).toBeVisible();
      } else {
        expect(archiveSessionsSpy).toHaveBeenCalledWith([topicKey("a")], true);
        expect(localStorage.getItem(key)).toBeNull();
      }
    }

    await resetAppScenario();
    {
      const key = topicKey("a");
      mockArchivedKeys = [key];
      await openArchiveTarget(key, {});
      const topBar = within(getTopBar());
      fireEvent.click(await topBar.findByRole("button", { name: "Unarchive" }));
      expect(archiveSessionsSpy).toHaveBeenCalledWith([key], false);
      expect(await topBar.findByRole("button", { name: "Archive session" })).toBeVisible();
      expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(key)}`);
    }

    await resetAppScenario();
    {
      const topics = archiveTopics(["a", "other", "viewed", "b", "c"]);
      topics[1].workspaceScope = { project_path: "/other", project_name: "Other", access_mode: "restricted" };
      await openArchiveTarget(topicKey("a"), {}, topics);
      const rows = ["other", "viewed", "c", "b"].map((id, i) => ({ key: topicKey(id), sequence: i + 1,
        active_until_ms: 0, viewed_until_ms: Date.now() + 60_000, unread: id === "c" || id === "b",
        running: false, recovery: false, queued: false, pinned: false }));
      act(() => activeDialogueHandlers.forEach(handler => handler(rows)));
      for (const expected of [topicKey("c"), topicKey("b"), topicKey("viewed"), topicKey("other"), null]) {
        fireEvent.click(await within(getTopBar()).findByRole("button", { name: "Archive session" }));
        await waitFor(() => expect(window.location.hash).toBe(expected ? `#/chat/${encodeURIComponent(expected)}` : "#/overview"));
      }
    }

    await resetAppScenario();
    {
      await openArchiveTarget(topicKey("a"), { pinned_keys: [topicKey("a"), topicKey("b")] });
      const archiveButton = await within(getTopBar()).findByTestId("topbar-done-button");
      let accept!: () => void;
      archiveSessionsSpy.mockImplementationOnce(() => new Promise(resolve => { accept = () => {
        mockArchivedKeys = [topicKey("a")];
        resolve({ ok: true });
      }; }));
      fireEvent.click(archiveButton);

      const undo = await screen.findByRole("button", { name: "Undo" });
      expect(archiveSessionsSpy.mock.calls).toEqual([[[topicKey("a")], true]]);
      expect(setSidebarStateSpy).not.toHaveBeenCalled();
      expect(window.location.hash).toBe("#/overview");
      expect(screen.getByText("Topic archived")).toBeVisible();
      fireEvent.click(undo);
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(topicKey("a"))}`));
      expect(await within(getTopBar()).findByText("Topic a")).toBeVisible();
      await act(async () => accept());
      await waitFor(() => expect(archiveSessionsSpy.mock.calls).toEqual([[[topicKey("a")], true], [[topicKey("a")], false]]));
      expect(setSidebarStateSpy).toHaveBeenCalledWith(expect.objectContaining({ pinned_keys: [topicKey("b")] }));
      expect(setSidebarStateSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        pinned_keys: [topicKey("a"), topicKey("b")],
      }));
      expect(deleteChatSpy).not.toHaveBeenCalled();
    }

    for (const outcome of ["Undo", "archive rejection", "detach rejection"] as const) {
      await resetAppScenario();
      const sibling = topicKey("a"), target = topicKey("b");
      const group = { explicit: true, title: "Research", paneKeys: [sibling, target],
        layoutPaneKeys: [target, sibling], layout: "columns", splitRatios: [0.4] };
      await openArchiveTarget(target, { workbench: { version: 1, tabs: { research: group } } });
      fireEvent.pointerDown(await screen.findByRole("region", { name: "Topic b" }), { button: 0 });
      const lastGroup = () => setSidebarStateSpy.mock.lastCall?.[0].workbench.tabs.research;
      let acknowledge!: () => void;
      setSidebarStateSpy.mockImplementationOnce((state: SidebarStatePayload) => new Promise((resolve, reject) => {
        acknowledge = () => outcome === "detach rejection" ? reject(new Error("Write failed")) : resolve(state);
      }));
      if (outcome === "archive rejection") archiveSessionsSpy.mockRejectedValueOnce(new Error("Disk full"));
      fireEvent.click(within(getTopBar()).getByRole("button", { name: "Archive session" }));
      await waitFor(() => expect(lastGroup()).toMatchObject({ paneKeys: [sibling], layoutPaneKeys: [sibling] }));
      expect(window.location.hash).toBe(`#/chat/${encodeURIComponent(sibling)}`);
      const undo = screen.getByRole("button", { name: "Undo" });
      if (outcome === "Undo") fireEvent.click(undo);
      expect(archiveSessionsSpy).not.toHaveBeenCalled();
      await act(async () => acknowledge());
      if (outcome === "Undo") {
        await waitFor(() => expect(archiveSessionsSpy.mock.calls).toEqual([[[target], true], [[target], false]]));
      } else {
        await screen.findByText("Could not change archive status.");
        expect(archiveSessionsSpy.mock.calls).toEqual(outcome === "detach rejection" ? [] : [[[target], true]]);
      }
      await waitFor(() => expect(lastGroup()).toEqual(group));
      expect(screen.getByTestId("pane-grid").children).toHaveLength(2);
    }
  }, 30_000);

  it("handles optimistic archive rollback, batch restore, external restore, and multi-undo pin order", async () => {
    for (const inverse of [false, true]) {
      await resetAppScenario();
      const { drawer, menu } = await archiveFixture(["a"], ["a"]);
      let undoButton: HTMLElement | null = null;
      if (inverse) {
        await menu("a", "Archive");
        undoButton = await screen.findByRole("button", { name: "Undo" });
      }
      let reject!: (error: Error) => void;
      archiveSessionsSpy.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
      if (inverse) fireEvent.click(undoButton!);
      else await menu("a", "Archive");
      await waitFor(() => expect(archiveSessionsSpy).toHaveBeenLastCalledWith([topicKey("a")], !inverse));
      expect(Boolean(queryDrawerButton(drawer, "Topic a"))).toBe(inverse);
      // A list notification can still contain the pre-write state.
      await act(async () => sessionsChangedHandlers.forEach(handler => handler()));
      expect(Boolean(queryDrawerButton(drawer, "Topic a"))).toBe(inverse);
      await act(async () => reject(new Error("Disk full")));
      expect(await screen.findByText("Could not change archive status.")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
      expect(Boolean(queryDrawerButton(drawer, "Topic a"))).toBe(!inverse);
      act(() => statusHandlers.forEach(handler => { handler("reconnecting"); handler("open"); }));
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(inverse ? 2 : 1);
      expect(setSidebarStateSpy).toHaveBeenCalledTimes(inverse ? 1 : 0);
    }

    await resetAppScenario();
    {
      mockArchivedKeys = [topicKey("a"), topicKey("b")];
      window.history.replaceState(null, "", "/#/overview");
      const user = userEvent.setup();
      const { drawer } = await archiveFixture(["a", "b", "active"], []);
      await findDrawerButton(drawer, "Topic active");
      await user.click(within(drawer).getByTestId("mission-control-more-menu"));
      await user.click(await screen.findByTestId("mission-control-archived-toggle"));
      let reject!: (error: Error) => void;
      archiveSessionsSpy.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
      fireEvent.click(await within(drawer).findByRole("button", { name: "Restore all" }));
      expect(archiveSessionsSpy).toHaveBeenCalledWith(mockArchivedKeys, false);
      expect(within(drawer).queryByText("Topic a")).not.toBeInTheDocument();
      expect(within(drawer).queryByText("Topic b")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(await within(drawer).findByText("Topic a")).toBeVisible();
      expect(within(drawer).getByText("Topic b")).toBeVisible();
      await act(async () => reject(new Error("Offline")));
      expect(await screen.findByText("Could not change archive status.")).toBeVisible();
      expect(within(drawer).getByText("Topic a")).toBeVisible();
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(1);
    }

    await resetAppScenario();
    {
      const { drawer, menu } = await archiveFixture(["a"], ["a"]);
      await menu("a", "Archive");
      const undo = await screen.findByRole("button", { name: "Undo" });
      expect(queryDrawerButton(drawer, "Topic a")).not.toBeInTheDocument();
      mockArchivedKeys = [];
      act(() => sessionsChangedHandlers.forEach(handler => handler()));
      expect(await findDrawerButton(drawer, "Topic a")).toBeVisible();
      fireEvent.click(undo);
      expect(archiveSessionsSpy).toHaveBeenCalledTimes(1);
      expect(setSidebarStateSpy).toHaveBeenLastCalledWith(expect.objectContaining({ pinned_keys: [] }));
    }

    for (const [first, second] of [["a", "b"], ["b", "a"]] as const) {
      await resetAppScenario();
      const ids = ["a", "b", "c", "d"];
      const { drawer, menu } = await archiveFixture(ids, ids.slice(0, 3));
      for (const id of ["a", "b"]) {
        await menu(id, "Archive");
        await waitFor(() => expect(queryDrawerButton(drawer, `Topic ${id}`)).not.toBeInTheDocument());
      }
      await menu("d", "Pin");
      for (const id of [first, second]) {
        const card = screen.getByText(`Topic ${id}`, { selector: '[role="status"] span' }).closest<HTMLElement>("[data-toast-tone]")!;
        fireEvent.click(within(card).getByRole("button", { name: "Undo" }));
        await findDrawerButton(drawer, `Topic ${id}`);
      }
      expect(setSidebarStateSpy).toHaveBeenLastCalledWith(expect.objectContaining({ pinned_keys: ids.map(topicKey) }));
    }
  }, 30_000);

  it("handles pending topic deletion, active-chat switch, linked automation confirmation, and bulk delete", async () => {
    {
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "First chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Second chat",
        },
      ];
      window.history.replaceState(null, "", "/#/chat/websocket%3Achat-a");

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      expect(await findDrawerButton(drawer, "First chat")).toBeInTheDocument();
      fireEvent.pointerDown(within(drawer).getByLabelText("Topic actions for First chat"), {
        button: 0,
      });
      const deleteFirst = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteFirst);
        expect(screen.getByText("Topic will be deleted")).toBeVisible();
        expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
        expect(queryDrawerButton(drawer, "First chat")).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS - 1); });
        expect(deleteChatSpy).not.toHaveBeenCalled();
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      } finally {
        vi.useRealTimers();
      }
      expect(deleteChatSpy).toHaveBeenCalledTimes(1);
      expect(deleteChatSpy).toHaveBeenCalledWith("websocket:chat-a");
      const reopen = await openOverview();
      expect(getDrawerButton(reopen, "Second chat")).toBeInTheDocument();
      expect(document.body.style.pointerEvents).not.toBe("none");

      fireEvent.pointerDown(within(reopen).getByLabelText("Topic actions for Second chat"), { button: 0 });
      const deleteLast = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteLast);
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(deleteChatSpy).toHaveBeenCalledWith("websocket:chat-b");
      } finally {
        vi.useRealTimers();
      }
    }

    for (const outcome of ["undo", "failure", "unmount"] as const) {
      await resetAppScenario();
      mockSessions = ["Review notes", "Release notes"].map((title, index) => ({
        key: `websocket:chat-${index}`,
        channel: "websocket",
        chatId: `chat-${index}`,
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        title,
        preview: "",
      }));
      if (outcome === "failure") deleteChatSpy.mockRejectedValueOnce(new Error("Offline"));
      const { unmount } = render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.pointerDown(await within(drawer).findByLabelText("Topic actions for Review notes"), { button: 0 });
      const deleteItem = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteItem);
        expect(queryDrawerButton(drawer, "Review notes")).not.toBeInTheDocument();
        expect(screen.getByText("Topic will be deleted").closest('[role="status"]')).toHaveTextContent("Review notes");
        expect(deleteChatSpy).not.toHaveBeenCalled();

        if (outcome === "undo") fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        if (outcome === "unmount") unmount();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });

        if (outcome === "failure") {
          expect(deleteChatSpy).toHaveBeenCalledWith("websocket:chat-0");
          expect(screen.getByRole("alert")).toHaveTextContent("Could not delete the topic");
        } else {
          expect(deleteChatSpy).not.toHaveBeenCalled();
        }
        if (outcome !== "unmount") {
          expect(getDrawerButton(drawer, "Review notes")).toBeVisible();
        }
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      mockSessions = ["a", "b"].map((id) => ({
        key: `websocket:chat-${id}`, channel: "websocket", chatId: `chat-${id}`, title: `Topic ${id}`, preview: "",
        createdAt: "2026-04-16T10:00:00Z", updatedAt: "2026-04-16T10:00:00Z",
      }));
      const job: SessionAutomationJob = {
        id: "late-job", name: "Added during undo", enabled: true,
        schedule: { kind: "every", every_ms: 86_400_000 }, payload: { message: "Check the repo" }, state: {},
      };
      deleteChatSpy.mockResolvedValueOnce({ deleted: false, blocked_by_automations: true, automations: [job] })
        .mockResolvedValueOnce({ deleted: false, blocked_by_automations: true,
          automations: [job, { ...job, id: "another-job", name: "Added after confirmation" }],
        });
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.pointerDown(await within(drawer).findByLabelText("Topic actions for Topic b"), { button: 0 });
      const deleteItem = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteItem);
        expect(screen.getByText("Topic will be deleted")).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(deleteChatSpy.mock.calls).toEqual([["websocket:chat-b"]]);
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

        const confirmToast = screen.getByText("Delete topic and linked automations?").closest<HTMLElement>("[data-toast-tone]")!;
        expect(confirmToast).toHaveAttribute("data-toast-timed", "false");
        expect(within(confirmToast).getByRole("status")).not.toHaveAttribute("title");
        fireEvent.pointerDown(within(drawer).getByLabelText("Topic actions for Topic b"), { button: 0 });
        await clickDeleteAction(screen.getByRole("menuitem", { name: "Delete" }));
        expect(getDrawerButton(drawer, "Topic b")).toBeVisible();
        expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
        await clickDeleteAction(within(confirmToast).getByRole("button", { name: "1 automation" }));
        const popover = screen.getByRole("dialog");
        expect(within(popover).getByText("Topic b")).toBeVisible();
        expect(within(popover).getByText("Added during undo")).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS * 3); });
        expect(deleteChatSpy).toHaveBeenCalledTimes(1);

        await clickDeleteAction(within(confirmToast).getByRole("button", { name: "Delete" }));
        expect(confirmToast).toHaveAttribute("data-toast-timed", "true");
        expect(within(confirmToast).getByText("Topic will be deleted")).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        const updated = screen.getByText("Delete topic and linked automations?").closest<HTMLElement>("[data-toast-tone]")!;
        expect(within(updated).getByRole("button", { name: "2 automations" })).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS * 2); });
        expect(getDrawerButton(drawer, "Topic b")).toBeVisible();
        expect(deleteChatSpy).toHaveBeenCalledTimes(2);
        expect(deleteChatSpy).toHaveBeenLastCalledWith("websocket:chat-b", { confirmedAutomationIds: ["late-job"] });
        await clickDeleteAction(within(updated).getByRole("button", { name: "Delete" }));
        expect(queryDrawerButton(drawer, "Topic b")).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(deleteChatSpy).toHaveBeenCalledTimes(3);
        expect(deleteChatSpy).toHaveBeenLastCalledWith("websocket:chat-b", { confirmedAutomationIds: ["late-job", "another-job"] });
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      mockSessions = ["a", "b"].map(id => ({
        key: `websocket:chat-${id}`, channel: "websocket", chatId: `chat-${id}`, title: `Topic ${id}`,
        preview: "", createdAt: null, updatedAt: null,
      }));
      let fail!: (error: Error) => void;
      let succeed!: () => void;
      deleteChatSpy.mockImplementation(key => key.endsWith("a")
        ? new Promise((_, reject) => { fail = reject; }) : new Promise<void>(resolve => { succeed = resolve; }));
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.click(await within(drawer).findByRole("button", { name: "Select: Topic a" }));
      const bar = within(screen.getByTestId("mission-control-batch-bar"));
      fireEvent.click(bar.getByRole("button", { name: "Select all" }));
      vi.useFakeTimers();
      try {
        fireEvent.click(bar.getByRole("button", { name: "Delete" }));
        expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
        expect(deleteChatSpy).not.toHaveBeenCalled();
        for (const title of ["Topic a", "Topic b"]) expect(queryDrawerButton(drawer, title)).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        await act(async () => { fail(new Error("Offline")); });
        expect(getDrawerButton(drawer, "Topic a")).toBeVisible();
        expect(queryDrawerButton(drawer, "Topic b")).not.toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent("Could not delete the topic");
        await act(async () => { succeed(); });
        expect(queryDrawerButton(drawer, "Topic b")).not.toBeInTheDocument();
        expect(deleteChatSpy).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "First chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Second chat",
        },
      ];
      const blocked = { deleted: false, blocked_by_automations: true, automations: [{
        id: "job-1", name: "Daily repo check", enabled: true,
        schedule: { kind: "every", every_ms: 86_400_000 }, payload: { message: "Check the repo" },
        state: { next_run_at_ms: Date.UTC(2026, 3, 17, 10, 0, 0) },
      }] };
      deleteChatSpy.mockResolvedValueOnce(blocked).mockResolvedValueOnce(blocked);
      await i18n.changeLanguage("zh-CN");

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await findDrawerButton(drawer, "First chat");

      fireEvent.pointerDown(within(drawer).getByLabelText(/First chat.*话题操作/), {
        button: 0,
      });
      const deleteItem = await screen.findByRole("menuitem", { name: "删除" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteItem);
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(getDrawerButton(drawer, "First chat")).toBeVisible();
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
        const toast = screen.getByText("删除话题及关联自动任务？").closest<HTMLElement>("[data-toast-tone]")!;
        expect(toast).toHaveAttribute("data-toast-timed", "false");
        expect(within(toast).getByRole("status")).not.toHaveAttribute("title");
        expect(toast.textContent).not.toContain("·");

        await clickDeleteAction(within(toast).getByRole("button", { name: "1 个任务" }));
        const details = screen.getByRole("dialog");
        expect(within(details).getByText("First chat")).toBeVisible();
        expect(within(details).getByText("Daily repo check")).toBeVisible();
        expect(details.textContent).not.toContain("·");

        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS * 3); });
        expect(deleteChatSpy.mock.calls).toEqual([["websocket:chat-a"]]);

        await clickDeleteAction(within(details).getByRole("button", { name: "从本次删除中移除「First chat」" }));
        expect(screen.queryByText("删除话题及关联自动任务？")).not.toBeInTheDocument();
        expect(deleteChatSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }

      const reopen = await openOverview();
      fireEvent.pointerDown(within(reopen).getByLabelText(/First chat.*话题操作/), { button: 0 });
      const deleteAgain = await screen.findByRole("menuitem", { name: "删除" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteAgain);
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });

        const confirmToast = screen.getByText("删除话题及关联自动任务？").closest<HTMLElement>("[data-toast-tone]")!;
        expect(document.querySelectorAll("[data-toast-tone]")).toHaveLength(1);
        await clickDeleteAction(within(confirmToast).getByRole("button", { name: "删除" }));

        expect(document.querySelectorAll("[data-toast-tone]")).toHaveLength(1);
        expect(confirmToast).toHaveAttribute("data-toast-timed", "true");
        expect(within(confirmToast).getByText("即将删除话题")).toBeVisible();
        expect(within(confirmToast).getByRole("button", { name: "撤销" })).toBeVisible();
        expect(deleteChatSpy).toHaveBeenCalledTimes(2);

        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS - 1); });
        expect(deleteChatSpy).toHaveBeenCalledTimes(2);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(deleteChatSpy).toHaveBeenCalledTimes(3);
        expect(deleteChatSpy).toHaveBeenLastCalledWith("websocket:chat-a", { confirmedAutomationIds: ["job-1"] });
      } finally {
        vi.useRealTimers();
      }
    }
  }, 30_000);

  it("handles mobile drawer navigation, action menus, inline rename, and session mention titles", async () => {
    {
      restoreBrowserFocus = mockBrowserFocus();
      const user = userEvent.setup();
      mockSessions = ["First", "Second"].map((title, index) => ({
        key: `websocket:mobile-${index}`,
        channel: "websocket",
        chatId: `mobile-${index}`,
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        preview: `${title} mobile chat`,
      }));
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: !query.includes("1024px"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })));

      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      for (const title of ["First", "First", "Second"]) {
        await user.click(screen.getByTestId("topbar-overview-button"));
        const overview = await screen.findByTestId("mission-control-view");
        expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
        await user.click(await findDrawerButton(overview, `${title} mobile chat`));
        await waitFor(() => expect(screen.queryByTestId("mission-control-view")).not.toBeInTheDocument());
        await waitFor(() => expect(document.title).toBe(`${title} mobile chat`));
      }
    }

    await resetAppScenario();
    {
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Existing chat",
        },
      ];
      vi.stubGlobal(
        "matchMedia",
        vi.fn().mockImplementation((query: string) => ({
          matches: !query.includes("1024px"),
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      );

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await findDrawerButton(drawer, "Existing chat");

      fireEvent.pointerDown(
        within(drawer).getByLabelText("Topic actions for Existing chat"),
        { button: 0 },
      );

      const deleteItem = await screen.findByRole("menuitem", {
        name: "Delete",
      });
      expect(deleteItem).toBeInTheDocument();

      fireEvent.click(deleteItem);
      expect(await screen.findByRole("button", { name: "Undo" })).toBeVisible();
      expect(queryDrawerButton(drawer, "Existing chat")).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      restoreBrowserFocus = mockBrowserFocus();
      const user = userEvent.setup();
      mockSessions = [{
        key: "websocket:chat-a", channel: "websocket", chatId: "chat-a",
        createdAt: null, updatedAt: null, title: "Existing chat", preview: "",
      }];
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: !query.includes("1024px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
        removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      const persisted: { state?: SidebarStatePayload } = {};
      mockFetchRoutes({ "/api/webui/sidebar-state": () => persisted.state ?? {} });
      setSidebarStateSpy.mockImplementation(async (state: SidebarStatePayload) => {
        persisted.state = state;
        return state;
      });
      const firstRender = render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => statusHandlers.forEach((handler) => handler("open")));
      const drawer = await openOverview();
      const route = window.location.hash;
      const startRename = async () => {
        fireEvent.pointerDown(within(drawer).getByRole("button", { name: "Topic actions for Existing chat" }), { button: 0 });
        await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
        return within(drawer).getByRole("textbox", { name: "Topic name" });
      };
      const firstInput = await startRename();
      fireEvent.compositionStart(firstInput);
      fireEvent.keyDown(firstInput, { key: "Escape" });
      expect(firstInput).toBeInTheDocument();
      expect(drawer).not.toHaveAttribute("aria-hidden", "true");
      fireEvent.compositionEnd(firstInput);
      fireEvent.keyDown(firstInput, { key: "Escape" });
      expect(within(drawer).queryByRole("textbox")).not.toBeInTheDocument();
      expect(drawer).not.toHaveAttribute("aria-hidden", "true");

      const input = await startRename();
      await user.clear(input);
      await user.type(input, "Renamed topic");
      let failRename!: (error: Error) => void;
      setSidebarStateSpy.mockImplementationOnce(() => new Promise((_, reject) => { failRename = reject; }));
      await user.keyboard("{Enter}");
      expect(input).not.toBeInTheDocument();
      expect(getDrawerButton(drawer, "Renamed topic")).toBeVisible();
      expect(persisted.state?.title_overrides["websocket:chat-a"]).toBeUndefined();
      await act(async () => { failRename(new Error("Disk full")); });
      expect(screen.getByRole("alert")).toHaveTextContent("Couldn't save the name. Try again.");
      expect(getDrawerButton(drawer, "Existing chat")).toBeVisible();
      setSidebarStateSpy.mockRejectedValueOnce(new Error("Still full"));
      await user.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Renamed topic");
      const replacement = await startRename();
      await user.clear(replacement);
      await user.type(replacement, "Final title{Enter}");
      await waitFor(() => expect(persisted.state?.title_overrides["websocket:chat-a"]).toBe("Final title"));
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      expect(window.location.hash).toBe(route);
      expect(drawer).not.toHaveAttribute("aria-hidden", "true");
      firstRender.unmount();
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect(await findDrawerButton(await openOverview(), "Final title")).toBeInTheDocument();
    }

    for (const split of [false, true]) {
      await resetAppScenario();
      restoreBrowserFocus = mockBrowserFocus();
      const user = userEvent.setup();
      const target: ChatSummary = {
        key: "websocket:target", channel: "websocket", chatId: "target",
        createdAt: null, updatedAt: null, title: "Generated title", preview: "Original question",
        handle: { id: "handle_0123456789abcdef0123456789abcdef", name: "gane" },
      };
      mockSessions = [
        { ...target, key: "websocket:source", chatId: "source", title: "Source", handle: undefined },
        { ...target, key: "websocket:second", chatId: "second", title: "Second", handle: undefined },
        target,
      ];
      window.history.replaceState(null, "", split ? "/#/chat/websocket%3Asource" : "/#/new");
      let persisted = {
        workbench: { version: 1, tabs: split ? {
          "tab:websocket:source": {
            explicit: true, title: "Workspace", paneKeys: ["websocket:source", "websocket:second"],
            layout: "columns",
          },
        } : {} },
      } as Partial<SidebarStatePayload>;
      mockFetchRoutes({ "/api/webui/sidebar-state": () => persisted });
      setSidebarStateSpy.mockImplementation(async (state: SidebarStatePayload) => {
        persisted = state;
        return state;
      });
      const firstRender = render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => statusHandlers.forEach((handler) => handler("open")));
      const drawer = await openOverview();
      fireEvent.pointerDown(await within(drawer).findByRole("button", { name: "Topic actions for Generated title" }), { button: 0 });
      await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
      const name = within(drawer).getByRole("textbox", { name: "Topic name" });
      await user.clear(name);
      await user.type(name, "会话编辑{Enter}");
      await within(drawer).findByText("会话编辑");
      expect(persisted.title_overrides?.[target.key]).toBe("会话编辑");
      if (split) {
        await user.click(await findDrawerButton(drawer, "Source"));
      } else {
        fireEvent.click(within(getTopBar()).getByTestId("topbar-new-chat-button"));
      }

      const input = await screen.findByRole("textbox", { name: /^Message / });
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      expect(screen.getByRole("option", { name: /@gane/ })).toHaveTextContent("会话编辑");
      fireEvent.change(input, { target: { value: "@会话", selectionStart: 3 } });
      expect(screen.getByRole("option", { name: /@gane/ })).toHaveTextContent("会话编辑");
      fireEvent.keyDown(input, { key: "Tab" });
      fireEvent.keyDown(input, { key: "Escape" });
      expect(input).toHaveValue("@gane ");
      expect(screen.getByTestId("composer-session-mention-gane")).toHaveAttribute("title", "Session: 会话编辑");
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(sendMessageSpy).toHaveBeenCalled());
      expect(sendMessageSpy.mock.calls.at(-1)?.[3]?.sessionMentions).toEqual([{
        id: target.handle?.id, name: "gane", session_key: target.key, title: "会话编辑",
      }]);

      firstRender.unmount();
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const restoredOverview = await openOverview();
      await findDrawerButton(restoredOverview, "会话编辑");
      if (split) {
        await user.click(await findDrawerButton(restoredOverview, "Source"));
      } else {
        fireEvent.click(within(getTopBar()).getByTestId("topbar-new-chat-button"));
      }
      const restoredInput = await screen.findByRole("textbox", { name: /^Message / });
      fireEvent.change(restoredInput, { target: { value: "@gane", selectionStart: 5 } });
      expect(await screen.findByRole("option", { name: /@gane/ })).toHaveTextContent("会话编辑");
    }

    await resetAppScenario();
    {
      restoreBrowserFocus = mockBrowserFocus();
      const preview = `Review notes ${"alpha ".repeat(10)}orangeunique`;
      mockSessions = [{
        key: "websocket:target", channel: "websocket", chatId: "target",
        createdAt: null, updatedAt: null, title: "", preview,
        handle: { id: "handle_0123456789abcdef0123456789abcdef", name: "gane" },
      }];
      window.history.replaceState(null, "", "/#/new");
      render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => statusHandlers.forEach((handler) => handler("open")));
      const input = screen.getByRole("textbox", { name: /^Message / });
      fireEvent.change(input, { target: { value: "@orangeunique", selectionStart: 13 } });
      expect(screen.getByRole("option", { name: /@gane/ })).toHaveTextContent("orangeunique");
    }
  }, 30_000);

  it("recovers failed sidebar and session reads without losing saved metadata or panes", async () => {
    {
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "First chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Second chat",
        },
      ];
      mockArchivedKeys = ["websocket:chat-a"];
      const initialState = {
        schema_version: 1,
        pinned_keys: ["websocket:chat-b"],
        title_overrides: { "websocket:chat-b": "Roadmap" },
        tags_by_key: {},
        collapsed_groups: {},
        view: {
          density: "comfortable",
          show_archived: false,
          sort: "updated_desc",
        },
        updated_at: null,
      };
      let sidebarReads = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(async (url: string | URL | Request) => {
          const href = String(url);
          if (href === "/api/webui/sidebar-state") {
            if (++sidebarReads === 1) throw new Error("Gateway restarting");
            return { ok: true, json: async () => initialState };
          }
          return { ok: false, status: 404 };
        }),
      );

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => {
        statusHandlers.forEach((handler) => handler("open"));
      });
      const drawer = await openOverview();
      expect(within(drawer).getByText("Loading")).toBeInTheDocument();
      expect(setSidebarStateSpy).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(getDrawerButton(drawer, "Roadmap")).toBeInTheDocument(),
        { timeout: 5_000 },
      );
      expect(queryDrawerButton(drawer, "First chat")).not.toBeInTheDocument();

      fireEvent.pointerDown(within(drawer).getByTestId("mission-control-more-menu"), { button: 0 });
      fireEvent.click(await screen.findByTestId("mission-control-archived-toggle"));
      const overview = await screen.findByTestId("mission-control-view");
      expect(await within(overview).findByText("First chat")).toBeInTheDocument();
    }

    for (const cached of [false, true]) {
      await resetAppScenario();
      const actual = await vi.importActual<typeof import("@/hooks/useSessions")>("@/hooks/useSessions");
      vi.mocked(useSessions).mockImplementation(actual.useSessions);
      const sessions: ChatSummary[] = ["a", "b"].map((id) => ({
        key: `websocket:chat-${id}`, channel: "websocket", chatId: `chat-${id}`,
        createdAt: null, updatedAt: null, preview: "",
      }));
      if (cached) {
        new ReloadCache("ws://test/").write("activeSessions", sessions.slice(0, 1));
      }
      const saved = {
        schema_version: 1,
        pinned_keys: ["websocket:chat-b", "websocket:deleted"],
        session_order: ["websocket:chat-a", "websocket:chat-b", "websocket:deleted"],
        title_overrides: {
          "websocket:chat-a": "Saved A", "websocket:chat-b": "Saved B", "websocket:deleted": "Old topic",
        },
        project_name_overrides: {},
        tags_by_key: { "websocket:chat-b": ["important"], "websocket:deleted": ["old"] },
        collapsed_groups: {},
        workbench: {
          version: 1,
          tabs: {
            "tab:saved": {
              explicit: true, title: "Saved group",
              paneKeys: ["websocket:chat-a", "websocket:chat-b", "websocket:unsent", "websocket:deleted"],
              layoutPaneKeys: ["websocket:chat-b", "websocket:chat-a", "websocket:unsent", "websocket:deleted"],
              layout: "columns", splitRatios: [0.4, 0.6],
            },
          },
        },
        view: {
          density: "comfortable", show_archived: false, sort: "updated_desc",
        },
        updated_at: null,
      };
      let sidebarReads = 0;
      let sessionsFail = true;
      let serverSessions = sessions;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/sessions?view=workbench-keys") {
          // Another window still owns the empty pane; only the gateway knows that it exists.
          return jsonResponse({ keys: serverSessions.length ? [...serverSessions.map(row => row.key), "websocket:unsent"] : [] });
        }
        if (String(input).split("?")[0] === "/api/sessions") {
          return sessionsFail
            ? Response.json({}, { status: 503 })
            : jsonResponse({ sessions: serverSessions });
        }
        if (String(input) === "/api/webui/sidebar-state") {
          return ++sidebarReads === 1
            ? Response.json({}, { status: 503 })
            : jsonResponse(saved);
        }
        return Response.json({}, { status: 404 });
      }));

      const markersKey = "nanobot-webui.sidebar.session-updates.v1";
      localStorage.setItem(markersKey, JSON.stringify(["chat-b", "deleted"]));
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      act(() => statusHandlers.forEach((handler) => handler("open")));
      const drawer = await openOverview();
      expect(within(drawer).getByText("Loading")).toBeInTheDocument();
      await waitFor(() => expect(sidebarReads).toBe(2), { timeout: 5_000 });
      await act(async () => {});
      expect(within(drawer).queryByText("Loading")).not.toBeInTheDocument();
      expect(setSidebarStateSpy).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem(markersKey)!)).toEqual(["chat-b", "deleted"]);

      // A successful full list can authorize removal; the failed read and cache cannot.
      sessionsFail = false;
      act(() => sessionUpdateHandlers.forEach((handler) => handler("chat-a")));
      expect(await findDrawerButton(drawer, "Saved B")).toBeInTheDocument();
      await waitFor(() => expect(setSidebarStateSpy).toHaveBeenLastCalledWith({
        ...saved,
        view: expect.objectContaining(saved.view),
        pinned_keys: ["websocket:chat-b"],
        session_order: ["websocket:chat-a", "websocket:chat-b"],
        title_overrides: { "websocket:chat-a": "Saved A", "websocket:chat-b": "Saved B" },
        tags_by_key: { "websocket:chat-b": ["important"] },
        workbench: {
          version: 1,
          tabs: {
            "tab:saved": {
              ...saved.workbench.tabs["tab:saved"],
              paneKeys: ["websocket:chat-a", "websocket:chat-b", "websocket:unsent"],
              layoutPaneKeys: ["websocket:chat-b", "websocket:chat-a", "websocket:unsent"],
              splitRatios: [],
            },
          },
        },
      }));

      expect(JSON.parse(localStorage.getItem(markersKey)!)).toEqual(["chat-b"]);
      serverSessions = [];
      act(() => sessionUpdateHandlers.forEach((handler) => handler("chat-a")));
      await waitFor(() => expect(setSidebarStateSpy).toHaveBeenLastCalledWith({
        ...saved, view: expect.objectContaining(saved.view),
        pinned_keys: [], session_order: [],
        title_overrides: {}, tags_by_key: {}, workbench: { version: 1, tabs: {} },
      }));
      expect(JSON.parse(localStorage.getItem(markersKey)!)).toEqual([]);
    }

    // Bare `/` and Overview suppress false empty states and toast Retry when /api/sessions fails.
    await resetAppScenario();
    {
      const actual = await vi.importActual<typeof import("@/hooks/useSessions")>("@/hooks/useSessions");
      vi.mocked(useSessions).mockImplementation(actual.useSessions);
      let failSessions = true;
      const recoveredSession: ChatSummary = {
        key: "websocket:recovered-1",
        channel: "websocket",
        chatId: "recovered-1",
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        title: "Recovered topic",
        preview: "Recovered topic",
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).split("?")[0] === "/api/sessions") {
          return failSessions
            ? Response.json({}, { status: 500 })
            : jsonResponse({ sessions: [recoveredSession] });
        }
        if (String(input) === "/api/webui/sidebar-state") {
          return jsonResponse({});
        }
        return Response.json({}, { status: 404 });
      }));

      render(<App />);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Could not load topics.");
      expect(screen.queryByRole("heading", { level: 1, name: "New topic" })).not.toBeInTheDocument();

      failSessions = false;
      fireEvent.click(within(alert.closest("[data-toast-tone]") as HTMLElement).getByRole("button", { name: "Retry" }));
      expect(await screen.findByTestId("mission-control-view")).toBeVisible();
      expect(await screen.findByText("Recovered topic")).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    }

    await resetAppScenario();
    {
      const actual = await vi.importActual<typeof import("@/hooks/useSessions")>("@/hooks/useSessions");
      vi.mocked(useSessions).mockImplementation(actual.useSessions);
      window.history.replaceState(null, "", "#/overview");
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).split("?")[0] === "/api/sessions") {
          return Response.json({}, { status: 500 });
        }
        if (String(input) === "/api/webui/sidebar-state") {
          return jsonResponse({});
        }
        return Response.json({}, { status: 404 });
      }));

      render(<App />);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Could not load topics.");
      await waitFor(() => {
        const overview = screen.getByTestId("mission-control-view");
        expect(overview.closest('[aria-hidden="true"]')).not.toBeNull();
      });
    }
  }, 30_000);

  it("tracks session activity indicators, Active topics panel pinning, lifecycle replay, and hash restore", async () => {
    {
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Working chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Quiet chat",
        },
      ];

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await findDrawerButton(drawer, "Working chat");

      act(() => setRunning(true));
      expect(within(drawer).getByRole("img", { name: "Agent running" })).toBeInTheDocument();

      act(() => setRunning(false));
      expect(within(drawer).queryByRole("img", { name: "Agent running" }))
        .not.toBeInTheDocument();
      expect(within(drawer).getByRole("img", { name: "New activity" })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(getDrawerButton(drawer, "Working chat"));
      });
      expect(within(await openOverview()).queryByRole("img", { name: "New activity" }))
        .not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Active work",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Other chat",
        },
      ];

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await findDrawerButton(drawer, "Active work");

      await act(async () => {
        fireEvent.click(getDrawerButton(drawer, "Active work"));
      });
      await waitFor(() => expect(document.title).toContain("Active work"));

      const open = await openOverview();
      act(() => setRunning(true));
      expect(within(open).getByRole("img", { name: "Agent running" })).toBeInTheDocument();

      act(() => setRunning(false));
      expect(within(open).queryByRole("img", { name: "Agent running" }))
        .not.toBeInTheDocument();
      expect(within(open).getByRole("img", { name: "New activity" })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(getDrawerButton(open, "Active work"));
      });
      expect(within(await openOverview()).queryByRole("img", { name: "New activity" }))
        .not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Open chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Scheduled update target",
        },
      ];

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await act(async () => {
        fireEvent.click(await findDrawerButton(drawer, "Open chat"));
      });

      act(() => { statusHandlers.forEach(handler => handler("open")); });
      act(() => { sessionUpdateHandlers.forEach(handler => handler("chat-b", "thread")); });
      act(() => { sessionUpdateHandlers.forEach(handler => handler("chat-b", "thread")); });

      const reopened = await openOverview();
      expect(within(reopened).getByRole("img", { name: "New activity" })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(getDrawerButton(reopened, "Scheduled update target"));
      });

      const afterReading = await openOverview();
      expect(within(afterReading).queryByRole("img", { name: "New activity" })).not.toBeInTheDocument();
      await act(async () => { fireEvent.click(getDrawerButton(afterReading, "Open chat")); });
      expect(updateActiveDialogueSpy.mock.calls).toEqual([
        ["websocket:chat-a", { viewed: true, unread: false }],
        ["websocket:chat-b", { unread: true }],
        ["websocket:chat-b", { viewed: true, unread: false }],
        ["websocket:chat-a", { viewed: true, unread: false }],
      ]);
      act(() => activeDialogueHandlers.forEach(handler => handler([{
        key: "websocket:chat-b", sequence: 2, viewed_until_ms: Date.now() + 60_000, active_until_ms: 0,
        running: false, queued: false, recovery: false, unread: false, pinned: false,
      }])));
      expect(screen.queryByRole("region", { name: "Active topics" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("live-pulse-trigger"));
      const activePanel = screen.getByRole("dialog", { name: "Active topics" });
      const activeRow = within(activePanel).getByRole("button", { name: /Scheduled update target/ });
      expect(activeRow).toBeVisible();
      expect(within(activeRow).queryByRole("img")).toBeNull();
      fireEvent.click(within(activePanel).getByTestId("active-dialogue-pin-websocket:chat-b"));
      expect(updateActiveDialogueSpy).toHaveBeenLastCalledWith("websocket:chat-b", { pinned: true });
    }

    await resetAppScenario();
    {
      vi.stubGlobal("innerWidth", 1440);
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Open chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Background chat",
        },
      ];
      try {
        render(<App />);
        await waitFor(() => expect(connectSpy).toHaveBeenCalled());
        const drawer = await openOverview();
        await act(async () => {
          fireEvent.click(await findDrawerButton(drawer, "Open chat"));
        });
        act(() => activeDialogueHandlers.forEach(handler => handler([{
          key: "websocket:chat-b", sequence: 1, viewed_until_ms: Date.now() + 60_000, active_until_ms: 0,
          running: true, queued: false, recovery: false, unread: false, pinned: false,
        }])));
        // Wide single-pane chat auto-pins by default.
        expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();

        // Untouched default yields on Overview and Settings so page content/controls are never blocked.
        await openOverview();
        expect(screen.queryByRole("region", { name: "Active topics" })).not.toBeInTheDocument();
        expect(screen.getByTestId("live-pulse-trigger")).toBeVisible();

        await clickTopBarMenuItem(/^Settings/);
        expect(screen.queryByRole("region", { name: "Active topics" })).not.toBeInTheDocument();
        expect(screen.getByTestId("live-pulse-trigger")).toBeVisible();

        // Explicitly pinning keeps the panel available across Overview, Settings, and Chat.
        fireEvent.click(screen.getByTestId("live-pulse-trigger"));
        fireEvent.click(screen.getByRole("button", { name: "Pin panel" }));
        expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();

        await openOverview();
        expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();
        fireEvent.click(within(screen.getByRole("region", { name: "Active topics" })).getByRole("button", { name: /Background chat/ }));
        await waitFor(() => expect(screen.queryByTestId("mission-control-view")).not.toBeInTheDocument());
        expect(screen.getByRole("region", { name: "Active topics" })).toBeVisible();
      } finally {
        localStorage.removeItem("nanobot-webui.active-dialogues-panel");
        vi.unstubAllGlobals();
      }
    }

    await resetAppScenario();
    {
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Running after reload",
          runStartedAt: 12_345,
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Completed after reload",
        },
      ];
      localStorage.setItem(
        "nanobot-webui.sidebar.session-updates.v1",
        JSON.stringify(["chat-b"]),
      );

      const { rerender } = render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await waitFor(() => expect(attachSpy).toHaveBeenCalledWith("chat-a"));
      expect(within(drawer).queryByRole("img", { name: "Agent running" })).not.toBeInTheDocument();
      act(() => setRunning(true));
      expect(within(drawer).getByRole("img", { name: "Agent running" })).toBeInTheDocument();
      expect(within(drawer).getByRole("img", { name: "New activity" })).toBeInTheDocument();
      act(() => setRunning(false));
      mockSessions = mockSessions.map((session) => ({ ...session }));
      rerender(<App />);
      expect(within(drawer).queryByRole("img", { name: "Agent running" })).not.toBeInTheDocument();
    }

    for (const archived of [false, true]) {
      await resetAppScenario();
      if (archived) mockArchivedKeys = ["websocket:chat-a"];
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Active after reload",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Other chat",
        },
      ];
      window.history.replaceState(
        null,
        "",
        `/#/chat/${encodeURIComponent("websocket:chat-a")}`,
      );

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await waitFor(() => expect(document.title).toBe("Active after reload"));
      expect(window.location.hash).toBe(
        `#/chat/${encodeURIComponent("websocket:chat-a")}`,
      );
      const drawer = await openOverview();
      expect(Boolean(queryDrawerButton(drawer, "Active after reload"))).toBe(!archived);
    }
  }, 30_000);

  it("navigates Settings sections, restores URL hashes, handles retired URLs, timezone display, and blank start return", async () => {
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/version-check": { updateAvailable: null },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Settings/);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      const nav = await screen.findByRole("navigation", { name: "Settings sections" });
      for (const name of ["Overview", "Appearance", "Models", "Capabilities", "System", "Advanced", "About"]) {
        expect(within(nav).getByRole("button", { name })).toBeInTheDocument();
      }
      fireEvent.click(within(nav).getByRole("button", { name: "Appearance" }));
      expect(await screen.findByRole("switch", { name: "Brand logos" })).toBeInTheDocument();
      fireEvent.click(within(nav).getByRole("button", { name: "Models" }));
      expect(await screen.findByText("Model presets")).toBeInTheDocument();
      fireEvent.click(within(nav).getByRole("button", { name: "Capabilities" }));
      expect(screen.getByRole("switch", { name: "Image generation" })).toBeInTheDocument();
      fireEvent.click(within(nav).getByRole("button", { name: "About" }));
      expect(await screen.findByText("You're up to date")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
    }

    await resetAppScenario();
    {
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      window.history.replaceState(null, "", "/#/settings?section=voice");

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect(await screen.findByRole("dialog", { name: "Transcription" })).toBeInTheDocument();
      expect(window.location.hash).toBe("#/settings?section=voice");
    }

    await resetAppScenario();
    {
      const initialSettings = baseSettingsPayload();
      mockFetchRoutes({
        "/api/settings": initialSettings,
      });
      window.history.replaceState(null, "", "/#/settings?section=runtime");

      render(<App />);

      expect(await screen.findByText("UTC")).toBeInTheDocument();
      expect(
        requestMutationSpy.mock.calls.some(([action]) => action === "settings.agent.update"),
      ).toBe(false);
      expect(screen.queryByRole("heading", { name: "Region and timezone" })).not.toBeInTheDocument();
      expect(
        screen.queryByText("Used for schedules and time-aware replies."),
      ).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
      expect(screen.queryByPlaceholderText("Search timezone")).not.toBeInTheDocument();
      const systemSection = screen.getByRole("heading", { name: "System" }).closest("section");
      expect(systemSection).not.toBeNull();
      const system = within(systemSection as HTMLElement);
      expect(system.getByText("Timezone")).toBeInTheDocument();
      expect(within(screen.getByRole("complementary")).getByRole("button", { name: "Restart" })).toBeInTheDocument();
      expect(
        system.queryByText("Restart nanobot to apply runtime changes."),
      ).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      window.history.replaceState(null, "", "/#/settings?section=files");

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Overview" })).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Settings/);
      expect(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).toBeInTheDocument();
      expect(window.location.hash).toBe("#/settings");

      const settingsNav = screen.getByRole("navigation", { name: "Settings sections" });
      const overviewButton = within(settingsNav).getByRole("button", {
        name: "Overview",
      });
      const modelsButton = within(settingsNav).getByRole("button", {
        name: "Models",
      });
      const settingsHighlight = within(settingsNav).getByTestId(
        "settings-selection-highlight",
      );

      expect(overviewButton).toHaveAttribute("aria-current", "page");
      expect(overviewButton).not.toHaveClass("bg-sidebar-accent");
      expect(overviewButton).toHaveClass("transition-[color,background-color]");
      expect(settingsHighlight).toHaveAttribute("data-active-id", "overview");

      fireEvent.click(modelsButton);

      expect(await screen.findByText("Model presets")).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Models" })).not.toBeInTheDocument();
      expect(window.location.hash).toBe("#/settings?section=models");
      expect(modelsButton).toHaveAttribute("aria-current", "page");
      expect(settingsHighlight).toHaveAttribute("data-active-id", "models");

      const voiceButton = within(settingsNav).getByRole("button", {
        name: "Capabilities",
      });
      fireEvent.click(voiceButton);

      expect(await screen.findByRole("switch", { name: "Transcription" })).toBeInTheDocument();
      expect(window.location.hash).toBe("#/settings?section=capabilities");
      expect(voiceButton).toHaveAttribute("aria-current", "page");
      expect(settingsHighlight).toHaveAttribute("data-active-id", "capabilities");
    }

    await resetAppScenario();
    {
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "First chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Second chat",
        },
      ];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          if (String(input) === "/api/settings") {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                agent: {
                  model: "openai/gpt-4o",
                  provider: "openai",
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
                model_presets: [
                  {
                    name: "default",
                    label: "Default",
                    active: true,
                    is_default: true,
                    model: "openai/gpt-4o",
                    provider: "openai",
                    max_tokens: 8192,
                    context_window_tokens: 65536,
                    temperature: 0.1,
                    reasoning_effort: null,
                  },
                ],
                providers: [{ name: "openai", label: "OpenAI", configured: true }],
                web_search: {
                  provider: "duckduckgo",
                  api_key_hint: null,
                  base_url: null,
                  max_results: 5,
                  timeout: 30,
                  providers: [
                    { name: "duckduckgo", label: "DuckDuckGo", credential: "none" },
                    { name: "brave", label: "Brave Search", credential: "api_key" },
                  ],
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
                  providers: [
                    {
                      name: "openrouter",
                      label: "OpenRouter",
                      configured: false,
                      api_key_hint: null,
                      api_base: null,
                      default_api_base: "https://openrouter.ai/api/v1",
                    },
                  ],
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
              }),
            };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        }),
      );

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      fireEvent.click(within(topBar).getByTestId("topbar-new-chat-button"));
      await waitFor(() => expect(document.title).toBe("nanobot"));

      await clickTopBarMenuItem(/^Settings/, topBar);
      expect(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).toBeInTheDocument();
      fireEvent.click(within(topBar).getByTestId("topbar-back-to-chat"));

      await waitFor(() => expect(window.location.hash).toBe("#/overview"));
      expect(await screen.findByTestId("mission-control-view")).toBeInTheDocument();
    }
  }, 25_000);

  it("completes settings and channel drafts across history navigation and retains capability drafts", async () => {
    for (const saved of [true, false]) {
      await resetAppScenario();
      const payload = { ...baseSettingsPayload(), transcription: { ...DEFAULT_TRANSCRIPTION_SETTINGS, language: "en" } };
      mockFetchRoutes({ "/api/settings": payload });
      let resolveSave!: (value: unknown) => void;
      let rejectSave!: (error: Error) => void;
      requestMutationSpy.mockImplementationOnce(() => new Promise((resolve, reject) => { resolveSave = resolve; rejectSave = reject; }));
      window.history.replaceState(null, "", "/#/settings?section=voice");
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      const language = await screen.findByPlaceholderText("Auto");
      fireEvent.focus(language);
      fireEvent.change(language, { target: { value: "ja" } });
      expect(requestMutationSpy).not.toHaveBeenCalled();
      act(() => {
        window.history.replaceState(null, "", "/#/settings?section=models");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await waitFor(() => expect(requestMutationSpy).toHaveBeenCalledWith(
        "settings.transcription.update", expect.objectContaining({ language: "ja" }), 20_000,
      ));
      expect(window.location.hash).toBe("#/settings?section=voice");
      expect(language).toHaveValue("ja");
      await act(async () => {
        if (saved) resolveSave({ ...payload, transcription: { ...payload.transcription, language: "ja" } });
        else rejectSave(new Error("Save failed"));
      });
      if (saved) {
        await waitFor(() => expect(window.location.hash).toBe("#/settings?section=models"));
        expect(await screen.findByText("Model presets")).toBeInTheDocument();
      } else {
        expect(window.location.hash).toBe("#/settings?section=voice");
        expect(language).toHaveValue("ja");
        expect(await screen.findByText("Save failed")).toBeVisible();
      }
    }

    await resetAppScenario();
    {
      const payload = { ...baseSettingsPayload(), transcription: { ...DEFAULT_TRANSCRIPTION_SETTINGS, language: "en" } };
      mockFetchRoutes({ "/api/settings": payload });
      window.history.replaceState(null, "", "/#/settings?section=voice");
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      const language = await screen.findByPlaceholderText("Auto");
      fireEvent.focus(language);
      fireEvent.change(language, { target: { value: "ja" } });
      fireEvent.click(screen.getByRole("button", { name: "Configure provider" }));
      expect(await screen.findByText("Model presets")).toBeInTheDocument();
      expect(window.location.hash).toBe("#/settings?section=models");
      expect(requestMutationSpy).not.toHaveBeenCalled();
      fireEvent.click(within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("button", { name: "Capabilities" }));
      fireEvent.click(within(screen.getByRole("region", { name: "Transcription" })).getByRole("button", { name: "Configure" }));
      expect(screen.getByPlaceholderText("Auto")).toHaveValue("ja");
    }

    for (const saved of [true, false]) {
      await resetAppScenario();
      const feature = {
        name: "email", display_name: "Email", type: "channel", webui: "webui/index.ts", enabled: false,
        configured: true, installed: true, requires_dependencies: false, ready: false, status: "not_enabled",
        install_supported: true, requires_restart: false, configured_fields: ["channels.email.imapHost"],
        config_values: { "channels.email.imapHost": "imap.example.test" },
        setup: { fields: [{ key: "channels.email.imapHost", field: "imapHost", kind: "string", required: true, choices: [] }], requirements: [] },
      };
      mockFetchRoutes({ "/api/settings": baseSettingsPayload(),
        "/api/settings/nanobot-features": { features: [feature], enabled_count: 0 } });
      let resolveSave!: (value: unknown) => void;
      let rejectSave!: (error: Error) => void;
      requestMutationSpy.mockImplementationOnce(() => new Promise((resolve, reject) => { resolveSave = resolve; rejectSave = reject; }));
      window.history.replaceState(null, "", "/#/channels");
      render(<App />);
      await act(async () => {
        await import("@/components/settings/SettingsView");
        await import("@/components/settings/channels/ChannelSetupPanel");
      });
      fireEvent.click(await screen.findByRole("button", { name: "View Email settings" }));
      const host = await screen.findByLabelText("IMAP host");
      fireEvent.focus(host);
      fireEvent.change(host, { target: { value: "imap.changed.test" } });
      act(() => {
        window.history.replaceState(null, "", "/#/new");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await waitFor(() => expect(requestMutationSpy).toHaveBeenCalledWith(
        "settings.channel.configure", expect.objectContaining({ name: "email", values: { "channels.email.imapHost": "imap.changed.test" } }), 150_000,
      ));
      expect(window.location.hash).toBe("#/apps?section=channels");
      expect(host).toHaveValue("imap.changed.test");
      await act(async () => {
        if (saved) resolveSave({ name: "email", saved: true, saved_keys: ["channels.email.imapHost"] });
        else rejectSave(new Error("Save failed"));
      });
      if (saved) {
        await waitFor(() => expect(window.location.hash).toBe("#/new"));
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      } else {
        expect(window.location.hash).toBe("#/apps?section=channels");
        expect(host).toHaveValue("imap.changed.test");
        expect(await screen.findByText("Save failed")).toBeVisible();
      }
    }

    // Duplicate popstate + hashchange for one navigation runs transitionSession once without cancelling it.
    await resetAppScenario();
    {
      await import("@/components/session/MissionControlView");
      mockSessions = [{
        key: "websocket:chat-a",
        channel: "websocket",
        chatId: "chat-a",
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        preview: "Chat A",
      }];
      window.history.replaceState(null, "", "#/chat/websocket%3Achat-a");
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());

      const descriptor = Object.getOwnPropertyDescriptor(document, "startViewTransition");
      const skipSpies: ReturnType<typeof vi.fn>[] = [];
      const captures: (() => void)[] = [];
      const startTransition = vi.fn((update: () => void) => {
        const skipTransition = vi.fn();
        skipSpies.push(skipTransition);
        const finished = new Promise<void>((resolve) => {
          captures.push(() => { update(); resolve(); });
        });
        return { ready: finished, finished, skipTransition };
      });
      Object.defineProperty(document, "startViewTransition", { configurable: true, value: startTransition });
      try {
        act(() => {
          window.history.replaceState(null, "", "#/overview");
          window.dispatchEvent(new PopStateEvent("popstate"));
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });
        expect(startTransition).toHaveBeenCalledTimes(1);
        expect(skipSpies[0]).not.toHaveBeenCalled();
        while (captures.length) await act(async () => { captures.shift()!(); });
        expect(await screen.findByTestId("mission-control-view")).toBeInTheDocument();

        updateActiveDialogueSpy.mockClear();
        startTransition.mockClear();
        act(() => {
          window.history.replaceState(null, "", "#/chat/websocket%3Achat-a");
          window.dispatchEvent(new PopStateEvent("popstate"));
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });
        expect(startTransition).toHaveBeenCalledTimes(1);
        while (captures.length) await act(async () => { captures.shift()!(); });
        expect(updateActiveDialogueSpy).toHaveBeenCalledTimes(1);
      } finally {
        while (captures.length) await act(async () => { captures.shift()!(); });
        if (descriptor) Object.defineProperty(document, "startViewTransition", descriptor);
        else Reflect.deleteProperty(document, "startViewTransition");
      }
    }

    // Cancelling a guarded Back navigation from Settings restores the URL via pushState rather than clobbering prior history.
    await resetAppScenario();
    {
      mockSessions = [{
        key: "websocket:chat-a",
        channel: "websocket",
        chatId: "chat-a",
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        preview: "Chat A",
      }];
      mockFetchRoutes({
        "/api/settings": {
          ...baseSettingsPayload(),
          runtime_config: {
            "gateway.host": "127.0.0.1",
            "gateway.port": 18790,
          },
        },
      });
      window.history.replaceState(null, "", "#/settings?section=advanced");
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      const portInput = await screen.findByRole("spinbutton", { name: "Gateway port" });
      fireEvent.change(portInput, { target: { value: "18799" } });

      const pushSpy = vi.spyOn(window.history, "pushState");
      const replaceSpy = vi.spyOn(window.history, "replaceState");
      try {
        window.history.replaceState(null, "", "#/chat/websocket%3Achat-a");
        pushSpy.mockClear();
        replaceSpy.mockClear();

        act(() => {
          window.dispatchEvent(new PopStateEvent("popstate"));
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });

        const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
        expect(window.location.hash).toBe("#/settings?section=advanced");
        expect(pushSpy).toHaveBeenCalledTimes(1);
        expect(replaceSpy).not.toHaveBeenCalled();

        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).not.toBeInTheDocument());
        expect(window.location.hash).toBe("#/settings?section=advanced");
      } finally {
        pushSpy.mockRestore();
        replaceSpy.mockRestore();
      }
    }
  }, 25_000);

  it("resets Tools Ready filter and keeps Apps navigation stable across tab transitions", async () => {
    {
      const app = {
        name: "example", display_name: "Example App", category: "productivity", description: "Example",
        requires: "", source: "catalog", entry_point: "example", install_supported: true,
        installed: true, available: true, status: "installed", skill_installed: false,
      };
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [app], installed_count: 1 },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": { skills: [] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Apps/);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      expect(await screen.findByRole("heading", { name: "Example App" })).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "Ready only" })).toBeChecked();
      const types = within(screen.getByRole("radiogroup", { name: "Tool type" }));
      await userEvent.click(types.getByRole("radio", { name: "MCP" }));
      expect(types.getByRole("radio", { name: "MCP" })).toBeChecked();
      fireEvent.click(screen.getByRole("button", { name: "Skills" }));
      expect(screen.getByRole("button", { name: "Skills" })).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(screen.getByRole("button", { name: "Tools" }));
      expect(await screen.findByRole("heading", { name: "Example App" })).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "Ready only" })).toBeChecked();
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0, catalog_updated_at: "2026-04-18" },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": { skills: [] },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await clickTopBarMenuItem(/^Apps/, topBar);

      expect(await screen.findByRole("heading", { name: "Apps" })).toBeInTheDocument();
      expect(screen.queryByText("Add tools to nanobot, then @ them in chat.")).not.toBeInTheDocument();
      expect(topBar).toBeInTheDocument();
      expect(screen.queryByRole("navigation", { name: "Settings sections" })).not.toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Apps");
      expect(screen.getByTestId("settings-section-transition")).toHaveAttribute(
        "data-settings-section",
        "apps",
      );
      expect(screen.getByTestId("settings-section-transition")).toHaveClass(
        "zen-settings-section-enter",
      );
      expect(document.title).toBe("Apps");
      const sections = screen.getByRole("group", { name: "Apps" });
      fireEvent.click(within(sections).getByRole("button", { name: "Skills" }));

      expect(screen.getByRole("group", { name: "Apps" })).toBe(sections);
      expect(within(sections).getByRole("button", { name: "Skills" })).toHaveAttribute("aria-pressed", "true");
      expect(window.location.hash).toBe("#/apps?section=skills");
      expect(screen.getByRole("textbox", { name: "Search installed skills" })).toBeVisible();
      await waitFor(() => {
        expect(screen.getByTestId("settings-section-transition")).toHaveAttribute(
          "data-settings-section",
          "skills",
        );
      });
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Skills");
      expect(document.title).toBe("Apps");
    }
  }, 15_000);

  it("manages workbench panes, mobile single-pane mode, view transitions, and group persistence", async () => {
    {
      mockSessions = [
        {
          key: "websocket:alpha",
          channel: "websocket",
          chatId: "alpha",
          createdAt: "2026-08-01T10:00:00Z",
          updatedAt: "2026-08-01T10:00:00Z",
          title: "Alpha tab",
          preview: "",
        },
        {
          key: "websocket:alpha-child",
          channel: "websocket",
          chatId: "alpha-child",
          createdAt: "2026-08-05T10:00:00Z",
          updatedAt: "2026-08-05T10:00:00Z",
          title: "Alpha child",
          preview: "",
        },
        {
          key: "websocket:beta",
          channel: "websocket",
          chatId: "beta",
          createdAt: "2026-08-04T10:00:00Z",
          updatedAt: "2026-08-04T10:00:00Z",
          title: "Beta tab",
          preview: "",
        },
      ];
      mockArchivedKeys = ["websocket:alpha-child"];
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string | URL | Request) => {
        if (String(url) === "/api/webui/sidebar-state") {
          return {
            ok: true,
            json: async () => ({
              workbench: {
                version: 1,
                tabs: {
                  "tab:websocket:alpha": {
                    explicit: true,
                    title: "Alpha tab",
                    paneKeys: ["websocket:alpha", "websocket:alpha-child"],
                    layout: "columns",
                  },
                  "tab:websocket:beta": {
                    explicit: false,
                    title: null,
                    paneKeys: ["websocket:beta"],
                    layout: "columns",
                  },
                },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      }));

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const overview = await screen.findByTestId("mission-control-view");
      const splitChip = (await within(overview).findAllByRole("button", { name: /Alpha tab/ }))[0];
      expect(splitChip).toBeInTheDocument();
      fireEvent.click(splitChip);
      const grid = await screen.findByTestId("pane-grid", {}, { timeout: 5_000 });
      expect(Array.from(grid.children).map((pane) => pane.getAttribute("aria-label")))
        .toEqual(["Alpha tab", "Alpha child"]);
    }

    await resetAppScenario();
    {
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: query.includes("max-width: 767px"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })));
      mockSessions = [
        {
          key: "websocket:alpha",
          channel: "websocket",
          chatId: "alpha",
          createdAt: "2026-08-01T10:00:00Z",
          updatedAt: "2026-08-01T10:00:00Z",
          title: "Alpha tab",
          preview: "",
        },
        {
          key: "websocket:alpha-child",
          channel: "websocket",
          chatId: "alpha-child",
          createdAt: "2026-08-05T10:00:00Z",
          updatedAt: "2026-08-05T10:00:00Z",
          title: "Alpha child",
          preview: "",
        },
      ];
      window.history.replaceState(
        null,
        "",
        "/#/chat/websocket%3Aalpha-child",
      );
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string | URL | Request) => {
        if (String(url) === "/api/webui/sidebar-state") {
          return {
            ok: true,
            json: async () => ({
              workbench: {
                version: 1,
                tabs: {
                  "tab:websocket:alpha": {
                    explicit: true,
                    title: "Alpha tab",
                    paneKeys: ["websocket:alpha", "websocket:alpha-child"],
                    layout: "bsp",
                  },
                },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      }));

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const grid = await screen.findByTestId("pane-grid");
      await waitFor(() => expect(Array.from(grid.children).map(
        (pane) => pane.getAttribute("aria-label"),
      )).toEqual(["Alpha child"]));
      expect(screen.queryByRole("button", { name: "Layout" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Add pane" })).not.toBeInTheDocument();

      const drawer = await openOverview();
      fireEvent.pointerDown(within(drawer).getByRole("button", {
        name: "Topic actions for Alpha child",
      }), { button: 0, ctrlKey: false });
      expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Create group" })).not.toBeInTheDocument();
    }

    for (const mobile of [false, true]) {
      await resetAppScenario();
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: mobile && query.includes("max-width: 767px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      mockSessions = ["alpha", "child", "other"].map(chatId => ({
        key: `websocket:${chatId}`, channel: "websocket", chatId,
        createdAt: null, updatedAt: null, title: `${chatId} topic`, preview: "",
      }));
      window.history.replaceState(null, "", "/#/chat/websocket%3Aalpha");
      mockFetchRoutes({ "/api/webui/sidebar-state": { workbench: { version: 1, tabs: {
        "tab:alpha": { explicit: true, title: "Group", paneKeys: ["websocket:alpha", "websocket:child"], layout: "columns" },
      } } } });
      render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      await screen.findByTestId("workbench-pane-websocket:alpha");
      const descriptor = Object.getOwnPropertyDescriptor(document, "startViewTransition");
      const capture = vi.fn((update: () => void) => {
        update();
        return { ready: Promise.resolve(), finished: Promise.resolve(), skipTransition: vi.fn() };
      });
      Object.defineProperty(document, "startViewTransition", { configurable: true, value: capture });
      try {
        if (mobile) {
          fireEvent.click(within(getTopBar()).getByTestId("topbar-search-button"));
          const search = await screen.findByRole("dialog", { name: "Search" });
          const childOption = within(search).getByRole("button", { name: /child topic/ });
          await waitFor(() => expect(childOption).toBeEnabled());
          fireEvent.click(childOption);
          await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument());
        } else {
          const breadcrumb = within(getTopBar()).getByRole("navigation", { name: "Breadcrumb" });
          await userEvent.setup().click(within(breadcrumb).getByRole("button", { name: "child topic" }));
          await waitFor(() => expect(screen.getByRole("textbox", { name: "Message child topic" })).toHaveFocus());
        }
        await waitFor(() => expect(screen.getByTestId("workbench-pane-websocket:child")).toHaveAttribute("data-active", "true"));
        expect(capture).toHaveBeenCalledTimes(mobile ? 1 : 0);
        fireEvent.click(within(getTopBar()).getByTestId("topbar-search-button"));
        const dialog = await screen.findByRole("dialog", { name: "Search" });
        const otherOption = within(dialog).getByRole("button", { name: /other topic/ });
        await waitFor(() => expect(otherOption).toBeEnabled());
        fireEvent.click(otherOption);
        await screen.findByTestId("workbench-pane-websocket:other", undefined, { timeout: 3000 });
        expect(capture).toHaveBeenCalledTimes(mobile ? 2 : 1);
      } finally {
        if (descriptor) Object.defineProperty(document, "startViewTransition", descriptor);
        else Reflect.deleteProperty(document, "startViewTransition");
      }
    }

    await resetAppScenario();
    {
      mockSessions = [
        {
          key: "websocket:solo",
          channel: "websocket",
          chatId: "solo",
          createdAt: "2026-08-05T10:00:00Z",
          updatedAt: "2026-08-05T10:00:00Z",
          title: "Solo pane",
          preview: "",
        },
        {
          key: "websocket:other",
          channel: "websocket",
          chatId: "other",
          createdAt: "2026-08-04T10:00:00Z",
          updatedAt: "2026-08-04T10:00:00Z",
          title: "Other pane",
          preview: "",
        },
      ];
      let persistedState: SidebarStatePayload | null = null;
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string | URL | Request) => {
        if (String(url) === "/api/webui/sidebar-state") {
          return {
            ok: true,
            json: async () => persistedState ?? {},
          };
        }
        return { ok: false, status: 404 };
      }));
      setSidebarStateSpy.mockImplementation(async (state: SidebarStatePayload) => {
        persistedState = state;
        return state;
      });

      const firstRender = render(<App />);
      await screen.findByTestId("workspace-top-bar");
      act(() => {
        statusHandlers.forEach((handler) => handler("open"));
      });
      const firstDrawer = await openOverview();
      await findDrawerButton(firstDrawer, "Solo pane");
      setSidebarStateSpy.mockClear();

      fireEvent.pointerDown(within(firstDrawer).getByRole("button", {
        name: "Topic actions for Solo pane",
      }), { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Open in split" }));
      await waitFor(() => expect(setSidebarStateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          workbench: expect.objectContaining({
            tabs: expect.objectContaining({
              "tab:websocket:solo": expect.objectContaining({
                paneKeys: expect.arrayContaining(["websocket:solo", "websocket:chat-1"]),
              }),
            }),
          }),
        }),
      ));
      await waitFor(() => expect(persistedState?.workbench.tabs["tab:websocket:solo"])
        .toEqual(expect.objectContaining({
          paneKeys: expect.arrayContaining(["websocket:solo", "websocket:chat-1"]),
        })));

      firstRender.unmount();
      connectSpy.mockClear();

      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const overview = await openOverview();
      expect((await within(overview).findAllByRole("button", { name: /Solo pane/ })).length)
        .toBeGreaterThanOrEqual(1);
    }

    await resetAppScenario();
    {
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })));
      createChatSpy.mockResolvedValueOnce("chat-pane");
      mockSessions = [
        {
          key: "websocket:chat-alpha",
          channel: "websocket",
          chatId: "chat-alpha",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          title: "Alpha",
          preview: "Alpha notes",
        },
        {
          key: "websocket:chat-beta",
          channel: "websocket",
          chatId: "chat-beta",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          title: "Beta",
          preview: "Beta notes",
        },
      ];
      window.history.replaceState(
        null,
        "",
        "/#/chat/websocket%3Achat-alpha",
      );

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const grid = await screen.findByTestId("pane-grid");
      expect(Array.from(grid.children).map((pane) => pane.getAttribute("aria-label")))
        .toEqual(["Alpha"]);
      expect(screen.queryByRole("button", { name: "Layout" }))
        .not.toBeInTheDocument();
      const alphaInput = screen.getByRole("textbox", { name: "Message Alpha" });
      expect(screen.getByTestId("workbench-pane-websocket:chat-alpha")).toContainElement(alphaInput);
      fireEvent.change(alphaInput, { target: { value: "keep this Alpha draft" } });
      fireEvent.change(alphaInput.closest(".thread-composer-surface")!.querySelector('input[type="file"]')!, {
        target: { files: [new File(["notes"], "alpha-notes.txt", { type: "text/plain" })] },
      });
      expect(within(await screen.findByTestId("composer-chip")).getByRole("button", { name: "alpha-notes.txt" })).toBeVisible();

      fireEvent.pointerDown(screen.getByRole("button", { name: "Add pane" }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(await screen.findByRole("menuitem", { name: "New blank pane" }));
      expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument();
      await waitFor(() => expect(createChatSpy).toHaveBeenCalledTimes(1));

      await waitFor(() => expect(grid.children).toHaveLength(2));
      expect(screen.getByRole("button", { name: "Layout" })).toBeInTheDocument();
      expect(window.location.hash).toBe("#/chat/websocket%3Achat-pane");
      expect(Array.from(grid.children).map((pane) => pane.getAttribute("aria-label")))
        .toEqual(["Alpha", "New topic"]);

      const activeComposer = screen.getByTestId("active-pane-composer");
      const paneInput = within(activeComposer).getByRole("textbox", {
        name: "Message New topic",
      });
      expect(paneInput).toHaveClass("min-h-[50px]");
      fireEvent.change(paneInput, { target: { value: "route this to the new pane" } });
      fireEvent.keyDown(paneInput, { key: "Enter" });
      await waitFor(() => expect(sendMessageSpy).toHaveBeenCalled());
      expect(sendMessageSpy.mock.calls.at(-1)?.[0]).toBe("chat-pane");

      fireEvent.pointerDown(screen.getByRole("button", { name: "Layout" }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(screen.getByRole("menuitemradio", { name: "Rows" }));
      expect(grid).toHaveAttribute("data-layout", "rows");

      fireEvent.click(getDrawerButton(await openOverview(), "Beta"));
      await waitFor(() => {
        const nextGrid = screen.getByTestId("pane-grid");
        expect(Array.from(nextGrid.children).map((pane) => pane.getAttribute("aria-label")))
          .toEqual(["Beta"]);
        expect(nextGrid).toHaveAttribute("data-layout", "columns");
      });

      fireEvent.click(getDrawerButton(await openOverview(), "Alpha"));
      await waitFor(() => {
        const restoredGrid = screen.getByTestId("pane-grid");
        expect(Array.from(restoredGrid.children).map((pane) => pane.getAttribute("aria-label")))
          .toEqual(["Alpha", "New topic"]);
        expect(restoredGrid).toHaveAttribute("data-layout", "rows");
      });

      const breadcrumb = within(getTopBar()).getByRole("navigation", { name: "Breadcrumb" });
      fireEvent.click(within(breadcrumb).getByRole("button", { name: "Alpha" }));
      const restoredInput = await screen.findByRole("textbox", { name: "Message Alpha" });
      expect(restoredInput).toHaveValue("keep this Alpha draft");
      expect(within(await screen.findByTestId("composer-chip")).getByRole("button", { name: "alpha-notes.txt" })).toBeVisible();
    }

    await resetAppScenario();
    {
      mockSessions = [
        {
          key: "websocket:new-pane",
          channel: "websocket",
          chatId: "new-pane",
          createdAt: "2026-08-05T12:00:00Z",
          updatedAt: "2026-08-05T12:00:00Z",
          title: "New topic",
          preview: "",
        },
        {
          key: "websocket:unrelated",
          channel: "websocket",
          chatId: "unrelated",
          createdAt: "2026-08-05T11:00:00Z",
          updatedAt: "2026-08-05T11:00:00Z",
          title: "Unrelated",
          preview: "",
        },
        {
          key: "websocket:alpha",
          channel: "websocket",
          chatId: "alpha",
          createdAt: "2026-08-05T10:00:00Z",
          updatedAt: "2026-08-05T10:00:00Z",
          title: "Alpha",
          preview: "",
        },
      ];
      window.history.replaceState(null, "", "/#/chat/websocket%3Anew-pane");
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string | URL | Request) => {
        if (String(url) === "/api/webui/sidebar-state") {
          return {
            ok: true,
            json: async () => ({
              workbench: {
                version: 1,
                tabs: {
                  "tab:websocket:alpha": {
                    explicit: false,
                    title: "Research",
                    paneKeys: ["websocket:alpha", "websocket:new-pane"],
                    layoutPaneKeys: ["websocket:alpha", "websocket:new-pane"],
                    layout: "columns",
                    splitRatios: [],
                  },
                },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      }));

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect((await screen.findByTestId("pane-grid", {}, { timeout: 5_000 })).children).toHaveLength(2);
      const drawer = await openOverview();
      fireEvent.pointerDown(within(drawer).getByRole("button", {
        name: "Topic actions for New topic",
      }), { button: 0, ctrlKey: false });
      const deletePane = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deletePane);
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
      } finally {
        vi.useRealTimers();
      }
      expect(deleteChatSpy).toHaveBeenCalledWith("websocket:new-pane");
      fireEvent.click(getDrawerButton(drawer, "Alpha"));
      await waitFor(() => expect(window.location.hash).toBe("#/chat/websocket%3Aalpha"));
      expect((await screen.findByTestId("pane-grid")).children).toHaveLength(1);
      expect(screen.getByTestId("pane-grid").firstElementChild)
        .toHaveAttribute("aria-label", "Alpha");
    }
  }, 30_000);

  it("supports session search dialog, keyboard shortcuts, tooltips, and blank start page", async () => {
    {
      mockSessions = [
        {
          key: "websocket:chat-alpha",
          channel: "websocket",
          chatId: "chat-alpha",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          title: "Q2 roadmap",
          preview: "Project planning notes",
        },
        {
          key: "websocket:chat-beta",
          channel: "websocket",
          chatId: "chat-beta",
          createdAt: "2026-04-15T10:00:00Z",
          updatedAt: "2026-04-15T10:00:00Z",
          preview: "Travel ideas",
        },
      ];

      mockArchivedKeys = ["websocket:chat-beta"];
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      const drawer = await openOverview();
      expect(within(drawer).getByText("Q2 roadmap")).toBeInTheDocument();
      expect(within(drawer).queryByText("Travel ideas")).not.toBeInTheDocument();
      const newChatButton = within(topBar).getByTestId("topbar-new-chat-button");
      const searchButton = within(topBar).getByTestId("topbar-search-button");
      expect(
        newChatButton.compareDocumentPosition(searchButton) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      fireEvent.click(searchButton);
      const dialog = await screen.findByRole("dialog", { name: "Search" });
      expect(dialog).toHaveClass("origin-center");
      expect(dialog.className).not.toContain("translate-x");
      expect(dialog.className).not.toContain("translate-y");
      expect(within(dialog).getByText("Q2 roadmap")).toBeInTheDocument();
      expect(within(dialog).queryByText("Travel ideas")).not.toBeInTheDocument();
      expect(within(dialog).queryByText("websocket")).not.toBeInTheDocument();
      expect(within(dialog).queryByText("#1")).not.toBeInTheDocument();

      fireEvent.change(within(dialog).getByRole("textbox", { name: "Search" }), {
        target: { value: "is:archived" },
      });
      expect(await within(dialog).findByText("Travel ideas")).toBeInTheDocument();
      expect(within(dialog).queryByText("Q2 roadmap")).not.toBeInTheDocument();

      fireEvent.change(within(dialog).getByRole("textbox", { name: "Search" }), {
        target: { value: "planning" },
      });

      expect(await within(dialog).findByText("Q2 roadmap")).toBeInTheDocument();
      expect(within(dialog).queryByText("Travel ideas")).not.toBeInTheDocument();
      expect(within(drawer).queryByText("Travel ideas")).not.toBeInTheDocument();

      fireEvent.change(within(dialog).getByRole("textbox", { name: "Search" }), {
        target: { value: "road q2" },
      });

      const result = (await within(dialog).findByText("road", { selector: "mark" })).closest("button")!;
      expect(result).toHaveTextContent("Q2 roadmap");
      expect(within(dialog).queryByText("Travel ideas")).not.toBeInTheDocument();

      fireEvent.click(result);

      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument(),
      );
    }

    await resetAppScenario();
    {
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Existing chat",
        },
      ];

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      fireEvent.keyDown(window, { key: "k", metaKey: true });

      const dialog = await screen.findByRole("dialog", { name: "Search" });
      expect(within(dialog).queryByText("Global actions")).not.toBeInTheDocument();
      expect(within(dialog).getByText("Existing chat")).toBeInTheDocument();

      const textbox = within(dialog).getByRole("textbox", { name: "Search" });
      fireEvent.change(textbox, { target: { value: "missing" } });
      await waitFor(() => expect(within(dialog).queryByText("Existing chat")).not.toBeInTheDocument());

      fireEvent.change(textbox, { target: { value: "existing" } });
      expect(await within(dialog).findByRole("button", { name: /Existing chat/ })).toBeVisible();

      fireEvent.keyDown(textbox, { key: "Enter" });
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument(),
      );
      expect(createChatSpy).not.toHaveBeenCalled();

      // Blocks navigation shortcuts while Search dialog is open; Cmd/Ctrl+K toggles Search closed.
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      expect(await screen.findByRole("dialog", { name: "Search" })).toBeInTheDocument();
      const hashBeforeShortcut = window.location.hash;
      fireEvent.keyDown(window, { key: "O", shiftKey: true, metaKey: true });
      expect(screen.getByRole("dialog", { name: "Search" })).toBeInTheDocument();
      expect(window.location.hash).toBe(hashBeforeShortcut);

      fireEvent.keyDown(window, { key: "k", metaKey: true });
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument(),
      );
    }

    // Blocks global shortcuts through open modal dialogs and Remote Connections management surface.
    await resetAppScenario();
    {
      requestMutationSpy.mockResolvedValue({ hosts: [], files: [], incomplete: false });
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      fireEvent.pointerDown(await within(topBar).findByRole("button", { name: "Switch host" }), { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Manage connections" }));
      expect(await screen.findByRole("region", { name: "Remote connections" })).toBeVisible();

      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      fireEvent.keyDown(window, { key: "1", code: "Digit1", ctrlKey: true });
      fireEvent.keyDown(window, { key: "O", shiftKey: true, ctrlKey: true });
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Remote connections" })).toBeVisible();

      fireEvent.click(await screen.findByRole("button", { name: "Connect to remote nanobot" }));
      fireEvent.pointerDown(screen.getByRole("button", { name: "Other ways" }), { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole("menuitem", { name: "SSH connection" }));
      const host = await screen.findByRole("textbox", { name: "SSH address" });
      fireEvent.change(host, { target: { value: "dev@example.test" } });

      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      fireEvent.keyDown(window, { key: "1", code: "Digit1", ctrlKey: true });
      fireEvent.keyDown(window, { key: "O", shiftKey: true, ctrlKey: true });
      expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument();
      expect(screen.getByRole("dialog", { name: "Add connection" })).toBeVisible();
      expect(host).toHaveValue("dev@example.test");
    }

    await resetAppScenario();
    {
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      window.history.replaceState(null, "", "#/settings?section=models");
      render(<App />);
      await act(async () => { await import("@/components/settings/SettingsView"); });
      fireEvent.click(await screen.findByRole("button", { name: "Manage providers" }));
      expect(await screen.findByRole("dialog", { name: "Manage providers" })).toBeVisible();

      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      fireEvent.keyDown(window, { key: "O", shiftKey: true, ctrlKey: true });
      fireEvent.keyDown(window, { key: "1", code: "Digit1", ctrlKey: true });
      expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument();
      expect(screen.getByRole("dialog", { name: "Manage providers" })).toBeVisible();
      expect(window.location.hash).toBe("#/settings?section=models");
    }

    for (const [name, hash, key, code, ariaShortcut] of [
      ["Apps", "#/apps", "!", "Digit1", "Meta+Shift+1 Control+Shift+1"],
      ["Automations", "#/automations", "@", "Digit2", "Meta+Shift+2 Control+Shift+2"],
      ["Settings", "#/settings", ",", "Comma", "Meta+, Control+,"],
    ] as const) {
      await resetAppScenario();
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      const menu = await openTopBarGlobalMenu(topBar);
      expect(within(menu).getByRole("menuitem", { name: new RegExp(`^${name}`) })).toHaveAttribute("aria-keyshortcuts", ariaShortcut);
      fireEvent.keyDown(window, { key: "Escape" });
      fireEvent.keyDown(window, { key, code, shiftKey: code !== "Comma", ctrlKey: true });
      await waitFor(() => expect(window.location.hash).toBe(hash));
    }

    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      await resetAppScenario();
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Existing chat",
        },
      ];

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      fireEvent.keyDown(window, { key: "O", shiftKey: true, ...modifier });

      expect(window.location.hash).toBe("#/new");
    }

    await resetAppScenario();
    {
      render(<App />);
      const user = userEvent.setup();
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      const newChatButton = within(topBar).getByTestId("topbar-new-chat-button");
      await user.hover(newChatButton);
      const tooltip = await screen.findByRole("tooltip");
      expect(tooltip).toHaveTextContent("New topic");
      expect(tooltip.querySelector("kbd")).toHaveTextContent("Ctrl+Shift+O");
      expect(newChatButton).toHaveAttribute(
        "aria-keyshortcuts",
        "Meta+Shift+O Control+Shift+O",
      );

      await user.click(newChatButton);
      const composer = await screen.findByRole("textbox", { name: "Message input" });
      await waitFor(() => expect(composer).toHaveFocus());
      await user.keyboard("Hello");
      expect(composer).toHaveValue("Hello");
    }

    await resetAppScenario();
    {
      setNavigatorPlatform("MacIntel");
      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();

      await userEvent.setup().hover(within(topBar).getByTestId("topbar-new-chat-button"));
      const tooltip = await screen.findByRole("tooltip");
      expect(tooltip).toHaveTextContent("New topic");
      expect(tooltip.querySelector("kbd")).toHaveTextContent("⌘⇧O");
    }

    await resetAppScenario();
    {
      mockSessions = Array.from({ length: 170 }, (_, index) => {
        const chatId = `chat-${index}`;
        return {
          key: `websocket:${chatId}`,
          channel: "websocket" as const,
          chatId,
          createdAt: new Date(Date.UTC(2026, 3, 16, 12, 0 - index)).toISOString(),
          updatedAt: new Date(Date.UTC(2026, 3, 16, 12, 0 - index)).toISOString(),
          title: index === 169 ? "Hidden target" : `Bulk chat ${index}`,
          preview: "",
        };
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      fireEvent.click(within(getTopBar()).getByTestId("topbar-search-button"));
      const dialog = await screen.findByRole("dialog", { name: "Search" });
      fireEvent.change(within(dialog).getByRole("textbox", { name: "Search" }), {
        target: { value: "hidden" },
      });
      expect(await within(dialog).findByRole("button", { name: /Hidden target/ })).toBeVisible();
    }

    await resetAppScenario();
    {
      mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "Existing chat",
        },
      ];

      const matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("1024px"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
      vi.stubGlobal("matchMedia", matchMedia);

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();

      const menu = await openTopBarGlobalMenu(topBar);
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Switch to dark mode" }));
      expect(toggleThemeSpy).toHaveBeenCalledTimes(1);

      fireEvent.click(within(topBar).getByTestId("topbar-new-chat-button"));
      expect(createChatSpy).not.toHaveBeenCalled();
      expect(await screen.findByRole("heading", { level: 1, name: "New topic" })).toBeInTheDocument();
      expect(within(topBar).getByTestId("topbar-global-menu")).toBeInTheDocument();

      const drawer = await openOverview();
      expect(within(drawer).getByText("Existing chat")).toBeInTheDocument();
    }
  }, 30_000);

  it("switches draft and waiting message owners when a bootstrap refresh changes gateway", async () => {
    const key = topicKey("a");
    const queue = "nanobot.webui.composerQueuedGuidance.v1:chat-a";
    localStorage.setItem(queue, JSON.stringify([{ id: "local", text: "local follow-up" }]));
    await openArchiveTarget(key, {});
    const input = await screen.findByRole("textbox", { name: "Message Topic a" });
    expect(screen.queryByText("local follow-up")).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "first draft" } });
    vi.mocked(deriveWsUrl).mockReturnValue(`ws://${location.host}/`);
    await act(async () => {
      await expect(clientOptions!.onReauth!(new AbortController().signal)).resolves.toBeNull();
    });
    await waitFor(() => expect(connectSpy).toHaveBeenCalledTimes(2));
    act(() => statusHandlers.forEach(handler => handler("open")));
    expect(await screen.findByText("local follow-up")).toBeVisible();
    expect(await screen.findByRole("textbox", { name: "Message Topic a" })).toHaveValue("");
  });

  it("manages bootstrap token refresh cancellation, sign-out race, and pre-expiry renewal", async () => {
    {
      const { unmount } = render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      let complete!: (boot: Awaited<ReturnType<typeof fetchBootstrap>>) => void;
      vi.mocked(fetchBootstrap).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
      vi.mocked(deriveWsUrl).mockImplementation((_path, token) => `ws://test?token=${token}`);
      const controller = new AbortController();
      const refresh = clientOptions!.onReauth!(controller.signal);
      controller.abort();
      await act(async () => {
        complete({ token: "stale", api_token: "stale-api", ws_path: "/" });
        await expect(refresh).resolves.toBeNull();
      });
      expect(updateUrlSpy).not.toHaveBeenCalled();
      vi.mocked(fetchBootstrap).mockResolvedValueOnce({ token: "fresh", api_token: "fresh-api", ws_path: "/" });
      await act(async () => {
        await expect(clientOptions!.onReauth!(new AbortController().signal)).resolves.toBe("ws://test?token=fresh");
      });
      expect(updateUrlSpy).toHaveBeenCalledWith("ws://test?token=fresh");
      unmount();
    }

    await resetAppScenario();
    {
      vi.mocked(fetchBootstrap).mockResolvedValueOnce({
        token: "old", api_token: "old-api", ws_path: "/", expires_in: 0.001,
      });
      let complete!: (boot: Awaited<ReturnType<typeof fetchBootstrap>>) => void;
      vi.mocked(fetchBootstrap).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
      vi.mocked(deriveWsUrl).mockImplementation((_path, token) => `ws://test?token=${token}`);

      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      window.history.replaceState(null, "", "/#/settings");
      await import("@/components/settings/SettingsView");
      render(<App />);
      const signOut = await screen.findByRole("button", { name: "Sign out" }, { timeout: 4_000 });
      await waitFor(() => expect(fetchBootstrap).toHaveBeenCalledTimes(2), { timeout: 8_000 });
      fireEvent.click(signOut);
      await screen.findByLabelText("WebUI password");

      await act(async () => complete({ token: "late", api_token: "late-api", ws_path: "/" }));
      expect(updateUrlSpy).not.toHaveBeenCalled();
      expect(screen.getByLabelText("WebUI password")).toBeInTheDocument();
    }

    await resetAppScenario();
    {
      vi.useFakeTimers();
      try {
        vi.mocked(fetchBootstrap)
          .mockResolvedValueOnce({
            token: "tok-1",
            api_token: "api-tok-1",
            ws_path: "/",
            expires_in: 30,
          })
          .mockResolvedValueOnce({
            token: "tok-2",
            api_token: "api-tok-2",
            ws_path: "/",
            expires_in: 300,
          });
        vi.mocked(deriveWsUrl).mockImplementation(
          (_wsPath, token) => `ws://test?token=${token}`,
        );

        const { unmount } = render(<App />);
        await act(async () => {});

        expect(connectSpy).toHaveBeenCalled();
        expect(fetchBootstrap).toHaveBeenCalledTimes(1);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(15_000);
        });

        expect(fetchBootstrap).toHaveBeenCalledTimes(2);
        expect(updateUrlSpy).toHaveBeenCalledWith("ws://test?token=tok-2");
        unmount();
      } finally {
        vi.useRealTimers();
      }
    }

    // Transient token-refresh failures reschedule with bounded exponential backoff.
    await resetAppScenario();
    {
      vi.useFakeTimers();
      try {
        vi.mocked(fetchBootstrap)
          .mockResolvedValueOnce({
            token: "tok-1",
            api_token: "api-tok-1",
            ws_path: "/",
            expires_in: 30,
          })
          .mockRejectedValueOnce(new Error("Network error"))
          .mockRejectedValueOnce(new Error("Network error"))
          .mockResolvedValueOnce({
            token: "tok-recovered",
            api_token: "api-tok-recovered",
            ws_path: "/",
            expires_in: 300,
          });
        vi.mocked(deriveWsUrl).mockImplementation(
          (_wsPath, token) => `ws://test?token=${token}`,
        );

        const { unmount } = render(<App />);
        await act(async () => {});
        expect(fetchBootstrap).toHaveBeenCalledTimes(1);

        await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
        expect(fetchBootstrap).toHaveBeenCalledTimes(2);
        expect(updateUrlSpy).not.toHaveBeenCalled();

        await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
        expect(fetchBootstrap).toHaveBeenCalledTimes(3);
        expect(updateUrlSpy).not.toHaveBeenCalled();

        await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
        expect(fetchBootstrap).toHaveBeenCalledTimes(4);
        expect(updateUrlSpy).toHaveBeenCalledWith("ws://test?token=tok-recovered");
        unmount();
      } finally {
        vi.useRealTimers();
      }
    }

    // Involuntary 401 token expiry preserves local composer drafts and shows a session-expired notice.
    await resetAppScenario();
    {
      await import("@/components/thread/ThreadShell");
      vi.useFakeTimers();
      try {
        vi.mocked(fetchBootstrap)
          .mockResolvedValueOnce({
            token: "tok-1",
            api_token: "api-tok-1",
            ws_path: "/",
            expires_in: 30,
          })
          .mockRejectedValueOnce(new BootstrapAuthRequiredError("bootstrap failed: HTTP 401"))
          .mockResolvedValueOnce({
            token: "tok-2",
            api_token: "api-tok-2",
            ws_path: "/",
            expires_in: 300,
          });
        vi.mocked(deriveWsUrl).mockReturnValue("ws://test");

        const { unmount } = render(<App />);
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        await act(async () => {});
        const composer = screen.getByRole("textbox", { name: "Message input" });
        fireEvent.change(composer, { target: { value: "keep this unsent draft" } });

        await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
        expect(screen.getByRole("heading", { level: 1, name: "Connect to nanobot" })).toBeInTheDocument();
        expect(screen.getByRole("status")).toHaveTextContent(
          "Your session expired. Sign in again to continue.",
        );

        fireEvent.change(screen.getByLabelText("WebUI password"), { target: { value: "fresh-secret" } });
        fireEvent.click(screen.getByRole("button", { name: "Connect" }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        await act(async () => {});

        expect(screen.getByRole("textbox", { name: "Message input" })).toHaveValue("keep this unsent draft");
        unmount();
      } finally {
        vi.useRealTimers();
      }
    }
  }, 20_000);

  it("handles pairing notices, visibility gating, cross-process polling, and coalescing", async () => {
    {
      vi.useFakeTimers();
      const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
      const setVisibility = (state: DocumentVisibilityState) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      try {
        let requests: Record<string, unknown>[] = [];
        mockFetchRoutes({ "/api/settings/pairing": () => ({ requests }) });
        const { unmount } = render(<App />);
        await act(async () => {});
        const pairingReads = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === "/api/settings/pairing").length;
        expect(pairingReads()).toBe(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        requests = [{ code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent" }];
        await act(async () => { for (const handler of pairingChangeHandlers) handler(); });
        expect(screen.getByRole("dialog", { name: "Pair account" })).toBeVisible();
        expect(pairingReads()).toBe(2);
        requests = [];
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
        expect(pairingReads()).toBe(3);
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();

        act(() => setVisibility("hidden"));
        requests = [];
        await act(async () => {
          for (const handler of pairingChangeHandlers) handler();
          for (const handler of readyHandlers) handler();
          await vi.advanceTimersByTimeAsync(15_000);
        });
        expect(pairingReads()).toBe(3);
        await act(async () => setVisibility("visible"));
        expect(pairingReads()).toBe(4);
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();

        requests = [{ code: "IJKL-MNOP", channel: "feishu", sender_id: "bob", delivery_status: "sent" }];
        await act(async () => { for (const handler of readyHandlers) handler(); });
        expect(screen.getByRole("dialog", { name: "Pair account" })).toBeVisible();
        expect(pairingReads()).toBe(5);
        unmount();
        await act(async () => {
          for (const handler of pairingChangeHandlers) handler();
          for (const handler of readyHandlers) handler();
          await vi.advanceTimersByTimeAsync(15_000);
        });
        expect(pairingReads()).toBe(5);
      } finally {
        vi.useRealTimers();
        if (visibilityDescriptor) Object.defineProperty(document, "visibilityState", visibilityDescriptor);
        else Reflect.deleteProperty(document, "visibilityState");
      }
    }

    await resetAppScenario();
    {
      vi.useFakeTimers();
      try {
        let requests: Record<string, unknown>[] = [];
        mockFetchRoutes({ "/api/settings/pairing": () => ({ requests }) });
        render(<App />);
        await act(async () => {});
        requests = [{ code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", expires_in_seconds: 5 }];
        await act(async () => { await vi.advanceTimersByTimeAsync(14_999); });
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(screen.getByRole("dialog", { name: "Pair account" })).toHaveTextContent("Code expires 5s.");
        requests = [];
        await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
        expect(screen.getByRole("dialog", { name: "Pair account" })).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    }

    for (const hide of [false, true]) {
      await resetAppScenario();
      let finishOldRead!: (value: unknown) => void;
      const oldSnapshot = new Promise((resolve) => { finishOldRead = resolve; });
      let reads = 0;
      mockFetchRoutes({ "/api/settings/pairing": () => ++reads === 1 ? oldSnapshot : { requests: [{
        code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent",
      }] } });
      const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
      const setVisibility = (state: DocumentVisibilityState) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      const { unmount } = render(<App />);
      try {
        await waitFor(() => expect(reads).toBe(1));
        act(() => {
          for (let notice = 0; notice < 3; notice += 1) {
            for (const handler of pairingChangeHandlers) handler();
          }
          if (hide) setVisibility("hidden");
        });
        expect(reads).toBe(1);
        await act(async () => { finishOldRead({ requests: [] }); });
        if (hide) {
          expect(reads).toBe(1);
          await act(async () => setVisibility("visible"));
        }
        expect(screen.getByRole("dialog", { name: "Pair account" })).toBeVisible();
        expect(reads).toBe(2);
      } finally {
        unmount();
        if (visibilityDescriptor) Object.defineProperty(document, "visibilityState", visibilityDescriptor);
        else Reflect.deleteProperty(document, "visibilityState");
      }
    }
  }, 20_000);

  it("handles pairing delivery states, snooze expiry, deny flow, late mutation, and recovery", async () => {
    for (const outcome of ["success", "failure"] as const) {
      await resetAppScenario();
      let requests = [{
        code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", expires_in_seconds: 120,
      }];
      mockFetchRoutes({ "/api/settings/pairing": () => ({ requests }) });
      let reply!: (payload: unknown) => void;
      let fail!: (error: Error) => void;
      requestMutationSpy.mockImplementationOnce(() => new Promise((resolve, reject) => { reply = resolve; fail = reject; }));
      render(<App />);
      const popup = await screen.findByRole("dialog", { name: "Pair account" });
      fireEvent.change(within(popup).getByRole("textbox", { name: "Pairing code" }), {
        target: { value: "ABCD-EFGH" },
      });
      expect(requestMutationSpy).toHaveBeenCalledWith("settings.pairing.approve", { code: "ABCD-EFGH" }, expect.any(Number));
      requests = [{
        code: "IJKL-MNOP", channel: "feishu.second", sender_id: "bob", expires_in_seconds: 240,
      }];
      await act(async () => { for (const handler of pairingChangeHandlers) handler(); });
      expect(popup).toHaveTextContent("Code expires 4 min.");
      await act(async () => {
        if (outcome === "success") reply({ requests: [] });
        else fail(new Error("Approval unavailable"));
      });
      expect(screen.getByRole("dialog", { name: "Pair account" })).toHaveTextContent("Code expires 4 min.");
      expect(vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === "/api/settings/pairing")).toHaveLength(3);
      expect(requestMutationSpy).toHaveBeenCalledTimes(1);
    }

    for (const delivery_status of ["sending", "failed"] as const) {
      await resetAppScenario();
      mockFetchRoutes({ "/api/settings/pairing": { requests: [{
        code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status,
      }] } });
      render(<App />);
      const popup = await screen.findByRole("dialog", { name: "Pair account" });
      expect(within(popup).getByText("Already received a code?").closest("details")).not.toHaveAttribute("open");
      expect(within(popup).getByText(/another private message to retry/)).toBeVisible();
      if (delivery_status === "failed") expect(within(popup).getByRole("alert")).toBeVisible();
      fireEvent.click(within(popup).getByText("Already received a code?"));
      expect(within(popup).getByRole("textbox", { name: "Pairing code" })).toBeEnabled();
      expect(requestMutationSpy).not.toHaveBeenCalledWith("settings.pairing.approve", expect.anything(), expect.anything());
    }

    for (const delivery_status of [undefined, "sent"] as const) {
      await resetAppScenario();
      mockFetchRoutes({ "/api/settings/pairing": { requests: [
        { code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "failed" },
        { code: "IJKL-MNOP", channel: "feishu.second", sender_id: "bob", delivery_status },
      ] } });
      render(<App />);
      const popup = await screen.findByRole("dialog", { name: "Pair account" });
      expect(within(popup).getByRole("textbox", { name: "Pairing code" })).toBeEnabled();
      expect(within(popup).queryByRole("alert")).not.toBeInTheDocument();
      expect(within(popup).getByText("2 pending")).toBeVisible();
    }

    await resetAppScenario();
    {
      vi.useFakeTimers();
      try {
        mockFetchRoutes({ "/api/settings/pairing": { requests: [{
          code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent",
        }] } });
        render(<App />);
        await act(async () => {});
        fireEvent.click(within(screen.getByRole("dialog", { name: "Pair account" }))
          .getByRole("button", { name: "Handle later" }));
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();

        await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        const popup = screen.getByRole("dialog", { name: "Pair account" });
        expect(popup).toBeVisible();
        expect(within(popup).getByRole("textbox", { name: "Pairing code" })).toBeEnabled();
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      let requests = [
        { code: "ABCD-EFGH", channel: "feishu", sender_id: "alice-42", delivery_status: "sent" },
      ];
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/pairing": () => ({ requests }),
        "/api/settings/nanobot-features": { features: [], enabled_count: 0 },
      });
      requestMutationSpy.mockImplementation(async (action: string, params: Record<string, unknown>) => {
        if (action === "settings.pairing.deny" && params.code === "ABCD-EFGH") {
          requests = [];
          return { requests };
        }
        return {};
      });

      window.history.replaceState(null, "", "/#/channels");
      render(<App />);
      await act(async () => {
        await import("@/components/settings/SettingsView");
      });
      const popup = await screen.findByRole("dialog", { name: "Pair account" });
      expect(within(popup).getByText("Feishu: alice-42")).toBeVisible();

      // Snooze the popup and reopen it from the Channels page toolbar badge.
      fireEvent.click(within(popup).getByRole("button", { name: "Handle later" }));
      expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();

      const pendingBadge = await screen.findByRole("button", { name: "Pending pairing (1)" });
      expect(pendingBadge).toBeVisible();
      fireEvent.click(pendingBadge);

      const reopened = await screen.findByRole("dialog", { name: "Pair account" });
      expect(within(reopened).getByText("Feishu: alice-42")).toBeVisible();
      fireEvent.click(within(reopened).getByRole("button", { name: "Deny" }));
      expect(requestMutationSpy).not.toHaveBeenCalled();
      fireEvent.click(within(reopened).getByRole("button", { name: "Confirm deny" }));

      await waitFor(() => expect(requestMutationSpy).toHaveBeenCalledWith(
        "settings.pairing.deny",
        { code: "ABCD-EFGH" },
        expect.any(Number),
      ));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument());
      expect(screen.queryByRole("button", { name: /Pending pairing/ })).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      vi.useFakeTimers();
      try {
        let delivery_status = "failed";
        mockFetchRoutes({ "/api/settings/pairing": () => ({ requests: [{
          code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status,
        }] }) });
        render(<App />);
        await act(async () => {});
        fireEvent.click(within(screen.getByRole("dialog", { name: "Pair account" }))
          .getByRole("button", { name: "Handle later" }));
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();

        delivery_status = "sent";
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        const popup = screen.getByRole("dialog", { name: "Pair account" });
        expect(within(popup).getByRole("textbox", { name: "Pairing code" })).toBeEnabled();
        expect(within(popup).queryByRole("alert")).not.toBeInTheDocument();
        expect(requestMutationSpy).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      vi.useFakeTimers();
      try {
        let requests = [{ code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent" }];
        mockFetchRoutes({ "/api/settings/pairing": () => ({ requests }) });
        requestMutationSpy
          .mockRejectedValueOnce(new Error("Approval unavailable"))
          // Bound the old automatic retry loop while reproducing it.
          .mockImplementation(() => new Promise(() => {}));
        render(<App />);
        await act(async () => {});
        const popup = screen.getByRole("dialog", { name: "Pair account" });
        fireEvent.change(within(popup).getByRole("textbox", { name: "Pairing code" }), {
          target: { value: "ABCD-EFGH" },
        });
        await act(async () => {});
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        expect(requestMutationSpy).toHaveBeenCalledTimes(1);
        expect(within(popup).getByText("Approval unavailable")).toBeVisible();
        expect(within(popup).getByRole("textbox", { name: "Pairing code" })).toBeEnabled();

        requests = [];
        requestMutationSpy.mockResolvedValueOnce({ requests });
        fireEvent.click(within(popup).getByRole("button", { name: "Retry" }));
        await act(async () => {});
        expect(requestMutationSpy).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      let resolvePairing!: (response: Response) => void;
      const pendingPairing = new Promise<Response>((resolve) => {
        resolvePairing = resolve;
      });
      let reads = 0;
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        if (String(input) !== "/api/settings/pairing") return Promise.resolve({ ok: false, status: 404 } as Response);
        return ++reads === 1 ? pendingPairing : Promise.resolve(jsonResponse({ requests: [{
          code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent",
        }] }));
      });
      vi.stubGlobal("fetch", fetchMock);
      const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");

      const setVisibility = (state: DocumentVisibilityState) => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: state,
        });
        document.dispatchEvent(new Event("visibilitychange"));
      };

      try {
        render(<App />);
        await waitFor(() => {
          expect(fetchMock.mock.calls.filter(([input]) => (
            String(input) === "/api/settings/pairing"
          ))).toHaveLength(1);
        });

        act(() => setVisibility("hidden"));
        act(() => setVisibility("visible"));

        expect(fetchMock.mock.calls.filter(([input]) => (
          String(input) === "/api/settings/pairing"
        ))).toHaveLength(1);
        await act(async () => {
          resolvePairing(jsonResponse({ requests: [] }));
          await pendingPairing;
        });
        expect(screen.getByRole("dialog", { name: "Pair account" })).toBeVisible();
        expect(reads).toBe(2);
      } finally {
        if (visibilityDescriptor) {
          Object.defineProperty(document, "visibilityState", visibilityDescriptor);
        } else {
          Reflect.deleteProperty(document, "visibilityState");
        }
      }
    }
  }, 30_000);

  it("handles mixed sent+unsent batch archive, batch automation aggregation, empty project rename reset, and pairing queue/Escape isolation", async () => {
    // 1. NAN-813: Archiving mixed unsent + sent sessions keeps sent session visible in Archived and restores active route on Undo.
    {
      mockSessions = [
        {
          key: "websocket:chat-unsent", channel: "websocket", chatId: "chat-unsent",
          title: "Unsent topic", preview: "", createdAt: null, updatedAt: null, projectLocked: false,
        },
        {
          key: "websocket:chat-sent", channel: "websocket", chatId: "chat-sent",
          title: "Sent topic", preview: "Hello", createdAt: null, updatedAt: null, projectLocked: true,
        },
      ];
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.click(await within(drawer).findByRole("button", { name: "Select: Unsent topic" }));
      fireEvent.click(within(drawer).getByRole("button", { name: "Select: Sent topic" }));
      const bar = within(screen.getByTestId("mission-control-batch-bar"));
      fireEvent.click(bar.getByRole("button", { name: "Archive" }));
      expect(queryDrawerButton(drawer, "Unsent topic")).not.toBeInTheDocument();
      expect(queryDrawerButton(drawer, "Sent topic")).not.toBeInTheDocument();
      // Open Archived tab — Sent topic must appear, Unsent topic must stay hidden.
      fireEvent.pointerDown(within(drawer).getByTestId("mission-control-more-menu"), { button: 0 });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Archived" }));
      expect(await within(drawer).findByText("Sent topic")).toBeVisible();
      expect(within(drawer).queryByText("Unsent topic")).not.toBeInTheDocument();
      // Undo restores both back into Open.
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      fireEvent.click(within(drawer).getByRole("button", { name: "Back" }));
      expect(getDrawerButton(drawer, "Unsent topic")).toBeVisible();
      expect(getDrawerButton(drawer, "Sent topic")).toBeVisible();
    }

    // 2. NAN-813: Batch deleting multiple sessions blocked by automations aggregates into ONE persistent Toast.
    await resetAppScenario();
    {
      mockSessions = ["a", "b"].map((id) => ({
        key: `websocket:chat-${id}`, channel: "websocket", chatId: `chat-${id}`,
        title: `Topic ${id}`, preview: "", createdAt: null, updatedAt: null,
      }));
      deleteChatSpy.mockImplementation(async (key: string) => ({
        deleted: false,
        blocked_by_automations: true,
        automations: [{
          id: `job-${key}`, name: `Job for ${key}`, enabled: true,
          schedule: { kind: "every", every_ms: 86_400_000 }, payload: { message: "Ping" }, state: {},
        }],
      }));
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.click(await within(drawer).findByRole("button", { name: "Select: Topic a" }));
      fireEvent.click(within(drawer).getByRole("button", { name: "Select: Topic b" }));
      const bar = within(screen.getByTestId("mission-control-batch-bar"));
      vi.useFakeTimers();
      try {
        fireEvent.click(bar.getByRole("button", { name: "Delete" }));
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(document.querySelectorAll("[data-toast-tone]")).toHaveLength(1);
        expect(screen.getByText("Delete 2 topics and linked automations?")).toBeVisible();
        expect(screen.getByRole("button", { name: "2 automations" })).toBeVisible();
      } finally {
        vi.useRealTimers();
      }
    }

    // 3. NAN-823: Project rename dialog auto-selects, restores focus on Escape, and allows clearing custom name to reset override.
    await resetAppScenario();
    {
      const user = userEvent.setup();
      const persisted: { state?: SidebarStatePayload } = {
        state: { project_name_overrides: { "/code/demo": "Custom Demo" } } as unknown as SidebarStatePayload,
      };
      mockFetchRoutes({ "/api/webui/sidebar-state": () => persisted.state ?? {} });
      setSidebarStateSpy.mockImplementation(async (state: SidebarStatePayload) => {
        persisted.state = state;
        return state;
      });
      mockSessions = [{
        key: "websocket:chat-demo", channel: "websocket", chatId: "chat-demo",
        title: "Demo topic", preview: "", createdAt: null, updatedAt: null,
        workspaceScope: { project_path: "/code/demo", project_name: "demo", access_mode: "restricted" },
      }];
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      act(() => statusHandlers.forEach((handler) => handler("open")));
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      const projectSection = within(drawer).getByRole("region", { name: "Custom Demo" });
      const actionsButton = within(projectSection).getByRole("button", { name: "Topic actions for Custom Demo" });
      fireEvent.pointerDown(actionsButton, { button: 0 });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
      const dialog = await screen.findByRole("dialog", { name: "Rename project" });
      const field = within(dialog).getByRole("textbox", { name: "Project name" }) as HTMLInputElement;
      await waitFor(() => expect(field).toHaveFocus());
      expect(field.selectionStart).toBe(0);
      expect(field.selectionEnd).toBe("Custom Demo".length);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Rename project" })).not.toBeInTheDocument());
      await waitFor(() => expect(actionsButton).toHaveFocus());
      fireEvent.pointerDown(actionsButton, { button: 0 });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
      const reopenedDialog = await screen.findByRole("dialog", { name: "Rename project" });
      const reopenedField = within(reopenedDialog).getByRole("textbox", { name: "Project name" });
      fireEvent.change(reopenedField, { target: { value: "" } });
      fireEvent.click(within(reopenedDialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(persisted.state?.project_name_overrides["/code/demo"]).toBeUndefined());
    }

    // 4. NAN-828: Pairing popup supports multi-request prev/next, clears errors on snooze, localizes expiry, and does not block unfocused Escape.
    await resetAppScenario();
    {
      await i18n.changeLanguage("zh-CN");
      try {
        mockFetchRoutes({
          "/api/settings/pairing": {
            requests: [
              { code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent", expires_in_seconds: 240 },
              { code: "IJKL-MNOP", channel: "telegram", sender_id: "bob", delivery_status: "sent", expires_in_seconds: 30 },
            ],
          },
        });
        requestMutationSpy.mockRejectedValueOnce(new Error("Approval unavailable"));
        render(<App />);
        const popup = await screen.findByRole("dialog", { name: "账号配对" });
        expect(popup).toHaveTextContent("4 分钟后");
        expect(within(popup).getByText("1 / 2")).toBeVisible();
        fireEvent.click(within(popup).getByRole("button", { name: "下一条配对请求" }));
        expect(within(popup).getByText("2 / 2")).toBeVisible();
        expect(popup).toHaveTextContent("30 秒后");
        fireEvent.click(within(popup).getByRole("button", { name: "上一条配对请求" }));
        expect(within(popup).getByText("1 / 2")).toBeVisible();
        // Trigger an error, snooze request 1 — request 2 stays visible with error cleared.
        fireEvent.change(within(popup).getByRole("textbox", { name: "配对码" }), { target: { value: "ABCD-EFGH" } });
        expect(await within(popup).findByRole("alert")).toHaveTextContent("Approval unavailable");
        fireEvent.click(within(popup).getByRole("button", { name: "稍后处理" }));
        expect(within(popup).queryByRole("alert")).not.toBeInTheDocument();
        expect(popup).toHaveTextContent("30 秒后");
        fireEvent.click(within(popup).getByRole("button", { name: "稍后处理" }));
        expect(screen.queryByRole("dialog", { name: "账号配对" })).not.toBeInTheDocument();
      } finally {
        await i18n.changeLanguage("en");
      }
    }
  }, 30_000);
});
