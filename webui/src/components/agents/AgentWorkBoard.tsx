import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { MarkdownText } from "@/components/MarkdownText";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Activity, Bot, CancelledTaskIcon, Check, ChevronLeft, ChevronRight, CircleAlert, CircleHelp, Clock,
  ConversationIcon, FileText, RefreshCw,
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
    else if (task.status === "completed" || task.status === "cancelled") groups.finished.push({ task });
    else groups.following.push({ task });
    for (const artifact of task.artifacts) artifacts.push({ task, artifact });
  }
  artifacts.sort((a, b) => Date.parse(b.artifact.created_at) - Date.parse(a.artifact.created_at));
  return groups;
}

function WorkIcon({ task, artifact }: Entry) {
  if (artifact) return <FileText className="size-4 text-muted-foreground" />;
  if (task.question) return <CircleHelp className="size-4 text-orange-700 dark:text-orange-400" />;
  const Icon = { active: Activity, blocked: Clock, failed: CircleAlert, completed: Check,
    waiting_user: Clock, cancelled: CancelledTaskIcon }[task.status];
  return <Icon className={cn("size-4", task.status === "active" || task.status === "completed"
    ? "text-teal-700 dark:text-teal-400" : task.status === "failed" ? "text-red-600 dark:text-red-400" : "text-muted-foreground")} />;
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
  const [owner, setOwner] = useState("*");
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
    setOwner("*");
    setTarget({ taskId, artifactId, page: taskId || artifactId ? "item" : "list" });
  }, [taskId, artifactId]);

  const names = new Map(tasks.map(task => [task.agent_id, task.agent_name]));
  const filter = names.has(owner) ? owner : "*";
  const visible = filter === "*" ? tasks : tasks.filter(task => task.agent_id === filter);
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
          compact || !task ? "flex-1" : "w-[31%] min-w-60 max-w-80 border-e border-border/70 bg-muted/30")}>
        <div className="flex min-h-14 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3">
          <Select value={filter} onValueChange={value => { setOwner(value); setTarget({ page: "list" }); }}>
            <SelectTrigger aria-label={t("namedAgents.allAgents")} className="min-w-0"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="*">{t("namedAgents.allAgents")}</SelectItem>
              {Array.from(names, ([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Button type="button" size={error ? "sm" : "icon"} variant="ghost" className="shrink-0 gap-1.5 text-muted-foreground"
            aria-label={error ? t("agentWork.retry") : t("common.refresh")} disabled={loading} onClick={refresh}>
            <RefreshCw className="size-4" />{error && t("agentWork.retry")}
          </Button>
        </div>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-2 pb-8 pt-4">
          {!task && <div className="space-y-3 py-8 text-center text-sm text-muted-foreground">
            <p role="status">{loading ? t("chat.loading") : error ? t("agentWork.loadError") : t("agentWork.empty")}</p>
          </div>}
          {Object.entries(groups).map(([key, rows]) => rows.length > 0 && (
            <section key={key} aria-label={t(`agentWork.${key}`)}>
              <h2 className="px-3 pb-1 text-ui-label text-muted-foreground">
                {t(`agentWork.${key}`)}{key === "pending" && <span className="ms-2 text-orange-700 dark:text-orange-400">{rows.length}</span>}
              </h2>
              {rows.map(row => {
                const { task: item, artifact: file } = row;
                const current = item === task && file === artifact;
                const title = file?.title ?? item.question?.text ?? item.title;
                return (
                  <button key={file?.artifact_id ?? item.task_id} type="button" title={title}
                    ref={current ? selectedRow : undefined} aria-current={current && showDetail ? "page" : undefined}
                    onClick={() => open(row)} className={cn("flex w-full items-start gap-2.5 rounded-control px-3 py-2.5 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      current && showDetail ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.04]")}>
                    <span className="mt-0.5 shrink-0"><WorkIcon {...row} /></span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2 text-ui-body"><span className="truncate">{title}</span>{file && <Unread artifact={file} />}</span>
                      <span className="mt-0.5 flex gap-2 text-caption text-muted-foreground">
                        <span className="max-w-[55%] truncate">{item.agent_name}</span>
                        <span className="truncate">{file ? <WorkTime date={file.created_at} /> : item.question ? item.title : t(`namedAgents.status.${item.status}`)}</span>
                      </span>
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
          <WorkHeader task={task} onBack={compact || artifact ? back : undefined} />
          <div hidden={!!artifact} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <TaskDetail task={task} onRead={file => open({ task, artifact: file }, true)} />
          </div>
          {artifact && <ArtifactReader key={artifact.artifact_id} task={task} artifact={artifact} onTask={() => open({ task })} />}
        </section>
      )}
    </div>
  );
}

function WorkHeader({ task, onBack }: { task: AgentWorkTask; onBack?: () => void }) {
  const { t } = useTranslation();
  const { openSession } = useAgentWork();
  return (
    <div className="flex min-h-14 shrink-0 flex-wrap items-center gap-1 border-b border-border/70 px-3 py-1 text-muted-foreground">
      {onBack ? <Button type="button" size="sm" variant="ghost" className="me-auto gap-1 px-2 text-caption" onClick={onBack}>
        <ChevronLeft className="size-4 rtl:rotate-180" />{t("agentWork.back")}
      </Button> : (
        <div className="me-auto flex min-w-0 flex-1 items-center gap-2 px-2 text-caption">
          <Bot className="size-4 shrink-0" /><span className="max-w-[45%] truncate">{task.agent_name}</span>
          <ChevronRight className="size-3 shrink-0 rtl:rotate-180" /><span className="truncate">{task.title}</span>
        </div>
      )}
      <Button type="button" variant="ghost" size="sm" className="gap-1.5 px-2 text-caption" onClick={() => openSession(task.source_key)}>
        <ConversationIcon className="size-4" />{t("agentWork.source")}
      </Button>
      <Button type="button" variant="ghost" size="sm" className="gap-1.5 px-2 text-caption" onClick={() => openSession(task.session_key)}>
        <Bot className="size-4" />{t("agentWork.session")}
      </Button>
    </div>
  );
}

const readingColumn = "mx-auto max-w-2xl space-y-5 px-5 pb-12 pt-7 sm:px-10 sm:pt-12 [overflow-wrap:anywhere]";
const linkStyle = "flex w-full items-center gap-2.5 rounded-panel border border-border/70 px-4 py-3 text-start text-ui hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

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
    <article className={cn(readingColumn, "[&>div>h3]:text-title")}>
      <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
        <WorkIcon task={task} />
        <span className={cn(task.question && "text-orange-700 dark:text-orange-400")}>
          {task.question ? t("agentWork.question") : t(`namedAgents.status.${task.status}`)}
        </span>
        <span>{task.agent_name}</span><WorkTime date={task.updated_at} />
      </div>
      {task.question ? <AgentWorkQuestion task={task}>{context}</AgentWorkQuestion>
        : <><h2 className="text-title">{task.title}</h2>{context}</>}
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
      <article className={readingColumn}>
        <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
          <FileText className="size-4" />{t("agentWork.artifact")}<span>{task.agent_name}</span><WorkTime date={artifact.created_at} />
        </div>
        <h2 className="text-title">{artifact.title}</h2>
        {text === undefined ? <p role="status" className="text-sm text-muted-foreground">{t("chat.loading")}</p>
          : text === null ? <Button type="button" variant="outline" onClick={() => setAttempt(n => n + 1)}>{t("agentWork.retry")}</Button>
          : <MarkdownText>{text}</MarkdownText>}
        <button type="button" className={linkStyle} onClick={onTask}>
          <WorkIcon task={task} />
          <span className="min-w-0 flex-1 truncate">{task.question?.text ?? task.title}</span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" />
        </button>
      </article>
    </div>
  );
}
