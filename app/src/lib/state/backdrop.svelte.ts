import type { Gateway } from '#lib/api/gateway.js'
import { ApiError } from '#lib/api/http.js'
import type { BackdropStyle, UsedImage } from '#lib/types/backdrop.js'
import { attempt } from '#lib/utils/attempt.js'
import { readAsDataUrl } from '#lib/utils/files.js'

const PATH = '/api/settings/background'
/**
 * Larger is not seen on any screen, only paid for.
 */
const WIDEST = 2560
const REST_MS = 300

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
export const IMAGE_BYTES = 6 * 1024 * 1024

async function decode(blob: Blob): Promise<ImageBitmap> {
  const whole = await createImageBitmap(blob)
  if (whole.width <= WIDEST) return whole
  whole.close()
  return createImageBitmap(blob, {
    resizeWidth: WIDEST,
    resizeQuality: 'high',
  })
}

/**
 * The image behind everything. The gateway keeps it, so it is the same in
 * every browser.
 */
export class Backdrop {
  image = $state.raw<ImageBitmap>()
  style = $state.raw<BackdropStyle>({ blur: 5, veil: 88 })
  known = $state(false)
  /**
   * Every image that was put here, the newest first.
   */
  used = $state.raw<readonly UsedImage[]>([])
  #wanted = false
  #asked = 0
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly gateway: Gateway) {}

  /**
   * Reads it once, when it is first to be seen.
   */
  want() {
    if (this.#wanted) return
    this.#wanted = true
    this.#read().catch(() => {
      this.#wanted = false
    })
  }

  async #read() {
    const { http } = this.gateway
    this.style = await http.json<BackdropStyle>(`${PATH}-style`)
    await this.#show()
    this.known = true
  }

  async #blob(path: string): Promise<Blob | undefined> {
    const response = await this.gateway.http.send(path)
    if (response.status === 404) return undefined
    if (!response.ok) {
      throw new ApiError(response.status, response.statusText)
    }
    return response.blob()
  }

  /**
   * Shows the image in use. One asked for earlier may arrive later, and is
   * then no longer wanted.
   */
  async #show() {
    this.#asked += 1
    const asked = this.#asked
    const blob = await this.#blob(PATH)
    const image = blob && (await decode(blob))
    if (asked === this.#asked) this.image = image
  }

  async readUsed() {
    const { images } = await this.gateway.http.json<{
      images: readonly UsedImage[]
    }>(`${PATH}s`)
    this.used = images
  }

  /**
   * A small one, to know it by.
   */
  preview(id: string): Promise<Blob | undefined> {
    return this.#blob(`${PATH}s/${id}`)
  }

  async put(file: File) {
    const [sent] = await this.gateway.uploadAll([
      { data_url: await readAsDataUrl(file), name: file.name },
    ])
    await this.gateway.mutate('background.update', {
      reference: sent?.reference,
    })
    await Promise.all([this.#show(), this.readUsed()])
  }

  async choose(id: string) {
    this.used = this.used.map((image) => ({
      ...image,
      current: image.id === id,
    }))
    try {
      await this.gateway.mutate('background.choose', { id })
    } finally {
      await Promise.all([this.#show(), this.readUsed()])
    }
  }

  async remove(id: string) {
    await this.gateway.mutate('background.delete', { id })
    await Promise.all([this.#show(), this.readUsed()])
  }

  /**
   * Seen at once, and kept when the hand rests.
   */
  restyle(change: Partial<BackdropStyle>) {
    this.style = { ...this.style, ...change }
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      void attempt(() =>
        this.gateway.mutate('background.style', { ...this.style }),
      )
    }, REST_MS)
  }
}
