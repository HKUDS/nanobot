import { useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, ExternalLink, Search, type IconComponent } from "@/icons";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogCloseButton, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph, RollingNumber, SlideSwap } from "@/components/ui/motion-primitives";
import { Scrollbar } from "@/components/ui/scrollbar";
import { IconSearchField, SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { LocalToastViewport } from "@/components/ui/toast";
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

export function AppsDialogHeader({
  icon, title, description, statusTone: tone, statusLabel, closeLabel, onClose, children,
}: DialogHeading & { closeLabel: string; onClose: () => void }) {
  return (
    <div className="shrink-0 border-b border-foreground/[0.07] px-5 pt-4 pb-3.5 dark:border-white/[0.08] sm:px-6">
      <div className="flex items-center gap-3">
        {icon ? <div className="shrink-0">{icon}</div> : null}
        <div className="min-w-0 flex-1">
          <DialogTitle className="truncate text-[16.5px] font-semibold leading-6 tracking-[-0.015em]">
            {title}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {description}
          </DialogDescription>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span className={cn(
            "inline-flex shrink-0 items-center gap-1.5 rounded-full ps-2.5 pe-3 py-1 text-[12px] font-medium ring-1 ring-inset transition-colors duration-200",
            tone === "success" && "bg-emerald-500/10 text-emerald-700 ring-emerald-500/20 dark:text-emerald-300 dark:ring-emerald-400/20",
            tone === "warning" && "bg-destructive/10 text-destructive ring-destructive/20",
            tone === "neutral" && "bg-foreground/[0.05] text-muted-foreground ring-foreground/[0.08] dark:bg-white/[0.07] dark:ring-white/[0.1]",
          )}>
            <span className={cn("h-1.5 w-1.5 rounded-full bg-current", tone === "neutral" && "opacity-55")} aria-hidden />
            <BlurMorph contentKey={`${tone}:${statusLabel}`} inline>{statusLabel}</BlurMorph>
          </span>
          <DialogCloseButton onClick={onClose} label={closeLabel} className="-me-2" />
        </div>
      </div>
      {children ? <div className="mt-3.5">{children}</div> : null}
    </div>
  );
}

export function AppsDialogTabBadge({ count, active }: { count: number; active: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "rounded-full px-1.5 py-0.5 text-[11px] font-medium leading-none tabular-nums transition-colors",
        active
          ? "bg-foreground/[0.08] text-foreground/80 dark:bg-white/[0.12] dark:text-foreground"
          : "bg-foreground/[0.06] text-muted-foreground dark:bg-white/[0.08]",
      )}
    >
      <RollingNumber value={count} />
    </span>
  );
}

export const APPS_DIALOG_FOOTER_CLASS =
  "flex shrink-0 items-center justify-between gap-3 border-t border-foreground/[0.07] bg-foreground/[0.025] px-5 py-3 dark:border-white/[0.08] dark:bg-white/[0.025] sm:px-6";

type AppsDialogProps<T extends string> = DialogHeading & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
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
      <DialogContent showCloseButton={false} className={cn(
        "flex w-[calc(100vw-2rem)] max-w-[42rem] flex-col gap-0 overflow-hidden p-0",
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
              itemClassName="flex-1 py-1.5 text-[13px] font-medium"
            />
          )}
        </AppsDialogHeader>
        <div
          role={hasTabs ? "tabpanel" : undefined}
          aria-label={hasTabs ? tabs[index].label : undefined}
          className={cn(
            "min-h-0 flex-1 px-5 sm:px-6",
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

export function AppConfirmation({ open, title, description, saving, onCancel, children }: Confirmation & {
  title: string;
  description: string;
  saving?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <AlertDialog open={open} onOpenChange={next => { if (!next && !saving) onCancel(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={saving}>{t("settings.actions.cancel", "Cancel")}</AlertDialogCancel>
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
    <AppConfirmation {...confirmation} title={title} description={description}>
      <AlertDialogAction className={buttonVariants({ variant: "destructive" })} onClick={onConfirm}>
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

export function InventoryPreview({ label, names, count, displayName, onViewAll }: {
  label: string;
  names: string[];
  count: number;
  displayName?: (name: string) => string;
  onViewAll?: () => void;
}) {
  const { t } = useTranslation();
  if (!names.length) return null;
  const title = <h3 className="text-[13px] font-semibold text-foreground">{label}</h3>;
  const extra = count - names.length;
  return (
    <section className={cn("rounded-floating bg-muted/45", onViewAll ? "px-4 py-3.5" : "p-4")}>
      {onViewAll ? (
        <div className="flex items-center justify-between gap-2">
          {title}
          <button type="button" onClick={onViewAll}
            className="group inline-flex items-center gap-1 rounded-full text-[12px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <span>{t("settings.apps.viewAllSkills", "View all")}</span>
            <ChevronRight className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none" aria-hidden />
          </button>
        </div>
      ) : title}
      <div className={cn(onViewAll ? "mt-2.5" : "mt-3", "flex flex-wrap gap-1.5")}>
        {names.map(name => (
          <code key={name} className="max-w-full truncate rounded-full bg-background px-3 py-1 text-[12.5px] text-foreground/75">
            {displayName ? displayName(name) : name}
          </code>
        ))}
        {extra > 0 && (onViewAll ? (
          <button type="button" onClick={onViewAll}
            className="rounded-full bg-background px-3 py-1 text-[12.5px] font-medium tabular-nums text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            +{extra}
          </button>
        ) : <span className="rounded-full bg-background px-3 py-1 text-[12.5px] text-muted-foreground">+{extra}</span>)}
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
  toggle: (name: string, label: string) => ReactNode;
});

export function AppsInventory(props: InventoryProps) {
  const { t } = useTranslation();
  const { entries, query, onQueryChange } = props;
  const tools = props.kind === "tools";
  const search = useSettledSearch(query);
  const input = useRef<HTMLInputElement>(null);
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
  const Description = tools ? "span" : "p";
  const Text = tools ? "span" : "div";
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex shrink-0 items-center gap-2">
        <IconSearchField
          inputRef={input}
          {...search.inputProps}
          value={query}
          onChange={event => onQueryChange(event.target.value)}
          onClear={clear}
          aria-label={label}
          placeholder={tools ? t("settings.mcp.searchToolsPlaceholder", "Search tools") : label}
          className="h-9 rounded-control border-foreground/[0.09] bg-background/85 text-[13px] transition-colors hover:border-foreground/15 focus-visible:border-foreground/25 dark:border-white/[0.1] dark:bg-background/45 dark:hover:border-white/[0.18]"
        />
        {tools && props.refresh}
      </div>
      <div className={cn(APPS_DIALOG_CARD_CLASS, "flex min-h-0 flex-1 flex-col overflow-hidden")}>
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-foreground/[0.06] bg-foreground/[0.02] px-3.5 py-2 dark:border-white/[0.07] dark:bg-white/[0.02]">
          <div className="flex min-w-0 items-center gap-2">
            <span aria-hidden className={cn(dot, enabled ? active : inactive)} />
            <span className="truncate text-[12.5px] font-medium tabular-nums text-muted-foreground">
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
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <Scrollbar compact />
          {matches.length ? matches.map(entry => {
            const { name } = entry;
            const title = tools ? props.displayName(name) : name;
            const description = tools ? entry.description.trim() : entry.description;
            const selected = tools ? props.selected.has(name) : enabled;
            const content = <>
              <span aria-hidden className={cn(
                dot, (!tools || description) && "mt-[7px]",
                selected ? active : tools ? "bg-foreground/15 dark:bg-white/15" : inactive,
              )} />
              <Text className="min-w-0 flex-1">
                <code title={title} className={cn(
                  "block truncate font-mono text-[13px] leading-5 tracking-[-0.01em]",
                  tools ? "transition-colors" : "select-text",
                  selected ? "font-medium text-foreground" : "font-normal text-muted-foreground",
                )}>
                  <SearchMark text={title} query={search.query} />
                </code>
                {description && (
                  <Description title={description} className={cn(
                    "mt-0.5 line-clamp-2 text-[12px] leading-[1.4]",
                    tools && "block transition-colors",
                    selected ? "text-muted-foreground" : tools ? "text-muted-foreground/70" : "text-muted-foreground/75",
                  )}>
                    <SearchMark text={description} query={search.query} />
                  </Description>
                )}
              </Text>
            </>;
            const row = "flex min-h-11 border-b border-foreground/[0.055] px-3.5 py-2.5 last:border-b-0 dark:border-white/[0.06]";
            return tools ? (
              <label key={name} className={cn(
                row, "group cursor-pointer items-center justify-between gap-3 transition-colors",
                "settings-hover has-focus-visible:ring-2 has-focus-visible:ring-inset has-focus-visible:ring-ring",
                props.disabled && "cursor-not-allowed opacity-70",
              )}>
                <span className={cn("flex min-w-0 flex-1 gap-2.5", description ? "items-start" : "items-center")}>
                  {content}
                </span>
                {props.toggle(name, title)}
              </label>
            ) : <div key={name} className={cn(row, "items-start gap-2.5")}>{content}</div>;
          }) : (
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
        </div>
      </div>
    </div>
  );
}
