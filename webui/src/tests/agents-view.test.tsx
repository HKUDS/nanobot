import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import AgentsView from "@/components/session/AgentsView";
import type { AgentDirectory, AgentProfile } from "@/lib/endpoints/agents";

const client = vi.hoisted(() => ({ status: "open", onStatus: () => () => {}, requestMutation: vi.fn() }));
vi.mock("@/providers/ClientProvider", () => ({ useClient: () => ({ client }) }));

const agent: AgentProfile = {
  id: "a", name: "小明", description: "", instructions: "", archived: false,
  workspace: null, model_preset: null, disabled_tools: [], disabled_skills: [], allow_remote: false, share_user: false,
};
const directory: AgentDirectory = {
  agents: [{ ...agent, id: "default", name: "nanobot" }, agent], default_id: "default",
  sessions: [{ agent_id: agent.id, title: "Review", session_key: "websocket:review", agent_home: false,
    status: "active", delegated_from: null, agent_ref: null, updated_at: "2026-06-01" }],
};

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
  const { id, archived, ...defaults } = agent;
  expect(client.requestMutation).toHaveBeenCalledWith("agents.save", { agent: { ...defaults, name: "Writer" } }, expect.any(Number));
  await user.click(within(card).getByRole("button", { name: "More" }));
  await user.click(screen.getByRole("menuitem", { name: "Edit agent" }));
  await user.type(screen.getByLabelText("Disabled tools"), "exec, read_file");
  await user.click(screen.getByLabelText("Allow access from messaging channels"));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(client.requestMutation).toHaveBeenCalledWith("agents.save", {
    agent: { ...defaults, id, disabled_tools: ["exec", "read_file"], allow_remote: true },
  }, expect.any(Number));
});

it("navigates by session key and stops only the selected work", async () => {
  const onSelect = vi.fn();
  render(<AgentsView onSelectSession={onSelect} />);
  fireEvent.click(await screen.findByRole("button", { name: /Review/ }));
  expect(onSelect).toHaveBeenCalledWith("websocket:review");
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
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
