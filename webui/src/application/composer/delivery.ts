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

interface OpeningRequest<P> extends Omit<OpeningMessage<P>, "finish" | "draft"> {
  persistDraft: boolean;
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
  private transition?: { message: OpeningMessage<P>; timer: ReturnType<typeof setTimeout> };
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
    const pending = this.transition?.message ?? this.state.openingMessage;
    if (!pending) return;
    clearTimeout(this.transition?.timer);
    this.transition = undefined;
    pending.finish(false);
    this.publish(idle);
  };

  open({ transition, finishTransition, create, workspaceScope, modelPreset, moveOptions, persistDraft, ...message }: OpeningRequest<P>) {
    if (this.transition || this.state.openingMessage) return Promise.resolve(false);
    return new Promise<boolean>((finish, reject) => {
      const pending = { ...message, draft: this.store.get(message.draftKey, persistDraft), finish };
      // Superseding a transition can skip entry entirely. Finishing it may also
      // enter synchronously, so only cancel if this same message is still staged.
      const timer = setTimeout(() => {
        finishTransition();
        if (this.transition?.message === pending) this.cancel();
      }, 100);
      this.transition = { message: pending, timer };
      const current = () => this.state.openingMessage === pending;
      const assign = (landingChatId: string) => {
        if (current()) this.publish({ ...this.state, landingChatId });
      };
      transition(async () => {
        if (this.transition?.message !== pending) return;
        clearTimeout(timer);
        this.transition = undefined;
        this.publish({ ...idle, openingMessage: pending });
        if (!current()) return;
        try {
          const id = await create?.(workspaceScope, message.prompt ? message.content : undefined, modelPreset, message.prompt ? assign : undefined);
          if (!current()) return;
          if (!id) return this.cancel();
          moveOptions(`websocket:${id}`, message.options?.modelOptions);
          if (current()) this.publish({ ...this.state, pendingFirstTargetChatId: id });
        } catch (error) {
          if (!current()) return;
          if (!(error instanceof ChatCreationCancelledError)) reject(error);
          this.cancel();
        }
      });
    });
  }

  land(chatId: string, send: (message: OpeningMessage<P>) => Submission | null) {
    const pending = this.state.openingMessage;
    if (!pending || this.state.pendingFirstTargetChatId !== chatId) return;
    this.publish({ ...idle, landingChatId: this.state.landingChatId });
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

// A retry uses the same turn ownership rule but watchUpload already owns it.
export function recordNewTurn(chatId: string | null, sent: Submission | null, options: SendOptions | undefined,
  record: (chatId: string, turnId: string) => void) {
  if (chatId && sent && !sent.sideChannel && !options?.continueActiveTurn) record(chatId, sent.turnId);
}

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
  recordNewTurn(chatId, submitted, message.options, record);
  if (chatId && submitted.delivery && message.images?.length && "turnId" in submitted) {
    watch(chatId, submitted.turnId, submitted.delivery, { ...message, images: message.images, outgoingDraft });
    return true;
  }
  return submitted.delivery ?? true;
}
