import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type messages from "@/i18n/locales/en/common.json";
const VOICE_RECORDING_MAX_MS = 120_000, VOICE_RECORDING_MIN_MS = 650, VOICE_HOLD_START_MS = 140;
const VOICE_WAVEFORM_SILENT_HEIGHT = 3, VOICE_WAVEFORM_MIN_HEIGHT = 7, VOICE_WAVEFORM_MAX_HEIGHT = 34;
const VOICE_MIN_LEVEL = 0.018;
const VOICE_WAVEFORM_IDLE_LEVELS = Array<number>(64).fill(VOICE_WAVEFORM_SILENT_HEIGHT);
const VOICE_MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"] as const;
export interface VoiceRecording { startedAt: number; audio: { analyser: AnalyserNode; context: AudioContext } | null; }
export type VoiceRecorderErrorKey = keyof typeof messages.thread.composer.voiceErrors;
interface VoiceRecorderOptions {
  disabled?: boolean; onError: (key: VoiceRecorderErrorKey) => void; onTranscript: (text: string) => void;
  onTranscribeAudio?: (dataUrl: string, options?: { durationMs?: number }) => Promise<string>; wantsWav?: boolean;
}
type Timer = ReturnType<typeof setTimeout>;
interface Capture {
  stream?: MediaStream; recorder?: MediaRecorder; audio?: ReturnType<typeof startWaveform>;
  maxTimer?: Timer; stopAfterStart?: boolean;
}
type RecordingRun = { capture?: Capture };
export function useVoiceRecorder({ disabled, onError, onTranscript, onTranscribeAudio, wantsWav = false }: VoiceRecorderOptions) {
  const [session, setSession] = useState<"idle" | "transcribing" | VoiceRecording>("idle");
  const state = typeof session === "string" ? session : "recording" as const;
  const canStart = !disabled && !!onTranscribeAudio && state === "idle";
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const active = useRef<RecordingRun | null>(null);
  const hold = useRef({ pointer: false, shortcut: false }).current;
  const holdTimer = useRef<Timer>();
  const suppressed = useRef<Timer>();
  const consumeSuppressedClick = useCallback(() => {
    if (suppressed.current === undefined) return false;
    clearTimeout(suppressed.current);
    suppressed.current = undefined;
    return true;
  }, []);
  const suppressNextClick = useCallback(() => {
    clearTimeout(suppressed.current);
    suppressed.current = setTimeout(consumeSuppressedClick, 500);
  }, [consumeSuppressedClick]);
  const cancelPress = useCallback(() => { clearTimeout(holdTimer.current); hold.pointer = false; }, [hold]);
  const releaseCapture = useCallback(() => {
    cancelPress();
    hold.shortcut = false;
    const capture = active.current?.capture;
    if (!capture) return;
    delete active.current!.capture;
    clearTimeout(capture.maxTimer);
    if (capture.audio) {
      capture.audio.source.disconnect();
      capture.audio.analyser.disconnect();
      void capture.audio.context.close().catch(() => undefined);
    }
    if (capture.recorder) {
      capture.recorder.ondataavailable = capture.recorder.onstop = null;
      try { if (capture.recorder.state !== "inactive") capture.recorder.stop(); } catch { /* already stopped */ }
    }
    stopTracks(capture.stream);
  }, [cancelPress, hold]);
  const finish = useCallback(() => { active.current = null; setSession("idle"); }, []);
  const cancelRecording = useCallback(() => { releaseCapture(); finish(); }, [finish, releaseCapture]);
  const stopRecording = useCallback(() => {
    const capture = active.current?.capture;
    if (!capture) return;
    if (!capture.recorder) capture.stopAfterStart = true;
    else if (capture.recorder.state !== "inactive") capture.recorder.stop();
  }, []);
  const startRecording = useCallback(async () => {
    if (!canStart || disabledRef.current || !onTranscribeAudio || active.current) return;
    if (window.isSecureContext === false) return onError("insecureContext");
    const { mediaDevices } = navigator, { MediaRecorder } = window;
    if (!mediaDevices?.getUserMedia || !MediaRecorder) return onError("unsupported");
    // Identity guards both the permission prompt and the asynchronous transcription.
    const capture: Capture = {}, run: RecordingRun = { capture };
    active.current = run;
    const current = () => active.current === run;
    try {
      const stream = await mediaDevices.getUserMedia({ audio: true });
      if (!current()) return stopTracks(stream);
      capture.stream = stream;
      const mimeType = VOICE_MIME_CANDIDATES.find(type => MediaRecorder.isTypeSupported?.(type));
      const recorder = capture.recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const chunks: Blob[] = [], startedAt = Date.now();
      capture.audio = startWaveform(stream);
      recorder.ondataavailable = e => { if (e.data.size > 0) chunks.push(e.data); };
      recorder.onstop = async () => {
        if (!current()) return;
        const durationMs = Math.max(0, Date.now() - startedAt);
        if (!chunks.length || durationMs < VOICE_RECORDING_MIN_MS) {
          cancelRecording();
          if (chunks.length) onError("tooShort");
          return;
        }
        releaseCapture();
        setSession("transcribing");
        try {
          const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
          const dataUrl = await (wantsWav ? convertBlobToWav(blob) : blobToDataUrl(blob));
          if (!current()) return;
          const transcript = await onTranscribeAudio(dataUrl, { durationMs });
          if (current() && transcript !== null) onTranscript(transcript);
        } catch (error) {
          if (current()) onError(transcriptionErrorKey(error));
        } finally {
          if (current()) finish();
        }
      };
      recorder.start();
      setSession({ startedAt, audio: capture.audio });
      capture.maxTimer = setTimeout(stopRecording, VOICE_RECORDING_MAX_MS);
      if (capture.stopAfterStart) queueMicrotask(() => { if (current()) stopRecording(); });
    } catch (error) {
      if (!current()) return;
      cancelRecording();
      onError(error instanceof Error && error.name === "NotFoundError" ? "noDevice" : "permission");
    }
  }, [canStart, cancelRecording, finish, onError, onTranscribeAudio, onTranscript, releaseCapture, stopRecording, wantsWav]);
  const beginPress = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!canStart || (event.pointerType === "mouse" && event.button !== 0)) return;
    clearTimeout(holdTimer.current);
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* optional */ }
    holdTimer.current = setTimeout(() => {
      if (disabledRef.current) return;
      hold.pointer = true;
      suppressNextClick();
      void startRecording();
    }, VOICE_HOLD_START_MS);
  }, [canStart, hold, startRecording, suppressNextClick]);
  const endHold = useCallback((source: keyof typeof hold) => {
    if (source === "pointer") clearTimeout(holdTimer.current);
    if (!hold[source]) return;
    hold[source] = false;
    if (source === "pointer") suppressNextClick();
    stopRecording();
  }, [hold, stopRecording, suppressNextClick]);
  const handleClick = useCallback(() => {
    if (consumeSuppressedClick()) return;
    if (state === "recording") stopRecording();
    else void startRecording();
  }, [consumeSuppressedClick, startRecording, state, stopRecording]);
  const beginShortcutHold = useCallback(() => {
    if (!canStart || hold.shortcut) return;
    hold.shortcut = true;
    void startRecording();
  }, [canStart, hold, startRecording]);
  const endPress = useCallback(() => endHold("pointer"), [endHold]);
  const endShortcutHold = useCallback(() => endHold("shortcut"), [endHold]);
  // An active hold still needs endPress to stop the recording.
  useEffect(() => { if (disabled) clearTimeout(holdTimer.current); }, [disabled]);
  useEffect(() => () => { releaseCapture(); active.current = null; clearTimeout(suppressed.current); }, [releaseCapture]);
  return {
    beginShortcutHold, beginPress,
    buttonDisabled: (Boolean(disabled) && state === "idle") || state === "transcribing", cancelPress,
    cancelRecording, consumeSuppressedClick, endShortcutHold, endPress, handleClick,
    recording: typeof session === "string" ? null : session, state,
  };
}
const stopTracks = (stream?: MediaStream) => stream?.getTracks().forEach(track => track.stop());
const audioContextConstructor = (): typeof AudioContext | undefined =>
  typeof window === "undefined" ? undefined
    : window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
function startWaveform(stream: MediaStream) {
  const AudioCtx = audioContextConstructor();
  if (!AudioCtx) return null;
  let context: AudioContext | undefined;
  try {
    context = new AudioCtx();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.68;
    source.connect(analyser);
    void context.resume().catch(() => undefined);
    return { analyser, context, source };
  } catch {
    void context?.close().catch(() => undefined);
    return null;
  }
}
export function useVoiceRecordingMeter({ audio, startedAt }: VoiceRecording) {
  const [levels, setLevels] = useState(VOICE_WAVEFORM_IDLE_LEVELS);
  const [elapsedLabel, setElapsedLabel] = useState(() => formatVoiceElapsed(startedAt));
  useEffect(() => {
    const interval = window.setInterval(() => setElapsedLabel(formatVoiceElapsed(startedAt)), 250);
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
        const height = waveformHeight(data);
        setLevels(previous => [...previous.slice(1), height]);
      } else void audio.context.resume().catch(() => undefined);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [audio]);
  return { levels, elapsedLabel };
}
function formatVoiceElapsed(startedAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
function waveformHeight(samples: Uint8Array): number {
  let sum = 0;
  for (const sample of samples) { const c = (sample - 128) / 128; sum += c * c; }
  const level = Math.min(1, Math.pow((samples.length ? Math.sqrt(sum / samples.length) : 0) * 4.2, 0.72));
  if (level < VOICE_MIN_LEVEL) return VOICE_WAVEFORM_SILENT_HEIGHT;
  return Math.round(VOICE_WAVEFORM_MIN_HEIGHT
    + ((level - VOICE_MIN_LEVEL) / (1 - VOICE_MIN_LEVEL)) * (VOICE_WAVEFORM_MAX_HEIGHT - VOICE_WAVEFORM_MIN_HEIGHT));
}
const blobToDataUrl = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("invalid_data_url"));
  reader.onerror = () => reject(reader.error ?? new Error("read_failed"));
  reader.readAsDataURL(blob);
});
async function convertBlobToWav(blob: Blob): Promise<string> {
  const AudioCtx = audioContextConstructor();
  if (!AudioCtx) return blobToDataUrl(blob);
  const ctx = new AudioCtx();
  try {
    return blobToDataUrl(audioBufferToWav(await ctx.decodeAudioData(await blob.arrayBuffer())));
  } finally { void ctx.close(); }
}
function audioBufferToWav(buffer: AudioBuffer): Blob {
  const { numberOfChannels, sampleRate } = buffer;
  const channels = Array.from({ length: numberOfChannels }, (_, i) => buffer.getChannelData(i));
  const blockAlign = numberOfChannels * Int16Array.BYTES_PER_ELEMENT;
  const dataSize = channels[0].length * blockAlign;
  const wav = new ArrayBuffer(44 + dataSize), view = new DataView(wav);
  const writeStr = (off: number, str: string) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); };
  writeStr(0, "RIFF"); writeStr(8, "WAVEfmt "); writeStr(36, "data");
  for (const [off, val] of [[4, wav.byteLength - 8], [16, 16], [24, sampleRate], [28, sampleRate * blockAlign], [40, dataSize]]) {
    view.setUint32(off, val, true);
  }
  for (const [off, val] of [[20, 1], [22, numberOfChannels], [32, blockAlign], [34, 16]]) view.setUint16(off, val, true);
  const interleaved = new Int16Array(wav, 44);
  for (let i = 0, offset = 0; i < channels[0].length; i++) {
    for (const channel of channels) {
      const s = Math.max(-1, Math.min(1, channel[i]));
      interleaved[offset++] = s * (s < 0 ? 0x8000 : 0x7fff);
    }
  }
  return new Blob([wav], { type: "audio/wav" });
}
function transcriptionErrorKey(error: unknown): VoiceRecorderErrorKey {
  const detail = error instanceof Error ? error.message : "";
  return detail === "not_configured" ? "notConfigured" : detail === "duration" ? "tooLong" : "failed";
}
