import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";

export const ATTACHMENT_DRAG_TYPE = "application/x-nanobot-attachment";

function accepts({ types, files }: DataTransfer) {
  return files?.length || Array.from(types ?? []).some(type => type === "Files" || type === ATTACHMENT_DRAG_TYPE);
}

function insertionPoint({ target, clientX, clientY }: DragEvent) {
  if (!(target instanceof HTMLTextAreaElement)) return;
  const caret = target.ownerDocument.caretPositionFromPoint?.(clientX, clientY);
  if (caret?.offsetNode !== target) return;
  const rect = caret.getClientRect?.();
  if (!rect) return;
  const box = target.getBoundingClientRect();
  return { offset: caret.offset, left: rect.x - box.x, top: rect.y - box.y, height: rect.height };
}

export function useClipboardAndDrop(
  disabled: boolean, inline: boolean,
  attach: (files: File[], position?: number | "paste", existing?: string) => void,
) {
  const [isDragging, setIsDragging] = useState(false);
  const [caret, setCaret] = useState<ReturnType<typeof insertionPoint>>();
  // Entering a nested textarea can fire dragleave while the pointer is still inside the drop zone.
  const dragDepth = useRef(0);
  const resetDrag = useCallback(() => {
    dragDepth.current = 0;
    setIsDragging(false);
    setCaret(undefined);
  }, []);

  useEffect(() => {
    if (disabled) return resetDrag();
    if (!isDragging) return;
    document.addEventListener("dragend", resetDrag);
    window.addEventListener("blur", resetDrag);
    return () => {
      document.removeEventListener("dragend", resetDrag);
      window.removeEventListener("blur", resetDrag);
    };
  }, [disabled, isDragging, resetDrag]);

  function onPaste(event: ClipboardEvent) {
    const files = Array.from(event.clipboardData?.items ?? []).flatMap(item => {
      const file = item.kind === "file" && item.getAsFile();
      return file ? [file] : [];
    });
    if (!files.length) return;
    event.preventDefault();
    if (!disabled) attach(files, inline ? "paste" : undefined);
  }

  function onDragEnter(event: DragEvent) {
    if (!accepts(event.dataTransfer)) return;
    event.preventDefault();
    if (disabled) return;
    dragDepth.current += 1;
    setIsDragging(true);
  }

  function onDragOver(event: DragEvent) {
    if (!accepts(event.dataTransfer)) return;
    event.preventDefault();
    const next = !disabled && inline ? insertionPoint(event) : undefined;
    setCaret(next);
    const internal = Array.from(event.dataTransfer.types ?? []).includes(ATTACHMENT_DRAG_TYPE);
    event.dataTransfer.dropEffect = disabled || (internal && !next) ? "none" : "copy";
  }

  function onDragLeave(event: DragEvent) {
    if (!accepts(event.dataTransfer)) return;
    event.preventDefault();
    if (disabled) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) resetDrag();
  }

  function onDrop(event: DragEvent) {
    resetDrag();
    const transfer = event.dataTransfer;
    if (!accepts(transfer)) return;
    event.preventDefault();
    if (disabled) return;
    const offset = inline ? insertionPoint(event)?.offset : undefined;
    const existing = transfer.getData?.(ATTACHMENT_DRAG_TYPE);
    attach(Array.from(transfer.files ?? []), offset, existing || undefined);
  }

  return { isDragging, caret, onPaste, onDragEnter, onDragOver, onDragLeave, onDrop };
}
