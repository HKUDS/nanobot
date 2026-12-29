import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
export const ATTACHMENT_DRAG_TYPE = "application/x-nanobot-attachment";
const accepts = ({ types, files }: DataTransfer) =>
  files?.length || [...(types ?? [])].some(t => t === "Files" || t === ATTACHMENT_DRAG_TYPE);
function insertionPoint({ target, clientX, clientY }: DragEvent) {
  if (!(target instanceof HTMLTextAreaElement)) return;
  const caret = target.ownerDocument.caretPositionFromPoint?.(clientX, clientY);
  const rect = caret?.offsetNode === target ? caret.getClientRect?.() : undefined;
  if (!caret || !rect) return;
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
  const resetDrag = useCallback(() => { dragDepth.current = 0; setIsDragging(false); setCaret(undefined); }, []);
  useEffect(() => {
    if (disabled) return resetDrag();
    if (!isDragging) return;
    document.addEventListener("dragend", resetDrag);
    window.addEventListener("blur", resetDrag);
    return () => { document.removeEventListener("dragend", resetDrag); window.removeEventListener("blur", resetDrag); };
  }, [disabled, isDragging, resetDrag]);
  const handleDrag = (event: DragEvent, action: () => void) => {
    if (!accepts(event.dataTransfer)) return;
    event.preventDefault();
    if (!disabled) action();
  };
  function onPaste(event: ClipboardEvent) {
    const files = [...(event.clipboardData?.items ?? [])].flatMap(i => { const f = i.kind === "file" && i.getAsFile(); return f ? [f] : []; });
    if (!files.length) return;
    event.preventDefault();
    if (!disabled) attach(files, inline ? "paste" : undefined);
  }
  const onDragEnter = (event: DragEvent) => handleDrag(event, () => { dragDepth.current += 1; setIsDragging(true); });
  function onDragOver(event: DragEvent) {
    if (!accepts(event.dataTransfer)) return;
    event.preventDefault();
    const next = !disabled && inline ? insertionPoint(event) : undefined;
    setCaret(next);
    const internal = [...(event.dataTransfer.types ?? [])].includes(ATTACHMENT_DRAG_TYPE);
    event.dataTransfer.dropEffect = disabled || (internal && !next) ? "none" : "copy";
  }
  const onDragLeave = (event: DragEvent) => handleDrag(event, () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) resetDrag();
  });
  function onDrop(event: DragEvent) {
    resetDrag();
    handleDrag(event, () => {
      const transfer = event.dataTransfer;
      attach([...(transfer.files ?? [])], inline ? insertionPoint(event)?.offset : undefined, transfer.getData?.(ATTACHMENT_DRAG_TYPE) || undefined);
    });
  }
  return { isDragging, caret, onPaste, onDragEnter, onDragOver, onDragLeave, onDrop };
}
