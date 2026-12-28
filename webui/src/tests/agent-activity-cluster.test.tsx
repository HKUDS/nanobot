import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { memo, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentActivityCluster } from "@/components/thread/AgentActivityCluster";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import { TrajectoryScrollRail } from "@/components/thread/activity/TrajectoryScrollRail";
import { SubagentTasksContext, type SubagentTasksContextValue } from "@/components/thread/subagent-tasks-context";
import { preloadMarkdownText } from "@/components/MarkdownText";
import { ThreadToastViewport, ToastProvider } from "@/components/ui/toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { McpCatalogContext } from "@/hooks/useMcpPresetCatalog";
import { ThreadVisibilityContext } from "@/hooks/useThreadVisibility";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import { setAppLanguage } from "@/i18n";
import { DEFAULT_LOCAL_PREFS, LOCAL_PREFS_STORAGE_KEY, writeLocalPreferences } from "@/lib/local-preferences";
import type { ObservedSubagentTask } from "@/lib/subagent-tasks";
import type { CliAppInfo, McpPresetInfo, UIMessage } from "@/lib/types";

function getActivityDisclosure() {
  const button = document.querySelector<HTMLButtonElement>("button[data-thread-disclosure]");
  if (!button) throw new Error("Activity disclosure button not found");
  return button;
}

function openLiveActivity(expectedName?: RegExp | string) {
  const button = expectedName
    ? screen.getByRole("button", { name: expectedName })
    : getActivityDisclosure();
  fireEvent.click(button);
  return button;
}

function resetSubScenario() {
  cleanup();
  vi.clearAllMocks();
  localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY);
}

const renderCounts = vi.hoisted(() => ({
  shell: 0,
  timeline: 0,
  pinnedRail: 0,
  miniGraph: 0,
  scrollRail: 0,
  wheel: 0,
}));

function resetRenderCounts() {
  renderCounts.shell = 0;
  renderCounts.timeline = 0;
  renderCounts.pinnedRail = 0;
  renderCounts.miniGraph = 0;
  renderCounts.scrollRail = 0;
  renderCounts.wheel = 0;
}

function instrumentComponent<P extends object>(
  component: unknown,
  onRender: () => void,
) {
  const maybeMemo = component as {
    type?: (props: P) => ReactNode;
    compare?: ((prevProps: Readonly<P>, nextProps: Readonly<P>) => boolean) | null;
  };
  if (maybeMemo && typeof maybeMemo === "object" && typeof maybeMemo.type === "function") {
    const Inner = maybeMemo.type;
    const Wrapped = (props: P) => {
      onRender();
      return Inner(props);
    };
    Wrapped.displayName = Inner.name || "InstrumentedMemo";
    return memo(Wrapped, maybeMemo.compare ?? undefined);
  }
  const Fn = component as (props: P) => ReactNode;
  const Wrapped = (props: P) => {
    onRender();
    return Fn(props);
  };
  Wrapped.displayName = Fn.name || "InstrumentedComponent";
  return Wrapped;
}

vi.mock("@/components/thread/activity/DiffSyntaxHighlight", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/thread/activity/DiffSyntaxHighlight")>();
  return { ...actual, DiffSyntaxHighlight: actual.PlainDiffLines };
});

vi.mock("@/components/thread/activity/ThinkingReasoningShell", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/thread/activity/ThinkingReasoningShell")>();
  return {
    ...actual,
    ThinkingReasoningShell: instrumentComponent(actual.ThinkingReasoningShell, () => {
      renderCounts.shell += 1;
    }),
  };
});

vi.mock("@/components/thread/activity/TrajectoryTimeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/thread/activity/TrajectoryTimeline")>();
  return {
    ...actual,
    TrajectoryTimeline: instrumentComponent(actual.TrajectoryTimeline, () => {
      renderCounts.timeline += 1;
    }),
    PinnedFileCommitsRail: instrumentComponent(actual.PinnedFileCommitsRail, () => {
      renderCounts.pinnedRail += 1;
    }),
  };
});

vi.mock("@/components/thread/activity/TrajectoryMiniGraph", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/thread/activity/TrajectoryMiniGraph")>();
  return {
    ...actual,
    TrajectoryMiniGraph: instrumentComponent(actual.TrajectoryMiniGraph, () => {
      renderCounts.miniGraph += 1;
    }),
  };
});

vi.mock("@/components/thread/activity/TrajectoryScrollRail", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/thread/activity/TrajectoryScrollRail")>();
  return {
    ...actual,
    TrajectoryScrollRail: instrumentComponent(actual.TrajectoryScrollRail, () => {
      renderCounts.scrollRail += 1;
    }),
  };
});

vi.mock("@/components/thread/activity/LatestActivityWheel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/thread/activity/LatestActivityWheel")>();
  return {
    ...actual,
    LatestActivityWheel: instrumentComponent(actual.LatestActivityWheel, () => {
      renderCounts.wheel += 1;
    }),
  };
});

const BLENDER_CLI_APP: CliAppInfo = {
  name: "blender",
  display_name: "Blender",
  category: "3d",
  description: "3D creation",
  requires: "",
  source: "harness",
  entry_point: "cli-anything-blender",
  install_supported: true,
  installed: true,
  available: true,
  status: "installed",
  logo_url: "https://example.invalid/blender.svg",
  brand_color: "#E87D0D",
  skill_installed: true,
};

const BROWSERBASE_MCP: McpPresetInfo = {
  name: "browserbase",
  display_name: "Browserbase",
  category: "browser",
  description: "Cloud browser automation",
  docs_url: "https://docs.browserbase.com",
  transport: "streamableHttp",
  requires: "Browserbase API key",
  note: "",
  install_supported: true,
  installed: true,
  configured: true,
  available: true,
  status: "configured",
  icons: [{ src: "https://example.invalid/browserbase.svg" }],
  brand_color: "#111827",
  required_fields: [],
  connection_summary: "https://mcp.browserbase.com/mcp",
};

function unifiedFileDiff(lines: string[], truncated = false) {
  return {
    format: "unified" as const,
    context: 3,
    truncated,
    text: lines.join("\n"),
  };
}

function activityMessages(extraReasoning = "", extraTool?: UIMessage): UIMessage[] {
  const rows: UIMessage[] = [
    {
      id: "r1",
      role: "assistant",
      content: "",
      reasoning: `thinking${extraReasoning}`,
      reasoningStreaming: true,
      isStreaming: true,
      createdAt: 1,
    },
    {
      id: "t1",
      role: "tool",
      kind: "trace",
      content: "search()",
      traces: ["search()"],
      createdAt: 2,
    },
  ];
  if (extraTool) rows.push(extraTool);
  return rows;
}

function installReducedMotion() {
  const original = window.matchMedia;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
  return () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: original,
    });
  };
}

describe("AgentActivityCluster", () => {
  afterEach(() => { localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY); });

  it("preserves exec session order, redacts secrets, handles mixed/text-only traces, and resolves delayed command labels", () => {
    const id = "012345abcdef";
    const sessionLine = `exec_session(${JSON.stringify({ session_id: id })})`;
    const readLine = 'read_file({"path":"README.md"})';

    {
      const messages: UIMessage[] = [{
        id: "session-activity", role: "tool", kind: "trace", content: sessionLine,
        traces: [sessionLine, readLine], createdAt: 1,
        toolEvents: [
          { name: "exec_session", call_id: "poll-1", arguments: { session_id: id }, phase: "end", result: `Process running. session_id: ${id}\nRuntime remaining: 100.0s\nElapsed: 1.0s` },
          { name: "read_file", call_id: "read-1", arguments: { path: "README.md" }, phase: "end" },
          { name: "exec_session", call_id: "poll-2", arguments: { session_id: id }, phase: "end", result: "Exit code: 7\nElapsed: 2.0s" },
        ],
      }];
      const commands = new Map([[id, "npm test --token secret-value"]]);
      const { container } = render(
        <ExecSessionCommandsContext.Provider value={commands}>
          <AgentActivityCluster messages={messages} isTurnStreaming hasBodyBelow={false} />
        </ExecSessionCommandsContext.Provider>,
      );
      openLiveActivity(/^Running command/);
      const content = screen.getByTestId("agent-activity-content");
      const rows = within(content).getAllByTestId("activity-line");
      expect(rows).toHaveLength(3);
      expect(rows[0]).toHaveAttribute("data-trajectory-command", "");
      expect(rows[0]).toHaveTextContent("$npm test --token ••••");
      expect(rows[1]).toHaveTextContent("ReadREADME.md");
      expect(rows[2]).toHaveAttribute("data-trajectory-command", "");
      expect(rows[2]).toHaveTextContent("$npm test --token ••••exit 7");
      expect(container.innerHTML).not.toContain(id);
      expect(container.innerHTML).not.toContain("secret-value");
    }

    resetSubScenario();

    {
      const legacy = 'read_file({"path":"later.txt"})';
      const message: UIMessage = {
        id: "mixed-activity", role: "tool", kind: "trace", content: legacy,
        traces: [sessionLine, legacy], createdAt: 1,
        toolEvents: [{
          name: "exec_session", call_id: "check",
          arguments: { session_id: id }, phase: "end", result: "Exit code: 0\nElapsed: 2.0s",
        }],
      };
      render(<AgentActivityCluster messages={[message]} isTurnStreaming hasBodyBelow={false} />);
      openLiveActivity(/^Reading/);
      const rows = within(screen.getByTestId("agent-activity-content")).getAllByTestId("activity-line");
      expect(rows.map((row) => row.textContent)).toEqual([
        "$Done",
        "Readinglater.txt",
      ]);
    }

    resetSubScenario();

    {
      const legacy = 'read_file({"path":"later.txt"})';
      const message: UIMessage = {
        id: "mixed-repeats", role: "tool", kind: "trace", content: legacy,
        traces: [sessionLine, sessionLine, legacy], createdAt: 1,
        toolEvents: [
          {
            name: "exec_session", call_id: "check-1", arguments: { session_id: id }, phase: "end",
            result: `Process running. session_id: ${id}\nRuntime remaining: 100.0s\nElapsed: 1.0s`,
          },
          { name: "exec_session", call_id: "check-2", arguments: { session_id: id }, phase: "end", result: "Exit code: 0\nElapsed: 2.0s" },
        ],
      };
      render(<AgentActivityCluster messages={[message]} isTurnStreaming hasBodyBelow={false} />);
      openLiveActivity(/^Reading/);
      const rows = within(screen.getByTestId("agent-activity-content")).getAllByTestId("activity-line");
      expect(rows.map((row) => row.textContent)).toEqual([
        "$Running",
        "$Done",
        "Readinglater.txt",
      ]);
    }

    resetSubScenario();

    {
      const line = 'exec_session({"session_id":"012345abcdef","input":"private-stdin"})';
      const message: UIMessage = { id: "legacy-session", role: "tool", kind: "trace", content: line, traces: [line], createdAt: 1 };
      const { container } = render(<AgentActivityCluster messages={[message]} isTurnStreaming={false} hasBodyBelow={false} expanded />);
      expect(container).toHaveTextContent("Unknown status");
      expect(container).not.toHaveTextContent("Sent input");
      expect(container).not.toHaveTextContent("private-stdin");
      expect(container.innerHTML).not.toContain(id);
    }

    resetSubScenario();

    {
      const messages: UIMessage[] = [{
        id: "session-activity", role: "tool", kind: "trace", content: sessionLine, traces: [sessionLine], createdAt: 1,
        toolEvents: [{ name: "exec_session", call_id: "poll", arguments: { session_id: id }, phase: "end", result: "Exit code: 0\nElapsed: 2.0s" }],
      }];
      const view = (commands: ReadonlyMap<string, string>) => (
        <ExecSessionCommandsContext.Provider value={commands}>
          <AgentActivityCluster messages={messages} isTurnStreaming hasBodyBelow={false} />
        </ExecSessionCommandsContext.Provider>
      );
      const { rerender, container } = render(view(new Map()));
      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent("Done");
      expect(container.innerHTML).not.toContain(id);
      rerender(view(new Map([[id, "bun test"]])));
      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent("$ bun test");
      expect(container.innerHTML).not.toContain(id);
      openLiveActivity(/^Running command/);
      expect(within(screen.getByTestId("agent-activity-content")).getByTestId("activity-line")).toHaveTextContent("$bun test");
      expect(container.innerHTML).not.toContain(id);
    }
  });

  it("folds only long consecutive passive checks and lets users inspect every observation", () => {
    const a = "012345abcdef";
    const b = "fedcba543210";
    const running = (id: string) => `Process running. session_id: ${id}\nRuntime remaining: 100.0s\nElapsed: 1.0s`;
    const view = (checks: number) => {
      const events: NonNullable<UIMessage["toolEvents"]> = [
        ...Array.from({ length: checks }, (_, index) => ({
          name: "exec_session", call_id: `a-${index}`,
          arguments: { session_id: a }, phase: "end" as const, result: running(a),
        })),
        { name: "exec_session", call_id: "input", arguments: { session_id: a, input: "private" }, phase: "end", result: running(a) },
        ...Array.from({ length: 7 }, (_, index) => ({
          name: "exec_session", call_id: `b-${index}`,
          arguments: { session_id: b }, phase: "end" as const, result: running(b),
        })),
        { name: "exec_session", call_id: "failed", arguments: { session_id: b }, phase: "error", error: "query failed" },
        { name: "exec_session", call_id: "finished", arguments: { session_id: a }, phase: "end", result: "Exit code: 0\nElapsed: 1.0s" },
      ];
      const message: UIMessage = {
        id: "many-checks", role: "tool", kind: "trace", content: "exec_session()",
        traces: events.map((event) => `exec_session(${JSON.stringify(event.arguments)})`), toolEvents: events, createdAt: 1,
      };
      return (
        <ExecSessionCommandsContext.Provider value={new Map([[a, "test-a"], [b, "test-b"]])}>
          <AgentActivityCluster messages={[message]} isTurnStreaming hasBodyBelow={false} />
        </ExecSessionCommandsContext.Provider>
      );
    };
    const { rerender, container } = render(view(10));
    openLiveActivity(/^Running command/);
    const content = screen.getByTestId("agent-activity-content");
    expect(within(content).getAllByTestId("activity-line")).toHaveLength(5);
    expect(content).toHaveTextContent("Sent input$test-a");
    expect(content).toHaveTextContent("$test-bCheck failed");
    expect(content).toHaveTextContent("$test-a");
    expect(container).not.toHaveTextContent("private");
    expect(container).not.toHaveTextContent("query failed");
    fireEvent.click(screen.getByRole("button", { name: "Show 9 earlier checks" }));
    expect(within(content).getAllByTestId("activity-line")).toHaveLength(14);
    expect(screen.getByRole("button", { name: "Hide 9 earlier checks" })).toHaveAttribute("aria-expanded", "true");
    rerender(view(11));
    expect(within(content).getAllByTestId("activity-line")).toHaveLength(15);
    fireEvent.click(screen.getByRole("button", { name: "Hide 10 earlier checks" }));
    expect(within(content).getAllByTestId("activity-line")).toHaveLength(5);
    expect(screen.getByRole("button", { name: "Show 6 earlier checks" })).toBeInTheDocument();
  });

  it("honors the activity preference and manual overrides across streaming states", () => {
    for (const isTurnStreaming of [false, true]) {
      render(<AgentActivityCluster messages={activityMessages()} isTurnStreaming={isTurnStreaming} hasBodyBelow={false} />);
      const disclosure = screen.getByRole("button", { name: isTurnStreaming ? /^Running in parallel/ : /^Worked/ });
      expect(disclosure).toHaveAttribute("aria-expanded", "false");
      act(() => { writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, activityMode: "expanded" }); });
      expect(disclosure).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(disclosure);
      expect(disclosure).toHaveAttribute("aria-expanded", "false");
      act(() => { writeLocalPreferences(DEFAULT_LOCAL_PREFS); });
      expect(disclosure).toHaveAttribute("aria-expanded", "false");
      act(() => { writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, activityMode: "expanded" }); });
      expect(disclosure).toHaveAttribute("aria-expanded", "true");
      resetSubScenario();
    }
  });

  it("updates existing activity when the language changes without altering raw values", async () => {
    const query = "release notes";
    const path = "src/app.tsx";
    const cliArgs = { name: "blender", args: ["--background", "scene.blend"], json: true };
    const cliLine = `run_cli_app(${JSON.stringify(cliArgs)})`;
    try {
      render(
        <AgentActivityCluster
          messages={[
            {
              id: "localized-activity",
              role: "tool",
              kind: "trace",
              content: cliLine,
              traces: [
                `grep(${JSON.stringify({ pattern: query })})`,
                `read_file(${JSON.stringify({ path })})`,
                cliLine,
                'mcp_browserbase_browser_navigate({"url":"https://example.com"})',
                "edit_file()",
              ],
              toolEvents: [
                {
                  phase: "end",
                  call_id: "localized-grep",
                  name: "grep",
                  arguments: { pattern: query },
                },
                {
                  phase: "start",
                  call_id: "localized-read",
                  name: "read_file",
                  arguments: { path },
                },
                {
                  phase: "start",
                  call_id: "localized-blender",
                  name: "run_cli_app",
                  arguments: cliArgs,
                },
                {
                  phase: "start",
                  call_id: "localized-browserbase",
                  name: "mcp_browserbase_browser_navigate",
                  arguments: { url: "https://example.com" },
                },
              ],
              fileEdits: [{
                call_id: "localized-file-edit",
                tool: "edit_file",
                path,
                phase: "end",
                added: 1,
                deleted: 0,
                approximate: false,
                status: "done",
                operation: "create",
              }],
              createdAt: 1,
            },
          ]}
          isTurnStreaming
          hasBodyBelow={false}
          cliApps={[BLENDER_CLI_APP]}
          mcpPresets={[BROWSERBASE_MCP]}
        />,
      );

      openLiveActivity(/^Running in parallel/);
      const content = screen.getByTestId("agent-activity-content");
      expect(content).toHaveTextContent(`Searched “${query}”`);
      expect(content).toHaveTextContent(`Reading${path}`);
      expect(content).toHaveTextContent("Running Blender --json --background scene.blend");
      expect(content).toHaveTextContent("Opening example.com Browserbase");
      expect(within(content).getByRole("img", { name: "Created" })).toHaveTextContent("A");
      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent(path);

      await act(async () => setAppLanguage("zh-CN"));

      expect(content).toHaveTextContent(`搜索 “${query}”`);
      expect(content).toHaveTextContent(`读取${path}`);
      expect(content).toHaveTextContent("运行 Blender --json --background scene.blend");
      expect(content).toHaveTextContent("打开 example.com Browserbase");
      expect(within(content).getByRole("img", { name: "新建" })).toHaveTextContent("A");
      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent(path);

      await act(async () => setAppLanguage("ja"));

      expect(content).toHaveTextContent(`検索済み “${query}”`);
      expect(content).toHaveTextContent(`読み込み中${path}`);
      expect(content).toHaveTextContent("Blender を実行中 --json --background scene.blend");
      expect(content).toHaveTextContent("アクセス中 example.com Browserbase");
      expect(within(content).getByRole("img", { name: "作成済み" })).toHaveTextContent("A");
      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent(path);
    } finally {
      await act(async () => setAppLanguage("en"));
    }
  });

  it("shows localized punctuation-free model retry progress in the activity header", async () => {
    const cases = [
      {
        locale: "en" as const,
        waiting: "Connection failed Retry in 5s",
        retrying: "Connection failed Retrying",
        exhausted: "Connection failed Ending turn",
      },
      {
        locale: "zh-CN" as const,
        waiting: "连接失败 5s 后重试",
        retrying: "连接失败 重试中",
        exhausted: "连接失败 本轮已中止",
      },
    ];

    try {
      for (const { locale, waiting, retrying, exhausted } of cases) {
        await act(async () => setAppLanguage(locale));
        vi.useFakeTimers();
        try {
          const retryStatus = {
            state: "waiting" as const,
            attempt: 1,
            max_attempts: 4,
            error_kind: "connection" as const,
            next_retry_at: Date.now() / 1000 + 5,
          };
          const { rerender, unmount } = render(
            <AgentActivityCluster messages={[]} isTurnStreaming hasBodyBelow={false} retryStatus={retryStatus} />,
          );

          expect(screen.getByRole("status", { name: waiting })).toBeVisible();
          act(() => { vi.advanceTimersByTime(5_000); });
          expect(screen.getByRole("status", { name: retrying })).toBeVisible();

          rerender(
            <AgentActivityCluster
              messages={[]}
              isTurnStreaming
              hasBodyBelow={false}
              retryStatus={{ ...retryStatus, state: "exhausted", attempt: 4 }}
            />,
          );
          expect(screen.getByRole("status", { name: exhausted })).toBeVisible();
          unmount();
        } finally {
          vi.useRealTimers();
          resetSubScenario();
        }
      }
    } finally {
      await act(async () => setAppLanguage("en"));
    }
  });

  it("loads deferred trace details only after completed activity is expanded", async () => {
    for (const summary of ["exec(…)", ""]) {
      const onLoadTraceDetails = vi.fn();
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-deferred",
            role: "tool",
            kind: "trace",
            content: summary,
            traces: summary ? [summary] : [],
            traceDetail: {
              ref: "9.tr-deadbeefdeadbeef",
              bytes: 40_000,
              traceCount: 1,
            },
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
          onLoadTraceDetails={onLoadTraceDetails}
        />,
      );

      expect(onLoadTraceDetails).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /Worked/ }));
      await waitFor(() => {
        expect(onLoadTraceDetails).toHaveBeenCalledWith(["9.tr-deadbeefdeadbeef"]);
      });
      resetSubScenario();
    }
  });

  it("keeps intermediate assistant output as normal Markdown inside live activity", async () => {
    await act(async () => {
      await preloadMarkdownText();
    });

    render(
      <AgentActivityCluster
        messages={[
          {
            id: "model-activity",
            role: "assistant",
            content: "**partial answer**",
            activityKind: "model",
            isStreaming: true,
            createdAt: 1,
          },
        ]}
        isTurnStreaming
        hasBodyBelow={false}
      />,
    );

    openLiveActivity(/^Working/);
    const content = screen.getByTestId("agent-activity-content");
    await waitFor(() => expect(content.querySelector("strong")).not.toBeNull());
    expect(content.querySelector("strong")).toHaveTextContent("partial answer");
    expect(screen.queryByTestId("activity-line")).not.toBeInTheDocument();
  });

  it("uses the Git-history trajectory layout, expandable thought rows, and inline multi-file chips with +N overflow", async () => {
    for (const isTurnStreaming of [false, true]) {
      const onExpandedChange = vi.fn();
      const props = {
        messages: activityMessages(),
        isTurnStreaming,
        hasBodyBelow: false,
        ...(isTurnStreaming ? {} : { expanded: true }),
        onExpandedChange,
      };
      const view = render(<AgentActivityCluster {...props} />);
      const header = getActivityDisclosure();
      if (isTurnStreaming) fireEvent.click(header);
      const content = screen.getByTestId("agent-activity-content");

      expect(header.querySelector("svg")).toHaveAttribute("data-icon", "trajectory-mini-graph");
      expect(header).toHaveAttribute("aria-expanded", "true");

      view.rerender(<AgentActivityCluster {...props} messages={activityMessages(" updated", {
        id: "next-tool", role: "tool", kind: "trace", content: "open_browser()", createdAt: 3,
      })} />);
      expect(screen.getByTestId("agent-activity-content")).toBe(content);
      expect(content).toHaveTextContent("thinking updated");
      fireEvent.click(header);
      if (isTurnStreaming) {
        expect(screen.queryByTestId("agent-activity-content")).not.toBeInTheDocument();
      } else {
        expect(onExpandedChange).toHaveBeenCalledWith(false);
      }
      resetSubScenario();
    }

    await act(async () => {
      await preloadMarkdownText();
    });
    render(
      <AgentActivityCluster
        messages={[
          {
            id: "reasoning-line",
            role: "assistant",
            content: "",
            reasoning: "**Planning** the next step\nwithout a nested title",
            reasoningStreaming: false,
            createdAt: 1,
          },
          {
            id: "tool-line",
            role: "tool",
            kind: "trace",
            content: 'grep({"pattern":"needle","path":"workspace/file.txt"})',
            traces: ['grep({"pattern":"needle","path":"workspace/file.txt"})'],
            createdAt: 2,
          },
          {
            id: "fetch-line",
            role: "tool",
            kind: "trace",
            content: 'web_fetch({"url":"https://example.com/docs"})',
            traces: ['web_fetch({"url":"https://example.com/docs"})'],
            createdAt: 3,
          },
        ]}
        isTurnStreaming={false}
        hasBodyBelow={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

    const thoughtRow = screen.getByTestId("trajectory-reasoning-row");
    expect(thoughtRow).toHaveAttribute("aria-expanded", "false");
    expect(thoughtRow).toHaveTextContent("Planning the next step without a nested title");
    expect(screen.getByTestId("trajectory-thought-toggle")).toBeInTheDocument();
    expect(screen.queryByTestId("trajectory-thought-drawer")).not.toBeInTheDocument();

    fireEvent.click(thoughtRow);
    expect(thoughtRow).toHaveAttribute("aria-expanded", "true");
    expect(thoughtRow).not.toHaveTextContent(/^Thinking/);
    const thoughtDrawer = screen.getByTestId("trajectory-thought-drawer");
    await waitFor(() => expect(thoughtDrawer.querySelector("strong")).not.toBeNull());
    expect(thoughtDrawer.querySelector("strong")).toHaveTextContent("Planning");

    fireEvent.click(thoughtRow);
    expect(thoughtRow).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("trajectory-thought-drawer")).not.toBeInTheDocument();

    const lines = within(screen.getByTestId("agent-activity-content")).getAllByTestId("activity-line");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toHaveTextContent("Searched “needle”");
    expect(lines[1]).toHaveTextContent("Readexample.com/docs");

    resetSubScenario();

    const onOpenFilePreview = vi.fn();
    const readPaths = [
      "src/components/alpha-handler.ts",
      "src/components/bravo-handler.ts",
      "src/components/charlie-handler.ts",
      "src/components/delta-handler.ts",
      "src/components/echo-handler.ts",
      "src/components/foxtrot-handler.ts",
      "src/components/golf-handler.ts",
      "src/components/hotel-handler.ts",
    ];
    render(
      <AgentActivityCluster
        messages={[{
          id: "multi-read",
          role: "tool",
          kind: "trace",
          content: `read_file(${JSON.stringify({ path: readPaths.at(-1) })})`,
          traces: readPaths.map((path) => `read_file(${JSON.stringify({ path })})`),
          createdAt: 1,
        }]}
        isTurnStreaming={false}
        hasBodyBelow={false}
        onOpenFilePreview={onOpenFilePreview}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

    expect(screen.getByRole("button", { name: "alpha-handler.ts" })).toBeInTheDocument();
    const overflow = screen.getByTestId("trajectory-multifile-overflow");
    expect(overflow).toHaveTextContent(/^\+\d+$/);
    expect(screen.queryByTestId("trajectory-multifile-popover")).not.toBeInTheDocument();

    fireEvent.click(overflow);
    const popover = screen.getByTestId("trajectory-multifile-popover");
    expect(popover).toHaveTextContent("8 files read");
    expect(popover).toHaveTextContent("hotel-handler.ts");

    fireEvent.click(within(popover).getByText("hotel-handler.ts").closest("button")!);
    expect(onOpenFilePreview).toHaveBeenCalledWith("src/components/hotel-handler.ts");
    expect(screen.queryByTestId("trajectory-multifile-popover")).not.toBeInTheDocument();
  });

  it("renders flat live reasoning, transitions completion state, and keeps untouched details folded", () => {
    {
      const liveReasoning: UIMessage = {
        id: "r-check",
        role: "assistant",
        content: "",
        reasoning: "checking a source",
        reasoningStreaming: true,
        isStreaming: true,
        createdAt: 1,
      };
      const { container, rerender } = render(
        <AgentActivityCluster messages={[liveReasoning]} isTurnStreaming hasBodyBelow />,
      );

      expect(container.querySelector(".activity-shell")).toHaveAttribute("data-state", "thinking");
      openLiveActivity(/^Thinking/);
      const row = screen.getByTestId("trajectory-reasoning-row");
      expect(within(row).getByText("checking a source")).toHaveAttribute("data-sheen-text", "checking a source");

      rerender(
        <AgentActivityCluster
          messages={[{ ...liveReasoning, reasoningStreaming: false, isStreaming: false }]}
          isTurnStreaming={false}
          hasBodyBelow
        />,
      );

      expect(container.querySelector(".activity-shell")).toHaveAttribute("data-state", "done");
      expect(within(row).getByText("checking a source")).not.toHaveAttribute("data-sheen-text");
      expect(getActivityDisclosure()).toHaveAttribute("aria-label", expect.stringMatching(/^Worked/));
    }

    resetSubScenario();

    {
      const liveReasoning: UIMessage = {
        id: "r-collapse",
        role: "assistant",
        content: "",
        reasoning: "checking files",
        reasoningStreaming: true,
        isStreaming: true,
        createdAt: 1,
      };
      const { rerender } = render(
        <AgentActivityCluster messages={[liveReasoning]} isTurnStreaming hasBodyBelow />,
      );
      expect(screen.getByRole("button", { name: /^Thinking/ })).toHaveAttribute("aria-expanded", "false");
      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent("checking files");

      rerender(
        <AgentActivityCluster
          messages={[{ ...liveReasoning, reasoningStreaming: false, isStreaming: false }]}
          isTurnStreaming={false}
          hasBodyBelow
        />,
      );
      expect(screen.queryByTestId("latest-activity-wheel")).not.toBeInTheDocument();
      expect(screen.queryByTestId("agent-activity-content")).not.toBeInTheDocument();
      const disclosure = screen.getByRole("button", { name: "Worked" });
      expect(disclosure).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(disclosure);
      expect(screen.getByTestId("agent-activity-content")).toHaveTextContent("checking files");
    }
  });

  it("formats activity header timing, completed history labels, dynamic live headers, and working sheen animation", () => {
    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "r-history",
            role: "assistant",
            content: "",
            reasoning: "historical thought",
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow
          turnLatencyMs={12_400}
        />,
      );
      expect(screen.getByText("Worked 12s")).toBeInTheDocument();
    }

    resetSubScenario();

    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "r-old-history",
            role: "assistant",
            content: "",
            reasoning: "old historical thought",
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow
        />,
      );
      expect(screen.getByText("Worked")).toBeInTheDocument();
      expect(screen.queryByText("Worked 0s")).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      const args = { path: "skills/weather/SKILL.md" };
      const line = `read_file(${JSON.stringify(args)})`;
      const messages: UIMessage[] = [{
        id: "t-read-weather-skill",
        role: "tool",
        kind: "trace",
        content: line,
        traces: [line],
        toolEvents: [{
          phase: "end",
          call_id: "call-read-weather-skill",
          name: "read_file",
          arguments: args,
          result: "Weather skill instructions",
        }],
        createdAt: Date.now(),
      }];
      const view = render(
        <AgentActivityCluster messages={messages} isTurnStreaming hasBodyBelow={false} />,
      );
      openLiveActivity(/^Reading/);
      const header = within(getActivityDisclosure()).getByText(/^Reading/);
      expect(header).toHaveAttribute("data-sheen-text", "Reading");
      const content = screen.getByTestId("agent-activity-content");
      const readLabel = within(content).getByText("Read");
      expect(readLabel).not.toHaveAttribute("data-sheen-text");
      expect(content).toHaveTextContent("skills/weather/SKILL.md");

      view.rerender(
        <AgentActivityCluster messages={messages} isTurnStreaming={false} hasBodyBelow={false} />,
      );
      expect(within(getActivityDisclosure()).getByText(/^Worked/)).toBe(header);
      expect(header).not.toHaveAttribute("data-sheen-text");
    }
  });

  it("renders inline file edit rows, preserves turn order, omits zero counters, and handles file-only and multi-file patches", () => {
    const restoreMotion = installReducedMotion();
    try {
      render(
        <AgentActivityCluster
          messages={activityMessages("", {
            id: "t2",
            role: "tool",
            kind: "trace",
            content: "edit_file()",
            traces: ["edit_file()"],
            fileEdits: [{
              call_id: "call-edit",
              tool: "edit_file",
              path: "src/app.tsx",
              absolute_path: "/Users/renxubin/project/src/app.tsx",
              phase: "end",
              added: 12,
              deleted: 3,
              approximate: false,
              status: "done",
            }],
            createdAt: 3,
          })}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      const fileRef = screen.getByTestId("activity-file-reference");
      expect(fileRef).toHaveTextContent("src/app.tsx");
      expect(fileRef).not.toHaveAttribute("title");
      expect(fileRef).toHaveAttribute("data-hover-hint-trigger", "");
      expect(screen.queryByTestId("file-edit-diff")).not.toBeInTheDocument();
      for (const diffPair of screen.getAllByTestId("activity-diff-pair")) {
        expect(diffPair).toHaveClass("items-baseline");
        expect(diffPair).toHaveClass("leading-[inherit]");
      }
      expect(screen.getByText("+12")).toBeInTheDocument();
      expect(screen.getByText("-3")).toBeInTheDocument();
    } finally {
      restoreMotion();
      resetSubScenario();
    }

    {
      const before: UIMessage = {
        id: "model-before-edit",
        role: "assistant",
        content: "Before the edit",
        activityKind: "model",
        createdAt: 1,
      };
      const after: UIMessage = {
        id: "model-after-edit",
        role: "assistant",
        content: "After the edit",
        activityKind: "model",
        createdAt: 3,
      };
      const fileEdit = (status: "editing" | "done"): UIMessage => ({
        id: "file-edit-in-place",
        role: "tool",
        kind: "trace",
        content: "edit_file()",
        traces: ["edit_file()"],
        fileEdits: [{
          call_id: "call-edit-in-place",
          tool: "edit_file",
          path: "src/app.tsx",
          phase: status === "editing" ? "start" : "end",
          added: status === "editing" ? 0 : 2,
          deleted: 0,
          approximate: false,
          status,
        }],
        createdAt: 2,
      });
      const assertBetween = (middle: HTMLElement) => {
        const beforeElement = screen.getByText("Before the edit");
        const afterElement = screen.getByText("After the edit");
        expect(beforeElement.compareDocumentPosition(middle) & Node.DOCUMENT_POSITION_FOLLOWING)
          .toBeTruthy();
        expect(middle.compareDocumentPosition(afterElement) & Node.DOCUMENT_POSITION_FOLLOWING)
          .toBeTruthy();
      };

      const { rerender } = render(
        <AgentActivityCluster
          messages={[before, fileEdit("editing"), after]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      openLiveActivity(/^Editing/);
      assertBetween(screen.getByTestId("activity-file-reference"));
      expect(within(screen.getByTestId("agent-activity-content")).getByText("Editing")).toBeInTheDocument();

      rerender(
        <AgentActivityCluster
          messages={[before, fileEdit("done"), after]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      assertBetween(screen.getByTestId("activity-file-reference"));
      expect(screen.getByText("+2")).toBeInTheDocument();
    }

    resetSubScenario();

    {
      localStorage.setItem(
        LOCAL_PREFS_STORAGE_KEY,
        JSON.stringify({ fileEditDisplayMode: "diff" }),
      );
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-file-only",
            role: "tool",
            kind: "trace",
            content: "apply_patch()",
            traces: ["apply_patch()"],
            fileEdits: [{
              call_id: "call-patch",
              tool: "apply_patch",
              path: "src/app.tsx",
              absolute_path: "/Users/renxubin/project/src/app.tsx",
              phase: "end",
              added: 12,
              deleted: 3,
              approximate: false,
              status: "done",
            }],
            createdAt: 3,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );

      expect(screen.queryByRole("button", { name: /^Worked/ })).not.toBeInTheDocument();
      expect(screen.queryByTestId("agent-activity-content")).not.toBeInTheDocument();
      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent("src/app.tsx");
      expect(screen.getByText("+12")).toBeInTheDocument();
      expect(screen.getByText("-3")).toBeInTheDocument();
    }

    resetSubScenario();

    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-file-many",
            role: "tool",
            kind: "trace",
            content: "apply_patch()",
            traces: ["apply_patch()"],
            fileEdits: [
              {
                call_id: "call-patch",
                tool: "apply_patch",
                path: "USER.md",
                phase: "end",
                added: 0,
                deleted: 3,
                approximate: false,
                status: "done",
              },
              {
                call_id: "call-patch",
                tool: "apply_patch",
                path: "MEMORY.md",
                phase: "end",
                added: 0,
                deleted: 4,
                approximate: false,
                status: "done",
              },
            ],
            createdAt: 3,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      const fileRefs = screen.getAllByTestId("activity-file-reference");
      expect(fileRefs).toHaveLength(2);
      expect(fileRefs[0]).toHaveTextContent("USER.md");
      expect(fileRefs[1]).toHaveTextContent("MEMORY.md");
    }

    resetSubScenario();

    {
      render(
        <AgentActivityCluster
          messages={activityMessages("", {
            id: "t2",
            role: "tool",
            kind: "trace",
            content: "edit_file()",
            traces: ["edit_file()"],
            fileEdits: [{
              call_id: "call-edit",
              tool: "edit_file",
              path: "src/app.tsx",
              phase: "end",
              added: 0,
              deleted: 0,
              approximate: false,
              status: "done",
            }],
            createdAt: 3,
          })}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent("src/app.tsx");
      expect(screen.queryByText("+0")).not.toBeInTheDocument();
      expect(screen.queryByText("-0")).not.toBeInTheDocument();
    }
  });

  it("labels created and deleted files accurately with or without diffs", () => {
    for (const hasDiff of [false, true]) {
      localStorage.setItem(
        LOCAL_PREFS_STORAGE_KEY,
        JSON.stringify({ fileEditDisplayMode: "diff" }),
      );
      try {
        render(
          <AgentActivityCluster
            messages={[{
              id: "create", role: "tool", kind: "trace", content: "edit_file()", createdAt: 1,
              traces: ["edit_file()"],
              fileEdits: [{
                call_id: "call-create", tool: "edit_file", path: "tmp.txt", phase: "end",
                added: hasDiff ? 1 : 0, deleted: 0, status: "done", operation: "create",
                ...(hasDiff ? { diff: unifiedFileDiff([
                  "--- tmp.txt", "+++ tmp.txt", "@@ -0,0 +1 @@", "+hello",
                ]) } : {}),
              }],
            }]}
            isTurnStreaming={false}
            hasBodyBelow={false}
          />,
        );
        expect(screen.getByRole("img", { name: "Created" })).toHaveTextContent("A");
        if (hasDiff) expect(screen.getByTestId("activity-diff-pair")).toHaveTextContent(/^\+1$/);
        expect(screen.getByTestId("activity-file-reference")).toHaveTextContent("tmp.txt");
        expect(!!screen.queryByTestId("file-edit-diff")).toBe(hasDiff);
      } finally {
        resetSubScenario();
      }
    }

    render(
      <AgentActivityCluster
        messages={activityMessages("", {
          id: "t-delete",
          role: "tool",
          kind: "trace",
          content: "apply_patch()",
          traces: ["apply_patch()"],
          fileEdits: [{
            call_id: "call-delete",
            tool: "apply_patch",
            path: "angry-birds.html",
            phase: "end",
            added: 0,
            deleted: 590,
            approximate: false,
            status: "done",
            operation: "delete",
          }],
          createdAt: 3,
        })}
        isTurnStreaming={false}
        hasBodyBelow={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

    expect(screen.getByRole("img", { name: "Deleted" })).toHaveTextContent("D");
    expect(screen.getByTestId("activity-file-reference")).toHaveTextContent("angry-birds.html");
    expect(screen.getByTestId("activity-diff-pair")).toHaveTextContent(/^-590$/);
  });

  it("pins diff and collapsed_diff file commits below when collapsed, shows them inline when expanded, and responds to preference changes", () => {
    for (const fileEditDisplayMode of ["diff", "collapsed_diff"] as const) {
      localStorage.setItem(
        LOCAL_PREFS_STORAGE_KEY,
        JSON.stringify({ fileEditDisplayMode }),
      );
      const messages: UIMessage[] = [
        { id: "before", role: "assistant", content: "", reasoning: "Before edit", createdAt: 1 },
        {
          id: "edit", role: "tool", kind: "trace", content: "edit_file()", createdAt: 2,
          traces: ["edit_file()"],
          fileEdits: [{
            call_id: "edit-call", tool: "edit_file", path: "src/app.tsx", phase: "end",
            added: 1, deleted: 1, approximate: false, status: "done",
            diff: unifiedFileDiff([
              "--- a/src/app.tsx", "+++ b/src/app.tsx", "@@ -1 +1 @@", "-old", "+new",
            ]),
          }],
        },
        {
          id: "after", role: "assistant", content: "After edit",
          activityKind: "model", createdAt: 3,
        },
      ];
      const { rerender, unmount } = render(
        <AgentActivityCluster messages={messages} isTurnStreaming hasBodyBelow={false} />,
      );
      try {
        const visibleDiffs = () => screen.getAllByTestId("file-edit-diff").filter(
          (node) => !node.closest('[aria-hidden="true"], [inert]'),
        );
        const visibleFileRefs = () => screen.getAllByTestId("activity-file-reference").filter(
          (node) => !node.closest('[aria-hidden="true"], [inert]'),
        );
        const visibleDiffToggles = () => screen.getAllByTestId("file-edit-diff-toggle")
          .map((icon) => icon.closest<HTMLElement>('button, [role="button"]'))
          .filter((row): row is HTMLElement => row !== null && !row.closest('[aria-hidden="true"], [inert]'));
        if (fileEditDisplayMode === "collapsed_diff") {
          expect(screen.queryByTestId("file-edit-diff")).not.toBeInTheDocument();
          fireEvent.click(visibleDiffToggles()[0]);
        }
        const assertPinnedDiff = () => {
          const diffs = visibleDiffs();
          expect(diffs).toHaveLength(1);
          expect(diffs[0]).toBeVisible();
          expect(diffs[0].closest('[data-testid="agent-activity-content"]')).toBeNull();
          expect(visibleFileRefs()).toHaveLength(1);
          expect(screen.getByRole("img", { name: "Edited" })).toHaveTextContent("M");
        };
        assertPinnedDiff();

        fireEvent.click(getActivityDisclosure());
        if (fileEditDisplayMode === "collapsed_diff") {
          fireEvent.click(visibleDiffToggles()[0]);
        }
        const inlineDiff = screen.getByTestId("file-edit-diff");
        expect(inlineDiff.closest('[data-testid="agent-activity-content"]')).not.toBeNull();
        expect(screen.getAllByTestId("activity-file-reference")).toHaveLength(1);
        expect(screen.getByRole("img", { name: "Edited" })).toHaveTextContent("M");
        expect(screen.getByText("Before edit")).toBeVisible();
        expect(screen.getByText("After edit")).toBeVisible();
        expect(screen.getByText("Before edit").compareDocumentPosition(inlineDiff)
          & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(inlineDiff.compareDocumentPosition(screen.getByText("After edit"))
          & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

        fireEvent.click(getActivityDisclosure());
        if (fileEditDisplayMode === "collapsed_diff") {
          fireEvent.click(visibleDiffToggles()[0]);
        }
        assertPinnedDiff();

        rerender(<AgentActivityCluster messages={messages} isTurnStreaming={false} hasBodyBelow />);
        assertPinnedDiff();

        rerender(
          <AgentActivityCluster
            messages={messages.slice(0, 2)}
            isTurnStreaming
            hasBodyBelow={false}
            retryStatus={{ state: "waiting", attempt: 1, max_attempts: 4, error_kind: "connection" }}
          />,
        );
        expect(screen.getByRole("button", { name: "Connection failed Retrying" })).toBeVisible();
        unmount();

        render(<AgentActivityCluster messages={messages} isTurnStreaming={false} hasBodyBelow />);
        if (fileEditDisplayMode === "collapsed_diff") {
          fireEvent.click(visibleDiffToggles()[0]);
        }
        assertPinnedDiff();
      } finally {
        resetSubScenario();
      }
    }

    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({ fileEditDisplayMode: "diff" }),
    );
    try {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-diff",
            role: "tool",
            kind: "trace",
            content: "edit_file()",
            traces: ["edit_file()"],
            fileEdits: [{
              call_id: "call-edit",
              tool: "edit_file",
              path: "src/app.tsx",
              phase: "end",
              added: 1,
              deleted: 1,
              approximate: false,
              status: "done",
              diff: unifiedFileDiff([
                "--- src/app.tsx",
                "+++ src/app.tsx",
                "@@ -10,2 +10,2 @@",
                " function App() {",
                "-  return <Old />;",
                "+  return <New />;",
              ]),
            }],
            createdAt: 3,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );

      expect(screen.getByTestId("file-edit-diff")).toBeInTheDocument();
      expect(screen.getByText("return <Old />;")).toBeInTheDocument();
      expect(screen.getByText("return <New />;")).toBeInTheDocument();
      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent("src/app.tsx");
      expect(screen.getAllByTestId("activity-diff-pair")).toHaveLength(1);

      act(() => {
        writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, fileEditDisplayMode: "summary" });
      });
      expect(screen.queryByTestId("file-edit-diff")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^Worked/ })).toBeInTheDocument();

      act(() => {
        writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, fileEditDisplayMode: "diff" });
      });
      expect(screen.getByTestId("file-edit-diff")).toBeInTheDocument();
    } finally {
      resetSubScenario();
    }
  });

  it("renders hunk gaps, lazy long diffs with animated close release, and truncated diff file preview", async () => {
    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({ fileEditDisplayMode: "diff" }),
    );
    try {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-multi-hunk-diff",
            role: "tool",
            kind: "trace",
            content: "edit_file()",
            traces: ["edit_file()"],
            fileEdits: [{
              call_id: "call-multi-hunk-edit",
              tool: "edit_file",
              path: "src/app.tsx",
              phase: "end",
              added: 2,
              deleted: 2,
              approximate: false,
              status: "done",
              diff: unifiedFileDiff([
                "--- src/app.tsx",
                "+++ src/app.tsx",
                "@@ -1,3 +1,3 @@",
                " function first() {",
                "-  return oldFirst;",
                "+  return newFirst;",
                " }",
                "@@ -25,3 +25,3 @@",
                " function second() {",
                "-  return oldSecond;",
                "+  return newSecond;",
                " }",
              ]),
            }],
            createdAt: 3,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );

      expect(screen.getByTestId("file-edit-diff-hunk-gap")).toHaveTextContent(
        "21 unchanged lines hidden",
      );
      expect(screen.queryByText("@@ -25,3 +25,3 @@")).not.toBeInTheDocument();
      expect(screen.getByText("return newSecond;")).toBeInTheDocument();
      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent("src/app.tsx");
    } finally {
      resetSubScenario();
    }

    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({ fileEditDisplayMode: "diff" }),
    );
    const lines = Array.from({ length: 165 }, (_, index) => `line-${index + 1}`);
    try {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-long-diff",
            role: "tool",
            kind: "trace",
            content: "edit_file()",
            traces: ["edit_file()"],
            fileEdits: [{
              call_id: "call-long-edit",
              tool: "edit_file",
              path: "src/long.ts",
              phase: "end",
              added: lines.length,
              deleted: 0,
              approximate: false,
              status: "done",
              diff: unifiedFileDiff([
                "--- src/long.ts",
                "+++ src/long.ts",
                `@@ -0,0 +1,${lines.length} @@`,
                ...lines.map((line) => `+${line}`),
              ]),
            }],
            createdAt: 3,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );

      const toggleRow = screen.getByTestId("file-edit-diff-toggle").closest('button, [role="button"]')!;
      expect(toggleRow).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByTestId("file-edit-diff")).not.toBeInTheDocument();
      expect(screen.queryByText("line-1")).not.toBeInTheDocument();

      fireEvent.click(toggleRow);

      expect(toggleRow).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("line-160")).toBeInTheDocument();
      expect(screen.queryByText("line-161")).not.toBeInTheDocument();
      expect(screen.getByTestId("file-edit-diff-expand-lines")).toHaveTextContent(
        "Show 5 more lines",
      );

      fireEvent.click(screen.getByTestId("file-edit-diff-expand-lines"));

      expect(screen.getByText("line-165")).toBeInTheDocument();
      expect(screen.getByTestId("file-edit-diff-collapse-lines")).toHaveTextContent(
        "Show fewer lines",
      );

      fireEvent.click(screen.getByTestId("file-edit-diff-collapse-lines"));

      expect(screen.queryByText("line-165")).not.toBeInTheDocument();
      expect(screen.getByTestId("file-edit-diff-expand-lines")).toHaveTextContent(
        "Show 5 more lines",
      );

      const content = document.getElementById(toggleRow.getAttribute("aria-controls")!)!;
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      Object.defineProperty(content, "getAnimations", { value: () => [{ finished }] });
      fireEvent.click(toggleRow);
      expect(toggleRow).toHaveAttribute("aria-expanded", "false");
      expect(content).toHaveAttribute("data-state", "closed");
      expect(content).toHaveAttribute("inert");
      expect(screen.getByTestId("file-edit-diff")).toBeInTheDocument();
      await act(async () => { finish(); });
      expect(screen.queryByTestId("file-edit-diff")).not.toBeInTheDocument();
      fireEvent.click(toggleRow);
      expect(screen.getByText("line-160")).toBeInTheDocument();
      expect(screen.queryByText("line-161")).not.toBeInTheDocument();
    } finally {
      resetSubScenario();
    }

    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({ fileEditDisplayMode: "diff" }),
    );
    const onOpenFilePreview = vi.fn();
    try {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-truncated-diff",
            role: "tool",
            kind: "trace",
            content: "edit_file()",
            traces: ["edit_file()"],
            fileEdits: [{
              call_id: "call-truncated-edit",
              tool: "edit_file",
              path: "src/app.tsx",
              absolute_path: "/repo/src/app.tsx",
              phase: "end",
              added: 1,
              deleted: 0,
              approximate: false,
              status: "done",
              diff: unifiedFileDiff([
                "--- src/app.tsx",
                "+++ src/app.tsx",
                "@@ -9,0 +10,1 @@",
                "+export const value = 1;",
              ], true),
            }],
            createdAt: 3,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
          onOpenFilePreview={onOpenFilePreview}
        />,
      );

      const toggleRow = screen.getByTestId("file-edit-diff-toggle").closest('button, [role="button"]')!;
      expect(toggleRow).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByTestId("file-edit-diff-truncated")).not.toBeInTheDocument();

      fireEvent.click(toggleRow);

      expect(screen.getByTestId("file-edit-diff-truncated")).toHaveTextContent("Diff truncated");
      fireEvent.click(screen.getByTestId("file-edit-diff-open-file"));

      expect(onOpenFilePreview).toHaveBeenCalledWith("/repo/src/app.tsx");
    } finally {
      resetSubScenario();
    }
  });

  it("handles pending, failed, and repeated file edits with net turn diffs", () => {
    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t1",
            role: "tool",
            kind: "trace",
            content: "",
            traces: [],
            fileEdits: [{
              call_id: "call-edit",
              tool: "edit_file",
              path: "",
              phase: "start",
              added: 98,
              deleted: 0,
              approximate: true,
              status: "editing",
              pending: true,
            }],
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );

      expect(screen.queryByText("+98")).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      render(
        <AgentActivityCluster
          messages={activityMessages("", {
            id: "t2",
            role: "tool",
            kind: "trace",
            content: "",
            traces: [],
            fileEdits: [{
              call_id: "call-edit",
              tool: "edit_file",
              path: "",
              phase: "start",
              added: 0,
              deleted: 0,
              approximate: true,
              status: "editing",
              pending: true,
            }],
            createdAt: 3,
          })}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent("Preparing file edit");
      openLiveActivity();
      expect(screen.getByTestId("agent-activity-content")).toHaveTextContent("Preparing file edit");
    }

    resetSubScenario();

    {
      render(
        <AgentActivityCluster
          messages={activityMessages("", {
            id: "t2",
            role: "tool",
            kind: "trace",
            content: "apply_patch()",
            traces: ["apply_patch()"],
            fileEdits: [{
              call_id: "call-patch",
              tool: "apply_patch",
              path: "angry-birds.html",
              phase: "error",
              added: 0,
              deleted: 0,
              approximate: false,
              status: "error",
              error: "Error applying patch: old_text not found in angry-birds.html",
            }],
            createdAt: 3,
          })}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      const badge = screen.getByText("Edit failed");
      const row = badge.closest("[data-trajectory-anchor]");
      expect(row).toBeInTheDocument();
      expect(row).not.toHaveAttribute("title");
      expect(screen.queryByText(/old_text not found/)).not.toBeInTheDocument();
      expect(screen.queryByText("Target text was not found in angry-birds.html.")).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      render(
        <AgentActivityCluster
          messages={activityMessages("", {
            id: "t2",
            role: "tool",
            kind: "trace",
            content: "write_file()",
            traces: ["write_file()"],
            fileEdits: [{
              call_id: "call-write",
              tool: "write_file",
              path: "/Users/renxubin/.nanobot/workspace/agent-research-video/composition.html",
              phase: "error",
              added: 0,
              deleted: 0,
              approximate: false,
              status: "error",
              error: "Error writing file: [Errno 13] Permission denied: '/Users/renxubin'",
            }],
            createdAt: 3,
          })}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      const badge = screen.getByText("Edit failed");
      const row = badge.closest("[data-trajectory-anchor]");
      expect(row).toBeInTheDocument();
      expect(row).not.toHaveAttribute("title");
      expect(screen.queryByText("No permission to change this location.")).not.toBeInTheDocument();
      expect(screen.queryByText(/\[Errno 13\]/)).not.toBeInTheDocument();
    }

    resetSubScenario();

    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({ fileEditDisplayMode: "diff" }),
    );
    try {
      render(
        <AgentActivityCluster
          messages={activityMessages("", {
            id: "t2",
            role: "tool",
            kind: "trace",
            content: "edit_file()",
            traces: ["edit_file()"],
            fileEdits: [
              {
                call_id: "call-edit-1",
                tool: "edit_file",
                path: "minecraft-fps/index.html",
                phase: "end",
                added: 2,
                deleted: 1,
                approximate: false,
                status: "done",
                diff: unifiedFileDiff([
                  "--- minecraft-fps/index.html",
                  "+++ minecraft-fps/index.html",
                  "@@ -1,1 +1,2 @@",
                  " <main>",
                  "+  <canvas />",
                ]),
              },
              {
                call_id: "call-edit-2",
                tool: "edit_file",
                path: "minecraft-fps/index.html",
                phase: "error",
                added: 0,
                deleted: 0,
                approximate: false,
                status: "error",
                error: "patch failed",
              },
              {
                call_id: "call-edit-3",
                tool: "edit_file",
                path: "minecraft-fps/index.html",
                phase: "end",
                added: 6,
                deleted: 6,
                approximate: false,
                status: "done",
                turn_diff: {
                  added: 2, deleted: 1, diff: unifiedFileDiff([
                    "--- minecraft-fps/index.html", "+++ minecraft-fps/index.html",
                    "@@ -1,1 +1,2 @@", "-const fps = 30;", "+const fps = 60;", "+start();",
                  ]),
                },
                diff: unifiedFileDiff([
                  "--- minecraft-fps/index.html",
                  "+++ minecraft-fps/index.html",
                  "@@ -8,2 +8,2 @@",
                  "-const fps = 30;",
                  "+const fps = 60;",
                  " start();",
                ]),
              },
            ],
            createdAt: 3,
          })}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent("minecraft-fps/index.html");
      expect(screen.getByTestId("file-edit-diff")).toHaveTextContent("const fps = 60;");
      expect(screen.getByTestId("activity-diff-pair")).toHaveTextContent("+2-1");
    } finally {
      resetSubScenario();
    }

    {
      render(
        <AgentActivityCluster
          messages={activityMessages("", {
            id: "t2",
            role: "tool",
            kind: "trace",
            content: "edit_file()",
            traces: ["edit_file()"],
            fileEdits: [
              {
                call_id: "call-edit-1",
                tool: "edit_file",
                path: "src/app.tsx",
                phase: "end",
                added: 1,
                deleted: 0,
                approximate: false,
                status: "done",
              },
              {
                call_id: "call-edit-2",
                tool: "edit_file",
                path: "src/app.tsx",
                phase: "error",
                added: 0,
                deleted: 0,
                approximate: false,
                status: "error",
                error: "patch failed",
              },
            ],
            createdAt: 3,
          })}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent("src/app.tsx");
      expect(screen.getByText("Edit failed")).toBeInTheDocument();
      expect(screen.getByTestId("activity-diff-pair")).toHaveTextContent(/^\+1$/);
    }
  });

  it("renders CLI app runs with brand logos, clean labels, chronological order, retries, and rejected failures", () => {
    {
      const args = { name: "blender", args: ["--background", "scene.blend"], json: true };
      const line = `run_cli_app(${JSON.stringify(args)})`;
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-cli",
            role: "tool",
            kind: "trace",
            content: line,
            traces: [line],
            toolEvents: [{
              phase: "start",
              call_id: "call-blender-live",
              name: "run_cli_app",
              arguments: args,
            }],
            createdAt: 1,
          }]}
          isTurnStreaming
          hasBodyBelow={false}
          cliApps={[BLENDER_CLI_APP]}
        />,
      );

      expect(screen.getByRole("button", { name: /^Running Blender/ })).toBeInTheDocument();
      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent(
        "Running Blender --json --background scene.blend",
      );
      expect(screen.getByTestId("activity-cli-logo-blender")).toBeInTheDocument();
      expect(screen.queryByText(/run_cli_app/)).not.toBeInTheDocument();

      openLiveActivity(/^Running Blender/);
      const content = screen.getByTestId("agent-activity-content");
      expect(within(content).getByTestId("activity-cli-logo-blender")).toBeInTheDocument();
      expect(content).toHaveTextContent("Running Blender --json --background scene.blend");
    }

    resetSubScenario();

    {
      const call = { name: "run_cli_app", arguments: { name: "github", args: ["status"] } };
      const read = { name: "read_file", arguments: { path: "README.md" } };
      const message: UIMessage = {
        id: "retry", role: "tool", kind: "trace", createdAt: 1, content: "",
        traces: ['run_cli_app({"name":"github","args":["status"]})', 'read_file({"path":"README.md"})'],
        toolEvents: [
          { ...call, call_id: "first", phase: "error" },
          { ...read, call_id: "read", phase: "end" },
          { ...call, call_id: "retry", phase: "start" },
          { ...call, call_id: "retry", phase: "end" },
        ],
      };
      render(<AgentActivityCluster messages={[message]} isTurnStreaming hasBodyBelow={false} />);

      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent("GitHub status");
      openLiveActivity(/^Running GitHub/i);
      const rows = within(screen.getByTestId("agent-activity-content")).getAllByTestId("activity-line");
      expect(rows.map((row) => row.textContent)).toEqual([
        "GitHub failed status",
        "ReadREADME.md",
        "GitHub status",
      ]);
    }

    resetSubScenario();

    {
      const cliArgs = { name: "blender", args: ["project", "new"], json: true };
      const cliLine = `run_cli_app(${JSON.stringify(cliArgs)})`;
      render(
        <AgentActivityCluster
          messages={[
            {
              id: "t-search",
              role: "tool",
              kind: "trace",
              content: 'web_search({"query":"nanobot architecture"})',
              traces: ['web_search({"query":"nanobot architecture"})'],
              createdAt: 1,
            },
            {
              id: "t-cli",
              role: "tool",
              kind: "trace",
              content: cliLine,
              traces: [cliLine],
              toolEvents: [{
                phase: "end",
                call_id: "call-blender",
                name: "run_cli_app",
                arguments: cliArgs,
              }],
              createdAt: 2,
            },
            {
              id: "t-fetch",
              role: "tool",
              kind: "trace",
              content: 'web_fetch({"url":"https://example.com/diagram"})',
              traces: ['web_fetch({"url":"https://example.com/diagram"})'],
              createdAt: 3,
            },
          ]}
          isTurnStreaming
          hasBodyBelow={false}
          cliApps={[BLENDER_CLI_APP]}
        />,
      );

      openLiveActivity(/^Reading page/);
      const rows = within(screen.getByTestId("agent-activity-content")).getAllByTestId("activity-line");
      expect(rows).toHaveLength(3);
      expect(rows[0]).toHaveTextContent("Searched web nanobot architecture");
      expect(rows[1]).toHaveTextContent("Blender --json project new");
      expect(rows[2]).toHaveTextContent("Readingexample.com/diagram");
      expect(rows[0].compareDocumentPosition(rows[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(rows[1].compareDocumentPosition(rows[2]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    resetSubScenario();

    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-cli-fail",
            role: "tool",
            kind: "trace",
            content: 'run_cli_app({"name":"github","args":["repo","view"],"json":"true"})',
            traces: ['run_cli_app({"name":"github","args":["repo","view"],"json":"true"})'],
            toolEvents: [
              {
                phase: "error",
                call_id: "call-github",
                name: "run_cli_app",
                arguments: { name: "github", args: ["repo", "view"], json: "true" },
                error: "Error: CLI app 'github' not found",
              },
            ],
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Worked, Review needed: 1" }));

      const row = within(screen.getByTestId("agent-activity-content")).getByTestId("activity-line");
      expect(row).toHaveTextContent("GitHub failed --json repo view");
      expect(row).not.toHaveAttribute("title");
      expect(screen.queryByText("Error: CLI app 'github' not found")).not.toBeInTheDocument();
    }
  });

  it("renders branded MCP tool rows, honors brandLogos preference, and refreshes connecting metadata", async () => {
    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-mcp",
            role: "tool",
            kind: "trace",
            content: "mcp_browserbase_browser_navigate()",
            traces: ['mcp_browserbase_browser_navigate({"url":"https://example.com"})'],
            toolEvents: [
              {
                phase: "start",
                call_id: "call-browserbase",
                name: "mcp_browserbase_browser_navigate",
                arguments: { url: "https://example.com" },
              },
            ],
            createdAt: 1,
          }]}
          isTurnStreaming
          hasBodyBelow={false}
          mcpPresets={[BROWSERBASE_MCP]}
        />,
      );

      expect(screen.getByRole("button", { name: /^Calling Browserbase/ })).toBeInTheDocument();
      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent("Opening example.com Browserbase");
      expect(screen.queryByText(/browser_navigate/)).not.toBeInTheDocument();
      const mark = screen.getByTestId("activity-mcp-logo-browserbase");
      expect(mark.querySelector("img")).toHaveAttribute("src", BROWSERBASE_MCP.icons![0].src);
      act(() => writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, brandLogos: false }));
      expect(mark.querySelector("svg")).toBeInTheDocument();
      expect(mark.querySelector("img")).toBeNull();
      act(() => writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, brandLogos: true }));
      openLiveActivity(/^Calling Browserbase/);
      const content = screen.getByTestId("agent-activity-content");
      expect(content).toHaveTextContent("Opening example.com Browserbase");
      expect(within(content).getByTestId("activity-mcp-logo-browserbase").querySelector("img")).toHaveAttribute(
        "src",
        BROWSERBASE_MCP.icons![0].src,
      );
      expect(screen.queryByText(/mcp_browserbase_browser_navigate/)).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      const catalog = getToolsCatalog({}, "token");
      const preset = { ...BROWSERBASE_MCP, name: "team_docs", icons: [], runtime_status: "connecting" };
      catalog.setMcpPresets({ installed_count: 1, presets: [preset] });
      const connected = { ...preset, runtime_status: "connected", icons: [{ src: "https://docs.example/mark.png" }] };
      const fetch = vi.spyOn(window, "fetch").mockResolvedValue(Response.json({ installed_count: 1, presets: [connected] }));
      try {
        const message: UIMessage = { id: "lookup", role: "tool", kind: "trace", content: "mcp_team_docs_find_page({})", createdAt: 1 };
        const cluster = <AgentActivityCluster messages={[message]} isTurnStreaming hasBodyBelow={false} />;
        render(<McpCatalogContext.Provider value={catalog}>{cluster}{cluster}</McpCatalogContext.Provider>);
        const marks = () => screen.getAllByTestId("activity-mcp-logo-team_docs");
        await waitFor(() => expect(marks().every(mark => mark.querySelector("img")?.src === connected.icons[0].src)).toBe(true));
        expect(fetch).toHaveBeenCalledTimes(1);
        act(() => catalog.setMcpPresets({ installed_count: 1, presets: [{ ...connected, icons: [] }] }));
        expect(marks().every(mark => mark.querySelector('[data-product-icon="mcp"]'))).toBe(true);
        await catalog.requestMcpPresets(false);
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally {
        fetch.mockRestore();
      }
    }
  });

  it("renders clean web search links without duplicate trailing host, hosted X search, credential redaction, and persisted search errors", () => {
    {
      const line = 'web_search({"query":"agent frameworks"})';
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-web-search-results",
            role: "tool",
            kind: "trace",
            content: line,
            traces: [line],
            toolEvents: [{
              phase: "end",
              call_id: "call-web-search",
              name: "web_search",
              arguments: { query: "agent frameworks" },
              result: [
                "Results for: agent frameworks",
                "",
                "1. OpenAI Agents SDK",
                "   https://openai.com/index/new-tools-for-building-agents/?utm_source=test",
                "   Build and deploy agentic applications.",
                "2. Building effective agents",
                "   https://www.anthropic.com/engineering/building-effective-agents",
                "   Practical patterns for reliable agents.",
                "3. Internal dashboard",
                "   http://localhost:3000/search",
              ].join("\n"),
            }],
            createdAt: 1,
          }]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      openLiveActivity(/^Searching web/);
      const content = screen.getByTestId("agent-activity-content");
      expect(within(content).getAllByTestId("activity-line")).toHaveLength(1);
      expect(within(content).getByTestId("activity-line")).toHaveTextContent("Searched web agent frameworks");

      const openAiLink = screen.getByRole("link", { name: "OpenAI Agents SDK" });
      const anthropicLink = screen.getByRole("link", { name: "Building effective agents" });
      expect(openAiLink).toHaveAttribute(
        "href",
        "https://openai.com/index/new-tools-for-building-agents/",
      );
      expect(anthropicLink).toHaveAttribute(
        "href",
        "https://www.anthropic.com/engineering/building-effective-agents",
      );
      expect(screen.queryByText("openai.com/index/new-tools-for-building-agents")).not.toBeInTheDocument();
      expect(screen.queryByText("anthropic.com/engineering/building-effective-agents")).not.toBeInTheDocument();
      expect(screen.queryByText("Internal dashboard")).not.toBeInTheDocument();
      expect(screen.queryByText("Build and deploy agentic applications.")).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      const line = 'x_search({"query":"nanobot oauth"})';
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-x-search",
            role: "tool",
            kind: "trace",
            content: line,
            traces: [line],
            toolEvents: [{
              phase: "end",
              call_id: "x-search-1",
              name: "x_search",
              arguments: { query: "nanobot oauth" },
              result: { name: "x_semantic_search" },
            }],
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      const rows = within(screen.getByTestId("agent-activity-content")).getAllByTestId("activity-line");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveTextContent("Searched X nanobot oauth");
    }

    resetSubScenario();

    {
      const query = "release notes access_token=signed-secret";
      const line = `web_search(${JSON.stringify({ query })})`;
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-web-search-secret",
            role: "tool",
            kind: "trace",
            content: line,
            traces: [line],
            toolEvents: [{
              phase: "end",
              call_id: "call-web-search-secret",
              name: "web_search",
              arguments: { query },
              result: [
                "1. Release sk-proj-secret1234",
                "   https://example.com/release?api_key=url-secret#details",
              ].join("\n"),
            }],
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      const content = screen.getByTestId("agent-activity-content");
      expect(screen.queryByText(/signed-secret|secret1234|url-secret/)).not.toBeInTheDocument();
      expect(within(content).getByTestId("activity-line")).toHaveTextContent(
        "Searched web release notes access_token=<redacted>",
      );
      const link = screen.getByRole("link", { name: "Release <redacted>" });
      expect(link).toHaveAttribute("href", "https://example.com/release");
    }

    resetSubScenario();

    {
      const line = 'web_search({"query":"site:linkedin.com/company Evomap startup"})';
      render(
        <AgentActivityCluster
          messages={[
            {
              id: "search-start",
              role: "tool",
              kind: "trace",
              content: "web_search()",
              traces: ["web_search()"],
              toolEvents: [{
                phase: "start",
                call_id: "hosted-search-1",
                name: "web_search",
                arguments: {},
              }],
              createdAt: 1,
            },
            {
              id: "search-end",
              role: "tool",
              kind: "trace",
              content: line,
              traces: [line],
              toolEvents: [{
                phase: "error",
                call_id: "hosted-search-1",
                name: "web_search",
                arguments: { query: "site:linkedin.com/company Evomap startup" },
                error: "Search provider rate limited the request",
              }],
              createdAt: 2,
            },
          ]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent("Search LinkedIn failed Evomap startup");
      openLiveActivity(/^Searching web/);
      const rows = within(screen.getByTestId("agent-activity-content")).getAllByTestId("activity-line");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveTextContent("Search LinkedIn failed Evomap startup");
      expect(screen.queryByText(/site:linkedin/i)).not.toBeInTheDocument();
    }
  });

  it("renders web fetch traces, plain-text progress, completed links, private target redaction, and excludes embeds", () => {
    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-web-fetch",
            role: "tool",
            kind: "trace",
            content: 'web_fetch({"url":"https://auth0.com/blog/jwt-security-best-practices"})',
            traces: ['web_fetch({"url":"https://auth0.com/blog/jwt-security-best-practices"})'],
            createdAt: 1,
          }]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      const favicon = screen.getByTestId("activity-web-favicon-auth0.com");
      expect(favicon).toHaveAttribute("src", expect.stringContaining("auth0.com"));
      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent(
        "Readingauth0.com/blog/jwt-security-best-practices",
      );
      openLiveActivity(/^Reading page/);
      const link = screen.getByRole("link", { name: "auth0.com/blog/jwt-security-best-practices" });
      expect(link).toHaveAttribute("href", "https://auth0.com/blog/jwt-security-best-practices");
      expect(link.closest('[data-testid="activity-line"]')).toHaveTextContent("Reading");
    }

    resetSubScenario();

    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-web-fetch-text",
            role: "tool",
            kind: "trace",
            content: "Fetching https://auth0.com/blog/jwt-security-best-practices",
            traces: ["Fetching https://auth0.com/blog/jwt-security-best-practices"],
            createdAt: 1,
          }]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      expect(screen.getByTestId("activity-web-favicon-auth0.com")).toBeInTheDocument();
      openLiveActivity(/^Reading page/);
      const link = screen.getByRole("link", { name: "auth0.com/blog/jwt-security-best-practices" });
      expect(link.closest('[data-testid="activity-line"]')).toHaveTextContent("Reading");
    }

    resetSubScenario();

    {
      const line = 'web_fetch({"url":"https://example.com/docs"})';
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-web-fetch-title",
            role: "tool",
            kind: "trace",
            content: line,
            traces: [line],
            toolEvents: [{
              phase: "end",
              call_id: "fetch-title",
              name: "web_fetch",
              arguments: { url: "https://example.com/docs" },
              result: "# Example documentation\n\nPage body",
            }],
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      const content = screen.getByTestId("agent-activity-content");
      const rows = within(content).getAllByTestId("activity-line");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveTextContent("Read");
      const link = within(rows[0]).getByRole("link", { name: "Example documentation" });
      expect(link).toHaveAttribute("href", "https://example.com/docs");
    }

    resetSubScenario();

    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-web-fetch-local",
            role: "tool",
            kind: "trace",
            content: 'web_fetch({"url":"http://localhost:3000/dashboard"})',
            traces: ['web_fetch({"url":"http://localhost:3000/dashboard"})'],
            createdAt: 1,
          }]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      expect(screen.queryByTestId("activity-web-favicon-localhost")).not.toBeInTheDocument();
      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent("Reading Private address");
      expect(screen.queryByText("http://localhost:3000/dashboard")).not.toBeInTheDocument();
      openLiveActivity(/^Reading page/);
      expect(within(screen.getByTestId("agent-activity-content")).getByTestId("activity-line")).toHaveTextContent(
        "Reading Private address",
      );
      expect(screen.queryByText("http://localhost:3000/dashboard")).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-evidence",
            role: "tool",
            kind: "trace",
            content: 'web_fetch({"url":"https://example.com"})',
            traces: ['web_fetch({"url":"https://example.com"})'],
            toolEvents: [{
              phase: "end",
              call_id: "call-fetch",
              name: "web_fetch",
              arguments: { url: "https://example.com" },
              embeds: [{
                url: "/api/media/signed/screenshot.png",
                name: "Homepage screenshot",
                type: "image/png",
              }],
            }],
            createdAt: 1,
          }]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent("Readexample.com");
      expect(screen.queryByRole("img", { name: "Homepage screenshot" })).not.toBeInTheDocument();
      openLiveActivity(/^Reading page/);
      expect(within(screen.getByTestId("agent-activity-content")).getByTestId("activity-line")).toHaveTextContent(
        "Readexample.com",
      );
      expect(screen.queryByRole("img", { name: "Homepage screenshot" })).not.toBeInTheDocument();
    }
  });

  it("presents generic tools, grouped internal searches, frameless shell mini-terminals, time checks, and redacts failures and secrets", () => {
    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-generic-tools",
            role: "tool",
            kind: "trace",
            content: 'grep({"pattern":"dream_cursor"})',
            traces: [
              'find_files({"query":"thread","glob":"*.tsx"})',
              'list_dir({"path":"memory"})',
              'grep({"pattern":"dream_cursor"})',
            ],
            createdAt: 1,
          }]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      openLiveActivity(/^Searching/);
      const rows = within(screen.getByTestId("agent-activity-content")).getAllByTestId("activity-line");
      expect(rows.map((row) => row.textContent)).toEqual([
        "Found *.tsx",
        "Listed memory",
        "Searching “dream_cursor”",
      ]);
    }

    resetSubScenario();

    {
      const pattern = "Jul (1[0-7]), 2026|July (1[0-7]), 2026|2026-07-(1[0-7])";
      const secondPattern = "Anthropic|OpenAI|DeepMind";
      const firstPath = "/Users/test/.nanobot/workspace/.nanobot/tool-results/websocket_session/call_first-result.txt";
      const secondPath = "/Users/test/.nanobot/workspace/.nanobot/tool-results/websocket_session/call_second-result.txt";
      const traces = [
        `grep(${JSON.stringify({ pattern, path: firstPath })})`,
        `grep(${JSON.stringify({ pattern: secondPattern, path: secondPath })})`,
      ];

      render(
        <AgentActivityCluster
          messages={[{
            id: "t-grouped-grep",
            role: "tool",
            kind: "trace",
            content: traces.join("\n"),
            traces,
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      const row = within(screen.getByTestId("agent-activity-content")).getByTestId("activity-line");
      expect(row).toHaveTextContent("Reviewed 2 files");
      expect(screen.queryByText(firstPath)).not.toBeInTheDocument();
      expect(screen.queryByText(secondPath)).not.toBeInTheDocument();
      expect(screen.queryByText(pattern)).not.toBeInTheDocument();
      expect(screen.queryByText(secondPattern)).not.toBeInTheDocument();
      expect(screen.queryByText("call_first-result.txt")).not.toBeInTheDocument();
      expect(screen.queryByText("call_second-result.txt")).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      const args = { pattern: "needle", path: "workspace/file.txt" };
      const line = `grep(${JSON.stringify(args)})`;
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-grep-error",
            role: "tool",
            kind: "trace",
            content: line,
            traces: [line],
            toolEvents: [{
              phase: "error",
              call_id: "call-grep-error",
              name: "grep",
              arguments: args,
              error: JSON.stringify({
                message: "Permission denied",
                headers: { Authorization: "Bearer sk-live-secret" },
                token: "super-secret",
              }),
            }],
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      const row = within(screen.getByTestId("agent-activity-content")).getByTestId("activity-line");
      expect(row).toHaveTextContent("Search failed “needle”");
      expect(row).not.toHaveAttribute("title");
      expect(screen.queryByText(/Permission denied/)).not.toBeInTheDocument();
      expect(screen.queryByText(/super-secret/)).not.toBeInTheDocument();
      expect(screen.queryByText(/sk-live-secret/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Authorization/)).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      const line = 'download_asset({"url":"https://user:password@example.com/file?access_token=signed-secret&format=png"})';
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-generic-url-secret",
            role: "tool",
            kind: "trace",
            content: line,
            traces: [line],
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      expect(screen.queryByText(/password|signed-secret/)).not.toBeInTheDocument();
      expect(within(screen.getByTestId("agent-activity-content")).getByTestId("activity-line")).toHaveTextContent(
        "Download asset",
      );
      expect(screen.queryByText(/example\.com/)).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      const command = [
        "cat << 'EOF' | bash",
        "SECRET_TOKEN=sk-test",
        "for id in m1 m2 m3; do",
        "  echo done $id",
        "done",
        "EOF",
      ].join("\n");
      const line = `exec(${JSON.stringify({ command })})`;
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-shell",
            role: "tool",
            kind: "trace",
            content: line,
            traces: [line],
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Worked" }));

      const cmdRow = within(screen.getByTestId("agent-activity-content")).getByTestId("activity-line");
      expect(cmdRow).toHaveAttribute("data-trajectory-command", "");
      expect(cmdRow).toHaveTextContent("$cat << 'EOF' | bash6 lines");
      expect(screen.queryByText(/SECRET_TOKEN/)).not.toBeInTheDocument();
      expect(screen.queryByText(/sk-test/)).not.toBeInTheDocument();
      expect(screen.queryByText(/for id in/)).not.toBeInTheDocument();
      expect(screen.queryByText(/^Done$/)).not.toBeInTheDocument();
      expect(screen.queryByTestId("trajectory-terminal-drawer")).not.toBeInTheDocument();

      fireEvent.click(cmdRow);
      const drawer = screen.getByTestId("trajectory-terminal-drawer");
      expect(drawer).toHaveTextContent("SECRET_TOKEN=••••");
      expect(drawer).not.toHaveTextContent("sk-test");
    }

    resetSubScenario();

    {
      const line = `exec(${JSON.stringify({ command: "date '+%Y-%m-%d %H:%M:%S %Z'" })})`;
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-date",
            role: "tool",
            kind: "trace",
            content: line,
            traces: [line],
            createdAt: 1,
          }]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent("Checking time");
      expect(screen.queryByText(/%Y-%m-%d/)).not.toBeInTheDocument();
      openLiveActivity();
      expect(within(screen.getByTestId("agent-activity-content")).getByTestId("activity-line")).toHaveTextContent(
        "Checking time",
      );
      expect(screen.queryByText(/%Y-%m-%d/)).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      const cliArgs = { name: "blender", args: ["--token", "xoxb-1234567890-secret", "render"], json: true };
      const mcpArgs = { element: "Password", text: "mcp-private-value" };
      const cliLine = `run_cli_app(${JSON.stringify(cliArgs)})`;
      const mcpLine = `mcp_browserbase_browser_fill(${JSON.stringify(mcpArgs)})`;
      const genericLine = 'third_party_sync({"token":"sk-proj-1234567890-secret","payload":"private-payload"})';
      const { container } = render(
        <AgentActivityCluster
          messages={[
            {
              id: "private-cli",
              role: "tool",
              kind: "trace",
              content: cliLine,
              traces: [cliLine],
              toolEvents: [{
                phase: "end",
                call_id: "call-private-cli",
                name: "run_cli_app",
                arguments: cliArgs,
              }],
              createdAt: 1,
            },
            {
              id: "private-mcp",
              role: "tool",
              kind: "trace",
              content: mcpLine,
              traces: [mcpLine],
              toolEvents: [{
                phase: "end",
                call_id: "call-private-mcp",
                name: "mcp_browserbase_browser_fill",
                arguments: mcpArgs,
              }],
              createdAt: 2,
            },
            {
              id: "private-generic",
              role: "tool",
              kind: "trace",
              content: genericLine,
              traces: [genericLine],
              createdAt: 3,
            },
          ]}
          isTurnStreaming
          hasBodyBelow={false}
          cliApps={[BLENDER_CLI_APP]}
          mcpPresets={[BROWSERBASE_MCP]}
        />,
      );

      expect(container.innerHTML).not.toContain("xoxb-1234567890-secret");
      expect(container.innerHTML).not.toContain("mcp-private-value");
      expect(container.innerHTML).not.toContain("sk-proj-1234567890-secret");
      expect(container.innerHTML).not.toContain("private-payload");
      expect(container.textContent).not.toMatch(/run_cli_app\(|browser_fill\(|third_party_sync\(/);
      openLiveActivity();
      expect(container.innerHTML).not.toMatch(/xoxb-1234567890-secret|mcp-private-value|sk-proj-1234567890-secret|private-payload/);
      expect(container.textContent).not.toMatch(/run_cli_app\(|browser_fill\(|third_party_sync\(/);
      expect(container.textContent).toMatch(/<redacted>|••••/);
    }
  });

  it("keeps image generation and screenshot statuses to one activity line without secondary evidence rows", () => {
    {
      const message: UIMessage = {
        id: "image-run",
        role: "tool",
        kind: "trace",
        content: 'generate_image({"prompt":"an orange nanobot on a desk","aspect_ratio":"4:3"})',
        traces: ['generate_image({"prompt":"an orange nanobot on a desk","aspect_ratio":"4:3"})'],
        toolEvents: [{
          phase: "start",
          call_id: "image-call",
          name: "generate_image",
          arguments: { prompt: "an orange nanobot on a desk", aspect_ratio: "4:3" },
        }],
        createdAt: 1,
      };
      const { rerender } = render(
        <AgentActivityCluster messages={[message]} isTurnStreaming hasBodyBelow={false} />,
      );

      expect(screen.getByRole("button", { name: /^Generating image/ })).toBeInTheDocument();
      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent("Generating image");

      rerender(
        <AgentActivityCluster
          messages={[{
            ...message,
            toolEvents: [{
              ...message.toolEvents![0],
              phase: "end",
              files: [{
                url: "/api/media/signed/generated.png",
                name: "generated.png",
                type: "image/png",
              }],
            }],
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      const rows = within(screen.getByTestId("agent-activity-content")).getAllByTestId("activity-line");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveTextContent("Generated image");
      expect(screen.queryByRole("img", { name: "generated.png" })).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "image-error",
            role: "tool",
            kind: "trace",
            content: 'generate_image({"prompt":"a launch poster"})',
            traces: ['generate_image({"prompt":"a launch poster"})'],
            toolEvents: [{
              phase: "error",
              call_id: "image-error-call",
              name: "generate_image",
              arguments: { prompt: "a launch poster" },
              error: "Image provider quota exceeded",
            }],
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

      const row = within(screen.getByTestId("agent-activity-content")).getByTestId("activity-line");
      expect(row).toHaveTextContent("Image generation failed");
      expect(row).not.toHaveAttribute("title");
      expect(screen.queryByText("Image provider quota exceeded")).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-missing-evidence",
            role: "tool",
            kind: "trace",
            content: 'screenshot({"path":"missing.png"})',
            traces: ['screenshot({"path":"missing.png"})'],
            toolEvents: [{
              phase: "end",
              call_id: "call-shot",
              name: "screenshot",
              arguments: { path: "missing.png" },
              files: [{ name: "missing.png", type: "image/png" }],
            }],
            createdAt: 1,
          }]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      expect(screen.getByTestId("latest-activity-wheel")).toHaveTextContent("Captured screen");
      expect(screen.queryByText("missing.png")).not.toBeInTheDocument();
      openLiveActivity();
      const rows = within(screen.getByTestId("agent-activity-content")).getAllByTestId("activity-line");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveTextContent("Captured screen");
      expect(screen.queryByText("missing.png")).not.toBeInTheDocument();
    }
  });

  it("ticks the live elapsed header second-by-second without re-rendering the trajectory tree and freezes on completion", () => {
    vi.useFakeTimers();
    try {
      const startMs = new Date("2026-01-01T00:00:00Z").getTime();
      vi.setSystemTime(startMs);
      localStorage.setItem(
        LOCAL_PREFS_STORAGE_KEY,
        JSON.stringify({ fileEditDisplayMode: "diff" }),
      );

      let timestampReads = 0;
      const trackCreatedAt = (message: UIMessage, createdAt: number): UIMessage => {
        Object.defineProperty(message, "createdAt", {
          configurable: true,
          enumerable: true,
          get() {
            timestampReads += 1;
            return createdAt;
          },
        });
        return message;
      };

      const messages: UIMessage[] = [
        trackCreatedAt({
          id: "r-elapsed",
          role: "assistant",
          content: "",
          reasoning: "planning the trajectory optimization",
          reasoningStreaming: false,
          createdAt: startMs,
        }, startMs),
        trackCreatedAt({
          id: "t-elapsed-search",
          role: "tool",
          kind: "trace",
          content: 'grep({"pattern":"setInterval"})',
          traces: ['grep({"pattern":"setInterval"})'],
          toolEvents: [{
            phase: "end",
            call_id: "call-elapsed-grep",
            name: "grep",
            arguments: { pattern: "setInterval" },
          }],
          createdAt: startMs + 100,
        }, startMs + 100),
        trackCreatedAt({
          id: "t-elapsed-edit",
          role: "tool",
          kind: "trace",
          content: "edit_file()",
          traces: ["edit_file()"],
          fileEdits: [{
            call_id: "call-elapsed-edit",
            tool: "edit_file",
            path: "src/app.tsx",
            phase: "start",
            added: 2,
            deleted: 1,
            approximate: true,
            status: "editing",
            diff: unifiedFileDiff([
              "--- a/src/app.tsx",
              "+++ b/src/app.tsx",
              "@@ -1 +1,2 @@",
              "-const oldVal = 1;",
              "+const newVal = 2;",
              "+export { newVal };",
            ]),
          }],
          createdAt: startMs + 200,
        }, startMs + 200),
      ];

      resetRenderCounts();
      const { rerender } = render(
        <AgentActivityCluster
          messages={messages}
          isTurnStreaming
          hasBodyBelow={false}
          startedAtMs={startMs}
        />,
      );

      const disclosure = getActivityDisclosure();
      const headerLabel = within(disclosure).getByText("Editing");
      expect(disclosure).toHaveAttribute("aria-label", "Editing");
      expect(headerLabel).toHaveAttribute("data-sheen-text", "Editing");
      expect(renderCounts.pinnedRail).toBeGreaterThan(0);

      resetRenderCounts();
      timestampReads = 0;

      for (let second = 1; second <= 5; second += 1) {
        act(() => { vi.advanceTimersByTime(1_000); });
        expect(disclosure).toHaveAttribute("aria-label", `Editing ${second}s`);
        expect(headerLabel).toHaveTextContent(/^Editing$/);
        expect(within(disclosure).getByText(`${second}s`)).toHaveClass("tabular-nums");
      }

      expect(renderCounts).toEqual({
        shell: 0,
        timeline: 0,
        pinnedRail: 0,
        miniGraph: 0,
        scrollRail: 0,
        wheel: 0,
      });
      expect(timestampReads).toBe(0);

      fireEvent.click(disclosure);
      expect(screen.getByTestId("agent-activity-content")).toBeVisible();
      expect(renderCounts.timeline).toBeGreaterThan(0);

      const scrollport = document.querySelector<HTMLDivElement>(".trajectory-shell-scrollport")!;
      Object.defineProperty(scrollport, "clientHeight", { configurable: true, get: () => 160 });
      Object.defineProperty(scrollport, "scrollHeight", { configurable: true, get: () => 480 });
      fireEvent.scroll(scrollport);
      expect(screen.getByTestId("trajectory-scroll-rail")).toBeInTheDocument();

      resetRenderCounts();
      timestampReads = 0;

      for (let second = 6; second <= 15; second += 1) {
        act(() => { vi.advanceTimersByTime(1_000); });
        expect(disclosure).toHaveAttribute(
          "aria-label",
          `Editing ${second}s, Collapse activity`,
        );
        expect(disclosure).toHaveTextContent(`Editing ${second}s`);
        expect(headerLabel).toHaveAttribute("data-sheen-text", "Editing");
      }

      act(() => { vi.advanceTimersByTime(44_000); });
      expect(disclosure).toHaveTextContent("Editing 59s");
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(disclosure).toHaveTextContent("Editing 1m");
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(disclosure).toHaveTextContent("Editing 1m 1s");

      expect(renderCounts).toEqual({
        shell: 0,
        timeline: 0,
        pinnedRail: 0,
        miniGraph: 0,
        scrollRail: 0,
        wheel: 0,
      });
      expect(timestampReads).toBe(0);

      fireEvent.click(disclosure);
      fireEvent.click(disclosure);
      expect(renderCounts.timeline).toBe(0);

      rerender(
        <AgentActivityCluster
          messages={messages}
          isTurnStreaming={false}
          hasBodyBelow
          startedAtMs={startMs}
          turnLatencyMs={61_000}
        />,
      );

      expect(within(getActivityDisclosure()).getByText("Worked 1m 1s")).toBe(headerLabel);
      expect(headerLabel).not.toHaveAttribute("data-sheen-text");

      resetRenderCounts();
      timestampReads = 0;
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(headerLabel).toHaveTextContent("Worked 1m 1s");
      expect(renderCounts).toEqual({
        shell: 0,
        timeline: 0,
        pinnedRail: 0,
        miniGraph: 0,
        scrollRail: 0,
        wheel: 0,
      });
      expect(timestampReads).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps embedded action buttons and expanded thought links outside row disclosure buttons so Enter/Space never collapses the row", async () => {
    const user = userEvent.setup();
    const onOpenFilePreview = vi.fn();
    await act(async () => {
      await preloadMarkdownText();
    });
    localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({ fileEditDisplayMode: "diff" }));

    render(
      <TooltipProvider>
        <AgentActivityCluster
          messages={[
            {
              id: "r-link-thought",
              role: "assistant",
              content: "",
              reasoning: "Inspecting [gateway docs](https://example.com/docs) before applying the patch across the activity timeline.",
              reasoningStreaming: false,
              createdAt: 1,
            },
            {
              id: "t-actions",
              role: "tool",
              kind: "trace",
              content: 'exec({"command":"pytest tests/test_auth.py"})',
              traces: ['exec({"command":"pytest tests/test_auth.py"})', "edit_file()"],
              toolEvents: [{
                call_id: "exec-1",
                name: "exec",
                arguments: { command: "pytest tests/test_auth.py" },
                phase: "end",
                result: "1 passed in 0.2s",
              }],
              fileEdits: [{
                call_id: "edit-1",
                tool: "edit_file",
                path: "src/auth.py",
                absolute_path: "/repo/src/auth.py",
                phase: "end",
                added: 2,
                deleted: 1,
                approximate: false,
                status: "done",
                diff: unifiedFileDiff([
                  "--- a/src/auth.py",
                  "+++ b/src/auth.py",
                  "@@ -1 +1,2 @@",
                  "-ok = False",
                  "+ok = True",
                  "+ready = True",
                ]),
              }],
              createdAt: 2,
            },
          ]}
          isTurnStreaming={false}
          hasBodyBelow={false}
          expanded
          onExpandedChange={() => {}}
          onOpenFilePreview={onOpenFilePreview}
        />
      </TooltipProvider>,
    );

    const thoughtToggle = screen.getByTestId("trajectory-reasoning-row");
    expect(thoughtToggle.tagName).toBe("BUTTON");
    await user.click(thoughtToggle);
    const thoughtDrawer = screen.getByTestId("trajectory-thought-drawer");
    expect(thoughtToggle.contains(thoughtDrawer)).toBe(false);
    expect(thoughtDrawer).toHaveClass("scrollbar-thin");
    const thoughtLink = await within(thoughtDrawer).findByRole("link", { name: /gateway docs/i });
    thoughtLink.focus();
    fireEvent.keyDown(thoughtLink, { key: "Enter" });
    fireEvent.keyDown(thoughtLink, { key: " " });
    expect(screen.getByTestId("trajectory-thought-drawer")).toBeInTheDocument();

    const cmdRow = document.querySelector<HTMLElement>("[data-trajectory-command]")!;
    fireEvent.click(cmdRow);
    const terminalDrawer = screen.getByTestId("trajectory-terminal-drawer");
    expect(terminalDrawer.querySelector("pre")).toHaveClass("scrollbar-thin");
    const copyButton = screen.getByRole("button", { name: "Copy command" });
    expect(copyButton.closest('[role="button"]')).toBeNull();
    expect(copyButton.parentElement?.closest("button")).toBeNull();
    copyButton.focus();
    fireEvent.keyDown(copyButton, { key: "Enter" });
    fireEvent.keyDown(copyButton, { key: " " });
    expect(screen.getByTestId("trajectory-terminal-drawer")).toBeInTheDocument();

    const diffToggle = screen.getByTestId("file-edit-diff-toggle");
    expect(diffToggle.tagName).toBe("BUTTON");
    expect(screen.getByTestId("file-edit-diff")).toBeInTheDocument();
    const openFileButton = screen.getByRole("button", { name: /Open file src\/auth\.py/ });
    expect(diffToggle.contains(openFileButton)).toBe(false);
    openFileButton.focus();
    await user.keyboard("{Enter}");
    expect(onOpenFilePreview).toHaveBeenCalledWith("/repo/src/auth.py");
    expect(screen.getByTestId("file-edit-diff")).toBeInTheDocument();
  });

  it("keeps +N file-read chip outside overflow-hidden, preserves popover on keyboard focus, expands clipped short commands, and makes CommitRowLine keyboard focusable", async () => {
    vi.useFakeTimers();
    try {
      const readPaths = [
        "src/GatewayMiddlewareRouterController.ts",
        "src/bravo.ts",
        "src/charlie.ts",
        "src/delta.ts",
        "src/echo.ts",
        "src/foxtrot.ts",
      ];
      render(
        <TooltipProvider>
          <AgentActivityCluster
            messages={[{
              id: "narrow-checks",
              role: "tool",
              kind: "trace",
              content: 'grep({"pattern":"very-long-search-pattern"})',
              traces: [
                ...readPaths.map((path) => `read_file(${JSON.stringify({ path })})`),
                'exec({"command":"pytest tests/gateway/test_session_persistence.py"})',
                'grep({"pattern":"very-long-search-pattern"})',
              ],
              toolEvents: [
                ...readPaths.map((path, i) => ({
                  call_id: `r-${i}`,
                  name: "read_file",
                  arguments: { path },
                  phase: "end" as const,
                })),
                {
                  call_id: "short-cmd",
                  name: "exec",
                  arguments: { command: "pytest tests/gateway/test_session_persistence.py" },
                  phase: "end" as const,
                },
                {
                  call_id: "grep-1",
                  name: "grep",
                  arguments: { pattern: "very-long-search-pattern" },
                  phase: "end" as const,
                },
              ],
              createdAt: 1,
            }]}
            isTurnStreaming={false}
            hasBodyBelow={false}
            expanded
            onExpandedChange={() => {}}
            onOpenFilePreview={vi.fn()}
          />
        </TooltipProvider>,
      );

      const overflowBtn = screen.getByTestId("trajectory-multifile-overflow");
      expect(overflowBtn.parentElement).not.toHaveClass("overflow-hidden");
      expect(overflowBtn).toHaveClass("shrink-0");

      fireEvent.focus(overflowBtn);
      const popover = screen.getByTestId("trajectory-multifile-popover");
      const firstPopoverItem = within(popover).getAllByRole("button")[0];
      fireEvent.blur(overflowBtn, { relatedTarget: firstPopoverItem });
      fireEvent.focus(firstPopoverItem);
      act(() => { vi.advanceTimersByTime(300); });
      expect(screen.getByTestId("trajectory-multifile-popover")).toBeInTheDocument();

      const grepRow = screen.getByText(/very-long-search-pattern/).closest<HTMLElement>('[data-testid="activity-line"]')!;
      expect(grepRow).toHaveAttribute("tabindex", "0");
      expect(grepRow).toHaveAttribute("aria-label");

      resetSubScenario();
      const origScrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
      const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
      Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
        configurable: true,
        get() { return this.textContent === "pytest tests/gateway/test_session_persistence.py" ? 380 : 0; },
      });
      Object.defineProperty(HTMLElement.prototype, "clientWidth", {
        configurable: true,
        get() { return this.textContent === "pytest tests/gateway/test_session_persistence.py" ? 180 : 0; },
      });
      try {
        render(
          <AgentActivityCluster
            messages={[{
              id: "clipped-short-cmd",
              role: "tool",
              kind: "trace",
              content: 'exec({"command":"pytest tests/gateway/test_session_persistence.py"})',
              traces: ['exec({"command":"pytest tests/gateway/test_session_persistence.py"})'],
              toolEvents: [{
                call_id: "clipped-cmd",
                name: "exec",
                arguments: { command: "pytest tests/gateway/test_session_persistence.py" },
                phase: "end",
              }],
              createdAt: 1,
            }]}
            isTurnStreaming={false}
            hasBodyBelow={false}
            expanded
            onExpandedChange={() => {}}
          />,
        );
        await act(async () => {
          const nextFrame = new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); });
          vi.advanceTimersToNextFrame();
          await nextFrame;
        });
        expect(screen.getByTestId("trajectory-terminal-toggle")).toBeInTheDocument();
        fireEvent.click(document.querySelector<HTMLElement>("[data-trajectory-command]")!);
        expect(screen.getByTestId("trajectory-terminal-drawer")).toHaveTextContent(
          "pytest tests/gateway/test_session_persistence.py",
        );
      } finally {
        if (origScrollWidth) Object.defineProperty(HTMLElement.prototype, "scrollWidth", origScrollWidth);
        else delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
        if (origClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth);
        else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a compact loading cue for pending deferred traces and reports failures via shared Toast with Retry", async () => {
    let rejectFirst!: (reason?: unknown) => void;
    let resolveRetry!: () => void;
    let attempt = 0;
    const onLoadTraceDetails = vi.fn(() => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
      }
      return new Promise<void>((resolve) => { resolveRetry = resolve; });
    });

    render(
      <ToastProvider scopeKey="websocket:trace-toast">
        <ThreadVisibilityContext.Provider value={true}>
          <ThreadToastViewport />
          <AgentActivityCluster
            messages={[{
              id: "t-deferred-toast",
              role: "tool",
              kind: "trace",
              content: "",
              traces: [],
              traceDetail: { ref: "12.tr-abcdef", bytes: 42_000, traceCount: 2 },
              createdAt: 1,
            }]}
            isTurnStreaming={false}
            hasBodyBelow={false}
            traceDetailScope="websocket:trace-toast"
            onLoadTraceDetails={onLoadTraceDetails}
          />
        </ThreadVisibilityContext.Provider>
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
    expect(screen.getByTestId("trajectory-trace-loading")).toBeInTheDocument();

    await act(async () => { rejectFirst(new Error("Network error")); });

    await waitFor(() => {
      expect(screen.queryByTestId("trajectory-trace-loading")).not.toBeInTheDocument();
      expect(screen.getByText("Could not load details")).toBeInTheDocument();
    });
    expect(within(screen.getByTestId("agent-activity-content")).queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onLoadTraceDetails).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("trajectory-trace-loading")).toBeInTheDocument();

    await act(async () => { resolveRetry(); });
    await waitFor(() => expect(screen.queryByTestId("trajectory-trace-loading")).not.toBeInTheDocument());
  });

  it("reflects failed/cancelled subagents on collapsed activity headers and renders state chips in TrajectorySubagentRow", () => {
    const failedTask: ObservedSubagentTask = {
      task_id: "sub-err-1",
      session_key: "websocket:sub-err-1",
      parent_session_key: "websocket:parent-1",
      title: "Migrate auth keys",
      task_description: "Migrate legacy auth keys",
      model_preset: null,
      state: "error",
      promoted: false,
      revision: 2,
      origin_turn_id: "turn-sub",
      origin_message_id: null,
      created_at: 100,
      completed_at: 112,
      elapsed_seconds: 12,
      result: null,
      stop_reason: null,
      error: "Connection refused",
      observedAtMs: 112_000,
    };
    const cancelledTask: ObservedSubagentTask = {
      ...failedTask,
      task_id: "sub-cancel-1",
      session_key: "websocket:sub-cancel-1",
      title: "Drain staging queue",
      task_description: "Drain staging queue",
      state: "cancelled",
      error: null,
    };
    const ctxValue = (tasks: ObservedSubagentTask[]): SubagentTasksContextValue => ({
      sessionKey: "websocket:parent-1",
      available: true,
      detailOpen: false,
      tasks,
      stoppingId: null,
      open: vi.fn(),
      stop: vi.fn(async () => {}),
      register: vi.fn(),
    });
    const makeSubagentTrace = (task: ObservedSubagentTask): UIMessage => ({
      id: `trace-${task.task_id}`,
      role: "tool",
      kind: "trace",
      turnId: "turn-sub",
      content: `subagent(${JSON.stringify({ action: "create", label: task.title, task: task.task_description })})`,
      traces: [`subagent(${JSON.stringify({ action: "create", label: task.title, task: task.task_description })})`],
      toolEvents: [{
        call_id: `call-${task.task_id}`,
        name: "subagent",
        arguments: { action: "create", label: task.title, task: task.task_description },
        phase: "end",
        result: `Started subagent (id: ${task.task_id})`,
      }],
      createdAt: 1,
    });

    const { container } = render(
      <TooltipProvider>
        <SubagentTasksContext.Provider value={ctxValue([failedTask, cancelledTask])}>
          <AgentActivityCluster
            messages={[makeSubagentTrace(failedTask), makeSubagentTrace(cancelledTask)]}
            isTurnStreaming={false}
            hasBodyBelow={false}
          />
        </SubagentTasksContext.Provider>
      </TooltipProvider>,
    );

    expect(container.querySelector(".activity-shell")).toHaveAttribute("data-state", "error");
    expect(screen.getByTestId("activity-subagent-status")).toHaveTextContent("Review needed: 1");

    fireEvent.click(getActivityDisclosure());
    const stateChips = screen.getAllByTestId("trajectory-subagent-state");
    expect(stateChips.map((el) => el.textContent)).toEqual(["Failed", "Cancelled"]);
    const buttons = document.querySelectorAll<HTMLButtonElement>('[data-subagent-surface="trajectory"]');
    expect(buttons).toHaveLength(2);
  });

  it("surfaces turn-matched subagent count and attention pill on collapsed deferred traces before detail load", () => {
    const failedTask: ObservedSubagentTask = {
      task_id: "sub-def-err",
      session_key: "websocket:sub-def-err",
      parent_session_key: "websocket:parent-1",
      title: "Audit shards",
      task_description: "Audit shards",
      model_preset: null,
      state: "error",
      promoted: false,
      revision: 2,
      origin_turn_id: "turn-deferred-sub",
      origin_message_id: null,
      created_at: 100,
      completed_at: 112,
      elapsed_seconds: 12,
      result: null,
      stop_reason: null,
      error: "Shard timeout",
      observedAtMs: 112_000,
    };
    const doneTask: ObservedSubagentTask = {
      ...failedTask,
      task_id: "sub-def-done",
      session_key: "websocket:sub-def-done",
      title: "Verify metrics",
      state: "done",
      error: null,
    };
    const otherTurnTask: ObservedSubagentTask = {
      ...failedTask,
      task_id: "sub-other-turn",
      session_key: "websocket:sub-other-turn",
      origin_turn_id: "turn-unrelated",
      state: "error",
    };
    const ctxValue: SubagentTasksContextValue = {
      sessionKey: "websocket:parent-1",
      available: true,
      detailOpen: false,
      tasks: [failedTask, doneTask, otherTurnTask],
      stoppingId: null,
      open: vi.fn(),
      stop: vi.fn(async () => {}),
      register: vi.fn(),
    };

    const { container } = render(
      <TooltipProvider>
        <SubagentTasksContext.Provider value={ctxValue}>
          <AgentActivityCluster
            messages={[{
              id: "t-deferred-sub",
              role: "tool",
              kind: "trace",
              turnId: "turn-deferred-sub",
              content: "",
              traces: [],
              traceDetail: { ref: "14.tr-deferred", bytes: 42_000, traceCount: 2 },
              createdAt: 1,
            }]}
            isTurnStreaming={false}
            hasBodyBelow={false}
          />
        </SubagentTasksContext.Provider>
      </TooltipProvider>,
    );

    expect(container.querySelector(".activity-shell")).toHaveAttribute("data-state", "error");
    expect(screen.getByTestId("activity-subagent-status")).toHaveTextContent("Review needed: 1");
    expect(screen.getByText("2 subtasks")).toBeInTheDocument();
  });

  it("surfaces non-subagent tool, shell, MCP, and file errors on collapsed headers and auto-expands failed TerminalRow output", () => {
    {
      const messages: UIMessage[] = [
        {
          id: "r-tool-err",
          role: "assistant",
          content: "",
          reasoning: "Verify unit tests and update the issue.",
          createdAt: 1000,
        },
        {
          id: "t-tool-err",
          role: "tool",
          kind: "trace",
          content: 'mcp_github_update_issue({"issue":1020})',
          traces: [
            'exec({"command":"pytest tests/test_activity.py"})',
            'mcp_github_update_issue({"issue":1020})',
          ],
          toolEvents: [
            {
              call_id: "exec-fail-exit",
              name: "exec",
              arguments: { command: "pytest tests/test_activity.py" },
              phase: "end",
              result: "FAILED tests/test_activity.py::test_attention - AssertionError: expected 1, got 0\nExit code: 1\nElapsed: 1.4s",
            },
            {
              call_id: "mcp-fail",
              name: "mcp_github_update_issue",
              arguments: { issue: 1020 },
              phase: "error",
              error: "403 Forbidden",
            },
          ],
          createdAt: 9400,
        },
      ];
      const { container, rerender } = render(
        <AgentActivityCluster messages={messages} isTurnStreaming={false} hasBodyBelow turnLatencyMs={8400} />,
      );

      expect(container.querySelector(".activity-shell")).toHaveAttribute("data-state", "error");
      expect(screen.getByTestId("activity-attention-status")).toHaveTextContent("Review needed: 2");
      expect(screen.queryByText(/subtask/i)).not.toBeInTheDocument();
      const disclosure = screen.getByRole("button", { name: "Worked 8s, Review needed: 2" });
      expect(disclosure.querySelector('svg[data-icon="trajectory-mini-graph"] path')).toHaveAttribute("stroke", "var(--traj-error)");

      fireEvent.click(disclosure);
      const content = screen.getByTestId("agent-activity-content");
      const cmdRow = content.querySelector<HTMLElement>("[data-trajectory-command]")!;
      expect(cmdRow).toHaveTextContent("$pytest tests/test_activity.pyexit 1");
      const drawer = screen.getByTestId("trajectory-terminal-drawer");
      expect(drawer).toHaveTextContent("FAILED tests/test_activity.py::test_attention - AssertionError: expected 1, got 0");
      expect(within(cmdRow).getByRole("button", { name: /pytest/ })).toHaveAttribute("aria-expanded", "true");

      // Respect manual collapse by the user even across rerenders.
      fireEvent.click(cmdRow);
      expect(screen.queryByTestId("trajectory-terminal-drawer")).not.toBeInTheDocument();
      rerender(<AgentActivityCluster messages={[...messages]} isTurnStreaming={false} hasBodyBelow turnLatencyMs={8400} />);
      expect(screen.queryByTestId("trajectory-terminal-drawer")).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      // Live command transitions from running -> non-zero exit error: drawer opens automatically.
      const baseMsg: UIMessage = {
        id: "t-live-fail",
        role: "tool",
        kind: "trace",
        content: 'exec({"command":"bun test"})',
        traces: ['exec({"command":"bun test"})'],
        toolEvents: [{
          call_id: "exec-live",
          name: "exec",
          arguments: { command: "bun test" },
          phase: "start",
        }],
        createdAt: 1,
      };
      const { container, rerender } = render(
        <AgentActivityCluster messages={[baseMsg]} isTurnStreaming hasBodyBelow={false} expanded onExpandedChange={() => {}} />,
      );
      expect(screen.queryByTestId("trajectory-terminal-drawer")).not.toBeInTheDocument();

      rerender(
        <AgentActivityCluster
          messages={[{
            ...baseMsg,
            toolEvents: [{
              call_id: "exec-live",
              name: "exec",
              arguments: { command: "bun test" },
              phase: "end",
              result: "FAIL src/app.test.ts\nExit code: 1\nElapsed: 0.9s",
            }],
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
          expanded
          onExpandedChange={() => {}}
        />,
      );
      expect(container.querySelector(".activity-shell")).toHaveAttribute("data-state", "error");
      expect(screen.getByTestId("trajectory-terminal-drawer")).toHaveTextContent("FAIL src/app.test.ts");
      expect(screen.getByText("exit 1")).toBeInTheDocument();
    }

    resetSubScenario();

    {
      // Successful command with output still stays neutral and defaults its TerminalRow to closed.
      const { container } = render(
        <AgentActivityCluster
          messages={[{
            id: "t-exec-ok",
            role: "tool",
            kind: "trace",
            content: 'exec({"command":"bun test"})',
            traces: ['exec({"command":"bun test"})'],
            toolEvents: [{
              call_id: "exec-ok",
              name: "exec",
              arguments: { command: "bun test" },
              phase: "end",
              result: "12 passed\nExit code: 0\nElapsed: 0.7s",
            }],
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
          turnLatencyMs={1000}
        />,
      );
      expect(container.querySelector(".activity-shell")).toHaveAttribute("data-state", "done");
      expect(screen.queryByTestId("activity-attention-status")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Worked 1s" }));
      expect(screen.queryByTestId("trajectory-terminal-drawer")).not.toBeInTheDocument();
    }

    resetSubScenario();

    {
      // Failed exec_session with stderr auto-expands TerminalRow and marks collapsed header as error.
      const id = "abcdef012345";
      const line = `exec_session(${JSON.stringify({ session_id: id })})`;
      const { container } = render(
        <ExecSessionCommandsContext.Provider value={new Map([[id, "npm run lint"]])}>
          <AgentActivityCluster
            messages={[{
              id: "t-session-err",
              role: "tool",
              kind: "trace",
              content: line,
              traces: [line],
              toolEvents: [{
                call_id: "poll-err",
                name: "exec_session",
                arguments: { session_id: id },
                phase: "end",
                result: "src/index.ts: error no-unused-vars\nExit code: 2\nElapsed: 1.5s",
              }],
              createdAt: 1,
            }]}
            isTurnStreaming={false}
            hasBodyBelow={false}
          />
        </ExecSessionCommandsContext.Provider>,
      );
      expect(container.querySelector(".activity-shell")).toHaveAttribute("data-state", "error");
      expect(screen.getByTestId("activity-attention-status")).toHaveTextContent("Review needed: 1");
      fireEvent.click(screen.getByRole("button", { name: "Worked, Review needed: 1" }));
      expect(screen.getByTestId("trajectory-terminal-drawer")).toHaveTextContent("src/index.ts: error no-unused-vars");
      expect(screen.getByText("exit 2")).toBeInTheDocument();
    }

    resetSubScenario();

    {
      // Failed file edit (in summary mode) and failed grep both surface error state & attention badge on collapsed header.
      const { container } = render(
        <AgentActivityCluster
          messages={[{
            id: "t-file-and-grep-err",
            role: "tool",
            kind: "trace",
            content: 'grep({"pattern":"needle"})',
            traces: ['grep({"pattern":"needle"})', "edit_file()"],
            toolEvents: [{
              call_id: "grep-err",
              name: "grep",
              arguments: { pattern: "needle" },
              phase: "error",
              error: "Permission denied",
            }],
            fileEdits: [{
              call_id: "edit-err",
              tool: "edit_file",
              path: "src/app.tsx",
              phase: "error",
              added: 0,
              deleted: 0,
              approximate: false,
              status: "error",
              error: "old_text not found",
            }],
            createdAt: 1,
          }]}
          isTurnStreaming={false}
          hasBodyBelow={false}
        />,
      );
      expect(container.querySelector(".activity-shell")).toHaveAttribute("data-state", "error");
      expect(screen.getByTestId("activity-attention-status")).toHaveTextContent("Review needed: 2");
    }

    resetSubScenario();

    {
      // Combined failed subagent + failed shell command surfaces unified Review needed: 2 without duplicate pills.
      const failedTask: ObservedSubagentTask = {
        task_id: "sub-combo-err",
        session_key: "websocket:sub-combo-err",
        parent_session_key: "websocket:parent-1",
        title: "Verify schema",
        task_description: "Verify schema",
        model_preset: null,
        state: "error",
        promoted: false,
        revision: 1,
        origin_turn_id: "turn-combo",
        origin_message_id: null,
        created_at: 100,
        completed_at: 105,
        elapsed_seconds: 5,
        result: null,
        stop_reason: null,
        error: "Timeout",
        observedAtMs: 105_000,
      };
      const ctxValue: SubagentTasksContextValue = {
        sessionKey: "websocket:parent-1",
        available: true,
        detailOpen: false,
        tasks: [failedTask],
        stoppingId: null,
        open: vi.fn(),
        stop: vi.fn(async () => {}),
        register: vi.fn(),
      };
      const { container } = render(
        <TooltipProvider>
          <SubagentTasksContext.Provider value={ctxValue}>
            <AgentActivityCluster
              messages={[{
                id: "t-combo",
                role: "tool",
                kind: "trace",
                turnId: "turn-combo",
                content: 'exec({"command":"bun test"})',
                traces: [
                  `subagent(${JSON.stringify({ action: "create", label: failedTask.title, task: failedTask.task_description })})`,
                  'exec({"command":"bun test"})',
                ],
                toolEvents: [
                  {
                    call_id: "call-sub-combo",
                    name: "subagent",
                    arguments: { action: "create", label: failedTask.title, task: failedTask.task_description },
                    phase: "end",
                    result: `Started subagent (id: ${failedTask.task_id})`,
                  },
                  {
                    call_id: "call-exec-combo",
                    name: "exec",
                    arguments: { command: "bun test" },
                    phase: "error",
                    error: "Command timed out",
                  },
                ],
                createdAt: 1,
              }]}
              isTurnStreaming={false}
              hasBodyBelow={false}
            />
          </SubagentTasksContext.Provider>
        </TooltipProvider>,
      );
      expect(container.querySelector(".activity-shell")).toHaveAttribute("data-state", "error");
      expect(screen.getByTestId("activity-attention-status")).toHaveTextContent("Review needed: 2");
      expect(screen.queryByTestId("activity-subagent-status")).not.toBeInTheDocument();
    }
  });

  it("positions TrajectoryScrollRail pips from measured ratios, centers with left-1/2 for RTL, and notifies onUserScroll on interaction", () => {
    const scrollNode = document.createElement("div");
    scrollNode.scrollTo = vi.fn();
    const onUserScroll = vi.fn();
    const onDraggingChange = vi.fn();

    const { container } = render(
      <TrajectoryScrollRail
        scrollNode={scrollNode}
        scrollTop={0}
        scrollHeight={1000}
        clientHeight={250}
        markers={[
          { id: "a", tone: "trunk", ratio: 0.1 },
          { id: "b", tone: "edit", prominent: true, ratio: 0.85 },
        ]}
        onUserScroll={onUserScroll}
        onDraggingChange={onDraggingChange}
      />,
    );

    const rail = screen.getByTestId("trajectory-scroll-rail");
    expect(rail.innerHTML).not.toContain("start-1/2");
    expect(container.querySelectorAll(".left-1\\/2").length).toBeGreaterThanOrEqual(4);
    const pips = rail.querySelectorAll<HTMLSpanElement>("span");
    expect(pips[0].style.top).toBe("10%");
    expect(pips[1].style.top).toBe("85%");

    const lens = container.querySelector<HTMLElement>(".trajectory-scroll-lens")!;
    fireEvent.pointerDown(lens, { button: 0, pointerId: 1, clientY: 10 });
    expect(onUserScroll).toHaveBeenCalledTimes(1);
    expect(onDraggingChange).toHaveBeenCalledWith(true);
    fireEvent.pointerUp(lens, { button: 0, pointerId: 1, clientY: 30 });
    expect(onDraggingChange).toHaveBeenCalledWith(false);
  });
});
