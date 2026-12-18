import { useCallback, useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { TFunction } from "i18next";
import {
  Check,
  CircleAlert,
  KeyRound,
  PowerOff,
  RefreshCw,
  Terminal,
  Trash2,
} from "@/icons";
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
import { AnimatedPresencePanel, BlurMorph, MorphCopyIcon } from "@/components/ui/motion-primitives";
import { SearchMark, SearchSummary } from "@/components/ui/search";
import { ExpandableText } from "@/components/ui/expandable-text";
import { CatalogAnimatedBody, CatalogControls, CatalogFilter, CatalogToolbar } from "@/components/settings/shared/CatalogToolbar";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { MarketplaceProviderFilter, SkillsMarketplace } from "@/components/settings/SkillsMarketplace";
import { CatalogSkeleton } from "@/components/settings/shared/CatalogSkeleton";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { Input } from "@/components/ui/input";
import { LocalToastViewport, PersistentToast, ToastViewport, useToast } from "@/components/ui/toast";
import { ToggleButton, ToggleButtonSkeleton } from "@/components/ui/toggle-button";
import { deleteSkill, fetchSkillDetail, updateSkillEnabled } from "@/lib/api";
import { notifySkillsChanged, requestSkillsRefresh } from "@/lib/skill-events";
import type { MarketplaceProvider, SkillDetail, SkillSummary } from "@/lib/types";
import { Scrollbar } from "@/components/ui/scrollbar";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";

export function useSkillsCatalogSearch() {
  const { t } = useTranslation();
  const [view, setView] = useState<"installed" | "discover">("installed");
  const [installedQuery, setInstalledQuery] = useState("");
  const [marketplaceQuery, setMarketplaceQuery] = useState("");
  const clear = () => (view === "installed" ? setInstalledQuery : setMarketplaceQuery)("");
  return { view, setView, clear, search: {
    value: view === "installed" ? installedQuery : marketplaceQuery,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
      (view === "installed" ? setInstalledQuery : setMarketplaceQuery)(event.target.value),
    placeholder: t(view === "installed" ? "settings.skills.searchInstalled" : "settings.skills.marketplaceSearchPlaceholder"),
  } };
}

type SkillsCatalogProps = {
  skills: SkillSummary[];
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

export function SkillsCatalogPage({ skills: confirmedSkills, loading = false, error = false, searchState, searchPending = false, toolbarSearch, showSearch }: SkillsCatalogProps & {
  searchState: ReturnType<typeof useSkillsCatalogSearch>;
  searchPending?: boolean;
  toolbarSearch?: ComponentProps<typeof CatalogToolbar>["search"];
  showSearch?: boolean;
}) {
  const { t } = useTranslation();
  const showToast = useToast();
  const [fallbackActionError, setFallbackActionError] = useState("");
  const reportActionError = useCallback((message: string) => {
    if (showToast) showToast({ tone: "error", message });
    else setFallbackActionError(message);
  }, [showToast]);
  const { view, setView, search } = searchState;
  const [selectedSkill, setSelectedSkill] = useState<SkillSummary | null>(null);
  const [pending, setPending] = useState<Record<string, boolean | "remove">>({});
  const patchSkill = (name: string, change?: boolean | "remove") => setPending(previous => {
    const next = { ...previous };
    if (change === undefined) delete next[name];
    else next[name] = change;
    return next;
  });
  const skills = confirmedSkills.flatMap(skill => {
    const value = pending[skill.name];
    return value === "remove" ? [] : typeof value === "boolean" ? { ...skill, enabled: value } : skill;
  });
  const [installingSkill, setInstallingSkill] = useState("");
  const [marketplaceProvider, setMarketplaceProvider] = useState<MarketplaceProvider>("all");
  const [installedFilter, setInstalledFilter] = useState<"all" | "enabled" | "disabled">(
    "all",
  );
  const normalizedQuery = view === "installed" ? search.value.trim().toLowerCase() : "";
  const filteredSkills = skills.filter((skill) => {
    const enabled = skill.enabled !== false;
    if (installedFilter === "enabled" && !enabled) return false;
    if (installedFilter === "disabled" && enabled) return false;
    return (
      !normalizedQuery
      || skill.name.toLowerCase().includes(normalizedQuery)
      || skill.description.toLowerCase().includes(normalizedQuery)
    );
  });
  const groupedSkills = [
    {
      key: "workspace",
      label: t("settings.skills.customGroup", { defaultValue: "Custom" }),
      skills: filteredSkills.filter((skill) => skill.source === "workspace"),
    },
    {
      key: "builtin",
      label: t("settings.skills.builtinGroup", { defaultValue: "Built-in" }),
      skills: filteredSkills.filter((skill) => skill.source === "builtin"),
    },
    {
      key: "other",
      label: t("settings.skills.otherGroup", { defaultValue: "Other" }),
      skills: filteredSkills.filter(
        (skill) => skill.source !== "workspace" && skill.source !== "builtin",
      ),
    },
  ].filter((group) => group.skills.length);
  const disabledCount = skills.filter((skill) => skill.enabled === false).length;

  return (
    <div className="catalog-section">
      <CatalogToolbar search={toolbarSearch ?? (showSearch ? { ...search, onClear: searchState.clear } : undefined)}>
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
              <SearchSummary query={normalizedQuery} count={filteredSkills.length} pending={loading || error || searchPending} />
              {loading ? (
                <CatalogSkeleton label={t("settings.skills.loading")} layout="skills" />
              ) : error ? (
                <div className="space-y-3 px-4 py-8 text-center text-sm">
                  <p role="alert" className="text-destructive">{t("settings.skills.catalogLoadFailed")}</p>
                  <Button type="button" variant="outline" size="sm" onClick={requestSkillsRefresh}>
                    {t("settings.skills.retry")}
                  </Button>
                </div>
              ) : groupedSkills.length ? (
                <div className="space-y-5 px-3 pb-3 pt-2 sm:px-4">
                  {groupedSkills.map((group) => (
                    <section key={group.key} className="space-y-1">
                      <div className="flex items-center gap-2 px-2 py-1.5">
                        <h2 className="text-[13px] font-medium leading-5 text-muted-foreground">
                          {group.label}
                        </h2>
                        <span className="text-[12px] leading-5 tabular-nums text-muted-foreground">
                          {group.skills.length}
                        </span>
                      </div>
                      <div className="space-y-1">
                        {group.skills.map((skill) => (
                          <SkillCatalogRow
                            key={`${skill.source}:${skill.name}`}
                            skill={skill}
                            query={normalizedQuery}
                            onSelect={setSelectedSkill}
                          />
                        ))}
                      </div>
                    </section>
                  ))}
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

      {!showToast && fallbackActionError ? (
        <ToastViewport>
          <PersistentToast
            tone="error"
            message={fallbackActionError}
            secondaryAction={{ label: t("common.dismiss"), run: () => setFallbackActionError("") }}
          />
        </ToastViewport>
      ) : null}

      <SkillDetailSheet
        key={selectedSkill ? `${selectedSkill.source}:${selectedSkill.name}` : "closed"}
        skill={selectedSkill}
        preview={selectedSkill ? pending[selectedSkill.name] : undefined}
        patchSkill={patchSkill}
        onReportError={reportActionError}
        open={selectedSkill !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedSkill(current => current === selectedSkill ? null : current);
        }}
      />
    </div>
  );
}

function SkillCatalogRow({
  skill,
  query,
  onSelect,
}: {
  skill: SkillSummary;
  query: string;
  onSelect: (skill: SkillSummary) => void;
}) {
  const { t } = useTranslation();
  const enabled = skill.enabled !== false;
  const StatusIcon = !enabled ? PowerOff : skill.available ? Check : CircleAlert;
  const statusLabel = !enabled
    ? t("settings.skills.statusDisabled", { defaultValue: "Disabled" })
    : skill.available
      ? t("settings.skills.statusEnabled", { defaultValue: "Enabled" })
      : t("settings.skills.statusNeedsSetup", { defaultValue: "Needs setup" });

  return (
    <button
      type="button"
      aria-label={t("settings.skills.openDetails", {
        name: skill.name,
        defaultValue: "Open details for {{name}}",
      })}
      onClick={() => onSelect(skill)}
      className={cn(
        "group flex w-full min-w-0 items-center gap-3 rounded-control px-2 py-3 text-left",
        "transition-colors duration-150",
        "settings-hover",
        "focus-visible:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        !enabled && "opacity-60",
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
        title={enabled && !skill.available ? skill.unavailable_reason : undefined}
        className={cn(
          enabled && !skill.available
            ? "inline-flex shrink-0 items-center justify-end gap-1 whitespace-nowrap text-[11px] font-medium sm:w-[92px]"
            : "hidden w-[92px] shrink-0 items-center justify-end gap-1 text-[11px] font-medium sm:inline-flex",
          !enabled
            ? "text-muted-foreground"
            : skill.available
              ? "text-emerald-700 dark:text-emerald-300"
              : "text-amber-700 dark:text-amber-300",
        )}
      >
        <StatusIcon className="h-3.5 w-3.5" aria-hidden />
        {statusLabel}
      </span>
    </button>
  );
}

function SkillDetailSheet({
  skill,
  preview,
  patchSkill,
  onReportError,
  open,
  onOpenChange,
}: {
  skill: SkillSummary | null;
  preview?: boolean | "remove";
  patchSkill: (name: string, change?: boolean | "remove") => void;
  onReportError: (message: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [submitting, setActionBusy] = useState(false);
  const actionBusy = submitting || preview !== undefined;
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const confirmInput = useRef<HTMLInputElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const [refreshKey, setRefreshKey] = useState(0);
  const [descriptionExpanded, setDescriptionExpanded] = useState(false);
  const descriptionId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open || !skill) return;
    let cancelled = false;
    setLoading(true);
    setLoadFailed(false);
    setDeleteOpen(false);
    setDescriptionExpanded(false);
    fetchSkillDetail(getToken(), skill.name)
      .then((payload) => {
        if (!cancelled) setDetail(payload);
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [getToken, open, refreshKey, skill]);

  if (!skill) return null;

  const activeSkill = detail ?? skill;
  const enabled = typeof preview === "boolean" ? preview : activeSkill.enabled !== false;
  const deletable = activeSkill.deletable ?? activeSkill.source === "workspace";
  const sourceLabel = skillSourceLabel(activeSkill.source, t);
  const statusLabel = !enabled
    ? t("settings.skills.statusDisabled", { defaultValue: "Disabled" })
    : activeSkill.available
      ? t("settings.skills.statusEnabled", { defaultValue: "Enabled" })
      : t("settings.skills.statusNeedsSetup", { defaultValue: "Needs setup" });
  const descriptionExpandable = activeSkill.description.length > 240;

  const toggleEnabled = async () => {
    const targetName = activeSkill.name;
    const nextEnabled = !enabled;
    setActionBusy(true);
    patchSkill(targetName, nextEnabled);
    try {
      const payload = await updateSkillEnabled(client, targetName, nextEnabled);
      notifySkillsChanged(payload);
      const updated = payload.skills.find((item) => item.name === targetName);
      if (updated && mountedRef.current) {
        setDetail((current) => current ? { ...current, ...updated } : current);
      }
    } catch (reason) {
      onReportError(
        reason instanceof Error
          ? reason.message
          : t("settings.skills.updateFailed", {
              defaultValue: "Could not update this skill.",
            }),
      );
    } finally {
      patchSkill(targetName);
      if (mountedRef.current) setActionBusy(false);
    }
  };

  const canDelete = deleteOpen && deletable && !loading && !actionBusy && confirmation === activeSkill.name;
  const removeSkill = async () => {
    if (!canDelete) return;
    const targetName = activeSkill.name;
    setDeleteOpen(false);
    setActionBusy(true);
    patchSkill(targetName, "remove");
    try {
      const payload = await deleteSkill(client, targetName);
      notifySkillsChanged(payload);
      if (mountedRef.current) onOpenChange(false);
    } catch (reason) {
      onReportError(
        reason instanceof Error
          ? reason.message
          : t("settings.skills.deleteFailed", {
              defaultValue: "Could not delete this skill.",
            }),
      );
    } finally {
      patchSkill(targetName);
      if (mountedRef.current) setActionBusy(false);
    }
  };

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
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
                message={t("settings.skills.loadFailed", { defaultValue: "Could not load skill details." })}
                action={{ label: t("settings.skills.retry"), run: () => setRefreshKey((value) => value + 1) }}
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
                <SheetTitle className="truncate text-[19px] font-semibold sm:text-[20px]">
                  {activeSkill.name}
                </SheetTitle>
                <SheetDescription className="sr-only">
                  {t("settings.skills.detailDescription", {
                    name: activeSkill.name,
                    defaultValue: "Details for {{name}}.",
                  })}
                </SheetDescription>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px] text-muted-foreground">
                  <Pill>{sourceLabel}</Pill>
                  <Pill
                    tone={
                      !enabled
                        ? "muted"
                        : activeSkill.available
                          ? "success"
                          : "warning"
                    }
                  >
                    {statusLabel}
                  </Pill>
                </div>
                <div className="mt-3">
                  <ExpandableText
                    id={descriptionId}
                    expanded={descriptionExpanded || !descriptionExpandable}
                    lines={5}
                    className="text-[13px] leading-5 text-muted-foreground"
                  >
                    {activeSkill.description}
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

            <BlurMorph contentKey={loading && !detail ? "loading" : loadFailed && !detail ? "failed" : "loaded"} variant="block">
              {loading && !detail ? (
                <div className="mt-6">
                  <SkeletonStatus label={t("settings.skills.loadingDetail", { defaultValue: "Loading skill details..." })} className="space-y-5">
                    <div data-skill-toggle-skeleton className="flex min-h-16 items-center justify-between gap-3 border-y border-border/45 px-1 py-3.5">
                      <div className="h-3 w-28 rounded bg-muted-foreground/20" /><ToggleButtonSkeleton />
                    </div>
                    {!skill.available && enabled ? <div className="rounded-floating border border-border/45 p-4">
                      <div className="h-4 w-28 rounded bg-muted-foreground/20" /><div className="mt-3 h-3 w-4/5 rounded bg-muted-foreground/15" />
                      <div className="mt-3 h-9 w-24 rounded-full bg-muted-foreground/15" />
                    </div> : null}
                    <div data-skill-instructions-skeleton className="flex min-h-[70px] items-center justify-between rounded-floating border border-border/45 bg-muted/20 px-3 py-3">
                      <div className="h-3 w-32 rounded bg-muted-foreground/20" /><div className="h-2.5 w-12 rounded bg-muted-foreground/15" />
                    </div>
                  </SkeletonStatus>
                </div>
              ) : loadFailed && !detail ? (
                <div className="mt-8 px-4 py-6 text-center text-sm text-muted-foreground">
                  <p>{t("settings.skills.loadFailed", { defaultValue: "Could not load skill details." })}</p>
                </div>
              ) : (
                <div className="mt-6 space-y-5">
                  <div className="flex min-h-16 items-center justify-between gap-3 border-y border-border/45 px-1 py-3.5">
                    <p className="text-[13px] font-medium text-foreground">
                      {t("settings.skills.enabledControl", { defaultValue: "Use this skill" })}
                    </p>
                    <ToggleButton
                      checked={enabled}
                      label={
                        enabled
                          ? t("settings.skills.disableSkill", {
                              name: activeSkill.name,
                              defaultValue: "Disable {{name}}",
                            })
                          : t("settings.skills.enableSkill", {
                              name: activeSkill.name,
                              defaultValue: "Enable {{name}}",
                            })
                      }
                      disabled={actionBusy || loading}
                      onChange={() => void toggleEnabled()}
                    />
                  </div>

                  <AnimatedPresencePanel
                    open={Boolean(
                      detail
                      && enabled
                      && (detail.requirements.missing_bins.length > 0 || detail.requirements.missing_env.length > 0),
                    )}
                  >
                    {detail ? (
                      <RequirementsSection
                        detail={detail}
                        checking={loading}
                        onRefresh={() => setRefreshKey((value) => value + 1)}
                        onReportError={onReportError}
                      />
                    ) : null}
                  </AnimatedPresencePanel>

                  {detail ? <RawInstructionsBlock markdown={detail.raw_markdown} /> : null}

                  {deletable ? (
                    <div className="flex flex-col items-stretch gap-3 border-t border-border/45 pt-5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div>
                        <p className="text-[13px] font-medium text-foreground">
                          {t("settings.skills.deleteTitle", { defaultValue: "Delete skill" })}
                        </p>
                        <p className="mt-0.5 text-[12px] leading-5 text-muted-foreground">
                          {t("settings.skills.deleteDescription", {
                            defaultValue: "Remove this skill from the current workspace.",
                          })}
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={actionBusy || loading}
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

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent
          onOpenAutoFocus={(event) => { event.preventDefault(); confirmInput.current?.focus(); }}
          onCloseAutoFocus={(event) => { event.preventDefault(); deleteButton.current?.focus(); }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings.skills.deleteConfirmTitle", {
                name: activeSkill.name,
                defaultValue: "Delete {{name}}?",
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.skills.deleteConfirmDescription", {
                defaultValue:
                  "This removes the skill files from the current workspace. This action cannot be undone.",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <label className="grid gap-2 text-sm">
            {t("settings.skills.deleteConfirmName", { name: activeSkill.name })}
            <Input ref={confirmInput} value={confirmation} onChange={(event) => setConfirmation(event.target.value)}
              autoComplete="off" autoCapitalize="none" spellCheck={false} />
          </label>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("common.cancel", { defaultValue: "Cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={!canDelete}
              onClick={() => void removeSkill()}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {t("settings.skills.deleteConfirmAction", { defaultValue: "Delete skill" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function RawInstructionsBlock({ markdown }: { markdown: string }) {
  const { t } = useTranslation();
  const instructions = useRef<HTMLPreElement>(null);
  const content =
    markdown ||
    t("settings.skills.rawInstructionsEmpty", {
      defaultValue: "No skill file content available.",
    });

  return (
    <Disclosure
      className="rounded-floating border border-border/45 bg-muted/20 px-3 py-3"
      summaryClassName="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-sm text-[13px] font-medium text-foreground/90 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      summary={<>
        <span>
          {t("settings.skills.instructionsTitle", { defaultValue: "Skill instructions" })}
        </span>
        <code className="font-mono text-ui-label font-normal text-muted-foreground">
          SKILL.md
        </code>
      </>}
    >
      <div className="relative mt-3 overflow-hidden rounded-control border border-border/35 bg-background/70">
        <pre ref={instructions}
          className={cn(
            "max-h-[min(42vh,32rem)] overflow-auto overscroll-contain px-3.5 py-3 pr-4",
            "whitespace-pre-wrap break-words font-mono text-[12px] leading-[1.7] text-foreground/62",
          )}
        >
          {content}
        </pre>
        <Scrollbar viewport={instructions} compact />
      </div>
    </Disclosure>
  );
}

function RequirementsSection({
  detail,
  checking = false,
  onRefresh,
  onReportError,
}: {
  detail: SkillDetail;
  checking?: boolean;
  onRefresh: () => void;
  onReportError: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const { missing_bins, missing_env } = detail.requirements;
  const hasMissing = missing_bins.length > 0 || missing_env.length > 0;

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  if (!hasMissing) return null;

  const installOptions = detail.install_options ?? [];
  const copyCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedCommand(command);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedCommand((current) => (current === command ? null : current));
      }, 2000);
    } catch {
      setCopiedCommand(null);
      onReportError(t("settings.channels.commandCopyFailed", { defaultValue: "Could not copy command." }));
    }
  };

  return (
    <section className="rounded-floating border border-border/55 bg-muted/25 p-4">
      <div className="flex items-start gap-2.5">
        <CircleAlert
          className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <h3 className="text-[13px] font-semibold text-foreground">
            {t("settings.skills.setupRequired", { defaultValue: "Setup required" })}
          </h3>
          <p className="mt-1 text-[12px] leading-5 text-muted-foreground">
            {t("settings.skills.setupDescription", {
              defaultValue:
                "Install the missing dependency on the machine running nanobot, then check again.",
            })}
          </p>
        </div>
      </div>

      <div className="mt-3 space-y-2">
        {installOptions.map((option) => (
          <div
            key={`${option.id}:${option.command}`}
            className="flex min-w-0 items-center gap-2 rounded-control bg-background/80 px-3 py-2"
          >
            <Terminal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11px] text-foreground/80">
              {option.command}
            </code>
            <button
              type="button"
              aria-label={t("settings.skills.copySetupCommand", {
                defaultValue: "Copy setup command",
              })}
              title={option.label}
              onClick={() => void copyCommand(option.command)}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-colors hover:text-foreground sm:h-7 sm:w-7"
            >
              <MorphCopyIcon copied={copiedCommand === option.command} className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}

        {!installOptions.length && missing_bins.length ? (
          <SetupRequirement
            icon={<Terminal className="h-3.5 w-3.5" aria-hidden />}
            label={t("settings.skills.missingCommands", { defaultValue: "Missing command-line tools" })}
            items={missing_bins}
          />
        ) : null}
        {missing_env.length ? (
          <SetupRequirement
            icon={<KeyRound className="h-3.5 w-3.5" aria-hidden />}
            label={t("settings.skills.missingEnvironment", { defaultValue: "Missing environment variables" })}
            items={missing_env}
          />
        ) : null}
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

function SetupRequirement({
  label,
  items,
  icon,
}: {
  label: string;
  items: string[];
  icon: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-1 py-1 text-[11px] text-muted-foreground">
      <span className="inline-flex items-center gap-1.5">
        {icon}
        {label}
      </span>
      {items.map((item) => (
        <code
          key={item}
          className="rounded-full bg-background/80 px-2.5 py-0.5 font-mono text-ui-label text-foreground/70"
        >
          {item}
        </code>
      ))}
    </div>
  );
}

function Pill({
  children,
  tone = "muted",
}: {
  children: ReactNode;
  tone?: "muted" | "success" | "warning";
}) {
  const contentKey = `${tone}:${typeof children === "string" || typeof children === "number" ? children : "node"}`;
  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors duration-200",
        tone === "success"
          ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          : tone === "warning"
            ? "bg-amber-500/10 text-amber-700 dark:text-amber-300"
            : "bg-muted text-muted-foreground",
      )}
    >
      <BlurMorph contentKey={contentKey} inline>{children}</BlurMorph>
    </span>
  );
}

function skillSourceLabel(source: string, t: TFunction): string {
  if (source === "workspace") {
    return t("settings.skills.sourceWorkspace", { defaultValue: "Custom" });
  }
  if (source === "builtin") {
    return t("settings.skills.sourceBuiltin", { defaultValue: "Built-in" });
  }
  return source;
}
