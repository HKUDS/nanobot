import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { MarkdownText } from "@/components/MarkdownText";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Scrollbar } from "@/components/ui/scrollbar";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Activity, Bot, CancelledTaskIcon, Check, ChevronLeft, ChevronRight, CircleAlert, CircleHelp, Clock,
  ConversationIcon, FileText, RefreshCw, TriangleAlert,
} from "@/icons";
import type { AgentArtifact, AgentWorkTask } from "@/lib/endpoints/agents";
import { formatCompactRelativeTime } from "@/lib/session-intelligence";
import { cn } from "@/lib/utils";
import { useAgentWork } from "./AgentWorkContext";
import { AgentWorkActions, AgentWorkSteps } from "./AgentWorkActions";
import { AgentWorkQuestion } from "./AgentWorkQuestion";

type Target = { taskId?: string; artifactId?: string };
type Selection = Target & { page: "list" | "item" | "nested" };
type Entry = { task: AgentWorkTask; artifact?: AgentArtifact };

function groupWork(tasks: AgentWorkTask[]) {
  const artifacts: Required<Entry>[] = [];
  const groups: Record<"pending" | "following" | "artifacts" | "finished", Entry[]> = {
    pending: [], following: [], artifacts, finished: [],
  };
  for (const task of tasks) {
    if (task.question) groups.pending.push({ task });
    else if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") groups.finished.push({ task });
    else groups.following.push({ task });
    for (const artifact of task.artifacts) artifacts.push({ task, artifact });
  }
  artifacts.sort((a, b) => Date.parse(b.artifact.created_at) - Date.parse(a.artifact.created_at));
  return groups;
}

function statusTone(task: AgentWorkTask) {
  if (task.question) return "text-orange-700 dark:text-orange-400";
  if (task.status === "failed") return "text-red-600 dark:text-red-400";
  if (task.status === "blocked") return "text-amber-700 dark:text-amber-400";
  if (task.status === "active" || task.status === "completed") return "text-teal-700 dark:text-teal-400";
  return "text-muted-foreground";
}

function statusPillTone(task: AgentWorkTask) {
  if (task.question) return "bg-orange-500/12 text-orange-700 dark:bg-orange-400/15 dark:text-orange-400";
  if (task.status === "failed") return "bg-red-500/12 text-red-700 dark:bg-red-400/15 dark:text-red-400";
  if (task.status === "blocked") return "bg-amber-500/12 text-amber-700 dark:bg-amber-400/15 dark:text-amber-400";
  if (task.status === "active" || task.status === "completed") return "bg-teal-500/12 text-teal-700 dark:bg-teal-400/15 dark:text-teal-400";
  return "bg-muted text-muted-foreground";
}

function WorkIcon({ task, artifact }: Entry) {
  if (artifact) return <FileText className="size-4 text-muted-foreground" />;
  if (task.question) return <CircleHelp className="size-4 text-orange-600 dark:text-orange-400" />;
  const Icon = {
    active: Activity, blocked: TriangleAlert, failed: CircleAlert, completed: Check,
    waiting_user: Clock, cancelled: CancelledTaskIcon,
  }[task.status];
  return <Icon className={cn("size-4", statusTone(task))} />;
}

function WorkTime({ date }: { date: string }) {
  const { i18n } = useTranslation();
  return <time dateTime={date} title={new Date(date).toLocaleString(i18n.resolvedLanguage)}>
    {formatCompactRelativeTime(Date.parse(date), i18n.resolvedLanguage)}
  </time>;
}

function Unread({ artifact }: { artifact: AgentArtifact }) {
  const { hasRead } = useAgentWork();
  const { t } = useTranslation();
  return hasRead(artifact.artifact_id) ? null : (
    <span className="size-1.5 shrink-0 rounded-full bg-teal-600 dark:bg-teal-400"><span className="sr-only">{t("agentWork.new")}</span></span>
  );
}

export default function AgentWorkBoard({ taskId, artifactId }: Target) {
  const { t } = useTranslation();
  const { tasks, loading, error, refresh } = useAgentWork();
  const board = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLElement>(null);
  const selectedRow = useRef<HTMLButtonElement>(null);
  const focus = useRef<"list" | "detail">();
  const [compact, setCompact] = useState(false);
  const [owner, setOwner] = useState<{ id: string; name?: string }>({ id: "*" });
  const [target, setTarget] = useState<Selection>({ taskId, artifactId, page: taskId || artifactId ? "item" : "list" });

  useLayoutEffect(() => {
    const node = board.current!;
    const measure = () => setCompact((node.clientWidth || window.innerWidth) < 700);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setOwner({ id: "*" });
    setTarget({ taskId, artifactId, page: taskId || artifactId ? "item" : "list" });
  }, [taskId, artifactId]);

  const names = new Map(tasks.map(task => [task.agent_id, task.agent_name]));
  if (owner.id !== "*" && !names.has(owner.id)) names.set(owner.id, owner.name ?? owner.id);
  const filter = owner.id;
  const visible = filter === "*" ? tasks : tasks.filter(task => task.agent_id === filter);
  const filteredEmpty = filter !== "*" && visible.length === 0 && !loading && !error;
  const groups = groupWork(visible);
  const selected = target.taskId ? visible.find(task => task.task_id === target.taskId)
    : target.artifactId ? groups.artifacts.find(row => row.artifact?.artifact_id === target.artifactId)?.task : undefined;
  const task = selected ?? (groups.pending[0] ?? groups.following[0] ?? groups.finished[0])?.task;
  const artifact = selected?.artifacts.find(item => item.artifact_id === target.artifactId);
  const showDetail = !!task && (!compact || (target.page !== "list" && !!selected));

  // Pin the initial selection so a refresh or reordering won't replace a draft.
  useEffect(() => {
    if (task && !target.taskId && !target.artifactId) setTarget({ taskId: task.task_id, page: "list" });
  }, [task, target]);

  useLayoutEffect(() => {
    if (focus.current === "list") selectedRow.current?.focus();
    if (focus.current === "detail") detail.current?.focus();
    focus.current = undefined;
  });

  function open(entry: Entry, nested = false) {
    setTarget({ taskId: entry.task.task_id, artifactId: entry.artifact?.artifact_id, page: nested ? "nested" : "item" });
    focus.current = "detail";
  }

  function back() {
    if (task && artifact && (target.page === "nested" || !compact)) open({ task });
    else {
      setTarget({ ...target, page: "list" });
      focus.current = "list";
    }
  }

  return (
    <div ref={board} className="flex h-full min-h-0 min-w-0 overflow-hidden">
      <aside aria-label={t("agentWork.work")} hidden={compact && showDetail}
        className={cn("min-w-0 flex-col", !(compact && showDetail) && "flex",
          compact || !task ? "flex-1" : "w-[32%] min-w-64 max-w-80 border-e border-border/70 bg-muted/30")}>
        <div className="flex min-h-14 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3">
          <Select value={filter} onValueChange={value => {
            setOwner(value === "*" ? { id: "*" } : { id: value, name: names.get(value) });
            setTarget({ page: "list" });
          }}>
            <SelectTrigger aria-label={t("namedAgents.allAgents")} className="min-w-0"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="*">{t("namedAgents.allAgents")}</SelectItem>
              {Array.from(names, ([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Button type="button" size={error ? "sm" : "icon"} variant="ghost" className="shrink-0 gap-1.5 text-muted-foreground"
            aria-label={error ? t("agentWork.retry") : t("common.refresh")} disabled={loading} onClick={refresh}>
            {loading ? <LoadingRing className="size-4" /> : <RefreshCw className="size-4" />}
            {error && t("agentWork.retry")}
          </Button>
        </div>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-2.5 pb-8 pt-4">
          <Scrollbar compact />
          {!task && (
            <div className="mx-auto my-8 flex max-w-xs flex-col items-center gap-3 rounded-panel border border-border/60 bg-background/80 px-6 py-8 text-center">
              <span className="flex size-11 items-center justify-center rounded-2xl border border-border/70 bg-muted/50 text-muted-foreground">
                {loading ? <LoadingRing className="size-5" /> : error ? <CircleAlert className="size-5 text-red-600 dark:text-red-400" /> : <Bot className="size-5" />}
              </span>
              <p role="status" className="text-sm font-medium text-foreground">
                {loading ? t("chat.loading") : error ? t("agentWork.loadError") : filteredEmpty ? t("namedAgents.noWork") : t("agentWork.empty")}
              </p>
              {filteredEmpty && (
                <Button type="button" variant="outline" size="sm" onClick={() => { setOwner({ id: "*" }); setTarget({ page: "list" }); }}>
                  {t("namedAgents.allAgents")}
                </Button>
              )}
            </div>
          )}
          {Object.entries(groups).map(([key, rows]) => rows.length > 0 && (
            <section key={key} aria-label={t(`agentWork.${key}`)} className="space-y-1">
              <h2 className="flex items-center gap-2 px-2.5 pb-1 text-ui-label text-muted-foreground">
                <span>{t(`agentWork.${key}`)}</span>
                <span className={cn(
                  "rounded-full px-1.5 py-0.5 text-[11px] tabular-nums",
                  key === "pending"
                    ? "bg-orange-500/12 font-semibold text-orange-700 dark:bg-orange-400/15 dark:text-orange-400"
                    : "bg-foreground/[0.06] font-medium text-muted-foreground",
                )}>
                  {rows.length}
                </span>
              </h2>
              {rows.map(row => {
                const { task: item, artifact: file } = row;
                const current = item === task && file === artifact;
                const activeRow = current && showDetail;
                const title = file?.title ?? item.question?.text ?? item.title;
                const doneSteps = !file ? item.steps.filter(step => step.status === "done").length : 0;
                const activeStep = !file && key === "following" ? item.steps.find(step => step.status === "active") : undefined;
                const isPendingRow = key === "pending";
                const isFailedRow = !file && item.status === "failed";
                const isBlockedRow = !file && item.status === "blocked";
                return (
                  <button
                    key={file?.artifact_id ?? item.task_id}
                    type="button"
                    title={title}
                    ref={current ? selectedRow : undefined}
                    aria-current={activeRow ? "page" : undefined}
                    data-selected={activeRow ? "true" : undefined}
                    onClick={() => open(row)}
                    className={cn(
                      "relative flex w-full items-start gap-2.5 rounded-control border pe-2.5 ps-3.5 py-2.5 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      activeRow
                        ? cn(
                          "bg-background shadow-sm before:absolute before:inset-y-2 before:start-1 before:w-[3px] before:rounded-full dark:bg-background/95",
                          isPendingRow
                            ? "border-orange-500/60 before:bg-orange-500 dark:border-orange-400/55 dark:before:bg-orange-400"
                            : isFailedRow
                              ? "border-red-500/55 before:bg-red-500 dark:border-red-400/50 dark:before:bg-red-400"
                              : "border-foreground/25 before:bg-foreground/80 dark:border-foreground/30 dark:before:bg-foreground/85",
                        )
                        : isPendingRow
                          ? "border-orange-500/20 bg-orange-500/[0.025] hover:border-orange-500/35 hover:bg-orange-500/[0.06] dark:border-orange-400/20 dark:bg-orange-400/[0.035] dark:hover:border-orange-400/30 dark:hover:bg-orange-400/[0.07]"
                          : isFailedRow
                            ? "border-transparent hover:bg-red-500/[0.05] dark:hover:bg-red-400/[0.07]"
                            : "border-transparent hover:bg-foreground/[0.04]",
                    )}
                  >
                    <span className="mt-0.5 shrink-0"><WorkIcon {...row} /></span>
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="flex items-center gap-1.5 text-ui-body">
                        <span className={cn("min-w-0 flex-1 truncate", activeRow ? "font-semibold text-foreground" : "text-foreground/90")}>{title}</span>
                        {file && <Unread artifact={file} />}
                        {(isBlockedRow || isFailedRow) && (
                          <span className={cn("shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium leading-none", statusPillTone(item))}>
                            {t(`namedAgents.status.${item.status}`)}
                          </span>
                        )}
                      </span>
                      <span className="flex items-center gap-2 text-caption text-muted-foreground">
                        <span className="max-w-[55%] truncate">{item.agent_name}</span>
                        {file ? (
                          <span className="truncate"><WorkTime date={file.created_at} /></span>
                        ) : item.question ? (
                          <span className="truncate">{item.title}</span>
                        ) : !isBlockedRow && !isFailedRow ? (
                          <span className={cn("truncate", item.status === "active" && statusTone(item))}>
                            {t(`namedAgents.status.${item.status}`)}
                          </span>
                        ) : null}
                        {!file && key === "following" && item.steps.length > 0 && (
                          <span className="ms-auto shrink-0 tabular-nums text-muted-foreground">
                            {doneSteps}/{item.steps.length}
                          </span>
                        )}
                      </span>
                      {activeStep && (
                        <span className="block truncate text-caption text-muted-foreground">
                          {activeStep.text}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </section>
          ))}
        </div>
      </aside>
      {task && showDetail && (
        <section key={task.task_id} ref={detail} tabIndex={-1} aria-label={t("agentWork.detail")}
          className="flex min-w-0 flex-1 flex-col outline-none">
          <WorkHeader task={task} compact={compact} onBack={compact || artifact ? back : undefined} />
          <div hidden={!!artifact} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <Scrollbar />
            <TaskDetail task={task} onRead={file => open({ task, artifact: file }, true)} />
          </div>
          {artifact && <ArtifactReader key={artifact.artifact_id} task={task} artifact={artifact} onTask={() => open({ task })} />}
        </section>
      )}
    </div>
  );
}

function WorkHeader({ task, compact, onBack }: { task: AgentWorkTask; compact: boolean; onBack?: () => void }) {
  const { t } = useTranslation();
  const { openSession } = useAgentWork();
  const nav = (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      {onBack && (
        <>
          <Button type="button" size="sm" variant="ghost" className="shrink-0 gap-1 px-2 text-caption" onClick={onBack}>
            <ChevronLeft className="size-4 rtl:rotate-180" />{t("agentWork.back")}
          </Button>
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border/70" />
        </>
      )}
      <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1 text-caption" title={`${task.agent_name} / ${task.title}`}>
        <Bot className="size-4 shrink-0" />
        <span className="max-w-[40%] shrink-0 truncate">{task.agent_name}</span>
        <ChevronRight className="size-3 shrink-0 rtl:rotate-180" />
        <span className="min-w-0 truncate font-medium text-foreground/85">{task.title}</span>
      </div>
    </div>
  );
  const actions = (
    <div className="flex shrink-0 items-center gap-1">
      <Button type="button" variant="ghost" size="sm" className="gap-1.5 px-2 text-caption" onClick={() => openSession(task.source_key)}>
        <ConversationIcon className="size-4" />{t("agentWork.source")}
      </Button>
      <Button type="button" variant="ghost" size="sm" className="gap-1.5 px-2 text-caption" onClick={() => openSession(task.session_key)}>
        <Bot className="size-4" />{t("agentWork.session")}
      </Button>
    </div>
  );
  if (compact) {
    return (
      <div className="flex shrink-0 flex-col gap-0.5 border-b border-border/70 px-2.5 py-1.5 text-muted-foreground">
        <div className="flex min-h-9 min-w-0 items-center">{nav}</div>
        <div className="flex items-center justify-end">{actions}</div>
      </div>
    );
  }
  return (
    <div className="flex min-h-14 shrink-0 items-center gap-2 border-b border-border/70 px-3 py-1.5 text-muted-foreground">
      {nav}
      {actions}
    </div>
  );
}

const readingColumn = "mx-auto max-w-2xl space-y-5 px-5 pb-12 pt-7 sm:px-10 sm:pt-12 [overflow-wrap:anywhere]";
const linkStyle = "flex w-full items-center gap-2.5 rounded-panel border border-border/70 bg-background/80 px-4 py-3 text-start text-ui transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function TaskDetail({ task, onRead }: { task: AgentWorkTask; onRead: (file: AgentArtifact) => void }) {
  const { t } = useTranslation();
  const context = <>
    {task.result && <MarkdownText>{task.result}</MarkdownText>}
    {task.artifacts.map(file => (
      <button key={file.artifact_id} type="button" className={linkStyle} onClick={() => onRead(file)}>
        <FileText className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">{file.title}</span><Unread artifact={file} />
        <span className="hidden text-caption text-muted-foreground sm:block"><WorkTime date={file.created_at} /></span>
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground rtl:rotate-180" />
      </button>
    ))}
  </>;
  return (
    <article className={readingColumn}>
      <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
        <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-medium", statusPillTone(task))}>
          <WorkIcon task={task} />
          <span>{task.question ? t("agentWork.question") : t(`namedAgents.status.${task.status}`)}</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <Bot className="size-3.5 shrink-0" />
          <span>{task.agent_name}</span>
        </span>
        <WorkTime date={task.updated_at} />
      </div>
      <h2 className="text-title">{task.title}</h2>
      {task.question ? <AgentWorkQuestion task={task} surface="card">{context}</AgentWorkQuestion> : context}
      <AgentWorkSteps task={task} />
      <AgentWorkActions key={task.run_id} task={task} />
    </article>
  );
}

function ArtifactReader({ task, artifact, onTask }: { task: AgentWorkTask; artifact: AgentArtifact; onTask: () => void }) {
  const { t } = useTranslation();
  const { readArtifact } = useAgentWork();
  const [text, setText] = useState<string | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setText(undefined);
    readArtifact(task, artifact).then(result => { if (!cancelled) setText(result); });
    return () => { cancelled = true; };
  }, [task.task_id, artifact.artifact_id, readArtifact, attempt]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <Scrollbar />
      <article className={readingColumn}>
        <button
          type="button"
          data-testid="artifact-parent-bar"
          onClick={onTask}
          className="flex w-full items-center gap-2.5 rounded-panel border border-border/70 bg-muted/35 px-3.5 py-2.5 text-start text-caption transition-colors hover:bg-muted/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <WorkIcon task={task} />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{task.title}</span>
          <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium leading-none", statusPillTone(task))}>
            {task.question ? t("agentWork.question") : t(`namedAgents.status.${task.status}`)}
          </span>
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground rtl:rotate-180" />
        </button>
        <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
          <FileText className="size-4 shrink-0" />
          <span>{t("agentWork.artifact")}</span>
          <span>{task.agent_name}</span>
          <WorkTime date={artifact.created_at} />
        </div>
        <h2 className="text-title">{artifact.title}</h2>
        {text === undefined ? (
          <p role="status" className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <LoadingRing className="size-4 shrink-0" />
            <span>{t("chat.loading")}</span>
          </p>
        ) : text === null ? (
          <div className="space-y-3">
            <p role="status" className="text-sm text-muted-foreground">{t("agentWork.loadError")}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => setAttempt(n => n + 1)}>{t("agentWork.retry")}</Button>
          </div>
        ) : <MarkdownText>{text}</MarkdownText>}
        {task.question && (
          <button
            type="button"
            className="flex w-full items-center gap-2.5 rounded-panel border border-orange-500/35 bg-orange-500/[0.05] px-4 py-3 text-start text-ui transition-colors hover:bg-orange-500/[0.09] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:border-orange-400/30 dark:bg-orange-400/[0.07] dark:hover:bg-orange-400/[0.11]"
            onClick={onTask}
          >
            <WorkIcon task={task} />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">{task.question.text}</span>
            <ChevronRight className="size-4 shrink-0 text-orange-600 dark:text-orange-400 rtl:rotate-180" />
          </button>
        )}
      </article>
    </div>
  );
}
