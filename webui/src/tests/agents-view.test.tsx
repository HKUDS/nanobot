import type { ContextType } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import AgentsView from "@/components/agents/AgentsView";
import AgentWorkspace from "@/components/agents/AgentWorkspace";
import { AgentWorkContext } from "@/components/agents/AgentWorkContext";
import { ToastProvider } from "@/components/ui/toast";
import type { AgentDirectory, AgentProfile, AgentWorkTask } from "@/lib/endpoints/agents";

const client = vi.hoisted(() => ({ status: "open", onStatus: () => () => {}, requestMutation: vi.fn() }));
vi.mock("@/providers/ClientProvider", () => ({ useClient: () => ({ client }) }));

type Work = NonNullable<ContextType<typeof AgentWorkContext>>;

const defaults = {
  name: "小明", description: "", instructions: "", workspace: null, model_preset: null,
  disabled_tools: [], disabled_skills: [], allow_remote: false, share_user: false,
};
const agent: AgentProfile = { ...defaults, id: "a", archived: false };
const directory: AgentDirectory = {
  agents: [{ ...agent, id: "default", name: "nanobot" }, agent], default_id: "default",
  sessions: [{ agent_id: agent.id, title: "Review", session_key: "websocket:review", agent_home: false,
    status: "active", delegated_from: null, agent_ref: null, updated_at: "2026-06-01" }],
};

function workContext(overrides: Partial<Work> = {}): Work {
  return {
    tasks: [],
    busy: false,
    loading: false,
    error: false,
    refresh: vi.fn(),
    answer: vi.fn<Work["answer"]>().mockResolvedValue(true),
    followUp: vi.fn<Work["followUp"]>().mockResolvedValue(true),
    stop: vi.fn<Work["stop"]>().mockResolvedValue(true),
    openSession: vi.fn(),
    openWork: vi.fn(),
    readArtifact: vi.fn<Work["readArtifact"]>().mockResolvedValue("Report"),
    hasRead: () => false,
    ...overrides,
  };
}

function makeTask(overrides: Partial<AgentWorkTask> = {}): AgentWorkTask {
  return {
    task_id: "task-1",
    agent_id: "a",
    agent_name: "小明",
    source_key: "websocket:source",
    session_key: "websocket:work-1",
    title: "Release audit",
    status: "active",
    run_id: "run-1",
    updated_at: "2026-06-01T10:00:00Z",
    result: "",
    question: null,
    steps: [],
    artifacts: [],
    ...overrides,
  };
}

beforeEach(() => {
  client.requestMutation.mockReset().mockImplementation(async (action: string) => {
    if (action === "agents.list") return directory;
    if (action === "agents.open") return { session_key: "websocket:home" };
    if (action === "agents.stop") return { stopped: true };
    return { agent };
  });
});

it("creates with only a name and edits restrictions without replacing the agent ID", async () => {
  const user = userEvent.setup();
  render(<AgentsView onSelectSession={vi.fn()} />);
  const card = await screen.findByRole("article", { name: agent.name });
  await user.click(screen.getByRole("button", { name: "Create agent" }));
  const save = screen.getByRole("button", { name: "Save" });
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Writer" } });
  await user.click(save);
  expect(client.requestMutation).toHaveBeenCalledWith("agents.save", { agent: { ...defaults, name: "Writer" } }, expect.any(Number));
  await user.click(within(card).getByRole("button", { name: "More" }));
  await user.click(screen.getByRole("menuitem", { name: "Edit agent" }));
  await user.type(screen.getByLabelText("Disabled tools"), "exec, read_file");
  await user.click(screen.getByLabelText("Allow access from messaging channels"));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(client.requestMutation).toHaveBeenCalledWith("agents.save", {
    agent: { ...defaults, id: agent.id, disabled_tools: ["exec", "read_file"], allow_remote: true },
  }, expect.any(Number));
});

it("navigates by session key and confirms before stopping only the selected work", async () => {
  const onSelect = vi.fn();
  render(<AgentsView onSelectSession={onSelect} />);
  fireEvent.click(await screen.findByRole("button", { name: /Review/ }));
  expect(onSelect).toHaveBeenCalledWith("websocket:review");
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  const confirmDialog = screen.getByRole("alertdialog");
  expect(confirmDialog).toHaveTextContent("Stop this work?");
  expect(confirmDialog).toHaveTextContent("Review");
  expect(client.requestMutation).not.toHaveBeenCalledWith("agents.stop", expect.anything(), expect.anything());
  fireEvent.click(within(confirmDialog).getByRole("button", { name: "Stop" }));
  expect(client.requestMutation).toHaveBeenCalledWith("agents.stop", { session_key: "websocket:review" }, expect.any(Number));
  const home = screen.getByRole("button", { name: agent.name });
  await waitFor(() => expect(home).toBeEnabled());
  fireEvent.click(home);
  expect(client.requestMutation).toHaveBeenCalledWith("agents.open", { agent_id: agent.id, mode: "home" }, expect.any(Number));
  await waitFor(() => expect(onSelect).toHaveBeenCalledWith("websocket:home"));
  const card = screen.getByRole("article", { name: agent.name });
  fireEvent.click(within(card).getByRole("button", { name: "New work" }));
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Research" } });
  fireEvent.click(screen.getByRole("button", { name: "Open chat" }));
  expect(client.requestMutation).toHaveBeenCalledWith("agents.open", {
    agent_id: agent.id, mode: "new", title: "Research",
  }, expect.any(Number));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("avoids tab-flip flash during initial work load, latches settled tab, and shows uncluttered attention badges", async () => {
  const { rerender, container } = render(
    <AgentWorkContext.Provider value={workContext({ loading: true, tasks: [] })}>
      <AgentWorkspace hostChromeInset onSelectSession={vi.fn()} />
    </AgentWorkContext.Provider>,
  );

  // While initial work state is loading without an explicit target, neither board nor directory flashes.
  expect(screen.getByRole("status")).toHaveTextContent("Loading");
  expect(screen.queryByRole("heading", { name: "Agents" })).toBeNull();
  expect(screen.queryByRole("complementary", { name: "Work" })).toBeNull();
  expect(container.querySelector(".pt-\\[4\\.25rem\\]")).not.toBeNull();

  // Resolving to empty work opens Manage agents and stays there even if work briefly reloads later.
  rerender(
    <AgentWorkContext.Provider value={workContext({ loading: false, tasks: [] })}>
      <AgentWorkspace hostChromeInset onSelectSession={vi.fn()} />
    </AgentWorkContext.Provider>,
  );
  expect(await screen.findByRole("heading", { name: "Agents" })).toBeVisible();
  expect(screen.getByRole("tab", { name: "Manage agents" })).toHaveAttribute("aria-selected", "true");

  rerender(
    <AgentWorkContext.Provider value={workContext({ loading: true, tasks: [] })}>
      <AgentWorkspace hostChromeInset onSelectSession={vi.fn()} />
    </AgentWorkContext.Provider>,
  );
  expect(screen.getByRole("heading", { name: "Agents" })).toBeVisible();

  // When both pending questions and unread artifacts exist, show only the pending count pill (no mystery dot)
  // while describing both signals in the Work tab's accessible label.
  const pendingTask = makeTask({
    status: "waiting_user",
    question: { id: "q1", text: "Ship preview?", options: ["Yes", "No"] },
    artifacts: [{ artifact_id: "art-1", title: "Audit report", created_at: "2026-06-01T11:00:00Z" }],
  });
  rerender(
    <AgentWorkContext.Provider value={workContext({ loading: false, tasks: [pendingTask] })}>
      <AgentWorkspace hostChromeInset onSelectSession={vi.fn()} />
    </AgentWorkContext.Provider>,
  );
  expect(screen.getByTestId("agent-work-pending-badge")).toHaveTextContent("1");
  expect(screen.queryByTestId("agent-work-unread-dot")).toBeNull();
  expect(screen.getByRole("tab", { name: "Work: Needs my attention (1), New results (1)" })).toBeInTheDocument();

  // When only unread completed results exist, display the teal unread dot.
  rerender(
    <AgentWorkContext.Provider
      value={workContext({
        loading: false,
        tasks: [makeTask({ status: "completed", artifacts: [{ artifact_id: "art-2", title: "Summary", created_at: "2026-06-01T12:00:00Z" }] })],
      })}
    >
      <AgentWorkspace hostChromeInset onSelectSession={vi.fn()} />
    </AgentWorkContext.Provider>,
  );
  expect(screen.getByTestId("agent-work-unread-dot")).toBeInTheDocument();
  expect(screen.queryByTestId("agent-work-pending-badge")).toBeNull();

  // Failed/blocked tasks without pending questions still surface an issue badge.
  rerender(
    <AgentWorkContext.Provider value={workContext({ loading: false, tasks: [makeTask({ status: "failed" })] })}>
      <AgentWorkspace hostChromeInset onSelectSession={vi.fn()} />
    </AgentWorkContext.Provider>,
  );
  expect(screen.getByTestId("agent-work-issue-badge")).toHaveTextContent("1");
});

it("sorts default active agent first, makes Awaiting reply clickable, collapses archived agents with toast feedback, and separates home vs work sessions", async () => {
  const user = userEvent.setup();
  const openWork = vi.fn();
  const richDirectory: AgentDirectory = {
    default_id: "default",
    agents: [
      { ...defaults, id: "legacy", name: "legacy-bot", description: "Old helper", archived: true },
      {
        ...defaults,
        id: "reviewer",
        name: "reviewer",
        description: "Audits pull requests",
        model_preset: "reasoning",
        workspace: "/code/nanobot",
        allow_remote: true,
        archived: false,
      },
      { ...defaults, id: "default", name: "nanobot", description: "Default assistant", archived: false },
    ],
    sessions: [
      {
        agent_id: "default",
        title: "Daily coordination",
        session_key: "websocket:home-default",
        agent_home: true,
        status: "idle",
        delegated_from: null,
        agent_ref: null,
        updated_at: "2026-06-01T08:00:00Z",
      },
      {
        agent_id: "reviewer",
        title: "PR #7508 review",
        session_key: "websocket:work-pr",
        agent_home: false,
        status: "waiting_user",
        delegated_from: "websocket:home-default",
        agent_ref: "#1",
        updated_at: "2026-06-01T09:00:00Z",
      },
    ],
  };
  client.requestMutation.mockImplementation(async (action: string) => {
    if (action === "agents.list") return richDirectory;
    return { agent: richDirectory.agents[0] };
  });

  const pendingTask = makeTask({
    task_id: "task-review",
    agent_id: "reviewer",
    agent_name: "reviewer",
    status: "waiting_user",
    question: { id: "q-review", text: "Ship preview build?", options: ["Yes", "No"] },
  });

  render(
    <ToastProvider>
      <AgentWorkContext.Provider value={workContext({ tasks: [pendingTask], openWork })}>
        <AgentsView onSelectSession={vi.fn()} />
      </AgentWorkContext.Provider>
    </ToastProvider>,
  );

  // Active cards appear with Default first; archived card starts collapsed inside Disclosure.
  const activeArticles = await screen.findAllByRole("article");
  expect(activeArticles.map(node => node.getAttribute("aria-label"))).toEqual(["nanobot", "reviewer"]);

  const reviewerCard = screen.getByRole("article", { name: "reviewer" });
  expect(within(reviewerCard).getByText("reasoning")).toBeVisible();
  expect(within(reviewerCard).getByText("/code/nanobot")).toBeVisible();
  expect(within(reviewerCard).getByText("Channels")).toBeVisible();

  // Clicking the Awaiting reply pill jumps directly into that pending question in Work.
  const awaitingButton = within(reviewerCard).getByRole("button", { name: "Awaiting reply" });
  expect(awaitingButton).toHaveAttribute("title", "Ship preview build?");
  await user.click(awaitingButton);
  expect(openWork).toHaveBeenCalledWith("task-review");

  // Topics panel separates direct Ongoing chats from delegated Work sessions.
  const topics = screen.getByRole("region", { name: "Topics" });
  expect(within(topics).getByRole("heading", { name: /Ongoing chat/ })).toBeVisible();
  expect(within(topics).getByRole("heading", { name: /Work session/ })).toBeVisible();
  expect(within(topics).getByRole("button", { name: /Daily coordination/ })).toBeVisible();
  expect(within(topics).getByRole("button", { name: /PR #7508 review/ })).toBeVisible();

  // Expanding Archived reveals the muted archived card and Restore action with toast feedback.
  const archivedToggle = screen.getByRole("button", { name: /Archived/ });
  expect(archivedToggle).toHaveAttribute("aria-expanded", "false");
  await user.click(archivedToggle);
  expect(archivedToggle).toHaveAttribute("aria-expanded", "true");
  const archivedCard = screen.getByRole("article", { name: "legacy-bot" });
  await user.click(within(archivedCard).getByRole("button", { name: "Restore" }));
  expect(client.requestMutation).toHaveBeenCalledWith(
    "agents.save",
    { agent: { id: "legacy", archived: false } },
    expect.any(Number),
  );
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Restore"));
});

it("supports live mention preview, duplicate/invalid name alerts, preset Select, and whole-row toggle switches in AgentForm", async () => {
  const user = userEvent.setup();
  render(<AgentsView onSelectSession={vi.fn()} presets={["fast", "reasoning"]} />);
  await screen.findByRole("article", { name: agent.name });

  await user.click(screen.getByRole("button", { name: "Create agent" }));
  const nameInput = screen.getByLabelText("Name");
  const save = screen.getByRole("button", { name: "Save" });

  // Invalid space triggers alert and disables Save.
  fireEvent.change(nameInput, { target: { value: "bad name" } });
  expect(screen.getByRole("alert")).toHaveTextContent("Use a unique name without spaces, @ or brackets");
  expect(save).toBeDisabled();
  expect(screen.queryByTestId("agent-mention-preview")).toBeNull();

  // Case-insensitive duplicate name triggers alert and disables Save.
  fireEvent.change(nameInput, { target: { value: "NANOBOT" } });
  expect(screen.getByRole("alert")).toBeVisible();
  expect(save).toBeDisabled();

  // Valid name displays live @[name] preview and enables Save.
  fireEvent.change(nameInput, { target: { value: "planner" } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByTestId("agent-mention-preview")).toHaveTextContent("@[planner]");
  expect(save).toBeEnabled();

  // First-party Select picks a configured model preset.
  await user.click(screen.getByRole("combobox", { name: "Model preset" }));
  await user.click(screen.getByRole("option", { name: "reasoning" }));

  // Clicking the label text for a whole-row toggle switches it cleanly once (no double toggle).
  const shareLabel = screen.getByText("Share my user profile with this agent", { selector: "label" });
  const shareSwitch = screen.getByRole("switch", { name: "Share my user profile with this agent" });
  expect(shareSwitch).toHaveAttribute("aria-checked", "false");
  await user.click(shareLabel);
  expect(shareSwitch).toHaveAttribute("aria-checked", "true");

  await user.click(save);
  expect(client.requestMutation).toHaveBeenCalledWith("agents.save", {
    agent: {
      ...defaults,
      name: "planner",
      model_preset: "reasoning",
      share_user: true,
    },
  }, expect.any(Number));
});
