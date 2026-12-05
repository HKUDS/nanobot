import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { ActiveDialoguesPanel, type ActiveDialoguesPanelProps } from "@/components/session/ActiveDialoguesPanel";
import { SidebarPanel } from "@/components/ui/sidebar-panel";
import i18n from "@/i18n";

const label = (key: string) => i18n.t(`chat.activePanel.${key}`);
const button = (name: string) => screen.getByRole("button", { name });
const trigger = () => screen.getByTestId("live-pulse-trigger");
const panel = () => screen.getByRole("region", { name: label("title") });
const queryPanel = () => screen.queryByRole("region", { name: label("title") });
function setViewport(width: number, height = 800) {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("innerHeight", height);
}
function props(): ActiveDialoguesPanelProps {
  return { items: [{ key: "a", title: "Report", reason: "running" }, { key: "b", title: "Review", reason: "queued" }],
    mobile: false, onSelectSession: vi.fn(), onOpenOverview: vi.fn() };
}
async function pin(user: ReturnType<typeof userEvent.setup>) {
  await user.click(trigger());
  await user.click(button(label("pin")));
  await waitFor(() => expect(button(label("move"))).toHaveFocus());
}
afterEach(() => { cleanup(); localStorage.removeItem("nanobot-webui.active-dialogues-panel"); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("starts unpinned on desktop, offers keyboard navigation without trapping focus, and dismisses after selection or Escape", async () => {
  const user = userEvent.setup();
  const p = props();
  setViewport(1440);
  render(<><ActiveDialoguesPanel {...p} /><button onClick={p.onOpenOverview}>Outside</button></>);
  expect(queryPanel()).toBeNull();
  await user.tab();
  expect(trigger()).toHaveFocus();
  await user.keyboard("{Enter}");
  const dialog = screen.getByRole("dialog", { name: label("title") });
  expect(within(dialog).getByRole("img", { name: label("queued") })).toBeVisible();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(trigger()).toHaveFocus());
  await user.click(trigger());
  await user.click(button("Outside"));
  expect(p.onOpenOverview).toHaveBeenCalledOnce();
  expect(trigger()).toHaveAttribute("aria-expanded", "false");
  await user.click(trigger());
  await user.click(screen.getByRole("button", { name: /Review/ }));
  expect(p.onSelectSession).toHaveBeenCalledWith("b");
  expect(trigger()).toHaveAttribute("aria-expanded", "false");
});

it("keeps pinned rows and scroll position stable as activity changes, and survives an empty list", async () => {
  const user = userEvent.setup();
  const p = props();
  setViewport(1440);
  const view = render(<ActiveDialoguesPanel {...p} />);
  await pin(user);
  const list = within(panel()).getByRole("list");
  list.scrollTop = 35;
  const review = within(list).getByRole("button", { name: /Review/ });
  act(() => review.focus());
  view.rerender(<ActiveDialoguesPanel {...p} items={[
    { ...p.items[0], reason: "recovery", handle: { id: "h1", name: "sita" }, projectName: "nanobot" },
    { ...p.items[1], reason: "updated", handle: { id: "h2", name: "noli" }, projectName: "my-website" },
    { key: "c", title: "New", reason: "recent" },
  ]} />);
  const report = within(list).getByRole("button", { name: /Report/ });
  const newer = within(list).getByRole("button", { name: /^New$/ });
  expect(within(list).getAllByRole("button")).toEqual([report, review, newer]);
  expect(review).toHaveFocus();
  expect(within(report).getByRole("img", { name: label("recovery") })).toBeVisible();
  expect(within(review).getByRole("img", { name: label("updated") })).toBeVisible();
  expect(within(newer).queryByRole("img")).toBeNull();
  expect(review).toHaveTextContent("@noli");
  expect(review).toHaveTextContent("my-website");
  expect(list.scrollTop).toBe(35);
  await user.click(review);
  expect(p.onSelectSession).toHaveBeenCalledWith("b");
  view.rerender(<ActiveDialoguesPanel {...p} items={[]} />);
  expect(within(panel()).getByText(label("empty"))).toBeVisible();
  await user.click(button(i18n.t("common.viewAll")));
  expect(p.onOpenOverview).toHaveBeenCalledOnce();
  expect(panel()).toBeVisible();
});

it("moves with captured pointer or arrow keys, clamps to panel dimensions, and restores preferences", async () => {
  const user = userEvent.setup();
  const p = props();
  setViewport(1500, 600);
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    if (this.getAttribute("role") === "dialog") return new DOMRect(1180, 60, 272, 200);
    return this.tagName === "SECTION" ? new DOMRect(0, 0, 272, 200) : originalRect.call(this);
  });
  const view = render(<ActiveDialoguesPanel {...p} />);
  await pin(user);
  expect(panel()).toHaveStyle({ left: "1180px", top: "60px" });
  const grip = button(label("move"));
  const x = parseFloat(panel().style.left), y = parseFloat(panel().style.top);
  fireEvent.pointerDown(grip, { pointerId: 1, button: 0, clientX: x + 10, clientY: y + 10 });
  fireEvent.pointerMove(grip, { pointerId: 1, clientX: 1120, clientY: 188 });
  expect(panel()).toHaveStyle({ left: "1110px", top: "178px" });
  fireEvent.pointerUp(grip, { pointerId: 1, clientX: 1120, clientY: 188 });
  await user.keyboard("{ArrowRight}{ArrowDown}");
  expect(panel()).toHaveStyle({ left: "1118px", top: "186px" });
  setViewport(1360, 360);
  fireEvent(window, new Event("resize"));
  expect(panel()).toHaveStyle({ left: "1080px", top: "152px" });
  view.unmount();
  const restored = render(<ActiveDialoguesPanel {...p} />);
  expect(panel()).toHaveStyle({ left: "1080px", top: "152px" });
  setViewport(1500, 600);
  fireEvent(window, new Event("resize"));
  expect(panel()).toHaveStyle({ left: "1118px", top: "186px" });
  await user.click(button(label("unpin")));
  expect(trigger()).toHaveFocus();
  await user.click(trigger());
  await user.click(button(label("pin")));
  expect(panel()).toHaveStyle({ left: "1118px", top: "186px" });
  const titleBar = within(panel()).getByText(label("title"));
  fireEvent.pointerDown(titleBar, { pointerId: 2, button: 0, clientX: 1120, clientY: 200 });
  fireEvent.pointerMove(titleBar, { pointerId: 2, clientX: 1140, clientY: 210 });
  fireEvent.pointerUp(titleBar, { pointerId: 2, clientX: 1140, clientY: 210 });
  expect(panel()).toHaveStyle({ left: "1138px", top: "196px" });
  await user.click(button(label("unpin")));
  restored.unmount();
  const unpinned = render(<ActiveDialoguesPanel {...p} items={[]} />);
  unpinned.rerender(<ActiveDialoguesPanel {...p} />);
  await user.click(trigger());
  expect(button(label("pin"))).toBeVisible();
});

it("distinguishes the active pane from other visible panes and omits View all when onOpenOverview is omitted", async () => {
  const user = userEvent.setup();
  const p = props();
  setViewport(1440);
  render(
    <ActiveDialoguesPanel
      {...p}
      items={[...p.items, { key: "c", title: "Background", reason: "recent" }]}
      activeKey="a"
      visibleKeys={new Set(["a", "b"])}
      onOpenOverview={undefined}
    />,
  );
  await user.click(trigger());
  const dialog = screen.getByRole("dialog", { name: label("title") });
  const activeRow = within(dialog).getByRole("button", { name: /Report/ });
  const visibleRow = within(dialog).getByRole("button", { name: /Review/ });
  const backgroundRow = within(dialog).getByRole("button", { name: /Background/ });
  expect(activeRow).toHaveAttribute("aria-current", "page");
  expect(activeRow).toHaveAttribute("data-pane-state", "active");
  expect(activeRow).toHaveClass("bg-foreground/[0.06]");
  expect(visibleRow).not.toHaveAttribute("aria-current");
  expect(visibleRow).toHaveAttribute("data-pane-state", "visible");
  expect(visibleRow).not.toHaveClass("bg-foreground/[0.06]");
  expect(backgroundRow).not.toHaveAttribute("aria-current");
  expect(backgroundRow).not.toHaveAttribute("data-pane-state");
  expect(within(dialog).queryByRole("button", { name: i18n.t("common.viewAll") })).toBeNull();
});

it("retreats a pinned panel on non-chat views, narrow viewports, open right drawers, and mobile without erasing the desktop pin", async () => {
  const user = userEvent.setup();
  const p = props();
  setViewport(1440);
  const view = render(<><ActiveDialoguesPanel {...p} /><SidebarPanel open={false} width={420} aria-label="Context" /></>);
  await pin(user);
  expect(panel()).toBeVisible();

  // Non-chat surface (Overview / Settings / Apps / Automations / Remote) retreats to top-bar capsule.
  view.rerender(<><ActiveDialoguesPanel {...p} allowPin={false} /><SidebarPanel open={false} width={420} aria-label="Context" /></>);
  expect(queryPanel()).toBeNull();
  await user.click(trigger());
  expect(within(screen.getByRole("dialog", { name: label("title") })).queryByRole("button", { name: label("pin") })).toBeNull();
  await user.keyboard("{Escape}");

  // Returning to chat restores the saved pin.
  view.rerender(<><ActiveDialoguesPanel {...p} allowPin /><SidebarPanel open={false} width={420} aria-label="Context" /></>);
  expect(panel()).toBeVisible();

  // Narrow desktop (<1360px) retreats to top-bar capsule without erasing the saved pin.
  setViewport(1200);
  fireEvent(window, new Event("resize"));
  expect(queryPanel()).toBeNull();
  await user.click(trigger());
  expect(within(screen.getByRole("dialog", { name: label("title") })).queryByRole("button", { name: label("pin") })).toBeNull();
  await user.keyboard("{Escape}");
  setViewport(1440);
  fireEvent(window, new Event("resize"));
  expect(panel()).toBeVisible();

  // Opening a right drawer (ContextInspector / PreviewPane) retreats the pinned panel and restores on close.
  view.rerender(<><ActiveDialoguesPanel {...p} allowPin /><SidebarPanel open width={420} aria-label="Context" /></>);
  expect(queryPanel()).toBeNull();
  expect(trigger()).toBeVisible();
  view.rerender(<><ActiveDialoguesPanel {...p} allowPin /><SidebarPanel open={false} width={420} aria-label="Context" /></>);
  expect(panel()).toBeVisible();

  // Mobile uses a transient bottom sheet without erasing the desktop pin.
  view.rerender(<><ActiveDialoguesPanel {...p} mobile /><SidebarPanel open={false} width={420} aria-label="Context" /></>);
  await user.click(trigger());
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).queryByRole("button", { name: label("pin") })).toBeNull();
  expect(screen.queryByRole("button", { name: label("move") })).toBeNull();
  await user.click(button(i18n.t("common.viewAll")));
  expect(p.onOpenOverview).toHaveBeenCalledOnce();
  expect(trigger()).toHaveAttribute("aria-expanded", "false");
  view.rerender(<><ActiveDialoguesPanel {...p} /><SidebarPanel open={false} width={420} aria-label="Context" /></>);
  expect(within(panel()).getByRole("button", { name: label("move") })).toBeVisible();
});
