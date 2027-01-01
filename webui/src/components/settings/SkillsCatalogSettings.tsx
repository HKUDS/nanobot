import { useCallback, useEffect, useRef, useState, type ComponentProps, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { CircleAlert, ListFilter } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Scrollbar } from "@/components/ui/scrollbar";
import { SearchMark, SearchSummary } from "@/components/ui/search";
import { LocalToastViewport, PersistentToast, useToast } from "@/components/ui/toast";
import { fetchSharedSkills } from "@/lib/api";
import { hasAnyOverlayMounted } from "@/lib/dom-overlays";
import { requestSkillsRefresh } from "@/lib/skill-events";
import type { MarketplaceProvider, SkillSummary } from "@/lib/types";
import { cn } from "@/lib/utils";
import { projectNameFromPath } from "@/lib/workspace";
import { useClient } from "@/providers/ClientProvider";
import { CatalogAnimatedBody, CatalogControls, CatalogFilter, CatalogToolbar } from "./shared/CatalogToolbar";
import { CatalogSkeleton } from "./shared/CatalogSkeleton";
import { MarketplaceProviderFilter, SkillsMarketplace } from "./SkillsMarketplace";
import { SkillError, watchSkillRequest } from "./SkillsShared";
import { SkillReader, type SkillChange } from "./SkillReader";

export function useSkillsCatalogSearch() {
  const { t } = useTranslation();
  const [view, setView] = useState<"installed" | "discover">("installed");
  const installed = useState("");
  const discover = useState("");
  const [value, setQuery] = view === "installed" ? installed : discover;
  return { view, setView, clear: () => setQuery(""), search: {
    value,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => setQuery(event.target.value),
    placeholder: t(view === "installed" ? "settings.skills.searchInstalled" : "settings.skills.marketplaceSearchPlaceholder"),
  } };
}

type SkillsCatalogProps = {
  skills: SkillSummary[];
  projectPath?: string;
  sessionKey?: string;
  loading?: boolean;
  error?: boolean;
};

export function SkillsCatalogSettings(props: SkillsCatalogProps) {
  const searchState = useSkillsCatalogSearch();
  const inputRef = useRef<HTMLInputElement>(null);
  return <SkillsCatalogPage {...props}
    searchState={searchState} searchRef={inputRef}
    toolbarSearch={{
      ...searchState.search,
      inputRef,
      onClear: () => { searchState.clear(); inputRef.current?.focus(); },
    }} />;
}

function skillKey(skill: SkillSummary) {
  return `${skill.source}:${skill.name}`;
}

type CatalogPageProps = SkillsCatalogProps & {
  searchState: ReturnType<typeof useSkillsCatalogSearch>;
  searchRef: RefObject<HTMLInputElement>;
  searchPending?: boolean;
  toolbarSearch?: ComponentProps<typeof CatalogToolbar>["search"];
};

export function SkillsCatalogPage(props: CatalogPageProps) {
  const { projectPath, sessionKey } = props;
  const scope = projectPath ? new URLSearchParams({
    project_path: projectPath, ...(sessionKey && { session_key: sessionKey }),
  }).toString() : "";
  return <SkillsCatalog key={scope} {...props} scope={scope} />;
}

type Status = "enabled" | "disabled" | "setup";
function status(skill: SkillSummary): Status {
  return skill.enabled === false ? "disabled" : skill.available ? "enabled" : "setup";
}

function SkillsCatalog({
  skills: installed, loading = false, error = false, scope, projectPath, searchState, searchRef, searchPending = false, toolbarSearch,
}: CatalogPageProps & { scope: string }) {
  const { t } = useTranslation();
  const { getToken } = useClient();
  const [shared, setShared] = useState<SkillSummary[]>([]);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!scope || loading || error) return;
    setFailed(false);
    return watchSkillRequest(fetchSharedSkills(getToken(), scope), payload => setShared(payload.skills), {
      failed: () => setFailed(true),
    });
  }, [getToken, scope, installed, loading, error, retry]);
  const showToast = useToast();
  const [fallbackActionError, setFallbackActionError] = useState("");
  const reportActionError = useCallback((message: string) => {
    if (showToast) showToast({ tone: "error", message });
    else setFallbackActionError(message);
  }, [showToast]);
  const { view, setView, search } = searchState;
  const [selected, select] = useState("");
  const [drawer, setDrawer] = useState<SkillSummary | null>(null);
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const catalog = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(false);
  const [installingSkill, setInstallingSkill] = useState("");
  const [marketplaceProvider, setMarketplaceProvider] = useState<MarketplaceProvider>("all");
  const [filter, setFilter] = useState("all");
  const [pending, setPending] = useState<Record<string, SkillChange>>({});
  const patchSkill = (key: string, change?: SkillChange) => setPending(previous => {
    const next = { ...previous };
    if (change === undefined) delete next[key];
    else next[key] = change;
    return next;
  });

  const query = search.value.trim().toLowerCase();
  const skills: SkillSummary[] = [];
  const groups: Record<string, { label: string; skills: SkillSummary[] }> = {
    project: { label: t("settings.skills.projectGroup"), skills: [] },
    workspace: { label: t("settings.skills.customGroup"), skills: [] },
    shared: { label: t("settings.skills.sharedGroup"), skills: [] },
    builtin: { label: t("settings.skills.builtinGroup"), skills: [] },
    other: { label: t("settings.skills.otherGroup"), skills: [] },
  };
  const counts = { enabled: 0, disabled: 0, setup: 0 };
  for (const original of view === "installed" ? installed.concat(shared) : installed) {
    const change = pending[skillKey(original)];
    if (change === "remove") continue;
    const skill = typeof change === "boolean" ? { ...original, enabled: change } : original;
    skills.push(skill);
    if (view !== "installed") continue;
    const state = status(skill);
    counts[state]++;
    if (filter !== "all" && filter !== state) continue;
    if (query && !skill.name.toLowerCase().includes(query) && !skill.description.toLowerCase().includes(query)) continue;
    groups[Object.hasOwn(groups, skill.source) ? skill.source : "other"].skills.push(skill);
  }
  const matches = Object.values(groups).flatMap(group => group.skills);
  const active = split ? matches.find(skill => skillKey(skill) === selected) ?? matches[0] : drawer;
  const options = {
    all: t("settings.skills.filterAll"), enabled: t("settings.skills.filterEnabled"),
    disabled: t("settings.skills.filterDisabled"), setup: t("settings.skills.statusNeedsSetup"),
  };

  // The available width can be smaller than the window in a split workspace.
  useEffect(() => {
    const node = catalog.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      const wide = entry.contentRect.width >= 760;
      setSplit(wide);
      if (wide) { setOpen(false); setDrawer(null); }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [view]);

  useEffect(() => {
    if (!split || view !== "installed") return;
    function navigate(event: KeyboardEvent) {
      const input = searchRef.current;
      const target = event.target;
      if (!input || !(target instanceof HTMLElement) || event.defaultPrevented || event.isComposing
        || event.metaKey || event.ctrlKey || event.altKey || hasAnyOverlayMounted()) return;
      const searching = target === input;
      if (!searching && (target.isContentEditable || target.matches("input, textarea, select"))) return;
      if (event.key === "/" && !searching) {
        event.preventDefault();
        input.focus();
        input.select();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const rows = Array.from(catalog.current?.querySelectorAll<HTMLButtonElement>("[data-skill-row]") ?? []);
      if (!rows.length || (!searching && target !== document.body && !rows.includes(target as HTMLButtonElement))) return;
      event.preventDefault();
      const index = rows.findIndex(row => row.ariaCurrent === "true");
      const next = searching ? 0 : Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
      rows[next].focus();
      rows[next].click();
    }
    document.addEventListener("keydown", navigate);
    return () => document.removeEventListener("keydown", navigate);
  }, [split, view, searchRef]);

  const reader = active && <SkillReader key={skillKey(active)} skill={active} scope={scope} drawer={!split}
    preview={pending[skillKey(active)]} patchSkill={change => patchSkill(skillKey(active), change)}
    onReportError={reportActionError} onDeleted={() => setOpen(false)}
    onClosed={() => {
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
      else searchRef.current?.focus({ preventScroll: true });
      setDrawer(null);
    }} />;
  return (
    <div className="catalog-section">
      <CatalogToolbar search={toolbarSearch}>
        <CatalogControls>
          <CatalogFilter label={t("settings.skills.views")} value={view} onChange={setView}
            options={[
              { value: "installed", label: t("settings.skills.installedTab") },
              { value: "discover", label: t("settings.skills.discoverTab") },
            ]} />
          {view === "installed" ? (
            <DropdownMenu>
              <DropdownMenuTrigger aria-label={t("settings.apps.statusFilter")} className="touch-target settings-hover flex min-h-9 min-w-9 items-center justify-center gap-1 rounded-control px-2 text-muted-foreground">
                <ListFilter className="size-4" aria-hidden />
                {filter !== "all" && <span>{options[filter as keyof typeof options]}</span>}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                <DropdownMenuRadioGroup value={filter} onValueChange={setFilter}>
                  {Object.entries(options).map(([id, label]) => (
                    <DropdownMenuRadioItem key={id} value={id}>{label}
                      <span className="ms-auto ps-3 text-caption tabular-nums text-muted-foreground">{loading || error ? "-" : id === "all" ? skills.length : counts[id as Status]}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : <MarketplaceProviderFilter value={marketplaceProvider} onChange={setMarketplaceProvider} />}
        </CatalogControls>
      </CatalogToolbar>
      <CatalogAnimatedBody>
        {view === "installed" ? (
          <div ref={catalog} className="skill-browser" data-split={split}>
            <section className="min-h-0 overflow-y-auto overscroll-contain pt-3">
              <Scrollbar />
              <SearchSummary query={query} count={matches.length} pending={searchPending} />
              {loading ? (
                <CatalogSkeleton label={t("settings.skills.loading")} layout="skills" />
              ) : error ? (
                <div className="space-y-3 px-4 py-8 text-center text-sm">
                  <p role="alert" className="text-destructive">{t("settings.skills.catalogLoadFailed")}</p>
                  <Button type="button" variant="outline" size="sm" onClick={requestSkillsRefresh}>{t("settings.skills.retry")}</Button>
                </div>
              ) : matches.length ? (
                <div className="space-y-3 px-3 pb-3 pt-2">
                  {Object.entries(groups).map(([key, group]) => group.skills.length ? (
                    <section key={key} className="space-y-1">
                      <div className="flex items-center gap-2 px-2 py-1.5">
                        <h2 className="text-[13px] font-medium leading-5 text-muted-foreground">{group.label}</h2>
                        <span className="text-[12px] leading-5 tabular-nums text-muted-foreground">{group.skills.length}</span>
                        {key === "project" && projectPath && (
                          <span className="ms-auto truncate text-[12px] text-muted-foreground" dir="auto">{projectNameFromPath(projectPath)}</span>
                        )}
                      </div>
                      {group.skills.map(skill => (
                        <button key={skillKey(skill)} type="button" data-skill-row="" aria-current={split && active === skill ? "true" : undefined}
                          aria-label={t("settings.skills.openDetails", { name: skill.name })}
                          onClick={event => {
                            select(skillKey(skill));
                            if (!split) { opener.current = event.currentTarget; setDrawer(skill); setOpen(true); }
                          }}
                          className={cn("settings-hover flex w-full min-w-0 items-center gap-3 rounded-control px-2 py-2 text-start transition-colors duration-150",
                            "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", split && active === skill && "bg-foreground/[0.07]")}>
                          <div className="min-w-0 flex-1">
                            <h3 className="truncate text-[14px] font-semibold leading-5"><SearchMark text={skill.name} query={query} /></h3>
                            <p className="mt-0.5 truncate text-[12px] leading-5 text-muted-foreground"><SearchMark text={skill.description} query={query} /></p>
                          </div>
                          <SkillStatus skill={skill} />
                        </button>
                      ))}
                    </section>
                  ) : null)}
                </div>
              ) : (
                <div className="px-3 py-12 text-center text-sm text-muted-foreground">
                  <p>{t(skills.length ? "settings.skills.noMatching" : "settings.skills.empty")}</p>
                  {skills.length > 0 && <Button variant="ghost" className="mt-3" onClick={() => { searchState.clear(); setFilter("all"); }}>{t("common.clearFilter")}</Button>}
                </div>
              )}
            </section>
            {split && !loading && !error && reader}
            {!split && <Dialog open={open} onOpenChange={setOpen}>{reader}</Dialog>}
          </div>
        ) : <SkillsMarketplace query={search.value} provider={marketplaceProvider} installedSkills={skills} installing={installingSkill} onInstallingChange={setInstallingSkill} />}
      </CatalogAnimatedBody>
      {failed && view === "installed" && (
        <LocalToastViewport surface="catalog">
          <PersistentToast tone="error" message={t("settings.skills.catalogLoadFailed")}
            action={{ label: t("settings.skills.retry"), run: () => setRetry(value => value + 1) }}
            secondaryAction={{ label: t("common.dismiss"), run: () => setFailed(false) }} />
        </LocalToastViewport>
      )}
      <SkillError message={fallbackActionError} onDismiss={() => setFallbackActionError("")} />
    </div>
  );
}

function SkillStatus({ skill }: { skill: SkillSummary }) {
  const { t } = useTranslation();
  const state = status(skill);
  const label = t(state === "disabled" ? "settings.skills.statusDisabled" : state === "setup" ? "settings.skills.statusNeedsSetup" : "settings.skills.statusEnabled");
  return <span title={state === "setup" ? skill.unavailable_reason : label}
    className="inline-flex shrink-0 items-center gap-1.5 text-caption text-muted-foreground">
    {state === "setup" ? <CircleAlert aria-hidden className="size-3.5 text-[color:var(--inline-token-highlight)]" /> : (
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", state === "enabled" ? "bg-content-link" : "border border-current")} />
    )}
    {state === "enabled" ? <span className="sr-only">{label}</span> : label}
  </span>;
}
