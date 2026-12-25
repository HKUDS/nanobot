import { readAsDataUrl } from '#lib/utils/files.js'
import { wavOf } from '#lib/utils/wav.js'

const SHORTEST_MS = 500
const BARS = 48
const TICK_MS = 60

const FORMATS = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
]

export type RecorderProblem =
  | 'blocked'
  | 'missing'
  | 'insecure'
  | 'unsupported'
  | 'short'
  | 'failed'

/**
 * Something the user can do about it, without a word from the browser.
 */
class RecorderError extends Error {
  constructor(readonly problem: RecorderProblem) {
    super('')
  }
}

const PROBLEMS: Record<string, RecorderProblem> = {
  NotAllowedError: 'blocked',
  SecurityError: 'blocked',
  NotFoundError: 'missing',
  NotReadableError: 'missing',
}

export function problemOf(error: unknown): RecorderProblem {
  if (error instanceof RecorderError) return error.problem
  const name = error instanceof Error ? error.name : ''
  return PROBLEMS[name] ?? 'failed'
}

function loudness(
  analyser: AnalyserNode,
  samples: Uint8Array<ArrayBuffer>,
) {
  analyser.getByteTimeDomainData(samples)
  const sum = samples.reduce(
    (total, sample) => total + ((sample - 128) / 128) ** 2,
    0,
  )
  return Math.min(1, Math.sqrt(sum / samples.length) * 4)
}

/**
 * Browsers keep the microphone from pages that came over plain HTTP, except
 * from this computer.
 */
function checkMicrophone() {
  if (!isSecureContext) throw new RecorderError('insecure')
  if (!('mediaDevices' in navigator) || !('MediaRecorder' in globalThis)) {
    throw new RecorderError('unsupported')
  }
}

interface Options {
  write: (url: string, ms: number) => Promise<string>
  wav: () => boolean
  longestMs: () => number
  /**
   * It has gone on for as long as it may.
   */
  onLimit: () => void
}

/**
 * Listens, shows how loud it is, and hands the recording to whoever writes
 * it down.
 */
export class Recorder {
  state = $state<'idle' | 'recording' | 'writing'>('idle')
  levels = $state.raw<readonly number[]>([])
  startedAt = $state(0)
  #stream: MediaStream | undefined
  #media: MediaRecorder | undefined
  #context: AudioContext | undefined
  #timer: ReturnType<typeof setInterval> | undefined

  constructor(private readonly options: Options) {}

  async start() {
    checkMicrophone()
    this.#stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
    })
    const mimeType = FORMATS.find((format) =>
      MediaRecorder.isTypeSupported(format),
    )
    this.#media = new MediaRecorder(this.#stream, { mimeType })
    this.#media.start()
    this.startedAt = Date.now()
    this.state = 'recording'
    this.#listen(this.#stream)
  }

  #listen(stream: MediaStream) {
    this.#context = new AudioContext()
    const analyser = this.#context.createAnalyser()
    analyser.fftSize = 256
    this.#context.createMediaStreamSource(stream).connect(analyser)
    const samples = new Uint8Array(analyser.fftSize)
    this.levels = Array.from({ length: BARS }, () => 0)
    this.#timer = setInterval(() => {
      const level = loudness(analyser, samples)
      this.levels = [...this.levels.slice(1), level]
      if (Date.now() - this.startedAt >= this.options.longestMs()) {
        clearInterval(this.#timer)
        this.options.onLimit()
      }
    }, TICK_MS)
  }

  /**
   * Ends the recording and gives back what was said.
   */
  async finish(): Promise<string> {
    const ms = Math.min(
      Date.now() - this.startedAt,
      this.options.longestMs(),
    )
    this.state = 'writing'
    try {
      const blob = await this.#stop()
      if (!blob || ms < SHORTEST_MS) throw new RecorderError('short')
      const audio = this.options.wav() ? await wavOf(blob) : blob
      return await this.options.write(await readAsDataUrl(audio), ms)
    } finally {
      this.state = 'idle'
    }
  }

  cancel() {
    void this.#stop()
    this.state = 'idle'
  }

  async #stop(): Promise<Blob | undefined> {
    const media = this.#media
    clearInterval(this.#timer)
    const blob = media && (await this.#collect(media))
    this.#release()
    this.#media = undefined
    this.#stream = undefined
    this.#context = undefined
    return blob
  }

  #release() {
    void this.#context?.close()
    if (!this.#stream) return
    for (const track of this.#stream.getTracks()) track.stop()
  }

  #collect(media: MediaRecorder): Promise<Blob | undefined> {
    return new Promise((resolve) => {
      media.ondataavailable = ({ data }) => {
        resolve(data)
      }
      if (media.state === 'inactive') resolve(undefined)
      else media.stop()
    })
  }
}
