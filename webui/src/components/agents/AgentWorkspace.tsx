import { useEffect, useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";

import { LoadingRing } from "@/components/ui/loading-ring";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { cn } from "@/lib/utils";
import { useAgentWork } from "./AgentWorkContext";
import AgentsView from "./AgentsView";
import AgentWorkBoard from "./AgentWorkBoard";

type Target = { taskId?: string; artifactId?: string };
type WorkspaceTab = "work" | "agents";

export default function AgentWorkspace({
  target,
  hostChromeInset = false,
  ...props
}: ComponentProps<typeof AgentsView> & { target?: Target; hostChromeInset?: boolean }) {
  const work = useAgentWork();
  const { t } = useTranslation();
  const [tabChoice, setTabChoice] = useState<{ target?: Target; value: WorkspaceTab }>();
  const chosen = tabChoice && tabChoice.target === target ? tabChoice.value : undefined;
  const resolving = !target && !chosen && work.loading;
  const activeTab: WorkspaceTab = chosen
    ?? (target || work.error || work.tasks.length > 0 ? "work" : "agents");

  useEffect(() => {
    if (chosen || target || work.loading) return;
    setTabChoice({ target, value: work.error || work.tasks.length > 0 ? "work" : "agents" });
  }, [chosen, target, work.error, work.loading, work.tasks.length]);

  const pendingCount = work.tasks.filter(task => task.question).length;
  const issueCount = work.tasks.filter(
    task => !task.question && (task.status === "failed" || task.status === "blocked"),
  ).length;
  const activeCount = work.tasks.filter(task => !task.question && task.status === "active").length;
  const unreadCount = work.tasks.reduce(
    (sum, task) => sum + task.artifacts.filter(file => !work.hasRead(file.artifact_id)).length,
    0,
  );

  const workTabLabel = (
    <span className="inline-flex items-center gap-1.5">
      <span>{t("agentWork.work")}</span>
      {pendingCount > 0 ? (
        <span
          data-testid="agent-work-pending-badge"
          title={t("agentWork.pending")}
          className="inline-flex min-w-[1.125rem] items-center justify-center rounded-full bg-orange-500/15 px-1.5 py-0.5 text-[11px] font-semibold leading-none tabular-nums text-orange-700 dark:bg-orange-400/20 dark:text-orange-300"
        >
          {pendingCount}
          <span className="sr-only"> {t("agentWork.pending")}</span>
        </span>
      ) : issueCount > 0 ? (
        <span
          data-testid="agent-work-issue-badge"
          title={t("namedAgents.status.failed")}
          className="inline-flex min-w-[1.125rem] items-center justify-center rounded-full bg-red-500/15 px-1.5 py-0.5 text-[11px] font-semibold leading-none tabular-nums text-red-700 dark:bg-red-400/20 dark:text-red-300"
        >
          {issueCount}
          <span className="sr-only"> {t("namedAgents.status.failed")}</span>
        </span>
      ) : activeCount > 0 ? (
        <span
          data-testid="agent-work-active-badge"
          title={t("agentWork.active")}
          className="inline-flex min-w-[1.125rem] items-center justify-center rounded-full bg-teal-500/15 px-1.5 py-0.5 text-[11px] font-semibold leading-none tabular-nums text-teal-700 dark:bg-teal-400/20 dark:text-teal-300"
        >
          {activeCount}
          <span className="sr-only"> {t("agentWork.active")}</span>
        </span>
      ) : null}
      {unreadCount > 0 && (
        <span
          data-testid="agent-work-unread-dot"
          title={t("agentWork.unread")}
          className="size-1.5 shrink-0 rounded-full bg-teal-600 dark:bg-teal-400"
        >
          <span className="sr-only">{t("agentWork.unread")}</span>
        </span>
      )}
    </span>
  );

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <div
        className={cn(
          "mx-auto flex w-full max-w-6xl shrink-0 items-center justify-between gap-3 px-3 pb-3 pt-6 sm:px-8 sm:pt-7",
          hostChromeInset && "pt-[4.25rem] sm:pt-[4.25rem]",
        )}
      >
        <SegmentedControl<WorkspaceTab>
          mode="tabs"
          ariaLabel={t("namedAgents.title")}
          value={resolving ? ("" as WorkspaceTab) : activeTab}
          onChange={value => setTabChoice({ target, value })}
          options={[
            { value: "work", label: workTabLabel },
            { value: "agents", label: t("agentWork.agents") },
          ]}
        />
      </div>
      {resolving ? (
        <div className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 items-center justify-center gap-2 px-3 pb-8 sm:px-8">
          <LoadingRing className="size-4 text-muted-foreground" />
          <p role="status" className="text-sm text-muted-foreground">{t("chat.loading")}</p>
        </div>
      ) : activeTab === "agents" ? (
        <AgentsView {...props} />
      ) : (
        <div className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col px-3 pb-4 sm:px-8 sm:pb-8">
          <div className="min-h-0 flex-1 overflow-hidden rounded-2xl border border-border/65 bg-background shadow-sm">
            <AgentWorkBoard key={`${target?.taskId}/${target?.artifactId}`} {...target} />
          </div>
        </div>
      )}
    </div>
  );
}
