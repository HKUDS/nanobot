import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import * as icons from "@/icons";
import { INLINE_REFERENCE_HIGHLIGHT_COLOR, INLINE_TOKEN_HIGHLIGHT_COLOR } from "@/components/InlineTokenHighlight";
import { floatingItemClassName, floatingSurfaceElevationClassName } from "@/components/ui/floating-surface";
import { Scrollbar } from "@/components/ui/scrollbar";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { logoFallbackUrls } from "@/lib/provider-brand";
import { sessionHandleColor } from "@/lib/session-handle";
import type { SessionMention, SkillSummary, SlashCommand } from "@/lib/types";
import { cn } from "@/lib/utils";
import "./composer-palette.css";

const PALETTE_CHROME_PX = 12;
const COMMAND_ICONS: Record<string, icons.IconComponent> = {
  activity: icons.ActivityIcon, archive: icons.ArchiveIcon, "book-open": icons.SkillsIcon,
  brain: icons.MemoryIcon, "circle-help": icons.HelpIcon, history: icons.HistoryIcon,
  "rotate-cw": icons.RestartIcon, shield: icons.RestrictedAccessIcon, sparkles: icons.DreamIcon,
  square: icons.StopIcon, "square-pen": icons.EditIcon, "undo-2": icons.RestoreMemoryIcon,
  zap: icons.TriggerIcon, "file-text": icons.PromptTemplateIcon, wrench: icons.ToolRunIcon,
};
const BUILTIN_COMMAND_ICONS: Record<string, icons.IconComponent> = {
  "/new": icons.NewChatIcon, "/compact": icons.CompactIcon, "/stop": icons.StopIcon,
  "/restart": icons.RestartIcon, "/status": icons.StatusIcon, "/model": icons.ModelsIcon,
  "/goal": icons.GoalIcon, "/trigger": icons.TriggerIcon,
  "/dream": icons.DreamIcon, "/dream-log": icons.DreamLogIcon, "/dream-restore": icons.RestoreMemoryIcon,
  "/dream-prompt": icons.PromptTemplateIcon, "/help": icons.HelpIcon, "/pairing": icons.PairingIcon,
};

type SlashPalettePlacement = "above" | "below" | "beside";
export interface SlashPaletteLayout { placement: SlashPalettePlacement; maxHeight: number; }
export interface SlashPaletteCommand extends Pick<SlashCommand, "command" | "title" | "description" | "icon" | "argHint"> {
  detail: string;
  badge?: string;
  recent: boolean;
}
export interface SkillPaletteItem extends Pick<SkillSummary, "name" | "description" | "source"> {
  command: string;
  recent: boolean;
}
export type MentionCandidate = { name: string; displayName: string } & (
  | { kind: "session"; mention: SessionMention }
  | { kind: "cli" | "mcp"; brandColor: string | null; logoUrl: string | null; initials: string }
);

export function skillSourceBucket(source: string): "workspace" | "builtin" | "other" {
  return source === "workspace" || source === "builtin" ? source : "other";
}

const badgeClass = "inline-flex shrink-0 items-center rounded-full bg-foreground/[0.06] px-2 py-0.5 text-ui-label font-medium leading-none text-muted-foreground dark:bg-white/[0.08]";
const skillStyle = { color: INLINE_REFERENCE_HIGHLIGHT_COLOR };

function highlight(text: string, query: string) {
  const index = query ? text.toLowerCase().indexOf(query) : -1;
  if (index < 0) return text;
  return <>
    {text.slice(0, index)}
    <mark className="rounded-[3px] bg-foreground/[0.09] text-inherit dark:bg-white/[0.15]">
      {text.slice(index, index + query.length)}
    </mark>
    {text.slice(index + query.length)}
  </>;
}

function PaletteKeyHint({ text }: { text: string }) {
  const separator = text.indexOf(" ");
  if (separator < 0) return <span className="text-[11px] text-muted-foreground/70">{text}</span>;
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground/70">
      <kbd className="rounded-[5px] border border-border/75 bg-background/90 px-1.5 py-[1px] font-sans text-ui-label font-medium leading-4 text-foreground/75 shadow-sm dark:border-white/[0.10] dark:bg-white/[0.06] dark:shadow-none">
        {text.slice(0, separator)}
      </kbd>
      <span>{text.slice(separator + 1)}</span>
    </span>
  );
}

type Preview = { itemKey: string; icon: ReactNode; header: ReactNode; alignStart?: boolean; children: ReactNode };
function PalettePreview({ itemKey, icon, header, alignStart, children }: Preview) {
  const { t } = useTranslation();
  return <>
    <div key={itemKey} className="composer-palette-preview-body min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-5 py-4">
      <Scrollbar compact />
      <div className={cn("flex gap-3", alignStart ? "items-start" : "items-center")}>
        <span className={cn(
          "flex h-9 w-9 shrink-0 items-center justify-center rounded-control bg-background text-foreground ring-1 ring-border/70 shadow-[0_1px_2px_rgba(15,23,42,0.05)] dark:bg-white/[0.06] dark:ring-white/[0.09] dark:shadow-none",
          alignStart && "mt-0.5",
        )}>{icon}</span>
        <div className="min-w-0 flex-1">{header}</div>
      </div>
      {children}
    </div>
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-border/45 px-5 py-2.5 dark:border-white/[0.06]">
      <PaletteKeyHint text={t("thread.composer.slash.navigateHint")} />
      <PaletteKeyHint text={t("thread.composer.slash.selectHint")} />
      <PaletteKeyHint text={t("thread.composer.slash.closeHint")} />
    </div>
  </>;
}

interface SharedPaletteProps<T> {
  listboxId?: string;
  query: string;
  selectedIndex: number;
  layout: SlashPaletteLayout;
  isHero: boolean;
  onHover: (index: number) => void;
  onChoose: (item: T) => void;
}

interface Option {
  key: string;
  label: string;
  children: ReactNode;
}

interface PaletteProps<T> extends SharedPaletteProps<T> {
  items: T[];
  label: string;
  rowClass: string;
  groups?: { key: string; label: string }[];
  groupBy?: (item: T) => string;
  option: (item: T, selected: boolean) => Option;
  preview?: (item: T) => ReactNode;
  footer?: ReactNode;
}

// Grouping must preserve the original indices used by keyboard selection and aria-activedescendant.
function Palette<T>({ items, label, rowClass, groups, groupBy, option, preview, footer,
  listboxId, selectedIndex, layout, isHero, onHover, onChoose }: PaletteProps<T>) {
  const index = Math.max(0, Math.min(selectedIndex, items.length - 1));
  const split = !!preview && !!items.length && layout.placement !== "beside";
  const listMaxHeight = Math.max(0, split ? layout.maxHeight : layout.maxHeight - PALETTE_CHROME_PX);
  const listRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useOverlaySurfaceRef<HTMLDivElement>("overlay");
  useLayoutEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>(`[data-palette-index="${index}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  }, [index]);

  const rows = new Map<string, ReactNode[]>();
  items.forEach((item, i) => {
    const group = groupBy?.(item) ?? "";
    const bucket = rows.get(group) ?? [];
    const selected = i === index;
    const content = option(item, selected);
    bucket.push(
      <button
        key={content.key}
        id={listboxId ? `${listboxId}-option-${i}` : undefined}
        type="button"
        role="option"
        tabIndex={-1}
        data-palette-index={i}
        aria-selected={selected}
        aria-label={content.label}
        onPointerMove={event => {
          // Keyboard scrolling can put another row under a stationary pointer.
          if (event.pointerType !== "touch" && !selected) onHover(i);
        }}
        onMouseDown={event => event.preventDefault()}
        onClick={() => onChoose(item)}
        className={cn(floatingItemClassName, "w-full min-w-0 overflow-hidden ps-2.5 pe-8 text-left text-foreground hover:bg-transparent", rowClass)}
      >
        {content.children}
        {selected && <span aria-hidden className="absolute end-2 top-1/2 -translate-y-1/2 text-base leading-none">↵</span>}
      </button>,
    );
    rows.set(group, bucket);
  });

  return (
    <div
      ref={surfaceRef}
      id={listboxId}
      role="listbox"
      aria-label={label}
      data-placement={layout.placement}
      style={{ maxHeight: layout.maxHeight }}
      className={cn(
        floatingSurfaceElevationClassName,
        "composer-palette-surface z-30 overflow-hidden rounded-floating",
        split ? "grid grid-cols-1 p-0 sm:grid-cols-[minmax(0,16.5rem)_minmax(0,1fr)] md:grid-cols-[minmax(0,18.5rem)_minmax(0,1fr)]" : "flex flex-col p-1.5",
        layout.placement === "beside" ? "relative col-start-2 row-start-1 w-full" : cn(
          "absolute inset-x-0 mx-auto",
          layout.placement === "above" ? "bottom-full mb-2" : "top-full mt-2",
          isHero ? "w-full max-w-[var(--composer-content-width,58rem)]" : "w-[calc(100%-0.5rem)] max-w-[var(--composer-content-width,49.5rem)] sm:w-full",
        ),
      )}
    >
      <div ref={listRef} className={cn("min-h-0 min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain", split && "p-1.5")}
        style={footer && !split ? undefined : { maxHeight: listMaxHeight }}>
        <Scrollbar compact />
        {(groups ?? [{ key: "", label }]).map(group => rows.has(group.key) && (
          <div key={group.key} role="group" aria-label={group.label} className={groups && "mt-1.5 first:mt-0"}>
            <div className="px-2.5 pb-1 pt-1 text-[11px] font-medium tracking-normal text-muted-foreground/75">{group.label}</div>
            {rows.get(group.key)}
          </div>
        ))}
      </div>
      {!split && footer}
      {split && (
        <div aria-hidden data-palette-preview style={{ maxHeight: layout.maxHeight }}
          className="hidden min-w-0 flex-col overflow-hidden border-l border-border/55 bg-muted/[0.32] sm:flex dark:border-white/[0.06] dark:bg-black/[0.16]">
          {preview(items[index])}
        </div>
      )}
    </div>
  );
}

function commandIcon(item: SlashPaletteCommand) {
  return BUILTIN_COMMAND_ICONS[item.command] ?? COMMAND_ICONS[item.icon] ?? icons.HelpIcon;
}

function commandLabel({ command, argHint }: SlashPaletteCommand) {
  return argHint ? `${command} ${argHint}` : command;
}

export function SlashCommandPalette({ commands, ...props }: SharedPaletteProps<SlashPaletteCommand> & { commands: SlashPaletteCommand[] }) {
  const { t } = useTranslation();
  const { query } = props;
  function preview(item: SlashPaletteCommand) {
    const Icon = commandIcon(item);
    const { command, title, detail, description, badge } = item;
    return (
      <PalettePreview itemKey={command} icon={<Icon className="h-[18px] w-[18px]" />}
        header={<div className="truncate text-[14px] font-semibold leading-snug text-foreground">{title}</div>}>
        <div className="mt-3">
          <code className="inline-block max-w-full break-words rounded-compact bg-foreground/[0.045] px-2.5 py-1.5 font-mono text-[12px] font-medium leading-relaxed text-foreground/90 dark:bg-white/[0.065]">
            {highlight(commandLabel(item), query)}
          </code>
        </div>
        {description && (
          <p className="mt-2.5 break-words text-[13px] leading-[1.6] text-muted-foreground">{highlight(description, query)}</p>
        )}
        {detail && detail !== description && (
          <div className="mt-3 flex min-w-0 items-center gap-2 rounded-compact bg-background/85 px-3 py-2 ring-1 ring-border/60 dark:bg-white/[0.045] dark:ring-white/[0.08]">
            <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full",
              command === "/stop" ? "bg-amber-500" : command === "/model" || badge ? "bg-emerald-500" : "bg-foreground/45",
            )} />
            <span className="min-w-0 break-words font-mono text-[12px] font-medium text-foreground/90">{detail}</span>
          </div>
        )}
      </PalettePreview>
    );
  }

  function option(item: SlashPaletteCommand, selected: boolean) {
    const Icon = commandIcon(item);
    const detail = item.detail || item.description;
    const showDetail = detail && detail !== item.title;
    const badge = item.badge ?? (item.recent ? t("thread.composer.slash.badges.recent") : null);
    return {
      key: item.command,
      label: [commandLabel(item), item.title, showDetail && detail, badge].filter(Boolean).join(" "),
      children: <>
        <span aria-hidden className={cn(
          "mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors sm:mt-0",
          selected ? "bg-foreground/[0.08] text-foreground dark:bg-white/[0.11]" : "bg-foreground/[0.04] text-muted-foreground dark:bg-white/[0.055]",
        )}><Icon className="h-3.5 w-3.5" /></span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 truncate font-mono text-[13px] font-medium tracking-tight text-foreground">
              {highlight(item.command, query)}
            </span>
            <span className="max-w-[46%] shrink-0 truncate text-[12px] text-muted-foreground/80">{highlight(item.title, query)}</span>
          </span>
          {showDetail && <span className="min-w-0 truncate text-[12px] leading-[1.4] text-muted-foreground sm:hidden">
            {highlight(detail, query)}
          </span>}
        </span>
        {badge && <span className={cn(badgeClass, "ml-auto mt-0.5 sm:mt-0")}>{badge}</span>}
      </>,
    };
  }
  return <Palette {...props} items={commands} label={t("thread.composer.slash.ariaLabel")} preview={preview} option={option}
    rowClass="min-h-[40px] items-start gap-2.5 py-2 sm:min-h-[38px] sm:items-center sm:py-1.5" />;
}

export function SkillPalette({ skills, ...props }: SharedPaletteProps<SkillPaletteItem> & { skills: SkillPaletteItem[] }) {
  const { t } = useTranslation();
  const { query } = props;
  const label = t("settings.skills.featured", { defaultValue: "Skills" });
  const recent = t("thread.composer.slash.badges.recent");
  const sources = {
    workspace: t("settings.skills.sourceWorkspace", { defaultValue: "Custom" }),
    builtin: t("settings.skills.sourceBuiltin", { defaultValue: "Built-in" }),
    other: t("settings.skills.otherGroup", { defaultValue: "Other" }),
  };
  const multiple = new Set(skills.map(skill => skillSourceBucket(skill.source))).size > 1;
  const grouped = !query && multiple;
  const groups = grouped ? [
    { key: "recent", label: recent },
    { key: "workspace", label: t("settings.skills.customGroup", { defaultValue: "Custom" }) },
    { key: "builtin", label: t("settings.skills.builtinGroup", { defaultValue: "Built-in" }) },
    { key: "other", label: sources.other },
  ] : [{ key: "skills", label }];
  const groupBy = (skill: SkillPaletteItem) => !grouped ? "skills" : skill.recent ? "recent" : skillSourceBucket(skill.source);
  function preview(skill: SkillPaletteItem) {
    const header = <div className="flex flex-col gap-1.5">
      <div className="break-words font-mono text-[14px] font-semibold leading-snug tracking-tight text-foreground [overflow-wrap:anywhere]">
        <span className="select-none font-normal opacity-90" style={skillStyle}>$</span>
        {highlight(skill.name, query)}
      </div>
      <span className="inline-flex w-fit items-center rounded-full bg-foreground/[0.055] px-2.5 py-0.5 text-[11px] font-medium leading-none text-muted-foreground dark:bg-white/[0.08]">
        {sources[skillSourceBucket(skill.source)]}
      </span>
    </div>;
    return <PalettePreview itemKey={skill.command} alignStart header={header} icon={<icons.SkillsIcon className="h-[18px] w-[18px]" style={skillStyle} />}>
      {skill.description && skill.description !== skill.name && (
        <p className="mt-3.5 break-words text-[13px] leading-[1.65] text-foreground/80">{highlight(skill.description, query)}</p>
      )}
    </PalettePreview>;
  }
  function option(skill: SkillPaletteItem) {
    const detail = skill.description !== skill.name && skill.description;
    const badge = !grouped && skill.recent ? recent : null;
    const source = multiple && (!grouped || skill.recent) ? sources[skillSourceBucket(skill.source)] : null;
    return {
      key: skill.command,
      label: [skill.name, detail, badge ?? source].filter(Boolean).join(" "),
      children: <>
        <span className="flex w-full min-w-0 items-center gap-2">
          <span className="flex min-w-0 flex-1 items-baseline font-mono text-[13px] font-medium tracking-tight text-foreground">
            <span aria-hidden className="select-none font-normal opacity-90" style={skillStyle}>$</span>
            <span data-palette-skill-name className="min-w-0 break-words [overflow-wrap:anywhere]">{highlight(skill.name, query)}</span>
          </span>
          {badge ? <span className={badgeClass}>{badge}</span> : source && (
            <span className="shrink-0 text-[11px] font-normal text-muted-foreground/70">{source}</span>
          )}
        </span>
        {detail && <span className="line-clamp-2 w-full break-words text-[12px] leading-[1.45] text-muted-foreground sm:hidden">
          {highlight(detail, query)}
        </span>}
      </>,
    };
  }
  return <Palette {...props} items={skills} label={label} groups={groups} groupBy={groupBy} preview={preview} option={option}
    rowClass="min-h-[40px] flex-col items-stretch gap-0.5 py-2 sm:min-h-[36px] sm:py-1.5" />;
}

export function CliAppMentionPalette({ candidates, truncatedCount = 0, ...props }: SharedPaletteProps<MentionCandidate> & { candidates: MentionCandidate[]; truncatedCount?: number }) {
  const { t } = useTranslation();
  const groups = (["session", "cli", "mcp"] as const).map(key => ({ key, label: t(`thread.composer.mentions.${key}Group`) }));
  const footer = truncatedCount > 0 ? (
    <div
      data-testid="mention-palette-truncated-footer"
      onMouseDown={event => event.preventDefault()}
      className="shrink-0 border-t border-border/45 px-2.5 pb-1 pt-1.5 text-[11px] text-muted-foreground/80 dark:border-white/[0.06]"
    >
      {t("thread.composer.mentions.moreHint", { count: truncatedCount })}
    </div>
  ) : undefined;
  function option(candidate: MentionCandidate, selected: boolean) {
    const { name, kind, displayName } = candidate;
    const color = kind === "session" ? candidate.mention.id ? sessionHandleColor(candidate.mention.id) : INLINE_TOKEN_HIGHLIGHT_COLOR : undefined;
    const badge = t(`thread.composer.mentions.${kind}Badge`);
    const description = t(`thread.composer.mentions.${kind}Description`, { name });
    return {
      key: `${kind}-${name}`,
      label: `@${name} ${displayName} ${description} ${badge}`,
      children: <>
        <span className="max-w-full shrink-0 truncate text-[13.5px] font-normal tracking-normal text-muted-foreground/75" style={{ color }}>
          @{highlight(name, props.query)}
        </span>
        <span className={cn("flex max-w-full flex-1 flex-wrap items-center gap-x-2 gap-y-1", kind === "session" ? "min-w-[min(4rem,100%)]" : "min-w-[min(8rem,100%)]")}>
          {kind !== "session" && <MentionCandidateLogo candidate={candidate} selected={selected} />}
          <span className="min-w-[min(4rem,100%)] flex-1 truncate text-[13.5px] font-medium tracking-normal text-foreground">
            {highlight(displayName, props.query)}
          </span>
          {kind !== "session" && (
            <span className={cn("ml-auto shrink-0 rounded-full px-2 py-0.5 text-ui-label font-semibold leading-none tracking-normal", kind === "cli" ? "bg-orange-500/10 text-orange-600 dark:text-orange-300" : "bg-[var(--mcp-badge-bg)] text-[color:var(--mcp-badge-fg)]")}>
              {badge}
            </span>
          )}
        </span>
      </>,
    };
  }
  return <Palette {...props} items={candidates} label={t("thread.composer.mentions.ariaLabel")} groups={groups}
    groupBy={candidate => candidate.kind} option={option} footer={footer} rowClass="touch-target min-h-10 flex-wrap items-center gap-x-2.5 gap-y-1 py-1.5" />;
}

function MentionCandidateLogo({ candidate, selected }: {
  candidate: Extract<MentionCandidate, { kind: "cli" | "mcp" }>;
  selected: boolean;
}) {
  const logoUrls = useMemo(() => logoFallbackUrls(candidate.logoUrl), [candidate.logoUrl]);
  const { logoUrl, onLogoError, onLogoLoad } = useLogoFallback(logoUrls);
  if (logoUrl) {
    return (
      <span className={cn("flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden rounded-compact", selected ? "bg-background/55" : "bg-transparent")}>
        <img src={logoUrl} alt="" decoding="async" loading="lazy" className="h-5 w-5 object-contain" onLoad={onLogoLoad} onError={onLogoError} />
      </span>
    );
  }
  return (
    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-compact text-[7.5px] font-semibold text-white" style={{ backgroundColor: candidate.brandColor || INLINE_TOKEN_HIGHLIGHT_COLOR }}>
      {candidate.initials}
    </span>
  );
}
