import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import type { TFunction } from "i18next";
import { m } from "motion/react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Check, ExternalLink, Info, PackagePlus } from "@/icons";
import { useTranslation } from "react-i18next";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { SkillConfirmation, SkillError, watchSkillRequest } from "./SkillsShared";
import { Button } from "@/components/ui/button";
import { HoverHint } from "@/components/ui/hover-hint";
import { CatalogFilter } from "@/components/settings/shared/CatalogToolbar";
import { MOTION_EASE } from "@/components/ui/motion-presets";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { useToast, type ToastController } from "@/components/ui/toast";
import { ApiError, fetchMarketplaceSkillTrends, fetchTrendingMarketplaceSkills, installMarketplaceSkill, searchMarketplaceSkills } from "@/lib/api";
import { notifySkillsChanged } from "@/lib/skill-events";
import { settingsRevisits } from "@/lib/settings-revisits";
import type { MarketplaceProvider, MarketplaceSkillSummary, SkillSummary } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";
type Provider = MarketplaceSkillSummary["provider"];
const providers = ["skills_sh", "skillhub"] as const;
const marketplace = {
  skills_sh: { label: "skills.sh", url: "https://skills.sh/trending", dot: "bg-foreground/55" },
  skillhub: { label: "SkillHub", url: "https://skillhub.cn", dot: "bg-[#006EFF]" },
};
const hasConflict = (skill: MarketplaceSkillSummary) =>
  skill.installation_status === "conflict" || skill.installation_status === "unknown" || (!skill.installation_status && skill.installed);
const skillT = (t: TFunction) => (key: string, defaultValue?: string, values?: Record<string, unknown>) =>
  t(`settings.skills.${key}`, defaultValue === undefined ? values : { defaultValue, ...values });
export function SkillsMarketplace({ query, provider, installedSkills, installing, onInstallingChange }: {
  query: string; provider: MarketplaceProvider; installedSkills: SkillSummary[]; installing: string;
  onInstallingChange: (skillId: string) => void;
}) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const st = skillT(t);
  const showToast = useToast();
  const visits = settingsRevisits(client);
  const inventory = installedSkills.map(s => `${s.source}:${s.name}`).sort().join("\n");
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
  const [installRevision, setInstallRevision] = useState(0);
  const term = query.trim();
  const searching = term.length >= 2 || term.charCodeAt(0) > 0x7f;
  const skills = searching ? results : trending;
  const visible = useMemo(() => provider === "all" ? skills : skills.filter(s => s.provider === provider), [provider, skills]);
  useEffect(() => {
    if (ranking && ranking.expires > Date.now()) return;
    if (!visits.marketplace) setTrendingLoading(true);
    return watchSkillRequest(fetchTrendingMarketplaceSkills(getToken()), ({ skills: list }) => {
      visits.marketplace = { inventory, skills: list, trends: {}, expires: Date.now() + 90_000 };
      setTrending(list); setTrends({});
    }, { finished: () => setTrendingLoading(false) });
  }, [getToken, inventory, installRevision, ranking, visits]);
  useEffect(() => {
    const ids = skills.filter(s => s.provider === "skills_sh" && !(s.id in trends)).map(s => s.id);
    if (!ids.length) return;
    return watchSkillRequest(fetchMarketplaceSkillTrends(getToken(), ids), payload => {
      const values = Object.fromEntries(ids.map(id => [id, payload.trends[id] ?? []]));
      if (!searching && visits.marketplace?.skills === trending) visits.marketplace.trends = values;
      setTrends(cur => ({ ...cur, ...values }));
    });
  }, [getToken, searching, skills, results, trending, trends, visits]);
  useEffect(() => {
    setLoading(searching); setError("");
    if (!searching) return setResults([]);
    let cancel: (() => void) | undefined;
    let toast: ToastController | undefined;
    const timer = window.setTimeout(() => {
      cancel = watchSkillRequest(searchMarketplaceSkills(getToken(), term), ({ skills: list }) => setResults(list), {
        failed: reason => {
          setResults([]);
          const message = reason instanceof Error ? reason.message : st("marketplaceSearchFailed", "Could not search skill marketplaces.");
          setError(message);
          toast = showToast?.({ tone: "error", message, dedupeKey: "skills-marketplace-search-error" });
        },
        finished: () => setLoading(false),
      });
    }, 250);
    return () => { window.clearTimeout(timer); cancel?.(); toast?.dismiss(); };
  }, [getToken, query, term, searching, showToast, t, inventory, installRevision]);
  const selectSkill = (skill: MarketplaceSkillSummary) => {
    installTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSelected(skill);
  };
  const install = async () => {
    if (!selected) return;
    const { id, provider: prov, source, skill_id, version } = selected;
    setSelected(null); onInstallingChange(id); setInstallError("");
    try {
      notifySkillsChanged(await installMarketplaceSkill(client, prov, source, skill_id, version));
    } catch (reason) {
      const message = reason instanceof ApiError && reason.status === 409 ? st("marketplaceInstallConflict")
        : reason instanceof Error ? reason.message : st("marketplaceInstallFailed", "Could not install this skill.");
      if (showToast) showToast({ tone: "error", message, dedupeKey: "skills-marketplace-install-error" });
      else setInstallError(message);
    } finally {
      if (visits.marketplace) visits.marketplace.expires = 0;
      setInstallRevision(r => r + 1); onInstallingChange("");
    }
  };
  const skeleton = searching ? loading && !visible.length : trendingLoading && !trending.length;
  const grouped = provider === "all";
  const groupClass = "space-y-5 pb-3 pt-2";
  const renderProvider = (source: Provider) => {
    const items = grouped ? visible.filter(s => s.provider === source) : visible;
    if (grouped && !skeleton && !items.length) return null;
    const rows = <div className="space-y-1 px-3 pb-3 sm:px-4">
      {skeleton ? Array.from({ length: 5 }, (_, i) => <MarketplaceRowSkeleton key={i} provider={source} ranked={!searching} />)
        : items.map(skill => <MarketplaceSkillRow key={skill.id} skill={skill} installing={installing} trend={trends[skill.id]} onSelect={selectSkill} />)}
    </div>;
    if (!grouped && !skeleton) return rows;
    const { label, url } = marketplace[source];
    return <section key={source} className={grouped ? "space-y-1" : undefined}>
      {grouped && <div className="flex items-center justify-between px-5 py-1.5">
        <ProviderMark provider={source} />
        {skeleton ? <div className="h-3.5 w-3.5 rounded bg-muted-foreground/20" />
          : <MarketplaceLink href={url} aria-label={st("marketplaceOpenProvider", "Open {{provider}}", { provider: label })} />}
      </div>}
      {rows}
    </section>;
  };
  const sections = grouped ? providers.map(renderProvider) : renderProvider(provider);
  const listings = skeleton ? <SkeletonStatus label={st("loading")} className={grouped ? groupClass : ""}>{sections}</SkeletonStatus>
    : grouped ? <div className={groupClass}>{sections}</div> : sections;
  return <section className="grid gap-4">
    {loading ? <span className="sr-only" role="status">{st("marketplaceSearching")}</span> : null}
    <SkillError message={installError || error} onDismiss={() => { setInstallError(""); setError(""); }} />
    {visible.some(hasConflict) ? <p className="px-1 text-[12px] text-muted-foreground">{st("marketplaceConflictHelp")}</p> : null}
    <BlurMorph contentKey={searching ? "search" : "trending"} variant="block">
      {!searching ? <section className="overflow-hidden rounded-panel bg-settings-surface">
        <div className="flex flex-col items-start gap-2 px-4 pb-2 pt-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <h2 className="text-[14px] font-semibold">{st("marketplaceTrendingTitle", "Trending by marketplace")}</h2>
          {provider !== "all" ? <MarketplaceLink href={marketplace[provider].url} className="inline-flex items-center gap-1 text-[12px] font-medium">
              {st("marketplaceViewAll", "View all")}
            </MarketplaceLink> : null}
        </div>
        {skeleton || visible.length ? listings : <div className="px-5 py-10 text-center text-[13px] text-muted-foreground">
            {st("marketplaceTrendingUnavailable", "Trending skills are temporarily unavailable.")}
          </div>}
      </section> : !loading && !visible.length && !error ? <div className="rounded-panel bg-settings-surface px-5 py-12 text-center text-sm text-muted-foreground">
          {st("marketplaceEmpty", "No skills found for “{{query}}”.", { query: term })}
        </div> : <div className="overflow-hidden rounded-panel bg-settings-surface">{listings}</div>}
    </BlurMorph>
    <SkillConfirmation kind="install" name={selected?.name ?? ""} open={selected !== null}
      onClose={() => setSelected(null)} trigger={installTrigger} onConfirm={install}
      description={<>
        <span className="block">
          {st("marketplaceConfirmDescription", "This third-party skill comes from {{provider}} ({{source}}) and may include instructions or executable scripts.", {
            source: selected?.source ?? "", provider: selected ? marketplace[selected.provider].label : "",
          })}
        </span>
        <span className="flex flex-wrap items-center gap-2 rounded-control bg-muted px-2 py-1.5 text-[12px] text-foreground">
          {selected ? <ProviderMark provider={selected.provider} /> : null}
          <code>{selected?.source}</code>
          {selected?.version ? <span>v{selected.version}</span> : null}
        </span>
      </>} />
  </section>;
}
export function MarketplaceProviderFilter({ value, onChange }: { value: MarketplaceProvider; onChange: (p: MarketplaceProvider) => void }) {
  const { t } = useTranslation();
  return <CatalogFilter<MarketplaceProvider> value={value} label={t("settings.skills.marketplaceProviderFilter")}
    options={[
      { value: "all", label: t("settings.skills.marketplaceProviderAll") },
      ...providers.map(v => ({ value: v, label: marketplace[v].label })),
    ]} onChange={onChange} />;
}
function ProviderMark({ provider }: { provider: Provider }) {
  const { label, dot } = marketplace[provider];
  return <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-foreground/75">
    <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} aria-hidden />{label}
  </span>;
}
function MarketplaceLink({ className, children, ...props }: ComponentProps<"a">) {
  return <a {...props} target="_blank" rel="noreferrer" className={cn(className, "text-muted-foreground transition-colors hover:text-foreground")}>
    {children}<ExternalLink className={children === undefined ? "h-3.5 w-3.5" : "h-3 w-3"} aria-hidden />
  </a>;
}
const installActions = {
  installing: { label: "settings.skills.marketplaceInstalling", Icon: LoadingRing },
  installed: { label: "settings.skills.marketplaceInstalled", Icon: Check },
  conflict: { label: "settings.skills.marketplaceNameConflict", Icon: Info },
  install: { label: "settings.skills.marketplaceInstall", Icon: PackagePlus },
};
function MarketplaceSkillRow({ skill, installing, trend, onSelect }: {
  skill: MarketplaceSkillSummary; installing: string; trend?: number[]; onSelect: (skill: MarketplaceSkillSummary) => void;
}) {
  const { t } = useTranslation();
  const st = skillT(t);
  const installed = skill.installation_status === "installed";
  const conflict = hasConflict(skill);
  const action = installing === skill.id ? "installing" : installed ? "installed" : conflict ? "conflict" : "install";
  const { label, Icon } = installActions[action];
  const buttonLabel = `${t(label)} ${skill.name}`;
  const hint = skill.install_supported ? buttonLabel : st("marketplaceNpxRequired", "Node.js with npx is required");
  const showTrend = skill.provider === "skills_sh";
  const daily = skill.metric === "installs_24h";
  return <div className="group flex min-w-0 items-center gap-2 px-1 py-3.5 sm:gap-3 sm:px-2">
    {skill.rank ? <span className="w-6 shrink-0 text-right font-mono text-[11px] tabular-nums text-muted-foreground/65 sm:w-7 sm:text-[12px]">#{skill.rank}</span> : null}
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 items-center gap-2">
        <h3 className="truncate text-[14px] font-semibold text-foreground">{skill.name}</h3>
        <MarketplaceLink href={skill.url}
          aria-label={st("marketplaceOpen", "Open {{name}} on {{provider}}", { name: skill.name, provider: marketplace[skill.provider].label })}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full" />
      </div>
      <div className="mt-1 flex min-w-0 items-center gap-1.5 truncate text-[12px] text-muted-foreground">
        <span className="truncate" title={skill.source}>{skill.source}</span>
        {skill.version ? <span>v{skill.version}</span> : null}
        {showTrend ? <span className="shrink-0">
          {st(daily ? "marketplaceInstalls24h" : "marketplaceInstalls",
            daily ? "{{formattedCount}} installs / 24h" : "{{formattedCount}} installs",
            { count: skill.installs, formattedCount: skill.installs.toLocaleString() })}
        </span> : null}
      </div>
      {conflict ? <p className="mt-1 text-[12px] text-muted-foreground">
        {st(skill.installation_status === "conflict" ? "marketplaceNameConflict" : "marketplaceOriginUnknown")}
      </p> : null}
    </div>
    {showTrend ? <TrendSparkline values={trend} /> : null}
    <HoverHint content={hint}>
      <Button type="button" aria-label={buttonLabel} size="icon" variant="ghost"
        disabled={installed || conflict || Boolean(installing) || !skill.install_supported} onClick={() => onSelect(skill)}
        className={cn(
          "h-9 w-9 shrink-0 rounded-full bg-muted/70 text-muted-foreground transition-[opacity,color] hover:text-foreground focus-visible:bg-foreground focus-visible:text-background focus-visible:opacity-100 sm:opacity-[0.55] sm:group-hover:opacity-100",
          installed && "bg-emerald-500/10 text-emerald-700 disabled:opacity-100 dark:text-emerald-300",
        )}>
        <BlurMorph contentKey={action} variant="icon"><Icon className="h-4 w-4" aria-hidden /></BlurMorph>
      </Button>
    </HoverHint>
  </div>;
}
function MarketplaceRowSkeleton({ ranked, provider }: { ranked: boolean; provider: Provider }) {
  return <div className="flex min-w-0 items-center gap-2 px-1 py-3.5 sm:gap-3 sm:px-2">
    {ranked ? <div className="h-3 w-6 shrink-0 rounded bg-muted-foreground/20 sm:w-7" /> : null}
    <div className="min-w-0 flex-1">
      <div className="flex h-7 items-center"><div className="h-3.5 w-48 max-w-[70%] rounded bg-muted-foreground/20" /></div>
      <div className="mt-1 flex h-[1.5em] items-center text-[12px]"><div className="h-3 w-32 max-w-[55%] rounded bg-muted-foreground/20 opacity-60" /></div>
    </div>
    {provider === "skills_sh" ? <div className="hidden h-[30px] w-24 shrink-0 rounded bg-muted-foreground/10 sm:block" /> : null}
    <div className="h-9 w-9 [@media(pointer:coarse)]:min-w-11 shrink-0 rounded-full bg-muted-foreground/20" />
  </div>;
}
function TrendSparkline({ values }: { values?: number[] }) {
  const { t } = useTranslation();
  const st = skillT(t);
  const motionAllowed = useMotionAllowed();
  const trendLabel = st("marketplaceTrendLabel", "8-week install trend");
  if (values === undefined) return <span className="hidden h-[30px] w-24 shrink-0 sm:block" aria-hidden />;
  if (values.length < 2) {
    return <span className="hidden w-24 shrink-0 text-center text-[11px] text-muted-foreground/60 sm:block">
      {st("marketplaceNoTrend", "No trend yet")}
    </span>;
  }
  const width = 96, height = 30, padding = 2;
  const min = Math.min(...values), max = Math.max(...values), range = Math.max(max - min, 1);
  const points = values.map((v, i) => ({
    x: padding + (i / (values.length - 1)) * (width - padding * 2),
    y: padding + ((max - v) / range) * (height - padding * 2),
  }));
  const line = points.slice(1).reduce((path, pt, i) => {
    const prev = points[i]; const mid = (prev.x + pt.x) / 2;
    return `${path} C ${mid} ${prev.y}, ${mid} ${pt.y}, ${pt.x} ${pt.y}`;
  }, `M ${points[0].x} ${points[0].y}`);
  const area = `${line} L ${points.at(-1)?.x ?? width} ${height} L ${points[0].x} ${height} Z`;
  return <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={trendLabel}
    className="hidden h-[30px] w-24 shrink-0 overflow-visible text-foreground/40 sm:block">
    <title>{trendLabel}</title>
    <m.path d={area} fill="currentColor" initial={motionAllowed ? { opacity: 0 } : false}
      animate={{ opacity: 0.06 }} transition={{ duration: 0.5, delay: 0.15, ease: MOTION_EASE }} />
    <m.path d={line} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"
      initial={motionAllowed ? { pathLength: 0, opacity: 0.4 } : false}
      animate={{ pathLength: 1, opacity: 1 }} transition={{ duration: 0.65, ease: MOTION_EASE }} />
  </svg>;
}
