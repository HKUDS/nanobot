import * as React from "react";

import { HoverHint } from "@/components/ui/hover-hint";
import { cn } from "@/lib/utils";

/** Anchor the hint to the focusable control, even when its labels truncate independently. */
export function TruncatedLabelsHint({ children }: { children: React.ReactElement }) {
  const ref = React.useRef<HTMLButtonElement>(null);
  const [content, setContent] = React.useState("");
  React.useLayoutEffect(() => {
    const trigger = ref.current;
    if (!trigger) return;
    const labels = trigger.matches(".truncate") ? [trigger] : Array.from(trigger.querySelectorAll<HTMLElement>(".truncate"));
    const measure = () => setContent(labels.filter(label => label.scrollWidth > label.clientWidth)
      .map(label => label.textContent).join("\n"));
    measure();
    const observer = new ResizeObserver(measure);
    labels.forEach(label => observer.observe(label));
    let mounted = true;
    void document.fonts.ready.then(() => { if (mounted) measure(); });
    return () => { mounted = false; observer.disconnect(); };
  }, [children]);

  return <HoverHint triggerRef={ref} content={content} enabled={Boolean(content)}>{children}</HoverHint>;
}

export function TruncatedTextTooltip({ text, className, ...props }: {
  text: string;
} & Omit<React.ComponentPropsWithoutRef<"span">, "children" | "title">) {
  return <TruncatedLabelsHint><span {...props} className={cn("min-w-0 truncate", className)}>{text}</span></TruncatedLabelsHint>;
}
