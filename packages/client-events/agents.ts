/** Named agent wire contract shared by the WebUI and native TUI. */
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

export const agentStatuses = ["active", "waiting_user", "blocked", "idle", "completed", "failed", "cancelled"] as const;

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
