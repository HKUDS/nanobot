import "./file-diff.css";

import { useTranslation } from "react-i18next";

import { FileReferenceChip } from "@/components/FileReferenceChip";
import type { UIFileDiff, UIFileEdit } from "@/lib/types";

import { ActivityStep } from "./ActivityStep";
import { formatActivityTarget } from "./activity-text";
import { DiffPair } from "./DiffPair";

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

export function isCancelledNoNetEdit(edit: FileEditSummary): boolean {
  const history = edit.history ?? [];
  const successful = edit.status === "done" || history.some((entry) => entry.status === "done");
  const hasStats = !edit.netUnavailable && !edit.binary && (successful || edit.status === "editing") && (edit.added > 0 || edit.deleted > 0);
  return successful && !hasStats && !edit.binary && !edit.netUnavailable && !edit.diff && history.length > 1;
}

export function fileEditAction(edit: Pick<UIFileEdit, "operation" | "status">, t: ReturnType<typeof useTranslation>["t"]) {
  const deleting = edit.operation === "delete";
  if (edit.status === "error") return t(`message.agentActivity.${deleting ? "deleteFileFailed" : "editFileFailedShort"}`);
  if (edit.status === "editing") return t(`message.agentActivity.${deleting ? "deletingFile" : "editingFileShort"}`);
  if (edit.operation === "create") return t("message.agentActivity.createdFile");
  return t(`message.agentActivity.${deleting ? "deletedFile" : "editedFileShort"}`);
}

/** Compact single-line timeline entry used in the collapsed live preview wheel. */
export function FileEditTimelineRow({ edit }: { edit: FileEditSummary }) {
  const { t } = useTranslation();
  const path = edit.absolute_path || edit.path;
  const action = fileEditAction(edit, t);
  const editing = edit.status === "editing";
  const history = edit.history ?? [];
  const successful = edit.status === "done" || history.some((entry) => entry.status === "done");
  const hasStats = !edit.netUnavailable && !edit.binary && (successful || editing) && (edit.added > 0 || edit.deleted > 0);
  const noNet = isCancelledNoNetEdit(edit);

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
