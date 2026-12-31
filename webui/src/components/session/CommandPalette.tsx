import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { DialogCloseButton, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DialogSearchRow, SearchMark, SearchSummary } from "@/components/ui/search";
import { Scrollbar } from "@/components/ui/scrollbar";
import {
  AppsIcon, AppearanceIcon, ArchiveIcon, ArrowLeft, AutomationsIcon, Brain, ChevronDown, ChevronUp, Columns2,
  ComposeIcon, ConversationIcon, Copy, EditIcon, House, type IconComponent, MessageCircleMore, ModelsIcon, Pencil,
  Pin, PinOff, PromptNavigationIcon, SearchIcon, SettingsIcon, ShieldCheck, SkillsIcon, StopIcon, Ungroup, WorkspaceIcon,
} from "@/icons";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { isApplePlatform } from "@/lib/keyboard-platform";
import { shortcutKeys, shortcutSearchText, type Command, type Commands, type SearchMode, type Shortcut } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

const catalog = {
  focus: ["shortcuts.focus", ConversationIcon],
  find: ["thread.promptNavigator.open", PromptNavigationIcon],
  rename: ["chat.rename", Pencil],
  pin: ["chat.pin", Pin],
  unpin: ["chat.unpin", PinOff],
  archive: ["workspace.navigation.archiveSession", ArchiveIcon],
  stop: ["thread.composer.stop", StopIcon],
  copy: ["shortcuts.copy", Copy],
  edit: ["shortcuts.edit", EditIcon],
  model: ["thread.composer.switchModel", ModelsIcon],
  thinking: ["thread.composer.modelOptions.thinking.title", Brain],
  project: ["workspace.navigation.switchProject", WorkspaceIcon],
  access: ["thread.composer.workspace.accessAria", ShieldCheck],
  previous: ["shortcuts.previous", ChevronUp],
  next: ["shortcuts.next", ChevronDown],
  previousPane: ["shortcuts.previousPane", Columns2],
  nextPane: ["shortcuts.nextPane", Columns2],
  detach: ["workbench.detachPaneHint", Ungroup],
  newChat: ["sidebar.newChat", ComposeIcon],
  search: ["sidebar.searchAria", SearchIcon],
  overview: ["workspace.navigation.home", House],
  settings: ["sidebar.settings", SettingsIcon],
  apps: ["sidebar.apps", AppsIcon],
  skills: ["settings.nav.skills", SkillsIcon],
  channels: ["settings.nav.channels", MessageCircleMore],
  automations: ["sidebar.automations", AutomationsIcon],
  theme: ["shortcuts.theme", AppearanceIcon],
} satisfies Record<Exclude<Command, "shortcuts">, [string, IconComponent]>;

type Action = keyof typeof catalog;
const groups = [
  ["shortcuts.topic", ["focus", "find", "rename", "pin", "unpin", "archive", "stop", "copy", "edit", "model", "thinking", "project", "access"]],
  ["shortcuts.switch", ["previous", "next", "previousPane", "nextPane", "detach"]],
  ["shortcuts.navigation", ["newChat", "search", "overview", "settings", "apps", "skills", "channels", "automations", "theme"]],
] as const;

function Keycaps({ keys }: { keys: string[] }) {
  if (!keys.length) return null;
  return <span dir="ltr" className="inline-flex shrink-0 items-center gap-1">
    {keys.map(key => <kbd key={key} className="inline-flex h-[21px] min-w-[21px] items-center justify-center rounded-[5px] border border-border/65 bg-foreground/[0.025] px-1 font-sans text-ui-micro font-medium leading-none text-muted-foreground shadow-[0_1px_0_var(--border)]">
      {key}
    </kbd>)}
  </span>;
}

const linkClass = "inline-flex min-h-8 items-center gap-2 rounded-lg px-2 text-caption font-medium text-muted-foreground hover:bg-foreground/[0.055] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function CommandsButton({ onClick, buttonRef }: { onClick: () => void; buttonRef?: RefObject<HTMLButtonElement> }) {
  const { t } = useTranslation();
  return <button type="button" ref={buttonRef} onClick={onClick} aria-label={t("shortcuts.commands")} className={cn(linkClass, "-me-2 shrink-0")}>
    <Keycaps keys={[">"]} />{t("shortcuts.commands")}
  </button>;
}

export function ShortcutGuide({ buttonRef, onCommands }: { buttonRef: RefObject<HTMLButtonElement>; onCommands: () => void }) {
  const { t } = useTranslation();
  const apple = isApplePlatform();
  const touch = useMediaQuery("(pointer: coarse)");
  function row(label: string, keys: string[], alternate?: string) {
    return <div key={label} className="flex min-h-8 items-center justify-between gap-3 py-1 text-ui">
      <dt>{label}</dt>
      <dd dir="ltr" className="inline-flex items-center gap-1.5">
        <Keycaps keys={keys} />
        {alternate && <><span className="text-muted-foreground/60">/</span><Keycaps keys={[alternate]} /></>}
      </dd>
    </div>;
  }
  function shortcut(id: Exclude<Shortcut, "shortcuts">) {
    return row(t(catalog[id][0]), shortcutKeys(id, apple));
  }
  return <>
    <div className="flex min-h-14 shrink-0 items-center gap-3 border-b border-border/50 ps-5 pe-3">
      <DialogTitle className="me-auto text-control-label">{t("shortcuts.title")}</DialogTitle>
      <CommandsButton buttonRef={buttonRef} onClick={onCommands} />
      <DialogCloseButton />
    </div>
    <div className="relative min-h-0 overflow-y-auto overscroll-contain px-5 pb-5 pt-4">
      <Scrollbar compact />
      <div className="grid gap-x-10 gap-y-5 sm:grid-cols-2 [&_h3]:mb-1.5 [&_h3]:text-caption [&_h3]:font-medium [&_h3]:text-muted-foreground">
        <section>
          <h3>{t("shortcuts.topic")}</h3>
          <dl>{shortcut("focus")}{shortcut("find")}{shortcut("rename")}{shortcut("archive")}{shortcut("stop")}</dl>
        </section>
        <section>
          <h3>{t("shortcuts.switch")}</h3>
          <dl>{shortcut("previous")}{shortcut("next")}{shortcut("previousPane")}{shortcut("nextPane")}
            {row(t("shortcuts.browse"), ["J"], "K")}</dl>
        </section>
        <section>
          <h3>{t("shortcuts.navigation")}</h3>
          <dl>{shortcut("newChat")}{shortcut("search")}{shortcut("overview")}{shortcut("apps")}{shortcut("automations")}{shortcut("settings")}</dl>
        </section>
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

export function CommandPalette({ inputRef, commands, topicTitle, onExecute, onModeChange }: {
  inputRef: RefObject<HTMLInputElement>;
  commands: Commands;
  topicTitle?: string;
  onExecute: (id: Command) => void;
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
  const matches = sections.flatMap(section => section.items);
  // Only a new query may pick a default. Live updates must never retarget Enter.
  const [selection, setSelection] = useState<{ query: string; id?: Action }>({ query, id: matches[0] });
  const current = selection.id;
  const index = current ? matches.indexOf(current) : -1;
  if (selection.query !== query) setSelection({ query, id: matches[0] });
  else if (current && index < 0) setSelection({ query });
  useLayoutEffect(() => {
    if (keyboard.current) selected.current?.scrollIntoView?.({ block: "nearest" });
  }, [current, index, query]);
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
      onChange={event => change(event.target.value)} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key === "Backspace" && !query && !event.repeat) {
          event.preventDefault();
          onModeChange("sessions");
        } else if (event.key === "Enter") {
          event.preventDefault();
          if (current && !event.repeat) onExecute(current);
        } else if (matches.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
          event.preventDefault();
          const next = event.key === "ArrowDown" ? (index + 1) % matches.length : (index > 0 ? index : matches.length) - 1;
          keyboard.current = true;
          setSelection({ query, id: matches[next] });
        }
      }} />
    <SearchSummary query={query} count={matches.length} />
    <div role="listbox" id={listId} aria-label={label} className="relative min-h-0 overflow-y-auto overscroll-contain scroll-py-2 px-2 pb-2">
      <Scrollbar compact />
      {sections.map(({ title, items }) => items.length > 0 && (
        <div key={title} role="group" aria-label={t(title)}>
          <div aria-hidden className="flex items-baseline justify-between gap-3 px-2.5 pb-1 pt-3 text-caption font-medium text-muted-foreground">
            <span className="shrink-0">{t(title === "shortcuts.topic" && !topicTitle ? "sidebar.newChat" : title)}</span>
            {title === "shortcuts.topic" && topicTitle && <bdi className="truncate font-normal text-muted-foreground/80">{topicTitle}</bdi>}
          </div>
          {items.map(id => {
            const [key, Icon] = catalog[id];
            const active = current === id;
            return <button type="button" role="option" key={id} id={`${listId}-${id}`} tabIndex={-1}
              ref={active ? selected : undefined} aria-selected={active}
              onPointerMove={event => {
                if (event.pointerType !== "mouse") return;
                keyboard.current = false;
                if (!active) setSelection({ query, id });
              }}
              onClick={() => onExecute(id)}
              className="flex min-h-9 w-full items-center gap-3 rounded-[10px] px-2.5 py-1.5 text-start text-ui aria-selected:bg-foreground/[0.065] dark:aria-selected:bg-white/[0.08] [@media(pointer:coarse)]:min-h-11">
              <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1"><SearchMark text={t(key)} query={terms} /></span>
              <Keycaps keys={shortcutKeys(id)} />
            </button>;
          })}
        </div>
      ))}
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
