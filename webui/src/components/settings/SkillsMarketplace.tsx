import { useEffect, useMemo, useRef, useState } from "react";
import { m } from "motion/react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Check, ExternalLink, Info, PackagePlus, ShieldAlert } from "@/icons";
import { useTranslation } from "react-i18next";

import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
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
import { HoverHint } from "@/components/ui/hover-hint";
import { CatalogFilter } from "@/components/settings/shared/CatalogToolbar";
import { MOTION_EASE } from "@/components/ui/motion-presets";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { PersistentToast, ToastViewport, useToast, type ToastController } from "@/components/ui/toast";
import {
  ApiError,
  fetchMarketplaceSkillTrends,
  fetchTrendingMarketplaceSkills,
  installMarketplaceSkill,
  searchMarketplaceSkills,
} from "@/lib/api";
import { notifySkillsChanged } from "@/lib/skill-events";
import { settingsRevisits } from "@/lib/settings-revisits";
import type {
  MarketplaceProvider,
  MarketplaceSkillSummary,
  SkillSummary,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";

function hasSearchableMarketplaceQuery(query: string): boolean {
  const normalized = query.trim();
  return normalized.length >= 2
    || (normalized.length === 1 && Array.from(normalized).some((ch) => (ch.codePointAt(0) ?? 0) > 0x7f));
}

export function SkillsMarketplace({
  query,
  provider,
  installedSkills,
  installing,
  onInstallingChange,
}: {
  query: string;
  provider: MarketplaceProvider;
  installedSkills: SkillSummary[];
  installing: string;
  onInstallingChange: (skillId: string) => void;
}) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const showToast = useToast();
  const searchErrorToastRef = useRef<ToastController | null>(null);
  const visits = settingsRevisits(client);
  const inventory = installedSkills.map((skill) => `${skill.source}:${skill.name}`).sort().join("\n");
  const ranking = visits.marketplace?.inventory === inventory ? visits.marketplace : undefined;
  const [results, setResults] = useState<MarketplaceSkillSummary[]>([]);
  const [trending, setTrending] = useState<MarketplaceSkillSummary[]>(() => ranking?.skills ?? []);
  const [trends, setTrends] = useState<Record<string, number[]>>(() => ranking?.trends ?? {});
  const [loading, setLoading] = useState(false);
  const [trendingLoading, setTrendingLoading] = useState(!ranking);
  const [error, setError] = useState("");
  const [installError, setInstallError] = useState("");
  const [selected, setSelected] = useState<MarketplaceSkillSummary | null>(null);
  const installTrigger = useRef<HTMLElement | null>(null);
  const searchableQuery = hasSearchableMarketplaceQuery(query);
  const selectSkill = (skill: MarketplaceSkillSummary) => {
    installTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSelected(skill);
  };
  const [installRevision, setInstallRevision] = useState(0);
  const visibleTrending = useMemo(
    () =>
      provider === "all"
        ? trending
        : trending.filter((skill) => skill.provider === provider),
    [provider, trending],
  );
  const visibleResults = useMemo(
    () =>
      provider === "all"
        ? results
        : results.filter((skill) => skill.provider === provider),
    [provider, results],
  );

  useEffect(() => {
    if (ranking && ranking.expires > Date.now()) return;
    let cancelled = false;
    if (!visits.marketplace) setTrendingLoading(true);
    fetchTrendingMarketplaceSkills(getToken())
      .then(({ skills }) => {
        if (cancelled) return;
        visits.marketplace = { inventory, skills, trends: {}, expires: Date.now() + 90_000 };
        setTrending(skills);
        setTrends({});
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setTrendingLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [getToken, inventory, installRevision, ranking, visits]);

  useEffect(() => {
    const skills = !searchableQuery ? trending : results;
    const unresolved = skills.filter(
      (skill) => skill.provider === "skills_sh" && !(skill.id in trends),
    );
    if (!unresolved.length) return;

    let cancelled = false;
    fetchMarketplaceSkillTrends(getToken(), unresolved.map((skill) => skill.id))
      .then((payload) => {
        if (!cancelled) {
          const values = Object.fromEntries(unresolved.map((skill) => [skill.id, payload.trends[skill.id] ?? []]));
          if (!searchableQuery && visits.marketplace?.skills === trending) visits.marketplace.trends = values;
          setTrends((current) => ({ ...current, ...values }));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [getToken, searchableQuery, results, trending, trends, visits]);

  useEffect(() => {
    const normalized = query.trim();
    if (!hasSearchableMarketplaceQuery(normalized)) {
      setResults([]);
      setLoading(false);
      setError("");
      searchErrorToastRef.current?.dismiss();
      searchErrorToastRef.current = null;
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError("");
    searchErrorToastRef.current?.dismiss();
    searchErrorToastRef.current = null;
    const timer = window.setTimeout(() => {
      searchMarketplaceSkills(getToken(), normalized)
        .then((payload) => {
          if (cancelled) return;
          setResults(payload.skills);
        })
        .catch((reason: unknown) => {
          if (cancelled) return;
          setResults([]);
          const message = reason instanceof Error
            ? reason.message
            : t("settings.skills.marketplaceSearchFailed", {
                defaultValue: "Could not search skill marketplaces.",
              });
          setError(message);
          if (showToast) {
            searchErrorToastRef.current = showToast({
              tone: "error",
              message,
              dedupeKey: "skills-marketplace-search-error",
            });
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [getToken, query, showToast, t, inventory, installRevision]);

  useEffect(() => () => {
    searchErrorToastRef.current?.dismiss();
  }, []);

  const install = async (skill: MarketplaceSkillSummary) => {
    setSelected(null);
    onInstallingChange(skill.id);
    setInstallError("");
    try {
      const payload = await installMarketplaceSkill(
        client,
        skill.provider,
        skill.source,
        skill.skill_id,
        skill.version,
      );
      notifySkillsChanged(payload);
    } catch (reason) {
      const message = reason instanceof ApiError && reason.status === 409
        ? t("settings.skills.marketplaceInstallConflict")
        : reason instanceof Error
        ? reason.message
        : t("settings.skills.marketplaceInstallFailed", {
            defaultValue: "Could not install this skill.",
          });
      if (showToast) {
        showToast({
          tone: "error",
          message,
          dedupeKey: "skills-marketplace-install-error",
        });
      } else {
        setInstallError(message);
      }
    } finally {
      if (visits.marketplace) visits.marketplace.expires = 0;
      setInstallRevision((revision) => revision + 1);
      onInstallingChange("");
    }
  };

  return (
    <section className="grid gap-4">
      {loading ? <span className="sr-only" role="status">{t("settings.skills.marketplaceSearching")}</span> : null}

      {!showToast && (error || installError) ? (
        <ToastViewport>
          <PersistentToast
            tone="error"
            message={installError || error}
            secondaryAction={{
              label: t("common.dismiss"),
              run: () => {
                setInstallError("");
                setError("");
              },
            }}
          />
        </ToastViewport>
      ) : null}

      {(!searchableQuery ? visibleTrending : visibleResults).some((skill) =>
        skill.installation_status === "conflict" || skill.installation_status === "unknown"
        || (!skill.installation_status && skill.installed),
      ) ? (
        <p className="px-1 text-[12px] text-muted-foreground">
          {t("settings.skills.marketplaceConflictHelp")}
        </p>
      ) : null}

      <BlurMorph contentKey={searchableQuery ? "search" : "trending"} variant="block">
        {!searchableQuery ? (
          <section className="overflow-hidden rounded-panel bg-settings-surface">
            <div className="flex flex-col items-start gap-2 px-4 pb-2 pt-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
              <h2 className="text-[14px] font-semibold">
                {t("settings.skills.marketplaceTrendingTitle", {
                  defaultValue: "Trending by marketplace",
                })}
              </h2>
              {provider !== "all" ? (
                <a
                  href={providerUrl(provider)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[12px] font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  {t("settings.skills.marketplaceViewAll", { defaultValue: "View all" })}
                  <ExternalLink className="h-3 w-3" aria-hidden />
                </a>
              ) : null}
            </div>
            {trendingLoading && !trending.length ? (
              <MarketplaceSkeleton ranked provider={provider} />
            ) : visibleTrending.length ? (
              <MarketplaceSkillGroups
                skills={visibleTrending}
                installing={installing}
                trends={trends}
                grouped={provider === "all"}
                onSelect={selectSkill}
              />
            ) : (
              <div className="px-5 py-10 text-center text-[13px] text-muted-foreground">
                {t("settings.skills.marketplaceTrendingUnavailable", {
                  defaultValue: "Trending skills are temporarily unavailable.",
                })}
              </div>
            )}
          </section>
        ) : !loading && visibleResults.length === 0 && !error ? (
          <div className="rounded-panel bg-settings-surface px-5 py-12 text-center text-sm text-muted-foreground">
            {t("settings.skills.marketplaceEmpty", {
              query: query.trim(),
              defaultValue: "No skills found for “{{query}}”.",
            })}
          </div>
        ) : (
          <div className="overflow-hidden rounded-panel bg-settings-surface">
            {loading && !visibleResults.length ? (
              <MarketplaceSkeleton provider={provider} />
            ) : (
              <MarketplaceSkillGroups
                skills={visibleResults}
                installing={installing}
                trends={trends}
                grouped={provider === "all"}
                onSelect={selectSkill}
              />
            )}
          </div>
        )}
      </BlurMorph>

      <AlertDialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={(event) => {
          event.preventDefault();
          installTrigger.current?.focus();
        }}>
          <AlertDialogHeader>
            <div className="mb-1 flex h-10 w-10 items-center justify-center rounded-control bg-amber-500/10 text-amber-700 dark:text-amber-300">
              <ShieldAlert className="h-5 w-5" aria-hidden />
            </div>
            <AlertDialogTitle>
              {t("settings.skills.marketplaceConfirmTitle", {
                name: selected?.name ?? "",
                defaultValue: "Install {{name}}?",
              })}
            </AlertDialogTitle>
            <AlertDialogDescription className="space-y-2">
              <span className="block">
                {t("settings.skills.marketplaceConfirmDescription", {
                  source: selected?.source ?? "",
                  provider: selected ? providerLabel(selected.provider) : "",
                  defaultValue:
                    "This third-party skill comes from {{provider}} ({{source}}) and may include instructions or executable scripts.",
                })}
              </span>
              <span className="flex flex-wrap items-center gap-2 rounded-control bg-muted px-2 py-1.5 text-[12px] text-foreground">
                {selected ? <ProviderMark provider={selected.provider} /> : null}
                <code>{selected?.source}</code>
                {selected?.version ? <span>v{selected.version}</span> : null}
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("common.cancel", { defaultValue: "Cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (selected) void install(selected);
              }}
            >
              {t("settings.skills.marketplaceConfirmInstall", {
                defaultValue: "Install skill",
              })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

export function MarketplaceProviderFilter({
  value,
  onChange,
}: {
  value: MarketplaceProvider;
  onChange: (provider: MarketplaceProvider) => void;
}) {
  const { t } = useTranslation();
  const providers: MarketplaceProvider[] = ["all", "skills_sh", "skillhub"];
  return (
    <CatalogFilter
      value={value}
      label={t("settings.skills.marketplaceProviderFilter")}
      options={providers.map((provider) => ({
        value: provider,
        label: provider === "all" ? t("settings.skills.marketplaceProviderAll") : providerLabel(provider),
      }))}
      onChange={onChange}
    />
  );
}

function MarketplaceSkillGroups({
  skills,
  installing,
  trends,
  grouped,
  onSelect,
}: {
  skills: MarketplaceSkillSummary[];
  installing: string;
  trends: Record<string, number[]>;
  grouped: boolean;
  onSelect: (skill: MarketplaceSkillSummary) => void;
}) {
  const { t } = useTranslation();
  const providers: Array<Exclude<MarketplaceProvider, "all">> = [
    "skills_sh",
    "skillhub",
  ];
  if (!grouped) {
    return (
      <MarketplaceSkillList
        skills={skills}
        installing={installing}
        trends={trends}
        onSelect={onSelect}
      />
    );
  }
  return (
    <div className="space-y-5 pb-3 pt-2">
      {providers.map((provider) => {
        const providerSkills = skills.filter((skill) => skill.provider === provider);
        if (!providerSkills.length) return null;
        return (
          <section key={provider} className="space-y-1">
            <div className="flex items-center justify-between px-5 py-1.5">
              <ProviderMark provider={provider} />
              <a
                href={providerUrl(provider)}
                target="_blank"
                rel="noreferrer"
                className="text-muted-foreground transition-colors hover:text-foreground"
                aria-label={t("settings.skills.marketplaceOpenProvider", {
                  provider: providerLabel(provider),
                  defaultValue: "Open {{provider}}",
                })}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden />
              </a>
            </div>
            <MarketplaceSkillList
              skills={providerSkills}
              installing={installing}
              trends={trends}
              onSelect={onSelect}
            />
          </section>
        );
      })}
    </div>
  );
}

function MarketplaceSkillList({
  skills,
  installing,
  trends,
  onSelect,
}: {
  skills: MarketplaceSkillSummary[];
  installing: string;
  trends: Record<string, number[]>;
  onSelect: (skill: MarketplaceSkillSummary) => void;
}) {
  return (
    <div className="space-y-1 px-3 pb-3 sm:px-4">
      {skills.map((skill) => (
        <MarketplaceSkillRow
          key={skill.id}
          skill={skill}
          isInstalling={installing === skill.id}
          installBusy={Boolean(installing)}
          trend={trends[skill.id]}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

function MarketplaceSkillRow({
  skill,
  isInstalling,
  installBusy,
  trend,
  onSelect,
}: {
  skill: MarketplaceSkillSummary;
  isInstalling: boolean;
  installBusy: boolean;
  trend?: number[];
  onSelect: (skill: MarketplaceSkillSummary) => void;
}) {
  const { t } = useTranslation();
  // Older hosts only know the name, so their boolean cannot prove a source match.
  const status = skill.installation_status ?? (skill.installed ? "unknown" : "available");
  const installed = status === "installed";
  const conflict = status === "conflict" || status === "unknown";
  const conflictLabel = t(status === "unknown"
    ? "settings.skills.marketplaceOriginUnknown"
    : "settings.skills.marketplaceNameConflict");
  const actionLabel = t(
    isInstalling
      ? "settings.skills.marketplaceInstalling"
      : installed
        ? "settings.skills.marketplaceInstalled"
        : conflict
          ? "settings.skills.marketplaceNameConflict"
          : "settings.skills.marketplaceInstall",
  );
  const buttonLabel = `${actionLabel} ${skill.name}`;
  const hint = skill.install_supported ? buttonLabel : t("settings.skills.marketplaceNpxRequired", {
    defaultValue: "Node.js with npx is required",
  });

  return (
    <div className="group flex min-w-0 items-center gap-2 px-1 py-3.5 sm:gap-3 sm:px-2">
      {skill.rank ? (
        <span className="w-6 shrink-0 text-right font-mono text-[11px] tabular-nums text-muted-foreground/65 sm:w-7 sm:text-[12px]">
          #{skill.rank}
        </span>
      ) : null}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="truncate text-[14px] font-semibold text-foreground">
            {skill.name}
          </h3>
          <a
            href={skill.url}
            target="_blank"
            rel="noreferrer"
            aria-label={t("settings.skills.marketplaceOpen", {
              name: skill.name,
              provider: providerLabel(skill.provider),
              defaultValue: "Open {{name}} on {{provider}}",
            })}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden />
          </a>
        </div>
        <div className="mt-1 flex min-w-0 items-center gap-1.5 truncate text-[12px] text-muted-foreground">
          <span className="truncate" title={skill.source}>{skill.source}</span>
          {skill.version ? <span>v{skill.version}</span> : null}
          {skill.provider === "skills_sh" ? (
            <span className="shrink-0">
              {skill.metric === "installs_24h"
                ? t("settings.skills.marketplaceInstalls24h", {
                    count: skill.installs,
                    formattedCount: skill.installs.toLocaleString(),
                    defaultValue: "{{formattedCount}} installs / 24h",
                  })
                : t("settings.skills.marketplaceInstalls", {
                    count: skill.installs,
                    formattedCount: skill.installs.toLocaleString(),
                    defaultValue: "{{formattedCount}} installs",
                  })}
            </span>
          ) : null}
        </div>
        {conflict ? (
          <p className="mt-1 text-[12px] text-muted-foreground">
            {conflictLabel}
          </p>
        ) : null}
      </div>
      {skill.provider === "skills_sh" ? <TrendSparkline values={trend} /> : null}
      <HoverHint content={hint}>
        <Button
          type="button"
          aria-label={buttonLabel}
          size="icon"
          variant="ghost"
          disabled={installed || conflict || installBusy || !skill.install_supported}
          onClick={() => onSelect(skill)}
          className={cn(
            "h-9 w-9 shrink-0 rounded-full bg-muted/70 text-muted-foreground transition-[opacity,color] hover:text-foreground focus-visible:bg-foreground focus-visible:text-background focus-visible:opacity-100 sm:opacity-[0.55] sm:group-hover:opacity-100",
            installed &&
              "bg-emerald-500/10 text-emerald-700 disabled:opacity-100 dark:text-emerald-300",
          )}
        >
          <BlurMorph
            contentKey={isInstalling ? "installing" : installed ? "installed" : conflict ? "conflict" : "install"}
            variant="icon"
          >
            {isInstalling ? (
              <LoadingRing className="h-4 w-4" />
            ) : installed ? (
              <Check className="h-4 w-4" aria-hidden />
            ) : conflict ? (
              <Info className="h-4 w-4" aria-hidden />
            ) : (
              <PackagePlus className="h-4 w-4" aria-hidden />
            )}
          </BlurMorph>
        </Button>
      </HoverHint>
    </div>
  );
}

function ProviderMark({
  provider,
}: {
  provider: Exclude<MarketplaceProvider, "all">;
}) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-foreground/75">
      <ProviderDot provider={provider} />
      {providerLabel(provider)}
    </span>
  );
}

function ProviderDot({
  provider,
}: {
  provider: Exclude<MarketplaceProvider, "all">;
}) {
  return (
    <span
      className={cn(
        "h-1.5 w-1.5 shrink-0 rounded-full",
        provider === "skillhub" ? "bg-[#006EFF]" : "bg-foreground/55",
      )}
      aria-hidden
    />
  );
}

function providerLabel(provider: Exclude<MarketplaceProvider, "all">): string {
  return provider === "skillhub" ? "SkillHub" : "skills.sh";
}

function providerUrl(provider: Exclude<MarketplaceProvider, "all">): string {
  return provider === "skillhub" ? "https://skillhub.cn" : "https://skills.sh/trending";
}

function TrendSparkline({ values }: { values?: number[] }) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const trendLabel = t("settings.skills.marketplaceTrendLabel", {
    defaultValue: "8-week install trend",
  });

  if (values === undefined) {
    return <span className="hidden h-[30px] w-24 shrink-0 sm:block" aria-hidden />;
  }
  if (values.length < 2) {
    return (
      <span className="hidden w-24 shrink-0 text-center text-[11px] text-muted-foreground/60 sm:block">
        {t("settings.skills.marketplaceNoTrend", { defaultValue: "No trend yet" })}
      </span>
    );
  }

  const width = 96;
  const height = 30;
  const padding = 2;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = Math.max(max - min, 1);
  const points = values.map((value, index) => ({
    x: padding + (index / (values.length - 1)) * (width - padding * 2),
    y: padding + ((max - value) / range) * (height - padding * 2),
  }));
  const line = points.slice(1).reduce((path, point, index) => {
    const previous = points[index];
    const middle = (previous.x + point.x) / 2;
    return `${path} C ${middle} ${previous.y}, ${middle} ${point.y}, ${point.x} ${point.y}`;
  }, `M ${points[0].x} ${points[0].y}`);
  const area = `${line} L ${points.at(-1)?.x ?? width} ${height} L ${points[0].x} ${height} Z`;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="hidden h-[30px] w-24 shrink-0 overflow-visible text-foreground/40 sm:block"
      role="img"
      aria-label={trendLabel}
    >
      <title>{trendLabel}</title>
      <m.path
        d={area}
        fill="currentColor"
        initial={motionAllowed ? { opacity: 0 } : false}
        animate={{ opacity: 0.06 }}
        transition={{ duration: 0.5, delay: 0.15, ease: MOTION_EASE }}
      />
      <m.path
        d={line}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        initial={motionAllowed ? { pathLength: 0, opacity: 0.4 } : false}
        animate={{ pathLength: 1, opacity: 1 }}
        transition={{ duration: 0.65, ease: MOTION_EASE }}
      />
    </svg>
  );
}

function MarketplaceSkeleton({ ranked = false, provider }: { ranked?: boolean; provider: MarketplaceProvider }) {
  const { t } = useTranslation();
  const grouped = provider === "all";
  const providers: Array<Exclude<MarketplaceProvider, "all">> = grouped ? ["skills_sh", "skillhub"] : [provider];
  return (
    <SkeletonStatus
      label={t("settings.skills.loading")}
      className={grouped ? "space-y-5 pb-3 pt-2" : ""}
    >
      {providers.map((source) => (
        <section key={source} className={grouped ? "space-y-1" : undefined}>
          {grouped ? <div className="flex items-center justify-between px-5 py-1.5">
            <ProviderMark provider={source} />
            <div className="h-3.5 w-3.5 rounded bg-muted-foreground/20" />
          </div> : null}
          <div className="space-y-1 px-3 pb-3 sm:px-4">
            {Array.from({ length: 5 }, (_, index) => (
              <div key={index} className="flex min-w-0 items-center gap-2 px-1 py-3.5 sm:gap-3 sm:px-2">
                {ranked ? <div className="h-3 w-6 shrink-0 rounded bg-muted-foreground/20 sm:w-7" /> : null}
                <div className="min-w-0 flex-1">
                  <div className="flex h-7 items-center">
                    <div className="h-3.5 w-48 max-w-[70%] rounded bg-muted-foreground/20" />
                  </div>
                  <div className="mt-1 flex h-[1.5em] items-center text-[12px]">
                    <div className="h-3 w-32 max-w-[55%] rounded bg-muted-foreground/20 opacity-60" />
                  </div>
                </div>
                {source === "skills_sh" ? <div className="hidden h-[30px] w-24 shrink-0 rounded bg-muted-foreground/10 sm:block" /> : null}
                <div className="h-9 w-9 shrink-0 rounded-full bg-muted-foreground/20" />
              </div>
            ))}
          </div>
        </section>
      ))}
    </SkeletonStatus>
  );
}
