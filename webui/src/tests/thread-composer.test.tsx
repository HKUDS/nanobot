import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ComposerUsagePopover } from "@/components/thread/ComposerUsagePopover";
import { ToastProvider } from "@/components/ui/toast";
import { COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS, ComposerDraftStore } from "@/lib/composer-draft";
import { encodeImage } from "@/lib/imageEncode";
import { SESSION_DRAG_TYPE } from "@/lib/session-drag";
import type { ChatSummary, CliAppInfo, McpPresetInfo, SlashCommand, WorkspaceScopePayload } from "@/lib/types";

function workspacePickerProps(scope: WorkspaceScopePayload) {
  const resolvePath = (path: string) => path.startsWith("~/") ? `/Users/test/${path.slice(2)}` : path;
  return {
    onLoadWorkspaceProjects: async () => ({
      schema_version: 1,
      default_access_mode: "default" as const,
      default_scope: scope,
      recent_projects: [],
      favorite_projects: [],
      controls: { can_change_project: true },
    }),
    onBrowseWorkspaceDirectories: async (path: string) => ({
      path: resolvePath(path), parent: null, entries: [], partial: false,
      truncated: false, host: "test-host", platform: "Linux",
    }),
    onResolveWorkspaceProject: async (path: string) => ({
      path: resolvePath(path), name: path.replace(/\\/g, "/").split("/").filter(Boolean).pop() || path,
    }),
    onFavoriteWorkspaceProject: async () => [],
  };
}

vi.mock("@/lib/imageEncode", () => ({
  encodeImage: vi.fn(async (file: File) => ({
    ok: true,
    dataUrl: `data:${file.type || "image/png"};base64,aW1hZ2U=`,
    bytes: Math.max(1, file.size),
    normalized: false,
  })),
}));

const COMMANDS: SlashCommand[] = [
  {
    command: "/stop",
    title: "Stop current task",
    description: "Cancel the active agent turn.",
    icon: "square",
    lifecycle: "stop_active_turn",
    acceptsArgs: false,
  },
  {
    command: "/inspect",
    title: "Inspect session",
    description: "Inspect a session.",
    icon: "history",
    argHint: "[n]",
    lifecycle: "side_channel",
    acceptsArgs: true,
  },
];

const CLI_APPS: CliAppInfo[] = [
  {
    name: "gimp",
    display_name: "GIMP",
    category: "image",
    description: "Image editing",
    requires: "",
    source: "harness",
    entry_point: "cli-anything-gimp",
    install_supported: true,
    installed: true,
    available: true,
    status: "installed",
    logo_url: "https://example.invalid/gimp.svg",
    brand_color: "#5C5543",
    skill_installed: true,
  },
  {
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
    logo_url: null,
    brand_color: "#E87D0D",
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
  {
    name: "figma",
    display_name: "Figma",
    category: "design",
    description: "Design context",
    docs_url: "https://figma.com",
    transport: "streamableHttp",
    requires: "Figma local app",
    note: "",
    install_supported: true,
    installed: true,
    configured: false,
    available: false,
    status: "missing_credentials",
    logo_url: null,
    brand_color: "#F24E1E",
    required_fields: [],
    connection_summary: "",
  },
];

function session(chatId: string, title: string, preview = "", handleName = title): ChatSummary {
  const key = `websocket:${chatId}`;
  const handleId = Array.from(chatId)
    .map((character) => character.codePointAt(0)?.toString(16).padStart(4, "0") ?? "0000")
    .join("")
    .padEnd(32, "0")
    .slice(0, 32);
  return {
    key,
    channel: "websocket",
    chatId,
    createdAt: null,
    updatedAt: null,
    title,
    preview,
    handle: {
      id: `handle_${handleId}`,
      name: handleName,
    },
  };
}

const ORIGINAL_INNER_HEIGHT = window.innerHeight;
const ORIGINAL_MEDIA_DEVICES = navigator.mediaDevices;

function mockBlobUrls() {
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn(() => "blob:composer-test"),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: vi.fn(),
  });
}

function stubVisualViewport({
  height,
  offsetTop = 0,
}: {
  height: number;
  offsetTop?: number;
}) {
  const target = new EventTarget();
  vi.stubGlobal("visualViewport", {
    width: 390,
    height,
    offsetTop,
    offsetLeft: 0,
    pageTop: offsetTop,
    pageLeft: 0,
    scale: 1,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  } as unknown as VisualViewport);
}

function resetComposerTest() {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Reflect.deleteProperty(window, "nanobotHost");
  if (ORIGINAL_MEDIA_DEVICES) {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: ORIGINAL_MEDIA_DEVICES,
    });
  } else {
    Reflect.deleteProperty(navigator, "mediaDevices");
  }
  window.localStorage.clear();
  Object.defineProperty(window, "innerHeight", {
    value: ORIGINAL_INNER_HEIGHT,
    configurable: true,
  });
}

afterEach(resetComposerTest);

function rect(init: Partial<DOMRect>): DOMRect {
  const top = init.top ?? 0;
  const left = init.left ?? 0;
  const width = init.width ?? 0;
  const height = init.height ?? 0;
  return {
    x: init.x ?? left,
    y: init.y ?? top,
    top,
    left,
    width,
    height,
    right: init.right ?? left + width,
    bottom: init.bottom ?? top + height,
    toJSON: () => ({}),
  };
}

function mockVoiceRecorder(blob = new Blob(["voice"], { type: "audio/webm" })) {
  const stopTrack = vi.fn();
  const getUserMedia = vi.fn(async () => ({
    getTracks: () => [{ stop: stopTrack }],
  }));
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });

  class FakeMediaRecorder {
    static isTypeSupported = vi.fn((type: string) => type === "audio/webm");

    state: RecordingState = "inactive";
    mimeType = blob.type;
    ondataavailable: ((event: BlobEvent) => void) | null = null;
    onstop: (() => void) | null = null;

    start() {
      this.state = "recording";
    }

    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: blob } as BlobEvent);
      this.onstop?.();
    }
  }

  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  return { getUserMedia, stopTrack };
}

function mockVoiceAudioInput(
  sample = 128,
  state: AudioContextState = "running",
  decodedChannels?: Float32Array[],
) {
  const decodeAudioDataMock = vi.fn(async () => {
    if (!decodedChannels) throw new Error("decodeAudioData not mocked");
    return {
      numberOfChannels: decodedChannels.length,
      sampleRate: 16_000,
      getChannelData: (channel: number) => decodedChannels[channel],
    } as AudioBuffer;
  });

  class FakeAudioContext {
    state = state;

    createMediaStreamSource() {
      return { connect: vi.fn(), disconnect: vi.fn() };
    }

    createAnalyser() {
      return {
        fftSize: 256,
        smoothingTimeConstant: 0,
        disconnect: vi.fn(),
        getByteTimeDomainData: (data: Uint8Array) => data.fill(sample),
      };
    }

    close = vi.fn(async () => undefined);
    decodeAudioData = decodeAudioDataMock;
    resume = vi.fn(async () => undefined);
  }

  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
    window.setTimeout(() => callback(performance.now()), 16) as unknown as number
  );
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) =>
    window.clearTimeout(id as unknown as number)
  );
  return { decodeAudioData: decodeAudioDataMock };
}

async function waitForVoiceCapture(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 700));
  });
}

function bytesFromDataUrl(dataUrl: string): Uint8Array {
  const [, base64 = ""] = dataUrl.split(",");
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.slice(offset, offset + length));
}

const MODEL_PRESETS = [
  { name: "kimi", model: "moonshot/kimi-k2.5", provider: "moonshot" },
  { name: "dflash", model: "deepseek/deepseek-v4-flash", provider: "deepseek" },
  { name: "dspro", model: "deepseek/deepseek-v4-pro", provider: "deepseek" },
];

function renderPresetComposer(
  variant: "thread" | "hero" = "thread",
  onManageModels?: () => void,
) {
  const onPresetChange = vi.fn();
  render(
    <ThreadComposer
      onSend={vi.fn()}
      modelLabel="kimi"
      modelPreset="kimi"
      modelProvider="moonshot"
      modelPresets={MODEL_PRESETS}
      onModelPresetChange={onPresetChange}
      onManageModels={onManageModels}
      placeholder={variant === "hero" ? "Ask anything..." : "Type your message..."}
      variant={variant}
    />,
  );
  return {
    badge: screen.getByRole("button", { name: "kimi" }),
    onPresetChange,
  };
}

function stubCoarsePointer(): void {
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: query.includes("pointer: coarse"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })));
}

describe("ThreadComposer", () => {
  it("locks rejected async sends, handles coarse vs precision Enter behavior, and dismisses touch keyboard", async () => {
    let resolveSend!: (accepted: boolean) => void;
    const onAsyncSend = vi.fn(() => new Promise<boolean>((resolve) => { resolveSend = resolve; }));
    render(<ThreadComposer onSend={onAsyncSend} placeholder="Type your message..." />);
    const asyncInput = screen.getByLabelText("Message input");
    expect(asyncInput).not.toHaveAttribute("enterkeyhint");
    fireEvent.change(asyncInput, { target: { value: "keep this pending draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(asyncInput).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    await act(async () => resolveSend(false));
    await waitFor(() => expect(asyncInput).toBeEnabled());
    expect(asyncInput).toHaveValue("keep this pending draft");

    resetComposerTest();
    const onDesktopSend = vi.fn();
    render(<ThreadComposer onSend={onDesktopSend} placeholder="Type your message..." />);
    const desktopInput = screen.getByLabelText("Message input");
    fireEvent.change(desktopInput, { target: { value: "desktop message" } });
    fireEvent.keyDown(desktopInput, { key: "Enter" });
    expect(onDesktopSend).toHaveBeenCalledWith("desktop message", undefined, undefined);

    resetComposerTest();
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query === "(hover: none) and (pointer: coarse)",
      media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const onTouchSend = vi.fn();
    render(<ThreadComposer onSend={onTouchSend} placeholder="Type your message..." />);
    const touchInput = screen.getByLabelText("Message input");
    await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
    expect(touchInput).not.toHaveFocus();
    touchInput.focus();
    expect(touchInput).toHaveFocus();
    fireEvent.change(touchInput, { target: { value: "hello from mobile" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
    expect(onTouchSend).toHaveBeenCalledWith("hello from mobile", undefined, undefined);
    expect(touchInput).toHaveValue("");
    expect(touchInput).not.toHaveFocus();

    resetComposerTest();
    stubCoarsePointer();
    const onCoarseSend = vi.fn();
    render(<ThreadComposer onSend={onCoarseSend} placeholder="Type your message..." slashCommands={COMMANDS} />);
    const coarseInput = screen.getByLabelText("Message input");
    expect(coarseInput).toHaveAttribute("enterkeyhint", "enter");
    fireEvent.change(coarseInput, { target: { value: "line one" } });
    const keyEvent = createEvent.keyDown(coarseInput, { key: "Enter" });
    fireEvent(coarseInput, keyEvent);
    expect(keyEvent.defaultPrevented).toBe(false);
    expect(onCoarseSend).not.toHaveBeenCalled();

    fireEvent.change(coarseInput, { target: { value: "/" } });
    expect(screen.getByRole("option", { name: /\/inspect/i })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(coarseInput, { key: "Enter" });
    expect(coarseInput).toHaveValue("/inspect ");
    expect(onCoarseSend).not.toHaveBeenCalled();
  });

  it("handles quoted context send/removal and defers fallback textarea autosizing until IME commits", async () => {
    const onSend = vi.fn();
    const onQuotedContextChange = vi.fn();
    render(
      <ThreadComposer
        onSend={onSend}
        placeholder="Type your message..."
        quotedContext="selected answer excerpt"
        focusRequest={1}
        onQuotedContextChange={onQuotedContextChange}
      />,
    );
    const input = screen.getByLabelText("Message input");
    await waitFor(() => expect(input).toHaveFocus());
    expect(screen.getByLabelText("Quoted context")).toHaveTextContent("selected answer excerpt");
    fireEvent.change(input, { target: { value: "What does this mean?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("What does this mean?", undefined, { quotedContext: "selected answer excerpt" });
    expect(onQuotedContextChange).toHaveBeenCalledWith(null);

    resetComposerTest();
    const passages = ["First\n\nparagraph", "Second", "Third", "Fourth"].map(text => ({ text }));
    render(<ThreadComposer quotedContext={passages} onSend={onSend} />);
    const toggle = screen.getByRole("button", { name: "Quotes (4)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(screen.getByLabelText("Quoted context")).toHaveTextContent("[4]Fourth");
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "Compare [1] and [4]" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenLastCalledWith("Compare [1] and [4]", undefined, {
      quotedContext: "[1] First\n\nparagraph\n\n[2] Second\n\n[3] Third\n\n[4] Fourth",
    });

    resetComposerTest();
    const onRemoveQuote = vi.fn();
    render(
      <ThreadComposer
        onSend={vi.fn()}
        placeholder="Type your message..."
        quotedContext="selected answer excerpt"
        onQuotedContextChange={onRemoveQuote}
      />,
    );
    const draftInput = screen.getByLabelText("Message input");
    fireEvent.change(draftInput, { target: { value: "keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));
    expect(onRemoveQuote).toHaveBeenCalledWith(null);
    expect(draftInput).toHaveValue("keep this draft");

    resetComposerTest();
    vi.stubGlobal("CSS", Object.assign(Object.create(CSS), { supports: () => false }));
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." />);
    const imeInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    Object.defineProperty(imeInput, "scrollHeight", { configurable: true, value: 120 });
    imeInput.style.height = "50px";
    fireEvent.input(imeInput, { target: { value: "zhongwen" }, isComposing: true });
    expect(imeInput.style.height).toBe("50px");
    fireEvent.input(imeInput, { target: { value: "中文" }, isComposing: false });
    expect(imeInput.style.height).toBe("120px");
  });

  it("renders hero/thread composer styles and intrinsic model preset labels", () => {
    render(<ThreadComposer onSend={vi.fn()} modelLabel="claude-opus-4-5" placeholder="Ask anything..." variant="hero" />);
    expect(screen.getByText("claude-opus-4-5")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Search" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Thinking" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Deep research" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Voice input" })).not.toBeInTheDocument();
    const heroInput = screen.getByPlaceholderText("Ask anything...");
    expect(heroInput.className).toContain("min-h-[78px]");
    expect(heroInput.className).toContain("text-composer");
    expect(heroInput.className).toContain("pt-[27px]");
    fireEvent.change(heroInput, { target: { value: "1" } });
    expect(heroInput.className).toContain("pt-[27px]");
    expect(heroInput.parentElement?.parentElement?.className).toContain("max-w-[var(--composer-content-width,58rem)]");

    resetComposerTest();
    render(
      <ThreadComposer
        onSend={vi.fn()}
        modelLabel="gpt-5.6-sol"
        modelPreset="gpt-5-6-sol"
        modelProvider="openai_codex"
        modelPresets={[
          { name: "gpt-5-6-sol", model: "openai-codex/gpt-5.6-sol", provider: "openai_codex" },
          ...MODEL_PRESETS,
        ]}
        onModelPresetChange={vi.fn()}
        placeholder="Ask anything..."
        variant="hero"
      />,
    );
    const longBadge = screen.getByRole("button", { name: "gpt-5.6-sol" });
    expect(longBadge).toHaveClass("w-fit", "max-w-[min(18rem,44vw)]");
    expect(longBadge).not.toHaveClass("w-[5.75rem]");
    expect(screen.getByText("gpt-5.6-sol")).toBeInTheDocument();

    resetComposerTest();
    render(
      <ThreadComposer
        onSend={vi.fn()}
        modelLabel="gpt-4o"
        modelProvider="openai"
        modelProviderLabel="OpenAI"
        placeholder="Type your message..."
      />,
    );
    expect(screen.getByText("gpt-4o")).toBeInTheDocument();
    const modelPill = screen.getByText("gpt-4o").closest(".composer-model-pill");
    expect(modelPill).toHaveClass("font-medium", "text-foreground/70");
    expect(modelPill).not.toHaveClass("font-semibold");
    const providerLogo = screen.getByTestId("composer-model-logo-openai");
    expect(providerLogo).toBeInTheDocument();
    for (const className of ["border", "bg-background"]) {
      expect(providerLogo).not.toHaveClass(className);
    }
    const threadInput = screen.getByPlaceholderText("Type your message...");
    expect(threadInput.className).toContain("min-h-[50px]");
    expect(threadInput.className).toContain("text-composer");
    expect(threadInput.parentElement?.parentElement?.className).toContain("max-w-[var(--composer-content-width,49.5rem)]");
    expect(threadInput.parentElement?.parentElement?.className).toContain("rounded-panel");
    expect(threadInput.parentElement?.parentElement?.className).not.toContain("shadow-");
    expect(screen.getByRole("button", { name: "Send message" }).className).toContain("bg-foreground");
    expect(screen.queryByText(/Enter to send/)).not.toBeInTheDocument();
  });

  it("switches model presets via click picker, settings footer, long-press drag, and hero mode", async () => {
    const first = renderPresetComposer();
    expect(first.badge).toHaveClass("h-9", "w-fit");
    fireEvent.click(first.badge);
    const picker = screen.getByRole("dialog", { name: "Switch model" });
    expect(picker).toHaveClass("w-[min(18rem,calc(100vw-2rem))]");
    expect(first.badge).toHaveClass("w-fit");
    expect(first.badge.querySelector(".composer-model-pill")).not.toHaveClass("w-full");
    expect(within(picker).getAllByRole("option")).toHaveLength(3);
    expect(within(picker).getByRole("option", { name: "dflash" })).toHaveTextContent(/dflash\s*deepseek-v4-flash/);
    expect(within(picker).getByRole("option", { name: "kimi" })).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(within(picker).getByRole("option", { name: "kimi" }));
    fireEvent.click(within(picker).getByRole("option", { name: "dspro" }));
    expect(first.onPresetChange).toHaveBeenCalledWith("dspro");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(first.badge).toHaveClass("w-fit");

    resetComposerTest();
    const onManageModels = vi.fn();
    const managed = renderPresetComposer("thread", onManageModels);
    fireEvent.click(managed.badge);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Switch model" })).getByRole("button", { name: "Manage presets" }));
    expect(onManageModels).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    resetComposerTest();
    vi.useFakeTimers();
    const drag = renderPresetComposer();
    fireEvent.pointerDown(drag.badge, { pointerId: 1, pointerType: "touch", clientY: 100 });
    act(() => vi.advanceTimersByTime(400));
    expect(screen.getByTestId("composer-model-pill-viewport")).toBeInTheDocument();
    expect(screen.getByTestId("composer-model-pill-layout")).toHaveClass("invisible");
    expect(screen.getByTestId("composer-model-pill-track")).not.toHaveClass("transition-transform");
    fireEvent.pointerMove(drag.badge, { pointerId: 1, pointerType: "touch", clientY: 56 });
    fireEvent.pointerUp(drag.badge, { pointerId: 1, pointerType: "touch", clientY: 56 });
    expect(drag.onPresetChange).toHaveBeenCalledWith("dflash");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    resetComposerTest();
    const hero = renderPresetComposer("hero");
    expect(hero.badge).toHaveClass("h-8");
    fireEvent.click(hero.badge);
    fireEvent.click(screen.getByRole("option", { name: "dflash" }));
    expect(hero.onPresetChange).toHaveBeenCalledWith("dflash");
  });

  it("displays context meter tooltip, graph snapshot replay, and optional cache hit metrics", async () => {
    render(
      <ComposerUsagePopover context={{ contextTokens: 74_900, contextWindowTokens: 1_000_000 }} rounds={[]}>
        {(renderContextUsage) => <ThreadComposer
          onSend={vi.fn()} modelLabel="gpt-5.6-sol" modelPreset="gpt-5-6-sol"
          modelProvider="openai_codex" renderContextUsage={renderContextUsage} placeholder="Ask anything..."
        />}
      </ComposerUsagePopover>,
    );
    const context = screen.getByTestId("composer-context-usage");
    expect(context).toHaveClass("size-5", "rounded-full");
    expect(context).not.toHaveTextContent("Context 74.9K / 1M");
    expect(screen.getByTestId("composer-context-meter")).toBeInTheDocument();
    expect(context).toHaveAccessibleName("Context 7%. Open context usage");
    fireEvent.focus(context);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Context 7%");
    expect(tooltip.parentElement).not.toHaveTextContent("Available");

    resetComposerTest();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      setTransform: vi.fn(), clearRect: vi.fn(), setLineDash: vi.fn(), beginPath: vi.fn(),
      moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), arc: vi.fn(), fill: vi.fn(),
      roundRect: vi.fn(), fillText: vi.fn(), measureText: (text: string) => ({ width: text.length * 6 }),
    } as unknown as CanvasRenderingContext2D);
    render(<ComposerUsagePopover context={{ contextTokens: 200, contextWindowTokens: 1000 }} rounds={[]}
      snapshots={[
        { id: "first", contextWindowTokens: 1000, usage: { prompt_tokens: 100 }, graph: { nodes: [{ path: "/a.md", name: "a.md", state: "loaded", tokens: 40 }], edges: [] } },
        { id: "second", contextWindowTokens: 1000, usage: { prompt_tokens: 200 }, graph: { nodes: [{ path: "/b.md", name: "b.md", state: "loaded", tokens: 60 }], edges: [] } },
      ]}>
      {(renderContextUsage) => <ThreadComposer onSend={vi.fn()} renderContextUsage={renderContextUsage} />}
    </ComposerUsagePopover>);
    fireEvent.click(screen.getByTestId("composer-context-usage"));
    expect(await screen.findByRole("button", { name: "b.md" })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "20");
    const replay = screen.getByRole("button", { name: "Play context history" });
    fireEvent.click(replay);
    expect(replay).toBeDisabled();
    expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "10");
    expect(await screen.findByRole("button", { name: "a.md" })).toBeInTheDocument();
    await waitFor(() => expect(replay).toBeEnabled(), { timeout: 2500 });
    expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "20");

    resetComposerTest();
    render(<ComposerUsagePopover context={{ contextTokens: 14700, contextWindowTokens: 200000 }}
      rounds={[{ inputTokens: 18000, cachedTokens: 12000 }, { inputTokens: 29400, cachedTokens: 26180 }]}>
      {(renderContextUsage) => <ThreadComposer onSend={vi.fn()} renderContextUsage={renderContextUsage} />}
    </ComposerUsagePopover>);
    fireEvent.click(screen.getByTestId("composer-context-usage"));
    const cacheMeter = screen.getByRole("progressbar", { name: "Context" });
    fireEvent.pointerEnter(cacheMeter.parentElement!.parentElement!);
    expect(screen.getByText("Cache hit rate")).toBeInTheDocument();
    expect(screen.getByText("89%")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Play context history" })).toBeDisabled();

    resetComposerTest();
    render(<ComposerUsagePopover context={{ contextTokens: 14700, contextWindowTokens: 200000 }} rounds={[{ inputTokens: 29400 }]}>
      {(renderContextUsage) => <ThreadComposer onSend={vi.fn()} renderContextUsage={renderContextUsage} />}
    </ComposerUsagePopover>);
    fireEvent.click(screen.getByTestId("composer-context-usage"));
    const noCacheMeter = screen.getByRole("progressbar", { name: "Context" });
    expect(noCacheMeter).toHaveAttribute("aria-valuenow", "7");
    fireEvent.pointerEnter(noCacheMeter.parentElement!.parentElement!);
    expect(screen.queryByText("Cache hit rate")).not.toBeInTheDocument();
  });

  it("switches primary voice/send button with drafts and transcribes standard or MiMo WAV voice input", async () => {
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} onTranscribeAudio={vi.fn(async () => "voice")} />);
    const input = screen.getByRole("textbox");
    const action = screen.getByRole("button", { name: "Voice input" });
    expect(screen.queryByRole("button", { name: "Send message" })).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "Voice input" })).toBe(action);
    fireEvent.change(input, { target: { value: "send this" } });
    expect(screen.getByRole("button", { name: "Send message" })).toBe(action);
    expect(screen.queryByRole("button", { name: "Voice input" })).not.toBeInTheDocument();
    fireEvent.click(action);
    expect(onSend).toHaveBeenCalledWith("send this", undefined, undefined);
    expect(screen.getByRole("button", { name: "Voice input" })).toBe(action);

    resetComposerTest();
    mockBlobUrls();
    const attachView = render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "voice")} />);
    fireEvent.change(attachView.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "photo.png", { type: "image/png" })] },
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Voice input" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove attachment" }));
    expect(screen.getByRole("button", { name: "Voice input" })).toBeInTheDocument();

    resetComposerTest();
    mockVoiceRecorder();
    const onWebmSend = vi.fn();
    const onWebmTranscribe = vi.fn(async () => "hello voice");
    render(<ThreadComposer onSend={onWebmSend} onTranscribeAudio={onWebmTranscribe} placeholder="Type your message..." />);
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    await waitForVoiceCapture();
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(onWebmTranscribe).toHaveBeenCalledWith(
      expect.stringMatching(/^data:audio\/webm;base64,/),
      expect.objectContaining({ durationMs: expect.any(Number) }),
    ));
    await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("hello voice"));
    expect(onWebmSend).not.toHaveBeenCalled();

    resetComposerTest();
    mockVoiceRecorder(new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }));
    const { decodeAudioData } = mockVoiceAudioInput(180, "running", [new Float32Array([0, 0.5, -0.5])]);
    const onMimoTranscribe = vi.fn<NonNullable<React.ComponentProps<typeof ThreadComposer>["onTranscribeAudio"]>>(
      async () => "mimo voice",
    );
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={onMimoTranscribe} placeholder="Type your message..." transcriptionProvider="xiaomi_mimo" />);
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    await waitForVoiceCapture();
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(onMimoTranscribe).toHaveBeenCalledTimes(1));
    const [dataUrl, options] = onMimoTranscribe.mock.calls[0];
    expect(dataUrl).toMatch(/^data:audio\/wav;base64,/);
    expect(options).toEqual(expect.objectContaining({ durationMs: expect.any(Number) }));
    expect(decodeAudioData).toHaveBeenCalledTimes(1);
    const bytes = bytesFromDataUrl(dataUrl);
    const view = new DataView(bytes.buffer);
    expect(ascii(bytes, 0, 4)).toBe("RIFF");
    expect(ascii(bytes, 8, 4)).toBe("WAVE");
    expect(ascii(bytes, 12, 4)).toBe("fmt ");
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(ascii(bytes, 36, 4)).toBe("data");
    await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("mimo voice"));
  });

  it("handles voice capability errors, microphone retries, too-short captures, and duplicate-start guards", async () => {
    const insecure = mockVoiceRecorder();
    vi.stubGlobal("isSecureContext", false);
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "unused")} placeholder="Type your message..." />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByText(
      "Chrome and other browsers block microphone access on remote HTTP pages for security. Open this WebUI over HTTPS to use voice input.",
    )).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: "Continue by typing" } });
    expect(screen.getByRole("alert").closest("[data-toast-tone=error]")).not.toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Open this WebUI over HTTPS");
    expect(insecure.getUserMedia).not.toHaveBeenCalled();

    resetComposerTest();
    const unsupported = mockVoiceRecorder();
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("MediaRecorder", undefined);
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "unused")} />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByText("Voice input is not supported in this browser.")).toBeInTheDocument();
    expect(unsupported.getUserMedia).not.toHaveBeenCalled();

    resetComposerTest();
    const notFound = mockVoiceRecorder();
    notFound.getUserMedia.mockRejectedValue(new DOMException("No microphone", "NotFoundError"));
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "unused")} />, { wrapper: ToastProvider });
    const retry = screen.getByRole("button", { name: "Voice input" });
    fireEvent.click(retry);
    const firstToast = await screen.findByRole("alert");
    expect(firstToast.closest("[data-toast-tone=error]")).not.toBeNull();
    expect(firstToast).toHaveTextContent("Connect a microphone to record.");
    fireEvent.click(retry);
    await waitFor(() => expect(firstToast).not.toBeInTheDocument());
    expect(notFound.getUserMedia).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert")).toHaveTextContent("Connect a microphone to record.");

    resetComposerTest();
    const perm = mockVoiceRecorder();
    perm.getUserMedia.mockRejectedValueOnce(new Error("permission denied"));
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "voice retry")} placeholder="Type your message..." />, { wrapper: ToastProvider });
    const permBtn = screen.getByRole("button", { name: "Voice input" });
    fireEvent.click(permBtn);
    const permission = await screen.findByRole("alert");
    expect(permission).toHaveTextContent("Allow microphone access in the address bar, then retry.");
    expect(permission.closest("[data-toast-tone=error]")).not.toBeNull();
    fireEvent.click(permBtn);
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));

    resetComposerTest();
    mockVoiceRecorder();
    const shortTranscribe = vi.fn(async () => "should not appear");
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={shortTranscribe} />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(screen.getByText("Hold a little longer to record voice.")).toBeInTheDocument());
    expect(shortTranscribe).not.toHaveBeenCalled();

    resetComposerTest();
    const pending = mockVoiceRecorder();
    let resolveStream: ((stream: Awaited<ReturnType<typeof pending.getUserMedia>>) => void) | undefined;
    pending.getUserMedia.mockImplementation(() => new Promise((resolve) => { resolveStream = resolve; }));
    const onPendingTranscribe = vi.fn(async () => "one recording");
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={onPendingTranscribe} placeholder="Type your message..." />);
    const dupBtn = screen.getByRole("button", { name: "Voice input" });
    fireEvent.click(dupBtn);
    fireEvent.click(dupBtn);
    expect(pending.getUserMedia).toHaveBeenCalledTimes(1);
    await act(async () => { resolveStream?.({ getTracks: () => [{ stop: pending.stopTrack }] }); });
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    await waitForVoiceCapture();
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(onPendingTranscribe).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("one recording"));
  });

  it("supports press-and-hold touch recording and ignores delayed synthetic clicks", async () => {
    const { getUserMedia } = mockVoiceRecorder();
    const onSend = vi.fn();
    const onTranscribeAudio = vi.fn(async () => "held once");
    render(<ThreadComposer onSend={onSend} onTranscribeAudio={onTranscribeAudio} placeholder="Type your message..." />);
    const voiceButton = screen.getByRole("button", { name: "Voice input" });
    fireEvent.pointerDown(voiceButton, { button: 0, pointerId: 1, pointerType: "touch" });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 180)); });
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    await waitForVoiceCapture();
    fireEvent.pointerUp(screen.getByRole("button", { name: "Stop recording" }), { pointerId: 1, pointerType: "touch" });
    await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("held once"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(onTranscribeAudio).toHaveBeenCalledTimes(1);
  });

  it("supports keyboard-hold voice recording and preserves draft text on transcription failure", async () => {
    mockVoiceRecorder();
    const onShortcutSend = vi.fn();
    const onShortcutTranscribe = vi.fn(async () => "shortcut voice");
    render(<ThreadComposer onSend={onShortcutSend} onTranscribeAudio={onShortcutTranscribe} placeholder="Type your message..." />);
    const voiceButton = screen.getByRole("button", { name: "Voice input" });
    expect(voiceButton).not.toHaveAttribute("title");
    expect(voiceButton).toHaveAttribute("aria-keyshortcuts", "Control+Shift+D");
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    await waitForVoiceCapture();
    fireEvent.keyUp(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    await waitFor(() => expect(onShortcutTranscribe).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("shortcut voice"));
    expect(onShortcutSend).not.toHaveBeenCalled();

    resetComposerTest();
    mockVoiceRecorder();
    const onFailSend = vi.fn();
    const onFailTranscribe = vi.fn(async () => { throw new Error("not_configured"); });
    render(<ThreadComposer onSend={onFailSend} onTranscribeAudio={onFailTranscribe} placeholder="Type your message..." />, { wrapper: ToastProvider });
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "draft" } });
    fireEvent.keyDown(window, { key: "D", code: "KeyD", ctrlKey: true, shiftKey: true });
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    await waitForVoiceCapture();
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(screen.getByText("Configure a transcription provider first.")).toBeInTheDocument());
    expect(input).toHaveValue("draft");
    expect(onFailSend).not.toHaveBeenCalled();
  });

  it("transcribes audio even when waveform samples are silent or AudioContext is suspended", async () => {
    for (const [state, text] of [["running", "quiet voice"], ["suspended", "voice text"]] as const) {
      resetComposerTest();
      mockVoiceRecorder();
      mockVoiceAudioInput(128, state);
      const onTranscribeAudio = vi.fn(async () => text);
      render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={onTranscribeAudio} placeholder="Type your message..." />);
      fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
      expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_150)); });
      expect(screen.queryByText("No microphone input detected."), state).not.toBeInTheDocument();
      fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
      await waitFor(() => expect(onTranscribeAudio, state).toHaveBeenCalledTimes(1));
      expect(screen.getByDisplayValue(text), state).toBeInTheDocument();
    }
  });

  it("adapts composer controls across narrow/desktop widths and mobile coarse-pointer layout", async () => {
    for (const variant of ["thread", "hero"] as const) {
      resetComposerTest();
      let width = 390;
      vi.stubGlobal("innerWidth", width);
      vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ width, height: 160 }));
      const onSend = vi.fn();
      const onWorkspaceScopeChange = vi.fn();
      const { container } = render(
        <ComposerUsagePopover context={{ contextTokens: 500, contextWindowTokens: 1000 }} rounds={[]}>
          {(renderContextUsage) => <ThreadComposer
            variant={variant} compactWhenIdle onSend={onSend} modelLabel="codex"
            workspaceScope={{ project_path: "/tmp/project", project_name: "project", access_mode: "full", restrict_to_workspace: false }}
            onWorkspaceScopeChange={onWorkspaceScopeChange} renderContextUsage={renderContextUsage}
          />}
        </ComposerUsagePopover>,
      );
      const form = container.querySelector("form")!;
      const input = screen.getByRole("textbox");
      const access = screen.getByRole("button", { name: "Workspace access mode: Full access" });
      const primary = container.querySelector(".thread-composer-footer-primary")!;
      const actions = container.querySelector(".thread-composer-footer-actions")!;
      expect(form, variant).toHaveAttribute("data-compact-controls", "true");
      expect(container.querySelector(".thread-composer-surface"), variant).not.toHaveAttribute("data-compact");
      expect(primary, variant).toContainElement(access);
      expect(container.querySelector(".thread-composer-meta"), variant).toBeNull();
      expect(actions, variant).toContainElement(screen.getByTestId("composer-context-usage"));
      expect(screen.getByTestId("composer-context-usage"), variant).toHaveTextContent("");
      expect(actions, variant).toContainElement(screen.getByLabelText("codex"));
      fireEvent.change(input, { target: { value: "keep this draft" } });

      width = 800;
      vi.stubGlobal("innerWidth", width);
      fireEvent(window, new Event("resize"));
      expect(form, variant).not.toHaveAttribute("data-compact-controls");
      expect(primary, variant).toContainElement(access);
      expect(screen.getByRole("textbox"), variant).toBe(input);
      expect(input, variant).toHaveValue("keep this draft");
      expect(actions, variant).toContainElement(screen.getByLabelText("codex"));
      expect(actions, variant).toContainElement(screen.getByTestId("composer-context-usage"));
      expect(screen.getAllByRole("button", { name: "Workspace access mode: Full access" }), variant).toHaveLength(1);

      width = 320;
      fireEvent(window, new Event("resize"));
      expect(form, variant).toHaveAttribute("data-compact-controls", "true");
      const meta = container.querySelector(".thread-composer-meta")!;
      expect(meta, variant).toContainElement(screen.getByTestId("composer-context-usage"));
      expect(within(meta as HTMLElement).getByText("Context 50%"), variant).toBeVisible();
      expect(input, variant).toHaveValue("keep this draft");
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(onSend, variant).toHaveBeenCalledWith("keep this draft", undefined, undefined));
      expect(onWorkspaceScopeChange, variant).not.toHaveBeenCalled();
    }

    // Transient CSS scale transforms shrink getBoundingClientRect() without changing layout width.
    resetComposerTest();
    vi.stubGlobal("innerWidth", 1280);
    vi.spyOn(HTMLFormElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ width: 300, height: 160 }));
    const scaled = render(
      <ComposerUsagePopover context={{ contextTokens: 500, contextWindowTokens: 1000 }} rounds={[]}>
        {(renderContextUsage) => <ThreadComposer onSend={vi.fn()} modelLabel="codex" renderContextUsage={renderContextUsage} />}
      </ComposerUsagePopover>,
    );
    expect(scaled.container.querySelector("form")).not.toHaveAttribute("data-compact-controls");
    expect(scaled.container.querySelector(".thread-composer-footer-actions")).toContainElement(screen.getByTestId("composer-context-usage"));
    expect(scaled.container.querySelector(".thread-composer-meta")).toBeNull();

    const user = userEvent.setup();
    for (const variant of ["thread", "hero"] as const) {
      resetComposerTest();
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: query === "(max-width: 639px)" || query.includes("pointer: coarse"),
        media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      })));
      vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ width: 320, height: 160 }));
      const scope = { project_path: "/srv/workspace", project_name: "workspace", access_mode: "full" as const };
      const onWorkspaceScopeChange = vi.fn();
      const { container } = render(<ComposerUsagePopover context={{ contextTokens: 500, contextWindowTokens: 1000 }} rounds={[]}>
        {(renderContextUsage) => <ThreadComposer variant={variant} onSend={vi.fn()} workspaceScope={scope}
          workspaceDefaultScope={scope} {...workspacePickerProps(scope)} workspaceControls={{ can_change_project: true }}
          onWorkspaceScopeChange={onWorkspaceScopeChange} renderContextUsage={renderContextUsage} />}
      </ComposerUsagePopover>);
      const meta = container.querySelector(".thread-composer-meta")!;
      const workspace = screen.getByRole("button", { name: "Switch directory" });
      const access = screen.getByRole("button", { name: "Workspace access mode: Full access" });
      expect(container.querySelector(".thread-composer-surface")!.nextElementSibling, variant).toBe(meta);
      expect(meta.querySelector(".thread-composer-workspace-group"), variant).toContainElement(workspace);
      expect(meta, variant).toContainElement(access);
      const usage = screen.getByTestId("composer-context-usage");
      expect(meta, variant).toContainElement(usage);
      expect(usage, variant).toHaveTextContent(/^50%$/);
      expect(usage, variant).toHaveAccessibleName("Context 50%. Open context usage");
      expect(access.closest(".thread-composer-footer-primary"), variant).toBeNull();
      await user.click(access);
      await user.click(screen.getByRole("menuitemradio", { name: "Workspace only" }));
      expect(onWorkspaceScopeChange, variant).toHaveBeenCalledWith(expect.objectContaining({ access_mode: "restricted" }));
    }
  });

  it("opens narrow context usage as a modal bottom sheet, restores interaction on dismiss, and transitions to desktop sidebar on resize", async () => {
    const user = userEvent.setup();
    for (const dismissal of ["handle tap", "Escape"] as const) {
      resetComposerTest();
      vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ width: 390, height: 160 }));
      vi.stubGlobal("innerWidth", 390);
      const onSend = vi.fn();
      render(
        <ComposerUsagePopover context={{ contextTokens: 10000, contextWindowTokens: 200000 }}
          rounds={[{ inputTokens: 10000, cachedTokens: 8000 }]}>
          {(renderContextUsage) => <ThreadComposer onSend={onSend} renderContextUsage={renderContextUsage} />}
        </ComposerUsagePopover>,
      );
      const trigger = screen.getByTestId("composer-context-usage");
      await user.click(trigger);
      const sheet = screen.getByRole("dialog", { name: "Context usage" });
      expect(sheet, dismissal).toHaveClass("mt-auto", "h-[85%]");
      expect(sheet.contains(document.activeElement), dismissal).toBe(true);
      expect(within(sheet).getByRole("heading", { name: "Context usage" }), dismissal).toBeInTheDocument();
      expect(within(sheet).getByRole("progressbar", { name: "Context" }), dismissal).toHaveAttribute("aria-valuenow", "5");
      expect(within(sheet).getByRole("button", { name: "Play context history" }), dismissal).toBeDisabled();
      expect(document.body, dismissal).toHaveStyle({ pointerEvents: "none" });

      if (dismissal === "Escape") await user.keyboard("{Escape}");
      else await user.click(within(sheet).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog"), dismissal).not.toBeInTheDocument());
      expect(document.body, dismissal).not.toHaveStyle({ pointerEvents: "none" });
      expect(trigger, dismissal).toHaveFocus();
      await user.type(screen.getByRole("textbox"), "still works");
      await user.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, dismissal).toHaveBeenCalledWith("still works", undefined, undefined);
    }

    resetComposerTest();
    let width = 390;
    vi.stubGlobal("innerWidth", width);
    vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ width, height: 160 }));
    render(<ComposerUsagePopover context={{ contextTokens: 500, contextWindowTokens: 1000 }} rounds={[]}>
      {(renderContextUsage) => <ThreadComposer onSend={vi.fn()} renderContextUsage={renderContextUsage} />}
    </ComposerUsagePopover>);
    await user.click(screen.getByTestId("composer-context-usage"));
    expect(screen.getByRole("dialog")).toHaveClass("mt-auto");
    width = 800;
    vi.stubGlobal("innerWidth", width);
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.body).not.toHaveStyle({ pointerEvents: "none" });
    expect(screen.getByRole("complementary", { name: "Context usage" })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "50");
  });

  it("explains workspace permissions on hover/dropdown and updates access mode via menu or keyboard", async () => {
    const user = userEvent.setup();
    for (const [mode, label, description] of [
      ["restricted", "Workspace only", "Read and edit only this directory; skills and memory stay read-only."],
      ["full", "Full access", "Access any directory and run commands on this machine."],
    ] as const) {
      resetComposerTest();
      render(<ThreadComposer onSend={vi.fn()} workspaceScope={{ project_path: "/tmp/project", project_name: "project", access_mode: mode, restrict_to_workspace: mode === "restricted" }} onWorkspaceScopeChange={vi.fn()} />);
      const access = screen.getByRole("button", { name: `Workspace access mode: ${label}` });
      expect(access, mode).toHaveTextContent(label);
      expect(document.getElementById(access.getAttribute("aria-describedby")!), mode).toHaveTextContent(description);
      await user.hover(access);
      expect(await screen.findByRole("tooltip"), mode).toHaveTextContent(description);
    }

    resetComposerTest();
    const onWorkspaceScopeChange = vi.fn();
    const restricted: WorkspaceScopePayload = {
      project_path: "/tmp/project", project_name: "project",
      access_mode: "restricted", restrict_to_workspace: true,
    };
    const composer = (workspaceScope: WorkspaceScopePayload, disabled = false) => (
      <ThreadComposer onSend={vi.fn()} placeholder="Type your message..."
        workspaceScope={workspaceScope} workspaceScopeDisabled={disabled}
        onWorkspaceScopeChange={onWorkspaceScopeChange} />
    );
    const { rerender } = render(composer(restricted));
    const access = screen.getByRole("button", { name: "Workspace access mode: Workspace only" });
    const full = { ...restricted, access_mode: "full" as const, restrict_to_workspace: false };
    await user.click(access);
    const menu = screen.getByRole("menu");
    expect(within(menu).getByText("Read and edit only this directory; skills and memory stay read-only.")).toBeVisible();
    expect(within(menu).getByText("Access any directory and run commands on this machine.")).toBeVisible();
    expect(screen.getByRole("menuitemradio", { name: "Workspace only" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemradio", { name: "Full access" })).toHaveAttribute("aria-checked", "false");
    expect(onWorkspaceScopeChange).not.toHaveBeenCalled();
    await user.click(screen.getByRole("menuitemradio", { name: "Workspace only" }));
    expect(onWorkspaceScopeChange).not.toHaveBeenCalled();
    await user.click(access);
    await user.click(screen.getByRole("menuitemradio", { name: "Full access" }));
    expect(onWorkspaceScopeChange).toHaveBeenCalledTimes(1);
    expect(onWorkspaceScopeChange).toHaveBeenCalledWith(full);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    rerender(composer(full));
    expect(access).toHaveAccessibleName("Workspace access mode: Full access");
    await user.click(access);
    expect(screen.getByRole("menuitemradio", { name: "Full access" })).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(onWorkspaceScopeChange).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(access).toHaveFocus());
    await user.keyboard("{Enter}{Home}{Enter}");
    expect(onWorkspaceScopeChange).toHaveBeenLastCalledWith(restricted);
    rerender(composer(full, true));
    expect(access).toBeDisabled();
    await user.click(access);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(onWorkspaceScopeChange).toHaveBeenCalledTimes(2);
  });

  it("opens searchable project selection across platforms and preserves access mode when browsing or entering paths", async () => {
    const user = userEvent.setup();
    const onWorkspaceScopeChange = vi.fn();
    const defaultScope = {
      project_path: "/Users/test/.nanobot/workspace",
      project_name: "workspace",
      access_mode: "restricted" as const,
      restrict_to_workspace: true,
    };
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Ask anything..." variant="hero"
        workspaceScope={{ ...defaultScope, access_mode: "full", restrict_to_workspace: false }}
        workspaceDefaultScope={defaultScope} {...workspacePickerProps(defaultScope)}
        workspaceControls={{ can_change_project: true, can_browse_directories: true, can_resolve_project: true }}
        onWorkspaceScopeChange={onWorkspaceScopeChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    expect(await screen.findByRole("button", { name: "/Users/test/.nanobot/workspace" })).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "relative/project" } });
    expect(screen.queryByRole("option", { name: "relative/project" })).not.toBeInTheDocument();
    expect(onWorkspaceScopeChange).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "/Users/test/project-alpha" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onWorkspaceScopeChange).toHaveBeenCalledWith(expect.objectContaining({
      project_path: "/Users/test/project-alpha", project_name: "project-alpha", access_mode: "full", restrict_to_workspace: false,
    }));
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
    fireEvent.change(await screen.findByRole("combobox"), { target: { value: "~/Pictures/Photos" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onWorkspaceScopeChange).toHaveBeenLastCalledWith(expect.objectContaining({
      project_path: "/Users/test/Pictures/Photos", project_name: "Photos", access_mode: "full", restrict_to_workspace: false,
    }));

    for (const [osName, projectPath, selectedPath] of [
      ["Windows", "D:\\Users\\test\\.nanobot\\workspace", "D:\\path\\to\\project"],
      ["Windows UNC", "\\\\server\\share\\workspace", "\\\\server\\share\\project"],
      ["macOS", "/Users/test/.nanobot/workspace", "/Users/name/project"],
      ["Linux", "/home/test/.nanobot/workspace", "/home/name/project"],
    ] as const) {
      resetComposerTest();
      const onPathChange = vi.fn();
      const osScope = { project_path: projectPath, project_name: "workspace", access_mode: "restricted" as const, restrict_to_workspace: true };
      render(
        <ThreadComposer
          onSend={vi.fn()} placeholder="Ask anything..." variant="hero"
          workspaceScope={osScope} workspaceDefaultScope={osScope} {...workspacePickerProps(osScope)}
          workspaceControls={{ can_change_project: true }} onWorkspaceScopeChange={onPathChange}
        />,
      );
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      fireEvent.change(await screen.findByRole("combobox"), { target: { value: selectedPath } });
      await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" }), osName).toBeEnabled());
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
      await waitFor(() => expect(onPathChange, osName).toHaveBeenCalledWith(expect.objectContaining({ project_path: selectedPath })));
    }

    resetComposerTest();
    const onNativeChange = vi.fn();
    const nativeScope = { project_path: "/Users/test/.nanobot/workspace", project_name: "workspace", access_mode: "full" as const, restrict_to_workspace: false };
    const project = { path: `${nativeScope.project_path}/project`, name: "project" };
    const onBrowseWorkspaceDirectories = vi.fn((rawPath: string) => {
      const path = rawPath.replace(/\/$/, "");
      return Promise.resolve({
        path, parent: path === nativeScope.project_path ? "/Users/test/.nanobot" : nativeScope.project_path,
        entries: path === nativeScope.project_path ? [project] : [],
        truncated: false, host: "dev-mac", platform: "Darwin",
      });
    });
    const onResolveWorkspaceProject = vi.fn().mockResolvedValue(project);
    Object.defineProperty(window, "nanobotHost", {
      configurable: true,
      value: { getRuntimeInfo: vi.fn(), restartEngine: vi.fn(), openLogs: vi.fn(), exportDiagnostics: vi.fn() },
    });
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Ask anything..." variant="hero"
        workspaceScope={nativeScope} workspaceDefaultScope={nativeScope} {...workspacePickerProps(nativeScope)}
        workspaceControls={{ can_change_project: true, can_browse_directories: true, can_resolve_project: true }}
        onBrowseWorkspaceDirectories={onBrowseWorkspaceDirectories}
        onResolveWorkspaceProject={onResolveWorkspaceProject}
        onWorkspaceScopeChange={onNativeChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    expect(screen.getByRole("dialog", { name: "Choose directory" })).toBeInTheDocument();
    await user.click(await screen.findByRole("option", { name: project.path }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    expect(onNativeChange).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose directory" })).not.toBeInTheDocument());
    expect(onResolveWorkspaceProject).toHaveBeenCalledWith(project.path);
    expect(onNativeChange).toHaveBeenCalledWith(expect.objectContaining({
      project_path: project.path, project_name: project.name, access_mode: "full", restrict_to_workspace: false,
    }));

    resetComposerTest();
    const onFullChange = vi.fn();
    const fullScope = { project_path: "/srv/nanobot/workspace", project_name: "workspace", access_mode: "full" as const, restrict_to_workspace: false };
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Ask anything..." variant="hero"
        workspaceScope={fullScope} workspaceDefaultScope={fullScope} {...workspacePickerProps(fullScope)}
        workspaceControls={{ can_change_project: true }} onWorkspaceScopeChange={onFullChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    fireEvent.change(await screen.findByRole("combobox"), { target: { value: "/srv/nas-project" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onFullChange).toHaveBeenCalledWith(expect.objectContaining({
      project_path: "/srv/nas-project", access_mode: "full", restrict_to_workspace: false,
    }));
  });

  it("locks project selection independently of permission menu and keeps controls mounted across composer widths", async () => {
    const user = userEvent.setup();
    const onWorkspaceScopeChange = vi.fn();
    const defaultScope = {
      project_path: "/Users/test/.nanobot/workspace", project_name: "workspace",
      access_mode: "full" as const, restrict_to_workspace: false,
    };
    const composer = (workspaceControlsHidden: boolean, variant: "hero" | "thread" = "hero", workspaceProjectLocked = false) => (
      <ThreadComposer
        onSend={vi.fn()} placeholder="Ask anything..." variant={variant}
        workspaceControlsHidden={workspaceControlsHidden} workspaceProjectLocked={workspaceProjectLocked}
        workspaceScope={defaultScope} workspaceDefaultScope={defaultScope} {...workspacePickerProps(defaultScope)}
        workspaceControls={{ can_change_project: true }} onWorkspaceScopeChange={onWorkspaceScopeChange}
      />
    );
    const { container, rerender } = render(composer(false));
    const trigger = screen.getByRole("button", { name: "Switch directory" });
    expect(trigger).toHaveTextContent("workspace");
    const access = screen.getByRole("button", { name: "Workspace access mode: Full access" });
    const footer = container.querySelector(".thread-composer-footer-primary")!;
    expect(Array.from(footer.querySelectorAll("button"))).toEqual([
      screen.getByRole("button", { name: "Attach files" }), access,
    ]);
    const meta = container.querySelector(".thread-composer-meta")!;
    expect(meta).toContainElement(trigger);
    expect(container.querySelector(".thread-composer-surface")!.nextElementSibling).toBe(meta);
    rerender(composer(true));
    expect(screen.queryByRole("button", { name: "Switch directory" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Workspace access mode: Full access" })).not.toBeInTheDocument();
    rerender(composer(false));
    expect(screen.getByRole("button", { name: "Switch directory" })).toBeEnabled();
    rerender(composer(false, "thread"));
    expect(screen.getByRole("button", { name: "Switch directory" })).toBeEnabled();
    rerender(composer(false, "thread", true));
    expect(screen.queryByRole("button", { name: "Switch directory" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Workspace access mode: Full access" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Workspace only" }));
    expect(onWorkspaceScopeChange).toHaveBeenCalledWith({ ...defaultScope, access_mode: "restricted", restrict_to_workspace: true });
    rerender(composer(true, "thread", true));
    expect(screen.queryByText("workspace")).not.toBeInTheDocument();

    resetComposerTest();
    let width = 390;
    vi.stubGlobal("innerWidth", width);
    vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ width, height: 160 }));
    const resizeScope = { project_path: "/srv/workspace", project_name: "workspace", access_mode: "full" as const };
    const resizeView = render(<ThreadComposer variant="hero" onSend={vi.fn()} workspaceScope={resizeScope}
      workspaceDefaultScope={resizeScope} {...workspacePickerProps(resizeScope)} workspaceControls={{ can_change_project: true }} onWorkspaceScopeChange={vi.fn()} />);
    const resizeInput = screen.getByRole("textbox");
    const row = resizeView.container.querySelector(".thread-composer-meta")!;
    const resizeTrigger = screen.getByRole("button", { name: "Switch directory" });
    const resizeAccess = screen.getByRole("button", { name: "Workspace access mode: Full access" });
    expect(row.querySelector(".thread-composer-workspace-group")).toContainElement(resizeTrigger);
    expect(resizeView.container.querySelector(".thread-composer-footer-primary")).toContainElement(resizeAccess);
    width = 800;
    vi.stubGlobal("innerWidth", width);
    fireEvent(window, new Event("resize"));
    expect(resizeView.container.querySelector(".thread-composer-meta")).toBe(row);
    expect(screen.getByRole("button", { name: "Switch directory" })).toBe(resizeTrigger);
    expect(screen.getByRole("button", { name: "Workspace access mode: Full access" })).toBe(resizeAccess);
    expect(screen.getByRole("textbox")).toBe(resizeInput);
  });

  it("opens slash command palette, ranks recents/stop/current status, scrolls selection, and dismisses outside", () => {
    const onSend = vi.fn();
    render(
      <div>
        <button type="button">outside</button>
        <ThreadComposer onSend={onSend} placeholder="Type your message..." slashCommands={COMMANDS} />
      </div>,
    );
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "/" } });
    const palette = screen.getByRole("listbox", { name: "Slash commands" });
    expect(palette).toBeInTheDocument();
    expect(palette).toHaveStyle({ maxHeight: "288px" });
    expect(screen.queryByRole("option", { name: /\/stop/i })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/inspect/i })).toHaveAttribute("aria-selected", "true");
    fireEvent.pointerDown(screen.getByRole("button", { name: "outside" }));
    expect(screen.queryByRole("listbox", { name: "Slash commands" })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "" } });
    fireEvent.change(input, { target: { value: "/" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("/inspect ");
    expect(screen.getByTestId("composer-slash-command")).toHaveTextContent("/inspect");
    expect(input.previousElementSibling?.textContent).toBe("/inspect ");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox", { name: "Slash commands" })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "/sto" } });
    expect(screen.getByRole("option", { name: /\/stop/i })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("/stop");
    expect(onSend).not.toHaveBeenCalled();

    resetComposerTest();
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Type your message..." modelLabel="deepseek-v4-pro"
        slashCommands={[
          { command: "/model", title: "Switch model preset", description: "Show or switch the active model preset.", icon: "brain", argHint: "[preset]", lifecycle: "side_channel", acceptsArgs: true },
          COMMANDS[1],
        ]}
      />,
    );
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/" } });
    expect(screen.getByRole("option", { name: /Model deepseek-v4-pro/i })).toBeInTheDocument();
    expect(screen.getByText("Current")).toBeInTheDocument();
    expect(screen.getByText("/model [preset]")).toBeInTheDocument();

    resetComposerTest();
    const onStop = vi.fn();
    render(<ThreadComposer onSend={vi.fn()} onStop={onStop} isStreaming placeholder="Type your message..." slashCommands={COMMANDS} />);
    const streamInput = screen.getByLabelText("Message input");
    fireEvent.change(streamInput, { target: { value: "/" } });
    expect(screen.getByRole("option", { name: /Stop task/i })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(streamInput, { key: "Enter" });
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(streamInput).toHaveValue("");
    expect(window.localStorage.getItem("nanobot.webui.slashCommandRecents")).toBeNull();

    resetComposerTest();
    window.localStorage.setItem("nanobot.webui.slashCommandRecents", JSON.stringify(["/inspect"]));
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." slashCommands={COMMANDS} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/" } });
    expect(screen.getByRole("option", { name: /\/inspect/i })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Recent")).toBeInTheDocument();

    resetComposerTest();
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      render(
        <ThreadComposer
          onSend={vi.fn()} placeholder="Type your message..."
          slashCommands={Array.from({ length: 8 }, (_, index) => ({
            command: `/cmd-${index}`, title: `Command ${index}`, description: `Description ${index}`,
            icon: "activity", lifecycle: "side_channel", acceptsArgs: false,
          }))}
        />,
      );
      const scrollInput = screen.getByLabelText("Message input");
      fireEvent.change(scrollInput, { target: { value: "/" } });
      scrollIntoView.mockClear();
      fireEvent.keyDown(scrollInput, { key: "ArrowDown" });
      fireEvent.keyDown(scrollInput, { key: "ArrowDown" });
      expect(screen.getByRole("option", { name: /\/cmd-2/i })).toHaveAttribute("aria-selected", "true");
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("completes CLI and MCP mentions via Enter/Tab, scrolls selection, and submits structured metadata", () => {
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} placeholder="Type your message..." cliApps={CLI_APPS} />);
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
    expect(screen.getByRole("listbox", { name: "Mentions" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /@gimp/i })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("option", { name: /@krita/i })).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: /@blender/i })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("@Blender ");
    expect(screen.getByTestId("composer-cli-mention-blender")).toHaveTextContent("@Blender");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox", { name: "Mentions" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("@blender", undefined, {
      cliApps: [{ name: "blender", display_name: "Blender", category: "3d", entry_point: "cli-anything-blender", logo_url: null, brand_color: "#E87D0D" }],
    });

    fireEvent.change(input, { target: { value: "use @ble", selectionStart: 8 } });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input).toHaveValue("use @Blender ");
    expect(screen.getByTestId("composer-cli-mention-blender")).toHaveTextContent("@Blender");

    resetComposerTest();
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." cliApps={CLI_APPS} />);
    const midSentenceInput = screen.getByLabelText("Message input");
    fireEvent.change(midSentenceInput, { target: { value: "use @ble tonight", selectionStart: 8 } });
    fireEvent.keyDown(midSentenceInput, { key: "Tab" });
    expect(midSentenceInput).toHaveValue("use @Blender tonight");

    resetComposerTest();
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      render(
        <ThreadComposer
          onSend={vi.fn()} placeholder="Type your message..."
          cliApps={Array.from({ length: 8 }, (_, index) => ({
            name: `app-${index}`, display_name: `App ${index}`, category: "test", description: "Test app",
            requires: "", source: "harness", entry_point: `app-${index}`, install_supported: true,
            installed: true, available: true, status: "installed", logo_url: null, brand_color: "#111827", skill_installed: true,
          }))}
        />,
      );
      const scrollInput = screen.getByLabelText("Message input");
      fireEvent.change(scrollInput, { target: { value: "@", selectionStart: 1 } });
      scrollIntoView.mockClear();
      fireEvent.keyDown(scrollInput, { key: "ArrowDown" });
      fireEvent.keyDown(scrollInput, { key: "ArrowDown" });
      expect(screen.getByRole("option", { name: /@app-2/i })).toHaveAttribute("aria-selected", "true");
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }

    resetComposerTest();
    const onMcpSend = vi.fn();
    render(<ThreadComposer onSend={onMcpSend} placeholder="Type your message..." cliApps={CLI_APPS} mcpPresets={MCP_PRESETS} />);
    const mcpInput = screen.getByLabelText("Message input");
    fireEvent.change(mcpInput, { target: { value: "use @bro", selectionStart: 8 } });
    expect(screen.getByRole("option", { name: /@browserbase/i })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /@figma/i })).not.toBeInTheDocument();
    fireEvent.keyDown(mcpInput, { key: "Tab" });
    expect(mcpInput).toHaveValue("use @\u00a0Browserbase ");
    const mention = screen.getByTestId("composer-mcp-mention-browserbase");
    expect(mention.textContent).toBe("@\u00a0Browserbase");
    expect(mention).toHaveClass("font-normal");
    expect(mention).not.toHaveClass("font-[550]");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onMcpSend).toHaveBeenCalledWith("use @browserbase", undefined, {
      mcpPresets: [{
        name: "browserbase", display_name: "Browserbase", category: "browser",
        transport: "streamableHttp", status: "configured", configured: true,
        logo_url: "https://example.invalid/browserbase.svg", brand_color: "#111827",
      }],
    });
  });

  it("recognizes typed, pasted, punctuated, and palette-completed session handles while ignoring invalid handles", async () => {
    const user = userEvent.setup();
    for (const entry of ["typed", "pasted"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = [session("pricing", "Pricing", "", "bime"), session("notes", "Notes", "", "bari")];
      render(<ThreadComposer onSend={onSend} sessions={targets} />);
      const input = screen.getByLabelText("Message input");
      const text = "参考 @bime @bime @BARI";
      if (entry === "typed") await user.type(input, text);
      else { await user.click(input); await user.paste(text); }
      expect(screen.getAllByTestId("composer-session-mention-bime"), entry).toHaveLength(2);
      expect(screen.getByTestId("composer-session-mention-bari"), entry).toHaveTextContent("@BARI");
      await user.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, entry).toHaveBeenCalledWith(text, undefined, {
        sessionMentions: targets.map((target) => ({
          id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
        })),
      });
    }

    for (const entry of ["typed", "pasted"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = [session("pricing", "Pricing", "", "bime"), session("notes", "Notes", "", "luma")];
      render(<ThreadComposer onSend={onSend} sessions={targets} />);
      const input = screen.getByLabelText("Message input");
      const text = "@bime、@luma，@luma";
      if (entry === "typed") await user.type(input, text);
      else { await user.click(input); await user.paste(text); }
      expect(screen.getByTestId("composer-session-mention-bime"), entry).toHaveTextContent("@bime");
      expect(screen.getAllByTestId("composer-session-mention-luma"), entry).toHaveLength(2);
      await user.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, entry).toHaveBeenCalledWith(text, undefined, {
        sessionMentions: targets.map((target) => ({
          id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
        })),
      });
    }

    for (const separator of ["、", ",", "："] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = [session("pricing", "Pricing", "", "bime"), session("notes", "Notes", "", "luma")];
      render(<ThreadComposer onSend={onSend} sessions={targets} />);
      const input = screen.getByLabelText("Message input");
      const text = `@bime${separator}@lu`;
      fireEvent.change(input, { target: { value: text, selectionStart: text.length } });
      expect(screen.getByRole("option", { name: /@luma/i }), separator).toBeInTheDocument();
      fireEvent.keyDown(input, { key: "Tab" });
      expect(input, separator).toHaveValue(`@bime${separator}@luma `);
      expect(screen.getByTestId("composer-session-mention-luma"), separator).toHaveTextContent("@luma");
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, separator).toHaveBeenCalledWith(`@bime${separator}@luma`, undefined, {
        sessionMentions: targets.map((target) => ({
          id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
        })),
      });
    }

    resetComposerTest();
    const onInvalidSend = vi.fn();
    render(<ThreadComposer onSend={onInvalidSend} sessions={[session("pricing", "Pricing", "", "bime")]} />);
    const invalidText = "@missing @bi @bimex @Pricing mail@bime word@bime /tmp/@bime";
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: invalidText, selectionStart: invalidText.length } });
    expect(screen.queryByTestId("composer-session-mention-bime")).not.toBeInTheDocument();
    expect(screen.queryByRole("listbox", { name: "Mentions" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onInvalidSend).toHaveBeenCalledWith(invalidText, undefined, undefined);

    resetComposerTest();
    const onEditSend = vi.fn();
    const bariTarget = session("notes", "Notes", "", "bari");
    render(<ThreadComposer onSend={onEditSend} sessions={[session("pricing", "Pricing", "", "bime"), bariTarget]} />);
    const editInput = screen.getByLabelText("Message input");
    fireEvent.change(editInput, { target: { value: "@bime @bari" } });
    expect(screen.getByTestId("composer-session-mention-bime")).toBeInTheDocument();
    fireEvent.change(editInput, { target: { value: "@bim @bari" } });
    expect(screen.queryByTestId("composer-session-mention-bime")).not.toBeInTheDocument();
    expect(screen.getByTestId("composer-session-mention-bari")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onEditSend).toHaveBeenCalledWith("@bim @bari", undefined, {
      sessionMentions: [{ id: bariTarget.handle?.id, name: "bari", session_key: bariTarget.key, title: "Notes" }],
    });

    resetComposerTest();
    const onPrioSend = vi.fn();
    const prioTargets = [session("image-notes", "Image notes", "", "gimp"), session("browser-notes", "Browser notes", "", "bari")];
    render(<ThreadComposer onSend={onPrioSend} sessions={prioTargets} cliApps={CLI_APPS} mcpPresets={[{ ...MCP_PRESETS[0], name: "bari" }]} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "@gimp @bari" } });
    expect(screen.getByTestId("composer-session-mention-gimp")).toBeInTheDocument();
    expect(screen.getByTestId("composer-session-mention-bari")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-cli-mention-gimp")).not.toBeInTheDocument();
    expect(screen.queryByTestId("composer-mcp-mention-bari")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onPrioSend).toHaveBeenCalledWith("@gimp @bari", undefined, {
      sessionMentions: prioTargets.map((target) => ({
        id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
      })),
    });
  });

  it("handles persisted session mentions, drag/drop previews, self-drop rejection, nine mentions, and handle reuse stability", () => {
    const onPaletteSend = vi.fn();
    render(<ThreadComposer onSend={onPaletteSend} placeholder="Type your message..." sessions={[session("pricing", "收费设计", "讨论云存储")]} />);
    const paletteInput = screen.getByLabelText("Message input");
    fireEvent.change(paletteInput, { target: { value: "参考 @收费", selectionStart: 6 } });
    expect(screen.getByRole("group", { name: "Nanobot conversations" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /@收费设计/i })).toBeInTheDocument();
    fireEvent.keyDown(paletteInput, { key: "Tab" });
    expect(paletteInput).toHaveValue("参考 @收费设计 ");
    const mention = screen.getByTestId("composer-session-mention-收费设计");
    expect(mention).toHaveTextContent("@收费设计");
    expect(mention).toHaveClass("font-normal");
    expect(mention).not.toHaveClass("font-[550]");
    expect(mention.closest("a")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onPaletteSend).toHaveBeenCalledWith("参考 @收费设计", undefined, {
      sessionMentions: [{ id: session("pricing", "收费设计").handle?.id, name: "收费设计", session_key: "websocket:pricing", title: "收费设计" }],
    });

    resetComposerTest();
    const onDropSend = vi.fn();
    render(<ThreadComposer onSend={onDropSend} placeholder="Type your message..." sessions={[session("pricing", "收费设计", "讨论云存储")]} />);
    const dropInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(dropInput, { target: { value: "Compare notes" } });
    dropInput.setSelectionRange(7, 7);
    const dataTransfer = {
      types: [SESSION_DRAG_TYPE], effectAllowed: "copy", dropEffect: "none", files: [],
      getData: (type: string) => (type === SESSION_DRAG_TYPE ? "websocket:pricing" : ""),
    };
    fireEvent.dragEnter(dropInput, { dataTransfer });
    fireEvent.dragOver(dropInput, { dataTransfer });
    expect(dropInput).toHaveValue("Compare notes");
    expect(screen.getByTestId("composer-session-drag-preview")).toHaveTextContent("@收费设计");
    fireEvent.dragEnd(document);
    expect(screen.queryByTestId("composer-session-drag-preview")).not.toBeInTheDocument();
    fireEvent.dragEnter(dropInput, { dataTransfer });
    fireEvent.dragOver(dropInput, { dataTransfer });
    fireEvent.drop(dropInput, { dataTransfer });
    expect(dropInput).toHaveValue("Compare @收费设计 notes");
    expect(screen.queryByTestId("composer-session-drag-preview")).not.toBeInTheDocument();
    expect(screen.getByTestId("composer-session-mention-收费设计")).toHaveTextContent("@收费设计");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onDropSend).toHaveBeenCalledWith("Compare @收费设计 notes", undefined, {
      sessionMentions: [{ id: session("pricing", "收费设计").handle?.id, name: "收费设计", session_key: "websocket:pricing", title: "收费设计" }],
    });

    resetComposerTest();
    const onPunctDrop = vi.fn();
    const punctTargets = [session("pricing", "Pricing", "", "bime"), session("notes", "Notes", "", "luma")];
    render(<ThreadComposer onSend={onPunctDrop} sessions={punctTargets} />);
    const punctInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(punctInput, { target: { value: "@bime、", selectionStart: 6 } });
    const punctDt = { types: [SESSION_DRAG_TYPE], files: [], getData: () => punctTargets[1].key };
    fireEvent.dragOver(punctInput, { dataTransfer: punctDt });
    expect(screen.getByTestId("composer-session-drag-preview")).toHaveTextContent("@luma");
    expect(punctInput).toHaveValue("@bime、");
    fireEvent.drop(punctInput, { dataTransfer: punctDt });
    expect(punctInput).toHaveValue("@bime、@luma ");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onPunctDrop).toHaveBeenCalledWith("@bime、@luma", undefined, {
      sessionMentions: punctTargets.map((target) => ({
        id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
      })),
    });

    resetComposerTest();
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." sessions={[]} />);
    const selfInput = screen.getByLabelText("Message input");
    const selfDt = { types: [SESSION_DRAG_TYPE], effectAllowed: "copyMove", dropEffect: "copy", files: [], getData: () => "websocket:current" };
    expect(fireEvent.dragEnter(selfInput, { dataTransfer: selfDt })).toBe(true);
    expect(fireEvent.dragOver(selfInput, { dataTransfer: selfDt })).toBe(true);
    expect(screen.queryByTestId("composer-session-drag-preview")).not.toBeInTheDocument();

    for (const separator of [" ", "、"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = Array.from({ length: 9 }, (_, index) => session(`topic-${index}`, `Topic${index}`));
      render(<ThreadComposer onSend={onSend} sessions={targets} />, { wrapper: ToastProvider });
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: targets.map((target) => `@${target.handle?.name}`).join(separator) } });
      for (const target of targets) {
        expect(screen.getByTestId(`composer-session-mention-${target.handle?.name}`), separator).toBeInTheDocument();
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend.mock.calls[0]?.[2].sessionMentions.map((m: { session_key: string }) => m.session_key), separator)
        .toEqual(targets.map((target) => target.key));
    }

    for (const entry of ["palette", "drop"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = Array.from({ length: 9 }, (_, index) => session(`topic-${index}`, `Topic${index}`, "", `ref${index}x`));
      render(<ThreadComposer onSend={onSend} sessions={targets} />);
      const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
      const text = `${targets.slice(0, 8).map((target) => `@${target.handle?.name}`).join(" ")} @ref8`;
      fireEvent.change(input, { target: { value: text, selectionStart: text.length } });
      expect(screen.getByRole("option", { name: /@ref8x/i }), entry).toBeInTheDocument();
      if (entry === "palette") fireEvent.keyDown(input, { key: "Tab" });
      else {
        const dt = { types: [SESSION_DRAG_TYPE], files: [], getData: () => targets[8].key };
        input.setSelectionRange(text.lastIndexOf("@"), text.length);
        fireEvent.dragOver(input, { dataTransfer: dt });
        expect(screen.getByTestId("composer-session-drag-preview"), entry).toHaveTextContent("@ref8x");
        fireEvent.drop(input, { dataTransfer: dt });
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend.mock.calls[0]?.[2].sessionMentions.map((m: { session_key: string }) => m.session_key), entry)
        .toEqual(targets.map((target) => target.key));
    }

    for (const entry of ["typed", "selected"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const target = session("z-target", "Plan", "Original plan");
      const { rerender } = render(<ThreadComposer onSend={onSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." sessions={[target]} />);
      const input = screen.getByLabelText("Message input");
      if (entry === "typed") fireEvent.change(input, { target: { value: "@Plan " } });
      else { fireEvent.change(input, { target: { value: "@", selectionStart: 1 } }); fireEvent.keyDown(input, { key: "Tab" }); }
      const replacement = session("a-new", "New plan", "", "Plan");
      rerender(<ThreadComposer onSend={onSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." sessions={[replacement]} />);
      expect(screen.getByTestId("composer-session-mention-Plan"), entry).toHaveTextContent("@Plan");
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.click(screen.getByRole("button", { name: "Send now" }));
      expect(onSend, entry).toHaveBeenCalledWith("@Plan", undefined, {
        sessionMentions: [{ id: session("z-target", "Plan").handle?.id, name: "Plan", session_key: "websocket:z-target", title: "Plan" }],
        continueActiveTurn: true,
      });
    }

    for (const entry of ["palette", "drop"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const original = session("original", "Original plan", "", "bime");
      const replacement = session("replacement", "New plan", "", "bime");
      const composer = (target: ChatSummary) => <ThreadComposer onSend={onSend} sessions={[target]} />;
      const { rerender } = render(composer(original));
      const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "@bime " } });
      rerender(composer(replacement));
      const dt = { types: [SESSION_DRAG_TYPE], files: [], getData: () => replacement.key };
      if (entry === "palette") {
        fireEvent.change(input, { target: { value: "@bime @bi", selectionStart: 9 } });
        expect(screen.queryByRole("option", { name: /@bime/i }), entry).not.toBeInTheDocument();
      } else {
        fireEvent.dragOver(input, { dataTransfer: dt });
        expect(screen.queryByTestId("composer-session-drag-preview"), entry).not.toBeInTheDocument();
        fireEvent.drop(input, { dataTransfer: dt });
        expect(input, entry).toHaveValue("@bime ");
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend.mock.calls[0]?.[2].sessionMentions, entry).toEqual([{
        id: original.handle?.id, name: "bime", session_key: original.key, title: original.title,
      }]);
      if (entry === "palette") {
        fireEvent.change(input, { target: { value: "@bi", selectionStart: 3 } });
        expect(screen.getByRole("option", { name: /@bime/i }), entry).toBeInTheDocument();
        fireEvent.keyDown(input, { key: "Tab" });
      } else {
        fireEvent.dragOver(input, { dataTransfer: dt });
        expect(screen.getByTestId("composer-session-drag-preview"), entry).toHaveTextContent("@bime");
        fireEvent.drop(input, { dataTransfer: dt });
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend.mock.calls[1]?.[2].sessionMentions, entry).toEqual([{
        id: replacement.handle?.id, name: "bime", session_key: replacement.key, title: replacement.title,
      }]);
    }
  });

  it("highlights slash, skill, and leading bang references with native copy/cut/undo and IME mirroring", () => {
    const onSlashSend = vi.fn();
    render(<ThreadComposer onSend={onSlashSend} slashCommands={COMMANDS} />);
    const slashInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    const slashText = "/inspect $workflow 中文 English";
    fireEvent.change(slashInput, { target: { value: slashText, selectionStart: slashText.length } });
    const command = screen.getByTestId("composer-slash-command");
    const skill = screen.getByTestId("composer-skill-reference-workflow");
    expect(command).toHaveTextContent("/inspect");
    expect(command.className).toBe(skill.className);
    expect(command.getAttribute("style")).toBe(skill.getAttribute("style"));
    expect(slashInput.previousElementSibling).toHaveAttribute("aria-hidden", "true");
    expect(slashInput.previousElementSibling?.textContent).toBe(slashText);
    slashInput.setSelectionRange(1, 4);
    const setSlashData = vi.fn();
    fireEvent.copy(slashInput, { clipboardData: { setData: setSlashData } });
    expect(setSlashData).toHaveBeenCalledWith("text/plain", "ins");
    fireEvent.cut(slashInput, { clipboardData: { setData: setSlashData } });
    expect(slashInput).toHaveValue("/pect $workflow 中文 English");
    expect(screen.queryByTestId("composer-slash-command")).not.toBeInTheDocument();
    fireEvent.keyDown(slashInput, { key: "z", ctrlKey: true });
    expect(slashInput).toHaveValue(slashText);
    expect(slashInput.selectionStart).toBe(1);
    expect(slashInput.selectionEnd).toBe(4);
    expect(screen.getByTestId("composer-slash-command")).toHaveTextContent("/inspect");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSlashSend).toHaveBeenCalledWith(slashText, undefined, { sideChannel: true });

    resetComposerTest();
    const onSkillSend = vi.fn();
    render(<ThreadComposer onSend={onSkillSend} />);
    const skillInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    const skillText = "like $workflow 与 $skill-creator，$";
    fireEvent.change(skillInput, { target: { value: skillText, selectionStart: skillText.length } });
    expect(screen.getByTestId("composer-skill-reference-workflow")).toHaveTextContent(/^\$workflow$/);
    expect(screen.getByTestId("composer-skill-reference-skill-creator")).toHaveTextContent(/^\$skill-creator$/);
    expect(skillInput).toHaveValue(skillText);
    expect(skillInput.previousElementSibling).toHaveAttribute("aria-hidden", "true");
    expect(skillInput.previousElementSibling?.textContent).toBe(skillText);
    const start = skillText.indexOf("workflow") + 1;
    const end = start + 4;
    skillInput.setSelectionRange(start, end);
    const setSkillData = vi.fn();
    fireEvent.copy(skillInput, { clipboardData: { setData: setSkillData } });
    expect(setSkillData).toHaveBeenCalledWith("text/plain", skillText.slice(start, end));
    fireEvent.cut(skillInput, { clipboardData: { setData: setSkillData } });
    expect(skillInput).toHaveValue(skillText.slice(0, start) + skillText.slice(end));
    fireEvent.keyDown(skillInput, { key: "z", ctrlKey: true });
    expect(skillInput).toHaveValue(skillText);
    expect(skillInput.selectionStart).toBe(start);
    expect(skillInput.selectionEnd).toBe(end);
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSkillSend).toHaveBeenCalledWith(skillText, undefined, undefined);

    resetComposerTest();
    const onBangSend = vi.fn();
    render(<ThreadComposer onSend={onBangSend} />);
    const bangInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(bangInput, { target: { value: "$workflow " } });
    const referenceColor = screen.getByTestId("composer-skill-reference-workflow").style.color;
    const bangCmd = '  !echo "hello! $workflow @typography"\nWrite-Output done';
    fireEvent.change(bangInput, { target: { value: bangCmd } });
    const bang = screen.getByTestId("composer-shell-prefix");
    expect(bang).toHaveTextContent(/^!$/);
    expect(bang.style.color).toBe(referenceColor);
    expect(bangInput.previousElementSibling).toHaveAttribute("aria-hidden", "true");
    expect(bangInput.previousElementSibling?.textContent).toBe(bangCmd);
    expect(bangInput).toHaveValue(bangCmd);
    fireEvent.keyDown(bangInput, { key: "Enter" });
    expect(onBangSend).toHaveBeenCalledWith(bangCmd.trim(), undefined, { sideChannel: true, userShell: true });

    for (const prefix of ["", "/inspect "] as const) {
      resetComposerTest();
      const onImeSend = vi.fn();
      render(<ThreadComposer onSend={onImeSend} slashCommands={COMMANDS} />);
      const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: `${prefix}$workflow ` } });
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: `${prefix}$workflow zhong` } });
      if (prefix) expect(screen.getByTestId("composer-slash-command"), prefix).toHaveTextContent("/inspect");
      expect(screen.getByTestId("composer-skill-reference-workflow"), prefix).toHaveTextContent(/^\$workflow$/);
      expect(input.previousElementSibling?.textContent, prefix).toBe(input.value);
      expect(input.previousElementSibling, prefix).toHaveClass("z-20");
      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      expect(onImeSend, prefix).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: `${prefix}$workflow 中` } });
      fireEvent.compositionEnd(input, { data: "中" });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onImeSend, prefix).toHaveBeenCalledWith(`${prefix}$workflow 中`, undefined, prefix ? { sideChannel: true } : undefined);
    }
  });

  it("opens, ranks, groups, and recalls skills from $ triggers", () => {
    const skillName = "arxiv-intelligence-filter";
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Type your message..."
        skills={[
          { name: skillName, description: "Fetch and summarize the latest AI research papers every day", source: "builtin", enabled: true, available: true },
          { name: "arxiv-disabled", description: "Disabled research workflow", source: "builtin", enabled: false, available: true },
          { name: "arxiv-unavailable", description: "Unavailable research workflow", source: "builtin", enabled: true, available: false },
        ]}
        slashCommands={COMMANDS}
      />,
    );
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "/git", selectionStart: 4 } });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "please use $arxiv", selectionStart: 17 } });
    const palette = screen.getByRole("listbox", { name: "Skills" });
    const option = within(palette).getByRole("option", { name: new RegExp(skillName, "i") });
    const name = option.querySelector("[data-palette-skill-name]");
    expect(name).toHaveTextContent(skillName);
    expect(name).not.toHaveClass("truncate");
    expect(within(palette).queryByText("arxiv-disabled")).not.toBeInTheDocument();
    expect(within(palette).queryByText("arxiv-unavailable")).not.toBeInTheDocument();
    expect(within(palette).queryByText("/model")).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input).toHaveValue(`please use $${skillName} `);
    expect(screen.getByTestId(`composer-skill-reference-${skillName}`)).toHaveTextContent(`$${skillName}`);

    resetComposerTest();
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Type your message..."
        skills={[
          { name: "skill-creator", description: "Create or update AgentSkills", source: "builtin", available: true },
          { name: "setup-update", description: "Configure upgrades", source: "builtin", available: true },
          { name: "upload-files", description: "Transfer local files", source: "builtin", available: true },
          { name: "up", description: "Exact match", source: "workspace", available: true },
        ]}
      />,
    );
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "$up", selectionStart: 3 } });
    const rankOptions = within(screen.getByRole("listbox", { name: "Skills" })).getAllByRole("option");
    expect(rankOptions).toHaveLength(4);
    expect(rankOptions[0]).toHaveTextContent("$up");
    expect(rankOptions[0]).toHaveTextContent("Custom");
    expect(rankOptions[1]).toHaveTextContent("$upload-files");
    expect(rankOptions[2]).toHaveTextContent("$setup-update");
    expect(rankOptions[3]).toHaveTextContent("$skill-creator");

    resetComposerTest();
    const mixedSkills = [
      ...Array.from({ length: 8 }, (_, index) => ({
        name: `skill-${index}`, description: `Skill ${index}`, source: "builtin", available: true,
      })),
      { name: "workspace-deploy", description: "Deploy workspace build", source: "workspace", available: true },
    ];
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." skills={mixedSkills} />);
    const groupInput = screen.getByLabelText("Message input");
    fireEvent.change(groupInput, { target: { value: "$skill-7", selectionStart: 8 } });
    fireEvent.keyDown(groupInput, { key: "Tab" });
    fireEvent.change(groupInput, { target: { value: "$", selectionStart: 1 } });
    const groupPalette = screen.getByRole("listbox", { name: "Skills" });
    expect(within(groupPalette).getByRole("group", { name: "Recent" })).toBeInTheDocument();
    expect(within(groupPalette).getByRole("group", { name: "Custom" })).toBeInTheDocument();
    expect(within(groupPalette).getByRole("group", { name: "Built-in" })).toBeInTheDocument();
    const groupOptions = within(groupPalette).getAllByRole("option");
    expect(groupOptions).toHaveLength(9);
    expect(groupOptions[0]).toHaveTextContent("$skill-7");
    expect(groupOptions[1]).toHaveTextContent("$workspace-deploy");
  });

  it("renders mention palette badges/icons, mixed-script spacing, inline logos, brand emphasis, and display names", () => {
    render(<ThreadComposer onSend={vi.fn()} sessions={[session("pricing", "Pricing", "", "bime")]} cliApps={CLI_APPS} mcpPresets={MCP_PRESETS} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "@", selectionStart: 1 } });
    expect(screen.queryByText("CLI Apps")).not.toBeInTheDocument();
    expect(screen.queryByText("MCP servers")).not.toBeInTheDocument();
    const conversation = screen.getByRole("option", { name: /@bime Pricing/i });
    const app = screen.getByRole("option", { name: /@gimp GIMP .* CLI/i });
    const mcp = screen.getByRole("option", { name: /@browserbase Browserbase .* MCP/i });
    expect(conversation.children[0]).toHaveTextContent("@bime");
    expect(conversation.children[1]).toHaveTextContent("Pricing");
    expect(conversation.querySelector('[data-product-icon="conversation"]')).not.toBeInTheDocument();
    expect(app.children[0]).toHaveTextContent("@gimp");
    expect(app.children[1].querySelector("img")).toHaveAttribute("src", CLI_APPS[0].logo_url);
    expect(app.children[1]).toHaveTextContent("GIMP");
    expect(app).toHaveClass("touch-target");
    expect(within(app).getByText("CLI")).toBeInTheDocument();
    expect(within(app).getByText("@gimp")).toBeInTheDocument();
    expect(mcp.children[0]).toHaveTextContent("@browserbase");
    expect(mcp.children[1].querySelector("img")).toHaveAttribute("src", MCP_PRESETS[0].logo_url);
    expect(mcp.children[1]).toHaveTextContent("Browserbase");
    expect(mcp).toHaveClass("touch-target");
    expect(within(mcp).getByText("MCP")).toBeInTheDocument();
    expect(within(mcp).getByText("@browserbase")).toBeInTheDocument();

    resetComposerTest();
    render(<ThreadComposer onSend={vi.fn()} cliApps={CLI_APPS} />);
    const spacingInput = screen.getByLabelText("Message input");
    const spacingVal = "定位原因, 提 @gimp issue, i并提 $workflow";
    fireEvent.change(spacingInput, { target: { value: spacingVal, selectionStart: spacingVal.length } });
    const display = "定位原因, 提 @\u00a0GIMP issue, i并提 $workflow";
    const overlay = spacingInput.previousElementSibling;
    expect(spacingInput).toHaveValue(display);
    expect(overlay).toHaveAttribute("aria-hidden", "true");
    expect(overlay?.textContent).toBe(display);
    expect(spacingInput).toHaveClass("[text-autospace:no-autospace]");
    expect(overlay).toHaveClass("[text-autospace:no-autospace]");
    expect(screen.getByTestId("composer-skill-reference-workflow")).toHaveTextContent("$workflow");

    fireEvent.change(spacingInput, { target: { value: "meeting in @gimp", selectionStart: 16 } });
    expect(spacingInput).toHaveValue("meeting in @\u00a0GIMP");
    const token = screen.getByTestId("composer-cli-mention-gimp");
    expect(token.textContent).toBe("@\u00a0GIMP");
    expect(token).toHaveClass("font-normal", "text-foreground");
    expect(token).not.toHaveClass("font-[550]");
    expect(token.className).not.toContain("zoom-in");
    expect(token.className).not.toContain("px-");
    expect(token.className).not.toContain("mx-");
    expect(token.style.textShadow).toBe("");
    const logo = screen.getByTestId("composer-cli-mention-logo-gimp");
    expect(logo.className).toContain("top-1/2");
    expect(logo.className).toContain("left-0");
    expect(logo.className).not.toContain("-top-");
    expect(logo).toHaveClass("h-[0.9em]", "w-[0.9em]", "rounded-[0.25em]");
    expect(logo.parentElement).toHaveTextContent("@");
    expect(logo.parentElement).toHaveClass("inline");
    expect(logo.parentElement).not.toHaveClass("inline-block");
    expect(logo.parentElement?.className).not.toMatch(/(?:^|\s)(?:w-|m[rlx]-|p[rlx]-)/);

    for (const kind of ["cli", "mcp"] as const) {
      resetComposerTest();
      render(<ThreadComposer
        onSend={vi.fn()}
        cliApps={kind === "cli" ? [{ ...CLI_APPS[0], name: "linear", display_name: "Linear" }] : []}
        mcpPresets={kind === "mcp" ? [{ ...MCP_PRESETS[0], name: "linear", display_name: "Linear" }] : []}
      />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: "@linear 帮我查看", selectionStart: 12 } });
      const brandToken = screen.getByTestId(`composer-${kind}-mention-linear`);
      const nameEl = brandToken.lastElementChild!;
      expect(nameEl, kind).toHaveTextContent("Linear");
      expect(nameEl, kind).toHaveClass("[-webkit-text-stroke:0.4px_currentColor]");
      expect(brandToken, kind).toHaveClass("font-normal");
      expect(brandToken.firstElementChild, kind).not.toHaveClass("[-webkit-text-stroke:0.4px_currentColor]");
      expect(input, kind).toHaveValue("@\u00a0Linear 帮我查看");
      expect(input, kind).not.toHaveClass("font-semibold");
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "@\u00a0Linear 帮我查看n" } });
      expect(brandToken.lastElementChild, kind).toBe(nameEl);
      expect(nameEl, kind).toHaveClass("[-webkit-text-stroke:0.4px_currentColor]");
    }

    resetComposerTest();
    const unbrandedApp: CliAppInfo = {
      name: "obsidian-agent-cli", display_name: "Obsidian CLI", category: "productivity",
      description: "Obsidian automation", requires: "", source: "local", entry_point: "obsidian-agent",
      install_supported: true, installed: true, available: true, status: "installed",
      logo_url: null, brand_color: null, skill_installed: true,
    };
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." cliApps={[unbrandedApp]} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "@obsidian-agent-cli", selectionStart: 19 } });
    expect(screen.getByTestId("composer-cli-mention-obsidian-agent-cli")).toHaveClass("text-foreground");

    for (const [name, displayName] of [
      ["linear", "Linear"], ["drawio", "Draw.io"], ["google-drive", "Google Drive"],
      ["iterm2", "iTerm2"], ["gimp", "GIMP"], ["1password", "1Password"],
      ["local", "本地应用"], ["fallback", "  "],
    ] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} cliApps={[{ ...CLI_APPS[0], name, display_name: displayName }]} />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: `请用 @${name} 帮我`, selectionStart: name.length + 5 } });
      const label = displayName.trim() || name;
      expect(input, name).toHaveValue(`请用 @\u00a0${label} 帮我`);
      expect(screen.getByTestId(`composer-cli-mention-${name}`).textContent, name).toBe(`@\u00a0${label}`);
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, name).toHaveBeenCalledWith(`请用 @${name} 帮我`, undefined, {
        cliApps: [expect.objectContaining({ name, display_name: displayName })],
      });
    }
  });

  it("handles brand mention copy/cut/undo/unit-delete, Chinese IME composition, session-switch reset, and scroll mirror", async () => {
    const onMultiSend = vi.fn();
    render(<ThreadComposer onSend={onMultiSend} cliApps={[
      { ...CLI_APPS[0], name: "drive", display_name: "Google Drive" },
      { ...CLI_APPS[1], name: "drawio", display_name: "Draw.io" },
    ]} />);
    const multiInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(multiInput, { target: { value: "@drive @drawio" } });
    multiInput.setSelectionRange(14, 14);
    await userEvent.type(multiInput, " hello", { skipClick: true });
    expect(multiInput).toHaveValue("@\u00a0Google Drive hello @Draw.io");
    multiInput.setSelectionRange(0, 14);
    const setData = vi.fn();
    fireEvent.copy(multiInput, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledWith("text/plain", "@drive");
    fireEvent.cut(multiInput, { clipboardData: { setData } });
    expect(multiInput).toHaveValue(" hello @Draw.io");
    fireEvent.keyDown(multiInput, { key: "z", metaKey: true });
    expect(multiInput).toHaveValue("@\u00a0Google Drive hello @Draw.io");
    fireEvent.keyDown(multiInput, { key: "z", metaKey: true, shiftKey: true });
    expect(multiInput).toHaveValue(" hello @Draw.io");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onMultiSend).toHaveBeenCalledWith("hello @drawio", undefined, {
      cliApps: [expect.objectContaining({ name: "drawio" })],
    });

    resetComposerTest();
    render(<ThreadComposer onSend={vi.fn()} mcpPresets={[{ ...MCP_PRESETS[0], name: "drive", display_name: "Google Drive" }]} />);
    const delInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(delInput, { target: { value: "@drive!" } });
    delInput.setSelectionRange(14, 14);
    await userEvent.keyboard("{Backspace}");
    expect(delInput).toHaveValue("!");
    fireEvent.keyDown(delInput, { key: "z", ctrlKey: true });
    expect(delInput).toHaveValue("@\u00a0Google Drive!");

    resetComposerTest();
    const onImeSend = vi.fn();
    render(<ThreadComposer onSend={onImeSend} cliApps={[{ ...CLI_APPS[0], name: "drive", display_name: "Google Drive" }]} />);
    const imeInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(imeInput, { target: { value: "@drive " } });
    const logo = screen.getByTestId("composer-cli-mention-logo-drive");
    fireEvent.compositionStart(imeInput);
    expect(screen.getByTestId("composer-cli-mention-logo-drive")).toBe(logo);
    fireEvent.change(imeInput, { target: { value: "@\u00a0Google Drive 中", selectionStart: 16 } });
    expect(imeInput).toHaveValue("@\u00a0Google Drive 中");
    expect(imeInput).toHaveClass("text-transparent");
    expect(imeInput.previousElementSibling).toHaveClass("z-20");
    expect(screen.getByTestId("composer-cli-mention-logo-drive")).toBe(logo);
    expect(imeInput.previousElementSibling?.textContent).toBe(imeInput.value);
    fireEvent.keyDown(imeInput, { key: "Enter", isComposing: true });
    expect(onImeSend).not.toHaveBeenCalled();
    fireEvent.compositionEnd(imeInput, { data: "中" });
    expect(imeInput).toHaveValue("@\u00a0Google Drive 中");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onImeSend).toHaveBeenCalledWith("@drive 中", undefined, {
      cliApps: [expect.objectContaining({ name: "drive" })],
    });

    resetComposerTest();
    const onCancelImeSend = vi.fn();
    render(<ThreadComposer onSend={onCancelImeSend} mcpPresets={[{ ...MCP_PRESETS[0], name: "drive", display_name: "Google Drive" }]} />);
    const cancelInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(cancelInput, { target: { value: "@drive next" } });
    cancelInput.setSelectionRange(4, 4);
    fireEvent.compositionStart(cancelInput);
    fireEvent.change(cancelInput, { target: { value: "@\u00a0Gonogle Drive next", selectionStart: 5 } });
    fireEvent.change(cancelInput, { target: { value: "@\u00a0Google Drive next", selectionStart: 4 } });
    fireEvent.compositionEnd(cancelInput, { data: "" });
    expect(cancelInput).toHaveValue("@\u00a0Google Drive next");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onCancelImeSend).toHaveBeenCalledWith("@drive next", undefined, {
      mcpPresets: [expect.objectContaining({ name: "drive" })],
    });

    resetComposerTest();
    const props = { onSend: vi.fn(), cliApps: CLI_APPS };
    const { rerender } = render(<ThreadComposer {...props} pendingQueueKey="chat-a" />);
    const switchInput = screen.getByLabelText("Message input");
    fireEvent.change(switchInput, { target: { value: "@gimp " } });
    fireEvent.compositionStart(switchInput);
    fireEvent.change(switchInput, { target: { value: "@\u00a0GIMP 草稿" } });
    rerender(<ThreadComposer {...props} pendingQueueKey="chat-b" />);
    expect(switchInput).toHaveValue("");
    fireEvent.compositionEnd(switchInput, { data: "草稿" });
    fireEvent.keyDown(switchInput, { key: "z", metaKey: true });
    expect(switchInput).toHaveValue("");

    resetComposerTest();
    render(<ThreadComposer onSend={vi.fn()} cliApps={CLI_APPS} />);
    const scrollInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(scrollInput, { target: { value: "@gimp\n" } });
    const overlay = scrollInput.previousElementSibling as HTMLElement;
    expect(overlay.textContent).toBe("@\u00a0GIMP\n\u200b");
    expect(scrollInput).toHaveClass("block");
    scrollInput.scrollTop = 80;
    fireEvent.scroll(scrollInput);
    expect(overlay.scrollTop).toBe(80);
  });

  it("positions suggestion palettes across downward hero, visualViewport keyboard, iOS pan, short landscape, and pinch zoom", async () => {
    vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ top: 40, bottom: 160, width: 800, height: 120 }));
    Object.defineProperty(window, "innerHeight", { value: 330, configurable: true });
    render(<ThreadComposer onSend={vi.fn()} placeholder="Ask anything..." slashCommands={COMMANDS} variant="hero" />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/" } });
    await waitFor(() => {
      const palette = screen.getByRole("listbox", { name: "Slash commands" });
      expect(palette.className).toContain("top-full");
      expect(palette).toHaveStyle({ maxHeight: "162px" });
    });

    resetComposerTest();
    vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ top: 120, bottom: 220, width: 390, height: 100 }));
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    stubVisualViewport({ height: 300 });
    render(<ThreadComposer onSend={vi.fn()} placeholder="Ask anything..." slashCommands={COMMANDS} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/" } });
    await waitFor(() => {
      const palette = screen.getByRole("listbox", { name: "Slash commands" });
      expect(palette.className).toContain("bottom-full");
      expect(palette).toHaveStyle({ maxHeight: "112px" });
    });

    for (const trigger of ["/", "@"] as const) {
      resetComposerTest();
      stubVisualViewport({ height: 396, offsetTop: 350 });
      let formTop = 274;
      let frameHeight = 396;
      vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ top: formTop, width: 388, height: 112 }));
      vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ top: 0, width: 420, height: frameHeight }));
      render(<div id="root" className="visual-viewport" style={{ overflowY: "hidden" }}><ThreadComposer onSend={vi.fn()} slashCommands={COMMANDS} cliApps={CLI_APPS} /></div>);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: trigger, selectionStart: 1 } });
      const palette = screen.getByRole("listbox");
      expect(palette, trigger).toHaveClass("bottom-full");
      expect(palette, trigger).toHaveStyle({ maxHeight: "266px" });
      formTop = 620;
      frameHeight = 746;
      Object.assign(window.visualViewport!, { height: 746, offsetTop: 0 });
      act(() => window.visualViewport!.dispatchEvent(new Event("resize")));
      expect(palette, trigger).toHaveStyle({ maxHeight: "288px" });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(screen.queryByRole("listbox"), trigger).not.toBeInTheDocument();
      expect(input, trigger).not.toHaveValue(trigger);
    }

    for (const trigger of ["/", "@"] as const) {
      resetComposerTest();
      stubVisualViewport({ height: 128, offsetTop: 208 });
      let landscape = true;
      vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ top: landscape ? 44 : 274, width: landscape ? 744 : 388, height: 112 }));
      vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLDivElement) {
        return this.id === "root"
          ? rect({ top: 0, width: landscape ? 776 : 420, height: landscape ? 128 : 396 })
          : rect({ top: landscape ? 44 : 0, width: landscape ? 776 : 420, height: landscape ? 84 : 396 });
      });
      const onSend = vi.fn();
      render(
        <div id="root" className="visual-viewport short-visual-viewport" style={{ overflowY: "hidden" }}>
          <div style={{ overflowY: "auto" }}><ThreadComposer onSend={onSend} slashCommands={COMMANDS} cliApps={CLI_APPS} /></div>
        </div>,
      );
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: trigger, selectionStart: 1 } });
      const palette = screen.getByRole("listbox");
      expect(palette, trigger).toHaveClass("col-start-2");
      expect(palette, trigger).not.toHaveClass("absolute");
      expect(palette, trigger).toHaveStyle({ maxHeight: "84px" });
      expect(input.closest("form"), trigger).toHaveAttribute("data-palette-beside", "true");
      landscape = false;
      document.getElementById("root")!.classList.remove("short-visual-viewport");
      Object.assign(window.visualViewport!, { height: 396, offsetTop: 350 });
      act(() => window.visualViewport!.dispatchEvent(new Event("resize")));
      expect(palette, trigger).toHaveClass("bottom-full");
      expect(palette, trigger).toHaveStyle({ maxHeight: "266px" });
      expect(input, trigger).toHaveValue(trigger);
      fireEvent.click(screen.getAllByRole("option")[0]!);
      expect(screen.queryByRole("listbox"), trigger).not.toBeInTheDocument();
      expect(input.closest("form"), trigger).not.toHaveAttribute("data-palette-beside");
      expect(onSend, trigger).not.toHaveBeenCalled();
    }

    for (const zoomed of [false, true]) {
      resetComposerTest();
      stubVisualViewport({ height: 300, offsetTop: 100 });
      if (zoomed) Object.assign(window.visualViewport!, { scale: 2 });
      vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ top: 220, width: 390, height: 100 }));
      render(<div id="root" className={zoomed ? "visual-viewport" : undefined}><ThreadComposer onSend={vi.fn()} slashCommands={COMMANDS} /></div>);
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/" } });
      expect(screen.getByRole("listbox"), `zoomed=${zoomed}`).toHaveStyle({ maxHeight: "112px" });
      expect(screen.getByRole("listbox"), `zoomed=${zoomed}`).toHaveClass("bottom-full");
    }
  });

  it("handles bang shell commands across unconfigured model, active turns, literal args, rejection, attachments, and quotes", async () => {
    for (const command of ["!pwd", "  ! pwd  ", "!Write-Output first\nWrite-Output second", "!"]) {
      resetComposerTest();
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} modelNeedsSetup />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: command } });
      fireEvent.click(screen.getByRole("button", { name: "Run Shell command" }));
      expect(onSend, command).toHaveBeenCalledWith(command.trim(), undefined, { sideChannel: true, userShell: true });
      expect(input, command).toHaveValue("");
    }

    resetComposerTest();
    const onActiveSend = vi.fn();
    const onActiveStop = vi.fn();
    const activeView = render(<ThreadComposer onSend={onActiveSend} onStop={onActiveStop} isStreaming />);
    const activeInput = screen.getByLabelText("Message input");
    fireEvent.change(activeInput, { target: { value: "waiting guidance" } });
    fireEvent.keyDown(activeInput, { key: "Enter" });
    fireEvent.change(activeInput, { target: { value: "!pwd" } });
    fireEvent.keyDown(activeInput, { key: "Enter" });
    expect(onActiveSend).toHaveBeenCalledOnce();
    expect(onActiveSend).toHaveBeenCalledWith("!pwd", undefined, { sideChannel: true, userShell: true });
    expect(within(screen.getByRole("group", { name: "Waiting to send" })).getByText("waiting guidance")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    expect(onActiveStop).not.toHaveBeenCalled();
    activeView.rerender(<ThreadComposer onSend={onActiveSend} onStop={onActiveStop} isStreaming={false} />);
    await waitFor(() => expect(onActiveSend).toHaveBeenCalledTimes(2));
    expect(onActiveSend).toHaveBeenLastCalledWith("waiting guidance");

    for (const command of ["!echo @gimp", "!echo $weather"]) {
      resetComposerTest();
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} cliApps={CLI_APPS} skills={[{ name: "weather", description: "Weather", source: "builtin", available: true }]} />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: command, selectionStart: command.length } });
      expect(input, command).toHaveValue(command);
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend, command).toHaveBeenCalledWith(command, undefined, { sideChannel: true, userShell: true });
    }

    resetComposerTest();
    const onOrdinarySend = vi.fn();
    render(<ThreadComposer onSend={onOrdinarySend} />);
    const ordinaryInput = screen.getByLabelText("Message input");
    fireEvent.change(ordinaryInput, { target: { value: "Please explain !pwd" } });
    fireEvent.keyDown(ordinaryInput, { key: "Enter" });
    expect(onOrdinarySend).toHaveBeenCalledWith("Please explain !pwd", undefined, undefined);

    resetComposerTest();
    const onRejectSend = vi.fn().mockRejectedValue(new Error("Shell send rejected"));
    const rejectView = render(<ThreadComposer onSend={onRejectSend} />, { wrapper: ToastProvider });
    const rejectInput = screen.getByLabelText("Message input");
    fireEvent.change(rejectInput, { target: { value: "!pwd" } });
    fireEvent.keyDown(rejectInput, { key: "Enter" });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Shell send rejected"));
    expect(rejectInput).toHaveValue("!pwd");
    rejectView.rerender(<ThreadComposer onSend={onRejectSend} isStreaming={false} />);
    expect(onRejectSend).toHaveBeenCalledOnce();
    expect(onRejectSend).toHaveBeenCalledWith("!pwd", undefined, { sideChannel: true, userShell: true });

    resetComposerTest();
    const onAttachReject = vi.fn();
    const attachView = render(<ThreadComposer onSend={onAttachReject} />, { wrapper: ToastProvider });
    fireEvent.change(attachView.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "photo.png", { type: "image/png" })] },
    });
    const attachInput = screen.getByLabelText("Message input");
    fireEvent.change(attachInput, { target: { value: "!pwd" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Run Shell command" })).toBeEnabled());
    fireEvent.keyDown(attachInput, { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent("Remove attachments and quoted text before running a command.");
    expect(onAttachReject).not.toHaveBeenCalled();
    expect(attachInput).toHaveValue("!pwd");
    expect(screen.getByRole("button", { name: "Remove attachment" })).toHaveAttribute("aria-description", "photo.png");

    resetComposerTest();
    const onQuoteReject = vi.fn();
    const onQuoteChange = vi.fn();
    render(<ThreadComposer onSend={onQuoteReject} quotedContext="keep this quote" onQuotedContextChange={onQuoteChange} />, { wrapper: ToastProvider });
    const quoteInput = screen.getByLabelText("Message input");
    fireEvent.change(quoteInput, { target: { value: "!pwd" } });
    fireEvent.keyDown(quoteInput, { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent("Remove attachments and quoted text before running a command.");
    expect(quoteInput).toHaveValue("!pwd");
    expect(onQuoteReject).not.toHaveBeenCalled();
    expect(onQuoteChange).not.toHaveBeenCalled();
  });

  it("classifies slash command lifecycles across side-channel, unloaded metadata, /new, /stop, and /goal", () => {
    const onKnown = vi.fn();
    render(<ThreadComposer onSend={onKnown} placeholder="Type your message..." slashCommands={COMMANDS} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/inspect" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onKnown).toHaveBeenCalledWith("/inspect", undefined, { sideChannel: true });

    resetComposerTest();
    const onUnloaded = vi.fn();
    render(<ThreadComposer onSend={onUnloaded} placeholder="Type your message..." />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/status" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onUnloaded).toHaveBeenCalledWith("/status", undefined, undefined);

    resetComposerTest();
    const onUnloadedStop = vi.fn();
    const onStopUnused = vi.fn();
    render(<ThreadComposer onSend={onUnloadedStop} onStop={onStopUnused} isStreaming />);
    const unloadedInput = screen.getByLabelText("Message input");
    fireEvent.change(unloadedInput, { target: { value: "/stop" } });
    fireEvent.keyDown(unloadedInput, { key: "Enter" });
    expect(onUnloadedStop).toHaveBeenCalledWith("/stop", undefined, { continueActiveTurn: true });
    expect(onStopUnused).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();

    resetComposerTest();
    const onNew = vi.fn();
    const newCommand: SlashCommand[] = [{
      command: "/new", title: "New chat", description: "Reset this chat and start a fresh conversation.",
      icon: "square-pen", lifecycle: "finalize_active_turn", acceptsArgs: false,
    }];
    render(<ThreadComposer onSend={onNew} placeholder="Type your message..." slashCommands={newCommand} />);
    const newInput = screen.getByLabelText("Message input");
    fireEvent.change(newInput, { target: { value: "/new" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onNew).toHaveBeenCalledWith("/new", undefined, { sideChannel: true, finalizeActiveTurn: true });
    fireEvent.change(newInput, { target: { value: "/new with a title" } });
    expect(screen.queryByTestId("composer-slash-command")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onNew).toHaveBeenLastCalledWith("/new with a title", undefined, undefined);

    for (const isStreaming of [false, true]) {
      resetComposerTest();
      const onSend = vi.fn();
      const onStop = vi.fn();
      render(<ThreadComposer onSend={onSend} onStop={onStop} isStreaming={isStreaming} placeholder="Type your message..." slashCommands={COMMANDS} />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: "/stop" } });
      fireEvent.keyDown(input, { key: "Escape" });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onStop, `streaming=${isStreaming}`).toHaveBeenCalledTimes(1);
      expect(onSend, `streaming=${isStreaming}`).not.toHaveBeenCalled();
    }

    resetComposerTest();
    const onGoal = vi.fn();
    const goalCommand: SlashCommand[] = [{
      command: "/goal", title: "Start long-running goal",
      description: "Tell the agent to treat the request as a long-running goal.",
      icon: "activity", argHint: "<goal>", lifecycle: "agent_turn_with_args", acceptsArgs: true,
    }];
    render(<ThreadComposer onSend={onGoal} placeholder="Type your message..." slashCommands={goalCommand} />);
    const goalInput = screen.getByLabelText("Message input");
    fireEvent.change(goalInput, { target: { value: "/goal fix the release blocker" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onGoal).toHaveBeenCalledWith("/goal fix the release blocker", undefined, undefined);
    fireEvent.change(goalInput, { target: { value: "/goal" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onGoal).toHaveBeenLastCalledWith("/goal", undefined, { sideChannel: true });
  });

  it("manages streaming stop/send switching, coarse interjection, waiting guidance merging, and encoding stop", () => {
    const onStopOnly = vi.fn();
    render(<ThreadComposer onSend={vi.fn()} onStop={onStopOnly} isStreaming placeholder="Type your message..." />);
    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
    expect(onStopOnly).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Send message" })).not.toBeInTheDocument();

    resetComposerTest();
    const onSwitchSend = vi.fn();
    const onSwitchStop = vi.fn();
    render(<ThreadComposer onSend={onSwitchSend} onStop={onSwitchStop} isStreaming placeholder="Type your message..." />);
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    const switchInput = screen.getByLabelText("Message input");
    fireEvent.change(switchInput, { target: { value: "one more thing: " } });
    expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSwitchStop).not.toHaveBeenCalled();
    expect(onSwitchSend).toHaveBeenCalledWith("one more thing:", undefined, { continueActiveTurn: true });

    resetComposerTest();
    stubCoarsePointer();
    const onCoarseSend = vi.fn();
    render(<ThreadComposer onSend={onCoarseSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const coarseInput = screen.getByLabelText("Message input");
    fireEvent.change(coarseInput, { target: { value: "hold on, actually…" } });
    const keyEvent = createEvent.keyDown(coarseInput, { key: "Enter" });
    fireEvent(coarseInput, keyEvent);
    expect(keyEvent.defaultPrevented).toBe(false);
    expect(onCoarseSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onCoarseSend).toHaveBeenCalledWith("hold on, actually…", undefined, { continueActiveTurn: true });

    resetComposerTest();
    const onMergeSend = vi.fn();
    render(<ThreadComposer onSend={onMergeSend} onStop={vi.fn()} isStreaming />);
    const mergeInput = screen.getByLabelText("Message input");
    fireEvent.change(mergeInput, { target: { value: "waiting guidance" } });
    fireEvent.keyDown(mergeInput, { key: "Enter" });
    fireEvent.change(mergeInput, { target: { value: "send this now" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onMergeSend).toHaveBeenCalledWith("waiting guidance\nsend this now", undefined, { continueActiveTurn: true });
    expect(onMergeSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();

    resetComposerTest();
    const onSideChannel = vi.fn();
    render(<ThreadComposer onSend={onSideChannel} onStop={vi.fn()} isStreaming slashCommands={COMMANDS} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/inspect 5" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSideChannel).toHaveBeenCalledWith("/inspect 5", undefined, { sideChannel: true });

    resetComposerTest();
    vi.mocked(encodeImage).mockReturnValueOnce(new Promise(() => {}));
    const onEncodingStop = vi.fn();
    const encView = render(<ThreadComposer onSend={vi.fn()} onStop={onEncodingStop} isStreaming />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "unfinished draft" } });
    fireEvent.change(encView.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "photo.png", { type: "image/png" })] },
    });
    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
    expect(onEncodingStop).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("Message input")).toHaveValue("unfinished draft");
  });

  it("queues plain guidance and slash-prefixed text while immediately dispatching registered commands", () => {
    const onPlainSend = vi.fn();
    render(<ThreadComposer onSend={onPlainSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const plainInput = screen.getByLabelText("Message input");
    expect(plainInput).toHaveAttribute("placeholder", "Type your message...");
    fireEvent.change(plainInput, { target: { value: "keep the UI minimal" } });
    fireEvent.keyDown(plainInput, { key: "Enter" });
    expect(onPlainSend).not.toHaveBeenCalled();
    expect(plainInput).toHaveValue("");
    expect(screen.getByText("keep the UI minimal")).toBeInTheDocument();
    expect(screen.getByText("Waiting to send")).toBeInTheDocument();
    expect(screen.queryByText("Send now, or wait for the current response to finish.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onPlainSend).toHaveBeenCalledWith("keep the UI minimal", undefined, { continueActiveTurn: true });
    expect(screen.queryByText("keep the UI minimal")).not.toBeInTheDocument();

    for (const content of ["/tmp", "/home/user/project", "/stop/config.json", "/neaw"]) {
      resetComposerTest();
      const onSend = vi.fn();
      const composer = (isStreaming: boolean) => <ThreadComposer onSend={onSend} isStreaming={isStreaming} slashCommands={COMMANDS} />;
      const { rerender } = render(composer(true));
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: content } });
      expect(screen.queryByTestId("composer-slash-command"), content).not.toBeInTheDocument();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend, content).not.toHaveBeenCalled();
      expect(screen.getByRole("group", { name: "Waiting to send" }), content).toHaveTextContent(content);
      rerender(composer(false));
      expect(onSend, content).toHaveBeenCalledTimes(1);
      expect(onSend, content).toHaveBeenCalledWith(content);
      expect(screen.queryByRole("group", { name: "Waiting to send" }), content).not.toBeInTheDocument();
    }

    for (const content of ["/inspect 5", "/stop now", "/STOP@nanobot now"]) {
      resetComposerTest();
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} isStreaming slashCommands={COMMANDS} />);
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: content } });
      fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
      expect(onSend, content).toHaveBeenCalledTimes(1);
      expect(onSend.mock.calls[0][0], content).toBe(content);
      expect(screen.queryByRole("group", { name: "Waiting to send" }), content).not.toBeInTheDocument();
    }
  });

  it("handles queued guidance Enter interjection, voice recording guard, stop pause, modifiers, IME, and consecutive merges", async () => {
    const onRepeatSend = vi.fn();
    render(<ThreadComposer onSend={onRepeatSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const repeatInput = screen.getByLabelText("Message input");
    fireEvent.change(repeatInput, { target: { value: "send this guidance now" } });
    fireEvent.keyDown(repeatInput, { key: "Enter" });
    expect(onRepeatSend).not.toHaveBeenCalled();
    expect(repeatInput).toHaveValue("");
    expect(screen.getByText("send this guidance now")).toBeInTheDocument();
    fireEvent.keyDown(repeatInput, { key: "Enter", repeat: true });
    expect(onRepeatSend).not.toHaveBeenCalled();
    fireEvent.keyDown(repeatInput, { key: "Enter" });
    expect(onRepeatSend).toHaveBeenCalledWith("send this guidance now", undefined, { continueActiveTurn: true });
    expect(onRepeatSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("send this guidance now")).not.toBeInTheDocument();

    resetComposerTest();
    mockVoiceRecorder();
    const onVoiceSend = vi.fn();
    let finishTranscription!: (text: string) => void;
    const onTranscribeAudio = vi.fn(() => new Promise<string>((resolve) => { finishTranscription = resolve; }));
    render(<ThreadComposer onSend={onVoiceSend} onStop={vi.fn()} onTranscribeAudio={onTranscribeAudio} isStreaming placeholder="Type your message..." />);
    const voiceInput = screen.getByLabelText("Message input");
    fireEvent.change(voiceInput, { target: { value: "keep this queued" } });
    fireEvent.keyDown(voiceInput, { key: "Enter" });
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    expect(voiceInput).toHaveFocus();
    fireEvent.keyDown(voiceInput, { key: "Enter" });
    expect(onVoiceSend).not.toHaveBeenCalled();
    expect(screen.getByText("keep this queued")).toBeInTheDocument();
    await waitForVoiceCapture();
    fireEvent.keyUp(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    await waitFor(() => expect(onTranscribeAudio).toHaveBeenCalled());
    fireEvent.keyDown(voiceInput, { key: "Enter" });
    expect(onVoiceSend).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("keep this queued");
    await act(async () => { finishTranscription("voice guidance"); });
    expect(voiceInput).toHaveValue("voice guidance");

    resetComposerTest();
    const onPausedSend = vi.fn();
    const onPausedStop = vi.fn();
    const pausedView = render(<ThreadComposer onSend={onPausedSend} onStop={onPausedStop} isStreaming placeholder="Type your message..." />);
    const pausedInput = screen.getByLabelText("Message input");
    fireEvent.change(pausedInput, { target: { value: "keep this queued" } });
    fireEvent.keyDown(pausedInput, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
    expect(onPausedStop).toHaveBeenCalledTimes(1);
    expect(onPausedSend).not.toHaveBeenCalled();
    expect(screen.getByText("keep this queued")).toBeInTheDocument();
    pausedView.rerender(<ThreadComposer onSend={onPausedSend} onStop={onPausedStop} isStreaming={false} placeholder="Type your message..." />);
    pausedView.rerender(<ThreadComposer onSend={onPausedSend} onStop={onPausedStop} isStreaming placeholder="Type your message..." />);
    expect(onPausedSend).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
    expect(onPausedSend).toHaveBeenCalledTimes(1);
    expect(onPausedSend).toHaveBeenCalledWith("keep this queued", undefined, { continueActiveTurn: true });

    for (const interaction of ["refocusing", "clearing edits"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: "leave this queued" } });
      fireEvent.keyDown(input, { key: "Enter" });
      if (interaction === "refocusing") { fireEvent.blur(input); fireEvent.focus(input); }
      else { fireEvent.change(input, { target: { value: "x" } }); fireEvent.change(input, { target: { value: "" } }); }
      expect(onSend, interaction).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend, interaction).toHaveBeenCalledTimes(1);
      expect(onSend, interaction).toHaveBeenCalledWith("leave this queued", undefined, { continueActiveTurn: true });
      expect(screen.queryByRole("group", { name: "Waiting to send" }), interaction).not.toBeInTheDocument();
    }

    for (const modifier of ["shiftKey", "altKey", "ctrlKey", "metaKey"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      render(<ThreadComposer onSend={onSend} isStreaming />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: "waiting guidance" } });
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.keyDown(input, { key: "Enter", [modifier]: true });
      expect(onSend, modifier).not.toHaveBeenCalled();
      expect(screen.getByRole("group", { name: "Waiting to send" }), modifier).toHaveTextContent("waiting guidance");
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend, modifier).toHaveBeenCalledTimes(1);
      expect(onSend, modifier).toHaveBeenCalledWith("waiting guidance", undefined, { continueActiveTurn: true });
    }

    resetComposerTest();
    const onImeSend = vi.fn();
    render(<ThreadComposer onSend={onImeSend} isStreaming />);
    const imeInput = screen.getByLabelText("Message input");
    fireEvent.change(imeInput, { target: { value: "waiting guidance" } });
    fireEvent.keyDown(imeInput, { key: "Enter" });
    fireEvent.compositionStart(imeInput);
    fireEvent.keyDown(imeInput, { key: "Enter", isComposing: true });
    expect(onImeSend).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Waiting to send" })).toHaveTextContent("waiting guidance");
    fireEvent.compositionEnd(imeInput, { data: "" });
    fireEvent.keyDown(imeInput, { key: "Enter" });
    expect(onImeSend).toHaveBeenCalledTimes(1);
    expect(onImeSend).toHaveBeenCalledWith("waiting guidance", undefined, { continueActiveTurn: true });

    resetComposerTest();
    const onDoubleSend = vi.fn();
    render(<ThreadComposer onSend={onDoubleSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const doubleInput = screen.getByLabelText("Message input");
    fireEvent.change(doubleInput, { target: { value: "older guidance" } });
    fireEvent.keyDown(doubleInput, { key: "Enter" });
    fireEvent.change(doubleInput, { target: { value: "guide this one now" } });
    fireEvent.keyDown(doubleInput, { key: "Enter" });
    fireEvent.keyDown(doubleInput, { key: "Enter" });
    expect(onDoubleSend).toHaveBeenCalledWith("older guidance\nguide this one now", undefined, { continueActiveTurn: true });
    expect(onDoubleSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();

    resetComposerTest();
    const onFlushSend = vi.fn();
    const flushView = render(<ThreadComposer onSend={onFlushSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const flushInput = screen.getByLabelText("Message input");
    fireEvent.change(flushInput, { target: { value: "first follow-up" } });
    fireEvent.keyDown(flushInput, { key: "Enter" });
    fireEvent.change(flushInput, { target: { value: "second follow-up" } });
    fireEvent.keyDown(flushInput, { key: "Enter" });
    const queue = screen.getByRole("group", { name: "Waiting to send" });
    expect(queue).toHaveClass("composer-status-strip", "mx-3");
    expect(queue.parentElement?.className).toContain("group/composer");
    expect(within(queue).getByText("first follow-up second follow-up")).toHaveTextContent("first follow-up second follow-up");
    expect(within(queue).getAllByRole("button", { name: "Edit message" })).toHaveLength(1);
    expect(within(queue).getAllByRole("button", { name: "Send now" })).toHaveLength(1);
    flushView.rerender(<ThreadComposer onSend={onFlushSend} onStop={vi.fn()} isStreaming={false} placeholder="Type your message..." />);
    await waitFor(() => expect(onFlushSend).toHaveBeenCalledWith("first follow-up\nsecond follow-up"));
    expect(onFlushSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    flushView.rerender(<ThreadComposer onSend={onFlushSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    flushView.rerender(<ThreadComposer onSend={onFlushSend} onStop={vi.fn()} isStreaming={false} placeholder="Type your message..." />);
    expect(onFlushSend).toHaveBeenCalledTimes(1);
  });

  it("edits queued guidance with focus/caret restoration, preserves newer drafts, queues images, and deletes across remounts", async () => {
    const onEditSend = vi.fn();
    const editView = render(<ThreadComposer onSend={onEditSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const editInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(editInput, { target: { value: "rough follow-up" } });
    fireEvent.keyDown(editInput, { key: "Enter" });
    const setSelection = editInput.setSelectionRange.bind(editInput);
    const focusedSelections: boolean[] = [];
    vi.spyOn(editInput, "setSelectionRange").mockImplementation((start, end, direction) => {
      focusedSelections.push(document.activeElement === editInput);
      setSelection(start, end, direction);
    });
    await userEvent.click(screen.getByRole("button", { name: "Edit message" }));
    await waitFor(() => expect(editInput).toHaveFocus());
    expect(focusedSelections).toEqual([true]);
    expect(editInput.selectionStart).toBe("rough follow-up".length);
    expect(editInput).toHaveValue("rough follow-up");
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    fireEvent.change(editInput, { target: { value: "polished follow-up" } });
    fireEvent.keyDown(editInput, { key: "Enter" });
    editView.rerender(<ThreadComposer onSend={onEditSend} onStop={vi.fn()} isStreaming={false} placeholder="Type your message..." />);
    await waitFor(() => expect(onEditSend).toHaveBeenCalledWith("polished follow-up"));

    resetComposerTest();
    const onCompleteSend = vi.fn();
    const completeView = render(<ThreadComposer onSend={onCompleteSend} isStreaming />);
    const completeInput = screen.getByLabelText("Message input");
    for (const text of ["first follow-up", "second follow-up"]) {
      fireEvent.change(completeInput, { target: { value: text } });
      fireEvent.keyDown(completeInput, { key: "Enter" });
    }
    fireEvent.change(completeInput, { target: { value: "third follow-up" } });
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    expect(completeInput).toHaveValue("first follow-up\nsecond follow-up\nthird follow-up");
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    fireEvent.change(completeInput, { target: { value: "edited complete message" } });
    fireEvent.keyDown(completeInput, { key: "Enter" });
    completeView.rerender(<ThreadComposer onSend={onCompleteSend} />);
    expect(onCompleteSend).toHaveBeenCalledTimes(1);
    expect(onCompleteSend).toHaveBeenCalledWith("edited complete message");

    resetComposerTest();
    mockBlobUrls();
    const onImgSend = vi.fn();
    const imgView = render(<ThreadComposer onSend={onImgSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." />);
    const imgInput = screen.getByLabelText("Message input");
    const fileInput = imgView.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(fileInput, { target: { files: [new File(["image"], "draft.png", { type: "image/png" })] } });
    await screen.findByRole("img", { name: "draft.png" });
    fireEvent.change(imgInput, { target: { value: "look at this" } });
    fireEvent.keyDown(imgInput, { key: "Enter" });
    expect(onImgSend).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Waiting to send" })).toBeInTheDocument();
    expect(screen.getByText("look at this")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    expect(imgInput).toHaveValue("look at this");
    expect(screen.getByRole("img", { name: "draft.png" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    fireEvent.keyDown(imgInput, { key: "Enter" });
    imgView.rerender(<ThreadComposer onSend={onImgSend} onStop={vi.fn()} isStreaming={false} placeholder="Type your message..." />);
    await waitFor(() => expect(onImgSend).toHaveBeenCalledWith("look at this", [expect.objectContaining({
      media: expect.objectContaining({ data_url: "data:image/png;base64,aW1hZ2U=", name: "draft.png" }),
    })]));

    resetComposerTest();
    const onDeleteSend = vi.fn();
    const first = render(<ThreadComposer onSend={onDeleteSend} isStreaming pendingQueueKey="chat-a" />);
    const delInput = screen.getByLabelText("Message input");
    for (const text of ["1", "2"]) {
      fireEvent.change(delInput, { target: { value: text } });
      fireEvent.keyDown(delInput, { key: "Enter" });
    }
    fireEvent.click(screen.getByRole("button", { name: "Delete message" }));
    first.unmount();
    render(<ThreadComposer onSend={onDeleteSend} pendingQueueKey="chat-a" />);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    expect(onDeleteSend).not.toHaveBeenCalled();
  });

  it("isolates and persists queued guidance per session across switches, turn confirmation, stops, rejections, legacy drafts, and temp chats", async () => {
    const sendA = vi.fn();
    const sendB = vi.fn();
    const switchView = render(<ThreadComposer onSend={sendA} isStreaming pendingQueueKey="chat-a" />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "follow-up for A" } });
    fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
    expect(screen.getByText("follow-up for A")).toBeInTheDocument();
    expect(sendA).not.toHaveBeenCalled();
    switchView.rerender(<ThreadComposer onSend={sendB} isStreaming={false} pendingQueueKey="chat-b" />);
    expect(sendB).not.toHaveBeenCalled();
    expect(screen.queryByText("follow-up for A")).not.toBeInTheDocument();
    switchView.rerender(<ThreadComposer onSend={sendA} isStreaming pendingQueueKey="chat-a" />);
    expect(screen.getByText("follow-up for A")).toBeInTheDocument();
    expect(sendA).not.toHaveBeenCalled();
    switchView.rerender(<ThreadComposer onSend={sendA} isStreaming={false} pendingQueueKey="chat-a" />);
    expect(sendA).toHaveBeenCalledTimes(1);
    expect(sendA).toHaveBeenCalledWith("follow-up for A");
    expect(sendB).not.toHaveBeenCalled();

    resetComposerTest();
    const onPersistSend = vi.fn();
    const persistView = render(<ThreadComposer onSend={onPersistSend} onStop={vi.fn()} isStreaming pendingQueueKey="chat-a" placeholder="Type your message..." />);
    const persistInput = screen.getByLabelText("Message input");
    fireEvent.change(persistInput, { target: { value: "remember this follow-up" } });
    fireEvent.keyDown(persistInput, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    fireEvent.change(persistInput, { target: { value: "remember this edited follow-up" } });
    fireEvent.keyDown(persistInput, { key: "Enter" });
    expect(screen.getByText("remember this edited follow-up")).toBeInTheDocument();
    persistView.rerender(<ThreadComposer onSend={onPersistSend} onStop={vi.fn()} isStreaming pendingQueueKey="chat-b" placeholder="Type your message..." />);
    await waitFor(() => expect(screen.queryByText("remember this edited follow-up")).not.toBeInTheDocument());
    persistView.rerender(<ThreadComposer onSend={onPersistSend} onStop={vi.fn()} isStreaming pendingQueueKey="chat-a" placeholder="Type your message..." />);
    expect(await screen.findByText("remember this edited follow-up")).toBeInTheDocument();
    persistView.unmount();
    const remount = render(<ThreadComposer onSend={onPersistSend} onStop={vi.fn()} isStreaming pendingQueueKey="chat-a" placeholder="Type your message..." />);
    expect(await screen.findByText("remember this edited follow-up")).toBeInTheDocument();
    expect(onPersistSend).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
    expect(onPersistSend).toHaveBeenCalledTimes(1);
    expect(onPersistSend).toHaveBeenCalledWith("remember this edited follow-up", undefined, { continueActiveTurn: true });
    remount.unmount();
    render(<ThreadComposer onSend={onPersistSend} onStop={vi.fn()} isStreaming pendingQueueKey="chat-a" placeholder="Type your message..." />);
    await waitFor(() => expect(screen.queryByText("remember this edited follow-up")).not.toBeInTheDocument());

    resetComposerTest();
    let acceptDelivery!: (accepted: boolean) => void;
    const delivery = new Promise<boolean>((resolve) => { acceptDelivery = resolve; });
    const onTurnSend = vi.fn().mockReturnValueOnce(delivery);
    const turnFirst = render(<ThreadComposer onSend={onTurnSend} isStreaming activeTurnId="turn-a" pendingQueueKey="chat-a" />);
    const turnInput = screen.getByLabelText("Message input");
    for (const text of ["first follow-up", "second follow-up"]) {
      fireEvent.change(turnInput, { target: { value: text } });
      fireEvent.keyDown(turnInput, { key: "Enter" });
    }
    turnFirst.unmount();
    const otherSend = vi.fn();
    const other = render(<ThreadComposer onSend={otherSend} pendingQueueKey="chat-b" completedTurnIds={["turn-a"]} />);
    expect(otherSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    other.unmount();
    const returned = render(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={[]} />);
    expect(screen.getByText("first follow-up second follow-up")).toBeInTheDocument();
    expect(onTurnSend).not.toHaveBeenCalled();
    returned.rerender(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={["turn-other"]} />);
    expect(onTurnSend).not.toHaveBeenCalled();
    returned.rerender(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    await waitFor(() => expect(onTurnSend).toHaveBeenCalledWith("first follow-up\nsecond follow-up"));
    for (let update = 0; update < 3; update += 1) {
      returned.rerender(<ThreadComposer onSend={(...args) => onTurnSend(...args)} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    }
    expect(onTurnSend).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Send now" })).toBeDisabled();
    await act(async () => { acceptDelivery(true); await delivery; });
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    returned.rerender(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" isStreaming activeTurnId="turn-next" completedTurnIds={["turn-a"]} />);
    returned.rerender(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    expect(onTurnSend).toHaveBeenCalledTimes(1);
    returned.unmount();
    render(<ThreadComposer onSend={onTurnSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a", "turn-next"]} />);
    expect(onTurnSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();

    for (const entrypoint of ["button", "palette"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const onStop = vi.fn();
      const view = render(<ThreadComposer onSend={onSend} onStop={onStop} isStreaming activeTurnId="turn-a" pendingQueueKey="chat-a" slashCommands={COMMANDS} />);
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: "keep for later" } });
      fireEvent.keyDown(input, { key: "Enter" });
      if (entrypoint === "button") fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
      else {
        fireEvent.change(input, { target: { value: "/sto" } });
        fireEvent.click(screen.getByRole("option", { name: /\/stop/i }));
      }
      expect(onStop, entrypoint).toHaveBeenCalledTimes(1);
      view.rerender(<ThreadComposer onSend={onSend} onStop={onStop} isStreaming stopPending activeTurnId="turn-a" pendingQueueKey="chat-a" />);
      expect(screen.getByRole("button", { name: "Stop response" }), entrypoint).toBeDisabled();
      expect(screen.getByRole("button", { name: "Send now" }), entrypoint).toBeDisabled();
      view.unmount();
      const ret = render(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
      expect(screen.getByText("keep for later"), entrypoint).toBeInTheDocument();
      expect(onSend, entrypoint).not.toHaveBeenCalled();
      ret.rerender(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" isStreaming activeTurnId="turn-other-pane" completedTurnIds={["turn-a"]} />);
      ret.rerender(<ThreadComposer onSend={onSend} pendingQueueKey="chat-a" completedTurnIds={["turn-a", "turn-other-pane"]} />);
      expect(onSend, entrypoint).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Send now" }));
      expect(onSend, entrypoint).toHaveBeenCalledTimes(1);
      expect(onSend, entrypoint).toHaveBeenCalledWith("keep for later");
    }

    resetComposerTest();
    mockBlobUrls();
    let rejectDelivery!: (error: Error) => void;
    const rejectPromise = new Promise<boolean>((_resolve, reject) => { rejectDelivery = reject; });
    const onRejectRetry = vi.fn().mockReturnValue(rejectPromise);
    const rejectFirst = render(<ThreadComposer onSend={onRejectRetry} isStreaming activeTurnId="turn-a" pendingQueueKey="chat-a" />);
    fireEvent.change(rejectFirst.container.querySelector<HTMLInputElement>('input[type="file"]')!, {
      target: { files: [new File(["image"], "queued.png", { type: "image/png" })] },
    });
    await screen.findByRole("img", { name: "queued.png" });
    for (const text of ["queued attachment", "more guidance"]) {
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: text } });
      fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "Enter" });
    }
    rejectFirst.unmount();
    const rejectReturned = render(<ThreadComposer onSend={onRejectRetry} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    await waitFor(() => expect(onRejectRetry).toHaveBeenCalledTimes(1));
    await act(async () => { rejectDelivery(new Error("Attachment upload interrupted")); });
    expect(screen.getByText("queued attachment more guidance")).toBeInTheDocument();
    expect(onRejectRetry).toHaveBeenCalledTimes(1);
    rejectReturned.unmount();
    render(<ThreadComposer onSend={onRejectRetry} pendingQueueKey="chat-a" completedTurnIds={["turn-a"]} />);
    expect(screen.getByText("queued attachment more guidance")).toBeInTheDocument();
    expect(onRejectRetry).toHaveBeenCalledTimes(1);
    onRejectRetry.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onRejectRetry).toHaveBeenCalledTimes(2);
    expect(onRejectRetry.mock.calls[1][0]).toBe("queued attachment\nmore guidance");
    expect(onRejectRetry.mock.calls[1][1]).toEqual([expect.objectContaining({ media: expect.objectContaining({ name: "queued.png" }) })]);

    resetComposerTest();
    window.localStorage.setItem("nanobot.webui.composerQueuedGuidance.v1:chat-a", JSON.stringify([{ id: "legacy-draft", text: "legacy follow-up" }]));
    const onLegacySend = vi.fn();
    render(<ThreadComposer onSend={onLegacySend} pendingQueueKey="chat-a" completedTurnIds={["old-turn"]} />);
    expect(screen.getByText("legacy follow-up")).toBeInTheDocument();
    expect(onLegacySend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onLegacySend).toHaveBeenCalledWith("legacy follow-up");

    resetComposerTest();
    const setItem = vi.spyOn(window.localStorage, "setItem");
    const tempView = render(<ThreadComposer onSend={vi.fn()} onStop={vi.fn()} isStreaming pendingQueueKey={null} placeholder="Type your message..." />);
    const tempInput = screen.getByLabelText("Message input");
    fireEvent.change(tempInput, { target: { value: "do not persist this" } });
    fireEvent.keyDown(tempInput, { key: "Enter" });
    expect(await screen.findByText("do not persist this")).toBeInTheDocument();
    expect(setItem).not.toHaveBeenCalled();
    tempView.unmount();
    render(<ThreadComposer onSend={vi.fn()} onStop={vi.fn()} isStreaming pendingQueueKey={null} placeholder="Type your message..." />);
    await waitFor(() => expect(screen.queryByText("do not persist this")).not.toBeInTheDocument());
    expect(setItem).not.toHaveBeenCalled();
  });
});


describe("session composer drafts", () => {
  it("persists resolved draft handles, independent session drafts, IME text, and attachments/quotes across switches", async () => {
    const handleStore = new ComposerDraftStore();
    const onHandleSend = vi.fn();
    const target = session("pricing", "Pricing", "", "bime");
    const handleComposer = (sessions: ChatSummary[], store = handleStore) => (
      <ThreadComposer draftKey="typed-handle" draftStore={store} persistDraft onSend={onHandleSend} sessions={sessions} />
    );
    const handleView = render(handleComposer([]));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "参考 @bime" } });
    expect(screen.queryByTestId("composer-session-mention-bime")).not.toBeInTheDocument();
    handleView.rerender(handleComposer([target]));
    expect(screen.getByTestId("composer-session-mention-bime")).toBeInTheDocument();
    handleView.unmount();
    render(handleComposer([], new ComposerDraftStore()));
    expect(screen.getByLabelText("Message input")).toHaveValue("参考 @bime");
    expect(screen.getByTestId("composer-session-mention-bime")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onHandleSend).toHaveBeenCalledWith("参考 @bime", undefined, {
      sessionMentions: [{ id: target.handle?.id, name: "bime", session_key: target.key, title: "Pricing" }],
    });

    resetComposerTest();
    const switchStore = new ComposerDraftStore();
    const switchComposer = (key: string) => <ThreadComposer key={key} draftKey={key} draftStore={switchStore} onSend={vi.fn()} />;
    const switchView = render(switchComposer("chat-a"));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "  draft A\nnext line" } });
    switchView.rerender(switchComposer("chat-b"));
    expect(screen.getByLabelText("Message input")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "draft B" } });
    switchView.rerender(switchComposer("chat-a"));
    expect(screen.getByLabelText("Message input")).toHaveValue("  draft A\nnext line");
    fireEvent.keyDown(screen.getByLabelText("Message input"), { key: "z", ctrlKey: true });
    expect(screen.getByLabelText("Message input")).toHaveValue("  draft A\nnext line");
    switchView.unmount();
    render(switchComposer("chat-b"));
    expect(screen.getByLabelText("Message input")).toHaveValue("draft B");

    resetComposerTest();
    const imeStore = new ComposerDraftStore();
    const imeComposer = (key: string) => <ThreadComposer key={key} draftKey={key} draftStore={imeStore} onSend={vi.fn()} cliApps={CLI_APPS} />;
    const imeView = render(imeComposer("chat-a"));
    const imeInput = screen.getByLabelText("Message input");
    fireEvent.change(imeInput, { target: { value: "@gimp " } });
    fireEvent.compositionStart(imeInput);
    fireEvent.change(imeInput, { target: { value: "@\u00a0GIMP 草稿" } });
    imeView.rerender(imeComposer("chat-b"));
    expect(screen.getByLabelText("Message input")).toHaveValue("");
    imeView.rerender(imeComposer("chat-a"));
    expect(screen.getByLabelText("Message input")).toHaveValue("@\u00a0GIMP 草稿");

    resetComposerTest();
    mockBlobUrls();
    const quoteStore = new ComposerDraftStore();
    const onQuoteSend = vi.fn();
    const quoteComposer = (key: string, quote = quoteStore.get(key)?.quotedContext) => (
      <ThreadComposer key={key} draftKey={key} draftStore={quoteStore} quotedContext={quote} onSend={onQuoteSend} />
    );
    const quoteView = render(quoteComposer("chat-a", "quoted answer"));
    fireEvent.change(quoteView.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "draft.png", { type: "image/png" })] },
    });
    quoteView.rerender(quoteComposer("chat-b"));
    expect(screen.queryByRole("img", { name: "draft.png" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Quoted context")).not.toBeInTheDocument();
    quoteView.rerender(quoteComposer("chat-a"));
    expect(await screen.findByRole("img", { name: "draft.png" })).toBeInTheDocument();
    expect(screen.getByLabelText("Quoted context")).toHaveTextContent("quoted answer");
    await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onQuoteSend).toHaveBeenCalledWith("", [expect.objectContaining({
      media: expect.objectContaining({ name: "draft.png" }),
    })], { quotedContext: "quoted answer" });
  });

  it("keeps a second tab's saved draft when the first tab sends", async () => {
    const key = "websocket:shared";
    const composer = () => <ThreadComposer draftKey={key} draftStore={new ComposerDraftStore()} persistDraft onSend={() => true} />;
    const first = render(composer());
    const second = render(composer());
    fireEvent.change(within(first.container).getByRole("textbox"), { target: { value: "send this" } });
    fireEvent.change(within(second.container).getByRole("textbox"), { target: { value: "still editing" } });
    fireEvent.click(within(first.container).getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(within(first.container).getByRole("textbox")).toHaveValue(""));
    second.unmount();
    const refreshed = render(composer());
    expect(within(refreshed.container).getByRole("textbox")).toHaveValue("still editing");
  });

  it("clears only accepted unchanged drafts and preserves newer drafts edited during an async send", async () => {
    for (const accepted of [true, false]) {
      resetComposerTest();
      const draftStore = new ComposerDraftStore();
      const composer = (key: string) => <ThreadComposer key={key} draftKey={key} draftStore={draftStore} onSend={() => accepted} />;
      const view = render(composer("chat-a"));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "send me" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      view.rerender(composer("chat-b"));
      view.rerender(composer("chat-a"));
      expect(screen.getByLabelText("Message input"), `accepted=${accepted}`).toHaveValue(accepted ? "" : "send me");
    }

    for (const attachment of [false, true]) {
      resetComposerTest();
      mockBlobUrls();
      const draftStore = new ComposerDraftStore();
      let resolveSend!: (accepted: boolean) => void;
      const onSend = vi.fn(() => new Promise<boolean>((resolve) => { resolveSend = resolve; }));
      const composer = (key: string) => <ThreadComposer key={key} draftKey={key} draftStore={draftStore} persistDraft onSend={onSend} />;
      const view = render(composer("unchanged-draft"));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "send once" } });
      if (attachment) {
        fireEvent.change(view.container.querySelector('input[type="file"]')!, {
          target: { files: [new File(["image"], "draft.png", { type: "image/png" })] },
        });
        await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      view.rerender(composer("other-draft"));
      view.rerender(composer("unchanged-draft"));
      expect(screen.getByRole("textbox"), `attachment=${attachment}`).toHaveValue("send once");
      if (attachment) await screen.findByRole("img", { name: "draft.png" });
      fireEvent.click(screen.getByRole("textbox"));
      await act(async () => resolveSend(true));
      view.unmount();
      expect(new ComposerDraftStore().get("unchanged-draft", true), `attachment=${attachment}`).toBeUndefined();
    }

    resetComposerTest();
    const newerStore = new ComposerDraftStore();
    let resolveNewer!: (accepted: boolean) => void;
    const onNewerSend = vi.fn(() => new Promise<boolean>((resolve) => { resolveNewer = resolve; }));
    const newerComposer = (key: string) => <ThreadComposer key={key} draftKey={key} draftStore={newerStore} onSend={onNewerSend} />;
    const newerView = render(newerComposer("chat-a"));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "first" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    newerView.rerender(newerComposer("chat-b"));
    newerView.rerender(newerComposer("chat-a"));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "newer draft" } });
    await act(async () => resolveNewer(true));
    newerView.rerender(newerComposer("chat-b"));
    newerView.rerender(newerComposer("chat-a"));
    expect(screen.getByLabelText("Message input")).toHaveValue("newer draft");
  });

  it("coalesces rapid keystroke persistence off layout commit, never resurrects sent drafts, and flushes on pagehide", () => {
    vi.useFakeTimers();
    const key = "websocket:debounced-composer";
    const storageKey = `nanobot.composer-draft.v1.${key}`;
    const draftStore = new ComposerDraftStore();
    const onSend = vi.fn(() => true);
    const setItem = vi.spyOn(window.localStorage, "setItem");

    render(<ThreadComposer draftKey={key} draftStore={draftStore} persistDraft onSend={onSend} />);
    const input = screen.getByLabelText("Message input");

    let typed = "";
    for (const ch of "hello test") {
      typed += ch;
      fireEvent.change(input, { target: { value: typed } });
      expect(draftStore.get(key)?.text).toBe(typed);
    }
    expect(setItem).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS); });
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(new ComposerDraftStore().get(key, true)?.text).toBe("hello test");

    // Edit and immediately send before debounce expires: removes saved draft and never resurrects.
    setItem.mockClear();
    fireEvent.change(input, { target: { value: "hello test updated" } });
    expect(draftStore.get(key)?.text).toBe("hello test updated");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("hello test updated", undefined, undefined);
    expect(draftStore.get(key)).toBeUndefined();
    expect(window.localStorage.getItem(storageKey)).toBeNull();
    act(() => { vi.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS * 2); });
    expect(setItem).not.toHaveBeenCalled();
    expect(new ComposerDraftStore().get(key, true)).toBeUndefined();

    // Pending draft flushes synchronously on pagehide before reload/tab close.
    fireEvent.change(input, { target: { value: "reload safe" } });
    expect(setItem).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(new ComposerDraftStore().get(key, true)?.text).toBe("reload safe");
  });

  it("handles /trigger classification, model-setup toast prompts, and offline blocking/degradation", () => {
    const onTriggerSend = vi.fn();
    const triggerCommands = [
      ...COMMANDS,
      {
        command: "/trigger", title: "Create local trigger", description: "Create a local CLI trigger.",
        icon: "zap", argHint: "<name>", lifecycle: "side_channel" as const, acceptsArgs: true,
      },
    ];
    const triggerView = render(<ThreadComposer onSend={onTriggerSend} slashCommands={triggerCommands} />);
    const triggerInput = screen.getByLabelText("Message input");
    fireEvent.change(triggerInput, { target: { value: "/trigger Release monitor" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onTriggerSend).toHaveBeenLastCalledWith("/trigger Release monitor", undefined, { sideChannel: true, createLocalTrigger: true });
    fireEvent.change(triggerInput, { target: { value: "/trigger" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onTriggerSend).toHaveBeenLastCalledWith("/trigger", undefined, { sideChannel: true });
    fireEvent.change(triggerInput, { target: { value: "/inspect now" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onTriggerSend).toHaveBeenLastCalledWith("/inspect now", undefined, { sideChannel: true });
    triggerView.rerender(<ThreadComposer onSend={onTriggerSend} slashCommands={triggerCommands} quotedContext="Earlier reply" />);
    fireEvent.change(triggerInput, { target: { value: "/trigger Release monitor" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onTriggerSend).toHaveBeenLastCalledWith("/trigger Release monitor", undefined, {
      quotedContext: "Earlier reply", sideChannel: true, createLocalTrigger: true,
    });

    resetComposerTest();
    const onSetupSend = vi.fn();
    const onModelBadgeClick = vi.fn();
    const setupView = render(
      <ThreadComposer onSend={onSetupSend} modelNeedsSetup modelLabel="Set up model" onModelBadgeClick={onModelBadgeClick} />,
      { wrapper: ToastProvider },
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const setupInput = screen.getByLabelText("Message input");
    fireEvent.change(setupInput, { target: { value: "Hello nanobot" } });
    fireEvent.keyDown(setupInput, { key: "Enter" });
    expect(onSetupSend).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("Set up a model before sending.");
    expect(screen.getByRole("button", { name: "Set up model" })).toHaveAttribute("data-setup-feedback", "true");
    fireEvent.click(screen.getByRole("button", { name: "Open model settings" }));
    expect(onModelBadgeClick).toHaveBeenCalledOnce();
    setupView.rerender(<ThreadComposer onSend={onSetupSend} modelNeedsSetup={false} modelLabel="gpt-4o" />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    resetComposerTest();
    const onDisabledSend = vi.fn();
    render(<ThreadComposer onSend={onDisabledSend} modelNeedsSetup modelLabel="Set up model" onModelBadgeClick={vi.fn()} />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByTestId("composer-send-disabled-trigger"));
    expect(onDisabledSend).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("Set up a model before sending.");

    resetComposerTest();
    const onOfflineSend = vi.fn();
    const offlineView = render(<ThreadComposer onSend={onOfflineSend} connectionOffline blockSendWhileOffline />, { wrapper: ToastProvider });
    const offlineInput = screen.getByLabelText("Message input");
    fireEvent.change(offlineInput, { target: { value: "Are you there?" } });
    fireEvent.keyDown(offlineInput, { key: "Enter" });
    expect(onOfflineSend).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Gateway disconnected. Waiting to reconnect…");
    offlineView.rerender(<ThreadComposer onSend={onOfflineSend} connectionOffline blockSendWhileOffline={false} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toHaveAttribute("data-offline-degraded", "true");
  });

  it("cancels active or transcribing voice input via button/Escape, disables Mic offline, and cleans up pending getUserMedia on unmount", async () => {
    const { stopTrack } = mockVoiceRecorder();
    const onTranscribe = vi.fn(async () => "should not arrive");
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={onTranscribe} />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Recording 0:00")).not.toBeInTheDocument();
    expect(stopTrack).toHaveBeenCalled();
    expect(onTranscribe).not.toHaveBeenCalled();

    resetComposerTest();
    mockVoiceRecorder();
    let finishTranscribe!: (text: string) => void;
    const onSlowTranscribe = vi.fn(() => new Promise<string>((resolve) => { finishTranscribe = resolve; }));
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={onSlowTranscribe} />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByLabelText("Recording 0:00")).toBeInTheDocument();
    await waitForVoiceCapture();
    fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));
    expect(await screen.findByRole("button", { name: "Transcribing" })).toBeDisabled();
    await waitFor(() => expect(onSlowTranscribe).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Voice input" })).toBeEnabled());
    await act(async () => { finishTranscribe("late transcript"); });
    expect(screen.getByLabelText("Message input")).toHaveValue("");

    resetComposerTest();
    const { getUserMedia } = mockVoiceRecorder();
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "offline")} connectionOffline />, { wrapper: ToastProvider });
    expect(screen.getByRole("button", { name: "Voice input" })).toBeDisabled();
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    expect(getUserMedia).not.toHaveBeenCalled();

    resetComposerTest();
    mockVoiceRecorder();
    const pendingStop = vi.fn();
    let resolveMedia!: (stream: MediaStream) => void;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(() => new Promise<MediaStream>((resolve) => { resolveMedia = resolve; })),
      },
    });
    const pendingView = render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "late")} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    pendingView.unmount();
    await act(async () => {
      resolveMedia({ getTracks: () => [{ stop: pendingStop }] } as unknown as MediaStream);
    });
    expect(pendingStop).toHaveBeenCalledTimes(1);
  });

  it("gates Ctrl+Shift+D behind open dialogs, hidden split panes, and active-pane vs subagent composer ownership", async () => {
    const { getUserMedia } = mockVoiceRecorder();
    const onMainTranscribe = vi.fn(async () => "main");
    const onHiddenTranscribe = vi.fn(async () => "hidden");
    const onSubagentTranscribe = vi.fn(async () => "subagent");
    render(
      <div>
        <div role="dialog" aria-label="Open modal">Modal content</div>
        <div data-active-composer="true">
          <ThreadComposer onSend={vi.fn()} onTranscribeAudio={onMainTranscribe} inputAriaLabel="Main input" />
        </div>
        <div hidden aria-hidden="true">
          <ThreadComposer onSend={vi.fn()} onTranscribeAudio={onHiddenTranscribe} inputAriaLabel="Hidden input" />
        </div>
        <ThreadComposer onSend={vi.fn()} onTranscribeAudio={onSubagentTranscribe} inputAriaLabel="Subagent input" autoFocus={false} />
      </div>,
    );
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    expect(getUserMedia).not.toHaveBeenCalled();

    // Removing the open dialog lets only the active-pane composer start recording when neither input is focused.
    screen.getByRole("dialog", { name: "Open modal" }).remove();
    (document.activeElement as HTMLElement | null)?.blur?.();
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    expect(await screen.findAllByLabelText("Recording 0:00")).toHaveLength(1);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByLabelText("Recording 0:00")).not.toBeInTheDocument());

    // Focusing the subagent composer redirects Ctrl+Shift+D to that composer only.
    const subagentInput = screen.getByLabelText("Subagent input");
    subagentInput.focus();
    fireEvent.keyDown(window, { code: "KeyD", ctrlKey: true, key: "D", shiftKey: true });
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    expect(await screen.findAllByLabelText("Recording 0:00")).toHaveLength(1);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByLabelText("Recording 0:00")).not.toBeInTheDocument());
  });

  it("aligns highlight overlay scrollbar/casing, handles IME voice & keyCode 229, palette a11y/Shift+Tab, /stop with attachments, quote preservation, and locked workspace error toasts", async () => {
    const onSend = vi.fn();
    const onStop = vi.fn();
    const onQuotedContextChange = vi.fn();
    const { container } = render(
      <ThreadComposer
        onSend={onSend}
        onStop={onStop}
        isStreaming
        slashCommands={COMMANDS}
        cliApps={CLI_APPS}
        quotedContext="Keep this quote"
        onQuotedContextChange={onQuotedContextChange}
        onTranscribeAudio={vi.fn(async () => "voice")}
      />,
      { wrapper: ToastProvider },
    );
    const input = screen.getByRole("textbox", { name: "Message input" });

    // NAN-830: leading spaces and uppercase slash command mirror textarea verbatim with matching scroll geometry.
    fireEvent.change(input, { target: { value: "  /INSPECT now", selectionStart: 14 } });
    const overlay = container.querySelector<HTMLElement>(".composer-inline-overlay");
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).toBe("  /INSPECT now");
    expect(overlay).toHaveClass("composer-inline-overlay", "overflow-x-hidden", "overflow-y-auto");
    expect(screen.getByTestId("composer-slash-command")).toHaveTextContent("/INSPECT");

    // NAN-837: combobox ARIA on textbox, Shift+Tab does not accept palette completion, keyCode 229 Enter ignored.
    fireEvent.change(input, { target: { value: "/ins", selectionStart: 4 } });
    const listbox = screen.getByRole("listbox", { name: "Slash commands" });
    expect(input).toHaveAttribute("aria-haspopup", "listbox");
    expect(input).toHaveAttribute("aria-autocomplete", "list");
    expect(input).toHaveAttribute("aria-expanded", "true");
    expect(input).toHaveAttribute("aria-controls", listbox.id);
    expect(input).toHaveAttribute("aria-activedescendant", screen.getByRole("option", { name: /\/inspect/i }).id);
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(input).toHaveValue("/ins");
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(input).toHaveValue("/ins");
    expect(onSend).not.toHaveBeenCalled();

    // NAN-837: side-channel slash command preserves quotedContext instead of wiping it.
    fireEvent.change(input, { target: { value: "/inspect 5", selectionStart: 10 } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("/inspect 5", undefined, { sideChannel: true });
    expect(onQuotedContextChange).not.toHaveBeenCalledWith(null);

    // NAN-837: /stop with staged attachment still invokes onStop without sending literal "/stop" or dropping the attachment.
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [new File(["img"], "keep.png", { type: "image/png" })] } });
    });
    expect(screen.getByTestId("composer-chip")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "/stop", selectionStart: 5 } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("composer-chip")).toBeInTheDocument();

    // NAN-832: IME provisional input immediately flips Mic to Send without starting phantom recording.
    resetComposerTest();
    const { getUserMedia } = mockVoiceRecorder();
    render(<ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "phantom")} />);
    const imeInput = screen.getByLabelText("Message input");
    const micButton = screen.getByRole("button", { name: "Voice input" });
    fireEvent.pointerDown(micButton, { button: 0, pointerId: 1, pointerType: "mouse" });
    fireEvent.compositionStart(imeInput);
    fireEvent.change(imeInput, { target: { value: "ni" } });
    expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 180)); });
    expect(getUserMedia).not.toHaveBeenCalled();

    // NAN-842: workspaceError surfaces via shared Error Toast even when workspaceProjectLocked hides the picker.
    resetComposerTest();
    const lockedScope: WorkspaceScopePayload = { project_path: "/srv/workspace", access_mode: "restricted" };
    render(
      <ThreadComposer
        onSend={vi.fn()}
        workspaceScope={lockedScope}
        workspaceDefaultScope={lockedScope}
        workspaceProjectLocked
        workspaceError="Failed to switch workspace access mode."
        onWorkspaceScopeChange={vi.fn()}
      />,
      { wrapper: ToastProvider },
    );
    const workspaceAlert = screen.getByRole("alert");
    expect(workspaceAlert).toHaveTextContent("Failed to switch workspace access mode.");
    expect(workspaceAlert.closest("[data-toast-tone=error]")).not.toBeNull();
  });
});
