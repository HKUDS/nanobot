import { wavOf } from '#lib/utils/wav.js'

const LONGEST_MS = 120_000
const SHORTEST_MS = 500
const BARS = 48
const TICK_MS = 60

const FORMATS = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
]

export type RecorderProblem = 'blocked' | 'missing' | 'failed'

const PROBLEMS: Record<string, RecorderProblem> = {
  NotAllowedError: 'blocked',
  SecurityError: 'blocked',
  NotFoundError: 'missing',
  NotReadableError: 'missing',
}

export function problemOf(error: unknown): RecorderProblem {
  const name = error instanceof Error ? error.name : ''
  return PROBLEMS[name] ?? 'failed'
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      resolve(reader.result as string)
    }
    reader.onerror = () => {
      reject(reader.error ?? new Error('unreadable'))
    }
    reader.readAsDataURL(blob)
  })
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

  constructor(
    private readonly write: (url: string, ms: number) => Promise<string>,
    private readonly wav: () => boolean,
  ) {}

  async start() {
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
      if (Date.now() - this.startedAt > LONGEST_MS) this.#media?.stop()
    }, TICK_MS)
  }

  /**
   * Ends the recording and gives back what was said, or nothing if it was
   * too short to hold anything.
   */
  async finish(): Promise<string> {
    const ms = Date.now() - this.startedAt
    const blob = await this.#stop()
    if (!blob || ms < SHORTEST_MS) {
      this.state = 'idle'
      return ''
    }
    this.state = 'writing'
    try {
      const audio = this.wav() ? await wavOf(blob) : blob
      return await this.write(await readAsDataUrl(audio), ms)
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
