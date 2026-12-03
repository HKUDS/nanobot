import { memo, useCallback, useId, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { DisclosureContent } from "@/components/ui/disclosure";
import { ChevronDown, ChevronRight, ChevronUp, ExternalLink } from "@/icons";
import { codeLanguageFromPath } from "@/lib/code-language";
import { hasRenderableFileDiff, parseRenderableFileDiff } from "@/lib/file-diff";
import type { FileEditDisplayMode } from "@/lib/local-preferences";
import type { UIFileDiff } from "@/lib/types";
import { cn } from "@/lib/utils";

import { formatActivityTarget } from "./activity-text";
import { DiffSyntaxHighlight } from "./DiffSyntaxHighlight";

const INITIAL_VISIBLE_DIFF_LINES = 160;
const HighlightedDiff = memo(DiffSyntaxHighlight);

// Inspect only enough hunk lines to choose the default. Parsing and highlighting
// belong to the open body, never to a summary or a closed disclosure.
function exceedsLineLimit(text: string): boolean {
  const start = text.indexOf("@@ ");
  if (start < 0) return false;
  const line = /^[ +-]/gm;
  line.lastIndex = start;
  let count = 0;
  while (line.test(text)) {
    if (++count > INITIAL_VISIBLE_DIFF_LINES) return true;
  }
  return false;
}

interface DiffProps {
  previewPath: string;
  onOpenFilePreview?: (path: string) => void;
}

/** Disclosure preferences belong to the file/entry, not the current patch object. */
export function FileDiffDisclosure({
  diff, displayMode, previewPath, labelTarget = previewPath, onOpenFilePreview, renderSummary, action,
}: DiffProps & {
  diff?: UIFileDiff;
  displayMode: FileEditDisplayMode;
  labelTarget?: string;
  renderSummary: (toggle?: () => void) => ReactNode;
  action?: ReactNode;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [choice, setChoice] = useState<{ mode: FileEditDisplayMode; open: boolean }>();
  const [closing, setClosing] = useState(false);
  const release = useCallback(() => setClosing(false), []);
  const available = displayMode !== "summary" && hasRenderableFileDiff(diff);
  const large = useMemo(() => displayMode === "diff" && !!diff?.text
    && (diff.truncated || exceedsLineLimit(diff.text)), [displayMode, diff?.text, diff?.truncated]);
  const startsCollapsed = displayMode === "collapsed_diff" || large;
  // Choose the default on the first patch (or preference change). Growing past
  // the large-patch threshold mustn't fold a diff someone is already reading.
  if (available && choice?.mode !== displayMode) {
    setChoice({ mode: displayMode, open: !startsCollapsed });
  }
  const open = available && choice?.open === true;
  const toggle = () => {
    setClosing(open);
    setChoice({ mode: displayMode, open: !open });
  };
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-1">
        <div
          className={cn("flex min-w-0 flex-1 items-center gap-1", available && "cursor-pointer rounded-md hover:bg-muted/35")}
          onClick={available ? toggle : undefined}
        >
          {available && (
            <button
              type="button"
              aria-label={formatActivityTarget(t, t(large ? "message.fileEditViewLargeDiff" : "message.fileEditViewDiff"), labelTarget)}
              aria-expanded={open}
              aria-controls={id}
              data-testid="file-edit-diff-toggle"
              className="shrink-0 cursor-pointer rounded-sm text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronRight className={cn("h-3 w-3 transition-transform duration-200 motion-reduce:transition-none", open && "rotate-90")} aria-hidden />
            </button>
          )}
          <div className="min-w-0 flex-1">{renderSummary(available && startsCollapsed ? toggle : undefined)}</div>
        </div>
        {action}
      </div>
      {available && diff && (
        <DisclosureContent id={id} open={open} onExitComplete={release}>
          {(open || closing) && <FileDiffBody text={diff.text!} truncated={diff.truncated} previewPath={previewPath} onOpenFilePreview={onOpenFilePreview} />}
        </DisclosureContent>
      )}
    </div>
  );
}

// Snapshot/replay can deliver a fresh diff object with identical text. Keep
// the parsed hunks (and Pierre's render inputs) stable in that case.
const FileDiffBody = memo(function FileDiffBody({ text, truncated, previewPath, onOpenFilePreview }: DiffProps & { text: string; truncated?: boolean }) {
  const { t } = useTranslation();
  const [expandedLines, setExpandedLines] = useState(false);
  const renderableDiff = useMemo(() => parseRenderableFileDiff({ format: "unified", text }), [text]);
  const totalLineCount = useMemo(() => renderableDiff.hunks.reduce((n, hunk) => n + hunk.lines.length, 0), [renderableDiff]);
  const shouldLimitLines = totalLineCount > INITIAL_VISIBLE_DIFF_LINES;
  const lineLimit = expandedLines ? totalLineCount : Math.min(totalLineCount, INITIAL_VISIBLE_DIFF_LINES);
  const hiddenLineCount = totalLineCount - lineLimit;
  const language = codeLanguageFromPath(previewPath);
  if (!totalLineCount) return <p className="text-xs text-muted-foreground">{t("message.fileEditDiffUnavailable")}</p>;
  return (
    <div
      className="file-edit-diff-surface mt-1 overflow-hidden rounded-md border border-border/55 bg-background/80 shadow-[0_1px_0_rgba(15,23,42,0.03)]"
      data-testid="file-edit-diff"
    >
      <HighlightedDiff language={language} text={text} diff={renderableDiff} lineLimit={lineLimit} />
      {hiddenLineCount > 0 ? (
        <div className="border-t border-border/45 bg-muted/30 px-2 py-1">
          <button
            type="button"
            className={cn(
              "inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium",
              "text-muted-foreground transition-colors hover:bg-muted/65 hover:text-foreground",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
            data-testid="file-edit-diff-expand-lines"
            onClick={() => setExpandedLines(true)}
          >
            <ChevronDown className="h-3 w-3" aria-hidden />
            {t("message.fileEditShowMoreLines", {
              count: hiddenLineCount,
              defaultValue: "Show {{count}} more lines",
            })}
          </button>
        </div>
      ) : expandedLines && shouldLimitLines ? (
        <div className="border-t border-border/45 bg-muted/30 px-2 py-1">
          <button
            type="button"
            className={cn(
              "inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium",
              "text-muted-foreground transition-colors hover:bg-muted/65 hover:text-foreground",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
            data-testid="file-edit-diff-collapse-lines"
            onClick={() => setExpandedLines(false)}
          >
            <ChevronUp className="h-3 w-3" aria-hidden />
            {t("message.fileEditShowFewerLines")}
          </button>
        </div>
      ) : null}
      {truncated ? (
        <div
          className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/45 bg-muted/35 px-2 py-1 text-[11px] text-muted-foreground"
          data-testid="file-edit-diff-truncated"
        >
          <span>
            {t("message.fileEditDiffTruncated")}
          </span>
          {previewPath && onOpenFilePreview ? (
            <button
              type="button"
              className={cn(
                "inline-flex items-center gap-1 rounded px-1 py-0.5 font-medium",
                "text-muted-foreground transition-colors hover:bg-muted/65 hover:text-foreground",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              )}
              data-testid="file-edit-diff-open-file"
              onClick={() => onOpenFilePreview(previewPath)}
            >
              <ExternalLink className="h-3 w-3" aria-hidden />
              {t("message.fileEditOpenFile")}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
