import { ChatCreationCancelledError } from "../../../../packages/client-core/gateway-requests";
import type { ComposerDraft, ComposerDraftStore } from "@/lib/composer-draft";
import type { SessionModelOptions, WorkspaceScopePayload } from "@/lib/types";
import { consumeDraft } from "./draft";
import type { Message, SendAttachment, SendOptions } from "./message";

export interface FirstMessageOptions {
  onCreateChat?: (
    workspaceScope?: WorkspaceScopePayload | null,
    initialMessage?: string,
    modelPreset?: string | null,
    onAssigned?: (chatId: string) => void,
  ) => Promise<string | null>;
  pendingFirstMessage?: (Message & { id: string; chatId: string; finish?: (accepted: boolean) => void }) | null;
  onPendingFirstMessageConsumed?: (id: string) => void;
}

type Submission = { delivery?: Promise<void> } & (
  { turnId: string; sideChannel: boolean } | { sideChannel: true }
);

interface OpeningMessage<P> extends Message {
  draftKey: string;
  draft?: ComposerDraft;
  prompt?: P;
  finish: (accepted: boolean) => void;
}

export interface OpeningState<P> {
  openingMessage: OpeningMessage<P> | null;
  landingChatId: string | null;
  pendingFirstTargetChatId: string | null;
}

interface OpeningRequest<P> extends Message {
  draftKey: string;
  persistDraft: boolean;
  prompt?: P;
  workspaceScope: WorkspaceScopePayload | null;
  modelPreset: string | null;
  create: FirstMessageOptions["onCreateChat"];
  moveOptions: (key: string, options?: SessionModelOptions) => void;
  transition: (enter: () => void) => void;
  finishTransition: () => void;
}

export const idle = { openingMessage: null, landingChatId: null, pendingFirstTargetChatId: null };

// Assignment makes the preview visible; creation authorizes delivery. Neither can
// dispatch until the stream for that exact chat is mounted.
export class FirstMessageDelivery<P> {
  private state: OpeningState<P> = idle;
  private attempt: OpeningMessage<P> | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private consumed: string | null = null;

  constructor(
    private readonly store: ComposerDraftStore,
    private readonly changed?: (state: OpeningState<P>) => void,
  ) {}

  getSnapshot = () => this.state;

  private publish(state: OpeningState<P>) {
    this.state = state;
    this.changed?.(state);
  }

  cancel = () => {
    if (!this.attempt) return;
    clearTimeout(this.timer);
    this.attempt.finish(false);
    this.attempt = null;
    this.publish(idle);
  };

  open(request: OpeningRequest<P>): Promise<boolean> {
    if (this.attempt) return Promise.resolve(false);
    const { content, images, options, prompt, draftKey, persistDraft } = request;
    return new Promise<boolean>((finish, reject) => {
      const pending = { content, images, options, prompt, draftKey, draft: this.store.get(draftKey, persistDraft), finish };
      this.attempt = pending;
      const assign = (landingChatId: string) => {
        if (this.attempt === pending) this.publish({ ...this.state, landingChatId });
      };
      const enter = async () => {
        if (this.attempt !== pending || this.state.openingMessage) return;
        clearTimeout(this.timer);
        this.publish({ ...idle, openingMessage: pending });
        if (this.attempt !== pending) return;
        try {
          const id = await request.create?.(
            request.workspaceScope, prompt ? content : undefined, request.modelPreset, prompt ? assign : undefined,
          );
          if (this.attempt !== pending) return;
          if (!id) return this.cancel();
          request.moveOptions(`websocket:${id}`, options?.modelOptions);
          this.publish({ ...this.state, pendingFirstTargetChatId: id });
        } catch (error) {
          if (this.attempt !== pending) return;
          if (!(error instanceof ChatCreationCancelledError)) reject(error);
          this.cancel();
        }
      };
      // A superseded view transition may never call enter. Release only this attempt.
      this.timer = setTimeout(() => {
        if (this.attempt !== pending) return;
        request.finishTransition();
        if (this.attempt === pending && !this.state.openingMessage) this.cancel();
      }, 100);
      request.transition(enter);
    });
  }

  land(chatId: string, send: (message: OpeningMessage<P>) => Submission | null) {
    const pending = this.state.openingMessage;
    if (!pending || this.state.pendingFirstTargetChatId !== chatId) return;
    this.attempt = null;
    this.publish({ ...this.state, openingMessage: null, pendingFirstTargetChatId: null });
    const submitted = send(pending);
    if (submitted) consumeDraft(this.store, pending.draftKey, pending.draft);
    if (submitted?.delivery) void submitted.delivery.then(() => pending.finish(true), () => pending.finish(false));
    else pending.finish(!!submitted);
  }

  consume(chatId: string, pending: FirstMessageOptions["pendingFirstMessage"], send: (message: Message) => Submission | null) {
    if (pending?.chatId !== chatId || pending.id === this.consumed || !send(pending)) return;
    this.consumed = pending.id;
    return pending.id;
  }
}

export function scopedOptions(options: SendOptions | undefined, scope: WorkspaceScopePayload | null, modelOptions?: SessionModelOptions) {
  if (!scope && !modelOptions) return options;
  return { ...options, ...(scope ? { workspaceScope: scope } : {}), ...(modelOptions ? { modelOptions } : {}) };
}

export type WatchAttachmentDelivery = (
  chatId: string,
  turnId: string,
  delivery: Promise<void>,
  payload: Message & { images: SendAttachment[]; outgoingDraft?: ComposerDraft },
) => void;

// New turns update viewport ownership. Interjections and side channels do not.
// Uploads are handed off immediately; other sends wait for delivery before clearing.
export function trackSubmission(
  chatId: string | null,
  submitted: Submission | null,
  message: Message,
  outgoingDraft: ComposerDraft | undefined,
  record: (chatId: string, turnId: string) => void,
  watch: WatchAttachmentDelivery,
) {
  if (!submitted) return false;
  if (chatId && !submitted.sideChannel && !message.options?.continueActiveTurn) record(chatId, submitted.turnId);
  if (chatId && submitted.delivery && message.images?.length && "turnId" in submitted) {
    watch(chatId, submitted.turnId, submitted.delivery, { ...message, images: message.images, outgoingDraft });
    return true;
  }
  return submitted.delivery ?? true;
}
