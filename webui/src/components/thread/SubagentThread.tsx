import { useEffect, useMemo } from "react";
import { SubagentThreadView } from "@/components/thread/SubagentThreadView";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import { execSessionCommands } from "@/components/thread/activity/exec-session-model";
import { useSubagentThread } from "@/components/thread/useSubagentThread";
import type { CliAppInfo, McpPresetInfo, SubagentTaskSnapshot, WebuiThreadPersistedPayload } from "@/lib/types";

interface SubagentThreadProps {
  token: string;
  sessionKey: string;
  task: SubagentTaskSnapshot;
  historyEnabled: boolean;
  isStreaming: boolean;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  onOpenFilePreview?: (path: string) => void;
  onThreadPayload?: (payload: WebuiThreadPersistedPayload | null) => void;
}

export function SubagentThread({
  token,
  sessionKey,
  task,
  historyEnabled,
  isStreaming,
  cliApps,
  mcpPresets,
  onOpenFilePreview,
  onThreadPayload,
}: SubagentThreadProps) {
  const { messages, loading, error, activeTurnId, retry, thread, loadTraceDetails } = useSubagentThread({
    token,
    sessionKey,
    task,
    historyEnabled,
  });
  useEffect(() => {
    onThreadPayload?.(thread);
  }, [onThreadPayload, thread]);
  const commands = useMemo(() => execSessionCommands(messages), [messages]);
  return <ExecSessionCommandsContext.Provider value={commands}>
    <SubagentThreadView
      messages={messages}
      loading={loading}
      error={error}
      isStreaming={isStreaming}
      activeTurnId={activeTurnId}
      runStartedAt={task.created_at}
      cliApps={cliApps}
      mcpPresets={mcpPresets}
      traceDetailScope={`${sessionKey}:${task.task_id}`}
      onLoadTraceDetails={historyEnabled ? loadTraceDetails : undefined}
      onOpenFilePreview={onOpenFilePreview}
      onRetry={retry}
    />
  </ExecSessionCommandsContext.Provider>;
}
