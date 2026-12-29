import { projectWebuiThreadMessages } from "./thread-display-projection";
import type { LoadedThreadMessages } from "./thread-message-cache";
import type { UIMessage } from "./types";

const visibleMessages = new WeakMap<UIMessage[], UIMessage[]>();
const foldedContent = new WeakMap<UIMessage, string>();

function isSearchableConversationMessage(message: UIMessage): boolean {
  return (message.role === "user" || message.role === "assistant")
    && (!message.kind || message.kind === "message")
    && !message.activityKind;
}

export function visibleConversationMessages(group: UIMessage[]): UIMessage[] {
  let visible = visibleMessages.get(group);
  if (!visible) {
    visible = projectWebuiThreadMessages(group);
    visibleMessages.set(group, visible);
  }
  return visible.filter(isSearchableConversationMessage);
}

export function countSubstringMatches(text: string, query: string): number {
  const needle = query.toLowerCase();
  if (!needle) return 0;
  const folded = text.toLowerCase();
  let count = 0;
  let from = 0;
  while (true) {
    const at = folded.indexOf(needle, from);
    if (at < 0) break;
    count += 1;
    from = at + needle.length;
  }
  return count;
}

function excerpt(text: string, folded: string, index: number, lead: number, length: number): string {
  if (text.length !== folded.length) {
    let offset = 0;
    let original = 0;
    for (const char of text) {
      if (offset >= index) break;
      offset += char.toLowerCase().length;
      original += char.length;
    }
    index = original;
  }
  const start = Math.max(0, index - lead);
  const end = Math.min(text.length, Math.max(start + 160, index + length));
  return `${start ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

export function* loadedMessageMatches(groups: LoadedThreadMessages, query: string, { lead = 48, liveOnly = false } = {}) {
  for (const group of groups) {
    let visible = visibleMessages.get(group);
    if (!visible) {
      visible = projectWebuiThreadMessages(group);
      visibleMessages.set(group, visible);
    }
    for (let index = visible.length - 1; index >= 0; index--) {
      const message = visible[index];
      if ((message.role !== "user" && message.role !== "assistant")
        || (message.kind && message.kind !== "message") || message.activityKind) continue;
      if (liveOnly && !message.isStreaming && !message.deliveryStatus && !message.sideChannel) continue;
      let folded = foldedContent.get(message);
      if (folded === undefined) {
        folded = message.content.toLowerCase();
        foldedContent.set(message, folded);
      }
      const match = folded.indexOf(query);
      if (match >= 0) yield { messageId: message.id, preview: excerpt(message.content, folded, match, lead, query.length),
        createdAt: message.createdAt };
    }
  }
}

export function findLoadedMessage(groups: LoadedThreadMessages, query: string) {
  const first = loadedMessageMatches(groups, query).next();
  return first.done ? undefined : first.value;
}
