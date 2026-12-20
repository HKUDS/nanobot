import { expect, mock, test } from "bun:test";
import { GatewayConnection } from "../../packages/client-core/gateway-connection.ts";

const flush = () => new Promise(resolve => setImmediate(resolve));

function setup() {
  const timers = [], refreshes = [], sockets = [];
  const host = {
    open(events) {
      const socket = { writable: true, close: mock(), send: mock(), ...events };
      sockets.push(socket);
      return socket;
    },
    schedule(delay, run) {
      const cancel = mock();
      timers.push({ delay, run, cancel });
      return cancel;
    },
    refresh() {
      const { promise, resolve, reject } = Promise.withResolvers();
      const cancel = mock();
      refreshes.push({ resolve, reject, cancel });
      return { done: promise, cancel };
    },
  };
  const events = { opened: mock(), disconnected: mock(), message: mock(), maxBackoffMs: 800 };
  const connection = new GatewayConnection(host, events);
  connection.connect();
  return { connection, timers, refreshes, sockets, events };
}

test("manual retries supersede backoff and refresh without reviving a retired socket", async () => {
  const { connection, timers, refreshes, sockets, events } = setup();
  const seen = [];
  const unsubscribe = connection.subscribe(() => seen.push(connection.getSnapshot()));
  const second = mock();
  connection.subscribe(second);
  connection.connect();
  sockets[0].opened();
  sockets[0].opened();
  sockets[0].closed(1009);
  expect(events.disconnected).toHaveBeenCalledWith(true, 1009);
  unsubscribe();
  connection.reconnectNow();
  expect(timers[0].cancel).toHaveBeenCalledTimes(1);
  timers[0].run();
  connection.reconnectNow();
  expect(refreshes[0].cancel).toHaveBeenCalledTimes(1);
  refreshes[1].resolve();
  await flush();
  sockets[1].opened();
  sockets[0].opened();
  sockets[0].message("late");
  sockets[0].closed();
  sockets[0].error();
  sockets[1].message("current");
  refreshes[0].resolve();
  await flush();
  expect(events.message.mock.calls).toEqual([["current"]]);
  expect(events.opened).toHaveBeenCalledTimes(2);
  expect(sockets).toHaveLength(2);
  expect(seen).toEqual(["open", "reconnecting"]);
  expect(second).toHaveBeenCalledTimes(4);
  expect(connection.getSnapshot()).toBe("open");
  connection.close();
});

test("caps backoff and retires only the owner of a rejected write", async () => {
  const { connection, timers, refreshes, sockets, events } = setup();
  sockets[0].closed();
  timers[0].run();
  refreshes[0].reject(new Error("offline"));
  await flush();
  sockets[1].closed();
  timers[1].run();
  refreshes[1].resolve();
  await flush();
  sockets[2].opened();
  const late = Promise.withResolvers();
  sockets[2].send.mockReturnValueOnce(late.promise).mockRejectedValueOnce(new Error("lost"));
  expect(connection.send("one")).toBe(true);
  expect(connection.send("two")).toBe(true);
  await flush();
  expect(sockets[2].close).toHaveBeenCalledTimes(1);
  expect(timers.map(timer => timer.delay)).toEqual([500, 800, 500]);
  timers[2].run();
  refreshes[2].resolve();
  await flush();
  sockets[3].opened();
  late.reject(new Error("stale"));
  await flush();
  expect(connection.getSnapshot()).toBe("open");
  expect(events.disconnected).toHaveBeenCalledTimes(3);
  expect(sockets[3].send).not.toHaveBeenCalled();
  connection.close();
});

test("closing during any reconnect phase prevents later callbacks from dialing", async () => {
  for (const phase of ["delay", "refresh", "dial"]) {
    const { connection, timers, refreshes, sockets } = setup();
    sockets[0].closed();
    if (phase !== "delay") timers[0].run();
    if (phase === "dial") { refreshes[0].resolve(); await flush(); }
    connection.close();
    connection.reconnectNow();
    if (phase === "delay") timers[0].run();
    if (phase === "refresh") refreshes[0].resolve();
    sockets.at(-1).opened();
    await flush();
    expect(connection.getSnapshot()).toBe("closed");
    expect(sockets.length).toBe(phase === "dial" ? 2 : 1);
    expect(connection.send("stop")).toBe(false);
  }
});
