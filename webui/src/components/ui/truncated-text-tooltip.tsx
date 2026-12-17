import * as React from "react";

import { HoverHint } from "@/components/ui/hover-hint";
import { cn } from "@/lib/utils";

function getTruncatableLabels(trigger: HTMLElement | null): HTMLElement[] {
  if (!trigger) return [];
  return trigger.matches(".truncate")
    ? [trigger]
    : Array.from(trigger.querySelectorAll<HTMLElement>(".truncate"));
}

function measureTruncatedLabels(trigger: HTMLElement | null): string {
  return getTruncatableLabels(trigger)
    .filter((label) => label.scrollWidth > label.clientWidth)
    .map((label) => label.textContent)
    .filter(Boolean)
    .join("\n");
}

function TruncatedLabelsContent({
  triggerRef,
  source,
  onEmpty,
}: {
  triggerRef: React.RefObject<HTMLElement>;
  source: React.ReactElement;
  onEmpty: () => void;
}) {
  const [content, setContent] = React.useState(() => measureTruncatedLabels(triggerRef.current));

  React.useLayoutEffect(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const measure = () => {
      const next = measureTruncatedLabels(trigger);
      setContent(next);
      if (!next) onEmpty();
    };
    measure();
    const labels = getTruncatableLabels(trigger);
    const observer = new ResizeObserver(measure);
    labels.forEach((label) => observer.observe(label));
    let mounted = true;
    void document.fonts?.ready?.then(() => {
      if (mounted) measure();
    });
    return () => {
      mounted = false;
      observer.disconnect();
    };
  }, [triggerRef, source, onEmpty]);

  return <>{content}</>;
}

/** Anchor the hint to the focusable control, even when its labels truncate independently. */
export function TruncatedLabelsHint({ children, touchToggle = false }: { children: React.ReactElement; touchToggle?: boolean }) {
  const ref = React.useRef<HTMLButtonElement>(null);
  const [suppressed, setSuppressed] = React.useState(false);

  React.useEffect(() => {
    if (suppressed) setSuppressed(false);
  }, [suppressed]);

  const shouldOpen = React.useCallback(() => measureTruncatedLabels(ref.current).length > 0, []);
  const handleEmpty = React.useCallback(() => setSuppressed(true), []);

  return (
    <HoverHint
      triggerRef={ref}
      enabled={!suppressed}
      shouldOpen={shouldOpen}
      touchToggle={touchToggle}
      content={<TruncatedLabelsContent triggerRef={ref} source={children} onEmpty={handleEmpty} />}
    >
      {children}
    </HoverHint>
  );
}

export function TruncatedTextTooltip({ text, className, tabIndex = 0, ...props }: {
  text: string;
} & Omit<React.ComponentPropsWithoutRef<"span">, "children" | "title">) {
  return (
    <TruncatedLabelsHint touchToggle>
      <span
        tabIndex={tabIndex}
        {...props}
        className={cn("min-w-0 truncate rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", className)}
      >
        {text}
      </span>
    </TruncatedLabelsHint>
  );
}
