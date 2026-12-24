import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ContextType } from "react";

import AgentWorkBoard from "@/components/agents/AgentWorkBoard";
import { AgentWorkContext } from "@/components/agents/AgentWorkContext";
import { AgentWorkQuestion } from "@/components/agents/AgentWorkQuestion";
import type { AgentWorkTask } from "@/lib/endpoints/agents";

type Work = NonNullable<ContextType<typeof AgentWorkContext>>;
const report = { artifact_id: "compare", title: "Price comparison", created_at: "2026-04-02T08:00:00Z" };
const log = { artifact_id: "logs", title: "Build log", created_at: "2026-04-02T07:00:00Z" };
const question = { id: "question", text: "Raise the budget?", options: ["Keep 300", "Raise to 329"] };
const budget: AgentWorkTask = {
  task_id: "budget", agent_id: "shop", agent_name: "Ming", title: "Headphones", run_id: "q1",
  source_key: "websocket:original", session_key: "websocket:headphones", status: "waiting_user",
  updated_at: "2026-04-02T09:00:00Z", steps: [], result: "", question, artifacts: [report],
};
const build: AgentWorkTask = {
  ...budget, task_id: "build", agent_id: "test", agent_name: "Lin", title: "Windows build", run_id: "ci",
  session_key: "websocket:build", status: "blocked", question: null, artifacts: [log], result: "No CI runner available",
  steps: [{ text: "Check scripts", status: "done" }, { text: "Start CI", status: "active" }, { text: "Install", status: "pending" }],
};

function context(tasks = [build, budget]) {
  return {
    tasks, busy: false, loading: false, error: false, refresh: vi.fn(),
    answer: vi.fn<Work["answer"]>().mockResolvedValue(true), followUp: vi.fn<Work["followUp"]>().mockResolvedValue(true),
    stop: vi.fn<Work["stop"]>().mockResolvedValue(true), openSession: vi.fn(), openWork: vi.fn(),
    readArtifact: vi.fn<Work["readArtifact"]>().mockResolvedValue("Report body"), hasRead: (id: string) => id === "logs",
  } satisfies Work;
}

function board(work: Work, taskId?: string, artifactId?: string) {
  return <AgentWorkContext.Provider value={work}><AgentWorkBoard taskId={taskId} artifactId={artifactId} /></AgentWorkContext.Provider>;
}

const region = (name: string) => within(screen.getByRole("region", { name }));
const detail = () => region("Work details");
const button = (name: string) => screen.getByRole("button", { name });
afterEach(() => { vi.restoreAllMocks(); });

it("prioritizes questions and groups results by creation time independently of task status and agent", async () => {
  const user = userEvent.setup();
  const work = context([build, budget,
    { ...build, task_id: "failure", status: "failed", title: "Upload", artifacts: [] },
    { ...build, task_id: "active", status: "active", title: "Prepare", artifacts: [] },
    { ...budget, task_id: "done", status: "completed", question: null, title: "Research",
      artifacts: [{ artifact_id: "notes", title: "Notes", created_at: "2026-04-02T08:30:00+01:00" }] },
  ]);
  render(board(work));
  expect(detail().getByRole("heading", { name: question.text })).toBeVisible();
  expect(region("Needs my attention").getAllByRole("button")).toHaveLength(1);
  expect(region("Following").getAllByRole("button").map(row => row.textContent)).toEqual([
    expect.stringContaining("Windows build"), expect.stringContaining("Upload"), expect.stringContaining("Prepare"),
  ]);
  expect(region("Finished").getByRole("button", { name: /Research/ })).toBeVisible();
  const results = region("Recent results").getAllByRole("button");
  expect(results[0]).toHaveTextContent("Price comparison");
  expect(results[0]).toHaveTextContent("New");
  expect(results[1]).toHaveTextContent("Notes");
  expect(results[2]).toHaveTextContent("Build log");
  expect(results[2]).not.toHaveTextContent("New");
  await user.click(screen.getByRole("combobox", { name: "All agents" }));
  await user.click(screen.getByRole("option", { name: "Lin" }));
  expect(screen.queryByRole("region", { name: "Needs my attention" })).toBeNull();
  expect(region("Recent results").getAllByRole("button")).toHaveLength(1);
  expect(detail().getByRole("heading", { name: build.title })).toBeVisible();
  expect(work.readArtifact).not.toHaveBeenCalled();
});

it("reuses the inline question to send indexed choices or actual text and isolates successive questions", async () => {
  const work = context();
  const inline = (task: AgentWorkTask, busy = false) => (
    <AgentWorkContext.Provider value={{ ...work, busy }}><AgentWorkQuestion task={task} /></AgentWorkContext.Provider>
  );
  const { rerender } = render(inline(budget));
  expect(screen.getByText("For clarification only, not authorization")).toBeVisible();
  fireEvent.click(button("Raise to 329"));
  expect(work.answer).toHaveBeenCalledWith(budget, "#2");
  fireEvent.click(button("Custom reply"));
  expect(button("Send")).toBeDisabled();
  const text = screen.getByRole("textbox", { name: "Reply" });
  fireEvent.change(text, { target: { value: "  Try 310  " } });
  rerender(inline({ ...budget }, true));
  expect(button("Send")).toBeDisabled();
  expect(button("Keep 300")).toBeDisabled();
  rerender(inline(budget));
  work.answer.mockResolvedValueOnce(false);
  await userEvent.click(button("Send"));
  expect(work.answer).toHaveBeenLastCalledWith(budget, "Try 310");
  expect(text).toHaveValue("  Try 310  ");
  rerender(inline({ ...budget, question: { id: "next", text: "Which color?", options: [] } }));
  expect(screen.getByRole("textbox")).toHaveValue("");
  expect(work.followUp).not.toHaveBeenCalled();
  rerender(inline(build));
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("keeps a draft through a report round trip and does not re-read on catalogue or read-state refresh", async () => {
  const work = context();
  const { rerender } = render(board(work));
  fireEvent.click(button("Custom reply"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Try a different shop" } });
  expect(work.readArtifact).not.toHaveBeenCalled();
  fireEvent.click(detail().getByRole("button", { name: /Price comparison/ }));
  expect(await screen.findByText("Report body")).toBeVisible();
  expect(work.readArtifact).toHaveBeenCalledWith(budget, report);
  rerender(board({ ...work, tasks: [{ ...budget, artifacts: [{ ...report }] }, build], hasRead: () => true }));
  expect(work.readArtifact).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(button("Back"));
  expect(screen.getByRole("textbox")).toHaveValue("Try a different shop");
  expect(work.answer).not.toHaveBeenCalled();
});

it("keeps the selected task when another question arrives and never invents plan steps", () => {
  const work = context([budget]);
  const { rerender } = render(board(work));
  const next = { ...budget, task_id: "color", title: "Colors", artifacts: [], question: { ...question, id: "second", text: "Which color?" } };
  rerender(board({ ...work, tasks: [next, { ...budget }] }));
  expect(detail().getByRole("heading", { name: question.text })).toBeVisible();
  expect(detail().queryByRole("list")).toBeNull();
  fireEvent.click(button("Keep 300"));
  expect(work.answer).toHaveBeenCalledWith(budget, "#1");
});

it("opens a requested result, retries failures and never paints another task's late response", async () => {
  const work = context();
  let finish!: (text: string) => void;
  work.readArtifact.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(null);
  const { rerender } = render(board(work, build.task_id, log.artifact_id));
  expect(work.readArtifact).toHaveBeenCalledWith(build, log);
  rerender(board(work, budget.task_id, report.artifact_id));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Report body")).toBeVisible();
  await act(async () => finish("Old content"));
  expect(screen.queryByText("Old content")).toBeNull();
  fireEvent.click(detail().getByRole("button", { name: question.text }));
  expect(button("Keep 300")).toBeVisible();
});

it("shows actual status and steps, directs follow-up to that task and distinguishes both sessions", async () => {
  const work = context();
  const { rerender } = render(board(work, build.task_id));
  expect(detail().getByText("Blocked")).toBeVisible();
  expect(detail().getByText(build.result)).toBeVisible();
  const steps = detail().getAllByRole("listitem");
  expect(steps[0]).toHaveTextContent("Completed");
  expect(steps[1]).toHaveAttribute("aria-current", "step");
  expect(steps[2]).toHaveTextContent("Waiting");
  expect(screen.queryByRole("button", { name: "Stop following" })).toBeNull();
  fireEvent.click(button("Original topic"));
  fireEvent.click(button("Work session"));
  expect(work.openSession.mock.calls).toEqual([[build.source_key], [build.session_key]]);
  fireEvent.click(button("Continue chat"));
  const text = screen.getByRole("textbox", { name: "Add instructions" });
  fireEvent.change(text, { target: { value: "Use Linux" } });
  rerender(board({ ...work, tasks: [budget, { ...build }] }, build.task_id));
  await userEvent.click(button("Send"));
  expect(work.followUp).toHaveBeenCalledWith(build, "Use Linux");
  expect(work.answer).not.toHaveBeenCalled();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(detail().getByText("Blocked")).toBeVisible();
});

it("confirms before stopping and never confirms a new run in place of an earlier one", async () => {
  const work = context();
  const { rerender } = render(board(work, budget.task_id));
  expect(screen.queryByRole("button", { name: "Continue chat" })).toBeNull();
  fireEvent.click(button("Stop following"));
  expect(screen.getByRole("alertdialog")).toHaveTextContent(budget.title);
  const running: AgentWorkTask = { ...budget, status: "active", run_id: "next", question: null };
  rerender(board({ ...work, tasks: [running] }, budget.task_id));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(work.stop).not.toHaveBeenCalled();
  expect(button("Continue chat")).toBeEnabled();
  fireEvent.click(button("Stop following"));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Stop following" }));
  expect(work.stop).toHaveBeenCalledWith(running);
  expect(detail().getByText("Running")).toBeVisible();
});

it("starts with just the list in a narrow panel and returns to the selected row after reading", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390);
  render(board(context()));
  expect(screen.queryByRole("region", { name: "Work details" })).toBeNull();
  const row = region("Needs my attention").getByRole("button");
  fireEvent.click(row);
  expect(screen.queryByRole("complementary")).toBeNull();
  fireEvent.click(detail().getByRole("button", { name: /Price comparison/ }));
  expect(await screen.findByText("Report body")).toBeVisible();
  fireEvent.click(button("Back"));
  expect(button("Keep 300")).toBeVisible();
  fireEvent.click(button("Back"));
  expect(row).toHaveFocus();
  expect(screen.queryByRole("region", { name: "Work details" })).toBeNull();
});

it("distinguishes an empty board from a failed request and retries through the parent", () => {
  const work = context([]);
  const { rerender } = render(board(work));
  expect(screen.getByRole("status")).toHaveTextContent("No work yet");
  rerender(board({ ...work, error: true }));
  fireEvent.click(button("Retry"));
  expect(work.refresh).toHaveBeenCalledTimes(1);
});
