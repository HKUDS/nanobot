import { useState } from "react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi, beforeAll, beforeEach } from "vitest";
import { SessionSearchDialog } from "@/components/SessionSearchDialog";
import { useAppViewport } from "@/hooks/useAppViewport";
import { setAppLanguage } from "@/i18n";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { ThreadTranscript } from "@/lib/thread-transcript";
import type { ChatSummary, UIMessage } from "@/lib/types";
import { SessionInfoPopover } from "@/components/thread/SessionInfoPopover";
import { AutomationDeletionProvider } from "@/components/AutomationDeletion";
import { TOAST_ACTION_MS, ToastProvider } from "@/components/ui/toast";
import type { WebUIMutationTransport } from "@/lib/api";

describe("session-search-dialog", () => {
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

    it("keeps the chosen command when availability changes and never substitutes another action on Enter", () => {
      const archive = vi.fn(), stop = vi.fn(), search = vi.fn(), newChat = vi.fn();
      const palette = (commands: React.ComponentProps<typeof SessionSearchDialog>["commands"]) => (
        <SessionSearchDialog open mode="commands" onModeChange={() => {}} commands={commands}
          sessions={[]} activeKey={null} loading={false} onOpenChange={() => {}} onSelect={() => {}} />
      );
      const { rerender } = render(palette({ stop, search, newChat }));
      const input = screen.getByRole("combobox", { name: "Commands" });
      const filter = (value: string) => fireEvent.change(input, { target: { value } });
      filter("se");
      expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Stop");
      rerender(palette({ archive, search, newChat }));
      expect(screen.queryByRole("option", { selected: true })).toBeNull();
      expect(input).not.toHaveAttribute("aria-activedescendant");
      fireEvent.keyDown(input, { key: "Enter" });
      expect(archive).not.toHaveBeenCalled();
      rerender(palette({ stop, search, newChat }));
      fireEvent.keyDown(input, { key: "Enter" });
      expect(stop).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "ArrowUp" });
      expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Search");
      filter("ctrl shift");
      expect(screen.getByRole("option", { selected: true })).toHaveTextContent("New topic");
      rerender(palette({ archive, search, newChat }));
      fireEvent.keyDown(input, { key: "Enter" });
      expect(newChat).toHaveBeenCalledOnce();
      expect(archive).not.toHaveBeenCalled();
    });

    it("finds shortcuts by their displayed Mac keycaps or modifier names", () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
      render(<SessionSearchDialog open mode="commands" onModeChange={() => {}} commands={{ archive: vi.fn(), next: vi.fn() }}
        sessions={[]} activeKey={null} loading={false} onOpenChange={() => {}} onSelect={() => {}} />);
      const input = screen.getByRole("combobox", { name: "Commands" });
      for (const value of ["⌘⇧E", "⌘+⇧+E", "Cmd Shift E", "Cmd+Shift+E", "⌥↓"]) {
        fireEvent.change(input, { target: { value } });
        expect(screen.getByRole("option", { selected: true })).toHaveTextContent(value === "⌥↓" ? "⌥↓" : "⌘⇧E");
      }
    });

    it("windows large result sets, renders the compact liquid-glass surface, and scrolls keyboard selection", () => {
      const onSelect = vi.fn();
      render(<SessionSearchDialog open sessions={Array.from({ length: 1000 }, (_, i) => session(i))}
        activeKey={null} loading={false} onOpenChange={() => {}} onSelect={onSelect} />);
      const input = screen.getByRole("combobox", { name: "Search", expanded: true });
      const list = screen.getByRole("listbox", { name: "Search" });
      expect(input).toHaveAttribute("aria-controls", list.id);
      expect(input).toHaveAttribute("aria-autocomplete", "list");
      function expectSelection(index: number) {
        expect(within(list).getAllByRole("option").length).toBeLessThanOrEqual(24);
        const selected = within(list).getByRole("option", { selected: true });
        expect(selected).toHaveTextContent(`Chat ${index}`);
        expect(selected).toHaveAttribute("aria-setsize", "1000");
        expect(selected).toHaveAttribute("aria-posinset", String(index + 1));
        expect(input).toHaveAttribute("aria-activedescendant", selected.id);
      }
      expectSelection(0);
      for (let i = 0; i < 40; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
      expectSelection(40);
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSelect).toHaveBeenCalledWith("websocket:chat-40");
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
      expect(dialog.parentElement).toHaveStyle({
        top: "var(--app-viewport-top, 0px)",
        height: "var(--app-viewport-height, 100%)",
        bottom: "auto",
      });
      expect(dialog).toHaveClass("mb-auto", "mt-[min(11vh,5.5rem)]", "max-h-[min(36rem,calc(100dvh-min(11vh,5.5rem)-2rem))]");
      expect(screen.getByTestId("session-search-scroll")).toHaveClass("overflow-y-auto");
      expect(screen.getByText("/model fast")).toBeInTheDocument();
      fireEvent.change(screen.getByRole("combobox", { name: "Search" }), {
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
      const scrollInput = screen.getByRole("combobox", { name: "Search" });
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
        fireEvent.change(screen.getByRole("combobox", { name: "Search" }), { target: { value: "Chat 2" } });
        await waitForSearch();
        expect(within(screen.getByTestId("session-search-scroll")).getAllByRole("option")).toHaveLength(1);
        fireEvent.click(screen.getByRole("option", { name: /Chat 2/ }));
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

      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
      expect(screen.getByRole("combobox")).toHaveFocus();
      await user.keyboard("{Escape}");
      expect(trigger).toHaveFocus();
      await user.click(trigger);
      await user.tab();
      expect(screen.getByRole("option", { name: /Chat 1/ })).toHaveFocus();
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
      const handleInput = screen.getByRole("combobox", { name: "Search" });
      for (const query of ["@betu", "betu", "@BETU", "@be", "etu"]) {
        fireEvent.change(handleInput, { target: { value: query } });
        await waitForSearch();
        expect(within(screen.getByTestId("session-search-scroll")).getAllByRole("option"), query).toHaveLength(1);
        expect(screen.getByText("Chat 1"), query).toBeInTheDocument();
      }
      fireEvent.change(handleInput, { target: { value: "@mira" } });
      await waitForSearch();
      expect(within(screen.getByTestId("session-search-scroll")).getAllByRole("option")).toHaveLength(1);
      expect(screen.getByText("Chat 2")).toBeInTheDocument();
      fireEvent.keyDown(handleInput, { key: "Enter" });
      expect(onSelect).toHaveBeenCalledWith("websocket:chat-2");
      expect(fetch).not.toHaveBeenCalled();
      cleanup();

      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
      const input = screen.getByRole("combobox", { name: "Search" });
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
      expect(input).toHaveAttribute("aria-expanded", "false");
      expect(input).not.toHaveAttribute("aria-activedescendant");
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(screen.getByRole("listbox", { hidden: true }).id).toBe(input.getAttribute("aria-controls"));
      const clear = screen.getByRole("button", { name: "Clear search" });
      expect(within(screen.getByTestId("session-search-scroll")).queryByRole("option")).toBeNull();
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
      expect(onBodySelect).toHaveBeenCalledWith("websocket:chat-1", { messageId: "answer", query: "权限" });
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
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "权限" } });
      await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
      const [, req] = api.mock.calls[0];
      expect(JSON.parse(String(req?.body))).toEqual({ query: "权限", chatIds: ["chat-2"] });
      const rows = within(screen.getByTestId("session-search-scroll"));
      const [exact, partial] = rows.getAllByRole("option");
      expect(within(exact).getByText("权限", { exact: true })).toBeVisible();
      expect(partial).toHaveTextContent("权限设置");
      expect(rows.getAllByRole("option")[0]).toBeEnabled();
      fireEvent.change(input, { target: { value: "审批" } });
      await waitFor(() => expect(rows.getByText("审批")).toBeVisible());
      expect(req?.signal?.aborted).toBe(true);
      await act(async () => finish(Response.json({ matches: [{ ...hit, preview: "stale" }], nextChannel: channel.chatId })));
      expect(api).toHaveBeenCalledTimes(3);
      expect(rows.queryByText("stale")).not.toBeInTheDocument();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(select).toHaveBeenCalledWith(session(2).key, { messageId: hit.messageId, cursor: hit.cursor, query: "审批" });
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
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "蓝鲸灯塔" } });
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).chatIds).toEqual([channel.chatId, stale.chatId]);
      expect(screen.getByTestId("session-search-scroll")).toHaveAttribute("aria-busy", "true");
      const dialog = screen.getByRole("dialog");
      expect(dialog.querySelector(".loading-ring-arc")).toBeVisible();
      expect(screen.getByRole("option", { name: /Chat 2/ })).toBeEnabled();
      await act(async () => finish(Response.json({ error: "Channel read failed" }, { status: 503 })));
      await waitForSearch();
      expect(screen.getByText("Channel read failed")).toBeVisible();
      expect(dialog.querySelector(".loading-ring-arc")).toBeNull();
      expect(screen.getByRole("option", { name: /Chat 2/ })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      const row = await screen.findByRole("option", { name: /Chat 1/ });
      expect(screen.queryByText(stale.title)).not.toBeInTheDocument();
      fireEvent.click(row);
      expect(select).toHaveBeenCalledWith(channel.key, { messageId: "middle", cursor: "at-middle", generation: "g", query: "蓝鲸灯塔" });
    });

    it("keeps a slow history scan when catalog recency reorders the same conversations", async () => {
      let finish!: (response: Response) => void;
      const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise<Response>(resolve => { finish = resolve; }));
      vi.stubGlobal("fetch", fetch);
      const props = { open: true, getToken: () => "test", activeKey: null, loading: false, onSelect: vi.fn(), onOpenChange: vi.fn() };
      const view = render(<SessionSearchDialog {...props} sessions={[session(1), session(2)]} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "needle" } });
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
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "needle" } });
      await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      fireEvent.keyDown(input, { key: "ArrowDown" });
      await act(async () => finish(Response.json({ matches: [{ chatId: "chat-2", preview: "old needle",
        messageId: "cold", cursor: "old", generation: "g" }] })));
      fireEvent.keyDown(input, { key: "Enter" });
      expect(select).toHaveBeenCalledWith(session(3).key, { messageId: "live", query: "needle" });
    });

    it("waits for a preview-only conversation's message locator before navigating", async () => {
      let finish!: (response: Response) => void;
      const fetch = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
      vi.stubGlobal("fetch", fetch);
      const select = vi.fn();
      render(<SessionSearchDialog open getToken={() => "test"} sessions={[{ ...session(1), preview: "found here" }]}
        activeKey={null} loading={false} onSelect={select} onOpenChange={() => {}} />);
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "found" } });
      await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      fireEvent.keyDown(input, { key: "Enter" });
      expect(select).not.toHaveBeenCalled();
      const anchor = { messageId: "answer", cursor: "window", generation: "g" };
      await act(async () => finish(Response.json({ matches: [{ chatId: "chat-1", preview: "found here", ...anchor }] })));
      fireEvent.keyDown(input, { key: "Enter" });
      expect(select).toHaveBeenCalledWith(session(1).key, { ...anchor, query: "found" });
    });

    it("can retry a failed history search without retyping the query", async () => {
      const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: "Search unavailable" }, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ matches: [{ chatId: "chat-1", messageId: "hit", cursor: "page", preview: "cold body" }] }));
      vi.stubGlobal("fetch", fetch);
      render(<SessionSearchDialog open getToken={() => "test"} activeKey={null} loading={false}
        sessions={[session(1)]} onSelect={() => {}} onOpenChange={() => {}} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "cold" } });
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
      const receiptInput = screen.getByRole("combobox");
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
      fireEvent.change(screen.getByRole("combobox", { name: "Search" }), { target: { value: "needle" } });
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
      const input = screen.getByRole("combobox", { name: "Search" });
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

      for (const query of [
        "in:beta is:archived",
        "projekt:beta is:arkiverad",
        "projekts:beta is:arhivēts",
        "projekt:beta is:zarchiwizowany",
      ]) {
        fireEvent.change(input, { target: { value: query } });
        await waitForSearch();
        expect(screen.queryByText("Chat 2")).not.toBeInTheDocument();
        expect(screen.getByText("Chat 3")).toBeInTheDocument();
      }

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
      const input = screen.getByRole("combobox", { name: "Search" });
      fireEvent.change(input, { target: { value: "quarterly" } });
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Search backend unavailable");
      expect(alert.closest('body > [data-toast-viewport="catalog"] [data-toast-tone="error"]')).not.toBeNull();
      cleanup();
      let finish!: (response: Response) => void;
      fetchSpy.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockResolvedValue(Response.json({ matches: [] }));

      await act(async () => { await setAppLanguage("zh-CN"); });
      try {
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
        const zhInput = screen.getByRole("combobox", { name: "搜索" });
        expect(zhInput).toHaveAttribute("placeholder", expect.stringContaining("is:已归档"));
        fireEvent.change(zhInput, { target: { value: "quarterly" } });
        await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
        expect(screen.getByText("搜索中")).toBeVisible();
        expect(screen.queryByText("包含已归档会话")).toBeNull();
        await act(async () => finish(Response.json({ matches: [] })));
        await waitForSearch();
        expect(screen.getByText("没有匹配的话题")).toBeVisible();
        expect(screen.queryByText("Archived quarterly report")).not.toBeInTheDocument();
        const includeButton = screen.getByRole("button", { name: "包含已归档会话" });
        fireEvent.click(includeButton);
        expect(await screen.findByRole("option", { name: /Archived quarterly report/ })).toBeVisible();
      } finally {
        await act(async () => { await setAppLanguage("en"); });
      }
    });

    it("ignores stale clicks during debounce but applies Enter to the new query", () => {
      const onSelect = vi.fn();
      const onOpenChange = vi.fn();
      render(<SessionSearchDialog open sessions={[
        { ...session(1), title: "Alpha" }, { ...session(2), title: "Beta" },
      ]} activeKey={null} loading={false} onOpenChange={onOpenChange} onSelect={onSelect} />);
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "beta" } });
      expect(screen.getByTestId("session-search-scroll")).toHaveAttribute("aria-busy", "true");
      fireEvent.click(screen.getByRole("option", { name: /Alpha/ }));
      expect(onSelect).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      expect(onSelect).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSelect).toHaveBeenCalledOnce();
      expect(onSelect).toHaveBeenCalledWith(session(2).key);
      expect(onOpenChange).toHaveBeenCalledWith(false);
      fireEvent.change(input, { target: { value: "nonexistent-topic" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSelect).toHaveBeenCalledOnce();
    });

    it("parses quoted project filters with spaces and includes active temporary chats without remote search requests", async () => {
      const api = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ matches: [] })));
      vi.stubGlobal("fetch", api);
      const cache = new ThreadMessageCache(() => false);
      const project = (name: string) => ({ project_path: `/code/${name}`, project_name: name, access_mode: "restricted" as const });
      const web = project("Web Platform");
      const temp = { ...session(3), title: undefined, preview: "Scratchpad", workspaceScope: web };
      cache.set(temp.chatId, new ThreadTranscript([
        { id: "m1", role: "assistant", createdAt: 1, content: "Verified Alice's deploy." },
      ]).save());
      const onSelect = vi.fn();
      render(<SessionSearchDialog open getToken={() => "test"} sessions={[
        { ...session(1), title: "Release checklist", workspaceScope: web },
        { ...session(2), title: "中文发布清单", workspaceScope: project("研发 平台") },
      ]} temporarySessions={[temp]} messageCache={cache} activeKey={null} loading={false}
        onOpenChange={() => {}} onSelect={onSelect} />);
      const input = screen.getByRole("combobox");
      async function search(value: string) {
        fireEvent.change(input, { target: { value } });
        await waitForSearch();
        return screen.getAllByRole("option");
      }
      for (const query of ['in:"Web Platform"', 'in:"Web Plat']) {
        expect(await search(query)).toHaveLength(2);
        expect(screen.getByRole("option", { name: /Scratchpad.*Temporary chat/ })).toBeVisible();
        expect(screen.getByRole("option", { name: /Release checklist/ })).toBeVisible();
      }
      expect(await search("in:'Web Platform' checklist")).toHaveLength(1);
      expect(screen.getByRole("option")).toHaveTextContent("Release checklist");
      expect(await search('项目："研发 平台"')).toHaveLength(1);
      expect(screen.getByRole("option")).toHaveTextContent("中文发布清单");
      expect(api).not.toHaveBeenCalled();
      expect(await search("Alice's deploy")).toHaveLength(1);
      expect(screen.getByRole("option")).toHaveTextContent("Scratchpad");
      expect(api).toHaveBeenCalledOnce();
      expect(JSON.parse(String(api.mock.calls[0][1]?.body))).toEqual({ query: "alice's deploy", chatIds: ["chat-1", "chat-2"] });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSelect).toHaveBeenCalledWith(temp.key, { messageId: "m1", query: "alice's deploy" });
    });
  });
});

describe("session-info-popover", () => {
  const requestMutation = vi.fn();
  const client: WebUIMutationTransport = { requestMutation };

  function automationJob(
    nextRunAt = Date.now() + 3_600_000,
    state: Record<string, unknown> = {},
  ) {
    return {
      id: "job-1",
      name: "Morning check",
      enabled: true,
      schedule: { kind: "every", every_ms: 3_600_000 },
      payload: { message: "Check the project status" },
      state: { next_run_at_ms: nextRunAt, ...state },
    };
  }

  function automationsResponse(jobs: unknown[]) {
    return {
      ok: true,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({
        jobs,
      }),
    } as Response;
  }

  describe("SessionInfoPopover", () => {
    beforeAll(async () => { await import("@/components/settings/system/AutomationsSettings"); });

    beforeEach(async () => {
      await setAppLanguage("en");
      requestMutation.mockReset();
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(automationsResponse([automationJob()])),
      );
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it("loads automations, opens details, retains cache across refreshes, and coalesces focus fetches", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      {
        render(
          <SessionInfoPopover
            client={client}
            sessionKey="websocket:chat-1"
            token="tok"
          />,
        );

        const trigger = screen.getByRole("button", { name: "Automations for this chat" });
        fireEvent.pointerMove(trigger, { pointerType: "mouse" });
        expect(await screen.findByRole("tooltip")).toHaveTextContent("Automations for this chat");
        await user.click(trigger);

        expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
        expect(screen.getByRole("dialog")).toBeInTheDocument();
        expect(screen.queryByRole("menu")).not.toBeInTheDocument();
        await waitFor(() => {
          expect(fetch).toHaveBeenCalledWith(
            "/api/sessions/websocket%3Achat-1/automations",
            expect.objectContaining({
              headers: { Authorization: "Bearer tok" },
            }),
          );
        });
        const row = await screen.findByRole("button", { name: /Morning check/ });
        expect(row).toHaveAttribute("aria-haspopup", "dialog");
        expect(screen.queryByText("Check the project status")).not.toBeInTheDocument();

        await user.click(row);
        await screen.findByText("Check the project status");
        const detail = screen.getByRole("dialog", { name: "Morning check" });
        expect(detail).toHaveClass("max-w-[520px]", "rounded-modal");
        expect(within(detail).queryByText("Task instructions")).not.toBeInTheDocument();
        expect(within(detail).getByText("Check the project status")).toBeInTheDocument();
        await user.click(within(detail).getByRole("button", { name: "Close" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "Morning check" })).not.toBeInTheDocument());
        expect(trigger).toHaveFocus();
        cleanup();
      }

      {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(automationsResponse([automationJob()])));
        let finish!: (response: Response) => void;
        vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        const view = render(<SessionInfoPopover client={client} sessionKey="websocket:chat-1" token="tok" />);
        await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
        expect(screen.getByRole("status", { name: "Loading automations" })).toHaveAttribute("aria-busy", "true");
        await act(async () => finish(automationsResponse([automationJob()])));
        expect(await screen.findByRole("button", { name: /Morning check/ })).toBeVisible();
        await user.keyboard("{Escape}");
        let fail!: (error: Error) => void;
        vi.mocked(fetch).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
        await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
        expect(screen.getByRole("button", { name: /Morning check/ })).toBeVisible();
        expect(screen.queryByRole("status", { name: "Loading automations" })).not.toBeInTheDocument();
        await act(async () => fail(new Error("Refresh failed")));
        expect(screen.getByRole("button", { name: /Morning check/ })).toBeVisible();
        vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        view.rerender(<SessionInfoPopover client={client} sessionKey="websocket:chat-2" token="tok" />);
        expect(screen.queryByRole("button", { name: /Morning check/ })).not.toBeInTheDocument();
        expect(screen.getByRole("status", { name: "Loading automations" })).toBeVisible();
        await act(async () => finish(automationsResponse([])));
        expect(await screen.findByText("No automations in this session yet.")).toBeVisible();
        cleanup();
      }

      {
        let resolveRequest!: (response: Response) => void;
        const pendingRequest = new Promise<Response>((resolve) => {
          resolveRequest = resolve;
        });
        const fetchMock = vi.fn(() => pendingRequest);
        vi.stubGlobal("fetch", fetchMock);

        render(
          <SessionInfoPopover
            client={client}
            sessionKey="websocket:chat-1"
            token="tok"
          />,
        );

        await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("focus"));

        expect(fetchMock).toHaveBeenCalledTimes(1);
        await act(async () => {
          resolveRequest(automationsResponse([]));
          await pendingRequest;
        });
      }
    });

    it("manages disable/enable, edit save guards, and undoable deletion through the detail dialog", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      {
        const boundJob = { ...automationJob(), origin: {
          session_key: "websocket:chat-1", channel: "websocket", chat_id: "chat-1",
        } };
        vi.mocked(fetch).mockResolvedValue(automationsResponse([boundJob]));
        const pausedJob = { ...boundJob, enabled: false };
        requestMutation.mockResolvedValue({ jobs: [pausedJob] });

        render(
          <SessionInfoPopover
            client={client}
            sessionKey="websocket:chat-1"
            token="tok"
          />,
        );

        await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
        await user.click(await screen.findByRole("button", { name: /Morning check/ }));
        await screen.findByText("Check the project status");
        const detail = screen.getByRole("dialog", { name: "Morning check" });
        await user.click(within(detail).getByRole("button", { name: "More actions" }));
        await user.click(screen.getByRole("menuitem", { name: "Disable" }));

        expect(requestMutation).toHaveBeenCalledWith(
          "automation.disable",
          { id: "job-1" },
          20_000,
        );
        await waitFor(() => expect(within(detail).getByRole("button", { name: "More actions" })).toBeEnabled());
        await user.click(within(detail).getByRole("button", { name: "More actions" }));
        expect(screen.getByRole("menuitem", { name: "Enable" })).toBeVisible();
        requestMutation.mockResolvedValue({ jobs: [boundJob] });
        await user.click(screen.getByRole("menuitem", { name: "Enable" }));
        expect(requestMutation).toHaveBeenLastCalledWith(
          "automation.enable", { id: "job-1" }, 20_000,
        );
        await user.click(within(detail).getByRole("button", { name: "More actions" }));
        expect(screen.getByRole("menuitem", { name: "Disable" })).toBeVisible();
        await user.keyboard("{Escape}");
        expect(within(detail).getByRole("button", { name: "More actions" })).toHaveFocus();
        cleanup();
      }

      {
        requestMutation.mockReset();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(automationsResponse([automationJob()])));
        let failSave!: (error: Error) => void;
        requestMutation.mockImplementationOnce(() => new Promise((_, reject) => { failSave = reject; }));
        render(
          <SessionInfoPopover
            client={client}
            sessionKey="websocket:chat-1"
            token="tok"
          />,
        );

        await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
        await user.click(await screen.findByRole("button", { name: /Morning check/ }));
        await user.click(await screen.findByRole("button", { name: "Edit" }));
        const editor = await screen.findByRole("dialog", { name: "Edit task" });
        expect(screen.getAllByRole("dialog")).toHaveLength(1);
        const name = within(editor).getByRole("textbox", { name: "Name" });
        await user.clear(name);
        await user.type(name, "Edited task name");
        const save = within(editor).getByRole("button", { name: "Save" });
        await user.click(save);
        expect(save).toBeDisabled();
        await user.keyboard("{Escape}");
        expect(editor).toBeVisible();
        fireEvent.pointerDown(editor.closest("[data-dialog-backdrop]")!);
        expect(editor).toBeVisible();

        await act(async () => failSave(new Error("Could not save schedule")));
        expect(await within(editor).findByRole("alert")).toHaveTextContent("Could not save schedule");
        expect(save).toBeEnabled();
        expect(name).toHaveValue("Edited task name");
        await user.click(within(editor).getByRole("button", { name: "Cancel" }));

        expect(await screen.findByRole("dialog", { name: "Morning check" })).toBeVisible();
        expect(screen.getAllByRole("dialog")).toHaveLength(1);
        cleanup();
      }

      {
        requestMutation.mockReset();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(automationsResponse([automationJob()])));
        requestMutation.mockRejectedValueOnce(new Error("Could not delete schedule"));
        render(<ToastProvider><AutomationDeletionProvider>
          <SessionInfoPopover client={client} sessionKey="websocket:chat-1" token="tok" />
        </AutomationDeletionProvider></ToastProvider>);
        await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
        await user.click(await screen.findByRole("button", { name: /Morning check/ }));
        const detail = await screen.findByRole("dialog", { name: "Morning check" });
        await user.click(within(detail).getByRole("button", { name: "More actions" }));
        vi.useFakeTimers();
        fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
        await act(async () => { await vi.advanceTimersByTimeAsync(10); });
        expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
        expect(requestMutation).not.toHaveBeenCalled();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(screen.getByRole("alert")).toHaveTextContent("Could not delete schedule");
        expect(requestMutation).toHaveBeenCalledOnce();
        expect(requestMutation).toHaveBeenCalledWith("automation.delete", { id: "job-1" }, 20_000);
      }
    });

    it("renders Chinese localization, deferred pending labels, and local trigger details", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      {
        await setAppLanguage("zh-CN");
        render(
          <SessionInfoPopover
            client={client}
            sessionKey="websocket:chat-1"
            token="tok"
          />,
        );

        await user.click(screen.getByRole("button", { name: "本会话的自动任务" }));

        expect(await screen.findByText("自动任务")).toBeInTheDocument();
        expect(screen.getByText("Morning check")).toBeInTheDocument();
        expect(screen.getByText(/下次/)).toBeInTheDocument();
        expect(screen.queryByText("Session")).not.toBeInTheDocument();
        expect(screen.queryByText("Automations")).not.toBeInTheDocument();
        cleanup();
        await setAppLanguage("en");
      }

      {
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue(
            automationsResponse([automationJob(Date.now() - 1000, { pending: true })]),
          ),
        );

        render(
          <SessionInfoPopover
            client={client}
            sessionKey="websocket:chat-1"
            token="tok"
          />,
        );

        await user.click(screen.getByRole("button", { name: "Automations for this chat" }));

        expect(await screen.findByText("Runs shortly")).toBeInTheDocument();
        expect(screen.queryByText(/ago/i)).not.toBeInTheDocument();
        cleanup();
      }

      {
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue(
            automationsResponse([
              {
                id: "trg_123",
                name: "PR monitor",
                enabled: true,
                kind: "local_trigger",
                schedule: { kind: "local" },
                payload: {
                  kind: "local_trigger",
                  message: "Review PR #4591",
                  command: 'nanobot trigger trg_123 "message"',
                },
                state: { pending: false },
              },
            ]),
          ),
        );

        render(
          <SessionInfoPopover
            client={client}
            sessionKey="websocket:chat-1"
            token="tok"
          />,
        );

        await user.click(screen.getByRole("button", { name: "Automations for this chat" }));

        const row = await screen.findByRole("button", { name: /PR monitor/ });
        expect(screen.queryByText("Review PR #4591")).not.toBeInTheDocument();
        await user.click(row);
        await screen.findByText("Latest message");
        const detail = screen.getByRole("dialog", { name: "PR monitor" });
        expect(within(detail).getByText("Latest message")).toBeInTheDocument();
        expect(within(detail).getByText("Review PR #4591")).toBeInTheDocument();
        expect(within(detail).getByText("Command")).toBeInTheDocument();
        expect(within(detail).getByText('nanobot trigger trg_123 "message"')).toBeInTheDocument();
      }
    });

    it("refreshes while open so completed one-shot automations disappear", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn()
          .mockResolvedValueOnce(automationsResponse([automationJob(Date.now() + 1000)]))
          .mockResolvedValue(automationsResponse([])),
      );
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      render(
        <SessionInfoPopover
          client={client}
          sessionKey="websocket:chat-1"
          token="tok"
        />,
      );

      await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
      expect(await screen.findByText("Morning check")).toBeInTheDocument();

      await waitFor(
        () => {
          expect(screen.queryByText("Morning check")).not.toBeInTheDocument();
        },
        { timeout: 4500 },
      );
      expect(screen.getByText("No automations in this session yet.")).toBeInTheDocument();
    }, 8000);

    it("eagerly fetches session automation health and surfaces a failure badge before opening", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          automationsResponse([
            automationJob(Date.now() + 60_000, { last_status: "error", last_error: "Webhook timed out" }),
          ]),
        ),
      );

      const { rerender } = render(
        <SessionInfoPopover
          client={client}
          sessionKey="websocket:chat-failed"
          token="tok"
        />,
      );

      expect(await screen.findByTestId("session-info-failure-badge")).toBeInTheDocument();
      const trigger = screen.getByRole("button", { name: "Automations for this chat (needs attention)" });
      expect(trigger).toHaveAttribute("data-has-failed-automation", "true");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      vi.mocked(fetch).mockResolvedValueOnce(automationsResponse([automationJob()]));
      rerender(
        <SessionInfoPopover
          client={client}
          sessionKey="websocket:chat-healthy"
          token="tok"
        />,
      );
      await waitFor(() => {
        expect(screen.queryByTestId("session-info-failure-badge")).not.toBeInTheDocument();
      });
      expect(screen.getByRole("button", { name: "Automations for this chat" })).not.toHaveAttribute("data-has-failed-automation");
    });
  });
});
