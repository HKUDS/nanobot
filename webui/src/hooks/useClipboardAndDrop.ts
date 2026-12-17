import { useCallback, useEffect, useRef, useState } from "react";

/** Extract attachment ``File``s from a paste / drop event.
 *
 * Deliberate behaviour:
 *   - Every item whose ``kind === "file"`` is forwarded to the attachment
 *     queue so unsupported types surface localized rejection errors instead of
 *     being silently dropped; HTML fragments are ignored (defending against
 *     remote URL fetch + XSS surfaces).
 *   - Plain text pasted alongside no files is *not* consumed by this helper,
 *     so the caller can still let the textarea receive it naturally.
 */
function extractFilesFromPaste(
  event: ClipboardEvent | React.ClipboardEvent,
): File[] {
  const clipboard = (event as ClipboardEvent).clipboardData
    ?? (event as React.ClipboardEvent).clipboardData;
  if (!clipboard) return [];
  const files: File[] = [];
  for (const item of Array.from(clipboard.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

function extractFilesFromDrop(
  event: DragEvent | React.DragEvent,
): File[] {
  const dt = (event as DragEvent).dataTransfer
    ?? (event as React.DragEvent).dataTransfer;
  if (!dt) return [];
  return Array.from(dt.files ?? []);
}

function hasTransferFiles(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  return Array.from(dt.types ?? []).includes("Files") || (dt.files?.length ?? 0) > 0;
}

export interface UseClipboardAndDropApi {
  isDragging: boolean;
  onPaste: (
    event: React.ClipboardEvent,
  ) => void;
  onDragEnter: (event: React.DragEvent) => void;
  onDragOver: (event: React.DragEvent) => void;
  onDragLeave: (event: React.DragEvent) => void;
  onDrop: (event: React.DragEvent) => void;
}

/** Wire paste + drag-and-drop to a callback.
 *
 * The hook owns ``isDragging`` state and the refcount that keeps it accurate
 * across nested ``dragenter`` / ``dragleave`` events (a known DOM gotcha: the
 * text cursor inside a textarea fires ``dragleave`` on entry, flicking the
 * highlight off otherwise). */
export function useClipboardAndDrop(
  onImageFiles: (files: File[]) => void,
  { disabled = false }: { disabled?: boolean } = {},
): UseClipboardAndDropApi {
  const [isDragging, setIsDragging] = useState(false);
  const dragDepth = useRef(0);

  useEffect(() => {
    if (!disabled) return;
    dragDepth.current = 0;
    setIsDragging(false);
  }, [disabled]);

  useEffect(() => {
    if (!isDragging) return;
    const resetDrag = () => {
      dragDepth.current = 0;
      setIsDragging(false);
    };
    document.addEventListener("dragend", resetDrag);
    window.addEventListener("blur", resetDrag);
    return () => {
      document.removeEventListener("dragend", resetDrag);
      window.removeEventListener("blur", resetDrag);
    };
  }, [isDragging]);

  const onPaste = useCallback(
    (event: React.ClipboardEvent) => {
      const files = extractFilesFromPaste(event);
      if (files.length === 0) return;
      // Consume only when an attachment is actually present; plain-text paste
      // still reaches the textarea unmolested.
      event.preventDefault();
      if (!disabled) onImageFiles(files);
    },
    [disabled, onImageFiles],
  );

  const onDragEnter = useCallback((event: React.DragEvent) => {
    if (!hasTransferFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (disabled) return;
    dragDepth.current += 1;
    setIsDragging(true);
  }, [disabled]);

  const onDragOver = useCallback((event: React.DragEvent) => {
    if (!hasTransferFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = disabled ? "none" : "copy";
  }, [disabled]);

  const onDragLeave = useCallback((event: React.DragEvent) => {
    if (!hasTransferFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (disabled) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setIsDragging(false);
  }, [disabled]);

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      dragDepth.current = 0;
      setIsDragging(false);
      const files = extractFilesFromDrop(event);
      if (!hasTransferFiles(event.dataTransfer) && files.length === 0) return;
      // Always intercept file drops so unsupported files never navigate the tab away.
      event.preventDefault();
      if (!disabled && files.length > 0) onImageFiles(files);
    },
    [disabled, onImageFiles],
  );

  return { isDragging, onPaste, onDragEnter, onDragOver, onDragLeave, onDrop };
}
