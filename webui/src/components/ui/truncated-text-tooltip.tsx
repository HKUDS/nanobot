import * as React from "react";
import { onFontsReady } from "@/lib/fonts-ready";
import { HoverHint } from "./hover-hint";

function labels(trigger: HTMLElement | null) {
  if (!trigger) return [];
  return trigger.matches(".truncate") ? [trigger] : [...trigger.querySelectorAll<HTMLElement>(".truncate")];
}

function clippedText(trigger: HTMLElement | null) {
  return labels(trigger).filter(label => label.scrollWidth > label.clientWidth && label.textContent)
    .map(label => label.textContent).join("\n");
}

// Keep measurement subscriptions inside the open bubble, not on every idle row.
function TruncatedLabelsContent({ triggerRef, source, suppress }: {
  triggerRef: React.RefObject<HTMLElement>;
  source: React.ReactElement;
  suppress: (empty: boolean) => void;
}) {
  const [content, setContent] = React.useState(() => clippedText(triggerRef.current));
  React.useLayoutEffect(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const measure = () => {
      const next = clippedText(trigger);
      setContent(next);
      if (!next) suppress(true);
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const label of labels(trigger)) observer.observe(label);
    const stopFonts = onFontsReady(measure);
    return () => {
      stopFonts();
      observer.disconnect();
    };
  }, [triggerRef, source, suppress]);
  return <>{content}</>;
}

export function TruncatedLabelsHint({ children }: { children: React.ReactElement }) {
  const ref = React.useRef<HTMLButtonElement>(null);
  const [suppressed, setSuppressed] = React.useState(false);
  React.useEffect(() => {
    if (suppressed) setSuppressed(false);
  }, [suppressed]);
  const shouldOpen = React.useCallback(() => !!clippedText(ref.current), []);
  return (
    <HoverHint triggerRef={ref} enabled={!suppressed} shouldOpen={shouldOpen} showOnFocus
      content={<TruncatedLabelsContent triggerRef={ref} source={children} suppress={setSuppressed} />}>
      {children}
    </HoverHint>
  );
}
