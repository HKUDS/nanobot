import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MessageBubble } from "@/components/MessageBubble";
import MarkdownTextRenderer from "@/components/MarkdownTextRenderer";
import { DiagramScope } from "@/components/markdown-diagrams/context";
import type { DiagramInput } from "@/components/markdown-diagrams/types";
import type { DiagramState } from "@/components/markdown-diagrams/runtime";
import { resetFontsReadyForTests } from "@/lib/fonts-ready";

const runtime = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/components/markdown-diagrams/runtime", () => ({ requestDiagram: runtime.request }));
const code = "flowchart LR\n开始 --> 完成";
const markdown = `Before the graph.\n\n\`\`\`mermaid\n${code}\n\`\`\`\n\nAfter the graph.`;
const jobs: {
  input: DiagramInput;
  signal: AbortSignal;
  publish: (state: DiagramState) => void;
  demand: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
}[] = [];
class VisibleObserver {
  constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
  observe() { this.callback([{ isIntersecting: true }]); }
  disconnect() {}
}
class SizeObserver {
  constructor(private callback: () => void) {}
  observe() { this.callback(); }
  disconnect() {}
}
beforeEach(() => {
  resetFontsReadyForTests();
  jobs.length = 0;
  runtime.request.mockImplementation((input: DiagramInput, signal: AbortSignal, publish: (state: DiagramState) => void) => {
    const demand = vi.fn();
    const retry = vi.fn();
    jobs.push({ input, signal, publish, demand, retry });
    return { setDemand: demand, setPalette: vi.fn(), retry, dispose: vi.fn() };
  });
  vi.stubGlobal("IntersectionObserver", VisibleObserver);
  vi.stubGlobal("ResizeObserver", SizeObserver);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(640);
});
afterEach(() => { resetFontsReadyForTests(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Mermaid message fences", () => {
  it.each(["```", "~~~~"])("renders when the %s fence closes and keeps the image as prose streams", async (delimiter) => {
    const start = `Before the graph.\n\n${delimiter}mermaid\n${code}\n`;
    const message = { id: "diagram", role: "assistant" as const, content: start + delimiter.slice(1), createdAt: 1, isStreaming: true };
    const view = render(<MessageBubble message={message} />);
    await waitFor(() => expect(view.container.querySelector(".markdown-content")).toBeInTheDocument());
    const tree = view.container.querySelector(".markdown-content");
    expect(runtime.request).not.toHaveBeenCalled();
    expect(view.container).toHaveTextContent("开始 --> 完成");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(view.container.querySelector('[aria-busy="true"]')).toHaveTextContent("开始 --> 完成");
    view.rerender(<MessageBubble message={{ ...message, content: start + delimiter }} />);
    await waitFor(() => expect(jobs).toHaveLength(1));
    expect(jobs[0].input.source).toBe(code);
    expect(view.container.querySelector(".markdown-content")).toBe(tree);
    act(() => jobs[0].publish({ kind: "ready", image: { url: "blob:completed-diagram", width: 200, height: 100, label: "A real diagram result" } }));
    expect(screen.getByRole("img", { name: "A real diagram result" })).toHaveAttribute("src", "blob:completed-diagram");
    expect(screen.getByRole("button", { name: "Enlarge diagram" })).not.toBeDisabled();
    expect(view.container).toHaveTextContent("Before the graph.");
    const content = `${start}${delimiter}\n\nAfter the graph.`;
    view.rerender(<MessageBubble message={{ ...message, content }} />);
    expect(view.container).toHaveTextContent("After the graph.");
    view.rerender(<MessageBubble message={{ ...message, content, isStreaming: false }} />);
    expect(screen.getByRole("img")).toHaveAttribute("src", "blob:completed-diagram");
    expect(jobs).toHaveLength(1);
  });

  it("keeps errors local, syncs active tab to source, surfaces inline load retry, and reflects copied feedback", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    try {
      render(<MarkdownTextRenderer>{markdown}</MarkdownTextRenderer>);
      await waitFor(() => expect(jobs).toHaveLength(1));
      act(() => jobs[0].publish({ kind: "failed", reason: "syntax" }));
      expect(screen.getByRole("status")).toHaveTextContent("Check the diagram syntax");
      expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("button", { name: "Diagram" })).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByRole("button", { name: "Diagram" })).toBeDisabled();
      expect(screen.getByTestId("plain-code-fallback")).toHaveTextContent("开始 --> 完成");
      expect(screen.getByText("After the graph.")).toBeInTheDocument();

      const copyButton = screen.getByRole("button", { name: "Copy source" });
      fireEvent.click(copyButton);
      await waitFor(() => expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument());
      expect(writeText).toHaveBeenCalledWith(code);

      // Load failure renders touch-reachable inline message and Retry button instead of a hover-only tooltip.
      act(() => jobs[0].publish({ kind: "failed", reason: "load" }));
      expect(screen.getByRole("status")).toHaveTextContent("Couldn't load the diagram renderer. Try again.");
      expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(jobs[0].retry).toHaveBeenCalledOnce();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("shows a loading status when re-rendering a reserved box and focuses the enlarge viewport for immediate keyboard zoom", async () => {
    render(<MarkdownTextRenderer>{markdown}</MarkdownTextRenderer>);
    await waitFor(() => expect(jobs).toHaveLength(1));
    act(() => jobs[0].publish({ kind: "ready", image: { url: "blob:diagram", width: 320, height: 180, label: "Flowchart" } }));

    // Re-entering waiting after a previous render keeps reserved height with an accessible loading status.
    act(() => jobs[0].publish({ kind: "waiting" }));
    expect(screen.getByRole("status")).toHaveTextContent("Loading preview");

    act(() => jobs[0].publish({ kind: "ready", image: { url: "blob:diagram-2", width: 320, height: 180, label: "Flowchart" } }));
    fireEvent.click(screen.getByRole("button", { name: "Enlarge diagram" }));

    const dialog = screen.getByRole("dialog");
    const viewport = within(dialog).getByTestId("image-viewport");
    await waitFor(() => expect(viewport).toHaveFocus());

    // Zoom shortcuts work immediately on the focused viewport and also when focus moves to dialog controls.
    fireEvent.keyDown(viewport, { key: "+" });
    expect(within(dialog).getByRole("button", { name: "Fit image" })).toHaveTextContent("150%");

    const zoomIn = within(dialog).getByRole("button", { name: "Zoom in" });
    zoomIn.focus();
    fireEvent.keyDown(zoomIn, { key: "+" });
    expect(within(dialog).getByRole("button", { name: "Fit image" })).toHaveTextContent("225%");
    fireEvent.keyDown(zoomIn, { key: "0" });
    expect(within(dialog).getByRole("button", { name: "Fit image" })).toHaveTextContent("100%");
  });

  it("keeps a chosen source view and cancels resources when the conversation identity changes", async () => {
    const view = render(<DiagramScope identity="first"><MarkdownTextRenderer>{markdown}</MarkdownTextRenderer></DiagramScope>);
    await waitFor(() => expect(jobs).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(jobs[0].demand).toHaveBeenLastCalledWith("none");
    view.rerender(<DiagramScope identity="second"><MarkdownTextRenderer>{markdown}</MarkdownTextRenderer></DiagramScope>);
    await waitFor(() => expect(jobs).toHaveLength(2));
    expect(jobs[0].signal.aborted).toBe(true);
    expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");
    expect(jobs[1].demand).toHaveBeenLastCalledWith("none");
  });

  it("reads document.fonts.ready at most once across multiple mounted diagrams", async () => {
    const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");
    const readyGetter = vi.fn(() => Promise.resolve());
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        status: "loading",
        get ready() {
          return readyGetter();
        },
      },
    });
    try {
      const first = render(
        <div>
          <MarkdownTextRenderer>{markdown}</MarkdownTextRenderer>
          <MarkdownTextRenderer>{markdown}</MarkdownTextRenderer>
        </div>,
      );
      await waitFor(() => expect(jobs).toHaveLength(2));
      expect(readyGetter).toHaveBeenCalledTimes(1);
      first.unmount();

      const second = render(<MarkdownTextRenderer>{markdown}</MarkdownTextRenderer>);
      await waitFor(() => expect(jobs).toHaveLength(3));
      expect(readyGetter).toHaveBeenCalledTimes(1);
      second.unmount();
    } finally {
      if (originalFonts) Object.defineProperty(document, "fonts", originalFonts);
    }
  });
});
