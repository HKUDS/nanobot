import "./file-diff.css";
import "./activity-shell.css";

import { useCallback, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { FileReferenceChip, fileIconForPath, splitFilePath } from "@/components/FileReferenceChip";
import { DisclosureContent } from "@/components/ui/disclosure";
import { HoverHint } from "@/components/ui/tooltip";
import { ChevronRight, ExternalLink, FileCode2 } from "@/icons";
import { hasRenderableFileDiff } from "@/lib/file-diff";
import type { FileEditDisplayMode } from "@/lib/local-preferences";
import type { UIFileDiff, UIFileEdit } from "@/lib/types";
import { cn } from "@/lib/utils";

import { ActivityStep } from "./ActivityStep";
import { formatActivityTarget } from "./activity-text";
import { DiffPair } from "./DiffPair";
import { exceedsDiffLineLimit, FileDiffBody, FileDiffDisclosure } from "./FileDiffDisclosure";

export interface FileEditSummary {
  key: string;
  path: string;
  absolute_path?: string;
  added: number;
  deleted: number;
  approximate: boolean;
  binary: boolean;
  status: UIFileEdit["status"];
  operation?: UIFileEdit["operation"];
  pending: boolean;
  error?: string;
  diff?: UIFileDiff;
  history?: UIFileEdit[];
  netUnavailable?: boolean;
  live?: boolean;
}

interface RowOptions {
  displayMode: FileEditDisplayMode;
  onOpenFilePreview?: (path: string) => void;
}

export function FileEditGroup({ edits, ...options }: RowOptions & { edits: FileEditSummary[] }) {
  return <>{edits.map((edit) => <FileEditRow key={edit.key} edit={edit} {...options} />)}</>;
}

/** Compact single-line timeline entry used inside ThinkingReasoningShell so file edits align seamlessly with other steps. */
export function FileEditTimelineGroup({
  edits,
  onOpenFilePreview,
}: {
  edits: FileEditSummary[];
  onOpenFilePreview?: (path: string) => void;
}) {
  return (
    <>
      {edits.map((edit) => (
        <FileEditTimelineRow key={edit.key} edit={edit} onOpenFilePreview={onOpenFilePreview} />
      ))}
    </>
  );
}

/** Unified warm-surface card grouping all file edits & diffs for an activity cluster without fragmenting the reasoning shell. */
export function FileChangesCard({
  edits,
  displayMode,
  onOpenFilePreview,
  className,
}: {
  edits: FileEditSummary[];
  displayMode: FileEditDisplayMode;
  onOpenFilePreview?: (path: string) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const [openOverrides, setOpenOverrides] = useState<{
    mode: FileEditDisplayMode;
    map: Record<string, boolean>;
  }>(() => ({ mode: displayMode, map: {} }));

  const effectiveOverrides = openOverrides.mode === displayMode ? openOverrides.map : {};

  const editStates = useMemo(() => {
    return edits.map((edit) => {
      const history = edit.history ?? [];
      const successful = edit.status === "done" || history.some((entry) => entry.status === "done");
      const diff = successful && !edit.netUnavailable && !edit.binary ? edit.diff : undefined;
      const available = displayMode !== "summary" && hasRenderableFileDiff(diff);
      const large = displayMode === "diff" && !!diff?.text
        && (diff.truncated || exceedsDiffLineLimit(diff.text));
      const defaultOpen = available && displayMode === "diff" && !large;
      const open = available && (effectiveOverrides[edit.key] ?? defaultOpen);
      return { edit, diff, available, large, open, successful };
    });
  }, [displayMode, edits, effectiveOverrides]);

  const toggleKey = useCallback((key: string, nextOpen: boolean) => {
    setOpenOverrides((current) => ({
      mode: displayMode,
      map: { ...(current.mode === displayMode ? current.map : {}), [key]: nextOpen },
    }));
  }, [displayMode]);

  const renderable = editStates.filter((item) => item.available);
  const allOpen = renderable.length > 0 && renderable.every((item) => item.open);

  const toggleAll = useCallback(() => {
    const next = !allOpen;
    const map: Record<string, boolean> = {};
    for (const item of renderable) map[item.edit.key] = next;
    setOpenOverrides({ mode: displayMode, map });
  }, [allOpen, displayMode, renderable]);

  if (!edits.length) return null;

  const totalAdded = edits.reduce((sum, edit) => sum + (edit.added || 0), 0);
  const totalDeleted = edits.reduce((sum, edit) => sum + (edit.deleted || 0), 0);
  const hasAnyStats = edits.some((edit) => !edit.netUnavailable && !edit.binary && (edit.added > 0 || edit.deleted > 0));
  const anyLive = edits.some((edit) => edit.live);

  return (
    <section
      data-testid="file-changes-card"
      aria-label={t("message.fileChangesTitle", { count: edits.length, defaultValue: "Modified {{count}} files" })}
      className={cn(
        "file-changes-card w-full max-w-[45rem] overflow-hidden rounded-control",
        className,
      )}
    >
      {edits.length > 1 ? (
        <div className="file-changes-card-header flex items-center gap-2 border-b border-border/55 px-3 py-1.5">
          <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground/80" aria-hidden />
          <span className="min-w-0 truncate text-[12px] font-medium text-foreground/82">
            {t("message.fileChangesCount", {
              count: edits.length,
              defaultValue: "{{count}} files changed",
            })}
          </span>
          {hasAnyStats ? (
            <span className="text-[11.5px] font-medium">
              <DiffPair added={totalAdded} deleted={totalDeleted} live={anyLive} />
            </span>
          ) : null}
          {renderable.length > 0 ? (
            <button
              type="button"
              onClick={toggleAll}
              className="ms-auto shrink-0 rounded-mark px-1.5 py-0.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.045] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {allOpen
                ? t("message.collapseAllDiffs", { defaultValue: "Collapse all" })
                : t("message.expandAllDiffs", { defaultValue: "Expand all" })}
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="divide-y divide-border/55">
        {editStates.map(({ edit, diff, available, large, open, successful }) => (
          <FileChangesCardItem
            key={edit.key}
            edit={edit}
            diff={diff}
            available={available}
            large={large}
            open={open}
            successful={successful}
            onToggle={() => toggleKey(edit.key, !open)}
            onOpenFilePreview={onOpenFilePreview}
          />
        ))}
      </div>
    </section>
  );
}

function FileChangesCardItem({
  edit,
  diff,
  available,
  large,
  open,
  successful,
  onToggle,
  onOpenFilePreview,
}: {
  edit: FileEditSummary;
  diff?: UIFileDiff;
  available: boolean;
  large: boolean;
  open: boolean;
  successful: boolean;
  onToggle: () => void;
  onOpenFilePreview?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [closing, setClosing] = useState(false);
  const release = useCallback(() => setClosing(false), []);
  const path = edit.absolute_path || edit.path;
  const action = fileEditAction(edit, t);
  const editing = edit.status === "editing";
  const history = edit.history ?? [];
  const hasStats = !edit.netUnavailable && !edit.binary && (successful || editing) && (edit.added > 0 || edit.deleted > 0);
  const noNet = successful && !hasStats && !edit.binary && !edit.netUnavailable && !edit.diff && history.length > 1;
  const Icon = fileIconForPath(path);
  const { directory, name } = splitFilePath(edit.path);

  const handleToggle = () => {
    if (!available) return;
    setClosing(open);
    onToggle();
  };

  const showStatusBadge = edit.status === "error" || editing || edit.operation === "create" || edit.operation === "delete";

  return (
    <div className="min-w-0">
      <div
        role={available ? "button" : undefined}
        tabIndex={available ? 0 : undefined}
        aria-expanded={available ? open : undefined}
        aria-controls={available ? id : undefined}
        aria-label={available ? formatActivityTarget(t, t(large ? "message.fileEditViewLargeDiff" : "message.fileEditViewDiff"), path) : formatActivityTarget(t, action, edit.path)}
        onClick={available ? handleToggle : undefined}
        onKeyDown={available ? (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            handleToggle();
          }
        } : undefined}
        className={cn(
          "file-changes-row-trigger group/file-row flex min-w-0 items-center gap-2 px-3 py-2 text-[12.5px] leading-5",
          available && "cursor-pointer",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        )}
      >
        <Icon
          className={cn(
            "h-3.5 w-3.5 shrink-0",
            edit.status === "error" ? "text-destructive/80" : "text-muted-foreground/80",
          )}
          aria-hidden
        />
        {showStatusBadge ? (
          <span
            className={cn(
              "shrink-0 rounded-mark px-1.5 py-px text-[10.5px] font-medium leading-4",
              edit.status === "error"
                ? "bg-destructive/10 text-destructive/85"
                : edit.operation === "create"
                  ? "bg-diff-added text-diff-added-foreground"
                  : edit.operation === "delete"
                    ? "bg-diff-deleted text-diff-deleted-foreground"
                    : "bg-foreground/[0.06] text-muted-foreground",
            )}
          >
            {action}
          </span>
        ) : null}
        <HoverHint
          content={path}
          enabled={Boolean(path)}
          contentClassName="font-mono text-[11.5px] leading-snug"
        >
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] tracking-[-0.01em]">
            {edit.pending && !edit.path ? (
              <span className="font-sans text-muted-foreground">{t("message.fileEditPreparing")}</span>
            ) : (
              <>
                {directory ? <span className="text-muted-foreground/80">{directory}</span> : null}
                <span className="font-medium text-foreground/90">{name}</span>
              </>
            )}
          </span>
        </HoverHint>
        {hasStats ? (
          <span className="shrink-0 text-[11.5px] font-medium">
            <DiffPair added={edit.added} deleted={edit.deleted} live={edit.live} />
          </span>
        ) : null}
        {(edit.netUnavailable || noNet) ? (
          <span className="shrink-0 text-[11px] text-muted-foreground">
            {t(edit.netUnavailable ? "message.fileEditDiffUnavailable" : "message.fileEditNoNetChanges")}
          </span>
        ) : null}
        {onOpenFilePreview && edit.path ? (
          <HoverHint content={t("message.fileEditOpenFile", { defaultValue: "打开文件" })}>
            <button
              type="button"
              aria-label={formatActivityTarget(t, t("message.fileEditOpenFile", { defaultValue: "Open file" }), edit.path)}
              onClick={(event) => {
                event.stopPropagation();
                onOpenFilePreview(path);
              }}
              className="shrink-0 rounded-mark p-1 text-muted-foreground/65 opacity-0 transition-opacity hover:bg-foreground/[0.06] hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/file-row:opacity-100"
            >
              <ExternalLink className="h-3 w-3" aria-hidden />
            </button>
          </HoverHint>
        ) : null}
        {available ? (
          <ChevronRight
            data-testid="file-edit-diff-toggle"
            className={cn(
              "h-3.5 w-3.5 shrink-0 text-muted-foreground/60 transition-transform duration-200 motion-reduce:transition-none",
              "group-hover/file-row:text-foreground/80",
              open && "rotate-90 text-foreground/75",
            )}
            aria-hidden
          />
        ) : null}
      </div>
      {available && diff ? (
        <DisclosureContent id={id} open={open} onExitComplete={release}>
          {(open || closing) && (
            <FileDiffBody
              text={diff.text!}
              truncated={diff.truncated}
              previewPath={path}
              onOpenFilePreview={onOpenFilePreview}
              embedded
            />
          )}
        </DisclosureContent>
      ) : null}
    </div>
  );
}

function fileEditAction(edit: Pick<UIFileEdit, "operation" | "status">, t: ReturnType<typeof useTranslation>["t"]) {
  const deleting = edit.operation === "delete";
  if (edit.status === "error") return t(`message.agentActivity.${deleting ? "deleteFileFailed" : "editFileFailedShort"}`);
  if (edit.status === "editing") return t(`message.agentActivity.${deleting ? "deletingFile" : "editingFileShort"}`);
  if (edit.operation === "create") return t("message.agentActivity.createdFile");
  return t(`message.agentActivity.${deleting ? "deletedFile" : "editedFileShort"}`);
}

function FileEditTimelineRow({
  edit,
  onOpenFilePreview,
}: {
  edit: FileEditSummary;
  onOpenFilePreview?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const path = edit.absolute_path || edit.path;
  const action = fileEditAction(edit, t);
  const editing = edit.status === "editing";
  const history = edit.history ?? [];
  const successful = edit.status === "done" || history.some((entry) => entry.status === "done");
  const hasStats = !edit.netUnavailable && !edit.binary && (successful || editing) && (edit.added > 0 || edit.deleted > 0);
  const noNet = successful && !hasStats && !edit.binary && !edit.netUnavailable && !edit.diff && history.length > 1;

  return (
    <ActivityStep
      showMarker={false}
      active={editing}
      tone={edit.status === "error" ? "error" : editing ? "active" : "success"}
      className="text-[12px]"
      ariaLabel={formatActivityTarget(t, action, edit.path)}
      label={action}
      labelClassName={edit.status === "error" ? "font-normal text-destructive/85" : "font-normal text-muted-foreground"}
      target={edit.pending && !edit.path ? t("message.fileEditPreparing") : (
        <FileReferenceChip
          path={edit.path}
          tooltipPath={path}
          previewPath={path}
          onOpen={onOpenFilePreview}
          display="path"
          showIcon={false}
          active={editing}
          className="min-w-0 max-w-full"
          truncateFromStart
          textClassName="font-mono text-[11.5px] text-foreground/85"
          testId="activity-file-reference"
        />
      )}
      aside={
        hasStats ? (
          <DiffPair added={edit.added} deleted={edit.deleted} live={edit.live} />
        ) : (edit.netUnavailable || noNet) ? (
          <span>{t(edit.netUnavailable ? "message.fileEditDiffUnavailable" : "message.fileEditNoNetChanges")}</span>
        ) : undefined
      }
    />
  );
}

function FileEditRow({ edit, displayMode, onOpenFilePreview }: RowOptions & { edit: FileEditSummary }) {
  const { t } = useTranslation();
  const path = edit.absolute_path || edit.path;
  const action = fileEditAction(edit, t);
  const editing = edit.status === "editing";
  const history = edit.history ?? [];
  // Status describes the latest attempt; counters and patch describe the latest successful result.
  const successful = edit.status === "done" || history.some((entry) => entry.status === "done");
  const hasStats = !edit.netUnavailable && !edit.binary && (successful || editing) && (edit.added > 0 || edit.deleted > 0);
  const noNet = successful && !hasStats && !edit.binary && !edit.netUnavailable && !edit.diff && history.length > 1;
  return (
    <FileDiffDisclosure
      diff={successful && !edit.netUnavailable && !edit.binary ? edit.diff : undefined}
      displayMode={displayMode}
      previewPath={path}
      onOpenFilePreview={onOpenFilePreview}
      renderSummary={(toggle) => (
        <ActivityStep
          icon={fileIconForPath(path)}
          markerLabel={action}
          active={editing}
          tone={edit.status === "error" ? "error" : editing ? "active" : "success"}
          className="text-xs"
          ariaLabel={formatActivityTarget(t, action, edit.path)}
          label={edit.pending && !edit.path ? t("message.fileEditPreparing") : (
            <span className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap">
              <span className="flex min-w-0 shrink overflow-hidden">
                <FileReferenceChip
                  path={edit.path}
                  tooltipPath={path}
                  previewPath={path}
                  onOpen={toggle ?? onOpenFilePreview}
                  display="path"
                  showIcon={false}
                  active={editing}
                  className="min-w-0"
                  truncateFromStart
                  textClassName="text-[12px]"
                  testId="activity-file-reference"
                />
              </span>
              {hasStats && <DiffPair added={edit.added} deleted={edit.deleted} live={edit.live} />}
              {(edit.netUnavailable || noNet) && <span className="text-muted-foreground">
                {t(edit.netUnavailable ? "message.fileEditDiffUnavailable" : "message.fileEditNoNetChanges")}
              </span>}
            </span>
          )}
        />
      )}
    />
  );
}
