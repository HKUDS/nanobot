import { useContext, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { DisclosureContent } from "@/components/ui/disclosure";
import { Scrollbar } from "@/components/ui/scrollbar";
import { ChevronRight, CircleHelp, FileText } from "@/icons";
import { AgentWorkContext } from "./AgentWorkContext";
import { AgentWorkQuestion } from "./AgentWorkQuestion";

/** A reply belongs to an explicit question; the regular composer stays independent. */
export function ThreadQuestions({ source }: { source: string }) {
  const work = useContext(AgentWorkContext);
  const { t } = useTranslation();
  const baseId = useId();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const pending = work?.tasks.filter(task => task.source_key === source && task.question);
  const singleId = pending?.length === 1 ? pending[0].question!.id : undefined;

  useEffect(() => {
    if (!singleId) return;
    setExpanded(prev => (singleId in prev ? prev : { ...prev, [singleId]: true }));
  }, [singleId]);

  if (!work || !pending?.length) return null;
  const multiple = pending.length > 1;
  return (
    <section
      aria-label={t("agentWork.pending")}
      data-testid="thread-questions"
      className="mx-auto mb-3 w-full max-w-[var(--composer-content-width)] overflow-hidden rounded-2xl border border-orange-500/35 bg-background text-sm shadow-sm dark:border-orange-400/30"
    >
      {multiple && (
        <div className="flex items-center gap-2 border-b border-border/70 bg-orange-500/[0.06] px-3.5 py-2 text-xs dark:bg-orange-400/[0.08]">
          <CircleHelp aria-hidden="true" className="size-3.5 shrink-0 text-orange-600 dark:text-orange-400" />
          <span className="font-medium text-orange-700 dark:text-orange-400">{t("agentWork.pending")}</span>
          <span className="rounded-full bg-orange-500/15 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-orange-700 dark:bg-orange-400/20 dark:text-orange-300">
            {pending.length}
          </span>
        </div>
      )}
      <div className="max-h-[35dvh] overflow-y-auto overscroll-contain px-2 py-1">
        <Scrollbar compact />
        {pending.map((task, index) => {
          const question = task.question!;
          const isOpen = expanded[question.id] ?? !multiple;
          const panelId = `${baseId}-${index}`;
          return (
            <div key={question.id} className="border-b border-border/70 py-0.5 last:border-0">
              <button
                type="button"
                aria-expanded={isOpen}
                aria-controls={panelId}
                data-state={isOpen ? "open" : "closed"}
                onClick={() => setExpanded(prev => ({ ...prev, [question.id]: !isOpen }))}
                className="group/question flex min-h-10 w-full cursor-pointer flex-col justify-center gap-0.5 rounded-control px-2 py-1.5 text-start text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex w-full min-w-0 items-center gap-2">
                  <ChevronRight
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none group-data-[state=open]/question:rotate-90 rtl:rotate-180 rtl:group-data-[state=open]/question:rotate-90"
                  />
                  <CircleHelp aria-hidden="true" className="size-4 shrink-0 text-orange-600 dark:text-orange-400" />
                  {!multiple && (
                    <span className="shrink-0 font-medium text-orange-600 dark:text-orange-400">{t("agentWork.question")}</span>
                  )}
                  <span className="max-w-[28%] shrink-0 truncate">{task.agent_name}</span>
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">{task.title}</span>
                </span>
                {!isOpen && (
                  <span className="block w-full truncate ps-6 text-xs text-muted-foreground">
                    {question.text}
                  </span>
                )}
              </button>
              <DisclosureContent id={panelId} open={isOpen} className="px-2 pb-3 pt-1.5">
                <AgentWorkQuestion task={task} surface="inline">
                  {task.artifacts.map(file => (
                    <button
                      key={file.artifact_id}
                      type="button"
                      onClick={() => work.openWork(task.task_id, file.artifact_id)}
                      className="flex w-full items-center gap-2 rounded-control border border-border/70 px-3 py-2 text-start hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <FileText className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{file.title}</span>
                      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground rtl:rotate-180" />
                    </button>
                  ))}
                </AgentWorkQuestion>
              </DisclosureContent>
            </div>
          );
        })}
      </div>
    </section>
  );
}
