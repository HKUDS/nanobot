import type { ClientRunLedger, RunEffect } from "./client-run-ledger";
import type { GatewayConnection } from "./gateway-connection";
import type { WorkspaceScopePayload } from "./sessions";

export function commandParts(content: string) {
  const [head, argument] = content.trim().split(/\s+/, 2);
  return { name: head.replace(/@[A-Za-z0-9_]+$/, "").toLowerCase(), hasArgs: Boolean(argument) };
}

/** Only the routing fields affect delivery. Send the host's full envelope unchanged. */
export interface ChatMessage {
  type: "message";
  chat_id: string;
  content: string;
  turn_id?: string;
  user_shell?: true;
}

type Pending = { chatId: string; turnId?: string; data: string };
type Turn = { chatId: string; turnId: string };
interface OutboxHost {
  fits(data: string): boolean;
  effects(effects: readonly RunEffect[]): void;
  submitted?(message: ChatMessage, ownsRun: boolean): void;
  tooBig(chatId?: string, turnId?: string, submitted?: boolean): void;
}

/** One ordered queue per client. A successful write leaves it permanently, even if the ACK is lost. */
export class GatewayOutbox {
  private readonly pending = new Set<Pending>();
  private lastMessage: Turn | null = null;

  constructor(
    private readonly connection: Pick<GatewayConnection, "writableSession" | "intentionallyClosed" | "send">,
    private readonly runs: ClientRunLedger,
    private readonly host: OutboxHost,
  ) {}

  send<T extends ChatMessage>(message: T, role: "candidate-owner" | "supplement" | "system" = "candidate-owner"): boolean {
    const { chat_id: chatId, turn_id: turnId, content } = message;
    const liveOnly = message.user_shell || (content.trimStart().startsWith("/") && commandParts(content).name === "/stop");
    const session = this.connection.writableSession;
    if (this.connection.intentionallyClosed || (liveOnly && !session)) return false;
    const data = JSON.stringify(message);
    if (!this.host.fits(data)) {
      this.host.tooBig(chatId, turnId);
      return false;
    }
    this.host.submitted?.(message, role === "candidate-owner");
    const frame = { chatId, turnId, data };
    // Reserve the position before submit publishes to observers that may send again.
    const immediate = session && !this.pending.size;
    if (!liveOnly) this.pending.add(frame);
    if (turnId && role !== "system") {
      this.host.effects(this.runs.transition({ kind: "submit", chatId, turnId, role }));
    }
    if (liveOnly) {
      // A stop sent on a replacement connection could cancel a different turn.
      if (this.connection.writableSession === session && this.write(frame)) return true;
      if (turnId && role !== "system") this.host.effects(this.runs.transition({ kind: "reject", chatId, turnId }));
      return false;
    }
    if (immediate) this.flush(frame);
    return true;
  }

  setWorkspaceScope(chatId: string, scope: WorkspaceScopePayload) {
    if (this.connection.intentionallyClosed) return;
    const data = JSON.stringify({ type: "set_workspace_scope", chat_id: chatId, workspace_scope: scope });
    const frame = { chatId, data };
    this.pending.add(frame);
    if (this.pending.size === 1 && this.connection.writableSession) this.flush();
  }

  opened() { this.flush(); }

  private flush(checked?: Pending) {
    for (const frame of this.pending) {
      if (!this.connection.writableSession) break;
      // The new connection may have negotiated a lower limit.
      if (frame !== checked && !this.host.fits(frame.data)) {
        this.pending.delete(frame);
        const { chatId, turnId } = frame;
        if (turnId) this.reject({ chatId, turnId });
        this.host.tooBig(chatId, turnId, true);
        continue;
      }
      if (!this.write(frame)) break;
      this.pending.delete(frame);
    }
  }

  private write({ data, chatId, turnId }: Pending): boolean {
    if (!this.connection.send(data)) return false;
    const ref = turnId ? { chatId, turnId } : null;
    this.lastMessage = ref && this.runs.hasPendingSend(ref) ? ref : null;
    if (this.lastMessage) this.host.effects(this.runs.transition({ kind: "written", ...this.lastMessage }));
    return true;
  }

  /** An intervening write rules out attributing a 1009 close to the previous message. */
  otherWritten() { this.lastMessage = null; }

  discard(chatId: string, turnId?: string) {
    for (const frame of this.pending) {
      if (frame.chatId === chatId && (turnId === undefined || frame.turnId === turnId)) this.pending.delete(frame);
    }
    if (turnId === undefined && this.lastMessage?.chatId === chatId) this.lastMessage = null;
  }

  private reject(ref: Turn) {
    if (this.runs.hasPendingSend(ref)) this.host.effects(this.runs.transition({ kind: "reject", ...ref }));
  }

  disconnected(code?: number) {
    if (code === 1009) {
      const rejected = this.runs.soleSentTurn(this.lastMessage);
      if (rejected) this.reject(rejected);
      this.host.tooBig(rejected?.chatId, rejected?.turnId, true);
    }
    this.lastMessage = null;
    if (this.connection.intentionallyClosed) {
      for (const { chatId, turnId } of this.pending) if (turnId) this.reject({ chatId, turnId });
      this.pending.clear();
    }
    this.host.effects(this.runs.transition({ kind: "transport-lost" }));
  }
}
