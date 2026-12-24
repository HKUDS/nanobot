import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Scrollbar } from "@/components/ui/scrollbar";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/components/ui/toast";
import { useGatewayOfflineState } from "@/hooks/useGatewayOfflineState";
import {
  ArchiveIcon,
  Bot,
  ChevronRight,
  ConversationIcon,
  MessageCircleMore,
  ModelsIcon,
  MoreHorizontal,
  Plus,
  RefreshCw,
  StopIcon,
  WorkspaceIcon,
} from "@/icons";
import {
  agentStatuses,
  listAgents,
  openAgent,
  saveAgent,
  setDefaultAgent,
  stopAgentWork,
  type AgentDirectory,
  type AgentProfile,
  type AgentSession,
} from "@/lib/endpoints/agents";
import { formatCompactRelativeTime } from "@/lib/session-intelligence";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";
import { AgentForm, type AgentFormTarget } from "./AgentForm";
import { AgentWorkContext } from "./AgentWorkContext";

type SessionStatus = AgentSession["status"];

const STATUS_PRIORITY: Record<SessionStatus, number> = {
  waiting_user: 0,
  active: 1,
  blocked: 2,
  failed: 3,
  idle: 4,
  completed: 5,
  cancelled: 6,
};

const STATUS_DOT_CLASS: Record<SessionStatus, string> = {
  active: "bg-teal-600 dark:bg-teal-400",
  waiting_user: "bg-orange-500 dark:bg-orange-400",
  blocked: "bg-amber-500 dark:bg-amber-400",
  failed: "bg-red-600 dark:bg-red-400",
  idle: "bg-muted-foreground/45",
  completed: "bg-emerald-600/75 dark:bg-emerald-400/75",
  cancelled: "bg-muted-foreground/40",
};

const STATUS_TEXT_CLASS: Record<SessionStatus, string> = {
  active: "text-teal-700 dark:text-teal-400",
  waiting_user: "text-orange-700 dark:text-orange-400",
  blocked: "text-amber-700 dark:text-amber-400",
  failed: "text-red-600 dark:text-red-400",
  idle: "text-muted-foreground",
  completed: "text-muted-foreground",
  cancelled: "text-muted-foreground",
};

function sortAgents(agents: AgentProfile[], defaultId: string): {
  activeAgents: AgentProfile[];
  archivedAgents: AgentProfile[];
  orderedAgents: AgentProfile[];
} {
  const activeAgents = agents
    .filter(agent => !agent.archived)
    .sort((a, b) => Number(b.id === defaultId) - Number(a.id === defaultId));
  const archivedAgents = agents.filter(agent => agent.archived);
  return {
    activeAgents,
    archivedAgents,
    orderedAgents: [...activeAgents, ...archivedAgents],
  };
}

function highestLiveStatus(sessions: AgentSession[]): SessionStatus | null {
  let best: SessionStatus | null = null;
  for (const row of sessions) {
    if (row.status !== "active" && row.status !== "waiting_user" && row.status !== "blocked" && row.status !== "failed") {
      continue;
    }
    if (!best || STATUS_PRIORITY[row.status] < STATUS_PRIORITY[best]) {
      best = row.status;
    }
  }
  return best;
}

function sortSessions(rows: AgentSession[]): AgentSession[] {
  return [...rows].sort((a, b) => {
    const rank = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
    if (rank !== 0) return rank;
    const aTime = Date.parse(a.updated_at);
    const bTime = Date.parse(b.updated_at);
    if (Number.isFinite(aTime) && Number.isFinite(bTime)) return bTime - aTime;
    return 0;
  });
}

export default function AgentsView({ onSelectSession, presets }: {
  onSelectSession: (key: string) => void | Promise<void>;
  presets?: string[];
}) {
  const { t } = useTranslation();
  const { client } = useClient();
  const { status } = useGatewayOfflineState(client);
  const work = useContext(AgentWorkContext);
  const toast = useToast();
  const [directory, setDirectory] = useState<AgentDirectory>();
  const [form, setForm] = useState<AgentFormTarget>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(n => n + 1);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function report(error: unknown) {
    toast?.({ tone: "error", message: t("namedAgents.error"), detail: error instanceof Error ? error.message : undefined });
  }

  useEffect(() => {
    if (busy || status !== "open") return;
    let cancelled = false;
    let timer: number | undefined;
    setLoading(true);
    listAgents(client).then(data => {
      if (cancelled) return;
      setDirectory(data);
      if (data.sessions.some(row => row.status === "active")) timer = window.setTimeout(refresh, 5000);
    }).catch(error => { if (!cancelled) report(error); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [busy, client, revision, status]);

  async function run(action: () => Promise<unknown>, notice?: { message: string; detail?: string }) {
    if (busy) return;
    setBusy(true);
    try {
      await action();
      setForm(undefined);
      if (mounted.current && notice) {
        toast?.({ tone: "success", message: notice.message, detail: notice.detail });
      }
    } catch (error) {
      if (mounted.current) report(error);
    } finally {
      setBusy(false);
    }
  }
  const open = (id: string, options?: { title?: string; workspace?: string }) => run(async () => {
    const { session_key } = await openAgent(client, id, options ? "new" : "home", options);
    if (mounted.current) await onSelectSession(session_key);
  });
  const disabled = busy || status !== "open";

  const { activeAgents, archivedAgents, orderedAgents } = useMemo(
    () => directory ? sortAgents(directory.agents, directory.default_id)
      : { activeAgents: [], archivedAgents: [], orderedAgents: [] },
    [directory],
  );

  const sessionsByAgent = useMemo(() => {
    const map = new Map<string, AgentSession[]>();
    for (const row of directory?.sessions ?? []) {
      const list = map.get(row.agent_id);
      if (list) list.push(row);
      else map.set(row.agent_id, [row]);
    }
    return map;
  }, [directory]);

  const pendingTaskByAgent = useMemo(() => {
    const map = new Map<string, NonNullable<typeof work>["tasks"][number]>();
    for (const task of work?.tasks ?? []) {
      if (task.question && !map.has(task.agent_id)) map.set(task.agent_id, task);
    }
    return map;
  }, [work]);

  return (
    <div className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <Scrollbar />
      <div className="mx-auto w-full max-w-6xl space-y-6 px-3 pb-12 pt-1 sm:px-8">
        <div className="flex flex-wrap items-center gap-2">
          <div className="me-auto flex min-w-0 items-center gap-2.5">
            <h1 className="truncate text-xl font-semibold tracking-tight">{t("namedAgents.title")}</h1>
            {directory && (
              <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
                {activeAgents.length}
              </span>
            )}
          </div>
          <Button
            variant="ghost"
            size="icon"
            title={t("common.refresh")}
            aria-label={t("common.refresh")}
            disabled={loading || disabled}
            onClick={refresh}
          >
            <RefreshCw className={cn("size-4", loading && "animate-spin motion-reduce:animate-none")} />
          </Button>
          <Button size="sm" className="gap-1.5" disabled={!directory || disabled} onClick={() => setForm({ kind: "create" })}>
            <Plus className="size-4" />{t("namedAgents.create")}
          </Button>
        </div>

        {!directory ? (
          loading ? (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <LoadingRing className="size-4" />
              <p role="status">{t("chat.loading")}</p>
            </div>
          ) : (
            <Button variant="outline" onClick={refresh} disabled={disabled}>{t("common.retry")}</Button>
          )
        ) : (
          <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
            <div className="min-w-0 space-y-4">
              <div className="grid min-w-0 grid-cols-1 gap-3">
                {activeAgents.map(agent => {
                  const isDefault = agent.id === directory.default_id;
                  const pendingTask = pendingTaskByAgent.get(agent.id);
                  const liveStatus = pendingTask ? "waiting_user" : highestLiveStatus(sessionsByAgent.get(agent.id) ?? []);
                  const hasMeta = Boolean(agent.model_preset || agent.workspace || agent.allow_remote);
                  return (
                    <article
                      key={agent.id}
                      aria-label={agent.name}
                      className={cn(
                        "min-w-0 space-y-3 rounded-2xl border p-4 transition-colors",
                        isDefault
                          ? "border-border/80 bg-card/70 shadow-sm"
                          : "border-border/70 bg-background hover:border-border",
                      )}
                    >
                      <div className="flex items-start gap-3">
                        <span
                          aria-hidden
                          className={cn(
                            "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl border",
                            isDefault
                              ? "border-primary/20 bg-primary/10 text-primary"
                              : "border-border/65 bg-muted/50 text-muted-foreground",
                          )}
                        >
                          <Bot className="size-4" />
                        </span>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <h2 className="min-w-0 max-w-full truncate text-[15px] font-semibold leading-snug" title={agent.name}>
                              <button
                                type="button"
                                className="block max-w-full truncate rounded-sm text-start hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                disabled={disabled}
                                onClick={() => open(agent.id)}
                              >
                                {agent.name}
                              </button>
                            </h2>
                            {isDefault && (
                              <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                                {t("namedAgents.default")}
                              </span>
                            )}
                            {liveStatus === "waiting_user" && pendingTask && work ? (
                              <button
                                type="button"
                                title={pendingTask.question?.text}
                                onClick={() => work.openWork(pendingTask.task_id)}
                                className={cn(
                                  "inline-flex shrink-0 items-center gap-1 rounded-full bg-orange-500/12 px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-orange-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-orange-400/15 dark:hover:bg-orange-400/25",
                                  STATUS_TEXT_CLASS.waiting_user,
                                )}
                              >
                                <span aria-hidden className={cn("size-1.5 rounded-full", STATUS_DOT_CLASS.waiting_user)} />
                                <span>{t("namedAgents.status.waiting_user")}</span>
                                <ChevronRight aria-hidden className="size-3 rtl:rotate-180" />
                              </button>
                            ) : liveStatus ? (
                              <span className={cn("inline-flex shrink-0 items-center gap-1.5 rounded-full bg-muted/70 px-2 py-0.5 text-[11px] font-medium", STATUS_TEXT_CLASS[liveStatus])}>
                                <span aria-hidden className={cn("size-1.5 rounded-full", STATUS_DOT_CLASS[liveStatus])} />
                                {t(`namedAgents.status.${liveStatus}`)}
                              </span>
                            ) : null}
                          </div>
                          {agent.description && (
                            <p className="line-clamp-3 break-words text-sm leading-relaxed text-muted-foreground">
                              {agent.description}
                            </p>
                          )}
                        </div>
                        {(!isDefault || agent.id !== "default") && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon" className="-me-1 -mt-1 size-8 shrink-0" disabled={disabled} aria-label={t("common.more")}>
                                <MoreHorizontal className="size-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              {agent.id !== "default" && (
                                <DropdownMenuItem onSelect={() => setForm({ kind: "edit", agent })}>
                                  {t("namedAgents.edit")}
                                </DropdownMenuItem>
                              )}
                              {!isDefault && (
                                <DropdownMenuItem
                                  onSelect={() => void run(
                                    () => setDefaultAgent(client, agent.id),
                                    { message: t("namedAgents.default"), detail: agent.name },
                                  )}
                                >
                                  {t("namedAgents.makeDefault")}
                                </DropdownMenuItem>
                              )}
                              {agent.id !== "default" && (
                                <DropdownMenuItem
                                  onSelect={() => void run(
                                    () => saveAgent(client, { id: agent.id, archived: true }),
                                    { message: t("namedAgents.archived"), detail: agent.name },
                                  )}
                                >
                                  {t("namedAgents.archive")}
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </div>

                      {hasMeta && (
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          {agent.model_preset && (
                            <span
                              title={t("namedAgents.preset")}
                              className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted/65 px-2 py-0.5"
                            >
                              <ModelsIcon aria-hidden className="size-3 shrink-0" />
                              <span className="truncate">{agent.model_preset}</span>
                            </span>
                          )}
                          {agent.workspace && (
                            <span
                              title={agent.workspace}
                              className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted/65 px-2 py-0.5"
                            >
                              <WorkspaceIcon aria-hidden className="size-3 shrink-0" />
                              <span dir="ltr" className="max-w-[14rem] truncate">{agent.workspace}</span>
                            </span>
                          )}
                          {agent.allow_remote && (
                            <span
                              title={t("namedAgents.allowRemote")}
                              className="inline-flex items-center gap-1 rounded-md bg-muted/65 px-2 py-0.5"
                            >
                              <MessageCircleMore aria-hidden className="size-3 shrink-0" />
                              <span>{t("settings.nav.channels")}</span>
                            </span>
                          )}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        <Button variant="secondary" size="sm" className="gap-1.5" disabled={disabled} onClick={() => open(agent.id)}>
                          <ConversationIcon className="size-3.5" />
                          {t("namedAgents.home")}
                        </Button>
                        <Button variant="ghost" size="sm" className="gap-1" disabled={disabled} onClick={() => setForm({ kind: "newWork", agent })}>
                          <Plus className="size-3.5" />
                          {t("namedAgents.newWork")}
                        </Button>
                      </div>
                    </article>
                  );
                })}
              </div>

              {archivedAgents.length > 0 && (
                <div className="border-t border-border/55 pt-3">
                  <Disclosure
                    initialOpen={activeAgents.length === 0}
                    summaryClassName="flex items-center gap-2 rounded-lg px-1 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    contentClassName="pt-2.5"
                    summary={
                      <>
                        <ChevronRight
                          aria-hidden
                          className="size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none group-data-[state=open]/disclosure:rotate-90 rtl:rotate-180"
                        />
                        <ArchiveIcon aria-hidden className="size-3.5 shrink-0" />
                        <span>{t("namedAgents.archived")}</span>
                        <span className="tabular-nums text-muted-foreground/80">({archivedAgents.length})</span>
                      </>
                    }
                  >
                    <div className="grid min-w-0 grid-cols-1 gap-2.5">
                      {archivedAgents.map(agent => (
                        <article
                          key={agent.id}
                          aria-label={agent.name}
                          data-archived="true"
                          className="min-w-0 space-y-2 rounded-2xl border border-dashed border-border/65 bg-muted/20 p-3.5 text-muted-foreground opacity-80 transition-opacity hover:opacity-100 focus-within:opacity-100"
                        >
                          <div className="flex items-center gap-2.5">
                            <Bot aria-hidden className="size-4 shrink-0 text-muted-foreground/70" />
                            <h2 className="min-w-0 flex-1 truncate text-sm font-medium text-muted-foreground" title={agent.name}>
                              {agent.name}
                            </h2>
                            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                              {t("namedAgents.archived")}
                            </span>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={disabled}
                              onClick={() => run(
                                () => saveAgent(client, { id: agent.id, archived: false }),
                                { message: t("namedAgents.restore"), detail: agent.name },
                              )}
                            >
                              {t("namedAgents.restore")}
                            </Button>
                          </div>
                          {agent.description && (
                            <p className="line-clamp-2 break-words text-xs leading-relaxed text-muted-foreground/85">
                              {agent.description}
                            </p>
                          )}
                        </article>
                      ))}
                    </div>
                  </Disclosure>
                </div>
              )}
            </div>

            <ConversationsPanel
              agents={orderedAgents}
              sessions={directory.sessions}
              disabled={disabled}
              onSelect={onSelectSession}
              onStop={key => run(async () => {
                const { stopped } = await stopAgentWork(client, key);
                if (!stopped) toast?.({ tone: "info", message: t("namedAgents.notStopped") });
              })}
            />

            {form && (
              <AgentForm
                target={form}
                agents={directory.agents}
                presets={presets}
                busy={busy}
                offline={status !== "open"}
                onClose={() => setForm(undefined)}
                onStart={open}
                onSave={agent => run(() => saveAgent(client, agent))}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ConversationsPanel({
  agents,
  sessions,
  disabled,
  onSelect,
  onStop,
}: {
  agents: AgentProfile[];
  sessions: AgentSession[];
  disabled: boolean;
  onSelect: (key: string) => void;
  onStop: (key: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [owner, setOwner] = useState("all");
  const [status, setStatus] = useState("all");
  const [confirmStop, setConfirmStop] = useState<AgentSession | null>(null);
  const names = useMemo(() => new Map(agents.map(agent => [agent.id, agent.name])), [agents]);

  useEffect(() => {
    if (!confirmStop) return;
    const stillActive = sessions.some(
      row => row.session_key === confirmStop.session_key && row.status === "active",
    );
    if (!stillActive) setConfirmStop(null);
  }, [confirmStop, sessions]);

  const filtered = useMemo(
    () => sessions.filter(row => (owner === "all" || owner === row.agent_id)
      && (status === "all" || status === row.status)),
    [owner, sessions, status],
  );
  const homeChats = useMemo(() => sortSessions(filtered.filter(row => row.agent_home)), [filtered]);
  const workSessions = useMemo(() => sortSessions(filtered.filter(row => !row.agent_home)), [filtered]);
  const sections = [
    { key: "home", label: t("namedAgents.home"), rows: homeChats },
    { key: "work", label: t("agentWork.session"), rows: workSessions },
  ].filter(section => section.rows.length > 0);

  return (
    <section
      aria-label={t("agentWork.topics")}
      className="min-w-0 space-y-4 rounded-2xl border border-border/65 bg-muted/20 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="me-auto text-sm font-semibold">{t("agentWork.topics")}</h2>
        <Select value={owner} onValueChange={setOwner}>
          <SelectTrigger className="h-8 max-w-36 text-xs" aria-label={t("namedAgents.allAgents")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("namedAgents.allAgents")}</SelectItem>
            {agents.map(agent => <SelectItem key={agent.id} value={agent.id}>{agent.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="h-8 text-xs" aria-label={t("namedAgents.allStatuses")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("namedAgents.allStatuses")}</SelectItem>
            {agentStatuses.map(value => (
              <SelectItem key={value} value={value}>{t(`namedAgents.status.${value}`)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {!sections.length ? (
        <p className="py-8 text-center text-sm text-muted-foreground">{t("namedAgents.noWork")}</p>
      ) : (
        <div className="space-y-4">
          {sections.map(section => (
            <div key={section.key} className="space-y-1">
              <h3 className="flex items-center gap-1.5 pb-1 text-xs font-medium text-muted-foreground">
                <span>{section.label}</span>
                <span className="tabular-nums text-muted-foreground/75">({section.rows.length})</span>
              </h3>
              <div className="divide-y divide-border/55 border-t border-border/55">
                {section.rows.map(row => {
                  const updatedMs = Date.parse(row.updated_at);
                  const relativeUpdated = Number.isFinite(updatedMs)
                    ? formatCompactRelativeTime(updatedMs, i18n.resolvedLanguage)
                    : "";
                  return (
                    <div key={row.session_key} className="flex items-center gap-2 py-1">
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => onSelect(row.session_key)}
                        className="group -mx-1.5 flex min-w-0 flex-1 items-start gap-2.5 rounded-lg px-1.5 py-2 text-start text-sm transition-colors hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.05]"
                      >
                        <span
                          aria-hidden
                          className={cn("mt-1.5 size-2 shrink-0 rounded-full", STATUS_DOT_CLASS[row.status])}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium text-foreground group-hover:underline">
                            {row.title || t("chat.newChat")}
                          </span>
                          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                            <span className="truncate">{names.get(row.agent_id)}</span>
                            <span className={cn("shrink-0 font-medium", STATUS_TEXT_CLASS[row.status])}>
                              {t(`namedAgents.status.${row.status}`)}
                            </span>
                            {row.agent_ref && <span className="truncate font-mono text-[11px]">{row.agent_ref}</span>}
                          </span>
                        </span>
                      </button>
                      {relativeUpdated && (
                        <time dateTime={row.updated_at} className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          {relativeUpdated}
                        </time>
                      )}
                      {row.status === "active" && (
                        <Button
                          disabled={disabled}
                          size="sm"
                          variant="ghost"
                          aria-haspopup="dialog"
                          className="shrink-0 gap-1.5"
                          onClick={() => setConfirmStop(row)}
                        >
                          <StopIcon className="size-3.5" />
                          {t("namedAgents.stop")}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      <AlertDialog open={Boolean(confirmStop)} onOpenChange={open => { if (!open) setConfirmStop(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("agentWork.stopConfirm")}</AlertDialogTitle>
            <AlertDialogDescription className="[overflow-wrap:anywhere]">
              {confirmStop?.title || t("chat.newChat")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={disabled}
              onClick={() => {
                if (!confirmStop) return;
                const key = confirmStop.session_key;
                setConfirmStop(null);
                onStop(key);
              }}
            >
              {t("namedAgents.stop")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
