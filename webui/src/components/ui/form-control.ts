import type { KeyboardEvent } from "react";
import { cn } from "@/lib/utils";

export interface ValueField<T = string> {
  value: T;
  onChange: (value: T) => void;
}

export function fieldClasses(kind: "input" | "search" | "textarea", className?: string) {
  const multiline = kind === "textarea";
  return cn(
    "glass-control glass-field touch-text-input flex",
    multiline ? "min-h-[60px] w-full rounded-control border px-3 py-2 text-sm" : "h-10 w-full rounded-full border px-4 py-2 text-ui-body",
    "transition-[border-color,box-shadow,background-color] duration-150 motion-reduce:transition-none",
    !multiline && "file:border-0 file:bg-transparent file:text-control-label",
    "placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50",
    kind === "search" && "[&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none",
    className,
  );
}

export const formControlFocusClassName =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50";

// Text inputs keep their native caret keys. Only radios navigate on both axes.
export function moveOption(event: KeyboardEvent, index: number, count: number, mode: "combobox" | "tabs" | "radio") {
  if (!count) return;
  const { key } = event;
  const horizontal = mode !== "combobox";
  const vertical = mode !== "tabs";
  let next: number;
  if (horizontal && key === "Home") next = 0;
  else if (horizontal && key === "End") next = count - 1;
  else if ((horizontal && key === "ArrowRight") || (vertical && key === "ArrowDown")) next = (index + 1) % count;
  else if ((horizontal && key === "ArrowLeft") || (vertical && key === "ArrowUp")) next = index <= 0 ? count - 1 : index - 1;
  else return;
  event.preventDefault();
  return next;
}
