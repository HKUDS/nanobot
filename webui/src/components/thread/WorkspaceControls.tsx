import { IconSearchField, SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";
import { m } from "motion/react";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { onNextFrame, watchComposerSize } from "./useComposerSizing";
import { navigatePicker } from "./picker-navigation";
import "./workspace-controls.css";

import {
  ArrowLeft, ArrowRight, Check, ChevronDown, ChevronRight, FolderSearch, FolderOpen, FullAccessIcon,
  History, House, Monitor, Laptop, Pencil, RestrictedAccessIcon, HardDrive, Star, WorkspaceIcon,
} from "@/icons";
import type { HTMLAttributes, ReactElement, ReactNode, RefObject } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useWorkspaceCommand } from "@/hooks/useWorkspaceCommand";
import { ToggleButton } from "@/components/ui/toggle-button";
import { Button } from "@/components/ui/button";
import { floatingItemClassName, floatingItemFocusClassName } from "@/components/ui/floating-surface";
import { HoverHint, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogTrigger, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { SidebarSelectionHighlight, SIDEBAR_SELECTION_ITEM_CLASS } from "@/components/SidebarSelectionHighlight";
import type { WorkspaceScopePayload, ProjectDirectory, WorkspaceDirectoriesPayload, WorkspacesPayload } from "@/lib/types";
import { createWorkspaceDirectoryCache } from "@/lib/workspace-directory-cache";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useOverlayEscapeFocus } from "@/hooks/useOverlayEscapeFocus";
import { Scrollbar } from "@/components/ui/scrollbar";
import { cn } from "@/lib/utils";
import { isAbsoluteWorkspacePath, projectNameFromPath, sameWorkspacePath, scopeWithAccessMode, windowsDriveRoot, workspaceBreadcrumbs, workspacePathCompletionQuery, workspaceDirectoryPrefix, type BrowseWorkspaceDirectories } from "@/lib/workspace";

function WorkspaceFavoriteButton({ path, pinned, busy, onToggle }: {
  path: string; pinned: boolean; busy: boolean; onToggle: () => void;
}) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const interacted = useRef(false);
  const label = t(pinned ? "workspace.picker.unpin" : "workspace.picker.pin", { name: projectNameFromPath(path) });
  const icon = <Star className={cn("h-3.5 w-3.5 transition-colors duration-150", pinned && "fill-current text-foreground")} />;
  return (
    <HoverHint content={label}>
      <button type="button" aria-label={label} aria-pressed={pinned} disabled={busy}
        onMouseDown={event => event.preventDefault()}
        onClick={() => { interacted.current = true; onToggle(); }}
        className="workspace-picker-favorite touch-target absolute right-1 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-control text-muted-foreground outline-none transition-[color,background-color,transform] duration-150 hover:bg-foreground/[0.055] hover:text-foreground motion-safe:active:scale-90 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none">
        {motionAllowed ? (
          <m.span
            key={pinned ? "pinned" : "unpinned"}
            initial={interacted.current ? { scale: pinned ? 0.65 : 0.85 } : false}
            animate={{ scale: 1 }}
            transition={MOTION_SPRINGS.bouncy}
            className="inline-flex items-center justify-center"
          >
            {icon}
          </m.span>
        ) : icon}
      </button>
    </HoverHint>
  );
}

type PickerOption = ProjectDirectory & { kind: "directory" | "drive" | "manual" };
type PickerAncestor = { path: string; selectedPath: string | null };
type PickerColumn = PickerAncestor & { options: PickerOption[] };
type PickerVisit = { path: string | null; ancestors: PickerAncestor[]; filter: string; scrollLeft: number | null; scrollTops: number[] };

function initialHistory(path: string, revision = 0) {
  return { visits: [directoryVisit(path)], index: 0, previous: null as PickerVisit | null, revision };
}

function composing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229;
}

function directoryVisit(path: string | null, ancestors: PickerAncestor[] = [], scrollTops: number[] = []): PickerVisit {
  return { path, ancestors: ancestors.map(({ path, selectedPath }) => ({ path, selectedPath })), filter: "", scrollLeft: null, scrollTops };
}

function directoryOptions(listing: WorkspaceDirectoriesPayload): PickerOption[] {
  return listing.entries.map(entry => ({ ...entry, kind: "directory" }));
}

// Each effect owns its request. A later visit may still reuse the cached result.
function loadListing<T>(request: Promise<T>, apply: (value: T) => void, fail: (message: string) => void) {
  let active = true;
  request.then(result => { if (active) apply(result); }).catch((error: Error) => { if (active) fail(error.message); });
  return () => { active = false; };
}

const DIRECTORY_ROW_REM = 2.75;
const DIRECTORY_OVERSCAN = 4;
const DIRECTORY_SKELETON_DELAY_MS = 150;
const PLACE_BUTTON_CLASS = "h-9 w-full shrink-0 justify-start gap-2 rounded-control px-3 font-normal aria-[current=location]:bg-foreground/[0.07]";

function WorkspaceDirectoryColumn({ options: incoming, activeIndex, selectedPath, initialScrollTop, visitRevision, loading, renderOption, children, style, className, ...props }: {
  options: PickerOption[];
  activeIndex: number | null;
  selectedPath: string | null;
  initialScrollTop: number;
  visitRevision: number;
  loading: boolean;
  renderOption: (option: PickerOption, index: number) => ReactElement;
} & HTMLAttributes<HTMLDivElement>) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLSpanElement>(null);
  const [firstRow, setFirstRow] = useState(0);
  const [rowHeight, setRowHeight] = useState(DIRECTORY_ROW_REM * 16);
  const [visibleRows, setVisibleRows] = useState(1);
  // Keep only the previous view, never the previous selection or keyboard targets.
  const [previous, setPrevious] = useState<{ options: PickerOption[]; empty: ReactNode }>();
  const retained = loading ? previous : undefined;
  const options = retained?.options ?? incoming;
  const empty = retained?.empty ?? children;
  useEffect(() => {
    if (!loading) setPrevious(incoming.length || children ? { options: incoming, empty: children } : undefined);
  }, [loading, incoming, children]);
  useEffect(() => {
    if (!retained) return;
    const timer = window.setTimeout(() => setPrevious(undefined), DIRECTORY_SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [retained]);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const slot = viewport.parentElement!;
    const ruler = rulerRef.current!;
    let height = DIRECTORY_ROW_REM * 16;
    const measure = (entries: ResizeObserverEntry[] = []) => {
      height = entries.find(entry => entry.target === ruler)?.contentRect.height || height;
      setRowHeight(height);
      setVisibleRows(Math.floor(slot.clientHeight / height));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    observer.observe(ruler);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || retained) return;
    viewport.scrollTop = initialScrollTop;
  }, [options, initialScrollTop, visitRevision, retained]);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    if (activeIndex !== null) {
      const top = activeIndex * rowHeight;
      const bottom = top + rowHeight;
      if (top < viewport.scrollTop) viewport.scrollTop = top;
      else if (bottom > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = Math.max(0, bottom - viewport.clientHeight);
    }
    setFirstRow(Math.floor(viewport.scrollTop / rowHeight));
  }, [activeIndex, visibleRows, options, rowHeight, initialScrollTop, visitRevision]);
  const start = Math.max(0, firstRow - DIRECTORY_OVERSCAN);
  const end = Math.min(options.length, firstRow + visibleRows + DIRECTORY_OVERSCAN);
  return (
    <div className="flex h-full min-h-0 min-w-0 shrink-0 flex-col justify-center" style={style}>
    <span ref={rulerRef} aria-hidden="true" className="invisible absolute w-0" style={{ height: `${DIRECTORY_ROW_REM}rem` }} />
    <div {...props} ref={viewportRef} aria-busy={loading} className={cn("snap-y snap-proximity", className)} style={{ height: options.length ? visibleRows * rowHeight : "100%" }} onScroll={event => setFirstRow(Math.floor(event.currentTarget.scrollTop / rowHeight))}>
      <Scrollbar compact />
      <SidebarSelectionHighlight role="presentation" className="relative" style={{ height: empty ? "100%" : options.length * rowHeight }}
        {...(retained ? { inert: "", "aria-hidden": true } : {})}
        scope="workspace-directory" activeId={activeIndex === null ? selectedPath : options[activeIndex]?.path ?? null}
        targetSelector={activeIndex === null ? '[aria-selected="true"]' : '[data-keyboard-active]'}>
        {options.slice(start, end).map((option, offset) => {
          const index = start + offset;
          return <div key={`${option.kind}-${option.path}`} role="presentation" className="absolute inset-x-0 snap-start" style={{ top: index * rowHeight, height: rowHeight }}>
            {renderOption(option, index)}
          </div>;
        })}
        {empty}
      </SidebarSelectionHighlight>
      {loading && !retained && <WorkspaceDirectorySkeleton rows={Math.max(1, visibleRows)} rowHeight={rowHeight} />}
    </div>
    </div>
  );
}

function WorkspaceDirectorySkeleton({ rows, rowHeight }: { rows: number; rowHeight: number }) {
  const { t } = useTranslation();
  const widths = ["64%", "78%", "52%", "70%", "60%", "74%"];
  return (
    <div role="status" aria-label={t("workspace.picker.loading")} className="workspace-directory-loading flex h-full flex-col justify-center">
      <span className="sr-only">{t("workspace.picker.loading")}</span>
      <div aria-hidden="true">
        {Array.from({ length: rows }, (_, index) => (
          <div key={index} className="flex items-center px-3 py-2" style={{ height: rowHeight }}>
            <span className="h-3.5 rounded-control bg-foreground/[0.055]" style={{ width: widths[index % widths.length] }} />
          </div>
        ))}
      </div>
    </div>
  );
}

function WorkspacePickerPath({ path }: { path: string }) {
  const parts = workspacePathCompletionQuery(path);
  return (
    <span className="flex min-w-0 flex-1 text-[13px]">
      <span className="min-w-0 truncate">{parts?.path ?? path}</span>
      {parts?.query && <span className="max-w-[65%] shrink-0 truncate">{parts.query}</span>}
    </span>
  );
}

type DirectoryPickerProps = {
  layoutAnchor?: HTMLElement | null;
  hostOnline?: boolean;
  disabled?: boolean;
  error?: string | null;
  onResolveProject?: (path: string) => Promise<ProjectDirectory>;
  onLoadProjects?: () => Promise<WorkspacesPayload>;
  onFavoriteProject?: (path: string, pinned: boolean) => Promise<ProjectDirectory[]>;
  onBrowseDirectories?: BrowseWorkspaceDirectories;
};

export function WorkspaceProjectPicker({ scope, defaultScope, controls, onChange, onOpenChange, ...picker }: DirectoryPickerProps & {
  scope: WorkspaceScopePayload | null;
  defaultScope: WorkspaceScopePayload | null;
  controls: WorkspacesPayload["controls"] | null;
  onOpenChange?: (open: boolean) => void;
  onChange?: (scope: WorkspaceScopePayload) => void;
}) {
  const [open, setOpen] = useState(false);
  const changeOpen = useCallback((next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  }, [onOpenChange]);
  if (!defaultScope || !onChange || controls?.can_change_project === false) return null;
  const base = scope ?? defaultScope;
  const projectLabel = base.project_name || projectNameFromPath(base.project_path);
  return (
    <DirectoryPicker {...picker} initialPath={base.project_path} defaultPath={defaultScope.project_path}
      open={open} onOpenChange={changeOpen} projectLabel={projectLabel}
      onBrowseDirectories={controls?.can_browse_directories ? picker.onBrowseDirectories : undefined}
      onResolveProject={controls?.can_resolve_project ? picker.onResolveProject : undefined}
      onChoose={(path, name) => onChange({ ...base, project_path: path, project_name: name || projectNameFromPath(path) })} />
  );
}

export function DirectoryPicker({
  initialPath, defaultPath, projectLabel, disabled, error, onLoadProjects,
  open, onOpenChange: changeOpen, onCloseAutoFocus,
  onResolveProject, onFavoriteProject, onBrowseDirectories, layoutAnchor, hostOnline, onChoose,
}: DirectoryPickerProps & {
  initialPath: string;
  defaultPath?: string;
  projectLabel?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  onChoose: (path: string, name?: string) => void;
}) {
  const { t } = useTranslation();
  const label = t("workspace.picker.switchDirectory");
  const [pathDraft, setPathDraft] = useState("");
  const [editingPath, setEditingPath] = useState(false);
  const [pathFocused, setPathFocused] = useState(false);
  const [suggestionIndex, setSuggestionIndex] = useState(-1);
  const [showLocations, setShowLocations] = useState(false);
  const [hoveredLocation, setHoveredLocation] = useState<string | null>(null);
  const [history, setHistory] = useState(() => initialHistory(initialPath));
  const currentVisit = history.visits[history.index];
  const basePath = currentVisit.path ?? "";
  const filterQuery = currentVisit.filter;
  const compact = useMediaQuery("(max-width: 639px)");
  const [catalog, setCatalog] = useState<WorkspacesPayload | null>(null);
  const [listing, setListing] = useState<WorkspaceDirectoriesPayload | "loading" | { error: string } | null>(null);
  const loading = listing === "loading";
  const directory = listing && !loading && "entries" in listing ? listing : null;
  const directoryError = listing && !loading && "error" in listing ? listing.error : null;
  const [showHidden, setShowHidden] = useState(false);
  const [ancestorData, setAncestorData] = useState<{ hidden: boolean; listings: WorkspaceDirectoriesPayload[] }>({ hidden: false, listings: [] });
  const [revision, setRevision] = useState(0);
  const [pathError, setPathError] = useState<string | null>(null);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [pendingFavorite, setPendingFavorite] = useState<{ session: number; path: string; pinned: boolean } | null>(null);
  const favoriteBusy = !!pendingFavorite;
  const [{ activeColumn, activeIndex, highlightActive }, setCursor] = useState({ activeColumn: 0, activeIndex: 0, highlightActive: false });
  function pointTo(column: number, index = 0, keyboard = false) {
    setCursor(old => column === old.activeColumn && index === old.activeIndex && keyboard === old.highlightActive
      ? old : { activeColumn: column, activeIndex: index, highlightActive: keyboard });
  }
  const columnsRef = useRef<HTMLDivElement | null>(null);
  const breadcrumbRef = useRef<HTMLElement | null>(null);
  const [breadcrumbOverflowLeft, setBreadcrumbOverflowLeft] = useState(false);
  function revealPath(element: HTMLElement | null) {
    if (element) element.scrollLeft = element.scrollWidth;
    setBreadcrumbOverflowLeft(!!element && element.scrollLeft > 2);
  }
  const attachBreadcrumb = useCallback((element: HTMLElement | null) => {
    breadcrumbRef.current = element;
    if (!element) return setBreadcrumbOverflowLeft(false);
    requestAnimationFrame(() => { if (element.isConnected) revealPath(element); });
  }, []);
  const [columnsElement, setColumnsElement] = useState<HTMLDivElement | null>(null);
  const attachColumns = useCallback((element: HTMLDivElement | null) => {
    columnsRef.current = element;
    setColumnsElement(element);
  }, []);
  const [visibleColumns, setVisibleColumns] = useState(3);
  const pickerSession = useRef(0);
  const completionRequest = useRef(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [keyboardInteraction, setKeyboardInteraction] = useState(false);
  const openedWithKeyboard = useRef(false);
  const escapeFocus = useOverlayEscapeFocus();
  useWorkspaceCommand("project", projectLabel && !disabled ? () => {
    escapeFocus.rememberOpener();
    changeOpen(true);
  } : undefined);
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const optionsId = useId();
  const errorId = useId();
  const canBrowse = !!onBrowseDirectories;
  const customPath = defaultPath && !sameWorkspacePath(initialPath, defaultPath) ? initialPath : "";
  const directoryCache = useMemo(() => onBrowseDirectories ? createWorkspaceDirectoryCache(onBrowseDirectories) : null, [onBrowseDirectories]);
  const previousColumns = useMemo<PickerColumn[]>(() => currentVisit.ancestors.map(ancestor => {
    const listing = directoryCache?.peek(ancestor.path, "", showHidden, true)
      ?? (ancestorData.hidden === showHidden ? ancestorData.listings.find(listing => sameWorkspacePath(listing.path, ancestor.path)) : undefined);
    return { ...ancestor, options: listing ? directoryOptions(listing) : [] };
  }), [currentVisit.ancestors, directoryCache, showHidden, ancestorData]);
  const draft = pathDraft.trim();
  const absoluteDraft = isAbsoluteWorkspacePath(pathDraft);
  const endsWithSeparator = /[\\/]$/.test(pathDraft);
  const requestedPath = editingPath && absoluteDraft ? draft : basePath;
  const atComputer = currentVisit.path === null && !editingPath;
  const previewingPath = editingPath && !sameWorkspacePath(draft, basePath);
  const displayedAncestors = previewingPath ? [] : previousColumns;
  const currentColumnIndex = displayedAncestors.length;
  const columnCount = Math.min(visibleColumns, currentColumnIndex + 1);
  const filterInput = useRef<HTMLInputElement>(null);
  const filter = useSettledSearch(filterQuery);
  const folderQuery = editingPath ? "" : filter.query.trim();
  const filterPending = !editingPath && filter.pending;

  useEffect(() => {
    pickerSession.current += 1;
    completionRequest.current += 1;
    if (!open) return;
    pointTo(0);
    setPathDraft(canBrowse ? workspaceDirectoryPrefix(initialPath) : customPath);
    setHistory(current => initialHistory(initialPath, current.revision + 1));
    setEditingPath(false);
    setShowLocations(false);
    setHoveredLocation(null);
    setListing(previous => previous && previous !== "loading" && "entries" in previous ? null : previous);
    setPathError(null);
  }, [initialPath, customPath, open, canBrowse]);

  useEffect(() => {
    if (!open || !onLoadProjects) return;
    setCatalog(null);
    return loadListing(onLoadProjects(), setCatalog, setPathError);
  }, [onLoadProjects, open]);

  useEffect(() => {
    if (!open || !directoryCache) return;
    if (!requestedPath || editingPath && !absoluteDraft) return setListing(null);
    if (filterPending) return setListing("loading");
    const args = [requestedPath, folderQuery, showHidden, true] as const;
    const cached = directoryCache.peek(...args);
    if (cached) return setListing(cached);
    setListing("loading");
    let cancel: (() => void) | undefined;
    const timer = window.setTimeout(() => {
      cancel = loadListing(directoryCache.load(...args), setListing, error => setListing({ error }));
    }, editingPath && !endsWithSeparator ? 150 : 0);
    return () => { window.clearTimeout(timer); cancel?.(); };
  }, [open, directoryCache, requestedPath, folderQuery, filterPending, showHidden, revision, absoluteDraft, pathDraft, editingPath, endsWithSeparator]);

  useEffect(() => { if (disabled) changeOpen(false); }, [changeOpen, disabled]);
  useEffect(() => {
    if (!error || disabled) return;
    return onNextFrame(() => triggerRef.current?.focus());
  }, [disabled, error]);
  useEffect(() => {
    if (!open || pickingFolder || (!editingPath && canBrowse)) return;
    return onNextFrame(() => inputRef.current?.focus());
  }, [open, pickingFolder, pathError, editingPath, canBrowse]);

  const ancestorPaths = JSON.stringify(currentVisit.ancestors.map(column => column.path));
  useEffect(() => {
    if (!open || !directoryCache) return;
    const paths: string[] = JSON.parse(ancestorPaths);
    if (!paths.length) {
      setAncestorData(current => current.listings.length ? { hidden: showHidden, listings: [] } : current);
      return;
    }
    const request = Promise.all(paths.map(path => directoryCache.load(path, "", showHidden, true)));
    return loadListing(request, listings => setAncestorData({ hidden: showHidden, listings }), setPathError);
  }, [open, directoryCache, ancestorPaths, showHidden]);

  useLayoutEffect(() => {
    const viewport = columnsElement;
    if (!open || !viewport) return;
    const measure = () => setVisibleColumns(Math.max(1, Math.min(3, Math.floor(viewport.clientWidth / 240))));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [open, columnsElement]);

  useEffect(() => {
    const viewport = columnsElement;
    if (!open || !viewport) return;
    const onWheel = (event: WheelEvent) => {
      setKeyboardInteraction(false);
      if (!event.shiftKey || event.ctrlKey || event.metaKey || viewport.scrollWidth <= viewport.clientWidth) return;
      const delta = event.deltaX || event.deltaY;
      if (!delta) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientWidth : 1;
      viewport.scrollLeft = Math.max(0, Math.min(viewport.scrollWidth - viewport.clientWidth, viewport.scrollLeft + delta * unit));
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [open, columnsElement]);

  useLayoutEffect(() => {
    const viewport = columnsRef.current;
    if (!viewport) return;
    viewport.scrollLeft = !previewingPath && currentVisit.scrollLeft !== null
      ? currentVisit.scrollLeft
      : viewport.clientWidth * Math.max(0, currentColumnIndex + 1 - columnCount) / columnCount;
  }, [history.revision, currentColumnIndex, columnCount, currentVisit.scrollLeft, previewingPath]);

  useLayoutEffect(() => {
    const viewport = columnsRef.current;
    if (!viewport || !highlightActive) return;
    const width = viewport.clientWidth / columnCount;
    const left = activeColumn * width;
    const right = left + width;
    if (left < viewport.scrollLeft) viewport.scrollLeft = left;
    else if (right > viewport.scrollLeft + viewport.clientWidth) viewport.scrollLeft = right - viewport.clientWidth;
  }, [activeColumn, highlightActive, columnCount]);

  function changeDraft(value: string, query = "", column = sameWorkspacePath(value.trim(), basePath) ? previousColumns.length : 0) {
    setSuggestionIndex(-1);
    pointTo(column);
    completionRequest.current += 1;
    setPathDraft(value);
    const absolute = isAbsoluteWorkspacePath(value);
    setListing(absolute && directoryCache ? directoryCache.peek(value.trim(), query, showHidden, true) ?? "loading" : null);
    setPathError(null);
  }
  function focusDirectory() {
    window.requestAnimationFrame(() => columnsRef.current?.querySelector<HTMLElement>("[data-current-directory]")?.focus());
  }
  function captureVisit(): PickerVisit {
    if (previewingPath) return currentVisit;
    const viewport = columnsRef.current;
    const scrollTops = [...currentVisit.scrollTops];
    viewport?.querySelectorAll<HTMLElement>('[data-workspace-column]').forEach(column => {
      scrollTops[Number(column.dataset.workspaceColumn)] = column.scrollTop;
    });
    return { ...currentVisit, scrollLeft: viewport?.scrollLeft ?? null, scrollTops };
  }
  function visitDirectory(visit: PickerVisit, keepEditing = false, historyIndex?: number, departed = captureVisit()) {
    setShowLocations(false);
    setEditingPath(keepEditing);
    setHistory(current => {
      const visits = [...current.visits];
      visits[current.index] = departed;
      const sameVisit = departed.path === visit.path || sameWorkspacePath(departed.path, visit.path);
      const index = historyIndex ?? (sameVisit ? current.index : current.index + 1);
      if (historyIndex === undefined) {
        if (!sameVisit) visits.length = index;
        visits[index] = visit;
      }
      return { visits, index, previous: sameVisit ? current.previous : departed, revision: current.revision + 1 };
    });
    changeDraft(workspaceDirectoryPrefix(visit.path ?? ""), visit.filter, visit.ancestors.length);
    setRevision(value => value + 1);
    if (keepEditing) inputRef.current?.focus();
    else focusDirectory();
  }
  function navigate(path: string, columnIndex?: number, keepEditing = false) {
    const source = columnIndex === undefined ? undefined : columns[columnIndex];
    const ancestors = columnIndex === undefined ? [] : columns.slice(0, columnIndex);
    if (source?.options.length && !sameWorkspacePath(source.path, path)) ancestors.push({ ...source, selectedPath: path });
    const departed = captureVisit();
    const visit = directoryVisit(path, ancestors, departed.scrollTops.slice(0, ancestors.length));
    visitDirectory(visit, keepEditing, undefined, departed);
  }
  function replaceVisit(update: (visit: PickerVisit) => PickerVisit) {
    setHistory(current => {
      const visits = [...current.visits];
      visits[current.index] = update(visits[current.index]);
      return { ...current, visits };
    });
  }
  function setFilterQuery(filter: string) {
    pointTo(currentColumnIndex);
    replaceVisit(visit => ({ ...visit, filter, scrollTops: visit.scrollTops.slice(0, visit.ancestors.length) }));
  }

  // Only the picker session that started an operation may use its result. Busy indicators
  // outlive a close/reopen; release them even for a stale response.
  async function runRequest<T>(request: () => Promise<T>, apply: (value: T) => void, finish?: () => void, completion?: number) {
    const session = pickerSession.current;
    const current = () => session === pickerSession.current && (completion === undefined || completion === completionRequest.current);
    try {
      const result = await request();
      if (current()) apply(result);
    } catch (err) {
      if (current()) setPathError((err as Error).message);
    } finally { finish?.(); }
  }

  function chooseProject(path: string, name?: string) {
    function apply({ path, name }: { path: string; name?: string }) {
      const trimmed = path.trim();
      if (!trimmed || !isAbsoluteWorkspacePath(trimmed)) return setPathError(t("workspace.dialog.absolutePathRequired"));
      onChoose(trimmed, name);
      setPathError(null);
      changeOpen(false);
    }
    if (!onResolveProject) return apply({ path, name });
    setPickingFolder(true);
    setPathError(null);
    return runRequest(() => onResolveProject(path), apply, () => setPickingFolder(false));
  }

  const confirmedFavorites = catalog?.favorite_projects ?? [];
  const favorites = !pendingFavorite || pendingFavorite.session !== pickerSession.current ? confirmedFavorites
    : pendingFavorite.pinned ? [...confirmedFavorites, { path: pendingFavorite.path, name: projectNameFromPath(pendingFavorite.path) }]
    : confirmedFavorites.filter(item => !sameWorkspacePath(item.path, pendingFavorite.path));
  const canFavorite = catalog?.controls.can_manage_favorites === true && !!onFavoriteProject;
  const isFavorite = (path: string) => favorites.some(item => sameWorkspacePath(item.path, path));
  function favoriteButton(path: string) {
    if (!canFavorite || !onFavoriteProject) return null;
    const pinned = isFavorite(path);
    return <WorkspaceFavoriteButton path={path} pinned={pinned} busy={favoriteBusy || pickingFolder} onToggle={() => {
      if (favoriteBusy) return;
      setPendingFavorite({ session: pickerSession.current, path, pinned: !pinned });
      setPathError(null);
      void runRequest(() => onFavoriteProject(path, !pinned), favorite_projects => {
        setCatalog(current => current && { ...current, favorite_projects });
      }, () => setPendingFavorite(null));
      inputRef.current?.focus();
    }} />;
  }

  const recentProjects = [
    ...(catalog?.recent_projects ?? []),
    ...(defaultPath ? [{ name: projectNameFromPath(defaultPath), path: defaultPath }] : []),
    ...(customPath && projectLabel ? [{ name: projectLabel, path: customPath }] : []),
  ].filter((project, index, all) => all.findIndex(item => sameWorkspacePath(item.path, project.path)) === index && !isFavorite(project.path));
  const locations = catalog?.locations;
  const currentPath = editingPath ? basePath : directory?.path ?? basePath;
  const windowsDrives = locations?.drives ?? [];
  const computerLabel = t("workspace.picker.thisPc");
  const folderOptions = useMemo<PickerOption[]>(() => {
    if (directory) return directoryOptions(directory);
    return !canBrowse && absoluteDraft ? [{ name: projectNameFromPath(draft), path: draft, kind: "manual" }] : [];
  }, [directory, loading, canBrowse, absoluteDraft, pathDraft, draft]);
  const options: PickerOption[] = atComputer ? windowsDrives.map(({ path, name, fixed }) => ({
    path, kind: "drive", name: name || t(fixed ? "workspace.picker.localDisk" : "workspace.picker.drive"),
  })) : folderOptions;
  function openShortcut(project: ProjectDirectory) {
    if (!canBrowse) { void chooseProject(project.path, project.name); return; }
    navigate(project.path);
  }
  const columns: PickerColumn[] = [...displayedAncestors, { path: directory?.path ?? requestedPath, options, selectedPath: null }];
  const activeOptions = columns[activeColumn]?.options ?? options;
  const activeOption = Math.min(activeIndex, Math.max(activeOptions.length - 1, 0));
  const suggestions = canBrowse && editingPath && pathFocused && (directory?.partial || endsWithSeparator) ? options.slice(0, 6) : [];
  const selectionPath = !canBrowse ? (!draft ? initialPath : absoluteDraft ? draft : null)
    : directory?.partial || atComputer || directoryError ? null
    : directory?.path ?? (editingPath ? null : basePath);
  const displayedError = pathError ?? error ?? directoryError;
  let savedSelectionJoin: "top" | "bottom" | null = null;
  for (const projects of [favorites, recentProjects]) {
    const selectedIndex = projects.findIndex(project => sameWorkspacePath(project.path, currentPath));
    if (selectedIndex < 0 || !hoveredLocation) continue;
    if (selectedIndex > 0 && sameWorkspacePath(projects[selectedIndex - 1].path, hoveredLocation)) savedSelectionJoin = "top";
    else if (selectedIndex + 1 < projects.length && sameWorkspacePath(projects[selectedIndex + 1].path, hoveredLocation)) savedSelectionJoin = "bottom";
  }
  const breadcrumbs = atComputer ? [] : workspaceBreadcrumbs(currentPath);
  const hostName = catalog?.host?.name ?? directory?.host;
  const platform = catalog?.host?.platform ?? directory?.platform;
  const browseHostRoot = canBrowse && locations?.home.startsWith("/");
  const hostLabel = <>
    <span className="relative flex shrink-0">
      <Laptop className="size-4 text-muted-foreground" />
      {hostOnline && <span className="absolute bottom-[1px] right-[0.5px] flex">
        <span role="status" title={t("connection.open")} className="inline-flex">
          <span aria-hidden className="h-[5px] w-[5px] rounded-full bg-emerald-500 ring-[1.5px] ring-muted" />
          <span className="sr-only">{t("connection.open")}</span>
        </span>
      </span>}
    </span>
    <span className="truncate">{hostName}</span>
  </>;
  const places = locations ? [
    { name: t("workspace.picker.desktop"), path: locations.desktop, Icon: FolderOpen },
    { name: platform === "Darwin" ? projectNameFromPath(locations.home) : t(platform === "Linux" ? "workspace.picker.homeDirectory" : "workspace.picker.home"),
      path: locations.home, Icon: browseHostRoot ? House : WorkspaceIcon },
  ] : [];
  useLayoutEffect(() => revealPath(breadcrumbRef.current), [currentPath, editingPath, open]);

  function editPath() {
    const visit = captureVisit();
    replaceVisit(() => visit);
    setEditingPath(true);
    changeDraft(workspaceDirectoryPrefix(currentPath));
    window.requestAnimationFrame(() => inputRef.current?.select());
  }
  function cancelPathEditing(focusColumns = true) {
    setEditingPath(false);
    changeDraft(workspaceDirectoryPrefix(basePath), filterQuery.trim());
    if (focusColumns) focusDirectory();
  }

  function completePath(keepEditing = true) {
    if (!absoluteDraft) return setPathError(t("workspace.dialog.absolutePathRequired"));
    if (!directoryCache) return;
    const query = workspacePathCompletionQuery(pathDraft)?.query ?? "";
    const load = () => directoryCache.load(requestedPath, folderQuery, showHidden || query.startsWith("."), true);
    return runRequest(load, result => {
      if (!result.partial) return navigate(result.path, undefined, keepEditing);
      const prefix = query.toLocaleLowerCase();
      const first = result.entries.find(entry => entry.name.toLocaleLowerCase().startsWith(prefix));
      if (first) navigate(first.path, undefined, keepEditing);
      else setPathError(t("workspace.picker.pathNotFound"));
    }, undefined, ++completionRequest.current);
  }
  function activate(option: PickerOption, columnIndex = activeColumn) {
    if (pickingFolder) return;
    if (canBrowse && option.kind !== "manual") navigate(option.path, option.kind === "drive" ? undefined : columnIndex);
    else void chooseProject(option.path, option.kind === "manual" ? undefined : option.name);
  }

  function historyButton(label: string, Icon: typeof ArrowLeft, index?: number) {
    const visit = index === undefined ? history.previous : history.visits[index];
    return <HoverHint content={label}>
      <Button type="button" variant="ghost" size="icon" aria-label={label} disabled={pickingFolder || !visit}
        onClick={() => visit && visitDirectory(visit, false, index)}
        className="h-11 w-11 shrink-0 rounded-control text-muted-foreground sm:h-9 sm:w-9">
        <Icon className="h-4 w-4" />
      </Button>
    </HoverHint>;
  }

  const filterToolbar = canBrowse && !(compact && editingPath) && (compact || !atComputer) && <div className={cn("flex shrink-0 items-center gap-2", compact ? "bg-muted px-[var(--picker-toolbar-inset)] pb-2.5 pt-0" : "w-56 max-w-[40%]")}>
    {compact && <Button variant="ghost" size="sm" aria-expanded={showLocations} onClick={() => setShowLocations(value => !value)} className={cn("h-10 shrink-0 gap-1.5 rounded-[var(--picker-field-radius)] px-2.5 text-[13px] leading-5", showLocations ? "bg-foreground/[0.08] font-medium text-foreground" : "bg-background/70 text-muted-foreground hover:text-foreground")}><Star className="h-3.5 w-3.5" />{t("workspace.picker.shortcuts")}</Button>}
    {!atComputer && <IconSearchField inputRef={filterInput} {...filter.inputProps} placeholder={t("workspace.picker.filter")} value={filterQuery} disabled={pickingFolder || editingPath || compact && showLocations} onChange={event => setFilterQuery(event.target.value)} onClear={() => { setFilterQuery(""); filterInput.current?.focus(); }} className={cn("rounded-[var(--picker-field-radius)] border-transparent bg-background/80 text-[16px] leading-5 shadow-none sm:h-9 sm:text-[13px]", compact && "h-10")} />}
  </div>;

  return (
    <div className="inline-flex min-w-0 max-w-[17.5rem] shrink items-center">
      <Dialog open={open} onOpenChange={changeOpen}>
        {projectLabel && <HoverHint content={`${label}\n${initialPath}`}>
          <DialogTrigger asChild ref={triggerRef} {...escapeFocus.triggerProps}
            onClick={event => { openedWithKeyboard.current = event.detail === 0; }}
            onPointerDown={() => setKeyboardInteraction(false)} onKeyDown={() => setKeyboardInteraction(true)}>
            <button type="button" disabled={disabled} aria-label={label} className="thread-composer-workspace touch-target inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md px-2 text-[12px] font-medium text-muted-foreground outline-none transition-colors motion-reduce:transition-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-55">
              <WorkspaceIcon className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 truncate">{projectLabel}</span>
              <ChevronDown className="h-3 w-3 shrink-0" aria-hidden />
            </button>
          </DialogTrigger>
        </HoverHint>}
        <DialogContent showCloseButton={false} layoutAnchor={layoutAnchor} centerInLayoutAnchor className="flex h-[min(37rem,calc(100%-2rem))] max-w-5xl flex-col gap-0 overflow-hidden p-0 text-[13px] leading-5 [--picker-sidebar-width:12rem] [--picker-toolbar-inset:0.75rem] [--picker-field-radius:calc(var(--radius-modal)_-_var(--picker-toolbar-inset))] sm:[--picker-toolbar-inset:1rem] dark:bg-background"
          onOpenAutoFocus={event => { event.preventDefault(); if (canBrowse) focusDirectory(); else inputRef.current?.focus(); }}
          onPointerDownCapture={() => setKeyboardInteraction(false)}
          onKeyDownCapture={event => {
            if (!["Alt", "Control", "Meta", "Shift"].includes(event.key)) setKeyboardInteraction(true);
            if (!canBrowse || pickingFolder || composing(event.nativeEvent)) return;
            if ((event.metaKey || event.ctrlKey) && (event.key.toLowerCase() === "l" || event.shiftKey && event.key.toLowerCase() === "g")) { event.preventDefault(); editPath(); }
          }}
          onEscapeKeyDown={event => {
            if (composing(event)) return event.preventDefault();
            if (editingPath) { event.preventDefault(); cancelPathEditing(); }
            else escapeFocus.contentProps.onEscapeKeyDown();
          }}
          onCloseAutoFocus={event => {
            onCloseAutoFocus?.(event);
            escapeFocus.contentProps.onCloseAutoFocus(event);
            if (!openedWithKeyboard.current) event.preventDefault();
          }}>
          <DialogTitle className="sr-only">{t("workspace.picker.title")}</DialogTitle>
          <DialogDescription className="sr-only">{t("workspace.picker.description")}</DialogDescription>
          <div className="flex shrink-0 items-center gap-1 bg-muted px-[var(--picker-toolbar-inset)] pt-[var(--picker-toolbar-inset)] pb-3">
            {canBrowse && <div className={cn("flex shrink-0 items-center", !compact && "w-[calc(var(--picker-sidebar-width)-var(--picker-toolbar-inset)-0.25rem)]")}>
              {historyButton(t("workspace.picker.back"), ArrowLeft, history.index - 1)}
              {!compact && historyButton(t("workspace.picker.forward"), ArrowRight, history.index + 1)}
              {historyButton(t("workspace.picker.history"), History)}
            </div>}
            <div className="relative flex min-w-0 flex-1 items-center rounded-[var(--picker-field-radius)] bg-background/80">
            {editingPath || !canBrowse ? <Input ref={inputRef} role="combobox" aria-expanded={canBrowse ? suggestions.length > 0 : open} aria-controls={canBrowse ? suggestions.length ? `${optionsId}-suggestions` : undefined : `${optionsId}-${activeColumn}`} aria-activedescendant={suggestions[suggestionIndex] ? `${optionsId}-suggestion-${suggestionIndex}` : undefined} aria-autocomplete="list" aria-busy={loading} value={pathDraft} disabled={disabled || pickingFolder} onChange={event => changeDraft(event.target.value)} onFocus={() => setPathFocused(true)} onBlur={event => { setPathFocused(false); if (canBrowse && !keyboardInteraction && event.relatedTarget !== confirmRef.current) cancelPathEditing(false); }} placeholder={t("workspace.dialog.manual")} aria-label={t("workspace.dialog.manual")} aria-invalid={displayedError ? true : undefined} aria-describedby={displayedError ? errorId : undefined} className="h-11 min-w-0 flex-1 rounded-[var(--picker-field-radius)] border-transparent shadow-none focus-visible:ring-0 text-[16px] leading-5 sm:h-9 sm:text-[13px]" onKeyDown={event => {
              if (composing(event.nativeEvent)) return;
              if (suggestions.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                const next = navigatePicker(event, suggestionIndex < 0 ? null : suggestionIndex, suggestions.length, "wrap");
                if (next !== undefined) setSuggestionIndex(next);
              } else if (suggestions[suggestionIndex] && !event.shiftKey && !event.metaKey && !event.ctrlKey && (event.key === "Enter" || event.key === "Tab")) {
                event.preventDefault(); navigate(suggestions[suggestionIndex].path, undefined, event.key === "Tab");
              } else if (event.key === "Tab" && !event.shiftKey && canBrowse && absoluteDraft && !endsWithSeparator) {
                event.preventDefault(); void completePath();
              } else if (event.key === "Enter") {
                event.preventDefault();
                if (!canBrowse) void chooseProject(pathDraft);
                else if ((event.ctrlKey || event.metaKey) && selectionPath) void chooseProject(selectionPath);
                else void completePath(false);
              }
            }} /> : <nav ref={attachBreadcrumb} aria-label={t("workspace.picker.location")}
              onScroll={event => setBreadcrumbOverflowLeft(event.currentTarget.scrollLeft > 2)}
              onClick={event => { if (!pickingFolder && !(event.target as HTMLElement).closest("button")) editPath(); }}
              className={cn(
                "flex h-11 min-w-0 flex-1 cursor-text items-center overflow-x-auto rounded-[var(--picker-field-radius)] sm:h-9 [scrollbar-width:none]",
                breadcrumbOverflowLeft && "[mask-image:linear-gradient(to_right,transparent,black_22px)]",
              )}>
              {atComputer && <span aria-current="location" className="px-2 font-medium">{computerLabel}</span>}
              {breadcrumbs.map((crumb, index) => <span key={crumb.path} className="flex shrink-0 items-center">
                {index > 0 && <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/60" />}
                  <button type="button" disabled={pickingFolder} aria-current={index === breadcrumbs.length - 1 ? "location" : undefined} onClick={() => navigate(crumb.path)}
                    className="h-11 max-w-48 cursor-pointer truncate rounded-[var(--picker-field-radius)] px-2 text-muted-foreground outline-none hover:bg-foreground/[0.055] focus-visible:ring-2 focus-visible:ring-ring aria-[current=location]:font-medium aria-[current=location]:text-foreground sm:h-9">{crumb.name}</button>
              </span>)}
            </nav>}
            {canBrowse && !editingPath && <HoverHint content={t("workspace.picker.editPath")}>
                <button type="button" disabled={pickingFolder} aria-label={`${t("workspace.picker.editPath")}: ${atComputer ? computerLabel : currentPath}`} onClick={editPath}
                  className="grid size-9 shrink-0 place-items-center rounded-[var(--picker-field-radius)] text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"><Pencil className="size-3.5" /></button>
            </HoverHint>}
            {suggestions.length > 0 && <ul id={`${optionsId}-suggestions`} role="listbox" aria-label={t("workspace.picker.suggestions")}
              className="absolute inset-x-0 top-full z-10 mt-1 max-h-52 overflow-y-auto rounded-[var(--picker-field-radius)] border border-border bg-popover p-1 text-popover-foreground shadow-md">
              {suggestions.map((item, index) => <li key={item.path} id={`${optionsId}-suggestion-${index}`} role="option" aria-selected={suggestionIndex === index}
                onMouseDown={event => event.preventDefault()} onClick={() => navigate(item.path, undefined, true)}
                className="flex min-h-8 cursor-pointer items-center gap-2 rounded-control px-2 hover:bg-muted aria-selected:bg-muted">
                <WorkspaceIcon className="size-4 shrink-0 text-muted-foreground" /><span className="truncate">{item.name}</span>
              </li>)}
            </ul>}
            </div>
            {!compact && filterToolbar}
          </div>
          {compact && filterToolbar}
          {displayedError && (
            <div className="flex shrink-0 items-center justify-between gap-2 bg-muted px-[var(--picker-toolbar-inset)] pb-2.5">
              <p id={errorId} role="alert" className="min-w-0 flex-1 text-xs leading-5 text-destructive">{displayedError}</p>
              {directoryError && <Button variant="ghost" size="sm" onClick={() => setRevision(value => value + 1)} className="h-8 shrink-0 text-[13px] leading-5">{t("workspace.picker.retry")}</Button>}
            </div>
          )}
          <div className={cn("flex min-h-0 flex-1 bg-muted", compact && !canBrowse && "flex-col")}>
            {(!compact || showLocations || !canBrowse) && <nav aria-label={t("workspace.picker.shortcuts")}
              className={cn("flex shrink-0 flex-col overflow-auto bg-muted p-2", compact && canBrowse ? "w-full px-[var(--picker-toolbar-inset)]" : compact && !canBrowse ? "max-h-[45%] w-full px-[var(--picker-toolbar-inset)]" : "w-[var(--picker-sidebar-width)]")}>
              <Scrollbar compact />
              {hostName && (browseHostRoot
                ? <Button size="sm" variant="ghost" title={`${hostName} (/)`} disabled={pickingFolder} aria-current={currentPath === "/" ? "location" : undefined}
                    onClick={() => navigate("/")} className={cn(PLACE_BUTTON_CLASS, "font-medium")}>
                    {hostLabel}<ChevronRight className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
                  </Button>
                : <p className="flex shrink-0 items-center gap-2 px-3 py-1.5 text-ui-label font-medium" title={hostName}>{hostLabel}</p>)}
              {canBrowse && places.map(({ name, path, Icon }) => path && <Button key={path} size="sm" variant="ghost" title={path} disabled={pickingFolder} aria-current={sameWorkspacePath(currentPath, path) ? "location" : undefined} onClick={() => navigate(path)}
                className={PLACE_BUTTON_CLASS}>
                <Icon className="size-4 shrink-0 text-muted-foreground" /><span className="truncate">{name}</span>
              </Button>)}
              {canBrowse && (platform === "Windows" || windowsDrives.length > 0) &&
                <Button size="sm" variant="ghost" disabled={pickingFolder} aria-current={atComputer ? "location" : undefined} onClick={() => visitDirectory(directoryVisit(null))}
                  className={PLACE_BUTTON_CLASS}>
                  <Monitor className="size-4 shrink-0 text-muted-foreground" />{computerLabel}
                </Button>}
              <SidebarSelectionHighlight scope="workspace-saved-location" activeId={currentPath} targetSelector='button[aria-current="location"]' className="relative flex shrink-0 flex-col gap-3"
                highlightClassName={savedSelectionJoin === "top" ? "rounded-t-none" : savedSelectionJoin === "bottom" ? "rounded-b-none" : undefined}>
              {[{ label: t("workspace.picker.favorites"), projects: favorites }, { label: t("workspace.picker.recent"), projects: recentProjects }].map(section => section.projects.length > 0 && (
                <section key={section.label} className="min-w-0 shrink-0">
                  <h3 className="px-3 py-2 text-xs font-medium leading-4 text-muted-foreground">{section.label}</h3>
                  {section.projects.map(project => {
                    const projectDrive = windowsDrives.length > 1 ? windowsDriveRoot(project.path) : null;
                    return <div key={project.path} className={cn("workspace-picker-row group/workspace-saved-row", SIDEBAR_SELECTION_ITEM_CLASS)}
                    onPointerEnter={() => setHoveredLocation(project.path)} onPointerLeave={() => setHoveredLocation(null)}>
                      <button type="button" aria-label={project.path} aria-current={sameWorkspacePath(currentPath, project.path) ? "location" : undefined}
                        disabled={pickingFolder} onMouseDown={event => event.preventDefault()} onClick={() => openShortcut(project)}
                        className={cn(floatingItemClassName, "flex h-11 min-h-11 w-full min-w-0 items-center gap-2 px-3 py-2 text-left group-hover/workspace-saved-row:bg-foreground/[0.055] dark:group-hover/workspace-saved-row:bg-white/[0.08] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring", canFavorite && "pr-12",
                          sameWorkspacePath(currentPath, project.path) && "font-medium text-foreground group-hover/workspace-saved-row:bg-transparent dark:group-hover/workspace-saved-row:bg-transparent",
                          sameWorkspacePath(hoveredLocation, project.path) && (savedSelectionJoin === "top" ? "rounded-b-none" : savedSelectionJoin === "bottom" ? "rounded-t-none" : undefined))}>
                        <WorkspaceIcon className="size-4 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{projectNameFromPath(project.path)}</span>
                        {projectDrive ? <span className="shrink-0 font-mono text-[11px] text-muted-foreground/70">{projectDrive.slice(0, 2)}</span> : null}
                      </button>
                    {favoriteButton(project.path)}
                  </div>;
                  })}
                </section>
              ))}
              </SidebarSelectionHighlight>
            </nav>}
            <div className={cn("relative mr-[var(--picker-toolbar-inset)] flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--picker-field-radius)] bg-[#fcfcfc] dark:bg-muted", compact && "ml-[var(--picker-toolbar-inset)]", compact && showLocations && canBrowse && "hidden")}>
            <SearchSummary query={folderQuery} pending={filter.pending || loading || !!displayedError || !atComputer && !directory} count={options.length} />
            {atComputer && <h3 className="shrink-0 px-5 pb-1 pt-4 text-xs font-medium text-muted-foreground">{t("workspace.picker.drives")}</h3>}
            <div ref={attachColumns} data-workspace-columns className="flex flex-1 min-h-0 min-w-0 overflow-x-auto overscroll-x-contain">
              {columns.map((column, columnIndex) => (!compact || columnIndex === currentColumnIndex) && <WorkspaceDirectoryColumn key={columnIndex} options={column.options} selectedPath={column.selectedPath} initialScrollTop={previewingPath ? 0 : currentVisit.scrollTops[columnIndex] ?? 0} visitRevision={history.revision} activeIndex={highlightActive && columnIndex === activeColumn ? activeOption : null}
                id={`${optionsId}-${columnIndex}`} data-workspace-column={columnIndex} data-current-directory={columnIndex === currentColumnIndex ? "" : undefined} role="listbox" tabIndex={0} aria-activedescendant={highlightActive && columnIndex === activeColumn && column.options.length ? `${optionsId}-${columnIndex}-${activeOption}` : undefined} aria-label={atComputer ? computerLabel : column.path || t("thread.composer.workspace.projectAria")} loading={columnIndex === currentColumnIndex && loading} style={{ width: `${compact ? 100 : 100 / columnCount}%` }} className="relative min-w-0 shrink-0 overflow-x-hidden overflow-y-auto px-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                onFocus={event => { if (event.target === event.currentTarget) pointTo(columnIndex, 0, highlightActive); }}
                onKeyDown={event => {
                  const count = column.options.length;
                  if (!count || pickingFolder || composing(event.nativeEvent) || event.target !== event.currentTarget
                    || event.altKey || event.metaKey || event.ctrlKey) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    return activate(column.options[Math.min(activeIndex, count - 1)], columnIndex);
                  }
                  const index = highlightActive && activeColumn === columnIndex ? activeIndex : null;
                  const next = navigatePicker(event, index, count, "clamp");
                  if (next !== undefined) pointTo(columnIndex, next, true);
                }}
                renderOption={(option, index) => <div role="presentation" className={cn("workspace-picker-row h-full", SIDEBAR_SELECTION_ITEM_CLASS)} data-keyboard-active={highlightActive && columnIndex === activeColumn && index === activeOption ? "" : undefined}>
                  <button id={`${optionsId}-${columnIndex}-${index}`} type="button" role="option" tabIndex={-1} aria-label={option.kind === "drive" ? undefined : option.path} aria-selected={sameWorkspacePath(column.selectedPath, option.path)} aria-posinset={index + 1} aria-setsize={column.options.length} disabled={pickingFolder}
                    onPointerMove={() => pointTo(columnIndex, index)}
                    onMouseDown={event => event.preventDefault()} onClick={() => activate(option, columnIndex)}
                    className={cn(floatingItemClassName, floatingItemFocusClassName, "flex h-full min-h-0 w-full min-w-0 items-center gap-2 px-3 py-2 text-left hover:bg-foreground/[0.055] dark:hover:bg-white/[0.08] disabled:opacity-50", canFavorite && "pr-12",
                      sameWorkspacePath(column.selectedPath, option.path) && "font-medium text-foreground hover:bg-transparent dark:hover:bg-transparent focus:bg-transparent dark:focus:bg-transparent")}>
                    {option.kind === "drive" ? <HardDrive className="size-4 shrink-0 text-muted-foreground" /> : <WorkspaceIcon className="size-4 shrink-0 text-muted-foreground" />}
                    {option.kind === "drive" ? <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                      <bdi className="truncate font-medium"><SearchMark text={option.name} query={folderQuery} /></bdi><bdi className="shrink-0 text-xs text-muted-foreground" dir="ltr">({option.path.slice(0, 2)})</bdi>
                    </span> : option.kind === "manual" ? <WorkspacePickerPath path={option.path} /> : <span className="min-w-0 flex-1 truncate"><SearchMark text={option.name} query={columnIndex === currentColumnIndex ? folderQuery : ""} /></span>}
                    {sameWorkspacePath(option.path, initialPath) && <Check className="h-4 w-4 shrink-0 text-muted-foreground" />}
                  </button>
                  {option.kind !== "drive" && favoriteButton(option.path)}
              </div>}>
              {columnIndex === currentColumnIndex && canBrowse && !loading && (atComputer || directory) && !column.options.length && !displayedError && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-xs leading-4 text-muted-foreground">
                  <FolderSearch className="h-6 w-6 opacity-50" />
                  <p>{t(folderQuery ? "workspace.picker.noMatches" : atComputer ? "workspace.picker.noDrives" : directory?.partial ? "workspace.picker.noMatches" : "workspace.picker.empty")}</p>
                  {!filterQuery && directory?.parent ? (
                    <button type="button" className="min-h-12 underline" onClick={() => navigate(directory.parent!)}>{directory.parent}</button>
                  ) : null}
                </div>
              )}
              </WorkspaceDirectoryColumn>)}
            </div>
            <Scrollbar horizontal viewport={columnsRef} />
            {!atComputer && directory?.truncated && (
              <p className="shrink-0 border-t border-border/50 px-3 py-2 text-xs leading-4 text-muted-foreground">{t("workspace.picker.truncated")}</p>
            )}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-2 bg-muted px-[var(--picker-toolbar-inset)] py-2.5 sm:gap-x-3 sm:px-4 sm:py-3">
            {canBrowse && !atComputer && <label className="mr-auto flex items-center gap-2 text-xs text-muted-foreground sm:text-[13px]"><ToggleButton checked={showHidden} onChange={setShowHidden} label={t("workspace.picker.hidden")} /><span>{t("workspace.picker.hidden")}</span></label>}
            <Button variant="ghost" size="sm" onClick={() => changeOpen(false)} className="h-10 rounded-control px-3.5 text-[13px] leading-5 sm:px-4">{t("workspace.picker.cancel")}</Button>
            <Button ref={confirmRef} size="sm" className="h-10 rounded-control px-4 text-[13px] leading-5" disabled={!selectionPath || pickingFolder || (editingPath && !absoluteDraft)} onClick={() => selectionPath && void chooseProject(selectionPath)}>{t("workspace.picker.select")}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function WorkspaceAccessMenu({ scope, disabled, onChange, hintBoundaryRef }: {
  scope: WorkspaceScopePayload;
  disabled?: boolean;
  onChange?: (scope: WorkspaceScopePayload) => void;
  hintBoundaryRef: RefObject<HTMLElement>;
}) {
  const { t } = useTranslation();
  const coarsePointer = useMediaQuery("(pointer: coarse)");
  const [open, setOpen] = useState(false);
  const [hintOpen, setHintOpen] = useState(false);
  const [hint, setHint] = useState<HTMLDivElement | null>(null);
  const [offsetAbove, setOffsetAbove] = useState<number | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hintEnabled = !open && !coarsePointer;
  const restoreTriggerFocus = useRef(true);
  const pointer = () => { restoreTriggerFocus.current = false; };
  const keyboard = () => { restoreTriggerFocus.current = true; };
  const descriptionId = useId();
  const modes = [
    { mode: "restricted", Icon: RestrictedAccessIcon, label: t("thread.composer.workspace.default"),
      description: t("thread.composer.workspace.defaultDescription") },
    { mode: "full", Icon: FullAccessIcon, label: t("thread.composer.workspace.full"),
      description: t("thread.composer.workspace.fullDescription") },
  ] as const;
  const isFull = scope.access_mode === "full";
  const { label, description, Icon: AccessIcon } = modes[isFull ? 1 : 0];
  const accessLabel = t("thread.composer.workspace.accessAria");
  const escapeFocus = useOverlayEscapeFocus();
  useWorkspaceCommand("access", !disabled && onChange ? () => {
    escapeFocus.rememberOpener();
    setOpen(true);
  } : undefined);

  useEffect(() => { if (disabled || !onChange) setOpen(false); }, [disabled, onChange]);
  useEffect(() => { if (!hintEnabled) setHintOpen(false); }, [hintEnabled]);
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const boundary = hintBoundaryRef.current;
    if (!hint || !trigger || !boundary) return;
    return watchComposerSize(() => {
      const { top, bottom } = trigger.getBoundingClientRect();
      setOffsetAbove(bottom + 8 + hint.offsetHeight <= window.innerHeight ? null : top - boundary.getBoundingClientRect().top + 8);
    }, hint, boundary);
  }, [hint, hintBoundaryRef]);

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <TooltipProvider>
        <Tooltip open={hintEnabled && hintOpen} onOpenChange={next => setHintOpen(hintEnabled && next)}>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild disabled={disabled || !onChange}>
              <button ref={triggerRef} type="button" aria-label={`${accessLabel}: ${label}`} aria-describedby={descriptionId}
                onPointerDown={pointer} onKeyDown={keyboard}
                className={cn(
                  "thread-composer-access touch-target inline-flex h-7 min-w-0 max-w-full shrink items-center gap-1.5 rounded-md px-1.5 text-[12px] font-medium outline-none transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-55 sm:h-8",
                  isFull
                    ? cn("text-orange-600 hover:text-orange-700 dark:text-orange-300 dark:hover:text-orange-200", open && "text-orange-700 dark:text-orange-200")
                    : cn("text-muted-foreground hover:text-foreground", open && "text-foreground"),
                )}>
                <BlurMorph contentKey={scope.access_mode} variant="icon" className="shrink-0">
                  <AccessIcon className="h-3.5 w-3.5 shrink-0" />
                </BlurMorph>
                <BlurMorph contentKey={scope.access_mode} className="min-w-0 max-w-full justify-start">
                  <span className="min-w-0 truncate">{label}</span>
                </BlurMorph>
                <ChevronRight className={cn("h-3 w-3 shrink-0 opacity-75 transition-transform duration-150 ease-out motion-reduce:transition-none", open && "-rotate-90")} aria-hidden />
                <span id={descriptionId} className="sr-only">{description}</span>
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent ref={setHint} side={offsetAbove === null ? "bottom" : "top"} sideOffset={offsetAbove ?? 8}
            className="max-w-[min(28rem,calc(100vw-2rem))] whitespace-pre-wrap break-words">{description}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <DropdownMenuContent side="top" align="start" sideOffset={8} aria-label={accessLabel}
        onPointerDownCapture={pointer} onPointerDownOutside={pointer}
        // Radix handles Escape at the document layer before React's content key handler.
        onKeyDownCapture={keyboard} onEscapeKeyDown={() => { keyboard(); escapeFocus.contentProps.onEscapeKeyDown(); }}
        onCloseAutoFocus={event => {
          escapeFocus.contentProps.onCloseAutoFocus(event);
          if (!restoreTriggerFocus.current) event.preventDefault();
        }}
        className="w-72 max-w-[calc(100vw-2rem)]">
        {modes.map(({ mode, label, description, Icon }) => {
          const optionDescriptionId = `${descriptionId}-${mode}`;
          const accent = mode === "full" && "text-orange-600 dark:text-orange-300";
          const selected = scope.access_mode === mode;
          return <DropdownMenuItem key={mode} role="menuitemradio" aria-checked={selected} aria-label={label}
            aria-describedby={optionDescriptionId}
            className="touch-target flex-col items-stretch gap-0.5 py-2"
            onSelect={() => { if (!disabled && !selected) onChange?.(scopeWithAccessMode(scope, mode)); }}>
            <span className="flex items-center gap-2">
              <Icon className={cn("h-3.5 w-3.5 shrink-0", accent)} aria-hidden />
              <span className={cn("min-w-0 flex-1 font-medium", selected && "text-foreground")}>{label}</span>
              <span aria-hidden className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                {selected && <Check className={cn("h-3.5 w-3.5", accent)} />}
              </span>
            </span>
            <span id={optionDescriptionId} className="ps-[1.375rem] text-caption leading-4 text-muted-foreground">
              {description}
            </span>
          </DropdownMenuItem>;
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
