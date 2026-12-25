import { ThreadHistoryStatus } from "@/components/thread/ThreadHistoryStatus";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import type { ComponentProps } from "react";

type Props = Pick<ComponentProps<typeof ThreadMessages>,
  "messages" | "activeTurnId" | "cliApps" | "mcpPresets" | "traceDetailScope" | "onLoadTraceDetails" | "onOpenFilePreview"
> & Pick<ComponentProps<typeof ThreadHistoryStatus>, "loading" | "error" | "onRetry">
  & { isStreaming: boolean; runStartedAt: number };

export function SubagentThreadView({ loading, error, onRetry, ...messages }: Props) {
  return <>
    {(loading || error) && <ThreadHistoryStatus className="relative" loading={loading} error={error} onRetry={onRetry} />}
    <ThreadMessages {...messages} />
  </>;
}
