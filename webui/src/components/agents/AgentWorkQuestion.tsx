import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PropsWithChildren } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Textarea } from "@/components/ui/textarea";
import { CircleHelp, Info } from "@/icons";
import type { AgentWorkTask } from "@/lib/endpoints/agents";
import { cn } from "@/lib/utils";
import { useAgentWork } from "./AgentWorkContext";

export function WorkTextInput({ label, onSend, onClose }: {
  label: string;
  onSend: (text: string) => Promise<boolean>;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const { busy } = useAgentWork();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  async function send() {
    const trimmed = draft.trim();
    if (busy || sending || !trimmed) return;
    setSending(true);
    try {
      if (await onSend(trimmed)) {
        setDraft("");
        onClose?.();
      }
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      void send();
      return;
    }
    if (event.key === "Escape" && onClose && !busy && !sending) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  }

  return (
    <div className="space-y-2">
      <Textarea
        aria-label={label}
        aria-keyshortcuts={onClose ? "Control+Enter Meta+Enter Escape" : "Control+Enter Meta+Enter"}
        placeholder={label}
        rows={3}
        autoFocus={!!onClose}
        disabled={busy}
        className="resize-y bg-background"
        value={draft}
        onChange={event => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
      />
      <div className="flex flex-wrap justify-end gap-2">
        {onClose && <Button type="button" variant="ghost" size="sm" disabled={busy || sending} onClick={onClose}>
          {t("common.cancel")}
        </Button>}
        <Button type="button" size="sm" className="gap-1.5 rounded-full" disabled={busy || sending || !draft.trim()}
          aria-busy={sending || undefined} onClick={() => void send()}>
          {sending && <LoadingRing className="size-3.5 shrink-0" />}
          {t("agentWork.send")}
        </Button>
      </div>
    </div>
  );
}

export function AgentWorkQuestion({ task, surface = "card", children }: PropsWithChildren<{
  task: AgentWorkTask;
  surface?: "card" | "inline";
}>) {
  const { question } = task;
  if (!question) return null;
  if (surface === "inline") {
    return (
      <div className="min-w-0 space-y-3">
        <h3 className="whitespace-pre-wrap text-sm font-semibold leading-snug text-foreground [overflow-wrap:anywhere]">
          {question.text}
        </h3>
        {children}
        <Replies key={`${task.task_id}/${question.id}`} task={task} options={question.options} />
      </div>
    );
  }
  return (
    <div
      data-testid="agent-work-question-card"
      className="min-w-0 space-y-4 rounded-panel border border-orange-500/35 bg-orange-500/[0.05] p-4 dark:border-orange-400/30 dark:bg-orange-400/[0.07] sm:p-5"
    >
      <div className="flex items-start gap-2.5">
        <CircleHelp aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-orange-600 dark:text-orange-400" />
        <h3 className="min-w-0 flex-1 whitespace-pre-wrap text-base font-semibold leading-snug text-foreground [overflow-wrap:anywhere]">
          {question.text}
        </h3>
      </div>
      {children}
      <Replies key={`${task.task_id}/${question.id}`} task={task} options={question.options} />
    </div>
  );
}

function Replies({ task, options }: { task: AgentWorkTask; options: string[] }) {
  const { t } = useTranslation();
  const { busy, answer } = useAgentWork();
  const [writing, setWriting] = useState(false);
  const [pendingOption, setPendingOption] = useState<number | null>(null);
  const reply = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);

  useEffect(() => {
    if (!busy) setPendingOption(null);
  }, [busy]);

  useLayoutEffect(() => {
    if (!writing && !busy && returnFocus.current) {
      returnFocus.current = false;
      reply.current?.focus();
    }
  }, [writing, busy]);

  function choose(index: number) {
    if (busy) return;
    setPendingOption(index);
    void answer(task, `#${index + 1}`);
  }

  return (
    <div className="space-y-3">
      <p className="flex items-start gap-1.5 text-caption text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" />{t("agentWork.clarification")}
      </p>
      {options.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {options.map((option, index) => {
            const chosen = busy && pendingOption === index;
            return (
              <Button
                type="button"
                key={index}
                variant={chosen ? "default" : "outline"}
                size="sm"
                disabled={busy}
                aria-busy={chosen || undefined}
                data-pending={chosen ? "true" : undefined}
                className={cn(
                  "h-auto min-h-9 max-w-full gap-1.5 whitespace-normal rounded-full py-1.5 text-start [overflow-wrap:anywhere]",
                  chosen ? "disabled:opacity-90" : "bg-background/90",
                )}
                onClick={() => choose(index)}
              >
                {chosen && <LoadingRing className="size-3.5 shrink-0" />}
                <span>{option}</span>
              </Button>
            );
          })}
          <Button type="button" ref={reply} variant="ghost" size="sm" className="rounded-full text-muted-foreground"
            aria-expanded={writing} disabled={busy} onClick={() => setWriting(!writing)}>{t("agentWork.reply")}</Button>
        </div>
      )}
      {(writing || !options.length) && (
        <WorkTextInput label={t("agentWork.answer")} onSend={text => answer(task, text)}
          onClose={options.length ? () => { returnFocus.current = true; setWriting(false); } : undefined} />
      )}
    </div>
  );
}
