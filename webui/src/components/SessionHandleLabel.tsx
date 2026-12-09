import type { ReactNode } from "react";

import { InlineTokenHighlight } from "@/components/InlineTokenHighlight";
import { sessionHandleColor } from "@/lib/session-handle";

export function SessionHandleLabel({
  id,
  children,
  className,
}: {
  id: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <InlineTokenHighlight
      color={sessionHandleColor(id)}
      className={className}
    >
      {children}
    </InlineTokenHighlight>
  );
}
