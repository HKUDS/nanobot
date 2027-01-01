import * as React from "react";
import { cn } from "@/lib/utils";
import { floatingItemClassName, floatingItemFocusClassName } from "./floating-surface";
import { moveOption } from "./form-control";

interface ComboboxNavigationOptions {
  open: boolean;
  values: readonly string[];
  selectedValue?: string;
  onSelect: (value: string) => void;
  onClose: () => void;
}

interface ActiveOption {
  value: string | null;
  source: "initial" | "keyboard" | "pointer";
}

export function useComboboxNavigation({ open, values, selectedValue, onSelect, onClose }: ComboboxNavigationOptions) {
  const listboxId = React.useId();
  const optionId = (index: number) => `${listboxId}-option-${index}`;
  const [active, setActive] = React.useState<ActiveOption>({ value: null, source: "initial" });
  const expanded = open && values.length > 0;
  const initial = !open ? null : selectedValue && values.includes(selectedValue) ? selectedValue : values[0] ?? null;
  const valid = (value: string | null) => open && !!value && values.includes(value);
  const cleared = active.source === "pointer" && active.value === null;
  const usingActive = cleared || valid(active.value);
  const value = usingActive ? active.value : initial;
  const activeSource = usingActive ? active.source : "initial";
  const activeIndex = value ? values.indexOf(value) : -1;
  const activeOptionId = activeIndex < 0 ? undefined : optionId(activeIndex);

  React.useEffect(() => {
    setActive(current => valid(current.value) || (current.source === "initial" && current.value === initial)
      ? current : { value: initial, source: "initial" });
  }, [open, selectedValue, values]);

  React.useEffect(() => {
    if (activeOptionId && active.source === "keyboard") {
      document.getElementById(activeOptionId)?.scrollIntoView?.({ block: "nearest" });
    }
  }, [activeOptionId, active.source]);

  const inputProps = {
    role: "combobox" as const,
    "aria-autocomplete": "list" as const,
    "aria-controls": expanded ? listboxId : undefined,
    "aria-expanded": expanded,
    "aria-activedescendant": expanded ? activeOptionId : undefined,
    onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
      if (event.nativeEvent.isComposing) return;
      const next = moveOption(event, activeIndex, values.length, "combobox");
      if (next !== undefined) setActive({ value: values[next], source: "keyboard" });
      else if (event.key === "Enter" && value) {
        event.preventDefault();
        onSelect(value);
      } else if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    },
  };
  const listProps = { id: listboxId, role: "listbox" as const };
  const getOptionProps = (option: string) => ({
    id: optionId(values.indexOf(option)),
    role: "option" as const,
    "aria-selected": option === selectedValue,
    "data-highlighted": option === value && activeSource !== "pointer" ? "" : undefined,
    tabIndex: -1,
    onPointerMove(event: React.PointerEvent<HTMLButtonElement>) {
      if (event.pointerType !== "touch") setActive(current => current.value === option && current.source === "pointer"
        ? current : { value: option, source: "pointer" });
    },
    onPointerLeave() {
      setActive(current => current.source === "pointer" && current.value === option ? { value: null, source: "pointer" } : current);
    },
    onClick: () => onSelect(option),
  });
  return { inputProps, listProps, getOptionProps, activeIndex };
}

export const ComboboxOption = React.forwardRef<HTMLButtonElement, React.ButtonHTMLAttributes<HTMLButtonElement>>(
  ({ className, type = "button", onPointerDown, onMouseDown, ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      {...props}
      onPointerDown={(event) => {
        onPointerDown?.(event);
        if (!event.defaultPrevented) event.preventDefault();
      }}
      onMouseDown={(event) => {
        onMouseDown?.(event);
        if (!event.defaultPrevented) event.preventDefault();
      }}
      className={cn(
        floatingItemClassName, floatingItemFocusClassName,
        "w-full cursor-default text-start settings-hover data-[highlighted]:bg-[var(--control-hover-fill)] data-[highlighted]:text-foreground",
        className,
      )}
    />
  ),
);
ComboboxOption.displayName = "ComboboxOption";
