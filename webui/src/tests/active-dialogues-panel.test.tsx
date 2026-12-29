import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { ActiveDialoguesPanel, type ActiveDialoguesPanelProps } from "@/components/session/ActiveDialoguesPanel";
import { SidebarPanel } from "@/components/ui/sidebar-panel";
import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
import i18n from "@/i18n";

const label = (key: string, options?: Record<string, unknown>) => i18n.t(`chat.activePanel.${key}`, options);
const topicsLabel = () => i18n.t("chat.groups.all");
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const trigger = () => screen.getByTestId("live-pulse-trigger");
const panel = () => screen.getByRole("region", { name: label("title") });
const queryPanel = () => screen.queryByRole("region", { name: label("title") });
const groupTrigger = () => screen.getByTestId("active-dialogues-group-trigger");
const filterTrigger = () => screen.getByTestId("active-dialogues-filter-trigger");

function preferPopover() {
  localStorage.setItem("nanobot-webui.active-dialogues-panel", JSON.stringify({ pinned: false }));
}
function setViewport(width: number, height = 800) {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("innerHeight", height);
}
function props(): ActiveDialoguesPanelProps {
  return {
    items: [
      { key: "a", title: "Report", reason: "running" },
      { key: "b", title: "Review", reason: "queued" },
    ],
    mobile: false,
    onSelectSession: vi.fn(),
    onOpenOverview: vi.fn(),
  };
}
async function pin(user: ReturnType<typeof userEvent.setup>) {
  await user.click(trigger());
  await user.click(button(label("pin")));
  await waitFor(() => expect(button(label("move"))).toHaveFocus());
}
async function chooseGroupBy(user: ReturnType<typeof userEvent.setup>, option: string) {
  await user.click(groupTrigger());
  await user.click(within(screen.getByTestId("active-dialogues-group-menu")).getByRole("menuitemradio", { name: option }));
}
async function toggleFilter(user: ReturnType<typeof userEvent.setup>, group: string, option: string | RegExp) {
  const menu = screen.getByTestId("active-dialogues-filter-menu");
  await user.click(within(within(menu).getByRole("group", { name: group })).getByRole("checkbox", { name: option }));
}
afterEach(() => {
  cleanup();
  localStorage.removeItem("nanobot-webui.active-dialogues-panel");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("offers keyboard navigation without trapping focus and dismisses after selection or Escape", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const p = props();
  preferPopover();
  render(<><ActiveDialoguesPanel {...p} /><button onClick={p.onOpenOverview}>Outside</button></>);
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
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const p = props();
  preferPopover();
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

it("uses the latest bottom-edge visibility when the browser delivers changes together", () => {
  let notify!: (...visibility: boolean[]) => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      notify = (...visibility) => callback(visibility.map(isIntersecting => ({ isIntersecting })));
    }
    observe() {}
    disconnect() {}
  });
  setViewport(1440);
  render(<ActiveDialoguesPanel {...props()} />);
  const list = within(panel()).getByRole("list");
  notify(true, false);
  expect(list).toHaveAttribute("data-more-below");
  notify(false, true);
  expect(list).not.toHaveAttribute("data-more-below");
});

it("groups by project or status via cascading submenus, preserves identical titles, and remembers grouping", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const select = vi.fn();
  const items: readonly ActiveDialogue[] = [
    { key: "core", title: "Release checks", projectKey: "/core", projectName: "Core", reason: "running" },
    { key: "desk", title: "Release checks", projectKey: "/desktop", projectName: "Desktop", reason: "updated" },
    { key: "note", title: "A note", reason: "viewed" },
  ];
  preferPopover();
  const picker = <ActiveDialoguesPanel items={items} activeKey="core" onSelectSession={select} mobile={false} />;
  const mounted = render(picker);
  await user.click(trigger());
  const dialog = screen.getByRole("dialog", { name: label("title") });
  const view = within(dialog);

  expect(groupTrigger()).toHaveAttribute("aria-label", label("groupBy"));
  expect(groupTrigger()).not.toHaveAttribute("data-active");
  expect(view.queryByRole("textbox")).not.toBeInTheDocument();
  expect(within(view.getByRole("list")).getAllByRole("button")).toHaveLength(3);

  await user.click(groupTrigger());
  const groupMenu = screen.getByTestId("active-dialogues-group-menu");
  expect(within(groupMenu).getByRole("menuitemradio", { name: label("groupNone") })).toHaveAttribute("aria-checked", "true");
  await user.click(within(groupMenu).getByRole("menuitemradio", { name: label("groupByProject") }));

  expect(groupTrigger()).toHaveAttribute("data-active", "true");
  expect(groupTrigger()).toHaveAttribute("aria-label", label("groupByActive", { dimension: label("groupByProject") }));
  expect(view.getByRole("button", { name: /Core 1/ })).toBeVisible();
  expect(view.getByRole("button", { name: /Desktop 1/ })).toBeVisible();
  expect(view.getByRole("button", { name: `${topicsLabel()} 1` })).toBeVisible();

  const desktopRow = view.getByRole("button", { name: /Desktop 1/ });
  desktopRow.focus();
  await user.keyboard("{ArrowRight}");
  const desktopMenu = screen.getByTestId("active-dialogue-dimension-menu-project:/desktop");
  expect(within(desktopMenu).getByRole("button", { name: /Release checks/ })).toHaveFocus();
  await user.keyboard("{ArrowLeft}");
  expect(screen.queryByTestId("active-dialogue-dimension-menu-project:/desktop")).toBeNull();
  expect(desktopRow).toHaveFocus();

  await user.click(desktopRow);
  await user.click(within(screen.getByTestId("active-dialogue-dimension-menu-project:/desktop")).getByRole("button", { name: /Release checks/ }));
  expect(select).toHaveBeenCalledWith("desk");

  mounted.unmount();
  render(picker);
  await user.click(trigger());
  expect(groupTrigger()).toHaveAttribute("data-group-by", "project");
  expect(screen.getByRole("button", { name: /Desktop 1/ })).toBeVisible();

  await chooseGroupBy(user, label("groupByStatus"));
  for (const status of ["running", "updated", "viewed"] as const) {
    expect(screen.getByRole("button", { name: new RegExp(`${label(status)} 1`) })).toBeVisible();
  }
});

it.each([false, true])("keeps the Topics group even without any named projects (mobile=%s)", async (mobile) => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const p = props();
  localStorage.setItem("nanobot-webui.active-dialogues-panel", JSON.stringify({ pinned: false, groupBy: "project" }));
  const view = render(<ActiveDialoguesPanel {...p} mobile={mobile} />);
  await user.click(trigger());
  const dialog = within(screen.getByRole("dialog", { name: label("title") }));
  const list = within(dialog.getByRole("list"));
  expect(list.getAllByRole("button")).toEqual([list.getByRole("button", { name: `${topicsLabel()} 2` })]);
  expect(groupTrigger()).toHaveAttribute("data-group-by", "project");

  const projectItem: ActiveDialogue = { key: "release", title: "Release", reason: "recent", projectName: "Core" };
  view.rerender(<ActiveDialoguesPanel {...p} items={[...p.items, projectItem]} mobile={mobile} />);
  expect(list.getByRole("button", { name: /Core 1/ })).toBeVisible();
  const topics = list.getByRole("button", { name: `${topicsLabel()} 2` });
  await user.click(topics);

  view.rerender(<ActiveDialoguesPanel {...p} mobile={mobile} />);
  const topicList = mobile ? dialog.getByRole("list", { name: topicsLabel() }) : screen.getByTestId("active-dialogue-dimension-menu-project:");
  await user.click(within(topicList).getByRole("button", { name: /Review/ }));
  expect(p.onSelectSession).toHaveBeenCalledWith("b");
});

it.each([false, true])("distinguishes project activity from Topics attention (mobile=%s)", async (mobile) => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const items: readonly ActiveDialogue[] = [
    { key: "u1", title: "Finished task", projectKey: "/nanobot", projectName: "nanobot", reason: "updated" },
    { key: "u2", title: "Still running", projectKey: "/nanobot", projectName: "nanobot", reason: "running" },
    { key: "r1", title: "Stuck task", projectKey: "/recovery-proj", projectName: "recovery-proj", reason: "recovery" },
    { key: "i1", title: "Busy only", projectKey: "/busy", projectName: "busy", reason: "running" },
    { key: "i2", title: "Queued only", projectKey: "/queued", projectName: "queued", reason: "queued" },
    { key: "f1", title: "Another reply", projectKey: "/finished", projectName: "finished", reason: "updated" },
    { key: "i3", title: "Read already", projectKey: "/quiet", projectName: "quiet", reason: "recent" },
    { key: "g1", title: "General reply", reason: "updated" },
  ];
  setViewport(1440);
  const select = vi.fn();
  const view = render(<ActiveDialoguesPanel items={items} onSelectSession={select} mobile={mobile} />);
  if (mobile) await user.click(trigger());
  await chooseGroupBy(user, label("groupByProject"));

  const folderOf = (row: HTMLElement) => row.querySelector<SVGSVGElement>('svg[data-icon="folder"]')!;
  const groupRow = (project: string) => screen.getByTestId(
    `active-dialogue-${mobile ? "mobile" : "dimension"}-group-project:${project}`,
  );
  const nanobotRow = groupRow("/nanobot");
  const recoveryRow = groupRow("/recovery-proj");
  const busyRow = groupRow("/busy");
  const finishedRow = groupRow("/finished");
  const generalRow = groupRow("");

  expect(generalRow).toHaveAttribute("data-needs-attention", "true");
  const bubble = within(generalRow).getByRole("img", { name: label("recovery") }).querySelector('svg[data-icon="conversation"]');
  expect(bubble).toHaveClass("text-[#d97742]");
  expect(folderOf(generalRow)).toBeNull();
  expect(folderOf(nanobotRow)).toHaveAttribute("data-activity", "running");
  expect(folderOf(busyRow)).toHaveAttribute("data-activity", "running");
  expect(folderOf(finishedRow)).toHaveAttribute("data-activity", "updated");
  for (const row of [recoveryRow, groupRow("/queued"), groupRow("/quiet")]) {
    expect(folderOf(row)).toHaveAttribute("fill", "none");
  }

  await user.click(nanobotRow);
  expect(select).not.toHaveBeenCalled();
  const detail = mobile ? screen.getByRole("list", { name: "nanobot" })
    : screen.getByTestId("active-dialogue-dimension-menu-project:/nanobot");
  expect(detail).toBeVisible();
  if (mobile) await user.click(screen.getByTestId("active-dialogues-mobile-back"));
  else await user.keyboard("{Escape}");

  view.rerender(<ActiveDialoguesPanel items={[{ key: "g1", title: "General reply", reason: "recent" }]}
    onSelectSession={select} mobile={mobile} />);
  expect(groupRow("").querySelector('svg[data-icon="conversation"]')).toHaveClass("text-muted-foreground");
});

it("keeps project activity when a status filter hides running or unread conversations", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  setViewport(1440);
  const items: ActiveDialogue[] = [
    { key: "a", title: "Running", projectKey: "/core", projectName: "Core", reason: "running" },
    { key: "b", title: "Read", projectKey: "/core", projectName: "Core", reason: "viewed" },
    { key: "c", title: "Reply", projectKey: "/core", projectName: "Core", reason: "updated" },
  ];
  const view = render(<ActiveDialoguesPanel items={items} mobile={false} onSelectSession={vi.fn()} />);
  await chooseGroupBy(user, label("groupByProject"));
  await user.click(filterTrigger());
  await toggleFilter(user, label("status"), new RegExp(label("viewed")));
  await user.keyboard("{Escape}");
  const folder = () => screen.getByTestId("active-dialogue-dimension-group-project:/core").querySelector('svg[data-icon="folder"]');
  expect(screen.getByRole("button", { name: /Core 1/ })).toBeVisible();
  expect(folder()).toHaveAttribute("data-activity", "running");
  view.rerender(<ActiveDialoguesPanel items={items.slice(1)} mobile={false} onSelectSession={vi.fn()} />);
  expect(folder()).toHaveAttribute("data-activity", "updated");
});

it("filters independently with same-dimension union, cross-dimension intersection, and overlays on both grouping directions", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const items: readonly ActiveDialogue[] = [
    { key: "a-rec", title: "Deploy fix", projectKey: "/atlas", projectName: "Atlas", reason: "recovery" },
    { key: "a-upd", title: "Release checks", projectKey: "/atlas", projectName: "Atlas", reason: "updated" },
    { key: "a-vwd", title: "Notes", projectKey: "/atlas", projectName: "Atlas", reason: "viewed" },
    { key: "b-upd", title: "Release checks", projectKey: "/beacon", projectName: "Beacon", reason: "updated" },
    { key: "b-rec", title: "Crash triage", projectKey: "/beacon", projectName: "Beacon", reason: "recent" },
    { key: "g-vwd", title: "Inbox scratch", reason: "viewed" },
  ];
  setViewport(1440);
  render(<ActiveDialoguesPanel items={items} activeKey="a-rec" onSelectSession={vi.fn()} mobile={false} />);

  await user.click(filterTrigger());
  await toggleFilter(user, label("status"), new RegExp(label("recovery")));
  await toggleFilter(user, label("status"), new RegExp(label("updated")));
  expect(filterTrigger()).toHaveAttribute("data-active", "true");
  expect(filterTrigger()).toHaveAttribute("data-filter-count", "2");
  expect(filterTrigger()).toHaveAttribute("aria-label", label("filterActive", { count: 2 }));

  const list = within(panel()).getByRole("list");
  expect(within(list).getAllByRole("button").map(b => b.textContent)).toEqual([
    expect.stringContaining("Deploy fix"),
    expect.stringContaining("Release checks"),
    expect.stringContaining("Release checks"),
  ]);

  await toggleFilter(user, label("project"), /Beacon/);
  expect(within(list).getAllByRole("button")).toHaveLength(1);
  expect(within(list).getByRole("button", { name: /Release checks/ })).toHaveTextContent("Beacon");
  await toggleFilter(user, label("project"), new RegExp(topicsLabel()));
  expect(within(list).getAllByRole("button")).toHaveLength(1);

  await user.click(within(screen.getByTestId("active-dialogues-filter-menu")).getByRole("button", { name: label("clearFilters") }));
  await user.keyboard("{Escape}");
  await chooseGroupBy(user, label("groupByProject"));
  await user.click(filterTrigger());
  await toggleFilter(user, label("project"), new RegExp(topicsLabel()));
  expect(within(list).getAllByRole("button")).toEqual([within(list).getByRole("button", { name: `${topicsLabel()} 1` })]);
  await toggleFilter(user, label("project"), /Beacon/);
  await toggleFilter(user, label("project"), new RegExp(topicsLabel()));
  expect(within(list).getAllByRole("button")).toEqual([within(list).getByRole("button", { name: /Beacon 2/ })]);

  await user.click(within(screen.getByTestId("active-dialogues-filter-menu")).getByRole("button", { name: label("clearFilters") }));
  expect(filterTrigger()).not.toHaveAttribute("data-active");
  await toggleFilter(user, label("status"), new RegExp(label("updated")));
  await user.keyboard("{Escape}");
  expect(within(panel()).getByRole("button", { name: /Atlas 1/ })).toBeVisible();
  expect(within(panel()).getByRole("button", { name: /Beacon 1/ })).toBeVisible();
  expect(within(list).queryByRole("button", { name: new RegExp(topicsLabel()) })).toBeNull();

  await chooseGroupBy(user, label("groupByStatus"));
  await user.click(filterTrigger());
  await user.click(within(screen.getByTestId("active-dialogues-filter-menu")).getByRole("button", { name: label("clearFilters") }));
  await toggleFilter(user, label("project"), /Atlas/);
  await toggleFilter(user, label("project"), new RegExp(topicsLabel()));
  await user.keyboard("{Escape}");
  expect(within(panel()).getByRole("button", { name: new RegExp(`${label("recovery")} 1`) })).toBeVisible();
  expect(within(panel()).getByRole("button", { name: new RegExp(`${label("updated")} 1`) })).toBeVisible();
  expect(within(panel()).getByRole("button", { name: new RegExp(`${label("viewed")} 2`) })).toBeVisible();
  expect(within(panel()).queryByRole("button", { name: new RegExp(label("recent")) })).toBeNull();

  await user.click(filterTrigger());
  await toggleFilter(user, label("status"), new RegExp(label("recent")));
  await user.keyboard("{Escape}");
  expect(within(panel()).getByText(label("filteredEmpty"))).toBeVisible();
  await user.click(within(panel()).getByRole("button", { name: label("clearFilters") }));
  expect(filterTrigger()).not.toHaveAttribute("data-active");
  expect(within(panel()).getByRole("button", { name: new RegExp(`${label("recent")} 1`) })).toBeVisible();
});

it("supports touch layered drill-down and return on mobile when grouped", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const select = vi.fn();
  const items: readonly ActiveDialogue[] = [
    { key: "atlas-1", title: "Release checks", projectKey: "/atlas", projectName: "Atlas", reason: "updated" },
    { key: "beacon-1", title: "Release checks", projectKey: "/beacon", projectName: "Beacon", reason: "viewed" },
    { key: "inbox-1", title: "Quick note", reason: "recent" },
  ];
  render(<ActiveDialoguesPanel items={items} activeKey="atlas-1" onSelectSession={select} mobile />);
  await user.click(trigger());
  const sheet = screen.getByRole("dialog", { name: label("title") });
  await chooseGroupBy(user, label("groupByProject"));

  await user.click(within(sheet).getByRole("button", { name: /Beacon 1/ }));
  expect(within(sheet).getByTestId("active-dialogues-mobile-back")).toBeVisible();
  expect(within(sheet).getByRole("heading", { name: /Beacon/ })).toBeVisible();
  expect(within(sheet).getByRole("button", { name: "Release checks" })).toBeVisible();

  await user.click(within(sheet).getByTestId("active-dialogues-mobile-back"));
  expect(within(sheet).getByRole("button", { name: /Atlas 1/ })).toBeVisible();
  expect(within(sheet).getByRole("button", { name: `${topicsLabel()} 1` })).toBeVisible();

  await user.click(within(sheet).getByRole("button", { name: /Beacon 1/ }));
  await user.click(within(sheet).getByRole("button", { name: "Release checks" }));
  expect(select).toHaveBeenCalledWith("beacon-1");
});

it("preserves split-pane folding and keeps outer popover open when dismissing toolbar menus with Escape", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const select = vi.fn();
  const items: readonly ActiveDialogue[] = [
    { key: "p1", title: "Left pane", projectKey: "/atlas", projectName: "Atlas", reason: "updated", workbenchTabKey: "tab-1", workbenchTabTitle: "Split tab" },
    { key: "p2", title: "Right pane", projectKey: "/atlas", projectName: "Atlas", reason: "viewed", workbenchTabKey: "tab-1", workbenchTabTitle: "Split tab" },
    { key: "solo", title: "Solo chat", projectKey: "/beacon", projectName: "Beacon", reason: "viewed" },
  ];
  preferPopover();
  render(<ActiveDialoguesPanel items={items} activeKey="p1" visibleKeys={new Set(["p1", "p2"])} onSelectSession={select} mobile={false} />);
  await user.click(trigger());
  const dialog = screen.getByRole("dialog", { name: label("title") });
  expect(within(dialog).getByTestId("active-dialogue-group-tab-1")).toBeVisible();
  expect(within(dialog).getByRole("button", { name: /Solo chat/ })).toBeVisible();

  await user.click(filterTrigger());
  expect(screen.getByTestId("active-dialogues-filter-menu")).toBeVisible();
  await user.keyboard("{Escape}");
  expect(screen.queryByTestId("active-dialogues-filter-menu")).toBeNull();
  expect(dialog).toBeVisible();

  await chooseGroupBy(user, label("groupByProject"));
  await user.click(within(dialog).getByRole("button", { name: /Atlas 2/ }));
  const atlasMenu = screen.getByTestId("active-dialogue-dimension-menu-project:/atlas");
  expect(within(atlasMenu).getByRole("button", { name: /Left pane/ })).toHaveAttribute("aria-current", "page");
  expect(within(atlasMenu).getByRole("button", { name: /Right pane/ })).toHaveAttribute("data-pane-state", "visible");
  await user.click(within(atlasMenu).getByRole("button", { name: /Right pane/ }));
  expect(select).toHaveBeenCalledWith("p2");
});

it("moves with captured pointer or arrow keys, clamps to panel dimensions, and restores preferences", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const p = props();
  setViewport(800, 600);
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    if (this.getAttribute("role") === "dialog") return new DOMRect(305, 60, 272, 200);
    return this.tagName === "SECTION" ? new DOMRect(0, 0, 272, 200) : originalRect.call(this);
  });
  preferPopover();
  const view = render(<ActiveDialoguesPanel {...p} />);
  await pin(user);
  expect(panel()).toHaveStyle({ left: "305px", top: "60px" });
  const grip = button(label("move"));
  const x = parseFloat(panel().style.left), y = parseFloat(panel().style.top);
  fireEvent.pointerDown(grip, { pointerId: 1, button: 0, clientX: x + 10, clientY: y + 10 });
  fireEvent.pointerMove(grip, { pointerId: 1, clientX: 177, clientY: 188 });
  expect(panel()).toHaveStyle({ left: "167px", top: "178px" });
  fireEvent.pointerUp(grip, { pointerId: 1, clientX: 177, clientY: 188 });
  await user.keyboard("{ArrowRight}{ArrowDown}");
  expect(panel()).toHaveStyle({ left: "175px", top: "186px" });
  setViewport(400, 360);
  fireEvent(window, new Event("resize"));
  expect(panel()).toHaveStyle({ left: "120px", top: "152px" });
  view.unmount();
  const restored = render(<ActiveDialoguesPanel {...p} />);
  expect(panel()).toHaveStyle({ left: "120px", top: "152px" });
  setViewport(800, 600);
  fireEvent(window, new Event("resize"));
  expect(panel()).toHaveStyle({ left: "175px", top: "186px" });
  await user.click(button(label("unpin")));
  expect(trigger()).toHaveFocus();
  await user.click(trigger());
  await user.click(button(label("pin")));
  expect(panel()).toHaveStyle({ left: "175px", top: "186px" });
  const titleBar = within(panel()).getByText(label("title"));
  fireEvent.pointerDown(titleBar, { pointerId: 2, button: 0, clientX: 200, clientY: 200 });
  fireEvent.pointerMove(titleBar, { pointerId: 2, clientX: 220, clientY: 210 });
  fireEvent.pointerUp(titleBar, { pointerId: 2, clientX: 220, clientY: 210 });
  expect(panel()).toHaveStyle({ left: "195px", top: "196px" });
  await user.click(button(label("unpin")));
  restored.unmount();
  const unpinned = render(<ActiveDialoguesPanel {...p} items={[]} />);
  unpinned.rerender(<ActiveDialoguesPanel {...p} />);
  await user.click(trigger());
  expect(button(label("pin"))).toBeVisible();
});

it("highlights only the focused pane in split view and omits View all when onOpenOverview is omitted", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const p = props();
  preferPopover();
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
  expect(activeRow.closest("li")).toHaveClass("bg-foreground/[0.06]");
  expect(visibleRow).not.toHaveAttribute("aria-current");
  expect(visibleRow).toHaveAttribute("data-pane-state", "visible");
  expect(visibleRow.closest("li")).not.toHaveClass("bg-foreground/[0.06]");
  expect(backgroundRow).not.toHaveAttribute("aria-current");
  expect(backgroundRow).not.toHaveAttribute("data-pane-state");
  expect(within(dialog).queryByRole("button", { name: i18n.t("common.viewAll") })).toBeNull();
});

it("yields automatic pinning on constrained contexts, while honoring an explicit user pin across views and mobile", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const p = props();
  setViewport(1440);
  const view = render(<><ActiveDialoguesPanel {...p} /><SidebarPanel open={false} width={420} aria-label="Context" /></>);
  expect(panel()).toBeVisible();

  view.rerender(<><ActiveDialoguesPanel {...p} allowAutoPin={false} /><SidebarPanel open={false} width={420} aria-label="Context" /></>);
  expect(queryPanel()).toBeNull();
  expect(trigger()).toBeVisible();

  view.rerender(<><ActiveDialoguesPanel {...p} allowAutoPin /><SidebarPanel open={false} width={420} aria-label="Context" /></>);
  expect(panel()).toBeVisible();

  setViewport(1200);
  fireEvent(window, new Event("resize"));
  expect(queryPanel()).toBeNull();
  expect(trigger()).toBeVisible();

  setViewport(1440);
  fireEvent(window, new Event("resize"));
  expect(panel()).toBeVisible();

  view.rerender(<><ActiveDialoguesPanel {...p} allowAutoPin /><SidebarPanel open width={420} aria-label="Context" /></>);
  expect(queryPanel()).toBeNull();
  expect(trigger()).toBeVisible();

  await pin(user);
  expect(panel()).toBeVisible();
  view.rerender(<><ActiveDialoguesPanel {...p} allowAutoPin={false} /><SidebarPanel open width={420} aria-label="Context" /></>);
  setViewport(900);
  fireEvent(window, new Event("resize"));
  expect(panel()).toBeVisible();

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

it("pins durable topics in flat, status-grouped, and split-pane views while omitting temporary pins", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const select = vi.fn();
  const togglePinTopic = vi.fn();
  const items: readonly ActiveDialogue[] = [
    { key: "p1", title: "Overnight bug", projectKey: "/core", projectName: "Core", reason: "pinned", pinned: true, pinnable: true },
    { key: "t1", title: "Quick note", reason: "viewed", pinned: false, pinnable: true },
    { key: "tmp", title: "Private scratch", reason: "viewed", pinned: false, pinnable: false },
  ];
  setViewport(1440);
  const view = render(
    <ActiveDialoguesPanel items={items} activeKey="t1" onSelectSession={select} onTogglePinTopic={togglePinTopic} mobile={false} />,
  );

  const list = within(panel()).getByRole("list");
  expect(list.querySelectorAll('li[role="separator"]')).toHaveLength(1);
  expect(within(list).queryByTestId("active-dialogue-pin-tmp")).toBeNull();

  const unpinBtn = within(list).getByTestId("active-dialogue-pin-p1");
  expect(unpinBtn).toHaveAttribute("aria-pressed", "true");
  await user.click(unpinBtn);
  expect(togglePinTopic).toHaveBeenCalledWith("p1", false);

  const pinBtn = within(list).getByTestId("active-dialogue-pin-t1");
  expect(pinBtn).toHaveAttribute("aria-pressed", "false");
  await user.click(pinBtn);
  expect(togglePinTopic).toHaveBeenLastCalledWith("t1", true);
  expect(select).not.toHaveBeenCalled();

  await user.click(filterTrigger());
  await toggleFilter(user, label("status"), new RegExp(`${label("pinned")}.*1`));
  await user.keyboard("{Escape}");
  expect(within(list).getByRole("button", { name: /Overnight bug/ })).toBeVisible();
  expect(within(list).queryByRole("button", { name: /Quick note/ })).toBeNull();
  expect(list.querySelectorAll('li[role="separator"]')).toHaveLength(0);

  await user.click(filterTrigger());
  await user.click(within(screen.getByTestId("active-dialogues-filter-menu")).getByRole("button", { name: label("clearFilters") }));
  await user.keyboard("{Escape}");
  await chooseGroupBy(user, label("groupByStatus"));
  expect(within(panel()).getByRole("button", { name: new RegExp(`${label("pinned")} 1`) })).toBeVisible();

  view.unmount();
  localStorage.removeItem("nanobot-webui.active-dialogues-panel");
  render(
    <ActiveDialoguesPanel
      items={[
        { key: "s1", title: "Left pane", reason: "pinned", pinned: true, pinnable: true, workbenchTabKey: "tab-1", workbenchTabTitle: "Split tab" },
        { key: "s2", title: "Right pane", reason: "viewed", pinned: false, pinnable: true, workbenchTabKey: "tab-1", workbenchTabTitle: "Split tab" },
      ]}
      activeKey="s1"
      visibleKeys={new Set(["s1", "s2"])}
      onSelectSession={select}
      onTogglePinTopic={togglePinTopic}
      mobile
    />,
  );
  await user.click(trigger());
  const sheet = screen.getByRole("dialog", { name: label("title") });
  await user.click(within(sheet).getByRole("button", { name: i18n.t("workbench.panesInTab", { title: "Split tab" }) }));
  const more = (name: string) => within(within(sheet).getByRole("group", { name })).getByRole("button", { name: i18n.t("common.more") });
  expect(within(sheet).queryByTestId("active-dialogue-pin-s2")).toBeNull();
  await user.click(more("Right pane"));
  await user.click(within(sheet).getByTestId("active-dialogue-pin-s2"));
  expect(togglePinTopic).toHaveBeenLastCalledWith("s2", true);
  await user.click(more("Right pane"));
  await user.click(more("Left pane"));
  expect(within(sheet).queryByTestId("active-dialogue-pin-s2")).toBeNull();
  expect(within(sheet).getByTestId("active-dialogue-pin-s1")).toHaveAttribute("aria-pressed", "true");
  expect(select).not.toHaveBeenCalled();
});

it("opens split-group submenu via ArrowRight/Escape on desktop and via explicit chevron trigger on coarse pointers", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const select = vi.fn();
  const items: readonly ActiveDialogue[] = [
    { key: "p1", title: "Left pane", reason: "updated", workbenchTabKey: "tab-1", workbenchTabTitle: "Split tab" },
    { key: "p2", title: "Right pane", reason: "viewed", workbenchTabKey: "tab-1", workbenchTabTitle: "Split tab" },
  ];
  preferPopover();
  const { unmount } = render(
    <ActiveDialoguesPanel items={items} activeKey="p1" visibleKeys={new Set(["p1", "p2"])} onSelectSession={select} mobile={false} />,
  );
  await user.click(trigger());
  const groupRow = screen.getByTestId("active-dialogue-group-tab-1");
  groupRow.focus();
  await user.keyboard("{ArrowRight}");
  const submenu = await screen.findByTestId("active-dialogue-group-menu-tab-1");
  expect(within(submenu).getByRole("button", { name: /Left pane/ })).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(within(submenu).getByRole("button", { name: /Right pane/ })).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(screen.queryByTestId("active-dialogue-group-menu-tab-1")).toBeNull();
  expect(groupRow).toHaveFocus();
  unmount();

  const originalMatchMedia = window.matchMedia;
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: query === "(pointer: coarse)",
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })));
  try {
    render(
      <ActiveDialoguesPanel items={items} activeKey="p1" visibleKeys={new Set(["p1", "p2"])} onSelectSession={select} mobile={false} />,
    );
    await user.click(trigger());
    const expandButton = screen.getByRole("button", { name: "Expand Split tab" });
    await user.click(expandButton);
    expect(await screen.findByTestId("active-dialogue-group-menu-tab-1")).toBeVisible();
    expect(select).not.toHaveBeenCalled();
  } finally {
    vi.stubGlobal("matchMedia", originalMatchMedia);
  }
});

it("waits for hover intent before opening preview, cancels on early leave, opens immediately on click, and tolerates pauses in submenu grace corridor", () => {
  vi.useFakeTimers();
  try {
    const p = props();
    preferPopover();
    render(<ActiveDialoguesPanel {...p} />);

    fireEvent.pointerEnter(trigger(), { pointerType: "mouse" });
    expect(screen.queryByRole("dialog", { name: label("title") })).toBeNull();
    act(() => { vi.advanceTimersByTime(150); });
    expect(screen.queryByRole("dialog", { name: label("title") })).toBeNull();
    fireEvent.pointerLeave(trigger(), { pointerType: "mouse" });
    act(() => { vi.advanceTimersByTime(300); });
    expect(screen.queryByRole("dialog", { name: label("title") })).toBeNull();

    fireEvent.pointerEnter(trigger(), { pointerType: "mouse" });
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.getByRole("dialog", { name: label("title") })).toBeVisible();
    fireEvent.pointerLeave(trigger().parentElement!, { pointerType: "mouse", relatedTarget: document.body });
    expect(screen.queryByRole("dialog", { name: label("title") })).toBeNull();

    fireEvent.pointerEnter(trigger(), { pointerType: "mouse" });
    fireEvent.pointerDown(trigger(), { pointerType: "mouse" });
    fireEvent.click(trigger());
    expect(screen.getByRole("dialog", { name: label("title") })).toBeVisible();

    cleanup();
    localStorage.setItem("nanobot-webui.active-dialogues-panel", JSON.stringify({ pinned: true, groupBy: "project" }));
    setViewport(1440);
    const items: readonly ActiveDialogue[] = [
      { key: "a", title: "Alpha task", projectKey: "/alpha", projectName: "Alpha", reason: "running" },
      { key: "b", title: "Beta task", projectKey: "/beta", projectName: "Beta", reason: "updated" },
    ];
    render(<ActiveDialoguesPanel items={items} mobile={false} onSelectSession={vi.fn()} />);

    const alphaRow = screen.getByTestId("active-dialogue-dimension-group-project:/alpha");
    const betaRow = screen.getByTestId("active-dialogue-dimension-group-project:/beta");
    fireEvent.pointerEnter(alphaRow, { pointerType: "mouse", clientX: 100, clientY: 100 });
    const alphaMenu = screen.getByTestId("active-dialogue-dimension-menu-project:/alpha");
    alphaMenu.dataset.side = "right";
    vi.spyOn(alphaMenu, "getBoundingClientRect").mockReturnValue(new DOMRect(240, 80, 220, 200));

    fireEvent.pointerLeave(alphaRow, { pointerType: "mouse", clientX: 140, clientY: 115, relatedTarget: betaRow });
    fireEvent.pointerEnter(betaRow, { pointerType: "mouse", clientX: 145, clientY: 120 });
    act(() => { vi.advanceTimersByTime(250); });
    expect(screen.getByTestId("active-dialogue-dimension-menu-project:/alpha")).toBeVisible();
    expect(screen.queryByTestId("active-dialogue-dimension-menu-project:/beta")).toBeNull();

    // Advance inside safe triangle, then jitter backward 2px (within tolerance): submenu stays open.
    fireEvent.pointerMove(betaRow, { pointerType: "mouse", clientX: 150, clientY: 120 });
    fireEvent.pointerMove(betaRow, { pointerType: "mouse", clientX: 148, clientY: 120 });
    expect(screen.getByTestId("active-dialogue-dimension-menu-project:/alpha")).toBeVisible();

    // Settling on a sibling group for the full grace dwell switches cleanly to that sibling.
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByTestId("active-dialogue-dimension-menu-project:/beta")).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});
