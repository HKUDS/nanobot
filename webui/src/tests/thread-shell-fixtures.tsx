import { act, cleanup, screen } from "@testing-library/react";
import { type ReactNode } from "react";
import { expect, vi } from "vitest";

import { preloadThreadShellSubtrees } from "@/components/thread/ThreadShell";
import i18n from "@/i18n";
import { clearStoredComposerDrafts } from "@/lib/composer-draft";
import type { CanonicalRunSnapshot, StreamError } from "@/lib/nanobot-client";
import { createSessionCatalog } from "@/lib/session-catalog";
import { ClientProvider } from "@/providers/ClientProvider";
import type { ConnectionStatus } from "@/lib/types";
import { createStreamClient } from "./stream-client";

export async function findSideActions(text: string): Promise<HTMLElement> {
  const message = await screen.findByText(text);
  const block = message.closest<HTMLElement>("[data-thread-display-unit]")!;
  const actions = block.querySelector<HTMLElement>("[data-message-side-actions]");
  expect(actions).not.toBeNull();
  return actions!;
}

export function makeClient() {
  const { client: lifecycle, receive } = createStreamClient();
  const errorHandlers = new Set<(err: StreamError) => void>();
  const statusHandlers = new Set<(status: ConnectionStatus) => void>();
  const sessionUpdateHandlers = new Set<(chatId: string, scope?: string) => void>();
  let status: ConnectionStatus = "open";
  const sendMessage = vi.fn(lifecycle.sendMessage.bind(lifecycle));
  const canReconcileCanonicalCompletion = vi.fn(lifecycle.canReconcileCanonicalCompletion.bind(lifecycle));
  const reconcileCanonicalCompletion = vi.fn((
    chatId: string,
    expectedRunGeneration: number,
    completedTurnIds: readonly string[],
    snapshot?: CanonicalRunSnapshot,
  ) => {
    if (!canReconcileCanonicalCompletion(
      chatId,
      expectedRunGeneration,
      completedTurnIds,
      snapshot,
    )) {
      return false;
    }
    return lifecycle.reconcileCanonicalCompletion(chatId, expectedRunGeneration, completedTurnIds, snapshot);
  });
  const client = {
    get status() {
      return status;
    },
    defaultChatId: null as string | null,
    preferenceScope: lifecycle.preferenceScope,
    markRead: vi.fn(),
    threadCache: lifecycle.threadCache,
    onStatus: (handler: (nextStatus: ConnectionStatus) => void) => {
      statusHandlers.add(handler);
      handler(status);
      return () => {
        statusHandlers.delete(handler);
      };
    },
    subagentTasks: lifecycle.subagentTasks,
    runStore: lifecycle.runStore,
    stops: lifecycle.stops,
    clearGoalState: lifecycle.clearGoalState.bind(lifecycle),
    onRunStatus: lifecycle.onRunStatus.bind(lifecycle),
    onRunCompletion: lifecycle.onRunCompletion.bind(lifecycle),
    onRuntimeModelUpdate: () => () => {},
    getRunState: lifecycle.getRunState.bind(lifecycle),
    restorePendingRun: lifecycle.restorePendingRun.bind(lifecycle),
    getRunTurnId: lifecycle.getRunTurnId.bind(lifecycle),
    isRunCompleted: lifecycle.isRunCompleted.bind(lifecycle),
    finishRunLocally: vi.fn(lifecycle.finishRunLocally.bind(lifecycle)),
    hasUnsettledRun: lifecycle.hasUnsettledRun.bind(lifecycle),
    getRunGeneration: lifecycle.getRunGeneration.bind(lifecycle),
    canReconcileCanonicalCompletion,
    reconcileCanonicalCompletion,
    settleCompletedRunLifecycle: vi.fn(lifecycle.settleCompletedRunLifecycle.bind(lifecycle)),
    fenceCanonicalCompletedTurns: lifecycle.fenceCanonicalCompletedTurns.bind(lifecycle),
    getGoalState: lifecycle.getGoalState.bind(lifecycle),
    onTranscript: lifecycle.onTranscript.bind(lifecycle),
    onChat: lifecycle.onChat.bind(lifecycle),
    onError: (handler: (err: StreamError) => void) => {
      errorHandlers.add(handler);
      return () => {
        errorHandlers.delete(handler);
      };
    },
    requestMutation: vi.fn(),
    onSessionsChanged: () => () => {},
    onReady: () => () => {},
    onSessionReadState: () => () => {},
    onSessionUpdate: (handler: (chatId: string, scope?: string) => void) => {
      sessionUpdateHandlers.add(handler);
      return () => {
        sessionUpdateHandlers.delete(handler);
      };
    },
    _emitError(err: StreamError) {
      if (err.chatId && err.turnId) receive({
        event: "error", chat_id: err.chatId, turn_id: err.turnId, detail: err.kind,
      });
      for (const h of errorHandlers) h(err);
    },
    _emitStatus(nextStatus: ConnectionStatus) {
      status = nextStatus;
      for (const h of statusHandlers) h(status);
    },
    _emitChat(_chatId: string, ev: import("@/lib/types").InboundEvent) { receive(ev); },
    _emitSessionUpdate(chatId: string, scope?: string) {
      for (const h of sessionUpdateHandlers) h(chatId, scope);
    },
    sendMessage,
    sendSystemCommand: vi.fn().mockImplementation(async (_chatId: string, command: string) => command.startsWith("/model ")
      ? { command_result: { command: "/model", switched_preset: command.slice(7) } }
      : undefined),
    newChat: vi.fn(),
    forkChat: vi.fn(),
    attach: vi.fn(),
    connect: vi.fn(),
    close: vi.fn(),
    updateUrl: vi.fn(),
  };
  return Object.assign(client, { sessionCatalog: createSessionCatalog(client) });
}

export function wrap(
  client: ReturnType<typeof makeClient>,
  children: ReactNode,
  modelName?: string | null,
  token = "tok",
  webuiCapabilities: string[] = [],
) {
  return (
    <ClientProvider
      client={client as unknown as import("@/lib/nanobot-client").NanobotClient}
      token={token}
      modelName={modelName ?? null}
      webuiCapabilities={webuiCapabilities}
    >
      {children}
    </ClientProvider>
  );
}

export function expectSendMessageWithTurn(
  client: ReturnType<typeof makeClient>,
  chatId: string,
  content: string,
) {
  expect(client.sendMessage).toHaveBeenCalledWith(
    chatId,
    content,
    undefined,
    expect.objectContaining({ turnId: expect.any(String) }),
  );
}

export function session(chatId: string, modelPreset?: string | null) {
  return {
    key: `websocket:${chatId}`,
    channel: "websocket" as const,
    chatId,
    createdAt: null,
    updatedAt: null,
    preview: "",
    modelPreset,
  };
}

export async function resetThreadSubtest() {
  cleanup();
  await act(async () => {});
  clearStoredComposerDrafts();
  localStorage.clear();
  await i18n.changeLanguage("en");
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({}),
    }),
  );
}

export async function setupThreadShell() {
  await preloadThreadShellSubtrees();
  clearStoredComposerDrafts();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({}),
    }),
  );
}
