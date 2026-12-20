import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { FilePreviewAvailabilityProvider } from "@/components/FilePreviewAvailabilityContext";
import MarkdownTextRenderer from "@/components/MarkdownTextRenderer";
import dollarRefsFixture from "@/tests/fixtures/markdown-dollar-refs.md?raw";

// Exercise the asynchronous math boundary once, then test the loaded grammar cases.
beforeAll(async () => {
  const view = render(<MarkdownTextRenderer>{"$$x^2$$"}</MarkdownTextRenderer>);
  await waitFor(() => expect(view.container.querySelector(".katex")).toBeInTheDocument());
  view.unmount();
});

describe("MarkdownTextRenderer", () => {
  it("renders safe links and WebUI session references while blocking active URL protocols", () => {
    render(<MarkdownTextRenderer>[local server](http://127.0.0.1:7891/)</MarkdownTextRenderer>);
    const localLink = screen.getByRole("link", { name: "local server" });
    expect(localLink).toHaveAttribute("href", "http://127.0.0.1:7891/");
    expect(localLink).toHaveClass("text-content-link");
    cleanup();

    for (const prefix of ["#session/", "#/chat/"]) {
      render(
        <MarkdownTextRenderer>
          {`We discussed this in [收费设计](${prefix}websocket%3Apricing).`}
        </MarkdownTextRenderer>,
      );
      const link = screen.getByRole("link", { name: "收费设计" });
      expect(link, prefix).toHaveAttribute("href", "#/chat/websocket%3Apricing");
      expect(link, prefix).not.toHaveAttribute("target");
      expect(link.getAttribute("style"), prefix).toContain(
        "text-decoration-color: var(--inline-reference-highlight)",
      );
      expect(link.firstElementChild?.getAttribute("style"), prefix).toContain(
        "color: var(--inline-reference-highlight)",
      );
      cleanup();
    }

    render(
      <MarkdownTextRenderer>
        {"[Saved topic](#session/telegram%3A123%3Atopic%3A5) and [transport alias](#session/channel.dG9waWM)"}
      </MarkdownTextRenderer>,
    );
    expect(screen.getByRole("link", { name: "Saved topic" })).toHaveAttribute("href", "#/chat/telegram%3A123%3Atopic%3A5");
    expect(screen.getByText(/transport alias/).closest("a")).toBeNull();
    cleanup();

    const activeUrls = render(
      <MarkdownTextRenderer>
        {[
          "[JavaScript](javascript:alert(1))",
          "[Data](data:text/html,<script>alert(1)</script>)",
          "![Unsafe image](javascript:alert(2))",
        ].join(" ")}
      </MarkdownTextRenderer>,
    );
    expect(activeUrls.container).toHaveTextContent("JavaScript Data");
    expect(activeUrls.container.querySelector("a")).toBeNull();
    expect(activeUrls.container.querySelector("img")).toBeNull();
    cleanup();

    const unsafePreviewList = render(
      <MarkdownTextRenderer>
        {[
          "- Unsafe script title",
          "  [javascript:alert(1)](javascript:alert(1))",
          "- Unsafe data title",
          "  [data:text/html,alert](data:text/html,alert)",
        ].join("\n")}
      </MarkdownTextRenderer>,
    );
    expect(unsafePreviewList.container.querySelectorAll("li")).toHaveLength(2);
    expect(unsafePreviewList.container.querySelector("li.list-none, a, img")).toBeNull();
    expect(unsafePreviewList.container).toHaveTextContent("javascript:alert(1)");
    expect(unsafePreviewList.container).toHaveTextContent("data:text/html,alert");
    cleanup();

    render(
      <MarkdownTextRenderer>
        {[
          "[HTTPS](https://example.com)",
          "[Mail](mailto:hello@example.com)",
          "[Relative](/docs/getting-started)",
          "[Fragment](#install)",
        ].join(" ")}
      </MarkdownTextRenderer>,
    );
    expect(screen.getByRole("link", { name: "HTTPS" })).toHaveAttribute("href", "https://example.com");
    expect(screen.getByRole("link", { name: "HTTPS" })).toHaveAttribute("target", "_blank");
    expect(screen.getByRole("link", { name: "Mail" })).toHaveAttribute("href", "mailto:hello@example.com");
    expect(screen.getByRole("link", { name: "Mail" })).not.toHaveAttribute("target");
    expect(screen.getByRole("link", { name: "Relative" })).toHaveAttribute("href", "/docs/getting-started");
    expect(screen.getByRole("link", { name: "Relative" })).toHaveAttribute("target", "_blank");
    expect(screen.getByRole("link", { name: "Fragment" })).toHaveAttribute("href", "#install");
    expect(screen.getByRole("link", { name: "Fragment" })).not.toHaveAttribute("target");
  });

  it("handles file preview references, availability probes, inferred text, and non-file/glob boundaries", async () => {
    const onOpenFilePreview = vi.fn();
    render(
      <MarkdownTextRenderer onOpenFilePreview={onOpenFilePreview}>
        {"Edited [hook.py](/Users/test/project/nanobot/agent/hook.py:12)"}
      </MarkdownTextRenderer>,
    );
    const localRef = screen.getByTestId("inline-file-path");
    expect(localRef).toHaveTextContent("hook.py");
    expect(localRef).toHaveAttribute("aria-label", "/Users/test/project/nanobot/agent/hook.py");
    fireEvent.click(localRef);
    expect(onOpenFilePreview).toHaveBeenCalledWith("/Users/test/project/nanobot/agent/hook.py");
    cleanup();

    for (const { kind, markdown, path, label } of [
      { kind: "inferred", markdown: "Future file: `notes/missing.md`", path: "notes/missing.md", label: "notes/missing.md" },
      { kind: "explicit", markdown: "[Future report](notes/missing.md)", path: "notes/missing.md", label: "Future report" },
      { kind: "malformed explicit", markdown: "[Python code](／home/example/workspace/model_check.py)", path: "／home/example/workspace/model_check.py", label: "Python code" },
    ]) {
      onOpenFilePreview.mockReset();
      const resolve = vi.fn().mockResolvedValue(false);
      render(
        <FilePreviewAvailabilityProvider resolve={resolve}>
          <MarkdownTextRenderer onOpenFilePreview={onOpenFilePreview}>
            {markdown}
          </MarkdownTextRenderer>
        </FilePreviewAvailabilityProvider>,
      );
      const reference = screen.getByTestId("inline-file-path");
      expect(reference, kind).toHaveTextContent(label);
      expect(reference, kind).not.toHaveAttribute("role");
      expect(reference, kind).toHaveClass("text-muted-foreground");
      await waitFor(() => expect(resolve).toHaveBeenCalledWith(path));
      expect(reference, kind).not.toHaveAttribute("role");
      expect(reference, kind).not.toHaveAttribute("tabindex");
      fireEvent.click(reference);
      expect(onOpenFilePreview, kind).not.toHaveBeenCalled();
      cleanup();
    }

    for (const kind of ["inferred", "explicit"] as const) {
      onOpenFilePreview.mockReset();
      let rejectAvailability!: (reason?: unknown) => void;
      const resolve = vi.fn(() => new Promise<boolean>((_resolve, reject) => {
        rejectAvailability = reject;
      }));
      render(
        <FilePreviewAvailabilityProvider resolve={resolve}>
          <MarkdownTextRenderer onOpenFilePreview={onOpenFilePreview}>
            {kind === "inferred" ? "Unreadable file: `notes/locked.md`" : "[Unreadable report](notes/locked.md)"}
          </MarkdownTextRenderer>
        </FilePreviewAvailabilityProvider>,
      );
      const reference = screen.getByTestId("inline-file-path");
      await waitFor(() => expect(resolve).toHaveBeenCalledWith("notes/locked.md"));
      await act(async () => {
        rejectAvailability(new Error("probe failed"));
        await Promise.resolve();
      });
      expect(reference, kind).not.toHaveAttribute("role");
      expect(reference, kind).not.toHaveAttribute("tabindex");
      expect(reference.textContent, kind).toBe(kind === "inferred" ? "notes/locked.md" : "Unreadable report");
      fireEvent.click(reference);
      expect(onOpenFilePreview, kind).not.toHaveBeenCalled();
      cleanup();
    }

    for (const kind of ["inferred", "explicit"] as const) {
      onOpenFilePreview.mockReset();
      let resolveAvailability!: (available: boolean) => void;
      const resolve = vi.fn(() => new Promise<boolean>((settle) => {
        resolveAvailability = settle;
      }));
      render(
        <FilePreviewAvailabilityProvider resolve={resolve}>
          <MarkdownTextRenderer onOpenFilePreview={onOpenFilePreview}>
            {kind === "inferred" ? "Existing file: `notes/ready.md`" : "[Existing report](notes/ready.md)"}
          </MarkdownTextRenderer>
        </FilePreviewAvailabilityProvider>,
      );
      const reference = screen.getByTestId("inline-file-path");
      expect(reference, kind).not.toHaveAttribute("role");
      expect(reference, kind).toHaveClass("text-muted-foreground");
      const label = kind === "inferred" ? "notes/ready.md" : "Existing report";
      expect(reference.textContent, kind).toBe(label);
      await waitFor(() => expect(resolve).toHaveBeenCalledWith("notes/ready.md"));
      await act(async () => resolveAvailability(true));
      await waitFor(() => expect(reference).toHaveAttribute("role", "button"));
      expect(reference, kind).toHaveAttribute("tabindex", "0");
      expect(reference.textContent, kind).toBe(label);
      fireEvent.click(reference);
      expect(onOpenFilePreview, kind).toHaveBeenCalledWith("notes/ready.md");
      cleanup();
    }

    for (const text of [
      "pytest tests/test_agent.py",
      "这是一段说明文字，最后引用 /tmp/sample.txt",
      String.raw`C:\Users\reader\My Docs\report.md`,
      "cat  \t~/My Docs/report.md",
    ]) {
      const { container } = render(<MarkdownTextRenderer>{`Before \`${text}\` after.`}</MarkdownTextRenderer>);
      expect(screen.getByTestId("inline-file-path").textContent, text).toBe(text);
      expect(container.querySelector("p")?.textContent, text).toBe(`Before ${text} after.`);
      cleanup();
    }

    onOpenFilePreview.mockReset();
    const longPath = `${"segment/".repeat(20)}report.md`;
    render(<MarkdownTextRenderer onOpenFilePreview={onOpenFilePreview}>{`Open \`${longPath}\`.`}</MarkdownTextRenderer>);
    const longRef = screen.getByTestId("inline-file-path");
    expect(longRef.textContent).toBe(longPath);
    expect(longRef).toHaveAttribute("aria-label", longPath);
    fireEvent.click(longRef);
    expect(onOpenFilePreview).toHaveBeenCalledWith(longPath);
    cleanup();

    render(
      <MarkdownTextRenderer onOpenFilePreview={onOpenFilePreview}>
        {"Download [index.html](/api/media/sig/html)"}
      </MarkdownTextRenderer>,
    );
    expect(screen.queryByTestId("inline-file-path")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "index.html" })).toHaveAttribute("href", "/api/media/sig/html");
    cleanup();

    const globLink = render(
      <MarkdownTextRenderer onOpenFilePreview={onOpenFilePreview}>
        {"原始对话通常还在 [*.json](*.json)。"}
      </MarkdownTextRenderer>,
    );
    expect(screen.queryByTestId("inline-file-path")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "*.json" })).not.toBeInTheDocument();
    expect(globLink.container).toHaveTextContent("*.json");
    cleanup();

    render(<MarkdownTextRenderer>{"检查 `src/**/*.json`。"}</MarkdownTextRenderer>);
    expect(screen.queryByTestId("inline-file-path")).not.toBeInTheDocument();
    expect(screen.getByText("src/**/*.json").tagName).toBe("CODE");
  });

  it("preserves inline code layout, whitespace, and fenced code blocks", () => {
    for (const length of [120, 121, 260]) {
      const text = "x".repeat(length);
      const { container } = render(<MarkdownTextRenderer>{`Before \`${text}\` after.`}</MarkdownTextRenderer>);
      const code = container.querySelector("code");
      expect(code, `length=${length}`).toHaveClass(length > 120 ? "markdown-wide-inline-code" : "markdown-inline-code");
      expect(code?.textContent, `length=${length}`).toBe(text);
      expect(code?.parentElement?.tagName, `length=${length}`).toBe("P");
      expect(code?.parentElement?.textContent, `length=${length}`).toBe(`Before ${text} after.`);
      cleanup();
    }

    const spaced = `begin  \t${"word ".repeat(30)}end`;
    const spacedView = render(<MarkdownTextRenderer>{`Before \`${spaced}\` after.`}</MarkdownTextRenderer>);
    expect(spacedView.container.querySelector("code")?.textContent).toBe(spaced);
    cleanup();

    const docCode = "x".repeat(160);
    const docView = render(
      <MarkdownTextRenderer documentPath="/workspace/notes.md">{`Before \`${docCode}\` after.`}</MarkdownTextRenderer>,
    );
    expect(docView.container.querySelector("code")).toHaveClass("markdown-wide-inline-code");
    expect(docView.container.querySelector("code")?.textContent).toBe(docCode);
    cleanup();

    for (const [state, closingFence] of [["complete", "\n```"], ["streaming", ""]] as const) {
      const { container } = render(
        <MarkdownTextRenderer highlightCode={false}>
          {"当前目录:\n\n```text\n/Users/renxubin/.nanobot/workspace" + closingFence}
        </MarkdownTextRenderer>,
      );
      expect(screen.getByText("/Users/renxubin/.nanobot/workspace"), state).toBeInTheDocument();
      expect(container.querySelectorAll("pre"), state).toHaveLength(1);
      expect(container.querySelector("pre div"), state).toBeNull();
      cleanup();
    }

    const bareView = render(
      <MarkdownTextRenderer highlightCode={false}>
        {"Some text\n\n```\ncode without language\n```"}
      </MarkdownTextRenderer>,
    );
    expect(screen.getByText("code without language")).toBeInTheDocument();
    expect(screen.queryByText("text")).not.toBeInTheDocument();
    expect(bareView.container.querySelector(".not-prose")).toHaveAttribute("data-language", "text");
    expect(bareView.container.querySelectorAll("pre")).toHaveLength(1);
    cleanup();

    render(
      <MarkdownTextRenderer highlightCode={false}>
        {"```ts\nconst one = 1;\nconst two = 2;\n```\n\nUse `one` next."}
      </MarkdownTextRenderer>,
    );
    expect(screen.getByText("1")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("one").tagName).toBe("CODE");
  });

  it("renders markdown images, videos, and file attachments inline without extra wrappers", () => {
    render(<MarkdownTextRenderer>![Diagram](/api/media/sig/payload)</MarkdownTextRenderer>);
    expect(screen.getByRole("img", { name: "Diagram" })).toHaveAttribute("src", "/api/media/sig/payload");
    expect(screen.getByRole("button", { name: "View image: Diagram" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Code" })).not.toBeInTheDocument();
    cleanup();

    render(<MarkdownTextRenderer>![nanobot-intro.mp4](/api/media/sig/video)</MarkdownTextRenderer>);
    const video = screen.getByLabelText("Video attachment: nanobot-intro.mp4");
    expect(video.tagName).toBe("VIDEO");
    expect(video).toHaveAttribute("src", "/api/media/sig/video");
    expect(video).toHaveAttribute("controls");
    expect(screen.queryByRole("img", { name: "nanobot-intro.mp4" })).not.toBeInTheDocument();
    cleanup();

    render(<MarkdownTextRenderer>![index.html](/api/media/sig/html)</MarkdownTextRenderer>);
    expect(screen.getByRole("link", { name: "Download index.html" })).toHaveAttribute("download", "index.html");
    expect(screen.getByRole("button", { name: "index.html" })).toBeVisible();
    expect(screen.queryByRole("img", { name: "index.html" })).not.toBeInTheDocument();
  });

  it("renders compact link rows with favicon fallback and keeps document lists ordinary", () => {
    render(
      <MarkdownTextRenderer>
        {
          "Sources:\n\n- Polymarket — “When will GPT-5.6 be released?”\n  https://polymarket.com/event/when-will-gpt-5pt6-be-released\n- Polymarket — “GPT-5.6 released by...?”\n  https://polymarket.com/event/gpt-5pt6-released-by"
        }
      </MarkdownTextRenderer>,
    );
    expect(
      screen.getByRole("link", {
        name: "Open link: Polymarket - When will GPT-5.6 be released?",
      }),
    ).toHaveAttribute("href", "https://polymarket.com/event/when-will-gpt-5pt6-be-released");
    const secondLink = screen.getByRole("link", {
      name: "Open link: Polymarket - GPT-5.6 released by...?",
    });
    expect(secondLink).toHaveAttribute("href", "https://polymarket.com/event/gpt-5pt6-released-by");
    expect(secondLink).toHaveClass("text-content-link");
    expect(screen.queryByText("Polymarket · polymarket.com")).not.toBeInTheDocument();
    cleanup();

    render(
      <MarkdownTextRenderer>
        {
          "Useful links:\n\n- Polymarket — “When will GPT-5.6 be released?”\n  https://polymarket.com/event/when-will-gpt-5pt6-be-released"
        }
      </MarkdownTextRenderer>,
    );
    expect(
      screen.getByRole("link", {
        name: "Open link: Polymarket - When will GPT-5.6 be released?",
      }),
    ).toHaveAttribute("href", "https://polymarket.com/event/when-will-gpt-5pt6-be-released");
    cleanup();

    const docView = render(
      <MarkdownTextRenderer documentPath="/workspace/notes.md">
        {"- Example source title\n  https://example.com/source"}
      </MarkdownTextRenderer>,
    );
    expect(docView.container.querySelector("li")).toHaveTextContent("Example source title");
    expect(docView.container.querySelector("li.list-none, img")).toBeNull();
    const docLink = screen.getByRole("link", { name: "https://example.com/source" });
    expect(docLink).toHaveAttribute("href", "https://example.com/source");
    expect(docLink).toHaveClass("text-content-link");
    cleanup();

    const { container } = render(
      <MarkdownTextRenderer>
        {
          "Useful links:\n\n- Savills Hong Kong Corporate Relocation — Corporate relocation services\n  https://www.savills.com.hk/services/corporate-relocation.aspx"
        }
      </MarkdownTextRenderer>,
    );
    const link = screen.getByRole("link", {
      name: "Open link: Savills Hong Kong Corporate Relocation - Corporate relocation services",
    });
    const favicon = () => link.querySelector("img");
    expect(favicon()).toHaveAttribute("src", "https://favicon.im/www.savills.com.hk?larger=true");
    fireEvent.error(favicon()!);
    expect(favicon()).toHaveAttribute("src", "https://www.google.com/s2/favicons?domain=www.savills.com.hk&sz=64");
    fireEvent.error(favicon()!);
    expect(favicon()).toHaveAttribute("src", "https://icons.duckduckgo.com/ip3/www.savills.com.hk.ico");
    fireEvent.error(favicon()!);
    expect(favicon()).toHaveAttribute("src", "https://www.savills.com.hk/favicon.ico");
    fireEvent.error(favicon()!);
    expect(favicon()).not.toBeInTheDocument();
    expect(link.querySelector("svg")).toBeInTheDocument();
    expect(container).not.toHaveTextContent("SC");
  });

  describe("compact link preview boundaries", () => {
    const reportedMessage = [
      "已完成：",
      "",
      "- **#6267、#6268、#6271** 已设为 **Draft**，未重写它们的分支。",
      "- **[#6269](https://github.com/HKUDS/nanobot/pull/6269)** 已单独 rebase 到最新 `main`，PR base 也已改为 `main`，保持非 Draft。",
      "  - 新 head：`16128a60a`",
      "  - 仅保留自身一个提交，未带入 #6267、#6268。",
      "  - 已用 `--force-with-lease` 推送，并更新 PR 描述。",
      "",
      "本地验证：**2,441 项通过、1 项跳过**；Ruff、BasedPyright、import boundaries、diff 检查均通过。",
      "",
      "[新 head 的 CI](https://github.com/HKUDS/nanobot/actions/runs/39046574215) 已启动，目前排队中，尚未出结果。",
    ].join("\n");

    function expectReportedList(container: HTMLElement) {
      expect(container.querySelectorAll("li")).toHaveLength(5);
      const topItems = container.querySelectorAll(".markdown-content > ul > li");
      expect(topItems).toHaveLength(2);
      expect(topItems[1].querySelectorAll("ul > li")).toHaveLength(3);
      expect(topItems[1].querySelectorAll("code")).toHaveLength(4);
      expect(Array.from(topItems[1].querySelectorAll("code"), (code) => code.textContent))
        .toEqual(["main", "main", "16128a60a", "--force-with-lease"]);
      const prLink = topItems[1].querySelector("a");
      expect(prLink).toHaveTextContent(/^#6269$/);
      expect(prLink).toHaveAttribute("href", "https://github.com/HKUDS/nanobot/pull/6269");
      expect(prLink?.closest("strong")).not.toBeNull();
      expect(topItems[1]).not.toHaveClass("list-none");
      expect(container).toHaveTextContent("已用 --force-with-lease 推送，并更新 PR 描述。");
      expect(container.querySelectorAll("a")).toHaveLength(2);
    }

    it("enforces compact link preview boundaries across static and streaming layouts", () => {
      for (const { label, streaming, preserveStreamingLayout } of [
        { label: "static", streaming: false, preserveStreamingLayout: false },
        { label: "streaming", streaming: true, preserveStreamingLayout: false },
        { label: "preserved static", streaming: false, preserveStreamingLayout: true },
        { label: "preserved streaming", streaming: true, preserveStreamingLayout: true },
      ]) {
        const reported = render(
          <MarkdownTextRenderer streaming={streaming} preserveStreamingLayout={preserveStreamingLayout}>
            {reportedMessage}
          </MarkdownTextRenderer>,
        );
        expectReportedList(reported.container);
        cleanup();

        const nested = render(
          <MarkdownTextRenderer streaming={streaming} preserveStreamingLayout={preserveStreamingLayout}>
            {[
              "- Read [the guide](https://example.com/guide) before running `setup`.",
              "- Compare [first](https://example.com/first) and [second](https://example.org/second).",
              "- Parent **summary**",
              "  - Read [child](https://example.net/child) and keep `child-code`.",
              "- A title with its own URL",
              "  https://example.com/parent",
              "  - Keep this nested item too.",
            ].join("\n")}
          </MarkdownTextRenderer>,
        );
        expect(nested.container.querySelectorAll("li"), label).toHaveLength(6);
        expect(nested.container.querySelectorAll("ul ul"), label).toHaveLength(2);
        expect(nested.container.querySelectorAll("code"), label).toHaveLength(2);
        expect(nested.container.querySelector("strong"), label).toHaveTextContent("summary");
        expect(Array.from(nested.container.querySelectorAll("a"), (link) => [
          link.textContent, link.getAttribute("href"),
        ]), label).toEqual([
          ["the guide", "https://example.com/guide"],
          ["first", "https://example.com/first"],
          ["second", "https://example.org/second"],
          ["child", "https://example.net/child"],
          ["https://example.com/parent", "https://example.com/parent"],
        ]);
        expect(nested.container.querySelector(".list-none"), label).toBeNull();
        cleanup();

        const nonCompact = render(
          <MarkdownTextRenderer streaming={streaming} preserveStreamingLayout={preserveStreamingLayout}>
            {[
              "- A title https://example.com/same-line",
              "",
              "- A **formatted** title",
              "  https://example.com/formatted",
              "",
              "- A paragraph title",
              "",
              "  https://example.com/paragraph",
              "",
              "- A title with commentary",
              "  https://example.com/commentary and more prose.",
              "",
              "- A title with two URLs",
              "  https://example.com/one",
              "  https://example.org/two",
              "",
              "- A title with a labelled link",
              "  [label](https://example.com/labelled)",
              "",
              "- A title with a link tooltip",
              "  [https://example.com/tooltip](https://example.com/tooltip \"Keep this tooltip\")",
            ].join("\n")}
          </MarkdownTextRenderer>,
        );
        expect(nonCompact.container.querySelectorAll("li"), label).toHaveLength(7);
        expect(nonCompact.container.querySelectorAll("a"), label).toHaveLength(8);
        expect(nonCompact.container.querySelector("strong"), label).toHaveTextContent("formatted");
        expect(nonCompact.container, label).toHaveTextContent("and more prose.");
        expect(nonCompact.container.querySelector("a[href='https://example.com/labelled']"), label)
          .toHaveTextContent(/^label$/);
        expect(nonCompact.container.querySelector("a[href='https://example.com/tooltip']"), label)
          .toHaveAttribute("title", "Keep this tooltip");
        expect(nonCompact.container.querySelector(".list-none"), label).toBeNull();
        cleanup();

        const orderedAndTasks = render(
          <MarkdownTextRenderer streaming={streaming} preserveStreamingLayout={preserveStreamingLayout}>
            {[
              "3. Ordered title",
              "   https://example.com/ordered",
              "4. Next ordered title",
              "   https://example.com/next",
              "",
              "- [ ] Pending title",
              "  https://example.com/pending",
              "- [x] Completed title",
              "  https://example.com/completed",
            ].join("\n")}
          </MarkdownTextRenderer>,
        );
        expect(orderedAndTasks.container.querySelector("ol"), label).toHaveAttribute("start", "3");
        expect(orderedAndTasks.container.querySelectorAll("ol > li"), label).toHaveLength(2);
        expect(orderedAndTasks.container.querySelectorAll(".task-list-item"), label).toHaveLength(2);
        expect(Array.from(orderedAndTasks.container.querySelectorAll("[data-task-checked]"), (marker) =>
          marker.getAttribute("data-task-checked")), label).toEqual(["false", "true"]);
        expect(orderedAndTasks.container.querySelectorAll("a"), label).toHaveLength(4);
        expect(orderedAndTasks.container.querySelector(".list-none"), label).toBeNull();
        cleanup();

        const standalone = render(
          <MarkdownTextRenderer streaming={streaming} preserveStreamingLayout={preserveStreamingLayout}>
            {[
              "- Example — “A useful title”",
              "  https://example.com/title",
              "",
              "- Another useful title",
              "  <https://example.org/another>",
              "",
              "- Hard break title  ",
              "  https://example.net/hard-break",
            ].join("\r\n")}
          </MarkdownTextRenderer>,
        );
        expect(screen.getByRole("link", { name: "Open link: Example - A useful title" }), label)
          .toHaveAttribute("href", "https://example.com/title");
        expect(screen.getByRole("link", { name: "Open link: Another useful title" }), label)
          .toHaveAttribute("href", "https://example.org/another");
        expect(screen.getByRole("link", { name: "Open link: Hard break title" }), label)
          .toHaveAttribute("href", "https://example.net/hard-break");
        expect(standalone.container.querySelectorAll("li.list-none"), label).toHaveLength(3);
        expect(standalone.container.querySelectorAll("img"), label).toHaveLength(3);
        cleanup();
      }
    });

    it("restores normal list content and keeps reported lists intact through streaming completion", () => {
      for (const preserveStreamingLayout of [false, true]) {
        const source = "- A useful title\n  https://example.com/title";
        const preview = render(
          <MarkdownTextRenderer streaming preserveStreamingLayout={preserveStreamingLayout}>
            {source}
          </MarkdownTextRenderer>,
        );
        expect(preview.container.querySelector("li")).toHaveClass("list-none");

        for (const suffix of [" and more text.", "\n  https://example.org/second", "\n  - Nested `code` stays visible."]) {
          preview.rerender(
            <MarkdownTextRenderer streaming preserveStreamingLayout={preserveStreamingLayout}>
              {source + suffix}
            </MarkdownTextRenderer>,
          );
          expect(preview.container.querySelector("li.list-none")).toBeNull();
          expect(preview.container.querySelector("a")).toHaveTextContent(/^https:\/\/example.com\/title$/);
          expect(preview.container).toHaveTextContent("A useful title");
        }
        expect(preview.container.querySelector("ul ul code")).toHaveTextContent("code");
        cleanup();

        const streamed = render(
          <MarkdownTextRenderer streaming preserveStreamingLayout={preserveStreamingLayout}>
            {""}
          </MarkdownTextRenderer>,
        );
        for (const end of [reportedMessage.indexOf("  - 新 head"), reportedMessage.indexOf("  - 仅保留"), reportedMessage.length]) {
          streamed.rerender(
            <MarkdownTextRenderer streaming preserveStreamingLayout={preserveStreamingLayout}>
              {reportedMessage.slice(0, end)}
            </MarkdownTextRenderer>,
          );
          expect(streamed.container.querySelector("a[href$='/6269']")).toHaveTextContent(/^#6269$/);
          expect(streamed.container.querySelector("li.list-none")).toBeNull();
        }
        expectReportedList(streamed.container);
        streamed.rerender(
          <MarkdownTextRenderer preserveStreamingLayout={preserveStreamingLayout}>
            {reportedMessage}
          </MarkdownTextRenderer>,
        );
        expectReportedList(streamed.container);
        cleanup();
      }
    });
  });

  it("renders safe inline HTML, table line breaks, and details while keeping unsafe HTML inert", () => {
    for (const streaming of [false, true]) {
      const safe = render(
        <MarkdownTextRenderer streaming={streaming}>
          {"<mark>高亮文本</mark>\n\n上标：x<sup>2</sup>\n下标：H<sub>2</sub>O"}
        </MarkdownTextRenderer>,
      );
      expect(safe.container.querySelector("mark"), `streaming=${streaming}`).toHaveTextContent("高亮文本");
      expect(safe.container.querySelector("sup"), `streaming=${streaming}`).toHaveTextContent("2");
      expect(safe.container.querySelector("sub"), `streaming=${streaming}`).toHaveTextContent("2");
      cleanup();

      const unsafe = render(
        <MarkdownTextRenderer streaming={streaming}>
          {"<script>alert(1)</script>\n\n<mark onclick=\"alert(1)\">bad</mark>"}
        </MarkdownTextRenderer>,
      );
      expect(unsafe.container.querySelector("script"), `streaming=${streaming}`).toBeNull();
      expect(unsafe.container.querySelector("mark"), `streaming=${streaming}`).toBeNull();
      expect(unsafe.container, `streaming=${streaming}`).toHaveTextContent("<script>alert(1)</script>");
      expect(unsafe.container, `streaming=${streaming}`).toHaveTextContent("<mark onclick=\"alert(1)\">bad</mark>");
      cleanup();
    }

    for (const props of [
      { streaming: true, preserveStreamingLayout: true },
      { streaming: false, preserveStreamingLayout: true },
      { streaming: false, preserveStreamingLayout: false },
    ]) {
      render(
        <MarkdownTextRenderer {...props}>
          {[
            "| Task | Status |",
            "| --- | --- |",
            "| Report | Draft<br>Ready |",
            "| Build | Queued<br/>Running |",
            "| Review | Pending<br />Done |",
            "| Test | Started<BR>Passed |",
          ].join("\n")}
        </MarkdownTextRenderer>,
      );
      expect(Array.from(screen.getByRole("table").querySelectorAll("td:last-child"), (cell) => cell.innerHTML))
        .toEqual(["Draft<br>Ready", "Queued<br>Running", "Pending<br>Done", "Started<br>Passed"]);
      cleanup();
    }

    const literalBr = render(
      <MarkdownTextRenderer>
        {'Escaped: &lt;br&gt;. Code: `<br>`. Attributed: A<br title="note">B.'}
      </MarkdownTextRenderer>,
    );
    expect(literalBr.container).toHaveTextContent('Escaped: <br>. Code: <br>. Attributed: A<br title="note">B.');
    expect(literalBr.container.querySelector("code")).toHaveTextContent(/^<br>$/);
    expect(literalBr.container.querySelector("br")).toBeNull();
    cleanup();

    const unsafeStreamSource = '<img src=x onerror="alert(1)">';
    const unsafeStream = render(<MarkdownTextRenderer>{""}</MarkdownTextRenderer>);
    for (let end = 1; end <= unsafeStreamSource.length; end += 1) {
      unsafeStream.rerender(<MarkdownTextRenderer streaming>{unsafeStreamSource.slice(0, end)}</MarkdownTextRenderer>);
      expect(unsafeStream.container.querySelector("img, [onerror]")).toBeNull();
    }
    expect(unsafeStream.container).toHaveTextContent(unsafeStreamSource);
    cleanup();

    const detailsView = render(
      <MarkdownTextRenderer>
        {
          "<details><summary>点击展开更多内容</summary>\n\n这里是被折叠的内容。\n\n- 可以放列表\n\n</details>"
        }
      </MarkdownTextRenderer>,
    );
    expect(detailsView.container.querySelector("details")).toBeInTheDocument();
    expect(detailsView.container.querySelector("summary")).toHaveTextContent("点击展开更多内容");
    expect(screen.getByText("这里是被折叠的内容。")).toBeInTheDocument();
    expect(screen.getByText("可以放列表")).toBeInTheDocument();
    expect(detailsView.container).not.toHaveTextContent("</details>");
    cleanup();

    const compactDetails = render(
      <MarkdownTextRenderer>
        {"<details><summary>Compact summary</summary>Compact body text</details>"}
      </MarkdownTextRenderer>,
    );
    expect(compactDetails.container.querySelector("details")).toBeInTheDocument();
    expect(compactDetails.container.querySelector("summary")).toHaveTextContent("Compact summary");
    expect(compactDetails.container).toHaveTextContent("Compact body text");
    expect(compactDetails.container).not.toHaveTextContent("<details>");
    expect(compactDetails.container).not.toHaveTextContent("</details>");
    cleanup();

    const unsafeCompactDetails = render(
      <MarkdownTextRenderer>
        {"<details><summary>Safe</summary><script>alert(1)</script></details>"}
      </MarkdownTextRenderer>,
    );
    expect(unsafeCompactDetails.container.querySelector("details")).toBeInTheDocument();
    expect(unsafeCompactDetails.container.querySelector("script")).toBeNull();
    expect(unsafeCompactDetails.container).toHaveTextContent("<script>alert(1)</script>");
  });

  it("renders task lists, loose ordered lists, and responsive GFM tables", () => {
    const tasks = render(
      <MarkdownTextRenderer>
        {"- [x] 写 Markdown 示例\n- [x] 加点 emoji\n- [ ] 测试渲染效果"}
      </MarkdownTextRenderer>,
    );
    expect(tasks.container.querySelectorAll("input[type='checkbox']")).toHaveLength(0);
    const checkboxes = screen.getAllByTestId("markdown-task-checkbox");
    expect(checkboxes).toHaveLength(3);
    expect(checkboxes[0]).not.toHaveAttribute("aria-hidden");
    expect(checkboxes[0]).toHaveAttribute("role", "img");
    expect(checkboxes[0]).toHaveAccessibleName("Completed");
    expect(checkboxes[2]).toHaveAccessibleName("Incomplete");
    expect(tasks.container.querySelectorAll(".task-list-item")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /tasks/i })).not.toBeInTheDocument();
    cleanup();

    const longInline = "a".repeat(140);
    const listInline = render(
      <MarkdownTextRenderer>
        {`- Item with \`${longInline}\` inside\n\n> Quote with \`${longInline}\` inside`}
      </MarkdownTextRenderer>,
    );
    for (const codeEl of listInline.container.querySelectorAll("code")) {
      expect(codeEl).toHaveClass("markdown-inline-code", "markdown-wide-inline-code", "inline", "whitespace-break-spaces");
      expect(codeEl).not.toHaveClass("block", "overflow-x-auto");
    }
    cleanup();

    const ordered = render(
      <MarkdownTextRenderer streaming>
        {
          "1. **一个约 16 MB 的 CLI 可执行文件**\n   - `~/.local/bin/inferencesh`\n   - `belt` 和 `infsh` 只是指向它的软链接。\n\n2. **登录凭据文件**\n   - `~/.inferencesh/config.json`\n   - 权限是 `600`。\n\n3. **Shell PATH 配置**\n   - `.zshrc`"
        }
      </MarkdownTextRenderer>,
    );
    const items = ordered.container.querySelectorAll("ol > li");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveClass("[&>p]:inline");
    expect(items[0].firstElementChild).toHaveTextContent("一个约 16 MB 的 CLI 可执行文件");
    expect(items[0].querySelector("ul")).toHaveTextContent("~/.local/bin/inferencesh");
    cleanup();

    const { container } = render(
      <MarkdownTextRenderer>
        {
          "## Models\n\n| Model | Context | Price |\n| --- | ---: | ---: |\n| nanobot | 200k | $1 |\n\n## Notes"
        }
      </MarkdownTextRenderer>,
    );
    const surface = screen.getByTestId("markdown-data-table");
    expect(surface).toHaveClass("overflow-x-auto", "rounded-lg");
    expect(surface.parentElement).toHaveClass("mb-5");
    expect(surface.nextElementSibling).toHaveAttribute("data-scrollbar", "x");
    expect(surface).toHaveAttribute("role", "region");
    expect(surface).toHaveAttribute("tabindex", "0");
    expect(surface).toHaveAccessibleName("Data table");
    const table = screen.getByRole("table");
    expect(table).toHaveTextContent("nanobot");
    expect(table).toHaveClass(
      "[&_th]:whitespace-normal",
      "[&_th]:[overflow-wrap:normal]",
      "[&_td]:whitespace-normal",
      "[&_td]:[overflow-wrap:normal]",
    );
    expect(container.firstElementChild).toHaveClass("space-y-4");
    expect(container.firstElementChild).not.toHaveClass("space-y-0");
  });

  it("repairs streaming markdown without caret animation, CJK node explosion, or metadata leaks", () => {
    const animView = render(<MarkdownTextRenderer streaming>春天</MarkdownTextRenderer>);
    expect(animView.container).toHaveTextContent("春天");
    expect(animView.container.firstElementChild).not.toHaveClass("[&>*:last-child]:after:content-[var(--streamdown-caret)]");
    expect(animView.container.querySelector("[data-sd-animate]")).not.toBeInTheDocument();
    animView.rerender(<MarkdownTextRenderer>春天</MarkdownTextRenderer>);
    expect(animView.container).toHaveTextContent("春天");
    expect(animView.container.querySelector("[data-sd-animate]")).not.toBeInTheDocument();
    cleanup();

    const longCjk = render(<MarkdownTextRenderer streaming>{"长".repeat(6_001)}</MarkdownTextRenderer>);
    expect(longCjk.container.querySelector("[data-sd-animate]")).not.toBeInTheDocument();
    expect(longCjk.container.querySelector("[data-nanobot-stream-unit]")).not.toBeInTheDocument();
    cleanup();

    const repairSource = "The old snip_history() / _legal_history_tail() path was removed.\n\nA real maintenance cost.";
    const repairView = render(
      <MarkdownTextRenderer streaming preserveStreamingLayout>{repairSource}</MarkdownTextRenderer>,
    );
    const firstParagraph = repairView.container.querySelector("p");
    expect(repairView.container.querySelector("p:last-child")?.textContent).toBe("A real maintenance cost._");
    repairView.rerender(<MarkdownTextRenderer preserveStreamingLayout>{repairSource}</MarkdownTextRenderer>);
    expect(repairView.container.querySelector("p:last-child")?.textContent).toBe("A real maintenance cost.");
    expect(repairView.container.querySelector("p")).toBe(firstParagraph);
    cleanup();

    for (const source of ["A literal trailing underscore_", "**unfinished emphasis", "_legal_history_tail()"]) {
      const { container } = render(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
      expect(container.textContent, source).toBe(source);
      cleanup();
    }

    const partial = render(<MarkdownTextRenderer streaming>{"**partial answer"}</MarkdownTextRenderer>);
    expect(partial.container).toHaveTextContent("partial answer");
    expect(partial.container).not.toHaveTextContent("**partial answer");
    partial.rerender(<MarkdownTextRenderer streaming>{"[OpenAI](https://openai.com"}</MarkdownTextRenderer>);
    expect(screen.queryByRole("link", { name: "OpenAI" })).not.toBeInTheDocument();
    expect(partial.container).toHaveTextContent("OpenAI");
    partial.rerender(<MarkdownTextRenderer streaming>{"[OpenAI](https://openai.com)"}</MarkdownTextRenderer>);
    expect(screen.getByRole("link", { name: "OpenAI" })).toHaveAttribute("href", "https://openai.com");
    partial.rerender(
      <MarkdownTextRenderer streaming highlightCode={false}>{"```ts\nconst value = 1;"}</MarkdownTextRenderer>,
    );
    expect(screen.getByText("const value = 1;")).toBeInTheDocument();
    cleanup();

    render(
      <MarkdownTextRenderer>
        {"**Important** and *careful* with [links](https://example.com)."}
      </MarkdownTextRenderer>,
    );
    expect(screen.getByText("Important").tagName).toBe("STRONG");
    expect(screen.getByText("careful").tagName).toBe("EM");
    expect(screen.getByRole("link", { name: "links" })).not.toHaveAttribute("node");
  });

  it("keeps single tildes literal while preserving double-tilde strikethrough", () => {
    for (const source of [
      "~asdfdfasdf~",
      "至此，§3.1 的全部主张都已对应到公式 (1)~(6) 与代码行号。refiner 与 composition-aware loss 在公式 (7)~(15)，那两批已经讲过。",
    ]) {
      const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(container.textContent, source).toBe(source);
      expect(container.querySelector("del"), source).toBeNull();
      for (let end = 1; end <= source.length; end += 1) {
        rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source.slice(0, end)}</MarkdownTextRenderer>);
        expect(container.querySelector("del"), source).toBeNull();
      }
      expect(container.textContent, source).toBe(source);
      rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
      expect(container.textContent, source).toBe(source);
      expect(container.querySelector("del"), source).toBeNull();
      cleanup();
    }

    for (const streaming of [false, true]) {
      const { container } = render(
        <MarkdownTextRenderer streaming={streaming}>
          {"~~old value~~ → new value, `~literal~` and `(1)~(6)`"}
        </MarkdownTextRenderer>,
      );
      expect(container.querySelectorAll("del"), `streaming=${streaming}`).toHaveLength(1);
      expect(container.querySelector("del")?.textContent, `streaming=${streaming}`).toBe("old value");
      expect(container.textContent, `streaming=${streaming}`).toBe("old value → new value, ~literal~ and (1)~(6)");
      expect([...container.querySelectorAll("code")].map((code) => code.textContent), `streaming=${streaming}`)
        .toEqual(["~literal~", "(1)~(6)"]);
      cleanup();
    }
  });

  it("bounds bare URLs before CJK punctuation while preserving explicit links and code", () => {
    const boldUrl = "https://github.com/HKUDS/nanobot";
    const boldSource = `实际跳转到 **${boldUrl}**，不是推文页面。`;
    const boldView = render(<MarkdownTextRenderer>{boldSource}</MarkdownTextRenderer>);
    const assertBoldLink = () => {
      const link = screen.getByRole("link", { name: boldUrl });
      expect(link).toHaveAttribute("href", boldUrl);
      expect(link.closest("strong")).not.toBeNull();
      expect(boldView.container.textContent).toBe(`实际跳转到 ${boldUrl}，不是推文页面。`);
    };
    assertBoldLink();
    for (let end = 1; end <= boldSource.length; end += 1) {
      boldView.rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{boldSource.slice(0, end)}</MarkdownTextRenderer>);
    }
    assertBoldLink();
    boldView.rerender(<MarkdownTextRenderer preserveStreamingLayout>{boldSource}</MarkdownTextRenderer>);
    assertBoldLink();
    cleanup();

    for (const [url, following] of [
      ["https://example.com/中文?q=测试", "，后续说明。"],
      ["https://example.com/a_(b)?x=1&y=2#section", "。后续说明"],
      ["www.example.com/path", "；后续说明"],
      ["https://例子.测试/路径", "，后续说明"],
      ["http://localhost:7891/path", "，后续说明"],
      ["https://example.com/foo*bar*baz", "，后续说明"],
      ["https://example.com/escaped%EF%BC%8Cpath", "，后续说明"],
    ] as const) {
      const { container } = render(<MarkdownTextRenderer>{url + following}</MarkdownTextRenderer>);
      expect(screen.getByRole("link", { name: url }), url).toHaveAttribute(
        "href", encodeURI(url.startsWith("www.") ? `http://${url}` : url).replace(/%25/g, "%"),
      );
      expect(container.textContent, url).toBe(url + following);
      cleanup();
    }

    const explicitUrl = "https://example.com/中文，测试";
    const explicitView = render(
      <MarkdownTextRenderer highlightCode={false}>
        {`[Explicit](${explicitUrl}) <${explicitUrl}>\n\n\`**${explicitUrl}**\`\n\n\`\`\`text\n**${explicitUrl}**\n\`\`\`\n\n\\*\\*${explicitUrl}\\*\\*`}
      </MarkdownTextRenderer>,
    );
    expect(screen.getByRole("link", { name: "Explicit" })).toHaveAttribute("href", encodeURI(explicitUrl));
    expect(screen.getByRole("link", { name: explicitUrl })).toHaveAttribute("href", encodeURI(explicitUrl));
    expect(explicitView.container.querySelector("strong")).toBeNull();
    expect(explicitView.container.querySelector("code")?.textContent).toBe(`**${explicitUrl}**`);
    cleanup();

    const partialUrl = "https://example.com/path";
    const partialSource = `${partialUrl}](中文，后续说明。`;
    const partialView = render(<MarkdownTextRenderer>{partialSource}</MarkdownTextRenderer>);
    expect(screen.getByRole("link", { name: partialUrl })).toHaveAttribute("href", partialUrl);
    expect(partialView.container.textContent).toBe(partialSource);
  });

  it("parses valid CJK emphasis boundaries and nested inline syntax through streaming", () => {
    for (const [source, label, tag] of [
      ["**`ThreadTranscript` 已经朝这个方向走了一步：它把正文、来源覆盖和分页接纳集中起来，因此可以看作一个隐式的状态转换模型。**但“集中到一个类”不等于已经有清晰的状态机；还要看合法状态、输入事件、转换条件和不变量是否明确。", "ThreadTranscript", "CODE"],
      ["**参考 [说明](https://example.com) 的结论。**继续阅读。", "说明", "A"],
    ] as const) {
      const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(screen.getByText(label).tagName, source).toBe(tag);
      expect(screen.getByText(label).closest("strong"), source).not.toBeNull();
      if (tag === "A") expect(screen.getByText(label)).toHaveAttribute("href", "https://example.com");
      expect(container.textContent, source).not.toContain("**");
      for (let end = 1; end <= source.length; end += 1) {
        rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source.slice(0, end)}</MarkdownTextRenderer>);
      }
      expect(screen.getByText(label).closest("strong"), source).not.toBeNull();
      rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
      expect(screen.getByText(label).closest("strong"), source).not.toBeNull();
      cleanup();
    }

    render(
      <MarkdownTextRenderer streaming>
        {"**结论：目前看风险可控，没有发现常驻或可疑安装。**如果你之后不想再用，我可以帮你彻底卸载。"}
      </MarkdownTextRenderer>,
    );
    expect(screen.getByText("结论：目前看风险可控，没有发现常驻或可疑安装。").tagName).toBe("STRONG");
    expect(screen.getByText(/如果你之后不想再用/)).toBeInTheDocument();
    cleanup();

    for (const [source, following] of [
      ["**边界说明：**issue 只有截图，没有原始消息。", "issue 只有截图，没有原始消息。"],
      ["**边界说明：** issue 只有截图，没有原始消息。", " issue 只有截图，没有原始消息。"],
    ] as const) {
      const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(container.querySelector("strong"), source).toHaveTextContent("边界说明：");
      expect(container.textContent, source).toBe(`边界说明：${following}`);
      for (let end = 1; end <= source.length; end += 1) {
        rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source.slice(0, end)}</MarkdownTextRenderer>);
      }
      expect(container.querySelector("strong"), source).toHaveTextContent("边界说明：");
      rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
      expect(container.querySelector("strong"), source).toHaveTextContent("边界说明：");
      expect(container.textContent, source).toBe(`边界说明：${following}`);
      cleanup();
    }

    for (const [source, selector, label, text] of [
      ["前文**「重点」**后文", "strong", "「重点」", "前文「重点」后文"],
      ["**日本語。**続き", "strong", "日本語。", "日本語。続き"],
      ["**한국어(설명)**입니다", "strong", "한국어(설명)", "한국어(설명)입니다"],
      ["*说明。*继续", "em", "说明。", "说明。继续"],
      ["**包含 *强调* 的结论。**继续", "strong em", "强调", "包含 强调 的结论。继续"],
      ["**English.** Next", "strong", "English.", "English. Next"],
      ["**中文。** 继续", "strong", "中文。", "中文。 继续"],
      ["**中文**。继续", "strong", "中文", "中文。继续"],
    ] as const) {
      const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(container.querySelector(selector), source).toHaveTextContent(label);
      expect(container.textContent, source).toBe(text);
      rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source}</MarkdownTextRenderer>);
      expect(container.querySelector(selector), source).toHaveTextContent(label);
      expect(container.textContent, source).toBe(text);
      rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
      expect(container.querySelector(selector), source).toHaveTextContent(label);
      expect(container.textContent, source).toBe(text);
      cleanup();
    }
  });

  it("keeps invalid emphasis boundaries, escaped text, and decoded entities intact", () => {
    for (const source of [
      "**边界说明： **issue 只有截图，没有原始消息。",
      "** 边界说明：**继续说明。",
      "**English.**Next",
    ]) {
      const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(container.querySelector("strong"), source).toBeNull();
      expect(container.textContent, source).toBe(source);
      rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source}</MarkdownTextRenderer>);
      rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
      expect(container.querySelector("strong"), source).toBeNull();
      expect(container.textContent, source).toBe(source);
      cleanup();
    }

    const literal = render(
      <MarkdownTextRenderer highlightCode={false}>
        {"`**边界说明：**issue`\n\n```text\n**边界说明： **issue\n```\n\n\\*\\*边界说明：\\*\\*issue"}
      </MarkdownTextRenderer>,
    );
    expect(literal.container.querySelector("strong")).toBeNull();
    expect(literal.container).toHaveTextContent("**边界说明：**issue");
    expect(literal.container).toHaveTextContent("**边界说明： **issue");
    expect(literal.container.querySelector("p:last-child")?.textContent).toBe("**边界说明：**issue");
    cleanup();

    for (const [source, text] of [
      ["**结论：**继续 &amp; 其他说明。", "结论：继续 & 其他说明。"],
      ["**边界说明：**issue &amp; details", "边界说明：issue & details"],
      ["先写转义标点 \\#，然后 **结论：**继续说明。", "先写转义标点 #，然后 结论：继续说明。"],
      ["\\*\\*字面符号：\\*\\*issue 和 **结论：**继续说明。", "**字面符号：**issue 和 结论：继续说明。"],
      ["&#42;&#42;字面符号：&#42;&#42;issue 和 **结论：**继续说明。", "**字面符号：**issue 和 结论：继续说明。"],
      ["- 第一行\n  **结论：**继续 &amp; 其他说明。", "第一行\n结论：继续 & 其他说明。"],
    ] as const) {
      const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(container.querySelectorAll("strong"), source).toHaveLength(1);
      expect(container.textContent?.trim(), source).toBe(text);
      rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source}</MarkdownTextRenderer>);
      expect(container.querySelectorAll("strong"), source).toHaveLength(1);
      rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
      expect(container.querySelectorAll("strong"), source).toHaveLength(1);
      expect(container.textContent?.trim(), source).toBe(text);
      cleanup();
    }
  });

  it("keeps currency amounts and reported dollar references out of math through streaming", () => {
    const dollars = render(
      <MarkdownTextRenderer>
        {"VBeats mentions $24 million, while Globe states a total of $130.6 million since founding."}
      </MarkdownTextRenderer>,
    );
    expect(dollars.container).toHaveTextContent(
      "VBeats mentions $24 million, while Globe states a total of $130.6 million since founding.",
    );
    expect(dollars.container.querySelector(".katex")).toBeNull();
    cleanup();

    const rates = render(
      <MarkdownTextRenderer>
        {
          "费用预估为 **$0.10/5秒（720p）**，在余额内。我选择做一条 **8秒、16:9、带自然环境音** 的电影感梦幻片，预计约 **$0.16**，现在开始生成。"
        }
      </MarkdownTextRenderer>,
    );
    expect(rates.container.querySelector(".katex")).toBeNull();
    expect(rates.container).toHaveTextContent("$0.10/5秒（720p）");
    expect(rates.container).toHaveTextContent("$0.16");
    expect(rates.container.querySelectorAll("strong")).toHaveLength(3);
    cleanup();

    const source = dollarRefsFixture.replaceAll("\r\n", "\n");
    for (const streaming of [false, true]) {
      const { container, rerender } = render(
        <MarkdownTextRenderer streaming={streaming} preserveStreamingLayout>{source}</MarkdownTextRenderer>,
      );
      const expectReportedMessage = () => {
        const strong = [...container.querySelectorAll("strong")].map((element) => element.textContent);
        const code = [...container.querySelectorAll("code")].map((element) => element.textContent);
        expect(strong, `streaming=${streaming}`).toContain("已经有一份完整的 $ref 解析器");
        expect(code, `streaming=${streaming}`).toEqual(
          expect.arrayContaining(["_resolve_local_schema_ref", "~0", "~1", "$defs", "#/$defs/x", "#/definitions/x"]),
        );
        expect(container.querySelector(".katex"), `streaming=${streaming}`).toBeNull();
        expect(container, `streaming=${streaming}`).toHaveTextContent("用一个词总结这个 PR");
      };
      expectReportedMessage();
      rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
      expectReportedMessage();
      cleanup();
    }

    const codeStart = source.indexOf("`$defs`");
    const streamed = render(<MarkdownTextRenderer streaming preserveStreamingLayout>{""}</MarkdownTextRenderer>);
    for (const end of [codeStart, codeStart + 1, codeStart + 2, codeStart + 4, codeStart + 7, source.length]) {
      streamed.rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source.slice(0, end)}</MarkdownTextRenderer>);
      expect(streamed.container.querySelector(".katex"), `code prefix length: ${end - codeStart}`).toBeNull();
      expect([...streamed.container.querySelectorAll("strong")].some((node) => node.textContent === "已经有一份完整的 $ref 解析器")).toBe(true);
    }
    streamed.rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    expect(streamed.container.querySelector(".katex")).toBeNull();
    expect(screen.getByText("_resolve_local_schema_ref").tagName).toBe("CODE");
    expect(screen.getByText("$defs").tagName).toBe("CODE");
  });

  it("disambiguates dollars, backticks, code spans, and inline formulas", () => {
    for (const source of [
      "**$ref** followed by `value=$defs`.",
      "**$ref** followed by `` `value=$defs` ``.",
      "**$ref** followed by `first` then `value=$defs`.",
      "**$ref** followed by `resolve(` then `value=$defs`.",
      "**$ref** followed by `\\n` then `value=$defs`.",
      "**$ref** (see `$defs`).",
      "**$ref** followed by `\\path=$defs`.",
      "**$ref** followed by `\\$escaped and $defs`.",
      "**$ref** followed by \\{literal `value=$defs`.",
      "**$ref** supports `$defs / definitions`.",
      "**$ref** in C:\\Users\\me uses `$defs`.",
      "**$ref** followed by `$ / literal dollar and $defs`.",
    ]) {
      const { container } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(container.querySelector("strong"), source).toHaveTextContent("$ref");
      expect(container.querySelector(".katex"), source).toBeNull();
      expect(container.querySelector("code:last-child"), source).toHaveTextContent("$defs");
      cleanup();
    }

    const immediateCode = render(<MarkdownTextRenderer>{"$`$defs`"}</MarkdownTextRenderer>);
    expect(immediateCode.container).toHaveTextContent("$$defs");
    expect(screen.getByText("$defs").tagName).toBe("CODE");
    expect(immediateCode.container.querySelector(".katex")).toBeNull();
    cleanup();

    for (const source of ["$x$km", "$x$2", "$a+b$meters"]) {
      const { container } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(container.querySelector(".katex-error"), source).toBeNull();
      expect(container.querySelector("annotation")?.textContent, source).toBe(source.slice(1, source.indexOf("$", 1)));
      cleanup();
    }

    for (const source of ["$x`$", "$\\text{`value`}$", "$\\text{`\\$`}$", "$\\verb|`|$"]) {
      const { container } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(container.querySelector(".katex-error"), source).toBeNull();
      expect(container.querySelector("annotation")?.textContent, source).toBe(source.slice(1, -1));
      cleanup();
    }

    for (const [source, code] of [
      ["A $x`$th`", "$th"],
      ["A $f(`x')$th`code`.", "x')$th"],
      ["A $\\verb|`|$th`code`.", "|$th"],
    ] as const) {
      const { container } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(container.querySelector(".katex"), source).toBeNull();
      expect(container.querySelector("code"), source).toHaveTextContent(code);
      cleanup();
    }

    for (const formula of ["x`", "\\text{`quoted'}", "f(`quoted')", "\\verb|`|", "x`\\text{hello `a `b}"]) {
      const source = `\\(${formula}\\)th **important** then \`code\`.`;
      const { container, rerender } = render(<MarkdownTextRenderer streaming>{source}</MarkdownTextRenderer>);
      const expectMathAndCode = () => {
        expect(container.querySelector(".katex-error"), formula).toBeNull();
        expect(container.querySelector("annotation")?.textContent, formula).toBe(formula);
        expect(screen.getByText("important").tagName, formula).toBe("STRONG");
        expect(screen.getByText("code").tagName, formula).toBe("CODE");
      };
      expectMathAndCode();
      rerender(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expectMathAndCode();
      cleanup();
    }

    const escaped = render(
      <MarkdownTextRenderer>{"Escaped \\$ref and &#36;defs, code `$x$`, math $a*b*c$ and $x_i$."}</MarkdownTextRenderer>,
    );
    expect(escaped.container).toHaveTextContent("Escaped $ref and $defs");
    expect(screen.getByText("$x$").tagName).toBe("CODE");
    expect([...escaped.container.querySelectorAll("annotation")].map((node) => node.textContent)).toEqual(["a*b*c", "x_i"]);
    expect(escaped.container.querySelector(".katex-error")).toBeNull();
  });

  it("renders single-dollar, display, and TeX math while keeping code delimiters literal", () => {
    const guarded = render(
      <MarkdownTextRenderer>
        {"Variables $x$ and powers $2^n$ render inline, while a price range $10-20$ stays literal."}
      </MarkdownTextRenderer>,
    );
    expect(guarded.container.querySelectorAll(".katex")).toHaveLength(2);
    expect(guarded.container).not.toHaveTextContent("$x$");
    expect(guarded.container).not.toHaveTextContent("$2^n$");
    expect(guarded.container).toHaveTextContent("$10-20$");
    cleanup();

    const listMath = render(
      <MarkdownTextRenderer>
        {[
          "- Fourier transform: $\\hat{f}(\\xi) = \\int_{-\\infty}^{+\\infty} f(x)e^{-2\\pi i x \\xi}\\, dx$",
          "- Taylor expansion: $e^x = \\sum_{n=0}^{\\infty} \\frac{x^n}{n!}$",
          "- KL divergence: $D_\\text{KL}(P || Q) = \\sum_x P(x) \\log \\frac{P(x)}{Q(x)}$",
          "- Quantum state: $\\psi = \\alpha|0\\rangle + \\beta|1\\rangle$",
        ].join("\n")}
      </MarkdownTextRenderer>,
    );
    expect(listMath.container.querySelectorAll(".katex")).toHaveLength(4);
    expect(listMath.container).not.toHaveTextContent("$\\hat{f}");
    expect(listMath.container).not.toHaveTextContent("$D_\\text");
    cleanup();

    const texInline = render(
      <MarkdownTextRenderer>{"Einstein wrote \\(E = mc^2\\) for mass-energy equivalence."}</MarkdownTextRenderer>,
    );
    expect(texInline.container.querySelector(".katex")).toBeInTheDocument();
    expect(texInline.container.querySelector(".katex-display")).toBeNull();
    expect(texInline.container).not.toHaveTextContent("\\(");
    expect(texInline.container).not.toHaveTextContent("\\)");
    cleanup();

    const texDisplay = render(<MarkdownTextRenderer>{"\\[x^2 + y^2 = z^2\\]"}</MarkdownTextRenderer>);
    expect(texDisplay.container.querySelector(".katex-display")).toBeInTheDocument();
    expect(texDisplay.container).not.toHaveTextContent("\\[");
    expect(texDisplay.container).not.toHaveTextContent("\\]");
    cleanup();

    const texInCode = render(
      <MarkdownTextRenderer highlightCode={false}>
        {"Inline `\\(x\\)` stays literal.\n\n```text\n\\[x^2\\]\n```"}
      </MarkdownTextRenderer>,
    );
    expect(texInCode.container.querySelector(".katex")).toBeNull();
    expect(screen.getByText("\\(x\\)").tagName).toBe("CODE");
    expect(screen.getByText("\\[x^2\\]")).toBeInTheDocument();
    cleanup();

    const multilineCode = render(
      <MarkdownTextRenderer highlightCode={false}>{"```latex\n$$C\n= x_i$$\n```"}</MarkdownTextRenderer>,
    );
    expect(multilineCode.container.querySelector(".katex")).toBeNull();
    expect(multilineCode.container).toHaveTextContent("$$C");
    expect(multilineCode.container).toHaveTextContent("= x_i$$");
    cleanup();

    for (const source of [
      "$$x_i$$ and $y_i$ afterwards.",
      "Before $$x_i$$ and $y_i$ afterwards.",
      "$$$\nx_i\n$$$\n\nAnd $y_i$ afterwards.",
      "$$\\text{cost: \\$} + x_i$$\n\nAnd $y_i$ afterwards.",
    ]) {
      const { container } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(container.querySelector(".katex-error"), source).toBeNull();
      expect(container.querySelectorAll(".katex"), source).toHaveLength(2);
      expect(container, source).toHaveTextContent("afterwards.");
      cleanup();
    }

    const explicitBlock = render(<MarkdownTextRenderer>{"$$x^2 + y^2 = z^2$$"}</MarkdownTextRenderer>);
    expect(explicitBlock.container.querySelector(".katex")).toBeInTheDocument();
  });

  it("preserves multiline dollar math, less-than comparisons, and TeX equations through streaming", () => {
    const attachedFormula = String.raw`C = \sum_i \underbrace{\alpha_i T_i}_{w_i}\, c_i`;
    const attachedSources = [
      "$$C\n" + attachedFormula.slice(2) + "$$",
      "$$\n" + attachedFormula + "$$",
      "$$" + attachedFormula + "\n$$",
      "$$\n" + attachedFormula + "\n$$",
    ];
    for (const streaming of [false, true]) {
      const { container, rerender } = render(<MarkdownTextRenderer>{""}</MarkdownTextRenderer>);
      for (const source of attachedSources) {
        rerender(
          <MarkdownTextRenderer streaming={streaming}>
            {source + "\n\nAfter the formula: $z_i$."}
          </MarkdownTextRenderer>,
        );
        expect(container.querySelector(".katex-error"), `streaming=${streaming}`).toBeNull();
        expect(container.querySelector(".katex-display annotation")?.textContent?.replace(/\s+/g, " "), `streaming=${streaming}`)
          .toBe(attachedFormula);
        expect(container.querySelectorAll(".katex"), `streaming=${streaming}`).toHaveLength(2);
        expect(container, `streaming=${streaming}`).toHaveTextContent("After the formula:");
      }
      cleanup();
    }

    const depthFormula = String.raw`\hat d(u,v) = \sum_{i} \frac{1}{z_i}\,\alpha_i\, T_i, \qquad T_i = \prod_{j<i}(1-\alpha_j)`;
    for (const streaming of [false, true]) {
      const { container } = render(
        <MarkdownTextRenderer streaming={streaming}>
          {"## Expected inverse depth\n\n$$\n" + depthFormula + "\n$$\n\n## Supervision loss\n\nThe next section stays visible."}
        </MarkdownTextRenderer>,
      );
      expect(container.querySelector(".katex-error"), `streaming=${streaming}`).toBeNull();
      expect(container.querySelector(".katex-display annotation")?.textContent, `streaming=${streaming}`).toBe(depthFormula);
      expect(screen.getByRole("heading", { name: "Supervision loss" }), `streaming=${streaming}`).toBeInTheDocument();
      expect(container, `streaming=${streaming}`).toHaveTextContent("The next section stays visible.");
      cleanup();
    }

    for (const source of ["$j<i$", "$$j<i$$", String.raw`\(j<i\)`, String.raw`\[j<i\]`]) {
      const { container, rerender } = render(<MarkdownTextRenderer>{""}</MarkdownTextRenderer>);
      rerender(<MarkdownTextRenderer streaming>{source}</MarkdownTextRenderer>);
      expect(container.querySelector(".katex-error"), source).toBeNull();
      expect(container.querySelector("annotation")?.textContent, source).toBe("j<i");
      rerender(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(container.querySelector(".katex-error"), source).toBeNull();
      expect(container.querySelector("annotation")?.textContent, source).toBe("j<i");
      cleanup();
    }

    for (const source of ["$j<i$", "$$j<i$$"]) {
      const { container, rerender } = render(<MarkdownTextRenderer>{""}</MarkdownTextRenderer>);
      for (let end = 1; end <= source.length; end += 1) {
        rerender(<MarkdownTextRenderer streaming>{source.slice(0, end)}</MarkdownTextRenderer>);
      }
      expect(container.querySelector(".katex-error"), source).toBeNull();
      expect(container.querySelector("annotation")?.textContent, source).toBe("j<i");
      cleanup();
    }

    const prefix = "$$\n" + String.raw`T_i = \prod_{j`;
    const comparison = prefix + "<i";
    const blockFormula = comparison + String.raw`}(1-\alpha_j)` + "\n$$";
    const blockContent = blockFormula + "\n\n## Supervision loss\n\nThe next section stays visible.";
    const blockStream = render(<MarkdownTextRenderer streaming>{prefix}</MarkdownTextRenderer>);
    blockStream.rerender(<MarkdownTextRenderer streaming>{comparison}</MarkdownTextRenderer>);
    expect(blockStream.container).toHaveTextContent("<i");
    for (const source of [blockFormula, blockContent]) {
      blockStream.rerender(<MarkdownTextRenderer streaming>{source}</MarkdownTextRenderer>);
      expect(blockStream.container.querySelector(".katex-error")).toBeNull();
      expect(blockStream.container.querySelector(".katex-display annotation")?.textContent).toBe(
        String.raw`T_i = \prod_{j<i}(1-\alpha_j)`,
      );
    }
    expect(screen.getByRole("heading", { name: "Supervision loss" })).toBeInTheDocument();
    expect(blockStream.container).toHaveTextContent("The next section stays visible.");
    blockStream.rerender(<MarkdownTextRenderer>{blockContent}</MarkdownTextRenderer>);
    expect(blockStream.container.querySelector(".katex-error")).toBeNull();
    expect(blockStream.container.querySelector(".katex-display annotation")?.textContent).toBe(
      String.raw`T_i = \prod_{j<i}(1-\alpha_j)`,
    );
    expect(screen.getByRole("heading", { name: "Supervision loss" })).toBeInTheDocument();
    expect(blockStream.container).toHaveTextContent("The next section stays visible.");
    cleanup();

    const codeComparison = render(
      <MarkdownTextRenderer streaming highlightCode={false}>
        {"Inline `$j<i$`.\n\n```latex\n$$\\prod_{j<i}(1-\\alpha_j)$$\n```"}
      </MarkdownTextRenderer>,
    );
    expect(codeComparison.container.querySelector(".katex")).toBeNull();
    expect(screen.getByText("$j<i$").tagName).toBe("CODE");
    expect(codeComparison.container).toHaveTextContent(String.raw`$$\prod_{j<i}(1-\alpha_j)$$`);
    cleanup();

    const partialMultiline = "$$C\n= \\sum_i c_i$$";
    const multilineStream = render(<MarkdownTextRenderer>{""}</MarkdownTextRenderer>);
    for (let end = 1; end <= partialMultiline.length; end += 1) {
      multilineStream.rerender(<MarkdownTextRenderer streaming>{partialMultiline.slice(0, end)}</MarkdownTextRenderer>);
    }
    expect(multilineStream.container.querySelector(".katex-error")).toBeNull();
    expect(multilineStream.container.querySelector("annotation")).toHaveTextContent("C = \\sum_i c_i");
    cleanup();

    const hfovFormula = String.raw`\tan\left(\frac{\mathrm{HFOV}}{2}\right)
=
\frac{X}{Z}`;
    const hfovSource = "Before\n\n\\[\n" + hfovFormula + "\n\n\\]\n\nAfter";
    for (const streaming of [false, true]) {
      const { container } = render(<MarkdownTextRenderer streaming={streaming}>{hfovSource}</MarkdownTextRenderer>);
      expect(container.querySelector(".katex-display annotation")?.textContent?.trim(), `streaming=${streaming}`).toBe(hfovFormula);
      expect(container.querySelector(".katex-error"), `streaming=${streaming}`).toBeNull();
      expect(container.querySelector("h1, h2"), `streaming=${streaming}`).toBeNull();
      expect(container, `streaming=${streaming}`).toHaveTextContent("Before");
      expect(container, `streaming=${streaming}`).toHaveTextContent("After");
      cleanup();
    }

    const unfinishedTex = render(<MarkdownTextRenderer streaming>{"\\[\n\\"}</MarkdownTextRenderer>);
    expect(unfinishedTex.container.textContent).not.toBe("");
    cleanup();

    const boxedTex = String.raw`\[
\boxed{
\mathrm{HFOV}
=

2\arctan\left(\frac{W}{2f_x}\right)
}
\]`;
    const boxedStream = render(<MarkdownTextRenderer streaming>{""}</MarkdownTextRenderer>);
    for (let end = 1; end <= boxedTex.length; end++) {
      boxedStream.rerender(<MarkdownTextRenderer streaming>{boxedTex.slice(0, end)}</MarkdownTextRenderer>);
    }
    boxedStream.rerender(<MarkdownTextRenderer streaming>{boxedTex + "\n\nFollowing paragraph"}</MarkdownTextRenderer>);
    expect(boxedStream.container.querySelectorAll(".katex-display")).toHaveLength(1);
    expect(boxedStream.container.querySelector(".katex-error")).toBeNull();
    expect(boxedStream.container.querySelector("h1, h2")).toBeNull();
    expect(boxedStream.container).toHaveTextContent("Following paragraph");
  });
});
