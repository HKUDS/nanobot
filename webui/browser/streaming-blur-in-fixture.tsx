import { useCallback, useEffect, useRef, useState } from "react";

import { MessageBubble } from "@/components/MessageBubble";
import { ThemeProvider, useTheme } from "@/hooks/useTheme";
import {
  DEFAULT_LOCAL_PREFS,
  writeLocalPreferences,
  type StreamingTextMode,
} from "@/lib/local-preferences";
import { cn } from "@/lib/utils";
import type { UIMessage } from "@/lib/types";

const SAMPLE_CHUNKS = [
  "Clear words, comfortable reading. ",
  "Streamed text should glide onto the page at a steady pace rather than jerking between network bursts and stalls.\n\n",
  "春风拂面，文字如水般自然展开。",
  "在阅读长段落时，**稳定的节奏**与柔和的 Blur-in 渐显能让视线自然跟随每一个新出现的词句，",
  "而不会在段落里生硬地一坨坨跳出来。\n\n",
  "- 英文按词柔化淡入，中文自动按字并附带闭合标点。\n",
  "- 动画在 400ms 内完成，前 60% 即清除模糊，随后完全还原为纯文本。\n",
  "- 即使网络分片时快时慢，缓冲层也会平滑消化积压。\n",
  "\n```ts\nconst pace = 110;\nconsole.log(pace);\n```\n\n",
  "| Metric | Default |\n| --- | --- |\n| Speed | 110 cps |\n| Duration | 400 ms |\n",
];

export function StreamingBlurInFixture({ parameters }: { parameters: URLSearchParams }) {
  const { theme, toggle: toggleTheme } = useTheme();
  const modeParam = parameters.get("mode") as StreamingTextMode | null;
  const initialMode: StreamingTextMode =
    modeParam === "word" || modeParam === "phrase"
      ? modeParam
      : "letter";

  const [mode, setMode] = useState<StreamingTextMode>(initialMode);
  const [content, setContent] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [messageId, setMessageId] = useState("stream-1");
  const timersRef = useRef<number[]>([]);

  const clearTimers = useCallback(() => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current = [];
  }, []);

  useEffect(() => {
    writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, streamingTextMode: mode });
  }, [mode]);

  useEffect(() => clearTimers, [clearTimers]);

  const startStream = useCallback((initialDelayMs: number) => {
    clearTimers();
    setMessageId((prev) => `stream-${Number(prev.split("-")[1] ?? 1) + 1}`);
    setContent("");
    setIsStreaming(true);

    // Uneven burst schedule to exercise backlog pacing + completion drain.
    const schedule = [
      { delay: initialDelayMs, text: SAMPLE_CHUNKS[0] },
      { delay: initialDelayMs + 90, text: SAMPLE_CHUNKS[1] },
      { delay: initialDelayMs + 280, text: SAMPLE_CHUNKS[2] },
      { delay: initialDelayMs + 430, text: SAMPLE_CHUNKS[3] },
      { delay: initialDelayMs + 680, text: SAMPLE_CHUNKS[4] },
      { delay: initialDelayMs + 820, text: SAMPLE_CHUNKS[5] },
      { delay: initialDelayMs + 920, text: SAMPLE_CHUNKS[6] },
      { delay: initialDelayMs + 1020, text: SAMPLE_CHUNKS[7] },
      { delay: initialDelayMs + 1250, text: SAMPLE_CHUNKS[8] },
      { delay: initialDelayMs + 1500, text: SAMPLE_CHUNKS[9] },
    ];
    let acc = "";
    for (const item of schedule) {
      timersRef.current.push(window.setTimeout(() => {
        acc += item.text;
        setContent(acc);
      }, item.delay));
    }
    timersRef.current.push(window.setTimeout(() => {
      setIsStreaming(false);
    }, initialDelayMs + 1650));
  }, [clearTimers]);

  const selectMode = useCallback((nextMode: StreamingTextMode) => {
    writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, streamingTextMode: nextMode });
    setMode(nextMode);
    if (content || isStreaming) {
      startStream(60);
    }
  }, [content, isStreaming, startStream]);

  const message: UIMessage = {
    id: messageId,
    role: "assistant",
    content,
    isStreaming,
    createdAt: 1_800_000_000_000,
  };

  return (
    <ThemeProvider theme={theme}>
      <div className="h-full overflow-y-auto bg-background text-foreground">
        <div className="mx-auto max-w-2xl space-y-4 p-6">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="start-fast-stream"
              className="cursor-pointer rounded-md border border-border bg-secondary px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent active:scale-95"
              onClick={() => startStream(60)}
            >
              Start / Replay
            </button>
            <button
              type="button"
              data-testid="start-slow-stream"
              className="cursor-pointer rounded-md border border-border bg-secondary px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent active:scale-95"
              onClick={() => startStream(420)}
            >
              Slow start (420ms)
            </button>
            <span className="mx-1 h-4 w-px bg-border" aria-hidden />
            {(["letter", "word", "phrase"] as const).map((option) => {
              const active = mode === option;
              return (
                <button
                  key={option}
                  type="button"
                  data-testid={`mode-${option}`}
                  aria-pressed={active}
                  className={cn(
                    "cursor-pointer rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors",
                    active
                      ? "border-foreground bg-foreground text-background"
                      : "border-border bg-background text-foreground/80 hover:bg-muted",
                  )}
                  onClick={() => selectMode(option)}
                >
                  {option}
                </button>
              );
            })}
            <button
              type="button"
              className="ml-auto cursor-pointer rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              onClick={toggleTheme}
            >
              {theme === "dark" ? "Light" : "Dark"}
            </button>
          </div>
          <div
            data-testid="stream-stage"
            className="min-h-[14rem] rounded-xl border border-border/60 bg-background p-5"
          >
            {content || isStreaming ? (
              <MessageBubble key={messageId} message={message} />
            ) : (
              <p className="text-xs text-muted-foreground">
                Click &ldquo;Start / Replay&rdquo; to preview uneven burst streaming ({mode}).
              </p>
            )}
          </div>
        </div>
      </div>
    </ThemeProvider>
  );
}
