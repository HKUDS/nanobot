import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FilePreviewPanel } from "@/components/FilePreviewPanel";
import { preloadMarkdownText } from "@/components/MarkdownText";
import { CodeBlock } from "@/components/CodeBlock";
import { PreviewPane } from "@/components/PreviewPane";
import { FilePreviewStore, useFilePreviewState } from "@/hooks/useFilePreviewState";
import { setAppLanguage } from "@/i18n";
import { fetchFilePreview } from "@/lib/api";
import { createFilePreviewResource } from "@/lib/file-preview-resource";
import { DEFAULT_LOCAL_PREFS, LOCAL_PREFS_STORAGE_KEY, writeLocalPreferences } from "@/lib/local-preferences";

vi.mock("@/components/CodeBlock", () => ({
  CodeBlock: vi.fn(({
    code,
    language,
    highlight,
    wrapLongLines,
  }: {
    code: string;
    language?: string;
    highlight?: boolean;
    wrapLongLines?: boolean;
  }) => (
    <pre
      data-testid="mock-code-block"
      data-language={language}
      data-highlight={String(highlight)}
      data-wrap={String(wrapLongLines)}
    >
      {code}
    </pre>
  )),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchFilePreview: vi.fn(),
  };
});

describe("FilePreviewPanel", () => {
  beforeAll(preloadMarkdownText);

  async function resetScenario() {
    cleanup();
    localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY);
    await setAppLanguage("en");
    vi.mocked(fetchFilePreview).mockReset();
    vi.mocked(CodeBlock).mockClear();
  }

  beforeEach(resetScenario);
  afterEach(cleanup);

  it.each(["video", "download"] as const)("opens a signed %s preview and keeps the original download name", async kind => {
    const name = kind === "video" ? "Demo clip.mp4" : "Source files.zip";
    const url = "/api/media/signature/payload";
    const resource = createFilePreviewResource(async path => ({
      path, display_path: `results/${name}`, project_path: "/workspace", size: 1024, kind, url,
    }));
    render(<FilePreviewPanel sessionKey="websocket:a" path={name} token="test" loadPreview={resource.load} />);
    const link = await screen.findByRole("link", { name: `Download ${name}` });
    expect(link).toHaveAttribute("href", url);
    expect(link).toHaveAttribute("download", name);
    const player = screen.getByTestId("file-preview-panel").querySelector("video");
    if (kind === "video") {
      expect(player).toHaveAttribute("src", url);
      expect(player).toHaveAttribute("controls");
      expect(player).toHaveAttribute("playsinline");
      fireEvent.error(player!);
      expect(link).toBeVisible();
    } else {
      expect(player).toBeNull();
    }
  });

  it("renders raster previews, handles decoding failure, opens the zoomable viewer, and preserves zoom across token renewal", async () => {
    const dataUrl = "data:image/png;base64,example";
    const imagePayload = {
      kind: "image" as const,
      path: "/workspace/chart.png",
      display_path: "chart.png",
      project_path: "/workspace",
      size: 42,
      mime_type: "image/png",
      data_url: dataUrl,
    };

    vi.mocked(fetchFilePreview).mockResolvedValue(imagePayload);
    render(<FilePreviewPanel sessionKey="websocket:a" path="chart.png" token="test" />);
    const img = await screen.findByRole("img", { name: "chart.png" });
    expect(img).toHaveAttribute("src", dataUrl);
    expect(screen.queryByTestId("mock-code-block")).not.toBeInTheDocument();
    fireEvent.error(img);
    expect(await screen.findByText("Could not preview this file.")).toBeInTheDocument();

    await resetScenario();

    vi.mocked(fetchFilePreview).mockResolvedValue(imagePayload);
    render(<FilePreviewPanel sessionKey="websocket:a" path="chart.png" token="test" />);
    const trigger = await screen.findByRole("button", { name: "View image: chart.png" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("img", { name: "chart.png" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Zoom in" }));
    expect(within(dialog).getByRole("button", { name: "Fit image" })).toHaveTextContent("150%");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.getByTestId("file-preview-panel")).toBeInTheDocument();
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);

    await resetScenario();

    vi.mocked(fetchFilePreview).mockResolvedValue(imagePayload);
    const view = (token: string, path = "chart.png") =>
      <FilePreviewPanel sessionKey="websocket:a" path={path} token={token} />;
    const { rerender } = render(view("old"));
    fireEvent.click(await screen.findByRole("button", { name: "View image: chart.png" }));
    const openDialog = screen.getByRole("dialog");
    fireEvent.click(within(openDialog).getByRole("button", { name: "Zoom in" }));
    rerender(view("renewed"));
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBe(openDialog);
    expect(within(openDialog).getByRole("button", { name: "Fit image" })).toHaveTextContent("150%");
    rerender(view("renewed", "second.png"));
    await waitFor(() => expect(fetchFilePreview).toHaveBeenLastCalledWith("renewed", "websocket:a", "second.png"));
  });

  it("renders code without duplicate chrome, ignores stale session responses, and handles cached preview revalidation", async () => {
    vi.mocked(fetchFilePreview).mockResolvedValue({
      path: "/Users/hr/workspace/quicksort.py",
      display_path: "quicksort.py",
      project_path: "/Users/hr/workspace",
      size: 11,
      language: "python",
      content: "print('ok')",
      truncated: false,
    });
    render(<FilePreviewPanel sessionKey="websocket:chat-1" path="quicksort.py" token="tok" />);
    const codeBlock = await screen.findByTestId("mock-code-block");
    expect(codeBlock).toHaveTextContent("print('ok')");
    expect(codeBlock).toHaveAttribute("data-language", "python");
    expect(codeBlock).toHaveAttribute("data-highlight", "true");
    expect(screen.queryByText("quicksort.py")).not.toBeInTheDocument();

    await resetScenario();

    const resolvePath = vi.fn();
    let resolveFirst!: (payload: import("@/lib/types").FilePreviewPayload) => void;
    vi.mocked(fetchFilePreview).mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
    const sessionPayload = {
      path: "/workspace/b.txt", display_path: "b.txt", project_path: "/workspace",
      language: "text", content: "session B", truncated: false, size: 9,
    };
    vi.mocked(fetchFilePreview).mockResolvedValueOnce(sessionPayload);
    const sessionView = (key: string) => (
      <FilePreviewPanel key={key} sessionKey={key} path="notes.txt" token="test" onResolvePath={resolvePath} />
    );
    const sessionRender = render(sessionView("a"));
    sessionRender.rerender(sessionView("b"));
    await screen.findByText("session B");
    await act(async () => resolveFirst({ ...sessionPayload, content: "session A" }));
    expect(screen.queryByText("session A")).not.toBeInTheDocument();
    expect(resolvePath).toHaveBeenCalledOnce();
    expect(resolvePath).toHaveBeenCalledWith("notes.txt", "/workspace/b.txt");

    await resetScenario();

    const cached = {
      path: "notes.txt", display_path: "notes.txt", project_path: "/workspace",
      size: 6, language: "text", content: "Cached", truncated: false,
    };

    let resolveCached!: (payload: typeof cached) => void;
    const loadRevalidate = vi.fn(() => new Promise<typeof cached>((r) => { resolveCached = r; }));
    const cacheView = (initialPreview?: typeof cached) => (
      <FilePreviewPanel sessionKey="a" path="notes.txt" token="test" loadPreview={loadRevalidate} initialPreview={initialPreview} />
    );
    const cacheRender = render(cacheView(cached));
    expect(screen.getByTestId("mock-code-block")).toHaveTextContent("Cached");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await act(async () => resolveCached({ ...cached, content: "Updated" }));
    expect(screen.getByTestId("mock-code-block")).toHaveTextContent("Updated");
    cacheRender.rerender(cacheView());
    expect(screen.getByTestId("mock-code-block")).toHaveTextContent("Updated");
    expect(loadRevalidate).toHaveBeenCalledTimes(1);

    await resetScenario();

    render(
      <FilePreviewPanel
        sessionKey="a"
        path="notes.txt"
        token="test"
        initialPreview={cached}
        loadPreview={vi.fn().mockRejectedValue(new Error("Forbidden"))}
      />,
    );
    await screen.findByText("Could not preview this file.");
    expect(screen.queryByText("Cached")).not.toBeInTheDocument();

    await resetScenario();

    const loadSame = vi.fn().mockResolvedValue(cached);
    render(<FilePreviewPanel sessionKey="a" path="notes.txt" token="test" initialPreview={cached} loadPreview={loadSame} />);
    await act(async () => { await Promise.resolve(); });
    expect(loadSame).toHaveBeenCalledOnce();
    expect(CodeBlock).toHaveBeenCalledOnce();
  });

  it("handles Markdown preview/source toggling, locale chrome updates, truncation notices, and display resets", async () => {
    vi.mocked(fetchFilePreview).mockResolvedValue({
      path: "/workspace/notes.md",
      display_path: "notes.md",
      project_path: "/workspace",
      size: 7,
      language: "markdown",
      content: "# Notes",
      truncated: false,
    });
    render(<FilePreviewPanel sessionKey="websocket:chat-1" path="notes.md" token="tok" />);
    await screen.findByRole("heading", { name: "Notes" });
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);
    await act(async () => { await setAppLanguage("zh-CN"); });
    expect(screen.getByRole("heading", { name: "Notes" })).toBeVisible();
    expect(screen.getByRole("button", { name: "原文" })).toBeInTheDocument();
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);

    await resetScenario();

    const content = "# Report\n\n**Done**\n\n| Item | Status |\n| --- | --- |\n| Copy | OK |\n";
    vi.mocked(fetchFilePreview).mockResolvedValue({
      path: "/workspace/REPORT.md", display_path: "REPORT.md",
      project_path: "/workspace", size: new TextEncoder().encode(content).byteLength,
      language: "markdown", content, truncated: true,
    });
    render(<FilePreviewPanel sessionKey="a" path="REPORT.md" token="test" />);
    await screen.findByRole("heading", { name: "Report" });
    expect(screen.getByRole("table")).toHaveTextContent("CopyOK");
    const notice = "Preview is truncated because this file is large.";
    expect(screen.getByText(notice)).toBeInTheDocument();
    const previewBtn = screen.getByRole("button", { name: "Preview" });
    const source = screen.getByRole("button", { name: "Source" });
    expect(previewBtn).toHaveAttribute("aria-pressed", "true");
    expect(source).toHaveAttribute("aria-pressed", "false");
    source.focus();
    fireEvent.click(source);
    expect(source).toHaveFocus();
    expect(source).toHaveAttribute("aria-pressed", "true");
    expect(previewBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("mock-code-block").textContent).toBe(content);
    expect(CodeBlock).toHaveBeenLastCalledWith(expect.objectContaining({
      code: content, chrome: "none", showLineNumbers: true, wrapLongLines: true, viewportHighlight: true,
    }), expect.anything());
    act(() => { writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, codeWrap: false }); });
    expect(screen.getByTestId("mock-code-block")).toHaveAttribute("data-wrap", "false");
    expect(screen.getByText(notice)).toBeInTheDocument();
    fireEvent.click(previewBtn);
    await screen.findByRole("heading", { name: "Report" });
    expect(previewBtn).toHaveAttribute("aria-pressed", "true");
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      const copyButton = screen.getByTestId("file-preview-copy");
      expect(copyButton).toHaveAccessibleName("Copy file");
      fireEvent.click(copyButton);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(content));
      expect(copyButton).toHaveAccessibleName("Copied");
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }

    await resetScenario();

    const notesPayload = {
      path: "/workspace/notes.md", display_path: "notes.md", language: "markdown",
      project_path: "/workspace", size: 7, content: "# Notes", truncated: false,
    };
    vi.mocked(fetchFilePreview).mockResolvedValue(notesPayload);
    const view = (path: string, sessionKey = "a", token = "old") =>
      <FilePreviewPanel sessionKey={sessionKey} path={path} token={token} />;
    const { rerender } = render(view("notes.md"));
    await screen.findByRole("heading", { name: "Notes" });
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    rerender(view("notes.md", "a", "new"));
    expect(screen.getByRole("button", { name: "Preview" })).toBeVisible();
    expect(screen.getByTestId("mock-code-block")).toHaveTextContent("# Notes");
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);
    rerender(view("other.md"));
    await screen.findByRole("heading", { name: "Notes" });
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    rerender(view("other.md", "b"));
    await screen.findByRole("heading", { name: "Notes" });
    expect(fetchFilePreview).toHaveBeenCalledTimes(3);
  });

  it("navigates relative Markdown links across deduplicated tabs and keeps unsafe document resources inert", async () => {
    const report = "# Report\n\n[Details](./details.md)\n";
    vi.mocked(fetchFilePreview).mockImplementation(async (_token, _session, path) => {
      const details = path.endsWith("details.md");
      const name = details ? "details.md" : "REPORT.md";
      const content = details ? "# Details\n\n[Return](./REPORT.md)\n" : report;
      return {
        path: `/workspace/reports/${name}`, display_path: `reports/${name}`,
        project_path: "/workspace", size: new TextEncoder().encode(content).byteLength,
        language: "markdown", content, truncated: false,
      };
    });
    const store = new FilePreviewStore();
    const resource = createFilePreviewResource((path) => fetchFilePreview("test", "a", path));
    store.open("a", "reports/REPORT.md");
    function View() {
      const { state, openFile, resolveFile, selectTab, closeTab, close } = useFilePreviewState("a", store);
      const active = state.tabs.find((tab) => tab.id === state.activeId)!;
      return (
        <PreviewPane
          tabs={state.tabs}
          activeId={active.id}
          width={544}
          isClosing={false}
          onSelect={selectTab}
          onCloseTab={closeTab}
          onClose={close}
          onResizeStart={() => {}}
        >
          <FilePreviewPanel
            key={active.id}
            sessionKey="a"
            path={active.value}
            token="test"
            loadPreview={resource.load}
            initialPreview={resource.peek(active.value)}
            onOpenFilePreview={openFile}
            onResolvePath={resolveFile}
          />
        </PreviewPane>
      );
    }
    render(<View />);
    await screen.findByRole("heading", { name: "Report" });
    fireEvent.click(screen.getByRole("button", { name: "/workspace/reports/./details.md" }));
    await screen.findByRole("heading", { name: "Details" });
    fireEvent.click(screen.getByRole("button", { name: "/workspace/reports/./REPORT.md" }));
    await screen.findByRole("heading", { name: "Report" });
    expect(screen.getAllByRole("tab", { name: "REPORT.md" })).toHaveLength(1);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "REPORT.md" })).toHaveAttribute("aria-selected", "true");
    expect(fetchFilePreview).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(screen.getByTestId("mock-code-block").textContent).toBe(report);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await screen.findByRole("heading", { name: "Report" });
    expect(fetchFilePreview).toHaveBeenCalledTimes(3);

    await resetScenario();

    const open = vi.fn();
    const content = [
      "# Report", "[Local](../notes%20one.md)", "![Chart](https://example.com/chart.png)",
      "- Reference — [Website](https://example.com)", "[Section](#details)", "[Chat](#/chat/websocket:other)",
      "[Unsafe](javascript:alert(1))", '<img src="https://example.com/raw.png" onerror="alert(1)">',
      '<iframe src="https://example.com/frame"></iframe>', "<script>alert(1)</script>",
      "`skills/cron/SKILL.md`", "<CustomComponent />",
    ].join("\n\n");
    vi.mocked(fetchFilePreview).mockResolvedValue({
      path: "/workspace/reports/REPORT.mdx", display_path: "reports/REPORT.mdx",
      project_path: "/workspace", size: new TextEncoder().encode(content).byteLength,
      language: "markdown", truncated: false, content,
    });
    const { container } = render(
      <FilePreviewPanel sessionKey="a" path="reports/REPORT.mdx" token="test" onOpenFilePreview={open} />,
    );
    await screen.findByRole("heading", { name: "Report" });
    expect(container.querySelector("img, iframe, script, video, audio")).toBeNull();
    expect(screen.getByRole("link", { name: "Chart" })).toHaveAttribute("href", "https://example.com/chart.png");
    expect(screen.getByRole("link", { name: "Website" })).toHaveAttribute("rel", "noreferrer noopener");
    expect(screen.queryByRole("link", { name: /Section|Chat|Unsafe/ })).not.toBeInTheDocument();
    expect(container.querySelector("code")?.textContent).toBe("skills/cron/SKILL.md");
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "/workspace/reports/../notes one.md" }));
    expect(open).toHaveBeenCalledWith("/workspace/reports/../notes one.md");
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);
  });

  it("renders alert semantics with a working Retry action on preview load failure and constrains tall images within viewport height", async () => {
    vi.mocked(fetchFilePreview)
      .mockRejectedValueOnce(new Error("Temporary failure"))
      .mockResolvedValueOnce({
        kind: "image",
        path: "/workspace/tall.png",
        display_path: "tall.png",
        project_path: "/workspace",
        size: 1024,
        mime_type: "image/png",
        data_url: "data:image/png;base64,tall",
      });

    render(<FilePreviewPanel sessionKey="a" path="tall.png" token="test" />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not preview this file.");

    const retryButton = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryButton);

    const img = await screen.findByRole("img", { name: "tall.png" });
    expect(fetchFilePreview).toHaveBeenCalledTimes(2);
    expect(img).toHaveClass("max-h-full", "max-w-full", "object-contain");
    const triggerButton = img.closest("button");
    expect(triggerButton).toHaveClass("h-full", "max-h-full", "max-w-full");
    const scroller = screen.getByTestId("file-preview-panel").querySelector("[data-file-preview-scroll]");
    expect(scroller?.firstElementChild).toHaveClass("flex", "h-full", "min-h-full", "flex-col");
  });
});
