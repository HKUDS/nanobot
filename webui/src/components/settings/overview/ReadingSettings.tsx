import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { useTranslation } from "react-i18next";

import { CodeBlock } from "@/components/CodeBlock";
import { PlayPauseIcon } from "@/components/icons/PlayPauseIcon";
import { MessageBubble } from "@/components/MessageBubble";
import { StreamingPlainText } from "@/components/StreamingBlurText";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { ComposerActionIcon } from "@/components/thread/ComposerActionIcon";
import { ShakeBox } from "@/components/ui/motion-primitives";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ToggleButton } from "@/components/ui/toggle-button";
import { HoverHint, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { readingSizeToRem } from "@/hooks/useReadingTypography";
import { useLiquidGlass } from "@/lib/liquid-glass";
import {
  MAX_READING_SIZE,
  MIN_READING_SIZE,
  type LocalPreferences,
  type ReadingTextSize,
  type StreamingTextMode,
} from "@/lib/local-preferences";
import type { UIMessage } from "@/lib/types";

const STREAM_MODES: Record<StreamingTextMode, string> = {
  letter: "streamLetter",
  word: "streamWord",
  phrase: "streamPhrase",
};

const PREVIEW_CODE = 'const reply = formatStreamPreview({ greeting: "Hello, nanobot.", mode: "blur-in", paceCps: 110, wrapLongLines: true });';

const PREVIEW_BURST_SCHEDULE: ReadonlyArray<{ fraction: number; delayMs: number }> = [
  { fraction: 0.14, delayMs: 20 },
  { fraction: 0.28, delayMs: 180 },
  { fraction: 0.45, delayMs: 420 },
  { fraction: 0.62, delayMs: 600 },
  { fraction: 0.78, delayMs: 880 },
  { fraction: 0.91, delayMs: 1080 },
  { fraction: 1.0, delayMs: 1280 },
];

interface PreviewReplayState {
  runId: number;
  step: number;
  playing: boolean;
  sourceText: string;
}

function validSize(value: number) {
  return Number.isInteger(value) && value >= MIN_READING_SIZE && value <= MAX_READING_SIZE;
}

export function ReadingSettings({ preferences, onChange }: {
  preferences: LocalPreferences;
  onChange: Dispatch<SetStateAction<LocalPreferences>>;
}) {
  const { t } = useTranslation();
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const previewBodyRef = useRef<HTMLDivElement>(null);
  const composerSurfaceRef = useRef<HTMLDivElement>(null);
  const replayTimers = useRef<number[]>([]).current;
  useLiquidGlass(composerSurfaceRef, { rim: "along", refract: true });
  const custom = preferences.readingTextSize === "custom";
  const [draft, setDraft] = useState(String(preferences.customReadingTextSize));
  const [hintOpen, setHintOpen] = useState(false);
  const [errorCount, setErrorCount] = useState(0);
  const showError = errorCount > 0;

  const previewPrompt = t("settings.appearance.streamPreviewPrompt");
  const fullPreviewText = t("settings.appearance.previewText");
  const userPreviewMessage = useMemo<UIMessage>(
    () => ({
      id: "appearance-preview-user",
      role: "user",
      content: previewPrompt,
      createdAt: 0,
    }),
    [previewPrompt],
  );
  const [replay, setReplay] = useState<PreviewReplayState | null>(null);
  const [lockedHeight, setLockedHeight] = useState<number | null>(null);
  const clearReplayTimers = useCallback(() => {
    for (const timer of replayTimers) window.clearTimeout(timer);
    replayTimers.length = 0;
  }, [replayTimers]);

  useEffect(() => clearReplayTimers, [clearReplayTimers]);
  useEffect(() => {
    if (replay && replay.sourceText !== fullPreviewText) {
      clearReplayTimers();
      setReplay(null);
      setLockedHeight(null);
    }
  }, [clearReplayTimers, fullPreviewText, replay]);

  function play(previous?: PreviewReplayState | null) {
    clearReplayTimers();
    if (previous?.playing) {
      setReplay(current => current?.playing ? { ...current, playing: false } : current);
      return;
    }
    const resume = previous && previous.step < PREVIEW_BURST_SCHEDULE.length ? previous : null;
    if (!resume) {
      const height = previewBodyRef.current?.getBoundingClientRect().height ?? 0;
      if (height > 0) setLockedHeight(Math.ceil(height));
    }
    const runId = resume?.runId ?? Date.now() + Math.random();
    const start = resume?.step ?? 0;
    setReplay({ runId, step: start, sourceText: fullPreviewText, playing: true });

    // Schedule all bursts from the last completed step, not from the previous timer firing.
    const base = PREVIEW_BURST_SCHEDULE[start - 1]?.delayMs ?? 0;
    function schedule(delay: number, step: number | null) {
      replayTimers.push(window.setTimeout(() => {
        setReplay(current => {
          if (!current?.playing || current.runId !== runId) return current;
          return step === null ? null : { ...current, step };
        });
      }, delay));
    }
    for (let index = start; index < PREVIEW_BURST_SCHEDULE.length; index++) {
      schedule(Math.max(16, PREVIEW_BURST_SCHEDULE[index].delayMs - base), index + 1);
    }
    const end = PREVIEW_BURST_SCHEDULE[PREVIEW_BURST_SCHEDULE.length - 1].delayMs - base + 120;
    schedule(end, null);
    replayTimers.push(window.setTimeout(() => setLockedHeight(null), end + 800));
  }

  function update<K extends keyof LocalPreferences>(changes: Pick<LocalPreferences, K>) {
    onChange(previous => ({ ...previous, ...changes }));
  }

  const hint = t(showError ? "settings.appearance.customInvalid" : "settings.appearance.customRange", {
    min: MIN_READING_SIZE, max: MAX_READING_SIZE, size: preferences.customReadingTextSize,
  });
  function updateDraft(text: string) {
    setDraft(text);
    setErrorCount(0);
  }
  useEffect(() => {
    updateDraft(String(preferences.customReadingTextSize));
    if (!custom) {
      setHintOpen(false);
      if (document.activeElement === inputRef.current) inputRef.current?.blur();
    }
  }, [preferences.customReadingTextSize, custom]);

  const commitDraft = (keepHintOpen = true) => {
    if (!custom) return true;
    const value = draft.trim() ? Number(draft) : preferences.customReadingTextSize;
    // Native number inputs expose unfinished values such as "-" as an empty string.
    if (inputRef.current?.validity.badInput || !validSize(value)) {
      setErrorCount((count) => count + 1);
      setHintOpen(keepHintOpen);
      return false;
    }
    updateDraft(String(value));
    setHintOpen(false);
    update({ customReadingTextSize: value });
    return true;
  };

  const errorId = `${id}-error`;
  const rangeId = `${id}-range`;
  const isPlaying = replay?.playing ?? false;
  const previewText = replay?.sourceText ?? fullPreviewText;
  const burst = replay && PREVIEW_BURST_SCHEDULE[replay.step - 1];
  const cut = burst ? Math.max(1, Math.round(previewText.length * burst.fraction)) : 0;
  const playbackLabel = t(isPlaying ? "settings.appearance.streamPause" : "settings.appearance.streamPlay");
  const playback = { type: "button", "aria-label": playbackLabel, onClick: () => play(replay) } as const;
  const sizeLabel = t("settings.rows.readingTextSize");
  const streamLabel = t("settings.rows.streamingText");
  const wrapLabel = t("settings.rows.codeWrap");

  function control(target: string | undefined, label: string, help: string, children: ReactNode) {
    return (
      <div className={`flex flex-wrap items-center justify-between gap-3${target ? " -mx-2.5 -my-1.5 rounded-control px-2.5 py-1.5" : ""}`}
        data-settings-target={target} data-settings-highlight-host={target && ""}>
        <span className="text-control-label" id={target ? undefined : `${id}-label`}>
          <SettingsHint description={help}>{label}</SettingsHint>
        </span>
        {children}
      </div>
    );
  }

  return <div className="appearance-reading-card" data-settings-target="appearance:reading-size">
    <div className="appearance-reading-controls space-y-5">
      <div className="space-y-1.5">
      {control(undefined, sizeLabel, t("settings.appearance.readingHelp"),
        <div className="appearance-size-options">
          <SegmentedControl<ReadingTextSize>
            mode="radio"
            value={preferences.readingTextSize}
            ariaLabel={sizeLabel}
            className="appearance-size-presets gap-0 p-0.5"
            itemClassName="flex items-center justify-center p-0"
            options={([
              ["small", "text-[12px]"], ["standard", "text-[16px]"], ["large", "text-[20px]"],
            ] as const).map(([value, size]) => ({
              value,
              label: <span aria-hidden className={size}>A</span>,
              ariaLabel: t(`settings.readingTextSize.${value}`),
              tooltip: t(`settings.readingTextSize.${value}`),
            }))}
            onChange={readingTextSize => update({ readingTextSize })}
          />
          <ShakeBox trigger={errorCount} className="inline-flex min-w-0">
            <TooltipProvider>
              <Tooltip open={hintOpen} onOpenChange={(open) => {
                if (open || document.activeElement !== inputRef.current) setHintOpen(open);
              }}>
                <TooltipTrigger asChild>
                  <label className="appearance-custom-option glass-control" htmlFor={`${id}-custom`} data-selected={custom} data-invalid={showError}>
                    <span className="appearance-custom-label">{t("settings.appearance.custom")}</span>
                    <span className="appearance-custom-value">
                      <input ref={inputRef} id={`${id}-custom`} type="number" inputMode="numeric" min={MIN_READING_SIZE} max={MAX_READING_SIZE} step={1}
                        className="appearance-size-input touch-text-input h-[calc(var(--appearance-preset-size)-16px)] w-[3ch] border-0 bg-transparent p-0 text-right text-ui-label tabular-nums focus:outline-none"
                        aria-label={t("settings.appearance.customSize")}
                        aria-describedby={showError ? `${errorId} ${rangeId}` : rangeId}
                        aria-invalid={showError || undefined}
                        value={draft}
                        onFocus={(event) => {
                          event.currentTarget.select();
                          setHintOpen(true);
                          if (!custom) update({ readingTextSize: "custom" });
                        }}
                        onChange={(event) => {
                          const next = event.currentTarget.value;
                          updateDraft(next);
                          const value = Number(next);
                          if (next.trim() && validSize(value)) {
                            update({ readingTextSize: "custom", customReadingTextSize: value });
                          }
                        }}
                        onBlur={() => commitDraft(false)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            if (commitDraft()) event.currentTarget.blur();
                          }
                          if (event.key === "Escape") {
                            event.preventDefault();
                            event.stopPropagation();
                            updateDraft(String(preferences.customReadingTextSize));
                            setHintOpen(false);
                          }
                        }}
                      />
                      <span aria-hidden className="text-caption text-muted-foreground">px</span>
                    </span>
                  </label>
                </TooltipTrigger>
                <TooltipContent side="top" align="end" sideOffset={10}
                  className={`max-w-[min(20rem,calc(100vw-2rem))] whitespace-pre-line leading-relaxed ${showError ? "text-destructive" : ""}`}>
                  {hint}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </ShakeBox>
        </div>
      )}
      {showError ? (
        <p id={errorId} role="alert" className="whitespace-pre-line text-[12px] leading-5 text-destructive">
          {hint}
        </p>
      ) : null}
      </div>

      {control("appearance:streaming-text", streamLabel, t(`settings.appearance.${STREAM_MODES[preferences.streamingTextMode]}Help`),
        <div className="settings-control flex items-center gap-2">
          <SegmentedControl<StreamingTextMode>
            value={preferences.streamingTextMode}
            ariaLabel={streamLabel}
            options={(Object.keys(STREAM_MODES) as StreamingTextMode[]).map(value => ({
              value, label: t(`settings.values.${STREAM_MODES[value]}`),
            }))}
            onChange={streamingTextMode => {
              update({ streamingTextMode });
              play();
            }}
          />
          <HoverHint content={playbackLabel} side="top">
            <button
              {...playback}
              data-testid="streaming-preview-replay"
              aria-pressed={isPlaying}
              className="glass-control inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border text-foreground/80 transition-[color,transform,background-color] duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-90"
            >
              <PlayPauseIcon playing={isPlaying} />
            </button>
          </HoverHint>
        </div>
      )}

      {control("appearance:code-wrap", wrapLabel, t("settings.help.codeWrap"),
        <div className="settings-control">
          <ToggleButton
            checked={preferences.codeWrap}
            onChange={codeWrap => update({ codeWrap })}
            ariaLabel={wrapLabel}
            label={t(preferences.codeWrap ? "settings.values.on" : "settings.values.off")}
          />
        </div>
      )}

      <span className="sr-only" id={rangeId} aria-live="polite">{hint}</span>
    </div>

    <div className="reading-typography appearance-reading-preview"
      data-reading-text-size={preferences.readingTextSize}
      style={{ "--custom-reading-size": readingSizeToRem(preferences.customReadingTextSize) } as CSSProperties}>
      <div className="appearance-thread-canvas min-w-0 space-y-5 rounded-[calc(var(--radius-panel)-4px)] border border-border/60 bg-background p-5 dark:border-white/[0.08]">
        <MessageBubble message={userPreviewMessage} />
        <div data-reading-preview-content className="min-w-0 space-y-4">
          <div
            ref={previewBodyRef}
            style={lockedHeight ? { minHeight: `${lockedHeight}px` } : undefined}
          >
            <div className="markdown-content prose max-w-none dark:prose-invert">
              <p>
                <StreamingPlainText
                  key={replay?.runId ?? "settled"}
                  text={replay ? previewText.slice(0, cut) : previewText}
                  streaming={isPlaying}
                  paced
                  unit={preferences.streamingTextMode}
                />
              </p>
            </div>
          </div>
          <CodeBlock
            language="typescript"
            code={PREVIEW_CODE}
            highlight
            showCopyButton={false}
            wrapLongLines={preferences.codeWrap}
          />
        </div>
        <div
          ref={composerSurfaceRef}
          className="thread-composer-surface liquid-glass-surface flex items-center gap-3 rounded-panel py-2 pl-4 pr-2.5"
        >
          <span className="min-w-0 flex-1 text-composer text-muted-foreground/75" aria-hidden>
            {t("settings.appearance.previewPlaceholder")}
          </span>
          <button
            {...playback}
            className="composer-primary-action inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ComposerActionIcon state={isPlaying ? "stop" : "send"} />
          </button>
        </div>
      </div>
    </div>
  </div>;
}
