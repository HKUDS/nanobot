import { expect, mock, test } from "bun:test";
import { ClientSubagentTasks } from "../../packages/client-core/client-subagent-tasks.ts";

const key = "websocket:a";
const running = {
  task_id: "one", revision: 1, label: "Inspect", task_description: "Inspect settings",
  state: "running", phase: "awaiting_model", elapsed_seconds: 1, iteration: 1,
  tool_events: [], usage: null, receipts: {}, result: null, partial: false,
  stop_reason: null, error: null, origin_turn_id: "first", origin_message_id: null,
  created_at: 100, completed_at: null,
};
const done = { ...running, revision: 3, state: "done", result: "Verified", completed_at: 102 };

function setup() {
  const release = mock(() => {});
  const watch = mock(() => release);
  const read = mock(async () => ({ tasks: [running] }));
  const cancel = mock();
  const store = new ClientSubagentTasks({ now: () => 123, read, cancel, watch });
  const open = (turnIds, session = key) => {
    const view = store.view(session, "token", true);
    const notify = mock(() => view.getSnapshot());
    const close = view.subscribe(notify);
    view.setWindow(turnIds);
    return { ...view, notify, close };
  };
  return { store, open, read, cancel, watch, release };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test("shares the window, clock and live results, including between views", async () => {
  const { store, open, read, watch, release } = setup();
  const a = open(["first", "second"]);
  const b = open(["second", "third"]);
  await flush();
  expect(watch).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][2]).toEqual({ turnIds: ["first", "second", "third"], trackedIds: [] });
  const initial = a.getSnapshot();
  expect(initial).toBe(b.getSnapshot());
  expect(initial.tasks[0].observedAtMs).toBe(123);
  store.observe(key, running);
  expect(a.getSnapshot()).toBe(initial);
  a.close();
  b.setWindow(["first", "fourth"]);
  await flush();
  expect(read.mock.calls[1][2]).toEqual({ turnIds: ["fourth"], trackedIds: ["one"] });
  store.observe(key, { ...running, revision: 2 });
  expect(a.notify).toHaveBeenCalledTimes(1);
  expect(b.notify).toHaveBeenCalledTimes(2);
  b.close();
  expect(release).toHaveBeenCalledTimes(1);
  store.observe(key, done);
  const resumed = open(["first"]);
  const completed = resumed.getSnapshot();
  await flush();
  expect(read.mock.calls[2][2]).toEqual({ turnIds: ["first"], trackedIds: [] });
  expect(resumed.getSnapshot()).toBe(completed);
  expect(completed.tasks[0].result).toBe("Verified");
  expect(initial.tasks[0].state).toBe("running");
  expect(Object.isFrozen(initial.tasks[0].receipts)).toBe(true);
  resumed.close();
});

test("serializes refreshes and shares a pending cancellation without overwriting a newer result", async () => {
  const { store, open, read, cancel, watch } = setup();
  const pending = Promise.withResolvers();
  read.mockImplementationOnce(() => pending.promise);
  const a = open(["first"]);
  const b = open(["first"]);
  await flush();
  const refresh = watch.mock.calls[0][2];
  refresh();
  refresh();
  store.observe(key, running);
  const reply = Promise.withResolvers();
  cancel.mockImplementation(() => reply.promise);
  const stopping = a.stop("one");
  expect(b.getSnapshot().stoppingId).toBe("one");
  const duplicate = b.stop("one");
  a.close();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  store.observe(key, done);
  pending.resolve({ tasks: [running] });
  reply.resolve({ ...running, state: "stopping", revision: 2 });
  await Promise.all([stopping, duplicate]);
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  expect(b.getSnapshot()).toMatchObject({ stoppingId: null, tasks: [{ state: "done" }] });
  b.close();
});

test("reopening does not wait for a stale read, and replaced history fences both reads and stops", async () => {
  const { store, open, read, cancel } = setup();
  const old = Promise.withResolvers();
  read.mockImplementationOnce(() => old.promise);
  const a = open(["first"]);
  await flush();
  a.close();
  const b = open(["second"]);
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  const reply = Promise.withResolvers();
  cancel.mockImplementation(() => reply.promise);
  const stop = b.stop("one");
  read.mockResolvedValue({ tasks: [] });
  store.invalidate(key);
  await flush();
  store.observe(key, { ...running, label: "New history" });
  old.resolve({ tasks: [done] });
  reply.resolve(done);
  await stop;
  expect(b.getSnapshot().tasks[0].label).toBe("New history");
  const other = setup().open(["second"]);
  await flush();
  expect(other.getSnapshot().tasks[0].label).toBe("Inspect");
  other.close();
  b.close();
});
