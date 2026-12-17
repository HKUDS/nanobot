import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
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
import { useLiquidGlass } from "@/lib/liquid-glass";
import {
  MAX_READING_SIZE,
  MIN_READING_SIZE,
  type LocalPreferences,
  type ReadingTextSize,
  type StreamingTextMode,
} from "@/lib/local-preferences";
import type { UIMessage } from "@/lib/types";

const STREAM_HELP_KEYS: Record<StreamingTextMode, string> = {
  letter: "settings.appearance.streamLetterHelp",
  word: "settings.appearance.streamWordHelp",
  phrase: "settings.appearance.streamPhraseHelp",
};

const PREVIEW_CODE = 'const reply = formatStreamPreview({ greeting: "Hello, nanobot.", mode: "blur-in", paceCps: 110, wrapLongLines: true });';

/** Uneven burst schedule (fraction of text + delay ms) to mirror real LLM streaming. */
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
  stepIndex: number;
  text: string;
  status: "playing" | "paused";
  sourceText: string;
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
  const replayTimersRef = useRef<number[]>([]);
  useLiquidGlass(composerSurfaceRef, { rim: "along", refract: true });
  const custom = preferences.readingTextSize === "custom";
  const [draft, setDraft] = useState(String(preferences.customReadingTextSize));
  const [hintOpen, setHintOpen] = useState(false);
  const [showError, setShowError] = useState(false);
  const [errorCount, setErrorCount] = useState(0);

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
  const [replayState, setReplayState] = useState<PreviewReplayState | null>(null);
  const [lockedHeight, setLockedHeight] = useState<number | null>(null);

  const clearReplayTimers = useCallback(() => {
    for (const timer of replayTimersRef.current) {
      window.clearTimeout(timer);
    }
    replayTimersRef.current = [];
  }, []);

  useEffect(() => clearReplayTimers, [clearReplayTimers]);

  // If language changes mid-replay, settle cleanly to the new localized text.
  useEffect(() => {
    if (replayState && replayState.sourceText !== fullPreviewText) {
      clearReplayTimers();
      setReplayState(null);
      setLockedHeight(null);
    }
  }, [clearReplayTimers, fullPreviewText, replayState]);

  const scheduleFromStep = useCallback((runId: number, startStepIndex: number) => {
    const baseDelay = startStepIndex > 0
      ? PREVIEW_BURST_SCHEDULE[startStepIndex - 1].delayMs
      : 0;

    for (let idx = startStepIndex; idx < PREVIEW_BURST_SCHEDULE.length; idx += 1) {
      const step = PREVIEW_BURST_SCHEDULE[idx];
      const cut = Math.max(1, Math.round(fullPreviewText.length * step.fraction));
      const delay = Math.max(16, step.delayMs - baseDelay);
      replayTimersRef.current.push(window.setTimeout(() => {
        setReplayState((current) => (
          current && current.runId === runId && current.status === "playing"
            ? { ...current, stepIndex: idx + 1, text: fullPreviewText.slice(0, cut) }
            : current
        ));
      }, delay));
    }

    const lastDelay = PREVIEW_BURST_SCHEDULE[PREVIEW_BURST_SCHEDULE.length - 1].delayMs - baseDelay;
    const endDelay = Math.max(120, lastDelay + 120);
    replayTimersRef.current.push(window.setTimeout(() => {
      setReplayState((current) => (
        current && current.runId === runId && current.status === "playing"
          ? null
          : current
      ));
    }, endDelay));

    // Release height lock after pacing drain (~300ms) + Blur-in settle (400ms).
    replayTimersRef.current.push(window.setTimeout(() => {
      setLockedHeight(null);
    }, endDelay + 800));
  }, [fullPreviewText]);

  const startPreviewReplay = useCallback(() => {
    clearReplayTimers();
    const measured = previewBodyRef.current?.getBoundingClientRect().height ?? 0;
    if (measured > 0) {
      setLockedHeight(Math.ceil(measured));
    }
    const nextRunId = Date.now() + Math.random();
    setReplayState({
      runId: nextRunId,
      stepIndex: 0,
      text: "",
      status: "playing",
      sourceText: fullPreviewText,
    });
    scheduleFromStep(nextRunId, 0);
  }, [clearReplayTimers, fullPreviewText, scheduleFromStep]);

  const pausePreviewReplay = useCallback(() => {
    clearReplayTimers();
    setReplayState((current) => (
      current && current.status === "playing"
        ? { ...current, status: "paused" }
        : current
    ));
  }, [clearReplayTimers]);

  const togglePreviewPlayback = useCallback(() => {
    if (replayState?.status === "playing") {
      pausePreviewReplay();
      return;
    }
    if (replayState?.status === "paused" && replayState.stepIndex < PREVIEW_BURST_SCHEDULE.length) {
      clearReplayTimers();
      const { runId, stepIndex } = replayState;
      setReplayState((current) => (current ? { ...current, status: "playing" } : null));
      scheduleFromStep(runId, stepIndex);
      return;
    }
    startPreviewReplay();
  }, [clearReplayTimers, pausePreviewReplay, replayState, scheduleFromStep, startPreviewReplay]);

  const handleStreamingModeChange = useCallback((streamingTextMode: StreamingTextMode) => {
    onChange((previous) => ({ ...previous, streamingTextMode }));
    startPreviewReplay();
  }, [onChange, startPreviewReplay]);

  const hint = t(showError ? "settings.appearance.customInvalid" : "settings.appearance.customRange", {
    min: MIN_READING_SIZE, max: MAX_READING_SIZE, size: preferences.customReadingTextSize,
  });
  useEffect(() => {
    setDraft(String(preferences.customReadingTextSize));
    setShowError(false);
    // A preset selected in another tab ends an unfinished custom edit.
    if (!custom) {
      setHintOpen(false);
      if (document.activeElement === inputRef.current) inputRef.current?.blur();
    }
  }, [preferences.customReadingTextSize, custom]);

  const commitDraft = (keepHintOpen = true) => {
    if (!custom) return true;
    const value = draft.trim() ? Number(draft) : preferences.customReadingTextSize;
    // Native number inputs expose unfinished values such as "-" as an empty string.
    if (inputRef.current?.validity.badInput || !Number.isInteger(value) || value < MIN_READING_SIZE || value > MAX_READING_SIZE) {
      setShowError(true);
      setErrorCount((count) => count + 1);
      setHintOpen(keepHintOpen);
      return false;
    }
    setDraft(String(value));
    setShowError(false);
    setHintOpen(false);
    onChange((previous) => ({ ...previous, customReadingTextSize: value }));
    return true;
  };

  const errorId = `${id}-error`;
  const rangeId = `${id}-range`;
  const isPlaying = replayState?.status === "playing";
  const activePreviewText = replayState ? replayState.text : fullPreviewText;
  const activePreviewStreaming = isPlaying;
  const playbackLabel = t(isPlaying ? "settings.appearance.streamPause" : "settings.appearance.streamPlay");

  return <div className="appearance-reading-card" data-settings-target="appearance:reading-size">
    <div className="appearance-reading-controls space-y-4">
      <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-control-label" id={`${id}-label`}>
          <SettingsHint description={t("settings.appearance.readingHelp")}>{t("settings.rows.readingTextSize")}</SettingsHint>
        </span>
        <div className="appearance-size-options">
          <SegmentedControl<ReadingTextSize>
            mode="radio"
            value={preferences.readingTextSize}
            ariaLabel={t("settings.rows.readingTextSize")}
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
            onChange={(readingTextSize) => onChange((previous) => ({ ...previous, readingTextSize }))}
          />
          <ShakeBox trigger={showError ? errorCount : 0} className="inline-flex min-w-0">
            <TooltipProvider>
              <Tooltip open={hintOpen} onOpenChange={(open) => {
                if (open || document.activeElement !== inputRef.current) setHintOpen(open);
              }}>
                <TooltipTrigger asChild>
                  <label className="appearance-custom-option glass-control" htmlFor={`${id}-custom`} data-selected={custom} data-invalid={showError}>
                    <span className="appearance-custom-label">{t("settings.appearance.custom")}</span>
                    <span className="appearance-custom-value">
                      <input ref={inputRef} id={`${id}-custom`} type="number" inputMode="numeric" min={MIN_READING_SIZE} max={MAX_READING_SIZE} step={1}
                        className="appearance-size-input touch-text-input h-[calc(var(--appearance-preset-size)-16px)] w-[3ch] border-0 bg-transparent p-0 text-right text-ui-label tabular-nums focus-visible:outline-none"
                        aria-label={t("settings.appearance.customSize")}
                        aria-describedby={showError ? `${errorId} ${rangeId}` : rangeId}
                        aria-invalid={showError || undefined}
                        value={draft}
                        onFocus={(event) => {
                          event.currentTarget.select();
                          setHintOpen(true);
                          if (!custom) onChange((previous) => ({ ...previous, readingTextSize: "custom" }));
                        }}
                        onChange={(event) => {
                          const next = event.currentTarget.value;
                          setDraft(next);
                          setShowError(false);
                          const value = Number(next);
                          if (next.trim() && Number.isInteger(value) && value >= MIN_READING_SIZE && value <= MAX_READING_SIZE) {
                            onChange((previous) => ({ ...previous, readingTextSize: "custom", customReadingTextSize: value }));
                          }
                        }}
                        onBlur={() => {
                          commitDraft(false);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            // Keep an invalid edit focused so hover/blur dismissal cannot hide its feedback.
                            if (commitDraft()) event.currentTarget.blur();
                          }
                          if (event.key === "Escape") {
                            event.preventDefault();
                            event.stopPropagation();
                            setDraft(String(preferences.customReadingTextSize));
                            setShowError(false);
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
      </div>
      {showError ? (
        <p id={errorId} role="alert" className="whitespace-pre-line text-[12px] leading-5 text-destructive">
          {hint}
        </p>
      ) : null}
      </div>

      <div
        className="flex flex-wrap items-center justify-between gap-3 border-t border-border/55 pt-4"
        data-settings-target="appearance:streaming-text"
        data-settings-highlight-host=""
      >
        <span className="text-control-label">
          <SettingsHint description={t(STREAM_HELP_KEYS[preferences.streamingTextMode])}>
            {t("settings.rows.streamingText")}
          </SettingsHint>
        </span>
        <div className="settings-control flex items-center gap-2">
          <SegmentedControl<StreamingTextMode>
            value={preferences.streamingTextMode}
            ariaLabel={t("settings.rows.streamingText")}
            options={[
              { value: "letter", label: t("settings.values.streamLetter") },
              { value: "word", label: t("settings.values.streamWord") },
              { value: "phrase", label: t("settings.values.streamPhrase") },
            ]}
            onChange={handleStreamingModeChange}
          />
          <HoverHint content={playbackLabel} side="top">
            <button
              type="button"
              data-testid="streaming-preview-replay"
              aria-label={playbackLabel}
              aria-pressed={isPlaying}
              onClick={togglePreviewPlayback}
              className="glass-control inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border text-foreground/80 transition-[color,transform,background-color] duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-90"
            >
              <PlayPauseIcon playing={isPlaying} />
            </button>
          </HoverHint>
        </div>
      </div>

      <div
        className="flex flex-wrap items-center justify-between gap-3 border-t border-border/55 pt-4"
        data-settings-target="appearance:code-wrap"
        data-settings-highlight-host=""
      >
        <span className="text-control-label">
          <SettingsHint description={t("settings.help.codeWrap")}>
            {t("settings.rows.codeWrap")}
          </SettingsHint>
        </span>
        <div className="settings-control">
          <ToggleButton
            checked={preferences.codeWrap}
            onChange={(codeWrap) => onChange((previous) => ({ ...previous, codeWrap }))}
            ariaLabel={t("settings.rows.codeWrap")}
            label={t(preferences.codeWrap ? "settings.values.on" : "settings.values.off")}
          />
        </div>
      </div>

      <span className="sr-only" id={rangeId} aria-live="polite">{hint}</span>
    </div>

    <div className="reading-typography appearance-reading-preview"
      data-reading-text-size={preferences.readingTextSize}
      style={{ "--custom-reading-size": `${preferences.customReadingTextSize}px` } as CSSProperties}>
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
                  key={replayState?.runId ?? "settled"}
                  text={activePreviewText}
                  streaming={activePreviewStreaming}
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
            type="button"
            aria-label={playbackLabel}
            onClick={togglePreviewPlayback}
            className="composer-primary-action inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ComposerActionIcon state={isPlaying ? "stop" : "send"} />
          </button>
        </div>
      </div>
    </div>
  </div>;
}
