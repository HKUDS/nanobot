import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { AnimatedPresencePanel, BlurMorph } from "@/components/ui/motion-primitives";
import { Check, X } from "@/icons";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { HoverHint } from "@/components/ui/hover-hint";
import { useClient } from "@/providers/ClientProvider";
import { parseQuotedUserMessage } from "@/lib/user-message-quote";
import { isApplePlatform } from "@/lib/keyboard-platform";
import type { UIMessage } from "@/lib/types";

interface EditDraft {
  message: UIMessage;
  text: string;
  turnId: string;
  submitting: boolean;
  fieldError: string | null;
  sourceChanged: boolean;
  reviewAfter?: { version: number; lastMessage?: UIMessage };
}

interface EditActions {
  scope: string;
  message: UIMessage | null;
  reason?: (message: UIMessage) => string | null;
  begin?: (message: UIMessage) => boolean;
}

interface EditorContext {
  draft: EditDraft | null;
  change: (text: string) => void;
  cancel: () => void;
  confirm?: (sourceMissing: boolean) => void;
}

// Typing updates only the editor, not the transcript or its memoized message rows.
const Actions = createContext<EditActions | null>(null);
const Editor = createContext<EditorContext | null>(null);
export function useMessageEditing(scope?: string | null) {
  const actions = useContext(Actions);
  return actions && actions.scope === scope ? actions : null;
}

function hasEditContent(message: UIMessage, text = message.content): boolean {
  return !!(text.trim() || message.media?.length || message.images?.length);
}

function textRestriction(text: string): string | null {
  if (text.trimStart().startsWith("/") || text.trimStart().startsWith("!")) return "edit_commands_unsupported";
  if (/(^|\s)@[\p{L}\p{N}_-]+/u.test(text)) return "edit_mentions_unsupported";
  if (parseQuotedUserMessage(text).quotedContext) return "edit_context_unsupported";
  return null;
}

/** Deliberately separate from Composer drafts, attachments and waiting input. */
export function MessageEditingProvider({ chatId, busy, enabled, historyVersion, lastMessage, refreshHistory, onBegin, children }: {
  chatId: string | null;
  historyVersion: number;
  lastMessage?: UIMessage;
  refreshHistory: () => void;
  busy: boolean;
  enabled: boolean;
  onBegin?: (messageId: string) => void;
  children: ReactNode;
}) {
  const { client } = useClient();
  const beginAttempt = useToastAttempt(chatId);
  const { t } = useTranslation();
  const [draft, setDraft] = useState<EditDraft | null>(null);
  const selected = draft?.message ?? null;
  const submitting = useRef<string | null>(null);
  useLayoutEffect(() => {
    setDraft(null);
    return () => { submitting.current = null; };
  }, [chatId, client, enabled]);
  const actions = useMemo<EditActions | null>(() => {
    if (!chatId || !enabled) return null;
    if (busy) return { scope: `websocket:${chatId}`, message: selected };
    const reason = (message: UIMessage): string | null => {
      if (selected) return t("message.editFinishCurrent");
      if (message.role !== "user" || message.source || message.sessionMessage) return t("message.editErrors.edit_special_message");
      if (message.cliApps?.length || message.mcpPresets?.length || message.sessionMentions?.length) return t("message.editErrors.edit_mentions_unsupported");
      if (!hasEditContent(message) || message.deliveryStatus === "sending" || message.deliveryStatus === "failed") return t("message.editErrors.edit_plain_text_only");
      const restriction = textRestriction(message.content);
      return restriction ? t(`message.editErrors.${restriction}`) : null;
    };
    return { scope: `websocket:${chatId}`, message: selected, reason, begin(message) {
      if (reason(message) || submitting.current) return false;
      beginAttempt();
      const turnId = crypto.randomUUID();
      onBegin?.(message.id);
      setDraft({ message, text: message.content, turnId, submitting: false, fieldError: null, sourceChanged: false });
      return true;
    } };
  }, [beginAttempt, busy, chatId, enabled, onBegin, selected, t]);
  const cancel = () => {
    if (submitting.current) return;
    beginAttempt();
    setDraft(null);
  };
  const review = draft?.reviewAfter;
  useLayoutEffect(() => {
    if (!review || historyVersion <= review.version) return;
    const notice = beginAttempt(); // Dismiss the refresh notice even when the transcript is unchanged.
    const previous = review.lastMessage;
    if (previous?.turnId !== lastMessage?.turnId || previous?.role !== lastMessage?.role || previous?.content !== lastMessage?.content) {
      notice.show?.({ tone: "info", message: t("message.editErrors.edit_history_changed") });
    }
    setDraft((current) => current?.reviewAfter === review ? { ...current, reviewAfter: undefined } : current);
  }, [beginAttempt, historyVersion, lastMessage, review, t]);
  const canConfirm = enabled && !busy && draft && !draft.submitting && !review && hasEditContent(draft.message, draft.text);
  const confirm = (sourceMissing: boolean) => {
    const current = draft;
    if (!chatId || !current || submitting.current) return;
    const attempt = beginAttempt();
    if (sourceMissing || current.sourceChanged) {
      attempt.show?.({ tone: "error", message: t("message.editErrors.edit_source_changed") });
      return;
    }
    const restriction = textRestriction(current.text);
    if (restriction) {
      setDraft({ ...current, fieldError: restriction });
      return;
    }
    submitting.current = current.turnId;
    setDraft({ ...current, submitting: true, fieldError: null });
    void client.requestMutation<{ accepted: boolean }>("chat.edit", {
      chat_id: chatId, text: current.text, turn_id: current.turnId,
      source_id: editSourceId(current.message),
    }).then(() => {
      if (submitting.current === current.turnId) setDraft((value) => value?.turnId === current.turnId ? null : value);
    }, (error: unknown) => {
      if (submitting.current !== current.turnId) return;
      const code = error instanceof Error ? error.message : "edit_failed";
      const fieldError = code === "edit_text_too_large" ? code : null;
      const review = code === "edit_session_busy";
      if (!fieldError) attempt.show?.({ tone: review ? "info" : "error",
        message: t(`message.editErrors.${code}`, { defaultValue: t("message.editFailed") }),
      });
      if (review) refreshHistory();
      setDraft((value) => value?.turnId === current.turnId ? {
        ...value, submitting: false, fieldError, sourceChanged: code === "edit_source_changed",
        reviewAfter: review ? { version: historyVersion, lastMessage } : undefined,
      } : value);
    }).finally(() => { if (submitting.current === current.turnId) submitting.current = null; });
  };
  return <Actions.Provider value={actions}><Editor.Provider value={{ draft, confirm: canConfirm ? confirm : undefined, cancel,
    change: (text) => setDraft((current) => current && !submitting.current
      ? { ...current, text, fieldError: null }
      : current),
  }}>{children}</Editor.Provider></Actions.Provider>;
}

export function editSourceId(message: UIMessage): string {
  return message.inputId || (message.turnId ? `user:${message.turnId}` : message.id);
}

export function messageEditorSlots(sourceMissing = false) {
  return {
    input: <EditInput sourceMissing={sourceMissing} />,
    actions: <EditActionsRow sourceMissing={sourceMissing} />,
  };
}

function EditInput({ sourceMissing }: { sourceMissing: boolean }) {
  const editing = useContext(Editor);
  const { t } = useTranslation();
  const input = useRef<HTMLTextAreaElement>(null);
  const id = editing?.draft?.message.id;
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, [id]);
  if (!editing?.draft) return null;
  const { draft, change, cancel, confirm } = editing;
  return <div className="relative min-w-[1ch] [text-autospace:no-autospace]">
      {/* Let literal text size the bubble, including an empty trailing line. */}
      <div aria-hidden className="invisible">{draft.text + "\u200b"}</div>
      <textarea ref={input} aria-label={t("message.editMessage")} value={draft.text}
        aria-describedby={`edit-feedback-${draft.turnId}`} aria-invalid={!!draft.fieldError}
        disabled={draft.submitting}
        onChange={(event) => change(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            cancel();
            return;
          }
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.stopPropagation();
            confirm?.(sourceMissing);
          }
        }}
        className="absolute inset-0 block h-full w-full resize-none overflow-hidden whitespace-pre-wrap border-0 bg-transparent p-0 [font:inherit] text-inherit outline-none [overflow-wrap:anywhere]" />
  </div>;
}

function actionWithShortcut(label: string, shortcut: string) {
  return <span className="flex items-center justify-between gap-4">
    <span>{label}</span><kbd className="whitespace-nowrap font-sans text-muted-foreground">{shortcut}</kbd>
  </span>;
}

function EditActionsRow({ sourceMissing }: { sourceMissing: boolean }) {
  const editing = useContext(Editor);
  const { t } = useTranslation();
  if (!editing?.draft) return null;
  const { draft, cancel, confirm } = editing;
  const error = draft.fieldError && t(`message.editErrors.${draft.fieldError}`);
  const pending = draft.submitting;
  const resend = t("message.confirmEditResend");
  const hint = t("message.editReplaceHint");
  const feedbackId = `edit-feedback-${draft.turnId}`;
  return <div className="flex max-w-full flex-col items-end gap-1">
    <AnimatedPresencePanel open={Boolean(error)}>
      {error ? <p id={feedbackId} role="alert" className="text-right text-xs text-destructive">{error}</p> : null}
    </AnimatedPresencePanel>
    <div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
      <p id={error ? undefined : feedbackId} className="select-none text-right text-caption leading-snug text-muted-foreground">
        {hint}
      </p>
      <div className="flex shrink-0 items-center justify-end gap-1">
        <HoverHint align="end" content={actionWithShortcut(resend, isApplePlatform() ? "⌘ Enter" : "Ctrl+Enter")}>
          <Button type="button" variant="icon" size="icon" className="touch-target h-7 w-7" onClick={() => confirm?.(sourceMissing)}
            aria-label={resend} aria-describedby={feedbackId} aria-busy={pending || undefined} aria-keyshortcuts="Control+Enter Meta+Enter"
            disabled={!confirm}>
            <BlurMorph contentKey={pending ? "pending" : "idle"} variant="icon">
              {pending ? <LoadingRing className="h-4 w-4" /> : <Check className="h-4 w-4" aria-hidden />}
            </BlurMorph>
          </Button>
        </HoverHint>
        <HoverHint content={actionWithShortcut(t("common.cancel"), "Esc")} align="end">
          <Button type="button" variant="icon" size="icon" className="touch-target h-7 w-7 text-muted-foreground" aria-label={t("common.cancel")} aria-keyshortcuts="Escape" disabled={draft.submitting} onClick={cancel}>
            <X className="h-4 w-4" aria-hidden />
          </Button>
        </HoverHint>
      </div>
    </div>
  </div>;
}
