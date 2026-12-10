import { memo, useCallback, useId, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { DisclosureContent } from "@/components/ui/disclosure";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { ChevronDown, ChevronRight, ExternalLink } from "@/icons";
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
export function exceedsDiffLineLimit(text: string): boolean {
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

/** Shared disclosure preference state machine for inline & card file diffs. */
export function useFileDiffDisclosure(
  diff: UIFileDiff | undefined,
  displayMode: FileEditDisplayMode,
  onLayoutChange?: () => void,
) {
  const id = useId();
  const [choice, setChoice] = useState<{ mode: FileEditDisplayMode; open: boolean }>();
  const [closing, setClosing] = useState(false);
  const release = useCallback(() => {
    setClosing(false);
    if (onLayoutChange) requestAnimationFrame(onLayoutChange);
  }, [onLayoutChange]);
  const available = displayMode !== "summary" && hasRenderableFileDiff(diff);
  const large = useMemo(
    () => displayMode === "diff" && !!diff?.text && (diff.truncated || exceedsDiffLineLimit(diff.text)),
    [displayMode, diff?.text, diff?.truncated],
  );
  const startsCollapsed = displayMode === "collapsed_diff" || large;
  // Choose the default on the first patch (or preference change). Growing past
  // the large-patch threshold mustn't fold a diff someone is already reading.
  if (available && choice?.mode !== displayMode) {
    setChoice({ mode: displayMode, open: !startsCollapsed });
  }
  const open = available && choice?.open === true;
  const toggle = () => {
    if (!available) return;
    setClosing(open);
    setChoice({ mode: displayMode, open: !open });
    if (onLayoutChange) requestAnimationFrame(onLayoutChange);
  };
  return { id, available, large, startsCollapsed, open, closing, toggle, release };
}

/** Disclosure preferences belong to the file, not the current patch object. */
export function FileDiffDisclosure({
  diff, displayMode, previewPath, onOpenFilePreview, renderSummary,
}: DiffProps & {
  diff?: UIFileDiff;
  displayMode: FileEditDisplayMode;
  renderSummary: (toggle?: () => void) => ReactNode;
}) {
  const { t } = useTranslation();
  const { id, available, large, startsCollapsed, open, closing, toggle, release } = useFileDiffDisclosure(diff, displayMode);
  return (
    <div className="min-w-0">
      <div
        className={cn(
          "flex min-w-0 items-center gap-1",
          available && "cursor-pointer rounded-compact transition-colors hover:bg-[var(--activity-row-hover,hsl(var(--muted)/0.4))]",
        )}
        onClick={available ? toggle : undefined}
      >
        <div className="min-w-0 flex-1">{renderSummary(available && startsCollapsed ? toggle : undefined)}</div>
        {available && (
          <button
            type="button"
            aria-label={formatActivityTarget(t, t(large ? "message.fileEditViewLargeDiff" : "message.fileEditViewDiff"), previewPath)}
            aria-expanded={open}
            aria-controls={id}
            data-testid="file-edit-diff-toggle"
            className="shrink-0 cursor-pointer rounded-sm p-0.5 text-muted-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRight className={cn("h-3.5 w-3.5 transition-transform duration-200 motion-reduce:transition-none", open && "rotate-90")} aria-hidden />
          </button>
        )}
      </div>
      {available && diff && (
        <DisclosureContent id={id} open={open} onExitComplete={release}>
          {(open || closing) && (
            <FileDiffBody
              text={diff.text!}
              truncated={diff.truncated}
              previewPath={previewPath}
              onOpenFilePreview={onOpenFilePreview}
            />
          )}
        </DisclosureContent>
      )}
    </div>
  );
}

// Snapshot/replay can deliver a fresh diff object with identical text. Keep
// the parsed hunks (and Pierre's render inputs) stable in that case.
export const FileDiffBody = memo(function FileDiffBody({
  text,
  truncated,
  previewPath,
  onOpenFilePreview,
  embedded = false,
}: DiffProps & {
  text: string;
  truncated?: boolean;
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  const [expandedLines, setExpandedLines] = useState(false);
  const renderableDiff = useMemo(() => parseRenderableFileDiff({ format: "unified", text }), [text]);
  const totalLineCount = useMemo(() => renderableDiff.hunks.reduce((n, hunk) => n + hunk.lines.length, 0), [renderableDiff]);
  const shouldLimitLines = totalLineCount > INITIAL_VISIBLE_DIFF_LINES;
  const lineLimit = expandedLines ? totalLineCount : Math.min(totalLineCount, INITIAL_VISIBLE_DIFF_LINES);
  const hiddenLineCount = totalLineCount - lineLimit;
  const language = codeLanguageFromPath(previewPath);
  if (!totalLineCount) {
    return (
      <p className={cn("text-xs text-muted-foreground", embedded && "border-t border-border/50 px-3 py-2")}>
        {t("message.fileEditDiffUnavailable")}
      </p>
    );
  }
  return (
    <div
      className={cn(
        "file-edit-diff-surface overflow-hidden",
        embedded
          ? "border-t border-border/55 bg-background/85"
          : "mt-1.5 rounded-control border border-border/70 bg-background/90 shadow-[0_2px_10px_-6px_rgba(15,23,42,0.08)]",
      )}
      data-testid="file-edit-diff"
    >
      <HighlightedDiff language={language} text={text} diff={renderableDiff} lineLimit={lineLimit} />
      {hiddenLineCount > 0 || (expandedLines && shouldLimitLines) ? (
        <div className="border-t border-border/45 bg-muted/30 px-3 py-1.5">
          <button
            type="button"
            className={cn(
              "inline-flex items-center gap-1 rounded-mark px-1.5 py-0.5 text-[11px] font-medium",
              "text-muted-foreground transition-colors hover:bg-muted/65 hover:text-foreground",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
            data-testid={hiddenLineCount > 0 ? "file-edit-diff-expand-lines" : "file-edit-diff-collapse-lines"}
            onClick={() => setExpandedLines(hiddenLineCount > 0)}
          >
            <ChevronDown
              className={cn(
                "h-3 w-3 transition-transform duration-200 motion-reduce:transition-none",
                hiddenLineCount === 0 && "rotate-180",
              )}
              aria-hidden
            />
            <BlurMorph contentKey={hiddenLineCount > 0 ? "expand" : "collapse"}>
              {hiddenLineCount > 0
                ? t("message.fileEditShowMoreLines", {
                    count: hiddenLineCount,
                    defaultValue: "Show {{count}} more lines",
                  })
                : t("message.fileEditShowFewerLines")}
            </BlurMorph>
          </button>
        </div>
      ) : null}
      {truncated ? (
        <div
          className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/45 bg-muted/35 px-3 py-1.5 text-[11px] text-muted-foreground"
          data-testid="file-edit-diff-truncated"
        >
          <span>
            {t("message.fileEditDiffTruncated")}
          </span>
          {previewPath && onOpenFilePreview ? (
            <button
              type="button"
              className={cn(
                "inline-flex items-center gap-1 rounded-mark px-1.5 py-0.5 font-medium",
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
