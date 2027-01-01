import { ComposerSendIcon, ComposerStopIcon } from "@/icons";
import { LoadingRing } from "@/components/ui/loading-ring";

export type ComposerActionState = "busy" | "stop" | "queue" | "send";

export function ComposerActionIcon({ state }: { state: ComposerActionState }) {
  return (
    <span className="composer-action-icons pointer-events-none relative block h-7 w-7 shrink-0" data-state={state} aria-hidden="true">
      <span className="composer-action-glyph" data-action-icon="ring" data-active={state === "stop" || state === "queue" || undefined}>
        <LoadingRing track={false} strokeDasharray="12 50.8" className="absolute h-6 w-6 text-foreground/50" strokeWidth="1.5" />
      </span>
      <span className="composer-action-glyph" data-action-icon="send" data-active={state === "send" || state === "queue" || undefined}>
        <ComposerSendIcon className="h-6 w-6" />
      </span>
      <span className="composer-action-glyph" data-action-icon="stop" data-active={state === "stop" || undefined}>
        <ComposerStopIcon className="h-6 w-6" />
      </span>
      <span className="composer-action-glyph" data-action-icon="busy" data-active={state === "busy" || undefined}>
        <LoadingRing className="h-4 w-4" />
      </span>
    </span>
  );
}
