import { expect, mock, test } from "bun:test";
import { ChatCreationCancelledError, GatewayRequests } from "../../packages/client-core/gateway-requests.ts";

function setup() {
  const timers = [], sent = [];
  let sequence = 0;
  const connection = {
    writableSession: Symbol(), intentionallyClosed: false,
    send(raw) { sent.push(JSON.parse(raw)); return true; },
  };
  const requests = new GatewayRequests(connection, {
    requestId: () => String(++sequence),
    fits: () => true,
    schedule(ms, run) {
      const cancel = mock();
      timers.push({ ms, run, cancel });
      return cancel;
    },
  });
  return { requests, timers, sent, connection };
}

test("matching IDs on different clients and responses of the wrong kind never cross-settle", async () => {
  const a = setup(), b = setup();
  const write = a.requests.requestMutation("sessions.archive");
  const chat = b.requests.createChat({ type: "new_chat" });
  const voice = b.requests.transcribeAudio("audio");
  expect(a.sent[0].request_id).toBe(b.sent[0].request_id);
  const response = { event: "webui_response", request_id: "1", ok: true, result: "saved" };
  b.requests.reply(response);
  b.requests.reply({ event: "transcription_error", detail: "missing id" });
  b.requests.reply({ event: "transcription_result", request_id: "1", text: "wrong" });
  expect(b.requests.attached("2", "wrong")).toBe(false);
  b.requests.reply({ event: "transcription_result", request_id: "2", text: "spoken" });
  expect(b.requests.attached("1", "created")).toBe(true);
  expect(b.requests.attached("1", "duplicate")).toBe(false);
  expect(a.timers[0].cancel).not.toHaveBeenCalled();
  a.requests.reply(response);
  await expect(Promise.all([write, chat, voice])).resolves.toEqual(["saved", "created", "spoken"]);
  for (const { cancel } of [...a.timers, ...b.timers]) expect(cancel).toHaveBeenCalledTimes(1);
});

test("late cancellation callbacks cannot displace a queued creation or consume a premature reply", async () => {
  const { requests, timers, connection, sent } = setup();
  connection.writableSession = undefined;
  const first = requests.createChat({ type: "new_temporary_chat" });
  expect(requests.cancelPendingChat()).toBe(true);
  await expect(first).rejects.toBeInstanceOf(ChatCreationCancelledError);
  const second = requests.createChat({ type: "new_chat" });
  timers[0].run();
  expect(requests.attached("2", "too early")).toBe(false);
  connection.writableSession = Symbol();
  requests.opened();
  expect(sent).toEqual([{ type: "new_chat", request_id: "2" }]);
  timers[1].run();
  await expect(second).rejects.toThrow("creation outcome is unknown");
});

test("encoding and write failures leave nothing to replay", async () => {
  const { requests, timers, connection, sent } = setup();
  await expect(requests.requestMutation("sidebar.update", { n: 1n })).rejects.toMatchObject({ status: 503 });
  expect(timers).toHaveLength(0);
  const audio = requests.transcribeAudio("audio");
  const write = requests.requestMutation("sidebar.update");
  requests.disconnected(true);
  await expect(audio).rejects.toThrow("socket closed");
  const failedSend = mock(() => false);
  connection.send = failedSend;
  requests.opened();
  await expect(write).rejects.toMatchObject({ status: 503 });
  requests.disconnected(true);
  requests.opened();
  expect(failedSend).toHaveBeenCalledTimes(1);
  expect(JSON.parse(failedSend.mock.calls[0][0])).toEqual(sent[1]);
  for (const timer of timers) expect(timer.cancel).toHaveBeenCalledTimes(1);
});
