import { mutation, type WebUIMutationTransport } from "./transport";

export const AGENTS_CAPABILITY = "webui.agents.v1";

export interface AgentProfile {
  id: string;
  name: string;
  description: string;
  instructions: string;
  workspace: string | null;
  model_preset: string | null;
  archived: boolean;
  disabled_tools: string[];
  disabled_skills: string[];
  allow_remote: boolean;
  share_user: boolean;
}

export const agentStatuses = ["active", "blocked", "idle", "completed", "failed", "cancelled"] as const;
export interface AgentSession {
  session_key: string;
  agent_id: string;
  title: string;
  agent_home: boolean;
  delegated_from: string | null;
  agent_ref: string | null;
  status: typeof agentStatuses[number];
  updated_at: string;
}

export interface AgentDirectory {
  agents: AgentProfile[];
  default_id: string;
  sessions: AgentSession[];
}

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
