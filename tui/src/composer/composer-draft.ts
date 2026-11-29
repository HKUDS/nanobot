import type { OutboundMedia } from "../client"
import { attachmentReferences, type LocalAttachment } from "../../../packages/client-events/attachments"

const LARGE_PASTE_CHARS = 1_000
const LARGE_PASTE_LINES = 10
export const MAX_DRAFT_IMAGES = 4

export interface PasteInsertion {
  text: string
  compacted: boolean
  description: string
}

export interface DraftEditReconciliation {
  value: string
  cursor: number
  removedImages: string[]
}

const IMAGE_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
} as const

interface DraftImage {
  dataUrl: string
  mimeType: keyof typeof IMAGE_EXTENSIONS
}
type DraftMedia = OutboundMedia & { kind: LocalAttachment["kind"]; uses: number }

/** Keeps large pasted text and image payloads out of the editable composer surface. */
export class ComposerDraft {
  private readonly pastes = new Map<string, string>()
  private images = new Map<string, DraftMedia>()

  get imageCount(): number {
    return this.images.size
  }

  paste(value: string): PasteInsertion {
    const text = value.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n")
    const lines = text.split("\n").length
    if (text.length < LARGE_PASTE_CHARS && lines < LARGE_PASTE_LINES) {
      return { text, compacted: false, description: "" }
    }

    const description = lines > 1 ? `${lines} lines` : `${text.length} characters`
    const base = `[Pasted ${description}]`
    let label = base
    for (let index = 2; this.pastes.has(label); index += 1) label = `${base.slice(0, -1)} #${index}]`
    this.pastes.set(label, text)
    return { text: `${label} `, compacted: true, description }
  }

  private imageLabelInUse(label: string, visible: string): boolean {
    if (this.images.has(label) || visible.includes(label)) return true
    for (const content of this.pastes.values()) {
      if (content.includes(label)) return true
    }
    return false
  }

  private nextImageIndex(visible: string): number {
    let index = 1
    while (this.imageLabelInUse(`[Image #${index}]`, visible)
      || [...this.images.keys()].some(label => label.startsWith(`[Image #${index}:`))) index += 1
    return index
  }

  image(image: DraftImage, visible = ""): PasteInsertion | null {
    if ([...this.images.values()].filter((item) => item.kind !== "video").length >= MAX_DRAFT_IMAGES) return null
    const index = this.nextImageIndex(visible)
    const label = `[Image #${index}]`
    this.images.set(label, {
      kind: "image", uses: 1,
      data_url: image.dataUrl,
      name: `clipboard-image-${index}.${IMAGE_EXTENSIONS[image.mimeType]}`,
    })
    return { text: `${label} `, compacted: true, description: label.slice(1, -1) }
  }

  localFile(file: LocalAttachment, visible = ""): PasteInsertion | null {
    for (const [label, item] of this.images) {
      if (item.path !== file.path) continue
      item.uses += 1
      return { text: label, compacted: true, description: label.slice(1, -1) }
    }
    const current = [...this.images.values()]
    if (file.kind === "video"
      ? current.some((item) => item.kind === "video")
      : current.filter((item) => item.kind !== "video").length >= MAX_DRAFT_IMAGES) return null
    const label = attachmentReferences([...current, file]).at(-1)!.label
    if (this.imageLabelInUse(label, visible)) throw new Error("Attachment label already appears in the draft. Edit the text and paste the path again.")
    this.images.set(label, { kind: file.kind, path: file.path, name: file.name, uses: 1 })
    return { text: label, compacted: true, description: label.slice(1, -1) }
  }

  private expandPastes(visible: string): string {
    let expanded = visible
    for (const [label, content] of this.pastes) expanded = expanded.split(label).join(content)
    return expanded
  }

  private labelOccurrences(content: string, label: string): number {
    return content.split(label).length - 1
  }

  imagePlaceholderRanges(visible: string) {
    const ranges: Array<{ label: string; start: number; end: number }> = []
    for (const label of this.images.keys()) {
      let start = visible.indexOf(label)
      while (start >= 0) {
        ranges.push({ label, start, end: start + label.length })
        start = visible.indexOf(label, start + label.length)
      }
    }
    return ranges.sort((left, right) => left.start - right.start)
  }

  snapImageCursor(visible: string, cursor: number, previousCursor: number): number {
    const range = this.imagePlaceholderRanges(visible)
      .find(({ start, end }) => cursor > start && cursor < end)
    if (!range) return cursor
    if (previousCursor <= range.start) return range.end
    if (previousCursor >= range.end) return range.start
    return cursor - range.start < range.end - cursor ? range.start : range.end
  }

  moveImageCursor(visible: string, cursor: number, direction: -1 | 1): number | null {
    const range = this.imagePlaceholderRanges(visible).find(({ start, end }) => (
      direction < 0
        ? cursor > start && cursor <= end
        : cursor >= start && cursor < end
    ))
    if (!range) return null
    return direction < 0 ? range.start : range.end
  }

  reconcileImageEdit(
    previous: string,
    value: string,
    cursor: number,
  ): DraftEditReconciliation {
    let oldStart = 0
    const sharedLength = Math.min(previous.length, value.length)
    while (oldStart < sharedLength && previous[oldStart] === value[oldStart]) oldStart += 1

    let oldEnd = previous.length
    let newEnd = value.length
    while (
      oldEnd > oldStart
      && newEnd > oldStart
      && previous[oldEnd - 1] === value[newEnd - 1]
    ) {
      oldEnd -= 1
      newEnd -= 1
    }

    const ranges = this.imagePlaceholderRanges(previous).filter(({ start, end }) => (
      oldStart === oldEnd
        ? oldStart > start && oldStart < end
        : oldStart < end && oldEnd > start
    ))
    if (ranges.length) {
      const replaceStart = Math.min(oldStart, ...ranges.map((range) => range.start))
      const replaceEnd = Math.max(oldEnd, ...ranges.map((range) => range.end))
      const inserted = value.slice(oldStart, newEnd)
      value = previous.slice(0, replaceStart) + inserted + previous.slice(replaceEnd)
      cursor = replaceStart + inserted.length
    }
    const removedImages = this.prune(value)
    if ((removedImages.length || [...this.images.keys()].some(label => !previous.includes(label)))
      && [...this.images.values()].some(item => item.path)) {
      // The editor, not Send, updates slot numbers when an attachment is removed.
      const slots = attachmentReferences([...this.images.values()])
      const changes = new Map<string, string>()
      const entries = [...this.images].map(([label, item], i): [string, DraftMedia] => {
        const slot = slots[i]!
        const bare = `[Image #${slot.number}]`
        // A clipboard label may have skipped a number that the user typed literally.
        const next = item.path || (!this.images.has(bare) && this.imageLabelInUse(bare, value)) ? slot.label : bare
        if (next !== label) changes.set(label, next)
        return [next, item]
      })
      if (changes.size) {
        for (const { label, start, end } of this.imagePlaceholderRanges(value).reverse()) {
          const next = changes.get(label)
          if (!next) continue
          value = value.slice(0, start) + next + value.slice(end)
          if (cursor > start) cursor = Math.max(start + next.length, cursor + next.length - label.length)
        }
        this.images = new Map(entries)
      }
    }
    return { value, cursor, removedImages }
  }

  hasImageLabelConflict(visible: string): boolean {
    const expanded = this.expandPastes(visible)
    return [...this.images].some(([label, item]) => this.labelOccurrences(expanded, label) !== item.uses)
  }

  project(visible: string) {
    const displayContent = this.expandPastes(visible)
    const entries = [...this.images].filter(([label]) => displayContent.includes(label))
    // Clipboard-only messages keep their existing positional transport.
    if (!entries.some(([, item]) => item.path)) entries.sort(([a], [b]) => displayContent.indexOf(a) - displayContent.indexOf(b))
    let content = displayContent
    const media = entries.map(([label, { kind: _kind, uses: _uses, ...item }]) => {
      if (!item.path && this.labelOccurrences(displayContent, label) === 1) content = content.replace(label, "")
      return item
    })
    return { content, displayContent, media }
  }

  expand(visible: string): string { return this.project(visible).content }

  media(visible: string): OutboundMedia[] {
    return this.project(visible).media
  }

  prune(visible: string): string[] {
    for (const label of this.pastes.keys()) {
      if (!visible.includes(label)) this.pastes.delete(label)
    }
    const removed: string[] = []
    for (const [label, item] of this.images) {
      const count = item.uses > 1 ? this.labelOccurrences(visible, label) : Number(visible.includes(label))
      if (count) item.uses = Math.min(item.uses, count)
      else {
        this.images.delete(label)
        removed.push(label.slice(1, -1))
      }
    }
    return removed
  }

  clear(): void {
    this.pastes.clear()
    this.images.clear()
  }
}
