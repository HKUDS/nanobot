import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/components/ui/toast";
import { useGatewayOfflineState } from "@/hooks/useGatewayOfflineState";
import { Bot, MoreHorizontal, Plus, RefreshCw, StopIcon } from "@/icons";
import {
  agentStatuses, listAgents, openAgent, saveAgent, setDefaultAgent, stopAgentWork, type AgentDirectory,
} from "@/lib/endpoints/agents";
import { formatCompactRelativeTime } from "@/lib/session-intelligence";
import { useClient } from "@/providers/ClientProvider";
import { AgentForm, type AgentFormTarget } from "./AgentForm";

export default function AgentsView({ onSelectSession, presets }: {
  onSelectSession: (key: string) => void | Promise<void>;
  presets?: string[];
}) {
  const { t } = useTranslation();
  const { client } = useClient();
  const { status } = useGatewayOfflineState(client);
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

  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    try {
      await action();
      setForm(undefined);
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

  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-12 pt-6 sm:px-8">
      <div className="mx-auto max-w-5xl space-y-6">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="me-auto text-xl font-semibold tracking-tight">{t("namedAgents.title")}</h1>
          <Button variant="ghost" size="icon" aria-label={t("common.refresh")} disabled={loading || disabled} onClick={refresh}>
            <RefreshCw className="size-4" />
          </Button>
          <Button size="sm" className="gap-2" disabled={!directory || disabled} onClick={() => setForm({ kind: "create" })}>
            <Plus className="size-4" />{t("namedAgents.create")}
          </Button>
        </div>
        {!directory ? (
          loading ? <p role="status" className="text-sm text-muted-foreground">{t("chat.loading")}</p>
            : <Button variant="outline" onClick={refresh} disabled={disabled}>{t("common.retry")}</Button>
        ) : (
          <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <div className="grid min-w-0 grid-cols-1 gap-3">
              {directory.agents.map(agent => {
                const isDefault = agent.id === directory.default_id;
                return (
                  <article key={agent.id} aria-label={agent.name} className="min-w-0 space-y-2 rounded-2xl border border-border/70 p-4">
                    <div className="flex items-center gap-2">
                      <Bot className="size-4 shrink-0 text-muted-foreground" />
                      <h2 className="min-w-0 flex-1 truncate font-medium" title={agent.name}>
                        {agent.archived ? agent.name : <button className="block max-w-full truncate hover:underline"
                          disabled={disabled} onClick={() => open(agent.id)}>{agent.name}</button>}
                      </h2>
                      {(agent.archived || isDefault) && <span className="rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground">
                        {t(agent.archived ? "namedAgents.archived" : "namedAgents.default")}
                      </span>}
                      {!agent.archived && (!isDefault || agent.id !== "default") && (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon" disabled={disabled} aria-label={t("common.more")}><MoreHorizontal className="size-4" /></Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {agent.id !== "default" && <DropdownMenuItem onSelect={() => setForm({ kind: "edit", agent })}>{t("namedAgents.edit")}</DropdownMenuItem>}
                            {!isDefault && <DropdownMenuItem onSelect={() => void run(() => setDefaultAgent(client, agent.id))}>{t("namedAgents.makeDefault")}</DropdownMenuItem>}
                            {agent.id !== "default" && <DropdownMenuItem onSelect={() => void run(() => saveAgent(client, { id: agent.id, archived: true }))}>{t("namedAgents.archive")}</DropdownMenuItem>}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </div>
                    {agent.description && <p className="line-clamp-3 break-words text-sm text-muted-foreground">{agent.description}</p>}
                    <div className="flex flex-wrap gap-2 pt-1">
                      {agent.archived ? (
                        <Button variant="outline" size="sm" disabled={disabled} onClick={() => run(() => saveAgent(client, { id: agent.id, archived: false }))}>{t("namedAgents.restore")}</Button>
                      ) : <>
                        <Button variant="secondary" size="sm" disabled={disabled} onClick={() => open(agent.id)}>{t("namedAgents.home")}</Button>
                        <Button variant="ghost" size="sm" disabled={disabled} className="gap-1" onClick={() => setForm({ kind: "newWork", agent })}>
                          <Plus className="size-3.5" />{t("namedAgents.newWork")}
                        </Button>
                      </>}
                    </div>
                  </article>
                );
              })}
            </div>
            <WorkList directory={directory} disabled={disabled} onSelect={onSelectSession}
              onStop={key => run(async () => {
                const { stopped } = await stopAgentWork(client, key);
                if (!stopped) toast?.({ tone: "info", message: t("namedAgents.notStopped") });
              })} />
            {form && <AgentForm target={form} agents={directory.agents} presets={presets} busy={busy} offline={status !== "open"}
              onClose={() => setForm(undefined)} onStart={open} onSave={agent => run(() => saveAgent(client, agent))} />}
          </div>
        )}
      </div>
    </div>
  );
}

function WorkList({ directory, disabled, onSelect, onStop }: {
  directory: AgentDirectory;
  disabled: boolean;
  onSelect: (key: string) => void;
  onStop: (key: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [owner, setOwner] = useState("all");
  const [status, setStatus] = useState("all");
  const names = new Map(directory.agents.map(agent => [agent.id, agent.name]));
  const work = directory.sessions.filter(row => (owner === "all" || owner === row.agent_id)
    && (status === "all" || status === row.status));
  return (
    <section className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="me-auto font-semibold">{t("namedAgents.work")}</h2>
        <Select value={owner} onValueChange={setOwner}>
          <SelectTrigger className="max-w-44" aria-label={t("namedAgents.allAgents")}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("namedAgents.allAgents")}</SelectItem>
            {directory.agents.map(agent => <SelectItem key={agent.id} value={agent.id}>{agent.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger aria-label={t("namedAgents.allStatuses")}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("namedAgents.allStatuses")}</SelectItem>
            {agentStatuses.map(value => <SelectItem key={value} value={value}>{t(`namedAgents.status.${value}`)}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      {!work.length && <p className="py-8 text-center text-sm text-muted-foreground">{t("namedAgents.noWork")}</p>}
      {agentStatuses.map(value => {
        const rows = work.filter(row => row.status === value);
        return rows.length > 0 && (
          <div key={value}>
            <h3 className="py-2 text-xs font-medium text-muted-foreground">{t(`namedAgents.status.${value}`)} ({rows.length})</h3>
            {rows.map(row => (
              <div key={row.session_key} className="flex items-center gap-2 border-t border-border/60">
                <button type="button" disabled={disabled} onClick={() => onSelect(row.session_key)}
                  className="min-w-0 flex-1 py-3 text-start text-sm hover:underline">
                  <span className="block truncate">{row.title || t("chat.newChat")}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {names.get(row.agent_id)}
                    {row.agent_home && <span className="ms-2">{t("namedAgents.home")}</span>}
                    {row.agent_ref && <span className="ms-2">{row.agent_ref}</span>}
                  </span>
                </button>
                <time dateTime={row.updated_at} className="shrink-0 text-xs text-muted-foreground">
                  {formatCompactRelativeTime(Date.parse(row.updated_at), i18n.resolvedLanguage)}
                </time>
                {value === "active" && <Button disabled={disabled} size="sm" variant="ghost" className="gap-1.5" onClick={() => onStop(row.session_key)}>
                  <StopIcon className="size-3.5" />{t("namedAgents.stop")}
                </Button>}
              </div>
            ))}
          </div>
        );
      })}
    </section>
  );
}
