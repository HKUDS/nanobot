import { m } from '#lib/paraglide/messages.js'
import type { AttachedFile } from '#lib/types/draft.js'
import { readFile, typeOf } from '#lib/utils/files.js'
import { messageOf, statusOf } from '#lib/utils/guard.js'
import { fileSize } from '#lib/utils/number.js'

import {
  isLocalAttachment,
  type LocalAttachment,
  pastedFilePath,
} from '../../../../packages/client-events/attachments'
import type { Draft } from './draft.svelte.js'
import type { Host } from './host.svelte.js'
import { toastStore } from './toast.svelte.js'

const NO_LIMITS = {
  max_count: Infinity,
  max_file_bytes: Infinity,
  max_total_bytes: Infinity,
}

const FORBIDDEN = 403

function refuse(title: string, description?: string) {
  toastStore.push({ title, description, tone: 'warning' })
}

/**
 * Brings files into a draft, within what the gateway takes.
 */
export class Attacher {
  /**
   * A file on the gateway's machine whose path was just pasted.
   */
  offered = $state.raw<LocalAttachment>()
  reading = $state(0)

  constructor(
    private readonly host: Host,
    private readonly draft: () => Draft,
    private readonly chatId: () => string | undefined,
  ) {}

  get #limits() {
    return this.host.gateway.limits?.attachments ?? NO_LIMITS
  }

  async add(files: Iterable<File>) {
    for (const file of files) {
      if (!this.#hasRoom()) return
      // One by one, so they stay in order and the limits hold.
      // oxlint-disable-next-line no-await-in-loop
      await this.#read(file)
    }
  }

  #hasRoom(): boolean {
    const { max_count: count } = this.#limits
    const room = this.draft().files.length < count
    if (!room) refuse(m.attach_too_many({ count }))
    return room
  }

  async #read(file: File) {
    const mime = typeOf(file)
    if (!mime) {
      refuse(m.attach_unknown({ name: file.name }))
      return
    }
    this.reading += 1
    try {
      const read = await readFile(file, mime, this.#limits.max_file_bytes)
      this.#take(read)
    } catch (error) {
      refuse(m.attach_failed({ name: file.name }), messageOf(error))
    } finally {
      this.reading -= 1
    }
  }

  #take(file: AttachedFile) {
    const { max_file_bytes: each, max_total_bytes: all } = this.#limits
    const draft = this.draft()
    const total = draft.files.reduce(
      (sum, { size }) => sum + size,
      file.size,
    )
    if (file.size > each || total > all) {
      refuse(
        m.attach_too_large({ name: file.name }),
        m.attach_limit({ size: fileSize(Math.min(each, all)) }),
      )
      return
    }
    draft.files = [...draft.files, file]
  }

  /**
   * Whether what was pasted were files. Words are left to the field, but if
   * they lead to a file, it is offered.
   */
  paste(data: DataTransfer): boolean {
    if (data.files.length > 0) {
      void this.add(data.files)
      return true
    }
    const path = pastedFilePath(data.getData('text/plain'))
    if (path) void this.#inspect(path)
    return false
  }

  async #inspect(path: string) {
    try {
      const found = await this.host.gateway.mutate('attachment.inspect', {
        path,
        chat_id: this.chatId(),
      })
      if (isLocalAttachment(found)) this.offered = found
    } catch (error) {
      // Any other trouble means that it only looked like a path.
      if (statusOf(error) === FORBIDDEN) refuse(m.attach_outside())
    }
  }

  /**
   * Takes the file instead of its path.
   */
  accept(file: LocalAttachment) {
    this.offered = undefined
    const draft = this.draft()
    draft.text = draft.text.replace(file.path, '').trim()
    this.#take({
      id: crypto.randomUUID(),
      name: file.name,
      kind: file.kind,
      size: file.size,
      source: { path: file.path, name: file.name },
      preview:
        file.kind === 'image'
          ? this.host.gateway.http.media(file.url)
          : undefined,
    })
  }
}
