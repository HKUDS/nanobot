import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { MessageBlockMenuActions, MessageBubble } from "@/components/MessageBubble";
import { preloadMarkdownText } from "@/components/MarkdownText";
import MarkdownTextRenderer from "@/components/MarkdownTextRenderer";
import { PromptRail } from "@/components/thread/PromptRail";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import { ToastProvider } from "@/components/ui/toast";
import { setAppLanguage } from "@/i18n";
import { focusWithTab } from "./focus-with-tab";
import { parseWebuiThreadPayload } from "@/lib/api";
import * as clipboard from "@/lib/clipboard";
import { formatMessageEndTime } from "@/lib/format-time";
import { projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import { ThreadTranscript } from "@/lib/thread-transcript";
import type {
  CliAppInfo,
  McpPresetInfo,
  SlashCommand,
  ThreadProjectionEvent,
  UIMessage,
} from "@/lib/types";
import { createStreamClient } from "./stream-client";

const CLI_APPS: CliAppInfo[] = [
  {
    name: "zoom",
    display_name: "Zoom",
    category: "productivity",
    description: "Meetings",
    requires: "",
    source: "harness",
    entry_point: "cli-anything-zoom",
    install_supported: true,
    installed: true,
    available: true,
    status: "installed",
    logo_url: "https://example.invalid/zoom.svg",
    brand_color: "#0B5CFF",
    skill_installed: true,
  },
  {
    name: "krita",
    display_name: "Krita",
    category: "image",
    description: "Painting",
    requires: "",
    source: "harness",
    entry_point: "cli-anything-krita",
    install_supported: true,
    installed: false,
    available: false,
    status: "not_installed",
    logo_url: null,
    brand_color: "#3BABFF",
    skill_installed: false,
  },
];

const MCP_PRESETS: McpPresetInfo[] = [
  {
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
    logo_url: "https://example.invalid/browserbase.svg",
    brand_color: "#111827",
    required_fields: [],
    connection_summary: "https://mcp.browserbase.com/mcp",
  },
];

const SLASH_COMMANDS: SlashCommand[] = [
  {
    command: "/model",
    title: "Show or switch model",
    description: "Show the active model or switch to another configuration.",
    icon: "brain",
    lifecycle: "agent_turn_with_args",
    acceptsArgs: true,
  },
  {
    command: "/goal",
    title: "Start a goal",
    description: "Start a sustained goal.",
    icon: "activity",
    lifecycle: "agent_turn_with_args",
    acceptsArgs: true,
  },
  {
    command: "/new",
    title: "New chat",
    description: "Start a new chat.",
    icon: "square-pen",
    lifecycle: "finalize_active_turn",
    acceptsArgs: false,
  },
];

describe("MessageBubble", () => {
  beforeAll(preloadMarkdownText);
  afterEach(async () => {
    cleanup();
    await act(() => setAppLanguage("en"));
  });

  it("renders and copies literal output unchanged through live and paged history alongside ordinary Markdown", async () => {
    const raw = [
      "  Switched model preset to `raw`.",
      "__pycache__ <script>alert(\"raw\")</script>",
      "![capture](https://example.invalid/output.png)",
      "```mermaid",
      "graph TD; A-->B",
      "```",
      "$$x^2$$",
      "\x1b[31mred\x1b[0m",
      "[Subagent task completed]",
      "Task: print this",
      "Result:",
      "  literal result\t",
      "Summarize this naturally",
      "",
      "",
    ].join("\n");
    const shellEvents: ThreadProjectionEvent[] = [
      { event: "user_message", chat_id: "literal-chat", turn_id: "shell", turn_seq: 1, starts_turn: false, text: "!printf output" },
      { event: "message", chat_id: "literal-chat", turn_id: "shell", turn_seq: 2, render_as: "text", text: raw },
    ];
    const normalEvents: ThreadProjectionEvent[] = [
      { event: "user_message", chat_id: "literal-chat", turn_id: "normal", turn_seq: 1, starts_turn: true, text: "Explain the output" },
      { event: "message", chat_id: "literal-chat", turn_id: "normal", turn_seq: 2, text: "**Normal reply** [docs](https://example.invalid/docs)" },
      { event: "turn_end", chat_id: "literal-chat", turn_id: "normal", turn_seq: 3 },
    ];

    for (const source of ["live", "paged history"] as const) {
      const transcript = new ThreadTranscript();
      if (source === "live") {
        const { client, receive } = createStreamClient();
        const unsubscribe = client.onTranscript("literal-chat", (event) => {
          if (event.event === "user_message" || event.event === "message" || event.event === "turn_end") {
            transcript.project(event, { createId: () => crypto.randomUUID(), now: 1_800_000_000_000 });
          }
        });
        try {
          [...shellEvents, ...normalEvents].forEach(receive);
        } finally {
          unsubscribe();
          client.close();
        }
      } else {
        expect(transcript.accept(parseWebuiThreadPayload({
          schemaVersion: 3, projection: "events", events: normalEvents, completed_turn_ids: ["normal"],
          page: { before_cursor: "before-normal", has_more_before: true, user_message_offset: 1 },
        }), transcript.begin("initial"))).toBe(true);
        expect(transcript.accept(parseWebuiThreadPayload({
          schemaVersion: 3, projection: "events", events: shellEvents,
          page: { before_cursor: null, has_more_before: false, user_message_offset: 0 },
        }), transcript.begin("older"))).toBe(true);
      }
      const writeText = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(true);
      try {
        const { container } = render(<ThreadMessages messages={projectWebuiThreadMessages(transcript.messages)} />);
        const output = screen.getByTestId("plain-code-fallback");
        expect(output.textContent, source).toBe(raw);
        expect(output, source).toHaveClass("whitespace-pre-wrap");
        expect(output.querySelector("code")!.childNodes, source).toHaveLength(1);
        expect(output.querySelector("code")!.firstChild!.nodeType, source).toBe(Node.TEXT_NODE);
        expect((await screen.findByText("Normal reply")).tagName, source).toBe("STRONG");
        expect(container.querySelector("img, script, .katex, [data-testid='mermaid-block']"), source).toBeNull();
        expect(screen.getByRole("link", { name: "docs" }), source).toHaveAttribute("href", "https://example.invalid/docs");
        fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
        await waitFor(() => expect(writeText).toHaveBeenNthCalledWith(1, raw));
        const outputRow = output.closest<HTMLElement>("[data-thread-display-unit]")!;
        fireEvent.click(within(outputRow).getByRole("button", { name: "Copy" }));
        await waitFor(() => expect(writeText).toHaveBeenNthCalledWith(2, raw));
      } finally {
        writeText.mockRestore();
        cleanup();
      }
    }
  });

  it("preserves command receipt language and keeps Markdown after bang input unless render_as is text", async () => {
    const event = {
      event: "message", chat_id: "commands", text: "Switched model preset to `{count}`.\nRaw {preset}",
      turn_id: "switch", side_channel: true,
    } as const;
    for (const source of ["live", "history"] as const) {
      await act(() => setAppLanguage("en"));
      const transcript = new ThreadTranscript();
      if (source === "history") {
        transcript.accept(parseWebuiThreadPayload({ schemaVersion: 3, projection: "events", events: [event] }), transcript.begin("initial"));
      } else {
        const { client, receive } = createStreamClient();
        const off = client.onTranscript("commands", (message) => {
          if (message.event === "message") transcript.project(message, { createId: () => "reply", now: 42 });
        });
        try { receive(event); } finally { off(); client.close(); }
      }
      const { container } = render(<ThreadMessages messages={projectWebuiThreadMessages(transcript.messages)} />);
      const answer = container.querySelector("[data-assistant-message]");
      expect(answer, source).toHaveTextContent("Switched model preset to {count}.");
      await act(() => setAppLanguage("zh-CN"));
      expect(answer, source).toHaveTextContent("{count}");
      expect(answer, source).toHaveTextContent("Switched model preset to {count}.");
      expect(answer, source).toHaveTextContent("Raw {preset}");
      cleanup();
    }
    await act(() => setAppLanguage("en"));

    for (const render_as of [undefined, "TEXT"] as const) {
      const payload = parseWebuiThreadPayload({
        schemaVersion: 3, projection: "events", events: [
          { event: "user_message", chat_id: "chat", text: "!echo **ordinary output**", starts_turn: true, turn_id: "bang" },
          { event: "message", chat_id: "chat", text: "**ordinary output**", render_as, turn_id: "bang" },
        ],
      });
      const { container } = render(<ThreadMessages messages={projectWebuiThreadMessages(projectThreadEvents(payload.events))} />);
      await waitFor(() => expect(container.querySelector("[data-assistant-message] strong")?.textContent).toBe("ordinary output"));
      expect(screen.queryByTestId("plain-code-fallback"), String(render_as)).not.toBeInTheDocument();
      cleanup();
    }
  });

  it("shows fallback response sources while streaming and beside Copy, omitting normal sources", () => {
    for (const fallback of [false, undefined] as const) {
      const message: UIMessage = {
        id: "primary", role: "assistant", content: "Hello", createdAt: 1,
        responseSources: [{ provider: "openai_codex", model: "gpt", preset: "codex", fallback }],
      };
      render(<MessageBlockMenuActions message={message} />);
      expect(screen.getByRole("button", { name: "Copy" }), String(fallback)).toBeVisible();
      expect(screen.queryByRole("button", { name: /fallback/i }), String(fallback)).not.toBeInTheDocument();
      cleanup();
    }

    const message: UIMessage = {
      id: "actual", role: "assistant", content: "Hello", createdAt: 1,
      isStreaming: true,
      responseSources: [
        { provider: "openai_codex", model: "gpt", preset: "codex", fallback: false },
        { provider: "xai", model: "grok-4.5", preset: "grok", fallback: true },
      ],
    };
    const { container, rerender } = render(<ThreadMessages messages={[message]} isStreaming />);
    const streamingBadge = screen.getByRole("button", { name: /fallback model.*grok/i });
    expect(streamingBadge).toBeVisible();
    expect(streamingBadge).not.toHaveTextContent("grok");
    expect(screen.queryByText("codex")).not.toBeInTheDocument();
    expect(screen.queryByText("grok-4.5")).not.toBeInTheDocument();
    expect(container.querySelector("img")).toHaveAttribute("alt", "");
    fireEvent.error(container.querySelector("img")!);
    expect(streamingBadge).toBeVisible();
    rerender(<ThreadMessages messages={[{ ...message, isStreaming: false }]} />);
    const actions = screen.getByRole("button", { name: "Copy" }).parentElement!;
    const sideBadge = within(actions).getByRole("button", { name: /fallback model.*grok/i });
    expect(sideBadge).toBeVisible();
    expect(sideBadge).not.toHaveTextContent("grok");
    expect(screen.getAllByRole("button", { name: /fallback model.*grok/i })).toHaveLength(1);
    rerender(<ThreadMessages messages={[{ ...message, isStreaming: false, responseSources: undefined }]} />);
    expect(screen.queryByRole("button", { name: /fallback model/i })).not.toBeInTheDocument();

    render(<MessageBlockMenuActions sheet message={{ ...message, isStreaming: false }} />);
    expect(screen.getByRole("button", { name: /fallback model.*grok/i })).toHaveTextContent("grok");
    cleanup();
  });

  it("keeps untimed source details accessible and explains fallback badges on focus and click", async () => {
    for (const entry of [
      { name: "Review schedule", icon: "scheduled-automation", source: { kind: "cron", label: "Review schedule" } as const, responseSources: undefined },
      { name: "Release monitor", icon: "trigger", source: { kind: "local_trigger", label: "Release monitor" } as const, responseSources: undefined },
      {
        name: "This reply switched to a fallback model, answered by grok.", detail: "grok", source: undefined,
        responseSources: [{ provider: "xai", model: "grok-4.5", preset: "grok", fallback: true }],
      },
    ]) {
      render(<MessageBlockMenuActions message={{ id: "untimed", role: "assistant", content: "Reply", createdAt: 0, source: entry.source, responseSources: entry.responseSources }} />);
      if (entry.source) {
        const indicator = screen.getByRole("img", { name: entry.name });
        expect(indicator.querySelector(`svg[data-icon="${entry.icon}"]`)).toBeInTheDocument();
        expect(indicator).toHaveTextContent("");
        focusWithTab(indicator);
        expect(await screen.findByRole("tooltip")).toHaveTextContent(entry.name);
      } else {
        fireEvent.click(screen.getByRole("button", { name: entry.name }));
        expect(screen.getByRole("dialog")).toHaveTextContent(entry.detail);
      }
      cleanup();
    }

    await act(() => setAppLanguage("zh-CN"));
    const description = "本条回复已切换至备用模型，由 grok 回答。";
    render(<MessageBlockMenuActions message={{
      id: "fallback-info", role: "assistant", content: "你好", createdAt: 1,
      responseSources: [{ provider: "xai", model: "grok", preset: "grok", fallback: true }],
    }} />);
    const trigger = screen.getByRole("button", { name: description });
    focusWithTab(trigger);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(description);
    fireEvent.blur(trigger);
    fireEvent.click(trigger);
    const popover = await screen.findByRole("dialog", { name: description });
    expect(popover).toHaveTextContent(description);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.keyDown(popover, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: description })).not.toBeInTheDocument());
  });

  it("renders user pills, cross-session handles, temporary outlines, quotes, and compaction notices", () => {
    const compactionView = render(<MessageBubble message={{
      id: "compaction-1", role: "assistant", content: "", kind: "compaction", createdAt: Date.now(),
      compaction: { id: "compact-1", phase: "succeeded", announce: true },
    }} />);
    const notice = compactionView.container.querySelector("[data-context-compaction='succeeded']");
    expect(notice).toHaveAttribute("role", "status");
    expect(notice).toHaveAttribute("aria-live", "polite");
    expect(screen.getByText("Context compacted")).toBeInTheDocument();
    expect(notice).toHaveTextContent(/^Context compacted$/);
    cleanup();

    const stopped = { id: "stop", role: "system", content: "", kind: "turn_stopped", createdAt: 1 } as const;
    const stopView = render(<MessageBubble message={{ ...stopped, announceStop: true }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Response stopped");
    stopView.rerender(<MessageBubble message={stopped} />);
    expect(screen.getByText("Response stopped")).toBeVisible();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    cleanup();

    const pillView = render(<MessageBubble message={{ id: "u1", role: "user", content: "hello", createdAt: Date.now() }} />);
    const pill = screen.getByText("hello");
    expect(pillView.container.firstElementChild).toHaveClass("ms-auto", "flex");
    expect(pill.parentElement).toHaveAttribute("data-user-text-bubble", "true");
    expect(pill).toHaveClass("ms-auto", "w-fit", "text-start", "rounded-floating");
    expect(pill).toHaveTextContent("hello");
    cleanup();

    const sessionView = render(<MessageBubble message={{
      id: "session-message:message-1", role: "user", content: "Please review this.", createdAt: 1_700_000_000_123,
      sessionMessage: {
        message_id: "message-1",
        session: { id: "handle_0123456789abcdef0123456789abcdef", name: "mira-0123456789" },
      },
    }} />);
    const row = sessionView.container.querySelector("[data-session-message]")!;
    const handle = screen.getByText("@mira-0123456789");
    const sessionBubble = row.querySelector("[data-assistant-selectable]")!.parentElement!;
    expect(row).toHaveClass("me-auto", "w-fit", "max-w-[min(85%,36rem)]");
    expect(handle.parentElement!.parentElement).toBe(row);
    expect(sessionBubble).toHaveClass("relative", "rounded-floating", "bg-secondary/70", "px-4", "py-2");
    expect(sessionBubble).toContainElement(screen.getByText("Please review this."));
    cleanup();

    const tempMessage: UIMessage = { id: "u-temporary", role: "user", content: "private question", createdAt: Date.now() };
    const tempView = render(<MessageBubble message={tempMessage} temporary />);
    const tempBubble = screen.getByText("private question");
    expect(tempBubble).toHaveAttribute("data-temporary-message", "true");
    expect(tempBubble).toHaveClass("border-dashed", "border-muted-foreground/40", "bg-transparent");
    tempView.rerender(<MessageBubble message={tempMessage} />);
    expect(tempBubble).not.toHaveClass("border-dashed");
    expect(tempBubble).toHaveClass("user-message-surface", "bg-secondary/70");
    cleanup();

    const quoteMessage: UIMessage = {
      id: "u-quote", role: "user",
      content: "> [!QUOTE]\n> selected assistant excerpt\n\nWhat about this?",
      createdAt: Date.now(),
    };
    const quoteView = render(<MessageBubble message={quoteMessage} />);
    const quote = screen.getByLabelText("Quoted context");
    expect(quote).toHaveTextContent("selected assistant excerpt");
    expect(quote).not.toHaveAttribute("title");
    expect(screen.queryByText("Quoted context")).not.toBeInTheDocument();
    const messageBubble = screen.getByText("What about this?");
    expect(messageBubble).toBeInTheDocument();
    expect(quote).toHaveClass("rounded-floating");
    expect(messageBubble).toHaveClass("rounded-floating");
    quoteView.rerender(<MessageBubble message={{ ...quoteMessage, content: "> manually typed quote\n\nWhat about this?" }} />);
    expect(screen.queryByLabelText("Quoted context")).not.toBeInTheDocument();
  });

  it("seals pending text and media user messages on consumption while skipping already-consumed or cancelled messages", () => {
    const message: UIMessage = {
      id: "u-pending", role: "user", content: "One more detail", createdAt: Date.now(), deliveryStatus: "accepted",
    };
    const textView = render(<MessageBubble message={message} />);
    const bubble = screen.getByText(message.content);
    const originalClasses = bubble.className;

    textView.rerender(<MessageBubble message={{ ...message, processingStatus: "pending" }} />);
    expect(bubble).toHaveClass("user-message-surface-dashed");
    expect(bubble).toHaveAttribute("data-pending-edge", "pending");
    expect(bubble.querySelector("[data-pending-edge-overlay='pending']")).toBeInTheDocument();
    const waitingStatus = screen.getByRole("status");
    expect(waitingStatus).toHaveClass("sr-only");
    expect(waitingStatus).toHaveTextContent("Waiting to be processed");

    textView.rerender(<MessageBubble message={{ ...message, processingStatus: "consumed" }} />);
    expect(bubble.className).toBe(originalClasses);
    expect(bubble).toHaveAttribute("data-pending-edge", "sealing");
    const sealingOverlay = bubble.querySelector("[data-pending-edge-overlay='sealing']");
    expect(sealingOverlay).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    const endEvent = new Event("animationend", { bubbles: true });
    Object.defineProperty(endEvent, "animationName", { value: "pending-edge-seal" });
    fireEvent(sealingOverlay!, endEvent);
    expect(bubble).not.toHaveAttribute("data-pending-edge");
    expect(bubble.querySelector("[data-pending-edge-overlay]")).not.toBeInTheDocument();
    cleanup();

    const historyView = render(
      <MessageBubble message={{
        id: "u-history-consumed", role: "user", content: "Already consumed",
        createdAt: Date.now(), processingStatus: "consumed",
      }} />,
    );
    expect(historyView.container.querySelector("[data-pending-edge-overlay]")).not.toBeInTheDocument();
    const pending: UIMessage = {
      id: "u-waiting", role: "user", content: "Never picked up", createdAt: Date.now(), processingStatus: "pending",
    };
    historyView.rerender(<MessageBubble message={pending} />);
    expect(historyView.container.querySelector("[data-pending-edge-overlay='pending']")).toBeInTheDocument();
    historyView.rerender(<MessageBubble message={{ ...pending, processingStatus: undefined }} />);
    expect(historyView.container.querySelector("[data-pending-edge-overlay]")).not.toBeInTheDocument();
    cleanup();

    const mediaMessage: UIMessage = {
      id: "u-media-pending", role: "user", content: "", createdAt: Date.now(), processingStatus: "pending",
      media: [{ kind: "file", name: "notes.txt", url: "/api/files/notes.txt" }],
    };
    const mediaView = render(<MessageBubble message={mediaMessage} />);
    expect(mediaView.container.querySelector("[data-pending-edge-overlay='pending']")).toBeInTheDocument();
    mediaView.rerender(<MessageBubble message={{ ...mediaMessage, processingStatus: "consumed" }} />);
    const mediaSealing = mediaView.container.querySelector("[data-pending-edge-overlay='sealing']");
    expect(mediaSealing).toBeInTheDocument();
    const mediaEnd = new Event("animationend", { bubbles: true });
    Object.defineProperty(mediaEnd, "animationName", { value: "pending-edge-seal" });
    fireEvent(mediaSealing!, mediaEnd);
    expect(mediaView.container.querySelector("[data-pending-edge-overlay]")).not.toBeInTheDocument();
  });

  it("renders completed message branches with static wrapper classes and delivery status feedback", async () => {
    const messages: UIMessage[] = [
      { id: "u-persisted", role: "user", content: "Earlier question", createdAt: 1_700_000_000_000 },
      { id: "a-persisted", role: "assistant", content: "Earlier answer", createdAt: 1_700_000_001_000 },
      { id: "t-persisted", role: "tool", kind: "trace", content: "Earlier tool call", createdAt: 1_700_000_002_000 },
    ];
    for (const message of messages) {
      const { container, unmount } = render(<MessageBubble message={message} />);
      if (message.kind === "trace") {
        const disclosure = screen.getByRole("button", { expanded: false });
        fireEvent.click(disclosure);
        expect(disclosure).toHaveAttribute("aria-expanded", "true");
      }
      expect(await screen.findByText(message.content)).toBeVisible();
      for (const className of ["animate-in", "fade-in-0", "slide-in-from-bottom-1"]) {
        expect(container.firstElementChild).not.toHaveClass(className);
      }
      unmount();
    }

    const message: UIMessage = {
      id: "u-delivery",
      turnId: "turn-delivery",
      role: "user",
      content: "hello",
      createdAt: Date.now(),
      deliveryStatus: "sending",
    };
    const { container, rerender } = render(<MessageBubble message={message} />);
    const sendingStatus = screen.getByRole("status");
    expect(sendingStatus).toHaveClass("sr-only");
    expect(sendingStatus).toHaveTextContent("Sending");
    const deliveryBubble = screen.getByText("hello");
    expect(deliveryBubble).not.toHaveClass("opacity-65");
    expect(deliveryBubble).toHaveClass("user-message-surface-dashed");
    expect(deliveryBubble).toHaveAttribute("data-pending-edge", "pending");
    expect(deliveryBubble.querySelector("[data-pending-edge-overlay='pending']")).toBeInTheDocument();
    expect(container.querySelector("[data-sending-indicator]")).toBeInTheDocument();

    rerender(<MessageBubble message={{ ...message, deliveryStatus: "accepted" }} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(deliveryBubble).not.toHaveClass("user-message-surface-dashed");
    expect(deliveryBubble).toHaveAttribute("data-pending-edge", "sealing");
    const deliverySeal = deliveryBubble.querySelector("[data-pending-edge-overlay='sealing']");
    expect(deliverySeal).toBeInTheDocument();
    expect(container.querySelector("[data-sending-indicator]")).not.toBeInTheDocument();
    const sealEnd = new Event("animationend", { bubbles: true });
    Object.defineProperty(sealEnd, "animationName", { value: "pending-edge-seal" });
    fireEvent(deliverySeal!, sealEnd);
    expect(deliveryBubble).not.toHaveAttribute("data-pending-edge");

    rerender(<MessageBubble message={{ ...message, deliveryStatus: "failed", deliveryErrorKind: "message_too_big" }} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    const failedStatus = screen.getByRole("button", { name: "Not sent: Message too large" });
    expect(failedStatus).toHaveClass("text-destructive/80", "dark:text-red-400/80");
    expect(screen.getByText("hello")).not.toHaveClass("ring-1");
    expect(screen.getByText("hello")).not.toHaveClass("ring-destructive/30");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    focusWithTab(failedStatus);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Message too large");
    expect(tooltip).toHaveTextContent("The server rejected your last message because it exceeded the size limit.");
    expect(screen.getByRole("alert")).toHaveClass("sr-only");

    fireEvent.click(failedStatus);
    const dialog = await screen.findByRole("dialog", { name: "Message too large" });
    expect(dialog).toHaveTextContent("Message too large");
    expect(dialog).toHaveTextContent("The server rejected your last message because it exceeded the size limit.");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Message too large" })).not.toBeInTheDocument());
  });

  it("highlights slash commands, shell prefixes, and skill references while leaving invalid tokens plain", () => {
    render(<MessageBubble message={{ id: "u-command", role: "user", content: "/model gpt-5", createdAt: Date.now() }} slashCommands={SLASH_COMMANDS} />);
    const command = screen.getByTestId("message-slash-command");
    expect(command).toHaveTextContent("/model");
    expect(command).toHaveClass("font-normal", "transition-colors", "duration-150");
    expect(command).not.toHaveClass("font-mono");
    expect(command.getAttribute("style")).toContain("var(--inline-reference-highlight)");
    expect(command.firstElementChild).toHaveTextContent(/^\/$/);
    expect(command.firstElementChild).toHaveClass("opacity-90");
    expect(command.className).not.toMatch(/(?:^|\s)(?:bg-|border|ring|rounded)/);
    expect(command.parentElement).toHaveTextContent("/model gpt-5");
    expect(command.parentElement).toHaveClass("rounded-floating", "user-message-surface", "bg-secondary/70");
    cleanup();

    const invalidView = render(
      <MessageBubble message={{ id: "u-unknown-command", role: "user", content: "/unknown value", createdAt: Date.now() }} slashCommands={SLASH_COMMANDS} />,
    );
    expect(screen.queryByTestId("message-slash-command")).not.toBeInTheDocument();
    expect(screen.getByText("/unknown value")).toBeInTheDocument();
    invalidView.rerender(
      <MessageBubble message={{ id: "u-invalid-command", role: "user", content: "/new with-arguments", createdAt: Date.now() }} slashCommands={SLASH_COMMANDS} />,
    );
    expect(screen.queryByTestId("message-slash-command")).not.toBeInTheDocument();
    expect(screen.getByText("/new with-arguments")).toBeInTheDocument();
    cleanup();

    render(
      <MessageBubble
        message={{ id: "u-command-mention", role: "user", content: "/goal ask $github and @zoom to schedule the review", createdAt: Date.now() }}
        slashCommands={SLASH_COMMANDS}
        cliApps={CLI_APPS}
      />,
    );
    const goalCommand = screen.getByTestId("message-slash-command");
    const goalSkill = screen.getByTestId("message-skill-reference-github");
    expect(goalCommand).toHaveTextContent("/goal");
    expect(goalSkill).toHaveTextContent("$github");
    expect(goalCommand.className).toBe(goalSkill.className);
    expect(goalCommand.getAttribute("style")).toBe(goalSkill.getAttribute("style"));
    expect(screen.getByTestId("message-cli-mention-zoom")).toHaveTextContent("@Zoom");
    cleanup();

    for (const content of ["! ls", "  !pwd", '!echo "$github" @zoom\nWrite-Output "hello!"']) {
      const message: UIMessage = { id: "u-shell", role: "user", content, createdAt: Date.now() };
      const { container, rerender } = render(<MessageBubble message={message} cliApps={CLI_APPS} />);
      const prefix = screen.getByTestId("message-shell-prefix");
      expect(prefix, content).toHaveTextContent(/^!$/);
      expect(prefix, content).toHaveClass("font-normal");
      expect(prefix.style.color, content).toBe("var(--inline-reference-highlight)");
      expect(container.querySelector("[data-user-message-body]")?.textContent, content).toBe(content);
      rerender(<MessageBubble message={{ ...message, content: "Explain !pwd, please!" }} />);
      expect(screen.queryByTestId("message-shell-prefix"), content).not.toBeInTheDocument();
      expect(container.querySelector("[data-user-message-body]")?.textContent, content).toBe("Explain !pwd, please!");
      cleanup();
    }

    render(
      <MessageBubble message={{ id: "u-skill-reference", role: "user", content: "Ask $github to review this with @zoom", createdAt: Date.now() }} cliApps={CLI_APPS} />,
    );
    const skill = screen.getByTestId("message-skill-reference-github");
    expect(skill).toHaveTextContent(/^\$github$/);
    expect(skill).toHaveClass("font-normal", "transition-colors", "duration-150");
    expect(skill.getAttribute("style")).toContain("var(--inline-reference-highlight)");
    expect(skill.className).not.toMatch(/(?:^|\s)(?:bg-|border|ring|rounded)/);
    expect(skill).not.toHaveAttribute("title");
    expect(screen.getByTestId("message-cli-mention-zoom")).toHaveTextContent("@Zoom");
    expect(skill.parentElement).toHaveTextContent("Ask $github to review this with @Zoom");
    cleanup();

    render(<MessageBubble message={{ id: "u-plain-skill-reference", role: "user", content: "Try $unknown or $blocked-skill and $", createdAt: Date.now() }} />);
    expect(screen.getByTestId("message-skill-reference-unknown")).toHaveTextContent(/^\$unknown$/);
    expect(screen.getByTestId("message-skill-reference-blocked-skill")).toHaveTextContent(/^\$blocked-skill$/);
    const references = screen.getAllByTestId(/^message-skill-reference-/);
    expect(references).toHaveLength(2);
    expect(references[0].parentElement).toHaveTextContent("Try $unknown or $blocked-skill and $");
  });

  it("renders CLI app, MCP preset, and session mentions with punctuation and structured attachments", () => {
    render(
      <MessageBubble
        message={{
          id: "u-punctuation-mentions", role: "user", content: "@bime、@luma，@luma；@zoom：@browserbase。",
          sessionMentions: [
            { id: "handle_00000000000000000000000000000001", name: "bime", session_key: "websocket:pricing", title: "Pricing" },
            { id: "handle_00000000000000000000000000000002", name: "luma", session_key: "websocket:notes", title: "Notes" },
          ],
          createdAt: Date.now(),
        }}
        cliApps={CLI_APPS}
        mcpPresets={MCP_PRESETS}
      />,
    );
    expect(screen.getByTestId("message-session-mention-bime").closest("a"))
      .toHaveAttribute("href", "#/chat/websocket%3Apricing");
    const repeated = screen.getAllByTestId("message-session-mention-luma");
    expect(repeated).toHaveLength(2);
    for (const token of repeated) {
      expect(token.closest("a")).toHaveAttribute("href", "#/chat/websocket%3Anotes");
    }
    expect(screen.getByTestId("message-cli-mention-zoom")).toHaveTextContent("@Zoom");
    expect(screen.getByTestId("message-mcp-mention-browserbase")).toHaveTextContent("@Browserbase");
    cleanup();

    render(
      <MessageBubble
        message={{ id: "u-cli", role: "user", content: "Hi nano, please use @zoom to book a meeting, not @krita", createdAt: Date.now() }}
        cliApps={CLI_APPS}
      />,
    );
    const zoomToken = screen.getByTestId("message-cli-mention-zoom");
    expect(zoomToken).toHaveTextContent("@Zoom");
    expect(zoomToken).toHaveAttribute("title", "CLI app: Zoom (@zoom)");
    expect(zoomToken).toHaveClass("font-[550]");
    expect(zoomToken.className).not.toContain("rounded");
    expect(zoomToken.className).not.toContain("px-");
    expect(zoomToken).toHaveClass("text-foreground");
    expect(zoomToken.style.textShadow).toBe("");
    const logo = screen.getByTestId("message-cli-mention-logo-zoom");
    expect(logo).toHaveClass("h-[1.1em]", "w-[1.1em]", "rounded-[0.25em]", "top-1/2", "-translate-y-1/2");
    expect(logo.parentElement).toHaveClass("mr-1", "w-[1.1em]");
    expect(screen.queryByTestId("message-cli-mention-krita")).not.toBeInTheDocument();
    expect(screen.getByText(/not @krita/)).toBeInTheDocument();
    cleanup();

    render(
      <MessageBubble
        message={{
          id: "u-cli-attached", role: "user", content: "Please use @drawio for the diagram", createdAt: Date.now(),
          cliApps: [{
            name: "drawio", display_name: "Draw.io", category: "diagram",
            entry_point: "cli-anything-drawio", logo_url: "https://example.invalid/drawio.svg", brand_color: "#F08705",
          }],
        }}
        cliApps={[]}
      />,
    );
    expect(screen.getByTestId("message-cli-mention-drawio")).toHaveTextContent("@Draw.io");
    expect(screen.getByTestId("message-cli-mention-logo-drawio")).toBeInTheDocument();
    cleanup();

    render(
      <MessageBubble
        message={{ id: "u-mcp", role: "user", content: "Use @browserbase to inspect the checkout flow", createdAt: Date.now() }}
        mcpPresets={MCP_PRESETS}
      />,
    );
    const mcpToken = screen.getByTestId("message-mcp-mention-browserbase");
    expect(mcpToken).toHaveTextContent("@Browserbase");
    expect(mcpToken).toHaveAttribute("title", "MCP server: Browserbase (@browserbase)");
    expect(screen.getByTestId("message-mcp-mention-logo-browserbase")).toBeVisible();
    cleanup();

    render(
      <MessageBubble message={{
        id: "u-session", role: "user", content: "Use @收费设计 as context", createdAt: Date.now(),
        sessionMentions: [{ name: "收费设计", session_key: "websocket:pricing", title: "收费设计" }],
      }} />,
    );
    const sessionToken = screen.getByTestId("message-session-mention-收费设计");
    expect(sessionToken).toHaveTextContent("@收费设计");
    expect(sessionToken).toHaveAttribute("title", "Session: 收费设计");
    expect(sessionToken.closest("a")).toHaveAttribute("href", "#/chat/websocket%3Apricing");
    expect(sessionToken.closest("a")?.getAttribute("style")).toContain("text-decoration-color: var(--inline-token-highlight)");
  });

  it("uses saved CLI and MCP display names without rewriting or copying over original identifiers", async () => {
    const cases = (["cli", "mcp"] as const).flatMap((kind) => [
      ["linear", "Linear", "Linear"],
      ["iterm2", "iTerm2", "iTerm2"],
      ["drawio", "Draw.io", "Draw.io"],
      ["gimp", "GIMP", "GIMP"],
      ["google-drive", "Google Drive", "Google Drive"],
      ["1password-cli", "1Password CLI", "1Password CLI"],
      ["feishu-cli", "Feishu/Lark CLI", "Feishu/Lark CLI"],
      ["local-app", "  本地应用  ", "本地应用"],
      ["fallback-app", "   ", "fallback-app"],
    ].map(([name, displayName, expected]) => ({ kind, name, displayName, expected })));

    for (const { kind, name, displayName, expected } of cases) {
      const message: UIMessage = {
        id: "saved-app-name", role: "user", content: `Use @${name} please`, createdAt: 1,
        ...(kind === "cli"
          ? { cliApps: [{ name, display_name: displayName, category: "test", entry_point: name }] }
          : { mcpPresets: [{ name, display_name: displayName, category: "test", transport: "stdio" }] }),
      };
      render(<MessageBubble message={message} />);
      const token = screen.getByTestId(`message-${kind}-mention-${name}`);
      expect(token.textContent, `${kind}:${name}`).toBe(`@${expected}`);
      expect(token, `${kind}:${name}`).toHaveAttribute("title", `${kind === "cli" ? "CLI app" : "MCP server"}: ${expected} (@${name})`);
      expect(token, `${kind}:${name}`).toHaveClass("inline-flex", "items-baseline", "max-w-full", "[overflow-wrap:anywhere]");
      expect(token.firstElementChild, `${kind}:${name}`).toHaveClass("shrink-0");
      expect(token.lastElementChild, `${kind}:${name}`).toHaveClass("min-w-0", "font-semibold");
      expect(message.content, `${kind}:${name}`).toBe(`Use @${name} please`);
      cleanup();
    }

    const copy = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(true);
    try {
      render(<ThreadMessages messages={[{
        id: "copy-display-name", role: "user", content: "Please use @drawio", createdAt: 1,
        cliApps: [{ name: "drawio", display_name: "Draw.io", category: "diagram", entry_point: "drawio" }],
      }]} />);
      expect(screen.getByTestId("message-cli-mention-drawio")).toHaveTextContent("@Draw.io");
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      await waitFor(() => expect(copy).toHaveBeenCalledWith("Please use @drawio"));
    } finally {
      copy.mockRestore();
    }
  });

  it("copies user, assistant, and compact replies via Clipboard API, textarea fallback, and handles failures", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      await act(() => setAppLanguage("zh-CN"));
      const { container } = render(<ThreadMessages messages={[{
        id: "compact-empty", role: "assistant", content: "Nothing to compact.", createdAt: 1,
      }]} />);
      expect(screen.getByText("Nothing to compact.")).toBeInTheDocument();
      expect(container).toHaveTextContent("Nothing to compact.");
      fireEvent.click(screen.getByRole("button", { name: "复制" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("Nothing to compact."));
      cleanup();
      await act(() => setAppLanguage("en"));

      writeText.mockClear();
      render(<MessageBlockMenuActions message={{ id: "u-copy", role: "user", content: "Copy this user prompt.", createdAt: Date.now() }} />);
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      expect(writeText).toHaveBeenCalledWith("Copy this user prompt.");
      await waitFor(() => expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument());
      cleanup();

      writeText.mockClear();
      render(<MessageBlockMenuActions message={{ id: "a-copy", role: "assistant", content: "I can help with the next step.", createdAt: Date.now() }} />);
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      expect(writeText).toHaveBeenCalledWith("I can help with the next step.");
      await waitFor(() => expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument());
      cleanup();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }

    const copy = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(false);
    try {
      const message: UIMessage = { id: "copy-failed", role: "assistant", content: "A reply", createdAt: 1 };
      const { rerender } = render(<MessageBlockMenuActions message={message} />, { wrapper: ToastProvider });
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      const alert = await screen.findByRole("alert");
      expect(alert.closest("[data-toast-tone=error]")).not.toBeNull();
      expect(alert).toHaveTextContent("Could not copy. Please try again.");
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByRole("alert")).toBeVisible();
      expect(copy.mock.calls).toEqual([["A reply"], ["A reply"]]);
      copy.mockResolvedValueOnce(true);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByRole("button", { name: "Copied" })).toBeEnabled();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Copied" }));
      expect(await screen.findByRole("alert")).toBeVisible();
      rerender(<MessageBlockMenuActions message={{ ...message, content: "A different reply" }} />);
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    } finally {
      copy.mockRestore();
      cleanup();
    }

    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    try {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      render(<MessageBlockMenuActions message={{ id: "a-copy-fallback", role: "assistant", content: "Fallback copy reply.", createdAt: Date.now() }} />);
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      await waitFor(() => expect(execCommand).toHaveBeenCalledWith("copy"));
      cleanup();

      execCommand.mockClear();
      const rejectWrite = vi.fn().mockRejectedValue(new Error("not allowed"));
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: rejectWrite } });
      render(<MessageBlockMenuActions message={{ id: "a-copy-reject", role: "assistant", content: "Rejected clipboard copy.", createdAt: Date.now() }} />);
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      expect(rejectWrite).toHaveBeenCalledWith("Rejected clipboard copy.");
      await waitFor(() => expect(execCommand).toHaveBeenCalledWith("copy"));
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
      Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("renders fork actions, streaming action visibility, and assistant, user, media, and automation timestamps", () => {
    const onForkFromHere = vi.fn();
    render(
      <MessageBlockMenuActions
        message={{ id: "a-fork", role: "assistant", content: "branch after this answer", latencyMs: 1_200, createdAt: Date.now() }}
        onForkFromHere={onForkFromHere}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "New chat from here" }));
    expect(onForkFromHere).toHaveBeenCalledTimes(1);
    cleanup();

    const completedAt = Date.UTC(2026, 6, 25, 12, 34, 56);
    render(
      <MessageBlockMenuActions sheet message={{ id: "a-completed-at", role: "assistant", content: "Finished answer", latencyMs: 13_000, completedAt, createdAt: Date.now() }} />,
    );
    const completedTime = screen.getByRole("time");
    expect(completedTime).toHaveAttribute("data-assistant-completed-at");
    expect(completedTime).toHaveTextContent(formatMessageEndTime(completedAt));
    expect(completedTime).toHaveAttribute("dateTime", new Date(completedAt).toISOString());
    expect(completedTime).toHaveClass("tabular-nums");
    cleanup();

    render(
      <MessageBlockMenuActions sheet message={{ id: "a-created-at", role: "assistant", content: "Proactive answer", createdAt: completedAt }} />,
    );
    const fallbackTime = screen.getByRole("time");
    expect(fallbackTime).toHaveTextContent(formatMessageEndTime(completedAt));
    expect(fallbackTime).toHaveAttribute("dateTime", new Date(completedAt).toISOString());
    expect(fallbackTime).not.toHaveAttribute("data-assistant-completed-at");
    cleanup();

    render(
      <MessageBlockMenuActions sheet message={{ id: "u-created-at", role: "user", content: "A user message", createdAt: completedAt }} />,
    );
    const userTime = screen.getByRole("time");
    expect(userTime).toHaveAttribute("data-message-created-at");
    expect(userTime).toHaveTextContent(formatMessageEndTime(completedAt));
    expect(userTime).toHaveAttribute("dateTime", new Date(completedAt).toISOString());
    expect(userTime).not.toHaveAttribute("title");
    expect(userTime).toHaveProperty("tabIndex", -1);
    expect(userTime?.parentElement).toHaveAttribute("data-message-block-metadata");
    cleanup();

    const createdAt = Date.UTC(2026, 6, 25, 12, 34, 0);
    render(
      <MessageBlockMenuActions sheet message={{ id: "a-replayed-completion", role: "assistant", content: "Replayed answer", latencyMs: 13_000, createdAt }} />,
    );
    const replayedTime = screen.getByRole("time");
    expect(replayedTime).not.toHaveAttribute("data-assistant-completed-at");
    expect(replayedTime).toHaveTextContent(formatMessageEndTime(createdAt));
    cleanup();

    for (const [kind, label, icon] of [
      ["cron", "drink water", "scheduled-automation"],
      ["local_trigger", "Release monitor", "trigger"],
      ["trigger", "Deploy hook", "trigger"],
    ] as const) {
      render(
        <MessageBlockMenuActions sheet message={{
          id: `a-${kind}`, role: "assistant", content: "Automated update.",
          source: { kind, label }, completedAt, createdAt: completedAt - 1_000,
        }} />,
      );
      const cronTime = screen.getByRole("time");
      const automation = screen.getByText(label).closest<HTMLElement>("[data-automation-trigger]")!;
      expect(automation).toHaveTextContent(label);
      expect(automation).not.toHaveTextContent(/\btrigger\b/i);
      expect(automation.querySelector(`svg[data-icon="${icon}"]`)).toBeInTheDocument();
      expect(cronTime).toHaveTextContent(formatMessageEndTime(completedAt));
      expect(cronTime.compareDocumentPosition(automation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      cleanup();
    }

    render(
      <MessageBlockMenuActions sheet message={{
        id: "a-file", role: "assistant", content: "", createdAt: completedAt,
        media: [{ kind: "file", name: "report.csv", url: "/api/media/report.csv" }],
      }} />,
    );
    const mediaTime = screen.getByRole("time");
    expect(mediaTime).toHaveTextContent(formatMessageEndTime(completedAt));
    expect(mediaTime).toHaveAttribute("datetime", new Date(completedAt).toISOString());
    cleanup();

    render(<MessageBubble message={{ id: "a-streaming", role: "assistant", content: "", isStreaming: true, createdAt: Date.now() }} />);
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
    cleanup();

    const stableMessage: UIMessage = { id: "a-stable", role: "assistant", content: "Stable answer", isStreaming: true, createdAt: Date.now() };
    const stableView = render(<ThreadMessages messages={[stableMessage]} isStreaming />);
    const body = stableView.container.querySelector("[data-assistant-message]");
    expect(body).toHaveClass("relative", "w-full");
    stableView.rerender(<ThreadMessages messages={[{ ...stableMessage, isStreaming: false }]} />);
    expect(stableView.container.querySelector("[data-assistant-message]")).toBe(body);
    expect(screen.getByRole("button", { name: "Copy" })).toBeVisible();
    cleanup();

    const intermediate: UIMessage = { ...stableMessage, answerClosed: true };
    const turnView = render(<ThreadMessages messages={[intermediate]} isStreaming />);
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
    const continuation = { ...stableMessage, id: "next", content: "More text" };
    turnView.rerender(<ThreadMessages messages={[intermediate, continuation]} isStreaming />);
    expect(screen.getByText(continuation.content)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
    turnView.rerender(<ThreadMessages messages={[intermediate, { ...continuation, answerClosed: true }]} isStreaming />);
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
  });

  it("renders collapsible trace groups with lazy mounting and uninterrupted exit cleanup", async () => {
    render(<MessageBubble message={{
      id: "t1", role: "tool", kind: "trace", content: 'search "hk weather"',
      traces: ['weather("get")', 'search "hk weather"'], createdAt: Date.now(),
    }} />);
    const toggle = screen.getByRole("button", { name: /used 2 tools/i });
    const content = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(content).toHaveAttribute("data-state", "closed");
    expect(content).toHaveAttribute("inert");
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByText('weather("get")')).toBeInTheDocument();
    expect(screen.getByText('search "hk weather"')).toBeInTheDocument();
    expect(content).toHaveAttribute("data-state", "open");
    fireEvent.click(toggle);
    expect(content).toHaveAttribute("data-state", "closed");
    expect(content).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByText('weather("get")')).not.toBeInTheDocument();
    cleanup();

    const traces = Array.from({ length: 1000 }, (_, index) => `tool call ${index}`);
    render(<MessageBubble message={{
      id: "large-trace", role: "tool", kind: "trace", content: traces[0], traces, createdAt: Date.now(),
    }} />);
    const largeToggle = screen.getByRole("button", { name: /used 1000 tools/i });
    const largeContent = document.getElementById(largeToggle.getAttribute("aria-controls")!)!;
    expect(largeContent.querySelectorAll("li")).toHaveLength(0);
    fireEvent.click(largeToggle);
    expect(largeContent.querySelectorAll("li")).toHaveLength(1000);

    let finishExit!: () => void;
    const getAnimations = vi.fn(() => [{
      finished: new Promise<void>((resolve) => { finishExit = resolve; }),
    }]);
    Object.defineProperty(largeContent, "getAnimations", { value: getAnimations });
    fireEvent.click(largeToggle);
    expect(largeContent.querySelectorAll("li")).toHaveLength(1000);
    expect(largeContent).toHaveAttribute("inert");

    fireEvent.click(largeToggle);
    await act(async () => { finishExit(); });
    expect(largeContent.querySelectorAll("li")).toHaveLength(1000);
    expect(largeContent).not.toHaveAttribute("inert");

    fireEvent.click(largeToggle);
    expect(getAnimations).toHaveBeenCalledTimes(2);
    await act(async () => { finishExit(); });
    expect(largeContent.querySelectorAll("li")).toHaveLength(0);
    fireEvent.click(largeToggle);
    expect(largeContent.querySelectorAll("li")).toHaveLength(1000);
  });

  it("renders video players, retries failures locally, and preserves uploaded players through hydration", () => {
    const retryMsg: UIMessage = {
      id: "retry-video", role: "user", content: "watch", createdAt: 0,
      media: [{ kind: "video", name: "clip.webm", url: "/api/media/sig/clip" }],
    };
    const retryView = render(<MessageBubble message={retryMsg} />);
    const original = retryView.container.querySelector("video")!;
    fireEvent.error(original);
    expect(retryView.container.querySelector("video")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const retried = retryView.container.querySelector("video")!;
    expect(retried).toHaveAttribute("src", "/api/media/sig/clip");
    expect(retried).not.toBe(original);
    retryView.rerender(<MessageBubble message={{ ...retryMsg, media: [...retryMsg.media!] }} />);
    expect(retryView.container.querySelector("video")).toBe(retried);
    fireEvent.error(retried);
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    cleanup();

    const inlineView = render(<MessageBubble message={{
      id: "a1", role: "assistant", content: "here is the clip", createdAt: Date.now(),
      media: [{ kind: "video", url: "/api/media/sig/payload", name: "demo.mp4" }],
    }} />);
    expect(screen.getByText("here is the clip")).toBeInTheDocument();
    const inlineVideo = screen.getByLabelText(/video attachment/i);
    expect(inlineVideo.tagName).toBe("VIDEO");
    expect(inlineVideo).toHaveAttribute("src", "/api/media/sig/payload");
    expect(inlineVideo).toHaveAttribute("preload", "metadata");
    expect(inlineView.container.querySelector("video[controls]")).toBeInTheDocument();
    cleanup();

    const optimistic: UIMessage = {
      id: "optimistic-user", role: "user", content: "Watch this", createdAt: 1,
      turnId: "video-turn", turnPhase: "user", deliveryStatus: "sending",
      media: [{ kind: "video", name: "clip.webm" }],
    };
    const accepted: UIMessage = {
      ...optimistic, deliveryStatus: "accepted",
      media: [{ kind: "video", name: "clip.webm", url: "/api/media/sig/clip" }],
    };
    const uploadView = render(<ThreadMessages messages={[optimistic]} />);
    expect(screen.queryByLabelText(/video attachment/i)?.tagName).not.toBe("VIDEO");
    expect(screen.queryByText(/attachment unavailable/i)).not.toBeInTheDocument();
    uploadView.rerender(<ThreadMessages messages={[accepted]} />);
    const video = screen.getByLabelText(/video attachment/i);
    uploadView.rerender(<ThreadMessages messages={[{ ...accepted, id: "history-user" }]} />);
    expect(screen.getByLabelText(/video attachment/i)).toBe(video);
    expect(video).toHaveAttribute("src", "/api/media/sig/clip");
    uploadView.unmount();
    render(<ThreadMessages messages={[accepted]} />);
    expect(screen.getByLabelText(/video attachment/i)).toHaveAttribute("src", "/api/media/sig/clip");
  });

  it("renders inline image references, generated image sizing, SVG previews, and mislabeled HTML files", () => {
    render(<MessageBubble slashCommands={SLASH_COMMANDS} message={{
      role: "user", id: "borrowed", createdAt: 0,
      content: "/goal 改[Image #2: chart.png]，保留[Image #1: chart.png]，复查[Image #2: chart.png]。普通 chart.png。",
      media: [{ kind: "image", name: "chart.png", url: "" }, { kind: "image", name: "chart.png", url: "/api/media/signed/second" }],
    }} />);
    const second = screen.getAllByRole("button", { name: "[Image #2: chart.png]" });
    expect(second).toHaveLength(2);
    expect(second[0].parentElement).toHaveTextContent("/goal 改chart.png #2，保留chart.png #1，复查chart.png #2。普通 chart.png。");
    for (const ref of second) {
      fireEvent.click(ref);
      expect(document.activeElement?.querySelector("img")).toHaveAttribute("src", "/api/media/signed/second");
    }
    fireEvent.click(screen.getByRole("button", { name: "[Image #1: chart.png]" }));
    expect(document.activeElement).toHaveTextContent("Attachment unavailable");
    cleanup();

    const imageView = render(<MessageBubble message={{
      id: "a-image", role: "assistant", content: "done", createdAt: Date.now(),
      media: [{ kind: "image", url: "/api/media/sig/image", name: "generated.png" }],
    }} />);
    const image = imageView.container.querySelector("img")!;
    Object.defineProperties(image, { naturalWidth: { value: 1600 }, naturalHeight: { value: 900 } });
    fireEvent.load(image);
    const imageButton = screen.getByRole("button", { name: /view image/i });
    expect(imageButton).toHaveClass("rounded-control", "focus-visible:ring-2");
    expect(imageButton.style.width).toBe("448px");
    expect(imageButton.style.height).toBe("252px");
    expect(imageButton).not.toHaveAttribute("title");
    expect(image).toHaveClass("object-contain");
    cleanup();

    const htmlView = render(<MessageBubble message={{
      id: "a-html", role: "assistant", content: "file ready", createdAt: Date.now(),
      media: [{ kind: "image", url: "/api/media/sig/html", name: "index.html" }],
    }} />);
    expect(screen.getByRole("link", { name: "Download index.html" })).toHaveAttribute("download", "index.html");
    expect(screen.getByRole("button", { name: "index.html" })).toBeVisible();
    expect(htmlView.container.querySelector("img")).not.toBeInTheDocument();
    cleanup();

    const svgView = render(<MessageBubble message={{
      id: "a-svg", role: "assistant", content: "chart ready", createdAt: Date.now(),
      media: [{ kind: "file", url: "/api/media/sig/svg", name: "growth.svg" }],
    }} />);
    expect(screen.getByRole("button", { name: /view image: growth.svg/i })).toBeInTheDocument();
    expect(svgView.container.querySelector('img[src="/api/media/sig/svg"]')).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Download growth.svg" })).not.toBeInTheDocument();
  });

  it("renders streaming, completed, and compacted reasoning plus inline file path tooltips", async () => {
    render(<MessageBubble message={{
      id: "a-reasoning-streaming", role: "assistant", content: "", createdAt: Date.now(),
      reasoning: "Step 1: parse intent. Step 2: compute.", reasoningStreaming: true,
    }} />);
    const streamingPreview = screen.getByText("Step 1: parse intent. Step 2: compute.");
    expect(streamingPreview).toBeInTheDocument();
    expect(streamingPreview).toHaveClass("streaming-text-sheen");
    expect(streamingPreview).toHaveAttribute("data-sheen-text", "Step 1: parse intent. Step 2: compute.");
    expect(screen.queryByText("Thinking…")).not.toBeInTheDocument();
    const streamingToggle = screen.getByTestId("reasoning-row-toggle");
    expect(streamingToggle).toHaveAttribute("aria-expanded", "false");
    expect(streamingToggle).toHaveAccessibleName("Expand thinking");
    expect(screen.queryByTestId("reasoning-row-content")).not.toBeInTheDocument();
    cleanup();

    render(<MessageBubble message={{
      id: "a-reasoning-done", role: "assistant", content: "The answer is 42.", createdAt: Date.now(),
      reasoning: "hidden until expanded", reasoningStreaming: false,
    }} />);
    const donePreview = screen.getByText("hidden until expanded");
    expect(donePreview).toBeInTheDocument();
    expect(screen.getByText("The answer is 42.")).toBeInTheDocument();
    expect(donePreview.closest('[data-testid="reasoning-row"]')).toHaveClass("mb-2");
    expect(screen.queryByText("Thinking")).not.toBeInTheDocument();
    const doneToggle = screen.getByTestId("reasoning-row-toggle");
    expect(doneToggle).toHaveAttribute("aria-expanded", "false");
    expect(doneToggle).toHaveAccessibleName("Expand thinking");
    expect(screen.queryByTestId("reasoning-row-content")).not.toBeInTheDocument();
    cleanup();

    const mdReasoning = render(<MessageBubble message={{
      id: "a-reasoning-md", role: "assistant", content: "", createdAt: Date.now(),
      reasoning: "### Section title\n\nBody line.", reasoningStreaming: false,
    }} />);
    expect(screen.getByText("Section title Body line.")).toBeInTheDocument();
    expect(mdReasoning.container.textContent).not.toContain("###");
    expect(mdReasoning.container.querySelector("h3")).not.toBeInTheDocument();
    const mdToggle = screen.getByTestId("reasoning-row-toggle");
    expect(mdToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(mdToggle);
    expect(mdToggle).toHaveAttribute("aria-expanded", "true");
    expect(mdToggle).toHaveAccessibleName("Collapse thinking");
    const expandedReasoning = screen.getByTestId("reasoning-row-content");
    await waitFor(() => {
      expect(expandedReasoning.querySelector("h3")?.textContent).toBe("Section title");
    });
    expect(within(expandedReasoning).getByText("Body line.")).toBeInTheDocument();
    expect(mdReasoning.container.textContent).not.toContain("###");
    fireEvent.click(mdToggle);
    expect(mdToggle).toHaveAttribute("aria-expanded", "false");
    expect(mdToggle).toHaveAccessibleName("Expand thinking");
    cleanup();

    await import("@/components/MarkdownTextRenderer");
    try {
      render(<MessageBubble message={{
        id: "a-file-path", role: "assistant",
        content: "改动在 `webui/src/components/MarkdownTextRenderer.tsx` 和 `/Users/renxubin/.nanobot/workspace/minecraft-fps/index.html`。",
        createdAt: Date.now(),
      }} />);
      const references = await screen.findAllByTestId("inline-file-path");
      expect(references).toHaveLength(2);
      expect(references[0].parentElement).toHaveClass("align-baseline");
      expect(references[0].parentElement).toHaveClass("leading-[inherit]");
      expect(references[0]).toHaveClass("items-baseline");
      expect(references[0].textContent).toBe("webui/src/components/MarkdownTextRenderer.tsx");
      expect(references[1].textContent).toBe("/Users/renxubin/.nanobot/workspace/minecraft-fps/index.html");
      expect(references[1]).not.toHaveAttribute("title");
      expect(references[1]).toHaveAttribute("aria-label", "/Users/renxubin/.nanobot/workspace/minecraft-fps/index.html");

      vi.useFakeTimers();
      fireEvent.pointerMove(references[1].parentElement!);
      await act(async () => {
        vi.advanceTimersByTime(900);
      });
      expect(screen.getByRole("tooltip")).toHaveTextContent("/Users/renxubin/.nanobot/workspace/minecraft-fps/index.html");
    } finally {
      vi.useRealTimers();
    }
  });

  it("collapses user messages taller than half the viewport and restores them on toggle or resize", () => {
    let textHeight = 620;
    let resize: ResizeObserverCallback | undefined;
    const disconnect = vi.fn();
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-user-message-body") || this.parentElement?.hasAttribute("data-user-message-clip")) {
        return textHeight;
      }
      return 0;
    });
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { resize = callback; }
      observe() {}
      disconnect = disconnect;
    });

    try {
      const content = Array.from({ length: 24 }, (_, i) => `Line ${i + 1}: detailed release log entry`).join("\n");
      const { container, unmount } = render(
        <MessageBubble message={{ id: "u-long", role: "user", content, createdAt: Date.now() }} />,
      );

      const wrapper = container.querySelector("[data-user-text-bubble]")!;
      const toggle = screen.getByRole("button", { name: "Show more" });
      const chevron = toggle.querySelector("svg");
      const clip = container.querySelector("[data-user-message-clip]") as HTMLElement;
      expect(wrapper).toHaveAttribute("data-user-message-collapsible", "true");
      expect(wrapper).toHaveAttribute("data-user-message-collapsed", "true");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle).toHaveAttribute("data-thread-disclosure", "");
      expect(toggle.getAttribute("aria-controls")).toBe(container.querySelector("[data-user-message-body]")?.id);
      expect(toggle.querySelector("[data-user-message-stack]")).toHaveAttribute("data-state", "visible");
      expect(toggle.querySelector("[data-user-message-pull-tab]")).toBeInTheDocument();
      expect(chevron).toHaveAttribute("aria-hidden", "true");
      expect(chevron).not.toHaveClass("rotate-180");
      expect(clip).toHaveClass("user-message-collapsible-masked");
      expect(clip.style.height).toBe("304px");

      fireEvent.click(toggle);
      expect(wrapper).not.toHaveAttribute("data-user-message-collapsed");
      const collapseToggle = screen.getByRole("button", { name: "Show less" });
      expect(collapseToggle).toHaveAttribute("aria-expanded", "true");
      expect(collapseToggle.querySelector("[data-user-message-stack]")).toHaveAttribute("data-state", "hidden");
      expect(collapseToggle.querySelector("svg")).toHaveClass("rotate-180");
      expect(clip).not.toHaveClass("user-message-collapsible-masked");
      expect(clip.style.height).toBe("620px");

      fireEvent.click(collapseToggle);
      expect(wrapper).toHaveAttribute("data-user-message-collapsed", "true");
      expect(toggle.querySelector("svg")).not.toHaveClass("rotate-180");
      expect(clip.style.height).toBe("304px");

      textHeight = 320;
      act(() => { resize?.([], {} as ResizeObserver); });
      expect(wrapper).not.toHaveAttribute("data-user-message-collapsible");
      expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();

      unmount();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("uses logical RTL classes and stylesheets for message bubbles, markdown blockquotes/tables, and prompt rail", () => {
    const quoteView = render(<MessageBubble message={{
      id: "u-rtl",
      role: "user",
      content: "> [!QUOTE]\n> quoted excerpt\n\nRTL reply",
      createdAt: Date.now(),
    }} />);
    const quote = screen.getByLabelText("Quoted context");
    expect(quote).toHaveClass("ms-auto", "text-start");
    expect(quote).not.toHaveClass("ml-auto", "text-left");
    const userBody = quoteView.container.querySelector("[data-user-message-body]");
    expect(userBody).toHaveClass("ms-auto", "text-start");
    expect(userBody).not.toHaveClass("ml-auto", "text-left");
    cleanup();

    const traceView = render(<MessageBubble message={{
      id: "trace-rtl",
      role: "assistant",
      kind: "trace",
      content: "read_file",
      traces: ["read_file"],
      createdAt: Date.now(),
    }} />);
    const traceButton = screen.getByRole("button");
    const traceChevron = traceButton.querySelectorAll("svg")[1];
    expect(traceChevron).toHaveClass("ms-auto", "rtl:rotate-180");
    expect(traceChevron).not.toHaveClass("ml-auto", "rotate-90");
    fireEvent.click(traceButton);
    expect(traceChevron).toHaveClass("rotate-90");
    expect(traceChevron).not.toHaveClass("rtl:rotate-180");
    expect(traceView.container.querySelector("ul")).toHaveClass("border-s", "ps-3");
    cleanup();

    const mdView = render(
      <MarkdownTextRenderer>
        {"> RTL quote\n\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |"}
      </MarkdownTextRenderer>,
    );
    const prose = mdView.container.querySelector(".markdown-content");
    expect(prose).toHaveClass("prose-blockquote:border-s-2");
    expect(prose).not.toHaveClass("prose-blockquote:border-l-2");
    const table = mdView.container.querySelector("table");
    expect(table).toHaveClass(
      "[&_th]:text-start",
      "[&_th:not(:last-child)]:border-e",
      "[&_td:not(:last-child)]:border-e",
    );
    expect(table).not.toHaveClass(
      "[&_th]:text-left",
      "[&_th:not(:last-child)]:border-r",
      "[&_td:not(:last-child)]:border-r",
    );
    cleanup();

    const scrollRef = { current: document.createElement("div") };
    render(
      <PromptRail
        prompts={[
          { id: "p1", label: "First", preview: "First prompt", answerPreview: "First answer", createdAt: 1 },
          { id: "p2", label: "Second", preview: "Second prompt", answerPreview: "Second answer", createdAt: 2 },
        ]}
        userIds="p1,p2"
        onJumpToPrompt={vi.fn()}
        scrollRef={scrollRef}
      />,
    );
    const firstBtn = screen.getByRole("button", { name: /First/ });
    expect(firstBtn).toHaveClass("start-0");
    expect(firstBtn).not.toHaveClass("left-0");
    expect(firstBtn.querySelector('[data-testid="prompt-rail-marker"]')).toHaveClass("start-0");
    fireEvent.focus(firstBtn);
    const preview = screen.getByTestId("prompt-rail-preview");
    expect(preview).toHaveClass("start-10", "text-start");
    expect(preview).not.toHaveClass("left-10", "text-left");

    const threadViewportCss = readFileSync(resolve(process.cwd(), "src/components/thread/thread-viewport.css"), "utf8");
    const messageBubbleCss = readFileSync(resolve(process.cwd(), "src/components/message-bubble.css"), "utf8");
    const messageActionsCss = readFileSync(resolve(process.cwd(), "src/components/thread/message-actions.css"), "utf8");
    expect(threadViewportCss).toMatch(/\.thread-prompt-rail\s*\{[^}]*inset-inline-start:/s);
    expect(threadViewportCss).not.toMatch(/\.thread-prompt-rail\s*\{[^}]*\bleft:/s);
    expect(messageBubbleCss).toMatch(/\.user-message-sending-indicator\s*\{[^}]*inset-inline-end:/s);
    expect(messageActionsCss).toMatch(/\.message-side-actions\[data-side="right"\]\s*\{[^}]*inset-inline-start:/s);
    expect(messageActionsCss).toMatch(/\.message-side-actions\[data-side="left"\]\s*\{[^}]*inset-inline-end:/s);
  });
});
