import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

const VOICE_RECORDING_MAX_MS = 120_000;
const VOICE_RECORDING_MIN_MS = 650;
const VOICE_HOLD_START_MS = 140;
const VOICE_WAVEFORM_BAR_COUNT = 64;
const VOICE_WAVEFORM_SILENT_HEIGHT = 3;
const VOICE_WAVEFORM_MIN_HEIGHT = 7;
const VOICE_WAVEFORM_MAX_HEIGHT = 34;
const VOICE_MIN_LEVEL = 0.018;
const VOICE_WAVEFORM_IDLE_LEVELS = Array.from(
  { length: VOICE_WAVEFORM_BAR_COUNT },
  () => VOICE_WAVEFORM_SILENT_HEIGHT,
);
const VOICE_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
] as const;

export interface VoiceRecording {
  startedAt: number;
  audio: Pick<VoiceAudioState, "analyser" | "context"> | null;
}
export type VoiceRecorderErrorKey =
  | "failed"
  | "insecureContext"
  | "noDevice"
  | "notConfigured"
  | "permission"
  | "tooLong"
  | "tooShort"
  | "unsupported";

interface VoiceRecorderOptions {
  disabled?: boolean;
  onError: (key: VoiceRecorderErrorKey) => void;
  onTranscript: (text: string) => void;
  onTranscribeAudio?: (dataUrl: string, options?: { durationMs?: number }) => Promise<string>;
  /** When true, convert recorded audio to WAV before sending (needed for providers that don't support WebM). */
  wantsWav?: boolean;
}

export function useVoiceRecorder({
  disabled,
  onError,
  onTranscript,
  onTranscribeAudio,
  wantsWav = false,
}: VoiceRecorderOptions) {
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<VoiceAudioState | null>(null);
  const maxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdActiveRef = useRef(false);
  const startPendingRef = useRef(false);
  const stopAfterStartRef = useRef(false);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shortcutActiveRef = useRef(false);
  const mountedRef = useRef(true);
  const runIdRef = useRef(0);
  const disabledRef = useRef(Boolean(disabled));
  disabledRef.current = Boolean(disabled);
  const [session, setSession] = useState<"idle" | "transcribing" | VoiceRecording>("idle");
  const state = typeof session === "string" ? session : "recording" as const;

  const clearSuppressClickTimer = useCallback(() => clearTimer(suppressClickTimerRef), []);

  const suppressNextClick = useCallback(() => {
    clearSuppressClickTimer();
    suppressClickRef.current = true;
    suppressClickTimerRef.current = setTimeout(() => {
      suppressClickRef.current = false;
      suppressClickTimerRef.current = null;
    }, 500);
  }, [clearSuppressClickTimer]);

  const stopWaveform = useCallback(() => {
    const audio = audioRef.current;
    audioRef.current = null;
    if (!audio) return;
    audio.source.disconnect();
    audio.analyser.disconnect();
    void audio.context.close().catch(() => undefined);
  }, []);

  const startWaveform = useCallback((stream: MediaStream) => {
    const AudioContextCtor = audioContextConstructor();
    if (!AudioContextCtor) return null;
    stopWaveform();
    try {
      const context = new AudioContextCtor();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.68;
      source.connect(analyser);
      const audio = { analyser, context, source };
      audioRef.current = audio;
      void context.resume().catch(() => undefined);
      return audio;
    } catch {
      stopWaveform();
      return null;
    }
  }, [stopWaveform]);

  const cleanupRecording = useCallback(() => {
    clearTimer(holdTimerRef);
    clearTimer(maxTimerRef);
    stopWaveform();
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // Recorder may already have stopped.
        }
      }
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    chunksRef.current = [];
    startPendingRef.current = false;
    stopAfterStartRef.current = false;
    holdActiveRef.current = false;
    shortcutActiveRef.current = false;
  }, [stopWaveform]);

  const cancelPress = useCallback(() => {
    clearTimer(holdTimerRef);
    holdActiveRef.current = false;
  }, []);

  const cancelRecording = useCallback(() => {
    runIdRef.current += 1;
    cleanupRecording();
    if (mountedRef.current) setSession("idle");
  }, [cleanupRecording]);

  const stopRecording = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === "inactive") return;
    recorder.stop();
  }, []);

  const stopRecordingWhenReady = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      stopRecording();
    } else if (startPendingRef.current) {
      stopAfterStartRef.current = true;
    }
  }, [stopRecording]);

  const startRecording = useCallback(async () => {
    if (disabled || disabledRef.current || !onTranscribeAudio || state !== "idle" || startPendingRef.current) return;
    if (window.isSecureContext === false) {
      onError("insecureContext");
      return;
    }
    const mediaDevices = navigator.mediaDevices;
    const MediaRecorderCtor = mediaRecorderConstructor();
    if (!mediaDevices?.getUserMedia || !MediaRecorderCtor) {
      onError("unsupported");
      return;
    }
    const runId = ++runIdRef.current;
    startPendingRef.current = true;
    try {
      const stream = await mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current || runId !== runIdRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const recorder = new MediaRecorderCtor(stream, mediaRecorderOptions(MediaRecorderCtor));
      chunksRef.current = [];
      streamRef.current = stream;
      mediaRecorderRef.current = recorder;
      const startedAt = Date.now();
      const audio = startWaveform(stream);
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        if (!mountedRef.current || runId !== runIdRef.current) return;
        const chunks = chunksRef.current.splice(0);
        const durationMs = Math.max(0, Date.now() - startedAt);
        const mimeType = recorder.mimeType || "audio/webm";
        cleanupRecording();
        if (chunks.length === 0) {
          setSession("idle");
          return;
        }
        if (durationMs < VOICE_RECORDING_MIN_MS) {
          setSession("idle");
          onError("tooShort");
          return;
        }
        setSession("transcribing");
        const blob = new Blob(chunks, { type: mimeType });
        const audioPromise = wantsWav ? convertBlobToWav(blob) : blobToDataUrl(blob);
        void audioPromise
          .then((dataUrl) => {
            if (!mountedRef.current || runId !== runIdRef.current) return null;
            return onTranscribeAudio(dataUrl, { durationMs });
          })
          .then((transcript) => {
            if (transcript === null || !mountedRef.current || runId !== runIdRef.current) return;
            onTranscript(transcript);
          })
          .catch((error) => {
            if (!mountedRef.current || runId !== runIdRef.current) return;
            onError(transcriptionErrorKey(error));
          })
          .finally(() => {
            if (mountedRef.current && runId === runIdRef.current) setSession("idle");
          });
      };
      recorder.start();
      setSession({ startedAt, audio });
      maxTimerRef.current = setTimeout(stopRecording, VOICE_RECORDING_MAX_MS);
    } catch (error) {
      if (!mountedRef.current || runId !== runIdRef.current) return;
      cleanupRecording();
      setSession("idle");
      onError(recordingErrorKey(error));
    }
  }, [
    cleanupRecording,
    disabled,
    onError,
    onTranscribeAudio,
    onTranscript,
    startWaveform,
    state,
    stopRecording,
    wantsWav,
  ]);

  const startRecordingWithDeferredStop = useCallback(() => {
    stopAfterStartRef.current = false;
    void startRecording().then(() => {
      if (!stopAfterStartRef.current) return;
      stopAfterStartRef.current = false;
      stopRecording();
    });
  }, [startRecording, stopRecording]);

  const beginPress = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (!onTranscribeAudio || disabled || state !== "idle") return;
    clearTimer(holdTimerRef);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Some embedded runtimes do not expose pointer capture for toolbar buttons.
    }
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      if (disabledRef.current) return;
      holdActiveRef.current = true;
      suppressNextClick();
      startRecordingWithDeferredStop();
    }, VOICE_HOLD_START_MS);
  }, [disabled, onTranscribeAudio, startRecordingWithDeferredStop, state, suppressNextClick]);

  const endPress = useCallback(() => {
    const wasHoldRecording = holdActiveRef.current;
    clearTimer(holdTimerRef);
    if (!wasHoldRecording) return;
    holdActiveRef.current = false;
    suppressNextClick();
    stopRecordingWhenReady();
  }, [stopRecordingWhenReady, suppressNextClick]);

  const consumeSuppressedClick = useCallback(() => {
    if (!suppressClickRef.current) return false;
    clearSuppressClickTimer();
    suppressClickRef.current = false;
    return true;
  }, [clearSuppressClickTimer]);

  const handleClick = useCallback(() => {
    if (consumeSuppressedClick()) return;
    if (state === "recording") stopRecording();
    else if (!disabled && state === "idle") void startRecording();
  }, [consumeSuppressedClick, disabled, startRecording, state, stopRecording]);

  const beginShortcutHold = useCallback(() => {
    if (!onTranscribeAudio || disabled || state !== "idle" || shortcutActiveRef.current) return;
    shortcutActiveRef.current = true;
    startRecordingWithDeferredStop();
  }, [disabled, onTranscribeAudio, startRecordingWithDeferredStop, state]);

  const endShortcutHold = useCallback(() => {
    if (!shortcutActiveRef.current) return;
    shortcutActiveRef.current = false;
    stopRecordingWhenReady();
  }, [stopRecordingWhenReady]);

  useEffect(() => {
    if (disabled) cancelPress();
  }, [cancelPress, disabled]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runIdRef.current += 1;
      cleanupRecording();
    };
  }, [cleanupRecording]);
  useEffect(() => () => clearSuppressClickTimer(), [clearSuppressClickTimer]);

  return {
    beginShortcutHold,
    beginPress,
    buttonDisabled: (Boolean(disabled) && state === "idle") || state === "transcribing",
    cancelPress,
    cancelRecording,
    consumeSuppressedClick,
    endShortcutHold,
    endPress,
    handleClick,
    recording: typeof session === "string" ? null : session,
    state,
  };
}

interface VoiceAudioState {
  analyser: AnalyserNode;
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
}

/** The visual meter samples the active analyser; its frames do not update the composer. */
export function useVoiceRecordingMeter({ audio, startedAt }: VoiceRecording) {
  const [levels, setLevels] = useState(VOICE_WAVEFORM_IDLE_LEVELS);
  const [elapsedLabel, setElapsedLabel] = useState(() => formatVoiceElapsed(Date.now() - startedAt));
  useEffect(() => {
    const interval = window.setInterval(() => setElapsedLabel(formatVoiceElapsed(Date.now() - startedAt)), 250);
    return () => window.clearInterval(interval);
  }, [startedAt]);
  useEffect(() => {
    if (!audio) return;
    const data = new Uint8Array(audio.analyser.fftSize);
    let frame: number;
    const tick = () => {
      if (audio.context.state === "closed") return;
      if (audio.context.state === "running") {
        audio.analyser.getByteTimeDomainData(data);
        const height = waveformHeightFromLevel(voiceLevelFromSamples(data));
        setLevels(previous => [...previous.slice(1), height]);
      } else {
        void audio.context.resume().catch(() => undefined);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [audio]);
  return { levels, elapsedLabel };
}

function clearTimer(ref: { current: ReturnType<typeof setTimeout> | null }) {
  if (ref.current !== null) {
    clearTimeout(ref.current);
    ref.current = null;
  }
}

function mediaRecorderOptions(MediaRecorderCtor: MediaRecorderConstructor): MediaRecorderOptions | undefined {
  const mimeType = VOICE_MIME_CANDIDATES.find((type) => MediaRecorderCtor.isTypeSupported?.(type));
  return mimeType ? { mimeType } : undefined;
}

type MediaRecorderConstructor = typeof MediaRecorder;

function mediaRecorderConstructor(): MediaRecorderConstructor | undefined {
  if (typeof window === "undefined") return undefined;
  const browserWindow = window as Window & {
    MediaRecorder?: MediaRecorderConstructor;
  };
  return browserWindow.MediaRecorder;
}

function formatVoiceElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

function audioContextConstructor(): typeof AudioContext | undefined {
  if (typeof window === "undefined") return undefined;
  return window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}

function voiceLevelFromSamples(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const centered = (samples[index] - 128) / 128;
    sum += centered * centered;
  }
  const rms = Math.sqrt(sum / samples.length);
  return Math.min(1, Math.pow(rms * 4.2, 0.72));
}

function waveformHeightFromLevel(level: number): number {
  if (level < VOICE_MIN_LEVEL) return VOICE_WAVEFORM_SILENT_HEIGHT;
  const activeLevel = Math.min(1, (level - VOICE_MIN_LEVEL) / (1 - VOICE_MIN_LEVEL));
  return Math.round(
    VOICE_WAVEFORM_MIN_HEIGHT
      + activeLevel * (VOICE_WAVEFORM_MAX_HEIGHT - VOICE_WAVEFORM_MIN_HEIGHT),
  );
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("invalid_data_url"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("read_failed"));
    reader.readAsDataURL(blob);
  });
}

/**
 * Convert any browser-recorded audio blob (typically webm/opus) to WAV
 * using the Web Audio API. This avoids sending unsupported formats
 * (e.g. webm) to ASR providers that only accept wav/mp3/mpeg.
 */
async function convertBlobToWav(blob: Blob): Promise<string> {
  const AudioCtx = audioContextConstructor();
  if (!AudioCtx) return blobToDataUrl(blob);

  const arrayBuffer = await blob.arrayBuffer();
  const ctx = new AudioCtx();
  try {
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    const wavBlob = audioBufferToWav(audioBuffer);
    return blobToDataUrl(wavBlob);
  } finally {
    void ctx.close();
  }
}

function audioBufferToWav(buffer: AudioBuffer): Blob {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const format = 1; // PCM
  const bitsPerSample = 16;

  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(buffer.getChannelData(ch));
  }
  const length = channels[0].length;
  const interleaved = new Int16Array(length * numChannels);
  for (let i = 0; i < length; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = Math.max(-1, Math.min(1, channels[ch][i]));
      interleaved[i * numChannels + ch] = sample < 0
        ? sample * 0x8000
        : sample * 0x7FFF;
    }
  }

  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = interleaved.byteLength;
  const headerSize = 44;
  const totalSize = headerSize + dataSize;

  const buffer2 = new ArrayBuffer(totalSize);
  const view = new DataView(buffer2);

  writeString(view, 0, "RIFF");
  view.setUint32(4, totalSize - 8, true);
  writeString(view, 8, "WAVE");

  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true); // sub-chunk size
  view.setUint16(20, format, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  writeString(view, 36, "data");
  view.setUint32(40, dataSize, true);

  new Int16Array(buffer2, headerSize).set(interleaved);

  return new Blob([buffer2], { type: "audio/wav" });
}

function writeString(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

function transcriptionErrorKey(error: unknown): VoiceRecorderErrorKey {
  const detail = error instanceof Error ? error.message : "";
  if (detail === "not_configured") return "notConfigured";
  if (detail === "duration") return "tooLong";
  return "failed";
}

function recordingErrorKey(error: unknown): VoiceRecorderErrorKey {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotFoundError") return "noDevice";
  return "permission";
}
