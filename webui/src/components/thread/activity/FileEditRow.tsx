import "./file-diff.css";

import { useTranslation } from "react-i18next";

import { FileReferenceChip } from "@/components/FileReferenceChip";
import type { UIFileEdit } from "@/lib/types";

import { ActivityStep } from "./ActivityStep";
import { formatActivityTarget } from "./activity-text";
import { DiffPair } from "./DiffPair";

export interface FileEditSummary extends Pick<UIFileEdit, "path" | "absolute_path" | "added" | "deleted" | "status" | "operation" | "error" | "diff"> {
  key: string;
  approximate: boolean;
  binary: boolean;
  pending: boolean;
  history?: UIFileEdit[];
  netUnavailable?: boolean;
  live?: boolean;
}

export function fileEditView(edit: FileEditSummary) {
  const history = edit.history ?? [];
  const editing = edit.status === "editing";
  const success = edit.status === "done" || history.some((entry) => entry.status === "done");
  const text = !edit.netUnavailable && !edit.binary;
  const hasStats = text && (success || editing) && (edit.added > 0 || edit.deleted > 0);
  return {
    path: edit.absolute_path || edit.path,
    editing,
    hasStats,
    diff: text && success ? edit.diff : undefined,
    noNet: text && success && !hasStats && !edit.diff && history.length > 1,
  };
}

export function isCancelledNoNetEdit(edit: FileEditSummary): boolean {
  return fileEditView(edit).noNet;
}

export function fileEditAction(edit: Pick<UIFileEdit, "operation" | "status">, t: ReturnType<typeof useTranslation>["t"]) {
  const deleting = edit.operation === "delete";
  if (edit.status === "error") return t(`message.agentActivity.${deleting ? "deleteFileFailed" : "editFileFailedShort"}`);
  if (edit.status === "editing") return t(`message.agentActivity.${deleting ? "deletingFile" : "editingFileShort"}`);
  if (edit.operation === "create") return t("message.agentActivity.createdFile");
  return t(`message.agentActivity.${deleting ? "deletedFile" : "editedFileShort"}`);
}

export function useFileEditDisplay(edit: FileEditSummary) {
  const { t } = useTranslation();
  const { path, editing, hasStats, noNet, diff } = fileEditView(edit);
  const preparing = edit.pending && !edit.path ? t("message.fileEditPreparing") : undefined;
  const stats = hasStats && <DiffPair added={edit.added} deleted={edit.deleted} live={edit.live} />;
  return { t, path, editing, stats, noNet, diff, preparing, action: fileEditAction(edit, t) };
}

export function FileEditTimelineRow({ edit }: { edit: FileEditSummary }) {
  const { t, path, editing, stats, noNet, preparing, action } = useFileEditDisplay(edit);
  const error = edit.status === "error";

  return (
    <ActivityStep
      showMarker={false}
      active={editing}
      tone={error ? "error" : editing ? "active" : "success"}
      className="text-[12px]"
      ariaLabel={formatActivityTarget(t, action, edit.path)}
      label={action}
      labelClassName={error ? "font-normal text-destructive/85" : "font-normal text-muted-foreground"}
      target={preparing ?? (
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
      aside={stats || ((edit.netUnavailable || noNet) ? (
        <span>{t(edit.netUnavailable ? "message.fileEditDiffUnavailable" : "message.fileEditNoNetChanges")}</span>
      ) : undefined)}
    />
  );
}
