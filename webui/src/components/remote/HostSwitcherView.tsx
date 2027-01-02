import { SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";

import { useEffect, useId, useRef, useState, type HTMLAttributes } from "react";
import { AnimatePresence, m } from "motion/react";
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
import { CheckMotion } from "./RemoteFeedback";
import { MOTION_EASE } from "@/components/ui/motion-presets";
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
  return <DropdownMenuContent side={side} align="end" sideOffset={8} collisionPadding={12}
    className="flex w-64 max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden"
    onEscapeKeyDown={(event) => { if (event.isComposing) event.preventDefault(); }}
    onCloseAutoFocus={(event) => { event.preventDefault(); picker.restoreFocus(); }}>
    <HostMenuItems picker={picker} />
  </DropdownMenuContent>;
}

function HostMenuItems({ picker, closeSheet }: { picker: HostPicker; closeSheet?: () => void }) {
  const { t } = useTranslation();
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
    if (!searchable || window.matchMedia("(pointer: coarse)").matches) return;
    const frame = requestAnimationFrame(() => search.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [searchable]);

  const renderEntry = (key: string, run: () => void, children: JSX.Element,
    props?: Pick<HTMLAttributes<HTMLElement>, "aria-label" | "aria-describedby" | "title" | "aria-current">) => closeSheet
    ? <button key={key} type="button" onClick={() => { run(); closeSheet(); }}
        className={cn(floatingPanelRowClassName, "min-h-11 gap-2.5 px-3 py-2 text-start")} {...props}>{children}</button>
    : <DropdownMenuItem key={key} onSelect={run} className="gap-2.5" {...props}>{children}</DropdownMenuItem>;
  const hostEntry = (profile?: HostPicker["profiles"][number]) => {
    const { id, name, host } = profile ?? { id: null, name: t("remote.local"), host: picker.localName };
    const current = profile ? picker.currentId === id : !picker.currentId;
    const Icon = profile ? Server : Laptop;
    return renderEntry(id ?? "local", () => picker.select(id), <>
      <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1"><span className="block whitespace-normal [overflow-wrap:anywhere]"><SearchMark text={name} query={needle} /></span><span className="block truncate text-xs text-muted-foreground"><SearchMark text={host} query={needle} /></span></span>
      {profile && <span id={`host-state-${id}`}><HostConnectionStatus state={profile.state} compact /></span>}
      {current && <CheckMotion><Check aria-label={profile ? t("remote.current") : undefined} className="h-4 w-4 shrink-0" /></CheckMotion>}
    </>, {
      "aria-current": current ? "true" : undefined,
      ...(profile && { "aria-label": `${name} ${host}`, "aria-describedby": `host-state-${id}`, title: `${name}\n${host}` }),
    });
  };
  const divider = closeSheet
    ? <div role="separator" className="my-1 h-px bg-border/60" />
    : <DropdownMenuSeparator />;

  const keepSearchFocus = (event: React.PointerEvent) => {
    if (!closeSheet && document.activeElement === search.current) event.preventDefault();
  };
  return <div className="flex min-h-0 flex-col" onPointerMoveCapture={keepSearchFocus} onPointerOutCapture={keepSearchFocus} onKeyDown={(event) => {
    if (!searchable || closeSheet) return;
    // Radix menu typeahead can consume spaces and IME keystrokes from the search field.
    if (event.nativeEvent.isComposing) { event.stopPropagation(); return; }
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    const noMatches = !showLocal && !profiles.length && Boolean(query);
    if (event.target === search.current) {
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
      return;
    }
    const fromClear = event.target === clearButton.current;
    const forward = fromClear && (event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey));
    if (forward || event.key === "Tab" || (event.key === "ArrowUp" && (fromClear || event.target === items[0]))) {
      event.preventDefault(); event.stopPropagation();
      (forward ? items[0] : search.current)?.focus();
    }
  }}>
    {searchable ? <div className="mx-1 mb-1 flex shrink-0 items-center gap-2 rounded-lg px-2 py-1">
      <Search aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
      <input ref={search} aria-label={t("remote.searchHosts")} placeholder={t("remote.searchHosts")} {...filter.inputProps}
        value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" spellCheck={false}
        className="touch-text-input h-7 min-w-0 flex-1 bg-transparent text-[13px] placeholder:text-muted-foreground focus:[outline:0] forced-colors:focus:[outline:auto]" />
      {query ? <button ref={clearButton} type="button" aria-label={t("common.clearSearch")} onClick={clear}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-10">
        <X aria-hidden className="h-3.5 w-3.5" />
      </button> : null}
      <SearchSummary query={filter.query} pending={filter.pending} count={profiles.length + Number(showLocal)} />
    </div> : !closeSheet ? <DropdownMenuLabel className="shrink-0">{t("remote.switchHost")}</DropdownMenuLabel> : null}
    <div ref={list} role="group" aria-label={t("remote.switchHost")}
      className="min-h-0 overflow-y-auto overscroll-contain">
    <Scrollbar compact />
    {showLocal && hostEntry()}
    {showLocal && !!profiles.length && divider}
    {profiles.map(hostEntry)}
    {!showLocal && !profiles.length && <p className="px-2.5 py-6 text-center text-xs text-muted-foreground">{t("remote.noMatchingHosts")}</p>}
    </div>
    <div className="shrink-0">
    {picker.pending && <>{divider}{renderEntry("cancel", picker.cancel, <><X className="h-4 w-4" /><span>{t("remote.cancelSwitch")}</span></>)}</>}
    {picker.error && <div role="alert" className="flex items-start gap-2 px-2.5 py-2 text-xs leading-5 text-foreground">
      <CircleAlert aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" /><span>{picker.error}<button className="ml-2 underline underline-offset-2" onClick={picker.clearError}>{t("common.close")}</button></span>
    </div>}
    {divider}
    {renderEntry("manage", picker.manage, <><Settings2 className="h-4 w-4 text-muted-foreground" /><span>{t("remote.manageConnections")}</span></>)}
    </div>
  </div>;
}

export function HostSwitcherView({ picker, status, collapsed = false, className, topbar = false }: {
  picker: HostPicker | EmbeddedPicker | null;
  status: ConnectionStatus;
  collapsed?: boolean;
  className?: string;
  topbar?: boolean;
}) {
  const { t } = useTranslation();
  const statusId = useId();
  const menuSide = topbar ? "bottom" : "top";
  const allowed = useMotionAllowed();
  const showToast = useToast();
  const [menuOpen, setMenuOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const notice = useRef<{ signature: string | null; toast: ToastController } | null>(null);
  const shell = picker?.kind === "shell" ? picker : null;
  const failure = shell?.switchFailure;
  const signature = shell?.error && !shell.offline && !shell.managing && failure !== null
    ? `${failure ? `${failure.id}:${failure.attempt}` : shell.errorId ?? ""}:${shell.error}` : null;
  const shellRef = useRef(shell);
  shellRef.current = shell;

  useEffect(() => {
    if (!signature || !showToast) {
      notice.current?.toast.dismiss();
      notice.current = null;
      return;
    }
    const host = shellRef.current;
    if (!host || notice.current?.signature === signature) return;
    const profile = host.errorId ? host.profiles.find(item => item.id === host.errorId) : undefined;
    const dismiss = () => shellRef.current?.clearError();
    const manage = { label: t("remote.manageConnections"), run: () => { dismiss(); shellRef.current?.manage(); } };
    const retry = () => {
      if (notice.current) notice.current.signature = null;
      if (profile) shellRef.current?.select(profile.id);
    };
    const toast = showToast({
      tone: "error", dedupeKey: "remote-host-switch-error", message: host.error, detail: profile?.name,
      action: profile ? { label: t("common.retry"), run: retry } : manage,
      secondaryAction: profile ? manage : { label: t("common.dismiss"), run: dismiss },
    });
    notice.current = { signature, toast };
  }, [showToast, signature, t]);

  if (!picker) return <ConnectionBadge status={status} className={className} />;
  const remote = picker.kind === "embedded" || !!shell?.currentId;
  const pendingName = picker.kind === "shell" ? picker.pending?.name : picker.pendingName;
  const currentStatus = shell?.currentId
    ? (shell.pending?.id === shell.currentId || shell.profiles.find((profile) => profile.id === shell.currentId)?.state === "connecting" ? "connecting" : shell.offline ? "closed" : "open")
    : status;
  const failed = !!shell?.offline || currentStatus === "error" || currentStatus === "closed";
  const waiting = !!pendingName || currentStatus === "connecting" || currentStatus === "reconnecting";
  const currentLabel = failed ? shell?.offlineLabel || t("remote.offline") : t(`connection.${currentStatus}`);
  const identity = picker.name === picker.hostname ? picker.name : `${picker.name}, ${picker.hostname}`;
  const current = `${identity}, ${currentLabel}`;
  const preparing = pendingName && t("remote.preparing", { name: pendingName });
  const detail = pendingName ? `${current}. ${preparing}` : current;
  // Keep the identifying suffix of long names like production-eu-west-01 when space runs out.
  const name = Array.from(picker.name);
  const indicator = failed || currentStatus === "reconnecting" ? {
    "aria-hidden": true,
    "data-host-connection-indicator": true,
    className: "hidden max-w-32 truncate text-xs font-normal md:inline",
    children: failed ? t("connection.closed") : t("connection.reconnecting"),
  } : null;
  const button = <Button ref={buttonRef} variant="ghost" size={collapsed ? "icon" : "sm"} aria-label={t("remote.switchHost")}
    aria-describedby={statusId} data-host-switcher data-theme-surface data-theme-ink className={cn(
      "host-no-drag touch-target h-8 min-w-0 gap-2 rounded-xl px-2 text-xs font-normal text-sidebar-content/75 hover:text-sidebar-content",
      collapsed ? "w-8 justify-center px-0" : "max-w-full flex-1 justify-start",
      className,
    )}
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
      {topbar ? (
        <span dir="auto" data-sidebar-host-label className="flex min-w-0 max-w-28 items-center text-foreground/85 md:max-w-40">
          {name.length > 5 ? <>
            <span className="truncate">{name.slice(0, -4).join("")}</span>
            {name.slice(-4).join("")}
          </> : picker.name}
        </span>
      ) : <span className="truncate" data-sidebar-host-label>{picker.name}</span>}
      {allowed ? (
        <AnimatePresence initial={false}>
          {indicator && (
            <m.span key={failed ? "offline" : "reconnecting"} {...indicator}
              initial={{ opacity: 0, scale: 0.9, filter: "blur(2px)" }}
              animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
              exit={{ opacity: 0, scale: 0.9, filter: "blur(2px)" }}
              transition={{ duration: 0.16, ease: MOTION_EASE }} />
          )}
        </AnimatePresence>
      ) : indicator && <span {...indicator} />}
      {!topbar && <ChevronUp
        className={cn(
          "ml-auto h-3 w-3 shrink-0 opacity-60 transition-transform duration-150 motion-reduce:transition-none",
          menuOpen && "rotate-180",
        )}
        data-sidebar-host-label
      />}
    </>}
    <span id={statusId} className="sr-only" role="status">{detail}</span>
  </Button>;
  const trigger = <TooltipTrigger asChild>{button}</TooltipTrigger>;
  return <TooltipProvider><Tooltip>
    {shell ? <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}><DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger><HostMenuContent picker={shell} side={menuSide} /></DropdownMenu> : trigger}
    <TooltipContent side={menuSide} className="max-w-[min(24rem,calc(100vw-2rem))] space-y-1 break-words">
      <p className="font-medium">{picker.name}</p>
      {picker.hostname !== picker.name ? <p className="font-mono text-xs text-muted-foreground">{picker.hostname}</p> : null}
      <p>{currentLabel}</p>
      {pendingName ? <p>{preparing}</p> : null}
      {picker.error ? <p className="text-destructive">{picker.error}</p> : null}
    </TooltipContent>
  </Tooltip></TooltipProvider>;
}

export function RemoteHostMenu({ picker, anchor, onClose }: { picker: HostPicker; anchor: HostAnchor | null; onClose: () => void }) {
  const side = anchor && anchor.top < 120 ? "bottom" : "top";
  return <DropdownMenu open={!!anchor} onOpenChange={(open) => { if (!open) onClose(); }}>
    <DropdownMenuTrigger asChild><button tabIndex={-1} aria-hidden className="pointer-events-none fixed opacity-0" style={anchor ? {
      left: Math.max(0, Math.min(anchor.left, window.innerWidth - 32)), top: Math.max(0, Math.min(anchor.top, window.innerHeight - 32)),
      width: Math.min(anchor.width, window.innerWidth), height: Math.min(anchor.height, 64),
    } : { width: 0, height: 0 }} /></DropdownMenuTrigger>
    <HostMenuContent picker={picker} side={side} />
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
        <HostMenuItems picker={picker} closeSheet={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
