import { useContext } from "react";
import { useTranslation } from "react-i18next";
import { CircleHelp, FileText } from "@/icons";
import { AgentWorkContext } from "./AgentWorkContext";
import { AgentWorkQuestion } from "./AgentWorkQuestion";

/** A reply belongs to an explicit question; the regular composer stays independent. */
export function ThreadQuestions({ source }: { source: string }) {
  const work = useContext(AgentWorkContext);
  const { t } = useTranslation();
  const pending = work?.tasks.filter(task => task.source_key === source && task.question);
  if (!work || !pending?.length) return null;
  return (
    <section aria-label={t("agentWork.pending")} data-testid="thread-questions"
      className="mx-auto mb-2 max-h-[35dvh] w-full max-w-[var(--composer-content-width)] overflow-y-auto overscroll-contain rounded-2xl border bg-background px-4 text-sm shadow-sm">
      {pending.map(task => (
        <details key={task.question!.id} className="group border-b last:border-0" open={pending.length === 1}>
          <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 text-xs text-muted-foreground">
            <CircleHelp className="size-4 shrink-0 text-orange-500" />
            <span className="shrink-0">{t("agentWork.question")}</span>
            <span className="max-w-[25%] truncate">{task.agent_name}</span>
            <span className="truncate">{task.title}</span>
          </summary>
          <div className="pb-4">
            <AgentWorkQuestion task={task}>
              {task.artifacts.map(file => (
                <button key={file.artifact_id} type="button" onClick={() => work.openWork(task.task_id, file.artifact_id)}
                  className="flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-start hover:bg-muted">
                  <FileText className="size-4 shrink-0" /><span className="truncate">{file.title}</span>
                </button>
              ))}
            </AgentWorkQuestion>
          </div>
        </details>
      ))}
    </section>
  );
}
