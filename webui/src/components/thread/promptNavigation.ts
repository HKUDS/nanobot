import i18n from "i18next";
import type { UIMessage } from "@/lib/types";

export interface PromptAnchor {
  answerPreview: string;
  inputId?: string;
  id: string;
  turnId?: string;
  label: string;
  preview: string;
  createdAt: number;
  index: number;
  cursor?: string;
}

export interface PromptAnchorCache {
  users: UIMessage[];
  settledAnswers: string;
  locale: string;
  prompts: PromptAnchor[];
}

export function samePromptUserMessage(left: UIMessage, right: UIMessage): boolean {
  return left === right || (
    left.id === right.id
    && left.inputId === right.inputId
    && left.turnId === right.turnId
    && left.createdAt === right.createdAt
    && left.content === right.content
  );
}

export function cachedUserPromptAnchors(
  cache: { current: PromptAnchorCache | null },
  messages: UIMessage[],
  locale = i18n.resolvedLanguage || i18n.language || "",
): PromptAnchor[] {
  const users: UIMessage[] = [];
  let settledAnswers = "";
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === "user") {
      users.push(message);
    } else if (message.role === "assistant" && !message.isStreaming) {
      settledAnswers += `${message.id}\0${(message.responseInputIds ?? []).join(",")}\0${message.content.slice(0, 300)}\x01`;
    }
  }
  const previous = cache.current;
  if (
    previous
    && previous.locale === locale
    && previous.settledAnswers === settledAnswers
    && previous.users.length === users.length
    && previous.users.every((user, index) => samePromptUserMessage(user, users[index]))
  ) {
    return previous.prompts;
  }
  const prompts = userPromptAnchors(messages);
  cache.current = { users, settledAnswers, locale, prompts };
  return prompts;
}

export function userPromptAnchors(messages: UIMessage[]): PromptAnchor[] {
  const answers = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const preview = truncatePreview(compactPreview(message.content), 240);
    if (preview) for (const id of message.responseInputIds ?? []) {
      if (!answers.has(id)) answers.set(id, preview);
    }
  }
  let index = 0;
  return messages.flatMap((message, messageIndex) => {
    if (message.role !== "user") return [];
    const anchor: PromptAnchor = {
      answerPreview: message.inputId ? answers.get(message.inputId) ?? "" : nextAssistantPreview(messages, messageIndex),
      inputId: message.inputId,
      id: message.id,
      ...(message.turnId ? { turnId: message.turnId } : {}),
      label: promptLabel(message.content, index),
      preview: promptPreview(message.content, index),
      createdAt: message.createdAt,
      index,
    };
    index += 1;
    return [anchor];
  });
}

function promptFallback(index: number): string {
  return i18n.t("thread.promptNavigator.promptFallback", {
    index: index + 1,
    defaultValue: `Prompt ${index + 1}`,
  });
}

function promptLabel(content: string, index: number): string {
  const text = content.replace(/\s+/g, " ").trim();
  if (!text) return promptFallback(index);
  return truncatePreview(text, 80);
}

function promptPreview(content: string, index: number): string {
  const text = compactPreview(content);
  if (!text) return promptFallback(index);
  return truncatePreview(text, 320);
}

function nextAssistantPreview(messages: UIMessage[], promptIndex: number): string {
  for (let index = promptIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === "user") return "";
    if (message.role !== "assistant") continue;

    const preview = truncatePreview(compactPreview(message.content), 240);
    if (preview) return preview;
  }

  return "";
}

function compactPreview(content: string): string {
  return content.replace(/\n{3,}/g, "\n\n").trim();
}

function truncatePreview(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}

export function findPromptElement(scrollEl: HTMLElement, promptId: string): HTMLElement | null {
  const candidates = scrollEl.querySelectorAll<HTMLElement>("[data-user-prompt-id]");
  return Array.from(candidates).find(
    (candidate) => candidate.dataset.userPromptId === promptId,
  ) ?? null;
}

export function promptTop(scrollEl: HTMLElement, target: HTMLElement): number {
  const scrollRect = scrollEl.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const hasLayoutRect = scrollRect.top !== 0 || targetRect.top !== 0;
  if (hasLayoutRect) {
    return targetRect.top - scrollRect.top + scrollEl.scrollTop;
  }
  return target.offsetTop;
}
