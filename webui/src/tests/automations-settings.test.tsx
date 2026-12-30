import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { AutomationDeletionProvider, useAutomationDeletion } from "@/components/AutomationDeletion";
import { TOAST_ACTION_MS, ToastProvider } from "@/components/ui/toast";
import { AutomationDetailDialog, AutomationEditDialog, AutomationsSettings } from "@/components/settings/system/AutomationsSettings";
import type { AutomationFilter } from "@/components/settings/system/AutomationsSettings";
import i18n from "@/i18n";
import type { SessionAutomationJob, SettingsPayload } from "@/lib/types";

const now = Date.now();
const task: SessionAutomationJob = {
  id: "private-job-id", name: "PR watch", enabled: true,
  schedule: { kind: "every", every_ms: 1_800_000 },
  payload: { message: "Check open pull requests and report failed CI." },
  state: { next_run_at_ms: now + 540_000, last_run_at_ms: now - 60_000, last_status: "ok" },
  origin: { channel: "websocket", session_key: "websocket:demo", title: "nanobot-development" },
  created_at_ms: now - 86_400_000,
};
const systemTask: SessionAutomationJob = {
  ...task, id: "dream", name: "dream", protected: true, origin: null,
  payload: { message: "" },
};
const modelSettings = {
  agent: {
    model: "openai/gpt-5-mini",
    provider: "openai",
    resolved_provider: "openai",
    model_preset: "fast",
  },
  model_presets: [
    { name: "fast", model: "openai/gpt-5-mini", provider: "openai", active: true, is_default: false },
    { name: "deep", model: "openai/gpt-5", provider: "openai", active: false, is_default: false },
  ],
  model_call_order: ["fast", "deep"],
  providers: [{ name: "openai", label: "OpenAI", configured: true }],
} as SettingsPayload;
type Props = Partial<React.ComponentProps<typeof AutomationsSettings>>;
const SYSTEM_TASKS_OPEN_STORAGE_KEY = "nanobot-webui.automation-show-system-tasks";
const VIEW_STORAGE_KEY = "nanobot-webui.automation-view";

function Harness({ payload = { jobs: [task, systemTask] }, ...props }: Props) {
  const [filter, setFilter] = useState<AutomationFilter>("all");
  return <AutomationsSettings
    payload={payload} loading={false} filter={filter}
    actionKey={null} error={null} onFilterChange={setFilter}
    onAction={() => {}} onRequestEdit={() => {}}
    onRequestDelete={() => {}} {...props}
  />;
}

function openFilters() {
  fireEvent.pointerDown(screen.getByRole("button", { name: /^Filter/ }), { button: 0, ctrlKey: false });
  return screen.getByRole("menu", { name: /^Filter/ });
}

function taskMenuItem(name: string) {
  if (!screen.queryByRole("menu")) {
    fireEvent.pointerDown(screen.getByRole("button", { name: i18n.t("settings.automations.moreActions") }), { button: 0, ctrlKey: false });
  }
  return screen.getByRole("menuitem", { name });
}

function selectFilter(name: string) {
  const menu = openFilters();
  fireEvent.click(within(menu).getByRole("menuitemradio", { name }));
}

function renderDetail(job: SessionAutomationJob) {
  return render(<AutomationDetailDialog job={job} open locale="en" actionKey={null} error={null}
    onOpenChange={() => {}} onAction={() => {}} onRequestEdit={() => {}} onRequestDelete={() => {}} />);
}

function resetAutomationsView() {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.removeItem(SYSTEM_TASKS_OPEN_STORAGE_KEY);
  window.localStorage.removeItem(VIEW_STORAGE_KEY);
}

beforeEach(() => {
  window.localStorage.removeItem(SYSTEM_TASKS_OPEN_STORAGE_KEY);
  window.localStorage.removeItem(VIEW_STORAGE_KEY);
});

afterEach(resetAutomationsView);

describe("Automation task list and detail sheet", () => {
  const triggerTask: SessionAutomationJob = {
    ...task, id: "trigger-review", name: "Review on request", kind: "local_trigger",
    schedule: { kind: "local" }, state: {},
    payload: { kind: "local_trigger", message: "", command: "nanobot trigger trg_review \"message\"" },
    trigger: { id: "trg_review", command: "nanobot trigger trg_review \"message\"" },
  };

  it("maintains toolbar persistence across loading, view switches, storage blocks, system task exclusion, and empty states", () => {
    const view = render(<Harness payload={null} loading />);
    expect(screen.getByRole("status", { name: "Loading automations" })).toHaveAttribute("aria-busy", "true");
    const loadingToolbar = screen.getByRole("group", { name: "Task view" }).closest(".automation-panel-toolbar");
    fireEvent.click(screen.getByRole("button", { name: /^Tasks$/ }));
    expect(document.querySelectorAll("[data-automation-task-skeleton]")).toHaveLength(3);
    view.rerender(<Harness loading />);
    expect(screen.getByRole("button", { name: /PR watch/ })).toBeVisible();
    expect(screen.queryByRole("status", { name: "Loading automations" })).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Task view" }).closest(".automation-panel-toolbar")).toBe(loadingToolbar);
    fireEvent.click(screen.getByRole("button", { name: /^Calendar$/ }));
    expect(screen.getByRole("button", { name: /PR watch.*Planned/ })).toBeVisible();

    resetAutomationsView();
    render(<Harness />);
    const views = screen.getByRole("group", { name: "Task view" });
    const filters = screen.getByRole("button", { name: /^Filter/ });
    const toolbar = views.closest(".automation-panel-toolbar");
    expect(toolbar).not.toBeNull();
    expect(filters.closest(".automation-panel-toolbar")).toBe(toolbar);
    expect(toolbar?.closest(".automation-panel")).toContainElement(document.querySelector(".automation-calendar"));
    const tasksButton = screen.getByRole("button", { name: "Tasks" });
    tasksButton.focus();
    fireEvent.click(tasksButton);
    expect(screen.getByRole("button", { name: "Tasks" })).toBe(tasksButton);
    expect(tasksButton).toHaveFocus();
    expect(screen.getByRole("button", { name: /^Filter/ }).closest(".automation-panel-toolbar")).toBe(toolbar);
    expect(screen.queryByRole("heading", { level: 2 })).not.toBeInTheDocument();

    resetAutomationsView();
    window.localStorage.setItem(VIEW_STORAGE_KEY, "tasks");
    const first = render(<Harness payload={{ jobs: [triggerTask, task, systemTask] }} />);
    expect(screen.getByRole("button", { name: "Calendar" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(screen.queryByRole("button", { name: /dream/ })).not.toBeInTheDocument();
    first.unmount();
    render(<Harness payload={{ jobs: [triggerTask, task, systemTask] }} />);
    expect(screen.getByRole("button", { name: "Calendar" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(screen.getByRole("button", { name: "Tasks" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /Review on request/ })).toBeVisible();
    selectFilter("Disabled 0");
    expect(screen.getByText("No automations match this view.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Calendar" }));
    expect(screen.getByRole("button", { name: "Filter: Disabled" })).toBeVisible();
    const month = screen.getByRole("heading", { level: 2 });
    expect(month).toBeVisible();
    expect(screen.queryByRole("button", { name: /PR watch.*Planned/ })).not.toBeInTheDocument();
    selectFilter("All 2");
    expect(screen.getByRole("button", { name: /PR watch.*Planned/ })).toBeVisible();

    resetAutomationsView();
    vi.spyOn(window.localStorage, "getItem").mockImplementation(() => { throw new Error("Blocked"); });
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("Blocked"); });
    render(<Harness payload={{ jobs: [triggerTask] }} />);
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(screen.getByRole("button", { name: /Review on request/ })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Calendar" }));
    expect(screen.queryByRole("button", { name: /Review on request/ })).not.toBeInTheDocument();

    resetAutomationsView();
    window.localStorage.setItem(SYSTEM_TASKS_OPEN_STORAGE_KEY, "true");
    const action = vi.fn();
    render(<Harness payload={{ jobs: [task, { ...systemTask, state: { ...systemTask.state, last_status: "error" } }] }} onAction={action} />);
    for (const viewName of ["Calendar", "Tasks"]) {
      fireEvent.click(screen.getByRole("button", { name: viewName }));
      expect(screen.queryByRole("button", { name: /dream/ }), viewName).not.toBeInTheDocument();
      expect(screen.getAllByRole("button", { name: /PR watch/ })[0], viewName).toBeVisible();
      const menu = openFilters();
      expect(within(menu).getByRole("menuitemradio", { name: "All 1" }), viewName).toBeVisible();
      expect(within(menu).getByRole("menuitemradio", { name: "Needs attention 0" }), viewName).toBeVisible();
      fireEvent.keyDown(menu, { key: "Escape" });
    }
    expect(action).not.toHaveBeenCalled();
    expect(systemTask.enabled).toBe(true);

    resetAutomationsView();
    render(<Harness payload={{ jobs: [systemTask] }} />);
    expect(screen.queryByText("No automations yet.")).not.toBeInTheDocument();
    const calendar = document.querySelector(".automation-calendar")!;
    expect(calendar.querySelector(".automation-calendar-grid")).toBeInTheDocument();
    expect(calendar.querySelectorAll(".automation-calendar-weekdays > div")).toHaveLength(7);
    expect(calendar.querySelectorAll(".automation-calendar-day").length).toBeGreaterThanOrEqual(35);
    expect(screen.queryByRole("button", { name: "Open a chat" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Filter/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /dream/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(screen.getByText("No automations yet.")).toBeVisible();
  });

  it("renders trigger tasks, status badges, calendar icons, finished one-time tasks, and grid layout", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<Harness payload={{ jobs: [triggerTask, task] }} />);
    expect(screen.queryByRole("button", { name: /Review on request/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Tasks" }));
    const row = screen.getByRole("button", { name: /Review on request/ });
    expect(within(row).getByText("Command trigger")).toBeVisible();
    expect(within(row).queryByText("Waiting for trigger")).not.toBeInTheDocument();
    expect(within(row).queryByText(/nanobot trigger/)).not.toBeInTheDocument();
    await user.click(row);
    const dialog = screen.getByRole("dialog", { name: "Review on request" });
    expect(within(dialog).getByText("Latest message")).toBeVisible();
    expect(within(dialog).getByText("No message received yet")).toBeVisible();
    expect(within(dialog).getByText(triggerTask.trigger!.command)).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Copy" })).toBeVisible();
    expect(within(dialog).queryByText("Next")).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Run now" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(row).toHaveFocus());
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Review on request" })).toBeVisible();

    resetAutomationsView();
    render(<Harness payload={{ jobs: [{ ...triggerTask, state: {
      run_history: [{ run_at_ms: now, duration_ms: 60_000, status: "ok" }],
    } }] }} />);
    expect(screen.getByRole("button", { name: /Review on request.*Completed/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Review on request.*Planned/ })).not.toBeInTheDocument();

    resetAutomationsView();
    render(<Harness payload={{ jobs: [triggerTask,
      { ...task, id: "off", name: "Disabled task", enabled: false },
      { ...task, id: "busy", name: "Running task", state: { pending: true } },
      { ...task, id: "error", name: "Failed task", state: { last_status: "error" } },
    ] }} />);
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(within(screen.getByRole("button", { name: /Review on request/ })).queryByText("Active")).not.toBeInTheDocument();
    expect(within(screen.getByRole("button", { name: /Disabled task/ })).getByText("Disabled")).toBeVisible();
    expect(within(screen.getByRole("button", { name: /Running task/ })).getByText("Running now")).toBeVisible();
    expect(within(screen.getByRole("button", { name: /Failed task/ })).getByText("Failed")).toBeVisible();

    resetAutomationsView();
    const failedJob = {
      ...task, id: "failed-job", name: "Failed check", enabled: false,
      state: { run_history: [{ run_at_ms: now - 60_000, status: "error", duration_ms: 1_000 }] },
    };
    const runningJob = { ...task, state: { ...task.state, pending: true } };
    render(<Harness payload={{ jobs: [runningJob, failedJob] }} />);
    const running = screen.getByRole("button", { name: /PR watch.*Running/ });
    const failed = screen.getByRole("button", { name: /Failed check.*Failed/ });
    expect(running.querySelector(".loading-ring-arc")).not.toBeNull();
    expect(failed.querySelector('[data-icon="alert-circle"]')).not.toBeNull();
    expect(running.querySelector(".rounded-full")).toBeNull();
    expect(failed.querySelector(".rounded-full")).toBeNull();

    resetAutomationsView();
    render(<Harness payload={{ jobs: [{ ...task, delete_after_run: true,
      state: { last_status: "ok", last_run_at_ms: now - 60_000, next_run_at_ms: null } }] }} />);
    expect(screen.getByRole("button", { name: /PR watch.*Completed/ })).toBeVisible();
    expect(screen.queryByText("No next run")).not.toBeInTheDocument();

    resetAutomationsView();
    const outsideTask: SessionAutomationJob = {
      ...task, id: "outside-month", name: "Paused backlog review", enabled: false, state: {},
    };
    render(<Harness payload={{ jobs: [task, outsideTask] }} />);
    const calendar = screen.getByRole("button", { name: /PR watch.*Planned/ }).closest("section")!;
    expect(calendar).not.toHaveClass("border");
    const header = calendar.querySelector(".automation-calendar-header");
    expect(header).toHaveClass("bg-foreground/[0.025]");
    expect(header).not.toHaveClass("border-b");
    expect(header?.querySelector(".automation-calendar-weekdays")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Paused backlog review/ })).not.toBeInTheDocument();
    expect(calendar).not.toHaveTextContent("·");
  });

  it("finishes animated detail exits before cleanup and handoff across close, removal, and edit paths", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    for (const action of ["Close", "Escape", "removed", "Edit", "Edit removed"] as const) {
      resetAutomationsView();
      const getStyle = window.getComputedStyle.bind(window);
      vi.spyOn(window, "getComputedStyle").mockImplementation((node) => {
        const style = getStyle(node);
        if (node.getAttribute("role") !== "dialog") return style;
        return new Proxy(style, {
          get(target, property) {
            if (property === "animationName") return node.getAttribute("data-state") === "closed" ? "exit" : "enter";
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      });
      const edit = vi.fn();
      const { rerender } = render(<Harness onRequestEdit={edit} />);
      const row = screen.getByRole("button", { name: /PR watch.*Planned/ });
      await user.click(row);
      const dialog = screen.getByRole("dialog", { name: "PR watch" });
      if (action === "removed") rerender(<Harness payload={{ jobs: [] }} onRequestEdit={edit} />);
      else if (action === "Escape") fireEvent.keyDown(dialog, { key: "Escape" });
      else fireEvent.click(within(dialog).getByRole("button", { name: action.startsWith("Edit") ? "Edit" : action }));
      if (action === "Edit removed") rerender(<Harness payload={{ jobs: [] }} onRequestEdit={edit} />);
      expect(dialog, action).toBeInTheDocument();
      expect(dialog, action).toHaveAttribute("data-state", "closed");
      expect(dialog, action).toHaveAttribute("inert");
      expect(dialog, action).toHaveTextContent("PR watch");
      expect(edit, action).not.toHaveBeenCalled();
      const exit = new Event("animationend", { bubbles: true });
      Object.defineProperty(exit, "animationName", { value: "exit" });
      fireEvent(dialog, exit);
      await waitFor(() => expect(dialog, action).not.toBeInTheDocument());
      if (action.includes("removed")) expect(screen.getByRole("heading", { name: "Automations" }), action).toHaveFocus();
      else await waitFor(() => expect(row, action).toHaveFocus());
      if (action === "Edit") {
        expect(edit, action).toHaveBeenCalledOnce();
        expect(edit, action).toHaveBeenCalledWith(task);
      } else {
        expect(edit, action).not.toHaveBeenCalled();
      }
    }
  });

  it("opens detail sheets on demand with shared styling, task information popover, and human-readable cron summaries", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<Harness />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Filter/ })).toBeVisible();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /dream/ })).not.toBeInTheDocument();
    const row = screen.getByRole("button", { name: /PR watch.*Planned/ });
    expect(row).toHaveAttribute("aria-haspopup", "dialog");
    await user.click(row);
    const dialog = screen.getByRole("dialog", { name: "PR watch" });
    expect(dialog).not.toHaveAttribute("aria-describedby");
    expect(within(dialog).queryByText("Task instructions")).not.toBeInTheDocument();
    expect(taskMenuItem("Open a chat")).toHaveAttribute("href", "#/chat/websocket%3Ademo");
    const details = within(dialog).getByRole("button", { name: "Task information" });
    expect(details).toHaveAttribute("aria-expanded", "false");
    expect(details.querySelector("svg")).toHaveAttribute("data-icon", "info");
    expect(details).toHaveTextContent("");
    act(() => details.focus());
    await user.keyboard("{Enter}");
    expect(details).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("dialog", { name: "Task information" })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Task information" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "PR watch" })).toBeVisible();
    expect(details).toHaveFocus();
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(row).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "PR watch" })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(row).toHaveFocus();

    resetAutomationsView();
    renderDetail(task);
    const styledDialog = screen.getByRole("dialog", { name: task.name });
    expect(styledDialog).toHaveClass("rounded-modal", "text-sm", "font-normal");
    const title = within(styledDialog).getByRole("heading", { name: task.name });
    expect(title).toHaveClass("text-lg", "font-medium", "leading-snug");
    expect(within(styledDialog).getByRole("button", { name: "Close" })).toHaveClass("rounded-full", "h-8", "w-8");
    expect(within(styledDialog).queryByText("Last run")).not.toBeInTheDocument();
    const styledDetails = within(styledDialog).getByRole("button", { name: "Task information" });
    expect(styledDetails.parentElement).not.toHaveClass("border-t");
    expect(styledDetails).toHaveAttribute("aria-expanded", "false");
    expect(within(styledDialog).queryByRole("switch")).not.toBeInTheDocument();
    const taskActions = within(styledDialog).getByRole("button", { name: "Run now" }).parentElement;
    const edit = within(styledDialog).getByRole("button", { name: "Edit" });
    expect(edit.parentElement).toBe(taskActions);
    expect(edit.parentElement).toHaveClass("ml-auto");
    expect(taskMenuItem("Disable")).toBeVisible();
    expect(taskMenuItem("Delete")).toBeVisible();
    expect(taskMenuItem("Open a chat")).toHaveAttribute("href", "#/chat/websocket%3Ademo");

    resetAutomationsView();
    render(<Harness payload={{ jobs: [{
      ...task, schedule: { kind: "cron", expr: "15 9 * * 1-5", tz: "Asia/Shanghai" },
    }] }} />);
    await user.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
    const cronDialog = screen.getByRole("dialog", { name: "PR watch" });
    for (const text of ["Weekdays at 09:15", "Next run", "Last run", "Asia/Shanghai"]) {
      expect(within(cronDialog).queryByText(text)).not.toBeInTheDocument();
    }
    await user.click(within(cronDialog).getByRole("button", { name: "Task information" }));
    expect(within(cronDialog).getByText("Weekdays at 09:15")).toBeVisible();
    expect(within(cronDialog).getByText("Next run").closest("dl")).toContainElement(within(cronDialog).getByText("Last run"));
    expect(within(cronDialog).getByText("Timezone")).toBeVisible();
    expect(within(cronDialog).getByText("Asia/Shanghai")).toBeVisible();
    expect(cronDialog).not.toHaveTextContent("·");

    for (const [expr, summary] of [
      ["30 13 25 * *", "Monthly on day 25 at 13:30"],
      ["0 0 1 * *", "Monthly on day 1 at 00:00"],
      ["30 8 * * 1", "Every Monday at 08:30"],
      ["0 19 * * 0", "Every Sunday at 19:00"],
      ["0 19 * * 7", "Every Sunday at 19:00"],
      ["0 10 * * SAT", "Every Saturday at 10:00"],
      ["0 10 * * 8", "Custom schedule"],
      ["30 13 25 * 1", "Custom schedule"],
      ["*/15 9-17 * * 1,3,5", "Custom schedule"],
      ["0 9 0 * *", "Custom schedule"],
    ] as const) {
      resetAutomationsView();
      render(<Harness payload={{ jobs: [{ ...task, schedule: { kind: "cron", expr } }] }} />);
      fireEvent.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
      const exprDialog = screen.getByRole("dialog", { name: "PR watch" });
      fireEvent.click(within(exprDialog).getByRole("button", { name: "Task information" }));
      expect(within(exprDialog).getByText(summary), expr).toBeVisible();
      expect(exprDialog, expr).not.toHaveTextContent(expr);
      expect(exprDialog, expr).not.toHaveTextContent("Linked chat");
    }
  });

  it("opens historical runs separately from planned controls across chats, statuses, narrow agenda, and day popovers", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const jobWithHistory: SessionAutomationJob = {
      ...task,
      state: {
        ...task.state,
        last_status: "error",
        last_error: "A later run failed",
        run_history: [{ run_at_ms: now - 60_000, status: "ok", duration_ms: 1_000 }],
      },
    };
    render(<Harness payload={{ jobs: [jobWithHistory] }} />);

    const planned = screen.getByRole("button", { name: /PR watch.*Planned/ });
    const recorded = screen.getByRole("button", { name: /PR watch.*Completed/ });
    expect(planned).toHaveAttribute("aria-haspopup", "dialog");
    expect(recorded).toHaveAttribute("aria-haspopup", "dialog");
    expect(planned.querySelector(".rounded-full")).toBeNull();
    expect(recorded.querySelector(".rounded-full")).toBeNull();
    expect(within(recorded).getByText("PR watch")).toHaveClass("font-normal", "text-muted-foreground");
    expect(within(planned).getByText("PR watch")).toHaveClass("font-medium", "text-foreground");
    expect(recorded).toHaveTextContent("Completed");
    expect(recorded).not.toHaveTextContent("–");
    expect(screen.queryByRole("link", { name: /PR watch/ })).not.toBeInTheDocument();

    await user.click(recorded);
    const dialog = screen.getByRole("dialog", { name: "PR watch" });
    expect(within(dialog).getByText("Completed")).toBeVisible();
    expect(within(dialog).getByText("1 sec")).toBeVisible();
    expect(dialog.querySelector("time")).toHaveAttribute("dateTime", new Date(now - 60_000).toISOString());
    expect(dialog).not.toHaveTextContent("A later run failed");
    expect(dialog).not.toHaveTextContent(task.payload.message);
    expect(dialog).toHaveTextContent("This record doesn’t include the response text.");
    for (const name of ["Edit", "Run now", "Disable", "Delete", "Task information"]) {
      expect(within(dialog).queryByRole("button", { name })).not.toBeInTheDocument();
    }
    expect(within(dialog).getByRole("link", { name: "Open a chat" })).toHaveAttribute("href", "#/chat/websocket%3Ademo");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(recorded).toHaveFocus());
    await user.click(planned);
    expect(within(screen.getByRole("dialog", { name: "PR watch" })).getByRole("button", { name: "Edit" })).toBeVisible();

    for (const webuiSessionKey of ["websocket:original-chat", null] as const) {
      resetAutomationsView();
      render(<Harness payload={{ jobs: [{ ...task, state: { run_history: [{
        run_at_ms: now - 60_000, status: "ok", webui_session_key: webuiSessionKey,
      }] } }] }} />);
      await user.click(screen.getByRole("button", { name: /PR watch.*Completed/ }));
      const histDialog = within(screen.getByRole("dialog", { name: "PR watch" }));
      if (webuiSessionKey) {
        expect(histDialog.getByRole("link", { name: "Open a chat" })).toHaveAttribute("href", "#/chat/websocket%3Aoriginal-chat");
      } else {
        expect(histDialog.queryByRole("link", { name: "Open a chat" })).not.toBeInTheDocument();
      }
    }

    for (const [status, label] of [["skipped", "Skipped"], ["unrecognized", "Recorded"]] as const) {
      resetAutomationsView();
      render(<Harness payload={{ jobs: [{ ...task, state: { run_history: [{ run_at_ms: now, status }] } }] }} />);
      const row = screen.getByRole("button", { name: new RegExp(`PR watch.*${label}`) });
      expect(within(row).getByText(label), status).toBeVisible();
      fireEvent.click(row);
      const statusDialog = screen.getByRole("dialog", { name: "PR watch" });
      expect(within(statusDialog).getByText(label), status).toBeVisible();
      expect(within(statusDialog).queryByText("Duration"), status).not.toBeInTheDocument();
      expect(statusDialog, status).not.toHaveTextContent("Completed");
    }

    resetAutomationsView();
    render(<Harness payload={{ jobs: [{ ...task, enabled: false, origin: null, state: { last_run_at_ms: now } }] }} />);
    fireEvent.click(screen.getByRole("button", { name: /PR watch.*Recorded/ }));
    const legacyDialog = screen.getByRole("dialog", { name: "PR watch" });
    expect(legacyDialog).not.toHaveTextContent("Completed");
    expect(within(legacyDialog).queryByRole("link")).not.toBeInTheDocument();

    resetAutomationsView();
    const start = new Date(new Date(now).setHours(8, 0, 0, 0)).getTime();
    const runs = Array.from({ length: 5 }, (_, index) => ({
      run_at_ms: start + index * 60_000, status: "error", duration_ms: index * 1_000,
      error: `Failure in run ${index + 1}`,
    }));
    const job = { ...task, state: { run_history: runs, last_error: "Latest unrelated error" } };
    const { rerender } = render(<Harness payload={{ jobs: [job] }} />);
    const moreRuns = screen.getByRole("button", { name: "+2 more" });
    await user.click(moreRuns);
    const runsPopover = screen.getByRole("dialog");
    await user.click(within(runsPopover).getAllByRole("button", { name: /PR watch.*Failed/ })[3]);
    const detail = await screen.findByRole("dialog", { name: "PR watch" });
    expect(detail).toHaveTextContent("Failure in run 4");
    expect(detail).not.toHaveTextContent("Latest unrelated error");
    expect(within(detail).getByText("3 sec")).toBeVisible();
    rerender(<Harness payload={{ jobs: [{ ...job, state: { run_history: [runs[4]] } }] }} />);
    expect(detail).toHaveTextContent("Failure in run 4");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toHaveClass("automation-calendar"));

    resetAutomationsView();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 360, 640));
    render(<Harness payload={{ jobs: [{ ...task, state: { run_history: [{ run_at_ms: now, status: "ok", duration_ms: 49_427 }] } }] }} />);
    const agendaRow = screen.getByRole("button", { name: /PR watch.*Completed/ });
    expect(agendaRow.closest(".automation-calendar-agenda")).not.toBeNull();
    expect(document.querySelector(".automation-calendar-grid")).toBeNull();
    agendaRow.focus();
    await user.keyboard("{Enter}");
    expect(within(screen.getByRole("dialog", { name: "PR watch" })).getByText("49.4 sec")).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(agendaRow).toHaveFocus());

    resetAutomationsView();
    const crowded = Array.from({ length: 5 }, (_, index): SessionAutomationJob => ({
      ...task, id: `crowded-${index + 1}`, name: `Crowded ${index + 1}`, state: { next_run_at_ms: now + 540_000 },
    }));
    render(<Harness payload={{ jobs: crowded }} />);
    const more = screen.getAllByRole("button", { name: "+2 more" })[0];
    const day = more.closest(".automation-calendar-day")!;
    const dayLabel = day.getAttribute("aria-label")!;
    await user.click(more);
    const popover = screen.getByRole("dialog", { name: dayLabel });
    expect(within(popover).getAllByRole("button", { name: /Crowded.*Planned/ })).toHaveLength(5);
    expect(within(day as HTMLElement).getAllByRole("button", { name: /Crowded.*Planned/ })).toHaveLength(3);
    expect(more).toHaveAttribute("aria-expanded", "true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(more).toHaveFocus());
    expect(screen.queryByRole("button", { name: /Crowded 4.*Planned/ })).not.toBeInTheDocument();
    await user.click(more);
    await user.click(within(screen.getByRole("dialog", { name: dayLabel })).getByRole("button", { name: /Crowded 4.*Planned/ }));
    const crowdedDetail = await screen.findByRole("dialog", { name: "Crowded 4" });
    expect(screen.queryByRole("dialog", { name: dayLabel })).not.toBeInTheDocument();
    expect(taskMenuItem("Open a chat")).toBeVisible();
    await user.keyboard("{Escape}");
    await user.click(within(crowdedDetail).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(more).toHaveFocus());
  });

  it("supports inline automation creation, model switching, long-press drag, and localized prompt labels", async () => {
    const language = i18n.language;
    onTestFinished(async () => { await i18n.changeLanguage(language); });
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const onStartChat = vi.fn().mockResolvedValue(true);
    render(<Harness payload={{ jobs: [] }} onStartChat={onStartChat} settingsSnapshot={modelSettings} />);
    const composer = screen.getByRole("textbox", { name: "Describe an automation" });
    expect(composer).not.toHaveFocus();
    await user.type(composer, "Every weekday at 9, summarize my open pull requests");
    await user.click(screen.getByRole("button", { name: "Today" }));
    expect(composer).toHaveValue("Every weekday at 9, summarize my open pull requests");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Send message" }));
    expect(onStartChat).toHaveBeenCalledWith(
      "Every weekday at 9, summarize my open pull requests", undefined, { intent: "create_automation" }, null,
    );
    await waitFor(() => expect(composer).toHaveValue(""));

    await user.click(screen.getByRole("button", { name: "fast" }));
    const picker = screen.getByRole("dialog", { name: "Switch model" });
    await user.click(within(picker).getByRole("option", { name: "deep" }));
    expect(screen.getByRole("button", { name: "deep" })).toBeVisible();
    await user.type(composer, "Run a deep weekly review");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    expect(onStartChat).toHaveBeenCalledWith(
      "Run a deep weekly review", undefined, { intent: "create_automation" }, "deep",
    );

    resetAutomationsView();
    vi.useFakeTimers();
    render(<Harness payload={{ jobs: [] }} onStartChat={vi.fn().mockResolvedValue(true)} settingsSnapshot={modelSettings} />);
    const badge = screen.getByRole("button", { name: "fast" });
    fireEvent.pointerDown(badge, { pointerId: 1, pointerType: "touch", clientY: 100 });
    act(() => vi.advanceTimersByTime(400));
    expect(screen.getByTestId("composer-model-pill-viewport")).toBeInTheDocument();
    fireEvent.pointerMove(badge, { pointerId: 1, pointerType: "touch", clientY: 56 });
    fireEvent.pointerUp(badge, { pointerId: 1, pointerType: "touch", clientY: 56 });
    expect(screen.getByRole("button", { name: "deep" })).toBeVisible();

    for (const [locale, label, placeholder] of [
      ["en", "Describe an automation", "What should nanobot automate?"],
      ["zh-CN", "描述一个自动任务", "想让 nanobot 自动做什么？"],
    ] as const) {
      resetAutomationsView();
      await act(() => i18n.changeLanguage(locale));
      render(<Harness payload={{ jobs: [] }} onStartChat={() => {}} settingsSnapshot={modelSettings} />);
      expect(screen.getByRole("textbox", { name: label }), locale).toHaveAttribute("placeholder", placeholder);
    }
  });

  it("handles keyboard filters, status filtering, chat metadata omission, refresh retention, and focus fallback", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<Harness />);
    const filterButton = screen.getByRole("button", { name: "Filter" });
    expect(filterButton).toHaveTextContent("");
    expect(filterButton.querySelector('[data-icon="list-filter"]')).not.toBeNull();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    filterButton.focus();
    fireEvent.keyDown(filterButton, { key: "Enter" });
    expect(screen.getByRole("menuitemradio", { name: "All 1" })).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(filterButton).toHaveFocus();

    resetAutomationsView();
    render(<Harness payload={{ jobs: [task, {
      ...task, id: "paused", name: "Weekly review", enabled: false,
      state: { last_run_at_ms: now - 60_000, last_status: "ok" },
    }, systemTask] }} />);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    selectFilter("Disabled 1");
    expect(screen.queryByRole("button", { name: /PR watch/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Weekly review/ })).toBeVisible();
    expect(screen.getByRole("button", { name: "Filter: Disabled" })).toBeVisible();
    selectFilter("All 2");
    expect(screen.queryByRole("button", { name: "Next run" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /PR watch.*Planned/ })).toBeVisible();

    resetAutomationsView();
    const action = vi.fn();
    const payload = { jobs: [task] };
    const longTitle = "Daily summary with completed work, blockers, and tomorrow's plan from the current conversation";
    const metaView = render(<Harness payload={payload} onAction={action} titleOverrides={{ "websocket:demo": longTitle }} />);
    await user.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
    const dialog = screen.getByRole("dialog", { name: "PR watch" });
    expect(within(dialog).queryByText(longTitle)).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Linked chat")).not.toBeInTheDocument();
    metaView.rerender(<Harness payload={payload} onAction={action} titleOverrides={{ "websocket:demo": "新会话名称" }} />);
    expect(within(dialog).queryByText("新会话名称")).not.toBeInTheDocument();
    await user.click(taskMenuItem("Disable"));
    expect(action).toHaveBeenCalledWith("disable", expect.objectContaining({
      id: task.id, payload: task.payload, origin: expect.objectContaining({ session_key: "websocket:demo" }),
    }));
    expect(task.origin?.title).toBe("nanobot-development");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    metaView.rerender(<Harness payload={payload} titleOverrides={{}} />);
    await user.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
    expect(screen.queryByText("nanobot-development")).not.toBeInTheDocument();
    expect(taskMenuItem("Open a chat")).toHaveAttribute("href", "#/chat/websocket%3Ademo");

    resetAutomationsView();
    const retainAction = vi.fn();
    const retainView = render(<Harness onAction={retainAction} />);
    fireEvent.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
    fireEvent.click(taskMenuItem("Disable"));
    expect(retainAction).toHaveBeenCalledWith("disable", task);
    retainView.rerender(<Harness payload={{ jobs: [{ ...task, enabled: false }] }} onAction={retainAction} filter="active" />);
    expect(screen.getByRole("dialog", { name: "PR watch" })).toBeVisible();
    expect(taskMenuItem("Enable")).not.toHaveAttribute("aria-disabled");
    fireEvent.click(taskMenuItem("Enable"));
    expect(retainAction).toHaveBeenLastCalledWith("enable", { ...task, enabled: false });
    retainView.rerender(<Harness payload={{ jobs: [] }} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    resetAutomationsView();
    const focusView = render(<Harness filter="active" />);
    await user.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
    focusView.rerender(<Harness payload={{ jobs: [{ ...task, enabled: false }] }} filter="active" />);
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Automations" })).toHaveFocus());
    focusView.rerender(<Harness payload={{ jobs: [task] }} filter="all" />);
    await user.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
    focusView.rerender(<Harness payload={{ jobs: [] }} filter="all" />);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "Automations" })).toHaveFocus();
    expect(document.querySelectorAll(".automation-calendar-day").length).toBeGreaterThanOrEqual(35);
    expect(screen.queryByText("No automations yet.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /PR watch/ })).not.toBeInTheDocument();
  });

  it("hands off edit and undoable deletion after the detail exits and returns to detail on editor cancel", async () => {
    const previousPointerEvents = document.body.style.pointerEvents;
    onTestFinished(() => {
      cleanup();
      document.body.style.pointerEvents = previousPointerEvents;
    });
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const edit = vi.fn();
    const remove = vi.fn();
    render(<Harness onRequestEdit={edit} onRequestDelete={remove} />);
    await user.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(edit).toHaveBeenCalledWith(task));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
    await user.click(taskMenuItem("Delete"));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(task));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    for (const operation of ["Undo", "Expire"] as const) {
      resetAutomationsView();
      document.body.style.pointerEvents = previousPointerEvents;
      const getStyle = window.getComputedStyle.bind(window);
      vi.spyOn(window, "getComputedStyle").mockImplementation((node) => {
        const style = getStyle(node);
        if (node.getAttribute("role") !== "dialog") return style;
        return new Proxy(style, {
          get(target, property) {
            if (property === "animationName") return node.getAttribute("data-state") === "closed" ? "exit" : "enter";
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      });
      const finishExit = (node: HTMLElement) => {
        const exit = new Event("animationend", { bubbles: true });
        Object.defineProperty(exit, "animationName", { value: "exit" });
        fireEvent(node, exit);
      };
      const navigate = vi.fn();
      function DeletionHarness() {
        const [jobs, setJobs] = useState([task, systemTask]);
        const { stage } = useAutomationDeletion();
        return <>
          <button onClick={navigate}>Sidebar Apps</button>
          <Harness payload={{ jobs }} onRequestDelete={(job) => stage(job, async () => {
            remove(job);
            setJobs((items) => items.filter((item) => item.id !== job.id));
          })} />
        </>;
      }
      remove.mockClear();
      render(<ToastProvider><AutomationDeletionProvider><DeletionHarness /></AutomationDeletionProvider></ToastProvider>);
      await user.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
      const detail = screen.getByRole("dialog", { name: "PR watch" });
      expect(document.body.style.pointerEvents, operation).toBe("none");
      await user.click(taskMenuItem("Delete"));
      expect(detail, operation).toHaveAttribute("data-state", "closed");
      vi.useFakeTimers();
      finishExit(detail);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      const undo = screen.getByRole("button", { name: "Undo" });
      expect(screen.getByRole("status")).toHaveTextContent("PR watch");
      expect(screen.queryByRole("button", { name: /PR watch/ })).not.toBeInTheDocument();
      expect(document.body.style.pointerEvents).not.toBe("none");
      fireEvent.click(screen.getByRole("button", { name: "Sidebar Apps" }));
      expect(navigate).toHaveBeenCalledOnce();
      act(() => vi.advanceTimersByTime(TOAST_ACTION_MS - 2));
      expect(remove).not.toHaveBeenCalled();
      if (operation === "Undo") fireEvent.click(undo);
      await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
      expect(remove).toHaveBeenCalledTimes(operation === "Undo" ? 0 : 1);
      expect(screen.queryByRole("button", { name: /PR watch.*Planned/ }) !== null).toBe(operation === "Undo");
    }

    for (const trigger of ["beforeunload", "pagehide", "unmount"] as const) {
      resetAutomationsView();
      const removeFlushed = vi.fn().mockResolvedValue(undefined);
      const removeUndone = vi.fn().mockResolvedValue(undefined);
      const secondTask: SessionAutomationJob = { ...task, id: "second-job-id", name: "Daily digest" };
      function FlushHarness() {
        const { stage } = useAutomationDeletion();
        return <>
          <button type="button" onClick={() => stage(task, removeFlushed)}>Stage first</button>
          <button type="button" onClick={() => stage(secondTask, removeUndone)}>Stage second</button>
        </>;
      }
      const view = render(
        <ToastProvider><AutomationDeletionProvider><FlushHarness /></AutomationDeletionProvider></ToastProvider>,
      );
      vi.useFakeTimers();
      fireEvent.click(screen.getByRole("button", { name: "Stage first" }));
      fireEvent.click(screen.getByRole("button", { name: "Stage second" }));
      const undoButtons = screen.getAllByRole("button", { name: "Undo" });
      expect(undoButtons).toHaveLength(2);
      fireEvent.click(undoButtons[1]);
      expect(removeFlushed).not.toHaveBeenCalled();
      expect(removeUndone).not.toHaveBeenCalled();

      if (trigger === "unmount") {
        view.unmount();
      } else {
        act(() => { window.dispatchEvent(new Event(trigger)); });
        expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
        // Subsequent lifecycle events or timer ticks must not invoke remove() a second time.
        act(() => { window.dispatchEvent(new Event(trigger === "beforeunload" ? "pagehide" : "beforeunload")); });
        view.unmount();
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
      expect(removeFlushed, trigger).toHaveBeenCalledTimes(1);
      expect(removeUndone, trigger).not.toHaveBeenCalled();
    }

    resetAutomationsView();
    const save = vi.fn();
    function EditorHarness() {
      const [editing, setEditing] = useState<SessionAutomationJob | null>(null);
      const [returning, setReturning] = useState<SessionAutomationJob | null>(null);
      return <>
        <Harness
          onRequestEdit={setEditing}
          returnToDetailJob={returning}
          onReturnToDetailHandled={() => setReturning(null)}
        />
        <AutomationEditDialog job={editing} saving={false}
          onOpenChange={(open) => { if (!open) setEditing(null); }}
          onCancel={setReturning}
          onSave={(job, values) => { save(job, values); setEditing(null); }} />
      </>;
    }
    render(<EditorHarness />);
    const row = screen.getByRole("button", { name: /PR watch.*Planned/ });
    for (const operation of ["Cancel", "Close"]) {
      if (!screen.queryByRole("dialog", { name: "PR watch" })) await user.click(row);
      await user.click(screen.getByRole("button", { name: "Edit" }));
      const editor = await screen.findByRole("dialog", { name: "Edit task" });
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      await user.click(within(editor).getByRole("button", { name: operation }));
      await waitFor(() => expect(screen.getByRole("dialog", { name: "PR watch" })).toBeVisible());
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
    }
    expect(save).not.toHaveBeenCalled();
  });

  it("handles run/busy/error states, keyboard toggles, and disabled pending or unlinked actions", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const runAction = vi.fn();
    const runView = render(<Harness onAction={runAction} />);
    await user.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
    await user.click(screen.getByRole("button", { name: "Run now" }));
    expect(runAction).toHaveBeenCalledWith("run", task);
    runView.rerender(<Harness actionKey="run:private-job-id" />);
    for (const name of ["Edit", "Run now", "More actions"]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    runView.rerender(<Harness error="Unable to run task" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to run task");

    resetAutomationsView();
    const toggleAction = vi.fn();
    const toggleView = render(<Harness onAction={toggleAction} />);
    await user.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
    const control = taskMenuItem("Disable");
    act(() => control.focus());
    await user.keyboard(" ");
    expect(toggleAction).toHaveBeenCalledWith("disable", task);
    toggleView.rerender(<Harness onAction={toggleAction} actionKey={`disable:${task.id}`} />);
    expect(screen.getByRole("button", { name: "More actions" })).toBeDisabled();
    expect(toggleAction).toHaveBeenCalledTimes(1);
    toggleView.rerender(<Harness onAction={toggleAction} payload={{ jobs: [{ ...task, enabled: false }] }} />);
    expect(taskMenuItem("Enable")).not.toHaveAttribute("aria-disabled");

    resetAutomationsView();
    const guardView = render(<Harness payload={{ jobs: [{
      ...task, state: { pending: true, next_run_at_ms: now + 540_000 },
    }] }} />);
    await user.click(screen.getByRole("button", { name: /PR watch.*Running/ }));
    expect(screen.getByRole("button", { name: "Run now" })).toBeDisabled();
    guardView.rerender(<Harness payload={{ jobs: [{ ...task, enabled: false, origin: null }] }} />);
    expect(taskMenuItem("Enable")).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("link", { name: "Open a chat" })).not.toBeInTheDocument();
  });

  it("renders local trigger payloads, paused failures, expandable instructions, and omits blank messages", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<Harness payload={{ jobs: [{
      ...task, kind: "local_trigger", schedule: { kind: "local" },
      payload: { kind: "local_trigger", message: "" },
      trigger: { id: "trigger-1", command: "nanobot trigger run trigger-1" },
    }] }} />);
    await user.click(screen.getByRole("button", { name: /PR watch/ }));
    const triggerDialog = screen.getByRole("dialog");
    expect(within(triggerDialog).getByText("Latest message")).toBeVisible();
    expect(within(triggerDialog).getByText("No message received yet")).toBeVisible();
    expect(within(triggerDialog).getByText("Command")).toBeVisible();
    expect(within(triggerDialog).getByText("nanobot trigger run trigger-1")).toBeVisible();
    expect(within(triggerDialog).getByRole("button", { name: "Copy" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Run now" })).not.toBeInTheDocument();
    expect(taskMenuItem("Delete")).toBeVisible();

    resetAutomationsView();
    const multiline = "**Build failed** on `main`\n- check [logs](https://example.invalid/logs)\nLine 3";
    const command = 'nanobot trigger trg_build --workspace "/tmp/my app" "message"';
    const multilineView = render(<Harness payload={{ jobs: [{
      ...task, id: "trg_build", name: "Build watcher", kind: "local_trigger", schedule: { kind: "local" },
      payload: { kind: "local_trigger", message: multiline, command },
    }] }} />);
    await user.click(screen.getByRole("button", { name: /Build watcher/ }));
    const multiDialog = screen.getByRole("dialog", { name: "Build watcher" });
    const latestSection = multiDialog.querySelector<HTMLElement>("[data-trigger-latest-message]")!;
    const commandSection = multiDialog.querySelector<HTMLElement>("[data-trigger-command]")!;
    expect(latestSection.compareDocumentPosition(commandSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const preview = multiDialog.querySelector<HTMLElement>("[data-trigger-message-preview] p")!;
    expect(preview.textContent).toBe(multiline);
    expect(preview).toHaveClass("whitespace-pre-wrap");
    expect(preview.querySelector("strong, a, code, ul")).toBeNull();
    expect(within(multiDialog).queryByText("No message received yet")).not.toBeInTheDocument();
    expect(within(commandSection).getByText(command)).toBeVisible();

    multilineView.rerender(<Harness payload={{ jobs: [{
      ...task, id: "trg_build", name: "Build watcher", kind: "local_trigger", schedule: { kind: "local" },
      payload: { kind: "local_trigger", message: "Alert without command" },
    }] }} />);
    expect(multiDialog.querySelector<HTMLElement>("[data-trigger-message-preview] p")?.textContent).toBe("Alert without command");
    expect(within(multiDialog).queryByText("Command")).not.toBeInTheDocument();
    expect(within(multiDialog).queryByText(/nanobot trigger/)).not.toBeInTheDocument();

    resetAutomationsView();
    render(<Harness payload={{ jobs: [{
      ...task, enabled: false, state: {
        last_status: "error", last_error: "Connection interrupted", last_run_at_ms: now - 60_000,
      },
    }, { ...systemTask, state: { last_status: "error" } }] }} />);
    const failedRow = screen.getByRole("button", { name: /PR watch.*Failed/ });
    expect(within(openFilters()).getByRole("menuitemradio", { name: "Needs attention 1" })).toBeVisible();
    fireEvent.click(failedRow);
    const info = screen.getByRole("dialog", { name: "PR watch" });
    expect(within(info).getByText("Failed")).toBeVisible();
    expect(within(info).getByText("Connection interrupted")).toBeVisible();
    expect(within(info).queryByText(/Completed/)).not.toBeInTheDocument();

    resetAutomationsView();
    render(<Harness payload={{ jobs: [{
      ...task, payload: { message: "Long instructions. ".repeat(50) }, state: { next_run_at_ms: now + 540_000 },
    }] }} />);
    fireEvent.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
    const longDialog = screen.getByRole("dialog");
    expect(within(longDialog).queryByText("Not run yet")).not.toBeInTheDocument();
    fireEvent.click(within(longDialog).getByRole("button", { name: "Show more" }));
    expect(within(longDialog).getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
    const disclosure = within(longDialog).getByRole("button", { name: "Task information" });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(within(longDialog).getByText(task.id)).toBeVisible();

    for (const message of ["", "  \n  "]) {
      resetAutomationsView();
      render(<Harness payload={{ jobs: [{ ...task, payload: { message } }] }} />);
      fireEvent.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
      const emptyDialog = screen.getByRole("dialog", { name: "PR watch" });
      expect(within(emptyDialog).queryByText("Task instructions"), JSON.stringify(message)).not.toBeInTheDocument();
      expect(within(emptyDialog).queryByText("Last run"), JSON.stringify(message)).not.toBeInTheDocument();
      expect(within(emptyDialog).getByRole("button", { name: "Edit" }), JSON.stringify(message)).toBeEnabled();
    }
  });

  it("localizes historical results, cron summaries, enable/disable actions, and legacy destination errors in Chinese", async () => {
    const language = i18n.language;
    onTestFinished(async () => { await i18n.changeLanguage(language); });
    await act(() => i18n.changeLanguage("zh-CN"));

    render(<Harness payload={{ jobs: [{ ...task, state: {
      run_history: [{ run_at_ms: now, status: "ok", duration_ms: 0 }],
    } }] }} />);
    fireEvent.click(screen.getByRole("button", { name: /PR watch.*已完成/ }));
    const historyDialog = screen.getByRole("dialog", { name: "PR watch" });
    for (const text of ["运行结果", "已完成", "耗时", "0秒", "此记录未保存回复正文。"]) {
      expect(within(historyDialog).getByText(text)).toBeVisible();
    }
    expect(within(historyDialog).getByRole("link", { name: "打开对话" })).toBeVisible();

    resetAutomationsView();
    const monthlyJob: SessionAutomationJob = { ...task, schedule: { kind: "cron", expr: "30 13 25 * *" } };
    const { unmount } = render(<Harness payload={{ jobs: [monthlyJob] }} />);
    fireEvent.click(screen.getAllByRole("button", { name: /PR watch/ })[0]);
    fireEvent.click(screen.getByRole("button", { name: "任务信息" }));
    expect(screen.getByText("每月 25 日 13:30")).toBeVisible();
    unmount();
    render(<AutomationEditDialog job={monthlyJob} saving={false} onOpenChange={() => {}} onSave={vi.fn()} />);
    expect(screen.getByDisplayValue("30 13 25 * *")).toBeVisible();

    resetAutomationsView();
    const action = vi.fn();
    const { rerender } = render(<Harness payload={{ jobs: [task] }} onAction={action} />);
    expect(screen.getByRole("button", { name: "筛选" })).toBeVisible();
    fireEvent.click(screen.getAllByRole("button", { name: /PR watch/ })[0]);
    expect(screen.getByRole("dialog", { name: "PR watch" })).toBeVisible();
    fireEvent.click(taskMenuItem("停用"));
    expect(action).toHaveBeenLastCalledWith("disable", task);
    const disabledTask = { ...task, enabled: false };
    rerender(<Harness payload={{ jobs: [disabledTask] }} onAction={action} />);
    expect(taskMenuItem("启用")).not.toHaveAttribute("aria-disabled");
    fireEvent.click(taskMenuItem("启用"));
    expect(action).toHaveBeenLastCalledWith("enable", disabledTask);
    expect(i18n.t("settings.automations.status.paused")).toBe("已停用");

    resetAutomationsView();
    render(<Harness payload={{ jobs: [{
      ...task,
      state: {
        ...task.state,
        last_status: "error",
        last_error: "legacy cron payload is missing channel/to; recreate it from a chat session",
      },
    }] }} />);
    fireEvent.click(screen.getAllByRole("button", { name: /PR watch/ })[0]);
    const legacyDialog = screen.getByRole("dialog", { name: "PR watch" });
    expect(within(legacyDialog).getByRole("alert")).toHaveTextContent(
      "这个旧版自动任务缺少发送目标，无法继续运行。请从关联会话中重新创建该任务。",
    );
    expect(legacyDialog).not.toHaveTextContent("legacy cron payload");
  });

  it("renders agenda view instead of collapsing blank at 20px root font size and 780px container width", () => {
    const originalFontSize = document.documentElement.style.fontSize;
    document.documentElement.style.fontSize = "20px";
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 780, 640));
    try {
      render(<Harness payload={{ jobs: [task] }} />);
      expect(document.querySelector(".automation-calendar-agenda")).toBeInTheDocument();
      expect(document.querySelector(".automation-calendar-grid")).toBeNull();
      expect(screen.getByRole("button", { name: /PR watch.*Planned/ })).toBeVisible();
    } finally {
      document.documentElement.style.fontSize = originalFontSize;
    }
  });

  it("scopes automation action errors to their task via Toast and provides accessible field validation, TimezonePicker, and live Cron preview", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const secondTask: SessionAutomationJob = { ...task, id: "task-b", name: "Task B" };
    const onAction = vi.fn();
    const view = render(<Harness payload={{ jobs: [task, secondTask] }} onAction={onAction} />);
    await user.click(screen.getByRole("button", { name: /PR watch.*Planned/ }));
    await user.click(screen.getByRole("button", { name: "Run now" }));
    view.rerender(<Harness payload={{ jobs: [task, secondTask] }} onAction={onAction} error="Run failed on task A" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Run failed on task A");

    await user.click(within(screen.getByRole("dialog", { name: "PR watch" })).getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("button", { name: /Task B.*Planned/ }));
    expect(screen.getByRole("dialog", { name: "Task B" })).toBeVisible();
    expect(screen.queryByText("Run failed on task A")).not.toBeInTheDocument();
    resetAutomationsView();

    const cronJob: SessionAutomationJob = {
      ...task,
      schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" },
    };
    const onSave = vi.fn();
    render(<AutomationEditDialog job={cronJob} saving={false} onOpenChange={() => {}} onSave={onSave} />);
    const dialog = screen.getByRole("dialog", { name: "Edit task" });
    expect(within(dialog).getByRole("radiogroup", { name: "Schedule type" })).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Timezone" })).toHaveTextContent("Asia/Shanghai");
    expect(within(dialog).getByText("Daily at 09:00")).toBeVisible();

    const cronInput = within(dialog).getByRole("textbox", { name: "Cron expression" });
    fireEvent.change(cronInput, { target: { value: "not a cron" } });
    expect(cronInput).toHaveAttribute("aria-invalid", "true");
    const cronErrorId = cronInput.getAttribute("aria-describedby");
    expect(cronErrorId).toBeTruthy();
    expect(document.getElementById(cronErrorId!)).toHaveAttribute("role", "alert");
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();

    fireEvent.change(cronInput, { target: { value: "0 9 * * *" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: "Once" }));
    const nameInput = within(dialog).getByRole("textbox", { name: "Name" });
    fireEvent.change(nameInput, { target: { value: "" } });
    expect(nameInput).toHaveAttribute("aria-invalid", "true");
    const nameErrorId = nameInput.getAttribute("aria-describedby");
    expect(nameErrorId).toBeTruthy();
    expect(document.getElementById(nameErrorId!)).toHaveAttribute("role", "alert");
    expect(within(dialog).getByRole("textbox", { name: "Run date" })).not.toHaveAttribute("aria-describedby");
  });

  it("guards dirty AutomationEditDialog drafts against accidental Escape and backdrop dismissal", async () => {
    const onOpenChange = vi.fn();
    render(<AutomationEditDialog job={task} saving={false} onOpenChange={onOpenChange} onSave={vi.fn()} />);
    const dialog = screen.getByRole("dialog", { name: "Edit task" });
    const nameInput = within(dialog).getByRole("textbox", { name: "Name" });
    fireEvent.change(nameInput, { target: { value: "Edited PR watch" } });

    fireEvent.keyDown(dialog, { key: "Escape" });
    let confirm = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(nameInput).toHaveValue("Edited PR watch");

    fireEvent.pointerDown(dialog.closest("[data-dialog-backdrop]")!);
    confirm = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("projects recurring interval and cron runs across navigated months, respects configured timezone, and derives locale week-start", async () => {
    const language = i18n.language;
    onTestFinished(async () => { await i18n.changeLanguage(language); });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-31T18:00:00Z"));
    const boundary = render(<Harness payload={null} loading />);
    for (const [timezone, month] of [["Asia/Shanghai", "February 2030"], ["America/Los_Angeles", "January 2030"]]) {
      boundary.rerender(<Harness payload={{ jobs: [] }} settingsSnapshot={{
        ...modelSettings, agent: { ...modelSettings.agent, timezone },
      }} />);
      expect(screen.getByRole("heading", { name: month })).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Next month" }));
      fireEvent.click(screen.getByRole("button", { name: "Today" }));
      expect(screen.getByRole("heading", { name: month })).toBeVisible();
    }
    boundary.unmount();

    // The gateway runs Monday at 23:30 UTC, which is Tuesday morning in Shanghai.
    const weekly = {
      ...task, schedule: { kind: "cron", expr: "30 23 * * MON" },
      state: { next_run_at_ms: Date.parse("2030-02-04T23:30:00Z") },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      [weekly.id]: [Date.parse("2030-02-11T23:30:00Z")],
    }));
    render(<Harness token="test" payload={{ jobs: [weekly] }} settingsSnapshot={{
      ...modelSettings, agent: { ...modelSettings.agent, timezone: "Asia/Shanghai" },
    }} />);
    expect(screen.getByRole("button", { name: /PR watch.*07:30 AM.*Planned/ })).toBeVisible();
    const estimate = (await screen.findAllByRole("button", { name: /PR watch.*Scheduled/ }))[0];
    expect({
      date: estimate.closest(".automation-calendar-day")?.querySelector("time")?.dateTime,
      label: estimate.getAttribute("aria-label"),
    }).toEqual({ date: "2030-02-12", label: "PR watch, 07:30 AM, Scheduled" });

    resetAutomationsView();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-31T18:00:00Z"));
    const cronJob: SessionAutomationJob = {
      ...task,
      id: "weekday-cron",
      name: "Weekday standup",
      schedule: { kind: "cron", expr: "30 9 * * 1-5", tz: "Asia/Shanghai" },
      state: { next_run_at_ms: Date.parse("2030-02-01T01:30:00Z") },
    };
    const intervalJob: SessionAutomationJob = {
      ...task,
      id: "daily-interval",
      name: "Daily backup",
      schedule: { kind: "every", every_ms: 86_400_000 },
      state: { next_run_at_ms: Date.parse("2030-02-01T02:00:00Z") },
    };
    const tzSettings = {
      ...modelSettings,
      agent: { ...modelSettings.agent, timezone: "Asia/Shanghai" },
    } as SettingsPayload;

    const march = Array.from({ length: 31 }, (_, day) => Date.UTC(2030, 2, day + 1, 1, 30));
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async url => {
      const query = new URL(String(url), "http://localhost").searchParams;
      if (query.get("start") !== "2030-02-24") return Response.json({});
      expect(query.get("days")).toBe("42");
      expect(query.get("tz")).toBe("Asia/Shanghai");
      return Response.json({
        [cronJob.id]: march.filter(ms => ![0, 6].includes(new Date(ms).getUTCDay())),
        [intervalJob.id]: march.map(ms => ms + 1_800_000),
      });
    });
    const calendar = render(<Harness token="test" payload={{ jobs: [cronJob, intervalJob] }} settingsSnapshot={tzSettings} />);
    const tzFooter = document.querySelector("[data-automation-calendar-timezone]");
    expect(tzFooter).toHaveAttribute("data-automation-calendar-timezone", "Asia/Shanghai");
    expect(tzFooter).toHaveTextContent("Timezone: Asia/Shanghai");

    // Advance to next month and verify projected recurring runs populate instead of empty state.
    fireEvent.click(screen.getByRole("button", { name: "Next month" }));
    expect(screen.queryByText("No runs in this month.")).not.toBeInTheDocument();
    const projectedCron = await screen.findAllByRole("button", { name: /Weekday standup.*09:30 AM.*Scheduled/ });
    calendar.rerender(<Harness token="test" payload={{ jobs: [{ ...cronJob }, { ...intervalJob }] }} settingsSnapshot={tzSettings} />);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(projectedCron.length).toBeGreaterThanOrEqual(18);
    expect(projectedCron[0]).toHaveAttribute("data-projected", "true");
    const projectedInterval = screen.getAllByRole("button", { name: /Daily backup.*Scheduled/ });
    expect(projectedInterval.length).toBeGreaterThanOrEqual(28);
    fireEvent.click(projectedCron[0]);
    expect(screen.getByRole("dialog", { name: "Weekday standup" })).toBeVisible();

    // Verify locale-derived week-start: Sunday in en / ja, Monday in zh-CN / fr.
    for (const [locale, expectedFirstDay] of [
      ["en", new Intl.DateTimeFormat("en", { weekday: "short" }).format(new Date(2026, 0, 4, 12))],
      ["ja", new Intl.DateTimeFormat("ja", { weekday: "short" }).format(new Date(2026, 0, 4, 12))],
      ["zh-CN", new Intl.DateTimeFormat("zh-CN", { weekday: "short" }).format(new Date(2026, 0, 5, 12))],
      ["fr", new Intl.DateTimeFormat("fr", { weekday: "short" }).format(new Date(2026, 0, 5, 12))],
    ] as const) {
      resetAutomationsView();
      await act(() => i18n.changeLanguage(locale));
      render(<Harness payload={{ jobs: [cronJob] }} settingsSnapshot={tzSettings} />);
      const firstHeader = document.querySelector(".automation-calendar-weekdays > div");
      expect(firstHeader?.textContent, locale).toBe(expectedFirstDay);
    }
  });
});
