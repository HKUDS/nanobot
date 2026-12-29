import { ComposerSendIcon, ComposerStopIcon, ComposerVoiceIcon, ListOrdered, StopIcon } from "@/icons";
import { LoadingRing } from "@/components/ui/loading-ring";

export type ComposerActionState = "voice" | "recording" | "busy" | "stop" | "send" | "queue";

export function ComposerActionIcon({ state }: { state: ComposerActionState }) {
  return (
    <span className="composer-action-icons pointer-events-none relative block h-7 w-7 shrink-0" data-state={state} aria-hidden="true">
      <span className="composer-action-glyph" data-action-icon="voice" data-active={state === "voice" || undefined}>
        <ComposerVoiceIcon className="h-6 w-6" />
      </span>
      <span className="composer-action-glyph" data-action-icon="send" data-active={state === "send" || undefined}>
        <ComposerSendIcon className="h-6 w-6" />
      </span>
      <span className="composer-action-glyph" data-action-icon="queue" data-active={state === "queue" || undefined}>
        <ListOrdered className="h-4 w-4" />
      </span>
      <span className="composer-action-glyph" data-action-icon="stop" data-active={state === "stop" || undefined}>
        <LoadingRing track={false} strokeDasharray="12 50.8" className="absolute h-6 w-6 text-current opacity-50" strokeWidth="1.5" />
        <ComposerStopIcon className="h-6 w-6" />
      </span>
      <span className="composer-action-glyph" data-action-icon="recording" data-active={state === "recording" || undefined}>
        <StopIcon className="h-3.5 w-3.5" fill="currentColor" />
      </span>
      <span className="composer-action-glyph" data-action-icon="busy" data-active={state === "busy" || undefined}>
        <LoadingRing className="h-4 w-4" />
      </span>
    </span>
  );
}
