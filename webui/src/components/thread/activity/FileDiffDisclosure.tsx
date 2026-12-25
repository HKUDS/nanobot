import { memo, useCallback, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { BlurMorph } from "@/components/ui/motion-primitives";
import { ChevronDown, ExternalLink } from "@/icons";
import { codeLanguageFromPath } from "@/lib/code-language";
import { hasRenderableFileDiff, parseRenderableFileDiff } from "@/lib/file-diff";
import type { FileEditDisplayMode } from "@/lib/local-preferences";
import type { UIFileDiff } from "@/lib/types";
import { cn } from "@/lib/utils";

import { DiffSyntaxHighlight } from "./DiffSyntaxHighlight";

const INITIAL_VISIBLE_DIFF_LINES = 160;
const HighlightedDiff = memo(DiffSyntaxHighlight);
const actionClass = cn(
  "inline-flex items-center gap-1 rounded-mark px-1.5 py-0.5 font-medium",
  "text-muted-foreground transition-colors hover:bg-muted/65 hover:text-foreground",
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
);

function exceedsDiffLineLimit(text: string): boolean {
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
  if (available && choice?.mode !== displayMode) {
    const open = displayMode === "diff" && !diff?.truncated && !exceedsDiffLineLimit(diff?.text ?? "");
    setChoice({ mode: displayMode, open });
  }
  const open = available && choice?.open === true;
  const toggle = () => {
    if (!available) return;
    setClosing(open);
    setChoice({ mode: displayMode, open: !open });
    if (onLayoutChange) requestAnimationFrame(onLayoutChange);
  };
  return { id, available, open, closing, toggle, release };
}

export const FileDiffBody = memo(function FileDiffBody({ text, truncated, previewPath, onOpenFilePreview }: {
  text: string;
  truncated?: boolean;
  previewPath: string;
  onOpenFilePreview?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const [expandedLines, setExpandedLines] = useState(false);
  const { diff, count } = useMemo(() => {
    const diff = parseRenderableFileDiff({ format: "unified", text });
    return { diff, count: diff.hunks.reduce((n, hunk) => n + hunk.lines.length, 0) };
  }, [text]);
  if (!count) return <p className="border-t border-border/50 px-3 py-2 text-xs text-muted-foreground">{t("message.fileEditDiffUnavailable")}</p>;
  const lineLimit = expandedLines ? count : Math.min(count, INITIAL_VISIBLE_DIFF_LINES);
  const action = expandedLines ? "collapse" : "expand";
  return (
    <div
      className="file-edit-diff-surface overflow-hidden border-t border-border/55 bg-background/85"
      data-testid="file-edit-diff"
    >
      <HighlightedDiff language={codeLanguageFromPath(previewPath)} {...{ text, diff, lineLimit }} />
      {count > INITIAL_VISIBLE_DIFF_LINES && (
        <div className="border-t border-border/45 bg-muted/30 px-3 py-1.5">
          <button
            type="button"
            className={cn(actionClass, "text-[11px]")}
            data-testid={`file-edit-diff-${action}-lines`}
            onClick={() => setExpandedLines(!expandedLines)}
          >
            <ChevronDown
              className={cn("h-3 w-3 transition-transform duration-200 motion-reduce:transition-none", expandedLines && "rotate-180")}
              aria-hidden
            />
            <BlurMorph contentKey={action}>
              {expandedLines ? t("message.fileEditShowFewerLines")
                : t("message.fileEditShowMoreLines", { count: count - lineLimit, defaultValue: "Show {{count}} more lines" })}
            </BlurMorph>
          </button>
        </div>
      )}
      {truncated ? (
        <div
          className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/45 bg-muted/35 px-3 py-1.5 text-[11px] text-muted-foreground"
          data-testid="file-edit-diff-truncated"
        >
          <span>{t("message.fileEditDiffTruncated")}</span>
          {previewPath && onOpenFilePreview ? (
            <button
              type="button"
              className={actionClass}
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
