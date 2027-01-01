import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BookOpen, Check, ChevronDown, ChevronUp, CircleAlert, Copy, FileCode2, KeyRound, MoreHorizontal, RefreshCw, Terminal, Trash2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DisclosureContent } from "@/components/ui/disclosure";
import { ExpandableText } from "@/components/ui/expandable-text";
import { MorphCopyIcon } from "@/components/ui/motion-primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Scrollbar } from "@/components/ui/scrollbar";
import { ToggleButton, ToggleButtonSkeleton } from "@/components/ui/toggle-button";
import { LocalToastViewport, PersistentToast } from "@/components/ui/toast";
import { deleteSkill, fetchSkillDetail, updateSkillEnabled } from "@/lib/api";
import { notifySkillsChanged } from "@/lib/skill-events";
import type { SkillDetail, SkillSummary } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";
import { SkillConfirmation, watchSkillRequest } from "./SkillsShared";
import { SkillInstructions } from "./SkillInstructions";
import { SkeletonStatus, bar } from "./shared/SkeletonStatus";

export type SkillChange = boolean | "remove";

export function SkillReader({ skill, scope, drawer, preview, patchSkill, onReportError, onDeleted, onClosed }: {
  skill: SkillSummary;
  scope: string;
  drawer: boolean;
  preview?: SkillChange;
  patchSkill: (change?: SkillChange) => void;
  onReportError: (message: string) => void;
  onDeleted: () => void;
  onClosed: () => void;
}) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const { name, source } = skill;
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [menu, setMenu] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [copied, setCopied] = useState(false);
  const [raw, setRaw] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [closing, setClosing] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const descriptionId = useId();
  const instructionsId = useId();
  const titleId = useId();
  const more = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    setLoading(true);
    setFailed(false);
    return watchSkillRequest(fetchSkillDetail(getToken(), name, source, scope), setDetail, {
      failed: () => setFailed(true), finished: () => setLoading(false),
    });
  }, [getToken, name, source, scope, retry]);

  const active = detail ?? skill;
  const enabled = typeof preview === "boolean" ? preview : active.enabled !== false;
  const external = source === "project" || source === "shared";
  const deletable = source === "workspace" && active.deletable !== false;
  const busy = loading || preview !== undefined;
  const sourceLabel = source === "workspace" ? t("settings.skills.sourceWorkspace")
    : source === "project" ? t("settings.skills.sourceProject") : source === "shared" ? t("settings.skills.sourceShared")
      : source === "builtin" ? t("settings.skills.sourceBuiltin") : source;
  const status = t(!enabled ? "settings.skills.statusDisabled" : external && !active.available ? "settings.skills.statusNeedsSetup" : "settings.skills.statusEnabled");
  const refresh = () => setRetry(value => value + 1);
  const applyChange = async (change: SkillChange) => {
    if (external || busy || (change === "remove" && (!confirm || !deletable))) return;
    setConfirm(false);
    patchSkill(change);
    try {
      const payload = change === "remove" ? await deleteSkill(client, name) : await updateSkillEnabled(client, name, change);
      notifySkillsChanged(payload);
      if (!mounted.current) return;
      if (change === "remove") onDeleted();
      else {
        const updated = payload.skills.find(item => item.name === name && item.source === source);
        if (updated) setDetail(current => current ? { ...current, ...updated } : current);
      }
    } catch (reason) {
      onReportError(reason instanceof Error ? reason.message : t(change === "remove" ? "settings.skills.deleteFailed" : "settings.skills.updateFailed"));
    } finally {
      patchSkill();
    }
  };

  const copyName = async () => {
    try {
      await navigator.clipboard.writeText(name);
      setCopied(true);
    } catch {
      setMenu(false);
      onReportError(t("fileActions.failed"));
    }
  };
  const changeView = () => {
    setRaw(!raw);
    setExpanded(true);
    setMenu(false);
    if (scroll.current) scroll.current.scrollTop = 0;
  };
  const actions = <>
    <button type="button" disabled={!detail} onClick={changeView}>
      {raw ? <BookOpen /> : <FileCode2 />}{t(raw ? "settings.skills.instructionsTitle" : "settings.skills.viewSource")}
    </button>
    <button type="button" onClick={copyName}>{copied ? <Check /> : <Copy />}{t(copied ? "fileActions.copied" : "settings.skills.copyName")}</button>
    {deletable && <button type="button" disabled={busy} onClick={() => { setMenu(false); setConfirm(true); }}>
      <Trash2 />{t("settings.skills.deleteTitle")}
    </button>}
  </>;
  const moreButton = <button ref={more} type="button" aria-label={t("common.moreActions")}
    className="settings-hover -me-2 grid size-9 shrink-0 place-items-center rounded-control text-muted-foreground touch-target"
    onClick={() => { setCopied(false); if (drawer) setMenu(true); }}><MoreHorizontal className="size-4" /></button>;
  const initial = loading && !detail;
  const toggleClass = "inline-flex min-h-9 shrink-0 items-center gap-2.5 text-ui [@media(pointer:coarse)]:-me-1.5 [@media(pointer:coarse)]:gap-1";
  const toggle = external ? (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-caption text-muted-foreground">
      {enabled && !active.available ? <CircleAlert className="size-3.5 text-[color:var(--inline-token-highlight)]" /> :
        <span className={cn("size-1.5 rounded-full", enabled ? "bg-content-link" : "border border-current")} />}
      {status}
    </span>
  ) : (
    initial ? <div data-skill-toggle-skeleton className={toggleClass}>
      <span className="invisible">{status}</span><ToggleButtonSkeleton />
    </div> : <label className={cn(toggleClass, "cursor-pointer")}>
      {status}
      <ToggleButton checked={enabled} disabled={busy} onChange={applyChange}
        label={enabled ? t("settings.skills.disableSkill", { name }) : t("settings.skills.enableSkill", { name })} />
    </label>
  );
  const title = <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
    {drawer ? <DialogTitle className="select-text text-[19px] leading-[26px] [overflow-wrap:anywhere]">{name}</DialogTitle>
      : <h2 id={titleId} className="text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">{name}</h2>}
    <span className="inline-flex flex-wrap gap-x-2 text-caption text-muted-foreground">
      {sourceLabel}{external && <span>{t("settings.skills.readOnly")}</span>}
    </span>
  </div>;
  const hasRequirements = enabled && detail && (detail.requirements.missing_bins.length || detail.requirements.missing_env.length);
  const long = active.description.length > 240;
  const instructions = detail && <SkillInstructions markdown={detail.raw_markdown} raw={raw} />;
  const description = t("settings.skills.deleteConfirmDescription");
  const dismiss = () => { setMenu(false); setConfirm(false); };
  const previousPanel = useRef(false);
  useLayoutEffect(() => {
    if (!drawer) return;
    if (menu || confirm) (confirm ? cancel : back).current?.focus({ preventScroll: true });
    else if (previousPanel.current) more.current?.focus({ preventScroll: true });
    previousPanel.current = menu || confirm;
  }, [drawer, menu, confirm]);

  const body = <>
    {failed && <LocalToastViewport surface="catalog">
      <PersistentToast tone="error" message={t("settings.skills.loadFailed")} action={{ label: t("settings.skills.retry"), run: refresh }}
        secondaryAction={detail ? { label: t("common.dismiss"), run: () => setFailed(false) } : undefined} />
    </LocalToastViewport>}
    <div className={cn("flex shrink-0 items-center gap-3", drawer && "relative min-h-[30px] pe-9")}>
      {title}
      {drawer ? <div className="absolute end-0">{moreButton}</div> : <>{toggle}
        <Popover open={menu} onOpenChange={setMenu}>
          <PopoverTrigger asChild>{moreButton}</PopoverTrigger>
          <PopoverContent align="end" className="skill-actions min-w-44" onCloseAutoFocus={event => { if (confirm) event.preventDefault(); }}>
            <Scrollbar compact />{actions}
          </PopoverContent>
        </Popover>
      </>}
    </div>
    <div ref={scroll} className={cn("min-h-0 overflow-y-auto overscroll-contain", drawer ? "-mx-4 mt-1.5 px-4" : "skill-document mt-2 flex-1")}>
      <Scrollbar compact={drawer || raw} />
      <ExpandableText id={descriptionId} expanded={showAll || !long} lines={5}
        className={cn("text-muted-foreground [overflow-wrap:anywhere]", drawer ? "text-ui" : "text-sm")}>
        {active.description}
      </ExpandableText>
      {long && <button type="button" aria-expanded={showAll} aria-controls={descriptionId} onClick={() => setShowAll(!showAll)}
        className="min-h-8 rounded-full text-caption text-muted-foreground touch-target">{t(showAll ? "settings.skills.showLess" : "settings.skills.showMore")}</button>}
      {initial && !drawer && <SkeletonStatus label={t("settings.skills.loadingDetail")} className="mt-5 space-y-3">
        {bar("h-3 w-28")}{bar("h-3 w-4/5")}
      </SkeletonStatus>}
      {hasRequirements ? <RequirementsSection detail={detail} checking={loading} onRefresh={refresh} onReportError={onReportError} /> : null}
      {drawer ? <DisclosureContent id={instructionsId} open={expanded} onExitComplete={() => setClosing(false)} className="pb-2 pt-5">
          {(expanded || closing) && instructions}
        </DisclosureContent>
        : <div className="pb-8 pt-8">
          {raw && <button type="button" onClick={changeView} className="mb-4 inline-flex items-center gap-2 text-ui text-muted-foreground">
            <BookOpen className="size-4" />{t("settings.skills.instructionsTitle")}
          </button>}
          {instructions}
        </div>}
    </div>
    {drawer && <div className="mt-3 flex min-h-12 shrink-0 items-center justify-between gap-2">
      {initial ? <SkeletonStatus label={t("settings.skills.loadingDetail")} className="min-w-0">
        <div data-skill-instructions-skeleton className="-ms-2 flex min-h-12 min-w-0 items-center gap-1.5 px-2 text-ui font-medium">
          {bar("size-4")}
          <span className="truncate rounded bg-muted-foreground/20 text-transparent">{t("settings.skills.instructionsTitle")}</span>
          {bar("size-3.5")}
        </div>
      </SkeletonStatus> : <button type="button" aria-expanded={expanded} aria-controls={instructionsId} disabled={!detail}
        className="settings-hover -ms-2 inline-flex min-h-12 min-w-0 items-center gap-1.5 rounded-control px-2 text-ui font-medium disabled:opacity-50"
        onClick={() => { setClosing(expanded); setExpanded(!expanded); if (scroll.current) scroll.current.scrollTop = 0; }}>
        {raw ? <FileCode2 className="size-4 shrink-0" /> : <BookOpen className="size-4 shrink-0" />}
        <span className="truncate">{expanded ? t("settings.skills.showLess") : raw ? "SKILL.md" : t("settings.skills.instructionsTitle")}</span>
        {expanded ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronUp className="size-3.5 shrink-0" />}
      </button>}{toggle}
    </div>}
  </>;

  if (!drawer) return <article aria-labelledby={titleId} className="skill-reader relative flex min-h-0 flex-col bg-settings-surface">
    {body}
    <SkillConfirmation kind="delete" name={name} description={description} open={confirm} onClose={dismiss} trigger={more}
      disabled={!deletable || busy} onConfirm={() => void applyChange("remove")} />
  </article>;

  return <DialogContent placement="bottom" padding="none"
    className="flex max-w-none flex-col gap-0 overflow-hidden px-5 text-ui data-[state=open]:duration-300 data-[state=closed]:duration-200 data-[state=open]:fade-in-100 data-[state=closed]:fade-out-100"
    onCloseAutoFocus={event => { event.preventDefault(); onClosed(); }}
    onEscapeKeyDown={event => { if (menu || confirm) { event.preventDefault(); dismiss(); } }}>
    {!confirm && <DialogDescription className="sr-only">{t("settings.skills.detailDescription", { name })}</DialogDescription>}
    {confirm ? <div className="overflow-y-auto">
      <Scrollbar compact />
      <DialogTitle className="select-text text-[17px] [overflow-wrap:anywhere]">{t("settings.skills.deleteConfirmTitle", { name })}</DialogTitle>
      <DialogDescription className="mt-2 text-ui">{description}</DialogDescription>
      <div className="mt-5 flex justify-end gap-2">
        <Button className="min-h-11 rounded-full" ref={cancel} variant="secondary" onClick={dismiss}>{t("common.cancel")}</Button>
        <Button className="min-h-11 gap-1.5 rounded-full bg-destructive/10 text-destructive hover:bg-destructive/20" disabled={busy} onClick={() => void applyChange("remove")}>
          <Trash2 className="size-4" />{t("settings.skills.deleteAction")}
        </Button>
      </div>
    </div> : menu ? <div className="overflow-y-auto">
      <Scrollbar compact />
      <div className="flex items-center gap-2">{title}<button type="button" className="min-h-11 px-2 text-muted-foreground" ref={back} onClick={dismiss}>{t("common.back")}</button></div>
      <div className="skill-actions">{actions}</div>
    </div> : body}
  </DialogContent>;
}

function RequirementsSection({ detail, checking, onRefresh, onReportError }: {
  detail: SkillDetail;
  checking: boolean;
  onRefresh: () => void;
  onReportError: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState("");
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(""), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const { missing_bins: bins, missing_env: env } = detail.requirements;
  const options = detail.install_options ?? [];
  async function copy(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(command);
    } catch {
      setCopied("");
      onReportError(t("settings.channels.commandCopyFailed"));
    }
  }
  return <section className="mt-4 space-y-2 text-ui">
    <div className="flex items-start gap-2">
      <CircleAlert className="mt-0.5 size-4 shrink-0 text-[color:var(--inline-token-highlight)]" />
      <div className="min-w-0 flex-1">
        <h3 className="font-semibold">{t("settings.skills.setupRequired")}</h3>
        <p className="mt-1 text-caption text-muted-foreground">{t("settings.skills.setupDescription")}</p>
      </div>
      <button type="button" className="settings-hover grid size-9 place-items-center rounded-control touch-target" disabled={checking}
        aria-label={t("settings.skills.checkAgain")} title={t("settings.skills.checkAgain")} onClick={onRefresh}>
        <RefreshCw className={cn("size-4", checking && "motion-safe:animate-spin")} />
      </button>
    </div>
    {options.map(({ id, command, label }) => <div key={id} className="flex items-center gap-2 ps-6">
      <Terminal className="size-4 shrink-0" />
      <code className="min-w-0 flex-1 text-caption [overflow-wrap:anywhere]">{command}</code>
      <button type="button" aria-label={t("settings.skills.copySetupCommand")} title={label} onClick={() => void copy(command)}
        className="settings-hover grid size-9 shrink-0 place-items-center rounded-control touch-target"><MorphCopyIcon copied={copied === command} /></button>
    </div>)}
    {[
      { label: t("settings.skills.missingCommands"), Icon: Terminal, items: options.length ? [] : bins },
      { label: t("settings.skills.missingEnvironment"), Icon: KeyRound, items: env },
    ].map(({ label, Icon, items }) => items.length > 0 && <div key={label} className="flex flex-wrap items-center gap-2 ps-6 text-caption text-muted-foreground">
      <Icon className="size-4" />{label}{items.map(item => <code key={item} className="[overflow-wrap:anywhere]">{item}</code>)}
    </div>)}
  </section>;
}
