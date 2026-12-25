import { useId, useRef, type ReactNode } from "react";
import { m } from "motion/react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { ArrowLeft, Check, ChevronDown } from "@/icons";
import { useTranslation } from "react-i18next";
import { Scrollbar } from "@/components/ui/scrollbar";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Disclosure, DisclosureContent } from "@/components/ui/disclosure";
import { CheckMotion, RemoteAlert } from "./RemoteFeedback";
import {
  AnimatedPresencePanel,
  BlurMorph,
  MorphCopyIcon,
  useMotionAllowed,
} from "@/components/ui/motion-primitives";
import { Textarea } from "@/components/ui/textarea";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { CodeBlock } from "@/components/CodeBlock";
import type { ConnectionStatus } from "@/lib/types";
import "./remote-layout.css";

export interface PairInvitation {
  id: string;
  command: string;
  expires: number;
}

export interface PairConnectionPreview {
  id: string;
  host: string;
  hostname: string;
  fingerprint: string;
  authorized_until: number;
  revoke_command: string;
  existing_connection?: { id: string; name: string; connected: boolean };
}

export type QuickPairPanel = "command" | "help" | null;

export interface QuickPairSetupState {
  request: PairInvitation | null;
  preview: PairConnectionPreview | null;
  code: string;
  saved: boolean;
  busy: boolean;
  busyVisible: boolean;
  error: string;
  status: ConnectionStatus;
  copied: boolean;
  expired: boolean;
  manual: boolean;
  panel: QuickPairPanel;
  returned: boolean;
}

export function pairPending(status: ConnectionStatus, { busy, error }: Pick<QuickPairSetupState, "busy" | "error">) {
  return busy || (status !== "open" && !error);
}

interface QuickPairSetupViewProps {
  state: QuickPairSetupState;
  routeSettings: ReactNode;
  onStart: () => void;
  onReview: () => void;
  onConnect: () => void;
  onCopyCommand: () => void;
  onCodeChange: (code: string) => void;
  onManualChange: (manual: boolean) => void;
  onPanelChange: (panel: QuickPairPanel) => void;
  onBack: () => void;
  onCancel: () => void;
  onSSH: () => void;
}

export function QuickPairSetupView({
  state, routeSettings, onStart, onReview, onConnect, onCopyCommand, onCodeChange, onManualChange,
  onPanelChange, onBack, onCancel, onSSH,
}: QuickPairSetupViewProps) {
  const { t } = useTranslation();
  const { request, preview, code, saved, busy, busyVisible, error, status, copied, expired, manual, panel, returned } = state;
  const manualInput = useRef<HTMLTextAreaElement>(null);
  const focusManual = useRef(false);
  const codeId = useId();
  const panelId = useId();
  const waitingForLocal = status !== "open";
  const pending = pairPending(status, state);
  const invalidReturn = ["pair_invalid", "pair_expired", "pair_used"].some((code) => error === `remote.errors.${code}`);
  const requestUnavailable = error === "remote.errors.pair_expired" || error === "remote.errors.pair_used";
  const restartAvailable = !saved && (expired || requestUnavailable || (!!error && !request?.command && !preview && (!returned || invalidReturn)));
  const visiblePreview = restartAvailable ? null : preview;
  const reviewingReturn = !!returned && !request?.command && !visiblePreview && !manual && !restartAvailable;
  const title = visiblePreview ? visiblePreview.existing_connection ? "remote.sameInstance.title" : "remote.pair.confirmTitle" : reviewingReturn ? "remote.pair.review" : restartAvailable ? "remote.add"
    : manual ? "remote.pair.code" : copied ? "remote.pair.copiedTitle" : "remote.add";
  const description = visiblePreview || reviewingReturn ? "remote.pair.confirmLinkDescription" : restartAvailable ? "remote.pair.introHint"
    : manual ? "remote.pair.codeHint" : copied ? "remote.pair.afterCopyHint" : "remote.pair.introHint";
  const showCopied = copied && !manual && !visiblePreview && !restartAvailable;
  const review = manual || reviewingReturn;
  const showIllustration = !visiblePreview && !review && !restartAvailable;
  const submit = restartAvailable ? onStart : visiblePreview ? onConnect : review ? onReview : onCopyCommand;
  const ready = restartAvailable || (request && (visiblePreview || (review ? code.trim() : request.command)));
  const showBusy = pending && busyVisible;
  const actionLabel = restartAvailable ? "remote.pair.restart" : reviewingReturn ? error ? "remote.retry" : "remote.pair.review" : visiblePreview ? saved ? "remote.retry" : visiblePreview.existing_connection ? "remote.sameInstance.saveAndOpen" : "remote.connect"
    : manual ? "remote.pair.review" : copied ? "remote.pair.copyAgain" : "remote.pair.copy";
  const busyLabel = waitingForLocal ? "remote.pair.waitingForLocal" : visiblePreview ? "remote.connecting" : !restartAvailable && (manual || returned)
    ? "remote.pair.checkingLink" : "remote.pair.preparing";
  const label = showBusy ? busyLabel : actionLabel;

  return <div className="remote-pair flex min-h-0 flex-col">
    <div className="-mx-1 min-h-0 overflow-y-auto overscroll-contain px-1">
      <Scrollbar />
      <DialogHeader className={showIllustration ? "space-y-0 pe-0 text-center sm:text-center" : undefined}>
        {showIllustration && <RemoteConnectionIllustration active={showCopied} />}
        <div aria-live="polite" aria-atomic="true" className="space-y-1.5">
          <DialogTitle className={showIllustration ? "flex min-h-5 items-center justify-center gap-2 text-xl leading-snug tracking-normal" : "flex min-h-5 items-center gap-2"}>
            <BlurMorph contentKey={`${title}:${showCopied}`} className="gap-2">
              {showCopied && <CheckMotion scale={0.5} className="inline-flex shrink-0 text-emerald-600 dark:text-emerald-400">
                <Check aria-hidden="true" className="h-5 w-5 shrink-0" />
              </CheckMotion>}
              <span className="min-w-0 [overflow-wrap:anywhere]">{t(title)}</span>
            </BlurMorph>
          </DialogTitle>
          <DialogDescription>
            <BlurMorph contentKey={description} className={showIllustration ? "justify-center" : "justify-start"}>
              {t(description)}
            </BlurMorph>
          </DialogDescription>
        </div>
      </DialogHeader>
      {visiblePreview ? <div className="space-y-4 pt-4">
        <div className="rounded-2xl bg-muted/50 p-4">
          <p className="font-medium [overflow-wrap:anywhere]">{visiblePreview.existing_connection?.name || visiblePreview.hostname}</p>
          <p className="mt-1 break-all text-xs text-muted-foreground">{visiblePreview.host}</p>
        </div>
        {visiblePreview.existing_connection && <p role="status" className="text-xs leading-5 text-muted-foreground">{t("remote.sameInstance.pairHint")}</p>}
        <p className="text-[13px] leading-5">{t("remote.pair.access")}</p>
        <p className="text-xs leading-5 text-muted-foreground">{t("remote.pair.expiry", { date: new Date(visiblePreview.authorized_until * 1000).toLocaleDateString() })}</p>
        <Disclosure className="text-xs text-muted-foreground" summaryClassName="flex min-h-9 items-center gap-2 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          summary={<><ChevronDown aria-hidden className="h-3.5 w-3.5 shrink-0 transition-transform group-data-[state=open]/disclosure:rotate-180 motion-reduce:transition-none" />{t("remote.pair.security")}</>}>
          <p className="my-2 leading-5">{t("remote.pair.fingerprint")}</p><code className="block break-all">{visiblePreview.fingerprint}</code>
          <p className="mb-2 mt-4 leading-5">{t("remote.pair.revoke")}</p><CodeBlock language="bash" code={visiblePreview.revoke_command} highlight={false} className="min-w-0 [&_pre]:[overflow-wrap:anywhere]" />
        </Disclosure>
        {saved && error && <div className="space-y-2"><p className="text-xs leading-5 text-muted-foreground">{t("remote.pair.retryHint")}</p>
          <Disclosure summaryClassName="flex min-h-9 items-center gap-2 rounded-xl text-xs text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" contentClassName="pt-2"
            summary={<><ChevronDown aria-hidden className="h-3.5 w-3.5 shrink-0 transition-transform group-data-[state=open]/disclosure:rotate-180 motion-reduce:transition-none" />{t("remote.pair.route")}</>}>{routeSettings}</Disclosure>
        </div>}
      </div> : restartAvailable ? null : <>
        {manual && <div className="space-y-2 pt-4"><label htmlFor={codeId} className="sr-only">{t("remote.pair.code")}</label>
          <Textarea ref={manualInput} id={codeId} value={code} onChange={(event) => onCodeChange(event.target.value)} placeholder="nbpc1.…" autoComplete="off" spellCheck={false} disabled={busy || expired} className="min-h-20 resize-none break-all font-mono text-xs" />
        </div>}
        <div>
          <DisclosureContent id={panelId} open={panel === "command" && !!request?.command} className="pt-4">
            <div className="rounded-2xl bg-muted/50 p-3">
              <code className="block max-h-32 select-text overflow-y-auto text-[11px] leading-5 [overflow-wrap:anywhere]" aria-label={t("remote.pair.command")}>{request?.command}</code>
            </div>
          </DisclosureContent>
          <DisclosureContent open={panel === "help"} className="pt-4">
            <div className="space-y-2 rounded-2xl bg-muted/50 p-3 text-xs leading-5 text-muted-foreground">
              <p className="font-medium text-foreground">{t("remote.pair.helpTitle")}</p>
              <p>{t("remote.pair.requirements")}</p>
              <p>{t("remote.pair.runHint")}</p>
              <p>{t("remote.pair.validityHint")}</p>
            </div>
          </DisclosureContent>
        </div>
      </>}
      <AnimatedPresencePanel open={Boolean(expired && !saved)}>
        {expired && !saved ? <p role="status" className="mt-4 text-xs leading-5 text-muted-foreground">{t("remote.pair.expired")}</p> : null}
      </AnimatedPresencePanel>
      <AnimatedPresencePanel open={Boolean(error)}>
        {error ? <RemoteAlert spaced message={t(error, { defaultValue: t("remote.errors.unknown") })} /> : null}
      </AnimatedPresencePanel>
    </div>
    <div className={visiblePreview ? "remote-dialog-actions shrink-0 pt-5" : "flex shrink-0 flex-col gap-2 pt-5"}>
      {visiblePreview && (!saved ? <Button className="remote-action" variant="ghost" disabled={busy} onClick={onBack}><ArrowLeft className="mr-1 h-4 w-4" />{t("remote.back")}</Button>
          : <Button className="remote-action" variant="ghost" onClick={onCancel}>{t("common.cancel")}</Button>
      )}
      <Button variant={showCopied ? "outline" : "default"} className={showCopied ? "remote-action bg-transparent" : "remote-action"}
        aria-label={t(label)} aria-busy={pending} disabled={busy || waitingForLocal || !ready} onClick={() => submit()}>
        {showBusy ? <LoadingRing className="mr-2 h-4 w-4 shrink-0" /> : showIllustration && <MorphCopyIcon copied={showCopied} className="mr-2 h-4 w-4 shrink-0" />}
        <span role="status" className="min-w-0"><BlurMorph contentKey={label}>{t(label)}</BlurMorph></span>
      </Button>
      {!visiblePreview && <div className="remote-pair-alternatives -mx-3 gap-1">
        {!restartAvailable && request?.command ? manual ? <Button className="remote-action" variant="ghost" size="sm" disabled={busy} onClick={() => onManualChange(false)}>{t("remote.back")}</Button>
          : <Button variant="ghost" size="sm" className="remote-action justify-start text-left text-xs text-muted-foreground" disabled={expired} aria-expanded={panel === "command"} aria-controls={panelId} onClick={() => onPanelChange(panel === "command" ? null : "command")}>{t("remote.pair.showCommand")}</Button> : <span />}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="ghost" size="sm" className="remote-action justify-end text-right text-xs text-muted-foreground">{t("remote.pair.otherWays")}<ChevronDown aria-hidden="true" className="ml-1 h-3.5 w-3.5 shrink-0" /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end" onCloseAutoFocus={(event) => {
            if (focusManual.current) { event.preventDefault(); focusManual.current = false; manualInput.current?.focus(); }
          }}>
            <DropdownMenuItem disabled={!request || busy || expired || restartAvailable} onSelect={() => { focusManual.current = true; onManualChange(true); }}>{t("remote.pair.pasteInstead")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={onSSH}>{t("remote.pair.useSSH")}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={restartAvailable} onSelect={() => onPanelChange(panel === "help" ? null : "help")}>{t("remote.pair.helpTitle")}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>}
    </div>
  </div>;
}

function RemoteConnectionIllustration({ active = false }: { active?: boolean }) {
  const animateCable = useMotionAllowed() && active;
  const pulse = { duration: 1.75, repeat: Infinity, ease: "easeInOut" } as const;
  const cable = { d: "M78 51 C111 65 114 28 146 36", strokeWidth: "2.5" };
  return <svg viewBox="0 0 208 88" width="184" height="78" aria-hidden="true" focusable="false" className="mx-auto mb-4 shrink-0 text-foreground/70" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path {...cable} className="text-muted-foreground/50" />
    {animateCable && <m.path {...cable} className="text-emerald-500/85 dark:text-emerald-400/85" strokeDasharray="12 72"
      initial={{ strokeDashoffset: 84, opacity: 0 }} animate={{ strokeDashoffset: [84, 0], opacity: [0, 1, 1, 0] }}
      transition={pulse} />}
    <rect x="10" y="25" width="68" height="43" rx="3" />
    <path d="M4 68 H84 V70 A5 5 0 0 1 79 75 H9 A5 5 0 0 1 4 70 Z" />
    <g className="text-muted-foreground">
      <rect x="27" y="34" width="34" height="26" rx="2" />
      <path d="M32 39 h.01 M36 39 h.01 M40 39 h.01" strokeWidth="2.5" />
    </g>
    <rect x="146" y="10" width="50" height="70" rx="3" />
    <image href="/brand/nanobot_mark.svg" x="155" y="17" width="32" height="32" />
    <path d="M146 53 H196 M146 66 H196 M152 60 H177 M152 73 H177 M152 80 V83 H158 V80 M184 80 V83 H190 V80" />
    {[60, 73].map((cy, index) => animateCable
      ? <m.circle key={cy} cx="188" cy={cy} r="1.8" className="text-emerald-500 dark:text-emerald-400"
          animate={{ opacity: [0.4, 1, 0.4] }} transition={index ? { ...pulse, delay: 0.35 } : pulse} />
      : <circle key={cy} cx="188" cy={cy} r="1.8" />)}
  </svg>;
}
