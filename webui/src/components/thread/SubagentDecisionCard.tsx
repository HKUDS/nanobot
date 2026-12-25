import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";

import {
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eye,
  HelpIcon,
  PromptNavigationIcon,
} from "@/icons";
import { useSubagentTasks } from "@/components/thread/subagent-tasks-context";
import { Button } from "@/components/ui/button";
import { HoverHint } from "@/components/ui/hover-hint";
import { LoadingRing } from "@/components/ui/loading-ring";
import {
  isWaitingSubagentTask,
  type ObservedSubagentTask,
  type SubagentDecisionOption,
  type SubagentPendingQuestion,
} from "@/lib/subagent-tasks";
import { cn } from "@/lib/utils";

type PendingAnswerKind =
  | { kind: "option"; option: string }
  | { kind: "custom" }
  | null;

export function SubagentDecisionContent({
  task,
  question,
  answering,
  onAnswer,
  onEscape,
  inputRef,
  compact = false,
}: {
  task: ObservedSubagentTask;
  question: SubagentPendingQuestion;
  answering: boolean;
  onAnswer: (task: ObservedSubagentTask, questionId: string, reply: string) => Promise<boolean>;
  onEscape?: () => void;
  inputRef?: RefObject<HTMLInputElement>;
  compact?: boolean;
}) {
  const { t } = useTranslation("common");
  const questionKey = `${task.task_id}:${question.id}`;
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [pendingKind, setPendingKind] = useState<PendingAnswerKind>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!answering) setPendingKind(null);
  }, [answering, questionKey]);

  const draft = drafts[questionKey] ?? "";
  const busy = answering || pendingKind !== null;

  const submitReply = useCallback(
    async (reply: string, kind: Exclude<PendingAnswerKind, null>) => {
      const trimmed = reply.trim();
      if (!trimmed || busy) return;
      setPendingKind(kind);
      try {
        const accepted = await onAnswer(task, question.id, trimmed);
        if (!mountedRef.current) return;
        if (accepted && kind.kind === "custom") {
          setDrafts((current) => {
            if (!(questionKey in current)) return current;
            const next = { ...current };
            delete next[questionKey];
            return next;
          });
        }
      } finally {
        if (mountedRef.current) setPendingKind(null);
      }
    },
    [busy, onAnswer, question.id, questionKey, task],
  );

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitReply(draft, { kind: "custom" });
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape" && onEscape) {
      event.preventDefault();
      event.stopPropagation();
      onEscape();
    }
  };

  const situation = question.situation?.trim() || "";
  const background = question.background?.trim() || "";
  const assessment = question.assessment?.trim() || question.question.trim();
  const hasStructuredBrief = Boolean(situation || background);
  const optionItems = useMemo<SubagentDecisionOption[]>(() => {
    if (question.option_details && question.option_details.length > 0) {
      return question.option_details;
    }
    return question.options.map((label) => ({ label }));
  }, [question.option_details, question.options]);
  const hasDetailedOptions = optionItems.some(
    (option) => Boolean(option.tradeoff?.trim()) || option.recommended === true,
  );

  return (
    <div className={cn("min-w-0", compact ? "space-y-2" : "mt-1.5 space-y-2")}>
      {hasStructuredBrief ? (
        <dl
          data-testid="subagent-decision-brief"
          className="grid gap-1 rounded-xl bg-foreground/[0.03] px-2.5 py-2 text-xs leading-relaxed dark:bg-white/[0.04]"
        >
          {situation ? (
            <div className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2">
              <dt className="shrink-0 font-medium text-amber-700 dark:text-amber-300">
                {t("thread.subagents.decision.situationLabel")}
              </dt>
              <dd
                data-testid="subagent-decision-situation"
                className="min-w-0 break-words text-foreground/90"
              >
                {situation}
              </dd>
            </div>
          ) : null}
          {background ? (
            <div className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2">
              <dt className="shrink-0 font-medium text-muted-foreground">
                {t("thread.subagents.decision.backgroundLabel")}
              </dt>
              <dd
                data-testid="subagent-decision-background"
                className="min-w-0 break-words text-muted-foreground"
              >
                {background}
              </dd>
            </div>
          ) : null}
        </dl>
      ) : question.context.trim() ? (
        <p
          data-testid="subagent-decision-context"
          className="line-clamp-2 break-words text-xs leading-relaxed text-muted-foreground"
        >
          {question.context}
        </p>
      ) : null}

      <div className="space-y-0.5">
        {hasStructuredBrief ? (
          <span className="block text-[11px] font-medium text-muted-foreground">
            {t("thread.subagents.decision.assessmentLabel")}
          </span>
        ) : null}
        <p
          data-testid="subagent-decision-question"
          className="break-words text-[13.5px] font-medium leading-snug text-foreground"
        >
          {assessment}
        </p>
      </div>

      {optionItems.length > 0 ? (
        hasDetailedOptions ? (
          <div
            role="group"
            aria-label={assessment}
            className={cn(
              "grid gap-1.5 pt-0.5",
              !compact && optionItems.length >= 2 && "sm:grid-cols-2",
            )}
          >
            {optionItems.map((option) => {
              const optionLoading = busy && pendingKind?.kind === "option" && pendingKind.option === option.label;
              const tradeoff = option.tradeoff?.trim();
              return (
                <button
                  key={option.label}
                  type="button"
                  disabled={busy}
                  aria-busy={optionLoading || undefined}
                  data-testid="subagent-decision-option"
                  data-recommended={option.recommended ? "true" : undefined}
                  onClick={() => void submitReply(option.label, { kind: "option", option: option.label })}
                  className={cn(
                    "flex min-h-9 w-full flex-col items-start gap-0.5 rounded-xl border px-3 py-2 text-start transition-colors",
                    option.recommended
                      ? "border-foreground/20 bg-foreground/[0.035] dark:border-white/20 dark:bg-white/[0.06]"
                      : "border-foreground/[0.11] bg-background/75 dark:border-white/[0.11] dark:bg-white/[0.03]",
                    "text-foreground hover:border-amber-500/45 hover:bg-amber-500/10",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    "disabled:pointer-events-none disabled:opacity-55",
                    "dark:hover:border-amber-400/45 dark:hover:bg-amber-400/10",
                  )}
                >
                  <span className="flex w-full min-w-0 items-center gap-1.5 text-[12.5px] font-medium leading-snug">
                    {optionLoading ? <LoadingRing className="h-3 w-3 shrink-0" /> : null}
                    <span className="min-w-0 flex-1 break-words">{option.label}</span>
                    {option.recommended ? (
                      <span
                        data-testid="subagent-decision-recommended"
                        className="inline-flex shrink-0 items-center rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-semibold leading-none text-amber-700 dark:bg-amber-400/15 dark:text-amber-300"
                      >
                        {t("thread.subagents.decision.recommendedBadge")}
                      </span>
                    ) : null}
                  </span>
                  {tradeoff ? (
                    <span
                      data-testid="subagent-decision-tradeoff"
                      className="line-clamp-2 break-words text-[11.5px] leading-snug text-muted-foreground"
                    >
                      {tradeoff}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : (
          <div
            role="group"
            aria-label={assessment}
            className="flex flex-wrap gap-1.5 pt-0.5"
          >
            {optionItems.map((option) => {
              const optionLoading = busy && pendingKind?.kind === "option" && pendingKind.option === option.label;
              return (
                <button
                  key={option.label}
                  type="button"
                  disabled={busy}
                  aria-busy={optionLoading || undefined}
                  data-testid="subagent-decision-option"
                  onClick={() => void submitReply(option.label, { kind: "option", option: option.label })}
                  className={cn(
                    "inline-flex min-h-8 max-w-full items-center rounded-full border px-3 py-1 text-start text-[12.5px] font-medium leading-snug transition-colors sm:min-h-7",
                    "border-foreground/[0.12] bg-background/75 text-foreground",
                    "hover:border-amber-500/45 hover:bg-amber-500/10",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    "disabled:pointer-events-none disabled:opacity-55",
                    "dark:border-white/[0.12] dark:bg-white/[0.04] dark:hover:border-amber-400/45 dark:hover:bg-amber-400/10",
                  )}
                >
                  {optionLoading ? <LoadingRing className="me-1.5 h-3 w-3 shrink-0" /> : null}
                  <span className="break-words">{option.label}</span>
                </button>
              );
            })}
          </div>
        )
      ) : null}

      <form onSubmit={handleFormSubmit} className="flex min-w-0 items-center gap-1.5 pt-0.5">
        <input
          ref={inputRef}
          type="text"
          maxLength={4000}
          value={draft}
          disabled={busy}
          onChange={(event) => {
            const nextValue = event.target.value;
            setDrafts((current) => ({ ...current, [questionKey]: nextValue }));
          }}
          onKeyDown={handleInputKeyDown}
          placeholder={t("thread.subagents.decision.replyPlaceholder")}
          aria-label={t("thread.subagents.decision.replyAria")}
          data-testid="subagent-decision-input"
          className={cn(
            "h-9 min-w-0 flex-1 rounded-full border px-3 text-[13px] leading-5 outline-none transition-colors sm:h-8",
            "border-foreground/[0.11] bg-background/80 text-foreground placeholder:text-muted-foreground/75",
            "focus-visible:border-amber-500/50 focus-visible:ring-2 focus-visible:ring-ring/60",
            "disabled:cursor-not-allowed disabled:opacity-55",
            "dark:border-white/[0.11] dark:bg-white/[0.04] dark:focus-visible:border-amber-400/50",
          )}
        />
        <Button
          type="submit"
          size="icon"
          variant="ghost"
          disabled={busy || !draft.trim()}
          aria-busy={busy && pendingKind?.kind === "custom" ? true : undefined}
          aria-label={t("thread.subagents.decision.submit")}
          data-testid="subagent-decision-submit"
          className={cn(
            "h-9 w-9 shrink-0 rounded-full sm:h-8 sm:w-8",
            draft.trim() && !busy
              ? "bg-foreground text-background hover:bg-foreground/90 hover:text-background"
              : "bg-foreground/[0.06] text-muted-foreground",
          )}
        >
          {busy && pendingKind?.kind === "custom" ? (
            <LoadingRing className="h-3.5 w-3.5" />
          ) : (
            <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" aria-hidden />
          )}
        </Button>
      </form>

      <p
        data-testid="subagent-decision-disclaimer"
        className="text-[11px] leading-4 text-muted-foreground/80"
      >
        {t("thread.subagents.decision.clarificationOnly")}
      </p>
    </div>
  );
}

export const SubagentDecisionCard = memo(function SubagentDecisionCard({
  onJumpToTurn,
}: {
  onJumpToTurn?: (turnId: string) => void;
} = {}) {
  const { t } = useTranslation("common");
  const context = useSubagentTasks();
  const cardRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastFocusSignalRef = useRef(0);

  const waitingTasks = useMemo(
    () => (context?.available ? context.tasks.filter(isWaitingSubagentTask) : []),
    [context?.available, context?.tasks],
  );

  const activeIndex = useMemo(() => {
    if (!waitingTasks.length) return -1;
    const matched = context?.focusedDecisionTaskId
      ? waitingTasks.findIndex((task) => task.task_id === context.focusedDecisionTaskId)
      : -1;
    return matched >= 0 ? matched : 0;
  }, [context?.focusedDecisionTaskId, waitingTasks]);

  const activeTask = activeIndex >= 0 ? waitingTasks[activeIndex] : null;
  const open = Boolean(context?.available && context.decisionCardOpen && activeTask);
  const focusSignal = context?.decisionFocusSignal ?? 0;

  useEffect(() => {
    if (!open || focusSignal === lastFocusSignalRef.current) return;
    lastFocusSignalRef.current = focusSignal;
    const frame = requestAnimationFrame(() => {
      const firstOption = cardRef.current?.querySelector<HTMLButtonElement>("[data-testid='subagent-decision-option']");
      (firstOption ?? inputRef.current)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusSignal, open, activeTask?.task_id]);

  if (!context || !open || !activeTask) return null;

  const total = waitingTasks.length;
  const answering = context.answeringId === activeTask.task_id;
  const promoting = context.promotingId === activeTask.task_id;
  const prevTask = total > 1 ? waitingTasks[(activeIndex - 1 + total) % total] : null;
  const nextTask = total > 1 ? waitingTasks[(activeIndex + 1) % total] : null;

  const handleCardKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
    event.preventDefault();
    context.collapseDecision();
  };

  return (
    <div
      className="mx-auto mb-2 w-full max-w-[var(--composer-content-width,49.5rem)] px-1 sm:px-0"
      onKeyDown={handleCardKeyDown}
    >
      <div
        ref={cardRef}
        role="region"
        data-state="enter"
        data-testid="subagent-decision-card"
        data-task-id={activeTask.task_id}
        aria-label={`${t("thread.subagents.decision.title")}: ${activeTask.title}`}
        className={cn(
          "composer-status-strip relative z-20 overflow-hidden rounded-panel border px-3.5 py-3",
          "border-black/[0.06] bg-popover/92 shadow-[0_10px_28px_rgba(15,23,42,0.08)] backdrop-blur-md",
          "dark:border-white/[0.09] dark:bg-popover/92 dark:shadow-[0_14px_34px_rgba(0,0,0,0.34)]",
        )}
        style={{ "--composer-strip-max-height": "480px" } as CSSProperties}
      >
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span
              aria-hidden
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300"
            >
              <HelpIcon className="h-3.5 w-3.5" />
            </span>
            <span className="min-w-0 truncate text-[12.5px] font-semibold text-foreground">
              {activeTask.title}
            </span>
            {total > 1 ? (
              <div
                className="ms-1 inline-flex shrink-0 items-center gap-0.5 rounded-full bg-foreground/[0.06] px-1 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground dark:bg-white/[0.08]"
                aria-label={t("thread.subagents.decision.questionIndex", {
                  current: activeIndex + 1,
                  total,
                })}
              >
                <button
                  type="button"
                  aria-label={t("thread.subagents.decision.prev")}
                  onClick={() => prevTask && context.selectDecision(prevTask.task_id)}
                  className="inline-flex h-5 w-5 items-center justify-center rounded-full transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ChevronLeft className="h-3 w-3 rtl:rotate-180" aria-hidden />
                </button>
                <span data-testid="subagent-decision-counter" className="px-0.5">
                  {activeIndex + 1}/{total}
                </span>
                <button
                  type="button"
                  aria-label={t("thread.subagents.decision.next")}
                  onClick={() => nextTask && context.selectDecision(nextTask.task_id)}
                  className="inline-flex h-5 w-5 items-center justify-center rounded-full transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ChevronRight className="h-3 w-3 rtl:rotate-180" aria-hidden />
                </button>
              </div>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {onJumpToTurn && activeTask.delivery_mode === "inline_turn" && activeTask.origin_turn_id ? (
              <HoverHint content={t("thread.subagents.inline.jumpToQuestion")}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  data-testid="subagent-decision-jump"
                  aria-label={t("thread.subagents.inline.jumpToQuestion")}
                  onClick={() => onJumpToTurn(activeTask.origin_turn_id!)}
                  className="h-7 w-7 rounded-full text-muted-foreground hover:text-foreground"
                >
                  <PromptNavigationIcon className="h-3.5 w-3.5" aria-hidden />
                </Button>
              </HoverHint>
            ) : null}
            <HoverHint content={t("thread.subagents.decision.inspect")}>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="subagent-decision-inspect"
                aria-label={t("thread.subagents.decision.inspect")}
                onClick={(event) => context.open(activeTask, event.currentTarget)}
                className="h-7 w-7 rounded-full text-muted-foreground hover:text-foreground"
              >
                <Eye className="h-3.5 w-3.5" aria-hidden />
              </Button>
            </HoverHint>
            {context.openAsChat ? (
              <HoverHint content={t("thread.subagents.openAsChat")}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={promoting || answering}
                  aria-busy={promoting || undefined}
                  data-testid="subagent-decision-promote"
                  aria-label={t("thread.subagents.openAsChat")}
                  onClick={() => void context.openAsChat?.(activeTask)}
                  className="h-7 w-7 rounded-full text-muted-foreground hover:text-foreground"
                >
                  {promoting ? (
                    <LoadingRing className="h-3.5 w-3.5" />
                  ) : (
                    <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
                  )}
                </Button>
              </HoverHint>
            ) : null}
            <HoverHint content={t("thread.subagents.decision.collapse")}>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="subagent-decision-collapse"
                aria-label={t("thread.subagents.decision.collapse")}
                onClick={context.collapseDecision}
                className="h-7 w-7 rounded-full text-muted-foreground hover:text-foreground"
              >
                <ChevronDown className="h-3.5 w-3.5" aria-hidden />
              </Button>
            </HoverHint>
          </div>
        </div>

        <SubagentDecisionContent
          task={activeTask}
          question={activeTask.pending_question}
          answering={answering}
          onAnswer={context.answer}
          onEscape={context.collapseDecision}
          inputRef={inputRef}
        />
      </div>
    </div>
  );
});
