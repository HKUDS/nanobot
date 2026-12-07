export const SESSION_DRAG_TYPE = "application/x-nanobot-session-key";

export function hasDraggedSession(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types).includes(SESSION_DRAG_TYPE);
}

export function readDraggedSession(dataTransfer: DataTransfer): string | null {
  return dataTransfer.getData(SESSION_DRAG_TYPE).trim() || null;
}
