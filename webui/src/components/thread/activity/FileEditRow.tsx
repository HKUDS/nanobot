import "./file-diff.css";

import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { FileReferenceChip, fileIconForPath } from "@/components/FileReferenceChip";
import { History } from "@/icons";
import type { FileEditDisplayMode } from "@/lib/local-preferences";
import type { UIFileDiff, UIFileEdit } from "@/lib/types";

import { ActivityStep } from "./ActivityStep";
import { formatActivityTarget, safeActivityDetail } from "./activity-text";
import { DiffPair } from "./DiffPair";
import { FileDiffDisclosure } from "./FileDiffDisclosure";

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

function fileEditAction(edit: Pick<UIFileEdit, "operation" | "status">, t: ReturnType<typeof useTranslation>["t"]) {
  const deleting = edit.operation === "delete";
  if (edit.status === "error") return t(`message.agentActivity.${deleting ? "deleteFileFailed" : "editFileFailedShort"}`);
  if (edit.status === "editing") return t(`message.agentActivity.${deleting ? "deletingFile" : "editingFileShort"}`);
  if (edit.operation === "create") return t("message.agentActivity.createdFile");
  return t(`message.agentActivity.${deleting ? "deletedFile" : "editedFileShort"}`);
}

function FileEditRow({ edit, displayMode, onOpenFilePreview }: RowOptions & { edit: FileEditSummary }) {
  const { t } = useTranslation();
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyId = useId();
  const path = edit.absolute_path || edit.path;
  const action = fileEditAction(edit, t);
  const editing = edit.status === "editing";
  const history = edit.history;
  const hasHistory = history && (history.length > 1 || edit.netUnavailable && history.length > 0);
  const historyLabel = hasHistory ? t("message.fileEditCount", { count: history.length }) : "";
  // Status describes the latest attempt; counters and patch describe the latest successful result.
  const successful = edit.status === "done" || history?.some((entry) => entry.status === "done");
  const hasStats = !edit.netUnavailable && !edit.binary && (successful || editing) && (edit.added > 0 || edit.deleted > 0);
  const noNet = successful && !hasStats && !edit.binary && !edit.netUnavailable && !edit.diff && hasHistory;
  return (
    <div className="min-w-0">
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
        action={hasHistory && (
          <button
            type="button"
            aria-expanded={historyOpen}
            aria-controls={historyId}
            aria-label={formatActivityTarget(t, historyLabel, edit.path)}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1 text-[11px] text-muted-foreground hover:bg-muted/65 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setHistoryOpen((wasOpen) => !wasOpen)}
          >
            <History className="h-3 w-3" aria-hidden />{historyLabel}
          </button>
        )}
      />
      {hasHistory && (
        <div id={historyId} hidden={!historyOpen} className="ms-3 border-s border-border/60 ps-2">
          {historyOpen && <ol>{history.map((entry, index) => {
            const label = `${index + 1}. ${fileEditAction(entry, t)}`;
            return <li key={entry.call_id || index}>
              <FileDiffDisclosure
                displayMode="collapsed_diff"
                diff={entry.status === "done" && !entry.binary ? entry.diff : undefined}
                previewPath={entry.absolute_path || entry.path}
                labelTarget={label}
                onOpenFilePreview={onOpenFilePreview}
                renderSummary={() => <div className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground">
                  <span>{label}</span>
                  {entry.status === "done" && !entry.binary && (entry.added > 0 || entry.deleted > 0) && <DiffPair added={entry.added} deleted={entry.deleted} />}
                  {entry.status === "error" && entry.error && <span className="break-words text-destructive">{safeActivityDetail(entry.error)}</span>}
                </div>}
              />
            </li>;
          })}</ol>}
        </div>
      )}
    </div>
  );
}
