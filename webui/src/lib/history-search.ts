import { isChannelChatAlias } from "./session-identity";

export interface SearchMessageTarget { messageId: string; cursor?: string; generation?: string }
export interface HistorySearchHit extends SearchMessageTarget { chatId: string; preview: string; cursor: string; createdAt?: number }
export const HISTORY_SEARCH_LIMIT = 100;

interface Batch { chatIds: string[]; channelCursor?: string }
export interface HistorySearchPage { matches: HistorySearchHit[]; nextChannel?: string; channelCursor?: string; messageCursor?: string }

// IDs are unescaped ASCII; leave 4 KiB for the query and JSON framing.
function* batches(ids: string[]): Generator<Batch> {
  let chatIds: string[] = [];
  let bytes = 0;
  for (const id of ids) {
    const cost = id.length + 3;
    if (chatIds.length && (chatIds.length === 4096 || bytes + cost > 316 * 1024)) {
      yield { chatIds };
      chatIds = [];
      bytes = 0;
    }
    chatIds.push(id);
    bytes += cost;
  }
  if (chatIds.length) yield { chatIds };
}

function continueSearch(queue: Batch[], batch: Batch, { nextChannel, channelCursor }: HistorySearchPage) {
  if (nextChannel === undefined && channelCursor === undefined) return;
  const next = isChannelChatAlias(nextChannel) ? batch.chatIds.indexOf(nextChannel) : -1;
  const advanced = channelCursor === undefined
    ? next > 0
    : typeof channelCursor === "string" && channelCursor.length > 0 && channelCursor !== batch.channelCursor;
  if (next < 0 || !advanced) throw new Error("Invalid history search channel cursor");
  // Don't let one long thread monopolize a scan. Finish the untouched suffix
  // first, then give each unfinished thread another slice in round-robin order.
  if (channelCursor) queue.push({ chatIds: [batch.chatIds[next]], channelCursor });
  const untouched = batch.chatIds.slice(channelCursor ? next + 1 : next);
  if (untouched.length) queue.unshift({ chatIds: untouched });
}

export async function collectHistoryMatches(
  chatIds: string[], signal: AbortSignal, read: (batch: Batch) => Promise<HistorySearchPage>,
  onProgress?: (matches: readonly HistorySearchHit[]) => void,
) {
  const ids = [...new Set(chatIds)];
  const rank = new Map(ids.map((id, i) => [id, i]));
  // Schedule by source before applying transport bounds. Ranking always uses
  // the original catalog order, independently of when a result arrived.
  const queue = [...batches(ids.filter(id => !isChannelChatAlias(id))), ...batches(ids.filter(isChannelChatAlias))];
  let matches: HistorySearchHit[] = [];
  while (queue.length) {
    signal.throwIfAborted();
    const batch = queue.shift()!;
    if (matches.length === HISTORY_SEARCH_LIMIT) {
      const cutoff = rank.get(matches[HISTORY_SEARCH_LIMIT - 1].chatId)!;
      batch.chatIds = batch.chatIds.filter(id => rank.get(id)! < cutoff);
      if (!batch.chatIds.length) continue;
    }
    const page = await read(batch);
    signal.throwIfAborted();
    continueSearch(queue, batch, page);
    if (page.matches.length) {
      matches = [...matches, ...page.matches]
        .sort((a, b) => rank.get(a.chatId)! - rank.get(b.chatId)!)
        .slice(0, HISTORY_SEARCH_LIMIT);
      onProgress?.(matches);
    }
  }
  return { matches };
}
