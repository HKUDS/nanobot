import { ThreadHistoryStatus } from "@/components/thread/ThreadHistoryStatus";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import type { CliAppInfo, McpPresetInfo, UIMessage } from "@/lib/types";

export function SubagentThreadView({
  messages,
  loading,
  error,
  isStreaming,
  activeTurnId,
  runStartedAt,
  cliApps,
  mcpPresets,
  traceDetailScope,
  onLoadTraceDetails,
  onOpenFilePreview,
  onRetry,
}: {
  messages: UIMessage[];
  loading: boolean;
  error: string | null;
  isStreaming: boolean;
  activeTurnId?: string | null;
  runStartedAt: number;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  traceDetailScope?: string | null;
  onLoadTraceDetails?: (refs: string[]) => void | Promise<void>;
  onOpenFilePreview?: (path: string) => void;
  onRetry: () => void;
}) {
  return <>
    {loading || error ? <ThreadHistoryStatus className="relative" loading={loading} error={error} onRetry={onRetry} /> : null}
    <ThreadMessages
      messages={messages}
      isStreaming={isStreaming}
      activeTurnId={activeTurnId}
      runStartedAt={runStartedAt}
      cliApps={cliApps}
      mcpPresets={mcpPresets}
      traceDetailScope={traceDetailScope}
      onLoadTraceDetails={onLoadTraceDetails}
      onOpenFilePreview={onOpenFilePreview}
    />
  </>;
}
