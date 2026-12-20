import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { PromptNavigator } from "@/components/thread/PromptNavigator";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { mockBrowserFocus } from "./browser-focus";

let restoreBrowserFocus: () => void;
beforeEach(() => {
  restoreBrowserFocus = mockBrowserFocus();
});

afterEach(() => restoreBrowserFocus());

it("opens Ctrl+F only in the active pane and selects a filtered message with Enter", async () => {
  const user = userEvent.setup();
  const jump = vi.fn();
  const props = { messages: [{ id: "one", role: "user" as const, content: "alpha", createdAt: 1 }], onJumpToPrompt: jump };
  const view = render(<PromptNavigator {...props} shortcutEnabled={false} />);
  fireEvent.keyDown(window, { key: "f", ctrlKey: true });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  view.rerender(<PromptNavigator {...props} shortcutEnabled />);
  fireEvent.keyDown(window, { key: "f", ctrlKey: true });
  const input = await screen.findByRole("combobox", { name: "Search messages" });
  await waitFor(() => expect(input).toHaveFocus());
  await user.keyboard("alpha{Enter}");
  expect(jump).toHaveBeenCalledWith("one");
});

it("searches full message bodies without duplicating prompts or including activity", async () => {
  const user = userEvent.setup();
  const jump = vi.fn();
  render(<PromptNavigator messages={[
    { id: "one", role: "user", content: `${"Details ".repeat(50)}Mount`, createdAt: 1 },
    { id: "trace", role: "assistant", kind: "trace", content: "mount command", createdAt: 2 },
    { id: "two", role: "assistant", content: "Mount with FUSE", createdAt: 3 },
  ]} onJumpToPrompt={jump} />);
  await user.click(screen.getByRole("button", { name: "Message navigation" }));
  expect(screen.getAllByRole("option")).toHaveLength(1);
  await user.keyboard("mount");
  await screen.findByText("Results: 2");
  expect(screen.getAllByText("Mount", { selector: "mark" })).toHaveLength(2);
  await user.keyboard("{ArrowDown}{Enter}");
  expect(jump).toHaveBeenCalledWith("one");
});

it("shows each message once across overlapping search pages, newest first", async () => {
  const user = userEvent.setup();
  const jump = vi.fn();
  const shared = { chatId: "one", messageId: "shared", preview: "Mount path", cursor: "c", generation: "g" };
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ matches: [shared], messageCursor: "next" }))
    .mockResolvedValueOnce(Response.json({ matches: [shared, { ...shared, messageId: "answer", preview: "Mount drive" }] })));
  try {
    render(<PromptNavigator chatId="one" getToken={() => "token"} messages={[
      { id: "shared", role: "user", content: "Mount path", createdAt: 3 },
    ]} onJumpToPrompt={vi.fn()} onJumpToMessage={jump} />);
    await user.click(screen.getByRole("button", { name: "Message navigation" }));
    await user.keyboard("mount");
    await user.click(await screen.findByRole("button", { name: "More" }));
    await screen.findByText("Results: 2");
    expect(screen.getByRole("option", { name: "Jump to message: Mount drive" })).toBeVisible();
    await user.keyboard("{Enter}");
    expect(jump).toHaveBeenCalledWith(shared);
  } finally { vi.unstubAllGlobals(); }
});

it("does not rescan stale saved bodies when the gateway finds no match", async () => {
  const user = userEvent.setup();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ matches: [] })));
  try {
    render(<PromptNavigator chatId="one" getToken={() => "token"} messages={[
      { id: "saved", role: "assistant", content: "FUSE from an earlier revision", createdAt: 1 },
      { id: "latest", role: "assistant", content: "FUSE live", isStreaming: true, createdAt: 2 },
    ]} onJumpToPrompt={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Message navigation" }));
    await user.keyboard("fuse");
    await screen.findByText("Results: 1");
    expect(screen.getByRole("option")).toHaveAccessibleName("Jump to message: FUSE live");
  } finally { vi.unstubAllGlobals(); }
});

it("continues an empty search slice, merges live output once and cancels the old query", async () => {
  const user = userEvent.setup();
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ matches: [], messageCursor: "next" }))
    .mockResolvedValueOnce(Response.json({ matches: [
      { chatId: "one", messageId: "reply", preview: "FUSE answer", cursor: "c", generation: "g" },
    ] }))
    .mockImplementationOnce(() => new Promise(() => {}));
  vi.stubGlobal("fetch", fetch);
  try {
    render(<PromptNavigator chatId="one" getToken={() => "token"} messages={[
      { id: "reply", role: "assistant", content: "FUSE answer", isStreaming: true, createdAt: 1 },
    ]} onJumpToPrompt={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Message navigation" }));
    await user.keyboard("fuse");
    await screen.findByText("Results: 1");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.getAllByRole("option")).toHaveLength(1);
    await user.keyboard("xyz");
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    await user.keyboard("{Escape}");
    expect(fetch.mock.calls[2][1]?.signal?.aborted).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});

it("keeps a long searchable index windowed and keyboard-reachable", async () => {
  const user = userEvent.setup();
  const jump = vi.fn();
  render(<PromptNavigator messages={Array.from({ length: 2000 }, (_, index) => ({
    id: String(index), role: "user", content: `Question ${index}`, createdAt: index + 1,
  }))} onJumpToPrompt={jump} />);
  await user.click(screen.getByRole("button", { name: "Message navigation" }));
  expect(screen.getAllByRole("option", { name: /Jump to message:/ }).length).toBeLessThan(25);
  await user.tab();
  await user.keyboard("{End}");
  await waitFor(() => expect(screen.getByRole("option", { name: "Jump to message: Question 1999" })).toHaveFocus());
  await user.keyboard("{Enter}");
  expect(jump).toHaveBeenCalledWith("1999");
});

it("lets users type into prompt search immediately after opening it", async () => {
  const user = userEvent.setup();
  const onJumpToPrompt = vi.fn();
  render(<PromptNavigator messages={[
    { id: "one", role: "user", content: "alpha", createdAt: Date.parse("2026-09-21T00:00:00Z") },
    { id: "two", role: "user", content: "beta", createdAt: Date.parse("2026-09-21T00:01:00Z") },
  ]} onJumpToPrompt={onJumpToPrompt} />);

  await user.tab();
  expect(screen.getByRole("button", { name: "Message navigation" })).toHaveFocus();
  await user.keyboard("{Enter}");
  const search = await screen.findByRole("combobox", { name: "Search messages" });
  await waitFor(() => expect(search).toHaveFocus());
  await user.keyboard("beta");
  expect(search).toHaveValue("beta");
  await waitFor(() => expect(screen.queryByRole("option", { name: "Jump to message: alpha" })).not.toBeInTheDocument());

  await user.tab();
  expect(screen.getByRole("option", { name: "Jump to message: beta" })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(onJumpToPrompt).toHaveBeenCalledWith("two");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});


it("keeps an unknown recovered time blank while the prompt remains navigable", async () => {
  const user = userEvent.setup();
  const onJumpToPrompt = vi.fn();
  render(<PromptNavigator messages={[
    { id: "undated", role: "user", content: "Undated recovered input", createdAt: 0 },
  ]} onJumpToPrompt={onJumpToPrompt} />);
  await user.click(screen.getByRole("button", { name: "Message navigation" }));
  const prompt = screen.getByRole("option", { name: "Jump to message: Undated recovered input" });
  expect(prompt.textContent).toBe("Undated recovered input");
  await user.click(prompt);
  expect(onJumpToPrompt).toHaveBeenCalledWith("undated");
});

it("defers Ctrl+F to an open popover but not to its exit animation", async () => {
  render(<>
    <style>{`.test-popover[data-state="open"] { animation-name: enter; }
      .test-popover[data-state="closed"] { animation-name: exit; }`}</style>
    <Popover>
      <PopoverTrigger>Model options</PopoverTrigger>
      <PopoverContent aria-label="Model options" className="test-popover"><button>Choose model</button></PopoverContent>
    </Popover>
    <PromptNavigator messages={[{ id: "one", role: "user", content: "alpha", createdAt: 1 }]} onJumpToPrompt={vi.fn()} />
  </>);
  fireEvent.click(screen.getByRole("button", { name: "Model options" }));
  const popover = screen.getByRole("dialog", { name: "Model options" });
  const option = screen.getByRole("button", { name: "Choose model" });
  fireEvent.keyDown(option, { key: "f", ctrlKey: true });
  expect(screen.queryByRole("combobox", { name: "Search messages" })).not.toBeInTheDocument();

  fireEvent.keyDown(option, { key: "Escape" });
  expect(popover).toHaveAttribute("data-state", "closed");
  expect(popover).toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole("button", { name: "Model options" }), { key: "f", ctrlKey: true });
  expect(screen.getByRole("combobox", { name: "Search messages" })).toBeInTheDocument();
});

it("returns shortcut-opened search to the interrupted editor", async () => {
  const user = userEvent.setup();
  render(<><input aria-label="Draft" /><PromptNavigator messages={[
    { id: "one", role: "user", content: "alpha", createdAt: 1 },
  ]} onJumpToPrompt={vi.fn()} /></>);
  const editor = screen.getByRole("textbox", { name: "Draft" });
  await user.click(editor);
  await user.keyboard("{Control>}f{/Control}");
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Search messages" })).toHaveFocus());
  await user.keyboard("{Escape}");
  await waitFor(() => expect(editor).toHaveFocus());
});
it("waits for committed IME text, marks matches, and offers a focused recovery", async () => {
  const user = userEvent.setup();
  const jump = vi.fn();
  render(<PromptNavigator messages={[{ id: "one", role: "user", content: `${"Early words ".repeat(9)}beta`, createdAt: 1 }]} onJumpToPrompt={jump} />);
  await user.click(screen.getByRole("button", { name: "Message navigation" }));
  const input = screen.getByRole("combobox", { name: "Search messages" });
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "SearchMark" } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(jump).not.toHaveBeenCalled();
  expect(screen.getByRole("option", { name: /Jump to message:/ })).toBeVisible();
  fireEvent.compositionEnd(input);
  expect(await screen.findByText("No matching messages")).toBeVisible();
  await user.tab();
  expect(screen.getByRole("button", { name: "Clear search" })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(input).toHaveValue("");
  expect(input).toHaveFocus();
  await user.type(input, "BETA");
  expect(await screen.findByText("beta", { selector: "mark" })).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("Results: 1");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("scrolls only when highlighted option leaves bounds, keeps a single synced highlight, and exposes combobox ARIA", async () => {
  const user = userEvent.setup();
  render(<PromptNavigator messages={Array.from({ length: 10 }, (_, index) => ({
    id: `m-${index}`, role: "user", content: `Prompt item ${index}`, createdAt: index + 1,
  }))} onJumpToPrompt={vi.fn()} />);
  await user.click(screen.getByRole("button", { name: "Message navigation" }));
  const input = screen.getByRole("combobox", { name: "Search messages" });
  const listbox = screen.getByRole("listbox", { name: "My messages" });
  expect(input).toHaveAttribute("aria-controls", listbox.id);
  expect(input).toHaveAttribute("aria-expanded", "true");
  listbox.style.paddingTop = "0px";
  listbox.style.paddingBottom = "0px";
  Object.defineProperty(listbox, "clientHeight", { configurable: true, value: 256 });
  Object.defineProperty(listbox, "scrollTop", { configurable: true, writable: true, value: 0 });

  await user.keyboard("{ArrowDown}");
  expect(listbox.scrollTop).toBe(0);
  const second = screen.getByRole("option", { name: "Jump to message: Prompt item 1" });
  expect(input).toHaveAttribute("aria-activedescendant", second.id);
  expect(second).toHaveAttribute("aria-selected", "true");

  // Moving focus into the list via Tab syncs highlight so only one row is selected.
  await user.tab();
  const first = screen.getByRole("option", { name: "Jump to message: Prompt item 0" });
  expect(first).toHaveFocus();
  expect(first).toHaveAttribute("aria-selected", "true");
  expect(second).toHaveAttribute("aria-selected", "false");
  expect(first).toHaveClass("focus-visible:ring-2");

  // Moving past the 4-row visible viewport scrolls minimally rather than snapping to top.
  for (let step = 0; step < 4; step += 1) {
    await user.keyboard("{ArrowDown}");
    const targetOption = screen.getByRole("option", { name: `Jump to message: Prompt item ${step + 1}` });
    await waitFor(() => expect(targetOption).toHaveFocus());
    if (step < 3) expect(listbox.scrollTop).toBe(0);
  }
  expect(listbox.scrollTop).toBe(64);
});
