import { useContext } from "react";
import { useTranslation } from "react-i18next";
import { Activity, ChevronRight, CircleAlert, CircleHelp, Clock, FileText } from "@/icons";
import type { AgentWorkTask } from "@/lib/endpoints/agents";
import { cn } from "@/lib/utils";
import { AgentWorkContext } from "./AgentWorkContext";

const FOLLOWING_PRIORITY: Record<AgentWorkTask["status"], number> = {
  active: 0,
  blocked: 1,
  waiting_user: 2,
  failed: 3,
  completed: 4,
  cancelled: 5,
};

function WorkRowIcon({ task, fileId }: { task: AgentWorkTask; fileId: string }) {
  if (fileId) return <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  if (task.question) return <CircleHelp aria-hidden className="size-3.5 shrink-0 text-orange-600 dark:text-orange-400" />;
  if (task.status === "failed") return <CircleAlert aria-hidden className="size-3.5 shrink-0 text-red-600 dark:text-red-400" />;
  if (task.status === "blocked") return <Clock aria-hidden className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />;
  if (task.status === "waiting_user") return <Clock aria-hidden className="size-3.5 shrink-0 text-orange-600 dark:text-orange-400" />;
  return <Activity aria-hidden className="size-3.5 shrink-0 text-teal-700 dark:text-teal-400" />;
}

export function PendingWorkButton() {
  const work = useContext(AgentWorkContext);
  const { t } = useTranslation();
  const pending = work?.tasks.filter(task => task.question);
  if (!work || !pending?.length) return null;
  const label = `${t("agentWork.pending")} (${pending.length})`;
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={() => work.openWork(pending[0].task_id)}
      className="host-no-drag liquid-glass-capsule inline-flex h-9 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium text-foreground/85 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-3"
    >
      <CircleHelp aria-hidden className="size-3.5 shrink-0 text-orange-600 dark:text-orange-400" />
      <span aria-hidden className="max-md:hidden">{t("agentWork.pending")}</span>
      <span aria-hidden className="tabular-nums text-orange-700 dark:text-orange-400">{pending.length}</span>
    </button>
  );
}

export function WorkSummary() {
  const work = useContext(AgentWorkContext);
  const { t } = useTranslation();
  if (!work?.tasks.length) return null;
  const { tasks, openWork, hasRead } = work;
  const pending = tasks.filter(task => task.question);
  const following = tasks
    .filter(task => !task.question && (task.status === "active" || task.status === "blocked" || task.status === "waiting_user"))
    .sort((a, b) => FOLLOWING_PRIORITY[a.status] - FOLLOWING_PRIORITY[b.status]);
  const failed = tasks.filter(task => !task.question && task.status === "failed");
  const files = tasks
    .flatMap(task => task.artifacts.map(file => ({ task, file })))
    .sort((a, b) => Date.parse(b.file.created_at) - Date.parse(a.file.created_at));
  const groups = [
    { key: "pending", label: t("agentWork.pending"), rows: pending.map(task => ({ task, title: task.question!.text, fileId: "" })) },
    { key: "following", label: t("agentWork.following"), rows: following.map(task => ({ task, title: task.title, fileId: "" })) },
    { key: "failed", label: t("namedAgents.status.failed"), rows: failed.map(task => ({ task, title: task.title, fileId: "" })) },
    { key: "artifacts", label: t("agentWork.artifacts"), rows: files.map(({ task, file }) => ({ task, title: file.title, fileId: file.artifact_id })) },
  ].filter(group => group.rows.length > 0);
  if (!groups.length) return null;

  const gridCols = groups.length >= 4
    ? "md:grid-cols-2 lg:grid-cols-4"
    : groups.length === 3
      ? "md:grid-cols-3"
      : groups.length === 2
        ? "md:grid-cols-2"
        : "md:grid-cols-1";

  return (
    <section
      aria-label={t("agentWork.work")}
      data-testid="agent-work-summary"
      className="space-y-1.5 border-b border-foreground/[0.08] pb-3 dark:border-white/[0.08]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium tracking-[0.02em] text-muted-foreground/80">
          {t("agentWork.work")}
        </span>
        <button
          type="button"
          className="inline-flex items-center gap-0.5 rounded-sm text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => openWork()}
        >
          <span>{t("agentWork.all")}</span>
          <ChevronRight aria-hidden className="size-3 rtl:rotate-180" />
        </button>
      </div>
      <div className={cn("grid grid-cols-1 gap-2.5 md:gap-3.5", gridCols)}>
        {groups.map(({ key, label, rows }) => (
          <div key={key} data-testid={`work-summary-group-${key}`} className="min-w-0 space-y-0.5">
            <button
              type="button"
              onClick={() => openWork(rows[0].task.task_id, rows[0].fileId || undefined)}
              className="flex w-full items-center gap-1 rounded-md py-0.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className={cn("truncate", key === "failed" && "text-red-600 dark:text-red-400")}>{label}</span>
              <span
                className={cn(
                  "tabular-nums",
                  key === "pending" && "text-orange-700 dark:text-orange-400",
                  key === "failed" && "text-red-600 dark:text-red-400",
                )}
              >
                {rows.length}
              </span>
              <ChevronRight aria-hidden className="size-3 shrink-0 rtl:rotate-180" />
            </button>
            {rows.slice(0, 2).map(({ task, title, fileId }) => {
              const showBlocked = key === "following" && task.status === "blocked";
              const isUnread = Boolean(fileId && !hasRead(fileId));
              return (
                <button
                  type="button"
                  key={fileId || task.task_id}
                  title={title}
                  onClick={() => openWork(task.task_id, fileId || undefined)}
                  className="-mx-1.5 flex min-h-8 w-[calc(100%+0.75rem)] items-center gap-2 rounded-lg px-1.5 py-1 text-start text-[13px] transition-colors hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.05]"
                >
                  <WorkRowIcon task={task} fileId={fileId} />
                  <span className="min-w-0 flex-1 truncate text-foreground/90">{title}</span>
                  {showBlocked && (
                    <span className="shrink-0 text-[11px] font-medium text-amber-700 dark:text-amber-400">
                      {t("namedAgents.status.blocked")}
                    </span>
                  )}
                  {isUnread && (
                    <span className="shrink-0 text-[11px] font-medium text-teal-700 dark:text-teal-400">
                      {t("agentWork.new")}
                    </span>
                  )}
                  <span className="max-w-[30%] shrink-0 truncate text-[11.5px] text-muted-foreground">
                    {task.agent_name}
                  </span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </section>
  );
}
