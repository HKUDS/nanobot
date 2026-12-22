import type { AgentDirectory, AgentProfile } from "../../../../packages/client-events/agents";
import { mutation, type WebUIMutationTransport } from "./transport";

export { AGENTS_CAPABILITY, agentStatuses, type AgentDirectory, type AgentProfile, type AgentSession }
  from "../../../../packages/client-events/agents";

export function listAgents(client: WebUIMutationTransport) {
  return mutation<AgentDirectory>(client, "agents.list");
}

export function saveAgent(client: WebUIMutationTransport, agent: Partial<AgentProfile>) {
  return mutation<{ agent: AgentProfile }>(client, "agents.save", { agent });
}

export function setDefaultAgent(client: WebUIMutationTransport, agentId: string) {
  return mutation<{ default_id: string }>(client, "agents.default", { agent_id: agentId });
}

export function openAgent(client: WebUIMutationTransport, agentId: string, mode: "home" | "new",
  options?: { title?: string; workspace?: string }) {
  return mutation<{ session_key: string }>(client, "agents.open", { agent_id: agentId, mode, ...options });
}

export function stopAgentWork(client: WebUIMutationTransport, sessionKey: string) {
  return mutation<{ stopped: boolean }>(client, "agents.stop", { session_key: sessionKey });
}
