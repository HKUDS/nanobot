import { useCallback, useEffect, useId, useRef, useState, type ComponentProps } from "react";
import type { TFunction } from "i18next";
import { Check, CircleAlert, KeyRound, PowerOff, RefreshCw, Terminal, Trash2 } from "@/icons";
import { useTranslation } from "react-i18next";

import { SkillConfirmation, SkillError, watchSkillRequest } from "./SkillsShared";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { AnimatedPresencePanel, BlurMorph, MorphCopyIcon } from "@/components/ui/motion-primitives";
import { SearchMark, SearchSummary } from "@/components/ui/search";
import { ExpandableText } from "@/components/ui/expandable-text";
import { CatalogAnimatedBody, CatalogControls, CatalogFilter, CatalogToolbar } from "@/components/settings/shared/CatalogToolbar";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { MarketplaceProviderFilter, SkillsMarketplace } from "@/components/settings/SkillsMarketplace";
import { CatalogSkeleton } from "@/components/settings/shared/CatalogSkeleton";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { Input } from "@/components/ui/input";
import { LocalToastViewport, PersistentToast, useToast } from "@/components/ui/toast";
import { ToggleButton, ToggleButtonSkeleton } from "@/components/ui/toggle-button";
import { deleteSkill, fetchSharedSkills, fetchSkillDetail, updateSkillEnabled } from "@/lib/api";
import { projectNameFromPath } from "@/lib/workspace";
import { notifySkillsChanged, requestSkillsRefresh } from "@/lib/skill-events";
import type { MarketplaceProvider, SkillDetail, SkillSummary } from "@/lib/types";
import { Scrollbar } from "@/components/ui/scrollbar";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";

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
    searchState={searchState}
    toolbarSearch={{
      ...searchState.search,
      inputRef,
      onClear: () => { searchState.clear(); inputRef.current?.focus(); },
    }} />;
}

type SkillChange = boolean | "remove";
type SkillFilter = "all" | "enabled" | "disabled";

function skillKey(skill: SkillSummary) {
  return `${skill.source}:${skill.name}`;
}

type CatalogPageProps = SkillsCatalogProps & {
  searchState: ReturnType<typeof useSkillsCatalogSearch>;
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

function SkillsCatalog({
  skills: installed, loading = false, error = false, scope, projectPath, searchState, searchPending = false, toolbarSearch,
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
  const [selectedSkill, setSelectedSkill] = useState<SkillSummary | null>(null);
  const [installingSkill, setInstallingSkill] = useState("");
  const [marketplaceProvider, setMarketplaceProvider] = useState<MarketplaceProvider>("all");
  const [installedFilter, setInstalledFilter] = useState<SkillFilter>("all");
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
    workspace: { label: t("settings.skills.customGroup", { defaultValue: "Custom" }), skills: [] },
    shared: { label: t("settings.skills.sharedGroup"), skills: [] },
    builtin: { label: t("settings.skills.builtinGroup", { defaultValue: "Built-in" }), skills: [] },
    other: { label: t("settings.skills.otherGroup", { defaultValue: "Other" }), skills: [] },
  };
  let disabledCount = 0;
  let matchCount = 0;
  for (const original of view === "installed" ? installed.concat(shared) : installed) {
    const change = pending[skillKey(original)];
    if (change === "remove") continue;
    const skill = typeof change === "boolean" ? { ...original, enabled: change } : original;
    skills.push(skill);
    if (view !== "installed") continue;
    const status = skill.enabled === false ? "disabled" : "enabled";
    if (status === "disabled") disabledCount++;
    if (installedFilter !== "all" && status !== installedFilter) continue;
    if (query && !skill.name.toLowerCase().includes(query) && !skill.description.toLowerCase().includes(query)) continue;
    const { source } = skill;
    groups[Object.hasOwn(groups, source) ? source : "other"].skills.push(skill);
    matchCount++;
  }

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
            <CatalogFilter label={t("settings.apps.statusFilter")} value={installedFilter} onChange={setInstalledFilter}
              options={([
                ["all", t("settings.skills.filterAll"), skills.length],
                ["enabled", t("settings.skills.filterEnabled"), skills.length - disabledCount],
                ["disabled", t("settings.skills.filterDisabled"), disabledCount],
              ] as const).map(([value, label, count]) => ({
                value,
                label: <><span>{label}</span><span className="tabular-nums opacity-65">{loading || error ? "-" : count}</span></>,
              }))} />
          ) : <MarketplaceProviderFilter value={marketplaceProvider} onChange={setMarketplaceProvider} />}
        </CatalogControls>
      </CatalogToolbar>
      <CatalogAnimatedBody>
        <BlurMorph contentKey={view} variant="block">
          {view === "installed" ? (
            <section className="overflow-hidden rounded-panel bg-settings-surface pt-3">
              <SearchSummary query={query} count={matchCount} pending={loading || error || searchPending} />
              {loading ? (
                <CatalogSkeleton label={t("settings.skills.loading")} layout="skills" />
              ) : error ? (
                <div className="space-y-3 px-4 py-8 text-center text-sm">
                  <p role="alert" className="text-destructive">{t("settings.skills.catalogLoadFailed")}</p>
                  <Button type="button" variant="outline" size="sm" onClick={requestSkillsRefresh}>
                    {t("settings.skills.retry")}
                  </Button>
                </div>
              ) : matchCount ? (
                <div className="space-y-5 px-3 pb-3 pt-2 sm:px-4">
                  {Object.entries(groups).map(([key, group]) => group.skills.length ? (
                    <section key={key} className="space-y-1">
                      <div className="flex items-center gap-2 px-2 py-1.5">
                        <h2 className="text-[13px] font-medium leading-5 text-muted-foreground">{group.label}</h2>
                        <span className="text-[12px] leading-5 tabular-nums text-muted-foreground">{group.skills.length}</span>
                        {key === "project" && projectPath && (
                          <span className="ms-auto truncate text-[12px] text-muted-foreground" dir="auto">{projectNameFromPath(projectPath)}</span>
                        )}
                      </div>
                      <div className="space-y-1">
                        {group.skills.map((skill) => (
                          <SkillCatalogRow key={skillKey(skill)} skill={skill} query={query} onSelect={setSelectedSkill} />
                        ))}
                      </div>
                    </section>
                  ) : null)}
                </div>
              ) : (
                <div className="px-3 py-12 text-center text-sm text-muted-foreground">
                  <p>{t(skills.length ? "settings.skills.noMatching" : "settings.skills.empty")}</p>
                  <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                    {installedFilter !== "all" && <Button variant="ghost" onClick={() => setInstalledFilter("all")}>{t("common.clearFilter")}</Button>}
                    <Button variant="ghost" onClick={() => setView("discover")}>{t("settings.skills.discoverTab")}</Button>
                  </div>
                </div>
              )}
            </section>
          ) : (
            <SkillsMarketplace
              query={search.value}
              provider={marketplaceProvider}
              installedSkills={skills}
              installing={installingSkill}
              onInstallingChange={setInstallingSkill}
            />
          )}
        </BlurMorph>
      </CatalogAnimatedBody>

      {failed && view === "installed" && (
        <LocalToastViewport surface="catalog">
          <PersistentToast tone="error" message={t("settings.skills.catalogLoadFailed")}
            action={{ label: t("settings.skills.retry"), run: () => setRetry(value => value + 1) }}
            secondaryAction={{ label: t("common.dismiss"), run: () => setFailed(false) }} />
        </LocalToastViewport>
      )}
      <SkillError message={fallbackActionError} onDismiss={() => setFallbackActionError("")} />
      {selectedSkill && (
        <SkillDetailSheet
          key={skillKey(selectedSkill)}
          skill={selectedSkill}
          scope={scope}
          preview={pending[skillKey(selectedSkill)]}
          patchSkill={change => patchSkill(skillKey(selectedSkill), change)}
          onReportError={reportActionError}
          onClose={() => setSelectedSkill(current => current === selectedSkill ? null : current)}
        />
      )}
    </div>
  );
}

const tones = {
  muted: { Icon: PowerOff, background: "bg-muted", color: "text-muted-foreground" },
  success: { Icon: Check, background: "bg-emerald-500/10", color: "text-emerald-700 dark:text-emerald-300" },
  warning: { Icon: CircleAlert, background: "bg-amber-500/10", color: "text-amber-700 dark:text-amber-300" },
};

function skillStatus(t: TFunction, enabled: boolean, available: boolean) {
  if (!enabled) return { tone: "muted", label: t("settings.skills.statusDisabled", { defaultValue: "Disabled" }) } as const;
  if (available) return { tone: "success", label: t("settings.skills.statusEnabled", { defaultValue: "Enabled" }) } as const;
  return { tone: "warning", label: t("settings.skills.statusNeedsSetup", { defaultValue: "Needs setup" }) } as const;
}

function SkillCatalogRow({ skill, query, onSelect }: {
  skill: SkillSummary;
  query: string;
  onSelect: (skill: SkillSummary) => void;
}) {
  const { t } = useTranslation();
  const { tone, label } = skillStatus(t, skill.enabled !== false, skill.available);
  const { Icon, color } = tones[tone];
  const needsSetup = tone === "warning";
  return (
    <button
      type="button"
      aria-label={t("settings.skills.openDetails", { name: skill.name, defaultValue: "Open details for {{name}}" })}
      onClick={() => onSelect(skill)}
      className={cn(
        "group flex w-full min-w-0 items-center gap-3 rounded-control px-2 py-3 text-left",
        "transition-colors duration-150",
        "settings-hover",
        "focus-visible:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        tone === "muted" && "opacity-60",
      )}
    >
      <span
        className={cn(
          "h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground/30 transition-colors duration-150",
          "group-hover:bg-foreground/55 group-focus-visible:bg-foreground/55",
        )}
        aria-hidden
      />
      <div className="min-w-0 flex-1">
        <h3 className="truncate text-[14px] font-semibold leading-5 text-foreground">
          <SearchMark text={skill.name} query={query} />
        </h3>
        <p className="mt-0.5 line-clamp-1 text-[12px] leading-5 text-muted-foreground transition-colors duration-150 group-hover:text-foreground/65">
          <SearchMark text={skill.description} query={query} />
        </p>
      </div>
      <span
        title={needsSetup ? skill.unavailable_reason : undefined}
        className={cn(
          needsSetup
            ? "inline-flex shrink-0 items-center justify-end gap-1 whitespace-nowrap text-[11px] font-medium sm:w-[92px]"
            : "hidden w-[92px] shrink-0 items-center justify-end gap-1 text-[11px] font-medium sm:inline-flex",
          color,
        )}
      >
        <Icon className="h-3.5 w-3.5" aria-hidden />
        {label}
      </span>
    </button>
  );
}

function SkillPill({ label, tone = "muted" }: { label: string; tone?: keyof typeof tones }) {
  const { background, color } = tones[tone];
  return (
    <span className={cn(
      "inline-flex max-w-full items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors duration-200",
      background, color,
    )}>
      <BlurMorph contentKey={`${tone}:${label}`} inline>{label}</BlurMorph>
    </span>
  );
}

const toggleRow = "flex min-h-16 items-center justify-between gap-3 border-y border-border/45 px-1 py-3.5";

function SkillDetailSheet({ skill, scope, preview, patchSkill, onReportError, onClose }: {
  skill: SkillSummary;
  scope: string;
  preview?: SkillChange;
  patchSkill: (change?: SkillChange) => void;
  onReportError: (message: string) => void;
  onClose: () => void;
}) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const confirmInput = useRef<HTMLInputElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = () => setRefreshKey((value) => value + 1);
  const [descriptionExpanded, setDescriptionExpanded] = useState(false);
  const descriptionId = useId();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    setLoading(true);
    setLoadFailed(false);
    setDeleteOpen(false);
    setDescriptionExpanded(false);
    return watchSkillRequest(fetchSkillDetail(getToken(), skill.name, skill.source, scope), setDetail, {
      failed: () => setLoadFailed(true),
      finished: () => setLoading(false),
    });
  }, [getToken, refreshKey, skill, scope]);

  const active = detail ?? skill;
  const { name, source, description } = active;
  const enabled = typeof preview === "boolean" ? preview : active.enabled !== false;
  const external = source === "project" || source === "shared";
  const deletable = !external && (active.deletable ?? source === "workspace");
  const busy = loading || preview !== undefined;
  const canDelete = deleteOpen && deletable && !busy && confirmation === name;
  const sourceLabel = source === "workspace" ? t("settings.skills.sourceWorkspace", { defaultValue: "Custom" })
    : source === "project" ? t("settings.skills.sourceProject")
    : source === "shared" ? t("settings.skills.sourceShared")
    : source === "builtin" ? t("settings.skills.sourceBuiltin", { defaultValue: "Built-in" }) : source;
  const descriptionExpandable = description.length > 240;
  const body = detail ? "loaded" : loading ? "loading" : loadFailed ? "failed" : "loaded";
  const loadError = t("settings.skills.loadFailed", { defaultValue: "Could not load skill details." });
  const missing = detail && (detail.requirements.missing_bins.length || detail.requirements.missing_env.length);

  const applyChange = async (change: SkillChange) => {
    if (change === "remove") {
      if (!canDelete) return;
      setDeleteOpen(false);
    }
    patchSkill(change);
    try {
      const payload = change === "remove"
        ? await deleteSkill(client, name)
        : await updateSkillEnabled(client, name, change);
      notifySkillsChanged(payload);
      if (!mounted.current) return;
      if (change === "remove") {
        onClose();
      } else {
        const updated = payload.skills.find((item) => item.name === name);
        if (updated) setDetail(current => current ? { ...current, ...updated } : current);
      }
    } catch (reason) {
      onReportError(reason instanceof Error ? reason.message : change === "remove"
        ? t("settings.skills.deleteFailed", { defaultValue: "Could not delete this skill." })
        : t("settings.skills.updateFailed", { defaultValue: "Could not update this skill." }));
    } finally {
      patchSkill();
    }
  };

  return (
    <>
      <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
        <SheetContent
          side="right"
          closeButtonClassName={cn(
            "right-2 top-2 inline-flex h-10 w-10 items-center justify-center rounded-full opacity-100",
            "text-muted-foreground transition-colors settings-hover hover:text-foreground",
            "sm:right-3 sm:top-3",
          )}
          className={cn(
            "w-[calc(100vw-1rem)] max-w-none gap-0 p-0",
            "sm:w-[min(34rem,calc(100vw-1rem))] sm:max-w-none",
          )}
        >
          {loadFailed ? (
            <LocalToastViewport surface="catalog">
              <PersistentToast
                tone="error"
                message={loadError}
                action={{ label: t("settings.skills.retry"), run: refresh }}
                secondaryAction={detail ? { label: t("common.dismiss"), run: () => setLoadFailed(false) } : undefined}
              />
            </LocalToastViewport>
          ) : null}
          <div
            className={cn(
              "min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5 sm:py-5",
              "pb-[max(1rem,env(safe-area-inset-bottom))]",
            )}
          >
            <Scrollbar />
            <div className="flex items-start gap-3 pr-8">
              <div className="min-w-0 flex-1">
                <SheetTitle className="truncate text-[19px] font-semibold sm:text-[20px]">{name}</SheetTitle>
                <SheetDescription className="sr-only">
                  {t("settings.skills.detailDescription", { name, defaultValue: "Details for {{name}}." })}
                </SheetDescription>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px] text-muted-foreground">
                  <SkillPill label={sourceLabel} />
                  <SkillPill {...skillStatus(t, enabled, active.available)} />
                </div>
                <div className="mt-3">
                  <ExpandableText
                    id={descriptionId}
                    expanded={descriptionExpanded || !descriptionExpandable}
                    lines={5}
                    className="text-[13px] leading-5 text-muted-foreground"
                  >
                    {description}
                  </ExpandableText>
                </div>
                {descriptionExpandable ? (
                  <button
                    type="button"
                    aria-expanded={descriptionExpanded}
                    aria-controls={descriptionId}
                    onClick={() => setDescriptionExpanded((value) => !value)}
                    className="mt-1.5 min-h-8 rounded-full text-[12px] font-medium text-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {descriptionExpanded
                      ? t("settings.skills.showLess", { defaultValue: "Show less" })
                      : t("settings.skills.showMore", { defaultValue: "Show more" })}
                  </button>
                ) : null}
              </div>
            </div>

            <BlurMorph contentKey={body} variant="block">
              {body === "loading" ? (
                <div className="mt-6">
                  <SkeletonStatus label={t("settings.skills.loadingDetail", { defaultValue: "Loading skill details..." })} className="space-y-5">
                    {!external && <div data-skill-toggle-skeleton className={toggleRow}>
                      <div className="h-3 w-28 rounded bg-muted-foreground/20" /><ToggleButtonSkeleton />
                    </div>}
                    {!skill.available && enabled ? <div className="rounded-floating border border-border/45 p-4">
                      <div className="h-4 w-28 rounded bg-muted-foreground/20" /><div className="mt-3 h-3 w-4/5 rounded bg-muted-foreground/15" />
                      <div className="mt-3 h-9 w-24 rounded-full bg-muted-foreground/15" />
                    </div> : null}
                    <div data-skill-instructions-skeleton className="flex min-h-[70px] items-center justify-between rounded-floating border border-border/45 bg-muted/20 px-3 py-3">
                      <div className="h-3 w-32 rounded bg-muted-foreground/20" /><div className="h-2.5 w-12 rounded bg-muted-foreground/15" />
                    </div>
                  </SkeletonStatus>
                </div>
              ) : body === "failed" ? (
                <div className="mt-8 px-4 py-6 text-center text-sm text-muted-foreground">
                  <p>{loadError}</p>
                </div>
              ) : (
                <div className="mt-6 space-y-5">
                  {!external && <div className={toggleRow}>
                    <p className="text-[13px] font-medium text-foreground">
                      {t("settings.skills.enabledControl", { defaultValue: "Use this skill" })}
                    </p>
                    <ToggleButton
                      checked={enabled}
                      label={enabled
                        ? t("settings.skills.disableSkill", { name, defaultValue: "Disable {{name}}" })
                        : t("settings.skills.enableSkill", { name, defaultValue: "Enable {{name}}" })}
                      disabled={busy}
                      onChange={() => void applyChange(!enabled)}
                    />
                  </div>}

                  <AnimatedPresencePanel open={enabled && Boolean(missing)}>
                    {detail && (
                      <RequirementsSection detail={detail} checking={loading} onRefresh={refresh} onReportError={onReportError} />
                    )}
                  </AnimatedPresencePanel>

                  {detail ? <RawInstructionsBlock markdown={detail.raw_markdown} /> : null}

                  {deletable ? (
                    <div className="flex flex-col items-stretch gap-3 border-t border-border/45 pt-5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div>
                        <p className="text-[13px] font-medium text-foreground">
                          {t("settings.skills.deleteTitle", { defaultValue: "Delete skill" })}
                        </p>
                        <p className="mt-0.5 text-[12px] leading-5 text-muted-foreground">
                          {t("settings.skills.deleteDescription", { defaultValue: "Remove this skill from the current workspace." })}
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        ref={deleteButton}
                        onClick={() => { setConfirmation(""); setDeleteOpen(true); }}
                        className={cn(
                          "h-10 w-full shrink-0 rounded-full border-destructive/20 text-destructive",
                          "hover:bg-destructive/8 hover:text-destructive sm:h-9 sm:w-auto",
                        )}
                      >
                        <Trash2 className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                        {t("settings.skills.deleteAction", { defaultValue: "Delete" })}
                      </Button>
                    </div>
                  ) : null}
                </div>
              )}
            </BlurMorph>
          </div>
        </SheetContent>
      </Sheet>

      <SkillConfirmation
        kind="delete"
        name={name}
        description={t("settings.skills.deleteConfirmDescription", {
          defaultValue: "This removes the skill files from the current workspace. This action cannot be undone.",
        })}
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        initialFocus={confirmInput}
        trigger={deleteButton}
        disabled={!canDelete}
        onConfirm={() => void applyChange("remove")}
      >
        <label className="grid min-w-0 grid-cols-1 gap-2 text-ui">
          <span className="select-text [overflow-wrap:anywhere]">{t("settings.skills.deleteConfirmName", { name })}</span>
          <span className="relative">
            <Input ref={confirmInput} value={confirmation} onChange={(event) => setConfirmation(event.target.value)}
              className="min-w-0 pe-10 font-mono text-ui" autoComplete="off" autoCapitalize="none" spellCheck={false} />
            {canDelete && <Check aria-hidden className="pointer-events-none absolute end-3.5 top-1/2 size-4 -translate-y-1/2 text-emerald-700 dark:text-emerald-400" />}
          </span>
        </label>
      </SkillConfirmation>
    </>
  );
}

function RawInstructionsBlock({ markdown }: { markdown: string }) {
  const { t } = useTranslation();
  const instructions = useRef<HTMLPreElement>(null);
  return (
    <Disclosure
      className="rounded-floating border border-border/45 bg-muted/20 px-3 py-3"
      summaryClassName="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-sm text-[13px] font-medium text-foreground/90 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      summary={<>
        <span>{t("settings.skills.instructionsTitle", { defaultValue: "Skill instructions" })}</span>
        <code className="font-mono text-ui-label font-normal text-muted-foreground">SKILL.md</code>
      </>}
    >
      <div className="relative mt-3 overflow-hidden rounded-control border border-border/35 bg-background/70">
        <pre ref={instructions}
          className={cn(
            "max-h-[min(42vh,32rem)] overflow-auto overscroll-contain px-3.5 py-3 pr-4",
            "whitespace-pre-wrap break-words font-mono text-[12px] leading-[1.7] text-foreground/62",
          )}
        >
          {markdown || t("settings.skills.rawInstructionsEmpty", { defaultValue: "No skill file content available." })}
        </pre>
        <Scrollbar viewport={instructions} compact />
      </div>
    </Disclosure>
  );
}

function RequirementsSection({ detail, checking, onRefresh, onReportError }: {
  detail: SkillDetail;
  checking: boolean;
  onRefresh: () => void;
  onReportError: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null);
  const copyTimer = useRef<number>();
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const copyCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedCommand(command);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => {
        copyTimer.current = undefined;
        setCopiedCommand(current => current === command ? null : current);
      }, 2000);
    } catch {
      setCopiedCommand(null);
      onReportError(t("settings.channels.commandCopyFailed", { defaultValue: "Could not copy command." }));
    }
  };

  const { missing_bins, missing_env } = detail.requirements;
  const installOptions = detail.install_options ?? [];
  const requirements = [
    {
      key: "bins",
      Icon: Terminal,
      label: t("settings.skills.missingCommands", { defaultValue: "Missing command-line tools" }),
      items: installOptions.length ? [] : missing_bins,
    },
    {
      key: "env",
      Icon: KeyRound,
      label: t("settings.skills.missingEnvironment", { defaultValue: "Missing environment variables" }),
      items: missing_env,
    },
  ];

  return (
    <section className="rounded-floating border border-border/55 bg-muted/25 p-4">
      <div className="flex items-start gap-2.5">
        <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <h3 className="text-[13px] font-semibold text-foreground">
            {t("settings.skills.setupRequired", { defaultValue: "Setup required" })}
          </h3>
          <p className="mt-1 text-[12px] leading-5 text-muted-foreground">
            {t("settings.skills.setupDescription", {
              defaultValue: "Install the missing dependency on the machine running nanobot, then check again.",
            })}
          </p>
        </div>
      </div>

      <div className="mt-3 space-y-2">
        {installOptions.map(({ id, command, label }) => (
          <div key={`${id}:${command}`} className="flex min-w-0 items-center gap-2 rounded-control bg-background/80 px-3 py-2">
            <Terminal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11px] text-foreground/80">
              {command}
            </code>
            <button
              type="button"
              aria-label={t("settings.skills.copySetupCommand", { defaultValue: "Copy setup command" })}
              title={label}
              onClick={() => void copyCommand(command)}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-colors hover:text-foreground sm:h-7 sm:w-7"
            >
              <MorphCopyIcon copied={copiedCommand === command} className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
        {requirements.map(({ key, Icon, label, items }) => items.length ? (
          <div key={key} className="flex flex-wrap items-center gap-1.5 px-1 py-1 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <Icon className="h-3.5 w-3.5" aria-hidden />
              {label}
            </span>
            {items.map((item) => (
              <code key={item} className="rounded-full bg-background/80 px-2.5 py-0.5 font-mono text-ui-label text-foreground/70">
                {item}
              </code>
            ))}
          </div>
        ) : null)}
      </div>

      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onRefresh}
        className="mt-3 h-9 rounded-full bg-background/60 ps-3.5 pe-4 text-[11px]"
      >
        <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", checking && "animate-spin motion-reduce:animate-none")} aria-hidden />
        {t("settings.skills.checkAgain", { defaultValue: "Check again" })}
      </Button>
    </section>
  );
}
