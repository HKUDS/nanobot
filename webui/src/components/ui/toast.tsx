import { Check, ChevronDown, Info, Trash2, TriangleAlert, type IconComponent } from "@/icons";
import { Children, createContext, isValidElement, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { m } from "motion/react";
import { useTranslation } from "react-i18next";

import { Button } from "./button";
import { watchLayout } from "./dom-effects";
import { MOTION_SPRINGS } from "./motion-presets";
import { BlurMorph } from "./motion-primitives";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "./popover";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import { markKeyboardFocus } from "@/lib/focus-modality";
import "./toast.css";

export const TOAST_NOTICE_MS = 3_000;
export const TOAST_ACTION_MS = 8_000;
export const MAX_VISIBLE_TOASTS = 3;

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
  secondaryAction?: { label: string; run?: () => void; disabled?: boolean };
  onExpire?: () => void;
};

type ToastEntry = ToastNotice & {
  id: number;
  step: number;
  controller: ToastController;
  finish: (reason: "action" | "secondary" | "expired" | "dismiss" | ToastNotice) => void;
};
const ToastContext = createContext<((notice: ToastNotice) => ToastController) | null>(null);
export const useToast = () => useContext(ToastContext);

const ToastHostContext = createContext<{ collisionBoundary: HTMLElement | null; unavailable: boolean; modalTrapped?: boolean }>({ collisionBoundary: null, unavailable: false });
const LocalToastEntries = createContext<ReactNode>(null);
type LocalSurface = "thread" | "preview" | "catalog";
type ToastSurface = LocalSurface | "global" | "settings-restart";

const viewportSelector = "[data-toast-viewport]";
const toastPriority = ["catalog", "global", "settings-restart"];
function priority(node: HTMLElement) {
  const rank = toastPriority.indexOf(node.dataset.toastViewport ?? "");
  return rank < 0 ? toastPriority.length : rank;
}

function toastTargets(doc: Document) {
  return [...doc.querySelectorAll<HTMLElement>(viewportSelector)]
    .filter(node => node.style.visibility !== "hidden" && !node.hasAttribute("hidden"))
    .sort((a, b) => priority(a) - priority(b))
    // Start at the newest actionable notice, keeping controls within each card in reading order.
    .flatMap(node => [...node.querySelectorAll<HTMLElement>("[data-toast-tone]")].reverse())
    .flatMap(card => [...card.querySelectorAll<HTMLElement>('button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])')]);
}

function hasActiveModalDialog(doc: Document): boolean {
  for (const node of doc.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')) {
    if (node.dataset.state !== "closed" && !node.closest('[data-aria-hidden="true"], [inert], [hidden], [data-radix-popper-content-wrapper]')
      && (!node.closest("#root") || node.closest("[data-dialog-backdrop]"))) return true;
  }
  return false;
}

// One return target per document, even when several independent viewports are active.
const shortcuts = new WeakMap<Document, ReturnType<typeof installShortcuts>>();
function installShortcuts(doc: Document) {
  let previous: HTMLElement | null = null;
  const onFocusOut = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-toast-viewport], [data-toast-popover]")) {
      event.stopPropagation();
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    const active = doc.activeElement;
    const inside = active instanceof HTMLElement && active.closest(viewportSelector);
    let target: HTMLElement | undefined;
    if (event.key === "F8" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      target = toastTargets(doc)[0];
      if (!target) return;
      if (!inside && active instanceof HTMLElement) previous = active;
    } else if (inside && active instanceof HTMLElement) {
      if (event.key === "Tab" && hasActiveModalDialog(doc)) {
        const targets = toastTargets(doc);
        const index = targets.indexOf(active);
        if (index < 0) return;
        target = targets[index + (event.shiftKey ? -1 : 1)];
      } else if (event.key !== "Escape" || active.getAttribute("aria-expanded") === "true") return;
    } else return;
    event.preventDefault();
    event.stopPropagation();
    if (target) {
      markKeyboardFocus(doc);
      target.focus();
    } else {
      const restore = previous;
      previous = null;
      if (restore?.isConnected) restore.focus({ preventScroll: true });
    }
  };
  doc.addEventListener("keydown", onKeyDown, true);
  doc.body?.addEventListener("focusout", onFocusOut);
  return {
    count: 0,
    teardown() {
      doc.removeEventListener("keydown", onKeyDown, true);
      doc.body?.removeEventListener("focusout", onFocusOut);
      shortcuts.delete(doc);
    },
  };
}

function exposeViewport(node: HTMLElement) {
  const attributeFilter = ["aria-hidden", "data-aria-hidden"];
  const reveal = () => {
    for (const key of attributeFilter) if (node.getAttribute(key) === "true") node.removeAttribute(key);
  };
  reveal();
  const observer = new MutationObserver(reveal);
  observer.observe(node, { attributeFilter });
  const doc = node.ownerDocument;
  const listener = shortcuts.get(doc) ?? installShortcuts(doc);
  shortcuts.set(doc, listener);
  listener.count++;
  return () => {
    observer.disconnect();
    if (--listener.count === 0) listener.teardown();
  };
}

function stopOutsideDismiss(event: { nativeEvent: Event }) {
  event.nativeEvent.stopPropagation();
}

export function ToastViewport({ children, surface = "global" }: { children: ReactNode; surface?: ToastSurface }) {
  const local = surface !== "global" && surface !== "settings-restart";
  const threadVisible = useThreadVisibility();
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [state, setState] = useState({ hidden: false, modalTrapped: false });
  const unavailable = state.hidden || (local && !threadVisible);
  const hostEl = !anchor || !local ? null
    : surface === "catalog" ? (anchor.closest<HTMLElement>('[role="dialog"]') ?? anchor.parentElement) : anchor.parentElement;
  const [frame, setFrame] = useState<{ left: number; right: number; "--toast-host-top"?: string }>();
  const hasContent = Children.toArray(children).length > 0;
  const active = hasContent && !unavailable;
  const host = useMemo(() => ({
    collisionBoundary: local && surface !== "catalog" ? hostEl : null,
    unavailable,
    modalTrapped: state.modalTrapped,
  }), [local, surface, hostEl, unavailable, state.modalTrapped]);

  useLayoutEffect(() => {
    if (!anchor) return;
    const doc = anchor.ownerDocument;
    const topbar = hasContent ? doc.querySelector<HTMLElement>("[data-workspace-topbar]") : null;
    const update = () => {
      const inactive = doc.visibilityState === "hidden" || !!anchor.parentElement?.closest('[inert], [hidden], .hidden, [aria-hidden="true"]:not([data-aria-hidden])');
      const modalTrapped = !!anchor.closest('[data-aria-hidden="true"]') && hasActiveModalDialog(doc);
      const menuOpen = topbar?.dataset.workspaceTopbar === "mobile"
        && !!topbar.querySelector('[aria-haspopup="menu"][aria-expanded="true"]');
      const hidden = inactive || (local && modalTrapped) || menuOpen;
      setState(prev => prev.hidden === hidden && prev.modalTrapped === modalTrapped ? prev : { hidden, modalTrapped });
    };
    const observer = new MutationObserver(update);
    observer.observe(anchor, { attributeFilter: ["data-aria-hidden"] });
    if (topbar) observer.observe(topbar, { subtree: true, attributeFilter: ["aria-expanded", "data-workspace-topbar"] });
    for (let node = anchor.parentElement; node; node = node.parentElement) {
      observer.observe(node, { attributeFilter: ["aria-hidden", "data-aria-hidden", "inert", "hidden", "class"] });
    }
    if (doc.body) observer.observe(doc.body, { childList: true });
    doc.addEventListener("visibilitychange", update);
    update();
    return () => { observer.disconnect(); doc.removeEventListener("visibilitychange", update); };
  }, [anchor, surface, hasContent]);

  useLayoutEffect(() => {
    if (!hostEl || !active) return setFrame(undefined);
    const doc = hostEl.ownerDocument;
    const measure = () => {
      const rect = hostEl.getBoundingClientRect();
      const vw = doc.documentElement.clientWidth || window.innerWidth;
      if (rect.width <= 0 || vw <= 24) return setFrame(undefined);
      const left = Math.min(Math.max(12, Math.round(rect.left + 12)), vw - 12);
      const right = Math.max(12, vw - Math.max(left, Math.min(vw - 12, Math.round(rect.right - 12))));
      const top = surface === "catalog" || rect.top <= 0 ? undefined : `${Math.round(rect.top + 12)}px`;
      setFrame(prev => prev?.left === left && prev.right === right && prev["--toast-host-top"] === top
        ? prev : { left, right, "--toast-host-top": top });
    };
    measure();
    return watchLayout(measure, [hostEl, doc.documentElement], [doc, "scroll", true], [hostEl, "transitionend"], [hostEl, "animationend"]);
  }, [hostEl, surface, active]);
  useLayoutEffect(() => {
    if (viewport && active) return exposeViewport(viewport);
  }, [viewport, active]);

  const body = anchor?.ownerDocument.body ?? (typeof document !== "undefined" ? document.body : null);
  return <ToastHostContext.Provider value={host}>
    <span ref={setAnchor} data-toast-anchor={surface} hidden aria-hidden="true" />
    {body && createPortal(
      <div ref={setViewport} data-toast-viewport={surface} aria-keyshortcuts={active ? "F8" : undefined} onPointerDown={stopOutsideDismiss} onFocus={stopOutsideDismiss}
        className={`pointer-events-none fixed inset-x-3 ${local ? "z-[89]" : "z-[90]"} mx-auto flex max-w-[min(calc(100vw-1.5rem),36rem)] flex-col items-center gap-2`}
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

type PersistentNotice = Pick<ToastNotice, "statusId" | "icon" | "iconClassName" | "message" | "detail" | "tone" | "action" | "secondaryAction"> & {
  busy?: boolean;
  extraAction?: ToastAction;
  details?: { label: string; content: ReactNode };
};

export function PersistentToast(notice: PersistentNotice) {
  return <ToastCard notice={notice} />;
}

const icons = { error: TriangleAlert, pending: Trash2, info: Info, success: Check };
const actionClass = "h-auto min-h-7 max-w-full shrink-0 whitespace-normal rounded-full px-3 py-1 text-start text-sm";

function ToastCard({ notice }: { notice: ToastEntry | PersistentNotice }) {
  const { collisionBoundary, unavailable, modalTrapped } = useContext(ToastHostContext);
  const { t } = useTranslation();
  const generatedId = useId();
  const { statusId = generatedId, icon, iconClassName, message, detail, tone, details, action } = notice;
  const entry = "finish" in notice ? notice : undefined;
  const step = entry?.step ?? 0;
  const persistent = !entry || tone === "error" || !!entry.persistent;
  const secondaryAction = notice.secondaryAction ?? (entry && tone === "error" ? { label: t("common.dismiss") } : undefined);
  const extraAction = !("finish" in notice) ? notice.extraAction : undefined;
  const busy = !("finish" in notice) && Boolean(notice.busy);
  const hasActions = !!(action || extraAction || secondaryAction);
  const interactive = hasActions || !!details;
  const recoveryPair = persistent && !details && action && secondaryAction && !extraAction;
  const Icon = icon && !isValidElement(icon) ? icon as IconComponent : icons[tone];
  const [detailsOpen, setDetailsOpen] = useState(false);
  useEffect(() => {
    if (!details || unavailable) setDetailsOpen(false);
  }, [details, unavailable]);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [touched, setTouched] = useState(false);
  const activeTouches = useRef(new Set<number>());
  const duration = action ? TOAST_ACTION_MS : TOAST_NOTICE_MS;
  const detailsShowing = Boolean(details) && detailsOpen;
  const pausable = !persistent && interactive;
  const paused = persistent || unavailable || (pausable && modalTrapped) || detailsShowing || hovered || focused || touched;
  const capturesPointer = interactive || persistent;
  const remaining = useRef(duration);
  const resetInteraction = () => {
    activeTouches.current.clear();
    setHovered(false);
    setFocused(false);
    setTouched(false);
  };
  const releaseTouch = useCallback((pointerId?: number) => {
    if (pointerId === undefined) {
      activeTouches.current.clear();
    } else if (activeTouches.current.has(pointerId)) {
      activeTouches.current.delete(pointerId);
    } else if (pointerId === 0) {
      activeTouches.current.clear();
    } else {
      return;
    }
    if (activeTouches.current.size === 0) setTouched(false);
  }, []);
  useLayoutEffect(() => {
    resetInteraction();
    remaining.current = duration;
  }, [step, duration]);
  useLayoutEffect(() => {
    if (unavailable) resetInteraction();
  }, [unavailable]);
  useEffect(() => {
    if (!touched) return;
    const ownerWindow = cardRef.current?.ownerDocument.defaultView ?? window;
    const finishTouch = (event: PointerEvent) => {
      if (event.pointerType === "touch" || activeTouches.current.has(event.pointerId ?? 0)) {
        releaseTouch(event.pointerId ?? 0);
      }
    };
    const clearTouch = () => releaseTouch();
    ownerWindow.addEventListener("pointerup", finishTouch, true);
    ownerWindow.addEventListener("pointercancel", finishTouch, true);
    ownerWindow.addEventListener("blur", clearTouch);
    return () => {
      ownerWindow.removeEventListener("pointerup", finishTouch, true);
      ownerWindow.removeEventListener("pointercancel", finishTouch, true);
      ownerWindow.removeEventListener("blur", clearTouch);
    };
  }, [releaseTouch, touched]);
  useLayoutEffect(() => {
    if (paused || !entry) return;
    const start = performance.now();
    const timer = window.setTimeout(() => entry.finish("expired"), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (performance.now() - start));
    };
  }, [entry, paused]);

  function actionButton(primary: boolean) {
    const choice = primary ? action : secondaryAction;
    if (!choice) return null;
    const reason = primary ? "action" : "secondary";
    const treatment = !primary ? "leading-5 text-muted-foreground hover:text-foreground"
      : action?.tone === "destructive" ? "font-medium leading-5 text-destructive hover:bg-destructive/10 hover:text-destructive"
        : "font-medium leading-5 text-content-link hover:text-content-link-hover";
    return (
      <Button key={`${reason}-${step}`} type="button" variant="ghost" size="sm" aria-describedby={statusId}
        disabled={primary ? action?.disabled : secondaryAction?.disabled} className={`${actionClass} ${treatment}`}
        onClick={() => entry ? entry.finish(reason) : choice.run?.()}>
        {choice.label}
      </Button>
    );
  }
  return (
    <Popover open={Boolean(details) && detailsOpen} onOpenChange={setDetailsOpen}>
      <PopoverAnchor asChild>
        <div
          ref={cardRef}
          className={`toast-card isolate relative flex min-h-10 max-w-full items-center gap-2${capturesPointer ? " pointer-events-auto" : ""}${interactive ? " toast-card-interactive" : ""}`}
          style={{ "--toast-duration": `${duration}ms`, "--toast-play-state": paused ? "paused" : "running" } as CSSProperties}
          onPointerEnter={event => { if (pausable && event.pointerType !== "touch") setHovered(true); }}
          onPointerLeave={event => { if (pausable && event.pointerType !== "touch") setHovered(false); }}
          onPointerDown={event => {
            if (!pausable || event.pointerType !== "touch") return;
            activeTouches.current.add(event.pointerId ?? 0);
            setTouched(true);
          }}
          onPointerUp={event => { if (pausable && event.pointerType === "touch") releaseTouch(event.pointerId ?? 0); }}
          onPointerCancel={event => { if (pausable && event.pointerType === "touch") releaseTouch(event.pointerId ?? 0); }}
          onFocus={() => { if (pausable) setFocused(true); }}
          onBlur={event => { if (pausable && !event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
          data-toast-tone={tone}
          data-toast-timed={persistent ? "false" : "true"}
        >
          <BlurMorph contentKey={`${tone}-${busy ? "busy" : "idle"}-${step}`} variant="icon" className="shrink-0">
            {isValidElement(icon) ? icon : <Icon aria-hidden="true" size={15} className={`shrink-0${iconClassName ? ` ${iconClassName}` : ""}`} />}
          </BlurMorph>
          <div id={statusId} role={tone === "error" ? "alert" : "status"} aria-busy={busy ? "true" : undefined}
            className={`my-1 min-w-0 whitespace-normal break-words text-sm leading-5${persistent ? "" : " line-clamp-3"}`}>
            <span key={step} className={step > 0 ? "toast-step-update" : undefined}>
              <span className={detail ? "text-muted-foreground" : "font-medium"}>{message}</span>
              {detail && <><span className="inline-block w-1.5"> </span><span className="font-medium">{detail}</span></>}
            </span>
          </div>
          {details && (
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="sm"
                className="h-7 shrink-0 gap-1 rounded-full bg-muted/65 ps-3 pe-2 text-sm font-medium leading-5 tabular-nums text-foreground/85 hover:bg-muted hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground">
                <span>{details.label}</span>
                <ChevronDown
                  className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${detailsOpen ? "rotate-180" : ""}`}
                  aria-hidden="true" />
              </Button>
            </PopoverTrigger>
          )}
          {details && hasActions && <span aria-hidden="true" className="toast-actions-divider mx-0.5 h-4 w-px shrink-0 bg-border/80" />}
          {hasActions && (
            <div className={`flex max-w-full shrink-0 flex-wrap items-center justify-end${details ? "" : " -ms-1"} ${recoveryPair ? "toast-recovery-actions" : "gap-0.5"}`}>
              {actionButton(false)}
              {extraAction && (
                <Button key={`extra-${step}`} type="button" variant="ghost" size="sm" aria-describedby={statusId}
                  disabled={extraAction.disabled}
                  className={`${actionClass} font-medium leading-5 text-foreground/80 hover:text-foreground`}
                  onClick={() => extraAction.run()}>
                  {extraAction.label}
                </Button>
              )}
              {actionButton(true)}
            </div>
          )}
        </div>
      </PopoverAnchor>
      {details && (
        <PopoverContent
          data-toast-popover=""
          portalContainer={typeof document !== "undefined" ? document.body : null}
          onPointerDown={stopOutsideDismiss} onFocus={stopOutsideDismiss}
          align="center" side="bottom" sideOffset={8}
          collisionBoundary={collisionBoundary}
          style={collisionBoundary ? { minWidth: 0, maxWidth: "var(--radix-popover-content-available-width)" } : undefined}
          className="z-[90] w-[var(--radix-popover-trigger-width)] min-w-[min(calc(100vw-1.5rem),21rem)] max-w-[calc(100vw-1.5rem)] rounded-panel border border-border bg-popover p-0 shadow-[0_1px_2px_rgb(0_0_0/0.04),0_12px_32px_-10px_rgb(0_0_0/0.18)] dark:shadow-[0_1px_2px_rgb(0_0_0/0.2),0_14px_34px_-8px_rgb(0_0_0/0.48)]">
          {"content" in details ? details.content : details.render(entry!.controller)}
        </PopoverContent>
      )}
    </Popover>
  );
}

function canCoalesce(notice: ToastNotice) {
  if (notice.onExpire) return false;
  if (notice.dedupeKey) return notice.tone === "error" || !notice.action || notice.persistent;
  return notice.tone === "error" && !notice.action && !notice.secondaryAction && !notice.details;
}

function isDispensable(entry: ToastEntry) {
  return !entry.persistent && entry.tone !== "error" && !entry.onExpire && !entry.details && !entry.action && !entry.secondaryAction;
}

export function ToastProvider({ children, scopeKey }: { children: ReactNode; scopeKey?: string | null }) {
  const nextId = useRef(0);
  const live = useMemo(() => new Map<number, ToastEntry>(), [scopeKey]);
  const [, publish] = useReducer((version: number) => version + 1, 0);
  const show = useCallback((notice: ToastNotice): ToastController => {
    if (canCoalesce(notice)) {
      for (const [id, entry] of live) {
        if (!canCoalesce(entry)) continue;
        if (notice.dedupeKey ? entry.dedupeKey === notice.dedupeKey
          : !entry.dedupeKey && entry.message === notice.message && entry.detail === notice.detail) live.delete(id);
      }
    }
    const id = ++nextId.current;
    function put(value: ToastNotice, step: number): ToastController {
      // Every revision owns its controller. Old callbacks cannot finish a newer step.
      const finish: ToastEntry["finish"] = reason => {
        if (live.get(id) !== entry) return;
        const next = typeof reason === "object" ? reason : reason === "action" ? entry.action?.run() : undefined;
        if (next) put(next, step + 1);
        else {
          live.delete(id);
          publish();
          if (reason === "secondary") entry.secondaryAction?.run?.();
          if (reason === "expired") entry.onExpire?.();
        }
      };
      const controller = { update: finish, dismiss: () => finish("dismiss") };
      const entry = { ...value, id, step, controller, finish };
      live.set(id, entry);
      if (live.size > MAX_VISIBLE_TOASTS) {
        for (const [existingId, existing] of live) {
          if (live.size <= MAX_VISIBLE_TOASTS) break;
          if (existingId !== id && isDispensable(existing)) live.delete(existingId);
        }
      }
      publish();
      return controller;
    }
    return put(notice, 0);
  }, [live]);
  const visible = [...live.values()].slice(-MAX_VISIBLE_TOASTS);
  const cards = visible.map(entry => (
    <m.div key={entry.id} layout="position" transition={MOTION_SPRINGS.smooth} className="max-w-full">
      <ToastCard notice={entry} />
    </m.div>
  ));
  return <ToastContext.Provider value={show}>
    {scopeKey === undefined ? <>{children}<ToastViewport>{cards}</ToastViewport></>
      : <LocalToastEntries.Provider value={cards}>{children}</LocalToastEntries.Provider>}
  </ToastContext.Provider>;
}
