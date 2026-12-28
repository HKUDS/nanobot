import { useId, useMemo, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, ExternalLink, Search, type IconComponent } from "@/icons";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, compactAlert,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogCloseButton, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DisclosureContent } from "@/components/ui/disclosure";
import { fadingPanelListClassName, useFloatingListEnd } from "@/components/ui/floating-surface";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph, RollingNumber, SlideSwap } from "@/components/ui/motion-primitives";
import { Scrollbar } from "@/components/ui/scrollbar";
import { IconSearchField, SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { LocalToastViewport } from "@/components/ui/toast";
import { ToggleButton } from "@/components/ui/toggle-button";
import type { AgentPluginSkillInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

export const APPS_DIALOG_CARD_CLASS =
  "rounded-floating border border-foreground/[0.08] bg-background/85 shadow-[0_1px_3px_hsl(var(--foreground)/0.04)] dark:border-white/[0.09] dark:bg-card/55";

type DialogHeading = {
  icon?: ReactNode;
  title: string;
  description: string;
  statusLabel: string;
  statusTone: "success" | "warning" | "neutral";
  children?: ReactNode;
};

function AppsDialogHeader({
  icon, title, description, statusTone: tone, statusLabel, closeLabel, onClose, children,
}: DialogHeading & { closeLabel: string; onClose: () => void }) {
  return (
    <div className="shrink-0 px-4 pt-4 sm:px-6 sm:pt-5">
      <div className="flex items-center gap-3">
        {icon && <div className="shrink-0" aria-hidden>{icon}</div>}
        <div className="min-w-0 flex-1">
          <DialogTitle className="truncate text-base leading-snug tracking-tight">{title}</DialogTitle>
          <DialogDescription className="sr-only">{description}</DialogDescription>
          <div className={cn("flex items-center gap-1.5 text-caption text-muted-foreground", tone === "warning" && "text-destructive")}>
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full bg-current",
              tone === "success" && "bg-emerald-600 dark:bg-emerald-400")} />
            <BlurMorph contentKey={`${tone}:${statusLabel}`} inline>{statusLabel}</BlurMorph>
          </div>
        </div>
        <DialogCloseButton onClick={onClose} label={closeLabel} className="-me-1" />
      </div>
      {children && <div className="mt-4">{children}</div>}
    </div>
  );
}

function AppsDialogTabBadge({ count, active }: { count: number; active: boolean }) {
  return (
    <span aria-hidden className={cn("text-ui-label tabular-nums", active && "text-muted-foreground")}>
      <RollingNumber value={count} />
    </span>
  );
}

export const APPS_DIALOG_FOOTER_CLASS =
  "flex shrink-0 items-center justify-between gap-3 border-t border-foreground/[0.07] bg-foreground/[0.025] px-5 py-3 dark:border-white/[0.08] dark:bg-white/[0.025] sm:px-6";

type AppsDialogProps<T extends string> = DialogHeading & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onEscapeKeyDown?: ComponentPropsWithoutRef<typeof DialogContent>["onEscapeKeyDown"];
  onPointerDownOutside?: ComponentPropsWithoutRef<typeof DialogContent>["onPointerDownOutside"];
  tab: T;
  tabs: { value: T; label: string; count?: number }[];
  tabsLabel: string;
  onTabChange: (tab: T) => void;
  pinned: boolean;
  footer: ReactNode;
  plugin?: boolean;
};

export function AppsDialog<T extends string>(props: AppsDialogProps<T>) {
  const { t } = useTranslation();
  const { tab, tabs, pinned, plugin, onOpenChange } = props;
  const index = tabs.findIndex(option => option.value === tab);
  const [nav, setNav] = useState({ index, direction: 1 });
  if (index !== nav.index) setNav({ index, direction: index > nav.index ? 1 : -1 });
  const hasTabs = tabs.length > 1;
  const options = tabs.map(({ value, label, count }) => ({
    value,
    label: count === undefined ? label : (
      <span className="inline-flex items-center justify-center gap-1.5">
        <span>{label}</span>
        {count > 0 && <AppsDialogTabBadge count={count} active={tab === value} />}
      </span>
    ),
  }));
  return (
    <Dialog open={props.open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} onEscapeKeyDown={props.onEscapeKeyDown} onPointerDownOutside={props.onPointerDownOutside} className={cn(
        "flex w-[calc(100vw-2rem)] max-w-[42rem] flex-col gap-0 overflow-hidden p-0",
        pinned && "max-h-full",
        !plugin ? "h-[min(34rem,calc(100dvh-2rem))]" : hasTabs
          ? "h-[min(35rem,calc(100dvh-2rem))]" : "max-h-[min(35rem,calc(100dvh-2rem))]",
      )}>
        <LocalToastViewport surface="catalog" />
        <AppsDialogHeader {...props} closeLabel={t("common.close", "Close")} onClose={() => onOpenChange(false)}>
          {hasTabs && (
            <SegmentedControl
              value={tab}
              options={options}
              onChange={props.onTabChange}
              mode="tabs"
              ariaLabel={props.tabsLabel}
              className="w-full"
              itemClassName="flex-1 px-1.5 py-1.5 text-ui font-medium sm:px-3"
            />
          )}
        </AppsDialogHeader>
        <div
          role={hasTabs ? "tabpanel" : undefined}
          aria-label={hasTabs ? tabs[index].label : undefined}
          className={cn(
            "min-h-0 flex-1 px-4 sm:px-6",
            pinned ? "flex flex-col overflow-hidden py-4 [&>div]:flex [&>div]:min-h-0 [&>div]:flex-1 [&>div]:flex-col"
              : cn("overflow-y-auto overscroll-contain", plugin ? "py-4" : "py-5"),
          )}
        >
          {!pinned && <Scrollbar />}
          {hasTabs ? (
            <SlideSwap contentKey={tab} direction={nav.direction} className={cn(pinned && "flex min-h-0 flex-1 flex-col")}>
              {props.children}
            </SlideSwap>
          ) : props.children}
        </div>
        {props.footer}
      </DialogContent>
    </Dialog>
  );
}

export function ActionIcon({ busy, icon: Icon }: { busy: boolean; icon: IconComponent }) {
  const className = "mr-1.5 h-3.5 w-3.5";
  return busy ? <LoadingRing className={className} /> : <Icon className={className} aria-hidden />;
}

type Confirmation = { open: boolean; onCancel: () => void };

export function AppConfirmation({ open, title, label, description, saving, onCancel, children }: Confirmation & {
  title: string;
  label?: string;
  description: string;
  saving?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <AlertDialog open={open} onOpenChange={next => { if (!next && !saving) onCancel(); }}>
      <AlertDialogContent className={compactAlert.content}>
        <AlertDialogHeader className={compactAlert.header}>
          <AlertDialogTitle className={compactAlert.title} aria-label={label}>{title}</AlertDialogTitle>
          <AlertDialogDescription className="text-ui">{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={compactAlert.footer}>
          <AlertDialogCancel className={compactAlert.cancel} disabled={saving}>{t("settings.actions.cancel", "Cancel")}</AlertDialogCancel>
          {children}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function ConfirmAppRemoval({ cli, name, onConfirm, ...confirmation }: Confirmation & {
  cli?: boolean;
  name: string;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const title = cli
    ? t("settings.cliApps.uninstallConfirmTitle", { name, defaultValue: "Uninstall {{name}}?" })
    : t("settings.mcp.removeConfirmTitle", { name, defaultValue: "Remove {{name}}?" });
  const description = cli
    ? t("settings.cliApps.uninstallConfirmDescription", {
        name, defaultValue: "This will uninstall the {{name}} CLI app from nanobot.",
      })
    : t("settings.mcp.removeConfirmDescription", {
        name, defaultValue: "This will disconnect {{name}} and remove its saved MCP configuration.",
      });
  return (
    <AppConfirmation {...confirmation} title={cli ? title : t("settings.mcp.dangerZone")} label={title} description={description}>
      <AlertDialogAction className={compactAlert.destructive} onClick={onConfirm}>
        {cli ? t("settings.cliApps.uninstall", "Uninstall CLI") : t("settings.mcp.remove", "Remove")}
      </AlertDialogAction>
    </AppConfirmation>
  );
}

export function DocsLink({ url, compact, plugin }: { url: string; compact?: boolean; plugin?: boolean }) {
  const { t } = useTranslation();
  if (!url) return null;
  return (
    <a href={url} target="_blank" rel="noreferrer" className={plugin
      ? "group inline-flex items-center gap-1 rounded-full text-[12.5px] font-semibold text-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      : cn("inline-flex items-center rounded-full font-semibold transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        compact ? "min-h-8 gap-1 ps-3 pe-2.5 text-foreground/65" : "mt-2 min-h-9 gap-1.5 text-[13px] text-foreground/75")}>
      {t("settings.mcp.openDocs", "Open docs")}
      <ExternalLink className={plugin
        ? "h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 motion-reduce:transition-none"
        : compact ? "h-3 w-3" : "h-3.5 w-3.5"} aria-hidden />
    </a>
  );
}

export function InventoryPreview({ label, names, count, toolName, onViewAll }: {
  label: ReactNode;
  names: string[];
  count: number;
  toolName?: (name: string) => string;
  onViewAll: () => void;
}) {
  const { t } = useTranslation();
  if (!names.length && !count) return null;
  const extra = count - names.length;
  const chip = toolName ? "rounded-control bg-muted/60 px-2.5 py-1 text-ui" : "rounded-full bg-background px-3 py-1 text-[12.5px]";
  return (
    <section className={toolName ? "border-t border-border/55 pt-3" : "rounded-floating bg-muted/45 px-4 py-3.5"}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-foreground">{label}</h3>
        <button type="button" onClick={onViewAll}
          className="group inline-flex items-center gap-1 rounded-full text-[12px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <span>{t("settings.apps.viewAllSkills", "View all")}</span>
          <ChevronRight className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none" aria-hidden />
        </button>
      </div>
      <div className="mt-2.5 flex flex-wrap gap-1.5">
        {names.map(name => (
          <code key={name} className={cn(chip, "max-w-full", toolName ? "select-text font-mono [overflow-wrap:anywhere]" : "truncate text-foreground/75")}>
            {toolName ? toolName(name) : name}
          </code>
        ))}
        {extra > 0 && (
          <button type="button" onClick={onViewAll}
            className={cn(chip, "font-medium tabular-nums text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring")}>
            +{extra}
          </button>
        )}
      </div>
    </section>
  );
}

type InventoryProps = {
  entries: AgentPluginSkillInfo[];
  query: string;
  onQueryChange: (query: string) => void;
} & ({ kind: "skills"; enabled: boolean } | {
  kind: "tools";
  count: number;
  selected: Set<string>;
  disabled: boolean;
  refreshing: boolean;
  refresh: ReactNode;
  actions: ReactNode;
  empty: ReactNode;
  displayName: (name: string) => string;
  toggle: (name: string) => void;
});

function ToolRow({ title, description, query, checked, disabled, onToggle }: {
  title: string;
  description: string;
  query: string;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(() => Boolean(query && description.toLowerCase().includes(query)));
  const name = (
    <code className={cn("min-w-0 font-mono text-ui [overflow-wrap:anywhere]", !checked && "text-muted-foreground")}>
      <SearchMark text={title} query={query} />
    </code>
  );
  return (
    <li className="border-b border-border/45 last:border-0">
      <div className="flex min-h-[52px] items-center justify-between gap-3">
        {description ? (
          <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
            className="group flex min-h-12 min-w-0 flex-1 items-center gap-2 rounded-control py-2 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <ChevronRight aria-hidden className={cn(
              "size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground motion-safe:transition-transform",
              open ? "rotate-90" : "rtl:rotate-180",
            )} />
            {name}
          </button>
        ) : name}
        <ToggleButton checked={checked} disabled={disabled} label={title} onChange={onToggle} />
      </div>
      {description && (
        <DisclosureContent id={id} open={open} className="select-text pb-3 pe-2 ps-[22px] text-ui text-muted-foreground [overflow-wrap:anywhere]">
          <SearchMark text={description} query={query} />
        </DisclosureContent>
      )}
    </li>
  );
}

export function AppsInventory(props: InventoryProps) {
  const { t } = useTranslation();
  const { entries, query, onQueryChange } = props;
  const tools = props.kind === "tools";
  const search = useSettledSearch(query);
  const input = useRef<HTMLInputElement>(null);
  const listEnd = useFloatingListEnd();
  const clear = () => {
    onQueryChange("");
    input.current?.focus();
  };
  const term = search.query.trim().toLowerCase();
  const matches = useMemo(() => term ? entries.filter(({ name, description }) =>
    name.toLowerCase().includes(term) || description.toLowerCase().includes(term),
  ) : entries, [entries, term]);
  if (tools && !entries.length) return props.empty;

  const count = tools ? props.count : entries.length;
  const enabled = tools ? count > 0 : props.enabled;
  const countLabel = tools
    ? t("settings.mcp.selectedCount", { count, defaultValue: "{{count}} enabled" })
    : t("settings.apps.pluginSkillCount", { count, defaultValue: "{{count}} included" });
  const label = tools ? t("settings.mcp.searchTools", "Search tools") : t("settings.apps.searchPluginSkills", "Search skills");
  const dot = "h-1.5 w-1.5 shrink-0 rounded-full transition-colors";
  const active = "bg-emerald-500 dark:bg-emerald-400";
  const inactive = "bg-foreground/20 dark:bg-white/20";
  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", tools ? "gap-1.5" : "gap-3")}>
      <div className="flex shrink-0 items-center gap-2">
        <IconSearchField
          inputRef={input}
          {...search.inputProps}
          value={query}
          onChange={event => onQueryChange(event.target.value)}
          onClear={clear}
          aria-label={label}
          placeholder={tools ? t("settings.mcp.searchToolsPlaceholder", "Search tools") : label}
          className="h-9 text-ui"
        />
        {tools && props.refresh}
      </div>
      <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", !tools && APPS_DIALOG_CARD_CLASS)}>
        <div className={cn("flex shrink-0 flex-wrap items-center justify-between gap-x-2 border-b border-border/55",
          tools ? "min-h-10" : "bg-foreground/[0.02] px-3.5 py-2")}>
          <div className="flex min-w-0 items-center gap-2">
            {!tools && <span aria-hidden className={cn(dot, enabled ? active : inactive)} />}
            <span className="truncate text-ui-label tabular-nums text-muted-foreground">
              <RollingNumber value={countLabel} numericValue={count} />
            </span>
            {term && (
              <span className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground dark:bg-white/[0.08]">
                <RollingNumber value={`${matches.length} / ${entries.length}`} numericValue={matches.length} />
              </span>
            )}
          </div>
          {tools && props.actions}
        </div>
        <SearchSummary query={search.query} pending={search.pending || (tools && props.refreshing)} count={matches.length} />
        <div className={cn("flex-1", tools ? [fadingPanelListClassName, "scroll-pb-4 space-y-0"] : "min-h-0 overflow-y-auto overscroll-contain")}>
          <Scrollbar compact />
          {matches.length ? (
            <ul>
              {matches.map(({ name, description }) => tools ? (
                <ToolRow key={`${term}:${name}`} title={props.displayName(name)} query={term}
                  description={description.trim()} checked={props.selected.has(name)}
                  disabled={props.disabled} onToggle={() => props.toggle(name)} />
              ) : (
                <li key={name} className="flex min-h-11 items-start gap-2.5 border-b border-border/45 px-3.5 py-2.5 last:border-0">
                  <span aria-hidden className={cn(dot, "mt-[7px]", enabled ? active : inactive)} />
                  <div className="min-w-0 flex-1">
                    <code title={name} className={cn("block truncate select-text font-mono text-ui", enabled ? "font-medium" : "text-muted-foreground")}>
                      <SearchMark text={name} query={search.query} />
                    </code>
                    {description && (
                      <p title={description} className="mt-0.5 line-clamp-2 text-caption text-muted-foreground">
                        <SearchMark text={description} query={search.query} />
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-12 text-center">
              <div className="grid h-9 w-9 place-items-center rounded-full bg-foreground/[0.05] text-muted-foreground dark:bg-white/[0.07]">
                <Search className="h-4 w-4" aria-hidden />
              </div>
              <p className="text-[13px] text-muted-foreground">
                {tools ? t("settings.mcp.noMatchingTools", "No tools match this search")
                  : t("settings.apps.noMatchingPluginSkills", "No skills match this search")}
              </p>
              {query && (
                <Button type="button" size="sm" variant="ghost" onClick={clear} className="h-8 rounded-full px-3 text-[12.5px] font-medium">
                  {t("common.clearSearch", "Clear search")}
                </Button>
              )}
            </div>
          )}
          {tools && <div aria-hidden ref={listEnd} />}
        </div>
      </div>
    </div>
  );
}
