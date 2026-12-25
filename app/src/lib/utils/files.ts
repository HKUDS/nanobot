import type { AttachedFile, FileKind } from '#lib/types/draft.js'

const TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  log: 'text/plain',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  toml: 'application/toml',
  ini: 'text/plain',
  cfg: 'text/plain',
}

/**
 * For the file picker.
 */
export const ACCEPTED = Object.keys(TYPES)
  .map((extension) => `.${extension}`)
  .join(',')

const KINDS: Record<string, FileKind> = { image: 'image', video: 'video' }

/**
 * Longest side of a picture that had to be made smaller.
 */
const SHRUNK_SIDE = 2048

export function kindOf(mime: string): FileKind {
  return KINDS[mime.split('/')[0] ?? ''] ?? 'file'
}

/**
 * The name decides, since a system may not know a type or call it something
 * the gateway does not.
 */
export function typeOf({ name, type }: File): string | undefined {
  const extension = name.split('.').at(-1)?.toLowerCase() ?? ''
  const known = Object.values(TYPES).includes(type) ? type : undefined
  return TYPES[extension] ?? known
}

export function readAsDataUrl(blob: Blob): Promise<string> {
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

async function shrink(file: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(file)
  const scale = Math.min(
    1,
    SHRUNK_SIDE / Math.max(bitmap.width, bitmap.height),
  )
  const width = Math.round(bitmap.width * scale)
  const height = Math.round(bitmap.height * scale)
  const canvas = new OffscreenCanvas(width, height)
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0, width, height)
  bitmap.close()
  return canvas.convertToBlob({ type: 'image/webp', quality: 0.86 })
}

/**
 * Gets a file ready to send. A picture that is too large is made smaller;
 * anything else that is too large is refused by whoever asked.
 */
export async function readFile(
  file: File,
  mime: string,
  limit: number,
): Promise<AttachedFile> {
  const kind = kindOf(mime)
  const large = kind === 'image' && file.size > limit
  const blob = large ? await shrink(file) : file.slice(0, file.size, mime)
  const url = await readAsDataUrl(blob)
  return {
    id: crypto.randomUUID(),
    name: file.name,
    kind,
    size: blob.size,
    source: { data_url: url, name: file.name },
    preview: kind === 'image' ? url : undefined,
  }
}
