import { type KeyboardEvent, type RefObject, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { AppsIcon, AppearanceIcon, ArchiveIcon, ArrowLeft, AutomationsIcon, Brain, ChevronDown, ChevronUp, Columns2, ComposeIcon, ConversationIcon, Copy, EditIcon, House, type IconComponent, MessageCircleMore, ModelsIcon, Pencil, Pin, PinOff, PromptNavigationIcon, SearchIcon, SettingsIcon, ShieldCheck, SkillsIcon, StopIcon, Ungroup, WorkspaceIcon } from "@/icons";
import { channelPlatformLabel } from "@/channel-plugins/metadata";
import { AutomationProtectedBadge, MutedHandleBadge, SessionStatusDot } from "@/components/session/SessionVisuals";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogCloseButton } from "@/components/ui/dialog";
import { Scrollbar } from "@/components/ui/scrollbar";
import { DialogSearchRow, SearchMark, SearchSummary } from "@/components/ui/search";
import { PersistentToast, ToastViewport } from "@/components/ui/toast";
import { useHistorySearch, useHistorySearchInput } from "@/hooks/useHistorySearch";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { displayTitle, visibleSessionPreview } from "@/lib/format";
import { HISTORY_SEARCH_LIMIT, type MessageLocation, type SearchMessageTarget } from "@/lib/history-search";
import { isApplePlatform } from "@/lib/keyboard-platform";
import { findLoadedMessage } from "@/lib/loaded-message-search";
import { formatCompactRelativeTime, resolveProjectIdentity, type SessionAttentionState } from "@/lib/session-intelligence";
import { type Command, type Commands, type SearchMode, shortcutKeys, shortcutSearchText, type Shortcut } from "@/lib/shortcuts";
import { deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import type { ChatSummary } from "@/lib/types";
import { cn } from "@/lib/utils";
const catalog = {
  focus: ["shortcuts.focus", ConversationIcon], find: ["thread.promptNavigator.open", PromptNavigationIcon],
  rename: ["chat.rename", Pencil], pin: ["chat.pin", Pin], unpin: ["chat.unpin", PinOff],
  archive: ["workspace.navigation.archiveSession", ArchiveIcon], stop: ["thread.composer.stop", StopIcon],
  copy: ["shortcuts.copy", Copy], edit: ["shortcuts.edit", EditIcon],
  model: ["thread.composer.switchModel", ModelsIcon],
  thinking: ["thread.composer.modelOptions.thinking.title", Brain],
  project: ["workspace.navigation.switchProject", WorkspaceIcon],
  access: ["thread.composer.workspace.accessAria", ShieldCheck], previous: ["shortcuts.previous", ChevronUp],
  next: ["shortcuts.next", ChevronDown], previousPane: ["shortcuts.previousPane", Columns2],
  nextPane: ["shortcuts.nextPane", Columns2], detach: ["workbench.detachPaneHint", Ungroup],
  newChat: ["sidebar.newChat", ComposeIcon], search: ["sidebar.searchAria", SearchIcon],
  overview: ["workspace.navigation.home", House], settings: ["sidebar.settings", SettingsIcon],
  apps: ["sidebar.apps", AppsIcon], skills: ["settings.nav.skills", SkillsIcon],
  channels: ["settings.nav.channels", MessageCircleMore], automations: ["sidebar.automations", AutomationsIcon],
  theme: ["shortcuts.theme", AppearanceIcon],
} satisfies Record<Exclude<Command, "shortcuts">, [string, IconComponent]>;
type Action = keyof typeof catalog;
const groups = [
  ["shortcuts.topic", ["focus", "find", "rename", "pin", "unpin", "archive", "stop", "copy", "edit", "model", "thinking", "project", "access"]],
  ["shortcuts.switch", ["previous", "next", "previousPane", "nextPane", "detach"]],
  ["shortcuts.navigation", ["newChat", "search", "overview", "settings", "apps", "skills", "channels", "automations", "theme"]],
] as const;
const GUIDE_TOPIC: Exclude<Shortcut, "shortcuts">[] = ["focus", "find", "rename", "archive", "stop"];
const GUIDE_SWITCH: Exclude<Shortcut, "shortcuts">[] = ["previous", "next", "previousPane", "nextPane"];
const GUIDE_NAV: Exclude<Shortcut, "shortcuts">[] = ["newChat", "search", "overview", "apps", "automations", "settings"];
const linkClass = "inline-flex min-h-8 items-center gap-2 rounded-lg px-2 text-caption font-medium text-muted-foreground hover:bg-foreground/[0.055] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const isIme = (e: KeyboardEvent) => e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229;
function Keycaps({ keys }: { keys: string[] }) {
  if (!keys.length) return null;
  return <span dir="ltr" className="inline-flex shrink-0 items-center gap-1">
    {keys.map(k => <kbd key={k} className="inline-flex h-[21px] min-w-[21px] items-center justify-center rounded-[5px] border border-border/65 bg-foreground/[0.025] px-1 font-sans text-ui-micro font-medium leading-none text-muted-foreground shadow-[0_1px_0_var(--border)]">{k}</kbd>)}
  </span>;
}
function CommandsButton({ onClick, buttonRef }: { onClick: () => void; buttonRef?: RefObject<HTMLButtonElement> }) {
  const { t } = useTranslation();
  return <button type="button" ref={buttonRef} onClick={onClick} aria-label={t("shortcuts.commands")} className={cn(linkClass, "-me-2 shrink-0")}>
    <Keycaps keys={[">"]} />{t("shortcuts.commands")}
  </button>;
}
function ShortcutGuide({ buttonRef, onCommands }: { buttonRef: RefObject<HTMLButtonElement>; onCommands: () => void }) {
  const { t } = useTranslation();
  const apple = isApplePlatform();
  const touch = useMediaQuery("(pointer: coarse)");
  const row = (label: string, keys: string[], alternate?: string) => <div key={label} className="flex min-h-8 items-center justify-between gap-3 py-1 text-ui">
      <dt>{label}</dt>
      <dd dir="ltr" className="inline-flex items-center gap-1.5">
        <Keycaps keys={keys} />
        {alternate && <><span className="text-muted-foreground/60">/</span><Keycaps keys={[alternate]} /></>}
      </dd>
    </div>;
  const shortcut = (id: Exclude<Shortcut, "shortcuts">) => row(t(catalog[id][0]), shortcutKeys(id, apple));
  return <>
    <div className="flex min-h-14 shrink-0 items-center gap-3 border-b border-border/50 ps-5 pe-3">
      <DialogTitle className="me-auto text-control-label">{t("shortcuts.title")}</DialogTitle>
      <CommandsButton buttonRef={buttonRef} onClick={onCommands} />
      <DialogCloseButton />
    </div>
    <div className="relative min-h-0 overflow-y-auto overscroll-contain px-5 pb-5 pt-4">
      <Scrollbar compact />
      <div className="grid gap-x-10 gap-y-5 sm:grid-cols-2 [&_h3]:mb-1.5 [&_h3]:text-caption [&_h3]:font-medium [&_h3]:text-muted-foreground">
        <section><h3>{t("shortcuts.topic")}</h3><dl>{GUIDE_TOPIC.map(shortcut)}</dl></section>
        <section><h3>{t("shortcuts.switch")}</h3><dl>{GUIDE_SWITCH.map(shortcut)}{row(t("shortcuts.browse"), ["J"], "K")}</dl></section>
        <section><h3>{t("shortcuts.navigation")}</h3><dl>{GUIDE_NAV.map(shortcut)}</dl></section>
        <section>
          <h3>{t("shortcuts.keyboard")}</h3>
          <dl>
            {row(t("thread.composer.send"), touch ? [apple ? "⌘" : "Ctrl", "Enter"] : ["Enter"])}
            {row(t("shortcuts.newline"), touch ? ["Enter"] : [apple ? "⇧" : "Shift", "Enter"])}
            {row(t("shortcuts.voice"), apple ? ["⌃", "⇧", "D"] : ["Ctrl", "Shift", "D"])}
            {row(t("shortcuts.notices"), ["F8"])}
            {row(t("shortcuts.title"), shortcutKeys("shortcuts", apple), "?")}
            {row(t("common.close"), ["Esc"])}
          </dl>
        </section>
      </div>
    </div>
  </>;
}
function CommandPalette({ inputRef, commands, topicTitle, onExecute, onModeChange }: {
  inputRef: RefObject<HTMLInputElement>; commands: Commands; topicTitle?: string; onExecute: (id: Command) => void;
  onModeChange: (mode: SearchMode) => void;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const [query, setQuery] = useState("");
  const selected = useRef<HTMLButtonElement>(null);
  const keyboard = useRef(false);
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const sections = groups.map(([title, ids]) => ({ title, items: ids.filter(id => {
    if (!commands[id]) return false;
    const text = `${t(catalog[id][0])} ${shortcutSearchText(id)}`.toLowerCase();
    return terms.every(term => text.includes(term));
  }) }));
  const matches = sections.flatMap(s => s.items);
  // Only a new query may pick a default. Live updates must never retarget Enter.
  const [selection, setSelection] = useState<{ query: string; id?: Action }>({ query, id: matches[0] });
  const current = selection.id;
  const index = current ? matches.indexOf(current) : -1;
  if (selection.query !== query) setSelection({ query, id: matches[0] });
  else if (current && index < 0) setSelection({ query });
  useLayoutEffect(() => { if (keyboard.current) selected.current?.scrollIntoView?.({ block: "nearest" }); }, [current, index, query]);
  const change = (value: string) => { keyboard.current = true; setQuery(value); };
  const label = t("shortcuts.commands");
  return <>
    <DialogTitle className="sr-only">{label}</DialogTitle>
    <DialogDescription className="sr-only">{t("shortcuts.search")}</DialogDescription>
    <DialogSearchRow label={label} inputRef={inputRef} value={query} maxLength={128} placeholder={t("shortcuts.search")}
      leading={<button type="button" aria-label={t("sidebar.searchAria")} onClick={() => onModeChange("sessions")}
        className={cn(linkClass, "touch-target -mx-2")}><ArrowLeft className="size-4 rtl:rotate-180" /></button>}
      role="combobox" aria-expanded aria-controls={listId} aria-autocomplete="list"
      aria-activedescendant={index >= 0 ? `${listId}-${current}` : undefined}
      hasResults={matches.length > 0} onClear={() => { change(""); inputRef.current?.focus(); }}
      onChange={e => change(e.target.value)} onKeyDown={e => {
        if (isIme(e) || e.altKey || e.ctrlKey || e.metaKey) return;
        if (e.key === "Backspace" && !query && !e.repeat) { e.preventDefault(); onModeChange("sessions"); }
        else if (e.key === "Enter") { e.preventDefault(); if (current && !e.repeat) onExecute(current); }
        else if (matches.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
          e.preventDefault();
          const next = e.key === "ArrowDown" ? (index + 1) % matches.length : (index > 0 ? index : matches.length) - 1;
          keyboard.current = true;
          setSelection({ query, id: matches[next] });
        }
      }} />
    <SearchSummary query={query} count={matches.length} />
    <div role="listbox" id={listId} aria-label={label} className="relative min-h-0 overflow-y-auto overscroll-contain scroll-py-2 px-2 pb-2">
      <Scrollbar compact />
      {sections.map(({ title, items }) => items.length > 0 && <div key={title} role="group" aria-label={t(title)}>
        <div aria-hidden className="flex items-baseline justify-between gap-3 px-2.5 pb-1 pt-3 text-caption font-medium text-muted-foreground">
          <span className="shrink-0">{t(title === "shortcuts.topic" && !topicTitle ? "sidebar.newChat" : title)}</span>
          {title === "shortcuts.topic" && topicTitle && <bdi className="truncate font-normal text-muted-foreground/80">{topicTitle}</bdi>}
        </div>
        {items.map(id => {
          const [key, Icon] = catalog[id];
          const active = current === id;
          return <button type="button" role="option" key={id} id={`${listId}-${id}`} tabIndex={-1}
            ref={active ? selected : undefined} aria-selected={active}
            onPointerMove={e => { if (e.pointerType === "mouse") { keyboard.current = false; if (!active) setSelection({ query, id }); } }}
            onClick={() => onExecute(id)}
            className="flex min-h-9 w-full items-center gap-3 rounded-[10px] px-2.5 py-1.5 text-start text-ui aria-selected:bg-foreground/[0.065] dark:aria-selected:bg-white/[0.08] [@media(pointer:coarse)]:min-h-11">
            <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1"><SearchMark text={t(key)} query={terms} /></span>
            <Keycaps keys={shortcutKeys(id)} />
          </button>;
        })}
      </div>)}
      {!matches.length && <p className="py-8 text-center text-ui text-muted-foreground">{t("shortcuts.empty")}</p>}
    </div>
    <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/50 px-4 py-1.5 text-caption text-muted-foreground">
      <button type="button" className={cn(linkClass, "-ms-2")} onClick={() => onModeChange("shortcuts")}>
        <Keycaps keys={["?"]} />{t("shortcuts.title")}
      </button>
      <span className="hidden items-center gap-2 sm:inline-flex">
        {!!matches.length && <><Keycaps keys={["↑", "↓"]} />{t("missionControl.select")}</>}
        <span className={cn("inline-flex items-center gap-2", !current && "invisible")}><Keycaps keys={["↵"]} />{t("shortcuts.run")}</span>
      </span>
    </div>
  </>;
}
type Status = "all" | "live" | "running" | "active" | "archived";
const statuses = new Map<string, Status>(([
  ["archived", ["done", "已归档", "归档", "已封存", "封存", "archivado", "archivé", "archive", "ארכיון", "arsip",
    "アーカイブ", "보관됨", "arquivado", "архив", "lưu-trữ", "arkiverad", "arkiv", "arhivēts", "zarchiwizowany"]],
  ["active", ["open", "当前", "當前"]],
  ["running", ["运行中", "執行中", "実行中", "실행중"]],
  ["live", ["活跃", "活躍", "实时", "即時", "进行中", "進行中",
    "activo", "actif", "פעיל", "aktif", "진행중", "активный", "đang-mở", "aktiv", "aktīvs", "aktywny"]],
  ["all", ["全部", "todos", "tous", "הכל", "semua", "すべて", "전체", "все", "tất-cả", "alla", "visi", "wszystkie"]],
] as [Status, string[]][]).flatMap(([status, aliases]) => [status, ...aliases].map(a => [`is:${a}`, status] as const)));
// Only project values consume spaces. The closing quote may still be missing while typing.
const queryTokens = new RegExp(String.raw`(?:${[
  "in", "project", "项目", "專案", "proyecto", "projet",
  "פרויקט", "proyek", "プロジェクト", "프로젝트", "projeto", "проект", "dự-án", "projekt", "projekts",
].join("|")})[:：](?:"([^"]*)"?|'([^']*)'?|“([^”]*)”?|(\S+))|\S+`, "g");
function parseSessionSearchQuery(raw: string) {
  let status: Status | undefined;
  const projects: string[] = [];
  const terms: string[] = [];
  for (const [token, d, s, c, p] of raw.matchAll(queryTokens)) {
    const project = (d ?? s ?? c ?? p)?.trim();
    const match = statuses.get(token.replace("：", ":"));
    if (project) projects.push(project);
    else if (match) status = match;
    else terms.push(token);
  }
  const matches = (text: string) => terms.every(term => text.includes(term));
  const textQuery = terms.join(" ");
  const rank = (title: string, metadata: string) => !textQuery || title === textQuery ? 0 : matches(title) ? 1 : matches(metadata) ? 2 : 3;
  return { status, projects, terms, textQuery, rank, matches };
}
interface SessionSearchDialogProps {
  open: boolean; mode?: SearchMode; onModeChange?: (mode: SearchMode) => void; commands?: Commands;
  topicTitle?: string; sessions: readonly ChatSummary[]; temporarySessions?: readonly ChatSummary[];
  activeKey: string | null; loading: boolean; titleOverrides?: Record<string, string>;
  projectNameOverrides?: Record<string, string>; archivedKeys?: readonly string[];
  runningChatIds?: readonly string[]; updatedChatIds?: readonly string[]; recoveryChatIds?: readonly string[];
  automationCountsByKey?: ReadonlyMap<string, number> | null; defaultWorkspacePath?: string | null;
  messageCache?: ThreadMessageCache; onOpenChange: (open: boolean) => void;
  onPresenceChange?: (present: boolean) => void; getToken?: () => string;
  onSelect: (key: string, target?: SearchMessageTarget) => void;
}
type SessionSearchResult = ReturnType<typeof useSessionIndex>[number] & { target?: MessageLocation };
function useSessionIndex({
  sessions, temporarySessions, activeKey, titleOverrides, projectNameOverrides, defaultWorkspacePath,
  automationCountsByKey, archivedKeys, runningChatIds, updatedChatIds, recoveryChatIds,
}: SessionSearchDialogProps) {
  const { t } = useTranslation();
  return useMemo(() => {
    const [archived, recovery, running, updated] = [archivedKeys, recoveryChatIds, runningChatIds, updatedChatIds].map(v => new Set(v));
    const [general, fallback, tempFallback] = [t("chat.groups.all"), t("chat.newChat"), t("temporaryChat.title")];
    const [titles, projects] = [titleOverrides ?? {}, projectNameOverrides ?? {}];
    const tempIds = new Set(temporarySessions?.map(s => s.chatId));
    const entries = temporarySessions?.length ? [...temporarySessions, ...sessions.filter(s => !tempIds.has(s.chatId))] : sessions;
    return entries.map(session => {
      const { key, chatId, handle } = session;
      const temporary = tempIds.has(chatId);
      const title = temporary ? deriveTemporaryChatTitle(session.preview, tempFallback) : displayTitle(session, titles, fallback);
      const { name, path } = resolveProjectIdentity(session, projects, defaultWorkspacePath, general, p => channelPlatformLabel(t, p));
      const attention: SessionAttentionState = recovery.has(chatId) ? "recovery"
        : running.has(chatId) ? "running" : updated.has(chatId) && key !== activeKey ? "updated" : "idle";
      const preview = visibleSessionPreview(session.preview);
      const text = [title, name, path, handle && `@${handle.name}`, temporary ? tempFallback : undefined].filter(Boolean).join(" ").toLowerCase();
      return {
        session, title, preview, attention, temporary, archived: archived.has(key),
        automationCount: automationCountsByKey?.get(key) ?? 0,
        updatedMs: Date.parse(session.updatedAt ?? session.createdAt ?? "") || 0,
        projectName: name, projectText: `${name} ${path ?? ""}`.toLowerCase(), text,
        summaryText: `${text} ${preview.toLowerCase()}`,
      };
    });
  }, [activeKey, archivedKeys, automationCountsByKey, defaultWorkspacePath, projectNameOverrides,
    recoveryChatIds, runningChatIds, sessions, t, temporarySessions, titleOverrides, updatedChatIds]);
}
const noSubscription = () => () => {};
const noRevision = () => 0;
const isCoarsePointer = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
const DEFER_FOCUS_CMDS = new Set<Command>(["find", "model", "thinking", "access", "project"]);
const KEEP_FOCUS_CMDS = new Set<Command>(["theme", "pin", "unpin", "copy"]);
export function SessionSearchDialog(props: SessionSearchDialogProps) {
  const { open, mode = "sessions", onModeChange, onOpenChange, onPresenceChange, commands, topicTitle } = props;
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const afterClose = useRef<(() => void) | null>(null);
  const contentRef = useCallback((node: HTMLDivElement | null) => onPresenceChange?.(!!node), [onPresenceChange]);
  const guideRef = useRef<HTMLButtonElement>(null);
  const previousMode = useRef(mode);
  useLayoutEffect(() => {
    if (open && mode !== previousMode.current) (inputRef.current ?? guideRef.current)?.focus({ preventScroll: true });
    previousMode.current = mode;
  }, [open, mode]);
  function execute(id: Command) {
    if (id === "search") return onModeChange?.("sessions");
    const run = commands?.[id];
    if (!run) return;
    // A picker should inherit the original opener, not a closing dialog's input.
    if (DEFER_FOCUS_CMDS.has(id)) { afterClose.current = run; return onOpenChange(false); }
    if (!KEEP_FOCUS_CMDS.has(id)) returnFocus.current = null;
    // Release the modal focus trap before a command focuses its destination.
    flushSync(() => onOpenChange(false));
    run();
  }
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent ref={contentRef} placement="top" showCloseButton={false}
      {...(mode === "shortcuts" ? { "aria-describedby": undefined } : {})} {...(!open ? { inert: "" } : {})}
      onKeyDown={e => {
        if (e.defaultPrevented || isIme(e)) return;
        if (e.key === "Escape") { e.preventDefault(); onOpenChange(false); }
        else if (mode === "shortcuts" && e.key === ">") { e.preventDefault(); onModeChange?.("commands"); }
      }}
      onEscapeKeyDown={e => { if (e.isComposing || e.keyCode === 229) e.preventDefault(); }}
      overlayClassName="bg-black/20 backdrop-blur-[2px] dark:bg-black/45"
      onOpenAutoFocus={e => {
        e.preventDefault();
        returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        (inputRef.current ?? guideRef.current)?.focus({ preventScroll: true });
      }}
      onCloseAutoFocus={e => {
        e.preventDefault();
        if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true });
        const next = afterClose.current;
        afterClose.current = null;
        next?.();
      }}
      className={cn(
        "session-search-dialog flex max-h-[min(36rem,calc(100dvh-min(11vh,5.5rem)-2rem))] w-[calc(100vw-2rem)] max-w-[40rem] flex-col gap-0 overflow-hidden border border-border/55 p-0 shadow-[0_24px_70px_-12px_rgba(15,23,42,0.22)] dark:border-white/[0.09] dark:shadow-[0_24px_70px_-12px_rgba(0,0,0,0.6)]",
        mode === "shortcuts" && "max-w-[46rem]",
      )}>
      {mode === "shortcuts" && onModeChange
        ? <ShortcutGuide buttonRef={guideRef} onCommands={() => onModeChange("commands")} />
        : mode === "commands" && onModeChange && commands
          ? <CommandPalette inputRef={inputRef} commands={commands} topicTitle={topicTitle} onExecute={execute} onModeChange={onModeChange} />
          : <SessionResults {...props} inputRef={inputRef} onSelect={(key, target) => {
              returnFocus.current = null;
              if (target) props.onSelect(key, target); else props.onSelect(key);
            }} />}
    </DialogContent>
  </Dialog>;
}
function SessionResults(props: SessionSearchDialogProps & { inputRef: RefObject<HTMLInputElement> }) {
  const { open, activeKey, loading, messageCache, getToken, onOpenChange, onModeChange, onSelect, inputRef } = props;
  const { t, i18n } = useTranslation();
  const listboxId = useId();
  const enrichedSessions = useSessionIndex(props);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const visibleRows = useRef(new Map<number, HTMLButtonElement>());
  const [query, setQuery] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const messageRevision = useSyncExternalStore(
    open && messageCache ? messageCache.subscribe : noSubscription, messageCache?.getRevision ?? noRevision);
  const search = useHistorySearchInput(query);
  const { normalizedQuery, query: searchQuery } = search;
  const parsed = useMemo(() => parseSessionSearchQuery(searchQuery), [searchQuery]);
  const effectiveStatus = parsed.status ?? (includeArchived ? "all" : "active");
  const searchRevision = useDeferredValue(messageRevision);
  const searchPending = search.pending || searchRevision !== messageRevision;
  const candidates = useMemo(() => enrichedSessions
    .filter(e => !(
      (effectiveStatus === "live" && e.attention === "idle")
      || (effectiveStatus === "running" && e.attention !== "running")
      || (effectiveStatus === "active" && e.archived)
      || (effectiveStatus === "archived" && !e.archived)
      || !parsed.projects.every(needle => e.projectText.includes(needle))
    ))
    .map(entry => ({ entry, rank: parsed.rank(entry.title.toLowerCase(), entry.text) }))
    .sort((a, b) => a.rank - b.rank || b.entry.updatedMs - a.entry.updatedMs),
  [effectiveStatus, enrichedSessions, parsed]);
  const chatIds = useMemo(() => candidates.filter(c => c.rank === 3 && !c.entry.temporary).map(c => c.entry.session.chatId), [candidates]);
  const history = useHistorySearch(open && !search.pending ? getToken : undefined, parsed.textQuery, chatIds);
  const sessionResults = useMemo<SessionSearchResult[]>(() => {
    const matches = new Map(history.matches?.map(hit => [hit.chatId, hit]));
    const results: SessionSearchResult[] = [];
    for (const { entry, rank } of candidates) {
      if (rank < 3) { results.push(entry); continue; }
      const { key, chatId, kind } = entry.session;
      const hit = matches.get(chatId)
        ?? (kind !== "channel" && messageCache ? findLoadedMessage(messageCache.readLoadedMessages(entry.temporary ? chatId : key), parsed.textQuery) : undefined);
      if (hit) results.push({ ...entry, preview: hit.preview, target: hit });
      else if ((entry.temporary || !history.pending) && parsed.matches(entry.summaryText)) results.push(entry);
    }
    return results;
  }, [candidates, history.pending, history.matches, messageCache, parsed, searchRevision]);
  const highlightedIndex = highlightedKey === null ? 0 : sessionResults.findIndex(r => r.session.key === highlightedKey);
  const itemCount = sessionResults.length;
  const rowHeight = 62;
  const windowStart = Math.max(0, Math.min(itemCount - 1, Math.floor(scrollTop / rowHeight) - 4));
  const windowEnd = Math.min(itemCount, windowStart + 24);
  const optionId = (index: number) => `${listboxId}-option-${index}`;
  const activeOptionId = highlightedIndex >= windowStart && highlightedIndex < windowEnd ? optionId(highlightedIndex) : undefined;
  useEffect(() => { if (open) { setQuery(""); setIncludeArchived(false); setHighlightedKey(null); } }, [open]);
  useEffect(() => {
    setHighlightedKey(null);
    setScrollTop(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [normalizedQuery]);
  useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    const scroller = scrollRef.current;
    if (scroller) {
      const top = highlightedIndex * rowHeight;
      if (top < scroller.scrollTop || top + rowHeight > scroller.scrollTop + scroller.clientHeight) {
        scroller.scrollTop = top;
        setScrollTop(top);
      }
    }
    visibleRows.current.get(highlightedIndex)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [highlightedIndex, open]);
  const handleSelect = ({ session, target }: SessionSearchResult) => {
    if (searchPending) return;
    onOpenChange(false);
    if (!target) return onSelect(session.key);
    onSelect(session.key, { messageId: target.messageId, cursor: target.cursor, generation: target.generation, query: parsed.textQuery });
  };
  const handleDialogKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (isIme(e)) return;
    if (e.key === ">" && !query && onModeChange && e.target === inputRef.current) { e.preventDefault(); return onModeChange("commands"); }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const index = [...visibleRows.current].find(([, button]) => button === e.target)?.[0] ?? highlightedIndex;
      const step = e.key === "ArrowDown" ? 1 : -1;
      inputRef.current?.focus({ preventScroll: true });
      if (itemCount) {
        const next = index < 0 ? (step > 0 ? 0 : itemCount - 1) : (index + step + itemCount) % itemCount;
        setHighlightedKey(sessionResults[next].session.key);
      }
    } else if (e.key === "Enter" && e.target === inputRef.current) {
      e.preventDefault();
      if (sessionResults[highlightedIndex]) handleSelect(sessionResults[highlightedIndex]);
    }
  };
  const narrow = useMediaQuery("(max-width: 639px)");
  const placeholderText = t("sidebar.searchFilterPlaceholder", { defaultValue: "in:project is:archived is:live @handle" });
  const emptyLabel = history.pending ? t("message.agentActivity.searchingPlain") : searchQuery ? t("sidebar.noSearchResults") : t("chat.noSessions");
  const canOfferArchivedToggle = !history.pending && history.error === undefined && effectiveStatus === "active"
    && !itemCount && enrichedSessions.some(e => e.archived);
  return <div className="contents" onKeyDown={handleDialogKeyDown}>
    <DialogTitle className="sr-only">{t("sidebar.searchAria")}</DialogTitle>
    <DialogDescription className="sr-only">{placeholderText}</DialogDescription>
    <DialogSearchRow label={t("sidebar.searchAria")} inputRef={inputRef} placeholder={narrow ? undefined : placeholderText} maxLength={256}
      role="combobox" aria-expanded={itemCount > 0} aria-controls={listboxId} aria-autocomplete="list" aria-activedescendant={activeOptionId}
      value={query} onChange={e => setQuery(e.target.value)} {...search.inputProps}
      trailing={!query && onModeChange && <CommandsButton onClick={() => onModeChange("commands")} />}
      hasResults={itemCount > 0} onClear={e => {
        setQuery(""); setIncludeArchived(false);
        if (e.detail === 0 || !isCoarsePointer()) inputRef.current?.focus({ preventScroll: true });
      }} />
    <SearchSummary query={searchQuery} pending={searchPending || history.pending || history.error !== undefined || loading} count={itemCount} />
    <ToastViewport surface="catalog">
      {history.error !== undefined && <PersistentToast tone="error" message={t("message.agentActivity.searchFailedPlain")} detail={history.error}
        action={{ label: t("common.retry"), run: () => { inputRef.current?.focus(); history.retry(); } }} />}
    </ToastViewport>
    <div ref={scrollRef} onScroll={e => setScrollTop(e.currentTarget.scrollTop)}
      data-testid="session-search-scroll" aria-busy={searchPending || history.pending}
      className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2.5 pt-2",
        itemCount > 6 && "[mask-image:linear-gradient(to_bottom,black_calc(100%-16px),transparent)]")}>
      <Scrollbar compact />
      <section>
        {loading && !enrichedSessions.length ? <div className="px-2 py-7 text-center text-ui text-muted-foreground">{t("chat.loading")}</div>
          : !itemCount && history.error === undefined ? <div className="flex flex-col items-center gap-2.5 px-2 py-7 text-center">
            <p className="text-ui text-muted-foreground">{emptyLabel}</p>
            {canOfferArchivedToggle ? <button type="button"
              onClick={() => { setIncludeArchived(true); inputRef.current?.focus({ preventScroll: true }); }}
              className="inline-flex h-8 items-center rounded-full border border-border/60 bg-foreground/[0.03] px-3.5 text-caption font-medium text-foreground/85 transition-colors hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:border-white/[0.1] dark:bg-white/[0.04] dark:hover:bg-white/[0.08]">
              {t("sidebar.includeArchived")}
            </button> : null}
          </div> : null}
        <ul id={listboxId} role="listbox" aria-label={t("sidebar.searchAria")} hidden={!itemCount} className={cn(itemCount > 6 && "pb-3")}>
          <li aria-hidden style={{ height: windowStart * rowHeight }} />
          {sessionResults.slice(windowStart, windowEnd).map((result, offset) => {
            const index = windowStart + offset;
            const { session, title, preview } = result;
            const showPreview = preview.length > 0 && preview.toLowerCase() !== title.trim().toLowerCase();
            const highlighted = index === highlightedIndex;
            const active = session.key === activeKey;
            return <li key={session.key} role="presentation" style={{ height: rowHeight }}>
              <button ref={node => { if (node) visibleRows.current.set(index, node); else visibleRows.current.delete(index); }}
                id={optionId(index)} type="button" role="option" aria-selected={highlighted}
                aria-setsize={itemCount} aria-posinset={index + 1} disabled={searchPending}
                onFocus={() => setHighlightedKey(session.key)} onMouseEnter={() => setHighlightedKey(session.key)}
                onClick={() => handleSelect(result)} aria-current={active ? "page" : undefined}
                className={cn(
                  "group flex h-full w-full min-w-0 flex-col justify-center rounded-xl px-2 text-left transition-colors focus-visible:outline-none",
                  highlighted ? "bg-foreground/[0.055] text-foreground dark:bg-white/[0.07]"
                    : "text-foreground hover:bg-foreground/[0.035] dark:hover:bg-white/[0.04]",
                )}>
                <div className="flex w-full min-w-0 items-baseline justify-between gap-3">
                  <div className="flex min-w-0 flex-1 items-baseline gap-2">
                    {result.attention !== "idle" ? <SessionStatusDot state={result.attention} className="self-center" />
                      : result.temporary ? <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full bg-amber-500/75" aria-hidden /> : null}
                    <span className={cn("min-w-0 truncate text-control-label", result.archived && "text-muted-foreground/75")}>
                      <SearchMark text={title} query={parsed.terms} />
                    </span>
                    <span className="max-w-[7rem] shrink-0 truncate text-caption text-muted-foreground/60">
                      <SearchMark text={result.projectName} query={parsed.terms} />
                    </span>
                    <MutedHandleBadge handle={session.handle} className="hidden sm:inline" />
                    {result.automationCount > 0 ? <span className="inline-flex shrink-0 self-center"><AutomationProtectedBadge count={result.automationCount} compact /></span> : null}
                    {result.archived || (result.temporary && title !== t("temporaryChat.title")) ? <span className="shrink-0 text-caption text-muted-foreground/60">
                        {result.temporary ? t("temporaryChat.title") : t("chat.groups.archived")}
                      </span> : null}
                  </div>
                  <div className="shrink-0">
                    {active
                      ? <span className="rounded-full bg-foreground/[0.07] px-2.5 py-0.5 text-ui-label text-muted-foreground dark:bg-white/[0.10]">{t("chat.activity.viewing")}</span>
                      : <span className="text-caption tabular-nums text-muted-foreground/70">{formatCompactRelativeTime(result.updatedMs, i18n.resolvedLanguage)}</span>}
                  </div>
                </div>
                {showPreview ? <span className="mt-0.5 block w-full truncate text-caption text-muted-foreground/75">
                  <SearchMark text={preview} query={parsed.terms} />
                </span> : null}
              </button>
            </li>;
          })}
          <li aria-hidden style={{ height: (itemCount - windowEnd) * rowHeight }} />
        </ul>
      </section>
    </div>
    {history.matches?.length === HISTORY_SEARCH_LIMIT && <p className="px-4 pb-2 text-caption text-muted-foreground">{t("sidebar.searchLimit", { count: HISTORY_SEARCH_LIMIT })}</p>}
  </div>;
}
