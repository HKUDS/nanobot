import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { m } from "motion/react";
import { IconSearchField } from "@/components/ui/search";
import { ToggleButton } from "@/components/ui/toggle-button";
import { MOTION_EASE, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { SETTINGS_SEARCH_INPUT_CLASS } from "@/components/settings/shared/SettingsControls";
import { cn } from "@/lib/utils";

export interface CatalogSectionTransitionState {
  readonly animate: boolean;
  readonly direction: 1 | -1;
}

export const CatalogSectionTransitionContext = createContext<CatalogSectionTransitionState>({
  animate: false,
  direction: 1,
});

export function CatalogAnimatedBody({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const motionAllowed = useMotionAllowed();
  const { animate, direction } = useContext(CatalogSectionTransitionContext);
  if (!motionAllowed || !animate) {
    return <div className={cn("catalog-body min-w-0", className)}>{children}</div>;
  }
  const shift = direction >= 0 ? 14 : -14;
  return (
    <m.div
      initial={{ opacity: 0, x: shift }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.16, ease: MOTION_EASE }}
      className={cn("catalog-body min-w-0", className)}
    >
      {children}
    </m.div>
  );
}

type CatalogSearchProps = Omit<ComponentProps<typeof IconSearchField>, "className" | "containerClassName">;

export function CatalogSearch(props: CatalogSearchProps) {
  return <IconSearchField {...props} containerClassName="catalog-search"
    className={cn("h-9 rounded-control text-ui-label", SETTINGS_SEARCH_INPUT_CLASS)} />;
}

export function CatalogToolbar({ search, children }: { search?: CatalogSearchProps; children: ReactNode }) {
  return (
    <div className="catalog-toolbar">
      {children}
      {search && <CatalogSearch {...search} />}
    </div>
  );
}

export function CatalogControls({ children }: { children: ReactNode }) {
  return <div className="catalog-controls text-ui-label">{children}</div>;
}

export function CatalogToggle({ label, checked, onChange }: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="catalog-toggle cursor-pointer text-muted-foreground hover:text-foreground">
      <span>{label}</span>
      <ToggleButton label={label} checked={checked} onChange={onChange} />
    </label>
  );
}

export function CatalogFilter<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: ReactNode }>;
  onChange: (value: T) => void;
}) {
  const groupId = useId();
  const motionAllowed = useMotionAllowed();
  const rootRef = useRef<HTMLDivElement>(null);
  const labelRefs = useRef<Array<HTMLLabelElement | null>>([]);
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const optionKeys = options.map((option) => option.value).join("\u0000");

  useLayoutEffect(() => {
    const measure = () => {
      const node = labelRefs.current[selectedIndex];
      if (!node || !node.offsetWidth || !node.offsetHeight) {
        setPill(null);
        return;
      }
      const next = {
        left: node.offsetLeft,
        top: node.offsetTop,
        width: node.offsetWidth,
        height: node.offsetHeight,
      };
      setPill((prev) => (
        prev
        && prev.left === next.left
        && prev.top === next.top
        && prev.width === next.width
        && prev.height === next.height
          ? prev
          : next
      ));
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (observer) {
      if (rootRef.current) observer.observe(rootRef.current);
      labelRefs.current.forEach((node) => { if (node) observer.observe(node); });
    }
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [optionKeys, selectedIndex, value]);

  return (
    <div ref={rootRef} className="catalog-choices relative isolate" role="radiogroup" aria-label={label}>
      {pill ? (
        motionAllowed ? (
          <m.span
            aria-hidden
            initial={false}
            animate={{ x: pill.left, y: pill.top, width: pill.width, height: pill.height }}
            transition={MOTION_SPRINGS.smooth}
            className="pointer-events-none absolute left-0 top-0 z-0 rounded-compact bg-muted"
          />
        ) : (
          <span
            aria-hidden
            className="pointer-events-none absolute left-0 top-0 z-0 rounded-compact bg-muted"
            style={{ transform: `translate3d(${pill.left}px, ${pill.top}px, 0)`, width: pill.width, height: pill.height }}
          />
        )
      ) : null}
      {options.map((option, index) => {
        const active = value === option.value;
        return (
          <label
            key={option.value}
            ref={(node) => { labelRefs.current[index] = node; }}
            className="relative z-10 cursor-pointer"
          >
            <input className="peer sr-only" type="radio" name={groupId} value={option.value}
              checked={active} onChange={() => onChange(option.value)} />
            <span className={cn(
              "flex min-h-8 items-center gap-1 rounded-compact px-2 text-muted-foreground transition-colors hover:text-foreground peer-checked:text-foreground peer-focus-visible:ring-2 peer-focus-visible:ring-inset peer-focus-visible:ring-ring",
              !pill && "peer-checked:bg-muted",
              !active && "hover:bg-muted/60",
            )}>
              {option.label}
            </span>
          </label>
        );
      })}
    </div>
  );
}
