import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Activity, Check, Circle, ConversationIcon } from "@/icons";
import type { AgentWorkTask } from "@/lib/endpoints/agents";
import { cn } from "@/lib/utils";
import { useAgentWork } from "./AgentWorkContext";
import { WorkTextInput } from "./AgentWorkQuestion";

export function AgentWorkSteps({ task }: { task: AgentWorkTask }) {
  const { t } = useTranslation();
  if (!task.steps.length) return null;
  const labels = { done: t("namedAgents.status.completed"), active: t("agentWork.active"), pending: t("message.activityLive.waiting") };
  return (
    <section className="pt-2">
      <h3 className="mb-4 text-sm font-semibold">{t("agentWork.progress")}</h3>
      <ol className="space-y-4 text-ui-body">
        {task.steps.map(({ text, status }, index) => {
          const Icon = { done: Check, active: Activity, pending: Circle }[status];
          return (
            <li key={index} aria-current={status === "active" ? "step" : undefined}
              className={cn("relative flex gap-3", status !== "active" && "text-muted-foreground")}>
              <span className="flex size-5 shrink-0 items-center justify-center">
                <Icon className={cn(status === "pending" ? "size-3" : "size-4 text-teal-700 dark:text-teal-400")} />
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
  const followButton = useRef<HTMLButtonElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const canStop = task.status === "active" || task.status === "waiting_user";
  const canContinue = !task.question && task.status !== "waiting_user";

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
          <Button ref={stopButton} type="button" variant="ghost" size="sm" className="text-muted-foreground"
            disabled={busy} aria-haspopup="dialog" onClick={() => setConfirming(true)}>{t("agentWork.stop")}</Button>
        )}
      </div>
      {writing && canContinue && (
        <div className="space-y-2">
          <p className="flex items-center gap-2 text-ui text-muted-foreground">
            <span>{task.agent_name}</span><span className="text-foreground">{task.title}</span>
          </p>
          <WorkTextInput label={t("agentWork.message")} onSend={text => followUp(task, text)}
            onClose={() => { setWriting(false); followButton.current?.focus(); }} />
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
              <AlertDialogAction disabled={busy} onClick={() => stop(task)}>{t("agentWork.stop")}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
