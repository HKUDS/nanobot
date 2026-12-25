import type { Http } from './http.js'

/**
 * A message found in a topic's history.
 */
export interface Hit {
  chatId: string
  preview: string
  /**
   * The turn it is in, as `user:<turn>` or an id of its own.
   */
  messageId: string
  cursor: string
  createdAt?: number
}

interface Batch {
  chatIds: readonly string[]
  channelCursor?: string
}

interface Page {
  matches: Hit[]
  nextChannel?: string
  channelCursor?: string
  messageCursor?: string
}

const MAX_CHATS = 4000
const MAX_HITS = 60

/**
 * Channel histories are long, so the gateway may stop in the middle of one
 * and name where to go on.
 */
function rest({ chatIds }: Batch, page: Page): Batch[] {
  const at = chatIds.indexOf(page.nextChannel ?? '')
  if (at < 0) return []
  const { channelCursor } = page
  if (!channelCursor) return [{ chatIds: chatIds.slice(at) }]
  const later = chatIds.slice(at + 1)
  return [
    ...(later.length > 0 ? [{ chatIds: later }] : []),
    { chatIds: chatIds.slice(at, at + 1), channelCursor },
  ]
}

/**
 * Looks through what was said, and reports what it has after each answer
 * from the gateway.
 */
export async function searchMessages(
  http: Http,
  query: string,
  chatIds: readonly string[],
  signal: AbortSignal,
  onFound: (hits: readonly Hit[]) => void,
): Promise<void> {
  const hits: Hit[] = []
  const queue: Batch[] = [{ chatIds: chatIds.slice(0, MAX_CHATS) }]
  for (let batch = queue.shift(); batch; batch = queue.shift()) {
    // One request at a time keeps the gateway free for other work.
    // oxlint-disable-next-line no-await-in-loop
    const page = await http.json<Page>('/api/session-search', {
      body: { query, ...batch },
      signal,
    })
    hits.push(...page.matches)
    onFound([...hits])
    if (hits.length >= MAX_HITS) return
    queue.push(...rest(batch, page))
  }
}

/**
 * Looks through one topic, the last message first.
 */
export async function searchTopic(
  http: Http,
  query: string,
  chatId: string,
  signal: AbortSignal,
  onFound: (hits: readonly Hit[]) => void,
): Promise<void> {
  const hits: Hit[] = []
  let messageCursor: string | undefined
  do {
    // Each page says where the next one begins.
    // oxlint-disable-next-line no-await-in-loop
    const page = await http.json<Page>('/api/session-search', {
      body: { query, chatIds: [chatId], mode: 'messages', messageCursor },
      signal,
    })
    hits.push(...page.matches)
    onFound([...hits])
    ;({ messageCursor } = page)
  } while (messageCursor && hits.length < MAX_HITS)
}
