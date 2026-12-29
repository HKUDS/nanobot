import { fetchWebuiThread } from "./api";
import type { NanobotClient } from "./nanobot-client";
import type { WebuiThreadPersistedPayload } from "./types";
interface LatestThreadRequest {
  cached: WebuiThreadPersistedPayload | undefined; controller: AbortController;
  promise: Promise<WebuiThreadPersistedPayload | null>; consumers: number; settled: boolean; shareable: boolean;
}
const requestsByClient = new WeakMap<NanobotClient, Map<string, LatestThreadRequest>>();
const INVALIDATED_THREAD_READ = Symbol("invalidated thread read");
const abortedRequest = () => new DOMException("The request was aborted", "AbortError");
export function fetchLatestWebuiThread(
  client: NanobotClient, token: string, key: string, chatId: string | null, signal?: AbortSignal,
): Promise<WebuiThreadPersistedPayload | null> {
  if (signal?.aborted) return Promise.reject(abortedRequest());
  const requests = requestsByClient.get(client) ?? new Map<string, LatestThreadRequest>();
  requestsByClient.set(client, requests);
  const requestKey = JSON.stringify([token, key]);
  const cached = client.threadCache.get(key);
  let request = requests.get(requestKey);
  if (!request || !request.shareable || request.controller.signal.aborted || request.cached !== cached) {
    const controller = new AbortController();
    const current: LatestThreadRequest = {
      cached, controller, consumers: 0, settled: false, shareable: client.status === "open",
      promise: fetchWebuiThread(token, key, {
        limit: 40, direction: "latest", signal: controller.signal, revision: cached?.revision, cached,
      }),
    };
    requests.set(requestKey, request = current);
    const ownsChat = (id: string) => chatId === null ? client.sessionKeyForChat(id) === key : id === chatId;
    const unsubs = [
      client.onStatus(status => { if (status !== "open") current.shareable = false; }),
      client.onSessionUpdate((id, scope) => {
        if (scope !== "metadata" && scope !== "subagents" && ownsChat(id)) controller.abort(INVALIDATED_THREAD_READ);
      }),
      client.onRunCompletion(id => { if (ownsChat(id)) controller.abort(INVALIDATED_THREAD_READ); }),
    ];
    const finish = () => {
      if (current.settled) return;
      current.settled = true;
      unsubs.forEach(u => u());
      controller.signal.removeEventListener("abort", finish);
      if (requests.get(requestKey) === current) requests.delete(requestKey);
    };
    controller.signal.addEventListener("abort", finish, { once: true });
    void current.promise.then(finish, finish);
  }
  const current = request;
  return new Promise((resolve, reject) => {
    current.consumers += 1;
    let active = true;
    const release = () => {
      if (!active) return;
      active = false;
      signal?.removeEventListener("abort", abort);
      current.controller.signal.removeEventListener("abort", abort);
      if (--current.consumers === 0 && !current.settled) current.controller.abort();
    };
    const abort = () => {
      release();
      if (current.controller.signal.reason === INVALIDATED_THREAD_READ) {
        resolve(Promise.resolve().then(() => fetchLatestWebuiThread(client, token, key, chatId, signal)));
      } else reject(abortedRequest());
    };
    const settle = (fn: () => void) => { if (active) { release(); fn(); } };
    signal?.addEventListener("abort", abort, { once: true });
    current.controller.signal.addEventListener("abort", abort, { once: true });
    void current.promise.then(body => settle(() => resolve(body)), (error: unknown) => settle(() => reject(error)));
  });
}
