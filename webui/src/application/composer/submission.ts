import { quoteText, type ComposerDraftStore } from "@/lib/composer-draft";
import { isNamedLocalTriggerCommand, isSideChannelLifecycle, slashCommandLifecycle } from "@/lib/slash-command";
import type { SlashCommand } from "@/lib/types";
import { formatQuotedUserMessage } from "@/lib/user-message-quote";
import { consumeDraft } from "./draft";
import type { Message, SendMessage } from "./message";
import { promptCaption, promptOptions, queuedImagesToSendImages, type QueuedPromptContent } from "./queue";

interface ComposerMode {
  isUserShell: boolean;
  isStreaming: boolean;
  canStop: boolean;
  slashCommands: SlashCommand[];
  maxTextBytes: number;
}

const utf8Encoder = new TextEncoder();

export function utf8Bytes(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function promptTextBytes(prompt: QueuedPromptContent, quote = quoteText(prompt.quotedContext ?? null)): number {
  return utf8Bytes(formatQuotedUserMessage(promptCaption(prompt), quote));
}

export function checkedCaption(prompt: QueuedPromptContent, maxTextBytes: number, quote = quoteText(prompt.quotedContext ?? null)) {
  const content = promptCaption(prompt);
  return utf8Bytes(formatQuotedUserMessage(content, quote)) > maxTextBytes ? null : content;
}

export function planSubmission(prompt: QueuedPromptContent, mode: ComposerMode) {
  const { isUserShell, isStreaming, canStop, slashCommands, maxTextBytes } = mode;
  const quote = quoteText(prompt.quotedContext ?? null);
  if (isUserShell && (prompt.images?.length || quote)) return { kind: "shellContext" } as const;
  const content = checkedCaption(prompt, maxTextBytes, quote);
  if (content === null) return { kind: "tooLarge" } as const;

  const images = queuedImagesToSendImages(prompt.images);
  const plain = !prompt.cliApps?.length && !prompt.mcpPresets?.length && !prompt.sessionMentions?.length;
  const command = plain ? slashCommandLifecycle(content, slashCommands) : null;
  // Stop still works with attachments. Other commands must be plain text.
  if (command === "stop_active_turn" && canStop) return { kind: "stop" } as const;
  const lifecycle = images ? null : command;
  const trigger = plain && !images && isNamedLocalTriggerCommand(content, slashCommands);
  const preserveContext = isSideChannelLifecycle(lifecycle) && !trigger;
  const finalize = lifecycle === "finalize_active_turn";
  const context = isUserShell || preserveContext ? undefined : promptOptions(prompt);
  const options = isUserShell || preserveContext || trigger
    ? {
        ...context, sideChannel: true,
        ...(isUserShell ? { userShell: true } : {}),
        ...(finalize ? { finalizeActiveTurn: true } : {}),
        ...(trigger ? { createLocalTrigger: true } : {}),
      }
    : isStreaming ? { ...context, continueActiveTurn: true } : context;
  return {
    kind: "send", content, images, options, preserveContext,
    guidance: !isUserShell && !lifecycle && !trigger,
    clearQueue: (!isStreaming && !isUserShell) || finalize,
  } as const;
}

// The draft can outlive its editor. Commit only an accepted send whose captured
// draft has not been replaced, even if the same session has since reopened.
export function sendDraft(
  message: Message & { preserveContext: boolean },
  send: SendMessage,
  store: ComposerDraftStore | undefined,
  key: string | undefined,
  onAccepted: () => void,
) {
  const submitted = key ? store?.get(key) : undefined;
  const finish = (accepted: boolean | void) => {
    if (accepted === false) return;
    if (key && store) {
      if (message.preserveContext ? store.get(key) !== submitted : !consumeDraft(store, key, submitted)) return;
    }
    onAccepted();
  };
  const result = send(message.content, message.images, message.options);
  if (result instanceof Promise) return result.then(finish);
  finish(result);
}
