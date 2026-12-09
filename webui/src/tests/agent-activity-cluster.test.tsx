import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentActivityCluster } from "@/components/thread/AgentActivityCluster";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import { preloadMarkdownText } from "@/components/MarkdownText";
import { McpCatalogContext } from "@/hooks/useMcpPresetCatalog";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import { setAppLanguage } from "@/i18n";
import { DEFAULT_LOCAL_PREFS, LOCAL_PREFS_STORAGE_KEY, writeLocalPreferences } from "@/lib/local-preferences";
import type { CliAppInfo, McpPresetInfo, UIMessage } from "@/lib/types";

function openLiveActivity() {
  fireEvent.click(screen.getByRole("button", { name: /^Working for / }));
}

function resetSubScenario() {
  cleanup();
  vi.clearAllMocks();
  localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY);
}

// These DOM tests exercise disclosure/source contracts; the real shadow renderer runs in browser tests.
vi.mock("@/components/thread/activity/DiffSyntaxHighlight", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/thread/activity/DiffSyntaxHighlight")>();
  return { ...actual, DiffSyntaxHighlight: actual.PlainDiffLines };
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

    // Repeated session observations in call order with original command and redacted secret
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
      openLiveActivity();
      const rows = screen.getAllByTestId("activity-step").map((row) => row.textContent);
      expect(rows).toEqual([
        "Command still running npm test --token ••••",
        "Read file README.md",
        "Command failed (exit 7) npm test --token ••••",
      ]);
      expect(container.innerHTML).not.toContain(id);
      expect(container.innerHTML).not.toContain("secret-value");
    }

    resetSubScenario();

    // Structured session check followed by text-only activity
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
      openLiveActivity();
      expect(screen.getAllByTestId("activity-step").map((row) => row.textContent)).toEqual([
        "Command completed", "Reading file later.txt",
      ]);
    }

    resetSubScenario();

    // Text-only activity kept after repeated structured checks preceding it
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
      openLiveActivity();
      expect(screen.getAllByTestId("activity-step").map((row) => row.textContent)).toEqual([
        "Command still running", "Command completed", "Reading file later.txt",
      ]);
    }

    resetSubScenario();

    // Text-only session input does not claim success without an observation
    {
      const line = 'exec_session({"session_id":"012345abcdef","input":"private-stdin"})';
      const message: UIMessage = { id: "legacy-session", role: "tool", kind: "trace", content: line, traces: [line], createdAt: 1 };
      const { container } = render(<AgentActivityCluster messages={[message]} isTurnStreaming={false} hasBodyBelow={false} expanded />);
      expect(container).toHaveTextContent("Command status unknown");
      expect(container).not.toHaveTextContent("Sent input");
      expect(container).not.toHaveTextContent("private-stdin");
    }

    resetSubScenario();

    // Generic session label until source command becomes available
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
      expect(screen.getByText("Command completed")).toBeInTheDocument();
      expect(container.innerHTML).not.toContain(id);
      rerender(view(new Map([[id, "bun test"]])));
      expect(screen.getByText("Command completed bun test")).toBeInTheDocument();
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
    openLiveActivity();
    expect(screen.getAllByTestId("activity-step")).toHaveLength(5);
    expect(container).toHaveTextContent("Sent input test-a");
    expect(container).toHaveTextContent("Could not check command test-b");
    expect(container).toHaveTextContent("Command completed test-a");
    expect(container).not.toHaveTextContent("private");
    fireEvent.click(screen.getByRole("button", { name: "Show 9 earlier checks" }));
    expect(screen.getAllByTestId("activity-step")).toHaveLength(14);
    expect(screen.getByRole("button", { name: "Hide 9 earlier checks" })).toHaveAttribute("aria-expanded", "true");
    rerender(view(11));
    expect(screen.getAllByTestId("activity-step")).toHaveLength(15);
    fireEvent.click(screen.getByRole("button", { name: "Hide 10 earlier checks" }));
    expect(screen.getAllByTestId("activity-step")).toHaveLength(5);
    expect(screen.getByRole("button", { name: "Show 6 earlier checks" })).toBeInTheDocument();
  });

  it("honors the activity preference and manual overrides across streaming states", () => {
    for (const isTurnStreaming of [false, true]) {
      render(<AgentActivityCluster messages={activityMessages()} isTurnStreaming={isTurnStreaming} hasBodyBelow={false} />);
      const disclosure = screen.getByRole("button", { name: /^(Working|Worked)/ });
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
    const cliLine = 'run_cli_app({"name":"blender","args":["--background","scene.blend"],"json":true})';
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
              toolEvents: [{
                phase: "start",
                call_id: "localized-browserbase",
                name: "mcp_browserbase_browser_navigate",
                arguments: { url: "https://example.com" },
              }],
              fileEdits: [{
                call_id: "localized-file-edit",
                tool: "edit_file",
                path,
                phase: "end",
                added: 1,
                deleted: 0,
                approximate: false,
                status: "done",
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

      openLiveActivity();
      expect(screen.getByText(`Searched files “${query}”`)).toBeInTheDocument();
      expect(screen.getByText(`Reading file ${path}`)).toBeInTheDocument();
      expect(screen.getByLabelText("Using Blender, --json --background scene.blend")).toBeInTheDocument();
      expect(screen.getByLabelText("Opening example.com, Browserbase")).toBeInTheDocument();
      expect(screen.getByRole("img", { name: "Edited" })).toBeInTheDocument();
      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent(path);

      await act(async () => setAppLanguage("zh-CN"));

      expect(screen.getByText(`已搜索文件 “${query}”`)).toBeInTheDocument();
      expect(screen.getByText(`正在读取文件 ${path}`)).toBeInTheDocument();
      expect(screen.getByLabelText("正在使用 Blender, --json --background scene.blend")).toBeInTheDocument();
      expect(screen.getByLabelText("正在打开 example.com, Browserbase")).toBeInTheDocument();
      expect(screen.getByRole("img", { name: "已编辑" })).toBeInTheDocument();
      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent(path);

      await act(async () => setAppLanguage("ja"));

      expect(screen.getByText(`“${query}” ファイル検索完了`)).toBeInTheDocument();
      expect(screen.getByText(`${path} ファイルを読み取り中`)).toBeInTheDocument();
      expect(screen.getByLabelText("Blender を使用中, --json --background scene.blend")).toBeInTheDocument();
      expect(screen.getByLabelText("example.com 開いています, Browserbase")).toBeInTheDocument();
      expect(screen.getByRole("img", { name: "編集" })).toBeInTheDocument();
      expect(screen.getByTestId("activity-file-reference").closest('[data-testid="activity-step"]'))
        .toHaveAttribute("aria-label", `${path} 編集`);
    } finally {
      await act(async () => setAppLanguage("en"));
    }
  });

  it("shows localized model retry progress in the activity header", async () => {
    const cases = [
      {
        locale: "en" as const,
        waiting: "Connection failed. Retrying in 5s",
        retrying: "Connection failed. Retrying",
        exhausted: "Connection failed. Ending turn",
      },
      {
        locale: "zh-CN" as const,
        waiting: "连接失败，5 秒后重试",
        retrying: "连接失败，正在重试",
        exhausted: "连接失败，正在结束本轮",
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

    openLiveActivity();
    const block = screen.getByTestId("activity-model-message");
    await waitFor(() => expect(block.querySelector("strong")).not.toBeNull());
    expect(block.querySelector("strong")).toHaveTextContent("partial answer");
    expect(screen.queryByTestId("activity-step")).not.toBeInTheDocument();
  });

  it("uses one activity layout without nested scrolling and keeps default actions on one structural line", () => {
    for (const isTurnStreaming of [false, true]) {
      const onExpandedChange = vi.fn();
      const props = {
        messages: activityMessages(),
        isTurnStreaming,
        hasBodyBelow: false,
        ...(isTurnStreaming ? {} : { expanded: true, hideHeader: true }),
        onExpandedChange,
      };
      const view = render(<AgentActivityCluster {...props} />);
      const header = screen.getByRole("button", { name: /^(Working|Worked)/ });
      if (isTurnStreaming) fireEvent.click(header);
      const content = screen.getByTestId("agent-activity-content");

      expect(header).toHaveClass("h-7", "gap-1.5", "px-1.5");
      expect(header.querySelector("svg")).toHaveAttribute("data-icon", "activity");
      expect(header).toHaveAttribute("aria-expanded", "true");
      expect(view.container.querySelector("[data-contextual-activity-guide]")).toBeInTheDocument();
      expect(content).toHaveClass("ps-6");
      expect(content).not.toHaveClass("max-h-[180px]");
      expect(content).not.toHaveClass("overflow-y-auto");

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

    const steps = screen.getAllByTestId("activity-step");
    expect(steps.length).toBeGreaterThanOrEqual(3);
    for (const step of steps) {
      expect(step).toHaveClass("grid-cols-[1.125rem_minmax(0,1fr)]");
      const line = step.children[1]?.firstElementChild;
      expect(line).toHaveClass("overflow-hidden");
      expect(line).toHaveClass("whitespace-nowrap");
      expect(step.querySelector("br")).not.toBeInTheDocument();
    }
    expect(document.querySelector("details")).not.toBeInTheDocument();
    expect(document.querySelector("ul, li, section")).not.toBeInTheDocument();
  });

  it("renders flat live reasoning, animates completion check, and keeps untouched details folded", async () => {
    // Live reasoning marker turns into an animated check when thinking completes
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
      const { rerender } = render(
        <AgentActivityCluster messages={[liveReasoning]} isTurnStreaming hasBodyBelow />,
      );

      openLiveActivity();
      expect(screen.getByTestId("activity-reasoning-marker")).toHaveAttribute("data-state", "thinking");

      rerender(
        <AgentActivityCluster
          messages={[{ ...liveReasoning, reasoningStreaming: false, isStreaming: false }]}
          isTurnStreaming={false}
          hasBodyBelow
        />,
      );

      const marker = screen.getByTestId("activity-reasoning-marker");
      expect(marker).toHaveAttribute("data-state", "done");
      expect(marker.querySelector("svg")).toBeInTheDocument();
      await waitFor(() => expect(marker).toHaveClass("animate-in"));
    }

    resetSubScenario();

    // Untouched live details stay folded when work completes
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
      expect(screen.getByRole("button", { name: /^Working for / })).toHaveAttribute("aria-expanded", "false");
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

    resetSubScenario();

    // Reasoning renders as a single flat activity row
    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "r-flat",
            role: "assistant",
            content: "",
            reasoning: "**Planning** a focused search\nfor official sources",
            reasoningStreaming: true,
            isStreaming: true,
            createdAt: 1,
          }]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      expect(screen.getByText("Planning a focused search for official sources")).toBeInTheDocument();
      expect(screen.queryByText("Thinking…")).not.toBeInTheDocument();
      expect(screen.queryByText("Thinking")).not.toBeInTheDocument();
    }
  });

  it("formats activity header timing, completed history labels, and working sheen animation", () => {
    // Persisted turn latency for completed history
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
      expect(screen.getByText("Worked for 12s")).toBeInTheDocument();
    }

    resetSubScenario();

    // Mixed tool activity labeled as work instead of thought
    {
      render(
        <AgentActivityCluster
          messages={activityMessages()}
          isTurnStreaming={false}
          hasBodyBelow
          turnLatencyMs={12_400}
        />,
      );
      expect(screen.getByText("Worked for 12s")).toBeInTheDocument();
      expect(screen.queryByText("Thought for 12s")).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Omits duration when completed history has no reliable timing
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
      expect(screen.queryByText("Worked for 0s")).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Keeps working header animated while waiting after a tool completes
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
      openLiveActivity();
      const header = screen.getByText(/^Working for /);
      expect(header).toHaveAttribute("data-sheen-text", header.textContent);
      const tool = screen.getByText("Read file skills/weather/SKILL.md");
      expect(tool).toHaveClass("text-muted-foreground");
      expect(tool).not.toHaveAttribute("data-sheen-text");

      view.rerender(
        <AgentActivityCluster messages={messages} isTurnStreaming={false} hasBodyBelow={false} />,
      );
      expect(screen.getByText(/^Worked/)).toBe(header);
      expect(header).toHaveClass("text-muted-foreground");
      expect(header).not.toHaveAttribute("data-sheen-text");
    }
  });

  it("renders file edit rows, preserves turn order, omits zero counters, and handles file-only and multi-file patches", () => {
    // One-line activity row with reduced motion and diff counters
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

      expect(screen.queryByText("Edited files")).not.toBeInTheDocument();
      const fileRef = screen.getByTestId("activity-file-reference");
      expect(fileRef).toHaveTextContent("src/app.tsx");
      expect(fileRef).toHaveAttribute("aria-label", "/Users/renxubin/project/src/app.tsx");
      expect(screen.queryByTestId("file-edit-diff")).not.toBeInTheDocument();
      for (const diffPair of screen.getAllByTestId("activity-diff-pair")) {
        expect(diffPair).toHaveClass("items-baseline");
        expect(diffPair).toHaveClass("leading-[inherit]");
        expect(diffPair.className).not.toContain("translate-y");
      }
      expect(screen.getByText("+12")).toBeInTheDocument();
      expect(screen.getByText("-3")).toBeInTheDocument();
    } finally {
      restoreMotion();
      resetSubScenario();
    }

    // Completed file edit stays at its original position in the turn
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

      openLiveActivity();
      assertBetween(screen.getByRole("img", { name: "Editing" }));

      rerender(
        <AgentActivityCluster
          messages={[before, fileEdit("done"), after]}
          isTurnStreaming
          hasBodyBelow={false}
        />,
      );

      assertBetween(screen.getByRole("img", { name: "Edited" }));
    }

    resetSubScenario();

    // File-only edits render without a redundant disclosure
    {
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

      expect(screen.queryByRole("button", { name: /edited app\.tsx/i })).not.toBeInTheDocument();
      expect(screen.queryByTestId("agent-activity-content")).not.toBeInTheDocument();
      expect(screen.getByRole("img", { name: "Edited" })).toBeInTheDocument();
      const marker = screen.getByRole("img", { name: "Edited" });
      expect(marker.querySelector("svg")).toHaveAttribute("data-icon", "file-code");
      expect(marker.closest('[data-testid="activity-step"]')?.querySelectorAll("svg")).toHaveLength(1);
      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent("src/app.tsx");
      expect(screen.getByText("+12")).toBeInTheDocument();
      expect(screen.getByText("-3")).toBeInTheDocument();
    }

    resetSubScenario();

    // Renders every file from one apply_patch call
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

      const fileRefs = screen.getAllByTestId("activity-file-reference");
      expect(fileRefs).toHaveLength(2);
      expect(fileRefs[0]).toHaveTextContent("USER.md");
      expect(fileRefs[1]).toHaveTextContent("MEMORY.md");
    }

    resetSubScenario();

    // Omits zero diff counters for completed edits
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

      expect(screen.getByRole("img", { name: "Edited" })).toBeInTheDocument();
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
        expect(screen.getByRole("img", { name: "Created" }).querySelector("svg"))
          .toHaveAttribute("data-icon", "file-text");
        expect(screen.getByLabelText("Created tmp.txt")).toBeInTheDocument();
        expect(screen.queryByRole("img", { name: "Edited" })).not.toBeInTheDocument();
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

    expect(screen.getByRole("img", { name: "Deleted" }).querySelector("svg"))
      .toHaveAttribute("data-icon", "file-code");
    expect(screen.queryByRole("img", { name: "Edited" })).not.toBeInTheDocument();
  });

  it("keeps diff and collapsed_diff edits outside reasoning folds and responds to preference changes", () => {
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
        if (fileEditDisplayMode === "collapsed_diff") {
          fireEvent.click(screen.getByTestId("file-edit-diff-toggle"));
        }
        const assertIndependentDiff = () => {
          const diff = screen.getByTestId("file-edit-diff");
          expect(diff).toBeVisible();
          expect(diff.closest('[aria-hidden="true"], [inert], [data-testid="agent-activity-content"]'))
            .toBeNull();
          expect(screen.getAllByTestId("activity-file-reference")).toHaveLength(1);
        };
        const assertExpandedOrder = () => {
          for (const toggle of document.querySelectorAll<HTMLButtonElement>(
            '[data-thread-disclosure][aria-expanded="false"]',
          )) {
            fireEvent.click(toggle);
          }
          const diff = screen.getByTestId("file-edit-diff");
          expect(screen.getByText("Before edit")).toBeVisible();
          expect(screen.getByText("After edit")).toBeVisible();
          expect(screen.getByText("Before edit").compareDocumentPosition(diff)
            & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
          expect(diff.compareDocumentPosition(screen.getByText("After edit"))
            & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
          assertIndependentDiff();
        };
        assertIndependentDiff();
        assertExpandedOrder();
        for (const toggle of document.querySelectorAll<HTMLButtonElement>("[data-thread-disclosure]")) {
          fireEvent.click(toggle);
          assertIndependentDiff();
        }
        rerender(<AgentActivityCluster messages={messages} isTurnStreaming={false} hasBodyBelow />);
        assertIndependentDiff();
        rerender(
          <AgentActivityCluster
            messages={messages.slice(0, 2)}
            isTurnStreaming
            hasBodyBelow={false}
            retryStatus={{ state: "waiting", attempt: 1, max_attempts: 4, error_kind: "connection" }}
          />,
        );
        expect(screen.getByRole("status", { name: "Connection failed. Retrying" }))
          .toBeVisible();
        unmount();
        render(<AgentActivityCluster messages={messages} isTurnStreaming={false} hasBodyBelow />);
        if (fileEditDisplayMode === "collapsed_diff") {
          fireEvent.click(screen.getByTestId("file-edit-diff-toggle"));
        }
        assertIndependentDiff();
        assertExpandedOrder();
      } finally {
        resetSubScenario();
      }
    }

    // Responds to preference changes between diff and summary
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
      expect(screen.getByRole("img", { name: "Edited" })).toBeInTheDocument();
      expect(screen.getByTestId("activity-file-reference")).toHaveTextContent("src/app.tsx");
      expect(screen.getAllByTestId("activity-diff-pair")).toHaveLength(1);

      act(() => {
        writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, fileEditDisplayMode: "summary" });
      });
      expect(screen.queryByTestId("file-edit-diff")).not.toBeInTheDocument();
      expect(screen.getByRole("img", { name: "Edited" })).toBeInTheDocument();

      act(() => {
        writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, fileEditDisplayMode: "diff" });
      });
      expect(screen.getByTestId("file-edit-diff")).toBeInTheDocument();
    } finally {
      resetSubScenario();
    }

    // Collapsed file edit diffs do not mount until opened
    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({ fileEditDisplayMode: "collapsed_diff" }),
    );
    try {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-collapsed-diff",
            role: "tool",
            kind: "trace",
            content: "edit_file()",
            traces: ["edit_file()"],
            fileEdits: [{
              call_id: "call-collapsed-edit",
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

      const toggle = screen.getByTestId("file-edit-diff-toggle");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle).toHaveAccessibleName("View changes src/app.tsx");
      expect(screen.queryByTestId("file-edit-diff")).not.toBeInTheDocument();
      expect(screen.queryByText("return <New />;")).not.toBeInTheDocument();

      fireEvent.click(toggle);

      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByTestId("file-edit-diff")).toBeInTheDocument();
      expect(screen.getByText("return <New />;")).toBeInTheDocument();
    } finally {
      resetSubScenario();
    }
  });

  it("renders hunk gaps, lazy long diffs with animated close release, and truncated diff file preview", async () => {
    // Folded separators between separated file edit hunks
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

    // Long file edit diffs stay lazy, expand/collapse extra lines, and release after close animation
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

      const toggle = screen.getByTestId("file-edit-diff-toggle");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle).toHaveAccessibleName("Expand changes src/long.ts");
      expect(screen.queryByTestId("file-edit-diff")).not.toBeInTheDocument();
      expect(screen.queryByText("line-1")).not.toBeInTheDocument();

      fireEvent.click(toggle);

      expect(toggle).toHaveAttribute("aria-expanded", "true");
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

      const content = document.getElementById(toggle.getAttribute("aria-controls")!)!;
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      Object.defineProperty(content, "getAnimations", { value: () => [{ finished }] });
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(content).toHaveAttribute("data-state", "closed");
      expect(content).toHaveAttribute("inert");
      expect(screen.getByTestId("file-edit-diff")).toBeInTheDocument();
      await act(async () => { finish(); });
      expect(screen.queryByTestId("file-edit-diff")).not.toBeInTheDocument();
      fireEvent.click(toggle);
      expect(screen.getByText("line-160")).toBeInTheDocument();
      expect(screen.queryByText("line-161")).not.toBeInTheDocument();
    } finally {
      resetSubScenario();
    }

    // Truncated diff payload offers the file preview entry point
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

      const toggle = screen.getByTestId("file-edit-diff-toggle");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle).toHaveAccessibleName("Expand changes /repo/src/app.tsx");
      expect(screen.queryByTestId("file-edit-diff-truncated")).not.toBeInTheDocument();

      fireEvent.click(toggle);

      expect(screen.getByTestId("file-edit-diff-truncated")).toHaveTextContent("Diff truncated");
      fireEvent.click(screen.getByTestId("file-edit-diff-open-file"));

      expect(onOpenFilePreview).toHaveBeenCalledWith("/repo/src/app.tsx");
    } finally {
      resetSubScenario();
    }
  });

  it("handles pending, failed, and repeated file edits with net turn diffs", () => {
    // Drops stale pathless pending edits after the turn completes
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

      expect(screen.queryByRole("button", { name: /preparing edit/i })).not.toBeInTheDocument();
      expect(screen.queryByText("+98")).not.toBeInTheDocument();
      expect(screen.queryByText("0 tool calls")).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Renders pending file edit placeholders before the path is known while streaming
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

      expect(screen.getByText("Preparing file edit")).toBeInTheDocument();
    }

    resetSubScenario();

    // Failed apply_patch shows failure state without raw error or title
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

      const row = screen.getByRole("img", { name: "Could not edit" }).closest('[data-testid="activity-step"]');
      expect(row).toBeInTheDocument();
      expect(row).not.toHaveAttribute("title");
      expect(screen.queryByText("Target text was not found in angry-birds.html.")).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Permission error on failed write_file hides raw errno and title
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

      const row = screen.getByRole("img", { name: "Could not edit" }).closest('[data-testid="activity-step"]');
      expect(row).toBeInTheDocument();
      expect(row).not.toHaveAttribute("title");
      expect(screen.queryByText("No permission to change this location.")).not.toBeInTheDocument();
      expect(screen.queryByText(/\[Errno 13\]/)).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Shows the net patch for repeated edits including a failed attempt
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
      expect(screen.queryByRole("button", { name: /View details/i })).not.toBeInTheDocument();
    } finally {
      resetSubScenario();
    }

    // Keeps the latest failed attempt visible after an earlier edit succeeded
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
      expect(screen.getByRole("img", { name: "Could not edit" })).toBeInTheDocument();
      expect(screen.getByTestId("activity-diff-pair")).toHaveTextContent("+1-0");
    }
  });

  it("renders CLI app runs, chronological order, retries, and rejected failures", () => {
    // Dedicated CLI activity row with logo
    {
      const line = 'run_cli_app({"name":"blender","args":["--background","scene.blend"],"json":true})';
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-cli",
            role: "tool",
            kind: "trace",
            content: line,
            traces: [line],
            createdAt: 1,
          }]}
          isTurnStreaming
          hasBodyBelow={false}
          cliApps={[BLENDER_CLI_APP]}
        />,
      );

      expect(screen.getByLabelText("Using Blender, --json --background scene.blend")).toBeInTheDocument();
      expect(screen.getByTestId("activity-cli-logo-blender")).toBeInTheDocument();
      expect(screen.queryByText(/run_cli_app/)).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Successful CLI retry without hiding the failed attempt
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

      expect(screen.getByTestId("activity-line")).toHaveAttribute("aria-label", "Used GitHub, status");
      openLiveActivity();
      expect(screen.getAllByTestId("activity-line").map((row) => row.getAttribute("aria-label") ?? row.textContent)).toEqual([
        "Could not use GitHub, status", "Read file README.md", "Used GitHub, status",
      ]);
    }

    resetSubScenario();

    // Chronological trace order between web_search and web_fetch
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

      openLiveActivity();
      const searchRow = screen.getByLabelText("Searched the web, nanobot architecture").closest('[data-testid="activity-step"]');
      const cliRow = screen.getByLabelText("Used Blender, --json project new").closest('[data-testid="activity-step"]');
      const fetchRow = screen.getByText("example.com/diagram").closest('[data-testid="activity-step"]');

      expect(searchRow).not.toBeNull();
      expect(cliRow).not.toBeNull();
      expect(fetchRow).not.toBeNull();
      expect(searchRow!.compareDocumentPosition(cliRow!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(cliRow!.compareDocumentPosition(fetchRow!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    resetSubScenario();

    // Rejected CLI app calls labeled as failed without title or raw error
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

      fireEvent.click(screen.getByRole("button", { name: "Worked" }));

      const row = screen.getByLabelText("Could not use GitHub, --json repo view").closest(
        '[data-testid="activity-step"]',
      );
      expect(row).toBeInTheDocument();
      expect(row).not.toHaveAttribute("title");
      expect(screen.queryByText("Error: CLI app 'github' not found")).not.toBeInTheDocument();
      expect(screen.queryByText("Ran CLI")).not.toBeInTheDocument();
    }
  });

  it("renders branded MCP tool rows, honors brandLogos preference, and refreshes connecting metadata", async () => {
    // Branded MCP preset row and brandLogos preference toggle
    {
      render(
        <AgentActivityCluster
          messages={[{
            id: "t-mcp",
            role: "tool",
            kind: "trace",
            content: "mcp_browserbase_browser_navigate()",
            traces: ["mcp_browserbase_browser_navigate({\"url\":\"https://example.com\"})"],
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

      expect(screen.getByLabelText("Opening example.com, Browserbase")).toBeInTheDocument();
      expect(screen.queryByText("Using")).not.toBeInTheDocument();
      expect(screen.queryByText(/browser_navigate/)).not.toBeInTheDocument();
      const mark = screen.getByTestId("activity-mcp-logo-browserbase");
      expect(mark.querySelector("img")).toHaveAttribute("src", BROWSERBASE_MCP.icons![0].src);
      act(() => writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, brandLogos: false }));
      expect(mark.querySelector("svg")).toBeInTheDocument();
      expect(mark.querySelector("img")).toBeNull();
      expect(screen.queryByText(/mcp_browserbase_browser_navigate/)).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Rechecks connecting MCP metadata on activity demand and observes subsequent settings updates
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

  it("renders web search source rows, hosted X search, credential redaction, and persisted search errors", () => {
    // Web search results as lightweight branded source rows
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

      openLiveActivity();
      expect(screen.getByLabelText("Searched the web, agent frameworks")).toBeInTheDocument();
      expect(screen.queryByText("2 sources")).not.toBeInTheDocument();

      const openAiLink = screen.getByText("OpenAI Agents SDK").closest("a");
      const anthropicLink = screen.getByText("Building effective agents").closest("a");
      expect(openAiLink).toHaveAttribute(
        "href",
        "https://openai.com/index/new-tools-for-building-agents/",
      );
      expect(openAiLink).not.toHaveAttribute("title");
      expect(anthropicLink).toHaveAttribute(
        "href",
        "https://www.anthropic.com/engineering/building-effective-agents",
      );
      expect(screen.getByText("openai.com/index/new-tools-for-building-agents")).toBeInTheDocument();
      expect(screen.getByText("anthropic.com/engineering/building-effective-agents")).toBeInTheDocument();
      expect(screen.getByTestId("activity-web-favicon-openai.com")).toBeInTheDocument();
      expect(screen.getByTestId("activity-web-favicon-anthropic.com")).toBeInTheDocument();
      expect(screen.queryByText("Internal dashboard")).not.toBeInTheDocument();
      expect(screen.queryByText("Build and deploy agentic applications.")).not.toBeInTheDocument();
      const searchStep = screen.getByLabelText("Searched the web, agent frameworks").closest(
        '[data-testid="activity-step"]',
      );
      const openAiStep = openAiLink!.closest('[data-testid="activity-step"]');
      const anthropicStep = anthropicLink!.closest('[data-testid="activity-step"]');
      expect(openAiStep).toContainElement(
        screen.getByText("openai.com/index/new-tools-for-building-agents"),
      );
      expect(anthropicStep).toContainElement(
        screen.getByText("anthropic.com/engineering/building-effective-agents"),
      );
      expect(searchStep?.parentElement).toBe(openAiStep?.parentElement);
      expect(searchStep?.parentElement).toBe(anthropicStep?.parentElement);
      expect(searchStep?.parentElement?.querySelector("ul, li, section")).toBeNull();
      expect(screen.getAllByTestId("activity-step")).toHaveLength(3);
    }

    resetSubScenario();

    // Hosted X search as an explicit search activity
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

      expect(screen.getByLabelText("Searched X, nanobot oauth")).toBeInTheDocument();
      expect(screen.queryByText(/Completed X search/i)).not.toBeInTheDocument();
      expect(screen.getAllByTestId("activity-step")).toHaveLength(1);
    }

    resetSubScenario();

    // Redacts credentials from web search queries, titles, and links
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

      expect(screen.queryByText(/signed-secret|secret1234|url-secret/)).not.toBeInTheDocument();
      expect(screen.getByLabelText("Searched the web, release notes access_token=<redacted>")).toBeInTheDocument();
      expect(screen.getByText("Release <redacted>")).toBeInTheDocument();
      expect(screen.getByText("Release <redacted>").closest("a")).toHaveAttribute(
        "href",
        "https://example.com/release",
      );
    }

    resetSubScenario();

    // Persisted search start + error renders as one human-readable action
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

      expect(screen.getAllByTestId("activity-step")).toHaveLength(1);
      expect(screen.getByLabelText("Could not search LinkedIn, Evomap startup")).toBeInTheDocument();
      expect(screen.queryByText(/site:linkedin/i)).not.toBeInTheDocument();
      expect(screen.queryByText("Web research")).not.toBeInTheDocument();
    }
  });

  it("renders web fetch traces, plain-text progress, completed links, private target redaction, and excludes embeds", () => {
    // Public web fetch trace with site favicon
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
      const row = screen.getByText("auth0.com/blog/jwt-security-best-practices").closest(
        '[data-testid="activity-step"]',
      );
      expect(row).toHaveTextContent("Reading");
    }

    resetSubScenario();

    // Plain-text fetch progress with site favicon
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
      const row = screen.getByText("auth0.com/blog/jwt-security-best-practices").closest(
        '[data-testid="activity-step"]',
      );
      expect(row).toHaveTextContent("Reading");
    }

    resetSubScenario();

    // Completed fetch as one linked title and URL row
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

      const title = screen.getByText("Example documentation");
      const url = screen.getByText("example.com/docs");
      const row = title.closest('[data-testid="activity-step"]');
      expect(row).toContainElement(url);
      expect(title.closest("a")).toHaveAttribute("href", "https://example.com/docs");
      expect(screen.getAllByTestId("activity-step")).toHaveLength(1);
    }

    resetSubScenario();

    // Does not request favicons for private web fetch targets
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
      expect(screen.getByText("Reading Private address")).toBeInTheDocument();
      expect(screen.queryByText("http://localhost:3000/dashboard")).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Keeps tool event embeds out of the flat activity list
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

      expect(screen.queryByText("Web")).not.toBeInTheDocument();
      const row = screen.getByText("example.com").closest('[data-testid="activity-step"]');
      expect(row).toHaveTextContent("Read");
      expect(screen.queryByText(/Found image/i)).not.toBeInTheDocument();
      expect(screen.queryByRole("img", { name: "Homepage screenshot" })).not.toBeInTheDocument();
    }
  });

  it("presents generic tools, grouped internal searches, shell summaries, time checks, and redacts failures and secrets", () => {
    // Generic tool traces as one-line semantic actions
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

      openLiveActivity();
      expect(screen.getByText("Found files *.tsx")).toBeInTheDocument();
      expect(screen.getByText("Listed files memory")).toBeInTheDocument();
      expect(screen.getByText("Searching files “dream_cursor”")).toBeInTheDocument();
      expect(screen.queryByText("Technical details")).not.toBeInTheDocument();
      expect(document.querySelector("details")).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Groups repeated searches over internal tool results without exposing raw paths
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

      const run = screen.getByLabelText(/Reviewed sources.*2 files/).closest('[data-testid="activity-step"]');
      expect(run).toBeInTheDocument();
      expect(screen.queryByText(firstPath)).not.toBeInTheDocument();
      expect(screen.queryByText(secondPath)).not.toBeInTheDocument();
      expect(screen.queryByText(pattern)).not.toBeInTheDocument();
      expect(screen.queryByText(secondPattern)).not.toBeInTheDocument();
      expect(screen.queryByText("call_first-result.txt")).not.toBeInTheDocument();
      expect(screen.queryByText("call_second-result.txt")).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Surfaces generic tool failures without dumping their arguments or secrets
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

      const row = screen.getByText("Could not search files “needle”").closest(
        '[data-testid="activity-step"]',
      );
      expect(row).toBeInTheDocument();
      expect(row).not.toHaveAttribute("title");
      expect(screen.queryByText(/Permission denied/)).not.toBeInTheDocument();
      expect(screen.queryByText(/super-secret/)).not.toBeInTheDocument();
      expect(screen.queryByText(/sk-live-secret/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Authorization/)).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Redacts credentials from generic tool URL details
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
      expect(screen.getByText("Completed Download asset")).toBeInTheDocument();
      expect(screen.queryByText(/example\.com/)).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Summarizes long shell traces instead of dumping scripts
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

      expect(screen.getByLabelText("Ran command cat << 'EOF' | bash, script (6 lines)")).toBeInTheDocument();
      expect(screen.queryByText(/SECRET_TOKEN/)).not.toBeInTheDocument();
      expect(screen.queryByText(/for id in/)).not.toBeInTheDocument();
      expect(screen.queryByText(/^Done$/)).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Presents time checks as an intent instead of a raw command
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

      expect(screen.getByText("Checking time")).toBeInTheDocument();
      expect(screen.queryByText(/%Y-%m-%d/)).not.toBeInTheDocument();
      expect(screen.queryByText("Web")).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Does not expose tool inputs or credentials across CLI, MCP, and generic surfaces
    {
      const cliLine = 'run_cli_app({"name":"blender","args":["--token","xoxb-1234567890-secret","render"],"json":true})';
      const mcpLine = 'mcp_browserbase_browser_fill({"element":"Password","text":"mcp-private-value"})';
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
              createdAt: 1,
            },
            {
              id: "private-mcp",
              role: "tool",
              kind: "trace",
              content: mcpLine,
              traces: [mcpLine],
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
    // Image generation start -> end stays one activity line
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

      expect(screen.getByText("Generating image")).toBeInTheDocument();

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
      expect(screen.getByText("Generated image")).toBeInTheDocument();
      expect(screen.queryByRole("img", { name: "generated.png" })).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Image-generation failure remains visible without raw error or title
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

      expect(screen.getByText("Could not generate image")).toBeInTheDocument();
      const row = screen.getByText("Could not generate image").closest(
        '[data-testid="activity-step"]',
      );
      expect(row).toBeInTheDocument();
      expect(row).not.toHaveAttribute("title");
      expect(screen.queryByText("Image provider quota exceeded")).not.toBeInTheDocument();
    }

    resetSubScenario();

    // Missing evidence does not add a secondary evidence row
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

      expect(screen.queryByText("Vision")).not.toBeInTheDocument();
      expect(screen.getByText("Captured screenshot")).toBeInTheDocument();
      expect(screen.queryByText("missing.png")).not.toBeInTheDocument();
    }
  });
});
