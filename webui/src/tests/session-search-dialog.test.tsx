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
  it("windows large result sets and selects an item reached beyond the first window", () => {
    const onSelect = vi.fn();
    render(<SessionSearchDialog open sessions={Array.from({ length: 1000 }, (_, i) => session(i))}
      activeKey={null} loading={false} onOpenChange={() => {}} onSelect={onSelect} />);
    expect(within(screen.getByTestId("session-search-scroll")).getAllByRole("button").length).toBeLessThanOrEqual(24);
    const input = screen.getByRole("textbox", { name: "Search" });
    for (let i = 0; i < 40; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("websocket:chat-40");
    expect(within(screen.getByTestId("session-search-scroll")).getAllByRole("button").length).toBeLessThanOrEqual(24);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shares keyboard rotation and dismissal with the body portal without losing a draft", async () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    const viewport = Object.assign(new EventTarget(), { height: 428, offsetTop: 0, scale: 1 });
    vi.stubGlobal("visualViewport", viewport);
    const onSelect = vi.fn();
    function SearchApp() {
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
    const app = render(<SearchApp />, { container: root });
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
  });

  it("uses a compact liquid-glass command palette surface", () => {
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
  });

  it("finds loaded session handles with or without @ and selects the matching session without requests", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const onSelect = vi.fn();
    render(<SessionSearchDialog open sessions={[
      { ...session(1), handle: { id: "handle_00000000000000000000000000000001", name: "betu" } },
      { ...session(2), handle: { id: "handle_00000000000000000000000000000002", name: "mira" } },
      session(3),
    ]} activeKey={null} loading={false} onOpenChange={() => {}} onSelect={onSelect} />);
    const input = screen.getByRole("textbox", { name: "Search" });
    for (const query of ["@betu", "betu", "@BETU", "@be", "etu"]) {
      fireEvent.change(input, { target: { value: query } });
      await waitForSearch();
      expect(within(screen.getByTestId("session-search-scroll")).getAllByRole("button")).toHaveLength(1);
      expect(screen.getByText("Chat 1")).toBeInTheDocument();
    }
    fireEvent.change(input, { target: { value: "@mira" } });
    await waitForSearch();
    expect(within(screen.getByTestId("session-search-scroll")).getAllByRole("button")).toHaveLength(1);
    expect(screen.getByText("Chat 2")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("websocket:chat-2");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("finds cached body substrings with a bounded preview and no data requests", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const cache = new ThreadMessageCache(() => false);
    const body: UIMessage = {
      id: "answer", role: "assistant", createdAt: 1,
      content: `${"Earlier content. ".repeat(1000)}权限配置 Full Access 25% session_history.py`,
    };
    cache.set("chat-1", new ThreadTranscript([body]).save());
    const onSelect = vi.fn();
    render(<SessionSearchDialog open sessions={[session(1), session(2)]}
      activeKey={null} loading={false} messageCache={cache}
      onOpenChange={() => {}} onSelect={onSelect} />);
    expect(screen.getByPlaceholderText(/in:project/i)).toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "Search" });
    for (const query of ["权限", "full access", "25%", "session_history.py"]) {
      fireEvent.change(input, { target: { value: query } });
      await waitForSearch();
      expect(screen.getByText("Chat 1")).toBeInTheDocument();
      expect(screen.queryByText("Chat 2")).not.toBeInTheDocument();
      expect(screen.getByText((_, node) => node?.tagName === "SPAN" && !!node.textContent?.includes("权限配置 Full Access")).textContent!.length).toBeLessThanOrEqual(162);
    }
    fireEvent.change(input, { target: { value: "uncached server content" } });
    await waitForSearch();
    expect(screen.getByText("No matching topics.")).toBeInTheDocument();
    const clear = screen.getByRole("button", { name: "Clear search" });
    expect(within(screen.getByTestId("session-search-scroll")).queryByRole("button")).toBeNull();
    await user.tab();
    expect(clear).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    expect(screen.getByText("Chat 2")).toBeVisible();
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "权限" } });
    await waitForSearch();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("websocket:chat-1");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("searches and previews the same loaded receipt in its original language", async () => {
    const cache = new ThreadMessageCache(() => false);
    cache.setLoadedMessages("chat-1", [[{
      id: "answer", role: "assistant", createdAt: 1, renderAs: "text", content: "Model preset `typo` not found.",
      sideChannel: true,
    }]]);
    render(<SessionSearchDialog open sessions={[session(1)]} activeKey={null} loading={false}
      messageCache={cache} onOpenChange={() => {}} onSelect={() => {}} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "typo" } });
    await waitForSearch();
    expect(screen.getByText((_, node) => node?.tagName === "SPAN" && node.textContent === "Model preset `typo` not found.")).toBeVisible();
    await act(() => setAppLanguage("zh-CN"));
    expect(screen.getByText((_, node) => node?.tagName === "SPAN" && node.textContent === "Model preset `typo` not found.")).toBeVisible();
    fireEvent.change(input, { target: { value: "找不到模型预设" } });
    await waitForSearch();
    expect(screen.queryByText("Chat 1")).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "not found" } });
    await waitForSearch();
    expect(screen.getByText("Chat 1")).toBeVisible();
  });

  it("updates an open query for streamed messages and cache eviction without duplicate sessions", async () => {
    const cache = new ThreadMessageCache(() => false, 100_000, 1);
    const body = (content: string): UIMessage => ({ id: "answer", role: "assistant", content, createdAt: 1 });
    cache.set("chat-1", new ThreadTranscript([body("Cached needle")]).save());
    render(<SessionSearchDialog open sessions={[session(1), session(2)]}
      activeKey={null} loading={false} messageCache={cache}
      onOpenChange={() => {}} onSelect={() => {}} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Search" }), { target: { value: "needle" } });
    await waitForSearch();
    expect(screen.getByText("Chat 1")).toBeInTheDocument();
    act(() => cache.setLoadedMessages("chat-2", [[body("Streaming needle"), body("Another needle")]]));
    expect(screen.getAllByText("Chat 2")).toHaveLength(1);
    act(() => cache.set("chat-2", new ThreadTranscript([body("Streaming needle")]).save()));
    expect(screen.queryByText("Chat 1")).not.toBeInTheDocument();
    act(() => cache.setLoadedMessages("chat-2", [[body("Replacement answer")]]));
    expect(screen.queryByText("Chat 2")).not.toBeInTheDocument();
  });

  it("returns focus on Escape and selects the next result when arrowing from a tabbed row", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    function SearchApp() {
      const [open, setOpen] = useState(false);
      return <>
        <button onClick={() => setOpen(true)}>Find sessions</button>
        <SessionSearchDialog open={open} sessions={[session(1), session(2)]} activeKey={null}
          loading={false} onOpenChange={setOpen} onSelect={onSelect} />
      </>;
    }
    render(<SearchApp />);
    const trigger = screen.getByRole("button", { name: "Find sessions" });
    await user.click(trigger);
    expect(screen.getByRole("textbox")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    await user.click(trigger);
    await user.tab();
    expect(screen.getByRole("button", { name: /Chat 1/ })).toHaveFocus();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onSelect).toHaveBeenCalledWith("websocket:chat-2");
  });

  it("keeps keyboard navigation scrollable through long result lists", () => {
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

    const input = screen.getByRole("textbox", { name: "Search" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });

    expect(scrollIntoView).toHaveBeenCalledWith({
      block: "nearest",
      inline: "nearest",
    });
  });

  it("filters sessions with in:project and is:status search syntax", async () => {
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
});
