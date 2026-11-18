import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  it("renders clickable markdown links in blue", () => {
    render(<MarkdownTextRenderer>[local server](http://127.0.0.1:7891/)</MarkdownTextRenderer>);

    const link = screen.getByRole("link", { name: "local server" });
    expect(link).toHaveAttribute("href", "http://127.0.0.1:7891/");
    expect(link).toHaveClass("text-content-link");
  });

  it.each(["#session/", "#/chat/"])("renders %s session references as same-tab links", (prefix) => {
    render(
      <MarkdownTextRenderer>
        {`We discussed this in [收费设计](${prefix}websocket%3Apricing).`}
      </MarkdownTextRenderer>,
    );

    const link = screen.getByRole("link", { name: "收费设计" });
    expect(link).toHaveAttribute("href", "#/chat/websocket%3Apricing");
    expect(link).not.toHaveAttribute("target");
    expect(link.getAttribute("style")).toContain(
      "text-decoration-color: var(--inline-reference-highlight)",
    );
    expect(link.firstElementChild?.getAttribute("style")).toContain(
      "color: var(--inline-reference-highlight)",
    );
  });

  it("links a channel topic by its canonical key, not its transport alias", () => {
    render(
      <MarkdownTextRenderer>
        {"[Saved topic](#session/telegram%3A123%3Atopic%3A5) and [transport alias](#session/channel.dG9waWM)"}
      </MarkdownTextRenderer>,
    );

    expect(screen.getByRole("link", { name: "Saved topic" })).toHaveAttribute("href", "#/chat/telegram%3A123%3Atopic%3A5");
    expect(screen.getByText(/transport alias/).closest("a")).toBeNull();
  });

  it("does not render active URL protocols from untrusted markdown", () => {
    const { container } = render(
      <MarkdownTextRenderer>
        {[
          "[JavaScript](javascript:alert(1))",
          "[Data](data:text/html,<script>alert(1)</script>)",
          "![Unsafe image](javascript:alert(2))",
        ].join(" ")}
      </MarkdownTextRenderer>,
    );

    expect(container).toHaveTextContent("JavaScript Data");
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("does not promote unsafe title-plus-URL items through preview metadata", () => {
    const { container } = render(
      <MarkdownTextRenderer>
        {[
          "- Unsafe script title",
          "  [javascript:alert(1)](javascript:alert(1))",
          "- Unsafe data title",
          "  [data:text/html,alert](data:text/html,alert)",
        ].join("\n")}
      </MarkdownTextRenderer>,
    );

    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("li.list-none, a, img")).toBeNull();
    expect(container).toHaveTextContent("javascript:alert(1)");
    expect(container).toHaveTextContent("data:text/html,alert");
  });

  it("keeps safe external, mail, relative, and fragment links", () => {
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

    expect(screen.getByRole("link", { name: "HTTPS" })).toHaveAttribute(
      "href",
      "https://example.com",
    );
    expect(screen.getByRole("link", { name: "Mail" })).toHaveAttribute(
      "href",
      "mailto:hello@example.com",
    );
    expect(screen.getByRole("link", { name: "Relative" })).toHaveAttribute(
      "href",
      "/docs/getting-started",
    );
    expect(screen.getByRole("link", { name: "Fragment" })).toHaveAttribute(
      "href",
      "#install",
    );
  });

  it("renders local file links as previewable file references", () => {
    const onOpenFilePreview = vi.fn();
    render(
      <MarkdownTextRenderer onOpenFilePreview={onOpenFilePreview}>
        {"Edited [hook.py](/Users/test/project/nanobot/agent/hook.py:12)"}
      </MarkdownTextRenderer>,
    );

    const reference = screen.getByTestId("inline-file-path");
    expect(reference).toHaveTextContent("hook.py");
    expect(reference).toHaveAttribute(
      "aria-label",
      "/Users/test/project/nanobot/agent/hook.py",
    );

    fireEvent.click(reference);

    expect(onOpenFilePreview).toHaveBeenCalledWith(
      "/Users/test/project/nanobot/agent/hook.py",
    );
  });

  it.each([
    { kind: "inferred", markdown: "Future file: `notes/missing.md`", path: "notes/missing.md", label: "notes/missing.md" },
    { kind: "explicit", markdown: "[Future report](notes/missing.md)", path: "notes/missing.md", label: "Future report" },
    { kind: "malformed explicit", markdown: "[Python code](／home/example/workspace/model_check.py)", path: "／home/example/workspace/model_check.py", label: "Python code" },
  ])("keeps unavailable $kind file references non-interactive", async ({ markdown, path, label }) => {
    const onOpenFilePreview = vi.fn();
    const resolve = vi.fn().mockResolvedValue(false);
    render(
      <FilePreviewAvailabilityProvider resolve={resolve}>
        <MarkdownTextRenderer onOpenFilePreview={onOpenFilePreview}>
          {markdown}
        </MarkdownTextRenderer>
      </FilePreviewAvailabilityProvider>,
    );

    const reference = screen.getByTestId("inline-file-path");
    expect(reference).toHaveTextContent(label);
    expect(reference).not.toHaveAttribute("role");
    expect(reference).toHaveClass("text-muted-foreground");
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(path));
    expect(reference).not.toHaveAttribute("role");
    expect(reference).not.toHaveAttribute("tabindex");

    fireEvent.click(reference);

    expect(onOpenFilePreview).not.toHaveBeenCalled();
  });

  it.each(["inferred", "explicit"])("keeps %s file references non-interactive when availability lookup fails", async (kind) => {
    const onOpenFilePreview = vi.fn();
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

    expect(reference).not.toHaveAttribute("role");
    expect(reference).not.toHaveAttribute("tabindex");
    expect(reference.textContent).toBe(kind === "inferred" ? "notes/locked.md" : "Unreadable report");
    fireEvent.click(reference);
    expect(onOpenFilePreview).not.toHaveBeenCalled();
  });

  it.each(["inferred", "explicit"])("makes available %s file references previewable after the probe succeeds", async (kind) => {
    const onOpenFilePreview = vi.fn();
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
    expect(reference).not.toHaveAttribute("role");
    expect(reference).toHaveClass("text-muted-foreground");
    const label = kind === "inferred" ? "notes/ready.md" : "Existing report";
    expect(reference.textContent).toBe(label);
    await waitFor(() => expect(resolve).toHaveBeenCalledWith("notes/ready.md"));
    await act(async () => resolveAvailability(true));
    await waitFor(() => expect(reference).toHaveAttribute("role", "button"));
    expect(reference).toHaveAttribute("tabindex", "0");
    expect(reference.textContent).toBe(label);

    fireEvent.click(reference);

    expect(onOpenFilePreview).toHaveBeenCalledWith("notes/ready.md");
  });

  it.each([
    "pytest tests/test_agent.py",
    "这是一段说明文字，最后引用 /tmp/sample.txt",
    String.raw`C:\Users\reader\My Docs\report.md`,
    "cat  \t~/My Docs/report.md",
  ])("preserves complete inferred file text: %s", (text) => {
    const { container } = render(<MarkdownTextRenderer>{`Before \`${text}\` after.`}</MarkdownTextRenderer>);

    expect(screen.getByTestId("inline-file-path").textContent).toBe(text);
    expect(container.querySelector("p")?.textContent).toBe(`Before ${text} after.`);
  });

  it("does not treat non-file hrefs as previews just because the label looks like a file", () => {
    const onOpenFilePreview = vi.fn();
    render(
      <MarkdownTextRenderer onOpenFilePreview={onOpenFilePreview}>
        {"Download [index.html](/api/media/sig/html)"}
      </MarkdownTextRenderer>,
    );

    expect(screen.queryByTestId("inline-file-path")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "index.html" })).toHaveAttribute(
      "href",
      "/api/media/sig/html",
    );
  });

  it("renders glob file links as plain text instead of preview targets", () => {
    const onOpenFilePreview = vi.fn();
    const { container } = render(
      <MarkdownTextRenderer onOpenFilePreview={onOpenFilePreview}>
        {"原始对话通常还在 [*.json](*.json)。"}
      </MarkdownTextRenderer>,
    );

    expect(screen.queryByTestId("inline-file-path")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "*.json" })).not.toBeInTheDocument();
    expect(container).toHaveTextContent("*.json");
  });

  it("keeps glob inline code as code instead of a file preview chip", () => {
    render(
      <MarkdownTextRenderer>
        {"检查 `src/**/*.json`。"}
      </MarkdownTextRenderer>,
    );

    expect(screen.queryByTestId("inline-file-path")).not.toBeInTheDocument();
    expect(screen.getByText("src/**/*.json").tagName).toBe("CODE");
  });

  it.each([120, 121, 260])("keeps %i-character inline code in the surrounding paragraph", (length) => {
    const text = "x".repeat(length);
    const { container } = render(<MarkdownTextRenderer>{`Before \`${text}\` after.`}</MarkdownTextRenderer>);
    const code = container.querySelector("code");

    expect(code).toHaveClass(length > 120 ? "markdown-wide-inline-code" : "markdown-inline-code");
    expect(code?.textContent).toBe(text);
    expect(code?.parentElement?.tagName).toBe("P");
    expect(code?.parentElement?.textContent).toBe(`Before ${text} after.`);
  });

  it("preserves spaces and tabs in parsed inline code", () => {
    const text = `begin  \t${"word ".repeat(30)}end`;
    const { container } = render(<MarkdownTextRenderer>{`Before \`${text}\` after.`}</MarkdownTextRenderer>);

    expect(container.querySelector("code")?.textContent).toBe(text);
  });

  it("keeps long inline code within a Markdown document preview", () => {
    const text = "x".repeat(160);
    const { container } = render(<MarkdownTextRenderer documentPath="/workspace/notes.md">{`Before \`${text}\` after.`}</MarkdownTextRenderer>);

    expect(container.querySelector("code")).toHaveClass("markdown-wide-inline-code");
    expect(container.querySelector("code")?.textContent).toBe(text);
  });

  it("keeps a long inferred file reference previewable", () => {
    const path = `${"segment/".repeat(20)}report.md`;
    const onOpenFilePreview = vi.fn();
    render(<MarkdownTextRenderer onOpenFilePreview={onOpenFilePreview}>{`Open \`${path}\`.`}</MarkdownTextRenderer>);

    const reference = screen.getByTestId("inline-file-path");
    expect(reference.textContent).toBe(path);
    expect(reference).toHaveAttribute("aria-label", path);
    fireEvent.click(reference);
    expect(onOpenFilePreview).toHaveBeenCalledWith(path);
  });

  it.each([
    ["complete", "\n```"],
    ["streaming", ""],
  ])("renders a %s fenced code block in one shell", (_state, closingFence) => {
    const { container } = render(
      <MarkdownTextRenderer highlightCode={false}>
        {"当前目录:\n\n```text\n/Users/renxubin/.nanobot/workspace" + closingFence}
      </MarkdownTextRenderer>,
    );

    expect(screen.getByText("/Users/renxubin/.nanobot/workspace")).toBeInTheDocument();
    expect(container.querySelectorAll("pre")).toHaveLength(1);
    expect(container.querySelector("pre div")).toBeNull();
  });

  it("renders bare fenced code blocks without crashing", () => {
    const { container } = render(
      <MarkdownTextRenderer highlightCode={false}>
        {"Some text\n\n```\ncode without language\n```"}
      </MarkdownTextRenderer>,
    );

    expect(screen.getByText("code without language")).toBeInTheDocument();
    expect(screen.queryByText("text")).not.toBeInTheDocument();
    expect(container.querySelector(".not-prose")).toHaveAttribute("data-language", "text");
    expect(container.querySelectorAll("pre")).toHaveLength(1);
  });


  it("renders markdown images as inline previews", () => {
    render(<MarkdownTextRenderer>![Diagram](/api/media/sig/payload)</MarkdownTextRenderer>);

    const image = screen.getByRole("img", { name: "Diagram" });
    expect(image).toHaveAttribute("src", "/api/media/sig/payload");
    expect(screen.getByRole("button", { name: "View image: Diagram" })).toBeInTheDocument();
  });

  it("renders markdown videos as inline players", () => {
    render(<MarkdownTextRenderer>![nanobot-intro.mp4](/api/media/sig/video)</MarkdownTextRenderer>);

    const video = screen.getByLabelText("Video attachment: nanobot-intro.mp4");
    expect(video.tagName).toBe("VIDEO");
    expect(video).toHaveAttribute("src", "/api/media/sig/video");
    expect(video).toHaveAttribute("controls");
    expect(screen.queryByRole("img", { name: "nanobot-intro.mp4" })).not.toBeInTheDocument();
  });

  it("renders markdown links with file-looking names as file attachments", () => {
    render(<MarkdownTextRenderer>![index.html](/api/media/sig/html)</MarkdownTextRenderer>);

    expect(screen.getByRole("link", { name: "Download index.html" })).toHaveAttribute("download", "index.html");
    expect(screen.getByRole("button", { name: "index.html" })).toBeVisible();
    expect(screen.queryByRole("img", { name: "index.html" })).not.toBeInTheDocument();
  });

  it("renders title plus url list items as compact link rows", () => {
    render(
      <MarkdownTextRenderer>
        {
          "Sources:\n\n- Polymarket — “When will GPT-5.6 be released?”\n  https://polymarket.com/event/when-will-gpt-5pt6-be-released\n- Polymarket — “GPT-5.6 released by...?”\n  https://polymarket.com/event/gpt-5pt6-released-by"
        }
      </MarkdownTextRenderer>,
    );

    expect(
      screen.getByRole("link", {
        name: "Open link: Polymarket — When will GPT-5.6 be released?",
      }),
    ).toHaveAttribute(
      "href",
      "https://polymarket.com/event/when-will-gpt-5pt6-be-released",
    );
    expect(
      screen.getByRole("link", {
        name: "Open link: Polymarket — GPT-5.6 released by...?",
      }),
    ).toHaveAttribute("href", "https://polymarket.com/event/gpt-5pt6-released-by");
    expect(screen.getByRole("link", { name: "Open link: Polymarket — GPT-5.6 released by...?" })).toHaveClass("text-content-link");
    expect(screen.queryByText("Polymarket · polymarket.com")).not.toBeInTheDocument();
  });

  it("does not require a source heading for compact link rows", () => {
    render(
      <MarkdownTextRenderer>
        {
          "Useful links:\n\n- Polymarket — “When will GPT-5.6 be released?”\n  https://polymarket.com/event/when-will-gpt-5pt6-be-released"
        }
      </MarkdownTextRenderer>,
    );

    expect(
      screen.getByRole("link", {
        name: "Open link: Polymarket — When will GPT-5.6 be released?",
      }),
    ).toHaveAttribute("href", "https://polymarket.com/event/when-will-gpt-5pt6-be-released");
  });

  it("keeps document title-plus-URL lists ordinary without loading favicons", () => {
    const { container } = render(
      <MarkdownTextRenderer documentPath="/workspace/notes.md">
        {"- Example source title\n  https://example.com/source"}
      </MarkdownTextRenderer>,
    );

    expect(container.querySelector("li")).toHaveTextContent("Example source title");
    expect(container.querySelector("li.list-none, img")).toBeNull();
    expect(screen.getByRole("link", { name: "https://example.com/source" }))
      .toHaveAttribute("href", "https://example.com/source");
    expect(screen.getByRole("link", { name: "https://example.com/source" })).toHaveClass("text-content-link");
  });

  it("falls back through favicon sources before showing a globe for compact link rows", () => {
    const { container } = render(
      <MarkdownTextRenderer>
        {
          "Useful links:\n\n- Savills Hong Kong Corporate Relocation — Corporate relocation services\n  https://www.savills.com.hk/services/corporate-relocation.aspx"
        }
      </MarkdownTextRenderer>,
    );
    const link = screen.getByRole("link", {
      name: "Open link: Savills Hong Kong Corporate Relocation — Corporate relocation services",
    });
    const favicon = () => link.querySelector("img");

    expect(favicon()).toHaveAttribute(
      "src",
      "https://favicon.im/www.savills.com.hk?larger=true",
    );

    fireEvent.error(favicon()!);
    expect(favicon()).toHaveAttribute(
      "src",
      "https://www.google.com/s2/favicons?domain=www.savills.com.hk&sz=64",
    );

    fireEvent.error(favicon()!);
    expect(favicon()).toHaveAttribute(
      "src",
      "https://icons.duckduckgo.com/ip3/www.savills.com.hk.ico",
    );

    fireEvent.error(favicon()!);
    expect(favicon()).toHaveAttribute(
      "src",
      "https://www.savills.com.hk/favicon.ico",
    );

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

    describe.each([
      { label: "static", streaming: false, preserveStreamingLayout: false },
      { label: "streaming", streaming: true, preserveStreamingLayout: false },
      { label: "preserved static", streaming: false, preserveStreamingLayout: true },
      { label: "preserved streaming", streaming: true, preserveStreamingLayout: true },
    ])("$label", ({ streaming, preserveStreamingLayout }) => {
      it("preserves the reported prose, emphasis, code, and three nested items", () => {
        const { container } = render(
          <MarkdownTextRenderer streaming={streaming} preserveStreamingLayout={preserveStreamingLayout}>
            {reportedMessage}
          </MarkdownTextRenderer>,
        );

        expectReportedList(container);
      });

      it("keeps prose links, multiple targets, and links in child items independent", () => {
        const { container } = render(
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

        expect(container.querySelectorAll("li")).toHaveLength(6);
        expect(container.querySelectorAll("ul ul")).toHaveLength(2);
        expect(container.querySelectorAll("code")).toHaveLength(2);
        expect(container.querySelector("strong")).toHaveTextContent("summary");
        expect(Array.from(container.querySelectorAll("a"), (link) => [
          link.textContent, link.getAttribute("href"),
        ])).toEqual([
          ["the guide", "https://example.com/guide"],
          ["first", "https://example.com/first"],
          ["second", "https://example.org/second"],
          ["child", "https://example.net/child"],
          ["https://example.com/parent", "https://example.com/parent"],
        ]);
        expect(container.querySelector(".list-none")).toBeNull();
      });

      it("does not compact same-line URLs, formatted titles, extra paragraphs, or URL commentary", () => {
        const { container } = render(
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

        expect(container.querySelectorAll("li")).toHaveLength(7);
        expect(container.querySelectorAll("a")).toHaveLength(8);
        expect(container.querySelector("strong")).toHaveTextContent("formatted");
        expect(container).toHaveTextContent("and more prose.");
        expect(container.querySelector("a[href='https://example.com/labelled']"))
          .toHaveTextContent(/^label$/);
        expect(container.querySelector("a[href='https://example.com/tooltip']"))
          .toHaveAttribute("title", "Keep this tooltip");
        expect(container.querySelector(".list-none")).toBeNull();
      });

      it("preserves ordered numbering and both task states even for title plus URL items", () => {
        const { container } = render(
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

        expect(container.querySelector("ol")).toHaveAttribute("start", "3");
        expect(container.querySelectorAll("ol > li")).toHaveLength(2);
        expect(container.querySelectorAll(".task-list-item")).toHaveLength(2);
        expect(Array.from(container.querySelectorAll("[data-task-checked]"), (marker) =>
          marker.getAttribute("data-task-checked"))).toEqual(["false", "true"]);
        expect(container.querySelectorAll("a")).toHaveLength(4);
        expect(container.querySelector(".list-none")).toBeNull();
      });

      it("still compacts standalone title and single URL items without a source heading", () => {
        const { container } = render(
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

        expect(screen.getByRole("link", { name: "Open link: Example — A useful title" }))
          .toHaveAttribute("href", "https://example.com/title");
        expect(screen.getByRole("link", { name: "Open link: Another useful title" }))
          .toHaveAttribute("href", "https://example.org/another");
        expect(screen.getByRole("link", { name: "Open link: Hard break title" }))
          .toHaveAttribute("href", "https://example.net/hard-break");
        expect(container.querySelectorAll("li.list-none")).toHaveLength(3);
        expect(container.querySelectorAll("img")).toHaveLength(3);
      });
    });

    it.each([false, true])("restores normal content when a preview gains more streamed content (preserve=%s)", (preserveStreamingLayout) => {
      const source = "- A useful title\n  https://example.com/title";
      const { container, rerender } = render(
        <MarkdownTextRenderer streaming preserveStreamingLayout={preserveStreamingLayout}>
          {source}
        </MarkdownTextRenderer>,
      );
      expect(container.querySelector("li")).toHaveClass("list-none");

      for (const suffix of [" and more text.", "\n  https://example.org/second", "\n  - Nested `code` stays visible."]) {
        rerender(
          <MarkdownTextRenderer streaming preserveStreamingLayout={preserveStreamingLayout}>
            {source + suffix}
          </MarkdownTextRenderer>,
        );
        expect(container.querySelector("li.list-none")).toBeNull();
        expect(container.querySelector("a")).toHaveTextContent(/^https:\/\/example.com\/title$/);
        expect(container).toHaveTextContent("A useful title");
      }
      expect(container.querySelector("ul ul code")).toHaveTextContent("code");
    });

    it.each([false, true])("keeps the list intact as streaming finishes (preserve=%s)", (preserveStreamingLayout) => {
      const { container, rerender } = render(
        <MarkdownTextRenderer streaming preserveStreamingLayout={preserveStreamingLayout}>
          {""}
        </MarkdownTextRenderer>,
      );
      for (const end of [reportedMessage.indexOf("  - 新 head"), reportedMessage.indexOf("  - 仅保留"), reportedMessage.length]) {
        rerender(
          <MarkdownTextRenderer streaming preserveStreamingLayout={preserveStreamingLayout}>
            {reportedMessage.slice(0, end)}
          </MarkdownTextRenderer>,
        );
        expect(container.querySelector("a[href$='/6269']")).toHaveTextContent(/^#6269$/);
        expect(container.querySelector("li.list-none")).toBeNull();
      }
      expectReportedList(container);
      rerender(
        <MarkdownTextRenderer preserveStreamingLayout={preserveStreamingLayout}>
          {reportedMessage}
        </MarkdownTextRenderer>,
      );
      expectReportedList(container);
    });
  });

  it("renders media attachments without an extra preview/code wrapper", () => {
    render(<MarkdownTextRenderer>![Diagram](/api/media/sig/payload)</MarkdownTextRenderer>);

    expect(screen.getByRole("img", { name: "Diagram" })).toHaveAttribute(
      "src",
      "/api/media/sig/payload",
    );
    expect(screen.getByRole("button", { name: "View image: Diagram" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Code" })).not.toBeInTheDocument();
  });

  it.each([false, true])("renders a safe subset of inline HTML (streaming=%s)", (streaming) => {
    const { container } = render(
      <MarkdownTextRenderer streaming={streaming}>
        {"<mark>高亮文本</mark>\n\n上标：x<sup>2</sup>\n下标：H<sub>2</sub>O"}
      </MarkdownTextRenderer>,
    );

    expect(container.querySelector("mark")).toHaveTextContent("高亮文本");
    expect(container.querySelector("sup")).toHaveTextContent("2");
    expect(container.querySelector("sub")).toHaveTextContent("2");
  });

  it.each([
    { streaming: true, preserveStreamingLayout: true },
    { streaming: false, preserveStreamingLayout: true },
    { streaming: false, preserveStreamingLayout: false },
  ])("renders bare HTML line breaks in table cells (streaming=$streaming, preserve=$preserveStreamingLayout)", (props) => {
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
  });

  it("keeps escaped, code, and attributed line break syntax literal", () => {
    const { container } = render(
      <MarkdownTextRenderer>
        {'Escaped: &lt;br&gt;. Code: `<br>`. Attributed: A<br title="note">B.'}
      </MarkdownTextRenderer>,
    );

    expect(container).toHaveTextContent('Escaped: <br>. Code: <br>. Attributed: A<br title="note">B.');
    expect(container.querySelector("code")).toHaveTextContent(/^<br>$/);
    expect(container.querySelector("br")).toBeNull();
  });

  it.each([false, true])("keeps unsafe HTML as text (streaming=%s)", (streaming) => {
    const { container } = render(
      <MarkdownTextRenderer streaming={streaming}>
        {"<script>alert(1)</script>\n\n<mark onclick=\"alert(1)\">bad</mark>"}
      </MarkdownTextRenderer>,
    );

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("mark")).toBeNull();
    expect(container).toHaveTextContent("<script>alert(1)</script>");
    expect(container).toHaveTextContent("<mark onclick=\"alert(1)\">bad</mark>");
  });

  it("keeps incomplete unsafe HTML inert throughout streaming", () => {
    const source = '<img src=x onerror="alert(1)">';
    const { container, rerender } = render(<MarkdownTextRenderer>{""}</MarkdownTextRenderer>);
    for (let end = 1; end <= source.length; end += 1) {
      rerender(<MarkdownTextRenderer streaming>{source.slice(0, end)}</MarkdownTextRenderer>);
      expect(container.querySelector("img, [onerror]")).toBeNull();
    }
    expect(container).toHaveTextContent(source);
  });

  it("renders safe details blocks", () => {
    const { container } = render(
      <MarkdownTextRenderer>
        {
          "<details><summary>点击展开更多内容</summary>\n\n这里是被折叠的内容。\n\n- 可以放列表\n\n</details>"
        }
      </MarkdownTextRenderer>,
    );

    expect(container.querySelector("details")).toBeInTheDocument();
    expect(container.querySelector("summary")).toHaveTextContent("点击展开更多内容");
    expect(screen.getByText("这里是被折叠的内容。")).toBeInTheDocument();
    expect(screen.getByText("可以放列表")).toBeInTheDocument();
    expect(container).not.toHaveTextContent("</details>");
  });

  it("renders task lists with compact static status markers", () => {
    const { container } = render(
      <MarkdownTextRenderer>
        {"- [x] 写 Markdown 示例\n- [x] 加点 emoji\n- [ ] 测试渲染效果"}
      </MarkdownTextRenderer>,
    );

    expect(container.querySelectorAll("input[type='checkbox']")).toHaveLength(0);
    expect(screen.getAllByTestId("markdown-task-checkbox")).toHaveLength(3);
    expect(container.querySelectorAll(".task-list-item")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /tasks/i })).not.toBeInTheDocument();
  });

  it("keeps loose ordered-list titles beside their markers", () => {
    const { container } = render(
      <MarkdownTextRenderer streaming>
        {
          "1. **一个约 16 MB 的 CLI 可执行文件**\n   - `~/.local/bin/inferencesh`\n   - `belt` 和 `infsh` 只是指向它的软链接。\n\n2. **登录凭据文件**\n   - `~/.inferencesh/config.json`\n   - 权限是 `600`。\n\n3. **Shell PATH 配置**\n   - `.zshrc`"
        }
      </MarkdownTextRenderer>,
    );

    const items = container.querySelectorAll("ol > li");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveClass("[&>p]:inline");
    expect(items[0].firstElementChild).toHaveTextContent(
      "一个约 16 MB 的 CLI 可执行文件",
    );
    expect(items[0].querySelector("ul")).toHaveTextContent(
      "~/.local/bin/inferencesh",
    );
  });

  it("renders GFM tables in a responsive data surface", () => {
    const { container } = render(
      <MarkdownTextRenderer>
        {
          "## Models\n\n| Model | Context | Price |\n| --- | ---: | ---: |\n| nanobot | 200k | $1 |\n\n## Notes"
        }
      </MarkdownTextRenderer>,
    );

    const surface = screen.getByTestId("markdown-data-table");
    expect(surface).toHaveClass("overflow-x-auto", "rounded-lg", "mb-5");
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

  it("does not add animation markup when a streamed response completes", () => {
    const { container, rerender } = render(
      <MarkdownTextRenderer streaming>春天</MarkdownTextRenderer>,
    );
    expect(container).toHaveTextContent("春天");
    expect(container.firstElementChild).not.toHaveClass("[&>*:last-child]:after:content-[var(--streamdown-caret)]");
    expect(container.querySelector("[data-sd-animate]")).not.toBeInTheDocument();

    rerender(<MarkdownTextRenderer>春天</MarkdownTextRenderer>);

    expect(container).toHaveTextContent("春天");
    expect(container.querySelector("[data-sd-animate]")).not.toBeInTheDocument();
  });

  it("does not create one DOM node per CJK character for long responses", () => {
    const { container } = render(
      <MarkdownTextRenderer streaming>{"长".repeat(6_001)}</MarkdownTextRenderer>,
    );

    expect(container.querySelector("[data-sd-animate]")).not.toBeInTheDocument();
    expect(container.querySelector("[data-nanobot-stream-unit]")).not.toBeInTheDocument();
  });

  it("stops repairing completed markdown without replacing the streaming layout", () => {
    const source = "The old snip_history() / _legal_history_tail() path was removed.\n\nA real maintenance cost.";
    const { container, rerender } = render(
      <MarkdownTextRenderer streaming preserveStreamingLayout>{source}</MarkdownTextRenderer>,
    );
    const firstParagraph = container.querySelector("p");
    expect(container.querySelector("p:last-child")?.textContent).toBe("A real maintenance cost._");

    rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);

    expect(container.querySelector("p:last-child")?.textContent).toBe("A real maintenance cost.");
    expect(container.querySelector("p")).toBe(firstParagraph);
  });

  it.each(["A literal trailing underscore_", "**unfinished emphasis", "_legal_history_tail()"])(
    "preserves completed source syntax: %s",
    (source) => {
      const { container } = render(
        <MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>,
      );
      expect(container.textContent).toBe(source);
    },
  );

  it("repairs incomplete streaming markdown without exposing syntax fragments", () => {
    const { container, rerender } = render(
      <MarkdownTextRenderer streaming>{"**partial answer"}</MarkdownTextRenderer>,
    );

    expect(container).toHaveTextContent("partial answer");
    expect(container).not.toHaveTextContent("**partial answer");

    rerender(
      <MarkdownTextRenderer streaming>
        {"[OpenAI](https://openai.com"}
      </MarkdownTextRenderer>,
    );
    expect(screen.queryByRole("link", { name: "OpenAI" })).not.toBeInTheDocument();
    expect(container).toHaveTextContent("OpenAI");

    rerender(
      <MarkdownTextRenderer streaming>
        {"[OpenAI](https://openai.com)"}
      </MarkdownTextRenderer>,
    );
    expect(screen.getByRole("link", { name: "OpenAI" })).toHaveAttribute(
      "href",
      "https://openai.com",
    );

    rerender(
      <MarkdownTextRenderer streaming highlightCode={false}>
        {"```ts\nconst value = 1;"}
      </MarkdownTextRenderer>,
    );
    expect(screen.getByText("const value = 1;")).toBeInTheDocument();
  });

  it("preserves semantic emphasis without leaking parser metadata into the DOM", () => {
    render(
      <MarkdownTextRenderer>
        {"**Important** and *careful* with [links](https://example.com)."}
      </MarkdownTextRenderer>,
    );

    expect(screen.getByText("Important").tagName).toBe("STRONG");
    expect(screen.getByText("careful").tagName).toBe("EM");
    expect(screen.getByRole("link", { name: "links" })).not.toHaveAttribute("node");
  });

  it.each([
    "~asdfdfasdf~",
    '至此，§3.1 的全部主张都已对应到公式 (1)~(6) 与代码行号。refiner 与 composition-aware loss 在公式 (7)~(15)，那两批已经讲过。',
  ])("keeps single tildes literal through streaming and completion: %s", (source) => {
    const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    expect(container.textContent).toBe(source);
    expect(container.querySelector("del")).toBeNull();

    for (let end = 1; end <= source.length; end += 1) {
      rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source.slice(0, end)}</MarkdownTextRenderer>);
      expect(container.querySelector("del")).toBeNull();
    }
    expect(container.textContent).toBe(source);

    rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    expect(container.textContent).toBe(source);
    expect(container.querySelector("del")).toBeNull();
  });

  it.each([false, true])("preserves double-tilde strikethrough and literal code (streaming=%s)", (streaming) => {
    const { container } = render(
      <MarkdownTextRenderer streaming={streaming}>
        {"~~old value~~ → new value, `~literal~` and `(1)~(6)`"}
      </MarkdownTextRenderer>,
    );

    expect(container.querySelectorAll("del")).toHaveLength(1);
    expect(container.querySelector("del")?.textContent).toBe("old value");
    expect(container.textContent).toBe("old value → new value, ~literal~ and (1)~(6)");
    expect([...container.querySelectorAll("code")].map(code => code.textContent))
      .toEqual(["~literal~", "(1)~(6)"]);
  });

  it("keeps CJK prose outside a bold bare URL through stream completion", () => {
    const url = "https://github.com/HKUDS/nanobot";
    const source = `实际跳转到 **${url}**，不是推文页面。`;
    const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    const assertLink = () => {
      const link = screen.getByRole("link", { name: url });
      expect(link).toHaveAttribute("href", url);
      expect(link.closest("strong")).not.toBeNull();
      expect(container.textContent).toBe(`实际跳转到 ${url}，不是推文页面。`);
    };
    assertLink();

    for (let end = 1; end <= source.length; end += 1) {
      rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source.slice(0, end)}</MarkdownTextRenderer>);
    }
    assertLink();
    rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    assertLink();
  });

  it.each([
    ["https://example.com/中文?q=测试", "，后续说明。"],
    ["https://example.com/a_(b)?x=1&y=2#section", "。后续说明"],
    ["www.example.com/path", "；后续说明"],
    ["https://例子.测试/路径", "，后续说明"],
    ["http://localhost:7891/path", "，后续说明"],
    ["https://example.com/foo*bar*baz", "，后续说明"],
    ["https://example.com/escaped%EF%BC%8Cpath", "，后续说明"],
  ])("bounds bare URL %s before CJK punctuation", (url, following) => {
    const { container } = render(<MarkdownTextRenderer>{url + following}</MarkdownTextRenderer>);
    expect(screen.getByRole("link", { name: url })).toHaveAttribute(
      "href", encodeURI(url.startsWith("www.") ? `http://${url}` : url).replace(/%25/g, "%"),
    );
    expect(container.textContent).toBe(url + following);
  });

  it("preserves explicit URL punctuation and literal URLs in code and escapes", () => {
    const url = "https://example.com/中文，测试";
    const { container } = render(
      <MarkdownTextRenderer highlightCode={false}>
        {`[Explicit](${url}) <${url}>\n\n\`**${url}**\`\n\n\`\`\`text\n**${url}**\n\`\`\`\n\n\\*\\*${url}\\*\\*`}
      </MarkdownTextRenderer>,
    );
    expect(screen.getByRole("link", { name: "Explicit" })).toHaveAttribute("href", encodeURI(url));
    expect(screen.getByRole("link", { name: url })).toHaveAttribute("href", encodeURI(url));
    expect(container.querySelector("strong")).toBeNull();
    expect(container.querySelector("code")?.textContent).toBe(`**${url}**`);
  });

  it("keeps GFM link boundaries before a partial Markdown resource containing CJK text", () => {
    const url = "https://example.com/path";
    const source = `${url}](中文，后续说明。`;
    const { container } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    expect(screen.getByRole("link", { name: url })).toHaveAttribute("href", url);
    expect(container.textContent).toBe(source);
  });

  it.each([
    ["**`ThreadTranscript` 已经朝这个方向走了一步：它把正文、来源覆盖和分页接纳集中起来，因此可以看作一个隐式的状态转换模型。**但“集中到一个类”不等于已经有清晰的状态机；还要看合法状态、输入事件、转换条件和不变量是否明确。", "ThreadTranscript", "CODE"],
    ["**参考 [说明](https://example.com) 的结论。**继续阅读。", "说明", "A"],
  ])("parses CJK emphasis around nested inline syntax: %s", (source, label, tag) => {
    const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    expect(screen.getByText(label).tagName).toBe(tag);
    expect(screen.getByText(label).closest("strong")).not.toBeNull();
    if (tag === "A") expect(screen.getByText(label)).toHaveAttribute("href", "https://example.com");
    expect(container.textContent).not.toContain("**");
    for (let end = 1; end <= source.length; end += 1) {
      rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source.slice(0, end)}</MarkdownTextRenderer>);
    }
    expect(screen.getByText(label).closest("strong")).not.toBeNull();
    rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    expect(screen.getByText(label).closest("strong")).not.toBeNull();
  });

  it("renders bold CJK text when more CJK text follows immediately", () => {
    render(
      <MarkdownTextRenderer streaming>
        {
          "**结论：目前看风险可控，没有发现常驻或可疑安装。**如果你之后不想再用，我可以帮你彻底卸载。"
        }
      </MarkdownTextRenderer>,
    );

    expect(
      screen.getByText("结论：目前看风险可控，没有发现常驻或可疑安装。").tagName,
    ).toBe("STRONG");
    expect(screen.getByText(/如果你之后不想再用/)).toBeInTheDocument();
  });

  it.each([
    ["**边界说明：**issue 只有截图，没有原始消息。", "issue 只有截图，没有原始消息。"],
    ["**边界说明：** issue 只有截图，没有原始消息。", " issue 只有截图，没有原始消息。"],
  ])("renders CJK bold labels before Latin text through stream completion: %s", (source, following) => {
    const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    expect(container.querySelector("strong")).toHaveTextContent("边界说明：");
    expect(container.textContent).toBe(`边界说明：${following}`);

    for (let end = 1; end <= source.length; end += 1) {
      rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source.slice(0, end)}</MarkdownTextRenderer>);
    }
    expect(container.querySelector("strong")).toHaveTextContent("边界说明：");
    rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    expect(container.querySelector("strong")).toHaveTextContent("边界说明：");
    expect(container.textContent).toBe(`边界说明：${following}`);
  });

  it.each([
    ["前文**「重点」**后文", "strong", "「重点」", "前文「重点」后文"],
    ["**日本語。**続き", "strong", "日本語。", "日本語。続き"],
    ["**한국어(설명)**입니다", "strong", "한국어(설명)", "한국어(설명)입니다"],
    ["*说明。*继续", "em", "说明。", "说明。继续"],
    ["**包含 *强调* 的结论。**继续", "strong em", "强调", "包含 强调 的结论。继续"],
    ["**English.** Next", "strong", "English.", "English. Next"],
    ["**中文。** 继续", "strong", "中文。", "中文。 继续"],
    ["**中文**。继续", "strong", "中文", "中文。继续"],
  ])("preserves emphasis grammar and CJK delimiter boundaries: %s", (source, selector, label, text) => {
    const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    expect(container.querySelector(selector)).toHaveTextContent(label);
    expect(container.textContent).toBe(text);
    rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    expect(container.querySelector(selector)).toHaveTextContent(label);
    expect(container.textContent).toBe(text);
    rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    expect(container.querySelector(selector)).toHaveTextContent(label);
    expect(container.textContent).toBe(text);
  });

  it.each([
    "**边界说明： **issue 只有截图，没有原始消息。",
    "** 边界说明：**继续说明。",
    "**English.**Next",
  ])("keeps invalid emphasis boundaries literal after streaming completes: %s", (source) => {
    const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    expect(container.querySelector("strong")).toBeNull();
    expect(container.textContent).toBe(source);
    rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    expect(container.querySelector("strong")).toBeNull();
    expect(container.textContent).toBe(source);
  });

  it("keeps literal bold markers in code and escaped text", () => {
    const { container } = render(
      <MarkdownTextRenderer highlightCode={false}>
        {"`**边界说明：**issue`\n\n```text\n**边界说明： **issue\n```\n\n\\*\\*边界说明：\\*\\*issue"}
      </MarkdownTextRenderer>,
    );
    expect(container.querySelector("strong")).toBeNull();
    expect(container).toHaveTextContent("**边界说明：**issue");
    expect(container).toHaveTextContent("**边界说明： **issue");
    expect(container.querySelector("p:last-child")?.textContent).toBe("**边界说明：**issue");
  });

  it.each([
    ["**结论：**继续 &amp; 其他说明。", "结论：继续 & 其他说明。"],
    ["**边界说明：**issue &amp; details", "边界说明：issue & details"],
    ["先写转义标点 \\#，然后 **结论：**继续说明。", "先写转义标点 #，然后 结论：继续说明。"],
    ["\\*\\*字面符号：\\*\\*issue 和 **结论：**继续说明。", "**字面符号：**issue 和 结论：继续说明。"],
    ["&#42;&#42;字面符号：&#42;&#42;issue 和 **结论：**继续说明。", "**字面符号：**issue 和 结论：继续说明。"],
    ["- 第一行\n  **结论：**继续 &amp; 其他说明。", "第一行\n结论：继续 & 其他说明。"],
  ])("parses CJK bold labels without reinterpreting decoded text: %s", (source, text) => {
    const { container, rerender } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    expect(container.querySelectorAll("strong")).toHaveLength(1);
    expect(container.textContent?.trim()).toBe(text);
    rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    expect(container.querySelectorAll("strong")).toHaveLength(1);
    rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    expect(container.querySelectorAll("strong")).toHaveLength(1);
    expect(container.textContent?.trim()).toBe(text);
  });

  it("adds line numbers to multiline fenced code without changing inline code", () => {
    render(
      <MarkdownTextRenderer highlightCode={false}>
        {"```ts\nconst one = 1;\nconst two = 2;\n```\n\nUse `one` next."}
      </MarkdownTextRenderer>,
    );

    expect(screen.getByText("1")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("one").tagName).toBe("CODE");
  });

  it("keeps dollar amounts from being parsed as inline math", () => {
    const { container } = render(
      <MarkdownTextRenderer>
        {
          "VBeats mentions $24 million, while Globe states a total of $130.6 million since founding."
        }
      </MarkdownTextRenderer>,
    );

    expect(container).toHaveTextContent(
      "VBeats mentions $24 million, while Globe states a total of $130.6 million since founding.",
    );
    expect(container.querySelector(".katex")).toBeNull();
  });

  it("keeps currency rates and later totals out of one inline math span", () => {
    const { container } = render(
      <MarkdownTextRenderer>
        {
          "费用预估为 **$0.10/5秒（720p）**，在余额内。我选择做一条 **8秒、16:9、带自然环境音** 的电影感梦幻片，预计约 **$0.16**，现在开始生成。"
        }
      </MarkdownTextRenderer>,
    );

    expect(container.querySelector(".katex")).toBeNull();
    expect(container).toHaveTextContent("$0.10/5秒（720p）");
    expect(container).toHaveTextContent("$0.16");
    expect(container.querySelectorAll("strong")).toHaveLength(3);
  });

  it.each([false, true])("preserves the reported dollar references through completion (streaming=%s)", (streaming) => {
    const source = dollarRefsFixture.replaceAll("\r\n", "\n");
    const { container, rerender } = render(
      <MarkdownTextRenderer streaming={streaming} preserveStreamingLayout>{source}</MarkdownTextRenderer>,
    );

    function expectReportedMessage() {
      const strong = [...container.querySelectorAll("strong")].map((element) => element.textContent);
      const code = [...container.querySelectorAll("code")].map((element) => element.textContent);
      expect(strong).toContain("已经有一份完整的 $ref 解析器");
      expect(code).toEqual(expect.arrayContaining(["_resolve_local_schema_ref", "~0", "~1", "$defs", "#/$defs/x", "#/definitions/x"]));
      expect(container.querySelector(".katex")).toBeNull();
      expect(container).toHaveTextContent("用一个词总结这个 PR");
    }

    expectReportedMessage();
    rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    expectReportedMessage();
  });

  it("keeps the reported formatting while its code span streams and after completion", () => {
    const source = dollarRefsFixture.replaceAll("\r\n", "\n");
    const codeStart = source.indexOf("`$defs`");
    const { container, rerender } = render(<MarkdownTextRenderer streaming preserveStreamingLayout>{""}</MarkdownTextRenderer>);

    for (const end of [codeStart, codeStart + 1, codeStart + 2, codeStart + 4, codeStart + 7, source.length]) {
      rerender(<MarkdownTextRenderer streaming preserveStreamingLayout>{source.slice(0, end)}</MarkdownTextRenderer>);
      expect(container.querySelector(".katex"), `code prefix length: ${end - codeStart}`).toBeNull();
      expect([...container.querySelectorAll("strong")].some((node) => node.textContent === "已经有一份完整的 $ref 解析器")).toBe(true);
    }
    rerender(<MarkdownTextRenderer preserveStreamingLayout>{source}</MarkdownTextRenderer>);
    expect(container.querySelector(".katex")).toBeNull();
    expect(screen.getByText("_resolve_local_schema_ref").tagName).toBe("CODE");
    expect(screen.getByText("$defs").tagName).toBe("CODE");
  });

  it.each([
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
  ])("preserves a closing dollar inside a complete code span: %s", (source) => {
    const { container } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    expect(container.querySelector("strong")).toHaveTextContent("$ref");
    expect(container.querySelector(".katex")).toBeNull();
    expect(container.querySelector("code:last-child")).toHaveTextContent("$defs");
  });

  it("keeps code immediately after a literal dollar renderable", () => {
    const { container } = render(<MarkdownTextRenderer>{"$`$defs`"}</MarkdownTextRenderer>);
    expect(container).toHaveTextContent("$$defs");
    expect(screen.getByText("$defs").tagName).toBe("CODE");
    expect(container.querySelector(".katex")).toBeNull();
  });

  it.each(["$x$km", "$x$2", "$a+b$meters"])("keeps inline math before an adjacent suffix: %s", (source) => {
    const { container } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector("annotation")?.textContent).toBe(source.slice(1, source.indexOf("$", 1)));
  });

  it.each(["$x`$", "$\\text{`value`}$", "$\\text{`\\$`}$", "$\\verb|`|$"])(
    "keeps literal backticks in valid inline math: %s", (source) => {
      const { container } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expect(container.querySelector(".katex-error")).toBeNull();
      expect(container.querySelector("annotation")?.textContent).toBe(source.slice(1, -1));
    },
  );

  it.each([
    ["A $x`$th`", "$th"],
    ["A $f(`x')$th`code`.", "x')$th"],
    ["A $\\verb|`|$th`code`.", "|$th"],
  ])("prefers complete code over a crossing single-dollar formula: %s", (source, code) => {
    const { container } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    expect(container.querySelector(".katex")).toBeNull();
    expect(container.querySelector("code")).toHaveTextContent(code);
  });

  it.each(["x`", "\\text{`quoted'}", "f(`quoted')", "\\verb|`|", "x`\\text{hello `a `b}"])(
    "keeps explicit TeX math separate from following Markdown code: %s", (formula) => {
      const source = `\\(${formula}\\)th **important** then \`code\`.`;
      const { container, rerender } = render(<MarkdownTextRenderer streaming>{source}</MarkdownTextRenderer>);
      function expectMathAndCode() {
        expect(container.querySelector(".katex-error")).toBeNull();
        expect(container.querySelector("annotation")?.textContent).toBe(formula);
        expect(screen.getByText("important").tagName).toBe("STRONG");
        expect(screen.getByText("code").tagName).toBe("CODE");
      }
      expectMathAndCode();
      rerender(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
      expectMathAndCode();
    },
  );

  it("preserves escaped dollar references, code, and ordinary inline formulas", () => {
    const { container } = render(
      <MarkdownTextRenderer>{"Escaped \\$ref and &#36;defs, code `$x$`, math $a*b*c$ and $x_i$."}</MarkdownTextRenderer>,
    );
    expect(container).toHaveTextContent("Escaped $ref and $defs");
    expect(screen.getByText("$x$").tagName).toBe("CODE");
    expect([...container.querySelectorAll("annotation")].map((node) => node.textContent)).toEqual(["a*b*c", "x_i"]);
    expect(container.querySelector(".katex-error")).toBeNull();
  });

  it("renders guarded single-dollar inline math", () => {
    const { container } = render(
      <MarkdownTextRenderer>
        {
          "Variables $x$ and powers $2^n$ render inline, while a price range $10-20$ stays literal."
        }
      </MarkdownTextRenderer>,
    );

    expect(container.querySelectorAll(".katex")).toHaveLength(2);
    expect(container).not.toHaveTextContent("$x$");
    expect(container).not.toHaveTextContent("$2^n$");
    expect(container).toHaveTextContent("$10-20$");
  });

  it("renders model-style single-dollar formula lists", () => {
    const { container } = render(
      <MarkdownTextRenderer>
        {[
          "- Fourier transform: $\\hat{f}(\\xi) = \\int_{-\\infty}^{+\\infty} f(x)e^{-2\\pi i x \\xi}\\, dx$",
          "- Taylor expansion: $e^x = \\sum_{n=0}^{\\infty} \\frac{x^n}{n!}$",
          "- KL divergence: $D_\\text{KL}(P || Q) = \\sum_x P(x) \\log \\frac{P(x)}{Q(x)}$",
          "- Quantum state: $\\psi = \\alpha|0\\rangle + \\beta|1\\rangle$",
        ].join("\n")}
      </MarkdownTextRenderer>,
    );

    expect(container.querySelectorAll(".katex")).toHaveLength(4);
    expect(container).not.toHaveTextContent("$\\hat{f}");
    expect(container).not.toHaveTextContent("$D_\\text");
  });

  it("renders TeX inline math delimiters", () => {
    const { container } = render(
      <MarkdownTextRenderer>{"Einstein wrote \\(E = mc^2\\) for mass-energy equivalence."}</MarkdownTextRenderer>,
    );

    expect(container.querySelector(".katex")).toBeInTheDocument();
    expect(container.querySelector(".katex-display")).toBeNull();
    expect(container).not.toHaveTextContent("\\(");
    expect(container).not.toHaveTextContent("\\)");
  });

  it("renders TeX display math delimiters", () => {
    const { container } = render(
      <MarkdownTextRenderer>{"\\[x^2 + y^2 = z^2\\]"}</MarkdownTextRenderer>,
    );

    expect(container.querySelector(".katex-display")).toBeInTheDocument();
    expect(container).not.toHaveTextContent("\\[");
    expect(container).not.toHaveTextContent("\\]");
  });

  it("keeps TeX delimiters inside code literal", () => {
    const { container } = render(
      <MarkdownTextRenderer highlightCode={false}>
        {"Inline `\\(x\\)` stays literal.\n\n```text\n\\[x^2\\]\n```"}
      </MarkdownTextRenderer>,
    );

    expect(container.querySelector(".katex")).toBeNull();
    expect(screen.getByText("\\(x\\)").tagName).toBe("CODE");
    expect(screen.getByText("\\[x^2\\]")).toBeInTheDocument();
  });

  it.each([false, true])("renders multiline dollar math with attached fences (streaming=%s)", (streaming) => {
    const formula = String.raw`C = \sum_i \underbrace{\alpha_i T_i}_{w_i}\, c_i`;
    const sources = [
      "$$C\n" + formula.slice(2) + "$$",
      "$$\n" + formula + "$$",
      "$$" + formula + "\n$$",
      "$$\n" + formula + "\n$$",
    ];
    const { container, rerender } = render(<MarkdownTextRenderer>{""}</MarkdownTextRenderer>);

    for (const source of sources) {
      rerender(
        <MarkdownTextRenderer streaming={streaming}>
          {source + "\n\nAfter the formula: $z_i$."}
        </MarkdownTextRenderer>,
      );
      expect(container.querySelector(".katex-error")).toBeNull();
      expect(container.querySelector(".katex-display annotation")?.textContent?.replace(/\s+/g, " ")).toBe(formula);
      expect(container.querySelectorAll(".katex")).toHaveLength(2);
      expect(container).toHaveTextContent("After the formula:");
    }
  });

  it.each([false, true])("preserves less-than comparisons in math and following content (streaming=%s)", (streaming) => {
    const formula = String.raw`\hat d(u,v) = \sum_{i} \frac{1}{z_i}\,\alpha_i\, T_i, \qquad T_i = \prod_{j<i}(1-\alpha_j)`;
    const { container } = render(
      <MarkdownTextRenderer streaming={streaming}>
        {"## Expected inverse depth\n\n$$\n" + formula + "\n$$\n\n## Supervision loss\n\nThe next section stays visible."}
      </MarkdownTextRenderer>,
    );

    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector(".katex-display annotation")?.textContent).toBe(formula);
    expect(screen.getByRole("heading", { name: "Supervision loss" })).toBeInTheDocument();
    expect(container).toHaveTextContent("The next section stays visible.");
  });

  it.each([
    "$j<i$",
    "$$j<i$$",
    String.raw`\(j<i\)`,
    String.raw`\[j<i\]`,
  ])("preserves less-than comparisons across math delimiters: %s", (source) => {
    const { container, rerender } = render(<MarkdownTextRenderer>{""}</MarkdownTextRenderer>);
    rerender(<MarkdownTextRenderer streaming>{source}</MarkdownTextRenderer>);
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector("annotation")?.textContent).toBe("j<i");

    rerender(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector("annotation")?.textContent).toBe("j<i");
  });

  it.each(["$j<i$", "$$j<i$$"])("preserves comparisons after partial streaming updates: %s", (source) => {
    const { container, rerender } = render(<MarkdownTextRenderer>{""}</MarkdownTextRenderer>);
    for (let end = 1; end <= source.length; end += 1) {
      rerender(<MarkdownTextRenderer streaming>{source.slice(0, end)}</MarkdownTextRenderer>);
    }
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector("annotation")?.textContent).toBe("j<i");
  });

  it("preserves a block formula and following section across streaming updates", () => {
    const prefix = "$$\n" + String.raw`T_i = \prod_{j`;
    const comparison = prefix + "<i";
    const formula = comparison + String.raw`}(1-\alpha_j)` + "\n$$";
    const content = formula + "\n\n## Supervision loss\n\nThe next section stays visible.";
    const { container, rerender } = render(<MarkdownTextRenderer streaming>{prefix}</MarkdownTextRenderer>);

    rerender(<MarkdownTextRenderer streaming>{comparison}</MarkdownTextRenderer>);
    expect(container).toHaveTextContent("<i");

    for (const source of [formula, content]) {
      rerender(<MarkdownTextRenderer streaming>{source}</MarkdownTextRenderer>);
      expect(container.querySelector(".katex-error")).toBeNull();
      expect(container.querySelector(".katex-display annotation")?.textContent).toBe(
        String.raw`T_i = \prod_{j<i}(1-\alpha_j)`,
      );
    }
    expect(screen.getByRole("heading", { name: "Supervision loss" })).toBeInTheDocument();
    expect(container).toHaveTextContent("The next section stays visible.");

    rerender(<MarkdownTextRenderer>{content}</MarkdownTextRenderer>);
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector(".katex-display annotation")?.textContent).toBe(
      String.raw`T_i = \prod_{j<i}(1-\alpha_j)`,
    );
    expect(screen.getByRole("heading", { name: "Supervision loss" })).toBeInTheDocument();
    expect(container).toHaveTextContent("The next section stays visible.");
  });

  it("keeps less-than comparisons literal inside streaming code", () => {
    const { container } = render(
      <MarkdownTextRenderer streaming highlightCode={false}>
        {"Inline `$j<i$`.\n\n```latex\n$$\\prod_{j<i}(1-\\alpha_j)$$\n```"}
      </MarkdownTextRenderer>,
    );
    expect(container.querySelector(".katex")).toBeNull();
    expect(screen.getByText("$j<i$").tagName).toBe("CODE");
    expect(container).toHaveTextContent(String.raw`$$\prod_{j<i}(1-\alpha_j)$$`);
  });

  it("keeps multiline dollar formulas in code literal", () => {
    const source = "$$C\n= x_i$$";
    const { container } = render(
      <MarkdownTextRenderer highlightCode={false}>{"```latex\n" + source + "\n```"}</MarkdownTextRenderer>,
    );
    expect(container.querySelector(".katex")).toBeNull();
    expect(container).toHaveTextContent("$$C");
    expect(container).toHaveTextContent("= x_i$$");
  });

  it.each([
    "$$x_i$$ and $y_i$ afterwards.",
    "Before $$x_i$$ and $y_i$ afterwards.",
    "$$$\nx_i\n$$$\n\nAnd $y_i$ afterwards.",
    "$$\\text{cost: \\$} + x_i$$\n\nAnd $y_i$ afterwards.",
  ])("preserves surrounding text and existing dollar syntax: %s", (source) => {
    const { container } = render(<MarkdownTextRenderer>{source}</MarkdownTextRenderer>);
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelectorAll(".katex")).toHaveLength(2);
    expect(container).toHaveTextContent("afterwards.");
  });

  it("renders the complete formula after partial streaming updates", () => {
    const source = "$$C\n= \\sum_i c_i$$";
    const { container, rerender } = render(<MarkdownTextRenderer>{""}</MarkdownTextRenderer>);
    for (let end = 1; end <= source.length; end += 1) {
      rerender(<MarkdownTextRenderer streaming>{source.slice(0, end)}</MarkdownTextRenderer>);
    }
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector("annotation")).toHaveTextContent("C = \\sum_i c_i");
  });

  it.each([false, true])("keeps TeX equations out of Markdown headings (streaming=%s)", (streaming) => {
    const formula = String.raw`\tan\left(\frac{\mathrm{HFOV}}{2}\right)
=
\frac{X}{Z}`;
    const source = "Before\n\n\\[\n" + formula + "\n\n\\]\n\nAfter";
    const { container } = render(
      <MarkdownTextRenderer streaming={streaming}>{source}</MarkdownTextRenderer>,
    );
    expect(container.querySelector(".katex-display annotation")?.textContent?.trim()).toBe(formula);
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector("h1, h2")).toBeNull();
    expect(container).toHaveTextContent("Before");
    expect(container).toHaveTextContent("After");
  });

  it("keeps an unfinished TeX command renderable when Remend adds a link suffix", () => {
    const { container } = render(
      <MarkdownTextRenderer streaming>{"\\[\n\\"}</MarkdownTextRenderer>,
    );
    expect(container.textContent).not.toBe("");
  });

  it("recovers a complete TeX equation after every streaming prefix", () => {
    const source = String.raw`\[
\boxed{
\mathrm{HFOV}
=

2\arctan\left(\frac{W}{2f_x}\right)
}
\]`;
    const { container, rerender } = render(<MarkdownTextRenderer streaming>{""}</MarkdownTextRenderer>);
    for (let end = 1; end <= source.length; end++) {
      rerender(<MarkdownTextRenderer streaming>{source.slice(0, end)}</MarkdownTextRenderer>);
    }
    rerender(<MarkdownTextRenderer streaming>{source + "\n\nFollowing paragraph"}</MarkdownTextRenderer>);
    expect(container.querySelectorAll(".katex-display")).toHaveLength(1);
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector("h1, h2")).toBeNull();
    expect(container).toHaveTextContent("Following paragraph");
  });

  it("still renders explicit math blocks", () => {
    const { container } = render(
      <MarkdownTextRenderer>{"$$x^2 + y^2 = z^2$$"}</MarkdownTextRenderer>,
    );

    expect(container.querySelector(".katex")).toBeInTheDocument();
  });
});
