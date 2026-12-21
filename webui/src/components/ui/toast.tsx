import { Check, ChevronDown, Info, Trash2, TriangleAlert, type IconComponent } from "@/icons";
import { Children, createContext, isValidElement, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { AnimatePresence, m } from "motion/react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { MOTION_EASE, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import { markKeyboardFocus } from "@/lib/focus-modality";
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

const ToastHostContext = createContext<{ collisionBoundary: HTMLElement | null; unavailable: boolean; modalTrapped?: boolean }>({ collisionBoundary: null, unavailable: false });
const LocalToastEntries = createContext<ReactNode>(null);
type LocalSurface = "thread" | "preview" | "catalog";
type ToastSurface = LocalSurface | "global" | "settings-restart";

const TOAST_FOCUSABLE_SELECTOR = 'button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])';

const toastKeyboardControllers = new WeakMap<
  Document,
  { count: number; returnFocus: HTMLElement | null; teardown: () => void }
>();

function getVisibleToastFocusables(doc: Document): HTMLElement[] {
  const priority = (surface: string | undefined) => {
    if (surface === "catalog") return 0;
    if (surface === "global") return 1;
    if (surface === "settings-restart") return 2;
    return 3;
  };
  const viewports = Array.from(doc.querySelectorAll<HTMLElement>("[data-toast-viewport]"))
    .filter((node) => node.style.visibility !== "hidden" && !node.hasAttribute("hidden"))
    .sort((a, b) => priority(a.dataset.toastViewport) - priority(b.dataset.toastViewport));
  const targets: HTMLElement[] = [];
  for (const viewport of viewports) {
    targets.push(...Array.from(viewport.querySelectorAll<HTMLElement>(TOAST_FOCUSABLE_SELECTOR)));
  }
  return targets;
}

function registerToastKeyboardShortcut(doc: Document): () => void {
  const existing = toastKeyboardControllers.get(doc);
  if (existing) {
    existing.count += 1;
    return () => {
      existing.count -= 1;
      if (existing.count === 0) {
        existing.teardown();
        toastKeyboardControllers.delete(doc);
      }
    };
  }

  const onFocusOut = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-toast-viewport], [data-toast-popover]")) {
      event.stopPropagation();
    }
  };

  const controller = {
    count: 1,
    returnFocus: null as HTMLElement | null,
    teardown: () => {
      doc.removeEventListener("keydown", onKeyDown, true);
      doc.body?.removeEventListener("focusout", onFocusOut);
    },
  };

  const restoreFocus = () => {
    const previous = controller.returnFocus;
    controller.returnFocus = null;
    if (previous?.isConnected) {
      previous.focus({ preventScroll: true });
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    if (event.key === "F8" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const targets = getVisibleToastFocusables(doc);
      if (targets.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const active = doc.activeElement;
      if (active instanceof HTMLElement && !active.closest("[data-toast-viewport]")) {
        controller.returnFocus = active;
      }
      markKeyboardFocus(doc);
      targets[0].focus();
      return;
    }

    const active = doc.activeElement;
    if (!(active instanceof HTMLElement)) return;
    const activeViewport = active.closest<HTMLElement>("[data-toast-viewport]");
    if (!activeViewport) return;

    if (event.key === "Escape") {
      if (active.getAttribute("aria-expanded") === "true") return;
      event.preventDefault();
      event.stopPropagation();
      restoreFocus();
      return;
    }

    if (event.key === "Tab" && hasActiveModalDialog(doc)) {
      const targets = getVisibleToastFocusables(doc);
      const index = targets.indexOf(active);
      if (index === -1) return;
      const nextIndex = index + (event.shiftKey ? -1 : 1);
      event.preventDefault();
      event.stopPropagation();
      if (nextIndex >= 0 && nextIndex < targets.length) {
        markKeyboardFocus(doc);
        targets[nextIndex].focus();
      } else {
        restoreFocus();
      }
    }
  };

  doc.addEventListener("keydown", onKeyDown, true);
  doc.body?.addEventListener("focusout", onFocusOut);
  toastKeyboardControllers.set(doc, controller);

  return () => {
    controller.count -= 1;
    if (controller.count === 0) {
      controller.teardown();
      toastKeyboardControllers.delete(doc);
    }
  };
}

function hasActiveModalDialog(doc: Document): boolean {
  for (const node of doc.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')) {
    if (node.dataset.state !== "closed" && !node.closest('[data-aria-hidden="true"], [inert], [hidden], [data-radix-popper-content-wrapper]')
      && (!node.closest("#root") || node.closest("[data-dialog-backdrop]"))) return true;
  }
  return false;
}

export function ToastViewport({ children, surface = "global" }: { children: ReactNode; surface?: ToastSurface }) {
  const local = surface !== "global" && surface !== "settings-restart";
  const threadVisible = useThreadVisibility();
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  const [viewportNode, setViewportNode] = useState<HTMLDivElement | null>(null);
  const [state, setState] = useState({ hidden: false, modalTrapped: false });
  const unavailable = state.hidden || (local && !threadVisible);
  const hostEl = !anchor || !local ? null
    : surface === "catalog" ? (anchor.closest<HTMLElement>('[role="dialog"]') ?? anchor.parentElement) : anchor.parentElement;
  const [frame, setFrame] = useState<{ left: number; right: number; "--toast-host-top"?: string }>();
  const hasContent = Children.toArray(children).length > 0;
  const host = useMemo(() => ({
    collisionBoundary: local && surface !== "catalog" ? hostEl : null,
    unavailable,
    modalTrapped: state.modalTrapped,
  }), [local, surface, hostEl, unavailable, state.modalTrapped]);
  useLayoutEffect(() => {
    if (!anchor) return;
    const doc = anchor.ownerDocument;
    const topbar = hasContent ? doc.querySelector<HTMLElement>("[data-workspace-topbar]") : null;
    const ancestors: HTMLElement[] = [];
    for (let node = anchor.parentElement; node; node = node.parentElement) ancestors.push(node);
    const update = () => {
      const inactive = doc.visibilityState === "hidden" || ancestors.some((node) => (
        node.hasAttribute("inert") || node.hasAttribute("hidden") || node.classList.contains("hidden")
        || (node.getAttribute("aria-hidden") === "true" && !node.hasAttribute("data-aria-hidden"))
      ));
      const modalCovered = [anchor, ...ancestors].some((node) => node.getAttribute("data-aria-hidden") === "true")
        && hasActiveModalDialog(doc);
      const menuOpen = topbar?.dataset.workspaceTopbar === "mobile"
        && !!topbar.querySelector('[aria-haspopup="menu"][aria-expanded="true"]');
      const hidden = inactive || (local && modalCovered) || menuOpen;
      setState((prev) => (prev.hidden === hidden && prev.modalTrapped === modalCovered ? prev : { hidden, modalTrapped: modalCovered }));
    };
    const observer = new MutationObserver(update);
    observer.observe(anchor, { attributeFilter: ["data-aria-hidden"] });
    if (topbar) observer.observe(topbar, { subtree: true, attributeFilter: ["aria-expanded", "data-workspace-topbar"] });
    for (const node of ancestors) observer.observe(node, { attributeFilter: ["aria-hidden", "data-aria-hidden", "inert", "hidden", "class"] });
    if (doc.body) observer.observe(doc.body, { childList: true });
    doc.addEventListener("visibilitychange", update);
    update();
    return () => { observer.disconnect(); doc.removeEventListener("visibilitychange", update); };
  }, [anchor, surface, hasContent]);
  useLayoutEffect(() => {
    if (!hostEl || !hasContent || unavailable) { setFrame(undefined); return; }
    const doc = hostEl.ownerDocument;
    const update = () => {
      const rect = hostEl.getBoundingClientRect();
      const vw = doc.documentElement.clientWidth || window.innerWidth;
      if (rect.width <= 0 || vw <= 24) { setFrame(undefined); return; }
      const left = Math.min(Math.max(12, Math.round(rect.left + 12)), vw - 12);
      const right = Math.max(12, vw - Math.max(left, Math.min(vw - 12, Math.round(rect.right - 12))));
      const top = surface === "catalog" || rect.top <= 0 ? undefined : `${Math.round(rect.top + 12)}px`;
      setFrame((prev) => prev?.left === left && prev.right === right && prev["--toast-host-top"] === top
        ? prev : { left, right, "--toast-host-top": top });
    };
    update();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    ro?.observe(hostEl); ro?.observe(doc.documentElement);
    window.addEventListener("resize", update);
    doc.addEventListener("scroll", update, true);
    hostEl.addEventListener("transitionend", update);
    hostEl.addEventListener("animationend", update);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", update);
      doc.removeEventListener("scroll", update, true);
      hostEl.removeEventListener("transitionend", update);
      hostEl.removeEventListener("animationend", update);
    };
  }, [hostEl, surface, hasContent, unavailable]);
  useLayoutEffect(() => {
    if (!viewportNode || !hasContent || unavailable) return;
    const clearAriaHidden = () => {
      if (viewportNode.getAttribute("aria-hidden") === "true") {
        viewportNode.removeAttribute("aria-hidden");
      }
      if (viewportNode.getAttribute("data-aria-hidden") === "true") {
        viewportNode.removeAttribute("data-aria-hidden");
      }
    };
    clearAriaHidden();
    const observer = new MutationObserver(clearAriaHidden);
    observer.observe(viewportNode, { attributeFilter: ["aria-hidden", "data-aria-hidden"] });
    const unregisterShortcut = registerToastKeyboardShortcut(viewportNode.ownerDocument);
    return () => {
      observer.disconnect();
      unregisterShortcut();
    };
  }, [viewportNode, hasContent, unavailable]);

  const body = anchor?.ownerDocument.body ?? (typeof document !== "undefined" ? document.body : null);
  const stopOutsideDismiss = (event: { nativeEvent: Event }) => event.nativeEvent.stopPropagation();
  return <ToastHostContext.Provider value={host}>
    <span ref={setAnchor} data-toast-anchor={surface} hidden aria-hidden="true" />
    {body && createPortal(
      <div ref={setViewportNode} data-toast-viewport={surface} aria-live="polite" aria-keyshortcuts={hasContent && !unavailable ? "F8" : undefined} onPointerDown={stopOutsideDismiss} onFocus={stopOutsideDismiss}
        className="pointer-events-none fixed inset-x-3 z-[90] mx-auto flex max-w-[min(calc(100vw-1.5rem),36rem)] flex-col items-center gap-2"
        style={unavailable ? { ...frame, visibility: "hidden" } : frame}>
        {children}
      </div>,
      body,
    )}
  </ToastHostContext.Provider>;
}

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
            <span aria-hidden="true" className="toast-actions-divider mx-0.5 h-4 w-px shrink-0 bg-border/80" />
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
                  className="h-auto min-h-7 max-w-full shrink-0 whitespace-normal rounded-full px-3 py-1 text-start text-sm leading-5 text-muted-foreground hover:text-foreground"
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
                    ? "h-auto min-h-7 max-w-full shrink-0 whitespace-normal rounded-full px-3 py-1 text-start text-sm font-medium leading-5 text-destructive hover:bg-destructive/10 hover:text-destructive"
                    : "h-auto min-h-7 max-w-full shrink-0 whitespace-normal rounded-full px-3 py-1 text-start text-sm font-medium leading-5 text-content-link hover:text-content-link-hover"}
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
          data-toast-popover=""
          portalContainer={typeof document !== "undefined" ? document.body : null}
          onPointerDown={(event) => event.nativeEvent.stopPropagation()}
          onFocus={(event) => event.nativeEvent.stopPropagation()}
          align="center"
          side="bottom"
          sideOffset={8}
          collisionBoundary={collisionBoundary}
          style={collisionBoundary ? { minWidth: 0, maxWidth: "var(--radix-popover-content-available-width)" } : undefined}
          className="z-[90] w-[var(--radix-popover-trigger-width)] min-w-[min(calc(100vw-1.5rem),21rem)] max-w-[calc(100vw-1.5rem)] rounded-panel border border-border bg-popover p-0 shadow-[0_1px_2px_rgb(0_0_0/0.04),0_12px_32px_-10px_rgb(0_0_0/0.18)] dark:shadow-[0_1px_2px_rgb(0_0_0/0.2),0_14px_34px_-8px_rgb(0_0_0/0.48)]"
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
  const { unavailable, modalTrapped } = useContext(ToastHostContext);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const { t } = useTranslation();
  const persistent = entry.tone === "error" || Boolean(entry.persistent);
  const secondaryAction = entry.secondaryAction ?? (entry.tone === "error" ? { label: t("common.dismiss") } : undefined);
  const paused = persistent || unavailable || (Boolean(entry.action) && Boolean(modalTrapped)) || hovered || focused;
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

export function PersistentToast({ details, ...notice }: Pick<ToastNotice, "statusId" | "icon" | "iconClassName" | "message" | "detail" | "tone" | "action" | "secondaryAction"> & {
  details?: { label: string; content: ReactNode };
}) {
  const { unavailable } = useContext(ToastHostContext);
  return <ToastCard notice={{ ...notice, persistent: true, details: details && { label: details.label, render: () => details.content } }}
    step={0} paused unavailable={unavailable}
    onAction={() => notice.action?.run()} onSecondaryAction={() => notice.secondaryAction?.run?.()} />;
}

function canCoalesce(notice: ToastNotice) {
  if (notice.onExpire) return false;
  if (notice.dedupeKey) return notice.tone === "error" || !notice.action || notice.persistent;
  return notice.tone === "error" && !notice.action && !notice.secondaryAction && !notice.details;
}

export function ToastProvider({ children, scopeKey }: { children: ReactNode; scopeKey?: string | null }) {
  const motionAllowed = useMotionAllowed();
  const nextId = useRef(0);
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
    <m.div
      key={entry.id}
      layout="position"
      data-motion-managed={motionAllowed ? "true" : undefined}
      initial={motionAllowed ? { opacity: 0, y: -8, scale: 0.96, filter: "blur(3px)" } : false}
      animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
      exit={motionAllowed
        ? {
            opacity: 0,
            y: -6,
            scale: 0.96,
            filter: "blur(2px)",
            pointerEvents: "none",
            transition: { duration: 0.15, ease: MOTION_EASE },
          }
        : undefined}
      transition={MOTION_SPRINGS.smooth}
      className="max-w-full"
    >
      <TimedToast entry={entry} finish={finish} update={update} dismiss={dismiss} />
    </m.div>
  ));
  const renderedCards = motionAllowed
    ? <AnimatePresence initial={false}>{cards}</AnimatePresence>
    : cards;
  return <ToastContext.Provider value={show}>
    {scopeKey === undefined ? <>{children}<ToastViewport>{renderedCards}</ToastViewport></>
      : <LocalToastEntries.Provider value={renderedCards}>{children}</LocalToastEntries.Provider>}
  </ToastContext.Provider>;
}
