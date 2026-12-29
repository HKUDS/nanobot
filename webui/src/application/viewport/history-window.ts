import { isActivityWindowMember } from "@/lib/activity-timeline";
import type { UIMessage } from "@/lib/types";

export const INITIAL_HISTORY_WINDOW = 120;
export const HISTORY_WINDOW_INCREMENT = 120;

export function windowMessages(messages: UIMessage[], visibleCount: number): UIMessage[] {
  if (messages.length <= visibleCount) return messages;
  let start = messages.length - visibleCount;
  while (start > 0 && isActivityWindowMember(messages[start]) && isActivityWindowMember(messages[start - 1])) {
    start--;
  }
  return messages.slice(start);
}

export function projectHistory(messages: UIMessage[], count: number) {
  const visibleMessages = windowMessages(messages, count);
  const hiddenMessageCount = messages.length - visibleMessages.length;
  let hiddenUsers = 0;
  let railUserIds = "";
  let latestPromptId: string | null = null;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== "user") continue;
    railUserIds = railUserIds ? `${railUserIds}\n${message.id}` : message.id;
    if (message.deliveryStatus === "failed") continue;
    if (index < hiddenMessageCount) hiddenUsers++;
    else latestPromptId = message.id;
  }
  return { visibleMessages, hiddenMessageCount, hiddenUsers, railUserIds, latestPromptId };
}

export interface PromptTarget {
  id: string;
  query?: string;
  occurrenceIndex?: number;
  persistent?: boolean;
}

export function targetWindowSize(messages: UIMessage[], target: PromptTarget): number {
  let start = messages.findIndex((message) => message.id === target.id);
  // A search hit in an answer needs the preceding activity from the same turn.
  if (target.query && messages[start]?.role === "assistant") {
    const turn = messages[start].turnId;
    while (start > 0) {
      const previous = messages[start - 1];
      if (previous.role === "user" || (turn && previous.turnId && previous.turnId !== turn)) break;
      start--;
    }
  }
  return Math.max(INITIAL_HISTORY_WINDOW, messages.length - Math.max(0, start));
}

/** Both prepend restoration and geometry invalidation consult the last committed layout. */
export class MessageLayout {
  private previous?: { first?: string; last?: string; length: number; composer: unknown };

  isStreamingTail(messages: UIMessage[], streaming: boolean): boolean {
    const last = messages.at(-1);
    const previous = this.previous;
    return streaming && !!last?.isStreaming && !!previous && previous.first === messages[0]?.id
      && previous.last === last.id && previous.length === messages.length;
  }

  commit(messages: UIMessage[], streaming: boolean, composer: unknown): boolean {
    const changed = this.previous?.composer !== composer || !this.isStreamingTail(messages, streaming);
    this.previous = { first: messages[0]?.id, last: messages.at(-1)?.id, length: messages.length, composer };
    return changed;
  }
}
