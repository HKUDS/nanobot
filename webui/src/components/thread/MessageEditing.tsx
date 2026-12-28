import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { AnimatedPresencePanel, BlurMorph } from "@/components/ui/motion-primitives";
import { Check, X } from "@/icons";
import { useTranslation } from "react-i18next";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, compactAlert,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { HoverHint } from "@/components/ui/hover-hint";
import { useClient } from "@/providers/ClientProvider";
import { hasUnsupportedEditMention } from "@/lib/mention-syntax";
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
  draft: EditDraft;
  feedbackId: string;
  change: (text: string) => void;
  cancel: () => void;
  confirm?: (sourceMissing: boolean, hasDownstream?: boolean) => void;
}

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
  if (/^\s*[/!]/.test(text)) return "edit_commands_unsupported";
  if (hasUnsupportedEditMention(text)) return "edit_mentions_unsupported";
  if (parseQuotedUserMessage(text).quotedContext) return "edit_context_unsupported";
  return null;
}

function hasDownstreamMessages(messages: readonly UIMessage[] | undefined, target: UIMessage): boolean {
  if (!messages?.length) return false;
  const targetId = editSourceId(target);
  let index = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].id === target.id || editSourceId(messages[i]) === targetId) {
      index = i;
      break;
    }
  }
  if (index === -1) return messages.some((row) => row.kind !== "turn_stopped");
  return messages.slice(index + 1).some((row) => row.kind !== "turn_stopped");
}

export function MessageEditingProvider({ chatId, busy, enabled, historyVersion, lastMessage, messages, refreshHistory, onBegin, children }: {
  chatId: string | null;
  historyVersion: number;
  lastMessage?: UIMessage;
  messages?: readonly UIMessage[];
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
  const [confirmDialog, setConfirmDialog] = useState<{ turnId: string; sourceMissing: boolean } | null>(null);
  const selected = draft?.message ?? null;
  const submitting = useRef<string | null>(null);
  useLayoutEffect(() => {
    setDraft(null);
    setConfirmDialog(null);
    return () => { submitting.current = null; };
  }, [chatId, client, enabled]);
  const actions = useMemo<EditActions | null>(() => {
    if (!chatId || !enabled) return null;
    const target = { scope: `websocket:${chatId}`, message: selected };
    if (busy) return target;
    const reason = (message: UIMessage): string | null => {
      if (selected) return t("message.editFinishCurrent");
      if (message.role !== "user" || message.source || message.sessionMessage) return t("message.editErrors.edit_special_message");
      if (message.cliApps?.length || message.mcpPresets?.length || message.sessionMentions?.length) return t("message.editErrors.edit_mentions_unsupported");
      if (!hasEditContent(message) || message.deliveryStatus === "sending" || message.deliveryStatus === "failed") return t("message.editErrors.edit_plain_text_only");
      const restriction = textRestriction(message.content);
      return restriction ? t(`message.editErrors.${restriction}`) : null;
    };
    return { ...target, reason, begin(message) {
      if (reason(message) || submitting.current) return false;
      beginAttempt();
      const turnId = crypto.randomUUID();
      onBegin?.(message.id);
      setConfirmDialog(null);
      setDraft({ message, text: message.content, turnId, submitting: false, fieldError: null, sourceChanged: false });
      return true;
    } };
  }, [beginAttempt, busy, chatId, enabled, onBegin, selected, t]);
  const cancel = () => {
    if (submitting.current) return;
    beginAttempt();
    setConfirmDialog(null);
    setDraft(null);
  };
  const review = draft?.reviewAfter;
  useLayoutEffect(() => {
    if (!review || historyVersion <= review.version) return;
    const notice = beginAttempt();
    const previous = review.lastMessage;
    if (previous?.turnId !== lastMessage?.turnId || previous?.role !== lastMessage?.role || previous?.content !== lastMessage?.content) {
      notice.show?.({ tone: "info", message: t("message.editErrors.edit_history_changed") });
    }
    setDraft((current) => current?.reviewAfter === review ? { ...current, reviewAfter: undefined } : current);
  }, [beginAttempt, historyVersion, lastMessage, review, t]);
  const canConfirm = enabled && !busy && draft && !draft.submitting && !review && hasEditContent(draft.message, draft.text);
  const submitEdit = (sourceMissing: boolean) => {
    if (!chatId || !draft || submitting.current) return;
    const { text, turnId, message } = draft;
    const attempt = beginAttempt();
    if (sourceMissing || draft.sourceChanged) {
      attempt.show?.({ tone: "error", message: t("message.editErrors.edit_source_changed") });
      return;
    }
    const restriction = textRestriction(text);
    if (restriction) return setDraft({ ...draft, fieldError: restriction });

    // Guard both immediate repeat submissions and responses arriving after a switch of client or chat.
    submitting.current = turnId;
    setDraft({ ...draft, submitting: true, fieldError: null });
    const current = () => submitting.current === turnId;
    void client.requestMutation<{ accepted: boolean }>("chat.edit", {
      chat_id: chatId, text, turn_id: turnId, source_id: editSourceId(message),
    }).then(() => {
      if (current()) setDraft(value => value?.turnId === turnId ? null : value);
    }, (error: unknown) => {
      if (!current()) return;
      const code = error instanceof Error ? error.message : "edit_failed";
      const fieldError = code === "edit_text_too_large" ? code : null;
      const review = code === "edit_session_busy";
      if (!fieldError) attempt.show?.({ tone: review ? "info" : "error",
        message: t(`message.editErrors.${code}`, { defaultValue: t("message.editFailed") }),
      });
      if (review) refreshHistory();
      setDraft(value => value?.turnId === turnId ? {
        ...value, submitting: false, fieldError, sourceChanged: code === "edit_source_changed",
        reviewAfter: review ? { version: historyVersion, lastMessage } : undefined,
      } : value);
    }).finally(() => { if (current()) submitting.current = null; });
  };
  const confirm = (sourceMissing: boolean, hasDownstream = false) => {
    if (!chatId || !draft || submitting.current) return;
    const { text, turnId, message } = draft;
    if (sourceMissing || draft.sourceChanged) {
      beginAttempt().show?.({ tone: "error", message: t("message.editErrors.edit_source_changed") });
      return;
    }
    const restriction = textRestriction(text);
    if (restriction) return setDraft({ ...draft, fieldError: restriction });
    if (hasDownstream || hasDownstreamMessages(messages, message)) {
      setConfirmDialog({ turnId, sourceMissing });
      return;
    }
    submitEdit(sourceMissing);
  };
  const confirmOpen = Boolean(confirmDialog && canConfirm && draft?.turnId === confirmDialog.turnId);
  const editor: EditorContext | null = draft && {
    draft, cancel, feedbackId: `edit-feedback-${draft.turnId}`,
    confirm: canConfirm ? confirm : undefined,
    change: text => {
      setConfirmDialog(null);
      setDraft(value => value && !submitting.current ? { ...value, text, fieldError: null } : value);
    },
  };
  return <Actions.Provider value={actions}>
    <Editor.Provider value={editor}>
      {children}
      <AlertDialog open={confirmOpen} onOpenChange={(open) => { if (!open) setConfirmDialog(null); }}>
        <AlertDialogContent className={compactAlert.content}>
          <AlertDialogHeader className={compactAlert.header}>
            <AlertDialogTitle className={compactAlert.title}>{t("message.editConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription className="text-ui">{t("message.editConfirmDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className={compactAlert.footer}>
            <AlertDialogCancel className={compactAlert.cancel}>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className={compactAlert.destructive}
              onClick={() => {
                const pending = confirmDialog;
                setConfirmDialog(null);
                if (pending) submitEdit(pending.sourceMissing);
              }}
            >
              {t("message.confirmEditResend")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Editor.Provider>
  </Actions.Provider>;
}

export function editSourceId(message: UIMessage): string {
  return message.inputId || (message.turnId ? `user:${message.turnId}` : message.id);
}

export function messageEditorSlots(sourceMissing = false, hasDownstream = false) {
  return {
    input: <EditInput sourceMissing={sourceMissing} hasDownstream={hasDownstream} />,
    actions: <EditActionsRow sourceMissing={sourceMissing} hasDownstream={hasDownstream} />,
  };
}

function EditInput({ sourceMissing, hasDownstream }: { sourceMissing: boolean; hasDownstream: boolean }) {
  const editing = useContext(Editor);
  const { t } = useTranslation();
  const input = useRef<HTMLTextAreaElement>(null);
  const id = editing?.draft.message.id;
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, [id]);
  if (!editing) return null;
  const { draft, change, cancel, confirm, feedbackId } = editing;
  return <div className="relative min-w-[1ch] [text-autospace:no-autospace]">
      <div aria-hidden className="invisible">{draft.text + "\u200b"}</div>
      <textarea ref={input} aria-label={t("message.editMessage")} value={draft.text}
        aria-describedby={feedbackId} aria-invalid={!!draft.fieldError}
        disabled={draft.submitting}
        onChange={(event) => change(event.target.value)}
        onKeyDown={(event) => {
          const resend = event.key === "Enter" && (event.metaKey || event.ctrlKey);
          if (event.nativeEvent.isComposing || (!resend && event.key !== "Escape")) return;
          event.preventDefault();
          event.stopPropagation();
          if (resend) confirm?.(sourceMissing, hasDownstream);
          else cancel();
        }}
        className="absolute inset-0 block h-full w-full resize-none overflow-hidden whitespace-pre-wrap border-0 bg-transparent p-0 [font:inherit] text-inherit outline-none [overflow-wrap:anywhere]" />
  </div>;
}

function actionWithShortcut(label: string, shortcut: string) {
  return <span className="flex items-center justify-between gap-4">
    <span>{label}</span><kbd className="whitespace-nowrap font-sans text-muted-foreground">{shortcut}</kbd>
  </span>;
}

function EditActionsRow({ sourceMissing, hasDownstream }: { sourceMissing: boolean; hasDownstream: boolean }) {
  const editing = useContext(Editor);
  const { t } = useTranslation();
  if (!editing) return null;
  const { draft, cancel, confirm, feedbackId } = editing;
  const error = draft.fieldError && t(`message.editErrors.${draft.fieldError}`);
  const pending = draft.submitting;
  const resend = t("message.confirmEditResend");
  const cancelLabel = t("common.cancel");
  return <div className="flex max-w-full flex-col items-end gap-1">
    <AnimatedPresencePanel open={Boolean(error)}>
      {error ? <p id={feedbackId} role="alert" className="text-right text-xs text-destructive">{error}</p> : null}
    </AnimatedPresencePanel>
    <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
      <p id={error ? undefined : feedbackId} className="select-none text-right text-caption leading-snug text-muted-foreground">
        {t("message.editReplaceHint")}
      </p>
      <div className="flex shrink-0 items-center justify-end gap-3">
        <HoverHint align="end" content={actionWithShortcut(resend, isApplePlatform() ? "⌘ Enter" : "Ctrl+Enter")}>
          <Button type="button" variant="icon" size="icon" className="touch-target h-7 w-7" onClick={() => confirm?.(sourceMissing, hasDownstream)}
            aria-label={resend} aria-describedby={feedbackId} aria-busy={pending || undefined} aria-keyshortcuts="Control+Enter Meta+Enter"
            disabled={!confirm}>
            <BlurMorph contentKey={pending ? "pending" : "idle"} variant="icon">
              {pending ? <LoadingRing className="h-4 w-4" /> : <Check className="h-4 w-4" aria-hidden />}
            </BlurMorph>
          </Button>
        </HoverHint>
        <HoverHint content={actionWithShortcut(cancelLabel, "Esc")} align="end">
          <Button type="button" variant="icon" size="icon" className="touch-target h-7 w-7 text-muted-foreground"
            aria-label={cancelLabel} aria-keyshortcuts="Escape" disabled={pending} onClick={cancel}>
            <X className="h-4 w-4" aria-hidden />
          </Button>
        </HoverHint>
      </div>
    </div>
  </div>;
}
