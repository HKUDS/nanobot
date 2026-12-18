import type { GatewayConnection } from "./gateway-connection";
import type { WorkspaceScopePayload } from "./sessions";

type ChatRequest =
  | { type: "new_chat"; workspace_scope?: WorkspaceScopePayload }
  | { type: "new_temporary_chat" }
  | { type: "fork_chat"; source_chat_id: string; before_user_index: number; title?: string };

export type GatewayRequest = (
  | ChatRequest
  | { type: "transcribe_audio"; data_url: string; duration_ms?: number }
  | { type: "webui_request"; action: string; payload: Record<string, unknown> }
) & { request_id: string };

export type GatewayReply =
  | { event: "transcription_result"; request_id: string; text: string }
  | { event: "transcription_error"; request_id?: string; detail?: string; provider?: string }
  | { event: "webui_response"; request_id: string; ok: true; result: unknown }
  | { event: "webui_response"; request_id: string; ok: false; error: { status: number; message: string } };

interface RequestHost {
  /** Generate a fresh, globally unique ID, including across reconnects. */
  requestId(): string;
  schedule(delayMs: number, run: () => void): () => void;
  fits(frame: string): boolean;
  written?(): void;
}

class WebUIMutationError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "WebUIMutationError";
  }
}

export class ChatCreationCancelledError extends Error {
  constructor(message = "chat creation cancelled") {
    super(message);
    this.name = "ChatCreationCancelledError";
  }
}

// Stop confirmation and the two uncached path lookups belong to one connection.
const connectionOnly = new Set(["gateway.stop", "attachment.inspect", "temporary_chat.file_preview"]);
const chatNames = { new_chat: "newChat", new_temporary_chat: "newTemporaryChat", fork_chat: "forkChat" };

interface Pending {
  kind: "chat" | "audio" | "mutation";
  frame: string;
  replayable: boolean;
  sent: boolean;
  cancelTimer: () => void;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** One client's request_id namespace. The pending entry is also the only send queue. */
export class GatewayRequests {
  private readonly pending = new Map<string, Pending>();
  private chatRequestId?: string;

  constructor(
    private readonly connection: Pick<GatewayConnection, "writableSession" | "intentionallyClosed" | "send">,
    private readonly host: RequestHost,
  ) {}

  createChat(frame: ChatRequest, timeoutMs = 5_000): Promise<string> {
    if (this.chatRequestId) return Promise.reject(new Error("newChat already in flight"));
    const name = chatNames[frame.type];
    return this.start({ ...frame, request_id: this.host.requestId() }, timeoutMs, sent =>
      new Error(`${name} timed out${sent ? "; creation outcome is unknown" : " before sending"}`));
  }

  cancelPendingChat(): boolean {
    if (!this.chatRequestId) return false;
    this.finish(this.chatRequestId, new ChatCreationCancelledError());
    return true;
  }

  transcribeAudio(dataUrl: string, options?: { durationMs?: number; timeoutMs?: number }): Promise<string> {
    return this.start({
      type: "transcribe_audio", request_id: this.host.requestId(), data_url: dataUrl, duration_ms: options?.durationMs,
    }, options?.timeoutMs ?? 120_000, () => new Error("transcription timed out"));
  }

  requestMutation<T>(action: string, payload: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
    if (!this.connection.writableSession) {
      return Promise.reject(new WebUIMutationError(503, "WebUI connection is not open"));
    }
    return this.start({ type: "webui_request", request_id: this.host.requestId(), action, payload },
      timeoutMs, () => new WebUIMutationError(504, `WebUI request timed out after ${timeoutMs}ms`));
  }

  private start<T>(request: GatewayRequest, timeoutMs: number, timeout: (sent: boolean) => Error): Promise<T> {
    if (this.connection.intentionallyClosed) return Promise.reject(new Error("socket closed"));
    const id = request.request_id;
    const kind = request.type === "webui_request" ? "mutation" : request.type === "transcribe_audio" ? "audio" : "chat";
    return new Promise<T>((resolve, reject) => {
      let frame: string;
      try {
        frame = JSON.stringify(request);
      } catch {
        reject(new WebUIMutationError(503, "Could not encode WebUI request"));
        return;
      }
      const pending: Pending = {
        kind, frame, sent: false,
        replayable: request.type === "webui_request" && !connectionOnly.has(request.action),
        resolve: value => resolve(value as T), reject,
        cancelTimer: this.host.schedule(timeoutMs, () => {
          if (this.pending.get(id) === pending) this.finish(id, timeout(pending.sent));
        }),
      };
      this.pending.set(id, pending);
      if (kind === "chat") this.chatRequestId = id;
      if (this.connection.writableSession) this.send(id, pending);
    });
  }

  private send(id: string, pending: Pending) {
    if (!this.host.fits(pending.frame)) {
      this.finish(id, pending.kind === "mutation"
        ? new WebUIMutationError(413, "WebUI mutation payload is too large") : new Error("message_too_big"));
      return;
    }
    pending.sent = true;
    if (!this.connection.send(pending.frame)) {
      this.finish(id, pending.kind === "mutation"
        ? new WebUIMutationError(503, "Could not send WebUI request") : new Error(`Could not send ${pending.kind} request`));
      return;
    }
    if (!pending.replayable) pending.frame = ""; // Release audio and connection-local paths immediately.
    this.host.written?.();
  }

  opened() {
    // Open observers may already have submitted work on this very socket.
    for (const [id, pending] of this.pending) {
      if (!pending.sent) this.send(id, pending);
    }
  }

  disconnected(retrying: boolean) {
    for (const [id, pending] of this.pending) {
      if (retrying && pending.replayable) {
        pending.sent = false;
      } else {
        this.finish(id, pending.kind === "mutation"
          ? new WebUIMutationError(503, "Socket closed before WebUI response") : new Error("socket closed"));
      }
    }
  }

  /** Uncorrelated attachments still carry stream metadata for the chat owner. */
  attached(id: string | undefined, chatId: string): boolean {
    if (!id || id !== this.chatRequestId || !this.pending.get(id)?.sent) return false;
    this.finish(id, undefined, chatId);
    return true;
  }

  chatError(id: string, detail: string): boolean {
    if (id !== this.chatRequestId || !this.pending.get(id)?.sent) return false;
    this.finish(id, new Error(detail));
    return true;
  }

  reply(reply: GatewayReply) {
    const id = reply.request_id;
    if (!id) return;
    const pending = this.pending.get(id);
    if (!pending?.sent) return;
    if (reply.event === "webui_response") {
      if (pending.kind !== "mutation") return;
      if (reply.ok) this.finish(id, undefined, reply.result);
      else this.finish(id, new WebUIMutationError(
        Number.isFinite(reply.error?.status) ? reply.error.status : 500,
        reply.error?.message || "WebUI mutation failed",
      ));
    } else if (pending.kind === "audio") {
      if (reply.event === "transcription_result") this.finish(id, undefined, reply.text);
      else this.finish(id, new Error(reply.detail || "error"));
    }
  }

  private finish(id: string, error?: Error, result?: unknown) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (this.chatRequestId === id) this.chatRequestId = undefined;
    pending.cancelTimer();
    if (error) pending.reject(error);
    else pending.resolve(result);
  }
}
