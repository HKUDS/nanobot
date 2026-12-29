import { useContext, useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import * as Menu from "@radix-ui/react-menu";
import { useTranslation } from "react-i18next";
import { FileActionsContext, FileActionsProvider, useFilePreviewLoader } from "@/components/file-actions-context";
import { floatingItemClassName, floatingItemFocusClassName, floatingSurfaceClassName, floatingSurfaceMotionClassName } from "@/components/ui/floating-surface";
import { useFloatingPortal } from "@/components/ui/floating-portal";
import { AnimatedPresencePanel } from "@/components/ui/motion-primitives";
import { useToast } from "@/components/ui/toast";
import { copyTextToClipboard } from "@/lib/clipboard";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { markKeyboardFocus } from "@/lib/focus-modality";
import type { FileReferenceMetadata } from "@/lib/types";
import { cn } from "@/lib/utils";
export { FileActionsProvider, useFilePreviewLoader };
const itemClassName = `${floatingItemClassName} ${floatingItemFocusClassName} cursor-default data-[disabled]:pointer-events-none data-[disabled]:opacity-50`;
const consume = (event: SyntheticEvent) => { event.preventDefault(); event.stopPropagation(); };
export function FileActions({ path, children, metadata, className }: {
  path: string; children: ReactNode; metadata?: FileReferenceMetadata; className?: string;
}) {
  const resolveMetadata = useContext(FileActionsContext)?.resolveMetadata;
  const { t } = useTranslation();
  const showToast = useToast();
  const [open, setOpen] = useState(false);
  // Undefined leaves the reference unresolved; null marks a failed lookup.
  const [resolved, setResolved] = useState<FileReferenceMetadata | null>();
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(null);
  const portal = useFloatingPortal();
  const surfaceRef = useOverlaySurfaceRef<HTMLDivElement>("overlay");
  const point = useRef({ x: 0, y: 0 });
  const anchor = useRef({ getBoundingClientRect: () => new DOMRect(point.current.x, point.current.y, 0, 0) });
  const opener = useRef<HTMLElement | null>(null);
  const interactedOutside = useRef(false);
  const copyGeneration = useRef(0);
  const changeOpen = (next: boolean) => { copyGeneration.current += 1; setOpen(next); };
  useEffect(() => {
    let cancelled = false;
    setResolved(metadata); setCopyStatus(null);
    if (open && !metadata && resolveMetadata) {
      void resolveMetadata(path).then(value => {
        if (typeof value.path !== "string" || !(value.relative_path === null || typeof value.relative_path === "string")) {
          throw new Error("File metadata is unavailable on this gateway");
        }
        if (!cancelled) setResolved(value);
      }).catch(() => { if (!cancelled) setResolved(null); });
    }
    return () => { cancelled = true; copyGeneration.current += 1; };
  }, [open, path, metadata, resolveMetadata]);
  const copy = async (value: string) => {
    const generation = ++copyGeneration.current;
    const success = await copyTextToClipboard(value);
    if (generation !== copyGeneration.current) return;
    if (showToast) showToast({ message: t(success ? "fileActions.copied" : "fileActions.failed"), tone: success ? "success" : "error", dedupeKey: success ? "copied" : "copy-failed" });
    else setCopyStatus(success ? "copied" : "failed");
    // A modal menu hides the toast from assistive technology until the menu closes.
    if (success || showToast) changeOpen(false);
  };
  const copyItem = (label: string, value?: string | null) => <Menu.Item className={itemClassName} disabled={value == null}
    onSelect={e => { e.preventDefault(); if (value != null) void copy(value); }}>{label}</Menu.Item>;
  const openMenu = (event: SyntheticEvent, x: number, y: number) => {
    consume(event);
    point.current = { x, y };
    opener.current = event.target instanceof Element ? event.target.closest<HTMLElement>("button, a, [tabindex]") : null;
    interactedOutside.current = false;
    changeOpen(true);
  };
  const status = copyStatus ?? (resolved === null ? "unavailable" : !resolved && resolveMetadata ? "loading" : null);
  return <Menu.Root open={open} onOpenChange={changeOpen}>
    <Menu.Anchor virtualRef={anchor} />
    <span className={cn("not-prose inline-flex max-w-full items-baseline align-baseline", className)}
      onContextMenu={e => openMenu(e, e.clientX, e.clientY)}
      onKeyDown={e => {
        if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
          markKeyboardFocus(e.currentTarget.ownerDocument);
          const bounds = e.currentTarget.getBoundingClientRect();
          openMenu(e, bounds.left, bounds.bottom);
        }
      }}>{children}</span>
    <Menu.Portal container={portal ?? undefined}>
      <Menu.Content ref={surfaceRef} aria-label={t("fileActions.menu", { name: path.split(/[\\/]/).pop() || path })}
        align="start" sideOffset={4} collisionPadding={12}
        className={cn(floatingSurfaceClassName, floatingSurfaceMotionClassName, "min-w-40 origin-[var(--radix-popper-transform-origin)] rounded-control p-1 [&_[role=menuitem]]:py-1.5")}
        onClick={e => e.stopPropagation()} onContextMenu={consume}
        onInteractOutside={() => { interactedOutside.current = true; }}
        onCloseAutoFocus={e => { e.preventDefault(); if (!interactedOutside.current) opener.current?.focus(); }}>
        <Menu.Arrow width={0} height={0} aria-hidden />
        {copyItem(t("fileActions.copyAbsolute"), resolved?.path)}
        {copyItem(t("fileActions.copyRelative"), resolved?.relative_path || null)}
        {!resolved && copyItem(t("fileActions.copyReference"), path)}
        <AnimatedPresencePanel open={Boolean(status)}>
          {status ? <div role="status" className="max-w-64 px-2.5 py-1.5 text-xs text-muted-foreground">{t(`fileActions.${status}`)}</div> : null}
        </AnimatedPresencePanel>
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>;
}
