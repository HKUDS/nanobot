import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Activity, CancelledTaskIcon, Check, Circle, CircleAlert, ConversationIcon, TriangleAlert } from "@/icons";
import type { AgentWorkTask } from "@/lib/endpoints/agents";
import { cn } from "@/lib/utils";
import { useAgentWork } from "./AgentWorkContext";
import { WorkTextInput } from "./AgentWorkQuestion";

export function AgentWorkSteps({ task }: { task: AgentWorkTask }) {
  const { t } = useTranslation();
  if (!task.steps.length) return null;
  const terminal = task.status === "failed" || task.status === "cancelled" || task.status === "completed";
  const halted = task.status === "failed" || task.status === "blocked" || task.status === "cancelled";
  const activeLabel = halted ? t(`namedAgents.status.${task.status}`)
    : task.status === "completed" ? t("namedAgents.status.completed")
    : t("agentWork.active");
  const ActiveIcon = task.status === "failed" ? CircleAlert
    : task.status === "blocked" ? TriangleAlert
    : task.status === "cancelled" ? CancelledTaskIcon
    : task.status === "completed" ? Check
    : Activity;
  const activeTone = task.status === "failed" ? "text-red-600 dark:text-red-400"
    : task.status === "blocked" ? "text-amber-700 dark:text-amber-400"
    : task.status === "cancelled" ? "text-muted-foreground"
    : "text-teal-700 dark:text-teal-400";
  const labels = { done: t("namedAgents.status.completed"), active: activeLabel, pending: t("message.activityLive.waiting") };
  return (
    <section className="pt-2">
      <h3 className="mb-4 text-sm font-semibold">{t("agentWork.progress")}</h3>
      <ol className="space-y-4 text-ui-body">
        {task.steps.map(({ text, status }, index) => {
          const Icon = { done: Check, active: ActiveIcon, pending: Circle }[status];
          const isCurrent = status === "active" && !terminal;
          const emphasized = status === "active" && task.status !== "cancelled" && task.status !== "completed";
          return (
            <li key={index} aria-current={isCurrent ? "step" : undefined}
              className={cn("relative flex gap-3", !emphasized && "text-muted-foreground")}>
              <span className="flex size-5 shrink-0 items-center justify-center">
                <Icon className={cn(
                  status === "pending" ? "size-3"
                    : status === "done" ? "size-4 text-teal-700 dark:text-teal-400"
                    : cn("size-4", activeTone),
                )} />
                {index < task.steps.length - 1 && <span className="absolute -bottom-3 top-6 w-px bg-border" />}
              </span>
              <span className="sr-only">{labels[status]}</span>{text}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function AgentWorkActions({ task }: { task: AgentWorkTask }) {
  const { t } = useTranslation();
  const { busy, stop, followUp } = useAgentWork();
  const [writing, setWriting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const followButton = useRef<HTMLButtonElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const canStop = task.status === "active" || task.status === "waiting_user";
  const canContinue = !task.question && task.status !== "waiting_user";

  useEffect(() => {
    if (!busy) setStopping(false);
  }, [busy]);

  useLayoutEffect(() => {
    if (!writing && !busy && returnFocus.current) {
      returnFocus.current = false;
      followButton.current?.focus();
    }
  }, [writing, busy]);

  return (
    <div className="space-y-3 pt-2">
      <div className="flex flex-wrap items-center gap-2">
        {canContinue && (
          <Button ref={followButton} type="button" variant="outline" size="sm" className="gap-1.5 rounded-full"
            aria-expanded={writing} disabled={busy} onClick={() => setWriting(!writing)}>
            <ConversationIcon className="size-4" />{t("agentWork.continue")}
          </Button>
        )}
        {canStop && (
          <Button ref={stopButton} type="button" variant="ghost" size="sm" className="gap-1.5 text-muted-foreground"
            disabled={busy} aria-busy={(busy && stopping) || undefined} aria-haspopup="dialog" onClick={() => setConfirming(true)}>
            {busy && stopping && <LoadingRing className="size-3.5 shrink-0" />}
            {t("agentWork.stop")}
          </Button>
        )}
      </div>
      {writing && canContinue && (
        <div className="space-y-2">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-ui text-muted-foreground">
            <span className="shrink-0">{task.agent_name}</span>
            <span className="min-w-0 text-foreground [overflow-wrap:anywhere]">{task.title}</span>
          </p>
          <WorkTextInput label={t("agentWork.message")} onSend={text => followUp(task, text)}
            onClose={() => { returnFocus.current = true; setWriting(false); }} />
        </div>
      )}
      {canStop && (
        <AlertDialog open={confirming} onOpenChange={setConfirming}>
          <AlertDialogContent onCloseAutoFocus={event => { event.preventDefault(); stopButton.current?.focus(); }}>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("agentWork.stopConfirm")}</AlertDialogTitle>
              <AlertDialogDescription className="[overflow-wrap:anywhere]">{task.title}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
              <AlertDialogAction disabled={busy} onClick={() => { setStopping(true); void stop(task); }}>
                {t("agentWork.stop")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
