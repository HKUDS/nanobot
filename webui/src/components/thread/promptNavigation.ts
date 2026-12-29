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
  cursor?: string;
}

export interface PromptAnchorCache {
  users: UIMessage[];
  settledAnswers: string;
  locale: string;
  prompts: PromptAnchor[];
  index?: PromptAnchor[];
}

function samePromptUserMessage(left: UIMessage, right: UIMessage): boolean {
  return left === right || (left.id === right.id && left.inputId === right.inputId && left.turnId === right.turnId
    && left.createdAt === right.createdAt && left.content === right.content);
}

// A turn alone only identifies a prompt when exactly one indexed input belongs to it.
export function promptDirectory(prompts: PromptAnchor[]) {
  const ids = new Set<string>();
  const inputs = new Set<string>();
  const turns = new Map<string, string | null>();
  for (const { id, inputId, turnId, preview } of prompts) {
    ids.add(id);
    if (inputId) inputs.add(inputId);
    if (turnId) turns.set(turnId, turns.has(turnId) ? null : preview);
  }
  return {
    prompts,
    includes({ id, inputId, turnId, content }: UIMessage) {
      if (ids.has(id) || (inputId && inputs.has(inputId))) return true;
      const preview = turnId ? turns.get(turnId) : null;
      return preview != null && preview === content.trim().slice(0, 320);
    },
  };
}

export function cachedUserPromptAnchors(
  cache: { current: PromptAnchorCache | null },
  messages: UIMessage[],
  locale = i18n.resolvedLanguage || i18n.language || "",
  directory?: ReturnType<typeof promptDirectory>,
): PromptAnchor[] {
  const index = directory?.prompts;
  const users = directory ? messages.filter(message => message.role === "user" && !directory.includes(message)) : [];
  if (index && !users.length) return index;
  let settledAnswers = "";
  for (const message of messages) {
    if (!index && message.role === "user") users.push(message);
    // Indexed prompts already have previews. Local-only history also supports unlinked legacy answers.
    if (index ? message.responseInputIds !== undefined : message.role === "assistant" && !message.isStreaming) {
      const preview = message.isStreaming ? "" : message.content.slice(0, index ? 240 : 300);
      settledAnswers += `${message.id}\0${(message.responseInputIds ?? []).join(",")}\0${preview}\x01`;
    }
  }
  const previous = cache.current;
  if (previous && previous.index === index && previous.locale === locale && previous.settledAnswers === settledAnswers
    && previous.users.length === users.length && previous.users.every((user, i) => samePromptUserMessage(user, users[i]))) {
    return previous.prompts;
  }
  const local = userPromptAnchors(messages);
  const prompts = index ? [...index] : local;
  if (index) {
    const ids = new Set(users.map(user => user.id));
    for (const prompt of local) if (ids.has(prompt.id)) prompts.push(prompt);
  }
  cache.current = { users, settledAnswers, locale, prompts, index };
  return prompts;
}

function truncate(text: string, limit: number) {
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

export function userPromptAnchors(messages: UIMessage[]): PromptAnchor[] {
  const prompts: PromptAnchor[] = [];
  const answers = new Map<string, string>();
  for (const { role, id, inputId, turnId, createdAt, content, responseInputIds } of messages) {
    if (role === "user") {
      const text = content.replace(/\n{3,}/g, "\n\n").trim();
      const fallback = text ? "" : i18n.t("thread.promptNavigator.promptFallback", { index: prompts.length + 1, defaultValue: `Prompt ${prompts.length + 1}` });
      prompts.push({
        id, inputId, ...(turnId ? { turnId } : {}), createdAt, answerPreview: "",
        label: truncate(text.replace(/\s+/g, " "), 80) || fallback, preview: truncate(text, 320) || fallback,
      });
    } else if (role === "assistant") {
      const preview = truncate(content.replace(/\n{3,}/g, "\n\n").trim(), 240);
      if (!preview) continue;
      const last = prompts.at(-1);
      if (last && !last.inputId && !last.answerPreview) last.answerPreview = preview;
      for (const key of responseInputIds ?? []) if (!answers.has(key)) answers.set(key, preview);
    }
  }
  for (const prompt of prompts) if (prompt.inputId) prompt.answerPreview = answers.get(prompt.inputId) ?? "";
  return prompts;
}

export function findPromptElement(scrollEl: HTMLElement, promptId: string): HTMLElement | null {
  for (const el of scrollEl.querySelectorAll<HTMLElement>("[data-user-prompt-id]")) {
    if (el.dataset.userPromptId === promptId) return el;
  }
  return null;
}

export function findMessageElement(scrollEl: HTMLElement, messageId: string): HTMLElement | null {
  for (const el of scrollEl.querySelectorAll<HTMLElement>("[data-user-prompt-id], [data-message-id]")) {
    if (el.dataset.userPromptId === messageId || el.dataset.messageId === messageId) return el;
  }
  return null;
}

export function promptTop(scrollEl: HTMLElement, target: Element): number {
  const scrollTop = scrollEl.getBoundingClientRect().top;
  const targetTop = target.getBoundingClientRect().top;
  if (scrollTop === 0 && targetTop === 0 && target instanceof HTMLElement) return target.offsetTop;
  return targetTop - scrollTop + scrollEl.scrollTop;
}
