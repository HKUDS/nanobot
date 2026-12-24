/**
 * The other computer hands back a link that ends in this.
 */
const RETURNED = /^#\/remote\?pairing=(nbpc1\.[\w-]+)$/

const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]'])

export interface PairReturn {
  id: string
  code: string
}

/**
 * The code a link carries, taken out of the address.
 */
export function takeReturned({
  hash,
}: {
  readonly hash: string
}): string | undefined {
  return RETURNED.exec(hash)?.[1]
}

/**
 * Reads which invitation a code answers. The rest of it is sealed.
 */
export function readCode(code: string): PairReturn | undefined {
  try {
    const packed = code
      .trim()
      .slice('nbpc1.'.length)
      .replaceAll('-', '+')
      .replaceAll('_', '/')
    const { id } = JSON.parse(atob(packed)) as { id?: unknown }
    return typeof id === 'string' ? { id, code: code.trim() } : undefined
  } catch {
    return undefined
  }
}

/**
 * Where the link should lead. Only a page on this computer can take it.
 */
export function returnOrigin(): string {
  const { protocol, hostname, origin } = location
  return protocol === 'http:' && LOCAL.has(hostname) ? origin : ''
}
