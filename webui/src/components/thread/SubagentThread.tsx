import { useEffect, useMemo, type ComponentProps } from "react";
import { SubagentThreadView } from "@/components/thread/SubagentThreadView";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import { execSessionCommands } from "@/components/thread/activity/exec-session-model";
import { useSubagentThread } from "@/components/thread/useSubagentThread";
import type { WebuiThreadPersistedPayload } from "@/lib/types";

type SubagentThreadProps = Parameters<typeof useSubagentThread>[0] & Pick<ComponentProps<typeof SubagentThreadView>,
  "isStreaming" | "cliApps" | "mcpPresets" | "onOpenFilePreview"
> & { onThreadPayload?: (payload: WebuiThreadPersistedPayload | null) => void };

export function SubagentThread({ token, sessionKey, task, historyEnabled, onThreadPayload, ...view }: SubagentThreadProps) {
  const { retry, thread, loadTraceDetails, ...history } = useSubagentThread({ token, sessionKey, task, historyEnabled });
  useEffect(() => { onThreadPayload?.(thread); }, [onThreadPayload, thread]);
  const commands = useMemo(() => execSessionCommands(history.messages), [history.messages]);
  return <ExecSessionCommandsContext.Provider value={commands}>
    <SubagentThreadView {...view} {...history} runStartedAt={task.created_at} onRetry={retry}
      traceDetailScope={`${sessionKey}:${task.task_id}`} onLoadTraceDetails={historyEnabled ? loadTraceDetails : undefined} />
  </ExecSessionCommandsContext.Provider>;
}
