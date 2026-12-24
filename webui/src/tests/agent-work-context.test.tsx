import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { AgentWorkProvider } from "@/components/agents/AgentWorkContext";
import { PendingWorkButton, WorkSummary } from "@/components/agents/WorkSummary";
import { ThreadQuestions } from "@/components/agents/ThreadQuestions";
import type { AgentWorkTask } from "@/lib/endpoints/agents";

const client = vi.hoisted(() => ({ status: "open", onStatus: () => () => {}, requestMutation: vi.fn(),
  onRunCompletion: () => () => {}, onRunStatus: () => () => {}, onSessionsChanged: vi.fn(() => () => {}),
}));
vi.mock("@/providers/ClientProvider", () => ({ useClient: () => ({ client }) }));

const pending: AgentWorkTask = {
  task_id: "task", agent_id: "a", agent_name: "Ming", source_key: "websocket:source", session_key: "websocket:work",
  title: "Compare", status: "waiting_user", run_id: "agent:question", updated_at: "2026-01-01", result: "",
  steps: [], question: { id: "question", text: "Change the budget?", options: ["Keep 300", "Raise to 329"] },
  artifacts: [{ artifact_id: "report", title: "Price comparison", created_at: "2026-01-01" }],
};
const openWork = vi.fn();
function view(enabled = true) {
  return <AgentWorkProvider enabled={enabled} openWork={openWork} openSession={vi.fn()}>
    <PendingWorkButton /><WorkSummary /><ThreadQuestions source="websocket:source" /><ThreadQuestions source="websocket:other" />
  </AgentWorkProvider>;
}

beforeEach(() => { client.requestMutation.mockReset(); openWork.mockReset(); });

it("does not request work or show private questions without the advertised capability", async () => {
  const { rerender } = render(view(false));
  expect(client.requestMutation).not.toHaveBeenCalled();
  client.requestMutation.mockResolvedValue({ tasks: [pending] });
  rerender(view());
  await screen.findByTestId("thread-questions");
  rerender(view(false));
  expect(screen.queryByText("Change the budget?")).toBeNull();
});

it("routes the same question and report from the overview, and answers only from the assigning topic", async () => {
  const user = userEvent.setup();
  client.requestMutation.mockResolvedValueOnce({ tasks: [pending] }).mockResolvedValueOnce({ ok: true })
    .mockResolvedValue({ tasks: [{ ...pending, status: "active", question: null }] });
  render(view());
  const summary = within(await screen.findByTestId("agent-work-summary"));
  await user.click(summary.getByText("Change the budget?"));
  expect(openWork).toHaveBeenCalledWith("task", undefined);
  await user.click(summary.getByText("Price comparison"));
  expect(openWork).toHaveBeenCalledWith("task", "report");
  const thread = within(screen.getByTestId("thread-questions"));
  await user.click(thread.getByText("Raise to 329"));
  expect(client.requestMutation).toHaveBeenCalledWith("agents.answer", {
    task_id: "task", question_id: "question", reply: "#2",
  }, expect.any(Number));
  await waitFor(() => expect(screen.queryByTestId("thread-questions")).toBeNull());
  expect(summary.getByText("Price comparison")).toBeInTheDocument();
});

it("picks up a new question on a session event even when no worker was running on mount", async () => {
  let changed = () => {};
  client.onSessionsChanged.mockImplementationOnce((...args: unknown[]) => {
    changed = args[0] as () => void;
    return () => {};
  });
  client.requestMutation.mockResolvedValueOnce({ tasks: [] }).mockResolvedValue({ tasks: [pending] });
  render(view());
  await act(async () => { changed(); });
  await screen.findByTestId("thread-questions");
});
