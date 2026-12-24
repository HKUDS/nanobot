import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/components/ui/toast";
import { useGatewayOfflineState } from "@/hooks/useGatewayOfflineState";
import {
  answerAgentQuestion, followUpAgentTask, getAgentArtifact, listAgentWork, stopAgentTask,
  type AgentArtifact, type AgentWorkTask,
} from "@/lib/endpoints/agents";
import { useClient } from "@/providers/ClientProvider";

interface Navigation {
  openSession: (key: string) => void;
  openWork: (taskId?: string, artifactId?: string) => void;
}

interface Work extends Navigation {
  tasks: AgentWorkTask[];
  busy: boolean;
  loading: boolean;
  error: boolean;
  refresh: () => void;
  answer: (task: AgentWorkTask, reply: string) => Promise<boolean>;
  followUp: (task: AgentWorkTask, text: string) => Promise<boolean>;
  stop: (task: AgentWorkTask) => Promise<boolean>;
  readArtifact: (task: AgentWorkTask, artifact: AgentArtifact) => Promise<string | null>;
  hasRead: (artifactId: string) => boolean;
}

export const AgentWorkContext = createContext<Work | null>(null);

export function useAgentWork() {
  const work = useContext(AgentWorkContext);
  if (!work) throw new Error("Agent work requires a capable gateway");
  return work;
}

// Keep only opaque identifiers on this device, never questions or report contents.
const READ_KEY = "nanobot.agentWork.read";
function loadRead(): string[] {
  try { return localStorage.getItem(READ_KEY)?.split(",").filter(Boolean) ?? []; }
  catch { return []; }
}

export function AgentWorkProvider({ enabled, openSession, openWork, children }: Navigation & {
  enabled: boolean; children: ReactNode;
}) {
  const { client } = useClient();
  const { status } = useGatewayOfflineState(client);
  const toast = useToast();
  const { t } = useTranslation();
  const [tasks, setTasks] = useState<AgentWorkTask[]>();
  const [read, setRead] = useState(loadRead);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => {
    setError(false);
    setRevision(n => n + 1);
  }, []);
  const online = enabled && status === "open";

  useEffect(() => {
    if (!online) return;
    // Coalesce the run, catalogue and completion notifications from one assignment.
    let timer: number | undefined;
    const invalidate = () => {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => { timer = undefined; refresh(); }, 250);
    };
    const offCatalogue = client.onSessionsChanged(invalidate);
    const offRun = client.onRunCompletion(invalidate);
    const offStatus = client.onRunStatus(id => { if (id.startsWith("work-")) invalidate(); });
    window.addEventListener("focus", invalidate);
    return () => {
      offCatalogue(); offRun(); offStatus();
      window.removeEventListener("focus", invalidate);
      window.clearTimeout(timer);
    };
  }, [client, online, refresh]);

  useEffect(() => {
    if (!online) {
      setTasks(undefined);
      setError(false);
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    listAgentWork(client).then(data => {
      if (cancelled) return;
      setError(false);
      setTasks(data.tasks);
      // A worker can update its plan several times without completing a turn.
      if (data.tasks.some(task => task.status === "active")) timer = window.setTimeout(refresh, 5000);
    }).catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [client, online, revision, refresh]);

  async function submit(action: () => Promise<boolean>, notice: "answered" | "sent" | "stopped") {
    if (writing.current || !online) return false;
    writing.current = true;
    setBusy(true);
    try {
      if (!await action()) {
        toast?.({ tone: "error", message: t("agentWork.changed") });
        return false;
      }
      toast?.({ tone: "success", message: t(`agentWork.${notice}`) });
      return true;
    } catch (cause) {
      const message = t("namedAgents.error");
      const rawDetail = cause instanceof Error ? cause.message.trim() : "";
      const detail = rawDetail && rawDetail !== message ? rawDetail : undefined;
      toast?.({ tone: "error", message, detail });
      return false;
    } finally {
      writing.current = false;
      setBusy(false);
      refresh();
    }
  }

  const readArtifact = useCallback(async (task: AgentWorkTask, artifact: AgentArtifact) => {
    try {
      const { content } = await getAgentArtifact(client, task.task_id, artifact.artifact_id);
      const next = [...new Set([artifact.artifact_id, ...loadRead()])].slice(0, 500);
      setRead(next);
      try { localStorage.setItem(READ_KEY, next.join(",")); } catch { /* Optional local reading history. */ }
      return content;
    } catch {
      toast?.({ tone: "error", message: t("agentWork.loadError") });
      return null;
    }
  }, [client, t, toast]);

  return <AgentWorkContext.Provider value={enabled ? {
    openSession, openWork, tasks: online ? tasks ?? [] : [], busy: !online || busy,
    loading: !tasks && !error, error, refresh, readArtifact, hasRead: id => read.includes(id),
    answer: (task, reply) => submit(async () => !!task.question &&
      (await answerAgentQuestion(client, task.task_id, task.question.id, reply)).ok, "answered"),
    followUp: (task, text) => submit(async () => (await followUpAgentTask(client, task, text)).ok, "sent"),
    stop: task => submit(async () => (await stopAgentTask(client, task)).stopped, "stopped"),
  } : null}>{children}</AgentWorkContext.Provider>;
}
