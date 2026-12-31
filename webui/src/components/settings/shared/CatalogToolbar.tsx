import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { m } from "motion/react";
import { watchLayout } from "@/components/ui/dom-effects";
import { IconSearchField } from "@/components/ui/search";
import { ToggleButton } from "@/components/ui/toggle-button";
import { BLUR_MORPH_TRANSITION, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { SETTINGS_SEARCH_INPUT_CLASS, type ValueField } from "./SettingsControls";
import { cn } from "@/lib/utils";

export const CatalogSectionTransitionContext = createContext(false);

export function CatalogAnimatedBody({ children, className }: { children: ReactNode; className?: string }) {
  const motionAllowed = useMotionAllowed();
  const animateEnter = useContext(CatalogSectionTransitionContext);
  const body = { className: cn("catalog-body min-w-0", className), children };
  if (!motionAllowed || !animateEnter) return <div {...body} />;
  return (
    <m.div {...body}
      initial={{ opacity: 0, scale: 0.985, filter: "blur(3px)" }}
      animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
      transition={BLUR_MORPH_TRANSITION}
    />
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

type Toggle = Pick<ComponentProps<typeof ToggleButton>, "label" | "checked" | "onChange">;

export function CatalogToggle(props: Toggle) {
  return (
    <label className="catalog-toggle cursor-pointer text-muted-foreground hover:text-foreground">
      <span>{props.label}</span>
      <ToggleButton {...props} />
    </label>
  );
}

const pillClass = "pointer-events-none absolute left-0 top-0 z-0 rounded-compact bg-muted";
type Pill = { x: number; y: number; width: number; height: number };

export function CatalogFilter<T extends string>({ label, value, options, onChange }: ValueField<T> & {
  label: string;
  options: ReadonlyArray<{ value: T; label: ReactNode; targetId?: string }>;
}) {
  const groupId = useId();
  const motionAllowed = useMotionAllowed();
  const root = useRef<HTMLDivElement>(null);
  const labels = useRef<Array<HTMLLabelElement | null>>([]);
  const [pill, setPill] = useState<Pill | null>(null);
  const selectedIndex = options.findIndex(option => option.value === value);
  const optionKeys = options.map(option => option.value).join("\u0000");

  useLayoutEffect(() => {
    const measure = () => {
      const node = labels.current[selectedIndex];
      if (!node || !node.offsetWidth || !node.offsetHeight) return setPill(null);
      const { offsetLeft: x, offsetTop: y, offsetWidth: width, offsetHeight: height } = node;
      setPill(last => last && last.x === x && last.y === y && last.width === width && last.height === height
        ? last : { x, y, width, height });
    };
    measure();
    return watchLayout(measure, [root.current, ...labels.current]);
  }, [optionKeys, selectedIndex, value]);

  return (
    <div ref={root} className="catalog-choices relative isolate" role="radiogroup" aria-label={label}>
      {pill && (motionAllowed ? (
        <m.span aria-hidden initial={false} animate={pill} transition={MOTION_SPRINGS.smooth} className={pillClass} />
      ) : (
        <span aria-hidden className={pillClass} style={{
          transform: `translate3d(${pill.x}px, ${pill.y}px, 0)`, width: pill.width, height: pill.height,
        }} />
      ))}
      {options.map((option, index) => {
        const active = value === option.value;
        return (
          <label
            key={option.value}
            ref={node => { labels.current[index] = node; }}
            data-settings-target={option.targetId}
            data-settings-highlight-host={option.targetId ? "" : undefined}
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
