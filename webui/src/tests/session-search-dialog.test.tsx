import { useState } from "react";
import userEvent from "@testing-library/user-event";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SessionSearchDialog } from "@/components/SessionSearchDialog";
import { useAppViewport } from "@/hooks/useAppViewport";
import { setAppLanguage } from "@/i18n";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { ThreadTranscript } from "@/lib/thread-transcript";
import type { ChatSummary, UIMessage } from "@/lib/types";

const waitForSearch = () => waitFor(() => expect(screen.getByTestId("session-search-scroll")).toHaveAttribute("aria-busy", "false"));

function session(index: number): ChatSummary {
  return {
    key: `websocket:chat-${index}`,
    channel: "websocket",
    chatId: `chat-${index}`,
    createdAt: null,
    updatedAt: null,
    title: `Chat ${index}`,
    preview: `Preview ${index}`,
  };
}

describe("SessionSearchDialog", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("windows large result sets, renders the compact liquid-glass surface, and scrolls keyboard selection", () => {
    const onSelect = vi.fn();
    render(<SessionSearchDialog open sessions={Array.from({ length: 1000 }, (_, i) => session(i))}
      activeKey={null} loading={false} onOpenChange={() => {}} onSelect={onSelect} />);
    expect(within(screen.getByTestId("session-search-scroll")).getAllByRole("button").length).toBeLessThanOrEqual(24);
    const input = screen.getByRole("textbox", { name: "Search" });
    for (let i = 0; i < 40; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("websocket:chat-40");
    expect(within(screen.getByTestId("session-search-scroll")).getAllByRole("button").length).toBeLessThanOrEqual(24);
    cleanup();

    render(
      <SessionSearchDialog
        open
        sessions={[{ ...session(1), title: "Model chat", preview: "/model fast" }]}
        activeKey={null}
        loading={false}
        onOpenChange={() => {}}
        onSelect={() => {}}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveClass("liquid-glass-modal");
    expect(dialog.className).not.toContain("bg-popover/");
    // The body portal must share the app's keyboard-fitted frame. Its list
    // height is bounded by that frame, not by the layout viewport's 100vh.
    expect(dialog.parentElement).toHaveStyle({
      top: "var(--app-viewport-top, 0px)",
      height: "var(--app-viewport-height, 100%)",
      bottom: "auto",
    });
    expect(dialog).toHaveClass("mb-auto", "mt-[min(11vh,5.5rem)]", "max-h-[min(36rem,calc(100dvh-min(11vh,5.5rem)-2rem))]");
    expect(screen.getByTestId("session-search-scroll")).toHaveClass("overflow-y-auto");
    expect(screen.getByText("/model fast")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Search" }), {
      target: { value: "model fast" },
    });
    expect(screen.getByText("Model chat")).toBeInTheDocument();
    cleanup();

    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    render(
      <SessionSearchDialog
        open
        sessions={Array.from({ length: 24 }, (_, index) => session(index + 1))}
        activeKey={null}
        loading={false}
        onOpenChange={() => {}}
        onSelect={() => {}}
      />,
    );
    const scrollInput = screen.getByRole("textbox", { name: "Search" });
    fireEvent.keyDown(scrollInput, { key: "ArrowDown" });
    fireEvent.keyDown(scrollInput, { key: "ArrowDown" });
    expect(scrollIntoView).toHaveBeenCalledWith({
      block: "nearest",
      inline: "nearest",
    });
  });

  it("handles body portal viewport rotation, draft preservation, Escape focus return, and tabbed arrow navigation", async () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    const viewport = Object.assign(new EventTarget(), { height: 428, offsetTop: 0, scale: 1 });
    vi.stubGlobal("visualViewport", viewport);
    const onSelect = vi.fn();
    function ViewportSearchApp() {
      useAppViewport();
      const [open, setOpen] = useState(true);
      return <>
        <textarea aria-label="Draft" defaultValue="Unsent draft" />
        <SessionSearchDialog open={open} sessions={[session(1), session(2)]}
          activeKey={null} loading={false} onOpenChange={setOpen} onSelect={onSelect} />
      </>;
    }
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    const app = render(<ViewportSearchApp />, { container: root });
    try {
      const dialog = screen.getByRole("dialog");
      expect(root.contains(dialog)).toBe(false);
      act(() => {
        Object.assign(viewport, { height: 128, offsetTop: -68 });
        viewport.dispatchEvent(new Event("resize"));
      });
      expect(root).toHaveClass("short-visual-viewport");
      expect(document.documentElement.style.getPropertyValue("--app-viewport-height")).toBe("128px");
      expect(dialog).toHaveClass("session-search-dialog");
      expect(document.documentElement.style.getPropertyValue("--app-viewport-top")).toBe("0px");
      act(() => {
        Object.assign(viewport, { height: 428, offsetTop: 0 });
        viewport.dispatchEvent(new Event("resize"));
      });
      expect(root).not.toHaveClass("short-visual-viewport");
      fireEvent.change(screen.getByRole("textbox", { name: "Search" }), { target: { value: "Chat 2" } });
      await waitForSearch();
      expect(within(screen.getByTestId("session-search-scroll")).getAllByRole("button")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: /Chat 2/ }));
      expect(onSelect).toHaveBeenCalledOnce();
      expect(onSelect).toHaveBeenCalledWith("websocket:chat-2");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Draft" })).toHaveValue("Unsent draft");
    } finally {
      app.unmount();
      root.remove();
    }
    cleanup();
    vi.unstubAllGlobals();

    const user = userEvent.setup();
    const onTabSelect = vi.fn();
    function FocusSearchApp() {
      const [open, setOpen] = useState(false);
      return <>
        <button onClick={() => setOpen(true)}>Find sessions</button>
        <SessionSearchDialog open={open} sessions={[session(1), session(2)]} activeKey={null}
          loading={false} onOpenChange={setOpen} onSelect={onTabSelect} />
      </>;
    }
    render(<FocusSearchApp />);
    const trigger = screen.getByRole("button", { name: "Find sessions" });
    await user.click(trigger);
    expect(screen.getByRole("textbox")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    await user.click(trigger);
    await user.tab();
    expect(screen.getByRole("button", { name: /Chat 1/ })).toHaveFocus();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onTabSelect).toHaveBeenCalledWith("websocket:chat-2");
  });

  it("finds session handles and cached body substrings with bounded previews without network requests", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const onSelect = vi.fn();
    render(<SessionSearchDialog open sessions={[
      { ...session(1), handle: { id: "handle_00000000000000000000000000000001", name: "betu" } },
      { ...session(2), handle: { id: "handle_00000000000000000000000000000002", name: "mira" } },
      session(3),
    ]} activeKey={null} loading={false} onOpenChange={() => {}} onSelect={onSelect} />);
    const handleInput = screen.getByRole("textbox", { name: "Search" });
    for (const query of ["@betu", "betu", "@BETU", "@be", "etu"]) {
      fireEvent.change(handleInput, { target: { value: query } });
      await waitForSearch();
      expect(within(screen.getByTestId("session-search-scroll")).getAllByRole("button"), query).toHaveLength(1);
      expect(screen.getByText("Chat 1"), query).toBeInTheDocument();
    }
    fireEvent.change(handleInput, { target: { value: "@mira" } });
    await waitForSearch();
    expect(within(screen.getByTestId("session-search-scroll")).getAllByRole("button")).toHaveLength(1);
    expect(screen.getByText("Chat 2")).toBeInTheDocument();
    fireEvent.keyDown(handleInput, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("websocket:chat-2");
    expect(fetch).not.toHaveBeenCalled();
    cleanup();

    const user = userEvent.setup();
    const cache = new ThreadMessageCache(() => false);
    const body: UIMessage = {
      id: "answer", role: "assistant", createdAt: 1,
      content: `${"Earlier content. ".repeat(1000)}权限配置 Full Access 25% session_history.py`,
    };
    cache.set("websocket:chat-1", new ThreadTranscript([body]).save());
    const onBodySelect = vi.fn();
    render(<SessionSearchDialog open sessions={[session(1), session(2)]}
      activeKey={null} loading={false} messageCache={cache}
      onOpenChange={() => {}} onSelect={onBodySelect} />);
    expect(screen.getByPlaceholderText(/in:project/i)).toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "Search" });
    for (const query of ["权限", "full access", "25%", "session_history.py"]) {
      fireEvent.change(input, { target: { value: query } });
      await waitForSearch();
      expect(screen.getByText("Chat 1"), query).toBeInTheDocument();
      expect(screen.queryByText("Chat 2"), query).not.toBeInTheDocument();
      expect(screen.getByText((_, node) => node?.tagName === "SPAN" && !!node.textContent?.includes("权限配置 Full Access")).textContent!.length, query).toBeLessThanOrEqual(162);
    }
    fireEvent.change(input, { target: { value: "uncached server content" } });
    await waitForSearch();
    expect(screen.getByText("No matching topics")).toBeInTheDocument();
    const clear = screen.getByRole("button", { name: "Clear search" });
    expect(within(screen.getByTestId("session-search-scroll")).queryByRole("button")).toBeNull();
    await user.tab();
    expect(clear).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    expect(screen.getByText("Chat 2")).toBeVisible();
    expect(onBodySelect).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "权限" } });
    await waitForSearch();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onBodySelect).toHaveBeenCalledWith("websocket:chat-1", { messageId: "answer" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ranks titles immediately, scopes cold history reads, and discards superseded responses", async () => {
    const api = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", api);
    let finish!: (value: Response) => void;
    api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const channel = { ...session(5), key: "telegram:123", kind: "channel" as const, channel: "telegram", chatId: "channel.dGVsZWdyYW06MTIz" };
    const hit = { chatId: "chat-2", preview: "早期审批记录", messageId: "old-answer", cursor: "older-window" };
    api.mockResolvedValueOnce(Response.json({ matches: [hit] }))
      .mockResolvedValueOnce(Response.json({ matches: [] }));
    const select = vi.fn();
    render(<SessionSearchDialog open getToken={() => "test"} activeKey={null} loading={false}
      archivedKeys={[session(3).key]} onSelect={select} onOpenChange={() => {}}
      sessions={[session(2), session(3), { ...session(4), title: "权限设置" }, { ...session(1), title: "权限" }, channel]} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "权限" } });
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    const [, req] = api.mock.calls[0];
    expect(JSON.parse(String(req?.body))).toEqual({ query: "权限", chatIds: ["chat-2"] });
    const rows = within(screen.getByTestId("session-search-scroll"));
    const [exact, partial] = rows.getAllByRole("button");
    expect(within(exact).getByText("权限", { exact: true })).toBeVisible();
    expect(partial).toHaveTextContent("权限设置");
    expect(rows.getAllByRole("button")[0]).toBeEnabled();
    fireEvent.change(input, { target: { value: "审批" } });
    await waitFor(() => expect(rows.getByText("审批")).toBeVisible());
    expect(req?.signal?.aborted).toBe(true);
    // The superseded transport completes despite abort: don't publish it or follow its cursor.
    await act(async () => finish(Response.json({ matches: [{ ...hit, preview: "stale" }], nextChannel: channel.chatId })));
    expect(api).toHaveBeenCalledTimes(3);
    expect(rows.queryByText("stale")).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(select).toHaveBeenCalledWith(session(2).key, { messageId: hit.messageId, cursor: hit.cursor });
  });

  it("shows native hits during a slow channel scan, keeps them on failure, and opens a channel hit after retry", async () => {
    const channel = { ...session(1), key: "telegram:123", kind: "channel" as const, channel: "telegram", chatId: "channel.dGVsZWdyYW06MTIz" };
    const hit = { chatId: channel.chatId, preview: "地点代号是 蓝鲸灯塔。", messageId: "middle", cursor: "at-middle", generation: "g" };
    const nativePage = { matches: [{ ...hit, chatId: "chat-2" }] };
    let finish!: (value: Response) => void;
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(nativePage))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(Response.json(nativePage))
      .mockResolvedValueOnce(Response.json({ matches: [hit] }));
    vi.stubGlobal("fetch", fetch);
    const select = vi.fn();
    const stale = { ...channel, key: "telegram:124", chatId: "channel.dGVsZWdyYW06MTI0", title: "Superseded content" };
    const cache = new ThreadMessageCache(() => false);
    cache.setLoadedMessages(stale.key, [[{ id: "stale", role: "assistant", content: hit.preview, createdAt: 1 }]]);
    render(<SessionSearchDialog open getToken={() => "test"} sessions={[channel, stale, session(2)]} messageCache={cache} activeKey={null}
      loading={false} onSelect={select} onOpenChange={() => {}} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "蓝鲸灯塔" } });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).chatIds).toEqual([channel.chatId, stale.chatId]);
    expect(screen.getByTestId("session-search-scroll")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: /Chat 2/ })).toBeEnabled();
    await act(async () => finish(Response.json({ error: "Channel read failed" }, { status: 503 })));
    await waitForSearch();
    expect(screen.getByText("Channel read failed")).toBeVisible();
    expect(screen.getByRole("button", { name: /Chat 2/ })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const row = await screen.findByRole("button", { name: /Chat 1/ });
    expect(screen.queryByText(stale.title)).not.toBeInTheDocument();
    fireEvent.click(row);
    expect(select).toHaveBeenCalledWith(channel.key, { messageId: "middle", cursor: "at-middle", generation: "g" });
  });

  it("keeps a slow history scan when catalog recency reorders the same conversations", async () => {
    let finish!: (response: Response) => void;
    const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise<Response>(resolve => { finish = resolve; }));
    vi.stubGlobal("fetch", fetch);
    const props = { open: true, getToken: () => "test", activeKey: null, loading: false, onSelect: vi.fn(), onOpenChange: vi.fn() };
    const view = render(<SessionSearchDialog {...props} sessions={[session(1), session(2)]} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "needle" } });
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    view.rerender(<SessionSearchDialog {...props} sessions={[session(1), { ...session(2), updatedAt: "2026-01-01" }]} />);
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
    await act(async () => finish(Response.json({ matches: [{ chatId: "chat-1", messageId: "m", cursor: "c", preview: "needle" }] })));
    expect(screen.getByText("Chat 1")).toBeVisible();
  });

  it("keeps the keyboard-selected conversation when cold matches arrive ahead of it", async () => {
    let finish!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
    vi.stubGlobal("fetch", fetch);
    const cache = new ThreadMessageCache(() => false);
    cache.setLoadedMessages("websocket:chat-3", [[{ id: "live", role: "assistant", content: "live needle", createdAt: 1 }]]);
    const select = vi.fn();
    render(<SessionSearchDialog open getToken={() => "test"} sessions={[
      { ...session(1), title: "needle" }, session(2), session(3),
    ]} activeKey={null} loading={false} messageCache={cache} onSelect={select} onOpenChange={() => {}} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "needle" } });
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    fireEvent.keyDown(input, { key: "ArrowDown" }); // the live hit is row 2
    await act(async () => finish(Response.json({ matches: [{ chatId: "chat-2", preview: "old needle",
      messageId: "cold", cursor: "old", generation: "g" }] })));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(select).toHaveBeenCalledWith(session(3).key, { messageId: "live" });
  });

  it("waits for a preview-only conversation's message locator before navigating", async () => {
    let finish!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
    vi.stubGlobal("fetch", fetch);
    const select = vi.fn();
    render(<SessionSearchDialog open getToken={() => "test"} sessions={[{ ...session(1), preview: "found here" }]}
      activeKey={null} loading={false} onSelect={select} onOpenChange={() => {}} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "found" } });
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    fireEvent.keyDown(input, { key: "Enter" });
    expect(select).not.toHaveBeenCalled();
    const anchor = { messageId: "answer", cursor: "window", generation: "g" };
    await act(async () => finish(Response.json({ matches: [{ chatId: "chat-1", preview: "found here", ...anchor }] })));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(select).toHaveBeenCalledWith(session(1).key, anchor);
  });

  it("can retry a failed history search without retyping the query", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: "Search unavailable" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ matches: [{ chatId: "chat-1", messageId: "hit", cursor: "page", preview: "cold body" }] }));
    vi.stubGlobal("fetch", fetch);
    render(<SessionSearchDialog open getToken={() => "test"} activeKey={null} loading={false}
      sessions={[session(1)]} onSelect={() => {}} onOpenChange={() => {}} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "cold" } });
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("Chat 1")).toBeVisible());
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("handles original-language receipts, live cache updates/eviction, and in:project/is:status syntax", async () => {
    const receiptCache = new ThreadMessageCache(() => false);
    receiptCache.setLoadedMessages("websocket:chat-1", [[{
      id: "answer", role: "assistant", createdAt: 1, renderAs: "text", content: "Model preset `typo` not found.",
      sideChannel: true,
    }]]);
    render(<SessionSearchDialog open sessions={[session(1)]} activeKey={null} loading={false}
      messageCache={receiptCache} onOpenChange={() => {}} onSelect={() => {}} />);
    const receiptInput = screen.getByRole("textbox");
    fireEvent.change(receiptInput, { target: { value: "typo" } });
    await waitForSearch();
    expect(screen.getByText((_, node) => node?.tagName === "SPAN" && node.textContent === "Model preset `typo` not found.")).toBeVisible();
    await act(() => setAppLanguage("zh-CN"));
    expect(screen.getByText((_, node) => node?.tagName === "SPAN" && node.textContent === "Model preset `typo` not found.")).toBeVisible();
    fireEvent.change(receiptInput, { target: { value: "找不到模型预设" } });
    await waitForSearch();
    expect(screen.queryByText("Chat 1")).not.toBeInTheDocument();
    fireEvent.change(receiptInput, { target: { value: "not found" } });
    await waitForSearch();
    expect(screen.getByText("Chat 1")).toBeVisible();
    await act(() => setAppLanguage("en"));
    cleanup();

    const liveCache = new ThreadMessageCache(() => false, 100_000, 1);
    const body = (content: string): UIMessage => ({ id: "answer", role: "assistant", content, createdAt: 1 });
    liveCache.set("websocket:chat-1", new ThreadTranscript([body("Cached needle")]).save());
    render(<SessionSearchDialog open sessions={[session(1), session(2)]}
      activeKey={null} loading={false} messageCache={liveCache}
      onOpenChange={() => {}} onSelect={() => {}} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Search" }), { target: { value: "needle" } });
    await waitForSearch();
    expect(screen.getByText("Chat 1")).toBeInTheDocument();
    act(() => liveCache.setLoadedMessages("websocket:chat-2", [[body("Streaming needle"), body("Another needle")]]));
    expect(screen.getAllByText("Chat 2")).toHaveLength(1);
    act(() => liveCache.set("websocket:chat-2", new ThreadTranscript([body("Streaming needle")]).save()));
    expect(screen.queryByText("Chat 1")).not.toBeInTheDocument();
    act(() => liveCache.setLoadedMessages("websocket:chat-2", [[body("Replacement answer")]]));
    expect(screen.queryByText("Chat 2")).not.toBeInTheDocument();
    cleanup();

    const onSelect = vi.fn();
    render(
      <SessionSearchDialog
        open
        sessions={[
          {
            ...session(1),
            workspaceScope: { project_path: "/code/alpha", project_name: "alpha", access_mode: "restricted" },
            projectLocked: true,
          },
          {
            ...session(2),
            workspaceScope: { project_path: "/code/beta", project_name: "beta", access_mode: "restricted" },
            projectLocked: true,
          },
          {
            ...session(3),
            workspaceScope: { project_path: "/code/beta", project_name: "beta", access_mode: "restricted" },
            projectLocked: true,
          },
        ]}
        activeKey={null}
        loading={false}
        archivedKeys={["websocket:chat-3"]}
        runningChatIds={["chat-2"]}
        updatedChatIds={["chat-1"]}
        recoveryChatIds={["chat-3"]}
        onOpenChange={() => {}}
        onSelect={onSelect}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Search" });
    expect(screen.getByText("Chat 1")).toBeInTheDocument();
    expect(screen.getByText("Chat 2")).toBeInTheDocument();
    expect(screen.queryByText("Chat 3")).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "in:beta" } });
    await waitForSearch();
    expect(screen.queryByText("Chat 1")).not.toBeInTheDocument();
    expect(screen.getByText("Chat 2")).toBeInTheDocument();
    expect(screen.queryByText("Chat 3")).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "in:beta is:all" } });
    await waitForSearch();
    expect(screen.getByText("Chat 2")).toBeInTheDocument();
    expect(screen.getByText("Chat 3")).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "in:beta is:archived" } });
    await waitForSearch();
    expect(screen.queryByText("Chat 2")).not.toBeInTheDocument();
    expect(screen.getByText("Chat 3")).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "in:beta is:live" } });
    await waitForSearch();
    expect(screen.getByText("Chat 2")).toBeInTheDocument();
    expect(screen.getByText("Chat 3")).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "is:running" } });
    await waitForSearch();
    expect(screen.queryByText("Chat 1")).not.toBeInTheDocument();
    expect(screen.getByText("Chat 2")).toBeInTheDocument();
    expect(screen.queryByText("Chat 3")).not.toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("websocket:chat-2");
  });

  it("mounts search error toast in catalog viewport, localizes filters, and offers empty-state Include archived toggle", async () => {
    const fetchSpy = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json({ error: "Search backend unavailable" }, { status: 503 }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const archivedSession = { ...session(2), title: "Archived quarterly report" };
    render(
      <SessionSearchDialog
        open
        getToken={() => "test"}
        sessions={[session(1), archivedSession]}
        archivedKeys={[archivedSession.key]}
        activeKey={null}
        loading={false}
        onOpenChange={() => {}}
        onSelect={() => {}}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Search" });
    fireEvent.change(input, { target: { value: "quarterly" } });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Search backend unavailable");
    expect(alert.closest('body > [data-toast-viewport="catalog"] [data-toast-tone="error"]')).not.toBeNull();
    cleanup();
    vi.unstubAllGlobals();

    await act(async () => { await setAppLanguage("zh-CN"); });
    try {
      render(
        <SessionSearchDialog
          open
          sessions={[session(1), archivedSession]}
          archivedKeys={[archivedSession.key]}
          activeKey={null}
          loading={false}
          onOpenChange={() => {}}
          onSelect={() => {}}
        />,
      );
      const zhInput = screen.getByRole("textbox", { name: "搜索" });
      expect(zhInput).toHaveAttribute("placeholder", expect.stringContaining("is:已归档"));
      fireEvent.change(zhInput, { target: { value: "quarterly" } });
      await waitForSearch();
      expect(screen.queryByText("Archived quarterly report")).not.toBeInTheDocument();
      const includeButton = screen.getByRole("button", { name: "包含已归档会话" });
      fireEvent.click(includeButton);
      expect(await screen.findByRole("button", { name: /Archived quarterly report/ })).toBeVisible();
    } finally {
      await act(async () => { await setAppLanguage("en"); });
    }
  });
});
