import { Check, ChevronDown, Info, Trash2, TriangleAlert, type IconComponent } from "@/icons";
import { createContext, isValidElement, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from "react";

import { motion } from "motion/react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import "./toast.css";

const TOAST_NOTICE_MS = 3_000;
export const TOAST_ACTION_MS = 8_000;

export type ToastController = {
  update: (next: ToastNotice) => void;
  dismiss: () => void;
};

type ToastAction = {
  label: string;
  run: () => void | ToastNotice;
  tone?: "default" | "destructive";
  disabled?: boolean;
};

export type ToastNotice = {
  statusId?: string;
  icon?: IconComponent | ReactElement;
  iconClassName?: string;
  message: string;
  detail?: string;
  tone: "success" | "error" | "pending" | "info";
  dedupeKey?: string;
  persistent?: boolean;
  details?: {
    label: string;
    render: (controller: ToastController) => ReactNode;
  };
  action?: ToastAction;
  secondaryAction?: { label: string; run?: () => void };
  onExpire?: () => void;
};

function toastDurationMs(notice: Pick<ToastNotice, "action">) {
  return notice.action ? TOAST_ACTION_MS : TOAST_NOTICE_MS;
}

type ToastEntry = ToastNotice & { id: number; step: number };
const ToastContext = createContext<((notice: ToastNotice) => ToastController) | null>(null);
export const useToast = () => useContext(ToastContext);

const ToastHostContext = createContext<{ collisionBoundary: HTMLElement | null; unavailable: boolean }>({ collisionBoundary: null, unavailable: false });
const LocalToastEntries = createContext<ReactNode>(null);
type LocalSurface = "thread" | "preview" | "catalog";

function ToastViewport({ children, surface = "global" }: { children: ReactNode; surface?: LocalSurface | "global" }) {
  const local = surface !== "global";
  const threadVisible = useThreadVisibility();
  const [hostHidden, setHostHidden] = useState(false);
  const unavailable = hostHidden || (local && !threadVisible);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const host = useMemo(() => ({
    collisionBoundary: local ? viewport?.parentElement ?? null : null,
    unavailable,
  }), [local, viewport, unavailable]);
  useLayoutEffect(() => {
    const visibilityTree: HTMLElement[] = [];
    if (!viewport) return;
    for (let node: HTMLElement | null = viewport; node; node = node.parentElement) visibilityTree.push(node);
    // Radix dialogs/sheets hide the surrounding tree; inactive remote hosts are inert.
    const update = () => setHostHidden(document.visibilityState === "hidden" || visibilityTree.some((node) => (
      node.getAttribute("aria-hidden") === "true" || node.hasAttribute("inert")
    )));
    const observer = new MutationObserver(update);
    for (const node of visibilityTree) observer.observe(node, { attributeFilter: ["aria-hidden", "inert"] });
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [viewport]);
  return <ToastHostContext.Provider value={host}>
    <div ref={setViewport} data-toast-viewport={surface}
      className={`pointer-events-none inset-x-3 z-50 mx-auto flex max-w-[min(calc(100vw-1.5rem),36rem)] flex-col items-center gap-2 ${local && surface !== "catalog" ? "absolute top-3" : "fixed top-[calc(0.75rem+env(safe-area-inset-top))] [.native-host_&]:top-12"}`}
      style={unavailable ? { visibility: "hidden" } : undefined}>
      {children}
    </div>
  </ToastHostContext.Provider>;
}

/** Place inside the positioned conversation panel, outside its scrolling transcript. */
export function ThreadToastViewport({ children }: { children?: ReactNode }) {
  return <LocalToastViewport surface="thread">{children}</LocalToastViewport>;
}

export function LocalToastViewport({ surface, children }: { surface: LocalSurface; children?: ReactNode }) {
  const entries = useContext(LocalToastEntries);
  return <ToastViewport surface={surface}>{children}{entries}</ToastViewport>;
}

type CardNotice = Omit<ToastNotice, "details"> & { details?: { label: string; render: () => ReactNode } };

function ToastCard({ notice, step, paused, unavailable, onAction, onSecondaryAction, onHoverChange, onFocusChange }: {
  notice: CardNotice;
  step: number;
  paused: boolean;
  unavailable: boolean;
  onAction: () => void;
  onSecondaryAction: () => void;
  onHoverChange?: (hovered: boolean) => void;
  onFocusChange?: (focused: boolean) => void;
}) {
  const { collisionBoundary } = useContext(ToastHostContext);
  const { statusId, icon, iconClassName, message, detail, tone, persistent, details, action, secondaryAction } = notice;
  const [detailsOpen, setDetailsOpen] = useState(false);
  useEffect(() => {
    if (!details || unavailable) setDetailsOpen(false);
  }, [details, unavailable]);
  const customIcon = isValidElement(icon) ? icon : null;
  const Icon: IconComponent = !icon || isValidElement(icon)
    ? (tone === "error" ? TriangleAlert : tone === "pending" ? Trash2 : tone === "info" ? Info : Check)
    : icon as IconComponent;
  const hasActions = Boolean(action || secondaryAction);
  const interactive = Boolean(hasActions || details);
  const recoveryPair = persistent && !details && action && secondaryAction;
  return (
    <Popover open={Boolean(details) && detailsOpen} onOpenChange={setDetailsOpen}>
      <PopoverAnchor asChild>
        <div
          className={`toast-card isolate relative flex min-h-10 max-w-full items-center gap-2 ${interactive ? "py-1 ps-3.5 pe-1.5" : "py-1 ps-3 pe-4"}${interactive ? " pointer-events-auto" : ""}`}
          style={{
            "--toast-duration": `${toastDurationMs(notice)}ms`,
            "--toast-play-state": paused ? "paused" : "running",
          } as CSSProperties}
          onPointerEnter={(event) => { if (event.pointerType !== "touch") onHoverChange?.(true); }}
          onPointerLeave={() => onHoverChange?.(false)}
          onFocus={() => onFocusChange?.(true)}
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) onFocusChange?.(false); }}
          data-toast-tone={tone}
          data-toast-timed={persistent ? "false" : "true"}
          data-toast-has-action={action ? "true" : undefined}
        >
          <BlurMorph contentKey={`${tone}-${step}`} variant="icon" className="shrink-0">
            {customIcon ?? <Icon aria-hidden="true" size={15} className={`shrink-0${iconClassName ? ` ${iconClassName}` : ""}`} />}
          </BlurMorph>
          <div id={statusId} role={tone === "error" ? "alert" : "status"} className="min-w-0 truncate text-sm leading-5">
            <span key={step} className={step > 0 ? "toast-step-update" : undefined}>
              <span className={detail ? "text-muted-foreground" : "font-medium"}>{message}</span>
              {detail && <><span className="inline-block w-1.5"> </span><span className="font-medium">{detail}</span></>}
            </span>
          </div>
          {details && (
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 shrink-0 gap-1 rounded-full bg-muted/65 ps-3 pe-2 text-sm font-medium leading-5 tabular-nums text-foreground/85 hover:bg-muted hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground"
              >
                <span>{details.label}</span>
                <ChevronDown
                  className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${detailsOpen ? "rotate-180" : ""}`}
                  aria-hidden="true"
                />
              </Button>
            </PopoverTrigger>
          )}
          {details && hasActions && (
            <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border/80" />
          )}
          {hasActions && (
            <div className={`flex max-w-full shrink-0 flex-wrap items-center justify-end${details ? "" : " -ms-1"} ${recoveryPair ? "toast-recovery-actions" : "gap-0.5"}`}>
              {secondaryAction && (
                <Button
                  key={`secondary-${step}`}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onSecondaryAction}
                  className="h-auto min-h-7 max-w-full shrink-0 whitespace-normal rounded-full px-3 py-1 text-left text-sm leading-5 text-muted-foreground hover:text-foreground"
                >
                  {secondaryAction.label}
                </Button>
              )}
              {action && (
                <Button
                  key={`action-${step}`}
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={action.disabled}
                  onClick={onAction}
                  className={action.tone === "destructive"
                    ? "h-auto min-h-7 max-w-full shrink-0 whitespace-normal rounded-full px-3 py-1 text-left text-sm font-medium leading-5 text-destructive hover:bg-destructive/10 hover:text-destructive"
                    : "h-auto min-h-7 max-w-full shrink-0 whitespace-normal rounded-full px-3 py-1 text-left text-sm font-medium leading-5 text-content-link hover:text-content-link-hover"}
                >
                  {action.label}
                </Button>
              )}
            </div>
          )}
        </div>
      </PopoverAnchor>
      {details && (
        <PopoverContent
          align="center"
          side="bottom"
          sideOffset={8}
          collisionBoundary={collisionBoundary}
          style={collisionBoundary ? { minWidth: 0, maxWidth: "var(--radix-popover-content-available-width)" } : undefined}
          className="w-[var(--radix-popover-trigger-width)] min-w-[min(calc(100vw-1.5rem),21rem)] max-w-[calc(100vw-1.5rem)] rounded-panel border border-border bg-popover p-0 shadow-[0_1px_2px_rgb(0_0_0/0.04),0_12px_32px_-10px_rgb(0_0_0/0.18)] dark:shadow-[0_1px_2px_rgb(0_0_0/0.2),0_14px_34px_-8px_rgb(0_0_0/0.48)]"
        >
          {details.render()}
        </PopoverContent>
      )}
    </Popover>
  );
}

type ToastFinishReason = "action" | "secondary" | "expired";

function TimedToast({ entry, finish, update, dismiss }: {
  entry: ToastEntry;
  finish: (entry: ToastEntry, reason: ToastFinishReason) => void;
  update: (entry: ToastEntry, next: ToastNotice) => void;
  dismiss: (entry: ToastEntry) => void;
}) {
  const { unavailable } = useContext(ToastHostContext);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const { t } = useTranslation();
  const persistent = entry.tone === "error" || Boolean(entry.persistent);
  const secondaryAction = entry.secondaryAction ?? (entry.tone === "error" ? { label: t("common.dismiss") } : undefined);
  const paused = persistent || unavailable || hovered || focused;
  const remaining = useRef(toastDurationMs(entry));
  useLayoutEffect(() => {
    setHovered(false);
    setFocused(false);
    remaining.current = toastDurationMs(entry);
  }, [entry.step]);
  useLayoutEffect(() => {
    if (!unavailable) return;
    setHovered(false);
    setFocused(false);
  }, [unavailable]);
  useLayoutEffect(() => {
    if (paused) return;
    const start = performance.now();
    const timer = window.setTimeout(() => finish(entry, "expired"), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (performance.now() - start));
    };
  }, [entry, finish, paused]);
  const controller = useMemo<ToastController>(() => ({
    update: (next) => update(entry, next),
    dismiss: () => dismiss(entry),
  }), [dismiss, entry, update]);

  const details = entry.details && { label: entry.details.label, render: () => entry.details?.render(controller) };
  return <ToastCard notice={{ ...entry, persistent, details, secondaryAction }} step={entry.step} paused={paused} unavailable={unavailable}
    onAction={() => finish(entry, "action")}
    onSecondaryAction={() => finish(entry, "secondary")}
    onHoverChange={!persistent && entry.action ? setHovered : undefined}
    onFocusChange={!persistent && entry.action ? setFocused : undefined} />;
}

/** A state-owned decision: it leaves the viewport when its owner unmounts, never on a timer. */
export function PersistentToast({ details, ...notice }: Pick<ToastNotice, "statusId" | "icon" | "iconClassName" | "message" | "detail" | "tone" | "action" | "secondaryAction"> & {
  details?: { label: string; content: ReactNode };
}) {
  const { unavailable } = useContext(ToastHostContext);
  return <ToastCard notice={{ ...notice, persistent: true, details: details && { label: details.label, render: () => details.content } }}
    step={0} paused unavailable={unavailable}
    onAction={() => notice.action?.run()} onSecondaryAction={() => notice.secondaryAction?.run?.()} />;
}

// Repeated plain errors need only one alert. Recovery callbacks need an explicit
// identity; never merge time-limited Undo or notices with expiry side effects.
function canCoalesce(notice: ToastNotice) {
  if (notice.onExpire) return false;
  if (notice.dedupeKey) return notice.tone === "error" || !notice.action || notice.persistent;
  return notice.tone === "error" && !notice.action && !notice.secondaryAction && !notice.details;
}

export function ToastProvider({ children, scopeKey }: { children: ReactNode; scopeKey?: string | null }) {
  const nextId = useRef(0);
  // Late callbacks retain the old queue, not the new conversation's viewport.
  const live = useMemo(() => new Map<number, ToastEntry>(), [scopeKey]);
  const [, publish] = useReducer((version: number) => version + 1, 0);
  const update = useCallback((entry: ToastEntry, next: ToastNotice) => {
    const current = live.get(entry.id);
    if (!current || current.step !== entry.step) return;
    live.set(entry.id, { ...next, id: entry.id, step: current.step + 1 });
    publish();
  }, [live]);
  const dismiss = useCallback((entry: ToastEntry) => {
    const current = live.get(entry.id);
    if (!current || current.step !== entry.step) return;
    live.delete(entry.id);
    publish();
  }, [live]);
  const show = useCallback((notice: ToastNotice): ToastController => {
    if (canCoalesce(notice)) {
      for (const [id, entry] of live) {
        if (!canCoalesce(entry)) continue;
        if (notice.dedupeKey ? entry.dedupeKey === notice.dedupeKey
          : !entry.dedupeKey && entry.message === notice.message && entry.detail === notice.detail) live.delete(id);
      }
    }
    const entry = { ...notice, id: ++nextId.current, step: 0 };
    live.set(entry.id, entry);
    publish();
    // A late acknowledgement cannot replace a notice the user already acted on.
    return { update: next => update(entry, next), dismiss: () => dismiss(entry) };
  }, [dismiss, live, update]);
  const finish = useCallback((entry: ToastEntry, reason: ToastFinishReason) => {
    const current = live.get(entry.id);
    if (!current || current.step !== entry.step) return;
    if (reason === "action") {
      const next = current.action?.run();
      if (next) {
        live.set(entry.id, { ...next, id: entry.id, step: current.step + 1 });
        publish();
        return;
      }
    }
    live.delete(entry.id);
    publish();
    if (reason === "secondary") current.secondaryAction?.run?.();
    else if (reason === "expired") current.onExpire?.();
  }, [live]);
  const cards = [...live.values()].map((entry) => (
    <motion.div
      key={entry.id}
      layout="position"
      transition={MOTION_SPRINGS.smooth}
      className="max-w-full"
    >
      <TimedToast entry={entry} finish={finish} update={update} dismiss={dismiss} />
    </motion.div>
  ));
  return <ToastContext.Provider value={show}>
    {scopeKey === undefined ? <>{children}<ToastViewport>{cards}</ToastViewport></>
      : <LocalToastEntries.Provider value={cards}>{children}</LocalToastEntries.Provider>}
  </ToastContext.Provider>;
}
