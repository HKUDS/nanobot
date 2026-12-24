import { useRef, useState, type PropsWithChildren } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Info } from "@/icons";
import type { AgentWorkTask } from "@/lib/endpoints/agents";
import { useAgentWork } from "./AgentWorkContext";

export function WorkTextInput({ label, onSend, onClose }: {
  label: string;
  onSend: (text: string) => Promise<boolean>;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const { busy } = useAgentWork();
  const [draft, setDraft] = useState("");

  async function send() {
    if (!busy && draft.trim() && await onSend(draft.trim())) {
      setDraft("");
      onClose?.();
    }
  }

  return (
    <div className="space-y-2">
      <Textarea aria-label={label} placeholder={label} rows={3} autoFocus={!!onClose} disabled={busy}
        className="resize-y" value={draft} onChange={event => setDraft(event.target.value)} />
      <div className="flex flex-wrap justify-end gap-2">
        {onClose && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>
          {t("common.cancel")}
        </Button>}
        <Button type="button" size="sm" className="rounded-full" disabled={busy || !draft.trim()} onClick={send}>
          {t("agentWork.send")}
        </Button>
      </div>
    </div>
  );
}

export function AgentWorkQuestion({ task, children }: PropsWithChildren<{ task: AgentWorkTask }>) {
  const { question } = task;
  if (!question) return null;
  return (
    <div className="min-w-0 space-y-4">
      <h3 className="whitespace-pre-wrap font-semibold [overflow-wrap:anywhere]">{question.text}</h3>
      {children}
      <Replies key={`${task.task_id}/${question.id}`} task={task} options={question.options} />
    </div>
  );
}

function Replies({ task, options }: { task: AgentWorkTask; options: string[] }) {
  const { t } = useTranslation();
  const { busy, answer } = useAgentWork();
  const [writing, setWriting] = useState(false);
  const reply = useRef<HTMLButtonElement>(null);

  return (
    <div className="space-y-3">
      <p className="flex items-start gap-1.5 text-caption text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" />{t("agentWork.clarification")}
      </p>
      {options.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {options.map((option, index) => (
            <Button type="button" key={index} variant="outline" size="sm" disabled={busy}
              className="h-auto min-h-9 max-w-full whitespace-normal rounded-full py-1.5 text-start [overflow-wrap:anywhere]"
              onClick={() => answer(task, `#${index + 1}`)}>{option}</Button>
          ))}
          <Button type="button" ref={reply} variant="ghost" size="sm" className="rounded-full text-muted-foreground"
            aria-expanded={writing} disabled={busy} onClick={() => setWriting(!writing)}>{t("agentWork.reply")}</Button>
        </div>
      )}
      {(writing || !options.length) && (
        <WorkTextInput label={t("agentWork.answer")} onSend={text => answer(task, text)}
          onClose={options.length ? () => { setWriting(false); reply.current?.focus(); } : undefined} />
      )}
    </div>
  );
}
