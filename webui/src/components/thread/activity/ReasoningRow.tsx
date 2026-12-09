import { useEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import { Check, CircleDashed } from "@/icons";
import { useTranslation } from "react-i18next";

import { MOTION_EASE } from "@/components/ui/motion-presets";
import { BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";

import { ActivityStep } from "./ActivityStep";
import { compactReasoningPreview } from "./reasoning-preview";

export function ReasoningRow({
  text,
  streaming,
  className,
}: {
  text: string;
  streaming: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const fallback = streaming
    ? t("message.reasoningStreaming", { defaultValue: "Thinking…" })
    : t("message.reasoning", { defaultValue: "Thinking" });
  const preview = compactReasoningPreview(text) || fallback;
  // CSS ellipsis still lays out the full string, including the animated copy.
  const truncated = preview.length > 512;
  const label = truncated
    ? preview.slice(0, 512).replace(/[\uD800-\uDBFF]$/, "") + "…"
    : preview;
  return (
    <ActivityStep
      marker={<ReasoningMarker streaming={streaming} />}
      active={streaming}
      animateLabel={!truncated}
      tone={streaming ? "active" : "success"}
      label={label}
      tooltipContent={preview}
      labelClassName="italic text-muted-foreground/78"
      contentClassName="overflow-hidden"
      className={className}
    />
  );
}

function ReasoningMarker({ streaming }: { streaming: boolean }) {
  const motionAllowed = useMotionAllowed();
  const wasStreamingRef = useRef(streaming);
  const [justCompleted, setJustCompleted] = useState(false);

  useEffect(() => {
    if (wasStreamingRef.current && !streaming) {
      setJustCompleted(true);
      const timeout = window.setTimeout(() => setJustCompleted(false), 320);
      wasStreamingRef.current = streaming;
      return () => window.clearTimeout(timeout);
    }
    wasStreamingRef.current = streaming;
    return undefined;
  }, [streaming]);

  return (
    <BlurMorph contentKey={streaming ? "streaming" : "done"} variant="icon">
      {streaming ? (
        <CircleDashed
          data-testid="activity-reasoning-marker"
          data-state="thinking"
          className="h-3.5 w-3.5 shrink-0 motion-safe:animate-spin text-muted-foreground/55"
          aria-hidden
        />
      ) : (
        <span
          data-testid="activity-reasoning-marker"
          data-state="done"
          className={cn(
            "grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border border-emerald-500/28 text-emerald-500/78",
            "bg-emerald-500/[0.035] transition-[border-color,background-color,box-shadow,transform] duration-300 ease-out",
            justCompleted
              && "animate-in fade-in-0 zoom-in-75 shadow-[0_0_0_3px_rgba(16,185,129,0.10)] motion-reduce:animate-none",
          )}
          aria-hidden
        >
          {justCompleted && motionAllowed ? (
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-2.5 w-2.5"
            >
              <motion.path
                d="M20 6 9 17l-5-5"
                initial={{ pathLength: 0 }}
                animate={{ pathLength: 1 }}
                transition={{ duration: 0.24, ease: MOTION_EASE }}
              />
            </svg>
          ) : (
            <Check
              className={cn(
                "h-2.5 w-2.5",
                justCompleted && "animate-in fade-in-0 zoom-in-50 duration-300 motion-reduce:animate-none",
              )}
            />
          )}
        </span>
      )}
    </BlurMorph>
  );
}
