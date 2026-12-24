import { useContext } from "react";
import { useTranslation } from "react-i18next";
import { Activity, ChevronRight, CircleHelp, FileText } from "@/icons";
import { AgentWorkContext } from "./AgentWorkContext";

export function PendingWorkButton() {
  const work = useContext(AgentWorkContext);
  const { t } = useTranslation();
  const pending = work?.tasks.filter(task => task.question);
  if (!work || !pending?.length) return null;
  return (
    <button type="button" onClick={() => work.openWork(pending[0].task_id)}
      className="host-no-drag liquid-glass-capsule inline-flex h-9 items-center gap-1.5 rounded-full px-2 text-xs sm:px-3">
      <CircleHelp className="size-3.5 shrink-0 text-orange-600 dark:text-orange-400" />
      <span className="max-md:sr-only">{t("agentWork.pending")}</span>
      <span className="tabular-nums">{pending.length}</span>
    </button>
  );
}

export function WorkSummary() {
  const work = useContext(AgentWorkContext);
  const { t } = useTranslation();
  if (!work?.tasks.length) return null;
  const { tasks, openWork, hasRead } = work;
  const pending = tasks.filter(task => task.question);
  const active = tasks.filter(task => task.status === "active");
  const files = tasks.flatMap(task => task.artifacts.map(file => ({ task, file })))
    .sort((a, b) => b.file.created_at.localeCompare(a.file.created_at));
  const groups = [
    { label: t("agentWork.pending"), Icon: CircleHelp, rows: pending.map(task => ({ task, title: task.question!.text, fileId: "" })) },
    { label: t("agentWork.following"), Icon: Activity, rows: active.map(task => ({ task, title: task.title, fileId: "" })) },
    { label: t("agentWork.artifacts"), Icon: FileText, rows: files.map(({ task, file }) => ({ task, title: file.title, fileId: file.artifact_id })) },
  ];
  if (!groups.some(group => group.rows.length)) return null;
  return (
    <section aria-label={t("agentWork.work")} className="space-y-3" data-testid="agent-work-summary">
      {groups.map(({ label, Icon, rows }) => rows.length > 0 && (
        <div key={label}>
          <button type="button" onClick={() => openWork(rows[0].task.task_id, rows[0].fileId || undefined)}
            className="flex w-full items-center gap-1 py-1 text-xs font-medium text-muted-foreground hover:text-foreground">
            {label} <span className="tabular-nums">{rows.length}</span><ChevronRight className="size-3" />
          </button>
          {rows.slice(0, 2).map(({ task, title, fileId }) => (
            <button type="button" key={fileId || task.task_id} onClick={() => openWork(task.task_id, fileId || undefined)}
              className="-mx-2 flex min-h-10 w-[calc(100%+1rem)] items-center gap-2 rounded-lg px-2 text-start text-sm hover:bg-muted">
              <Icon className={`size-4 shrink-0 ${!fileId && task.question ? "text-orange-600 dark:text-orange-400" : "text-muted-foreground"}`} />
              <span className="min-w-0 flex-1 truncate">{title}</span>
              {!!fileId && !hasRead(fileId) && <span className="text-xs text-primary">{t("agentWork.new")}</span>}
              <span className="max-w-[28%] truncate text-xs text-muted-foreground">{task.agent_name}</span>
            </button>
          ))}
        </div>
      ))}
      <button type="button" className="text-xs text-muted-foreground hover:text-foreground" onClick={() => openWork()}>
        {t("agentWork.all")}
      </button>
    </section>
  );
}
