import type { AgentDirectory, AgentProfile, AgentWorkTask } from "../../../../packages/client-events/agents";
import { mutation, type WebUIMutationTransport } from "./transport";

export { AGENTS_CAPABILITY, AGENT_WORK_CAPABILITY, agentStatuses, type AgentDirectory, type AgentProfile,
  type AgentSession, type AgentWorkTask, type AgentArtifact }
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

export function listAgentWork(client: WebUIMutationTransport) {
  return mutation<{ tasks: AgentWorkTask[] }>(client, "agents.work");
}

export function getAgentArtifact(client: WebUIMutationTransport, task_id: string, artifact_id: string) {
  return mutation<{ content: string }>(client, "agents.artifact", { task_id, artifact_id });
}

export function answerAgentQuestion(client: WebUIMutationTransport, task_id: string, question_id: string, reply: string) {
  return mutation<{ ok: boolean }>(client, "agents.answer", { task_id, question_id, reply });
}

export function followUpAgentTask(client: WebUIMutationTransport, { task_id, run_id }: AgentWorkTask, text: string) {
  return mutation<{ ok: boolean }>(client, "agents.followup", { task_id, run_id, text });
}

export function stopAgentTask(client: WebUIMutationTransport, { task_id, run_id }: AgentWorkTask) {
  return mutation<{ stopped: boolean }>(client, "agents.cancel", { task_id, run_id });
}
