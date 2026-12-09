import type { ReactNode } from "react";

import { InlineTokenHighlight } from "@/components/InlineTokenHighlight";
import { sessionHandleColor } from "@/lib/session-handle";

export function SessionHandleLabel({
  id,
  children,
  className,
  muted = false,
}: {
  id: string;
  children: ReactNode;
  className?: string;
  muted?: boolean;
}) {
  const color = sessionHandleColor(id);
  return (
    <InlineTokenHighlight
      color={muted ? `oklch(from ${color} l calc(c / 2) h)` : color}
      className={className}
    >
      {children}
    </InlineTokenHighlight>
  );
}
