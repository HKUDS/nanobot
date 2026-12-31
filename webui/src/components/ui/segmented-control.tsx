import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { watchLayout } from "./dom-effects";
import { moveOption, type ValueField } from "./form-control";
import { HoverHint } from "./hover-hint";

interface SegmentedControlOption<T extends string> {
  value: T;
  label: ReactNode;
  ariaLabel?: string;
  tooltip?: string;
}

interface SegmentedControlProps<T extends string> extends ValueField<T> {
  options: Array<SegmentedControlOption<T>>;
  ariaLabel?: string;
  mode?: "buttons" | "tabs" | "radio";
  className?: string;
  itemClassName?: string;
  indicatorClassName?: string;
}

interface Indicator extends Pick<DOMRect, "left" | "top" | "width" | "height"> {
  baseWidth: number;
  animate: boolean;
}

export function SegmentedControl<T extends string>({
  value, options, onChange, ariaLabel, mode = "buttons", className, itemClassName, indicatorClassName,
}: SegmentedControlProps<T>) {
  const root = useRef<HTMLDivElement>(null);
  const items = useRef<Array<HTMLButtonElement | null>>([]);
  const previous = useRef(value);
  const [indicator, setIndicator] = useState<Indicator | null>(null);
  const selectedIndex = options.findIndex(option => option.value === value);
  const optionValuesKey = options.map(option => option.value).join("\u0000");

  useLayoutEffect(() => {
    const measure = (changed: boolean) => {
      const item = items.current[selectedIndex];
      if (!item) return setIndicator(null);
      const { offsetLeft: left, offsetTop: top, offsetWidth: width, offsetHeight: height } = item;
      setIndicator(last => {
        if (last && last.left === left && last.top === top && last.width === width && last.height === height) return last;
        // Preserve the base width through successive selections. Resize establishes a new base.
        const animate = changed && !!last?.width;
        const baseWidth = animate ? last.baseWidth : Math.max(width, 1);
        return { left, top, width, height, baseWidth, animate };
      });
    };
    measure(previous.current !== value);
    previous.current = value;
    return watchLayout(() => measure(false), [root.current, ...items.current]);
  }, [optionValuesKey, selectedIndex, value]);

  const tabs = mode === "tabs";
  const radio = mode === "radio";
  const roving = mode !== "buttons";
  return (
    <div ref={root} role={tabs ? "tablist" : radio ? "radiogroup" : ariaLabel ? "group" : undefined}
      aria-label={ariaLabel} className={cn(
        "segmented-control relative isolate inline-flex min-h-8 max-w-full flex-nowrap items-center gap-1 rounded-full p-1 text-ui-label text-muted-foreground",
        className,
      )}>
      {indicator && (
        <span aria-hidden data-segmented-control-indicator data-animate={indicator.animate ? "true" : "false"}
          className={cn("segmented-control-indicator pointer-events-none absolute left-0 z-0 rounded-full", indicatorClassName)}
          style={{
            top: indicator.top, width: indicator.baseWidth, height: indicator.height,
            transformOrigin: "left center",
            translate: `${indicator.left}px 0`,
            scale: `${indicator.width / indicator.baseWidth} 1`,
          }} />
      )}
      {options.map((option, index) => {
        const selected = value === option.value;
        const button = (
          <button key={option.value} ref={item => { items.current[index] = item; }} type="button"
            role={tabs ? "tab" : radio ? "radio" : undefined}
            aria-label={option.ariaLabel}
            aria-selected={tabs ? selected : undefined}
            aria-checked={radio ? selected : undefined}
            aria-pressed={roving ? undefined : selected}
            tabIndex={!roving ? undefined : selected || (selectedIndex < 0 && index === 0) ? 0 : -1}
            onClick={() => onChange(option.value)}
            onKeyDown={event => {
              if (!roving) return;
              const next = moveOption(event, index, options.length, mode);
              if (next === undefined || !options[next]) return;
              onChange(options[next].value);
              items.current[next]?.focus();
            }}
            className={cn(
              "segmented-control-option relative z-[1] inline-flex min-w-0 items-center justify-center whitespace-nowrap rounded-full px-3 py-1 text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected ? "text-foreground" : "glass-item hover:text-foreground",
              itemClassName,
            )}>
            <span className="block min-w-0 max-w-full overflow-x-clip text-ellipsis">{option.label}</span>
          </button>
        );
        return option.tooltip
          ? <HoverHint key={option.value} content={option.tooltip} sideOffset={12}>{button}</HoverHint>
          : button;
      })}
    </div>
  );
}
