import type { NanobotClient, StreamError } from "@/lib/nanobot-client";
import { clearThreadProjectionActivity, finalizeStreamedTurn, resetThreadProjectionCursor } from "@/lib/thread-event-projection";
import type { ThreadTranscript } from "@/lib/thread-transcript";
import type { UIMediaAttachment, UIMessage } from "@/lib/types";
import { formatQuotedUserMessage } from "@/lib/user-message-quote";
import type { SendAttachment, SendOptions } from "@/application/composer/message";

export function createSendingMessage(content: string, images?: SendAttachment[], options?: SendOptions) {
  const turnId = crypto.randomUUID();
  return {
    id: crypto.randomUUID(),
    inputId: `user:${turnId}`,
    role: "user",
    content: options?.quotedContext ? formatQuotedUserMessage(content, options.quotedContext) : content,
    turnId,
    turnPhase: "user",
    turnSeq: 0,
    deliveryStatus: "sending",
    createdAt: Date.now(),
    ...(images?.length ? { media: images.map(({ preview }) => (
      preview.kind === "video" && preview.url?.startsWith("data:")
        ? { kind: preview.kind, name: preview.name }
        : preview
    )) } : {}),
    ...(options?.cliApps?.length ? { cliApps: options.cliApps } : {}),
    ...(options?.mcpPresets?.length ? { mcpPresets: options.mcpPresets } : {}),
    ...(options?.sessionMentions?.length ? { sessionMentions: options.sessionMentions } : {}),
  } satisfies UIMessage;
}

type SendingMessage = ReturnType<typeof createSendingMessage>;
type Rejection = Exclude<StreamError, { kind: "model_request_failed" }>;
export type DeliveryClient = Pick<NanobotClient, "sendMessage" | "sendAttachments" | "sendUserShellCommand">;

export interface SubmittedTurn {
  delivery?: Promise<void>;
  turnId: string;
  sideChannel: boolean;
}

export function deliver(client: DeliveryClient, chatId: string, { content, turnId }: SendingMessage,
  images: SendAttachment[] | undefined, options: SendOptions): SubmittedTurn | null {
  const { sideChannel = false, continueActiveTurn, ...wire } = options;
  delete wire.quotedContext;
  delete wire.finalizeActiveTurn;
  const command = { ...wire, turnId, ...(sideChannel || continueActiveTurn ? { startsNewRun: false } : {}) };
  const delivery = options.userShell
    ? client.sendUserShellCommand(chatId, content, command)
    : images?.length ? client.sendAttachments(chatId, content, images.map((image) => image.media), command) : undefined;
  if (!delivery && client.sendMessage(chatId, content, undefined, command) === false) return null;
  void delivery?.catch(() => {});
  return { turnId, sideChannel, delivery };
}

/** Only the unacknowledged index is local. Delivery facts and side-channel ownership live in the transcript. */
export class TurnDelivery {
  private readonly sending = new Set<string>();

  constructor(private readonly owner: ThreadTranscript) {
    for (const row of owner.messages) {
      if (row.role === "user" && row.deliveryStatus === "sending" && row.turnId) this.sending.add(row.turnId);
    }
  }

  stage(input: SendingMessage, { sideChannel, continueActiveTurn, finalizeActiveTurn }: SendOptions) {
    const owner = this.owner;
    if (sideChannel) owner.sideChannelTurnIds.add(input.turnId);
    let projection = owner.projection;
    if ((!sideChannel && !continueActiveTurn) || finalizeActiveTurn) projection = resetThreadProjectionCursor(projection);
    else if (continueActiveTurn) projection = clearThreadProjectionActivity(projection);
    const base = finalizeActiveTurn ? finalizeStreamedTurn(owner.messages) : owner.messages;
    owner.projection = { ...projection, messages: [...base, input] };
    owner.registerInput(input);
    this.sending.add(input.turnId);
  }

  acknowledge(turnId: string, media?: UIMediaAttachment[]) {
    const sent = this.sending.delete(turnId);
    if (!sent && !media?.length) return;
    const owner = this.owner;
    let next: UIMessage[] | undefined;
    for (let i = owner.messages.length - 1; i >= 0; i--) {
      const row = owner.messages[i];
      if (row.role !== "user" || row.turnId !== turnId) continue;
      const accepted = sent && row.deliveryStatus === "sending";
      if (!accepted && !media?.length) continue;
      next ??= owner.messages.slice();
      next[i] = { ...row, ...(accepted ? { deliveryStatus: "accepted" } : {}), ...(media?.length ? { media } : {}) };
    }
    if (next) owner.projection = { ...owner.projection, messages: next };
  }

  /** Recall removes the entire turn; rejection retains only the retryable prompt. */
  withdraw(turnId: string, error?: Rejection): boolean {
    const owner = this.owner;
    this.sending.delete(turnId);
    owner.sideChannelTurnIds.delete(turnId);
    const projection = owner.projection;
    const removed = owner.messages.filter((row) => row.turnId === turnId);
    if (!removed.length) return false;
    const ids = new Set(removed.map((row) => row.id));
    const segments = new Set(removed.map((row) => row.activitySegmentId));
    const closedAssistantIds = new Set(projection.closedAssistantIds);
    for (const id of ids) closedAssistantIds.delete(id);
    const messages = owner.messages.flatMap<UIMessage>((row) => {
      if (row.turnId !== turnId) return [row];
      if (!error || row.role !== "user") return [];
      return [{ ...row, deliveryStatus: "failed", deliveryErrorKind: error.kind,
        deliveryErrorDetail: error.kind === "turn_rejected" ? error.detail : undefined }];
    });
    const { activeAssistantId, activitySegmentId, fileEditSegmentId } = projection;
    owner.projection = {
      ...projection, messages, closedAssistantIds,
      activeAssistantId: activeAssistantId && ids.has(activeAssistantId) ? null : activeAssistantId,
      activitySegmentId: activitySegmentId && segments.has(activitySegmentId) ? null : activitySegmentId,
      fileEditSegmentId: fileEditSegmentId && segments.has(fileEditSegmentId) ? null : fileEditSegmentId,
    };
    owner.rejectTurn(turnId);
    return true;
  }
}
