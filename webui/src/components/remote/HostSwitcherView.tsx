import { SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Check,
  ChevronUp,
  CircleAlert,
  Laptop,
  Search,
  Server,
  Settings2,
  X,
} from "@/icons";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { LoadingRing } from "@/components/ui/loading-ring";
import { MOTION_EASE, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useToast, type ToastController } from "@/components/ui/toast";
import { ConnectionBadge } from "@/components/ConnectionBadge";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { floatingPanelRowClassName } from "@/components/ui/floating-surface";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";
import type { ConnectionStatus } from "@/lib/types";
import type { HostAnchor } from "./host-bridge";
import type { HostPicker, EmbeddedPicker } from "./host-navigation";
import { HostConnectionStatus } from "./HostConnectionStatus";

function HostMenuContent({ picker, side = "top" }: { picker: HostPicker; side?: "top" | "bottom" }) {
  return <DropdownMenuContent side={side} align={side === "bottom" ? "start" : "end"} sideOffset={8} collisionPadding={12}
    className="flex w-64 max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden"
    onEscapeKeyDown={(event) => { if (event.isComposing) event.preventDefault(); }}
    onCloseAutoFocus={(event) => { event.preventDefault(); picker.restoreFocus(); }}>
    <HostMenuItems picker={picker} />
  </DropdownMenuContent>;
}

/** Mounted with the menu so every opening starts with a fresh, stable list. */
function HostMenuItems({ picker, variant = "menu", onSelectDone }: {
  picker: HostPicker;
  variant?: "menu" | "sheet";
  onSelectDone?: () => void;
}) {
  const { t } = useTranslation();
  const allowed = useMotionAllowed();
  useEffect(() => picker.watchDirectory?.(), [picker.watchDirectory]);
  const [searchable] = useState(() => picker.profiles.length > 5);
  const [query, setQuery] = useState("");
  const [order] = useState(() => [picker.currentId, ...picker.recentIds]);
  const search = useRef<HTMLInputElement>(null);
  const clearButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const filter = useSettledSearch(query);
  const clear = () => { setQuery(""); search.current?.focus(); };
  const needle = filter.query.trim().toLocaleLowerCase();
  const matches = (...values: string[]) => values.some((value) => value.toLocaleLowerCase().includes(needle));
  const showLocal = matches(t("remote.local"), picker.localName);
  const profiles = picker.profiles.filter(({ name, host }) => matches(name, host));
  if (searchable) {
    const rank = (id: string) => { const index = order.indexOf(id); return index < 0 ? order.length : index; };
    profiles.sort((a, b) => rank(a.id) - rank(b.id));
  }
  useEffect(() => {
    // Don't summon the software keyboard when opening the picker on a touch device.
    if (!searchable || window.matchMedia("(pointer: coarse)").matches) return;
    const frame = requestAnimationFrame(() => search.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [searchable]);

  const isSheet = variant === "sheet";
  const renderEntry = (
    key: string,
    onAction: () => void,
    content: JSX.Element,
    props: { "aria-label"?: string; "aria-describedby"?: string; title?: string; "aria-current"?: "true" | undefined },
  ) => isSheet ? (
    <button
      key={key}
      type="button"
      onClick={() => { onAction(); onSelectDone?.(); }}
      className={cn(floatingPanelRowClassName, "min-h-11 gap-2.5 px-3 py-2 text-start")}
      {...props}
    >
      {content}
    </button>
  ) : (
    <DropdownMenuItem key={key} onSelect={onAction} className="gap-2.5" {...props}>
      {content}
    </DropdownMenuItem>
  );
  const divider = isSheet
    ? <div role="separator" className="my-1 h-px bg-border/60" />
    : <DropdownMenuSeparator />;

  return <div className="flex min-h-0 flex-col"
    onPointerMoveCapture={(event) => { if (!isSheet && document.activeElement === search.current) event.preventDefault(); }}
    onPointerOutCapture={(event) => { if (!isSheet && document.activeElement === search.current) event.preventDefault(); }}
    onKeyDown={(event) => {
    if (!searchable || isSheet) return;
    if (event.nativeEvent.isComposing) { event.stopPropagation(); return; }
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    const noMatches = !showLocal && !profiles.length && Boolean(query);
    if (event.target === search.current) {
      // Keep spaces and IME input out of Radix's menu typeahead.
      if (event.key !== "Escape") event.stopPropagation();
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Tab") {
        event.preventDefault();
        if (noMatches && (event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey))) {
          clearButton.current?.focus();
        } else {
          (event.key === "ArrowUp" || event.shiftKey ? items.at(-1) : items[0])?.focus();
        }
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (!filter.pending && needle && (showLocal || profiles.length)) list.current?.querySelector<HTMLElement>('[role="menuitem"]')?.click();
      }
    } else if (event.target === clearButton.current) {
      if (event.key === "ArrowDown") {
        event.preventDefault(); event.stopPropagation(); items[0]?.focus();
      } else if (event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey)) {
        event.preventDefault(); event.stopPropagation(); search.current?.focus();
      } else if (event.key === "Tab") {
        event.preventDefault(); event.stopPropagation(); items[0]?.focus();
      }
    } else if (event.key === "Tab" || (event.key === "ArrowUp" && event.target === items[0])) {
      event.preventDefault(); event.stopPropagation(); search.current?.focus();
    }
  }}>
    {searchable ? <div className="mx-1 mb-1 flex shrink-0 items-center gap-2 rounded-lg px-2 py-1 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring">
      <Search aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
      <input ref={search} aria-label={t("remote.searchHosts")} placeholder={t("remote.searchHosts")} {...filter.inputProps}
        value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" spellCheck={false}
        className="touch-text-input h-7 min-w-0 flex-1 bg-transparent text-[13px] placeholder:text-muted-foreground focus:[outline:0] forced-colors:focus-visible:[outline:auto]" />
      {query ? <button ref={clearButton} type="button" aria-label={t("common.clearSearch")} onClick={clear}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-10">
        <X aria-hidden className="h-3.5 w-3.5" />
      </button> : null}
      <SearchSummary query={filter.query} pending={filter.pending} count={profiles.length + Number(showLocal)} />
    </div> : !isSheet ? <DropdownMenuLabel className="shrink-0">{t("remote.switchHost")}</DropdownMenuLabel> : null}
    <div ref={list} role="group" aria-label={t("remote.switchHost")}
      className="min-h-0 overflow-y-auto overscroll-contain">
    <Scrollbar compact />
    {showLocal && renderEntry("local", () => picker.select(null), <>
      <Laptop className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1"><span className="block"><SearchMark text={t("remote.local")} query={needle} /></span><span className="block truncate text-xs text-muted-foreground"><SearchMark text={picker.localName} query={needle} /></span></span>
      {!picker.currentId && (allowed ? (
        <motion.span
          initial={{ scale: 0.55, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={MOTION_SPRINGS.bouncy}
          className="inline-flex shrink-0"
        >
          <Check className="h-4 w-4 shrink-0" />
        </motion.span>
      ) : (
        <Check className="h-4 w-4 shrink-0" />
      ))}
    </>, { "aria-current": !picker.currentId ? "true" : undefined })}
    {showLocal && !!profiles.length && divider}
    {profiles.map((profile) => renderEntry(profile.id, () => picker.select(profile.id), <>
      <Server className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1"><span className="block truncate"><SearchMark text={profile.name} query={needle} /></span><span className="block truncate text-xs text-muted-foreground"><SearchMark text={profile.host} query={needle} /></span></span>
      <span id={`host-state-${profile.id}`}><HostConnectionStatus state={profile.state} compact /></span>
      {picker.currentId === profile.id && (allowed ? (
        <motion.span
          initial={{ scale: 0.55, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={MOTION_SPRINGS.bouncy}
          className="inline-flex shrink-0"
        >
          <Check aria-label={t("remote.current")} className="h-4 w-4 shrink-0" />
        </motion.span>
      ) : (
        <Check aria-label={t("remote.current")} className="h-4 w-4 shrink-0" />
      ))}
    </>, {
      "aria-label": `${profile.name} ${profile.host}`,
      "aria-describedby": `host-state-${profile.id}`,
      title: `${profile.name}\n${profile.host}`,
      "aria-current": picker.currentId === profile.id ? "true" : undefined,
    }))}
    {!showLocal && !profiles.length && <p className="px-2.5 py-6 text-center text-xs text-muted-foreground">{t("remote.noMatchingHosts")}</p>}
    </div>
    <div className="shrink-0">
    {picker.pending && <>{divider}{renderEntry("cancel", picker.cancel, <><X className="h-4 w-4" /><span>{t("remote.cancelSwitch")}</span></>, {})}</>}
    {picker.error && <div role="alert" className="flex items-start gap-2 px-2.5 py-2 text-xs leading-5 text-foreground">
      <CircleAlert aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" /><span>{picker.error}<button className="ml-2 underline underline-offset-2" onClick={picker.clearError}>{t("common.close")}</button></span>
    </div>}
    {divider}
    {renderEntry("manage", picker.manage, <><Settings2 className="h-4 w-4 text-muted-foreground" /><span>{t("remote.manageConnections")}</span></>, {})}
    </div>
  </div>;
}

/** Shared sidebar control. Remote frames can only open the trusted shell's menu. */
export function HostSwitcherView({ picker, status, collapsed = false, className, menuSide = "top" }: {
  picker: HostPicker | EmbeddedPicker | null;
  status: ConnectionStatus;
  collapsed?: boolean;
  className?: string;
  menuSide?: "top" | "bottom";
}) {
  const { t } = useTranslation();
  const allowed = useMotionAllowed();
  const showToast = useToast();
  const [menuOpen, setMenuOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const lastToastedErrorRef = useRef<string | null>(null);
  const switchErrorToastRef = useRef<ToastController | null>(null);
  const shell = picker?.kind === "shell" ? picker : null;
  const switchErrorSig = shell && shell.error && !shell.offline && !shell.managing
    ? (shell.switchFailure
      ? `${shell.switchFailure.id}:${shell.switchFailure.attempt}:${shell.error}`
      : shell.switchFailure === undefined
        ? `${shell.errorId ?? ""}:${shell.error}`
        : null)
    : null;
  const shellRef = useRef(shell);
  shellRef.current = shell;

  useEffect(() => {
    if (!switchErrorSig || !showToast) {
      lastToastedErrorRef.current = null;
      switchErrorToastRef.current?.dismiss();
      switchErrorToastRef.current = null;
      return;
    }
    if (switchErrorSig === lastToastedErrorRef.current) return;
    const currentShell = shellRef.current;
    if (!currentShell) return;
    lastToastedErrorRef.current = switchErrorSig;
    const failedProfile = currentShell.errorId
      ? currentShell.profiles.find((profile) => profile.id === currentShell.errorId)
      : undefined;
    switchErrorToastRef.current = showToast({
      tone: "error",
      dedupeKey: "remote-host-switch-error",
      message: currentShell.error,
      detail: failedProfile?.name,
      action: failedProfile
        ? {
          label: t("common.retry"),
          run: () => {
            lastToastedErrorRef.current = null;
            shellRef.current?.select(failedProfile.id);
          },
        }
        : {
          label: t("remote.manageConnections"),
          run: () => {
            shellRef.current?.clearError();
            shellRef.current?.manage();
          },
        },
      secondaryAction: failedProfile
        ? {
          label: t("remote.manageConnections"),
          run: () => {
            shellRef.current?.clearError();
            shellRef.current?.manage();
          },
        }
        : {
          label: t("common.dismiss"),
          run: () => {
            shellRef.current?.clearError();
          },
        },
    });
  }, [showToast, switchErrorSig, t]);

  if (!picker) return <ConnectionBadge status={status} className={className} />;
  const remote = picker.kind === "embedded" || !!shell?.currentId;
  const pendingName = picker.kind === "shell" ? picker.pending?.name : picker.pendingName;
  const currentStatus = shell?.currentId
    ? (shell.pending?.id === shell.currentId || shell.profiles.find((profile) => profile.id === shell.currentId)?.state === "connecting" ? "connecting" : shell.offline ? "closed" : "open")
    : status;
  // A failed switch describes the destination, not the still-active connection.
  const failed = !!shell?.offline || currentStatus === "error" || currentStatus === "closed";
  const waiting = !!pendingName || currentStatus === "connecting" || currentStatus === "reconnecting";
  // The old host stays interactive until the new one is ready. Keep its identity
  // visible; progress belongs to the target's row and the accessible status.
  const label = picker.name;
  const currentLabel = failed ? shell?.offlineLabel || t("remote.offline") : t(`connection.${currentStatus}`);
  const identity = picker.name === picker.hostname ? picker.name : `${picker.name}, ${picker.hostname}`;
  const current = `${identity}, ${currentLabel}`;
  const detail = pendingName ? `${current}. ${t("remote.preparing", { name: pendingName })}` : current;
  const button = <Button ref={buttonRef} variant="ghost" size={collapsed ? "icon" : "sm"} aria-label={t("remote.switchHost")}
    data-host-switcher data-theme-surface data-theme-ink className={cn("host-no-drag touch-target h-8 min-w-0 gap-2 rounded-xl px-2 text-xs font-normal text-sidebar-content/75 hover:text-sidebar-content",
      collapsed ? "w-8 justify-center px-0" : "max-w-full flex-1 justify-start", className)}
    onClick={picker.kind === "embedded" ? () => {
      const rect = buttonRef.current?.getBoundingClientRect();
      if (rect) picker.open({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
    } : undefined}>
    <span className="relative flex shrink-0 items-center justify-center">
      <BlurMorph
        contentKey={waiting ? `waiting:${currentStatus}` : failed ? "failed" : remote ? "remote" : "local"}
        variant="icon"
      >
        {waiting ? (
          <LoadingRing className={cn("h-4 w-4", currentStatus === "reconnecting" && "text-amber-600 dark:text-amber-400")} />
        ) : failed ? (
          <CircleAlert className="h-4 w-4 text-destructive" />
        ) : remote ? <Server className="h-4 w-4" /> : <Laptop className="h-4 w-4" />}
      </BlurMorph>
      {!waiting && !failed && <span aria-hidden className={cn("absolute bottom-[1px] right-[0.5px] h-[5px] w-[5px] rounded-full ring-[1.5px] ring-sidebar transition-colors duration-200", currentStatus === "open" ? "bg-emerald-500" : "bg-muted-foreground")} />}
    </span>
    {!collapsed && <>
      <span className="truncate" data-sidebar-host-label>{label}</span>
      {allowed ? (
        <AnimatePresence initial={false}>
          {failed || currentStatus === "reconnecting" ? (
            <motion.span
              key={failed ? "offline" : "reconnecting"}
              aria-hidden="true"
              data-host-connection-indicator
              initial={{ opacity: 0, scale: 0.9, filter: "blur(2px)" }}
              animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
              exit={{ opacity: 0, scale: 0.9, filter: "blur(2px)" }}
              transition={{ duration: 0.16, ease: MOTION_EASE }}
              className={cn(
                "shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium leading-none",
                failed
                  ? "bg-destructive/15 text-destructive"
                  : "bg-amber-500/15 text-amber-700 dark:text-amber-400",
              )}
            >
              {failed ? t("remote.offline") : t("connection.reconnecting")}
            </motion.span>
          ) : null}
        </AnimatePresence>
      ) : failed || currentStatus === "reconnecting" ? (
        <span
          aria-hidden="true"
          data-host-connection-indicator
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium leading-none",
            failed
              ? "bg-destructive/15 text-destructive"
              : "bg-amber-500/15 text-amber-700 dark:text-amber-400",
          )}
        >
          {failed ? t("remote.offline") : t("connection.reconnecting")}
        </span>
      ) : null}
      <ChevronUp
        className={cn(
          "ml-auto h-3 w-3 shrink-0 opacity-60 transition-transform duration-150 motion-reduce:transition-none",
          menuOpen && "rotate-180",
        )}
        data-sidebar-host-label
      />
    </>}
    <span className="sr-only" role="status">{detail}</span>
  </Button>;
  const trigger = <TooltipTrigger asChild>{button}</TooltipTrigger>;
  return <TooltipProvider><Tooltip>
    {shell ? <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}><DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger><HostMenuContent picker={shell} side={menuSide} /></DropdownMenu> : trigger}
    <TooltipContent side={menuSide} className="max-w-[min(24rem,calc(100vw-2rem))] space-y-1 break-words">
      <p className="font-medium">{picker.name}</p>
      {picker.hostname !== picker.name ? <p className="font-mono text-xs text-muted-foreground">{picker.hostname}</p> : null}
      <p>{currentLabel}</p>
      {pendingName ? <p>{t("remote.preparing", { name: pendingName })}</p> : null}
      {picker.error ? <p className="text-destructive">{picker.error}</p> : null}
    </TooltipContent>
  </Tooltip></TooltipProvider>;
}

/** Parent-owned menu anchored to the active remote sidebar, never inside its DOM. */
export function RemoteHostMenu({ picker, anchor, onClose }: { picker: HostPicker; anchor: HostAnchor | null; onClose: () => void }) {
  return <DropdownMenu open={!!anchor} onOpenChange={(open) => { if (!open) onClose(); }}>
    <DropdownMenuTrigger asChild><button tabIndex={-1} aria-hidden className="pointer-events-none fixed opacity-0" style={anchor ? {
      left: Math.max(0, Math.min(anchor.left, window.innerWidth - 32)), top: Math.max(0, Math.min(anchor.top, window.innerHeight - 32)),
      width: Math.min(anchor.width, window.innerWidth), height: Math.min(anchor.height, 64),
    } : { width: 0, height: 0 }} /></DropdownMenuTrigger>
    <HostMenuContent picker={picker} />
  </DropdownMenu>;
}

export function HostSwitcherMenuItemView({ picker, onOpenSheet }: {
  picker: HostPicker | EmbeddedPicker | null;
  onOpenSheet: () => void;
}) {
  const { t } = useTranslation();
  if (!picker) return null;
  const remote = picker.kind === "embedded" || !!picker.currentId;
  const Icon = remote ? Server : Laptop;
  return (
    <DropdownMenuItem
      onSelect={() => {
        if (picker.kind === "embedded") picker.open({ left: 16, top: 48, width: 160, height: 32 });
        else onOpenSheet();
      }}
    >
      <Icon className="h-3.5 w-3.5" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{t("remote.switchHost")}</span>
      <span className="max-w-[5.5rem] truncate text-[11px] text-muted-foreground">{picker.name}</span>
    </DropdownMenuItem>
  );
}

export function HostSwitcherSheetView({ picker, open, onOpenChange }: {
  picker: HostPicker | EmbeddedPicker | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  if (!picker || picker.kind !== "shell") return null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        placement="bottom"
        aria-describedby={undefined}
        overlayClassName="bg-black/25 backdrop-blur-[8px]"
        className="gap-2 p-4 pt-5 pb-[max(1rem,env(safe-area-inset-bottom))] outline-none"
      >
        <DialogTitle className="px-2 pb-1 text-sm font-medium text-muted-foreground">
          {t("remote.switchHost")}
        </DialogTitle>
        <HostMenuItems picker={picker} variant="sheet" onSelectDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
