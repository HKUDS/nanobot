import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { HighlightedCodeProps } from "@/components/HighlightedCode";

import { CodeBlock } from "@/components/CodeBlock";
import { ThemeProvider } from "@/hooks/useTheme";

const failures = vi.hoisted(() => new Set<string>());

// Test CodeBlock's controls and enhancement boundary here; token/DOM rendering has dedicated real-engine and browser coverage.
vi.mock("@/components/HighlightedCode", () => ({
  HighlightedCode: ({ code, language, viewportHighlight }: HighlightedCodeProps) => {
    if (failures.has(code)) throw new Error("Grammar download failed");
    return <pre data-testid="highlighted-code" data-language={language || "text"}
      style={{ overflow: viewportHighlight ? "visible" : "auto" }}><code data-code-text="">{code}</code></pre>;
  },
}));

describe("CodeBlock", () => {
  it("contains failed grammars, renders and copies large blocks, and keeps oversized previews minimal", async () => {
    const source = "; 中文 😀\r\n[server]\r\nhost=localhost\r\n";
    failures.add(source);
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { rerender } = render(<><textarea defaultValue="keep draft" /><CodeBlock code={source} language="ini" /></>);
      await waitFor(() => expect(warnings).toHaveBeenCalledWith("Code highlighting failed.", expect.any(Error)));
      expect(screen.getByTestId("plain-code-fallback").textContent).toBe(source);
      expect(screen.getByRole("textbox")).toHaveValue("keep draft");
      await user.click(screen.getByRole("button", { name: "Copy code" }));
      expect(writeText).toHaveBeenCalledWith(source);
      rerender(<><textarea defaultValue="keep draft" /><CodeBlock code={source + "; updated"} language="ini" /></>);
      expect((await screen.findByTestId("highlighted-code")).textContent).toBe(source + "; updated");
      expect(screen.getByRole("textbox")).toHaveValue("keep draft");
      cleanup();

      writeText.mockClear();
      const large = Array.from({ length: 1200 }, (_, i) => `const value${i} = ${i};`).join("\n");
      render(<CodeBlock code={large} language="typescript" showLineNumbers />);
      const code = await screen.findByTestId("highlighted-code");
      expect([...code.querySelectorAll("[data-code-text]")].map((node) => node.textContent).join("")).toBe(large);
      expect(screen.getAllByRole("button")).toHaveLength(1);
      await user.click(screen.getByRole("button", { name: "Copy code" }));
      expect(writeText).toHaveBeenCalledWith(large);
      cleanup();
    } finally {
      failures.clear();
      errors.mockRestore();
      warnings.mockRestore();
      Reflect.deleteProperty(navigator, "clipboard");
    }

    const longPlain = "x".repeat(23999) + "😀tail";
    render(<CodeBlock code={longPlain} highlight={false} />);
    expect(screen.getByTestId("plain-code-fallback").textContent).toBe(longPlain);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    cleanup();

    for (const [name, oversized] of [
      ["many lines", "x\n".repeat(60_000)],
      ["many short lines", "\n".repeat(2_000)],
      ["a minified line", "x".repeat(2_001) + "😀tail"],
    ] as const) {
      const { container } = render(<CodeBlock code={oversized} language="html" chrome="none"
        showLineNumbers wrapLongLines={false} viewportHighlight />);
      expect(screen.queryByTestId("highlighted-code"), name).not.toBeInTheDocument();
      expect(screen.getByTestId("plain-code-fallback").querySelector("code > span > span:last-child")?.textContent, name).toBe(oversized);
      expect(container.querySelectorAll("*").length, name).toBeLessThan(10);
      cleanup();
    }
  });

  it("paints large preview text before enhancing it, and cancels enhancement on unmount", async () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let next = 0;
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callbacks.set(++next, callback);
      return next;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { callbacks.delete(id); });
    const code = "const value = 1;\n".repeat(600);
    try {
      const { unmount } = render(<CodeBlock code={code} language="ts" chrome="none"
        showLineNumbers wrapLongLines={false} viewportHighlight />);
      expect(screen.getByTestId("plain-code-fallback")).toBeInTheDocument();
      expect(screen.queryByTestId("highlighted-code")).not.toBeInTheDocument();
      expect(screen.getByTestId("plain-code-fallback")).toHaveClass("overflow-visible");
      expect(screen.getByTestId("plain-code-fallback").parentElement).toHaveClass("overflow-visible");
      await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
      expect(screen.getByTestId("plain-code-fallback")).toBeInTheDocument();
      await act(async () => { callbacks.get(1)?.(0); });
      expect(screen.getByTestId("plain-code-fallback")).toBeInTheDocument();
      await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
      expect(screen.getByTestId("plain-code-fallback")).toBeInTheDocument();
      const selection = document.getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(screen.getByTestId("plain-code-fallback"));
      act(() => selection.addRange(range));
      await act(async () => { callbacks.get(2)?.(16); });
      expect(screen.getByTestId("plain-code-fallback")).toBeInTheDocument();
      await act(async () => { selection.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
      expect(await screen.findByTestId("highlighted-code")).toBeInTheDocument();
      expect(screen.getByTestId("highlighted-code")).toHaveStyle({ overflow: "visible" });
      unmount();
      expect(cancel).toHaveBeenCalledWith(2);
      const second = render(<CodeBlock code={code} language="ts" chrome="none"
        showLineNumbers wrapLongLines={false} viewportHighlight />);
      const pending = next;
      second.unmount();
      expect(callbacks.has(pending)).toBe(false);
    } finally {
      raf.mockRestore();
      cancel.mockRestore();
    }
  });

  it("renders plain code, chromeless previews, default language fallback, and normalized aliases", async () => {
    render(
      <ThemeProvider theme="dark">
        <CodeBlock language="ts" code="const value = 1;" highlight={false} />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId("highlighted-code")).not.toBeInTheDocument();
    expect(screen.getByText("const value = 1;")).toBeInTheDocument();
    expect(screen.queryByText("ts")).not.toBeInTheDocument();
    expect(screen.getByTestId("plain-code-fallback")).toHaveClass("text-foreground/90", "bg-transparent", "py-4", "pl-5", "pr-[var(--code-action-gutter,3.5rem)]");
    const container = screen.getByTestId("plain-code-fallback").closest(".not-prose");
    expect(container).toHaveClass("relative", "rounded-floating", "bg-secondary/70");
    expect(container).not.toHaveClass("border");
    expect(container).toHaveAttribute("data-language", "ts");
    const copyButton = screen.getByRole("button", { name: "Copy code" });
    expect(container).toContainElement(copyButton);
    expect(copyButton.parentElement).toHaveClass("absolute", "right-2.5", "top-2.5");
    expect(copyButton).toHaveClass("h-8", "w-8", "rounded-full");
    expect(copyButton).toHaveTextContent("");
    cleanup();

    render(
      <ThemeProvider theme="light">
        <CodeBlock language="html" code="<main />" chrome="none" highlight={false} showLineNumbers />
      </ThemeProvider>,
    );
    expect(screen.queryByText("html")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /copy/i })).not.toBeInTheDocument();
    expect(screen.getByText("1")).toBeInTheDocument();
    expect(screen.getByTestId("plain-code-fallback")).toHaveClass("bg-transparent");
    cleanup();

    render(
      <ThemeProvider theme="dark">
        <CodeBlock language={undefined} code="const value = 1;" />
      </ThemeProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("highlighted-code")).toBeInTheDocument();
    expect(screen.getByTestId("highlighted-code")).toHaveAttribute("data-language", "text");
    expect(screen.getByText("const value = 1;")).toBeInTheDocument();
    cleanup();

    render(
      <ThemeProvider theme="light">
        <CodeBlock language="html" code="<main />" />
      </ThemeProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("highlighted-code")).toHaveAttribute("data-language", "markup");
  });

  it("renders ANSI sequences, resets colors, and reads theme context without per-block observers", async () => {
    render(
      <ThemeProvider theme="dark">
        <CodeBlock language="ansi" code={"\x1b[32mPASS\x1b[0m <script>alert(1)</script>"} />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId("highlighted-code")).not.toBeInTheDocument();
    expect(screen.getByTestId("ansi-code")).toBeInTheDocument();
    expect(screen.getByTestId("ansi-code").closest(".not-prose")).toHaveAttribute("data-language", "ansi");
    expect(screen.queryByText("ansi")).not.toBeInTheDocument();
    expect(screen.getByText("PASS")).toHaveStyle({ color: "#86efac" });
    expect(screen.getByText("<script>alert(1)</script>")).toBeInTheDocument();
    expect(document.querySelector("script")).toBeNull();
    cleanup();

    render(
      <ThemeProvider theme="light">
        <CodeBlock language="text" code={"\x1b[38;2;35;209;139mtruecolor\x1b[0m"} />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId("highlighted-code")).not.toBeInTheDocument();
    expect(screen.getByText("truecolor")).toHaveStyle({ color: "rgb(35, 209, 139)" });
    cleanup();

    render(<CodeBlock language="ansi" code={"\x1b[31;47merror\x1b[0m normal"} />);
    expect(screen.getByText("error")).toHaveStyle({ color: "#cd3131", backgroundColor: "#e5e5e5" });
    expect(screen.getByText("normal")).not.toHaveAttribute("style");
    cleanup();

    const originalMutationObserver = globalThis.MutationObserver;
    const observer = vi.fn();
    class MockMutationObserver {
      constructor(callback: MutationCallback) { observer(callback); }
      observe = vi.fn();
      disconnect = vi.fn();
      takeRecords() { return []; }
    }
    vi.stubGlobal("MutationObserver", MockMutationObserver);
    try {
      const { rerender } = render(
        <ThemeProvider theme="dark">
          <CodeBlock language="ansi" code={"\x1b[32mPASS\x1b[0m"} />
        </ThemeProvider>,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText("PASS")).toHaveStyle({ color: "#86efac" });

      rerender(
        <ThemeProvider theme="light">
          <CodeBlock language="ansi" code={"\x1b[32mPASS\x1b[0m"} />
        </ThemeProvider>,
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByText("PASS")).toHaveStyle({ color: "#166534" });
      expect(observer).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal("MutationObserver", originalMutationObserver);
    }
  });

  it("copies ANSI output as clean text and falls back to textarea when Clipboard API is unavailable", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      render(
        <ThemeProvider theme="dark">
          <CodeBlock language="ansi" code={"\x1b[32mPASS\x1b[0m"} />
        </ThemeProvider>,
      );
      await user.click(screen.getByRole("button", { name: /copy/i }));
      expect(writeText).toHaveBeenCalledWith("PASS");
      cleanup();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }

    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    try {
      render(
        <ThemeProvider theme="dark">
          <CodeBlock language="ts" code="const value = 1;" highlight={false} />
        </ThemeProvider>,
      );
      await user.click(screen.getByRole("button", { name: /copy/i }));
      await waitFor(() => expect(execCommand).toHaveBeenCalledWith("copy"));
      expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
      Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("preserves ANSI SGR styles across line breaks, respects wrapLongLines, and backs the Copy button with an opaque surface", () => {
    render(
      <ThemeProvider theme="dark">
        <CodeBlock
          language="ansi"
          code={"\x1b[32mline one\nline two still green\n\x1b[0mline three plain"}
          showLineNumbers
          wrapLongLines
        />
      </ThemeProvider>,
    );

    const pre = screen.getByTestId("ansi-code");
    expect(pre).toHaveClass("whitespace-pre-wrap");
    expect(screen.getByText("line one")).toHaveStyle({ color: "#86efac" });
    expect(screen.getByText("line two still green")).toHaveStyle({ color: "#86efac" });
    expect(screen.getByText("line three plain")).not.toHaveAttribute("style");

    const copyButton = screen.getByRole("button", { name: "Copy code" });
    expect(copyButton.parentElement).toHaveClass("bg-secondary/95", "backdrop-blur-sm");
    cleanup();

    render(
      <ThemeProvider theme="dark">
        <CodeBlock
          language="ansi"
          code={"\x1b[31mvery long red line\nsecond red line\x1b[0m"}
          showLineNumbers
          wrapLongLines={false}
        />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("ansi-code")).toHaveClass("whitespace-pre");
    expect(screen.getByText("second red line")).toHaveStyle({ color: "#fca5a5" });
  });
});
